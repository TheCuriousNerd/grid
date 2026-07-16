import * as THREE from 'three';
import {
    countModelVertices,
    INLINE_MODEL_PREVIEW_MAX_VERTICES,
    resolveModelPreviewLimit
} from '../../assets/ModelAssetLoader.js';
import { getModelOrientationCorrection } from '../../files/FileTypeSupport.js';

const MATERIAL_SURFACE_ORIGINAL = Symbol.for('grid.materialSurface.original');

function underlyingMaterial(material) {
    let current = material;
    while (current?.[MATERIAL_SURFACE_ORIGINAL]) {
        current = current[MATERIAL_SURFACE_ORIGINAL];
    }
    return current;
}

function belongsToComponentVisual(object, boundary) {
    let current = object;
    while (current && current !== boundary) {
        if (current.userData?.materialSurfaceIgnore || current.userData?.componentId) return true;
        current = current.parent;
    }
    return false;
}

function materialsOf(object, { excludeComponentVisuals = false } = {}) {
    const materials = [];
    object?.traverse?.((child) => {
        if (!child.isMesh || !child.material) return;
        if (excludeComponentVisuals && belongsToComponentVisual(child, object)) return;
        materials.push(...(Array.isArray(child.material) ? child.material : [child.material])
            .map(underlyingMaterial));
    });
    return [...new Set(materials.filter(Boolean))];
}

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric)
        ? THREE.MathUtils.clamp(numeric, min, max)
        : fallback;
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
        this.modelMaterialStates = [];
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
            this.context.releaseAsset(referenceId);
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
            this.context.releaseAsset(referenceId);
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

        this.modelMaterialStates = materialsOf(model).map((material) => ({
            material,
            opacity: material.opacity,
            transparent: material.transparent,
            depthWrite: material.depthWrite,
            side: material.side,
            wireframe: material.wireframe
        }));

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
        if (component.properties.scaleMode === 'native') {
            // Real-world-unit models keep their authored size; the multiplier
            // converts source units (for example centimeters) to GRID meters.
            model.scale.multiplyScalar(
                finiteNumber(component.properties.scaleMultiplier, 1, 0.001, 1000)
            );
        } else {
            const fitSize = Number(component.properties.fitSize) || 1;
            if (maxDimension > 0 && Number.isFinite(maxDimension)) {
                model.scale.multiplyScalar(fitSize / maxDimension);
            }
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
        for (const material of materialsOf(this.object.mesh, { excludeComponentVisuals: true })) {
            this.hiddenMaterials.push({ material, visible: material.visible });
        }
        this.object.mesh.add(root);
        this.root = root;
        this.modelGroup = modelGroup;
        this._applyLocalTransform(component);
        this._applyMaterialSettings(component);
        this._applyShadowSettings(component);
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

    _applyMaterialSettings(component = this.context.getComponent()) {
        const properties = component?.properties || {};
        const opacity = finiteNumber(properties.opacity, 1, 0, 1);
        const wireframe = properties.wireframe === true;
        const doubleSided = properties.doubleSided === true;
        for (const state of this.modelMaterialStates) {
            const { material } = state;
            const nextOpacity = state.opacity * opacity;
            material.opacity = nextOpacity;
            material.transparent = state.transparent || nextOpacity < 1;
            material.depthWrite = opacity < 1 ? false : state.depthWrite;
            material.side = doubleSided ? THREE.DoubleSide : state.side;
            if (state.wireframe !== undefined) {
                material.wireframe = wireframe ? true : state.wireframe;
            }
            material.needsUpdate = true;
        }
    }

    _applyShadowSettings(component = this.context.getComponent()) {
        if (!this.modelGroup) return;
        const properties = component?.properties || {};
        const castShadow = properties.castShadow !== false;
        const receiveShadow = properties.receiveShadow !== false;
        // The imported meshes belong to this runtime's leased clone, so the
        // flags need no restoration; disposal releases the whole clone.
        this.modelGroup.traverse((child) => {
            if (!child.isMesh) return;
            child.castShadow = castShadow;
            child.receiveShadow = receiveShadow;
        });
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
            && before.center === next.center
            && before.scaleMode === next.scaleMode
            && before.scaleMultiplier === next.scaleMultiplier;
        // Visibility, shadow, and base-visual changes do not invalidate parsed
        // model data. Keep the lease warm so a hide/show cycle is instant.
        if (this.root && this.lease && sameAsset && sameGeometrySettings) {
            this._applyLocalTransform(nextComponent);
            this._applyMaterialSettings(nextComponent);
            this._applyShadowSettings(nextComponent);
            this._applyVisibility(nextComponent);
            this.object.nameTag?.refreshBounds?.(this.object.mesh);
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
        for (const state of this.modelMaterialStates.splice(0)) {
            const { material } = state;
            material.opacity = state.opacity;
            material.transparent = state.transparent;
            material.depthWrite = state.depthWrite;
            material.side = state.side;
            if (state.wireframe !== undefined) material.wireframe = state.wireframe;
            material.needsUpdate = true;
        }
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

export function createModelComponentDefinition() {
    return {
        type: 'model',
        version: 3,
        displayName: 'Model',
        description: 'Displays a content-addressed 3D model on this object.',
        category: 'Appearance',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            asset: null,
            showModel: true,
            modelUpAxis: 'auto',
            scaleMode: 'fit',
            fitSize: 1,
            scaleMultiplier: 1,
            center: true,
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
            scaleMode: {
                type: 'enum',
                label: 'Scale mode',
                description: 'Fit normalizes the longest dimension; Native keeps the authored units.',
                options: [
                    { value: 'fit', label: 'Fit to size' },
                    { value: 'native', label: 'Native units × multiplier' }
                ]
            },
            fitSize: {
                type: 'number',
                label: 'Fit size',
                description: 'Longest model dimension in GRID units.',
                min: 0.01,
                max: 1000,
                step: 0.1,
                visibleWhen: { property: 'scaleMode', equals: 'fit' }
            },
            scaleMultiplier: {
                type: 'number',
                label: 'Scale multiplier',
                description: 'Multiplies the model’s authored units, e.g. 0.01 for a centimeter source.',
                min: 0.001,
                max: 1000,
                step: 0.001,
                visibleWhen: { property: 'scaleMode', equals: 'native' }
            },
            center: { type: 'boolean', label: 'Center model' },
            replaceBaseVisual: {
                type: 'boolean',
                label: 'Replace base visual',
                description: 'Hide the object’s original visual while the model is attached.'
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
                description: 'Multiplies the opacity authored by each model material.'
            },
            wireframe: { type: 'boolean', label: 'Wireframe' },
            doubleSided: {
                type: 'boolean', label: 'Double-sided materials',
                description: 'Render back faces when the source model has missing or reversed surfaces.'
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
            },
            2(component) {
                return {
                    ...component,
                    version: 3,
                    properties: { ...component.properties }
                };
            }
        },
        createRuntime: (context) => new ModelComponentRuntime(context)
    };
}
