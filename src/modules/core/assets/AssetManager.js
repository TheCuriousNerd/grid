// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy, webOrigin } from '../users/Privacy.js';
import * as THREE from 'three';
import {
    cloneModelAsset,
    cloneModelAssetNode,
    createModelGLTFLoader,
    disposeModelAsset,
    disposeModelAssetInstance,
    isGaussianSplatModelAsset,
    isVRMModelAsset,
    parseModelAsset,
    prepareModelGLTF
} from './ModelAssetLoader.js';
import { describeModelGraph } from './ModelGraph.js';

export class AssetManager {
    constructor(grid) {
        this.grid = grid;
        this.cache = new Map();
        this.modelAssets = new Map(); // assetKey -> shared parsed template
        this.destroyed = false;

        // Loaders
        this.textureLoader = new THREE.TextureLoader();
        this.gltfLoader = createModelGLTFLoader();
        this.audioLoader = new THREE.AudioLoader();
        this.fileLoader = new THREE.FileLoader(); // Basic text/buffer
    }

    async load(url, type) {
        if (this.destroyed) throw new Error('AssetManager has been destroyed');
        const policy = privacy(this.grid);
        if (policy && webOrigin(url) && webOrigin(url) !== globalThis.location?.origin
            && !await policy.allowScreen(null, url)) throw new Error('External asset blocked by privacy settings.');
        if (this.cache.has(url)) {
            return this.cache.get(url);
        }

        console.log(`Loading asset [${type}]: ${url}`);
        let promise;

        switch (type) {
            case 'model':
            case 'gltf':
                promise = this._loadGLTF(url);
                break;
            case 'texture':
                promise = this._loadTexture(url);
                break;
            case 'image':
                promise = this._loadImage(url);
                break;
            case 'video':
                promise = this._loadVideo(url);
                break;
            case 'audio':
                promise = this._loadAudio(url);
                break;
            case 'text':
                promise = this._loadText(url);
                break;
            case 'json':
                promise = this._loadJSON(url);
                break;
            case 'buffer':
                promise = this._loadBuffer(url);
                break;
            default:
                promise = Promise.reject(new Error(`Unknown asset type: ${type}`));
        }

        try {
            const result = await promise;
            this.cache.set(url, result);
            return result;
        } catch (error) {
            console.error(`Failed to load asset: ${url}`, error);
            throw error;
        }
    }

    _loadGLTF(url) {
        return new Promise((resolve, reject) => {
            this.gltfLoader.load(url, (gltf) => {
                try {
                    prepareModelGLTF(gltf);
                    resolve(gltf);
                } catch (error) {
                    reject(error);
                }
            }, undefined, reject);
        });
    }

    _loadTexture(url) {
        return new Promise((resolve, reject) => {
            this.textureLoader.load(url, resolve, undefined, reject);
        });
    }

    _loadAudio(url) {
        return new Promise((resolve, reject) => {
            this.audioLoader.load(url, resolve, undefined, reject);
        });
    }

