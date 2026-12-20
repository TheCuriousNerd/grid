// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { ACTIVE_AVATAR } from '../AvatarEditing.js';
import { registerModelAttachmentSource } from '../../assets/ModelAttachmentTargets.js';
import { tagComponentGizmo, disposeComponentGizmo } from '../../components/ComponentGizmos.js';
import { AVATAR_DISC_CROUCH_DROP, AVATAR_DISC_CROUCH_SCALE, isAvatarCrouching, getAvatarModelHeight, normalizeAvatarModel, normalizeAvatarMotion, playerAvatarVelocity } from '../../../../../shared/avatar-model.js';
import { acquireAvatarModel, acquireAvatarModelWithFallback } from '../AvatarModel.js';
import { spaceRequiresIdentityDiscs } from '../SpaceAvatarPolicy.js';
import {
    AVATAR_DISC_CENTER_HEIGHT,
    applyAvatarDiscMotionStyle,
    avatarDiscMotionRate,
    buildAvatarDiscLayers,
    isComposedAvatarDisc,
    normalizeAvatarDisc,
    resolveAvatarDiscColors,
    resolveAvatarDiscEffects
} from '../../../../core/avatarDisc.js';
import {
    DISC_COLOR_ROLES,
    DISC_GLOW_SPREAD,
    discShapeAura,
    isSpatialDiscLayer,
    resolveDiscMarker,
    resolveDiscShell
} from '../../../../core/avatarDiscDesign.js';
import { splitSerializedColor } from '../../../../core/color.js';
import { Entity } from '../../entities/Entity.js';
import { normalizeAvatarNameLabel } from '../../../../../shared/avatar-name-label.js';

// Roles that carry light: the identity colour, the secondary glow, and a
// composed disc's palette slots. They share the identity colour's alpha, dim
// together when away, and are what pulse and flicker modulate.
const LUMINOUS_ROLES = new Set(DISC_COLOR_ROLES);

// How a composed shell's finish reads under the scene lighting. `matte` is the
// classic body exactly; the others are the same material pushed in one
// direction each.
const SHELL_FINISHES = Object.freeze({
    matte: { metalness: 0.18, roughness: 0.72, envMapIntensity: 0.25, opacity: 0.96 },
    metal: { metalness: 0.88, roughness: 0.36, envMapIntensity: 1, opacity: 1 },
    gloss: { metalness: 0.32, roughness: 0.16, envMapIntensity: 0.8, opacity: 0.98 },
    ghost: { metalness: 0, roughness: 0.55, envMapIntensity: 0.2, opacity: 0.3, depthWrite: false }
});

// The classic shell is 18 mm tall; a composed shell scales this.
const SHELL_HEIGHT = 0.018;

/**
 * AvatarEntity - Disc-style avatar for user presence
 *
 * Visual design inspired by Tron/Ghost in the Shell:
 * - Layered, customizable horizontal identity disc
 * - Notch indicating facing direction
 * - Name label that billboards toward camera
 * - Optional video panel above disc
 * - Gaze indicator ray
 *
 * Structure:
 *        ┌─────────┐
 *        │  Video  │ (optional)
 *        └────┬────┘
 *             │
 *        ┌────┴────┐
 *       ╱    ●      ╲  ← notch (facing)
 *      │      ○      │ ← disc
 *       ╲           ╱
 *        └─────────┘
 * Name appears above by default; placement and gap belong to the profile.
 */
export class AvatarEntity extends Entity {
    static type = 'core:avatar';
    static name = 'User Avatar';

    async onCreate() {
        // The local third-person avatar is part of the camera rig rather than
        // an interactive world target. Keep that distinction as entity state
        // so rebuilding the disc cannot accidentally restore raycast tags.
        this._raycastEnabled = this.data.localUser !== true;

        // Current appearance; setName/setColor keep these in sync so live
        // profile edits can be diffed against them.
        this._name = this.data.name || 'User';
        const appearance = splitSerializedColor(this.data.color, '#6366f1');
        this._color = appearance.serialized;
        this._colorAlpha = appearance.alpha;
        this._away = false;
        this.data.color = this._color;
        const color = new THREE.Color(appearance.rgb);
        this._discAppearanceAuthored = !!(
            this.data.avatarDisc && typeof this.data.avatarDisc === 'object'
        );
        this._discAppearance = normalizeAvatarDisc(this.data.avatarDisc, this._color);
        this.data.avatarDisc = { ...this._discAppearance };
        // Identity patterns are derived locally from the owner's public key
        // rather than transmitted, so the seed has to survive every rebuild.
        this._discSeed = String(this.data.publicKey || this.data.userId || this.id || '');
        this._effectTime = 0;
        this._effectOpacityScale = 1;
        this._luminousMaterials = [];
        this._effects = [];
        this._layerFloats = [];
        this._layerPulses = [];

        // Create main group
        this.mesh = new THREE.Group();

        // Create disc assembly
        this.discGroup = new THREE.Group();
        this.mesh.add(this.discGroup);

        this._buildDiscVisuals(color);

        // Set disc hover height
        this.discGroup.position.y = AVATAR_DISC_CENTER_HEIGHT;

        // Create name label
        this.nameLabel = this.createNameLabel(this.data.name || 'User');
        this.setNameLabel(this.data.avatarNameLabel);
        this.mesh.add(this.nameLabel);

        // Quality indicator (for voice/video connections)
        this.qualityIndicator = this.createQualityIndicator();
        this.qualityIndicator.position.y = 0.2;
        this.qualityIndicator.visible = false;
        this.mesh.add(this.qualityIndicator);

        // Gaze ray (hidden by default)
        this.gazeRay = this.createGazeRay(color);
        this.gazeRay.visible = false;
        this.discGroup.add(this.gazeRay);

        // Speaking indicator rings
        this.speakingRings = this.createSpeakingRings(color);
        this.speakingRings.visible = false;
        this.discGroup.add(this.speakingRings);

        // Video panel placeholder (created on demand)
        this.videoPanel = null;

        // Animation state
        this.targetPosition = new THREE.Vector3().copy(this.position);
        this.previousTargetPosition = new THREE.Vector3().copy(this.position);
        this.velocity = new THREE.Vector3();
        this.targetRotation = this.data.rotation?.y || 0;
        this.speaking = false;
        this.audioLevel = 0;
        this.hoverOffset = 0;
        this.speakingAnimTime = 0;

        // Interpolation settings
        this.interpolationSpeed = 5; // Lower = smoother, higher = more responsive
        this.lastUpdateTime = performance.now();

        // Presence facing is a yaw on the root shared by the disc, VRM, and attachments.
        this.rotation.set(0, this.targetRotation, 0);
        this.mesh.rotation.copy(this.rotation);
        this.mesh.position.copy(this.position);
        this._avatarMotion = normalizeAvatarMotion(this.data.motion);
        this.setAvatarModel(this.data.avatarModel);
    }

