// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    detectGridServer,
    isStandaloneRuntime,
    pinOwnServer,
    resolveServerApiBase,
    resolveStandalonePreference,
    standaloneModeUrl
} from '../src/core/serverEndpoint.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';
import { UpdateManager } from '../src/modules/core/update/UpdateManager.js';

// Run a callback with the boot flag main.js sets in standalone mode.
async function asStandalone(run) {
    const previousWindow = globalThis.window;
    globalThis.window = { ...(previousWindow || {}), gridStandalone: true };
    try {
        return await run();
    } finally {
        globalThis.window = previousWindow;
    }
}

const at = (href) => {
    const url = new URL(href);
    return {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        pathname: url.pathname,
        search: url.search
    };
};

test('standalone preference: explicit flags win, server coordinates mean server', () => {
    assert.equal(resolveStandalonePreference(at('https://host.example/?standalone=1')), 'local');
    assert.equal(resolveStandalonePreference(at('http://localhost:5173/?standalone=true')), 'local');
    assert.equal(resolveStandalonePreference(at('https://host.example/?standalone=0')), 'server');
    // The two-instance recipe names its target; it must never silently fall
    // back to a divergent standalone world when that target is down.
    assert.equal(resolveStandalonePreference(at('http://localhost:5173/?serverPort=313')), 'server');
    assert.equal(resolveStandalonePreference(at('https://host.example/?serverHost=box')), 'server');
});

test('standalone preference: non-http pages are local, http pages probe', () => {
    assert.equal(resolveStandalonePreference(at('file:///Users/me/grid.html')), 'local');
    assert.equal(resolveStandalonePreference(at('https://host.example/grid/')), 'auto');
    assert.equal(resolveStandalonePreference(at('http://localhost:5173/')), 'auto');
});

const jsonResponse = (payload, { status = 200, contentType = 'application/json' } = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    json: async () => payload
});

test('detectGridServer recognizes a Grid answer, including a structured denial', async () => {
    const grid = await detectGridServer(at('http://localhost:5173/'), {
        fetchImpl: async (url) => {
            assert.equal(url, 'http://localhost:312/api/app-settings');
            return jsonResponse({ mobileAccess: false, githubTokenConfigured: false });
        }
    });
    assert.equal(grid, true);

    // A reachable server may deny a remote renderer; that still proves a
    // server is there.
    const denied = await detectGridServer(at('https://proxy.example/'), {
        fetchImpl: async (url) => {
            assert.equal(url, '/api/app-settings');
            return jsonResponse({ error: 'Local Grid access only' }, { status: 403 });
        }
    });
    assert.equal(denied, true);

    // Header casing must not force standalone.
    const cased = await detectGridServer(at('http://localhost:5173/'), {
        fetchImpl: async () => jsonResponse(
            { mobileAccess: true, githubTokenConfigured: false },
            { contentType: 'Application/JSON; charset=utf-8' })
    });
    assert.equal(cased, true);
});

test('detectGridServer rejects static-host and unreachable answers', async () => {
    // A static host answering the API path with its SPA page.
    assert.equal(await detectGridServer(at('https://pages.example/grid/'), {
        fetchImpl: async () => jsonResponse('<!doctype html>', { contentType: 'text/html' })
    }), false);

    // JSON that is not Grid's shape (a JSON-happy static host or other app).
    assert.equal(await detectGridServer(at('https://pages.example/'), {
        fetchImpl: async () => jsonResponse({ hello: 'world' })
    }), false);

    // A gateway's JSON 404 must not masquerade as a Grid denial: only the
    // server's exact denial text counts, not arbitrary error JSON.
    assert.equal(await detectGridServer(at('https://pages.example/'), {
        fetchImpl: async () => jsonResponse({ error: 'Not Found' }, { status: 404 })
    }), false);

    // Connection refused.
    assert.equal(await detectGridServer(at('http://localhost:5173/'), {
        fetchImpl: async () => { throw new TypeError('Failed to fetch'); }
    }), false);

    // A hung endpoint is cut off by the probe timeout.
    assert.equal(await detectGridServer(at('http://localhost:5173/'), {
        timeoutMs: 20,
        fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
            signal?.addEventListener('abort',
                () => reject(new DOMException('Aborted', 'AbortError')));
        })
    }), false);
});

// A page location plus a history whose replaceState moves it, as a browser does.
function pageAt(href) {
    const location = { ...at(href), href };
    const history = {
        state: { kept: true },
        replaceState(state, _title, next) {
            assert.deepEqual(state, { kept: true });
            Object.assign(location, at(next), { href: next });
        }
    };
    return { location, history };
}

test('pinOwnServer keeps a page on the Grid that served it', async () => {
    const page = pageAt('http://localhost:4431/?guest=1');
    const asked = [];
    assert.equal(await pinOwnServer(page.location, {
        history: page.history,
        fetchImpl: async (url) => { asked.push(url); return jsonResponse({ mobileAccess: false }); }
    }), true);
    assert.deepEqual(asked, ['http://localhost:4431/api/app-settings']);
    assert.equal(page.location.href, 'http://localhost:4431/?guest=1&serverPort=4431');
    // Everything resolved afterwards, including by an older core image that
    // only understands the query parameter, reaches that server.
    assert.equal(resolveServerApiBase('/api/storage', page.location),
        'http://localhost:4431/api/storage');
    assert.equal(resolveStandalonePreference(page.location), 'server');

    // The companion HTTPS listener is a different port and scheme.
    const secure = pageAt('https://127.0.0.1:313/');
    await pinOwnServer(secure.location, {
        history: secure.history,
        fetchImpl: async () => jsonResponse({ mobileAccess: false })
    });
    assert.equal(resolveServerApiBase('/api/storage', secure.location),
        'https://127.0.0.1:313/api/storage');
});

