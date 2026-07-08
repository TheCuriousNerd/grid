import * as THREE from 'three';

export class Entity {
    constructor(id, type, data = {}, moduleManager) {
        this.id = id;
        this.type = type;
        this.data = data;
        this.grid = moduleManager; // Access to other modules

        // Position/Rotation/Scale
        this.position = new THREE.Vector3(data.position?.x || 0, data.position?.y || 0, data.position?.z || 0);
        this.rotation = new THREE.Euler(data.rotation?.x || 0, data.rotation?.y || 0, data.rotation?.z || 0);
        this.scale = new THREE.Vector3(data.scale?.x || 1, data.scale?.y || 1, data.scale?.z || 1);

        // Three.js object
        this.mesh = null;
    }

    async onCreate() {
        // Override in subclasses
    }

    onUpdate(deltaTime) {
        // Spinner: generic rotation animation, toggleable per object in the
        // Properties panel (data.animate).
        if (this.data.animate) {
            this.rotation.x += deltaTime;
            this.rotation.y += deltaTime;
        }

        // Sync mesh transform
        if (this.mesh) {
            this.mesh.position.copy(this.position);
            this.mesh.rotation.copy(this.rotation);
            this.mesh.scale.copy(this.scale);

            // Bobbing: subtle vertical hover, toggleable per object in the
            // Properties panel (data.bob). Visual-only — the entity's real
            // position is untouched.
            if (this.data.bob) {
                this._bobPhase = (this._bobPhase || 0) + deltaTime * 1.5;
                this.mesh.position.y += Math.sin(this._bobPhase) * 0.02;
            }
        }
    }

    onDestroy() {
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
