import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import { isExpectedGridBrowserRequest } from '../server/addons.js';
import {
    isAuthorizedRendererUpgrade,
    isAuthorizedStaticRequest,
    isLoopbackAddress,
    parseTrustedOrigins
} from '../server/server.js';
import { startBuiltServer } from '../scripts/serve-built.mjs';
import {
    DEFAULT_SERVER_PORT,
    isProxiedOrigin,
    resolveServerEndpoint,
    resolveStorageApiBase
} from '../src/core/serverEndpoint.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';

const quietLogger = { warn() {} };
const testDir = path.dirname(fileURLToPath(import.meta.url));

function request(port, pathname, headers = {}) {
    return new Promise((resolve, reject) => {
        const outgoing = http.request({
            hostname: '127.0.0.1',
            port,
            path: pathname,
            method: 'GET',
            headers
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
        outgoing.end();
    });
}

function tryRendererSocket(port, headers = {}) {
    return new Promise((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
        let settled = false;
        const finish = (connected) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ connected, socket });
        };
        const timer = setTimeout(() => {
            socket.terminate();
            finish(false);
        }, 2_000);
        socket.once('open', () => finish(true));
        socket.once('error', () => finish(false));
        socket.once('close', () => finish(false));
    });
}

async function closeStartedServer(started, sockets = []) {
    for (const socket of sockets) {
        try { socket.terminate(); } catch { /* already closed */ }
    }
    for (const socket of started?.wss?.clients || []) {
        try { socket.terminate(); } catch { /* already closed */ }
    }
    if (started?.wss) {
        await new Promise((resolve) => started.wss.close(resolve));
    }
    if (started?.server) {
        await new Promise((resolve, reject) => {
            started.server.close((error) => error ? reject(error) : resolve());
        });
    }
}

function waitForChildExit(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
    });
}

