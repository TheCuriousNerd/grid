// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { workerBootstrap } from './sandbox/WorkerRuntime.js';
import { createDataCapabilities, normalizeNetworkOrigins } from './sandbox/DataCapabilities.js';
import { createWorldCapability } from './sandbox/WorldCapability.js';
import { createWidgetCapability } from './sandbox/WidgetCapability.js';
import { createUICapability } from './sandbox/UICapability.js';
import { createFileCapability } from './sandbox/FileCapability.js';
import { createMediaCapability } from './sandbox/MediaCapability.js';
import { SANDBOX_PERMISSIONS, authorizeSandbox, readSandboxGrant } from './sandbox/Permissions.js';
// The frame runs ONLY trusted bootstrap. Untrusted source first executes in an
// opaque-origin Worker: no Window/navigation, parent DOM, host storage or preload.
export const SANDBOX_MODE = 'sandbox-v1';
const definitions = new WeakSet();
const statuses = new WeakMap();
const runtimeControls = new WeakMap();
export function executionStatus(def) { return statuses.get(def) || null; }
const MAX_SOURCE = 1024 * 1024;
export function executionMode(def) { return definitions.has(def) ? SANDBOX_MODE : 'unrestricted'; }

// Metadata must be data available BEFORE evaluating any JavaScript. Legacy
// export manifests remain unrestricted; neither scanner findings nor a runtime
// export can change the execution boundary after top-level code has run.
export function selectRuntime(code, selection) {
    const first = code.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0];
    let declaration;
    if (first.startsWith('// grid-runtime:')) {
        declaration = JSON.parse(first.slice('// grid-runtime:'.length));
        if (declaration?.mode !== SANDBOX_MODE) throw new Error('Unsupported module runtime declaration');
    }
    if (selection !== undefined && !['unrestricted', SANDBOX_MODE].includes(selection)) {
        throw new Error('Unsupported module runtime selection');
    }
    if (!declaration && selection !== SANDBOX_MODE) return null;
    if (!declaration) throw new Error('sandbox-v1 requires a first-line grid-runtime JSON declaration');
    if (typeof declaration.id !== 'string' || !/^ext\.[a-zA-Z0-9._-]{1,100}$/.test(declaration.id)) {
        throw new Error('Sandbox declaration requires an external id');
    }
    if (!Array.isArray(declaration.permissions) || declaration.permissions.length > SANDBOX_PERMISSIONS.length ||
        new Set(declaration.permissions).size !== declaration.permissions.length ||
        declaration.permissions.some(p => !SANDBOX_PERMISSIONS.includes(p))) throw new Error('Unsupported sandbox permission');
    if (new TextEncoder().encode(code).length > MAX_SOURCE) throw new Error('Sandbox source exceeds 1 MiB');
    if (Object.keys(declaration).some(key => !['mode','id','permissions','networkOrigins'].includes(key))) throw new Error('Unsupported sandbox declaration field');
    if (declaration.networkOrigins?.length && !declaration.permissions.includes('network')) throw new Error('Network destinations require network permission');
    return { id: declaration.id, name: declaration.id, runtime: SANDBOX_MODE,
        permissions: [...declaration.permissions], networkOrigins: normalizeNetworkOrigins(declaration.networkOrigins || []) };
}

function frameBootstrap() {
    let worker;
    addEventListener('message', function start(event) {
        if (event.source !== parent || !event.ports[0]) return;
        removeEventListener('message', start);
        try {
            const url = URL.createObjectURL(new Blob([event.data.bootstrap], { type: 'text/javascript' }));
            worker = new Worker(url);
            worker.onerror = () => parent.postMessage({ sandboxError: 'Sandbox Worker bootstrap failed' }, '*');
            URL.revokeObjectURL(url);
            worker.postMessage({ code: event.data.code, previousState: event.data.previousState, permissions: event.data.permissions }, [event.ports[0]]);
        } catch (error) {
            event.ports[0].postMessage({ failed: String(error.message).slice(0, 500) });
        }
    });
}

