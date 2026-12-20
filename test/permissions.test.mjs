// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import PermissionsModule from '../src/modules/core/permissions/index.js';
import {
    LayerVisibility,
    ObjectMutationMode,
    PermissionLevel,
    PermissionManager,
    normalizeObjectMutationAccess
} from '../src/modules/core/permissions/PermissionManager.js';
import { FriendsManager } from '../src/modules/core/users/FriendsManager.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';

const OWNER = 'owner-public-key';
const FRIEND = 'friend-public-key';
const STRANGER = 'stranger-public-key';
const COLLABORATOR = 'collaborator-public-key';
const LAYER = 2;

function createPermissionHarness() {
    const friends = new Set([FRIEND]);
    const saves = [];
    const revalidations = [];
    const bus = new Map();
    const modules = new Map();
    const grid = {
        modules: {
            get(id) { return modules.get(id) || null; },
            on(event, handler) {
                if (!bus.has(event)) bus.set(event, new Set());
                bus.get(event).add(handler);
            },
            emit(event, payload) {
                for (const handler of bus.get(event) || []) handler(payload);
            }
        }
    };

    modules.set('core.storage', { api: {
        async readFile() { return null; },
        async saveFile(filename, value) { saves.push({ filename, value: structuredClone(value) }); }
    } });
    modules.set('core.users', { api: {
        getCurrentUser: () => ({ publicKey: OWNER }),
        isFriend: (publicKey) => friends.has(publicKey)
    } });
    modules.set('core.spaces', { api: {
        getLayerInfo: (layerId) => ({ id: layerId, owner: OWNER }),
        revalidateVisitors: (layerId, publicKey) => revalidations.push({ layerId, publicKey })
    } });

    return { grid, friends, saves, revalidations };
}

test('friends visibility is owner-authoritative and explicit rules override it', async () => {
    const harness = createPermissionHarness();
    const manager = new PermissionManager(harness.grid);
    await manager.init();

    assert.equal(manager.setLayerVisibility(LAYER, LayerVisibility.FRIENDS), true);
    assert.equal(manager.canUserVisitLayer(FRIEND, LAYER), true);
    assert.equal(manager.getLevel(FRIEND, LAYER), PermissionLevel.VIEWER);
    assert.equal(manager.canUser(FRIEND, 'entity:media-control', { layerId: LAYER }), true,
        'a Viewer may operate ephemeral shared media transport');
    assert.equal(manager.canUserVisitLayer(STRANGER, LAYER), false);
    assert.equal(manager.canUser(STRANGER, 'entity:media-control', { layerId: LAYER }), false);

    assert.equal(manager.grant(STRANGER, PermissionLevel.EDITOR, LAYER), true);
    assert.equal(manager.canUserVisitLayer(STRANGER, LAYER), true);
    assert.equal(manager.getLevel(STRANGER, LAYER), PermissionLevel.EDITOR);

    assert.equal(manager.revoke(FRIEND, LAYER), true);
    assert.equal(manager.canUserVisitLayer(FRIEND, LAYER), false,
        'an explicit deny wins over friendship');
    assert.equal(manager.clearUserPermission(FRIEND, LAYER), true);
    assert.equal(manager.canUserVisitLayer(FRIEND, LAYER), true,
        'clearing the rule restores the friends policy');

    assert.equal(manager.grant('bad key', PermissionLevel.EDITOR, LAYER), false);
    assert.equal(manager.grant(STRANGER, PermissionLevel.OWNER, LAYER), false);
    assert.equal(manager.setLayerVisibility(LAYER, 'unknown'), false);
    assert.ok(harness.saves.length >= 4);
});

