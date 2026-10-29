import { ScopedHooks } from './HookRegistry.js';

const MODULE_DATA_KEY_PREFIX = 'moduleData:v1:';

function cloneModuleData(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return {};
    }
}

/**
 * Profile-local persistent data owned by exactly one module id.
 *
 * Unload, uninstall, reload, and reinstall deliberately leave this namespace
 * alone. ModuleManager.clearRelatedData() is the explicit factory-reset path.
 */
export class ScopedModuleStorage {
    constructor(manager, moduleId) {
        this.manager = manager;
        this.moduleId = moduleId;
        this.storageKey = `${MODULE_DATA_KEY_PREFIX}${moduleId}`;
    }

    _storage() {
        return this.manager.get('core.storage')?.api || null;
    }

    _read() {
        return cloneModuleData(this._storage()?.get?.(this.storageKey, {}));
    }

    get(key, fallback = null) {
        if (typeof key !== 'string' || !key) {
            throw new TypeError('Module storage keys must be non-empty strings');
        }
        const data = this._read();
        return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : fallback;
    }

    set(key, value) {
        if (typeof key !== 'string' || !key) {
            throw new TypeError('Module storage keys must be non-empty strings');
        }
        const storage = this._storage();
        if (!storage?.set) throw new Error('Profile storage is unavailable');
        const data = this._read();
        data[key] = value;
        if (storage.set(this.storageKey, data) === false) {
            throw new Error(`Could not persist data for '${this.moduleId}'`);
        }
        return value;
    }

    // Opt-in profile documents survive an origin/port change. Keep the
    // synchronous preference API separate: existing modules do not acquire
    // network writes merely by using set().
    async getDurable(key, fallback = null) {
        if (typeof key !== 'string' || !key) throw new TypeError('Module storage keys must be non-empty strings');
        const result = await this._storage()?.readUserSettings?.();
        if (!result || result.failed) throw new Error('Profile documents are unavailable');
        const data = cloneModuleData(result.settings?.[this.storageKey]);
        return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : fallback;
    }

    async setDurable(key, value) {
        if (typeof key !== 'string' || !key) throw new TypeError('Module storage keys must be non-empty strings');
        if (await this._storage()?.setModuleData?.(this.moduleId, key, value) !== true) {
            throw new Error(`Could not persist profile documents for '${this.moduleId}'`);
        }
        return value;
    }

    async clearDurable() {
        const storage = this._storage();
        // Compatibility with recovery cores that predate durable namespaces.
        if (!storage?.setModuleData) return false;
        const result = await storage.readUserSettings();
        if (!result || result.failed) throw new Error('Profile documents are unavailable');
        if (!Object.keys(cloneModuleData(result.settings?.[this.storageKey])).length) return false;
        if (await storage.setUserSetting(this.storageKey, null) !== true) throw new Error('Profile documents could not be cleared');
        return true;
    }

    remove(key) {
        if (typeof key !== 'string' || !key) {
            throw new TypeError('Module storage keys must be non-empty strings');
        }
        const storage = this._storage();
        if (!storage?.set || !storage?.remove) throw new Error('Profile storage is unavailable');
        const data = this._read();
        if (!Object.prototype.hasOwnProperty.call(data, key)) return false;
        delete data[key];
        if (Object.keys(data).length === 0) {
            storage.remove(this.storageKey);
        } else if (storage.set(this.storageKey, data) === false) {
            throw new Error(`Could not persist data for '${this.moduleId}'`);
        }
        return true;
    }

    clear() {
        const storage = this._storage();
        if (!storage?.remove) throw new Error('Profile storage is unavailable');
        const hadData = Object.keys(this._read()).length > 0;
        storage.remove(this.storageKey);
        return hadData;
    }

    hasData() {
        return Object.keys(this._read()).length > 0;
    }
}

