// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { planBatchPlacement } from '../src/modules/core/entities/BatchPlacement.js';
import {
    findFileDropTarget,
    isComputerFileDrag,
    pickComputerFiles
} from '../src/modules/core/files/ComputerFiles.js';
import { FileManager } from '../src/modules/core/files/FileManager.js';
import {
    DirectoryEntity,
    layoutFolderShelf
} from '../src/modules/core/files/entities/DirectoryEntity.js';
import { InventoryManager } from '../src/modules/core/inventory/InventoryManager.js';
import { InventoryWindow } from '../src/modules/core/inventory/InventoryWindow.js';

const near = (actual, expected, message) =>
    assert.ok(Math.abs(actual - expected) < 1e-6, message || `${actual} is not ${expected}`);

function makeGrid({ yaw = 0, source = 'interaction-camera', entities = [] } = {}) {
    const modules = {
        'core.scene': { api: {
            getPlacementPose: () => ({ source, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: yaw, z: 0 } })
        } },
        'core.entities': { api: {
            getAll: () => entities,
            get: (id) => entities.find((entity) => entity.id === id)
        } }
    };
    return { modules: { get: (id) => modules[id] || null, emit() {} } };
}

// --- Placement -------------------------------------------------------------

test('a group lines up across the view whichever way the user faces', () => {
    const base = { x: 5, y: 1, z: 5 };
    for (const yaw of [0, Math.PI / 2, Math.PI, -0.7]) {
        const spots = planBatchPlacement(makeGrid({ yaw }), base, 4);
        const toViewer = { x: Math.sin(yaw), z: Math.cos(yaw) };
        for (const spot of spots) {
            near((spot.x - base.x) * toViewer.x + (spot.z - base.z) * toViewer.z, 0,
                'no item stands nearer to or further from the viewer than another');
        }
        near(spots.reduce((sum, spot) => sum + spot.x - base.x, 0), 0, 'the row is centred');
    }
});

test('placing again from the same spot never stacks on what is already there', () => {
    const entities = [];
    const grid = makeGrid({ entities });
    for (let index = 0; index < 60; index++) {
        const [spot] = planBatchPlacement(grid, { x: 0, y: 1, z: 0 }, 1);
        for (const { position } of entities) {
            assert.ok(Math.hypot(position.x - spot.x, position.z - spot.z) > 0.5);
        }
        entities.push({ id: `file-${index}`, type: 'core:file', data: {}, position: spot });
    }
});

test('a pair placed beside a single item leaves a full gap', () => {
    const entities = [{ id: 'one', type: 'core:file', data: {}, position: { x: 0, y: 1, z: 0 } }];
    const spots = planBatchPlacement(makeGrid({ entities }), { x: 0, y: 1, z: 0 }, 2);
    assert.ok(Math.min(...spots.map((spot) => Math.abs(spot.x))) >= 1.2 - 1e-9);
});

test('Flatland rows stay on the world axes', () => {
    const spots = planBatchPlacement(
        makeGrid({ yaw: 1.2, source: 'flatland-player' }), { x: 0, y: 1, z: 0 }, 2, { multiplier: 2 });
    assert.deepEqual(spots, [{ x: 0, y: 1, z: 0 }, { x: 2.4, y: 1, z: 0 }]);
});

// --- Dropping on Inventory -------------------------------------------------

function makeElement({ matches = [], parent = null, contains = null } = {}) {
    const classes = new Set();
    return {
        classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
        classes,
        closest(selector) {
            const wanted = selector.split(',').map((part) => part.trim());
            for (let node = this; node; node = node.parent) {
                if (wanted.some((part) => node.matches.includes(part))) return node;
            }
            return null;
        },
        querySelector: (selector) => contains?.matches.includes(selector) ? contains : null,
        matches,
        parent
    };
}

