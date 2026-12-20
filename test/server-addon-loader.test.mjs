// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

import {
    createAddonHost,
    discoverAddons,
    resolveAddonModulesDirectory
} from '../server/addons.js';
import { startServer } from '../server/server.js';

process.env.GRID_DISABLE_P2P = 'true';

const quietLogger = {
    log() {},
    warn() {},
    error() {}
};

async function writePackage(modulesDir, slug, manifest, {
    clientSource = 'export const manifest = {};',
    serverSource = null
} = {}) {
    const addonDir = path.join(modulesDir, slug);
    await fs.mkdir(addonDir, { recursive: true });
    if (manifest.client?.entry) {
        const clientPath = path.join(addonDir, ...manifest.client.entry.split('/'));
        await fs.mkdir(path.dirname(clientPath), { recursive: true });
        await fs.writeFile(clientPath, clientSource, 'utf8');
    }
    if (manifest.server?.entry && serverSource !== null && !manifest.server.entry.includes('..')) {
        const serverPath = path.join(addonDir, ...manifest.server.entry.split('/'));
        await fs.mkdir(path.dirname(serverPath), { recursive: true });
        await fs.writeFile(serverPath, serverSource, 'utf8');
    }
    await fs.writeFile(path.join(addonDir, 'addon.json'), JSON.stringify(manifest), 'utf8');
    return addonDir;
}

const guards = () => {
    const isLoopbackAddress = (address) => address === '127.0.0.1';
    const isTrustedBrowserOrigin = (origin) => {
        try {
            return new URL(origin).hostname === 'localhost';
        } catch {
            return false;
        }
    };
    return { isLoopbackAddress, isTrustedBrowserOrigin };
};

const fakeSocket = () => {
    const socket = new EventEmitter();
    socket.writable = true;
    socket.output = '';
    socket.destroyed = false;
    socket.write = (value) => { socket.output += value; };
    socket.destroy = () => {
        if (socket.destroyed) return;
        socket.destroyed = true;
        socket.writable = false;
        socket.emit('close');
    };
    return socket;
};

const requestFor = (
    url,
    {
        address = '127.0.0.1',
        origin = 'http://localhost:5173',
        host = 'localhost:312'
    } = {}
) => ({
    url,
    socket: { remoteAddress: address },
    headers: { origin, host }
});

