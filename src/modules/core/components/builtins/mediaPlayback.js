// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    createSharedPlaybackState,
    requestSharedPlaybackCommand,
    resolveSharedPlaybackState,
    sharedPlaybackClock,
    sharedPlaybackResolveNow,
    usesSharedPlayback,
    validateSharedPlaybackState
} from '../SharedPlaybackReplication.js';

function finiteNonNegative(value, fallback = 0) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
}

function finiteRate(value, fallback = 1) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= 0.1 && numeric <= 16
        ? numeric
        : fallback;
}

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readSeekSeconds(value, fallback = 0) {
    if (typeof value === 'number') return Number.isFinite(value)
        ? Math.max(0, value) : fallback;
    if (!isRecord(value)) return fallback;
    for (const key of ['time', 'seconds', 'currentTime', 'value']) {
        const number = Number(value[key]);
        if (Number.isFinite(number)) return Math.max(0, number);
    }
    return fallback;
}

function readBoolean(value, fallback = false) {
    if (typeof value === 'boolean') return value;
    if (!isRecord(value)) return fallback;
    for (const key of ['enabled', 'loop', 'value']) {
        if (typeof value[key] === 'boolean') return value[key];
    }
    return fallback;
}

function readRate(value, fallback = 1) {
    if (typeof value === 'number') return finiteRate(value, fallback);
    if (!isRecord(value)) return fallback;
    for (const key of ['rate', 'playbackRate', 'value']) {
        if (value[key] !== undefined) return finiteRate(value[key], fallback);
    }
    return fallback;
}

function safeAssetId(value) {
    return typeof value === 'string' ? value.slice(0, 256) : '';
}

/**
 * Return the serializable, time-based state consumed by component editor
 * playback controls. Playback position deliberately remains runtime-only: it
 * must not turn the component/property persistence path into a media clock.
 */
export function mediaPlaybackState(element) {
    if (!element) {
        return {
            available: false,
            currentTime: 0,
            duration: null,
            paused: true,
            ended: false
        };
    }
    const duration = Number(element.duration);
    return {
        available: true,
        currentTime: finiteNonNegative(element.currentTime),
        duration: Number.isFinite(duration) && duration >= 0 ? duration : null,
        paused: element.paused !== false,
        ended: element.ended === true
    };
}

function requestedSeekTime(value) {
    if (typeof value === 'number') return value;
    if (!value || typeof value !== 'object') return NaN;
    for (const key of ['time', 'seconds', 'currentTime', 'value']) {
        if (value[key] !== undefined) return Number(value[key]);
    }
    return NaN;
}

export function seekMediaElement(element, value) {
    if (!element) return false;
    const requested = requestedSeekTime(value);
    if (!Number.isFinite(requested)) return false;
    const duration = Number(element.duration);
    const maximum = Number.isFinite(duration) && duration >= 0 ? duration : Infinity;
    const time = Math.min(maximum, Math.max(0, requested));
    try {
        element.currentTime = time;
        return true;
    } catch {
        // Metadata or a seekable range may not be available yet.
        return false;
    }
}

export function validateSharedMediaPlaybackState(state) {
    return typeof state?.status === 'string'
        && ['playing', 'paused', 'stopped', 'ended'].includes(state.status)
        && state.playing === (state.status === 'playing')
        && typeof state.loop === 'boolean'
        && typeof state.assetId === 'string'
        && state.assetId.length <= 256
        && (state.visual === undefined
            || validateSharedPlaybackState(state.visual));
}

/**
 * Sparse, network-clock-aligned HTMLMediaElement transport shared by built-in
 * component media and ordinary file entities. It owns transient transport
 * only; authored volume, mute/output accessibility, asset selection, loop and
 * default rate remain in their existing persistence paths.
 */
