const TRANSFER_CHUNK_BYTES = 48 * 1024;
const TRANSFER_TIMEOUT_MS = 30000;

export class FileManager {
    constructor(grid) {
        this.grid = grid;
        this.files = new Map(); // fileId -> file metadata
        this.blobsByHash = new Map(); // hash -> Blob (local provider store + download cache)
        this.transfers = new Map(); // requestId -> transfer state
        this.eventListeners = new Map();
    }

    async init() {
        this._setupDragDrop();
        this._setupTransferHandlers();

        // Prune orphaned blobs once per boot, after layer restore has settled.
        this.gcTimer = setTimeout(() => {
            this._runBlobGC().catch((e) => console.warn('[Files] Blob GC failed:', e));
        }, 15000);

        console.log('[Files] Initialized');
    }

    // Collect every content hash still referenced by a file entity —
    // persisted layers, live entities, and this session's in-memory cache —
    // and let the server delete the rest.
    async _runBlobGC() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.gcBlobs) return;

        const keep = new Set(this.blobsByHash.keys());

        const entities = this.grid.modules.get('core.entities');
        for (const entity of entities?.api?.getAll?.() || []) {
            if (entity.type === 'core:file' && entity.data?.hash) {
                keep.add(entity.data.hash);
            }
        }

        const state = await storage.api.readFile?.('space_state.json');
        for (const layer of Object.values(state?.layers || {})) {
            for (const entityDef of layer?.entities || []) {
                if (entityDef?.type === 'core:file' && entityDef.data?.hash) {
                    keep.add(entityDef.data.hash);
                }
            }
        }

        const result = await storage.api.gcBlobs(Array.from(keep));
        if (result?.deleted > 0) {
            console.log(`[Files] Blob GC removed ${result.deleted} orphaned blob(s)`);
        }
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
        if (hash) {
            this.blobsByHash.set(hash, file);
            // Persist bytes to the local blob store so we can keep providing
            // this file after a restart (memory-only blobs die with the page).
            this.grid.modules.get('core.storage')?.api?.saveBlob?.(hash, file).then((ok) => {
                if (!ok) console.warn(`[Files] Failed to persist blob for ${file.name}`);
            });
        }

        // Spawn entity
        try {
            const entity = await entities.api.spawn('core:file', {
                id: fileId,
                position,
                name: file.name,
                size: file.size,
                mimeType: fileData.mimeType,
                hash: hash,
                lastModified: file.lastModified,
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
            'stl': 'model/stl',
            'ply': 'model/ply',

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

    // Get file blob for local files (falls back to the hash cache so
    // downloaded copies of the same content are shared across entities)
    getFileBlob(fileId) {
        const fileData = this.files.get(fileId);
        if (fileData?.blob) return fileData.blob;

        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
        const hash = entity?.data?.hash;
        return (hash && this.blobsByHash.get(hash)) || null;
    }

    // Resolve the bytes for a file entity: memory first, then the persistent
    // blob store (bytes held before a restart). Blobs from the store come
    // back as application/octet-stream, so re-type them from the entity's
    // metadata — otherwise browsers download previews instead of showing them.
    // `meta` ({ hash, mimeType }) lets an entity resolve its own bytes even
    // before it's registered in the entity registry (mid-onCreate).
    async ensureBlob(fileId, meta = null) {
        const fileData = this.files.get(fileId);
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
        const hash = entity?.data?.hash || fileData?.hash || meta?.hash || null;
        const mimeType = entity?.data?.mimeType || fileData?.mimeType || meta?.mimeType || null;

        let blob = fileData?.blob || (hash && this.blobsByHash.get(hash)) || null;

        if (!blob && hash) {
            blob = await this.grid.modules.get('core.storage')?.api?.loadBlob?.(hash);
        }
        if (!blob) return null;

        if (mimeType && blob.type !== mimeType) {
            blob = new Blob([blob], { type: mimeType });
        }
        if (hash) {
            this.blobsByHash.set(hash, blob);
        }
        return blob;
    }

    // Get file metadata
    getFileInfo(fileId) {
        return this.files.get(fileId) || null;
    }

    // Do we hold (or persistently store) the bytes for this content hash?
    async hasBlobFor(hash) {
        if (!hash) return false;
        if (this.blobsByHash.has(hash)) return true;
        const storage = this.grid.modules.get('core.storage');
        return !!(await storage?.api?.hasBlob?.(hash));
    }

    // Remove file from tracking
    removeFile(fileId) {
        this.files.delete(fileId);
    }

    // Rename a tracked file (entity data is updated by the caller; this
    // keeps transfer manifests and file lookups consistent).
    renameFile(fileId, name) {
        const fileData = this.files.get(fileId);
        if (fileData) fileData.name = name;
        this._emit('file-renamed', { fileId, name });
    }

    // --- Peer file transfer (manifest-based, fetched on demand) ---
    _setupTransferHandlers() {
        const network = this.grid.modules.get('core.network');
        if (!network?.api?.on) {
            console.warn('[Files] Network unavailable, peer file transfer disabled');
            return;
        }

        // Provider side: serve bytes for content we hold, by hash.
        network.api.on('file-fetch-request', async (data) => {
            const { requestId, hash, fromPeerId } = data || {};
            if (!requestId || !fromPeerId) return;

            // Memory first, then the persistent blob store (survives restarts).
            let blob = hash ? this.blobsByHash.get(hash) : null;
            if (!blob && hash) {
                blob = await this.grid.modules.get('core.storage')?.api?.loadBlob?.(hash);
                if (blob) this.blobsByHash.set(hash, blob);
            }
            if (!blob) {
                network.api.sendMessage(fromPeerId, {
                    type: 'file-fetch-response',
                    requestId,
                    ok: false,
                    reason: 'content not available on this peer'
                });
                return;
            }

            const buffer = new Uint8Array(await blob.arrayBuffer());
            const total = Math.max(1, Math.ceil(buffer.byteLength / TRANSFER_CHUNK_BYTES));

            network.api.sendMessage(fromPeerId, {
                type: 'file-fetch-response',
                requestId,
                ok: true,
                size: buffer.byteLength,
                total
            });

            for (let seq = 0; seq < total; seq++) {
                const chunk = buffer.subarray(seq * TRANSFER_CHUNK_BYTES, (seq + 1) * TRANSFER_CHUNK_BYTES);
                network.api.sendMessage(fromPeerId, {
                    type: 'file-fetch-chunk',
                    requestId,
                    seq,
                    total,
                    data: this._bytesToBase64(chunk)
                });
            }
        });

        // Requester side: header then ordered chunks (WS relay preserves order).
        network.api.on('file-fetch-response', (data) => {
            const transfer = this.transfers.get(data?.requestId);
            if (!transfer) return;

            if (!data.ok) {
                this._failTransfer(data.requestId, data.reason || 'provider declined');
                return;
            }

            transfer.total = data.total;
            transfer.size = data.size;
        });

        network.api.on('file-fetch-chunk', (data) => {
            const transfer = this.transfers.get(data?.requestId);
            if (!transfer) return;

            transfer.chunks[data.seq] = this._base64ToBytes(data.data);
            transfer.received++;
            clearTimeout(transfer.timer);
            transfer.timer = setTimeout(() => this._failTransfer(data.requestId, 'transfer timed out'), TRANSFER_TIMEOUT_MS);

            const entity = this.grid.modules.get('core.entities')?.api?.get?.(transfer.fileId);
            entity?.setTransferProgress?.(transfer.received / (transfer.total || data.total || 1));

            if (transfer.total && transfer.received >= transfer.total) {
                this._completeTransfer(data.requestId).catch((e) => {
                    console.error('[Files] Failed to finalize transfer:', e);
                    this._failTransfer(data.requestId, 'failed to assemble file');
                });
            }
        });
    }

    async requestTransfer(fileId, providerPublicKey) {
        const ui = this.grid.modules.get('core.ui');
        const network = this.grid.modules.get('core.network');
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);

        const hash = entity?.data?.hash || this.files.get(fileId)?.hash;
        if (!hash) {
            ui?.api?.showNotification?.('File has no content hash — cannot fetch', 3000);
            return { ok: false, reason: 'no-hash' };
        }

        // Already held locally (memory cache or persistent blob store)?
        const cached = await this.ensureBlob(fileId);
        if (cached) {
            entity?.updateVisualState?.('local');
            return { ok: true, cached: true };
        }

        if (!network?.api?.sendToPublicKey || !providerPublicKey) {
            entity?.updateVisualState?.('unavailable');
            ui?.api?.showNotification?.('File provider is not reachable', 3000);
            return { ok: false, reason: 'provider-unreachable' };
        }

        const requestId = crypto.randomUUID();
        const sent = network.api.sendToPublicKey(providerPublicKey, {
            type: 'file-fetch-request',
            requestId,
            hash
        });

        if (!sent) {
            entity?.updateVisualState?.('unavailable');
            ui?.api?.showNotification?.('File provider is offline', 3000);
            this._emit('transfer-unavailable', { fileId, provider: providerPublicKey, reason: 'offline' });
            return { ok: false, reason: 'provider-offline' };
        }

        this.transfers.set(requestId, {
            fileId,
            hash,
            chunks: [],
            received: 0,
            total: null,
            size: null,
            timer: setTimeout(() => this._failTransfer(requestId, 'transfer timed out'), TRANSFER_TIMEOUT_MS)
        });

        entity?.updateVisualState?.('transferring');
        this._emit('transfer-started', { fileId, requestId });
        return { ok: true, requestId };
    }

    async _completeTransfer(requestId) {
        const transfer = this.transfers.get(requestId);
        if (!transfer) return;

        clearTimeout(transfer.timer);
        this.transfers.delete(requestId);

        const buffer = new Uint8Array(transfer.size || transfer.chunks.reduce((n, c) => n + (c?.byteLength || 0), 0));
        let offset = 0;
        for (const chunk of transfer.chunks) {
            if (!chunk) throw new Error('missing chunk');
            buffer.set(chunk, offset);
            offset += chunk.byteLength;
        }

        // Verify integrity against the manifest hash.
        const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
        const actualHash = Array.from(new Uint8Array(hashBuffer))
            .map(b => b.toString(16).padStart(2, '0'))
            .join('');
        if (actualHash !== transfer.hash) {
            this._failTransfer(requestId, 'hash mismatch', transfer);
            return;
        }

        const entity = this.grid.modules.get('core.entities')?.api?.get?.(transfer.fileId);
        const mimeType = entity?.data?.mimeType || 'application/octet-stream';
        const blob = new Blob([buffer], { type: mimeType });

        this.blobsByHash.set(transfer.hash, blob);
        // Persist so the download survives restarts and we can reseed peers.
        this.grid.modules.get('core.storage')?.api?.saveBlob?.(transfer.hash, blob);
        this.files.set(transfer.fileId, {
            id: transfer.fileId,
            name: entity?.data?.name || 'file',
            size: blob.size,
            mimeType,
            hash: transfer.hash,
            blob
        });

        entity?.updateVisualState?.('local');
        this.grid.modules.get('core.ui')?.api?.showNotification?.(`Downloaded ${entity?.data?.name || 'file'}`, 3000);
        this._emit('transfer-complete', { fileId: transfer.fileId, hash: transfer.hash, size: blob.size });
    }

    _failTransfer(requestId, reason, transferOverride = null) {
        const transfer = transferOverride || this.transfers.get(requestId);
        if (!transfer) return;

        clearTimeout(transfer.timer);
        this.transfers.delete(requestId);

        const entity = this.grid.modules.get('core.entities')?.api?.get?.(transfer.fileId);
        entity?.updateVisualState?.('unavailable');
        this.grid.modules.get('core.ui')?.api?.showNotification?.(`File download failed: ${reason}`, 3000);
        this._emit('transfer-failed', { fileId: transfer.fileId, reason });
    }

    _bytesToBase64(bytes) {
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        return btoa(binary);
    }

    _base64ToBytes(base64) {
        const binary = atob(base64 || '');
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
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
