// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { registerSandboxNetworkIpc, SANDBOX_NETWORK_IPC } from '../electron/sandbox-network.js';

const origin = 'https://api.gridzero.app';
const payload = (requestId = 'random-request-123456') => ({ requestId, request: { url: `${origin}/data` }, networkOrigins: [origin] });
const result = { status: 200, headers: {}, text: 'hello' };
function harness(requestNetwork = async () => result) {
    const handlers = new Map(); const sender = new EventEmitter(); sender.mainFrame = {}; sender.isDestroyed = () => false;
    const owner = { webContents: sender, isDestroyed: () => false }; const event = { sender, senderFrame: sender.mainFrame };
    const dispose = registerSandboxNetworkIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler), removeHandler: name => handlers.delete(name) }, auth: current => current?.sender === sender ? owner : null, requestNetwork });
    return { handlers, sender, owner, event, dispose, request: (value = payload(), current = event) => handlers.get(SANDBOX_NETWORK_IPC.request)(current, value), cancel: (id, current = event) => handlers.get(SANDBOX_NETWORK_IPC.cancel)(current, { requestId: id }) };
}
function waitingTransport() {
    const seen = [];
    return { seen, requestNetwork(request, { signal }) {
        return new Promise((resolve, reject) => {
            seen.push({ request, signal, resolve });
            signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        });
    } };
}

test('sandbox network IPC accepts only the authorized window top frame and validates all payload fields', async () => {
    const h = harness();
    assert.deepEqual(await h.request(), result);
    await assert.rejects(h.request(payload(), { ...h.event, senderFrame: {} }), /authorized/);
    await assert.rejects(h.request(payload(), { ...h.event, sender: new EventEmitter() }), /authorized/);
    for (const value of [{ ...payload(), extra: true }, { ...payload(), requestId: 'tiny' }, { ...payload(), request: { url: 'https://127.0.0.1/' } }, { ...payload(), networkOrigins: ['http://example.org'] }]) {
        await assert.rejects(h.request(value));
    }
    assert.equal(h.sender.listenerCount('destroyed'), 0); assert.equal(h.sender.listenerCount('did-start-navigation'), 0);
    h.dispose(); assert.equal(h.handlers.size, 0);
});

test('sandbox network IPC limits global window concurrency, refuses duplicate IDs, and frees completed slots', async () => {
    const transport = waitingTransport(); const h = harness(transport.requestNetwork);
    const a = h.request(payload('random-request-111111')); const b = h.request(payload('random-request-222222'));
    await assert.rejects(h.request(payload('random-request-111111')), /duplicate/);
    await assert.rejects(h.request(payload('random-request-333333')), /concurrency/);
    transport.seen[0].resolve(result); await a;
    const c = h.request(payload('random-request-333333'));
    transport.seen[1].resolve(result); transport.seen[2].resolve(result); await Promise.all([b, c]);
    assert.equal(h.sender.listenerCount('destroyed'), 0); assert.equal(h.sender.listenerCount('did-start-navigation'), 0);
});

test('sandbox network cancellation is caller-owned and aborts the transport', async () => {
    const transport = waitingTransport(); const h = harness(transport.requestNetwork);
    const pending = h.request();
    assert.throws(() => h.cancel(payload().requestId, { ...h.event, sender: new EventEmitter() }), /authorized/);
    assert.equal(h.cancel('another-request-123456'), false);
    assert.equal(h.cancel(payload().requestId), true);
    await assert.rejects(pending, /cancelled/); assert.equal(transport.seen[0].signal.aborted, true);
});

test('main-frame navigation, destroyed window and disposer abort all active requests', async () => {
    for (const action of ['navigation', 'destroyed', 'dispose']) {
        const transport = waitingTransport(); const h = harness(transport.requestNetwork); const pending = h.request();
        h.sender.emit('did-start-navigation', {}, 'https://subframe/', false, false);
        assert.equal(transport.seen[0].signal.aborted, false);
        if (action === 'navigation') h.sender.emit('did-start-navigation', {}, 'https://next/', false, true);
        if (action === 'destroyed') h.sender.emit('destroyed');
        if (action === 'dispose') h.dispose();
        await assert.rejects(pending, /cancelled/); assert.equal(transport.seen[0].signal.aborted, true);
        assert.equal(h.sender.listenerCount('destroyed'), 0); assert.equal(h.sender.listenerCount('did-start-navigation'), 0);
    }
});

test('late results after frame replacement are rejected before crossing IPC', async () => {
    let complete; const h = harness(() => new Promise(resolve => { complete = resolve; })); const pending = h.request();
    h.sender.mainFrame = {}; complete(result);
    await assert.rejects(pending, /revoked/);
    assert.equal(h.sender.listenerCount('destroyed'), 0);
});