function launchBuiltServerProcess({ port, dataDir, staticDir }) {
    const launcher = `
        import { runBuiltServer } from './scripts/serve-built.mjs';
        const { started } = await runBuiltServer({
            port: Number(process.env.GRID_TEST_REMOTE_PORT),
            dataDir: process.env.GRID_TEST_REMOTE_DATA_DIR,
            staticDir: process.env.GRID_TEST_REMOTE_STATIC_DIR
        });
        process.stdout.write('GRID_TEST_READY ' + started.port + '\\n');
    `;
    const child = spawn(process.execPath, [
        '--input-type=module',
        '--eval',
        launcher
    ], {
        cwd: path.resolve(testDir, '..'),
        env: {
            ...process.env,
            GRID_DISABLE_P2P: 'true',
            GRID_TEST_REMOTE_PORT: String(port),
            GRID_TEST_REMOTE_DATA_DIR: dataDir,
            GRID_TEST_REMOTE_STATIC_DIR: staticDir
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    const ready = new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const timeout = setTimeout(() => {
            reject(new Error(`built server did not become ready; stderr: ${stderr}`));
        }, 10_000);
        const cleanup = () => {
            clearTimeout(timeout);
            child.stdout.off('data', onStdout);
            child.stderr.off('data', onStderr);
            child.off('error', onError);
            child.off('exit', onEarlyExit);
        };
        const onStdout = (chunk) => {
            stdout += chunk;
            const match = stdout.match(/GRID_TEST_READY\s+(\d+)/);
            if (!match) return;
            cleanup();
            resolve(Number(match[1]));
        };
        const onStderr = (chunk) => {
            stderr += chunk;
        };
        const onError = (error) => {
            cleanup();
            reject(error);
        };
        const onEarlyExit = (code, signal) => {
            cleanup();
            reject(new Error(
                `built server exited before ready (${code ?? signal}); stderr: ${stderr}`
            ));
        };
        child.stdout.on('data', onStdout);
        child.stderr.on('data', onStderr);
        child.once('error', onError);
        child.once('exit', onEarlyExit);
    });

    return { child, ready };
}

function fakeLocation(href) {
    const url = new URL(href);
    return {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        search: url.search
    };
}

test('trusted origins are empty unless an operator opts in', () => {
    for (const raw of ['', '   ', undefined]) {
        const { origins, hosts } = parseTrustedOrigins(raw, quietLogger);
        assert.equal(origins.size, 0);
        assert.equal(hosts.size, 0);
    }
});

test('trusted origins preserve non-default ports in their Host authorities', () => {
    const { origins, hosts } = parseTrustedOrigins(
        'https://mac.tailnet.ts.net, https://mac.tailnet.ts.net:41400',
        quietLogger
    );
    assert.deepEqual([...origins].sort(), [
        'https://mac.tailnet.ts.net',
        'https://mac.tailnet.ts.net:41400'
    ]);
    assert.deepEqual([...hosts].sort(), [
        'mac.tailnet.ts.net',
        'mac.tailnet.ts.net:41400'
    ]);
});

test('extra trusted origins reject every transport except HTTPS', () => {
    const warnings = [];
    const logger = { warn: (message) => warnings.push(message) };
    const { origins, hosts } = parseTrustedOrigins(
        'not a url, file:///etc/passwd, http://mac.ts.net, ws://mac.ts.net, javascript:alert(1), https://ok.ts.net',
        logger
    );
    assert.deepEqual([...origins], ['https://ok.ts.net']);
    assert.deepEqual([...hosts], ['ok.ts.net']);
    assert.equal(warnings.length, 5, 'each rejected entry is reported');
});

test('a trusted origin never widens the loopback address requirement', () => {
    // parseTrustedOrigins is the whole surface of the opt-in: it yields names
    // only. If it ever gained an address or a CIDR, the guard in server.js that
    // keeps LAN clients out would be the thing quietly relaxed, so assert the
    // shape stays name-only.
    const parsed = parseTrustedOrigins('https://mac.tailnet.ts.net', quietLogger);
    assert.deepEqual(Object.keys(parsed).sort(), ['hosts', 'origins']);
    for (const value of [...parsed.origins, ...parsed.hosts]) {
        assert.equal(typeof value, 'string');
    }
});

test('a forged trusted Host cannot authorize a direct LAN bundle request', () => {
    const trustedHost = (host) => host === 'mac.tailnet.ts.net';
    const request = (remoteAddress) => ({
        socket: { remoteAddress },
        headers: { host: 'mac.tailnet.ts.net' }
    });

    assert.equal(isLoopbackAddress('127.0.0.1'), true);
    assert.equal(isAuthorizedStaticRequest(request('127.0.0.1'), trustedHost), true);
    assert.equal(isAuthorizedStaticRequest(request('192.168.1.20'), trustedHost), false);
});

test('a trusted hostname does not authorize a different proxy port', () => {
    const { hosts } = parseTrustedOrigins(
        'https://mac.tailnet.ts.net:8443',
        quietLogger
    );
    const trustedHost = (host) => {
        try {
            return hosts.has(new URL(`https://${host}`).host);
        } catch {
            return false;
        }
    };
    const requestFor = (host) => ({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host }
    });

    assert.equal(isAuthorizedStaticRequest(
        requestFor('mac.tailnet.ts.net:8443'),
        trustedHost
    ), true);
    assert.equal(isAuthorizedStaticRequest(
        requestFor('mac.tailnet.ts.net'),
        trustedHost
    ), false);
});

