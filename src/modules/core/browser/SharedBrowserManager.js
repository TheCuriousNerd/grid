// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { iceServers, privacy } from '../users/Privacy.js';
import {
    createSharedBrowserInputGate,
    isFreshSharedBrowserSignal,
    isSharedBrowserActorId,
    isSharedBrowserOpaqueId,
    parseSharedBrowserParams,
    sharedBrowserParams
} from '../../../../electron/browser-sharing-policy.js';

export const SHARED_BROWSER_SIGNAL = Object.freeze({
    request: 'browser-share-request',
    offer: 'browser-share-offer',
    answer: 'browser-share-answer',
    ice: 'browser-share-ice',
    state: 'browser-share-state',
    input: 'browser-share-input',
    leave: 'browser-share-leave'
});

export const SHARED_BROWSER_SIGNAL_LIMITS = Object.freeze({
    maxSdpBytes: 128 * 1024,
    maxIceCandidateBytes: 8 * 1024,
    maxPendingIceCandidates: 32,
    signalWindowMs: 10_000,
    maxOffersPerWindow: 8,
    maxAnswersPerWindow: 8,
    maxIcePerWindow: 128,
    maxSignalActors: 1024
});

const MAX_REQUEST_REPLAY_SCOPES_PER_VIEWER = 8;
const SHARED_BROWSER_REQUEST_INTERVAL_MS = 750;
const MIN_RETIRED_INPUT_ACTORS = 32;
const CARRIED_VIEWER_RECONNECT_GRACE_MS = 10_000;
const VIEWER_SUBSCRIPTION_LEASE_MS = 45_000;
const VIEWER_PAUSED_PROBE_INTERVAL_MS = 15_000;
const DISPLAY_CAPTURE_QUEUE_STATE = Symbol.for('grid.displayCaptureQueue.v1');

function displayCaptureQueueState() {
    const existing = globalThis[DISPLAY_CAPTURE_QUEUE_STATE];
    if (existing?.version === 1 && existing.tail?.then) return existing;
    const state = { version: 1, tail: Promise.resolve() };
    Object.defineProperty(globalThis, DISPLAY_CAPTURE_QUEUE_STATE, {
        value: state,
        configurable: false,
        enumerable: false,
        writable: false
    });
    return state;
}

// Shared browser guests and OS desktop shares both call getDisplayMedia() from
// Grid's top-level renderer. Serialize the complete prepare/capture boundary so
// one feature can never consume another feature's short-lived main-process
// grant. Do not release this queue on a renderer-side timeout:
// getDisplayMedia() is not abortable, and a late same-frame request could then
// consume a newer feature's grant. A renderer reload retires that frame and is
// the safe recovery for a platform call that never settles.
export function runSerializedDisplayCapture(task) {
    if (typeof task !== 'function') {
        return Promise.reject(new TypeError('Display capture work must be a function'));
    }
    const state = displayCaptureQueueState();
    const run = state.tail.catch(() => {}).then(task);
    state.tail = run.catch(() => {});
    return run;
}

function utf8Bytes(value) {
    const text = String(value ?? '');
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).byteLength;
    return text.length * 3;
}

export function normalizeSharedBrowserSdp(value) {
    if (typeof value !== 'string' || !value.trim()
        || value.includes('\0')
        || utf8Bytes(value) > SHARED_BROWSER_SIGNAL_LIMITS.maxSdpBytes) return null;
    return value;
}

export function normalizeSharedBrowserIceCandidate(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const candidate = typeof value.candidate === 'string' ? value.candidate : '';
    if (!candidate || candidate.includes('\0')
        || utf8Bytes(candidate) > SHARED_BROWSER_SIGNAL_LIMITS.maxIceCandidateBytes) {
        return null;
    }
    const normalized = { candidate };
    if (value.sdpMid !== undefined && value.sdpMid !== null) {
        if (typeof value.sdpMid !== 'string'
            || value.sdpMid.length > 256
            || value.sdpMid.includes('\0')) return null;
        normalized.sdpMid = value.sdpMid;
    }
    if (value.sdpMLineIndex !== undefined && value.sdpMLineIndex !== null) {
        const index = Number(value.sdpMLineIndex);
        if (!Number.isSafeInteger(index) || index < 0 || index > 65_535) return null;
        normalized.sdpMLineIndex = index;
    }
    if (value.usernameFragment !== undefined && value.usernameFragment !== null) {
        if (typeof value.usernameFragment !== 'string'
            || value.usernameFragment.length > 256
            || value.usernameFragment.includes('\0')) return null;
        normalized.usernameFragment = value.usernameFragment;
    }
    return normalized;
}

const addListener = (target, type, handler, options) => {
    target?.addEventListener?.(type, handler, options);
    return () => target?.removeEventListener?.(type, handler, options);
};

const modifiersFor = (event) => ({
    alt: event.altKey === true,
    control: event.ctrlKey === true,
    meta: event.metaKey === true,
    shift: event.shiftKey === true
});

function randomOpaqueId() {
    const value = globalThis.crypto?.randomUUID?.();
    if (typeof value !== 'string') throw new Error('Secure random browser sharing ids are unavailable');
    return value.replaceAll('-', '_');
}

function normalizeLifecycleRevision(value) {
    const revision = Number(value);
    return Number.isSafeInteger(revision) && revision > 0 ? revision : null;
}

/**
 * A foreign shared panel is only a media sink and an input source. It never
 * creates a guest, receives a URL, or gets a partition/surface identifier.
 */
export function buildSharedBrowserViewer(
    descriptor,
    doc = globalThis.document,
    {
        onInput = null,
        label = 'Shared browser',
        waitingText = 'Waiting for the owner to share this browser…',
        pausedText = 'The owner paused browser sharing.',
        controlSupported = true,
        videoFit = 'fill'
    } = {}
) {
    const parsed = parseSharedBrowserParams(descriptor);
    if (!parsed) throw new Error('Shared browser descriptor is invalid');

    const container = doc.createElement('div');
    container.tabIndex = 0;
    container.setAttribute('role', 'application');
    container.setAttribute('aria-label', label);
    container.style.cssText = 'display:flex;flex-direction:column;width:100%;height:100%;' +
        'min-height:0;background:#080b0f;color:#e8eef5;outline:none;';

    const banner = doc.createElement('div');
    banner.style.cssText = 'display:flex;align-items:center;gap:8px;flex:none;padding:6px 10px;' +
        'background:#181d24;border-bottom:1px solid #2a3138;font:12px system-ui,sans-serif;';
    const live = doc.createElement('span');
    live.textContent = '● SHARED';
    live.style.cssText = 'color:#5ee7a0;font-weight:700;letter-spacing:.04em;';
    const status = doc.createElement('span');
    status.textContent = 'Connecting…';
    status.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;' +
        'white-space:nowrap;color:#9aa7b6;';
    const control = doc.createElement('span');
    control.textContent = controlSupported ? 'View only' : 'Owner control only';
    control.style.cssText = 'flex:none;padding:2px 7px;border:1px solid #39424e;' +
        'border-radius:999px;color:#cfd8e3;';
    banner.append(live, status, control);

    const stage = doc.createElement('div');
    stage.style.cssText = 'position:relative;flex:1;min-height:0;background:#05070a;';
    const video = doc.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    // WindowManager's placed-window fallback re-dispatches wheel input only to
    // controls carrying this marker. Without it remote scrolling works in 2D
    // and silently becomes world zoom at grazing 3D angles.
    video.setAttribute('data-grid-window-wheel-control', 'true');
    // A held finger is input for the shared page, and there is no menu here.
    video.setAttribute('data-grid-long-press', 'off');
    const objectFit = videoFit === 'contain' ? 'contain' : 'fill';
    video.style.cssText = `display:block;width:100%;height:100%;object-fit:${objectFit};` +
        'background:#05070a;';
    const empty = doc.createElement('div');
    empty.textContent = waitingText;
    empty.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;' +
        'justify-content:center;padding:24px;text-align:center;color:#718096;' +
        'font:13px system-ui,sans-serif;pointer-events:none;';
    stage.append(video, empty);
    container.append(banner, stage);

    let allowControl = false;
    let sharing = true;
    let destroyed = false;
    let queuedMove = null;
    let moveFrame = null;
    const listeners = [];

    const mute = doc.createElement('button');
    mute.type = 'button';
    mute.textContent = 'Mute';
    mute.setAttribute('aria-label', 'Mute shared audio');
    const volume = doc.createElement('input');
    volume.type = 'range';
    volume.min = '0';
    volume.max = '1';
    volume.step = '0.05';
    volume.value = '1';
    volume.style.cssText = 'width:75px;';
    volume.setAttribute('aria-label', 'Shared audio volume');
    mute.hidden = volume.hidden = true;
    banner.append(mute, volume);
    listeners.push(addListener(mute, 'click', (event) => {
        event.stopPropagation?.();
        video.muted = !video.muted;
        mute.textContent = video.muted ? 'Unmute' : 'Mute';
        mute.setAttribute('aria-label', video.muted ? 'Unmute shared audio' : 'Mute shared audio');
        void video.play?.().catch?.(() => {});
    }));
    listeners.push(addListener(volume, 'input', (event) => {
        event.stopPropagation?.();
        video.volume = Math.max(0, Math.min(1, Number(volume.value) || 0));
    }));
    for (const element of [mute, volume]) {
        for (const type of ['pointerdown', 'pointerup', 'keydown', 'keyup']) {
            listeners.push(addListener(element, type, (event) => event.stopPropagation?.()));
        }
    }

    const point = (event) => {
        const rect = video.getBoundingClientRect?.();
        if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
        const x = (Number(event.clientX) - rect.left) / rect.width;
        const y = (Number(event.clientY) - rect.top) / rect.height;
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
            return null;
        }
        return { x, y };
    };
    const send = (input) => {
        if (!destroyed && sharing && allowControl && input) onInput?.(input);
    };
    const flushMove = () => {
        moveFrame = null;
        const input = queuedMove;
        queuedMove = null;
        send(input);
    };

    listeners.push(addListener(video, 'pointermove', (event) => {
        if (!allowControl) return;
        const at = point(event);
        if (!at) return;
        queuedMove = {
            type: 'pointerMove',
            ...at,
            button: Math.max(0, Number(event.button) || 0),
            buttons: Math.max(0, Number(event.buttons) || 0),
            modifiers: modifiersFor(event)
        };
        if (moveFrame !== null) return;
        const raf = globalThis.requestAnimationFrame;
        if (typeof raf === 'function') moveFrame = raf(flushMove);
        else flushMove();
    }));
    for (const [eventName, type] of [['pointerdown', 'pointerDown'], ['pointerup', 'pointerUp']]) {
        listeners.push(addListener(video, eventName, (event) => {
            if (!allowControl) return;
            const at = point(event);
            if (!at) return;
            event.preventDefault?.();
            container.focus?.();
            try { video.setPointerCapture?.(event.pointerId); } catch { /* synthetic pointer */ }
            send({
                type,
                ...at,
                button: Math.max(0, Number(event.button) || 0),
                buttons: Math.max(0, Number(event.buttons) || 0),
                modifiers: modifiersFor(event)
            });
        }));
    }
    listeners.push(addListener(video, 'wheel', (event) => {
        if (!allowControl) return;
        const at = point(event);
        if (!at) return;
        event.preventDefault?.();
        send({
            type: 'wheel',
            ...at,
            deltaX: Number(event.deltaX) || 0,
            deltaY: Number(event.deltaY) || 0,
            modifiers: modifiersFor(event)
        });
    }, { passive: false }));
    listeners.push(addListener(video, 'contextmenu', (event) => {
        if (allowControl) event.preventDefault?.();
    }));
    for (const [eventName, type] of [['keydown', 'keyDown'], ['keyup', 'keyUp']]) {
        listeners.push(addListener(container, eventName, (event) => {
            if (!allowControl) return;
            // Escape always gives Grid its keyboard back, matching a local
            // browser panel. It is never forwarded to a remote page.
            if (event.key === 'Escape') {
                container.blur?.();
                return;
            }
            event.preventDefault?.();
            event.stopPropagation?.();
            send({
                type,
                key: typeof event.key === 'string' ? event.key : '',
                code: typeof event.code === 'string' ? event.code : '',
                repeat: event.repeat === true,
                modifiers: modifiersFor(event)
            });
        }));
    }
    // A blocked autoplay promise leaves the first click available to retry
    // audio without stealing the same click from remote control.
    listeners.push(addListener(container, 'click', () => {
        void video.play?.().catch?.(() => {});
    }));

    const controller = {
        element: container,
        video,
        setStream(stream) {
            if (destroyed) return;
            video.srcObject = stream || null;
            mute.hidden = volume.hidden = !(stream?.getAudioTracks?.().length > 0);
            empty.style.display = stream ? 'none' : 'flex';
            status.textContent = stream ? 'Live' : (sharing ? 'Connecting…' : 'Sharing paused');
            if (stream) void video.play?.().catch?.(() => {
                status.textContent = 'Live — click once to hear audio';
            });
        },
        setState(next = {}) {
            if (destroyed) return;
            if (typeof next.sharing === 'boolean') sharing = next.sharing;
            if (typeof next.allowControl === 'boolean') {
                allowControl = controlSupported && next.allowControl;
            }
            live.textContent = sharing ? '● SHARED' : '● PAUSED';
            live.style.color = sharing ? '#5ee7a0' : '#f5b85c';
            control.textContent = controlSupported
                ? (allowControl ? 'Control allowed' : 'View only')
                : 'Owner control only';
            control.style.color = allowControl ? '#a78bfa' : '#cfd8e3';
            video.style.cursor = allowControl ? 'pointer' : 'default';
            if (typeof next.status === 'string' && next.status) status.textContent = next.status;
            if (!sharing) {
                mute.hidden = volume.hidden = true;
                video.srcObject = null;
                empty.style.display = 'flex';
                empty.textContent = pausedText;
            } else {
                empty.textContent = waitingText;
            }
        },
        destroy() {
            destroyed = true;
            for (const remove of listeners) remove();
            listeners.length = 0;
            if (moveFrame !== null && typeof globalThis.cancelAnimationFrame === 'function') {
                globalThis.cancelAnimationFrame(moveFrame);
            }
            moveFrame = null;
            queuedMove = null;
            video.pause?.();
            video.srcObject = null;
        }
    };
    container._gridSharedBrowserViewer = controller;
    return controller;
}

