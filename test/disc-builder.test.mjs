// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    isComposedAvatarDisc,
    normalizeAvatarDisc,
    toClassicAvatarDisc
} from '../src/core/avatarDisc.js';
import {
    MAX_DISC_DESIGN_EFFECTS,
    MAX_DISC_DESIGN_LAYERS,
    lowerAvatarDiscDesign,
    resolveDiscLayer
} from '../src/core/avatarDiscDesign.js';
import {
    DISC_DESIGN_TEMPLATES,
    discDesignFromClassic
} from '../src/core/avatarDiscTemplates.js';
import {
    DISC_SHARE_FORMAT,
    DiscBuilderModel
} from '../src/modules/core/ui/DiscBuilderModel.js';
import { DiscBuilderWindow, layerDropIndex } from '../src/modules/core/ui/DiscBuilderWindow.js';
import { WindowManager } from '../src/modules/core/ui/WindowManager.js';
import {
    MAX_DISC_PRESETS,
    deleteDiscPreset,
    readDiscPresets,
    saveDiscPreset
} from '../src/modules/core/ui/DiscPresets.js';

const KEY = '04' + 'abcd0123'.repeat(16);
const COLOR = '#336699';

function classicModel(disc = { style: 'relay' }) {
    return new DiscBuilderModel({ disc, color: COLOR, seed: KEY });
}

function composedModel() {
    return new DiscBuilderModel({
        disc: { design: DISC_DESIGN_TEMPLATES[0].design }, color: COLOR, seed: KEY
    });
}

function memoryStorage(initial = {}) {
    const store = new Map(Object.entries(initial));
    return {
        store,
        get: (key, fallback) => store.has(key) ? structuredClone(store.get(key)) : fallback,
        set: (key, value) => store.set(key, structuredClone(value)),
        remove: (key) => store.delete(key)
    };
}

test('the builder edits a draft; nothing is published until it is applied', () => {
    const model = classicModel();
    const applied = model.disc;
    assert.equal(model.dirty, false);
    assert.equal(model.canUndo, false);

    model.updateClassic({ body: '#112233' });
    assert.equal(model.dirty, true);
    assert.equal(model.disc.body, '#112233');
    assert.equal(model.applied.disc, applied, 'what the profile holds has not moved');

    model.revert();
    assert.equal(model.dirty, false);
    assert.deepEqual(model.disc, applied);
    assert.equal(model.canUndo, true, 'a revert is itself undoable');
    model.undo();
    assert.equal(model.disc.body, '#112233');

    model.markApplied();
    assert.equal(model.dirty, false);
});

test('a control dragged through many values is one step of history', () => {
    const model = composedModel();
    const events = [];
    model.on((reason) => events.push(reason));
    const before = model.layers[0].inner;

    for (const inner of [0.9, 0.85, 0.8, 0.75]) {
        model.updateLayer(0, { inner }, { preview: true });
    }
    assert.equal(model.canUndo, false, 'previews record nothing');
    assert.equal(model.layers[0].inner, 0.75, 'but the draft follows the drag');
    model.updateLayer(0, { inner: 0.75 });
    assert.deepEqual(events, ['preview', 'preview', 'preview', 'preview', 'change']);

    assert.equal(model._undo.length, 1);
    model.undo();
    assert.equal(model.layers[0].inner, before, 'undo returns to where the drag began');
    model.redo();
    assert.equal(model.layers[0].inner, 0.75);

    // A drag that ends where it started leaves no entry behind.
    const depth = model._undo.length;
    model.updateLayer(0, { inner: 0.5 }, { preview: true });
    model.updateLayer(0, { inner: 0.75 });
    assert.equal(model._undo.length, depth);

    // A new edit after an undo drops the redo branch.
    model.undo();
    model.updateLayer(0, { inner: 0.6 });
    assert.equal(model.canRedo, false);

    // A value the format clamps is read back clamped, so the control shows
    // what was kept: a band cannot be turned inside out.
    model.updateLayer(0, { outer: 0.1 });
    assert.ok(model.layers[0].outer > model.layers[0].inner);
});

