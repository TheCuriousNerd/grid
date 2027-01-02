// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    ListMarquee,
    resolveListClickSelection
} from '../ui/ListSelection.js';
import { listViewMenuItems, makeListMenuButton } from './ListViewMenu.js';
import { planBatchPlacement } from '../entities/BatchPlacement.js';
import { manageSvn, publishSvnVersion, reviewSvnConflicts } from '../ui/SvnReview.js';
import { importHistoryBackup, describeImport, saveHistoryBackup } from '../ui/HistoryBackup.js';
import { renderIconValue } from '../ui/icons/GridIcon.js';

function templateIcon(type) {
    return {
        'core:cube': 'grid:cube',
        'core:sphere': 'grid:sphere',
        'core:pyramid': 'grid:cone',
        'core:cylinder': 'grid:cylinder',
        'core:plane': 'grid:plane',
        'core:capsule': 'grid:capsule',
        'core:torus': 'grid:torus',
        'core:file': 'grid:file',
        'core:directory': 'grid:folder'
    }[type] || 'grid:package';
}

export class ObjectTemplatePane {
    constructor(grid, manager, { openProperties = null } = {}) {
        this.grid = grid;
        this._confirmationLifetime = new AbortController();
        this.manager = manager;
        this.openProperties = openProperties;
        this.placements = new Set();
    }

    build() {
        const pane = document.createElement('div');
        pane.className = 'ginv-pane ginv-template-pane';
        pane.setAttribute('role', 'tabpanel');
        pane.hidden = true;
        // Selected Prefab ids plus the Shift-range anchor.
        pane._templateState = {
            query: '',
            view: 'grid',
            sortBy: 'recent',
            sortDirection: 'desc',
            selection: new Set(),
            anchorId: null
        };

        const toolbar = document.createElement('div');
        toolbar.className = 'ginv-toolbar';
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'ginv-search';
        search.placeholder = 'Search Prefabs…';
        search.addEventListener('input', () => {
            pane._templateState.query = search.value;
            pane._templateState.selection.clear();
            pane._templateState.anchorId = null;
            this.render(pane);
        });
        search.addEventListener('keydown', (event) => event.stopPropagation());
        const state = pane._templateState;
        const apply = (changes) => {
            Object.assign(state, changes);
            this.render(pane);
        };
        const menu = makeListMenuButton(this.grid, () => [...listViewMenuItems({
            sorts: [['name', 'Name'], ['type', 'Type'], ['recent', 'Recent']],
            sortBy: state.sortBy,
            descending: state.sortDirection === 'desc',
            view: state.view,
            setSort: (sortBy) => apply({ sortBy }),
            setDescending: (value) => apply({ sortDirection: value ? 'desc' : 'asc' }),
            setView: (view) => apply({ view })
        }), { separator: true }, ...this._backupMenuItems(pane)]);
        toolbar.append(search, menu);
        pane._templateToolbar = { search, menu };

        const summary = document.createElement('div');
        summary.className = 'ginv-local-summary';
        pane._templateSummary = summary;

        const list = document.createElement('div');
        list.className = 'ginv-list ginv-grid gtemplate-list';
        list.tabIndex = 0;
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-multiselectable', 'true');
        list.setAttribute('aria-label', 'Prefabs');
        list.title = 'Click to select, Shift or Ctrl/Cmd click to extend, Ctrl/Cmd+A for all. '
            + 'Drag across empty space to box-select, then right-click to place or delete the group.';
        list.addEventListener('pointerdown', (event) => {
            if (event.button !== 0 || event.target?.closest?.('.gtemplate-card')) return;
            list.focus?.();
            this._startMarquee(event, pane);
        });
        list.addEventListener('contextmenu', (event) => {
            if (event.target?.closest?.('.gtemplate-card')) return;
            event.preventDefault();
            event.stopPropagation();
            this._showListMenu(event, pane);
        });
        pane._templateList = list;
        pane.append(toolbar, summary, list);
        this.render(pane);
        return pane;
    }

    refreshAll() {
        for (const pane of document.querySelectorAll('.ginv-template-pane')) this.render(pane);
    }

    destroy() {
        this._confirmationLifetime.abort();
        this._marquee?.destroy();
        this._marquee = null;
    }

    // --- Selection ---