export class SharedBrowserManager {
    constructor(grid, {
        bridge = globalThis.gridDesktop?.browserPanel,
        document = globalThis.document,
        mediaDevices = globalThis.navigator?.mediaDevices,
        RTCPeerConnection = globalThis.RTCPeerConnection,
        reloadHosts = null,
        signals = SHARED_BROWSER_SIGNAL
    } = {}) {
        this.grid = grid;
        this.bridge = bridge;
        this.document = document;
        this.mediaDevices = mediaDevices;
        this.RTCPeerConnection = RTCPeerConnection;
        this.signals = signals;
        this.hosts = new Map();
        // Desired share/control state and known viewers outlive a transient
        // DOM/module rebuild even though guests, streams, and peer connections
        // do not. Entries also reserve their descriptor for the same anchor
        // while no live host record exists.
        this.rebuildHosts = new Map();
        for (const record of Array.isArray(reloadHosts) ? reloadHosts : []) {
            const normalized = this._normalizeHostRebuildState(record);
            if (normalized) {
                this.rebuildHosts.set(normalized.descriptor.shareId, normalized);
            }
        }
        this.viewers = new Map();
        this.pendingIce = new Map();
        this.signalRates = new Map();
        this.timers = new Set();
        this.revalidateTimer = null;
        this.boundNetwork = null;
        this.suspended = false;
        this.destroyed = false;
    }

    start() {
        this.handlers = {
            [this.signals.request]: (event) => this._onRequest(event),
            [this.signals.offer]: (event) => this._onOffer(event),
            [this.signals.answer]: (event) => this._onAnswer(event),
            [this.signals.ice]: (event) => this._onIce(event),
            [this.signals.state]: (event) => this._onState(event),
            [this.signals.input]: (event) => this._onInput(event),
            [this.signals.leave]: (event) => this._onLeave(event),
            'peer-left': (peer) => this._onPeerLeft(peer),
            'peer-joined': (peer) => this._onPeerJoined(peer),
            'connected': () => {
                for (const viewer of this.viewers.values()) {
                    this._requestViewer(viewer, { allowPaused: !viewer.sharing });
                }
            }
        };
        const bound = this.rebindNetwork();
        this.revalidateTimer = setInterval(() => this._revalidateHosts(), 1_000);
        this.revalidateTimer?.unref?.();
        return bound;
    }

    rebindNetwork() {
        if (this.destroyed || this.suspended || !this.handlers) return false;
        const network = this._network();
        if (network === this.boundNetwork) return !!network?.on;
        for (const [event, handler] of Object.entries(this.handlers)) {
            this.boundNetwork?.off?.(event, handler);
        }
        this.boundNetwork = null;
        if (!network?.on) return false;
        for (const [event, handler] of Object.entries(this.handlers)) {
            network.on(event, handler);
        }
        this.boundNetwork = network;
        for (const viewer of this.viewers.values()) {
            this._requestViewer(viewer, { allowPaused: !viewer.sharing });
        }
        return true;
    }

    _network() {
        return this.grid.modules.get('core.network')?.api;
    }

    _currentKey() {
        return this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
    }

    _send(publicKey, type, payload) {
        if (this.suspended || this.destroyed) return false;
        return this._network()?.sendSignedToPublicKey?.(publicKey, type, payload);
    }

    _validEvent(event) {
        if (this.suspended || this.destroyed) return false;
        const network = this._network();
        const localClockId = typeof network?.getNetworkClockId === 'function'
            ? network.getNetworkClockId()
            : event?.receiverClockId;
        return isFreshSharedBrowserSignal(event, {
            networkNow: event?.receivedNetworkAt,
            localNow: Date.now(),
            localClockId
        });
    }

    _acceptSignalRate(event, type) {
        const signer = typeof event?.signer === 'string' ? event.signer : '';
        if (!signer) return false;
        const limits = SHARED_BROWSER_SIGNAL_LIMITS;
        const maximum = type === this.signals.offer
            ? limits.maxOffersPerWindow
            : type === this.signals.answer
                ? limits.maxAnswersPerWindow
                : limits.maxIcePerWindow;
        const now = Number.isFinite(Number(event.receivedAt))
            ? Number(event.receivedAt)
            : Date.now();
        const key = `${type}\0${signer}`;
        let rate = this.signalRates.get(key);
        if (!rate || now - rate.startedAt >= limits.signalWindowMs || now < rate.startedAt) {
            rate = { startedAt: now, count: 0 };
        }
        if (rate.count >= maximum) return false;
        rate.count++;
        this.signalRates.set(key, rate);
        if (this.signalRates.size > limits.maxSignalActors) {
            for (const [candidate, entry] of this.signalRates) {
                if (now - entry.startedAt >= limits.signalWindowMs) {
                    this.signalRates.delete(candidate);
                }
                if (this.signalRates.size <= limits.maxSignalActors) break;
            }
            while (this.signalRates.size > limits.maxSignalActors) {
                this.signalRates.delete(this.signalRates.keys().next().value);
            }
        }
        return true;
    }

    _matches(payload, record) {
        return payload?.shareId === record?.descriptor?.shareId
            && payload?.generation === record?.descriptor?.generation;
    }

    _isColocated(publicKey) {
        return this.grid.modules.get('core.presence')?.api?.isColocated?.(
            publicKey, { requireActivity: true }
        ) === true;
    }

    _canView(publicKey, host, { requireSharing = true } = {}) {
        if (privacy(this.grid)?.blocked(publicKey)) return false;
        if (!host?.entityId || !this._isColocated(publicKey)) return false;
        if (requireSharing && !host.shareEnabled) return false;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (typeof spaces?.getEntityLayerId !== 'function') return false;
        const layerId = spaces?.getEntityLayerId?.(host.entityId);
        if (!Number.isSafeInteger(Number(layerId)) || Number(layerId) < 0) return false;
        const permissions = this.grid.modules.get('core.permissions')?.api;
        return typeof permissions?.canUserVisitLayer === 'function'
            && permissions.canUserVisitLayer(publicKey, Number(layerId)) === true;
    }

    _forgetHostViewer(host, publicKey, { preserveSuspended = false } = {}) {
        this._closeHostPeer(host, publicKey);
        host.viewers?.delete(publicKey);
        host.carriedViewers?.delete(publicKey);
        if (host.carriedViewers?.size === 0) host.carriedViewerDeadline = 0;
        if (!preserveSuspended) host.suspendedSubscribers?.delete(publicKey);
        host.requestAt?.delete(publicKey);
        host.requestSignedAt?.delete(publicKey);
        host.viewerActivityAt?.delete(publicKey);
        host.inputGenerations?.delete(publicKey);
        host.inputSequences?.delete(publicKey);
        host.negotiations?.delete(publicKey);
        host.inputGate?.forget?.(publicKey);
        if ((host.viewers?.size || 0) === 0
            && host.peers.size === 0
            && !host.keepCaptureAlive) {
            this._stopCapture(host);
        }
    }

    _rememberSuspendedHostSubscribers(host) {
        if (!host?.suspendedSubscribers) return;
        for (const publicKey of host.viewers || []) {
            const inputGeneration = host.inputGenerations?.get(publicKey);
            if (!isSharedBrowserActorId(publicKey)
                || !isSharedBrowserOpaqueId(inputGeneration)) continue;
            const negotiationId = host.negotiations?.get(publicKey);
            host.suspendedSubscribers.delete(publicKey);
            host.suspendedSubscribers.set(publicKey, {
                inputGeneration,
                ...(isSharedBrowserOpaqueId(negotiationId) ? { negotiationId } : {})
            });
        }
        const limit = this._retiredInputActorLimit(host);
        while (host.suspendedSubscribers.size > limit) {
            host.suspendedSubscribers.delete(
                host.suspendedSubscribers.keys().next().value
            );
        }
    }

    _refreshHostViewerLeases(host, now = Date.now()) {
        for (const publicKey of host?.viewers || []) {
            host.viewerActivityAt?.set(publicKey, now);
        }
    }

    _retiredInputActorLimit(host) {
        return Math.min(
            SHARED_BROWSER_SIGNAL_LIMITS.maxSignalActors,
            Math.max(
                MIN_RETIRED_INPUT_ACTORS,
                (Number(host?.maxViewers) || 1) * 4
            )
        );
    }

    _retireHostInputGeneration(host, publicKey, inputGeneration) {
        if (!host?.retiredInputGenerations
            || !isSharedBrowserActorId(publicKey)
            || !isSharedBrowserOpaqueId(inputGeneration)) return false;
        let retired = host.retiredInputGenerations.get(publicKey);
        if (!retired) retired = new Set();
        retired.add(inputGeneration);
        while (retired.size > 4) retired.delete(retired.values().next().value);
        // Refresh insertion order for a bounded actor LRU. This retains more
        // tombstones than the simultaneous viewer cap while preventing churn
        // by sequential colocated viewers from growing host memory forever.
        host.retiredInputGenerations.delete(publicKey);
        host.retiredInputGenerations.set(publicKey, retired);
        const retiredActorLimit = this._retiredInputActorLimit(host);
        while (host.retiredInputGenerations.size > retiredActorLimit) {
            host.retiredInputGenerations.delete(
                host.retiredInputGenerations.keys().next().value
            );
        }
        return true;
    }

