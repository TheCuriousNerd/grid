// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_CAMERA_FOV,
    MIN_CAMERA_FOV,
    MAX_CAMERA_FOV,
    normalizeCameraFov
} from '../src/modules/core/scene/index.js';

test('normalizeCameraFov preserves and rounds values in range', () => {
    assert.equal(normalizeCameraFov(90), 90);
    assert.equal(normalizeCameraFov('82.6'), 83);
});

test('normalizeCameraFov clamps values to the supported range', () => {
    assert.equal(normalizeCameraFov(-20), MIN_CAMERA_FOV);
    assert.equal(normalizeCameraFov(200), MAX_CAMERA_FOV);
});

test('normalizeCameraFov uses a safe fallback for missing or invalid values', () => {
    assert.equal(normalizeCameraFov(undefined), DEFAULT_CAMERA_FOV);
    assert.equal(normalizeCameraFov(''), DEFAULT_CAMERA_FOV);
    assert.equal(normalizeCameraFov('wide', 90), 90);
});