function makeInventoryRoot(activeTab = 'inventory', path = []) {
    const root = makeElement({ matches: ['[data-grid-file-drop]', '[data-grid-file-drop="window"]'] });
    root._invState = { activeTab, path };
    root._invList = makeElement({ parent: root });
    root._localList = makeElement({ parent: root });
    return root;
}

const fileDrag = (target, types = ['Files']) => ({ target, dataTransfer: { types } });

test('only real computer files count as a computer file drag', () => {
    assert.equal(isComputerFileDrag(fileDrag(null)), true);
    assert.equal(isComputerFileDrag(fileDrag(null, ['Files', 'application/x-grid-inventory'])), false);
    assert.equal(isComputerFileDrag(fileDrag(null, ['text/plain'])), false);
});

test('the title bar of a window that takes files counts as that window', () => {
    const root = makeInventoryRoot();
    const frame = makeElement({ matches: ['.grid-window'], contains: root });
    assert.equal(findFileDropTarget(makeElement({ parent: frame })), root);
    assert.equal(findFileDropTarget(makeElement()), null);

    const field = makeElement({ matches: ['[data-grid-file-drop]'] });
    const properties = makeElement({ matches: ['.grid-window'], contains: field });
    assert.equal(findFileDropTarget(makeElement({ parent: properties })), null,
        'a window that only takes files on its fields does not claim the rest');
});

test('a computer file goes to the folder under the pointer, else the one being viewed', () => {
    const win = Object.create(InventoryWindow.prototype);
    const root = makeInventoryRoot('inventory', ['open']);
    assert.deepEqual(win._computerDropTarget(fileDrag(root._invList)).path, ['open']);

    const tile = makeElement({ matches: ['.ginv-tile'], parent: root._invList });
    assert.deepEqual(win._computerDropTarget(fileDrag(tile)).path, ['open'], 'a file tile is not a folder');
    tile._invDropPath = ['open', 'sub'];
    assert.deepEqual(win._computerDropTarget(fileDrag(tile)).path, ['open', 'sub']);
    assert.equal(win._computerDropTarget(fileDrag(tile)).hover, tile);

    assert.equal(win._computerDropTarget(fileDrag(makeInventoryRoot('local'))).path, null,
        'Local Files keeps the bytes only');
    assert.equal(win._computerDropTarget(fileDrag(makeElement())), null, 'the world keeps its own drops');
});

test('the world drop overlay steps aside over a window that takes files', (t) => {
    const root = makeInventoryRoot();
    const overlay = makeElement();
    overlay.contains = (node) => node === overlay;
    const previous = globalThis.document;
    const listeners = {};
    let beneath = root._invList;
    globalThis.document = {
        addEventListener: (type, handler) => { listeners[type] = handler; },
        elementsFromPoint: () => [overlay, beneath]
    };
    t.after(() => { globalThis.document = previous; });
    const shown = [];
    const manager = Object.assign(Object.create(FileManager.prototype), {
        dropZone: overlay,
        _showDropZone: () => shown.push('show'),
        _hideDropZone: () => shown.push('hide')
    });
    manager._setupDragDrop();
    const drag = () => listeners.dragover({ ...fileDrag(overlay), preventDefault() {}, clientX: 1, clientY: 1 });
    drag();
    beneath = makeElement();
    drag();
    assert.deepEqual(shown, ['hide', 'show']);
});

