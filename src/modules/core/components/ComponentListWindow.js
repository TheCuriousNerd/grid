// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createComponentClipboardPayload } from './ComponentClipboard.js';
import { cloneJSON } from './ComponentRegistry.js';
import { searchComponentDefinitions } from './ComponentSearch.js';
import {
    COMPONENT_TEMPLATE_DRAG_MIME,
    ComponentDraftEditor
} from '../ui/ComponentEditor.js';
import { captureScrollOffsets } from '../ui/ScrollPreservation.js';
import { setGridIcon } from '../ui/icons/GridIcon.js';
import { enableTabStripWheelScroll } from '../ui/TabStripScroll.js';

export const COMPONENT_LIST_WINDOW_KIND = 'component-list';
const STYLE_ID = 'component-list-window-styles';

function targetKindFor(definition) {
    return definition?.targets?.includes?.('object')
        ? 'object'
        : definition?.targets?.[0] || 'object';
}

function isExternalOwner(owner) {
    return typeof owner !== 'string' || !owner.startsWith('core.');
}

/**
 * Managed, local-only workbench for reusable component defaults.
 *
 * Drafts never attach to a runtime directly. A drag serializes one through the
 * ordinary versioned component clipboard envelope; the destination editor then
 * uses pasteComponent(), which remains the permission, compatibility, asset,
 * stable-ID, and transaction boundary.
 */
export class ComponentListWindow {
    constructor(grid, getRegistry, previousState = null) {
        this.grid = grid;
        this.getRegistry = getRegistry;
        this.windowManager = null;
        this.disposeKind = null;
        this.roots = new Set();
        this.drafts = new Map();
        this.locked = previousState?.locked === true;
        this.activeTab = previousState?.activeTab === 'external' ? 'external' : 'built-in';
        this.destroyed = false;
        this._onDefinitionsChanged = null;

        if (this.locked && Array.isArray(previousState?.drafts)) {
            for (const entry of previousState.drafts) {
                if (typeof entry?.type !== 'string' || !entry.type || !entry.component) continue;
                this.drafts.set(entry.type, {
                    owner: entry.owner ?? null,
                    component: cloneJSON(entry.component, null)
                });
            }
        }
    }

    init() {
        if (!globalThis.document?.createElement) return false;
        const ui = this.grid.modules.get('core.ui');
        const manager = ui?.windowManager;
        if (!manager || typeof ui?.api?.registerWindowKind !== 'function') return false;
        if (this.windowManager === manager && this.disposeKind) return true;

        this.disposeKind?.();
        this.windowManager = manager;
        this._injectStyles();
        this.disposeKind = ui.api.registerWindowKind(
            COMPONENT_LIST_WINDOW_KIND,
            () => this._buildOptions()
        );
        if (!this._onDefinitionsChanged) {
            this._onDefinitionsChanged = () => {
                for (const root of [...this.roots]) this._render(root);
            };
            this.grid.modules.on?.('component:definitions-changed', this._onDefinitionsChanged);
        }
        return true;
    }

    open() {
        if (!this.init()) return null;
        const existing = [...(this.windowManager?.windows || [])].find(
            (win) => win.kind === COMPONENT_LIST_WINDOW_KIND
        );
        if (existing) {
            existing.activate?.();
            return existing;
        }
        if (!this.locked) this.drafts.clear();
        return this.grid.modules.get('core.ui')?.api?.createWindow?.({
            ...this._buildOptions(),
            kind: COMPONENT_LIST_WINDOW_KIND,
            params: {},
            x: Math.max(24, Math.round((globalThis.innerWidth || 1200) / 2 - 300)),
            y: 64
        }) || null;
    }

    captureState() {
        if (!this.locked) return {
            locked: false,
            activeTab: this.activeTab,
            drafts: []
        };
        return {
            locked: true,
            activeTab: this.activeTab,
            drafts: [...this.drafts].map(([type, entry]) => ({
                type,
                owner: entry.owner ?? null,
                component: cloneJSON(entry.component, null)
            })).filter((entry) => entry.component)
        };
    }

    resetAll() {
        this.drafts.clear();
        for (const root of [...this.roots]) this._render(root);
    }

    _registry() {
        return this.getRegistry?.() || null;
    }

    _definitions() {
        try {
            return this._registry()?.list?.() || [];
        } catch {
            return [];
        }
    }

    _ownerFor(type) {
        return this._registry()?.getEntry?.(type)?.owner ?? null;
    }

    _moduleLabel(owner) {
        if (typeof owner !== 'string' || !owner) return 'Unowned module';
        const module = this.grid.modules.list?.().find?.((entry) => entry?.id === owner);
        return module?.manifest?.name || owner;
    }

