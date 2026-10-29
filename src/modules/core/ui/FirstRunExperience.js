import { createStarterWorldRecords, STARTER_WORLD_NAME, STARTER_WORLD_VERSION } from './StarterWorld.js';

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
        this.destroyed = false;
        this.roots = new Set();
        this.visitPromise = null;
        this.visitController = null;
        this.operationRevision = 0;
    }

    init() {
        this.disposeKind = this.windowManager.registerKind(FIRST_RUN_WINDOW_KIND, () => this._options());
    }

    _state() { return normalizeFirstRunState(this.grid.storage?.get(FIRST_RUN_STATE_KEY)); }
    _save(patch) {
        const next = { ...this._state(), ...patch };
        if (!this.grid.storage?.set) throw new Error('Profile storage is unavailable');
        this.grid.storage.set(FIRST_RUN_STATE_KEY, next);
        return next;
    }
    _live() { return !this.destroyed && !this.signal?.aborted; }
    _assertLive() { if (!this._live()) throw new Error('Getting Started was closed or reloaded'); }
    _module(id) { return this.grid.modules.get(id); }

    async start() {
        // The profile gate sets this only for identities created after the
        // starter experience was introduced; imports and migrations omit it.
        if (!this._live() || this.grid.profileManager?.session?.firstRunExperienceVersion !== 1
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
            x: Math.max(16, Math.round((globalThis.innerWidth || 1000) / 2 - 250)), y: 60 });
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

    visitStarter() {
        if (this.visitPromise) return this.visitPromise;
        const controller = new AbortController();
        this.visitController = controller;
        this.visitPromise = this._visitStarter(controller.signal).finally(() => {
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

    async _visitStarter(signal) {
        const assertOperation = () => {
            this._assertLive();
            if (signal.aborted) throw new Error('Opening the playground was cancelled');
        };
        assertOperation();
        const spaces = this._module('core.spaces')?.api;
        const ui = this._module('core.ui')?.api;
        if (!spaces?.createLayer || !spaces?.switchLayer || !ui?.spawnEntityGraphFromData) {
            throw new Error('Spaces and world editing must be enabled to open the playground');
        }
        let state = this._state();
        const owner = this._module('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!owner) throw new Error('Open a profile before creating a playground');
        if (state.layerId !== null && !this._matchesLayer(spaces, state, owner)) {
            // Numeric slots are reused after deletion. Never switch to or seed
            // a new user project that happens to occupy the old slot.
            state = this._save({ layerId: null, layerIdentity: null, seed: null, contentInstalled: false });
        }
        if (state.layerId === null) {
            const context = spaces.getContext?.();
            const homeLayerId = context?.type === 'personal' ? layerId(spaces.getActiveLayer?.()) ?? 0 : 0;
            const created = await spaces.createLayer({ name: STARTER_WORLD_NAME });
            assertOperation();
            if (layerId(created) === null) throw new Error('The playground layer could not be created');
            const identity = layerIdentity(spaces.getLayerInfo?.(created)
                || spaces.listLayers?.().find(layer => layer.id === created));
            if (!identity || identity.owner !== owner) throw new Error('The playground identity could not be verified');
            state = this._save({ layerId: created, layerIdentity: identity, homeLayerId,
                seed: crypto.randomUUID(), contentInstalled: false });
        }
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
                await this._module('core.ui').api.spawnEntityGraphFromData(records, 'create starter playground', {
                    signal, isCurrent
                });
            }
            if (!isCurrent()) throw new Error('The active layer changed while building the playground');
            this._save({ contentInstalled: true, contentVersion: STARTER_WORLD_VERSION, skipped: false });
            this._frameStarter(state);
        }
        for (const root of this.roots) this._refresh(root);
        return state.layerId;
    }

    _frameStarter(state) {
        // Framing is a convenience. XR, Flatland, cinematic control, or user
        // edits may make it unavailable after the content already committed.
        const entities = this._module('core.entities')?.api;
        const ids = ['Sculpture', 'Lift / lower sculpture', 'Control panel backing']
            .map(name => `${state.seed}-${name}`).filter(id => entities?.get?.(id));
        if (!ids.length) return false;
        try { return this._module('core.ui')?.api?.frameEntities?.(ids) ?? false; }
        catch { return false; }
    }

    async enterStarter() {
        const revision = this.operationRevision;
        const id = await this.visitStarter();
        this._assertLive();
        if (revision !== this.operationRevision) throw new Error('Opening the playground was cancelled');
        this._frameStarter(this._state());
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
        return this._module('core.ui')?.api?.interactEntity?.(`${state.seed}-Sculpture`);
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

    _options() {
        const root = document.createElement('div');
        root.className = 'grid-first-run';
        root.setAttribute('aria-label', 'Getting Started with Grid');
        root.style.cssText = 'display:flex;flex-direction:column;gap:16px;padding:4px;color:#e2e8f0;line-height:1.5';
        const title = document.createElement('h2'); title.textContent = 'Make your first place'; title.style.margin = '0';
        const intro = document.createElement('p'); intro.style.margin = '0';
        intro.textContent = 'Start with one interaction. Build a playground of your own, then lift the sculpture using its world button.';
        const notice = document.createElement('p'); notice.style.cssText = 'margin:0;font-size:12px;color:#9eb5c9';
        notice.textContent = 'The playground uses a separate personal layer. Your existing spaces stay where they are. Reopen this window from Help → Playground.';
        const status = document.createElement('p'); status.style.cssText = 'margin:0;color:#83dfd4'; status.setAttribute('role', 'status');
        const row = document.createElement('div'); row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
        const button = (label, run, parent = row) => {
            const el = document.createElement('button'); el.type = 'button'; el.textContent = label;
            el.style.cssText = 'padding:9px 12px;min-height:36px;cursor:pointer';
            el.onclick = async () => {
                if (!this._live()) return;
                el.disabled = true;
                try { await run(); }
                catch (error) { if (this._live()) status.textContent = error?.message || 'The action could not complete'; }
                finally { if (this._live()) el.disabled = false; }
            };
            parent.appendChild(el); return el;
        };
        const enter = button('Enter playground', () => this.enterStarter());
        button('Try the sculpture', () => this.trySculpture());
        const tools = document.createElement('div'); tools.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px';
        const card = (heading, text, actions) => {
            const box = document.createElement('section'); box.style.cssText = 'padding:12px;border:1px solid #34465c;border-radius:8px';
            const h = document.createElement('strong'); h.textContent = heading;
            const p = document.createElement('p'); p.textContent = text; p.style.cssText = 'font-size:12px;margin:6px 0 10px';
            box.append(h, p);
            for (const [label, action] of actions) button(label, () => this._tool(action), box);
            tools.appendChild(box);
        };
        card('Explore & create', 'W A S D moves. Right-drag looks around. Select a shape and drag it, or right-click to create.', [['Objects', 'objects'], ['Draw', 'drawing'], ['Space Map', 'map']]);
        card('Your avatar', 'Choose an avatar or try an emote. VRM import and expression controls are in your Cyberdeck.', [['Avatar', 'avatar'], ['Emotes', 'emotes']]);
        card('Build together', 'New playgrounds start Private. For the active layer, choose Friends visibility or grant Viewer in Space Map → Access before inviting. Viewer can interact; grant Editor to arrange objects together.', [['Layer access', 'access'], ['Friends', 'friends'], ['Network', 'network']]);
        card('Go further', 'Bring files into your space, place useful windows, and add modules. The visual tour explains the controls.', [['Modules', 'modules'], ['Visual tour', 'tour']]);
        const footer = document.createElement('div'); footer.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
        button('Return home', () => this.returnHome(), footer);
        button('Skip for now', () => this.skip(), footer);
        root.append(title, intro, notice, row, status, tools, footer);
        root._firstRun = { status, enter };
        this.roots.add(root); this._refresh(root);
        return { title: 'Getting Started', content: root, width: 520, height: 650, minWidth: 300, minHeight: 300,
            resizable: true, placeable: false, onDispose: () => this.roots.delete(root) };
    }

    _refresh(root) {
        const state = this._state();
        root._firstRun.enter.textContent = state.contentInstalled ? 'Return to playground' : 'Enter playground';
        root._firstRun.status.textContent = state.contentInstalled
            ? 'Your playground is saved as a personal layer. Your edits are kept when you return.'
            : 'One click creates a small world using Grid’s real objects, panels, and components.';
    }

    destroy() {
        this.destroyed = true;
        this.operationRevision++;
        this.visitController?.abort();
        this.disposeKind?.(); this.disposeKind = null;
        this.roots.clear();
    }
}