test('adding computer files stores them and never spawns anything', async () => {
    const notices = [];
    const stored = [];
    const files = {
        storeFile: async (file, options) => {
            if (file.name === 'bad.bin') throw new Error('disk full');
            stored.push([file.name, options.referenceCaptureKey]);
            return { name: file.name, hash: 'a'.repeat(64) };
        },
        storeDirectory: async (entry, commit) => {
            const children = [{ cid: 'c', name: 'inside.txt', isDirectory: false }];
            return await commit({ name: entry.name, children }) === false
                ? null : { name: entry.name, children, stats: { skipped: 1 } };
        },
        spawnFileEntity: () => assert.fail('the world must not receive this file')
    };
    const grid = { modules: {
        emit() {},
        get: (id) => id === 'core.storage' ? { api: { saveFile: async () => true } }
            : id === 'core.files' ? { api: files }
            : id === 'core.ui' ? { api: { showNotification: (text) => notices.push(text) } } : null
    } };
    const manager = Object.assign(Object.create(InventoryManager.prototype), {
        grid, items: [{ cid: 'folder', name: 'Folder', isDirectory: true, children: [] }],
        prefs: {}, loaded: true, _saving: Promise.resolve()
    });
    const win = Object.assign(Object.create(InventoryWindow.prototype), { grid, manager });
    const dropped = {
        files: [{ file: { name: 'a.png' }, referenceCaptureKey: '9:0' }, { file: { name: 'bad.bin' } }],
        directories: [{ entry: { name: 'Trip', isDirectory: true } }]
    };

    await win._addComputerFiles(makeInventoryRoot(), dropped, ['folder']);
    assert.deepEqual(manager.items[0].children.map((item) => [item.name, item.isDirectory]),
        [['a.png', false], ['Trip', true]]);
    assert.deepEqual(stored, [['a.png', '9:0']], 'the desktop path grant travels with the file');
    assert.match(notices.at(-1), /Added 2 items to Inventory · 1 could not be added · 1 file skipped/);

    await win._addComputerFiles(makeInventoryRoot('local'), { files: [dropped.files[0]], directories: [] }, null);
    assert.equal(manager.items.length, 1, 'Local Files does not add an Inventory item');
    assert.match(notices.at(-1), /Added a\.png to Local Files/);
});

test('a stored folder is protected until recorded and rolled back if refused', async () => {
    const hash = 'b'.repeat(64);
    const rollbacks = [];
    const events = [];
    const manager = new FileManager({ modules: { get: () => null, emit: (name) => events.push(name) } });
    manager._ingestDirectoryEntry = async (_entry, _stats, options) => {
        options.completedByPath.set('/Trip/a.txt', { hash });
        options.rollbackCandidates.push({ hash, rollbackToken: 'token' });
        return [{ cid: 'a', name: 'a.txt', hash }];
    };
    manager._runBlobGC = async (candidates) => { rollbacks.push(candidates); };
    const entry = { name: 'Trip', isDirectory: true };

    const result = await manager.storeDirectory(entry, async () => {
        assert.equal(manager._directoryStores.size, 1, 'cleanup can see the bytes are spoken for');
    });
    assert.equal(result.children.length, 1);
    assert.deepEqual(events, ['files:storage-changed']);
    assert.equal(rollbacks.length, 0);

    assert.equal(await manager.storeDirectory(entry, () => false), null);
    assert.equal(rollbacks.length, 1);
    assert.equal(manager._directoryStores.size, 0);
});

function makeFolderImport({ saveFile = async () => true } = {}) {
    const hash = 'c'.repeat(64);
    const rollbacks = [];
    const modules = { 'core.storage': { api: { saveFile } } };
    const grid = { modules: { get: (id) => modules[id] || null, emit() {} } };
    const files = new FileManager(grid);
    files._runBlobGC = async (candidates) => { rollbacks.push(candidates); };
    modules['core.files'] = {
        manager: files,
        api: { storeDirectory: (...args) => files.storeDirectory(...args) }
    };
    let finish;
    files._ingestDirectoryEntry = (_entry, _stats, options) => new Promise((resolve, reject) => {
        options.completedByPath.set('/Trip/a.txt', { hash });
        options.rollbackCandidates.push({ hash, rollbackToken: 'token' });
        options.signal.addEventListener('abort', () => reject(new Error('aborted')));
        finish = () => resolve([{ cid: 'a', name: 'a.txt', hash }]);
    });
    const inventory = Object.assign(new InventoryManager(grid), { items: [], loaded: true });
    return {
        grid, modules, files, inventory, rollbacks,
        finish: () => finish(),
        start: () => inventory.addDirectory({ name: 'Trip', isDirectory: true })
    };
}

