import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';

export const MATERIAL_SURFACE_ORIGINAL = Symbol.for('grid.materialSurface.original');

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function safeColor(value, fallback) {
    const color = splitSerializedColor(value, fallback);
    return { color: new THREE.Color(color.rgb), alpha: color.alpha };
}

function isIgnoredVisual(object, boundary) {
    let current = object;
    while (current && current !== boundary) {
        if (current.userData?.materialSurfaceIgnore) return true;
        current = current.parent;
    }
    return false;
}

function materialArray(value) {
    return Array.isArray(value) ? value : value ? [value] : [];
}

function sameAssignment(mesh, record) {
    if (record.wasArray !== Array.isArray(mesh.material)) return false;
    const current = materialArray(mesh.material);
    return current.length === record.overrides.length
        && current.every((material, index) => material === record.overrides[index]);
}

export class MaterialSurfaceComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.records = new Map();
        this.destroyed = false;
        this.needsUpdate = true;
        this._tint = new THREE.Color();
        this._emissive = new THREE.Color();
        this._emissiveContribution = new THREE.Color();
    }

    start() {
        if (!this.object?.mesh?.traverse) throw new Error('This object has no visual materials');
        this._reconcileMaterials();
        this.context.setStatus('ready', '');
    }

    update() {
        this._reconcileMaterials(true);
    }

    updateFrame() {
        this._reconcileMaterials(false);
    }

    _reconcileMaterials(force = false) {
        if (this.destroyed || !this.object?.mesh) return;
        const seen = new Set();
        this.object.mesh.traverse((mesh) => {
            if (!mesh?.isMesh || !mesh.material || isIgnoredVisual(mesh, this.object.mesh)) return;
            const existing = this.records.get(mesh);
            if (existing && sameAssignment(mesh, existing)) {
                seen.add(mesh);
                this._applyRecord(existing, force);
                return;
            }
            if (existing) this._releaseRecord(mesh, existing, false);
            // Invisible hit proxies deliberately use `material.visible=false`.
            // They remain raycastable and should never become visible through
            // an appearance component.
            const originals = materialArray(mesh.material);
            if (!originals.some(Boolean)
                || originals.every((material) => !material || material.visible === false)) return;
            const overrides = originals.map((original) => {
                if (!original?.clone) return original;
                const clone = original.clone();
                clone[MATERIAL_SURFACE_ORIGINAL] = original;
                return clone;
            });
            const record = {
                mesh,
                original: mesh.material,
                originals,
                overrides,
                wasArray: Array.isArray(mesh.material),
                versions: originals.map((material) => material.version)
            };
            mesh.material = record.wasArray ? overrides : overrides[0];
            this.records.set(mesh, record);
            seen.add(mesh);
            this._applyRecord(record, true);
        });

        for (const [mesh, record] of [...this.records]) {
            if (!seen.has(mesh)) this._releaseRecord(mesh, record, true);
        }

        // Component-driven opacity changes the rendered alpha without going
        // through applyStoredAppearance, so entities that gate shadow casting
        // on their live material alpha (primitives) re-check here.
        this.object._syncShadowCasting?.();
    }

    _applyRecord(record, force) {
        const properties = this.context.getComponent()?.properties || {};
        const tint = safeColor(properties.tint, '#ffffff');
        const emissive = safeColor(properties.emissive, '#000000');
        this._tint.copy(tint.color);
        this._emissive.copy(emissive.color);
        const opacity = finiteNumber(properties.opacity, 1, 0, 1) * tint.alpha;
        const emissiveIntensity = finiteNumber(
            properties.emissiveIntensity, 1, 0, 100
        ) * emissive.alpha;
        const roughness = finiteNumber(properties.roughness, 0.5, 0, 1);
        const metalness = finiteNumber(properties.metalness, 0, 0, 1);

        record.overrides.forEach((override, index) => {
            const original = record.originals[index];
            if (!original) return;
            if (force || record.versions[index] !== original.version) {
                override.copy(original);
                override[MATERIAL_SURFACE_ORIGINAL] = original;
                record.versions[index] = original.version;
            }

            if (override.color && original.color) {
                override.color.copy(original.color).multiply(this._tint);
            }
            if (override.emissive && original.emissive) {
                const sourceIntensity = 'emissiveIntensity' in original
                    ? finiteNumber(original.emissiveIntensity, 1)
                    : 1;
                // Three.js renders emissive as color * intensity. Combine the
                // source and authored additions in that rendered space, then
                // normalize the override to intensity 1 so neither term
                // accidentally scales the other.
                override.emissive.copy(original.emissive).multiplyScalar(sourceIntensity);
                if (emissiveIntensity > 0) {
                    override.emissive.add(
                        this._emissiveContribution.copy(this._emissive).multiplyScalar(emissiveIntensity)
                    );
                }
            }
            if ('emissiveIntensity' in override && 'emissiveIntensity' in original) {
                override.emissiveIntensity = 1;
            }
            if ('roughness' in override && 'roughness' in original) {
                override.roughness = properties.overrideRoughness === true
                    ? roughness
                    : original.roughness;
            }
            if ('metalness' in override && 'metalness' in original) {
                override.metalness = properties.overrideMetalness === true
                    ? metalness
                    : original.metalness;
            }
            const nextOpacity = finiteNumber(original.opacity, 1, 0, 1) * opacity;
            const nextTransparent = original.transparent === true || nextOpacity < 1;
            const nextDepthWrite = opacity < 1 ? false : original.depthWrite;
            const nextSide = properties.doubleSided === true ? THREE.DoubleSide : original.side;
            const nextWireframe = 'wireframe' in override
                ? properties.wireframe === true || original.wireframe === true
                : undefined;
            const structuralChange = override.transparent !== nextTransparent
                || override.depthWrite !== nextDepthWrite
                || override.side !== nextSide
                || (nextWireframe !== undefined && override.wireframe !== nextWireframe);
            override.opacity = nextOpacity;
            override.transparent = nextTransparent;
            override.depthWrite = nextDepthWrite;
            override.side = nextSide;
            override.visible = original.visible;
            if (nextWireframe !== undefined) override.wireframe = nextWireframe;
            if (force || structuralChange) override.needsUpdate = true;
        });
    }

    _releaseRecord(mesh, record, restore) {
        this.records.delete(mesh);
        if (restore && sameAssignment(mesh, record)) mesh.material = record.original;
        for (const material of new Set(record.overrides)) {
            // Model disposal may have already unwrapped and disposed this
            // temporary material before the next component frame observes the
            // detached mesh. The symbol is also our exactly-once ownership tag.
            if (material?.[MATERIAL_SURFACE_ORIGINAL]) {
                delete material[MATERIAL_SURFACE_ORIGINAL];
                material.dispose?.();
            }
        }
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.needsUpdate = false;
        for (const [mesh, record] of [...this.records]) this._releaseRecord(mesh, record, true);
        this.records.clear();
        // Restored originals may carry a different alpha than the overrides
        // did; let opacity-gated shadow casting settle back to the base look.
        this.object._syncShadowCasting?.();
    }
}

