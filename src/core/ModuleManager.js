import { HookRegistry } from './HookRegistry.js';
import { ModuleContext, createScopedGrid } from './ModuleContext.js';
import { importFromURL, importFromCode, deriveIdFromURL } from './ModuleLoader.js';
import { satisfies } from './semver.js';

// Module states
const LOADING = 'loading';
const ACTIVE = 'active';
const DISABLED = 'disabled';
const UNLOADING = 'unloading';
const ERROR = 'error';

// A module whose onUpdate throws this many frames in a row is disabled
// instead of being allowed to break every frame for everyone else.
const MAX_CONSECUTIVE_UPDATE_ERRORS = 5;

// Storage key for user-installed (external) modules.
const INSTALLED_KEY = 'installedModules';

// Persisted source modules are content-pinned. The integrity value is kept
// deliberately simple (algorithm + lowercase hex) so it can be displayed on
// module chips and compared without another encoding layer.
const CODE_INTEGRITY_PREFIX = 'sha256-';
const MAX_PERSISTED_CODE_BYTES = 1024 * 1024;

export async function computeCodeIntegrity(code) {
    if (typeof code !== 'string') {
        throw new TypeError('Module source must be a string');
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
        throw new Error('SHA-256 is unavailable in this runtime');
    }
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(code));
    const hex = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
    return `${CODE_INTEGRITY_PREFIX}${hex}`;
}

export async function verifyCodeIntegrity(code, expected) {
    if (typeof expected !== 'string' ||
        !/^sha256-[a-f0-9]{64}$/.test(expected)) {
        throw new Error('Installed source module is missing a valid SHA-256 integrity value');
    }
    const actual = await computeCodeIntegrity(code);
    if (actual !== expected) {
        throw new Error(`Module source integrity mismatch (expected ${expected}, got ${actual})`);
    }
    return actual;
}

export class ModuleManager {
    constructor(grid) {
        this.grid = grid;
        this.modules = new Map(); // id -> module instance
        this.manifests = new Map(); // id -> manifest
        this.loadOrder = [];
        this.listeners = new Map(); // event -> Set<handler>

        this.hooks = new HookRegistry();
        this.contexts = new Map(); // id -> ModuleContext
        this.states = new Map(); // id -> state string
        this.scopedGrids = new Map(); // id -> per-module grid facade

        this._ready = false;
        this._updating = false;
        this._afterUpdateQueue = [];
        this._drain = Promise.resolve(); // serializes deferred lifecycle ops
        this._updateErrorCounts = new Map(); // id -> consecutive error count
    }

    async loadModule(id, moduleDef, manifest = {}, options = {}) {
        if (this.modules.has(id)) {
            throw new Error(`Module '${id}' is already loaded; use reloadModule('${id}') instead`);
        }
        console.log(`Loading module: ${id}`);

        // Class-style modules are instantiated; object-style used as-is.
        const module = typeof moduleDef === 'function' ? new moduleDef() : moduleDef;

        manifest = { ...manifest, id };
        if (!manifest.type) {
            manifest.type = id.startsWith('core.') ? 'core' : 'user';
        }

        // Hard dependencies must already be loaded, and when both sides
        // declare versions the range must match. A dependency without a
        // declared version (all built-in core modules today) passes any
        // range — there is nothing to check it against.
        const deps = manifest.dependencies;
        for (const dep of this._requiredDeps(manifest)) {
            if (!this.modules.has(dep)) {
                throw new Error(`Module '${id}' requires '${dep}', which is not loaded`);
            }
            const range = Array.isArray(deps) ? null : deps?.[dep];
            const depVersion = this.manifests.get(dep)?.version;
            if (range && depVersion && !satisfies(depVersion, range)) {
                throw new Error(
                    `Module '${id}' requires '${dep}' ${range}, but ${depVersion} is loaded`
                );
            }
        }

        // Interception point: a handler may veto the load by returning null.
        const approved = await this.hooks.filter('module:load', { id, manifest });
        if (approved === null) {
            console.warn(`[Modules] Load of '${id}' vetoed by a module:load hook`);
            return null;
        }

        const context = new ModuleContext(this, id);
        context.previousState = options.previousState;
        const scopedGrid = createScopedGrid(this.grid, this, context);

        this.manifests.set(id, manifest);
        this.modules.set(id, module);
        this.contexts.set(id, context);
        this.scopedGrids.set(id, scopedGrid);
        this.loadOrder.push(id);
        this.states.set(id, LOADING);

        try {
            if (module.onLoad) {
                await module.onLoad(scopedGrid, context);
            }
        } catch (e) {
            // A module that fails to load must not leave half of itself
            // registered — tear down whatever onLoad managed to do. Only
            // touch the shared per-id records if this attempt still owns
            // them (a concurrent force-unload may have replaced them).
            context.dispose();
            if (this.contexts.get(id) === context) {
                this.states.set(id, ERROR);
                this._forget(id);
            }
            throw e;
        }

        // A concurrent force-unload while onLoad was suspended means this
        // instance no longer owns the id — don't resurrect its records.
        if (this.modules.get(id) !== module) {
            return module;
        }

        this.states.set(id, ACTIVE);
        this.emit('module:loaded', { id, manifest });

        if (this._ready && module.onReady) {
            try {
                await module.onReady(scopedGrid);
            } catch (e) {
                console.error(`[Modules] Error in ${id}.onReady:`, e);
            }
        }

        return module;
    }

