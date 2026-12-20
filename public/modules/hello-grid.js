// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Hello Grid is the deliberately feature-rich external-module example.
//
// Install it from Grid's Console (`):
//   mod install /modules/hello-grid.js
//
// It demonstrates the extension points a normal module should prefer:
// - a managed circular launcher widget with Settings → UI → Buttons recovery
// - a stable managed-window kind that can be placed in the world
// - module-owned settings and profile-local storage
// - Help pages, Cyberdeck module actions, and a Console command
// - permission-aware active-world edits
// - tracked hooks/listeners and state-preserving hot reload
//
// External modules are plain ES modules loaded over HTTP. They cannot use
// bare imports such as "three"; resolve live Grid modules through
// grid.modules.get(...) and use window.THREE only when Three.js is needed.

const MODULE_ID = 'ext.hello-grid';
const WINDOW_KIND = `${MODULE_ID}:welcome`;
const WIDGET_KIND = `${MODULE_ID}:launcher`;
const WIDGET_ID = WIDGET_KIND;
const MANUAL_PAGE_ID = `${MODULE_ID}:manual`;
const COMMANDS_PAGE_ID = `${MODULE_ID}:commands`;
const PREFERENCES_KEY = 'preferences';

const LAUNCHER_SIZE = 48;
const LAUNCHER_GAP = 10;
const LAUNCHER_EDGE = 20;
const LAUNCHER_SNAP_DISTANCE = 80;
const LAUNCHER_DRAG_THRESHOLD = 5;

const ACCENTS = Object.freeze({
    violet: { label: 'Violet', color: '#8b5cf6', soft: '#c4b5fd', rgb: '139, 92, 246' },
    cyan: { label: 'Cyan', color: '#06b6d4', soft: '#a5f3fc', rgb: '6, 182, 212' },
    green: { label: 'Green', color: '#22c55e', soft: '#bbf7d0', rgb: '34, 197, 94' },
    amber: { label: 'Amber', color: '#f59e0b', soft: '#fde68a', rgb: '245, 158, 11' }
});

const DEFAULT_PREFERENCES = Object.freeze({
    displayName: 'Explorer',
    accent: 'violet',
    showTips: true,
    celebrateOnOpen: true
});

