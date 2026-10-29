import { createStarterWorldRecords, STARTER_WORLD_NAME, STARTER_WORLD_VERSION, STARTER_GUIDE_KIND, createStarterSpaceOperations, starterArrivalPose } from './StarterWorld.js';
import { createFirstRunView } from './FirstRunView.js';

export const FIRST_RUN_STATE_KEY = 'firstRunExperience:v1';
export const FIRST_RUN_WINDOW_KIND = 'getting-started';

function layerId(value) {
    return Number.isInteger(value) && value >= 0 && value <= 1000000 ? value : null;
}

function layerIdentity(info) {
    return info && typeof info.owner === 'string' && info.owner.length > 0 && info.owner.length <= 256
        && Number.isSafeInteger(info.created) && info.created >= 0
        ? { owner: info.owner, created: info.created } : null;
}

export function normalizeFirstRunState(raw) {
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
        opened: value.opened === true,
        skipped: value.skipped === true,
        layerId: layerId(value.layerId),
        layerIdentity: layerIdentity(value.layerIdentity),
        homeLayerId: layerId(value.homeLayerId) ?? 0,
        seed: typeof value.seed === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(value.seed) ? value.seed : null,
        contentInstalled: value.contentInstalled === true,
        contentVersion: Number.isInteger(value.contentVersion) ? value.contentVersion : 0
    };
}

