import * as THREE from 'three';

// North is -Z. Later IDs cover earlier IDs at exactly equal world Z.
export function compareFlatlandAnchors(a, b) {
    return a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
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
        this._anchor = new THREE.Vector3();
    }

    apply(entities, camera) {
        this.restore();
        const roots = new Set(entities.map(entity => entity?.mesh).filter(Boolean));
        const ordered = entities.filter(entity => entity?.mesh).map(entity => {
            entity.mesh.updateWorldMatrix(true, false);
            this._anchor.setFromMatrixPosition(entity.mesh.matrixWorld);
            return { entity, id: String(entity.id || entity.mesh.uuid), z: this._anchor.z };
        }).sort(compareFlatlandAnchors);
        const liveMaterials = new Set();
        this.ranks.clear();
        ordered.forEach(({ entity, id }, rank) => {
            this.ranks.set(id, rank);
            // The overhead camera is 250 units above its grounded anchor.
            // Reserve eye depth 5..105 for objects, ahead of the world floor.
            // NDC near is -1: the middle of NDC would be BEHIND that floor.
            const near = camera?.near ?? 0.1;
            const far = camera?.far ?? 25000;
            const width = (200 / (far - near)) / Math.max(1, ordered.length);
            const center = -1 + 2 * (105 - near) / (far - near) - (rank + 0.5) * width;
            const visit = node => {
                if (node !== entity.mesh && roots.has(node)) return;
                const record = { node, renderOrder: node.renderOrder, material: node.material };
                this.records.push(record);
                // Neutralize groupOrder: Three compares it before renderOrder.
                // Ranking Groups would put ordinary world editor overlays
                // behind later entity groups even with a high renderOrder.
                node.renderOrder = node.isGroup ? 0 : rank / Math.max(1, ordered.length);
                if (node.material) {
                    const adapt = source => {
                        const key = `${id}:${source.uuid}`;
                        liveMaterials.add(key);
                        let cached = this.materials.get(key);
                        if (!cached) {
                            cached = { source, material: source.clone(), band: { value: new THREE.Vector4() } };
                            this.materials.set(key, cached);
                        }
                        const material = cached.material;
                        material.copy(source);
                        material.depthTest = true;
                        if (!material.transparent) material.depthWrite = true;
                        cached.band.value.set(center, width * 0.45, near, far);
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
                                void main() {
                                    gridFlatlandOriginalMain();
                                    float originalDepth = (gl_Position.z / gl_Position.w + 1.0) * 0.5;
                                    float eyeDepth = mix(gridFlatlandBand.z, gridFlatlandBand.w, originalDepth);
                                    gl_Position.z = (gridFlatlandBand.x + gridFlatlandBand.y
                                        * (2.0 / 3.141592653589793) * atan(eyeDepth * 0.01)) * gl_Position.w;
                                }
                            `;
                        };
                        material.customProgramCacheKey = () => `${source.customProgramCacheKey()}:grid-flatland-depth-v1`;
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