export class SharedMediaPlaybackController {
    constructor(context, options = {}) {
        this.context = context;
        this.options = options;
        this.element = null;
        this.boundElement = null;
        this.desiredStatus = 'stopped';
        this.transportTime = 0;
        this.transportRate = this._authoredRate();
        this.transportLoop = this._authoredLoop();
        this.transportCycle = 0;
        this.transportRevision = 0;
        this.transportSampledAt = Date.now();
        this.transportClockSynchronized = false;
        this.transportClockId = '';
        this.pendingReplicatedState = null;
        this.lastReplicatedState = null;
        this.hasReplicatedState = false;
        this.replicationInitialized = false;
        this.appliedTransportRevision = null;
        this.appliedTransportStatus = null;
        this.applyGeneration = 0;
        this.playPending = null;
        this.localPlaybackBlocked = false;
        this.localConsentGestureUntil = 0;
        this.consentRetryHandler = null;
        this.destroyed = false;
        this._onEnded = () => this._handleEnded();
        this._onMetadata = () => this.retryPending();
    }

    _assetId() {
        return safeAssetId(this.options.getAssetId?.() || '');
    }

    _authoredRate() {
        return finiteRate(this.options.getRate?.(), 1);
    }

    _authoredLoop() {
        return this.options.getLoop?.() === true;
    }

    usesSharedPlayback() {
        return usesSharedPlayback(this.context, this.options.enabled?.() !== false);
    }

