// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

// Canvas px per world unit — matches the legacy 256px-wide, 0.6-unit label
// so text renders at the same on-screen size as before.
const PX_PER_UNIT = 256 / 0.6;
const CANVAS_HEIGHT = 64;
const WORLD_HEIGHT = 0.15;
const COLLAPSED_MAX_PX = 236; // text wider than this is truncated until hovered
const MAX_CANVAS_PX = 1024;
const DROP_MARGIN = 0.12; // world-unit gap between the object and the tag

const _offset = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _box = new THREE.Box3();
const _childBox = new THREE.Box3();
const _mat = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _imageBasis = new THREE.Matrix4();

// Images fit inside a frame, often leaving unused height. Measure just the
// visible plane (or bezel) along the viewer's vertical axis. The depth of
// the surface center keeps the sprite on the same plane for upright photos.
function imageTagOffset(entity, margin) {
    const { mesh, imagePlane, bezelMesh, fileContentGroup } = entity;
    if (!imagePlane?.visible || fileContentGroup?.visible === false) return false;
    const surface = bezelMesh?.visible ? bezelMesh : imagePlane;
    const geometry = surface.geometry;
    if (!geometry?.boundingBox) geometry?.computeBoundingBox?.();
    if (!geometry?.boundingBox || geometry.boundingBox.isEmpty()) return false;

    const scene = entity.grid?.modules?.get?.('core.scene')?.api;
    const flatland = scene?.isFlatlandPresentationActive?.() === true;
    if (mesh.matrixAutoUpdate) mesh.updateMatrix();
    _imageBasis.copy(mesh.matrix);
    if (flatland) scene.getFlatlandPresentationMatrix?.(entity, mesh.matrix, _imageBasis);
    // Include ancestor transforms, but remove translation before projecting
    // offsets. Flatland's screen-down direction is world +Z.
    if (mesh.parent) _imageBasis.premultiply(mesh.parent.matrixWorld);
    const camera = scene?.getInteractionCamera?.();
    if (flatland) _imageBasis.premultiply(_mat.makeRotationX(Math.PI / 2));
    else if (camera?.matrixWorldInverse) _imageBasis.premultiply(camera.matrixWorldInverse);
    _imageBasis.setPosition(0, 0, 0);
    if (Math.abs(_imageBasis.determinant()) < 1e-12) return false;

    _mat.copy(_imageBasis);
    if (fileContentGroup && surface.parent === fileContentGroup) {
        if (fileContentGroup.matrixAutoUpdate) fileContentGroup.updateMatrix();
        _mat.multiply(fileContentGroup.matrix);
    }
    if (surface.matrixAutoUpdate) surface.updateMatrix();
    _childBox.copy(geometry.boundingBox).applyMatrix4(_mat.multiply(surface.matrix));
    _childBox.getCenter(_offset);
    _offset.y = _childBox.min.y - margin;
    _offset.applyMatrix4(_inv.copy(_imageBasis).invert());
    return true;
}

/**
 * NameTag - floating name label for entities.
 *
 * A camera-facing sprite parented to the entity mesh, with two guarantees
 * the old inline labels didn't have:
 *
 * - Stable placement: every frame the tag counteracts the mesh's rotation
 *   and scale, so it hangs at a fixed world offset straight below the
 *   entity's origin (spinner animation, manual rotation and scaling never
 *   move or resize it), at a drop distance derived from the mesh's
 *   rotation-invariant bounding radius. Image files instead follow the
 *   lower edge of their displayed surface.
 * - Hover expansion: names too long for the collapsed width are truncated
 *   with an ellipsis; while the entity (or the tag itself) is hovered the
 *   full name is revealed on a darkened pill background.
 *
 * Visibility follows entity.data.showNameTag (default on), which the
 * Properties window exposes as a toggle.
 */
export class NameTag {
    constructor(name, { bold = false, fontSize = 20 } = {}) {
        this.name = String(name ?? '');
        this.font = `${bold ? 'bold ' : ''}${fontSize}px Inter, sans-serif`;
        this.radius = 0.4; // refreshed from the mesh bounds on attach()
        this.hovered = false;

        this.canvas = document.createElement('canvas');
        this.ctx = this.canvas.getContext('2d');

        this.texture = new THREE.CanvasTexture(this.canvas);
        // Depth-tested so objects in front occlude the tag (a label showing
        // through a playing video reads as a glitch); depthWrite off so the
        // transparent canvas quad never clips geometry behind it.
        const material = new THREE.SpriteMaterial({
            map: this.texture,
            transparent: true,
            depthTest: true,
            depthWrite: false
        });
        this.sprite = new THREE.Sprite(material);
        this.baseHeight = WORLD_HEIGHT;
        this._layout();
    }

    // Size the canvas to fit the full (hovered) name up front so hover
    // redraws update the texture in place instead of reallocating it.
    _layout() {
        this.ctx.font = this.font;
        const fullWidth = Math.ceil(this.ctx.measureText(this.name).width);
        this.truncated = fullWidth > COLLAPSED_MAX_PX;
        this.canvas.width = Math.min(MAX_CANVAS_PX, Math.max(256, fullWidth + 48));
        this.canvas.height = CANVAS_HEIGHT;
        this.baseWidth = this.canvas.width / PX_PER_UNIT;
        this._draw();
    }

