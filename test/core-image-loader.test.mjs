// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { CORE_IMAGE_API_VERSION, CORE_IMAGE_MODULE_IDS } from '../shared/core-image-contract.js';
import { loadCoreImage } from '../src/core/CoreImageLoader.js';

const location = {
    protocol: 'http:',
    hostname: 'localhost',
    port: '5173',
    pathname: '/',
    search: '?serverPort=312'
};

function response(payload, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() { return payload; }
    };
}

function definitions() {
    return Object.fromEntries(CORE_IMAGE_MODULE_IDS.map((id) => [id, {}]));
}

function overlaySelection({ pending = true } = {}) {
    return {
        shellVersion: '0.0.6',
        coreApi: CORE_IMAGE_API_VERSION,
        source: 'overlay',
        image: {
            imageId: `sha256-${'a'.repeat(64)}`,
            version: '0.0.7',
            pending
        },
        bootToken: pending ? 'boot-token' : null,
        entry: 'entry.js'
    };
}

test('loads one complete overlay and confirms it after Engine boot', async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url, init });
        if (url.endsWith('/boot')) return response(overlaySelection());
        if (url.endsWith('/boot-confirmed')) return response({ confirmed: true });
        throw new Error(`unexpected fetch ${url}`);
    };
    let imported = null;
    const loaded = await loadCoreImage({
        location,
        fetchImpl,
        importModule: async (url) => {
            imported = url;
            return { coreImage: { coreApi: CORE_IMAGE_API_VERSION, modules: definitions() } };
        },
        logger: { warn() {}, error() {} }
    });

    assert.equal(loaded.source, 'overlay');
    assert.equal(
        imported,
        `http://localhost:312/api/core-images/active/sha256-${'a'.repeat(64)}/entry.js`
    );
    await loaded.confirmBoot();
    assert.equal(calls.at(-1).url, 'http://localhost:312/api/core-images/boot-confirmed');
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), {
        imageId: `sha256-${'a'.repeat(64)}`,
        bootToken: 'boot-token'
    });
});

test('an import failure reports the pending candidate and uses bundled core immediately', async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url, init });
        if (url.endsWith('/boot')) return response(overlaySelection());
        if (url.endsWith('/boot-failed')) return response({ rolledBack: true });
        throw new Error(`unexpected fetch ${url}`);
    };
    const loaded = await loadCoreImage({
        location,
        fetchImpl,
        importModule: async () => { throw new SyntaxError('broken image'); },
        logger: { warn() {}, error() {} }
    });

    assert.equal(loaded.source, 'bundled');
    assert.match(loaded.fallbackReason, /broken image/);
    assert.equal(calls.at(-1).url, 'http://localhost:312/api/core-images/boot-failed');
    assert.match(JSON.parse(calls.at(-1).init.body).reason, /import failed.*broken image/i);
});

test('an incomplete module export is rejected before Engine sees it', async () => {
    let failure = null;
    const fetchImpl = async (url, init = {}) => {
        if (url.endsWith('/boot')) return response(overlaySelection());
        if (url.endsWith('/boot-failed')) {
            failure = JSON.parse(init.body);
            return response({ rolledBack: true });
        }
        throw new Error(`unexpected fetch ${url}`);
    };
    const loaded = await loadCoreImage({
        location,
        fetchImpl,
        importModule: async () => ({
            coreImage: { coreApi: CORE_IMAGE_API_VERSION, modules: { 'core.storage': {} } }
        }),
        logger: { warn() {}, error() {} }
    });

    assert.equal(loaded.source, 'bundled');
    assert.match(failure.reason, /complete ordered core module set/i);
});

test('an unavailable image service is a non-fatal bundled fallback', async () => {
    const loaded = await loadCoreImage({
        location,
        fetchImpl: async () => { throw new Error('server offline'); },
        logger: { warn() {}, error() {} }
    });
    assert.equal(loaded.source, 'bundled');
    assert.match(loaded.fallbackReason, /server offline/);
});

test('an already-confirmed overlay does not emit another confirmation', async () => {
    let fetchCount = 0;
    const loaded = await loadCoreImage({
        location,
        fetchImpl: async () => {
            fetchCount++;
            return response(overlaySelection({ pending: false }));
        },
        importModule: async () => ({
            default: { coreApi: CORE_IMAGE_API_VERSION, modules: definitions() }
        }),
        logger: { warn() {}, error() {} }
    });
    await loaded.confirmBoot();
    assert.equal(fetchCount, 1);
});
