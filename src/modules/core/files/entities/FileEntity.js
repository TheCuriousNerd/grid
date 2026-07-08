import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { Entity } from '../../entities/Entity.js';

/**
 * FileEntity - Visual representation of a file in 3D space
 *
 * Visual design varies by file type:
 * - Documents: Slab/tablet form
 * - Images: Actual image as texture
 * - Video: Thumbnail with play indicator
 * - Audio: Waveform visualization
 * - 3D Models: The actual model (scaled)
 * - Code: Syntax highlighted preview
 * - Unknown: Generic cube container
 *
 * States:
 * - local: Solid, full opacity, casts shadow
 * - remote: Translucent, dashed edge, owner indicator
 * - transferring: Filling animation with progress
 * - unavailable: Desaturated, static noise
 */
export class FileEntity extends Entity {
    static type = 'core:file';
    static name = 'File';

    async onCreate() {
        // Files hover-bob by default (toggleable in Properties).
        if (this.data.bob === undefined) this.data.bob = true;

        const mimeType = this.data.mimeType || 'application/octet-stream';

        // 3D model files render the imported model itself once its bytes are
        // parsed; data.showModel toggles model vs placeholder (Properties).
        if (this.is3DModelFile() && this.data.showModel === undefined) {
            this.data.showModel = true;
        }

        // Derive state from whether we actually hold the bytes: entities that
        // arrive via layer sync/persistence carry metadata only, so a
        // serialized 'local' state from the provider must not be trusted.
        const files = this.grid?.modules?.get('core.files');
        const hasBlob = !!files?.api?.getFileBlob?.(this.id);
        const state = hasBlob ? 'local' : 'remote';

        // Create mesh based on file type
        this.mesh = await this.createMeshForType(mimeType);

        // Apply position
        this.mesh.position.copy(this.position);

        // Create name label
        this.nameLabel = this.createNameLabel(this.data.name || 'File');
        this.nameLabel.position.y = -0.4;
        this.mesh.add(this.nameLabel);

        // Owner indicator (for remote files)
        this.ownerIndicator = null;

        // Progress ring (for transfers)
        this.progressRing = null;

        // Update visual state
        this.updateVisualState(state);

        // Bytes may still be held by hash (memory cache or the persistent
        // blob store) — check asynchronously and upgrade the state if so.
        // This runs after the mesh/preview plane exist so the 'local'
        // upgrade path can load the image preview.
        if (!hasBlob && this.data.hash && files?.api?.hasBlobFor) {
            files.api.hasBlobFor(this.data.hash).then((stored) => {
                if (stored && this.mesh) {
                    this.updateVisualState('local');
                }
            }).catch(() => {});
        }

        // Animation state
        this.hoverOffset = Math.random() * Math.PI * 2;
        this.transferProgress = 0;
    }

    async createMeshForType(mimeType) {
        if (mimeType.startsWith('image/')) {
            return this.createImageMesh();
        }
        if (mimeType.startsWith('video/')) {
            return this.createVideoMesh();
        }
        if (mimeType.startsWith('audio/')) {
            return this.createAudioMesh();
        }
        if (mimeType === 'application/pdf') {
            return this.createDocumentMesh(0xff4444); // Red for PDF
        }
        if (this.is3DModelFile()) {
            return this.create3DModelMesh();
        }
        if (mimeType.startsWith('text/') || mimeType === 'application/json') {
            return this.createCodeMesh();
        }
        if (mimeType.includes('word') || mimeType.includes('document')) {
            return this.createDocumentMesh(0x4488ff); // Blue for docs
        }
        if (mimeType.includes('sheet') || mimeType.includes('excel')) {
            return this.createDocumentMesh(0x44cc44); // Green for spreadsheets
        }
        if (mimeType.includes('presentation') || mimeType.includes('powerpoint')) {
            return this.createDocumentMesh(0xff8844); // Orange for presentations
        }
        if (mimeType.includes('zip') || mimeType.includes('tar') || mimeType.includes('rar')) {
            return this.createArchiveMesh();
        }

        return this.createGenericMesh();
    }

