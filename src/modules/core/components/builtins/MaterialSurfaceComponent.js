import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';

export const MATERIAL_SURFACE_ORIGINAL = Symbol.for('grid.materialSurface.original');

export const MATERIAL_SURFACE_TEXTURE_SLOTS = [
    { property: 'albedoMap', materialKey: 'map', label: 'Albedo map', colorSpace: THREE.SRGBColorSpace },
    { property: 'normalMap', materialKey: 'normalMap', label: 'Normal map', colorSpace: null },
    { property: 'roughnessMap', materialKey: 'roughnessMap', label: 'Roughness map', colorSpace: null },
    { property: 'metalnessMap', materialKey: 'metalnessMap', label: 'Metalness map', colorSpace: null },
    { property: 'emissiveMap', materialKey: 'emissiveMap', label: 'Emissive map', colorSpace: THREE.SRGBColorSpace },
    { property: 'aoMap', materialKey: 'aoMap', label: 'Occlusion map', colorSpace: null, channel: 0 }
];

const TRANSPARENCY_MODES = new Set(['inherit', 'opaque', 'cutout', 'fade']);
const MAX_TEXTURE_TILING = 100;
const MAX_TEXTURE_OFFSET = 1;

function textureAssetKey(asset) {
    if (!asset || typeof asset !== 'object') return 'none';
    return JSON.stringify([
        String(asset.hash || '').toLowerCase(),
        String(asset.mimeType || '').trim().toLowerCase(),
        String(asset.name || '')
    ]);
}

