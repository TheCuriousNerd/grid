// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { registerModelAttachmentSource } from '../../assets/ModelAttachmentTargets.js';
import {
    countModelVertices,
    resolveModelPreviewLimit,
    resolveModelVertexLimit
} from '../../assets/ModelAssetLoader.js';
import { MODEL_NODE_PATH_MAX_LENGTH } from '../../assets/ModelGraph.js';
import {
    captureBaseVisualMaterials,
    setBaseVisualReplacement
} from './baseVisualReplacement.js';
import {
    applyMaterialSettings,
    applyShadowSettings,
    captureMaterialStates,
    createModelHitProxy,
    finiteNumber,
    restoreMaterialStates,
    tagModelMeshes
} from './modelPresentation.js';

/**
 * One node of an imported model, on its own Grid object.
 *
 * The Model component attaches a whole asset to one object, which is why an
 * imported hierarchy has no Grid identity below its root. Model Node addresses
 * a single node inside the same content-addressed asset, so a model can be
 * unpacked into ordinary objects that move, persist, replicate, and carry
 * components independently while still sharing one parsed template and one copy
 * of the file's geometry and textures.
 *
 * The node's placement inside the model is baked into the host object's own
 * transform at unpack time, so the attached clone starts at the object's origin
 * and dragging the object moves that part of the model and nothing else.
 */