test('no-Origin renderer sockets are reserved for direct loopback tools', () => {
    const trustedOrigin = (origin) => origin === 'https://mac.tailnet.ts.net';
    const upgrade = (headers, remoteAddress = '127.0.0.1') =>
        isAuthorizedRendererUpgrade({ headers, socket: { remoteAddress } }, trustedOrigin);

    assert.equal(upgrade({ host: '127.0.0.1:312' }), true);
    assert.equal(upgrade({ host: 'mac.tailnet.ts.net' }), false,
        'an allowlisted proxy Host still needs a browser Origin');
    assert.equal(upgrade({
        host: 'localhost:312',
        'x-forwarded-for': '100.64.0.2'
    }), false, 'a proxy cannot gain the native-tool exception by rewriting Host');
    assert.equal(upgrade({
        host: 'mac.tailnet.ts.net',
        origin: 'https://mac.tailnet.ts.net'
    }), true);
    assert.equal(upgrade({
        host: 'mac.tailnet.ts.net',
        origin: 'https://evil.example'
    }), false);
    assert.equal(upgrade({ host: '127.0.0.1:312' }, '192.168.1.20'), false);
});

test('loopback pages address the server by its own port, not the page port', () => {
    // Vite dev: page on 5173, server on 312. Inferring from the page would
    // point the client at a port Grid does not listen on.
    assert.equal(
        resolveStorageApiBase(fakeLocation('http://localhost:5173/')),
        `http://localhost:${DEFAULT_SERVER_PORT}/api/storage`
    );
    assert.equal(
        resolveStorageApiBase(fakeLocation('http://127.0.0.1:312/index.html')),
        `http://127.0.0.1:${DEFAULT_SERVER_PORT}/api/storage`
    );
});

test('a proxied page addresses the API on its own origin', () => {
    // Tailscale Serve publishes one origin fronting both the bundle and /api.
    for (const href of [
        'https://mac.tailnet.ts.net/',
        'http://mac.tailnet.ts.net:41400/index.html'
    ]) {
        assert.equal(resolveStorageApiBase(fakeLocation(href)), '/api/storage');
    }
});

test('explicit server params outrank both loopback and proxy inference', () => {
    assert.equal(
        resolveStorageApiBase(fakeLocation('http://localhost:5173/?profile=b&serverPort=313')),
        'http://localhost:313/api/storage'
    );
    // The multi-instance recipe has to keep working from a proxied origin too:
    // a partial override retains the inferred host and other coordinates.
    assert.equal(
        resolveStorageApiBase(fakeLocation(
            'https://mac.tailnet.ts.net/?serverPort=313'
        )),
        'https://mac.tailnet.ts.net:313/api/storage'
    );
});

test('storage and WebSocket overrides resolve through one endpoint policy', () => {
    assert.deepEqual(
        resolveServerEndpoint(fakeLocation(
            'https://mac.tailnet.ts.net/?serverPort=313'
        )),
        {
            host: 'mac.tailnet.ts.net',
            port: 313,
            wsProtocol: 'wss',
            httpProtocol: 'https:',
            sameOrigin: false
        }
    );
    assert.equal(
        resolveStorageApiBase(fakeLocation(
            'https://mac.tailnet.ts.net/?serverHost=other.ts.net&serverProtocol=wss'
        )),
        'https://other.ts.net:443/api/storage'
    );
});

test('a proxied page ignores a stale saved localhost endpoint atomically', () => {
    const location = fakeLocation('https://mac.tailnet.ts.net/');
    const stale = { host: 'localhost', port: 312, protocol: 'ws' };
    const endpoint = resolveServerEndpoint(location, stale);

    assert.deepEqual(endpoint, {
        host: 'mac.tailnet.ts.net',
        port: 443,
        wsProtocol: 'wss',
        httpProtocol: 'https:',
        sameOrigin: true
    });
    assert.equal(resolveStorageApiBase(location), '/api/storage');

    const previousWindow = globalThis.window;
    globalThis.window = { location };
    try {
        const manager = Object.create(NetworkManager.prototype);
        manager.grid = {
            modules: {
                get: () => ({ api: { get: () => stale } })
            }
        };
        assert.deepEqual(manager._resolveServerEndpoint(), {
            protocol: 'wss',
            host: 'mac.tailnet.ts.net',
            port: 443,
            url: 'wss://mac.tailnet.ts.net:443'
        });
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }
});

