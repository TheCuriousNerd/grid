import * as THREE from 'three';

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

        const root = new THREE.Group();
        root.name = `grid-model-component:${component.id}`;
        root.userData.componentId = component.id;
        root.add(model);

        model.updateMatrixWorld?.(true);
        const bounds = new THREE.Box3().setFromObject(model);
        const size = bounds.getSize(new THREE.Vector3());
        const maxDimension = Math.max(size.x, size.y, size.z);
        const fitSize = Number(component.properties.fitSize) || 1;
        if (maxDimension > 0 && Number.isFinite(maxDimension)) {
            model.scale.multiplyScalar(fitSize / maxDimension);
        }
        model.updateMatrixWorld?.(true);
        bounds.setFromObject(model);
        if (component.properties.center !== false && !bounds.isEmpty()) {
            model.position.sub(bounds.getCenter(new THREE.Vector3()));
            model.updateMatrixWorld?.(true);
            bounds.setFromObject(model);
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

        if (component.properties.replaceBaseVisual !== false) {
            // A primitive object's root is itself a mesh. Hiding the root would
            // also hide the imported child, so only suppress the materials that
            // existed before this component attached and restore them on cleanup.
            for (const material of materialsOf(this.object.mesh)) {
                this.hiddenMaterials.push({ material, visible: material.visible });
                material.visible = false;
            }
        }
        this.object.mesh.add(root);
        this.root = root;
    }

    async update() {
        await this._reset();
        if (!this.destroyed) await this.start();
    }

    async _reset() {
        this.root?.removeFromParent?.();
        this.root = null;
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
        version: 1,
        displayName: 'Model',
        description: 'Displays a content-addressed 3D model on this object.',
        category: 'Appearance',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            asset: null,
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
        createRuntime: (context) => new ModelComponentRuntime(context)
    };
}