export function sandboxDocument(nonce) {
    const policy = `default-src 'none'; script-src 'nonce-${nonce}' blob: data:; worker-src blob:; connect-src 'none'; child-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
    return `<meta http-equiv="Content-Security-Policy" content="${policy}"><script nonce="${nonce}">(${frameBootstrap.toString()})()<\/script>`;
}

export class SandboxBroker {
    constructor({ permissions, isCurrent, openPanel, operations = {} }) {
        this.permissions = new Set(permissions);
        this.operations = operations;
        this.isCurrent = isCurrent;
        this.openPanel = openPanel;
        this.handles = new Map();
        this.revoked = false;
        this.count = 0;
        this.second = 0;
        this.lastRequest = 0;
        this.inFlight = 0;
    }
    revoke() {
        this.revoked = true;
        for (const panel of this.handles.values()) {
            try { panel.close(); } catch { /* Host UI may already be torn down. */ }
        }
        this.handles.clear();
    }
    dispatch(message) {
        if (this.revoked || !this.isCurrent()) { this.revoke(); throw new Error('Sandbox generation revoked'); }
        const second = Math.floor(Date.now() / 1000);
        if (second !== this.second) { this.second = second; this.count = 0; }
        if (++this.count > 60) throw new Error('Sandbox request rate exceeded');
        if (!message || typeof message !== 'object' || Array.isArray(message) ||
            Object.keys(message).sort().join() !== 'args,op,request' ||
            !Number.isSafeInteger(message.request) || message.request < 1 ||
            JSON.stringify(message).length > 20000) throw new Error('Invalid sandbox request');
        if (message.request <= this.lastRequest) throw new Error('Stale sandbox request');
        this.lastRequest = message.request;
        const { op, args } = message;
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid sandbox arguments');
        const operation = Object.hasOwn(this.operations, op) ? this.operations[op] : null;
        if (operation) {
            if (!this.permissions.has(operation.permission)) throw new Error(`${operation.permission} permission required`);
            if (this.inFlight >= 32) throw new Error('Sandbox host request concurrency quota exceeded');
            this.inFlight++;
            let result;
            try { result = operation.run(args); } catch (error) { this.inFlight--; throw error; }
            return Promise.resolve(result).then(value => {
                if (this.revoked || !this.isCurrent()) throw new Error('Sandbox generation revoked');
                return value;
            }).finally(() => { this.inFlight--; });
        }
        if (!this.permissions.has('ui.text')) throw new Error('ui.text permission required');
        const keys = Object.keys(args).sort().join();
        const text = value => typeof value === 'string' && value.length <= 8192;
        if (op === 'ui.open') {
            if (keys !== 'text,title' || !text(args.text) || typeof args.title !== 'string' || args.title.length > 80) throw new Error('Invalid panel content');
            if (this.handles.size >= 2) throw new Error('Sandbox panel quota exceeded');
            const handle = crypto.randomUUID();
            this.handles.set(handle, this.openPanel(args.title, args.text, () => this.handles.delete(handle)));
            return handle;
        }
        if (!['ui.update', 'ui.close'].includes(op)) throw new Error('Unknown sandbox operation');
        if (keys !== (op === 'ui.update' ? 'handle,text' : 'handle') || typeof args.handle !== 'string') throw new Error('Invalid panel handle');
        const panel = this.handles.get(args.handle);
        if (!panel) throw new Error('Unknown or stale panel handle');
        if (op === 'ui.update') {
            if (!text(args.text)) throw new Error('Invalid panel text');
            panel.update(args.text);
        } else { panel.close(); this.handles.delete(args.handle); }
        return null;
    }
}


const details = new WeakMap();
export function sandboxDetails(def) { return details.get(def) || null; }
function cloneState(value) {
    if (value === undefined) return null;
    const json = JSON.stringify(value);
    if (typeof json !== 'string' || json.length > 8192) throw new Error('Sandbox lifecycle state exceeds 8192 characters');
    return JSON.parse(json);
}
export function sandboxDefinition(code, manifest) {
    let control;
    let stop;
    let savedState = null;
    let updatePending = false;
    let updateDelta = 0;
    let activePermissions = [];
    const def = {
        async onLoad(grid, ctx) {
            statuses.set(def, 'starting');
            const processBridge = globalThis.gridDesktop?.sandboxProcess || null;
            if (!globalThis.document || (!processBridge && (!globalThis.Worker || !globalThis.MessageChannel))) {
                throw new Error('sandbox-v1 unavailable in this runtime');
            }
            if (globalThis.gridDesktop && !processBridge) throw new Error('Electron sandbox process boundary unavailable');
            const manager = ctx.manager;
            manager.emit('module:sandbox-status', { id: ctx.moduleId, status: 'starting' });
            const profileKey = () => {
                const session = grid.profileManager?.getSession?.();
                return JSON.stringify([session?.profileId, session?.unlockedAt]);
            };
            const profile = profileKey();
            let disposed = false;
            let closing = false;
            let grantKey = null;
            let grantRevision = null;
            const isCurrent = () => {
                if (disposed || closing || ctx.signal.aborted || manager.contexts.get(ctx.moduleId) !== ctx || profileKey() !== profile) return false;
                if (!grantKey) return true;
                const current = readSandboxGrant(manager, ctx.moduleId);
                return current?.key === grantKey && current?.revision === grantRevision &&
                    JSON.stringify(current?.grantedPermissions) === JSON.stringify(activePermissions);
            };
            const grant = await authorizeSandbox({ manager, ctx, code, manifest, isCurrent });
            activePermissions = [...grant.permissions];
            if (grant.key) {
                grantRevision = grant.revision;
                grantKey = grant.key;
            }
            if (!isCurrent()) throw new Error('Sandbox generation revoked during permission review');
            // Electron owns a separate sandboxed renderer for each opted-in module.
            // Web builds keep the opaque iframe Worker and report its weaker limit.
            const frame = processBridge ? null : document.createElement('iframe');
            if (frame) {
                frame.hidden = true;
                frame.setAttribute('sandbox', 'allow-scripts');
                frame.setAttribute('aria-hidden', 'true');
            }
            const channel = frame ? new MessageChannel() : null;
            let processSessionId = null;
            let removeProcessListener = null;
            const info = { permissions: [...manifest.permissions], grantedPermissions: [...activePermissions], networkOrigins: manifest.networkOrigins || [], reason: null,
                limits: { pending: 32, requestsPerSecond: 60, childWorkers: 0, heartbeatTimeoutMs: 2000, updateHz: 10,
                    boundary: processBridge ? 'dedicated-electron-renderer' : 'opaque-frame-worker', hardMemoryLimit: false } };
            details.set(def, info);
            let lastHeartbeat = performance.now();
            let booted = false;
            let nextControl = 0;
            const controls = new Map();
            let eventCount = 0;
            let eventSecond = 0;
            const emit = (event, value) => {
                if (!isCurrent()) return;
                const second = Math.floor(Date.now()/1000);
                if (second !== eventSecond) { eventSecond = second; eventCount = 0; }
                if (++eventCount > 60) return;
                transmit({ event, value });
            };
            let panels = 0;
            const panelBudget = { acquire() { if (panels >= 2) throw new Error('Sandbox panel quota exceeded'); panels++; }, release() { panels = Math.max(0, panels-1); } };
            const host = { panelBudget, grid, ctx, moduleId: ctx.moduleId, isCurrent, emit, networkOrigins: activePermissions.includes('network') ? manifest.networkOrigins || [] : [],
                requestNetwork: async (request, { networkOrigins, signal }) => {
                    const bridge = globalThis.gridDesktop?.sandboxNetwork;
                    if (!bridge?.request) throw new Error('Sandbox network transport unavailable in this host');
                    const requestId = crypto.randomUUID();
                    const cancel = () => { bridge.cancel(requestId).catch(() => {}); };
                    signal.addEventListener('abort', cancel, { once: true });
                    try { return await bridge.request(requestId, request, networkOrigins); }
                    finally { signal.removeEventListener('abort', cancel); }
                },
            };
            const capabilities = [createDataCapabilities(host), createWorldCapability(host), createUICapability(host), createWidgetCapability(host)];
            if (activePermissions.includes('files.read')) capabilities.push(createFileCapability(host));
            if (activePermissions.includes('media.playback')) capabilities.push(createMediaCapability(host));
            // Keep denied operations recognizable to the broker so it reports
            // the precise missing scope without constructing a privileged adapter.
            const gated = Object.fromEntries([
                ['files.pick', 'files.read'], ['files.readText', 'files.read'], ['files.release', 'files.read'],
                ['media.select', 'media.playback'], ['media.status', 'media.playback'],
                ['media.toggle', 'media.playback'], ['media.seek', 'media.playback']
            ].map(([name, permission]) => [name, { permission, run: () => { throw new Error('Sandbox capability unavailable'); } }]));
            const operations = Object.assign(gated, ...capabilities.map(c => c.operations));
            const broker = new SandboxBroker({ permissions: activePermissions, isCurrent, operations,
                openPanel: (title, text, onClose) => {
                    panelBudget.acquire();
                    let released = false;
                    const release = () => { if (!released) { released = true; panelBudget.release(); onClose(); } };
                    try {
                    const node = document.createElement('pre');
                    node.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;padding:16px';
                    node.textContent = text;
                    const ui = manager.get('core.ui')?.api;
                    if (!ui?.createWindow) throw new Error('Host UI unavailable');
                    const handle = ui.createWindow({ title: `${ctx.moduleId} · sandbox-v1 · ${title}`, content: node, width: 360, height: 220, placeable: false, onDispose: release });
                    return { update: value => { node.textContent = value; }, close: () => { try { handle.close(); } finally { release(); } } };
                    } catch (error) { release(); throw error; }
                },
            });
            let rejectBoot;
            let bootTimer;
            let watchdog;
            const transmit = message => {
                if (processBridge) {
                    if (!processSessionId) throw new Error('Sandbox process is not ready');
                    Promise.resolve(processBridge.send(processSessionId, message))
                        .catch(error => dispose(`Sandbox process message failed: ${String(error?.message || error).slice(0, 200)}`));
                } else channel.port1.postMessage(message);
            };
            const dispose = (reason = 'Sandbox stopped') => {
                if (disposed) return;
                disposed = true;
                info.reason = reason;
                activePermissions = [];
                statuses.set(def, 'stopped');
                manager.emit('module:sandbox-status', { id: ctx.moduleId, status: 'stopped', reason });
                broker.revoke();
                for (const capability of capabilities) {
                    try { capability.dispose(); } catch (error) { console.warn('[Sandbox] Capability teardown failed', error?.message); }
                }
                if (runtimeControls.get(def) === control) runtimeControls.delete(def);
                if (bootTimer) ctx.clearTimer(bootTimer);
                if (watchdog) ctx.clearTimer(watchdog);
                for (const p of controls.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); }
                controls.clear();
                removeProcessListener?.();
                if (processSessionId) Promise.resolve(processBridge.stop(processSessionId)).catch(() => {});
                if (channel) { channel.port1.close(); channel.port2.close(); }
                frame?.remove();
                rejectBoot?.(new Error(reason));
            };
            ctx.use(() => dispose('Sandbox context disposed'));
            control = (name, value = null, timeout = 1000) => {
                if (disposed || (!['unload','disable'].includes(name) && !isCurrent())) return Promise.reject(new Error('Sandbox generation revoked'));
                if (controls.size >= 4) return Promise.reject(new Error('Sandbox lifecycle queue full'));
                const id = ++nextControl;
                return new Promise((resolve, reject) => {
                    const timer = setTimeout(() => { controls.delete(id); reject(new Error(`Sandbox ${name} deadline exceeded`)); }, timeout);
                    controls.set(id, { resolve, reject, timer });
                    try { transmit({ control: name, id, value }); }
                    catch (error) { controls.delete(id); clearTimeout(timer); reject(error); }
                });
            };
            runtimeControls.set(def, control);
            stop = async (hook, value) => {
                if (disposed) return savedState;
                closing = true;
                broker.revoke();
                try { savedState = cloneState(await control(hook, value, 500)); }
                catch { savedState = null; }
                finally { dispose(`Sandbox ${hook}`); }
                return savedState;
            };
            this.stop = (reason = 'Sandbox permission revoked') => dispose(reason);
            ctx.on('module:before-unload', ({ id }) => {
                if (['core.ui', 'core.storage', 'core.users', 'core.crypto', 'core.files', 'core.inventory', 'core.entities'].includes(id)) dispose(`Sandbox host dependency ${id} unloading`);
            });
            watchdog = ctx.setInterval(() => {
                if (closing) return;
                if (!isCurrent()) dispose('Sandbox profile, grant or lifecycle revoked');
                else if (booted && performance.now() - lastHeartbeat > 2000) dispose('Sandbox Worker heartbeat deadline exceeded');
            }, 100);
            if (frame) ctx.addDOMListener(window, 'message', event => {
                if (event.source === frame.contentWindow && event.data?.sandboxError) dispose('Sandbox Worker bootstrap failed');
            });
            let handleMessage;
            const boot = new Promise((resolve, reject) => {
                rejectBoot = reject;
                bootTimer = ctx.setTimeout(() => dispose('Sandbox bootstrap timed out'), processBridge ? 10000 : 5000);
                handleMessage = async data => {
                    if (disposed) return;
                    if (data?.heartbeat === true && Object.keys(data).length === 1) { lastHeartbeat = performance.now(); return; }
                    if (data?.ready === true && Object.keys(data).length === 1) {
                        if (!booted) { booted = true; ctx.clearTimer(bootTimer); rejectBoot = null; resolve(); }
                        return;
                    }
                    if (Number.isSafeInteger(data?.controlReply)) {
                        const p = controls.get(data.controlReply);
                        if (!p) return;
                        controls.delete(data.controlReply); clearTimeout(p.timer);
                        try { data.error ? p.reject(new Error(String(data.error).slice(0,500))) : p.resolve(cloneState(data.value)); }
                        catch (error) { p.reject(error); }
                        return;
                    }
                    if (typeof data?.failed === 'string') { dispose(`Sandbox failed: ${data.failed.slice(0,500)}`); return; }
                    try {
                        const value = await broker.dispatch(data);
                        if (isCurrent()) transmit({ request: data.request, ok: true, value });
                    } catch (error) {
                        if (isCurrent()) transmit({ request: Number.isSafeInteger(data?.request) ? data.request : 0, ok: false, error: error.message });
                    }
                };
            });
            // A process startup can reject before `await boot`; keep its
            // rejection observed while preserving the original load error.
            boot.catch(() => {});
            if (processBridge) {
                try {
                    const created = await processBridge.start(ctx.moduleId);
                    if (typeof created?.sessionId !== 'string' || !Number.isSafeInteger(created.pid) || created.pid < 1) {
                        throw new Error('Sandbox process identity unavailable');
                    }
                    processSessionId = created.sessionId;
                    // Startup can finish after a timeout or context disposal.
                    // The earlier dispose could not know this late session ID.
                    if (disposed) {
                        await Promise.resolve(processBridge.stop(processSessionId)).catch(() => {});
                        throw new Error('Sandbox generation revoked during process startup');
                    }
                    if (!isCurrent()) throw new Error('Sandbox generation revoked during process startup');
                    if (created.limits && typeof created.limits === 'object') Object.assign(info.limits, created.limits);
                    removeProcessListener = processBridge.onMessage(processSessionId, payload => {
                        if (payload?.stopped === true) dispose(`Sandbox process stopped: ${String(payload.reason || 'unknown').slice(0, 300)}`);
                        else if (payload?.message) handleMessage(payload.message);
                    });
                    const activated = await processBridge.activate(processSessionId, code,
                        cloneState(ctx.previousState ?? savedState), [...activePermissions]);
                    if (activated?.activated !== true) throw new Error('Sandbox process activation failed');
                } catch (error) {
                    dispose(`Sandbox process startup failed: ${String(error?.message || error).slice(0, 300)}`);
                    throw error;
                }
            } else {
                channel.port1.onmessage = ({ data }) => handleMessage(data);
                frame.onload = () => {
                    if (!disposed) frame.contentWindow.postMessage({ code, previousState: cloneState(ctx.previousState ?? savedState),
                        permissions: [...activePermissions], bootstrap: `(${workerBootstrap.toString()})()` }, '*', [channel.port2]);
                };
                frame.srcdoc = sandboxDocument(crypto.randomUUID());
                document.body.append(frame);
            }
            await boot;
            if (!isCurrent()) throw new Error('Sandbox generation revoked during bootstrap');
            updateDelta = 0; updatePending = false;
            statuses.set(def, 'running');
            manager.emit('module:sandbox-status', { id: ctx.moduleId, status: 'running' });
        },
        async onReady() { if (statuses.get(def) === 'running') await control('ready'); },
        onUpdate(delta) {
            if (statuses.get(def) !== 'running') return;
            updateDelta = Math.min(0.5, updateDelta + Math.max(0, Number(delta) || 0));
            if (updatePending || updateDelta < 0.1) return;
            const value = updateDelta; updateDelta = 0; updatePending = true;
            control('update', value).catch(error => { this.stop?.(error.message); }).finally(() => { updatePending = false; });
        },
        async onSpaceEnter(space) { if (activePermissions.includes('world.read') && statuses.get(def) === 'running') await control('space.enter', { id: String(space?.id || '').slice(0,128) }); },
        async onSpaceLeave(space) { if (activePermissions.includes('world.read') && statuses.get(def) === 'running') await control('space.leave', { id: String(space?.id || '').slice(0,128) }); },
        async onUnload(_grid, { reloading } = {}) { return stop ? stop('unload', { reloading: !!reloading }) : null; },
        async onDisable() { if (stop) await stop('disable'); },
        async onEnable(grid) {
            await grid.modules.reloadModule(manifest.id);
            const replacement = grid.modules.get(manifest.id);
            const invoke = runtimeControls.get(replacement);
            if (invoke && statuses.get(replacement) === 'running') await invoke('enable');
        },
    };
    definitions.add(def);
    return def;
}
