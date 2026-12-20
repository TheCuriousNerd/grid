// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import Ajv2020 from 'ajv/dist/2020.js';
import aiDev, { validateWorldAction, worldActionLimit, WORLD_ACTION_GRANT_TTL } from '../index.js';
import { AgentHost } from '../server/index.js';
import { callGrid, serveMcp, TOOLS } from '../mcp/index.mjs';
import { UndoHistory } from '../../../../src/modules/core/ui/UndoHistory.js';

test('client entry loads from a non-hierarchical URL without relative imports', async () => {
    // Node's file import resolves relative helpers and hides the bug that
    // Grid's fetch -> Blob -> import installation path exposes. A data URL
    // exercises the same no-relative-base constraint without browser globals.
    const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    let loaded;
    try {
        loaded = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
    } catch (error) {
        // Do not dump the enormous data URL in test failures.
        assert.fail(`Client entry cannot load without a file base: ${error.code || error.name}`);
    }
    assert.equal(loaded.manifest.id, 'ext.ai-dev');
    assert.equal(typeof loaded.default.onLoad, 'function');
    assert.equal(loaded.WORLD_ACTION_LIMIT, 40);
    assert.equal(loaded.validateWorldAction({ action: 'rename', arguments: { entityId: 'cube', name: 'Beacon' },
        requestId: 'request', contextToken: 'context' }), 'grid_rename_entity');
});

test('direct action schema declares native transform units', () => {
    const tool = TOOLS.find(tool => tool.name === 'grid_dev_world_action');
    for (const branch of tool.inputSchema.oneOf) {
        const properties = branch.properties.arguments.properties;
        if (properties.position) assert.match(properties.position.description, /meters/);
        if (properties.rotation) assert.match(properties.rotation.description, /radians, not degrees/);
        if (properties.scale) assert.match(properties.scale.description, /Dimensionless/);
    }
});

function renderer() {
    let owner = 'owner', layer = 'personal';
    const objects = [{ id: 'cube', name: 'Cube', position: { x: 0, y: 1, z: 0 }, canModify: true }];
    const calls = [], notices = [], history = new UndoHistory();
    const ui = {
        runWorldMutation: work => history.runMutation(work),
        inspectActiveWorld: ({ entityId } = {}) => ({ entities: entityId ? objects.filter(e => e.id === entityId) : objects, total: objects.length }),
        transformEntity(id, patch) { calls.push(['transform', id, patch]); const entity = objects.find(e => e.id === id && e.canModify); if (!entity) return false; Object.assign(entity, patch); return entity; },
        renameEntity(id, name) { calls.push(['rename', id]); const entity = objects.find(e => e.id === id && e.canModify); if (!entity) return false; entity.name = name; return entity; },
        removeEntity(id) { calls.push(['remove', id]); return !!objects.find(e => e.id === id && e.canModify); },
        interactEntity(id, source, options) { calls.push(['interact', id, source, options]); return !!objects.find(e => e.id === id && e.canModify); },
        async spawnEntityGraphFromData(records, label, options) {
            calls.push(['spawn', records, options]);
            assert.equal(options.isCurrent(), true);
            options.signal.throwIfAborted();
            return records.map(record => ({ id: record.data.id, data: record.data, position: record.data.position }));
        }
    };
    const modules = new Map([
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: owner }) } }],
        ['core.permissions', { api: { can: () => true } }],
        ['core.spaces', { api: { getContext: () => ({ type: 'personal' }), getActiveLayer: () => layer } }],
        ['core.ui', { api: ui }]
    ]);
    const instance = Object.assign({}, aiDev, {
        ctx: { signal: new AbortController().signal }, sessionOwnerKey: 'owner', disposed: false,
        socketReady: true, socket: {}, inspectionInFlight: new Set(), directWorldCount: 0,
        delegation: { enabled: true, connectionId: 'connection' },
        grid: { modules: { get: id => modules.get(id), list: () => [] } },
        _notify: value => notices.push(value), _renderAll() {}, _request: async () => {}
    });
    const enable = (grantId = 'grant', mode = 'short') => {
        instance._revokeDirectWorldActions();
        instance.directWorldEnableIdentity = instance._directWorldIdentity();
        instance.directWorldEnableIntent = { id: grantId, mode, connectionId: instance.delegation.connectionId,
            identity: instance.directWorldEnableIdentity, requestedAt: Date.now() };
        instance._setDelegationState({ ...instance.delegation, worldActionsEnabled: true, worldActionGrantId: grantId,
            worldActionMode: mode, worldActionLimit: worldActionLimit(mode), worldActionEnableIntent: grantId,
            worldActionExpiresAt: Date.now() + WORLD_ACTION_GRANT_TTL });
    };
    const context = async () => (await instance._inspectGrid('context', {})).worldActionContext;
    const action = async (kind = 'move', args = { entityId: 'cube', position: { x: 2, y: 3, z: 4 } }, extra = {}) => {
        const observed = await context();
        return { requestId: 'transport', connectionId: instance.delegation.connectionId, expiresAt: Date.now() + 10000,
            method: 'world_action', arguments: { requestId: 'request', action: kind, arguments: args,
                contextToken: observed?.contextToken || 'missing', grantId: instance.delegation.worldActionGrantId, ...extra } };
    };
    return { instance, enable, context, action, calls, ui, objects, notices, history, modules,
        owner: value => { owner = value; }, layer: value => { layer = value; } };
}

