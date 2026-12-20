// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaCapability } from '../src/core/sandbox/MediaCapability.js';
import { FileEntity } from '../src/modules/core/files/entities/FileEntity.js';

function fixture() {
    const abort = new AbortController();
    let current = true;
    let profile = 'local-user';
    let layer = 2;
    let selectedIds = ['movie'];
    let confirmed = true;
    let allowed = true;
    let bytesLocal = true;
    let visible = true;
    const activeIds = new Set(['movie']);
    const hostListeners = new Map();
    const calls = [];
    const element = { currentTime: 3, duration: 90, paused: true, ended: false };
    const entity = {
        id: 'movie', type: 'core:file', data: {
            name: 'A movie', mimeType: 'video/mp4', hash: 'a'.repeat(64),
            owner: 'remote-owner', mutationAccess: { mode: 'owner' },
            referencePath: '/never/expose/this.mp4', secret: 'hidden'
        },
        _media: { el: element },
        isMediaFile: () => true,
        async togglePlayback(options) { calls.push('toggle'); calls.push(['toggleOptions', options]); element.paused = !element.paused; return true; },
        async seekToFraction(fraction, options) { calls.push(['seek', fraction]); calls.push(['seekOptions', options]); element.currentTime = fraction * element.duration; return true; }
    };
    const modules = new Map([
        ['core.users', { getCurrentUser: () => ({ publicKey: profile }) }],
        ['core.spaces', {
            getActiveLayer: () => layer,
            getContext: () => ({ type: 'personal', owner: profile, targetLayer: layer }),
            getActiveEntityIds: () => activeIds,
            getLayers: () => new Map([[layer, `space-${layer}`]])
        }],
        ['core.permissions', { can(action, options) { calls.push(['permission', action, options]); return allowed; } }],
        ['core.entities', { get: id => id === entity.id ? entity : null }],
        ['core.files', { async hasBlobFor(hash) { calls.push(['hasBlobFor', hash]); return bytesLocal; } }],
        ['core.ui', {
            getSelectedObjectIds: () => [...selectedIds],
            inspectActiveWorld({ entityId }) {
                return { entities: entityId === entity.id && activeIds.has(entityId) ? [{
                    id: entity.id, type: entity.type, name: entity.data.name, visible,
                    hash: 'must-not-escape', secret: 'also hidden'
                }] : [] };
            },
            async confirm(options) { calls.push(['confirm', options]); return await confirmed; }
        }]
    ]);
    const grid = { modules: { get: id => modules.has(id) ? { api: modules.get(id) } : null } };
    const disposers = [];
    const ctx = { signal: abort.signal, use: fn => disposers.push(fn),
        on(event, handler) { if (!hostListeners.has(event)) hostListeners.set(event, []); hostListeners.get(event).push(handler); } };
    const capability = createMediaCapability({ grid, ctx, moduleId: 'ext.media-demo', isCurrent: () => current });
    const run = (name, args = {}) => capability.operations[`media.${name}`].run(args);
    return {
        run, capability, calls, entity, element, abort, activeIds, modules, disposers,
        emitHost(event, value) { for (const handler of hostListeners.get(event) || []) handler(value); },
        setCurrent(value) { current = value; }, setProfile(value) { profile = value; },
        setLayer(value) { layer = value; }, setSelected(value) { selectedIds = value; },
        setConfirm(value) { confirmed = value; }, setAllowed(value) { allowed = value; },
        setBytesLocal(value) { bytesLocal = value; }, setVisible(value) { visible = value; }
    };
}

