// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import syncFs from 'node:fs';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { WebSocket } from 'ws';

import { P2PManager } from '../server/p2p.js';
import { startServer } from '../server/server.js';
import { StorageManager } from '../src/modules/core/storage/StorageManager.js';
import {
    formatStorageBytes,
    registerStorageConsoleCommand
} from '../src/modules/core/storage/index.js';


const sha256 = (value) => createHash('sha256').update(value).digest('hex');
process.env.GRID_DISABLE_P2P = 'true';

test('storage diagnostics format sizes and report live blob/reference state', async () => {
    assert.equal(formatStorageBytes(1536), '1.50 KiB');
    assert.equal(formatStorageBytes(undefined), '--');

    const logs = [];
    const commands = new Map();
    const requests = [];
    const stats = {
        count: 3,
        totalBytes: 2048,
        referencedBytes: 1024,
        referenceCount: 2,
        brokenReferenceCount: 1,
        partialCount: 1,
        partialBytes: 512,
        remoteCacheBytes: 256,
        byOrigin: {
            owned: { count: 1, bytes: 1024 },
            remote: { count: 1, bytes: 768 },
            unknown: { count: 1, bytes: 256 }
        },
        references: [{ hash: 'abcdef0123456789', broken: true, reason: 'file missing' }]
    };
    const storageApi = {
        getBlobStats: async (options) => {
            requests.push(options);
            return stats;
        }
    };
    const consoleApi = {
        log: (message, color, level) => logs.push({ message, color, level }),
        registerCommand: (name, callback, help, metadata) => {
            commands.set(name, { callback, help, metadata });
            return () => true;
        }
    };
    const grid = {
        moduleId: 'core.storage',
        modules: {
            get: (id) => ({
                'core.console': { api: consoleApi },
                'core.storage': { api: storageApi }
            })[id] || null
        }
    };
    assert.equal(registerStorageConsoleCommand({ grid, api: storageApi }), true);

    await commands.get('storage').callback(['status']);
    await commands.get('storage').callback(['blobs']);
    await commands.get('storage').callback(['missing']);
    assert.equal(commands.get('storage').metadata.owner, 'core.storage');
    assert.ok(logs.some((entry) => entry.message.includes('3 available blobs')));
    assert.ok(logs.some((entry) => entry.message.includes('remote cache: 256 B')));
    assert.ok(logs.some((entry) => entry.message.includes('abcdef012345 · file missing')));
    assert.deepEqual(requests.at(-1), { details: true });
});

const partialHeaders = (session, extra = {}) => ({
    ...extra,
    'X-Grid-Partial-Session': session
});

async function requestStatus(port, { host, origin }) {
    return await new Promise((resolve, reject) => {
        const request = http.request({
            host: '127.0.0.1',
            port,
            path: '/api/storage/blobs/stats',
            headers: { Host: host, Origin: origin }
        }, (response) => {
            response.resume();
            response.on('end', () => resolve(response.statusCode));
        });
        request.on('error', reject);
        request.end();
    });
}

async function streamActiveBlob(port, chunks, delayMs) {
    const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
    return await new Promise((resolve, reject) => {
        const request = http.request({
            host: '127.0.0.1',
            port,
            path: '/api/storage/blob',
            method: 'POST',
            headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': size
            }
        }, (response) => {
            const body = [];
            response.on('data', (chunk) => body.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode,
                body: Buffer.concat(body).toString('utf8')
            }));
        });
        request.once('socket', (socket) => socket.setNoDelay(true));
        request.on('error', reject);
        let index = 0;
        const writeNext = () => {
            request.write(chunks[index++]);
            if (index === chunks.length) request.end();
            else setTimeout(writeNext, delayMs);
        };
        writeNext();
    });
}

async function deletePartialOverNewConnection(port, requestPath, session) {
    return await new Promise((resolve, reject) => {
        const request = http.request({
            host: '127.0.0.1',
            port,
            path: requestPath,
            method: 'DELETE',
            agent: false,
            headers: { 'X-Grid-Partial-Session': session }
        }, (response) => {
            const body = [];
            response.on('data', (chunk) => body.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode,
                body: Buffer.concat(body).toString('utf8')
            }));
        });
        request.on('error', reject);
        request.end();
    });
}

async function openWebSocket(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
    });
    socket.on('error', () => {});
    return socket;
}

async function waitForMessage(socket, predicate) {
    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            socket.off('message', onMessage);
            reject(new Error('Timed out waiting for WebSocket message'));
        }, 5000);
        const onMessage = (raw) => {
            try {
                const message = JSON.parse(raw.toString());
                if (!predicate(message)) return;
                clearTimeout(timer);
                socket.off('message', onMessage);
                resolve(message);
            } catch { /* ignore unrelated malformed messages */ }
        };
        socket.on('message', onMessage);
    });
}

async function identifyWebSocket(socket, name) {
    const welcome = waitForMessage(socket, (message) => message.type === 'welcome');
    socket.send(JSON.stringify({
        type: 'identify',
        payload: { name, publicKey: `test-${name}`, discoverable: true }
    }));
    return await welcome;
}

async function closeWebSocket(socket) {
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.close();
    await closed;
}

function hashZeroBytes(size) {
    const digest = createHash('sha256');
    const block = Buffer.alloc(1024 * 1024);
    for (let offset = 0; offset < size; offset += block.length) {
        digest.update(block.subarray(0, Math.min(block.length, size - offset)));
    }
    return digest.digest('hex');
}

async function json(response) {
    const payload = await response.json();
    assert.equal(response.ok, true, JSON.stringify(payload));
    return payload;
}

async function waitForReferenceJob(base, jobId, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const status = await json(await fetch(`${base}/references/jobs/${jobId}`));
        if (['complete', 'failed', 'cancelled'].includes(status.state)) return status;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for reference job ${jobId}`);
}

async function waitForRecoveryJob(base, jobId, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const status = await json(await fetch(`${base}/recovery/jobs/${jobId}`));
        if (['complete', 'failed', 'cancelled'].includes(status.state)) return status;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for missing-file search ${jobId}`);
}

async function createReference(started, base, sourcePath, options = {}) {
    const stat = await fs.stat(sourcePath);
    const prepared = started.createFileReferenceToken(sourcePath, {
        expectedSize: options.expectedSize ?? stat.size,
        expectedLastModified: options.expectedLastModified ?? stat.mtimeMs
    });
    assert.equal(typeof prepared.token, 'string');
    assert.equal(prepared.size, stat.size);
    assert.equal(JSON.stringify(prepared).includes(sourcePath), false);
    const launched = await json(await fetch(`${base}/references/jobs`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Grid-Reference-Token': prepared.token,
            'X-Grid-Blob-Origin': 'owned',
            'X-Grid-Space-Key': options.spaceKey || 'reference-test'
        },
        body: '{}'
    }));
    return await waitForReferenceJob(base, launched.jobId);
}

async function closeStartedServer(started) {
    if (!started) return;
    await new Promise((resolve) => started.wss.close(resolve));
    await new Promise((resolve) => started.server.close(resolve));
}

