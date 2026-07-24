import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createHash, webcrypto } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

import {
    BOOTSTRAP_PURPOSE,
    CodeServerRuntime,
    IdeHost,
    MANAGED_CODE_SERVER,
    MANAGED_RUNTIMES,
    MAX_TRANSFER_BYTES,
    TokenProxy,
    createServerAddon,
    defaultIdeFlavor,
    isWindowsPipePath,
    minimalChildEnvironment,
    resolveCodeServerBinary,
    safeImportDirectory,
    safeImportFileName
} from '../server/index.js';
import { discoverAddons } from '../../../../server/addons.js';
import clientDefinition, {
    base64ToBytes,
    bytesToBase64,
    dragCarriesInventoryFiles,
    manifest as clientManifest,
    partitionOversizedImports,
    planWorkspaceImports,
    readInventoryDragPayload,
    resolveIdeWebSocketURL
} from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_ID = 'test-profile-1234';
const POSIX_ONLY = process.platform === 'win32' ? 'POSIX sockets and stub binaries' : false;

const STUB_BINARY_SOURCE = `#!/usr/bin/env node
const fsm = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9-stub'); process.exit(0); }
const workspace = args[args.length - 1];
fsm.writeFileSync(require('path').join(workspace, 'stub-env.json'), JSON.stringify({
    xdgData: process.env.XDG_DATA_HOME || null,
    args
}));
const socketPath = args[args.indexOf('--socket') + 1];
try { fsm.unlinkSync(socketPath); } catch { /* fresh socket */ }
require('http').createServer((request, response) => {
    response.statusCode = 200;
    response.end('stub-ok:' + request.url);
}).listen(socketPath);
process.on('SIGTERM', () => process.exit(0));
`;

function toHex(value) {
    return [...new Uint8Array(value)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function createIdentity() {
    return await webcrypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
    );
}

async function createSignedProof(data, identity) {
    return {
        data,
        signature: toHex(await webcrypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            identity.privateKey,
            new TextEncoder().encode(JSON.stringify(data))
        )),
        signer: toHex(await webcrypto.subtle.exportKey('raw', identity.publicKey))
    };
}

class FakeSocket extends EventEmitter {
    constructor() {
        super();
        this.readyState = 1;
        this.sent = [];
        this.closed = null;
    }

    send(raw) {
        this.sent.push(JSON.parse(raw));
    }

    close(code = 1000, reason = '') {
        if (this.closed) return;
        this.closed = { code, reason };
        this.readyState = 3;
        this.emit('close');
    }

    deliver(message) {
        this.emit('message', Buffer.from(JSON.stringify(message)));
    }
}

