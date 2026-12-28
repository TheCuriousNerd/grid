// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { DecalGeometry } from 'three/addons/geometries/DecalGeometry.js';
import {
    indexRenderMaterialSlots,
    resolveRenderPresentationMaterial,
    selectLODLevel,
    selectRenderMaterialSlots
} from '../../scene/RenderFeatureManager.js';
import {
    normalizePostProcessAsset,
    normalizeShaderAsset
} from '../../scene/ShaderAssetManager.js';
import { CAMERA_EFFECT_PRESETS } from '../../scene/PostProcessManager.js';
import { normalizeVFXAsset, VFXRuntime } from '../VFXSystem.js';
import {
    createComponentGizmoController,
    createPathGizmo,
    createWireBoxGizmo,
    createWireSphereGizmo
} from '../ComponentGizmos.js';
import { MATERIAL_SLOTS_FIELD } from './materialSlotField.js';
import { registerRendererTextureSource } from '../../scene/RendererLocalTextures.js';

const DECAL_GIZMO_COLOR = 0xfb923c;
const PROBE_GIZMO_COLOR = 0x818cf8;
import {
    createSharedPlaybackReplication,
    createSharedPlaybackState,
    mayRunSharedPlaybackSideEffects,
    reanchorSharedPlaybackDelta,
    requestSharedPlaybackCommand,
    resolveSharedPlaybackState,
    sharedPlaybackDelta,
    sharedPlaybackResolveNow,
    sharedPlaybackSampleClock,
    usesSharedPlayback
} from '../SharedPlaybackReplication.js';

const MAX_SHARED_VFX_CATCHUP_SECONDS = 4;

function clone(value, fallback = null) {
    try { return structuredClone(value); } catch {
        try { return JSON.parse(JSON.stringify(value)); } catch { return fallback; }
    }
}

function finite(value, fallback, min = -Infinity, max = Infinity) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function setThreeColor(target, value, fallback = '#ffffff') {
    const authored = String(value || fallback);
    const normalized = /^#[0-9a-f]{8}$/i.test(authored) ? authored.slice(0, 7) : authored;
    try { target.set(normalized); } catch { target.set(fallback); }
    return target;
}

function objectMeshes(root) {
    const meshes = [];
    root?.traverse?.((node) => {
        if ((node?.isMesh || node?.isLine || node?.isPoints)
            && !node.userData?.componentId) meshes.push(node);
    });
    return meshes;
}

function geometryTriangles(node) {
    if (!node?.isMesh) return 0;
    const count = node.geometry?.index?.count
        || node.geometry?.attributes?.position?.count
        || 0;
    return Math.max(0, Math.ceil(count / 3));
}

function renderableDrawCalls(node) {
    if (!node?.isMesh && !node?.isLine && !node?.isPoints) return 0;
    const groups = node.geometry?.groups?.length || 0;
    if (groups) return groups;
    return Math.max(1, Array.isArray(node.material) ? node.material.length : 1);
}

function estimateSceneRenderCost(scene, predicate = null) {
    const cost = { drawCalls: 0, triangles: 0 };
    scene?.traverse?.((node) => {
        if (node?.visible === false || (predicate && !predicate(node))) return;
        cost.drawCalls += renderableDrawCalls(node);
        cost.triangles += geometryTriangles(node);
    });
    return cost;
}

function renderManager(context) {
    return context.grid.modules.get('core.scene')?.api?.getRenderFeatureManager?.() || null;
}

function renderCamera(context) {
    const scene = context.grid.modules.get('core.scene');
    return scene?.api?.getInteractionCamera?.() || scene?.renderCamera || scene?.camera || null;
}

export class MeshRendererComponentRuntime {
    constructor(context) {
        this.context = context;
        this.nodes = [];
        this.materials = [];
        this.feature = null;
        this.ownerToken = Symbol('mesh-renderer');
        this.presentation = null;
        this.budgetActive = true;
    }

    start() {
        if (!this.context.object?.mesh) throw new Error('Mesh Renderer requires an object mesh');
        this._apply();
    }

    _syncPresentation() {
        if (!this.presentation) return;
        this.presentation.clearOwner(this.ownerToken);
        const properties = this.context.getComponent()?.properties || {};
        for (const node of this.nodes) {
            this.presentation.setNode(this.ownerToken, node, this.budgetActive ? {
                visible: properties.visible !== false,
                castShadow: properties.castShadow === true,
                receiveShadow: properties.receiveShadow !== false,
                renderOrder: Math.round(finite(properties.renderOrder, 0, -10000, 10000)),
                frustumCulled: properties.frustumCulled !== false,
                layerMask: Math.max(1, Math.round(finite(properties.layerMask, 1, 1, 0x7fffffff)))
            } : { visible: false }, { priority: finite(properties.priority, 0, -10000, 10000) });
        }
        if (!this.budgetActive) return;
        for (const material of this.materials) {
            this.presentation.setMaterial(this.ownerToken, material, {
                tint: properties.tint,
                overrideOpacity: properties.overrideOpacity === true,
                opacity: finite(properties.opacity, 1, 0, 1),
                wireframe: properties.wireframe === true
            }, { priority: finite(properties.priority, 0, -10000, 10000) });
        }
    }

    _apply() {
        const properties = this.context.getComponent()?.properties || {};
        const slots = selectRenderMaterialSlots(
            this.context.object.mesh,
            properties.materialSlots
        ).filter((slot) => !slot.node.userData?.componentId);
        const selectedNodes = new Set(slots.map((slot) => slot.node));
        this.nodes = selectedNodes.size ? [...selectedNodes] : objectMeshes(this.context.object.mesh);
        this.materials = [...new Set(slots.map((slot) =>
            resolveRenderPresentationMaterial(slot.material)).filter(Boolean))];
        const manager = renderManager(this.context);
        this.presentation = manager?.presentation || null;
        this._syncPresentation();
        const cost = {
            drawCalls: this.nodes.length,
            triangles: this.nodes.reduce((sum, node) =>
                sum + Math.floor((node.geometry?.index?.count || node.geometry?.attributes?.position?.count || 0) / 3), 0)
        };
        if (!this.feature && manager) {
            this.feature = manager.register(this.ownerToken, {
                id: `mesh-renderer:${this.context.component.id}`,
                type: 'mesh-renderer',
                priority: properties.priority,
                cost,
                apply: () => { this.budgetActive = true; this._syncPresentation(); },
                suspend: () => { this.budgetActive = false; this._syncPresentation(); }
            });
        } else this.feature?.update?.({
            cost,
            priority: properties.priority,
            apply: () => { this.budgetActive = true; this._syncPresentation(); },
            suspend: () => { this.budgetActive = false; this._syncPresentation(); }
        });
        const status = this.feature?.getStatus?.();
        this.budgetActive = status?.active !== false;
        this._syncPresentation();
        this.context.setStatus(status?.active === false ? 'sleeping' : 'ready',
            `${slots.length} material slots; ${this.nodes.length} render nodes${status?.reason === 'budget' ? '; budget-suspended' : ''}`);
    }

    update() { this._apply(); }

    getEditorState() {
        return {
            slots: indexRenderMaterialSlots(this.context.object?.mesh)
                .filter((slot) => !slot.node.userData?.componentId).map((slot) => ({
                    id: slot.id,
                    label: slot.label
                })),
            feature: this.feature?.getStatus?.() || null
        };
    }

    destroy() {
        this.feature?.destroy?.();
        this.feature = null;
        this.presentation?.clearOwner?.(this.ownerToken);
        this.presentation = null;
        this.nodes = [];
        this.materials = [];
    }
}

export class LODGroupComponentRuntime {
    constructor(context) {
        this.context = context;
        this.activeLevel = null;
        this.ownerToken = Symbol('lod-group');
        this.presentation = null;
        this.schedule = [{
            id: 'lod-select', phase: 'late-transform', method: 'updateFrame',
            continuous: true, updateRateHz: 15, sleepWhenHidden: true,
            cost: { cpuMs: 0.08 }
        }];
    }

    start() {
        this.presentation = renderManager(this.context)?.presentation || null;
        this.updateFrame();
    }