test('layers can be added, reordered, hidden, duplicated, and removed', () => {
    const model = composedModel();
    const count = model.layers.length;
    const kinds = () => model.layers.map((layer) => layer.kind);

    assert.equal(model.addLayer('star', { points: 7 }), true);
    assert.equal(model.layers.length, count + 1);
    assert.equal(model.selected, count, 'a new layer is on top and selected');
    assert.equal(model.selectedLayer.points, 7);
    assert.equal(model.addLayer('not-a-kind'), false);

    model.moveLayer(count, 0);
    assert.equal(kinds()[0], 'star');
    assert.equal(model.selected, 0, 'the selection follows the layer it was on');
    assert.equal(model.moveLayer(0, -5), false, 'already at the bottom');
    model.moveLayer(0, 999);
    assert.equal(kinds().at(-1), 'star');

    model.toggleLayer(model.selected);
    assert.equal(model.selectedLayer.hidden, true);
    assert.equal(lowerAvatarDiscDesign(model.design).some((layer) => layer.kind === 'star'), false);
    model.toggleLayer(model.selected);
    assert.equal('hidden' in model.selectedLayer, false, 'a shown layer carries no flag');

    model.duplicateLayer(model.selected);
    assert.deepEqual(model.layers.at(-1), model.layers.at(-2));
    model.removeLayer(model.selected);
    model.removeLayer(model.selected);
    assert.deepEqual(kinds(), DISC_DESIGN_TEMPLATES[0].design.layers.map((layer) => layer.kind));

    // The layer cap holds, and says so rather than silently dropping one.
    while (model.canAddLayer) model.addLayer('ring');
    assert.equal(model.layers.length, MAX_DISC_DESIGN_LAYERS);
    const depth = model._undo.length;
    assert.equal(model.addLayer('ring'), false);
    assert.equal(model.duplicateLayer(0), false);
    assert.equal(model._undo.length, depth, 'a refused edit leaves no history');

    // Removing everything leaves an empty, still-composed design.
    while (model.layers.length) model.removeLayer(0);
    assert.equal(model.selected, -1);
    assert.equal(model.isComposed, true);
});

test('a dragged layer lands immediately above or below the row it was dropped on', () => {
    // Five layers told apart by radius. The list shows the top of the stack
    // first, so "above" a row means one step later in the design.
    const radii = [0.1, 0.2, 0.3, 0.4, 0.5];
    for (let from = 0; from < radii.length; from++) {
        for (let over = 0; over < radii.length; over++) {
            if (over === from) continue;
            for (const above of [true, false]) {
                const model = new DiscBuilderModel({
                    disc: { design: { layers: radii.map((outer) => ({ kind: 'core', outer })) } },
                    color: COLOR, seed: KEY
                });
                model.moveLayer(from, layerDropIndex(from, over, above));
                const order = model.layers.map((layer) => layer.outer);
                const moved = order.indexOf(radii[from]);
                const target = order.indexOf(radii[over]);
                assert.equal(moved - target, above ? 1 : -1,
                    `layer ${from} dropped ${above ? 'above' : 'below'} ${over}: ${order}`);
                // Nothing else changed places relative to anything else.
                assert.deepEqual(order.filter((value) => value !== radii[from]),
                    radii.filter((value) => value !== radii[from]));
            }
        }
    }
});

test('patching a layer keeps fields its stored form had omitted', () => {
    const model = composedModel();
    model.addLayer('segments', { alt: 3, altRole: 'c2', altOpacity: 0.4 });
    const index = model.selected;
    // Turning alternation off stops writing the fields that depend on it...
    model.updateLayer(index, { alt: 0 });
    assert.equal('altRole' in model.layers[index], false);
    // ...and a field patched on its own does not disturb its neighbours.
    model.updateLayer(index, { count: 20 });
    const resolved = resolveDiscLayer(model.layers[index]);
    assert.equal(resolved.count, 20);
    assert.equal(resolved.inner, 0.7);
    assert.equal(model.layers[index].kind, 'segments');
    // A patch cannot change what kind of layer this is.
    model.updateLayer(index, { kind: 'core', outer: 0.9 });
    assert.equal(model.layers[index].kind, 'segments');
});

