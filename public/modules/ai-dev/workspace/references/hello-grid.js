// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/** Self-contained starter. Change manifest.id and COMMAND for a new project. */

export const manifest = {
    id: 'ext.hello-workspace',
    name: 'Hello Workspace Counter',
    version: '0.1.0',
    description: 'A small, reload-safe window with profile-local state.',
    dependencies: ['core.ui', 'core.console', 'core.storage']
};

const MODULE_ID = manifest.id;
const WINDOW_KIND = `${MODULE_ID}:counter`;
const COMMAND = 'hello_workspace';

export default {
    onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.active = true;
        this.views = new Set();
        const stored = grid.storage.get('count', 0);
        this.count = Number.isSafeInteger(stored) && stored >= 0 ? stored : 0;
        const ui = grid.modules.get('core.ui').api;
        ctx.use(ui.registerWindowKind(WINDOW_KIND, () =>
            this.active ? this._windowOptions() : null));
        ctx.use(ui.registerModuleAction({
            id: `${MODULE_ID}:open`, label: 'Open counter', icon: 'grid:sparkles',
            primary: true, run: () => this.open()
        }, { owner: grid.moduleId }));
        ctx.use(grid.modules.get('core.console').api.registerCommand(
            COMMAND, () => this.open(), 'Open the workspace counter',
            { owner: grid.moduleId, usage: COMMAND, category: 'Examples' }
        ));
        if (ctx.previousState?.wasOpen) this.open();
    },

    _windows() {
        // This read-only lookup follows Grid's shipped Hello Grid example.
        // Resolve the current registry because core.ui can be replaced.
        return [...(this.grid.modules.get('core.ui')?.windowManager?.windows || [])]
            .filter(win => win.kind === WINDOW_KIND);
    },

    open() {
        if (!this.active || this.ctx.signal.aborted) return null;
        const existing = this._windows()[0];
        if (existing) { existing.activate(); return existing; }
        return this.grid.modules.get('core.ui')?.api?.createWindow({
            kind: WINDOW_KIND, params: {}, ...this._windowOptions()
        });
    },

    _windowOptions() {
        const root = document.createElement('section');
        root.style.cssText = 'padding:20px;display:grid;gap:12px;color:#e5edf8;font:14px/1.5 system-ui;';
        const copy = document.createElement('p');
        copy.textContent = 'This counter is saved for your profile. Close or reload the module and reopen it to check persistence.';
        copy.style.margin = '0';
        const value = document.createElement('output');
        value.setAttribute('aria-live', 'polite');
        const increment = document.createElement('button');
        increment.type = 'button';
        increment.textContent = 'Add one';
        increment.style.cssText = 'padding:8px 12px;border:1px solid #477282;border-radius:8px;background:#163544;color:#dff8ff;cursor:pointer;';
        const status = document.createElement('span');
        status.setAttribute('role', 'status');
        root.append(copy, value, increment, status);
        const view = { root, value, increment, status };
        this.views.add(view);
        this._render();
        const ctx = this.ctx;
        // The window owns its DOM handler. Its tracked kind disposer closes
        // the view on unload; onDispose also releases it on an ordinary close.
        increment.onclick = () => {
            if (!this.active || this.ctx !== ctx || ctx.signal.aborted) return;
            try {
                const next = Math.min(Number.MAX_SAFE_INTEGER, this.count + 1);
                this.grid.storage.set('count', next); // Report success only after persistence.
                this.count = next;
                status.textContent = 'Saved';
                this._render();
            } catch (error) {
                status.textContent = `Could not save: ${error.message}`;
            }
        };
        return {
            title: 'Workspace Counter', content: root,
            width: 360, height: 260, minWidth: 280, minHeight: 220,
            // Keep profile-local demo data off shared world anchors.
            placeable: false, resizable: true,
            onDispose: () => { increment.onclick = null; this.views.delete(view); }
        };
    },

    _render() {
        for (const view of this.views) {
            view.value.textContent = `Count: ${this.count}`;
            view.increment.disabled = this.count === Number.MAX_SAFE_INTEGER;
        }
    },

    onDisable() {
        this.active = false;
        for (const win of this._windows()) win.close();
    },

    onEnable() { this.active = true; },

    onUnload(grid, { reloading } = {}) {
        const wasOpen = this._windows().length > 0;
        this.active = false;
        // ctx disposes the window kind, command, and action. Never erase
        // grid.storage here: reload and uninstall preserve module data.
        return reloading ? { wasOpen } : null;
    }
};
