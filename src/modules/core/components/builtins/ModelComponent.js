import * as THREE from 'three';
import {
    countModelVertices,
    INLINE_MODEL_PREVIEW_MAX_VERTICES,
    resolveModelPreviewLimit
} from '../../assets/ModelAssetLoader.js';
import { getModelOrientationCorrection } from '../../files/FileTypeSupport.js';

function materialsOf(object) {
    const materials = [];
    object?.traverse?.((child) => {
        if (!child.isMesh || !child.material) return;
        materials.push(...(Array.isArray(child.material) ? child.material : [child.material]));
    });
    return [...new Set(materials.filter(Boolean))];
}

export class ModelComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.root = null;
        this.modelGroup = null;
        this.hitProxy = null;
        this.lease = null;
        this.referenceId = null;
        this.hiddenMaterials = [];
        this.destroyed = false;
    }

    async start() {
        const component = this.context.getComponent();
        const asset = component.properties.asset;
        if (!asset) {
            this.context.setStatus('ready', 'Choose a model asset');
            return;
        }
        if (!this.object?.mesh) throw new Error('This object has no visual root for a model');
        if (component.properties.showModel === false) {
            this.context.setStatus('ready', 'Model is hidden');
            return;
        }

        const files = this.context.grid.modules.get('core.files');
        const previewLimit = resolveModelPreviewLimit(files?.api?.getModelPreviewLimitBytes?.());
        const authoritativeSize = await files?.api?.getAuthoritativeFileSize?.(null, asset);
        if (this.destroyed) return;
        const sourceSize = Number(authoritativeSize ?? asset.size);
        if (Number.isFinite(sourceSize) && sourceSize > previewLimit) {
            throw new Error(
                `${asset.name || 'This model'} is larger than the ` +
                `${Math.round(previewLimit / (1024 * 1024) * 10) / 10} MiB model preview limit`
            );
        }

        const { blob, referenceId } = await this.context.resolveAsset(asset, 'asset');
        this.referenceId = referenceId;
        if (this.destroyed) {
            this.context.grid.modules.get('core.files')?.api?.unregisterAssetReference?.(referenceId);
            this.referenceId = null;
            return;
        }
        const assets = this.context.grid.modules.get('core.assets');
        if (!assets?.api?.acquireModelAsset) throw new Error('Model asset loading is unavailable');
        const lease = await assets.api.acquireModelAsset(
            asset.hash,
            blob,
            { name: asset.name, mimeType: asset.mimeType }
        );
        if (this.destroyed) {
            lease?.release?.();
            this.context.grid.modules.get('core.files')?.api?.unregisterAssetReference?.(referenceId);
            this.referenceId = null;
            return;
        }
        this.lease = lease;
        const model = lease?.model;
        if (!model) throw new Error('The selected asset did not contain a model');
        const vertexCount = countModelVertices(model);
        if (vertexCount > INLINE_MODEL_PREVIEW_MAX_VERTICES) {
            throw new Error(
                `${asset.name || 'This model'} has ${vertexCount.toLocaleString()} vertices; ` +
                `the in-space limit is ${INLINE_MODEL_PREVIEW_MAX_VERTICES.toLocaleString()}`
            );
        }

        const root = new THREE.Group();
        root.name = `grid-model-component:${component.id}`;
        root.userData.componentId = component.id;
        const modelGroup = new THREE.Group();
        modelGroup.name = `grid-model-source:${component.id}`;
        const correction = getModelOrientationCorrection(
            asset.mimeType,
            asset.name,
            component.properties.modelUpAxis === 'legacy'
                ? undefined
                : component.properties.modelUpAxis
        );
        modelGroup.rotation.set(
            correction?.x || 0,
            correction?.y || 0,
            correction?.z || 0
        );
        modelGroup.add(model);
        root.add(modelGroup);

        modelGroup.updateMatrixWorld?.(true);
        const bounds = new THREE.Box3().setFromObject(modelGroup);
        const size = bounds.getSize(new THREE.Vector3());
        const maxDimension = Math.max(size.x, size.y, size.z);
        const fitSize = Number(component.properties.fitSize) || 1;
        if (maxDimension > 0 && Number.isFinite(maxDimension)) {
            model.scale.multiplyScalar(fitSize / maxDimension);
        }
        modelGroup.updateMatrixWorld?.(true);
        bounds.setFromObject(modelGroup);
        if (component.properties.center !== false && !bounds.isEmpty()) {
            modelGroup.position.sub(bounds.getCenter(new THREE.Vector3()));
            modelGroup.updateMatrixWorld?.(true);
            bounds.setFromObject(modelGroup);
        }

        model.traverse((child) => {
            if (child.isMesh) {
                child.userData.entityId = this.object.id;
                child.userData.componentId = component.id;
            }
        });

        if (!bounds.isEmpty()) {
            bounds.getSize(size);
            const safeSize = size.clone();
            safeSize.x = Math.max(safeSize.x, 0.02);
            safeSize.y = Math.max(safeSize.y, 0.02);
            safeSize.z = Math.max(safeSize.z, 0.02);
            const hitProxy = new THREE.Mesh(
                new THREE.BoxGeometry(safeSize.x, safeSize.y, safeSize.z),
                new THREE.MeshBasicMaterial({ visible: false })
            );
            hitProxy.position.copy(bounds.getCenter(new THREE.Vector3()));
            hitProxy.userData.entityId = this.object.id;
            hitProxy.userData.componentId = component.id;
            root.add(hitProxy);
            this.hitProxy = hitProxy;
        }

        // A primitive object's root is itself a mesh. Hiding the root would
        // also hide the imported child, so remember the materials that existed
        // before this component attached and only toggle those materials.
        for (const material of materialsOf(this.object.mesh)) {
            this.hiddenMaterials.push({ material, visible: material.visible });
        }
        this.object.mesh.add(root);
        this.root = root;
        this.modelGroup = modelGroup;
        this._applyVisibility(component);
    }

    _applyVisibility(component = this.context.getComponent()) {
        const showModel = component?.properties?.showModel !== false;
        if (this.root) this.root.visible = showModel;
        const hideBase = !!this.root && showModel && component?.properties?.replaceBaseVisual !== false;
        for (const { material, visible } of this.hiddenMaterials) {
            material.visible = hideBase ? false : visible;
        }
        this.context.setStatus(
            'ready',
            showModel ? '' : 'Model is hidden'
        );
    }

    async update(nextComponent, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* rebuild */ }
        const before = previous?.properties || {};
        const next = nextComponent?.properties || {};
        const sameAsset = before.asset?.hash && before.asset.hash === next.asset?.hash;
        const sameGeometrySettings = before.modelUpAxis === next.modelUpAxis
            && before.fitSize === next.fitSize
            && before.center === next.center;
        // Visibility and base-visual changes do not invalidate parsed model
        // data. Keep the lease warm so a hide/show cycle is instant.
        if (this.root && this.lease && sameAsset && sameGeometrySettings) {
            this._applyVisibility(nextComponent);
            return;
        }
        await this._reset();
        if (this.destroyed) return;
        try {
            await this.start();
        } catch (error) {
            // An update can fail after a new lease/reference is acquired (for
            // example the post-parse vertex guard). Unlike initial startup,
            // the runtime manager keeps this instance alive, so roll back the
            // partial replacement here.
            await this._reset();
            throw error;
        }
    }

    async _reset() {
        this.root?.removeFromParent?.();
        this.root = null;
        this.modelGroup = null;
        this.hitProxy?.geometry?.dispose?.();
        this.hitProxy?.material?.dispose?.();
        this.hitProxy = null;
        for (const { material, visible } of this.hiddenMaterials.splice(0)) {
            material.visible = visible;
        }
        this.lease?.release?.();
        this.lease = null;
        if (this.referenceId) {
            this.context.grid.modules.get('core.files')?.api?.unregisterAssetReference?.(this.referenceId);
            this.referenceId = null;
        }
    }

    async destroy() {
        this.destroyed = true;
        await this._reset();
    }
}

