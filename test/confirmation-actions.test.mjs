// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FileManager } from '../src/modules/core/files/FileManager.js';
import { ObjectTemplatePane } from '../src/modules/core/inventory/ObjectTemplatePane.js';
import { FriendsWindow } from '../src/modules/core/ui/FriendsWindow.js';
import { PartyHUD } from '../src/modules/core/ui/PartyHUD.js';
import { CyberdeckWindow } from '../src/modules/core/ui/CyberdeckWindow.js';
import { ConfirmationDialog } from '../src/modules/core/ui/ConfirmationDialog.js';
import aiDev from '../public/modules/ai-dev/index.js';
import storageModule from '../src/modules/core/storage/index.js';

function pendingConfirmation() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    const options = [];
    const grid = { modules: { get: () => ({ api: {
        confirm: (value) => { options.push(value); return promise; },
        showNotification() {}
    } }) } };
    return { grid, options, resolve };
}

test('shared dialog resolves cancellation, approval, replacement, and unload safely', async (t) => {
    const previous = globalThis.document;
    const previousWindow = globalThis.window;
    class Element extends EventTarget {
        style = {};
        children = [];
        isConnected = true;
        setAttribute() {}
        append(...children) { this.children.push(...children); }
        remove() { this.isConnected = false; }
        showModal() {}
        focus() { document.activeElement = this; }
    }
    globalThis.document = { createElement: () => new Element(), body: new Element(), activeElement: new Element() };
    globalThis.window = { innerWidth: 1000, innerHeight: 800 };
    t.after(() => { globalThis.document = previous; globalThis.window = previousWindow; });
    const windows = [];
    const manager = { create(options) {
        const el = new Element();
        el.append(options.content);
        const win = { el, options, activate() { this.activated = true; }, close() { el.remove(); options.onDispose(); } };
        windows.push(win);
        return win;
    } };
    const dialog = new ConfirmationDialog(manager);
    const cancelled = dialog.open();
    assert.equal(windows.at(-1).options.placeable, false);
    assert.equal(windows.at(-1).activated, true);
    windows.at(-1).close();
    assert.equal(await cancelled, false);
    const replaced = dialog.open();
    const accepted = dialog.open();
    assert.equal(await replaced, false);
    windows.at(-1).options.content.children.at(-1).children.at(-1).dispatchEvent(new Event('click'));
    assert.equal(await accepted, true);
    const picked = dialog.open({
        title: 'Sandbox permissions',
        choices: [
            { id: 'storage', label: 'Module storage', checked: true },
            { id: 'network', label: 'HTTPS network', checked: true }
        ],
        confirmLabel: 'Allow selected'
    });
    const content = windows.at(-1).options.content;
    const group = content.children[0].children.at(-1);
    const networkInput = group.children[2].children[0];
    networkInput.checked = false;
    content.children.at(-1).children.at(-1).dispatchEvent(new Event('click'));
    assert.deepEqual(await picked, ['storage']);
    const cancelledChoices = dialog.open({
        choices: [{ id: 'storage', label: 'Module storage', checked: true }]
    });
    windows.at(-1).close();
    assert.equal(await cancelledChoices, false);
    const countBeforeInvalid = windows.length;
    assert.equal(await dialog.open({
        choices: [
            { id: 'storage', label: 'Storage', checked: true },
            { id: 'storage', label: 'Duplicate', checked: false }
        ]
    }), false);
    assert.equal(windows.length, countBeforeInvalid);
    assert.equal(await dialog.open({ choices: new Array(1) }), false);
    assert.equal(windows.length, countBeforeInvalid);
    const either = [
        { id: 'all', label: 'All', checked: true },
        { id: 'current', label: 'Current', checked: false }
    ];
    const chosen = dialog.open({ choices: either, choicesLabel: 'Include', pickOne: true });
    const pickContent = windows.at(-1).options.content;
    const pickGroup = pickContent.children[0].children.at(-1);
    assert.equal(pickGroup.children[0].textContent, 'Include');
    const radios = pickGroup.children.slice(1).map((row) => row.children[0]);
    assert.deepEqual(radios.map(({ type, name }) => [type, name]), Array(2).fill(['radio', 'grid-confirmation-choice']));
    radios[0].checked = false;
    radios[1].checked = true;
    pickContent.children.at(-1).children.at(-1).dispatchEvent(new Event('click'));
    assert.deepEqual(await chosen, ['current']);
    const beforeAmbiguous = windows.length;
    assert.equal(await dialog.open({
        pickOne: true, choices: either.map((choice) => ({ ...choice, checked: true }))
    }), false);
    assert.equal(windows.length, beforeAmbiguous);
    const controller = new AbortController();
    const aborted = dialog.open({ signal: controller.signal });
    controller.abort();
    assert.equal(await aborted, false);
    const unloaded = dialog.open();
    dialog.destroy();
    assert.equal(await unloaded, false);
    assert.equal(windows.at(-1).el.isConnected, false);
});

