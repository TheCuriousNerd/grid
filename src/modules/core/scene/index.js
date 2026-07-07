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

        // Movement state
        this.moveSpeed = 0.1;

        // Raycaster for click detection
        this.raycaster = new THREE.Raycaster();
        this.mouse = new THREE.Vector2();

        // Resize handler
        window.addEventListener('resize', this.onWindowResize.bind(this));

        // Click handler for entity interactions
        this.renderer.domElement.addEventListener('click', this.onCanvasClick.bind(this));
        this.renderer.domElement.addEventListener('dblclick', this.onCanvasDoubleClick.bind(this));
        this.renderer.domElement.addEventListener('contextmenu', this.onCanvasRightClick.bind(this));
    },

    onWindowResize() {
        if (!this.camera || !this.renderer) return;
        this.camera.aspect = window.innerWidth / window.innerHeight;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(window.innerWidth, window.innerHeight);
    },

    onUpdate(deltaTime) {
        this.handleInput();

        if (this.renderer && this.scene && this.camera) {
            this.renderer.render(this.scene, this.camera);
        }
    },

    handleInput() {
        // Get input module
        if (!this.grid.modules.has('core.input')) return;
        const input = this.grid.modules.get('core.input');

        const keys = input.getKeys();
        const { forward, backward, left, right, up, down, rotateLeft, rotateRight } = keys;

        const speed = this.moveSpeed;
        const rotateSpeed = 0.02;

        // Get camera directions
        const direction = new THREE.Vector3();
        this.camera.getWorldDirection(direction);
        direction.y = 0;
        direction.normalize();

        const rightVec = new THREE.Vector3();
        rightVec.crossVectors(direction, this.camera.up).normalize();

        if (forward) this.camera.position.addScaledVector(direction, speed);
        if (backward) this.camera.position.addScaledVector(direction, -speed);
        if (left) this.camera.position.addScaledVector(rightVec, -speed);
        if (right) this.camera.position.addScaledVector(rightVec, speed);
        if (up) this.camera.position.y += speed;
        if (down) this.camera.position.y -= speed;

        if (rotateLeft) this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), rotateSpeed);
        if (rotateRight) this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), -rotateSpeed);

        // Mouse Look
        const mouseDelta = input.getMouseDelta();
        if (mouseDelta.x !== 0 || mouseDelta.y !== 0) {
            const lookSpeed = 0.002;
            this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), -mouseDelta.x * lookSpeed);
            this.camera.rotateX(-mouseDelta.y * lookSpeed);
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

    onCanvasRightClick(event) {
        event.preventDefault(); // Prevent default context menu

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