    _definitionMatchesTab(definition, tab = this.activeTab) {
        const external = isExternalOwner(this._ownerFor(definition?.type));
        return tab === 'external' ? external : !external;
    }

    _definitionMatchesQuery(definition, query) {
        // `object` or `space` on its own lists everything that kind accepts.
        if (definition?.targets?.includes?.(query)) return true;
        const owner = this._ownerFor(definition?.type);
        return [owner, this._moduleLabel(owner)].some((value) =>
            String(value || '').toLocaleLowerCase().includes(query));
    }

    _freshDraft(definition) {
        const registry = this._registry();
        if (!registry) return null;
        try {
            return registry.create(definition.type, cloneJSON(definition.startProperties, {}) || {}, {
                targetKind: targetKindFor(definition)
            });
        } catch {
            return null;
        }
    }

    _draftFor(definition) {
        const type = definition.type;
        const owner = this._ownerFor(type);
        const retained = this.drafts.get(type);
        if (retained && retained.owner === owner) {
            try {
                const prepared = this._registry()?.prepare?.(
                    retained.component,
                    targetKindFor(definition)
                );
                if (prepared?.known && !prepared.unsupportedVersion && !prepared.errors?.length) {
                    const component = cloneJSON(prepared.component, null);
                    this.drafts.set(type, { owner, component });
                    return component;
                }
            } catch {
                // A stale temporary draft simply falls back to current defaults.
            }
        }
        const component = this._freshDraft(definition);
        if (component) this.drafts.set(type, { owner, component });
        return component;
    }

    _setDraft(definition, component) {
        const next = cloneJSON(component, null);
        if (!next) return false;
        this.drafts.set(definition.type, {
            owner: this._ownerFor(definition.type),
            component: next
        });
        return true;
    }

    _resetDraft(definition) {
        this.drafts.delete(definition.type);
        return this._draftFor(definition);
    }

    _buildOptions() {
        const content = this._buildContent();
        return {
            title: 'Component List',
            content,
            width: 600,
            height: 580,
            minWidth: 400,
            minHeight: 280,
            privatePlacement: true,
            onDispose: () => content._disposeComponentList?.()
        };
    }

    _buildContent() {
        const root = document.createElement('div');
        root.className = 'component-list-window';
        const tabs = document.createElement('div');
        tabs.className = 'cl-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', 'Component sources');
        enableTabStripWheelScroll(tabs);
        const builtInTab = document.createElement('button');
        builtInTab.type = 'button';
        builtInTab.className = 'cl-tab';
        builtInTab.dataset.tab = 'built-in';
        builtInTab.setAttribute('role', 'tab');
        const externalTab = document.createElement('button');
        externalTab.type = 'button';
        externalTab.className = 'cl-tab';
        externalTab.dataset.tab = 'external';
        externalTab.setAttribute('role', 'tab');
        tabs.append(builtInTab, externalTab);
        const controls = document.createElement('div');
        controls.className = 'cl-controls';
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'cl-search';
        search.placeholder = 'Search all components';
        search.setAttribute('aria-label', 'Search the component list');
        search.addEventListener('keydown', (event) => event.stopPropagation());
        const lock = document.createElement('label');
        lock.className = 'cl-lock';
        const lockBox = document.createElement('input');
        lockBox.type = 'checkbox';
        lockBox.checked = this.locked;
        lockBox.title = 'Keep modified drafts when this window closes for this session';
        const lockText = document.createElement('span');
        lockText.textContent = 'Lock temporary values';
        lock.append(lockBox, lockText);
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'cl-button';
        reset.textContent = 'Reset All to Defaults';
        const summary = document.createElement('span');
        summary.className = 'cl-summary';
        controls.append(search, lock, reset, summary);
        const list = document.createElement('div');
        list.className = 'cl-list';
        root.append(tabs, controls, list);