    updateFrame() {
        const properties = this.context.getComponent()?.properties || {};
        const object = this.context.object?.mesh;
        const camera = renderCamera(this.context);
        if (!object || !camera) return;
        const objectPosition = new THREE.Vector3();
        object.getWorldPosition(objectPosition);
        const distance = camera.position.distanceTo(objectPosition);
        let screenFraction = null;
        if (camera.isPerspectiveCamera) {
            const sphere = new THREE.Sphere();
            new THREE.Box3().setFromObject(object).getBoundingSphere(sphere);
            const vertical = Math.max(1e-6, Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
            screenFraction = Math.min(1, sphere.radius / Math.max(1e-6, distance * vertical));
        }
        const level = selectLODLevel(properties.levels, distance, screenFraction);
        const levelKey = level?.id ?? level?.index ?? null;
        if (this.activeLevel === levelKey) return;
        this.activeLevel = levelKey;
        this.presentation?.clearNodeOwner?.(this.ownerToken);
        const names = new Set(Array.isArray(level?.children) ? level.children : []);
        object.children.filter((child) => !child.userData?.componentId).forEach((child, index) => {
            if (!level) return;
            this.presentation?.setNode?.(this.ownerToken, child, {
                overrideVisible: names.size ? names.has(child.name) : index === level.index
            }, { priority: 100 });
        });
        this.context.setStatus('ready', level
            ? `LOD ${levelKey} at ${distance.toFixed(1)} units`
            : 'No LOD levels configured');
    }

    update() {
        this.activeLevel = null;
        this.updateFrame();
    }

    getEditorState() { return { activeLevel: this.activeLevel }; }

    destroy() {
        this.presentation?.clearNodeOwner?.(this.ownerToken);
        this.presentation = null;
    }
}

export class DecalComponentRuntime {
    constructor(context) {
        this.context = context;
        this.mesh = null;
        this.feature = null;
        this.ownerToken = Symbol('decal');
        this.gizmos = createComponentGizmoController(context, {
            // The projector box is the authored volume the decal is cut from.
            // Only its front face ends up visible, so depth is otherwise
            // impossible to judge, and a decal that projects onto nothing looks
            // identical to one that was never configured.
            build: ({ properties, componentId }) => {
                const box = createWireBoxGizmo({
                    width: finite(properties.width, 1, 0.001, 10000),
                    height: finite(properties.height, 1, 0.001, 10000),
                    depth: finite(properties.depth, 1, 0.001, 10000),
                    color: DECAL_GIZMO_COLOR,
                    componentId
                });
                box.position.set(
                    finite(properties.offset?.x, 0),
                    finite(properties.offset?.y, 0),
                    finite(properties.offset?.z, 0.01)
                );
                box.rotation.set(
                    THREE.MathUtils.degToRad(finite(properties.rotation?.x, 0)),
                    THREE.MathUtils.degToRad(finite(properties.rotation?.y, 0)),
                    THREE.MathUtils.degToRad(finite(properties.rotation?.z, 0))
                );
                return box;
            }
        });
    }

    setEditorFocused() { this.gizmos.refresh(); }

    start() { this._build(); }

    _build() {
        this.mesh?.removeFromParent?.();
        this.mesh?.geometry?.dispose?.();
        this.mesh?.material?.dispose?.();
        const properties = this.context.getComponent()?.properties || {};
        const root = this.context.object?.mesh;
        const target = objectMeshes(root).find((node) =>
            node.isMesh && !node.userData?.componentId);
        let geometry = null;
        let projected = false;
        if (root && target) {
            try {
                root.updateMatrixWorld?.(true);
                target.updateMatrixWorld?.(true);
                const localPosition = new THREE.Vector3(
                    finite(properties.offset?.x, 0),
                    finite(properties.offset?.y, 0),
                    finite(properties.offset?.z, 0.01)
                );
                const worldPosition = root.localToWorld(localPosition.clone());
                const localQuaternion = new THREE.Quaternion().setFromEuler(new THREE.Euler(
                    THREE.MathUtils.degToRad(finite(properties.rotation?.x, 0)),
                    THREE.MathUtils.degToRad(finite(properties.rotation?.y, 0)),
                    THREE.MathUtils.degToRad(finite(properties.rotation?.z, 0))
                ));
                const rootQuaternion = new THREE.Quaternion();
                root.getWorldQuaternion(rootQuaternion);
                const worldOrientation = new THREE.Euler().setFromQuaternion(
                    rootQuaternion.multiply(localQuaternion)
                );
                geometry = new DecalGeometry(
                    target,
                    worldPosition,
                    worldOrientation,
                    new THREE.Vector3(
                        finite(properties.width, 1, 0.001, 10000),
                        finite(properties.height, 1, 0.001, 10000),
                        finite(properties.depth, 1, 0.001, 10000)
                    )
                );
                geometry.applyMatrix4(root.matrixWorld.clone().invert());
                projected = geometry.attributes.position?.count > 0;
            } catch {
                geometry?.dispose?.();
                geometry = null;
            }
        }
        geometry ||= new THREE.PlaneGeometry(
            finite(properties.width, 1, 0.001, 10000),
            finite(properties.height, 1, 0.001, 10000)
        );
        const material = new THREE.MeshBasicMaterial({
            color: properties.color || '#ffffff',
            transparent: true,
            opacity: finite(properties.opacity, 1, 0, 1),
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -4,
            side: properties.doubleSided === true ? THREE.DoubleSide : THREE.FrontSide
        });
        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.name = `grid-decal:${this.context.component.id}`;
        if (!projected) {
            this.mesh.position.set(
                finite(properties.offset?.x, 0),
                finite(properties.offset?.y, 0),
                finite(properties.offset?.z, 0.01)
            );
            this.mesh.rotation.set(
                THREE.MathUtils.degToRad(finite(properties.rotation?.x, 0)),
                THREE.MathUtils.degToRad(finite(properties.rotation?.y, 0)),
                THREE.MathUtils.degToRad(finite(properties.rotation?.z, 0))
            );
        }
        this.mesh.userData.projectedDecal = projected;
        this.mesh.userData.entityId = this.context.object?.id;
        this.mesh.userData.componentId = this.context.component.id;
        this.context.object?.mesh?.add?.(this.mesh);
        const manager = renderManager(this.context);
        const cost = {
            decals: 1,
            drawCalls: 1,
            triangles: geometryTriangles(this.mesh)
        };
        if (!this.feature && manager) {
            this.feature = manager.register(this.ownerToken, {
                id: `decal:${this.context.component.id}`,
                type: 'decal',
                priority: properties.priority,
                cost,
                apply: () => { if (this.mesh) this.mesh.visible = true; },
                suspend: () => { if (this.mesh) this.mesh.visible = false; }
            });
        } else this.feature?.update?.({ priority: properties.priority, cost });
        this.gizmos.refresh();
    }

    update() { this._build(); }
    getEditorState() {
        return {
            projected: this.mesh?.userData?.projectedDecal === true,
            feature: this.feature?.getStatus?.() || null
        };
    }
    destroy() {
        this.gizmos.destroy();
        this.feature?.destroy?.();
        this.mesh?.removeFromParent?.();
        this.mesh?.geometry?.dispose?.();
        this.mesh?.material?.dispose?.();
        this.mesh = null;
    }
}

export class ReflectionProbeComponentRuntime {
    constructor(context) {
        this.context = context;
        this.feature = null;
        this.ownerToken = Symbol('reflection-probe');
        this.target = null;
        this.camera = null;
        this.unregisterRendererTexture = null;
        this.presentation = null;
        this.elapsed = Infinity;
        this.size = 0;
        this.schedule = [{
            id: 'probe-capture', phase: 'render-adjacent', method: 'updateFrame',
            continuous: true, updateRateHz: 2, sleepWhenHidden: true,
            cost: { cpuMs: 0.2, gpu: 6 }
        }];
        this.gizmos = createComponentGizmoController(context, {
            // A probe is an invisible capture point. The two shells are the near
            // and far clip distances that decide what the cubemap will contain.
            build: ({ properties, componentId }) => {
                const root = new THREE.Group();
                root.add(createPathGizmo({
                    points: [new THREE.Vector3()],
                    markerSize: 0.2,
                    color: PROBE_GIZMO_COLOR,
                    componentId
                }));
                root.add(createWireSphereGizmo({
                    radius: finite(properties.near, 0.1, 0.001, 10000),
                    color: PROBE_GIZMO_COLOR,
                    componentId
                }));
                root.add(createWireSphereGizmo({
                    // A far plane of 1,000,000 would swamp the scene; the shell
                    // is only a reach indicator, so cap what gets drawn.
                    radius: Math.min(finite(properties.far, 100, 0.01, 1000000), 50),
                    color: PROBE_GIZMO_COLOR,
                    opacity: 0.4,
                    componentId
                }));
                return root;
            }
        });
    }

    setEditorFocused() { this.gizmos.refresh(); }

    start() {
        const renderer = this.context.grid.modules.get('core.scene')?.renderer;
        if (!renderer) throw new Error('Reflection probes require the scene renderer');
        const properties = this.context.getComponent()?.properties || {};
        const size = Math.pow(2, Math.round(Math.log2(finite(properties.resolution, 128, 32, 512))));
        this.size = size;
        this.target = new THREE.WebGLCubeRenderTarget(size, {
            generateMipmaps: true,
            minFilter: THREE.LinearMipmapLinearFilter
        });
        this.camera = new THREE.CubeCamera(
            finite(properties.near, 0.1, 0.001, 10000),
            finite(properties.far, 100, 0.01, 1000000),
            this.target
        );
        this.context.object.mesh.add(this.camera);
        this.unregisterRendererTexture = this._registerRendererTexture();
        const manager = renderManager(this.context);
        this.presentation = manager?.presentation || null;
        this.feature = manager?.register(this.ownerToken, {
            id: `probe:${this.context.component.id}`,
            type: 'reflection-probe',
            priority: properties.priority,
            cost: this._captureCost(),
            apply: () => {
                this.camera.visible = true;
                this._applyProbeTexture();
            },
            suspend: () => {
                this.camera.visible = false;
                this.presentation?.clearMaterialOwner?.(this.ownerToken);
            }
        }) || null;
        this.gizmos.refresh();
        this.updateFrame(Infinity);
    }

    updateFrame(delta = 0) {
        this.elapsed += finite(delta, 0, 0, 10);
        const properties = this.context.getComponent()?.properties || {};
        const interval = 1 / finite(properties.updateRate, 0.25, 0.01, 10);
        if (properties.mode === 'manual' || this.elapsed < interval) return;
        this._syncBudget();
        if (this.feature?.getStatus?.()?.active === false) return;
        this.capture();
    }

