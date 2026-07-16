import * as THREE from 'three';
import {
    DEFAULT_SCENE_GRID,
    MAX_SCENE_GRID_SIZE,
    MAX_SCENE_GRID_TILES,
    MIN_SCENE_GRID_SIZE,
    MIN_SCENE_GRID_TILES
} from '../../scene/index.js';

const DEFAULT_TEXTURE_REPEAT = 1;
const MAX_TEXTURE_REPEAT = 100;

export function normalizeTextureRepeat(value) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    if (!Number.isFinite(numeric)) return DEFAULT_TEXTURE_REPEAT;
    return THREE.MathUtils.clamp(
        Math.round(numeric),
        DEFAULT_TEXTURE_REPEAT,
        MAX_TEXTURE_REPEAT
    );
}

function errorMessage(error) {
    if (typeof error?.message === 'string' && error.message) return error.message;
    return typeof error === 'string' && error
        ? error
        : 'The selected floor image could not be loaded';
}

export class SpaceGridComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol('space-grid-runtime');
        this.loadGeneration = 0;
        this.destroyed = false;
        this.texture = null;
        this.referenceId = null;
        this.pendingReferenceIds = new Set();
        this.pendingObjectUrls = new Set();
    }

    start() {
        return this._applyConfiguredAppearance();
    }

    update(component, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* reload texture */ }
        const before = previous?.properties || {};
        const next = component?.properties || {};
        const sameTexture = !!this.texture && !!before.texture?.hash
            && before.texture.hash === next.texture?.hash;
        if (sameTexture) {
            this.loadGeneration++;
            this._apply(next, this.texture);
            this.context.setStatus('ready', '');
            return true;
        }
        return this._applyConfiguredAppearance();
    }

    _sceneApi() {
        return this.context.grid.modules.get('core.scene')?.api || null;
    }

    _configureTexture(texture, properties, { decoded = false } = {}) {
        if (!texture) return;
        let samplerChanged = false;
        if (texture.colorSpace !== THREE.SRGBColorSpace) {
            texture.colorSpace = THREE.SRGBColorSpace;
            samplerChanged = true;
        }
        if (texture.wrapS !== THREE.RepeatWrapping) {
            texture.wrapS = THREE.RepeatWrapping;
            samplerChanged = true;
        }
        if (texture.wrapT !== THREE.RepeatWrapping) {
            texture.wrapT = THREE.RepeatWrapping;
            samplerChanged = true;
        }
        const repeat = normalizeTextureRepeat(properties?.textureRepeat);
        if (texture.repeat.x !== repeat || texture.repeat.y !== repeat) {
            // Repeat is represented by the texture transform uniform. It does
            // not require re-uploading an otherwise retained image.
            texture.repeat.set(repeat, repeat);
        }
        // A newly decoded texture needs one upload after its color/sampler
        // setup. Retained presentation edits leave its version untouched.
        if (decoded || samplerChanged) texture.needsUpdate = true;
    }

    _apply(properties, texture = null) {
        const scene = this._sceneApi();
        if (!scene?.applyGridAppearance) throw new Error('Scene grid controls are unavailable');
        this._configureTexture(texture, properties);
        if (!scene.applyGridAppearance(this.ownerToken, { ...properties, texture })) {
            throw new Error('Scene grid appearance could not be applied');
        }
    }

    _configurationStillCurrent(generation, textureSnapshot) {
        if (this.destroyed || generation !== this.loadGeneration) return false;
        const properties = this.context.getComponent()?.properties || {};
        return JSON.stringify(properties.texture || null) === textureSnapshot;
    }

    _loadTexture(url) {
        return new Promise((resolve, reject) => {
            new THREE.TextureLoader().load(url, resolve, undefined, reject);
        });
    }

    _releaseReference(referenceId) {
        if (!referenceId) return;
        const owned = this.pendingReferenceIds.has(referenceId)
            || this.referenceId === referenceId;
        if (!owned) return;
        this.pendingReferenceIds.delete(referenceId);
        if (this.referenceId === referenceId) this.referenceId = null;
        this.context.releaseAsset(referenceId);
    }

    _revokeObjectUrl(url) {
        if (!url || !this.pendingObjectUrls.has(url)) return;
        this.pendingObjectUrls.delete(url);
        URL.revokeObjectURL(url);
    }

    _disposeCurrent() {
        const texture = this.texture;
        const referenceId = this.referenceId;
        this.texture = null;
        texture?.dispose?.();
        if (referenceId) this._releaseReference(referenceId);
    }

    async _applyConfiguredAppearance() {
        const generation = ++this.loadGeneration;
        const properties = this.context.getComponent()?.properties || {};
        const textureAsset = properties.texture || null;
        const textureSnapshot = JSON.stringify(textureAsset);

        // Detach the previous borrowed texture before disposing it. Grid
        // lines and the solid underlay remain usable while a new image loads
        // or after a load failure.
        this._apply(properties, null);
        this._disposeCurrent();
        if (!textureAsset) {
            this.context.setStatus('ready', '');
            return true;
        }

        let referenceId = null;
        let objectUrl = null;
        let texture = null;
        try {
            const resolved = await this.context.resolveAsset(textureAsset, 'texture');
            referenceId = resolved.referenceId;
            this.pendingReferenceIds.add(referenceId);
            if (!this._configurationStillCurrent(generation, textureSnapshot)) {
                this._releaseReference(referenceId);
                return false;
            }

            objectUrl = URL.createObjectURL(resolved.blob);
            this.pendingObjectUrls.add(objectUrl);
            texture = await this._loadTexture(objectUrl);
            this._revokeObjectUrl(objectUrl);
            objectUrl = null;
            if (!this._configurationStillCurrent(generation, textureSnapshot)) {
                texture?.dispose?.();
                this._releaseReference(referenceId);
                return false;
            }

            this._configureTexture(texture, properties, { decoded: true });
            this._apply(properties, texture);
            this.pendingReferenceIds.delete(referenceId);
            this.texture = texture;
            this.referenceId = referenceId;
            this.context.setStatus('ready', '');
            return true;
        } catch (error) {
            if (objectUrl) this._revokeObjectUrl(objectUrl);
            texture?.dispose?.();
            if (referenceId) this._releaseReference(referenceId);
            if (!this._configurationStillCurrent(generation, textureSnapshot)) {
                return false;
            }
            this.context.setStatus(
                'error',
                `Floor texture failed to load; grid and solid background settings remain active. ${errorMessage(error)}`
            );
            return false;
        }
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.loadGeneration++;
        // Reset first so the scene no longer borrows the texture that this
        // runtime is about to dispose. A stale token cannot reset a successor.
        this._sceneApi()?.resetGridAppearance?.(this.ownerToken);
        this._disposeCurrent();
        for (const url of [...this.pendingObjectUrls]) this._revokeObjectUrl(url);
        for (const referenceId of [...this.pendingReferenceIds]) {
            this._releaseReference(referenceId);
        }
    }
}

