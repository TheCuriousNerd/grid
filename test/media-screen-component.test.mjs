// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';

import {
    classifyMediaScreenAsset,
    createMediaScreenComponentDefinition,
    fitMediaScreenTextureSize,
    MEDIA_SCREEN_MAX_TEXTURE_DIMENSION,
    mediaScreenWebCompositingMode,
    MediaScreenComponentRuntime,
    normalizeMediaScreenWebUrl
} from '../src/modules/core/components/builtins/MediaScreenComponent.js';
import {
    createSharedPlaybackState
} from '../src/modules/core/components/SharedPlaybackReplication.js';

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

test('media screen schedules GIF frame updates before asynchronous asset loading', () => {
    const runtime = new MediaScreenComponentRuntime({});
    const task = runtime.schedule.find(({ id }) => id === 'media-screen-animation');
    assert.ok(task, 'the stable animation task exists before asset loading');
    assert.equal(task.phase, 'render-adjacent');
    assert.equal(task.method, 'updateFrame');
    assert.equal(task.continuous, true);
    assert.equal(task.updateRateHz, 60);
    assert.equal(task.sleeping, true, 'non-animated screens do not consume frame work');
    assert.equal(runtime.needsUpdate, false,
        'the stable task does not depend on the GIF decoder becoming ready first');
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
    const previousImageDecoder = globalThis.ImageDecoder;
    const previousLoadAsync = THREE.TextureLoader.prototype.loadAsync;
    const body = new FakeElement('body');
    const image = new FakeElement('img');
    image.naturalWidth = 320;
    image.naturalHeight = 180;
    const canvas = new FakeElement('canvas');
    let drawCount = 0;
    const canvasContext = {
        canvas,
        drawImage() { drawCount++; }
    };
    canvas.getContext = () => canvasContext;
    globalThis.document = {
        body,
        createElement: (tagName) => tagName === 'canvas' ? canvas : new FakeElement(tagName)
    };
    delete globalThis.ImageDecoder;
    const sourceTexture = new THREE.Texture(image);
    let sourceDisposed = 0;
    sourceTexture.dispose = () => { sourceDisposed++; };
    THREE.TextureLoader.prototype.loadAsync = async () => sourceTexture;
    const component = {
        id: 'animated-gif-screen',
        properties: { ...createMediaScreenComponentDefinition().defaultProperties }
    };
    const object = { id: 'animated-gif-host', mesh: new THREE.Group() };
    const scheduling = [];
    const runtime = new MediaScreenComponentRuntime({
        object,
        getComponent: () => component,
        setStatus() {},
        wake(reason) { scheduling.push(['wake', reason]); },
        sleep(reason) { scheduling.push(['sleep', reason]); },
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
        assert.equal(runtime.animationSchedule.sleeping, false);
        assert.deepEqual(scheduling, [['wake', 'animated-image-ready']]);
        assert.ok(runtime.texture instanceof THREE.CanvasTexture,
            'animated frames use stable canvas dimensions for WebGL uploads');
        assert.equal(runtime.texture.image, canvas);
        assert.equal(sourceDisposed, 1);
        assert.equal(drawCount, 1, 'the first decoded frame is copied into the canvas');
        assert.equal(image.parentNode, body,
            'the browser decoder source stays mounted while the screen is active');
        assert.equal(image.attributes.get('data-grid-animated-media-screen'), component.id);

        const version = runtime.texture.version;
        runtime.updateFrame(1 / 30);
        assert.equal(drawCount, 2, 'later decoded frames are copied into the same canvas');
        assert.ok(runtime.texture.version > version,
            'the current decoded GIF frame is marked for a fresh GPU upload');

        await runtime.destroy();
        assert.equal(image.parentNode, null);
        assert.equal(runtime.animationSchedule.sleeping, true);
        assert.deepEqual(scheduling.at(-1), ['sleep', 'non-animated-media']);
    } finally {
        await runtime.destroy();
        THREE.TextureLoader.prototype.loadAsync = previousLoadAsync;
        if (previousImageDecoder === undefined) delete globalThis.ImageDecoder;
        else globalThis.ImageDecoder = previousImageDecoder;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('media screen decodes GIF frames into a stable canvas when ImageDecoder is available', async () => {
    const previousDocument = globalThis.document;
    const previousImageDecoder = globalThis.ImageDecoder;
    const previousLoadAsync = THREE.TextureLoader.prototype.loadAsync;
    const body = new FakeElement('body');
    const image = new FakeElement('img');
    image.naturalWidth = 320;
    image.naturalHeight = 180;
    const canvas = new FakeElement('canvas');
    const drawnFrames = [];
    const canvasContext = {
        canvas,
        drawImage(source) { drawnFrames.push(source.frameIndex ?? 'browser'); }
    };
    canvas.getContext = () => canvasContext;
    globalThis.document = {
        body,
        createElement: (tagName) => tagName === 'canvas' ? canvas : new FakeElement(tagName)
    };
    const decoders = [];
    globalThis.ImageDecoder = class {
        constructor() {
            this.closed = false;
            this.tracks = {
                ready: Promise.resolve(),
                selectedTrack: { frameCount: 8, repetitionCount: Infinity }
            };
            decoders.push(this);
        }
        async decode({ frameIndex }) {
            return {
                image: {
                    frameIndex,
                    duration: 100_000,
                    close() {}
                }
            };
        }
        close() { this.closed = true; }
    };
    THREE.TextureLoader.prototype.loadAsync = async () => new THREE.Texture(image);
    const component = {
        id: 'decoded-gif-screen',
        properties: { ...createMediaScreenComponentDefinition().defaultProperties }
    };
    const object = { id: 'decoded-gif-host', mesh: new THREE.Group() };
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
        await runtime._loadImage('blob:decoded-gif', 1, {
            animated: true,
            blob: new Blob(['GIF89a'], { type: 'image/gif' }),
            mimeType: 'image/gif'
        });
        assert.ok(runtime.texture instanceof THREE.CanvasTexture);
        assert.equal(runtime.animatedImageDecoder, decoders[0]);
        assert.equal(runtime.animatedImageFrameCount, 8);
        assert.equal(runtime.mountedAnimatedImage, null);
        assert.equal(image.parentNode, null,
            'explicitly decoded GIFs do not depend on a hidden DOM image advancing');
        assert.deepEqual(drawnFrames, ['browser', 0]);

        runtime.updateFrame(0.45);
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(runtime.animatedImageFrameIndex, 4,
            'a dropped render interval skips to the matching decoded frame');
        assert.deepEqual(drawnFrames, ['browser', 0, 4]);

        await runtime.destroy();
        assert.equal(decoders[0].closed, true);
    } finally {
        await runtime.destroy();
        THREE.TextureLoader.prototype.loadAsync = previousLoadAsync;
        if (previousImageDecoder === undefined) delete globalThis.ImageDecoder;
        else globalThis.ImageDecoder = previousImageDecoder;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('media screen animated images share an authority phase across clock domains and late joins', () => {
    const defaults = createMediaScreenComponentDefinition().defaultProperties;
    const component = {
        id: 'shared-animation-screen',
        properties: {
            ...defaults,
            sourceMode: 'asset',
            asset: {
                hash: 'shared-animation-hash',
                name: 'shared.gif',
                mimeType: 'image/gif'
            },
            syncVisualTime: true
        }
    };
    const createRuntime = ({ authority, clockId, networkTime, replication = true }) => {
        const modules = new Map([
            ['core.spaces', { api: { getContext: () => ({ type: 'personal' }) } }],
            ['core.network', {
                api: {
                    getNetworkTime: () => networkTime,
                    getClockDiagnostics: () => ({ synchronized: true, clockId })
                }
            }]
        ]);
        const decoded = [];
        const runtime = new MediaScreenComponentRuntime({
            object: {
                id: `animated-host-${clockId}`,
                data: {},
                mesh: new THREE.Group()
            },
            getComponent: () => component,
            grid: { modules: { get: (id) => modules.get(id) } },
            replication: {
                isEnabled: () => replication,
                isShared: () => replication,
                isAuthority: () => authority
            }
        });
        runtime.animatedImage = true;
        runtime.texture = {};
        runtime.animatedImageDecoder = {};
        runtime.animatedImageFrameCount = 8;
        runtime.animatedImageFrameIndex = 0;
        runtime.animatedImageFrameDuration = 0.1;
        runtime.animatedImageUniformFrameDuration = 0.1;
        runtime.animatedImageRepetitionCount = Infinity;
        runtime._decodeAnimatedImageFrame = (frameIndex) => {
            decoded.push(frameIndex);
            runtime.animatedImageFrameIndex = frameIndex;
        };
        return { runtime, decoded };
    };

    const authority = createRuntime({
        authority: true,
        clockId: 'server-clock-a',
        networkTime: 10_000
    });
    authority.runtime.updateFrame(0.45);
    assert.deepEqual(authority.decoded, [4]);
    const state = authority.runtime.captureReplicatedState();
    assert.equal(state.visual.clockId, 'server-clock-a');
    assert.ok(state.visual.time >= 0.45 && state.visual.time < 0.46);

    const follower = createRuntime({
        authority: false,
        clockId: 'server-clock-b',
        networkTime: 9_000_000
    });
    assert.equal(follower.runtime.applyReplicatedState(state), true);
    follower.runtime.updateFrame(0.001);
    assert.deepEqual(follower.decoded, [4]);
    assert.ok(follower.runtime.animatedImageSharedElapsed < 1,
        'the foreign server offset is never interpreted as animation age');

    const lateJoin = createRuntime({
        authority: false,
        clockId: 'server-clock-b',
        networkTime: 9_000_000
    });
    assert.equal(lateJoin.runtime.applyReplicatedState(state), true);
    lateJoin.runtime.updateFrame(0.2);
    assert.deepEqual(lateJoin.decoded, [4],
        'a late join lands on the authority-stamped frame despite a different render delta');

    const isolated = createRuntime({
        authority: true,
        clockId: 'offline',
        networkTime: 0,
        replication: false
    });
    isolated.runtime.updateFrame(0.25);
    assert.deepEqual(isolated.decoded, [2],
        'an isolated runtime retains local accumulated-delta animation');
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
    assert.equal(definition.defaultProperties.showBezel, true);
    assert.equal(definition.defaultProperties.enableTransparency, false);
    assert.equal(definition.defaultProperties.syncPlayback, true);
    assert.equal(definition.defaultProperties.syncVisualTime, true);
    assert.equal(definition.propertySchema.showBezel.label, 'Show bezel');
    assert.equal(definition.propertySchema.enableTransparency.label, 'Enable transparency');
    assert.deepEqual(
        definition.propertySchema.enableTransparency.visibleWhen,
        { property: 'sourceMode', equals: 'asset' }
    );
    assert.equal(definition.propertySchema.replaceBaseVisual.label, 'Replace base visual');
    assert.deepEqual(
        Object.keys(definition.actions),
        [
            'play', 'pause', 'stop', 'toggle', 'seek', 'replay',
            'setPlaybackRate', 'setLoop', 'reload'
        ]
    );
    assert.equal(definition.replication.runtime.authority, 'layer-owner');
    assert.equal(definition.replication.runtime.snapshotHz, 2);
    assert.deepEqual(Object.keys(definition.replication.commands), [
        'play', 'pause', 'stop', 'toggle', 'seek', 'replay', 'set-rate', 'set-loop'
    ]);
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

test('media screen exposes elapsed and duration seconds and clamps seek actions', async () => {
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
    assert.equal(await runtime.seek({ seconds: 200 }), true);
    assert.equal(runtime.video.currentTime, 125.5);
    assert.equal(await runtime.seek({ time: -12 }), true);
    assert.equal(runtime.video.currentTime, 0);
    assert.equal(await runtime.seek({ value: 'not-a-time' }), false);
});

test('overlaid video screens stay muted and restore authored audio only when active', () => {
    let hostActive = false;
    const component = {
        properties: {
            loop: true,
            muted: false,
            volume: 0.6,
            playbackRate: 1.5
        }
    };
    const runtime = new MediaScreenComponentRuntime({
        getComponent: () => component,
        isHostActive: () => hostActive
    });
    runtime.video = {};

    runtime._applyPlaybackSettings();
    assert.equal(runtime.video.muted, true,
        'inactive overlay playback cannot contribute audio');
    assert.equal(runtime.video.loop, true);
    assert.equal(runtime.video.volume, 0.6);
    assert.equal(runtime.video.playbackRate, 1.5);

    hostActive = true;
    runtime.setHostActive(true);
    assert.equal(runtime.video.muted, false,
        'the authored unmuted state returns in the active layer');

    component.properties.muted = true;
    runtime.setHostActive(true);
    assert.equal(runtime.video.muted, true,
        'authored mute remains authoritative while active');

    component.properties.muted = false;
    hostActive = false;
    runtime.setHostActive(false);
    assert.equal(runtime.video.muted, true);
});

test('media screen authored rate changes re-anchor and publish authority state', async () => {
    const before = {
        id: 'shared-video-screen',
        properties: {
            ...createMediaScreenComponentDefinition().defaultProperties,
            asset: {
                hash: 'video-hash',
                name: 'movie.mp4',
                mimeType: 'video/mp4'
            },
            playbackRate: 1
        }
    };
    const next = {
        ...before,
        properties: { ...before.properties, playbackRate: 1.5 }
    };
    const published = [];
    let component = before;
    const modules = new Map([
        ['core.spaces', { api: { getContext: () => ({ type: 'personal' }) } }],
        ['core.network', {
            api: {
                getNetworkTime: () => 4_000,
                getClockDiagnostics: () => ({
                    synchronized: true,
                    clockId: 'media-screen-clock'
                })
            }
        }]
    ]);
    const runtime = new MediaScreenComponentRuntime({
        getComponent: () => component,
        grid: { modules: { get: (id) => modules.get(id) } },
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => true,
            async publishBaseline(state) {
                published.push(state);
                return true;
            }
        }
    });
    runtime.video = {
        currentTime: 8,
        duration: 30,
        paused: true,
        ended: false,
        addEventListener() {},
        removeEventListener() {},
        pause() {},
        removeAttribute() {},
        load() {}
    };
    runtime.playback.desiredStatus = 'paused';
    runtime.playback.transportTime = 8;
    runtime.playback.transportSampledAt = 4_000;
    runtime.playback.transportClockSynchronized = true;
    runtime.playback.transportClockId = 'media-screen-clock';

    component = next;
    await runtime.update(next, JSON.stringify(before));
    assert.equal(runtime.video.playbackRate, 1.5);
    assert.equal(published.length, 1);
    assert.equal(published[0].rate, 1.5);
    assert.equal(published[0].time, 8);
    await runtime.destroy();
});

test('media screen authority publishes rate and loop changes without local bytes', async () => {
    const before = {
        id: 'missing-authority-video-screen',
        properties: {
            ...createMediaScreenComponentDefinition().defaultProperties,
            asset: {
                hash: 'missing-authority-video',
                name: 'missing.mp4',
                mimeType: 'video/mp4'
            },
            playbackRate: 1,
            loop: false
        }
    };
    const next = {
        ...before,
        properties: {
            ...before.properties,
            playbackRate: 1.75,
            loop: true
        }
    };
    const modules = new Map([
        ['core.spaces', { api: { getContext: () => ({ type: 'personal' }) } }],
        ['core.network', { api: {
            getNetworkTime: () => 7_000,
            getClockDiagnostics: () => ({
                synchronized: true,
                clockId: 'missing-video-clock'
            })
        } }]
    ]);
    const published = [];
    let authorityComponent = before;
    const authority = new MediaScreenComponentRuntime({
        getComponent: () => authorityComponent,
        grid: { modules: { get: (id) => modules.get(id) } },
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => true,
            async publishBaseline(state) {
                published.push(state);
                return true;
            }
        },
        releaseAsset() {},
        setStatus() {}
    });
    authorityComponent = next;
    authority._applyPlaybackSettings(next, { publish: true });
    assert.equal(authority.video, null);
    assert.equal(published.length, 1);
    assert.equal(published[0].rate, 1.75);
    assert.equal(published[0].loop, true);

    const follower = new MediaScreenComponentRuntime({
        getComponent: () => next,
        grid: { modules: { get: (id) => modules.get(id) } },
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => false
        },
        releaseAsset() {},
        setStatus() {}
    });
    const video = {
        readyState: 1,
        duration: 60,
        currentTime: 0,
        paused: true,
        ended: false,
        loop: false,
        playbackRate: 1,
        defaultPlaybackRate: 1,
        addEventListener() {},
        removeEventListener() {},
        pause() {},
        removeAttribute() {},
        load() {}
    };
    follower.video = video;
    follower.playback.bindElement(video);
    assert.equal(follower.applyReplicatedState(published[0]), true);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(video.playbackRate, 1.75);
    assert.equal(video.defaultPlaybackRate, 1.75);
    assert.equal(video.loop, true);

    await authority.destroy();
    await follower.destroy();
});

test('media screen keeps replicated playback pending until remote video bytes arrive', async () => {
    const component = {
        id: 'late-video-screen',
        properties: {
            ...createMediaScreenComponentDefinition().defaultProperties,
            asset: {
                hash: 'late-video-hash',
                name: 'late-video.mp4',
                mimeType: 'video/mp4'
            }
        }
    };
    const modules = new Map([
        ['core.spaces', { api: { getContext: () => ({ type: 'personal' }) } }],
        ['core.network', { api: {
            getNetworkTime: () => 5_000,
            getClockDiagnostics: () => ({
                synchronized: true,
                clockId: 'late-video-clock'
            })
        } }]
    ]);
    const runtime = new MediaScreenComponentRuntime({
        object: { id: 'late-video-host', mesh: new THREE.Group() },
        getComponent: () => component,
        grid: { modules: { get: (id) => modules.get(id) } },
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => false
        },
        releaseAsset() {},
        setStatus() {}
    });
    assert.equal(runtime.registerReplicationBeforeStart, true);
    const state = createSharedPlaybackState({
        time: 10,
        playing: true,
        rate: 1,
        sampledAt: 1_000,
        clockSynchronized: true,
        clockId: 'late-video-clock',
        transportRevision: 3,
        status: 'playing',
        loop: false,
        assetId: 'late-video-hash'
    });
    assert.equal(runtime.applyReplicatedState(state), true);
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(runtime.playback.pendingReplicatedState,
        'transport remains logical while this peer is still downloading the bytes');

    const listeners = new Map();
    const video = {
        readyState: 1,
        duration: 60,
        currentTime: 0,
        paused: true,
        ended: false,
        addEventListener(type, listener) {
            const values = listeners.get(type) || new Set();
            values.add(listener);
            listeners.set(type, values);
        },
        removeEventListener(type, listener) {
            listeners.get(type)?.delete(listener);
        },
        async play() { this.paused = false; },
        pause() { this.paused = true; },
        removeAttribute() {},
        load() {}
    };
    runtime.video = video;
    runtime.playback.bindElement(video);
    assert.equal(runtime.playback.retryPending(), true);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(video.currentTime, 14);
    assert.equal(video.paused, false);
    assert.equal(runtime.playback.pendingReplicatedState, null);
    await runtime.destroy();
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

test('web screens punch only when their outer frame is fully opaque', () => {
    assert.equal(mediaScreenWebCompositingMode({
        opacity: 1,
        backgroundColor: '#05070a'
    }), 'opaque-punch');
    assert.equal(mediaScreenWebCompositingMode({
        opacity: 0.5,
        backgroundColor: '#05070a'
    }), 'overlay');
    assert.equal(mediaScreenWebCompositingMode({
        opacity: 1,
        backgroundColor: '#05070a80'
    }), 'overlay');
    assert.equal(mediaScreenWebCompositingMode({
        opacity: 0,
        backgroundColor: '#05070a'
    }), 'overlay', 'a hidden screen must never leave a canvas hole');
});

test('web screens require local activation before making a request', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        baseURI: 'http://localhost:5173/index.html',
        createElement: (tagName) => new FakeElement(tagName)
    };
    const statuses = [];
    const surfaceCalls = [];
    const compositingModes = [];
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
                    setCompositingMode(mode) { compositingModes.push(mode); },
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
        assert.equal(surfaceCalls[0].compositingMode, 'opaque-punch');
        assert.equal(runtime.iframe, null, 'serialized URL does not create a requesting iframe');
        assert.match(statuses.at(-1).message, /Load website/);
        const button = runtime.webConsent.children[2];
        button.dispatch('click');
        assert.ok(runtime.iframe);
        assert.equal(runtime.iframe.src, 'https://example.com/dashboard');
        assert.equal(runtime.iframe.referrerPolicy, 'no-referrer');
        assert.equal(runtime.iframe.attributes.get('sandbox'), '', 'scripts default to disabled');
        assert.equal(runtime.iframe.attributes.get('credentialless'), '');

        let previousSnapshot = JSON.stringify(component);
        component.properties.opacity = 0.5;
        await runtime.update(component, previousSnapshot);
        previousSnapshot = JSON.stringify(component);
        component.properties.opacity = 1;
        await runtime.update(component, previousSnapshot);
        assert.deepEqual(compositingModes, ['overlay', 'opaque-punch'],
            'live opacity updates migrate the existing web surface between compositing paths');
        await runtime.destroy();
    } finally {
        globalThis.document = previousDocument;
    }
});

test('overlaid web screens stay noninteractive and cannot activate until their layer is active', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        baseURI: 'http://localhost:5173/index.html',
        createElement: (tagName) => new FakeElement(tagName)
    };
    let hostActive = false;
    const interactiveStates = [];
    const definition = createMediaScreenComponentDefinition();
    const component = {
        id: 'overlay-web-screen',
        properties: {
            ...definition.defaultProperties,
            sourceMode: 'url',
            url: 'https://example.com/overlay'
        }
    };
    const context = {
        object: { id: 'overlay-web-object', mesh: new THREE.Group() },
        getComponent: () => component,
        isHostActive: () => hostActive,
        setStatus() {},
        grid: { modules: { get(id) {
            if (id !== 'core.ui') return null;
            return { api: { createWorldSurface(options) {
                return {
                    element: options.element,
                    interactive: options.interactive,
                    setInteractive(value) {
                        this.interactive = value !== false;
                        interactiveStates.push(this.interactive);
                        return true;
                    },
                    setDoubleSided() {},
                    setCompositingMode() {},
                    destroy() { options.element.remove(); }
                };
            } } };
        } } },
        releaseAsset() {}
    };
    const runtime = new MediaScreenComponentRuntime(context);
    try {
        await runtime.start();
        assert.equal(runtime.webSurface.interactive, false);
        runtime.webConsent.children[2].dispatch('click');
        assert.equal(runtime.iframe, null,
            'an overlaid activation gate cannot begin external network I/O');

        hostActive = true;
        runtime.setHostActive(true);
        assert.equal(runtime.webSurface.interactive, true);
        runtime.webConsent.children[2].dispatch('click');
        assert.equal(runtime.iframe?.src, 'https://example.com/overlay');

        hostActive = false;
        runtime.setHostActive(false);
        assert.equal(runtime.webSurface.interactive, false);
        const previousSnapshot = JSON.stringify(component);
        component.properties.opacity = 0.75;
        await runtime.update(component, previousSnapshot);
        assert.equal(runtime.webSurface.interactive, false,
            'a property update cannot re-enable input while the layer is overlaid');
        assert.equal(interactiveStates.at(-1), false);
    } finally {
        await runtime.destroy();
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

test('web rebuild and destroy tear down the managed world surface', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        baseURI: 'http://localhost:5173/index.html',
        createElement: (tagName) => new FakeElement(tagName)
    };
    const hostMesh = new THREE.Group();
    const surfaces = [];
    const defaults = createMediaScreenComponentDefinition().defaultProperties;
    let component = {
        id: 'teardown-web-screen',
        properties: {
            ...defaults,
            sourceMode: 'url',
            url: 'https://example.com/teardown'
        }
    };
    const runtime = new MediaScreenComponentRuntime({
        object: { id: 'teardown-web-host', mesh: hostMesh },
        getComponent: () => component,
        setStatus() {},
        releaseAsset() {},
        grid: { modules: { get(id) {
            if (id === 'core.ui') return { api: { createWorldSurface(options) {
                const surface = {
                    element: options.element,
                    anchor: options.anchor,
                    destroyed: false,
                    setInteractive() {},
                    setDoubleSided() {},
                    destroy() {
                        surface.destroyed = true;
                        options.element.remove();
                    }
                };
                surfaces.push(surface);
                return surface;
            } } };
            return null;
        } } }
    });
    try {
        await runtime.start();
        assert.equal(surfaces.length, 1);
        assert.equal(surfaces[0].anchor, runtime.webAnchor,
            'the punch-through surface follows the screen anchor');
        assert.equal(runtime.webAnchor.parent, runtime.root);

        const webSnapshot = JSON.stringify(component);
        component = {
            ...component,
            properties: { ...component.properties, sourceMode: 'asset', asset: null }
        };
        await runtime.update(component, webSnapshot);
        assert.equal(surfaces[0].destroyed, true,
            'leaving web mode destroys the managed surface handle');
        assert.equal(runtime.webSurface, null);
        assert.equal(runtime.webAnchor, null);

        const assetSnapshot = JSON.stringify(component);
        component = {
            ...component,
            properties: {
                ...component.properties,
                sourceMode: 'url',
                url: 'https://example.com/teardown-again'
            }
        };
        await runtime.update(component, assetSnapshot);
        assert.equal(surfaces.length, 2);
        assert.equal(surfaces[1].destroyed, false);
        await runtime.destroy();
        assert.equal(surfaces[1].destroyed, true);
    } finally {
        await runtime.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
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

test('media screen bezel and asset alpha transparency update without rebuilding', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {};
    const definition = createMediaScreenComponentDefinition();
    const component = {
        id: 'transparent-screen',
        properties: { ...definition.defaultProperties }
    };
    const runtime = new MediaScreenComponentRuntime({
        object: { id: 'transparent-host', mesh: new THREE.Group() },
        getComponent: () => component,
        setStatus() {},
        grid: { modules: { get: () => null } },
        releaseAsset() {}
    });
    try {
        await runtime.start();
        runtime._installTexture(new THREE.Texture(), 1, 1);
        assert.equal(runtime.backing.visible, true);
        assert.equal(runtime.contentMaterial.transparent, false);
        assert.equal(runtime.contentMaterial.depthWrite, true);

        let previousSnapshot = JSON.stringify(component);
        component.properties.showBezel = false;
        await runtime.update(component, previousSnapshot);
        assert.equal(runtime.backing.visible, false, 'the bezel can be hidden independently');
        assert.equal(runtime.contentMaterial.transparent, false);

        previousSnapshot = JSON.stringify(component);
        component.properties.showBezel = true;
        component.properties.enableTransparency = true;
        await runtime.update(component, previousSnapshot);
        assert.equal(runtime.backing.visible, false,
            'alpha-aware media cannot retain an opaque backing behind transparent pixels');
        assert.equal(runtime.contentMaterial.transparent, true,
            'the texture alpha channel participates in blending');
        assert.equal(runtime.contentMaterial.depthWrite, false);

        previousSnapshot = JSON.stringify(component);
        component.properties.enableTransparency = false;
        await runtime.update(component, previousSnapshot);
        assert.equal(runtime.backing.visible, true);
        assert.equal(runtime.contentMaterial.transparent, false);
        assert.equal(runtime.contentMaterial.depthWrite, true);
    } finally {
        await runtime.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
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

test('web media screens delegate occlusion to the punch-through underlay', async () => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        baseURI: 'http://localhost:5173/index.html',
        createElement: (tagName) => new FakeElement(tagName)
    };
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.updateMatrixWorld(true);
    const hostMaterial = new THREE.MeshBasicMaterial();
    const hostMesh = new THREE.Mesh(new THREE.BoxGeometry(), hostMaterial);
    scene.add(hostMesh);
    const occluderMaterial = new THREE.MeshBasicMaterial();
    const occluder = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.5), occluderMaterial);
    occluder.position.z = 2;
    scene.add(occluder);
    scene.updateMatrixWorld(true);
    const definition = createMediaScreenComponentDefinition();
    const component = {
        id: 'occluded-web-screen',
        properties: {
            ...definition.defaultProperties,
            sourceMode: 'url',
            url: 'https://example.com/dashboard'
        }
    };
    const surfaceCalls = [];
    const runtime = new MediaScreenComponentRuntime({
        object: { id: 'occluded-web-host', mesh: hostMesh },
        getComponent: () => component,
        setStatus() {},
        releaseAsset() {},
        grid: { modules: { get(id) {
            if (id === 'core.scene') return {
                scene,
                camera,
                renderer: { domElement: { width: 1000, height: 1000 } }
            };
            if (id === 'core.ui') return { api: { createWorldSurface(options) {
                surfaceCalls.push(options);
                return {
                    element: options.element,
                    setInteractive() {},
                    setDoubleSided() {},
                    destroy() { options.element.remove(); }
                };
            } } };
            return null;
        } } }
    });
    try {
        await runtime.start();
        // The managed surface renders behind the punched canvas: the GPU
        // depth test hides it behind foreground geometry, so the runtime
        // neither polls per frame nor rewrites CSS masks anymore.
        assert.equal(surfaceCalls.length, 1);
        assert.equal(surfaceCalls[0].anchor, runtime.webAnchor);
        assert.equal(runtime.needsUpdate, false,
            'web surfaces no longer request continuous CPU occlusion updates');
        runtime.updateFrame(0.5);
        assert.equal(runtime.webFrame.style.visibility ?? '', '',
            'occlusion never hides the frame through CSS visibility');
        assert.equal(runtime.webFrame.style.maskImage ?? '', '',
            'occlusion never applies an SVG sample mask');
        await runtime.destroy();
    } finally {
        await runtime.destroy();
        hostMesh.geometry.dispose();
        hostMaterial.dispose();
        occluder.geometry.dispose();
        occluderMaterial.dispose();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});