    _captureCost() {
        const scene = this.context.grid.modules.get('core.scene')?.scene;
        const sceneCost = estimateSceneRenderCost(scene);
        const faceCount = 6;
        // Cube targets generate mipmaps. Four thirds is the complete mip chain.
        const textureBytes = Math.ceil(this.size * this.size * 4 * faceCount * (4 / 3));
        return {
            probes: 1,
            drawCalls: Math.max(1, sceneCost.drawCalls) * faceCount,
            triangles: sceneCost.triangles * faceCount,
            textureBytes
        };
    }

    _syncBudget() {
        return this.feature?.update?.({ cost: this._captureCost() }) || false;
    }

    capture() {
        const sceneModule = this.context.grid.modules.get('core.scene');
        if (!this.camera || !sceneModule?.renderer || !sceneModule?.scene) return false;
        this._syncBudget();
        if (this.feature?.getStatus?.()?.active === false) return false;
        this.elapsed = 0;
        const wasVisible = this.context.object.mesh.visible;
        this.context.object.mesh.visible = false;
        try { this.camera.update(sceneModule.renderer, sceneModule.scene); }
        finally { this.context.object.mesh.visible = wasVisible; }
        this._applyProbeTexture();
        this.context.setStatus('ready', 'Probe captured and applied; texture is renderer-owned and transient');
        return true;
    }

    _applyProbeTexture() {
        if (!this.presentation || !this.target?.texture) return false;
        const properties = this.context.getComponent()?.properties || {};
        this.presentation.clearMaterialOwner(this.ownerToken);
        const materials = new Set(selectRenderMaterialSlots(
            this.context.object?.mesh,
            properties.materialSlots
        ).map((slot) => resolveRenderPresentationMaterial(slot.material)).filter(Boolean));
        for (const material of materials) {
            this.presentation.setMaterial(this.ownerToken, material, {
                envMap: this.target.texture,
                envMapIntensity: finite(properties.intensity, 1, 0, 100)
            }, { priority: properties.priority });
        }
        return materials.size > 0;
    }

    _registerRendererTexture() {
        const source = this.target;
        return registerRendererTextureSource(source.texture, {
            kind: 'probe',
            getRevision: () => source.texture.pmremVersion,
            create: (renderer) => {
                const texture = source.texture;
                const target = new THREE.WebGLCubeRenderTarget(this.size, {
                    generateMipmaps: texture.generateMipmaps,
                    minFilter: texture.minFilter, magFilter: texture.magFilter,
                    type: texture.type, format: texture.format,
                    colorSpace: texture.colorSpace
                });
                try { renderer.initRenderTarget?.(target); }
                catch (error) { target.texture.dispose(); target.dispose(); throw error; }
                const properties = this.context.getComponent()?.properties || {};
                const camera = new THREE.CubeCamera(
                    finite(properties.near, 0.1, 0.001, 10000),
                    finite(properties.far, 100, 0.01, 1000000), target
                );
                return {
                    texture: target.texture,
                    update: ({ scene, excludedLayers = [] }) => {
                        const sourceCamera = this.camera;
                        const host = this.context.object?.mesh;
                        if (!sourceCamera || !host) throw new Error('Reflection probe was replaced');
                        sourceCamera.updateWorldMatrix(true, false);
                        sourceCamera.matrixWorld.decompose(camera.position, camera.quaternion, camera.scale);
                        camera.layers.mask = sourceCamera.layers.mask;
                        for (const layer of excludedLayers) camera.layers.disable(layer);
                        camera.updateMatrixWorld(true);
                        const visible = host.visible;
                        const mipmaps = target.texture.generateMipmaps;
                        host.visible = false;
                        try { camera.update(renderer, scene); }
                        finally {
                            host.visible = visible;
                            // CubeCamera changes this before rendering all six
                            // faces and does not restore it on a thrown render.
                            target.texture.generateMipmaps = mipmaps;
                        }
                    },
                    dispose: () => target.dispose()
                };
            }
        });
    }

    getEditorState() {
        return {
            feature: this.feature?.getStatus?.() || null,
            texture: !!this.target?.texture,
            // Feeds the material-slot picker the same stable ids the runtime
            // selects with, so the field needs no hand-written selectors.
            slots: indexRenderMaterialSlots(this.context.object?.mesh)
                .filter((slot) => !slot.node.userData?.componentId)
                .map((slot) => ({ id: slot.id, label: slot.label }))
        };
    }
    update() { this.destroy(); this.start(); }
    destroy() {
        this.gizmos.destroy();
        this.unregisterRendererTexture?.();
        this.unregisterRendererTexture = null;
        this.feature?.destroy?.();
        this.feature = null;
        this.presentation?.clearMaterialOwner?.(this.ownerToken);
        this.presentation = null;
        this.camera?.removeFromParent?.();
        this.camera = null;
        this.target?.texture?.dispose?.();
        this.target?.dispose?.();
        this.target = null;
        this.size = 0;
    }
}

export class RenderVisibilityComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol('render-visibility');
        this.presentation = null;
        this.nodes = [];
        this.occluded = false;
        this.schedule = [{
            id: 'visibility', phase: 'late-transform', method: 'updateFrame',
            continuous: true, updateRateHz: 10, cost: { cpuMs: 0.05 }
        }];
    }

    start() {
        this.presentation = renderManager(this.context)?.presentation || null;
        this.updateFrame();
    }

    updateFrame() {
        const properties = this.context.getComponent()?.properties || {};
        const root = this.context.object?.mesh;
        const camera = renderCamera(this.context);
        if (!root || !camera) return;
        const position = new THREE.Vector3();
        root.getWorldPosition(position);
        const distance = camera.position.distanceTo(position);
        let occluded = false;
        if (properties.occlusion === true) {
            try {
                const physics = this.context.grid.modules.get('core.physics')?.api;
                const excludeProxyIds = physics?.getObjectProxyIds?.(
                    this.context.object?.id
                ) || [];
                const hits = physics?.segmentCast?.({
                    start: camera.position,
                    end: position,
                    maxResults: 8,
                    triggers: 'exclude',
                    excludeProxyIds
                }) || [];
                const list = Array.isArray(hits) ? hits : hits?.hits || [];
                occluded = list.some((hit) =>
                    hit?.metadata?.entityId !== this.context.object?.id);
                this.context.reportUsage?.({ queries: 1 });
            } catch {
                // Missing/reloading physics fails visible rather than hiding content.
            }
        }
        this.occluded = occluded;
        const visible = properties.visible !== false && !occluded
            && distance >= finite(properties.minDistance, 0, 0)
            && distance <= finite(properties.maxDistance, Infinity, 0);
        this.presentation?.clearNodeOwner?.(this.ownerToken);
        this.nodes = objectMeshes(root);
        for (const node of this.nodes) {
            this.presentation?.setNode?.(this.ownerToken, node, {
                visible,
                layerMask: Math.max(1, Math.round(finite(properties.layerMask, 1, 1, 0x7fffffff))),
                frustumCulled: properties.frustumCulled !== false
            }, { priority: 1000 });
        }
        this.context.reportUsage?.({ drawCalls: visible ? this.nodes.length : 0 });
    }

    update() { this.updateFrame(); }
    getEditorState() { return { occluded: this.occluded, nodes: this.nodes.length }; }
    destroy() {
        this.presentation?.clearNodeOwner?.(this.ownerToken);
        this.presentation = null;
        this.nodes = [];
    }
}

