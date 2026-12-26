// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    ANIMATION_CLOCKS,
    ANIMATION_LIMITS,
    ANIMATION_SOURCE_LIBRARY_SCHEMA,
    ANIMATION_SOURCE_LIBRARY_VERSION,
    TIMELINE_ASSET_SCHEMA,
    TIMELINE_ASSET_VERSION,
    advancePlaybackClock,
    animationBindingKey,
    evaluateTimeline,
    normalizeAnimationSourceLibrary,
    normalizeTimelineAsset,
    serializeAnimationCueValue,
    validateAnimationSourceLibrary,
    validateTimelineAsset
} from '../AnimationAssets.js';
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
import { validateComponentActions } from './TriggerComponent.js';

export const TIMELINE_COMPONENT_TYPE = 'timeline';
export const TIMELINE_COMPONENT_VERSION = 1;
export const TIMELINE_CLOCK_STATE_VERSION = 1;

const DEFAULT_SOURCE_ASSETS = Object.freeze({
    version: ANIMATION_SOURCE_LIBRARY_VERSION,
    clips: [],
    timelines: []
});

const DEFAULT_TIMELINE = Object.freeze({
    id: 'main',
    version: TIMELINE_ASSET_VERSION,
    name: 'Timeline',
    duration: 5,
    tracks: []
});

const DEFAULTS = Object.freeze({
    sourceAssets: DEFAULT_SOURCE_ASSETS,
    timelineAsset: DEFAULT_TIMELINE,
    autoplay: false,
    loopMode: 'once',
    speed: 1,
    clock: 'replicated',
    replicateClock: true
});

function clone(value, fallback = null) {
    if (value === undefined) return fallback;
    try {
        return structuredClone(value);
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return fallback;
        }
    }
}

function finite(value, fallback = 0) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
}

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cameraDirectorFor(context) {
    const scene = context.grid.modules.get('core.scene');
    return scene?.api?.getCameraDirector?.() || scene?.cameraDirector || null;
}

function targetObjectId(target, sourceTarget) {
    if (!target || target.objectId === 'self' || !target.objectId) {
        return sourceTarget?.kind === 'object' ? sourceTarget.id : null;
    }
    return target.objectId;
}

export function normalizeTimelineComponentProperties(raw = {}) {
    return {
        sourceAssets: normalizeAnimationSourceLibrary(raw.sourceAssets || DEFAULT_SOURCE_ASSETS),
        timelineAsset: normalizeTimelineAsset(raw.timelineAsset || DEFAULT_TIMELINE),
        autoplay: raw.autoplay === true,
        loopMode: ['once', 'loop', 'ping-pong'].includes(raw.loopMode)
            ? raw.loopMode
            : DEFAULTS.loopMode,
        speed: clamp(finite(raw.speed, DEFAULTS.speed), 0.01, 64),
        clock: ANIMATION_CLOCKS.includes(raw.clock) ? raw.clock : DEFAULTS.clock,
        replicateClock: raw.replicateClock === true
    };
}

function readSeekTime(args, fallback = 0) {
    if (typeof args === 'number') return args;
    if (!isRecord(args)) return fallback;
    for (const key of ['seconds', 'time', 'currentTime', 'value']) {
        if (Number.isFinite(Number(args[key]))) return Number(args[key]);
    }
    return fallback;
}

function cueTargetComponentId(cue) {
    return cue?.target?.kind === 'component' && typeof cue.target.componentId === 'string'
        ? cue.target.componentId
        : null;
}

/**
 * Timeline runtime state is intentionally disjoint from component properties.
 * Playback, preview, recording drafts, cue de-duplication, and replicated clock
 * samples never enter persistence unless an explicit authoring action returns a
 * sourceAssets patch to the editor/transaction API.
 */
export class TimelineComponentRuntime {
    constructor(context) {
        this.context = context;
        this.playbackOwner = Object.freeze({
            type: TIMELINE_COMPONENT_TYPE,
            componentId: context.component?.id || null,
            role: 'playback',
            generation: Symbol('timeline-playback')
        });
        this.previewOwner = Object.freeze({
            type: TIMELINE_COMPONENT_TYPE,
            componentId: context.component?.id || null,
            role: 'preview',
            generation: Symbol('timeline-preview')
        });
        this.properties = null;
        this.playhead = 0;
        this.direction = 1;
        this.cycle = 0;
        this.started = false;
        this.playing = false;
        this.ended = false;
        this.previewing = false;
        this.previewTime = 0;
        this.previewCameraLease = null;
        this.previewCameraId = null;
        this.playbackCameraId = null;
        this.pendingSegments = [];
        this.needsPresentation = false;
        this.diagnostics = [];
        this.lastEvaluation = null;
        this.dispatchedCueKeys = new Set();
        this.sequenceControllers = new Set();
        this.sequenceGeneration = 0;
        this.recording = null;
        this.recordSampleAccumulator = 0;
        this.replicatedClock = null;
        this.lastReplicatedClock = null;
        this.transportRevision = 0;
        this.replicationInitialized = false;
        this.playbackState = 'stopped';
        this.hasReplicatedState = false;
        this.sharedClockTracker = {};
        this.destroyed = false;
        this.scheduleTasks = [
            {
                id: 'timeline-fixed-clock',
                phase: 'fixed',
                method: 'fixedFrame',
                continuous: true,
                dirty: true,
                budgets: { cpuMs: 2 }
            },
            {
                id: 'timeline-variable-clock',
                phase: 'update',
                method: 'updateFrame',
                continuous: true,
                dirty: true,
                budgets: { cpuMs: 2 }
            },
            {
                id: 'timeline-presentation',
                phase: 'late-transform',
                method: 'presentFrame',
                continuous: true,
                dirty: true,
                budgets: { cpuMs: 4 }
            }
        ];
    }