test('object mutation policies narrow layer roles and grant named Viewers without widening spawn rights', async () => {
    const harness = createPermissionHarness();
    const manager = new PermissionManager(harness.grid);
    await manager.init();
    manager.setLayerVisibility(LAYER, LayerVisibility.PUBLIC);
    assert.equal(manager.grant(STRANGER, PermissionLevel.EDITOR, LAYER), true);

    const targetOwnerId = FRIEND;
    const can = (publicKey, action, targetAccess) => manager.canUser(publicKey, action, {
        layerId: LAYER,
        targetOwnerId,
        targetAccess
    });

    assert.equal(can(FRIEND, 'entity:modify', null), true,
        'object owners retain the existing Viewer-level own-object capability');
    assert.equal(can(STRANGER, 'entity:modify', null), true,
        'inherit mode continues to honor layer Editors');
    assert.equal(can(COLLABORATOR, 'entity:modify', null), false,
        'an unrelated Viewer cannot mutate an inherited object');

    const ownerOnly = { mode: ObjectMutationMode.OWNER };
    assert.equal(can(STRANGER, 'entity:modify', ownerOnly), false,
        'owner-only narrows an otherwise valid Editor');
    assert.equal(can(FRIEND, 'entity:delete', ownerOnly), true);
    assert.equal(can(OWNER, 'entity:delete', ownerOnly), true,
        'the layer owner retains moderation authority');

    const layerEditors = { mode: ObjectMutationMode.LAYER_EDITORS };
    assert.equal(can(STRANGER, 'entity:modify', layerEditors), true);
    assert.equal(can(COLLABORATOR, 'entity:modify', layerEditors), false);

    const specific = {
        mode: ObjectMutationMode.SPECIFIC,
        users: [COLLABORATOR]
    };
    assert.equal(can(COLLABORATOR, 'entity:modify', specific), true,
        'a named Viewer may edit this object');
    assert.equal(can(COLLABORATOR, 'entity:delete', specific), true,
        'a named Viewer may delete this object');
    assert.equal(can(COLLABORATOR, 'entity:duplicate', specific), false,
        'copying still requires layer Editor/spawn rights');
    assert.equal(can(STRANGER, 'entity:duplicate', specific), false,
        'an Editor not named by a specific policy cannot copy the source');
    assert.equal(can(FRIEND, 'entity:duplicate', specific), false,
        'object ownership alone does not grant destination spawn rights');
    assert.equal(can(OWNER, 'entity:duplicate', specific), true);

    assert.equal(can(FRIEND, 'entity:permissions', specific), true);
    assert.equal(can(OWNER, 'entity:permissions', specific), true);
    assert.equal(can(COLLABORATOR, 'entity:permissions', specific), false,
        'collaborators cannot rewrite the policy that grants their access');
    assert.equal(can(STRANGER, 'entity:permissions', layerEditors), false,
        'layer Editors cannot rewrite object access unless they own the object');

    assert.equal(manager.canUser(COLLABORATOR, 'entity:modify', {
        layerId: LAYER,
        targetAccess: specific
    }), true, 'specific access remains enforceable on a legacy ownerless object');
    assert.equal(manager.canUser(STRANGER, 'entity:modify', {
        layerId: LAYER,
        targetAccess: ownerOnly
    }), false, 'owner-only on an ownerless object reserves mutation for the layer owner');
});

test('object mutation access normalization is bounded, deterministic, and rejects malformed keys', () => {
    const users = [
        COLLABORATOR,
        COLLABORATOR,
        '',
        ' leading-space',
        'embedded space',
        ...Array.from({ length: 70 }, (_, index) => `valid-public-key-${index}`)
    ];
    const normalized = normalizeObjectMutationAccess({
        mode: ObjectMutationMode.SPECIFIC,
        users
    });

    assert.equal(normalized.mode, ObjectMutationMode.SPECIFIC);
    assert.equal(normalized.users[0], COLLABORATOR);
    assert.equal(normalized.users.length, 64);
    assert.equal(new Set(normalized.users).size, normalized.users.length);
    assert.deepEqual(normalizeObjectMutationAccess({ mode: 'unknown', users: [COLLABORATOR] }), {
        mode: ObjectMutationMode.INHERIT,
        users: []
    });
    assert.deepEqual(normalizeObjectMutationAccess(null), {
        mode: ObjectMutationMode.INHERIT,
        users: []
    });
});