export class PostProcessStackComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol('post-process-stack');
        this.assetHandle = null;
        this.feature = null;
        this.currentPasses = [];
        this.assetHash = '';
        this.generation = 0;
        this.destroyed = false;
    }

    _applyScene() {
        if (this.destroyed) return false;
        const scene = this.context.grid.modules.get('core.scene');
        const status = scene?.api?.applyPostProcessStack?.(
            this.ownerToken,
            this.currentPasses
        );
        if (!status) throw new Error('Ordered post-processing is unavailable');
        return status;
    }

    _resetScene() {
        return this.context.grid.modules.get('core.scene')?.api
            ?.resetPostProcessStack?.(this.ownerToken) || false;
    }

    async _apply() {
        const generation = ++this.generation;
        const properties = this.context.getComponent()?.properties || {};
        const scene = this.context.grid.modules.get('core.scene');
        if (!scene?.api?.applyPostProcessStack) {
            throw new Error('Ordered post-processing is unavailable');
        }
        this.assetHandle?.release?.();
        this.assetHandle = null;
        this.assetHash = '';
        let passes = Array.isArray(properties.passes) ? clone(properties.passes, []) : [];
        if (properties.asset && typeof properties.asset === 'object') {
            if (!scene.api.registerPostProcessAsset) {
                throw new Error('Reusable post-process assets are unavailable');
            }
            const handle = await scene.api.registerPostProcessAsset(properties.asset, {
                expectedHash: properties.expectedHash || undefined
            });
            if (this.destroyed || generation !== this.generation) {
                handle?.release?.();
                return false;
            }
            this.assetHandle = handle;
            this.assetHash = handle?.hash || '';
            passes = handle?.createInstance?.({
                intensityScale: properties.intensityScale,
                disabledPasses: properties.disabledPasses
            }) || [];
        }
        this.currentPasses = passes.slice(0, 16);
        const enabledPasses = this.currentPasses.filter((pass) => pass?.enabled !== false);
        const auxiliaryInputs = new Set(enabledPasses
            .flatMap((pass) => Array.isArray(pass?.inputs) ? pass.inputs : [])
            .filter((input) => input !== 'color'));
        const renderer = scene.renderer;
        const width = Math.max(1, Number(renderer?.domElement?.width) || 1);
        const height = Math.max(1, Number(renderer?.domElement?.height) || 1);
        const passScales = enabledPasses.map((pass) =>
            finite(pass?.resolutionScale, 1, 0.25, 1));
        const scaledTargetPixels = passScales.reduce((sum, scale) =>
            sum + (scale < 0.999 ? width * height * scale * scale : 0), 0);
        const auxiliaryScale = passScales.length ? Math.min(...passScales) : 1;
        const basePixels = width * height * 2;
        const auxiliaryPixels = width * height * auxiliaryScale * auxiliaryScale
            * auxiliaryInputs.size;
        const cost = {
            postPasses: enabledPasses.length,
            drawCalls: enabledPasses.length + auxiliaryInputs.size,
            textureBytes: Math.ceil(
                (basePixels + auxiliaryPixels + scaledTargetPixels) * 8
            )
        };
        const featureConfig = {
            passes: this.currentPasses.length,
            assetHash: this.assetHash,
            inputs: [...auxiliaryInputs]
        };
        if (!this.feature) {
            this.feature = renderManager(this.context)?.register(this.ownerToken, {
                id: `post-process:${this.context.component.id}`,
                type: 'post-process-stack',
                priority: properties.priority,
                enabled: properties.enabled !== false,
                cost,
                config: featureConfig,
                apply: () => this._applyScene(),
                suspend: () => this._resetScene()
            }) || null;
        } else {
            this.feature.update?.({
                priority: properties.priority,
                enabled: properties.enabled !== false,
                cost,
                config: featureConfig,
                apply: () => this._applyScene(),
                suspend: () => this._resetScene()
            });
        }
        const featureStatus = this.feature?.getStatus?.();
        if (!this.feature && properties.enabled !== false) this._applyScene();
        const status = scene.api.getPostProcessStackStatus?.();
        this.context.setStatus(
            featureStatus?.active === false ? 'sleeping' : 'ready',
            `${status?.passes?.filter?.((pass) => pass.enabled)?.length || 0}/${this.currentPasses.length} post passes` +
                `${this.assetHash ? `; ${this.assetHash.slice(0, 12)}` : ''}` +
                `${featureStatus?.reason === 'budget' ? '; budget-suspended' : ''}`
        );
        return true;
    }
    async start() { return await this._apply(); }
    async update() { return await this._apply(); }
    getEditorState() {
        return {
            ...(this.context.grid.modules.get('core.scene')?.api?.getPostProcessStackStatus?.() || {}),
            assetHash: this.assetHash,
            feature: this.feature?.getStatus?.() || null
        };
    }
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.generation++;
        this.feature?.destroy?.();
        this.feature = null;
        this._resetScene();
        this.assetHandle?.release?.();
        this.assetHandle = null;
        this.currentPasses = [];
    }
}

export class VFXGraphComponentRuntime {
    constructor(context) {
        this.context = context;
        this.runtime = null;
        this.points = null;
        this.rendererOutputs = new Map();
        this.feature = null;
        this.ownerToken = Symbol('vfx-graph');
        this.sharedElapsed = 0;
        this.sharedCycle = 0;
        this.transportRevision = 0;
        this.lastSharedAction = { name: 'restart', args: {} };
        this.lastSharedActionAt = 0;
        this.replicationInitialized = false;
        this.hasReplicatedState = false;
        this.sharedClockTracker = {};
        this.schedule = [{
            id: 'vfx-fixed', phase: 'fixed', method: 'updateFrame',
            continuous: true, sleepWhenHidden: true, maxDistance: 500,
            cost: { cpuMs: 1, gpu: 1 }
        }];
    }

    start() {
        const properties = this.context.getComponent()?.properties || {};
        const asset = normalizeVFXAsset(properties.asset || {});
        this.runtime = new VFXRuntime(asset, {
            collision: (query) => {
                if (properties.collision !== true) return null;
                const physics = this.context.grid.modules.get('core.physics');
                const hits = physics?.api?.segmentCast?.({
                    start: query.from,
                    end: query.to,
                    maxResults: 1,
                    includeTriggers: false
                });
                const hit = Array.isArray(hits) ? hits[0] : hits?.hits?.[0];
                return hit ? { hit: true, normal: hit.normal, objectId: hit.owner?.id } : null;
            },
            onEvent: (event) => this.context.isHostActive?.() === false
                || !mayRunSharedPlaybackSideEffects(
                    this.context,
                    this.context.getComponent()?.properties?.syncPlayback !== false
                )
                ? false
                : this.context.manager?.emitMessage?.(
                    this.context.target,
                    `vfx-${event.type}`,
                    event,
                    { componentId: this.context.component.id, type: 'vfx-graph' }
                )
        });
        let remainingRibbonSegments = asset.budgets.ribbonSegments;
        let remainingLights = 8;
        let remainingDecals = 32;
        const remainingTypes = new Map();
        for (const emitter of asset.emitters) {
            remainingTypes.set(emitter.renderer.type, (remainingTypes.get(emitter.renderer.type) || 0) + 1);
        }
        for (const emitter of asset.emitters) {
            const capacity = Math.min(emitter.maxParticles, asset.budgets.particles);
            const sameTypeRemaining = Math.max(1, remainingTypes.get(emitter.renderer.type) || 1);
            const output = this._createRendererOutput(emitter, properties, {
                capacity,
                ribbonSegments: Math.min(
                    emitter.renderer.segments,
                    Math.floor(remainingRibbonSegments / sameTypeRemaining)
                ),
                lights: Math.min(capacity, Math.floor(remainingLights / sameTypeRemaining)),
                decals: Math.min(capacity, Math.floor(remainingDecals / sameTypeRemaining))
            });
            if (emitter.renderer.type === 'ribbon') remainingRibbonSegments -= output.capacity;
            if (emitter.renderer.type === 'light') remainingLights -= output.capacity;
            if (emitter.renderer.type === 'decal') remainingDecals -= output.capacity;
            remainingTypes.set(emitter.renderer.type, sameTypeRemaining - 1);
            this.rendererOutputs.set(emitter.id, output);
            this.context.object?.mesh?.add?.(output.root);
        }
        this.points = [...this.rendererOutputs.values()].find((output) => output.type === 'sprite')?.root || null;
        const manager = renderManager(this.context);
        const costs = this._maximumRendererCost(asset);
        this.feature = manager?.register(this.ownerToken, {
            id: `vfx:${this.context.component.id}`,
            type: 'vfx', priority: properties.priority,
            cost: costs,
            apply: () => this._setOutputsVisible(true),
            suspend: () => this._setOutputsVisible(false)
        }) || null;
        if (this.usesSharedPlayback()) this.runtime.stop(null, { clear: true });
    }

    _baseMaterialParameters(emitter, properties) {
        const authored = emitter.renderer.material || {};
        return {
            color: authored.color || '#ffffff',
            transparent: authored.transparent !== false,
            opacity: finite(authored.opacity, 1, 0, 1),
            depthWrite: authored.depthWrite === true,
            blending: (authored.blending || properties.blending) === 'additive'
                ? THREE.AdditiveBlending : THREE.NormalBlending
        };
    }

    _tagOutput(root, emitter) {
        root.name = `grid-vfx:${this.context.component.id}:${emitter.id}:${emitter.renderer.type}`;
        root.userData.entityId = this.context.object?.id;
        root.userData.componentId = this.context.component.id;
        root.userData.vfxEmitterId = emitter.id;
        root.userData.vfxRenderer = emitter.renderer.type;
        return root;
    }

