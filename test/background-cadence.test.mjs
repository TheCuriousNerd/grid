// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { backgroundTickInterval } from '../src/core/backgroundCadence.js';
import { Engine } from '../src/core/Engine.js';

test('hidden broadcast runs at output cadence and ordinary hidden work returns to 10 Hz', () => {
    assert.equal(backgroundTickInterval({ hidden: true }), 100);
    assert.equal(backgroundTickInterval({ hidden: true, broadcast: { running: true, fps: 30 } }), 1000 / 30);
    assert.equal(backgroundTickInterval({ hidden: true, broadcast: { running: true, fps: 60 } }), 1000 / 60);
    assert.equal(backgroundTickInterval({ hidden: true, broadcast: { running: false, fps: 60 } }), 100);
    assert.equal(backgroundTickInterval({ broadcast: { running: true, fps: 60 } }), 100);
});

test('broadcast does not claim cadence from an immersive compositor and bounds invalid rates', () => {
    assert.equal(backgroundTickInterval({ hidden: true, externalDriver: true,
        broadcast: { running: true, fps: 60 } }), 100);
    for (const fps of [NaN, Infinity, -1, 10000]) {
        const interval = backgroundTickInterval({ hidden: true, broadcast: { running: true, fps } });
        assert.ok(interval >= 1000 / 60 && interval <= 100);
    }
});

test('the engine reads live broadcast state only for hidden windows without an external driver', t => {
    const originals = new Map(['document', 'Worker', 'requestAnimationFrame', 'cancelAnimationFrame']
        .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    const createURL = URL.createObjectURL;
    t.after(() => {
        for (const [key, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else delete globalThis[key];
        }
        URL.createObjectURL = createURL;
    });
    const document = { visibilityState: 'visible', addEventListener() {} };
    const messages = [];
    Object.defineProperty(globalThis, 'document', { configurable: true, value: document });
    Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {
        postMessage(message) { messages.push(message); }
    } });
    Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: () => 1 });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value() {} });
    URL.createObjectURL = () => 'blob:cadence-test';
    let lookups = 0, reads = 0;
    let broadcast = { running: true, fps: 30 };
    const engine = Object.assign(Object.create(Engine.prototype), {
        modules: {
            get(id) {
                assert.equal(id, 'core.scene'); lookups++;
                return { api: { getBroadcastState() { reads++; return broadcast; } } };
            }, update() {}, postUpdate() {}
        }
    });
    engine.animate();
    for (let frame = 0; frame < 10; frame++) engine._tick();
    assert.equal(lookups, 0, 'visible frames must not even resolve the scene API');
    assert.equal(reads, 0, 'visible frames do not clone broadcast camera metadata');
    document.visibilityState = 'hidden';
    engine._updateHiddenTickRate();
    assert.equal(reads, 1);
    assert.equal(engine._hiddenTickMs, 1000 / 30);
    broadcast = { running: true, fps: 60 };
    engine._tick();
    assert.equal(reads, 2, 'hidden cadence resolves the latest broadcast state');
    assert.equal(engine._hiddenTickMs, 1000 / 60);
    broadcast = { running: false, fps: 60 };
    engine._updateHiddenTickRate();
    assert.equal(engine._hiddenTickMs, 100);
    engine._frameDriver = {};
    engine._tick();
    assert.equal(reads, 3, 'an external compositor owns its cadence without a broadcast lookup');
    assert.equal(engine._hiddenTickMs, 100);
    document.visibilityState = 'visible';
    engine._frameDriver = null;
    engine._tick();
    assert.equal(reads, 3);
    assert.equal(messages.filter(message => message.action === 'interval').length, 3);
});