test('the sandboxed Electron preload is self-contained', async () => {
    const preload = await fs.readFile(
        path.join(process.cwd(), 'electron', 'preload.cjs'), 'utf8');
    const main = await fs.readFile(path.join(process.cwd(), 'electron', 'main.js'), 'utf8');
    assert.doesNotMatch(preload, /require\(['"]\.\//);
    assert.match(main, /sandbox:\s*true/);
    assert.match(main, /contextIsolation:\s*true/);
    assert.match(main, /nodeIntegration:\s*false/);
    assert.match(main, /did-start-navigation/);
    assert.match(main, /render-process-gone/);
    assert.match(main, /\.on\(['"]render-process-gone['"]/);
    assert.doesNotMatch(main, /\.once\(['"]render-process-gone['"]/);
    assert.match(main, /gridWindowGenerations/);
    assert.match(main, /cancelMissingFileSearch/);
    const knownLocationHandler = main.slice(
        main.indexOf("ipcMain.handle('grid:start-known-location-missing-file-search'"),
        main.indexOf("ipcMain.handle('grid:relaunch'")
    );
    assert.match(knownLocationHandler, /dialog\.showMessageBox/);
    assert.match(knownLocationHandler, /defaultId:\s*1/);
    assert.match(knownLocationHandler, /confirmation\.response\s*!==\s*0/);
});

test('the production preload derives file authority only from the File brand check', async () => {
    // Electron 32 removed the nonstandard `File.path`, and `webUtils
    // .getPathForFile` replaced it. That is a stronger primitive than the
    // TTL'd capture queue it retired: authority is bound to an object only the
    // browser can mint, re-derived on every call, so there is nothing to
    // capture at drop time, nothing to lease, and nothing to expire. Measured
    // on Electron 43: a genuine File resolves to its real path, a forged plain
    // object carrying its own `path` THROWS the brand check, and a synthetic
    // `new File([...])` with no disk backing resolves to an empty string.
    const preload = await fs.readFile(
        path.join(process.cwd(), 'electron', 'preload.cjs'), 'utf8');
    const listeners = new Map();
    let exposed = null;
    const calls = [];
    // Stand in for webUtils: only the object minted here is a genuine File.
    const realFile = { name: 'payload.bin', size: 4096, lastModified: 456 };
    const paths = new WeakMap([[realFile, '/user/selected/payload.bin']]);
    const context = {
        require(specifier) {
            assert.equal(specifier, 'electron');
            return {
                contextBridge: {
                    exposeInMainWorld(_name, value) { exposed = value; }
                },
                ipcRenderer: {
                    on() {},
                    removeListener() {},
                    async invoke(channel, payload) {
                        calls.push({ channel, payload });
                        if (channel === 'grid:start-missing-file-search') {
                            return { cancelled: false, jobId: 'recovery-job-1' };
                        }
                        if (channel === 'grid:start-known-location-missing-file-search') {
                            return { cancelled: false, jobId: 'known-recovery-job-1' };
                        }
                        return { token: `token-${calls.length}` };
                    }
                },
                webUtils: {
                    getPathForFile(file) {
                        if (paths.has(file)) return paths.get(file);
                        if (file && file.__synthetic) return '';
                        throw new Error(
                            'getPathForFile expected to receive a File object but one was not provided');
                    }
                }
            };
        },
        process: { platform: 'win32' },
        window: {
            addEventListener(type, listener) { listeners.set(type, listener); }
        },
        document: { addEventListener() {} },
        WeakMap,
        Map,
        Set,
        Object,
        Array,
        JSON,
        Number,
        String,
        Promise,
        Error,
        setTimeout,
        clearTimeout
    };
    vm.runInNewContext(preload, context, { filename: 'electron/preload.cjs' });

    // The drop-time capture listener is gone with the queue it fed. Nothing in
    // the preload should be listening on window any more.
    assert.deepEqual([...listeners.keys()], []);

    // A genuine File resolves; the absolute path never crosses back to the
    // renderer, only the opaque token the main process mints for it.
    assert.equal(exposed.canReferenceFile(realFile), true);
    const prepared = await exposed.prepareFileReference(realFile);
    assert.equal(calls[0].channel, 'grid:prepare-file-reference');
    assert.equal(calls[0].payload.sourcePath, '/user/selected/payload.bin');
    assert.equal(calls[0].payload.expectedSize, 4096);
    assert.equal(calls[0].payload.expectedLastModified, 456);
    assert.equal(prepared.token, 'token-1');
    // No lease survives the call: authority is re-derived from the File.
    assert.equal(prepared.referenceGrantId, null);

    // A caller-supplied path is not authority. A plain object copying the
    // public metadata — including its own `path` — fails the brand check.
    const forged = { name: 'payload.bin', size: 4096, lastModified: 456, path: '/etc/passwd' };
    assert.equal(exposed.canReferenceFile(forged), false);
    await assert.rejects(() => exposed.prepareFileReference(forged),
        /does not have a user-granted disk reference/);
    // A File with no disk backing resolves to '' and is refused the same way.
    assert.equal(exposed.canReferenceFile({ __synthetic: true, name: 'x', size: 1 }), false);
    // Nothing above reached the main process.
    assert.equal(calls.length, 1);

    // Release/cancel are retained shape only; they hold no bounded resource.
    assert.equal(exposed.releaseFileReference(realFile), true);
    assert.equal(exposed.cancelFileReference(forged), true);
    assert.equal('releaseFileReferenceTree' in exposed, false);

    // Missing-file recovery still refuses to carry renderer-supplied paths.
    const recovery = await exposed.startMissingFileSearch([
        { hash: 'a'.repeat(64), size: 123, sourcePath: '/must/not/cross', rootPath: '/must/not/cross' },
        { hash: 'b'.repeat(64), size: null, sourcePath: '/also/must/not/cross' }
    ]);
    assert.equal(recovery.cancelled, false);
    assert.equal(recovery.jobId, 'recovery-job-1');
    assert.equal(calls[1].channel, 'grid:start-missing-file-search');
    assert.equal(JSON.stringify(calls[1].payload).includes('sourcePath'), false);
    assert.equal(JSON.stringify(calls[1].payload).includes('rootPath'), false);
    assert.equal(calls[1].payload.targets[0].hash, 'a'.repeat(64));
    assert.equal(calls[1].payload.targets[0].size, 123);
    assert.equal(calls[1].payload.targets[1].size, null);

    const knownRecovery = await exposed.startKnownLocationMissingFileSearch([
        { hash: 'c'.repeat(64), size: 456, sourcePath: '/must/not/cross' }
    ]);
    assert.equal(calls[2].channel, 'grid:start-known-location-missing-file-search');
    assert.equal(JSON.stringify(calls[2].payload).includes('sourcePath'), false);
    assert.equal(calls[2].payload.targets[0].hash, 'c'.repeat(64));
    assert.equal(calls[2].payload.targets[0].size, 456);
    assert.equal(knownRecovery.cancelled, false);
    assert.equal(knownRecovery.jobId, 'known-recovery-job-1');
});

test('partial chunk storage preserves the backend rejection for the transfer UI', async (t) => {
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    t.after(() => {
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
        globalThis.fetch = originalFetch;
    });

    globalThis.window = {
        location: { search: '?serverPort=312' },
        gridProfileSession: null
    };
    let request = null;
    globalThis.fetch = async (url, options) => {
        request = { url, options };
        return new Response(JSON.stringify({
            error: 'Could not write partial file: disk is full'
        }), {
            status: 507,
            headers: { 'Content-Type': 'application/json' }
        });
    };

    const manager = new StorageManager('grid');
    const previewHash = 'f'.repeat(64);
    assert.equal(
        manager.getBlobUrl(previewHash, { preview: true }),
        `http://localhost:312/api/storage/blob/${previewHash}?gridBlob=3&preview=1`
    );
    assert.equal(
        manager.getBlobUrl(previewHash, {
            downloadName: 'media file.png',
            preview: true,
            mimeType: 'image/png; charset=binary'
        }),
        `http://localhost:312/api/storage/blob/${previewHash}?gridBlob=3&download=media+file.png&contentType=image%2Fpng&preview=1`
    );
    assert.equal(
        manager.getBlobUrl(previewHash, { mimeType: 'text/html\r\nX-Test: injected' }),
        `http://localhost:312/api/storage/blob/${previewHash}?gridBlob=3`
    );
    const result = await manager.savePartialChunk(
        'a'.repeat(64),
        0,
        new Uint8Array([1, 2, 3]),
        {
            total: 1,
            size: 3,
            chunkSize: 4 * 1024 * 1024,
            session: '11111111-1111-4111-8111-111111111111',
            origin: 'remote',
            spaceKey: 'personal:test:0'
        }
    );

    assert.equal(request.options.method, 'PUT');
    assert.equal(request.options.headers['X-Grid-Partial-Session'],
        '11111111-1111-4111-8111-111111111111');
    assert.deepEqual(result, {
        success: false,
        error: 'Could not write partial file: disk is full',
        status: 507
    });
});

test('blob reads bypass stale negative browser caches and direct URLs use the repaired namespace',
    async (t) => {
        const originalWindow = globalThis.window;
        const originalFetch = globalThis.fetch;
        t.after(() => {
            if (originalWindow === undefined) delete globalThis.window;
            else globalThis.window = originalWindow;
            globalThis.fetch = originalFetch;
        });

        globalThis.window = {
            location: { search: '?serverPort=312' },
            gridProfileSession: null
        };
        const requests = [];
        globalThis.fetch = async (url, options = {}) => {
            requests.push({ url, options });
            if (String(url).includes('/status')) {
                return new Response(JSON.stringify({ available: true }), {
                    headers: { 'Content-Type': 'application/json' }
                });
            }
            return new Response(options.method === 'HEAD' ? null : new Uint8Array([1, 2, 3]));
        };

        const manager = new StorageManager('grid');
        const hash = 'a'.repeat(64);
        assert.equal((await manager.loadBlob(hash)).size, 3);
        assert.equal(await manager.hasBlob(hash), true);
        assert.equal((await manager.getBlobStatus(hash)).available, true);
        assert.match(String(requests[2].url), /\/status\?passive=1$/,
            'ordinary renderer status checks do not verify retained paths');
        assert.equal((await manager.loadBlobRange(hash, 0, 3)).size, 3);
        assert.deepEqual(requests.map(({ options }) => options.cache), [
            'no-store', 'no-store', 'no-store', 'no-store'
        ]);
        assert.equal(manager.getBlobUrl(hash),
            `http://localhost:312/api/storage/blob/${hash}?gridBlob=3`);
        assert.equal(manager.getBlobUrl(hash, { downloadName: 'sky box.png' }),
            `http://localhost:312/api/storage/blob/${hash}?gridBlob=3&download=sky+box.png`);
    });

test('server-backed range reads reject oversized or ignored Range responses before buffering them', async (t) => {
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    t.after(() => {
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
        globalThis.fetch = originalFetch;
    });
    globalThis.window = { location: { search: '?serverPort=312' }, gridProfileSession: null };
    const manager = new StorageManager('grid');
    const hash = 'a'.repeat(64);
    let cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1, 2, 3, 4])); },
        cancel() { cancelled = true; }
    }), { status: 206 });
    assert.equal(await manager.loadBlobRange(hash, 0, 3), null);
    assert.equal(cancelled, true);

    globalThis.fetch = async () => new Response(new Uint8Array([1, 2]), { status: 200 });
    assert.equal(await manager.loadBlobRange(hash, 1, 3), null,
        'a full response cannot answer a nonzero range');
    const small = await manager.loadBlobRange(hash, 0, 3);
    assert.equal(small.size, 2, 'a bounded full response can answer a zero-offset range');
});

test('storage catalogs are passive by default and profile-scope exact-hash deletion', async (t) => {
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    t.after(() => {
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
        globalThis.fetch = originalFetch;
    });
    globalThis.window = {
        location: { search: '?serverPort=312' },
        gridProfileSession: null
    };
    const requests = [];
    globalThis.fetch = async (url, options = {}) => {
        requests.push({ url: String(url), options });
        return new Response(JSON.stringify({
            success: true,
            deleted: options.method === 'DELETE'
        }), { headers: { 'Content-Type': 'application/json' } });
    };
    const manager = new StorageManager('grid', { profileId: 'profile-id-123' });
    const hash = 'd'.repeat(64);

    await manager.getBlobStats({ details: true });
    await manager.getBlobStats({ details: true, verifyReferences: true });
    const deleted = await manager.deleteBlob(hash);

    assert.match(requests[0].url, /\/blobs\/stats\?details=1&passive=1$/);
    assert.match(requests[1].url, /\/blobs\/stats\?details=1$/);
    assert.equal(requests[2].url.endsWith(`/blob/${hash}`), true);
    assert.equal(requests[2].options.method, 'DELETE');
    assert.equal(requests[2].options.headers['X-Grid-Profile-Id'], 'profileid123');
    assert.equal(deleted.deleted, true);
});

test('streaming blob store supports ranges, resumable chunks, sparse TiB metadata, and safe cleanup', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-file-storage-'));
    const blobsDir = path.join(dataDir, 'blobs');
    const partialsDir = path.join(dataDir, 'partials');
    await fs.mkdir(blobsDir, { recursive: true });
    await fs.mkdir(partialsDir, { recursive: true });
    const tempId = '11111111-1111-4111-8111-111111111111';
    const tempHash = 'a'.repeat(64);
    const interruptedFiles = [
        path.join(blobsDir, `.upload-${tempId}.tmp`),
        path.join(partialsDir, `.${tempHash}-0-${tempId}.chunk`),
        path.join(partialsDir, `${tempHash}.json.123.${tempId}.tmp`),
        path.join(dataDir, `blob_metadata.json.123.${tempId}.tmp`)
    ];
    await Promise.all(interruptedFiles.map((file) => fs.writeFile(file, 'interrupted')));
    const unrelatedDotFile = path.join(blobsDir, '.upload-user-note.tmp');
    await fs.writeFile(unrelatedDotFile, 'keep exact-pattern nonmatches');

    const orphanPartHash = 'b'.repeat(64);
    const orphanJsonHash = 'c'.repeat(64);
    const corruptPairHash = 'd'.repeat(64);
    const orphanedPartialFiles = [
        path.join(partialsDir, `${orphanPartHash}.part`),
        path.join(partialsDir, `${orphanJsonHash}.json`),
        path.join(partialsDir, `${corruptPairHash}.part`),
        path.join(partialsDir, `${corruptPairHash}.json`)
    ];
    await fs.writeFile(orphanedPartialFiles[0], 'orphaned bytes');
    await fs.writeFile(orphanedPartialFiles[1], '{}');
    await fs.writeFile(orphanedPartialFiles[2], 'corrupt bytes');
    await fs.writeFile(orphanedPartialFiles[3], '{}');

    // A large, logically complete sparse partial makes finalize spend enough
    // time hashing for DELETE to invalidate the live operation deterministically.
    const cancelRaceSession = '55555555-5555-4555-8555-555555555555';
    const cancelRaceSize = 256 * 1024 * 1024;
    const cancelRaceChunkSize = 64 * 1024 * 1024;
    const cancelRaceTotal = cancelRaceSize / cancelRaceChunkSize;
    const cancelRaceHash = hashZeroBytes(cancelRaceSize);
    const raceHandle = await fs.open(path.join(partialsDir, `${cancelRaceHash}.part`), 'w');
    await raceHandle.truncate(cancelRaceSize);
    await raceHandle.close();
    const now = Date.now();
    await fs.writeFile(path.join(partialsDir, `${cancelRaceHash}.json`), JSON.stringify({
        hash: cancelRaceHash,
        totalChunks: cancelRaceTotal,
        totalSize: cancelRaceSize,
        chunkSize: cancelRaceChunkSize,
        completedChunks: cancelRaceTotal,
        downloadedBytes: cancelRaceSize,
        bitmap: Buffer.from([0x0f]).toString('base64'),
        session: cancelRaceSession,
        origin: 'remote',
        spaceKey: 'cancel-race',
        createdAt: now,
        updatedAt: now
    }));

    const preferredPort = 18000 + (process.pid % 10000);
    const started = await startServer(preferredPort, dataDir);
    const base = `http://127.0.0.1:${started.port}/api/storage`;
    t.after(async () => {
        await new Promise((resolve) => started.wss.close(resolve));
        await new Promise((resolve) => started.server.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
    });

    for (const file of interruptedFiles) {
        await assert.rejects(fs.access(file), { code: 'ENOENT' });
    }
    for (const file of orphanedPartialFiles) {
        await assert.rejects(fs.access(file), { code: 'ENOENT' });
    }
    await fs.access(unrelatedDotFile);

    const crossSite = await fetch(`${base}/blobs/stats`, {
        headers: { Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(crossSite.status, 403);
    assert.equal(await requestStatus(started.port, {
        host: `evil.example:${started.port}`,
        origin: `http://evil.example:${started.port}`
    }), 403);

    assert.equal(started.server.requestTimeout, 0);
    assert.equal(started.server.headersTimeout, 60_000);
    assert.equal(started.server.timeout, 2 * 60_000);
    const productionInactivityTimeout = started.server.timeout;
    // Compress the production contract into 600ms: the upload lasts longer
    // than the socket timeout, but each active write resets that timeout.
    started.server.setTimeout(500);
    const activeChunks = [Buffer.from('a'), Buffer.from('b'), Buffer.from('c'), Buffer.from('d')];
    const activeUpload = await streamActiveBlob(started.port, activeChunks, 200);
    started.server.setTimeout(productionInactivityTimeout);
    assert.equal(activeUpload.status, 200, activeUpload.body);
    assert.equal(JSON.parse(activeUpload.body).hash, sha256(Buffer.concat(activeChunks)));

    const wsUrl = `ws://127.0.0.1:${started.port}`;
    const unidentified = await openWebSocket(wsUrl);
    const unidentifiedClosed = new Promise((resolve) => {
        unidentified.once('close', (code) => resolve(code));
    });
    unidentified.send(JSON.stringify({ type: 'ping' }));
    assert.equal(await unidentifiedClosed, 1008);

    const malformedUnidentified = await openWebSocket(wsUrl);
    const malformedUnidentifiedClosed = new Promise((resolve) => {
        malformedUnidentified.once('close', (code) => resolve(code));
    });
    malformedUnidentified.send('{not-json');
    assert.equal(await malformedUnidentifiedClosed, 1008);

    const alice = await openWebSocket(wsUrl);
    const aliceWelcome = await identifyWebSocket(alice, 'alice');
    const bob = await openWebSocket(wsUrl);
    const bobWelcome = await identifyWebSocket(bob, 'bob');
    assert.ok(aliceWelcome.payload.id);
    assert.ok(bobWelcome.payload.id);
    const encodedChunk = Buffer.alloc(4 * 1024 * 1024).toString('base64');
    const receivedChunk = waitForMessage(bob, (message) =>
        message.type === 'direct-message' && message.data?.type === 'file-fetch-chunk');
    alice.send(JSON.stringify({
        type: 'direct-message',
        targetId: bobWelcome.payload.id,
        data: { type: 'file-fetch-chunk', requestId: 'payload-boundary', seq: 0, data: encodedChunk }
    }));
    assert.equal((await receivedChunk).data.data.length, encodedChunk.length);
    await closeWebSocket(alice);
    await closeWebSocket(bob);

    const oversized = await openWebSocket(wsUrl);
    await identifyWebSocket(oversized, 'oversized');
    const oversizedClosed = new Promise((resolve) => {
        oversized.once('close', (code) => resolve(code));
    });
    oversized.send(JSON.stringify({ type: 'broadcast', data: 'x'.repeat(8 * 1024 * 1024) }));
    assert.equal(await oversizedClosed, 1009);

    const summary = await json(await fetch(`${base}/blobs/stats`));
    assert.equal(summary.entries, undefined);
    assert.equal(summary.partials, undefined);

    const original = Buffer.from('streamed content for range reads');
    const originalHash = sha256(original);
    const stored = await json(await fetch(`${base}/blob`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: original
    }));
    assert.equal(stored.hash, originalHash);
    assert.equal(stored.size, original.byteLength);
    await fs.writeFile(path.join(blobsDir, originalHash), Buffer.alloc(original.length, 0x78));
    await json(await fetch(`${base}/blob/${originalHash}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: original
    }));

    const metadataPath = path.join(dataDir, 'blob_metadata.json');
    const accessBeforePreview = JSON.parse(await fs.readFile(metadataPath, 'utf8'))
        [originalHash].lastAccessAt;
    const previewRead = await fetch(
        `${base}/blob/${originalHash}?preview=1&contentType=image%2Fpng`, {
        headers: { Range: 'bytes=0-3' }
        });
    assert.equal(previewRead.status, 206);
    assert.equal(previewRead.headers.get('content-type'), 'image/png');
    await previewRead.arrayBuffer();
    const accessAfterPreview = JSON.parse(await fs.readFile(metadataPath, 'utf8'))
        [originalHash].lastAccessAt;
    assert.equal(accessAfterPreview, accessBeforePreview,
        'thumbnail reads must not mark a managed copy as recently opened');

    const range = await fetch(`${base}/blob/${originalHash}`, {
        headers: { Range: 'bytes=2-8' }
    });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), original.subarray(2, 9));
    const unsafeInline = await fetch(
        `${base}/blob/${originalHash}?contentType=text%2Fhtml`, { method: 'HEAD' });
    assert.equal(unsafeInline.headers.get('content-type'), 'application/octet-stream');
    const oversizedContentType = encodeURIComponent(`image/png${' '.repeat(120)}`);
    const oversizedInline = await fetch(
        `${base}/blob/${originalHash}?contentType=${oversizedContentType}`, { method: 'HEAD' });
    assert.equal(oversizedInline.headers.get('content-type'), 'application/octet-stream');
    const download = await fetch(`${base}/blob/${originalHash}?download=archive.iso`, {
        method: 'HEAD'
    });
    assert.match(download.headers.get('content-disposition') || '', /^attachment;.*archive\.iso/i);

    // Out-of-order chunks survive status reads and finalize only after the
    // compact chunk map is complete.
    const resumable = Buffer.from('abcdefghij');
    const resumableHash = sha256(resumable);
    const partialUrl = `${base}/partial/${resumableHash}`;
    const resumableSession = '11111111-1111-4111-8111-111111111111';
    await json(await fetch(`${partialUrl}/1?total=2&size=10&chunkSize=6`, {
        method: 'PUT',
        headers: partialHeaders(resumableSession, { 'Content-Type': 'application/octet-stream' }),
        body: resumable.subarray(6)
    }));
    const midStatus = await json(await fetch(partialUrl));
    assert.deepEqual(midStatus.completedRanges, [[1, 1]]);
    assert.equal(midStatus.receivedBytes, 4);
    assert.equal(midStatus.session, resumableSession);

    await json(await fetch(`${partialUrl}/0?total=2&size=10&chunkSize=6`, {
        method: 'PUT',
        headers: partialHeaders(resumableSession, { 'Content-Type': 'application/octet-stream' }),
        body: resumable.subarray(0, 6)
    }));
    assert.equal((await fs.readdir(partialsDir)).some((name) => name.endsWith('.chunk')), false);
    await fs.writeFile(path.join(blobsDir, resumableHash), Buffer.from('xxxxxxxxxx'));
    const finalized = await json(await fetch(`${partialUrl}/finalize`, {
        method: 'POST',
        headers: partialHeaders(resumableSession, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ origin: 'remote', spaceKey: 'test-space' })
    }));
    assert.equal(finalized.hash, resumableHash);
    assert.deepEqual(
        Buffer.from(await (await fetch(`${base}/blob/${resumableHash}`)).arrayBuffer()),
        resumable);

    // A corrupt complete partial is discarded during verification so Retry
    // can start clean instead of looping forever on the same bad bytes.
    const expected = Buffer.from('right');
    const corruptHash = sha256(expected);
    const corruptUrl = `${base}/partial/${corruptHash}`;
    const corruptSession = '22222222-2222-4222-8222-222222222222';
    await json(await fetch(`${corruptUrl}/0?total=1&size=5&chunkSize=5`, {
        method: 'PUT',
        headers: partialHeaders(corruptSession, { 'Content-Type': 'application/octet-stream' }),
        body: Buffer.from('wrong')
    }));
    const corruptFinalize = await fetch(`${corruptUrl}/finalize`, {
        method: 'POST',
        headers: partialHeaders(corruptSession, { 'Content-Type': 'application/json' }),
        body: '{}'
    });
    assert.equal(corruptFinalize.status, 400);
    assert.equal((await fetch(corruptUrl)).status, 404);

    // A >1 TiB manifest allocates a sparse logical file, not a TiB Buffer or
    // a TiB of physical storage. The final one-byte chunk is enough to prove
    // the server's safe-integer and compact-bitmap path.
    const tibPlusOne = (1024 ** 4) + 1;
    const sparseChunkSize = 64 * 1024 * 1024;
    const sparseTotal = Math.ceil(tibPlusOne / sparseChunkSize);
    const sparseHash = 'f'.repeat(64);
    const sparseUrl = `${base}/partial/${sparseHash}`;
    const sparseSession = '33333333-3333-4333-8333-333333333333';
    await json(await fetch(
        `${sparseUrl}/${sparseTotal - 1}?total=${sparseTotal}&size=${tibPlusOne}&chunkSize=${sparseChunkSize}`,
        {
            method: 'PUT',
            headers: partialHeaders(sparseSession, { 'Content-Type': 'application/octet-stream' }),
            body: new Uint8Array([42])
        }
    ));
    const sparseStatus = await json(await fetch(sparseUrl));
    assert.equal(sparseStatus.totalSize, tibPlusOne);
    assert.equal(sparseStatus.receivedBytes, 1);
    assert.deepEqual(sparseStatus.completedRanges, [[sparseTotal - 1, sparseTotal - 1]]);
    const sparseStats = await json(await fetch(`${base}/blobs/stats?details=1`));
    assert.equal(sparseStats.partials.find((entry) => entry.hash === sparseHash)?.receivedBytes, 1);
    assert.ok(sparseStats.partialAllocatedBytes < 1024 * 1024 * 1024);
    await json(await fetch(sparseUrl, {
        method: 'DELETE',
        headers: partialHeaders(sparseSession)
    }));

    const cancelRaceUrl = `${base}/partial/${cancelRaceHash}`;
    const racingFinalize = fetch(`${cancelRaceUrl}/finalize`, {
        method: 'POST',
        headers: partialHeaders(cancelRaceSession, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ origin: 'remote', spaceKey: 'cancel-race' })
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const cancelPath = `/api/storage/partial/${cancelRaceHash}`;
    const cancellationRequest = deletePartialOverNewConnection(
        started.port,
        cancelPath,
        cancelRaceSession
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Wrong-token deletes are bounded cache noise. Even enough of them to
    // rotate the cache must not evict the cancellation fence for the active
    // finalize generation.
    const evictionNoise = Array.from({ length: 40 }, (_, index) => (
        deletePartialOverNewConnection(
            started.port,
            cancelPath,
            `60000000-0000-4000-8000-${String(index).padStart(12, '0')}`
        )
    ));
    const cancelledResponse = await cancellationRequest;
    assert.equal(cancelledResponse.status, 200, cancelledResponse.body);
    const cancelled = JSON.parse(cancelledResponse.body);
    const noiseResponses = await Promise.all(evictionNoise);
    assert.ok(noiseResponses.every((response) => response.status === 409));
    assert.equal(cancelled.removed, true);
    assert.equal((await racingFinalize).status, 410);
    assert.equal((await fetch(`${base}/blob/${cancelRaceHash}`, { method: 'HEAD' })).status, 404);
    assert.equal((await fetch(cancelRaceUrl)).status, 404);
    const latePut = await fetch(
        `${cancelRaceUrl}/0?total=${cancelRaceTotal}&size=${cancelRaceSize}&chunkSize=${cancelRaceChunkSize}`,
        {
            method: 'PUT',
            headers: partialHeaders(cancelRaceSession, { 'Content-Type': 'application/octet-stream' }),
            body: Buffer.from([0])
        }
    );
    assert.equal(latePut.status, 410);
    assert.equal((await fetch(cancelRaceUrl)).status, 404);

    // Cleanup only evicts confirmed remote cache. Existing/legacy unknown
    // bytes and locally owned source files remain protected.
    const remote = Buffer.from('remote cache');
    const owned = Buffer.from('owned source');
    const remoteStored = await json(await fetch(`${base}/blob`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/octet-stream',
            'X-Grid-Blob-Origin': 'remote'
        },
        body: remote
    }));
    const old = new Date(Date.now() - (2 * 60 * 60 * 1000));
    await fs.utimes(path.join(dataDir, 'blobs', remoteStored.hash), old, old);
    const legacyGc = await json(await fetch(`${base}/blobs/gc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep: [] })
    }));
    assert.ok(legacyGc.skippedRemote >= 1);
    assert.equal((await fetch(`${base}/blob/${remoteStored.hash}`, { method: 'HEAD' })).status, 200);
    const ownedStored = await json(await fetch(`${base}/blob`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/octet-stream',
            'X-Grid-Blob-Origin': 'owned'
        },
        body: owned
    }));
    const cleaned = await json(await fetch(`${base}/blobs/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep: [], olderThanMs: 0, targetRemoteBytes: 0 })
    }));
    assert.ok(cleaned.deleted >= 1);
    assert.equal((await fetch(`${base}/blob/${remoteStored.hash}`, { method: 'HEAD' })).status, 404);
    assert.equal((await fetch(`${base}/blob/${ownedStored.hash}`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${base}/blob/${originalHash}`, { method: 'HEAD' })).status, 200);
});

