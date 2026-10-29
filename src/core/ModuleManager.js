import { SpaceModuleUsage } from './SpaceModuleUsage.js';
import { HookRegistry } from './HookRegistry.js';
import { ModuleContext, ScopedModuleStorage, createScopedGrid } from './ModuleContext.js';
import { fetchModuleText, importFromCode, deriveIdFromURL } from './ModuleLoader.js';
import { scanModuleSource, summarizeScanFindings } from './ModuleScanner.js';
import { selectRuntime, sandboxDefinition, executionMode, executionStatus, sandboxDetails } from './ModuleSandbox.js';
import { readSandboxGrant, revokeSandboxGrant, setSandboxPermissions } from './sandbox/Permissions.js';
import { satisfies } from './semver.js';
import { inspectModuleMetadata, isNewerModuleVersion } from './ModuleVersion.js';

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

// Storage key for module ids the user has persistently disabled. Disabled
// externals are skipped (never evaluated) at boot; disabled core modules
// load — core order is required — and are paused after startup.
const DISABLED_KEY = 'disabledModules';

// Modules whose persistent disable could strand the user with no way to
// undo it (no storage, no input, no console, no Cyberdeck). Runtime
// disable of these stays possible — a restart recovers — but the disable
// is never persisted.
export const ESSENTIAL_MODULES = Object.freeze([
    'core.storage', 'core.crypto', 'core.console', 'core.users',
    'core.input', 'core.scene', 'core.ui',
]);