    // Change the displayed name (e.g. after a rename in the Info tab).
    setName(name) {
        name = String(name ?? '');
        if (name === this.name) return;
        this.name = name;
        this._layout();
    }

    // Parent the tag to the entity mesh. The sprite carries the entityId so
    // the scene's hover raycast hits the tag itself too (clicks stay
    // mesh-only, so the tag never swallows drags or double-clicks).
    attach(mesh, entityId) {
        this.sprite.userData.entityId = entityId;
        mesh.add(this.sprite);
        this.refreshBounds(mesh);
    }

    // Rotation-invariant bounding radius of the mesh in its local space:
    // the farthest any visible geometry gets from the mesh origin, so the
    // tag stays below the object no matter how it's rotated. Call again
    // when the mesh's contents change (e.g. a 3D model finishes loading).
    refreshBounds(mesh) {
        _box.makeEmpty();
        mesh.updateWorldMatrix(true, true);
        _inv.copy(mesh.matrixWorld).invert();

        mesh.traverseVisible((object) => {
            if (!object.isMesh || object.isSprite || !object.geometry) return;
            const geometry = object.geometry;
            if (!geometry.boundingBox) geometry.computeBoundingBox();
            if (geometry.boundingBox.isEmpty()) return;
            _childBox.copy(geometry.boundingBox)
                .applyMatrix4(_mat.copy(_inv).multiply(object.matrixWorld));
            _box.union(_childBox);
        });

        if (_box.isEmpty()) {
            this.radius = 0.4;
            return;
        }
        this.radius = Math.hypot(
            Math.max(Math.abs(_box.min.x), Math.abs(_box.max.x)),
            Math.max(Math.abs(_box.min.y), Math.abs(_box.max.y)),
            Math.max(Math.abs(_box.min.z), Math.abs(_box.max.z))
        );
    }

    // Called every frame (Entity.onUpdate). Cancels the parent mesh's
    // rotation and scale so the tag sits at a fixed world offset straight
    // below the entity origin, at a constant size.
    update(entity) {
        const mesh = entity.mesh;
        if (!mesh || this.sprite.parent !== mesh) return;

        this.sprite.visible = entity.data.showNameTag !== false;
        if (!this.sprite.visible) return;

        const sx = mesh.scale.x || 1;
        const sy = mesh.scale.y || 1;
        const sz = mesh.scale.z || 1;
        const maxScale = Math.max(sx, sy, sz);

        // Desired world offset from the entity origin, mapped back into the
        // mesh's local space (world = T + R·S·local → local = S⁻¹·R⁻¹·world).
        const margin = DROP_MARGIN + this.baseHeight / 2;
        if (!entity.imagePlane || !imageTagOffset(entity, margin)) {
            _offset.set(0, -(this.radius * maxScale + margin), 0);
            _offset.applyQuaternion(_quat.copy(mesh.quaternion).invert());
            _offset.divide(_scale.set(sx, sy, sz));
        }
        this.sprite.position.copy(_offset);

        // Counter the inherited scale so the label size stays constant.
        this.sprite.scale.set(this.baseWidth / sx, this.baseHeight / sy, 1);
    }

    setHovered(hovered) {
        hovered = !!hovered && this.truncated; // short names have nothing to reveal
        if (hovered === this.hovered) return;
        this.hovered = hovered;
        this._draw();
    }

    _draw() {
        const { ctx, canvas } = this;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.font = this.font;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        const showFull = this.hovered && this.truncated;
        const maxTextWidth = showFull ? canvas.width - 24 : COLLAPSED_MAX_PX;

        let text = this.name;
        if (ctx.measureText(text).width > maxTextWidth) {
            while (text.length > 0 && ctx.measureText(text + '…').width > maxTextWidth) {
                text = text.slice(0, -1);
            }
            text += '…';
        }

        // Darkened pill behind the expanded name so it stays readable over
        // whatever the long label now overlaps.
        if (showFull) {
            const pillWidth = ctx.measureText(text).width + 24;
            const pillHeight = 36;
            const x = (canvas.width - pillWidth) / 2;
            const y = (canvas.height - pillHeight) / 2;
            ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
            ctx.beginPath();
            if (ctx.roundRect) {
                ctx.roundRect(x, y, pillWidth, pillHeight, pillHeight / 2);
            } else {
                ctx.rect(x, y, pillWidth, pillHeight);
            }
            ctx.fill();
        }

        ctx.fillStyle = 'white';
        ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
        ctx.shadowBlur = 4;
        ctx.fillText(text, canvas.width / 2, canvas.height / 2);
        ctx.shadowBlur = 0;

        this.texture.needsUpdate = true;
    }

    dispose() {
        this.sprite.parent?.remove(this.sprite);
        this.texture.dispose();
        this.sprite.material.dispose();
    }
}