async function until(check, message = 'condition was not reached', timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
        try {
            const value = check();
            if (value) return value;
        } catch (error) {
            lastError = error;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (lastError) throw lastError;
    assert.fail(message);
}

function lastMessage(socket, type) {
    for (let index = socket.sent.length - 1; index >= 0; index--) {
        if (socket.sent[index].type === type) return socket.sent[index];
    }
    return null;
}

async function pairSocket(host, identity, { profileId = PROFILE_ID } = {}) {
    const socket = new FakeSocket();
    host.attachSocket(socket);
    const first = await until(() => lastMessage(socket, 'session/challenge'));
    socket.deliver({
        type: 'session/connect',
        payload: {
            profileId,
            proof: await createSignedProof({ ...first.payload, profileId }, identity)
        }
    });
    const outcome = await until(() =>
        lastMessage(socket, 'session/ready') || lastMessage(socket, 'session/pairing-required'));
    if (outcome.type === 'session/ready') return { socket, ready: outcome.payload };

    assert.equal(outcome.payload.mode, 'confirm');
    const followUp = await until(() => {
        const challenge = lastMessage(socket, 'session/challenge');
        return challenge && challenge.payload.challengeId !== first.payload.challengeId
            ? challenge
            : null;
    });
    socket.deliver({
        type: 'session/connect',
        payload: {
            profileId,
            proof: await createSignedProof({ ...followUp.payload, profileId }, identity),
            confirmationToken: outcome.payload.confirmationToken
        }
    });
    const ready = await until(() => lastMessage(socket, 'session/ready'));
    return { socket, ready: ready.payload };
}

async function requestOn(socket, type, payload = {}, requestId = `req-${Math.random().toString(16).slice(2)}`) {
    socket.deliver({ type, requestId, payload });
    const result = await until(() => {
        for (let index = socket.sent.length - 1; index >= 0; index--) {
            const message = socket.sent[index];
            if (message.type === 'request/result' && message.requestId === requestId) return message;
        }
        return null;
    });
    if (!result.ok) throw new Error(result.error?.message || 'request failed');
    return result.value;
}

class FakeRuntime {
    constructor({ socketPath }) {
        this.socketPath = socketPath;
        this.running = false;
        this.port = 45_678;
        this.url = 'http://127.0.0.1:45678/t/fake-token';
        this.startCalls = 0;
        this.stopCalls = 0;
    }

    async start() {
        this.startCalls += 1;
        this.running = true;
        return { port: this.port, url: this.url };
    }

    async stop() {
        this.stopCalls += 1;
        this.running = false;
    }
}

function makeHost(dataDir, extra = {}) {
    return new IdeHost({
        dataDir,
        enabled: true,
        binary: '/nonexistent/grid-code-ide-test-binary',
        logger: { log() {}, warn() {}, error() {} },
        ...extra
    });
}

async function withTempDir(prefix, run) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    try {
        return await run(root);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
}

function shortSocketPath(tag) {
    return path.join(
        syncFs.mkdtempSync(path.join(os.tmpdir(), `gi-${tag}-`)),
        's.sock'
    );
}

test('the packaged addon manifest is discovered with the expected route', () => {
    const discovery = discoverAddons({ sourceModulesDir: path.resolve(__dirname, '../..') });
    const addon = discovery.addons.find((candidate) => candidate.slug === 'code-ide');
    assert.ok(addon, 'code-ide should be discovered');
    assert.equal(addon.manifest.id, 'ext.code-ide');
    assert.equal(addon.manifest.server.activation, 'on-demand');
    assert.equal(addon.manifest.server.websocketPath, '/api/addons/code-ide');
    assert.equal(addon.manifest.client.entry, 'index.js');
    assert.equal(
        discovery.diagnostics.filter((item) => item.slug === 'code-ide').length,
        0,
        'the manifest must parse without diagnostics'
    );
    assert.equal(clientManifest.id, addon.manifest.id);
});

test('client helpers resolve URLs and roundtrip base64 payloads', () => {
    assert.equal(
        resolveIdeWebSocketURL({ search: '?serverPort=41230', port: '5173', protocol: 'http:' }),
        'ws://localhost:41230/api/addons/code-ide'
    );
    assert.equal(
        resolveIdeWebSocketURL({ search: '', port: '5173', protocol: 'http:' }),
        'ws://localhost:312/api/addons/code-ide'
    );
    const bytes = new Uint8Array(70_000).map((_, index) => index % 251);
    assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
    assert.equal(typeof clientDefinition.onLoad, 'function');
});

test('import file names are sanitized', () => {
    assert.equal(safeImportFileName('../../../etc/passwd'), 'passwd');
    assert.equal(safeImportFileName('.hidden'), 'file');
    assert.equal(safeImportFileName('a\u0001bc.js'), 'abc.js');
    assert.equal(safeImportFileName('weird:name?.js'), 'weird_name_.js');
    assert.equal(safeImportFileName(''), 'file');
});

test('import folder segments are sanitized and bounded', () => {
    assert.deepEqual(safeImportDirectory(['Notes', 'Drafts']), ['Notes', 'Drafts']);
    assert.deepEqual(safeImportDirectory('Notes/Drafts'), ['Notes', 'Drafts']);
    assert.deepEqual(safeImportDirectory(['..', '.git', '', 'ok']), ['ok']);
    assert.deepEqual(safeImportDirectory(['a/b', 'c\\d']), ['a_b', 'c_d']);
    assert.deepEqual(safeImportDirectory('../../etc'), ['etc']);
    assert.deepEqual(safeImportDirectory(null), []);
    assert.deepEqual(safeImportDirectory(['x\u0001y']), ['xy']);
    assert.equal(safeImportDirectory(Array(20).fill('deep')).length, 8);
    assert.equal(safeImportDirectory(['x'.repeat(300)])[0].length, 80);
});

test('inventory drag payloads are parsed defensively', () => {
    const transfer = (data) => ({ getData: (mime) => data[mime] || '' });
    assert.equal(dragCarriesInventoryFiles(['application/x-grid-inventory']), true);
    assert.equal(dragCarriesInventoryFiles(['application/x-grid-local-file']), true);
    assert.equal(dragCarriesInventoryFiles(['text/plain']), false);
    assert.equal(dragCarriesInventoryFiles(undefined), false);

    const records = readInventoryDragPayload(transfer({
        'application/x-grid-inventory': JSON.stringify({
            records: [
                { cid: 'a', path: [] },
                { cid: 'b', path: ['folder', 7] },
                { cid: 42, path: [] },
                { path: ['x'] }
            ]
        })
    }));
    assert.deepEqual(records, {
        records: [{ cid: 'a', path: [] }, { cid: 'b', path: ['folder'] }],
        localFiles: []
    });

    const hash = 'a'.repeat(64);
    const local = readInventoryDragPayload(transfer({
        'application/x-grid-local-file': JSON.stringify({
            file: { hash: hash.toUpperCase(), name: 'notes.md', mimeType: 'text/markdown', size: 12 }
        })
    }));
    assert.deepEqual(local.localFiles, [
        { hash, name: 'notes.md', mimeType: 'text/markdown', size: 12 }
    ]);
    assert.deepEqual(local.records, []);

    assert.deepEqual(
        readInventoryDragPayload(transfer({ 'application/x-grid-inventory': '{oops' })),
        { records: [], localFiles: [] }
    );
    assert.deepEqual(
        readInventoryDragPayload(transfer({ 'application/x-grid-local-file': JSON.stringify({ file: { hash: 'nope' } }) })),
        { records: [], localFiles: [] }
    );
});

test('a dropped selection expands into a bounded import plan', () => {
    // Inventory tree: root has a file, a module chip, and a folder that holds
    // a file plus a nested folder with one more file.
    const tree = {
        '': [
            { cid: 'f1', name: 'main.js', size: 10 },
            { cid: 'm1', name: 'hello-grid', itemType: 'module' },
            { cid: 'd1', name: 'notes', isDirectory: true }
        ],
        d1: [
            { cid: 'f2', name: 'todo.md', size: 20 },
            { cid: 'd2', name: 'drafts', isDirectory: true }
        ],
        'd1/d2': [{ cid: 'f3', name: 'draft.md', size: 30 }]
    };
    const listItems = (path) => tree[path.join('/')] || [];

    const plan = planWorkspaceImports(
        [{ cid: 'f1', path: [] }, { cid: 'm1', path: [] }, { cid: 'd1', path: [] }],
        { listItems }
    );
    assert.deepEqual(plan.entries, [
        { cid: 'f1', path: [], name: 'main.js', directory: [], size: 10 },
        { cid: 'f2', path: ['d1'], name: 'todo.md', directory: ['notes'], size: 20 },
        { cid: 'f3', path: ['d1', 'd2'], name: 'draft.md', directory: ['notes', 'drafts'], size: 30 }
    ]);
    assert.equal(plan.skipped.modules, 1);
    assert.equal(plan.truncated, false);

    // Duplicates in the selection are imported once; unknown records vanish.
    const deduped = planWorkspaceImports(
        [{ cid: 'f1', path: [] }, { cid: 'f1', path: [] }, { cid: 'gone', path: [] }],
        { listItems }
    );
    assert.equal(deduped.entries.length, 1);

    const capped = planWorkspaceImports([{ cid: 'd1', path: [] }], { listItems, maxFiles: 1 });
    assert.equal(capped.entries.length, 1);
    assert.equal(capped.truncated, true);

    const shallow = planWorkspaceImports([{ cid: 'd1', path: [] }], { listItems, maxDepth: 1 });
    assert.deepEqual(shallow.entries.map((entry) => entry.name), ['todo.md']);
    assert.equal(shallow.skipped.folders, 1);
});

test('an oversized drop is refused before its bytes are read', async () => {
    const OVER_CAP = 26 * 1024 * 1024;
    const tree = {
        '': [
            { cid: 'big', name: 'huge.bin', size: OVER_CAP },
            { cid: 'small', name: 'notes.md', size: 12 }
        ]
    };
    const reads = [];
    const ensured = [];
    const notifications = [];
    const imports = [];
    const modules = new Map([
        ['core.ui', { api: { showNotification: (text) => notifications.push(text) } }],
        ['core.inventory', {
            api: {
                getItems: (path) => tree[path.join('/')] || [],
                readFiles: async (records) => {
                    reads.push(...records);
                    return records.map((record) => ({
                        meta: { name: 'notes.md' },
                        blob: new Blob(['hello grid'])
                    }));
                }
            }
        }],
        ['core.files', {
            api: {
                ensureBlob: async (id, meta) => {
                    ensured.push(meta);
                    return new Blob(['local']);
                }
            }
        }]
    ]);

    const instance = Object.assign({}, clientDefinition, {
        grid: { modules },
        views: new Set(),
        importProgress: null,
        disposed: false,
        _renderAll() {},
        _hideImportOverlay() {},
        async _refreshWorkspaceFiles() { return []; },
        async _request(type, payload) {
            imports.push([type, payload.name, payload.directory]);
            return { path: `inventory/${payload.name}`, name: payload.name };
        }
    });

    await instance._importDrop({
        records: [{ cid: 'big', path: [] }, { cid: 'small', path: [] }],
        localFiles: [{ hash: 'b'.repeat(64), name: 'huge-local.bin', mimeType: '', size: OVER_CAP }]
    }, {});

    // readFiles/ensureBlob materialize the blob, which can pull a referenced or
    // peer-held file in full; the cap has to bite before that happens.
    assert.deepEqual(reads, [{ cid: 'small', path: [] }]);
    assert.deepEqual(ensured, []);
    assert.deepEqual(imports, [['workspace/import', 'notes.md', undefined]]);
    assert.equal(instance.importProgress, null);
    const summary = notifications.join(' ');
    assert.match(summary, /Imported 1 files into the IDE workspace/);
    assert.match(summary, /2 failed: huge\.bin — Files over 25 MB/);
});

test('oversized entries are split out of a drop plan by their listed size', () => {
    const jobs = [
        { name: 'ok.txt', size: 10 },
        { name: 'big.bin', size: 26 * 1024 * 1024 },
        { name: 'unknown.bin', size: 0 }
    ];
    const { ready, oversized } = partitionOversizedImports(jobs);
    // A missing size cannot be preflighted; _importBlob still checks the blob.
    assert.deepEqual(ready.map((job) => job.name), ['ok.txt', 'unknown.bin']);
    assert.deepEqual(oversized.map((job) => job.name), ['big.bin']);
});

test('the pinned managed release tables are complete', () => {
    assert.equal(MANAGED_RUNTIMES['code-server'], MANAGED_CODE_SERVER);
    for (const [flavor, spec] of Object.entries(MANAGED_RUNTIMES)) {
        assert.match(spec.version, /^\d+\.\d+\.\d+$/, `${flavor} version`);
        assert.match(spec.baseUrl, /^https:\/\//, `${flavor} baseUrl`);
        assert.ok(['dir', 'flat'].includes(spec.archiveLayout), `${flavor} layout`);
        for (const [platform, asset] of Object.entries(spec.assets)) {
            assert.match(asset.sha256, /^[a-f0-9]{64}$/, `${flavor}/${platform} must carry a real sha256 pin`);
            assert.ok(Number.isInteger(asset.size) && asset.size > 1024 * 1024, `${flavor}/${platform} size`);
            if (spec.archiveLayout === 'flat') {
                assert.ok(asset.binary, `${flavor}/${platform} flat assets name their binary`);
            }
        }
    }
    // The whole point of serve-web is Windows coverage.
    assert.ok(MANAGED_RUNTIMES['serve-web'].assets['win32-x64']);
    assert.ok(MANAGED_RUNTIMES['serve-web'].assets['win32-arm64']);
    assert.equal(MANAGED_RUNTIMES['serve-web'].assets['win32-x64'].binary, 'code.exe');
});

test('flavor selection prefers serve-web on Windows and honors the env override', () => {
    assert.equal(defaultIdeFlavor('win32', {}), 'serve-web');
    assert.equal(defaultIdeFlavor('darwin', {}), 'code-server');
    assert.equal(defaultIdeFlavor('linux', {}), 'code-server');
    assert.equal(defaultIdeFlavor('darwin', { GRID_CODE_IDE_BACKEND: 'serve-web' }), 'serve-web');
    assert.equal(defaultIdeFlavor('win32', { GRID_CODE_IDE_BACKEND: 'code-server' }), 'code-server');
    assert.equal(defaultIdeFlavor('win32', { GRID_CODE_IDE_BACKEND: 'bogus' }), 'serve-web');
});

test('socket paths become named pipes on Windows', async () => {
    await withTempDir('grid-code-ide-pipe-', async (dataDir) => {
        const host = makeHost(dataDir);
        try {
            const pipePath = host._socketPathFor('a'.repeat(40), 'win32');
            assert.match(pipePath, /^\\\\\.\\pipe\\grid-ide-[a-f0-9]{16}$/);
            assert.ok(isWindowsPipePath(pipePath));
            const posixPath = host._socketPathFor('a'.repeat(40), 'darwin');
            assert.ok(!isWindowsPipePath(posixPath));
            assert.ok(posixPath.startsWith(os.tmpdir()));
        } finally {
            await host.close();
        }
    });
});

test('a new profile pairs with an explicit confirmation and persists authorization', async () => {
    await withTempDir('grid-code-ide-auth-', async (dataDir) => {
        const identity = await createIdentity();
        const host = makeHost(dataDir);
        try {
            const { socket, ready } = await pairSocket(host, identity);
            assert.ok(ready.sessionId && ready.sessionSecret);
            assert.equal(ready.profileId, PROFILE_ID);
            assert.match(ready.workspaceKey, /^[a-f0-9]{40}$/);
            assert.equal(socket.closed, null);

            const persisted = JSON.parse(await fs.readFile(
                path.join(dataDir, '.addons', 'code-ide', 'authorized-profiles.json'), 'utf8'
            ));
            assert.equal(persisted.publicKeys.length, 1);

            // A second host over the same data directory trusts the paired
            // profile without another confirmation round.
            const rebooted = makeHost(dataDir);
            try {
                const second = new FakeSocket();
                rebooted.attachSocket(second);
                const challenge = await until(() => lastMessage(second, 'session/challenge'));
                second.deliver({
                    type: 'session/connect',
                    payload: {
                        profileId: PROFILE_ID,
                        proof: await createSignedProof(
                            { ...challenge.payload, profileId: PROFILE_ID }, identity
                        )
                    }
                });
                const readyAgain = await until(() => lastMessage(second, 'session/ready'));
                assert.equal(lastMessage(second, 'session/pairing-required'), null);
                assert.ok(readyAgain.payload.sessionSecret);
            } finally {
                await rebooted.close();
            }
        } finally {
            await host.close();
        }
    });
});

test('bad proofs, early requests, and bad resumes are rejected', async () => {
    await withTempDir('grid-code-ide-reject-', async (dataDir) => {
        const identity = await createIdentity();
        const host = makeHost(dataDir);
        try {
            const tampered = new FakeSocket();
            host.attachSocket(tampered);
            const challenge = await until(() => lastMessage(tampered, 'session/challenge'));
            tampered.deliver({
                type: 'session/connect',
                payload: {
                    profileId: PROFILE_ID,
                    proof: await createSignedProof(
                        { ...challenge.payload, nonce: 'forged', profileId: PROFILE_ID }, identity
                    )
                }
            });
            await until(() => tampered.closed);
            assert.equal(tampered.closed.code, 1008);

            const early = new FakeSocket();
            host.attachSocket(early);
            await until(() => lastMessage(early, 'session/challenge'));
            early.deliver({ type: 'status/read', requestId: 'r1' });
            await until(() => early.closed);
            assert.equal(early.closed.code, 1008);

            const { ready } = await pairSocket(host, identity);
            const resume = new FakeSocket();
            host.attachSocket(resume);
            await until(() => lastMessage(resume, 'session/challenge'));
            resume.deliver({
                type: 'session/connect',
                payload: { sessionId: ready.sessionId, sessionSecret: 'wrong' }
            });
            await until(() => resume.closed);
            assert.equal(resume.closed.code, 1008);

            const good = new FakeSocket();
            host.attachSocket(good);
            await until(() => lastMessage(good, 'session/challenge'));
            good.deliver({
                type: 'session/connect',
                payload: { sessionId: ready.sessionId, sessionSecret: ready.sessionSecret }
            });
            const resumed = await until(() => lastMessage(good, 'session/ready'));
            assert.equal(resumed.payload.sessionId, ready.sessionId);
            assert.equal(resumed.payload.sessionSecret, undefined);
        } finally {
            await host.close();
        }
    });
});

test('the workspace bridge seeds, imports, exports, and rejects unsafe paths', async () => {
    await withTempDir('grid-code-ide-workspace-', async (dataDir) => {
        const identity = await createIdentity();
        const host = makeHost(dataDir);
        try {
            const { socket, ready } = await pairSocket(host, identity);
            const listing = await requestOn(socket, 'workspace/list');
            assert.deepEqual(listing.files.map((file) => file.path), ['README.md']);
            assert.equal(listing.truncated, false);

            const workspace = path.join(
                dataDir, '.addons', 'code-ide', 'workspaces', ready.workspaceKey
            );
            assert.ok(syncFs.existsSync(path.join(workspace, 'inventory')));

            const payload = Buffer.from('export const zap = 1;\n');
            const imported = await requestOn(socket, 'workspace/import', {
                name: 'zap.js', data: payload.toString('base64')
            });
            assert.equal(imported.path, 'inventory/zap.js');
            const again = await requestOn(socket, 'workspace/import', {
                name: 'zap.js', data: payload.toString('base64')
            });
            assert.equal(again.path, 'inventory/zap (2).js');
            const traversal = await requestOn(socket, 'workspace/import', {
                name: '../../escape.js', data: payload.toString('base64')
            });
            assert.equal(traversal.path, 'inventory/escape.js');
            assert.ok(syncFs.existsSync(path.join(workspace, 'inventory', 'escape.js')));

            const read = await requestOn(socket, 'workspace/read', { path: 'inventory/zap.js' });
            assert.equal(Buffer.from(read.data, 'base64').toString('utf8'), payload.toString('utf8'));
            assert.equal(read.name, 'zap.js');

            await assert.rejects(
                () => requestOn(socket, 'workspace/import', { name: 'x.js', data: '!!not-base64!!' }),
                /invalid/
            );
            for (const bad of ['../outside.js', '/etc/hosts', '.hidden', 'inventory/../../up.js', 'node_modules/a.js']) {
                await assert.rejects(() => requestOn(socket, 'workspace/read', { path: bad }));
            }

            await fs.symlink(path.join(dataDir, 'target.txt'), path.join(workspace, 'link.txt'));
            await fs.writeFile(path.join(dataDir, 'target.txt'), 'outside');
            const withLink = await requestOn(socket, 'workspace/list');
            assert.ok(!withLink.files.some((file) => file.path === 'link.txt'));
            await assert.rejects(
                () => requestOn(socket, 'workspace/read', { path: 'link.txt' }),
                /symbolic|exist/i
            );

            await assert.rejects(() => requestOn(socket, 'nonsense/type'), /Unsupported/);
        } finally {
            await host.close();
        }
    });
});

test('dropped folders import under inventory/ and cannot escape it', async () => {
    await withTempDir('grid-code-ide-drop-', async (dataDir) => {
        const identity = await createIdentity();
        const host = makeHost(dataDir);
        try {
            const { socket, ready } = await pairSocket(host, identity);
            const workspace = path.join(
                dataDir, '.addons', 'code-ide', 'workspaces', ready.workspaceKey
            );
            const data = Buffer.from('# todo\n').toString('base64');

            const nested = await requestOn(socket, 'workspace/import', {
                name: 'todo.md', directory: ['notes', 'drafts'], data
            });
            assert.equal(nested.path, 'inventory/notes/drafts/todo.md');
            assert.ok(syncFs.existsSync(path.join(workspace, 'inventory', 'notes', 'drafts', 'todo.md')));

            // Collisions are resolved inside the dropped folder, not the root.
            const again = await requestOn(socket, 'workspace/import', {
                name: 'todo.md', directory: ['notes', 'drafts'], data
            });
            assert.equal(again.path, 'inventory/notes/drafts/todo (2).md');

            const escaped = await requestOn(socket, 'workspace/import', {
                name: 'todo.md', directory: ['..', '..', 'etc'], data
            });
            assert.equal(escaped.path, 'inventory/etc/todo.md');
            assert.ok(!syncFs.existsSync(path.join(dataDir, 'etc')));

            const listing = await requestOn(socket, 'workspace/list');
            assert.ok(listing.files.some((file) => file.path === 'inventory/notes/drafts/todo.md'));
            const read = await requestOn(socket, 'workspace/read', {
                path: 'inventory/notes/drafts/todo.md'
            });
            assert.equal(Buffer.from(read.data, 'base64').toString('utf8'), '# todo\n');

            // A symlink planted in the workspace must not redirect an import,
            // and a path descending through one must not create anything
            // behind it on the way to being refused.
            await fs.symlink(dataDir, path.join(workspace, 'inventory', 'sneaky'));
            await assert.rejects(
                () => requestOn(socket, 'workspace/import', {
                    name: 'todo.md', directory: ['sneaky'], data
                }),
                /outside the workspace/
            );
            await assert.rejects(
                () => requestOn(socket, 'workspace/import', {
                    name: 'todo.md', directory: ['sneaky', 'child'], data
                }),
                /outside the workspace/
            );
            assert.ok(!syncFs.existsSync(path.join(dataDir, 'child')),
                'a refused import creates no directory behind the link');
            assert.ok(!syncFs.existsSync(path.join(dataDir, 'todo.md')));

            // The inventory root is walked the same way as the dropped folders.
            await fs.rename(
                path.join(workspace, 'inventory'),
                path.join(workspace, 'inventory-moved')
            );
            await fs.symlink(dataDir, path.join(workspace, 'inventory'));
            await assert.rejects(
                () => requestOn(socket, 'workspace/import', { name: 'todo.md', data }),
                /outside the workspace/
            );
            assert.ok(!syncFs.existsSync(path.join(dataDir, 'todo.md')));
        } finally {
            await host.close();
        }
    });
});

test('ide start and stop drive the injected runtime with a private socket path', async () => {
    await withTempDir('grid-code-ide-runtime-', async (dataDir) => {
        const identity = await createIdentity();
        const created = [];
        const host = makeHost(dataDir, {
            runtimeFactory: async ({ socketPath }) => {
                const runtime = new FakeRuntime({ socketPath });
                created.push(runtime);
                return runtime;
            }
        });
        try {
            const { socket } = await pairSocket(host, identity);
            const before = await requestOn(socket, 'status/read');
            assert.equal(before.running, false);
            assert.ok(before.workspaceFolder);
            assert.equal(before.managed.supported, process.platform !== 'win32');

            const started = await requestOn(socket, 'ide/start');
            assert.equal(started.running, true);
            assert.equal(started.port, 45_678);
            assert.equal(started.url, 'http://127.0.0.1:45678/t/fake-token');
            assert.equal(created.length, 1);
            assert.ok(created[0].socketPath.startsWith(os.tmpdir()));
            assert.ok(created[0].socketPath.length < 100, 'socket path must fit sun_path');

            const startedAgain = await requestOn(socket, 'ide/start');
            assert.equal(startedAgain.running, true);
            assert.equal(created.length, 1, 'a running runtime is reused');

            const stopped = await requestOn(socket, 'ide/stop');
            assert.equal(stopped.running, false);
            assert.equal(created[0].stopCalls, 1);
        } finally {
            await host.close();
        }
    });
});

test('host close stops runtimes and closes sockets', async () => {
    await withTempDir('grid-code-ide-close-', async (dataDir) => {
        const identity = await createIdentity();
        let runtime = null;
        const host = makeHost(dataDir, {
            runtimeFactory: async ({ socketPath }) => {
                runtime = new FakeRuntime({ socketPath });
                return runtime;
            }
        });
        const { socket } = await pairSocket(host, identity);
        await requestOn(socket, 'ide/start');
        await host.close();
        assert.equal(runtime.stopCalls, 1);
        await until(() => socket.closed);
        assert.equal(socket.closed.code, 1001);
    });
});

test('createServerAddon rejects untrusted renderer origins before attaching', async () => {
    await withTempDir('grid-code-ide-origin-', async (dataDir) => {
        const addon = await createServerAddon({
            dataDir,
            isLoopbackAddress: (address) => address === '127.0.0.1',
            isTrustedBrowserOrigin: (origin) => {
                try {
                    return ['localhost', '127.0.0.1'].includes(new URL(origin).hostname);
                } catch {
                    return false;
                }
            }
        });
        try {
            const rejected = new EventEmitter();
            rejected.writable = true;
            rejected.output = '';
            rejected.write = (value) => { rejected.output += value; };
            rejected.destroy = () => { rejected.destroyed = true; };
            addon.handleUpgrade({
                url: '/api/addons/code-ide',
                socket: { remoteAddress: '127.0.0.1' },
                headers: { origin: 'http://localhost:9999', host: 'localhost:312' }
            }, rejected, Buffer.alloc(0));
            assert.match(rejected.output, /^HTTP\/1\.1 403 /);
            assert.equal(rejected.destroyed, true);
        } finally {
            await addon.close();
        }
    });
});

test('the token proxy forwards HTTP and WebSockets and rejects bad tokens', {
    skip: POSIX_ONLY
}, async () => {
    const socketPath = shortSocketPath('proxy');
    const backend = http.createServer((request, response) => {
        response.setHeader('content-type', 'text/plain');
        response.end(`backend:${request.url}|host=${request.headers.host}`);
    });
    const backendWss = new WebSocketServer({ noServer: true });
    backend.on('upgrade', (request, socket, head) => {
        backendWss.handleUpgrade(request, socket, head, (ws) => {
            ws.on('message', (raw) => ws.send(`echo:${raw}`));
        });
    });
    await new Promise((resolve) => backend.listen(socketPath, resolve));
    const proxy = new TokenProxy({
        socketPath,
        token: 'test-token-1234567890',
        logger: { log() {}, warn() {}, error() {} }
    });
    try {
        const port = await proxy.start();

        const good = await fetch(`http://127.0.0.1:${port}/t/test-token-1234567890/hello?x=1`);
        assert.equal(good.status, 200);
        assert.equal(good.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(await good.text(), 'backend:/hello?x=1|host=localhost');

        const redirected = await fetch(`http://127.0.0.1:${port}/t/test-token-1234567890`, {
            redirect: 'manual'
        });
        assert.equal(redirected.status, 302);

        for (const bad of ['/t/wrong-token-000000000/hello', '/hello', '/t/', '/t/test-token-12345678']) {
            const rejected = await fetch(`http://127.0.0.1:${port}${bad}`);
            assert.equal(rejected.status, 403, bad);
        }

        const echoed = await new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/t/test-token-1234567890/live`);
            const timer = setTimeout(() => reject(new Error('ws echo timed out')), 4_000);
            ws.once('open', () => ws.send('ping'));
            ws.once('message', (raw) => {
                clearTimeout(timer);
                ws.close();
                resolve(raw.toString());
            });
            ws.once('error', reject);
        });
        assert.equal(echoed, 'echo:ping');

        const deniedUpgrade = await new Promise((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/t/wrong-token-000000000/live`);
            ws.once('unexpected-response', (_request, response) => {
                response.resume();
                resolve(response.statusCode);
            });
            ws.once('open', () => resolve('opened'));
            ws.once('error', () => resolve(403));
        });
        assert.equal(deniedUpgrade, 403);
    } finally {
        await proxy.stop();
        backendWss.close();
        await new Promise((resolve) => backend.close(resolve));
        await fs.rm(path.dirname(socketPath), { recursive: true, force: true });
    }
});

