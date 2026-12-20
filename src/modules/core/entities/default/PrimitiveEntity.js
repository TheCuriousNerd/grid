// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import { Entity } from '../Entity.js';

const PALETTE = [0x00ff88, 0xff5555, 0x5599ff, 0xffcc00, 0xcc66ff, 0x00ccff];
const MATERIAL_SURFACE_ORIGINAL = Symbol.for('grid.materialSurface.original');
// Shadow depth passes ignore material.opacity, so a nearly invisible object
// would still throw a full-strength shadow unless casting tracks alpha.
const SHADOW_OPACITY_THRESHOLD = 0.15;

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
            case 'cylinder':
                geometry = new THREE.CylinderGeometry(0.5, 0.5, 1, 24);
                break;
            case 'plane':
                // Bake the flat, face-up orientation into the geometry so the
                // entity's own rotation stays free for authoring.
                geometry = new THREE.PlaneGeometry(1, 1);
                geometry.rotateX(-Math.PI / 2);
                break;
            case 'capsule':
                geometry = new THREE.CapsuleGeometry(0.35, 0.6, 8, 16);
                break;
            case 'torus':
                // Authored dimensions survive saves/prefabs; keep legacy defaults.
                geometry = new THREE.TorusGeometry(
                    typeof this.data.torusRadius === 'number' && Number.isFinite(this.data.torusRadius)
                        ? Math.min(10, Math.max(0.05, this.data.torusRadius)) : 0.45,
                    typeof this.data.torusTube === 'number' && Number.isFinite(this.data.torusTube)
                        ? Math.min(5, Math.max(0.01, this.data.torusTube)) : 0.18, 16, 48);
                break;
            default:
                geometry = new THREE.BoxGeometry(1, 1, 1);
        }

        if (this.data.color === undefined) {
            this.data.color = PALETTE[Math.floor(Math.random() * PALETTE.length)];
        }

        const rawColor = this.data.color;
        const color = typeof rawColor === 'string'
            ? splitSerializedColor(rawColor, '#00ff88')
            : splitSerializedColor(`#${(rawColor >>> 0).toString(16).padStart(6, '0')}`, '#00ff88');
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
            transparent: opacity < 1,
            opacity,
            wireframe: this.data.wireframe === true,
            side: shape === 'plane' ? THREE.DoubleSide : THREE.FrontSide
        });

        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.castShadow = opacity >= SHADOW_OPACITY_THRESHOLD;
        this.mesh.receiveShadow = true;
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