test('Cyberdeck data clearing names the module and does not run before confirmation', async () => {
    const pending = pendingConfirmation();
    let cleared = null;
    pending.grid.modules.clearRelatedData = async (id) => { cleared = id; return { localDataCleared: true }; };
    const deck = Object.assign(Object.create(CyberdeckWindow.prototype), {
        grid: pending.grid, _confirmationLifetime: new AbortController(),
        _moduleOp: async (operation) => operation(), _notify() {}
    });
    const result = deck._clearModuleData({ id: 'ext.example' });
    assert.equal(cleared, null);
    assert.match(pending.options[0].message, /ext.example/);
    pending.resolve(false);
    await result;
    assert.equal(cleared, null);
});

test('storage mode switching waits for approval and cancels when settings close', async (t) => {
    const previousDocument = globalThis.document;
    const previousLocation = globalThis.location;
    class Element {
        children = [];
        append(...children) { this.children.push(...children); }
        appendChild(child) { this.children.push(child); }
        get childElementCount() { return this.children.length; }
    }
    globalThis.document = { createElement: () => new Element() };
    let navigations = 0;
    globalThis.location = { protocol: 'https:', href: 'https://grid.test/', assign: () => { navigations++; } };
    t.after(() => { globalThis.document = previousDocument; globalThis.location = previousLocation; });
    const pending = pendingConfirmation();
    const container = new Element();
    const dispose = storageModule._renderModeSettings.call({ grid: pending.grid }, container);
    const button = container.children[0].children.at(-1).children[0];
    const result = button.onclick();
    assert.equal(navigations, 0);
    assert.match(pending.options[0].message, /reloads/);
    dispose();
    pending.resolve(true);
    await result;
    assert.equal(navigations, 0);
});

test('file deletion includes every usage and cancels if usage changes during confirmation', async () => {
    const pending = pendingConfirmation();
    const usages = Array.from({ length: 20 }, (_, i) => ({ label: `World save ${i}` }));
    let impact = [{ hash: 'file', name: 'Photo', usages }];
    const manager = Object.assign(Object.create(FileManager.prototype), {
        grid: pending.grid, _confirmationLifetime: new AbortController(),
        inspectFileDeletion: async () => impact
    });
    const result = manager.confirmFileDeletion(['file']);
    await Promise.resolve();
    assert.match(pending.options[0].message, /World save 19/);
    impact = [{ ...impact[0], usages: [...usages, { label: 'New object' }] }];
    pending.resolve(true);
    assert.equal((await result).confirmed, false);
});

test('Prefab deletion waits for approval and cancels when its pane is destroyed', async () => {
    const pending = pendingConfirmation();
    const removed = [];
    const pane = new ObjectTemplatePane(pending.grid, { remove: async (id) => removed.push(id) });
    const result = pane._delete({ id: 'prefab', name: 'Chair' });
    assert.deepEqual(removed, []);
    assert.match(pending.options[0].message, /Chair/);
    pane.destroy();
    pending.resolve(true);
    await result;
    assert.deepEqual(removed, []);
});

test('friend confirmation fails closed without UI and after lifecycle cancellation', async () => {
    const pending = pendingConfirmation();
    const view = new FriendsWindow(pending.grid);
    const result = view._confirm('Block Bob?');
    view._confirmationLifetime.abort();
    pending.resolve(true);
    assert.equal(await result, false);
    view.grid = { modules: { get: () => null } };
    assert.equal(await view._confirm('Block Bob?'), false);
});

test('party confirmation cannot leave a different party or newly dissolve one', async () => {
    for (const change of ['party', 'leader']) {
        const pending = pendingConfirmation();
        let partyId = 'one';
        let isLeader = false;
        let leaves = 0;
        const party = {
            getParty: () => ({ id: partyId }),
            getCapabilities: () => ({ isLeader }),
            leaveParty: () => { leaves++; }
        };
        const get = pending.grid.modules.get;
        pending.grid.modules.get = (id) => id === 'core.spaces' ? { party } : get(id);
        const view = new PartyHUD(pending.grid);
        view._notify = () => {};
        const result = view._leaveParty({ isLeader: false });
        if (change === 'party') partyId = 'two';
        else isLeader = true;
        pending.resolve(true);
        await result;
        assert.equal(leaves, 0);
    }
});