async function eventually(check, message = 'condition was not reached') {
    const deadline = Date.now() + 2_000;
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

test('add-on discovery uses packaged modules when staticDir is present', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-discovery-'));
    const sourceModulesDir = path.join(root, 'source-modules');
    const staticDir = path.join(root, 'dist');
    try {
        await writePackage(sourceModulesDir, 'source-only', {
            id: 'ext.source-only',
            client: { entry: 'index.js' }
        });
        await writePackage(path.join(staticDir, 'modules'), 'packaged-only', {
            id: 'ext.packaged-only',
            client: { entry: 'index.js' }
        });

        assert.equal(
            resolveAddonModulesDirectory({ staticDir, sourceModulesDir }),
            path.join(staticDir, 'modules')
        );
        const discovery = discoverAddons({ staticDir, sourceModulesDir });
        assert.deepEqual(discovery.addons.map((addon) => addon.slug), ['packaged-only']);
        assert.deepEqual(discovery.addons.map((addon) => addon.manifest.id), ['ext.packaged-only']);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('add-on discovery falls back to source modules when static modules are absent', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-source-fallback-'));
    const sourceModulesDir = path.join(root, 'source-modules');
    const staticDir = path.join(root, 'dist');
    try {
        await fs.mkdir(staticDir, { recursive: true });
        await writePackage(sourceModulesDir, 'source-only', {
            id: 'ext.source-only',
            client: { entry: 'index.js' }
        });

        assert.equal(
            resolveAddonModulesDirectory({ staticDir, sourceModulesDir }),
            sourceModulesDir
        );
        const discovery = discoverAddons({ staticDir, sourceModulesDir });
        assert.equal(discovery.modulesDir, sourceModulesDir);
        assert.deepEqual(discovery.addons.map((addon) => addon.slug), ['source-only']);
        assert.deepEqual(discovery.addons.map((addon) => addon.manifest.id), ['ext.source-only']);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('on-demand server entries import only after a trusted exact-route upgrade', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-runtime-'));
    const modulesDir = path.join(root, 'modules');
    const marker = `__gridAddonRuntime_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
        await writePackage(modulesDir, 'runtime', {
            id: 'ext.runtime',
            server: {
                entry: 'server/index.mjs',
                websocketPath: '/api/addons/runtime'
            }
        }, {
            serverSource: `
                const state = globalThis[${JSON.stringify(marker)}] = {
                    factories: 0, upgrades: 0, closes: 0
                };
                export function createServerAddon() {
                    state.factories++;
                    return {
                        handleUpgrade(request, socket) {
                            state.upgrades++;
                            socket.addonRequest = request;
                        },
                        close() { state.closes++; }
                    };
                }
            `
        });

        const host = await createAddonHost({
            sourceModulesDir: modulesDir,
            dataDir: path.join(root, 'data'),
            repoDir: root,
            ...guards(),
            logger: quietLogger
        });
        try {
            assert.equal(globalThis[marker], undefined);
            assert.equal(host.addons.length, 1);
            assert.deepEqual(host.active, []);
            assert.equal(host.status[0].state, 'dormant');

            for (const request of [
                requestFor('/api/addons/runtime', { address: '192.0.2.4' }),
                requestFor('/api/addons/runtime', { origin: 'https://attacker.example' }),
                requestFor('/api/addons/runtime', { origin: 'http://localhost:9999' })
            ]) {
                const rejected = fakeSocket();
                assert.equal(host.handleUpgrade(request, rejected, Buffer.alloc(0)), true);
                assert.equal(rejected.destroyed, true);
                assert.match(rejected.output, /^HTTP\/1\.1 403 /);
                assert.equal(globalThis[marker], undefined, 'untrusted requests never import code');
            }
            for (const url of [
                '/api/addons', '/api/addons/runtime/', '/api/addons/runtime-child'
            ]) {
                const rejected = fakeSocket();
                assert.equal(host.handleUpgrade(requestFor(url), rejected, Buffer.alloc(0)), true);
                assert.match(rejected.output, /^HTTP\/1\.1 404 /);
                assert.equal(globalThis[marker], undefined, 'inexact routes never import code');
            }

            const head = Buffer.from('runtime-head');
            const socket = fakeSocket();
            const request = requestFor('/api/addons/runtime?session=one');
            assert.equal(host.handleUpgrade(request, socket, head), true);
            await eventually(() => socket.addonRequest);
            assert.equal(socket.addonRequest, request);
            assert.equal(socket.destroyed, false);
            assert.deepEqual(host.active, [{
                id: 'ext.runtime',
                slug: 'runtime',
                websocketPath: '/api/addons/runtime'
            }]);
            assert.equal(host.status[0].state, 'active');
            assert.equal(globalThis[marker].factories, 1);
            assert.equal(globalThis[marker].upgrades, 1);
        } finally {
            await host.close();
            assert.equal(globalThis[marker]?.closes, 1);
            delete globalThis[marker];
        }
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('eager server add-ons receive bounded Grid context and close once', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-active-'));
    const modulesDir = path.join(root, 'modules');
    const dataDir = path.join(root, 'data');
    const repoDir = path.join(root, 'repo');
    const marker = `__gridAddonActive_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const security = guards();
    try {
        await writePackage(modulesDir, 'example', {
            id: 'ext.example',
            client: { entry: 'index.js' },
            server: {
                entry: 'server/index.mjs',
                activation: 'eager',
                websocketPath: '/api/addons/example'
            }
        }, {
            serverSource: `
                export function createServerAddon(context) {
                    const state = globalThis[${JSON.stringify(marker)}] = {
                        context,
                        upgrades: 0,
                        closes: 0
                    };
                    return {
                        handleUpgrade(request, socket, head) {
                            state.upgrades++;
                            socket.addonRequest = request;
                            socket.addonHead = head;
                        },
                        close() { state.closes++; }
                    };
                }
            `
        });

        const host = await createAddonHost({
            sourceModulesDir: modulesDir,
            dataDir,
            repoDir,
            ...security,
            logger: quietLogger
        });
        const state = globalThis[marker];
        try {
            assert.deepEqual(host.active, [{
                id: 'ext.example',
                slug: 'example',
                websocketPath: '/api/addons/example'
            }]);
            assert.equal(state.context.slug, 'example');
            assert.equal(state.context.dataDir, dataDir);
            assert.equal(state.context.repoDir, repoDir);
            assert.equal(state.context.isLoopbackAddress, security.isLoopbackAddress);
            assert.equal(state.context.isTrustedBrowserOrigin, security.isTrustedBrowserOrigin);
            assert.equal(state.context.signal instanceof AbortSignal, true);
            assert.equal(state.context.manifest.id, 'ext.example');
            assert.equal(state.context.addonDir, await fs.realpath(path.join(modulesDir, 'example')));

            const head = Buffer.from('head');
            const exact = fakeSocket();
            assert.equal(host.handleUpgrade(
                requestFor('/api/addons/example?session=one'), exact, head
            ), true);
            assert.equal(state.upgrades, 1);
            assert.equal(exact.destroyed, false);
            assert.equal(exact.addonHead, head);

            for (const url of ['/api/addons/example/', '/api/addons/example-child']) {
                const rejected = fakeSocket();
                assert.equal(host.handleUpgrade(requestFor(url), rejected, Buffer.alloc(0)), true);
                assert.equal(rejected.destroyed, true);
                assert.match(rejected.output, /^HTTP\/1\.1 404 /);
            }
            const unrelated = fakeSocket();
            assert.equal(host.handleUpgrade(requestFor('/grid-peer'), unrelated, Buffer.alloc(0)), false);
            assert.equal(unrelated.destroyed, false);
            assert.equal(state.upgrades, 1);
        } finally {
            await host.close();
            await host.close();
            assert.equal(state.closes, 1);
            assert.deepEqual(host.active, []);
            delete globalThis[marker];
        }
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('shutdown waits for an asynchronous upgrade handoff before closing its add-on', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-upgrade-close-'));
    const modulesDir = path.join(root, 'modules');
    const marker = `__gridAddonUpgradeClose_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    let releaseUpgrade;
    globalThis[marker] = {
        upgrades: 0,
        closes: 0,
        ready: new Promise((resolve) => { releaseUpgrade = resolve; })
    };
    try {
        await writePackage(modulesDir, 'async-upgrade', {
            id: 'ext.async-upgrade',
            server: {
                entry: 'server/index.mjs',
                activation: 'eager',
                websocketPath: '/api/addons/async-upgrade'
            }
        }, {
            serverSource: `
                const state = globalThis[${JSON.stringify(marker)}];
                export function createServerAddon() {
                    return {
                        handleUpgrade() {
                            state.upgrades++;
                            return state.ready;
                        },
                        close() { state.closes++; }
                    };
                }
            `
        });

        const host = await createAddonHost({
            sourceModulesDir: modulesDir,
            dataDir: path.join(root, 'data'),
            repoDir: root,
            ...guards(),
            logger: quietLogger
        });
        let closed = false;
        try {
            host.handleUpgrade(
                requestFor('/api/addons/async-upgrade'), fakeSocket(), Buffer.alloc(0)
            );
            assert.equal(globalThis[marker].upgrades, 1);
            const closing = host.close().then(() => { closed = true; });
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(closed, false);
            assert.equal(globalThis[marker].closes, 0);
            releaseUpgrade();
            await closing;
            assert.equal(globalThis[marker].closes, 1);
        } finally {
            releaseUpgrade();
            await host.close();
        }
    } finally {
        delete globalThis[marker];
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('concurrent runtime upgrades single-flight activation and bound the wait queue', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-single-flight-'));
    const modulesDir = path.join(root, 'modules');
    const marker = `__gridAddonSingleFlight_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    let releaseFactory;
    globalThis[marker] = {
        imports: 0,
        factories: 0,
        upgrades: [],
        closes: 0,
        ready: new Promise((resolve) => { releaseFactory = resolve; })
    };
    try {
        await writePackage(modulesDir, 'deferred', {
            id: 'ext.deferred',
            server: {
                entry: 'server/index.mjs',
                websocketPath: '/api/addons/deferred'
            }
        }, {
            serverSource: `
                const state = globalThis[${JSON.stringify(marker)}];
                state.imports++;
                export async function createServerAddon() {
                    state.factories++;
                    await state.ready;
                    return {
                        handleUpgrade(_request, socket, head) {
                            state.upgrades.push(socket.label);
                            socket.addonHead = head;
                        },
                        close() { state.closes++; }
                    };
                }
            `
        });

        const host = await createAddonHost({
            sourceModulesDir: modulesDir,
            dataDir: path.join(root, 'data'),
            repoDir: root,
            ...guards(),
            maxPendingUpgrades: 2,
            logger: quietLogger
        });
        const first = Object.assign(fakeSocket(), { label: 'first' });
        const disconnected = Object.assign(fakeSocket(), { label: 'disconnected' });
        const overflow = Object.assign(fakeSocket(), { label: 'overflow' });
        try {
            assert.equal(host.handleUpgrade(
                requestFor('/api/addons/deferred'), first, Buffer.from('one')
            ), true);
            assert.equal(host.handleUpgrade(
                requestFor('/api/addons/deferred'), disconnected, Buffer.from('two')
            ), true);
            assert.equal(host.handleUpgrade(
                requestFor('/api/addons/deferred'), overflow, Buffer.from('three')
            ), true);
            assert.match(overflow.output, /^HTTP\/1\.1 503 /);

            disconnected.destroy();
            await eventually(() => globalThis[marker].factories === 1);
            assert.equal(globalThis[marker].imports, 1);
            assert.equal(host.status[0].state, 'activating');
            releaseFactory();
            await eventually(() => first.addonHead);

            assert.deepEqual(globalThis[marker].upgrades, ['first']);
            assert.equal(first.addonHead.toString(), 'one');
            assert.equal(globalThis[marker].factories, 1);
            assert.equal(host.status[0].state, 'active');
        } finally {
            releaseFactory();
            await host.close();
            assert.equal(globalThis[marker].closes, 1);
        }
    } finally {
        delete globalThis[marker];
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('activation failure is terminal and produces one bounded diagnostic', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-failure-'));
    const modulesDir = path.join(root, 'modules');
    const marker = `__gridAddonFailure_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    globalThis[marker] = { imports: 0, factories: 0 };
    try {
        await writePackage(modulesDir, 'broken', {
            id: 'ext.broken',
            server: {
                entry: 'server/index.mjs',
                websocketPath: '/api/addons/broken'
            }
        }, {
            serverSource: `
                const state = globalThis[${JSON.stringify(marker)}];
                state.imports++;
                export function createServerAddon() {
                    state.factories++;
                    throw new Error('deliberate activation failure');
                }
            `
        });

        const host = await createAddonHost({
            sourceModulesDir: modulesDir,
            dataDir: path.join(root, 'data'),
            repoDir: root,
            ...guards(),
            logger: quietLogger
        });
        try {
            const first = fakeSocket();
            host.handleUpgrade(requestFor('/api/addons/broken'), first, Buffer.alloc(0));
            await eventually(() => /^HTTP\/1\.1 503 /.test(first.output));

            const second = fakeSocket();
            host.handleUpgrade(requestFor('/api/addons/broken'), second, Buffer.alloc(0));
            assert.match(second.output, /^HTTP\/1\.1 503 /);
            assert.equal(globalThis[marker].imports, 1);
            assert.equal(globalThis[marker].factories, 1);
            assert.equal(host.status[0].state, 'failed');
            assert.equal(
                host.diagnostics.filter((item) => item.code === 'activation-failed').length,
                1
            );
        } finally {
            await host.close();
        }
    } finally {
        delete globalThis[marker];
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('closing during activation rejects waiters and closes the late instance once', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-close-race-'));
    const modulesDir = path.join(root, 'modules');
    const marker = `__gridAddonCloseRace_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    let releaseFactory;
    globalThis[marker] = {
        factories: 0,
        upgrades: 0,
        closes: 0,
        ready: new Promise((resolve) => { releaseFactory = resolve; })
    };
    try {
        await writePackage(modulesDir, 'closing', {
            id: 'ext.closing',
            server: {
                entry: 'server/index.mjs',
                websocketPath: '/api/addons/closing'
            }
        }, {
            serverSource: `
                const state = globalThis[${JSON.stringify(marker)}];
                export async function createServerAddon() {
                    state.factories++;
                    await state.ready;
                    return {
                        handleUpgrade() { state.upgrades++; },
                        close() { state.closes++; }
                    };
                }
            `
        });

        const host = await createAddonHost({
            sourceModulesDir: modulesDir,
            dataDir: path.join(root, 'data'),
            repoDir: root,
            ...guards(),
            logger: quietLogger
        });
        const waiting = fakeSocket();
        host.handleUpgrade(requestFor('/api/addons/closing'), waiting, Buffer.alloc(0));
        await eventually(() => globalThis[marker].factories === 1);

        const closing = host.close();
        assert.match(waiting.output, /^HTTP\/1\.1 503 /);
        const afterClose = fakeSocket();
        host.handleUpgrade(requestFor('/api/addons/closing'), afterClose, Buffer.alloc(0));
        assert.match(afterClose.output, /^HTTP\/1\.1 503 /);
        releaseFactory();
        await closing;
        await host.close();

        assert.equal(globalThis[marker].upgrades, 0);
        assert.equal(globalThis[marker].closes, 1);
        assert.deepEqual(host.active, []);
        assert.equal(host.status[0].state, 'closed');
    } finally {
        releaseFactory();
        delete globalThis[marker];
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('invalid ids, entries, activations, routes, and duplicate ids fail closed', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-invalid-'));
    const modulesDir = path.join(root, 'modules');
    try {
        await writePackage(modulesDir, 'bad-id', {
            id: '../bad',
            client: { entry: 'index.js' }
        });
        await writePackage(modulesDir, 'escaping', {
            id: 'ext.escaping',
            server: {
                entry: '../outside.mjs',
                websocketPath: '/api/addons/escaping'
            }
        });
        await writePackage(modulesDir, 'wrong-activation', {
            id: 'ext.wrong-activation',
            server: {
                entry: 'server/index.mjs',
                activation: 'startup-flag',
                websocketPath: '/api/addons/wrong-activation'
            }
        }, { serverSource: 'export function createServerAddon() {}' });
        await writePackage(modulesDir, 'wrong-route', {
            id: 'ext.wrong-route',
            server: {
                entry: 'server/index.mjs',
                websocketPath: '/api/addons/somewhere-else'
            }
        }, { serverSource: 'export function createServerAddon() {}' });
        for (const slug of ['duplicate-a', 'duplicate-b']) {
            await writePackage(modulesDir, slug, {
                id: 'ext.duplicate',
                client: { entry: 'index.js' }
            });
        }

        const discovery = discoverAddons({ sourceModulesDir: modulesDir });
        assert.deepEqual(discovery.addons.map((addon) => addon.slug), ['duplicate-a']);
        assert.equal(discovery.diagnostics.length, 5);
        assert.ok(discovery.diagnostics.every((item) => item.code === 'invalid-manifest'));
        assert.match(
            discovery.diagnostics.find((item) => item.slug === 'escaping').message,
            /relative|inside/i
        );
        assert.match(
            discovery.diagnostics.find((item) => item.slug === 'wrong-activation').message,
            /on-demand|eager/
        );
        assert.match(
            discovery.diagnostics.find((item) => item.slug === 'wrong-route').message,
            /exactly \/api\/addons\/wrong-route/
        );
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('the Grid server reserves unknown add-on WebSocket routes', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-addons-server-'));
    const started = await startServer(44870, dataDir);
    try {
        const status = await new Promise((resolve, reject) => {
            const socket = new WebSocket(`ws://127.0.0.1:${started.port}/api/addons/not-installed`);
            socket.once('unexpected-response', (_request, response) => {
                response.resume();
                resolve(response.statusCode);
            });
            socket.once('open', () => reject(new Error('Unknown add-on route entered the Grid socket')));
            socket.once('error', () => { /* unexpected-response carries the status */ });
        });
        assert.equal(status, 404);
        assert.ok(started.addonHost);
    } finally {
        await started.addonHost.close();
        await new Promise((resolve) => started.wss.close(resolve));
        await new Promise((resolve) => started.server.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});
