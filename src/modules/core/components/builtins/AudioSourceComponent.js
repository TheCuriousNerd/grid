// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { applyMediaElementVolume } from '../../../../core/mediaVolume.js';
import {
    createWireSphereGizmo,
    disposeComponentGizmo,
    syncComponentGizmoWorldTransform,
    tagComponentGizmo
} from '../ComponentGizmos.js';
import {
    createSharedPlaybackReplication,
    createSharedPlaybackState,
    requestSharedPlaybackCommand,
    resolveSharedPlaybackState,
    sharedPlaybackClock,
    sharedPlaybackResolveNow,
    usesSharedPlayback
} from '../SharedPlaybackReplication.js';
import { mediaPlaybackState, seekMediaElement } from './mediaPlayback.js';

function readSeekSeconds(value, fallback = 0) {
    if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, value) : fallback;
    if (!value || typeof value !== 'object') return fallback;
    for (const key of ['time', 'seconds', 'currentTime', 'value']) {
        const number = Number(value[key]);
        if (Number.isFinite(number)) return Math.max(0, number);
    }
    return fallback;
}

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function monotonicNow() {
    const value = globalThis.performance?.now?.();
    return Number.isFinite(value) ? value : Date.now();
}

export class AudioSourceComponentRuntime {
    constructor(context) {
        this.context = context;
        this.media = null;
        this.mediaPending = null;
        this.mediaGeneration = 0;
        this.destroyed = false;
        this.volumeGizmo = null;
        this.updatePriority = 110;
        // PositionalAudio normally updates with the renderer, but component
        // transforms, physics, and authored attachments can all settle later
        // in the simulation frame. Consume the final object transform before
        // rendering so a moving source does not lag or jump between positions.
        this.needsUpdate = context?.target?.kind === 'object';
        this._gizmoPosition = new THREE.Vector3();
        this.spatialPolicyDisposer = null;
        this.spatialPolicyTask = null;
        this.fadeTimer = null;
        this.desiredPlaybackState = 'stopped';
        this.transportTime = 0;
        this.transportSampledAt = Date.now();
        this.transportClockSynchronized = false;
        this.transportClockId = '';
        this.transportMonotonicSampledAt = monotonicNow();
        this.transportRevision = 0;
        this.pendingReplicatedState = null;
        this.lastReplicatedState = null;
        this.replicationInitialized = false;
        this.consentRetryHandler = null;
        this.hasReplicatedState = false;
        this.transportApplyGeneration = 0;
        this.appliedTransportRevision = null;
        this.appliedTransportStatus = null;
    }

    async start() {
        this._bindSpatialPolicy();
        const component = this.context.getComponent();
        this._updateVolumeGizmo(component);
        if (!component.properties.asset) {
            this.context.setStatus('ready', 'Choose an audio asset');
            return;
        }
        if (component.properties.autoplay && !this.usesSharedPlayback()) {
            // Runtime registration must not be lost merely because the browser
            // requires a local gesture before audible playback.
            void this.play().catch((error) => this._handlePlaybackFailure(error));
        }
    }

    usesSharedPlayback() {
        return usesSharedPlayback(
            this.context,
            this.context.getComponent()?.properties?.syncPlayback !== false
        );
    }

