// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    createSharedPlaybackReplication,
    createSharedPlaybackState,
    mayRunSharedPlaybackSideEffects,
    requestSharedPlaybackCommand,
    reanchorSharedPlaybackDelta,
    resolveSharedPlaybackState,
    sharedPlaybackDelta,
    sharedPlaybackResolveNow,
    sharedPlaybackSampleClock,
    usesSharedPlayback
} from '../SharedPlaybackReplication.js';
import { SUPPORTED_TRIGGER_ACTIONS, validateComponentActions } from './TriggerComponent.js';
import { EMOTE_FILE_LIMIT, emoteFileFormat, importedEmoteClipName } from '../../../../../shared/avatar-emotes.js';
import { loadEmoteClip } from '../../presence/AvatarEmoteClip.js';
import { createModelAssetImportedAnimation, getModelAssetHumanoidBones } from '../../assets/ModelAssetLoader.js';
import { ModelAvatarLocomotion } from './ModelAvatarLocomotion.js';

const LOOP_MODES = {
    repeat: THREE.LoopRepeat,
    once: THREE.LoopOnce,
    'ping-pong': THREE.LoopPingPong
};

const MAX_PLAYBACK_SPEED = 8;
const MAX_PENDING_PLAYBACK_SECONDS = 365 * 24 * 60 * 60;

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isDescendantOf(object, root) {
    let current = object;
    while (current) {
        if (current === root) return true;
        current = current.parent;
    }
    return false;
}

function clipsOn(root) {
    return Array.isArray(root?.animations)
        ? root.animations.filter((clip) => clip instanceof THREE.AnimationClip
            || (clip && Array.isArray(clip.tracks) && Number.isFinite(clip.duration)))
        : [];
}

