// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { Entity } from '../Entity.js';

// A pick target small enough not to obscure the model it belongs to, but large
// enough to click. Only one geometry and one material exist for every group in
// the world, so an unpacked model with two hundred empties costs two GPU
// resources rather than four hundred.
const PICK_SIZE = 0.2;

// The cache is keyed on a global symbol rather than held in module scope.
// core.entities carries live entities across its own hot reload, and a reload
// re-evaluates this module — so module-scoped singletons would give every
// reload generation its own "shared" geometry and material while entities from
// earlier generations kept the old ones alive. That accumulates GPU resources
// across reloads, which is exactly what sharing them was meant to avoid.
const PICK_RESOURCES = Symbol.for('grid.groupEntity.pickResources');

function pickResources() {
    let resources = globalThis[PICK_RESOURCES];
    if (!resources?.geometry || !resources?.material) {
        resources = {
            geometry: new THREE.BoxGeometry(PICK_SIZE, PICK_SIZE, PICK_SIZE),
            material: new THREE.MeshBasicMaterial({ visible: false })
        };
        globalThis[PICK_RESOURCES] = resources;
    }
    return resources;
}

/**
 * GroupEntity - a transform-only object (core:group).
 *
 * A glTF empty, armature root, or Blender collection carries a transform and
 * children but no geometry of its own. Reusing a primitive for those would
 * allocate a geometry and a material per node, which an unpacked model
 * multiplies by every empty it contains.
 *
 * Grid's picking traverses for meshes carrying `userData.entityId`, so a group
 * made only of a Group would be invisible to selection and could be reached
 * only from a list. It therefore carries one small invisible pick proxy built
 * from shared resources, and `data.pickable: false` turns that off for a group
 * that should stay out of the way entirely.
 */
export class GroupEntity extends Entity {
    async onCreate() {
        this.mesh = new THREE.Group();
        this.mesh.position.copy(this.position);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.scale.copy(this.scale);

        if (this.data.pickable !== false) {
            const { geometry, material } = pickResources();
            this.pickProxy = new THREE.Mesh(geometry, material);
            this._sizePickProxy();
            this.pickProxy.userData.entityId = this.id;
            this.mesh.add(this.pickProxy);
        }
    }

    _sizePickProxy() {
        const size = Number(this.data.pickSize);
        this.pickProxy.scale.setScalar(Number.isFinite(size) && size > 0
            ? Math.min(10, Math.max(0.01, size)) / 0.2 : 1);
    }

    setPickable(pickable) {
        const next = pickable !== false;
        this.data.pickable = next;
        if (next && !this.pickProxy) {
            const { geometry, material } = pickResources();
            this.pickProxy = new THREE.Mesh(geometry, material);
            this._sizePickProxy();
            this.pickProxy.userData.entityId = this.id;
            this.mesh?.add(this.pickProxy);
            return;
        }
        if (!next && this.pickProxy) {
            this.pickProxy.removeFromParent();
            this.pickProxy = null;
        }
    }

    onDestroy() {
        // The geometry and material are shared by every group in the world, so
        // this entity owns neither and disposes neither.
        this.pickProxy?.removeFromParent();
        this.pickProxy = null;
        super.onDestroy?.();
    }
}