test('friendship changes revalidate every friends-only layer', async () => {
    const harness = createPermissionHarness();
    const manager = new PermissionManager(harness.grid);
    await manager.init();
    manager.setLayerVisibility(LAYER, LayerVisibility.FRIENDS);
    manager.setLayerVisibility(LAYER + 1, LayerVisibility.PUBLIC);
    harness.revalidations.length = 0;

    harness.grid.modules.emit('friends:changed', { publicKey: FRIEND, reason: 'removed' });

    assert.deepEqual(harness.revalidations, [{ layerId: LAYER, publicKey: FRIEND }]);
});

test('removing a friend is persisted, announced, and synchronized when reachable', async () => {
    const sent = [];
    const settings = {
        friends: [{ publicKey: FRIEND, alias: 'Taylor' }],
        friendRequests: { incoming: {}, outgoing: {} },
        blockedUsers: []
    };
    const busEvents = [];
    const moduleMap = new Map();
    const grid = { modules: {
        get: (id) => moduleMap.get(id) || null,
        emit: (event, payload) => busEvents.push({ event, payload })
    } };
    moduleMap.set('core.storage', { api: {
        getUserSettings: async () => structuredClone(settings),
        setUserSetting: async (key, value) => { settings[key] = structuredClone(value); }
    } });
    moduleMap.set('core.network', { api: {
        on() {}, off() {},
        getPeerByPublicKey: () => ({ id: 'friend-peer', publicKey: FRIEND }),
        sendFriendEvent: async (peerId, event) => sent.push({ peerId, event })
    } });
    moduleMap.set('core.users', { api: { getPublicKey: () => OWNER } });
    moduleMap.set('core.ui', { api: { showNotification() {} } });

    const manager = new FriendsManager(grid);
    await manager.init();
    assert.equal(manager.isFriend(FRIEND), true);
    assert.equal(await manager.removeFriend(FRIEND), true);
    assert.equal(manager.isFriend(FRIEND), false);
    assert.deepEqual(settings.friends, []);
    assert.equal(sent[0].peerId, 'friend-peer');
    assert.equal(sent[0].event.event, 'remove');
    assert.ok(busEvents.some(({ event, payload }) =>
        event === 'friends:changed' && payload.publicKey === FRIEND));
});

test('remote friend removal uses the authenticated peer instead of a claimed sender', async () => {
    const network = new NetworkManager({ modules: { get: () => null } });
    network.peers = [{ id: 'stranger-peer', publicKey: STRANGER }];
    let delivered = null;
    network.on('friend-event', (payload) => { delivered = payload; });

    await network._maybeHandleFriendEvent('stranger-peer', {
        type: 'friend-event',
        event: 'remove',
        from: FRIEND
    });
    assert.equal(delivered.senderPublicKey, STRANGER);

    const grid = { modules: { get: () => null, emit() {} } };
    const friends = new FriendsManager(grid);
    friends.friends.set(FRIEND, { publicKey: FRIEND });
    friends.friends.set(STRANGER, { publicKey: STRANGER });
    friends._handleFriendEvent(delivered);

    assert.equal(friends.isFriend(FRIEND), true,
        'a forged payload cannot remove an unrelated friend');
    assert.equal(friends.isFriend(STRANGER), true,
        'a sender mismatch is rejected without changing friend state');
});