test('the documented ws|wss switch selects the HTTP scheme', () => {
    // AGENTS.md documents serverProtocol=ws|wss because NetworkManager owns
    // the parameter. Reading it as http|https silently downgrades an explicitly
    // secure endpoint, and the browser blocks the fetch as mixed content
    // before the profile gate can finish.
    assert.equal(
        resolveStorageApiBase(fakeLocation('https://mac.ts.net/?serverHost=mac.ts.net&serverProtocol=wss')),
        'https://mac.ts.net:443/api/storage'
    );
    assert.equal(
        resolveStorageApiBase(fakeLocation('http://localhost:5173/?serverPort=313&serverProtocol=ws')),
        'http://localhost:313/api/storage'
    );
    // The explicit https spelling keeps working for anything already using it.
    assert.equal(
        resolveStorageApiBase(fakeLocation('https://mac.ts.net/?serverPort=443&serverProtocol=https')),
        'https://mac.ts.net:443/api/storage'
    );
});

test('a proxy on a default port can still upgrade the renderer socket', () => {
    // An HTTPS proxy listening on 443 forwards a bare Host with no ":443" to
    // read. Assuming 80 there compares 443 against 80, so the app would load
    // over the proxy and then never connect to collaboration.
    const trusted = (origin) => origin === 'https://mac.tailnet.ts.net';
    const upgrade = (origin, host) =>
        isExpectedGridBrowserRequest({ headers: { origin, host } }, trusted);

    assert.equal(upgrade('https://mac.tailnet.ts.net', 'mac.tailnet.ts.net'), true);
    assert.equal(upgrade('https://mac.tailnet.ts.net', 'mac.tailnet.ts.net:443'), true);
    // A mismatched port is still a mismatch.
    assert.equal(upgrade('https://mac.tailnet.ts.net', 'mac.tailnet.ts.net:8443'), false);
});

test('loopback upgrades are unaffected by the default-port inference', () => {
    const trusted = (origin) => origin.startsWith('http://localhost');
    const upgrade = (origin, host) =>
        isExpectedGridBrowserRequest({ headers: { origin, host } }, trusted);

    assert.equal(upgrade('http://localhost:312', 'localhost:312'), true);
    assert.equal(upgrade('http://localhost:312', 'localhost:313'), false);
    assert.equal(upgrade('http://localhost', 'localhost'), true);
});

