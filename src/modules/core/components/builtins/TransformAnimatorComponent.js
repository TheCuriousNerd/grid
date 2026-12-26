// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    clearEntityPersistenceTransform,
    getEntityPersistenceTransform,
    setEntityPersistenceTransform
} from '../../entities/Entity.js';
import {
    createComponentGizmoController,
    createPathGizmo
} from '../ComponentGizmos.js';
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

const PATH_GIZMO_COLOR = 0xa78bfa;
const EASING = {
    linear: (t) => t,
    'ease-in': (t) => t * t,
    'ease-out': (t) => 1 - (1 - t) * (1 - t),
    'ease-in-out': (t) => t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2
};

function finite(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function captureTransform(object) {
    return {
        position: object.position.clone(),
        rotation: new THREE.Euler(object.rotation.x, object.rotation.y, object.rotation.z, object.rotation.order),
        scale: object.scale.clone()
    };
}

// The authored pose is the live transform unless a presentation writer (physics,
// a behavior, a gesture preview) is currently moving the object, in which case
// that writer has pinned it. entity.data only holds the pose the object was
// spawned with; moving an object does not update it.
function captureAuthoredTransform(object) {
    const { position, rotation, scale } = getEntityPersistenceTransform(object);
    return {
        position: new THREE.Vector3(position.x, position.y, position.z),
        rotation: new THREE.Euler(rotation.x, rotation.y, rotation.z, object.rotation.order),
        scale: new THREE.Vector3(scale.x, scale.y, scale.z)
    };
}

function cloneTransform(transform) {
    return {
        position: transform.position.clone(),
        rotation: new THREE.Euler(
            transform.rotation.x,
            transform.rotation.y,
            transform.rotation.z,
            transform.rotation.order
        ),
        scale: transform.scale.clone()
    };
}

function serializeTransform(transform) {
    return {
        position: {
            x: transform.position.x,
            y: transform.position.y,
            z: transform.position.z
        },
        rotation: {
            x: transform.rotation.x,
            y: transform.rotation.y,
            z: transform.rotation.z
        },
        scale: {
            x: transform.scale.x,
            y: transform.scale.y,
            z: transform.scale.z
        }
    };
}

function deserializeTransform(value, order = 'XYZ') {
    if (!value || typeof value !== 'object') return null;
    const numbers = [
        value.position?.x, value.position?.y, value.position?.z,
        value.rotation?.x, value.rotation?.y, value.rotation?.z,
        value.scale?.x, value.scale?.y, value.scale?.z
    ].map(Number);
    if (!numbers.every(Number.isFinite)) return null;
    return {
        position: new THREE.Vector3(...numbers.slice(0, 3)),
        rotation: new THREE.Euler(...numbers.slice(3, 6), order),
        scale: new THREE.Vector3(...numbers.slice(6, 9))
    };
}

function transformsMatch(left, right, epsilon = 1e-9) {
    return !!left && !!right
        && left.position.distanceToSquared(right.position) <= epsilon * epsilon
        && left.scale.distanceToSquared(right.scale) <= epsilon * epsilon
        && Math.abs(left.rotation.x - right.rotation.x) <= epsilon
        && Math.abs(left.rotation.y - right.rotation.y) <= epsilon
        && Math.abs(left.rotation.z - right.rotation.z) <= epsilon;
}

function transformMatchesObject(transform, object, epsilon = 1e-9) {
    if (!transform || !object) return false;
    return transform.position.distanceToSquared(object.position) <= epsilon * epsilon &&
        transform.scale.distanceToSquared(object.scale) <= epsilon * epsilon &&
        Math.abs(transform.rotation.x - object.rotation.x) <= epsilon &&
        Math.abs(transform.rotation.y - object.rotation.y) <= epsilon &&
        Math.abs(transform.rotation.z - object.rotation.z) <= epsilon;
}

export class TransformAnimatorComponentRuntime {
    constructor(context) {
        this.context = context;
        this.updatePriority = 0;
        // Stay on the manager's update set so play/reverse actions can start
        // animation later without reaching into manager internals.
        this.needsUpdate = true;
        this.destroyed = false;
        this.playing = false;
        this.progress = 0;
        this.direction = 1;
        this.base = null;
        this.target = null;
        this.segments = [];
        this.totalDuration = 1;
        this.restoreTransform = null;
        this.lastAppliedTransform = null;
        this.completionGeneration = 0;
        this.completionController = null;
        this.cycle = 0;
        this.transportRevision = 0;
        this.replicationInitialized = false;
        this.hasReplicatedState = false;
        this.sharedClockTracker = {};
        this.gizmos = createComponentGizmoController(context, {
            // Waypoints resolve against the authored base, which lives in the
            // object's parent frame; hanging the path off the mesh itself would
            // apply the object transform to the path a second time.
            host: () => context.object?.mesh?.parent || null,
            build: ({ componentId }) => this._buildPathGizmo(componentId)
        });
    }

    _buildPathGizmo(componentId) {
        if (!this.segments.length) return null;
        const points = [
            new THREE.Vector3().copy(this.segments[0].from.position),
            ...this.segments.map((segment) => new THREE.Vector3().copy(segment.to.position))
        ];
        return createPathGizmo({
            points,
            markerSize: 0.12,
            color: PATH_GIZMO_COLOR,
            componentId
        });
    }

    setEditorFocused() {
        this.gizmos.refresh();
    }

    start() {
        const object = this.context.object;
        if (!object?.position || !object?.rotation || !object?.scale) {
            throw new Error('Transform Animator requires an object transform');
        }
        this.base = captureAuthoredTransform(object);
        this.restoreTransform = cloneTransform(this.base);
        this._setPersistenceTransform(this.base);
        this._buildPath(this.context.getComponent().properties || {});
        this.playing = this.usesSharedPlayback()
            ? false
            : this.context.getComponent().properties.autoplay === true;
        this._setStatus();
    }

    usesSharedPlayback() {
        return usesSharedPlayback(
            this.context,
            this.context.getComponent()?.properties?.syncPlayback !== false
        );
    }

    _mayRunCompletionActions() {
        return this.context.isHostActive?.() !== false
            && mayRunSharedPlaybackSideEffects(
                this.context,
                this.context.getComponent()?.properties?.syncPlayback !== false
            );
    }

    setHostActive(active) {
        if (active !== false) return false;
        const hadPendingActions = !!this.completionController;
        this.completionGeneration++;
        this.completionController?.abort('transform-animation-host-inactive');
        this.completionController = null;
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
            this.playing = false;
            this._setStatus('Awaiting authority');
            return true;
        }
        if (!restored) {
            this.playing = this.context.getComponent()?.properties?.autoplay === true;
            this._applyProgress(this.progress);
        }
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            restored ? { preserveRevision: true } : {}
        );
        return true;
    }

    captureReplicatedState() {
        const clock = sharedPlaybackSampleClock(this.context, this.sharedClockTracker);
        return createSharedPlaybackState({
            enabled: this.context.getComponent()?.properties?.syncPlayback !== false,
            time: this.progress * this.totalDuration,
            playing: this.playing,
            direction: this.direction,
            rate: 1,
            cycle: this.cycle,
            transportRevision: this.transportRevision,
            sampledAt: clock.now,
            clockSynchronized: clock.synchronized,
            clockId: clock.id,
            phaseAge: clock.phaseAge,
            base: serializeTransform(this.base)
        });
    }

    applyReplicatedState(state) {
        if (this.destroyed || !this.usesSharedPlayback() || state?.enabled !== true) return false;
        this.hasReplicatedState = true;
        const properties = this.context.getComponent()?.properties || {};
        const authorityBase = deserializeTransform(
            state.base,
            this.base?.rotation?.order || this.context.object?.rotation?.order || 'XYZ'
        );
        if (authorityBase && !transformsMatch(authorityBase, this.base)) {
            this.base = authorityBase;
            this.restoreTransform = cloneTransform(authorityBase);
            this._setPersistenceTransform(authorityBase);
            this._buildPath(properties);
        }
        const resolved = resolveSharedPlaybackState(state, {
            now: sharedPlaybackResolveNow(this.context, state),
            duration: this.totalDuration,
            mode: properties.loop === true
                ? properties.pingPong === true ? 'ping-pong' : 'loop'
                : 'once'
        });
        this.playing = resolved.playing;
        this.direction = resolved.direction;
        this.cycle = resolved.cycle;
        this.transportRevision = Math.max(
            this.transportRevision,
            resolved.transportRevision || 0
        );
        this.progress = this.totalDuration > 0
            ? THREE.MathUtils.clamp(resolved.time / this.totalDuration, 0, 1)
            : 0;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._applyProgress(this.progress);
        this._setStatus();
        return true;
    }

    validateReplicatedCommand(name) {
        return ['play', 'pause', 'reverse', 'toggle', 'reset', 'finish'].includes(String(name || ''));
    }

    executeReplicatedCommand(name) {
        if (!this.validateReplicatedCommand(name)) return false;
        return this[name]();
    }

    requestCommand(name, args = {}, source = null) {
        return requestSharedPlaybackCommand(this, name, args, source);
    }

    async predictReplicatedCommand(name) {
        if (!['play', 'pause', 'reverse', 'toggle'].includes(name)) return null;
        const previousState = this.captureReplicatedState();
        const accepted = await this.executeReplicatedCommand(name);
        return { accepted, previousState };
    }

    reconcileReplicatedPrediction(prediction, resolution) {
        const state = resolution?.authoritativeState
            || (resolution?.accepted === false
                ? prediction?.value?.previousState || prediction?.previousState
                : null);
        return state ? this.applyReplicatedState(state) : false;
    }

    _resolveTarget(properties, waypoint = null) {
        const relative = properties.transformMode !== 'absolute';
        const source = waypoint && typeof waypoint === 'object' ? waypoint : properties;
        const authoredPosition = source.position || {};
        const authoredRotation = source.rotation || {};
        const authoredScale = source.scale || {};
        const position = new THREE.Vector3(
            finite(authoredPosition.x ?? source.positionX, 0),
            finite(authoredPosition.y ?? source.positionY, 0),
            finite(authoredPosition.z ?? source.positionZ, 0)
        );
        const rotation = new THREE.Euler(
            THREE.MathUtils.degToRad(finite(authoredRotation.x ?? source.rotationX, 0)),
            THREE.MathUtils.degToRad(finite(authoredRotation.y ?? source.rotationY, 0)),
            THREE.MathUtils.degToRad(finite(authoredRotation.z ?? source.rotationZ, 0)),
            this.base.rotation.order
        );
        const scale = new THREE.Vector3(
            finite(authoredScale.x ?? source.scaleX, 1),
            finite(authoredScale.y ?? source.scaleY, 1),
            finite(authoredScale.z ?? source.scaleZ, 1)
        );
        if (relative) {
            position.add(this.base.position);
            rotation.x += this.base.rotation.x;
            rotation.y += this.base.rotation.y;
            rotation.z += this.base.rotation.z;
            scale.multiply(this.base.scale);
        }
        return { position, rotation, scale };
    }

    _buildPath(properties) {
        const authored = Array.isArray(properties.waypoints) && properties.waypoints.length
            ? properties.waypoints
            : [null];
        let from = cloneTransform(this.base);
        this.segments = authored.slice(0, 64).map((waypoint) => {
            const to = this._resolveTarget(properties, waypoint);
            const duration = Math.max(0.01, finite(waypoint?.duration, properties.duration ?? 1));
            const easingName = EASING[waypoint?.easing] ? waypoint.easing : properties.easing;
            const segment = {
                from,
                to,
                duration,
                easing: EASING[easingName] || EASING.linear
            };
            from = cloneTransform(to);
            return segment;
        });
        this.totalDuration = this.segments.reduce((total, segment) => total + segment.duration, 0) || 1;
        this.target = cloneTransform(this.segments.at(-1)?.to || this.base);
        // Every path rebuild re-derives the helper, so the drawn route can never
        // disagree with the route the runtime will actually animate.
        this.gizmos.refresh();
    }

    _applyTransform(transform) {
        const object = this.context.object;
        object.position.copy(transform.position);
        object.rotation.copy(transform.rotation);
        object.scale.copy(transform.scale);
        if (object.mesh) {
            object.mesh.position.copy(object.position);
            object.mesh.rotation.copy(object.rotation);
            object.mesh.scale.copy(object.scale);
        }
        this.lastAppliedTransform = captureTransform(object);
    }

    _setPersistenceTransform(transform) {
        setEntityPersistenceTransform(this.context.object, this, transform);
    }

    _writeAuthoredTransform(transform) {
        const object = this.context.object;
        if (!object.data || typeof object.data !== 'object') object.data = {};
        object.data.position = {
            x: transform.position.x,
            y: transform.position.y,
            z: transform.position.z
        };
        object.data.rotation = {
            x: transform.rotation.x,
            y: transform.rotation.y,
            z: transform.rotation.z
        };
        object.data.scale = {
            x: transform.scale.x,
            y: transform.scale.y,
            z: transform.scale.z
        };
        this._setPersistenceTransform(transform);
    }

    _applyProgress(progress) {
        const bounded = THREE.MathUtils.clamp(progress, 0, 1);
        let elapsed = bounded * this.totalDuration;
        let segment = this.segments.at(-1);
        for (const candidate of this.segments) {
            segment = candidate;
            if (elapsed <= candidate.duration) break;
            elapsed -= candidate.duration;
        }
        if (!segment) return;
        const amount = segment.easing(THREE.MathUtils.clamp(
            segment.duration > 0 ? elapsed / segment.duration : 1,
            0,
            1
        ));
        const transform = {
            position: segment.from.position.clone().lerp(segment.to.position, amount),
            rotation: new THREE.Euler(
                THREE.MathUtils.lerp(segment.from.rotation.x, segment.to.rotation.x, amount),
                THREE.MathUtils.lerp(segment.from.rotation.y, segment.to.rotation.y, amount),
                THREE.MathUtils.lerp(segment.from.rotation.z, segment.to.rotation.z, amount),
                this.base.rotation.order
            ),
            scale: segment.from.scale.clone().lerp(segment.to.scale, amount)
        };
        this._applyTransform(transform);
    }

    _commit() {
        this.context.grid.modules.get('core.spaces')?.api
            ?.commitEntityTransform?.(this.context.object.id);
    }

    _setStatus(label = null) {
        const state = label || (this.playing ? 'Playing' : 'Paused');
        this.context.setStatus('ready', `${state} · ${Math.round(this.progress * 100)}%`);
    }

    play() {
        if (this.destroyed) return false;
        if (this.direction >= 0 && this.progress >= 1) this.progress = 0;
        if (this.direction < 0 && this.progress <= 0) this.progress = 1;
        this.playing = true;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
        return true;
    }

    pause() {
        if (this.destroyed || !this.playing) return false;
        this.playing = false;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus('Paused');
        return true;
    }

    reverse() {
        if (this.destroyed) return false;
        this.direction *= -1;
        if (this.direction < 0 && this.progress <= 0) {
            this.progress = 1;
            this._applyProgress(1);
        } else if (this.direction > 0 && this.progress >= 1) {
            this.progress = 0;
            this._applyProgress(0);
        }
        this.playing = true;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
        return true;
    }

    toggle() {
        if (this.destroyed) return false;
        // Unlike reverse, the first toggle starts at the authored base instead
        // of jumping to the far endpoint before returning. Mid-flight toggles
        // reverse smoothly from the current pose.
        this.direction = this.playing ? -this.direction
            : this.progress <= 0 ? 1 : this.progress >= 1 ? -1 : -this.direction;
        this.playing = true;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
        return true;
    }

    reset() {
        if (this.destroyed) return false;
        this.playing = false;
        this.progress = 0;
        this.direction = 1;
        this.cycle = 0;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._applyTransform(this.base);
        this.restoreTransform = cloneTransform(this.base);
        this._writeAuthoredTransform(this.base);
        this._commit();
        this._setStatus('Reset');
        return true;
    }

    finish() {
        if (this.destroyed) return false;
        this.playing = false;
        this.progress = this.direction < 0 ? 0 : 1;
        this.transportRevision++;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._applyProgress(this.progress);
        this.restoreTransform = captureTransform(this.context.object);
        this._writeAuthoredTransform(this.restoreTransform);
        this._commit();
        if (this._mayRunCompletionActions()) this._emitCompletion('finish');
        // Finish is a deliberate persistence boundary. Rebase the transient
        // animator immediately so the command-result baseline describes the
        // committed endpoint as time zero instead of applying the relative
        // offset a second time after authored transform reconciliation.
        this.base = cloneTransform(this.restoreTransform);
        this._setPersistenceTransform(this.base);
        this.progress = 0;
        this.direction = 1;
        this.cycle = 0;
        this._buildPath(this.context.getComponent()?.properties || {});
        this._applyProgress(0);
        this._setStatus('Finished');
        return true;
    }

    async _emitCompletion(reason = 'endpoint') {
        if (!this._mayRunCompletionActions()) return false;
        const generation = ++this.completionGeneration;
        this.completionController?.abort();
        const controller = new AbortController();
        this.completionController = controller;
        const component = this.context.getComponent();
        const payload = {
            reason,
            direction: this.direction < 0 ? 'reverse' : 'forward',
            componentId: component?.id || null
        };
        try {
            this.context.grid.modules.emit('component:transform-animation-complete', {
                target: { ...this.context.target },
                ...payload
            });
            for (const action of component?.properties?.onComplete || []) {
                if (this.destroyed || generation !== this.completionGeneration
                    || !this._mayRunCompletionActions()) return false;
                await this.context.manager.executeTriggerAction(this.context.host, action, {
                    type: 'transform-animation-complete',
                    transformAnimatorComponentId: component.id,
                    _actionSignal: controller.signal,
                    ...payload
                });
            }
            if (this.destroyed || generation !== this.completionGeneration
                || !this._mayRunCompletionActions()) return false;
            this.context.manager.emitMessage(
                this.context.target,
                'transform-animation-complete',
                payload,
                {
                    objectId: this.context.target.id,
                    componentId: component?.id || null
                }
            );
            return true;
        } finally {
            if (this.completionController === controller) this.completionController = null;
        }
    }

    _completeEndpoint() {
        this.playing = false;
        this.progress = this.direction < 0 ? 0 : 1;
        this._applyProgress(this.progress);
        // Automatic animation is presentation state. Persisting a relative
        // endpoint would make the next reload capture that endpoint as a new
        // base and drift by the authored offset again. Explicit reset/finish
        // actions remain the deliberate persistence boundaries.
        this._setStatus('Finished');
        if (this._mayRunCompletionActions()) void this._emitCompletion('endpoint');
    }

    updateFrame(deltaTime) {
        const elapsed = this.usesSharedPlayback()
            ? sharedPlaybackDelta(this.context, this.sharedClockTracker, deltaTime)
            : Math.max(0, finite(deltaTime, 0));
        if (!this.playing || this.destroyed) return;
        const properties = this.context.getComponent().properties || {};
        const duration = Math.max(0.01, this.totalDuration);
        const loop = properties.loop === true;
        const previousCycle = this.cycle;
        const resolved = resolveSharedPlaybackState({
            time: this.progress * duration,
            playing: true,
            direction: this.direction,
            rate: 1,
            cycle: this.cycle,
            sampledAt: 0
        }, {
            now: elapsed * 1000,
            duration,
            mode: loop
                ? properties.pingPong === true ? 'ping-pong' : 'loop'
                : 'once'
        });
        this.progress = THREE.MathUtils.clamp(resolved.time / duration, 0, 1);
        this.direction = resolved.direction;
        this.cycle = resolved.cycle;
        if (!loop && !resolved.playing) {
            this._completeEndpoint();
            return;
        }
        if (loop && this.cycle > previousCycle && this._mayRunCompletionActions()) {
            // Completion actions are bounded to one dispatch per rendered
            // update even when a backgrounded tab crossed several cycles.
            void this._emitCompletion('loop');
        }
        this._applyProgress(this.progress);
        this._setStatus();
    }

    update(nextComponent) {
        this.completionGeneration++;
        this.completionController?.abort();
        this.completionController = null;
        const continuePlaying = this.usesSharedPlayback()
            && this.context.replication?.isAuthority?.() !== true
            ? this.playing
            : this.playing || nextComponent.properties.autoplay === true;
        const object = this.context.object;
        const stillOwnsTransform = transformMatchesObject(this.lastAppliedTransform, object);
        // Property edits made after a manual move should animate from that
        // move, not snap back to a stale startup transform. While this runtime
        // still owns the visible transform, restoreTransform is the latest
        // deliberate/persisted base (including an explicit Finish endpoint).
        const nextBase = stillOwnsTransform && this.restoreTransform
            ? cloneTransform(this.restoreTransform)
            : captureTransform(object);
        this.base = nextBase;
        this.restoreTransform = cloneTransform(nextBase);
        this._setPersistenceTransform(nextBase);
        this._applyTransform(nextBase);
        this.progress = 0;
        this.direction = 1;
        this.cycle = 0;
        this.transportRevision++;
        this._buildPath(nextComponent.properties || {});
        this.playing = continuePlaying;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._applyProgress(0);
        this._setStatus();
    }

    reconcilePersistenceTransform() {
        const object = this.context.object;
        if (this.destroyed || !object ||
            transformMatchesObject(this.lastAppliedTransform, object)) return false;

        // A world/editor transform committed after our last frame is the new
        // authored base. Adopt it immediately so animation can continue as
        // presentation state without serializing either the old base or a
        // later transient frame.
        const nextBase = captureTransform(object);
        this.base = nextBase;
        this.restoreTransform = cloneTransform(nextBase);
        this.progress = 0;
        this.direction = 1;
        this.cycle = 0;
        this.transportRevision++;
        this._writeAuthoredTransform(nextBase);
        this._buildPath(this.context.getComponent().properties || {});
        this.lastAppliedTransform = captureTransform(object);
        this._setStatus();
        return true;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.gizmos.destroy();
        this.playing = false;
        this.completionGeneration++;
        this.completionController?.abort();
        this.completionController = null;
        // Restore only while the object still has the exact transform last
        // written by this runtime. A later move/rotate/scale from the editor or
        // another component is authoritative and must survive component
        // removal or module reload.
        if (this.restoreTransform &&
            transformMatchesObject(this.lastAppliedTransform, this.context.object)) {
            this._applyTransform(this.restoreTransform);
        }
        clearEntityPersistenceTransform(this.context.object, this);
    }
}