    createDocumentMesh(color = 0xffffff) {
        const group = new THREE.Group();

        // Document slab
        const geometry = new THREE.BoxGeometry(0.5, 0.02, 0.7);
        const material = new THREE.MeshStandardMaterial({
            color: 0xf0f0f0,
            roughness: 0.3,
            metalness: 0.1
        });
        const slab = new THREE.Mesh(geometry, material);
        group.add(slab);

        // Colored header bar
        const headerGeometry = new THREE.BoxGeometry(0.48, 0.025, 0.1);
        const headerMaterial = new THREE.MeshStandardMaterial({ color });
        const header = new THREE.Mesh(headerGeometry, headerMaterial);
        header.position.set(0, 0.015, -0.28);
        group.add(header);

        // Text lines (decorative)
        for (let i = 0; i < 4; i++) {
            const lineGeometry = new THREE.BoxGeometry(0.4 - i * 0.05, 0.005, 0.02);
            const lineMaterial = new THREE.MeshStandardMaterial({ color: 0xcccccc });
            const line = new THREE.Mesh(lineGeometry, lineMaterial);
            line.position.set(-0.02 + i * 0.01, 0.015, -0.1 + i * 0.08);
            group.add(line);
        }

        group.position.y = 0.5;
        return group;
    }

    createImageMesh() {
        const group = new THREE.Group();

        // Frame
        const frameGeometry = new THREE.BoxGeometry(0.65, 0.05, 0.5);
        const frameMaterial = new THREE.MeshStandardMaterial({
            color: 0x222222,
            roughness: 0.5
        });
        const frame = new THREE.Mesh(frameGeometry, frameMaterial);
        group.add(frame);

        // Image placeholder (will be replaced with actual image if available)
        const imageGeometry = new THREE.PlaneGeometry(0.55, 0.4);
        const imageMaterial = new THREE.MeshBasicMaterial({
            color: 0x6366f1,
            side: THREE.DoubleSide
        });
        this.imagePlane = new THREE.Mesh(imageGeometry, imageMaterial);
        this.imagePlane.position.y = 0.03;
        this.imagePlane.rotation.x = -Math.PI / 2;
        group.add(this.imagePlane);

        // Try to load actual image
        this._loadImagePreview();

        group.position.y = 0.5;
        return group;
    }

    async _loadImagePreview() {
        const files = this.grid?.modules?.get('core.files');
        if (!files || this._previewLoaded || this._previewLoading) return;

        this._previewLoading = true;
        try {
            // ensureBlob restores bytes from the persistent store after a
            // restart — getFileBlob alone only sees this session's memory.
            // Pass our own metadata so this works even before the entity is
            // registered in the entity registry (mid-onCreate).
            const blob = files.api.ensureBlob
                ? await files.api.ensureBlob(this.id, { hash: this.data.hash, mimeType: this.data.mimeType })
                : files.api.getFileBlob(this.id);
            if (!blob) return;

            const url = URL.createObjectURL(blob);
            const texture = new THREE.TextureLoader().load(url, () => {
                URL.revokeObjectURL(url);
                if (this.imagePlane) {
                    this.imagePlane.material.map = texture;
                    this.imagePlane.material.color.setHex(0xffffff);
                    this.imagePlane.material.needsUpdate = true;
                }
            });
            this._previewLoaded = true;
        } catch (e) {
            console.warn('[FileEntity] Failed to load image preview:', e);
        } finally {
            this._previewLoading = false;
        }
    }

