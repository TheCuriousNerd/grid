// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';
import { FileManager } from '../src/modules/core/files/FileManager.js';
import { DirectoryEntity } from '../src/modules/core/files/entities/DirectoryEntity.js';
import {
    constrainImagePreviewDimensions,
    FileEntity,
    resolveAnimatedFrameAtTime,
    WORLD_ANIMATED_IMAGE_PREVIEW_MAX_DIMENSION,
    WORLD_IMAGE_RENDER_ORDER,
    WORLD_IMAGE_PREVIEW_MAX_DIMENSION
} from '../src/modules/core/files/entities/FileEntity.js';
import {
    applyMediaSpawnOrientation,
    refreshAnimationLoopBehavior
} from '../src/modules/core/files/index.js';
import { InventoryManager } from '../src/modules/core/inventory/InventoryManager.js';
import {
    applyModelOrientationToEntity,
    configureGifLoop,
    GAUSSIAN_SPLAT_EXTENSIONS,
    getDefaultModelUpAxis,
    getMimeType,
    getModelOrientationCorrection,
    getPortableModelUpAxis,
    imageNeedsFrameUpdates,
    is3DModelType,
    isGaussianSplatType,
    isGifType,
    isLoopableAnimationType,
    normalizeAnimationSpeed,
    normalizeModelUpAxis,
    readAnimatedImageFrameDurations,
    readAnimatedPngFrameDurations,
    readGifFrameDurations,
    resolveModelUpAxis,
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

function gif({ loopCount = null } = {}) {
    const header = new Uint8Array(13);
    ascii(header, 0, 'GIF89a');
    header.set([1, 0, 1, 0, 0, 0, 0], 6);
    const trailer = Uint8Array.of(0x3b);
    if (loopCount === null) return new Blob([header, trailer], { type: 'image/gif' });

    const extension = Uint8Array.from([
        0x21, 0xff, 0x0b,
        ...new TextEncoder().encode('NETSCAPE2.0'),
        0x03, 0x01, loopCount & 0xff, (loopCount >> 8) & 0xff, 0x00
    ]);
    return new Blob([header, extension, trailer], { type: 'image/gif' });
}

function timedGifBytes(delaysCentiseconds) {
    const header = new Uint8Array(13);
    ascii(header, 0, 'GIF89a');
    header.set([1, 0, 1, 0, 0, 0, 0], 6);
    const blocks = [];
    for (const delay of delaysCentiseconds) {
        blocks.push(Uint8Array.from([
            0x21, 0xf9, 0x04, 0x00,
            delay & 0xff, (delay >> 8) & 0xff,
            0x00, 0x00,
            0x2c,
            0x00, 0x00, 0x00, 0x00,
            0x01, 0x00, 0x01, 0x00,
            0x00,
            0x02, 0x02, 0x4c, 0x01, 0x00
        ]));
    }
    const size = header.length + blocks.reduce((sum, block) => sum + block.length, 0) + 1;
    const bytes = new Uint8Array(size);
    let offset = 0;
    bytes.set(header, offset);
    offset += header.length;
    for (const block of blocks) {
        bytes.set(block, offset);
        offset += block.length;
    }
    bytes[offset] = 0x3b;
    return bytes;
}

function pngChunkBytes(type, data) {
    const bytes = new Uint8Array(12 + data.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, data.length);
    ascii(bytes, 4, type);
    bytes.set(data, 8);
    // The timing reader deliberately does not validate pixel data or CRCs.
    // Four trailing zero bytes are therefore enough for a focused fixture.
    return bytes;
}

function timedApngBytes(delays) {
    const signature = Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
    ]);
    const animationControl = new Uint8Array(8);
    new DataView(animationControl.buffer).setUint32(0, delays.length);
    const chunks = [pngChunkBytes('acTL', animationControl)];
    delays.forEach(([numerator, denominator], frameIndex) => {
        const frameControl = new Uint8Array(26);
        const view = new DataView(frameControl.buffer);
        view.setUint32(0, frameIndex);
        view.setUint32(4, 1);
        view.setUint32(8, 1);
        view.setUint16(20, numerator);
        view.setUint16(22, denominator);
        chunks.push(pngChunkBytes('fcTL', frameControl));
    });
    chunks.push(pngChunkBytes('IEND', new Uint8Array()));
    const length = signature.length + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const bytes = new Uint8Array(length);
    let offset = 0;
    bytes.set(signature, offset);
    offset += signature.length;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

function findAscii(bytes, text) {
    const target = new TextEncoder().encode(text);
    return bytes.findIndex((_value, offset) =>
        offset + target.length <= bytes.length
        && target.every((byte, index) => bytes[offset + index] === byte));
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
    assert.equal(
        resolveMimeType('application/octet-stream', 'Checkpoint.grid-save'),
        'application/vnd.grid.world-save+json'
    );
    assert.equal(resolveMimeType('image/custom', 'photo.png'), 'image/custom');
    assert.equal(resolveMimeType('text/plain; charset=utf-8', 'notes.txt'), 'text/plain');
});

test('VRM files use the GLB MIME path and Y-up model policy', () => {
    assert.equal(getMimeType('Avatar.VRM'), 'model/gltf-binary');
    assert.equal(
        resolveMimeType('application/octet-stream', 'avatar.vrm'),
        'model/gltf-binary'
    );
    assert.equal(is3DModelType('application/octet-stream', 'avatar.vrm'), true);
    assert.equal(is3DModelType('model/vrm', 'avatar'), true);
    assert.equal(getDefaultModelUpAxis('application/octet-stream', 'avatar.vrm'), 'auto');
    assert.equal(resolveModelUpAxis('application/octet-stream', 'avatar.vrm', 'auto'), 'y-up');
    assert.equal(resolveModelUpAxis('model/vrm', 'avatar', 'auto'), 'y-up');

    assert.equal(is3DModelType('model/vrml', 'legacy.wrl'), false);
    assert.equal(is3DModelType('model/vrma', 'motion.vrma'), false,
        'the separate VRM Animation format is not a renderable model');
    assert.equal(is3DModelType('model/gltf-binary', 'motion.vrma'), false,
        'the filename keeps VRMA out even when a producer uses the GLB MIME type');
});

test('Gaussian-splat formats resolve as Y-up 3D assets without claiming ordinary PLY', () => {
    const formats = {
        spz: 'model/vnd.spz',
        splat: 'model/vnd.gaussian-splat',
        ksplat: 'model/vnd.ksplat',
        sog: 'model/vnd.sog',
        rad: 'model/vnd.rad'
    };
    assert.deepEqual([...GAUSSIAN_SPLAT_EXTENSIONS], Object.keys(formats));
    for (const [extension, mimeType] of Object.entries(formats)) {
        const filename = `field.${extension}`;
        assert.equal(getMimeType(filename), mimeType);
        assert.equal(resolveMimeType('application/octet-stream', filename), mimeType);
        assert.equal(is3DModelType('application/octet-stream', filename), true);
        assert.equal(isGaussianSplatType('application/octet-stream', filename), true);
        assert.equal(resolveModelUpAxis('application/octet-stream', filename, 'auto'), 'y-up');
    }

    assert.equal(is3DModelType('model/ply', 'mesh.ply'), true);
    assert.equal(isGaussianSplatType('model/ply', 'mesh.ply'), false,
        'PLY needs bounded content sniffing before it is classified as Gaussian');
    assert.equal(resolveModelUpAxis('model/ply', 'mesh.ply', 'auto'), 'z-up',
        'ordinary PLY retains the existing model-axis policy');
});

test('variable-duration GIF frames resolve deterministically from shared time', () => {
    const durations = [0.1, 0.2, 0.3];
    assert.deepEqual(resolveAnimatedFrameAtTime(durations, 0.05), {
        frameIndex: 0,
        elapsed: 0.05,
        complete: false
    });
    const secondFrame = resolveAnimatedFrameAtTime(durations, 0.15);
    assert.equal(secondFrame.frameIndex, 1);
    assert.ok(Math.abs(secondFrame.elapsed - 0.05) < 1e-12);
    assert.equal(secondFrame.complete, false);
    assert.equal(resolveAnimatedFrameAtTime(durations, 0.35).frameIndex, 2);
    assert.equal(resolveAnimatedFrameAtTime(durations, 0.65).frameIndex, 0);
    assert.deepEqual(resolveAnimatedFrameAtTime(durations, 1, { loop: false }), {
        frameIndex: 2,
        elapsed: 0.3,
        complete: true
    });
});

