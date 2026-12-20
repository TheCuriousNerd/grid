// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import { Entity } from '../Entity.js';

const MATERIAL_SURFACE_ORIGINAL = Symbol.for('grid.materialSurface.original');
// Shadow depth passes ignore material.opacity, so a nearly invisible object
// would still throw a full-strength shadow unless casting tracks alpha.
const SHADOW_OPACITY_THRESHOLD = 0.15;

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
        const material = new THREE.MeshStandardMaterial({
            color: color.rgb,
            roughness: 0.55,
            metalness: 0,
            wireframe: this.data.wireframe === true,
            transparent: opacity < 1,
            opacity
        });
        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.castShadow = opacity >= SHADOW_OPACITY_THRESHOLD;
        this.mesh.receiveShadow = true;

        // Initial transform
        this.mesh.position.copy(this.position);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.scale.copy(this.scale);
    }

    // Wireframe is opt-in per object (data.wireframe); the Properties
    // checkbox and remote patches reapply it to the live material here.
    applyWireframe() {
        const material = this.mesh?.material;
        if (!material) return;
        const wireframe = this.data.wireframe === true;
        // A Material/Surface override recomputes from the pristine original
        // every frame, so the toggle must land on the original or the
        // component reverts it within a frame (and on reload).
        const original = material[MATERIAL_SURFACE_ORIGINAL];
        if (original) original.wireframe = wireframe;
        material.wireframe = wireframe;
    }

    applyStoredAppearance(options) {
        const changed = super.applyStoredAppearance(options);
        this._syncShadowCasting();
        return changed;
    }

    _syncShadowCasting() {
        const material = this.mesh?.material;
        if (!material) return;
        const opacity = material.transparent === true ? material.opacity : 1;
        this.mesh.castShadow = opacity >= SHADOW_OPACITY_THRESHOLD;
    }
}