    _startMarquee(event, pane) {
        this._marquee?.destroy();
        this._marquee = new ListMarquee({
            // A tiled view needs a real rectangle; rows use the narrower
            // vertical band so pointer travel across their width still counts.
            axis: pane._templateState?.view === 'grid' ? 'xy' : 'y',
            className: 'ginv-marquee',
            itemSelector: '.gtemplate-card',
            idOf: (card) => card.dataset?.prefabId ?? null,
            onSelect: (ids) => this._applySelection(pane, ids, { keepAnchor: true }),
            onEmptyClick: () => this._applySelection(pane, [])
        });
        this._marquee.start(event, pane._templateList, {
            baseIds: [...(pane._templateState?.selection || [])]
        });
    }

    _listedIds(pane) {
        return [...(pane?._templateList?.querySelectorAll?.('.gtemplate-card') || [])]
            .map((card) => card.dataset?.prefabId)
            .filter(Boolean)
            .map(String);
    }

    // Selection never rebuilds the pane: a marquee revises it per pointer move
    // and a rebuild would drop an inline rename that happens to be open.
    _applySelection(pane, ids, { keepAnchor = false, anchor = undefined } = {}) {
        const state = pane?._templateState;
        if (!state) return;
        state.selection.clear();
        for (const id of ids) state.selection.add(String(id));
        if (anchor !== undefined) state.anchorId = anchor;
        else if (!keepAnchor) state.anchorId = ids.length ? String(ids[ids.length - 1]) : null;
        this._syncSelection(pane);
    }

    _syncSelection(pane) {
        const state = pane?._templateState;
        if (!state) return;
        for (const card of pane._templateList?.querySelectorAll?.('.gtemplate-card') || []) {
            const selected = state.selection.has(String(card.dataset?.prefabId));
            card.classList.toggle('ginv-selected', selected);
            card.setAttribute('aria-selected', String(selected));
        }
        this._renderSelectionCount(pane);
    }

    _select(pane, id, event = {}) {
        const state = pane?._templateState;
        if (!state) return;
        const { ids, anchorId } = resolveListClickSelection({
            selectedIds: [...state.selection],
            orderedIds: this._listedIds(pane),
            anchorId: state.anchorId,
            targetId: id,
            toggle: !!(event.ctrlKey || event.metaKey),
            range: !!event.shiftKey
        });
        this._applySelection(pane, ids, { anchor: anchorId });
    }

    selectAll(pane) {
        const ids = this._listedIds(pane);
        this._applySelection(pane, ids, { anchor: ids[0] ?? null });
        return ids.length;
    }

    clearSelection(pane) {
        this._applySelection(pane, []);
    }

    // Selected Prefabs in listed order, resolved live so a definition deleted
    // by another window cannot be acted on from a stale card.
    _selectedTemplates(pane) {
        const state = pane?._templateState;
        if (!state?.selection.size) return [];
        const byId = new Map(this.manager.list().map((template) => [String(template.id), template]));
        return this._listedIds(pane)
            .filter((id) => state.selection.has(id))
            .map((id) => byId.get(id))
            .filter(Boolean);
    }

    _renderSelectionCount(pane) {
        const summary = pane?._templateSummary;
        if (!summary) return;
        const selected = pane._templateState?.selection?.size || 0;
        const base = summary.dataset?.listSummary ?? summary.textContent ?? '';
        summary.textContent = selected ? `${base} · ${selected} selected` : base;
    }

    // Also in the toolbar menu: an iPhone has no way to right-click.
    _backupMenuItems(pane) {
        const selected = this._selectedTemplates(pane);
        const [template] = selected;
        return [
            ...(selected.length === 1 && this.manager.history?.getRefs(template.id)?.head ? [{
                label: `Back Up “${template.name}”…`,
                icon: 'grid:download',
                action: () => this._backUp(template)
            }] : []),
            ...(selected.length === 1 && globalThis.gridDesktop?.prepareSvnPublish && this.manager.history?.getRefs(template.id)?.head ? [{
                label: 'Manage SVN…', icon: 'grid:upload',
                action: () => manageSvn(this.grid, this._confirmationLifetime.signal,
                    () => this.manager.history.svnStatus(template.id))
            }, {
                label: 'Publish to SVN…', icon: 'grid:upload',
                action: () => publishSvnVersion(this.grid, this._confirmationLifetime.signal,
                    (...args) => this.manager.history.publishSvn(template.id, ...args))
            }] : []),
            { label: 'Import Backup…', icon: 'grid:upload', action: () => this._importBackup() },
            ...(globalThis.gridDesktop?.readSvnHistory ? [{
                label: 'Open SVN…', icon: 'grid:upload', action: () => this._importBackup('svn')
            }] : []),
            ...(globalThis.gridDesktop?.importHistoryRepository ? [{
                label: 'Open Git Checkout…', icon: 'grid:upload', action: () => this._importBackup(true)
            }] : [])
        ];
    }

