// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { FlatlandDrawingOrder, strokeOrder } from './FlatlandDrawingOrder.js';

// A decoder or UI event may finish between render and restore. Let owners
// update the persistent material without copying depth overrides back to it.
const sources = new WeakMap();

export function flatlandSourceMaterial(material) {
    return sources.get(material) ?? material;
}

// Only these two authored overrides have meaning. Legacy objects and
// unknown values keep automatic north-to-south ordering.
export function flatlandOrder(value) {
    return value === 1 || value === -1 ? value : 0;
}

// North is -Z. At exactly equal world Z the newer drawing wins, then the later ID.
export function compareFlatlandAnchors(a, b) {
    return flatlandOrder(a.order) - flatlandOrder(b.order) || a.z - b.z
        || (a.drawn || 0) - (b.drawn || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Put each entity in a separate clip-depth band, preserving geometry, lighting,
 * shadows and the overhead X/Z projection. renderOrder alone cannot order an
 * opaque model against a transparent image: Three uses separate render lists.
 * The bounded monotonic depth inside each band retains model self-occlusion.
 */
export class FlatlandDepthManager {
    constructor() {
        this.records = [];
        this.materials = new Map();
        this.ranks = new Map();
        this.drawings = new FlatlandDrawingOrder();
        this._anchor = new THREE.Vector3();
        this._bounds = new THREE.Box3();
        this._center = new THREE.Vector3();
        this._size = new THREE.Vector3();
    }

    apply(entities, camera, ground = new Set()) {
        this.restore();
        const roots = new Set(entities.map(entity => entity?.mesh).filter(Boolean));
        const records = entities.filter(entity => entity?.mesh).map(entity => {
            entity.mesh.updateWorldMatrix(true, false);
            this._anchor.setFromMatrixPosition(entity.mesh.matrixWorld);
            return { entity, id: String(entity.id || entity.mesh.uuid), z: ground.has(entity) ? -Infinity : this._anchor.z,
                order: flatlandOrder(entity.data?.flatlandOrder),
                drawn: entity.type === 'core:stroke' ? strokeOrder(entity.data?.strokeOrder) : 0 };
        });
        this.drawings.apply(records);
        const ordered = records.sort(compareFlatlandAnchors);
        const liveMaterials = new Set();
        this.ranks.clear();
        const sharedCount = ground.size ? ordered.filter(({entity}) => ground.has(entity)).length : 0;
        let groundRank;
        ordered.forEach(({ entity, id }, index) => {
            // All automatic Ground parts share the same projection and pick
            // rank. Ray distance and geometric depth resolve overlaps.
            const shared = ground.has(entity);
            if (shared) groundRank ??= index;
            const rank = shared ? groundRank : index;
            this.ranks.set(id, rank);
            // The overhead camera is 250 units above its grounded anchor.
            // Reserve eye depth 5..105 for objects, ahead of the world floor.
            // NDC near is -1: the middle of NDC would be BEHIND that floor.
            const near = camera?.near ?? 0.1;
            const far = camera?.far ?? 25000;
            const width = (200 / (far - near)) / Math.max(1, ordered.length);
            // Use the full span of the shared ranks for geometric precision.
            const span = shared ? sharedCount : 1;
            const center = -1 + 2 * (105 - near) / (far - near) - (rank + span / 2) * width;
            // Center the bounded mapping on THIS model, rather than on the
            // camera's far plane. atan(eyeDepth * .01) at eyeDepth=250 loses
            // almost all of a narrow band's precision to empty camera space.
            // Use cached mesh bounds (including SkinnedMesh bounds) only to
            // choose a useful scale; the mapping stays monotonic and bounded
            // even when animation/morphs move outside those bounds.
            entity.mesh.updateWorldMatrix(true, true);
            this._bounds.setFromObject(entity.mesh);
            if (camera?.matrixWorldInverse && !this._bounds.isEmpty()) {
                this._bounds.applyMatrix4(camera.matrixWorldInverse);
            }
            this._bounds.getCenter(this._center);
            this._bounds.getSize(this._size);
            const eyeCenter = !shared && camera?.matrixWorldInverse ? -this._center.z : 250;
            const eyeRadius = shared ? 10 : Math.max(0.001, this._size.z * 0.5);
            const clipCenter = -1 + 2 * (eyeCenter - near) / (far - near);
            const clipRadius = 2 * eyeRadius / (far - near);
            const visit = node => {
                if (node !== entity.mesh && roots.has(node)) return;
                const record = { node, renderOrder: node.renderOrder, material: node.material };
                this.records.push(record);
                // Neutralize groupOrder: Three compares it before renderOrder.
                // Ranking Groups would put ordinary world editor overlays
                // behind later entity groups even with a high renderOrder.
                // Keep authored intra-model queues (MToon outlines / alpha
                // parts) inside a disjoint per-entity render-order interval.
                node.renderOrder = node.isGroup ? 0
                    : (rank + 0.5 + 0.45 * (2 / Math.PI)
                        * Math.atan(record.renderOrder)) / Math.max(1, ordered.length);
                if (node.material) {
                    const adapt = source => {
                        const key = `${id}:${source.uuid}`;
                        liveMaterials.add(key);
                        let cached = this.materials.get(key);
                        if (!cached) {
                            cached = { source, material: source.clone(), band: { value: new THREE.Vector4() } };
                            sources.set(cached.material, source);
                            this.materials.set(key, cached);
                        }
                        const material = cached.material;
                        material.copy(source);
                        material.depthTest = true;
                        if (!material.transparent) material.depthWrite = true;
                        cached.band.value.set(center, width * span * 0.45, clipCenter, clipRadius);
                        if (source.isShaderMaterial) {
                            // Keep live custom-uniform values shared with the source,
                            // but give the presentation its own uniform dictionary.
                            material.uniforms = { ...source.uniforms, gridFlatlandBand: cached.band };
                            material.uniformsNeedUpdate = true;
                        }
                        material.onBeforeCompile = function(shader, renderer) {
                            source.onBeforeCompile.call(this, shader, renderer);
                            shader.uniforms.gridFlatlandBand = cached.band;
                            // Wrap main rather than a Three chunk: custom GLSL,
                            // sprites and stock model/image shaders all participate.
                            shader.vertexShader = shader.vertexShader.replace(
                                /void\s+main\s*\(\s*(?:void\s*)?\)/,
                                'void gridFlatlandOriginalMain()'
                            ) + `
                                uniform vec4 gridFlatlandBand;
                                varying float gridFlatlandRelativeDepth;
                                void main() {
                                    gridFlatlandOriginalMain();
                                    float relativeDepth = (gl_Position.z / gl_Position.w
                                        - gridFlatlandBand.z) / gridFlatlandBand.w;
                                    gridFlatlandRelativeDepth = relativeDepth;
                                    gl_Position.z = (gridFlatlandBand.x + gridFlatlandBand.y
                                        * (2.0 / 3.141592653589793) * atan(relativeDepth)) * gl_Position.w;
                                }
                            `;
                            // Apply the nonlinear mapping after interpolation too:
                            // mapping only vertices can invert occlusion where a
                            // sloped outer triangle covers a separate inner mesh.
                            shader.fragmentShader = shader.fragmentShader.replace(
                                /void\s+main\s*\(\s*(?:void\s*)?\)/,
                                'void gridFlatlandOriginalFragmentMain()'
                            ) + `
                                uniform vec4 gridFlatlandBand;
                                varying float gridFlatlandRelativeDepth;
                                void main() {
                                    gridFlatlandOriginalFragmentMain();
                                    gl_FragDepth = 0.5 + 0.5 * (gridFlatlandBand.x
                                        + gridFlatlandBand.y * (2.0 / 3.141592653589793)
                                        * atan(gridFlatlandRelativeDepth));
                                }
                            `;
                        };
                        material.customProgramCacheKey = () => `${source.customProgramCacheKey()}:grid-flatland-depth-v2`;
                        // Recompile when the source's shader configuration changes.
                        if (cached.version !== source.version) {
                            material.needsUpdate = true;
                            cached.version = source.version;
                        }
                        return material;
                    };
                    node.material = Array.isArray(node.material)
                        ? node.material.map(adapt) : adapt(node.material);
                }
                for (const child of node.children) visit(child);
            };
            visit(entity.mesh);
        });
        for (const [key, cached] of this.materials) {
            if (liveMaterials.has(key)) continue;
            cached.material.dispose();
            this.materials.delete(key);
        }
    }

    sortIntersections(hits) {
        return hits.sort((a, b) => {
            const rank = hit => this.ranks.get(String(
                hit.object.userData.entityId || hit.object.userData.selectionEntityId));
            const ar = rank(a) ?? -1, br = rank(b) ?? -1;
            return br - ar || a.distance - b.distance;
        });
    }

    restore() {
        for (const { node, renderOrder, material } of this.records) {
            node.renderOrder = renderOrder;
            if (material) node.material = material;
        }
        this.records = [];
        this.ranks.clear();
    }

    destroy() {
        this.restore();
        for (const cached of this.materials.values()) cached.material.dispose();
        this.materials.clear();
    }
}