// `?safeMode=1` (any value except '0') requests a session-only safe boot:
// the Engine skips installed externals AND persisted disables, mutating
// nothing. Kept here so the decision is unit-testable without pulling in
// the Engine's module imports.
export function isSafeBoot(search) {
    if (typeof search !== 'string' || !search) return false;
    const params = new URLSearchParams(search);
    return params.has('safeMode') && params.get('safeMode') !== '0';
}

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
        this.spaceModuleUsage = new SpaceModuleUsage(this);
        for (const event of ['context:changed', 'space:components-changed', 'component:changed', 'module:disabled', 'module:enabled', 'module:unloaded']) {
            this.on(event, (payload = {}) => {
                if (event === 'module:unloaded' && payload.reloading) return;
                this.spaceModuleUsage.sync().catch((error) =>
                    console.warn('[Modules] Space activation cleanup failed:', error.message));
            });
        }

        this.hooks = new HookRegistry();
        this.contexts = new Map(); // id -> ModuleContext
        this.states = new Map(); // id -> state string
        this.scopedGrids = new Map(); // id -> per-module grid facade

        this._ready = false;
        this._updating = false;
        this._afterUpdateQueue = [];
        this._drain = Promise.resolve(); // serializes deferred lifecycle ops
        this._updateErrorCounts = new Map(); // id -> consecutive error count
        this._postUpdateErrorCounts = new Map(); // id -> consecutive post-update error count
        this.scanResults = new Map(); // id -> { origin, findings } from the last risk scan
        // A live URL-backed module may be running older bytes than its URL
        // currently serves. Keep that manual source rescan separate so it
        // cannot overwrite the scan that describes the executing instance.
        this.installedSourceScanResults = new Map();
        // Bumped by every safe-mode run so async loads that were already in
        // flight when the user hit the reset can tell and neutralize
        // themselves instead of escaping it.
        this._safeModeEpoch = 0;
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
        // Reload keeps its update slot: moving core.scene behind presence
        // makes the local avatar follow the previous frame's camera pose.
        const orderIndex = Number.isInteger(options.loadOrderIndex) && options.loadOrderIndex >= 0
            ? Math.min(options.loadOrderIndex, this.loadOrder.length)
            : this.loadOrder.length;
        this.loadOrder.splice(orderIndex, 0, id);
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

        if (!options.spaceAutomatic && !options.reloading && !options.force && this.spaceModuleUsage.usage(id)) {
            const current = this.modules.get(id);
            if (!await this.spaceModuleUsage.confirmDisable(id) || this.modules.get(id) !== current) return false;
            this.spaceModuleUsage.noteChoice(id, false);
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
        const reloading = options.reloading === true;
        this.emit('module:before-unload', { id, reloading });

        // Stops onUpdate delivery (and rejects re-entrant unloads) for the
        // whole duration of the awaited onUnload.
        this.states.set(id, UNLOADING);
        this._updateErrorCounts.delete(id);
        this._postUpdateErrorCounts.delete(id);

        const module = this.modules.get(id);
        const context = this.contexts.get(id);
        const scopedGrid = this.scopedGrids.get(id);

        let state;
        try {
            if (module.onUnload) {
                // `reloading` lets a module distinguish a hot swap (keep
                // world state, return it for restore) from a real unload
                // (tear everything down).
                state = await module.onUnload(scopedGrid, { reloading });
            }
        } catch (e) {
            console.error(`[Modules] Error in ${id}.onUnload (continuing teardown):`, e);
        }

        context.dispose();
        this._forget(id);
        this.emit('module:unloaded', { id, reloading });
        return state;
    }

    // Hot-swap a module: unload (capturing its state), then load the new
    // definition — or, when none is given, a fresh import for URL-backed
    // modules / the existing definition for built-ins — passing the
    // captured state through ctx.previousState. If the new definition
    // fails to load, the old one is restored.
    async reloadModule(id, newDef, newManifest, options = {}) {
        const oldDef = this.modules.get(id);
        if (!oldDef) {
            throw new Error(`Module '${id}' is not loaded`);
        }
        const oldManifest = this.manifests.get(id);
        const wasDisabled = options.preserveDisabled && this.states.get(id) === DISABLED;

        if (this._updating) {
            return this._afterUpdate(() => this.reloadModule(id, newDef, newManifest, options));
        }

        // A URL-backed module (installed/loaded via loadFromURL) is
        // refetched so `mod reload` picks up edits to its source —
        // re-running the cached definition would swap in the same code.
        // Fetched BEFORE the unload, so a fetch failure leaves the module
        // running (falling back to the cached definition with a warning).
        const source = oldManifest?.source;
        if (!newDef && source && source !== 'inline') {
            try {
                const fetched = await this._scannedImportFromURL(source, { id, runtime: executionMode(oldDef) === 'sandbox-v1' ? 'sandbox-v1' : undefined });
                newDef = fetched.def;
                newManifest = { ...fetched.manifest, source };
                this._recordScan(id, fetched.findings, 'reload');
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

        const loadOrderIndex = this.loadOrder.indexOf(id);
        const state = await this.unloadModule(id, { force: true, reloading: true });

        try {
            const module = await this.loadModule(id, newDef || oldDef, newManifest || oldManifest, {
                previousState: state,
                loadOrderIndex,
            });
            if (module === null) {
                throw new Error(`Reload of '${id}' vetoed by a module:load hook`);
            }
            if (wasDisabled) await this.setEnabled(id, false, { spaceAutomatic: true });
            this.emit('module:reloaded', { id });
            // The fresh definition is now live, so a separately scanned
            // next-load URL candidate is no longer distinct.
            this.installedSourceScanResults.delete(id);
            // A reload can change the manifest's ordering metadata; keep
            // the install record's stamp in sync (no-op when not installed).
            this._refreshInstalledStamp(id);
            return module;
        } catch (e) {
            console.error(`[Modules] Reload of '${id}' failed, restoring previous version:`, e);
            try {
                await this.loadModule(id, oldDef, oldManifest, { previousState: state, loadOrderIndex });
                if (wasDisabled) await this.setEnabled(id, false, { spaceAutomatic: true });
                this.emit('module:reloaded', { id });
            } catch (rollbackError) {
                this.emit('module:error', { id, error: rollbackError, phase: 'rollback' });
                console.error(`[Modules] Rollback of '${id}' also failed:`, rollbackError);
            }
            throw e;
        }
    }

    // Ordinary disabled modules keep their registrations but stop receiving
    // onUpdate. Borrowed space modules unload after a confirmed manual disable
    // so their listeners/UI cannot remain active outside their activation.
    //
    // With { persist: true } the choice also survives restarts via the
    // disabledModules key: a disabled external is skipped (never evaluated)
    // at the next boot, a disabled core module is paused after startup.
    // The write happens before the runtime flip, so a failed write leaves
    // both worlds unchanged. Auto-disable after update errors deliberately
    // stays non-persistent — a transient fault should not follow the user
    // across restarts.
    async setEnabled(id, enabled, options = {}) {
        const module = this.modules.get(id);
        if (!options.spaceAutomatic && !enabled && this.getState(id) === ACTIVE && this.spaceModuleUsage.usage(id)) {
            if (!await this.spaceModuleUsage.confirmDisable(id)
                || this.modules.get(id) !== module || this.getState(id) !== ACTIVE) return false;
        }
        if (!options.spaceAutomatic && enabled && this.spaceModuleUsage.usage(id)) {
            options = { ...options, persist: !!this._installedEntries().find((entry) => entry.id === id) || options.persist };
        }
        let flagChanged = false;
        if (options.persist) {
            if (!enabled && ESSENTIAL_MODULES.includes(id)) {
                throw new Error(
                    `'${id}' is essential and cannot be disabled persistently (disable without persist to pause it until restart)`
                );
            }
            // Not loaded: legal only for ids Grid actually knows — an
            // installed external (e.g. one whose boot load failed; flagging
            // it stops the retry loop) — since flagging an arbitrary id
            // would just grow the list with typos.
            if (!module && !this._installedEntries().some((entry) => entry.id === id)) {
                throw new Error(`Module '${id}' is not loaded or installed`);
            }
            flagChanged = this._persistDisabled(id, !enabled);
        } else if (!module) {
            throw new Error(`Module '${id}' is not loaded`);
        }
        if (!module) {
            // Flag-only change for a not-loaded install; tell the UI.
            this.emit(enabled ? 'module:enabled' : 'module:disabled', { id, persisted: true });
            return;
        }
        if (!options.spaceAutomatic) this.spaceModuleUsage.noteChoice(id, enabled);
        const state = this.states.get(id);
        const scopedGrid = this.scopedGrids.get(id);

        // No runtime transition below (module already in the requested
        // state, or paused by auto-disable): the flag still moved, and the
        // UI must hear about it or rows keep showing the stale durability.
        if (flagChanged &&
            !(enabled && state === DISABLED) && !(!enabled && state === ACTIVE)) {
            this.emit(enabled ? 'module:enabled' : 'module:disabled', { id, persisted: true });
            return;
        }

        if (enabled && state === DISABLED) {
            this.states.set(id, ACTIVE);
            this._updateErrorCounts.delete(id);
            this._postUpdateErrorCounts.delete(id);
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
            if (!options.spaceAutomatic && this.spaceModuleUsage.usage(id) && !id.startsWith('core.')
                && this._installedEntries().some((entry) => entry.id === id)) {
                await this.unloadModule(id, { spaceAutomatic: true, force: true });
            }
        }
    }

    async _retainSpaceModuleSource(code, { id, integrity, artifact, isCurrent = () => true } = {}) {
        if (typeof code !== 'string' || new TextEncoder().encode(code).byteLength > MAX_PERSISTED_CODE_BYTES
            || typeof id !== 'string' || !/^ext\.[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
            throw new Error('A retained space module needs an external ID and at most 1 MiB of reviewed source');
        }
        const pin = integrity ? await verifyCodeIntegrity(code, integrity) : await computeCodeIntegrity(code);
        if (!isCurrent()) return false;
        const storage = this.get('core.storage')?.api;
        if (!storage?.get || !storage?.set) throw new Error('Module storage is unavailable');
        const installed = this._installedEntries();
        if (installed.some((entry) => entry.id === id)) return true;
        const entry = { id, kind: 'code', code, integrity: pin,
            ...(artifact ? { artifact: JSON.parse(JSON.stringify(artifact)) } : {}) };
        const { entries } = this._sortEntries([...installed, entry]);
        if (storage.set(INSTALLED_KEY, entries) === false) throw new Error('Could not retain the reviewed module');
        this._recordScan(id, scanModuleSource(code), 'space-review');
        this.emit('module:disabled', { id, persisted: true });
        return true;
    }

    acquireSpaceModule(options) { return this.spaceModuleUsage.acquire(options); }
    finalizeSpaceModuleJoin(space, success) { return this.spaceModuleUsage.finalize(space, success); }
    getSpaceModuleUsage(id) { return this.spaceModuleUsage.usage(id); }

    // --- Persistent disable and safe mode ---

    // Ids the user disabled persistently (core or external).
    getDisabledIds() {
        const stored = this.get('core.storage')?.api?.get?.(DISABLED_KEY, []) || [];
        return Array.isArray(stored)
            ? stored.filter((id) => typeof id === 'string')
            : [];
    }

    // Returns true when the list actually changed.
    _persistDisabled(id, disabled) {
        const storage = this.get('core.storage');
        if (!storage?.api?.set) {
            throw new Error('Cannot persist module state: storage is unavailable');
        }
        const current = this.getDisabledIds();
        if (disabled === current.includes(id)) return false;
        const next = disabled ? [...current, id] : current.filter((other) => other !== id);
        if (storage.api.set(DISABLED_KEY, next) === false) {
            throw new Error('Could not persist the module disable list');
        }
        return true;
    }

    // Pause loaded modules the user disabled in a previous session. The
    // Engine calls this after ready() so a disabled module goes through
    // the same lifecycle a runtime disable produces (load, ready, pause);
    // disabled externals never load at all (see loadInstalled).
    async applyPersistedDisabled() {
        for (const id of this.getDisabledIds()) {
            if (!this.modules.has(id)) continue;
            // _persistDisabled refuses essential ids, so one here means a
            // corrupt or hand-edited list — pausing core.ui/input/console
            // from it would strand the user with no surface to undo it.
            if (ESSENTIAL_MODULES.includes(id)) {
                console.warn(`[Modules] Ignoring persisted disable of essential module '${id}'`);
                continue;
            }
            try {
                await this.setEnabled(id, false);
            } catch (e) {
                console.error(`[Modules] Could not apply persisted disable of '${id}':`, e);
            }
        }
    }

    // Enable by id regardless of load state: clears the persisted disable
    // flag and, for an installed-but-not-loaded external, loads it now.
    async enableInstalled(id) {
        if (this.modules.has(id)) {
            return this.setEnabled(id, true, { persist: true });
        }
        const entry = this._installedEntries().find((item) => item.id === id);
        if (!entry) {
            throw new Error(`Module '${id}' is not loaded or installed`);
        }
        const epoch = this._safeModeEpoch;
        this._persistDisabled(id, false);
        let module;
        try {
            module = await this._loadInstalledEntry(entry, 'enable');
        } catch (e) {
            // The flag existed to stop this exact boot retry loop; a failed
            // enable must not leave it cleared.
            try { this._persistDisabled(id, true); } catch (_) { /* original error wins */ }
            throw e;
        }
        if (module === null) {
            // A module:load hook veto resolves null instead of throwing —
            // the enable did not happen, so the flag must come back too.
            try { this._persistDisabled(id, true); } catch (_) { /* surfaced below */ }
            throw new Error(`Enable of '${id}' was vetoed by a module:load hook`);
        }
        if (epoch !== this._safeModeEpoch) {
            // Safe mode ran while the load was in flight; honor the reset.
            if (this.modules.has(id)) {
                await this.unloadModule(id, { force: true }).catch(() => {});
            }
            try { this._persistDisabled(id, true); } catch (_) { /* best effort */ }
            throw new Error(`Safe mode was activated while enabling '${id}'; it stays disabled`);
        }
        this.spaceModuleUsage.noteChoice(id, true);
        this._refreshInstalledStamp(id);
        return module;
    }

    // One-click reset: persist a clean state FIRST (every installed
    // external disabled, no core module disabled), then unload all loaded
    // non-core modules and re-enable any paused core modules. Persist-
    // first is the load-bearing property — kill the page at any point
    // after the write and the next boot still comes up core-only.
    async enterSafeMode() {
        if (this._safeModePromise) {
            // Never hand the in-flight promise to a second caller: a module
            // whose onUnload (driven by this very run) awaited it would
            // deadlock safe mode forever. Report "in progress" immediately —
            // the persist already happened, which is the guarantee.
            return {
                alreadyRunning: true,
                disabledPersisted: [], unloaded: [], reenabled: [], failures: [],
            };
        }
        this._safeModePromise = this._enterSafeMode();
        try {
            return await this._safeModePromise;
        } finally {
            this._safeModePromise = null;
        }
    }

    async _enterSafeMode() {
        const storage = this.get('core.storage');
        if (!storage?.api?.set) {
            throw new Error('Cannot enter safe mode: storage is unavailable');
        }
        // Invalidate loads already in flight (install/enable awaiting a
        // fetch) — they check the epoch when they resume and neutralize
        // themselves instead of escaping the reset.
        this._safeModeEpoch++;
        this.spaceModuleUsage.clear();
        // Installs reject core.* ids today, but a legacy or hand-edited
        // record could still carry one — flagging it would pause the REAL
        // core module at every future boot, the opposite of a core-only
        // recovery.
        const disabledPersisted = this._installedEntries()
            .map((entry) => entry.id)
            .filter((id) => !id.startsWith('core.'));
        if (storage.api.set(DISABLED_KEY, disabledPersisted) === false) {
            throw new Error('Could not persist safe mode');
        }

        // Reverse load order so dependents tear down before dependencies,
        // each unload guarded — one stuck module must not keep the rest of
        // the reset from happening. Core-ness comes from the id namespace,
        // never the module-authored manifest (a hostile external claiming
        // type 'core' must not dodge the sweep).
        const unloaded = [];
        const failures = [];
        for (const id of [...this.loadOrder].reverse()) {
            if (!this.modules.has(id)) continue;
            if (id.startsWith('core.')) continue;
            try {
                await this.unloadModule(id, { force: true });
                unloaded.push(id);
            } catch (e) {
                failures.push({ id, error: e });
                console.error(`[Modules] Safe mode could not unload '${id}':`, e);
                this.emit('module:error', { id, error: e, phase: 'safe-mode' });
            }
        }

        const reenabled = [];
        for (const [id, state] of this.states) {
            if (state !== DISABLED) continue;
            if (!id.startsWith('core.')) continue;
            try {
                await this.setEnabled(id, true);
                reenabled.push(id);
            } catch (e) {
                failures.push({ id, error: e });
                console.error(`[Modules] Safe mode could not re-enable '${id}':`, e);
            }
        }

        this.emit('modules:safe-mode', { disabledPersisted, unloaded, reenabled });
        return { disabledPersisted, unloaded, reenabled, failures };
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
            executionMode: this.getExecutionMode(id),
            executionStatus: this.getExecutionStatus(id),
        }));
    }

    getExecutionMode(id) {
        const def = this.modules.get(id);
        return def ? executionMode(def) : null;
    }

    getExecutionStatus(id) {
        return executionStatus(this.modules.get(id));
    }

    getSandboxPermissions(id) {
        const def = this.modules.get(id);
        const info = sandboxDetails(def);
        const grant = readSandboxGrant(this, id);
        if (!info && !grant) return null;
        return { ...(info || {}), permissions: [...(info?.permissions || grant?.permissions || [])],
            grantedPermissions: [...(grant?.grantedPermissions ?? (info?.permissions?.every(permission => permission === 'ui.text') ? info.permissions : []))],
            networkOrigins: [...(info?.networkOrigins || grant?.networkOrigins || [])],
            granted: !!grant, fingerprint: grant?.key || null, revision: grant?.revision || null,
            status: this.getExecutionStatus(id) };
    }

    setSandboxPermissions(id, permissions, options) { return setSandboxPermissions(this, id, permissions, options); }
    revokeSandboxPermissions(id) { return revokeSandboxGrant(this, id); }

    _forget(id) {
        this.modules.delete(id);
        this.manifests.delete(id);
        this.contexts.delete(id);
        this.scopedGrids.delete(id);
        this.states.delete(id);
        this._updateErrorCounts.delete(id);
        this._postUpdateErrorCounts.delete(id);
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
                    this._afterUpdate(() => this.setEnabled(id, false, { spaceAutomatic: true })).catch((err) =>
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

    postUpdate(id, deltaTime) {
        if (this.states.get(id) !== ACTIVE) return false;
        const module = this.modules.get(id);
        if (typeof module?.onPostUpdate !== 'function') return false;
        try {
            module.onPostUpdate(deltaTime);
            this._postUpdateErrorCounts.delete(id);
            return true;
        } catch (error) {
            const count = (this._postUpdateErrorCounts.get(id) || 0) + 1;
            this._postUpdateErrorCounts.set(id, count);
            console.error(
                `[Modules] Error in ${id}.onPostUpdate ` +
                `(${count}/${MAX_CONSECUTIVE_UPDATE_ERRORS}):`, error
            );
            if (count >= MAX_CONSECUTIVE_UPDATE_ERRORS) {
                console.error(
                    `[Modules] '${id}' disabled after ${count} consecutive post-update errors`
                );
                this.emit('module:error', { id, error, phase: 'post-update' });
                Promise.resolve().then(() => {
                    if (this.states.get(id) === ACTIVE) return this.setEnabled(id, false, { spaceAutomatic: true });
                    return undefined;
                }).catch((disableError) => console.error(
                    `[Modules] Failed to auto-disable '${id}' after post-update errors:`,
                    disableError
                ));
            }
            return false;
        }
    }

    // --- Dynamic (external) modules ---

    // Fetch, scan, then import: the advisory risk scan must see the exact
    // bytes BEFORE anything evaluates, and URL modules are refetched at
    // every boot, so their content can change under an unchanged address.
    async _scannedImportFromURL(url, options = {}, { reinstall = false } = {}) {
        const runtime = this._externalRuntime(options, { url, reinstall });
        const code = await fetchModuleText(url);
        const findings = scanModuleSource(code);
        const { def, manifest } = await this._importExternal(code, { ...options, runtime });
        if (executionMode(def) === 'sandbox-v1') this._persistSandboxRuntimePin(manifest.id, { url });
        return { def, manifest, findings };
    }

    _persistSandboxRuntimePin(id, { url } = {}) {
        const storage = this.get('core.storage')?.api;
        const stored = storage?.get?.(INSTALLED_KEY, []);
        if (!Array.isArray(stored)) return;
        const target = entry => entry?.id === id && (!url || entry.url === url);
        if (!stored.some(entry => target(entry) && entry.runtime !== 'sandbox-v1')) return;
        // Pin before the sandbox's onLoad executes. A failed metadata write
        // cannot leave a successful opt-in that disappears on the next boot.
        const pinned = stored.map(entry => target(entry) ? { ...entry, runtime: 'sandbox-v1' } : entry);
        if (!storage?.set || storage.set(INSTALLED_KEY, pinned) === false) {
            throw new Error('Could not persist sandbox runtime pin; new source was not executed');
        }
    }

    _externalRuntime(options, { url, reinstall = false } = {}) {
        const pinned = this.getExecutionMode(options.id) === 'sandbox-v1' ||
            this._installedEntries().some(entry => entry.runtime === 'sandbox-v1' &&
                ((options.id && entry.id === options.id) || (url && entry.url === url))) ||
            (url && [...this.manifests].some(([id, manifest]) => manifest?.source === url && this.getExecutionMode(id) === 'sandbox-v1'));
        if (pinned && options.runtime === 'unrestricted' && !reinstall) {
            throw new Error('Changing a sandbox module to unrestricted requires an explicit reinstall');
        }
        return options.runtime ?? (pinned ? 'sandbox-v1' : undefined);
    }

    _sourceReloadOptions(code, options) {
        if (options.id) return options;
        const declaration = selectRuntime(code, options.runtime);
        if (declaration) return { ...options, id: declaration.id };
        // A JavaScript-exported id is unavailable until after evaluation. Do
        // not evaluate replacement source first and discover only afterward
        // that it replaced a sandbox. Ordinary legacy-only reloads retain
        // their existing manifest-id convenience.
        if ([...this.modules.values()].some(def => executionMode(def) === 'sandbox-v1') ||
            this._installedEntries().some(entry => entry.runtime === 'sandbox-v1')) {
            throw new Error('Source reload requires an explicit target id while sandbox modules are present');
        }
        return options;
    }

    async _importExternal(code, options = {}) {
        const declaration = selectRuntime(code, options.runtime);
        if (!declaration) return importFromCode(code);
        if (options.id && options.id !== declaration.id) throw new Error('Sandbox declaration id differs from selected id');
        return { def: sandboxDefinition(code, declaration), manifest: declaration };
    }

    // Remember the latest scan per module id, tell listeners, and put a
    // compact summary on the console. Findings are always advisory — they
    // never veto a load; the module:load hook exists for that.
    _recordScan(id, findings, origin) {
        this.scanResults.set(id, { origin, findings });
        if (findings.length) {
            const log = findings.some((finding) => finding.severity === 'high')
                ? console.warn
                : console.info;
            log(
                `[Modules] Risk scan of '${id}' (${origin}): ${summarizeScanFindings(findings)}\n` +
                findings.map((finding) => `  [${finding.severity}] ${finding.message}`).join('\n')
            );
        }
        this.emit('module:scan', { id, origin, findings });
    }

    _copyScanResult(record) {
        if (!record) return null;
        return {
            origin: record.origin,
            findings: record.findings.map((finding) => ({
                ...finding,
                lines: [...finding.lines]
            }))
        };
    }

    // Last risk-scan result for a module id (copies; callers cannot mutate
    // the stored findings). Null when the id was never scanned — core
    // modules ship in the bundle and are never scanned.
    getScanResult(id) {
        return this._copyScanResult(this.scanResults.get(id));
    }

    // Latest manual scan of what a loaded URL currently serves. This is a
    // next-load source result, not a claim about the bytes already executing.
    getInstalledSourceScanResult(id) {
        return this._copyScanResult(this.installedSourceScanResults.get(id));
    }

    // Re-read an installed external module and update its advisory scan
    // without importing, evaluating, reloading, enabling, or unloading it.
    // Pinned source is integrity-checked first so a tampered install never
    // gets presented as though its changed bytes were the reviewed artifact.
    // The exact scanned bytes are returned to the caller for an immediate
    // review UI, but are not retained in the scan-result maps.
    async rescanInstalled(id) {
        const entry = this._installedEntries().find((item) => item.id === id);
        if (!entry) {
            throw new Error(`Module '${id}' is not installed`);
        }

        let code;
        if (entry.kind === 'code' || Object.hasOwn(entry, 'code')) {
            if (typeof entry.code !== 'string') {
                throw new Error(`Installed source for '${id}' is invalid`);
            }
            await verifyCodeIntegrity(entry.code, entry.integrity);
            code = entry.code;
        } else {
            if (typeof entry.url !== 'string' || !entry.url) {
                throw new Error(`Installed source for '${id}' is invalid`);
            }
            code = await fetchModuleText(entry.url, {
                maxBytes: MAX_PERSISTED_CODE_BYTES
            });
        }

        const findings = scanModuleSource(code);
        const liveURLMayDiffer = !Object.hasOwn(entry, 'code') &&
            entry.kind !== 'code' && this.modules.has(id);
        if (liveURLMayDiffer) {
            this.installedSourceScanResults.set(id, { origin: 'rescan', findings });
            this.emit('module:source-scan', { id, origin: 'rescan', findings });
            return {
                ...this.getInstalledSourceScanResult(id),
                source: code
            };
        }
        this._recordScan(id, findings, 'rescan');
        return {
            ...this.getScanResult(id),
            source: code
        };
    }

    // URL-loaded modules are external by definition: like _prepareCode's
    // externalOnly gate, refuse a core id or a module-authored 'core' type
    // before anything runs (a spoofed type would otherwise dodge safe
    // mode's sweep and wear the core badge in the UI).
    _assertExternalManifest(id, manifest) {
        if (id.startsWith('core.') || manifest?.type === 'core') {
            throw new Error('URL modules cannot replace or masquerade as core modules');
        }
    }

    // Load a module from a URL at runtime. The file must default-export a
    // module definition and may export a `manifest`.
    async loadFromURL(url, options = {}) {
        const epoch = this._safeModeEpoch;
        const { def, manifest, findings } = await this._scannedImportFromURL(url, options);
        const id = options.id || manifest.id || deriveIdFromURL(url);
        this._assertExternalManifest(id, manifest);
        this._recordScan(id, findings, options.scanOrigin || 'load');
        const module = await this.loadModule(id, def, { ...manifest, source: url });
        if (module) this.installedSourceScanResults.delete(id);
        if (module && epoch !== this._safeModeEpoch) {
            // Safe mode ran while the fetch was in flight; honor the reset.
            await this.unloadModule(id, { force: true }).catch(() => {});
            throw new Error(`Safe mode was activated while loading '${id}'; the load was cancelled`);
        }
        return module;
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
        options = this._sourceReloadOptions(code, options);
        const prepared = await this._prepareCode(code, options);
        if (this.modules.has(prepared.id)) {
            return this.reloadModule(prepared.id, prepared.def, prepared.manifest);
        }
        return this.loadModule(prepared.id, prepared.def, prepared.manifest);
    }

    async reloadFromCode(code, options = {}) {
        options = this._sourceReloadOptions(code, options);
        const prepared = await this._prepareCode(code, options);
        if (!this.modules.has(prepared.id)) {
            throw new Error(`Module '${prepared.id}' is not loaded`);
        }
        return this.reloadModule(prepared.id, prepared.def, prepared.manifest);
    }

    async _prepareCode(code, options = {}, preparation = {}) {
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
        // Verify first, scan second, import third: persisted code that no
        // longer matches its pin is never evaluated (even transiently), and
        // the advisory risk scan reads the bytes before they run.
        const findings = scanModuleSource(code);
        // Update checks must run after the awaited digest and immediately
        // before import, since importing may execute top-level module code.
        preparation.beforeImport?.();
        const runtime = this._externalRuntime(options, { reinstall: preparation.reinstall === true });
        const { def, manifest } = await this._importExternal(code, { ...options, runtime });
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
        if (!preparation.reinstall && !preparation.update && executionMode(def) === 'sandbox-v1') {
            this._persistSandboxRuntimePin(id);
        }
        if (preparation.recordScan !== false) this._recordScan(id, findings, options.scanOrigin || 'load');
        return {
            id,
            def,
            integrity,
            findings,
            manifest: {
                ...manifest,
                source: 'inline',
                sourceType: 'code',
                integrity,
                ...(options.artifact && typeof options.artifact === 'object'
                    ? { artifact: JSON.parse(JSON.stringify(options.artifact)) }
                    : {}),
            },
        };
    }

    // Install: load from URL now and persist it so it loads on every boot.
    // The record is stamped with the manifest's ordering metadata and the
    // whole list is auto-sorted (stable) so a module lands after anything
    // it declares it must follow.
    async install(url, options = {}) {
        const epoch = this._safeModeEpoch;
        const { def, manifest, findings } = await this._scannedImportFromURL(url, options, { reinstall: true });
        const id = manifest.id || deriveIdFromURL(url);
        this._assertExternalManifest(id, manifest);
        this._recordScan(id, findings, 'install');
        const module = await this.loadModule(id, def, { ...manifest, source: url });
        if (!module) return null;
        if (epoch !== this._safeModeEpoch) {
            // Safe mode ran while the fetch/load was in flight. Persisting
            // now would smuggle the module past the reset — cancel instead.
            await this.unloadModule(id, { force: true }).catch(() => {});
            throw new Error(`Safe mode was activated while installing '${id}'; the install was cancelled`);
        }
        this._recordInstall(id, { url, ...(executionMode(def) === 'sandbox-v1' ? { runtime: 'sandbox-v1' } : {}) }, manifest);
        return module;
    }

    // Persist (or replace) an install record: dedup by id, and — when an
    // id rename arrives from a known URL — by url, so one file never gets
    // two records that would both evaluate at boot. Stamps ordering
    // metadata, keeps the list auto-sorted, and clears any stale disable
    // flag: an explicit install is an explicit enable.
    _recordInstall(id, base, manifest) {
        const storage = this.get('core.storage');
        if (!storage) return;
        const stored = storage.api.get(INSTALLED_KEY, []);
        const installed = Array.isArray(stored) ? [...stored] : [];
        const entry = { id, ...base };
        this._stampEntry(entry, manifest);
        let index = installed.findIndex((item) => item?.id === id);
        if (index === -1 && base.url) {
            index = installed.findIndex((item) => item?.url === base.url);
        }
        if (index === -1) installed.push(entry);
        else installed.splice(index, 1, entry);
        const { entries: sorted } = this._sortEntries(installed);
        if (storage.api.set(INSTALLED_KEY, sorted) === false) {
            throw new Error(`'${id}' loaded, but its install record could not be persisted`);
        }
        const disabled = this.getDisabledIds();
        if (disabled.includes(id) &&
            storage.api.set(DISABLED_KEY, disabled.filter((other) => other !== id)) === false) {
            console.warn(`[Modules] Could not clear the disable flag for '${id}'`);
        }
    }

    // Explicitly install reviewed source text. Merely receiving or storing a
    // module chip never calls this method; callers must opt in to evaluating
    // the source. The exact reviewed bytes and their hash are stored in the
    // current profile's installedModules record.
    async installFromCode(code, options = {}) {
        if (new TextEncoder().encode(code).byteLength > MAX_PERSISTED_CODE_BYTES) {
            throw new Error('Module source is too large to install (maximum 1 MiB)');
        }
        const epoch = this._safeModeEpoch;
        const updateMetadata = options.update ? inspectModuleMetadata(code) : null;
        const updateRuntime = options.update ? this.modules.get(options.id) : null;
        const checkUpdate = () => {
            if (typeof options.id !== 'string' || options.id.startsWith('core.') || updateMetadata.id !== options.id) {
                throw new Error('Updates require a matching external module id');
            }
            const entry = this._installedEntries().find(item => item.id === options.id);
            if (!entry || JSON.stringify(entry) !== options.expectedInstall || this.modules.get(options.id) !== updateRuntime) {
                throw new Error('Installed module changed since the update was reviewed; check for updates again');
            }
            const version = this.manifests.get(options.id)?.version || entry.version ||
                (typeof entry.code === 'string' ? inspectModuleMetadata(entry.code).version : null);
            if (!isNewerModuleVersion(updateMetadata.version, version)) {
                throw new Error('Reviewed source is not a newer module version');
            }
            return entry;
        };
        const previousEntry = options.update ? checkUpdate() : null;
        const checkBeforeImport = () => {
            checkUpdate();
            if (epoch !== this._safeModeEpoch) throw new Error('Module update is no longer available');
        };
        // A stopped or boot-disabled module stays unevaluated until enabled.
        const stageOnly = options.update && !this.modules.has(options.id);
        const stagedMetadata = stageOnly ? inspectModuleMetadata(code, { install: true }) : null;
        const stagedRuntime = stageOnly ? this._externalRuntime(options) : null;
        const stagedDeclaration = stageOnly ? selectRuntime(code, stagedRuntime) : null;
        if (stageOnly && stagedDeclaration && stagedDeclaration.id !== options.id) {
            throw new Error('Sandbox declaration id differs from selected id');
        }
        if (stageOnly && stagedMetadata.id !== options.id) {
            throw new Error('Stopped update has non-literal or mutable manifest metadata; load the module before updating');
        }
        const prepared = stageOnly ? {
            id: options.id,
            integrity: await verifyCodeIntegrity(code, options.integrity),
            manifest: stagedMetadata
        } : await this._prepareCode(code, {
            ...options, externalOnly: true, scanOrigin: options.update ? 'update' : 'install'
        }, options.update
            ? { beforeImport: checkBeforeImport, recordScan: false, update: true }
            : { reinstall: true });
        if (options.update) checkUpdate();
        if (options.update && (prepared.manifest.version !== updateMetadata.version ||
            epoch !== this._safeModeEpoch)) {
            throw new Error('Module update is no longer available');
        }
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
            ...((stageOnly ? stagedDeclaration?.runtime : executionMode(prepared.def)) === 'sandbox-v1'
                ? { runtime: 'sandbox-v1' } : {}),
        };
        const updateSource = options.updateSource || previousEntry?.updateSource;
        if (updateSource) entry.updateSource = JSON.parse(JSON.stringify(updateSource));
        if (options.artifact && typeof options.artifact === 'object') {
            entry.artifact = JSON.parse(JSON.stringify(options.artifact));
        }
        this._stampEntry(entry, prepared.manifest,
            stageOnly ? stagedDeclaration?.runtime : executionMode(prepared.def));
        const existing = installed.findIndex((item) => item?.id === prepared.id);
        if (existing === -1) installed.push(entry);
        else installed.splice(existing, 1, entry);
        // Auto-sort in memory so the single persist below carries the final
        // order — the failure rollback then restores the exact pre-install
        // (pre-sort) array.
        const { entries: sorted } = this._sortEntries(installed);

        // Persist before changing the live runtime. A failed localStorage
        // write must not leave an unrecorded module running while reporting
        // that installation succeeded.
        const stagedFindings = stageOnly ? scanModuleSource(code) : null;
        if (storage.api.set(INSTALLED_KEY, sorted) === false) {
            throw new Error('Could not persist the reviewed source module');
        }

        if (stageOnly) {
            const findings = stagedFindings;
            this.installedSourceScanResults.set(prepared.id, { origin: 'update', findings });
            this.emit('module:source-scan', { id: prepared.id, origin: 'update', findings });
            return entry;
        }

        let module;
        try {
            module = this.modules.has(prepared.id)
                ? await this.reloadModule(prepared.id, prepared.def, prepared.manifest, { preserveDisabled: !!options.update })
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
        if (epoch !== this._safeModeEpoch) {
            // Safe mode ran while this install was in flight: undo it.
            await this.unloadModule(prepared.id, { force: true }).catch(() => {});
            storage.api.set(INSTALLED_KEY, previousInstalled);
            throw new Error(`Safe mode was activated while installing '${prepared.id}'; the install was cancelled`);
        }
        // Promote the scan only after both persistence and runtime replacement
        // succeed. Rejected updates must not describe the still-running bytes.
        if (options.update) this._recordScan(prepared.id, prepared.findings || scanModuleSource(code), 'update');
        // An explicit install is an explicit enable.
        const disabled = this.getDisabledIds();
        if (!options.keepDisabled && !options.update && disabled.includes(prepared.id) &&
            storage.api.set(DISABLED_KEY,
                disabled.filter((other) => other !== prepared.id)) === false) {
            console.warn(`[Modules] Could not clear the disable flag for '${prepared.id}'`);
        }
        return module;
    }

    async uninstall(id) {
        if (this.modules.has(id)) {
            await this.unloadModule(id);
        }
        this.scanResults.delete(id);
        this.installedSourceScanResults.delete(id);
        const storage = this.get('core.storage');
        if (storage) {
            const installed = storage.api.get(INSTALLED_KEY, []);
            if (Array.isArray(installed) &&
                storage.api.set(INSTALLED_KEY,
                    installed.filter((entry) => entry.id !== id)) === false) {
                throw new Error(`'${id}' was unloaded, but its install record could not be removed`);
            }
            // Prune the disable flag so a future reinstall starts enabled.
            const disabled = this.getDisabledIds();
            if (disabled.includes(id) &&
                storage.api.set(DISABLED_KEY,
                    disabled.filter((other) => other !== id)) === false) {
                console.warn(`[Modules] Could not prune the disable flag for '${id}'`);
            }
        }
    }

    /**
     * Report whether an external module has registered profile-local data or
     * declares a custom data lifecycle. Install/uninstall records and disabled
     * flags are intentionally not counted: those belong to Grid's module
     * manager rather than to the module.
     */
    hasRelatedData(id) {
        const known = this.modules.has(id) ||
            this._installedEntries().some((entry) => entry.id === id);
        if (!known || id.startsWith('core.')) return false;
        const context = this.contexts.get(id);
        if (context?.storage?.hasData?.()) return true;
        const manifest = this.manifests.get(id);
        const installed = this._installedEntries().find((entry) => entry.id === id);
        return manifest?.dataLifecycle === true || installed?.dataLifecycle === true;
    }

    /**
     * Explicit factory reset for one external module in the active profile.
     *
     * Uninstall never calls this method. A loaded module may implement
     * onClearData(grid) to clear server-side or otherwise custom state before
     * its profile-local namespace is removed. Persisted custom lifecycle
     * metadata prevents a disabled module from pretending its whole reset
     * completed while its hook could not run.
     */
    async clearRelatedData(id) {
        if (typeof id !== 'string' || !id) {
            throw new TypeError('A module id is required');
        }
        if (id.startsWith('core.')) {
            throw new Error('Core module data cannot be cleared from the external-module reset');
        }
        const installed = this._installedEntries().find((entry) => entry.id === id);
        const module = this.modules.get(id);
        if (!installed && !module) {
            throw new Error(`Module '${id}' is not loaded or installed`);
        }
        const manifest = this.manifests.get(id);
        const customLifecycle = manifest?.dataLifecycle === true ||
            installed?.dataLifecycle === true;
        if (customLifecycle && !module) {
            throw new Error(
                `Load '${id}' before clearing its custom data`
            );
        }

        let custom = null;
        if (typeof module?.onClearData === 'function') {
            custom = await module.onClearData(this.scopedGrids.get(id));
        } else if (customLifecycle) {
            throw new Error(`'${id}' declares custom data but has no onClearData hook`);
        }

        const context = this.contexts.get(id);
        const durableDataCleared = await (context?.storage || new ScopedModuleStorage(this, id)).clearDurable();
        let localDataCleared = false;
        if (context?.storage) {
            localDataCleared = context.storage.clear();
        } else {
            const storage = this.get('core.storage')?.api;
            if (!storage?.get || !storage?.remove) {
                throw new Error('Profile storage is unavailable');
            }
            const key = `moduleData:v1:${id}`;
            const current = storage.get(key, {});
            localDataCleared = !!current && typeof current === 'object' &&
                !Array.isArray(current) && Object.keys(current).length > 0;
            storage.remove(key);
        }

        const result = { id, localDataCleared: localDataCleared || durableDataCleared, custom };
        this.emit('module:data-cleared', result);
        return result;
    }

    // Installed records with a usable id, in persisted (load) order.
    _installedEntries() {
        const stored = this.get('core.storage')?.api?.get?.(INSTALLED_KEY, []) || [];
        return Array.isArray(stored)
            ? stored.filter((entry) => typeof entry?.id === 'string')
            : [];
    }

    // Install records for UI/tooling: copies in load order, with ordering
    // metadata cloned so callers cannot mutate stored state.
    getInstalled() {
        return this._installedEntries().map((entry) => {
            const copy = { ...entry };
            if (entry.dependencies) {
                copy.dependencies = JSON.parse(JSON.stringify(entry.dependencies));
            }
            if (entry.loadAfter) copy.loadAfter = [...entry.loadAfter];
            if (entry.updateSource) copy.updateSource = JSON.parse(JSON.stringify(entry.updateSource));
            return copy;
        });
    }

    // Load every persisted external module. A broken module logs and is
    // skipped — third-party code must never break boot. Modules the user
    // disabled are skipped without ever being evaluated, and so is any
    // module whose stamped hard dependencies land in that skip set —
    // attempting it would only produce a misleading hard error.
    async loadInstalled() {
        const storage = this.get('core.storage');
        if (!storage) return;
        const installed = storage.api.get(INSTALLED_KEY, []);
        if (!Array.isArray(installed)) return;

        const disabled = new Set(this.getDisabledIds());
        const skipped = new Map(); // id -> 'disabled' | blocking dependency id
        for (const entry of installed) {
            if (typeof entry?.id !== 'string') continue;
            if (disabled.has(entry.id)) {
                skipped.set(entry.id, 'disabled');
                continue;
            }
            // A disabled CORE dependency still loads (it only pauses after
            // boot), so it never blocks a dependent — only skipped or
            // disabled externals do.
            const blockedBy = this._requiredDeps(entry)
                .find((dep) => skipped.has(dep) ||
                    (disabled.has(dep) && !dep.startsWith('core.')));
            if (blockedBy) skipped.set(entry.id, blockedBy);
        }

        let stampsChanged = false;
        for (const entry of installed) {
            const reason = typeof entry?.id === 'string' ? skipped.get(entry.id) : null;
            if (reason === 'disabled') continue;
            if (reason) {
                const error = new Error(`depends on '${reason}', which is disabled`);
                console.warn(`[Modules] Not loading '${entry.id}': ${error.message}`);
                this.emit('module:error', { id: entry.id, error, phase: 'dependency-disabled' });
                continue;
            }
            try {
                const module = await this._loadInstalledEntry(entry);
                // Re-stamp drifted URL manifests (and any pre-stamp record)
                // so the ordering tools see the real constraints. Batched
                // into one write below; a failed write must not break boot.
                if (module && this._stampEntry(entry, this.manifests.get(entry.id))) {
                    stampsChanged = true;
                }
            } catch (e) {
                const source = entry?.kind === 'code' || Object.hasOwn(entry || {}, 'code')
                    ? 'pinned source'
                    : entry?.url;
                console.error(`[Modules] Failed to load installed module '${entry?.id}' from ${source}:`, e);
                this.emit('module:error', { id: entry?.id, error: e, phase: 'install-load' });
            }
        }
        if (stampsChanged) {
            // Merge the refreshed stamps into a FRESH read: a module's
            // onLoad may have installed/uninstalled/reordered records while
            // this loop awaited, and writing the boot-time snapshot back
            // wholesale would silently revert those changes.
            const current = storage.api.get(INSTALLED_KEY, []);
            if (Array.isArray(current)) {
                const stampById = new Map(installed
                    .filter((entry) => typeof entry?.id === 'string')
                    .map((entry) => [entry.id, entry]));
                for (const entry of current) {
                    const stamped = typeof entry?.id === 'string'
                        ? stampById.get(entry.id) : null;
                    if (!stamped) continue;
                    if ('dependencies' in stamped) entry.dependencies = stamped.dependencies;
                    else delete entry.dependencies;
                    if ('loadAfter' in stamped) entry.loadAfter = stamped.loadAfter;
                    else delete entry.loadAfter;
                    if (stamped.dataLifecycle === true) entry.dataLifecycle = true;
                    else delete entry.dataLifecycle;
                    if (stamped.version) entry.version = stamped.version;
                    else delete entry.version;
                    // Only merge a runtime pin into the same source record;
                    // an explicit reinstall during boot may replace that id.
                    if (stamped.runtime === 'sandbox-v1' && entry.url === stamped.url &&
                        entry.code === stamped.code && entry.integrity === stamped.integrity) entry.runtime = 'sandbox-v1';
                }
                if (storage.api.set(INSTALLED_KEY, current) === false) {
                    console.warn('[Modules] Could not refresh installed module metadata (storage write failed)');
                }
            }
        }
    }

    async _loadInstalledEntry(entry, scanOrigin = 'boot') {
        if (entry?.kind === 'code' || Object.hasOwn(entry || {}, 'code')) {
            if (typeof entry.id !== 'string' || typeof entry.code !== 'string') {
                throw new Error('Invalid persisted source module record');
            }
            // Check the pin here as well as in loadOrReloadFromCode so a
            // future override/wrapper cannot accidentally bypass the
            // boot-time fail-closed boundary.
            await verifyCodeIntegrity(entry.code, entry.integrity);
            return this.loadOrReloadFromCode(entry.code, {
                id: entry.id,
                integrity: entry.integrity,
                ...(entry.runtime ? { runtime: entry.runtime } : {}),
                externalOnly: true,
                scanOrigin,
            });
        }
        if (typeof entry?.url !== 'string' || !entry.url) {
            throw new Error('Invalid persisted URL module record');
        }
        return this.loadFromURL(entry.url, { id: entry.id, ...(entry.runtime ? { runtime: entry.runtime } : {}), scanOrigin });
    }

    // --- Load order: stamps, warnings, and auto-sort ---

    // Ordering metadata is stamped into install records at install time
    // and refreshed after loads/reloads, so warnings and auto-sort work
    // even for modules that are not currently loaded. `loadAfter` is a
    // soft manifest hint (array of module ids) — unlike `dependencies` it
    // is never enforced at load time; it only steers ordering.
    // Returns true when the entry changed.
    _stampEntry(entry, manifest, runtime = this.getExecutionMode(entry.id)) {
        const rawDeps = manifest?.dependencies;
        let deps = null;
        if (Array.isArray(rawDeps)) {
            const cleaned = rawDeps.filter((dep) => typeof dep === 'string');
            if (cleaned.length) deps = cleaned;
        } else if (rawDeps && typeof rawDeps === 'object') {
            if (Object.keys(rawDeps).length) deps = { ...rawDeps };
        }
        const loadAfter = Array.isArray(manifest?.loadAfter)
            ? manifest.loadAfter.filter((dep) => typeof dep === 'string')
            : [];
        const dataLifecycle = manifest?.dataLifecycle === true;
        const pinRuntime = runtime === 'sandbox-v1' && entry.runtime !== 'sandbox-v1';
        const version = typeof manifest?.version === 'string' ? manifest.version : null;
        const changed = pinRuntime ||
            version !== (entry.version ?? null) ||
            JSON.stringify(deps) !== JSON.stringify(entry.dependencies ?? null) ||
            JSON.stringify(loadAfter.length ? loadAfter : null) !==
                JSON.stringify(entry.loadAfter ?? null) ||
            dataLifecycle !== (entry.dataLifecycle === true);
        if (!changed) return false;
        if (version) entry.version = version;
        else delete entry.version;
        if (deps) entry.dependencies = deps;
        else delete entry.dependencies;
        if (loadAfter.length) entry.loadAfter = loadAfter;
        else delete entry.loadAfter;
        if (dataLifecycle) entry.dataLifecycle = true;
        else delete entry.dataLifecycle;
        if (pinRuntime) entry.runtime = 'sandbox-v1';
        return true;
    }

    // Keep ordering metadata current when a live reload changes a module's
    // manifest (boot re-stamps in bulk; see loadInstalled). Best-effort:
    // a stamp failure (e.g. a circular module-authored dependencies object
    // exploding JSON.stringify) must never propagate into the lifecycle
    // paths that call this.
    _refreshInstalledStamp(id) {
        try {
            const storage = this.get('core.storage');
            if (!storage?.api?.set) return;
            const stored = storage.api.get(INSTALLED_KEY, []);
            if (!Array.isArray(stored)) return;
            const entry = stored.find((item) => item?.id === id);
            if (!entry || !this.manifests.has(id)) return;
            if (this._stampEntry(entry, this.manifests.get(id)) &&
                storage.api.set(INSTALLED_KEY, stored) === false) {
                console.warn(`[Modules] Could not refresh install metadata for '${id}'`);
            }
        } catch (e) {
            console.warn(`[Modules] Could not refresh install metadata for '${id}':`, e);
        }
    }

    // Ids `entry` must load after, per its stamp.
    _entryConstraints(entry) {
        return {
            deps: this._requiredDeps(entry),
            after: Array.isArray(entry?.loadAfter)
                ? entry.loadAfter.filter((dep) => typeof dep === 'string')
                : [],
        };
    }

    // Stable topological sort of install records: an entry follows every
    // installed id named by its dependencies/loadAfter stamp; entries the
    // graph doesn't constrain keep their relative order. Cyclic groups
    // stay in current order and are reported in warnings. Records without
    // a usable id (nothing to sort by) are carried through at the end.
    _sortEntries(entries) {
        const valid = entries.filter((entry) => typeof entry?.id === 'string');
        const malformed = entries.filter((entry) => typeof entry?.id !== 'string');
        const ids = valid.map((entry) => entry.id);
        if (new Set(ids).size !== ids.length) {
            return {
                entries,
                changed: false,
                warnings: [{
                    kind: 'duplicate-ids',
                    ids,
                    message: 'Installed module records contain duplicate ids; not sorting',
                }],
            };
        }
        const position = new Map(valid.map((entry, index) => [entry.id, index]));
        const predecessors = new Map();
        for (const entry of valid) {
            const { deps, after } = this._entryConstraints(entry);
            predecessors.set(entry.id, new Set(
                [...deps, ...after].filter((dep) => dep !== entry.id && position.has(dep))
            ));
        }

        const warnings = [];
        const sorted = [];
        const remaining = new Set(position.keys());
        while (remaining.size) {
            let next = null;
            for (const id of remaining) { // lowest original position wins: stability
                const ready = [...predecessors.get(id)].every((dep) => !remaining.has(dep));
                if (ready && (next === null || position.get(id) < position.get(next))) {
                    next = id;
                }
            }
            if (next === null) {
                const cycle = [...remaining].sort((a, b) => position.get(a) - position.get(b));
                warnings.push({
                    kind: 'cycle',
                    ids: cycle,
                    message: `Circular load-order constraints between ${cycle.join(', ')}`,
                });
                sorted.push(...cycle);
                break;
            }
            sorted.push(next);
            remaining.delete(next);
        }

        const byId = new Map(valid.map((entry) => [entry.id, entry]));
        const result = [...sorted.map((id) => byId.get(id)), ...malformed];
        const changed = result.some((entry, index) => entry !== entries[index]);
        return { entries: result, changed, warnings };
    }

    // Compute (and by default persist) the best-known load order for
    // installed externals. Applies at the next boot.
    autoSortInstalled({ dryRun = false } = {}) {
        const storage = this.get('core.storage');
        const stored = storage?.api?.get?.(INSTALLED_KEY, []) || [];
        const entries = Array.isArray(stored) ? stored : [];
        const { entries: sorted, changed, warnings } = this._sortEntries(entries);
        if (changed && !dryRun) {
            if (!storage?.api?.set || storage.api.set(INSTALLED_KEY, sorted) === false) {
                throw new Error('Could not persist the module load order');
            }
            this.emit('modules:order-changed', {
                order: sorted.filter((entry) => typeof entry?.id === 'string')
                    .map((entry) => entry.id),
            });
        }
        return {
            order: sorted.filter((entry) => typeof entry?.id === 'string')
                .map((entry) => entry.id),
            changed,
            warnings,
        };
    }

    // Persist an explicit external load order (applies at the next boot).
    // `ids` must contain every installed module id exactly once.
    setInstalledOrder(ids) {
        if (!Array.isArray(ids)) {
            throw new TypeError('setInstalledOrder expects an array of module ids');
        }
        const storage = this.get('core.storage');
        const stored = storage?.api?.get?.(INSTALLED_KEY, []) || [];
        const entries = Array.isArray(stored) ? stored : [];
        const valid = entries.filter((entry) => typeof entry?.id === 'string');
        const malformed = entries.filter((entry) => typeof entry?.id !== 'string');
        const currentIds = valid.map((entry) => entry.id);
        if (new Set(currentIds).size !== currentIds.length) {
            throw new Error('Installed module records contain duplicate ids; uninstall one first');
        }
        const sameSet = ids.length === currentIds.length &&
            new Set(ids).size === ids.length &&
            ids.every((id) => currentIds.includes(id));
        if (!sameSet) {
            throw new Error('New order must contain every installed module id exactly once');
        }
        const byId = new Map(valid.map((entry) => [entry.id, entry]));
        const next = [...ids.map((id) => byId.get(id)), ...malformed];
        if (!next.some((entry, index) => entry !== entries[index])) {
            return { order: ids.slice(), changed: false };
        }
        if (!storage?.api?.set || storage.api.set(INSTALLED_KEY, next) === false) {
            throw new Error('Could not persist the module load order');
        }
        this.emit('modules:order-changed', { order: ids.slice() });
        return { order: ids.slice(), changed: true };
    }

    // Known-breaking or suspicious orderings for the UI/console to warn
    // about before they bite at the next boot:
    // - 'dependency' / 'loadAfter': the entry is ordered before something
    //   it must (or asks to) follow;
    // - 'disabled-dependency': a hard dependency is persistently disabled,
    //   so this entry will be skipped at the next launch;
    // - 'missing-dependency': a hard dependency is neither core, loaded,
    //   nor installed — the entry will fail at the next launch.
    checkInstalledOrder() {
        const entries = this._installedEntries();
        const position = new Map(entries.map((entry, index) => [entry.id, index]));
        const disabled = new Set(this.getDisabledIds());
        const violations = [];
        for (const entry of entries) {
            const { deps, after } = this._entryConstraints(entry);
            for (const dep of deps) {
                if (dep === entry.id) continue;
                if (position.has(dep)) {
                    if (position.get(dep) > position.get(entry.id)) {
                        violations.push({
                            id: entry.id, kind: 'dependency', target: dep,
                            message: `${entry.id} loads before its dependency ${dep}`,
                        });
                    }
                    if (disabled.has(dep) && !disabled.has(entry.id)) {
                        violations.push({
                            id: entry.id, kind: 'disabled-dependency', target: dep,
                            message: `${entry.id} depends on ${dep}, which is disabled — it will be skipped at the next launch`,
                        });
                    }
                } else if (disabled.has(dep) && !disabled.has(entry.id)) {
                    // A disabled core dependency still loads (paused); a
                    // disabled orphan external blocks the dependent outright.
                    violations.push({
                        id: entry.id, kind: 'disabled-dependency', target: dep,
                        message: dep.startsWith('core.')
                            ? `${entry.id} depends on ${dep}, which is disabled — it will run against a paused module at the next launch`
                            : `${entry.id} depends on ${dep}, which is disabled — it will be skipped at the next launch`,
                    });
                } else if (!dep.startsWith('core.') && !this.modules.has(dep)) {
                    violations.push({
                        id: entry.id, kind: 'missing-dependency', target: dep,
                        message: `${entry.id} depends on ${dep}, which is not installed`,
                    });
                }
            }
            for (const target of after) {
                if (target === entry.id || !position.has(target)) continue;
                if (position.get(target) > position.get(entry.id)) {
                    violations.push({
                        id: entry.id, kind: 'loadAfter', target,
                        message: `${entry.id} asks to load after ${target} but is ordered before it`,
                    });
                }
            }
        }
        return violations;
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