test('GIF timing is read from block metadata without eager pixel-frame decoding', () => {
    const bytes = timedGifBytes([5, 20, 1]);
    assert.deepEqual(readGifFrameDurations(bytes), [0.05, 0.2, 0.02]);
    assert.equal(readGifFrameDurations(bytes, 2), null,
        'oversized timing tables retain the bounded uniform-cadence fallback');
});

test('APNG timing is read from fcTL metadata with bounded frame tables', () => {
    const bytes = timedApngBytes([[1, 10], [3, 20], [1, 0]]);
    assert.deepEqual(readAnimatedPngFrameDurations(bytes), [0.1, 0.15, 0.02]);
    assert.deepEqual(readAnimatedImageFrameDurations(bytes), [0.1, 0.15, 0.02]);
    assert.equal(readAnimatedPngFrameDurations(bytes, 2), null,
        'an authored frame count above the bound keeps the uniform fallback');
    assert.equal(readAnimatedPngFrameDurations(timedGifBytes([10])), null);
});

test('file GIF and model previews consume one authority-replicated presentation phase', () => {
    const epoch = 1_000_000;
    const phases = new Map([
        ['model-a', 4],
        ['model-b', 4],
        ['gif-a', 4.15]
    ]);
    const files = {
        api: {
            getMediaPlaybackRuntime: (id) => phases.has(id)
                ? { getVisualElapsed: () => phases.get(id) }
                : null
        }
    };
    const grid = { modules: { get: (id) => id === 'core.files' ? files : null } };
    const createFile = (id) => {
        const entity = new FileEntity(id, 'core:file', {
            name: 'preview.glb',
            mimeType: 'model/gltf-binary',
            presentationEpoch: epoch,
            syncVisualTime: true
        }, grid);
        entity.mesh = new THREE.Group();
        entity.modelPreview = new THREE.Group();
        entity._filePresentationTime = {};
        return entity;
    };
    const first = createFile('model-a');
    const second = createFile('model-b');

    first.onUpdate(1 / 30);
    second.onUpdate(0.2);
    assert.equal(first.modelPreview.rotation.y, 2);
    assert.equal(second.modelPreview.rotation.y, 2,
        'different render deltas do not produce different preview rotation');

    const decoded = [];
    const gif = new FileEntity('gif-a', 'core:file', {
        name: 'animation.gif',
        mimeType: 'image/gif',
        loopAnimation: true,
        animationSpeed: 1,
        presentationEpoch: epoch
    }, grid);
    gif.mesh = { visible: true };
    gif._destroyed = false;
    gif._previewNeedsFrameUpdates = true;
    gif._previewTexture = {};
    gif.imagePlane = {
        visible: true,
        material: { map: gif._previewTexture }
    };
    gif._animatedImageDecoder = {};
    gif._animatedImageFrameCount = 3;
    gif._animatedImageFrameDurations = [0.1, 0.2, 0.3];
    gif._animatedImageFrameIndex = 0;
    gif._decodeAnimatedImageFrame = (frameIndex) => decoded.push(frameIndex);

    const sharedElapsed = gif._sharedFilePresentationElapsed(0.01);
    gif._updateAnimatedImageTexture(0.01, sharedElapsed);
    assert.deepEqual(decoded, [2]);
});

test('flat media preference only authors new image and PDF rotations', () => {
    const rotations = [];
    const getRotation = (position, options) => {
        rotations.push({ position, options });
        return { x: -Math.PI / 2, y: 0, z: 0 };
    };
    const image = { name: 'photo.png', mimeType: 'image/png', position: { x: 1, y: 2, z: 3 } };
    const pdf = { name: 'scan.pdf', mimeType: 'application/octet-stream', position: { x: 4, y: 5, z: 6 } };

    assert.deepEqual(applyMediaSpawnOrientation(image, 'core:file', {
        spawnFlat: true,
        getRotation
    }), {
        ...image,
        rotation: { x: -Math.PI / 2, y: 0, z: 0 }
    });
    assert.deepEqual(applyMediaSpawnOrientation(pdf, 'core:file', {
        spawnFlat: true,
        getRotation
    }), {
        ...pdf,
        rotation: { x: -Math.PI / 2, y: 0, z: 0 }
    });
    assert.deepEqual(rotations, [
        { position: image.position, options: { flat: true } },
        { position: pdf.position, options: { flat: true } }
    ]);

    const authored = { ...image, rotation: { x: 0.1, y: 0.2, z: 0.3 } };
    assert.equal(applyMediaSpawnOrientation(authored, 'core:file', {
        spawnFlat: true,
        getRotation
    }), authored);
    assert.equal(applyMediaSpawnOrientation(image, 'core:file', {
        spawnFlat: false,
        getRotation
    }), image);
    const video = { name: 'clip.mp4' };
    assert.equal(applyMediaSpawnOrientation(video, 'core:file', {
        spawnFlat: true,
        getRotation
    }), video);
    assert.equal(applyMediaSpawnOrientation(image, 'core:cube', {
        spawnFlat: true,
        getRotation
    }), image);
});

test('only videos and GIFs expose animation looping', () => {
    assert.equal(isLoopableAnimationType('video/mp4', 'clip.mp4'), true);
    assert.equal(isLoopableAnimationType('application/octet-stream', 'clip.webm'), true);
    assert.equal(isLoopableAnimationType('image/gif', 'animation.bin'), true);
    assert.equal(isLoopableAnimationType('application/octet-stream', 'animation.gif'), true);
    assert.equal(isLoopableAnimationType('audio/mpeg', 'song.mp3'), false);
    assert.equal(isLoopableAnimationType('image/png', 'still.png'), false);
    assert.equal(isGifType('application/octet-stream', 'animation.gif'), true);
});

test('GIF speed normalization keeps playback multipliers within safe bounds', () => {
    assert.equal(normalizeAnimationSpeed(undefined), 1);
    assert.equal(normalizeAnimationSpeed(0.01), 0.1);
    assert.equal(normalizeAnimationSpeed('2.5'), 2.5);
    assert.equal(normalizeAnimationSpeed(20), 8);
});

test('GIF loop configuration forces infinite replay or a single pass', async () => {
    const withoutLoop = gif();
    const looping = await configureGifLoop(withoutLoop, true);
    const loopingBytes = new Uint8Array(await looping.arrayBuffer());
    const insertedId = findAscii(loopingBytes, 'NETSCAPE2.0');
    assert.ok(insertedId >= 0);
    assert.deepEqual(Array.from(loopingBytes.subarray(insertedId + 12, insertedId + 15)), [1, 0, 0]);

    const finite = gif({ loopCount: 7 });
    const forcedLoop = await configureGifLoop(finite, true);
    const forcedBytes = new Uint8Array(await forcedLoop.arrayBuffer());
    const forcedId = findAscii(forcedBytes, 'NETSCAPE2.0');
    assert.ok(forcedId >= 0);
    assert.deepEqual(Array.from(forcedBytes.subarray(forcedId + 12, forcedId + 15)), [1, 0, 0]);

    const once = await configureGifLoop(finite, false);
    const onceBytes = new Uint8Array(await once.arrayBuffer());
    assert.equal(findAscii(onceBytes, 'NETSCAPE2.0'), -1);
    assert.equal(once.size, finite.size, 'disabling loop preserves GIF block offsets');
});

