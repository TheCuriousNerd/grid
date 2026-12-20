// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { Entity } from '../Entity.js';

// World units per CSS pixel for windows placed into 3D space. Shared with
// WindowManager so the placeholder mesh and the live CSS3D overlay align.
export const WINDOW_WORLD_SCALE = 0.01;

// A placed window's pixel size arrives from a peer over the wire, and becomes a
// THREE geometry plus a canvas allocation, so it is clamped rather than trusted.
// The lower bound matches the smallest window WindowManager will create; the
// upper bound is well past any real display while keeping the title canvas
// bounded for extreme aspect ratios.
export const MIN_WINDOW_PANEL_PIXELS = 40;
export const MAX_WINDOW_PANEL_PIXELS = 8192;

export function clampWindowPanelPixels(value, fallback) {
    const numeric = Math.round(Number(value));
    if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
    return Math.min(MAX_WINDOW_PANEL_PIXELS, Math.max(MIN_WINDOW_PANEL_PIXELS, numeric));
}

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
        this.applyPanelSize();
    }

    /**
     * (Re)build the placeholder at the size in `data`. Called on create, and
     * again whenever a width/height change arrives — the owner resizes a placed
     * window from its edges or native corner, and peers must follow, so this
     * cannot be create-time-only work.
     *
     * Both the geometry AND the title canvas depend on the size: the canvas is
     * a fixed 512px wide and derives its height from the aspect ratio, and the
     * title bar derives its height from the pixel height. Swapping only the
     * geometry would leave a stretched title bar.
     *
     * Named to match the applyWireframe/applyVolume/applyBezelVisibility
     * convention SpaceManager's receive path already calls into.
     */
    applyPanelSize() {
        const width = clampWindowPanelPixels(this.data.width, 260);
        const height = clampWindowPanelPixels(this.data.height, 180);
        const isPrivate = this.data.private === true;
        if (this.mesh
            && this._panelWidth === width
            && this._panelHeight === height
            && this._panelPrivate === isPrivate) {
            return false;
        }
        this._panelWidth = width;
        this._panelHeight = height;
        this._panelPrivate = isPrivate;

        const geometry = new THREE.PlaneGeometry(
            width * WINDOW_WORLD_SCALE,
            height * WINDOW_WORLD_SCALE
        );
        const material = isPrivate
            // Do not create a canvas/texture at all: a foreign client sees a
            // neutral blank spatial placeholder and cannot recover title or
            // content hints from its material. The owner-side WindowManager
            // replaces this mesh with the private live DOM view.
            ? new THREE.MeshBasicMaterial({ color: 0x14141e, side: THREE.DoubleSide })
            : new THREE.MeshBasicMaterial({
                map: this._buildTitleTexture(width, height),
                side: THREE.DoubleSide,
                transparent: true
            });

        if (this.mesh) {
            // Replace in place so the mesh identity — and with it the
            // userData.entityId raycast tags and the scene parenting done by
            // core.entities at spawn — survives a resize.
            const previousGeometry = this.mesh.geometry;
            const previousMaterial = this.mesh.material;
            this.mesh.geometry = geometry;
            this.mesh.material = material;
            previousGeometry?.dispose?.();
            if (Array.isArray(previousMaterial)) {
                for (const entry of previousMaterial) {
                    entry?.map?.dispose?.();
                    entry?.dispose?.();
                }
            } else {
                previousMaterial?.map?.dispose?.();
                previousMaterial?.dispose?.();
            }
            // The generic Properties editor's colour/opacity live on the
            // material, so reapply them to the replacement.
            this.applyStoredAppearance?.();
            return true;
        }

        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.position.copy(this.position);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.scale.copy(this.scale);
        return true;
    }

    _buildTitleTexture(width, height) {
        const title = this.data.title || 'Window';
        const canvas = document.createElement('canvas');
        canvas.width = 512;
        canvas.height = Math.max(1, Math.round(512 * (height / width)));
        const ctx = canvas.getContext('2d');

        // Panel body
        ctx.fillStyle = 'rgba(20, 20, 30, 0.95)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.strokeStyle = '#444';
        ctx.lineWidth = 4;
        ctx.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);

        // Title bar
        const barHeight = Math.max(1, Math.round(canvas.height * (34 / height)));
        ctx.fillStyle = 'rgba(40, 40, 55, 0.95)';
        ctx.fillRect(2, 2, canvas.width - 4, barHeight);
        ctx.fillStyle = '#eee';
        ctx.font = `600 ${Math.max(1, Math.round(barHeight * 0.5))}px system-ui, sans-serif`;
        ctx.textBaseline = 'middle';
        ctx.fillText(title, 16, 2 + barHeight / 2);

        return new THREE.CanvasTexture(canvas);
    }

    onDestroy() {
        // The base class disposes geometry and material but not the texture the
        // title canvas produced.
        const material = this.mesh?.material;
        for (const entry of Array.isArray(material) ? material : [material]) {
            entry?.map?.dispose?.();
        }
        super.onDestroy();
    }
}