export function createSpaceGridComponentDefinition() {
    return {
        type: 'space-grid',
        version: 1,
        displayName: 'Grid & Floor',
        description: 'Controls this space’s grid lines, solid floor underlay, and optional floor image.',
        category: 'Environment',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            ...DEFAULT_SCENE_GRID,
            textureRepeat: DEFAULT_TEXTURE_REPEAT,
            texture: null
        },
        propertySchema: {
            size: {
                type: 'number',
                editor: 'range-number',
                label: 'Grid side length',
                min: MIN_SCENE_GRID_SIZE,
                max: MAX_SCENE_GRID_SIZE,
                step: 1,
                description: 'World-space length of one side; also the diameter in circle mode.'
            },
            tileCount: {
                type: 'integer',
                editor: 'range-number',
                label: 'Tiles per side',
                min: MIN_SCENE_GRID_TILES,
                max: MAX_SCENE_GRID_TILES,
                step: 1,
                description: 'Number of evenly spaced grid tiles across the full diameter or side.'
            },
            circular: {
                type: 'boolean',
                label: 'Circular floor',
                description: 'Clips grid lines and floor layers to a circle whose diameter is the side length.'
            },
            showGrid: {
                type: 'boolean',
                label: 'Show grid lines'
            },
            gridLineColor: {
                type: 'color',
                label: 'Grid line color',
                visibleWhen: { property: 'showGrid', equals: true }
            },
            centerLineColor: {
                type: 'color',
                label: 'Center line color',
                visibleWhen: { property: 'showGrid', equals: true }
            },
            texture: {
                type: 'asset',
                assetKind: 'image',
                label: 'Floor texture',
                description: 'Optional image tiled across the authored GRID floor.'
            },
            textureRepeat: {
                type: 'integer',
                label: 'Texture tiles per side',
                min: DEFAULT_TEXTURE_REPEAT,
                max: MAX_TEXTURE_REPEAT,
                step: 1,
                description: 'Repeats the selected image evenly across both floor axes.'
            },
            showBackground: {
                type: 'boolean',
                label: 'Show solid underlay',
                description: 'Shows beneath grid lines and through transparent parts of the floor texture.'
            },
            backgroundColor: {
                type: 'color',
                label: 'Underlay color',
                visibleWhen: { property: 'showBackground', equals: true }
            }
        },
        createRuntime: (context) => new SpaceGridComponentRuntime(context)
    };
}
