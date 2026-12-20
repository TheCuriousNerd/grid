// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { intersectEntityPickupTarget } from '../scene/index.js';
import {
    classifyXRInputSource,
    didXRActionComplete,
    shouldStartXRGrab,
    shouldCommitXRGrab,
    summarizeXRInputSources
} from './XRInputModel.js';

export {
    classifyXRInputSource,
    didXRActionComplete,
    shouldStartXRGrab,
    shouldCommitXRGrab,
    summarizeXRInputSources
} from './XRInputModel.js';

const SELECT_TAP_DISTANCE = 0.018;
const SELECT_TAP_ROTATION = THREE.MathUtils.degToRad(4);
const CONTROLLER_MOVE_DISTANCE = 0.002;
const CONTROLLER_MOVE_ROTATION = THREE.MathUtils.degToRad(1);
const MAX_PICK_DISTANCE = 30;
const HAND_JOINT_NAMES = Object.freeze([
    'wrist',
    'thumb-metacarpal',
    'thumb-phalanx-proximal',
    'thumb-phalanx-distal',
    'thumb-tip',
    'index-finger-metacarpal',
    'index-finger-phalanx-proximal',
    'index-finger-phalanx-intermediate',
    'index-finger-phalanx-distal',
    'index-finger-tip',
    'middle-finger-metacarpal',
    'middle-finger-phalanx-proximal',
    'middle-finger-phalanx-intermediate',
    'middle-finger-phalanx-distal',
    'middle-finger-tip',
    'ring-finger-metacarpal',
    'ring-finger-phalanx-proximal',
    'ring-finger-phalanx-intermediate',
    'ring-finger-phalanx-distal',
    'ring-finger-tip',
    'pinky-finger-metacarpal',
    'pinky-finger-phalanx-proximal',
    'pinky-finger-phalanx-intermediate',
    'pinky-finger-phalanx-distal',
    'pinky-finger-tip'
]);