test('model up-axis policy is format-aware and keeps legacy data distinct', () => {
    assert.equal(getDefaultModelUpAxis('model/gltf-binary', 'scene.glb'), 'auto');
    assert.equal(getDefaultModelUpAxis('image/png', 'photo.png'), null);
    assert.equal(resolveModelUpAxis('model/gltf-binary', 'scene.glb', 'auto'), 'y-up');
    assert.equal(resolveModelUpAxis('model/fbx', 'rig.fbx', 'auto'), 'y-up');
    assert.equal(resolveModelUpAxis('model/obj', 'mesh.obj', 'auto'), 'z-up');
    assert.equal(resolveModelUpAxis('model/obj', 'renamed.glb', 'auto'), 'z-up');
    assert.equal(resolveModelUpAxis('model/obj', 'renamed', 'auto'), 'z-up');
    assert.equal(resolveModelUpAxis('model/gltf-binary', 'renamed.obj', 'auto'), 'y-up');
    assert.equal(resolveModelUpAxis('model/stl', 'part.stl', 'auto'), 'z-up');
    assert.equal(resolveModelUpAxis('model/ply', 'scan.ply', 'auto'), 'z-up');
    assert.equal(resolveModelUpAxis('model/obj', 'mesh.obj', 'y-up'), 'y-up');
    assert.equal(normalizeModelUpAxis('not-real'), 'auto');

    assert.equal(getModelOrientationCorrection('model/obj', 'mesh.obj', undefined), null);
    assert.deepEqual(getModelOrientationCorrection('model/obj', 'mesh.obj', 'auto'), {
        x: -Math.PI / 2,
        y: 0,
        z: 0
    });
    assert.deepEqual(getModelOrientationCorrection('model/gltf-binary', 'scene.glb', 'auto'), {
        x: 0,
        y: 0,
        z: 0
    });
    assert.equal(getPortableModelUpAxis(
        'model/gltf-binary', 'legacy.glb', undefined, { x: -Math.PI / 2, y: 0, z: 0 }
    ), 'z-up');
    assert.equal(getPortableModelUpAxis(
        'model/obj', 'legacy.obj', undefined, { x: 0, y: 0, z: 0 }
    ), 'y-up');
});

test('model orientation changes only the hidden asset group', () => {
    const entity = {
        data: { name: 'mesh.obj', mimeType: 'model/obj', modelUpAxis: 'auto' },
        rotation: new THREE.Euler(0, 0, 0),
        modelGroup: new THREE.Group()
    };

    applyModelOrientationToEntity(entity);
    assert.equal(entity.modelGroup.rotation.x, -Math.PI / 2);
    assert.deepEqual(entity.rotation.toArray().slice(0, 3), [0, 0, 0]);

    entity.data.modelUpAxis = 'y-up';
    applyModelOrientationToEntity(entity);
    assert.equal(entity.modelGroup.rotation.x, 0);
    assert.deepEqual(entity.rotation.toArray().slice(0, 3), [0, 0, 0]);

    delete entity.data.modelUpAxis;
    applyModelOrientationToEntity(entity);
    assert.equal(entity.modelGroup.rotation.x, 0, 'legacy models receive no hidden correction');
});

test('new direct model imports use Auto while world rotation remains zero', async () => {
    let spawnedData = null;
    const manager = new FileManager({
        modules: {
            get(id) {
                if (id === 'core.entities') {
                    return { api: { spawn: async (_type, data) => (spawnedData = data) } };
                }
                if (id === 'core.users') {
                    return { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } };
                }
                return null;
            }
        }
    });
    manager._storeFileBlob = async () => 'a'.repeat(64);
    const file = {
        name: 'mesh.obj',
        type: 'model/obj',
        size: 12,
        lastModified: 123
    };

    manager.bobImportedFiles = false;
    await manager.spawnFileEntity(file, { x: 1, y: 2, z: 3 });
    assert.equal(spawnedData.bob, false);
    assert.equal(spawnedData.modelUpAxis, 'auto');
    assert.equal(Object.prototype.hasOwnProperty.call(spawnedData, 'rotation'), false);
});

test('expanded folders preserve shared toggles, model axes, and playback metadata', async () => {
    const spawned = [];
    const directory = Object.create(DirectoryEntity.prototype);
    directory.id = 'folder-1';
    directory.data = { owner: 'owner' };
    directory.position = new THREE.Vector3();
    directory.rotation = new THREE.Euler(0, 0.5, 0);
    directory.scale = new THREE.Vector3(1, 1, 1);
    directory.children = [
        {
            cid: 'new',
            name: 'new.obj',
            displayLabel: 'Hero Mesh',
            mimeType: 'model/obj',
            modelUpAxis: 'auto',
            animate: true,
            rotate: true,
            bob: false,
            showNameTag: false,
            showModel: false
        },
        { cid: 'legacy', name: 'old.obj', mimeType: 'model/obj' },
        {
            cid: 'video',
            name: 'trailer.mp4',
            mimeType: 'video/mp4',
            autoplay: true,
            loopAnimation: true,
            playbackRate: 1.5,
            presentationEpoch: 1_234,
            volume: 0.6,
            showBezel: true,
            movementLocked: true
        }
    ];
    directory.childEntities = [];
    directory.grid = {
        modules: {
            get: () => ({
                api: {
                    spawn: async (type, data) => {
                        spawned.push({ type, data });
                        return { id: `spawned-${spawned.length}` };
                    }
                }
            })
        }
    };

    await directory.spawnChildren();
    assert.equal(spawned[0].data.modelUpAxis, 'auto');
    assert.equal(spawned[0].data.displayLabel, 'Hero Mesh');
    assert.equal(spawned[0].data.animate, true);
    assert.equal(spawned[0].data.rotate, true);
    assert.equal(spawned[0].data.bob, false);
    assert.equal(spawned[0].data.showNameTag, false);
    assert.equal(spawned[0].data.showModel, false);
    assert.ok(Math.abs(spawned[0].data.rotation.y - 0.5) < 1e-9,
        'a child stands square on the shelf instead of turning to the camera');
    assert.equal(spawned[1].data.modelUpAxis, 'auto');
    assert.equal(directory.children[1].modelUpAxis, 'auto');
    assert.equal(spawned[2].data.autoplay, true);
    assert.equal(spawned[2].data.loopAnimation, true);
    assert.equal(spawned[2].data.playbackRate, 1.5);
    assert.equal(spawned[2].data.presentationEpoch, 1_234);
    assert.equal(spawned[2].data.volume, 0.6);
    assert.equal(spawned[2].data.showBezel, true);
    assert.equal(spawned[2].data.movementLocked, true);
});

test('expanded folders stage their platform above and behind the folder below', async () => {
    const spawned = [];
    const directory = Object.create(DirectoryEntity.prototype);
    directory.id = 'folder-1';
    directory.data = { owner: 'owner' };
    directory.position = new THREE.Vector3(10, 20, 30);
    directory.rotation = new THREE.Euler();
    directory.scale = new THREE.Vector3(1, 1, 1);
    directory.children = [{
        cid: 'nested',
        name: 'Nested',
        isDirectory: true,
        children: []
    }];
    directory.childEntities = [];
    directory.childContainer = new THREE.Group();
    directory.platform = null;
    directory.platformGrid = null;
    directory._emit = () => {};
    directory.grid = {
        modules: {
            get: () => ({
                api: {
                    spawn: async (type, data) => {
                        spawned.push({ type, data });
                        return { id: `spawned-${spawned.length}` };
                    }
                }
            })
        }
    };

    await directory.expand();

    assert.deepEqual(directory.platform.position.toArray(), [0, 0.35, -0.9]);
    assert.deepEqual(directory.platformGrid.position.toArray(), [0, 0.38, -0.9]);
    assert.equal(spawned[0].data.position.x, 10);
    assert.ok(Math.abs(spawned[0].data.position.y - 20.95) < 1e-9);
    assert.equal(spawned[0].data.position.z, 29.1);

    directory._disposePlatform();
});

test('inventory capture converts a pure legacy world correction into portable metadata', () => {
    const inventory = Object.create(InventoryManager.prototype);
    const meta = inventory.metaFromEntity({
        id: 'legacy-model',
        type: 'core:file',
        data: {
            name: 'legacy.glb',
            mimeType: 'model/gltf-binary',
            size: 10,
            hash: 'a'.repeat(64)
        },
        rotation: new THREE.Euler(-Math.PI / 2, 0, 0)
    });
    assert.equal(meta.modelUpAxis, 'z-up');
});

test('inventory capture preserves non-default GIF speed and bezel settings', () => {
    const inventory = Object.create(InventoryManager.prototype);
    const meta = inventory.metaFromEntity({
        id: 'styled-gif',
        type: 'core:file',
        data: {
            name: 'animation.gif',
            mimeType: 'image/gif',
            size: 10,
            animationSpeed: 2,
            showBezel: true,
            hash: 'b'.repeat(64)
        },
        rotation: new THREE.Euler()
    });
    assert.equal(meta.animationSpeed, 2);
    assert.equal(meta.showBezel, true);
});