test('rollback capabilities are generation-bound and adoption wins before rollback', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-rollback-storage-'));
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-rollback-sources-'));
    const started = await startServer(32000 + (process.pid % 1000), dataDir);
    const base = `http://127.0.0.1:${started.port}/api/storage`;
    t.after(async () => {
        await closeStartedServer(started);
        await fs.rm(dataDir, { recursive: true, force: true });
        await fs.rm(sourceDir, { recursive: true, force: true });
    });

    const upload = async (bytes, origin = 'owned') => await json(await fetch(`${base}/blob`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/octet-stream',
            'X-Grid-Blob-Origin': origin
        },
        body: bytes
    }));
    const rollback = async (candidates, keep = []) => await json(await fetch(`${base}/blobs/gc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep, rollback: candidates })
    }));

    // A first owned upload creates one rollback generation. A later same-hash
    // upload adopts/replaces it and revokes that token before responding.
    const adoptedBytes = Buffer.from('adopt this managed generation');
    const first = await upload(adoptedBytes);
    assert.equal(first.created, true);
    assert.equal(typeof first.rollbackToken, 'string');
    assert.ok(first.rollbackToken.length >= 32);
    const adopter = await upload(adoptedBytes);
    assert.equal(adopter.created, false);
    assert.equal('rollbackToken' in adopter, false);
    const staleRollback = await rollback([{
        hash: first.hash,
        rollbackToken: first.rollbackToken
    }]);
    assert.equal(staleRollback.deletedBlobs, 0);
    assert.equal((await fetch(`${base}/blob/${first.hash}`, { method: 'HEAD' })).status, 200);

    // Hash-only force deletion is gone. Keep also wins over a valid token;
    // removing keep lets that still-current generation roll back immediately.
    const keptBytes = Buffer.from('keep beats rollback');
    const kept = await upload(keptBytes);
    const legacyForce = await json(await fetch(`${base}/blobs/gc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep: [], discard: [kept.hash] })
    }));
    assert.equal(legacyForce.deletedBlobs, 0);
    const protectedRollback = await rollback([{
        hash: kept.hash,
        rollbackToken: kept.rollbackToken
    }], [kept.hash]);
    assert.equal(protectedRollback.deletedBlobs, 0);
    assert.equal((await fetch(`${base}/blob/${kept.hash}`, { method: 'HEAD' })).status, 200);
    const deletedCopy = await rollback([{
        hash: kept.hash,
        rollbackToken: kept.rollbackToken
    }]);
    assert.equal(deletedCopy.deletedBlobs, 1);
    assert.equal((await fetch(`${base}/blob/${kept.hash}`, { method: 'HEAD' })).status, 404);

    // Remote cache never receives or honors rollback authority.
    const remote = await upload(Buffer.from('remote cache is policy managed'), 'remote');
    assert.equal('rollbackToken' in remote, false);
    const forgedRemote = await rollback([{
        hash: remote.hash,
        rollbackToken: first.rollbackToken
    }]);
    assert.equal(forgedRemote.deletedBlobs, 0);
    assert.equal((await fetch(`${base}/blob/${remote.hash}`, { method: 'HEAD' })).status, 200);

    // References use the same generation fence, but rollback removes only the
    // private catalog entry. The original file is never touched.
    const adoptedSource = path.join(sourceDir, 'adopted-reference.bin');
    const adoptedSourceBytes = Buffer.from('adopt this reference generation');
    await fs.writeFile(adoptedSource, adoptedSourceBytes);
    const firstReference = await createReference(started, base, adoptedSource);
    assert.equal(firstReference.created, true);
    assert.equal(typeof firstReference.rollbackToken, 'string');
    const referenceAdopter = await createReference(started, base, adoptedSource);
    assert.equal(referenceAdopter.created, false);
    assert.equal('rollbackToken' in referenceAdopter, false);
    const invalidatedCreatorJob = await json(await fetch(
        `${base}/references/jobs/${firstReference.jobId}`));
    assert.equal('rollbackToken' in invalidatedCreatorJob, false);
    const staleReferenceRollback = await rollback([{
        hash: firstReference.hash,
        rollbackToken: firstReference.rollbackToken
    }]);
    assert.equal(staleReferenceRollback.deletedReferences, 0);
    assert.equal((await fetch(`${base}/blob/${firstReference.hash}`, { method: 'HEAD' })).status, 200);

    const disposableSource = path.join(sourceDir, 'disposable-reference.bin');
    const disposableBytes = Buffer.from('catalog row may disappear, original may not');
    await fs.writeFile(disposableSource, disposableBytes);
    const disposable = await createReference(started, base, disposableSource);
    assert.equal(typeof disposable.rollbackToken, 'string');
    const deletedReference = await rollback([{
        hash: disposable.hash,
        rollbackToken: disposable.rollbackToken
    }]);
    assert.equal(deletedReference.deletedReferences, 1);
    assert.equal((await fetch(`${base}/blob/${disposable.hash}`, { method: 'HEAD' })).status, 404);
    assert.deepEqual(await fs.readFile(disposableSource), disposableBytes);

    // A failed recovery catalog replacement rolls back both the reference map
    // and its generation fence, so the prior rollback capability remains valid.
    const failedSource = path.join(sourceDir, 'failed-recovery-original.bin');
    const failedBytes = Buffer.from('recovery catalog write must be transactional');
    await fs.writeFile(failedSource, failedBytes);
    const failedReference = await createReference(started, base, failedSource);
    const failedSearchRoot = path.join(sourceDir, 'failed-recovery-search');
    await fs.mkdir(failedSearchRoot);
    await fs.rename(failedSource, path.join(failedSearchRoot, 'renamed.bin'));
    const catalogPath = path.join(dataDir, 'blob_references.json');
    const catalogBackup = path.join(dataDir, 'blob_references.test-backup.json');
    await fs.rename(catalogPath, catalogBackup);
    await fs.mkdir(catalogPath);
    const failedRecovery = started.startMissingFileSearch(failedSearchRoot, [{
        hash: failedReference.hash,
        size: failedReference.size
    }]);
    const failedRecoveryStatus = await waitForRecoveryJob(base, failedRecovery.jobId);
    assert.equal(failedRecoveryStatus.state, 'failed');
    assert.equal(failedRecoveryStatus.error, 'storage-error');
    assert.equal(failedRecoveryStatus.matchedCount, 0,
        'an uncommitted match is never exposed as restored');
    await fs.rm(catalogPath, { recursive: true });
    await fs.rename(catalogBackup, catalogPath);
    const rollbackAfterFailure = await rollback([{
        hash: failedReference.hash,
        rollbackToken: failedReference.rollbackToken
    }]);
    assert.equal(rollbackAfterFailure.deletedReferences, 1,
        'failed catalog writes do not revoke the prior generation capability');
    assert.equal((await fetch(`${base}/blob/${failedReference.hash}`, { method: 'HEAD' })).status, 404);
});