test('a stub code-server binary runs on a unix socket behind the token proxy', {
    skip: POSIX_ONLY
}, async () => {
    await withTempDir('grid-code-ide-stub-', async (root) => {
        const stubPath = path.join(root, 'code-server-stub');
        await fs.writeFile(stubPath, STUB_BINARY_SOURCE, { mode: 0o755 });

        const resolved = await resolveCodeServerBinary(stubPath);
        assert.equal(resolved.binary, stubPath);
        assert.equal(resolved.version, '9.9.9-stub');

        const workspace = path.join(root, 'workspace');
        await fs.mkdir(workspace, { recursive: true });
        const socketPath = shortSocketPath('stub');
        const runtime = new CodeServerRuntime({
            binary: stubPath,
            version: resolved.version,
            workspace,
            runtimeStateRoot: path.join(root, 'runtime-state'),
            socketPath,
            logger: { log() {}, warn() {}, error() {} }
        });
        try {
            const started = await runtime.start();
            assert.ok(runtime.running);
            assert.match(started.url, /^http:\/\/localhost:\d+\/t\/[A-Za-z0-9_-]{32}$/);

            const response = await fetch(`${started.url}/probe`);
            assert.equal(response.status, 200);
            assert.equal(await response.text(), 'stub-ok:/probe');

            const denied = await fetch(`${started.url.replace(/\/t\/.*$/, '/t/forged-token-00000000000000000000000000000000')}/probe`);
            assert.equal(denied.status, 403);

            const stubEnv = JSON.parse(await fs.readFile(path.join(workspace, 'stub-env.json'), 'utf8'));
            assert.equal(stubEnv.xdgData, path.join(root, 'runtime-state', 'data'));
            assert.ok(stubEnv.args.includes('--auth'));
            assert.ok(stubEnv.args.includes('none'));
            assert.ok(stubEnv.args.includes('--socket'));
            assert.equal(stubEnv.args[stubEnv.args.length - 1], workspace);

            await runtime.stop();
            assert.equal(runtime.running, false);
            assert.equal(syncFs.existsSync(socketPath), false, 'socket file is removed on stop');

            const restarted = await runtime.start();
            assert.ok(runtime.running);
            assert.notEqual(restarted.url, started.url, 'tokens rotate per start');
            await runtime.stop();
        } finally {
            await runtime.stop();
            await fs.rm(path.dirname(socketPath), { recursive: true, force: true });
        }
    });
});