test('inventory capture normalizes a world folder colour into portable hex', () => {
    const inventory = Object.create(InventoryManager.prototype);
    const tinted = inventory.metaFromEntity({
        id: 'tinted-folder',
        type: 'core:directory',
        data: { name: 'Reference', origin: 'grid', color: 0x22c55e, children: [] },
        rotation: new THREE.Euler()
    });
    assert.equal(tinted.color, '#22c55e',
        'world folders keep a numeric hex; the inventory keeps #RRGGBB');

    const plain = inventory.metaFromEntity({
        id: 'plain-folder',
        type: 'core:directory',
        data: { name: 'Plain', origin: 'grid', children: [] },
        rotation: new THREE.Euler()
    });
    assert.equal('color' in plain, false,
        'an untinted folder stays on its origin default rather than freezing one');
});

test('a stored folder answers Properties and keeps a custom colour through placement', async () => {
    const spawned = [];
    const saves = [];
    const modules = new Map([
        ['core.entities', {
            api: {
                get: () => null,
                remove: () => {},
                spawn: async (type, data) => {
                    const entity = { id: `placed-${spawned.length + 1}`, type, data };
                    spawned.push(entity);
                    return entity;
                }
            }
        }],
        ['core.files', { api: { prepareManifestForCurrentSpace: async (meta) => meta } }],
        ['core.permissions', { api: { can: () => true } }],
        ['core.spaces', {
            api: {
                getActiveLayer: () => 0,
                getContext: () => ({ type: 'personal' }),
                commitEntityTransform: () => {}
            }
        }],
        ['core.storage', { api: { saveFile: async (name, body) => { saves.push(body); return true; } } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } }],
        ['core.ui', { api: { showNotification: () => {} } }]
    ]);
    const inventory = new InventoryManager({
        modules: { get: (id) => modules.get(id), emit: () => {} }
    });

    const folder = await inventory.createFolder('Reference', []);
    const descriptor = inventory.getSpawnDescriptor(folder.cid, []);
    assert.equal(descriptor?.type, 'core:directory',
        'folders describe themselves so the Properties window can open on them');
    assert.equal(descriptor.name, 'Reference');

    assert.equal(await inventory.setFolderColor(folder.cid, [], '#22C55E'), true);
    assert.equal(inventory.items[0].color, '#22c55e', 'colours are stored lower-case');
    assert.equal(await inventory.setFolderColor(folder.cid, [], 'not-a-colour'), false);
    assert.equal(inventory.items[0].color, '#22c55e', 'an unreadable value changes nothing');
    assert.equal(saves.at(-1).items[0].color, '#22c55e', 'the colour is persisted, not memory-only');

    await inventory.setSpawnDefaults(folder.cid, [], { data: { movementLocked: true } });
    await inventory.placeInWorld([folder.cid], [], { x: 0, y: 1, z: 0 }, { keep: true });
    assert.equal(spawned[0].type, 'core:directory');
    assert.equal(spawned[0].data.color, '#22c55e',
        'the custom colour travels with the folder into the world');
    assert.equal(spawned[0].data.movementLocked, true,
        'folders honour their spawn defaults like stored files do');

    assert.equal(await inventory.setFolderColor(folder.cid, [], null), true);
    assert.equal('color' in inventory.items[0], false);
    await inventory.placeInWorld([folder.cid], [], { x: 0, y: 1, z: 0 }, { keep: true });
    assert.equal(spawned[1].data.color, undefined,
        'clearing the colour returns the folder to its origin default');

    const file = { cid: 'file-1', name: 'notes.txt', size: 4, isDirectory: false };
    await inventory.addItems([file], []);
    assert.equal(await inventory.setFolderColor('file-1', [], '#ef4444'), false,
        'only folders take a folder colour');
    assert.equal(inventory.getSpawnDescriptor('file-1', [])?.type, 'core:file');
});

test('inventory capture and placement round-trip video autoplay', async () => {
    const entities = new Map();
    const spawned = [];
    const commits = [];
    const permissionChecks = [];
    const notifications = [];
    let allowDuplicate = false;
    const source = {
        id: 'autoplay-source',
        type: 'core:file',
        data: {
            name: 'trailer.mp4',
            mimeType: 'video/mp4',
            size: 42,
            hash: 'c'.repeat(64),
            autoplay: true,
            loopAnimation: true,
            volume: 0.4,
            showBezel: true,
            movementLocked: true,
            selectionSurface: true,
            childId: 'stable-world-child',
            owner: 'owner'
        },
        position: new THREE.Vector3(1, 2, 3),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    entities.set(source.id, source);

    const modules = new Map([
        ['core.entities', {
            api: {
                get: (id) => entities.get(id),
                remove: (id) => entities.delete(id),
                spawn: async (type, data) => {
                    const entity = { id: `placed-${spawned.length + 1}`, type, data };
                    spawned.push(entity);
                    entities.set(entity.id, entity);
                    return entity;
                }
            }
        }],
        ['core.files', {
            api: {
                prepareManifestForCurrentSpace: async (meta) => meta,
                hasBlobFor: async () => true
            }
        }],
        ['core.permissions', { api: { can: (action) => {
            permissionChecks.push(action);
            return action !== 'entity:duplicate' || allowDuplicate;
        } } }],
        ['core.spaces', {
            api: {
                getActiveLayer: () => 0,
                getContext: () => ({ type: 'personal' }),
                commitEntityTransform: (id) => commits.push(id)
            }
        }],
        ['core.storage', { api: { saveFile: async () => true } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } }],
        ['core.ui', { api: { showNotification: (message) => notifications.push(message) } }]
    ]);
    const inventory = new InventoryManager({
        modules: {
            get: (id) => modules.get(id),
            emit: () => {}
        }
    });

    const deniedCopy = await inventory.captureEntities([source.id], [], { keep: true });
    assert.equal(deniedCopy, null);
    assert.equal(entities.has(source.id), true);
    assert.equal(inventory.items.length, 0);

    allowDuplicate = true;
    const copied = await inventory.captureEntities([source.id], [], { keep: true });
    assert.equal(copied.captured, 1);
    assert.equal(entities.has(source.id), true,
        'copying into Inventory keeps the live world source');
    assert.equal(inventory.items.length, 1);
    assert.notEqual(inventory.items[0].cid, source.data.childId,
        'a copied record gets an independent Inventory identity');
    assert.deepEqual(permissionChecks, ['entity:duplicate', 'entity:duplicate']);
    assert.equal(notifications.at(-1), 'Copied 1 item to Inventory');
    await copied.undo();
    assert.equal(inventory.items.length, 0);
    assert.equal(entities.has(source.id), true);
    await copied.redo();
    assert.equal(inventory.items.length, 1);
    assert.equal(entities.has(source.id), true);
    const copiedAgain = await inventory.captureEntities([source.id], [], { keep: true });
    assert.equal(inventory.items.length, 2);
    assert.equal(new Set(inventory.items.map((item) => item.cid)).size, 2,
        'repeated copies remain independently addressable');
    await copiedAgain.undo();
    assert.equal(inventory.items.length, 1,
        'undoing the second copy leaves the first record intact');
    await copied.undo();

    const capture = await inventory.captureEntities([source.id]);
    assert.equal(capture.captured, 1);
    assert.deepEqual(permissionChecks,
        ['entity:duplicate', 'entity:duplicate', 'entity:duplicate', 'entity:modify']);
    assert.equal(entities.has(source.id), false);
    assert.equal(inventory.items[0].autoplay, true);
    assert.equal(inventory.items[0].movementLocked, true);
    assert.equal(inventory.items[0].selectionSurface, true);

    await inventory.setSpawnDefaults(inventory.items[0].cid, [], {
        transform: {
            position: { x: 20 },
            rotation: { y: 0.5 },
            scale: { z: 2 }
        },
        data: {
            autoplay: false,
            visible: false,
            mutationAccess: { mode: 'specific', users: ['collaborator'] },
            components: [{
                id: 'spawn-note',
                type: 'text-sign',
                version: 1,
                enabled: true,
                properties: { text: 'Inventory default' }
            }]
        }
    });

    const placed = await inventory.placeInWorld(
        [inventory.items[0].cid], [], { x: 4, y: 5, z: 6 });
    assert.equal(placed.length, 1);
    assert.equal(spawned[0].data.autoplay, undefined);
    assert.equal(spawned[0].data.loopAnimation, true);
    assert.equal(spawned[0].data.volume, 0.4);
    assert.equal(spawned[0].data.showBezel, true);
    assert.equal(spawned[0].data.selectionSurface, true);
    assert.equal(spawned[0].data.movementLocked, true);
    assert.equal(spawned[0].data.visible, false);
    assert.deepEqual(spawned[0].data.mutationAccess, {
        mode: 'specific', users: ['collaborator']
    });
    assert.equal(spawned[0].data.components[0].properties.text, 'Inventory default');
    assert.deepEqual(spawned[0].data.position, { x: 20, y: 5, z: 6 });
    assert.deepEqual(spawned[0].data.rotation, { x: 0, y: 0.5, z: 0 });
    assert.deepEqual(spawned[0].data.scale, { x: 1, y: 1, z: 2 });
    assert.deepEqual(commits, [spawned[0].id]);
    assert.equal(inventory.items.length, 0);
});

