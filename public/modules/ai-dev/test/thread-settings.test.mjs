// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import aiDev from '../index.js';
import { AgentHost } from '../server/index.js';
import { CodexAppServerAdapter } from '../server/CodexAppServerAdapter.js';

const models = [
    { id: 'quick', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium'], serviceTiers: [{ id: 'priority', name: 'Fast' }] },
    { id: 'deep', supportedReasoningEfforts: ['high'], defaultReasoningEffort: 'high', serviceTiers: [] }
];

test('thread settings are owner-scoped, persist per thread, and reject unavailable model capabilities', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-thread-settings-'));
    const host = new AgentHost({ dataDir: dir });
    let restored;
    try {
        const turns = [];
        host._getAdapter = async () => ({
            listModels: async () => models,
            startTurn: async settings => { turns.push(settings); return { turnId: 'turn' }; }
        });
        host._scheduleTurnTimeout = () => {};
        host._scheduleThreadStatePersist = () => {};
        const ownerPublicKey = '04' + 'a'.repeat(128);
        const session = { id: 'owner', ownerPublicKey, threads: new Set(['a', 'b']), sockets: new Set() };
        host.sessions.set(session.id, session);
        for (const id of session.threads) host.threads.set(id, { id, sessionId: session.id, model: 'quick', effort: 'medium', serviceTier: 'default', completedTurnIds: new Set(), events: [], eventBytes: 0 });
        const result = await host._updateThreadSettings(session, { threadId: 'a', model: 'quick', effort: 'low', serviceTier: 'priority' });
        assert.equal(result.serviceTier, 'priority');
        assert.equal(host.threads.get('b').serviceTier, 'default');
        await assert.rejects(host._updateThreadSettings({ id: 'foreign' }, { threadId: 'a' }), /not found/);
        await assert.rejects(host._updateThreadSettings(session, { threadId: 'a', model: 'deep', effort: 'low' }), /reasoning/);
        await assert.rejects(host._updateThreadSettings(session, { threadId: 'a', model: 'deep', effort: 'high', serviceTier: 'priority' }), /Fast mode/);
        restored = new AgentHost({ dataDir: dir });
        const saved = restored.persistedProfiles.get(ownerPublicKey).threads;
        assert.equal(saved.find(thread => thread.id === 'a').serviceTier, 'priority');
        assert.equal(saved.find(thread => thread.id === 'a').effort, 'low');
        assert.equal(saved.find(thread => thread.id === 'b').serviceTier, 'default');
        await host._startTurn(session, { threadId: 'a', prompt: 'check saved settings' });
        assert.equal(turns[0].model, 'quick');
        assert.equal(turns[0].effort, 'low');
        assert.equal(turns[0].serviceTier, 'priority');
        host._persistThreadStateNow = () => { throw new Error('disk full'); };
        await assert.rejects(host._updateThreadSettings(session, { threadId: 'a', model: 'deep', effort: 'high' }), /disk full/);
        assert.equal(host.threads.get('a').model, 'quick');
        assert.equal(host.threads.get('a').serviceTier, 'priority');
    } finally {
        clearInterval(host.sweepTimer);
        clearInterval(restored?.sweepTimer);
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('fast and standard speed reach the Codex turn request explicitly', async () => {
    const adapter = new CodexAppServerAdapter();
    adapter.permissionProfileId = 'test';
    const calls = [];
    adapter.request = async (method, params) => { calls.push(params); return { turn: { id: 'turn' } }; };
    await adapter.startTurn({ threadId: 'a', prompt: 'hello', model: 'quick', effort: 'low', serviceTier: 'priority' });
    await adapter.startTurn({ threadId: 'b', prompt: 'hello', model: 'deep', effort: 'high', serviceTier: 'default' });
    assert.equal(calls[0].serviceTier, 'priority');
    assert.equal(calls[0].effort, 'low');
    assert.equal(calls[1].serviceTier, 'default');
    assert.equal(calls[1].model, 'deep');
});

test('switching tabs during a settings save cannot overwrite the newly selected thread', async () => {
    let finish;
    const a = { model: 'quick', effort: 'medium', serviceTier: 'default' };
    const b = { model: 'deep', effort: 'high', serviceTier: 'default' };
    const instance = Object.assign({}, aiDev, {
        ctx: {}, models, threads: new Map([['a', a], ['b', b]]), currentThreadId: 'a',
        threadSettingsPending: new Set(), _renderAll() {}, _notify() {},
        _request: async (_method, payload) => new Promise(resolve => { finish = () => resolve(payload); })
    });
    const pending = instance._saveThreadSettings({}, { effort: 'low', serviceTier: 'priority' });
    instance.currentThreadId = 'b';
    finish();
    await pending;
    assert.equal(a.serviceTier, 'priority');
    assert.equal(instance._threadSettings(), b);
    assert.deepEqual(b, { model: 'deep', effort: 'high', serviceTier: 'default' });
});
