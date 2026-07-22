import { ComponentEditor } from '../ui/ComponentEditor.js';
import { parseComponentClipboardPayload } from '../components/ComponentClipboard.js';
import {
    cloneComponentInstances,
    cloneJSON,
    createStableId
} from '../components/ComponentRegistry.js';
import { componentRevision } from '../components/ComponentTransaction.js';
import {
    ObjectMutationMode,
    normalizeObjectMutationAccess
} from '../permissions/PermissionManager.js';
import { normalizeSpawnDefaults } from './SpawnDefaults.js';

const AXES = ['x', 'y', 'z'];

function own(object, key) {
    return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function cleanDataOverride(defaults, key, value, { remove = false } = {}) {
    const next = cloneJSON(defaults, {}) || {};
    next.data = cloneJSON(next.data, {}) || {};
    if (remove) delete next.data[key];
    else next.data[key] = cloneJSON(value, value);
    if (!Object.keys(next.data).length) delete next.data;
    return normalizeSpawnDefaults(next);
}

export function createStoredComponentApi(grid, {
    getComponents,
    saveComponents
}) {
    const liveApi = () => grid.modules.get('core.components')?.api;
    if (!liveApi()?.prepareDetachedComponents) return null;

    const read = () => cloneJSON(getComponents(), []) || [];
    const revision = () => componentRevision(read());
    const assertRevision = (expected) => {
        if (!expected || expected === revision()) return;
        const error = new Error('The stored component graph changed while it was being edited.');
        error.code = 'COMPONENT_REVISION_CONFLICT';
        throw error;
    };
    const apply = async (operations, options = {}) => {
        assertRevision(options.expectedRevision);
        const api = liveApi();
        if (!api?.prepareDetachedComponents) {
            throw new Error('The Components module is temporarily unavailable.');
        }
        const next = await api.prepareDetachedComponents(read(), operations, {
            targetKind: 'object',
            signal: options.signal
        });
        await saveComponents(next);
        return next;
    };

    const adapter = {
        getComponents: () => read(),
        getComponentRevision: () => revision(),
        getComponentsWithRevision: (target) => ({
            target,
            components: read(),
            revision: revision()
        }),
        getComponentStatus: () => ({
            state: 'inactive',
            message: 'This component will start when the item is placed.'
        }),
        getComponentRuntimeState: () => null,
        getComponentProfile: () => null,
        invokeComponentRuntimeAction: async () => false,
        async restoreComponentsSnapshot(_target, snapshot, options = {}) {
            await apply([{ op: 'replace', components: snapshot }], options);
            return true;
        },
        async addComponent(_target, type, properties = {}, options = {}) {
            const id = options.id || createStableId();
            const next = await apply([{
                op: 'add',
                type,
                id,
                enabled: options.enabled,
                properties,
                index: options.index
            }], options);
            return cloneJSON(next.find((component) => component?.id === id), null);
        },
        async pasteComponent(_target, rawPayload, options = {}) {
            const payload = parseComponentClipboardPayload(rawPayload);
            const [component] = cloneComponentInstances([payload.component]);
            const next = await apply([{
                op: 'insert',
                component,
                index: options.index
            }], options);
            return cloneJSON(next.find((candidate) => candidate?.id === component.id), null);
        },
        async removeComponent(_target, componentId, options = {}) {
            await apply([{ op: 'remove', componentId }], options);
            return true;
        },
        async moveComponent(_target, componentId, placement = {}, options = {}) {
            await apply([{ op: 'move', componentId, ...placement }], options);
            return true;
        },
        async setComponentEnabled(_target, componentId, enabled, options = {}) {
            await apply([{ op: 'enable', componentId, enabled }], options);
            return true;
        },
        async setComponentProperty(target, componentId, property, value, options = {}) {
            return await adapter.setComponentProperties(
                target,
                componentId,
                { [property]: value },
                options
            );
        },
        async setComponentProperties(_target, componentId, updates, options = {}) {
            await apply([{ op: 'set-properties', componentId, updates }], options);
            return true;
        }
    };

    return new Proxy(adapter, {
        get(target, property, receiver) {
            if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
            return liveApi()?.[property];
        }
    });
}

export class StoredItemProperties {
    constructor(grid, {
        source,
        owner,
        getDescriptor,
        setSpawnDefaults
    }) {
        this.grid = grid;
        this.source = source;
        this.owner = owner;
        this.getDescriptor = getDescriptor;
        this.setSpawnDefaults = setSpawnDefaults;
    }

    buildOptions(params) {
        const content = document.createElement('div');
        let disposePane = () => {};
        let selectTab = null;
        let componentViewState = null;

        const render = (win = null) => {
            disposePane();
            disposePane = () => {};
            content.replaceChildren();
            const descriptor = this.getDescriptor();
            win?.setTitle?.(this._title(descriptor));
            if (!descriptor) {
                content.appendChild(this._unavailable());
                return;
            }

            const tabs = document.createElement('div');
            tabs.style.cssText =
                'display:flex;gap:2px;margin-bottom:10px;border-bottom:1px solid #444;';
            const pane = document.createElement('div');
            content.append(tabs, pane);
            const builders = {
                Properties: () => this._buildPropertiesPane(descriptor),
                Access: () => this._buildAccessPane(descriptor),
                Components: () => this._buildComponentsPane(descriptor, componentViewState)
            };
            const buttons = new Map();
            const select = (requested) => {
                const name = builders[requested] ? requested : 'Properties';
                for (const [tabName, button] of buttons) {
                    const active = name === tabName;
                    button.style.color = active ? '#fff' : '#999';
                    button.style.borderBottomColor = active ? '#6366f1' : 'transparent';
                }
                const current = pane.firstElementChild;
                componentViewState = current?._captureComponentEditorState?.()
                    || componentViewState;
                current?._disposeComponentEditor?.();
                pane.replaceChildren(builders[name]());
                params.tab = name;
            };
            selectTab = select;
            for (const name of Object.keys(builders)) {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = name;
                button.style.cssText =
                    'flex:1;background:none;border:none;color:#999;padding:4px 8px;cursor:pointer;' +
                    'font:inherit;border-bottom:2px solid transparent;margin-bottom:-1px;';
                button.addEventListener('click', () => select(name));
                buttons.set(name, button);
                tabs.appendChild(button);
            }
            select(params.tab || 'Properties');
            disposePane = () => {
                const current = pane.firstElementChild;
                componentViewState = current?._captureComponentEditorState?.()
                    || componentViewState;
                current?._disposeComponentEditor?.();
            };
        };
        render();

        return {
            title: this._title(this.getDescriptor()),
            content,
            width: 410,
            height: 520,
            minWidth: 320,
            minHeight: 260,
            resizable: true,
            refresh: (win) => render(win),
            setTab: (tab) => selectTab?.(tab),
            onDispose: () => disposePane()
        };
    }

    _title(descriptor) {
        const kind = this.source === 'prefab' ? 'Prefab' : 'Inventory file';
        return descriptor ? `Properties — ${descriptor.name}` : `Properties — Unavailable ${kind}`;
    }

    _unavailable() {
        const element = document.createElement('div');
        element.style.cssText =
            'padding:28px 16px;text-align:center;color:#cbd5e1;border:1px dashed #475569;' +
            'border-radius:8px;background:rgba(15,23,42,.55);';
        element.textContent = 'This stored item is no longer available.';
        return element;
    }

    async _update(mutator) {
        const descriptor = this.getDescriptor();
        if (!descriptor) return false;
        const next = cloneJSON(descriptor.spawnDefaults, {}) || {};
        mutator(next);
        return await this.setSpawnDefaults(normalizeSpawnDefaults(next));
    }

    _notice(text) {
        const notice = document.createElement('div');
        notice.style.cssText =
            'padding:9px 10px;margin-bottom:12px;border-radius:7px;' +
            'background:rgba(99,102,241,.12);border:1px solid rgba(129,140,248,.22);' +
            'color:#cbd5e1;font-size:11px;line-height:1.45;';
        notice.textContent = text;
        return notice;
    }

    _buildPropertiesPane(descriptor) {
        const pane = document.createElement('div');
        pane.className = 'stored-item-properties-pane';
        pane.appendChild(this._notice(
            `These settings apply when this ${this.source === 'prefab' ? 'Prefab' : 'file'} is next placed. ` +
            'Leave any transform axis blank to use its usual placement value.'
        ));
        const transform = descriptor.spawnDefaults?.transform || {};
        const addRow = (labelText, controls) => {
            const row = document.createElement('label');
            row.style.cssText = 'display:grid;grid-template-columns:84px 1fr;gap:8px;align-items:center;margin-bottom:9px;';
            const label = document.createElement('span');
            label.textContent = labelText;
            label.style.cssText = 'color:#cbd5e1;font-size:11px;';
            row.append(label, controls);
            pane.appendChild(row);
        };
        const vector = (kind, { degrees = false } = {}) => {
            const group = document.createElement('div');
            group.style.cssText = 'display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px;';
            for (const axis of AXES) {
                const input = document.createElement('input');
                input.type = 'number';
                input.step = kind === 'position' ? '0.5' : kind === 'scale' ? '0.1' : '15';
                const stored = transform[kind]?.[axis];
                input.value = Number.isFinite(Number(stored))
                    ? String(degrees ? Number(stored) * 180 / Math.PI : stored)
                    : '';
                const ordinary = descriptor.transform?.[kind]?.[axis];
                input.placeholder = kind === 'position'
                    ? `${axis.toUpperCase()} auto`
                    : `${axis.toUpperCase()} ${Number.isFinite(Number(ordinary))
                        ? (degrees ? Math.round(Number(ordinary) * 180 / Math.PI) : Number(ordinary).toFixed(2))
                        : 'auto'}`;
                input.setAttribute('aria-label', `Spawn ${kind} ${axis.toUpperCase()}`);
                input.style.cssText =
                    'min-width:0;width:100%;box-sizing:border-box;background:#222;color:#eee;' +
                    'border:1px solid #555;border-radius:4px;padding:5px;';
                input.addEventListener('change', () => void this._update((next) => {
                    next.transform ||= {};
                    next.transform[kind] ||= {};
                    const raw = input.value.trim();
                    const value = Number(raw);
                    if (!raw || !Number.isFinite(value) || (kind === 'scale' && value <= 0)) {
                        delete next.transform[kind][axis];
                    } else {
                        next.transform[kind][axis] = degrees ? value * Math.PI / 180 : value;
                    }
                }));
                group.appendChild(input);
            }
            return group;
        };
        addRow('Position', vector('position'));
        addRow('Rotation °', vector('rotation', { degrees: true }));
        addRow('Scale', vector('scale'));

        const data = descriptor.spawnDefaults?.data || {};
        const base = descriptor.data || {};
        const textOverride = (key, placeholder) => {
            const input = document.createElement('input');
            input.type = 'text';
            input.value = own(data, key) ? String(data[key] ?? '') : '';
            input.placeholder = placeholder;
            input.style.cssText =
                'width:100%;box-sizing:border-box;background:#222;color:#eee;border:1px solid #555;' +
                'border-radius:4px;padding:5px 7px;';
            input.addEventListener('change', () => void this._update((next) => {
                const value = input.value.trim();
                const normalized = cleanDataOverride(next, key, value, { remove: !value });
                Object.keys(next).forEach((candidate) => delete next[candidate]);
                Object.assign(next, normalized || {});
            }));
            return input;
        };
        addRow('Label', textOverride(
            'displayLabel',
            base.displayLabel || 'Use the stored object label'
        ));

        const triState = (key, labelText, defaultValue = base[key] === true) => {
            const select = document.createElement('select');
            select.style.cssText =
                'width:100%;box-sizing:border-box;background:#222;color:#eee;border:1px solid #555;' +
                'border-radius:4px;padding:5px 7px;';
            select.append(
                new Option(`Usual (${defaultValue ? 'On' : 'Off'})`, ''),
                new Option('On', 'true'),
                new Option('Off', 'false')
            );
            select.value = own(data, key) ? String(data[key] === true) : '';
            select.addEventListener('change', () => void this._update((next) => {
                const normalized = cleanDataOverride(
                    next,
                    key,
                    select.value === 'true',
                    { remove: select.value === '' }
                );
                Object.keys(next).forEach((candidate) => delete next[candidate]);
                Object.assign(next, normalized || {});
            }));
            addRow(labelText, select);
        };
        triState('visible', 'Visible', base.visible !== false);
        triState('movementLocked', 'Movement lock', base.movementLocked === true);
        if (descriptor.type === 'core:file') {
            triState('autoplay', 'Autoplay');
            triState('loopAnimation', 'Loop');
            triState('showBezel', 'Bezel');
            const optionalNumber = (key, labelText, { min = null, step = '0.1' } = {}) => {
                const input = document.createElement('input');
                input.type = 'number';
                input.step = step;
                if (min !== null) input.min = String(min);
                input.value = own(data, key) && Number.isFinite(Number(data[key]))
                    ? String(data[key]) : '';
                input.placeholder = Number.isFinite(Number(base[key]))
                    ? `Usual: ${base[key]}` : 'Usual';
                input.style.cssText =
                    'width:100%;box-sizing:border-box;background:#222;color:#eee;border:1px solid #555;' +
                    'border-radius:4px;padding:5px 7px;';
                input.addEventListener('change', () => void this._update((next) => {
                    const value = Number(input.value);
                    const remove = !input.value.trim() || !Number.isFinite(value)
                        || (min !== null && value < min);
                    const normalized = cleanDataOverride(next, key, value, { remove });
                    Object.keys(next).forEach((candidate) => delete next[candidate]);
                    Object.assign(next, normalized || {});
                }));
                addRow(labelText, input);
            };
            optionalNumber('animationSpeed', 'Anim. speed', { min: 0.01 });
            optionalNumber('volume', 'Volume', { min: 0 });
        }

        const reset = document.createElement('button');
        reset.type = 'button';
        reset.textContent = 'Reset all spawn overrides';
        reset.style.cssText =
            'margin-top:8px;width:100%;padding:7px;border:1px solid #7f1d1d;border-radius:5px;' +
            'background:rgba(127,29,29,.2);color:#fecaca;cursor:pointer;';
        reset.addEventListener('click', async () => {
            await this.setSpawnDefaults(null);
            this._refreshOpenWindow();
        });
        pane.appendChild(reset);
        return pane;
    }

    _buildAccessPane(descriptor) {
        const pane = document.createElement('div');
        pane.className = 'stored-item-access-pane';
        pane.appendChild(this._notice(
            'This becomes the spawned root object’s edit policy. It controls editing and deletion, not access to file bytes.'
        ));
        const overrides = descriptor.spawnDefaults?.data || {};
        const captured = normalizeObjectMutationAccess(descriptor.data?.mutationAccess);
        const access = normalizeObjectMutationAccess(
            own(overrides, 'mutationAccess') ? overrides.mutationAccess : captured
        );
        const commit = async (nextAccess) => {
            await this._update((next) => {
                const normalized = cleanDataOverride(next, 'mutationAccess', nextAccess);
                Object.keys(next).forEach((candidate) => delete next[candidate]);
                Object.assign(next, normalized || {});
            });
            this._refreshOpenWindow('Access');
        };

        const label = document.createElement('label');
        label.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-bottom:12px;';
        const text = document.createElement('span');
        text.textContent = 'Who can change spawned objects';
        text.style.cssText = 'color:#cbd5e1;font-size:11px;font-weight:600;';
        const mode = document.createElement('select');
        mode.className = 'stored-item-access-mode';
        mode.style.cssText =
            'width:100%;box-sizing:border-box;background:#222;color:#eee;border:1px solid #555;' +
            'border-radius:5px;padding:6px 8px;font:inherit;';
        for (const [value, optionText] of [
            [ObjectMutationMode.INHERIT, 'Inherit layer rules'],
            [ObjectMutationMode.OWNER, 'Only the object owner'],
            [ObjectMutationMode.LAYER_EDITORS, 'Layer editors'],
            [ObjectMutationMode.SPECIFIC, 'Specific people']
        ]) mode.appendChild(new Option(optionText, value));
        mode.value = access.mode;
        mode.addEventListener('change', () => void commit({
            mode: mode.value,
            users: access.users
        }));
        label.append(text, mode);
        pane.appendChild(label);

        if (access.mode === ObjectMutationMode.SPECIFIC) {
            const users = document.createElement('textarea');
            users.className = 'stored-item-access-users';
            users.rows = 5;
            users.value = access.users.join('\n');
            users.placeholder = 'One public key per line';
            users.style.cssText =
                'width:100%;box-sizing:border-box;resize:vertical;background:#222;color:#eee;' +
                'border:1px solid #555;border-radius:5px;padding:7px;font:inherit;';
            users.addEventListener('change', () => void commit({
                mode: ObjectMutationMode.SPECIFIC,
                users: [...new Set(users.value.split(/[\n,]/)
                    .map((value) => value.trim()).filter(Boolean))]
            }));
            pane.appendChild(users);
        }

        const reset = document.createElement('button');
        reset.type = 'button';
        reset.textContent = own(overrides, 'mutationAccess')
            ? 'Use captured access default'
            : 'Using captured access default';
        reset.disabled = !own(overrides, 'mutationAccess');
        reset.style.cssText =
            'margin-top:12px;width:100%;padding:7px;border:1px solid #475569;border-radius:5px;' +
            'background:rgba(71,85,105,.18);color:#cbd5e1;cursor:pointer;';
        reset.addEventListener('click', async () => {
            await this._update((next) => {
                const normalized = cleanDataOverride(next, 'mutationAccess', null, { remove: true });
                Object.keys(next).forEach((candidate) => delete next[candidate]);
                Object.assign(next, normalized || {});
            });
            this._refreshOpenWindow('Access');
        });
        pane.appendChild(reset);
        return pane;
    }

    _buildComponentsPane(descriptor, viewState) {
        const wrapper = document.createElement('div');
        const getComponents = () => {
            const current = this.getDescriptor();
            const overrides = current?.spawnDefaults?.data || {};
            const components = own(overrides, 'components')
                ? overrides.components
                : current?.data?.components;
            return Array.isArray(components) ? components : [];
        };
        const saveComponents = async (components) => {
            return await this._update((next) => {
                const normalized = cleanDataOverride(next, 'components', components);
                Object.keys(next).forEach((candidate) => delete next[candidate]);
                Object.assign(next, normalized || {});
            });
        };
        const api = createStoredComponentApi(this.grid, { getComponents, saveComponents });
        if (!api) {
            wrapper.appendChild(this._notice('Components are unavailable while the component module is loading.'));
            return wrapper;
        }

        const reset = document.createElement('button');
        reset.type = 'button';
        reset.textContent = own(descriptor.spawnDefaults?.data, 'components')
            ? 'Use captured components'
            : 'Using captured components';
        reset.disabled = !own(descriptor.spawnDefaults?.data, 'components');
        reset.style.cssText =
            'margin-bottom:10px;width:100%;padding:6px;border:1px solid #475569;border-radius:5px;' +
            'background:rgba(71,85,105,.18);color:#cbd5e1;cursor:pointer;';
        const editor = new ComponentEditor(this.grid, {
            target: { kind: 'stored-item', id: `${this.source}:${descriptor.id}` },
            targetKind: 'object',
            api,
            showRuntimeControls: false,
            intro: 'These components are attached to the spawned root object.',
            viewState
        });
        const editorPane = editor.build();
        reset.addEventListener('click', async () => {
            await this._update((next) => {
                const normalized = cleanDataOverride(next, 'components', null, { remove: true });
                Object.keys(next).forEach((candidate) => delete next[candidate]);
                Object.assign(next, normalized || {});
            });
            reset.disabled = true;
            reset.textContent = 'Using captured components';
            editor.render();
        });
        wrapper.append(reset, editorPane);
        wrapper._captureComponentEditorState = () => editor.getViewState();
        wrapper._disposeComponentEditor = () => editor.destroy();
        return wrapper;
    }

    _refreshOpenWindow(tab = null) {
        const manager = this.grid.modules.get('core.ui')?.windowManager;
        for (const win of manager?.windows || []) {
            if (win.kind !== 'stored-item-properties') continue;
            if (win.params?.source !== this.source || win.params?.key !== this.owner) continue;
            if (tab) win.params.tab = tab;
            win.refresh?.();
        }
    }
}
