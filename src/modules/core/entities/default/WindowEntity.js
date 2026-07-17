import * as THREE from 'three';
import { Entity } from '../Entity.js';

// World units per CSS pixel for windows placed into 3D space. Shared with
// WindowManager so the placeholder mesh and the live CSS3D overlay align.
export const WINDOW_WORLD_SCALE = 0.01;

/**
 * WindowEntity - 3D placeholder for a UI window placed into the world.
 *
 * The user who placed the window sees the live DOM window (CSS3D overlay,
 * managed by WindowManager) anchored to this entity; everyone else sees
 * this panel with the window's title. Private windows deliberately render as
 * a blank plane with no title/content clues. data: { title, width, height,
 * private } (px).
 */
export class WindowEntity extends Entity {
    async onCreate() {
        const width = this.data.width || 260;
        const height = this.data.height || 180;
        const title = this.data.title || 'Window';

        const geometry = new THREE.PlaneGeometry(
            width * WINDOW_WORLD_SCALE,
            height * WINDOW_WORLD_SCALE
        );

        if (this.data.private === true) {
            // Do not create a canvas/texture at all: a foreign client sees a
            // neutral blank spatial placeholder and cannot recover title or
            // content hints from its material. The owner-side WindowManager
            // replaces this mesh with the private live DOM view.
            const material = new THREE.MeshBasicMaterial({
                color: 0x14141e,
                side: THREE.DoubleSide
            });
            this.mesh = new THREE.Mesh(geometry, material);
            this.mesh.position.copy(this.position);
            this.mesh.rotation.copy(this.rotation);
            this.mesh.scale.copy(this.scale);
            return;
        }

        const canvas = document.createElement('canvas');
        canvas.width = 512;
        canvas.height = Math.round(512 * (height / width));
        const ctx = canvas.getContext('2d');

        // Panel body
        ctx.fillStyle = 'rgba(20, 20, 30, 0.95)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.strokeStyle = '#444';
        ctx.lineWidth = 4;
        ctx.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);

        // Title bar
        const barHeight = Math.round(canvas.height * (34 / height));
        ctx.fillStyle = 'rgba(40, 40, 55, 0.95)';
        ctx.fillRect(2, 2, canvas.width - 4, barHeight);
        ctx.fillStyle = '#eee';
        ctx.font = `600 ${Math.round(barHeight * 0.5)}px system-ui, sans-serif`;
        ctx.textBaseline = 'middle';
        ctx.fillText(title, 16, 2 + barHeight / 2);

        const texture = new THREE.CanvasTexture(canvas);
        const material = new THREE.MeshBasicMaterial({
            map: texture,
            side: THREE.DoubleSide,
            transparent: true
        });

        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.position.copy(this.position);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.scale.copy(this.scale);
    }
}
