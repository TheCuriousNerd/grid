// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { makeSigningProfile, signedRequest, claimServerOwner } from './helpers/server-owner.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkServerIdentity } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import { isExpectedGridBrowserRequest } from '../server/addons.js';
import {
    isAuthorizedRendererUpgrade,
    isAuthorizedStaticRequest,
    isLoopbackAddress,
    isMobileTrustedBrowserOrigin,
    isMobileTrustedHostHeader,
    isPrivateNetworkAddress,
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

// Tests connect through loopback but must authenticate the certificate against
// the simulated phone Host. A custom identity check avoids putting an IP in
// the TLS SNI extension, which Node deprecates.
function tlsIdentityOptions(headers = {}) {
    const authority = String(headers.Host ?? headers.host ?? '127.0.0.1');
    let identity;
    try {
        identity = new URL(`https://${authority}`).hostname.replace(/^\[|\]$/g, '');
    } catch {
        identity = '127.0.0.1';
    }
    return {
        checkServerIdentity: (_hostname, certificate) =>
            checkServerIdentity(identity, certificate)
    };
}

function request(port, pathname, headers = {}, { method = 'GET', body = null } = {}) {
    return new Promise((resolve, reject) => {
        const outgoing = http.request({
            hostname: '127.0.0.1',
            port,
            path: pathname,
            method,
            headers
        }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => {
                const buffer = Buffer.concat(chunks);
                resolve({
                    status: response.statusCode,
                    headers: response.headers,
                    body: buffer.toString('utf8'),
                    buffer
                });
            });
        });
        outgoing.once('error', reject);
        outgoing.end(body === null ? undefined : body);
    });
}

function secureRequest(port, pathname, headers = {}, {
    method = 'GET',
    body = null,
    ca
} = {}) {
    return new Promise((resolve, reject) => {
        const outgoing = https.request({
            hostname: '127.0.0.1',
            ...tlsIdentityOptions(headers),
            agent: false,
            port,
            path: pathname,
            method,
            headers,
            ca,
            rejectUnauthorized: true
        }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => {
                const buffer = Buffer.concat(chunks);
                resolve({
                    status: response.statusCode,
                    headers: response.headers,
                    body: buffer.toString('utf8'),
                    buffer
                });
            });
        });
        outgoing.once('error', reject);
        outgoing.end(body === null ? undefined : body);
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

function trySecureRendererSocket(port, headers = {}, ca) {
    return new Promise((resolve) => {
        const socket = new WebSocket(`wss://127.0.0.1:${port}`, {
            headers,
            ca,
            rejectUnauthorized: true,
            ...tlsIdentityOptions(headers)
        });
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

function listenOnce(server, ...options) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(...options, () => resolve(server.address().port));
    });
}

const closeListener = (server) => new Promise((resolve) => server.close(resolve));
const noIPv6 = (error) => ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code);

// Two neighboring ports, for HTTP and HTTPS, that stay free until a server
// started later asks for them. Systems hand out higher ports to any program's
// outgoing connections, so one learned from `listen(0)` can be gone by then.
async function findFreePortPair() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const port = 20_000 + Math.floor(Math.random() * 12_000);
        try {
            for (const candidate of [port, port + 1]) {
                for (const host of ['127.0.0.1', '::1', undefined]) {
                    const server = http.createServer();
                    try {
                        await listenOnce(server, { port: candidate, host });
                    } catch (error) {
                        if (host === '::1' && noIPv6(error)) continue;
                        throw error;
                    }
                    await closeListener(server);
                }
            }
            return port;
        } catch (error) {
            if (error.code !== 'EADDRINUSE') throw error;
        }
    }
    throw new Error('no free port pair found');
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