test('inventory round-trips module chips as inert records with object access policy', async () => {
    const entities = new Map();
    const spawned = [];
    const permissionChecks = [];
    const commits = [];
    const artifactHash = 'e'.repeat(64);
    const sourceText = 'globalThis.__inventoryModuleExecuted = true; export default {};';
    const mutationAccess = { mode: 'specific', users: ['collaborator'] };
    const refreshedCapability = { token: 'current-space-capability' };
    const source = {
        id: 'module-chip',
        type: 'core:module',
        data: {
            moduleId: 'ext.generated',
            name: 'Generated Module',
            moduleType: 'user',
            source: sourceText,
            version: '1.2.3',
            integrity: `sha256-${'f'.repeat(64)}`,
            artifact: { hash: artifactHash, review: 'required' },
            owner: 'owner',
            mutationAccess
        },
        position: new THREE.Vector3(1, 2, 3),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    entities.set(source.id, source);

    const modules = new Map([
        ['core.entities', { api: {
            get: (id) => entities.get(id),
            remove: (id) => entities.delete(id),
            spawn: async (type, data) => {
                const entity = { id: `placed-module-${spawned.length + 1}`, type, data };
                spawned.push(entity);
                entities.set(entity.id, entity);
                return entity;
            }
        } }],
        ['core.permissions', { api: {
            can: (action, options) => {
                permissionChecks.push({ action, options });
                return true;
            }
        } }],
        ['core.files', { api: {
            prepareManifestForCurrentSpace: async (artifact) => ({
                ...artifact,
                owner: 'owner',
                shareCapability: refreshedCapability
            })
        } }],
        ['core.spaces', { api: {
            getActiveLayer: () => 3,
            getContext: () => ({ type: 'personal' }),
            commitEntityTransform: (id) => commits.push(id)
        } }],
        ['core.storage', { api: { saveFile: async () => true } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } }],
        ['core.ui', { api: { showNotification: () => {} } }]
    ]);
    const inventory = new InventoryManager({
        modules: {
            get: (id) => modules.get(id),
            emit: () => {}
        }
    });

    const capture = await inventory.captureEntities([source.id]);
    assert.equal(capture.captured, 1);
    assert.equal(inventory.items[0].itemType, 'module');
    assert.equal(inventory.items[0].moduleId, 'ext.generated');
    assert.equal(inventory.items[0].source, sourceText);
    assert.equal(inventory.items[0].version, '1.2.3');
    assert.equal(inventory.items[0].integrity, `sha256-${'f'.repeat(64)}`);
    assert.equal(inventory.items[0].artifact.hash, artifactHash);
    assert.deepEqual(permissionChecks[0], {
        action: 'entity:modify',
        options: { layerId: 3, targetOwnerId: 'owner', targetAccess: mutationAccess }
    });
    assert.notEqual(inventory.items[0].mutationAccess, mutationAccess);

    const keep = inventory.collectHashes();
    assert.equal(keep.has(artifactHash), true);

    const placed = await inventory.placeInWorld(
        [inventory.items[0].cid], [], { x: 7, y: 1, z: -4 });
    assert.equal(placed.length, 1);
    assert.equal(spawned[0].type, 'core:module');
    assert.equal(spawned[0].data.moduleId, 'ext.generated');
    assert.equal(spawned[0].data.source, sourceText);
    assert.equal(spawned[0].data.integrity, `sha256-${'f'.repeat(64)}`);
    assert.deepEqual(spawned[0].data.artifact, {
        hash: artifactHash,
        review: 'required',
        owner: 'owner',
        shareCapability: refreshedCapability
    });
    assert.deepEqual(spawned[0].data.mutationAccess, mutationAccess);
    assert.deepEqual(spawned[0].data.position, { x: 7, y: 1, z: -4 });
    assert.deepEqual(commits, [spawned[0].id]);
    assert.equal(globalThis.__inventoryModuleExecuted, undefined,
        'placing a module chip must not evaluate its source');
    assert.equal(inventory.items.length, 0);
});

test('local storage placement spawns a persistent world copy without changing inventory', async () => {
    const spawned = [];
    const commits = [];
    const hash = 'd'.repeat(64);
    const modules = new Map([
        ['core.entities', { api: {
            async spawn(type, data) {
                spawned.push({ type, data });
                return { id: 'local-copy', type, data };
            }
        } }],
        ['core.files', { api: {
            async getLocalStorageStatus(requestedHash) {
                assert.equal(requestedHash, hash);
                return { available: true, storageKind: 'copy' };
            },
            async prepareManifestForCurrentSpace(manifest) {
                return { ...manifest, owner: 'local-user', shareCapability: { token: 'space-bound' } };
            },
            async hasBlobFor(requestedHash) {
                assert.equal(requestedHash, hash);
                return true;
            }
        } }],
        ['core.spaces', { api: {
            getContext: () => ({ type: 'personal' }),
            getActiveLayer: () => 0,
            commitEntityTransform: (id) => commits.push(id)
        } }],
        ['core.users', { api: {
            getCurrentUser: () => ({ publicKey: 'local-user' })
        } }],
        ['core.permissions', { api: { can: () => true } }]
    ]);
    const inventory = new InventoryManager({
        modules: { get: (id) => modules.get(id) || null }
    });
    const originalItems = inventory.items;
    const position = { x: 4, y: 1, z: -2 };

    const entity = await inventory.placeLocalFileInWorld({
        hash,
        name: 'photo.png',
        size: 42,
        mimeType: 'application/octet-stream',
        available: true
    }, position);

    assert.equal(entity.id, 'local-copy');
    assert.equal(inventory.items, originalItems);
    assert.deepEqual(inventory.items, []);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].type, 'core:file');
    assert.deepEqual(spawned[0].data.position, position);
    assert.equal(spawned[0].data.mimeType, 'image/png');
    assert.equal(spawned[0].data.hash, hash);
    assert.equal(spawned[0].data.owner, 'local-user');
    assert.deepEqual(spawned[0].data.shareCapability, { token: 'space-bound' });
    assert.deepEqual(commits, ['local-copy']);
});

test('a multi-row local storage placement fans copies out and skips missing bytes', async () => {
    const spawned = [];
    const available = new Set(['a'.repeat(64), 'b'.repeat(64)]);
    const modules = new Map([
        ['core.entities', { api: {
            async spawn(type, data) {
                spawned.push({ type, data });
                return { id: `copy-${spawned.length}`, type, data };
            }
        } }],
        ['core.files', { api: {
            async getLocalStorageStatus(hash) {
                return { available: available.has(hash), storageKind: 'copy' };
            },
            async prepareManifestForCurrentSpace(manifest) {
                return manifest;
            }
        } }],
        ['core.spaces', { api: {
            getContext: () => ({ type: 'personal' }),
            getActiveLayer: () => 0,
            commitEntityTransform: () => {}
        } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'local-user' }) } }],
        ['core.permissions', { api: { can: () => true } }],
        ['core.ui', { api: { showNotification: () => {} } }]
    ]);
    const inventory = new InventoryManager({
        modules: { get: (id) => modules.get(id) || null }
    });

    const rows = ['a', 'b', 'c'].map((letter) => ({
        hash: letter.repeat(64),
        name: `${letter}.png`,
        size: 42,
        mimeType: 'image/png',
        available: true
    }));
    const placed = await inventory.placeLocalFilesInWorld(rows, { x: 0, y: 1, z: 0 });

    assert.equal(placed.length, 2, 'the row whose bytes are gone is skipped, not fatal');
    assert.deepEqual(spawned.map((entry) => entry.data.name), ['a.png', 'b.png']);
    assert.deepEqual(
        spawned.map((entry) => entry.data.position),
        [{ x: 0, y: 1, z: 0 }, { x: 1.2, y: 1, z: 0 }],
        'copies fan out instead of stacking on one point'
    );
    assert.deepEqual(inventory.items, [],
        'placing catalog rows never mutates stored inventory');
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