    _loadImage(url) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => resolve(img);
            img.onerror = (e) => reject(e);
            img.src = url;
        });
    }

    _loadVideo(url) {
        return new Promise((resolve, reject) => {
            const video = document.createElement('video');
            video.crossOrigin = 'anonymous';
            video.preload = 'auto'; // or 'metadata'
            video.loop = true;
            video.muted = true; // Auto-play policies often require mute
            video.src = url;

            // We resolve once metadata is loaded so we know aspect ratio etc.
            video.onloadedmetadata = () => resolve(video);
            video.onerror = (e) => reject(e);
        });
    }

    _loadText(url) {
        return new Promise((resolve, reject) => {
            this.fileLoader.load(url, resolve, undefined, reject);
        });
    }

    _loadJSON(url) {
        return fetch(url).then(res => res.json());
    }

    _loadBuffer(url) {
        return fetch(url).then(res => res.arrayBuffer());
    }

    get(url) {
        return this.cache.get(url);
    }

    /**
     * Acquire a cloned model backed by a shared parsed template. The returned
     * lease owns the scene attachment, while the manager owns its shared GPU
     * resources until the final lease is released.
     */
    async acquireModelAsset(assetKey, blob, meta = {}) {
        // A VRM controller owns exact humanoid, expression, constraint, and
        // spring-bone nodes. SkeletonUtils can clone its visible scene but
        // cannot remap that controller onto the cloned bones, so full VRMs use
        // independent parses while ordinary/static model formats keep the
        // shared-template cache below.
        if (await isGaussianSplatModelAsset(blob, meta)
            || await isVRMModelAsset(blob, meta)) {
            return this._leaseStandaloneModelAsset(assetKey, blob, meta);
        }
        return this._leaseModelAsset(assetKey, blob, meta, (source) => cloneModelAsset(source));
    }

    async _leaseStandaloneModelAsset(assetKey, blob, meta) {
        if (this.destroyed) throw new Error('AssetManager has been destroyed');
        const key = String(assetKey || '').trim();
        if (!key) throw new TypeError('A stable model asset key is required');

        const model = await parseModelAsset(blob, meta, this.grid);
        if (this.destroyed) {
            disposeModelAsset(model);
            throw new Error(`Model asset '${key}' was released while loading`);
        }

        let released = false;
        const lease = {
            key,
            model,
            release: () => {
                if (released) return;
                released = true;
                disposeModelAsset(lease.model);
                lease.model = null;
            }
        };
        return lease;
    }

    /**
     * Acquire one addressed node of a model instead of the whole thing. Every
     * node taken from the same file shares one parsed template, so a model
     * unpacked into many objects is parsed once and keeps one copy of its
     * geometry and textures.
     */
    async acquireModelAssetNode(assetKey, blob, meta = {}, options = {}) {
        const { nodePath, includeDescendants = true } = options;
        if (typeof nodePath !== 'string') {
            throw new TypeError('A model node path is required');
        }
        if (await isGaussianSplatModelAsset(blob, meta)) {
            throw new Error(
                'Gaussian splats are one continuous radiance field and cannot be separated into mesh nodes'
            );
        }
        return this._leaseModelAsset(assetKey, blob, meta, (source) =>
            cloneModelAssetNode(source, nodePath, { includeDescendants }));
    }

    /**
     * Describe a model's structure without holding a lease on it. The
     * descriptor is plain JSON derived from the shared template, so it stays
     * valid after the template is disposed.
     */
    async describeModelAsset(assetKey, blob, meta = {}) {
        if (this.destroyed) throw new Error('AssetManager has been destroyed');
        const key = String(assetKey || '').trim();
        if (!key) throw new TypeError('A stable model asset key is required');
        if (await isGaussianSplatModelAsset(blob, meta)) {
            throw new Error(
                'Gaussian splats are one continuous radiance field and do not contain an unpackable mesh hierarchy'
            );
        }

        const entry = this._ensureModelEntry(key, blob, meta);
        entry.refs++;
        try {
            const source = await entry.promise;
            if (this.destroyed || entry.retired || entry.disposed) {
                throw new Error(`Model asset '${key}' was released while loading`);
            }
            if (!entry.graph) entry.graph = describeModelGraph(source);
            return entry.graph;
        } finally {
            this._releaseModelEntry(key, entry);
        }
    }

    _ensureModelEntry(key, blob, meta) {
        let entry = this.modelAssets.get(key);
        if (entry) return entry;

        entry = {
            key,
            refs: 0,
            source: null,
            graph: null,
            disposed: false,
            retired: false,
            promise: null
        };
        entry.promise = parseModelAsset(blob, meta, this.grid).then((source) => {
            entry.source = source;
            if ((entry.retired || this.destroyed) && entry.refs === 0) {
                this._disposeModelEntrySource(entry);
            }
            return source;
        }).catch((error) => {
            if (this.modelAssets.get(key) === entry) this.modelAssets.delete(key);
            throw error;
        });
        this.modelAssets.set(key, entry);
        return entry;
    }

    async _leaseModelAsset(assetKey, blob, meta, createInstance) {
        if (this.destroyed) throw new Error('AssetManager has been destroyed');
        const key = String(assetKey || '').trim();
        if (!key) throw new TypeError('A stable model asset key is required');

        const entry = this._ensureModelEntry(key, blob, meta);
        entry.refs++;
        let model;
        try {
            const source = await entry.promise;
            if (this.destroyed || entry.retired || entry.disposed) {
                throw new Error(`Model asset '${key}' was released while loading`);
            }
            model = createInstance(source);
        } catch (error) {
            this._releaseModelEntry(key, entry);
            throw error;
        }

        let released = false;
        const lease = {
            key,
            model,
            release: () => {
                if (released) return;
                released = true;
                disposeModelAssetInstance(lease.model);
                lease.model = null;
                model = null;
                this._releaseModelEntry(key, entry);
            }
        };
        return lease;
    }

    _releaseModelEntry(key, entry) {
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs > 0) return;
        entry.retired = true;
        if (this.modelAssets.get(key) === entry) this.modelAssets.delete(key);
        this._disposeModelEntrySource(entry);
    }

    _disposeModelEntrySource(entry) {
        if (!entry?.source || entry.disposed) return;
        entry.disposed = true;
        disposeModelAsset(entry.source);
        entry.source = null;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;

        for (const entry of this.modelAssets.values()) {
            entry.retired = true;
            // Existing leases may still render during dependency teardown.
            // Their shared geometry/textures remain valid until the last lease
            // releases; pending acquires decrement their reservation on error.
            if (entry.refs === 0) this._disposeModelEntrySource(entry);
            // A parser may still be resolving. Its fulfillment handler sees
            // `retired` and disposes the late result; absorb rejection here so
            // teardown never creates an unhandled promise.
            void entry.promise?.catch?.(() => {});
        }
        this.modelAssets.clear();

        for (const asset of new Set(this.cache.values())) {
            if (asset?.scene?.isObject3D) disposeModelAsset(asset.scene);
            else if (asset?.isObject3D) disposeModelAsset(asset);
            else if (asset?.isTexture) asset.dispose?.();
            else if (asset?.tagName === 'VIDEO' || asset?.tagName === 'AUDIO') {
                try { asset.pause?.(); } catch (error) { /* already detached */ }
                asset.removeAttribute?.('src');
                asset.load?.();
            }
        }
        this.cache.clear();
    }
}