test('media operations require a separate playback permission and a user selection', async () => {
    const f = fixture();
    assert.deepEqual(Object.keys(f.capability.operations).sort(), ['media.seek', 'media.select', 'media.status', 'media.toggle']);
    assert.ok(Object.values(f.capability.operations).every(op => op.permission === 'media.playback'));
    f.setSelected([]);
    await assert.rejects(f.run('select'), /Select exactly one/);
    f.setSelected(['movie', 'other']);
    await assert.rejects(f.run('select'), /Select exactly one/);
    f.setSelected(['movie']);
    f.activeIds.clear();
    await assert.rejects(f.run('select'), /active world/);
    f.activeIds.add('movie');
    f.setVisible(false);
    await assert.rejects(f.run('select'), /not visible/);
    f.setVisible(true);
    f.entity.data.mimeType = 'application/pdf';
    f.entity.isMediaFile = () => false;
    await assert.rejects(f.run('select'), /not a current Grid media file/);
    assert.equal(f.calls.filter(call => call[0] === 'confirm').length, 0);
});

test('selection needs per-item confirmation and returns only bounded playback state', async () => {
    const f = fixture();
    f.setConfirm(false);
    await assert.rejects(f.run('select'), /denied/);
    f.setConfirm(true);
    f.entity.data.name = 'Sensitive\nname';
    const selected = await f.run('select');
    assert.match(selected.handle, /^[0-9a-f-]{36}$/);
    assert.deepEqual(selected, {
        handle: selected.handle, name: 'Sensitive name', kind: 'video',
        available: true, currentTime: 3, duration: 90, paused: true, ended: false
    });
    assert.deepEqual(f.run('status', { handle: selected.handle }), selected);
    const serialized = JSON.stringify(selected);
    for (const privateValue of ['/never/expose', 'a'.repeat(64), 'remote-owner', 'must-not-escape', 'secret']) {
        assert.equal(serialized.includes(privateValue), false);
    }
    const confirmation = f.calls.filter(call => call[0] === 'confirm').at(-1)[1];
    assert.match(confirmation.message, /Sensitive name/);
    assert.equal(confirmation.signal, f.abort.signal);
    assert.equal(f.calls.some(call => call[0] === 'permission' && call[1] === 'entity:view'), true);
    assert.equal(f.calls.some(call => call[0] === 'permission' && call[1] === 'entity:media-control'), true);
    assert.equal(f.calls.find(call => call[0] === 'permission' && call[1] === 'entity:media-control')[2].targetOwnerId, 'remote-owner');
});

test('selection is rechecked after an asynchronous confirmation', async () => {
    const f = fixture();
    let accept;
    f.setConfirm(new Promise(resolve => { accept = resolve; }));
    const pending = f.run('select');
    await Promise.resolve();
    f.setSelected([]);
    accept(true);
    await assert.rejects(pending, /Select exactly one|selection changed/);
    f.setSelected(['movie']);
    const next = f.run('select');
    await Promise.resolve();
    f.setCurrent(false);
    accept(true);
    await assert.rejects(next, /revoked/);
});

test('playback and seeks use Grid media transport only when bytes are already local', async () => {
    const f = fixture();
    const { handle } = await f.run('select');
    f.setBytesLocal(false);
    await assert.rejects(f.run('toggle', { handle }), /not held in Grid storage/);
    assert.equal(f.calls.includes('toggle'), false);
    f.setBytesLocal(true);
    const playing = await f.run('toggle', { handle });
    assert.equal(playing.paused, false);
    assert.equal(f.calls.includes('toggle'), true);
    const toggleOptions = f.calls.find(call => call[0] === 'toggleOptions')[1];
    assert.equal(toggleOptions.localOnly, true);
    assert.equal(typeof toggleOptions.assertAuthorized, 'function');
    assert.doesNotThrow(() => toggleOptions.assertAuthorized());
    const sought = await f.run('seek', { handle, time: 45 });
    assert.equal(sought.currentTime, 45);
    assert.deepEqual(f.calls.find(call => call[0] === 'seek'), ['seek', 0.5]);
    const seekOptions = f.calls.find(call => call[0] === 'seekOptions')[1];
    assert.equal(seekOptions.localOnly, true);
    assert.equal(typeof seekOptions.assertAuthorized, 'function');
    assert.doesNotThrow(() => seekOptions.assertAuthorized());
    for (const invalid of [-1, Infinity, NaN, 604801, '45']) {
        await assert.rejects(f.run('seek', { handle, time: invalid }), /Invalid media seek time/);
    }
    await assert.rejects(f.run('seek', { handle, time: 91 }), /out of range/);
    assert.throws(() => f.run('status', { handle, fileId: 'other' }), /arguments/);
    await assert.rejects(f.run('toggle', { handle: 'guess' }), /stale media handle/);
});