test('private-network classification admits LAN and tailnet, never the internet', () => {
    for (const address of [
        '10.0.0.5', '172.16.4.1', '172.31.255.9', '192.168.1.20',
        '100.64.0.2', '100.127.3.4',          // CGNAT — Tailscale addresses
        '169.254.10.10',                       // IPv4 link-local
        '::ffff:192.168.1.20',                 // v4-mapped, as Node reports it
        'fd7a:115c:a1e0::1', 'fc00::1',        // ULA, incl. Tailscale's range
        'fe80::1', 'fe80::1%eth0'              // IPv6 link-local, with zone id
    ]) {
        assert.equal(isPrivateNetworkAddress(address), true, address);
    }
    for (const address of [
        '8.8.8.8', '100.63.0.1', '100.128.0.1', '172.15.0.1', '172.32.0.1',
        '193.168.1.1', '2001:4860:4860::8888', '::ffff:8.8.8.8',
        '127.0.0.1', '::1',                    // loopback is its own guard
        '', 'not-an-address', 'evil.example'
    ]) {
        assert.equal(isPrivateNetworkAddress(address), false, address || '(empty)');
    }
});

test('mobile trust accepts only rebinding-proof private names', () => {
    // Private literal IPs involve no DNS; *.ts.net resolves only through
    // Tailscale.
    for (const host of [
        '192.168.1.5', '192.168.1.5:312', '100.115.92.2:41400',
        '[fd7a:115c:a1e0::1]', '[fe80::1]:312',
        'mac.tailnet.ts.net', 'mac.tailnet.ts.net:8443'
    ]) {
        assert.equal(isMobileTrustedHostHeader(host), true, host);
    }
    for (const host of [
        'ts.net', 'evil.example', 'mac.tailnet.ts.net.evil.example',
        'localhost:312', '127.0.0.1.nip.io', '', null,
        // A PUBLIC literal is refused: a reverse proxy dials this server over
        // loopback, so a public-IP authority would otherwise pass every name
        // guard and hand a publicly exposed proxy renderer access.
        '203.0.113.9', '8.8.8.8:443', '[2001:4860:4860::8888]'
    ]) {
        assert.equal(isMobileTrustedHostHeader(host), false, String(host));
    }

    // Origins additionally require HTTPS: a rebinding attempt against an
    // https origin dies in the TLS handshake with this plaintext server, and
    // a plaintext page cannot boot the profile gate anyway.
    assert.equal(isMobileTrustedBrowserOrigin('https://192.168.1.5:312'), true);
    assert.equal(isMobileTrustedBrowserOrigin('https://mac.tailnet.ts.net'), true);
    assert.equal(isMobileTrustedBrowserOrigin('http://192.168.1.5:312'), false);
    assert.equal(isMobileTrustedBrowserOrigin('http://mac.tailnet.ts.net'), false);
    assert.equal(isMobileTrustedBrowserOrigin('https://203.0.113.9'), false);
    assert.equal(isMobileTrustedBrowserOrigin('file:///etc/passwd'), false);
    assert.equal(isMobileTrustedBrowserOrigin('not a url'), false);
});

