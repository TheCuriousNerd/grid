import assert from 'node:assert/strict';
import test from 'node:test';
import { backgroundTickInterval } from '../src/core/backgroundCadence.js';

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