function errorMessage(error) {
    if (typeof error?.message === 'string' && error.message) return error.message;
    return typeof error === 'string' && error
        ? error
        : 'The selected image could not be loaded';
}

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
        this.loadGeneration = 0;
        this.textures = new Map();
        this.pendingReferenceIds = new Set();
        this.pendingObjectUrls = new Set();
        this._tint = new THREE.Color();
        this._emissive = new THREE.Color();
        this._emissiveContribution = new THREE.Color();
    }

    start() {
        if (!this.object?.mesh?.traverse) throw new Error('This object has no visual materials');
        this._reconcileMaterials();
        this.context.setStatus('ready', '');
        return this._syncConfiguredTextures();
    }

    update() {
        this._reconcileMaterials(true);
        return this._syncConfiguredTextures();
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

    _loadTexture(url) {
        return new Promise((resolve, reject) => {
            new THREE.TextureLoader().load(url, resolve, undefined, reject);
        });
    }

    _releaseReference(referenceId) {
        if (!referenceId) return;
        this.pendingReferenceIds.delete(referenceId);
        this.context.releaseAsset(referenceId);
    }

    _revokeObjectUrl(url) {
        if (!url || !this.pendingObjectUrls.has(url)) return;
        this.pendingObjectUrls.delete(url);
        URL.revokeObjectURL(url);
    }

    _disposeSlot(property) {
        const entry = this.textures.get(property);
        if (!entry) return;
        this.textures.delete(property);
        entry.texture?.dispose?.();
        entry.noFlip?.dispose?.();
        this._releaseReference(entry.referenceId);
    }

    // TextureLoader decodes with flipY=true (three's geometry convention),
    // but glTF materials keep top-left-origin UVs and expect flipY=false —
    // GLTFLoader sets it on its own textures, and the model loader stamps
    // userData.gridTextureFlipY=false on every parsed glTF material so even
    // textureless imports carry the convention. Match whatever the authored
    // material declares so maps are never upside down; a lazily created
    // clone (shared image, separate flip) serves the no-flip case.
    _textureForSlot(slot, original) {
        const entry = this.textures.get(slot.property);
        if (!entry) return null;
        const reference = original[slot.materialKey] || original.map || null;
        const flipY = reference
            ? reference.flipY === true
            : original.userData?.gridTextureFlipY !== false;
        if (flipY) return entry.texture;
        if (!entry.noFlip) {
            entry.noFlip = entry.texture.clone();
            entry.noFlip.flipY = false;
            entry.noFlip.needsUpdate = true;
        }
        return entry.noFlip;
    }

    // Textures load once per slot on start/update and are cached here; the
    // per-frame reconcile only assigns already decoded textures.
    async _syncConfiguredTextures() {
        const generation = ++this.loadGeneration;
        const properties = this.context.getComponent()?.properties || {};
        const failures = [];
        await Promise.all(MATERIAL_SURFACE_TEXTURE_SLOTS.map(
            (slot) => this._syncSlotTexture(slot, properties[slot.property], generation, failures)
        ));
        if (this.destroyed || generation !== this.loadGeneration) return false;
        this._applyLoadedTextureSettings(this.context.getComponent()?.properties || properties);
        this._reconcileMaterials(false);
        if (failures.length) {
            this.context.setStatus(
                'error',
                `Texture maps failed to load; other surface settings remain active. ${failures.join(' ')}`
            );
            return false;
        }
        this.context.setStatus('ready', '');
        return true;
    }

    async _syncSlotTexture(slot, asset, generation, failures) {
        const authored = asset && typeof asset === 'object' ? asset : null;
        const key = textureAssetKey(authored);
        if (this.textures.get(slot.property)?.key === key) return;
        this._disposeSlot(slot.property);
        if (!authored) return;
        let referenceId = null;
        let objectUrl = null;
        let texture = null;
        try {
            const resolved = await this.context.resolveAsset(authored, slot.property);
            referenceId = resolved.referenceId;
            this.pendingReferenceIds.add(referenceId);
            if (this.destroyed || generation !== this.loadGeneration) {
                this._releaseReference(referenceId);
                return;
            }
            objectUrl = URL.createObjectURL(resolved.blob);
            this.pendingObjectUrls.add(objectUrl);
            texture = await this._loadTexture(objectUrl);
            this._revokeObjectUrl(objectUrl);
            objectUrl = null;
            if (this.destroyed || generation !== this.loadGeneration) {
                texture?.dispose?.();
                this._releaseReference(referenceId);
                return;
            }
            if (slot.colorSpace) texture.colorSpace = slot.colorSpace;
            // Occlusion samples the primary UV channel so meshes without a
            // second UV set still darken correctly.
            if (slot.channel !== undefined) texture.channel = slot.channel;
            texture.needsUpdate = true;
            this.pendingReferenceIds.delete(referenceId);
            this.textures.set(slot.property, { key, texture, referenceId });
        } catch (error) {
            if (objectUrl) this._revokeObjectUrl(objectUrl);
            texture?.dispose?.();
            if (referenceId) this._releaseReference(referenceId);
            if (this.destroyed || generation !== this.loadGeneration) return;
            failures.push(`${slot.label}: ${errorMessage(error)}.`);
        }
    }

    _applyLoadedTextureSettings(properties) {
        const tilingX = finiteNumber(properties.tilingX, 1, -MAX_TEXTURE_TILING, MAX_TEXTURE_TILING);
        const tilingY = finiteNumber(properties.tilingY, 1, -MAX_TEXTURE_TILING, MAX_TEXTURE_TILING);
        const offsetX = finiteNumber(properties.offsetX, 0, -MAX_TEXTURE_OFFSET, MAX_TEXTURE_OFFSET);
        const offsetY = finiteNumber(properties.offsetY, 0, -MAX_TEXTURE_OFFSET, MAX_TEXTURE_OFFSET);
        const wrap = tilingX !== 1 || tilingY !== 1 || offsetX !== 0 || offsetY !== 0
            ? THREE.RepeatWrapping
            : THREE.ClampToEdgeWrapping;
        for (const entry of this.textures.values()) {
            for (const texture of [entry.texture, entry.noFlip]) {
                if (!texture) continue;
                let samplerChanged = false;
                if (texture.wrapS !== wrap) {
                    texture.wrapS = wrap;
                    samplerChanged = true;
                }
                if (texture.wrapT !== wrap) {
                    texture.wrapT = wrap;
                    samplerChanged = true;
                }
                // Repeat and offset live in the texture transform uniform and
                // do not require re-uploading an otherwise retained image.
                texture.repeat.set(tilingX, tilingY);
                texture.offset.set(offsetX, offsetY);
                if (samplerChanged) texture.needsUpdate = true;
            }
        }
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
        const normalScale = finiteNumber(properties.normalScale, 1, 0, 5);
        const aoIntensity = finiteNumber(properties.aoIntensity, 1, 0, 5);
        const transparencyMode = TRANSPARENCY_MODES.has(properties.transparencyMode)
            ? properties.transparencyMode
            : 'inherit';
        const alphaCutoff = finiteNumber(properties.alphaCutoff, 0.5, 0, 1);

        record.overrides.forEach((override, index) => {
            const original = record.originals[index];
            if (!original) return;
            if (force || record.versions[index] !== original.version) {
                override.copy(original);
                override[MATERIAL_SURFACE_ORIGINAL] = original;
                record.versions[index] = original.version;
            }

            // Maps are assigned after the copy() resync above so edits to the
            // authored material never wipe the component's texture slots.
            // Materials lacking a slot (e.g. no roughnessMap on basic
            // materials) skip that slot entirely.
            let mapsChanged = false;
            for (const slot of MATERIAL_SURFACE_TEXTURE_SLOTS) {
                if (!(slot.materialKey in override)) continue;
                const loaded = this._textureForSlot(slot, original);
                const nextMap = loaded || original[slot.materialKey] || null;
                if (override[slot.materialKey] !== nextMap) {
                    override[slot.materialKey] = nextMap;
                    mapsChanged = true;
                }
            }
            if (override.normalScale?.isVector2 && original.normalScale?.isVector2) {
                if ('normalMap' in override && this.textures.has('normalMap')) {
                    override.normalScale.set(normalScale, normalScale);
                } else {
                    override.normalScale.copy(original.normalScale);
                }
            }
            if ('aoMapIntensity' in override && 'aoMapIntensity' in original) {
                override.aoMapIntensity = 'aoMap' in override && this.textures.has('aoMap')
                    ? aoIntensity
                    : original.aoMapIntensity;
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
                // Three multiplies emissiveMap texels by material.emissive, so
                // a component-assigned map would be invisible while both the
                // authored and added emissive colors are black. Lift the base
                // to white so the map shows as authored.
                if ('emissiveMap' in override && this.textures.has('emissiveMap')
                    && override.emissive.r === 0 && override.emissive.g === 0
                    && override.emissive.b === 0) {
                    override.emissive.setRGB(1, 1, 1);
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
            let nextTransparent;
            let nextDepthWrite;
            let nextAlphaTest;
            if (transparencyMode === 'opaque') {
                nextTransparent = false;
                nextDepthWrite = true;
                nextAlphaTest = 0;
            } else if (transparencyMode === 'cutout') {
                nextTransparent = false;
                nextDepthWrite = true;
                nextAlphaTest = alphaCutoff;
            } else if (transparencyMode === 'fade') {
                nextTransparent = true;
                nextDepthWrite = opacity < 1 ? false : original.depthWrite;
                nextAlphaTest = 0;
            } else {
                nextTransparent = original.transparent === true || nextOpacity < 1;
                nextDepthWrite = opacity < 1 ? false : original.depthWrite;
                nextAlphaTest = finiteNumber(original.alphaTest, 0, 0, 1);
            }
            const nextSide = properties.doubleSided === true ? THREE.DoubleSide : original.side;
            const nextWireframe = 'wireframe' in override
                ? properties.wireframe === true || original.wireframe === true
                : undefined;
            const structuralChange = override.transparent !== nextTransparent
                || override.depthWrite !== nextDepthWrite
                || override.side !== nextSide
                // Crossing zero toggles the alpha-test shader define; the
                // cutoff value itself is only a uniform.
                || (override.alphaTest > 0) !== (nextAlphaTest > 0)
                || (nextWireframe !== undefined && override.wireframe !== nextWireframe);
            override.opacity = nextOpacity;
            override.transparent = nextTransparent;
            override.depthWrite = nextDepthWrite;
            override.alphaTest = nextAlphaTest;
            override.side = nextSide;
            override.visible = original.visible;
            if (nextWireframe !== undefined) override.wireframe = nextWireframe;
            if (force || structuralChange || mapsChanged) override.needsUpdate = true;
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
        this.loadGeneration++;
        for (const [mesh, record] of [...this.records]) this._releaseRecord(mesh, record, true);
        this.records.clear();
        for (const property of [...this.textures.keys()]) this._disposeSlot(property);
        for (const url of [...this.pendingObjectUrls]) this._revokeObjectUrl(url);
        for (const referenceId of [...this.pendingReferenceIds]) {
            this._releaseReference(referenceId);
        }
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
            doubleSided: false,
            albedoMap: null,
            normalMap: null,
            normalScale: 1,
            roughnessMap: null,
            metalnessMap: null,
            emissiveMap: null,
            aoMap: null,
            aoIntensity: 1,
            tilingX: 1,
            tilingY: 1,
            offsetX: 0,
            offsetY: 0,
            transparencyMode: 'inherit',
            alphaCutoff: 0.5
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
            doubleSided: { type: 'boolean', label: 'Double-sided' },
            albedoMap: {
                type: 'asset', assetKind: 'image/', label: 'Albedo map',
                description: 'Replaces each material’s base color texture; the tint still multiplies it.'
            },
            normalMap: { type: 'asset', assetKind: 'image/', label: 'Normal map' },
            normalScale: {
                type: 'number', label: 'Normal strength', min: 0, max: 5, step: 0.05,
                description: 'Scales the selected normal map; 1 uses it as authored.'
            },
            roughnessMap: { type: 'asset', assetKind: 'image/', label: 'Roughness map' },
            metalnessMap: { type: 'asset', assetKind: 'image/', label: 'Metalness map' },
            emissiveMap: { type: 'asset', assetKind: 'image/', label: 'Emissive map' },
            aoMap: {
                type: 'asset', assetKind: 'image/', label: 'Occlusion map',
                description: 'Sampled from the primary UV channel, so meshes without a second UV set still darken correctly.'
            },
            aoIntensity: {
                type: 'number', label: 'Occlusion strength', min: 0, max: 5, step: 0.05
            },
            tilingX: {
                type: 'number', label: 'Texture tiling X',
                min: -MAX_TEXTURE_TILING, max: MAX_TEXTURE_TILING, step: 0.1,
                description: 'Repeats every selected map across U; values other than 1 wrap the maps.'
            },
            tilingY: {
                type: 'number', label: 'Texture tiling Y',
                min: -MAX_TEXTURE_TILING, max: MAX_TEXTURE_TILING, step: 0.1
            },
            offsetX: {
                type: 'number', label: 'Texture offset X',
                min: -MAX_TEXTURE_OFFSET, max: MAX_TEXTURE_OFFSET, step: 0.01
            },
            offsetY: {
                type: 'number', label: 'Texture offset Y',
                min: -MAX_TEXTURE_OFFSET, max: MAX_TEXTURE_OFFSET, step: 0.01
            },
            transparencyMode: {
                type: 'enum', label: 'Transparency',
                options: [
                    { value: 'inherit', label: 'Inherit' },
                    { value: 'opaque', label: 'Opaque' },
                    { value: 'cutout', label: 'Cutout' },
                    { value: 'fade', label: 'Fade' }
                ],
                description: 'Inherit follows each authored material. Opaque forces solid rendering, cutout discards pixels below the alpha cutoff, and fade blends by opacity.'
            },
            alphaCutoff: {
                type: 'number', label: 'Alpha cutoff', min: 0, max: 1, step: 0.01,
                visibleWhen: { property: 'transparencyMode', equals: 'cutout' }
            }
        },
        createRuntime: (context) => new MaterialSurfaceComponentRuntime(context)
    };
}