export function createTransformAnimatorComponentDefinition() {
    const action = (displayName, command) => ({
        displayName,
        execute(runtime, args, _context, source) {
            return runtime.requestCommand(command, args, source);
        }
    });
    return {
        type: 'transform-animator',
        version: 1,
        displayName: 'Transform Animator',
        description: 'Moves, turns, or resizes the object between two poses, for doors and lifts.',
        keywords: ['door', 'move', 'open', 'close', 'slide', 'turn', 'lift', 'elevator', 'hinge', 'swing', 'rotate', 'spin', 'animate'],
        essentials: ['transformMode', 'positionX', 'positionY', 'positionZ', 'rotationX', 'rotationY',
            'rotationZ', 'duration', 'loop', 'pingPong', 'autoplay'],
        category: 'Animation',
        targets: ['object'],
        runtimeScope: 'visible',
        // Multiple instances would each overwrite the entire transform every
        // frame. Keep semantics deterministic until channel/blend support
        // exists.
        allowMultiple: false,
        defaultProperties: {
            transformMode: 'relative',
            positionX: 0,
            positionY: 0,
            positionZ: 0,
            rotationX: 0,
            rotationY: 0,
            rotationZ: 0,
            scaleX: 1,
            scaleY: 1,
            scaleZ: 1,
            duration: 1,
            easing: 'ease-in-out',
            loop: false,
            pingPong: false,
            autoplay: false,
            syncPlayback: true,
            waypoints: [],
            onComplete: [],
            showGizmo: false
        },
        propertySchema: {
            showGizmo: {
                type: 'boolean', label: 'Show motion path',
                description: 'Draws the route through the base transform and every waypoint. Shown automatically while this card is open.'
            },
            transformMode: {
                type: 'enum', label: 'Target values', options: [
                    { value: 'relative', label: 'Relative to base transform' },
                    { value: 'absolute', label: 'Absolute world transform' }
                ]
            },
            positionX: { type: 'number', label: 'Target position X', min: -100000, max: 100000, step: 0.1 },
            positionY: { type: 'number', label: 'Target position Y', min: -100000, max: 100000, step: 0.1 },
            positionZ: { type: 'number', label: 'Target position Z', min: -100000, max: 100000, step: 0.1 },
            rotationX: { type: 'number', label: 'Target rotation X (degrees)', min: -36000, max: 36000, step: 1 },
            rotationY: { type: 'number', label: 'Target rotation Y (degrees)', min: -36000, max: 36000, step: 1 },
            rotationZ: { type: 'number', label: 'Target rotation Z (degrees)', min: -36000, max: 36000, step: 1 },
            scaleX: { type: 'number', label: 'Target scale X', min: 0.001, max: 10000, step: 0.05 },
            scaleY: { type: 'number', label: 'Target scale Y', min: 0.001, max: 10000, step: 0.05 },
            scaleZ: { type: 'number', label: 'Target scale Z', min: 0.001, max: 10000, step: 0.05 },
            duration: { type: 'number', label: 'Duration (seconds)', min: 0.01, max: 86400, step: 0.05 },
            easing: {
                type: 'enum', label: 'Easing', options: [
                    { value: 'linear', label: 'Linear' },
                    { value: 'ease-in', label: 'Ease in' },
                    { value: 'ease-out', label: 'Ease out' },
                    { value: 'ease-in-out', label: 'Ease in and out' }
                ]
            },
            loop: { type: 'boolean', label: 'Loop' },
            pingPong: {
                type: 'boolean', label: 'Ping-pong',
                visibleWhen: { property: 'loop', equals: true }
            },
            autoplay: { type: 'boolean', label: 'Play automatically' },
            syncPlayback: {
                type: 'boolean',
                label: 'Synchronize playback',
                description: 'Keeps the sparse playback clock aligned for visitors without networking every transform frame.'
            },
            waypoints: {
                type: 'array', editor: 'waypoints', label: 'Waypoint path',
                description: 'Optional ordered targets. When empty, the single target fields above are used.'
            },
            onComplete: {
                type: 'actions', label: 'On path complete',
                description: 'Runs at a non-looping endpoint and at each loop or ping-pong endpoint.'
            }
        },
        actions: {
            play: action('Play animation', 'play'),
            pause: action('Pause animation', 'pause'),
            reverse: action('Reverse animation', 'reverse'),
            toggle: action('Go there or back (open or close)', 'toggle'),
            reset: action('Reset to base transform', 'reset'),
            finish: action('Finish at the current endpoint', 'finish')
        },
        replication: createSharedPlaybackReplication({
            commands: ['play', 'pause', 'reverse', 'toggle', 'reset', 'finish'],
            predictedCommands: ['play', 'pause', 'reverse', 'toggle'],
            mode: 'predicted-presentation',
            snapshotHz: 2,
            validateState: (state) => !!deserializeTransform(state.base)
        }),
        validate(component) {
            const waypoints = component.properties?.waypoints || [];
            const errors = validateComponentActions(
                component.properties?.onComplete || [],
                'properties.onComplete'
            );
            if (!Array.isArray(waypoints) || waypoints.length > 64) {
                errors.push({
                    path: 'properties.waypoints',
                    message: 'Waypoint path must contain at most 64 entries'
                });
                return errors;
            }
            for (const [index, waypoint] of waypoints.entries()) {
                const path = `properties.waypoints.${index}`;
                if (!waypoint || typeof waypoint !== 'object' || Array.isArray(waypoint)) {
                    errors.push({ path, message: `Waypoint ${index + 1} must be an object` });
                    continue;
                }
                for (const [key, fallback] of [['position', 0], ['rotation', 0], ['scale', 1]]) {
                    const vector = waypoint[key];
                    if (!vector || !['x', 'y', 'z'].every((axis) => Number.isFinite(vector[axis]))) {
                        errors.push({ path: `${path}.${key}`, message: `Waypoint ${index + 1} ${key} must be a finite vector` });
                    } else if (fallback === 1 && ['x', 'y', 'z'].some((axis) => vector[axis] <= 0)) {
                        errors.push({ path: `${path}.${key}`, message: `Waypoint ${index + 1} scale must stay above zero` });
                    }
                }
                if (waypoint.duration !== undefined &&
                    (!Number.isFinite(waypoint.duration) || waypoint.duration < 0.01 || waypoint.duration > 86400)) {
                    errors.push({ path: `${path}.duration`, message: `Waypoint ${index + 1} duration is out of range` });
                }
                if (waypoint.easing !== undefined && !EASING[waypoint.easing]) {
                    errors.push({ path: `${path}.easing`, message: `Waypoint ${index + 1} easing is unsupported` });
                }
            }
            return errors;
        },
        createRuntime: (context) => new TransformAnimatorComponentRuntime(context)
    };
}