test('world image preview dimensions cap decoded GPU textures while preserving aspect ratio', () => {
    assert.deepEqual(
        constrainImagePreviewDimensions(6000, 4000),
        { width: WORLD_IMAGE_PREVIEW_MAX_DIMENSION, height: 1365 }
    );
    assert.deepEqual(
        constrainImagePreviewDimensions(640, 480),
        { width: 640, height: 480 }
    );
    assert.deepEqual(
        constrainImagePreviewDimensions(4000, 2000, 1024),
        { width: 1024, height: 512 }
    );
});

test('restored static WebP previews inspect stored bytes instead of uploading every frame', async () => {
    const originalLoad = THREE.TextureLoader.prototype.load;
    let ensureCalls = 0;
    const files = { api: {
        getAuthoritativeFileSize: async () => 21,
        getFileBlob: () => null,
        hasBlobFor: async () => true,
        getBlobUrl: () => '/api/storage/blob/static-webp',
        ensureBlob: async () => {
            ensureCalls++;
            return webp({ animated: false });
        }
    } };
    THREE.TextureLoader.prototype.load = (_url, onLoad) => {
        const texture = new THREE.Texture();
        texture.image = { naturalWidth: 640, naturalHeight: 480 };
        queueMicrotask(() => onLoad(texture));
        return texture;
    };

    const entity = Object.create(FileEntity.prototype);
    entity.id = 'static-webp';
    entity.data = {
        name: 'photo.webp',
        mimeType: 'image/webp',
        hash: 'a'.repeat(64),
        size: 21
    };
    entity.grid = { modules: { get: (id) => id === 'core.files' ? files : null } };
    entity.imagePlane = {
        material: { map: null, color: new THREE.Color(), needsUpdate: false }
    };
    entity._destroyed = false;
    entity._previewLoaded = false;
    entity._previewLoading = false;
    entity._fitImagePlane = () => {};
    entity._makeLowResTexture = () => null;
    entity.applyImageHidden = () => {};
    try {
        await entity._loadImagePreview();
        assert.equal(ensureCalls, 1);
        assert.equal(entity._previewLoaded, true);
        assert.equal(entity._previewNeedsFrameUpdates, false);
    } finally {
        entity._disposeImagePreview();
        THREE.TextureLoader.prototype.load = originalLoad;
    }
});

test('animated world image canvases use the lower frame-upload resolution cap', async () => {
    const previousDocument = globalThis.document;
    const previousDecoder = globalThis.ImageDecoder;
    const draws = [];
    const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({
            drawImage: (...args) => draws.push(args)
        })
    };
    globalThis.document = { createElement: () => canvas };
    globalThis.ImageDecoder = undefined;

    const entity = Object.create(FileEntity.prototype);
    entity.id = 'animated-preview';
    entity.data = { name: 'animation.webp', mimeType: 'image/webp' };
    entity.grid = { modules: { get: () => null } };
    entity._destroyed = false;
    const image = { naturalWidth: 8000, naturalHeight: 4000, isConnected: false };
    let texture = null;
    try {
        texture = await entity._createAnimatedWorldTexture(image, webp({ animated: true }));
        assert.equal(canvas.width, WORLD_ANIMATED_IMAGE_PREVIEW_MAX_DIMENSION);
        assert.equal(canvas.height, WORLD_ANIMATED_IMAGE_PREVIEW_MAX_DIMENSION / 2);
        assert.deepEqual(draws[0].slice(1), [
            0,
            0,
            WORLD_ANIMATED_IMAGE_PREVIEW_MAX_DIMENSION,
            WORLD_ANIMATED_IMAGE_PREVIEW_MAX_DIMENSION / 2
        ]);
        assert.equal(entity._animatedImageSource, image);
    } finally {
        texture?.dispose();
        globalThis.document = previousDocument;
        globalThis.ImageDecoder = previousDecoder;
    }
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

test('world GIF previews copy live decoder frames into their canvas texture', () => {
    const texture = new THREE.Texture();
    let draws = 0;
    const entity = Object.create(FileEntity.prototype);
    entity.data = {};
    entity.mesh = { visible: true };
    entity.imagePlane = { visible: true, material: { map: texture } };
    entity._previewTexture = texture;
    entity._previewNeedsFrameUpdates = true;
    entity._destroyed = false;
    entity._animatedImageSource = {};
    entity._animatedImageCanvas = { width: 20, height: 10 };
    entity._animatedImageContext = { drawImage: () => { draws++; } };
    entity._animatedImageElapsed = 0;

    const initialVersion = texture.version;
    entity._updateAnimatedImageTexture(1 / 60);
    assert.equal(draws, 0, 'canvas copies are capped at 30 fps');
    entity._updateAnimatedImageTexture(1 / 60);
    assert.equal(draws, 1);
    assert.equal(texture.version, initialVersion + 1);
});

test('world GIF preview scheduling advances decoded frames and respects looping', () => {
    const texture = new THREE.Texture();
    const decoded = [];
    const entity = Object.create(FileEntity.prototype);
    entity.data = { loopAnimation: true };
    entity.mesh = { visible: true };
    entity.imagePlane = { visible: true, material: { map: texture } };
    entity._previewTexture = texture;
    entity._previewNeedsFrameUpdates = true;
    entity._destroyed = false;
    entity._animatedImageDecoder = {};
    entity._animatedImageDecodePending = false;
    entity._animatedImageFrameCount = 2;
    entity._animatedImageFrameIndex = 1;
    entity._animatedImageFrameDuration = 0.1;
    entity._animatedImageElapsed = 0;
    entity._decodeAnimatedImageFrame = (frame) => decoded.push(frame);

    entity._updateAnimatedImageTexture(0.05);
    assert.deepEqual(decoded, []);
    entity._updateAnimatedImageTexture(0.05);
    assert.deepEqual(decoded, [0], 'looping wraps the final frame to the first');

    entity.data.loopAnimation = false;
    entity._animatedImageFrameIndex = 1;
    entity._animatedImageElapsed = 0;
    entity._updateAnimatedImageTexture(0.1);
    assert.deepEqual(decoded, [0], 'single-pass GIFs stop on their final frame');
});

test('world GIF preview scheduling scales authored frame durations by playback speed', () => {
    const texture = new THREE.Texture();
    const decoded = [];
    const entity = Object.create(FileEntity.prototype);
    entity.data = { loopAnimation: true, animationSpeed: 2 };
    entity.mesh = { visible: true };
    entity.imagePlane = { visible: true, material: { map: texture } };
    entity._previewTexture = texture;
    entity._previewNeedsFrameUpdates = true;
    entity._destroyed = false;
    entity._animatedImageDecoder = {};
    entity._animatedImageDecodePending = false;
    entity._animatedImageFrameCount = 2;
    entity._animatedImageFrameIndex = 0;
    entity._animatedImageFrameDuration = 0.1;
    entity._animatedImageElapsed = 0;
    entity._decodeAnimatedImageFrame = (frame) => decoded.push(frame);

    entity._updateAnimatedImageTexture(0.025);
    assert.deepEqual(decoded, []);
    entity._updateAnimatedImageTexture(0.025);
    assert.deepEqual(decoded, [1], '2x speed reaches a 100ms frame after 50ms');
});

test('bezel-free image and video surfaces remain double-sided', () => {
    for (const surfaceKey of ['imagePlane', 'screenMesh']) {
        const entity = Object.create(FileEntity.prototype);
        entity.data = { showBezel: false };
        entity.bezelMesh = { visible: true };
        entity[surfaceKey] = { material: { side: THREE.FrontSide } };

        entity.applyBezelVisibility();
        assert.equal(entity.bezelMesh.visible, false);
        assert.equal(entity[surfaceKey].material.side, THREE.DoubleSide);

        entity.data.showBezel = true;
        entity.applyBezelVisibility();
        assert.equal(entity.bezelMesh.visible, true);
    }

    const legacy = Object.create(FileEntity.prototype);
    legacy.data = { showBezel: false };
    const group = new THREE.Group();
    const oldFrame = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 0.1));
    legacy.imagePlane = new THREE.Mesh(
        new THREE.PlaneGeometry(1, 1),
        new THREE.MeshBasicMaterial({ side: THREE.FrontSide })
    );
    group.add(oldFrame, legacy.imagePlane);
    legacy.applyBezelVisibility();
    assert.equal(legacy.bezelMesh, oldFrame, 'hot reload recovers an existing untagged frame');
    assert.equal(oldFrame.visible, false);
});