async function connected(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-world-actions-'));
    const host = new AgentHost({ dataDir: root, adapterName: 'mock' });
    const session = { id: 'session', ownerPublicKey: 'owner', workspaceKey: 'a'.repeat(40), sockets: new Set(), threads: new Set(), attachments: new Map() };
    host.sessions.set(session.id, session);
    const socket = new EventEmitter();
    Object.assign(socket, { readyState: 1, aiSession: session, send() {}, close() { this.readyState = 3; this.emit('close'); } });
    host.attachSocket(socket); socket.aiSession = session; session.sockets.add(socket);
    const status = await host._setDelegation(socket, { enabled: true });
    const bridge = host.delegations.get(session.id);
    const r = renderer();
    r.instance.socket = socket;
    r.instance.delegation = status;
    socket.send = raw => {
        const msg = JSON.parse(raw);
        if (msg.type.startsWith('inspection/')) void r.instance._onSocketMessage(raw);
        else if (msg.type === 'delegation/updated') r.instance._setDelegationState(msg.payload);
    };
    r.instance._request = async (type, payload) => {
        if (type === 'inspection/respond') return bridge.respondInspection(socket, payload);
        if (type === 'delegation/world-actions') return bridge.setWorldActions(payload.enabled, payload.mode, payload.enableIntent);
    };
    // Any attempt to start a provider is a hard failure, not a mock success.
    host._startThread = host._startTurn = () => { throw new Error('Provider must not start for direct actions'); };
    t.after(async () => { await host.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const enable = async (mode = 'short') => {
        r.instance.directWorldEnableIdentity = r.instance._directWorldIdentity();
        const intent = { id: crypto.randomUUID(), mode, connectionId: bridge.connectionId,
            identity: r.instance.directWorldEnableIdentity, requestedAt: Date.now() };
        r.instance.directWorldEnableIntent = intent;
        await host._handleMessage(socket, { type: 'delegation/world-actions', payload: { enabled: true, mode, enableIntent: intent.id } });
    };
    return { ...r, host, bridge, socket, session, file: status.connectionFile, enable };
}

for (const outcome of ['success', 'failure']) {
    for (const newerState of ['pending', 'granted']) {
        test(`mode change revokes pending server enable; stale ${outcome} cannot affect newer ${newerState} enable`, async t => {
            const f = await connected(t);
            const requests = [];
            f.instance._request = (type, payload) => {
                assert.equal(type, 'delegation/world-actions');
                return new Promise((resolve, reject) => requests.push({ payload, resolve, reject }));
            };
            const process = request => {
                f.bridge.setWorldActions(request.payload.enabled, request.payload.mode, request.payload.enableIntent);
                return f.bridge.publicStatus();
            };
            const oldEnable = f.instance._enableDirectWorldActions();
            const oldStatus = process(requests[0]); // Server accepts; broadcast and reply are delayed.
            assert.equal(f.bridge.publicStatus().worldActionsEnabled, true);
            assert.ok(f.instance.directWorldEnableIntent);
            assert.equal(!!f.instance.delegation.worldActionsEnabled, false);

            f.instance._setDirectWorldMode('long-session');
            assert.equal(requests.length, 2, 'mode change must send disable even before enable acknowledgement');
            assert.equal(requests[1].payload.enabled, false);
            f.instance._setDelegationState(oldStatus); // Ordered old broadcast still cannot adopt revoked intent.
            assert.equal(f.instance.delegation.worldActionsEnabled, false);
            const disabled = process(requests[1]);
            f.instance._setDelegationState(disabled);
            assert.equal((await callGrid(f.file, 'status')).worldActionsEnabled, false);
            assert.equal(f.instance.delegation.worldActionsEnabled, false);
            assert.equal(f.instance.directWorldEnableIntent, null);
            assert.equal(f.instance.directWorldGrant, null);
            assert.equal(requests.length, 2, 'changing mode never automatically re-enables');

            const freshEnable = f.instance._enableDirectWorldActions();
            assert.equal(requests[2].payload.mode, 'long-session');
            let freshStatus;
            if (newerState === 'granted') {
                freshStatus = process(requests[2]);
                f.instance._setDelegationState(freshStatus);
                requests[2].resolve(freshStatus);
                await freshEnable;
            }
            // Delayed RPC completions are independent of ordered server broadcasts.
            requests[1].resolve(disabled);
            if (outcome === 'success') requests[0].resolve(oldStatus);
            else requests[0].reject(new Error('Old enable failed'));
            await oldEnable;
            assert.equal(requests.length, 3, 'stale callback must not send a compensating revoke');
            assert.equal(f.notices.length, 0, 'stale failure must not report against the new request');
            if (newerState === 'pending') {
                assert.equal(f.instance.directWorldEnableIntent.id, requests[2].payload.enableIntent);
                freshStatus = process(requests[2]);
                f.instance._setDelegationState(freshStatus);
                requests[2].resolve(freshStatus);
                await freshEnable;
            }
            assert.equal((await callGrid(f.file, 'status')).worldActionsEnabled, true);
            assert.equal(f.instance.delegation.worldActionsEnabled, true);
            assert.equal(f.instance.delegation.worldActionMode, 'long-session');
            assert.equal(f.instance.delegation.worldActionGrantId, freshStatus.worldActionGrantId);
            assert.ok(f.instance.directWorldGrant);
            assert.equal(f.calls.length, 0, 'regression does not mutate world objects');
        });
    }
}

test('MCP direct tool reaches renderer executor without any provider and default denies existing grants', async t => {
    const f = await connected(t);
    assert.ok(TOOLS.find(tool => tool.name === 'grid_dev_world_action'));
    const args = { action: 'rename', arguments: { entityId: 'cube', name: 'Direct' }, contextToken: 'missing', requestId: 'one' };
    await assert.rejects(callGrid(f.file, 'world_action', args), /Enable direct/);
    assert.equal((await callGrid(f.file, 'context')).worldActionContext, null);
    await f.enable();
    args.contextToken = (await callGrid(f.file, 'context')).worldActionContext.contextToken;
    const input = new PassThrough(), output = new PassThrough();
    let buffer = '';
    const response = new Promise(resolve => output.on('data', chunk => {
        buffer += chunk;
        const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) { const value = JSON.parse(line); if (value.id === 'action') resolve(value); }
    }));
    serveMcp(f.file, input, output);
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize' }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 'action', method: 'tools/call', params: { name: 'grid_dev_world_action', arguments: args } }) + '\n');
    const reply = await response;
    input.end();
    assert.equal(reply.result.isError, undefined);
    const result = JSON.parse(reply.result.content[0].text);
    assert.equal(result.remainingActions, 39);
    assert.equal(f.objects[0].name, 'Direct');
    assert.match(f.notices.at(-1), /MCP: Renamed/);
    assert.equal(f.session.threads.size, 0);
    await assert.rejects(callGrid(f.file, 'world_action', args), /replay/);
    await assert.rejects(callGrid(f.file, 'world_action', { ...args, requestId: 'two' }), /stale/);
    assert.equal((await callGrid(f.file, 'status')).connected, true);
});

test('explicit grant only belongs to the enabling socket; reload, revocation and disconnect revoke', async t => {
    const f = await connected(t);
    await f.enable();
    const other = { readyState: 1, aiSession: f.session, send() {} };
    f.session.sockets.add(other);
    await assert.rejects(f.host._handleMessage(other, { type: 'delegation/world-actions', payload: { enabled: true } }), /this window first/);
    const observed = await callGrid(f.file, 'context');
    f.bridge.setWorldActions(false);
    await assert.rejects(callGrid(f.file, 'world_action', { action: 'remove', arguments: { entityId: 'cube' }, contextToken: observed.worldActionContext.contextToken, requestId: 'remove' }), /Enable direct/);
    await f.enable();
    f.bridge.prepareReload();
    assert.equal(f.bridge.publicStatus().worldActionsEnabled, false);
    assert.equal(f.bridge.publicStatus().coreImagesEnabled, false);
    f.socket.close();
    await assert.rejects(callGrid(f.file, 'context'), /disconnected/);
});

test('direct renderer reuses guarded primitive/transform/rename/interact/remove executors', async () => {
    const f = renderer(); f.enable();
    for (const [kind, args] of [
        ['spawn', { primitive: 'cube', position: { x: 1, y: 1, z: 1 } }],
        ['move', { entityId: 'cube', position: { x: 2, y: 3, z: 4 } }],
        ['transform', { entityId: 'cube', scale: { x: 2, y: 2, z: 2 } }],
        ['rename', { entityId: 'cube', name: 'New name' }], ['interact', { entityId: 'cube' }], ['remove', { entityId: 'cube' }]
    ]) {
        const payload = await f.action(kind, args);
        assert.ok((await f.instance._handleDirectWorldAction(payload, () => true)).summary);
        await assert.rejects(f.instance._handleDirectWorldAction(payload, () => true), /stale/);
    }
    assert.deepEqual(f.calls.map(call => call[0]), ['spawn', 'transform', 'transform', 'rename', 'interact', 'remove']);
    assert.deepEqual(f.calls.find(call => call[0] === 'interact')[3], { waitForCompletion: true });
});

for (const mode of ['short', 'long-session']) {
test(`${mode}: permission denial, inactive targets, profile/context changes, expiry and old grants fail closed`, async () => {
    for (const change of [f => { f.objects[0].type = 'core:avatar'; }, f => { f.objects[0].canModify = false; }, f => f.objects.splice(0), f => f.owner('other'),
        f => f.modules.delete('core.permissions'), f => f.layer('other'), f => f.instance._revokeDirectWorldActions(), f => f.enable('new-grant'),
        f => { f.instance.directWorldContext.expiresAt = 0; }, f => { f.instance.disposed = true; }]) {
        const f = renderer(); f.enable('grant', mode); const payload = await f.action(); change(f);
        await assert.rejects(f.instance._handleDirectWorldAction(payload, () => !f.instance.disposed), /allow|stale|owns|active world/);
    }
    const f = renderer();
    const payload = await f.action();
    await assert.rejects(f.instance._handleDirectWorldAction(payload, () => true), /stale/);
    f.instance._setDelegationState({ enabled: true, worldActionsEnabled: true, worldActionGrantId: 'foreign' });
    assert.equal(f.instance.delegation.worldActionsEnabled, false, 'broadcasts are not local grants');
});
}

test('no queued/interleaved actions; revocation cancels asynchronous primitive preparation', async () => {
    const f = renderer(); f.enable();
    let release, options;
    f.ui.spawnEntityGraphFromData = async (records, label, guard) => {
        options = guard; await new Promise(resolve => { release = resolve; });
        guard.signal.throwIfAborted();
        if (!guard.isCurrent()) throw new Error('stale');
        return [];
    };
    const payload = await f.action('spawn', { primitive: 'cube', position: { x: 0, y: 1, z: 0 } });
    const pending = f.instance._handleDirectWorldAction(payload, () => true);
    assert.equal(options.isCurrent(), true);
    await assert.rejects(f.instance._executeSpaceTool('grid_rename_entity', { entityId: 'cube', name: 'Overlap' }), /already in progress/);
    f.instance._revokeDirectWorldActions();
    release();
    await assert.rejects(pending, /abort|stale/i);
    assert.equal(f.history.mutating, false);
});

test('server rejects interleaving, counts denied attempts and caps explicit grants', async t => {
    const f = await connected(t); await f.enable();
    f.socket.send = () => {};
    const params = { action: 'remove', arguments: { entityId: 'cube' }, contextToken: 'token', requestId: 'first' };
    const pending = f.bridge.invoke('world_action', params);
    await assert.rejects(f.bridge.invoke('world_action', { ...params, requestId: 'next' }), /already pending/);
    f.bridge.setWorldActions(false);
    await assert.rejects(pending, /revoked/);
    f.bridge.setWorldActions(true, 'short', 'new-intent');
    await assert.rejects(f.bridge.invoke('world_action', params), /replay/);
    f.bridge.worldActionCount = 40;
    await assert.rejects(f.bridge.invoke('world_action', { ...params, requestId: 'last' }), /budget exhausted/);
});

for (const [mode, attempts] of [['short', 40], ['long-session', 41]]) {
    test(`${mode} grant executes ${attempts} actual bridge/renderer actions with independent budgets`, async t => {
        const f = await connected(t); await f.enable(mode);
        const original = f.bridge.publicStatus();
        for (let i = 0; i < attempts; i++) {
            const context = (await callGrid(f.file, 'context')).worldActionContext;
            assert.equal(context.mode, mode);
            assert.equal(context.limit, worldActionLimit(mode));
            assert.equal(context.remaining, worldActionLimit(mode) - i);
            assert.equal(context.grantExpiresAt, original.worldActionExpiresAt);
            const result = await callGrid(f.file, 'world_action', { action: 'rename', arguments: { entityId: 'cube', name: `Edit ${i}` },
                contextToken: context.contextToken, requestId: `edit-${i}` });
            assert.equal(result.remainingActions, worldActionLimit(mode) - i - 1);
        }
        assert.equal(f.calls.length, attempts);
        assert.equal(f.bridge.worldActionCount, attempts);
        assert.equal(f.instance.directWorldCount, attempts);
        const status = await callGrid(f.file, 'status');
        assert.equal(status.worldActionMode, mode);
        assert.equal(status.worldActionLimit, worldActionLimit(mode));
        assert.equal(status.remainingWorldActions, worldActionLimit(mode) - attempts);
        f.bridge.setWorldActions(true, mode, 'ignored-while-enabled');
        assert.equal(f.bridge.worldActionExpiresAt, original.worldActionExpiresAt);
        assert.equal(f.bridge.worldActionCount, attempts, 'enable again cannot replenish');
        if (mode === 'short') {
            assert.equal((await callGrid(f.file, 'context')).worldActionContext, null);
            await assert.rejects(callGrid(f.file, 'world_action', { action: 'remove', arguments: { entityId: 'cube' },
                contextToken: 'token', requestId: 'over-limit' }), /budget exhausted/);
        } else {
            f.bridge.worldActionCount = 10000;
            await assert.rejects(callGrid(f.file, 'world_action', { action: 'remove', arguments: { entityId: 'cube' },
                contextToken: 'token', requestId: 'over-limit' }), /budget exhausted/);
        }
        // Even if a server incorrectly dispatched an extra action, renderer refuses.
        f.instance.directWorldCount = worldActionLimit(mode) - 1;
        const payload = await f.action();
        f.instance.directWorldCount++;
        await assert.rejects(f.instance._handleDirectWorldAction(payload, () => true), /budget exhausted/);
    });
}

test('renderer rejects silent upgrades, renewals and regrants without fresh mode-bound UI intent', async () => {
    for (const patch of [ { worldActionMode: 'long-session', worldActionLimit: 10000 },
        { worldActionGrantId: 'replacement' }, { connectionId: 'other' },
        { worldActionExpiresAt: Date.now() + WORLD_ACTION_GRANT_TTL + 5000 } ]) {
        const f = renderer(); f.enable();
        const payload = await f.action();
        f.instance._setDelegationState({ ...f.instance.delegation, ...patch });
        assert.equal(f.instance.delegation.worldActionsEnabled, false);
        await assert.rejects(f.instance._handleDirectWorldAction(payload, () => true), /stale/);
    }
    const f = renderer(); f.enable();
    const original = { ...f.instance.delegation };
    f.instance._setDirectWorldMode('long-session');
    assert.equal(f.instance.delegation.worldActionsEnabled, false);
    assert.equal(f.instance.directWorldMode, 'long-session');
    f.instance._setDelegationState(original);
    assert.equal(f.instance.delegation.worldActionsEnabled, false, 'old status cannot regrant');
    f.instance.directWorldEnableIdentity = f.instance._directWorldIdentity();
    f.instance.directWorldEnableIntent = { id: 'short-intent', mode: 'short', connectionId: 'connection',
        identity: f.instance.directWorldEnableIdentity, requestedAt: Date.now() };
    f.instance._setDelegationState({ ...original, worldActionEnableIntent: 'short-intent',
        worldActionMode: 'long-session', worldActionLimit: 10000 });
    assert.equal(f.instance.delegation.worldActionsEnabled, false, 'short intent cannot authorize long');
});

test('server requires fresh UI intent, refuses in-place upgrades and keeps MCP permissionless', async t => {
    const f = await connected(t);
    assert.throws(() => f.bridge.setWorldActions(true, 'long-session'), /intent/);
    assert.throws(() => f.bridge.setWorldActions(true, 'unknown', 'intent'), /mode/);
    await f.enable();
    const intent = f.bridge.worldActionEnableIntent;
    assert.throws(() => f.bridge.setWorldActions(true, 'long-session', 'another'), /Revoke/);
    for (const method of ['setWorldActions', 'world-actions', 'enable', 'renew']) {
        await assert.rejects(callGrid(f.file, method, { enabled: true, mode: 'long-session' }), /Unsupported/);
    }
    f.bridge.setWorldActions(false);
    assert.throws(() => f.bridge.setWorldActions(true, 'long-session', intent), /intent/);
    // A compromised caller of the renderer socket path cannot create UI intent:
    // the server can record the request, but the actual mutation owner refuses it.
    f.instance._revokeDirectWorldActions();
    await f.host._handleMessage(f.socket, { type: 'delegation/world-actions', payload: {
        enabled: true, mode: 'long-session', enableIntent: 'not-from-ui' } });
    assert.equal(f.instance.delegation.worldActionsEnabled, false);
    assert.equal((await callGrid(f.file, 'context')).worldActionContext, null);
});

test('grant expiry revokes on both sides independently and cannot silently renew', async t => {
    const f = await connected(t); await f.enable('long-session');
    const old = f.bridge.publicStatus();
    const payload = await f.action();
    f.instance.delegation = { ...f.instance.delegation, worldActionExpiresAt: Date.now() - 1 };
    await assert.rejects(f.instance._handleDirectWorldAction(payload, () => true), /stale/);
    assert.equal((await f.context()), null);
    assert.equal(f.instance.delegation.worldActionsEnabled, false);
    f.instance._setDelegationState(old);
    assert.equal(f.instance.delegation.worldActionsEnabled, false);
    f.bridge.setWorldActions(false);
    await f.enable('long-session');
    f.bridge.worldActionExpiresAt = Date.now() - 1;
    assert.equal((await callGrid(f.file, 'status')).worldActionsEnabled, false);
    assert.equal(f.bridge.worldActionGrantId, null);
});

test('renderer expiry timer cancels preparation without waiting for another request', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const f = renderer(); f.enable('long', 'long-session');
    const pending = new AbortController();
    f.instance.directWorldPending = { controller: pending };
    t.mock.timers.tick(WORLD_ACTION_GRANT_TTL);
    assert.equal(f.instance.delegation.worldActionsEnabled, false);
    assert.equal(pending.signal.aborted, true);
    assert.equal(f.instance.directWorldEnableIntent, null);
    assert.equal(f.instance.directWorldGrant, null);
});

