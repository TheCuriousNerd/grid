// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    createSpaceCameraEffectsComponentDefinition,
    SpaceCameraEffectsComponentRuntime
} from '../src/modules/core/components/builtins/SpaceCameraEffectsComponent.js';
import { MAX_CUSTOM_FRAGMENT_BODY_BYTES } from '../src/modules/core/scene/PostProcessManager.js';

test('Camera Effects is a single space component with presets and capped custom GLSL', () => {
    const definition = createSpaceCameraEffectsComponentDefinition();
    assert.equal(definition.type, 'space-camera-effects');
    assert.equal(definition.version, 1);
    assert.deepEqual(definition.targets, ['space']);
    assert.equal(definition.allowMultiple, false);
    assert.equal(definition.defaultProperties.preset, 'vignette');
    assert.equal(definition.propertySchema.fragmentBody.editor, 'textarea');
    assert.equal(definition.propertySchema.fragmentBody.maxLength, MAX_CUSTOM_FRAGMENT_BODY_BYTES);
    assert.ok(definition.propertySchema.preset.options.some(({ value }) => value === 'custom'));

    assert.deepEqual(definition.validate({
        properties: { preset: 'custom', fragmentBody: 'color.rgb *= 0.5;' }
    }), []);
    assert.match(definition.validate({
        properties: { preset: 'custom', fragmentBody: '' }
    })[0].message, /requires fragment statements/);
    assert.match(definition.validate({
        properties: { preset: 'custom', fragmentBody: '#define BAD 1' }
    })[0].message, /Preprocessor directives/);
    assert.match(definition.validate({
        properties: { preset: 'custom', fragmentBody: 'void main() {}' }
    })[0].message, /not a second main/);
    for (const fragmentBody of [
        'for (int i = 0; i < 2; i++) { color.rgb *= 0.5; }',
        'while (color.r > 0.0) { color.r -= 0.1; }',
        'do { color.b *= 0.5; } while (color.b > 0.0);'
    ]) {
        assert.match(definition.validate({
            properties: { preset: 'custom', fragmentBody }
        })[0].message, /cannot contain loops/);
    }
    for (const [fragmentBody, message] of [
        ['return;', /cannot return/],
        ['discard;', /cannot discard/],
        ['gl_FragColor = color;', /framebuffer output/],
        ['gl_FragDepth = 0.5;', /framebuffer output/],
        ['gl_FragDepthEXT = 0.5;', /framebuffer output/],
        ['gl_FragData[0] = color;', /framebuffer output/],
        ['gl_SampleMask[0] = 0;', /framebuffer output/],
        ['} color.rgb *= 0.5;', /cannot close/],
        ['if (color.r > 0.0) { color.r *= 0.5;', /balanced braces/]
    ]) {
        assert.match(definition.validate({
            properties: { preset: 'custom', fragmentBody }
        })[0].message, message);
    }
    assert.deepEqual(definition.validate({
        properties: {
            preset: 'custom',
            fragmentBody: '/* for while do */\ncolor.rgb *= 0.5;'
        }
    }), []);

    // The registry's ordinary string validation does not enforce byte length;
    // this specifically catches multi-byte source that fits the DOM maxLength.
    const oversizedUtf8 = 'é'.repeat((MAX_CUSTOM_FRAGMENT_BODY_BYTES / 2) + 1);
    assert.ok(oversizedUtf8.length < MAX_CUSTOM_FRAGMENT_BODY_BYTES);
    assert.match(definition.validate({
        properties: { preset: 'custom', fragmentBody: oversizedUtf8 }
    })[0].message, /at most/);
});

test('Camera Effects runtime applies updates with one token and resets on destroy', () => {
    const component = {
        properties: {
            preset: 'vignette',
            intensity: 0.35,
            fragmentBody: 'color.rgb = 1.0 - color.rgb;'
        }
    };
    const applications = [];
    const resets = [];
    const statuses = [];
    const scene = { api: {
        applyCameraEffects(ownerToken, config, options) {
            applications.push({ ownerToken, config });
            options.onStatus('ready', '');
            return true;
        },
        resetCameraEffects(ownerToken) {
            resets.push(ownerToken);
            return true;
        },
        getCameraEffectsStatus() {
            return { enabled: true, active: true, preset: component.properties.preset, error: '' };
        }
    } };
    const runtime = new SpaceCameraEffectsComponentRuntime({
        target: { kind: 'space', id: '4' },
        getComponent: () => component,
        setStatus: (state, message) => statuses.push({ state, message }),
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } }
    });

    runtime.start();
    component.properties.preset = 'sepia';
    component.properties.intensity = 0.7;
    runtime.update();
    assert.equal(applications.length, 2);
    assert.equal(applications[0].ownerToken, applications[1].ownerToken);
    assert.deepEqual(applications[1].config, {
        preset: 'sepia',
        intensity: 0.7,
        fragmentBody: component.properties.fragmentBody
    });
    assert.deepEqual(statuses.at(-1), { state: 'ready', message: '' });

    runtime.destroy();
    runtime.destroy();
    assert.deepEqual(resets, [applications[0].ownerToken]);
});

test('Camera Effects runtime rejects object hosts and reports scene failures', () => {
    const objectRuntime = new SpaceCameraEffectsComponentRuntime({
        target: { kind: 'object', id: 'cube' },
        grid: { modules: { get: () => null } }
    });
    assert.throws(() => objectRuntime.start(), /requires a space host/);

    const failedRuntime = new SpaceCameraEffectsComponentRuntime({
        target: { kind: 'space', id: '0' },
        getComponent: () => ({ properties: { preset: 'custom', intensity: 1 } }),
        setStatus() {},
        grid: { modules: { get: () => ({ api: {
            applyCameraEffects: () => false,
            getCameraEffectsStatus: () => ({ error: 'fragment compile failed' })
        } }) } }
    });
    assert.throws(() => failedRuntime.start(), /fragment compile failed/);
});