test('AI Dev confirmation cannot survive a replaced module context', async () => {
    const pending = pendingConfirmation();
    const instance = Object.assign({}, aiDev, { grid: pending.grid, ctx: {} });
    const result = instance._confirmAction('Authorize?', 'Edit repository');
    instance.ctx = {};
    pending.resolve(true);
    assert.equal(await result, false);
});

test('AI Dev rechecks uploads after confirming workspace reset', async () => {
    const pending = pendingConfirmation();
    let uploading = false;
    const instance = Object.assign({}, aiDev, {
        grid: pending.grid, ctx: {}, _notify() {},
        _hasPendingFileTransfers: () => uploading,
        _request: () => assert.fail('Must not reset while an upload is pending')
    });
    const result = instance._resetWorkspace();
    uploading = true;
    pending.resolve(true);
    assert.equal(await result, false);
});

test('AI Dev cannot install review bytes changed during confirmation', async () => {
    const pending = pendingConfirmation();
    const review = { source: 'original', integrity: 'hash', testOk: true, moduleId: 'ext.test' };
    const instance = Object.assign({}, aiDev, {
        grid: pending.grid, ctx: {}, review, _notify() {},
        _storeReviewArtifact: () => assert.fail('Must not store unconfirmed bytes')
    });
    const result = instance._applyReview(true);
    review.source = 'replacement';
    pending.resolve(true);
    assert.equal(await result, null);
});


test('Cyberdeck saves selected sandbox scopes and rejects a stale review', async () => {
    const id = 'ext.selective';
    let grant = {
        permissions: ['storage', 'network', 'files.read'],
        grantedPermissions: ['storage', 'network'],
        networkOrigins: ['https://example.com'],
        granted: true, fingerprint: 'source-key', revision: 'revision-1',
        status: 'running', reason: null
    };
    let resolveReview;
    const reviews = [];
    const changes = [];
    const notifications = [];
    const ui = { confirm: (options) => {
        reviews.push(options);
        return new Promise(resolve => { resolveReview = resolve; });
    } };
    const modules = {
        get: () => ({ api: ui }),
        getSandboxPermissions: () => grant,
        setSandboxPermissions: (...args) => changes.push(args)
    };
    const deck = Object.assign(Object.create(CyberdeckWindow.prototype), {
        grid: { modules }, _confirmationLifetime: new AbortController(),
        _moduleOp: async operation => operation(),
        _notify: text => notifications.push(text)
    });

    const save = deck._reviewSandboxPermissions({ id });
    assert.equal(reviews[0].choices.length, 3);
    assert.deepEqual(reviews[0].choices.map(choice => choice.checked), [true, true, false]);
    assert.match(reviews[0].message, /send selected file text/);
    resolveReview(['storage']);
    await save;
    assert.deepEqual(changes, [[id, ['storage'], {
        expectedKey: 'source-key', expectedRevision: 'revision-1'
    }]]);

    const stale = deck._reviewSandboxPermissions({ id });
    grant = { ...grant, revision: 'revision-2' };
    resolveReview(['storage', 'network']);
    await stale;
    assert.equal(changes.length, 1);
    assert.match(notifications.at(-1), /changed/);
});

test('Cyberdeck full revocation stays a separate confirmed action', async () => {
    const id = 'ext.selective';
    const grant = {
        permissions: ['storage'], grantedPermissions: ['storage'],
        networkOrigins: [], granted: true, fingerprint: 'source-key',
        revision: 'revision-1', status: 'running'
    };
    let resolveReview;
    const revoked = [];
    const modules = {
        get: () => ({ api: { confirm: () => new Promise(resolve => { resolveReview = resolve; }) } }),
        getSandboxPermissions: () => grant,
        revokeSandboxPermissions: value => revoked.push(value)
    };
    const deck = Object.assign(Object.create(CyberdeckWindow.prototype), {
        grid: { modules }, _confirmationLifetime: new AbortController(),
        _moduleOp: async operation => operation(), _notify() {}
    });
    const cancel = deck._revokeSandboxPermissions({ id });
    resolveReview(false);
    await cancel;
    assert.deepEqual(revoked, []);
    const allow = deck._revokeSandboxPermissions({ id });
    resolveReview(true);
    await allow;
    assert.deepEqual(revoked, [id]);
});