test('the built remote path serves the app, storage, and authorized WebSocket together', {
    timeout: 20_000
}, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-remote-access-'));
    const dataDir = path.join(root, 'data');
    const staticDir = path.join(root, 'dist');
    const indexBody = '<!doctype html><title>remote-grid-test</title>';
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), indexBody);

    const previousTrustedOrigins = process.env.GRID_TRUSTED_ORIGINS;
    const previousDisableP2P = process.env.GRID_DISABLE_P2P;
    process.env.GRID_TRUSTED_ORIGINS = 'https://mac.tailnet.ts.net:8443';
    process.env.GRID_DISABLE_P2P = 'true';

    let started;
    const sockets = [];
    try {
        started = await startBuiltServer({ port: 0, dataDir, staticDir });
        assert.ok(started.port > 0, 'port zero resolves to the actual listening port');

        const proxyHeaders = {
            Host: 'mac.tailnet.ts.net:8443',
            Origin: 'https://mac.tailnet.ts.net:8443'
        };
        const app = await request(started.port, '/index.html', proxyHeaders);
        assert.equal(app.status, 200);
        assert.equal(app.body, indexBody);

        const storage = await request(started.port, '/api/storage/list', proxyHeaders);
        assert.equal(storage.status, 200);
        assert.deepEqual(JSON.parse(storage.body), []);

        const wrongProxyPort = {
            Host: 'mac.tailnet.ts.net',
            'Sec-Fetch-Site': 'same-origin'
        };
        const wrongPortApp = await request(started.port, '/index.html', wrongProxyPort);
        assert.equal(wrongPortApp.status, 403,
            'the same hostname on default 443 is not the allowlisted :8443 proxy');
        const wrongPortStorage = await request(
            started.port,
            '/api/storage/list',
            wrongProxyPort
        );
        assert.equal(wrongPortStorage.status, 403,
            'Host-only same-origin storage checks retain the allowlisted port');

        const proxied = await tryRendererSocket(started.port, proxyHeaders);
        sockets.push(proxied.socket);
        assert.equal(proxied.connected, true,
            'an allowlisted HTTPS proxy can upgrade the renderer socket');

        const missingOrigin = await tryRendererSocket(started.port, {
            Host: 'mac.tailnet.ts.net:8443'
        });
        sockets.push(missingOrigin.socket);
        assert.equal(missingOrigin.connected, false,
            'a proxy-shaped socket cannot bypass the allowlist by omitting Origin');

        const rewrittenHost = await tryRendererSocket(started.port, {
            Host: `localhost:${started.port}`,
            'X-Forwarded-For': '100.64.0.2'
        });
        sockets.push(rewrittenHost.socket);
        assert.equal(rewrittenHost.connected, false,
            'forwarding metadata keeps a rewritten Host out of the native-tool path');

        const localTool = await tryRendererSocket(started.port, {
            Host: `127.0.0.1:${started.port}`
        });
        sockets.push(localTool.socket);
        assert.equal(localTool.connected, true,
            'a direct loopback native tool still works without Origin');
    } finally {
        try {
            await closeStartedServer(started, sockets);
        } finally {
            if (previousTrustedOrigins === undefined) delete process.env.GRID_TRUSTED_ORIGINS;
            else process.env.GRID_TRUSTED_ORIGINS = previousTrustedOrigins;
            if (previousDisableP2P === undefined) delete process.env.GRID_DISABLE_P2P;
            else process.env.GRID_DISABLE_P2P = previousDisableP2P;
            await fs.rm(root, { recursive: true, force: true });
        }
    }
});

test('the standalone built server releases its port and data lock on SIGTERM', {
    timeout: 30_000
}, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-remote-signal-'));
    const dataDir = path.join(root, 'data');
    const staticDir = path.join(root, 'dist');
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(
        path.join(staticDir, 'index.html'),
        '<!doctype html><title>signal-test</title>'
    );

    // Reserve an ephemeral port long enough to learn its number, then verify
    // that two successive standalone processes can own that exact endpoint.
    const reservation = http.createServer();
    await new Promise((resolve, reject) => {
        reservation.once('error', reject);
        reservation.listen(0, '127.0.0.1', resolve);
    });
    const port = reservation.address().port;
    await new Promise((resolve, reject) => {
        reservation.close((error) => error ? reject(error) : resolve());
    });

    const children = new Set();
    try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const launched = launchBuiltServerProcess({ port, dataDir, staticDir });
            children.add(launched.child);
            assert.equal(await launched.ready, port);

            const exited = waitForChildExit(launched.child);
            assert.equal(launched.child.kill('SIGTERM'), true);
            assert.deepEqual(await exited, { code: 0, signal: null });
            children.delete(launched.child);

            await assert.rejects(
                fs.access(path.join(dataDir, '.grid-server.lock')),
                { code: 'ENOENT' },
                'shutdown must release the data-directory lock before exit'
            );
        }
    } finally {
        for (const child of children) {
            child.kill('SIGKILL');
            await waitForChildExit(child).catch(() => {});
        }
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('non-HTTP pages fall back to the loopback server', () => {
    assert.equal(isProxiedOrigin(fakeLocation('file:///Users/x/index.html')), false);
    assert.equal(
        resolveStorageApiBase(fakeLocation('file:///Users/x/index.html')),
        `http://localhost:${DEFAULT_SERVER_PORT}/api/storage`
    );
});