    _showListMenu(event, pane) {
        const listed = this._listedIds(pane).length;
        const selected = pane._templateState?.selection?.size || 0;
        this.grid.modules.get('core.ui')?.api?.showContextMenu?.(
            event.clientX, event.clientY, [
                { header: selected ? `${selected} selected` : 'Prefabs' },
                {
                    label: `Select All (${listed})`,
                    icon: 'grid:list',
                    disabled: !listed,
                    action: () => this.selectAll(pane)
                },
                {
                    label: 'Deselect All',
                    icon: 'grid:grid',
                    disabled: !selected,
                    action: () => this.clearSelection(pane)
                },
                { separator: true },
                ...this._backupMenuItems(pane)
            ]);
    }

    // Batch place/delete. Each Prefab keeps its own placement guard and error
    // handling, so one failure never aborts the rest of the group.
    _showBatchMenu(event, pane, selected) {
        const ui = () => this.grid.modules.get('core.ui')?.api;
        // One base point for the whole group. instantiate() re-derives the same
        // camera-forward point on every positionless call, so without this the
        // group would land in a single pile. Prefabs that author a spawn
        // position override still win on the axes they set.
        const placeAll = async ({ linked = false } = {}) => {
            const base = this.manager.placementBasePosition?.() ?? null;
            const positions = base ? planBatchPlacement(this.grid, base, selected.length) : [];
            let placed = 0;
            for (const [index, template] of selected.entries()) {
                const ok = await this._place(template, {
                    linked,
                    position: positions[index] ?? null,
                    notify: false
                });
                if (ok) placed++;
            }
            ui()?.showNotification?.(
                `Placed ${placed} of ${selected.length}${linked ? ' linked' : ''} Prefabs`,
                3000);
        };
        ui()?.showContextMenu?.(event.clientX, event.clientY, [
            { header: `${selected.length} Prefabs` },
            {
                label: `Place ${selected.length} in Space`,
                icon: 'grid:placeInSpace',
                action: () => placeAll()
            },
            {
                label: `Place ${selected.length} Linked`,
                icon: 'grid:link',
                action: () => placeAll({ linked: true })
            },
            { separator: true },
            {
                label: `Delete ${selected.length} Prefabs`,
                icon: 'grid:delete',
                submenu: [{
                    label: 'Confirm Delete',
                    icon: 'grid:warning',
                    action: async () => {
                        let removed = 0;
                        for (const template of selected) {
                            try {
                                await this.manager.remove(template.id);
                                removed++;
                            } catch (error) { /* reported in the summary below */ }
                        }
                        this.clearSelection(pane);
                        ui()?.showNotification?.(
                            `Deleted ${removed} of ${selected.length} Prefabs`, 3000);
                    }
                }]
            }
        ]);
    }