    createNameLabel(name) {
        // Create a canvas for the text
        const canvas = document.createElement('canvas');
        canvas.width = 256;
        canvas.height = 64;
        this._drawNameLabel(canvas, name);

        // Create texture and sprite (kept so setName can redraw in place)
        const texture = new THREE.CanvasTexture(canvas);
        texture.needsUpdate = true;
        this._nameCanvas = canvas;
        this._nameTexture = texture;

        // Depth-tested like every other label: user names shouldn't bleed
        // through media or objects between you and the avatar.
        const material = new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
            depthTest: true,
            depthWrite: false
        });

        const sprite = new THREE.Sprite(material);
        sprite.scale.set(0.5, 0.125, 1);

        return sprite;
    }

    _drawNameLabel(canvas, name) {
        const context = canvas.getContext('2d');
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.font = 'bold 24px Inter, sans-serif';
        context.fillStyle = 'white';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(name, canvas.width / 2, canvas.height / 2);
    }

    // Live rename: redraw the existing label texture in place.
    setName(name) {
        if (!name || name === this._name) return;
        this._name = name;
        this.data.name = name;
        if (!this._nameCanvas || !this._nameTexture) return;
        this._drawNameLabel(this._nameCanvas, name);
        this._nameTexture.needsUpdate = true;
    }

    // Live recolor: retint every material that carries the user color,
    // without rebuilding any meshes.
    setColor(color) {
        if (!color) return;
        const appearance = splitSerializedColor(color, '#6366f1');
        if (appearance.serialized === this._color) return;
        this._color = appearance.serialized;
        this._colorAlpha = appearance.alpha;
        this.data.color = appearance.serialized; // enableVideo re-reads it for the border
        const c = new THREE.Color(appearance.rgb);
        const setOpacity = (material, opacity) => {
            if (!material) return;
            material.opacity = opacity;
            if (material.transparent !== true) {
                material.transparent = true;
                material.needsUpdate = true;
            }
        };
        this._discAppearance = normalizeAvatarDisc({
            ...this._discAppearance,
            ...(!this._discAppearanceAuthored ? { accent: null, marker: null } : {})
        }, this._color);
        this.data.avatarDisc = { ...this._discAppearance };
        this._refreshDiscMaterials(c);
        this.gazeRay?.material?.color?.copy(c);
        setOpacity(this.gazeRay?.material, 0.6 * this._colorAlpha);
        for (const ring of this.speakingRings?.children || []) {
            ring.material?.color?.copy(c);
            setOpacity(ring.material,
                (ring.userData.opacityFactor || 0) * this._colorAlpha);
        }
        this.videoBorder?.material?.color?.copy(c);
        setOpacity(this.videoBorder?.material, this._colorAlpha);
    }

    // Fields the update loop reads live every frame. Changing one must not
    // rebuild anything: a rebuild discards the accumulated angles, so a track
    // would visibly snap back to its authored start the moment a user changed
    // direction or manner — the opposite of what the accumulated angle is for.
    static MOTION_ONLY_FIELDS = ['motion', 'motionStyle', 'reverse', 'bob'];

    // Fields that only retint existing materials.
    static COLOR_ONLY_FIELDS = ['body', 'accent', 'marker', 'markerAlpha'];

    setAvatarDisc(value) {
        const next = normalizeAvatarDisc(value, this._color);
        if (value && typeof value === 'object') this._discAppearanceAuthored = true;
        const previous = this._discAppearance;
        // Both key sets: a disc that drops its design has fewer keys than the
        // one it replaces, and reading only the new ones would miss exactly
        // the change that matters.
        const changed = [...new Set([...Object.keys(next), ...Object.keys(previous)])].filter(
            (key) => JSON.stringify(next[key]) !== JSON.stringify(previous[key]));
        if (!changed.length) return;

        this._discAppearance = next;
        this.data.avatarDisc = { ...next };

        const motionOnly = AvatarEntity.MOTION_ONLY_FIELDS;
        const colorOnly = AvatarEntity.COLOR_ONLY_FIELDS;
        // A design whose palette alone moved is a colour change like any other.
        const paletteOnly = changed.includes('design')
            && AvatarEntity._designsDifferOnlyInPalette(previous.design, next.design);
        const retints = (key) => colorOnly.includes(key) || (key === 'design' && paletteOnly);
        if (changed.every((key) => motionOnly.includes(key))) return;
        if (changed.every((key) => motionOnly.includes(key) || retints(key))) {
            this._refreshDiscMaterials(new THREE.Color(
                splitSerializedColor(this._color, '#6366f1').rgb));
            return;
        }
        this._buildDiscVisuals(new THREE.Color(splitSerializedColor(this._color, '#6366f1').rgb));
    }

    static _designsDifferOnlyInPalette(previous, next) {
        if (!previous || !next) return false;
        const { palette: _a, ...before } = previous;
        const { palette: _b, ...after } = next;
        return JSON.stringify(before) === JSON.stringify(after);
    }

    // Rotating layers are rebuilt in a stable traversal order, so carrying the
    // angles across by position keeps a disc's phase through a rebuild that
    // does have to happen (an effect or detail change). When the structure
    // itself changed the mapping is arbitrary, which is harmless — any phase
    // is a valid phase.
    _captureLayerAngles() {
        const angles = [];
        this._discVisuals?.traverse?.((child) => {
            if (child.userData?.avatarDiscRotation) {
                angles.push(child.userData.avatarDiscAngle || 0);
            }
        });
        return angles;
    }

    _restoreLayerAngles(angles) {
        if (!angles?.length) return;
        let index = 0;
        this._discVisuals?.traverse?.((child) => {
            if (!child.userData?.avatarDiscRotation) return;
            const angle = angles[index++];
            if (angle === undefined) return;
            child.userData.avatarDiscAngle = angle;
            child.rotation.y = applyAvatarDiscMotionStyle(
                child.userData.avatarDiscManner || this._discAppearance.motionStyle, angle);
        });
    }

    // EntityManager invokes this after onCreate for ordinary world objects.
    // The base implementation treats data.color as one universal material
    // tint, but an avatar uses that field only for its primary identity track;
    // its body, accent, and glass are independently authored. Reapply the
    // role-aware palette so a camera-mode respawn cannot flatten the whole
    // disc back to the identity color.
    applyStoredAppearance() {
        this._refreshDiscMaterials(new THREE.Color(
            splitSerializedColor(this._color, '#6366f1').rgb
        ));
        return true;
    }

    _discMaterial(role, color, opacity) {
        const material = new THREE.MeshBasicMaterial({
            color,
            side: THREE.DoubleSide,
            transparent: true,
            // The dark face plate writes depth so the mirrored underside does
            // not bleed through it. Luminous tracks sit slightly above the
            // plate and keep depthWrite disabled.
            depthWrite: role === 'glass',
            opacity
        });
        material.userData.avatarDiscRole = role;
        material.userData.avatarDiscOpacity = opacity;
        return material;
    }

    _bodyMaterial(color, finish = 'matte', flatShading = false) {
        const bodyColor = new THREE.Color(color);
        const surface = SHELL_FINISHES[finish] || SHELL_FINISHES.matte;
        // Keep the shell physically present in the scene lighting, but make
        // its reflection broad and restrained. The earlier high-metalness,
        // low-roughness surface could flare into a nearly solid highlight at
        // particular camera angles.
        const material = new THREE.MeshStandardMaterial({
            color: bodyColor,
            emissive: bodyColor.clone().multiplyScalar(0.08),
            metalness: surface.metalness,
            roughness: surface.roughness,
            envMapIntensity: surface.envMapIntensity,
            side: THREE.DoubleSide,
            transparent: true,
            depthWrite: surface.depthWrite !== false,
            opacity: surface.opacity,
            // A polygonal shell is faceted on purpose; smooth normals would
            // shade its flat sides as if they were a badly made cylinder.
            flatShading
        });
        material.userData.avatarDiscRole = 'body';
        material.userData.avatarDiscOpacity = surface.opacity;
        return material;
    }

    _discMesh(geometry, material, y = 0) {
        const mesh = new THREE.Mesh(geometry, material);
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.y = y;
        mesh.renderOrder = this._discRenderOrder(material);
        this._tagRaycastObject(mesh);
        (this._discFaceVisuals || this._discVisuals).add(mesh);
        return mesh;
    }

    _tagRaycastObject(object) {
        if (this._raycastEnabled) object.userData.entityId = this.id;
        else delete object.userData.entityId;
    }

    setRaycastEnabled(enabled) {
        this._raycastEnabled = enabled !== false;
        this.mesh?.traverse?.((object) => {
            if (!object.userData) return;
            if (!this._raycastEnabled) {
                delete object.userData.entityId;
            } else if (object.isMesh) {
                object.userData.entityId = this.id;
            }
        });
    }

    _discRenderOrder(material) {
        const role = material?.userData?.avatarDiscRole;
        if (material?.userData?.avatarDiscEffect) return 4;
        if (role === 'glass') return 1;
        if (LUMINOUS_ROLES.has(role)) return 2;
        if (role === 'direction') return 3;
        return 0;
    }

    // Radius of the composed disc face. Pattern descriptors are authored as
    // fractions of it so one catalog can drive the world disc and the flat
    // Cyberdeck preview.
    static DISC_RADIUS = 0.2;

    _flatMesh(geometry, material, y, parent) {
        const mesh = new THREE.Mesh(geometry, material);
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.y = y;
        mesh.renderOrder = this._discRenderOrder(material);
        this._tagRaycastObject(mesh);
        parent.add(mesh);
        return mesh;
    }

    _ringGeometry(inner, outer, sweep) {
        // Segment the arc rather than the full circle so a 20° tick is not
        // tessellated like a complete ring.
        const segments = Math.max(4, Math.ceil(48 * sweep / (Math.PI * 2)));
        return new THREE.RingGeometry(inner, outer, segments, 1, 0, sweep);
    }

    // Marks that share a shape share its geometry, and marks that share a
    // (role, opacity) pair share a material. A dense pattern is 40-odd meshes
    // over a handful of GPU resources rather than 40 of each.
    _layerResources(colors) {
        const geometries = new Map();
        const materials = new Map();
        // Keys are exact: a uniform layer's marks all share one shape and one
        // material, which is where the sharing actually pays. Seeded per-mark
        // variation legitimately needs its own resources, and the primitive
        // budget is what bounds how many that can be. Rounding the keys instead
        // would quietly shift authored radii and opacities off their values.
        return {
            ring: (inner, outer, sweep) => {
                const key = `r${inner.toFixed(5)}:${outer.toFixed(5)}:${sweep.toFixed(5)}`;
                let geometry = geometries.get(key);
                if (!geometry) {
                    geometry = this._ringGeometry(inner, outer, sweep);
                    geometries.set(key, geometry);
                }
                return geometry;
            },
            circle: (radius) => {
                const key = `c${radius.toFixed(5)}`;
                let geometry = geometries.get(key);
                if (!geometry) {
                    geometry = new THREE.CircleGeometry(radius, 14);
                    geometries.set(key, geometry);
                }
                return geometry;
            },
            material: (role, opacity) => {
                const key = `${role}:${opacity.toFixed(5)}`;
                let material = materials.get(key);
                if (!material) {
                    material = this._discMaterial(role, colors[role], opacity);
                    materials.set(key, material);
                }
                return material;
            }
        };
    }

    // A regular polygon ring, built as a closed strip between an inner and an
    // outer n-gon. Circles cannot express this, and it is what makes the
    // polygonal identity patterns read as machined rather than drawn.
    _polygonGeometry(inner, outer, sides) {
        const positions = [];
        const step = Math.PI * 2 / sides;
        for (let i = 0; i < sides; i++) {
            const a = i * step;
            const b = (i + 1) * step;
            const ix1 = Math.cos(a) * inner, iy1 = Math.sin(a) * inner;
            const ox1 = Math.cos(a) * outer, oy1 = Math.sin(a) * outer;
            const ix2 = Math.cos(b) * inner, iy2 = Math.sin(b) * inner;
            const ox2 = Math.cos(b) * outer, oy2 = Math.sin(b) * outer;
            positions.push(
                ix1, iy1, 0, ox1, oy1, 0, ox2, oy2, 0,
                ix1, iy1, 0, ox2, oy2, 0, ix2, iy2, 0
            );
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position',
            new THREE.BufferAttribute(new Float32Array(positions), 3));
        geometry.computeVertexNormals();
        return geometry;
    }

    /**
     * Rasterize the shared pattern descriptors. One geometry and one material
     * per role are shared across a layer's primitives, so a dense pattern
     * costs far less than the per-segment materials this replaced.
     */
    _buildPatternLayers(layers, colors) {
        const radius = AvatarEntity.DISC_RADIUS;
        let y = 0.004;
        // The widest luminous track is the disc's identity band whatever
        // pattern produced it; status code and tests read it as `this.ring`,
        // and a primary-role layer always outranks an accent one.
        let identityTrack = null;
        let identityRank = -1;
        const considerIdentity = (mesh, layer, reach) => {
            const rank = reach + (layer.role === 'primary' ? 1 : 0);
            if (!mesh || rank <= identityRank) return;
            identityRank = rank;
            identityTrack = mesh;
        };

        const pool = this._layerResources(colors);
        for (const layer of layers) {
            if (layer.shapes) {
                // A composed layer. Only layers lying on the face take a slot
                // in the stack; one floating over the disc has its own height.
                const spatial = isSpatialDiscLayer(layer);
                considerIdentity(this._buildComposedLayer(layer, colors, y), layer, layer.reach);
                if (!spatial) y += 0.0006;
                continue;
            }
            // The offset group must sit ABOVE the spin group: an eccentric
            // layer turns about its own centre, not about the disc's. Nesting
            // them the other way carries the offset around the disc origin,
            // which is an orbit — and the SVG preview pivots at the layer
            // centre, so the two renderers would disagree.
            let parent = this._discFaceVisuals;
            if (layer.cx || layer.cz) {
                const offset = new THREE.Group();
                offset.position.x = layer.cx * radius;
                offset.position.z = layer.cz * radius;
                parent.add(offset);
                parent = offset;
            }
            if (layer.spin) {
                const spinner = new THREE.Group();
                spinner.userData.avatarDiscRotation = layer.spin;
                parent.add(spinner);
                parent = spinner;
            }

            if (layer.kind === 'disc') {
                const mesh = this._flatMesh(pool.circle(layer.outer * radius),
                    pool.material(layer.role, layer.opacity), y, parent);
                considerIdentity(mesh, layer, layer.outer);
            } else if (layer.kind === 'polygon') {
                const mesh = this._flatMesh(
                    this._polygonGeometry(layer.inner * radius, layer.outer * radius,
                        layer.sides),
                    pool.material(layer.role, layer.opacity), y, parent);
                mesh.rotation.z = layer.rotation;
                considerIdentity(mesh, layer, layer.outer);
            } else if (layer.kind === 'dots') {
                let first = null;
                for (const mark of layer.marks) {
                    const dot = this._flatMesh(pool.circle(mark.size * radius),
                        pool.material(mark.role, mark.opacity), y, parent);
                    dot.position.x = Math.cos(mark.angle) * mark.radius * radius;
                    dot.position.z = -Math.sin(mark.angle) * mark.radius * radius;
                    first = first || dot;
                }
                considerIdentity(first, layer, layer.outer ?? 0.5);
            } else if (layer.kind === 'arcs') {
                let base = null;
                for (const mark of layer.marks) {
                    // A mesh rotated about its own normal is the same arc a
                    // baked per-mark thetaStart would give, minus the geometry.
                    const arc = this._flatMesh(
                        pool.ring(mark.inner * radius, mark.outer * radius, mark.sweep),
                        pool.material(mark.role, mark.opacity), y, parent);
                    arc.rotation.z = mark.start;
                    if (mark.role === layer.role) base = base || arc;
                }
                considerIdentity(base || null, layer, layer.outer);
            }
            y += 0.0006;
        }
        return { top: y, identityTrack };
    }

    // --- Composed layers ---
    //
    // A composed layer arrives as shapes in disc-plane coordinates. Every shape
    // that shares a colour and an opacity is merged into ONE geometry, so a
    // sixty-tick gauge ring is one draw call rather than sixty meshes. That is
    // what lets a composed disc be far denser than a classic one without
    // costing a busy room more, and why its budget is counted in triangles.

    /**
     * Triangulate shapes into a flat geometry in the XY plane (the caller lays
     * it down like every other face mesh). `faded` reports whether any vertex
     * carries its own alpha, in which case the geometry has an RGBA colour
     * attribute and needs a `vertexColors` material.
     */
    static buildShapeGeometry(shapes, scale, forceAlpha = false) {
        const positions = [];
        const alphas = [];
        let faded = forceAlpha;
        const put = (u, w, alpha) => {
            positions.push(u * scale, w * scale, 0);
            alphas.push(alpha);
            if (alpha !== 1) faded = true;
        };
        const sample = (source, index) => source === undefined || source === null ? 1
            : typeof source === 'number' ? source : source[index];
        for (const shape of shapes) {
            if (shape.t === 'strip') {
                const count = shape.a.length / 2;
                const alphaA = shape.alphaA ?? shape.alpha;
                const alphaB = shape.alphaB ?? shape.alpha;
                const last = shape.closed ? count : count - 1;
                for (let i = 0; i < last; i++) {
                    const j = (i + 1) % count;
                    put(shape.a[i * 2], shape.a[i * 2 + 1], sample(alphaA, i));
                    put(shape.b[i * 2], shape.b[i * 2 + 1], sample(alphaB, i));
                    put(shape.a[j * 2], shape.a[j * 2 + 1], sample(alphaA, j));
                    put(shape.b[i * 2], shape.b[i * 2 + 1], sample(alphaB, i));
                    put(shape.b[j * 2], shape.b[j * 2 + 1], sample(alphaB, j));
                    put(shape.a[j * 2], shape.a[j * 2 + 1], sample(alphaA, j));
                }
            } else if (shape.t === 'fan') {
                const count = shape.p.length / 2;
                const centre = shape.alphaC ?? 1;
                const rim = shape.alphaP ?? 1;
                for (let i = 0; i < count; i++) {
                    const j = (i + 1) % count;
                    put(shape.c[0], shape.c[1], centre);
                    put(shape.p[i * 2], shape.p[i * 2 + 1], rim);
                    put(shape.p[j * 2], shape.p[j * 2 + 1], rim);
                }
            } else if (shape.t === 'poly') {
                for (const index of shape.tri) put(shape.p[index * 2], shape.p[index * 2 + 1], 1);
            }
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position',
            new THREE.BufferAttribute(new Float32Array(positions), 3));
        if (faded) {
            const colors = new Float32Array(alphas.length * 4);
            for (let i = 0; i < alphas.length; i++) {
                colors[i * 4] = 1;
                colors[i * 4 + 1] = 1;
                colors[i * 4 + 2] = 1;
                colors[i * 4 + 3] = alphas[i];
            }
            geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4));
        }
        return { geometry, faded };
    }

    _composedMaterial(role, color, opacity, { additive = false, faded = false, map = null } = {}) {
        const material = new THREE.MeshBasicMaterial({
            color,
            side: THREE.DoubleSide,
            transparent: true,
            depthWrite: false,
            opacity,
            ...(additive ? { blending: THREE.AdditiveBlending } : {}),
            ...(faded ? { vertexColors: true } : {}),
            ...(map ? { map } : {})
        });
        material.userData.avatarDiscRole = role;
        material.userData.avatarDiscOpacity = opacity;
        return material;
    }

    // Glyph rings are the one layer that is not geometry: the characters are
    // drawn once into a texture and laid over the disc as a single quad. The
    // texture is white, so the role colour tints it and a recolour stays a
    // material change like every other layer.
    _glyphTexture(shape) {
        if (typeof document === 'undefined') return null;
        const canvas = document.createElement('canvas');
        const size = 512;
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext?.('2d');
        if (!context?.fillText) return null;
        // Half the width of the quad, in disc radii: the ring plus room for
        // the glyphs standing on it.
        const extent = shape.radius + shape.size;
        const scale = size / (extent * 2);
        const family = shape.font === 'sans' ? 'Inter, system-ui, sans-serif'
            : shape.font === 'serif' ? 'Georgia, "Times New Roman", serif'
                : 'ui-monospace, SFMono-Regular, Menlo, monospace';
        context.clearRect?.(0, 0, size, size);
        context.fillStyle = '#ffffff';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.font = `700 ${Math.max(8, Math.round(shape.size * scale))}px ${family}`;
        const turn = shape.facing === 'in' ? Math.PI : 0;
        for (const item of shape.items) {
            context.save?.();
            context.translate?.(
                size / 2 + Math.cos(item.angle) * shape.radius * scale,
                size / 2 - Math.sin(item.angle) * shape.radius * scale);
            // Canvas y runs down, so a glyph whose top faces the rim is turned
            // by a quarter turn less its angle.
            context.rotate?.(Math.PI / 2 - item.angle + turn);
            context.fillText(item.ch, 0, 0);
            context.restore?.();
        }
        const texture = new THREE.CanvasTexture(canvas);
        texture.anisotropy = 4;
        return { texture, extent };
    }

    /**
     * Build one composed layer and return the mesh that best stands for it.
     * `y` is its slot in the face stack; a spatial layer ignores it.
     */
    _buildComposedLayer(layer, colors, y) {
        const radius = AvatarEntity.DISC_RADIUS;
        const spatial = isSpatialDiscLayer(layer);
        let parent = spatial ? this._discSpatialVisuals : this._discFaceVisuals;
        const nest = (group) => {
            parent.add(group);
            parent = group;
            return group;
        };

        if (spatial) {
            const lift = nest(new THREE.Group());
            lift.position.y = layer.lift * radius;
            if (layer.float > 0) {
                this._layerFloats.push({
                    group: lift,
                    base: lift.position.y,
                    amplitude: layer.float * radius * 0.3,
                    // Detuned per layer so a stack of floating rings drifts
                    // apart and back instead of moving as one slab.
                    rate: 0.8 + (layer.index % 4) * 0.22,
                    phase: layer.index * 1.9
                });
            }
        }
        const spinner = (rate) => {
            const group = nest(new THREE.Group());
            group.userData.avatarDiscRotation = rate;
            if (layer.manner) group.userData.avatarDiscManner = layer.manner;
        };
        // Precession sits OUTSIDE the tilt and the offset: it swings the whole
        // leaning plane about the disc axis, which is what makes a tilted ring
        // read as a gyroscope. Spin stays innermost and turns the layer within
        // its own plane — the same nesting classic layers use, for the same
        // reason: an eccentric layer turns about its own centre.
        if (layer.orbit) spinner(layer.orbit);
        if (layer.tilt) {
            nest(new THREE.Group()).quaternion.setFromAxisAngle(
                new THREE.Vector3(Math.cos(layer.heading), 0, -Math.sin(layer.heading)),
                layer.tilt);
        }
        if (layer.cx || layer.cz) {
            const offset = nest(new THREE.Group());
            offset.position.x = layer.cx * radius;
            offset.position.z = layer.cz * radius;
        }
        if (layer.spin) spinner(layer.spin);

        // A pulsing layer owns its materials: its opacity is rewritten every
        // frame, and sharing one would make a neighbour breathe with it.
        const breathe = (material) => {
            if (layer.pulse > 0) {
                this._layerPulses.push({
                    material,
                    depth: layer.pulse,
                    tempo: layer.tempo,
                    phase: layer.index * 1.3
                });
            }
            return material;
        };
        const additive = layer.blend === 'add';
        // Coplanar spatial layers still need separating, or two rings at the
        // same height shimmer against each other.
        const height = spatial ? layer.index * 0.0004 : y;

        const groups = new Map();
        const glyphs = [];
        for (const shape of layer.shapes) {
            if (shape.t === 'glyphs') {
                glyphs.push(shape);
                continue;
            }
            const key = `${shape.role}:${shape.opacity}`;
            let group = groups.get(key);
            if (!group) {
                group = { role: shape.role, opacity: shape.opacity, shapes: [] };
                groups.set(key, group);
            }
            group.shapes.push(shape);
        }

        let representative = null;
        let fallback = null;
        for (const group of groups.values()) {
            const color = colors[group.role] || colors.primary;
            if (layer.glow > 0) {
                const spread = DISC_GLOW_SPREAD * (0.45 + layer.glow);
                const feathers = group.shapes.flatMap((shape) => discShapeAura(shape, spread));
                if (feathers.length) {
                    const aura = this._composedMaterial(group.role, color,
                        group.opacity * (0.22 + 0.5 * layer.glow),
                        { additive: true, faded: true });
                    aura.userData.avatarDiscAura = true;
                    this._flatMesh(
                        AvatarEntity.buildShapeGeometry(feathers, radius, true).geometry,
                        breathe(aura), height - 0.0002, parent);
                }
            }
            const { geometry, faded } = AvatarEntity.buildShapeGeometry(group.shapes, radius);
            const mesh = this._flatMesh(geometry,
                breathe(this._composedMaterial(group.role, color, group.opacity,
                    { additive, faded })),
                height, parent);
            if (group.role === layer.role) representative = representative || mesh;
            fallback = fallback || mesh;
        }

        for (const shape of glyphs) {
            const drawn = this._glyphTexture(shape);
            if (!drawn) continue;
            const side = drawn.extent * 2 * radius;
            const mesh = this._flatMesh(new THREE.PlaneGeometry(side, side),
                breathe(this._composedMaterial(shape.role,
                    colors[shape.role] || colors.primary, shape.opacity,
                    { additive, map: drawn.texture })),
                height, parent);
            representative = representative || mesh;
        }
        return representative || fallback;
    }

    // --- Shell ---

    // The classic body, unchanged: an open cylinder, a rim, and a dark face.
    _buildClassicShell(bodyColor) {
        // Tron-like physical shell beneath the luminous face. The cylinder is
        // deliberately open-ended: closed caps become a solid-color avatar
        // whenever the camera crosses beneath the disc.
        this.discBody = new THREE.Mesh(
            new THREE.CylinderGeometry(0.2, 0.2, 0.018, 48, 1, true),
            this._bodyMaterial(bodyColor)
        );
        this.discBody.position.y = -0.008;
        this.discBody.renderOrder = 0;
        this.discBody.castShadow = true;
        this._tagRaycastObject(this.discBody);
        this._discVisuals.add(this.discBody);
        this.discRim = this._flatMesh(
            this._ringGeometry(0.181, 0.2, Math.PI * 2),
            this._bodyMaterial(bodyColor), 0.001, this._discFaceVisuals);
        this.disc = this._discMesh(new THREE.CircleGeometry(0.181, 48),
            this._discMaterial('glass', 0x090b18, 0.9), 0.002);
        // The open-ended shell has no top cap, so its solid face completes the
        // physical silhouette for overhead lights. Decorative tracks, status
        // rings, labels, and video surfaces intentionally remain non-casters.
        this.disc.castShadow = true;
        return SHELL_HEIGHT;
    }

    // A composed body: the same three parts, but its outline, thickness, rim,
    // centre opening, face, and finish are all the design's. Returns the body
    // height, which decides where the mirrored underside sits.
    _buildComposedShell(bodyColor, colors, shell) {
        const radius = AvatarEntity.DISC_RADIUS;
        const height = SHELL_HEIGHT * shell.thickness;
        const polygonal = shell.sides >= 3;
        const segments = polygonal ? shell.sides : 48;
        const turn = polygonal ? THREE.MathUtils.degToRad(shell.rotation) : 0;
        const inner = radius * (1 - shell.rim);
        const hole = radius * shell.hole;
        // The lip that finishes the edge of a centre opening.
        const lip = hole > 0
            ? Math.min(inner - radius * 0.03, hole + radius * shell.rim * 0.6) : 0;
        const body = () => this._bodyMaterial(bodyColor, shell.finish, polygonal);

        const wall = (reach) => {
            const mesh = new THREE.Mesh(
                new THREE.CylinderGeometry(reach, reach, height, segments, 1, true), body());
            // The top edge stays where the classic body's is, so the face and
            // every layer on it keep their heights whatever the thickness.
            mesh.position.y = 0.001 - height / 2;
            // A cylinder's first vertex points down +z and a flat ring's down
            // +x; the quarter turn makes a polygonal wall meet its own rim.
            mesh.rotation.y = turn + Math.PI / 2;
            mesh.renderOrder = 0;
            mesh.castShadow = true;
            this._tagRaycastObject(mesh);
            this._discVisuals.add(mesh);
            return mesh;
        };
        const band = (from, to, material, y) => {
            const mesh = this._flatMesh(
                new THREE.RingGeometry(from, to, segments, 1), material, y, this._discFaceVisuals);
            mesh.rotation.z = turn;
            return mesh;
        };

        this.discBody = wall(radius);
        if (hole > 0) wall(hole);
        this.discRim = band(inner, radius, body(), 0.001);
        if (hole > 0) band(hole, lip, body(), 0.001);

        this.disc = null;
        if (shell.faceOpacity > 0) {
            const glass = this._discMaterial(
                'glass', new THREE.Color(shell.face), shell.faceOpacity);
            // A mostly clear face must not hide what is behind it.
            glass.depthWrite = shell.faceOpacity >= 0.5;
            if (hole > 0) {
                this.disc = band(lip, inner, glass, 0.002);
            } else {
                this.disc = this._flatMesh(new THREE.CircleGeometry(inner, segments),
                    glass, 0.002, this._discFaceVisuals);
                this.disc.rotation.z = turn;
            }
            this.disc.castShadow = shell.faceOpacity >= 0.5;
        }
        if (shell.edge) {
            band(radius * 0.962, radius,
                this._composedMaterial(shell.edge, colors[shell.edge] || colors.primary,
                    0.95, { additive: true }),
                0.0032);
        }
        return height;
    }

    // The facing marker. The classic one is a dot four fifths of the way to
    // the forward edge; a composed disc may reshape, resize, move, or float it.
    _buildMarker(design, patternTop) {
        const appearance = this._discAppearance;
        const material = this._discMaterial(
            'direction', new THREE.Color(appearance.marker), 1);
        if (!design) {
            this.notch = this._discMesh(new THREE.CircleGeometry(0.021, 16),
                material, patternTop + 0.0015);
            this.notch.position.z = -0.16;
            return;
        }
        const marker = resolveDiscMarker(design);
        const radius = AvatarEntity.DISC_RADIUS;
        const unit = 0.021 * marker.size;
        const outline = (points, triangles) => AvatarEntity.buildShapeGeometry(
            [{ t: 'poly', p: points, tri: triangles }], unit).geometry;
        // Mesh-local +y is the disc's forward edge, so every shape points up.
        const geometry = marker.shape === 'arrow'
            ? outline([0, 1.6, 1.1, -0.95, 0, -0.35, -1.1, -0.95], [0, 1, 2, 0, 2, 3])
            : marker.shape === 'bar'
                ? outline([-1.7, 0.42, 1.7, 0.42, 1.7, -0.42, -1.7, -0.42], [0, 1, 2, 0, 2, 3])
                : marker.shape === 'diamond'
                    ? outline([0, 1.5, 0.95, 0, 0, -1.5, -0.95, 0], [0, 1, 2, 0, 2, 3])
                    : marker.shape === 'ring'
                        ? new THREE.RingGeometry(unit * 0.72, unit * 1.25, 24)
                        : new THREE.CircleGeometry(unit, 16);
        // A floating marker is one object in the room, like any lifted layer.
        const parent = marker.lift > 0 ? this._discSpatialVisuals : this._discFaceVisuals;
        this.notch = this._flatMesh(geometry, material,
            patternTop + 0.0015 + marker.lift * radius, parent);
        this.notch.position.z = -marker.radius * radius;
    }

    _roleColors(primaryColor) {
        const resolved = resolveAvatarDiscColors(this._discAppearance, this._color);
        const colors = {};
        for (const role of DISC_COLOR_ROLES) colors[role] = new THREE.Color(resolved[role]);
        // The identity colour arrives already resolved by the caller, who may
        // be mid-recolour; it wins over what the stored colour would give.
        colors.primary = primaryColor;
        return colors;
    }

    _buildDiscVisuals(primaryColor) {
        const carriedAngles = this._captureLayerAngles();
        this._disposeDiscVisuals();
        this._discVisuals = new THREE.Group();
        this._discVisuals.name = 'avatar-disc-visuals';
        this._discVisuals.visible = !this._avatarLease;
        this.discGroup.add(this._discVisuals);

        // The patterned face is cloned onto the underside after construction.
        // Keeping it separate from the physical side wall makes the complete
        // signature readable from either side of the horizontal avatar.
        this._discFaceVisuals = new THREE.Group();
        this._discFaceVisuals.name = 'avatar-disc-face-front';
        this._discVisuals.add(this._discFaceVisuals);

        // Layers a composed disc floats or tilts out of the face. They are
        // objects in the room, so they are NOT part of the mirrored face.
        this._discSpatialVisuals = new THREE.Group();
        this._discSpatialVisuals.name = 'avatar-disc-spatial';
        this._discVisuals.add(this._discSpatialVisuals);

        const appearance = this._discAppearance;
        const design = isComposedAvatarDisc(appearance) ? appearance.design : null;
        const bodyColor = new THREE.Color(appearance.body);
        const colors = this._roleColors(primaryColor);

        const shellHeight = design
            ? this._buildComposedShell(bodyColor, colors, resolveDiscShell(design))
            : this._buildClassicShell(bodyColor);

        const layers = buildAvatarDiscLayers(appearance, { seed: this._discSeed });
        const { top: patternTop, identityTrack } = this._buildPatternLayers(layers, colors);
        // A composed disc may have no layers at all; the rim then stands in
        // for the identity band so nothing that reads it has to check.
        this.ring = identityTrack || this.discRim;

        // Facing marker stays fixed while the data tracks rotate beneath it,
        // and always clears the tallest pattern layer.
        this._buildMarker(design, patternTop);

        // Mirror the fully composed signature below the open shell. The
        // vertical offset places every cloned layer just outside the lower
        // edge of the body while preserving its layer spacing.
        this._discBackFace = this._discFaceVisuals.clone(true);
        this._discBackFace.name = 'avatar-disc-face-back';
        this._discBackFace.position.y = -(shellHeight - 0.002);
        this._discBackFace.rotation.x = Math.PI;
        // The underside is viewed through the opposite face orientation. A
        // half-turn around the disc axis keeps its marker on the same physical
        // forward edge instead of making it read as a backwards-facing dot.
        this._discBackFace.rotation.y = Math.PI;
        this._discVisuals.add(this._discBackFace);

        this._buildDiscEffects(colors, patternTop, shellHeight);
        this._collectLuminousMaterials();
        this._refreshDiscMaterials(primaryColor);
        this._restoreLayerAngles(carriedAngles);
    }

    // --- Ambient effects ---

    // Effects sit outside the mirrored face group: they are volumes around the
    // whole disc rather than part of the signature, so cloning them below the
    // shell would double-expose every one of them.
    _effectMaterial(role, color, opacity, { faded = false } = {}) {
        const material = new THREE.MeshBasicMaterial({
            color,
            side: THREE.DoubleSide,
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            opacity,
            ...(faded ? { vertexColors: true } : {})
        });
        material.userData.avatarDiscRole = role;
        material.userData.avatarDiscOpacity = opacity;
        material.userData.avatarDiscEffect = true;
        return material;
    }

    /**
     * Build every effect the disc runs. A classic disc has at most one; a
     * composed disc stacks up to three, each optionally in a colour of its
     * own. Each entry becomes a small runtime: geometry it owns, an `update`
     * for anything that moves, and a `modulate` for the two effects that work
     * by dimming the luminous tracks instead of adding anything.
     */
    _buildDiscEffects(colors, patternTop, shellHeight = SHELL_HEIGHT) {
        const entries = resolveAvatarDiscEffects(this._discAppearance);
        this._effects = [];
        this._effectKind = entries[0]?.id || 'none';
        this._effectIntensity = (entries[0]?.glow || 0) / 100;
        if (!entries.length) return;

        const group = new THREE.Group();
        group.name = 'avatar-disc-effects';
        this._discEffects = group;
        this._discVisuals.add(group);
        const radius = AvatarEntity.DISC_RADIUS;
        // Mid-height of the body and the plane just under it; -0.008 and
        // -0.019 on the classic shell.
        const middle = 0.001 - shellHeight / 2;
        const underside = -(shellHeight + 0.001);

        for (const entry of entries) {
            const intensity = entry.glow / 100;
            // A composed effect may name its colour. Without one it keeps the
            // two-tone scheme the classic effect always had.
            const lit = (fallback, opacity, options) => {
                const role = entry.role || fallback;
                return this._effectMaterial(role, colors[role] || colors.primary, opacity, options);
            };
            const place = (mesh, y, parent = group) => {
                mesh.position.y = y;
                mesh.renderOrder = 4;
                parent.add(mesh);
                return mesh;
            };
            const flat = (geometry, material, y, parent) => {
                const mesh = new THREE.Mesh(geometry, material);
                mesh.rotation.x = -Math.PI / 2;
                return place(mesh, y, parent);
            };
            const turning = (rate) => {
                const spinner = new THREE.Group();
                group.add(spinner);
                return { spinner, update: (deltaTime) => { spinner.rotation.y += deltaTime * rate; } };
            };
            const runtime = { id: entry.id, intensity };

            if (entry.id === 'bloom') {
                // A wide additive skirt at the shell's mid-height so the halo
                // reads from above and below without a second copy.
                flat(new THREE.RingGeometry(radius * 0.96, radius * 1.7, 48),
                    lit('accent', 0.05 + 0.2 * intensity), middle);
                flat(new THREE.RingGeometry(radius * 0.98, radius * 1.22, 48),
                    lit('primary', 0.08 + 0.3 * intensity), middle);
            } else if (entry.id === 'scan') {
                const { spinner, update } = turning(2.1);
                for (const y of [patternTop + 0.003, underside - patternTop]) {
                    flat(new THREE.RingGeometry(radius * 0.06, radius * 0.99, 12, 1, 0, 0.55),
                        lit('accent', 0.1 + 0.35 * intensity), y, spinner);
                }
                runtime.update = update;
            } else if (entry.id === 'echo') {
                const echoes = [];
                for (let i = 0; i < 3; i++) {
                    const echo = flat(new THREE.RingGeometry(radius * 0.94, radius, 40),
                        lit('primary', 0.12 + 0.4 * intensity), middle);
                    echo.userData.avatarDiscEchoPhase = i / 3;
                    echoes.push(echo);
                }
                runtime.update = (deltaTime, time) => {
                    for (const echo of echoes) {
                        const phase = (time * 0.45 + echo.userData.avatarDiscEchoPhase) % 1;
                        const scale = 1 + phase * 1.6;
                        echo.scale.set(scale, scale, 1);
                        // Fade from the RESOLVED opacity, which already
                        // carries the identity colour's alpha and any
                        // away-state dimming. Reading the authored value
                        // instead makes echo rings the one part of a
                        // translucent or away avatar that stays fully bright.
                        echo.material.opacity = echo.material.userData.avatarDiscResolvedOpacity
                            * Math.max(0, 1 - phase);
                    }
                };
            } else if (entry.id === 'column') {
                // Open-ended so the beam never shows a lid from above.
                place(new THREE.Mesh(
                    new THREE.CylinderGeometry(radius * 0.34, radius * 0.62, 0.95, 20, 1, true),
                    lit('primary', 0.04 + 0.14 * intensity)), 0.47);
                place(new THREE.Mesh(
                    new THREE.CylinderGeometry(radius * 0.1, radius * 0.16, 0.95, 12, 1, true),
                    lit('accent', 0.06 + 0.22 * intensity)), 0.47);
            } else if (entry.id === 'satellites') {
                const { spinner, update } = turning(0.9);
                const geometry = new THREE.SphereGeometry(radius * 0.055, 8, 6);
                const material = lit('accent', 0.3 + 0.6 * intensity);
                for (let i = 0; i < 3; i++) {
                    const angle = i * (Math.PI * 2 / 3);
                    const mote = place(new THREE.Mesh(geometry, material), (i - 1) * 0.05, spinner);
                    mote.position.x = Math.cos(angle) * radius * 1.45;
                    mote.position.z = -Math.sin(angle) * radius * 1.45;
                }
                runtime.update = update;
            } else if (entry.id === 'pulse') {
                // `pulse` and `flicker` add no geometry — they modulate the
                // luminous materials that are already there, which keeps the
                // cheapest-looking effects actually cheap.
                const amplitude = 0.45 * intensity;
                runtime.modulate = (time) =>
                    1 - amplitude + amplitude * (0.5 + 0.5 * Math.sin(time * 2.4));
            } else if (entry.id === 'flicker') {
                // Deterministic noise: three detuned sines beat against each
                // other so the instability never settles into a visible loop.
                runtime.modulate = (time) => {
                    const noise = Math.sin(time * 27.3) * 0.5 + Math.sin(time * 11.7) * 0.3
                        + Math.sin(time * 43.1) * 0.2;
                    const dropout = Math.sin(time * 3.1) > 0.985 ? 0.35 : 1;
                    return Math.max(0.15, (1 - 0.35 * intensity * (0.5 + noise * 0.5)) * dropout);
                };
            } else if (entry.id === 'motes') {
                // Sparks lifting off the face. They share one material and
                // fade by shrinking, so fourteen of them cost one of anything.
                const geometry = new THREE.SphereGeometry(radius * 0.03, 6, 4);
                const material = lit('accent', 0.35 + 0.6 * intensity);
                const motes = [];
                for (let i = 0; i < 14; i++) {
                    const mote = place(new THREE.Mesh(geometry, material), patternTop);
                    // Golden-angle placement spreads them without a pattern
                    // the eye can pick out.
                    motes.push({
                        mesh: mote,
                        angle: i * 2.39996,
                        reach: radius * (0.22 + 0.72 * ((i * 0.618) % 1)),
                        phase: (i * 0.381) % 1,
                        speed: 0.2 + 0.18 * ((i * 0.27) % 1)
                    });
                }
                runtime.update = (deltaTime, time) => {
                    for (const mote of motes) {
                        const rise = (time * mote.speed + mote.phase) % 1;
                        const swirl = mote.angle + rise * 1.4;
                        const reach = mote.reach * (1 - rise * 0.35);
                        mote.mesh.position.set(Math.cos(swirl) * reach,
                            patternTop + rise * 0.42, -Math.sin(swirl) * reach);
                        mote.mesh.scale.setScalar(Math.max(0.001, Math.sin(Math.PI * rise)));
                    }
                };
            } else if (entry.id === 'underglow') {
                // A pool of light on the plane the avatar stands on, brightest
                // under the disc and gone by twice its radius.
                const rim = [];
                for (let i = 0; i < 40; i++) {
                    const angle = i * (Math.PI * 2 / 40);
                    rim.push(Math.cos(angle) * 1.95, Math.sin(angle) * 1.95);
                }
                const pool = flat(
                    AvatarEntity.buildShapeGeometry(
                        [{ t: 'fan', c: [0, 0], p: rim, alphaC: 1, alphaP: 0 }], radius, true
                    ).geometry,
                    lit('primary', 0.14 + 0.5 * intensity, { faded: true }),
                    0.012 - AVATAR_DISC_CENTER_HEIGHT);
                runtime.update = (deltaTime, time) => {
                    const breath = 1 + 0.06 * Math.sin(time * 1.3);
                    pool.scale.set(breath, breath, 1);
                };
            } else if (entry.id === 'crown') {
                // Blades of light standing on the rim, each fading upward.
                const { spinner, update } = turning(0.35);
                const positions = [];
                const colorsRGBA = [];
                const blades = 14;
                const half = radius * 0.05;
                for (let i = 0; i < blades; i++) {
                    const angle = i * (Math.PI * 2 / blades);
                    const height = 0.09 + 0.13 * ((i * 0.618) % 1);
                    const cx = Math.cos(angle) * radius * 0.97;
                    const cz = -Math.sin(angle) * radius * 0.97;
                    // Tangent to the rim, so each blade faces outward.
                    const tx = Math.sin(angle) * half;
                    const tz = Math.cos(angle) * half;
                    const corners = [
                        [cx - tx, 0, cz - tz, 0.9], [cx + tx, 0, cz + tz, 0.9],
                        [cx + tx, height, cz + tz, 0], [cx - tx, height, cz - tz, 0]
                    ];
                    for (const index of [0, 1, 2, 0, 2, 3]) {
                        const [x, y, z, alpha] = corners[index];
                        positions.push(x, y, z);
                        colorsRGBA.push(1, 1, 1, alpha);
                    }
                }
                const geometry = new THREE.BufferGeometry();
                geometry.setAttribute('position',
                    new THREE.BufferAttribute(new Float32Array(positions), 3));
                geometry.setAttribute('color',
                    new THREE.BufferAttribute(new Float32Array(colorsRGBA), 4));
                place(new THREE.Mesh(geometry,
                    lit('accent', 0.2 + 0.55 * intensity, { faded: true })), 0.002, spinner);
                runtime.update = (deltaTime, time) => {
                    update(deltaTime);
                    spinner.scale.y = 1 + 0.14 * Math.sin(time * 2.1);
                };
            }
            this._effects.push(runtime);
        }
    }

    // Cached because pulse/flicker rewrite these every frame and a full
    // traverse at 60 Hz per avatar is not worth an opacity multiply.
    _collectLuminousMaterials() {
        const materials = new Set();
        this._discVisuals?.traverse?.((object) => {
            const material = object.material;
            const role = material?.userData?.avatarDiscRole;
            if (!role || material.userData.avatarDiscEffect) return;
            if (LUMINOUS_ROLES.has(role)) materials.add(material);
        });
        this._luminousMaterials = [...materials];
    }

    _updateDiscEffects(deltaTime) {
        if (!this._effects?.length) return;
        this._effectTime += deltaTime;
        // Two modulating effects stack by multiplying: a pulsing hologram
        // that also flickers dims to the product of both.
        let scale = 1;
        for (const effect of this._effects) {
            effect.update?.(deltaTime, this._effectTime);
            if (effect.modulate) scale *= effect.modulate(this._effectTime);
        }
        this._setEffectOpacityScale(scale);
    }

    _setEffectOpacityScale(scale) {
        if (Math.abs(scale - this._effectOpacityScale) < 0.002) return;
        this._effectOpacityScale = scale;
        for (const material of this._luminousMaterials) {
            material.opacity = material.userData.avatarDiscResolvedOpacity * scale;
        }
    }

    // Per-layer motion a composed disc adds on top of spin: lifted layers that
    // bob, and layers that breathe. Both run on their own clock, like effects,
    // so a frozen pattern can still carry a slow pulse.
    _updateLayerAnimation(deltaTime) {
        if (!this._layerFloats?.length && !this._layerPulses?.length) return;
        this._layerClock = (this._layerClock || 0) + deltaTime;
        const time = this._layerClock;
        for (const float of this._layerFloats) {
            float.group.position.y = float.base
                + Math.sin(time * float.rate + float.phase) * float.amplitude;
        }
        for (const pulse of this._layerPulses) {
            const wave = 0.5 - 0.5 * Math.sin(time * pulse.tempo * 2.4 + pulse.phase);
            // Written from the resolved opacity and the effect scale, so a
            // breathing layer still dims with pulse/flicker and when away.
            pulse.material.opacity = pulse.material.userData.avatarDiscResolvedOpacity
                * this._effectOpacityScale * (1 - pulse.depth * wave);
        }
    }

    _refreshDiscMaterials(primaryColor) {
        const bodyColor = new THREE.Color(this._discAppearance.body);
        const colors = this._roleColors(primaryColor);
        this._discVisuals?.traverse?.((object) => {
            const material = object.material;
            const role = material?.userData?.avatarDiscRole;
            if (!role) return;
            if (colors[role]) material.color.copy(colors[role]);
            if (role === 'direction') material.color.set(this._discAppearance.marker);
            if (role === 'body') {
                material.color.copy(bodyColor);
                material.emissive?.copy(bodyColor).multiplyScalar(0.14);
            }
            const isEffect = material.userData.avatarDiscEffect === true;
            const awayFactor = this._away
                ? isEffect ? 0.45
                    : role === 'glass' ? 0.62 : role === 'body' ? 0.72
                        : role === 'direction' ? 1 : 4 / 9
                : 1;
            // The marker has its own transparency; the luminous tracks take
            // theirs from the identity colour.
            const colorAlpha = role === 'direction'
                ? this._colorAlpha * (this._discAppearance.markerAlpha / 100)
                : LUMINOUS_ROLES.has(role) ? this._colorAlpha : 1;
            const resolved = material.userData.avatarDiscOpacity * awayFactor * colorAlpha;
            // Per-frame effects multiply this cached base rather than
            // re-deriving it, so the two writers cannot drift apart.
            material.userData.avatarDiscResolvedOpacity = resolved;
            material.opacity = isEffect ? resolved : resolved * this._effectOpacityScale;
        });
    }

    _disposeDiscVisuals() {
        if (!this._discVisuals) return;
        const geometries = new Set();
        const materials = new Set();
        const textures = new Set();
        this._discVisuals.traverse((object) => {
            if (object.geometry) geometries.add(object.geometry);
            const list = Array.isArray(object.material) ? object.material : [object.material];
            for (const material of list) {
                if (!material) continue;
                materials.add(material);
                // Glyph rings draw into a texture of their own.
                if (material.map) textures.add(material.map);
            }
        });
        for (const geometry of geometries) geometry.dispose?.();
        for (const material of materials) material.dispose?.();
        for (const texture of textures) texture.dispose?.();
        this.discGroup?.remove?.(this._discVisuals);
        this._discVisuals = null;
        this._discFaceVisuals = null;
        this._discSpatialVisuals = null;
        this._discBackFace = null;
        this._discEffects = null;
        this._effects = [];
        this._effectKind = 'none';
        this._effectOpacityScale = 1;
        this._luminousMaterials = [];
        this._layerFloats = [];
        this._layerPulses = [];
    }

    createGazeRay(color) {
        const geometry = new THREE.BufferGeometry();
        const positions = new Float32Array([0, 0, 0, 0, 0, -2]);
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

        const material = new THREE.LineBasicMaterial({
            color: color,
            transparent: true,
            opacity: 0.6 * this._colorAlpha
        });

        const line = new THREE.Line(geometry, material);
        line.position.set(0, 0, -0.15); // Start from notch

        return line;
    }

    createSpeakingRings(color) {
        const group = new THREE.Group();

        // Create 3 expanding rings for speaking animation
        for (let i = 0; i < 3; i++) {
            const geometry = new THREE.RingGeometry(0.2, 0.22, 32);
            const material = new THREE.MeshBasicMaterial({
                color: color,
                side: THREE.DoubleSide,
                transparent: true,
                opacity: 0
            });
            const ring = new THREE.Mesh(geometry, material);
            ring.rotation.x = -Math.PI / 2;
            ring.userData.phase = i * (Math.PI * 2 / 3); // Offset phases
            ring.userData.opacityFactor = 0;
            group.add(ring);
        }

        return group;
    }

    createQualityIndicator() {
        const group = new THREE.Group();
        const widths = [0.04, 0.04, 0.04];
        const heights = [0.08, 0.12, 0.16];
        const offsets = [-0.05, 0, 0.05];

        this.qualityBars = [];
        for (let i = 0; i < 3; i++) {
            const geometry = new THREE.BoxGeometry(widths[i], heights[i], 0.01);
            const material = new THREE.MeshBasicMaterial({ color: 0x22c55e, transparent: true, opacity: 0.9 });
            const bar = new THREE.Mesh(geometry, material);
            bar.position.set(offsets[i], heights[i] / 2, 0);
            group.add(bar);
            this.qualityBars.push(bar);
        }

        return group;
    }

    setQualityLevel(level, metrics = {}) {
        if (!this.qualityIndicator || !this.qualityBars) return;
        const colors = {
            good: 0x22c55e,
            warning: 0xf59e0b,
            poor: 0xef4444
        };
        const targetColor = colors[level] || colors.good;
        const heights = level === 'good' ? [0.08, 0.12, 0.16] : level === 'warning' ? [0.08, 0.12, 0.12] : [0.08, 0.08, 0.08];

        this.qualityBars.forEach((bar, i) => {
            bar.scale.y = heights[i] / bar.geometry.parameters.height;
            bar.material.color = new THREE.Color(targetColor);
        });
        this.qualityIndicator.visible = true;
        this.qualityIndicator.userData.metrics = metrics;
    }

    setNameLabel(value) {
        const label = normalizeAvatarNameLabel(value);
        this.data.avatarNameLabel = label;
        if (!this.nameLabel) return;
        this.nameLabel.visible = label.placement !== 'hidden';
        // Clear the disc surface and the label's half-height, then add the gap.
        const offset = 0.04 + 0.0625 + label.distance;
        this.nameLabel.position.y = (this._avatarLease ? (label.placement === 'below' ? 0 : getAvatarModelHeight(this.data.avatarModel)) : AVATAR_DISC_CENTER_HEIGHT)
            + (label.placement === 'below' ? -offset : offset)
            - (this._avatarLease && label.placement !== 'below' ? getAvatarModelHeight(this.data.avatarModel) * 0.2 : !this._avatarLease ? AVATAR_DISC_CROUCH_DROP : 0) * (this._crouchAmount || 0);
    }

    _clearAvatarBones() {
        this._boneSourceDisposer?.(); this._boneSourceDisposer = null;
        disposeComponentGizmo(this._boneHelper); this._boneHelper = null;
    }

    setBoneDisplay(value) {
        this.data.avatarBoneDisplay = ['show', 'authored'].includes(value) ? value : 'hide';
        if (this.data.avatarBoneDisplay !== 'show' || !this._avatarLease?.model) {
            disposeComponentGizmo(this._boneHelper); this._boneHelper = null;
            return;
        }
        if (!this._boneHelper) {
            const helper = new THREE.SkeletonHelper(this._avatarLease.model);
            helper.bones.length = Math.min(512, helper.bones.length);
            helper.geometry.setDrawRange(0, helper.bones.filter(b => b.parent?.isBone).length * 2);
            helper.material.depthTest = false; helper.material.depthWrite = false; helper.material.toneMapped = false;
            helper.frustumCulled = false;
            this._boneHelper = tagComponentGizmo(helper, `avatar-bones:${this.id}`);
        }
        const scene = this.grid.modules.get('core.scene')?.scene;
        if (scene && this._boneHelper.parent !== scene) scene.add(this._boneHelper);
        this._boneHelper.visible = this.mesh?.visible !== false;
    }

    setLocalAvatarOpacity(value) {
        if (this.data.localUser !== true || !Number.isFinite(value)) return;
        this._localAvatarOpacity = THREE.MathUtils.clamp(value, 0, 1);
        this.mesh.visible = this._localAvatarOpacity > 0;
        this._avatarLease?.setOpacity?.(this._localAvatarOpacity);
    }

    pauseAvatarModel(paused) {
        this._avatarPaused = paused;
        this._avatarModelKey = null;
        this._avatarGeneration = (this._avatarGeneration || 0) + 1;
        this._clearAvatarBones();
        this._avatarLease?.release(); this._avatarLease = null;
        this._avatarLoading = false;
        this._avatarRetryTime = 0;
        if (!paused) this.setAvatarModel(this.data.avatarModel);
    }

    retryAvatarDownload(hash = null) {
        const model = this.data.avatarModel;
        if (!hash || model?.hash === hash || model?.fallback?.hash === hash) this._avatarRetryTime = 10;
    }

    setAvatarModel(value, { retry = false } = {}) {
        const selection = normalizeAvatarModel(value);
        const discsRequired = spaceRequiresIdentityDiscs(this.grid, this.data.localUser ? undefined : this.data.publicKey || null);
        this._identityDiscPolicyRequired = discsRequired;
        const key = JSON.stringify([selection, discsRequired]);
        if (retry && this._avatarLoading && key === this._avatarModelKey) return;
        if (!retry && key === this._avatarModelKey) return;
        const retainedLease = retry && key === this._avatarModelKey ? this._avatarLease : null;
        this._avatarModelKey = key;
        this.data.avatarModel = selection;
        this._avatarRetryTime = 0;
        const generation = this._avatarGeneration = (this._avatarGeneration || 0) + 1;
        if (!retainedLease) {
            this._clearAvatarBones();
            this._avatarLease?.release(); this._avatarLease = null;
            this._avatarLoading = false;
            this.discGroup.visible = true;
            if (this._discVisuals) this._discVisuals.visible = true;
            this.setNameLabel(this.data.avatarNameLabel);
        }
        if (discsRequired || selection.kind !== 'vrm' || this._avatarDestroyed || this._avatarPaused) return;
        this._avatarLoading = true;
        const options = { own: this.data.localUser === true, publicKey: this.data.publicKey };
        // Keep the alternate mounted while probing only the missing primary.
        const load = retainedLease
            ? acquireAvatarModel(this.grid, selection, null, options)
            : acquireAvatarModelWithFallback(this.grid, selection, options);
        load.then(lease => {
            if (this._avatarDestroyed || generation !== this._avatarGeneration) { lease.release(); return; }
            this._clearAvatarBones();
            retainedLease?.release();
            this._avatarLease = lease;
            lease.setOpacity(this._localAvatarOpacity ?? 1);
            this.mesh.add(lease.group);
            this._boneSourceDisposer = registerModelAttachmentSource(this, lease, lease.model);
            this.setBoneDisplay(this.data.avatarBoneDisplay || 'hide');
            lease.group.traverse(object => {
                if (this._raycastEnabled) object.userData.entityId = this.id;
                else delete object.userData.entityId;
            });
            // The shared group also owns speaking rings and the gaze ray.
            // Only the procedural disc is replaced by the VRM.
            if (this._discVisuals) this._discVisuals.visible = false;
            this.setNameLabel(this.data.avatarNameLabel);
            this._avatarError = null;
        }).catch(error => {
            if (generation === this._avatarGeneration) {
                this._avatarError = error.message;
                if (retainedLease) retainedLease.retryPrimary = error.code === 'AVATAR_BYTES_UNAVAILABLE';
            }
        }).finally(() => {
            if (generation === this._avatarGeneration) this._avatarLoading = false;
        });
    }

    setPresence(presence, { immediate = false } = {}) {
        // Presence broadcasts carry name/color on every tick; apply live
        // profile edits (both no-ops when unchanged).
        if (Object.hasOwn(presence, 'avatarModel')) this.setAvatarModel(presence.avatarModel);
        if (Object.hasOwn(presence, 'motion')) this._avatarMotion = normalizeAvatarMotion(presence.motion);
        if (presence.name) this.setName(presence.name);
        if (presence.color) this.setColor(presence.color);
        if (presence.avatarDisc) this.setAvatarDisc(presence.avatarDisc);
        if (presence.avatarNameLabel) this.setNameLabel(presence.avatarNameLabel);
        if (presence.position) {
            // Store previous target to calculate velocity
            this.previousTargetPosition.copy(this.targetPosition);

            const now = performance.now();
            const timeDelta = (now - this.lastUpdateTime) / 1000; // Convert to seconds
            this.lastUpdateTime = now;

            // Set new target
            this.targetPosition.set(
                presence.position.x,
                presence.position.y,
                presence.position.z
            );

            // Calculate velocity for prediction (optional: can be used for extrapolation)
            if (timeDelta > 0 && timeDelta < 1) { // Sanity check
                this.velocity.subVectors(this.targetPosition, this.previousTargetPosition);
                this.velocity.divideScalar(timeDelta);
            }
            if (immediate) {
                this.position.copy(this.targetPosition);
                this.previousTargetPosition.copy(this.targetPosition);
                this.velocity.set(0, 0, 0);
                this.mesh?.position.copy(this.position);
            }
        }
        if (presence.rotation !== undefined) {
            this.targetRotation = presence.rotation.y || 0;
            if (immediate && this.discGroup) {
                this.rotation.set(0, this.targetRotation, 0);
                this.mesh.rotation.y = this.targetRotation;
                this.discGroup.rotation.y = 0;
            }
        }
        if (presence.speaking !== undefined) {
            this.speaking = presence.speaking;
            this.speakingRings.visible = presence.speaking;
        }
        if (presence.audioLevel !== undefined) {
            this.audioLevel = presence.audioLevel;
        }
        if (presence.gaze?.target || presence.gaze?.entityId) {
            this.gazeRay.visible = true;
            // Could update ray direction based on gaze target
        } else {
            this.gazeRay.visible = false;
        }
        if (presence.status === 'away') {
            this.setAwayState(true);
        } else {
            this.setAwayState(false);
        }
    }

    setAwayState(away) {
        this._away = away === true;
        this._refreshDiscMaterials(new THREE.Color(
            splitSerializedColor(this._color, '#6366f1').rgb));
        this.nameLabel.material.opacity = away ? 0.5 : 1;
    }

    enableVideo(stream) {
        if (this.videoPanel) return;

        // Create video element
        const video = document.createElement('video');
        video.srcObject = stream;
        video.play();

        const texture = new THREE.VideoTexture(video);
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;

        // Create circular video panel
        const geometry = new THREE.CircleGeometry(0.12, 32);
        const material = new THREE.MeshBasicMaterial({ map: texture });
        this.videoPanel = new THREE.Mesh(geometry, material);

        // Position above disc
        this.videoPanel.position.y = 0.55;

        // Add border ring (kept so setColor can retint it)
        const borderGeometry = new THREE.RingGeometry(0.12, 0.14, 32);
        const borderColor = splitSerializedColor(this.data.color, '#6366f1');
        const borderMaterial = new THREE.MeshBasicMaterial({
            color: new THREE.Color(borderColor.rgb),
            transparent: true,
            opacity: borderColor.alpha
        });
        const border = new THREE.Mesh(borderGeometry, borderMaterial);
        this.videoBorder = border;
        this.videoPanel.add(border);

        this.mesh.add(this.videoPanel);
    }

    disableVideo() {
        if (this.videoPanel) {
            this.mesh.remove(this.videoPanel);
            this.videoPanel.geometry.dispose();
            this.videoPanel.material.map?.dispose();
            this.videoPanel.material.dispose();
            this.videoPanel = null;
            this.videoBorder = null;
        }
    }

    onUpdate(deltaTime) {
        if ((!this._avatarLease || this._avatarLease.retryPrimary) && this.data.avatarModel?.kind === 'vrm' && !this._avatarPaused && !this._avatarLoading && this.mesh.visible
            && !this._identityDiscPolicyRequired) {
            // Retry missing bytes after automatic avatar sharing. One
            // attempt per ten seconds, rather than parsing on each frame.
            this._avatarRetryTime = (this._avatarRetryTime || 0) + deltaTime;
            if (this._avatarRetryTime >= 10) { this._avatarRetryTime = 0; this.setAvatarModel(this.data.avatarModel, { retry: true }); }
        }
        // Smooth exponential interpolation (frame-rate independent)
        // Using 1 - e^(-speed * dt) for smooth deceleration as we approach target
        const positionLerpFactor = 1 - Math.exp(-this.interpolationSpeed * deltaTime);
        const rotationLerpFactor = 1 - Math.exp(-8 * deltaTime);

        // Interpolate position smoothly
        this.position.lerp(this.targetPosition, positionLerpFactor);

        // Interpolate rotation with wrap-around handling
        const rotDiff = this.targetRotation - this.rotation.y;
        // Handle wrap-around
        let adjustedDiff = rotDiff;
        if (rotDiff > Math.PI) adjustedDiff -= Math.PI * 2;
        if (rotDiff < -Math.PI) adjustedDiff += Math.PI * 2;
        this.rotation.y += adjustedDiff * rotationLerpFactor;
        this.mesh.rotation.y = this.rotation.y;
        this.discGroup.rotation.y = 0;

        // Apply position to mesh
        this.mesh.position.copy(this.position);
        if (this._avatarLease) {
            this._avatarLease.group.rotation.y = Math.PI;
            const velocity = this.data.localUser
                ? playerAvatarVelocity(this.grid.modules.get('core.scene')) : this.velocity;
            const vertical = this.data.localUser ? this.grid.modules.get('core.scene')?.walkVerticalVelocity : velocity?.y;
            this._avatarLease.update(deltaTime, this._avatarMotion, {
                x: velocity?.x ?? 0, y: vertical ?? 0, z: velocity?.z ?? 0
            });
        }

        if (this._boneHelper) this.setBoneDisplay(this.data.avatarBoneDisplay);

        // Hover bob, scaled by the authored amount. At 0 the disc sits exactly
        // on the shared camera-orbit height instead of breathing around it.
        this._crouchAmount = THREE.MathUtils.damp(this._crouchAmount || 0, isAvatarCrouching(this._avatarMotion) ? 1 : 0, 16, Math.min(deltaTime, 0.1));
        this.discGroup.scale.setScalar(THREE.MathUtils.lerp(1, AVATAR_DISC_CROUCH_SCALE, this._crouchAmount));
        this.hoverOffset += deltaTime * 2;
        this.discGroup.position.y = AVATAR_DISC_CENTER_HEIGHT - AVATAR_DISC_CROUCH_DROP * this._crouchAmount
            + Math.sin(this.hoverOffset) * 0.02 * (this._discAppearance.bob / 100);

        this.setNameLabel(this.data.avatarNameLabel);

        // Pattern layers rotate at different rates; motion=0 freezes the disc
        // completely without changing its authored detail. Each layer keeps its
        // own accumulated angle so a motion style can map that angle onto a
        // displayed rotation (stepped, swaying) without losing its place when
        // the style or direction changes underneath it.
        const motionSpeed = this._discAppearance.motion / 100;
        if (motionSpeed > 0 && this._discVisuals) {
            const style = this._discAppearance.motionStyle;
            const direction = this._discAppearance.reverse ? -1 : 1;
            this._motionPhase = (this._motionPhase || 0) + deltaTime * motionSpeed;
            const rate = avatarDiscMotionRate(style, this._motionPhase);
            const advance = deltaTime * motionSpeed * direction;
            this._discVisuals.traverse((child) => {
                const factor = child.userData?.avatarDiscRotation;
                if (!factor) return;
                // A composed layer may move in a manner of its own; every
                // other layer follows the disc's.
                const manner = child.userData.avatarDiscManner || style;
                const layerRate = manner === style
                    ? rate : avatarDiscMotionRate(manner, this._motionPhase);
                const angle = (child.userData.avatarDiscAngle || 0)
                    + advance * layerRate * factor;
                child.userData.avatarDiscAngle = angle;
                child.rotation.y = applyAvatarDiscMotionStyle(manner, angle);
            });
        }

        // Ambient effects run on their own clock: a frozen pattern with a live
        // effect is a deliberate combination, so motion does not gate them.
        this._updateDiscEffects(deltaTime);
        this._updateLayerAnimation(deltaTime);

        // Billboard name label and video panel toward camera
        const scene = this.grid?.modules?.get('core.scene');
        if (scene?.camera) {
            const camera = scene.camera;

            // Name label always faces camera
            this.nameLabel.lookAt(camera.position);

            // Video panel billboards
            if (this.videoPanel) {
                this.videoPanel.lookAt(camera.position);
            }
        }

        // Speaking animation
        if (this.speaking) {
            this.speakingAnimTime += deltaTime;
            this.animateSpeakingRings();
        }
    }

    animateSpeakingRings() {
        const rings = this.speakingRings.children;
        for (let i = 0; i < rings.length; i++) {
            const ring = rings[i];
            const phase = ring.userData.phase;
            const t = (this.speakingAnimTime * 3 + phase) % (Math.PI * 2);

            // Expand and fade out
            const scale = 1 + (t / (Math.PI * 2)) * 0.5;
            ring.scale.set(scale, scale, 1);
            ring.userData.opacityFactor = Math.max(0, 0.6 * (1 - t / (Math.PI * 2)));
            ring.material.opacity = ring.userData.opacityFactor * this._colorAlpha;
        }
    }

    onDestroy() {
        this[ACTIVE_AVATAR] = false;
        this._avatarDestroyed = true;
        this._avatarGeneration = (this._avatarGeneration || 0) + 1;
        this._clearAvatarBones();
        this._avatarLease?.release(); this._avatarLease = null;
        // Clean up video
        this.disableVideo();
        this._disposeDiscVisuals();

        // Call parent cleanup
        super.onDestroy();
    }
}
