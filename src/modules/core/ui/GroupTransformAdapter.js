// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { FlatlandTransformAdapter } from '../../../core/FlatlandPresentation.js';

// A temporary pivot leaves the scene hierarchy intact (moving DOM-backed
// entities to a new parent would reload their browser guests).
export class GroupTransformAdapter {
    constructor(targets, presentationMatrix = () => null) {
        this.proxy = new THREE.Object3D();
        this.members = targets.map(entity => {
            const matrix = presentationMatrix(entity);
            const flatland = matrix ? new FlatlandTransformAdapter(entity, matrix) : null;
            const object = flatland?.proxy || entity;
            return { entity, flatland, position: object.position.clone(),
                quaternion: new THREE.Quaternion().setFromEuler(object.rotation),
                scale: object.scale.clone() };
        });
        for (const member of this.members) this.proxy.position.add(member.position);
        this.proxy.position.divideScalar(this.members.length || 1);
        this.center = this.proxy.position.clone();
    }

    apply() {
        for (const member of this.members) {
            const object = member.flatland?.proxy || member.entity;
            object.position.copy(member.position).sub(this.center)
                .multiply(this.proxy.scale).applyQuaternion(this.proxy.quaternion)
                .add(this.proxy.position);
            object.rotation.setFromQuaternion(this.proxy.quaternion.clone().multiply(member.quaternion));
            object.scale.copy(member.scale).multiply(this.proxy.scale);
            member.flatland?.apply({ minY: -Infinity });
        }
    }
}