    render(pane) {
        const list = pane?._templateList;
        const summary = pane?._templateSummary;
        if (!list || !summary) return;
        const query = String(pane._templateState?.query || '').trim().toLocaleLowerCase();
        const gridView = pane._templateState?.view !== 'list';
        list.classList.toggle('ginv-grid', gridView);
        list.classList.toggle('ginv-rows', !gridView);
        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        const directionMultiplier = pane._templateState.sortDirection === 'desc' ? -1 : 1;
        const templates = this.manager.list()
            .filter((template) => !query || [template.name, template.type]
                .some((value) => String(value || '').toLocaleLowerCase().includes(query)))
            .sort((left, right) => {
                let comparison = 0;
                if (pane._templateState.sortBy === 'recent') {
                    comparison = (left.updatedAt || 0) - (right.updatedAt || 0);
                } else if (pane._templateState.sortBy === 'type') {
                    comparison = collator.compare(left.type || '', right.type || '');
                    if (!comparison) {
                        comparison = collator.compare(left.name || '', right.name || '');
                    }
                } else {
                    comparison = collator.compare(left.name || '', right.name || '');
                }
                return comparison * directionMultiplier;
            });
        const total = this.manager.prefabs?.length ?? this.manager.templates?.length ?? templates.length;
        summary.dataset.listSummary = query
            ? `${templates.length} of ${total} Prefabs`
            : `${templates.length} Prefab${templates.length === 1 ? '' : 's'} · Double-click to place`;
        summary.textContent = summary.dataset.listSummary;
        list.replaceChildren();

        // A Prefab deleted elsewhere, or filtered out by the search, must not
        // stay selected: a batch action would then reach a card nobody sees.
        const state = pane._templateState;
        const visible = new Set(templates.map((template) => String(template.id)));
        for (const id of [...(state?.selection || [])]) {
            if (!visible.has(id)) state.selection.delete(id);
        }
        if (state?.anchorId && !visible.has(state.anchorId)) state.anchorId = null;

        if (!templates.length) {
            const empty = document.createElement('div');
            empty.className = 'ginv-empty';
            empty.textContent = query
                ? `No Prefabs match “${pane._templateState.query.trim()}”`
                : 'No Prefabs yet. Right-click an object and choose Save as Prefab.';
            list.appendChild(empty);
            this._renderSelectionCount(pane);
            return;
        }
        for (const template of templates) list.appendChild(this._card(template, pane));
        this._renderSelectionCount(pane);
    }

    // A rendered preview of what the Prefab places, with the type icon as the
    // placeholder: a library saved before previews existed, or one whose
    // capture could not run, still reads as a card rather than a blank.
    _preview(template) {
        const preview = document.createElement('div');
        preview.className = 'ginv-preview';
        const icon = document.createElement('div');
        icon.className = 'ginv-icon';
        renderIconValue(icon, templateIcon(template.type), { size: 24 });
        preview.appendChild(icon);

        const dataUrl = String(template.thumbnail?.dataUrl || '');
        // Stored thumbnails are validated on the way in; this keeps a record
        // hand-edited into the store from reaching an <img> as anything but
        // an inline raster image.
        if (!/^data:image\/(?:webp|jpeg);base64,/.test(dataUrl)) return preview;
        const image = document.createElement('img');
        image.className = 'gtemplate-thumb';
        image.src = dataUrl;
        image.alt = '';
        image.draggable = false;
        image.setAttribute('aria-hidden', 'true');
        image.addEventListener('error', () => preview.replaceChildren(icon));
        preview.replaceChildren(image);
        return preview;
    }

