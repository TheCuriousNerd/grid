import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import { Entity } from '../../entities/Entity.js';

/**
 * AvatarEntity - Disc-style avatar for user presence
 *
 * Visual design inspired by Tron/Ghost in the Shell:
 * - Horizontal disc with user's color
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
        // Current appearance; setName/setColor keep these in sync so live
        // profile edits can be diffed against them.
        this._name = this.data.name || 'User';
        const appearance = splitSerializedColor(this.data.color, '#6366f1');
        this._color = appearance.serialized;
        this._colorAlpha = appearance.alpha;
        this._away = false;
        this.data.color = this._color;
        const color = new THREE.Color(appearance.rgb);

        // Create main group
        this.mesh = new THREE.Group();

        // Create disc assembly
        this.discGroup = new THREE.Group();
        this.mesh.add(this.discGroup);

        // Outer ring (emissive, user color)
        const ringGeometry = new THREE.RingGeometry(0.18, 0.2, 32);
        const ringMaterial = new THREE.MeshBasicMaterial({
            color: color,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.9 * this._colorAlpha
        });
        this.ring = new THREE.Mesh(ringGeometry, ringMaterial);
        this.ring.rotation.x = -Math.PI / 2;
        // Mark as clickable with entity reference
        this.ring.userData.entityId = this.id;
        this.discGroup.add(this.ring);

        // Inner disc (dark glass)
        const discGeometry = new THREE.CircleGeometry(0.18, 32);
        const discMaterial = new THREE.MeshBasicMaterial({
            color: 0x111122,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.8
        });
        this.disc = new THREE.Mesh(discGeometry, discMaterial);
        this.disc.rotation.x = -Math.PI / 2;
        this.disc.position.y = 0.001; // Slightly above ring
        // Mark as clickable with entity reference
        this.disc.userData.entityId = this.id;
        this.discGroup.add(this.disc);

        // Notch (facing indicator) - small bright circle at front of disc
        const notchGeometry = new THREE.CircleGeometry(0.025, 16);
        const notchMaterial = new THREE.MeshBasicMaterial({
            color: color,
            transparent: true,
            opacity: this._colorAlpha
        });
        this.notch = new THREE.Mesh(notchGeometry, notchMaterial);
        this.notch.position.set(0, 0.002, -0.15);
        this.notch.rotation.x = -Math.PI / 2;
        this.discGroup.add(this.notch);

        // Set disc hover height
        this.discGroup.position.y = 0.3;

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
        this.ring?.material?.color?.copy(c);
        setOpacity(this.ring?.material,
            (this._away ? 0.4 : 0.9) * this._colorAlpha);
        this.notch?.material?.color?.copy(c);
        setOpacity(this.notch?.material, this._colorAlpha);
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
        const opacity = this._away ? 0.4 : 0.9;
        this.ring.material.opacity = opacity * this._colorAlpha;
        this.disc.material.opacity = away ? 0.5 : 0.8;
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
        this.discGroup.position.y = 0.3 + Math.sin(this.hoverOffset) * 0.02;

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

        // Call parent cleanup
        super.onDestroy();
    }
}
