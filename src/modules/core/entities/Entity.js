import * as THREE from 'three';

export const DEFAULT_OBJECT_ROTATION_SPEED = 60;
export const MAX_OBJECT_ROTATION_SPEED = 1440;

export function normalizeObjectRotationSpeed(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return DEFAULT_OBJECT_ROTATION_SPEED;
    return Math.min(MAX_OBJECT_ROTATION_SPEED, Math.max(0, numeric));
}

function finiteTransformNumber(value, fallback) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

export class Entity {
    constructor(id, type, data = {}, moduleManager) {
        this.id = id;
        this.type = type;
        this.data = data;
        this.grid = moduleManager; // Access to other modules

        // Position/Rotation/Scale
        this.position = new THREE.Vector3(data.position?.x || 0, data.position?.y || 0, data.position?.z || 0);
        this.rotation = new THREE.Euler(data.rotation?.x || 0, data.rotation?.y || 0, data.rotation?.z || 0);
        this.scale = new THREE.Vector3(
            finiteTransformNumber(data.scale?.x, 1),
            finiteTransformNumber(data.scale?.y, 1),
            finiteTransformNumber(data.scale?.z, 1)
        );

        // Three.js object
        this.mesh = null;

        // Optional floating name label (NameTag); subclasses that create one
        // get per-frame placement, hover expansion, the Properties toggle
        // (data.showNameTag) and disposal for free.
        this.nameTag = null;
    }

    async onCreate() {
        // Override in subclasses
    }

    // Scene hover (mouse over the entity or its name tag): reveal the full
    // name on truncated tags. Subclasses can override for extra behavior.
    onHoverStart() {
        this.nameTag?.setHovered(true);
    }

    onHoverEnd() {
        this.nameTag?.setHovered(false);
    }

    onUpdate(deltaTime) {
        // Preserve the original Spinner behavior: tumble around X and Y at a
        // fixed one radian per second. Existing saved `animate` flags keep
        // exactly the behavior they had before authored rotation speed existed.
        if (this.data.animate) {
            this.rotation.x += deltaTime;
            this.rotation.y += deltaTime;
        }

        // The new general Rotate control is a separate, authored Y-axis spin.
        // Store speed in degrees/second so the Properties value is readable.
        if (this.data.rotate) {
            this.rotation.y += THREE.MathUtils.degToRad(
                normalizeObjectRotationSpeed(this.data.rotationSpeed)
            ) * deltaTime;
        }

        // Sync mesh transform
        if (this.mesh) {
            this.mesh.position.copy(this.position);
            this.mesh.rotation.copy(this.rotation);
            this.mesh.scale.copy(this.scale);

            // Bobbing: subtle vertical hover, toggleable per object in the
            // Properties panel (data.bob). Visual-only — the entity's real
            // position is untouched. Suspended while a transform gizmo is
            // attached, so the gizmo's mesh write-back can't absorb the
            // bob offset into the real position.
            if (this.data.bob && !this._suspendBob) {
                this._bobPhase = (this._bobPhase || 0) + deltaTime * 1.5;
                this.mesh.position.y += Math.sin(this._bobPhase) * 0.02;
            }

            // Keep the name tag pinned below the object regardless of the
            // rotation/scale applied above.
            this.nameTag?.update(this);
        }
    }

    onDestroy() {
        this.nameTag?.dispose();
        this.nameTag = null;

        if (this.mesh) {
            // Remove from scene if we added it
            const sceneModule = this.grid.modules.get('core.scene');
            if (sceneModule && sceneModule.scene) {
                sceneModule.scene.remove(this.mesh);
            }

            // Cleanup geometry/materials
            if (this.mesh.geometry) this.mesh.geometry.dispose();
            if (this.mesh.material) {
                if (Array.isArray(this.mesh.material)) {
                    this.mesh.material.forEach(m => m.dispose());
                } else {
                    this.mesh.material.dispose();
                }
            }
        }
    }
}
