// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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
import { createFileDataView } from '../ui/FileDataView.js';
import {
    FOLDER_COLOR_PRESETS,
    defaultFolderColor,
    folderColor,
    folderColorName,
    normalizeFolderColor
} from './FolderColor.js';
import {
    attachFilePreview,
    describeFileKind,
    describeFileStorageState,
    fileKindIcon,
    formatFileSize,
    formatTimestamp,
    makeCopyable
} from './FileInfoFormat.js';
import { normalizeSpawnDefaults } from './SpawnDefaults.js';
import { appendIconLabel, renderIconValue } from '../ui/icons/GridIcon.js';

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
        key,
        libraryOwner = null,
        getDescriptor,
        getStoredData = null,
        getLocation = null,
        setSpawnDefaults,
        setFolderColor = null,
        rename = null
    }) {
        this.grid = grid;
        this.source = source;
        this.key = key;
        this.libraryOwner = libraryOwner;
        this.getDescriptor = getDescriptor;
        this.getStoredData = getStoredData;
        this.getLocation = getLocation;
        this.setSpawnDefaults = setSpawnDefaults;
        this.setFolderColor = setFolderColor;
        this.rename = rename;
    }

    _isFolder(descriptor) {
        return descriptor?.type === 'core:directory';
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
            content.append(this._buildTools(descriptor), tabs, pane);
            const builders = {
                Properties: () => this._buildPropertiesPane(descriptor),
                Access: () => this._buildAccessPane(descriptor),
                Components: () => this._buildComponentsPane(descriptor, componentViewState),
                Info: () => this._buildInfoPane(descriptor)
            };
            if (descriptor.type === 'core:file' || this.source === 'prefab') {
                builders.Data = () => this._buildDataPane(descriptor);
            }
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
                current?._disposeFileDataView?.();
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
                current?._disposeFileDataView?.();
                current?._disposeComponentEditor?.();
            };
        };
        render();

        return {
            title: this._title(this.getDescriptor()),
            content,
            width: 390,
            height: 480,
            minWidth: 300,
            minHeight: 240,
            resizable: true,
            refresh: (win) => render(win),
            setTab: (tab) => selectTab?.(tab),
            onDispose: () => disposePane()
        };
    }

    _title(descriptor) {
        const kind = this.source === 'prefab'
            ? 'Prefab'
            : this._isFolder(descriptor) ? 'Inventory folder' : 'Inventory file';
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

    _effectiveDataValue(descriptor, key, fallback) {
        const overrides = descriptor.spawnDefaults?.data || {};
        if (own(overrides, key)) return overrides[key];
        if (own(descriptor.data, key)) return descriptor.data[key];
        return fallback;
    }

    async _setDataOverride(key, value) {
        await this._update((next) => {
            const normalized = cleanDataOverride(next, key, value);
            Object.keys(next).forEach((candidate) => delete next[candidate]);
            Object.assign(next, normalized || {});
        });
        this._refreshOpenWindow('Properties');
    }

    async _resetDataOverride(key) {
        await this._update((next) => {
            const normalized = cleanDataOverride(next, key, null, { remove: true });
            Object.keys(next).forEach((candidate) => delete next[candidate]);
            Object.assign(next, normalized || {});
        });
        this._refreshOpenWindow('Properties');
    }

    _resetOverrideButton(key, label) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = '↺';
        button.setAttribute('aria-label', `Use captured ${label}`);
        button.title = `Use the ${label} captured with this stored item`;
        button.style.cssText =
            'width:27px;min-height:27px;padding:3px;border-radius:5px;cursor:pointer;' +
            'font:inherit;border:1px solid #4b5563;background:rgba(255,255,255,.04);' +
            'color:#94a3b8;';
        button.addEventListener('click', () => void this._resetDataOverride(key));
        return button;
    }

    _buildTools(descriptor) {
        const tools = document.createElement('div');
        tools.style.cssText =
            'display:flex;justify-content:flex-end;align-items:center;gap:6px;flex-wrap:wrap;' +
            'margin-bottom:6px;';
        const overrides = descriptor.spawnDefaults?.data || {};

        const isVisible = this._effectiveDataValue(descriptor, 'visible', true) !== false;
        const visibilityButton = document.createElement('button');
        visibilityButton.className = 'entity-properties-visibility-toggle';
        visibilityButton.type = 'button';
        visibilityButton.dataset.visible = String(isVisible);
        appendIconLabel(
            visibilityButton,
            isVisible ? 'visibilityOff' : 'visibility',
            isVisible ? 'Hide when placed' : 'Show when placed',
            { size: 16 }
        );
        visibilityButton.setAttribute(
            'aria-label',
            `${isVisible ? 'Hide' : 'Show'} ${descriptor.name} when placed`
        );
        visibilityButton.title =
            `${isVisible ? 'Hide' : 'Show'} the next object placed from this stored item`;
        visibilityButton.style.cssText =
            'min-width:90px;padding:4px 9px;border-radius:5px;cursor:pointer;font:inherit;' +
            `border:1px solid ${isVisible ? '#4b5563' : '#3b82f6'};` +
            `background:${isVisible ? 'rgba(255,255,255,.04)' : 'rgba(59,130,246,.18)'};` +
            `color:${isVisible ? '#cbd5e1' : '#bfdbfe'};`;
        visibilityButton.addEventListener('click', () => {
            void this._setDataOverride('visible', !isVisible);
        });

        const movementLocked = this._effectiveDataValue(
            descriptor, 'movementLocked', false) === true;
        const movementLockControl = document.createElement('label');
        movementLockControl.className = 'entity-properties-movement-lock-control';
        movementLockControl.dataset.locked = String(movementLocked);
        movementLockControl.style.cssText =
            'display:inline-flex;align-items:center;gap:5px;min-height:27px;padding:3px 9px;' +
            'box-sizing:border-box;border-radius:5px;font:inherit;' +
            `border:1px solid ${movementLocked ? '#818cf8' : '#4b5563'};` +
            `background:${movementLocked ? 'rgba(99,102,241,.2)' : 'rgba(255,255,255,.04)'};` +
            `color:${movementLocked ? '#c7d2fe' : '#cbd5e1'};cursor:pointer;`;
        const movementLockBox = document.createElement('input');
        movementLockBox.className = 'entity-properties-movement-lock-toggle';
        movementLockBox.type = 'checkbox';
        movementLockBox.checked = movementLocked;
        movementLockBox.style.cssText = 'margin:0;accent-color:#818cf8;cursor:inherit;';
        movementLockBox.setAttribute(
            'aria-label',
            `${movementLocked ? 'Unlock' : 'Lock'} movement for ${descriptor.name} when placed`
        );
        movementLockBox.title =
            'Prevent direct click-and-drag movement on objects placed from this item';
        movementLockBox.addEventListener('change', () => {
            void this._setDataOverride('movementLocked', movementLockBox.checked);
        });
        const movementLockLabel = document.createElement('span');
        movementLockLabel.textContent = 'Lock movement';
        movementLockControl.append(movementLockBox, movementLockLabel);

        tools.appendChild(visibilityButton);
        if (own(overrides, 'visible')) {
            tools.appendChild(this._resetOverrideButton('visible', 'visibility'));
        }
        tools.appendChild(movementLockControl);
        if (own(overrides, 'movementLocked')) {
            tools.appendChild(this._resetOverrideButton('movementLocked', 'movement setting'));
        }
        return tools;
    }

    _buildPropertiesPane(descriptor) {
        const pane = document.createElement('div');
        pane.className = 'stored-item-properties-pane';
        const colorSection = this._buildFolderColorSection(descriptor);
        if (colorSection) pane.appendChild(colorSection);
        const kind = this.source === 'prefab'
            ? 'Prefab'
            : this._isFolder(descriptor) ? 'folder' : 'file';
        pane.appendChild(this._notice(
            `These settings apply when this ${kind} is next placed. ` +
            'Leave any transform axis blank to use its usual placement value.'
        ));
        const transform = descriptor.spawnDefaults?.transform || {};
        const addRow = (labelText, controls) => {
            const row = document.createElement('label');
            row.style.cssText =
                'display:flex;align-items:center;gap:4px;margin-bottom:8px;';
            const label = document.createElement('span');
            label.textContent = labelText;
            label.style.cssText = 'width:62px;flex-shrink:0;color:#bbb;';
            controls.style.flex ||= '1';
            controls.style.minWidth ||= '0';
            row.append(label, controls);
            pane.appendChild(row);
        };
        const vector = (kind, { degrees = false } = {}) => {
            const group = document.createElement('div');
            group.style.cssText = 'display:flex;gap:4px;min-width:0;';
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
                    'min-width:0;width:48px;flex:1;box-sizing:border-box;background:#222;color:#eee;' +
                    'border:1px solid #555;border-radius:3px;padding:2px 4px;';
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
        addRow('Position', vector('position'));
        addRow('Rotation °', vector('rotation', { degrees: true }));
        addRow('Scale', vector('scale'));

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

    // A folder's color is a property of the stored folder, not a spawn
    // override: it tints the Inventory tile immediately and travels with the
    // folder when it is placed. Only folders have one, and only where the
    // caller supplied a writer.
    _buildFolderColorSection(descriptor) {
        if (!this._isFolder(descriptor) || !this.setFolderColor) return null;
        const custom = normalizeFolderColor(descriptor.data?.color);
        const current = folderColor(descriptor.data);
        const fallback = defaultFolderColor(descriptor.data);

        const section = document.createElement('div');
        section.className = 'stored-item-folder-color';
        section.style.cssText =
            'margin-bottom:12px;padding:9px 10px;border-radius:7px;' +
            'background:rgba(15,23,42,.5);border:1px solid #374151;';

        const heading = document.createElement('div');
        heading.textContent = 'Folder color';
        heading.style.cssText = 'color:#cbd5e1;font-size:11px;font-weight:600;margin-bottom:2px;';
        const help = document.createElement('div');
        help.textContent =
            'Tints this folder in the Inventory and when it is placed in the world.';
        help.style.cssText = 'color:#94a3b8;font-size:10px;line-height:1.4;margin-bottom:8px;';
        section.append(heading, help);

        const apply = async (color) => {
            await this.setFolderColor(color);
            this._refreshOpenWindow('Properties');
        };

        const swatches = document.createElement('div');
        swatches.style.cssText = 'display:flex;flex-wrap:wrap;gap:5px;margin-bottom:8px;';
        for (const preset of FOLDER_COLOR_PRESETS) {
            const swatch = document.createElement('button');
            swatch.type = 'button';
            swatch.className = 'stored-item-folder-swatch';
            swatch.dataset.color = preset.color;
            const active = current === preset.color;
            swatch.setAttribute('aria-pressed', String(active));
            swatch.setAttribute('aria-label', `${preset.name} folder color`);
            swatch.title = preset.name;
            swatch.style.cssText =
                'width:22px;height:22px;padding:0;border-radius:5px;cursor:pointer;' +
                `background:${preset.color};` +
                `border:2px solid ${active ? '#f8fafc' : 'rgba(15,23,42,.6)'};`;
            swatch.addEventListener('click', () => void apply(preset.color));
            swatches.appendChild(swatch);
        }
        section.appendChild(swatches);

        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';
        const picker = document.createElement('input');
        picker.className = 'stored-item-folder-color-picker';
        picker.type = 'color';
        picker.value = current;
        picker.setAttribute('aria-label', 'Custom folder color');
        picker.title = 'Pick any color';
        picker.style.cssText =
            'width:44px;height:26px;padding:0;border:1px solid #555;border-radius:4px;' +
            'background:#222;cursor:pointer;';
        // The native picker fires `input` continuously while the user drags
        // inside it; commit on `change` so one pick is one saved value.
        picker.addEventListener('change', () => void apply(picker.value));

        const value = document.createElement('span');
        const presetName = folderColorName(current);
        value.textContent = custom
            ? `${current}${presetName ? ` · ${presetName}` : ''}`
            : `Default (${fallback})`;
        value.style.cssText = 'color:#cbd5e1;font-size:11px;font-family:monospace;flex:1;min-width:0;';

        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'stored-item-folder-color-reset';
        reset.textContent = 'Default';
        reset.disabled = !custom;
        reset.title = descriptor.data?.origin === 'grid'
            ? 'Use the usual indigo of folders created in Grid'
            : 'Use the usual amber of imported folders';
        reset.style.cssText =
            'padding:4px 9px;border-radius:5px;font:inherit;cursor:pointer;' +
            'border:1px solid #475569;background:rgba(71,85,105,.18);color:#cbd5e1;';
        reset.addEventListener('click', () => void apply(null));

        row.append(picker, value, reset);
        section.appendChild(row);
        return section;
    }

    _buildInfoPane(descriptor) {
        const pane = document.createElement('div');
        pane.className = 'stored-item-info-pane';
        const data = descriptor.data || {};
        const metadata = descriptor.metadata || {};

        this._buildInfoPreview(descriptor, pane);

        const row = (label, value, { mono = false, copy = false } = {}) => {
            if (value === null || value === undefined || value === '') return;
            const element = document.createElement('div');
            element.style.cssText =
                'display:flex;gap:8px;margin-bottom:6px;align-items:baseline;';
            const labelElement = document.createElement('span');
            labelElement.textContent = label;
            labelElement.style.cssText = 'width:62px;flex-shrink:0;color:#999;';
            const valueElement = document.createElement('span');
            valueElement.textContent = String(value);
            valueElement.style.cssText =
                'color:#eee;min-width:0;word-break:break-all;' +
                (mono ? 'font-family:monospace;font-size:11px;' : '');
            if (copy) this._makeCopyable(valueElement, () => value);
            element.append(labelElement, valueElement);
            pane.appendChild(element);
        };

        if (this.rename) {
            const nameRow = document.createElement('div');
            nameRow.style.cssText =
                'display:flex;gap:8px;margin-bottom:6px;align-items:center;';
            const label = document.createElement('span');
            label.textContent = 'Name';
            label.style.cssText = 'width:62px;flex-shrink:0;color:#999;';
            const input = document.createElement('input');
            input.type = 'text';
            input.value = descriptor.name || '';
            input.title = `Rename this ${this.source === 'prefab' ? 'Prefab' : 'inventory item'}`;
            input.style.cssText =
                'flex:1;min-width:0;box-sizing:border-box;background:#222;color:#eee;' +
                'border:1px solid #555;border-radius:3px;padding:2px 6px;font:inherit;';
            input.addEventListener('change', async () => {
                const name = input.value.trim();
                if (!name || name === descriptor.name) {
                    input.value = descriptor.name || '';
                    return;
                }
                input.disabled = true;
                try {
                    const changed = await this.rename(name);
                    if (changed === false) input.value = descriptor.name || '';
                    this._refreshOpenWindow('Info');
                } catch (error) {
                    input.value = descriptor.name || '';
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        error?.message || 'Could not rename this stored item', 3000);
                } finally {
                    input.disabled = false;
                }
            });
            input.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') input.blur();
                event.stopPropagation();
            });
            nameRow.append(label, input);
            pane.appendChild(nameRow);
        } else {
            row('Name', descriptor.name);
        }

        row('Kind', this._describeKind(descriptor));
        if (descriptor.type === 'core:file' && Number.isFinite(Number(data.size))) {
            row('Size', this._formatSize(Number(data.size)));
        }
        if (this._isFolder(descriptor)) {
            const contents = this._folderContents(data);
            row('Contains', contents.direct === contents.total
                ? `${contents.direct} item${contents.direct === 1 ? '' : 's'}`
                : `${contents.direct} item${contents.direct === 1 ? '' : 's'} · ` +
                    `${contents.total} in all`);
            if (contents.bytes) row('Size', this._formatSize(contents.bytes));
            const custom = normalizeFolderColor(data.color);
            const presetName = folderColorName(custom);
            row('Color', custom
                ? `${custom}${presetName ? ` · ${presetName}` : ''}`
                : `Default (${defaultFolderColor(data)})`);
        }
        if (this.source === 'prefab') {
            const objectCount = Number(metadata.objectCount) || 1;
            row('Contains', `${objectCount} object${objectCount === 1 ? '' : 's'}`);
            if (Number.isFinite(Number(metadata.revision))) {
                row('Revision', `r${Number(metadata.revision)}`);
            }
            const dependencyCount = Number(metadata.dependencyCount) || 0;
            if (dependencyCount) {
                row('Depends on',
                    `${dependencyCount} Prefab${dependencyCount === 1 ? '' : 's'}`);
            }
        } else {
            const state = this._describeStoredFileState(data);
            if (state) row('Status', state);
        }

        const modifiedAt = this.source === 'prefab'
            ? metadata.updatedAt
            : data.lastModified;
        const createdAt = this.source === 'prefab'
            ? metadata.createdAt
            : data.addedAt;
        if (modifiedAt) row('Modified', this._formatDate(modifiedAt));
        if (createdAt) {
            row(this.source === 'prefab' ? 'Created' : 'Added', this._formatDate(createdAt));
        }
        row('Location', this.getLocation?.() ||
            (this.source === 'prefab' ? 'Prefabs' : 'Inventory'));
        const owner = metadata.authorPublicKey || data.owner || this.libraryOwner;
        row('Owner', this._describeOwner(owner));
        if (descriptor.type === 'core:file' && data.hash) {
            row('SHA-256', data.hash, { mono: true, copy: true });
        }

        const attribution = document.createElement('div');
        attribution.textContent =
            'Owner is stored attribution/provider metadata; it does not indicate that these bytes are encrypted.';
        attribution.style.cssText =
            'margin-top:10px;padding:8px 9px;border-radius:6px;color:#94a3b8;font-size:10px;' +
            'line-height:1.4;background:rgba(71,85,105,.12);border:1px solid rgba(71,85,105,.3);';
        pane.appendChild(attribution);

        const footer = document.createElement('div');
        footer.textContent = `${this.source === 'prefab' ? 'Prefab' : descriptor.type} · ${descriptor.id}`;
        footer.style.cssText =
            'margin-top:10px;color:#666;font-size:10px;word-break:break-all;';
        this._makeCopyable(footer, () => descriptor.id);
        pane.appendChild(footer);
        return pane;
    }

    // Direct children, every descendant, and the bytes underneath a folder.
    _folderContents(data) {
        let direct = 0;
        let total = 0;
        let bytes = 0;
        const walk = (children, depth) => {
            for (const child of children || []) {
                if (depth === 0) direct++;
                total++;
                if (child?.isDirectory) walk(child.children, depth + 1);
                else if (Number.isFinite(Number(child?.size))) bytes += Number(child.size);
            }
        };
        walk(data?.children, 0);
        return { direct, total, bytes };
    }

    _buildInfoPreview(descriptor, pane) {
        const preview = document.createElement('div');
        preview.style.cssText =
            'display:flex;justify-content:center;align-items:center;min-height:48px;' +
            'margin-bottom:10px;';
        const icon = document.createElement('span');
        renderIconValue(icon, this._kindIcon(descriptor), { size: 28 });
        icon.style.cssText = 'font-size:40px;line-height:1;';
        if (this._isFolder(descriptor)) icon.style.color = folderColor(descriptor.data);
        preview.appendChild(icon);
        pane.appendChild(preview);

        if (descriptor.type !== 'core:file') return;
        const data = descriptor.data || {};
        attachFilePreview(this.grid, preview, {
            id: descriptor.id,
            hash: data.hash,
            name: data.name,
            mimeType: data.mimeType,
            size: data.size
        });
    }

    _buildDataPane(descriptor) {
        const wrapper = document.createElement('div');
        wrapper.className = 'stored-item-data-pane';
        if (descriptor.type === 'core:file') {
            const data = cloneJSON(descriptor.data, {}) || {};
            data.name = descriptor.name || data.name || 'File';
            data.owner ||= descriptor.metadata?.authorPublicKey || this.libraryOwner;
            const view = createFileDataView(this.grid, {
                id: `stored:${this.source}:${descriptor.id}`,
                data
            });
            wrapper.appendChild(view);
            wrapper._disposeFileDataView = () => view._disposeFileDataView?.();
        }

        if (this.source === 'prefab') {
            const definition = cloneJSON(this.getStoredData?.() || descriptor, {}) || {};
            const details = document.createElement('details');
            details.style.cssText =
                `${descriptor.type === 'core:file' ? 'margin-top:14px;' : ''}` +
                'border:1px solid #374151;border-radius:6px;background:rgba(17,24,39,.45);';
            if (descriptor.type !== 'core:file') details.open = true;
            const summary = document.createElement('summary');
            summary.textContent = 'Saved Prefab definition';
            summary.style.cssText =
                'padding:8px 10px;color:#cbd5e1;cursor:pointer;font-weight:600;';
            const note = document.createElement('div');
            note.textContent =
                'Read-only stored data. Use Properties, Access, or Components to make supported changes.';
            note.style.cssText =
                'padding:0 10px 8px;color:#94a3b8;font-size:10px;line-height:1.4;';
            const raw = document.createElement('pre');
            raw.textContent = JSON.stringify(definition, null, 2);
            raw.style.cssText =
                'margin:0;padding:10px;max-height:320px;overflow:auto;border-top:1px solid #374151;' +
                'color:#d1d5db;background:#111827;font:10px/1.45 ui-monospace,monospace;' +
                'white-space:pre-wrap;word-break:break-word;';
            details.append(summary, note, raw);
            wrapper.appendChild(details);
        }
        return wrapper;
    }

    _describeStoredFileState(data) {
        return describeFileStorageState(data);
    }

    _kindIcon(descriptor) {
        if (this.source === 'prefab' && descriptor.type !== 'core:file') return 'grid:copy';
        if (descriptor.type !== 'core:file') {
            return {
                'core:directory': 'grid:folder',
                'core:cube': 'grid:cube',
                'core:sphere': 'grid:sphere',
                'core:pyramid': 'grid:cone',
                'core:cylinder': 'grid:cylinder',
                'core:plane': 'grid:plane',
                'core:capsule': 'grid:capsule',
                'core:torus': 'grid:torus'
            }[descriptor.type] || 'grid:package';
        }
        return fileKindIcon(descriptor.data?.mimeType, descriptor.data?.name || '');
    }

    _describeKind(descriptor) {
        if (this.source === 'prefab') {
            const rootKind = this._describeObjectKind(descriptor);
            return `Prefab · ${rootKind} root`;
        }
        return this._describeObjectKind(descriptor);
    }

    _describeObjectKind(descriptor) {
        if (this._isFolder(descriptor)) {
            return descriptor.data?.origin === 'grid'
                ? 'Folder (created in Grid)'
                : 'Folder (imported)';
        }
        if (descriptor.type !== 'core:file') {
            const typeName = descriptor.type.split(':')[1] || descriptor.type;
            return `${typeName.charAt(0).toUpperCase()}${typeName.slice(1)} object`;
        }
        const data = descriptor.data || {};
        return describeFileKind(data.mimeType, data.name || descriptor.name || '');
    }

    _formatSize(bytes) {
        return formatFileSize(bytes);
    }

    _formatDate(value) {
        return formatTimestamp(value);
    }

    _describeOwner(owner) {
        if (!owner) return 'Unknown';
        const publicKey = String(owner);
        const users = this.grid.modules.get('core.users');
        const me = users?.api?.getCurrentUser?.();
        if (me?.publicKey === publicKey) return me.name ? `You (${me.name})` : 'You';
        const remote = users?.api?.getRemoteUser?.(publicKey);
        if (remote?.name) return remote.name;
        // The roster is keyed by connection id and only holds people who are
        // connected now; the known-peer directory answers for everyone else.
        const known = users?.api?.getKnownPeer?.(publicKey);
        if (known?.name) return known.name;
        return publicKey.length > 12 ? `${publicKey.slice(0, 12)}…` : publicKey;
    }

    _makeCopyable(element, read) {
        makeCopyable(this.grid, element, read);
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
            if (win.params?.source !== this.source || win.params?.key !== this.key) continue;
            if (tab) win.params.tab = tab;
            win.refresh?.();
        }
    }
}
