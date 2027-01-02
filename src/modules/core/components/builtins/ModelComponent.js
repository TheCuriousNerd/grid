// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { disposeComponentGizmo, tagComponentGizmo } from '../ComponentGizmos.js';
import { isModelPoseManaged, registerModelAttachmentSource } from '../../assets/ModelAttachmentTargets.js';
import {
    applyModelAssetOpacity,
    getModelAssetBounds,
    getModelAssetComplexity,
    getModelAssetEyePosition,
    hasModelAssetRuntime,
    resolveModelPreviewLimit,
    resolveModelVertexLimit,
    setModelAssetPose,
    updateModelAssetRuntime
} from '../../assets/ModelAssetLoader.js';
import { getModelOrientationCorrection } from '../../files/FileTypeSupport.js';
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

function skipGeometryRaycast() {}

export class ModelComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.root = null;
        this.modelGroup = null;
        this.boneHelper = null;
        this.hitProxy = null;
        this.lease = null;
        this.referenceId = null;
        this.hiddenMaterials = [];
        this.modelMaterialStates = [];
        this.meshRaycasts = new Map();
        this.destroyed = false;
        this.needsUpdate = false;
        // Humanoid constraints and spring bones consume both the pose from the
        // ordinary Model Animation mixer and the final object transform from
        // attachments/billboards, so update late but before pre-render tasks.
        this.updatePriority = 90;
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
        const vertexLimit = resolveModelVertexLimit(
            files?.api?.getPreviewLimits?.()?.modelMaxVertices);
        // An installed module can supply a fresh, disposable model from the
        // object's recipe. Keep the ordinary Model presentation and budgets.
        const hooks = this.context.grid.hooks;
        let lease = hooks?.has?.('model:local')
            ? await hooks.first('model:local', this.object, component) : null;
        if (this.destroyed) {
            lease?.release?.();
            return;
        }
        if (!lease?.model) {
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
            lease = await assets.api.acquireModelAsset(
                asset.hash,
                blob,
                { name: asset.name, mimeType: asset.mimeType, maxSplats: vertexLimit }
            );
            if (this.destroyed) {
                lease?.release?.();
                this.context.releaseAsset(referenceId);
                this.referenceId = null;
                return;
            }
        } else if (Number(asset.size) > previewLimit) {
            lease.release();
            throw new Error('Model exceeds the model preview limit');
        }
        this.lease = lease;
        const model = lease?.model;
        if (!model) throw new Error('The selected asset did not contain a model');
        this.needsUpdate = hasModelAssetRuntime(model);
        setModelAssetPose(model, component.properties.vrmPose || 'authored');
        const complexity = getModelAssetComplexity(model);
        if (complexity.total > vertexLimit) {
            throw new Error(
                `${asset.name || 'This model'} has ${complexity.total.toLocaleString()} ${complexity.unit}; ` +
                `the in-space limit is ${vertexLimit.toLocaleString()}`
            );
        }
        if (complexity.splats > 0) {
            await this.context.grid.modules.get('core.scene')?.api
                ?.ensureGaussianSplatRenderer?.();
            if (this.destroyed) return;
        }

        this.modelMaterialStates = captureMaterialStates(model);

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
        const bounds = getModelAssetBounds(modelGroup);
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
        getModelAssetBounds(modelGroup, bounds);
        if (component.properties.center !== false && !bounds.isEmpty()) {
            modelGroup.position.sub(bounds.getCenter(new THREE.Vector3()));
            modelGroup.updateMatrixWorld?.(true);
            getModelAssetBounds(modelGroup, bounds);
        }

        tagModelMeshes(model, { entityId: this.object.id, componentId: component.id });
        this._attachmentSourceDispose = registerModelAttachmentSource(this.object, this, model, { priority: 10 });

        const hitProxy = createModelHitProxy(bounds, {
            entityId: this.object.id,
            componentId: component.id
        });
        if (hitProxy) {
            root.add(hitProxy);
            this.hitProxy = hitProxy;
        }

        // A primitive object's root is itself a mesh. Hiding the root would
        // also hide the imported child, so remember the materials that existed
        // before this component attached and only toggle those materials.
        this.hiddenMaterials = captureBaseVisualMaterials(this.object.mesh);
        this.object.mesh.add(root);
        this.root = root;
        this.modelGroup = modelGroup;
        this._applyLocalTransform(component);
        this._applyMaterialSettings(component);
        this._applyShadowSettings(component);
        this._applyVisibility(component);
        this._applyPicking(component);
        this.object.nameTag?.refreshBounds?.(this.object.mesh);
    }

    updateFrame(deltaTime) {
        if (this.boneHelper) {
            const scene = this.context.grid.modules.get('core.scene')?.scene;
            if (scene && this.boneHelper.parent !== scene) scene.add(this.boneHelper);
            this.boneHelper.visible = this.object?.mesh?.visible !== false;
        }
        if (!this.needsUpdate || !this.root?.visible || isModelPoseManaged(this.lease?.model)) return;
        updateModelAssetRuntime(this.lease?.model, deltaTime);
    }

    _applyPicking(component = this.context.getComponent()) {
        const boundsOnly = component?.properties?.picking === 'bounds' && !!this.hitProxy;
        this.lease?.model?.traverse?.((mesh) => {
            if (!mesh.isMesh) return;
            if (boundsOnly) {
                if (!this.meshRaycasts.has(mesh)) this.meshRaycasts.set(mesh, mesh.raycast);
                mesh.raycast = skipGeometryRaycast;
            } else if (this.meshRaycasts.has(mesh)) {
                mesh.raycast = this.meshRaycasts.get(mesh);
                this.meshRaycasts.delete(mesh);
            }
        });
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
        applyMaterialSettings(this.modelMaterialStates, component?.properties);
        applyModelAssetOpacity(this.modelGroup, component?.properties?.opacity ?? 1);
    }

    _applyShadowSettings(component = this.context.getComponent()) {
        applyShadowSettings(this.modelGroup, component?.properties);
    }

    _applyBoneDisplay(component = this.context.getComponent()) {
        const show = component?.properties?.boneDisplay === 'show' && !!this.lease?.model;
        if (!show) {
            disposeComponentGizmo(this.boneHelper);
            this.boneHelper = null;
        } else if (!this.boneHelper) {
            const helper = new THREE.SkeletonHelper(this.lease.model);
            if (helper.bones.length) {
                helper.bones.length = Math.min(helper.bones.length, 512);
                helper.geometry.setDrawRange(0, helper.bones.filter(bone => bone.parent?.isBone).length * 2);
                helper.name = `grid-model-bones:${component.id}`;
                helper.frustumCulled = false;
                helper.material.depthTest = false;
                helper.material.depthWrite = false;
                helper.material.toneMapped = false;
                this.boneHelper = tagComponentGizmo(helper, component.id);
                this.context.grid.modules.get('core.scene')?.scene?.add(this.boneHelper);
            } else disposeComponentGizmo(helper);
        }
        this.needsUpdate = hasModelAssetRuntime(this.lease?.model) || !!this.boneHelper;
    }

    _applyVisibility(component = this.context.getComponent()) {
        const showModel = component?.properties?.showModel !== false;
        this._applyBoneDisplay(component);
        if (this.root) this.root.visible = showModel;
        const hideBase = !!this.root && showModel && component?.properties?.replaceBaseVisual !== false;
        setBaseVisualReplacement(this.hiddenMaterials, hideBase);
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
            && before.vrmPose === next.vrmPose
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
            this._applyPicking(nextComponent);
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

    async createBoneAnchors(_args, source) {
        if (this.destroyed || !this.context.isTrustedEditorInvocation(source, 'create-bone-anchors')) {
            throw new Error('Create bone anchors from the Model component editor');
        }
        const result = await this.context.grid.modules.get('core.assets')?.api
            ?.createModelBoneAnchors(this.object.id, { signal: this.context.signal });
        if (!result) throw new Error('Bone anchor creation is unavailable');
        this.context.grid.modules.get('core.ui')?.api?.showNotification?.(
            (result.objectCount ? `Created ${result.objectCount} bone anchors` : 'Bone anchors already exist')
                + (result.reattachedCount ? `; reattached ${result.reattachedCount} prop${result.reattachedCount === 1 ? '' : 's'}` : ''), 3000);
        return result;
    }

    async createPoseControls(_args, source) {
        if (this.destroyed || !this.context.isTrustedEditorInvocation(source, 'create-pose-rig')) {
            throw new Error('Create pose controls from the Model component editor');
        }
        const result = await this.context.grid.modules.get('core.assets')?.api?.createModelBoneAnchors?.(
            this.object.id, { signal: this.context.signal, pose: true });
        if (!result) throw new Error('Pose rig creation is unavailable');
        this.context.grid.modules.get('core.ui')?.api?.showNotification?.(
            (result.objectCount ? `Created ${result.objectCount} joint controls` : 'Pose controls already exist')
                + (result.reattachedCount ? `; reattached ${result.reattachedCount} prop${result.reattachedCount === 1 ? '' : 's'}` : ''), 3000);
        return result;
    }

    async removeBoneObjects(pose, source) {
        const action = pose ? 'remove-pose-rig' : 'remove-bone-anchors';
        if (this.destroyed || !this.context.isTrustedEditorInvocation(source, action)) {
            throw new Error('Remove bone helpers from the Model component editor');
        }
        const result = await this.context.grid.modules.get('core.assets')?.api?.removeModelBoneAnchors?.(
            this.object.id, { pose, signal: this.context.signal });
        if (!result) throw new Error('Bone helper removal is unavailable');
        this.context.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Removed ${result.objectCount} ${pose ? 'joint controls' : 'bone anchors'} — Undo restores them`, 3000);
        return result;
    }

    getEditorState() {
        if (!this.modelGroup || !this.root?.visible) return null;
        const bounds = getModelAssetBounds(this.modelGroup);
        if (bounds.isEmpty()) return null;
        const vector = value => ({ x: value.x, y: value.y, z: value.z });
        const details = {};
        const eye = getModelAssetEyePosition(this.modelGroup, details);
        return { bounds: { min: vector(bounds.min), max: vector(bounds.max) },
            ...(eye ? { eyePosition: vector(eye), eyeSource: details.source } : {}) };
    }

    async _reset() {
        disposeComponentGizmo(this.boneHelper);
        this.boneHelper = null;
        this._attachmentSourceDispose?.();
        this._attachmentSourceDispose = null;
        this.needsUpdate = false;
        for (const [mesh, raycast] of this.meshRaycasts) mesh.raycast = raycast;
        this.meshRaycasts.clear();
        this.root?.removeFromParent?.();
        this.root = null;
        this.modelGroup = null;
        this.hitProxy?.geometry?.dispose?.();
        this.hitProxy?.material?.dispose?.();
        this.hitProxy = null;
        setBaseVisualReplacement(this.hiddenMaterials, false);
        this.hiddenMaterials.length = 0;
        restoreMaterialStates(this.modelMaterialStates.splice(0));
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
        description: 'Shows a 3D model or Gaussian splat on this object.',
        keywords: ['mesh', 'glb', 'gltf', 'vrm', '3d'],
        essentials: ['asset', 'scaleMode', 'fitSize', 'scaleMultiplier'],
        category: 'Appearance',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: false,
        defaultProperties: {
            asset: null,
            showModel: true,
            boneDisplay: 'authored',
            modelUpAxis: 'auto',
            vrmPose: 'authored',
            picking: 'geometry',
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
                description: 'Supports GLB/GLTF, VRM, Gaussian PLY, SPZ, SPLAT, KSPLAT, SOG, RAD, OBJ, STL, PLY, and FBX.'
            },
            boneDisplay: {
                type: 'enum', label: 'Bones',
                options: [{ value: 'authored', label: 'As authored' },
                    { value: 'show', label: 'Show all' }, { value: 'hide', label: 'Hide all' }],
                description: 'Show the skeleton and created joint controls, or hide them while keeping the rig active. Use Create pose rig to add editable joints.'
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
            vrmPose: {
                type: 'enum',
                label: 'VRM pose',
                description: 'Relax the arms of a VRM avatar. Other model formats are unchanged.',
                options: [
                    { value: 'authored', label: 'As authored' },
                    { value: 'relaxed', label: 'Relaxed arms' }
                ]
            },
            picking: {
                type: 'enum', label: 'Selection shape',
                description: 'Bounding box avoids expensive triangle hit-tests on animated avatars.',
                options: [
                    { value: 'geometry', label: 'Exact geometry' },
                    { value: 'bounds', label: 'Bounding box (fast)' }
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
        runtimeControls: [
            { type: 'button', action: 'create-bone-anchors', label: 'Create bone anchors', requiresWrite: true },
            { type: 'button', action: 'create-pose-rig', label: 'Create pose rig', requiresWrite: true },
            { type: 'button', action: 'remove-bone-anchors', label: 'Remove bone anchors', requiresWrite: true },
            { type: 'button', action: 'remove-pose-rig', label: 'Remove joint controls', requiresWrite: true }
        ],
        actions: {
            'remove-bone-anchors': { displayName: 'Remove bone anchors', execute: (runtime, _args, _context, source) => runtime.removeBoneObjects(false, source) },
            'remove-pose-rig': { displayName: 'Remove joint controls', execute: (runtime, _args, _context, source) => runtime.removeBoneObjects(true, source) },
            'create-pose-rig': { displayName: 'Create pose rig', execute: (runtime, args, _context, source) => runtime.createPoseControls(args, source) },
            'create-bone-anchors': {
                displayName: 'Create bone anchors',
                execute(runtime, args, _context, source) { return runtime.createBoneAnchors(args, source); }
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
