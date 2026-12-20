// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { createStableId } from '../components/ComponentRegistry.js';
import { componentRevision } from '../components/ComponentTransaction.js';
import { createCameraComponentDefinition } from '../components/builtins/CameraComponent.js';
import { BroadcastOutput } from './BroadcastOutput.js';
import { setGridIcon } from './icons/GridIcon.js';

export const BROADCAST_WINDOW_KIND = 'broadcast-controls';
const OUTPUT_PRESETS = [
    ['1280x720', 'HD · 1280 × 720'],
    ['1920x1080', 'Full HD · 1920 × 1080'],
    ['720x1280', 'Portrait · 720 × 1280'],
    ['1080x1080', 'Square · 1080 × 1080']
];

function pose(camera) {
    if (!camera?.isCamera) throw new Error('The navigation camera is unavailable.');
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    camera.updateMatrixWorld?.(true);
    camera.getWorldPosition(position);
    camera.getWorldQuaternion(quaternion);
    const rotation = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ');
    return { position, quaternion, rotation };
}

function xyz(value) { return { x: value.x || 0, y: value.y || 0, z: value.z || 0 }; }

/** Serializable ordinary world objects, so save/load, permissions and undo
 * use the same graph placement path as other authored content. */
export function createBroadcastCameraGraph(camera, name = 'Broadcast camera', makeId = createStableId) {
    const transform = pose(camera);
    return [{
        type: 'core:group',
        data: {
            id: makeId(), name: String(name).trim().slice(0, 80) || 'Broadcast camera',
            position: xyz(transform.position), rotation: xyz(transform.rotation),
            components: [{
                id: makeId(), type: 'camera', version: 1, enabled: true,
                properties: {
                    ...createCameraComponentDefinition().defaultProperties,
                    projection: camera.isOrthographicCamera ? 'orthographic' : 'perspective',
                    fieldOfView: camera.isPerspectiveCamera ? camera.getEffectiveFOV() : 50,
                    orthographicSize: camera.isOrthographicCamera
                        ? (camera.top - camera.bottom) / Math.max(0.001, camera.zoom) : 10,
                    near: camera.near, far: camera.far,
                    activationPolicy: 'manual', showGizmo: false
                }
            }]
        }
    }];
}

export function createBroadcastSwitchGraph(descriptor, navigationCamera, makeId = createStableId) {
    const objectId = descriptor?.metadata?.target?.id || descriptor?.metadata?.objectId;
    if (!descriptor?.id || !objectId) throw new Error('Select a saved camera before creating its button.');
    const transform = pose(navigationCamera);
    const offset = new THREE.Vector3(0, -0.35, -2).applyQuaternion(transform.quaternion);
    const position = transform.position.clone().add(offset);
    const label = String(descriptor.label || 'Camera').slice(0, 80);
    return [{
        type: 'core:cube',
        data: {
            id: makeId(), name: `Switch to ${label}`, showNameTag: true, color: '#22d3ee',
            position: xyz(position), rotation: xyz(transform.rotation),
            scale: { x: 0.5, y: 0.18, z: 0.3 },
            components: [{
                id: makeId(), type: 'trigger', version: 1, enabled: true,
                properties: {
                    event: 'interact', audience: 'owner', activation: 'single-click',
                    prompt: `Broadcast ${label}`,
                    actions: [{
                        type: 'invoke-component-action',
                        target: { kind: 'component', objectId, componentId: descriptor.id },
                        actionName: 'broadcast', args: {}
                    }]
                }
            }]
        }
    }];
}