test('a folder import finishes across a core.files reload', async () => {
    const run = makeFolderImport();
    const pending = run.start();
    run.files.destroy({ reloading: true });
    const replacement = new FileManager(run.grid);
    replacement._directoryStores = run.files._directoryStores;
    run.modules['core.files'].manager = replacement;
    assert.equal(replacement._directoryStores.size, 1, 'the replacement protects the bytes');
    run.finish();
    assert.equal((await pending).meta.name, 'Trip');
    assert.deepEqual(run.inventory.items.map((item) => item.name), ['Trip']);
    assert.equal(run.rollbacks.length, 0);
});

test('unloading core.files mid-import gives the bytes back', async () => {
    const run = makeFolderImport();
    const pending = run.start();
    run.files.destroy();
    await assert.rejects(pending);
    assert.equal(run.rollbacks.length, 1);
    assert.deepEqual(run.inventory.items, []);
});

test('unloading after a reload still cancels the import', async () => {
    const run = makeFolderImport();
    const pending = run.start();
    run.files.destroy({ reloading: true });
    const replacement = new FileManager(run.grid);
    replacement._directoryStores = run.files._directoryStores;
    replacement._runBlobGC = run.files._runBlobGC;
    run.modules['core.files'].manager = replacement;
    replacement.destroy();
    await assert.rejects(pending);
    assert.equal(run.rollbacks.length, 1);
    assert.deepEqual(run.inventory.items, []);
});

test('a retired Inventory never writes into its replacement', async () => {
    let saves = 0;
    const run = makeFolderImport({ saveFile: async () => { saves++; return true; } });
    const pending = run.start();
    run.inventory.destroy();
    run.finish();
    assert.equal(await pending, null);
    assert.deepEqual(run.inventory.items, [], 'the replacement shares this array');
    assert.equal(saves, 0);
    assert.equal(run.rollbacks.length, 1);
});

test('a folder that could not be saved is not reported as added', async () => {
    const run = makeFolderImport({ saveFile: async () => { throw new Error('disk full'); } });
    const pending = run.start();
    run.finish();
    assert.equal(await pending, null);
    assert.deepEqual(run.inventory.items, []);
    assert.equal(run.rollbacks.length, 1);
});

test('rearranging Inventory during an import does not lose the import', async () => {
    const run = makeFolderImport();
    run.inventory.items.push(
        { cid: 'f', name: 'F', isDirectory: true, children: [] }, { cid: 'x', name: 'x' });
    const pending = run.start();
    await run.inventory.moveItems(['x'], [], ['f']);
    run.finish();
    assert.ok(await pending);
    assert.deepEqual(run.inventory.items.map((item) => item.name), ['F', 'Trip']);
});

test('the picker opens at once and settles on choose or cancel', async () => {
    let input;
    let clicked = 0;
    const documentRef = {
        body: { appendChild() {} },
        createElement: () => (input = {
            style: {}, handlers: {},
            addEventListener(type, handler) { this.handlers[type] = handler; },
            click: () => { clicked++; }, remove() { this.removed = true; }
        })
    };
    const chosen = pickComputerFiles({ documentRef });
    assert.equal(clicked, 1, 'browsers refuse a picker opened after the click has passed');
    input.files = [{ name: 'a.png' }];
    input.handlers.change();
    assert.deepEqual((await chosen).map((file) => file.name), ['a.png']);
    assert.equal(input.removed, true);
    const cancelled = pickComputerFiles({ documentRef });
    input.handlers.cancel();
    assert.deepEqual(await cancelled, []);
});

// --- Open folders ----------------------------------------------------------