export class FirstRunExperience {
    constructor(grid, windowManager, ctx = {}) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.signal = ctx.signal;
        this.ctx = ctx;
        this.destroyed = false;
        this.roots = new Set();
        this.visitPromise = null;
        this.visitController = null;
        this.operationRevision = 0;
        this.progressLoaded = false;
        this.progressQueue = Promise.resolve();
    }

    async init() {
        // Resolve profile documents before placed windows restore. Browser
        // preferences alone are tied to an origin, including Electron's port.
        try { await this._loadProgress(); }
        catch (error) { this.progressLoadError = error; }
        if (!this._live()) return;
        this.disposeKind = this.windowManager.registerKind(FIRST_RUN_WINDOW_KIND, () => this._options());
        this.disposeGuideKind = this.windowManager.registerKind(STARTER_GUIDE_KIND, (_params, context) => {
            // A saved/imported/foreign window is data, not permission to bind
            // this profile's navigation or tools to somebody else's anchor.
            const state = this._state();
            const owner = this._module('core.users')?.api?.getCurrentUser?.()?.publicKey;
            if (!owner || context?.entity?.data?.owner !== owner
                || context.entity.id !== `${state.seed}-Playground guide`) return null;
            return this._options({ guide: true, anchorId: context.entity.id });
        });
        this.ctx.use?.(this.disposeKind);
        this.ctx.use?.(this.disposeGuideKind);
    }

    _state() { return normalizeFirstRunState(this.grid.storage?.get(FIRST_RUN_STATE_KEY)); }
    async _loadProgress() {
        if (this.progressLoaded) return;
        const storage = this.grid.storage;
        if (storage?.getDurable) {
            const saved = await storage.getDurable(FIRST_RUN_STATE_KEY);
            this._assertLive();
            if (saved !== null) storage.set(FIRST_RUN_STATE_KEY, normalizeFirstRunState(saved));
            else {
                const local = storage.get(FIRST_RUN_STATE_KEY);
                if (local) await storage.setDurable(FIRST_RUN_STATE_KEY, normalizeFirstRunState(local));
            }
        }
        this._assertLive();
        this.progressLoaded = true;
        this.progressLoadError = null;
    }

    _save(patch) {
        if (this.progressLoadError) throw new Error('Playground progress is unavailable. Try again when profile storage is connected.');
        const next = { ...this._state(), ...patch };
        if (!this.grid.storage?.set) throw new Error('Profile storage is unavailable');
        this.grid.storage.set(FIRST_RUN_STATE_KEY, next);
        if (this.grid.storage.setDurable) {
            const storage = this.grid.storage;
            this.progressQueue = this.progressQueue.catch(() => {}).then(() => storage.setDurable(FIRST_RUN_STATE_KEY, next));
            // Open/Skip are synchronous UI paths. Critical placement stages
            // await this queue; other failures stay visible and retryable.
            const write = this.progressQueue;
            write.then(() => {
                if (this.progressQueue === write) this.progressWriteError = null;
            }, error => {
                if (this.progressQueue === write) this.progressWriteError = error;
                if (!this._live()) return;
                for (const root of this.roots) {
                    const status = root.querySelector?.('[role="status"]');
                    if (status) status.textContent = error?.message || 'Progress could not be saved.';
                }
            });
        }
        return next;
    }
    _live() { return !this.destroyed && !this.signal?.aborted; }
    _assertLive() { if (!this._live()) throw new Error('Getting Started was closed or reloaded'); }
    _module(id) { return this.grid.modules.get(id); }

    async start() {
        // The profile gate sets this only for identities created after the
        // starter experience was introduced; imports and migrations omit it.
        if (!this._live() || this.progressLoadError || this.grid.profileManager?.session?.firstRunExperienceVersion !== 1
            || this._state().opened) return false;
        return !!this.open();
    }

    captureState() {
        const win = [...(this.windowManager.windows || [])].find(w => w.kind === FIRST_RUN_WINDOW_KIND && !w.entityId);
        return win ? { open: true, minimized: win.minimized === true } : null;
    }
    restore(state) {
        if (state?.open !== true) return null;
        const win = this.open();
        if (state.minimized && win && !win.minimized) win.minimize?.();
        return win;
    }

    open() {
        if (!this._live()) return null;
        const existing = [...(this.windowManager.windows || [])].find(w => w.kind === FIRST_RUN_WINDOW_KIND && !w.entityId);
        if (existing) { existing.activate?.(); return existing; }
        const win = this.windowManager.create({ ...this._options(), kind: FIRST_RUN_WINDOW_KIND, params: {},
            x: Math.max(16, Math.round((globalThis.innerWidth || 1000) / 2 - 270)), y: 60 });
        if (win) {
            try { this._save({ opened: true }); }
            catch (error) {
                win.body?.querySelector?.('[role="status"]')?.replaceChildren?.(
                    document.createTextNode(error?.message || 'Progress could not be saved'));
            }
        }
        return win;
    }

    skip() {
        this.operationRevision++;
        this.visitController?.abort();
        this._save({ opened: true, skipped: true });
        for (const win of [...(this.windowManager.windows || [])]) {
            if (win.kind === FIRST_RUN_WINDOW_KIND && !win.entityId) win.close?.();
        }
    }

    visitStarter({ fresh = false } = {}) {
        if (this.visitPromise) return this.visitPromise;
        const controller = new AbortController();
        this.visitController = controller;
        this.visitPromise = this._visitStarter(controller.signal, { fresh }).finally(() => {
            this.visitPromise = null;
            if (this.visitController === controller) this.visitController = null;
        });
        return this.visitPromise;
    }

    _matchesLayer(spaces, state, owner) {
        const info = spaces.getLayerInfo?.(state.layerId)
            || spaces.listLayers?.().find(layer => layer.id === state.layerId);
        const identity = layerIdentity(info);
        return !!identity && !!state.layerIdentity && identity.owner === owner
            && identity.owner === state.layerIdentity.owner && identity.created === state.layerIdentity.created;
    }

    async _visitStarter(signal, { fresh = false } = {}) {
        const assertOperation = () => {
            this._assertLive();
            if (signal.aborted) throw new Error('Opening the playground was cancelled');
        };
        assertOperation();
        if (!this.progressLoaded && this.grid.storage?.getDurable) await this._loadProgress();
        assertOperation();
        if (this.progressWriteError) this._save({});
        const spaces = this._module('core.spaces')?.api;
        const ui = this._module('core.ui')?.api;
        if (!spaces?.createLayer || !spaces?.switchLayer || !ui?.spawnEntityGraphFromData) {
            throw new Error('Spaces and world editing must be enabled to open the playground');
        }
        let state = this._state();
        const originalHome = state.homeLayerId;
        if (fresh) state = { ...state, layerId: null, layerIdentity: null, seed: null, contentInstalled: false };
        const owner = this._module('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!owner) throw new Error('Open a profile before creating a playground');
        if (state.layerId !== null && !this._matchesLayer(spaces, state, owner)) {
            // Numeric slots are reused after deletion. Never switch to or seed
            // a new user project that happens to occupy the old slot.
            state = this._save({ layerId: null, layerIdentity: null, seed: null, contentInstalled: false });
        }
        if (state.layerId === null) {
            const context = spaces.getContext?.();
            const homeLayerId = fresh ? originalHome
                : context?.type === 'personal' ? layerId(spaces.getActiveLayer?.()) ?? 0 : 0;
            const created = await spaces.createLayer({ name: STARTER_WORLD_NAME });
            assertOperation();
            if (layerId(created) === null) throw new Error('The playground layer could not be created');
            const identity = layerIdentity(spaces.getLayerInfo?.(created)
                || spaces.listLayers?.().find(layer => layer.id === created));
            if (!identity || identity.owner !== owner) throw new Error('The playground identity could not be verified');
            state = this._save({ layerId: created, layerIdentity: identity, homeLayerId,
                seed: crypto.randomUUID(), contentInstalled: false });
        }
        await this.progressQueue;
        assertOperation();
        const previousContext = spaces.getContext?.();
        const previousLayer = spaces.getActiveLayer?.();
        const previousIdentity = layerIdentity(spaces.getLayerInfo?.(previousLayer));
        await spaces.switchLayer(state.layerId);
        if (signal.aborted && this._live()
            && this._module('core.spaces')?.api === spaces
            && spaces.getActiveLayer?.() === state.layerId
            && this._matchesLayer(spaces, state, owner)) {
            // Switching has an awaited deactivation boundary. Skip can arrive
            // there; restore only while our target is still the current view.
            const currentOwner = this._module('core.users')?.api?.getCurrentUser?.()?.publicKey;
            if (currentOwner === owner && previousLayer !== state.layerId) {
                if (previousContext?.type === 'personal' && previousIdentity
                    && this._matchesLayer(spaces, { layerId: previousLayer, layerIdentity: previousIdentity }, owner)) {
                    await spaces.returnHome?.(previousLayer);
                } else if (previousContext?.type === 'plaza') {
                    await spaces.returnToPlaza?.();
                } else if (previousContext?.type === 'visiting' && previousContext.owner) {
                    await spaces.enterUserLayer?.(previousContext.owner, previousContext.targetLayer ?? 0);
                }
            }
        }
        const isCurrent = () => this._live() && !signal.aborted
            && this._module('core.spaces')?.api === spaces
            && spaces.getContext?.()?.type === 'personal'
            && spaces.getActiveLayer?.() === state.layerId
            && this._matchesLayer(spaces, state, owner)
            && this._module('core.users')?.api?.getCurrentUser?.()?.publicKey === owner;
        if (!isCurrent()) throw new Error('The active layer changed while opening the playground');
        if (!state.contentInstalled) {
            const records = createStarterWorldRecords(state.seed, { homeLayerId: state.homeLayerId, owner });
            const entities = this._module('core.entities')?.api;
            // A previous run may have committed content before the UI state write.
            // Preserve it, including user edits, rather than resetting the world.
            const alreadyPresent = records.some(record => entities?.get?.(record.data.id));
            if (!alreadyPresent) {
                const components = this._module('core.components')?.api;
                if (!components?.applyComponentTransaction || !components?.getComponentsWithRevision) {
                    throw new Error('Components must be enabled to create the playground.');
                }
                const target = { kind: 'space', id: String(state.layerId) };
                const snapshot = components.getComponentsWithRevision(target);
                if (!snapshot) throw new Error('The playground settings are unavailable.');
                const operations = createStarterSpaceOperations(state.seed).filter(operation =>
                    !snapshot.components.some(component => component.type === operation.type));
                if (operations.length) await components.applyComponentTransaction(target, operations, {
                    signal, expectedRevision: snapshot.revision,
                    isCurrent: () => isCurrent() && this._module('core.components')?.api === components
                });
                if (!isCurrent()) throw new Error('The active layer changed while building the playground');
                const placed = await this._module('core.ui').api.spawnEntityGraphFromData(records, 'create starter playground', {
                    signal, isCurrent
                });
                if (!Array.isArray(placed) || placed.length !== records.length) {
                    throw new Error('The playground could not be placed. Check layer access and try again.');
                }
            }
            if (!isCurrent()) throw new Error('The active layer changed while building the playground');
            this._save({ contentInstalled: true,
                contentVersion: alreadyPresent && !entities?.get?.(`${state.seed}-Spatial browser`)
                    ? Math.max(1, state.contentVersion) : STARTER_WORLD_VERSION, skipped: false });
            await this.progressQueue;
            if (!isCurrent()) throw new Error('The active layer changed while saving the playground');
            const scene = this._module('core.scene');
            if (!alreadyPresent && scene?.camera?.isPerspectiveCamera && !scene.renderer?.xr?.isPresenting
                && (scene.api?.getRenderCamera?.() || scene.camera) === scene.camera) {
                const pose = starterArrivalPose({ fov: scene.camera.getEffectiveFOV(), aspect: scene.camera.aspect });
                if (!ui.teleportTo?.(pose.position, { lookAt: pose.target })) await this._frameStarter(state);
            } else await this._frameStarter(state);
        }
        for (const root of this.roots) this._refresh(root);
        return state.layerId;
    }

    async _frameStarter(state) {
        // Framing is a convenience. XR, Flatland, cinematic control, or user
        // edits may make it unavailable after the content already committed.
        const entities = this._module('core.entities')?.api;
        const browser = entities?.get?.(`${state.seed}-Spatial browser`);
        try {
            if (browser) {
                const scene = this._module('core.scene');
                if (scene && (scene.renderer?.xr?.isPresenting || !scene.camera?.isPerspectiveCamera
                    || (scene.api?.getRenderCamera?.() || scene.camera) !== scene.camera)) return false;
                const spawn = this._module('core.spaces')?.api?.getSpaceComponents?.(state.layerId)
                    ?.find(component => component.type === 'space-spawn-point' && component.enabled !== false);
                if (spawn) return await this._module('core.components')?.api?.invokeComponentAction?.(spawn.id, 'go-to-spawn');
            }
            const names = browser ? ['Playground guide', 'Spatial browser']
                : ['Sculpture', 'Lift / lower sculpture', 'Control panel backing'];
            const ids = names.map(name => `${state.seed}-${name}`).filter(id => entities?.get?.(id));
            if (!ids.length) return false;
            return this._module('core.ui')?.api?.frameEntities?.(ids) ?? false;
        } catch { return false; }
    }

    async enterStarter(options) {
        const revision = this.operationRevision;
        const alreadyInstalled = this._state().contentInstalled && !options?.fresh;
        const id = await this.visitStarter(options);
        this._assertLive();
        if (revision !== this.operationRevision) throw new Error('Opening the playground was cancelled');
        if (alreadyInstalled) await this._frameStarter(this._state());
        for (const win of [...(this.windowManager.windows || [])]) {
            if (win.kind === FIRST_RUN_WINDOW_KIND && !win.entityId && !win.minimized) win.minimize?.();
        }
        return id;
    }

    async trySculpture() {
        const revision = this.operationRevision;
        await this.visitStarter();
        this._assertLive();
        if (revision !== this.operationRevision) throw new Error('Interaction was cancelled');
        const state = this._state();
        this.focusStation('sculpture');
        const result = await this._module('core.ui')?.api?.interactEntity?.(`${state.seed}-Sculpture`);
        if (!result) throw new Error('The sculpture is unavailable. You can add objects through the Objects menu.');
        return result;
    }

    async tryGravity() {
        const revision = this.operationRevision;
        await this.visitStarter();
        this._assertLive();
        if (revision !== this.operationRevision) throw new Error('Interaction was cancelled');
        const result = await this._module('core.ui')?.api?.interactEntity?.(`${this._state().seed}-Try moving this sphere`);
        if (!result) throw new Error('The sphere is unavailable. Your playground edits have been kept.');
        this._assertLive();
        if (revision !== this.operationRevision) throw new Error('Interaction was cancelled');
        // Frame the reset ball at its drop height so its whole fall is visible.
        this.focusStation('gravity');
        return result;
    }

    async returnHome() {
        this._assertLive();
        this.operationRevision++;
        this.visitController?.abort();
        const state = this._state();
        return this._module('core.spaces')?.api?.returnHome?.(state.homeLayerId);
    }

    _focusTool(kind, open) {
        const existing = [...(this.windowManager.windows || [])].find(win => win.kind === kind && !win.entityId);
        if (existing) return existing.activate?.();
        return open();
    }

    _tool(action) {
        const ui = this._module('core.ui');
        if (action === 'map') return this._focusTool('space-map', () => ui?.spaceMap?.toggle?.());
        if (action === 'objects') return this._focusTool('objects-menu', () => ui?.objectsMenu?.toggle?.());
        if (action === 'avatar') return ui?.api?.openCyberdeck?.('avatar');
        if (action === 'emotes') return ui?.api?.openAvatarEmotes?.();
        if (action === 'modules') return ui?.api?.openCyberdeck?.('modules');
        if (action === 'access') return ui?.spaceMap?.show?.({ tab: 'access',
            layerId: this._module('core.spaces')?.api?.getActiveLayer?.() });
        if (action === 'friends') return ui?.friendsWindow?.show?.();
        if (action === 'tour') return ui?.api?.openTutorial?.();
        if (action === 'drawing') return ui?.api?.openPointerTools?.();
        if (action === 'network') return this._module('core.network')?.api?.toggle?.();
        return false;
    }

    _requirePlayground() {
        this._assertLive();
        const state = this._state();
        const spaces = this._module('core.spaces')?.api;
        const owner = this._module('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!state.seed || !spaces || spaces.getContext?.()?.type !== 'personal'
            || spaces.getActiveLayer?.() !== state.layerId || !this._matchesLayer(spaces, state, owner)) {
            throw new Error('Return to your playground first.');
        }
        return state;
    }

    focusStation(station) {
        const state = this._requirePlayground();
        const names = {
            browser: ['Spatial browser'],
            sculpture: ['Sculpture', 'Lift / lower sculpture', 'Control panel backing'],
            gravity: ['Try moving this sphere', 'Gravity landing pad'],
            portal: ['Return home', 'Home title', 'Home controls'],
            shapes: ['Try moving this cube', 'Try moving this sphere']
        }[station];
        const entities = this._module('core.entities')?.api;
        const ids = names?.map(name => `${state.seed}-${name}`).filter(id => entities?.get?.(id)) || [];
        if (!ids.length) throw new Error('This station was removed or belongs to an older playground. Your edits have been kept.');
        const ui = this._module('core.ui')?.api;
        const scene = this._module('core.scene');
        if (scene && (scene.renderer?.xr?.isPresenting || !scene.camera?.isPerspectiveCamera
            || (scene.api?.getRenderCamera?.() || scene.camera) !== scene.camera)) {
            throw new Error('Switch to normal perspective navigation to move closer.');
        }
        // A live CSS3D window hides its placeholder mesh. The existing Go To
        // action measures that anchor without mistaking it for hidden content.
        const result = station === 'browser' ? ui?.goToEntity?.(ids[0]) : ui?.frameEntities?.(ids);
        if (!result) throw new Error('Switch to normal perspective navigation to move closer.');
        return result;
    }

    async visitStation(station) {
        const revision = this.operationRevision;
        await this.visitStarter();
        this._assertLive();
        if (revision !== this.operationRevision) throw new Error('Navigation was cancelled');
        return this.focusStation(station);
    }

    async createUpdatedStarter() {
        // An explicit additional layer, never an in-place migration/reset.
        if (this._state().contentVersion >= STARTER_WORLD_VERSION) return this.enterStarter();
        return this.enterStarter({ fresh: true });
    }

    _options({ guide = false, anchorId = null } = {}) {
        const tool = action => () => {
            if (guide) this._requirePlayground(); else this._assertLive();
            return this._tool(action);
        };
        const view = createFirstRunView({ guide, isLive: () => this._live()
            && (!guide || anchorId === `${this._state().seed}-Playground guide`), actions: {
            enter: () => this.enterStarter(), skip: () => this.skip(),
            home: () => this.returnHome(), upgrade: () => this.createUpdatedStarter(),
            browser: () => guide ? this.focusStation('browser') : this.visitStation('browser'),
            shapes: () => guide ? this.focusStation('shapes') : this.visitStation('shapes'),
            sculpture: () => this.trySculpture(),
            gravity: () => this.tryGravity(),
            portal: () => guide ? this.focusStation('portal') : this.visitStation('portal'),
            newBrowser: () => {
                this._requirePlayground();
                const browser = this._module('core.browser')?.api;
                if (!browser?.open) throw new Error('Enable Web Browser in Modules to open a panel.');
                return browser.open(null, { mode: 'panel' });
            },
            objects: tool('objects'), avatar: tool('avatar'), drawing: tool('drawing'),
            access: tool('access'), friends: tool('friends'), tour: tool('tour')
        } });
        view.root._firstRunView = view;
        this.roots.add(view.root); this._refresh(view.root);
        return { title: guide ? 'Playground guide' : 'Getting Started', content: view.root,
            width: guide ? 400 : 540, height: guide ? 560 : 530, minWidth: 300, minHeight: 300,
            contentPadding: false, resizable: true, placeable: guide,
            onDispose: () => this.roots.delete(view.root) };
    }

    _refresh(root) {
        const state = this._state();
        root._firstRunView.update({ installed: state.contentInstalled,
            newerAvailable: state.contentInstalled && state.contentVersion < STARTER_WORLD_VERSION });
    }

    destroy() {
        this.destroyed = true;
        this.operationRevision++;
        this.visitController?.abort();
        this.disposeKind?.(); this.disposeKind = null;
        this.disposeGuideKind?.(); this.disposeGuideKind = null;
        this.roots.clear();
    }
}