    async onReplicationRegistered({ restored = false } = {}) {
        if (this.destroyed || this.replicationInitialized) return false;
        this.replicationInitialized = true;
        if (!this.usesSharedPlayback()) return true;
        if (!this.context.replication.isAuthority()) {
            if (restored || this.hasReplicatedState) return true;
            this.desiredPlaybackState = 'stopped';
            this._endPlayback({ reset: true, updateDesired: false });
            this.context.setStatus('ready', 'Awaiting synchronized audio state');
            return true;
        }
        if (!restored
            && this.context.getComponent()?.properties?.autoplay === true
            && this.context.getComponent()?.properties?.asset) {
            await this.play();
        }
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            restored ? { preserveRevision: true } : {}
        );
        return true;
    }

    _setTransportAnchor(time, clock = sharedPlaybackClock(this.context)) {
        this.transportTime = Math.max(0, Number(time) || 0);
        this.transportSampledAt = clock.now;
        this.transportClockSynchronized = clock.synchronized;
        this.transportClockId = clock.id || '';
        this.transportMonotonicSampledAt = monotonicNow();
    }

    _reanchorTransportClock(clock) {
        if (this.transportClockSynchronized === clock.synchronized
            && this.transportClockId === (clock.id || '')) return;
        const element = this.media?.element;
        const actualTime = Number(element?.currentTime);
        const logicallyPlaying = this.desiredPlaybackState === 'playing'
            && Number.isFinite(actualTime)
            && element?.paused === false;
        let time = logicallyPlaying
            ? Math.max(0, actualTime)
            : this.transportTime;
        if (this.desiredPlaybackState === 'playing'
            && !logicallyPlaying) {
            const elapsed = Math.max(0,
                (monotonicNow() - this.transportMonotonicSampledAt) / 1000);
            const duration = Math.max(0, Number(element?.duration) || 0);
            time += elapsed;
            if (duration > 0) {
                time = this.context.getComponent()?.properties?.loop === true
                    ? time % duration
                    : Math.min(time, duration);
            }
        }
        this._setTransportAnchor(time, clock);
    }

    _logicalPlaybackState(clock = sharedPlaybackClock(this.context)) {
        this._reanchorTransportClock(clock);
        const mediaTime = Number(this.media?.element?.currentTime);
        const logicallyPlaying = this.desiredPlaybackState === 'playing'
            && Number.isFinite(mediaTime)
            && this.media?.element?.paused === false;
        const baseTime = logicallyPlaying
            ? Math.max(0, mediaTime)
            : this.transportTime;
        return resolveSharedPlaybackState(createSharedPlaybackState({
            enabled: true,
            time: baseTime,
            playing: this.desiredPlaybackState === 'playing',
            direction: 1,
            rate: 1,
            sampledAt: logicallyPlaying ? clock.now : this.transportSampledAt,
            clockSynchronized: logicallyPlaying
                ? clock.synchronized : this.transportClockSynchronized,
            clockId: logicallyPlaying
                ? clock.id : this.transportClockId,
            cycle: 0,
            transportRevision: this.transportRevision
        }), {
            now: clock.now,
            duration: Number(this.media?.element?.duration) || 0,
            mode: this.context.getComponent()?.properties?.loop === true ? 'loop' : 'once'
        });
    }

    captureReplicatedState() {
        const clock = sharedPlaybackClock(this.context);
        const logical = this._logicalPlaybackState(clock);
        if (this.desiredPlaybackState === 'playing'
            && this.media?.element?.paused !== false) {
            this._setTransportAnchor(logical.time, clock);
        }
        return createSharedPlaybackState({
            enabled: this.context.getComponent()?.properties?.syncPlayback !== false,
            time: logical.time,
            playing: this.desiredPlaybackState === 'playing' && logical.playing,
            direction: 1,
            rate: 1,
            cycle: logical.cycle,
            transportRevision: this.transportRevision,
            sampledAt: clock.now,
            clockSynchronized: clock.synchronized,
            clockId: clock.id,
            status: logical.playing
                ? 'playing'
                : this.desiredPlaybackState === 'stopped' ? 'stopped' : 'paused'
        });
    }

    applyReplicatedState(state) {
        if (this.destroyed || !this.usesSharedPlayback() || state?.enabled !== true) return false;
        this.hasReplicatedState = true;
        const previous = this.lastReplicatedState;
        const wireStatus = state.playing === true
            ? 'playing'
            : state.status === 'stopped' ? 'stopped' : 'paused';
        const previousStatus = previous?.playing === true
            ? 'playing'
            : previous?.status === 'stopped' ? 'stopped' : 'paused';
        if (!previous || previousStatus !== wireStatus) this.transportApplyGeneration++;
        this.pendingReplicatedState = { ...state };
        this.lastReplicatedState = { ...state };
        this.transportRevision = Math.max(this.transportRevision, state.transportRevision || 0);
        const clock = sharedPlaybackClock(this.context);
        const resolved = resolveSharedPlaybackState(state, {
            now: sharedPlaybackResolveNow(this.context, state),
            duration: Number(this.media?.element?.duration) || 0,
            mode: this.context.getComponent()?.properties?.loop === true ? 'loop' : 'once'
        });
        this._setTransportAnchor(resolved.time, clock);
        this.desiredPlaybackState = resolved.playing
            ? 'playing'
            : state.status === 'stopped' ? 'stopped' : 'paused';
        void this._applyPendingReplicatedState().catch((error) =>
            this._handlePlaybackFailure(error));
        return true;
    }

    async _applyPendingReplicatedState() {
        const state = this.pendingReplicatedState;
        const generation = this.transportApplyGeneration;
        if (!state || this.destroyed) return false;
        // Without a file there is nothing to line up. Loading anyway reports an
        // error, and an edit that ends in an error is rolled back.
        if (!this.context.getComponent()?.properties?.asset) return false;
        let media;
        try {
            media = await this._ensureMedia();
        } catch (error) {
            this._handlePlaybackFailure(error);
            return false;
        }
        if (!media || this.destroyed || generation !== this.transportApplyGeneration
            || this.pendingReplicatedState !== state) return false;
        const clock = sharedPlaybackClock(this.context);
        const now = sharedPlaybackResolveNow(this.context, state);
        const resolved = resolveSharedPlaybackState(state, {
            now,
            duration: Number(media.element.duration) || 0,
            mode: this.context.getComponent()?.properties?.loop === true ? 'loop' : 'once'
        });
        this._setTransportAnchor(resolved.time, clock);
        this.desiredPlaybackState = resolved.playing
            ? 'playing'
            : state.status === 'stopped' ? 'stopped' : 'paused';
        if (resolved.time > 0 && Number(media.element.readyState) < 1) {
            // Keep the newest sample pending until duration/seekability is
            // known instead of audibly starting a late join at zero.
            return false;
        }
        const revisionChanged = this.appliedTransportRevision !== state.transportRevision;
        const statusChanged = this.appliedTransportStatus !== this.desiredPlaybackState;
        const currentTime = Number(media.element.currentTime);
        const drift = Number.isFinite(currentTime)
            ? Math.abs(currentTime - resolved.time)
            : Number.POSITIVE_INFINITY;
        const shouldSeek = this.desiredPlaybackState === 'playing'
            ? statusChanged || revisionChanged || drift > 0.15
            : this.desiredPlaybackState === 'paused'
                ? statusChanged || revisionChanged
                : false;
        if (shouldSeek) {
            seekMediaElement(media.element, { seconds: resolved.time });
        }
        this.pendingReplicatedState = null;
        const isHydration = this.appliedTransportStatus === null;
        this.appliedTransportRevision = state.transportRevision;
        this.appliedTransportStatus = this.desiredPlaybackState;
        if (!statusChanged) return true;
        if (this.desiredPlaybackState === 'playing') {
            try {
                // A follower hydrating an already-running transport joins at
                // its current gain. Replaying the authored fade-in from zero
                // would leave late joiners audibly behind the authority.
                const started = await this._beginPlayback(media, {
                    generation,
                    fadeIn: !isHydration
                });
                if (started && generation === this.transportApplyGeneration) {
                    this._clearConsentRetry();
                }
            } catch (error) {
                this._handlePlaybackFailure(error);
            }
        } else {
            this._endPlayback({
                reset: this.desiredPlaybackState === 'stopped',
                updateDesired: false
            });
        }
        return true;
    }

    _handlePlaybackBlocked(error) {
        if (this.destroyed || this.desiredPlaybackState !== 'playing') return false;
        this.context.setStatus('ready', 'Audio synchronized · waiting for local playback permission');
        if (typeof document === 'undefined' || this.consentRetryHandler) return false;
        const retry = () => {
            this._clearConsentRetry();
            if (this.destroyed || this.desiredPlaybackState !== 'playing') return;
            if (this.lastReplicatedState) {
                this.appliedTransportRevision = null;
                this.appliedTransportStatus = null;
                this.pendingReplicatedState = { ...this.lastReplicatedState };
                void this._applyPendingReplicatedState().catch((retryError) =>
                    this._handlePlaybackFailure(retryError));
            } else {
                void this.play({ seconds: this._logicalPlaybackState().time })
                    .catch((retryError) => this._handlePlaybackFailure(retryError));
            }
        };
        this.consentRetryHandler = retry;
        document.addEventListener('pointerdown', retry, { capture: true, once: true });
        document.addEventListener('keydown', retry, { capture: true, once: true });
        return false;
    }

    _handlePlaybackFailure(error) {
        if (error?.name === 'NotAllowedError') return this._handlePlaybackBlocked(error);
        if (!this.destroyed) {
            this.context.setStatus?.(
                'error',
                `Audio unavailable locally: ${error?.message || String(error)}`
            );
        }
        return false;
    }

    _clearConsentRetry() {
        const handler = this.consentRetryHandler;
        if (!handler || typeof document === 'undefined') return false;
        document.removeEventListener('pointerdown', handler, true);
        document.removeEventListener('keydown', handler, true);
        this.consentRetryHandler = null;
        return true;
    }

    validateReplicatedCommand(name, args = {}) {
        if (!['play', 'pause', 'stop', 'toggle', 'seek'].includes(String(name || ''))) return false;
        if (typeof args === 'number') return name === 'seek' && Number.isFinite(args);
        if (!isRecord(args)) return false;
        if (['play', 'toggle'].includes(name)
            && !this.context.getComponent()?.properties?.asset) return false;
        return name !== 'seek' || Number.isFinite(readSeekSeconds(args, NaN));
    }

    async executeReplicatedCommand(name, args = {}) {
        if (!this.validateReplicatedCommand(name, args)) return false;
        return await this[name](args);
    }

    requestCommand(name, args = {}, source = null) {
        return requestSharedPlaybackCommand(this, name, args, source);
    }

    _audioModule() {
        return this.context.grid?.modules?.get?.('core.audio') || null;
    }

    _shouldUseSpatialAudio(component = this.context.getComponent()) {
        return component?.properties?.spatial !== false
            && this.context.target?.kind === 'object'
            && this._audioModule()?.api?.isSpatialAudioEnabled?.() !== false;
    }

    _bindSpatialPolicy() {
        if (this.spatialPolicyDisposer) return;
        this.spatialPolicyDisposer = this._audioModule()?.api?.onSpatialPolicyChanged?.(() => {
            const previous = this.spatialPolicyTask || Promise.resolve();
            const task = previous
                .catch(() => {})
                .then(() => this._rebuildForSpatialPolicy())
                .catch((error) => {
                    if (!this.destroyed) {
                        this.context.setStatus?.('error', error?.message || String(error));
                        console.warn('[Audio Source] Spatial-policy rebuild failed:', error);
                    }
                })
                .finally(() => {
                    if (this.spatialPolicyTask === task) this.spatialPolicyTask = null;
                });
            this.spatialPolicyTask = task;
            return task;
        }) || null;
    }

    async _ensureMedia() {
        if (this.media) return this.media;
        if (!this.mediaPending) {
            const generation = this.mediaGeneration;
            const pending = this._createMedia(generation).finally(() => {
                if (this.mediaPending === pending) this.mediaPending = null;
            });
            this.mediaPending = pending;
        }
        return await this.mediaPending;
    }

    async _createMedia(generation) {
        const component = this.context.getComponent();
        const asset = component.properties.asset;
        if (!asset) throw new Error('Choose an audio asset');
        if (typeof document === 'undefined') throw new Error('Audio playback requires a renderer');

        const { blob, referenceId } = await this.context.resolveAsset(asset, 'asset');
        if (this.destroyed || generation !== this.mediaGeneration) {
            this.context.releaseAsset(referenceId);
            return null;
        }

        const files = this.context.grid.modules.get('core.files');
        let url = null;
        let revokeUrl = false;
        let element = null;
        let node = null;
        let mixerHandle = null;
        const audio = this._audioModule();
        const spatial = this._shouldUseSpatialAudio(component);
        try {
            url = files?.api?.getBlobUrl?.(asset.hash, {
                mimeType: asset.mimeType,
                name: asset.name
            }) || null;
            if (!url) {
                url = URL.createObjectURL(blob);
                revokeUrl = true;
            }
            element = document.createElement('audio');
            if (!revokeUrl) element.crossOrigin = 'anonymous';
            element.src = url;
            element.preload = 'auto';
            element.playsInline = true;

            const listener = audio?.api?.getListener?.();
            if (listener) {
                node = spatial ? new THREE.PositionalAudio(listener) : new THREE.Audio(listener);
                node.setMediaElementSource(element);
                if (spatial) {
                    node.setRefDistance(Number(component.properties.referenceDistance) || 1);
                    node.setMaxDistance(Number(component.properties.maxDistance) || 25);
                    const rolloff = Number(component.properties.rolloffFactor);
                    node.setRolloffFactor(Number.isFinite(rolloff) ? Math.max(0, rolloff) : 1);
                    this.context.object?.mesh?.add?.(node);
                }
                if (audio?.api?.registerSource) {
                    mixerHandle = audio.api.registerSource({
                        id: `component:${component.id}`,
                        node: node.gain,
                        transport: element,
                        bus: component.properties.bus,
                        priority: component.properties.priority,
                        gain: Number(component.properties.volume) || 0,
                        spatial,
                        occlusion: component.properties.occlusion !== false,
                        occludedGain: component.properties.occludedGain,
                        position: () => {
                            const position = new THREE.Vector3();
                            if (spatial && this.context.object?.mesh?.getWorldPosition) {
                                this.context.object.mesh.getWorldPosition(position);
                            }
                            return position;
                        },
                        active: false
                    });
                }
            }
        } catch (error) {
            try { element?.pause?.(); } catch { /* setup already failed */ }
            element?.removeAttribute?.('src');
            try { element?.load?.(); } catch { /* setup already failed */ }
            try { node?.disconnect?.(); } catch { /* not connected */ }
            try { node?.gain?.disconnect?.(); } catch { /* not connected */ }
            node?.removeFromParent?.();
            mixerHandle?.destroy?.();
            if (revokeUrl) URL.revokeObjectURL(url);
            this.context.releaseAsset(referenceId);
            throw error;
        }

        if (this.destroyed || generation !== this.mediaGeneration) {
            try { element.pause(); } catch { /* already stopped */ }
            element.removeAttribute('src');
            element.load?.();
            try { node?.disconnect?.(); } catch { /* not connected */ }
            try { node?.gain?.disconnect?.(); } catch { /* not connected */ }
            node?.removeFromParent?.();
            mixerHandle?.destroy?.();
            if (revokeUrl) URL.revokeObjectURL(url);
            this.context.releaseAsset(referenceId);
            return null;
        }

        const media = {
            element, node, mixerHandle, url, revokeUrl, spatial, referenceId, generation
        };
        media.onEnded = () => this._handleMediaEnded(media);
        media.onMetadata = () => {
            if (this.destroyed || this.media !== media) return;
            if (this.lastReplicatedState) {
                this.pendingReplicatedState = { ...this.lastReplicatedState };
                void this._applyPendingReplicatedState().catch((error) =>
                    this._handlePlaybackFailure(error));
                return;
            }
            const generation = this.transportApplyGeneration;
            const clock = sharedPlaybackClock(this.context);
            const logical = this._logicalPlaybackState(clock);
            this._setTransportAnchor(logical.time, clock);
            seekMediaElement(media.element, { seconds: logical.time });
            if (this.desiredPlaybackState === 'playing'
                && media.element.paused !== false
                && !media.playPending) {
                void this._beginPlayback(media, { generation }).catch((error) =>
                    this._handlePlaybackFailure(error));
            }
        };
        element.addEventListener?.('ended', media.onEnded);
        element.addEventListener?.('loadedmetadata', media.onMetadata);
        element.addEventListener?.('durationchange', media.onMetadata);
        this.media = media;
        this._applySettings();
        return this.media;
    }

    _handleMediaEnded(media) {
        if (this.destroyed || !media || this.media !== media) return false;
        this.desiredPlaybackState = 'stopped';
        this._setTransportAnchor(
            Math.max(0, Number(media.element?.duration) || 0),
            sharedPlaybackClock(this.context)
        );
        this.transportRevision++;
        // Native media completion does not pass through pause()/stop(). Clear
        // the mixer's requested bit immediately so finished one-shots cannot
        // retain or steal a bounded voice.
        return media.mixerHandle?.stop?.({ fade: 0 }) || false;
    }

    _applySettings() {
        if (!this.media) return;
        const component = this.context.getComponent();
        const volume = Math.max(0, Number(component.properties.volume) || 0);
        this.media.element.loop = component.properties.loop === true;
        if (this.media.node) {
            this.media.node.setVolume(this.media.mixerHandle ? 1 : volume);
            this.media.mixerHandle?.update?.({
                gain: volume,
                bus: component.properties.bus,
                priority: component.properties.priority,
                spatial: this.media.spatial,
                active: !this.media.element.paused && !this.media.element.ended
            });
            if (this.media.spatial) {
                this.media.node.setRefDistance(Math.max(0.01,
                    Number(component.properties.referenceDistance) || 1));
                this.media.node.setMaxDistance(Math.max(0.01,
                    Number(component.properties.maxDistance) || 25));
                const rolloff = Number(component.properties.rolloffFactor);
                this.media.node.setRolloffFactor(Number.isFinite(rolloff)
                    ? Math.max(0, rolloff)
                    : 1);
            }
        } else {
            // No audio graph to sit under, so the device's Sound level has to
            // be folded into the element itself.
            applyMediaElementVolume(this.media.element, Math.min(1, volume));
        }
    }

    _updateVolumeGizmo(component = this.context.getComponent()) {
        disposeComponentGizmo(this.volumeGizmo);
        this.volumeGizmo = null;
        const properties = component?.properties || {};
        if (this.destroyed
            || (properties.showVolume !== true && this.context.isEditorFocused?.() !== true)
            || !this._shouldUseSpatialAudio(component)
            || this.context.target?.kind !== 'object'
            || !this.context.object?.mesh?.add) return;
        const componentId = component?.id;
        const root = tagComponentGizmo(new THREE.Group(), componentId);
        root.name = `grid-audio-volume:${componentId || 'unknown'}`;
        root.add(
            createWireSphereGizmo({
                radius: Math.max(0.01, Number(properties.referenceDistance) || 1),
                color: 0xfacc15,
                opacity: 0.7,
                componentId
            }),
            createWireSphereGizmo({
                radius: Math.max(0.01, Number(properties.maxDistance) || 25),
                color: 0x38bdf8,
                opacity: 0.42,
                componentId
            })
        );
        this.volumeGizmo = root;
        this.context.object.mesh.add(root);
        this._syncVolumeGizmoWorldTransform();
    }

    _syncVolumeGizmoWorldTransform() {
        const mesh = this.context.object?.mesh;
        if (!this.volumeGizmo || !mesh || this.destroyed) return;
        mesh.updateWorldMatrix?.(true, false);
        mesh.getWorldPosition(this._gizmoPosition);
        syncComponentGizmoWorldTransform(this.volumeGizmo, mesh, {
            position: this._gizmoPosition
        });
    }

    updateFrame() {
        this._syncVolumeGizmoWorldTransform();
        if (!this.media?.spatial || this.destroyed) return;
        const mesh = this.context.object?.mesh;
        if (!mesh) return;
        mesh.updateWorldMatrix?.(true, false);
        this.media.node?.updateMatrixWorld?.(true);
    }

    setEditorFocused() {
        this._updateVolumeGizmo();
    }

    async play(args = {}) {
        const existingMedia = this.media;
        const wasAlreadyPlaying = this.desiredPlaybackState === 'playing'
            && existingMedia?.element?.paused === false;
        const generation = ++this.transportApplyGeneration;
        const clock = sharedPlaybackClock(this.context);
        const resumeTime = this.desiredPlaybackState === 'stopped'
            ? 0
            : this._logicalPlaybackState(clock).time;
        const requestedTime = readSeekSeconds(args, resumeTime);
        this._setTransportAnchor(requestedTime, clock);
        this.desiredPlaybackState = 'playing';
        this.transportRevision++;
        let media;
        try {
            media = await this._ensureMedia();
        } catch (error) {
            this._handlePlaybackFailure(error);
            return true;
        }
        if (!media || this.destroyed || generation !== this.transportApplyGeneration) return false;
        if (requestedTime > 0 && Number(media.element.readyState) < 1) return true;
        seekMediaElement(media.element, { seconds: requestedTime });
        if (wasAlreadyPlaying && media === existingMedia) {
            // play({ seconds }) doubles as an idempotent seek while running;
            // it must not restart the local fade envelope.
            this._clearConsentRetry();
            return true;
        }
        try {
            const started = await this._beginPlayback(media, { generation });
            if (started && generation === this.transportApplyGeneration) {
                this._clearConsentRetry();
            }
        } catch (error) {
            this._handlePlaybackFailure(error);
        }
        return true;
    }

    async _beginPlayback(media, { generation = null, fadeIn = true } = {}) {
        if (media?.playPending) {
            const pending = media.playPending;
            const pendingGeneration = media.playPendingGeneration;
            let result = false;
            let pendingError = null;
            try {
                result = await pending;
            } catch (error) {
                pendingError = error;
            } finally {
                if (media.playPending === pending) {
                    media.playPending = null;
                    media.playPendingGeneration = null;
                }
            }
            if (generation === null || generation === pendingGeneration) {
                if (pendingError) throw pendingError;
                return result;
            }
            return await this._beginPlayback(media, { generation, fadeIn });
        }
        const pending = this._startPlayback(media, { generation, fadeIn });
        media.playPending = pending;
        media.playPendingGeneration = generation;
        try {
            return await pending;
        } finally {
            if (media.playPending === pending) {
                media.playPending = null;
                media.playPendingGeneration = null;
            }
        }
    }

    async _startPlayback(media, { generation = null, fadeIn = true } = {}) {
        const isCurrent = () => !this.destroyed
            && this.media === media
            && (generation === null || generation === this.transportApplyGeneration);
        if (!isCurrent()) return false;
        this._clearFadeTimer();
        const audioContext = media.node?.context;
        if (audioContext?.state === 'suspended') {
            try { await audioContext.resume(); } catch { /* browser gesture policy may still deny */ }
        }
        if (!isCurrent()) return false;
        const component = this.context.getComponent();
        const fadeInDuration = fadeIn
            ? Math.max(0, Number(component?.properties?.fadeIn) || 0)
            : 0;
        const volume = Math.max(0, Number(component?.properties?.volume) || 0);
        if (media.mixerHandle && fadeInDuration > 0) {
            media.mixerHandle.update({ gain: 0, active: false });
        }
        await media.element.play();
        if (!isCurrent()) {
            // The element may have been replaced or the runtime destroyed
            // while play() was pending. Always quiesce that stale element,
            // even if a newer transport still logically wants to be playing.
            try { media.element.pause(); } catch { /* stale playback is already gone */ }
            if (this.desiredPlaybackState === 'stopped') {
                try { media.element.currentTime = 0; } catch { /* metadata not ready */ }
            }
            return false;
        }
        if (media.mixerHandle && fadeInDuration > 0) {
            media.mixerHandle.start({ invokeTransport: false });
            media.mixerHandle.fadeTo(volume, fadeInDuration);
        } else {
            media.mixerHandle?.update?.({ gain: volume });
            media.mixerHandle?.start?.({ invokeTransport: false });
        }
        this.desiredPlaybackState = 'playing';
        return true;
    }

    seek(value) {
        const time = readSeekSeconds(value, NaN);
        if (!Number.isFinite(time)) return false;
        this.transportApplyGeneration++;
        this._setTransportAnchor(time, sharedPlaybackClock(this.context));
        this.transportRevision++;
        seekMediaElement(this.media?.element, { seconds: time });
        return true;
    }

    getEditorState() {
        const state = { playback: mediaPlaybackState(this.media?.element) };
        if (this.media?.mixerHandle) {
            state.mixer = {
                id: this.media.mixerHandle.id,
                audible: this.media.mixerHandle.audible
            };
        }
        return state;
    }

    pause() {
        this.transportApplyGeneration++;
        const clock = sharedPlaybackClock(this.context);
        const time = this._logicalPlaybackState(clock).time;
        this._setTransportAnchor(time, clock);
        this.desiredPlaybackState = 'paused';
        this.transportRevision++;
        this._clearConsentRetry();
        this._endPlayback({ reset: false, updateDesired: false });
        return true;
    }

    stop() {
        this.transportApplyGeneration++;
        this._setTransportAnchor(0, sharedPlaybackClock(this.context));
        this.desiredPlaybackState = 'stopped';
        this.transportRevision++;
        this._clearConsentRetry();
        this._endPlayback({ reset: true, updateDesired: false });
        return true;
    }

    _endPlayback({ reset, updateDesired = true }) {
        const media = this.media;
        if (updateDesired) this.desiredPlaybackState = reset ? 'stopped' : 'paused';
        if (!media) return true;
        this._clearFadeTimer();
        const fade = Math.max(0, Number(
            this.context.getComponent?.()?.properties?.fadeOut
        ) || 0);
        const finish = (pause = true) => {
            if (this.media !== media) return;
            if (pause) {
                try { media.element.pause(); } catch { /* already stopped */ }
            }
            if (reset) {
                try { media.element.currentTime = 0; } catch { /* metadata not ready */ }
            }
        };
        if (media.mixerHandle) {
            media.mixerHandle.stop({ fade, onStopped: () => finish(false) });
            return true;
        }
        if (fade > 0) {
            const gain = media.node?.gain?.gain;
            const time = media.node?.context?.currentTime || 0;
            try {
                gain?.cancelScheduledValues?.(time);
                gain?.setValueAtTime?.(Number(gain.value) || 0, time);
                gain?.linearRampToValueAtTime?.(0, time + fade);
            } catch { /* non-Web-Audio fallback remains timer bounded */ }
            this.fadeTimer = globalThis.setTimeout(() => {
                this.fadeTimer = null;
                finish();
            }, fade * 1000);
        } else {
            finish();
        }
        return true;
    }

    _clearFadeTimer() {
        if (this.fadeTimer === null) return false;
        globalThis.clearTimeout(this.fadeTimer);
        this.fadeTimer = null;
        return true;
    }

    async toggle() {
        if (this.desiredPlaybackState === 'playing') {
            return this.pause();
        }
        return await this.play();
    }

    async update(nextComponent, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* rebuild */ }
        const next = nextComponent.properties || {};
        const before = previous?.properties || {};
        this._updateVolumeGizmo(nextComponent);
        const requiresRebuild = before.asset?.hash !== next.asset?.hash
            || before.spatial !== next.spatial;
        const wasPlaying = this.desiredPlaybackState === 'playing';
        const resumeTime = this._logicalPlaybackState().time;
        if (!next.asset) {
            // Nothing to play yet. Trying anyway would refuse the edit, so the
            // file could never be cleared or the volume set before choosing one.
            await this._disposeMedia();
            this.context.setStatus('ready', 'Choose an audio asset');
            return;
        }
        if (requiresRebuild) {
            await this._disposeMedia();
            if (wasPlaying) await this.play({ seconds: resumeTime });
            else if (next.autoplay && (!this.usesSharedPlayback()
                || this.context.replication?.isAuthority?.() === true)) await this.play();
        } else {
            this._applySettings();
            if (next.autoplay && !this.media && (!this.usesSharedPlayback()
                || this.context.replication?.isAuthority?.() === true)) await this.play();
        }
    }

    async _rebuildForSpatialPolicy() {
        this._updateVolumeGizmo();
        const media = this.media;
        if (!media || media.spatial === this._shouldUseSpatialAudio()) return false;
        const wasPlaying = !media.element.paused && !media.element.ended;
        const currentTime = Number(media.element.currentTime) || 0;
        await this._disposeMedia();
        if (this.destroyed) return false;
        const replacement = await this._ensureMedia();
        if (!replacement || this.destroyed) return false;
        try { replacement.element.currentTime = currentTime; } catch { /* metadata may not be ready */ }
        if (wasPlaying) await this._beginPlayback(replacement);
        return true;
    }

    async _disposeMedia() {
        this._clearFadeTimer();
        this.mediaGeneration++;
        this.appliedTransportRevision = null;
        this.appliedTransportStatus = null;
        const pending = this.mediaPending;
        this.mediaPending = null;
        const dispose = (media) => {
            if (!media) return;
            media.element.removeEventListener?.('ended', media.onEnded);
            media.element.removeEventListener?.('loadedmetadata', media.onMetadata);
            media.element.removeEventListener?.('durationchange', media.onMetadata);
            try { media.element.pause(); } catch { /* already stopped */ }
            media.element.removeAttribute('src');
            media.element.load?.();
            try { media.node?.disconnect?.(); } catch { /* not connected */ }
            // THREE.Audio.disconnect() releases its source/panner but leaves
            // the gain node wired to the shared listener. Detach that final
            // Web Audio edge so rebuild/removal cannot leak live nodes.
            try { media.node?.gain?.disconnect?.(); } catch { /* not connected */ }
            media.mixerHandle?.destroy?.();
            media.node?.removeFromParent?.();
            if (media.revokeUrl) URL.revokeObjectURL(media.url);
            if (media.referenceId) {
                this.context.releaseAsset(media.referenceId);
            }
        };
        const media = this.media;
        this.media = null;
        dispose(media);
        if (pending) {
            try { await pending; } catch { /* failed setup has nothing else to release */ }
        }
        // A property change can race lazy creation without destroying the
        // runtime. Dispose media that finished after the first capture too.
        const lateMedia = this.media;
        if (lateMedia?.generation < this.mediaGeneration) {
            this.media = null;
            if (lateMedia !== media) dispose(lateMedia);
        }
    }

    async destroy() {
        this.destroyed = true;
        this.transportApplyGeneration++;
        this._clearConsentRetry();
        this.spatialPolicyDisposer?.();
        this.spatialPolicyDisposer = null;
        await this.spatialPolicyTask?.catch?.(() => {});
        this.spatialPolicyTask = null;
        disposeComponentGizmo(this.volumeGizmo);
        this.volumeGizmo = null;
        await this._disposeMedia();
    }
}