test('a widened client-address policy still keeps no-Origin sockets loopback-only', () => {
    const relaxed = (address) => isLoopbackAddress(address) || isPrivateNetworkAddress(address);
    const trustedOrigin = (origin) => origin === 'https://mac.tailnet.ts.net';
    const upgrade = (headers, remoteAddress) => isAuthorizedRendererUpgrade(
        { headers, socket: { remoteAddress } },
        trustedOrigin,
        relaxed
    );

    // A browser on the LAN with a trusted Origin may now upgrade…
    assert.equal(upgrade({
        host: 'mac.tailnet.ts.net',
        origin: 'https://mac.tailnet.ts.net'
    }, '192.168.1.20'), true);
    // …but the native-tool exception never leaves the machine: a LAN client
    // forging a loopback Host and omitting Origin stays out, whatever the
    // injected address policy admits.
    assert.equal(upgrade({ host: 'localhost:312' }, '192.168.1.20'), false);
    assert.equal(upgrade({ host: '127.0.0.1:312' }, '100.64.0.2'), false);
    assert.equal(upgrade({ host: '127.0.0.1:312' }, '127.0.0.1'), true);
    // The public internet is refused before names are even considered.
    assert.equal(upgrade({
        host: 'mac.tailnet.ts.net',
        origin: 'https://mac.tailnet.ts.net'
    }, '203.0.113.9'), false);

    // The static bundle follows the same address policy.
    const trustedHost = (host) => host === 'mac.tailnet.ts.net';
    assert.equal(isAuthorizedStaticRequest({
        socket: { remoteAddress: '192.168.1.20' },
        headers: { host: 'mac.tailnet.ts.net' }
    }, trustedHost, relaxed), true);
    assert.equal(isAuthorizedStaticRequest({
        socket: { remoteAddress: '203.0.113.9' },
        headers: { host: 'mac.tailnet.ts.net' }
    }, trustedHost, relaxed), false);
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
        assert.ok(started.httpsPort > 0, 'the built path also owns a direct HTTPS listener');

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

        const localSettingsHeaders = {
            Host: `127.0.0.1:${started.port}`,
            Origin: `http://127.0.0.1:${started.port}`
        };
        const localSettings = JSON.parse((await request(
            started.port,
            '/api/app-settings',
            localSettingsHeaders
        )).body);
        assert.equal(localSettings.localHttps.port, started.httpsPort);
        assert.equal(localSettings.localHttps.caPath, '/api/local-https-ca.cer');
        assert.equal(
            localSettings.localHttps.caFingerprint,
            started.httpsCaFingerprint
        );

        const caDownload = await request(
            started.port,
            localSettings.localHttps.caPath,
            localSettingsHeaders
        );
        assert.equal(caDownload.status, 200);
        assert.equal(caDownload.headers['content-type'], 'application/x-x509-ca-cert');
        const caPem = new X509Certificate(caDownload.buffer).toString();
        const secureHeaders = {
            Host: `127.0.0.1:${started.httpsPort}`,
            Origin: `https://127.0.0.1:${started.httpsPort}`
        };
        const secureApp = await secureRequest(
            started.httpsPort,
            '/index.html',
            secureHeaders,
            { ca: caPem }
        );
        assert.equal(secureApp.status, 200);
        assert.equal(secureApp.body, indexBody);
        const secureStorage = await secureRequest(
            started.httpsPort,
            '/api/storage/list',
            secureHeaders,
            { ca: caPem }
        );
        assert.equal(secureStorage.status, 200);
        const secureSocket = await trySecureRendererSocket(
            started.httpsPort,
            secureHeaders,
            caPem
        );
        sockets.push(secureSocket.socket);
        assert.equal(secureSocket.connected, true,
            'the companion listener carries the renderer over trusted wss');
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

test('the mobile access switch relaxes the guards at runtime and persists', {
    timeout: 30_000
}, async (t) => {
    // The server reissues its certificate when this machine's addresses change,
    // and macOS changes its AirDrop address on its own every so often.
    const interfaces = os.networkInterfaces();
    t.mock.method(os, 'networkInterfaces', () => interfaces);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-mobile-access-'));
    const dataDir = path.join(root, 'data');
    const staticDir = path.join(root, 'dist');
    const indexBody = '<!doctype html><title>mobile-grid-test</title>';
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), indexBody);

    // No allowlist: everything admitted below must come from the switch alone.
    const previousTrustedOrigins = process.env.GRID_TRUSTED_ORIGINS;
    const previousDisableP2P = process.env.GRID_DISABLE_P2P;
    const previousHttpsHosts = process.env.GRID_HTTPS_HOSTS;
    delete process.env.GRID_TRUSTED_ORIGINS;
    process.env.GRID_DISABLE_P2P = 'true';
    process.env.GRID_HTTPS_HOSTS = '192.168.1.5';

    // The shape a Tailscale-proxied phone produces: same-origin GETs carry
    // the ts.net Host and no Origin; upgrades and mutations carry the Origin.
    const phoneGet = { Host: 'mac.tailnet.ts.net', 'Sec-Fetch-Site': 'same-origin' };
    const phoneOrigin = { Host: 'mac.tailnet.ts.net', Origin: 'https://mac.tailnet.ts.net' };
    const owner = await makeSigningProfile();
    const putSettings = async (port, value, headers) => request(port, '/api/app-settings', {
        'Content-Type': 'application/json',
        ...headers
    }, { method: 'PUT', body: JSON.stringify({ mobileAccess: value, requestProof: await signedRequest(port, owner, 'mobile-access', { mobileAccess: value }) }) });

    let started;
    let restarted;
    const sockets = [];
    try {
        started = await startBuiltServer({ port: 0, dataDir, staticDir });
        const port = started.port;
        assert.equal((await claimServerOwner(port, owner)).status, 200);
        const localOrigin = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` };

        // Off by default: without GRID_TRUSTED_ORIGINS the proxied names are
        // refused everywhere, exactly as before the switch existed.
        assert.equal((await request(port, '/index.html', phoneGet)).status, 403);
        assert.equal((await request(port, '/api/storage/list', phoneGet)).status, 403);
        const refusedSocket = await tryRendererSocket(port, phoneOrigin);
        sockets.push(refusedSocket.socket);
        assert.equal(refusedSocket.connected, false);

        // The switch is readable locally and never writable remotely.
        const initial = await request(port, '/api/app-settings', localOrigin);
        assert.equal(initial.status, 200);
        const initialState = JSON.parse(initial.body);
        assert.equal(initialState.mobileAccess, false);
        assert.equal(initialState.localHttps.port, started.httpsPort);
        assert.equal(initialState.localHttps.caPath, '/api/local-https-ca.cer');
        assert.ok(initialState.localHttps.certificateHosts.ips.includes('192.168.1.5'),
            'the simulated phone authority is present in the generated certificate');
        assert.equal((await putSettings(port, true, phoneOrigin)).status, 403,
            'a proxied client must not open its own door');
        assert.equal((await putSettings(port, true, {
            Host: `localhost:${port}`,
            'X-Forwarded-For': '100.64.0.2'
        })).status, 403, 'forwarding metadata excludes the no-Origin local-tool path');
        assert.equal((await request(port, '/index.html', phoneGet)).status, 403,
            'refused writes leave the guards closed');

        // The machine's own renderer flips it, live.
        const enabled = await putSettings(port, true, localOrigin);
        assert.equal(enabled.status, 200);
        const enabledState = JSON.parse(enabled.body);
        assert.equal(enabledState.mobileAccess, true);
        assert.equal(enabledState.githubTokenConfigured, false);
        // Mobile access is a LAN/tailnet decision and must never imply the
        // separate Internet-facing listener.
        assert.equal(enabledState.publicMesh.enabled, false);
        assert.equal(enabledState.publicMesh.listener?.enabled ?? false, false);

        // A proxied phone now works end to end with zero configuration…
        const app = await request(port, '/index.html', phoneGet);
        assert.equal(app.status, 200);
        assert.equal(app.body, indexBody);
        assert.equal((await request(port, '/api/storage/list', phoneGet)).status, 200);
        const phoneSettings = await request(port, '/api/app-settings', phoneGet);
        assert.equal(phoneSettings.status, 200,
            'a connected phone may read the switch state');
        const phoneSocket = await tryRendererSocket(port, phoneOrigin);
        sockets.push(phoneSocket.socket);
        assert.equal(phoneSocket.connected, true);

        // …as does a literal-IP authority, the LAN HTTPS-proxy shape.
        assert.equal((await request(port, '/index.html', {
            Host: `192.168.1.5:${port}`,
            'Sec-Fetch-Site': 'same-origin'
        })).status, 200);
        const directPhoneGet = {
            Host: `192.168.1.5:${started.httpsPort}`,
            'Sec-Fetch-Site': 'same-origin'
        };
        const directPhoneOrigin = {
            Host: `192.168.1.5:${started.httpsPort}`,
            Origin: `https://192.168.1.5:${started.httpsPort}`
        };
        const phoneCa = await request(
            port,
            initialState.localHttps.caPath,
            { Host: `192.168.1.5:${port}`, 'Sec-Fetch-Site': 'same-origin' }
        );
        assert.equal(phoneCa.status, 200,
            'the HTTP warning page can download the local CA after Mobile access opens');
        const phoneCaPem = new X509Certificate(phoneCa.buffer).toString();
        const directSecureApp = await secureRequest(
            started.httpsPort,
            '/index.html',
            directPhoneGet,
            { ca: phoneCaPem }
        );
        assert.equal(directSecureApp.status, 200);
        assert.equal(directSecureApp.body, indexBody);
        await assert.rejects(
            secureRequest(
                started.httpsPort,
                '/index.html',
                { Host: `192.168.1.6:${started.httpsPort}` },
                { ca: phoneCaPem }
            ),
            (error) => error?.code === 'ERR_TLS_CERT_ALTNAME_INVALID',
            'TLS rejects a simulated phone address absent from the certificate SANs'
        );
        assert.equal((await secureRequest(
            started.httpsPort,
            '/api/storage/list',
            directPhoneOrigin,
            { ca: phoneCaPem }
        )).status, 200);
        const directSecureSocket = await trySecureRendererSocket(
            started.httpsPort,
            directPhoneOrigin,
            phoneCaPem
        );
        sockets.push(directSecureSocket.socket);
        assert.equal(directSecureSocket.connected, true,
            'Mobile access carries a private-IP renderer over trusted wss');

        // What stays closed while the switch is on: plaintext origins,
        // arbitrary DNS names, and remote writes.
        const plaintextSocket = await tryRendererSocket(port, {
            Host: 'mac.tailnet.ts.net',
            Origin: 'http://mac.tailnet.ts.net'
        });
        sockets.push(plaintextSocket.socket);
        assert.equal(plaintextSocket.connected, false,
            'a plaintext origin cannot boot Grid and stays untrusted');
        assert.equal((await request(port, '/index.html', {
            Host: 'evil.example',
            'Sec-Fetch-Site': 'same-origin'
        })).status, 403, 'a rebindable DNS name still needs the explicit allowlist');
        assert.equal((await putSettings(port, false, phoneOrigin)).status, 403,
            'a connected phone cannot slam the door either');

        // The setting is machine state: it survives a restart from disk.
        const persisted = JSON.parse(
            await fs.readFile(path.join(dataDir, 'app_settings.json'), 'utf8')
        );
        assert.deepEqual(persisted, {
            mobileAccess: true,
            githubToken: null,
            guestProfilesAllowed: true,
            // Written alongside, and still off: enabling Mobile access must
            // never enable the Internet-facing listener as a side effect.
            publicMesh: { enabled: false, port: 4312, certPath: null, keyPath: null }
        });
        if (process.platform !== 'win32') {
            const mode = (await fs.stat(path.join(dataDir, 'app_settings.json'))).mode & 0o777;
            assert.equal(mode, 0o600,
                'the settings file that can hold a GitHub token is owner-only');
        }
        const initialLeaf = await fs.readFile(
            path.join(dataDir, '.grid-local-https', 'server-cert.pem'),
            'utf8'
        );
        await closeStartedServer(started, sockets.splice(0));
        started = null;

        restarted = await startBuiltServer({ port: 0, dataDir, staticDir });
        assert.equal(
            await fs.readFile(
                path.join(dataDir, '.grid-local-https', 'server-cert.pem'),
                'utf8'
            ),
            initialLeaf,
            'a valid CA-signed leaf is reused instead of regenerated on restart'
        );
        const rePort = restarted.port;
        const reLocalOrigin = {
            Host: `127.0.0.1:${rePort}`,
            Origin: `http://127.0.0.1:${rePort}`
        };
        const laterState = await request(rePort, '/api/app-settings', reLocalOrigin);
        const laterSettings = JSON.parse(laterState.body);
        assert.equal(laterSettings.mobileAccess, true);
        assert.equal(
            laterSettings.localHttps.caFingerprint,
            initialState.localHttps.caFingerprint,
            'the per-install CA stays stable so a phone trusts it only once'
        );
        assert.equal((await request(rePort, '/index.html', phoneGet)).status, 200,
            'the reopened server honors the persisted switch immediately');

        // The settings document is reserved from the generic filename API in
        // every direction — otherwise any connected renderer could rewrite
        // the next boot's state and bypass the loopback-only PUT policy.
        const forgedSave = await request(rePort, '/api/storage/save', {
            'Content-Type': 'application/json',
            ...reLocalOrigin
        }, {
            method: 'POST',
            body: JSON.stringify({
                filename: 'app_settings.json',
                content: { mobileAccess: true }
            })
        });
        assert.equal(forgedSave.status, 403);
        assert.equal((await request(
            rePort,
            '/api/storage/file/app_settings.json',
            reLocalOrigin,
            { method: 'DELETE' }
        )).status, 404);
        assert.equal((await request(rePort, '/api/storage/load/app_settings.json', reLocalOrigin)).status, 404);

        // A PUBLIC literal-IP authority stays out even with the switch on.
        assert.equal((await request(rePort, '/index.html', {
            Host: `203.0.113.9:${rePort}`,
            'Sec-Fetch-Site': 'same-origin'
        })).status, 403);

        // A failed persist must leave the live guards, the stored state, and
        // what the picker reports all agreeing: replace the settings file
        // with a directory so the write fails deterministically, then try to
        // turn the switch off.
        await fs.rm(path.join(dataDir, 'app_settings.json'));
        await fs.mkdir(path.join(dataDir, 'app_settings.json'));
        assert.equal((await putSettings(rePort, false, reLocalOrigin)).status, 500);
        const afterFailure = await request(rePort, '/api/app-settings', reLocalOrigin);
        assert.equal(JSON.parse(afterFailure.body).mobileAccess, true,
            'the live flag does not move when persistence fails');
        assert.equal((await request(rePort, '/index.html', phoneGet)).status, 200,
            'guards keep matching the reported state after a failed write');
    } finally {
        try {
            await closeStartedServer(started, sockets);
            await closeStartedServer(restarted, []);
        } finally {
            if (previousTrustedOrigins === undefined) delete process.env.GRID_TRUSTED_ORIGINS;
            else process.env.GRID_TRUSTED_ORIGINS = previousTrustedOrigins;
            if (previousDisableP2P === undefined) delete process.env.GRID_DISABLE_P2P;
            else process.env.GRID_DISABLE_P2P = previousDisableP2P;
            if (previousHttpsHosts === undefined) delete process.env.GRID_HTTPS_HOSTS;
            else process.env.GRID_HTTPS_HOSTS = previousHttpsHosts;
            await fs.rm(root, { recursive: true, force: true });
        }
    }
});

