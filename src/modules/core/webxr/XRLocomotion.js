// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { spawnPointDestination } from '../components/builtins/SpaceSpawnPointComponent.js';
import {
    computeWalkCeilingY,
    computeWalkGroundY,
    computeWalkRecoveryGroundY,
    getSceneMovementSettings,
    resolveWalkHorizontalMovement,
    WALK_STEP_HEIGHT
} from '../scene/index.js';

const DEADZONE = 0.18;
const SNAP_THRESHOLD = 0.65;
const SNAP_RELEASE = 0.25;
const SNAP_RADIANS = Math.PI / 6;
const UP = new THREE.Vector3(0, 1, 0);

function axis(value) {
    return Number.isFinite(value) ? THREE.MathUtils.clamp(value, -1, 1) : 0;
}

function stick(x, y) {
    const length = Math.hypot(x, y);
    if (length <= DEADZONE) return { x: 0, y: 0 };
    const magnitude = (Math.min(1, length) - DEADZONE) / (1 - DEADZONE);
    return { x: x / length * magnitude, y: y / length * magnitude };
}

/** xr-standard reserves axes 0/1 for a touchpad and 2/3 for the thumbstick. */
export function readXRController(source) {
    const pad = source?.gamepad;
    if (source?.hand || source?.targetRayMode !== 'tracked-pointer'
        || !['left', 'right'].includes(source.handedness)
        || pad?.mapping !== 'xr-standard') return null;
    const x = axis(pad.axes?.[2]);
    const y = axis(pad.axes?.[3]);
    return {
        hand: source.handedness,
        stick: stick(x, y),
        rawX: x,
        primary: pad.buttons?.[4]?.pressed === true
    };
}

function viewer(frame, referenceSpace) {
    try {
        const pose = frame?.getViewerPose?.(referenceSpace);
        const { position, orientation } = pose?.transform || {};
        if (![position?.x, position?.y, position?.z,
            orientation?.x, orientation?.y, orientation?.z, orientation?.w].every(Number.isFinite)) return null;
        const rotation = new THREE.Quaternion(orientation.x, orientation.y, orientation.z, orientation.w);
        if (rotation.lengthSq() < 0.5) return null;
        return { position: new THREE.Vector3(position.x, position.y, position.z), rotation: rotation.normalize() };
    } catch { return null; }
}

/**
 * Session-local navigation. The desktop movement controller stays suspended;
 * this uses its collision, finite floor, and space movement policy helpers.
 * Apply the returned reference space to every XR consumer for the next frame.
 */
export class XRLocomotion {
    constructor({ scene, mode = 'walk', onTogglePanel, onModeChanged } = {}) {
        this.scene = scene;
        this.preferredMode = mode === 'fly' ? 'fly' : 'walk';
        this.mode = this._enforcedMode() || this.preferredMode;
        this.onTogglePanel = onTogglePanel;
        this.onModeChanged = onModeChanged;
        this.sources = new Map();
        this.grounded = false;
        this.verticalVelocity = 0;
        this.destroyed = false;
        this.available = true;
        this.pendingWalkRecovery = this.mode === 'walk';
    }

    _components() {
        const grid = this.scene?.grid;
        if (['disabled', 'unloading', 'error'].includes(grid?.modules?.getState?.('core.components'))) return [];
        const spaces = grid?.modules?.get?.('core.spaces')?.api;
        const layer = spaces?.getActiveLayer?.();
        return layer == null ? [] : (spaces.getSpaceComponents?.(layer) || []).filter(c => c.enabled !== false);
    }

    _enforcedMode() {
        const mode = this._components().find(c => c.type === 'space-users')?.properties?.enforceMode;
        return ['walk', 'fly'].includes(mode) ? mode : null;
    }

    setMode(mode) {
        if (this.destroyed || !['walk', 'fly'].includes(mode)) return false;
        const enforced = this._enforcedMode();
        if (enforced && mode !== enforced) { this._applyMode(enforced); return false; }
        this.preferredMode = mode;
        return this._applyMode(enforced || mode);
    }

    _applyMode(mode) {
        if (this.destroyed || !['walk', 'fly'].includes(mode)) return false;
        if (mode === this.mode) return true;
        this.mode = mode;
        this.grounded = false;
        this.verticalVelocity = 0;
        this.pendingWalkRecovery = mode === 'walk';
        this.onModeChanged?.(mode);
        return true;
    }