    _createRendererOutput(emitter, properties, allocation) {
        const type = emitter.renderer.type;
        const materialParameters = this._baseMaterialParameters(emitter, properties);
        const resources = { geometries: new Set(), materials: new Set() };
        let root;
        let capacity = allocation.capacity;
        if (type === 'mesh') {
            const primitive = emitter.renderer.mesh?.primitive;
            const width = finite(emitter.renderer.width, 0.1, 0.001, 1000);
            const geometry = primitive === 'sphere'
                ? new THREE.SphereGeometry(width * 0.5, 8, 6)
                : primitive === 'plane'
                    ? new THREE.PlaneGeometry(width, width)
                    : new THREE.BoxGeometry(width, width, width);
            const material = new THREE.MeshBasicMaterial({ ...materialParameters, vertexColors: true });
            root = new THREE.InstancedMesh(geometry, material, capacity);
            root.count = 0;
            root.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
            resources.geometries.add(geometry);
            resources.materials.add(material);
        } else if (type === 'ribbon') {
            capacity = allocation.ribbonSegments;
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(capacity * 2 * 3), 3));
            geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(capacity * 2 * 3), 3));
            geometry.setDrawRange(0, 0);
            const material = new THREE.LineBasicMaterial({ ...materialParameters, vertexColors: true });
            root = new THREE.LineSegments(geometry, material);
            resources.geometries.add(geometry);
            resources.materials.add(material);
        } else if (type === 'light') {
            capacity = allocation.lights;
            root = new THREE.Group();
            for (let index = 0; index < capacity; index++) {
                const light = new THREE.PointLight(
                    materialParameters.color,
                    finite(emitter.renderer.material?.intensity, 1, 0, 100),
                    finite(emitter.renderer.material?.distance, 10, 0, 10000)
                );
                light.visible = false;
                root.add(light);
            }
        } else if (type === 'decal') {
            capacity = allocation.decals;
            root = new THREE.Group();
            const width = finite(emitter.renderer.width, 0.1, 0.001, 1000);
            const geometry = new THREE.PlaneGeometry(width, width);
            const material = new THREE.MeshBasicMaterial({
                ...materialParameters,
                side: THREE.DoubleSide,
                polygonOffset: true,
                polygonOffsetFactor: -2
            });
            resources.geometries.add(geometry);
            resources.materials.add(material);
            for (let index = 0; index < capacity; index++) {
                const decal = new THREE.Mesh(geometry, material);
                decal.visible = false;
                root.add(decal);
            }
        } else {
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(capacity * 3), 3));
            geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(capacity * 3), 3));
            geometry.setDrawRange(0, 0);
            const material = new THREE.PointsMaterial({
                ...materialParameters,
                size: finite(emitter.renderer.material?.size ?? properties.pointSize, 0.1, 0.001, 100),
                vertexColors: true
            });
            root = new THREE.Points(geometry, material);
            resources.geometries.add(geometry);
            resources.materials.add(material);
        }
        this._tagOutput(root, emitter);
        return {
            type,
            root,
            capacity,
            particleCapacity: allocation.capacity,
            emitter,
            resources,
            visibleByBudget: true
        };
    }

    /**
     * Reserves what the outputs can actually hold, not the authored ceiling.
     * `budgets.particles` is a per-effect cap the runtime applies on top of each
     * emitter's own `maxParticles`, so charging it would reserve the ceiling for
     * every effect and exhaust the scene-wide particle limit after a handful of
     * concurrent effects.
     */
    _maximumRendererCost(asset) {
        let drawCalls = 0;
        let lights = 0;
        let decals = 0;
        let ribbons = 0;
        let particles = 0;
        for (const output of this.rendererOutputs.values()) {
            particles += output.particleCapacity;
            if (output.type === 'light') lights += output.capacity;
            else if (output.type === 'decal') decals += output.capacity, drawCalls += output.capacity;
            else if (output.type === 'ribbon') ribbons++, drawCalls++;
            else drawCalls++;
        }
        return {
            vfxEmitters: asset.emitters.length,
            particles: Math.min(particles, asset.budgets.particles),
            drawCalls,
            lights,
            decals,
            ribbons
        };
    }

    _setOutputsVisible(visible) {
        for (const output of this.rendererOutputs.values()) {
            output.visibleByBudget = visible;
            output.root.visible = visible;
        }
    }

    _writePointOutput(output, particles) {
        const positions = output.root.geometry.attributes.position;
        const colors = output.root.geometry.attributes.color;
        const count = Math.min(particles.length, positions.count);
        const color = new THREE.Color();
        for (let index = 0; index < count; index++) {
            const particle = particles[index];
            positions.setXYZ(index, particle.x, particle.y, particle.z);
            setThreeColor(color, particle.color);
            colors.setXYZ(index, color.r, color.g, color.b);
        }
        positions.needsUpdate = true;
        colors.needsUpdate = true;
        output.root.geometry.setDrawRange(0, count);
        return count;
    }

    _writeMeshOutput(output, particles) {
        const count = Math.min(particles.length, output.capacity);
        const matrix = new THREE.Matrix4();
        const position = new THREE.Vector3();
        const scale = new THREE.Vector3();
        const rotation = new THREE.Quaternion();
        const color = new THREE.Color();
        for (let index = 0; index < count; index++) {
            const particle = particles[index];
            position.set(particle.x, particle.y, particle.z);
            scale.setScalar(finite(particle.size, 1, 0, 10000));
            matrix.compose(position, rotation, scale);
            output.root.setMatrixAt(index, matrix);
            setThreeColor(color, particle.color);
            output.root.setColorAt(index, color);
        }
        output.root.count = count;
        output.root.instanceMatrix.needsUpdate = true;
        if (output.root.instanceColor) output.root.instanceColor.needsUpdate = true;
        return count;
    }

    _writeRibbonOutput(output, ribbons) {
        const positions = output.root.geometry.attributes.position;
        const colors = output.root.geometry.attributes.color;
        const previous = new Map();
        const color = setThreeColor(new THREE.Color(), output.emitter.renderer.material?.color);
        let segments = 0;
        for (const point of ribbons) {
            const prior = previous.get(point.particleId);
            previous.set(point.particleId, point);
            if (!prior || segments >= output.capacity) continue;
            const offset = segments * 2;
            positions.setXYZ(offset, prior.x, prior.y, prior.z);
            positions.setXYZ(offset + 1, point.x, point.y, point.z);
            colors.setXYZ(offset, color.r, color.g, color.b);
            colors.setXYZ(offset + 1, color.r, color.g, color.b);
            segments++;
        }
        positions.needsUpdate = true;
        colors.needsUpdate = true;
        output.root.geometry.setDrawRange(0, segments * 2);
        return segments;
    }

    _writeObjectPool(output, particles) {
        const count = Math.min(particles.length, output.capacity);
        const color = new THREE.Color();
        for (let index = 0; index < output.root.children.length; index++) {
            const child = output.root.children[index];
            const particle = particles[index];
            child.visible = !!particle;
            if (!particle) continue;
            child.position.set(particle.x, particle.y, particle.z);
            child.scale.setScalar(finite(particle.size, 1, 0, 10000));
            setThreeColor(color, particle.color);
            if (child.isLight) child.color.copy(color);
            else child.material?.color?.copy?.(color);
        }
        return count;
    }

    usesSharedPlayback() {
        return usesSharedPlayback(
            this.context,
            this.context.getComponent()?.properties?.syncPlayback !== false
        );
    }

    async onReplicationRegistered({ restored = false } = {}) {
        if (!this.runtime || this.replicationInitialized) return false;
        this.replicationInitialized = true;
        if (!this.usesSharedPlayback()) return true;
        if (!this.context.replication.isAuthority()) {
            if (!restored && !this.hasReplicatedState) {
                this.context.setStatus?.('loading', 'Awaiting effects authority');
            }
            return true;
        }
        if (!restored) {
            this.runtime.restart();
            this.sharedElapsed = 0;
            this.transportRevision++;
            this.lastSharedAction = { name: 'restart', args: {} };
        }
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            restored ? { preserveRevision: true } : {}
        );
        return true;
    }

    captureReplicatedState() {
        const diagnostics = this.runtime?.getDiagnostics?.() || {};
        const emitterStates = (diagnostics.emitters || []).map((emitter) => ({
            id: String(emitter.id),
            playing: emitter.playing === true
        }));
        const clock = sharedPlaybackSampleClock(this.context, this.sharedClockTracker);
        const checkpoint = this.runtime?.captureCheckpoint?.() || null;
        return createSharedPlaybackState({
            enabled: this.context.getComponent()?.properties?.syncPlayback !== false,
            time: this.sharedElapsed,
            playing: emitterStates.some((emitter) => emitter.playing),
            rate: 1,
            cycle: this.sharedCycle,
            transportRevision: this.transportRevision,
            sampledAt: clock.now,
            clockSynchronized: clock.synchronized,
            clockId: clock.id,
            phaseAge: clock.phaseAge,
            assetId: String(this.runtime?.asset?.id || '').slice(0, 128),
            emitterStates,
            action: this.lastSharedAction.name,
            actionArgs: clone(this.lastSharedAction.args, {}),
            actionAt: this.lastSharedActionAt,
            checkpoint: checkpoint ? {
                ...checkpoint,
                at: this.sharedElapsed
            } : null
        });
    }

    _sharedSimulationContext() {
        return {
            visible: true,
            distance: 0,
            position: { x: 0, y: 0, z: 0 },
            cameraPosition: null
        };
    }

    _simulateSharedCatchup(seconds) {
        let remaining = Math.min(
            MAX_SHARED_VFX_CATCHUP_SECONDS,
            Math.max(0, finite(seconds, 0))
        );
        const batch = Math.max(
            this.runtime?.asset?.fixedStep || 1 / 60,
            (this.runtime?.asset?.fixedStep || 1 / 60) * 8
        );
        while (remaining > 1e-12) {
            const delta = Math.min(batch, remaining);
            this.runtime.update(delta, this._sharedSimulationContext());
            remaining -= delta;
        }
        this.sharedElapsed = finite(this.runtime?.time, this.sharedElapsed, 0);
    }

    _applyEmitterStates(states = []) {
        const expected = new Map(states.map((state) => [String(state.id), state.playing === true]));
        for (const emitter of this.runtime?.emitters?.values?.() || []) {
            if (expected.get(String(emitter.definition.id)) === true) {
                this.runtime.start(emitter.definition.id);
            } else {
                this.runtime.stop(emitter.definition.id);
            }
        }
    }

    _restoreRecentSharedSnapshot(state, resolved) {
        this.runtime.restart();
        this.sharedElapsed = 0;
        const actionAt = Math.min(
            resolved.time,
            Math.max(0, finite(state.actionAt, 0))
        );

        // The last bounded action is part of the deterministic replay
        // schedule. Replaying the whole phase first would make bursts age zero
        // and would leave particles alive after stop({ clear: true }).
        if (state.action === 'restart') {
            // A replicated full restart defines the origin represented by
            // state.time, so the restart above already applied this edge.
            this._simulateSharedCatchup(resolved.time);
            return;
        }
        this._simulateSharedCatchup(actionAt);
        this._executeSharedActionLocal(state.action, state.actionArgs || {});
        this._simulateSharedCatchup(Math.max(0, resolved.time - actionAt));
    }

    _restoreSharedSnapshot(state, resolved) {
        const checkpoint = state.checkpoint;
        const restoredCheckpoint = resolved.time > MAX_SHARED_VFX_CATCHUP_SECONDS
            && this.runtime.restoreCheckpoint?.(checkpoint) === true;
        if (restoredCheckpoint) {
            this.sharedElapsed = Math.max(0, finite(checkpoint.at, resolved.time));
            this._simulateSharedCatchup(
                Math.max(0, resolved.time - this.sharedElapsed)
            );
        } else {
            this._restoreRecentSharedSnapshot(state, resolved);
        }
        this._applyEmitterStates(state.emitterStates);
    }

    applyReplicatedState(state) {
        if (!this.runtime || !this.usesSharedPlayback() || state?.enabled !== true) return false;
        if (!Number.isSafeInteger(state.transportRevision)
            || state.transportRevision < this.transportRevision) return false;
        const resolved = resolveSharedPlaybackState(state, {
            now: sharedPlaybackResolveNow(this.context, state)
        });
        const first = !this.hasReplicatedState;
        const changed = state.transportRevision > this.transportRevision;
        if (first) {
            this._restoreSharedSnapshot(state, resolved);
        } else if (changed) {
            const maxLifetime = Math.max(0.01,
                ...(this.runtime?.asset?.emitters || []).map((emitter) =>
                    emitter.lifetime * (1 + Math.max(0, emitter.lifetimeVariance || 0))));
            const actionAge = Math.max(0, resolved.time
                - finite(state.actionAt, resolved.time, 0));
            if (state.action !== 'burst' || actionAge < maxLifetime) {
                this._executeSharedActionLocal(state.action, state.actionArgs || {});
            }
            const drift = resolved.time - this.sharedElapsed;
            if (drift > 0) this._simulateSharedCatchup(drift);
            this._applyEmitterStates(state.emitterStates);
        } else {
            const drift = resolved.time - this.sharedElapsed;
            if (drift > 1e-3 && drift <= 0.5) {
                this._simulateSharedCatchup(drift);
            } else if (Math.abs(drift) > 1) {
                this._restoreSharedSnapshot(state, resolved);
            }
        }
        this.sharedElapsed = resolved.time;
        this.sharedCycle = state.cycle;
        this.transportRevision = state.transportRevision;
        this.lastSharedAction = {
            name: state.action,
            args: clone(state.actionArgs, {})
        };
        this.lastSharedActionAt = finite(state.actionAt, resolved.time, 0);
        this.hasReplicatedState = true;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this.context.setStatus?.('ready', '');
        return true;
    }

    validateReplicatedCommand(name, args = {}) {
        if (!['start', 'stop', 'restart', 'burst'].includes(name)) return false;
        const emitterId = args?.emitterId;
        if (emitterId !== undefined && emitterId !== null
            && (typeof emitterId !== 'string' || emitterId.length > 128)) return false;
        // A partial restart resets the runtime's global clock but cannot be
        // reconstructed from the sparse full-effect checkpoint. Keep that
        // local-only until the wire state can represent per-emitter epochs.
        if (name === 'restart' && emitterId !== undefined && emitterId !== null) {
            return false;
        }
        if (name === 'burst') {
            const count = Number(args?.count ?? 1);
            if (!Number.isSafeInteger(count) || count < 1 || count > 512) return false;
        }
        return name !== 'stop' || args?.clear === undefined || typeof args.clear === 'boolean';
    }

    _executeSharedActionLocal(name, args = {}) {
        if (!this.runtime) return false;
        if (name === 'start') {
            this.runtime.start(args.emitterId || null);
            return true;
        }
        if (name === 'stop') {
            this.runtime.stop(args.emitterId || null, { clear: args.clear === true });
            return true;
        }
        if (name === 'restart') {
            this.runtime.restart(args.emitterId || null);
            return true;
        }
        if (name === 'burst') {
            this.runtime.burst(args.emitterId, args.count || 1);
            return true;
        }
        return false;
    }

    executeReplicatedCommand(name, args = {}) {
        if (!this.validateReplicatedCommand(name, args)) return false;
        if (!this._executeSharedActionLocal(name, args)) return false;
        this.transportRevision++;
        if (name === 'restart') {
            this.sharedCycle++;
            this.sharedElapsed = 0;
        }
        this.lastSharedAction = {
            name,
            args: {
                ...(args.emitterId ? { emitterId: String(args.emitterId) } : {}),
                ...(name === 'stop' ? { clear: args.clear === true } : {}),
                ...(name === 'burst' ? { count: Number(args.count || 1) } : {})
            }
        };
        this.lastSharedActionAt = this.sharedElapsed;
        return true;
    }

    requestCommand(name, args = {}, source = null) {
        if (!this.usesSharedPlayback()) {
            return this._executeSharedActionLocal(name, args);
        }
        return requestSharedPlaybackCommand(this, name, args, source);
    }

    updateFrame(delta, frame = {}) {
        if (!this.runtime) return;
        const objectPosition = new THREE.Vector3();
        this.context.object.mesh.getWorldPosition(objectPosition);
        const cameraPosition = renderCamera(this.context)?.position;
        const shared = this.usesSharedPlayback();
        const logicalElapsed = shared
            ? sharedPlaybackDelta(this.context, this.sharedClockTracker, delta)
            : delta;
        if (shared) this.sharedElapsed += Math.max(0, finite(logicalElapsed, 0));
        const simulationElapsed = Math.min(0.5, Math.max(0, finite(logicalElapsed, 0)));
        const snapshot = this.runtime.update(simulationElapsed, shared
            ? this._sharedSimulationContext()
            : {
                visible: this.context.object.mesh.visible,
                distance: cameraPosition?.distanceTo?.(objectPosition) || 0,
                position: { x: 0, y: 0, z: 0 },
                cameraPosition: cameraPosition
                    ? { x: cameraPosition.x, y: cameraPosition.y, z: cameraPosition.z }
                    : null
            });
        if (!shared) this.sharedElapsed = finite(this.runtime.time, this.sharedElapsed, 0);
        if (this.feature?.getStatus?.()?.active === false) return;
        const particlesByEmitter = new Map();
        for (const particle of snapshot.particles) {
            if (!particlesByEmitter.has(particle.emitterId)) particlesByEmitter.set(particle.emitterId, []);
            particlesByEmitter.get(particle.emitterId).push(particle);
        }
        const ribbonsByEmitter = new Map();
        for (const point of snapshot.ribbons) {
            if (!ribbonsByEmitter.has(point.emitterId)) ribbonsByEmitter.set(point.emitterId, []);
            ribbonsByEmitter.get(point.emitterId).push(point);
        }
        let count = 0;
        let drawCalls = 0;
        for (const [emitterId, output] of this.rendererOutputs) {
            const particles = particlesByEmitter.get(emitterId) || [];
            let rendered = 0;
            if (output.type === 'sprite') rendered = this._writePointOutput(output, particles);
            else if (output.type === 'mesh') rendered = this._writeMeshOutput(output, particles);
            else if (output.type === 'ribbon') rendered = this._writeRibbonOutput(
                output, ribbonsByEmitter.get(emitterId) || []);
            else rendered = this._writeObjectPool(output, particles);
            count += rendered;
            if (rendered) drawCalls += output.type === 'decal' ? rendered : output.type === 'light' ? 0 : 1;
        }
        this.context.reportUsage?.({
            particles: snapshot.particles.length,
            drawCalls,
            gpu: count
        });
    }

    startEffect(args = {}, source = null) { return this.requestCommand('start', args, source); }
    stopEffect(args = {}, source = null) { return this.requestCommand('stop', args, source); }
    restartEffect(args = {}, source = null) { return this.requestCommand('restart', args, source); }
    burst(args = {}, source = null) { return this.requestCommand('burst', args, source); }
    update() { this.destroy(); this.start(); }
    getEditorState() {
        return {
            ...this.runtime?.getDiagnostics?.(),
            feature: this.feature?.getStatus?.() || null,
            rendererOutputs: [...this.rendererOutputs.entries()].map(([emitterId, output]) => ({
                emitterId,
                type: output.type,
                capacity: output.capacity
            }))
        };
    }
    destroy() {
        this.feature?.destroy?.();
        this.feature = null;
        this.runtime?.destroy?.();
        this.runtime = null;
        for (const output of this.rendererOutputs.values()) {
            output.root.removeFromParent?.();
            for (const geometry of output.resources.geometries) geometry.dispose?.();
            for (const material of output.resources.materials) material.dispose?.();
        }
        this.rendererOutputs.clear();
        this.points = null;
    }
}

