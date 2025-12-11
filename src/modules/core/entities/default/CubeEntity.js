import * as THREE from 'three';
import { Entity } from '../Entity.js';

export class CubeEntity extends Entity {
    async onCreate() {
        const geometry = new THREE.BoxGeometry(1, 1, 1);
        const material = new THREE.MeshBasicMaterial({ color: this.data.color || 0x00ff00, wireframe: true });
        this.mesh = new THREE.Mesh(geometry, material);

        // Initial transform
        this.mesh.position.copy(this.position);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.scale.copy(this.scale);
    }

    onUpdate(deltaTime) {
        super.onUpdate(deltaTime);
        // Spin
        this.rotation.x += deltaTime;
        this.rotation.y += deltaTime;
    }
}