    _card(template, pane = null) {
        const state = pane?._templateState || null;
        const card = document.createElement('div');
        card.className = 'ginv-tile gtemplate-card';
        card.tabIndex = 0;
        card.dataset.prefabId = String(template.id);
        card.setAttribute('role', 'option');
        const selected = !!state?.selection?.has(String(template.id));
        card.setAttribute('aria-selected', String(selected));
        if (selected) card.classList.add('ginv-selected');

        const preview = this._preview(template);
        const details = document.createElement('div');
        details.className = 'gtemplate-details';
        const name = document.createElement('div');
        name.className = 'ginv-name gtemplate-name';
        name.textContent = template.name;
        name.title = template.name;
        const kind = document.createElement('div');
        kind.className = 'ginv-sub';
        const externalCount = template.externalTargets?.length || 0;
        const objectCount = Number(template.preview?.objectCount) || 1;
        const excludedCount = template.excludedObjects?.length || 0;
        const dependencyCount = Number(template.preview?.dependencyCount)
            || template.nestedPrefabs?.length || (template.variant ? 1 : 0);
        kind.textContent = template.type.replace(/^core:/, '') +
            (objectCount > 1 ? ` · ${objectCount} objects` : '') +
            (template.revision ? ` · r${template.revision}` : '') +
            (template.variant ? ' · variant' : '') +
            (dependencyCount ? ` · ${dependencyCount} dependenc${dependencyCount === 1 ? 'y' : 'ies'}` : '') +
            (externalCount ? ` · ${externalCount} external link${externalCount === 1 ? '' : 's'}` : '') +
            (excludedCount ? ` · ${excludedCount} excluded` : '');
        if (externalCount || excludedCount) {
            kind.style.color = '#fbbf24';
            kind.title = [
                externalCount
                    ? 'External object targets are preserved and may be unresolved in another space'
                    : '',
                excludedCount
                    ? template.excludedObjects.map((item) => item.reason).join('; ')
                    : ''
            ].filter(Boolean).join('. ');
        }
        const place = document.createElement('button');
        place.type = 'button';
        place.className = 'ginv-btn';
        place.textContent = 'Place';
        place.style.marginTop = '4px';
        place.addEventListener('click', (event) => {
            event.stopPropagation();
            // The second click in a pointer double-click must not place a
            // duplicate. Keyboard activation reports detail 0 and remains
            // available.
            if (event.detail > 1) return;
            void this._place(template);
        });
        place.addEventListener('dblclick', (event) => event.stopPropagation());
        place.addEventListener('keydown', (event) => event.stopPropagation());
        const placeLinked = document.createElement('button');
        placeLinked.type = 'button';
        placeLinked.className = 'ginv-btn';
        placeLinked.textContent = 'Place Linked';
        placeLinked.style.marginTop = '4px';
        placeLinked.addEventListener('click', (event) => {
            event.stopPropagation();
            if (event.detail > 1) return;
            void this._place(template, { linked: true });
        });
        placeLinked.addEventListener('dblclick', (event) => event.stopPropagation());
        placeLinked.addEventListener('keydown', (event) => event.stopPropagation());
        details.append(name, kind);
        const actions = document.createElement('div');
        actions.className = 'gtemplate-actions';
        actions.append(place, placeLinked);
        card.append(preview, details, actions);
        card.addEventListener('click', (event) => {
            if (event.target?.closest?.('button, input')) return;
            event.stopPropagation();
            if (pane) this._select(pane, template.id, event);
        });
        card.addEventListener('dblclick', (event) => {
            if (event.target === card || !event.target?.closest?.('button, input')) {
                void this._place(template);
            }
        });
        card.addEventListener('keydown', (event) => {
            if (event.target === card && event.key === 'Enter') void this._place(template);
        });
        card.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            event.stopPropagation();
            // Right-clicking outside the selection retargets it; right-clicking
            // a member keeps the group so the menu can act on all of it.
            if (pane && !state?.selection?.has(String(template.id))) {
                this._applySelection(pane, [template.id]);
            }
            const selectedTemplates = pane ? this._selectedTemplates(pane) : [];
            if (selectedTemplates.length > 1) {
                this._showBatchMenu(event, pane, selectedTemplates);
                return;
            }
            this.grid.modules.get('core.ui')?.api?.showContextMenu?.(
                event.clientX,
                event.clientY,
                [
                    { header: template.name },
                    { label: 'Place in Space', icon: 'grid:placeInSpace', action: () => this._place(template) },
                    {
                        label: 'Place Linked',
                        icon: 'grid:link',
                        action: () => this._place(template, { linked: true })
                    },
                    {
                        label: 'Create Variant',
                        icon: 'grid:copy',
                        action: () => this._createVariant(template)
                    },
                    {
                        label: 'Inspect Dependencies',
                        icon: 'grid:tune',
                        action: () => this._inspectDependencies(template)
                    },
                    {
                        label: 'Properties',
                        icon: 'grid:settings',
                        action: () => this.openProperties?.(
                            template,
                            event.clientX,
                            event.clientY
                        )
                    },
                    { label: 'Rename', icon: 'grid:rename', action: () => this._beginRename(card, template) },
                    {
                        label: 'Update Preview',
                        icon: 'grid:refresh',
                        action: () => this._updateThumbnail(template)
                    },
                    ...(template.thumbnail ? [{
                        label: 'Clear Preview',
                        icon: 'grid:close',
                        action: () => this._clearThumbnail(template)
                    }] : []),
                    ...(this.manager.history?.getRefs(template.id)?.head ? [{
                        label: 'Back Up…',
                        icon: 'grid:download',
                        action: () => this._backUp(template)
                    }] : []),
                    { separator: true },
                    {
                        label: 'Delete Prefab',
                        icon: 'grid:delete',
                        action: () => this._delete(template)
                    }
                ],
                { prefabId: template.id, templateId: template.id }
            );
        });
        return card;
    }

    // `position` is null for an ordinary single placement, which lets the
    // manager pick its own camera-forward point. A batch passes one explicit
    // position per Prefab; `notify: false` lets the batch report once instead
    // of stacking a toast per item.
    async _place(template, { linked = false, position = null, notify = true } = {}) {
        const placementKey = `${template.id}:${linked ? 'linked' : 'detached'}`;
        if (this.placements.has(placementKey)) return false;
        this.placements.add(placementKey);
        const announce = (message, duration) => {
            if (notify) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.(message, duration);
            }
        };
        try {
            const entity = linked && this.manager.instantiateLinked
                ? await this.manager.instantiateLinked(template.id, position)
                : linked
                    ? await this.manager.instantiate(template.id, position, { linked: true })
                    : await this.manager.instantiate(template.id, position);
            announce(
                entity
                    ? `Placed ${linked ? 'linked ' : ''}${template.name}`
                    : `Could not place ${template.name}`,
                2500
            );
            return !!entity;
        } catch (error) {
            announce(error?.message || 'Could not place Prefab', 3500);
            return false;
        } finally {
            this.placements.delete(placementKey);
        }
    }

    // The Prefab's own linked instance is the faithful source; a single
    // selected object of the same type stands in for a detached placement,
    // which carries no link back to the definition.
    _selectedSource(template) {
        const ids = this.grid.modules.get('core.ui')?.api?.getSelectedObjectIds?.() || [];
        if (ids.length !== 1) return null;
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(ids[0]);
        return entity?.type === template.type ? entity : null;
    }

    // `false` means the manager found nothing live to render, which is the
    // only outcome the user can act on. A render that was attempted and
    // failed arrives as an error and keeps its own message rather than being
    // reported as a missing object.
    async _updateThumbnail(template) {
        const ui = () => this.grid.modules.get('core.ui')?.api;
        try {
            const updated = await this.manager.captureThumbnail?.(template.id, {
                entity: this._selectedSource(template)
            });
            ui()?.showNotification?.(
                updated
                    ? `Updated the preview for ${template.name}`
                    : 'Place this Prefab, or select the object it came from, then try again',
                3000
            );
        } catch (error) {
            ui()?.showNotification?.(error?.message || 'Could not update the preview', 3500);
        }
    }

    async _clearThumbnail(template) {
        try {
            await this.manager.clearThumbnail?.(template.id);
        } catch (error) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                error?.message || 'Could not clear the preview', 3500
            );
        }
    }

    async _createVariant(template) {
        const name = window.prompt?.('Variant name', `${template.name} Variant`);
        if (!name) return;
        try {
            await this.manager.createVariant(template.id, name);
        } catch (error) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                error?.message || 'Could not create Prefab Variant', 3500
            );
        }
    }

    _inspectDependencies(template) {
        const report = this.manager.inspectDependencies?.(template.id);
        const ui = this.grid.modules.get('core.ui')?.api;
        if (!report) {
            ui?.showNotification?.('Dependency inspection is unavailable', 3000);
            return;
        }
        if (report.error) {
            ui?.showNotification?.(report.error, 4500);
            return;
        }
        ui?.showNotification?.(
            `${report.dependencies.length - 1} dependencies · ${report.objectCount} objects · ` +
            `${report.nestingDepth} nested levels`,
            4000
        );
    }

    _beginRename(card, template) {
        const name = card.querySelector('.gtemplate-name');
        if (!name) return;
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'ginv-rename';
        input.value = template.name;
        name.replaceWith(input);
        let finished = false;
        const finish = async (save) => {
            if (finished) return;
            finished = true;
            if (save) await this.manager.rename(template.id, input.value);
            else this.refreshAll();
        };
        input.addEventListener('keydown', (event) => {
            event.stopPropagation();
            if (event.key === 'Enter') void finish(true);
            if (event.key === 'Escape') void finish(false);
        });
        input.addEventListener('blur', () => void finish(true));
        input.focus();
        input.select();
    }

    async _backUp(template) {
        const { signal } = this._confirmationLifetime;
        const notify = (message) => this.grid.modules.get('core.ui')?.api?.showNotification?.(message, 4500);
        try {
            const saved = await saveHistoryBackup(
                this.grid, (options) => this.manager.history.exportRepository(template.id, options), signal
            );
            if (saved) notify(`Saved ${saved}`);
        } catch (error) {
            notify(error?.message || 'Could not back up this Prefab');
        }
    }

    // Shows what arrived, then adds it, or records it as the newest version of
    // the same Prefab when that is already here.
    async _importBackup(repository = false) {
        const { signal } = this._confirmationLifetime;
        const ui = () => this.grid.modules.get('core.ui')?.api;
        const history = this.manager.history;
        if (!history) return;
        let result = null;
        let adopting = false;
        try {
            result = await importHistoryBackup(this.grid, signal, repository,
                (file, options) => history.importFile(file, options));
            if (!result || signal.aborted) return;
            if (result.unchanged) {
                ui()?.showNotification?.(describeImport(result), 3500);
                return;
            }
            const stored = await history.definitionAt(result.head);
            if (!stored) throw new Error('This backup holds no Prefab this version of Grid can open');
            const access = await history.store.inspectAccess(result.head);
            const existing = this.manager.get(stored.id);
            // Definitions can be edited in place, including legacy objects
            // without a revision counter. Compare the approved contents too.
            const approved = JSON.stringify(existing);
            const assertCurrent = () => {
                const current = this.manager.get(stored.id);
                if (signal.aborted || current !== existing || JSON.stringify(current) !== approved) {
                    throw new Error('That Prefab changed while you were deciding. Import it again.');
                }
            };
            if (existing && result.source) {
                adopting = true;
                const merged = await history.mergeSvn(existing.id, result.head, result.importId, {
                    assertCurrent, review: conflicts => reviewSvnConflicts(this.grid, conflicts, signal),
                    approve: changes => ui()?.confirm?.({ title: 'Merge SVN changes into this Prefab?',
                        message: describeImport(result) + '\n\n' + changes + 'Linked instances update after the merge.',
                        confirmLabel: 'Merge Prefab', signal })
                });
                adopting = false;
                if (merged) ui()?.showNotification?.('Merged ' + stored.name, 3500);
                return;
            }
            const changes = result.source ? await history.previewSvnChanges(existing, stored) : '';
            assertCurrent();
            const accepted = await ui()?.confirm?.({
                title: existing ? 'Replace this Prefab?' : 'Add this Prefab?',
                message: `“${stored.name}”. ${describeImport(result)}.\n\n`
                    + changes
                    + (access.level === 'view'
                        ? `It uses newer versions of ${access.missing.join(', ')}. Those parts may not run here.\n\n`
                        : '')
                    + (existing
                        ? `You already have “${existing.name}”. Its content is replaced and linked copies update; `
                            + 'how it is now stays in its history.'
                        : 'It is added to your Prefabs.'),
                confirmLabel: existing ? 'Replace Prefab' : 'Add Prefab',
                signal
            });
            if (accepted === true && !signal.aborted) {
                assertCurrent();
                if (existing) {
                    if (!await history.revert(stored.id, result.head, {
                        incoming: true, importId: result.importId, assertCurrent
                    })) {
                        throw new Error('Could not replace that Prefab');
                    }
                } else {
                    adopting = true;
                    const added = await history.adoptImported(result.head, { importId: result.importId });
                    adopting = false;
                    if (!added.ok) throw new Error(added.reason === 'invalid-dependencies'
                        ? `${added.message}. Check the base and nested Prefabs before importing again.`
                        : 'This Prefab could not be added here');
                }
                ui()?.showNotification?.(`${existing ? 'Replaced' : 'Added'} ${stored.name}`, 3500);
            }
        } catch (error) {
            ui()?.showNotification?.(error?.message || 'Could not import that backup', 4500);
        } finally {
            // Nothing else lists these, so a declined import must not linger.
            // A failed adoption still needs its pending refs for a retry.
            for (const { head, importId } of adopting ? [] : history.listIncoming()) {
                if (result && (result.importId ? importId === result.importId : head === result.head)) {
                    await history.discardIncoming(head, importId).catch(() => {});
                }
            }
        }
    }

    async _delete(template) {
        if (!await this.grid.modules.get('core.ui')?.api?.confirm?.({
            title: 'Delete Prefab?', message: `Move the Prefab “${template.name}” to Trash?`,
            confirmLabel: 'Move to Trash', signal: this._confirmationLifetime.signal
        }) || this._confirmationLifetime.signal.aborted) return;
        try {
            await this.manager.remove(template.id);
        } catch (error) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                error?.message || 'Could not delete Prefab',
                4500
            );
        }
    }
}

// Preferred name for new code; ObjectTemplatePane remains the compatibility
// export while the persisted tab/CSS identifiers stay unchanged in version 1.
export const PrefabPane = ObjectTemplatePane;
