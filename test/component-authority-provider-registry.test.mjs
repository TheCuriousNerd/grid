// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ComponentAuthorityProviderRegistry } from
    '../src/modules/core/components/ComponentAuthorityProviderRegistry.js';

const identity = Object.freeze({
    version: 1,
    layerOwner: 'owner-key',
    layerId: 3,
    targetKind: 'object',
    targetId: 'object-1',
    componentId: 'component-1'
});

test('authority providers arbitrate by scope, priority, and owner token', async () => {
    const registry = new ComponentAuthorityProviderRegistry();
    const lowToken = Symbol('low');
    const highToken = Symbol('high');
    const otherToken = Symbol('other');
    registry.register(lowToken, {
        supports: (value) => value.layerId === 3,
        validateAssignment: () => true
    }, { owner: 'ext.low', priority: 1 });
    registry.register(otherToken, {
        supports: (value) => value.layerId === 9,
        validateAssignment: () => true
    }, { owner: 'ext.other', priority: 100 });
    registry.register(highToken, {
        supports: (value) => value.layerId === 3,
        validateAssignment: ({ assignment }) => assignment.epoch === 2
    }, { owner: 'ext.high', priority: 10 });

    assert.equal(registry.resolve(identity)?.ownerToken, highToken);
    assert.equal(registry.resolveOwned(lowToken, identity), null);
    assert.equal(registry.resolveOwned(highToken, identity)?.owner, 'ext.high');
    assert.equal(await registry.validate('validateAssignment', identity, {
        identity,
        assignment: { epoch: 2 }
    }), true);
    assert.equal(await registry.validate('validateAssignment', identity, {
        identity,
        assignment: { epoch: 1 }
    }), false);
});

test('authority provider ownership, teardown, and hot-reload carry-over fail closed', async () => {
    const registry = new ComponentAuthorityProviderRegistry();
    const token = Symbol('provider');
    const provider = {
        validateAuthorityTransition() {
            throw new Error('invalid authored proof');
        }
    };
    const dispose = registry.register(token, provider, { owner: 'ext.provider' });
    assert.throws(() => registry.register(token, provider, { owner: 'ext.other' }),
        /already owned/);
    assert.equal(await registry.validate('validateAuthorityTransition', identity, {
        identity
    }), false);

    const carried = new ComponentAuthorityProviderRegistry(registry.exportRecords());
    assert.equal(carried.resolve(identity)?.provider, provider);
    assert.equal(carried.purgeOwner('ext.provider'), 1);
    assert.equal(carried.resolve(identity), null);
    assert.equal(dispose(), true);
    assert.equal(dispose(), false);
});

test('same-priority providers use the latest registration deterministically', () => {
    const registry = new ComponentAuthorityProviderRegistry();
    const first = Symbol('first');
    const second = Symbol('second');
    registry.register(first, { validateAssignment: () => true }, {
        owner: 'ext.first', priority: 4
    });
    registry.register(second, { validateAssignment: () => true }, {
        owner: 'ext.second', priority: 4
    });
    assert.equal(registry.resolve(identity)?.ownerToken, second);
    assert.equal(registry.getDiagnostics()[0].owner, 'ext.second');
});
