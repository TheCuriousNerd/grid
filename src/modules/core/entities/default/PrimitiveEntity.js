import * as THREE from 'three';
import { Entity } from '../Entity.js';

const PALETTE = [0x00ff88, 0xff5555, 0x5599ff, 0xffcc00, 0xcc66ff, 0x00ccff];

/**
 * PrimitiveEntity - basic placeable shapes (core:sphere, core:pyramid, ...).
 * The shape is derived from the entity type unless data.shape overrides it.
 */
export class PrimitiveEntity extends Entity {
    async onCreate() {
        const shape = this.data.shape || this.type.split(':')[1] || 'cube';

        let geometry;
        switch (shape) {
            case 'sphere':
                geometry = new THREE.SphereGeometry(0.5, 20, 14);
                break;
            case 'pyramid':
                geometry = new THREE.ConeGeometry(0.6, 1, 4);
                break;
            default:
                geometry = new THREE.BoxGeometry(1, 1, 1);
        }

        if (this.data.color === undefined) {
            this.data.color = PALETTE[Math.floor(Math.random() * PALETTE.length)];
        }

        const material = new THREE.MeshBasicMaterial({
            color: this.data.color,
            wireframe: this.data.wireframe !== false
        });

        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.position.copy(this.position);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.scale.copy(this.scale);
    }
}
