// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { flatlandSourceMaterial } from '../../../../core/FlatlandDepth.js';
import { isModelPoseManaged, registerModelAttachmentSource } from '../../assets/ModelAttachmentTargets.js';
import {
    applyModelAssetOpacity,
    createModelGeometryMesh,
    disposeModelAsset,
    getModelAssetBounds,
    getModelAssetComplexity,
    parseModelAsset,
    resolveModelPreviewLimit,
    resolveModelVertexLimit,
    updateModelAssetRuntime
} from '../../assets/ModelAssetLoader.js';
import { applyMediaElementVolume } from '../../../../core/mediaVolume.js';
import {
    Entity
} from '../../entities/Entity.js';
import { NameTag } from '../../entities/NameTag.js';
import { MediaControls } from '../MediaControls.js';
import {
    applyModelOrientationToEntity,
    configureGifLoop,
    imageNeedsFrameUpdates,
    is3DModelType,
    isGaussianSplatType,
    isGifType,
    isLoopableAnimationType,
    normalizeAnimationSpeed,
    normalizeModelUpAxis,
    readGifFrameDurations,
    resolveMimeType
} from '../FileTypeSupport.js';

const INLINE_IMAGE_PREVIEW_MAX_BYTES = 128 * 1024 * 1024;
export const WORLD_IMAGE_PREVIEW_MAX_DIMENSION = 2048;
export const WORLD_ANIMATED_IMAGE_PREVIEW_MAX_DIMENSION = 1024;
// File image planes must populate depth before ordinary transparent effects.
// Keeping the ordering on this one surface avoids forcing particles above
// unrelated depth-write-free signs, name tags, and overlays.
export const WORLD_IMAGE_RENDER_ORDER = -1;
const MODEL_PLACEHOLDER_COLOR = 0x9966ff;
const MODEL_PLACEHOLDER_INNER_COLOR = 0x6633cc;
const MODEL_PLACEHOLDER_ERROR_COLOR = 0xffa726;
const MODEL_PLACEHOLDER_ERROR_INNER_COLOR = 0x7a3212;

export function resolveAnimatedFrameAtTime(
    rawDurations,
    rawTime,
    { loop = true } = {}
) {
    const durations = rawDurations && typeof rawDurations.length === 'number'
        ? rawDurations
        : Array.from(rawDurations || []);
    const count = Math.max(0, Math.floor(Number(durations.length) || 0));
    if (!count) return { frameIndex: 0, elapsed: 0, complete: false };
    const durationAt = (index) => Math.max(
        0.02, Number(durations[index]) || 0.1);
    let total = 0;
    for (let index = 0; index < count; index++) total += durationAt(index);
    const requested = Math.max(0, Number(rawTime) || 0);
    if (!loop && requested >= total) {
        return {
            frameIndex: count - 1,
            elapsed: durationAt(count - 1),
            complete: true
        };
    }
    const phase = loop ? requested % total : requested;
    let cursor = 0;
    for (let frameIndex = 0; frameIndex < count; frameIndex++) {
        const next = cursor + durationAt(frameIndex);
        if (phase < next || frameIndex === count - 1) {
            return {
                frameIndex,
                elapsed: Math.max(0, phase - cursor),
                complete: false
            };
        }
        cursor = next;
    }
    return { frameIndex: count - 1, elapsed: 0, complete: !loop };
}

function resolveUniformAnimatedFrameAtTime(
    rawFrameCount,
    rawFrameDuration,
    rawTime,
    { loop = true } = {}
) {
    const frameCount = Math.max(1, Math.floor(Number(rawFrameCount) || 1));
    const frameDuration = Math.max(0.02, Number(rawFrameDuration) || 0.1);
    const total = frameCount * frameDuration;
    const requested = Math.max(0, Number(rawTime) || 0);
    if (!loop && requested >= total) {
        return {
            frameIndex: frameCount - 1,
            elapsed: frameDuration,
            complete: true
        };
    }
    const phase = loop ? requested % total : requested;
    const frameIndex = Math.min(frameCount - 1, Math.floor(phase / frameDuration));
    return {
        frameIndex,
        elapsed: Math.max(0, phase - frameIndex * frameDuration),
        complete: false
    };
}

const FRAME_UPDATED_IMAGE_MIME_TYPES = new Set([
    'image/apng',
    'image/avif',
    'image/avif-sequence',
    'image/gif',
    'image/png',
    'image/webp'
]);

export function constrainImagePreviewDimensions(width, height, maxDimension = WORLD_IMAGE_PREVIEW_MAX_DIMENSION) {
    const sourceWidth = Math.max(1, Math.round(Number(width) || 1));
    const sourceHeight = Math.max(1, Math.round(Number(height) || 1));
    const limit = Math.max(1, Math.round(Number(maxDimension) || WORLD_IMAGE_PREVIEW_MAX_DIMENSION));
    const scale = Math.min(1, limit / Math.max(sourceWidth, sourceHeight));
    return {
        width: Math.max(1, Math.round(sourceWidth * scale)),
        height: Math.max(1, Math.round(sourceHeight * scale))
    };
}

function setImageMap(plane, texture) {
    const current = plane?.material;
    if (!current) return;
    const source = flatlandSourceMaterial(current);
    // Update both the visible frame and the source used for subsequent frames.
    for (const material of current === source ? [source] : [source, current]) {
        material.map = texture;
        if (texture) {
            material.color.setHex(0xffffff);
            // Availability changes must not restore the blue placeholder tint.
            material.userData._fileOriginalColor = 0xffffff;
        }
        material.needsUpdate = true;
    }
}

