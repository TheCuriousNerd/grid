import * as THREE from 'three';
import { normalizeAvatarModel, normalizeAvatarMotion } from '../../../../../shared/avatar-model.js';
import { acquireAvatarModel } from '../AvatarModel.js';
import {
    AVATAR_DISC_CENTER_HEIGHT,
    applyAvatarDiscMotionStyle,
    avatarDiscMotionRate,
    buildAvatarDiscLayers,
    normalizeAvatarDisc
} from '../../../../core/avatarDisc.js';
import { splitSerializedColor } from '../../../../core/color.js';
import { Entity } from '../../entities/Entity.js';
import { normalizeAvatarNameLabel } from '../../../../../shared/avatar-name-label.js';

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

        // Apply initial position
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
        const changed = Object.keys(next).filter(
            (key) => JSON.stringify(next[key]) !== JSON.stringify(previous[key]));
        if (!changed.length) return;

        this._discAppearance = next;
        this.data.avatarDisc = { ...next };

        const motionOnly = AvatarEntity.MOTION_ONLY_FIELDS;
        const colorOnly = AvatarEntity.COLOR_ONLY_FIELDS;
        if (changed.every((key) => motionOnly.includes(key))) return;
        if (changed.every((key) => motionOnly.includes(key) || colorOnly.includes(key))) {
            this._refreshDiscMaterials(new THREE.Color(
                splitSerializedColor(this._color, '#6366f1').rgb));
            return;
        }
        this._buildDiscVisuals(new THREE.Color(splitSerializedColor(this._color, '#6366f1').rgb));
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
                this._discAppearance.motionStyle, angle);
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

    _bodyMaterial(color) {
        const bodyColor = new THREE.Color(color);
        // Keep the shell physically present in the scene lighting, but make
        // its reflection broad and restrained. The earlier high-metalness,
        // low-roughness surface could flare into a nearly solid highlight at
        // particular camera angles.
        const material = new THREE.MeshStandardMaterial({
            color: bodyColor,
            emissive: bodyColor.clone().multiplyScalar(0.08),
            metalness: 0.18,
            roughness: 0.72,
            envMapIntensity: 0.25,
            side: THREE.DoubleSide,
            transparent: true,
            depthWrite: true,
            opacity: 0.96
        });
        material.userData.avatarDiscRole = 'body';
        material.userData.avatarDiscOpacity = 0.96;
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
        if (role === 'primary' || role === 'accent') return 2;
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

        const appearance = this._discAppearance;
        const bodyColor = new THREE.Color(appearance.body);
        const colors = {
            primary: primaryColor,
            accent: new THREE.Color(appearance.accent)
        };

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

        const layers = buildAvatarDiscLayers(appearance, { seed: this._discSeed });
        const { top: patternTop, identityTrack } = this._buildPatternLayers(layers, colors);
        this.ring = identityTrack;

        // Facing marker stays fixed while the data tracks rotate beneath it,
        // and always clears the tallest pattern layer.
        const notchMaterial = this._discMaterial(
            'direction', new THREE.Color(appearance.marker), 1);
        this.notch = this._discMesh(new THREE.CircleGeometry(0.021, 16),
            notchMaterial, patternTop + 0.0015);
        this.notch.position.z = -0.16;

        // Mirror the fully composed signature below the open shell. The
        // vertical offset places every cloned layer just outside the lower
        // edge of the 18 mm body while preserving its layer spacing.
        this._discBackFace = this._discFaceVisuals.clone(true);
        this._discBackFace.name = 'avatar-disc-face-back';
        this._discBackFace.position.y = -0.016;
        this._discBackFace.rotation.x = Math.PI;
        // The underside is viewed through the opposite face orientation. A
        // half-turn around the disc axis keeps its marker on the same physical
        // forward edge instead of making it read as a backwards-facing dot.
        this._discBackFace.rotation.y = Math.PI;
        this._discVisuals.add(this._discBackFace);

        this._buildDiscEffects(colors, patternTop);
        this._collectLuminousMaterials();
        this._refreshDiscMaterials(primaryColor);
        this._restoreLayerAngles(carriedAngles);
    }

    // --- Ambient effects ---

    // Effects sit outside the mirrored face group: they are volumes around the
    // whole disc rather than part of the signature, so cloning them below the
    // shell would double-expose every one of them.
    _effectMaterial(role, color, opacity) {
        const material = new THREE.MeshBasicMaterial({
            color,
            side: THREE.DoubleSide,
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            opacity
        });
        material.userData.avatarDiscRole = role;
        material.userData.avatarDiscOpacity = opacity;
        material.userData.avatarDiscEffect = true;
        return material;
    }

    _buildDiscEffects(colors, patternTop) {
        const { effect, glow } = this._discAppearance;
        const intensity = glow / 100;
        this._effectKind = effect;
        this._effectIntensity = intensity;
        this._effectEchoes = null;
        this._effectSpinner = null;
        if (effect === 'none' || intensity <= 0) return;

        const group = new THREE.Group();
        group.name = 'avatar-disc-effects';
        this._discEffects = group;
        this._discVisuals.add(group);
        const radius = AvatarEntity.DISC_RADIUS;

        if (effect === 'bloom') {
            // A wide additive skirt at the shell's mid-height so the halo
            // reads from above and below without a second copy.
            const halo = new THREE.Mesh(
                new THREE.RingGeometry(radius * 0.96, radius * 1.7, 48),
                this._effectMaterial('accent', colors.accent, 0.05 + 0.2 * intensity)
            );
            halo.rotation.x = -Math.PI / 2;
            halo.position.y = -0.008;
            halo.renderOrder = 4;
            group.add(halo);
            const inner = new THREE.Mesh(
                new THREE.RingGeometry(radius * 0.98, radius * 1.22, 48),
                this._effectMaterial('primary', colors.primary, 0.08 + 0.3 * intensity)
            );
            inner.rotation.x = -Math.PI / 2;
            inner.position.y = -0.008;
            inner.renderOrder = 4;
            group.add(inner);
        } else if (effect === 'scan') {
            const spinner = new THREE.Group();
            spinner.userData.avatarDiscEffectSpin = 2.1;
            group.add(spinner);
            for (const y of [patternTop + 0.003, -0.019 - patternTop]) {
                const wedge = new THREE.Mesh(
                    new THREE.RingGeometry(radius * 0.06, radius * 0.99, 12, 1, 0, 0.55),
                    this._effectMaterial('accent', colors.accent, 0.1 + 0.35 * intensity)
                );
                wedge.rotation.x = -Math.PI / 2;
                wedge.position.y = y;
                wedge.renderOrder = 4;
                spinner.add(wedge);
            }
            this._effectSpinner = spinner;
        } else if (effect === 'echo') {
            this._effectEchoes = [];
            for (let i = 0; i < 3; i++) {
                const echo = new THREE.Mesh(
                    new THREE.RingGeometry(radius * 0.94, radius, 40),
                    this._effectMaterial('primary', colors.primary, 0.12 + 0.4 * intensity)
                );
                echo.rotation.x = -Math.PI / 2;
                echo.position.y = -0.008;
                echo.renderOrder = 4;
                echo.userData.avatarDiscEchoPhase = i / 3;
                group.add(echo);
                this._effectEchoes.push(echo);
            }
        } else if (effect === 'column') {
            // Open-ended so the beam never shows a lid from above.
            const beam = new THREE.Mesh(
                new THREE.CylinderGeometry(radius * 0.34, radius * 0.62, 0.95, 20, 1, true),
                this._effectMaterial('primary', colors.primary, 0.04 + 0.14 * intensity)
            );
            beam.position.y = 0.47;
            beam.renderOrder = 4;
            group.add(beam);
            const core = new THREE.Mesh(
                new THREE.CylinderGeometry(radius * 0.1, radius * 0.16, 0.95, 12, 1, true),
                this._effectMaterial('accent', colors.accent, 0.06 + 0.22 * intensity)
            );
            core.position.y = 0.47;
            core.renderOrder = 4;
            group.add(core);
        } else if (effect === 'satellites') {
            const spinner = new THREE.Group();
            spinner.userData.avatarDiscEffectSpin = 0.9;
            group.add(spinner);
            const geometry = new THREE.SphereGeometry(radius * 0.055, 8, 6);
            const material = this._effectMaterial('accent', colors.accent,
                0.3 + 0.6 * intensity);
            for (let i = 0; i < 3; i++) {
                const angle = i * (Math.PI * 2 / 3);
                const mote = new THREE.Mesh(geometry, material);
                mote.position.set(
                    Math.cos(angle) * radius * 1.45,
                    (i - 1) * 0.05,
                    -Math.sin(angle) * radius * 1.45
                );
                mote.renderOrder = 4;
                spinner.add(mote);
            }
            this._effectSpinner = spinner;
        }
        // `pulse` and `flicker` add no geometry — they modulate the luminous
        // materials that are already there, which keeps the cheapest-looking
        // effects actually cheap.
    }

    // Cached because pulse/flicker rewrite these every frame and a full
    // traverse at 60 Hz per avatar is not worth an opacity multiply.
    _collectLuminousMaterials() {
        const materials = new Set();
        this._discVisuals?.traverse?.((object) => {
            const material = object.material;
            const role = material?.userData?.avatarDiscRole;
            if (!role || material.userData.avatarDiscEffect) return;
            if (role === 'primary' || role === 'accent') materials.add(material);
        });
        this._luminousMaterials = [...materials];
    }

    _updateDiscEffects(deltaTime) {
        const kind = this._effectKind;
        if (!kind || kind === 'none') return;
        this._effectTime += deltaTime;
        const intensity = this._effectIntensity || 0;

        if (this._effectSpinner) {
            this._effectSpinner.rotation.y +=
                deltaTime * this._effectSpinner.userData.avatarDiscEffectSpin;
        }

        if (kind === 'pulse') {
            const amplitude = 0.45 * intensity;
            this._setEffectOpacityScale(
                1 - amplitude + amplitude * (0.5 + 0.5 * Math.sin(this._effectTime * 2.4)));
        } else if (kind === 'flicker') {
            // Deterministic noise: three detuned sines beat against each other
            // so the instability never settles into a visible loop.
            const t = this._effectTime;
            const noise = Math.sin(t * 27.3) * 0.5 + Math.sin(t * 11.7) * 0.3
                + Math.sin(t * 43.1) * 0.2;
            const dropout = Math.sin(t * 3.1) > 0.985 ? 0.35 : 1;
            this._setEffectOpacityScale(
                Math.max(0.15, (1 - 0.35 * intensity * (0.5 + noise * 0.5)) * dropout));
        } else if (kind === 'echo' && this._effectEchoes) {
            for (const echo of this._effectEchoes) {
                const phase = (this._effectTime * 0.45
                    + echo.userData.avatarDiscEchoPhase) % 1;
                const scale = 1 + phase * 1.6;
                echo.scale.set(scale, scale, 1);
                // Fade from the RESOLVED opacity, which already carries the
                // identity colour's alpha and any away-state dimming. Reading
                // the authored value instead makes echo rings the one part of
                // a translucent or away avatar that stays fully bright.
                echo.material.opacity = echo.material.userData.avatarDiscResolvedOpacity
                    * Math.max(0, 1 - phase);
            }
        }
    }

    _setEffectOpacityScale(scale) {
        if (Math.abs(scale - this._effectOpacityScale) < 0.002) return;
        this._effectOpacityScale = scale;
        for (const material of this._luminousMaterials) {
            material.opacity = material.userData.avatarDiscResolvedOpacity * scale;
        }
    }

    _refreshDiscMaterials(primaryColor) {
        const bodyColor = new THREE.Color(this._discAppearance.body);
        const accentColor = new THREE.Color(this._discAppearance.accent);
        this._discVisuals?.traverse?.((object) => {
            const material = object.material;
            const role = material?.userData?.avatarDiscRole;
            if (!role) return;
            if (role === 'primary') material.color.copy(primaryColor);
            if (role === 'accent') material.color.copy(accentColor);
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
                : ['primary', 'accent'].includes(role) ? this._colorAlpha : 1;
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
        this._discVisuals.traverse((object) => {
            if (object.geometry) geometries.add(object.geometry);
            const list = Array.isArray(object.material) ? object.material : [object.material];
            for (const material of list) if (material) materials.add(material);
        });
        for (const geometry of geometries) geometry.dispose?.();
        for (const material of materials) material.dispose?.();
        this.discGroup?.remove?.(this._discVisuals);
        this._discVisuals = null;
        this._discFaceVisuals = null;
        this._discBackFace = null;
        this._discEffects = null;
        this._effectSpinner = null;
        this._effectEchoes = null;
        this._effectKind = 'none';
        this._effectOpacityScale = 1;
        this._luminousMaterials = [];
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
        this.nameLabel.position.y = (this._avatarLease ? (label.placement === 'below' ? 0 : this.data.avatarModel.height) : AVATAR_DISC_CENTER_HEIGHT)
            + (label.placement === 'below' ? -offset : offset);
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
        this._avatarLease?.release(); this._avatarLease = null;
        this._avatarLoading = false;
        if (!paused) this.setAvatarModel(this.data.avatarModel);
    }

    setAvatarModel(value, { retry = false } = {}) {
        const selection = normalizeAvatarModel(value);
        const key = JSON.stringify(selection);
        if (!retry && key === this._avatarModelKey) return;
        this._avatarModelKey = key;
        this.data.avatarModel = selection;
        const generation = this._avatarGeneration = (this._avatarGeneration || 0) + 1;
        this._avatarLease?.release(); this._avatarLease = null;
        this.discGroup.visible = true;
        if (this._discVisuals) this._discVisuals.visible = true;
        this.setNameLabel(this.data.avatarNameLabel);
        if (selection.kind !== 'vrm' || this._avatarDestroyed || this._avatarPaused) return;
        this._avatarLoading = true;
        acquireAvatarModel(this.grid, selection, null, { own: this.data.localUser === true }).then(lease => {
            if (this._avatarDestroyed || generation !== this._avatarGeneration) { lease.release(); return; }
            this._avatarLease = lease;
            lease.setOpacity(this._localAvatarOpacity ?? 1);
            this.mesh.add(lease.group);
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
            if (generation === this._avatarGeneration) this._avatarError = error.message;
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
                this.discGroup.rotation.y = this.targetRotation;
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
        if (!this._avatarLease && this.data.avatarModel?.kind === 'vrm' && !this._avatarPaused && !this._avatarLoading && this.mesh.visible) {
            // Retry missing bytes after existing file sharing completes. One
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
        const rotDiff = this.targetRotation - this.discGroup.rotation.y;
        // Handle wrap-around
        let adjustedDiff = rotDiff;
        if (rotDiff > Math.PI) adjustedDiff -= Math.PI * 2;
        if (rotDiff < -Math.PI) adjustedDiff += Math.PI * 2;
        this.discGroup.rotation.y += adjustedDiff * rotationLerpFactor;

        // Apply position to mesh
        this.mesh.position.copy(this.position);
        if (this._avatarLease) {
            this._avatarLease.group.rotation.y = this.discGroup.rotation.y + Math.PI;
            this._avatarLease.update(deltaTime, this._avatarMotion);
        }

        // Hover bob, scaled by the authored amount. At 0 the disc sits exactly
        // on the shared camera-orbit height instead of breathing around it.
        this.hoverOffset += deltaTime * 2;
        this.discGroup.position.y = AVATAR_DISC_CENTER_HEIGHT
            + Math.sin(this.hoverOffset) * 0.02 * (this._discAppearance.bob / 100);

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
            const advance = deltaTime * motionSpeed * rate * direction;
            this._discVisuals.traverse((child) => {
                const factor = child.userData?.avatarDiscRotation;
                if (!factor) return;
                const angle = (child.userData.avatarDiscAngle || 0) + advance * factor;
                child.userData.avatarDiscAngle = angle;
                child.rotation.y = applyAvatarDiscMotionStyle(style, angle);
            });
        }

        // Ambient effects run on their own clock: a frozen pattern with a live
        // effect is a deliberate combination, so motion does not gate them.
        this._updateDiscEffects(deltaTime);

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
        this._avatarDestroyed = true;
        this._avatarGeneration = (this._avatarGeneration || 0) + 1;
        this._avatarLease?.release(); this._avatarLease = null;
        // Clean up video
        this.disableVideo();
        this._disposeDiscVisuals();

        // Call parent cleanup
        super.onDestroy();
    }
}