test('server expiry timer revokes pending work and requires a fresh explicit intent', async t => {
    const f = await connected(t);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    await f.enable('long-session');
    const intent = f.bridge.worldActionEnableIntent;
    // Keep an action pending without renderer execution. Its ordinary deadline
    // also cancels, but the grant itself must expire independently of that work.
    f.socket.send = () => {};
    const pending = f.bridge.invoke('world_action', { action: 'remove', arguments: { entityId: 'cube' },
        contextToken: 'token', requestId: 'expires' });
    const rejected = assert.rejects(pending, /timed out|revoked/);
    t.mock.timers.tick(WORLD_ACTION_GRANT_TTL);
    await rejected;
    assert.equal(f.bridge.worldActionsEnabled, false);
    assert.equal(f.bridge.worldActionGrantId, null);
    assert.equal(f.bridge.worldActionCount, 1);
    assert.throws(() => f.bridge.setWorldActions(true, 'long-session', intent), /intent/);
    t.mock.timers.reset();
});

test('strict direct action validation refuses unknown fields, nested extras, nonfinite and bounds', () => {
    const base = { requestId: 'one', contextToken: 'token', action: 'move', arguments: { entityId: 'cube', position: { x: 0, y: 1, z: 0 } } };
    for (const params of [ { ...base, action: 'eval' }, { ...base, code: 'alert(1)' }, { ...base, arguments: { ...base.arguments, layer: 'inactive' } },
        ...[NaN, Infinity, -Infinity, 10001, '1', null].map(x => ({ ...base, arguments: { ...base.arguments, position: { x, y: 0, z: 0 } } })),
        { ...base, arguments: { ...base.arguments, position: { x: 1, y: 2, z: 3, extra: true } } },
        { ...base, arguments: { entityId: ' cube ', position: base.arguments.position } },
        { ...base, action: 'transform', arguments: { entityId: 'cube', scale: { x: 0, y: 1, z: 1 } } },
        { ...base, action: 'rename', arguments: { entityId: 'cube', name: 'x'.repeat(121) } },
        { ...base, action: 'spawn', arguments: { primitive: 'module', position: base.arguments.position } }
    ]) assert.throws(() => validateWorldAction(params), /Invalid|Unknown/);
});

