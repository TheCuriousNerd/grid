import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';

import {
    classifyMediaScreenAsset,
    createMediaScreenComponentDefinition,
    fitMediaScreenTextureSize,
    MEDIA_SCREEN_MAX_TEXTURE_DIMENSION,
    MediaScreenComponentRuntime,
    normalizeMediaScreenWebUrl
} from '../src/modules/core/components/builtins/MediaScreenComponent.js';

class FakeElement {
    constructor(tagName) {
        this.tagName = tagName.toUpperCase();
        this.style = {};
        this.children = [];
        this.parentNode = null;
        this.listeners = new Map();
        this.attributes = new Map();
        this.textContent = '';
    }

    get firstElementChild() { return this.children[0] || null; }
    append(...children) { children.forEach((child) => this.appendChild(child)); }
    appendChild(child) {
        child.remove?.();
        child.parentNode = this;
        this.children.push(child);
        return child;
    }
    remove() {
        if (!this.parentNode) return;
        const index = this.parentNode.children.indexOf(this);
        if (index >= 0) this.parentNode.children.splice(index, 1);
        this.parentNode = null;
    }
    addEventListener(type, listener) { this.listeners.set(type, listener); }
    dispatch(type) {
        this.listeners.get(type)?.({ preventDefault() {}, stopPropagation() {} });
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    removeAttribute(name) { this.attributes.delete(name); }
}

test('media screen classifies supported asset manifests', () => {
    assert.equal(classifyMediaScreenAsset({ mimeType: 'image/png', name: 'asset.bin' }), 'image');
    assert.equal(classifyMediaScreenAsset({ mimeType: 'image/gif', name: 'animation.gif' }), 'image');
    assert.equal(classifyMediaScreenAsset({ mimeType: '', name: 'clip.MP4' }), 'video');
    assert.equal(classifyMediaScreenAsset({ mimeType: 'application/pdf', name: 'asset' }), 'pdf');
    assert.equal(classifyMediaScreenAsset({ mimeType: 'text/plain', name: 'notes.txt' }), null);
});

test('media screen caps still-image textures while preserving aspect ratio', () => {
    assert.equal(MEDIA_SCREEN_MAX_TEXTURE_DIMENSION, 2048);
    assert.deepEqual(fitMediaScreenTextureSize(8192, 4096), { width: 2048, height: 1024 });
    assert.deepEqual(fitMediaScreenTextureSize(1200, 2400), { width: 1024, height: 2048 });
    assert.deepEqual(fitMediaScreenTextureSize(800, 600), { width: 800, height: 600 });
});

test('media screen downsamples oversized still images before texture installation', async () => {
    const previousDocument = globalThis.document;
    const previousLoadAsync = THREE.TextureLoader.prototype.loadAsync;
    let drawArgs = null;
    let sourceDisposed = 0;
    const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({
            drawImage(...args) { drawArgs = args; }
        })
    };
    globalThis.document = { createElement: (tagName) => tagName === 'canvas' ? canvas : null };
    const sourceTexture = new THREE.Texture();
    sourceTexture.image = { naturalWidth: 4096, naturalHeight: 2048 };
    sourceTexture.dispose = () => { sourceDisposed++; };
    THREE.TextureLoader.prototype.loadAsync = async () => sourceTexture;
    const component = {
        id: 'large-image-screen',
        properties: { ...createMediaScreenComponentDefinition().defaultProperties }
    };
    const object = { id: 'large-image-host', mesh: new THREE.Group() };
    const runtime = new MediaScreenComponentRuntime({
        object,
        getComponent: () => component,
        setStatus() {},
        grid: { modules: { get: () => null } },
        releaseAsset() {}
    });
    runtime.root = new THREE.Group();
    object.mesh.add(runtime.root);
    runtime.generation = 1;
    try {
        await runtime._loadImage('blob:large-image', 1);
        assert.equal(canvas.width, 2048);
        assert.equal(canvas.height, 1024);
        assert.deepEqual(drawArgs?.slice(1), [0, 0, 2048, 1024]);
        assert.equal(sourceDisposed, 1);
        assert.ok(runtime.texture instanceof THREE.CanvasTexture);
        assert.equal(runtime.texture.generateMipmaps, false);
        assert.equal(runtime.texture.minFilter, THREE.LinearFilter);
    } finally {
        await runtime.destroy();
        THREE.TextureLoader.prototype.loadAsync = previousLoadAsync;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('media screen keeps animated image decoders mounted and uploads later GIF frames', async () => {
    const previousDocument = globalThis.document;
    const previousLoadAsync = THREE.TextureLoader.prototype.loadAsync;
    const body = new FakeElement('body');
    const image = new FakeElement('img');
    image.naturalWidth = 320;
    image.naturalHeight = 180;
    globalThis.document = {
        body,
        createElement: (tagName) => new FakeElement(tagName)
    };
    const sourceTexture = new THREE.Texture(image);
    THREE.TextureLoader.prototype.loadAsync = async () => sourceTexture;
    const component = {
        id: 'animated-gif-screen',
        properties: { ...createMediaScreenComponentDefinition().defaultProperties }
    };
    const object = { id: 'animated-gif-host', mesh: new THREE.Group() };
    const runtime = new MediaScreenComponentRuntime({
        object,
        getComponent: () => component,
        setStatus() {},
        grid: { modules: { get: () => null } },
        releaseAsset() {}
    });
    runtime.root = new THREE.Group();
    object.mesh.add(runtime.root);
    runtime.generation = 1;
    try {
        await runtime._loadImage('blob:animated-gif', 1, { animated: true });
        assert.equal(runtime.animatedImage, true);
        assert.equal(runtime.needsUpdate, true);
        assert.equal(image.parentNode, body,
            'the browser decoder source stays mounted while the screen is active');
        assert.equal(image.attributes.get('data-grid-animated-media-screen'), component.id);

        const version = runtime.texture.version;
        runtime.updateFrame(1 / 30);
        assert.ok(runtime.texture.version > version,
            'the current decoded GIF frame is marked for a fresh GPU upload');

        await runtime.destroy();
        assert.equal(image.parentNode, null);
    } finally {
        await runtime.destroy();
        THREE.TextureLoader.prototype.loadAsync = previousLoadAsync;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('media screen asset picker excludes unsupported file kinds', () => {
    const editor = new ComponentEditor({ modules: { get: () => null } }, {
        target: { kind: 'object', id: 'screen-object' }
    });
    assert.equal(editor._assetMatchesKind({ name: 'photo.png', mimeType: 'image/png' }, 'media-screen'), true);
    assert.equal(editor._assetMatchesKind({ name: 'movie.mp4', mimeType: 'video/mp4' }, 'media-screen'), true);
    assert.equal(editor._assetMatchesKind({ name: 'manual.pdf', mimeType: 'application/pdf' }, 'media-screen'), true);
    assert.equal(editor._assetMatchesKind({ name: 'song.mp3', mimeType: 'audio/mpeg' }, 'media-screen'), false);
    assert.equal(editor._assetMatchesKind({ name: 'mesh.glb', mimeType: 'model/gltf-binary' }, 'media-screen'), false);
});

test('media screen exposes playback and reload actions for generic triggers', () => {
    const definition = createMediaScreenComponentDefinition();
    assert.equal(definition.type, 'media-screen');
    assert.equal(definition.allowMultiple, true);
    assert.equal(definition.defaultProperties.replaceBaseVisual, false);
    assert.equal(definition.propertySchema.replaceBaseVisual.label, 'Replace base visual');
    assert.deepEqual(
        Object.keys(definition.actions),
        ['play', 'pause', 'stop', 'toggle', 'seek', 'reload']
    );
    assert.equal(definition.propertySchema.asset.assetKind, 'media-screen');
    assert.deepEqual(definition.runtimeControls.map(({ visibleWhen, ...control }) => control), [{
        type: 'time-progress',
        stateKey: 'playback',
        action: 'seek',
        label: 'Playback'
    }]);
    const visibleWhen = definition.runtimeControls[0].visibleWhen;
    assert.equal(visibleWhen({
        sourceMode: 'asset',
        asset: { name: 'movie.webm', mimeType: 'video/webm' }
    }), true);
    assert.equal(visibleWhen({
        sourceMode: 'asset',
        asset: { name: 'photo.png', mimeType: 'image/png' }
    }), false);
    assert.equal(visibleWhen({ sourceMode: 'url', url: 'https://example.com' }), false);
});

test('media screen exposes elapsed and duration seconds and clamps seek actions', () => {
    const runtime = new MediaScreenComponentRuntime({});
    runtime.video = {
        currentTime: 31.25,
        duration: 125.5,
        paused: false,
        ended: false
    };

    assert.deepEqual(runtime.getEditorState(), { playback: {
        available: true,
        currentTime: 31.25,
        duration: 125.5,
        paused: false,
        ended: false
    } });
    assert.equal(runtime.seek({ seconds: 200 }), true);
    assert.equal(runtime.video.currentTime, 125.5);
    assert.equal(runtime.seek({ time: -12 }), true);
    assert.equal(runtime.video.currentTime, 0);
    assert.equal(runtime.seek({ value: 'not-a-time' }), false);
});

test('media screen web URLs reject blank and relative app-recursive sources', () => {
    const previousDocument = globalThis.document;
    globalThis.document = { baseURI: 'http://localhost:5173/index.html' };
    try {
        assert.equal(normalizeMediaScreenWebUrl(''), null);
        assert.equal(normalizeMediaScreenWebUrl('  '), null);
        assert.equal(normalizeMediaScreenWebUrl('/index.html'), null);
        assert.equal(normalizeMediaScreenWebUrl('javascript:alert(1)'), null);
        assert.equal(normalizeMediaScreenWebUrl('https://example.com/path'), 'https://example.com/path');
    } finally {
        globalThis.document = previousDocument;
    }
});

test('web screens require local activation before making a request', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        baseURI: 'http://localhost:5173/index.html',
        createElement: (tagName) => new FakeElement(tagName)
    };
    const statuses = [];
    const surfaceCalls = [];
    const definition = createMediaScreenComponentDefinition();
    const component = {
        id: 'web-screen',
        properties: {
            ...definition.defaultProperties,
            sourceMode: 'url',
            url: 'https://example.com/dashboard'
        }
    };
    const context = {
        object: { id: 'web-object', mesh: new THREE.Group() },
        getComponent: () => component,
        setStatus: (state, message) => statuses.push({ state, message }),
        grid: { modules: { get(id) {
            if (id !== 'core.ui') return null;
            return { api: { createWorldSurface(options) {
                surfaceCalls.push(options);
                return {
                    element: options.element,
                    setInteractive() {},
                    setDoubleSided() {},
                    destroy() { options.element.remove(); }
                };
            } } };
        } } },
        releaseAsset() {}
    };
    const runtime = new MediaScreenComponentRuntime(context);
    try {
        await runtime.start();
        assert.equal(surfaceCalls.length, 1);
        assert.equal(runtime.iframe, null, 'serialized URL does not create a requesting iframe');
        assert.match(statuses.at(-1).message, /Load website/);
        const button = runtime.webConsent.children[2];
        button.dispatch('click');
        assert.ok(runtime.iframe);
        assert.equal(runtime.iframe.src, 'https://example.com/dashboard');
        assert.equal(runtime.iframe.referrerPolicy, 'no-referrer');
        assert.equal(runtime.iframe.attributes.get('sandbox'), '', 'scripts default to disabled');
        assert.equal(runtime.iframe.attributes.get('credentialless'), '');
        await runtime.destroy();
    } finally {
        globalThis.document = previousDocument;
    }
});

test('blank web source creates no managed surface', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        baseURI: 'http://localhost:5173/index.html',
        createElement: (tagName) => new FakeElement(tagName)
    };
    const definition = createMediaScreenComponentDefinition();
    const component = {
        id: 'blank-web-screen',
        properties: { ...definition.defaultProperties, sourceMode: 'url', url: '  ' }
    };
    const statuses = [];
    const runtime = new MediaScreenComponentRuntime({
        object: { id: 'blank-web-object', mesh: new THREE.Group() },
        getComponent: () => component,
        setStatus: (state, message) => statuses.push({ state, message }),
        grid: { modules: { get: () => ({ api: {
            createWorldSurface() { throw new Error('must not create a surface'); }
        } }) } },
        releaseAsset() {}
    });
    try {
        await runtime.start();
        assert.equal(runtime.webSurface, null);
        assert.match(statuses.at(-1).message, /Enter an http:\/\/ or https:\/\//);
        await runtime.destroy();
    } finally {
        globalThis.document = previousDocument;
    }
});

test('media screen builds and disposes an empty authored surface without leaking geometry', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {};
    const statuses = [];
    const mesh = new THREE.Group();
    const component = {
        id: 'screen-1',
        type: 'media-screen',
        enabled: true,
        version: 1,
        properties: {
            ...createMediaScreenComponentDefinition().defaultProperties,
            backgroundColor: '#11223380',
            opacity: 0.5
        }
    };
    const context = {
        object: { id: 'object-1', mesh },
        getComponent: () => component,
        setStatus: (state, message) => statuses.push({ state, message }),
        grid: { modules: { get: () => null } },
        releaseAsset() {}
    };
    const runtime = new MediaScreenComponentRuntime(context);
    try {
        await runtime.start();
        assert.equal(mesh.children.length, 1);
        assert.equal(runtime.backing.userData.entityId, 'object-1');
        assert.equal(runtime.backing.material.color.getHexString(), '112233');
        assert.ok(Math.abs(runtime.backing.material.opacity - (0.5 * 128 / 255)) < 1e-9);
        assert.equal(runtime.backing.material.transparent, true);
        assert.equal(runtime.backing.material.depthTest, true);
        assert.equal(runtime.backing.material.depthWrite, false);
        runtime._installTexture(new THREE.Texture(), 2, 1);
        assert.equal(runtime.contentMaterial.depthTest, true);
        assert.match(statuses.at(-1).message, /Choose an image, video, or PDF/);
        const geometry = runtime.backing.geometry;
        await runtime.destroy();
        assert.equal(mesh.children.length, 0);
        assert.equal(geometry.attributes.position.array.length > 0, true);
    } finally {
        globalThis.document = previousDocument;
    }
});

test('overlapping media screens keep a replaced base hidden until the final owner releases it', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {};
    const baseMaterial = new THREE.MeshBasicMaterial();
    const base = new THREE.Mesh(new THREE.BoxGeometry(), baseMaterial);
    const foreignMaterial = new THREE.MeshBasicMaterial();
    const foreignVisual = new THREE.Mesh(new THREE.PlaneGeometry(), foreignMaterial);
    foreignVisual.userData.componentId = 'foreign-component';
    base.add(foreignVisual);
    const defaults = createMediaScreenComponentDefinition().defaultProperties;
    const firstComponent = {
        id: 'screen-first',
        properties: { ...defaults, replaceBaseVisual: true }
    };
    const secondComponent = {
        id: 'screen-second',
        properties: { ...defaults, replaceBaseVisual: true }
    };
    const contextFor = (component) => ({
        object: { id: 'shared-screen-host', mesh: base },
        getComponent: () => component,
        setStatus() {},
        grid: { modules: { get: () => null } },
        releaseAsset() {}
    });
    const first = new MediaScreenComponentRuntime(contextFor(firstComponent));
    const second = new MediaScreenComponentRuntime(contextFor(secondComponent));
    try {
        await first.start();
        await second.start();
        assert.equal(baseMaterial.visible, false);
        assert.equal(foreignMaterial.visible, true, 'foreign component visuals are not replaced');

        await first.destroy();
        assert.equal(baseMaterial.visible, false, 'the remaining screen retains its replacement claim');
        await second.destroy();
        assert.equal(baseMaterial.visible, true, 'the final release restores the original visibility');
    } finally {
        await first.destroy();
        await second.destroy();
        base.geometry.dispose();
        baseMaterial.dispose();
        foreignVisual.geometry.dispose();
        foreignMaterial.dispose();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('web media screens hide when world geometry is closer to the camera', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        baseURI: 'http://localhost:5173/index.html',
        createElement: (tagName) => new FakeElement(tagName)
    };
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    const hostMaterial = new THREE.MeshBasicMaterial();
    const hostMesh = new THREE.Mesh(new THREE.BoxGeometry(), hostMaterial);
    scene.add(hostMesh);
    const occluderMaterial = new THREE.MeshBasicMaterial();
    const occluder = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.5), occluderMaterial);
    occluder.position.z = 2;
    scene.add(occluder);
    const spriteMaterial = new THREE.SpriteMaterial();
    const sprite = new THREE.Sprite(spriteMaterial);
    sprite.position.x = 10;
    scene.add(sprite);
    scene.updateMatrixWorld(true);
    const entities = [{ mesh: hostMesh }, { mesh: occluder }, { mesh: sprite }];
    const definition = createMediaScreenComponentDefinition();
    const component = {
        id: 'occluded-web-screen',
        properties: {
            ...definition.defaultProperties,
            sourceMode: 'url',
            url: 'https://example.com/dashboard'
        }
    };
    const context = {
        object: { id: 'occluded-web-host', mesh: hostMesh },
        getComponent: () => component,
        setStatus() {},
        releaseAsset() {},
        grid: { modules: { get(id) {
            if (id === 'core.scene') return { scene, camera };
            if (id === 'core.entities') return { api: { getAll: () => entities } };
            if (id === 'core.ui') return { api: { createWorldSurface(options) {
                return {
                    element: options.element,
                    setInteractive() {},
                    setDoubleSided() {},
                    destroy() { options.element.remove(); }
                };
            } } };
            return null;
        } } }
    };
    const runtime = new MediaScreenComponentRuntime(context);
    try {
        await runtime.start();
        assert.equal(runtime.needsUpdate, true);
        assert.equal(runtime.raycaster.camera, camera,
            'sprite raycasts receive the active camera instead of reading null.matrixWorld');
        assert.equal(runtime.webFrame.style.visibility, 'hidden');

        entities.splice(1, 1);
        occluder.removeFromParent();
        runtime.updateFrame(0.1);
        assert.equal(runtime.webFrame.style.visibility, '');
        await runtime.destroy();
        assert.equal(runtime.needsUpdate, false);
    } finally {
        await runtime.destroy();
        hostMesh.geometry.dispose();
        hostMaterial.dispose();
        occluder.geometry.dispose();
        occluderMaterial.dispose();
        spriteMaterial.dispose();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});
