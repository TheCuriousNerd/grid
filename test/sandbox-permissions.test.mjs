// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    authorizeSandbox, readSandboxGrant, revokeSandboxGrant,
    setSandboxPermission, setSandboxPermissions
} from '../src/core/sandbox/Permissions.js';

function host() {
    const store = new Map();
    let alive = true;
    let stopped = 0;
    let confirmations = 0;
    let selection = ({ choices }) => choices.map(choice => choice.id);
    let persist = true;
    let lastReview = null;
    const storage = { api: {
        get: (key, fallback) => store.get(key) ?? fallback,
        set: (key, value) => {
            if (!persist) return false;
            store.set(key, value);
        }
    } };
    const ui = { confirm: async (options) => {
        confirmations++;
        lastReview = options;
        return selection(options);
    } };
    const module = { stop: () => { stopped++; } };
    const events = [];
    const manager = {
        get: id => id === 'core.storage' ? storage : id === 'core.ui' ? { api: ui } : module,
        emit: (name, value) => events.push({ name, value })
    };
    // The real ModuleManager returns the same core.ui module/API every time.
    const uiModule = { api: ui };
    manager.get = id => id === 'core.storage' ? storage : id === 'core.ui' ? uiModule : module;
    const ctx = { signal: new AbortController().signal };
    return {
        manager, ctx, isCurrent: () => alive, store, events, ui,
        get confirmations() { return confirmations; },
        get stopped() { return stopped; },
        get lastReview() { return lastReview; },
        deny: () => { selection = () => false; },
        select: fn => { selection = fn; },
        expire: () => { alive = false; },
        failSave: () => { persist = false; }
    };
}
const manifest = { id: 'ext.permissions', permissions: ['storage', 'ui.controls'], networkOrigins: [] };
const request = (h, code = 'one', m = manifest) =>
    authorizeSandbox({ manager: h.manager, ctx: h.ctx, isCurrent: h.isCurrent, code, manifest: m });

test('exact-source grants return only selected permissions and reuse the saved choice', async () => {
    const h = host();
    h.select(({ choices }) => choices.filter(choice => choice.id === 'storage').map(choice => choice.id));
    const grant = await request(h);
    assert.deepEqual(grant.permissions, ['storage']);
    assert.equal(h.confirmations, 1);
    assert.deepEqual((await request(h)).permissions, ['storage']);
    assert.equal(h.confirmations, 1);
    assert.deepEqual(readSandboxGrant(h.manager, manifest.id).grantedPermissions, ['storage']);
    assert.deepEqual(h.lastReview.choices.map(choice => choice.id), manifest.permissions);
});

test('source or requested scope change requires one fresh review and keeps denied scopes unchecked', async () => {
    const h = host();
    h.select(({ choices }) => choices.filter(choice => choice.id === 'storage').map(choice => choice.id));
    await request(h);
    h.select(({ choices }) => {
        assert.deepEqual(choices.map(choice => choice.checked), [true, false]);
        return choices.filter(choice => choice.checked).map(choice => choice.id);
    });
    await request(h, 'two');
    assert.equal(h.confirmations, 2);
    const expanded = { ...manifest, permissions: ['storage', 'ui.controls', 'files.read'] };
    h.select(({ choices }) => {
        assert.deepEqual(choices.map(choice => choice.checked), [true, false, false]);
        return ['storage'];
    });
    await request(h, 'two', expanded);
    assert.equal(h.confirmations, 3);
    assert.deepEqual(readSandboxGrant(h.manager, manifest.id).grantedPermissions, ['storage']);
});

test('denial, lost generation, failed save and an unusable host choice result fail closed', async () => {
    const denied = host();
    denied.deny();
    await assert.rejects(request(denied), /denied/);
    assert.equal(readSandboxGrant(denied.manager, manifest.id), null);

    const stale = host();
    stale.ui.confirm = async () => { stale.expire(); return ['storage']; };
    await assert.rejects(request(stale), /changed/);
    assert.equal(readSandboxGrant(stale.manager, manifest.id), null);

    const failed = host();
    failed.failSave();
    await assert.rejects(request(failed), /persist/);
    assert.equal(readSandboxGrant(failed.manager, manifest.id), null);

    const legacyUI = host();
    legacyUI.select(() => true);
    await assert.rejects(request(legacyUI), /denied/);
    assert.equal(readSandboxGrant(legacyUI.manager, manifest.id), null);

    const forged = host();
    forged.select(() => ['world.edit']);
    await assert.rejects(request(forged), /Invalid sandbox permission/);
    assert.equal(readSandboxGrant(forged.manager, manifest.id), null);
});

