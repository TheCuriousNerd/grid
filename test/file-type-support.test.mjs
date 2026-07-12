import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';
import { FileEntity } from '../src/modules/core/files/entities/FileEntity.js';
import {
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