test('a port another program holds on loopback counts as in use', {
    timeout: 20_000
}, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-remote-shared-'));
    const staticDir = path.join(root, 'dist');
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html>');
    const previousDisableP2P = process.env.GRID_DISABLE_P2P;
    process.env.GRID_DISABLE_P2P = 'true';
    try {
        const port = await findFreePortPair();
        // macOS lets both listen, and gives loopback requests to the other one.
        // `localhost` can mean either address; the desktop app opens it.
        for (const host of ['127.0.0.1', '::1']) {
            for (const [held, message] of [
                [port, new RegExp(`^Port ${port} is already in use`)],
                [port + 1, new RegExp(`^HTTPS port ${port + 1} is already in use`)]
            ]) {
                await t.test(`${held === port ? 'HTTP' : 'HTTPS'} on ${host}`, async (t) => {
                    const other = http.createServer((_request, response) => response.end('another program'));
                    try {
                        await listenOnce(other, held, host);
                    } catch (error) {
                        if (host !== '::1' || !noIPv6(error)) throw error;
                        t.skip('this machine has no IPv6 loopback');
                        return;
                    }
                    let started;
                    try {
                        await assert.rejects(async () => {
                            started = await startBuiltServer({
                                port,
                                httpsPort: port + 1,
                                dataDir: await fs.mkdtemp(path.join(root, 'data-')),
                                staticDir
                            });
                        }, { message });
                    } finally {
                        await closeStartedServer(started);
                        await closeListener(other);
                    }
                });
            }
        }
    } finally {
        if (previousDisableP2P === undefined) delete process.env.GRID_DISABLE_P2P;
        else process.env.GRID_DISABLE_P2P = previousDisableP2P;
        await fs.rm(root, { recursive: true, force: true });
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

    // Two successive standalone processes must own this exact endpoint.
    const port = await findFreePortPair();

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