test('the first edit that needs a design opens a classic disc as layers, in one step', () => {
    for (const edit of [
        (model) => model.updateShell({ sides: 6 }),
        (model) => model.updateMarker({ shape: 'arrow' }),
        (model) => model.setPalette(1, '#ff0000'),
        (model) => model.addEffect('motes'),
        (model) => model.addLayer('star')
    ]) {
        const model = classicModel({ style: 'orbit', effect: 'scan', glow: 44 });
        const classic = model.disc;
        assert.equal(edit(model), true);
        assert.equal(model.isComposed, true);
        // The pattern it was is still there underneath the edit.
        const converted = discDesignFromClassic(classic, { seed: KEY });
        assert.deepEqual(model.layers.slice(0, converted.layers.length), converted.layers);
        assert.ok(model.effects.some((entry) => entry.id === 'scan'),
            'its classic effect came with it');
        assert.equal(model._undo.length, 1, 'opening and editing are one undo step');
        model.undo();
        assert.deepEqual(model.disc, classic);
        assert.equal(model.isComposed, false);
    }

    // Colours and motion are shared fields: editing them converts nothing.
    const model = classicModel();
    model.updateClassic({ motion: 80, accent: '#00ff00' });
    assert.equal(model.isComposed, false);
    assert.equal(Object.keys(model.disc).length, 13);
});

test('choosing a classic pattern leaves a classic disc, not a design with a new fallback', () => {
    const model = composedModel();
    model.updateClassic({ body: '#112233', motion: 71 });
    model.setClassic({ style: 'halo', detail: 24 });
    assert.equal(model.isComposed, false);
    assert.deepEqual(Object.keys(model.disc).sort(),
        Object.keys(normalizeAvatarDisc(null, COLOR)).sort());
    assert.equal(model.disc.style, 'halo');
    assert.equal(model.disc.body, '#112233', 'colours carry across formats');
    assert.equal(model.disc.motion, 71);
    assert.equal(model.selected, -1);

    assert.equal(model.convertToLayers(), true);
    assert.equal(model.isComposed, true);
    assert.equal(model.convertToLayers(), false, 'there is nothing left to open');
});

test('effects stack up to the limit and an Auto colour is the absence of one', () => {
    const model = composedModel();
    while (model.effects.length) model.removeEffect(0);
    assert.equal(model.addEffect('bloom'), true);
    assert.equal(model.addEffect('bloom'), false, 'the same effect is not stacked twice');
    assert.equal(model.addEffect('nope'), false);
    model.addEffect('motes');
    model.addEffect('crown');
    assert.equal(model.effects.length, MAX_DISC_DESIGN_EFFECTS);
    assert.equal(model.canAddEffect, false);
    assert.equal(model.addEffect('scan'), false);

    model.updateEffect(1, { role: 'c3', glow: 80 });
    assert.deepEqual(model.effects[1], { id: 'motes', glow: 80, role: 'c3' });
    model.updateEffect(1, { role: null });
    assert.deepEqual(model.effects[1], { id: 'motes', glow: 80 });

    // The classic fallback follows the first effect an older build knows.
    assert.equal(model.publishable.effect, 'bloom');
    model.removeEffect(0);
    assert.equal(model.publishable.effect, 'none', 'motes and crown mean nothing to it');
    model.addEffect('scan');
    assert.equal(model.disc.effect, 'none', 'the draft does not chase its own fallback');
    const depth = model._undo.length;
    assert.equal(model.settleForPublish().effect, 'scan');
    assert.equal(model.disc.effect, 'scan', 'until it is settled for publishing');
    assert.equal(model._undo.length, depth, 'which is not something to undo');
});

test('a palette slot is authored or derived, and clearing it derives it again', () => {
    const model = composedModel();
    model.setPalette(2, '#ABCDEF');
    assert.deepEqual(model.design.palette, [null, null, '#abcdef']);
    model.setPalette(0, '#111111');
    assert.deepEqual(model.design.palette, ['#111111', null, '#abcdef']);
    model.setPalette(2, null);
    assert.deepEqual(model.design.palette, ['#111111'], 'trailing unset slots are not written');
    model.setPalette(0, null);
    assert.equal(model.design.palette, undefined);
    assert.equal(model.setPalette(9, '#ffffff'), false);
});