    // Unload a module and clean up everything it registered (tracked bus
    // listeners, DOM listeners, timers, hooks, disposables). Returns the
    // state object onUnload returned, so a reload can restore it.
    async unloadModule(id, options = {}) {
        if (!this.modules.has(id)) {
            throw new Error(`Module '${id}' is not loaded`);
        }

        // Unloading mid-frame would mutate loadOrder under the update
        // loop's feet; defer to the frame boundary instead.
        if (this._updating) {
            return this._afterUpdate(() => this.unloadModule(id, options));
        }

        // A module suspended in onLoad or already being torn down must
        // not be unloaded concurrently — that would double-teardown or
        // strand the pending load's continuation.
        const currentState = this.states.get(id);
        if (currentState === LOADING) {
            throw new Error(`Module '${id}' is still loading; wait for it to finish`);
        }
        if (currentState === UNLOADING) {
            throw new Error(`Module '${id}' is already unloading`);
        }

        if (!options.force) {
            const dependents = this.getDependents(id);
            if (dependents.length > 0) {
                throw new Error(
                    `Cannot unload '${id}': required by ${dependents.join(', ')} (use force to override)`
                );
            }
        }

        console.log(`Unloading module: ${id}`);
        this.emit('module:before-unload', { id });

        // Stops onUpdate delivery (and rejects re-entrant unloads) for the
        // whole duration of the awaited onUnload.
        this.states.set(id, UNLOADING);
        this._updateErrorCounts.delete(id);

        const module = this.modules.get(id);
        const context = this.contexts.get(id);
        const scopedGrid = this.scopedGrids.get(id);

        let state;
        try {
            if (module.onUnload) {
                // `reloading` lets a module distinguish a hot swap (keep
                // world state, return it for restore) from a real unload
                // (tear everything down).
                state = await module.onUnload(scopedGrid, { reloading: options.reloading === true });
            }
        } catch (e) {
            console.error(`[Modules] Error in ${id}.onUnload (continuing teardown):`, e);
        }

        context.dispose();
        this._forget(id);
        this.emit('module:unloaded', { id });
        return state;
    }

