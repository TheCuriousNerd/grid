import * as THREE from 'three';
import { InputController } from '../input/InputController.js';

export class Engine {
    constructor() {
        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
        this.renderer = new THREE.WebGLRenderer({ antialias: true });
        this.input = new InputController();
        this.moveSpeed = 0.1;

        this.init();
    }

    init() {
        this.renderer.setSize(window.innerWidth, window.innerHeight);
        this.renderer.setPixelRatio(window.devicePixelRatio);
        document.body.appendChild(this.renderer.domElement);

        // Basic setup
        this.scene.background = new THREE.Color(0x111111);

        // Grid Helper
        const gridHelper = new THREE.GridHelper(100, 100, 0x444444, 0x222222);
        this.scene.add(gridHelper);

        // Camera position
        this.camera.position.set(0, 5, 10);
        this.camera.lookAt(0, 0, 0);

        // Resize handler
        window.addEventListener('resize', this.onWindowResize.bind(this));

        // Start loop
        this.animate();
    }

    onWindowResize() {
        this.camera.aspect = window.innerWidth / window.innerHeight;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(window.innerWidth, window.innerHeight);
    }

    animate() {
        requestAnimationFrame(this.animate.bind(this));

        this.handleInput();

        this.renderer.render(this.scene, this.camera);
    }

    handleInput() {
        const { forward, backward, left, right, up, down, rotateLeft, rotateRight } = this.input.keys;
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
        const mouseDelta = this.input.getMouseDelta();
        if (mouseDelta.x !== 0 || mouseDelta.y !== 0) {
            const lookSpeed = 0.002;
            this.camera.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), -mouseDelta.x * lookSpeed);
            this.camera.rotateX(-mouseDelta.y * lookSpeed);
        }
    }
}
