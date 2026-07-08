import * as THREE from 'three';
import { Entity } from '../../entities/Entity.js';

/**
 * DirectoryEntity - Visual representation of a folder in 3D space
 *
 * Visual design:
 * - Folder icon shape when collapsed
 * - Expands to show children in a grid layout
 * - Platform/container style when expanded
 *
 * States:
 * - collapsed: Folder icon, compact
 * - expanded: Platform with children arranged on it
 */
export class DirectoryEntity extends Entity {
    static type = 'core:directory';
    static name = 'Directory';

    async onCreate() {
        // Directories hover-bob by default (toggleable in Properties).
        if (this.data.bob === undefined) this.data.bob = true;

        this.expanded = this.data.expanded || false;
        this.children = []; // Array of { name, isDirectory, path }
        this.childEntities = []; // Spawned entity IDs

        // Create folder mesh
        this.mesh = this.createFolderMesh();
        this.mesh.position.copy(this.position);

        // Create name label
        this.nameLabel = this.createNameLabel(this.data.name || 'Folder');
        this.nameLabel.position.y = -0.35;
        this.mesh.add(this.nameLabel);

        // Child container (for expanded state)
        this.childContainer = new THREE.Group();
        this.childContainer.visible = false;
        this.mesh.add(this.childContainer);

        // Animation state
        this.hoverOffset = Math.random() * Math.PI * 2;
        this.expandProgress = 0;
    }

    createFolderMesh() {
        const group = new THREE.Group();
        const color = new THREE.Color(this.data.color || 0xffc107);

        // Folder back
        const backGeometry = new THREE.BoxGeometry(0.6, 0.4, 0.05);
        const backMaterial = new THREE.MeshStandardMaterial({
            color: color,
            roughness: 0.5
        });
        const back = new THREE.Mesh(backGeometry, backMaterial);
        back.position.z = -0.03;
        group.add(back);

        // Folder tab
        const tabShape = new THREE.Shape();
        tabShape.moveTo(-0.3, 0.2);
        tabShape.lineTo(-0.3, 0.28);
        tabShape.lineTo(-0.1, 0.28);
        tabShape.lineTo(-0.05, 0.2);
        tabShape.lineTo(-0.3, 0.2);

        const tabGeometry = new THREE.ShapeGeometry(tabShape);
        const tabMaterial = new THREE.MeshStandardMaterial({
            color: color,
            side: THREE.DoubleSide
        });
        const tab = new THREE.Mesh(tabGeometry, tabMaterial);
        tab.position.z = -0.03;
        group.add(tab);

        // Folder front (slightly in front)
        const frontGeometry = new THREE.BoxGeometry(0.6, 0.35, 0.03);
        const frontMaterial = new THREE.MeshStandardMaterial({
            color: color.clone().multiplyScalar(1.1),
            roughness: 0.4
        });
        const front = new THREE.Mesh(frontGeometry, frontMaterial);
        front.position.set(0, -0.025, 0.02);
        group.add(front);

        // Item count indicator
        this.countLabel = this.createCountLabel(this.children.length);
        this.countLabel.position.set(0.2, -0.1, 0.04);
        group.add(this.countLabel);

        group.position.y = 0.5;

        // Store references for animation
        this.folderGroup = group;
        this.folderBack = back;
        this.folderFront = front;

        return group;
    }

    createNameLabel(name) {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        canvas.width = 256;
        canvas.height = 64;

        context.fillStyle = 'rgba(0, 0, 0, 0)';
        context.fillRect(0, 0, canvas.width, canvas.height);

        context.font = 'bold 22px Inter, sans-serif';
        context.fillStyle = 'white';
        context.textAlign = 'center';
        context.textBaseline = 'middle';

        let displayName = name;
        if (displayName.length > 18) {
            displayName = displayName.slice(0, 15) + '...';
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

    createCountLabel(count) {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        canvas.width = 64;
        canvas.height = 64;

        context.fillStyle = 'rgba(0, 0, 0, 0)';
        context.fillRect(0, 0, canvas.width, canvas.height);

        context.font = 'bold 24px Inter, sans-serif';
        context.fillStyle = 'rgba(255, 255, 255, 0.8)';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(count.toString(), canvas.width / 2, canvas.height / 2);

        const texture = new THREE.CanvasTexture(canvas);
        const material = new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
            depthTest: false
        });

        const sprite = new THREE.Sprite(material);
        sprite.scale.set(0.15, 0.15, 1);
        return sprite;
    }

    updateCountLabel() {
        if (this.countLabel) {
            this.mesh.remove(this.countLabel);
            this.countLabel.material.map.dispose();
            this.countLabel.material.dispose();
        }
        this.countLabel = this.createCountLabel(this.children.length);
        this.countLabel.position.set(0.2, -0.1, 0.04);
        this.folderGroup.add(this.countLabel);
    }

    setChildren(children) {
        this.children = children || [];
        this.updateCountLabel();
    }

    onInteract(event) {
        if (event.type === 'dblclick') {
            this.toggleExpanded();
        }
    }

    toggleExpanded() {
        this.expanded = !this.expanded;

        if (this.expanded) {
            this.expand();
        } else {
            this.collapse();
        }
    }

