// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
    CORE_IMAGE_API_VERSION,
    CORE_IMAGE_DATA_SCHEMA,
    CORE_IMAGE_FORMAT,
    CORE_IMAGE_FORMAT_VERSION,
    CORE_IMAGE_MODULE_IDS
} from '../shared/core-image-contract.js';
import { createGzipCache } from '../server/compressed-assets.js';
import { computeCoreImageId } from '../server/core-images.js';
import { startServer } from '../server/server.js';

const PROXY = 'mac.tailnet.ts.net';
const script = (label) => `export const label = ${JSON.stringify(label)};\n`.repeat(400);

function request(port, pathname, { method = 'GET', headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const outgoing = http.request({
            hostname: '127.0.0.1', port, path: pathname, method,
            headers: { Host: PROXY, Origin: `https://${PROXY}`, ...headers }
        }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks)
            }));
        });
        outgoing.once('error', reject);
        outgoing.end(body ?? undefined);
    });
}

async function start(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-gzip-'));
    const staticDir = path.join(root, 'dist');
    await fs.mkdir(path.join(staticDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><title>grid</title>');
    await fs.writeFile(path.join(staticDir, 'assets/app.js'), script('app'));
    await fs.writeFile(path.join(staticDir, 'assets/worker.mjs'), script('worker'));
    await fs.writeFile(path.join(staticDir, 'assets/photo.png'), Buffer.alloc(4096, 7));
    await fs.writeFile(path.join(root, 'secret.js'), script('secret'));
    const previous = [process.env.GRID_TRUSTED_ORIGINS, process.env.GRID_DISABLE_P2P];
    process.env.GRID_TRUSTED_ORIGINS = `https://${PROXY}`;
    process.env.GRID_DISABLE_P2P = 'true';
    const started = await startServer(0, path.join(root, 'data'), staticDir, {
        coreImages: { logger: { log() {}, warn() {}, error() {} } }
    });
    t.after(async () => {
        for (const socket of started.wss.clients) socket.terminate();
        await new Promise((resolve) => started.wss.close(resolve));
        await new Promise((resolve) => started.server.close(resolve));
        for (const [index, name] of ['GRID_TRUSTED_ORIGINS', 'GRID_DISABLE_P2P'].entries()) {
            if (previous[index] === undefined) delete process.env[name];
            else process.env[name] = previous[index];
        }
        await fs.rm(root, { recursive: true, force: true });
    });
    return { port: started.port, staticDir, dataDir: path.join(root, 'data') };
}

const GZIP = { 'Accept-Encoding': 'gzip, deflate, br' };

test('a remote browser gets app files compressed, with the same bytes and type', async (t) => {
    const { port } = await start(t);
    for (const [file, label] of [['app.js', 'app'], ['worker.mjs', 'worker']]) {
        const plain = await request(port, `/assets/${file}`);
        const packed = await request(port, `/assets/${file}`, { headers: GZIP });
        assert.equal(plain.headers['content-encoding'], undefined);
        assert.equal(packed.headers['content-encoding'], 'gzip');
        assert.equal(packed.headers['content-type'], plain.headers['content-type']);
        assert.match(packed.headers['content-type'], /javascript/);
        assert.equal(Number(packed.headers['content-length']), packed.body.length);
        assert.ok(packed.body.length < plain.body.length / 4);
        assert.equal(zlib.gunzipSync(packed.body).toString(), script(label));
        assert.equal(plain.body.toString(), script(label));
        for (const answer of [plain, packed]) assert.match(answer.headers.vary, /Accept-Encoding/);
        assert.notEqual(packed.headers.etag, plain.headers.etag);

        const head = await request(port, `/assets/${file}`, { method: 'HEAD', headers: GZIP });
        assert.equal(head.headers['content-length'], packed.headers['content-length']);
        assert.equal(head.body.length, 0);
        const again = await request(port, `/assets/${file}`, {
            headers: { ...GZIP, 'If-None-Match': packed.headers.etag }
        });
        assert.equal(again.status, 304);
        assert.equal(again.body.length, 0);
    }
});

test('plain files stay plain when compression was not asked for or would not help', async (t) => {
    const { port } = await start(t);
    const cases = {
        'no Accept-Encoding': [`/assets/app.js`, {}],
        'gzip refused': [`/assets/app.js`, { 'Accept-Encoding': 'gzip;q=0, identity' }],
        'only another encoding': [`/assets/app.js`, { 'Accept-Encoding': 'br' }],
        'an image': [`/assets/photo.png`, GZIP],
        'this machine': [`/assets/app.js`, {
            ...GZIP, Host: `localhost:${port}`, Origin: `http://localhost:${port}`
        }]
    };
    for (const [name, [pathname, headers]] of Object.entries(cases)) {
        const answer = await request(port, pathname, { headers });
        assert.equal(answer.status, 200, name);
        assert.equal(answer.headers['content-encoding'], undefined, name);
    }
    const ranged = await request(port, '/assets/app.js', { headers: { ...GZIP, Range: 'bytes=0-9' } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers['content-encoding'], undefined);
    assert.equal(ranged.body.toString(), script('app').slice(0, 10));
});

test('compression never widens what the server hands out', async (t) => {
    const { port } = await start(t);
    const refused = await request(port, '/assets/app.js', {
        headers: { ...GZIP, Host: 'evil.test', Origin: 'https://evil.test' }
    });
    assert.equal(refused.status, 403);
    for (const pathname of ['/../secret.js', '/%2e%2e/secret.js', '/assets/..%2f..%2fsecret.js',
        '/assets/missing.js', '/%E0%A4%A.js']) {
        const answer = await request(port, pathname, { headers: GZIP });
        assert.ok(answer.status >= 400, pathname);
        assert.doesNotMatch(answer.body.toString(), /secret";/, pathname);
    }
});

test('a rebuilt file replaces its compressed copy', async (t) => {
    const { port, staticDir } = await start(t);
    await request(port, '/assets/app.js', { headers: GZIP });
    await fs.writeFile(path.join(staticDir, 'assets/app.js'), script('rebuilt'));
    const next = await request(port, '/assets/app.js', { headers: GZIP });
    assert.equal(zlib.gunzipSync(next.body).toString(), script('rebuilt'));
});

test('stored files keep exact lengths and byte ranges', async (t) => {
    const { port } = await start(t);
    const bytes = Buffer.from(script('stored'));
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const saved = await request(port, `/api/storage/blob/${hash}`, {
        method: 'POST', body: bytes,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length }
    });
    assert.equal(saved.status, 200, saved.body.toString());
    const whole = await request(port, `/api/storage/blob/${hash}`, { headers: GZIP });
    assert.equal(whole.headers['content-encoding'], undefined);
    assert.equal(Number(whole.headers['content-length']), bytes.length);
    const part = await request(port, `/api/storage/blob/${hash}`, {
        headers: { ...GZIP, Range: 'bytes=5-14' }
    });
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-encoding'], undefined);
    assert.deepEqual(part.body, bytes.subarray(5, 15));
});

test('a running core image is compressed from verified bytes and still refuses tampering', async (t) => {
    const { port, dataDir } = await start(t);
    const local = { Host: `localhost:${port}`, Origin: `http://localhost:${port}`,
        'Content-Type': 'application/json' };
    const post = async (route, body, method = 'POST') => {
        const answer = await request(port, `/api/core-images/${route}`, {
            method, headers: local, body: JSON.stringify(body)
        });
        assert.equal(answer.status, 200, answer.body.toString());
        return JSON.parse(answer.body);
    };
    const bytes = Buffer.from(script('image'));
    const manifest = {
        format: CORE_IMAGE_FORMAT, formatVersion: CORE_IMAGE_FORMAT_VERSION,
        version: '0.0.44', commit: 'gzip-test', channel: 'test',
        createdAt: '2026-12-28T12:00:00.000Z', requiresShell: '>=0.0.6 <0.1.0',
        coreApi: CORE_IMAGE_API_VERSION, dataSchema: CORE_IMAGE_DATA_SCHEMA,
        entry: 'entry.js', modules: [...CORE_IMAGE_MODULE_IDS],
        files: { 'entry.js': {
            sha256: `sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}`,
            size: bytes.length
        } }
    };
    manifest.imageId = computeCoreImageId(manifest);
    await post('developer-mode', { enabled: true }, 'PUT');
    await post('install', { artifact: {
        format: CORE_IMAGE_FORMAT, formatVersion: CORE_IMAGE_FORMAT_VERSION,
        manifest, files: { 'entry.js': bytes.toString('base64') }
    } });
    await post('activate', { imageId: manifest.imageId });
    await post('boot', {});

    const entry = `/api/core-images/active/${manifest.imageId}/entry.js`;
    const plain = await request(port, entry);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.deepEqual(plain.body, bytes);
    const packed = await request(port, entry, { headers: GZIP });
    assert.equal(packed.headers['content-encoding'], 'gzip');
    assert.equal(packed.headers['content-type'], plain.headers['content-type']);
    assert.equal(packed.headers['cache-control'], 'no-store');
    assert.equal(packed.headers['x-core-image-id'], manifest.imageId);
    assert.equal(Number(packed.headers['content-length']), packed.body.length);
    assert.deepEqual(zlib.gunzipSync(packed.body), bytes);
    const own = await request(port, entry, { headers: { ...GZIP, ...local } });
    assert.equal(own.headers['content-encoding'], undefined);

    // Same length, so only the hash can notice; a cached copy must not hide it.
    const found = (await fs.readdir(dataDir, { recursive: true }))
        .find((name) => name.endsWith(path.join(manifest.imageId, 'entry.js')));
    assert.ok(found, 'installed image file is on disk');
    await fs.writeFile(path.join(dataDir, found), Buffer.alloc(bytes.length, 32));
    for (const headers of [GZIP, {}]) {
        assert.equal((await request(port, entry, { headers })).status, 404);
    }
});

test('the compressed cache shares work, stays bounded, and retries failures', async () => {
    const noise = () => crypto.randomBytes(1000);
    const cache = createGzipCache({ maxBytes: 2500 });
    let loads = 0;
    const load = () => { loads++; return noise(); };
    const [first, second] = await Promise.all([cache.get('a', load), cache.get('a', load)]);
    assert.equal(loads, 1);
    assert.equal(first, second);
    await cache.get('b', noise);
    await cache.get('a', load); // most recently used again
    await cache.get('c', noise);
    assert.equal(cache.size, 2);
    await cache.get('a', load);
    assert.equal(loads, 1, 'the least recently used entry was the one dropped');

    await assert.rejects(cache.get('bad', () => { throw new Error('unreadable'); }), /unreadable/);
    assert.ok(await cache.get('bad', noise));
});