function clonePlain(value, fallback = null) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(value);
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function finiteVector(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function finiteTransform(transform) {
    return ['position', 'rotation', 'scale'].every((group) =>
        ['x', 'y', 'z'].every((axis) => Number.isFinite(Number(transform?.[group]?.[axis]))));
}

function inputSourceLabel(source) {
    const handedness = ['left', 'right'].includes(source?.handedness)
        ? source.handedness
        : 'none';
    return `${classifyXRInputSource(source)}:${handedness}`;
}

function quaternionAngle(left, right) {
    const dot = THREE.MathUtils.clamp(Math.abs(left.dot(right)), 0, 1);
    return 2 * Math.acos(dot);
}

export function matrixFromXRPose(pose, target = new THREE.Matrix4()) {
    const values = pose?.transform?.matrix;
    if (!values || Number(values.length) < 16) return null;
    for (let index = 0; index < 16; index++) {
        if (!Number.isFinite(Number(values[index]))) return null;
    }
    return target.fromArray(values);
}

export function transformFromMatrix(matrix, scaleOverride = null) {
    if (!matrix?.isMatrix4) return null;
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    matrix.decompose(position, quaternion, scale);
    if (scaleOverride) {
        scale.set(
            finiteVector(scaleOverride.x, 1),
            finiteVector(scaleOverride.y, 1),
            finiteVector(scaleOverride.z, 1)
        );
    }
    const rotation = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ');
    const transform = {
        position: { x: position.x, y: position.y, z: position.z },
        rotation: { x: rotation.x, y: rotation.y, z: rotation.z },
        scale: { x: scale.x, y: scale.y, z: scale.z }
    };
    return finiteTransform(transform) ? { transform, quaternion } : null;
}

/**
 * Converts WebXR select/squeeze input into Grid object selection, interaction,
 * and continuous transform gestures. No per-frame world state is persisted:
 * core.ui owns the preview and commits once when the gesture finishes.
 */
export class XRInteractionManager {
    constructor({ grid, session, referenceSpace, transformGestures, panel = null } = {}) {
        if (!grid || !session || !referenceSpace || !transformGestures) {
            throw new TypeError(
                'XRInteractionManager requires grid, session, referenceSpace, and transformGestures'
            );
        }
        this.grid = grid;
        this.session = session;
        this.referenceSpace = referenceSpace;
        this.transformGestures = transformGestures;
        this.panel = panel;
        this.panelSelects = new Set();
        this.panelSqueezes = new Set();
        this.raycaster = new THREE.Raycaster();
        this.raycaster.near = 0;
        this.raycaster.far = MAX_PICK_DISTANCE;
        this.activeGrabs = new Map();
        this.suppressedSelects = new Set();
        this.handStates = new Map();
        this.destroyed = false;
        this._handSignature = '';
        this._poseMatrix = new THREE.Matrix4();
        this._rayOrigin = new THREE.Vector3();
        this._rayDirection = new THREE.Vector3();
        this._listeners = {
            selectstart: (event) => this.handleSelectStart(event),
            select: (event) => this.handleSelect(event),
            selectend: (event) => this.handleSelectEnd(event),
            squeezestart: (event) => this.handleSqueezeStart(event),
            squeeze: (event) => this.handleSqueeze(event),
            squeezeend: (event) => this.handleSqueezeEnd(event),
            inputsourceschange: (event) => this.handleInputSourcesChange(event),
            visibilitychange: () => {
                if (this.session?.visibilityState === 'visible') return;
                for (const source of [...this.activeGrabs.keys()]) this._endGrab(source, { cancel: true });
                this.handStates.clear();
            }
        };
    }

    start() {
        for (const [event, handler] of Object.entries(this._listeners)) {
            this.session.addEventListener?.(event, handler);
        }
        return this;
    }

    destroy({ cancelActive = true } = {}) {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const [event, handler] of Object.entries(this._listeners)) {
            this.session?.removeEventListener?.(event, handler);
        }
        for (const source of [...this.activeGrabs.keys()]) {
            this._endGrab(source, { cancel: cancelActive });
        }
        this.activeGrabs.clear();
        this.suppressedSelects.clear();
        this.handStates.clear();
        this.panelSelects.clear();
        this.panelSqueezes.clear();
        this.panel = null;
        this.session = null;
        this.referenceSpace = null;
        this.transformGestures = null;
    }

    getHands() {
        return clonePlain([...this.handStates.values()], []);
    }

    getInputSummary() {
        return summarizeXRInputSources(this.session);
    }

    setReferenceSpace(referenceSpace) {
        if (this.destroyed || !referenceSpace) return false;
        this.referenceSpace = referenceSpace;
        return true;
    }

    handleSelectStart(event) {
        const source = event?.inputSource;
        if (this.session?.visibilityState && this.session.visibilityState !== 'visible') return false;
        if (!this.activeGrabs.has(source) && this.panel?.handleSelectStart(event)) {
            this.panelSelects.add(source);
            return true;
        }
        if (!shouldStartXRGrab('selectstart', source)) return false;
        const existing = this.activeGrabs.get(source);
        if (existing) {
            // Some hand profiles surface one grasp as both squeeze and select.
            // When squeeze already owns the gesture, consume the duplicate
            // select sequence instead of activating the held object mid-grab.
            if (existing.trigger !== 'select') this.suppressedSelects.add(source);
            return false;
        }
        if (this.activeGrabs.size > 0 || this.transformGestures?.active) {
            this.suppressedSelects.add(source);
            return false;
        }
        return this._beginGrab(source, 'select', event?.frame);
    }

    handleSelect(event) {
        const source = event?.inputSource;
        if (!source) return false;
        if (this.panelSelects?.has(source)) {
            this.panel?.handleSelect(event);
            return true;
        }
        if (this.session?.visibilityState && this.session.visibilityState !== 'visible') return false;
        if (!this.activeGrabs.has(source) && this.panel?.handleSelect(event)) return true;
        if (this.suppressedSelects.has(source)) return true;
        const state = this.activeGrabs.get(source);
        if (state?.trigger === 'select') {
            // Capture the completion event's pose before selectend commits. A
            // fast pinch can move between the last compositor callback and the
            // select event; without this final sample the object may finish one
            // frame behind, or be mistaken for a stationary activation.
            if (!this._updateGrab(source, state, event?.frame)) {
                return this._cancelUnavailableGrab(source, state);
            }
            state.selectCompleted = true;
            return true;
        }
        // Controller trigger, gaze, and screen sources are activation inputs.
        // Controller object movement is intentionally owned by squeeze.
        return this._activateFromRay(source, event?.frame);
    }

    handleSelectEnd(event) {
        const source = event?.inputSource;
        if (this.panelSelects?.delete(source)) {
            this.panel?.handleSelectEnd(event);
            return true;
        }
        if (source && this.suppressedSelects.delete(source)) return true;
        const state = source ? this.activeGrabs.get(source) : null;
        if (!state || state.trigger !== 'select') return false;
        return this._endGrab(source, {
            activate: state.selectCompleted === true && state.moved !== true
        });
    }

    handleSqueezeStart(event) {
        const source = event?.inputSource;
        if (this.session?.visibilityState && this.session.visibilityState !== 'visible') return false;
        if (!this.activeGrabs.has(source) && this.panel?.hitTest(source, event?.frame)) {
            this.panelSqueezes.add(source);
            return true;
        }
        if (!shouldStartXRGrab('squeezestart', source)) return false;
        return this._beginGrab(source, 'squeeze', event?.frame);
    }

    handleSqueeze(event) {
        const source = event?.inputSource;
        if (this.panelSqueezes?.has(source)) return true;
        const state = source ? this.activeGrabs.get(source) : null;
        if (!state || state.trigger !== 'squeeze') return false;
        if (!this._updateGrab(source, state, event?.frame)) {
            return this._cancelUnavailableGrab(source, state);
        }
        state.squeezeCompleted = true;
        return true;
    }

    handleSqueezeEnd(event) {
        const source = event?.inputSource;
        if (this.panelSqueezes?.delete(source)) return true;
        const state = source ? this.activeGrabs.get(source) : null;
        if (!state || state.trigger !== 'squeeze') return false;
        return this._endGrab(source);
    }

    handleInputSourcesChange(event) {
        for (const source of Array.from(event?.removed || [])) {
            if (this.activeGrabs.has(source)) this._endGrab(source, { cancel: true });
            this.suppressedSelects.delete(source);
            this.panelSelects.delete(source);
            this.panelSqueezes.delete(source);
            this.panel?.handleSelectEnd({ inputSource: source });
        }
        this.grid.modules.emit?.('webxr:input-sources-changed', this.getInputSummary());
    }

    update(frame) {
        if (this.destroyed || !frame) return false;
        if (this.session?.visibilityState && this.session.visibilityState !== 'visible') {
            for (const source of [...this.activeGrabs.keys()]) this._endGrab(source, { cancel: true });
            this.handStates.clear();
            return false;
        }
        this._updateHandStates(frame);
        for (const [source, state] of [...this.activeGrabs]) {
            if (!this._updateGrab(source, state, frame)) {
                this._cancelUnavailableGrab(source, state);
            }
        }
        return true;
    }

    _cancelUnavailableGrab(source, state) {
        // Permission/authority loss cancels inside the UI boundary. Explicitly
        // cancel as a backstop for stale handles, malformed previews, and
        // dependency transitions reached from an input event between frames.
        this.transformGestures?.cancel?.(state?.handle);
        this.activeGrabs.delete(source);
        this.grid.modules.emit?.('webxr:grab-cancelled', {
            entityId: state?.entityId || null,
            input: inputSourceLabel(source),
            reason: 'transform-unavailable'
        });
        return false;
    }

    _pose(frame, space, joint = false) {
        if (!frame || !space || !this.referenceSpace) return null;
        try {
            if (joint && typeof frame.getJointPose === 'function') {
                return frame.getJointPose(space, this.referenceSpace);
            }
            return frame.getPose?.(space, this.referenceSpace) || null;
        } catch {
            return null;
        }
    }

    _matrixForSpace(frame, space, joint = false) {
        return matrixFromXRPose(this._pose(frame, space, joint), new THREE.Matrix4());
    }

    _activeEntity(entityId) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity) return null;
        const active = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const activeIds = active instanceof Set ? active : new Set(active || []);
        return activeIds.has(entity.id) ? entity : null;
    }

    _raycast(source, frame) {
        const sceneModule = this.grid.modules.get('core.scene');
        const scene = sceneModule?.scene;
        if (!scene || !source?.targetRaySpace) return null;
        const rayMatrix = this._matrixForSpace(frame, source.targetRaySpace);
        if (!rayMatrix) return null;

        this._rayOrigin.setFromMatrixPosition(rayMatrix);
        this._rayDirection.set(0, 0, -1).transformDirection(rayMatrix).normalize();
        this.raycaster.ray.set(this._rayOrigin, this._rayDirection);
        const camera = sceneModule.api?.getInteractionCamera?.()
            || sceneModule.renderCamera
            || sceneModule.camera;
        if (camera?.layers) this.raycaster.layers.mask = camera.layers.mask;
        scene.updateMatrixWorld?.(true);

        const hit = intersectEntityPickupTarget(this.raycaster, scene);
        const entityId = hit?.object?.userData?.entityId
            || hit?.object?.userData?.selectionEntityId;
        if (!entityId) return null;
        const entity = this._activeEntity(entityId);
        return entity ? { hit, entity, rayMatrix } : null;
    }

    _anchorMatrix(source, frame, preferred = null) {
        if (preferred === 'grip') {
            const matrix = this._matrixForSpace(frame, source?.gripSpace);
            return matrix ? { kind: 'grip', matrix } : null;
        }
        if (preferred === 'target-ray') {
            const matrix = this._matrixForSpace(frame, source?.targetRaySpace);
            return matrix ? { kind: 'target-ray', matrix } : null;
        }
        const grip = this._matrixForSpace(frame, source?.gripSpace);
        if (grip) return { kind: 'grip', matrix: grip };
        const ray = this._matrixForSpace(frame, source?.targetRaySpace);
        return ray ? { kind: 'target-ray', matrix: ray } : null;
    }

    _entityMatrix(entity) {
        return new THREE.Matrix4().compose(
            new THREE.Vector3(
                finiteVector(entity?.position?.x),
                finiteVector(entity?.position?.y),
                finiteVector(entity?.position?.z)
            ),
            new THREE.Quaternion().setFromEuler(new THREE.Euler(
                finiteVector(entity?.rotation?.x),
                finiteVector(entity?.rotation?.y),
                finiteVector(entity?.rotation?.z),
                'XYZ'
            )),
            new THREE.Vector3(
                finiteVector(entity?.scale?.x, 1),
                finiteVector(entity?.scale?.y, 1),
                finiteVector(entity?.scale?.z, 1)
            )
        );
    }

    _beginGrab(source, trigger, frame) {
        if (this.destroyed || !source || this.activeGrabs.has(source)) return false;
        const target = this._raycast(source, frame);
        if (!target) return false;
        // Presence avatars are never world-editable objects. Likewise, a press
        // on a media-control mesh belongs to that control rather than to object
        // pickup; the later completed select may still activate the entity.
        if (target.entity.type === 'core:avatar'
            || target.hit.object?.userData?.mediaAction) return false;
        const handle = this.transformGestures?.begin?.(target.entity.id, {
            historyLabel: 'XR grab'
        });
        if (!handle) return false;

        const entity = this._activeEntity(target.entity.id);
        const anchor = this._anchorMatrix(source, frame);
        if (!entity || !anchor) {
            this.transformGestures?.cancel?.(handle);
            return false;
        }

        const objectMatrix = this._entityMatrix(entity);
        const offsetMatrix = anchor.matrix.clone().invert().multiply(objectMatrix);
        const startQuaternion = new THREE.Quaternion().setFromEuler(new THREE.Euler(
            entity.rotation.x,
            entity.rotation.y,
            entity.rotation.z,
            'XYZ'
        ));
        this.activeGrabs.set(source, {
            entityId: entity.id,
            handle,
            trigger,
            anchorKind: anchor.kind,
            offsetMatrix,
            startPosition: new THREE.Vector3(entity.position.x, entity.position.y, entity.position.z),
            startQuaternion,
            scale: { x: entity.scale.x, y: entity.scale.y, z: entity.scale.z },
            moved: false,
            selectCompleted: false,
            squeezeCompleted: false,
            hitObject: target.hit.object,
            hitPoint: target.hit.point?.clone?.() || null
        });
        this.grid.modules.emit?.('webxr:grab-start', {
            entityId: entity.id,
            input: inputSourceLabel(source),
            anchor: anchor.kind
        });
        return true;
    }

    _updateGrab(source, state, frame) {
        const anchor = this._anchorMatrix(source, frame, state.anchorKind);
        if (!anchor) return true;
        const worldMatrix = anchor.matrix.clone().multiply(state.offsetMatrix);
        const decomposed = transformFromMatrix(worldMatrix, state.scale);
        if (!decomposed) return true;

        const position = decomposed.transform.position;
        const distance = state.startPosition.distanceTo(new THREE.Vector3(
            position.x,
            position.y,
            position.z
        ));
        const angle = quaternionAngle(state.startQuaternion, decomposed.quaternion);
        if (state.trigger === 'select') {
            if (!state.moved && (distance >= SELECT_TAP_DISTANCE || angle >= SELECT_TAP_ROTATION)) {
                state.moved = true;
            }
            if (!state.moved) return true;
        } else if (
            distance >= CONTROLLER_MOVE_DISTANCE
            || angle >= CONTROLLER_MOVE_ROTATION
        ) {
            state.moved = true;
        }

        return this.transformGestures?.update?.(
            state.handle,
            decomposed.transform
        ) !== false;
    }

    _endGrab(source, { cancel = false, activate = false } = {}) {
        const state = this.activeGrabs.get(source);
        if (!state) return false;
        this.activeGrabs.delete(source);
        const completed = didXRActionComplete(state.trigger, state);
        const commit = !cancel && shouldCommitXRGrab(state);
        const result = commit
            ? this.transformGestures?.finish?.(state.handle)
            : this.transformGestures?.cancel?.(state.handle);
        if (!cancel && activate) {
            this._activateEntity(state.entityId, {
                object: state.hitObject,
                point: state.hitPoint
            });
        }
        const succeeded = result !== false;
        const committed = commit && succeeded;
        const cancelled = cancel || !completed || (commit && !succeeded);
        this.grid.modules.emit?.(cancelled ? 'webxr:grab-cancelled' : 'webxr:grab-end', {
            entityId: state.entityId,
            input: inputSourceLabel(source),
            moved: state.moved === true,
            committed,
            ...(commit && !succeeded ? { reason: 'transform-commit-failed' } : {})
        });
        return succeeded;
    }

    _activateFromRay(source, frame) {
        const target = this._raycast(source, frame);
        if (!target) return false;
        return this._activateEntity(target.entity.id, {
            object: target.hit.object,
            point: target.hit.point
        });
    }

    _activateEntity(entityId, { object = null, point = null } = {}) {
        const entity = this._activeEntity(entityId);
        if (!entity) return false;
        const uiModule = this.grid.modules.get('core.ui');
        const mediaAction = object?.userData?.mediaAction;
        if (mediaAction) {
            // Media controls are ordinary pickable world meshes, but desktop
            // routes them through mousedown rather than double-click. Mirror
            // that permission split so XR can play/scrub and author volume
            // without turning a button press into an object grab.
            const changesAuthoredVolume = mediaAction.startsWith('volume');
            const changesSharedTransport = entity.mediaPlaybackRuntime?.()
                ?.usesSharedPlayback?.() === true;
            const requiredAction = changesAuthoredVolume
                ? 'entity:modify'
                : changesSharedTransport
                    ? 'entity:media-control'
                    : null;
            const allowed = !requiredAction || uiModule?.worldInteractions?._canLocally?.(
                requiredAction,
                entity.data?.owner,
                entity.data?.mutationAccess
            ) === true;
            const interacted = allowed && entity.mediaControls?.handleMouseDown?.(
                object,
                point
            ) === true;
            this.grid.modules.emit?.('webxr:selected', {
                entityId: entity.id,
                interacted,
                mediaAction
            });
            return interacted;
        }
        this.grid.modules.emit?.('entity:clicked', {
            entityId: entity.id,
            object: object || entity.mesh || null,
            point: point?.clone?.() || point || null,
            screenX: Number(globalThis.innerWidth) / 2 || 0,
            screenY: Number(globalThis.innerHeight) / 2 || 0,
            source: 'webxr'
        });
        let interacted = uiModule?.api?.interactEntity?.(
            entity.id,
            'webxr'
        ) === true;
        if (!interacted) {
            // Reuse the complete desktop activation policy for files and entity
            // types without an authored Interaction component (viewer, media,
            // image visibility, model toggle, or the entity's own onInteract).
            this.grid.modules.emit?.('entity:dblclicked', {
                entityId: entity.id,
                object: object || entity.mesh || null,
                point: point?.clone?.() || point || null,
                screenX: Number(globalThis.innerWidth) / 2 || 0,
                screenY: Number(globalThis.innerHeight) / 2 || 0,
                source: 'webxr'
            });
            interacted = true;
        }
        this.grid.modules.emit?.('webxr:selected', {
            entityId: entity.id,
            interacted
        });
        return true;
    }

    _updateHandStates(frame) {
        const next = new Map();
        let unknownIndex = 0;
        for (const source of Array.from(this.session?.inputSources || [])) {
            if (!source?.hand) continue;
            const handedness = ['left', 'right'].includes(source.handedness)
                ? source.handedness
                : `unknown-${unknownIndex++}`;
            const joints = {};
            for (const name of HAND_JOINT_NAMES) {
                const jointSpace = source.hand.get?.(name);
                if (!jointSpace) continue;
                const pose = this._pose(frame, jointSpace, true);
                const matrix = matrixFromXRPose(pose, this._poseMatrix);
                const decomposed = matrix ? transformFromMatrix(matrix) : null;
                if (!decomposed) continue;
                joints[name] = {
                    ...decomposed.transform,
                    radius: Number.isFinite(Number(pose?.radius)) ? Number(pose.radius) : null
                };
            }
            next.set(handedness, {
                handedness: source.handedness || 'none',
                targetRayMode: source.targetRayMode || 'unknown',
                profiles: Array.from(source.profiles || []).slice(0, 16),
                joints
            });
        }
        this.handStates = next;
        const signature = [...next.keys()].sort().join('|');
        if (signature !== this._handSignature) {
            this._handSignature = signature;
            this.grid.modules.emit?.('webxr:hand-tracking-changed', {
                hands: this.getHands()
            });
        }
    }
}