test('image and video bezels default off unless explicitly enabled', () => {
    const entity = Object.create(FileEntity.prototype);
    entity.data = { name: 'photo.png', mimeType: 'image/png' };

    assert.equal(entity.bezelVisible(), false);
    entity.data.showBezel = true;
    assert.equal(entity.bezelVisible(), true);
});

test('new image meshes stand upright at zero entity rotation', () => {
    const entity = Object.create(FileEntity.prototype);
    entity.data = { name: 'photo.png', mimeType: 'image/png', showBezel: true };
    entity.grid = null;

    const group = entity.createImageMesh();
    group.updateMatrixWorld(true);

    assert.deepEqual(entity.bezelMesh.geometry.parameters, {
        width: 0.65,
        height: 0.5,
        depth: 0.05,
        widthSegments: 1,
        heightSegments: 1,
        depthSegments: 1
    });
    assert.equal(entity.imagePlane.rotation.x, 0);
    assert.equal(entity.imagePlane.position.y, 0);
    assert.equal(entity.imagePlane.position.z, 0.03);
    assert.equal(entity.imagePlane.material.forceSinglePass, true);
    assert.equal(entity.imagePlane.material.depthWrite, true);
    assert.equal(entity.imagePlane.material.alphaTest, 0.001);
    assert.equal(entity.imagePlane.renderOrder, WORLD_IMAGE_RENDER_ORDER);
    assert.ok(entity.imagePlane.renderOrder < 0,
        'visible image pixels populate depth before ordinary transparent effects');

    const normal = new THREE.Vector3(0, 0, 1)
        .applyQuaternion(entity.imagePlane.getWorldQuaternion(new THREE.Quaternion()));
    assert.ok(normal.distanceTo(new THREE.Vector3(0, 0, 1)) < 1e-12);
});

test('new PDF meshes stand upright at zero entity rotation', async () => {
    const entity = Object.create(FileEntity.prototype);
    entity.data = { name: 'document.pdf', mimeType: 'application/pdf' };

    const group = await entity.createMeshForType('application/pdf');
    group.updateMatrixWorld(true);
    const slab = group.children[0];
    const header = group.children[1];

    assert.equal(slab.geometry.parameters.width, 0.5);
    assert.equal(slab.geometry.parameters.height, 0.7);
    assert.equal(slab.geometry.parameters.depth, 0.02);
    assert.deepEqual(header.position.toArray(), [0, 0.28, 0.015]);
});

test('inventory drag-outs spawn three metres in front of the camera', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(2, 4, 6);
    camera.lookAt(-1, 1, 0);
    camera.updateMatrixWorld(true);
    const manager = new InventoryManager({
        modules: { get: (id) => id === 'core.scene' ? { camera } : null }
    });
    const expected = camera.position.clone().addScaledVector(
        camera.getWorldDirection(new THREE.Vector3()),
        3
    );

    assert.deepEqual(manager.dropPosition(0, 0), {
        x: expected.x,
        y: Math.max(expected.y, 0.5),
        z: expected.z
    });
    assert.deepEqual(manager.dropPosition(9999, -9999), manager.dropPosition(0, 0));
});

test('inventory drag-outs prefer the viewer-local scene placement pose', () => {
    const manager = new InventoryManager({
        modules: { get: () => ({
            camera: { position: { x: -40, y: 80, z: 90 } },
            api: { getPlacementPose: () => ({
                position: { x: 11, y: 1, z: -2 }
            }) }
        }) }
    });

    assert.deepEqual(manager.dropPosition(0, 0), { x: 11, y: 1, z: -2 });
});

test('hot reload refreshes the complete GIF preview lifecycle surface', () => {
    const stale = () => {};
    const entity = {
        type: 'core:file',
        data: { name: 'animation.gif', mimeType: 'image/gif' },
        imagePlane: { material: { forceSinglePass: false } },
        _disposeImagePreview: stale,
        _updateAnimatedImageTexture: stale
    };

    assert.equal(refreshAnimationLoopBehavior(entity), true);
    assert.equal(entity._disposeImagePreview, FileEntity.prototype._disposeImagePreview);
    assert.equal(entity._updateAnimatedImageTexture, FileEntity.prototype._updateAnimatedImageTexture);
    assert.equal(entity._createAnimatedWorldTexture, FileEntity.prototype._createAnimatedWorldTexture);
    assert.equal(entity._decodeAnimatedImageFrame, FileEntity.prototype._decodeAnimatedImageFrame);
    assert.equal(entity.animationSpeed, FileEntity.prototype.animationSpeed);
    assert.equal(entity.applyBezelVisibility, FileEntity.prototype.applyBezelVisibility);
    assert.equal(entity.imagePlane.material.forceSinglePass, true);
    assert.equal(entity.data.loopAnimation, false);
    assert.equal(entity.data.animationSpeed, 1);
    assert.equal(entity.data.showBezel, false);
});

test('video playback volume updates and commits the shared spatial level', () => {
    const applied = [];
    const commits = [];
    const entity = Object.create(FileEntity.prototype);
    entity.id = 'video-volume';
    entity.data = { volume: 1 };
    entity._media = { audioNode: { setVolume: (volume) => applied.push(volume) } };
    entity.grid = {
        modules: {
            get: (id) => id === 'core.spaces'
                ? { api: { commitEntityTransform: (entityId) => commits.push(entityId) } }
                : null
        }
    };

    entity.setGlobalPlaybackVolume(0.25, { commit: true });
    assert.equal(entity.globalPlaybackVolume(), 0.25);
    assert.deepEqual(applied, [0.25]);
    assert.equal(entity.data.volume, 0.25);
    assert.deepEqual(commits, [entity.id]);
});