export class ModelNodeComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.root = null;
        this.nodeGroup = null;
        this.hitProxy = null;
        this.lease = null;
        this.referenceId = null;
        this.hiddenMaterials = [];
        this.materialStates = [];
        this.resolvedName = '';
        this.destroyed = false;
    }

    async start() {
        const component = this.context.getComponent();
        const properties = component.properties || {};
        const asset = properties.asset;
        if (!asset) {
            this.context.setStatus('ready', 'Choose a model asset');
            return;
        }
        if (!this.object?.mesh) throw new Error('This object has no visual root for a model node');
        if (properties.showNode === false) {
            this.context.setStatus('ready', 'Model node is hidden');
            return;
        }

        const nodePath = properties.nodePath;
        if (typeof nodePath !== 'string' || nodePath.length > MODEL_NODE_PATH_MAX_LENGTH) {
            throw new Error('This Model Node has no valid node path');
        }

        const files = this.context.grid.modules.get('core.files');
        const previewLimit = resolveModelPreviewLimit(files?.api?.getModelPreviewLimitBytes?.());
        const authoritativeSize = await files?.api?.getAuthoritativeFileSize?.(null, asset);
        if (this.destroyed) return;
        const sourceSize = Number(authoritativeSize ?? asset.size);
        if (Number.isFinite(sourceSize) && sourceSize > previewLimit) {
            throw new Error(
                `${asset.name || 'This model'} is larger than the `
                + `${Math.round(previewLimit / (1024 * 1024) * 10) / 10} MiB model preview limit`
            );
        }

        const { blob, referenceId } = await this.context.resolveAsset(asset, 'asset');
        this.referenceId = referenceId;
        if (this.destroyed) {
            this.context.releaseAsset(referenceId);
            this.referenceId = null;
            return;
        }

        const assets = this.context.grid.modules.get('core.assets');
        if (!assets?.api?.acquireModelAssetNode) {
            throw new Error('Per-node model loading is unavailable');
        }
        const lease = await assets.api.acquireModelAssetNode(
            asset.hash,
            blob,
            { name: asset.name, mimeType: asset.mimeType },
            {
                nodePath,
                includeDescendants: properties.includeDescendants !== false
            }
        );
        if (this.destroyed) {
            lease?.release?.();
            this.context.releaseAsset(referenceId);
            this.referenceId = null;
            return;
        }
        this.lease = lease;

        const node = lease?.model;
        if (!node) throw new Error('The selected asset did not contain that node');

        const vertexCount = countModelVertices(node);
        const vertexLimit = resolveModelVertexLimit(
            files?.api?.getPreviewLimits?.()?.modelMaxVertices);
        if (vertexCount > vertexLimit) {
            throw new Error(
                `This model node has ${vertexCount.toLocaleString()} vertices; `
                + `the in-space limit is ${vertexLimit.toLocaleString()}`
            );
        }

        this.resolvedName = node.name || '';
        this.materialStates = captureMaterialStates(node);

        const root = new THREE.Group();
        root.name = `grid-model-node:${component.id}`;
        root.userData.componentId = component.id;
        const nodeGroup = new THREE.Group();
        nodeGroup.name = `grid-model-node-source:${component.id}`;
        // The object's own transform already carries where this node sits in
        // the model, so the clone contributes only its geometry.
        node.position.set(0, 0, 0);
        node.quaternion.identity();
        node.scale.set(1, 1, 1);
        nodeGroup.add(node);
        root.add(nodeGroup);

        tagModelMeshes(node, { entityId: this.object.id, componentId: component.id });
        this._attachmentSourceDispose = registerModelAttachmentSource(this.object, this, node, { priority: 10 });

        nodeGroup.updateMatrixWorld?.(true);
        const bounds = new THREE.Box3().setFromObject(nodeGroup);
        const hitProxy = createModelHitProxy(bounds, {
            entityId: this.object.id,
            componentId: component.id
        });
        if (hitProxy) {
            root.add(hitProxy);
            this.hitProxy = hitProxy;
        }

        this.hiddenMaterials = captureBaseVisualMaterials(this.object.mesh);
        this.object.mesh.add(root);
        this.root = root;
        this.nodeGroup = nodeGroup;
        this._applyLocalTransform(component);
        applyMaterialSettings(this.materialStates, component.properties);
        applyShadowSettings(this.nodeGroup, component.properties);
        this._applyVisibility(component);
        this.object.nameTag?.refreshBounds?.(this.object.mesh);
    }

    _applyLocalTransform(component = this.context.getComponent()) {
        if (!this.root) return;
        const properties = component?.properties || {};
        this.root.position.set(
            finiteNumber(properties.offsetX, 0, -10000, 10000),
            finiteNumber(properties.offsetY, 0, -10000, 10000),
            finiteNumber(properties.offsetZ, 0, -10000, 10000)
        );
        this.root.rotation.set(
            THREE.MathUtils.degToRad(finiteNumber(properties.rotationX, 0, -360, 360)),
            THREE.MathUtils.degToRad(finiteNumber(properties.rotationY, 0, -360, 360)),
            THREE.MathUtils.degToRad(finiteNumber(properties.rotationZ, 0, -360, 360))
        );
        this.root.updateMatrixWorld?.(true);
    }

    _applyVisibility(component = this.context.getComponent()) {
        const properties = component?.properties || {};
        const showNode = properties.showNode !== false;
        if (this.root) this.root.visible = showNode;
        const hideBase = !!this.root && showNode && properties.replaceBaseVisual !== false;
        setBaseVisualReplacement(this.hiddenMaterials, hideBase);

        // A node index that resolves to a differently named node almost always
        // means the asset was replaced with a different file. Say so rather
        // than silently showing the wrong part of the model.
        const expected = String(properties.nodeName || '');
        const drifted = expected && this.resolvedName && expected !== this.resolvedName;
        this.context.setStatus(
            'ready',
            !showNode ? 'Model node is hidden'
                : drifted ? `Expected '${expected}' but this asset has '${this.resolvedName}' here`
                    : ''
        );
    }

    async update(nextComponent, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* rebuild */ }
        const before = previous?.properties || {};
        const next = nextComponent?.properties || {};
        const sameSource = before.asset?.hash && before.asset.hash === next.asset?.hash
            && before.nodePath === next.nodePath
            && before.includeDescendants === next.includeDescendants;
        // Visibility, shadow, and presentation changes do not invalidate the
        // parsed node. Keep the lease warm so a hide/show cycle is instant.
        if (this.root && this.lease && sameSource) {
            this._applyLocalTransform(nextComponent);
            applyMaterialSettings(this.materialStates, next);
            applyShadowSettings(this.nodeGroup, next);
            this._applyVisibility(nextComponent);
            this.object.nameTag?.refreshBounds?.(this.object.mesh);
            return;
        }
        await this._reset();
        if (this.destroyed) return;
        try {
            await this.start();
        } catch (error) {
            // The runtime manager keeps this instance alive after a failed
            // update, so roll back the partial replacement here.
            await this._reset();
            throw error;
        }
    }

    async _reset() {
        this._attachmentSourceDispose?.();
        this._attachmentSourceDispose = null;
        this.root?.removeFromParent?.();
        this.root = null;
        this.nodeGroup = null;
        this.hitProxy?.geometry?.dispose?.();
        this.hitProxy?.material?.dispose?.();
        this.hitProxy = null;
        setBaseVisualReplacement(this.hiddenMaterials, false);
        this.hiddenMaterials.length = 0;
        restoreMaterialStates(this.materialStates.splice(0));
        this.resolvedName = '';
        this.lease?.release?.();
        this.lease = null;
        if (this.referenceId) {
            this.context.releaseAsset(this.referenceId);
            this.referenceId = null;
        }
        this.object?.nameTag?.refreshBounds?.(this.object.mesh);
    }

    async destroy() {
        this.destroyed = true;
        await this._reset();
    }
}