function element(tagName, className = '', text = '') {
    const node = document.createElement(tagName);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

function button(label, className = 'hello-grid-button') {
    const node = element('button', className, label);
    node.type = 'button';
    return node;
}

function normalizePreferences(value) {
    const supplied = value && typeof value === 'object' ? value : {};
    const displayName = String(supplied.displayName || DEFAULT_PREFERENCES.displayName)
        .trim()
        .slice(0, 40) || DEFAULT_PREFERENCES.displayName;
    return {
        displayName,
        accent: Object.hasOwn(ACCENTS, supplied.accent)
            ? supplied.accent
            : DEFAULT_PREFERENCES.accent,
        showTips: supplied.showTips !== false,
        celebrateOnOpen: supplied.celebrateOnOpen !== false
    };
}

function formatDuration(totalSeconds) {
    const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return minutes ? `${minutes}m ${remainder}s` : `${remainder}s`;
}

export const manifest = {
    id: MODULE_ID,
    name: 'Hello Grid',
    icon: 'grid:cube',
    version: '2.0.2',
    description: 'Reference module with a launcher widget, managed window, settings, Help, storage, and world actions',
    dependencies: ['core.console', 'core.entities', 'core.scene', 'core.ui']
};

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.views = new Set();
        this.spawnedIds = new Set(ctx.previousState?.spawnedIds || []);
        this.activeSeconds = Number(ctx.previousState?.activeSeconds) || 0;
        this.disposed = false;
        this._spawnGeneration = 0;
        this._lastRenderedSecond = -1;

        this._installStyles(ctx);

        const ui = grid.modules.get('core.ui')?.api;
        if (!ui) throw new Error('Hello Grid requires the core.ui module');

        // Stable kinds separate serializable identity from fresh DOM. Always
        // track their disposers: managed-window kinds are not owner-purged,
        // while the widget disposer is token-aware across core.ui reloads.
        ctx.use(ui.registerWindowKind(
            WINDOW_KIND,
            () => this._buildWindowOptions()
        ));

        ctx.use(ui.registerWidgetKind(
            WIDGET_KIND,
            () => this._buildLauncherDefinition(),
            {
                owner: grid.moduleId,
                label: 'Hello Grid button',
                description: 'Round launcher for the Hello Grid example window. Hide or reposition it here.',
                defaultPlacement: 'bottom-right',
                defaultVisible: true,
                configurable: true
            }
        ));

        // A stable instance id lets WidgetManager persist visibility, corner,
        // free position, and movement lock across reloads and restarts.
        ui.createWidget({
            id: WIDGET_ID,
            kind: WIDGET_KIND,
            params: {}
        });

        this._registerSettings(ui, ctx);
        this._registerHelp(ui, ctx);
        this._registerActions(ui, ctx);

        // Scope the hook to this module's explicitly marked example objects.
        // Hooks must return undefined when they do not intend to change input.
        ctx.hooks.register('entity:spawn', (data) => {
            if (data?.helloGridExample !== true || !data.position) return undefined;
            if (data.position.y >= 0.25) return undefined;
            return {
                ...data,
                position: { ...data.position, y: 0.25 }
            };
        });

        // grid.modules.on is routed through ctx, so this listener disappears
        // automatically on unload. Re-resolve dependencies inside callbacks.
        grid.modules.on('entity:removed', ({ id }) => {
            this.spawnedIds.delete(id);
        });
        grid.modules.on('entity:spawned', ({ entity }) => {
            this._trackExampleEntity(entity);
        });
        grid.modules.on(`${MODULE_ID}:preferences-changed`, () => {
            this._refreshViews();
        });

        const consoleApi = grid.modules.get('core.console')?.api;
        ctx.use(consoleApi?.registerCommand?.(
            'hello',
            (args = []) => this._runConsoleCommand(args),
            'Open Hello Grid, show its guide, or create the example cube ring',
            {
                owner: grid.moduleId,
                usage: 'hello [open|help|ring]',
                examples: ['hello', 'hello help', 'hello ring'],
                category: 'Examples'
            }
        ));

        ui.showNotification?.(
            'Hello Grid loaded — use the round 👋 button or run "hello"',
            4200
        );
    },

    _registerSettings(ui, ctx) {
        ctx.use(ui.registerSettingsSection({
            id: `${this.grid.moduleId}:options`,
            label: 'Hello Grid',
            description: 'Example module-owned preferences stored in its scoped profile namespace.',
            icon: '👋',
            order: 1000,
            render: (container, { notify } = {}) => {
                const preferences = this._preferences();

                const intro = element(
                    'p',
                    'hello-grid-settings-copy',
                    'These controls belong to the module. Show or hide the launcher in Settings → UI → Buttons. Drag it to move it.'
                );
                container.appendChild(intro);

                const nameRow = this._settingsRow(
                    'Greeting name',
                    'Used only inside the Hello Grid window.'
                );
                const name = element('input', 'hello-grid-settings-input');
                name.type = 'text';
                name.maxLength = 40;
                name.value = preferences.displayName;
                name.setAttribute('aria-label', 'Hello Grid greeting name');
                name.addEventListener('change', () => {
                    const next = String(name.value || '').trim().slice(0, 40)
                        || DEFAULT_PREFERENCES.displayName;
                    name.value = next;
                    this._savePreferences({ displayName: next });
                    notify?.('Hello Grid greeting updated');
                });
                nameRow.appendChild(name);
                container.appendChild(nameRow);

                const accentRow = this._settingsRow(
                    'Accent',
                    'Updates every open Hello Grid surface.'
                );
                const accent = element('select', 'hello-grid-settings-select');
                accent.setAttribute('aria-label', 'Hello Grid accent');
                for (const [value, definition] of Object.entries(ACCENTS)) {
                    const option = element('option', '', definition.label);
                    option.value = value;
                    option.selected = value === preferences.accent;
                    accent.appendChild(option);
                }
                accent.addEventListener('change', () => {
                    this._savePreferences({ accent: accent.value });
                    notify?.('Hello Grid accent updated');
                });
                accentRow.appendChild(accent);
                container.appendChild(accentRow);

                container.appendChild(this._settingsToggle(
                    'Show learning tips',
                    'Displays small implementation notes in the example window.',
                    preferences.showTips,
                    (checked) => this._savePreferences({ showTips: checked })
                ));
                container.appendChild(this._settingsToggle(
                    'Celebrate when opened',
                    'Shows a short Grid notification from the launcher.',
                    preferences.celebrateOnOpen,
                    (checked) => this._savePreferences({ celebrateOnOpen: checked })
                ));

                const actions = element('div', 'hello-grid-settings-actions');
                const showLauncher = button('Show launcher', 'hello-grid-button hello-grid-button--quiet');
                showLauncher.addEventListener('click', () => {
                    this.grid.modules.get('core.ui')?.api?.setWidgetVisible?.(WIDGET_ID, true);
                    notify?.('Hello Grid launcher shown');
                });
                const openWindow = button('Open example');
                openWindow.addEventListener('click', () => void this.open());
                actions.append(showLauncher, openWindow);
                container.appendChild(actions);
            }
        }, { owner: this.grid.moduleId }));
    },

    _settingsRow(label, description) {
        const row = element('label', 'hello-grid-settings-row');
        const copy = element('span', 'hello-grid-settings-label');
        copy.append(
            element('strong', '', label),
            element('small', '', description)
        );
        row.appendChild(copy);
        return row;
    },

    _settingsToggle(label, description, checked, onChange) {
        const row = this._settingsRow(label, description);
        const input = element('input', 'hello-grid-settings-toggle');
        input.type = 'checkbox';
        input.checked = checked;
        input.setAttribute('aria-label', label);
        input.addEventListener('change', () => onChange(input.checked));
        row.appendChild(input);
        return row;
    },

    _registerHelp(ui, ctx) {
        ctx.use(ui.registerHelpPage({
            id: MANUAL_PAGE_ID,
            icon: '👋',
            title: 'Hello Grid Module',
            blurb: 'A working reference for widgets, windows, settings, storage, Help, and world actions.',
            section: 'Extensions',
            order: 1000,
            keywords: [
                'hello', 'sample', 'example', 'module', 'widget', 'window',
                'settings', 'storage', 'hot reload', 'cube ring'
            ],
            related: ['extensions', 'objects', 'console', COMMANDS_PAGE_ID],
            html: `
                <p><code>ext.hello-grid</code> is Grid's executable module reference. Its round
                launcher is a configurable managed widget; clicking it opens a stable managed
                window that can also be placed in the world. Drag the launcher to move it. Show or hide it in
                <strong>Cyberdeck → Settings → UI → Buttons</strong>.</p>
                <h3 id="surfaces">Managed surfaces</h3>
                <p>The module registers widget and window <em>kinds</em>, then creates instances
                with stable ids and serializable params. Grid owns layout, dragging, visibility,
                window chrome, placement, and hot-reload reconstruction; the module owns only its
                fresh DOM and feature behavior.</p>
                <h3 id="settings">Settings and storage</h3>
                <p><strong>Settings → Module Settings → Hello Grid</strong> renders controls owned
                by this module. Values are stored through the scoped <code>grid.storage</code>
                namespace, so another module cannot accidentally collide with them. Uninstalling
                leaves that data available for a reinstall until the user explicitly chooses
                <em>Clear related data</em>.</p>
                <h3 id="world">World actions and lifecycle</h3>
                <p>The cube-ring action uses <code>core.ui</code>'s permission-aware active-world
                spawn path, keeping normal permissions, undo, persistence, and remote authority.
                Registrations are owner-tagged and their disposers go through <code>ctx.use()</code>.
                Bus listeners, DOM resources, and the example hook are tracked by the module
                context. A hot reload carries live ids forward; a real unload removes the objects
                the example created.</p>
                <p>See <a href="#help/${COMMANDS_PAGE_ID}">the command reference</a>,
                <a href="#help/extensions">Grid's extension guide</a>, or
                <a href="https://github.com/TheCuriousNerd/grid/blob/main/public/modules/hello-grid.js">the complete source</a>.</p>
            `
        }, { owner: this.grid.moduleId }));

        // This second page uses a DOM builder instead of static markup. Help's
        // createLink helper keeps cross-page links independent of URL details.
        ctx.use(ui.registerHelpPage({
            id: COMMANDS_PAGE_ID,
            icon: '⌨',
            title: 'Hello Grid Commands',
            blurb: 'Console and launcher entry points supplied by the example module.',
            section: 'Extensions',
            order: 1001,
            keywords: ['hello', 'command', 'console', 'open', 'ring'],
            related: [MANUAL_PAGE_ID, 'console'],
            searchText: 'hello open help ring Console commands example module',
            build: ({ createLink }) => {
                const root = element('div');
                root.appendChild(element(
                    'p',
                    '',
                    'The owner-tagged command is removed automatically when the module unloads.'
                ));
                const list = element('ul');
                for (const [command, description] of [
                    ['hello', 'Open or focus the managed Hello Grid window.'],
                    ['hello help', 'Open the module guide in Grid Help.'],
                    ['hello ring', 'Create six permission-aware example cubes.']
                ]) {
                    const item = element('li');
                    item.append(
                        element('code', '', command),
                        document.createTextNode(` — ${description}`)
                    );
                    list.appendChild(item);
                }
                root.append(list, element('p'));
                root.lastElementChild.append(
                    document.createTextNode('Back to '),
                    createLink(MANUAL_PAGE_ID, 'the Hello Grid module guide'),
                    document.createTextNode('.')
                );
                return root;
            }
        }, { owner: this.grid.moduleId }));
    },

    _registerActions(ui, ctx) {
        ctx.use(ui.registerModuleAction({
            id: `${this.grid.moduleId}:open`,
            label: 'Open Hello Grid',
            icon: '👋',
            description: 'Open the example module window',
            primary: true,
            order: 0,
            run: () => this.open()
        }, { owner: this.grid.moduleId }));

        ctx.use(ui.registerModuleAction({
            id: `${this.grid.moduleId}:guide`,
            label: 'Open module guide',
            icon: '❔',
            description: 'Read the example Help page',
            order: 10,
            run: () => this.openHelp()
        }, { owner: this.grid.moduleId }));

        ctx.use(ui.registerModuleAction({
            id: `${this.grid.moduleId}:spawn-ring`,
            label: 'Spawn hello ring',
            icon: '🧊',
            description: 'Create the example cube ring in the active world',
            order: 20,
            run: () => this.spawnRing()
        }, { owner: this.grid.moduleId }));
    },

    _buildLauncherDefinition() {
        const launcher = button('👋', 'hello-grid-launcher');
        launcher.title = 'Open Hello Grid';
        launcher.setAttribute('aria-label', 'Open Hello Grid');

        let drag = null;
        let dragListeners = null;
        let suppressClick = false;

        const detachDragListeners = () => {
            if (!dragListeners) return;
            globalThis.window?.removeEventListener?.('mousemove', dragListeners.move);
            globalThis.window?.removeEventListener?.('mouseup', dragListeners.up);
            globalThis.window?.removeEventListener?.('blur', dragListeners.blur);
            dragListeners = null;
        };

        const finishDrag = () => {
            const finished = drag;
            drag = null;
            detachDragListeners();
            if (!finished) return;
            finished.widget.el.classList.remove('grid-widget--dragging');
            if (!finished.moved) return;

            suppressClick = true;
            globalThis.setTimeout?.(() => {
                suppressClick = false;
            }, 0);
            finished.widget.setPosition(finished.x, finished.y);
            finished.widget.snapToCorner({
                distance: LAUNCHER_SNAP_DISTANCE,
                grouping: true
            });
        };

        const moveDrag = (event) => {
            if (!drag || drag.widget.movementLocked) return;
            if (!drag.moved) {
                const distance = Math.hypot(
                    event.clientX - drag.startX,
                    event.clientY - drag.startY
                );
                if (distance < LAUNCHER_DRAG_THRESHOLD) return;
                drag.moved = true;
                const bounds = drag.widget.el.getBoundingClientRect();
                drag.offsetX = drag.startX - bounds.left;
                drag.offsetY = drag.startY - bounds.top;
                drag.widget.el.classList.add('grid-widget--dragging');
            }
            const layer = drag.widget.el.closest?.('.grid-widget-layer');
            const layerBounds = layer?.getBoundingClientRect?.() || { left: 0, top: 0 };
            drag.x = event.clientX - layerBounds.left - drag.offsetX;
            drag.y = event.clientY - layerBounds.top - drag.offsetY;
            // Preview directly and commit once on mouseup. The public handle
            // then performs viewport clamping, persistence, and corner snap;
            // module code does not need WidgetManager internals.
            drag.widget.el.style.left = `${drag.x}px`;
            drag.widget.el.style.top = `${drag.y}px`;
        };

        const beginDrag = (event) => {
            const widget = this.grid.modules.get('core.ui')?.api?.getWidget?.(WIDGET_ID);
            if (event.button !== 0 || !widget || widget.movementLocked) return;
            event.preventDefault();
            event.stopPropagation();
            detachDragListeners();
            drag = {
                widget,
                startX: event.clientX,
                startY: event.clientY,
                moved: false,
                offsetX: 0,
                offsetY: 0,
                x: widget.x,
                y: widget.y
            };
            const move = (moveEvent) => moveDrag(moveEvent);
            const up = () => finishDrag();
            const blur = () => finishDrag();
            globalThis.window?.addEventListener?.('mousemove', move);
            globalThis.window?.addEventListener?.('mouseup', up);
            globalThis.window?.addEventListener?.('blur', blur);
            dragListeners = { move, up, blur };
        };

        const onClick = (event) => {
            if (suppressClick) {
                suppressClick = false;
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            void this.open();
        };
        launcher.addEventListener('mousedown', beginDrag);
        launcher.addEventListener('click', onClick);

        const view = {
            root: launcher,
            applyPreferences: (preferences) => {
                const accent = ACCENTS[preferences.accent];
                launcher.style.setProperty('--hello-accent', accent.color);
                launcher.style.setProperty('--hello-accent-soft', accent.soft);
                launcher.style.setProperty('--hello-accent-rgb', accent.rgb);
            },
            updateRuntime: () => {},
            dispose: () => {
                finishDrag();
                launcher.removeEventListener('mousedown', beginDrag);
                launcher.removeEventListener('click', onClick);
                this.views.delete(view);
            }
        };
        this.views.add(view);
        view.applyPreferences(this._preferences());

        return {
            chrome: 'bare',
            content: launcher,
            width: LAUNCHER_SIZE,
            className: 'hello-grid-launcher-widget',
            ariaLabel: 'Hello Grid launcher',
            cornerSnapping: {
                size: LAUNCHER_SIZE,
                gap: LAUNCHER_GAP,
                edge: LAUNCHER_EDGE,
                snapDistance: LAUNCHER_SNAP_DISTANCE
            },
            cornerSlot: {
                corner: 'bottom-right',
                axis: 'vertical',
                index: 2
            },
            contextMenuItems: (widget) => [
                {
                    label: 'Open Hello Grid',
                    icon: '👋',
                    action: () => void this.open()
                },
                {
                    label: 'Open module guide',
                    icon: '❔',
                    action: () => this.openHelp()
                },
                { separator: true },
                {
                    label: 'Hide Hello button',
                    icon: '✕',
                    action: () => widget.hide()
                }
            ],
            onDestroy: () => view.dispose()
        };
    },

    _buildWindowOptions() {
        const view = this._buildWelcomeView();
        return {
            title: 'Hello Grid',
            content: view.root,
            width: 620,
            height: 610,
            minWidth: 420,
            minHeight: 360,
            resizable: true,
            placeable: true,
            onDispose: () => view.dispose()
        };
    },

    _buildWelcomeView() {
        const root = element('div', 'hello-grid-window');
        const hero = element('section', 'hello-grid-hero');
        const eyebrow = element('div', 'hello-grid-eyebrow', 'EXTERNAL MODULE REFERENCE');
        const title = element('h1');
        const summary = element(
            'p',
            'hello-grid-summary',
            'A small, real module that demonstrates Grid-native surfaces, settings, storage, lifecycle, and world actions.'
        );
        hero.append(eyebrow, title, summary);

        const actions = element('div', 'hello-grid-actions');
        const greet = button('Say hello');
        const spawn = button('Create cube ring', 'hello-grid-button hello-grid-button--quiet');
        const help = button('Read the guide', 'hello-grid-button hello-grid-button--quiet');
        actions.append(greet, spawn, help);
        hero.appendChild(actions);

        const metrics = element('section', 'hello-grid-metrics');
        const countValue = element('strong', '', '0');
        const runtimeValue = element('strong', '', formatDuration(this.activeSeconds));
        metrics.append(
            this._metric('Greetings saved', countValue),
            this._metric('Active this load', runtimeValue),
            this._metric('Module version', element('strong', '', manifest.version))
        );

        const features = element('section', 'hello-grid-feature-grid');
        for (const [icon, heading, copy] of [
            ['◉', 'Managed widget', 'Stable kind, circular launcher, corner snapping, movement lock, and Settings → UI → Buttons recovery.'],
            ['▣', 'Managed window', 'Fresh DOM inside standard Grid chrome, with resize, minimize, privacy, and world placement.'],
            ['⚙', 'Scoped settings', 'Module controls persist through grid.storage without touching Grid-owned user settings.'],
            ['↻', 'Clean lifecycle', 'Owner-tagged registries, tracked listeners, fresh builders, and hot-reload state carry-over.']
        ]) {
            const card = element('article', 'hello-grid-feature');
            card.append(
                element('span', 'hello-grid-feature-icon', icon),
                element('h2', '', heading),
                element('p', '', copy)
            );
            features.appendChild(card);
        }

        const tip = element(
            'aside',
            'hello-grid-tip',
            'Tip: right-click the round launcher to hide it or lock its position. Restore it from Cyberdeck → Settings → UI → Buttons.'
        );
        root.append(hero, metrics, features, tip);

        const updateCount = () => {
            countValue.textContent = String(this._greetingCount());
        };
        greet.addEventListener('click', () => {
            const next = this._greetingCount() + 1;
            this.grid.storage.set('greetingCount', next);
            this._refreshViews();
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Hello, ${this._preferences().displayName}!`,
                2600
            );
        });
        spawn.addEventListener('click', () => void this.spawnRing());
        help.addEventListener('click', () => this.openHelp());

        const view = {
            root,
            applyPreferences: (preferences) => {
                const accent = ACCENTS[preferences.accent];
                root.style.setProperty('--hello-accent', accent.color);
                root.style.setProperty('--hello-accent-soft', accent.soft);
                root.style.setProperty('--hello-accent-rgb', accent.rgb);
                title.textContent = `Hello, ${preferences.displayName}.`;
                tip.hidden = !preferences.showTips;
                updateCount();
            },
            updateRuntime: (seconds) => {
                runtimeValue.textContent = formatDuration(seconds);
            },
            dispose: () => {
                this.views.delete(view);
            }
        };
        this.views.add(view);
        view.applyPreferences(this._preferences());
        view.updateRuntime(this.activeSeconds);
        return view;
    },

    _metric(label, valueNode) {
        const metric = element('div', 'hello-grid-metric');
        metric.append(valueNode, element('span', '', label));
        return metric;
    },

    _preferences() {
        return normalizePreferences(this.grid.storage.get(
            PREFERENCES_KEY,
            DEFAULT_PREFERENCES
        ));
    },

    _savePreferences(patch) {
        const next = normalizePreferences({ ...this._preferences(), ...patch });
        this.grid.storage.set(PREFERENCES_KEY, next);
        this.grid.modules.emit(`${MODULE_ID}:preferences-changed`, { preferences: next });
        return next;
    },

    _greetingCount() {
        return Math.max(0, Math.floor(Number(this.grid.storage.get('greetingCount', 0)) || 0));
    },

    _refreshViews() {
        const preferences = this._preferences();
        for (const view of this.views) {
            view.applyPreferences?.(preferences);
            view.updateRuntime?.(this.activeSeconds);
        }
    },

    async open() {
        const uiModule = this.grid.modules.get('core.ui');
        const existing = [...(uiModule?.windowManager?.windows || [])].find((candidate) =>
            candidate.kind === WINDOW_KIND
            && (!candidate.entityId || candidate.ownsEntity)
        );
        if (existing) {
            if (existing.entityId) await Promise.resolve(existing.toggle3D?.());
            existing.activate?.();
            return existing;
        }

        const created = uiModule?.api?.createWindow?.({
            kind: WINDOW_KIND,
            params: { view: 'welcome' },
            ...this._buildWindowOptions()
        });
        if (created && this._preferences().celebrateOnOpen) {
            uiModule.api.showNotification?.('Hello from an external Grid module 👋', 2600);
        }
        return created;
    },

    openHelp() {
        return this.grid.modules.get('core.ui')?.api?.openHelpPage?.(MANUAL_PAGE_ID);
    },

    async _runConsoleCommand(args = []) {
        const subcommand = String(args[0] || 'open').toLowerCase();
        if (subcommand === 'ring') {
            const count = await this.spawnRing();
            if (count === null) return;
            this.grid.modules.get('core.console')?.api?.log?.(
                `Hello Grid created ${count} cube${count === 1 ? '' : 's'}`,
                '#86efac'
            );
            return;
        }
        if (subcommand === 'help') {
            this.openHelp();
            return;
        }
        await this.open();
    },

    _isExampleEntity(entity) {
        return entity?.data?.helloGridExample === true;
    },

    _trackExampleEntity(entity) {
        if (entity?.id && this._isExampleEntity(entity)) {
            this.spawnedIds.add(entity.id);
        }
    },

    _spawnWasCancelled(generation) {
        return this.disposed
            || this.ctx?.signal?.aborted === true
            || generation !== this._spawnGeneration;
    },

    async _removeExampleEntity(id, historyLabel) {
        let entities = this.grid.modules.get('core.entities')?.api;
        let entity = entities?.get?.(id);
        if (!entity) {
            this.spawnedIds.delete(id);
            return true;
        }

        // Never let a stale tracked id remove an unrelated replacement.
        if (!this._isExampleEntity(entity)) {
            this.spawnedIds.delete(id);
            return false;
        }

        try {
            await Promise.resolve(
                this.grid.modules.get('core.ui')?.api?.removeEntity?.(id, historyLabel)
            );
        } catch (error) {
            console.warn(`[Hello Grid] Permission-aware cleanup failed for '${id}':`, error);
        }

        entities = this.grid.modules.get('core.entities')?.api;
        entity = entities?.get?.(id);
        if (entity && this._isExampleEntity(entity)) {
            // Teardown must not strand module-owned objects if the active-world
            // boundary cannot see them. The marker check keeps this fallback
            // narrowly scoped to cubes authored by this example.
            entities?.remove?.(id, { reason: 'hello-grid-cleanup' });
        }

        const removed = !this.grid.modules.get('core.entities')?.api?.get?.(id);
        if (removed) this.spawnedIds.delete(id);
        return removed;
    },

    async _removeSpawnedEntities(historyLabel) {
        let removed = 0;
        for (const id of [...this.spawnedIds]) {
            if (await this._removeExampleEntity(id, historyLabel)) removed++;
        }
        return removed;
    },

    async spawnRing() {
        const scene = this.grid.modules.get('core.scene');
        const THREE = globalThis.window?.THREE;
        const initialUi = this.grid.modules.get('core.ui')?.api;
        if (!initialUi?.spawnEntityFromData || !scene?.camera || !THREE?.Vector3) {
            initialUi?.showNotification?.('The active world is not ready for the Hello Grid ring', 3000);
            return 0;
        }

        const center = scene.camera.position;
        const direction = scene.camera.getWorldDirection(new THREE.Vector3());
        const accent = ACCENTS[this._preferences().accent];
        const generation = this._spawnGeneration;
        let created = 0;

        for (let index = 0; index < 6; index++) {
            if (this._spawnWasCancelled(generation)) return null;
            const angle = (index / 6) * Math.PI * 2;
            const ui = this.grid.modules.get('core.ui')?.api;
            if (!ui?.spawnEntityFromData) return created;
            const entity = await ui.spawnEntityFromData('core:cube', {
                name: `Hello cube ${index + 1}`,
                color: accent.color,
                helloGridExample: true,
                position: {
                    x: center.x + direction.x * 6 + Math.cos(angle) * 2,
                    y: Math.max(0.5, center.y + direction.y * 6),
                    z: center.z + direction.z * 6 + Math.sin(angle) * 2
                }
            }, 'Hello Grid cube');
            if (entity) this._trackExampleEntity(entity);
            if (this._spawnWasCancelled(generation)) {
                if (entity?.id) {
                    await this._removeExampleEntity(entity.id, 'Cancel Hello Grid cube');
                }
                return null;
            }
            if (!entity) continue;
            created++;
        }

        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            created
                ? `Hello Grid created ${created} cube${created === 1 ? '' : 's'}`
                : 'Hello Grid could not create cubes in this layer',
            3200
        );
        return created;
    },

    async onSpaceLeave() {
        // A managed world action can only remove objects from the active layer.
        // Clean up while the source layer is still active, and invalidate any
        // ring creation that was awaiting an asynchronous spawn hook.
        this._spawnGeneration++;
        await this._removeSpawnedEntities('Remove Hello Grid example');
    },

    // Presentation-only runtime state is safe to update locally. Persistent
    // world transforms use the active-world action APIs instead of onUpdate.
    onUpdate(deltaTime) {
        this.activeSeconds += Math.max(0, Number(deltaTime) || 0);
        const wholeSecond = Math.floor(this.activeSeconds);
        if (wholeSecond === this._lastRenderedSecond) return;
        this._lastRenderedSecond = wholeSecond;
        for (const view of this.views) view.updateRuntime?.(this.activeSeconds);
    },

    async onUnload(grid, { reloading } = {}) {
        this.disposed = true;
        this._spawnGeneration++;
        const ui = grid.modules.get('core.ui')?.api;
        // A launcher menu contains callbacks into this exact module instance.
        // Close it before either a reload or real unload can make them stale.
        ui?.hideContextMenu?.();

        if (reloading) {
            return {
                spawnedIds: [...this.spawnedIds],
                activeSeconds: this.activeSeconds
            };
        }

        // A real unload removes the example's world objects through the same
        // permission-aware boundary used to create them, with a marker-checked
        // raw fallback if the active-world lookup cannot reach one.
        await this._removeSpawnedEntities('Remove Hello Grid example');
        ui?.showNotification?.('Hello Grid module unloaded', 3000);
        return null;
    },

    _installStyles(ctx) {
        const style = element('style');
        style.dataset.module = MODULE_ID;
        style.textContent = `
            .hello-grid-launcher-widget {
                width: ${LAUNCHER_SIZE}px !important;
                height: ${LAUNCHER_SIZE}px;
            }
            .hello-grid-launcher {
                --hello-accent: ${ACCENTS.violet.color};
                --hello-accent-soft: ${ACCENTS.violet.soft};
                --hello-accent-rgb: ${ACCENTS.violet.rgb};
                width: ${LAUNCHER_SIZE}px;
                height: ${LAUNCHER_SIZE}px;
                display: grid;
                place-items: center;
                padding: 0;
                border: 1px solid rgba(255, 255, 255, 0.28);
                border-radius: 999px;
                color: white;
                background:
                    radial-gradient(circle at 32% 24%, rgba(255,255,255,.3), transparent 34%),
                    linear-gradient(145deg, var(--hello-accent-soft), var(--hello-accent) 55%, #312e81);
                box-shadow:
                    0 10px 26px rgba(0, 0, 0, .38),
                    0 0 24px rgba(var(--hello-accent-rgb), .34);
                font: 23px/1 system-ui, sans-serif;
                cursor: pointer;
                user-select: none;
                transition: transform 140ms ease, filter 140ms ease, box-shadow 140ms ease;
            }
            .hello-grid-launcher:hover {
                filter: brightness(1.08);
                transform: translateY(-1px) scale(1.04);
                box-shadow:
                    0 13px 30px rgba(0, 0, 0, .42),
                    0 0 30px rgba(var(--hello-accent-rgb), .48);
            }
            .hello-grid-launcher:focus-visible {
                outline: 3px solid var(--hello-accent-soft);
                outline-offset: 3px;
            }
            .grid-widget--dragging .hello-grid-launcher {
                cursor: grabbing;
                transform: scale(.96);
            }
            .grid-widget--movement-locked .hello-grid-launcher {
                cursor: pointer;
            }

            .hello-grid-window {
                --hello-accent: ${ACCENTS.violet.color};
                --hello-accent-soft: ${ACCENTS.violet.soft};
                --hello-accent-rgb: ${ACCENTS.violet.rgb};
                min-height: 100%;
                color: #f8fafc;
            }
            .hello-grid-hero {
                position: relative;
                overflow: hidden;
                padding: 24px;
                border: 1px solid rgba(var(--hello-accent-rgb), .42);
                border-radius: 18px;
                background:
                    radial-gradient(circle at 88% 14%, rgba(var(--hello-accent-rgb), .34), transparent 33%),
                    linear-gradient(145deg, #171528, #10111c 58%, #141827);
            }
            .hello-grid-hero::after {
                content: '✦';
                position: absolute;
                top: 14px;
                right: 22px;
                color: var(--hello-accent-soft);
                font-size: 34px;
                opacity: .9;
            }
            .hello-grid-eyebrow {
                color: var(--hello-accent-soft);
                font-size: 10px;
                font-weight: 800;
                letter-spacing: .18em;
            }
            .hello-grid-window h1 {
                max-width: 82%;
                margin: 8px 0 6px;
                color: white;
                font-size: clamp(26px, 5vw, 38px);
                line-height: 1.05;
                letter-spacing: -.035em;
            }
            .hello-grid-summary {
                max-width: 500px;
                margin: 0;
                color: #cbd5e1;
                font-size: 14px;
                line-height: 1.55;
            }
            .hello-grid-actions,
            .hello-grid-settings-actions {
                display: flex;
                flex-wrap: wrap;
                gap: 9px;
                margin-top: 20px;
            }
            .hello-grid-button {
                min-height: 36px;
                padding: 8px 14px;
                border: 1px solid transparent;
                border-radius: 9px;
                color: #0f172a;
                background: var(--hello-accent-soft, ${ACCENTS.violet.soft});
                font: 700 12px/1 system-ui, sans-serif;
                cursor: pointer;
            }
            .hello-grid-button:hover { filter: brightness(1.08); }
            .hello-grid-button:focus-visible {
                outline: 2px solid var(--hello-accent-soft, ${ACCENTS.violet.soft});
                outline-offset: 2px;
            }
            .hello-grid-button--quiet {
                border-color: rgba(255,255,255,.14);
                color: #e2e8f0;
                background: rgba(255,255,255,.07);
            }
            .hello-grid-metrics {
                display: grid;
                grid-template-columns: repeat(3, 1fr);
                gap: 10px;
                margin: 12px 0;
            }
            .hello-grid-metric {
                display: flex;
                min-width: 0;
                flex-direction: column;
                gap: 2px;
                padding: 13px 14px;
                border: 1px solid rgba(255,255,255,.09);
                border-radius: 12px;
                background: rgba(255,255,255,.035);
            }
            .hello-grid-metric strong {
                overflow: hidden;
                color: var(--hello-accent-soft);
                font-size: 17px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .hello-grid-metric span {
                color: #94a3b8;
                font-size: 10px;
                letter-spacing: .04em;
                text-transform: uppercase;
            }
            .hello-grid-feature-grid {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 10px;
            }
            .hello-grid-feature {
                min-width: 0;
                padding: 14px;
                border: 1px solid rgba(255,255,255,.09);
                border-radius: 13px;
                background: linear-gradient(145deg, rgba(255,255,255,.055), rgba(255,255,255,.025));
            }
            .hello-grid-feature-icon {
                color: var(--hello-accent-soft);
                font-size: 18px;
            }
            .hello-grid-feature h2 {
                margin: 7px 0 4px;
                color: #f8fafc;
                font-size: 13px;
            }
            .hello-grid-feature p {
                margin: 0;
                color: #94a3b8;
                font-size: 11px;
                line-height: 1.5;
            }
            .hello-grid-tip {
                margin-top: 12px;
                padding: 10px 12px;
                border-left: 3px solid var(--hello-accent);
                border-radius: 5px 10px 10px 5px;
                color: #cbd5e1;
                background: rgba(var(--hello-accent-rgb), .1);
                font-size: 11px;
                line-height: 1.5;
            }
            .hello-grid-tip[hidden] { display: none; }

            .hello-grid-settings-copy {
                margin: 0 0 12px;
                color: #a1a1aa;
                font-size: 12px;
                line-height: 1.5;
            }
            .hello-grid-settings-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 16px;
                padding: 10px 0;
                border-bottom: 1px solid rgba(255,255,255,.07);
            }
            .hello-grid-settings-label {
                display: flex;
                min-width: 0;
                flex-direction: column;
                gap: 2px;
            }
            .hello-grid-settings-label strong {
                color: #f4f4f5;
                font-size: 12px;
            }
            .hello-grid-settings-label small {
                color: #71717a;
                font-size: 10px;
            }
            .hello-grid-settings-input,
            .hello-grid-settings-select {
                width: min(180px, 42%);
                box-sizing: border-box;
                padding: 7px 9px;
                border: 1px solid rgba(255,255,255,.14);
                border-radius: 7px;
                color: #f4f4f5;
                background: #18181b;
                font: 12px system-ui, sans-serif;
            }
            .hello-grid-settings-toggle {
                width: 18px;
                height: 18px;
                accent-color: var(--hello-accent, ${ACCENTS.violet.color});
            }
            .hello-grid-settings-actions {
                justify-content: flex-end;
                margin-top: 14px;
            }
            @media (max-width: 520px) {
                .hello-grid-feature-grid { grid-template-columns: 1fr; }
                .hello-grid-metrics { grid-template-columns: 1fr; }
                .hello-grid-window h1 { max-width: 90%; }
            }
        `;
        document.head.appendChild(style);
        ctx.use(() => style.remove());
    }
};
