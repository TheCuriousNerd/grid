// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { requestSandboxNetwork } from '../server/sandbox-network.js';

const origin = 'https://api.gridzero.app';
const args = { url: `${origin}/data?q=1` };
const publicLookup = async () => [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }];

function transport({ status = 200, headers = {}, chunks = ['hello'], stall = false } = {}) {
    const seen = [];
    let response;
    let outgoing;
    return {
        seen,
        get response() { return response; },
        get outgoing() { return outgoing; },
        requestImpl(options, callback) {
            seen.push(options); outgoing = new EventEmitter(); outgoing.destroyed = false;
            outgoing.destroy = () => { outgoing.destroyed = true; };
            outgoing.end = body => {
                outgoing.body = body;
                queueMicrotask(() => {
                    if (outgoing.destroyed) return;
                    response = new PassThrough(); response.statusCode = status; response.headers = headers;
                    callback(response);
                    if (!stall && !response.destroyed) {
                        for (const chunk of chunks) { if (response.destroyed) break; response.write(chunk); }
                        response.end();
                    }
                });
            };
            return outgoing;
        },
    };
}

test('privileged network transport resolves all DNS answers once and pins TLS to a validated address', async () => {
    const t = transport({ headers: { 'content-type': 'text/plain', 'set-cookie': 'secret' } }); let lookups = 0;
    const result = await requestSandboxNetwork(args, { networkOrigins: [origin], lookup: async (hostname, options) => {
        lookups++; assert.equal(hostname, 'api.gridzero.app'); assert.deepEqual(options, { all: true, verbatim: true }); return publicLookup();
    }, requestImpl: t.requestImpl });
    assert.deepEqual(result, { status: 200, headers: { 'content-type': 'text/plain' }, text: 'hello' });
    assert.equal(lookups, 1); assert.equal(t.seen.length, 1);
    const options = t.seen[0];
    assert.equal(options.hostname, 'api.gridzero.app'); assert.equal(options.servername, 'api.gridzero.app');
    assert.equal(options.rejectUnauthorized, true); assert.equal(options.agent, false); assert.equal(options.maxHeaderSize, 8192);
    assert.equal(options.path, '/data?q=1'); assert.equal(options.port, 443);
    await new Promise((resolve, reject) => options.lookup('api.gridzero.app', {}, (error, address, family) => {
        if (error) { reject(error); return; } assert.equal(address, '8.8.8.8'); assert.equal(family, 4); resolve();
    }));
    await new Promise(resolve => options.lookup('api.gridzero.app', { all: true }, (error, addresses) => { assert.equal(error, null); assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]); resolve(); }));
    await new Promise(resolve => options.lookup('localhost', {}, error => { assert.ok(error); resolve(); }));
});

test('privileged transport refuses loopback, private, special and mixed DNS answer sets before opening a socket', async () => {
    for (const addresses of [['127.0.0.1'], ['10.0.0.2'], ['169.254.169.254'], ['100.64.0.1'], ['::1'], ['::ffff:192.168.1.1'], ['203.0.113.1'], ['8.8.8.8', '192.168.1.1'], []]) {
        const t = transport();
        await assert.rejects(requestSandboxNetwork(args, { networkOrigins: [origin], lookup: async () => addresses.map(address => ({ address })), requestImpl: t.requestImpl }), /public DNS/);
        assert.equal(t.seen.length, 0);
    }
});

test('privileged transport validates destinations and anonymous request schemas again', async () => {
    const t = transport();
    for (const request of [{ url: 'https://127.0.0.1/' }, { url: 'http://api.gridzero.app/' }, { ...args, headers: { cookie: 'secret' } }, { ...args, url: 'https://elsewhere.gridzero.app/' }, { ...args, agent: true }]) {
        await assert.rejects(requestSandboxNetwork(request, { networkOrigins: [origin], lookup: publicLookup, requestImpl: t.requestImpl }));
    }
    assert.equal(t.seen.length, 0);
});

test('privileged transport forwards only bounded text bodies and safe headers', async () => {
    const t = transport({ status: 201 });
    await requestSandboxNetwork({ ...args, method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{"a":1}' }, { networkOrigins: [origin], lookup: publicLookup, requestImpl: t.requestImpl });
    assert.deepEqual(t.seen[0].headers, { 'content-type': 'application/json', accept: 'application/json', 'content-length': 7 });
    assert.equal(t.outgoing.body, '{"a":1}');
});

test('redirect responses are destroyed and never followed', async () => {
    const t = transport({ status: 302, headers: { location: 'https://127.0.0.1/' }, chunks: ['private'] });
    await assert.rejects(requestSandboxNetwork(args, { networkOrigins: [origin], lookup: publicLookup, requestImpl: t.requestImpl }), /redirect/);
    assert.equal(t.seen.length, 1); assert.equal(t.response.destroyed, true); assert.equal(t.outgoing.destroyed, true);
});

test('response cap covers content-length, streaming overflow and invalid UTF-8 expansion', async () => {
    for (const settings of [{ headers: { 'content-length': '65537' } }, { chunks: [Buffer.alloc(40000), Buffer.alloc(40000)] }, { chunks: [Buffer.alloc(65536, 0xff)] }]) {
        const t = transport(settings);
        await assert.rejects(requestSandboxNetwork(args, { networkOrigins: [origin], lookup: publicLookup, requestImpl: t.requestImpl }), /size quota/);
        assert.equal(t.outgoing.destroyed, true); assert.equal(t.response.destroyed, true);
    }
});

test('cancellation while DNS is pending prevents a late dial', async () => {
    let resolveDns; const dns = new Promise(resolve => { resolveDns = resolve; }); const abort = new AbortController(); const t = transport();
    const result = requestSandboxNetwork(args, { networkOrigins: [origin], signal: abort.signal, lookup: () => dns, requestImpl: t.requestImpl });
    abort.abort(); await assert.rejects(result, /cancelled/); resolveDns(await publicLookup());
    await new Promise(resolve => setImmediate(resolve)); assert.equal(t.seen.length, 0);
});

test('timeout covers DNS lookup as well as stalled HTTPS response', async () => {
    const t = transport();
    await assert.rejects(requestSandboxNetwork(args, { networkOrigins: [origin], timeoutMs: 10, lookup: () => new Promise(() => {}), requestImpl: t.requestImpl }), /timed out/);
    assert.equal(t.seen.length, 0);
    const stalled = transport({ stall: true });
    await assert.rejects(requestSandboxNetwork(args, { networkOrigins: [origin], timeoutMs: 10, lookup: publicLookup, requestImpl: stalled.requestImpl }), /timed out/);
    assert.equal(stalled.outgoing.destroyed, true); assert.equal(stalled.response.destroyed, true);
});

test('cancellation destroys an active HTTPS socket and stream', async () => {
    const t = transport({ stall: true }); const abort = new AbortController();
    const result = requestSandboxNetwork(args, { networkOrigins: [origin], signal: abort.signal, lookup: publicLookup, requestImpl: t.requestImpl });
    await new Promise(resolve => setImmediate(resolve)); abort.abort();
    await assert.rejects(result, /cancelled/); assert.equal(t.outgoing.destroyed, true); assert.equal(t.response.destroyed, true);
});