export function createModelNodeComponentDefinition() {
    return {
        type: 'model-node',
        version: 1,
        displayName: 'Model Node',
        description: 'Shows one part of a 3D model on this object.',
        keywords: ['mesh', 'part'],
        essentials: ['asset', 'nodePath', 'includeDescendants', 'showNode', 'replaceBaseVisual'],
        category: 'Appearance',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: false,
        defaultProperties: {
            asset: null,
            nodePath: '',
            nodeName: '',
            includeDescendants: true,
            showNode: true,
            replaceBaseVisual: true,
            castShadow: true,
            receiveShadow: true,
            offsetX: 0,
            offsetY: 0,
            offsetZ: 0,
            rotationX: 0,
            rotationY: 0,
            rotationZ: 0,
            opacity: 1,
            wireframe: false,
            doubleSided: false
        },
        propertySchema: {
            asset: {
                type: 'asset',
                assetKind: 'model',
                label: 'Model asset',
                description: 'The imported file this node comes from.'
            },
            nodePath: {
                type: 'string',
                label: 'Node path',
                maxLength: MODEL_NODE_PATH_MAX_LENGTH,
                description: 'Which node of the model this object shows, as Name[index] steps from the model root.'
            },
            nodeName: {
                type: 'string',
                label: 'Source node name',
                description: 'Recorded when the model was unpacked, so a replaced asset can be spotted.'
            },
            includeDescendants: {
                type: 'boolean',
                label: 'Include child nodes',
                description: 'Show everything under this node instead of the node alone. Required for a skinned mesh.'
            },
            showNode: {
                type: 'boolean',
                label: 'Show node',
                description: 'Show this part of the model. When hidden, the object’s base visual is restored.'
            },
            replaceBaseVisual: {
                type: 'boolean',
                label: 'Replace base visual',
                description: 'Hide the object’s original visual while this node is attached.'
            },
            castShadow: { type: 'boolean', label: 'Cast shadows' },
            receiveShadow: { type: 'boolean', label: 'Receive shadows' },
            offsetX: { type: 'number', label: 'Local offset X', min: -10000, max: 10000, step: 0.1 },
            offsetY: { type: 'number', label: 'Local offset Y', min: -10000, max: 10000, step: 0.1 },
            offsetZ: { type: 'number', label: 'Local offset Z', min: -10000, max: 10000, step: 0.1 },
            rotationX: {
                type: 'number', label: 'Local rotation X degrees', min: -360, max: 360, step: 1
            },
            rotationY: {
                type: 'number', label: 'Local rotation Y degrees', min: -360, max: 360, step: 1
            },
            rotationZ: {
                type: 'number', label: 'Local rotation Z degrees', min: -360, max: 360, step: 1
            },
            opacity: {
                type: 'number', label: 'Opacity', min: 0, max: 1, step: 0.05,
                description: 'Multiplies the opacity authored by each material on this node.'
            },
            wireframe: { type: 'boolean', label: 'Wireframe' },
            doubleSided: {
                type: 'boolean', label: 'Double-sided materials',
                description: 'Render back faces when the source node has missing or reversed surfaces.'
            }
        },
        createRuntime: (context) => new ModelNodeComponentRuntime(context)
    };
}