test('a shared disc code round-trips, and anything else is refused with a reason', () => {
    const author = composedModel();
    author.updateClassic({ body: '#102030', motion: 66 });
    author.addEffect('motes');
    const code = author.exportText();
    const parsed = JSON.parse(code);
    assert.equal(parsed.format, DISC_SHARE_FORMAT);
    assert.equal(parsed.color, undefined, 'a shared disc is worn in the wearer\'s own colour');

    const wearer = new DiscBuilderModel({ disc: null, color: '#aa2244', seed: '04other' });
    assert.equal(wearer.importText(code), null);
    assert.deepEqual(wearer.design, author.design);
    assert.equal(wearer.disc.body, '#102030');
    assert.equal(wearer.color, '#aa2244');
    assert.equal(wearer.dirty, true, 'loading a code changes the draft, not the profile');

    // A bare disc works too — that is what a saved-disc export looks like.
    assert.equal(wearer.importText(JSON.stringify({ style: 'halo', detail: 30 })), null);
    assert.equal(wearer.disc.style, 'halo');
    assert.equal(wearer.isComposed, false);

    const depth = wearer._undo.length;
    for (const [text, reason] of [
        ['', /Paste/],
        ['   ', /Paste/],
        ['not json', /not a disc code/],
        ['[1,2,3]', /not a disc code/],
        ['"relay"', /not a disc code/],
        ['{}', /not a disc code/],
        ['{"hello":"world"}', /not a disc code/],
        [JSON.stringify({ format: DISC_SHARE_FORMAT, version: 99, disc: { style: 'data' } }), /newer version/],
        [JSON.stringify({ format: DISC_SHARE_FORMAT, version: 1, disc: null }), /not a disc code/],
        ['{"style":"relay","pad":"' + 'x'.repeat(70000) + '"}', /too large/]
    ]) {
        assert.match(wearer.importText(text), reason, `refuses ${text.slice(0, 30)}`);
    }
    assert.equal(wearer.importText(null), 'Paste a disc code first.');
    assert.equal(wearer._undo.length, depth, 'a refused code leaves the draft alone');

    // Whatever a code claims, what lands in the draft has been normalized.
    wearer.importText(JSON.stringify({
        style: 'relay', design: { layers: Array.from({ length: 80 }, () => ({ kind: 'ring', outer: 99 })) }
    }));
    assert.equal(wearer.layers.length, MAX_DISC_DESIGN_LAYERS);
    assert.ok(wearer.layers.every((layer) => layer.outer <= 1.6));
});

test('a profile change made elsewhere moves a clean draft and spares a dirty one', () => {
    const elsewhere = normalizeAvatarDisc({ style: 'halo' }, '#aa2244');

    const clean = classicModel();
    assert.equal(clean.syncProfile(elsewhere, '#aa2244'), true);
    assert.deepEqual(clean.disc, elsewhere);
    assert.equal(clean.color, '#aa2244');
    assert.equal(clean.dirty, false);

    const dirty = classicModel();
    dirty.updateClassic({ body: '#112233' });
    assert.equal(dirty.syncProfile(elsewhere, '#aa2244'), false);
    assert.equal(dirty.disc.body, '#112233', 'unapplied work is the user\'s until they revert it');
    assert.equal(dirty.dirty, true);
    dirty.revert();
    assert.deepEqual(dirty.disc, elsewhere, 'and revert now returns to what the profile holds');
});

// --- The controller ----------------------------------------------------------------

function makeController({ profile, storage = memoryStorage() } = {}) {
    const updates = [];
    const listeners = new Map();
    const current = {
        name: 'Tester', publicKey: KEY, color: COLOR,
        avatarDisc: normalizeAvatarDisc({ style: 'relay' }, COLOR), ...profile
    };
    const users = {
        api: {
            getCurrentUser: () => current,
            on: (event, handler) => listeners.set(event, handler),
            off: (event) => listeners.delete(event),
            updateProfile(fields) {
                updates.push(structuredClone(fields));
                Object.assign(current, fields);
                listeners.get('profile-updated')?.(current);
                return current;
            },
            async updateProfilePersisted(fields) {
                return this.updateProfile(fields);
            }
        }
    };
    const grid = {
        storage,
        modules: { get: (id) => id === 'core.users' ? users : null, on() {} }
    };
    const controller = new DiscBuilderWindow(grid, null);
    controller._bindUsers();
    controller._profileHandler = (value) => controller._onProfileUpdated(value);
    users.api.on('profile-updated', controller._profileHandler);
    return { controller, updates, storage, current, users };
}