function imageMayNeedFrameUpdates(mimeType, name) {
    const resolved = resolveMimeType(mimeType, name);
    const extension = String(name || '').toLowerCase().match(/\.([a-z0-9]+)(?:[?#].*)?$/)?.[1] || '';
    return FRAME_UPDATED_IMAGE_MIME_TYPES.has(resolved)
        || ['apng', 'avif', 'avifs', 'gif', 'png', 'webp'].includes(extension);
}

function createBoundedImageTexture(texture, maxDimension, documentRef = globalThis.document) {
    const image = texture?.image;
    const sourceWidth = image?.naturalWidth || image?.videoWidth || image?.width || 0;
    const sourceHeight = image?.naturalHeight || image?.videoHeight || image?.height || 0;
    const size = constrainImagePreviewDimensions(sourceWidth, sourceHeight, maxDimension);
    if (!image || !sourceWidth || !sourceHeight
        || (size.width === sourceWidth && size.height === sourceHeight)
        || !documentRef?.createElement) return texture;

    const canvas = documentRef.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext?.('2d');
    if (!context) return texture;
    context.drawImage(image, 0, 0, size.width, size.height);
    const bounded = new THREE.CanvasTexture(canvas);
    bounded.colorSpace = THREE.SRGBColorSpace;
    texture.dispose();
    return bounded;
}
function modelPreviewLimit(files, override = undefined) {
    return resolveModelPreviewLimit(override ?? files?.api?.getModelPreviewLimitBytes?.());
}

function positiveNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

/**
 * Automatic-preview budgets, resolved from the user's Previews settings with
 * the built-in defaults as the fallback for anything a stored policy (or a
 * test double) does not carry.
 */
function resolvePreviewLimits(configured = {}) {
    const limits = configured || {};
    const imageMaxBytes = Number(limits.imageMaxBytes);
    return {
        modelMaxBytes: resolveModelPreviewLimit(limits.modelMaxBytes),
        modelMaxVertices: resolveModelVertexLimit(limits.modelMaxVertices),
        imageMaxBytes: Number.isFinite(imageMaxBytes) && imageMaxBytes >= 0
            ? Math.floor(imageMaxBytes)
            : INLINE_IMAGE_PREVIEW_MAX_BYTES,
        imageMaxDimension: positiveNumber(
            limits.imageMaxDimension, WORLD_IMAGE_PREVIEW_MAX_DIMENSION),
        animatedImageMaxDimension: positiveNumber(
            limits.animatedImageMaxDimension, WORLD_ANIMATED_IMAGE_PREVIEW_MAX_DIMENSION)
    };
}

function previewLimits(files, override = undefined) {
    return resolvePreviewLimits(override ?? files?.api?.getPreviewLimits?.() ?? {});
}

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
        this._destroyed = false;

        // Files hover-bob by default (toggleable in Properties).
        if (this.data.bob === undefined) this.data.bob = true;

        // Old manifests and some operating systems label otherwise supported
        // files as generic binary data. Recover the type from the filename.
        const mimeType = resolveMimeType(this.data.mimeType, this.data.name);
        this.data.mimeType = mimeType;
        if (mimeType.startsWith('video/') && this.data.autoplay === undefined) {
            this.data.autoplay = false;
        }
        if ((mimeType.startsWith('video/') || mimeType.startsWith('audio/'))
            && this.data.playbackRate === undefined) {
            this.data.playbackRate = 1;
        }
        if (this.supportsAnimationLoop() && this.data.loopAnimation === undefined) {
            this.data.loopAnimation = false;
        }
        if (isGifType(mimeType, this.data.name)) {
            this.data.animationSpeed = normalizeAnimationSpeed(this.data.animationSpeed);
        }
        if (this.supportsBezel() && this.data.showBezel === undefined) {
            this.data.showBezel = false;
        }

        // 3D model and Gaussian-splat files render the imported asset itself
        // once its bytes are parsed; data.showModel toggles it vs the placeholder.
        if (this.is3DModelFile()) {
            if (this.data.showModel === undefined) this.data.showModel = true;
            // Presence of this field opts into the new model-local axis
            // normalization. Missing means legacy, whose world rotation may
            // already contain the manual -90° correction.
            if (this.data.modelUpAxis !== undefined) {
                this.data.modelUpAxis = normalizeModelUpAxis(this.data.modelUpAxis);
            }
            // Keep legacy/invalid choices inert while preserving the deliberate
            // model actions exposed by Properties.
            const modelActions = ['none', 'toggle-model', 'viewer', 'external'];
            if (this.data.dblClickAction && !modelActions.includes(this.data.dblClickAction)) {
                this.data.dblClickAction = 'none';
            }
        }

        // Derive state from whether we actually hold the bytes: entities that
        // arrive via layer sync/persistence carry metadata only, so a
        // serialized 'local' state from the provider must not be trusted.
        const files = this.grid?.modules?.get('core.files');
        const hasBlob = !!files?.api?.getFileBlob?.(this.id);
        const state = hasBlob ? 'local' : 'remote';

        // Create mesh based on file type
        this.mesh = await this.createMeshForType(mimeType);
        this._ensureMissingFileGroups();

        // Apply position
        this.mesh.position.copy(this.position);

        // Floating name tag (kept below the object independent of rotation
        // and scale; expands on hover; toggleable via data.showNameTag)
        this.nameTag = new NameTag(this.data.name || 'File');
        this.nameTag.attach(this.mesh, this.id);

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
            files.api.hasBlobFor(this.data.hash).then(async (stored) => {
                if (stored && this.mesh && !this._destroyed) {
                    this.updateVisualState('local');
                } else if (!stored && !this._destroyed) {
                    const localStatus = await files.api.getLocalStorageStatus?.(this.data.hash);
                    if (this._destroyed) return;
                    if (localStatus?.referenced && localStatus?.available === false) {
                        // A missing/changed owned source is not a peer
                        // placeholder. Keep it visibly unavailable and let the
                        // Data view explain how to restore the reference.
                        this.updateVisualState('unavailable');
                        return;
                    }
                    // The entity is registered immediately after onCreate
                    // resolves. Defer policy evaluation one task so optional
                    // small-file auto-download can resolve it by id.
                    this._autoDownloadTimer = setTimeout(() => {
                        this._autoDownloadTimer = null;
                        if (!this._destroyed) files.api.maybeAutoDownload?.(this.id);
                    }, 0);
                }
            }).catch(() => {});
        }

        // Animation state
        this.hoverOffset = Math.random() * Math.PI * 2;
        this.transferProgress = 0;
        this._filePresentationTime = {
            time: 0,
            delta: 0,
            synchronized: false,
            clockId: ''
        };
        this._filePresentationSynchronized = false;

        // Defer until entities.spawn has registered this object. Remote video
        // autoplay may need to start a transfer, whose FileManager path resolves
        // the manifest by entity id. The attempt itself remains one-shot.
        if (this.autoplayEnabled()) {
            this._autoplayTimer = setTimeout(() => {
                this._autoplayTimer = null;
                if (!this._destroyed) {
                    this.registerMediaPlaybackReplication();
                    this.applyAutoplay();
                }
            }, 0);
        }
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
            return this.createDocumentMesh(0xff4444, { upright: true }); // Red for PDF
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

    /**
     * Keep the file's authored/type-specific visual separate from the
     * receiver-local missing-bytes visual. Availability is deliberately not
     * serialized: two people can see the same core:file manifest while only
     * one of them has its content-addressed blob.
     *
     * This upgrader is idempotent because live FileEntity instances survive a
     * core.files hot reload. Component-owned roots, name tags, and transfer
     * indicators stay outside the content group so a missing file remains
     * selectable and can still communicate its owner/progress state.
     */
    _ensureMissingFileGroups() {
        if (this._destroyed || !this.mesh?.children) return false;

        let content = this.fileContentGroup;
        if (!content || content.parent !== this.mesh) {
            content = this.mesh.children.find(
                (child) => child.userData?.fileAvailabilityRole === 'content'
            ) || null;
        }

        let missing = this.missingFileGroup;
        if (!missing || missing.parent !== this.mesh) {
            missing = this.mesh.children.find(
                (child) => child.userData?.fileAvailabilityRole === 'missing'
            ) || null;
        }

        if (!content) {
            content = new THREE.Group();
            content.name = 'grid-file-content';
            content.userData.fileAvailabilityRole = 'content';

            const excluded = new Set([
                missing,
                this.nameTag?.sprite,
                this.ownerIndicator,
                this.progressRing
            ].filter(Boolean));
            for (const child of [...this.mesh.children]) {
                if (excluded.has(child) || child.userData?.fileAvailabilityRole
                    || child.userData?.componentId) continue;
                content.add(child);
            }
            this.mesh.add(content);
        }

        if (!missing) {
            missing = this.createMissingFileGroup();
            this.mesh.add(missing);
        }

        this.fileContentGroup = content;
        this.missingFileGroup = missing;
        return true;
    }

    // A small, unmistakable 3D "broken file" object built entirely from
    // geometry so it works before any file bytes, textures, or fonts exist.
    createMissingFileGroup() {
        const group = new THREE.Group();
        group.name = 'grid-missing-file';
        group.userData.fileAvailabilityRole = 'missing';

        const shell = new THREE.Mesh(
            new THREE.BoxGeometry(0.5, 0.5, 0.5),
            new THREE.MeshStandardMaterial({
                color: 0x7f1d4e,
                emissive: 0x3f0a28,
                roughness: 0.35,
                metalness: 0.25,
                wireframe: true
            })
        );
        shell.userData.missingFilePlaceholder = true;
        shell.userData.entityId = this.id;
        group.add(shell);

        const core = new THREE.Mesh(
            new THREE.OctahedronGeometry(0.15, 0),
            new THREE.MeshStandardMaterial({
                color: 0x1f1020,
                emissive: 0x220817,
                roughness: 0.8
            })
        );
        core.userData.missingFilePlaceholder = true;
        core.userData.entityId = this.id;
        group.add(core);

        const crossGeometry = new THREE.BoxGeometry(0.065, 0.58, 0.04);
        const crossMaterial = new THREE.MeshBasicMaterial({ color: 0xfb7185 });
        for (const z of [-0.27, 0.27]) {
            for (const angle of [-Math.PI / 4, Math.PI / 4]) {
                const bar = new THREE.Mesh(crossGeometry, crossMaterial);
                bar.position.z = z;
                bar.rotation.z = angle;
                bar.userData.missingFilePlaceholder = true;
                bar.userData.entityId = this.id;
                group.add(bar);
            }
        }

        group.visible = false;
        return group;
    }

    applyMissingFileState(state = this.data?.state) {
        if (!this._ensureMissingFileGroups()) return false;
        // A local OS drop already owns its File while hashing/storing it. Keep
        // that type-specific ingest visual; only metadata-only receivers (and
        // broken local references) need the missing-bytes model.
        const missing = state !== 'local' && this.data?.preparing !== true;
        this.fileContentGroup.visible = !missing;
        this.missingFileGroup.visible = missing;
        this.nameTag?.refreshBounds?.(this.mesh);
        return missing;
    }

    _disposeMissingFileGroup() {
        const group = this.missingFileGroup;
        if (!group) return;
        const geometries = new Set();
        const materials = new Set();
        group.traverse((object) => {
            if (object.geometry) geometries.add(object.geometry);
            for (const material of Array.isArray(object.material)
                ? object.material
                : object.material ? [object.material] : []) {
                materials.add(material);
            }
        });
        group.removeFromParent?.();
        for (const geometry of geometries) geometry.dispose?.();
        for (const material of materials) material.dispose?.();
        this.missingFileGroup = null;
    }

    createDocumentMesh(color = 0xffffff, { upright = false } = {}) {
        const group = new THREE.Group();

        // Document slab
        const geometry = new THREE.BoxGeometry(
            0.5,
            upright ? 0.7 : 0.02,
            upright ? 0.02 : 0.7
        );
        const material = new THREE.MeshStandardMaterial({
            color: 0xf0f0f0,
            roughness: 0.3,
            metalness: 0.1
        });
        const slab = new THREE.Mesh(geometry, material);
        group.add(slab);

        // Colored header bar
        const headerGeometry = new THREE.BoxGeometry(
            0.48,
            upright ? 0.1 : 0.025,
            upright ? 0.025 : 0.1
        );
        const headerMaterial = new THREE.MeshStandardMaterial({ color });
        const header = new THREE.Mesh(headerGeometry, headerMaterial);
        if (upright) header.position.set(0, 0.28, 0.015);
        else header.position.set(0, 0.015, -0.28);
        group.add(header);

        // Text lines (decorative)
        for (let i = 0; i < 4; i++) {
            const lineGeometry = new THREE.BoxGeometry(
                0.4 - i * 0.05,
                upright ? 0.02 : 0.005,
                upright ? 0.005 : 0.02
            );
            const lineMaterial = new THREE.MeshStandardMaterial({ color: 0xcccccc });
            const line = new THREE.Mesh(lineGeometry, lineMaterial);
            if (upright) line.position.set(-0.02 + i * 0.01, 0.1 - i * 0.08, 0.015);
            else line.position.set(-0.02 + i * 0.01, 0.015, -0.1 + i * 0.08);
            group.add(line);
        }

        group.position.y = 0.5;
        return group;
    }

    createImageMesh() {
        const group = new THREE.Group();

        // Upright frame. Images used to be built as horizontal slabs and
        // callers had to rotate the whole entity 90 degrees to stand them up.
        // That authored tilt also made camera-follow yaw look like roll while
        // carrying the image. Keep the entity's zero rotation upright, like
        // the video screen and other world objects.
        const frameGeometry = new THREE.BoxGeometry(0.65, 0.5, 0.05);
        const frameMaterial = new THREE.MeshStandardMaterial({
            color: 0x222222,
            roughness: 0.5
        });
        const frame = new THREE.Mesh(frameGeometry, frameMaterial);
        frame.userData.fileBezel = true;
        this.bezelMesh = frame;
        group.add(frame);

        // Image placeholder (will be replaced with actual image if available)
        const imageGeometry = new THREE.PlaneGeometry(0.55, 0.4);
        const imageMaterial = new THREE.MeshBasicMaterial({
            color: 0x6366f1,
            side: THREE.DoubleSide,
            transparent: true,
            // Images contribute their visible pixels to the depth buffer.
            // Fully transparent PNG pixels must be discarded or their
            // invisible quad would still hide particles behind it.
            alphaTest: 0.001,
            depthWrite: true
        });
        // Three renders transparent double-sided materials in two passes by
        // default. A flat image plane needs only one, so this halves its draw
        // submissions without changing the visible front/back behavior.
        imageMaterial.forceSinglePass = true;
        this.imagePlane = new THREE.Mesh(imageGeometry, imageMaterial);
        this.imagePlane.renderOrder = WORLD_IMAGE_RENDER_ORDER;
        this.imagePlane.position.z = 0.03;
        group.add(this.imagePlane);
        this.applyBezelVisibility();

        // Try to load actual image
        this._loadImagePreview();

        group.position.y = 0.5;
        return group;
    }

    // A load that started under an older budget must not paint its texture
    // after the budget changed — every resume point re-checks this.
    _imagePreviewCurrent(generation) {
        return !this._destroyed && !!this.imagePlane
            && generation === (this._imagePreviewGeneration || 0);
    }

    async _loadImagePreview() {
        const files = this.grid?.modules?.get('core.files');
        if (!files || this._destroyed || this._previewLoaded || this._previewLoading) return;
        const generation = this._imagePreviewGeneration || 0;
        const awaitingIngest = this.data.preparing === true && !this.data.hash;
        this._previewLoading = true;
        let texture = null;
        let keepObjectUrl = false;
        try {
            const limits = previewLimits(files, this._pendingImagePreviewLimits);
            this._pendingImagePreviewLimits = undefined;
            this._imagePreviewLimits = limits;
            const authoritativeSize = await files.api.getAuthoritativeFileSize?.(this.id, this.data);
            if (!this._imagePreviewCurrent(generation)) return;
            if (Number(authoritativeSize ?? this.data.size) > limits.imageMaxBytes) return;
            const blob = files.api.getFileBlob?.(this.id) || null;
            let url = null;
            if (this.data.hash && await files.api.hasBlobFor?.(this.data.hash)) {
                url = files.api.getBlobUrl?.(this.data.hash, {
                    mimeType: this.data.mimeType,
                    name: this.data.name
                }) || null;
            }
            if (!url && blob) {
                url = URL.createObjectURL(blob);
                this._previewObjectUrl = url;
            }
            if (!url || !this._imagePreviewCurrent(generation)) return;

            let previewBlob = blob;
            // A restored image can have an HTTP blob URL without a memory
            // Blob. Inspect formats that may animate before deciding whether
            // they need frame uploads; treating every persisted WebP as
            // animated would otherwise re-upload a large static texture on
            // every renderer frame.
            if (!previewBlob && imageMayNeedFrameUpdates(this.data.mimeType, this.data.name)) {
                previewBlob = await files.api.ensureBlob?.(this.id, {
                    hash: this.data.hash,
                    mimeType: this.data.mimeType
                });
            }
            if (previewBlob && isGifType(this.data.mimeType, this.data.name)) {
                previewBlob = await configureGifLoop(previewBlob, this.animationLoops());
                if (!this._imagePreviewCurrent(generation)) return;
                if (this._previewObjectUrl) URL.revokeObjectURL(this._previewObjectUrl);
                url = URL.createObjectURL(previewBlob);
                this._previewObjectUrl = url;
            }
            const animationCheck = previewBlob
                ? imageNeedsFrameUpdates(previewBlob, {
                    mimeType: this.data.mimeType,
                    name: this.data.name
                }).catch(() => false)
                : Promise.resolve(isGifType(this.data.mimeType, this.data.name));

            texture = await new Promise((resolve, reject) => {
                this._pendingPreviewTexture = new THREE.TextureLoader().load(
                    url, resolve, undefined, reject);
            });
            const needsFrameUpdates = await animationCheck;

            if (!this._imagePreviewCurrent(generation)) {
                texture.dispose();
                return;
            }

            texture.colorSpace = THREE.SRGBColorSpace;
            if (needsFrameUpdates) {
                // Avoid regenerating a mip chain on every animated frame.
                texture.generateMipmaps = false;
                texture.minFilter = THREE.LinearFilter;
                texture.magFilter = THREE.LinearFilter;
                keepObjectUrl = true;

                // A detached HTMLImageElement is allowed to stop advancing in
                // Chromium even though a viewer <img> continues to animate.
                // Decode frames into a size-bounded canvas texture for the
                // world mesh. This also prevents animated image uploads from
                // scaling with an arbitrarily large source resolution.
                const worldTexture = await this._createAnimatedWorldTexture(texture.image, previewBlob);
                if (worldTexture) {
                    texture.dispose();
                    texture = worldTexture;
                    if (this._animatedImageDecoder) keepObjectUrl = false;
                }
            } else {
                const rendererLimit = Number(this.grid?.modules?.get('core.scene')
                    ?.renderer?.capabilities?.maxTextureSize);
                texture = createBoundedImageTexture(
                    texture,
                    Number.isFinite(rendererLimit)
                        ? Math.min(limits.imageMaxDimension, rendererLimit)
                        : limits.imageMaxDimension
                );
            }

            // The animated decode above awaits again, so re-check before the
            // texture becomes the visible preview.
            if (!this._imagePreviewCurrent(generation)) {
                texture.dispose();
                return;
            }
            this._previewTexture = texture;
            this._previewNeedsFrameUpdates = needsFrameUpdates;
            const previewSource = this._animatedImageSource || texture.image;
            this._fitImagePlane(previewSource);

            // Chunky thumbnail for the hidden state (see applyImageHidden).
            try {
                this._lowResTexture = this._makeLowResTexture(previewSource);
            } catch (e) { /* hidden state falls back to full preview */ }
            this.applyImageHidden();
            this._previewLoaded = true;
        } catch (e) {
            texture?.dispose();
            this._pendingPreviewTexture?.dispose();
            if (!this._destroyed) console.warn('[FileEntity] Failed to load image preview:', e);
        } finally {
            if (!keepObjectUrl && this._previewObjectUrl) {
                URL.revokeObjectURL(this._previewObjectUrl);
                this._previewObjectUrl = null;
            }
            this._pendingPreviewTexture = null;
            this._previewLoading = false;
            // Ingest may have announced availability while the original File
            // was still decoding. Retry a failure once against the stored hash.
            const retryStored = awaitingIngest && this.data.hash && !this._previewLoaded
                && this._imagePreviewCurrent(generation);
            if ((this._previewReloadPending || retryStored) && !this._destroyed) {
                this._previewReloadPending = false;
                queueMicrotask(() => this._reloadImagePreview());
            }
        }
    }

    _reloadImagePreview() {
        if (!this.imagePlane || this._destroyed) return;
        if (this._previewLoading) {
            this._previewReloadPending = true;
            return;
        }
        this._disposeImagePreview();
        this._loadImagePreview();
    }

    /**
     * Re-apply the image/texture preview budget after a settings change.
     * Oversized sources drop back to the plain frame; a raised budget (or a
     * new resolution ceiling) re-decodes the picture at the new size.
     */
    async applyImagePreviewLimit(configured = undefined) {
        if (!this.imagePlane || this._destroyed) return false;
        const files = this.grid?.modules?.get('core.files');
        if (!files) return false;
        const limits = previewLimits(files, configured);
        const authoritativeSize = await files.api.getAuthoritativeFileSize?.(this.id, this.data);
        if (this._destroyed || !this.imagePlane) return false;
        this._imagePreviewLimits = limits;
        // A decode already in flight captured the previous budget. Retire it
        // here so it cannot paint an over-budget or over-resolution texture
        // after this call decides what the preview should be.
        this._imagePreviewGeneration = (this._imagePreviewGeneration || 0) + 1;
        if (Number(authoritativeSize ?? this.data.size) > limits.imageMaxBytes) {
            this._pendingImagePreviewLimits = undefined;
            this._previewReloadPending = false;
            this._disposeImagePreview();
            return false;
        }
        // Resolution ceilings are baked into the decoded texture, so a loaded
        // preview has to be rebuilt rather than merely re-checked.
        this._pendingImagePreviewLimits = configured === undefined ? undefined : limits;
        this._reloadImagePreview();
        return true;
    }

    // Preserve an image's natural proportions while fitting it inside the
    // existing frame instead of stretching every format to landscape.
    _fitImagePlane(image) {
        if (!this.imagePlane) return;
        const width = image?.naturalWidth || image?.videoWidth || image?.width || 0;
        const height = image?.naturalHeight || image?.videoHeight || image?.height || 0;
        if (!width || !height) return;

        const imageAspect = width / height;
        const frameAspect = 0.55 / 0.4;
        this.imagePlane.scale.set(
            Math.min(1, imageAspect / frameAspect),
            Math.min(1, frameAspect / imageAspect),
            1
        );
    }

    // A handful-of-pixels copy of the image, upscaled with nearest-filter:
    // recognizable as "there is an image here" without exposing content.
    _makeLowResTexture(image) {
        const canvas = document.createElement('canvas');
        const width = image.naturalWidth || image.width;
        const height = image.naturalHeight || image.height;
        const aspect = (width / height) || 1;
        canvas.width = 14;
        canvas.height = Math.max(2, Math.round(14 / aspect));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        const texture = new THREE.CanvasTexture(canvas);
        texture.generateMipmaps = false;
        texture.minFilter = THREE.NearestFilter;
        texture.magFilter = THREE.NearestFilter;
        texture.colorSpace = THREE.SRGBColorSpace;
        return texture;
    }

    async _createAnimatedWorldTexture(image, blob) {
        const width = image?.naturalWidth || image?.width || 0;
        const height = image?.naturalHeight || image?.height || 0;
        const documentRef = globalThis.document;
        if (!width || !height || !documentRef?.createElement) return null;

        const rendererLimit = Number(this.grid?.modules?.get('core.scene')
            ?.renderer?.capabilities?.maxTextureSize);
        const animatedLimit = previewLimits(
            this.grid?.modules?.get('core.files'),
            this._imagePreviewLimits).animatedImageMaxDimension;
        const size = constrainImagePreviewDimensions(
            width,
            height,
            Number.isFinite(rendererLimit)
                ? Math.min(animatedLimit, rendererLimit)
                : animatedLimit
        );
        const canvas = documentRef.createElement('canvas');
        canvas.width = size.width;
        canvas.height = size.height;
        const context = canvas.getContext('2d');
        if (!context) return null;
        context.drawImage(image, 0, 0, size.width, size.height);

        const Decoder = globalThis.ImageDecoder;
        // GIF loop behavior is an authored Grid property, so decode those
        // frames explicitly. Other animated browser formats keep their native
        // repetition semantics through the mounted HTML image fallback below.
        if (Decoder && blob?.arrayBuffer && isGifType(this.data.mimeType, this.data.name)) {
            let decoder = null;
            try {
                const gifBytes = new Uint8Array(await blob.arrayBuffer());
                decoder = new Decoder({
                    data: gifBytes,
                    type: blob.type || 'image/gif'
                });
                await decoder.tracks.ready;
                const track = decoder.tracks.selectedTrack;
                if (track?.frameCount > 1) {
                    const result = await decoder.decode({ frameIndex: 0 });
                    if (this._destroyed) {
                        result.image.close();
                        decoder.close();
                        return null;
                    }
                    context.drawImage(result.image, 0, 0, size.width, size.height);
                    this._animatedImageDecoder = decoder;
                    this._animatedImageFrameCount = track.frameCount;
                    this._animatedImageFrameIndex = 0;
                    this._animatedImageFrameDuration = Math.max(
                        Number(result.image.duration) / 1_000_000 || 0.1,
                        0.02
                    );
                    result.image.close();
                    // GIF delays live in the block stream. Reading them from
                    // bytes is linear and allocation-bounded; decoding up to
                    // 4096 full pixel frames here made first paint needlessly
                    // expensive. Oversized or malformed timing tables use one
                    // deterministic uniform cadence without allocating an
                    // entry for every frame.
                    const durations = readGifFrameDurations(gifBytes);
                    this._animatedImageFrameDurations =
                        durations?.length === track.frameCount ? durations : null;
                    this._animatedImageUniformFrameDuration =
                        this._animatedImageFrameDuration;
                    decoder = null;
                }
            } catch (e) {
                // Fall through to the live DOM source on older/non-WebCodecs
                // runtimes or malformed files that the browser <img> accepts.
            } finally {
                decoder?.close?.();
            }
        }

        const texture = new THREE.CanvasTexture(canvas);
        texture.generateMipmaps = false;
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.colorSpace = THREE.SRGBColorSpace;

        this._animatedImageCanvas = canvas;
        this._animatedImageContext = context;
        this._animatedImageElapsed = 0;
        if (!this._animatedImageDecoder) {
            this._animatedImageSource = image;
            this._mountAnimatedImageSource(image);
        }
        return texture;
    }

    _mountAnimatedImageSource(image) {
        const body = globalThis.document?.body;
        if (!image || !body?.appendChild || image.isConnected) return;
        image.setAttribute?.('aria-hidden', 'true');
        image.setAttribute?.('data-grid-animated-preview', this.id);
        if (image.style) {
            image.style.cssText =
                'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0.001;' +
                'pointer-events:none;z-index:-1;';
        }
        body.appendChild(image);
    }

    _sharedFilePresentationElapsed(deltaTime = 0) {
        const replicated = this.mediaPlaybackRuntime()?.getVisualElapsed?.(deltaTime);
        if (Number.isFinite(replicated)) {
            this._filePresentationSynchronized = true;
            return Math.max(0, replicated);
        }
        this._filePresentationSynchronized = false;
        const elapsed = Number.isFinite(deltaTime) ? Math.max(0, deltaTime) : 0;
        this._filePresentationTime.time =
            Math.max(0, Number(this._filePresentationTime.time) || 0) + elapsed;
        return this._filePresentationTime.time;
    }

    _updateAnimatedImageTexture(deltaTime = 0, sharedElapsed = null) {
        if (!this._previewNeedsFrameUpdates || this._destroyed || this.data.imageHidden === true) return;
        if (!this.mesh?.visible || !this.imagePlane?.visible) return;
        if (this.imagePlane.material?.map !== this._previewTexture) return;

        if (this._animatedImageDecoder) {
            if (this._animatedImageDecodePending) return;
            const mayUseSharedPhase = this.data.syncVisualTime !== false
                && Number.isFinite(sharedElapsed)
                && this._filePresentationSynchronized === true;
            if (mayUseSharedPhase && this._animatedImageFrameCount > 0) {
                // The replicated phase is already advanced at the authority's
                // authored animation rate. Applying the rate again here would
                // square it and make live speed changes jump with session age.
                const elapsed = sharedElapsed;
                const options = { loop: this.animationLoops() };
                const resolved = this._animatedImageFrameDurations?.length
                    ? resolveAnimatedFrameAtTime(
                        this._animatedImageFrameDurations, elapsed, options)
                    : resolveUniformAnimatedFrameAtTime(
                        this._animatedImageFrameCount,
                        this._animatedImageUniformFrameDuration
                            || this._animatedImageFrameDuration,
                        elapsed,
                        options
                    );
                this._animatedImageElapsed = resolved.elapsed;
                if (resolved.frameIndex !== this._animatedImageFrameIndex) {
                    this._decodeAnimatedImageFrame(resolved.frameIndex);
                }
                return;
            }
            this._animatedImageElapsed += Number.isFinite(deltaTime)
                ? Math.max(deltaTime, 0) * this.animationSpeed()
                : 0;
            if (this._animatedImageElapsed < this._animatedImageFrameDuration) return;

            let nextFrame = this._animatedImageFrameIndex + 1;
            if (nextFrame >= this._animatedImageFrameCount) {
                if (!this.animationLoops()) {
                    this._animatedImageElapsed = 0;
                    return;
                }
                nextFrame = 0;
            }
            this._animatedImageElapsed %= this._animatedImageFrameDuration;
            this._decodeAnimatedImageFrame(nextFrame);
            return;
        }

        if (this._animatedImageSource && this._animatedImageContext && this._animatedImageCanvas) {
            // GIFs rarely exceed 30 fps. Avoid a full canvas copy on every
            // high-refresh display frame while keeping their authored cadence.
            if (Number.isFinite(deltaTime) && deltaTime > 0) {
                this._animatedImageElapsed += deltaTime;
                if (this._animatedImageElapsed < 1 / 30) return;
                this._animatedImageElapsed %= 1 / 30;
            }
            try {
                this._animatedImageContext.drawImage(
                    this._animatedImageSource,
                    0,
                    0,
                    this._animatedImageCanvas.width,
                    this._animatedImageCanvas.height
                );
            } catch (e) {
                return; // decoder/source disappeared during teardown
            }
        }

        // Schedule the current decoded/canvas frame for upload to the world.
        this._previewTexture.needsUpdate = true;
    }

    async _decodeAnimatedImageFrame(frameIndex) {
        const decoder = this._animatedImageDecoder;
        if (!decoder || this._animatedImageDecodePending) return;

        this._animatedImageDecodePending = true;
        let frame = null;
        try {
            const result = await decoder.decode({ frameIndex });
            frame = result.image;
            if (this._destroyed || decoder !== this._animatedImageDecoder) return;
            this._animatedImageContext.drawImage(
                frame,
                0,
                0,
                this._animatedImageCanvas.width,
                this._animatedImageCanvas.height
            );
            this._animatedImageFrameIndex = frameIndex;
            this._animatedImageFrameDuration = Math.max(
                Number(frame.duration) / 1_000_000 || 0.1,
                0.02
            );
            this._previewTexture.needsUpdate = true;
        } catch (e) {
            // Closing/reloading an entity can reject an in-flight decode.
        } finally {
            frame?.close?.();
            if (decoder === this._animatedImageDecoder) {
                this._animatedImageDecodePending = false;
            }
        }
    }

    _disposeImagePreview() {
        this._previewNeedsFrameUpdates = false;
        this._previewLoaded = false;
        this._animatedImageSource?.remove?.();
        this._animatedImageSource = null;
        this._animatedImageCanvas = null;
        this._animatedImageContext = null;
        this._animatedImageElapsed = 0;
        this._animatedImageDecoder?.close?.();
        this._animatedImageDecoder = null;
        this._animatedImageDecodePending = false;
        this._animatedImageFrameCount = 0;
        this._animatedImageFrameIndex = 0;
        this._animatedImageFrameDuration = 0;
        this._animatedImageFrameDurations = null;
        this._animatedImageUniformFrameDuration = 0;
        setImageMap(this.imagePlane, null);
        this._previewTexture?.dispose();
        this._lowResTexture?.dispose();
        if (this._pendingPreviewTexture && this._pendingPreviewTexture !== this._previewTexture) {
            this._pendingPreviewTexture.dispose();
        }
        this._previewTexture = null;
        this._lowResTexture = null;
        this._pendingPreviewTexture = null;
        if (this._previewObjectUrl) {
            URL.revokeObjectURL(this._previewObjectUrl);
            this._previewObjectUrl = null;
        }
    }

    // Image privacy toggle (data.imageHidden, persisted): hidden images
    // render the low-res thumbnail instead of the full picture.
    applyImageHidden() {
        if (!this.imagePlane) return;
        const hidden = this.data.imageHidden === true;
        const texture = (hidden ? this._lowResTexture : this._previewTexture) || this._previewTexture;
        if (!texture) return; // preview not loaded yet — applied on load
        setImageMap(this.imagePlane, texture);
    }

    toggleImageHidden() {
        if (!this.imagePlane) return;
        this.data.imageHidden = !this.data.imageHidden;
        this.applyImageHidden();
        this.grid?.modules?.get('core.spaces')?.api?.commitEntityTransform?.(this.id);
    }

    // Upright screen (small billboard TV) that plays the actual video via a
    // VideoTexture once playback starts. Controls bar hangs below the frame.
    createVideoMesh() {
        const group = new THREE.Group();
        this.mediaKind = 'video';

        // Frame
        const frame = new THREE.Mesh(
            new THREE.BoxGeometry(0.94, 0.57, 0.05),
            new THREE.MeshStandardMaterial({ color: 0x15151d, roughness: 0.4, metalness: 0.2 })
        );
        frame.userData.fileBezel = true;
        this.bezelMesh = frame;
        group.add(frame);

        // Screen (front face); the video texture lands here on first play.
        this.screenMesh = new THREE.Mesh(
            new THREE.PlaneGeometry(0.88, 0.495),
            new THREE.MeshBasicMaterial({ color: 0x05060c, side: THREE.DoubleSide })
        );
        this.screenMesh.position.z = 0.028;
        group.add(this.screenMesh);
        this.applyBezelVisibility();

        // Big translucent play affordance, hidden while playing.
        const playShape = new THREE.Shape();
        playShape.moveTo(-0.05, -0.07);
        playShape.lineTo(-0.05, 0.07);
        playShape.lineTo(0.08, 0);
        playShape.lineTo(-0.05, -0.07);
        this.playOverlay = new THREE.Mesh(
            new THREE.ShapeGeometry(playShape),
            new THREE.MeshBasicMaterial({
                color: 0xffffff,
                side: THREE.DoubleSide,
                transparent: true,
                opacity: 0.75
            })
        );
        this.playOverlay.position.z = 0.032;
        // Clicking the big triangle starts playback (routed through the
        // media controls like the bar's own button). It hides while playing,
        // so the screen stays grabbable for drag-moves during playback.
        this.playOverlay.userData.mediaAction = 'toggle';
        group.add(this.playOverlay);

        this._buildMediaControls(group, { width: 0.94, y: -0.375, z: 0.01 });

        group.position.y = 0.85;
        return group;
    }

    // Round visualizer puck: a ring of bars that dance to the audio spectrum
    // while playing (gentle idle wave otherwise) around a glowing core.
    createAudioMesh() {
        const group = new THREE.Group();
        this.mediaKind = 'audio';

        // Base plate
        const base = new THREE.Mesh(
            new THREE.CylinderGeometry(0.26, 0.28, 0.04, 32),
            new THREE.MeshStandardMaterial({ color: 0x15151d, roughness: 0.4, metalness: 0.2 })
        );
        group.add(base);

        // Spectrum bars around the rim. Geometry is shifted so the origin is
        // at the bottom — scale.y then maps 1:1 to bar height.
        this.vizBars = [];
        const barCount = 20;
        for (let i = 0; i < barCount; i++) {
            const angle = (i / barCount) * Math.PI * 2;
            const barGeometry = new THREE.BoxGeometry(0.025, 1, 0.025);
            barGeometry.translate(0, 0.5, 0);
            const bar = new THREE.Mesh(barGeometry, new THREE.MeshStandardMaterial({
                color: 0x6366f1,
                emissive: 0x6366f1,
                emissiveIntensity: 0.5,
                roughness: 0.4
            }));
            bar.position.set(Math.cos(angle) * 0.19, 0.02, Math.sin(angle) * 0.19);
            bar.scale.y = 0.05;
            group.add(bar);
            this.vizBars.push(bar);
        }

        // Glowing core: click to play/pause. While playing it deforms —
        // vertices ripple along spectrum-driven waves (see
        // _updateCoreDeformation), so the resolution is high enough for the
        // ripples to read as a liquid blob rather than faceted spikes.
        const coreGeometry = new THREE.SphereGeometry(0.055, 48, 32);
        this.vizCore = new THREE.Mesh(
            coreGeometry,
            new THREE.MeshStandardMaterial({
                color: 0xffffff,
                emissive: 0xc7c9ff,
                emissiveIntensity: 0.8,
                roughness: 0.2
            })
        );
        this.vizCore.position.y = 0.14;
        this.vizCore.userData.mediaAction = 'toggle';
        group.add(this.vizCore);

        // Unit directions of the undeformed sphere (radius is uniform), so
        // per-frame displacement is a cheap dir * radius * wave write.
        this._coreDirs = coreGeometry.attributes.position.array.slice();
        for (let i = 0; i < this._coreDirs.length; i += 3) {
            const len = Math.hypot(this._coreDirs[i], this._coreDirs[i + 1], this._coreDirs[i + 2]) || 1;
            this._coreDirs[i] /= len;
            this._coreDirs[i + 1] /= len;
            this._coreDirs[i + 2] /= len;
        }
        this._coreRadius = 0.055;
        this._coreDeform = 0;

        // Fat invisible hit proxy so the small dot is easy to click.
        const coreHit = new THREE.Mesh(
            new THREE.SphereGeometry(0.1, 12, 8),
            new THREE.MeshBasicMaterial({ visible: false })
        );
        coreHit.position.copy(this.vizCore.position);
        coreHit.userData.mediaAction = 'toggle';
        group.add(coreHit);

        // Controls float in front of the puck, facing +z like the video bar.
        this._buildMediaControls(group, { width: 0.62, y: 0.02, z: 0.36 });

        group.position.y = 0.5;
        return group;
    }

    // --- Media playback (video + audio share everything below) ---

    isMediaFile() {
        const mimeType = this.data.mimeType || '';
        return mimeType.startsWith('audio/') || mimeType.startsWith('video/');
    }

    supportsSynchronizedVisualPresentation() {
        return isGifType(this.data.mimeType, this.data.name)
            || this.is3DModelFile();
    }

    supportsAnimationLoop() {
        return isLoopableAnimationType(this.data.mimeType, this.data.name);
    }

    animationLoops() {
        return this.data.loopAnimation === true;
    }

    supportsAutoplay() {
        return resolveMimeType(this.data.mimeType, this.data.name).startsWith('video/');
    }

    autoplayEnabled() {
        return this.supportsAutoplay() && this.data.autoplay === true;
    }

    _setAutoplayState(state = 'idle', message = '') {
        const nextState = String(state || 'idle');
        const nextMessage = String(message || '');
        if (this.autoplayState === nextState && this.autoplayStatusMessage === nextMessage) return;
        this.autoplayState = nextState;
        this.autoplayStatusMessage = nextMessage;
        this.autoplayBlocked = nextState === 'blocked';
        if (this.mesh?.userData) {
            this.mesh.userData.autoplayState = nextState;
            this.mesh.userData.autoplayBlocked = this.autoplayBlocked;
        }
        if (this.playOverlay?.material?.color) {
            this.playOverlay.material.color.setHex(this.autoplayBlocked ? 0xffb347 : 0xffffff);
        }
        this.grid?.modules?.emit?.('file:autoplay-state-changed', {
            entityId: this.id,
            state: nextState,
            message: nextMessage
        });
    }

    _cancelAutoplayAttempt() {
        this._autoplayAttemptId = (this._autoplayAttemptId || 0) + 1;
        this._autoplayRetryAvailable = false;
        this._autoplayTransferReady = false;
        this._autoplayDownloadAdmitted = null;
        this._setAutoplayState('idle');
    }

    applyAutoplay() {
        if (!this.supportsAutoplay()) return false;
        clearTimeout(this._autoplayTimer);
        this._autoplayTimer = null;

        const attemptId = (this._autoplayAttemptId || 0) + 1;
        this._autoplayAttemptId = attemptId;
        this._autoplayRetryAvailable = this.autoplayEnabled();
        this._autoplayTransferReady = false;
        this._autoplayDownloadAdmitted = null;
        if (!this.autoplayEnabled()) {
            this._setAutoplayState('idle');
            return true;
        }

        this._setAutoplayState('attempting');
        void this._attemptAutoplay(attemptId, { afterTransfer: false });
        return true;
    }

    retryAutoplayAfterTransfer() {
        if (!this.autoplayEnabled() || !this._autoplayRetryAvailable || this._destroyed) return false;
        const attemptId = this._autoplayAttemptId || 0;
        if (this.autoplayState === 'attempting') {
            // A very small/cached transfer can finish before the initial media
            // lookup reports its miss. Let that attempt consume this signal.
            this._autoplayTransferReady = true;
            return true;
        }
        if (this.autoplayState !== 'waiting') return false;
        this._autoplayRetryAvailable = false;
        this._autoplayTransferReady = false;
        this._setAutoplayState('attempting');
        void this._attemptAutoplay(attemptId, { afterTransfer: true });
        return true;
    }

    failAutoplayAfterTransfer(snapshot = {}) {
        if (this._destroyed || !this.autoplayEnabled() || !this._autoplayRetryAvailable ||
            !['attempting', 'waiting'].includes(this.autoplayState)) return false;

        this._autoplayAttemptId = (this._autoplayAttemptId || 0) + 1;
        this._autoplayRetryAvailable = false;
        this._autoplayTransferReady = false;
        this._autoplayDownloadAdmitted = false;
        const reason = String(snapshot.error || snapshot.reason || '').trim();
        this._setAutoplayState('failed', reason
            ? `Video download failed: ${reason}`
            : 'Video download did not complete');
        return true;
    }

    async _attemptAutoplay(attemptId, { afterTransfer = false } = {}) {
        if (this._destroyed || !this.autoplayEnabled() || attemptId !== this._autoplayAttemptId) {
            return false;
        }
        this.registerMediaPlaybackReplication();
        const synchronized = this.mediaPlaybackRuntime();
        if (synchronized?.usesSharedPlayback?.()) {
            if (!synchronized.context?.replication?.isAuthority?.()) {
                this._setAutoplayState('waiting', 'Waiting for synchronized playback state');
                return true;
            }
            const accepted = await synchronized.requestCommand('play');
            if (attemptId === this._autoplayAttemptId) {
                this._setAutoplayState(accepted ? 'idle' : 'failed',
                    accepted ? '' : 'Synchronized autoplay was rejected');
            }
            return accepted;
        }

        const ready = await this._ensureMedia({ automatic: true });
        if (this._destroyed || !this.autoplayEnabled() || attemptId !== this._autoplayAttemptId) {
            return false;
        }
        if (!ready || !this._media?.el) {
            if (!afterTransfer && this._autoplayTransferReady && this._autoplayRetryAvailable) {
                this._autoplayRetryAvailable = false;
                this._autoplayTransferReady = false;
                return await this._attemptAutoplay(attemptId, { afterTransfer: true });
            }

            if (this._autoplayDownloadAdmitted === false) {
                this._autoplayRetryAvailable = false;
                this._setAutoplayState('failed', 'Automatic video download was not admitted');
                return false;
            }

            let bytesAreLocal = this.data.state === 'local';
            if (!bytesAreLocal && this.data.hash) {
                try {
                    bytesAreLocal = await this.grid?.modules?.get('core.files')?.api
                        ?.hasBlobFor?.(this.data.hash) === true;
                } catch { /* a missing file module remains a wait/failure state */ }
            }
            if (this._destroyed || attemptId !== this._autoplayAttemptId) return false;
            if (!afterTransfer && !bytesAreLocal) {
                this._setAutoplayState('waiting', 'Waiting for the video download');
            } else {
                this._autoplayRetryAvailable = false;
                this._setAutoplayState('failed', 'Autoplay could not prepare this video');
            }
            return false;
        }

        this._autoplayRetryAvailable = false;
        this._autoplayTransferReady = false;
        try {
            await this._media.el.play();
            if (attemptId === this._autoplayAttemptId) this._setAutoplayState('idle');
            return true;
        } catch (error) {
            if (this._destroyed || attemptId !== this._autoplayAttemptId) return false;
            const policyBlocked = error?.name === 'NotAllowedError' ||
                /notallowed|user gesture|user interaction/i.test(String(error?.message || error || ''));
            if (policyBlocked) {
                this._setAutoplayState('blocked', 'Browser blocked unmuted autoplay; press Play');
                if (this._autoplayNotifiedAttemptId !== attemptId) {
                    this._autoplayNotifiedAttemptId = attemptId;
                    this.grid?.modules?.get('core.ui')?.api?.showNotification?.(
                        `Autoplay blocked for ${this.data.name || 'video'} — press Play`, 4000);
                }
            } else {
                this._setAutoplayState('failed', error?.message || 'Autoplay failed');
            }
            return false;
        }
    }

    animationSpeed() {
        return normalizeAnimationSpeed(this.data.animationSpeed);
    }

    supportsBezel() {
        const mimeType = resolveMimeType(this.data.mimeType, this.data.name);
        return mimeType.startsWith('image/') || mimeType.startsWith('video/');
    }

    bezelVisible() {
        return this.data.showBezel === true;
    }

    applyBezelVisibility() {
        // A bezel-free object is the textured plane itself. DoubleSide keeps
        // the reverse face visible; viewing the shared UVs from behind gives
        // the requested horizontally flipped image/video rather than a blank
        // or opaque backing plate.
        const surface = this.imagePlane || this.screenMesh;
        if (!this.bezelMesh && surface?.parent) {
            // Entities survive core.files hot reloads. Recover the untagged
            // frame created by an older FileEntity definition so the new
            // property also works without respawning the object.
            this.bezelMesh = surface.parent.children.find(
                (child) => child.userData?.fileBezel === true
            ) || surface.parent.children.find(
                (child) => child !== surface && child.isMesh
                    && child.geometry?.type === 'BoxGeometry'
            ) || null;
        }
        if (this.bezelMesh) this.bezelMesh.visible = this.bezelVisible();
        if (surface?.material) {
            surface.material.side = THREE.DoubleSide;
            // Adopt the single-pass optimization for live image entities that
            // survived a core.files hot reload.
            surface.material.forceSinglePass = true;
        }
        this.nameTag?.refreshBounds?.(this.mesh);
    }

    applyAnimationLoop() {
        if (this.mediaKind === 'video' && this._media?.el) {
            this._media.el.loop = this.animationLoops();
        }
        this.mediaPlaybackRuntime()?.syncAuthoredSettings?.();
        if (isGifType(this.data.mimeType, this.data.name)) {
            this._reloadImagePreview();
        }
    }

    isMediaPlaying() {
        const el = this._media?.el;
        return !!(el && !el.paused && !el.ended);
    }

    registerMediaPlaybackReplication() {
        if ((!this.isMediaFile() && !this.supportsSynchronizedVisualPresentation())
            || this._destroyed) return false;
        return this.grid?.modules?.get('core.files')?.api
            ?.registerMediaPlaybackEntity?.(this) === true;
    }

    unregisterMediaPlaybackReplication() {
        return this.grid?.modules?.get('core.files')?.api
            ?.unregisterMediaPlaybackEntity?.(this.id) === true;
    }

    mediaPlaybackRuntime() {
        return this.grid?.modules?.get('core.files')?.api
            ?.getMediaPlaybackRuntime?.(this.id) || null;
    }

    _buildMediaControls(group, { width, y, z }) {
        const volumeOptions = this.mediaKind === 'video' || this.mediaKind === 'audio'
            ? {
                initialVolume: this.globalPlaybackVolume(),
                onVolume: (volume) => this.setGlobalPlaybackVolume(volume),
                onVolumeCommit: (volume) => this.setGlobalPlaybackVolume(volume, {
                    commit: true
                })
            }
            : {};
        this.mediaControls = new MediaControls(this.grid, this.id, {
            width,
            onToggle: () => this.togglePlayback(),
            onSeek: (fraction) => this.seekToFraction(fraction),
            ...volumeOptions
        });
        this.mediaControls.group.position.set(0, y, z);
        group.add(this.mediaControls.group);
        this.applyMediaControlsVisibility();
    }

    // Live file entities survive a core.files reload. Rebuild an older media
    // bar that predates its sound control; subsequent reloads keep the
    // already-current controls and their shared volume display.
    refreshMediaControls() {
        const layout = this.mediaKind === 'video'
            ? { width: 0.94, y: -0.375, z: 0.01 }
            : this.mediaKind === 'audio'
                ? { width: 0.62, y: 0.02, z: 0.36 }
                : null;
        if (!layout || !this.mediaControls
            || this.mediaControls.hasVolumeControl === true) return false;
        const parent = this.mediaControls.group?.parent;
        if (!parent) return false;
        this.mediaControls.dispose();
        this.mediaControls = null;
        this._buildMediaControls(parent, layout);
        return true;
    }

    // Control-bar visibility (data.showMediaControls, default on). A plain
    // click on the object body toggles it; hidden controls drop out of
    // the raycast (scene collects clickables via traverseVisible), so they
    // can't swallow clicks while invisible.
    mediaControlsVisible() {
        return this.data.showMediaControls !== false;
    }

    applyMediaControlsVisibility() {
        if (this.mediaControls) {
            this.mediaControls.group.visible = this.mediaControlsVisible();
        }
    }

    toggleMediaControls() {
        this.data.showMediaControls = !this.mediaControlsVisible();
        this.applyMediaControlsVisibility();
        this.grid?.modules?.get('core.spaces')?.api?.commitEntityTransform?.(this.id);
    }

    async togglePlayback({ localOnly = false, assertAuthorized } = {}) {
        // A sandbox playback command must never fall through to the normal
        // user-initiated peer transfer when local bytes disappear mid-request.
        if (localOnly && !(await this._ensureMedia({ localOnly: true }))) return false;
        // A sandbox grant or world selection may be revoked while media setup
        // awaits local storage. Recheck before starting any playback action.
        assertAuthorized?.();
        // A deliberate Play/Pause action supersedes any pending automatic
        // attempt and clears its transient blocked/waiting state.
        this._cancelAutoplayAttempt();
        this.registerMediaPlaybackReplication();
        const runtime = this.mediaPlaybackRuntime();
        if (runtime?.usesSharedPlayback?.()) {
            return await runtime.requestCommand('toggle');
        }
        if (this.isMediaPlaying()) {
            this._media.el.pause();
            return true;
        }

        if (!(await this._ensureMedia({ localOnly }))) return false;
        assertAuthorized?.();

        // Autoplay policy can leave the shared AudioContext suspended until
        // a user gesture — we're inside one right now, so resume it.
        const context = this._media.audioNode?.context;
        if (context?.state === 'suspended') {
            try { await context.resume(); } catch (e) { /* keep going */ }
        }
        assertAuthorized?.();

        try {
            await this._media.el.play();
            return true;
        } catch (e) {
            console.warn('[FileEntity] Media playback failed:', e);
            this.grid?.modules?.get('core.ui')?.api?.showNotification?.(
                `Could not play ${this.data.name || 'media'}`, 3000);
            return false;
        }
    }

    async seekToFraction(fraction, { localOnly = false, assertAuthorized } = {}) {
        if (!(await this._ensureMedia({ localOnly }))) return false;
        assertAuthorized?.();
        const el = this._media.el;

        // Scrubbing an element that was just created: duration is unknown
        // until the metadata arrives, so a seek would silently no-op.
        if (!(Number.isFinite(el.duration) && el.duration > 0)) {
            await new Promise((resolve) => {
                const done = () => {
                    el.removeEventListener('loadedmetadata', done);
                    clearTimeout(timer);
                    resolve();
                };
                const timer = setTimeout(done, 3000);
                el.addEventListener('loadedmetadata', done);
            });
        }

        // The metadata wait can outlive the sandbox grant or selected world.
        assertAuthorized?.();
        if (this._media?.el === el && Number.isFinite(el.duration) && el.duration > 0) {
            const seconds = THREE.MathUtils.clamp(Number(fraction) || 0, 0, 1) * el.duration;
            this.registerMediaPlaybackReplication();
            const runtime = this.mediaPlaybackRuntime();
            if (runtime?.usesSharedPlayback?.()) {
                return await runtime.requestCommand('seek', { seconds });
            }
            el.currentTime = seconds;
            return true;
        }
        return false;
    }

    playbackRate() {
        const rate = Number(this.data.playbackRate ?? 1);
        return Number.isFinite(rate) ? THREE.MathUtils.clamp(rate, 0.1, 4) : 1;
    }

    applyPlaybackRate() {
        const rate = this.playbackRate();
        this.data.playbackRate = rate;
        const runtime = this.mediaPlaybackRuntime();
        if (runtime) runtime.syncAuthoredSettings();
        else if (this._media?.el) {
            this._media.el.defaultPlaybackRate = rate;
            this._media.el.playbackRate = rate;
        }
        return rate;
    }

    globalPlaybackVolume() {
        const volume = Number(this.data.volume ?? 1);
        return Number.isFinite(volume) ? THREE.MathUtils.clamp(volume, 0, 1) : 1;
    }

    setGlobalPlaybackVolume(volume, { commit = false } = {}) {
        const parsed = Number(volume);
        this.data.volume = Number.isFinite(parsed)
            ? THREE.MathUtils.clamp(parsed, 0, 1)
            : 1;
        this.applyVolume();
        if (commit) {
            const entities = this.grid?.modules?.get('core.entities');
            const parent = this.data.parentDir
                ? entities?.api?.get?.(this.data.parentDir)
                : null;
            const meta = parent?.children?.find?.(
                (child) => child.cid === this.data.childId
            );
            if (meta) {
                if (this.data.volume === 1) delete meta.volume;
                else meta.volume = this.data.volume;
                parent._commitRoot?.();
                return;
            }
            this.grid?.modules?.get('core.spaces')?.api
                ?.commitEntityTransform?.(this.id);
        }
    }

    applyVolume() {
        this.mediaControls?.syncVolume?.(this.globalPlaybackVolume());
        if (!this._media) return;
        // 1 = normal (shown as 100 in Properties); higher boosts. The
        // slider stops at 5 (500) but typed values are unbounded. Boost
        // works through the Web Audio gain node; the bare-element fallback
        // can't exceed 1 (HTMLMediaElement throws). The video bar edits the
        // shared 0..1 portion of this authored level and commits it globally.
        const raw = this.data.volume ?? 1;
        const volume = Number.isFinite(raw) ? Math.max(0, raw) : 1;
        if (this._media.audioNode) {
            this._media.audioNode.setVolume(volume);
        } else {
            // The bare-element fallback misses the listener gain, so the
            // device's Sound level is folded in here instead.
            applyMediaElementVolume(this._media.el, Math.min(1, volume));
        }
    }

    // Resolve the media element, creating it on first use. Concurrent
    // callers (every mousemove of a scrub drag on a not-yet-loaded file,
    // a rapid play/pause) share the one pending setup — dropping them
    // would apply only the first gesture and lose the rest.
    async _ensureMedia({ automatic = false, localOnly = false } = {}) {
        if (this._destroyed) return false;
        if (this._media) return true;
        // Never attach a local-only caller to a pending setup that may request
        // a transfer. A normal user action may supersede a local-only setup.
        if (localOnly && this._mediaPending && !this._mediaPendingLocalOnly) return false;
        if (!localOnly && this._mediaPending && this._mediaPendingLocalOnly) {
            this._mediaSetupId = (this._mediaSetupId || 0) + 1;
            this._mediaPending = null;
            this._mediaPendingLocalOnly = false;
        }
        if (this._mediaPending && !automatic && this._mediaPendingAutomatic) {
            // A real click must not inherit a policy-limited automatic setup.
            // Retire that generation and start one user-initiated resolution;
            // its finally handler is identity-guarded and cannot clear this one.
            this._mediaSetupId = (this._mediaSetupId || 0) + 1;
            this._mediaPending = null;
            this._mediaPendingAutomatic = false;
        }
        if (!this._mediaPending) {
            const setupId = (this._mediaSetupId || 0) + 1;
            this._mediaSetupId = setupId;
            const pending = this._createMedia({ automatic, localOnly, setupId });
            const tracked = pending.finally(() => {
                if (this._mediaPending === tracked) {
                    this._mediaPending = null;
                    this._mediaPendingAutomatic = false;
                    this._mediaPendingLocalOnly = false;
                }
            });
            this._mediaPending = tracked;
            this._mediaPendingAutomatic = automatic;
            this._mediaPendingLocalOnly = localOnly;
        }
        return this._mediaPending;
    }

    // Create the hidden <video>/<audio> element and wire it into the
    // scene: audio routes through a PositionalAudio attached to this mesh
    // (proximity falloff — walk away and it fades), video frames stream
    // onto the screen plane.
    async _createMedia({ automatic = false, localOnly = false, setupId = this._mediaSetupId } = {}) {
        const resources = {
            el: null,
            url: null,
            revokeUrl: false,
            audioNode: null,
            analyser: null,
            texture: null,
            metadataHandler: null
        };
        const setupIsCurrent = () => !this._destroyed && setupId === this._mediaSetupId;
        try {
            const files = this.grid?.modules?.get('core.files');
            let url = null;
            let revokeUrl = false;
            const hasStoredBlob = this.data.hash
                ? await files?.api?.hasBlobFor?.(this.data.hash)
                : false;
            if (!setupIsCurrent()) return false;
            if (hasStoredBlob) {
                // Stream media from the local HTTP blob store. This preserves
                // Range requests and avoids materializing a large movie/audio
                // file as a renderer-owned Blob after a resumed download.
                url = files.api.getBlobUrl?.(this.data.hash, {
                    mimeType: this.data.mimeType,
                    name: this.data.name
                }) || null;
            }
            if (!url) {
                const blob = await files?.api?.ensureBlob?.(this.id, {
                    hash: this.data.hash,
                    mimeType: this.data.mimeType
                });
                if (!setupIsCurrent()) return false;
                if (blob) {
                    url = URL.createObjectURL(blob);
                    revokeUrl = true;
                    resources.url = url;
                    resources.revokeUrl = true;
                }
            }
            if (!url) {
                if (localOnly) return false;
                // Automatic playback participates in the normal automatic-
                // download queue and policy. A deliberate Play remains a
                // user-initiated transfer with its existing notification.
                if (automatic) {
                    const admitted = await files?.api?.maybeAutoDownload?.(this.id);
                    if (!setupIsCurrent()) return false;
                    this._autoplayDownloadAdmitted = admitted === true;
                } else {
                    this.grid?.modules?.get('core.ui')?.api?.showNotification?.(
                        `Downloading ${this.data.name || 'media'}…`, 2500);
                    void this.requestTransfer();
                }
                return false;
            }
            resources.url = url;
            resources.revokeUrl = revokeUrl;
            if (!setupIsCurrent() || !this.mesh) {
                this._disposeMediaResources(resources);
                return false;
            }

            // We hold the bytes — reflect that (folder children may still
            // carry a stale 'remote' state before the async upgrade lands).
            if (this.data.state !== 'local') this.updateVisualState('local');

            const el = document.createElement(this.mediaKind === 'video' ? 'video' : 'audio');
            resources.el = el;
            if (!revokeUrl) el.crossOrigin = 'anonymous';
            el.src = url;
            el.preload = 'auto';
            el.playsInline = true;
            if (this.mediaKind === 'video') el.loop = this.animationLoops();

            // Proximity audio: same spatial model as voice chat (inverse
            // falloff), anchored to the entity so it moves with it.
            let audioNode = null;
            let analyser = null;
            const listener = this.grid?.modules?.get('core.audio')?.api?.getListener?.();
            if (listener) {
                audioNode = new THREE.PositionalAudio(listener);
                resources.audioNode = audioNode;
                audioNode.setMediaElementSource(el);
                audioNode.setRefDistance(2);
                audioNode.setRolloffFactor(1.2);
                audioNode.setMaxDistance(50);
                this.mesh.add(audioNode);
                if (this.vizBars) {
                    analyser = new THREE.AudioAnalyser(audioNode, 64);
                }
            }
            resources.analyser = analyser;

            let texture = null;
            if (this.mediaKind === 'video' && this.screenMesh) {
                texture = new THREE.VideoTexture(el);
                resources.texture = texture;
                texture.colorSpace = THREE.SRGBColorSpace;
                this.screenMesh.material.map = texture;
                this.screenMesh.material.color.setHex(0xffffff);
                this.screenMesh.material.needsUpdate = true;

                // Letterbox: shrink the screen plane to the video's aspect.
                const metadataHandler = () => {
                    if (!this.screenMesh || !el.videoWidth || !el.videoHeight) return;
                    const videoAspect = el.videoWidth / el.videoHeight;
                    const frameAspect = 0.88 / 0.495;
                    this.screenMesh.scale.set(
                        Math.min(1, videoAspect / frameAspect),
                        Math.min(1, frameAspect / videoAspect),
                        1
                    );
                };
                resources.metadataHandler = metadataHandler;
                el.addEventListener('loadedmetadata', metadataHandler);
            }

            if (!setupIsCurrent()) {
                this._disposeMediaResources(resources);
                return false;
            }
            this._media = resources;
            this.mediaPlaybackRuntime()?.bindElement?.(el);
            this.applyVolume();
            return true;
        } catch (e) {
            if (this._media === resources) this._media = null;
            this._disposeMediaResources(resources);
            console.warn('[FileEntity] Failed to set up media playback:', e);
            return false;
        }
    }

    _disposeMediaResources(resources) {
        if (!resources) return;
        const { el, url, revokeUrl, audioNode, texture, metadataHandler } = resources;
        this.mediaPlaybackRuntime()?.unbindElement?.(el);
        if (el && metadataHandler) el.removeEventListener?.('loadedmetadata', metadataHandler);
        try { el?.pause?.(); } catch (e) { /* already gone */ }
        el?.removeAttribute?.('src');
        el?.load?.();
        if (revokeUrl && url) URL.revokeObjectURL(url);
        if (audioNode) {
            try { audioNode.disconnect(); } catch (e) { /* not connected */ }
            audioNode.removeFromParent();
        }
        if (texture && this.screenMesh?.material?.map === texture) {
            this.screenMesh.material.map = null;
            this.screenMesh.material.color?.setHex?.(0x05060c);
            this.screenMesh.material.needsUpdate = true;
        }
        texture?.dispose();
    }

    _disposeMedia() {
        if (!this._media) return;
        const media = this._media;
        this._media = null;
        this._disposeMediaResources(media);
    }

    // Spectrum-driven bar heights while playing; a soft travelling wave and
    // dim core while idle.
    _updateVisualizer(deltaTime) {
        if (!this.vizBars) return;
        this._vizTime = (this._vizTime || 0) + deltaTime;

        const playing = this.isMediaPlaying();
        const analyser = this._media?.analyser;
        let spectrum = null;
        let average = 0;
        if (playing && analyser) {
            spectrum = analyser.getFrequencyData();
            average = analyser.getAverageFrequency() / 255;
        }

        const smoothing = 1 - Math.exp(-12 * deltaTime);
        this.vizBars.forEach((bar, i) => {
            let target;
            if (spectrum) {
                // Spread the lower ~2/3 of the spectrum around the ring
                // (the top bins are usually empty for music).
                const bin = Math.floor((i / this.vizBars.length) * spectrum.length * 0.66);
                target = 0.05 + (spectrum[bin] / 255) * 0.3;
            } else {
                target = 0.05 + 0.025 * (1 + Math.sin(this._vizTime * 2 + i * 0.7));
            }
            bar.scale.y += (target - bar.scale.y) * smoothing;
        });

        if (this.vizCore) {
            const targetScale = playing ? 1 + average * 0.6 : 1;
            const s = this.vizCore.scale.x + (targetScale - this.vizCore.scale.x) * smoothing;
            this.vizCore.scale.setScalar(s);
            this.vizCore.material.emissiveIntensity = playing ? 0.8 + average * 1.5 : 0.8;
            this._updateCoreDeformation(spectrum, average, playing, smoothing);
        }
    }

    // Liquid-blob deformation of the core while audio plays: vertices ride
    // three interfering directional waves whose amplitude follows the highs
    // and whose swell follows the bass. Fades smoothly back to a perfect
    // sphere on pause, after which the loop goes dormant (no per-vertex
    // work while idle).
    _updateCoreDeformation(spectrum, average, playing, smoothing) {
        const target = playing ? 1 : 0;
        this._coreDeform += (target - this._coreDeform) * smoothing;

        if (this._coreDeform < 0.01) {
            if (this._coreDeformed) {
                // Snap cleanly back to the base sphere once the fade ends.
                const position = this.vizCore.geometry.attributes.position;
                for (let i = 0; i < position.array.length; i++) {
                    position.array[i] = this._coreDirs[i] * this._coreRadius;
                }
                position.needsUpdate = true;
                this.vizCore.geometry.computeVertexNormals();
                this._coreDeformed = false;
            }
            return;
        }
        this._coreDeformed = true;

        // Band levels: bass swells the whole blob, treble sharpens ripples.
        let bass = average;
        let treble = average;
        if (spectrum) {
            let low = 0, high = 0;
            const split = Math.floor(spectrum.length / 4);
            for (let i = 0; i < split; i++) low += spectrum[i];
            for (let i = split; i < spectrum.length; i++) high += spectrum[i];
            bass = low / (split * 255);
            treble = high / ((spectrum.length - split) * 255);
        }

        const t = this._vizTime;
        const deform = this._coreDeform;
        const swell = deform * bass * 0.3;
        const ripple = deform * (0.14 + treble * 0.5);
        const position = this.vizCore.geometry.attributes.position;
        const dirs = this._coreDirs;

        for (let i = 0; i < position.array.length; i += 3) {
            const dx = dirs[i], dy = dirs[i + 1], dz = dirs[i + 2];
            // Three interfering waves at different frequencies/speeds give
            // an organic, non-repeating wobble.
            const wave =
                Math.sin(dx * 4.0 + dy * 2.0 + t * 3.1) +
                Math.sin(dy * 5.0 + dz * 3.0 - t * 2.3 + 1.7) +
                Math.sin(dz * 6.0 + dx * 2.5 + t * 2.7 + 3.4);
            const r = this._coreRadius * (1 + swell + (wave / 3) * ripple);
            position.array[i] = dx * r;
            position.array[i + 1] = dy * r;
            position.array[i + 2] = dz * r;
        }
        position.needsUpdate = true;
        this.vizCore.geometry.computeVertexNormals();
    }

    is3DModelFile() {
        return is3DModelType(this.data.mimeType, this.data.name);
    }

    create3DModelMesh() {
        const group = new THREE.Group();

        // Placeholder icon: shown until the real model bytes are parsed, and
        // whenever the Properties "Show model" toggle is off.
        this.placeholderGroup = new THREE.Group();

        // Placeholder cube that rotates
        const geometry = new THREE.IcosahedronGeometry(0.2, 0);
        const material = new THREE.MeshStandardMaterial({
            color: MODEL_PLACEHOLDER_COLOR,
            roughness: 0.3,
            metalness: 0.7,
            wireframe: true
        });
        this.modelPreview = new THREE.Mesh(geometry, material);
        this.placeholderGroup.add(this.modelPreview);

        // Solid inner
        const innerGeometry = new THREE.IcosahedronGeometry(0.18, 0);
        const innerMaterial = new THREE.MeshStandardMaterial({
            color: MODEL_PLACEHOLDER_INNER_COLOR,
            roughness: 0.5,
            metalness: 0.5
        });
        this.modelPreviewInner = new THREE.Mesh(innerGeometry, innerMaterial);
        this.modelPreviewInner.userData.gridModelPreviewPart = 'inner';
        this.placeholderGroup.add(this.modelPreviewInner);

        group.add(this.placeholderGroup);

        // The imported model is parsed asynchronously into this group.
        this.modelGroup = new THREE.Group();
        group.add(this.modelGroup);
        this.applyModelOrientation();

        this._load3DModelPreview();

        group.position.y = 0.5;
        return group;
    }

    async _load3DModelPreview() {
        const files = this.grid?.modules?.get('core.files');
        if (!files || this._destroyed || this._modelLoaded || this._modelLoading) return;
        const generation = this._modelPreviewGeneration || 0;
        this._modelLoading = true;
        this._setModelPreviewStatus();
        try {
            const authoritativeSize = await files.api.getAuthoritativeFileSize?.(this.id, this.data);
            if (this._destroyed || generation !== (this._modelPreviewGeneration || 0)) return;
            if (Number(authoritativeSize ?? this.data.size) > modelPreviewLimit(files)) {
                if (isGaussianSplatType(this.data.mimeType, this.data.name)) {
                    this._setModelPreviewStatus('too large for an in-world preview');
                }
                return;
            }
            // ensureBlob restores bytes from the persistent store after a
            // restart (see _loadImagePreview).
            const blob = files.api.ensureBlob
                ? await files.api.ensureBlob(this.id, { hash: this.data.hash, mimeType: this.data.mimeType })
                : files.api.getFileBlob(this.id);
            if (!blob || !this.modelGroup || this._destroyed
                || generation !== (this._modelPreviewGeneration || 0)) return;

            const vertexLimit = previewLimits(files).modelMaxVertices;
            const model = await this._parseModelBlob(blob, vertexLimit);
            if (!model || !this.modelGroup) return;
            if (this._destroyed || generation !== (this._modelPreviewGeneration || 0)) {
                this._disposeModelObject(model);
                return;
            }

            const complexity = getModelAssetComplexity(model);
            if (complexity.total > vertexLimit) {
                this._disposeModelObject(model);
                if (complexity.splats > 0) {
                    this._setModelPreviewStatus('over the configured splat limit');
                }
                console.warn(
                    `[FileEntity] Skipping complex model preview `
                    + `(${complexity.total.toLocaleString()} ${complexity.unit})`
                );
                return;
            }
            this._modelVertexCount = complexity.total;

            if (complexity.splats > 0) {
                try {
                    await this.grid?.modules?.get('core.scene')?.api
                        ?.ensureGaussianSplatRenderer?.();
                } catch (error) {
                    this._disposeModelObject(model);
                    throw error;
                }
                if (this._destroyed || generation !== (this._modelPreviewGeneration || 0)) {
                    this._disposeModelObject(model);
                    return;
                }
            }

            // Normalize to icon scale: fit inside ~0.6 units, centered on the
            // group origin (users can scale up via Properties).
            const box = getModelAssetBounds(model);
            const size = box.getSize(new THREE.Vector3());
            const maxDim = Math.max(size.x, size.y, size.z);
            if (maxDim > 0) model.scale.setScalar(0.6 / maxDim);
            getModelAssetBounds(model, box);
            model.position.sub(box.getCenter(new THREE.Vector3()));

            // The model arrives after spawn-time entityId tagging ran, so tag
            // every imported node here. Raycastable descendants and hierarchy
            // owners can then resolve the entity consistently.
            model.traverse((object) => {
                if (!object.userData.entityId) {
                    object.userData.entityId = this.id;
                }
            });
            this.modelGroup.add(model);
            this._modelObject = model;
            this._attachmentSourceDispose?.();
            this._attachmentSourceDispose = registerModelAttachmentSource(this, model, model);

            let splatDetails = null;
            model.traverse?.((object) => {
                splatDetails ||= object.userData?.gridGaussianSplat || null;
            });
            if (splatDetails?.mobileOptimized) {
                const rendered = Number(splatDetails.renderedSplatCount || 0);
                const source = Number(splatDetails.splatCount || rendered);
                this._setModelPreviewStatus(
                    splatDetails.lod
                        ? `mobile LOD preview · ${source.toLocaleString()} source splats`
                        : `mobile preview ${rendered.toLocaleString()} of ${source.toLocaleString()} splats`,
                    { error: false }
                );
            } else {
                this._setModelPreviewStatus();
            }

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
            this._setMeshOpacity({
                remote: 0.6,
                transferring: 0.7,
                unavailable: 0.3
            }[this.data.state] ?? 1);
        } catch (e) {
            if (isGaussianSplatType(this.data.mimeType, this.data.name)) {
                this._setModelPreviewStatus(e?.code === 'GAUSSIAN_SPLAT_DEVICE_BUDGET'
                    ? 'too large for this device'
                    : 'splat preview unavailable');
            }
            console.warn('[FileEntity] Failed to load 3D asset preview:', e);
        } finally {
            this._modelLoading = false;
        }
    }

    _disposeModelObject(object) {
        disposeModelAsset(object);
    }

    _setModelPreviewStatus(label = '', { error = true } = {}) {
        const status = String(label || '');
        this._modelPreviewStatus = status;
        const failed = !!status && error;
        this.modelPreview?.material?.color?.setHex(
            failed ? MODEL_PLACEHOLDER_ERROR_COLOR : MODEL_PLACEHOLDER_COLOR);
        this.modelPreviewInner?.material?.color?.setHex(
            failed ? MODEL_PLACEHOLDER_ERROR_INNER_COLOR : MODEL_PLACEHOLDER_INNER_COLOR);
        if (this.modelPreview?.userData) {
            this.modelPreview.userData.previewStatus = status || null;
            this.modelPreview.userData.previewError = failed;
        }
        const name = this.data.name || 'File';
        this.nameTag?.setName(status ? `${name} · ${status}` : name);
        this.nameTag?.refreshBounds?.(this.mesh);
    }

    _dispose3DModelPreview() {
        this._attachmentSourceDispose?.();
        this._attachmentSourceDispose = null;
        if (this.modelGroup) {
            for (const child of [...this.modelGroup.children]) this._disposeModelObject(child);
        }
        this._modelObject = null;
        this._modelLoaded = false;
        this._modelVertexCount = 0;
    }

    async applyModelPreviewLimit(limitBytes = undefined) {
        if (!this.modelGroup || this._destroyed) return false;
        const files = this.grid?.modules?.get('core.files');
        if (!files) return false;
        const authoritativeSize = await files.api.getAuthoritativeFileSize?.(this.id, this.data);
        if (this._destroyed) return false;
        const limit = modelPreviewLimit(files, limitBytes);
        // A lowered geometry budget also has to unload an already-parsed
        // model; vertex count is only known once the source has been read.
        const vertexLimit = previewLimits(files).modelMaxVertices;
        const overVertexBudget = this._modelLoaded
            && Number(this._modelVertexCount || 0) > vertexLimit;
        const overSourceBudget = Number(authoritativeSize ?? this.data.size) > limit;
        if (overSourceBudget || overVertexBudget) {
            this._modelPreviewGeneration = (this._modelPreviewGeneration || 0) + 1;
            this._dispose3DModelPreview();
            this._setModelPreviewStatus(
                isGaussianSplatType(this.data.mimeType, this.data.name)
                    ? (overSourceBudget
                        ? 'too large for an in-world preview'
                        : 'over the configured splat limit')
                    : ''
            );
            this.applyModelVisibility();
            return false;
        }
        if (!this._modelLoaded) await this._load3DModelPreview();
        return this._modelLoaded === true;
    }

    async _parseModelBlob(blob, maxSplats = undefined) {
        return await parseModelAsset(blob, {
            name: this.data.name,
            mimeType: this.data.mimeType,
            maxSplats
        }, this.grid);
    }

    // STL/PLY parse to raw geometry with no material or scene graph; wrap in
    // a lit mesh (keeping vertex colors when the file provides them).
    _meshFromGeometry(geometry) {
        return createModelGeometryMesh(geometry);
    }

    // Show the imported model when it's loaded and data.showModel isn't
    // switched off; otherwise fall back to the placeholder icon.
    applyModelVisibility() {
        const showModel = this._modelLoaded && this.data.showModel !== false;
        if (this.modelGroup) this.modelGroup.visible = showModel;
        if (this.placeholderGroup) this.placeholderGroup.visible = !showModel;
        // Placeholder and model have different extents — re-derive how far
        // below the object the name tag must hang.
        this.nameTag?.refreshBounds(this.mesh);
    }

    applyModelOrientation() {
        return applyModelOrientationToEntity(this);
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

    updateVisualState(state) {
        if (this._destroyed || !this.mesh) return false;
        this.data.state = state;

        const mainMesh = this.mesh.children[0];
        if (!mainMesh) return false;
        if (state !== 'unavailable') this._setMeshGrayscale(false);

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
                // Same for model and Gaussian-splat files: parse the real asset now.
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
                this._removeOwnerIndicator();
                this._removeProgressRing();
                this._setMeshGrayscale(true);
                break;
        }
        this.applyMissingFileState(state);
        return true;
    }

    applyStoredAppearance(options = null) {
        const stateOpacity = {
            remote: 0.6,
            transferring: 0.7,
            unavailable: 0.3
        }[this.data?.state] ?? 1;
        const appearance = options || {
            opacityMultiplier: stateOpacity,
            forceOpacity: true
        };
        const changed = super.applyStoredAppearance(appearance);
        const authored = Number(this.data?.opacity);
        const multiplier = Number(appearance.opacityMultiplier);
        const splatsChanged = applyModelAssetOpacity(
            this.modelGroup,
            (Number.isFinite(authored) ? THREE.MathUtils.clamp(authored, 0, 1) : 1)
                * (Number.isFinite(multiplier)
                    ? THREE.MathUtils.clamp(multiplier, 0, 1)
                    : 1)
        );
        return changed || splatsChanged > 0;
    }

    _setMeshOpacity(opacity) {
        this.applyStoredAppearance({
            opacityMultiplier: opacity,
            forceOpacity: true
        });
    }

    _setMeshGrayscale(grayscale) {
        this.mesh.traverse((child) => {
            if (child.material && child.material.color) {
                if (child.material.userData._fileOriginalColor === undefined) {
                    child.material.userData._fileOriginalColor = child.material.color.getHex();
                }
                if (grayscale) {
                    const color = new THREE.Color(child.material.userData._fileOriginalColor);
                    const gray = (color.r + color.g + color.b) / 3;
                    child.material.color.setRGB(gray, gray, gray);
                } else {
                    child.material.color.setHex(child.material.userData._fileOriginalColor);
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

        const sharedElapsed = this._sharedFilePresentationElapsed(deltaTime);
        this._updateAnimatedImageTexture(deltaTime, sharedElapsed);

        // Rotate 3D model preview
        if (this.modelPreview) {
            this.modelPreview.rotation.y = (sharedElapsed * 0.5) % (Math.PI * 2);
        }
        if (this.modelGroup?.visible && !isModelPoseManaged(this._modelObject)) {
            updateModelAssetRuntime(this._modelObject, deltaTime);
        }

        // Media: keep the control bar and visualizer in sync with playback.
        if (this.mediaControls) {
            const el = this._media?.el;
            const playing = this.isMediaPlaying();
            this.mediaControls.update(el?.currentTime || 0, el?.duration || 0, playing);
            if (this.playOverlay) this.playOverlay.visible = !playing;
        }
        this._updateVisualizer(deltaTime);
    }

    onHoverEnd() {
        super.onHoverEnd();
        this.mediaControls?.handleLookAway?.();
    }

    // What double-click does when the object carries no explicit choice
    // (data.dblClickAction, settable in Properties). Only file types with a
    // deliberate in-world double-click affordance get a default: images
    // toggle their privacy state and viewable documents open in a window.
    // Media, models, and other files remain inert unless the user explicitly
    // chooses an action.
    defaultDblClickAction() {
        const mime = (this.data.mimeType || '').toLowerCase();
        if (mime.startsWith('image/')) return 'hide';
        if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/pdf') {
            return 'viewer';
        }
        return 'none';
    }

    canOpenInViewer() {
        const mime = (this.data.mimeType || '').toLowerCase();
        return this.is3DModelFile() || mime.startsWith('image/') || mime.startsWith('text/') ||
            mime === 'application/json' || mime === 'application/pdf';
    }

    onInteract(event) {
        if (event.type !== 'dblclick') return;

        // Local ingest placeholders already have their source bytes and are
        // being hashed/stored. Treating them as remote would issue a P2P
        // request with no hash; show their real progress instead.
        if (this.data.preparing) {
            this.grid.modules.emit('file:show-data', { entityId: this.id });
            return;
        }

        // Metadata-only entities are intentional placeholders. A double-click
        // always means “get the bytes” first, regardless of the eventual file
        // action (image visibility, media playback, viewer, or external open).
        if (this.data.state && this.data.state !== 'local') {
            void this.requestTransfer();
            return;
        }

        const action = this.data.dblClickAction || this.defaultDblClickAction();
        if (action === 'toggle-model' && this.is3DModelFile()) {
            this.data.showModel = this.data.showModel === false;
            this.applyModelVisibility();
            this.grid?.modules?.get('core.spaces')?.api?.commitEntityTransform?.(this.id);
            return;
        }
        if (action === 'hide' && this.imagePlane) {
            this.toggleImageHidden();
            return;
        }
        if (action === 'viewer' && this.canOpenInViewer()) {
            // The viewer window resolves the bytes itself (and starts a
            // peer download when they're not held locally).
            this.grid?.modules?.emit('file:open-viewer', { entityId: this.id });
            return;
        }
        if (action === 'play' && this.isMediaFile()) {
            this.togglePlayback();
            return;
        }
        if (action === 'external') {
            // open() resolves bytes from memory or the persistent store and
            // falls back to a peer transfer. This only runs when external
            // opening was explicitly selected for this object.
            this.open();
        }
    }

    async open() {
        const files = this.grid?.modules?.get('core.files');
        if (await files?.api?.openLocalFile?.(this.data)) {
            if (this.data.state !== 'local') this.updateVisualState('local');
            return true;
        }

        const transfer = await this.requestTransfer();
        if (!transfer) return false;
        if (await files?.api?.openLocalFile?.(this.data)) {
            if (this.data.state !== 'local') this.updateVisualState('local');
            return true;
        }
        // Bytes live on a peer and the transfer is still running. Open again
        // after it completes; cached transfers take the retry path above.
        return false;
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
        this._destroyed = true;
        this.unregisterMediaPlaybackReplication();
        clearTimeout(this._autoplayTimer);
        this._autoplayTimer = null;
        this._autoplayAttemptId = (this._autoplayAttemptId || 0) + 1;
        this._autoplayRetryAvailable = false;
        this._autoplayTransferReady = false;
        this._autoplayDownloadAdmitted = null;
        this._mediaSetupId = (this._mediaSetupId || 0) + 1;
        this._mediaPending = null;
        this._mediaPendingAutomatic = false;
        this._mediaPendingLocalOnly = false;
        clearTimeout(this._autoDownloadTimer);
        this._autoDownloadTimer = null;
        this._previewReloadPending = false;
        this._disposeImagePreview();
        this._dispose3DModelPreview();
        this._disposeMissingFileGroup();
        this._disposeMedia();
        this.mediaControls?.dispose();
        this.mediaControls = null;

        // Clean up file reference
        const files = this.grid?.modules?.get('core.files');
        if (files) {
            files.api.removeFile(this.id);
        }

        super.onDestroy();
    }
}