    async onReplicationRegistered({ restored = false } = {}) {
        if (this.destroyed || this.replicationInitialized) return false;
        this.replicationInitialized = true;
        if (!this.usesSharedPlayback()) return true;
        if (!this.context.replication.isAuthority()) {
            if (!restored && !this.hasReplicatedState) {
                this.desiredStatus = 'stopped';
                this._pauseElement({ reset: true });
                this.options.setStatus?.('ready', 'Awaiting synchronized media state');
            }
            return true;
        }
        if (!restored && this.options.shouldAutoplay?.() === true && this._assetId()) {
            await this.play();
        }
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            restored ? { preserveRevision: true } : {}
        );
        return true;
    }

    _setAnchor(time, clock = sharedPlaybackClock(this.context)) {
        this.transportTime = Math.max(0, Number(time) || 0);
        this.transportSampledAt = clock.now;
        this.transportClockSynchronized = clock.synchronized;
        this.transportClockId = clock.id || '';
    }

    _logicalState(clock = sharedPlaybackClock(this.context)) {
        const element = this._peekElement();
        const mediaTime = Number(element?.currentTime);
        const locallyPlaying = this.desiredStatus === 'playing'
            && Number.isFinite(mediaTime)
            && element?.paused === false;
        const baseTime = locallyPlaying ? Math.max(0, mediaTime) : this.transportTime;
        return resolveSharedPlaybackState(createSharedPlaybackState({
            enabled: true,
            time: baseTime,
            playing: this.desiredStatus === 'playing',
            direction: 1,
            rate: this.transportRate,
            sampledAt: locallyPlaying ? clock.now : this.transportSampledAt,
            clockSynchronized: locallyPlaying
                ? clock.synchronized : this.transportClockSynchronized,
            clockId: locallyPlaying ? clock.id : this.transportClockId,
            cycle: this.transportCycle,
            transportRevision: this.transportRevision
        }), {
            now: clock.now,
            duration: Number(element?.duration) || 0,
            mode: this.transportLoop ? 'loop' : 'once'
        });
    }

    captureReplicatedState() {
        const clock = sharedPlaybackClock(this.context);
        const logical = this._logicalState(clock);
        if (this.desiredStatus === 'playing' && this._peekElement()?.paused !== false) {
            this._setAnchor(logical.time, clock);
        }
        if (!logical.playing && this.desiredStatus === 'playing') {
            this.desiredStatus = 'ended';
        }
        this.transportCycle = logical.cycle;
        return createSharedPlaybackState({
            enabled: true,
            time: logical.time,
            playing: this.desiredStatus === 'playing' && logical.playing,
            direction: 1,
            rate: this.transportRate,
            cycle: logical.cycle,
            transportRevision: this.transportRevision,
            sampledAt: clock.now,
            clockSynchronized: clock.synchronized,
            clockId: clock.id,
            status: this.desiredStatus,
            loop: this.transportLoop,
            assetId: this._assetId()
        });
    }

    applyReplicatedState(state) {
        if (this.destroyed || !this.usesSharedPlayback() || state?.enabled !== true) return false;
        const localAsset = this._assetId();
        if (state.assetId && localAsset && state.assetId !== localAsset) return false;
        this.hasReplicatedState = true;
        this.pendingReplicatedState = { ...state };
        this.lastReplicatedState = { ...state };
        this.transportRevision = Math.max(
            this.transportRevision, Number(state.transportRevision) || 0);
        this.transportRate = finiteRate(state.rate, this._authoredRate());
        this.transportLoop = state.loop === true;
        void this._applyPendingReplicatedState().catch((error) =>
            this._handleFailure(error));
        return true;
    }

    async _applyPendingReplicatedState() {
        const state = this.pendingReplicatedState;
        const generation = ++this.applyGeneration;
        if (!state || this.destroyed) return false;
        let element = this._peekElement();
        const stateTime = finiteNonNegative(state.time);
        const needsPlayback = state.status === 'playing' && state.playing === true;
        const needsSeek = state.status === 'paused' && stateTime > 0;
        // A stopped/zero-paused/ended baseline carries useful transport
        // metadata but does not need bytes. Do not instantiate a player (which
        // may start a remote transfer) merely because a newly joined follower
        // learned that dormant media exists.
        if (!element && !needsPlayback && !needsSeek) {
            this.transportTime = state.status === 'stopped' ? 0 : stateTime;
            this.transportSampledAt = finiteNonNegative(
                state.sampledAt, sharedPlaybackClock(this.context).now);
            this.transportClockSynchronized = state.clockSynchronized === true;
            this.transportClockId = typeof state.clockId === 'string' ? state.clockId : '';
            this.transportCycle = Math.max(0, Number(state.cycle) || 0);
            this.desiredStatus = state.status === 'ended'
                ? 'ended'
                : state.status === 'stopped' ? 'stopped' : 'paused';
            this.pendingReplicatedState = null;
            this.appliedTransportRevision = state.transportRevision;
            this.appliedTransportStatus = this.desiredStatus;
            this.localPlaybackBlocked = false;
            this.options.onApplied?.(this.desiredStatus, {
                ...state,
                time: this.transportTime,
                playing: false
            });
            return true;
        }
        if (!element) element = await this._ensureElement({ automatic: true });
        if (!element || this.destroyed || generation !== this.applyGeneration
            || this.pendingReplicatedState !== state) return false;
        const resolved = resolveSharedPlaybackState(state, {
            now: sharedPlaybackResolveNow(this.context, state),
            duration: Number(element.duration) || 0,
            mode: state.loop === true ? 'loop' : 'once'
        });
        const clock = sharedPlaybackClock(this.context);
        this._setAnchor(resolved.time, clock);
        this.transportCycle = resolved.cycle;
        this.transportRate = finiteRate(state.rate, this._authoredRate());
        this.transportLoop = state.loop === true;
        this.desiredStatus = resolved.playing
            ? 'playing'
            : state.status === 'ended'
                ? 'ended'
                : state.status === 'stopped' ? 'stopped' : 'paused';
        this._applySettings(element);
        if (resolved.time > 0 && Number(element.readyState) < 1) return false;

        const statusChanged = this.appliedTransportStatus !== this.desiredStatus;
        const revisionChanged = this.appliedTransportRevision !== state.transportRevision;
        const currentTime = Number(element.currentTime);
        const drift = Number.isFinite(currentTime)
            ? Math.abs(currentTime - resolved.time)
            : Number.POSITIVE_INFINITY;
        if (statusChanged || revisionChanged || drift > 0.15) {
            seekMediaElement(element, { seconds: resolved.time });
        }
        this.pendingReplicatedState = null;
        this.appliedTransportRevision = state.transportRevision;
        this.appliedTransportStatus = this.desiredStatus;
        if (this.desiredStatus === 'playing') {
            if (element.paused !== false) {
                try {
                    await this._playElement(element, generation);
                    this._clearConsentRetry();
                } catch (error) {
                    this._handleFailure(error);
                }
            }
        } else {
            this.localPlaybackBlocked = false;
            this._pauseElement({
                reset: this.desiredStatus === 'stopped',
                ended: this.desiredStatus === 'ended'
            });
        }
        this.options.onApplied?.(this.desiredStatus, resolved);
        return true;
    }

    _peekElement() {
        const element = this.options.peekElement?.() || this.element;
        if (element && element !== this.boundElement) this.bindElement(element);
        return element || null;
    }

    async _ensureElement(options = {}) {
        let element = this._peekElement();
        if (!element) {
            const result = await this.options.ensureElement?.(options);
            element = result?.el || result?.element || this.options.peekElement?.() || result;
        }
        if (!element || typeof element !== 'object') return null;
        this.bindElement(element);
        this._applySettings(element);
        return element;
    }

    bindElement(element) {
        if (!element || element === this.boundElement) return element || null;
        this.unbindElement();
        this.boundElement = element;
        this.element = element;
        element.addEventListener?.('ended', this._onEnded);
        element.addEventListener?.('loadedmetadata', this._onMetadata);
        element.addEventListener?.('durationchange', this._onMetadata);
        this._applySettings(element);
        return element;
    }

    unbindElement(element = this.boundElement) {
        if (!element) return false;
        element.removeEventListener?.('ended', this._onEnded);
        element.removeEventListener?.('loadedmetadata', this._onMetadata);
        element.removeEventListener?.('durationchange', this._onMetadata);
        if (this.boundElement === element) this.boundElement = null;
        if (this.element === element) this.element = null;
        return true;
    }

    _applySettings(element = this._peekElement()) {
        if (!element) return false;
        element.loop = this.transportLoop;
        element.defaultPlaybackRate = this.transportRate;
        element.playbackRate = this.transportRate;
        this.options.applySettings?.(element, {
            rate: this.transportRate,
            loop: this.transportLoop,
            status: this.desiredStatus
        });
        return true;
    }

    validateReplicatedCommand(name, args = {}) {
        if (!['play', 'pause', 'stop', 'toggle', 'seek', 'replay',
            'set-rate', 'set-loop'].includes(String(name || ''))) return false;
        if (['play', 'toggle', 'replay'].includes(name) && !this._assetId()) return false;
        if (name === 'seek') return Number.isFinite(readSeekSeconds(args, NaN));
        if (name === 'set-rate') return Number.isFinite(readRate(args, NaN));
        if (name === 'set-loop') return typeof args === 'boolean'
            || (isRecord(args) && ['enabled', 'loop', 'value']
                .some((key) => typeof args[key] === 'boolean'));
        return isRecord(args);
    }

    async executeReplicatedCommand(name, args = {}) {
        if (!this.validateReplicatedCommand(name, args)) return false;
        if (name === 'set-rate') return this.setRate(args);
        if (name === 'set-loop') return this.setLoop(args);
        return await this[name](args);
    }

    requestCommand(name, args = {}, source = null) {
        if (this.usesSharedPlayback() && ['play', 'toggle'].includes(name)
            && this.desiredStatus === 'playing') {
            const consentGesture = Date.now() <= this.localConsentGestureUntil;
            if (consentGesture) this.localConsentGestureUntil = 0;
            if (consentGesture || (this.localPlaybackBlocked
                && this._peekElement()?.paused !== false)) {
                return this._peekElement()?.paused === false
                    ? Promise.resolve(true)
                    : this.retryLocalPlayback();
            }
        }
        return requestSharedPlaybackCommand(this, name, args, source);
    }

    /**
     * A shared Playing state can still be blocked by this device's autoplay
     * policy. A subsequent gesture retries only the local element against the
     * current clock; it must not turn the user's Play overlay into a shared
     * Toggle command that pauses every peer.
     */
    async retryLocalPlayback() {
        if (this.destroyed || this.desiredStatus !== 'playing') return false;
        this._clearConsentRetry();
        if (this.lastReplicatedState) {
            this.appliedTransportRevision = null;
            this.pendingReplicatedState = { ...this.lastReplicatedState };
            await this._applyPendingReplicatedState();
            return !this.localPlaybackBlocked
                && this._peekElement()?.paused === false;
        }

        const clock = sharedPlaybackClock(this.context);
        const time = this._logicalState(clock).time;
        this._setAnchor(time, clock);
        const generation = ++this.applyGeneration;
        const element = await this._ensureElement({ automatic: false });
        if (!element || this.destroyed || generation !== this.applyGeneration) return false;
        seekMediaElement(element, { seconds: time });
        try {
            await this._playElement(element, generation);
            this._clearConsentRetry();
            return element.paused === false;
        } catch (error) {
            this._handleFailure(error);
            return false;
        }
    }

    async play(args = {}) {
        const clock = sharedPlaybackClock(this.context);
        const resumeTime = ['stopped', 'ended'].includes(this.desiredStatus)
            ? 0
            : this._logicalState(clock).time;
        const requestedTime = readSeekSeconds(args, resumeTime);
        this._setAnchor(requestedTime, clock);
        this.desiredStatus = 'playing';
        this.transportRevision++;
        const generation = ++this.applyGeneration;
        const element = await this._ensureElement({ automatic: false });
        if (!element || this.destroyed || generation !== this.applyGeneration) return !!this._assetId();
        if (requestedTime > 0 && Number(element.readyState) < 1) return true;
        seekMediaElement(element, { seconds: requestedTime });
        try {
            await this._playElement(element, generation);
            this._clearConsentRetry();
        } catch (error) {
            this._handleFailure(error);
        }
        return true;
    }

    async replay() {
        return await this.play({ seconds: 0 });
    }

    seek(value) {
        const time = readSeekSeconds(value, NaN);
        if (!Number.isFinite(time)) return false;
        this.applyGeneration++;
        this._setAnchor(time, sharedPlaybackClock(this.context));
        if (this.desiredStatus === 'ended') this.desiredStatus = 'paused';
        this.transportRevision++;
        seekMediaElement(this._peekElement(), { seconds: time });
        return true;
    }

    pause() {
        const clock = sharedPlaybackClock(this.context);
        this._setAnchor(this._logicalState(clock).time, clock);
        this.desiredStatus = 'paused';
        this.transportRevision++;
        this.applyGeneration++;
        this.localPlaybackBlocked = false;
        this.localConsentGestureUntil = 0;
        this._clearConsentRetry();
        this._pauseElement({ reset: false });
        return true;
    }

    stop() {
        this._setAnchor(0, sharedPlaybackClock(this.context));
        this.desiredStatus = 'stopped';
        this.transportCycle = 0;
        this.transportRevision++;
        this.applyGeneration++;
        this.localPlaybackBlocked = false;
        this.localConsentGestureUntil = 0;
        this._clearConsentRetry();
        this._pauseElement({ reset: true });
        return true;
    }

    async toggle() {
        return this.desiredStatus === 'playing' ? this.pause() : await this.play();
    }

    setRate(value) {
        const rate = readRate(value, NaN);
        if (!Number.isFinite(rate)) return false;
        const clock = sharedPlaybackClock(this.context);
        this._setAnchor(this._logicalState(clock).time, clock);
        this.transportRate = rate;
        this.transportRevision++;
        this._applySettings();
        this.options.setRate?.(rate);
        return true;
    }

    setLoop(value) {
        const loop = readBoolean(value, this.transportLoop);
        const clock = sharedPlaybackClock(this.context);
        this._setAnchor(this._logicalState(clock).time, clock);
        this.transportLoop = loop;
        this.transportRevision++;
        this._applySettings();
        this.options.setLoop?.(loop);
        return true;
    }

    syncAuthoredSettings({ publish = true } = {}) {
        const nextRate = this._authoredRate();
        const nextLoop = this._authoredLoop();
        if (nextRate === this.transportRate && nextLoop === this.transportLoop) {
            this._applySettings();
            return false;
        }
        const clock = sharedPlaybackClock(this.context);
        this._setAnchor(this._logicalState(clock).time, clock);
        this.transportRate = nextRate;
        this.transportLoop = nextLoop;
        this.transportRevision++;
        this._applySettings();
        if (publish && this.usesSharedPlayback()
            && this.context.replication.isAuthority()) {
            void this.context.replication.publishBaseline(this.captureReplicatedState());
        }
        return true;
    }

    async _playElement(element, generation) {
        if (this.playPending) {
            await this.playPending;
            if (this.destroyed || element !== this.boundElement
                || generation !== this.applyGeneration
                || this.desiredStatus !== 'playing'
                || element.paused === false) {
                return element.paused === false;
            }
        }
        const pending = (async () => {
            this._applySettings(element);
            await this.options.beforePlay?.(element);
            await element.play();
            if (this.destroyed || element !== this.boundElement
                || generation !== this.applyGeneration
                || this.desiredStatus !== 'playing') {
                try { element.pause(); } catch { /* stale element already stopped */ }
                return false;
            }
            this.localPlaybackBlocked = false;
            return true;
        })();
        this.playPending = pending;
        try {
            return await pending;
        } finally {
            if (this.playPending === pending) this.playPending = null;
        }
    }

    _pauseElement({ reset = false, ended = false } = {}) {
        const element = this._peekElement();
        if (!element) return true;
        try { element.pause(); } catch { /* already paused */ }
        if (reset) {
            try { element.currentTime = 0; } catch { /* metadata not ready */ }
        } else if (ended) {
            const duration = Number(element.duration);
            if (Number.isFinite(duration)) {
                try { element.currentTime = duration; } catch { /* metadata not ready */ }
            }
        }
        return true;
    }

    _handleEnded() {
        if (this.destroyed || this.transportLoop) return false;
        const element = this._peekElement();
        const duration = Math.max(0, Number(element?.duration) || Number(element?.currentTime) || 0);
        this.desiredStatus = 'ended';
        this._setAnchor(duration, sharedPlaybackClock(this.context));
        this.transportRevision++;
        this.options.onEnded?.();
        if (this.usesSharedPlayback() && this.context.replication.isAuthority()) {
            void this.context.replication.publishBaseline(this.captureReplicatedState());
        }
        return true;
    }

    _handleFailure(error) {
        const policyBlocked = error?.name === 'NotAllowedError'
            || /notallowed|user gesture|user interaction/i.test(
                String(error?.message || error || ''));
        if (policyBlocked && this.desiredStatus === 'playing') {
            this.localPlaybackBlocked = true;
            this.options.onPlaybackBlocked?.(error);
            this._installConsentRetry();
            return false;
        }
        this.localPlaybackBlocked = false;
        this.options.onPlaybackError?.(error);
        return false;
    }

    _installConsentRetry() {
        if (typeof document === 'undefined' || this.consentRetryHandler) return false;
        const retry = () => {
            this._clearConsentRetry();
            if (this.destroyed || this.desiredStatus !== 'playing') return;
            // Pointer/keyboard capture runs before the media control's own
            // handler. Consume the matching Play/Toggle that follows this
            // permission-grant gesture instead of forwarding it as Pause.
            this.localConsentGestureUntil = Date.now() + 1_000;
            void this.retryLocalPlayback();
        };
        this.consentRetryHandler = retry;
        document.addEventListener('pointerdown', retry, { capture: true, once: true });
        document.addEventListener('keydown', retry, { capture: true, once: true });
        return true;
    }

    _clearConsentRetry() {
        const handler = this.consentRetryHandler;
        if (!handler || typeof document === 'undefined') return false;
        document.removeEventListener('pointerdown', handler, true);
        document.removeEventListener('keydown', handler, true);
        this.consentRetryHandler = null;
        return true;
    }

    retryPending() {
        if (!this.pendingReplicatedState || this.destroyed) return false;
        void this._applyPendingReplicatedState().catch((error) => this._handleFailure(error));
        return true;
    }

    getEditorState() {
        return { playback: mediaPlaybackState(this._peekElement()) };
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        this.applyGeneration++;
        this._clearConsentRetry();
        this.unbindElement();
        this.pendingReplicatedState = null;
        this.lastReplicatedState = null;
        this.localPlaybackBlocked = false;
        this.localConsentGestureUntil = 0;
        return true;
    }
}