test('applying publishes the draft once, with its classic fallback up to date', async () => {
    const { controller, updates, storage } = makeController();
    const model = controller._ensureModel();
    assert.equal(controller._ensureModel(), model, 'every builder window shares one draft');
    assert.equal(model.dirty, false);

    model.setDesign(DISC_DESIGN_TEMPLATES[1].design, { motion: 48 });
    assert.equal(updates.length, 0, 'editing publishes nothing');
    controller._flushDraft();
    assert.ok(storage.store.has('discBuilderDraft'), 'the draft is kept in case the window goes away');

    assert.equal(await controller.apply(), true);
    assert.equal(updates.length, 1);
    const [published] = updates;
    assert.equal(isComposedAvatarDisc(published.avatarDisc), true);
    assert.equal(published.avatarDisc.effect, 'column',
        'older builds get the effect they can draw');
    assert.equal(published.color, undefined, 'an unchanged identity colour is not rewritten');
    assert.deepEqual(published.avatarDisc, normalizeAvatarDisc(published.avatarDisc, COLOR),
        'what is published is already normalized');
    assert.equal(model.dirty, false);
    assert.equal(storage.store.has('discBuilderDraft'), false, 'an applied draft is not kept');

    model.setColor('#aa2244cc');
    await controller.apply();
    assert.equal(updates[1].color, '#aa2244cc', 'a changed identity colour is published with it');
    assert.equal(model.dirty, false);
});

test('apply keeps the draft until persistence succeeds and retains edits made during the save', async () => {
    const { controller, users, storage } = makeController();
    const model = controller._ensureModel();
    model.updateClassic({ body: '#112233' });
    let finish;
    let writes = 0;
    users.api.updateProfilePersisted = () => {
        writes++;
        return new Promise(resolve => { finish = resolve; });
    };
    const applying = controller.apply();
    assert.equal(controller.applying, true);
    assert.equal(model.dirty, true);
    assert.equal(storage.get('discBuilderDraft').disc.body, '#112233');
    assert.equal(await controller.apply(), false, 'duplicate applies are refused while saving');
    assert.equal(writes, 1);
    model.updateClassic({ body: '#445566' });
    finish({ avatarDisc: model.publishable });
    assert.equal(await applying, true);
    assert.equal(controller.applying, false);
    assert.equal(model.applied.disc.body, '#112233');
    assert.equal(model.dirty, true, 'the later edit has not been saved');
    assert.equal(storage.get('discBuilderDraft').disc.body, '#445566');
});

test('failed or unavailable profile persistence reports failure and keeps a recoverable draft', async () => {
    for (const persist of [
        async () => { throw new Error('disk full'); },
        async () => null,
        undefined
    ]) {
        const { controller, users, storage } = makeController();
        const model = controller._ensureModel();
        model.updateClassic({ body: '#112233' });
        controller._flushDraft();
        users.api.updateProfilePersisted = persist;
        assert.equal(await controller.apply(), false);
        assert.match(controller.applyError, /draft is still here/);
        assert.equal(model.dirty, true);
        assert.equal(model.applied.disc.body, '#252936');
        const reopened = makeController({ storage }).controller._ensureModel();
        assert.equal(reopened.disc.body, '#112233');
        assert.equal(reopened.dirty, true);
    }
});

test('a builder destroyed during an apply leaves its draft for the next controller', async (t) => {
    const previous = globalThis.document;
    globalThis.document = { getElementById: () => null };
    t.after(() => { globalThis.document = previous; });
    const { controller, users, storage } = makeController();
    controller._ensureModel().updateClassic({ body: '#112233' });
    let finish;
    users.api.updateProfilePersisted = () => new Promise(resolve => { finish = resolve; });
    const applying = controller.apply();
    controller.destroy();
    finish({});
    assert.equal(await applying, false);
    assert.equal(storage.get('discBuilderDraft').disc.body, '#112233');
});