test('concurrent grant changes during review cannot overwrite another decision', async () => {
    const h = host();
    await request(h, 'old');
    h.select(() => {
        revokeSandboxGrant(h.manager, manifest.id);
        return ['storage'];
    });
    await assert.rejects(request(h, 'new'), /changed during review/);
    assert.equal(readSandboxGrant(h.manager, manifest.id), null);
});

test('selective update stops the runtime, rejects stale edits, and persists no wider than requested', async () => {
    const h = host();
    const first = await request(h);
    const changed = setSandboxPermissions(h.manager, manifest.id, ['storage'], {
        expectedKey: first.key, expectedRevision: first.revision
    });
    assert.deepEqual(changed.grantedPermissions, ['storage']);
    assert.equal(h.stopped, 1);
    assert.notEqual(changed.revision, first.revision);
    assert.deepEqual((await request(h)).permissions, ['storage']);
    assert.equal(h.confirmations, 1);
    assert.throws(() => setSandboxPermissions(h.manager, manifest.id, ['ui.controls'], {
        expectedKey: first.key, expectedRevision: first.revision
    }), /changed/);
    assert.throws(() => setSandboxPermissions(h.manager, manifest.id, ['world.edit']), /Invalid/);
    assert.throws(() => setSandboxPermissions(h.manager, manifest.id, ['storage', 'storage']), /Invalid/);
    assert.equal(h.stopped, 1);
    const restored = setSandboxPermission(h.manager, manifest.id, 'ui.controls', true, {
        expectedKey: changed.key, expectedRevision: changed.revision
    });
    assert.deepEqual(restored.grantedPermissions, ['storage', 'ui.controls']);
    assert.equal(h.stopped, 2);
});

test('failed selective save retains the live runtime and previous grant', async () => {
    const h = host();
    await request(h);
    h.failSave();
    assert.throws(() => setSandboxPermissions(h.manager, manifest.id, ['storage']), /persist/);
    assert.equal(h.stopped, 0);
    assert.deepEqual(readSandboxGrant(h.manager, manifest.id).grantedPermissions, manifest.permissions);
});

test('revocation deletes only the selected grant and stops its runtime', async () => {
    const h = host();
    await request(h);
    await request(h, 'peer', { ...manifest, id: 'ext.peer' });
    revokeSandboxGrant(h.manager, manifest.id);
    assert.equal(h.stopped, 1);
    assert.equal(readSandboxGrant(h.manager, manifest.id), null);
    assert.ok(readSandboxGrant(h.manager, 'ext.peer'));
});

test('legacy all-scope record remains valid until a selective edit', async () => {
    const h = host();
    const grant = await request(h);
    const all = h.store.get('moduleSandboxGrants:v1');
    delete all[manifest.id].grantedPermissions;
    delete all[manifest.id].revision;
    h.store.set('moduleSandboxGrants:v1', all);
    const legacy = readSandboxGrant(h.manager, manifest.id);
    assert.deepEqual(legacy.grantedPermissions, manifest.permissions);
    assert.match(legacy.revision, /^legacy:/);
    const changed = setSandboxPermissions(h.manager, manifest.id, ['storage'], {
        expectedKey: grant.key, expectedRevision: legacy.revision
    });
    assert.deepEqual(changed.grantedPermissions, ['storage']);
});

test('the original text-only capability remains opt-in without a grant record', async () => {
    const h = host();
    assert.deepEqual(await request(h, 'text', { ...manifest, permissions: ['ui.text'] }),
        { key: null, permissions: ['ui.text'] });
    assert.equal(h.confirmations, 0);
});
