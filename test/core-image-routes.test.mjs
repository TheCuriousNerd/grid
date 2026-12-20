// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    CORE_IMAGE_API_VERSION,
    CORE_IMAGE_DATA_SCHEMA,
    CORE_IMAGE_FORMAT,
    CORE_IMAGE_FORMAT_VERSION,
    CORE_IMAGE_MODULE_IDS
} from '../shared/core-image-contract.js';
import { computeCoreImageId } from '../server/core-images.js';
import { startServer } from '../server/server.js';

function makeArtifact() {
    const bytes = Buffer.from('export const coreImage = { coreApi: 1, modules: {} };');
    const manifest = {
        format: CORE_IMAGE_FORMAT,
        formatVersion: CORE_IMAGE_FORMAT_VERSION,
        version: '0.0.7',
        commit: 'route-test',
        channel: 'test',
        createdAt: '2026-08-27T12:00:00.000Z',
        requiresShell: '>=0.0.6 <0.1.0',
        coreApi: CORE_IMAGE_API_VERSION,
        dataSchema: CORE_IMAGE_DATA_SCHEMA,
        entry: 'entry.js',
        modules: [...CORE_IMAGE_MODULE_IDS],
        files: {
            'entry.js': {
                sha256: `sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}`,
                size: bytes.length
            }
        }
    };
    manifest.imageId = computeCoreImageId(manifest);
    return {
        format: CORE_IMAGE_FORMAT,
        formatVersion: CORE_IMAGE_FORMAT_VERSION,
        manifest,
        files: { 'entry.js': bytes.toString('base64') }
    };
}

function request(port, pathname, { method = 'GET', body = null, origin = null } = {}) {
    const serialized = body === null ? null : JSON.stringify(body);
    const headers = {
        Host: `localhost:${port}`,
        ...(origin ? { Origin: origin } : {}),
        ...(serialized ? {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(serialized)
        } : {})
    };
    return new Promise((resolve, reject) => {
        const outgoing = http.request({
            hostname: '127.0.0.1', port, path: pathname, method, headers
        }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode,
                headers: response.headers,
                body: Buffer.concat(chunks).toString('utf8')
            }));
        });
        outgoing.once('error', reject);
        outgoing.end(serialized || undefined);
    });
}

async function closeStarted(started) {
    for (const socket of started.wss.clients) {
        try { socket.terminate(); } catch { /* already closed */ }
    }
    await new Promise((resolve) => started.wss.close(resolve));
    await new Promise((resolve, reject) => {
        started.server.close((error) => error ? reject(error) : resolve());
    });
}