test('builder teardown unregisters its kind, closes desktops, and detaches placed views', (t) => {
    const previous = globalThis.document;
    globalThis.document = { getElementById: () => null };
    t.after(() => { globalThis.document = previous; });
    const grid = { modules: { get: () => null, on() {} } };
    const manager = new WindowManager(grid);
    const discarded = [], detached = [];
    manager._discard = win => { discarded.push(win); manager.windows.delete(win); };
    manager._detach = win => { detached.push(win); manager.windows.delete(win); };
    const first = new DiscBuilderWindow(grid, manager);
    first._injectStyles = () => {};
    first.init();
    const desktop = { kind: 'disc-builder' };
    const placed = { kind: 'disc-builder', entityId: 'placed-disc-builder' };
    const other = { kind: 'other' };
    manager.windows = new Set([desktop, placed, other]);
    first.destroy();
    first.destroy();
    assert.equal(manager.kinds.has('disc-builder'), false);
    assert.deepEqual(discarded, [desktop]);
    assert.deepEqual(detached, [placed]);
    assert.deepEqual([...manager.windows], [other]);

    const old = new DiscBuilderWindow(grid, manager);
    old._injectStyles = () => {};
    old.init();
    const replacement = new DiscBuilderWindow(grid, manager);
    replacement._injectStyles = () => {};
    replacement.init();
    const currentBuilder = manager.kinds.get('disc-builder');
    old.destroy();
    assert.equal(manager.kinds.get('disc-builder'), currentBuilder, 'stale disposal leaves the replacement registered');
    replacement.destroy();
    assert.equal(manager.kinds.has('disc-builder'), false);
});

test('an unapplied draft is picked up again by the next builder', () => {
    const storage = memoryStorage();
    const first = makeController({ storage });
    first.controller._ensureModel().updateClassic({ body: '#445566' });
    first.controller._flushDraft();

    const second = makeController({ storage });
    const resumed = second.controller._ensureModel();
    assert.equal(resumed.disc.body, '#445566');
    assert.equal(resumed.dirty, true, 'it is still a draft');
    assert.equal(resumed.applied.disc.body, '#252936', 'revert still means the profile');
    resumed.revert();
    second.controller._flushDraft();
    assert.equal(storage.store.has('discBuilderDraft'), false);

    // A stored draft that is not a disc at all is ignored, not trusted.
    for (const junk of ['text', 7, null, { disc: 'relay' }, { color: '#fff' }]) {
        const { controller } = makeController({ storage: memoryStorage({ discBuilderDraft: junk }) });
        assert.equal(controller._ensureModel().dirty, false);
    }
});

test('the builder follows profile edits made in the Cyberdeck while it is clean', () => {
    const { controller, users } = makeController();
    const model = controller._ensureModel();
    users.api.updateProfile({ avatarDisc: normalizeAvatarDisc({ style: 'orbit' }, COLOR) });
    assert.equal(model.disc.style, 'orbit');
    assert.equal(model.dirty, false);

    model.updateClassic({ detail: 5 });
    users.api.updateProfile({ avatarDisc: normalizeAvatarDisc({ style: 'halo' }, COLOR) });
    assert.equal(model.disc.style, 'orbit', 'a dirty draft is not overwritten');
    assert.equal(model.applied.disc.style, 'halo');
});

// --- The shared library ------------------------------------------------------------

test('saved discs keep a composed design whole', () => {
    const storage = memoryStorage();
    const composed = normalizeAvatarDisc({ design: DISC_DESIGN_TEMPLATES[2].design }, COLOR);
    assert.equal(saveDiscPreset(storage, '  Crown  ', composed), true);
    assert.equal(saveDiscPreset(storage, '', composed), false);
    const [saved] = readDiscPresets(storage);
    assert.equal(saved.name, 'Crown');
    assert.deepEqual(saved.disc.design, composed.design);
    assert.deepEqual(toClassicAvatarDisc(saved.disc), toClassicAvatarDisc(composed));

    for (let i = 0; i < MAX_DISC_PRESETS + 5; i++) saveDiscPreset(storage, `Disc ${i}`, composed);
    assert.equal(readDiscPresets(storage).length, MAX_DISC_PRESETS);
    for (const preset of readDiscPresets(storage)) deleteDiscPreset(storage, preset.name);
    assert.equal(storage.store.has('discPresets'), false);
});
