import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';
import { DirectoryEntity } from '../src/modules/core/files/entities/DirectoryEntity.js';
import { FileEntity } from '../src/modules/core/files/entities/FileEntity.js';
import {
    getDefaultFileRotation,
    getMimeType,
    imageNeedsFrameUpdates,
    resolveMimeType
} from '../src/modules/core/files/FileTypeSupport.js';

function ascii(target, offset, value) {
    for (let i = 0; i < value.length; i++) target[offset + i] = value.charCodeAt(i);
}

function webp({ animated }) {
    const bytes = new Uint8Array(21);
    ascii(bytes, 0, 'RIFF');
    ascii(bytes, 8, 'WEBP');
    ascii(bytes, 12, 'VP8X');
    bytes[20] = animated ? 0x02 : 0;
    return new Blob([bytes], { type: 'image/webp' });
}

function png(firstChunk) {
    const bytes = new Uint8Array(20);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    ascii(bytes, 12, firstChunk);
    return new Blob([bytes], { type: 'image/png' });
}

function avif(majorBrand) {
    const bytes = new Uint8Array(24);
    new DataView(bytes.buffer).setUint32(0, bytes.length);
    ascii(bytes, 4, 'ftyp');
    ascii(bytes, 8, majorBrand);
    ascii(bytes, 16, 'avif');
    return new Blob([bytes], { type: 'image/avif' });
}

test('browser-native image extensions receive useful MIME types', () => {
    assert.equal(getMimeType('photo.avif'), 'image/avif');
    assert.equal(getMimeType('animation.apng'), 'image/apng');
    assert.equal(getMimeType('scan.BMP'), 'image/bmp');
    assert.equal(getMimeType('camera.jfif'), 'image/jpeg');
    assert.equal(getMimeType('cursor.cur'), 'image/x-icon');
});

test('generic MIME declarations fall back to the filename', () => {
    assert.equal(resolveMimeType('application/octet-stream', 'animation.gif'), 'image/gif');
    assert.equal(resolveMimeType('', 'photo.webp'), 'image/webp');
    assert.equal(resolveMimeType(null, 'restored.png'), 'image/png');
    assert.equal(resolveMimeType(null, 'restored.pdf'), 'application/pdf');
    assert.equal(resolveMimeType('image/custom', 'photo.png'), 'image/custom');
    assert.equal(resolveMimeType('text/plain; charset=utf-8', 'notes.txt'), 'text/plain');
});

test('new model files start with the Grid Y-up orientation correction', () => {
    assert.deepEqual(getDefaultFileRotation('model/gltf-binary', 'scene.glb'), {
        x: -Math.PI / 2,
        y: 0,
        z: 0
    });
    assert.deepEqual(getDefaultFileRotation('application/octet-stream', 'mesh.obj'), {
        x: -Math.PI / 2,
        y: 0,
        z: 0
    });
    assert.equal(getDefaultFileRotation('image/png', 'photo.png'), null);
});

test('animated GIF, WebP, APNG, and AVIF sequences request frame uploads', async () => {
    assert.equal(await imageNeedsFrameUpdates(
        new Blob(['GIF89a'], { type: 'image/gif' }), { name: 'animation.gif' }), true);
    assert.equal(await imageNeedsFrameUpdates(webp({ animated: true }), { name: 'animation.webp' }), true);
    assert.equal(await imageNeedsFrameUpdates(webp({ animated: false }), { name: 'still.webp' }), false);
    assert.equal(await imageNeedsFrameUpdates(png('acTL'), { name: 'animation.png' }), true);
    assert.equal(await imageNeedsFrameUpdates(png('IDAT'), { name: 'still.png' }), false);
    assert.equal(await imageNeedsFrameUpdates(avif('avis'), { name: 'animation.avif' }), true);
    assert.equal(await imageNeedsFrameUpdates(avif('avif'), { name: 'still.avif' }), false);
    assert.equal(await imageNeedsFrameUpdates(webp({ animated: true })), true);
});

test('animated preview textures refresh only while the full image is visible', () => {
    const texture = new THREE.Texture();
    const entity = Object.create(FileEntity.prototype);
    entity.data = {};
    entity.mesh = { visible: true };
    entity.imagePlane = { visible: true, material: { map: texture } };
    entity._previewTexture = texture;
    entity._previewNeedsFrameUpdates = true;
    entity._destroyed = false;

    const initialVersion = texture.version;
    entity._updateAnimatedImageTexture();
    assert.equal(texture.version, initialVersion + 1);

    entity.data.imageHidden = true;
    entity._updateAnimatedImageTexture();
    assert.equal(texture.version, initialVersion + 1);

    entity.data.imageHidden = false;
    entity.imagePlane.material.map = new THREE.Texture();
    entity._updateAnimatedImageTexture();
    assert.equal(texture.version, initialVersion + 1);
});

test('image planes contain portrait and landscape images without stretching', () => {
    const entity = Object.create(FileEntity.prototype);
    entity.imagePlane = { scale: new THREE.Vector3(1, 1, 1) };

    entity._fitImagePlane({ naturalWidth: 1600, naturalHeight: 900 });
    assert.equal(entity.imagePlane.scale.x, 1);
    assert.ok(entity.imagePlane.scale.y < 1);

    entity._fitImagePlane({ naturalWidth: 900, naturalHeight: 1600 });
    assert.ok(entity.imagePlane.scale.x < 1);
    assert.equal(entity.imagePlane.scale.y, 1);
});