    start() {
        this.properties = normalizeTimelineComponentProperties(
            this.context.getComponent()?.properties || {}
        );
        this.playhead = this.direction > 0 ? 0 : this.properties.timelineAsset.duration;
        this.playing = this.usesSharedPlayback() ? false : this.properties.autoplay;
        this.playbackState = this.playing ? 'playing' : 'stopped';
        this.needsPresentation = this.playing;
        if (this.playing) this._presentPlayback([], { fireCues: false });
        this._setStatus();
    }

    usesSharedPlayback() {
        return usesSharedPlayback(
            this.context,
            this.properties?.clock === 'replicated' && this.properties?.replicateClock === true
        );
    }

    _mayRunPlaybackSideEffects() {
        return mayRunSharedPlaybackSideEffects(
            this.context,
            this.properties?.clock === 'replicated' && this.properties?.replicateClock === true
        );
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
            this.playing = false;
            this.playbackState = 'stopped';
            this.pendingSegments.length = 0;
            this._setStatus();
            return true;
        }
        if (!restored && this.properties.autoplay) this.play();
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            restored ? { preserveRevision: true } : {}
        );
        return true;
    }

    captureReplicatedState() {
        const enabled = this.properties?.clock === 'replicated'
            && this.properties?.replicateClock === true;
        const clock = sharedPlaybackSampleClock(this.context, this.sharedClockTracker);
        return createSharedPlaybackState({
            enabled,
            time: this.playhead,
            playing: this.playing,
            direction: this.direction,
            rate: this.properties?.speed || 1,
            cycle: this.cycle,
            transportRevision: this.transportRevision,
            sampledAt: clock.now,
            clockSynchronized: clock.synchronized,
            clockId: clock.id,
            phaseAge: clock.phaseAge,
            status: this.playbackState
        });
    }

    applyReplicatedState(state) {
        if (this.destroyed || !this.usesSharedPlayback() || state?.enabled !== true) return false;
        this.hasReplicatedState = true;
        const resolved = resolveSharedPlaybackState(state, {
            now: sharedPlaybackResolveNow(this.context, state),
            duration: this.properties.timelineAsset.duration,
            mode: this.properties.loopMode
        });
        this.playhead = resolved.time;
        this.direction = resolved.direction;
        this.cycle = resolved.cycle;
        this.playing = resolved.playing;
        this.ended = !resolved.playing && state.status === 'ended';
        this.playbackState = resolved.playing
            ? 'playing'
            : state.status === 'stopped' || state.status === 'ended'
                ? state.status : 'paused';
        this.started = state.status !== 'stopped';
        this.transportRevision = Math.max(this.transportRevision, state.transportRevision || 0);
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this.pendingSegments.length = 0;
        this.dispatchedCueKeys.clear();
        this.needsPresentation = this.playbackState !== 'stopped';
        if (this.playbackState === 'stopped') {
            this._clearContributions(this.playbackOwner);
            if (this.playbackCameraId) {
                cameraDirectorFor(this.context)?.release?.({
                    cameraId: this.playbackCameraId,
                    reason: 'timeline-stopped',
                    immediate: true
                });
                this.playbackCameraId = null;
            }
        } else {
            this._presentPlayback([], { fireCues: false });
        }
        this._setStatus();
        return true;
    }

    validateReplicatedCommand(name, args = {}) {
        if (!['play', 'pause', 'stop', 'reverse', 'seek'].includes(String(name || ''))) {
            return false;
        }
        if (typeof args === 'number') return name === 'seek' && Number.isFinite(args);
        if (!isRecord(args)) return false;
        if (name === 'seek') return Number.isFinite(readSeekTime(args, NaN));
        if (name === 'play' && args?.from !== undefined
            && !Number.isFinite(Number(args.from))) return false;
        return true;
    }

    executeReplicatedCommand(name, args = {}) {
        if (!this.validateReplicatedCommand(name, args)) return false;
        if (name === 'seek') return this._seekPlayback(args);
        return this[name](args);
    }

    requestCommand(name, args = {}, source = null) {
        return requestSharedPlaybackCommand(this, name, args, source);
    }

    update(nextComponent) {
        this.sequenceGeneration++;
        this._abortSequences();
        this.cancelRecord();
        const next = normalizeTimelineComponentProperties(nextComponent?.properties || {});
        const previousDuration = this.properties?.timelineAsset?.duration || next.timelineAsset.duration;
        const progress = previousDuration > 0 ? this.playhead / previousDuration : 0;
        this.properties = next;
        this.playhead = clamp(progress * next.timelineAsset.duration, 0, next.timelineAsset.duration);
        this.pendingSegments.length = 0;
        this.dispatchedCueKeys.clear();
        this.started = false;
        this.ended = false;
        if (!this.playing && this.playbackState === 'ended') this.playbackState = 'paused';
        if (next.autoplay && !this.playing && (!this.usesSharedPlayback()
            || this.context.replication?.isAuthority?.() === true)) {
            this.playing = true;
            this.playbackState = 'playing';
        }
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this.needsPresentation = true;
        if (this.previewing) this.seekPreview({ seconds: this.previewTime });
        this._setStatus();
    }

    fixedFrame(deltaTime) {
        if (this.properties?.clock !== 'fixed') return;
        this._advance(deltaTime);
    }

    updateFrame(deltaTime, frame = {}) {
        if (this.properties?.clock === 'scaled') {
            this._advance(deltaTime);
        } else if (this.properties?.clock === 'real') {
            this._advance(frame.acceptedRealDelta ?? frame.realDelta ?? deltaTime);
        } else if (this.properties?.clock === 'replicated') {
            if (this.replicatedClock) {
                this._consumeReplicatedClock();
                if (this.usesSharedPlayback()) {
                    reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
                }
            }
            this._advance(this.usesSharedPlayback()
                ? sharedPlaybackDelta(this.context, this.sharedClockTracker, deltaTime)
                : deltaTime);
        }
    }

    presentFrame(deltaTime) {
        if (this.destroyed) return;
        if (this.needsPresentation || this.playing) {
            const segments = this.pendingSegments.splice(0, this.pendingSegments.length);
            this.needsPresentation = false;
            this._presentPlayback(segments, { fireCues: this._mayRunPlaybackSideEffects() });
        }
        if (this.recording) this._sampleRecording(Math.max(0, finite(deltaTime, 0)));
    }

    _advance(deltaTime) {
        if (!this.playing || this.destroyed) return;
        const duration = this.properties.timelineAsset.duration;
        const advanced = advancePlaybackClock({
            time: this.playhead,
            direction: this.direction,
            cycle: this.cycle,
            playing: this.playing,
            started: this.started
        }, Math.max(0, finite(deltaTime, 0)), duration, {
            mode: this.properties.loopMode,
            speed: this.properties.speed
        });
        this.playhead = advanced.time;
        this.direction = advanced.direction;
        this.cycle = advanced.cycle;
        this.playing = advanced.playing;
        this.started = advanced.started;
        this.ended = advanced.ended;
        this.playbackState = advanced.ended
            ? 'ended'
            : advanced.playing ? 'playing' : this.playbackState;
        this.pendingSegments.push(...advanced.segments);
        if (advanced.truncatedSegments > 0) {
            this._diagnostic(
                'warning',
                `${advanced.truncatedSegments} timeline segments were skipped after a large clock delta`,
                'segment-budget'
            );
        }
        if (this.pendingSegments.length > ANIMATION_LIMITS.maxCuesPerFrame) {
            this.pendingSegments.splice(
                0,
                this.pendingSegments.length - ANIMATION_LIMITS.maxCuesPerFrame
            );
            this._diagnostic('warning', 'Timeline segment budget was exhausted', 'segment-budget');
        }
        this.needsPresentation = true;
        if (advanced.ended && this._mayRunPlaybackSideEffects()) {
            this.context.grid.modules.emit('component:timeline-complete', {
                target: { ...this.context.target },
                componentId: this.context.getComponent()?.id,
                time: this.playhead,
                direction: this.direction
            });
        }
    }

    _consumeReplicatedClock() {
        const sample = this.replicatedClock;
        this.replicatedClock = null;
        const duration = this.properties.timelineAsset.duration;
        const previous = this.playhead;
        const next = clamp(finite(sample.time, previous), 0, duration);
        const direction = sample.direction === -1 ? -1 : 1;
        // Replicated revisions/ticks are monotonic and prevalidated by Tier 12.
        // A correction updates presentation without replaying authoritative cues.
        this.playhead = next;
        this.direction = direction;
        this.cycle = Math.max(this.cycle, Math.floor(finite(sample.cycle, this.cycle)));
        this.playing = sample.playing !== false;
        this.playbackState = this.playing ? 'playing' : 'paused';
        this.started = true;
        this.pendingSegments.length = 0;
        this.needsPresentation = Math.abs(previous - next) > 1e-10 || sample.force === true;
    }

    _preparedLibrary() {
        return {
            clips: new Map(this.properties.sourceAssets.clips.map((clip) => [clip.id, clip])),
            timelines: new Map(this.properties.sourceAssets.timelines.map((timeline) => [timeline.id, timeline]))
        };
    }

    _evaluate(time, segments) {
        return evaluateTimeline(
            this.properties.timelineAsset,
            this._preparedLibrary(),
            time,
            { prepared: true, segments }
        );
    }

    _presentPlayback(segments, { fireCues }) {
        const evaluation = this._evaluate(this.playhead, segments);
        this.lastEvaluation = evaluation;
        this._replaceEvaluationDiagnostics(evaluation.diagnostics);
        this._applyContributions(this.playbackOwner, evaluation.contributions, {
            preview: false,
            time: this.playhead
        });
        this._applyPlaybackCamera(evaluation.camera);
        if (fireCues && segments.length) void this._dispatchCues(evaluation.cues);
        this._setStatus();
    }

    _bindingManager() {
        return this.context.manager?.animationBindings || this.context.manager;
    }

    _applyContributions(ownerToken, contributions, options) {
        const bindings = this._bindingManager();
        const apply = bindings?.applyAnimationContributions
            || bindings?.applyContributions;
        if (typeof apply !== 'function') {
            if (contributions.length) {
                this._diagnostic(
                    'error',
                    'Animation binding service is unavailable',
                    'binding-service-unavailable'
                );
            }
            return false;
        }
        try {
            const result = apply.call(bindings, ownerToken, contributions, {
                ...options,
                sourceTarget: { ...this.context.target },
                sourceComponentId: this.context.getComponent()?.id
            });
            for (const diagnostic of result?.diagnostics || []) {
                this._diagnostic(
                    diagnostic.level || 'warning',
                    diagnostic.message || String(diagnostic),
                    diagnostic.code || 'binding'
                );
            }
            return result !== false;
        } catch (error) {
            this._diagnostic('error', error?.message || String(error), 'binding-failure');
            return false;
        }
    }

    _clearContributions(ownerToken) {
        const bindings = this._bindingManager();
        const clear = bindings?.clearAnimationContributions
            || bindings?.clearContributions;
        if (typeof clear !== 'function') return false;
        try {
            return clear.call(bindings, ownerToken) !== false;
        } catch (error) {
            this._diagnostic('warning', error?.message || String(error), 'binding-clear-failure');
            return false;
        }
    }

    _applyPlaybackCamera(camera) {
        const director = cameraDirectorFor(this.context);
        if (!director) return;
        if (!camera) {
            if (this.playbackCameraId) {
                director.release?.({
                    cameraId: this.playbackCameraId,
                    reason: 'timeline-camera-ended',
                    immediate: true
                });
                this.playbackCameraId = null;
            }
            return;
        }
        if (this.playbackCameraId === camera.cameraId
            && director.getState?.().activeId === camera.cameraId) return;
        const activated = director.requestActivation?.(camera.cameraId, {
            reason: 'timeline',
            explicit: false,
            blendSeconds: camera.blendSeconds
        });
        if (activated) {
            this.playbackCameraId = camera.cameraId;
        } else {
            this._diagnostic(
                'warning',
                `Camera '${camera.cameraId}' was unavailable or not locally consented`,
                'camera-activation-rejected'
            );
        }
    }

    _applyPreview(time) {
        const evaluation = this._evaluate(time, []);
        this.lastEvaluation = evaluation;
        this._replaceEvaluationDiagnostics(evaluation.diagnostics);
        this._applyContributions(this.previewOwner, evaluation.contributions, {
            preview: true,
            time
        });
        const director = cameraDirectorFor(this.context);
        const camera = evaluation.camera;
        if (!camera) {
            this._endPreviewCamera();
        } else if (camera.cameraId !== this.previewCameraId) {
            this._endPreviewCamera();
            this.previewCameraLease = director?.beginPreview?.(camera.cameraId, {
                blendSeconds: 0,
                restoreBlendSeconds: 0,
                reason: 'manual',
                explicit: true
            }) || null;
            this.previewCameraId = this.previewCameraLease ? camera.cameraId : null;
            if (!this.previewCameraLease) {
                this._diagnostic(
                    'warning',
                    `Preview camera '${camera.cameraId}' is unavailable`,
                    'preview-camera-missing'
                );
            }
        }
        this._setStatus();
    }

    _endPreviewCamera() {
        const lease = this.previewCameraLease;
        this.previewCameraLease = null;
        this.previewCameraId = null;
        return lease?.end?.() === true;
    }

    async _dispatchCues(cues) {
        const generation = this.sequenceGeneration;
        for (const cue of cues.slice(0, ANIMATION_LIMITS.maxCuesPerFrame)) {
            if (this.destroyed || generation !== this.sequenceGeneration) return;
            if (this.dispatchedCueKeys.has(cue.id)) continue;
            this.dispatchedCueKeys.add(cue.id);
            if (this.dispatchedCueKeys.size > 2048) {
                this.dispatchedCueKeys.delete(this.dispatchedCueKeys.values().next().value);
            }
            try {
                await this._dispatchCue(cue, generation);
            } catch (error) {
                if (!this.destroyed && generation === this.sequenceGeneration) {
                    this._diagnostic('error', error?.message || String(error), 'cue-failure');
                }
            }
        }
    }

    async _dispatchCue(cue, generation) {
        const manager = this.context.manager;
        if (cue.kind === 'model-animation') {
            const componentId = cueTargetComponentId(cue);
            if (!componentId) throw new Error('Model-animation cue target is missing');
            const result = await manager.invokeComponentAction(componentId, cue.action || 'play', {
                clip: cue.clip || '',
                speed: finite(cue.speed, 1),
                fadeSeconds: Math.max(0, finite(cue.fadeSeconds, 0.2))
            }, { timelineComponentId: this.context.getComponent()?.id });
            if (result === false) throw new Error(`Model animation '${componentId}' rejected the cue`);
            return;
        }
        if (cue.kind === 'audio') {
            const componentId = cueTargetComponentId(cue);
            if (!componentId) throw new Error('Audio cue target is missing');
            const args = {
                seconds: Math.max(0, finite(cue.offset, 0)),
                volume: cue.volume
            };
            const result = await manager.invokeComponentAction(
                componentId,
                cue.action || 'play',
                args,
                { timelineComponentId: this.context.getComponent()?.id }
            );
            if (result === false) throw new Error(`Audio source '${componentId}' rejected the cue`);
            return;
        }
        if (cue.kind === 'action' || cue.kind === 'clip-event') {
            const actions = serializeAnimationCueValue(
                Array.isArray(cue.actions)
                    ? cue.actions.slice(0, ANIMATION_LIMITS.maxActionsPerCue)
                    : [],
                [],
                ANIMATION_LIMITS.maxCueActionsBytes
            );
            const payload = serializeAnimationCueValue(
                cue.payload,
                null,
                ANIMATION_LIMITS.maxCuePayloadBytes
            );
            const controller = new AbortController();
            this.sequenceControllers.add(controller);
            try {
                for (const action of actions) {
                    if (this.destroyed || generation !== this.sequenceGeneration) return;
                    await manager.executeTriggerAction(this.context.host, action, {
                        type: cue.kind === 'clip-event' ? cue.name : 'timeline-action',
                        timelineComponentId: this.context.getComponent()?.id,
                        timelineId: cue.timelineId,
                        timelineTrackId: cue.timelineTrackId || cue.trackId,
                        payload,
                        _actionSignal: controller.signal
                    });
                }
            } finally {
                this.sequenceControllers.delete(controller);
            }
        }
        if (cue.kind === 'marker' || cue.kind === 'clip-event') {
            const name = cue.name || cue.eventId || 'marker';
            const event = {
                target: { ...this.context.target },
                componentId: this.context.getComponent()?.id,
                timelineId: cue.timelineId,
                timelineTrackId: cue.timelineTrackId || cue.trackId,
                name,
                payload: serializeAnimationCueValue(
                    cue.payload,
                    null,
                    ANIMATION_LIMITS.maxCuePayloadBytes
                ),
                direction: cue.direction,
                cycle: cue.cycle
            };
            this.context.grid.modules.emit('component:timeline-marker', event);
            manager.emitMessage?.(this.context.target, 'timeline-marker', event, {
                componentId: this.context.getComponent()?.id
            });
        }
    }

    play(args = {}) {
        if (this.destroyed) return false;
        if (Number.isFinite(Number(args?.from))) {
            this.playhead = clamp(Number(args.from), 0, this.properties.timelineAsset.duration);
            this.started = false;
            this.cycle = 0;
            this.dispatchedCueKeys.clear();
        } else if (this.ended) {
            this.playhead = this.direction > 0 ? 0 : this.properties.timelineAsset.duration;
            this.started = false;
            this.cycle = 0;
            this.dispatchedCueKeys.clear();
        }
        if (args?.direction === 'reverse') this.direction = -1;
        if (args?.direction === 'forward') this.direction = 1;
        if (this.direction < 0 && this.playhead <= 1e-10) {
            this.playhead = this.properties.timelineAsset.duration;
            this.started = false;
        } else if (this.direction > 0
            && this.playhead >= this.properties.timelineAsset.duration - 1e-10
            && (this.ended || Number.isFinite(Number(args?.from)))) {
            this.playhead = 0;
            this.started = false;
        }
        this.playing = true;
        this.ended = false;
        this.playbackState = 'playing';
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this.needsPresentation = true;
        this._setStatus();
        return true;
    }

    pause() {
        if (this.destroyed) return false;
        this.playing = false;
        this.playbackState = 'paused';
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
        return true;
    }

    stop() {
        if (this.destroyed) return false;
        this.playing = false;
        this.ended = false;
        this.playbackState = 'stopped';
        this.playhead = this.direction > 0 ? 0 : this.properties.timelineAsset.duration;
        this.cycle = 0;
        this.started = false;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this.pendingSegments.length = 0;
        this.dispatchedCueKeys.clear();
        this._clearContributions(this.playbackOwner);
        if (this.playbackCameraId) {
            cameraDirectorFor(this.context)?.release?.({
                cameraId: this.playbackCameraId,
                reason: 'timeline-stopped',
                immediate: true
            });
            this.playbackCameraId = null;
        }
        this._setStatus();
        return true;
    }

    reverse() {
        if (this.destroyed) return false;
        this.direction *= -1;
        if (this.direction < 0 && this.playhead <= 1e-10) {
            this.playhead = this.properties.timelineAsset.duration;
            this.started = false;
        } else if (this.direction > 0
            && this.playhead >= this.properties.timelineAsset.duration - 1e-10) {
            this.playhead = 0;
            this.started = false;
        }
        this.dispatchedCueKeys.clear();
        this.playing = true;
        this.ended = false;
        this.playbackState = 'playing';
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
        return true;
    }

    seek(args = {}) {
        if (this.destroyed) return false;
        const time = clamp(
            readSeekTime(args, this.playhead),
            0,
            this.properties.timelineAsset.duration
        );
        if (this.previewing) return this.seekPreview({ seconds: time });
        return this._seekPlayback({ seconds: time });
    }

    _seekPlayback(args = {}) {
        if (this.destroyed) return false;
        const time = clamp(
            readSeekTime(args, this.playhead),
            0,
            this.properties.timelineAsset.duration
        );
        this.playhead = time;
        this.started = true;
        this.ended = false;
        if (!this.playing) this.playbackState = 'paused';
        this.pendingSegments.length = 0;
        this.dispatchedCueKeys.clear();
        this.needsPresentation = false;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._presentPlayback([], { fireCues: false });
        return true;
    }

    beginPreview(args = {}) {
        if (this.destroyed) return false;
        this.previewing = true;
        this.previewTime = clamp(
            readSeekTime(args, this.playhead),
            0,
            this.properties.timelineAsset.duration
        );
        this._applyPreview(this.previewTime);
        return true;
    }

    seekPreview(args = {}) {
        if (this.destroyed) return false;
        if (!this.previewing) return this.beginPreview(args);
        this.previewTime = clamp(
            readSeekTime(args, this.previewTime),
            0,
            this.properties.timelineAsset.duration
        );
        this._applyPreview(this.previewTime);
        return true;
    }

    endPreview() {
        if (!this.previewing) return false;
        this.previewing = false;
        this._clearContributions(this.previewOwner);
        this._endPreviewCamera();
        this.previewTime = this.playhead;
        this._setStatus();
        return true;
    }

    setEditorFocused(focused) {
        if (!focused) {
            this.endPreview();
            this.cancelRecord();
        }
    }

    applyReplicatedClock(sample = {}) {
        if (this.properties.clock !== 'replicated' || !this.properties.replicateClock) {
            this._diagnostic(
                'warning',
                'Replicated clock sample ignored because replicated playback is not enabled',
                'replicated-clock-disabled'
            );
            return false;
        }
        const stateVersion = Math.floor(finite(
            sample.stateVersion,
            TIMELINE_CLOCK_STATE_VERSION
        ));
        if (stateVersion !== TIMELINE_CLOCK_STATE_VERSION) {
            this._diagnostic(
                'warning',
                `Replicated clock state version ${stateVersion} is unsupported`,
                'replicated-clock-version'
            );
            return false;
        }
        const tick = Math.floor(finite(sample.tick, -1));
        const revision = Math.max(0, Math.floor(finite(sample.revision, 0)));
        const sessionId = String(sample.sessionId || '');
        const previous = this.lastReplicatedClock;
        if (tick < 0
            || (previous && revision < previous.revision)
            || (previous && revision === previous.revision
                && (sessionId !== previous.sessionId || tick <= previous.tick))) {
            this._diagnostic(
                'warning',
                'Stale or ambiguous replicated clock sample was rejected',
                'replicated-clock-stale'
            );
            return false;
        }
        this.replicatedClock = {
            stateVersion,
            time: finite(sample.time, this.playhead),
            direction: sample.direction === -1 ? -1 : 1,
            cycle: Math.max(0, Math.floor(finite(sample.cycle, this.cycle))),
            playing: sample.playing !== false,
            revision,
            tick,
            sessionId,
            force: sample.force === true
        };
        this.lastReplicatedClock = {
            stateVersion,
            revision,
            tick,
            sessionId
        };
        return true;
    }

    startRecord(args = {}) {
        if (this.destroyed || this.recording) return false;
        const clipId = String(
            args.clipId || this.properties.sourceAssets.clips[0]?.id || ''
        ).trim();
        const clip = this.properties.sourceAssets.clips.find((entry) => entry.id === clipId);
        if (!clip) {
            this._diagnostic('error', `Clip '${clipId}' is unavailable`, 'record-clip-missing');
            return false;
        }
        this.recording = {
            clipId,
            clip: clone(clip, clip),
            rateHz: clamp(finite(args.rateHz, 10), 1, 30),
            samples: 0,
            startedAt: this.previewing ? this.previewTime : this.playhead
        };
        this.recordSampleAccumulator = 1 / this.recording.rateHz;
        this._setStatus();
        return true;
    }

    _sampleRecording(deltaTime) {
        const recording = this.recording;
        if (!recording) return;
        this.recordSampleAccumulator += deltaTime;
        const interval = 1 / recording.rateHz;
        if (this.recordSampleAccumulator + 1e-12 < interval) return;
        this.recordSampleAccumulator %= interval;
        const bindings = recording.clip.tracks.map((track) => track.binding);
        const manager = this._bindingManager();
        const capture = manager?.captureAnimationBindings || manager?.captureBindings;
        if (typeof capture !== 'function') {
            this._diagnostic('error', 'Animation binding capture is unavailable', 'record-capture-unavailable');
            this.cancelRecord();
            return;
        }
        let captured;
        try {
            captured = capture.call(manager, bindings, {
                sourceTarget: { ...this.context.target },
                sourceComponentId: this.context.getComponent()?.id
            });
        } catch (error) {
            this._diagnostic('error', error?.message || String(error), 'record-capture-failure');
            this.cancelRecord();
            return;
        }
        if (captured && typeof captured.then === 'function') {
            this._diagnostic(
                'error',
                'Animation binding capture must be synchronous at the frame boundary',
                'record-capture-async'
            );
            this.cancelRecord();
            return;
        }
        const time = clamp(
            this.previewing ? this.previewTime : this.playhead,
            0,
            recording.clip.duration
        );
        const values = captured instanceof Map
            ? captured
            : new Map(Object.entries(captured || {}));
        for (const track of recording.clip.tracks) {
            if (track.keys.length >= ANIMATION_LIMITS.maxKeysPerTrack) continue;
            const value = values.get(animationBindingKey(track.binding));
            if (value === undefined) continue;
            const nextKey = { time, value: clone(value, value) };
            const existing = track.keys.findIndex((entry) => Math.abs(entry.time - time) <= 1e-6);
            if (existing >= 0) track.keys[existing] = nextKey;
            else track.keys.push(nextKey);
            track.keys.sort((a, b) => a.time - b.time);
        }
        recording.samples++;
        if (recording.samples >= ANIMATION_LIMITS.maxKeysPerTrack) {
            this._diagnostic('warning', 'Recording stopped at the key budget', 'record-key-budget');
            void this.stopRecord({ commit: false });
        }
    }

    async recordKeyframe(args = {}) {
        const clipId = String(
            args.clipId || this.properties.sourceAssets.clips[0]?.id || ''
        ).trim();
        const clip = this.properties.sourceAssets.clips.find((entry) => entry.id === clipId);
        if (!clip) return false;
        const manager = this._bindingManager();
        const capture = manager?.captureAnimationBindings || manager?.captureBindings;
        if (typeof capture !== 'function') return false;
        const bindings = clip.tracks.map((track) => track.binding);
        const captured = await capture.call(manager, bindings, {
            sourceTarget: { ...this.context.target },
            sourceComponentId: this.context.getComponent()?.id
        });
        const values = captured instanceof Map
            ? captured
            : new Map(Object.entries(captured || {}));
        const nextClip = clone(clip, clip);
        const time = clamp(readSeekTime(args, this.previewing ? this.previewTime : this.playhead), 0, clip.duration);
        for (const track of nextClip.tracks) {
            const value = values.get(animationBindingKey(track.binding));
            if (value === undefined) continue;
            const key = { time, value: clone(value, value) };
            const index = track.keys.findIndex((entry) => Math.abs(entry.time - time) <= 1e-6);
            if (index >= 0) track.keys[index] = key;
            else if (track.keys.length < ANIMATION_LIMITS.maxKeysPerTrack) track.keys.push(key);
            track.keys.sort((a, b) => a.time - b.time);
        }
        return this._authoringPatch(nextClip, args.commit === true);
    }

    async stopRecord(args = {}) {
        const recording = this.recording;
        if (!recording) return false;
        this.recording = null;
        this.recordSampleAccumulator = 0;
        this._setStatus();
        return this._authoringPatch(recording.clip, args.commit === true);
    }

    cancelRecord() {
        if (!this.recording) return false;
        this.recording = null;
        this.recordSampleAccumulator = 0;
        this._setStatus();
        return true;
    }

    async _authoringPatch(nextClip, commit) {
        const sourceAssets = clone(this.properties.sourceAssets, DEFAULT_SOURCE_ASSETS);
        const index = sourceAssets.clips.findIndex((clip) => clip.id === nextClip.id);
        if (index < 0) return false;
        sourceAssets.clips[index] = clone(nextClip, nextClip);
        if (!commit) {
            // The sequencer editor commits this patch through its ordinary
            // Tier 8 mutation/undo boundary. Returning it avoids writes during
            // pointer movement or during the recording session itself.
            return { property: 'sourceAssets', value: sourceAssets };
        }
        const setProperty = this.context.manager?.module?.api?.setComponentProperty;
        if (typeof setProperty !== 'function') return false;
        return setProperty.call(
            this.context.manager.module.api,
            this.context.target,
            this.context.getComponent()?.id,
            'sourceAssets',
            sourceAssets
        );
    }

    _replaceEvaluationDiagnostics(entries) {
        this.diagnostics = this.diagnostics
            .filter((entry) => !entry.transientEvaluation)
            .concat((entries || []).map((entry) => ({
                level: entry.code?.startsWith('missing') ? 'warning' : 'error',
                code: entry.code || 'evaluation',
                message: entry.message || String(entry),
                path: entry.path || '',
                transientEvaluation: true
            })))
            .slice(-ANIMATION_LIMITS.maxDiagnostics);
    }

    _diagnostic(level, message, code, path = '') {
        const key = `${code}\n${message}\n${path}`;
        const existing = this.diagnostics.find((entry) => entry.key === key);
        if (existing) {
            existing.count = (existing.count || 1) + 1;
            return;
        }
        this.diagnostics.push({ key, level, message: String(message), code, path, count: 1 });
        if (this.diagnostics.length > ANIMATION_LIMITS.maxDiagnostics) this.diagnostics.shift();
    }

    _abortSequences() {
        for (const controller of this.sequenceControllers) controller.abort();
        this.sequenceControllers.clear();
    }

    getEditorState() {
        const duration = this.properties?.timelineAsset?.duration || 0;
        return {
            timeline: {
                available: !!this.properties,
                currentTime: this.previewing ? this.previewTime : this.playhead,
                duration,
                paused: !this.playing,
                ended: this.ended,
                playing: this.playing,
                direction: this.direction,
                cycle: this.cycle,
                clock: this.properties?.clock || 'scaled',
                loopMode: this.properties?.loopMode || 'once',
                previewing: this.previewing,
                recording: this.recording ? {
                    clipId: this.recording.clipId,
                    samples: this.recording.samples,
                    rateHz: this.recording.rateHz,
                    startedAt: this.recording.startedAt
                } : null,
                replicatedClock: this.replicatedClock ? {
                    stateVersion: this.replicatedClock.stateVersion,
                    revision: this.replicatedClock.revision,
                    tick: this.replicatedClock.tick,
                    sessionId: this.replicatedClock.sessionId
                } : this.lastReplicatedClock ? {
                    ...this.lastReplicatedClock,
                    pending: false
                } : null,
                diagnostics: clone(this.diagnostics, []),
                evaluation: this.lastEvaluation ? {
                    contributions: this.lastEvaluation.stats.contributions,
                    cues: this.lastEvaluation.stats.cues,
                    evaluations: this.lastEvaluation.stats.evaluations,
                    cameraId: this.lastEvaluation.camera?.cameraId || null
                } : null,
                limits: { ...ANIMATION_LIMITS }
            }
        };
    }

    _setStatus() {
        if (!this.properties) return;
        const state = this.previewing
            ? 'Preview'
            : this.recording
                ? 'Recording'
                : this.playbackState === 'stopped'
                    ? 'Stopped'
                    : this.playing ? 'Playing' : this.ended ? 'Ended' : 'Paused';
        const diagnostic = this.diagnostics.at(-1);
        this.context.setStatus(
            diagnostic?.level === 'error' ? 'error' : 'ready',
            `${state} · ${this.playhead.toFixed(2)} / ${this.properties.timelineAsset.duration.toFixed(2)} s` +
            (diagnostic ? ` · ${diagnostic.message}` : '')
        );
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.sequenceGeneration++;
        this._abortSequences();
        this.cancelRecord();
        this.endPreview();
        this._clearContributions(this.playbackOwner);
        if (this.playbackCameraId) {
            cameraDirectorFor(this.context)?.release?.({
                cameraId: this.playbackCameraId,
                reason: 'timeline-destroyed',
                immediate: true
            });
        }
        this.playbackCameraId = null;
        this.pendingSegments.length = 0;
        this.dispatchedCueKeys.clear();
    }
}

