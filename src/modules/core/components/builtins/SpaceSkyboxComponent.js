import * as THREE from 'three';
import { DEFAULT_SCENE_BACKGROUND_COLOR } from '../../scene/index.js';

function errorMessage(error) {
    if (typeof error?.message === 'string' && error.message) return error.message;
    return typeof error === 'string' && error ? error : 'The selected image could not be loaded';
}

export class SpaceSkyboxComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol('space-skybox-runtime');
        this.loadGeneration = 0;
        this.destroyed = false;
        this.texture = null;
        this.referenceId = null;
        this.pendingReferenceIds = new Set();
        this.pendingObjectUrls = new Set();
    }

    start() {
        return this._applyConfiguredBackground();
    }

    update() {
        return this._applyConfiguredBackground();
    }

    _sceneApi() {
        return this.context.grid.modules.get('core.scene')?.api || null;
    }

    _applyFallback(color) {
        const scene = this._sceneApi();
        if (!scene?.applyBackground) throw new Error('Scene background is unavailable');
        if (!scene.applyBackground(this.ownerToken, { color })) {
            throw new Error('Scene background could not be applied');
        }
    }

    _configurationStillCurrent(generation, assetSnapshot, fallbackColor) {
        if (this.destroyed || generation !== this.loadGeneration) return false;
        const properties = this.context.getComponent()?.properties || {};
        return JSON.stringify(properties.asset || null) === assetSnapshot
            && properties.fallbackColor === fallbackColor;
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

    async _applyConfiguredBackground() {
        const generation = ++this.loadGeneration;
        const properties = this.context.getComponent()?.properties || {};
        const fallbackColor = properties.fallbackColor || DEFAULT_SCENE_BACKGROUND_COLOR;
        const asset = properties.asset || null;
        const assetSnapshot = JSON.stringify(asset);

        // Detach a previous borrowed texture before disposing it, and show the
        // authored fallback throughout async resolution or after any failure.
        this._applyFallback(fallbackColor);
        this._disposeCurrent();
        if (!asset) {
            this.context.setStatus('ready', 'Using the fallback background color');
            return true;
        }

        let referenceId = null;
        let objectUrl = null;
        let texture = null;
        try {
            const resolved = await this.context.resolveAsset(asset, 'asset');
            referenceId = resolved.referenceId;
            this.pendingReferenceIds.add(referenceId);
            if (!this._configurationStillCurrent(generation, assetSnapshot, fallbackColor)) {
                this._releaseReference(referenceId);
                return false;
            }

            objectUrl = URL.createObjectURL(resolved.blob);
            this.pendingObjectUrls.add(objectUrl);
            texture = await this._loadTexture(objectUrl);
            this._revokeObjectUrl(objectUrl);
            objectUrl = null;
            if (!this._configurationStillCurrent(generation, assetSnapshot, fallbackColor)) {
                texture?.dispose?.();
                this._releaseReference(referenceId);
                return false;
            }

            texture.mapping = THREE.EquirectangularReflectionMapping;
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.needsUpdate = true;
            const applied = this._sceneApi()?.applyBackground?.(
                this.ownerToken,
                { color: fallbackColor, texture }
            );
            if (!applied) throw new Error('Scene background could not be applied');

            this.pendingReferenceIds.delete(referenceId);
            this.texture = texture;
            this.referenceId = referenceId;
            this.context.setStatus('ready', '');
            return true;
        } catch (error) {
            if (objectUrl) this._revokeObjectUrl(objectUrl);
            texture?.dispose?.();
            if (referenceId) this._releaseReference(referenceId);
            if (!this._configurationStillCurrent(generation, assetSnapshot, fallbackColor)) {
                return false;
            }
            this.context.setStatus(
                'error',
                `Skybox image failed to load; the fallback color remains active. ${errorMessage(error)}`
            );
            return false;
        }
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.loadGeneration++;
        // Reset synchronously before any late texture callback can settle.
        this._sceneApi()?.resetBackground?.(this.ownerToken);
        this._disposeCurrent();
        for (const url of [...this.pendingObjectUrls]) this._revokeObjectUrl(url);
        for (const referenceId of [...this.pendingReferenceIds]) {
            this._releaseReference(referenceId);
        }
    }
}

export function createSpaceSkyboxComponentDefinition() {
    return {
        type: 'space-skybox',
        version: 1,
        displayName: 'Space Skybox',
        description: 'Uses an equirectangular image as this space’s background, with a color fallback.',
        category: 'Environment',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            asset: null,
            fallbackColor: DEFAULT_SCENE_BACKGROUND_COLOR
        },
        propertySchema: {
            asset: {
                type: 'asset',
                assetKind: 'image',
                label: 'Equirectangular image',
                description: 'Choose a panoramic image. HDR, EXR, and six-face cubemaps are not supported yet.'
            },
            fallbackColor: {
                type: 'color',
                label: 'Fallback color',
                description: 'Shown while the image loads or when it is unavailable.'
            }
        },
        createRuntime: (context) => new SpaceSkyboxComponentRuntime(context)
    };
}