test('the managed installer downloads, verifies, installs, and reports progress', {
    skip: POSIX_ONLY
}, async () => {
    await withTempDir('grid-code-ide-provision-', async (root) => {
        // Build a miniature "release": a tarball with the expected layout
        // whose bin/code-server is the stub script.
        const packageDir = path.join(root, 'pkg', 'code-server-9.9.9');
        await fs.mkdir(path.join(packageDir, 'bin'), { recursive: true });
        await fs.writeFile(path.join(packageDir, 'bin', 'code-server'), STUB_BINARY_SOURCE, { mode: 0o755 });
        const tarball = path.join(root, 'release.tar.gz');
        const tarResult = spawnSync('tar', ['-czf', tarball, '-C', path.join(root, 'pkg'), 'code-server-9.9.9']);
        assert.equal(tarResult.status, 0, tarResult.stderr?.toString());
        const bytes = await fs.readFile(tarball);
        const digest = createHash('sha256').update(bytes).digest('hex');

        const releases = http.createServer((request, response) => {
            if (request.url?.endsWith('/release.tar.gz')) {
                response.setHeader('content-type', 'application/gzip');
                response.end(bytes);
            } else {
                response.statusCode = 404;
                response.end();
            }
        });
        await new Promise((resolve) => releases.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${releases.address().port}/`;
        const assetKey = `${process.platform}-${process.arch}`;
        const managedRuntime = {
            version: '9.9.9',
            baseUrl,
            assets: {
                [assetKey]: { file: 'release.tar.gz', size: bytes.length, sha256: digest }
            }
        };

        const dataDir = path.join(root, 'data');
        const identity = await createIdentity();
        const host = makeHost(dataDir, { managedRuntime });
        try {
            const { socket } = await pairSocket(host, identity);
            const before = await requestOn(socket, 'status/read');
            assert.equal(before.binary.available, false);
            assert.equal(before.managed.supported, true);
            assert.equal(before.managed.installed, false);
            assert.equal(before.managed.version, '9.9.9');

            const installed = await requestOn(socket, 'runtime/install');
            assert.equal(installed.installed, true);
            assert.equal(installed.version, '9.9.9-stub');
            assert.ok(installed.binary.endsWith(path.join('code-server-9.9.9', 'bin', 'code-server')));

            const phases = socket.sent
                .filter((message) => message.type === 'runtime/progress')
                .map((message) => message.payload.phase);
            for (const expected of ['download', 'verify', 'extract', 'done']) {
                assert.ok(phases.includes(expected), `progress must include ${expected}`);
            }

            const after = await requestOn(socket, 'status/read');
            assert.equal(after.binary.available, true);
            assert.equal(after.binary.version, '9.9.9-stub');
            assert.equal(after.managed.installed, true);

            // Re-installing short-circuits on the existing verified binary.
            const again = await requestOn(socket, 'runtime/install');
            assert.equal(again.installed, true);

            // No temp files remain in the managed root.
            const leftovers = (await fs.readdir(path.join(dataDir, '.addons', 'code-ide', 'runtime')))
                .filter((name) => name.startsWith('.download-') || name.startsWith('.extract-'));
            assert.deepEqual(leftovers, []);
        } finally {
            await host.close();
            await new Promise((resolve) => releases.close(resolve));
        }
    });
});

test('the managed installer refuses a digest mismatch and cleans up', {
    skip: POSIX_ONLY
}, async () => {
    await withTempDir('grid-code-ide-badpin-', async (root) => {
        const bytes = Buffer.from('not really a tarball');
        const releases = http.createServer((_request, response) => response.end(bytes));
        await new Promise((resolve) => releases.listen(0, '127.0.0.1', resolve));
        const managedRuntime = {
            version: '9.9.9',
            baseUrl: `http://127.0.0.1:${releases.address().port}/`,
            assets: {
                [`${process.platform}-${process.arch}`]: {
                    file: 'release.tar.gz',
                    size: bytes.length,
                    sha256: 'a'.repeat(64)
                }
            }
        };
        const dataDir = path.join(root, 'data');
        const identity = await createIdentity();
        const host = makeHost(dataDir, { managedRuntime });
        try {
            const { socket } = await pairSocket(host, identity);
            await assert.rejects(
                () => requestOn(socket, 'runtime/install'),
                /pinned digest/
            );
            const errorPush = socket.sent.find((message) =>
                message.type === 'runtime/progress' && message.payload.phase === 'error');
            assert.ok(errorPush, 'an error progress push is broadcast');
            const runtimeDir = path.join(dataDir, '.addons', 'code-ide', 'runtime');
            const leftovers = syncFs.existsSync(runtimeDir) ? await fs.readdir(runtimeDir) : [];
            assert.deepEqual(leftovers.filter((name) => !name.startsWith('.')), []);
        } finally {
            await host.close();
            await new Promise((resolve) => releases.close(resolve));
        }
    });
});