test('pinOwnServer leaves Vite, static hosts and chosen servers alone', async () => {
    // Vite answers the API path with the app shell.
    const vite = pageAt('http://localhost:5173/');
    assert.equal(await pinOwnServer(vite.location, {
        history: vite.history,
        fetchImpl: async () => jsonResponse('<!doctype html>', { contentType: 'text/html' })
    }), false);
    assert.equal(vite.location.href, 'http://localhost:5173/');
    assert.equal(resolveServerApiBase('/api/storage', vite.location),
        'http://localhost:312/api/storage');

    for (const href of [
        'http://localhost:312/',
        'http://localhost:4431/?serverPort=313',
        'http://localhost:4431/?serverHost=box',
        'http://localhost:4431/?standalone=1',
        'https://mac.tailnet.ts.net:8443/',
        'file:///Users/me/grid.html'
    ]) {
        const page = pageAt(href);
        assert.equal(await pinOwnServer(page.location, {
            history: page.history,
            fetchImpl: async () => { throw new Error(`${href} must not be probed`); }
        }), false);
        assert.equal(page.location.href, href);
    }
});

test('standaloneModeUrl pins or clears the flag and keeps other coordinates', () => {
    assert.equal(
        standaloneModeUrl(true, { href: 'https://pages.example/grid/' }),
        'https://pages.example/grid/?standalone=1');
    // Other parameters (profile, server coordinates) survive the switch, and
    // clearing the flag returns the page to the auto probe.
    assert.equal(
        standaloneModeUrl(true, { href: 'http://localhost:5173/?profile=b' }),
        'http://localhost:5173/?profile=b&standalone=1');
    assert.equal(
        standaloneModeUrl(false, { href: 'https://pages.example/grid/?standalone=1' }),
        'https://pages.example/grid/');
    assert.equal(
        standaloneModeUrl(false, { href: 'http://localhost:5173/?standalone=1&serverPort=313' }),
        'http://localhost:5173/?serverPort=313');
});

test('standaloneModeUrl strips one-shot launch parameters', () => {
    // A --guest window's flag survives ordinary reloads by design, but a mode
    // switch promises the other mode's profile picker — replaying it would
    // silently mint the target mode's guest profile. profileAction and
    // discoverable are spent boot instructions and must not replay either.
    assert.equal(
        standaloneModeUrl(true, {
            href: 'http://localhost:312/?guest=1&discoverable=0&profileAction=create&profile=b'
        }),
        'http://localhost:312/?profile=b&standalone=1');
    assert.equal(
        standaloneModeUrl(false, {
            href: 'https://pages.example/grid/?standalone=1&guest=1'
        }),
        'https://pages.example/grid/');
});

test('a proxied subpath page resolves the API beside the bundle, not at the root', () => {
    assert.equal(resolveServerApiBase('/api/storage', at('https://proxy.example/')),
        '/api/storage');
    assert.equal(resolveServerApiBase('/api/storage', at('https://proxy.example/index.html')),
        '/api/storage');
    assert.equal(resolveServerApiBase('/api/storage', at('https://pages.example/grid/')),
        '/grid/api/storage');
    assert.equal(resolveServerApiBase('/api/update', at('https://pages.example/grid/index.html')),
        '/grid/api/update');
});

test('standalone network manager neither dials nor reconnects', async () => {
    await asStandalone(async () => {
        assert.equal(isStandaloneRuntime(), true);
        const net = Object.create(NetworkManager.prototype);
        net.eventListeners = new Map();
        net.diagnosticsLog = [];
        net.metrics = {};
        net.connectionHealth = 'unknown';
        net.nextReconnectAt = null;
        net.panelUI = null;
        net.reconnectTimer = null;

        net._scheduleReconnect('close');
        assert.equal(net.reconnectTimer, null);
        assert.equal(net.connectionStatus, 'standalone');

        assert.equal(net.retryConnection(), false);
        assert.equal(net.diagnosticsLog[0].type, 'manual-retry-skipped');

        await assert.rejects(net.connectDirectPeer('192.168.0.20:312'), /standalone/);
    });
});

test('standalone update manager answers locally and never fetches', async () => {
    await asStandalone(async () => {
        const storage = new Map();
        const manager = Object.create(UpdateManager.prototype);
        manager.grid = {
            storage: {
                get: (key, fallback) => storage.get(key) ?? fallback,
                set: (key, value) => storage.set(key, value)
            }
        };
        manager.ctx = { signal: undefined };

        const status = await manager.getStatus();
        assert.equal(status.supported, false);
        assert.equal(status.reason, 'standalone');
        assert.match(manager.describeStatus(status), /standalone/);

        const check = await manager.check();
        assert.equal(check.supported, false);
        assert.equal(check.reason, 'standalone');

        const applied = await manager.apply();
        assert.equal(applied.started, false);
        assert.equal(applied.reason, 'standalone');

        assert.equal(await manager.isGithubTokenStored(), false);
        await assert.rejects(manager.setGithubToken('token'), /standalone|machine-wide/);
    });
});