export function createAudioSourceComponentDefinition() {
    const invoke = (command) => ({
        displayName: `${command.charAt(0).toUpperCase()}${command.slice(1)} audio`,
        execute(runtime, args, _context, source) {
            return runtime.requestCommand(command, args, source);
        }
    });
    return {
        type: 'audio-source',
        version: 2,
        displayName: 'Audio Source',
        description: 'Plays a sound or music.',
        keywords: ['sound', 'music', 'audio', 'song', 'noise', 'speaker', 'radio', 'play'],
        essentials: ['asset', 'volume', 'loop', 'autoplay', 'spatial', 'maxDistance'],
        category: 'Media',
        targets: ['object', 'space'],
        allowMultiple: true,
        defaultProperties: {
            asset: null,
            volume: 1,
            loop: false,
            autoplay: false,
            syncPlayback: true,
            spatial: true,
            showVolume: false,
            referenceDistance: 1,
            maxDistance: 25,
            rolloffFactor: 1,
            bus: 'effects',
            priority: 0,
            fadeIn: 0,
            fadeOut: 0,
            occlusion: true,
            occludedGain: 0.35
        },
        propertySchema: {
            asset: { type: 'asset', assetKind: 'audio', label: 'Sound file' },
            volume: {
                type: 'number', label: 'Volume', min: 0, max: 10, step: 0.05,
                description: '1 is the authored level; higher values boost quiet sources.'
            },
            loop: { type: 'boolean', label: 'Loop' },
            autoplay: { type: 'boolean', label: 'Autoplay' },
            syncPlayback: {
                type: 'boolean',
                label: 'Synchronize playback',
                description: 'Aligns play state and audio position for visitors; each user still controls local audio accessibility.'
            },
            spatial: {
                type: 'boolean', label: 'Spatial audio',
                description: 'Space-level audio is ambient and ignores spatial placement.'
            },
            showVolume: {
                type: 'boolean', label: 'Show playback volume',
                description: 'Shows full-volume and maximum-distance spheres for object spatial audio.',
                visibleWhen: { property: 'spatial', equals: true }
            },
            referenceDistance: {
                type: 'number', label: 'Full-volume distance', min: 0.01, max: 10000, step: 0.1
            },
            maxDistance: {
                type: 'number', label: 'Playback radius', min: 0.01, max: 100000, step: 1
            },
            rolloffFactor: {
                type: 'number', label: 'Distance falloff', min: 0, max: 10, step: 0.1,
                description: 'How quickly loudness drops past the full-volume distance. 1 is realistic; higher is more abrupt.'
            },
            bus: {
                type: 'string', label: 'Mixer bus',
                description: 'Routes through the active space Audio Mixer; missing buses fall back to Master.'
            },
            priority: {
                type: 'number', label: 'Voice priority', min: -1000, max: 1000, step: 1,
                description: 'Higher-priority sources survive bounded voice allocation first.'
            },
            fadeIn: { type: 'number', label: 'Fade in seconds', min: 0, max: 60, step: 0.05 },
            fadeOut: { type: 'number', label: 'Fade out seconds', min: 0, max: 60, step: 0.05 },
            occlusion: {
                type: 'boolean', label: 'Query-based occlusion',
                description: 'Uses bounded Tier 10 segment queries and respects each user’s local audio accessibility settings.'
            },
            occludedGain: {
                type: 'number', label: 'Occluded volume', min: 0, max: 1, step: 0.01,
                visibleWhen: { property: 'occlusion', equals: true }
            }
        },
        migrations: {
            1(component) {
                return {
                    ...component,
                    version: 2,
                    enabled: component.enabled !== false,
                    properties: {
                        ...(component.properties || {}),
                        bus: 'effects',
                        priority: 0,
                        fadeIn: 0,
                        fadeOut: 0,
                        occlusion: true,
                        occludedGain: 0.35
                    }
                };
            }
        },
        replication: createSharedPlaybackReplication({
            commands: ['play', 'pause', 'stop', 'toggle', 'seek'],
            snapshotHz: 2,
            validateState: (state) => typeof state.status === 'string'
                && ['playing', 'paused', 'stopped'].includes(state.status)
                && state.playing === (state.status === 'playing')
        }),
        actions: {
            play: invoke('play'),
            pause: invoke('pause'),
            stop: invoke('stop'),
            toggle: invoke('toggle'),
            seek: invoke('seek')
        },
        runtimeControls: [
            { type: 'button', action: 'play', label: 'Play' },
            { type: 'button', action: 'pause', label: 'Pause' },
            { type: 'button', action: 'stop', label: 'Stop' },
            {
                type: 'time-progress',
                stateKey: 'playback',
                action: 'seek',
                label: 'Playback'
            }
        ],
        createRuntime: (context) => new AudioSourceComponentRuntime(context)
    };
}
