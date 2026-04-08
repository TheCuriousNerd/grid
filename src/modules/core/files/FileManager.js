export class FileManager {
    constructor(grid) {
        this.grid = grid;
        this.files = new Map(); // fileId -> file metadata
        this.transfers = new Map(); // transferId -> transfer state
        this.eventListeners = new Map();
    }

    async init() {
        this._setupDragDrop();
        console.log('[Files] Initialized');
    }

    _setupDragDrop() {
        // Set up drag and drop on the document
        document.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            this._showDropZone(e);
        });

        document.addEventListener('dragleave', (e) => {
            // Only hide if leaving the window
            if (e.relatedTarget === null) {
                this._hideDropZone();
            }
        });

        document.addEventListener('drop', async (e) => {
            e.preventDefault();
            this._hideDropZone();
            await this._handleDrop(e);
        });
    }

    _showDropZone(e) {
        if (!this.dropZone) {
            this.dropZone = document.createElement('div');
            this.dropZone.id = 'file-drop-zone';
            this.dropZone.innerHTML = `
                <div class="drop-zone-content">
                    <div class="drop-zone-icon">📁</div>
                    <div class="drop-zone-text">Drop files here</div>
                </div>
            `;
            this._injectDropZoneStyles();
            document.body.appendChild(this.dropZone);
        }
        this.dropZone.classList.add('visible');
    }

    _hideDropZone() {
        if (this.dropZone) {
            this.dropZone.classList.remove('visible');
        }
    }

    _injectDropZoneStyles() {
        if (document.getElementById('file-drop-zone-styles')) return;

        const style = document.createElement('style');
        style.id = 'file-drop-zone-styles';
        style.textContent = `
            #file-drop-zone {
                position: fixed;
                top: 0;
                left: 0;
                right: 0;
                bottom: 0;
                background: rgba(10, 10, 15, 0.85);
                display: flex;
                align-items: center;
                justify-content: center;
                z-index: 99999;
                opacity: 0;
                pointer-events: none;
                transition: opacity 0.2s ease;
            }

            #file-drop-zone.visible {
                opacity: 1;
                pointer-events: auto;
            }

            .drop-zone-content {
                text-align: center;
                padding: 60px;
                border: 3px dashed rgba(99, 102, 241, 0.5);
                border-radius: 24px;
                background: rgba(99, 102, 241, 0.1);
            }

            .drop-zone-icon {
                font-size: 64px;
                margin-bottom: 16px;
            }

            .drop-zone-text {
                font-size: 24px;
                color: rgba(255, 255, 255, 0.8);
                font-family: 'Inter', sans-serif;
            }
        `;
        document.head.appendChild(style);
    }

    async _handleDrop(e) {
        const items = e.dataTransfer.items;
        if (!items || items.length === 0) return;

        // Get drop position in 3D space
        const dropPosition = await this._getDropPosition(e.clientX, e.clientY);

        const files = [];
        const directories = [];

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind !== 'file') continue;

            const entry = item.webkitGetAsEntry?.();
            if (entry) {
                if (entry.isDirectory) {
                    directories.push({ entry, position: this._offsetPosition(dropPosition, i) });
                } else {
                    const file = item.getAsFile();
                    if (file) {
                        files.push({ file, position: this._offsetPosition(dropPosition, i) });
                    }
                }
            } else {
                const file = item.getAsFile();
                if (file) {
                    files.push({ file, position: this._offsetPosition(dropPosition, i) });
                }
            }
        }

        // Spawn file entities
        for (const { file, position } of files) {
            await this.spawnFileEntity(file, position);
        }

        // Spawn directory entities
        for (const { entry, position } of directories) {
            await this.spawnDirectoryEntity(entry, position);
        }

        this._emit('files-dropped', { fileCount: files.length, directoryCount: directories.length });
    }

    async _getDropPosition(clientX, clientY) {
        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera || !scene?.renderer) {
            return { x: 0, y: 1, z: -3 };
        }

        // Raycast from mouse position to find ground plane
        const rect = scene.renderer.domElement.getBoundingClientRect();
        const x = ((clientX - rect.left) / rect.width) * 2 - 1;
        const y = -((clientY - rect.top) / rect.height) * 2 + 1;

        const THREE = window.THREE || (await import('three'));
        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera({ x, y }, scene.camera);

        // Intersect with ground plane (y = 0)
        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        const intersection = new THREE.Vector3();
        raycaster.ray.intersectPlane(groundPlane, intersection);

        if (intersection) {
            return { x: intersection.x, y: 1, z: intersection.z };
        }

        // Fallback: position in front of camera
        const forward = new THREE.Vector3(0, 0, -3);
        forward.applyQuaternion(scene.camera.quaternion);
        forward.add(scene.camera.position);
        return { x: forward.x, y: 1, z: forward.z };
    }

    _offsetPosition(basePosition, index) {
        // Arrange files in a grid pattern
        const col = index % 4;
        const row = Math.floor(index / 4);
        return {
            x: basePosition.x + col * 1.2,
            y: basePosition.y,
            z: basePosition.z + row * 1.2
        };
    }

    async spawnFileEntity(file, position) {
        const entities = this.grid.modules.get('core.entities');
        const users = this.grid.modules.get('core.users');
        if (!entities) return null;

        const currentUser = users?.api?.getCurrentUser?.();
        const fileId = crypto.randomUUID();

        // Compute file hash for verification
        const hash = await this._computeFileHash(file);

        // Store file data
        const fileData = {
            id: fileId,
            name: file.name,
            size: file.size,
            mimeType: file.type || this._getMimeType(file.name),
            hash: hash,
            lastModified: file.lastModified,
            blob: file // Keep reference to blob for local files
        };
        this.files.set(fileId, fileData);

        // Spawn entity
        try {
            const entity = await entities.api.spawn('core:file', {
                id: fileId,
                position,
                name: file.name,
                size: file.size,
                mimeType: fileData.mimeType,
                hash: hash,
                owner: currentUser?.publicKey || null,
                state: 'local'
            });

            if (entity) {
                console.log(`[Files] Spawned file entity: ${file.name}`);
                this._emit('file-spawned', { fileId, name: file.name });
            }

            return entity;
        } catch (e) {
            console.error('[Files] Failed to spawn file entity:', e);
            return null;
        }
    }

    async spawnDirectoryEntity(entry, position) {
        const entities = this.grid.modules.get('core.entities');
        const users = this.grid.modules.get('core.users');
        if (!entities) return null;

        const currentUser = users?.api?.getCurrentUser?.();
        const dirId = crypto.randomUUID();

        try {
            const entity = await entities.api.spawn('core:directory', {
                id: dirId,
                position,
                name: entry.name,
                path: entry.fullPath || `/${entry.name}`,
                owner: currentUser?.publicKey || null,
                expanded: false
            });

            if (entity) {
                // Read directory contents
                const children = await this._readDirectoryEntries(entry);
                entity.setChildren(children);
                console.log(`[Files] Spawned directory entity: ${entry.name} with ${children.length} items`);
                this._emit('directory-spawned', { dirId, name: entry.name, childCount: children.length });
            }

            return entity;
        } catch (e) {
            console.error('[Files] Failed to spawn directory entity:', e);
            return null;
        }
    }

    async _readDirectoryEntries(dirEntry) {
        return new Promise((resolve) => {
            const reader = dirEntry.createReader();
            const entries = [];

            const readBatch = () => {
                reader.readEntries((results) => {
                    if (results.length === 0) {
                        resolve(entries);
                    } else {
                        for (const entry of results) {
                            entries.push({
                                name: entry.name,
                                isDirectory: entry.isDirectory,
                                path: entry.fullPath
                            });
                        }
                        readBatch(); // Continue reading
                    }
                }, () => resolve(entries));
            };

            readBatch();
        });
    }

    async _computeFileHash(file) {
        try {
            const buffer = await file.arrayBuffer();
            const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
            return Array.from(new Uint8Array(hashBuffer))
                .map(b => b.toString(16).padStart(2, '0'))
                .join('');
        } catch (e) {
            console.warn('[Files] Failed to compute file hash:', e);
            return null;
        }
    }

    _getMimeType(filename) {
        const ext = filename.split('.').pop()?.toLowerCase();
        const mimeTypes = {
            // Documents
            'pdf': 'application/pdf',
            'doc': 'application/msword',
            'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'txt': 'text/plain',
            'md': 'text/markdown',
            'rtf': 'application/rtf',

            // Images
            'jpg': 'image/jpeg',
            'jpeg': 'image/jpeg',
            'png': 'image/png',
            'gif': 'image/gif',
            'webp': 'image/webp',
            'svg': 'image/svg+xml',
            'ico': 'image/x-icon',

            // Video
            'mp4': 'video/mp4',
            'webm': 'video/webm',
            'mov': 'video/quicktime',
            'avi': 'video/x-msvideo',

            // Audio
            'mp3': 'audio/mpeg',
            'wav': 'audio/wav',
            'ogg': 'audio/ogg',
            'flac': 'audio/flac',

            // Code
            'js': 'text/javascript',
            'ts': 'text/typescript',
            'py': 'text/x-python',
            'rs': 'text/x-rust',
            'go': 'text/x-go',
            'java': 'text/x-java',
            'c': 'text/x-c',
            'cpp': 'text/x-c++',
            'h': 'text/x-c',
            'css': 'text/css',
            'html': 'text/html',
            'json': 'application/json',
            'xml': 'application/xml',
            'yaml': 'text/yaml',
            'yml': 'text/yaml',

            // 3D
            'glb': 'model/gltf-binary',
            'gltf': 'model/gltf+json',
            'obj': 'model/obj',
            'fbx': 'model/fbx',

            // Archives
            'zip': 'application/zip',
            'tar': 'application/x-tar',
            'gz': 'application/gzip',
            'rar': 'application/vnd.rar',

            // Other
            'csv': 'text/csv',
            'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        };

        return mimeTypes[ext] || 'application/octet-stream';
    }

    // Get file blob for local files
    getFileBlob(fileId) {
        const fileData = this.files.get(fileId);
        return fileData?.blob || null;
    }

    // Get file metadata
    getFileInfo(fileId) {
        return this.files.get(fileId) || null;
    }

    // Remove file from tracking
    removeFile(fileId) {
        this.files.delete(fileId);
    }

    // File transfer is intentionally disabled for MVP until peer transfer is implemented.
    async requestTransfer(fileId, fromPeerId) {
        console.warn(`[Files] Transfer requested for ${fileId} from ${fromPeerId}, but peer transfer is not available yet.`);
        const ui = this.grid.modules.get('core.ui');
        ui?.api?.showNotification?.('Peer file transfer is not available in this build', 3000);
        this._emit('transfer-unavailable', { fileId, fromPeerId, reason: 'not-implemented' });
        return { ok: false, reason: 'not-implemented' };
    }

    // Event system
    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Files] Error in ${event} listener:`, e);
                }
            });
        }
    }

    on(event, callback) {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, new Set());
        }
        this.eventListeners.get(event).add(callback);
    }

    off(event, callback) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.delete(callback);
        }
    }
}
