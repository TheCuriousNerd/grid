import * as THREE from 'three';
import {
    clearEntityPersistenceTransform,
    setEntityPersistenceTransform
} from '../../entities/Entity.js';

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

function captureAuthoredTransform(object) {
    const data = object?.data || {};
    const position = data.position || object.position;
    const rotation = data.rotation || object.rotation;
    const scale = data.scale || object.scale;
    return {
        position: new THREE.Vector3(
            finite(position?.x, object.position.x),
            finite(position?.y, object.position.y),
            finite(position?.z, object.position.z)
        ),
        rotation: new THREE.Euler(
            finite(rotation?.x, object.rotation.x),
            finite(rotation?.y, object.rotation.y),
            finite(rotation?.z, object.rotation.z),
            object.rotation.order
        ),
        scale: new THREE.Vector3(
            finite(scale?.x, object.scale.x),
            finite(scale?.y, object.scale.y),
            finite(scale?.z, object.scale.z)
        )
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
        this.restoreTransform = null;
        this.lastAppliedTransform = null;
    }

    start() {
        const object = this.context.object;
        if (!object?.position || !object?.rotation || !object?.scale) {
            throw new Error('Transform Animator requires an object transform');
        }
        this.base = captureAuthoredTransform(object);
        this.restoreTransform = cloneTransform(this.base);
        this._setPersistenceTransform(this.base);
        this._buildTarget(this.context.getComponent().properties || {});
        this.playing = this.context.getComponent().properties.autoplay === true;
        this._setStatus();
    }

    _buildTarget(properties) {
        const relative = properties.transformMode !== 'absolute';
        const position = new THREE.Vector3(
            finite(properties.positionX, 0),
            finite(properties.positionY, 0),
            finite(properties.positionZ, 0)
        );
        const rotation = new THREE.Euler(
            THREE.MathUtils.degToRad(finite(properties.rotationX, 0)),
            THREE.MathUtils.degToRad(finite(properties.rotationY, 0)),
            THREE.MathUtils.degToRad(finite(properties.rotationZ, 0)),
            this.base.rotation.order
        );
        const scale = new THREE.Vector3(
            finite(properties.scaleX, 1),
            finite(properties.scaleY, 1),
            finite(properties.scaleZ, 1)
        );
        if (relative) {
            position.add(this.base.position);
            rotation.x += this.base.rotation.x;
            rotation.y += this.base.rotation.y;
            rotation.z += this.base.rotation.z;
            scale.multiply(this.base.scale);
        }
        this.target = { position, rotation, scale };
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
        const properties = this.context.getComponent().properties || {};
        const easing = EASING[properties.easing] || EASING.linear;
        const amount = easing(THREE.MathUtils.clamp(progress, 0, 1));
        const transform = {
            position: this.base.position.clone().lerp(this.target.position, amount),
            rotation: new THREE.Euler(
                THREE.MathUtils.lerp(this.base.rotation.x, this.target.rotation.x, amount),
                THREE.MathUtils.lerp(this.base.rotation.y, this.target.rotation.y, amount),
                THREE.MathUtils.lerp(this.base.rotation.z, this.target.rotation.z, amount),
                this.base.rotation.order
            ),
            scale: this.base.scale.clone().lerp(this.target.scale, amount)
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
        this._setStatus();
        return true;
    }

    pause() {
        if (this.destroyed || !this.playing) return false;
        this.playing = false;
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
        this._setStatus();
        return true;
    }

    reset() {
        if (this.destroyed) return false;
        this.playing = false;
        this.progress = 0;
        this.direction = 1;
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
        this._applyProgress(this.progress);
        this.restoreTransform = captureTransform(this.context.object);
        this._writeAuthoredTransform(this.restoreTransform);
        this._commit();
        this._setStatus('Finished');
        return true;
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
    }

    updateFrame(deltaTime) {
        if (!this.playing || this.destroyed) return;
        const properties = this.context.getComponent().properties || {};
        const duration = Math.max(0.01, finite(properties.duration, 1));
        let next = this.progress + this.direction * Math.max(0, finite(deltaTime, 0)) / duration;
        const loop = properties.loop === true;
        if (!loop && (next >= 1 || next <= 0)) {
            this.progress = THREE.MathUtils.clamp(next, 0, 1);
            this._completeEndpoint();
            return;
        }
        if (loop) {
            if (properties.pingPong === true) {
                // Convert progress and direction into a monotonically
                // increasing two-unit phase. This handles either endpoint and
                // arbitrarily large frame deltas without getting stuck at the
                // lower bounce.
                const distance = Math.max(0, finite(deltaTime, 0)) / duration;
                const phase = (((this.direction >= 0 ? this.progress : 2 - this.progress) + distance) % 2 + 2) % 2;
                next = phase <= 1 ? phase : 2 - phase;
                this.direction = phase < 1 ? 1 : -1;
            } else {
                next = ((next % 1) + 1) % 1;
            }
        }
        this.progress = THREE.MathUtils.clamp(next, 0, 1);
        this._applyProgress(this.progress);
        this._setStatus();
    }

    update(nextComponent) {
        const continuePlaying = this.playing || nextComponent.properties.autoplay === true;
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
        this._buildTarget(nextComponent.properties || {});
        this.playing = continuePlaying;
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
        this._writeAuthoredTransform(nextBase);
        this._buildTarget(this.context.getComponent().properties || {});
        this.lastAppliedTransform = captureTransform(object);
        this._setStatus();
        return true;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.playing = false;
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
    const action = (displayName, method) => ({
        displayName,
        execute(runtime) {
            return runtime[method]();
        }
    });
    return {
        type: 'transform-animator',
        version: 1,
        displayName: 'Transform Animator',
        description: 'Animates an object between its authored base transform and a target transform.',
        category: 'Animation',
        targets: ['object'],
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
            autoplay: false
        },
        propertySchema: {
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
            autoplay: { type: 'boolean', label: 'Play automatically' }
        },
        actions: {
            play: action('Play animation', 'play'),
            pause: action('Pause animation', 'pause'),
            reverse: action('Reverse animation', 'reverse'),
            reset: action('Reset to base transform', 'reset'),
            finish: action('Finish at the current endpoint', 'finish')
        },
        createRuntime: (context) => new TransformAnimatorComponentRuntime(context)
    };
}