// Everything a module registers while it runs — bus listeners, DOM
// listeners, timers, arbitrary disposables — is recorded here so
// unloadModule can tear it all down without the module having to
// remember. Modules receive the context as the second argument to
// onLoad(grid, ctx); the grid they receive is a scoped facade whose
// grid.modules.on() routes through this tracking automatically, so
// even modules written before hot-reload existed unload cleanly.
export class ModuleContext {
    constructor(manager, moduleId) {
        this.manager = manager;
        this.moduleId = moduleId;
        this.disposed = false;

        // State returned by the previous instance's onUnload, if this
        // load is a hot reload. Modules use it to restore themselves.
        this.previousState = undefined;

        this._busListeners = []; // { event, handler }
        this._domListeners = []; // { target, event, handler, options }
        this._timers = new Set(); // interval/timeout ids
        this._rafs = new Set();
        this._disposables = []; // functions or { dispose() }
        this._abortController = new AbortController();

        this.hooks = new ScopedHooks(manager.hooks, moduleId);
        this.storage = new ScopedModuleStorage(manager, moduleId);
    }

    // Aborted when the module unloads. Pass to fetch() and long-running
    // async work so in-flight operations from a dead module can't land.
    get signal() {
        return this._abortController.signal;
    }

    _warnDisposed(what) {
        console.warn(`[Modules] ${this.moduleId} tried to register ${what} after unload; ignored`);
    }

    // --- Event bus (tracked) ---

    on(event, handler) {
        if (this.disposed) return this._warnDisposed(`bus listener '${event}'`);
        this.manager.on(event, handler);
        this._busListeners.push({ event, handler });
    }

    off(event, handler) {
        this.manager.off(event, handler);
        this._busListeners = this._busListeners.filter(
            (l) => !(l.event === event && l.handler === handler)
        );
    }

    // --- DOM listeners (tracked) ---

    addDOMListener(target, event, handler, options) {
        if (this.disposed) return this._warnDisposed(`DOM listener '${event}'`);
        target.addEventListener(event, handler, options);
        this._domListeners.push({ target, event, handler, options });
    }

    // --- Timers (tracked) ---

    setInterval(fn, ms, ...args) {
        if (this.disposed) { this._warnDisposed('an interval'); return 0; }
        const id = setInterval(fn, ms, ...args);
        this._timers.add(id);
        return id;
    }

    setTimeout(fn, ms, ...args) {
        if (this.disposed) { this._warnDisposed('a timeout'); return 0; }
        const id = setTimeout(() => {
            this._timers.delete(id);
            fn(...args);
        }, ms);
        this._timers.add(id);
        return id;
    }

    clearTimer(id) {
        clearInterval(id); // clearInterval and clearTimeout share the id pool
        this._timers.delete(id);
    }

    requestAnimationFrame(fn) {
        if (this.disposed) { this._warnDisposed('an animation frame'); return 0; }
        const id = requestAnimationFrame((t) => {
            this._rafs.delete(id);
            fn(t);
        });
        this._rafs.add(id);
        return id;
    }

    // --- Generic disposables ---

    // Adopt anything with cleanup: a function, or an object exposing
    // dispose()/destroy(). Returns the disposable for chaining, so
    // `ctx.use(api.registerType(...))` reads naturally.
    use(disposable) {
        if (!disposable) return disposable;
        if (this.disposed) {
            this._warnDisposed('a disposable');
            this._disposeOne(disposable);
            return disposable;
        }
        this._disposables.push(disposable);
        return disposable;
    }

    _disposeOne(disposable) {
        try {
            if (typeof disposable === 'function') disposable();
            else if (typeof disposable.dispose === 'function') disposable.dispose();
            else if (typeof disposable.destroy === 'function') disposable.destroy();
        } catch (e) {
            console.error(`[Modules] Error disposing resource of ${this.moduleId}:`, e);
        }
    }

    // Tear down everything this module registered. Called by the manager
    // during unload — modules never call this themselves.
    dispose() {
        if (this.disposed) return;
        this.disposed = true;

        this._abortController.abort();

        for (const { event, handler } of this._busListeners) {
            this.manager.off(event, handler);
        }
        this._busListeners = [];

        for (const { target, event, handler, options } of this._domListeners) {
            try {
                target.removeEventListener(event, handler, options);
            } catch (e) { /* target may be gone */ }
        }
        this._domListeners = [];

        for (const id of this._timers) clearInterval(id);
        this._timers.clear();

        for (const id of this._rafs) cancelAnimationFrame(id);
        this._rafs.clear();

        // Reverse order: later registrations may depend on earlier ones.
        for (let i = this._disposables.length - 1; i >= 0; i--) {
            this._disposeOne(this._disposables[i]);
        }
        this._disposables = [];

        this.manager.hooks.unregisterOwner(this.moduleId);
    }
}

