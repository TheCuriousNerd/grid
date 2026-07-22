import * as THREE from 'three';
import {
    AVATAR_DISC_CENTER_HEIGHT,
    normalizeAvatarDisc
} from '../../../../core/avatarDisc.js';
import { splitSerializedColor } from '../../../../core/color.js';
import { Entity } from '../../entities/Entity.js';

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
 *          Name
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
        this.nameLabel.position.y = 0.05; // Below the disc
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

    setAvatarDisc(value) {
        const next = normalizeAvatarDisc(value, this._color);
        if (value && typeof value === 'object') this._discAppearanceAuthored = true;
        if (JSON.stringify(next) === JSON.stringify(this._discAppearance)) return;
        this._discAppearance = next;
        this.data.avatarDisc = { ...next };
        this._buildDiscVisuals(new THREE.Color(splitSerializedColor(this._color, '#6366f1').rgb));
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
        if (role === 'glass') return 1;
        if (role === 'primary' || role === 'accent') return 2;
        if (role === 'direction') return 3;
        return 0;
    }

    _ring(inner, outer, material, y, thetaStart = 0, thetaLength = Math.PI * 2,
        parent = this._discFaceVisuals || this._discVisuals) {
        const mesh = new THREE.Mesh(
            new THREE.RingGeometry(inner, outer, 48, 1, thetaStart, thetaLength),
            material
        );
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.y = y;
        mesh.renderOrder = this._discRenderOrder(material);
        this._tagRaycastObject(mesh);
        parent.add(mesh);
        return mesh;
    }

    _segmentedRing(inner, outer, count, gap, materialFactory, y, offset = 0,
        rotationFactor = 0) {
        const group = new THREE.Group();
        group.userData.avatarDiscRotation = rotationFactor;
        (this._discFaceVisuals || this._discVisuals).add(group);
        const step = Math.PI * 2 / count;
        const length = Math.max(0.025, step - gap);
        for (let i = 0; i < count; i++) {
            this._ring(inner, outer, materialFactory(i), y,
                offset + i * step + gap / 2, length, group);
        }
        return group;
    }

    _buildDiscVisuals(primaryColor) {
        this._disposeDiscVisuals();
        this._discVisuals = new THREE.Group();
        this._discVisuals.name = 'avatar-disc-visuals';
        this.discGroup.add(this._discVisuals);

        // The patterned face is cloned onto the underside after construction.
        // Keeping it separate from the physical side wall makes the complete
        // signature readable from either side of the horizontal avatar.
        this._discFaceVisuals = new THREE.Group();
        this._discFaceVisuals.name = 'avatar-disc-face-front';
        this._discVisuals.add(this._discFaceVisuals);

        const appearance = this._discAppearance;
        const bodyColor = new THREE.Color(appearance.body);
        const accentColor = new THREE.Color(appearance.accent);
        const detail = appearance.detail / 100;
        const primary = (opacity = 1) => this._discMaterial('primary', primaryColor, opacity);
        const accent = (opacity = 1) => this._discMaterial('accent', accentColor, opacity);
        const glass = (opacity = 0.82) => this._discMaterial('glass', 0x090b18, opacity);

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
        this.discRim = this._ring(
            0.181, 0.2, this._bodyMaterial(bodyColor), 0.001);
        this.disc = this._discMesh(new THREE.CircleGeometry(0.181, 48), glass(0.9), 0.002);
        // The open-ended shell has no top cap, so its solid face completes the
        // physical silhouette for overhead lights. Decorative tracks, status
        // rings, labels, and video surfaces intentionally remain non-casters.
        this.disc.castShadow = true;

        if (appearance.style === 'classic') {
            this.ring = this._ring(0.18, 0.2, primary(0.9), 0.004);
        } else if (appearance.style === 'data') {
            this.ring = this._ring(0.184, 0.2, primary(0.92), 0.004);
            this._ring(0.105, 0.118, accent(0.82), 0.005);
            const segments = 5 + Math.round(detail * 7);
            this._segmentedRing(0.139, 0.166, segments, 0.055,
                (index) => index % 3 === 0 ? accent(0.9) : primary(0.72),
                0.006, 0, 0.34);
        } else if (appearance.style === 'orbit') {
            this.ring = this._ring(0.187, 0.2, primary(0.72), 0.004,
                0.18, Math.PI * 1.42);
            this._ring(0.151, 0.169, accent(0.9), 0.006,
                Math.PI * 0.92, Math.PI * 0.86);
            this._ring(0.116, 0.13, primary(0.86), 0.007,
                Math.PI * 1.58, Math.PI * 0.72);
            this._segmentedRing(0.174, 0.181, 3 + Math.round(detail * 4), 0.22,
                () => accent(0.74), 0.005, 0.4, -0.54);
        } else {
            const outerSegments = 7 + Math.round(detail * 8);
            const innerSegments = 5 + Math.round(detail * 6);
            const outer = this._segmentedRing(0.181, 0.2, outerSegments, 0.045,
                (index) => index % 4 === 3 ? accent(0.96) : primary(0.9),
                0.004, 0, 0.46);
            this.ring = outer.children[0];
            this._segmentedRing(0.143, 0.169, innerSegments, 0.075,
                (index) => index % 3 === 1 ? primary(0.72) : accent(0.86),
                0.006, Math.PI / innerSegments, -0.31);
            this._ring(0.101, 0.116, primary(0.86), 0.007);
        }

        // Facing marker stays fixed while the data tracks rotate beneath it.
        const notchMaterial = this._discMaterial(
            'direction', new THREE.Color(appearance.marker), 1);
        this.notch = this._discMesh(new THREE.CircleGeometry(0.021, 16), notchMaterial, 0.011);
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
        this._refreshDiscMaterials(primaryColor);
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
            const awayFactor = this._away
                ? role === 'glass' ? 0.62 : role === 'body' ? 0.72
                    : role === 'direction' ? 1 : 4 / 9
                : 1;
            const colorAlpha = ['primary', 'accent', 'direction'].includes(role)
                ? this._colorAlpha
                : 1;
            material.opacity = material.userData.avatarDiscOpacity * awayFactor * colorAlpha;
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

    setPresence(presence, { immediate = false } = {}) {
        // Presence broadcasts carry name/color on every tick; apply live
        // profile edits (both no-ops when unchanged).
        if (presence.name) this.setName(presence.name);
        if (presence.color) this.setColor(presence.color);
        if (presence.avatarDisc) this.setAvatarDisc(presence.avatarDisc);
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

        // Subtle hover bob
        this.hoverOffset += deltaTime * 2;
        this.discGroup.position.y = AVATAR_DISC_CENTER_HEIGHT
            + Math.sin(this.hoverOffset) * 0.02;

        // Pattern layers rotate at different rates; motion=0 freezes the disc
        // completely without changing its authored detail.
        const motionSpeed = this._discAppearance.motion / 100;
        if (motionSpeed > 0 && this._discVisuals) {
            this._discVisuals.traverse((child) => {
                const factor = child.userData?.avatarDiscRotation;
                if (factor) child.rotation.y += deltaTime * motionSpeed * factor;
            });
        }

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
        // Clean up video
        this.disableVideo();
        this._disposeDiscVisuals();

        // Call parent cleanup
        super.onDestroy();
    }
}