        root._componentListState = {
            tabs: { builtInTab, externalTab },
            search,
            lockBox,
            summary,
            list,
            expanded: new Set(),
            editors: new Set()
        };
        const selectTab = (tab) => {
            this.activeTab = tab === 'external' ? 'external' : 'built-in';
            for (const other of this.roots) this._render(other);
        };
        builtInTab.addEventListener('click', () => selectTab('built-in'));
        externalTab.addEventListener('click', () => selectTab('external'));
        search.addEventListener('input', () => this._render(root));
        lockBox.addEventListener('change', () => {
            this.locked = lockBox.checked;
            for (const other of this.roots) {
                if (other !== root) other._componentListState.lockBox.checked = this.locked;
            }
        });
        reset.addEventListener('click', () => {
            this.resetAll();
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                'Component defaults reset',
                1800
            );
        });
        root._disposeComponentList = () => {
            this._destroyEditors(root);
            this.roots.delete(root);
            if (!this.roots.size && !this.locked) this.drafts.clear();
        };
        this.roots.add(root);
        this._render(root);
        return root;
    }

    _destroyEditors(root) {
        const state = root?._componentListState;
        if (!state) return;
        for (const editor of state.editors) editor.destroy?.();
        state.editors.clear();
    }

    _render(root) {
        const state = root?._componentListState;
        if (!state) return;
        // Expanding, resetting, or a definition change rebuilds every card in
        // the list. Put the window's scroll offset back afterwards so the card
        // the user is working in stays under the cursor.
        const restoreScroll = captureScrollOffsets(state.list);
        try {
            this._renderList(root, state);
        } finally {
            restoreScroll();
        }
    }

    _renderList(root, state) {
        this._destroyEditors(root);
        const query = state.search.value.trim().toLocaleLowerCase();
        const allDefinitions = this._definitions();
        const builtInCount = allDefinitions.filter((definition) =>
            this._definitionMatchesTab(definition, 'built-in')).length;
        const externalCount = allDefinitions.length - builtInCount;
        state.tabs.builtInTab.textContent = `Built-in (${builtInCount})`;
        state.tabs.externalTab.textContent = `External (${externalCount})`;
        for (const [tab, button] of Object.entries({
            'built-in': state.tabs.builtInTab,
            external: state.tabs.externalTab
        })) {
            const selected = tab === this.activeTab;
            button.classList.toggle('active', selected);
            button.setAttribute('aria-selected', String(selected));
            button.tabIndex = selected ? 0 : -1;
        }
        const tabDefinitions = allDefinitions.filter((definition) =>
            this._definitionMatchesTab(definition));
        // Search the whole tab at once: a component that matches every word
        // rules out the ones that match only some of them.
        const found = new Set(searchComponentDefinitions(tabDefinitions, query));
        const definitions = tabDefinitions.filter((definition) =>
            !query || found.has(definition) || this._definitionMatchesQuery(definition, query));
        const sourceLabel = this.activeTab === 'external' ? 'external' : 'built-in';
        state.summary.textContent = query && definitions.length !== tabDefinitions.length
            ? `${definitions.length} of ${tabDefinitions.length} ${sourceLabel} component types`
            : `${definitions.length} ${sourceLabel} component type${definitions.length === 1 ? '' : 's'}`;
        state.list.replaceChildren();

        if (!definitions.length) {
            const empty = document.createElement('div');
            empty.className = 'cl-empty';
            empty.textContent = query && tabDefinitions.length
                ? 'No matching components.'
                : this.activeTab === 'external'
                    ? 'No external modules currently provide components.'
                    : 'No built-in component definitions are currently installed.';
            state.list.appendChild(empty);
            return;
        }

        if (this.activeTab === 'external') {
            const modules = new Map();
            for (const definition of definitions) {
                const owner = this._ownerFor(definition.type);
                if (!modules.has(owner)) modules.set(owner, []);
                modules.get(owner).push(definition);
            }
            for (const [owner, entries] of [...modules].sort(([a], [b]) =>
                this._moduleLabel(a).localeCompare(this._moduleLabel(b)))) {
                const moduleSection = document.createElement('section');
                moduleSection.className = 'cl-module';
                const moduleHeading = document.createElement('h2');
                moduleHeading.className = 'cl-module-title';
                moduleHeading.textContent = this._moduleLabel(owner);
                const moduleId = document.createElement('span');
                moduleId.textContent = owner || 'owner unavailable';
                moduleHeading.appendChild(moduleId);
                moduleSection.appendChild(moduleHeading);
                this._appendCategoryGroups(moduleSection, root, entries);
                state.list.appendChild(moduleSection);
            }
            return;
        }

        this._appendCategoryGroups(state.list, root, definitions);
    }

    _appendCategoryGroups(parent, root, definitions) {
        const groups = new Map();
        for (const definition of definitions) {
            const category = definition.category || 'General';
            if (!groups.has(category)) groups.set(category, []);
            groups.get(category).push(definition);
        }
        for (const [category, entries] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
            const section = document.createElement('section');
            section.className = 'cl-category';
            const heading = document.createElement('h3');
            heading.textContent = category;
            section.appendChild(heading);
            entries.sort((a, b) => String(a.displayName || a.type)
                .localeCompare(String(b.displayName || b.type)));
            for (const definition of entries) {
                section.appendChild(this._buildDefinitionCard(root, definition));
            }
            parent.appendChild(section);
        }
    }

    _buildDefinitionCard(root, definition) {
        const state = root._componentListState;
        const component = this._draftFor(definition);
        const expanded = state.expanded.has(definition.type);
        const card = document.createElement('article');
        card.className = `cl-card${expanded ? ' expanded' : ''}`;
        card.dataset.componentType = definition.type;
        const header = document.createElement('div');
        header.className = 'cl-card-header';

        const drag = document.createElement('button');
        drag.type = 'button';
        drag.className = 'cl-drag';
        drag.textContent = '⠿';
        drag.draggable = !!component;
        drag.disabled = !component;
        drag.title = 'Drag this configured component into an object or space component editor';
        drag.setAttribute('aria-label', `Drag ${definition.displayName || definition.type}`);
        drag.addEventListener('dragstart', (event) => {
            const current = this.drafts.get(definition.type)?.component;
            if (!current || !event.dataTransfer) return;
            try {
                event.dataTransfer.effectAllowed = 'copy';
                event.dataTransfer.setData(
                    COMPONENT_TEMPLATE_DRAG_MIME,
                    JSON.stringify(createComponentClipboardPayload(current))
                );
                card.classList.add('dragging');
            } catch (error) {
                event.preventDefault();
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    error?.message || 'The component draft could not be dragged.',
                    3000
                );
            }
        });
        drag.addEventListener('dragend', () => card.classList.remove('dragging'));

        const expand = document.createElement('button');
        expand.type = 'button';
        expand.className = 'cl-expand';
        setGridIcon(expand, expanded ? 'chevronDown' : 'chevronRight', { size: 15 });
        expand.setAttribute('aria-label', expanded ? 'Collapse component defaults' : 'Expand component defaults');
        const copy = document.createElement('div');
        copy.className = 'cl-card-copy';
        const name = document.createElement('strong');
        name.textContent = definition.displayName || definition.type;
        const meta = document.createElement('span');
        meta.textContent = `${definition.type} · v${definition.version}`;
        copy.append(name, meta);
        const targets = document.createElement('span');
        targets.className = 'cl-targets';
        for (const target of definition.targets || []) {
            const badge = document.createElement('span');
            badge.textContent = target === 'space' ? 'Space' : 'Object';
            targets.appendChild(badge);
        }
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'cl-button cl-reset-one';
        reset.textContent = 'Reset';
        reset.title = `Reset ${definition.displayName || definition.type} to defaults`;
        reset.addEventListener('click', () => {
            this._resetDraft(definition);
            this._render(root);
        });
        const toggle = () => {
            if (expanded) state.expanded.delete(definition.type);
            else state.expanded.add(definition.type);
            this._render(root);
        };
        expand.addEventListener('click', toggle);
        copy.addEventListener('click', toggle);
        header.append(drag, expand, copy, targets, reset);
        card.appendChild(header);

        if (definition.description) {
            const description = document.createElement('p');
            description.className = 'cl-description';
            description.textContent = definition.description;
            card.appendChild(description);
        }
        if (!component) {
            const unavailable = document.createElement('div');
            unavailable.className = 'cl-empty';
            unavailable.textContent = 'Current defaults could not create a valid draft.';
            card.appendChild(unavailable);
            return card;
        }
        if (!expanded) return card;

        const enabled = document.createElement('label');
        enabled.className = 'cl-enabled';
        const enabledBox = document.createElement('input');
        enabledBox.type = 'checkbox';
        enabledBox.checked = component.enabled !== false;
        const enabledText = document.createElement('span');
        enabledText.textContent = 'Enabled when added';
        enabled.append(enabledBox, enabledText);
        enabledBox.addEventListener('change', () => {
            const current = this.drafts.get(definition.type)?.component;
            if (!current) return;
            this._setDraft(definition, { ...current, enabled: enabledBox.checked });
        });
        card.appendChild(enabled);

        const editor = new ComponentDraftEditor(this.grid, {
            definition,
            component,
            targetKind: targetKindFor(definition),
            onChange: (next) => this._setDraft(definition, next)
        });
        state.editors.add(editor);
        card.appendChild(editor.build());
        return card;
    }

    _injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .component-list-window{height:100%;min-height:0;overflow:hidden;box-sizing:border-box;display:flex;flex-direction:column;gap:9px;color:#e5e7eb;font:12px/1.4 Inter,system-ui,sans-serif}
            .cl-tabs{flex:0 0 auto;display:flex;gap:4px;border-bottom:1px solid rgba(255,255,255,.1);overflow-x:auto;scrollbar-width:thin;scrollbar-color:#555 transparent}.cl-tabs::-webkit-scrollbar{height:4px}.cl-tabs::-webkit-scrollbar-thumb{background:#555;border-radius:2px}.cl-tab{flex:0 0 auto;white-space:nowrap;border:0;border-bottom:2px solid transparent;background:transparent;color:#94a3b8;padding:7px 10px;font:inherit;cursor:pointer}.cl-tab:hover{color:#e2e8f0}.cl-tab.active{border-bottom-color:#818cf8;color:#f8fafc;background:rgba(99,102,241,.1)}.cl-tab:focus-visible{outline:2px solid rgba(129,140,248,.65);outline-offset:-2px}
            .cl-controls{flex:0 0 auto;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:7px;align-items:center;background:rgba(20,20,30,.98);padding-bottom:8px;border-bottom:1px solid rgba(255,255,255,.1)}
            .cl-search{grid-column:1/-1;box-sizing:border-box;width:100%;border:1px solid rgba(255,255,255,.16);border-radius:6px;background:#111827;color:#f8fafc;padding:7px 9px;font:inherit}.cl-search:focus{outline:2px solid rgba(129,140,248,.55);outline-offset:1px}
            .cl-lock{display:flex;align-items:center;gap:5px;color:#cbd5e1;white-space:nowrap}.cl-lock input,.cl-enabled input{accent-color:#6366f1}
            .cl-button{border:1px solid rgba(255,255,255,.16);border-radius:6px;background:rgba(255,255,255,.08);color:#e5e7eb;padding:5px 8px;font:inherit;cursor:pointer}.cl-button:hover{background:rgba(99,102,241,.24);border-color:rgba(129,140,248,.5)}
            .cl-summary{grid-column:1/-1;color:#64748b;font-size:10px}.cl-list{flex:1 1 0;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px}.cl-list> *{flex-shrink:0}.cl-module{display:flex;flex-direction:column;gap:7px;padding:9px;border:1px solid rgba(129,140,248,.18);border-radius:10px;background:rgba(49,46,129,.08)}.cl-module-title{display:flex;align-items:baseline;gap:7px;margin:0;color:#e0e7ff;font-size:12px}.cl-module-title span{color:#64748b;font:9px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace}.cl-category h3{margin:3px 0 6px;color:#94a3b8;text-transform:uppercase;letter-spacing:.08em;font-size:9px}.cl-card{margin-bottom:7px;border:1px solid rgba(255,255,255,.13);border-radius:9px;background:rgba(15,23,42,.72);overflow:hidden}.cl-card.dragging{opacity:.5}
            .cl-card-header{display:flex;align-items:center;gap:7px;padding:8px}.cl-drag,.cl-expand{border:0;background:transparent;color:#94a3b8;cursor:pointer;padding:2px}.cl-drag{font-size:14px;cursor:grab}.cl-drag:active{cursor:grabbing}.cl-drag:disabled{opacity:.35;cursor:not-allowed}.cl-card-copy{min-width:0;flex:1;cursor:pointer}.cl-card-copy strong,.cl-card-copy span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.cl-card-copy strong{color:#f8fafc}.cl-card-copy span{color:#64748b;font-size:9px}
            .cl-targets{display:flex;gap:3px}.cl-targets span{padding:2px 5px;border-radius:999px;background:rgba(99,102,241,.16);color:#c7d2fe;font-size:9px}.cl-reset-one{padding:3px 6px;font-size:10px}.cl-description{margin:0;padding:0 10px 8px;color:#94a3b8;font-size:10px}.cl-enabled{display:flex;align-items:center;gap:5px;margin:0 9px 7px;color:#cbd5e1}.component-draft-editor{padding:0 9px 9px}.cl-empty{padding:12px;text-align:center;color:#64748b;border:1px dashed rgba(255,255,255,.12);border-radius:7px}
            @media(max-width:520px){.cl-controls{grid-template-columns:1fr}.cl-summary{grid-column:1}.cl-targets{display:none}}
        `;
        document.head.appendChild(style);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const root of [...this.roots]) root._disposeComponentList?.();
        if (this._onDefinitionsChanged) {
            this.grid.modules.off?.('component:definitions-changed', this._onDefinitionsChanged);
            this._onDefinitionsChanged = null;
        }
        this.disposeKind?.();
        this.disposeKind = null;
        this.windowManager = null;
        globalThis.document?.getElementById?.(STYLE_ID)?.remove?.();
    }
}