    async expand() {
        if (this.children.length === 0) {
            console.log('[DirectoryEntity] No children to expand');
            return;
        }

        // Show child container
        this.childContainer.visible = true;

        // Create platform base
        if (!this.platform) {
            const platformSize = Math.ceil(Math.sqrt(this.children.length)) * 1.2 + 0.5;
            const platformGeometry = new THREE.BoxGeometry(platformSize, 0.05, platformSize);
            const platformMaterial = new THREE.MeshStandardMaterial({
                color: 0x2a2a3e,
                roughness: 0.7,
                transparent: true,
                opacity: 0.8
            });
            this.platform = new THREE.Mesh(platformGeometry, platformMaterial);
            this.platform.position.y = -0.3;
            this.childContainer.add(this.platform);

            // Grid lines on platform
            const gridHelper = new THREE.GridHelper(platformSize - 0.2, Math.ceil(platformSize), 0x3a3a4e, 0x3a3a4e);
            gridHelper.position.y = -0.27;
            this.childContainer.add(gridHelper);
        }

        // Spawn child entities
        await this.spawnChildren();

        this._emit('expanded', { id: this.id, name: this.data.name });
    }

    collapse() {
        // Hide child container
        this.childContainer.visible = false;

        // Remove spawned child entities
        this.despawnChildren();

        this._emit('collapsed', { id: this.id, name: this.data.name });
    }

    async spawnChildren() {
        const entities = this.grid?.modules?.get('core.entities');
        const files = this.grid?.modules?.get('core.files');
        if (!entities) return;

        const cols = Math.ceil(Math.sqrt(this.children.length));

        for (let i = 0; i < this.children.length; i++) {
            const child = this.children[i];
            const col = i % cols;
            const row = Math.floor(i / cols);

            const localPos = {
                x: (col - (cols - 1) / 2) * 1.0,
                y: 0.3,
                z: (row - (Math.ceil(this.children.length / cols) - 1) / 2) * 1.0
            };

            try {
                let entity;
                if (child.isDirectory) {
                    entity = await entities.api.spawn('core:directory', {
                        position: {
                            x: this.position.x + localPos.x,
                            y: this.position.y + localPos.y,
                            z: this.position.z + localPos.z
                        },
                        name: child.name,
                        path: child.path,
                        expanded: false
                    });
                } else {
                    // For files in directories, we create placeholder file entities
                    entity = await entities.api.spawn('core:file', {
                        position: {
                            x: this.position.x + localPos.x,
                            y: this.position.y + localPos.y,
                            z: this.position.z + localPos.z
                        },
                        name: child.name,
                        path: child.path,
                        mimeType: this._getMimeType(child.name),
                        state: 'local'
                    });
                }

                if (entity) {
                    this.childEntities.push(entity.id);
                }
            } catch (e) {
                console.warn('[DirectoryEntity] Failed to spawn child:', e);
            }
        }
    }

    despawnChildren() {
        const entities = this.grid?.modules?.get('core.entities');
        if (!entities) return;

        for (const entityId of this.childEntities) {
            entities.api.remove(entityId);
        }
        this.childEntities = [];
    }

    _getMimeType(filename) {
        const ext = filename.split('.').pop()?.toLowerCase();
        const mimeTypes = {
            'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'png': 'image/png',
            'gif': 'image/gif', 'webp': 'image/webp', 'svg': 'image/svg+xml',
            'mp4': 'video/mp4', 'webm': 'video/webm', 'mov': 'video/quicktime',
            'mp3': 'audio/mpeg', 'wav': 'audio/wav', 'ogg': 'audio/ogg',
            'pdf': 'application/pdf', 'doc': 'application/msword',
            'txt': 'text/plain', 'md': 'text/markdown',
            'js': 'text/javascript', 'ts': 'text/typescript',
            'py': 'text/x-python', 'json': 'application/json',
            'glb': 'model/gltf-binary', 'gltf': 'model/gltf+json',
            'zip': 'application/zip', 'tar': 'application/x-tar'
        };
        return mimeTypes[ext] || 'application/octet-stream';
    }

    _emit(event, data) {
        this.grid?.modules?.emit(`directory:${event}`, data);
    }

    onUpdate(deltaTime) {
        super.onUpdate(deltaTime); // handles the bob (data.bob)

        // Billboard name label
        const scene = this.grid?.modules?.get('core.scene');
        if (scene?.camera && this.nameLabel) {
            this.nameLabel.lookAt(scene.camera.position);
        }

        // Expand/collapse animation
        if (this.expanded && this.expandProgress < 1) {
            this.expandProgress = Math.min(1, this.expandProgress + deltaTime * 3);
            this._updateExpandAnimation();
        } else if (!this.expanded && this.expandProgress > 0) {
            this.expandProgress = Math.max(0, this.expandProgress - deltaTime * 3);
            this._updateExpandAnimation();
        }
    }

    _updateExpandAnimation() {
        // Folder opens up when expanded
        if (this.folderFront) {
            this.folderFront.rotation.x = -this.expandProgress * Math.PI * 0.3;
            this.folderFront.position.y = -0.025 + this.expandProgress * 0.1;
        }

        // Scale platform
        if (this.platform) {
            this.platform.scale.setScalar(this.expandProgress);
        }
    }

    onDestroy() {
        // Despawn all children
        this.despawnChildren();

        // Remove platform
        if (this.platform) {
            this.childContainer.remove(this.platform);
            this.platform.geometry.dispose();
            this.platform.material.dispose();
        }

        super.onDestroy();
    }
}