const RENDER_REPLICATION = Object.freeze({
    runtime: 'local-only', fields: { '*': 'authored-configuration' }
});

const GIZMO_FIELD = Object.freeze({
    type: 'boolean',
    label: 'Show bounds gizmo',
    description: 'Outlines the volume this component occupies. Shown automatically while this card is open.'
});

/**
 * Material slots are addressed by the stable `path#index` ids the runtime
 * publishes through getEditorState, so the inspector can offer the object's
 * real slots instead of asking an author to hand-write selector JSON. An empty
 * list keeps the existing "apply to every slot" behavior.
 */
const POST_PROCESS_PASS_ITEM = Object.freeze({
    type: 'struct',
    fields: {
        id: {
            type: 'string', label: 'Pass ID',
            description: 'Must be unique within this stack.'
        },
        enabled: { type: 'boolean', label: 'Enabled' },
        effect: {
            type: 'enum', label: 'Effect',
            options: CAMERA_EFFECT_PRESETS.map(({ value, label }) => ({ value, label }))
        },
        intensity: { type: 'number', label: 'Intensity', min: 0, max: 1, step: 0.01 },
        fragmentBody: {
            type: 'string', label: 'Custom GLSL body', multiline: true, rows: 8,
            description: 'Runs only for viewers who enabled the local Custom shaders setting.',
            visibleWhen: { property: 'effect', equals: 'custom' }
        },
        parameters: {
            type: 'map', label: 'Parameters',
            description: 'Named numeric knobs the chosen effect reads.',
            values: { type: 'number' }
        },
        inputs: {
            type: 'list', label: 'Extra inputs', maxItems: 4,
            description: 'Buffers beyond color that this pass samples.',
            itemLabel: 'Input',
            addLabel: '+ Add input',
            items: {
                type: 'enum', label: 'Buffer',
                options: [
                    { value: 'color', label: 'Color' },
                    { value: 'depth', label: 'Depth' },
                    { value: 'normal', label: 'Normal' },
                    { value: 'motion', label: 'Motion' }
                ]
            }
        },
        resolutionScale: {
            type: 'number', label: 'Resolution scale', min: 0.25, max: 1, step: 0.05,
            description: 'Below 1 renders the pass smaller and upscales it.'
        },
        order: { type: 'number', label: 'Order', min: -1000, max: 1000, step: 1 },
        fusionGroup: {
            type: 'string', label: 'Fusion group',
            description: 'Passes sharing a group may be merged into one draw.'
        },
        placement: {
            type: 'enum', label: 'Placement', options: [
                { value: 'pre-tone-map', label: 'Before tone mapping' },
                { value: 'post-tone-map', label: 'After tone mapping' }
            ]
        }
    }
});