test('advertised Draft 2020-12 schema discriminates every direct action exactly like runtime validation', () => {
    const schema = TOOLS.find(tool => tool.name === 'grid_dev_world_action').inputSchema;
    assert.equal(schema.type, 'object');
    assert.deepEqual(Object.keys(schema.properties).sort(), ['action', 'arguments', 'contextToken', 'requestId']);
    const validate = new Ajv2020({ strict: false }).compile(schema);
    const position = { x: 0, y: 1, z: 2 };
    const valid = {
        spawn: { primitive: 'cube', position }, move: { entityId: 'cube', position },
        transform: { entityId: 'cube', rotation: position }, rename: { entityId: 'cube', name: 'New' },
        interact: { entityId: 'cube' }, remove: { entityId: 'cube' }
    };
    const check = (action, args, expected, extra = {}) => {
        const params = { action, arguments: args, requestId: 'one', contextToken: 'token', ...extra };
        assert.equal(validate(params), expected, `${action} ${JSON.stringify(args)}: ${JSON.stringify(validate.errors)}`);
        if (expected) assert.doesNotThrow(() => validateWorldAction(params));
        else assert.throws(() => validateWorldAction(params));
    };
    for (const [action, args] of Object.entries(valid)) {
        check(action, args, true);
        check(action, { ...args, extra: true }, false);
        check(action, {}, false);
        check(action, args, false, { extra: true });
        // Other actions' shapes cannot accidentally validate under this discriminator.
        for (const other of Object.values(valid)) {
            const params = { action, arguments: other, requestId: 'one', contextToken: 'token' };
            let expected = true;
            try { validateWorldAction(params); } catch { expected = false; }
            check(action, other, expected);
        }
        check(action, { ...args, ...(action === 'spawn' ? { entityId: 'cube' } : { primitive: 'cube' }) }, false);
    }
    check('move', { entityId: 'cube' }, false);
    check('rename', { entityId: 'cube' }, false);
    check('transform', { entityId: 'cube' }, false);
    for (const field of ['position', 'rotation', 'scale']) check('transform', { entityId: 'cube', [field]: { x: 1, y: 1, z: 1 } }, true);
    for (const action of ['move', 'transform', 'rename', 'interact', 'remove']) {
        for (const entityId of [' cube', 'cube ', '\u0000', 'cube\u007f', ' ']) check(action, { ...valid[action], entityId }, false);
    }
    for (const name of ['', ' ', 'bad\nname']) check('rename', { entityId: 'cube', name }, false);
    for (const primitive of ['cube', 'sphere', 'pyramid', 'cylinder', 'plane', 'capsule', 'torus']) {
        check('spawn', { primitive, position }, true);
        check('spawn', { primitive, position, torusRadius: 1, torusTube: 0.5 }, primitive === 'torus');
    }
    check('spawn', { primitive: 'cube' }, false);
    check('spawn', { primitive: 'cube', position: { ...position, extra: true } }, false);
    check('move', valid.move, false, { contextToken: 'bad token' });
});