export function createMaterialSurfaceComponentDefinition() {
    return {
        type: 'material-surface',
        version: 1,
        displayName: 'Material / Surface',
        description: 'Non-destructively restyles this object and attached model materials.',
        category: 'Appearance',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            tint: '#ffffff',
            emissive: '#000000',
            emissiveIntensity: 1,
            overrideRoughness: false,
            roughness: 0.5,
            overrideMetalness: false,
            metalness: 0,
            opacity: 1,
            wireframe: false,
            doubleSided: false
        },
        propertySchema: {
            tint: {
                type: 'color', label: 'Tint',
                description: 'Multiplies each material’s authored color; white preserves it.'
            },
            emissive: {
                type: 'color', label: 'Added emissive color',
                description: 'Adds light-emitting color without erasing authored emissive values.'
            },
            emissiveIntensity: { type: 'number', label: 'Emissive strength', min: 0, max: 100, step: 0.1 },
            overrideRoughness: { type: 'boolean', label: 'Override roughness' },
            roughness: {
                type: 'number', label: 'Roughness', min: 0, max: 1, step: 0.05,
                visibleWhen: { property: 'overrideRoughness', equals: true }
            },
            overrideMetalness: { type: 'boolean', label: 'Override metalness' },
            metalness: {
                type: 'number', label: 'Metalness', min: 0, max: 1, step: 0.05,
                visibleWhen: { property: 'overrideMetalness', equals: true }
            },
            opacity: {
                type: 'number', label: 'Opacity', min: 0, max: 1, step: 0.05,
                description: 'Multiplies each material’s authored opacity.'
            },
            wireframe: { type: 'boolean', label: 'Wireframe' },
            doubleSided: { type: 'boolean', label: 'Double-sided' }
        },
        createRuntime: (context) => new MaterialSurfaceComponentRuntime(context)
    };
}