test('host routes install, activate, serve, and confirm a developer core image', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-core-route-'));
    const started = await startServer(0, dataDir, null, {
        coreImages: { logger: { log() {}, warn() {}, error() {} } }
    });
    t.after(async () => {
        await closeStarted(started);
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const origin = `http://localhost:${started.port}`;
    const artifact = makeArtifact();

    const enabled = await request(started.port, '/api/core-images/developer-mode', {
        method: 'PUT', body: { enabled: true }, origin
    });
    assert.equal(enabled.status, 200, enabled.body);

    const installed = await request(started.port, '/api/core-images/install', {
        method: 'POST', body: { artifact }, origin
    });
    assert.equal(installed.status, 200, installed.body);

    const removed = await request(started.port, `/api/core-images/${artifact.manifest.imageId}`, {
        method: 'DELETE', origin
    });
    assert.equal(removed.status, 200, removed.body);
    const reinstalled = await request(started.port, '/api/core-images/install', {
        method: 'POST', body: { artifact }, origin
    });
    assert.equal(reinstalled.status, 200, reinstalled.body);

    const activated = await request(started.port, '/api/core-images/activate', {
        method: 'POST', body: { imageId: artifact.manifest.imageId }, origin
    });
    assert.equal(activated.status, 200, activated.body);
    assert.equal(JSON.parse(activated.body).reloadRequired, true);
    const protectedImage = await request(started.port, `/api/core-images/${artifact.manifest.imageId}`, {
        method: 'DELETE', origin
    });
    assert.equal(protectedImage.status, 409);


    const boot = await request(started.port, '/api/core-images/boot', {
        method: 'POST', origin
    });
    assert.equal(boot.status, 200, boot.body);
    const selection = JSON.parse(boot.body);
    assert.equal(selection.image.imageId, artifact.manifest.imageId);
    assert.ok(selection.bootToken);

    const entry = await request(
        started.port,
        `/api/core-images/active/${artifact.manifest.imageId}/entry.js`,
        { origin }
    );
    assert.equal(entry.status, 200, entry.body);
    assert.match(entry.headers['content-type'], /javascript/);
    assert.equal(entry.headers['x-core-image-id'], artifact.manifest.imageId);
    assert.match(entry.body, /coreImage/);

    const wrongImage = await request(
        started.port,
        `/api/core-images/active/sha256-${'0'.repeat(64)}/entry.js`,
        { origin }
    );
    assert.equal(wrongImage.status, 404);

    const confirmed = await request(started.port, '/api/core-images/boot-confirmed', {
        method: 'POST',
        body: { imageId: artifact.manifest.imageId, bootToken: selection.bootToken },
        origin
    });
    assert.equal(confirmed.status, 200, confirmed.body);

    const status = await request(started.port, '/api/core-images/status', { origin });
    assert.equal(status.status, 200, status.body);
    assert.equal(JSON.parse(status.body).capabilities.deleteInstalledImage, true);
    assert.equal(JSON.parse(status.body).activeImageId, artifact.manifest.imageId);
});

test('an untrusted browser origin cannot change core images', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-core-route-deny-'));
    const started = await startServer(0, dataDir, null, {
        coreImages: { logger: { log() {}, warn() {}, error() {} } }
    });
    t.after(async () => {
        await closeStarted(started);
        await fs.rm(dataDir, { recursive: true, force: true });
    });

    const denied = await request(started.port, '/api/core-images/developer-mode', {
        method: 'PUT', body: { enabled: true }, origin: 'https://evil.example'
    });
    assert.equal(denied.status, 403);
    const deniedDelete = await request(started.port, `/api/core-images/${makeArtifact().manifest.imageId}`, {
        method: 'DELETE', origin: 'https://evil.example'
    });
    assert.equal(deniedDelete.status, 403);
});

test('fresh public install uses no GitHub credential for core downloads or legacy reports', async t => {
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GRID_FEEDBACK_RELAY_URL', 'GRID_FEEDBACK_GITHUB_TOKEN']) {
        const saved = process.env[key];
        delete process.env[key];
        t.after(() => { if (saved !== undefined) process.env[key] = saved; });
    }
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-core-public-'));
    const urls = [];
    const asset = 'https://api.github.com/repos/TheCuriousNerd/grid/releases/assets/123';
    const redirect = 'https://release-assets.githubusercontent.com/test.gridcore';
    const started = await startServer(0, dataDir, null, {
        coreImages: { fetchImpl: async (url, { headers }) => {
            urls.push(String(url));
            assert.equal(new Headers(headers).has('authorization'), false);
            return urls.length === 1 ? Response.redirect(redirect) : Response.json(makeArtifact());
        } }
    });
    t.after(async () => {
        await closeStarted(started);
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const origin = 'http://localhost:' + started.port;
    const status = async path => {
        const result = await request(started.port, path, { origin });
        assert.equal(result.status, 200);
        return JSON.parse(result.body);
    };
    assert.equal((await status('/api/feedback/status')).enabled, false);
    assert.equal((await status('/api/update/status')).channels.release.tokenConfigured, false);
    const mode = await request(started.port, '/api/core-images/developer-mode', {
        method: 'PUT', body: { enabled: true }, origin
    });
    assert.equal(mode.status, 200);
    const install = await request(started.port, '/api/core-images/install', {
        method: 'POST', body: { url: asset }, origin
    });
    assert.equal(install.status, 200, install.body);
    assert.deepEqual(urls, [asset, redirect]);
    assert.equal(JSON.parse(install.body).installed, true);
});