test('selected handles expire on world, media identity, permission, profile and lifecycle changes', async () => {
    for (const mutate of [
        f => f.setLayer(3),
        f => f.activeIds.clear(),
        f => f.setVisible(false),
        f => { f.entity.data.hash = 'replacement'; },
        f => { f.entity.data.owner = 'new-owner'; },
        f => f.setAllowed(false),
        f => f.setProfile('other-user'),
        f => f.abort.abort()
    ]) {
        const f = fixture();
        const { handle } = await f.run('select');
        mutate(f);
        assert.throws(() => f.run('status', { handle }));
        await assert.rejects(f.run('toggle', { handle }));
        assert.equal(f.calls.includes('toggle'), false);
    }
});

test('media selection and actions are bounded and disposed with the generation', async () => {
    const f = fixture();
    const first = await f.run('select');
    const second = await f.run('select');
    await assert.rejects(f.run('select'), /quota/);
    let finish;
    f.entity.togglePlayback = async () => await new Promise(resolve => { finish = resolve; });
    const pending = f.run('toggle', { handle: first.handle });
    await Promise.resolve();
    await Promise.resolve();
    await assert.rejects(f.run('toggle', { handle: first.handle }), /already pending/);
    finish(true);
    await pending;
    f.disposers.forEach(fn => fn());
    assert.throws(() => f.run('status', { handle: second.handle }), /stale|revoked/);
});

test('changed ownership during item confirmation invalidates that consent', async () => {
    const f = fixture();
    let accept;
    f.setConfirm(new Promise(resolve => { accept = resolve; }));
    const pending = f.run('select');
    await Promise.resolve();
    f.entity.data.owner = 'new-owner';
    accept(true);
    await assert.rejects(pending, /selection changed/);
});

test('revocation during media preparation cannot initiate a pending play action', async () => {
    const f = fixture();
    const { handle } = await f.run('select');
    let prepared;
    f.entity._media = null;
    f.entity._ensureMedia = () => new Promise(resolve => { prepared = resolve; });
    const pending = f.run('toggle', { handle });
    await Promise.resolve();
    await Promise.resolve();
    f.setCurrent(false);
    prepared(true);
    await assert.rejects(pending, /revoked/);
    assert.equal(f.calls.includes('toggle'), false);
});

test('revocation while FileEntity awaits local setup cannot start playback', async () => {
    const f = fixture();
    const { handle } = await f.run('select');
    let beginSetup;
    let completeSetup;
    const setupStarted = new Promise(resolve => { beginSetup = resolve; });
    let playbackActions = 0;
    f.entity._ensureMedia = () => {
        beginSetup();
        return new Promise(resolve => { completeSetup = resolve; });
    };
    f.entity._cancelAutoplayAttempt = () => { playbackActions++; };
    f.entity.registerMediaPlaybackReplication = () => { playbackActions++; };
    f.entity.mediaPlaybackRuntime = () => null;
    f.entity.isMediaPlaying = () => false;
    f.element.play = async () => { playbackActions++; };
    f.entity.togglePlayback = FileEntity.prototype.togglePlayback;

    const pending = f.run('toggle', { handle });
    await setupStarted;
    f.setCurrent(false);
    completeSetup(true);
    await assert.rejects(pending, /revoked/);
    assert.equal(playbackActions, 0);
});

