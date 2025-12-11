import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export class AssetManager {
    constructor(grid) {
        this.grid = grid;
        this.cache = new Map();

        // Loaders
        this.textureLoader = new THREE.TextureLoader();
        this.gltfLoader = new GLTFLoader();
        this.audioLoader = new THREE.AudioLoader();
        this.fileLoader = new THREE.FileLoader(); // Basic text/buffer
    }

    async load(url, type) {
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
            this.gltfLoader.load(url, resolve, undefined, reject);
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
}