test('signed visit access is kept as session state without becoming a durable grant', () => {
    const visitor = 'local-visitor';
    const module = Object.create(PermissionsModule);
    module.grid = { modules: {
        get(id) {
            if (id === 'core.users') return { api: {
                getCurrentUser: () => ({ publicKey: visitor })
            } };
            if (id === 'core.spaces') return { api: {
                getActiveLayer: () => -2,
                getContext: () => ({ type: 'visiting', owner: OWNER, targetLayer: LAYER })
            } };
            return null;
        },
        emit() {}
    } };
    module.manager = new PermissionManager(module.grid);
    module.remotePermissions = new Map();
    module.remoteSessionPermissions = new Map();

    assert.equal(PermissionsModule.api.recordRemoteAccess.call(
        module, OWNER, LAYER, PermissionLevel.VIEWER
    ), true);
    assert.equal(PermissionsModule.api.getLevel.call(
        module, visitor, LAYER, { ownerPublicKey: OWNER }
    ), PermissionLevel.VIEWER);
    assert.equal(PermissionsModule.api.canVisitLayer.call(module, OWNER, LAYER), true);
    assert.equal(PermissionsModule.api.can.call(module, 'entity:modify', {
        layerId: -2,
        targetOwnerId: visitor
    }), true, 'session Viewers can modify their own visiting-layer entities');
    assert.equal(PermissionsModule.api.can.call(module, 'entity:spawn', {
        layerId: -2
    }), false, 'session Viewers cannot spawn without an explicit Editor grant');
    assert.equal(module.remotePermissions.size, 0, 'visibility access is not persisted as a grant');

    module.remotePermissions.set(OWNER, { [LAYER]: PermissionLevel.ADMIN });
    assert.equal(PermissionsModule.api.getLevel.call(
        module, visitor, LAYER, { ownerPublicKey: OWNER }
    ), PermissionLevel.VIEWER, 'the signed response overrides a stale durable grant');
    assert.equal(PermissionsModule.api.can.call(module, 'entity:spawn', {
        layerId: -2
    }), false, 'a stale Admin grant cannot over-enable the active visit');

    module.remotePermissions.set(OWNER, { [LAYER]: PermissionLevel.NONE });
    assert.equal(PermissionsModule.api.canVisitLayer.call(module, OWNER, LAYER), true,
        'the signed response overrides a stale durable revoke');
});