// The module-facing stand-in for the ModuleManager. Lookups and emits
// delegate straight through; on/off route through the module's context
// so subscriptions are owned and cleaned up. Kept API-compatible with
// the raw manager (including the .modules Map some modules introspect).
export class ScopedModules {
    constructor(manager, context) {
        this._manager = manager;
        this._context = context;
    }

    get(id) { return this._manager.get(id); }
    has(id) { return this._manager.has(id); }
    emit(event, data) { return this._manager.emit(event, data); }

    on(event, handler) { this._context.on(event, handler); }
    off(event, handler) { this._context.off(event, handler); }

    // Management operations stay available (e.g. a module-browser UI
    // module needs them) and delegate to the real manager.
    loadModule(id, def, manifest) { return this._manager.loadModule(id, def, manifest); }
    unloadModule(id, options) { return this._manager.unloadModule(id, options); }
    reloadModule(id, def, manifest) { return this._manager.reloadModule(id, def, manifest); }
    setEnabled(id, enabled, options) { return this._manager.setEnabled(id, enabled, options); }
    enableInstalled(id) { return this._manager.enableInstalled(id); }
    enterSafeMode() { return this._manager.enterSafeMode(); }
    getInstalled() { return this._manager.getInstalled(); }
    getDisabledIds() { return this._manager.getDisabledIds(); }
    getScanResult(id) { return this._manager.getScanResult(id); }
    getInstalledSourceScanResult(id) {
        return this._manager.getInstalledSourceScanResult(id);
    }
    rescanInstalled(id) { return this._manager.rescanInstalled(id); }
    setInstalledOrder(ids) { return this._manager.setInstalledOrder(ids); }
    checkInstalledOrder() { return this._manager.checkInstalledOrder(); }
    autoSortInstalled(options) { return this._manager.autoSortInstalled(options); }
    install(url, options) { return this._manager.install(url, options); }
    installFromCode(code, options) { return this._manager.installFromCode(code, options); }
    uninstall(id) { return this._manager.uninstall(id); }
    clearRelatedData(id) { return this._manager.clearRelatedData(id); }
    hasRelatedData(id) { return this._manager.hasRelatedData(id); }
    loadFromURL(url, options) { return this._manager.loadFromURL(url, options); }
    loadFromCode(code, options) { return this._manager.loadFromCode(code, options); }
    loadOrReloadFromCode(code, options) {
        return this._manager.loadOrReloadFromCode(code, options);
    }
    reloadFromCode(code, options) { return this._manager.reloadFromCode(code, options); }
    list() { return this._manager.list(); }
    getSandboxPermissions(id) { return this._manager.getSandboxPermissions(id); }
    setSandboxPermissions(id, permissions, options) { return this._manager.setSandboxPermissions(id, permissions, options); }
    revokeSandboxPermissions(id) { return this._manager.revokeSandboxPermissions(id); }
    getExecutionStatus(id) { return this._manager.getExecutionStatus(id); }
    getExecutionMode(id) { return this._manager.getExecutionMode(id); }
    getState(id) { return this._manager.getState(id); }
    acquireSpaceModule(options) { return this._manager.acquireSpaceModule(options); }
    finalizeSpaceModuleJoin(space, success) { return this._manager.finalizeSpaceModuleJoin(space, success); }
    getSpaceModuleUsage(id) { return this._manager.getSpaceModuleUsage(id); }

    // Introspection kept for backward compatibility
    // (e.g. ConsoleManager lists this.grid.modules.modules.keys()).
    get modules() { return this._manager.modules; }
    get manifests() { return this._manager.manifests; }
    get loadOrder() { return this._manager.loadOrder; }
    get hooks() { return this._manager.hooks; }
}

// Build the per-module `grid` facade handed to onLoad. Modules see the
// same surface they always did (grid.modules.*) plus grid.hooks and
// grid.ctx; window.grid remains the raw engine for console/debugging.
export function createScopedGrid(engine, manager, context) {
    const scopedModules = new ScopedModules(manager, context);
    return {
        engine,
        profileManager: engine.profileManager,
        modules: scopedModules,
        hooks: context.hooks,
        storage: context.storage,
        ctx: context,
        moduleId: context.moduleId,
    };
}