export class ModelAnimationComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.source = null;
        this.clips = [];
        this.mixer = null;
        this.action = null;
        this.playbackState = 'stopped';
        this.destroyed = false;
        this.needsUpdate = true;
        // A `play {clip, speed}` action can override the authored properties
        // for the current playback without persisting anything; editing the
        // matching property clears its override.
        this.transientClip = null;
        this.transientSpeed = null;
        this.playbackTime = 0;
        this.playbackCycle = 0;
        this.transportRevision = 0;
        this.pendingReplicatedState = null;
        this.replicationInitialized = false;
        this.hasReplicatedState = false;
        this.sharedClockTracker = {};
        this.pendingSourceDistance = 0;
        this.pendingReplicatedStateAnchored = false;
        this._searchElapsed = 0;
        this.importedMotion = null;
        this.importedClip = null;
        this.importedSource = null;
        this.importedReference = null;
        this.importedGeneration = 0;
        this.avatarLocomotion = null;
        // Bumped on every config change so an in-flight onFinished action
        // sequence cancels instead of executing a stale action list — the
        // same mid-sequence cancellation contract Trigger/Timer/StateMachine
        // follow.
        this._finishedGeneration = 0;
        this._finishedController = null;
        this._onMixerFinished = (event) => {
            if (this.destroyed || event?.action !== this.action) return;
            if (this.context.getComponent()?.properties?.avatarLocomotion === true) return;
            this.playbackState = 'finished';
            this.playbackTime = Number(event.action?.time) || 0;
            this.transportRevision++;
            this._setStatus();
            if (!this._mayRunFinishedActions()) return;
            void this._handleFinished(event).catch((error) => {
                if (!this.destroyed) {
                    this.context.setStatus('error', error?.message || String(error));
                }
            });
        };
    }

    start() {
        if (!this.object?.mesh) throw new Error('This object has no visual root for model animation');
        this.playbackState = !this.usesSharedPlayback()
            && this.context.getComponent()?.properties?.autoplay === true
            ? 'playing'
            : 'stopped';
        if (this.context.getComponent()?.properties?.animationAsset) {
            return this._loadImportedAnimation().then(() => { if (!this.destroyed) this._refreshSource(true); });
        }
        this._refreshSource(true);
    }

    async _loadImportedAnimation() {
        const generation = ++this.importedGeneration;
        const asset = this.context.getComponent()?.properties?.animationAsset;
        const oldReference = this.importedReference;
        this.importedReference = null; this.importedMotion = null;
        this.importedClip = null; this.importedSource = null;
        if (oldReference) this.context.releaseAsset(oldReference);
        if (!asset) return;
        const format = emoteFileFormat(asset.name);
        if (!format || !Number.isFinite(asset.size) || asset.size < 28 || asset.size > EMOTE_FILE_LIMIT) {
            throw new Error('Choose a VRMA, FBX or BVH animation up to 8 MiB.');
        }
        let referenceId;
        try {
            const resolved = await this.context.resolveAsset(asset, 'animationAsset');
            referenceId = resolved.referenceId;
            if (this.destroyed || generation !== this.importedGeneration) return;
            if (resolved.blob.size > EMOTE_FILE_LIMIT) throw new Error('Choose an animation up to 8 MiB.');
            const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await resolved.blob.arrayBuffer()))]
                .map(n => n.toString(16).padStart(2, '0')).join('');
            if (hash !== asset.hash) throw new Error('Animation integrity check failed.');
            const motion = await loadEmoteClip(resolved.blob, { format });
            if (this.destroyed || generation !== this.importedGeneration) return;
            this.importedMotion = motion;
            this.importedName = importedEmoteClipName(asset.hash);
            this.importedReference = referenceId; referenceId = null;
        } finally {
            if (referenceId) this.context.releaseAsset(referenceId);
        }
    }

    _clipsForSource(source) {
        const clips = clipsOn(source);
        if (!this.importedMotion) return clips;
        if (source !== this.importedSource) {
            this.importedClip = createModelAssetImportedAnimation(source, this.importedMotion, this.importedName);
            this.importedSource = source;
        }
        return [...clips, this.importedClip];
    }

    usesSharedPlayback() {
        return usesSharedPlayback(
            this.context,
            this.context.getComponent()?.properties?.syncPlayback !== false
        );
    }

    _mayRunFinishedActions() {
        return this.context.isHostActive?.() !== false
            && mayRunSharedPlaybackSideEffects(
                this.context,
                this.context.getComponent()?.properties?.syncPlayback !== false
            );
    }

    _cancelFinishedActions(reason = 'animation-completion-cancelled') {
        this._finishedGeneration += 1;
        this._finishedController?.abort(reason);
        this._finishedController = null;
    }

    setHostActive(active) {
        if (active !== false) return false;
        const hadPendingActions = !!this._finishedController;
        this._cancelFinishedActions('animation-host-inactive');
        return hadPendingActions;
    }

    async onReplicationRegistered({ restored = false } = {}) {
        if (this.destroyed || this.replicationInitialized) return false;
        this.replicationInitialized = true;
        if (!this.usesSharedPlayback()) return true;
        if (!this.context.replication.isAuthority()) {
            if (restored || this.hasReplicatedState) {
                this._setStatus();
                return true;
            }
            this.playbackState = 'stopped';
            this.action?.stop?.();
            this._setStatus();
            return true;
        }
        if (!restored && this.context.getComponent()?.properties?.autoplay === true) this.play();
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            restored ? { preserveRevision: true } : {}
        );
        return true;
    }

    captureReplicatedState() {
        const speed = this._speedFor();
        const mixerCycle = Number(this.action?._loopCount);
        const clock = sharedPlaybackSampleClock(this.context, this.sharedClockTracker);
        return createSharedPlaybackState({
            enabled: this.context.getComponent()?.properties?.syncPlayback !== false,
            time: Number(this.action?.time ?? this.playbackTime) || 0,
            playing: this.playbackState === 'playing',
            direction: speed < 0 ? -1 : 1,
            rate: Math.abs(speed),
            cycle: Number.isSafeInteger(mixerCycle) && mixerCycle >= 0
                ? mixerCycle : this.playbackCycle,
            transportRevision: this.transportRevision,
            sampledAt: clock.now,
            clockSynchronized: clock.synchronized,
            clockId: clock.id,
            phaseAge: clock.phaseAge,
            sourcePending: !this.action,
            pendingDistance: !this.action
                ? Math.min(MAX_PENDING_PLAYBACK_SECONDS, this.pendingSourceDistance)
                : 0,
            status: this.playbackState,
            clip: this.action?.getClip?.()?.name
                || this.transientClip
                || this.context.getComponent()?.properties?.clip
                || ''
        });
    }

    applyReplicatedState(state) {
        if (this.destroyed || !this.usesSharedPlayback() || state?.enabled !== true) return false;
        this.hasReplicatedState = true;
        this.pendingReplicatedState = { ...state };
        this.pendingReplicatedStateAnchored = false;
        this.transportRevision = Math.max(this.transportRevision, state.transportRevision || 0);
        this.transientClip = typeof state.clip === 'string' ? state.clip : null;
        const properties = this.context.getComponent()?.properties || {};
        const duration = Math.max(0, Number(this.action?.getClip?.()?.duration) || 0);
        const resolved = this._resolveReplicatedState(state, duration, properties);
        this.playbackTime = resolved.time;
        this.playbackCycle = resolved.cycle;
        if (!this.mixer) {
            const sampleAge = state.playing === true
                ? Math.max(0, (sharedPlaybackResolveNow(this.context, state)
                    - Number(state.sampledAt || 0)) / 1000)
                : 0;
            this.pendingSourceDistance = Math.min(
                MAX_PENDING_PLAYBACK_SECONDS,
                (state.sourcePending === true
                    ? Math.max(0, Number(state.pendingDistance) || 0)
                    : 0)
                    + sampleAge * Math.abs(Number(state.rate) || 0)
            );
            // Re-anchor the wire sample at receipt. Matching clocks contribute
            // transit age here; foreign/stale clocks contribute their explicit
            // phaseAge. Subsequent source-loading delay accumulates locally in
            // updateFrame, so readiness never has to compare clock domains a
            // second time or discard time spent waiting for the model.
            this.playbackTime = Math.max(0, Number(state.time) || 0);
            this.pendingReplicatedStateAnchored = true;
        }
        this.transientSpeed = resolved.direction * resolved.rate;
        this.playbackState = resolved.playing
            ? 'playing'
            : ['stopped', 'finished'].includes(state.status) ? state.status : 'paused';
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._applyPendingReplicatedState();
        this._setStatus();
        return true;
    }

    _applyPendingReplicatedState() {
        const wireState = this.pendingReplicatedState;
        if (!wireState || !this.mixer) return false;
        const state = this.pendingReplicatedStateAnchored
            ? {
                ...wireState,
                sourcePending: true,
                pendingDistance: this.pendingSourceDistance,
                // pendingDistance already contains all elapsed phase through
                // this receiver's source-ready boundary.
                sampledAt: 0,
                clockSynchronized: false,
                clockId: '',
                phaseAge: 0
            }
            : wireState;
        const properties = this.context.getComponent()?.properties || {};
        // A Three.js cross-fade is a local mixer schedule: clip and phase are
        // not enough to reconstruct its two action weights, warp state, and
        // start instant on a late follower. Shared playback therefore uses a
        // deterministic hard cut on authority and followers. This also clears
        // stale blend state left by an older sample before applying the exact
        // replicated phase below.
        if (!this._selectClip(properties, false)) return false;
        const duration = Math.max(0, Number(this.action?.getClip?.()?.duration) || 0);
        const resolved = this._resolveReplicatedState(state, duration, properties);
        this.playbackTime = resolved.time;
        this.playbackCycle = resolved.cycle;
        this.transientSpeed = resolved.direction * resolved.rate;
        if (this.mixer) this.mixer.timeScale = this._speedFor();
        this.playbackState = resolved.playing
            ? 'playing'
            : state.status === 'stopped' || state.status === 'finished'
                ? state.status : 'paused';
        if (this.action) {
            this.action.time = resolved.time;
            if ('_loopCount' in this.action) this.action._loopCount = resolved.cycle;
            this.action.enabled = true;
            if (this.playbackState === 'stopped') {
                this.action.stop();
            } else {
                // A paused late join still needs an active action so the
                // authority's exact pose is sampled immediately.
                this.action.play();
                this.action.paused = this.playbackState !== 'playing';
            }
            if (this.playbackState !== 'playing') this.mixer.update(0);
        }
        this.pendingReplicatedState = null;
        this.pendingReplicatedStateAnchored = false;
        this.pendingSourceDistance = 0;
        return true;
    }

    _resolveReplicatedState(state, duration, properties) {
        const mode = properties.loop === 'once' ? 'once' : 'repeat';
        let prepared = state;
        if (state?.sourcePending === true && duration > 0) {
            const pendingDistance = Math.max(0,
                Math.min(MAX_PENDING_PLAYBACK_SECONDS, Number(state.pendingDistance) || 0));
            let startTime = Math.max(0, Number(state.time) || 0);
            if (state.direction === -1 && startTime <= 1e-10) startTime = duration;
            const advanced = resolveSharedPlaybackState({
                ...state,
                time: startTime,
                playing: true,
                rate: 1,
                sampledAt: 0
            }, {
                now: pendingDistance * 1000,
                duration,
                mode
            });
            prepared = {
                ...state,
                time: advanced.time,
                cycle: advanced.cycle,
                sourcePending: false,
                pendingDistance: 0
            };
        }
        return resolveSharedPlaybackState(prepared, {
            now: sharedPlaybackResolveNow(this.context, state),
            duration,
            // Three stores PingPong action.time as a repeating raw clock and
            // mirrors its sampled clip time on odd loop counts. Resolve that
            // raw clock here, then restore the loop parity below.
            mode
        });
    }

    validateReplicatedCommand(name, args = {}) {
        if (!['play', 'pause', 'stop', 'toggle', 'restart'].includes(String(name || ''))) {
            return false;
        }
        if (!isRecord(args)) return false;
        if (args.clip !== undefined && (typeof args.clip !== 'string' || args.clip.length > 512)) {
            return false;
        }
        const speed = args.speed;
        return speed === undefined || Number.isFinite(Number(speed))
            && Math.abs(Number(speed)) <= MAX_PLAYBACK_SPEED;
    }

    executeReplicatedCommand(name, args = {}) {
        if (!this.validateReplicatedCommand(name, args)) return false;
        return this[name](args);
    }

    requestCommand(name, args = {}, source = null) {
        return requestSharedPlaybackCommand(this, name, args, source);
    }

    update(component, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* current source is still valid */ }
        const before = previous?.properties || {};
        const properties = component?.properties || {};
        if (JSON.stringify(before.animationAsset || null) !== JSON.stringify(properties.animationAsset || null)) {
            const generation = this.importedGeneration + 1;
            return this._loadImportedAnimation().then(() => {
                if (!this.destroyed && generation === this.importedGeneration) this._updateProperties(properties, before);
            });
        }
        this._updateProperties(properties, before);
    }

    _updateProperties(properties, before) {
        this._cancelFinishedActions('animation-component-updated');
        if (properties.avatarLocomotion !== true && properties.avatarFootPlanting !== true) {
            this.avatarLocomotion?.dispose(); this.avatarLocomotion = null;
        }
        // Editing a property supersedes the matching transient play override.
        if (before.clip !== properties.clip) this.transientClip = null;
        if (before.speed !== properties.speed) this.transientSpeed = null;
        this._refreshSource(false);
        if (this.avatarLocomotion && properties.avatarLocomotion === true) {
            // The shared avatar controller owns automatic transitions and
            // cadence. Re-selecting here would hard-cut a synchronized walk.
        } else if (this.source && before.clip !== properties.clip) {
            this._selectClip(properties, true);
        } else if (this.action) {
            this._configureAction(this.action, properties);
        }
        if (before.autoplay !== properties.autoplay) {
            if (properties.autoplay === true) {
                if (!this.usesSharedPlayback()
                    || this.context.replication?.isAuthority?.() === true) this.play();
            } else {
                this.stop();
            }
        }
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
    }

    updateFrame(deltaTime) {
        if (this.destroyed) return;
        this.avatarLocomotion?.restore();
        const elapsed = this.usesSharedPlayback()
            ? sharedPlaybackDelta(this.context, this.sharedClockTracker, deltaTime)
            : finiteNumber(deltaTime, 0, 0, 0.25);
        this._searchElapsed += finiteNumber(deltaTime, 0, 0, 0.25);
        const detached = this.source && !isDescendantOf(this.source, this.object?.mesh);
        if (detached || !this.source || this._searchElapsed >= 0.25) {
            this._searchElapsed = 0;
            this._refreshSource(detached);
        }
        if (this.mixer && this.action && this.playbackState === 'playing') {
            const properties = this.context.getComponent()?.properties || {};
            if ((properties.avatarLocomotion === true || properties.avatarFootPlanting === true)
                && this.context.grid && (this.avatarLocomotion || getModelAssetHumanoidBones(this.source).length)) {
                const scale = this.object.mesh.getWorldScale(new THREE.Vector3());
                if (this.avatarLocomotion && !scale.equals(this.avatarLocomotion.scale)) {
                    this.avatarLocomotion.dispose(); this.avatarLocomotion = null;
                }
                this.avatarLocomotion ||= new ModelAvatarLocomotion(this.context, this.source, this.mixer);
            }
            if (properties.avatarLocomotion === true && this.avatarLocomotion
                && (!this.usesSharedPlayback() || this.context.replication?.isAuthority?.() === true)) {
                const before = this.action;
                this.action = this.avatarLocomotion.update(deltaTime, properties.clip, this.action, properties.avatarFootPlanting === true);
                if (this.action !== before) this.transportRevision++;
            } else {
                const options = this.avatarLocomotion?.sample(deltaTime);
                this.mixer.timeScale = this._speedFor();
                this.mixer.update(Math.max(0, Number(elapsed) || 0));
                this.avatarLocomotion?.applyFeet(deltaTime, this.action, properties.avatarFootPlanting === true && options?.footPlanting !== false);
            }
            this.playbackTime = Number(this.action?.time) || 0;
            const mixerCycle = Number(this.action?._loopCount);
            if (Number.isSafeInteger(mixerCycle) && mixerCycle >= 0) {
                this.playbackCycle = mixerCycle;
            }
        } else if (this.playbackState === 'playing') {
            this.pendingSourceDistance = Math.min(
                MAX_PENDING_PLAYBACK_SECONDS,
                this.pendingSourceDistance
                    + Math.abs(this._speedFor()) * Math.max(0, Number(elapsed) || 0)
            );
        } else if (this.avatarLocomotion && this.action) {
            // Pausing or holding a one-shot's final pose must not release its
            // ground contacts on the next frame after restore().
            const options = this.avatarLocomotion.sample(deltaTime);
            this.avatarLocomotion.applyFeet(deltaTime, this.action,
                this.context.getComponent()?.properties?.avatarFootPlanting === true && options.footPlanting !== false);
        }
    }

    _speedFor(properties = this.context.getComponent()?.properties || {}) {
        if (properties.avatarLocomotion === true && this.avatarLocomotion
            && (!this.usesSharedPlayback() || this.context.replication?.isAuthority?.() === true)) {
            return this.avatarLocomotion.animation.active?.getEffectiveTimeScale() || 1;
        }
        return finiteNumber(
            this.transientSpeed ?? properties.speed,
            1,
            -MAX_PLAYBACK_SPEED,
            MAX_PLAYBACK_SPEED
        );
    }

    _findSource() {
        // Prefer the leased model owned by an attached Model component. Its
        // runtime gives us the correct animation root even when other child
        // visuals also carry clips.
        for (const record of this.context.host?.records?.values?.() || []) {
            if (record?.component?.type !== 'model' || record.component.enabled === false) continue;
            const candidate = record.runtime?.lease?.model || null;
            if (candidate && clipsOn(candidate).length && isDescendantOf(candidate, this.object?.mesh)) {
                return candidate;
            }
        }

        let source = null;
        this.object?.mesh?.traverse?.((candidate) => {
            if (!source && clipsOn(candidate).length) source = candidate;
        });
        return source;
    }

    _refreshSource(force) {
        const source = this._findSource();
        if (!source) {
            if (force || this.source) this._disposeMixer();
            this.context.setStatus('ready', 'Waiting for a model with animation clips');
            return false;
        }
        const clips = this._clipsForSource(source);
        const changed = source !== this.source
            || clips.length !== this.clips.length
            || clips.some((clip, index) => clip !== this.clips[index]);
        if (!changed && !force) return true;

        const desiredState = this.playbackState;
        const desiredTime = Number(this.action?.time ?? this.playbackTime) || 0;
        const mixerCycle = Number(this.action?._loopCount);
        const desiredCycle = Number.isSafeInteger(mixerCycle) && mixerCycle >= 0
            ? mixerCycle : this.playbackCycle;
        const pendingDistance = this.pendingSourceDistance;
        this.playbackTime = desiredTime;
        this.playbackCycle = desiredCycle;
        const previousLocomotion = source === this.source ? this.avatarLocomotion : null;
        this._disposeMixer();
        this.source = source;
        this.clips = clips;
        this.mixer = new THREE.AnimationMixer(source);
        // Loading another imported clip must not recalibrate planted feet
        // from a bowed/crouched pose. Preserve the rig's original rest frame.
        if (previousLocomotion) {
            this.avatarLocomotion = previousLocomotion;
            previousLocomotion.bindMixer(this.mixer);
        }
        this.mixer.addEventListener('finished', this._onMixerFinished);
        this.playbackState = desiredState === 'finished' ? 'stopped' : desiredState;
        this._selectClip(this.context.getComponent()?.properties || {}, false);
        if (this.pendingReplicatedState) this._applyPendingReplicatedState();
        else if (this.action && ['playing', 'paused'].includes(desiredState)) {
            const duration = Math.max(0, Number(this.action.getClip?.()?.duration) || 0);
            const properties = this.context.getComponent()?.properties || {};
            const speed = this._speedFor(properties);
            const resolved = this._resolveReplicatedState({
                time: desiredTime,
                playing: false,
                direction: speed < 0 ? -1 : 1,
                rate: Math.abs(speed),
                cycle: desiredCycle,
                sampledAt: 0,
                sourcePending: true,
                pendingDistance
            }, duration, properties);
            this.action.enabled = true;
            this.action.play();
            this.action.time = resolved.time;
            if ('_loopCount' in this.action) this.action._loopCount = resolved.cycle;
            this.action.paused = desiredState !== 'playing';
            this.playbackState = desiredState;
            this.playbackTime = resolved.time;
            this.playbackCycle = resolved.cycle;
            this.mixer.update(0);
        }
        this.pendingSourceDistance = 0;
        this._setStatus();
        return true;
    }

    _clipFor(properties) {
        const requested = String(this.transientClip ?? properties.clip ?? '').trim();
        if (!requested) return this.clips[0] || null;
        // A replicated imported clip can arrive before its asset. Keep that
        // intent pending instead of publishing an unrelated fallback clip.
        if (requested.startsWith('Grid Imported / ')) return this.clips.find(clip => clip.name === requested) || null;
        return this.clips.find((clip) => clip.name === requested)
            || this.clips.find((clip) => clip.name.toLocaleLowerCase() === requested.toLocaleLowerCase())
            || this.clips[0]
            || null;
    }

    _selectClip(properties, crossFade, fadeSeconds = null) {
        if (!this.mixer) return false;
        const clip = this._clipFor(properties);
        if (!clip) {
            this.mixer.stopAllAction();
            this.action = null;
            return false;
        }
        const next = this.mixer.clipAction(clip, this.source);
        this._configureAction(next, properties);
        const allowCrossFade = crossFade === true && !this.usesSharedPlayback();
        if (next === this.action) {
            if (!allowCrossFade) this._hardCutToAction(next);
            return true;
        }

        const previous = this.action;
        this.action = next;
        if (this.playbackState === 'finished') this.playbackState = 'stopped';
        if (this.playbackState === 'playing') {
            next.reset().play();
            this._alignReversedOnce(next, properties);
            const clipDuration = Math.max(0, Number(clip.duration) || 0);
            if (clipDuration > 0 && this.playbackTime > 0) {
                if (properties.loop === 'once') {
                    next.time = Math.min(clipDuration, this.playbackTime);
                } else if (properties.loop === 'ping-pong') {
                    const phase = this.playbackTime % (clipDuration * 2);
                    next.time = phase <= clipDuration
                        ? phase : clipDuration * 2 - phase;
                } else {
                    next.time = this.playbackTime % clipDuration;
                }
            }
            const duration = finiteNumber(fadeSeconds ?? properties.crossFade, 0.2, 0, 10);
            if (allowCrossFade && previous && duration > 0) {
                previous.crossFadeTo(next, duration, true);
            } else {
                this._hardCutToAction(next);
            }
        } else {
            this._hardCutToAction(next);
        }
        return true;
    }

    _hardCutToAction(selected) {
        if (!selected || !this.mixer) return;
        // stopFading/stopWarping are important when a replicated baseline
        // supersedes blend state that was already scheduled locally. stop()
        // alone deactivates the old action, but the selected action could keep
        // a partial weight or warped time scale from that stale transition.
        for (const clip of this.clips) {
            const candidate = this.mixer.existingAction?.(clip, this.source);
            if (!candidate) continue;
            candidate.stopFading?.();
            candidate.stopWarping?.();
            if (candidate !== selected) candidate.stop();
        }
        selected.stopFading?.();
        selected.stopWarping?.();
        selected.enabled = true;
        selected.setEffectiveWeight?.(1);
        selected.setEffectiveTimeScale?.(1);
    }

    _configureAction(action, properties) {
        const loopName = LOOP_MODES[properties.loop] ? properties.loop : 'repeat';
        action.setLoop(LOOP_MODES[loopName], loopName === 'once' ? 1 : Infinity);
        action.clampWhenFinished = loopName === 'once';
        if (this.mixer) this.mixer.timeScale = this._speedFor(properties);
    }

    // Reversed one-shots and ping-pong clips must start from the clip's end.
    // In particular, Three leaves a new reverse PingPong action at the private
    // -1 loop sentinel until its first update. Serializing that sentinel as
    // cycle zero makes a late join choose the opposite ping-pong leg. Starting
    // at the end with an explicit zero loop count gives authority and follower
    // the same raw-clock/parity representation from the command baseline on.
    _alignReversedOnce(action, properties = this.context.getComponent()?.properties || {}) {
        if (!action) return;
        const loopName = LOOP_MODES[properties.loop] ? properties.loop : 'repeat';
        if (!['once', 'ping-pong'].includes(loopName) || this._speedFor(properties) >= 0) return;
        if (action.time === 0) {
            action.time = action.getClip?.()?.duration || 0;
            if (loopName === 'ping-pong' && '_loopCount' in action) action._loopCount = 0;
        }
    }

    play(args = {}) {
        if (this.destroyed) return false;
        const request = isRecord(args) ? args : {};
        const requestedClip = typeof request.clip === 'string' ? request.clip.trim() : '';
        const requestedSpeed = finiteNumber(
            request.speed, null, -MAX_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED);
        if (requestedSpeed !== null) this.transientSpeed = requestedSpeed;
        if (requestedClip) this.transientClip = requestedClip;
        // Treat controls as desired playback state even while an asynchronous
        // Model component is still loading. The next source discovery then
        // honors the user's most recent action instead of reverting to autoplay.
        const restartFromEnd = this.playbackState === 'finished';
        this.playbackState = 'playing';
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        if (!this.source && !this._refreshSource(false)) {
            this._setStatus();
            return true;
        }
        const properties = this.context.getComponent()?.properties || {};
        const fadeSeconds = finiteNumber(request.fadeSeconds, null, 0, 10);
        if (requestedClip) {
            if (!this._selectClip(properties, true, fadeSeconds)) return false;
        } else if (!this.action && !this._selectClip(properties, false)) {
            return false;
        }
        if (restartFromEnd) this.action.reset();
        this._alignReversedOnce(this.action, properties);
        this.action.enabled = true;
        this.action.paused = false;
        this.action.play();
        this.playbackTime = Number(this.action.time) || 0;
        this.playbackState = 'playing';
        this._setStatus();
        return true;
    }

    pause() {
        if (this.destroyed) return false;
        this.playbackState = 'paused';
        if (this.action) this.action.paused = true;
        this.playbackTime = Number(this.action?.time ?? this.playbackTime) || 0;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
        return true;
    }

    stop() {
        if (this.destroyed) return false;
        this.action?.stop?.();
        this.playbackState = 'stopped';
        this.playbackTime = 0;
        this.playbackCycle = 0;
        this.pendingSourceDistance = 0;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
        return true;
    }

    toggle() {
        return this.playbackState === 'playing' ? this.pause() : this.play();
    }

    restart(args = {}) {
        if (this.destroyed) return false;
        const request = isRecord(args) ? args : {};
        const requestedClip = typeof request.clip === 'string' ? request.clip.trim() : '';
        this.playbackTime = 0;
        this.playbackCycle = 0;
        this.pendingSourceDistance = 0;
        if (requestedClip) {
            this.transientClip = requestedClip;
            if (this.mixer) {
                // A restart is a hard cut, so switch clips without a fade.
                this.playbackState = 'playing';
                this._selectClip(this.context.getComponent()?.properties || {}, false);
            }
        }
        if (!this.action) {
            this.play();
            if (!this.action) return true;
        }
        this.action.reset();
        this._alignReversedOnce(this.action);
        this.action.paused = false;
        this.action.enabled = true;
        this.action.play();
        this.playbackTime = Number(this.action.time) || 0;
        this.playbackCycle = 0;
        this.transportRevision++;
        this.playbackState = 'playing';
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
        return true;
    }

    async _handleFinished(event) {
        if (!this._mayRunFinishedActions()) return;
        this._cancelFinishedActions('animation-completion-replaced');
        const controller = new AbortController();
        this._finishedController = controller;
        const component = this.context.getComponent();
        const clip = event?.action?.getClip?.()?.name || '';
        const generation = this._finishedGeneration;
        try {
            for (const action of component?.properties?.onFinished || []) {
                if (this.destroyed || generation !== this._finishedGeneration
                    || !this._mayRunFinishedActions()) return;
                await this.context.manager?.executeTriggerAction?.(this.context.host, action, {
                    type: 'animation-finished',
                    animationComponentId: component.id,
                    clip,
                    _actionSignal: controller.signal
                });
            }
            if (this.destroyed || generation !== this._finishedGeneration
                || !this._mayRunFinishedActions()) return;
            // Message triggers on this object can chain from the completion too.
            this.context.manager?.emitMessage?.(this.context.target, 'animation-finished', {
                clip,
                componentId: component?.id || null
            }, {
                objectId: this.context.target?.id || null,
                componentId: component?.id || null
            });
        } finally {
            if (this._finishedController === controller) {
                this._finishedController = null;
            }
        }
    }

    getEditorState() {
        return {
            clips: this.clips
                .map((clip) => String(clip?.name ?? ''))
                .filter((name) => name),
            activeClip: this.action?.getClip?.()?.name || null,
            playbackState: this.playbackState,
            ...(this.avatarLocomotion ? { locomotion: this.avatarLocomotion.status() } : {}),
            playing: this.playbackState === 'playing'
        };
    }

    _setStatus() {
        if (!this.clips.length) {
            this.context.setStatus('ready', 'Waiting for a model with animation clips');
            return;
        }
        const active = this.action?.getClip?.()?.name || this.clips[0]?.name || 'Unnamed';
        const names = this.clips.slice(0, 6).map((clip) => clip.name || 'Unnamed').join(', ');
        const more = this.clips.length > 6 ? ` +${this.clips.length - 6} more` : '';
        this.context.setStatus('ready', `${active} · ${this.playbackState} · clips: ${names}${more}`);
    }

    _disposeMixer() {
        this.avatarLocomotion?.dispose(); this.avatarLocomotion = null;
        if (this.mixer) {
            this.mixer.removeEventListener('finished', this._onMixerFinished);
            this.mixer.stopAllAction();
            if (this.source) this.mixer.uncacheRoot(this.source);
        }
        this.mixer = null;
        this.action = null;
        this.source = null;
        this.clips = [];
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this._cancelFinishedActions('animation-runtime-destroyed');
        this.needsUpdate = false;
        ++this.importedGeneration;
        if (this.importedReference) this.context.releaseAsset(this.importedReference);
        this.importedReference = this.importedMotion = this.importedClip = this.importedSource = null;
        this._disposeMixer();
    }
}