function timelineAction(displayName, method) {
    return {
        displayName,
        execute(runtime, args) {
            return runtime[method](args);
        }
    };
}

function timelinePlaybackAction(displayName, command) {
    return {
        displayName,
        execute(runtime, args, _context, source) {
            return runtime.requestCommand(command, args, source);
        }
    };
}

function validateTimelineComponent(component) {
    const properties = component.properties || {};
    const errors = [
        ...validateAnimationSourceLibrary(properties.sourceAssets, 'properties.sourceAssets')
    ];
    const clips = new Map((properties.sourceAssets?.clips || []).map((clip) => [clip?.id, clip]));
    const timelines = new Map((properties.sourceAssets?.timelines || []).map((timeline) => [timeline?.id, timeline]));
    errors.push(...validateTimelineAsset(
        properties.timelineAsset,
        { clips, timelines },
        'properties.timelineAsset'
    ));
    if (!['once', 'loop', 'ping-pong'].includes(properties.loopMode)) {
        errors.push({ path: 'properties.loopMode', message: 'Timeline loop mode is unsupported' });
    }
    if (!ANIMATION_CLOCKS.includes(properties.clock)) {
        errors.push({ path: 'properties.clock', message: 'Timeline clock is unsupported' });
    }
    if (properties.clock === 'replicated' && properties.replicateClock !== true) {
        errors.push({
            path: 'properties.replicateClock',
            message: 'Replicated clock playback requires replicated clock state to be enabled'
        });
    }
    if (!Number.isFinite(properties.speed) || properties.speed < 0.01 || properties.speed > 64) {
        errors.push({ path: 'properties.speed', message: 'Timeline speed is out of range' });
    }
    for (const [clipIndex, clip] of (properties.sourceAssets?.clips || []).entries()) {
        for (const [eventIndex, event] of (clip.events || []).entries()) {
            errors.push(...validateComponentActions(
                (event.actions || []).slice(0, ANIMATION_LIMITS.maxActionsPerCue),
                `properties.sourceAssets.clips.${clipIndex}.events.${eventIndex}.actions`
            ));
        }
    }
    const validateTimelineActions = (asset, assetPath) => {
        for (const [trackIndex, track] of (asset?.tracks || []).entries()) {
            if (track.kind !== 'action') continue;
            errors.push(...validateComponentActions(
                (track.actions || []).slice(0, ANIMATION_LIMITS.maxActionsPerCue),
                `${assetPath}.tracks.${trackIndex}.actions`
            ));
        }
    };
    validateTimelineActions(properties.timelineAsset, 'properties.timelineAsset');
    for (const [timelineIndex, timeline] of (properties.sourceAssets?.timelines || []).entries()) {
        validateTimelineActions(
            timeline,
            `properties.sourceAssets.timelines.${timelineIndex}`
        );
    }
    return errors.slice(0, ANIMATION_LIMITS.maxDiagnostics);
}