async function waitFor(predicate) {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
        assert.ok(Date.now() < deadline, 'Timed out waiting for MCP/renderer cancellation');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

for (const mode of ['notification', 'end', 'close', 'error']) {
    for (const committed of [false, true]) {
        test(`MCP ${mode} cancels pending spawn ${committed ? 'after commit without undo' : 'during preparation without commit'}`, async t => {
            const f = await connected(t); await f.enable();
            const input = new PassThrough(), output = new PassThrough();
            const replies = [];
            output.on('data', chunk => replies.push(...chunk.toString().trim().split('\n').map(line => JSON.parse(line))));
            serveMcp(f.file, input, output);
            t.after(() => input.destroy());
            const send = message => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
            send({ id: 'init', method: 'initialize' });
            let release, guard, undos = 0;
            const gate = new Promise(resolve => { release = resolve; });
            t.after(release);
            f.ui.spawnEntityGraphFromData = async (records, label, options) => {
                guard = options;
                const entities = records.map(record => ({ id: record.data.id, data: record.data, position: record.data.position }));
                const commit = () => {
                    f.objects.push(...entities);
                    f.history.push({ label, undo() { undos++; }, redo() {} });
                };
                if (committed) commit();
                await gate; // native asynchronous preparation, or an already-committed result in transit
                if (!committed) {
                    options.signal.throwIfAborted();
                    assert.equal(options.isCurrent(), true);
                    commit();
                }
                return entities;
            };
            const contextToken = (await callGrid(f.file, 'context')).worldActionContext.contextToken;
            send({ id: 'spawn', method: 'tools/call', params: { name: 'grid_dev_world_action', arguments: {
                action: 'spawn', arguments: { primitive: 'cube', position: { x: 0, y: 1, z: 0 } }, requestId: 'spawn-once', contextToken
            } } });
            await waitFor(() => guard);
            assert.equal(f.history.mutating, true);
            assert.equal(guard.signal.aborted, false);
            if (mode === 'notification') {
                send({ method: 'notifications/cancelled', params: { requestId: 'unrelated' } });
                assert.equal(guard.signal.aborted, false);
                send({ method: 'notifications/cancelled', params: { requestId: 'spawn' } });
            } else if (mode === 'end') input.end();
            else if (mode === 'close') input.destroy();
            else input.destroy(new Error('companion input failed'));
            await waitFor(() => guard.signal.aborted);
            assert.equal(guard.isCurrent(), false);
            release();
            await waitFor(() => !f.history.mutating && !f.instance.directWorldPending && !f.instance.inspectionInFlight.size);
            assert.equal(f.objects.length, committed ? 2 : 1);
            assert.equal(f.history.undoStack.length, committed ? 1 : 0);
            assert.equal(undos, 0);
            assert.equal(f.bridge.inspections.size, 0);
            assert.equal(f.bridge.worldActionCount, 1, 'cancelled attempts still consume their grant budget');
            await waitFor(() => replies.some(reply => reply.id === 'spawn'));
            assert.equal(replies.find(reply => reply.id === 'spawn').result.isError, true);
            assert.equal((await f.ui.runWorldMutation(() => 'released')), 'released');
        });
    }
}
