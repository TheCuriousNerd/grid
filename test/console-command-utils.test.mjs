// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    collectNavigableEntities,
    collectUserRecords,
    getEntityDisplayName,
    resolveCommandTarget,
    resolveEntityTarget,
    resolveUserTarget
} from '../src/modules/core/console/CommandUtils.js';

function gridWith(modules) {
    return {
        modules: {
            get: (id) => modules.get(id) || null
        }
    };
}

test('target resolution prefers full IDs, then exact names, then unique prefixes', () => {
    const byId = { id: 'alpha', name: 'Different name' };
    const byName = { id: 'second-id', name: 'Alpha' };
    const project = { id: 'project-123', name: 'Project Board' };
    const items = [byId, byName, project];

    assert.equal(resolveCommandTarget(items, 'alpha'), byId);
    assert.equal(resolveCommandTarget(items, 'PROJECT BOARD'), project);
    assert.equal(resolveCommandTarget(items, 'project-1'), project);

    assert.throws(
        () => resolveCommandTarget([
            { id: 'one', name: 'Project One' },
            { id: 'two', name: 'Project Two' }
        ], 'pro'),
        (error) => error.code === 'ambiguous-target'
            && error.message.includes('Project One')
            && error.message.includes('Project Two')
    );
});

test('entity display names prefer custom labels without changing stable IDs', () => {
    const entity = {
        id: 'generated-cube-14',
        type: 'core:cube',
        data: { name: 'Cube 14', displayLabel: 'Main Door' }
    };
    assert.equal(getEntityDisplayName(entity), 'Main Door');
});

test('navigation entity collection excludes inactive and hidden targets', () => {
    const active = { id: 'active', type: 'core:cube', data: { name: 'Active' }, mesh: { visible: true } };
    const inactive = { id: 'inactive', type: 'core:cube', data: { name: 'Inactive' }, mesh: { visible: true } };
    const hidden = { id: 'hidden', type: 'core:cube', data: { name: 'Hidden' }, mesh: { visible: false } };
    const avatar = { id: 'avatar-key', type: 'core:avatar', data: { name: 'Alex' }, mesh: { visible: true } };
    const remoteAvatar = { id: 'avatar-away', type: 'core:avatar', data: { name: 'Away' }, mesh: { visible: false } };
    const transient = { id: 'child', type: 'core:file', data: { name: 'Child', transient: true }, mesh: { visible: true } };
    const all = [active, inactive, hidden, avatar, remoteAvatar, transient];
    const grid = gridWith(new Map([
        ['core.entities', { api: { getAll: () => all } }],
        ['core.spaces', { api: { getActiveEntityIds: () => new Set(['active', 'hidden']) } }]
    ]));

    assert.deepEqual(
        collectNavigableEntities(grid).map((entity) => entity.id),
        ['active', 'avatar-key', 'child']
    );
    assert.equal(resolveEntityTarget(grid, 'act', { navigableOnly: true }), active);
    assert.throws(
        () => resolveEntityTarget(grid, 'inactive', { navigableOnly: true }),
        /No active, visible entity/
    );
});

test('user records merge profile, peer, and presence identities and report colocation', () => {
    const visibleAvatar = { id: 'avatar-key-alex', mesh: { visible: true } };
    const modules = new Map();
    modules.set('core.users', { api: {
        getCurrentUser: () => ({ id: 'local-id', publicKey: 'key-local', name: 'You' }),
        getRemoteUsers: () => [
            { id: 'peer-alex', publicKey: 'key-alex', name: 'Old Alex' },
            { id: 'peer-away', publicKey: 'key-away', name: 'Away User' }
        ]
    } });
    modules.set('core.network', { api: {
        getPeers: () => [
            { id: 'peer-alex', publicKey: 'key-alex', name: 'Alex' },
            { id: 'peer-away', publicKey: 'key-away', name: 'Away User' }
        ],
        getPeerByPublicKey: (key) => key === 'key-alex'
            ? { id: 'peer-alex', publicKey: key, name: 'Alex' }
            : { id: 'peer-away', publicKey: key, name: 'Away User' },
        getPeerById: () => null
    } });
    modules.set('core.presence', { api: {
        getLocalPresence: () => ({ userId: 'local-id', publicKey: 'key-local', name: 'You', availability: 'online' }),
        getRemotePresences: () => [
            { userId: 'user-alex', publicKey: 'key-alex', name: 'Alex', availability: 'online' },
            { userId: 'user-away', publicKey: 'key-away', name: 'Away User', availability: 'away' }
        ],
        getAvatarEntity: (key) => key === 'key-alex' ? visibleAvatar : null
    } });
    const grid = gridWith(modules);

    const records = collectUserRecords(grid);
    assert.equal(records.length, 3);
    assert.equal(records[0].local, true);
    const alex = records.find((record) => record.publicKey === 'key-alex');
    assert.equal(alex.peerId, 'peer-alex');
    assert.equal(alex.userId, 'user-alex');
    assert.equal(alex.avatar, visibleAvatar);
    assert.equal(alex.colocated, true);
    assert.equal(records.find((record) => record.publicKey === 'key-away').colocated, false);

    assert.equal(resolveUserTarget(grid, 'key-alex').publicKey, alex.publicKey);
    assert.equal(resolveUserTarget(grid, 'peer-ale').publicKey, alex.publicKey);
    assert.throws(() => resolveUserTarget(grid, 'missing'), /Run 'who'/);
});

test('ambiguous user errors enumerate matching identities', () => {
    const modules = new Map([
        ['core.users', { api: {
            getCurrentUser: () => null,
            getRemoteUsers: () => [
                { id: 'peer-one', publicKey: 'key-one', name: 'Alex One' },
                { id: 'peer-two', publicKey: 'key-two', name: 'Alex Two' }
            ]
        } }]
    ]);
    const grid = gridWith(modules);

    assert.throws(
        () => resolveUserTarget(grid, 'Alex'),
        (error) => error.code === 'ambiguous-target'
            && error.message.includes('Alex One')
            && error.message.includes('Alex Two')
    );
});

test('an avatar without a mesh is not treated as colocated', () => {
    const modules = new Map([
        ['core.users', { api: {
            getCurrentUser: () => null,
            getRemoteUsers: () => [
                { id: 'peer-loading', publicKey: 'key-loading', name: 'Loading User' }
            ]
        } }],
        ['core.presence', { api: {
            getRemotePresences: () => [],
            getAvatarEntity: () => ({ id: 'avatar-loading' })
        } }]
    ]);
    const grid = gridWith(modules);

    const record = collectUserRecords(grid)[0];
    assert.equal(record.colocated, false);
    assert.throws(
        () => resolveUserTarget(grid, 'Loading User', { colocatedOnly: true }),
        /No user matches/
    );
});