export function createTimelineComponentDefinition() {
    return {
        type: TIMELINE_COMPONENT_TYPE,
        version: TIMELINE_COMPONENT_VERSION,
        displayName: 'Timeline / Sequencer',
        description: 'Plays camera moves, animations, sounds, and actions in order.',
        keywords: ['cutscene', 'sequence', 'movie'],
        category: 'Camera & Animation',
        targets: ['object', 'space'],
        allowMultiple: true,
        defaultProperties: clone(DEFAULTS, DEFAULTS),
        propertySchema: {
            sourceAssets: {
                ...ANIMATION_SOURCE_LIBRARY_SCHEMA,
                label: 'Animation source assets',
                editor: 'animation-targets',
                rows: 12,
                description: 'Choose clip and cue targets by name. Edit source tracks and keys in the timeline data below.'
            },
            timelineAsset: {
                ...TIMELINE_ASSET_SCHEMA,
                label: 'Timeline',
                editor: 'animation-targets',
                rows: 12,
                description: 'Choose camera, model, audio, and action targets by name. Edit timing and other cue data below.'
            },
            autoplay: { type: 'boolean', label: 'Play automatically' },
            loopMode: {
                type: 'enum', label: 'Playback mode', options: [
                    { value: 'once', label: 'Once' },
                    { value: 'loop', label: 'Loop' },
                    { value: 'ping-pong', label: 'Ping-pong' }
                ]
            },
            speed: { type: 'number', label: 'Playback speed', min: 0.01, max: 64, step: 0.05 },
            clock: {
                type: 'enum',
                label: 'Clock',
                description: 'Fixed/scaled/real use Tier 9 clocks. Replicated waits for validated Tier 12 samples.',
                options: [
                    { value: 'scaled', label: 'Scaled simulation time' },
                    { value: 'fixed', label: 'Fixed simulation ticks' },
                    { value: 'real', label: 'Local real time' },
                    { value: 'replicated', label: 'Authoritative replicated clock' }
                ]
            },
            replicateClock: {
                type: 'boolean',
                label: 'Accept replicated clock state',
                visibleWhen: { property: 'clock', equals: 'replicated' }
            }
        },
        runtimeControls: [
            { type: 'button', action: 'play', label: 'Play' },
            { type: 'button', action: 'pause', label: 'Pause' },
            { type: 'button', action: 'reverse', label: 'Reverse' },
            { type: 'button', action: 'stop', label: 'Stop and restore' },
            {
                type: 'time-progress',
                label: 'Reversible timeline preview',
                stateKey: 'timeline',
                action: 'seek-preview'
            },
            { type: 'button', action: 'end-preview', label: 'End preview and restore' },
            {
                type: 'button', action: 'record-keyframe', label: 'Key first clip',
                args: { commit: true }, requiresWrite: true,
                successMessage: 'Timeline keyframe committed',
                description: 'Captures the first source clip at the current playhead or preview time in one undoable commit.'
            },
            {
                type: 'button', action: 'start-record', label: 'Record first clip',
                description: 'Samples a bounded draft for the first source clip; no persistence writes occur while recording.'
            },
            {
                type: 'button', action: 'stop-record', label: 'Stop and commit recording',
                args: { commit: true }, requiresWrite: true,
                successMessage: 'Timeline recording committed'
            },
            { type: 'button', action: 'cancel-record', label: 'Cancel recording' }
        ],
        actions: {
            play: timelinePlaybackAction('Play timeline', 'play'),
            pause: timelinePlaybackAction('Pause timeline', 'pause'),
            stop: timelinePlaybackAction('Stop timeline and restore authored state', 'stop'),
            reverse: timelinePlaybackAction('Reverse timeline', 'reverse'),
            seek: timelinePlaybackAction('Seek timeline without firing cues', 'seek'),
            'begin-preview': timelineAction('Begin reversible timeline preview', 'beginPreview'),
            'seek-preview': timelineAction('Scrub reversible timeline preview', 'seekPreview'),
            'end-preview': timelineAction('End timeline preview and restore', 'endPreview'),
            'record-keyframe': timelineAction('Capture one keyframe draft', 'recordKeyframe'),
            'start-record': timelineAction('Start bounded recording draft', 'startRecord'),
            'stop-record': timelineAction('Stop recording and return one authoring patch', 'stopRecord'),
            'cancel-record': timelineAction('Discard recording draft', 'cancelRecord'),
            'apply-replicated-clock': timelineAction('Apply validated replicated clock sample', 'applyReplicatedClock')
        },
        replication: createSharedPlaybackReplication({
            commands: ['play', 'pause', 'stop', 'reverse', 'seek'],
            snapshotHz: 2,
            validateState: (state) => typeof state.status === 'string'
                && ['playing', 'paused', 'stopped', 'ended'].includes(state.status)
                && state.playing === (state.status === 'playing')
        }),
        validate: validateTimelineComponent,
        createRuntime: (context) => new TimelineComponentRuntime(context)
    };
}

export default createTimelineComponentDefinition;