// Shared with Material / Surface so every slot-targeting component offers the
// same control and the same runtime option key.


export function createMeshRendererComponentDefinition() {
    return {
        type: 'mesh-renderer', version: 1, displayName: 'Mesh Renderer', category: 'Rendering',
        description: 'Controls shadows, layers, and draw order.',
        keywords: ['shadow', 'layer', 'order'],
        essentials: ['visible', 'tint', 'overrideOpacity', 'opacity', 'castShadow', 'receiveShadow'],
        targets: ['object'], runtimeScope: 'visible',
        allowMultiple: false, replication: RENDER_REPLICATION,
        defaultProperties: {
            visible: true, castShadow: true, receiveShadow: true, frustumCulled: true,
            layerMask: 1, renderOrder: 0, priority: 0, materialSlots: [],
            tint: '#ffffff', overrideOpacity: false, opacity: 1, wireframe: false
        },
        propertySchema: {
            visible: { type: 'boolean', label: 'Visible' },
            materialSlots: MATERIAL_SLOTS_FIELD,
            tint: { type: 'color', label: 'Tint' },
            overrideOpacity: { type: 'boolean', label: 'Override opacity' },
            opacity: {
                type: 'number', label: 'Opacity', min: 0, max: 1, step: 0.01,
                visibleWhen: { property: 'overrideOpacity', equals: true }
            },
            wireframe: { type: 'boolean', label: 'Wireframe' },
            castShadow: { type: 'boolean', label: 'Cast shadows', group: 'Shadows' },
            receiveShadow: { type: 'boolean', label: 'Receive shadows', group: 'Shadows' },
            frustumCulled: {
                type: 'boolean', label: 'Frustum culled', group: 'Advanced',
                description: 'Turn off only for geometry a shader moves outside its bounds.'
            },
            layerMask: {
                type: 'integer', editor: 'bitmask', label: 'Render layers',
                min: 1, max: 2147483647, group: 'Advanced',
                description: 'Renderer layers this object draws on. Objects are on layer 0 by default.'
            },
            renderOrder: {
                type: 'integer', label: 'Render order', min: -10000, max: 10000, step: 1,
                group: 'Advanced',
                description: 'Higher values draw later among transparent surfaces.'
            },
            priority: {
                type: 'number', label: 'Budget priority', min: -1000, max: 1000, step: 1,
                group: 'Advanced'
            }
        },
        createRuntime: (context) => new MeshRendererComponentRuntime(context)
    };
}

export function createLODGroupComponentDefinition() {
    return {
        type: 'lod-group', version: 1, displayName: 'LOD Group', category: 'Rendering',
        description: 'Swaps in simpler models at a distance to keep the space fast.',
        keywords: ['performance', 'distance', 'detail'],
        targets: ['object'], runtimeScope: 'visible',
        allowMultiple: false, replication: RENDER_REPLICATION,
        defaultProperties: { levels: [] },
        propertySchema: {
            levels: {
                type: 'list',
                label: 'Levels',
                description: 'Each level replaces the previous one as the camera moves away. Levels are sorted by distance at runtime, so the authoring order does not matter.',
                itemLabel: 'Level',
                addLabel: '+ Add level',
                maxItems: 8,
                items: {
                    type: 'struct',
                    fields: {
                        id: {
                            type: 'string', label: 'Name',
                            description: 'Optional label used in this component’s status line.'
                        },
                        distance: {
                            type: 'number', label: 'Switch at distance',
                            min: 0, max: 1000000, step: 0.5
                        },
                        screenFraction: {
                            type: 'number', label: 'Or at screen size',
                            min: 0, max: 1, step: 0.01,
                            description: 'Fraction of the viewport height. Above 0 this wins over distance.'
                        },
                        children: {
                            type: 'list',
                            label: 'Child nodes to show',
                            description: 'Names of the child objects this level shows. Empty selects the child at this level’s index.',
                            itemLabel: 'Node',
                            addLabel: '+ Add child node',
                            maxItems: 64,
                            items: { type: 'string', label: 'Node name' }
                        }
                    }
                }
            }
        },
        createRuntime: (context) => new LODGroupComponentRuntime(context)
    };
}

export function createDecalComponentDefinition() {
    return {
        type: 'decal', version: 1, displayName: 'Decal', category: 'Rendering',
        description: 'Projects a picture onto nearby surfaces.',
        keywords: ['sticker', 'poster', 'paint'],
        essentials: ['width', 'height', 'depth', 'color', 'opacity'],
        targets: ['object'], runtimeScope: 'visible',
        allowMultiple: true, replication: RENDER_REPLICATION,
        defaultProperties: {
            width: 1, height: 1, depth: 1, offset: { x: 0, y: 0, z: 0.01 },
            rotation: { x: 0, y: 0, z: 0 }, color: '#ffffff', opacity: 1,
            doubleSided: false, priority: 0, showGizmo: false
        },
        propertySchema: {
            showGizmo: {
                ...GIZMO_FIELD,
                label: 'Show projector box',
                description: 'Outlines the volume the decal is projected from, including its depth. Shown automatically while this card is open.'
            },
            width: { type: 'number', label: 'Width', min: 0.001, max: 10000, step: 0.05 },
            height: { type: 'number', label: 'Height', min: 0.001, max: 10000, step: 0.05 },
            depth: {
                type: 'number', label: 'Projection depth', min: 0.001, max: 10000, step: 0.05,
                description: 'How far the decal reaches into the surface it wraps.'
            },
            offset: { type: 'vector3', label: 'Local offset', step: 0.01 },
            rotation: { type: 'vector3', label: 'Local rotation degrees', step: 1 },
            color: { type: 'color', label: 'Tint' },
            opacity: { type: 'number', label: 'Opacity', min: 0, max: 1, step: 0.01 },
            doubleSided: { type: 'boolean', label: 'Double sided' },
            priority: {
                type: 'number', label: 'Budget priority', min: -1000, max: 1000, step: 1,
                group: 'Advanced'
            }
        },
        createRuntime: (context) => new DecalComponentRuntime(context)
    };
}

export function createReflectionProbeComponentDefinition() {
    return {
        type: 'reflection-probe', version: 1, displayName: 'Reflection / Light Probe', category: 'Rendering',
        description: 'Captures the surroundings so shiny surfaces can reflect them.',
        keywords: ['mirror', 'shiny', 'reflection'],
        essentials: ['mode', 'updateRate', 'resolution', 'intensity'],
        targets: ['object'], runtimeScope: 'visible',
        allowMultiple: true, replication: RENDER_REPLICATION,
        defaultProperties: {
            resolution: 128, near: 0.1, far: 100, mode: 'interval',
            updateRate: 0.25, intensity: 1, materialSlots: [], priority: 0,
            showGizmo: false
        },
        propertySchema: {
            showGizmo: {
                ...GIZMO_FIELD,
                label: 'Show capture point',
                description: 'Marks where the probe captures from and the near and far distances it captures between. Shown automatically while this card is open.'
            },
            mode: {
                type: 'enum', label: 'Capture mode', options: [
                    { value: 'interval', label: 'Recapture on an interval' },
                    { value: 'manual', label: 'Only when told to capture' }
                ]
            },
            updateRate: {
                type: 'number', label: 'Captures per second', min: 0.01, max: 10, step: 0.05,
                visibleWhen: { property: 'mode', equals: 'interval' }
            },
            resolution: {
                type: 'integer', label: 'Cubemap resolution', min: 32, max: 512, step: 32,
                description: 'Rounded to the nearest power of two. Each face costs memory.'
            },
            near: { type: 'number', label: 'Near clipping plane', min: 0.001, max: 10000, step: 0.01 },
            far: { type: 'number', label: 'Far clipping plane', min: 0.01, max: 1000000, step: 1 },
            intensity: { type: 'number', label: 'Reflection intensity', min: 0, max: 100, step: 0.05 },
            materialSlots: MATERIAL_SLOTS_FIELD,
            priority: {
                type: 'number', label: 'Budget priority', min: -1000, max: 1000, step: 1,
                group: 'Advanced'
            }
        },
        actions: { capture: { label: 'Capture probe', execute: (runtime) => runtime?.capture?.() || false } },
        createRuntime: (context) => new ReflectionProbeComponentRuntime(context)
    };
}

