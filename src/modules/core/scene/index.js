import * as THREE from 'three';

export const DEFAULT_CAMERA_FOV = 75;
export const MIN_CAMERA_FOV = 30;
export const MAX_CAMERA_FOV = 120;

export const DEFAULT_SCENE_BACKGROUND_COLOR = '#111111';
export const DEFAULT_SCENE_LIGHTING = Object.freeze({
    hemisphereSkyColor: '#dde4ff',
    hemisphereGroundColor: '#30302a',
    hemisphereIntensity: 0.9,
    directionalColor: '#ffffff',
    directionalIntensity: 1.6,
    directionalPosition: Object.freeze({ x: 8, y: 14, z: 6 })
});

const MAX_LIGHT_INTENSITY = 100;
const MAX_LIGHT_POSITION = 10000;

function parseSceneColor(value) {
    if (value?.isColor) return `#${value.getHexString()}`;
    if (typeof value === 'number' && Number.isFinite(value)) {
        const hex = Math.round(THREE.MathUtils.clamp(value, 0, 0xffffff));
        return `#${hex.toString(16).padStart(6, '0')}`;
    }
    if (typeof value !== 'string') return null;
    const input = value.trim().toLowerCase();
    const shortHex = input.match(/^#?([0-9a-f]{3})$/i)?.[1];
    if (shortHex) {
        return `#${[...shortHex].map((digit) => `${digit}${digit}`).join('')}`;
    }
    const longHex = input.match(/^(?:#|0x)?([0-9a-f]{6})$/i)?.[1];
    return longHex ? `#${longHex}` : null;
}

export function normalizeSceneColor(value, fallback = DEFAULT_SCENE_BACKGROUND_COLOR) {
    return parseSceneColor(value)
        || parseSceneColor(fallback)
        || DEFAULT_SCENE_BACKGROUND_COLOR;
}

function normalizeFiniteNumber(value, fallback, min, max) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    return Number.isFinite(numeric)
        ? THREE.MathUtils.clamp(numeric, min, max)
        : fallback;
}

export function normalizeSceneLighting(value = {}) {
    const lighting = value && typeof value === 'object' ? value : {};
    const position = lighting.directionalPosition
        && typeof lighting.directionalPosition === 'object'
        ? lighting.directionalPosition
        : {};
    const defaults = DEFAULT_SCENE_LIGHTING;
    return {
        hemisphereSkyColor: normalizeSceneColor(
            lighting.hemisphereSkyColor, defaults.hemisphereSkyColor),
        hemisphereGroundColor: normalizeSceneColor(
            lighting.hemisphereGroundColor, defaults.hemisphereGroundColor),
        hemisphereIntensity: normalizeFiniteNumber(
            lighting.hemisphereIntensity,
            defaults.hemisphereIntensity,
            0,
            MAX_LIGHT_INTENSITY
        ),
        directionalColor: normalizeSceneColor(
            lighting.directionalColor, defaults.directionalColor),
        directionalIntensity: normalizeFiniteNumber(
            lighting.directionalIntensity,
            defaults.directionalIntensity,
            0,
            MAX_LIGHT_INTENSITY
        ),
        directionalPosition: {
            x: normalizeFiniteNumber(
                position.x, defaults.directionalPosition.x,
                -MAX_LIGHT_POSITION, MAX_LIGHT_POSITION),
            y: normalizeFiniteNumber(
                position.y, defaults.directionalPosition.y,
                -MAX_LIGHT_POSITION, MAX_LIGHT_POSITION),
            z: normalizeFiniteNumber(
                position.z, defaults.directionalPosition.z,
                -MAX_LIGHT_POSITION, MAX_LIGHT_POSITION)
        }
    };
}

export function normalizeCameraFov(value, fallback = DEFAULT_CAMERA_FOV) {
    const normalizedFallback = Number.isFinite(Number(fallback))
        ? Number(fallback)
        : DEFAULT_CAMERA_FOV;
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    const candidate = Number.isFinite(numeric) ? numeric : normalizedFallback;
    return Math.round(THREE.MathUtils.clamp(candidate, MIN_CAMERA_FOV, MAX_CAMERA_FOV));
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.scene loading...');

        // Externally loaded modules can't use bare imports ('three'), so
        // the scene module publishes the THREE namespace it renders with.
        window.THREE = THREE;

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(
            DEFAULT_CAMERA_FOV,
            window.innerWidth / window.innerHeight,
            0.1,
            1000
        );
        this.renderer = new THREE.WebGLRenderer({ antialias: true });

        // Setup
        this.renderer.setSize(window.innerWidth, window.innerHeight);
        this.renderer.setPixelRatio(window.devicePixelRatio);
        document.body.appendChild(this.renderer.domElement);

        // Environment state deliberately starts from the legacy defaults on
        // every scene load. Space component runtimes reapply their authored
        // state after a scene reload instead of the scene carrying external
        // ownership through its own hot-reload state.
        this._lightingOwner = null;
        this._backgroundOwner = null;
        this.scene.background = new THREE.Color(DEFAULT_SCENE_BACKGROUND_COLOR);

        // Lighting: hemisphere fill (sky/ground tint) plus a directional key
        // light so lit materials (MeshStandard/Phong on entities and imported
        // models) have shape instead of rendering black.
        const defaultLighting = normalizeSceneLighting();
        this.hemisphereLight = new THREE.HemisphereLight(
            defaultLighting.hemisphereSkyColor,
            defaultLighting.hemisphereGroundColor,
            defaultLighting.hemisphereIntensity
        );
        this.scene.add(this.hemisphereLight);

        this.directionalLight = new THREE.DirectionalLight(
            defaultLighting.directionalColor,
            defaultLighting.directionalIntensity
        );
        this.directionalLight.position.set(
            defaultLighting.directionalPosition.x,
            defaultLighting.directionalPosition.y,
            defaultLighting.directionalPosition.z
        );
        this.scene.add(this.directionalLight);

        // Grid Helper
        const gridHelper = new THREE.GridHelper(100, 100, 0x444444, 0x222222);
        this.scene.add(gridHelper);

        // Camera default — unless this is a hot reload, in which case the
        // player picks back up exactly where they were.
        const prevCamera = ctx?.previousState?.camera;
        if (prevCamera) {
            this.camera.position.copy(prevCamera.position);
            this.camera.quaternion.copy(prevCamera.quaternion);
            this.camera.fov = normalizeCameraFov(prevCamera.fov);
            this.camera.updateProjectionMatrix();
        } else {
            this.camera.position.set(0, 5, 10);
            this.camera.lookAt(0, 0, 0);
        }

        // Camera mode: 'first' (camera is the player) or 'third' (your
        // avatar disc floats getPlayerPose() ahead of the camera; presence
        // and the self avatar follow that pose). Movement, picking, and
        // rendering always use this.camera in both modes.
        this.cameraMode = ctx?.previousState?.cameraMode || 'first';
        this.thirdPersonDistance = 4;
        if (!ctx?.previousState?.cameraMode || prevCamera?.fov == null) {
            // Cold boot: restore persisted camera preferences. Hot reload keeps
            // the live values returned by onUnload instead.
            this.grid.modules.get('core.storage')?.api?.getUserSettings?.()
                .then((s) => {
                    if (!ctx?.previousState?.cameraMode && s?.cameraMode === 'third') {
                        this.api.setCameraMode('third');
                    }
                    if (prevCamera?.fov == null) {
                        this.api.setCameraFov(s?.cameraFov, { persist: false });
                    }
                })
                .catch(() => {});
        }

        // Bind API methods
        for (const key in this.api) {
            if (typeof this.api[key] === 'function') {
                this.api[key] = this.api[key].bind(this);
            }
        }

        // Movement state (units/second; velocity is smoothed toward the
        // input direction for fluid starts/stops)
        this.moveSpeed = 6;
        this.sprintMultiplier = 2.5;
        this.rotateSpeed = 1.5; // rad/s
        this.lookSpeed = 0.005; // rad/px — full turn in ~1250px of mouse travel
        this.velocity = new THREE.Vector3();

        // Raycaster for click detection
        this.raycaster = new THREE.Raycaster();
        this.mouse = new THREE.Vector2();

        // Hover tracking: raycast on frames where the pointer moved and
        // emit entity:hoverstart / entity:hoverend (used by name tags to
        // expand truncated names, etc.).
        this.hoveredEntityId = null;
        this._hoverDirty = false;
        this._hoverX = 0;
        this._hoverY = 0;
        this._hoverOnCanvas = false;

        // Resize handler (tracked: removed automatically on unload)
        ctx.addDOMListener(window, 'resize', this.onWindowResize.bind(this));

        // Right-click menus open on button release, and only when the mouse
        // didn't drag in between (right-drag is camera look).
        this.rightDown = null; // { x, y, moved }

        // Free look: double-click on empty space locks the pointer and the
        // mouse steers the camera until the lock ends (Esc / dblclick).
        // Toggleable in Settings (doubleClickMouseLook).
        this.freeLookActive = false;
        this._freeLookRequested = false;
        this.freeLookDelta = { x: 0, y: 0 };
        this.doubleClickMouseLook = true;
        this.grid.modules.get('core.storage')?.api?.getUserSettings?.()
            .then((s) => { this.doubleClickMouseLook = s?.doubleClickMouseLook !== false; })
            .catch(() => {});
        grid.modules.on('settings:changed', ({ key, value }) => {
            if (key === 'doubleClickMouseLook') this.doubleClickMouseLook = value !== false;
        });
        ctx.addDOMListener(document, 'pointerlockchange', () => {
            const locked = document.pointerLockElement === this.renderer.domElement;
            this.freeLookActive = locked && this._freeLookRequested;
            if (!locked) this._freeLookRequested = false;
            if (this.crosshair) this.crosshair.style.display = this.freeLookActive ? 'block' : 'none';
        });

        // Center target cursor shown while free look is engaged; aiming
        // (e.g. double-clicks) goes through it.
        this.crosshair = document.createElement('div');
        this.crosshair.style.cssText =
            'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:14px;height:14px;' +
            'border:2px solid rgba(255,255,255,0.9);border-radius:50%;box-shadow:0 0 3px rgba(0,0,0,0.8);' +
            'pointer-events:none;z-index:50;display:none;';
        const crosshairDot = document.createElement('div');
        crosshairDot.style.cssText =
            'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);' +
            'width:2px;height:2px;background:rgba(255,255,255,0.9);border-radius:50%;';
        this.crosshair.appendChild(crosshairDot);
        document.body.appendChild(this.crosshair);

        // Click handler for entity interactions
        this.renderer.domElement.addEventListener('mousedown', this.onCanvasMouseDown.bind(this));
        this.renderer.domElement.addEventListener('click', this.onCanvasClick.bind(this));
        this.renderer.domElement.addEventListener('dblclick', this.onCanvasDoubleClick.bind(this));
        this.renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());
        ctx.addDOMListener(window, 'mousemove', this.onWindowMouseMove.bind(this));
        ctx.addDOMListener(window, 'mouseup', this.onWindowMouseUp.bind(this));
    },

    onUnload(grid, { reloading } = {}) {
        // Flush hover state so entities (name tags) don't stay stuck in
        // their hovered look — no more hover events will ever fire from
        // this instance.
        if (this.hoveredEntityId) {
            grid.modules.emit('entity:hoverend', { entityId: this.hoveredEntityId });
            this.hoveredEntityId = null;
        }

        // Canvas listeners die with the canvas; the window/document ones
        // were context-tracked and are removed by the manager.
        this.renderer?.domElement?.remove();
        this.renderer?.dispose();
        // Give the GPU context back — browsers only allow a handful.
        this.renderer?.forceContextLoss?.();
        this.crosshair?.remove();
        this.crosshair = null;
        this.renderer = null;
        this.hemisphereLight = null;
        this.directionalLight = null;
        this._lightingOwner = null;
        this._backgroundOwner = null;

        // Live entity meshes are re-parented into the fresh scene by
        // core.entities when it sees this module load again.
        if (reloading) {
            return {
                camera: {
                    position: this.camera.position.clone(),
                    quaternion: this.camera.quaternion.clone(),
                    fov: this.camera.fov,
                },
                cameraMode: this.cameraMode,
            };
        }
    },

    api: {
        getCameraMode() {
            return this.cameraMode;
        },

        // Switch between first and third person. Persisted, and announced
        // on the bus so core.presence can show/hide the self avatar and UI
        // buttons can update.
        setCameraMode(mode) {
            if (mode !== 'first' && mode !== 'third') return this.cameraMode;
            if (mode === this.cameraMode) return mode;
            this.cameraMode = mode;
            this.grid.modules.get('core.storage')?.api?.setUserSetting?.('cameraMode', mode);
            this.grid.modules.emit('camera:mode-changed', { mode });
            return mode;
        },

        toggleCameraMode() {
            return this.api.setCameraMode(this.cameraMode === 'first' ? 'third' : 'first');
        },

        getCameraFov() {
            return normalizeCameraFov(this.camera?.fov);
        },

        // Apply FOV immediately so sliders can preview without queuing a
        // storage write for every pixel. The UI persists once the gesture
        // commits by calling this again with the default persist option.
        setCameraFov(value, { persist = true } = {}) {
            const previous = this.api.getCameraFov();
            const fov = normalizeCameraFov(value, previous);
            if (this.camera && fov !== previous) {
                this.camera.fov = fov;
                this.camera.updateProjectionMatrix();
                this.grid.modules.emit('camera:fov-changed', { fov });
            }
            if (persist) {
                this.grid.modules.get('core.storage')?.api?.setUserSetting?.('cameraFov', fov);
            }
            return fov;
        },

        // Environment writers use opaque, per-runtime owner tokens. A reset
        // from an older runtime is ignored once a replacement has applied its
        // state, preventing stale async cleanup from erasing the new space's
        // environment.
        applyLighting(ownerToken, value = {}) {
            if (ownerToken === null || ownerToken === undefined
                || !this.hemisphereLight || !this.directionalLight) return false;
            const lighting = normalizeSceneLighting(value);
            this.hemisphereLight.color.set(lighting.hemisphereSkyColor);
            this.hemisphereLight.groundColor.set(lighting.hemisphereGroundColor);
            this.hemisphereLight.intensity = lighting.hemisphereIntensity;
            this.directionalLight.color.set(lighting.directionalColor);
            this.directionalLight.intensity = lighting.directionalIntensity;
            this.directionalLight.position.set(
                lighting.directionalPosition.x,
                lighting.directionalPosition.y,
                lighting.directionalPosition.z
            );
            this._lightingOwner = ownerToken;
            return true;
        },

        resetLighting(ownerToken) {
            if (ownerToken === null || ownerToken === undefined
                || this._lightingOwner !== ownerToken
                || !this.hemisphereLight || !this.directionalLight) return false;
            const lighting = normalizeSceneLighting();
            this.hemisphereLight.color.set(lighting.hemisphereSkyColor);
            this.hemisphereLight.groundColor.set(lighting.hemisphereGroundColor);
            this.hemisphereLight.intensity = lighting.hemisphereIntensity;
            this.directionalLight.color.set(lighting.directionalColor);
            this.directionalLight.intensity = lighting.directionalIntensity;
            this.directionalLight.position.set(
                lighting.directionalPosition.x,
                lighting.directionalPosition.y,
                lighting.directionalPosition.z
            );
            this._lightingOwner = null;
            return true;
        },

        // The scene borrows textures: the caller retains responsibility for
        // disposal. Passing { color } applies a fallback while a texture is
        // loading; the same owner may later replace it with { color, texture }.
        applyBackground(ownerToken, value = {}) {
            if (ownerToken === null || ownerToken === undefined || !this.scene) return false;
            const directTexture = value?.isTexture ? value : null;
            const configuredTexture = value?.texture?.isTexture ? value.texture : null;
            const texture = directTexture || configuredTexture;
            const color = value && typeof value === 'object' && !value.isColor && !value.isTexture
                ? value.color
                : value;
            this.scene.background = texture || new THREE.Color(
                normalizeSceneColor(color, DEFAULT_SCENE_BACKGROUND_COLOR));
            this._backgroundOwner = ownerToken;
            return true;
        },

        resetBackground(ownerToken) {
            if (ownerToken === null || ownerToken === undefined
                || this._backgroundOwner !== ownerToken || !this.scene) return false;
            this.scene.background = new THREE.Color(DEFAULT_SCENE_BACKGROUND_COLOR);
            this._backgroundOwner = null;
            return true;
        },

        // Where the player "is" for presence, avatars, and spatial features:
        // the camera itself in first person, the point the third-person
        // avatar occupies ahead of the camera otherwise.
        getPlayerPose() {
            if (!this.camera) return null;
            const rotation = { y: this.camera.rotation.y };
            if (this.cameraMode !== 'third') {
                const p = this.camera.position;
                return { position: { x: p.x, y: p.y, z: p.z }, rotation };
            }
            const dir = new THREE.Vector3();
            this.camera.getWorldDirection(dir);
            const p = this.camera.position.clone().addScaledVector(dir, this.thirdPersonDistance);
            return { position: { x: p.x, y: p.y, z: p.z }, rotation };
        }
    },

    onWindowResize() {
        if (!this.camera || !this.renderer) return;
        this.camera.aspect = window.innerWidth / window.innerHeight;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(window.innerWidth, window.innerHeight);
    },

    onUpdate(deltaTime) {
        this.handleInput(deltaTime);
        this.updateHover();

        if (this.renderer && this.scene && this.camera) {
            this.renderer.render(this.scene, this.camera);
        }
    },

    updateHover() {
        if (!this._hoverDirty || !this.camera) return;
        this._hoverDirty = false;

        let entityId = null;
        if (this._hoverOnCanvas) {
            // Free look hides the cursor and aims through the crosshair.
            if (this.freeLookActive) {
                this.mouse.set(0, 0);
            } else {
                this.mouse.x = (this._hoverX / window.innerWidth) * 2 - 1;
                this.mouse.y = -(this._hoverY / window.innerHeight) * 2 + 1;
            }
            this.raycaster.setFromCamera(this.mouse, this.camera);

            // Unlike clicks, hover also hits name-tag sprites so mousing
            // over a label reveals its full text.
            const hoverables = [];
            this.scene.traverseVisible((object) => {
                if ((object.isMesh || object.isSprite) && object.userData.entityId) {
                    hoverables.push(object);
                }
            });

            const intersects = this.raycaster.intersectObjects(hoverables, false);
            entityId = intersects.length > 0 ? intersects[0].object.userData.entityId : null;
        }

        if (entityId === this.hoveredEntityId) return;
        if (this.hoveredEntityId) {
            this.grid.modules.emit('entity:hoverend', { entityId: this.hoveredEntityId });
        }
        this.hoveredEntityId = entityId;
        if (entityId) {
            this.grid.modules.emit('entity:hoverstart', { entityId });
        }
    },

    handleInput(deltaTime = 0.016) {
        // Get input module
        if (!this.grid.modules.has('core.input')) return;
        const input = this.grid.modules.get('core.input');

        const keys = input.getKeys();
        const { forward, backward, left, right, up, down, sprint, rotateLeft, rotateRight } = keys;

        // Get camera directions
        const direction = new THREE.Vector3();
        this.camera.getWorldDirection(direction);
        direction.y = 0;
        direction.normalize();

        const rightVec = new THREE.Vector3();
        rightVec.crossVectors(direction, this.camera.up).normalize();

        // Desired direction from input (normalized so diagonals aren't faster)
        const wish = new THREE.Vector3();
        if (forward) wish.add(direction);
        if (backward) wish.sub(direction);
        if (right) wish.add(rightVec);
        if (left) wish.sub(rightVec);
        if (up) wish.y += 1;
        if (down) wish.y -= 1;
        if (wish.lengthSq() > 0) wish.normalize();

        const targetSpeed = this.moveSpeed * (sprint ? this.sprintMultiplier : 1);
        wish.multiplyScalar(targetSpeed);

        // Smooth the velocity toward the target (frame-rate independent);
        // gives gentle acceleration and a short glide on release.
        const smoothing = 1 - Math.exp(-10 * deltaTime);
        this.velocity.lerp(wish, smoothing);

        // Snap tiny residual drift to zero so we settle cleanly.
        if (wish.lengthSq() === 0 && this.velocity.lengthSq() < 0.0004) {
            this.velocity.set(0, 0, 0);
        }

        this.camera.position.addScaledVector(this.velocity, deltaTime);

        if (rotateLeft) this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), this.rotateSpeed * deltaTime);
        if (rotateRight) this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), -this.rotateSpeed * deltaTime);

        // Mouse Look
        const mouseDelta = input.getMouseDelta();
        if (mouseDelta.x !== 0 || mouseDelta.y !== 0) {
            this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), -mouseDelta.x * this.lookSpeed);
            this.camera.rotateX(-mouseDelta.y * this.lookSpeed);
        }

        // Free look (double-click mouse look)
        if (this.freeLookDelta.x !== 0 || this.freeLookDelta.y !== 0) {
            this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), -this.freeLookDelta.x * this.lookSpeed);
            this.camera.rotateX(-this.freeLookDelta.y * this.lookSpeed);
            this.freeLookDelta.x = 0;
            this.freeLookDelta.y = 0;
        }
    },

    onCanvasMouseDown(event) {
        if (event.target !== this.renderer.domElement) return;

        // Right button: arm the menu; it opens on release unless the mouse
        // dragged in between (camera look).
        if (event.button === 2) {
            this.rightDown = { travel: 0, moved: false };
            return;
        }

        // Left button only; other modules use this to start drag-moves.
        if (event.button !== 0) return;

        // Free look: aim through the center crosshair, not the frozen cursor.
        if (this.freeLookActive) {
            this.mouse.set(0, 0);
        } else {
            this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
            this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
        }
        this.raycaster.setFromCamera(this.mouse, this.camera);

        const clickableObjects = [];
        this.scene.traverseVisible((object) => {
            if (object.isMesh && object.userData.entityId) {
                clickableObjects.push(object);
            }
        });

        const screenX = this.freeLookActive ? window.innerWidth / 2 : event.clientX;
        const screenY = this.freeLookActive ? window.innerHeight / 2 : event.clientY;

        const intersects = this.raycaster.intersectObjects(clickableObjects, false);
        if (intersects.length > 0) {
            this.grid.modules.emit('entity:mousedown', {
                entityId: intersects[0].object.userData.entityId,
                object: intersects[0].object,
                point: intersects[0].point,
                screenX,
                screenY,
                alt: event.altKey
            });
        } else if (!this.freeLookActive) {
            // Empty space: modules use this for box selection (which needs
            // a movable cursor, so it's skipped while the pointer is locked).
            this.grid.modules.emit('world:mousedown', {
                screenX: event.clientX,
                screenY: event.clientY,
                shift: event.shiftKey
            });
        }
    },

    onCanvasClick(event) {
        // Ignore if clicking on UI elements
        if (event.target !== this.renderer.domElement) return;

        // Calculate mouse position in normalized device coordinates (-1 to +1)
        if (this.freeLookActive) {
            this.mouse.set(0, 0);
        } else {
            this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
            this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
        }

        // Update the raycaster
        this.raycaster.setFromCamera(this.mouse, this.camera);

        // Get all clickable objects in the scene (skip hidden layers)
        const clickableObjects = [];
        this.scene.traverseVisible((object) => {
            // Only check meshes that have an entity reference
            if (object.isMesh && object.userData.entityId) {
                clickableObjects.push(object);
            }
        });

        // Find intersections
        const intersects = this.raycaster.intersectObjects(clickableObjects, false);

        if (intersects.length > 0) {
            const clickedObject = intersects[0].object;
            const entityId = clickedObject.userData.entityId;

            // Emit click event for other modules to handle
            this.grid.modules.emit('entity:clicked', {
                entityId,
                object: clickedObject,
                point: intersects[0].point,
                screenX: this.freeLookActive ? window.innerWidth / 2 : event.clientX,
                screenY: this.freeLookActive ? window.innerHeight / 2 : event.clientY
            });
        }
    },

    onCanvasDoubleClick(event) {
        if (event.target !== this.renderer.domElement) return;

        // While free look is engaged the real cursor is hidden and frozen;
        // aim through the center crosshair instead of the stale event coords.
        if (this.freeLookActive) {
            this.mouse.set(0, 0);
        } else {
            this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
            this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
        }
        this.raycaster.setFromCamera(this.mouse, this.camera);

        const clickableObjects = [];
        this.scene.traverseVisible((object) => {
            if (object.isMesh && object.userData.entityId) {
                clickableObjects.push(object);
            }
        });

        const intersects = this.raycaster.intersectObjects(clickableObjects, false);
        if (intersects.length > 0) {
            // Triggering an object keeps the lock; the cursor only comes
            // back when a double-click lands on nothing.
            this.grid.modules.emit('entity:dblclicked', {
                entityId: intersects[0].object.userData.entityId,
                object: intersects[0].object,
                point: intersects[0].point,
                screenX: this.freeLookActive ? window.innerWidth / 2 : event.clientX,
                screenY: this.freeLookActive ? window.innerHeight / 2 : event.clientY
            });
            return;
        }

        // Double-click on empty space toggles free look (if enabled).
        if (this.freeLookActive) {
            document.exitPointerLock?.();
        } else if (this.doubleClickMouseLook) {
            this._freeLookRequested = true;
            try {
                this.renderer.domElement.requestPointerLock?.()?.catch?.(() => {
                    this._freeLookRequested = false;
                });
            } catch (e) {
                this._freeLookRequested = false;
            }
        }
    },

    onWindowMouseMove(event) {
        // Defer the hover raycast to the next frame; moving over UI
        // elements clears the hover instead of ray-testing through them.
        this._hoverX = event.clientX;
        this._hoverY = event.clientY;
        this._hoverOnCanvas = event.target === this.renderer.domElement || this.freeLookActive;
        this._hoverDirty = true;

        if (this.freeLookActive) {
            this.freeLookDelta.x += event.movementX || 0;
            this.freeLookDelta.y += event.movementY || 0;
        }

        const rd = this.rightDown;
        if (!rd || rd.moved) return;

        // Use movement deltas rather than client coords: they keep working
        // under pointer lock, where the cursor position freezes.
        rd.travel += Math.hypot(event.movementX || 0, event.movementY || 0);
        if (rd.travel > 5) {
            rd.moved = true;
            // Lock the pointer for the rest of the drag so the camera can
            // turn indefinitely without the cursor hitting the screen edge.
            // Pointer lock can be denied; camera look still works unlocked.
            try {
                this.renderer.domElement.requestPointerLock?.()?.catch?.(() => {});
            } catch (e) { /* ignore */ }
        }
    },

    onWindowMouseUp(event) {
        if (event.button !== 2 || !this.rightDown) return;

        const { moved } = this.rightDown;
        this.rightDown = null;

        // Don't tear down an active free-look session on right-release.
        if (!this.freeLookActive && document.pointerLockElement === this.renderer.domElement) {
            document.exitPointerLock?.();
        }

        // A right-drag was camera look, not a menu request; the menu also
        // shouldn't open when releasing over UI elements. While free look
        // is engaged there's no cursor to use a menu with, so skip it.
        if (moved || this.freeLookActive || event.target !== this.renderer.domElement) return;

        this.onCanvasRightClick(event);
    },

    onCanvasRightClick(event) {
        // Calculate mouse position in normalized device coordinates (-1 to +1)
        this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
        this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;

        // Update the raycaster
        this.raycaster.setFromCamera(this.mouse, this.camera);

        // Get all clickable objects in the scene (skip hidden layers)
        const clickableObjects = [];
        this.scene.traverseVisible((object) => {
            // Only check meshes that have an entity reference
            if (object.isMesh && object.userData.entityId) {
                clickableObjects.push(object);
            }
        });

        // Find intersections
        const intersects = this.raycaster.intersectObjects(clickableObjects, false);

        if (intersects.length > 0) {
            const clickedObject = intersects[0].object;
            const entityId = clickedObject.userData.entityId;

            // Emit right-click event for other modules to handle
            this.grid.modules.emit('entity:rightclicked', {
                entityId,
                object: clickedObject,
                point: intersects[0].point,
                screenX: event.clientX,
                screenY: event.clientY
            });
            return;
        }

        // Nothing hit: project onto the ground plane (y = 0) so modules can
        // offer world actions like spawning at that point.
        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        const point = new THREE.Vector3();
        if (this.raycaster.ray.intersectPlane(groundPlane, point)) {
            this.grid.modules.emit('world:rightclicked', {
                point,
                screenX: event.clientX,
                screenY: event.clientY
            });
        }
    }
};