test('shared blob cleanup preserves every profile and fails closed on unreadable documents', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-profile-blob-gc-'));
    const started = await startServer(34000 + (process.pid % 1000), dataDir);
    const base = `http://127.0.0.1:${started.port}/api/storage`;
    t.after(async () => {
        await closeStartedServer(started);
        await fs.rm(dataDir, { recursive: true, force: true });
    });

    const upload = async (label, origin) => await json(await fetch(`${base}/blob`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/octet-stream',
            'X-Grid-Blob-Origin': origin
        },
        body: Buffer.from(label)
    }));
    const ageBlob = async (hash) => {
        const old = new Date(Date.now() - (2 * 60 * 60 * 1000));
        await fs.utimes(path.join(dataDir, 'blobs', hash), old, old);
    };
    const save = async (filename, content) => await json(await fetch(`${base}/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename, content })
    }));

    const ownedByAnotherProfile = await upload('owned by another profile', 'owned');
    const orphanedOwned = await upload('orphaned owned bytes', 'owned');
    const cachedByAnotherProfile = await upload('cached by another profile', 'remote');
    const orphanedCache = await upload('orphaned remote cache', 'remote');
    const sharedDelete = await upload('delete protected across profiles', 'owned');
    const activeOnlyDelete = await upload('delete active profile only', 'owned');
    await Promise.all([
        ownedByAnotherProfile.hash,
        orphanedOwned.hash,
        cachedByAnotherProfile.hash,
        orphanedCache.hash,
        sharedDelete.hash,
        activeOnlyDelete.hash
    ].map(ageBlob));

    await save('profile_owner_space_state.json', {
        layers: {
            0: {
                entities: [{
                    type: 'core:file',
                    data: { hash: ownedByAnotherProfile.hash }
                }],
                components: [{
                    type: 'media-screen',
                    properties: { asset: { hash: cachedByAnotherProfile.hash } }
                }],
                inventory: [
                    { hash: sharedDelete.hash },
                    { hash: activeOnlyDelete.hash }
                ]
            }
        }
    });
    await save('profile_guest_space_state.json', {
        layers: {},
        inventory: [{ hash: sharedDelete.hash }]
    });

    const protectedDeleteResponse = await fetch(`${base}/blob/${sharedDelete.hash}`, {
        method: 'DELETE',
        headers: { 'X-Grid-Profile-Id': 'owner' }
    });
    assert.equal(protectedDeleteResponse.status, 409);
    const protectedDelete = await protectedDeleteResponse.json();
    assert.equal(protectedDelete.protectedByOtherProfiles, true);
    assert.equal(protectedDelete.protectedUsageCount, 1);
    assert.equal((await fetch(`${base}/blob/${sharedDelete.hash}`, { method: 'HEAD' })).status, 200,
        'another profile keeps the machine-shared blob readable');

    const activeOnlyDeleteResponse = await fetch(`${base}/blob/${activeOnlyDelete.hash}`, {
        method: 'DELETE',
        headers: { 'X-Grid-Profile-Id': 'owner' }
    });
    assert.equal(activeOnlyDeleteResponse.status, 200,
        'confirmed usages from only the active profile do not block deletion');
    assert.equal((await fetch(`${base}/blob/${activeOnlyDelete.hash}`, { method: 'HEAD' })).status, 404);

    const gc = await json(await fetch(`${base}/blobs/gc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep: [] })
    }));
    assert.equal(gc.deletedBlobs, 1, 'only the unreferenced owned blob is collected');
    assert.equal((await fetch(`${base}/blob/${ownedByAnotherProfile.hash}`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${base}/blob/${orphanedOwned.hash}`, { method: 'HEAD' })).status, 404);

    const cleanup = await json(await fetch(`${base}/blobs/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep: [], olderThanMs: 0, targetRemoteBytes: 0 })
    }));
    assert.equal(cleanup.deletedBlobs, 1, 'only the unreferenced remote cache is collected');
    assert.equal((await fetch(`${base}/blob/${cachedByAnotherProfile.hash}`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${base}/blob/${orphanedCache.hash}`, { method: 'HEAD' })).status, 404);

    const gcFailClosed = await upload('survives unreadable document during GC', 'owned');
    const cleanupFailClosed = await upload('survives unreadable document during cleanup', 'remote');
    await ageBlob(gcFailClosed.hash);
    await save('profile_broken_space_state.json', '{not valid JSON');

    const rejectedGc = await fetch(`${base}/blobs/gc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep: [] })
    });
    assert.equal(rejectedGc.status, 500);
    assert.match((await rejectedGc.json()).error, /persisted blob references/i);
    assert.equal((await fetch(`${base}/blob/${gcFailClosed.hash}`, { method: 'HEAD' })).status, 200);

    const rejectedCleanup = await fetch(`${base}/blobs/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep: [], olderThanMs: 0, targetRemoteBytes: 0 })
    });
    assert.equal(rejectedCleanup.status, 500);
    assert.equal((await fetch(`${base}/blob/${cleanupFailClosed.hash}`, { method: 'HEAD' })).status, 200);
});

test('private local-file references avoid copies, fail closed, survive restart, and GC metadata only', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-reference-storage-'));
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-reference-sources-'));
    let started = await startServer(30000 + (process.pid % 1000), dataDir);
    let base = `http://127.0.0.1:${started.port}/api/storage`;
    t.after(async () => {
        await closeStartedServer(started);
        await fs.rm(dataDir, { recursive: true, force: true });
        await fs.rm(sourceDir, { recursive: true, force: true });
    });

    const source = path.join(sourceDir, 'large-original.iso');
    const bytes = Buffer.from('reference-backed bytes stay outside grid data');
    await fs.writeFile(source, bytes);
    const completed = await createReference(started, base, source);
    assert.equal(completed.state, 'complete');
    assert.equal(completed.hash, sha256(bytes));
    assert.equal(completed.size, bytes.length);
    assert.equal(completed.storageKind, 'reference');
    assert.equal(completed.referenced, true);
    assert.equal(JSON.stringify(completed).includes(source), false);
    await assert.rejects(fs.access(path.join(dataDir, 'blobs', completed.hash)), { code: 'ENOENT' });

    const referenceCatalogPath = path.join(dataDir, 'blob_references.json');
    const accessBeforePreview = JSON.parse(await fs.readFile(referenceCatalogPath, 'utf8'))
        .references[completed.hash].lastAccessAt;
    const previewHead = await fetch(`${base}/blob/${completed.hash}?preview=1`, { method: 'HEAD' });
    assert.equal(previewHead.status, 200);
    const accessAfterPreview = JSON.parse(await fs.readFile(referenceCatalogPath, 'utf8'))
        .references[completed.hash].lastAccessAt;
    assert.equal(accessAfterPreview, accessBeforePreview,
        'thumbnail probes must not mark a referenced original as recently opened');

    const head = await fetch(`${base}/blob/${completed.hash}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get('content-length')), bytes.length);
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    const range = await fetch(
        `${base}/blob/${completed.hash}?contentType=video%2Fquicktime`, {
        headers: { Range: 'bytes=4-16' }
        });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-type'), 'video/quicktime');
    assert.equal(range.headers.get('content-range'), `bytes 4-16/${bytes.length}`);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(4, 17));
    const download = await fetch(`${base}/blob/${completed.hash}?download=restored.iso`, {
        method: 'HEAD'
    });
    assert.match(download.headers.get('content-disposition') || '', /^attachment;.*restored\.iso/i);

    const localStatus = await json(await fetch(`${base}/blob/${completed.hash}/status`));
    assert.deepEqual({
        storageKind: localStatus.storageKind,
        referenced: localStatus.referenced,
        available: localStatus.available,
        broken: localStatus.broken,
        reason: localStatus.reason
    }, {
        storageKind: 'reference',
        referenced: true,
        available: true,
        broken: false,
        reason: null
    });
    const stats = await json(await fetch(`${base}/blobs/stats?details=1`));
    assert.equal(stats.totalBytes, 0);
    assert.equal(stats.referencedBytes, bytes.length);
    assert.equal(stats.referenceCount, 1);
    assert.equal(stats.brokenReferenceCount, 0);
    assert.equal(stats.references[0].storageKind, 'reference');
    assert.equal(stats.references[0].available, true);
    const publicJson = JSON.stringify({ localStatus, stats });
    assert.equal(publicJson.includes(source), false);
    assert.equal(publicJson.includes(sourceDir), false);
    assert.equal(publicJson.includes('sourcePath'), false);
    assert.equal(publicJson.includes('fingerprint'), false);

    // The legacy filename-based document API must not provide a side door to
    // the private catalog (or let a renderer overwrite it).
    assert.equal((await fetch(`${base}/load/blob_references.json`)).status, 404);
    const listedDocuments = await json(await fetch(`${base}/list`));
    assert.equal(listedDocuments.includes('blob_references.json'), false);
    assert.equal(listedDocuments.includes('blob_metadata.json'), false);
    assert.equal(listedDocuments.some((name) => name.startsWith('.')), false);
    const overwriteCatalog = await fetch(`${base}/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            filename: 'blob_references.json',
            content: { references: {} }
        })
    });
    assert.equal(overwriteCatalog.status, 403);
    const migrationDocument = 'legacy-profile-document.json';
    const savedMigrationDocument = await fetch(`${base}/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: migrationDocument, content: { migrated: true } })
    });
    assert.equal(savedMigrationDocument.status, 200);
    assert.equal((await fetch(`${base}/file/${migrationDocument}`, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(`${base}/load/${migrationDocument}`)).status, 404);
    assert.equal((await fetch(`${base}/file/blob_references.json`, { method: 'DELETE' })).status, 404,
        'the migration cleanup route cannot delete reserved storage catalogs');
    assert.equal((await fetch(`${base}/blob/${completed.hash}`, { method: 'HEAD' })).status, 200);

    // Cancelling immediately after launch fences a queued/active hash and does
    // not publish a partially verified reference.
    const cancelledSource = path.join(sourceDir, 'cancelled-sparse.bin');
    const cancelledHandle = await fs.open(cancelledSource, 'w');
    await cancelledHandle.truncate(512 * 1024 * 1024);
    await cancelledHandle.close();
    const cancelledStat = await fs.stat(cancelledSource);
    const cancelledPrepared = started.createFileReferenceToken(cancelledSource, {
        expectedSize: cancelledStat.size,
        expectedLastModified: cancelledStat.mtimeMs
    });
    const cancelledLaunch = await json(await fetch(`${base}/references/jobs`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Grid-Reference-Token': cancelledPrepared.token
        },
        body: '{}'
    }));
    await json(await fetch(`${base}/references/jobs/${cancelledLaunch.jobId}`, { method: 'DELETE' }));
    const cancelledJob = await waitForReferenceJob(base, cancelledLaunch.jobId);
    assert.equal(cancelledJob.state, 'cancelled');
    assert.equal(cancelledJob.hash, null);

    const changedSource = path.join(sourceDir, 'changed.bin');
    await fs.writeFile(changedSource, Buffer.from('change me after hashing'));
    const changed = await createReference(started, base, changedSource);
    await fs.writeFile(changedSource, Buffer.from('this is no longer the registered content'));
    const changedStatus = await json(await fetch(`${base}/blob/${changed.hash}/status`));
    const changedStatusResponse = await fetch(`${base}/blob/${changed.hash}/status`);
    assert.equal(changedStatusResponse.headers.get('cache-control'), 'no-store');
    assert.equal(changedStatus.storageKind, 'missing');
    assert.equal(changedStatus.referenced, true);
    assert.equal(changedStatus.available, false);
    assert.equal(changedStatus.broken, true);
    assert.equal(changedStatus.reason, 'source-changed');
    const removedChangedReference = await json(await fetch(`${base}/blob/${changed.hash}`, {
        method: 'DELETE'
    }));
    assert.equal(removedChangedReference.deletedReference, true);
    assert.equal(removedChangedReference.deletedCopy, false);
    assert.deepEqual(await fs.readFile(changedSource),
        Buffer.from('this is no longer the registered content'),
        'deleting Grid local data never deletes the original outside Grid');
    assert.equal((await fetch(`${base}/blob/${changed.hash}/status?passive=1`)).status, 200);
    assert.equal((await json(await fetch(`${base}/blob/${changed.hash}/status?passive=1`))).reason,
        'not-found');
    const changedResponse = await fetch(`${base}/blob/${changed.hash}`, { method: 'HEAD' });
    assert.equal(changedResponse.status, 404);
    assert.equal(changedResponse.headers.get('cache-control'), 'no-store');

    const deletedSource = path.join(sourceDir, 'deleted.bin');
    await fs.writeFile(deletedSource, Buffer.from('delete me after hashing'));
    const deleted = await createReference(started, base, deletedSource);
    await fs.unlink(deletedSource);
    const passiveBeforeVerification = await json(await fetch(
        `${base}/blob/${deleted.hash}/status?passive=1`));
    assert.equal(passiveBeforeVerification.available, true,
        'passive startup status trusts last-known health without opening the retained path');
    const passiveHeadBeforeVerification = await fetch(`${base}/blob/${deleted.hash}`, {
        method: 'HEAD'
    });
    assert.equal(passiveHeadBeforeVerification.status, 200,
        'startup HEAD probes must not open a retained path');
    assert.equal(Number(passiveHeadBeforeVerification.headers.get('content-length')),
        Buffer.byteLength('delete me after hashing'));
    const deletedStatus = await json(await fetch(`${base}/blob/${deleted.hash}/status`));
    assert.equal(deletedStatus.reason, 'source-missing');
    assert.equal(deletedStatus.available, false);
    const passiveAfterVerification = await json(await fetch(
        `${base}/blob/${deleted.hash}/status?passive=1`));
    assert.equal(passiveAfterVerification.available, false,
        'an explicit verification persists health for later passive startup checks');

    // A managed copy always wins over a same-hash reference, even after the
    // external source disappears.
    const managedSource = path.join(sourceDir, 'managed-wins.bin');
    const managedBytes = Buffer.from('managed copy precedence');
    await fs.writeFile(managedSource, managedBytes);
    const managedReference = await createReference(started, base, managedSource);
    await json(await fetch(`${base}/blob/${managedReference.hash}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/octet-stream',
            'X-Grid-Blob-Origin': 'owned'
        },
        body: managedBytes
    }));
    await fs.unlink(managedSource);
    const managedStatus = await json(await fetch(`${base}/blob/${managedReference.hash}/status`));
    assert.equal(managedStatus.storageKind, 'copy');
    assert.equal(managedStatus.referenced, false);
    assert.deepEqual(
        Buffer.from(await (await fetch(`${base}/blob/${managedReference.hash}`)).arrayBuffer()),
        managedBytes);

    await closeStartedServer(started);
    started = null;
    const catalogPath = path.join(dataDir, 'blob_references.json');
    const catalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
    const oldTimestamp = Date.now() - (2 * 60 * 60 * 1000);
    for (const reference of Object.values(catalog.references)) {
        reference.createdAt = oldTimestamp;
        reference.lastAccessAt = oldTimestamp;
    }
    await fs.writeFile(catalogPath, JSON.stringify(catalog, null, 2));

    started = await startServer(31000 + (process.pid % 1000), dataDir);
    base = `http://127.0.0.1:${started.port}/api/storage`;
    const restartedStatus = await json(await fetch(`${base}/blob/${completed.hash}/status`));
    assert.equal(restartedStatus.storageKind, 'reference');
    assert.equal(restartedStatus.available, true);

    const gc = await json(await fetch(`${base}/blobs/gc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep: [] })
    }));
    assert.ok(gc.deletedReferences >= 3, JSON.stringify(gc));
    assert.deepEqual(await fs.readFile(source), bytes);
    assert.equal((await fetch(`${base}/blob/${completed.hash}`, { method: 'HEAD' })).status, 404);
    const afterGcCatalog = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
    assert.equal(afterGcCatalog.references[completed.hash], undefined);
});

test('native missing-file recovery recursively repairs references without exposing paths', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-recovery-storage-'));
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-recovery-sources-'));
    const searchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-recovery-search-'));
    let started = await startServer(32000 + (process.pid % 1000), dataDir);
    let base = `http://127.0.0.1:${started.port}/api/storage`;
    t.after(async () => {
        await closeStartedServer(started);
        await fs.rm(dataDir, { recursive: true, force: true });
        await fs.rm(sourceDir, { recursive: true, force: true });
        await fs.rm(searchRoot, { recursive: true, force: true });
    });

    const firstBytes = Buffer.from('first missing reference payload');
    const secondBytes = Buffer.from('second payload with a different size');
    const unknownSizeBytes = Buffer.from('legacy manifest without a stored byte count');
    const firstSource = path.join(sourceDir, 'first-original.bin');
    const secondSource = path.join(sourceDir, 'second-original.bin');
    const unknownSizeSource = path.join(sourceDir, 'legacy-original.bin');
    await fs.writeFile(firstSource, firstBytes);
    await fs.writeFile(secondSource, secondBytes);
    await fs.writeFile(unknownSizeSource, unknownSizeBytes);
    const first = await createReference(started, base, firstSource, { spaceKey: 'recovery-space' });
    const second = await createReference(started, base, secondSource, { spaceKey: 'recovery-space' });

    const beforeCatalog = JSON.parse(
        await fs.readFile(path.join(dataDir, 'blob_references.json'), 'utf8'));
    const nested = path.join(searchRoot, 'nested', 'renamed');
    await fs.mkdir(nested, { recursive: true });
    const recoveredFirst = path.join(nested, 'unrelated-name-a.dat');
    const recoveredSecond = path.join(searchRoot, 'unrelated-name-b.dat');
    const recoveredUnknownSize = path.join(nested, 'legacy-renamed-without-size.dat');
    await fs.rename(firstSource, recoveredFirst);
    await fs.rename(secondSource, recoveredSecond);
    await fs.rename(unknownSizeSource, recoveredUnknownSize);
    await fs.writeFile(path.join(searchRoot, 'same-size-wrong-hash.dat'),
        Buffer.alloc(firstBytes.length, 0x78));

    assert.equal((await fetch(`${base}/blob/${first.hash}/status`).then((r) => r.json())).broken, true);
    assert.equal((await fetch(`${base}/blob/${second.hash}/status`).then((r) => r.json())).broken, true);
    const launched = started.startMissingFileSearch(searchRoot, [
        { hash: first.hash, size: first.size },
        { hash: second.hash, size: second.size },
        { hash: first.hash, size: first.size },
        { hash: sha256(unknownSizeBytes), size: null }
    ]);
    assert.match(launched.jobId, /^[0-9a-f-]{36}$/i);
    const completed = await waitForRecoveryJob(base, launched.jobId);
    assert.equal(completed.state, 'complete');
    assert.equal(completed.totalTargets, 3);
    assert.equal(completed.matchedCount, 3);
    assert.equal(completed.remainingCount, 0);
    assert.equal(completed.matches.length, completed.matchedCount);
    assert.ok(completed.hashedFiles <= completed.candidateFiles);
    assert.ok(completed.candidateFiles <= completed.scannedFiles);
    assert.deepEqual(
        completed.matches.map((match) => match.hash).sort(),
        [first.hash, second.hash, sha256(unknownSizeBytes)].sort());
    assert.ok(completed.matches.every((match) => match.storageKind === 'reference'));
    assert.equal(completed.matches.find((match) =>
        match.hash === sha256(unknownSizeBytes))?.size, unknownSizeBytes.length);

    const publicJob = JSON.stringify({ launched, completed });
    for (const privateValue of [
        searchRoot,
        recoveredFirst,
        recoveredSecond,
        recoveredUnknownSize,
        'sourcePath',
        'rootPath',
        'fingerprint'
    ]) {
        assert.equal(publicJob.includes(privateValue), false, privateValue);
    }
    assert.equal((await fetch(`${base}/recovery/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rootPath: searchRoot, targets: [] })
    })).status, 404);

    assert.deepEqual(
        Buffer.from(await (await fetch(`${base}/blob/${first.hash}`)).arrayBuffer()),
        firstBytes);
    assert.deepEqual(
        Buffer.from(await (await fetch(`${base}/blob/${second.hash}`)).arrayBuffer()),
        secondBytes);
    assert.deepEqual(
        Buffer.from(await (await fetch(
            `${base}/blob/${sha256(unknownSizeBytes)}`)).arrayBuffer()),
        unknownSizeBytes);
    await assert.rejects(fs.access(path.join(dataDir, 'blobs', first.hash)), { code: 'ENOENT' });
    await assert.rejects(fs.access(path.join(dataDir, 'blobs', second.hash)), { code: 'ENOENT' });

    const afterCatalog = JSON.parse(
        await fs.readFile(path.join(dataDir, 'blob_references.json'), 'utf8'));
    for (const result of [first, second]) {
        assert.equal(afterCatalog.references[result.hash].createdAt,
            beforeCatalog.references[result.hash].createdAt);
        assert.equal(afterCatalog.references[result.hash].spaceKey, 'recovery-space');
    }
    assert.equal(afterCatalog.references[sha256(unknownSizeBytes)].size,
        unknownSizeBytes.length);

    // A stale UI target cannot replace a reference that is healthy again.
    const stale = started.startMissingFileSearch(searchRoot, [
        { hash: first.hash, size: first.size }
    ]);
    const staleStatus = await waitForRecoveryJob(base, stale.jobId);
    assert.equal(staleStatus.totalTargets, 0);
    assert.equal(staleStatus.matchedCount, 0);
    const afterStaleCatalog = JSON.parse(
        await fs.readFile(path.join(dataDir, 'blob_references.json'), 'utf8'));
    assert.equal(afterStaleCatalog.references[first.hash].sourcePath,
        afterCatalog.references[first.hash].sourcePath);

    await closeStartedServer(started);
    started = null;
    started = await startServer(33000 + (process.pid % 1000), dataDir);
    base = `http://127.0.0.1:${started.port}/api/storage`;
    assert.equal((await json(await fetch(`${base}/blob/${first.hash}/status`))).available, true);
    assert.equal((await json(await fetch(`${base}/blob/${second.hash}/status`))).available, true);
    assert.equal((await json(await fetch(
        `${base}/blob/${sha256(unknownSizeBytes)}/status`))).available, true);
});

test('known-location recovery rechecks exact private source paths without enumerating folders', async (t) => {
    const container = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-known-location-recovery-'));
    const dataDir = path.join(container, 'grid-data');
    const sourceDir = path.join(container, 'sources');
    await fs.mkdir(sourceDir, { recursive: true });
    const started = await startServer(32500 + (process.pid % 1000), dataDir);
    const base = `http://127.0.0.1:${started.port}/api/storage`;
    t.after(async () => {
        await closeStartedServer(started);
        await fs.rm(container, { recursive: true, force: true });
    });

    const bytes = Buffer.from('same bytes restored at the exact original path');
    const source = path.join(sourceDir, 'original.bin');
    await fs.writeFile(source, bytes);
    const reference = await createReference(started, base, source);

    // Replacing the inode breaks the stored fingerprint even when the bytes
    // are identical. The quick pass must verify the full hash before adopting
    // this new generation at the same private path.
    await fs.rename(source, path.join(sourceDir, 'old-generation.bin'));
    await fs.writeFile(source, bytes);
    assert.equal((await json(await fetch(
        `${base}/blob/${reference.hash}/status`))).broken, true);

    const launched = started.startKnownLocationMissingFileSearch([
        { hash: reference.hash, size: bytes.length },
        { hash: 'e'.repeat(64), size: bytes.length }
    ]);
    const completed = await waitForRecoveryJob(base, launched.jobId);
    assert.equal(completed.state, 'complete');
    assert.equal(completed.scannedDirectories, 0);
    assert.equal(completed.scannedFiles, 1);
    assert.equal(completed.matchedCount, 1);
    assert.equal(completed.matches[0].hash, reference.hash);
    assert.equal(completed.remainingCount, 1);
    assert.equal(JSON.stringify({ launched, completed }).includes(sourceDir), false);
    assert.equal(JSON.stringify({ launched, completed }).includes('sourcePath'), false);
    assert.deepEqual(
        Buffer.from(await (await fetch(`${base}/blob/${reference.hash}`)).arrayBuffer()),
        bytes);
});

test('a requested reference self-heals after only its filesystem device id changes', async (t) => {
    const container = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-reference-device-drift-'));
    const dataDir = path.join(container, 'grid-data');
    const sourceDir = path.join(container, 'sources');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(sourceDir, { recursive: true });
    const bytes = Buffer.from('same content after an APFS device renumber');
    const hash = sha256(bytes);
    const wrongHash = 'f'.repeat(64);
    const requestedSource = path.join(sourceDir, 'original.bin');
    await fs.writeFile(requestedSource, bytes);
    const source = await fs.realpath(requestedSource);
    const stat = syncFs.statSync(source, { bigint: true });
    const currentDevice = String(stat.dev);
    const staleDevice = String(BigInt(currentDevice) + 1n);
    await fs.writeFile(path.join(dataDir, 'blob_references.json'), JSON.stringify({
        version: 1,
        references: {
            [hash]: {
                sourcePath: source,
                size: bytes.length,
                fingerprint: {
                    dev: staleDevice,
                    ino: String(stat.ino),
                    size: String(stat.size),
                    mtimeNs: String(stat.mtimeNs),
                    ctimeNs: String(stat.ctimeNs)
                },
                origin: 'owned',
                spaceKey: 'device-drift-test',
                createdAt: Date.now(),
                lastAccessAt: Date.now()
            },
            [wrongHash]: {
                sourcePath: source,
                size: bytes.length,
                fingerprint: {
                    dev: staleDevice,
                    ino: String(stat.ino),
                    size: String(stat.size),
                    mtimeNs: String(stat.mtimeNs),
                    ctimeNs: String(stat.ctimeNs)
                },
                origin: 'owned',
                spaceKey: 'device-drift-mismatch-test',
                createdAt: Date.now(),
                lastAccessAt: Date.now()
            }
        }
    }));

    const started = await startServer(32600 + (process.pid % 1000), dataDir);
    const base = `http://127.0.0.1:${started.port}/api/storage`;
    t.after(async () => {
        await closeStartedServer(started);
        await fs.rm(container, { recursive: true, force: true });
    });

    const before = await json(await fetch(`${base}/blob/${hash}/status`));
    assert.equal(before.available, false);
    assert.equal(before.reason, 'source-device-changed');

    // A background existence probe must not read and re-hash the source.
    assert.equal((await fetch(`${base}/blob/${hash}`, { method: 'HEAD' })).status, 410);
    assert.equal((await json(await fetch(`${base}/blob/${hash}/status`))).available, false);

    // Startup can explicitly repair the exact retained source before deciding
    // that it needs an offline peer. The content hash, not the drifted metadata,
    // remains authoritative.
    const startupRepair = await json(await fetch(`${base}/blob/${hash}/revalidate`, {
        method: 'POST'
    }));
    assert.equal(startupRepair.repaired, true);
    assert.equal(startupRepair.available, true);

    // Stable path metadata is only a reason to try the full hash. It never
    // authorizes bytes whose content does not match the requested key.
    assert.equal((await fetch(`${base}/blob/${wrongHash}`)).status, 410);
    assert.equal((await json(await fetch(`${base}/blob/${wrongHash}/status`))).available, false);

    const response = await fetch(`${base}/blob/${hash}`);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal((await json(await fetch(`${base}/blob/${hash}/status`))).available, true);

    const repaired = JSON.parse(await fs.readFile(
        path.join(dataDir, 'blob_references.json'), 'utf8'));
    assert.equal(repaired.references[hash].fingerprint.dev, currentDevice);
});

test('an explicit startup check repairs metadata-only ctime drift durably', async (t) => {
    const container = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-reference-ctime-drift-'));
    const dataDir = path.join(container, 'grid-data');
    const sourceDir = path.join(container, 'sources');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(sourceDir, { recursive: true });
    const bytes = Buffer.from('same content after metadata-only ctime drift');
    const hash = sha256(bytes);
    const requestedSource = path.join(sourceDir, 'original.bin');
    await fs.writeFile(requestedSource, bytes);
    const source = await fs.realpath(requestedSource);
    const stat = syncFs.statSync(source, { bigint: true });
    const staleCtime = String(stat.ctimeNs + 1n);
    await fs.writeFile(path.join(dataDir, 'blob_references.json'), JSON.stringify({
        version: 1,
        references: {
            [hash]: {
                sourcePath: source,
                size: bytes.length,
                fingerprint: {
                    dev: String(stat.dev),
                    ino: String(stat.ino),
                    size: String(stat.size),
                    mtimeNs: String(stat.mtimeNs),
                    ctimeNs: staleCtime
                },
                origin: 'owned',
                spaceKey: 'ctime-drift-test',
                createdAt: Date.now(),
                lastAccessAt: Date.now()
            }
        }
    }));

    const started = await startServer(32700 + (process.pid % 1000), dataDir);
    const base = `http://127.0.0.1:${started.port}/api/storage`;
    t.after(async () => {
        await closeStartedServer(started);
        await fs.rm(container, { recursive: true, force: true });
    });

    const before = await json(await fetch(`${base}/blob/${hash}/status`));
    assert.equal(before.available, false);
    assert.equal(before.reason, 'source-changed');
    assert.equal((await fetch(`${base}/blob/${hash}`, { method: 'HEAD' })).status, 410);

    const repairedStatus = await json(await fetch(`${base}/blob/${hash}/revalidate`, {
        method: 'POST'
    }));
    assert.equal(repairedStatus.repaired, true);
    assert.equal(repairedStatus.available, true);
    assert.deepEqual(
        Buffer.from(await (await fetch(`${base}/blob/${hash}`)).arrayBuffer()),
        bytes);

    const catalog = JSON.parse(await fs.readFile(
        path.join(dataDir, 'blob_references.json'), 'utf8'));
    assert.equal(catalog.references[hash].fingerprint.ctimeNs, String(stat.ctimeNs));
});

test('server shutdown cancels recovery before the final catalog commit', async (t) => {
    const container = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-recovery-shutdown-'));
    const dataDir = path.join(container, 'grid-data');
    const searchRoot = path.join(container, 'search');
    await fs.mkdir(searchRoot, { recursive: true });
    const canonicalSearchRoot = await fs.realpath(searchRoot);

    const bytes = Buffer.from('match staged while directory close is pending');
    const hash = sha256(bytes);
    await fs.writeFile(path.join(searchRoot, 'match.bin'), bytes);

    let first = await startServer(33500 + (process.pid % 1000), dataDir);
    let replacement = null;
    const originalOpendir = syncFs.promises.opendir;
    let signalDirectoryClose;
    const directoryCloseStarted = new Promise((resolve) => { signalDirectoryClose = resolve; });
    let releaseDirectoryClose;
    const directoryCloseGate = new Promise((resolve) => { releaseDirectoryClose = resolve; });
    syncFs.promises.opendir = async (...args) => {
        const directory = await originalOpendir(...args);
        if (path.resolve(args[0]) !== canonicalSearchRoot) return directory;
        return {
            [Symbol.asyncIterator]() {
                return directory[Symbol.asyncIterator]();
            },
            async close() {
                signalDirectoryClose();
                await directoryCloseGate;
                try { await directory.close(); } catch { /* for-await already closed it */ }
            }
        };
    };
    t.after(async () => {
        releaseDirectoryClose();
        syncFs.promises.opendir = originalOpendir;
        await closeStartedServer(first);
        await closeStartedServer(replacement);
        await fs.rm(container, { recursive: true, force: true });
    });

    const launched = first.startMissingFileSearch(searchRoot, [{ hash, size: bytes.length }]);
    await Promise.race([
        directoryCloseStarted,
        new Promise((_, reject) => setTimeout(() => reject(
            new Error('Timed out waiting for recovery directory close')), 5000))
    ]);

    await closeStartedServer(first);
    first = null;
    replacement = await startServer(33600 + (process.pid % 1000), dataDir);
    releaseDirectoryClose();

    const cancelled = await launched.done;
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.matchedCount, 0);
    assert.equal(cancelled.remainingCount, 1);

    const catalog = JSON.parse(
        await fs.readFile(path.join(dataDir, 'blob_references.json'), 'utf8'));
    assert.equal(catalog.references[hash], undefined);
});

test('missing-file recovery validates scope, skips backend data, and cancels safely', async (t) => {
    const container = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-recovery-safety-'));
    const dataDir = path.join(container, 'grid-data');
    const searchRoot = path.join(container, 'search');
    await fs.mkdir(searchRoot, { recursive: true });
    const started = await startServer(34000 + (process.pid % 1000), dataDir);
    const base = `http://127.0.0.1:${started.port}/api/storage`;
    t.after(async () => {
        await closeStartedServer(started);
        await fs.rm(container, { recursive: true, force: true });
    });

    const regularFile = path.join(searchRoot, 'regular-file.bin');
    const regularBytes = Buffer.from('ordinary file');
    await fs.writeFile(regularFile, regularBytes);
    const validTarget = { hash: sha256(Buffer.from('not present')), size: 11 };
    assert.throws(() => started.startMissingFileSearch('relative/path', [validTarget]),
        /cannot be searched/i);
    assert.throws(() => started.startMissingFileSearch(regularFile, [validTarget]),
        /cannot be searched/i);
    assert.throws(() => started.startMissingFileSearch(dataDir, [validTarget]),
        /cannot be searched/i);
    assert.throws(() => started.startMissingFileSearch(searchRoot, []), /at least one/i);
    assert.throws(() => started.startMissingFileSearch(searchRoot, [{
        hash: validTarget.hash.toUpperCase(),
        size: validTarget.size
    }]), /valid SHA-256/i);
    assert.throws(() => started.startMissingFileSearch(searchRoot, [{
        hash: validTarget.hash,
        size: -1
    }]), /valid SHA-256/i);
    assert.throws(() => started.startMissingFileSearch(searchRoot, [{
        hash: validTarget.hash,
        size: String(validTarget.size)
    }]), /valid SHA-256/i);
    assert.throws(() => started.startMissingFileSearch(searchRoot, [
        validTarget,
        { hash: validTarget.hash, size: validTarget.size + 1 }
    ]), /conflicting sizes/i);

    if (process.platform !== 'win32') {
        const symlinkRoot = path.join(container, 'search-link');
        await fs.symlink(searchRoot, symlinkRoot, 'dir');
        assert.throws(() => started.startMissingFileSearch(symlinkRoot, [validTarget]),
            /cannot be searched/i);

        // A parent directory swapped after hashing must not move a durable
        // reference outside the folder grant at the final catalog commit.
        const swapRoot = path.join(container, 'swap-root');
        const movedRoot = path.join(container, 'swap-root-moved');
        await fs.mkdir(swapRoot);
        const swapBytes = Buffer.from('exact match staged before its parent is swapped');
        const exactPath = path.join(swapRoot, 'a-exact.bin');
        await fs.writeFile(exactPath, swapBytes);
        const canonicalExactPath = await fs.realpath(exactPath);
        // Swap as soon as the bytes have been read, before the recovery job
        // can validate and commit their reference. Directory iteration order
        // and the time needed to hash another file must not decide this race.
        let parentSwapped = false;
        const createReadStream = syncFs.createReadStream;
        const recoveryStream = t.mock.method(syncFs, 'createReadStream', (sourcePath, options) => {
            const stream = createReadStream(sourcePath, options);
            if (sourcePath === canonicalExactPath) stream.once('end', () => {
                syncFs.renameSync(swapRoot, movedRoot);
                syncFs.symlinkSync(movedRoot, swapRoot, 'dir');
                parentSwapped = true;
            });
            return stream;
        });
        const swapped = started.startMissingFileSearch(swapRoot, [{
            hash: sha256(swapBytes),
            size: swapBytes.length
        }]);
        const swappedStatus = await swapped.done;
        recoveryStream.mock.restore();
        assert.equal(parentSwapped, true, 'the parent changes before the catalog commit');
        assert.equal(swappedStatus.state, 'complete');
        assert.equal(swappedStatus.hashedFiles, 1, 'the real file was hashed before its reference was rejected');
        assert.equal(swappedStatus.matchedCount, 0);
        assert.equal(swappedStatus.remainingCount, 1);
        assert.equal((await json(await fetch(
            `${base}/blob/${sha256(swapBytes)}/status`))).available, false);
    }

    const wrongSize = started.startMissingFileSearch(searchRoot, [validTarget, validTarget]);
    const wrongSizeStatus = await waitForRecoveryJob(base, wrongSize.jobId);
    assert.equal(wrongSizeStatus.state, 'complete');
    assert.equal(wrongSizeStatus.totalTargets, 1);
    assert.equal(wrongSizeStatus.scannedFiles, 1);
    assert.equal(wrongSizeStatus.candidateFiles, 0);
    assert.equal(wrongSizeStatus.hashedFiles, 0);
    assert.equal(wrongSizeStatus.hashedBytes, 0);

    const sameSizeTarget = {
        hash: sha256(Buffer.alloc(regularBytes.length, 0x7a)),
        size: regularBytes.length
    };
    const wrongHash = started.startMissingFileSearch(searchRoot, [sameSizeTarget]);
    const wrongHashStatus = await waitForRecoveryJob(base, wrongHash.jobId);
    assert.equal(wrongHashStatus.candidateFiles, 1);
    assert.equal(wrongHashStatus.hashedFiles, 1);
    assert.equal(wrongHashStatus.matchedCount, 0);
    assert.equal(wrongHashStatus.remainingCount, 1);

    const knownUpgradeHash = sha256(regularBytes);
    const knownUpgrade = started.startMissingFileSearch(searchRoot, [
        { hash: knownUpgradeHash },
        { hash: knownUpgradeHash, size: regularBytes.length }
    ]);
    const knownUpgradeStatus = await waitForRecoveryJob(base, knownUpgrade.jobId);
    assert.equal(knownUpgradeStatus.totalTargets, 1);
    assert.equal(knownUpgradeStatus.matchedCount, 1);
    assert.equal(knownUpgradeStatus.matches[0].size, regularBytes.length);

    const privateBytes = Buffer.from('only inside the backend data directory');
    const privatePath = path.join(dataDir, 'private-match.bin');
    await fs.writeFile(privatePath, privateBytes);
    const privateTarget = { hash: sha256(privateBytes), size: privateBytes.length };
    const skipsData = started.startMissingFileSearch(container, [privateTarget]);
    const skipsDataStatus = await waitForRecoveryJob(base, skipsData.jobId);
    assert.equal(skipsDataStatus.state, 'complete');
    assert.equal(skipsDataStatus.matchedCount, 0);
    assert.equal(skipsDataStatus.remainingCount, 1);
    assert.ok(skipsDataStatus.skippedEntries >= 1);
    assert.equal((await json(await fetch(
        `${base}/blob/${privateTarget.hash}/status`))).available, false);

    const cancelPath = path.join(searchRoot, 'cancelled-sparse.bin');
    const cancelHandle = await fs.open(cancelPath, 'w');
    await cancelHandle.truncate(512 * 1024 * 1024);
    await cancelHandle.close();
    const cancelTarget = { hash: 'f'.repeat(64), size: 512 * 1024 * 1024 };
    const cancellable = started.startMissingFileSearch(searchRoot, [cancelTarget]);
    assert.equal(started.cancelMissingFileSearch(cancellable.jobId), true);
    const cancelled = await cancellable.done;
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.matchedCount, 0);
    const cancelledJson = JSON.stringify(cancelled);
    assert.equal(cancelledJson.includes(searchRoot), false);
    assert.equal(cancelledJson.includes('sourcePath'), false);
    assert.equal(cancelledJson.includes('fingerprint'), false);
});

test('a data directory has one live server owner and is reusable after close', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-data-lock-'));
    const lockDir = path.join(dataDir, '.grid-server.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json'), JSON.stringify({
        pid: 2_147_483_647,
        instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        createdAt: 0
    }));
    const staleAt = new Date(Date.now() - 60_000);
    await fs.utimes(lockDir, staleAt, staleAt);
    let first = null;
    let restarted = null;
    try {
        first = await startServer(28000 + (process.pid % 1000), dataDir);
        assert.throws(
            () => startServer(first.port + 1, dataDir),
            (error) => error?.code === 'EGRIDDATAINUSE'
        );
        await new Promise((resolve) => first.wss.close(resolve));
        await new Promise((resolve) => first.server.close(resolve));
        first = null;
        await assert.rejects(fs.access(path.join(dataDir, '.grid-server.lock')), { code: 'ENOENT' });

        restarted = await startServer(29000 + (process.pid % 1000), dataDir);
        assert.ok(restarted.port > 0);
    } finally {
        if (first) {
            await new Promise((resolve) => first.wss.close(resolve));
            await new Promise((resolve) => first.server.close(resolve));
        }
        if (restarted) {
            await new Promise((resolve) => restarted.wss.close(resolve));
            await new Promise((resolve) => restarted.server.close(resolve));
        }
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('concurrent stale-lock reclaim elects exactly one server writer', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-data-lock-race-'));
    const lockDir = path.join(dataDir, '.grid-server.lock');
    const goFile = path.join(dataDir, 'go');
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.json'), JSON.stringify({
        pid: 2_147_483_647,
        instanceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        createdAt: 0
    }));
    const staleAt = new Date(Date.now() - 60_000);
    await fs.utimes(lockDir, staleAt, staleAt);

    const serverModule = new URL('../server/server.js', import.meta.url).href;
    const childSource = `
        import fs from 'node:fs';
        import { startServer } from ${JSON.stringify(serverModule)};
        console.log('READY');
        while (!fs.existsSync(process.env.GRID_LOCK_RACE_GO)) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        try {
            const started = await startServer(Number(process.env.GRID_LOCK_RACE_PORT), process.env.GRID_LOCK_RACE_DIR);
            console.log('ACQUIRED');
            await new Promise((resolve) => setTimeout(resolve, 400));
            await new Promise((resolve) => started.wss.close(resolve));
            await new Promise((resolve) => started.server.close(resolve));
        } catch (error) {
            if (error?.code !== 'EGRIDDATAINUSE') throw error;
            console.log('BLOCKED');
        }
    `;
    const launch = (port) => {
        const child = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
            env: {
                ...process.env,
                GRID_DISABLE_P2P: 'true',
                GRID_LOCK_RACE_DIR: dataDir,
                GRID_LOCK_RACE_GO: goFile,
                GRID_LOCK_RACE_PORT: String(port)
            },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        let markReady;
        let rejectReady;
        let readySeen = false;
        const ready = new Promise((resolve, reject) => {
            markReady = () => {
                readySeen = true;
                resolve();
            };
            rejectReady = reject;
        });
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
            if (stdout.includes('READY')) markReady();
        });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        const done = new Promise((resolve, reject) => {
            child.on('error', (error) => {
                rejectReady(error);
                reject(error);
            });
            child.on('exit', (code) => {
                if (!readySeen) rejectReady(new Error(`Lock contender exited before ready: ${stderr || stdout}`));
                if (code === 0) resolve(stdout);
                else reject(new Error(`Lock contender exited ${code}: ${stderr || stdout}`));
            });
        });
        return { ready, done };
    };

    try {
        const first = launch(30000 + (process.pid % 500));
        const second = launch(30500 + (process.pid % 500));
        await Promise.all([first.ready, second.ready]);
        await fs.writeFile(goFile, 'go');
        const outputs = await Promise.all([first.done, second.done]);
        assert.equal(outputs.filter((output) => output.includes('ACQUIRED')).length, 1);
        assert.equal(outputs.filter((output) => output.includes('BLOCKED')).length, 1);
    } finally {
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test('P2PManager.stop releases file discovery and timer resources', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-p2p-stop-'));
    const previousNoUdp = process.env.GRID_P2P_NO_UDP;
    process.env.GRID_P2P_NO_UDP = 'true';
    const manager = new P2PManager('lifecycle-test', 39999, dataDir);
    try {
        await manager.start();
        const presenceFile = manager.presenceFile;
        assert.ok(presenceFile);
        await fs.access(presenceFile);
        assert.ok(manager.presenceInterval);
        assert.ok(manager.pruneInterval);
        assert.ok(manager.fsWatcher);

        manager.stop();
        assert.equal(manager.presenceInterval, null);
        assert.equal(manager.broadcastInterval, null);
        assert.equal(manager.pruneInterval, null);
        assert.equal(manager.fsWatcher, null);
        assert.equal(manager.presenceFile, null);
        await assert.rejects(fs.access(presenceFile), { code: 'ENOENT' });
    } finally {
        manager.stop();
        if (previousNoUdp === undefined) delete process.env.GRID_P2P_NO_UDP;
        else process.env.GRID_P2P_NO_UDP = previousNoUdp;
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});
