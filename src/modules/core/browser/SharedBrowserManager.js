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

const RTC_CONFIG = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ]
};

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

/**
 * A foreign shared panel is only a media sink and an input source. It never
 * creates a guest, receives a URL, or gets a partition/surface identifier.
 */
export function buildSharedBrowserViewer(
    descriptor,
    doc = globalThis.document,
    { onInput = null } = {}
) {
    const parsed = parseSharedBrowserParams(descriptor);
    if (!parsed) throw new Error('Shared browser descriptor is invalid');

    const container = doc.createElement('div');
    container.tabIndex = 0;
    container.setAttribute('role', 'application');
    container.setAttribute('aria-label', 'Shared browser');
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
    control.textContent = 'View only';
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
    video.style.cssText = 'display:block;width:100%;height:100%;object-fit:fill;background:#05070a;';
    const empty = doc.createElement('div');
    empty.textContent = 'Waiting for the owner to share this browser…';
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
            empty.style.display = stream ? 'none' : 'flex';
            status.textContent = stream ? 'Live' : (sharing ? 'Connecting…' : 'Sharing paused');
            if (stream) void video.play?.().catch?.(() => {
                status.textContent = 'Live — click once to hear audio';
            });
        },
        setState(next = {}) {
            if (destroyed) return;
            if (typeof next.sharing === 'boolean') sharing = next.sharing;
            if (typeof next.allowControl === 'boolean') allowControl = next.allowControl;
            live.textContent = sharing ? '● SHARED' : '● PAUSED';
            live.style.color = sharing ? '#5ee7a0' : '#f5b85c';
            control.textContent = allowControl ? 'Control allowed' : 'View only';
            control.style.color = allowControl ? '#a78bfa' : '#cfd8e3';
            video.style.cursor = allowControl ? 'pointer' : 'default';
            if (typeof next.status === 'string' && next.status) status.textContent = next.status;
            if (!sharing) {
                video.srcObject = null;
                empty.style.display = 'flex';
                empty.textContent = 'The owner paused browser sharing.';
            } else {
                empty.textContent = 'Waiting for the owner to share this browser…';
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
        RTCPeerConnection = globalThis.RTCPeerConnection
    } = {}) {
        this.grid = grid;
        this.bridge = bridge;
        this.document = document;
        this.mediaDevices = mediaDevices;
        this.RTCPeerConnection = RTCPeerConnection;
        this.hosts = new Map();
        this.viewers = new Map();
        this.pendingIce = new Map();
        this.signalRates = new Map();
        this.timers = new Set();
        this.revalidateTimer = null;
        this.boundNetwork = null;
        this.destroyed = false;
    }

    start() {
        this.handlers = {
            [SHARED_BROWSER_SIGNAL.request]: (event) => this._onRequest(event),
            [SHARED_BROWSER_SIGNAL.offer]: (event) => this._onOffer(event),
            [SHARED_BROWSER_SIGNAL.answer]: (event) => this._onAnswer(event),
            [SHARED_BROWSER_SIGNAL.ice]: (event) => this._onIce(event),
            [SHARED_BROWSER_SIGNAL.state]: (event) => this._onState(event),
            [SHARED_BROWSER_SIGNAL.input]: (event) => this._onInput(event),
            [SHARED_BROWSER_SIGNAL.leave]: (event) => this._onLeave(event),
            'peer-left': (peer) => this._onPeerLeft(peer),
            'peer-joined': (peer) => this._onPeerJoined(peer),
            'connected': () => {
                for (const viewer of this.viewers.values()) this._requestViewer(viewer);
            }
        };
        const bound = this.rebindNetwork();
        this.revalidateTimer = setInterval(() => this._revalidateHosts(), 1_000);
        this.revalidateTimer?.unref?.();
        return bound;
    }

    rebindNetwork() {
        if (this.destroyed || !this.handlers) return false;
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
        for (const viewer of this.viewers.values()) this._requestViewer(viewer);
        return true;
    }

    _network() {
        return this.grid.modules.get('core.network')?.api;
    }

    _currentKey() {
        return this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
    }

    _send(publicKey, type, payload) {
        return this._network()?.sendSignedToPublicKey?.(publicKey, type, payload);
    }

    _validEvent(event) {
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
        const maximum = type === SHARED_BROWSER_SIGNAL.offer
            ? limits.maxOffersPerWindow
            : type === SHARED_BROWSER_SIGNAL.answer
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

    _forgetHostViewer(host, publicKey) {
        this._closeHostPeer(host, publicKey);
        host.viewers?.delete(publicKey);
        host.requestAt?.delete(publicKey);
        host.requestSignedAt?.delete(publicKey);
        host.inputGenerations?.delete(publicKey);
        host.inputGate?.forget?.(publicKey);
        if ((host.viewers?.size || 0) === 0 && host.peers.size === 0) {
            this._stopCapture(host);
        }
    }

    _revalidateHosts() {
        if (this.destroyed) return;
        for (const host of this.hosts.values()) {
            for (const publicKey of [...(host.viewers || [])]) {
                if (this._canView(publicKey, host, { requireSharing: false })) continue;
                this._forgetHostViewer(host, publicKey);
            }
        }
    }

    registerHost(descriptor, content, { entityId = null } = {}) {
        const parsed = parseSharedBrowserParams(descriptor);
        if (!parsed || !content) return null;
        this.unregisterHost(parsed.shareId);
        const host = {
            descriptor: parsed,
            content,
            entityId,
            shareEnabled: true,
            allowControl: false,
            surfaceId: content._gridBrowserPanel?.activeSurfaceId || null,
            captureSurfaceId: null,
            stream: null,
            capturePromise: null,
            peers: new Map(),
            viewers: new Set(),
            requestAt: new Map(),
            requestSignedAt: new Map(),
            inputGenerations: new Map(),
            inputGate: createSharedBrowserInputGate()
        };
        this.hosts.set(parsed.shareId, host);
        return host;
    }

    setHostEntity(shareId, entityId) {
        const host = this.hosts.get(shareId);
        if (!host) return false;
        host.entityId = entityId || null;
        if (!host.entityId) {
            void this._broadcastHostState(host, 'Shared browser left the world', {
                sharing: false
            });
            this._closeHostPeers(host);
            this._stopCapture(host);
        }
        return true;
    }

    async setHostSurface(shareId, surfaceId) {
        const host = this.hosts.get(shareId);
        if (!host || host.surfaceId === surfaceId) return false;
        host.surfaceId = surfaceId || null;
        if (!host.stream) return true;
        if (!host.surfaceId) {
            this._stopCapture(host);
            this._closeHostPeers(host);
            await this._broadcastHostState(host, 'Shared page unavailable');
            return true;
        }
        try {
            const replacement = await this._captureHost(host, { replace: true });
            if (replacement) return true;
        } catch (error) {
            console.warn('[Browser] Could not switch the shared capture:', error?.message || error);
        }
        // Never leave peers watching the previous tab after the owner's active
        // tab has changed. If the replacement cannot be captured, stop at the
        // boundary and let viewers reconnect to the right surface later.
        this._stopCapture(host);
        this._closeHostPeers(host);
        await this._broadcastHostState(host, 'Capture unavailable — reconnecting…');
        return true;
    }

    async setHostShareEnabled(shareId, enabled) {
        const host = this.hosts.get(shareId);
        if (!host) return false;
        const next = enabled === true;
        if (host.shareEnabled === next) return true;
        host.shareEnabled = next;
        if (!next) {
            host.allowControl = false;
            await this._broadcastHostState(host, 'Sharing paused');
            this._closeHostPeers(host);
            this._stopCapture(host);
        } else {
            await this._broadcastHostState(host, 'Sharing resumed');
        }
        return true;
    }

    async setHostControl(shareId, enabled) {
        const host = this.hosts.get(shareId);
        if (!host || !host.shareEnabled) return false;
        host.allowControl = enabled === true;
        await this._broadcastHostState(
            host,
            host.allowControl ? 'Remote control allowed' : 'View only'
        );
        return true;
    }

    unregisterHost(shareId) {
        const host = this.hosts.get(shareId);
        if (!host) return false;
        this.hosts.delete(shareId);
        void this._broadcastHostState(host, 'Owner stopped sharing', { sharing: false });
        this._closeHostPeers(host);
        this._stopCapture(host);
        host.inputGate.clear();
        return true;
    }

    createViewer(descriptor, ownerKey, { entityId = null } = {}) {
        const parsed = parseSharedBrowserParams(descriptor);
        if (!parsed || !isSharedBrowserActorId(ownerKey)) return null;
        this.unregisterViewer(parsed.shareId);
        const controller = buildSharedBrowserViewer(parsed, this.document, {
            onInput: (input) => this._queueViewerInput(parsed.shareId, input)
        });
        const viewer = {
            descriptor: parsed,
            ownerKey,
            entityId,
            controller,
            pc: null,
            sequence: 0,
            inputGeneration: randomOpaqueId(),
            sendChain: Promise.resolve(),
            requestedAt: 0,
            retryMs: 1_500,
            retryTimer: null,
            allowControl: false,
            sharing: true
        };
        this.viewers.set(parsed.shareId, viewer);
        this._requestViewer(viewer);
        return controller.element;
    }

    unregisterViewer(shareId) {
        const viewer = this.viewers.get(shareId);
        if (!viewer) return false;
        this.viewers.delete(shareId);
        if (viewer.retryTimer) {
            clearTimeout(viewer.retryTimer);
            this.timers.delete(viewer.retryTimer);
            viewer.retryTimer = null;
        }
        void this._send(viewer.ownerKey, SHARED_BROWSER_SIGNAL.leave, {
            ...viewer.descriptor
        });
        this._closeViewerPeer(viewer);
        viewer.controller.destroy();
        return true;
    }

    _requestViewer(viewer) {
        if (this.destroyed
            || !viewer.sharing
            || this.viewers.get(viewer.descriptor.shareId) !== viewer) return;
        const now = Date.now();
        if (now - viewer.requestedAt < 1_000) return;
        viewer.requestedAt = now;
        viewer.controller.setState({ status: 'Requesting live view…' });
        void Promise.resolve(this._send(viewer.ownerKey, SHARED_BROWSER_SIGNAL.request, {
            ...viewer.descriptor,
            inputGeneration: viewer.inputGeneration
        })).then((sent) => {
            if (!sent) viewer.controller.setState({ status: 'Waiting for the owner…' });
        }).catch(() => {
            viewer.controller.setState({ status: 'Waiting for the owner…' });
        }).finally(() => this._scheduleViewerRetry(viewer));
    }

    _scheduleViewerRetry(viewer) {
        if (this.destroyed
            || !viewer.sharing
            || this.viewers.get(viewer.descriptor.shareId) !== viewer) return;
        if (viewer.retryTimer) return;
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            if (viewer.retryTimer === timer) viewer.retryTimer = null;
            if (viewer.pc) return;
            this._requestViewer(viewer);
        }, viewer.retryMs);
        this.timers.add(timer);
        viewer.retryTimer = timer;
        viewer.retryMs = Math.min(15_000, viewer.retryMs * 2);
    }

    async _captureHost(host, { replace = false } = {}) {
        if (!host.shareEnabled || !host.surfaceId) return null;
        if (!replace && host.stream && host.captureSurfaceId === host.surfaceId) return host.stream;
        if (host.capturePromise) return host.capturePromise;
        const surfaceId = host.surfaceId;
        const attempt = (async () => {
            const prepared = await this.bridge?.prepareCapture?.(
                surfaceId,
                host.descriptor.shareId,
                host.descriptor.generation
            );
            if (!prepared?.prepared) throw new Error('The shared page is not ready to capture');
            if (typeof this.mediaDevices?.getDisplayMedia !== 'function') {
                throw new Error('Live browser capture is unavailable');
            }
            const stream = await this.mediaDevices.getDisplayMedia({
                video: { frameRate: { ideal: 20, max: 30 } },
                audio: true
            });
            if (this.hosts.get(host.descriptor.shareId) !== host
                || host.surfaceId !== surfaceId
                || !host.shareEnabled) {
                stream.getTracks?.().forEach((track) => track.stop());
                return null;
            }
            const previous = host.stream;
            host.stream = stream;
            host.captureSurfaceId = surfaceId;
            for (const track of stream.getTracks?.() || []) {
                track.addEventListener?.('ended', () => {
                    if (host.stream !== stream) return;
                    this._stopCapture(host);
                    void this._broadcastHostState(
                        host,
                        'Capture interrupted — reconnecting…',
                        { sharing: host.shareEnabled }
                    );
                    this._closeHostPeers(host);
                }, { once: true });
            }
            if (previous && previous !== stream) {
                await this._replaceHostTracks(host, stream);
                previous.getTracks?.().forEach((track) => track.stop());
            }
            return stream;
        })();
        host.capturePromise = attempt;
        try {
            return await attempt;
        } finally {
            if (host.capturePromise === attempt) host.capturePromise = null;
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
        stream?.getTracks?.().forEach((track) => track.stop());
    }

    _makePeerConnection({ publicKey, descriptor, onTrack = null }) {
        if (typeof this.RTCPeerConnection !== 'function') {
            throw new Error('WebRTC is unavailable');
        }
        const pc = new this.RTCPeerConnection(RTC_CONFIG);
        pc.onicecandidate = (event) => {
            if (!event.candidate) return;
            const candidate = normalizeSharedBrowserIceCandidate(
                typeof event.candidate.toJSON === 'function'
                    ? event.candidate.toJSON()
                    : event.candidate
            );
            if (!candidate) return;
            void this._send(publicKey, SHARED_BROWSER_SIGNAL.ice, {
                ...descriptor,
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
        if (!isSharedBrowserOpaqueId(payload.inputGeneration)) return false;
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
        }
        host.viewers.add(event.signer);
        if (!host.shareEnabled) {
            await this._sendHostState(host, event.signer, 'Sharing paused', { sharing: false });
            return false;
        }
        try {
            const stream = await this._captureHost(host);
            if (!stream
                || !host.viewers.has(event.signer)
                || !this._canView(event.signer, host)) return false;
            this._closeHostPeer(host, event.signer);
            const pc = this._makePeerConnection({
                publicKey: event.signer,
                descriptor: host.descriptor
            });
            host.peers.set(event.signer, { pc, peerId: event.fromPeerId });
            pc.onconnectionstatechange = () => {
                if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
                    this._closeHostPeer(host, event.signer);
                }
            };
            for (const track of stream.getTracks?.() || []) pc.addTrack(track, stream);
            await this._drainIce(host.descriptor, event.signer, pc);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await this._send(event.signer, SHARED_BROWSER_SIGNAL.offer, {
                ...host.descriptor,
                sdp: offer.sdp,
                sharing: host.shareEnabled,
                allowControl: host.allowControl
            });
            await this._sendHostState(host, event.signer, 'Live');
            return true;
        } catch (error) {
            console.warn('[Browser] Could not start shared browser stream:', error?.message || error);
            await this._sendHostState(host, event.signer, 'Capture unavailable', {
                sharing: host.shareEnabled
            });
            return false;
        }
    }

    async _onOffer(event) {
        if (!this._validEvent(event)
            || !this._acceptSignalRate(event, SHARED_BROWSER_SIGNAL.offer)) return false;
        const payload = event.payload;
        const sdp = normalizeSharedBrowserSdp(payload?.sdp);
        if (!sdp) return false;
        const viewer = this.viewers.get(payload?.shareId);
        if (!viewer || event.signer !== viewer.ownerKey || !this._matches(payload, viewer)) return false;
        try {
            if (viewer.retryTimer) {
                clearTimeout(viewer.retryTimer);
                this.timers.delete(viewer.retryTimer);
                viewer.retryTimer = null;
            }
            viewer.retryMs = 1_500;
            this._closeViewerPeer(viewer, { clearIce: false });
            const pc = this._makePeerConnection({
                publicKey: viewer.ownerKey,
                descriptor: viewer.descriptor,
                onTrack: (trackEvent) => {
                    const stream = trackEvent.streams?.[0]
                        || (typeof MediaStream === 'function' ? new MediaStream([trackEvent.track]) : null);
                    if (stream) viewer.controller.setStream(stream);
                }
            });
            viewer.pc = pc;
            pc.onconnectionstatechange = () => {
                if (pc.connectionState !== 'failed' && pc.connectionState !== 'closed') return;
                if (viewer.pc === pc) this._closeViewerPeer(viewer);
                this._scheduleViewerRetry(viewer);
            };
            viewer.sharing = payload.sharing !== false;
            viewer.allowControl = payload.allowControl === true;
            viewer.controller.setState({
                sharing: viewer.sharing,
                allowControl: viewer.allowControl,
                status: 'Connecting media…'
            });
            await pc.setRemoteDescription({ type: 'offer', sdp });
            await this._drainIce(viewer.descriptor, viewer.ownerKey, pc);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await this._send(viewer.ownerKey, SHARED_BROWSER_SIGNAL.answer, {
                ...viewer.descriptor,
                sdp: answer.sdp
            });
            return true;
        } catch (error) {
            viewer.controller.setState({ status: 'Could not connect — retrying…' });
            this._closeViewerPeer(viewer);
            this._scheduleViewerRetry(viewer);
            return false;
        }
    }

    async _onAnswer(event) {
        if (!this._validEvent(event)
            || !this._acceptSignalRate(event, SHARED_BROWSER_SIGNAL.answer)) return false;
        const payload = event.payload;
        const sdp = normalizeSharedBrowserSdp(payload?.sdp);
        if (!sdp) return false;
        const host = this.hosts.get(payload?.shareId);
        const peer = host?.peers.get(event.signer);
        if (!host
            || !peer
            || !host.shareEnabled
            || !this._matches(payload, host)
            || !this._canView(event.signer, host)) return false;
        try {
            await peer.pc.setRemoteDescription({ type: 'answer', sdp });
            await this._drainIce(host.descriptor, event.signer, peer.pc);
            return true;
        } catch {
            this._closeHostPeer(host, event.signer);
            return false;
        }
    }

    _iceKey(descriptor, publicKey) {
        return `${descriptor.shareId}:${descriptor.generation}:${publicKey}`;
    }

    async _onIce(event) {
        if (!this._validEvent(event)
            || !this._acceptSignalRate(event, SHARED_BROWSER_SIGNAL.ice)) return false;
        const payload = event.payload;
        const candidate = normalizeSharedBrowserIceCandidate(payload?.candidate);
        if (!candidate) return false;
        const host = this.hosts.get(payload.shareId);
        if (host && this._matches(payload, host)) {
            if (!host.viewers?.has(event.signer)
                || !this._canView(event.signer, host, { requireSharing: false })) return false;
            const peer = host.peers.get(event.signer);
            if (peer?.pc?.remoteDescription) {
                try { await peer.pc.addIceCandidate(candidate); return true; } catch { return false; }
            }
            this._queueIce(host.descriptor, event.signer, candidate);
            return true;
        }
        const viewer = this.viewers.get(payload.shareId);
        if (viewer && event.signer === viewer.ownerKey && this._matches(payload, viewer)) {
            if (viewer.pc?.remoteDescription) {
                try { await viewer.pc.addIceCandidate(candidate); return true; } catch { return false; }
            }
            this._queueIce(viewer.descriptor, viewer.ownerKey, candidate);
            return true;
        }
        return false;
    }

    _queueIce(descriptor, publicKey, candidate) {
        const key = this._iceKey(descriptor, publicKey);
        const queue = this.pendingIce.get(key) || [];
        if (queue.length < SHARED_BROWSER_SIGNAL_LIMITS.maxPendingIceCandidates) {
            queue.push(candidate);
        }
        this.pendingIce.set(key, queue);
    }

    async _drainIce(descriptor, publicKey, pc) {
        const key = this._iceKey(descriptor, publicKey);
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
        if (!viewer || event.signer !== viewer.ownerKey || !this._matches(payload, viewer)) return false;
        viewer.sharing = payload.sharing !== false;
        viewer.allowControl = payload.allowControl === true;
        viewer.controller.setState({
            sharing: viewer.sharing,
            allowControl: viewer.allowControl,
            status: payload.status || (viewer.sharing ? 'Live' : 'Sharing paused')
        });
        if (!viewer.sharing) this._closeViewerPeer(viewer);
        else if (!viewer.pc) this._scheduleViewerRetry(viewer);
        return true;
    }

    async _onInput(event) {
        if (!this._validEvent(event)) return false;
        const payload = event.payload;
        const host = this.hosts.get(payload?.shareId);
        if (!host
            || !this._matches(payload, host)
            || payload.actor !== event.signer
            || payload.inputGeneration !== host.inputGenerations?.get(event.signer)) return false;
        const parsed = host.inputGate.accept(payload, {
            shareId: host.descriptor.shareId,
            generation: host.descriptor.generation,
            actor: event.signer,
            inputGeneration: payload.inputGeneration
        });
        // Consume ordering before consulting the mutable authorization flags.
        // An input that arrived while control was being revoked must not become
        // replayable if control is granted again inside the freshness window.
        if (!parsed.valid
            || !host.allowControl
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

    _queueViewerInput(shareId, input) {
        const viewer = this.viewers.get(shareId);
        if (!viewer?.allowControl || !viewer.sharing) return false;
        const actor = this._currentKey();
        if (!isSharedBrowserActorId(actor)) return false;
        viewer.sendChain = viewer.sendChain
            .catch(() => {})
            .then(async () => {
                if (this.viewers.get(shareId) !== viewer || !viewer.allowControl) return false;
                const sequence = ++viewer.sequence;
                return await this._send(viewer.ownerKey, SHARED_BROWSER_SIGNAL.input, {
                    ...viewer.descriptor,
                    actor,
                    inputGeneration: viewer.inputGeneration,
                    sequence,
                    input
                });
            });
        return true;
    }

    async _sendHostState(host, publicKey, status, overrides = {}) {
        return await this._send(publicKey, SHARED_BROWSER_SIGNAL.state, {
            ...host.descriptor,
            sharing: host.shareEnabled,
            allowControl: host.allowControl,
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

    _onLeave(event) {
        if (!this._validEvent(event)) return false;
        const payload = event.payload;
        const host = this.hosts.get(payload?.shareId);
        if (!host || !this._matches(payload, host)) return false;
        this._forgetHostViewer(host, event.signer);
        return true;
    }

    _onPeerLeft(peer) {
        const publicKey = peer?.publicKey;
        if (!publicKey) return;
        for (const host of this.hosts.values()) {
            this._forgetHostViewer(host, publicKey);
        }
        for (const viewer of this.viewers.values()) {
            if (viewer.ownerKey !== publicKey) continue;
            this._closeViewerPeer(viewer);
            viewer.controller.setState({ status: 'Owner left', sharing: false });
        }
    }

    _onPeerJoined(peer) {
        if (!peer?.publicKey) return;
        for (const viewer of this.viewers.values()) {
            if (viewer.ownerKey === peer.publicKey) this._requestViewer(viewer);
        }
    }

    _closeHostPeer(host, publicKey) {
        const peer = host.peers.get(publicKey);
        if (!peer) return false;
        host.peers.delete(publicKey);
        try { peer.pc.close(); } catch { /* already closed */ }
        this.pendingIce.delete(this._iceKey(host.descriptor, publicKey));
        return true;
    }

    _closeHostPeers(host) {
        for (const publicKey of [...host.peers.keys()]) this._closeHostPeer(host, publicKey);
    }

    _closeViewerPeer(viewer, { clearIce = true } = {}) {
        const pc = viewer.pc;
        viewer.pc = null;
        if (pc) {
            try { pc.close(); } catch { /* already closed */ }
        }
        viewer.controller.setStream(null);
        if (clearIce) {
            this.pendingIce.delete(this._iceKey(viewer.descriptor, viewer.ownerKey));
        }
    }

    destroy() {
        this.destroyed = true;
        for (const [event, handler] of Object.entries(this.handlers || {})) {
            this.boundNetwork?.off?.(event, handler);
        }
        this.boundNetwork = null;
        this.handlers = null;
        clearInterval(this.revalidateTimer);
        this.revalidateTimer = null;
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        for (const shareId of [...this.viewers.keys()]) this.unregisterViewer(shareId);
        for (const shareId of [...this.hosts.keys()]) this.unregisterHost(shareId);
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