function makeInteractionEntity(data) {
    const calls = { open: 0, play: 0, emitted: [] };
    const entity = Object.create(FileEntity.prototype);
    entity.id = 'file-1';
    entity.data = data;
    entity.imagePlane = null;
    entity.grid = {
        modules: {
            emit(event, payload) {
                calls.emitted.push({ event, payload });
            }
        }
    };
    entity.open = () => { calls.open += 1; };
    entity.togglePlayback = () => { calls.play += 1; };
    return { entity, calls };
}

test('only specific file types have an implicit double-click action', () => {
    const cases = [
        [{ name: 'photo.png', mimeType: 'image/png' }, 'hide'],
        [{ name: 'notes.txt', mimeType: 'text/plain' }, 'viewer'],
        [{ name: 'data.json', mimeType: 'application/json' }, 'viewer'],
        [{ name: 'report.pdf', mimeType: 'application/pdf' }, 'viewer'],
        [{ name: 'scene.glb', mimeType: 'model/gltf-binary' }, 'none'],
        [{ name: 'song.mp3', mimeType: 'audio/mpeg' }, 'none'],
        [{ name: 'clip.mp4', mimeType: 'video/mp4' }, 'none'],
        [{ name: 'payload.bin', mimeType: 'application/octet-stream' }, 'none']
    ];

    for (const [data, expected] of cases) {
        const entity = Object.create(FileEntity.prototype);
        entity.data = data;
        assert.equal(entity.defaultDblClickAction(), expected, data.name);
    }
});

test('model, media, and generic files have no implicit double-click action', () => {
    const files = [
        { name: 'scene.glb', mimeType: 'model/gltf-binary' },
        { name: 'song.mp3', mimeType: 'audio/mpeg' },
        { name: 'clip.mp4', mimeType: 'video/mp4' },
        { name: 'archive.zip', mimeType: 'application/zip' }
    ];

    for (const data of files) {
        const { entity, calls } = makeInteractionEntity(data);
        entity.onInteract({ type: 'dblclick' });
        assert.deepEqual(calls, { open: 0, play: 0, emitted: [] }, data.name);
    }
});

test('explicit non-model double-click actions still override the inert default', () => {
    const media = makeInteractionEntity({
        name: 'song.mp3',
        mimeType: 'audio/mpeg',
        dblClickAction: 'play'
    });
    media.entity.onInteract({ type: 'dblclick' });
    assert.equal(media.calls.play, 1);
    assert.equal(media.calls.open, 0);

    const archive = makeInteractionEntity({
        name: 'archive.zip',
        mimeType: 'application/zip',
        dblClickAction: 'external'
    });
    archive.entity.onInteract({ type: 'dblclick' });
    assert.equal(archive.calls.open, 1);
    assert.equal(archive.calls.play, 0);
});

test('3D models support deliberate placeholder, in-space, and external actions', () => {
    const external = makeInteractionEntity({
        name: 'scene.glb',
        mimeType: 'model/gltf-binary',
        dblClickAction: 'external'
    });
    external.entity.onInteract({ type: 'dblclick' });
    assert.equal(external.calls.open, 1);

    const viewer = makeInteractionEntity({
        name: 'scene.glb',
        mimeType: 'model/gltf-binary',
        dblClickAction: 'viewer'
    });
    viewer.entity.onInteract({ type: 'dblclick' });
    assert.deepEqual(viewer.calls.emitted, [{
        event: 'file:open-viewer',
        payload: { entityId: 'file-1' }
    }]);

    const toggle = makeInteractionEntity({
        name: 'scene.glb',
        mimeType: 'model/gltf-binary',
        dblClickAction: 'toggle-model',
        showModel: true
    });
    let visibilityUpdates = 0;
    let commits = 0;
    toggle.entity.applyModelVisibility = () => { visibilityUpdates += 1; };
    toggle.entity.grid.modules.get = (id) => id === 'core.spaces'
        ? { api: { commitEntityTransform: () => { commits += 1; } } }
        : null;

    toggle.entity.onInteract({ type: 'dblclick' });
    assert.equal(toggle.entity.data.showModel, false);
    assert.equal(visibilityUpdates, 1);
    assert.equal(commits, 1);
});

test('unknown explicit double-click actions are inert', () => {
    const malformed = makeInteractionEntity({
        name: 'scene.glb',
        mimeType: 'model/gltf-binary',
        dblClickAction: 'not-a-real-action'
    });

    malformed.entity.onInteract({ type: 'dblclick' });
    assert.deepEqual(malformed.calls, { open: 0, play: 0, emitted: [] });
});

test('persisted actions that do not apply to the file type are inert', () => {
    const media = makeInteractionEntity({
        name: 'song.mp3',
        mimeType: 'audio/mpeg',
        dblClickAction: 'viewer'
    });

    media.entity.onInteract({ type: 'dblclick' });
    assert.deepEqual(media.calls, { open: 0, play: 0, emitted: [] });
});

test('directories toggle only on double-click', () => {
    const directory = Object.create(DirectoryEntity.prototype);
    let toggleCount = 0;
    directory.toggleExpanded = () => { toggleCount += 1; };

    directory.onInteract({ type: 'click' });
    assert.equal(toggleCount, 0);

    directory.onInteract({ type: 'dblclick' });
    assert.equal(toggleCount, 1);
});