    toggleMode() {
        this.setMode(this.mode === 'walk' ? 'fly' : 'walk');
        return this.mode;
    }

    getStatus() {
        return { mode: this.mode, grounded: this.grounded, available: this.available };
    }

    suspend() {
        this.sources.clear();
        this.verticalVelocity = 0;
    }

    update(frame, referenceSpace, baseReferenceSpace, deltaSeconds, session) {
        if (this.destroyed) return referenceSpace;
        this._applyMode(this._enforcedMode() || this.preferredMode);
        const head = viewer(frame, referenceSpace);
        const physicalHead = viewer(frame, baseReferenceSpace);
        // visible-blurred means a system overlay owns input. Drain latches on
        // visibility/tracking loss so held controls do not act on return.
        if (session?.visibilityState !== 'visible' || !head || !physicalHead) {
            this.suspend();
            return referenceSpace;
        }
        let left = { x: 0, y: 0 };
        let right = { x: 0, y: 0 };
        let turn = 0;
        const seen = new Set();
        const hands = new Set();
        for (const source of Array.from(session?.inputSources || [])) {
            const input = readXRController(source);
            if (!input || hands.has(input.hand)) continue;
            hands.add(input.hand);
            seen.add(source);
            let state = this.sources.get(source);
            if (!state) {
                // Connecting with a face button/stick already held never
                // toggles a mode or unexpectedly snaps the user's view.
                state = {
                    primary: input.primary,
                    snapArmed: Math.abs(input.rawX) < SNAP_RELEASE,
                    movementArmed: input.stick.x === 0 && input.stick.y === 0
                };
                this.sources.set(source, state);
            }
            if (input.stick.x === 0 && input.stick.y === 0) state.movementArmed = true;
            if (input.primary && !state.primary) {
                if (input.hand === 'left') this.onTogglePanel?.(frame, referenceSpace);
                else this.toggleMode();
            }
            state.primary = input.primary;
            if (input.hand === 'left') {
                if (state.movementArmed) left = input.stick;
            }
            else {
                if (state.movementArmed) right = input.stick;
                if (Math.abs(input.rawX) < SNAP_RELEASE) state.snapArmed = true;
                else if (state.snapArmed && Math.abs(input.rawX) >= SNAP_THRESHOLD) {
                    turn = -Math.sign(input.rawX) * SNAP_RADIANS;
                    state.snapArmed = false;
                }
            }
        }
        for (const source of this.sources.keys()) if (!seen.has(source)) this.sources.delete(source);

        const dt = Number.isFinite(deltaSeconds) ? THREE.MathUtils.clamp(deltaSeconds, 0, 0.05) : 0;
        const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(head.rotation);
        forward.y = 0;
        if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1);
        forward.normalize();
        const sideways = new THREE.Vector3().crossVectors(forward, UP);
        const settings = getSceneMovementSettings(this.scene);
        const speed = this.mode === 'walk' ? settings.movementSpeed : settings.flySpeed;
        const movement = sideways.multiplyScalar(left.x).addScaledVector(forward, -left.y);
        if (this.mode === 'fly') {
            // A diagonal turning gesture does not also climb/descend.
            if (Math.abs(right.x) < SNAP_RELEASE) movement.y = -right.y;
            if (movement.lengthSq() > 1) movement.normalize();
        }
        movement.multiplyScalar(speed * dt);
        const next = head.position.clone().add(movement);
        if (this.mode === 'walk') {
            const height = THREE.MathUtils.clamp(physicalHead.position.y, 0.2, 3.5);
            let feet = head.position.y - height;
            let headY = head.position.y;
            const colliders = Array.from(this.scene?.walkColliders?.values?.() || []);
            const floor = this.scene?._gridFloorBounds;
            if (this.pendingWalkRecovery) {
                this.pendingWalkRecovery = false;
                // A desktop/flying eye height can leave artificial feet below
                // a support even though the headset is above it. Recover once
                // on entering Walk, only through the shared clear-body/path
                // check. Capping rise at tracked height also keeps support
                // above the actual head (including a floor overhead) ineligible.
                const recovered = computeWalkRecoveryGroundY({
                    x: head.position.x, z: head.position.z,
                    feetY: feet, height, maxRise: height, maxDrop: 0.05
                }, colliders, floor);
                if (recovered !== null) {
                    feet = recovered;
                    headY = recovered + height;
                    next.y = headY;
                    this.grounded = true;
                    this.verticalVelocity = 0;
                }
            }
            const currentGround = computeWalkGroundY(colliders, head.position.x, head.position.z, feet + 0.001, floor);
            if (Math.abs(currentGround - feet) < 0.01 && this.verticalVelocity <= 0) this.grounded = true;
            const step = this.grounded ? WALK_STEP_HEIGHT : 0;
            const horizontal = resolveWalkHorizontalMovement({
                previous: head.position, desired: next, feetY: feet,
                eyeHeight: height, stepHeight: step
            }, colliders);
            next.x = horizontal.x;
            next.z = horizontal.z;
            const ground = computeWalkGroundY(colliders, next.x, next.z, feet + step, floor);
            if (this.grounded && Math.abs(ground - feet) <= WALK_STEP_HEIGHT) {
                // The shared ceiling helper prevents stepping the head into
                // an overhead solid while climbing a walkable surface.
                const ceiling = computeWalkCeilingY(colliders, next.x, next.z, headY, ground + height);
                if (ceiling === null) {
                    next.y = ground + height;
                    this.verticalVelocity = 0;
                } else {
                    next.copy(head.position);
                    next.y = headY;
                }
            } else {
                this.grounded = false;
                this.verticalVelocity -= settings.gravity * dt;
                next.y = headY + this.verticalVelocity * dt;
                if (next.y - height <= ground) {
                    next.y = ground + height;
                    this.verticalVelocity = 0;
                    this.grounded = true;
                }
            }
        }
        const rules = this._components();
        const policy = rules.find(c => c.type === 'space-users')?.properties;
        const depth = Number.isFinite(policy?.fallResetDistance)
            ? Math.max(1, Math.min(1000000, policy.fallResetDistance)) : 100;
        const playerY = this.scene?.api?.getPlayerPose?.()?.position?.y
            ?? head.position.y - physicalHead.position.y;
        if (policy?.fallResetEnabled === true && this.mode === 'walk'
            && !this.grounded && this.verticalVelocity < 0 && playerY < -depth
            && this.scene?.api?.getViewMode?.() !== 'flatland') {
            // Use the same authored eye-position/yaw destination as desktop
            // recovery, bypassing voluntary teleport restrictions. Apply it
            // through the shared XR origin so head and hands relocate together.
            const spawn = rules.find(c => c.type === 'space-spawn-point');
            const destination = spawnPointDestination(spawn?.properties);
            next.set(destination.position.x, destination.position.y, destination.position.z);
            turn = THREE.MathUtils.degToRad(destination.yaw)
                - new THREE.Euler().setFromQuaternion(head.rotation, 'YXZ').y;
            this.verticalVelocity = 0;
            this.pendingWalkRecovery = true;
        }
        const translation = next.clone().sub(head.position);
        if (translation.lengthSq() < 1e-16 && turn === 0) return referenceSpace;

        const Offset = globalThis.XRRigidTransform;
        if (typeof Offset !== 'function' || !referenceSpace?.getOffsetReferenceSpace) {
            this.available = false;
            return referenceSpace;
        }
        // New world pose = T(destination head) R(yaw) T(-old head) old pose.
        // Reference-space origin offsets are the inverse of that transform.
        const rotation = new THREE.Quaternion().setFromAxisAngle(UP, turn);
        const origin = new THREE.Matrix4().compose(
            next.clone().sub(head.position.clone().applyQuaternion(rotation)),
            rotation, new THREE.Vector3(1, 1, 1)
        ).invert();
        const position = new THREE.Vector3();
        const quaternion = new THREE.Quaternion();
        origin.decompose(position, quaternion, new THREE.Vector3());
        try {
            const result = referenceSpace.getOffsetReferenceSpace(new Offset(
                { x: position.x, y: position.y, z: position.z, w: 1 },
                { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w }
            ));
            this.available = true;
            return result;
        } catch {
            this.available = false;
            return referenceSpace;
        }
    }

    destroy() {
        this.destroyed = true;
        this.suspend();
        this.scene = null;
        this.onTogglePanel = null;
        this.onModeChanged = null;
    }
}
