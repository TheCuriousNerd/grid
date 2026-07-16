import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import { Entity } from '../Entity.js';

export class CubeEntity extends Entity {
    async onCreate() {
        const geometry = new THREE.BoxGeometry(1, 1, 1);
        const rawColor = this.data.color ?? 0x00ff00;
        const color = typeof rawColor === 'string'
            ? splitSerializedColor(rawColor, '#00ff00')
            : splitSerializedColor(`#${(rawColor >>> 0).toString(16).padStart(6, '0')}`, '#00ff00');
        const rawOpacity = this.data.opacity;
        const storedOpacity = Number(rawOpacity);
        const opacity = rawOpacity !== null && rawOpacity !== undefined
            && Number.isFinite(storedOpacity)
            ? Math.min(1, Math.max(0, storedOpacity))
            : color.alpha;
        const material = new THREE.MeshBasicMaterial({
            color: color.rgb,
            wireframe: true,
            transparent: opacity < 1,
            opacity
        });
        this.mesh = new THREE.Mesh(geometry, material);

        // Initial transform
        this.mesh.position.copy(this.position);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.scale.copy(this.scale);
    }

}
