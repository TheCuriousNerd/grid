// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TransformGestureManager } from '../src/modules/core/ui/TransformGestureManager.js';

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function makeFixture() {
    const listeners = new Map();
    const grid = {
        modules: {
            on(event, handler) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(handler);
            },
            off(event, handler) {
                listeners.get(event)?.delete(handler);
            },
            emit(event, payload) {
                for (const handler of listeners.get(event) || []) handler(payload);
            }
        }
    };
    const entity = {
        id: 'object-1',
        data: { owner: 'alex', mutationAccess: null, movementLocked: false },
        position: { x: 0, y: 1, z: -2 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 }
    };
    let allowed = true;
    let undoEntries = 0;
    let commits = 0;
    let cancels = 0;
    let rollbacks = 0;
    let recordUndoThrows = false;
    const snapshots = () => ({
        id: entity.id,
        position: clone(entity.position),
        rotation: clone(entity.rotation),
        scale: clone(entity.scale)
    });
    const apply = (transform) => {
        entity.position = clone(transform.position);
        entity.rotation = clone(transform.rotation);
        entity.scale = clone(transform.scale);
    };
    const world = {
        moveState: null,
        dragState: null,
        rotateState: null,
        boxState: null,
        freeTransform: null,
        _getActiveEntity(id) {
            return id === entity.id ? entity : null;
        },
        _canLocally() {
            return allowed;
        },
        _beginTransformEdit() {
            return [snapshots()];
        },
        _normalizeTransformPatch(patch) {
            if (!patch?.position) return null;
            return clone(patch);
        },
        _plainTransform() {
            return snapshots();
        },
        _applyPlainTransform(_entity, transform) {
            apply(transform);
        },
        _syncPreviewMesh() {},
        _finishTransformEdit() {
            commits++;
            return [snapshots()];
        },
        _recordTransformUndo(_label, before, after) {
            if (recordUndoThrows) throw new Error('undo registry unavailable');
            if (JSON.stringify(before) === JSON.stringify(after)) return false;
            undoEntries++;
            return true;
        },
        _applyTransformSnapshots(before) {
            rollbacks++;
            apply(before[0]);
        },
        _cancelTransformEdit(before) {
            cancels++;
            apply(before[0]);
        },
        _activeEntitySummary() {
            return { id: entity.id, position: clone(entity.position) };
        }
    };

    const manager = new TransformGestureManager(grid, world);
    manager.init();
    return {
        grid,
        entity,
        world,
        manager,
        setAllowed(value) { allowed = value; },
        setRecordUndoThrows(value) { recordUndoThrows = value; },
        counts() { return { undoEntries, commits, cancels, rollbacks }; }
    };
}

test('continuous transform previews create one commit and one undo entry', () => {
    const fixture = makeFixture();
    const handle = fixture.manager.begin('object-1', { historyLabel: 'XR grab' });
    assert.ok(handle);

    fixture.manager.update(handle, { position: { x: 1, y: 1, z: -2 } });
    fixture.manager.update(handle, { position: { x: 2, y: 1.5, z: -3 } });
    assert.deepEqual(fixture.entity.position, { x: 2, y: 1.5, z: -3 });
    assert.deepEqual(fixture.counts(), {
        undoEntries: 0, commits: 0, cancels: 0, rollbacks: 0
    });

    fixture.manager.finish(handle);
    assert.deepEqual(fixture.counts(), {
        undoEntries: 1, commits: 1, cancels: 0, rollbacks: 0
    });
    assert.equal(fixture.manager.active, null);
});

test('finishing an unchanged gesture reports that nothing was committed', () => {
    const fixture = makeFixture();
    const handle = fixture.manager.begin('object-1');
    assert.ok(handle);

    assert.equal(fixture.manager.finish(handle), false);
    assert.equal(fixture.manager.active, null);
    assert.deepEqual(fixture.counts(), {
        undoEntries: 0, commits: 1, cancels: 0, rollbacks: 0
    });
});

test('permission loss cancels and restores the original transform', () => {
    const fixture = makeFixture();
    const handle = fixture.manager.begin('object-1');
    fixture.manager.update(handle, { position: { x: 4, y: 2, z: -1 } });
    fixture.setAllowed(false);

    assert.equal(fixture.manager.update(handle, { position: { x: 5, y: 2, z: -1 } }), false);
    assert.deepEqual(fixture.entity.position, { x: 0, y: 1, z: -2 });
    assert.deepEqual(fixture.counts(), {
        undoEntries: 0, commits: 0, cancels: 1, rollbacks: 0
    });
});

test('movement lock and competing desktop gestures refuse an external gesture', () => {
    const fixture = makeFixture();
    fixture.entity.data.movementLocked = true;
    assert.equal(fixture.manager.begin('object-1'), null);

    fixture.entity.data.movementLocked = false;
    fixture.world.dragState = { active: true };
    assert.equal(fixture.manager.begin('object-1'), null);
});


test('movement lock applied mid-gesture cancels and restores the object', () => {
    const fixture = makeFixture();
    const handle = fixture.manager.begin(fixture.entity.id);
    assert.ok(handle);

    assert.ok(fixture.manager.update(handle, {
        position: { x: 4, y: 2, z: -1 }
    }));
    fixture.entity.data.movementLocked = true;

    assert.equal(fixture.manager.update(handle, {
        position: { x: 8, y: 2, z: -1 }
    }), false);
    assert.deepEqual(fixture.entity.position, { x: 0, y: 1, z: -2 });
    assert.deepEqual(fixture.counts(), {
        undoEntries: 0, commits: 0, cancels: 1, rollbacks: 0
    });
});

test('a rejected preview patch cancels instead of leaving a stuck gesture', () => {
    const fixture = makeFixture();
    const handle = fixture.manager.begin(fixture.entity.id);
    assert.ok(handle);
    assert.ok(fixture.manager.update(handle, {
        position: { x: 2, y: 2, z: -2 }
    }));

    assert.equal(fixture.manager.update(handle, { rotation: { x: 1 } }), false);
    assert.equal(fixture.manager.active, null);
    assert.deepEqual(fixture.entity.position, { x: 0, y: 1, z: -2 });
    assert.deepEqual(fixture.counts(), {
        undoEntries: 0, commits: 0, cancels: 1, rollbacks: 0
    });
});

test('a failed final commit restores the original snapshot and releases ownership', (t) => {
    t.mock.method(console, 'warn', () => {});
    const fixture = makeFixture();
    const handle = fixture.manager.begin(fixture.entity.id);
    assert.ok(handle);
    assert.ok(fixture.manager.update(handle, {
        position: { x: 3, y: 4, z: -5 }
    }));
    fixture.setRecordUndoThrows(true);

    assert.equal(fixture.manager.finish(handle), false);
    assert.deepEqual(fixture.entity.position, { x: 0, y: 1, z: -2 });
    assert.equal(fixture.manager.active, null);
    assert.deepEqual(fixture.counts(), {
        undoEntries: 0, commits: 1, cancels: 0, rollbacks: 1
    });
});