    _pruneHostViewerLeases(host, now = Date.now()) {
        if (!host?.viewers || !host?.viewerActivityAt) return;
        for (const publicKey of [...host.viewers]) {
            if (host.peers?.has(publicKey) || host.carriedViewers?.has(publicKey)) continue;
            const lastActivityAt = Number(host.viewerActivityAt.get(publicKey));
            if (Number.isFinite(lastActivityAt)
                && now - lastActivityAt <= VIEWER_SUBSCRIPTION_LEASE_MS) continue;
            this._forgetHostViewer(host, publicKey);
        }
    }

    _revalidateHosts() {
        if (this.destroyed || this.suspended) return;
        for (const host of this.hosts.values()) {
            if (host.carriedViewerDeadline
                && Date.now() >= host.carriedViewerDeadline) {
                for (const publicKey of [...(host.carriedViewers || [])]) {
                    this._forgetHostViewer(host, publicKey);
                }
                host.carriedViewerDeadline = 0;
            }
            this._pruneHostViewerLeases(host);
            for (const publicKey of [...(host.viewers || [])]) {
                if (this._canView(publicKey, host, { requireSharing: false })) continue;
                this._forgetHostViewer(host, publicKey);
            }
        }
    }

    _normalizeHostRebuildState(record) {
        const descriptor = parseSharedBrowserParams(record?.descriptor);
        if (!descriptor) return null;
        const anchorEntityId = typeof record?.anchorEntityId === 'string'
            && record.anchorEntityId
            ? record.anchorEntityId
            : null;
        const shareEnabled = record?.shareEnabled === true;
        const viewers = [];
        for (const publicKey of Array.isArray(record?.viewers) ? record.viewers : []) {
            if (!isSharedBrowserActorId(publicKey) || viewers.includes(publicKey)) continue;
            viewers.push(publicKey);
            if (viewers.length >= SHARED_BROWSER_SIGNAL_LIMITS.maxSignalActors) break;
        }
        const inputGenerations = [];
        const rawInputGenerations = record?.inputGenerations instanceof Map
            ? [...record.inputGenerations]
            : Array.isArray(record?.inputGenerations)
                ? record.inputGenerations
                : [];
        for (const entry of rawInputGenerations) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [publicKey, inputGeneration] = entry;
            if (!viewers.includes(publicKey)
                || !isSharedBrowserOpaqueId(inputGeneration)
                || inputGenerations.some(([known]) => known === publicKey)) continue;
            inputGenerations.push([publicKey, inputGeneration]);
        }
        const inputSequences = [];
        const rawInputSequences = record?.inputSequences instanceof Map
            ? [...record.inputSequences]
            : Array.isArray(record?.inputSequences)
                ? record.inputSequences
                : [];
        for (const entry of rawInputSequences) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [publicKey, sequence] = entry;
            if (!inputGenerations.some(([known]) => known === publicKey)
                || !Number.isSafeInteger(Number(sequence))
                || Number(sequence) <= 0
                || inputSequences.some(([known]) => known === publicKey)) continue;
            inputSequences.push([publicKey, Number(sequence)]);
        }
        const retiredInputGenerations = [];
        const rawRetiredInputGenerations = record?.retiredInputGenerations instanceof Map
            ? [...record.retiredInputGenerations]
            : Array.isArray(record?.retiredInputGenerations)
                ? record.retiredInputGenerations
                : [];
        for (const entry of rawRetiredInputGenerations) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [publicKey, rawGenerations] = entry;
            if (!isSharedBrowserActorId(publicKey)
                || retiredInputGenerations.some(([known]) => known === publicKey)) continue;
            const generations = [];
            const candidates = rawGenerations instanceof Set
                ? [...rawGenerations]
                : Array.isArray(rawGenerations)
                    ? rawGenerations
                    : [];
            for (const inputGeneration of candidates) {
                if (!isSharedBrowserOpaqueId(inputGeneration)
                    || generations.includes(inputGeneration)) continue;
                generations.push(inputGeneration);
                if (generations.length >= 4) break;
            }
            if (!generations.length) continue;
            retiredInputGenerations.push([publicKey, generations]);
            if (retiredInputGenerations.length
                >= SHARED_BROWSER_SIGNAL_LIMITS.maxSignalActors) break;
        }
        const suspendedSubscribers = [];
        const rawSuspendedSubscribers = record?.suspendedSubscribers instanceof Map
            ? [...record.suspendedSubscribers]
            : Array.isArray(record?.suspendedSubscribers)
                ? record.suspendedSubscribers
                : [];
        for (const entry of rawSuspendedSubscribers) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [publicKey, subscriber] = entry;
            const inputGeneration = subscriber?.inputGeneration;
            const negotiationId = subscriber?.negotiationId;
            if (!isSharedBrowserActorId(publicKey)
                || !isSharedBrowserOpaqueId(inputGeneration)
                || suspendedSubscribers.some(([known]) => known === publicKey)
                || (negotiationId != null
                    && !isSharedBrowserOpaqueId(negotiationId))) continue;
            suspendedSubscribers.push([
                publicKey,
                {
                    inputGeneration,
                    ...(negotiationId ? { negotiationId } : {})
                }
            ]);
            if (suspendedSubscribers.length
                >= SHARED_BROWSER_SIGNAL_LIMITS.maxSignalActors) break;
        }
        return {
            descriptor,
            anchorEntityId,
            shareEnabled,
            allowControl: shareEnabled && record?.allowControl === true,
            viewers,
            inputGenerations,
            inputSequences,
            retiredInputGenerations,
            suspendedSubscribers,
            lifecycleId: isSharedBrowserOpaqueId(record?.lifecycleId)
                ? record.lifecycleId
                : randomOpaqueId(),
            revision: normalizeLifecycleRevision(record?.revision) || 1
        };
    }

    _hostRebuildState(host) {
        return this._normalizeHostRebuildState({
            descriptor: host?.descriptor,
            anchorEntityId: host?.anchorEntityId || host?.entityId || null,
            shareEnabled: host?.shareEnabled === true,
            allowControl: host?.allowControl === true,
            viewers: [...(host?.viewers || [])],
            inputGenerations: host?.inputGenerations,
            inputSequences: host?.inputSequences,
            retiredInputGenerations: host?.retiredInputGenerations,
            suspendedSubscribers: host?.suspendedSubscribers,
            lifecycleId: this._hostLifecycleId(host),
            revision: this._hostRevision(host)
        });
    }

    captureReloadState() {
        const records = new Map(this.rebuildHosts);
        for (const host of this.hosts.values()) {
            const record = this._hostRebuildState(host);
            if (record) records.set(record.descriptor.shareId, record);
        }
        return [...records.values()].map((record) => ({
            descriptor: { ...record.descriptor },
            anchorEntityId: record.anchorEntityId,
            shareEnabled: record.shareEnabled,
            allowControl: record.allowControl,
            viewers: [...record.viewers],
            inputGenerations: record.inputGenerations.map((entry) => [...entry]),
            inputSequences: record.inputSequences.map((entry) => [...entry]),
            retiredInputGenerations: record.retiredInputGenerations.map(
                ([publicKey, generations]) => [publicKey, [...generations]]
            ),
            suspendedSubscribers: record.suspendedSubscribers.map(
                ([publicKey, subscriber]) => [publicKey, { ...subscriber }]
            ),
            lifecycleId: record.lifecycleId,
            revision: record.revision
        }));
    }

    _hostLifecycleId(host) {
        if (!host) return null;
        if (!isSharedBrowserOpaqueId(host.lifecycleId)) {
            host.lifecycleId = randomOpaqueId();
        }
        return host.lifecycleId;
    }

    _acceptViewerLifecycle(viewer, payload) {
        const lifecycleId = payload?.lifecycleId;
        if (!isSharedBrowserOpaqueId(lifecycleId)) return false;
        if (viewer.lifecycleId === lifecycleId) {
            if (payload.negotiationId === viewer.negotiationId
                && viewer.negotiationLifecycleId === null) {
                viewer.negotiationLifecycleId = lifecycleId;
            }
            return true;
        }
        // Only a response to the viewer's current request may establish a new
        // host incarnation. Once one epoch wins that request, delayed messages
        // from another incarnation cannot flip it back.
        if (payload.negotiationId !== viewer.negotiationId
            || !isSharedBrowserOpaqueId(payload.negotiationId)
            || (viewer.negotiationLifecycleId
                && viewer.negotiationLifecycleId !== lifecycleId)) {
            return false;
        }
        viewer.lifecycleId = lifecycleId;
        viewer.negotiationLifecycleId = lifecycleId;
        viewer.revision = 0;
        viewer.reconnectLifecycleId = lifecycleId;
        viewer.reconnectRevision = 0;
        return true;
    }

    _hostRevision(host) {
        const revision = normalizeLifecycleRevision(host?.revision) || 1;
        if (host) host.revision = revision;
        return revision;
    }

    _advanceHostRevision(host) {
        const current = this._hostRevision(host);
        host.revision = current < Number.MAX_SAFE_INTEGER ? current + 1 : 1;
        return host.revision;
    }

    canRegisterHost(descriptor, { entityId = null } = {}) {
        const parsed = parseSharedBrowserParams(descriptor);
        if (!parsed) return false;
        if (this.viewers.has(parsed.shareId)) return false;
        const existing = this.hosts.get(parsed.shareId);
        // Rebuilding the live view for this same anchor is a legitimate
        // replacement. A second anchor carrying the same descriptor is not:
        // first registration wins, before another Electron guest is created.
        if (existing) {
            return existing.descriptor.generation === parsed.generation
                && (existing.anchorEntityId || existing.entityId || null) === (entityId || null);
        }
        const reserved = this.rebuildHosts.get(parsed.shareId);
        return !reserved
            || (reserved.descriptor.generation === parsed.generation
                && (reserved.anchorEntityId || null) === (entityId || null));
    }

    registerHost(descriptor, content, {
        entityId = null,
        captureStream = null,
        controlSupported = true,
        keepCaptureAlive = false,
        onStream = null,
        onCaptureEnded = null,
        reconnectOnCaptureEnd = true,
        initialShareEnabled = true,
        maxViewers = SHARED_BROWSER_SIGNAL_LIMITS.maxSignalActors
    } = {}) {
        const parsed = parseSharedBrowserParams(descriptor);
        if (!parsed || !content) return null;
        if (!this.canRegisterHost(parsed, { entityId })) return null;
        const previous = this.hosts.get(parsed.shareId);
        // Replacing the live DOM for the same persisted anchor is not the
        // owner ending the session. Keep remote viewers in retry mode while
        // the old peer connections are closed and the new host comes online.
        if (previous) {
            this.unregisterHost(parsed.shareId, previous, { notify: false });
        }
        const carried = this.rebuildHosts.get(parsed.shareId);
        if (carried) this.rebuildHosts.delete(parsed.shareId);
        const viewerLimit = Number.isSafeInteger(Number(maxViewers))
            ? Math.min(
                SHARED_BROWSER_SIGNAL_LIMITS.maxSignalActors,
                Math.max(1, Number(maxViewers))
            )
            : SHARED_BROWSER_SIGNAL_LIMITS.maxSignalActors;
        const carriedViewers = new Set((carried?.viewers || []).slice(0, viewerLimit));
        const carriedAt = Date.now();
        const retiredInputGenerations = new Map(
            (carried?.retiredInputGenerations || []).map(
                ([publicKey, generations]) => [publicKey, new Set(generations)]
            )
        );
        while (retiredInputGenerations.size
            > this._retiredInputActorLimit({ maxViewers: viewerLimit })) {
            retiredInputGenerations.delete(retiredInputGenerations.keys().next().value);
        }
        const suspendedSubscribers = new Map(
            (carried?.suspendedSubscribers || []).slice(
                -this._retiredInputActorLimit({ maxViewers: viewerLimit })
            )
        );
        const host = {
            descriptor: parsed,
            content,
            entityId: entityId || null,
            // `entityId` is the currently attached world surface and becomes
            // null when an owned anchor is deleted/retracted. Remember the
            // last anchor separately so undo can rebuild that exact identity
            // without allowing a copied descriptor to take over the session.
            anchorEntityId: entityId || null,
            shareEnabled: carried?.shareEnabled ?? (initialShareEnabled === true),
            allowControl: false, // A replacement surface always starts view-only.
            controlSupported: controlSupported === true,
            keepCaptureAlive: keepCaptureAlive === true,
            captureStream: typeof captureStream === 'function' ? captureStream : null,
            onStream: typeof onStream === 'function' ? onStream : null,
            onCaptureEnded: typeof onCaptureEnded === 'function' ? onCaptureEnded : null,
            reconnectOnCaptureEnd: reconnectOnCaptureEnd === true,
            maxViewers: viewerLimit,
            lifecycleId: carried?.lifecycleId || randomOpaqueId(),
            revision: carried?.revision || 1,
            surfaceId: content._gridBrowserPanel?.activeSurfaceId || null,
            captureSurfaceId: null,
            stream: null,
            capturePromise: null,
            capturePromiseSurfaceId: null,
            peers: new Map(),
            viewers: new Set(carriedViewers),
            carriedViewers,
            carriedViewerDeadline: carriedViewers.size
                ? carriedAt + CARRIED_VIEWER_RECONNECT_GRACE_MS
                : 0,
            requestAt: new Map(),
            requestSignedAt: new Map(),
            viewerActivityAt: new Map(
                [...carriedViewers].map((publicKey) => [publicKey, carriedAt])
            ),
            inputGenerations: new Map(carried?.inputGenerations || []),
            inputSequences: new Map(carried?.inputSequences || []),
            retiredInputGenerations,
            suspendedSubscribers,
            negotiations: new Map(),
            inputGate: createSharedBrowserInputGate()
        };
        this.hosts.set(parsed.shareId, host);
        return host;
    }

    setHostEntity(shareId, entityId, expected = null) {
        const host = this.hosts.get(shareId);
        if (!host || (expected && host !== expected)) return false;
        const wasPlaced = Boolean(host.entityId);
        host.entityId = entityId || null;
        if (host.entityId) host.anchorEntityId = host.entityId;
        if (!host.entityId) {
            this._advanceHostRevision(host);
            void this._broadcastHostState(host, 'Shared surface left the world', {
                sharing: false
            });
            this._closeHostPeers(host);
            if (!host.keepCaptureAlive) this._stopCapture(host);
        } else if (!wasPlaced) {
            this._advanceHostRevision(host);
            void this._broadcastHostState(host, 'Shared surface returned', {
                sharing: host.shareEnabled,
                reconnect: true
            });
        }
        return true;
    }

    async setHostSurface(shareId, surfaceId, expected = null) {
        const host = this.hosts.get(shareId);
        if (!host || (expected && host !== expected) || host.surfaceId === surfaceId) {
            return false;
        }
        host.surfaceId = surfaceId || null;
        const requestedSurfaceId = host.surfaceId;
        if (!host.stream) return true;
        if (!host.surfaceId) {
            this._refreshHostViewerLeases(host);
            this._stopCapture(host);
            this._closeHostPeers(host);
            this._advanceHostRevision(host);
            await this._broadcastHostState(host, 'Shared source unavailable', {
                reconnect: true
            });
            return true;
        }
        // Inputs are authored against the page currently visible to the
        // viewer. Invalidate every media negotiation before capture can switch
        // tracks, so a delayed click from the previous tab cannot land on the
        // replacement page.
        host.negotiations?.clear();
        let replacement = null;
        try {
            replacement = await this._captureHost(host, { replace: true });
        } catch (error) {
            if (this.hosts.get(shareId) !== host
                || host.surfaceId !== requestedSurfaceId) return false;
            console.warn('[Browser] Could not switch the shared capture:', error?.message || error);
        }
        // A same-anchor rebuild or another tab switch can finish while capture
        // is awaiting Electron. Its completion owns the replacement; this stale
        // call must not stop tracks or publish state for the old host/surface.
        if (this.hosts.get(shareId) !== host
            || host.surfaceId !== requestedSurfaceId) return false;
        if (replacement && host.captureSurfaceId === requestedSurfaceId) {
            this._refreshHostViewerLeases(host);
            this._closeHostPeers(host);
            if ((host.viewers?.size || 0) === 0 && !host.keepCaptureAlive) {
                this._stopCapture(host);
                return true;
            }
            this._advanceHostRevision(host);
            await this._broadcastHostState(host, 'Shared source changed — reconnecting…', {
                reconnect: true
            });
            return true;
        }
        // Never leave peers watching the previous tab after the owner's active
        // tab has changed. If the replacement cannot be captured, stop at the
        // boundary and let viewers reconnect to the right surface later.
        this._refreshHostViewerLeases(host);
        this._stopCapture(host);
        this._closeHostPeers(host);
        this._advanceHostRevision(host);
        await this._broadcastHostState(host, 'Capture unavailable — reconnecting…', {
            reconnect: true
        });
        return true;
    }

    async setHostShareEnabled(shareId, enabled, expected = null, options = null) {
        const host = this.hosts.get(shareId);
        if (!host || (expected && host !== expected)) return false;
        const next = enabled === true;
        if (!next) {
            if (!host.shareEnabled && !host.stream) {
                if (options?.resumeProbe === true) {
                    this._advanceHostRevision(host);
                    void this._broadcastHostState(host, 'Sharing paused', {
                        sharing: false,
                        reconnect: true
                    }).catch(() => {});
                }
                return true;
            }
            host.shareEnabled = false;
            this._advanceHostRevision(host);
            host.allowControl = false;
            // Pause/disable is a local privacy boundary. Revoke tracks and peer
            // senders synchronously; a slow signing or network path must never
            // keep media live while the owner waits for this promise.
            this._refreshHostViewerLeases(host);
            this._closeHostPeers(host);
            this._stopCapture(host);
            void this._broadcastHostState(host, 'Sharing paused', {
                reconnect: true
            }).catch(() => {});
            return true;
        }

        if (this.suspended || this.destroyed) return false;
        if (host.shareEnabled && (!host.keepCaptureAlive || host.stream)) return true;
        if (host.keepCaptureAlive && !host.surfaceId) return false;

        host.shareEnabled = true;
        if (host.keepCaptureAlive) {
            try {
                const stream = await this._captureHost(host);
                if (!stream) throw new Error('Capture did not start');
            } catch (error) {
                host.shareEnabled = false;
                host.allowControl = false;
                this._stopCapture(host);
                console.warn('[Browser] Could not resume shared capture:', error?.message || error);
                await this._broadcastHostState(host, 'Capture unavailable', {
                    sharing: false,
                    reconnect: true
                });
                return false;
            }
        }

        this._advanceHostRevision(host);
        await this._broadcastHostState(host, 'Sharing resumed');
        return true;
    }

    _controls(host, key) {
        return host.controlSupported !== false && host.allowControl && !privacy(this.grid)?.blocked(key)
            && (!host.controllers || host.controllers.has(key));
    }

    async setHostControl(shareId, enabled, expected = null) {
        const host = this.hosts.get(shareId);
        if (!host
            || (expected && host !== expected)
            || !host.shareEnabled
            || (enabled === true && !host.controlSupported)) return false;
        let controllers = null;
        if (enabled) {
            const viewers = [...host.viewers].slice(0, 31);
            const selected = await this.grid.modules.get('core.ui')?.api?.confirm?.({
                title: 'Who can control this shared browser?',
                message: 'Selected viewers can click and type in this panel. Turn Control off to revoke access.',
                choices: [{ id: 'all', label: 'Everyone, including new viewers', checked: false },
                    ...viewers.map((key, i) => {
                        const peer = this.grid.modules.get('core.network')?.api?.getPeerByPublicKey?.(key);
                        return { id: 'v' + i, label: String(peer?.name || 'Viewer').slice(0, 64)
                            + ' · ' + key.slice(0, 16) + '…' + key.slice(-8), checked: false };
                    })],
                confirmLabel: 'Grant control'
            });
            if (!Array.isArray(selected) || !selected.length || this.hosts.get(shareId) !== host
                || !host.shareEnabled) return false;
            if (!selected.includes('all')) controllers = new Set(viewers.filter((_, i) => selected.includes('v' + i)));
        }
        host.controllers = controllers;
        host.allowControl = enabled === true;
        this.grid.modules.emit?.('privacy:changed');
        host.content?._gridBrowserPanel?.setSharingState?.({ shareEnabled: true, allowControl: host.allowControl });
        this._advanceHostRevision(host);
        await this._broadcastHostState(
            host,
            host.allowControl ? 'Remote control allowed' : 'View only'
        );
        return true;
    }

    isHostAnchorLive(shareId, expected = null) {
        const host = this.hosts.get(shareId);
        if (!host || (expected && host !== expected) || !host.entityId) return false;
        return Boolean(
            this.grid.modules.get('core.entities')?.api?.get?.(host.entityId)
        );
    }

    unregisterHost(shareId, expected = null, options = null) {
        const host = this.hosts.get(shareId);
        if (!host || (expected && host !== expected)) return false;
        this.hosts.delete(shareId);
        this._advanceHostRevision(host);
        if (options?.notify === false) {
            const record = this._hostRebuildState(host);
            if (record) this.rebuildHosts.set(shareId, record);
            void this._broadcastHostState(host, 'Host reconnecting…', {
                sharing: host.shareEnabled,
                reconnect: true
            });
        } else {
            this.rebuildHosts.delete(shareId);
            const suspendedSubscribers = new Map(host.suspendedSubscribers || []);
            void Promise.allSettled([
                this._broadcastHostState(
                    host,
                    'Owner stopped sharing',
                    { sharing: false }
                ),
                this._broadcastSuspendedHostState(
                    host,
                    suspendedSubscribers,
                    'Owner stopped sharing',
                    { sharing: false }
                )
            ]);
            host.suspendedSubscribers?.clear();
        }
        this._closeHostPeers(host);
        this._stopCapture(host);
        host.inputGate.clear();
        return true;
    }

    canCreateViewer(descriptor, ownerKey, { entityId = null } = {}) {
        const parsed = parseSharedBrowserParams(descriptor);
        if (!parsed || !isSharedBrowserActorId(ownerKey)) return false;
        if (this.hosts.has(parsed.shareId)) return false;
        const existing = this.viewers.get(parsed.shareId);
        return !existing
            || ((existing.entityId || null) === (entityId || null)
                && existing.ownerKey === ownerKey);
    }

    createViewer(descriptor, ownerKey, {
        entityId = null,
        viewerOptions = null
    } = {}) {
        const parsed = parseSharedBrowserParams(descriptor);
        if (!parsed || !isSharedBrowserActorId(ownerKey)) return null;
        if (!this.canCreateViewer(parsed, ownerKey, { entityId })) return null;
        const previous = this.viewers.get(parsed.shareId);
        if (previous) this.unregisterViewer(parsed.shareId, previous);
        let viewer = null;
        const controller = buildSharedBrowserViewer(parsed, this.document, {
            ...(viewerOptions && typeof viewerOptions === 'object' ? viewerOptions : {}),
            onInput: (input) => {
                if (viewer) this._queueViewerInput(parsed.shareId, input, viewer);
            }
        });
        viewer = {
            descriptor: parsed,
            ownerKey,
            entityId,
            controller,
            pc: null,
            sequence: 0,
            inputGeneration: randomOpaqueId(),
            negotiationId: null,
            negotiationLifecycleId: null,
            probeNegotiationId: null,
            lifecycleId: null,
            sendChain: Promise.resolve(),
            requestedAt: 0,
            retryMs: 1_500,
            retryTimer: null,
            revision: 0,
            peerRevision: null,
            peerNegotiationId: null,
            peerLifecycleId: null,
            mediaReady: false,
            reconnectLifecycleId: null,
            reconnectRevision: 0,
            allowControl: false,
            sharing: true,
            resumeOnOwnerJoin: false
        };
        this.viewers.set(parsed.shareId, viewer);
        this._requestViewer(viewer);
        // Preserve createViewer's element return contract while giving the
        // owning window an opaque identity token for stale-disposal fencing.
        Object.defineProperty(controller.element, '_gridSharedBrowserRegistration', {
            value: viewer,
            configurable: true
        });
        return controller.element;
    }

    unregisterViewer(shareId, expected = null) {
        const viewer = this.viewers.get(shareId);
        if (!viewer || (expected && viewer !== expected)) return false;
        this.viewers.delete(shareId);
        if (viewer.retryTimer) {
            clearTimeout(viewer.retryTimer);
            this.timers.delete(viewer.retryTimer);
            viewer.retryTimer = null;
        }
        this._sendViewerLeave(viewer);
        this._closeViewerPeer(viewer);
        viewer.controller.destroy();
        return true;
    }

    _sendViewerLeave(viewer) {
        if (!viewer) return false;
        const hasCurrentNegotiation = isSharedBrowserOpaqueId(viewer.negotiationId);
        const lifecycleMatchesCurrentNegotiation = !hasCurrentNegotiation
            || viewer.negotiationLifecycleId === viewer.lifecycleId;
        void this._send(viewer.ownerKey, this.signals.leave, {
            ...viewer.descriptor,
            inputGeneration: viewer.inputGeneration,
            ...(hasCurrentNegotiation
                ? { negotiationId: viewer.negotiationId }
                : {}),
            ...(lifecycleMatchesCurrentNegotiation
                && isSharedBrowserOpaqueId(viewer.lifecycleId)
                ? { lifecycleId: viewer.lifecycleId }
                : {})
        });
        return true;
    }

    _requestViewer(viewer, { allowPaused = false } = {}) {
        const pausedProbe = allowPaused === true && viewer?.sharing === false;
        if (this.destroyed
            || this.suspended
            || (!viewer.sharing && !pausedProbe)
            || this.viewers.get(viewer.descriptor.shareId) !== viewer) return;
        if (pausedProbe && isSharedBrowserOpaqueId(viewer.probeNegotiationId)) return;
        if (pausedProbe) {
            viewer.retryMs = Math.max(
                Number(viewer.retryMs) || 0,
                VIEWER_PAUSED_PROBE_INTERVAL_MS
            );
        }
        const now = Date.now();
        if (now - viewer.requestedAt < 1_000) return;
        viewer.requestedAt = now;
        // A proactive reconnect may supersede a request while its retry is
        // already armed. Retire that timer here so this request can install a
        // full-delay retry instead of inheriting a near-expiry callback that
        // is then swallowed by the one-second request throttle.
        if (viewer.retryTimer) {
            clearTimeout(viewer.retryTimer);
            this.timers.delete(viewer.retryTimer);
            viewer.retryTimer = null;
        }
        // A matching peer join may proactively renegotiate while the old PC
        // still exists. Retire it before minting the new request so its later
        // failure callback cannot invalidate the new negotiation.
        if (viewer.pc) this._closeViewerPeer(viewer);
        this._clearPendingIceRoute(viewer.descriptor, viewer.ownerKey);
        const negotiationId = randomOpaqueId();
        viewer.negotiationId = negotiationId;
        viewer.negotiationLifecycleId = null;
        viewer.probeNegotiationId = pausedProbe ? negotiationId : null;
        viewer.mediaReady = false;
        viewer.allowControl = false;
        const requestIsCurrent = () => (
            !this.destroyed
            && (viewer.sharing || viewer.probeNegotiationId === negotiationId)
            && this.viewers.get(viewer.descriptor.shareId) === viewer
            && viewer.negotiationId === negotiationId
            && !(viewer.pc && viewer.peerNegotiationId === negotiationId)
        );
        viewer.controller.setState({
            allowControl: false,
            status: pausedProbe ? 'Checking owner state…' : 'Requesting live view…'
        });
        void Promise.resolve(this._send(viewer.ownerKey, this.signals.request, {
            ...viewer.descriptor,
            inputGeneration: viewer.inputGeneration,
            negotiationId
        })).then((sent) => {
            if (requestIsCurrent() && !sent) {
                viewer.controller.setState({ status: 'Waiting for the owner…' });
            }
        }).catch(() => {
            if (requestIsCurrent()) {
                viewer.controller.setState({ status: 'Waiting for the owner…' });
            }
        }).finally(() => {
            if (requestIsCurrent()) {
                this._scheduleViewerRetry(viewer, { allowPaused: pausedProbe });
            }
        });
    }

    _scheduleViewerRetry(viewer, { allowPaused = false } = {}) {
        const pausedProbe = allowPaused === true && viewer?.sharing === false;
        if (this.destroyed
            || this.suspended
            || (!viewer.sharing && !pausedProbe)
            || this.viewers.get(viewer.descriptor.shareId) !== viewer) return;
        if (viewer.retryTimer) return;
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            if (viewer.retryTimer === timer) viewer.retryTimer = null;
            if (viewer.pc) return;
            if (!viewer.sharing) {
                if (!pausedProbe) return;
                viewer.negotiationId = null;
                viewer.negotiationLifecycleId = null;
                viewer.probeNegotiationId = null;
                viewer.requestedAt = 0;
                this._requestViewer(viewer, { allowPaused: true });
                return;
            }
            this._requestViewer(viewer);
        }, viewer.retryMs);
        timer.unref?.();
        this.timers.add(timer);
        viewer.retryTimer = timer;
        viewer.retryMs = Math.min(15_000, viewer.retryMs * 2);
    }

    async _captureHost(host, { replace = false } = {}) {
        if (this.destroyed || this.suspended || !host.shareEnabled || !host.surfaceId) {
            return null;
        }
        if (!replace && host.stream && host.captureSurfaceId === host.surfaceId) return host.stream;
        if (host.capturePromise) {
            if (host.capturePromiseSurfaceId === host.surfaceId) {
                return host.capturePromise;
            }
            // A newer tab switch must not treat the older surface's shared
            // promise as its own successful capture. Wait for that work to
            // settle, then capture whichever surface is current now.
            try { await host.capturePromise; } catch { /* superseded capture */ }
            if (!host.shareEnabled || !host.surfaceId) return null;
            return this._captureHost(host, { replace });
        }
        const surfaceId = host.surfaceId;
        const attempt = (async () => {
            const stream = await runSerializedDisplayCapture(async () => {
                // This attempt may have waited behind another browser/desktop
                // capture. Recheck after acquiring the shared queue so a pause,
                // disable, source change, or host replacement cancels it before
                // getDisplayMedia can start.
                if (this.hosts.get(host.descriptor.shareId) !== host
                    || host.surfaceId !== surfaceId
                    || !host.shareEnabled
                    || this.destroyed
                    || this.suspended) {
                    return null;
                }
                if (host.captureStream) {
                    return await host.captureStream({
                        surfaceId,
                        descriptor: host.descriptor,
                        mediaDevices: this.mediaDevices
                    });
                }
                const prepared = await this.bridge?.prepareCapture?.(
                    surfaceId,
                    host.descriptor.shareId,
                    host.descriptor.generation
                );
                if (!prepared?.prepared) throw new Error('The shared page is not ready to capture');
                if (typeof this.mediaDevices?.getDisplayMedia !== 'function') {
                    throw new Error('Live browser capture is unavailable');
                }
                return await this.mediaDevices.getDisplayMedia({
                    video: { frameRate: { ideal: 20, max: 30 } },
                    audio: true
                });
            });
            if (!stream || typeof stream.getTracks !== 'function') {
                throw new Error('Shared capture did not return a media stream');
            }
            if (this.hosts.get(host.descriptor.shareId) !== host
                || host.surfaceId !== surfaceId
                || !host.shareEnabled
                || this.destroyed
                || this.suspended) {
                stream.getTracks?.().forEach((track) => track.stop());
                return null;
            }
            const previous = host.stream;
            host.stream = stream;
            host.captureSurfaceId = surfaceId;
            try { host.onStream?.(stream); } catch { /* presentation callback is best effort */ }
            for (const track of stream.getTracks?.() || []) {
                track.addEventListener?.('ended', () => {
                    if (host.stream !== stream) return;
                    this._refreshHostViewerLeases(host);
                    this._stopCapture(host);
                    this._advanceHostRevision(host);
                    if (!host.reconnectOnCaptureEnd) {
                        host.shareEnabled = false;
                        host.allowControl = false;
                        host.surfaceId = null;
                        void this._broadcastHostState(
                            host,
                            'Sharing stopped by the owner',
                            { sharing: false, reconnect: true }
                        );
                        this._closeHostPeers(host);
                        try {
                            void Promise.resolve(host.onCaptureEnded?.({
                                descriptor: host.descriptor,
                                surfaceId
                            })).catch(() => {});
                        } catch {
                            // Capture is already revoked; presentation cleanup
                            // is best effort.
                        }
                        return;
                    }
                    void this._broadcastHostState(
                        host,
                        'Capture interrupted — reconnecting…',
                        { sharing: host.shareEnabled, reconnect: true }
                    );
                    this._closeHostPeers(host);
                }, { once: true });
            }
            if (previous && previous !== stream) {
                try {
                    await this._replaceHostTracks(host, stream);
                } finally {
                    // Once the replacement is published as host.stream, the
                    // previous capture is no longer reachable. Stop it even if
                    // one sender rejects replaceTrack; setHostSurface will then
                    // close peers and stop the replacement as its safe fallback.
                    previous.getTracks?.().forEach((track) => track.stop());
                }
            }
            return stream;
        })();
        host.capturePromise = attempt;
        host.capturePromiseSurfaceId = surfaceId;
        try {
            return await attempt;
        } finally {
            if (host.capturePromise === attempt) {
                host.capturePromise = null;
                host.capturePromiseSurfaceId = null;
            }
        }
    }

    async _replaceHostTracks(host, stream) {
        const byKind = new Map((stream.getTracks?.() || []).map((track) => [track.kind, track]));
        for (const peer of host.peers.values()) {
            for (const sender of peer.pc.getSenders?.() || []) {
                const next = byKind.get(sender.track?.kind);
                if (next) await sender.replaceTrack?.(next);
            }
        }
    }

    _stopCapture(host) {
        const stream = host.stream;
        host.stream = null;
        host.captureSurfaceId = null;
        try { host.onStream?.(null); } catch { /* presentation callback is best effort */ }
        stream?.getTracks?.().forEach((track) => track.stop());
    }

    async startHostCapture(shareId, expected = null) {
        const host = this.hosts.get(shareId);
        if (!host || (expected && host !== expected)) return null;
        return await this._captureHost(host);
    }

    _makePeerConnection({
        publicKey,
        descriptor,
        inputGeneration,
        negotiationId,
        lifecycleId,
        revision,
        onTrack = null
    }) {
        if (typeof this.RTCPeerConnection !== 'function') {
            throw new Error('WebRTC is unavailable');
        }
        const pc = new this.RTCPeerConnection({ iceServers: iceServers(this.grid) });
        pc.onicecandidate = (event) => {
            if (!event.candidate) return;
            const candidate = normalizeSharedBrowserIceCandidate(
                typeof event.candidate.toJSON === 'function'
                    ? event.candidate.toJSON()
                    : event.candidate
            );
            if (!candidate) return;
            void this._send(publicKey, this.signals.ice, {
                ...descriptor,
                inputGeneration,
                negotiationId,
                lifecycleId,
                revision,
                candidate
            });
        };
        pc.ontrack = onTrack;
        return pc;
    }

    async _onRequest(event) {
        if (!this._validEvent(event)) return false;
        const payload = event.payload;
        const host = this.hosts.get(payload?.shareId);
        if (!host
            || !this._matches(payload, host)
            || !this._canView(event.signer, host, { requireSharing: false })) return false;
        if (!isSharedBrowserOpaqueId(payload.inputGeneration)
            || !isSharedBrowserOpaqueId(payload.negotiationId)) return false;
        if (host.retiredInputGenerations?.get(event.signer)?.has(
            payload.inputGeneration
        )) return false;
        this._pruneHostViewerLeases(host);
        if (!host.viewers.has(event.signer)
            && host.viewers.size >= host.maxViewers) return false;
        if (!host.requestAt) host.requestAt = new Map();
        if (!host.requestSignedAt) host.requestSignedAt = new Map();
        const requestedAt = Number(event.receivedNetworkAt) || Date.now();
        const signedAt = Number(event.timestamp);
        const receiverClockId = typeof event.receiverClockId === 'string'
            ? event.receiverClockId
            : null;
        const previousRequest = host.requestAt.get(event.signer);
        if (previousRequest
            && typeof previousRequest === 'object'
            && previousRequest.clockId === receiverClockId) {
            const elapsed = requestedAt - Number(previousRequest.receivedAt);
            // A receiver clock must not move backwards inside one advertised
            // clock domain. A new domain is a fresh throttle epoch.
            if (!Number.isFinite(elapsed)
                || elapsed < SHARED_BROWSER_REQUEST_INTERVAL_MS) return false;
        }
        // Fresh but replayed signed requests still consume the receiver-side
        // throttle so they cannot bypass the cheap pre-negotiation rate gate.
        host.requestAt.set(event.signer, {
            clockId: receiverClockId,
            receivedAt: requestedAt
        });

        const senderClockId = typeof event.clockId === 'string'
            ? event.clockId
            : null;
        const replayScope = `${senderClockId || ''}\0${payload.inputGeneration}`;
        const storedScopes = host.requestSignedAt.get(event.signer);
        const signedByScope = storedScopes instanceof Map
            ? storedScopes
            : new Map();
        // Tolerate a live object created by the pre-scoped implementation.
        if (!(storedScopes instanceof Map) && Number.isFinite(Number(storedScopes))) {
            signedByScope.set(replayScope, Number(storedScopes));
        }
        const previousSigned = signedByScope.get(replayScope);
        if (Number.isFinite(previousSigned) && signedAt <= previousSigned) return false;
        // Map insertion order gives us a small LRU. Retaining a few old epochs
        // rejects delayed replays even if a viewer briefly migrates away and
        // back, without allowing random generations to grow host memory.
        signedByScope.delete(replayScope);
        signedByScope.set(replayScope, signedAt);
        while (signedByScope.size > MAX_REQUEST_REPLAY_SCOPES_PER_VIEWER) {
            signedByScope.delete(signedByScope.keys().next().value);
        }
        host.requestSignedAt.set(event.signer, signedByScope);
        if (host.inputGenerations.get(event.signer) !== payload.inputGeneration) {
            host.inputGate.forget(event.signer);
            host.inputGenerations.set(event.signer, payload.inputGeneration);
            host.inputSequences?.delete(event.signer);
        }
        if (!host.negotiations) host.negotiations = new Map();
        if (host.negotiations.get(event.signer) !== payload.negotiationId) {
            this._clearPendingIceRoute(host.descriptor, event.signer);
        }
        host.negotiations.set(event.signer, payload.negotiationId);
        host.viewers.add(event.signer);
        host.suspendedSubscribers?.delete(event.signer);
        host.viewerActivityAt?.set(event.signer, Date.now());
        host.carriedViewers?.delete(event.signer);
        if (host.carriedViewers?.size === 0) host.carriedViewerDeadline = 0;
        if (!host.shareEnabled) {
            await this._sendHostState(host, event.signer, 'Sharing paused', {
                sharing: false,
                reconnect: true
            });
            return false;
        }
        const negotiationRevision = this._hostRevision(host);
        const lifecycleId = this._hostLifecycleId(host);
        const inputGeneration = payload.inputGeneration;
        const negotiationId = payload.negotiationId;
        let peer = null;
        try {
            const stream = await this._captureHost(host);
            if (!stream
                || this.hosts.get(host.descriptor.shareId) !== host
                || host.stream !== stream
                || host.captureSurfaceId !== host.surfaceId
                || host.inputGenerations.get(event.signer) !== inputGeneration
                || host.negotiations.get(event.signer) !== negotiationId
                || !host.viewers.has(event.signer)
                || !this._canView(event.signer, host)) {
                if (this.hosts.get(host.descriptor.shareId) === host
                    && (host.viewers?.size || 0) === 0
                    && host.peers.size === 0) {
                    this._stopCapture(host);
                }
                return false;
            }
            this._closeHostPeer(host, event.signer);
            const pc = this._makePeerConnection({
                publicKey: event.signer,
                descriptor: host.descriptor,
                inputGeneration,
                negotiationId,
                lifecycleId,
                revision: negotiationRevision
            });
            peer = {
                pc,
                peerId: event.fromPeerId,
                inputGeneration,
                negotiationId,
                lifecycleId,
                revision: negotiationRevision
            };
            host.peers.set(event.signer, peer);
            pc.onconnectionstatechange = () => {
                if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
                    this._closeHostPeer(host, event.signer, peer);
                }
            };
            for (const track of stream.getTracks?.() || []) pc.addTrack(track, stream);
            await this._drainIce(
                host.descriptor,
                event.signer,
                inputGeneration,
                negotiationId,
                lifecycleId,
                pc
            );
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            if (this.hosts.get(host.descriptor.shareId) !== host
                || host.stream !== stream
                || host.inputGenerations.get(event.signer) !== inputGeneration
                || host.negotiations.get(event.signer) !== negotiationId
                || host.peers.get(event.signer) !== peer
                || !this._canView(event.signer, host)) {
                this._closeHostPeer(host, event.signer, peer);
                return false;
            }
            await this._send(event.signer, this.signals.offer, {
                ...host.descriptor,
                inputGeneration,
                negotiationId,
                lifecycleId,
                revision: negotiationRevision,
                sdp: offer.sdp,
                sharing: host.shareEnabled,
                allowControl: this._controls(host, event.signer)
            });
            if (this.hosts.get(host.descriptor.shareId) !== host
                || host.stream !== stream
                || host.inputGenerations.get(event.signer) !== inputGeneration
                || host.negotiations.get(event.signer) !== negotiationId
                || host.peers.get(event.signer) !== peer
                || !this._canView(event.signer, host)) {
                this._closeHostPeer(host, event.signer, peer);
                return false;
            }
            await this._sendHostState(host, event.signer, 'Live');
            return true;
        } catch (error) {
            console.warn('[Browser] Could not start shared browser stream:', error?.message || error);
            if (peer) this._closeHostPeer(host, event.signer, peer);
            if (this.hosts.get(host.descriptor.shareId) === host
                && host.inputGenerations.get(event.signer) === inputGeneration
                && host.negotiations.get(event.signer) === negotiationId) {
                await this._sendHostState(host, event.signer, 'Capture unavailable', {
                    sharing: host.shareEnabled
                });
            }
            return false;
        }
    }

    async _onOffer(event) {
        if (!this._validEvent(event)
            || !this._acceptSignalRate(event, this.signals.offer)) return false;
        const payload = event.payload;
        const sdp = normalizeSharedBrowserSdp(payload?.sdp);
        if (!sdp) return false;
        const viewer = this.viewers.get(payload?.shareId);
        const revision = normalizeLifecycleRevision(payload?.revision);
        const inputGeneration = payload?.inputGeneration;
        const negotiationId = payload?.negotiationId;
        const lifecycleId = payload?.lifecycleId;
        const isPausedProbe = viewer?.sharing === false
            && viewer?.probeNegotiationId === negotiationId;
        if (!viewer
            || event.signer !== viewer.ownerKey
            || !this._matches(payload, viewer)
            || inputGeneration !== viewer.inputGeneration
            || negotiationId !== viewer.negotiationId
            || !isSharedBrowserOpaqueId(negotiationId)
            || !isSharedBrowserOpaqueId(lifecycleId)
            || !revision
            || (viewer.sharing === false && !isPausedProbe)
            || payload.sharing === false) return false;
        if (!this._acceptViewerLifecycle(viewer, payload)) return false;
        if (isPausedProbe) viewer.probeNegotiationId = null;
        viewer.resumeOnOwnerJoin = false;
        // One request has one offer. A replay must not replace an in-flight or
        // established peer and race its async cleanup against the replacement.
        if (viewer.pc && viewer.peerNegotiationId === negotiationId) return false;
        let pc = null;
        try {
            if (viewer.retryTimer) {
                clearTimeout(viewer.retryTimer);
                this.timers.delete(viewer.retryTimer);
                viewer.retryTimer = null;
            }
            viewer.retryMs = 1_500;
            this._closeViewerPeer(viewer, { clearIce: false });
            pc = this._makePeerConnection({
                publicKey: viewer.ownerKey,
                descriptor: viewer.descriptor,
                inputGeneration,
                negotiationId,
                lifecycleId,
                revision,
                onTrack: (trackEvent) => {
                    if (viewer.pc !== pc
                        || viewer.peerNegotiationId !== negotiationId
                        || viewer.peerLifecycleId !== lifecycleId) return;
                    const stream = trackEvent.streams?.[0]
                        || (typeof MediaStream === 'function' ? new MediaStream([trackEvent.track]) : null);
                    if (stream) {
                        viewer.controller.setStream(stream);
                        if (trackEvent.track?.kind === 'video'
                            || (stream.getVideoTracks?.().length || 0) > 0) {
                            viewer.mediaReady = true;
                        }
                    }
                }
            });
            viewer.pc = pc;
            viewer.peerRevision = revision;
            viewer.peerNegotiationId = negotiationId;
            viewer.peerLifecycleId = lifecycleId;
            // A control-only state can legitimately overtake the offer. Finish
            // the media negotiation, but never roll its newer permissions back
            // to the offer's older lifecycle snapshot.
            if (revision >= (viewer.revision || 0)) {
                viewer.revision = revision;
                viewer.sharing = payload.sharing !== false;
                viewer.allowControl = payload.allowControl === true;
            }
            pc.onconnectionstatechange = () => {
                if (pc.connectionState !== 'failed' && pc.connectionState !== 'closed') return;
                const closed = this._closeViewerPeer(viewer, {
                    expectedPc: pc,
                    invalidateNegotiation: true
                });
                if (closed) this._scheduleViewerRetry(viewer);
            };
            viewer.controller.setState({
                sharing: viewer.sharing,
                allowControl: viewer.allowControl,
                status: 'Connecting media…'
            });
            await pc.setRemoteDescription({ type: 'offer', sdp });
            await this._drainIce(
                viewer.descriptor,
                viewer.ownerKey,
                inputGeneration,
                negotiationId,
                lifecycleId,
                pc
            );
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            if (this.viewers.get(viewer.descriptor.shareId) !== viewer
                || viewer.pc !== pc
                || viewer.peerRevision !== revision
                || viewer.peerNegotiationId !== negotiationId
                || viewer.peerLifecycleId !== lifecycleId
                || viewer.lifecycleId !== lifecycleId
                || viewer.negotiationId !== negotiationId
                || viewer.sharing === false
                || inputGeneration !== viewer.inputGeneration) {
                this._closeViewerPeer(viewer, { expectedPc: pc });
                return false;
            }
            await this._send(viewer.ownerKey, this.signals.answer, {
                ...viewer.descriptor,
                inputGeneration,
                negotiationId,
                lifecycleId,
                revision,
                sdp: answer.sdp
            });
            return true;
        } catch (error) {
            const ownsAttempt = this.viewers.get(viewer.descriptor.shareId) === viewer
                && viewer.negotiationId === negotiationId
                && (!pc || viewer.pc === pc);
            if (ownsAttempt) {
                viewer.controller.setState({ status: 'Could not connect — retrying…' });
                this._closeViewerPeer(viewer, {
                    expectedPc: pc,
                    invalidateNegotiation: true
                });
                this._scheduleViewerRetry(viewer);
            } else if (pc) {
                try { pc.close(); } catch { /* stale offer */ }
            }
            return false;
        }
    }

    async _onAnswer(event) {
        if (!this._validEvent(event)
            || !this._acceptSignalRate(event, this.signals.answer)) return false;
        const payload = event.payload;
        const sdp = normalizeSharedBrowserSdp(payload?.sdp);
        if (!sdp) return false;
        const host = this.hosts.get(payload?.shareId);
        const peer = host?.peers.get(event.signer);
        const revision = normalizeLifecycleRevision(payload?.revision);
        const lifecycleId = payload?.lifecycleId;
        if (!host
            || !peer
            || !host.shareEnabled
            || !this._matches(payload, host)
            || !isSharedBrowserOpaqueId(lifecycleId)
            || lifecycleId !== this._hostLifecycleId(host)
            || lifecycleId !== peer.lifecycleId
            || payload.inputGeneration !== host.inputGenerations?.get(event.signer)
            || payload.inputGeneration !== peer.inputGeneration
            || payload.negotiationId !== host.negotiations?.get(event.signer)
            || payload.negotiationId !== peer.negotiationId
            || !isSharedBrowserOpaqueId(payload.negotiationId)
            || !revision
            || revision !== peer.revision
            || !this._canView(event.signer, host)) return false;
        try {
            await peer.pc.setRemoteDescription({ type: 'answer', sdp });
            await this._drainIce(
                host.descriptor,
                event.signer,
                peer.inputGeneration,
                peer.negotiationId,
                lifecycleId,
                peer.pc
            );
            if (this.hosts.get(host.descriptor.shareId) !== host
                || host.peers.get(event.signer) !== peer
                || host.inputGenerations?.get(event.signer) !== peer.inputGeneration
                || host.negotiations?.get(event.signer) !== peer.negotiationId
                || this._hostLifecycleId(host) !== lifecycleId
                || !host.shareEnabled
                || !this._canView(event.signer, host)) {
                this._closeHostPeer(host, event.signer, peer);
                return false;
            }
            return true;
        } catch {
            this._closeHostPeer(host, event.signer, peer);
            return false;
        }
    }

    _iceKey(descriptor, publicKey, inputGeneration, negotiationId, lifecycleId) {
        return `${descriptor.shareId}:${descriptor.generation}:${publicKey}:` +
            `${inputGeneration}:${negotiationId}:${lifecycleId}`;
    }

    _clearPendingIceRoute(descriptor, publicKey) {
        const prefix = `${descriptor.shareId}:${descriptor.generation}:${publicKey}:`;
        for (const key of this.pendingIce.keys()) {
            if (key.startsWith(prefix)) this.pendingIce.delete(key);
        }
    }

    async _onIce(event) {
        if (!this._validEvent(event)
            || !this._acceptSignalRate(event, this.signals.ice)) return false;
        const payload = event.payload;
        const candidate = normalizeSharedBrowserIceCandidate(payload?.candidate);
        const revision = normalizeLifecycleRevision(payload?.revision);
        const lifecycleId = payload?.lifecycleId;
        if (!candidate
            || !revision
            || !isSharedBrowserOpaqueId(payload?.inputGeneration)
            || !isSharedBrowserOpaqueId(payload?.negotiationId)
            || !isSharedBrowserOpaqueId(lifecycleId)) {
            return false;
        }
        const host = this.hosts.get(payload.shareId);
        if (host && this._matches(payload, host)) {
            if (!host.viewers?.has(event.signer)
                || lifecycleId !== this._hostLifecycleId(host)
                || payload.inputGeneration !== host.inputGenerations?.get(event.signer)
                || payload.negotiationId !== host.negotiations?.get(event.signer)
                || !this._canView(event.signer, host, { requireSharing: false })) return false;
            const peer = host.peers.get(event.signer);
            if (!peer
                || peer.inputGeneration !== payload.inputGeneration
                || peer.negotiationId !== payload.negotiationId
                || peer.lifecycleId !== lifecycleId
                || peer.revision !== revision) return false;
            if (peer?.pc?.remoteDescription) {
                try { await peer.pc.addIceCandidate(candidate); return true; } catch { return false; }
            }
            this._queueIce(
                host.descriptor,
                event.signer,
                payload.inputGeneration,
                payload.negotiationId,
                lifecycleId,
                candidate
            );
            return true;
        }
        const viewer = this.viewers.get(payload.shareId);
        if (viewer
            && event.signer === viewer.ownerKey
            && this._matches(payload, viewer)
            && payload.inputGeneration === viewer.inputGeneration
            && payload.negotiationId === viewer.negotiationId) {
            if (viewer.pc?.remoteDescription) {
                if (viewer.peerRevision !== revision
                    || viewer.peerNegotiationId !== payload.negotiationId
                    || viewer.peerLifecycleId !== lifecycleId) return false;
                try { await viewer.pc.addIceCandidate(candidate); return true; } catch { return false; }
            }
            if (!this._acceptViewerLifecycle(viewer, payload)) return false;
            this._queueIce(
                viewer.descriptor,
                viewer.ownerKey,
                viewer.inputGeneration,
                viewer.negotiationId,
                lifecycleId,
                candidate
            );
            return true;
        }
        return false;
    }

    _queueIce(
        descriptor,
        publicKey,
        inputGeneration,
        negotiationId,
        lifecycleId,
        candidate
    ) {
        const routePrefix = `${descriptor.shareId}:${descriptor.generation}:${publicKey}:` +
            `${inputGeneration}:${negotiationId}:`;
        const key = this._iceKey(
            descriptor,
            publicKey,
            inputGeneration,
            negotiationId,
            lifecycleId
        );
        // A negotiation may bind to only one host lifecycle. Bound pre-offer
        // candidate memory even when delayed epochs race for the same request.
        for (const pendingKey of this.pendingIce.keys()) {
            if (pendingKey !== key && pendingKey.startsWith(routePrefix)) {
                this.pendingIce.delete(pendingKey);
            }
        }
        const queue = this.pendingIce.get(key) || [];
        if (queue.length < SHARED_BROWSER_SIGNAL_LIMITS.maxPendingIceCandidates) {
            queue.push(candidate);
        }
        this.pendingIce.set(key, queue);
    }

    async _drainIce(
        descriptor,
        publicKey,
        inputGeneration,
        negotiationId,
        lifecycleId,
        pc
    ) {
        const key = this._iceKey(
            descriptor,
            publicKey,
            inputGeneration,
            negotiationId,
            lifecycleId
        );
        const queue = this.pendingIce.get(key) || [];
        this.pendingIce.delete(key);
        for (const candidate of queue) {
            try { await pc.addIceCandidate(candidate); } catch { /* stale route */ }
        }
    }

    async _onState(event) {
        if (!this._validEvent(event)) return false;
        const payload = event.payload;
        const viewer = this.viewers.get(payload?.shareId);
        const revision = normalizeLifecycleRevision(payload?.revision);
        const lifecycleId = payload?.lifecycleId;
        if (!viewer
            || event.signer !== viewer.ownerKey
            || !this._matches(payload, viewer)
            || payload.inputGeneration !== viewer.inputGeneration
            || !revision
            || !isSharedBrowserOpaqueId(lifecycleId)
            || (payload.negotiationId != null
                && !isSharedBrowserOpaqueId(payload.negotiationId))) return false;
        if (!this._acceptViewerLifecycle(viewer, payload)
            || revision < (viewer.revision || 0)) return false;
        if (viewer.retryTimer) {
            clearTimeout(viewer.retryTimer);
            this.timers.delete(viewer.retryTimer);
            viewer.retryTimer = null;
        }
        if (payload.negotiationId === viewer.probeNegotiationId) {
            viewer.probeNegotiationId = null;
        }
        viewer.revision = revision;
        viewer.resumeOnOwnerJoin = false;
        viewer.sharing = payload.sharing !== false;
        viewer.retryMs = viewer.sharing
            ? 1_500
            : VIEWER_PAUSED_PROBE_INTERVAL_MS;
        viewer.allowControl = payload.allowControl === true;
        viewer.controller.setState({
            sharing: viewer.sharing,
            allowControl: viewer.allowControl,
            status: payload.status || (viewer.sharing ? 'Live' : 'Sharing paused')
        });
        const peerSupersedesReconnect = payload.reconnect === true
            && viewer.pc
            && viewer.peerLifecycleId === lifecycleId
            && Number(viewer.peerRevision) >= revision;
        const reconnectAlreadyApplied = payload.reconnect === true
            && viewer.reconnectLifecycleId === lifecycleId
            && Number(viewer.reconnectRevision) >= revision;
        const shouldReconnect = payload.reconnect === true
            && !peerSupersedesReconnect
            && !reconnectAlreadyApplied;
        if (payload.reconnect === true
            && (shouldReconnect || peerSupersedesReconnect)) {
            viewer.reconnectLifecycleId = lifecycleId;
            viewer.reconnectRevision = revision;
        }
        if (!viewer.sharing) {
            this._closeViewerPeer(viewer, { invalidateNegotiation: true });
            // The host may clear its bounded subscriber set while disabled.
            // Keep one exponentially backed-off paused probe alive so the same
            // colocated viewer can re-establish a slot after owner re-enable
            // without requiring a network disconnect/rejoin.
            if (payload.reconnect === true) {
                this._scheduleViewerRetry(viewer, { allowPaused: true });
            }
        }
        else if (shouldReconnect) {
            if (viewer.retryTimer) {
                clearTimeout(viewer.retryTimer);
                this.timers.delete(viewer.retryTimer);
                viewer.retryTimer = null;
            }
            this._closeViewerPeer(viewer, { invalidateNegotiation: true });
            viewer.requestedAt = 0;
            viewer.retryMs = 1_500;
            this._requestViewer(viewer);
        } else if (!viewer.pc) {
            this._scheduleViewerRetry(viewer);
        }
        return true;
    }

    async _onInput(event) {
        if (!this._validEvent(event)) return false;
        const payload = event.payload;
        const host = this.hosts.get(payload?.shareId);
        const peer = host?.peers.get(event.signer);
        if (!host
            || !this._matches(payload, host)
            || payload.actor !== event.signer
            || payload.lifecycleId !== this._hostLifecycleId(host)
            || !isSharedBrowserOpaqueId(payload.negotiationId)
            || payload.negotiationId !== host.negotiations?.get(event.signer)
            || payload.negotiationId !== peer?.negotiationId
            || payload.lifecycleId !== peer?.lifecycleId
            || payload.inputGeneration !== host.inputGenerations?.get(event.signer)) return false;
        if (!host.inputSequences) host.inputSequences = new Map();
        const receivedSequence = Number(payload.sequence);
        const previousSequence = Number(host.inputSequences.get(event.signer)) || 0;
        if (!Number.isSafeInteger(receivedSequence)
            || receivedSequence <= previousSequence) return false;
        const parsed = host.inputGate.accept(payload, {
            shareId: host.descriptor.shareId,
            generation: host.descriptor.generation,
            actor: event.signer,
            inputGeneration: payload.inputGeneration
        });
        if (parsed.valid) host.inputSequences.set(event.signer, parsed.sequence);
        // Consume ordering before consulting the mutable authorization flags.
        // An input that arrived while control was being revoked must not become
        // replayable if control is granted again inside the freshness window.
        if (!parsed.valid
            || !this._controls(host, event.signer)
            || !this._canView(event.signer, host)
            || !host.surfaceId) return false;
        const result = await this.bridge?.dispatchSharedInput?.(
            host.surfaceId,
            host.descriptor.shareId,
            host.descriptor.generation,
            {
                shareId: host.descriptor.shareId,
                generation: host.descriptor.generation,
                actor: event.signer,
                inputGeneration: payload.inputGeneration,
                sequence: parsed.sequence,
                input: parsed.input
            }
        );
        return result?.accepted === true;
    }

    _queueViewerInput(shareId, input, expected = null) {
        const viewer = this.viewers.get(shareId);
        if (!viewer
            || (expected && viewer !== expected)
            || !viewer.allowControl
            || !viewer.sharing
            || viewer.mediaReady !== true
            || !isSharedBrowserOpaqueId(viewer.negotiationId)
            || !isSharedBrowserOpaqueId(viewer.lifecycleId)) return false;
        const actor = this._currentKey();
        if (!isSharedBrowserActorId(actor)) return false;
        const lifecycleId = viewer.lifecycleId;
        const negotiationId = viewer.negotiationId;
        viewer.sendChain = viewer.sendChain
            .catch(() => {})
            .then(async () => {
                if (this.viewers.get(shareId) !== viewer
                    || !viewer.allowControl
                    || viewer.negotiationId !== negotiationId
                    || viewer.lifecycleId !== lifecycleId) return false;
                const sequence = ++viewer.sequence;
                return await this._send(viewer.ownerKey, this.signals.input, {
                    ...viewer.descriptor,
                    actor,
                    inputGeneration: viewer.inputGeneration,
                    negotiationId,
                    lifecycleId,
                    sequence,
                    input
                });
            });
        return true;
    }

    async _sendHostState(host, publicKey, status, overrides = {}) {
        const inputGeneration = host.inputGenerations?.get(publicKey);
        if (!isSharedBrowserOpaqueId(inputGeneration)) return false;
        const negotiationId = host.negotiations?.get(publicKey);
        return await this._sendHostStateRecord(
            host,
            publicKey,
            { inputGeneration, negotiationId },
            status,
            overrides
        );
    }

    async _sendHostStateRecord(
        host,
        publicKey,
        { inputGeneration, negotiationId } = {},
        status,
        overrides = {}
    ) {
        if (!isSharedBrowserActorId(publicKey)
            || !isSharedBrowserOpaqueId(inputGeneration)) return false;
        return await this._send(publicKey, this.signals.state, {
            ...host.descriptor,
            inputGeneration,
            lifecycleId: this._hostLifecycleId(host),
            ...(isSharedBrowserOpaqueId(negotiationId) ? { negotiationId } : {}),
            revision: this._hostRevision(host),
            sharing: host.shareEnabled,
            allowControl: this._controls(host, publicKey),
            status,
            ...overrides
        });
    }

    async _broadcastHostState(host, status, overrides = {}) {
        const viewers = host.viewers || new Set(host.peers.keys());
        await Promise.allSettled([...viewers].map(
            (publicKey) => this._sendHostState(host, publicKey, status, overrides)
        ));
    }

    async _broadcastSuspendedHostState(host, subscribers, status, overrides = {}) {
        const records = subscribers instanceof Map
            ? subscribers
            : host.suspendedSubscribers;
        if (!records?.size) return;
        await Promise.allSettled([...records].map(([publicKey, subscriber]) => (
            host.viewers?.has(publicKey)
                ? false
                : this._sendHostStateRecord(
                    host,
                    publicKey,
                    subscriber,
                    status,
                    overrides
                )
        )));
    }

    _onLeave(event) {
        if (!this._validEvent(event)) return false;
        const payload = event.payload;
        const host = this.hosts.get(payload?.shareId);
        const inputGeneration = payload?.inputGeneration;
        const lifecycleMatches = isSharedBrowserOpaqueId(payload?.lifecycleId)
            && payload.lifecycleId === this._hostLifecycleId(host);
        const pendingNegotiationMatches = payload?.lifecycleId == null
            && isSharedBrowserOpaqueId(payload?.negotiationId)
            && host?.negotiations?.get(event.signer) === payload.negotiationId;
        // Signing is asynchronous. During suspend, an owner's leave can arrive
        // before the viewer request that minted its negotiation. Retire that
        // input generation even when there is no current host-side record yet,
        // so the delayed request cannot consume a bounded viewer slot.
        const preRequestRetirement = payload?.lifecycleId == null
            && isSharedBrowserOpaqueId(payload?.negotiationId);
        if (!host
            || !this._matches(payload, host)
            || !isSharedBrowserOpaqueId(inputGeneration)
            || (!lifecycleMatches && !pendingNegotiationMatches && !preRequestRetirement)) {
            return false;
        }
        this._retireHostInputGeneration(host, event.signer, inputGeneration);
        const closesCurrent = host.inputGenerations?.get(event.signer) === inputGeneration
            && (lifecycleMatches || pendingNegotiationMatches);
        if (closesCurrent) {
            this._forgetHostViewer(host, event.signer);
            return true;
        }
        // A leave that beats its request is accepted as a nonce tombstone. A
        // delayed leave from an older established generation is ignored after
        // recording that old nonce and cannot close the current successor.
        return preRequestRetirement && !lifecycleMatches;
    }

    _onPeerLeft(peer) {
        const publicKey = peer?.publicKey;
        if (!publicKey) return;
        for (const host of this.hosts.values()) {
            this._forgetHostViewer(host, publicKey);
        }
        for (const viewer of this.viewers.values()) {
            if (viewer.ownerKey !== publicKey) continue;
            if (viewer.retryTimer) {
                clearTimeout(viewer.retryTimer);
                this.timers.delete(viewer.retryTimer);
                viewer.retryTimer = null;
            }
            viewer.resumeOnOwnerJoin = viewer.sharing === true;
            viewer.sharing = false;
            viewer.allowControl = false;
            this._closeViewerPeer(viewer, { invalidateNegotiation: true });
            viewer.controller.setState({ status: 'Owner left', sharing: false });
        }
    }

    _onPeerJoined(peer) {
        if (!peer?.publicKey) return;
        for (const viewer of this.viewers.values()) {
            if (viewer.ownerKey !== peer.publicKey) continue;
            if (viewer.resumeOnOwnerJoin) {
                viewer.resumeOnOwnerJoin = false;
                viewer.sharing = true;
                viewer.allowControl = false;
            }
            if (!viewer.sharing
                && isSharedBrowserOpaqueId(viewer.probeNegotiationId)) continue;
            if (viewer.retryTimer) {
                clearTimeout(viewer.retryTimer);
                this.timers.delete(viewer.retryTimer);
                viewer.retryTimer = null;
            }
            viewer.requestedAt = 0;
            viewer.retryMs = 1_500;
            this._requestViewer(viewer, { allowPaused: !viewer.sharing });
        }
    }

    _closeHostPeer(host, publicKey, expectedPeer = null) {
        const peer = host.peers.get(publicKey);
        if (!peer || (expectedPeer && peer !== expectedPeer)) {
            if (expectedPeer) {
                try { expectedPeer.pc.close(); } catch { /* stale peer */ }
            }
            return false;
        }
        host.peers.delete(publicKey);
        try { peer.pc.close(); } catch { /* already closed */ }
        this.pendingIce.delete(this._iceKey(
            host.descriptor,
            publicKey,
            peer.inputGeneration,
            peer.negotiationId,
            peer.lifecycleId
        ));
        return true;
    }

    _closeHostPeers(host) {
        for (const publicKey of [...host.peers.keys()]) this._closeHostPeer(host, publicKey);
    }

    _closeViewerPeer(viewer, {
        clearIce = true,
        expectedPc = null,
        invalidateNegotiation = false
    } = {}) {
        const pc = viewer.pc;
        if (expectedPc && pc !== expectedPc) {
            try { expectedPc.close(); } catch { /* stale peer */ }
            return false;
        }
        viewer.pc = null;
        viewer.peerRevision = null;
        viewer.peerNegotiationId = null;
        viewer.peerLifecycleId = null;
        viewer.mediaReady = false;
        if (invalidateNegotiation) {
            viewer.negotiationId = null;
            viewer.negotiationLifecycleId = null;
            viewer.probeNegotiationId = null;
        }
        if (pc) {
            try { pc.close(); } catch { /* already closed */ }
        }
        viewer.controller.setStream(null);
        if (clearIce) {
            this._clearPendingIceRoute(viewer.descriptor, viewer.ownerKey);
        }
        return true;
    }

    suspend() {
        if (this.destroyed || this.suspended) return false;
        // Tell every remote owner to retire this viewer's current generation
        // before outbound signaling is blocked. Rotate immediately so a resume
        // request cannot be confused with an in-flight pre-suspend request.
        for (const viewer of this.viewers.values()) {
            this._sendViewerLeave(viewer);
            viewer.inputGeneration = randomOpaqueId();
            viewer.sequence = 0;
            viewer.sendChain = Promise.resolve();
        }
        this.suspended = true;
        for (const [event, handler] of Object.entries(this.handlers || {})) {
            this.boundNetwork?.off?.(event, handler);
        }
        this.boundNetwork = null;
        clearInterval(this.revalidateTimer);
        this.revalidateTimer = null;
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        for (const host of this.hosts.values()) {
            this._rememberSuspendedHostSubscribers(host);
            this._closeHostPeers(host);
            this._stopCapture(host);
            // Leave/peer-left events are intentionally unbound while suspended.
            // Forget subscriptions now so a viewer that departs during the
            // disabled interval cannot occupy a bounded slot forever. Still
            // eligible viewers establish fresh nonces when they request again.
            for (const publicKey of [...(host.viewers || [])]) {
                this._forgetHostViewer(host, publicKey, { preserveSuspended: true });
            }
        }
        for (const viewer of this.viewers.values()) {
            viewer.resumeAfterSuspend = viewer.sharing === true;
            viewer.retryTimer = null;
            this._closeViewerPeer(viewer, { invalidateNegotiation: true });
            viewer.controller.setState({
                sharing: false,
                allowControl: false,
                status: 'Screen sharing is disabled locally'
            });
        }
        this.pendingIce.clear();
        this.signalRates.clear();
        return true;
    }

    resume() {
        if (this.destroyed || !this.suspended) return false;
        this.suspended = false;
        for (const viewer of this.viewers.values()) {
            if (viewer.resumeAfterSuspend) viewer.sharing = true;
            viewer.resumeAfterSuspend = false;
            viewer.requestedAt = 0;
            viewer.retryMs = 1_500;
        }
        this.rebindNetwork();
        this.revalidateTimer = setInterval(() => this._revalidateHosts(), 1_000);
        this.revalidateTimer?.unref?.();
        return true;
    }

    destroy(options = null) {
        if (this.destroyed) return;
        for (const [event, handler] of Object.entries(this.handlers || {})) {
            this.boundNetwork?.off?.(event, handler);
        }
        this.boundNetwork = null;
        this.handlers = null;
        this.suspended = false;
        clearInterval(this.revalidateTimer);
        this.revalidateTimer = null;
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        for (const shareId of [...this.viewers.keys()]) this.unregisterViewer(shareId);
        for (const shareId of [...this.hosts.keys()]) {
            this.unregisterHost(shareId, null, options);
        }
        // unregisterViewer/unregisterHost intentionally send their final leave,
        // stopped, or reconnect messages. Mark the manager dead only after
        // those outbound operations have been initiated.
        this.destroyed = true;
        this.pendingIce.clear();
        this.signalRates.clear();
    }
}

export function createSharedBrowserDescriptor(randomUUID = globalThis.crypto?.randomUUID) {
    if (typeof randomUUID !== 'function') throw new Error('Secure random browser sharing ids are unavailable');
    // UUID hyphens are inside the accepted opaque-id alphabet. Two independent
    // values separate the persistent share identity from one live generation.
    return sharedBrowserParams({
        shareId: randomUUID.call(globalThis.crypto).replaceAll('-', '_'),
        generation: randomUUID.call(globalThis.crypto).replaceAll('-', '_')
    });
}