function animationAction(displayName, command) {
    return {
        displayName,
        execute(runtime, args, _context, source) {
            return runtime.requestCommand(command, args, source);
        }
    };
}

function validateModelAnimation(component) {
    const errors = validateComponentActions(
        component.properties?.onFinished || [],
        'properties.onFinished'
    );
    const asset = component.properties?.animationAsset;
    if (asset && (!emoteFileFormat(asset.name) || !Number.isFinite(asset.size) || asset.size < 28 || asset.size > EMOTE_FILE_LIMIT)) {
        errors.push({ path: 'properties.animationAsset', message: 'Choose a VRMA, FBX or BVH animation up to 8 MiB.' });
    }
    return errors;
}

export function createModelAnimationComponentDefinition() {
    return {
        type: 'model-animation',
        version: 1,
        displayName: 'Model Animation',
        description: 'Plays the animations that came with a 3D model.',
        keywords: ['walk', 'dance', 'clip', 'animate', 'character'],
        essentials: ['animationAsset', 'clip', 'autoplay', 'loop', 'speed'],
        category: 'Animation',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: false,
        defaultProperties: {
            clip: '',
            animationAsset: null,
            avatarLocomotion: false,
            avatarFootPlanting: false,
            speed: 1,
            loop: 'repeat',
            autoplay: true,
            syncPlayback: true,
            crossFade: 0.2,
            onFinished: []
        },
        propertySchema: {
            avatarLocomotion: {
                type: 'boolean', label: 'Automatic avatar locomotion',
                description: 'For VRMs, use player walking transitions and speed-matched strides. Turn off for a selected emote.'
            },
            avatarFootPlanting: {
                type: 'boolean', label: 'Avatar foot planting IK',
                description: 'Keep VRM feet supported by walkable surfaces, including during grounded emotes. Turn off for intentional free-leg or airborne animation.'
            },
            animationAsset: {
                type: 'asset', label: 'Imported humanoid animation',
                description: 'Optional VRMA, FBX or BVH motion for a VRM model. Select its Grid Imported clip after loading.'
            },
            clip: {
                type: 'string',
                editor: 'runtime-enum',
                runtimeOptions: 'clips',
                label: 'Clip name',
                placeholder: 'Blank uses the first clip',
                description: 'Available clip names appear after the model loads; a typed name is kept even when it is not in the list.'
            },
            speed: {
                type: 'number', label: 'Playback speed', min: -8, max: 8, step: 0.05,
                description: 'Negative speeds play the clip in reverse.'
            },
            loop: {
                type: 'enum',
                label: 'Loop mode',
                options: [
                    { value: 'repeat', label: 'Repeat' },
                    { value: 'once', label: 'Once' },
                    { value: 'ping-pong', label: 'Ping-pong' }
                ]
            },
            autoplay: { type: 'boolean', label: 'Autoplay' },
            syncPlayback: {
                type: 'boolean',
                label: 'Synchronize playback',
                description: 'Aligns clip, play state, and phase for visitors without sending animation frames.'
            },
            crossFade: { type: 'number', label: 'Cross-fade seconds', min: 0, max: 10, step: 0.05 },
            onFinished: {
                type: 'actions',
                label: 'On finished',
                description: 'Runs when a non-looping clip reaches its end.',
                supportedActions: [...SUPPORTED_TRIGGER_ACTIONS]
            }
        },
        actions: {
            // Play accepts optional transient `{ clip, fadeSeconds, speed }`
            // arguments and restart accepts `{ clip }`; neither mutates the
            // authored component properties.
            play: animationAction('Play animation', 'play'),
            pause: animationAction('Pause animation', 'pause'),
            stop: animationAction('Stop animation', 'stop'),
            toggle: animationAction('Toggle animation', 'toggle'),
            restart: animationAction('Restart animation', 'restart')
        },
        replication: createSharedPlaybackReplication({
            commands: ['play', 'pause', 'stop', 'toggle', 'restart'],
            snapshotHz: 2,
            validateState: (state) => typeof state.status === 'string'
                && ['playing', 'paused', 'stopped', 'finished'].includes(state.status)
                && typeof state.clip === 'string'
                && state.clip.length <= 512
                && (state.sourcePending === undefined || typeof state.sourcePending === 'boolean')
                && (state.pendingDistance === undefined
                    || Number.isFinite(state.pendingDistance)
                        && state.pendingDistance >= 0
                        && state.pendingDistance <= MAX_PENDING_PLAYBACK_SECONDS)
                && state.playing === (state.status === 'playing')
        }),
        validate: validateModelAnimation,
        createRuntime: (context) => new ModelAnimationComponentRuntime(context)
    };
}
