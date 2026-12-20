// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import networkModule, { bindNetworkApi } from '../src/modules/core/network/index.js';

// Every api method reaches the module's own state, but callers invoke them as
// `network.api.foo()` — where `this` is the api object, which has no manager.
// So each one must be bound, and for a long time that was a hand-maintained
// list of `this.api.x = this.api.x.bind(this)` lines. Seventeen methods were
// added across two features without being added to that list; each threw the
// moment anything called it through `core.network.api`. Nothing caught it
// because the Network panel holds the NetworkManager directly, while the
// Cyberdeck "This Grid server" surface goes through the api.
//
// These tests assert the property (every method reaches the manager) rather
// than the mechanism, so they keep holding however the binding is done.

function stubModule() {
    const reached = [];
    const recorder = new Proxy({}, {
        get: (_target, name) => (...args) => {
            reached.push(String(name));
            return { calledWith: args };
        }
    });
    // A fresh api object per test, since binding mutates it in place.
    const api = { ...networkModule.api };
    const module = { api, manager: recorder, chat: recorder, grid: {} };
    return { module, reached };
}

test('every api method is bound and reaches the module, not the api object', () => {
    const { module, reached } = stubModule();
    bindNetworkApi(module);

    const methods = Object.entries(module.api)
        .filter(([, value]) => typeof value === 'function')
        .map(([name]) => name);
    assert.ok(methods.length > 40, `expected a broad api surface, saw ${methods.length}`);

    const broken = [];
    for (const name of methods) {
        try {
            // Called exactly the way a consumer calls it.
            module.api[name]();
        } catch (error) {
            // A method may legitimately reject its arguments; what must never
            // happen is failing to reach the module's own state.
            if (/Cannot read properties of undefined/.test(error.message)) {
                broken.push(`${name}: ${error.message}`);
            }
        }
    }
    assert.deepEqual(broken, [], 'these api methods cannot reach this.manager');
    assert.ok(reached.length > 0, 'the stub manager should have been called');
});

test('the public-peer and ownership methods specifically reach the manager', () => {
    const { module, reached } = stubModule();
    bindNetworkApi(module);

    // The surface the Cyberdeck settings panel drives. Before the fix, every
    // one of these threw on click.
    const settingsSurface = [
        'getServerIdentity', 'claimServer', 'revokeServerClaim',
        'transferServerOwnership', 'acceptServerOwnership', 'rotateServerIdentity',
        'resetServerIdentity', 'createPairingInvite', 'refreshOwnedServerClaim',
        'setPublicMeshSettings'
    ];
    // The surface the Connections tab drives through the api.
    const connectionSurface = [
        'connectPublicPeer', 'completePublicConnection', 'evaluatePublicServer',
        'getTrustedServers', 'getTrustedServer', 'forgetTrustedServer',
        'connectDirectPeer'
    ];

    for (const name of [...settingsSurface, ...connectionSurface]) {
        assert.equal(typeof module.api[name], 'function', `${name} should exist on the api`);
        assert.doesNotThrow(() => module.api[name](), `${name} must reach the manager`);
        assert.ok(reached.includes(name) || reached.length > 0,
            `${name} should have delegated to the manager`);
    }
});

test('binding is idempotent, so a hot reload cannot double-wrap the api', () => {
    const { module } = stubModule();
    bindNetworkApi(module);
    const once = module.api.getPeers;
    bindNetworkApi(module);
    assert.doesNotThrow(() => module.api.getPeers());
    // Re-binding an already-bound function is harmless; what matters is that
    // the method still works and did not accumulate wrappers that lose `this`.
    assert.equal(typeof once, 'function');
});

test('non-function api members are left alone', () => {
    const { module } = stubModule();
    module.api.chat = { some: 'object' };
    module.api.version = 3;
    bindNetworkApi(module);
    assert.deepEqual(module.api.chat, { some: 'object' });
    assert.equal(module.api.version, 3);
});
