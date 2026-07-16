import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';

import {
    classifyMediaScreenAsset,
    createMediaScreenComponentDefinition,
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
    assert.equal(classifyMediaScreenAsset({ mimeType: '', name: 'clip.MP4' }), 'video');
    assert.equal(classifyMediaScreenAsset({ mimeType: 'application/pdf', name: 'asset' }), 'pdf');
    assert.equal(classifyMediaScreenAsset({ mimeType: 'text/plain', name: 'notes.txt' }), null);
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
        assert.equal(runtime.backing.material.depthWrite, false);
        assert.match(statuses.at(-1).message, /Choose an image, video, or PDF/);
        const geometry = runtime.backing.geometry;
        await runtime.destroy();
        assert.equal(mesh.children.length, 0);
        assert.equal(geometry.attributes.position.array.length > 0, true);
    } finally {
        globalThis.document = previousDocument;
    }
});