export function createRenderVisibilityComponentDefinition() {
    return {
        type: 'render-visibility', version: 1, displayName: 'Render Layer / Visibility', category: 'Rendering',
        description: 'Hides or shows this object by layer and distance.',
        keywords: ['hide', 'show', 'visible', 'distance'],
        targets: ['object'], runtimeScope: 'visible',
        allowMultiple: false, replication: RENDER_REPLICATION,
        defaultProperties: {
            visible: true, layerMask: 1, minDistance: 0,
            maxDistance: 1000000, frustumCulled: true, occlusion: false
        },
        propertySchema: {
            visible: { type: 'boolean', label: 'Visible' },
            minDistance: {
                type: 'number', label: 'Hide closer than', min: 0, max: 1000000, step: 0.5,
                description: '0 keeps the object visible however close the camera gets.'
            },
            maxDistance: {
                type: 'number', label: 'Hide farther than', min: 0, max: 1000000, step: 0.5
            },
            occlusion: {
                type: 'boolean', label: 'Physics-query occlusion',
                description: 'Also hide the object when a physics query finds it blocked from view.'
            },
            layerMask: {
                type: 'integer', editor: 'bitmask', label: 'Render layers',
                min: 1, max: 2147483647, group: 'Advanced',
                description: 'Renderer layers this object draws on. Objects are on layer 0 by default.'
            },
            frustumCulled: {
                type: 'boolean', label: 'Frustum culled', group: 'Advanced',
                description: 'Turn off only for geometry a shader moves outside its bounds.'
            }
        },
        createRuntime: (context) => new RenderVisibilityComponentRuntime(context)
    };
}

export function createPostProcessStackComponentDefinition() {
    return {
        type: 'post-process-stack', version: 1, displayName: 'Post-process Stack', category: 'Environment',
        description: 'Adds screen effects such as bloom to this space.',
        keywords: ['bloom', 'glow', 'blur', 'effects', 'filter'],
        targets: ['space'], allowMultiple: false, replication: RENDER_REPLICATION,
        defaultProperties: {
            enabled: true,
            priority: 0,
            passes: [],
            asset: null,
            expectedHash: '',
            intensityScale: 1,
            disabledPasses: []
        },
        propertySchema: {
            enabled: { type: 'boolean', label: 'Enabled' },
            passes: {
                type: 'list',
                label: 'Passes',
                description: 'Run in the authored order after any reusable asset below.',
                itemLabel: 'Pass',
                addLabel: '+ Add pass',
                maxItems: 8,
                items: POST_PROCESS_PASS_ITEM
            },
            intensityScale: {
                type: 'number', label: 'Overall intensity', min: 0, max: 4, step: 0.05
            },
            asset: {
                type: 'optional',
                label: 'Reusable asset',
                group: 'Shared asset',
                value: {
                    type: 'struct',
                    fields: {
                        name: { type: 'string', label: 'Name' },
                        compatibility: {
                            type: 'string', label: 'Compatibility',
                            description: 'Renderer version this asset was authored against.'
                        },
                        passes: {
                            type: 'list', label: 'Passes', itemLabel: 'Pass',
                            addLabel: '+ Add pass', maxItems: 8,
                            items: POST_PROCESS_PASS_ITEM
                        }
                    }
                }
            },
            expectedHash: {
                type: 'string', label: 'Expected SHA-256', group: 'Shared asset',
                description: 'Optional. Refuses the asset above unless it hashes to this value.'
            },
            disabledPasses: {
                type: 'list', label: 'Locally disabled passes', group: 'Shared asset',
                description: 'Pass IDs this space skips without editing the shared asset.',
                itemLabel: 'Pass ID',
                addLabel: '+ Disable a pass',
                maxItems: 16,
                items: { type: 'string', label: 'Pass ID' }
            },
            priority: {
                type: 'number', label: 'Budget priority', min: -1000, max: 1000, step: 1,
                group: 'Advanced'
            }
        },
        validate(component) {
            if (!component?.properties?.asset) return [];
            try {
                normalizePostProcessAsset(component.properties.asset);
                return [];
            } catch (error) {
                return [{ path: 'properties.asset', message: error?.message || String(error) }];
            }
        },
        createRuntime: (context) => new PostProcessStackComponentRuntime(context)
    };
}

export function createVFXGraphComponentDefinition() {
    return {
        type: 'vfx-graph', version: 1, displayName: 'VFX Graph', category: 'Effects',
        description: 'Plays a layered particle effect from a reusable file.',
        keywords: ['explosion', 'particles', 'smoke', 'fire'],
        targets: ['object'], runtimeScope: 'visible', allowMultiple: true,
        replication: createSharedPlaybackReplication({
            commands: ['start', 'stop', 'restart', 'burst'],
            snapshotHz: 2,
            validateState: (state) => {
                const checkpoint = state.checkpoint;
                if (typeof state.assetId !== 'string'
                    || state.assetId.length > 128
                    || !Array.isArray(state.emitterStates)
                    || state.emitterStates.length > 16
                    || !['start', 'stop', 'restart', 'burst'].includes(state.action)
                    || !state.actionArgs
                    || typeof state.actionArgs !== 'object'
                    || Array.isArray(state.actionArgs)
                    || (state.action === 'restart'
                        && state.actionArgs.emitterId !== undefined
                        && state.actionArgs.emitterId !== null)
                    || !Number.isFinite(state.actionAt)
                    || state.actionAt < 0
                    || state.actionAt > 365 * 24 * 60 * 60
                    || !checkpoint
                    || checkpoint.version !== 1
                    || !Number.isFinite(checkpoint.at)
                    || checkpoint.at < 0
                    || !Number.isFinite(checkpoint.time)
                    || checkpoint.time < 0
                    || !Number.isFinite(checkpoint.accumulator)
                    || checkpoint.accumulator < 0
                    || !Number.isSafeInteger(checkpoint.sequence)
                    || checkpoint.sequence < 0
                    || !Array.isArray(checkpoint.emitters)
                    || checkpoint.emitters.length > 16) return false;
                return state.emitterStates.every((emitter) =>
                    emitter
                    && typeof emitter.id === 'string'
                    && emitter.id.length <= 128
                    && typeof emitter.playing === 'boolean')
                    && checkpoint.emitters.every((emitter) =>
                        emitter
                        && typeof emitter.id === 'string'
                        && emitter.id.length <= 128
                        && Number.isSafeInteger(emitter.randomState)
                        && emitter.randomState >= 0
                        && emitter.randomState <= 0xffffffff
                        && Number.isFinite(emitter.accumulator)
                        && emitter.accumulator >= 0
                        && Number.isFinite(emitter.elapsed)
                        && emitter.elapsed >= 0
                        && Number.isSafeInteger(emitter.cycle)
                        && emitter.cycle >= 0
                        && typeof emitter.playing === 'boolean'
                        && Array.isArray(emitter.burstCycles)
                        && emitter.burstCycles.length <= 64
                        && emitter.burstCycles.every((entry) =>
                            Array.isArray(entry)
                            && entry.length === 2
                            && typeof entry[0] === 'string'
                            && entry[0].length <= 128
                            && Number.isSafeInteger(entry[1])
                            && entry[1] >= 0));
            }
        }),
        defaultProperties: {
            asset: { version: 1, id: 'effect', emitters: [{ id: 'main', rate: 20, lifetime: 2 }] },
            pointSize: 0.1, blending: 'normal', collision: false, priority: 0,
            syncPlayback: true
        },
        propertySchema: {
            asset: { type: 'any', editor: 'json', rows: 12, label: 'VFX asset (JSON)' },
            pointSize: {
                type: 'number', label: 'Point size', min: 0.001, max: 100, step: 0.01
            },
            blending: {
                type: 'enum', label: 'Blending', options: [
                    { value: 'normal', label: 'Normal alpha' },
                    { value: 'additive', label: 'Additive glow' }
                ]
            },
            collision: {
                type: 'boolean', label: 'Collide with the world',
                description: 'Bounded collision checks; costs CPU per particle.'
            },
            priority: {
                type: 'number', label: 'Budget priority', min: -1000, max: 1000, step: 1
            },
            syncPlayback: {
                type: 'boolean',
                label: 'Synchronize effect timing',
                description: 'Shares effect transport and bursts while each peer renders the deterministic graph locally.'
            }
        },
        validate(component) {
            try { normalizeVFXAsset(component?.properties?.asset); return []; }
            catch (error) { return [{ path: 'properties.asset', message: error?.message || String(error) }]; }
        },
        actions: {
            start: {
                label: 'Start',
                execute: (runtime, args, _context, source) =>
                    runtime?.startEffect?.(args, source) || false
            },
            stop: {
                label: 'Stop',
                execute: (runtime, args, _context, source) =>
                    runtime?.stopEffect?.(args, source) || false
            },
            restart: {
                label: 'Restart',
                execute: (runtime, args, _context, source) =>
                    runtime?.restartEffect?.(args, source) || false
            },
            burst: {
                label: 'Burst',
                execute: (runtime, args, _context, source) =>
                    runtime?.burst?.(args, source) || false
            }
        },
        createRuntime: (context) => new VFXGraphComponentRuntime(context)
    };
}

export function validateShaderAssetComponent(value) {
    return normalizeShaderAsset(value);
}