test('cleared remote permission updates remove durable overrides and keep effective access', async () => {
    let permissionUpdateHandler = null;
    const saves = [];
    const moduleMap = new Map();
    const module = Object.create(PermissionsModule);
    module.remotePermissions = new Map([[OWNER, { [LAYER]: PermissionLevel.NONE }]]);
    module.remoteSessionPermissions = new Map([[OWNER, { [LAYER]: PermissionLevel.NONE }]]);
    module.grid = { modules: {
        get: (id) => moduleMap.get(id) || null,
        emit() {}
    } };
    moduleMap.set('core.network', { api: {
        on(event, handler) {
            if (event === 'permission-update') permissionUpdateHandler = handler;
        },
        getPeerById: () => ({ publicKey: OWNER })
    } });
    moduleMap.set('core.storage', { api: {
        saveFile: async (filename, value) => saves.push({ filename, value })
    } });

    module._setupNetworkListeners();
    permissionUpdateHandler({
        fromPeerId: 'owner-peer',
        ownerPublicKey: OWNER,
        layerId: LAYER,
        level: PermissionLevel.VIEWER,
        clear: true
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(module.remotePermissions.has(OWNER), false,
        'Use default removes the stale persisted explicit rule');
    assert.equal(module.remoteSessionPermissions.get(OWNER)[LAYER], PermissionLevel.VIEWER,
        'the owner-computed default remains authoritative for this session');
    assert.deepEqual(saves.at(-1)?.value, { owners: {} });
});

test('fresh profiles skip the optional remote-permissions read when no file exists', async () => {
    let reads = 0;
    const module = Object.create(PermissionsModule);
    module.grid = { modules: { get: () => ({ api: {
        listFiles: async () => ['space_home.json'],
        readFile: async () => { reads += 1; return null; }
    } }) } };
    module.remotePermissions = new Map();

    await module._loadRemotePermissions();

    assert.equal(reads, 0);
    assert.equal(module.remotePermissions.size, 0);
});

test('layer request responses carry the owner-computed access level', async () => {
    const responses = [];
    const moduleMap = new Map();
    const grid = { modules: {
        get: (id) => moduleMap.get(id) || null,
        emit() {}
    } };
    moduleMap.set('core.users', { api: { getCurrentUser: () => ({ publicKey: OWNER }) } });
    moduleMap.set('core.network', { api: {
        getPeerById: () => ({ id: 'friend-peer', publicKey: FRIEND }),
        sendSignedToPeer: async (peerId, type, payload) => responses.push({ peerId, type, payload })
    } });
    moduleMap.set('core.permissions', { api: {
        canUserVisitLayer: () => true,
        getLevel: () => PermissionLevel.VIEWER
    } });

    const manager = new SpaceManager(grid);
    manager.layerEntities.set(LAYER, new Set());
    manager.layerInfo.set(LAYER, { id: LAYER, owner: OWNER, name: 'Friends Layer' });
    manager._snapshotLayer = () => ({ version: 1, entities: [] });
    manager._getWorldRevision = () => 7;
    await manager._onLayerRequest({
        requestId: 'request-1',
        ownerPublicKey: OWNER,
        layerId: LAYER,
        fromPeerId: 'friend-peer'
    });

    assert.equal(responses.length, 1);
    assert.equal(responses[0].payload.denied, false);
    assert.equal(responses[0].payload.accessLevel, PermissionLevel.VIEWER);
    assert.equal(responses[0].payload.worldRevision, 7);
});

test('access-policy revalidation ejects only unauthorized colocated visitors', () => {
    const sent = [];
    const moduleMap = new Map();
    const grid = { modules: {
        get: (id) => moduleMap.get(id) || null,
        emit() {}
    } };
    moduleMap.set('core.users', { api: { getCurrentUser: () => ({ publicKey: OWNER }) } });
    moduleMap.set('core.permissions', { api: {
        can: () => true,
        canUserVisitLayer: (publicKey) => publicKey === FRIEND
    } });
    moduleMap.set('core.presence', { api: { getRemotePresences: () => [
        { publicKey: FRIEND, activity: { context: 'visiting', owner: OWNER, layerId: LAYER } },
        { publicKey: STRANGER, activity: { context: 'visiting', owner: OWNER, layerId: LAYER } },
        { publicKey: 'elsewhere', activity: { context: 'plaza', layerId: -1 } }
    ] } });
    moduleMap.set('core.network', { api: {
        sendToPublicKey(publicKey, payload) {
            sent.push({ publicKey, payload });
            return true;
        }
    } });

    const manager = new SpaceManager(grid);
    assert.deepEqual(manager.revalidateVisitors(LAYER), [STRANGER]);
    assert.deepEqual(sent.map(({ publicKey }) => publicKey), [STRANGER]);
    assert.equal(sent[0].payload.type, 'layer-kick');
});


test('layer discovery follows private, friends, public and explicit access changes', async () => {
    const { grid, friends } = createPermissionHarness();
    const permissions = new PermissionManager(grid);
    await permissions.init();
    const originalGet = grid.modules.get;
    grid.modules.get = (id) => id === 'core.permissions' ? { api: permissions } : originalGet(id);
    const spaces = new SpaceManager(grid);
    spaces.listLayers = () => [
        { id: 2, name: 'Private Lab', owner: OWNER },
        { id: 3, name: 'Friends Room', owner: OWNER },
        { id: 4, name: 'Public Gallery', owner: OWNER }
    ];
    permissions.setLayerVisibility(3, LayerVisibility.FRIENDS);
    permissions.setLayerVisibility(4, LayerVisibility.PUBLIC);
    const names = (key) => spaces._networkLayerCatalogFor(key).map(layer => layer.name);
    assert.deepEqual(names(STRANGER), ['Public Gallery']);
    assert.deepEqual(names(FRIEND), ['Friends Room', 'Public Gallery']);
    assert.deepEqual(names(OWNER), ['Private Lab', 'Friends Room', 'Public Gallery']);
    permissions.grant(FRIEND, PermissionLevel.VIEWER, 2);
    assert.deepEqual(names(FRIEND), ['Private Lab', 'Friends Room', 'Public Gallery']);
    permissions.revoke(FRIEND, 2);
    friends.delete(FRIEND);
    assert.deepEqual(names(FRIEND), ['Public Gallery']);
    permissions.setLayerVisibility(4, LayerVisibility.PRIVATE);
    assert.deepEqual(names(FRIEND), []);
    assert.deepEqual(names(STRANGER), []);
});