test('video loop preference applies to existing and future media elements', () => {
    const entity = Object.create(FileEntity.prototype);
    entity.data = { name: 'clip.mp4', mimeType: 'video/mp4', loopAnimation: true };
    entity.mediaKind = 'video';
    entity._media = { el: { loop: false } };

    assert.equal(entity.supportsAnimationLoop(), true);
    assert.equal(entity.animationLoops(), true);
    entity.applyAnimationLoop();
    assert.equal(entity._media.el.loop, true);

    entity.data.loopAnimation = false;
    entity.applyAnimationLoop();
    assert.equal(entity._media.el.loop, false);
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

// Placement is the inverse of storing an item, and storing was already
// undoable. A drop that both spawns an object and empties an inventory slot
// has to put back both halves.
function makePlacementHarness() {
    const entities = new Map();
    const undoEntries = [];
    // Stands in for an entity:spawn hook that rewrites the id. The registry
    // enforces options.requiredId against the post-hook data, so the harness
    // has to as well for a requiredId test to mean anything.
    const hooks = { rewriteId: null };
    let nextId = 0;
    const modules = new Map([
        ['core.entities', {
            api: {
                get: (id) => entities.get(id) || null,
                remove: (id) => { entities.delete(id); },
                spawn: async (type, data, options = {}) => {
                    if (hooks.rewriteId) data = { ...data, id: hooks.rewriteId(data) };
                    if (options.requiredId && data?.id !== options.requiredId) return null;
                    const id = data?.id || `placed-${++nextId}`;
                    const entity = {
                        id,
                        type,
                        data: { ...data, id },
                        position: new THREE.Vector3(
                            data?.position?.x || 0, data?.position?.y || 0, data?.position?.z || 0),
                        rotation: new THREE.Euler(),
                        scale: new THREE.Vector3(1, 1, 1)
                    };
                    entities.set(id, entity);
                    return entity;
                }
            }
        }],
        ['core.files', { api: { prepareManifestForCurrentSpace: async (meta) => meta } }],
        ['core.permissions', { api: { can: () => true } }],
        ['core.spaces', {
            api: {
                getActiveLayer: () => 0,
                getContext: () => ({ type: 'personal' }),
                commitEntityTransform: () => {}
            }
        }],
        ['core.storage', { api: { saveFile: async () => true } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } }],
        ['core.ui', {
            api: {
                showNotification: () => {},
                registerUndo: (entry) => { undoEntries.push(entry); return true; }
            }
        }]
    ]);
    const inventory = new InventoryManager({
        modules: { get: (id) => modules.get(id), emit: () => {} }
    });
    return { inventory, entities, undoEntries, hooks };
}

test('placing inventory items in the world is one undo entry that restores both sides', async () => {
    const { inventory, entities, undoEntries } = makePlacementHarness();

    await inventory.addItems([
        { cid: 'note-a', name: 'A.txt', hash: 'a'.repeat(64), mimeType: 'text/plain' },
        { cid: 'note-b', name: 'B.txt', hash: 'b'.repeat(64), mimeType: 'text/plain' }
    ], []);
    assert.equal(inventory.items.length, 2);

    const placed = await inventory.placeInWorld(['note-a', 'note-b'], [], { x: 0, y: 1, z: 0 });
    assert.equal(placed.length, 2);
    assert.equal(inventory.items.length, 0, 'the records left the inventory');
    assert.equal(undoEntries.length, 1, 'a multi-item placement is one entry');
    assert.equal(undoEntries[0].label, 'place 2 items in world');

    const placedIds = placed.map((entity) => entity.id);
    await undoEntries[0].undo();
    assert.deepEqual(inventory.items.map((item) => item.cid), ['note-a', 'note-b'],
        'undo puts the records back in their original order');
    assert.equal(placedIds.some((id) => entities.has(id)), false,
        'and takes the spawned objects back out of the world');

    await undoEntries[0].redo();
    assert.equal(inventory.items.length, 0);
    assert.deepEqual(placed.map((entity) => entity.id).filter((id) => entities.has(id)), placedIds,
        'redo respawns under the original ids, so later history entries still resolve');
});

test('a kept placement records only the world half, and local files never touch the catalog', async () => {
    const { inventory, entities, undoEntries } = makePlacementHarness();

    await inventory.addItems([
        { cid: 'keeper', name: 'K.txt', hash: 'c'.repeat(64), mimeType: 'text/plain' }
    ], []);
    const [kept] = await inventory.placeInWorld(['keeper'], [], null, { keep: true });
    assert.equal(inventory.items.length, 1, 'a copy-out leaves the item stored');
    assert.equal(undoEntries.length, 1);

    await undoEntries[0].undo();
    assert.equal(entities.has(kept.id), false);
    assert.equal(inventory.items.length, 1,
        'undoing a copy-out must not duplicate the record it never removed');

    const spawnedFiles = await inventory.placeLocalFilesInWorld([
        { name: 'one.png', hash: 'd'.repeat(64), mimeType: 'image/png' },
        { name: 'two.png', hash: 'e'.repeat(64), mimeType: 'image/png' }
    ], { x: 0, y: 0, z: 0 });
    assert.equal(spawnedFiles.length, 2);
    assert.equal(undoEntries.length, 2, 'a multi-row catalog drag is one entry');
    assert.equal(undoEntries[1].label, 'place 2 local files in world');

    await undoEntries[1].undo();
    assert.equal(spawnedFiles.some((entity) => entities.has(entity.id)), false);
    assert.equal(inventory.items.length, 1, 'the catalog is not an inventory folder');
});

test('placement redo tracks the folder undo actually restored into', async () => {
    const { inventory, entities, undoEntries } = makePlacementHarness();

    const folder = await inventory.createFolder('Sources', []);
    await inventory.addItems([
        { cid: 'nested', name: 'N.txt', hash: 'f'.repeat(64), mimeType: 'text/plain' }
    ], [folder.cid]);

    const placed = await inventory.placeRecords([{ cid: 'nested', path: [folder.cid] }]);
    assert.equal(placed.length, 1);
    assert.equal(undoEntries.length, 1);
    assert.equal(undoEntries[0].label, 'place an item in world');

    // The source folder is gone by the time the placement is undone, so
    // restoreItems falls back to the root. Redo has to remove the record from
    // where it actually landed — removing from the dead path would silently do
    // nothing and leave the item in both the inventory and the world.
    await inventory.removeItems([folder.cid], []);
    await undoEntries[0].undo();
    assert.deepEqual(inventory.items.map((item) => item.cid), ['nested'],
        'the record comes back at the inventory root');

    await undoEntries[0].redo();
    assert.equal(inventory.items.length, 0, 'redo removes it from the root it was restored to');
    assert.equal(entities.has(placed[0].id), true);
});

test('a placement redo that cannot reclaim its id fails without stranding records', async () => {
    const { inventory, entities, undoEntries, hooks } = makePlacementHarness();

    await inventory.addItems([
        { cid: 'pinned-a', name: 'A.txt', hash: '1'.repeat(64), mimeType: 'text/plain' },
        { cid: 'pinned-b', name: 'B.txt', hash: '2'.repeat(64), mimeType: 'text/plain' }
    ], []);
    const placed = await inventory.placeInWorld(['pinned-a', 'pinned-b'], []);
    assert.equal(placed.length, 2);
    assert.equal(inventory.items.length, 0);

    await undoEntries[0].undo();
    assert.equal(inventory.items.length, 2);

    // A hook now rewrites the id, so the plan's snapshots can never be
    // reclaimed. Redo must not half-apply: the entry stays undone rather than
    // leaving a rewritten object behind while its record is gone.
    hooks.rewriteId = () => 'rewritten-by-a-hook';
    await assert.rejects(() => undoEntries[0].redo(), /original id/);
    assert.equal(inventory.items.length, 2,
        'the records stay in the inventory rather than vanishing with nothing to show for it');
    assert.equal(entities.size, 0, 'and no partially respawned object is left behind');

    // With the hook gone the same entry redoes cleanly, under the original ids.
    hooks.rewriteId = null;
    await undoEntries[0].redo();
    assert.equal(inventory.items.length, 0);
    assert.deepEqual(placed.map((entity) => entity.id).filter((id) => entities.has(id)),
        placed.map((entity) => entity.id));
});

test('Flatland image placement grid-aligns independently of the spatial flat preference', () => {
    const image = { name: 'photo.png', mimeType: 'application/octet-stream', position: { x: 3, y: 2, z: 4 } };
    for (const spawnFlat of [false, true]) {
        const placed = applyMediaSpawnOrientation(image, 'core:file', {
            viewMode: 'flatland', spawnFlat,
            getRotation: () => assert.fail('Flatland must not apply face-user yaw')
        });
        assert.deepEqual(placed.rotation, { x: -Math.PI / 2, y: 0, z: 0 });
        const restored = JSON.parse(JSON.stringify(placed));
        for (const viewMode of ['spatial', 'flatland']) {
            assert.equal(applyMediaSpawnOrientation(restored, 'core:file', { viewMode, spawnFlat }), restored);
        }
    }
    const authored = { ...image, rotation: { x: .1, y: .7, z: .3 } };
    assert.equal(applyMediaSpawnOrientation(authored, 'core:file', { viewMode: 'flatland' }), authored);
    assert.equal(applyMediaSpawnOrientation(image, 'core:file', { viewMode: 'spatial' }), image);
    for (const name of ['scan.pdf', 'clip.mp4', 'model.glb']) {
        const other = { name };
        assert.equal(applyMediaSpawnOrientation(other, 'core:file', { viewMode: 'flatland' }), other);
    }
    assert.equal(applyMediaSpawnOrientation(image, 'core:cube', { viewMode: 'flatland' }), image);
});


test('inventory import defaults apply only to unconfigured files and cloned folder children', async () => {
    const { inventory } = makePlacementHarness();
    inventory.grid.modules.get('core.files').api.shouldBobImportedFiles = () => false;
    const folder = { cid:'folder', name:'Folder', isDirectory:true, children:[
        { cid:'sub', name:'Sub', isDirectory:true, children:[
            { cid:'nested', name:'Nested.txt' }, { cid:'custom', name:'Custom.txt', bob:true }
        ] }
    ] };
    await inventory.addItems([folder, { cid:'file', name:'A.txt', hash:'a'.repeat(64), mimeType:'text/plain' }], []);
    const placed = await inventory.placeInWorld(['folder','file'], [], { x:0,y:1,z:0 }, { keep:true });
    assert.deepEqual(placed.map(e => e.data.bob), [false,false]);
    const sub = placed.find(e => e.type === 'core:directory').data.children[0];
    assert.equal(sub.bob,false);
    assert.deepEqual(sub.children.map(c => c.bob), [false,true]);
    assert.equal(inventory.items.find(item => item.cid === 'folder').children[0].bob, undefined);
});
