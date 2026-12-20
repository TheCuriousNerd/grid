// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyXRInputSource,
    didXRActionComplete,
    shouldStartXRGrab,
    shouldCommitXRGrab,
    summarizeXRInputSources
} from '../src/modules/core/webxr/XRInputModel.js';

test('Vision Pro transient pointers use select for gaze-and-pinch grabs', () => {
    const source = {
        targetRayMode: 'transient-pointer',
        targetRaySpace: {},
        gripSpace: {}
    };
    assert.equal(classifyXRInputSource(source), 'transient-pointer');
    assert.equal(shouldStartXRGrab('selectstart', source), true);
    assert.equal(shouldStartXRGrab('squeezestart', source), false);
});

test('tracked hands and controllers keep distinct grab semantics', () => {
    const hand = { targetRayMode: 'tracked-pointer', hand: new Map() };
    const controller = { targetRayMode: 'tracked-pointer', gripSpace: {} };

    assert.equal(classifyXRInputSource(hand), 'hand');
    assert.equal(shouldStartXRGrab('selectstart', hand), true);
    assert.equal(shouldStartXRGrab('squeezestart', hand), true);

    assert.equal(classifyXRInputSource(controller), 'controller');
    assert.equal(shouldStartXRGrab('selectstart', controller), false);
    assert.equal(shouldStartXRGrab('squeezestart', controller), true);
});

test('input summaries count ephemeral pointers separately from persistent hands', () => {
    const session = {
        inputSources: [
            { targetRayMode: 'transient-pointer' },
            { targetRayMode: 'tracked-pointer', hand: new Map() },
            { targetRayMode: 'tracked-pointer', gripSpace: {} },
            { targetRayMode: 'gaze' }
        ]
    };
    assert.deepEqual(summarizeXRInputSources(session), {
        total: 4,
        hands: 1,
        controllers: 1,
        transientPointers: 1,
        other: 1
    });
});

test('a moved gaze pinch commits only after the successful select event', () => {
    const state = {
        trigger: 'select',
        moved: true,
        selectCompleted: false
    };
    assert.equal(didXRActionComplete(state.trigger, state), false);
    assert.equal(shouldCommitXRGrab(state), false);

    state.selectCompleted = true;
    assert.equal(didXRActionComplete(state.trigger, state), true);
    assert.equal(shouldCommitXRGrab(state), true);
});

test('a moved controller grip commits only after the successful squeeze event', () => {
    const state = {
        trigger: 'squeeze',
        moved: true,
        squeezeCompleted: false
    };
    assert.equal(didXRActionComplete(state.trigger, state), false);
    assert.equal(shouldCommitXRGrab(state), false);

    state.squeezeCompleted = true;
    assert.equal(didXRActionComplete(state.trigger, state), true);
    assert.equal(shouldCommitXRGrab(state), true);
});

test('completed taps activate without creating a transform commit', () => {
    assert.equal(shouldCommitXRGrab({
        trigger: 'select',
        moved: false,
        selectCompleted: true
    }), false);
});