    // Hot-swap a module: unload (capturing its state), then load the new
    // definition — or, when none is given, a fresh import for URL-backed
    // modules / the existing definition for built-ins — passing the
    // captured state through ctx.previousState. If the new definition
    // fails to load, the old one is restored.
    async reloadModule(id, newDef, newManifest) {
        const oldDef = this.modules.get(id);
        if (!oldDef) {
            throw new Error(`Module '${id}' is not loaded`);
        }
        const oldManifest = this.manifests.get(id);

        if (this._updating) {
            return this._afterUpdate(() => this.reloadModule(id, newDef, newManifest));
        }

        // A URL-backed module (installed/loaded via loadFromURL) is
        // refetched so `mod reload` picks up edits to its source —
        // re-running the cached definition would swap in the same code.
        // Fetched BEFORE the unload, so a fetch failure leaves the module
        // running (falling back to the cached definition with a warning).
        const source = oldManifest?.source;
        if (!newDef && source && source !== 'inline') {
            try {
                const fetched = await importFromURL(source);
                newDef = fetched.def;
                newManifest = { ...fetched.manifest, source };
            } catch (e) {
                console.warn(`[Modules] Could not refetch '${id}' from ${source}; reloading cached definition:`, e);
            }
        }

        // Consult the load veto BEFORE tearing down the old instance —
        // after the unload there would be nothing left to restore (the
        // rollback load would be vetoed by the same hook). The hook is
        // consulted again inside loadModule; handlers should be pure.
        const approved = await this.hooks.filter('module:load', {
            id,
            manifest: { ...(newManifest || oldManifest), id },
        });
        if (approved === null) {
            throw new Error(`Reload of '${id}' vetoed by a module:load hook`);
        }

        const state = await this.unloadModule(id, { force: true, reloading: true });

        try {
            const module = await this.loadModule(id, newDef || oldDef, newManifest || oldManifest, {
                previousState: state,
            });
            if (module === null) {
                throw new Error(`Reload of '${id}' vetoed by a module:load hook`);
            }
            this.emit('module:reloaded', { id });
            return module;
        } catch (e) {
            console.error(`[Modules] Reload of '${id}' failed, restoring previous version:`, e);
            try {
                await this.loadModule(id, oldDef, oldManifest, { previousState: state });
                this.emit('module:reloaded', { id });
            } catch (rollbackError) {
                this.emit('module:error', { id, error: rollbackError, phase: 'rollback' });
                console.error(`[Modules] Rollback of '${id}' also failed:`, rollbackError);
            }
            throw e;
        }
    }

    // Pause/resume a module without unloading it. Disabled modules keep
    // their registrations but stop receiving onUpdate.
    async setEnabled(id, enabled) {
        const module = this.modules.get(id);
        if (!module) {
            throw new Error(`Module '${id}' is not loaded`);
        }
        const state = this.states.get(id);
        const scopedGrid = this.scopedGrids.get(id);

        if (enabled && state === DISABLED) {
            this.states.set(id, ACTIVE);
            this._updateErrorCounts.delete(id);
            try {
                await module.onEnable?.(scopedGrid);
            } catch (e) {
                console.error(`[Modules] Error in ${id}.onEnable:`, e);
            }
            this.emit('module:enabled', { id });
        } else if (!enabled && state === ACTIVE) {
            this.states.set(id, DISABLED);
            try {
                await module.onDisable?.(scopedGrid);
            } catch (e) {
                console.error(`[Modules] Error in ${id}.onDisable:`, e);
            }
            this.emit('module:disabled', { id });
        }
    }

    // Called once by the Engine after boot. Modules loaded later get
    // their onReady immediately after onLoad.
    async ready() {
        if (this._ready) return;
        this._ready = true;
        for (const id of [...this.loadOrder]) {
            const module = this.modules.get(id);
            if (module?.onReady) {
                try {
                    await module.onReady(this.scopedGrids.get(id));
                } catch (e) {
                    console.error(`[Modules] Error in ${id}.onReady:`, e);
                }
            }
        }
        this.emit('modules:ready', {});
    }

    // Space lifecycle is dispatched by core.spaces around an actual world
    // transition. Keep it in the manager so every loaded module receives the
    // documented hooks in deterministic load order, with the same fault
    // isolation as onReady/onEnable rather than one bad addon blocking travel.
    async notifySpaceLeave(space) {
        await this._notifySpaceLifecycle('onSpaceLeave', space, [...this.loadOrder].reverse());
    }

    async notifySpaceEnter(space) {
        await this._notifySpaceLifecycle('onSpaceEnter', space, [...this.loadOrder]);
    }