    createVideoMesh() {
        const group = new THREE.Group();

        // Video frame
        const frameGeometry = new THREE.BoxGeometry(0.7, 0.05, 0.45);
        const frameMaterial = new THREE.MeshStandardMaterial({
            color: 0x111111,
            roughness: 0.3
        });
        const frame = new THREE.Mesh(frameGeometry, frameMaterial);
        group.add(frame);

        // Screen
        const screenGeometry = new THREE.PlaneGeometry(0.6, 0.35);
        const screenMaterial = new THREE.MeshBasicMaterial({
            color: 0x1a1a2e,
            side: THREE.DoubleSide
        });
        const screen = new THREE.Mesh(screenGeometry, screenMaterial);
        screen.position.y = 0.03;
        screen.rotation.x = -Math.PI / 2;
        group.add(screen);

        // Play button triangle
        const playShape = new THREE.Shape();
        playShape.moveTo(-0.05, -0.06);
        playShape.lineTo(-0.05, 0.06);
        playShape.lineTo(0.07, 0);
        playShape.lineTo(-0.05, -0.06);

        const playGeometry = new THREE.ShapeGeometry(playShape);
        const playMaterial = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.8
        });
        const playButton = new THREE.Mesh(playGeometry, playMaterial);
        playButton.position.y = 0.04;
        playButton.rotation.x = -Math.PI / 2;
        group.add(playButton);

        group.position.y = 0.5;
        return group;
    }

    createAudioMesh() {
        const group = new THREE.Group();

        // Base plate
        const baseGeometry = new THREE.CylinderGeometry(0.25, 0.25, 0.03, 32);
        const baseMaterial = new THREE.MeshStandardMaterial({
            color: 0x222222,
            roughness: 0.3
        });
        const base = new THREE.Mesh(baseGeometry, baseMaterial);
        group.add(base);

        // Waveform bars
        const barCount = 12;
        for (let i = 0; i < barCount; i++) {
            const angle = (i / barCount) * Math.PI * 2;
            const height = 0.05 + Math.random() * 0.15;

            const barGeometry = new THREE.BoxGeometry(0.02, height, 0.02);
            const barMaterial = new THREE.MeshStandardMaterial({
                color: 0x00e676,
                emissive: 0x00e676,
                emissiveIntensity: 0.3
            });
            const bar = new THREE.Mesh(barGeometry, barMaterial);
            bar.position.x = Math.cos(angle) * 0.15;
            bar.position.z = Math.sin(angle) * 0.15;
            bar.position.y = height / 2 + 0.02;
            group.add(bar);
        }

        // Music note icon
        const noteGeometry = new THREE.SphereGeometry(0.04, 16, 16);
        const noteMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff });
        const note = new THREE.Mesh(noteGeometry, noteMaterial);
        note.position.y = 0.25;
        group.add(note);

        group.position.y = 0.5;
        return group;
    }

    is3DModelFile() {
        const mimeType = (this.data.mimeType || '').toLowerCase();
        const name = (this.data.name || '').toLowerCase();
        return ['glb', 'gltf', 'obj', 'stl', 'ply', 'fbx'].some((ext) =>
            mimeType.includes(ext) || name.endsWith(`.${ext}`));
    }

    create3DModelMesh() {
        const group = new THREE.Group();

        // Placeholder icon: shown until the real model bytes are parsed, and
        // whenever the Properties "Show model" toggle is off.
        this.placeholderGroup = new THREE.Group();

        // Placeholder cube that rotates
        const geometry = new THREE.IcosahedronGeometry(0.2, 0);
        const material = new THREE.MeshStandardMaterial({
            color: 0x9966ff,
            roughness: 0.3,
            metalness: 0.7,
            wireframe: true
        });
        this.modelPreview = new THREE.Mesh(geometry, material);
        this.placeholderGroup.add(this.modelPreview);

        // Solid inner
        const innerGeometry = new THREE.IcosahedronGeometry(0.18, 0);
        const innerMaterial = new THREE.MeshStandardMaterial({
            color: 0x6633cc,
            roughness: 0.5,
            metalness: 0.5
        });
        const inner = new THREE.Mesh(innerGeometry, innerMaterial);
        this.placeholderGroup.add(inner);

        group.add(this.placeholderGroup);

        // The imported model is parsed asynchronously into this group.
        this.modelGroup = new THREE.Group();
        group.add(this.modelGroup);

        this._load3DModelPreview();

        group.position.y = 0.5;
        return group;
    }

    async _load3DModelPreview() {
        const files = this.grid?.modules?.get('core.files');
        if (!files || this._modelLoaded || this._modelLoading) return;

        this._modelLoading = true;
        try {
            // ensureBlob restores bytes from the persistent store after a
            // restart (see _loadImagePreview).
            const blob = files.api.ensureBlob
                ? await files.api.ensureBlob(this.id, { hash: this.data.hash, mimeType: this.data.mimeType })
                : files.api.getFileBlob(this.id);
            if (!blob || !this.modelGroup) return;

            const model = await this._parseModelBlob(blob);
            if (!model || !this.modelGroup) return;

            // Normalize to icon scale: fit inside ~0.6 units, centered on the
            // group origin (users can scale up via Properties).
            const box = new THREE.Box3().setFromObject(model);
            const size = box.getSize(new THREE.Vector3());
            const maxDim = Math.max(size.x, size.y, size.z);
            if (maxDim > 0) model.scale.setScalar(0.6 / maxDim);
            box.setFromObject(model);
            model.position.sub(box.getCenter(new THREE.Vector3()));

            // The model arrives after spawn-time entityId tagging ran, so
            // tag its meshes here or the scene raycaster won't see them.
            model.traverse((object) => {
                if (object.isMesh && !object.userData.entityId) {
                    object.userData.entityId = this.id;
                }
            });
            this.modelGroup.add(model);

            // Invisible box over the model's bounds so clicks register
            // anywhere on the object, not just where thin geometry happens
            // to be under the cursor. material.visible=false skips rendering
            // but keeps the mesh raycastable (unlike Object3D.visible).
            box.getSize(size);
            const hitProxy = new THREE.Mesh(
                new THREE.BoxGeometry(size.x, size.y, size.z),
                new THREE.MeshBasicMaterial({ visible: false })
            );
            hitProxy.userData.entityId = this.id;
            this.modelGroup.add(hitProxy);

            this._modelLoaded = true;
            this.applyModelVisibility();
        } catch (e) {
            console.warn('[FileEntity] Failed to load 3D model preview:', e);
        } finally {
            this._modelLoading = false;
        }
    }

    async _parseModelBlob(blob) {
        const name = (this.data.name || '').toLowerCase();
        const mimeType = (this.data.mimeType || '').toLowerCase();
        const is = (ext) => name.endsWith(`.${ext}`) || mimeType.includes(ext);

        if (is('obj')) {
            return new OBJLoader().parse(await blob.text());
        }
        if (is('stl')) {
            return this._meshFromGeometry(new STLLoader().parse(await blob.arrayBuffer()));
        }
        if (is('ply')) {
            return this._meshFromGeometry(new PLYLoader().parse(await blob.arrayBuffer()));
        }
        if (is('fbx')) {
            return new FBXLoader().parse(await blob.arrayBuffer(), '');
        }

        // glb (binary) and gltf (JSON) both go through GLTFLoader
        const url = URL.createObjectURL(blob);
        try {
            const gltf = await new Promise((resolve, reject) =>
                new GLTFLoader().load(url, resolve, undefined, reject));
            return gltf.scene;
        } finally {
            URL.revokeObjectURL(url);
        }
    }

    // STL/PLY parse to raw geometry with no material or scene graph; wrap in
    // a lit mesh (keeping vertex colors when the file provides them).
    _meshFromGeometry(geometry) {
        if (!geometry.attributes.normal) geometry.computeVertexNormals();
        const material = new THREE.MeshStandardMaterial({
            color: 0xb8bcc8,
            roughness: 0.6,
            metalness: 0.2,
            vertexColors: !!geometry.attributes.color
        });
        return new THREE.Mesh(geometry, material);
    }

    // Show the imported model when it's loaded and data.showModel isn't
    // switched off; otherwise fall back to the placeholder icon.
    applyModelVisibility() {
        const showModel = this._modelLoaded && this.data.showModel !== false;
        if (this.modelGroup) this.modelGroup.visible = showModel;
        if (this.placeholderGroup) this.placeholderGroup.visible = !showModel;
    }

    createCodeMesh() {
        const group = new THREE.Group();

        // Terminal-like box
        const geometry = new THREE.BoxGeometry(0.6, 0.4, 0.05);
        const material = new THREE.MeshStandardMaterial({
            color: 0x1e1e2e,
            roughness: 0.8
        });
        const terminal = new THREE.Mesh(geometry, material);
        group.add(terminal);

        // Code lines (decorative)
        const colors = [0x89b4fa, 0xa6e3a1, 0xf9e2af, 0xf38ba8];
        for (let i = 0; i < 5; i++) {
            const lineWidth = 0.1 + Math.random() * 0.35;
            const lineGeometry = new THREE.BoxGeometry(lineWidth, 0.015, 0.01);
            const lineMaterial = new THREE.MeshBasicMaterial({
                color: colors[i % colors.length]
            });
            const line = new THREE.Mesh(lineGeometry, lineMaterial);
            line.position.set(-0.2 + (lineWidth / 2), 0.14 - i * 0.06, 0.03);
            group.add(line);
        }

        // Bracket decorations
        const bracketMaterial = new THREE.MeshBasicMaterial({ color: 0xcdd6f4 });

        group.position.y = 0.5;
        group.rotation.x = -Math.PI / 6; // Slight tilt
        return group;
    }

    createArchiveMesh() {
        const group = new THREE.Group();

        // Box shape
        const geometry = new THREE.BoxGeometry(0.4, 0.3, 0.4);
        const material = new THREE.MeshStandardMaterial({
            color: 0x8b5a2b,
            roughness: 0.7
        });
        const box = new THREE.Mesh(geometry, material);
        group.add(box);

        // Zipper/stripe
        const stripeGeometry = new THREE.BoxGeometry(0.05, 0.32, 0.42);
        const stripeMaterial = new THREE.MeshStandardMaterial({
            color: 0xffd700,
            metalness: 0.8
        });
        const stripe = new THREE.Mesh(stripeGeometry, stripeMaterial);
        stripe.position.x = 0.1;
        group.add(stripe);

        group.position.y = 0.5;
        return group;
    }

    createGenericMesh() {
        const group = new THREE.Group();

        // Simple cube with file icon styling
        const geometry = new THREE.BoxGeometry(0.35, 0.45, 0.05);
        const material = new THREE.MeshStandardMaterial({
            color: 0x64748b,
            roughness: 0.5
        });
        const cube = new THREE.Mesh(geometry, material);
        group.add(cube);

        // Corner fold
        const foldShape = new THREE.Shape();
        foldShape.moveTo(0, 0);
        foldShape.lineTo(0.1, 0);
        foldShape.lineTo(0, 0.1);
        foldShape.lineTo(0, 0);

        const foldGeometry = new THREE.ShapeGeometry(foldShape);
        const foldMaterial = new THREE.MeshStandardMaterial({
            color: 0x94a3b8,
            side: THREE.DoubleSide
        });
        const fold = new THREE.Mesh(foldGeometry, foldMaterial);
        fold.position.set(0.075, 0.125, 0.026);
        group.add(fold);

        group.position.y = 0.5;
        return group;
    }

    createNameLabel(name) {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        canvas.width = 256;
        canvas.height = 64;

        context.fillStyle = 'rgba(0, 0, 0, 0)';
        context.fillRect(0, 0, canvas.width, canvas.height);

        context.font = '20px Inter, sans-serif';
        context.fillStyle = 'white';
        context.textAlign = 'center';
        context.textBaseline = 'middle';

        // Truncate long names
        let displayName = name;
        if (displayName.length > 20) {
            displayName = displayName.slice(0, 17) + '...';
        }
        context.fillText(displayName, canvas.width / 2, canvas.height / 2);

        const texture = new THREE.CanvasTexture(canvas);
        const material = new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
            depthTest: false
        });

        const sprite = new THREE.Sprite(material);
        sprite.scale.set(0.6, 0.15, 1);
        return sprite;
    }

    updateVisualState(state) {
        this.data.state = state;

        const mainMesh = this.mesh.children[0];
        if (!mainMesh) return;

        switch (state) {
            case 'local':
                this._setMeshOpacity(1.0);
                this.mesh.castShadow = true;
                this._removeOwnerIndicator();
                this._removeProgressRing();
                // Bytes just became available (store restore or completed
                // transfer) — load the image preview if it never rendered.
                if (this.imagePlane && !this._previewLoaded) {
                    this._loadImagePreview();
                }
                // Same for 3D model files: parse the real model now.
                if (this.modelGroup && !this._modelLoaded) {
                    this._load3DModelPreview();
                }
                break;

            case 'remote':
                this._setMeshOpacity(0.6);
                this.mesh.castShadow = false;
                this._showOwnerIndicator();
                this._removeProgressRing();
                break;

            case 'transferring':
                this._setMeshOpacity(0.7);
                this.mesh.castShadow = false;
                this._showProgressRing();
                break;

            case 'unavailable':
                this._setMeshOpacity(0.3);
                this.mesh.castShadow = false;
                this._setMeshGrayscale(true);
                break;
        }
    }

    _setMeshOpacity(opacity) {
        this.mesh.traverse((child) => {
            if (child.material) {
                // Remember the material's own transparency so full opacity
                // restores it (imported model materials may rely on it).
                if (child.material.userData._origTransparent === undefined) {
                    child.material.userData._origTransparent = child.material.transparent;
                }
                child.material.transparent =
                    opacity < 1 || child.material.userData._origTransparent;
                child.material.opacity = opacity;
            }
        });
    }

    _setMeshGrayscale(grayscale) {
        this.mesh.traverse((child) => {
            if (child.material && child.material.color) {
                if (grayscale) {
                    const color = child.material.color;
                    const gray = (color.r + color.g + color.b) / 3;
                    child.material.color.setRGB(gray, gray, gray);
                }
            }
        });
    }

    _showOwnerIndicator() {
        if (this.ownerIndicator) return;

        const geometry = new THREE.SphereGeometry(0.03, 16, 16);
        const material = new THREE.MeshBasicMaterial({
            color: 0x6366f1
        });
        this.ownerIndicator = new THREE.Mesh(geometry, material);
        this.ownerIndicator.position.set(0.35, -0.3, 0);
        this.mesh.add(this.ownerIndicator);
    }

    _removeOwnerIndicator() {
        if (this.ownerIndicator) {
            this.mesh.remove(this.ownerIndicator);
            this.ownerIndicator.geometry.dispose();
            this.ownerIndicator.material.dispose();
            this.ownerIndicator = null;
        }
    }

    _showProgressRing() {
        if (this.progressRing) return;

        const geometry = new THREE.RingGeometry(0.35, 0.4, 32);
        const material = new THREE.MeshBasicMaterial({
            color: 0x00e676,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.8
        });
        this.progressRing = new THREE.Mesh(geometry, material);
        this.progressRing.rotation.x = -Math.PI / 2;
        this.progressRing.position.y = 0.01;
        this.mesh.add(this.progressRing);
    }

    _removeProgressRing() {
        if (this.progressRing) {
            this.mesh.remove(this.progressRing);
            this.progressRing.geometry.dispose();
            this.progressRing.material.dispose();
            this.progressRing = null;
        }
    }

    setTransferProgress(progress) {
        this.transferProgress = Math.max(0, Math.min(1, progress));
        // Update progress ring arc
        if (this.progressRing) {
            const angle = this.transferProgress * Math.PI * 2;
            this.progressRing.geometry.dispose();
            this.progressRing.geometry = new THREE.RingGeometry(0.35, 0.4, 32, 1, 0, angle);
        }
    }

    onUpdate(deltaTime) {
        super.onUpdate(deltaTime); // handles the bob (data.bob)

        // Rotate 3D model preview
        if (this.modelPreview) {
            this.modelPreview.rotation.y += deltaTime * 0.5;
        }

        // Billboard name label
        const scene = this.grid?.modules?.get('core.scene');
        if (scene?.camera && this.nameLabel) {
            this.nameLabel.lookAt(scene.camera.position);
        }
    }

    onInteract(event) {
        if (event.type === 'dblclick') {
            const state = this.data.state;
            if (state === 'local') {
                this.open();
            } else if (state === 'remote' || state === 'unavailable') {
                // 'unavailable' is retryable — the provider may have come back online.
                this.requestTransfer();
            }
        }
    }

    async open() {
        const files = this.grid?.modules?.get('core.files');
        const meta = { hash: this.data.hash, mimeType: this.data.mimeType };
        // ensureBlob also fixes the MIME type on blobs restored from the
        // store, so browsers preview inline instead of downloading.
        let blob = await files?.api?.ensureBlob?.(this.id, meta);

        if (!blob) {
            // Bytes not held locally — fetch from the provider. Network
            // transfers finish later (open again once downloaded).
            await this.requestTransfer();
            blob = await files?.api?.ensureBlob?.(this.id, meta);
        }

        if (blob) {
            const url = URL.createObjectURL(blob);
            window.open(url, '_blank');
        }
    }

    async requestTransfer() {
        const files = this.grid?.modules?.get('core.files');
        const owner = this.data.owner;

        if (files && owner) {
            return await files.api.requestTransfer(this.id, owner);
        }
        return null;
    }

    onDestroy() {
        // Clean up file reference
        const files = this.grid?.modules?.get('core.files');
        if (files) {
            files.api.removeFile(this.id);
        }

        super.onDestroy();
    }
}
