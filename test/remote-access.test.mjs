import assert from 'node:assert/strict';
import test from 'node:test';

import { isExpectedGridBrowserRequest } from '../server/addons.js';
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

test('the documented ws|wss switch selects the HTTP scheme', () => {
    // AGENTS.md documents serverProtocol=ws|wss because NetworkManager owns
    // the parameter. Reading it as http|https silently downgrades an explicitly
    // secure endpoint, and the browser blocks the fetch as mixed content
    // before the profile gate can finish.
    assert.equal(
        resolveStorageApiBase(fakeLocation('https://mac.ts.net/?serverHost=mac.ts.net&serverProtocol=wss')),
        'https://mac.ts.net:312/api/storage'
    );
    assert.equal(
        resolveStorageApiBase(fakeLocation('http://localhost:5173/?serverPort=313&serverProtocol=ws')),
        'http://localhost:313/api/storage'
    );
    // The explicit https spelling keeps working for anything already using it.
    assert.equal(
        resolveStorageApiBase(fakeLocation('https://mac.ts.net/?serverPort=443&serverProtocol=https')),
        'https://localhost:443/api/storage'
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

test('non-HTTP pages fall back to the loopback server', () => {
    assert.equal(isProxiedOrigin(fakeLocation('file:///Users/x/index.html')), false);
    assert.equal(
        resolveStorageApiBase(fakeLocation('file:///Users/x/index.html')),
        `http://localhost:${DEFAULT_SERVER_PORT}/api/storage`
    );
});