    async _notifySpaceLifecycle(hook, space, ids) {
        for (const id of ids) {
            // Disabled modules have already received onDisable and must stay
            // paused across travel; delivering onSpaceEnter could recreate
            // UI/world state behind the user's explicit disable action.
            if (this.states.get(id) !== ACTIVE) continue;
            const module = this.modules.get(id);
            if (typeof module?.[hook] !== 'function') continue;
            try {
                await module[hook](space);
            } catch (error) {
                const phase = hook === 'onSpaceEnter' ? 'space-enter' : 'space-leave';
                console.error(`[Modules] Error in ${id}.${hook}:`, error);
                this.emit('module:error', { id, error, phase });
            }
        }
    }

    isReady() {
        return this._ready;
    }

    get(id) {
        return this.modules.get(id);
    }

    has(id) {
        return this.modules.has(id);
    }

    getState(id) {
        return this.states.get(id);
    }

    // Active modules whose manifest hard-depends on `id`.
    getDependents(id) {
        const dependents = [];
        for (const [otherId, manifest] of this.manifests) {
            if (otherId === id || !this.modules.has(otherId)) continue;
            if (this._requiredDeps(manifest).includes(id)) {
                dependents.push(otherId);
            }
        }
        return dependents;
    }

    _requiredDeps(manifest) {
        const deps = manifest?.dependencies;
        if (!deps) return [];
        return Array.isArray(deps) ? deps : Object.keys(deps);
    }

    list() {
        return this.loadOrder.map((id) => ({
            id,
            state: this.states.get(id),
            manifest: this.manifests.get(id),
        }));
    }

    _forget(id) {
        this.modules.delete(id);
        this.manifests.delete(id);
        this.contexts.delete(id);
        this.scopedGrids.delete(id);
        this.states.delete(id);
        this._updateErrorCounts.delete(id);
        const i = this.loadOrder.indexOf(id);
        if (i !== -1) this.loadOrder.splice(i, 1);
    }

    _afterUpdate(fn) {
        return new Promise((resolve, reject) => {
            this._afterUpdateQueue.push(() => fn().then(resolve, reject));
        });
    }

    update(deltaTime) {
        this._updating = true;
        // Snapshot: a handler inside a module's onUpdate may load/unload
        // modules (deferred ops still mutate loadOrder before next frame).
        for (const id of [...this.loadOrder]) {
            if (this.states.get(id) !== ACTIVE) continue;
            const module = this.modules.get(id);
            if (!module?.onUpdate) continue;
            try {
                module.onUpdate(deltaTime);
                this._updateErrorCounts.delete(id);
            } catch (e) {
                const count = (this._updateErrorCounts.get(id) || 0) + 1;
                this._updateErrorCounts.set(id, count);
                console.error(`[Modules] Error in ${id}.onUpdate (${count}/${MAX_CONSECUTIVE_UPDATE_ERRORS}):`, e);
                if (count >= MAX_CONSECUTIVE_UPDATE_ERRORS) {
                    console.error(`[Modules] '${id}' disabled after ${count} consecutive update errors`);
                    this.emit('module:error', { id, error: e, phase: 'update' });
                    // Route through the canonical disable path (so the
                    // module's onDisable hook runs) at the frame boundary.
                    this._afterUpdate(() => this.setEnabled(id, false)).catch((err) =>
                        console.error(`[Modules] Failed to auto-disable '${id}':`, err));
                }
            }
        }
        this._updating = false;

        if (this._afterUpdateQueue.length > 0) {
            // Deferred lifecycle ops run strictly one at a time — two
            // unloads queued in the same frame must not interleave. The
            // wrappers route their errors to the original callers, so the
            // chain itself never rejects.
            const queue = this._afterUpdateQueue;
            this._afterUpdateQueue = [];
            this._drain = this._drain.then(async () => {
                for (const fn of queue) await fn();
            });
        }
    }

    // --- Dynamic (external) modules ---

    // Load a module from a URL at runtime. The file must default-export a
    // module definition and may export a `manifest`.
    async loadFromURL(url, options = {}) {
        const { def, manifest } = await importFromURL(url);
        const id = options.id || manifest.id || deriveIdFromURL(url);
        return this.loadModule(id, def, { ...manifest, source: url });
    }