test('resolveCodeServerBinary fails with a helpful message when nothing works', async () => {
    await assert.rejects(
        () => resolveCodeServerBinary('/nonexistent/grid-code-ide-test-binary', {
            managedPath: '/nonexistent/managed/bin/code-server'
        }),
        /No working code-server was found/
    );
});

test('the minimal child environment keeps only expected keys', () => {
    const env = minimalChildEnvironment({
        HOME: '/home/x', PATH: '/bin', SHELL: '/bin/zsh', USER: 'x',
        SECRET_TOKEN: 'leak', AWS_KEY: 'leak', LANG: 'en_US.UTF-8'
    });
    assert.deepEqual(
        Object.keys(env).sort(),
        ['HOME', 'LANG', 'NO_COLOR', 'PATH', 'SHELL', 'USER']
    );
    assert.equal(env.SECRET_TOKEN, undefined);
});

test('transfer limits are enforced', async () => {
    await withTempDir('grid-code-ide-limits-', async (dataDir) => {
        const identity = await createIdentity();
        const host = makeHost(dataDir);
        try {
            const { socket, ready } = await pairSocket(host, identity);
            await requestOn(socket, 'workspace/list');
            const workspace = path.join(
                dataDir, '.addons', 'code-ide', 'workspaces', ready.workspaceKey
            );
            const big = path.join(workspace, 'big.bin');
            const handle = await fs.open(big, 'w');
            try {
                await handle.truncate(MAX_TRANSFER_BYTES + 1);
            } finally {
                await handle.close();
            }
            const listing = await requestOn(socket, 'workspace/list');
            const bigEntry = listing.files.find((file) => file.path === 'big.bin');
            assert.equal(bigEntry.exportable, false);
            await assert.rejects(
                () => requestOn(socket, 'workspace/read', { path: 'big.bin' }),
                /25 MB/
            );
        } finally {
            await host.close();
        }
    });
});

