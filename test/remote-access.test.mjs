import assert from 'node:assert/strict';
import test from 'node:test';

import { parseTrustedOrigins } from '../server/server.js';
import {
    DEFAULT_SERVER_PORT,
    isProxiedOrigin,
    resolveStorageApiBase
} from '../src/core/serverEndpoint.js';

const quietLogger = { warn() {} };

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
        const { origins, hostnames } = parseTrustedOrigins(raw, quietLogger);
        assert.equal(origins.size, 0);
        assert.equal(hostnames.size, 0);
    }
});

test('trusted origins parse into an origin set and a hostname set', () => {
    const { origins, hostnames } = parseTrustedOrigins(
        'https://mac.tailnet.ts.net, http://mac.tailnet.ts.net:41400',
        quietLogger
    );
    assert.deepEqual([...origins].sort(), [
        'http://mac.tailnet.ts.net:41400',
        'https://mac.tailnet.ts.net'
    ]);
    // Host is matched by name alone; both entries collapse to one hostname.
    assert.deepEqual([...hostnames], ['mac.tailnet.ts.net']);
});

test('trusted origins reject entries that are not http(s) origins', () => {
    const warnings = [];
    const logger = { warn: (message) => warnings.push(message) };
    const { origins, hostnames } = parseTrustedOrigins(
        'not a url, file:///etc/passwd, ws://mac.ts.net, javascript:alert(1), https://ok.ts.net',
        logger
    );
    assert.deepEqual([...origins], ['https://ok.ts.net']);
    assert.deepEqual([...hostnames], ['ok.ts.net']);
    assert.equal(warnings.length, 4, 'each rejected entry is reported');
});

test('a trusted origin never widens the loopback address requirement', () => {
    // parseTrustedOrigins is the whole surface of the opt-in: it yields names
    // only. If it ever gained an address or a CIDR, the guard in server.js that
    // keeps LAN clients out would be the thing quietly relaxed, so assert the
    // shape stays name-only.
    const parsed = parseTrustedOrigins('https://mac.tailnet.ts.net', quietLogger);
    assert.deepEqual(Object.keys(parsed).sort(), ['hostnames', 'origins']);
    for (const value of [...parsed.origins, ...parsed.hostnames]) {
        assert.equal(typeof value, 'string');
    }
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
        `http://localhost:${DEFAULT_SERVER_PORT}/api/storage`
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
    // The multi-instance recipe has to keep working from a proxied origin too.
    assert.equal(
        resolveStorageApiBase(fakeLocation('https://mac.tailnet.ts.net/?serverPort=313')),
        'http://localhost:313/api/storage'
    );
});

test('non-HTTP pages fall back to the loopback server', () => {
    assert.equal(isProxiedOrigin(fakeLocation('file:///Users/x/index.html')), false);
    assert.equal(
        resolveStorageApiBase(fakeLocation('file:///Users/x/index.html')),
        `http://localhost:${DEFAULT_SERVER_PORT}/api/storage`
    );
});