    // Load a module from source text (e.g. fetched from storage or typed
    // in a dev tool) via a blob URL import.
    async loadFromCode(code, options = {}) {
        const prepared = await this._prepareCode(code, options);
        return this.loadModule(prepared.id, prepared.def, prepared.manifest);
    }

    // Import source before touching the live instance, then either load it or
    // route it through reloadModule's state carry-over and rollback path.
    // This is the safe primitive for iterative module editors.
    async loadOrReloadFromCode(code, options = {}) {
        const prepared = await this._prepareCode(code, options);
        if (this.modules.has(prepared.id)) {
            return this.reloadModule(prepared.id, prepared.def, prepared.manifest);
        }
        return this.loadModule(prepared.id, prepared.def, prepared.manifest);
    }

    async reloadFromCode(code, options = {}) {
        const prepared = await this._prepareCode(code, options);
        if (!this.modules.has(prepared.id)) {
            throw new Error(`Module '${prepared.id}' is not loaded`);
        }
        return this.reloadModule(prepared.id, prepared.def, prepared.manifest);
    }

    async _prepareCode(code, options = {}) {
        if (typeof code !== 'string') {
            throw new TypeError('Module source must be a string');
        }
        if (options.externalOnly) {
            if (typeof options.id !== 'string' || !options.id) {
                throw new Error('External source modules require an explicit id');
            }
            if (options.id.startsWith('core.')) {
                // Reject a core target before importing. Module imports run
                // top-level JavaScript, so a post-import check is too late.
                throw new Error('Source installs cannot replace or masquerade as core modules');
            }
        }
        const integrity = options.integrity
            ? await verifyCodeIntegrity(code, options.integrity)
            : await computeCodeIntegrity(code);
        // Verify first, import second: persisted code that no longer matches
        // its pin is never evaluated, even transiently.
        const { def, manifest } = await importFromCode(code);
        const id = options.id || manifest.id;
        if (!id) {
            throw new Error('loadFromCode: module must have a manifest.id or an explicit id option');
        }
        if (options.externalOnly) {
            if (manifest.id && manifest.id !== options.id) {
                throw new Error(
                    `Module manifest id '${manifest.id}' does not match reviewed id '${options.id}'`
                );
            }
            if (manifest.type === 'core') {
                throw new Error('Source installs cannot replace or masquerade as core modules');
            }
        }
        return {
            id,
            def,
            integrity,
            manifest: {
                ...manifest,
                source: 'inline',
                sourceType: 'code',
                integrity,
            },
        };
    }

    // Install: load from URL now and persist it so it loads on every boot.
    async install(url) {
        const { def, manifest } = await importFromURL(url);
        const id = manifest.id || deriveIdFromURL(url);
        const module = await this.loadModule(id, def, { ...manifest, source: url });
        if (!module) return null;

        const storage = this.get('core.storage');
        if (storage) {
            const installed = storage.api.get(INSTALLED_KEY, []);
            if (!installed.some((entry) => entry.url === url)) {
                installed.push({ id, url });
                storage.api.set(INSTALLED_KEY, installed);
            }
        }
        return module;
    }