test('revocation during media metadata wait cannot apply a seek', async () => {
    const f = fixture();
    const { handle } = await f.run('select');
    let beginMetadataWait;
    let loadedMetadata;
    const metadataWait = new Promise(resolve => { beginMetadataWait = resolve; });
    let replicationActions = 0;
    f.entity._ensureMedia = async () => true;
    f.entity.registerMediaPlaybackReplication = () => { replicationActions++; };
    f.entity.mediaPlaybackRuntime = () => null;
    f.element.addEventListener = (name, callback) => {
        assert.equal(name, 'loadedmetadata');
        loadedMetadata = callback;
        beginMetadataWait();
    };
    f.element.removeEventListener = () => {};
    f.entity.seekToFraction = (fraction, options) => {
        f.element.duration = Number.NaN;
        return FileEntity.prototype.seekToFraction.call(f.entity, fraction, options);
    };

    const pending = f.run('seek', { handle, time: 30 });
    await metadataWait;
    f.setCurrent(false);
    f.element.duration = 90;
    loadedMetadata();
    await assert.rejects(pending, /revoked/);
    assert.equal(f.element.currentTime, 3);
    assert.equal(replicationActions, 0);
});

test('a world switch invalidates consent even if the user returns to the same media', async () => {
    for (const event of ['space:loaded', 'layer:runtime-loaded', 'layer:runtime-released', 'layer:deleted']) {
        const runtime = fixture();
        const selected = await runtime.run('select');
        runtime.emitHost(event);
        assert.throws(() => runtime.run('status', { handle: selected.handle }), /stale media handle/);
    }
    const f = fixture();
    const { handle } = await f.run('select');
    f.emitHost('layer:changed', { from: 2, to: 3 });
    assert.throws(() => f.run('status', { handle }), /stale media handle/);
    let accept;
    f.setConfirm(new Promise(resolve => { accept = resolve; }));
    const pending = f.run('select');
    await Promise.resolve();
    f.emitHost('context:changed', { type: 'personal' });
    accept(true);
    await assert.rejects(pending, /selection changed/);
});

test('media selection rejects malformed or incomplete content hashes before showing consent', async () => {
    for (const hash of ['a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), 'file:///tmp/movie.mp4', '']) {
        const f = fixture();
        f.entity.data.hash = hash;
        await assert.rejects(f.run('select'), /ready Grid-managed/);
        assert.equal(f.calls.some(call => call[0] === 'confirm'), false);
    }
});

test('denied and cancelled media selection dialogs consume a per-generation prompt quota', async () => {
    const f = fixture();
    f.setConfirm(false);
    for (let index = 0; index < 8; index++) await assert.rejects(f.run('select'), /denied/);
    await assert.rejects(f.run('select'), /dialog quota/);
    assert.equal(f.calls.filter(call => call[0] === 'confirm').length, 8);
});

test('a real FileEntity local-only media race never starts a peer transfer', async () => {
    const f = fixture();
    const entity = f.entity;
    delete entity.isMediaFile;
    delete entity.togglePlayback;
    delete entity.seekToFraction;
    Object.setPrototypeOf(entity, FileEntity.prototype);
    entity.mediaKind = 'video';
    entity._media = null;
    entity.mesh = {};
    entity.grid = { modules: { get: id => f.modules.has(id) ? { api: f.modules.get(id) } : null } };
    let transferCalls = 0;
    let localChecks = 0;
    entity.requestTransfer = async () => { transferCalls++; return true; };
    const files = f.modules.get('core.files');
    files.hasBlobFor = async () => ++localChecks === 1;
    files.ensureBlob = async () => null;
    const { handle } = await f.run('select');
    await assert.rejects(f.run('toggle', { handle }), /could not be prepared/);
    assert.equal(transferCalls, 0, 'lost local bytes must not invoke FileEntity.requestTransfer');
    assert.equal(localChecks, 2, 'adapter preflight passed before FileEntity observed the missing blob');

    assert.equal(await entity.togglePlayback({ localOnly: true }), false);
    assert.equal(await entity.seekToFraction(0.5, { localOnly: true }), false);
    assert.equal(transferCalls, 0, 'both local-only transport paths remain transfer-free');

    assert.equal(await entity._ensureMedia(), false);
    assert.equal(transferCalls, 1, 'ordinary Grid playback keeps its existing deliberate transfer behavior');
});
