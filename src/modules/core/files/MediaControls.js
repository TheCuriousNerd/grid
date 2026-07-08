import * as THREE from 'three';

/**
 * MediaControls - shared 3D playback control bar for media file entities.
 *
 * One consistent widget across every playable object in the system (video
 * screens, audio pucks, anything else that opts in): a play/pause button on
 * the left, a click/drag scrubber in the middle and a current/total time
 * readout on the right.
 *
 * The meshes are tagged with userData.mediaAction ('toggle' | 'seek') so the
 * scene raycaster can hit them; WorldInteractions routes entity:mousedown
 * events on tagged meshes to handleMouseDown() instead of starting an
 * object drag. Scrubbing installs its own window listeners for the drag.
 */

// Shared styling so every media object's controls look identical.
const STYLE = {
    panel: 0x14141e,
    panelOpacity: 0.88,
    track: 0x3a3a4a,
    fill: 0x6366f1,   // system accent (matches UI indigo)
    handle: 0xffffff,
    icon: 0xffffff,
    height: 0.12
};

export class MediaControls {
    /**
     * @param {object} grid module manager (camera access for scrub raycasts)
     * @param {string} entityId owning entity id (meshes are tagged with it)
     * @param {object} opts { width, onToggle(), onSeek(fraction) }
     */
    constructor(grid, entityId, { width = 0.9, onToggle, onSeek } = {}) {
        this.grid = grid;
        this.entityId = entityId;
        this.width = width;
        this.onToggle = onToggle;
        this.onSeek = onSeek;

        this.group = new THREE.Group();
        this.playing = false;
        this._timeText = '';
        this._scrub = null; // active scrub drag state

        this._onScrubMove = this._onScrubMove.bind(this);
        this._onScrubUp = this._onScrubUp.bind(this);

        this._build();
    }

    // Tag a mesh so raycast hits resolve back to us. `action` is what the
    // hit means; entityId makes the mesh clickable/hoverable at all.
    _tag(mesh, action) {
        mesh.userData.entityId = this.entityId;
        mesh.userData.mediaAction = action;
        return mesh;
    }

    _flatMaterial(color, opacity = 1) {
        return new THREE.MeshBasicMaterial({
            color,
            side: THREE.DoubleSide,
            transparent: opacity < 1,
            opacity
        });
    }

    _build() {
        const w = this.width;
        const h = STYLE.height;

        // Backing panel
        const panel = new THREE.Mesh(
            new THREE.PlaneGeometry(w, h),
            this._flatMaterial(STYLE.panel, STYLE.panelOpacity)
        );
        this.group.add(this._tag(panel, 'panel'));

        // --- Play/pause button (left) ---
        const btnX = -w / 2 + 0.075;
        const button = new THREE.Mesh(
            new THREE.CircleGeometry(0.04, 24),
            this._flatMaterial(STYLE.fill)
        );
        button.position.set(btnX, 0, 0.004);
        this.group.add(this._tag(button, 'toggle'));

        // Play triangle
        const tri = new THREE.Shape();
        tri.moveTo(-0.011, -0.016);
        tri.lineTo(-0.011, 0.016);
        tri.lineTo(0.017, 0);
        tri.lineTo(-0.011, -0.016);
        this.playIcon = new THREE.Mesh(new THREE.ShapeGeometry(tri), this._flatMaterial(STYLE.icon));
        this.playIcon.position.set(btnX, 0, 0.006);
        this.group.add(this._tag(this.playIcon, 'toggle'));

        // Pause bars
        this.pauseIcon = new THREE.Group();
        for (const dx of [-0.009, 0.009]) {
            const bar = new THREE.Mesh(
                new THREE.PlaneGeometry(0.01, 0.032),
                this._flatMaterial(STYLE.icon)
            );
            bar.position.set(dx, 0, 0);
            this.pauseIcon.add(this._tag(bar, 'toggle'));
        }
        this.pauseIcon.position.set(btnX, 0, 0.006);
        this.pauseIcon.visible = false;
        this.group.add(this.pauseIcon);

        // --- Time readout (right) ---
        this._timeCanvas = document.createElement('canvas');
        this._timeCanvas.width = 192;
        this._timeCanvas.height = 48;
        this._timeTexture = new THREE.CanvasTexture(this._timeCanvas);
        const labelW = 0.21;
        const label = new THREE.Mesh(
            new THREE.PlaneGeometry(labelW, labelW * (48 / 192)),
            new THREE.MeshBasicMaterial({
                map: this._timeTexture,
                transparent: true,
                side: THREE.DoubleSide
            })
        );
        label.position.set(w / 2 - labelW / 2 - 0.02, 0, 0.004);
        this.group.add(this._tag(label, 'panel'));

        // --- Scrubber (middle) ---
        const trackLeft = btnX + 0.075;
        const trackRight = w / 2 - labelW - 0.04;
        this._trackWidth = trackRight - trackLeft;
        const trackCenter = (trackLeft + trackRight) / 2;

        const trackGeometry = new THREE.PlaneGeometry(this._trackWidth, 0.014);
        this.track = new THREE.Mesh(trackGeometry, this._flatMaterial(STYLE.track));
        this.track.position.set(trackCenter, 0, 0.004);
        this.group.add(this._tag(this.track, 'seek'));

        // Fill grows from the left edge: geometry shifted so scale.x works.
        const fillGeometry = new THREE.PlaneGeometry(this._trackWidth, 0.014);
        fillGeometry.translate(this._trackWidth / 2, 0, 0);
        this.fill = new THREE.Mesh(fillGeometry, this._flatMaterial(STYLE.fill));
        this.fill.position.set(trackLeft, 0, 0.005);
        this.fill.scale.x = 0.0001;
        this.group.add(this._tag(this.fill, 'seek'));

        this.handle = new THREE.Mesh(
            new THREE.CircleGeometry(0.018, 20),
            this._flatMaterial(STYLE.handle)
        );
        this.handle.position.set(trackLeft, 0, 0.006);
        this.group.add(this._tag(this.handle, 'seek'));

        // Fat invisible hit strip so the thin track is easy to grab.
        // material.visible=false keeps it raycastable without rendering.
        const hit = new THREE.Mesh(
            new THREE.PlaneGeometry(this._trackWidth + 0.05, h),
            new THREE.MeshBasicMaterial({ visible: false })
        );
        hit.position.set(trackCenter, 0, 0.0045);
        this.group.add(this._tag(hit, 'seek'));

        this._trackLeft = trackLeft;
        this._drawTime(0, 0);
    }