    // Explicitly install reviewed source text. Merely receiving or storing a
    // module chip never calls this method; callers must opt in to evaluating
    // the source. The exact reviewed bytes and their hash are stored in the
    // current profile's installedModules record.
    async installFromCode(code, options = {}) {
        if (new TextEncoder().encode(code).byteLength > MAX_PERSISTED_CODE_BYTES) {
            throw new Error('Module source is too large to install (maximum 1 MiB)');
        }
        const prepared = await this._prepareCode(code, { ...options, externalOnly: true });
        const currentManifest = this.manifests.get(prepared.id);
        if (prepared.id.startsWith('core.') || prepared.manifest.type === 'core' ||
            currentManifest?.type === 'core') {
            throw new Error('Source installs cannot replace core modules');
        }

        const storage = this.get('core.storage');
        if (!storage?.api?.get || !storage.api.set) {
            throw new Error('Cannot persist source module: storage is unavailable');
        }
        const current = storage.api.get(INSTALLED_KEY, []);
        const previousInstalled = Array.isArray(current) ? current : [];
        const installed = [...previousInstalled];
        const entry = {
            id: prepared.id,
            kind: 'code',
            code,
            integrity: prepared.integrity,
        };
        if (options.artifact && typeof options.artifact === 'object') {
            entry.artifact = JSON.parse(JSON.stringify(options.artifact));
        }
        const existing = installed.findIndex((item) => item?.id === prepared.id);
        if (existing === -1) installed.push(entry);
        else installed.splice(existing, 1, entry);

        // Persist before changing the live runtime. A failed localStorage
        // write must not leave an unrecorded module running while reporting
        // that installation succeeded.
        if (storage.api.set(INSTALLED_KEY, installed) === false) {
            throw new Error('Could not persist the reviewed source module');
        }

        let module;
        try {
            module = this.modules.has(prepared.id)
                ? await this.reloadModule(prepared.id, prepared.def, prepared.manifest)
                : await this.loadModule(prepared.id, prepared.def, prepared.manifest);
        } catch (error) {
            if (storage.api.set(INSTALLED_KEY, previousInstalled) === false) {
                const rollbackError = new Error(
                    'Source module failed to load and its previous install record could not be restored',
                    { cause: error }
                );
                throw rollbackError;
            }
            throw error;
        }
        if (!module) {
            if (storage.api.set(INSTALLED_KEY, previousInstalled) === false) {
                throw new Error('Module load was vetoed and its install record could not be restored');
            }
            return null;
        }
        return module;
    }

    async uninstall(id) {
        if (this.modules.has(id)) {
            await this.unloadModule(id);
        }
        const storage = this.get('core.storage');
        if (storage) {
            const installed = storage.api.get(INSTALLED_KEY, []);
            storage.api.set(INSTALLED_KEY, installed.filter((entry) => entry.id !== id));
        }
    }

    // Load every persisted external module. A broken module logs and is
    // skipped — third-party code must never break boot.
    async loadInstalled() {
        const storage = this.get('core.storage');
        if (!storage) return;
        const installed = storage.api.get(INSTALLED_KEY, []);
        if (!Array.isArray(installed)) return;
        for (const entry of installed) {
            try {
                if (entry?.kind === 'code' || Object.hasOwn(entry || {}, 'code')) {
                    if (typeof entry.id !== 'string' || typeof entry.code !== 'string') {
                        throw new Error('Invalid persisted source module record');
                    }
                    // Check the pin here as well as in loadOrReloadFromCode so
                    // a future override/wrapper cannot accidentally bypass the
                    // boot-time fail-closed boundary.
                    await verifyCodeIntegrity(entry.code, entry.integrity);
                    await this.loadOrReloadFromCode(entry.code, {
                        id: entry.id,
                        integrity: entry.integrity,
                        externalOnly: true,
                    });
                } else {
                    if (typeof entry?.url !== 'string' || !entry.url) {
                        throw new Error('Invalid persisted URL module record');
                    }
                    await this.loadFromURL(entry.url, { id: entry.id });
                }
            } catch (e) {
                const source = entry?.kind === 'code' || Object.hasOwn(entry || {}, 'code')
                    ? 'pinned source'
                    : entry?.url;
                console.error(`[Modules] Failed to load installed module '${entry?.id}' from ${source}:`, e);
                this.emit('module:error', { id: entry?.id, error: e, phase: 'install-load' });
            }
        }
    }

    // --- Event bus ---

    emit(event, data) {
        if (this.listeners.has(event)) {
            for (const handler of [...this.listeners.get(event)]) {
                try {
                    handler(data);
                } catch (e) {
                    console.error(`Error in event handler for ${event}:`, e);
                }
            }
        }
    }

    on(event, handler) {
        if (!this.listeners.has(event)) {
            this.listeners.set(event, new Set());
        }
        this.listeners.get(event).add(handler);
    }

    off(event, handler) {
        if (this.listeners.has(event)) {
            this.listeners.get(event).delete(handler);
        }
    }
}
