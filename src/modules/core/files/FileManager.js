const TRANSFER_CHUNK_BYTES = 48 * 1024;
const TRANSFER_TIMEOUT_MS = 30000;
// Safety cap when ingesting a dropped OS folder — protects against
// accidentally dropping something like node_modules into the space.
const MAX_DIR_INGEST_FILES = 500;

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

        // Folder contents are stored as nested child metadata on directory
        // entities — their blobs are referenced too.
        const keepDirChildren = (children) => {
            for (const child of children || []) {
                if (child?.hash) keep.add(child.hash);
                if (child?.children) keepDirChildren(child.children);
            }
        };
        const keepEntity = (type, data) => {
            if (type === 'core:file' && data?.hash) keep.add(data.hash);
            if (type === 'core:directory') keepDirChildren(data?.children);
        };

        const entities = this.grid.modules.get('core.entities');
        for (const entity of entities?.api?.getAll?.() || []) {
            keepEntity(entity.type, entity.data);
        }

        const state = await storage.api.readFile?.('space_state.json');
        for (const layer of Object.values(state?.layers || {})) {
            for (const entityDef of layer?.entities || []) {
                keepEntity(entityDef?.type, entityDef?.data);
            }
        }

        // Saved inventories and explicit world saves reference blobs too —
        // every profile's, and format-agnostically (any nested `hash` field),
        // so this holds even when the owning module isn't loaded.
        const files = await storage.api.listFiles?.() || [];
        for (const name of files) {
            const isInventory = /^inventory_[A-Za-z0-9]*\.json$/.test(name);
            const isWorldSaves = /^world_saves_[A-Za-z0-9]*\.json$/.test(name);
            if (!isInventory && !isWorldSaves) continue;
            this._collectHashesDeep(await storage.api.readFile?.(name), keep);
        }

        // Live modules add in-memory references (or veto the run by
        // returning null if they can't answer yet).
        const keepFinal = this.grid.hooks?.filter
            ? await this.grid.hooks.filter('files:gc-keep', keep)
            : keep;
        if (keepFinal === null) {
            console.log('[Files] Blob GC skipped (vetoed by a files:gc-keep hook)');
            return;
        }

        const result = await storage.api.gcBlobs(Array.from(keepFinal));
        if (result?.deleted > 0) {
            console.log(`[Files] Blob GC removed ${result.deleted} orphaned blob(s)`);
        }
    }

    // Collect every SHA-256-looking `hash` field anywhere in a JSON tree.
    _collectHashesDeep(node, keep) {
        if (!node || typeof node !== 'object') return;
        if (typeof node.hash === 'string' && /^[0-9a-f]{64}$/.test(node.hash)) {
            keep.add(node.hash);
        }
        for (const value of Object.values(node)) {
            if (value && typeof value === 'object') this._collectHashesDeep(value, keep);
        }
    }

    _setupDragDrop() {
        // Handlers are kept so destroy() can remove them — otherwise a
        // reloaded module handles every OS file drop twice.
        // Inventory-item drags are handled by core.inventory, not the OS
        // file drop zone.
        const isInventoryDrag = (e) =>
            e.dataTransfer?.types?.includes?.('application/x-grid-inventory');

        this._dropHandlers = {
            dragover: (e) => {
                if (isInventoryDrag(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                this._showDropZone(e);
            },
            dragleave: (e) => {
                // Only hide if leaving the window
                if (e.relatedTarget === null) {
                    this._hideDropZone();
                }
            },
            drop: async (e) => {
                if (isInventoryDrag(e)) return;
                e.preventDefault();
                this._hideDropZone();
                await this._handleDrop(e);
            }
        };

        for (const [event, handler] of Object.entries(this._dropHandlers)) {
            document.addEventListener(event, handler);
        }
    }

    destroy() {
        if (this._dropHandlers) {
            for (const [event, handler] of Object.entries(this._dropHandlers)) {
                document.removeEventListener(event, handler);
            }
            this._dropHandlers = null;
        }

        const network = this.grid.modules.get('core.network');
        if (network?.api?.off && this._transferHandlers) {
            for (const [event, handler] of Object.entries(this._transferHandlers)) {
                network.api.off(event, handler);
            }
        }
        this._transferHandlers = null;

        clearTimeout(this.gcTimer);
        // Fail in-flight downloads properly so their file entities don't
        // stay stuck showing transfer progress.
        for (const requestId of [...this.transfers.keys()]) {
            this._failTransfer(requestId, 'files module unloaded');
        }

        this.dropZone?.remove();
        this.dropZone = null;
        this.eventListeners.clear();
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

        // Hash the content and persist the bytes to the local blob store.
        const hash = await this._storeFileBlob(file);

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
        const ui = this.grid.modules.get('core.ui');
        if (!entities) return null;

        const currentUser = users?.api?.getCurrentUser?.();
        const dirId = crypto.randomUUID();

        try {
            // Ingest the folder's contents up front: hash every file and
            // persist its bytes to the blob store (content-addressed, so
            // duplicate content is stored once). The resulting metadata tree
            // lives on the directory entity and is what expansion, opening,
            // persistence and peer transfer all run on.
            const stats = { files: 0, skipped: 0 };
            const children = await this._ingestDirectoryEntry(entry, stats);

            const entity = await entities.api.spawn('core:directory', {
                id: dirId,
                position,
                name: entry.name,
                origin: 'imported',
                children,
                owner: currentUser?.publicKey || null,
                expanded: false
            });

            if (entity) {
                console.log(`[Files] Spawned directory entity: ${entry.name} with ${stats.files} file(s)`);
                if (stats.skipped > 0) {
                    ui?.api?.showNotification?.(
                        `${entry.name}: imported ${stats.files} files, skipped ${stats.skipped} (folder too large)`, 4000);
                }
                this._emit('directory-spawned', { dirId, name: entry.name, childCount: children.length });
            }

            return entity;
        } catch (e) {
            console.error('[Files] Failed to spawn directory entity:', e);
            return null;
        }
    }

    // Recursively read a dropped OS directory into child metadata:
    // { cid, name, isDirectory, size, mimeType, hash, lastModified } for
    // files (bytes stored in the blob store), { cid, name, isDirectory,
    // children } for subdirectories.
    async _ingestDirectoryEntry(dirEntry, stats) {
        const entries = await this._readEntries(dirEntry);
        const children = [];

        for (const entry of entries) {
            if (entry.isDirectory) {
                children.push({
                    cid: crypto.randomUUID(),
                    name: entry.name,
                    isDirectory: true,
                    children: await this._ingestDirectoryEntry(entry, stats)
                });
                continue;
            }

            if (stats.files >= MAX_DIR_INGEST_FILES) {
                stats.skipped++;
                continue;
            }

            const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
            if (!file) {
                stats.skipped++;
                continue;
            }

            stats.files++;
            const hash = await this._storeFileBlob(file);
            children.push({
                cid: crypto.randomUUID(),
                name: file.name,
                isDirectory: false,
                size: file.size,
                mimeType: file.type || this._getMimeType(file.name),
                hash,
                lastModified: file.lastModified
            });
        }

        return children;
    }

    async _readEntries(dirEntry) {
        return new Promise((resolve) => {
            const reader = dirEntry.createReader();
            const entries = [];

            const readBatch = () => {
                reader.readEntries((results) => {
                    if (results.length === 0) {
                        resolve(entries);
                    } else {
                        entries.push(...results);
                        readBatch(); // readEntries returns batches of ~100
                    }
                }, () => resolve(entries));
            };

            readBatch();
        });
    }

    // Hash a File/Blob and persist its bytes to the local blob store so we
    // can keep providing this content after a restart (memory-only blobs
    // die with the page). Returns the content hash (or null).
    async _storeFileBlob(file) {
        const hash = await this._computeFileHash(file);
        if (hash) {
            this.blobsByHash.set(hash, file);
            this.grid.modules.get('core.storage')?.api?.saveBlob?.(hash, file).then((ok) => {
                if (!ok) console.warn(`[Files] Failed to persist blob for ${file.name}`);
            });
        }
        return hash;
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

        // Handlers are kept so destroy() can unhook them from the network
        // module's private emitter — a reloaded files module must not
        // serve every transfer request twice.
        this._transferHandlers = {};

        // Provider side: serve bytes for content we hold, by hash.
        this._transferHandlers['file-fetch-request'] = async (data) => {
            const { requestId, hash, fromPeerId } = data || {};
            if (!requestId || !fromPeerId) return;

            // Resolve live: this handler is carried across core.network
            // reloads, so the `network` captured at registration time may
            // belong to a replaced module instance.
            const net = this.grid.modules.get('core.network');
            if (!net?.api?.sendMessage) return;

            // Memory first, then the persistent blob store (survives restarts).
            let blob = hash ? this.blobsByHash.get(hash) : null;
            if (!blob && hash) {
                blob = await this.grid.modules.get('core.storage')?.api?.loadBlob?.(hash);
                if (blob) this.blobsByHash.set(hash, blob);
            }
            if (!blob) {
                net.api.sendMessage(fromPeerId, {
                    type: 'file-fetch-response',
                    requestId,
                    ok: false,
                    reason: 'content not available on this peer'
                });
                return;
            }

            const buffer = new Uint8Array(await blob.arrayBuffer());
            const total = Math.max(1, Math.ceil(buffer.byteLength / TRANSFER_CHUNK_BYTES));

            net.api.sendMessage(fromPeerId, {
                type: 'file-fetch-response',
                requestId,
                ok: true,
                size: buffer.byteLength,
                total
            });

            for (let seq = 0; seq < total; seq++) {
                const chunk = buffer.subarray(seq * TRANSFER_CHUNK_BYTES, (seq + 1) * TRANSFER_CHUNK_BYTES);
                net.api.sendMessage(fromPeerId, {
                    type: 'file-fetch-chunk',
                    requestId,
                    seq,
                    total,
                    data: this._bytesToBase64(chunk)
                });
            }
        };

        // Requester side: header then ordered chunks (WS relay preserves order).
        this._transferHandlers['file-fetch-response'] = (data) => {
            const transfer = this.transfers.get(data?.requestId);
            if (!transfer) return;

            if (!data.ok) {
                this._failTransfer(data.requestId, data.reason || 'provider declined');
                return;
            }

            transfer.total = data.total;
            transfer.size = data.size;
        };

        this._transferHandlers['file-fetch-chunk'] = (data) => {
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
        };

        for (const [event, handler] of Object.entries(this._transferHandlers)) {
            network.api.on(event, handler);
        }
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
