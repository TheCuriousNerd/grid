// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { composeMovementInput, projectMovementInput } from '../src/core/movementInput.js';

const NORTH = { x: 0, z: -1 };
const deg = (value) => value * Math.PI / 180;
const length = (v) => Math.hypot(v.x, v.y, v.z);
const close = (actual, expected, message, epsilon = 1e-9) =>
    assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: ${actual} vs ${expected}`);

function project(keys, { pitch = 0, cameraDirected = false, forward = NORTH, moveAxis = null } = {}) {
    const movement = composeMovementInput({ keys, moveAxis, allowVertical: true });
    return projectMovementInput({ movement, forward, pitch, cameraDirected });
}

test('level projection keeps the existing forward/right/up basis', () => {
    for (const cameraDirected of [false, true]) {
        const forward = project({ forward: true }, { cameraDirected });
        assert.deepEqual([forward.x, forward.y, forward.z].map(v => v + 0), [0, 0, -1]);
        const right = project({ right: true }, { cameraDirected });
        close(right.x, 1, 'right strafes +X while facing -Z');
        close(right.z, 0, 'right strafe stays lateral');
        const up = project({ up: true }, { cameraDirected });
        assert.deepEqual(up, { x: 0, y: 1, z: 0 });
    }
});

test('the default ignores view pitch so forward/backward stay level', () => {
    for (const pitch of [deg(-80), deg(-30), deg(30), deg(80)]) {
        for (const key of ['forward', 'backward']) {
            const wish = project({ [key]: true }, { pitch });
            close(wish.y, 0, `${key} at pitch ${pitch}`);
            close(length(wish), 1, 'full level speed');
        }
    }
});

test('camera-directed forward climbs or descends toward the view and backward reverses it', () => {
    const pitch = deg(30);
    const up = project({ forward: true }, { pitch, cameraDirected: true });
    close(up.y, Math.sin(pitch), 'looking up climbs');
    close(up.z, -Math.cos(pitch), 'and still travels forward');
    close(length(up), 1, 'unit speed along the view');
    const back = project({ backward: true }, { pitch, cameraDirected: true });
    close(back.y, -Math.sin(pitch), 'backward reverses the climb');
    close(back.z, Math.cos(pitch), 'and travels back');
    const down = project({ forward: true }, { pitch: -pitch, cameraDirected: true });
    close(down.y, -Math.sin(pitch), 'looking down descends');
});

test('camera-directed strafing stays level and unit length at any pitch', () => {
    for (const pitch of [deg(-89.5), deg(-45), deg(45), deg(89.5)]) {
        const wish = project({ left: true }, { pitch, cameraDirected: true });
        close(wish.y, 0, `strafe stays level at ${pitch}`);
        close(length(wish), 1, 'strafe keeps full speed');
    }
});

test('combined directions never exceed the level throttle', () => {
    const combos = [
        { forward: true, up: true },
        { forward: true, down: true },
        { forward: true, right: true },
        { forward: true, right: true, up: true },
        { backward: true, left: true, down: true }
    ];
    for (const pitch of [deg(-89.5), deg(-60), deg(-20), 0, deg(20), deg(60), deg(89.5)]) {
        for (const keys of combos) {
            const level = project(keys);
            const tilted = project(keys, { pitch, cameraDirected: true });
            assert.ok(length(tilted) <= length(level) + 1e-9,
                `${JSON.stringify(keys)} at ${pitch}: ${length(tilted)} > ${length(level)}`);
        }
    }
    // Forward while looking up plus ascend points mostly up, at the capped speed.
    const climb = project({ forward: true, up: true }, { pitch: deg(45), cameraDirected: true });
    close(length(climb), 1, 'forward+ascend is capped to full throttle');
    assert.ok(climb.y > 0.9, 'and mostly upward');
});

test('a partial analog stick keeps its throttle in camera-directed flight', () => {
    const wish = project({}, { moveAxis: { x: 0, y: 0.4 }, pitch: deg(40), cameraDirected: true });
    close(length(wish), 0.4, 'partial stick speed preserved');
    close(wish.y, 0.4 * Math.sin(deg(40)), 'stick forward follows view pitch');
    const diagonal = project({}, { moveAxis: { x: 0.6, y: 0.6 }, pitch: deg(70), cameraDirected: true });
    close(length(diagonal), Math.hypot(0.6, 0.6), 'diagonal stick speed preserved');
});

test('near-vertical views stay predictable', () => {
    const pitch = deg(89.5);
    const forward = project({ forward: true }, { pitch, cameraDirected: true, forward: { x: 1e-4, z: -1e-4 } });
    close(length(forward), 1, 'speed is unchanged near the pole');
    assert.ok(forward.y > 0.999, 'looking straight up flies up');
    close(Math.atan2(forward.x, -forward.z), Math.PI / 4, 'retains the tiny level heading direction', 1e-9);
    const strafe = project({ right: true }, { pitch, cameraDirected: true, forward: { x: 1e-4, z: -1e-4 } });
    close(strafe.y, 0, 'strafe stays level near the pole');
    close(length(strafe), 1, 'strafe keeps full speed near the pole');
    const fallback = projectMovementInput({
        movement: { x: 0, y: 1, vertical: 0 }, forward: { x: 0, z: 0 }, pitch: Math.PI, cameraDirected: true
    });
    assert.ok(Object.values(fallback).every(Number.isFinite), 'degenerate heading and pitch stay finite');
    close(length(fallback), 1, 'clamped pitch still moves at full speed');
});
