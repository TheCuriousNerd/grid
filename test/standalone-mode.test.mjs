import assert from 'node:assert/strict';
import test from 'node:test';

import {
    detectGridServer,
    resolveStandalonePreference
} from '../src/core/serverEndpoint.js';

const at = (href) => {
    const url = new URL(href);
    return {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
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
