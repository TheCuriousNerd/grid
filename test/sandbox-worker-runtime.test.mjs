// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { workerBootstrap } from '../src/core/sandbox/WorkerRuntime.js';

async function bootstrap({ cache = 'denied', directory = 'denied', indexed = 'denied', network = 'denied', code = 'self.__untrustedSourceRan=true;export default {};' } = {}) {
    let start;
    let intervals = 0;
    const messages = [];
    const encoded = [];
    const self = { origin: 'null', addEventListener(_name, handler) { start = handler; }, removeEventListener() {}, setInterval() { intervals++; } };
    const scope = {
        self, navigator: { storage: { getDirectory: async () => { if (directory === 'denied') throw new Error('denied'); return {}; } } },
        indexedDB: { open() { if (indexed === 'denied') throw new Error('denied'); return {}; } },
        caches: { keys: async () => { if (cache === 'denied') throw new Error('denied'); return []; } },
        fetch: async () => { if (network === 'denied') throw new Error('denied'); return {}; },
        TextEncoder, btoa(value) { encoded.push(value); return btoa(value); },
    };
    vm.runInNewContext(`(${workerBootstrap.toString()})()`, scope);
    await start({ ports: [{ postMessage: value => messages.push(structuredClone(value)) }], data: { code } });
    return { messages, intervals, encoded, self };
}

test('accessible CacheStorage fails closed before untrusted source is encoded, imported or scheduled', async () => {
    const probe = await bootstrap({ cache: 'available' });
    assert.deepEqual(probe.messages, [{ failed: 'Opaque Worker CacheStorage isolation unavailable' }]);
    assert.equal(probe.intervals, 0); assert.equal(probe.encoded.length, 0); assert.equal(probe.self.__untrustedSourceRan, undefined);
});

test('accessible OPFS fails closed before untrusted source is encoded, imported or scheduled', async () => {
    const probe = await bootstrap({ directory: 'available' });
    assert.deepEqual(probe.messages, [{ failed: 'Opaque Worker filesystem isolation unavailable' }]);
    assert.equal(probe.intervals, 0); assert.equal(probe.encoded.length, 0); assert.equal(probe.self.__untrustedSourceRan, undefined);
});

test('existing IndexedDB and network policy guards reject before any module code', async () => {
    for (const [options, message] of [[{ indexed: 'available' }, 'Opaque Worker storage isolation unavailable'], [{ network: 'available' }, 'Worker network CSP unavailable']]) {
        const probe = await bootstrap(options);
        assert.deepEqual(probe.messages, [{ failed: message }]);
        assert.equal(probe.intervals, 0); assert.equal(probe.encoded.length, 0); assert.equal(probe.self.__untrustedSourceRan, undefined);
    }
});

test('source carrier encodes a full 1 MiB of UTF-8 once without exceeding argument limits', async () => {
    const prefix = 'const label="café 🏒 日本語";export default {};/*';
    const remaining = 1048576 - new TextEncoder().encode(prefix + '*/').byteLength;
    const source = prefix + 'é'.repeat(Math.floor(remaining / 2)) + 'a'.repeat(remaining % 2) + '*/';
    const probe = await bootstrap({ code: source });
    assert.equal(probe.encoded.length, 1);
    const bytes = Uint8Array.from(probe.encoded[0], character => character.charCodeAt(0));
    assert.equal(bytes.byteLength, 1048576);
    assert.equal(new TextDecoder().decode(bytes), source);
    // Node's test VM intentionally has no dynamic-import loader. Browser and
    // Electron fixtures separately execute the same full-size data module.
    assert.match(probe.messages.at(-1).failed, /dynamic import|callback/i);
});
