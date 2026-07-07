import * as THREE from 'three';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.scene loading...');

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
        this.renderer = new THREE.WebGLRenderer({ antialias: true });

        // Setup
        this.renderer.setSize(window.innerWidth, window.innerHeight);
        this.renderer.setPixelRatio(window.devicePixelRatio);
        document.body.appendChild(this.renderer.domElement);

        this.scene.background = new THREE.Color(0x111111);

        // Grid Helper
        const gridHelper = new THREE.GridHelper(100, 100, 0x444444, 0x222222);
        this.scene.add(gridHelper);

        // Camera default
        this.camera.position.set(0, 5, 10);
        this.camera.lookAt(0, 0, 0);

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

        // Resize handler
        window.addEventListener('resize', this.onWindowResize.bind(this));

        // Right-click menus open on button release, and only when the mouse
        // didn't drag in between (right-drag is camera look).
        this.rightDown = null; // { x, y, moved }

        // Click handler for entity interactions
        this.renderer.domElement.addEventListener('mousedown', this.onCanvasMouseDown.bind(this));
        this.renderer.domElement.addEventListener('click', this.onCanvasClick.bind(this));
        this.renderer.domElement.addEventListener('dblclick', this.onCanvasDoubleClick.bind(this));
        this.renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());
        window.addEventListener('mousemove', this.onWindowMouseMove.bind(this));
        window.addEventListener('mouseup', this.onWindowMouseUp.bind(this));
    },

    onWindowResize() {
        if (!this.camera || !this.renderer) return;
        this.camera.aspect = window.innerWidth / window.innerHeight;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(window.innerWidth, window.innerHeight);
    },

    onUpdate(deltaTime) {
        this.handleInput(deltaTime);

        if (this.renderer && this.scene && this.camera) {
            this.renderer.render(this.scene, this.camera);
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

        this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
        this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
        this.raycaster.setFromCamera(this.mouse, this.camera);

        const clickableObjects = [];
        this.scene.traverseVisible((object) => {
            if (object.isMesh && object.userData.entityId) {
                clickableObjects.push(object);
            }
        });

        const intersects = this.raycaster.intersectObjects(clickableObjects, false);
        if (intersects.length > 0) {
            this.grid.modules.emit('entity:mousedown', {
                entityId: intersects[0].object.userData.entityId,
                object: intersects[0].object,
                point: intersects[0].point,
                screenX: event.clientX,
                screenY: event.clientY
            });
        } else {
            // Empty space: modules use this for box selection.
            this.grid.modules.emit('world:mousedown', {
                screenX: event.clientX,
                screenY: event.clientY
            });
        }
    },

    onCanvasClick(event) {
        // Ignore if clicking on UI elements
        if (event.target !== this.renderer.domElement) return;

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

            // Emit click event for other modules to handle
            this.grid.modules.emit('entity:clicked', {
                entityId,
                object: clickedObject,
                point: intersects[0].point,
                screenX: event.clientX,
                screenY: event.clientY
            });
        }
    },

    onCanvasDoubleClick(event) {
        if (event.target !== this.renderer.domElement) return;

        this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
        this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
        this.raycaster.setFromCamera(this.mouse, this.camera);

        const clickableObjects = [];
        this.scene.traverseVisible((object) => {
            if (object.isMesh && object.userData.entityId) {
                clickableObjects.push(object);
            }
        });

        const intersects = this.raycaster.intersectObjects(clickableObjects, false);
        if (intersects.length > 0) {
            this.grid.modules.emit('entity:dblclicked', {
                entityId: intersects[0].object.userData.entityId,
                object: intersects[0].object,
                point: intersects[0].point,
                screenX: event.clientX,
                screenY: event.clientY
            });
        }
    },

    onWindowMouseMove(event) {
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

        if (document.pointerLockElement === this.renderer.domElement) {
            document.exitPointerLock?.();
        }

        // A right-drag was camera look, not a menu request; the menu also
        // shouldn't open when releasing over UI elements.
        if (moved || event.target !== this.renderer.domElement) return;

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