export function createModelComponentDefinition() {
    return {
        type: 'model',
        version: 2,
        displayName: 'Model',
        description: 'Displays a content-addressed 3D model on this object.',
        category: 'Appearance',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            asset: null,
            showModel: true,
            modelUpAxis: 'auto',
            fitSize: 1,
            center: true,
            replaceBaseVisual: true
        },
        propertySchema: {
            asset: {
                type: 'asset',
                assetKind: 'model',
                label: 'Model asset',
                description: 'GLB/GLTF is preferred; OBJ, STL, PLY, and FBX are also supported.'
            },
            showModel: {
                type: 'boolean',
                label: 'Show model',
                description: 'Show the imported model. When hidden, the object’s base visual is restored.'
            },
            modelUpAxis: {
                type: 'enum',
                label: 'Source up axis',
                description: 'Correct the model inside the object without changing the object’s rotation.',
                options: [
                    { value: 'auto', label: 'Auto (recommended)' },
                    { value: 'y-up', label: 'Y-up' },
                    { value: 'z-up', label: 'Z-up' },
                    { value: 'legacy', label: 'As authored (no correction)' }
                ]
            },
            fitSize: {
                type: 'number',
                label: 'Fit size',
                description: 'Longest model dimension in GRID units.',
                min: 0.01,
                max: 1000,
                step: 0.1
            },
            center: { type: 'boolean', label: 'Center model' },
            replaceBaseVisual: {
                type: 'boolean',
                label: 'Replace base visual',
                description: 'Hide the object’s original visual while the model is attached.'
            }
        },
        migrations: {
            1(component) {
                return {
                    ...component,
                    version: 2,
                    properties: {
                        ...component.properties,
                        showModel: true,
                        // v1 applied no source-axis correction. Preserve its
                        // exact appearance; newly attached models use Auto.
                        modelUpAxis: 'legacy'
                    }
                };
            }
        },
        createRuntime: (context) => new ModelComponentRuntime(context)
    };
}
