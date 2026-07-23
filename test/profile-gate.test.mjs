import assert from 'node:assert/strict';
import test from 'node:test';

import { ProfileGate } from '../src/profiles/ProfileGate.js';

function makeGate() {
    return new ProfileGate(null, {});
}

function makeButton(label) {
    return { textContent: label, disabled: false, isConnected: true };
}

async function withinMs(promise, ms, label) {
    let timer;
    const guard = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
    });
    try {
        return await Promise.race([promise, guard]);
    } finally {
        clearTimeout(timer);
    }
}

test('profile actions do not hang when requestAnimationFrame never fires (hidden tab)', async () => {
    const rafCallbacks = [];
    globalThis.requestAnimationFrame = (callback) => {
        rafCallbacks.push(callback);
        return rafCallbacks.length;
    };
    try {
        const gate = makeGate();
        const button = makeButton('Unlock Profile');
        const status = { textContent: 'stale error' };
        let ran = false;

        const pending = gate._run(button, status, 'Unlocking…', async () => { ran = true; });
        assert.equal(button.disabled, true);
        assert.equal(button.textContent, 'Unlocking…');
        assert.equal(status.textContent, '');

        await withinMs(pending, 2000, 'profile action');
        assert.equal(ran, true);
        assert.equal(rafCallbacks.length, 1);
        assert.equal(button.disabled, false);
        assert.equal(button.textContent, 'Unlock Profile');
        assert.equal(gate._busy, false);
    } finally {
        delete globalThis.requestAnimationFrame;
    }
});

test('_nextPaint resolves from the animation frame without waiting for the timeout', async () => {
    globalThis.requestAnimationFrame = (callback) => {
        setTimeout(callback, 0);
        return 1;
    };
    try {
        await withinMs(makeGate()._nextPaint(5000), 2000, '_nextPaint');
    } finally {
        delete globalThis.requestAnimationFrame;
    }
});

test('profile actions complete and surface errors without a requestAnimationFrame global', async () => {
    assert.equal(globalThis.requestAnimationFrame, undefined);
    const gate = makeGate();
    const button = makeButton('Unlock Profile');
    const status = { textContent: '' };

    await withinMs(gate._run(button, status, 'Unlocking…', async () => {
        throw new Error('Wrong password');
    }), 2000, 'profile action');

    assert.equal(status.textContent, 'Wrong password');
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, 'Unlock Profile');
    assert.equal(gate._busy, false);
});