test('a shelf starts behind its folder, holds every item, and puts folders at the back', () => {
    const children = [{ name: 'a' }, { name: 'sub', isDirectory: true }, { name: 'b' }, { name: 'c' }, { name: 'd' }];
    const shelf = layoutFolderShelf(children);
    assert.ok(shelf.centerZ + shelf.depth / 2 < 0, 'the folder itself is never covered');
    for (const spot of shelf.spots) {
        assert.ok(Math.abs(spot.x) + 0.5 <= shelf.width / 2);
        assert.ok(Math.abs(spot.z - shelf.centerZ) + 0.5 <= shelf.depth / 2);
    }
    assert.equal(Math.min(...shelf.spots.map((spot) => spot.z)), shelf.spots[1].z);
});

async function openFolder({ position, rotation, scale }) {
    const entities = [];
    const grid = makeGrid({ entities });
    grid.modules.get('core.entities').api.spawn = async (type, data) => {
        const entity = {
            id: data.childId, type, data,
            position: new THREE.Vector3(data.position.x, data.position.y, data.position.z),
            rotation: new THREE.Euler(data.rotation.x, data.rotation.y, data.rotation.z),
            scale: new THREE.Vector3(data.scale.x, data.scale.y, data.scale.z)
        };
        entities.push(entity);
        return entity;
    };
    const folder = Object.assign(Object.create(DirectoryEntity.prototype), {
        id: 'folder', data: {}, grid, position, rotation, scale, expanded: true, childEntities: [],
        children: ['a', 'b', 'c', 'd', 'e'].map((cid) => ({ cid, name: `${cid}.txt` }))
    });
    await folder.spawnChildren();
    const local = (entity) => entity.position.clone().applyMatrix4(
        new THREE.Matrix4().compose(folder.position,
            new THREE.Quaternion().setFromEuler(folder.rotation), folder.scale).invert());
    const assertOnShelf = (skip = []) => {
        const { spots } = layoutFolderShelf(folder.children);
        entities.forEach((entity, index) => {
            if (skip.includes(entity.id)) return;
            assert.ok(local(entity).distanceTo(spots[index]) < 1e-6, `${entity.id} left its square`);
        });
    };
    return { folder, entities, local, assertOnShelf };
}

test('items sit on the shelf of a turned, scaled folder and follow it', async () => {
    const { folder, entities, local, assertOnShelf } = await openFolder({
        position: new THREE.Vector3(3, 1, -2),
        rotation: new THREE.Euler(0, 2.1, 0),
        scale: new THREE.Vector3(2, 2, 2)
    });
    assertOnShelf();
    near(entities[0].rotation.y, entities[4].rotation.y);
    near(entities[0].scale.x, 2);

    folder._carryChildren();
    folder.position.set(-4, 2, 6);
    folder.rotation.set(0.3, -1, 0);
    folder.scale.setScalar(0.5);
    folder._carryChildren();
    assertOnShelf();

    // Rearranged by hand: stays put, then travels from its new spot.
    entities[0].position.x += 0.3;
    const placed = local(entities[0]);
    folder._carryChildren();
    folder.position.x += 10;
    folder._carryChildren();
    assert.ok(local(entities[0]).distanceTo(placed) < 1e-6);
    assertOnShelf(['a']);
});

test('an open folder takes drops across its shelf but not beside it', async () => {
    const { folder, entities } = await openFolder({
        position: new THREE.Vector3(0, 1, 0),
        rotation: new THREE.Euler(0, Math.PI / 2, 0),
        scale: new THREE.Vector3(1, 1, 1)
    });
    for (const entity of entities) assert.equal(folder.capturesPoint(entity.position), true);
    assert.equal(folder.capturesPoint(new THREE.Vector3(3, 1, 0)), false);
    folder.expanded = false;
    assert.equal(folder.capturesPoint(entities[0].position), false);

    const nested = Object.assign(Object.create(DirectoryEntity.prototype), {
        data: { parentDir: 'folder' }, position: new THREE.Vector3(), scale: new THREE.Vector3(1, 1, 1)
    });
    assert.equal(nested.capturesPoint(new THREE.Vector3(1, 0, 0)), false,
        'the neighbouring square does not belong to a subfolder');
    assert.equal(nested.capturesPoint(new THREE.Vector3(0.3, 0, 0)), true);
});