    // --- Per-frame state sync (called from the entity's onUpdate) ---
    update(currentTime, duration, playing) {
        if (playing !== this.playing) {
            this.playing = playing;
            this.playIcon.visible = !playing;
            this.pauseIcon.visible = playing;
        }

        // While scrubbing, the handle follows the cursor, not playback.
        const fraction = this._scrub
            ? this._scrub.fraction
            : (duration > 0 ? Math.min(1, currentTime / duration) : 0);
        this.fill.scale.x = Math.max(0.0001, fraction);
        this.handle.position.x = this._trackLeft + fraction * this._trackWidth;

        this._drawTime(currentTime || 0, duration || 0);
    }

    _drawTime(current, duration) {
        const text = `${this._format(current)} / ${this._format(duration)}`;
        if (text === this._timeText) return;
        this._timeText = text;

        const ctx = this._timeCanvas.getContext('2d');
        ctx.clearRect(0, 0, this._timeCanvas.width, this._timeCanvas.height);
        ctx.font = '600 26px Inter, sans-serif';
        ctx.fillStyle = 'rgba(255,255,255,0.92)';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, this._timeCanvas.width - 6, this._timeCanvas.height / 2 + 1);
        this._timeTexture.needsUpdate = true;
    }

    _format(seconds) {
        if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
        const m = Math.floor(seconds / 60);
        const s = Math.floor(seconds % 60);
        return `${m}:${String(s).padStart(2, '0')}`;
    }

    // --- Interaction (entity:mousedown routed here by WorldInteractions) ---
    // Returns true when the event was consumed by a control.
    handleMouseDown(object, point) {
        const action = object?.userData?.mediaAction;
        if (!action) return false;

        if (action === 'toggle') {
            this.onToggle?.();
            return true;
        }
        if (action === 'seek') {
            this._beginScrub(point);
            return true;
        }
        // 'panel' consumes the press (no drag-move from the control bar)
        // without doing anything.
        return true;
    }

    _beginScrub(point) {
        const fraction = this._fractionAtWorldPoint(point);
        if (fraction === null) return;

        this._scrub = { fraction };
        this.onSeek?.(fraction);

        window.addEventListener('mousemove', this._onScrubMove);
        window.addEventListener('mouseup', this._onScrubUp, true);
    }

    _onScrubMove(event) {
        if (!this._scrub) return;
        const point = this._raycastTrackPlane(event.clientX, event.clientY);
        if (!point) return;
        const fraction = this._fractionAtWorldPoint(point);
        if (fraction === null) return;
        this._scrub.fraction = fraction;
        this.onSeek?.(fraction);
    }

    _onScrubUp() {
        this._endScrub();
        // Swallow the click that follows the release so it doesn't hit the
        // world (entity click, free-look toggle).
        const suppress = (e) => { e.stopPropagation(); e.preventDefault(); };
        window.addEventListener('click', suppress, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', suppress, true), 0);
    }

    _endScrub() {
        this._scrub = null;
        window.removeEventListener('mousemove', this._onScrubMove);
        window.removeEventListener('mouseup', this._onScrubUp, true);
    }

    // World point → 0..1 position along the track.
    _fractionAtWorldPoint(point) {
        if (!point) return null;
        const local = this.track.worldToLocal(new THREE.Vector3(point.x, point.y, point.z));
        return THREE.MathUtils.clamp(local.x / this._trackWidth + 0.5, 0, 1);
    }

    // Intersect the mouse ray with the (possibly bobbing/rotated) plane the
    // track currently lies in, so scrub drags keep tracking the cursor even
    // after it slides off the mesh.
    _raycastTrackPlane(clientX, clientY) {
        const camera = this.grid?.modules?.get('core.scene')?.camera;
        if (!camera) return null;

        const ndc = new THREE.Vector2(
            (clientX / window.innerWidth) * 2 - 1,
            -(clientY / window.innerHeight) * 2 + 1
        );
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(ndc, camera);

        const origin = this.track.getWorldPosition(new THREE.Vector3());
        const normal = new THREE.Vector3(0, 0, 1)
            .applyQuaternion(this.track.getWorldQuaternion(new THREE.Quaternion()));
        const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, origin);

        const point = new THREE.Vector3();
        return raycaster.ray.intersectPlane(plane, point) ? point : null;
    }

    dispose() {
        this._endScrub();
        this._timeTexture?.dispose();
        this.group.traverse((object) => {
            if (object.isMesh) {
                object.geometry?.dispose();
                object.material?.dispose();
            }
        });
        this.group.removeFromParent();
    }
}