const STUB_SERVE_WEB_SOURCE = `#!/usr/bin/env node
const fsm = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('code 9.9.9-sw (stub commit)'); process.exit(0); }
if (args[0] !== 'serve-web') { console.error('expected serve-web subcommand'); process.exit(2); }
const value = (flag) => args[args.indexOf(flag) + 1];
const workspace = value('--default-folder');
fsm.writeFileSync(require('path').join(workspace, 'sw-env.json'), JSON.stringify({ args }));
const socketPath = value('--socket-path');
try { fsm.unlinkSync(socketPath); } catch { /* fresh socket */ }
require('http').createServer((request, response) => {
    response.statusCode = 200;
    response.end('sw-ok:' + request.url);
}).listen(socketPath);
process.on('SIGTERM', () => process.exit(0));
`;

test('the serve-web flavor provisions a flat CLI archive and starts through the proxy', {
    skip: POSIX_ONLY
}, async () => {
    await withTempDir('grid-code-ide-sw-', async (root) => {
        // Miniature "CLI release": a tarball containing one flat binary.
        const stagingDir = path.join(root, 'pkg');
        await fs.mkdir(stagingDir, { recursive: true });
        await fs.writeFile(path.join(stagingDir, 'code'), STUB_SERVE_WEB_SOURCE, { mode: 0o755 });
        const tarball = path.join(root, 'cli.tar.gz');
        const tarResult = spawnSync('tar', ['-czf', tarball, '-C', stagingDir, 'code']);
        assert.equal(tarResult.status, 0, tarResult.stderr?.toString());
        const bytes = await fs.readFile(tarball);
        const releases = http.createServer((_request, response) => response.end(bytes));
        await new Promise((resolve) => releases.listen(0, '127.0.0.1', resolve));

        const managedRuntime = {
            flavor: 'serve-web',
            product: 'VS Code',
            version: '9.9.9',
            baseUrl: `http://127.0.0.1:${releases.address().port}/`,
            archiveLayout: 'flat',
            assets: {
                [`${process.platform}-${process.arch}`]: {
                    file: 'cli.tar.gz',
                    binary: 'code',
                    size: bytes.length,
                    sha256: createHash('sha256').update(bytes).digest('hex')
                }
            }
        };
        const dataDir = path.join(root, 'data');
        const identity = await createIdentity();
        const host = makeHost(dataDir, { flavor: 'serve-web', managedRuntime });
        try {
            const { socket } = await pairSocket(host, identity);
            const before = await requestOn(socket, 'status/read');
            assert.equal(before.flavor, 'serve-web');
            assert.equal(before.managed.product, 'VS Code');
            assert.equal(before.binary.available, false);

            const installed = await requestOn(socket, 'runtime/install');
            assert.equal(installed.installed, true);
            assert.ok(installed.binary.endsWith(path.join('serve-web-9.9.9', 'code')));
            assert.match(installed.version, /9\.9\.9-sw/);

            const started = await requestOn(socket, 'ide/start', {}, 'sw-start');
            assert.equal(started.running, true);
            assert.match(started.url, /^http:\/\/localhost:\d+\/t\/[A-Za-z0-9_-]{32}$/);

            const response = await fetch(`${started.url}/probe`);
            assert.equal(response.status, 200);
            // serve-web mode forwards the token prefix so the backend's
            // --server-base-path URLs resolve.
            assert.match(await response.text(), /^sw-ok:\/t\/[A-Za-z0-9_-]{32}\/probe$/);

            const workspaceDir = (await requestOn(socket, 'status/read')).workspaceFolder;
            const swEnv = JSON.parse(await fs.readFile(path.join(workspaceDir, 'sw-env.json'), 'utf8'));
            assert.equal(swEnv.args[0], 'serve-web');
            assert.ok(swEnv.args.includes('--without-connection-token'));
            assert.ok(swEnv.args.includes('--server-base-path'));
            assert.match(
                swEnv.args[swEnv.args.indexOf('--server-base-path') + 1],
                /^\/t\/[A-Za-z0-9_-]{32}$/
            );
            assert.ok(swEnv.args.includes('--accept-server-license-terms'));
            assert.ok(swEnv.args.includes('--disable-telemetry'));
            assert.ok(swEnv.args.includes('--server-data-dir'));
            assert.ok(swEnv.args.includes('--cli-data-dir'));
            assert.equal(swEnv.args[swEnv.args.indexOf('--default-folder') + 1], workspaceDir);

            const stopped = await requestOn(socket, 'ide/stop');
            assert.equal(stopped.running, false);
        } finally {
            await host.close();
            await new Promise((resolve) => releases.close(resolve));
        }
    });
});