export class BroadcastPanel {
    constructor(grid, windowManager, { Output = BroadcastOutput } = {}) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.views = new Set();
        this.listeners = [];
        this.destroyed = false;
        this.lifecycle = new AbortController();
        this.cameraRemovalPending = false;
        this.options = { width: 1280, height: 720, fps: 30, borderless: false, transparent: false };
        this.output = new Output(grid, { onStateChange: () => this.refresh() });
    }

    get scene() { return this.grid.modules.get('core.scene'); }
    get sceneApi() { return this.scene?.api; }
    get ui() { return this.grid.modules.get('core.ui')?.api; }

    init(ctx, previousState = null) {
        if (previousState?.options) {
            const { width, height, fps, borderless, transparent } = previousState.options;
            if (OUTPUT_PRESETS.some(([value]) => value === `${width}x${height}`)) {
                this.options.width = width; this.options.height = height;
            }
            this.options.fps = fps === 60 ? 60 : 30;
            this.options.transparent = transparent === true;
            this.options.borderless = borderless === true || this.options.transparent;
        }
        this.disposeKind = this.windowManager.registerKind(BROADCAST_WINDOW_KIND, () => this.build());
        ctx?.use?.(this.disposeKind);
        const refresh = () => this.refresh();
        for (const event of ['scene:broadcast-changed', 'camera:director-state', 'component:changed', 'space:loaded',
            'entity:spawned', 'entity:removed', 'module:loaded', 'module:unloaded', 'module:reloaded']) {
            this.grid.modules.on(event, refresh);
            this.listeners.push([event, refresh]);
        }
    }

    captureState() { return { options: { ...this.options } }; }
    refresh() { if (!this.destroyed) for (const view of this.views) view.refresh(); }

    async configure(options) {
        const next = { ...this.options, ...options };
        if (next.transparent) next.borderless = true;
        if (this.output.getState?.()?.open || this.sceneApi?.getBroadcastState?.().running) {
            await this.output.configure(next);
        }
        if (this.destroyed) return false;
        this.options = next;
        this.refresh();
        return true;
    }

    open() {
        const existing = [...this.windowManager.windows].find(win => win.kind === BROADCAST_WINDOW_KIND && !win.entityId);
        if (existing) { existing.restore?.(); existing.activate?.(); return existing; }
        return this.windowManager.create({ ...this.build(), kind: BROADCAST_WINDOW_KIND, privatePlacement: true });
    }

    async createCamera(name) {
        const graph = createBroadcastCameraGraph(this.scene?.renderCamera || this.scene?.navigationCamera || this.scene?.camera, name);
        const api = this.ui;
        if (!api?.spawnEntityGraphFromData) throw new Error('World editing is unavailable.');
        const spawned = await api.spawnEntityGraphFromData(graph, 'create broadcast camera', {
            signal: this.lifecycle.signal, isCurrent: () => !this.destroyed, exactScale: true
        });
        if (this.destroyed || !spawned?.length) return null;
        const cameraId = graph[0].data.components[0].id;
        this.sceneApi?.selectBroadcastCamera?.(cameraId);
        this.refresh();
        return { objectId: graph[0].data.id, cameraId };
    }

    async createSwitchButton() {
        const state = this.sceneApi?.getBroadcastState?.();
        const descriptor = this.sceneApi?.listBroadcastCameras?.().find(camera => camera.id === state?.cameraId);
        const graph = createBroadcastSwitchGraph(descriptor, this.scene?.renderCamera || this.scene?.navigationCamera || this.scene?.camera);
        if (!this.ui?.spawnEntityGraphFromData) throw new Error('World editing is unavailable.');
        return this.ui.spawnEntityGraphFromData(graph, 'create broadcast camera button', {
            signal: this.lifecycle.signal, isCurrent: () => !this.destroyed, exactScale: true
        });
    }

    _cameraTarget(cameraId) {
        if (this.destroyed || typeof cameraId !== 'string' || !cameraId) return null;
        const descriptor = this.sceneApi?.listBroadcastCameras?.().find(entry => entry.id === cameraId);
        const target = descriptor?.metadata?.target
            || (descriptor?.metadata?.objectId ? { kind: 'object', id: descriptor.metadata.objectId } : null);
        if (target?.kind !== 'object' || typeof target.id !== 'string') return null;
        const source = this.scene?.cameraDirector?.getCamera?.(cameraId);
        if (source && (source === this.scene?.navigationCamera || source === this.scene?.camera)) return null;
        const components = this.grid.modules.get('core.components')?.api;
        if (!components?.getComponents?.(target)?.some(entry => entry.id === cameraId && entry.type === 'camera')) return null;
        return { kind: 'object', id: target.id };
    }

    async removeCamera(cameraId) {
        if (this.destroyed || this.lifecycle.signal.aborted || this.cameraRemovalPending) return false;
        const before = this._cameraRemovalSnapshot(cameraId);
        if (!before.ui.confirm) return false;
        const label = String(before.object.data?.name || before.object.data?.title || 'Camera').slice(0, 120);
        this.cameraRemovalPending = true;
        try {
            const confirmed = await before.ui.confirm({
                title: 'Delete camera?', confirmLabel: 'Delete camera', signal: this.lifecycle.signal,
                message: [
                    `Delete camera “${label}”?`,
                    before.standalone
                        ? 'This removes the saved camera and its otherwise empty camera object from the space.'
                        : 'This removes only the Camera component. The object and its other content stay in the space.',
                    'An output using this camera will go blank until you choose another camera. The navigation view will not be shown.',
                    'You can undo this deletion.'
                ].join('\n\n')
            });
            if (confirmed !== true || this.destroyed || this.lifecycle.signal.aborted || this.ui !== before.ui) return false;
            // Do not hold world history while a person considers the dialog.
            // Revalidate inside the mutation boundary before making any edit.
            return await this.ui.runWorldMutation(() => this._removeCamera(cameraId, before));
        } finally {
            this.cameraRemovalPending = false;
        }
    }

    _cameraRemovalSnapshot(cameraId) {
        const target = this._cameraTarget(cameraId);
        if (!target) throw new Error('Only saved camera components can be deleted. The navigation camera is protected.');
        const ui = this.ui;
        const entities = this.grid.modules.get('core.entities')?.api;
        const components = this.grid.modules.get('core.components')?.api;
        const object = entities?.get?.(target.id);
        const all = entities?.getAll?.();
        const world = ui?.inspectActiveWorld?.({ entityId: target.id, limit: 1 });
        const summary = world?.entities?.find(entry => entry.id === target.id);
        const before = components?.getComponentsWithRevision?.(target);
        if (!object || !Array.isArray(all) || !summary || !before?.revision || !ui?.runWorldMutation) {
            throw new Error('Undoable camera editing is unavailable for this active object.');
        }
        const children = all.filter(entity => entity.data?.components?.some(component =>
            component.type === 'parent-attachment' && component.properties?.parentObjectId === target.id))
            .map(entity => entity.id).sort();
        // A standalone camera group has no other content to preserve. Cameras
        // attached to models/groups with children lose only their component.
        const standalone = object?.type === 'core:group' && object.data?.components?.length === 1
            && children.length === 0;
        if (summary[standalone ? 'canDelete' : 'canModify'] !== true) {
            throw new Error('This camera could not be deleted. Check your edit permissions.');
        }
        if (standalone ? !ui.removeEntity : !components.removeComponent || !components.restoreComponentsSnapshot || !ui.registerUndo) {
            throw new Error('Undoable camera editing is unavailable.');
        }
        // Runtime reload can reuse a definition/API object while replacing its
        // managers or bound methods. Retain those identities as well as IDs.
        const boundaries = ['core.ui', 'core.scene', 'core.components', 'core.entities', 'core.spaces', 'core.users', 'core.permissions']
            .flatMap(id => {
                const module = this.grid.modules.get(id);
                return [module, module?.api, module?.manager, module?.registry, module?.runtime,
                    module?.entities, module?.worldInteractions, module?.cameraDirector,
                    ...Object.values(module?.api || {}).filter(value => typeof value === 'function')];
            });
        // Whole-object deletion covers its authored state. Removing only the
        // Camera component must leave a tracked/moving host free to move.
        const objectState = standalone
            ? { type: object.type, data: object.data,
                fullRevision: components.getComponentRevision?.(target, { includeObjectState: true }) }
            : { type: object.type, name: object.data?.name, title: object.data?.title,
                owner: object.data?.owner, mutationAccess: object.data?.mutationAccess };
        return { target, object, ui, components, before, standalone, boundaries,
            revision: componentRevision(before.components, objectState),
            scope: JSON.stringify(children), world: JSON.stringify([world.activeLayer, world.context]),
            user: this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null };
    }

    _removeCamera(cameraId, approved) {
        if (!approved || this.destroyed || this.lifecycle.signal.aborted) return false;
        const current = this._cameraRemovalSnapshot(cameraId);
        if (current.object !== approved.object || current.target.id !== approved.target.id
            || current.revision !== approved.revision || current.before.revision !== approved.before.revision
            || current.standalone !== approved.standalone || current.scope !== approved.scope
            || current.world !== approved.world || current.user !== approved.user
            || current.boundaries.length !== approved.boundaries.length
            || current.boundaries.some((value, index) => value !== approved.boundaries[index])) {
            throw new Error('The camera or its deletion scope changed. Review the deletion again.');
        }
        const { target, standalone, ui, components: api, before } = current;
        if (standalone) {
            if (!ui.removeEntity(target.id, 'delete camera')) {
                throw new Error('This camera could not be deleted. Check your edit permissions.');
            }
        } else {
            if (!api.removeComponent(target, cameraId, { expectedRevision: before.revision })) {
                throw new Error('This camera could not be deleted. Check your edit permissions.');
            }
            const after = api.getComponentsWithRevision(target);
            const grid = this.grid;
            let undoRevision = after.revision, redoRevision = null;
            const restore = async (snapshot, expectedRevision) => {
                const live = grid.modules.get('core.components')?.api;
                if (!live?.restoreComponentsSnapshot) throw new Error('Camera editing is unavailable.');
                const result = await live.restoreComponentsSnapshot(target, snapshot, { expectedRevision });
                if (result === false || result === null) throw new Error('Camera history could not be restored.');
                return grid.modules.get('core.components')?.api?.getComponentRevision?.(target) || null;
            };
            ui.registerUndo({
                label: 'delete camera',
                undo: async () => { redoRevision = await restore(before.components, undoRevision); },
                redo: async () => { undoRevision = await restore(after.components, redoRevision); }
            });
        }
        // Retain a deleted active ID: output blanks until another camera is
        // explicitly selected, and undo can restore the exact same shot.
        this.refresh();
        return true;
    }

    build() {
        const root = document.createElement('div');
        root.style.cssText = 'display:flex;flex-direction:column;gap:12px;padding:4px;color:var(--text-primary,#e2e8f0)';
        const intro = document.createElement('p'); intro.style.margin = '0';
        intro.textContent = 'Create a camera feed for recording, streaming, or screen sharing. Your editor view stays independent.';
        const status = document.createElement('p'); status.setAttribute('role', 'status'); status.style.margin = '0';
        const error = document.createElement('p'); error.setAttribute('role', 'alert'); error.hidden = true;
        error.style.cssText = 'margin:0;color:#fecaca;overflow-wrap:anywhere';
        root.append(intro, status);
        let disposed = false, busy = false, listKey = '';
        let cameraRows = [];
        const action = async run => {
            if (disposed || this.destroyed || busy) return;
            busy = true; error.hidden = true; view.refresh();
            try { await run(); }
            catch (reason) { if (!disposed) { error.textContent = reason?.message || 'The broadcast action failed.'; error.hidden = false; } }
            finally { busy = false; if (!disposed) view.refresh(); }
        };
        const button = (label, run) => {
            const element = document.createElement('button'); element.type = 'button'; element.textContent = label;
            element.style.cssText = 'padding:9px 12px;border:1px solid #555568;border-radius:6px;background:#292937;color:#eee;cursor:pointer';
            element.addEventListener('click', () => { void action(run); });
            return element;
        };
        const section = title => {
            const heading = document.createElement('h3');
            heading.textContent = title;
            heading.style.cssText = 'margin:8px 0 0;font-size:14px;font-weight:600';
            root.append(heading);
        };
        const field = (label, input) => {
            const row = document.createElement('label'); row.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap';
            const caption = document.createElement('span'); caption.textContent = label;
            input.setAttribute('aria-label', label);
            if (input.type !== 'checkbox') input.style.cssText = 'flex:1;min-width:0;color:#eee;background:#292937;border:1px solid #555568;border-radius:4px;padding:6px;font:inherit';
            row.append(caption, input); root.append(row); return input;
        };
        section('Camera');
        const cameraField = document.createElement('div');
        cameraField.style.cssText = 'display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap';
        const cameraCaption = document.createElement('span'); cameraCaption.textContent = 'Output camera';
        const picker = document.createElement('div');
        picker.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:4px';
        cameraField.append(cameraCaption, picker); root.append(cameraField);
        const camera = document.createElement('button'); camera.type = 'button';
        camera.setAttribute('aria-label', 'Output camera'); camera.setAttribute('aria-haspopup', 'menu');
        camera.setAttribute('aria-expanded', 'false');
        camera.style.cssText = 'padding:8px;color:#eee;background:#292937;border:1px solid #555568;border-radius:4px;text-align:left;font:inherit;cursor:pointer';
        const cameraMenu = document.createElement('div'); cameraMenu.hidden = true;
        cameraMenu.setAttribute('role', 'menu'); cameraMenu.setAttribute('aria-label', 'Available broadcast cameras');
        cameraMenu.style.cssText = 'max-height:240px;overflow:auto;padding:4px;border:1px solid #454552;border-radius:8px;background:#181820';
        picker.append(camera, cameraMenu);
        const showCameraMenu = open => {
            cameraMenu.hidden = !open; camera.setAttribute('aria-expanded', String(open));
        };
        camera.addEventListener('click', () => showCameraMenu(cameraMenu.hidden));
        camera.addEventListener('keydown', event => {
            if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
            event.preventDefault(); showCameraMenu(true);
            const items = [...cameraMenu.querySelectorAll('button')].filter(item => !item.disabled);
            items[event.key === 'ArrowDown' ? 0 : items.length - 1]?.focus();
        });
        cameraMenu.addEventListener('keydown', event => {
            if (event.key === 'Escape') { event.preventDefault(); showCameraMenu(false); camera.focus(); return; }
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const items = [...cameraMenu.querySelectorAll('button')].filter(item => !item.disabled);
            const index = items.indexOf(document.activeElement);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
                : (index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
            items[next]?.focus();
        });
        picker.addEventListener('focusout', event => {
            if (event.relatedTarget && picker.contains(event.relatedTarget)) return;
            queueMicrotask(() => { if (!disposed && !picker.contains(document.activeElement)) showCameraMenu(false); });
        });
        const cameraActions = document.createElement('div'); cameraActions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
        const properties = button('Camera properties…', () => {
            const descriptor = this.sceneApi?.listBroadcastCameras?.().find(entry => entry.id === this.sceneApi?.getBroadcastState?.().cameraId);
            const objectId = descriptor?.metadata?.target?.id || descriptor?.metadata?.objectId;
            if (!objectId || !this.ui?.showEntityProperties?.(objectId)) throw new Error('This camera is no longer available.');
        });
        const switchButton = button('Place camera switch button', () => this.createSwitchButton());
        cameraActions.append(properties, switchButton); root.append(cameraActions);
        const name = field('New camera name', document.createElement('input'));
        name.type = 'text'; name.maxLength = 80; name.placeholder = 'Wide shot';
        const create = button('Save camera from my current view', () => this.createCamera(name.value));
        root.append(create);
        section('Output');
        const resolution = field('Output resolution', document.createElement('select'));
        for (const [value, label] of OUTPUT_PRESETS) {
            const option = document.createElement('option'); option.value = value; option.textContent = label; resolution.append(option);
        }
        resolution.value = `${this.options.width}x${this.options.height}`;
        const fps = field('Frames per second', document.createElement('select'));
        for (const value of [30, 60]) { const option = document.createElement('option'); option.value = String(value); option.textContent = String(value); fps.append(option); }
        fps.value = String(this.options.fps);
        const borderless = document.createElement('input'); borderless.type = 'checkbox'; borderless.checked = this.options.borderless;
        field('Borderless output window', borderless);
        const borderlessHint = document.createElement('p'); borderlessHint.style.cssText = 'margin:0;color:#aab4c4;font-size:12px';
        borderlessHint.textContent = 'Close the output before changing its window border.'; root.append(borderlessHint);
        const transparent = document.createElement('input'); transparent.type = 'checkbox';
        transparent.checked = this.options.transparent;
        field('Transparent background (alpha)', transparent);
        const alphaHint = document.createElement('p'); alphaHint.style.cssText = 'margin:0;color:#aab4c4;font-size:12px';
        alphaHint.textContent = 'Removes the sky/background; visible world objects stay in the shot. Alpha uses a fixed-size borderless window. Close output to change this.';
        root.append(alphaHint);
        const configure = async () => {
            const [width, height] = resolution.value.split('x').map(Number);
            await this.configure({ width, height, fps: Number(fps.value), borderless: borderless.checked, transparent: transparent.checked });
        };
        for (const input of [resolution, fps, borderless, transparent]) input.addEventListener('change', () => { void action(configure); });
        section('Camera switching');
        const consent = document.createElement('input'); consent.type = 'checkbox';
        field('Allow in-space camera switches', consent);
        consent.addEventListener('change', () => {
            this.sceneApi?.setBroadcastActionConsent?.(consent.checked); this.refresh();
        });
        const consentHint = document.createElement('p'); consentHint.style.cssText = 'margin:0;color:#aab4c4;font-size:12px';
        consentHint.textContent = 'Camera buttons act only on your running output while this is enabled. Closing output turns it off.';
        root.append(consentHint);
        const outputActions = document.createElement('div'); outputActions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
        const start = button('Open broadcast output', () => this.output.open(this.sceneApi, this.options));
        const stop = button('Close output', () => this.output.close());
        outputActions.append(start, stop); root.append(outputActions);
        const help = document.createElement('p'); help.style.cssText = 'margin:0;color:#aab4c4;font-size:12px';
        help.textContent = 'In your capture or meeting app, choose window capture and select Grid Zero Broadcast. Use display capture to include the surrounding desktop. Audio is configured separately in your capture app.';
        const guide = button('Broadcast help', () => this.ui?.openHelpPage?.('broadcast'));
        root.append(guide);
        root.append(help, error);
        const view = {
            refresh: () => {
                if (disposed) return;
                const api = this.sceneApi;
                const state = api?.getBroadcastState?.() || {};
                const outputOpen = this.output.getState?.()?.open === true;
                const cameras = api?.listBroadcastCameras?.() || [];
                const nextKey = JSON.stringify(cameras.map(entry => [entry.id, entry.label, entry.enabled, entry.metadata?.target, entry.metadata?.objectId]));
                if (nextKey !== listKey) {
                    listKey = nextKey; cameraMenu.replaceChildren(); cameraRows = [];
                    for (const entry of [{ id: null, label: 'Follow navigation camera' }, ...cameras]) {
                        const row = document.createElement('div'); row.style.cssText = 'display:flex;align-items:center;gap:4px';
                        const choice = document.createElement('button'); choice.type = 'button'; choice.textContent = entry.label || entry.id;
                        choice.setAttribute('role', 'menuitemradio'); choice.setAttribute('data-camera-id', entry.id || '');
                        choice.style.cssText = 'flex:1;min-width:0;padding:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;color:#eee;background:#292937;border:0;border-radius:4px;cursor:pointer';
                        choice.addEventListener('click', () => {
                            showCameraMenu(false); camera.focus();
                            void action(() => this.sceneApi?.selectBroadcastCamera?.(entry.id));
                        });
                        row.append(choice);
                        let remove = null;
                        if (entry.id !== null) {
                            remove = button('', async () => { await this.removeCamera(entry.id); if (!disposed) camera.focus(); });
                            remove.setAttribute('role', 'menuitem');
                            const label = `Delete camera ${entry.label || entry.id}`;
                            remove.setAttribute('aria-label', label); remove.title = `${label} (undo available)`;
                            remove.style.cssText = 'flex:none;width:32px;height:32px;padding:6px;color:#f87171;background:#292937;border:0;border-radius:4px;cursor:pointer';
                            setGridIcon(remove, 'close', { size: 16 });
                            row.append(remove);
                        }
                        cameraMenu.append(row); cameraRows.push({ entry, choice, remove });
                    }
                }
                const current = cameras.find(entry => entry.id === state.cameraId);
                camera.textContent = `${state.cameraId ? current?.label || 'Selected camera unavailable' : 'Follow navigation camera'} ▾`;
                for (const { entry, choice, remove } of cameraRows) {
                    choice.disabled = busy || entry.enabled === false;
                    choice.setAttribute('aria-checked', String(entry.id === (state.cameraId || null)));
                    if (remove) remove.disabled = busy || !this._cameraTarget(entry.id);
                }
                camera.disabled = busy || !api?.selectBroadcastCamera;
                create.disabled = busy || !this.scene?.camera;
                const selected = cameras.some(entry => entry.id === state.cameraId);
                properties.disabled = switchButton.disabled = busy || !selected;
                start.disabled = busy || !globalThis.gridDesktop?.broadcastOutput || !api?.startBroadcastOutput;
                stop.disabled = busy || (!outputOpen && state.running !== true);
                consent.disabled = busy || state.running !== true;
                consent.checked = state.allowAuthoredSwitches === true;
                for (const input of [resolution, fps, borderless]) input.disabled = busy;
                borderless.disabled = busy || outputOpen || this.options.transparent;
                transparent.disabled = busy || outputOpen;
                if (!busy) {
                    resolution.value = `${this.options.width}x${this.options.height}`;
                    fps.value = String(this.options.fps);
                    borderless.checked = this.options.borderless;
                    transparent.checked = this.options.transparent;
                }
                status.textContent = state.error || (state.running
                    ? (state.cameraAvailable === false ? 'Output open · selected camera unavailable' : `Output running · ${state.width} × ${state.height} · ${state.fps} fps`)
                    : (globalThis.gridDesktop?.broadcastOutput ? `${cameras.length} saved cameras · output closed` : 'Broadcast output requires the updated Grid Zero desktop app.'));
                start.textContent = outputOpen ? 'Show broadcast output' : 'Open broadcast output';
            },
            dispose: () => { if (disposed) return; disposed = true; this.views.delete(view); }
        };
        this.views.add(view); view.refresh();
        return { title: 'Broadcast', content: root, width: 460, height: 720, resizable: true, onDispose: view.dispose };
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true; this.lifecycle.abort();
        this.output.destroy();
        for (const [event, listener] of this.listeners) this.grid.modules.off?.(event, listener);
        this.listeners.length = 0;
        for (const view of [...this.views]) view.dispose();
        this.disposeKind?.(); this.disposeKind = null;
    }
}
