// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import CoreScene from '../src/modules/core/scene/index.js';
import {
    beginRendererInfoFrame,
    effectiveShadowQuality,
    endRendererInfoFrame,
    normalizeRenderQuality,
    normalizeShadowQuality,
    RenderQualityManager
} from '../src/modules/core/scene/RenderQualityManager.js';

function sampleUntilChange(manager, delta, limit = 1000, options = {}) {
    for (let index = 0; index < limit; index++) {
        if (manager.sampleFrame(delta, options)) return index + 1;
    }
    return 0;
}

test('render quality modes resolve bounded pixel ratios and local shadow defaults', () => {
    const manager = new RenderQualityManager({ devicePixelRatio: 2 });
    assert.equal(manager.getStatus().pixelRatio, 1.5);
    assert.equal(manager.getStatus().effectiveShadowQuality, 'medium');

    manager.setRenderQuality('quality');
    assert.equal(manager.getStatus().pixelRatio, 2);
    assert.equal(manager.getStatus().effectiveShadowQuality, 'high');

    manager.setRenderQuality('balanced');
    assert.equal(manager.getStatus().pixelRatio, 1.5);
    assert.equal(manager.getStatus().effectiveShadowQuality, 'medium');

    manager.setRenderQuality('performance');
    assert.equal(manager.getStatus().pixelRatio, 1);
    assert.equal(manager.getStatus().effectiveShadowQuality, 'off');

    manager.setShadowQuality('low');
    assert.equal(manager.getStatus().effectiveShadowQuality, 'low');
    assert.equal(manager.getStatus().shadowsEnabled, true);
    manager.setShadowQuality('off');
    assert.equal(manager.getStatus().shadowsEnabled, false);
});

test('invalid quality settings fail closed to stable defaults', () => {
    assert.equal(normalizeRenderQuality('cinematic'), 'auto');
    assert.equal(normalizeShadowQuality('ultra'), 'auto');
    assert.equal(effectiveShadowQuality('performance', 'auto'), 'off');
    assert.equal(effectiveShadowQuality('performance', 'high'), 'high');

    const manager = new RenderQualityManager({
        renderQuality: 'invalid',
        shadowQuality: 'invalid',
        devicePixelRatio: 99
    });
    assert.equal(manager.getStatus().renderQuality, 'auto');
    assert.equal(manager.getStatus().devicePixelRatio, 4);
    assert.equal(manager.getStatus().pixelRatio, 1.5);
});

test('Auto steps down after sustained slow frames and recovers more cautiously', () => {
    const manager = new RenderQualityManager({ devicePixelRatio: 2 });
    const initial = manager.getStatus().pixelRatio;

    assert.ok(sampleUntilChange(manager, 1 / 40) > 0, 'sustained 40 FPS lowers resolution');
    assert.equal(manager.getStatus().pixelRatio, initial - 0.25);
    assert.ok(manager.getStatus().averageFrameMs > 20);

    // The post-change cooldown plus the longer fast-frame streak keeps Auto
    // from oscillating when a single cheaper frame follows a resize.
    assert.equal(sampleUntilChange(manager, 1 / 60, 180), 0);
    assert.ok(sampleUntilChange(manager, 1 / 60, 200) > 0, 'stable 60 FPS eventually recovers');
    assert.equal(manager.getStatus().pixelRatio, initial);
});

test('Auto ignores isolated hitches, hidden/XR samples, and preserves its reload state', () => {
    const manager = new RenderQualityManager({ devicePixelRatio: 2 });
    manager.sampleFrame(0.08);
    for (let index = 0; index < 120; index++) manager.sampleFrame(1 / 60);
    assert.equal(manager.getStatus().pixelRatio, 1.5, 'one hitch does not lower resolution');

    for (let index = 0; index < 120; index++) {
        manager.sampleFrame(1 / 30, { suspended: true });
    }
    assert.equal(manager.getStatus().pixelRatio, 1.5, 'suspended frames do not tune quality');

    assert.ok(sampleUntilChange(manager, 1 / 40) > 0);
    const restored = new RenderQualityManager({
        devicePixelRatio: 2,
        previousState: manager.getRetainedState()
    });
    assert.equal(restored.getStatus().pixelRatio, manager.getStatus().pixelRatio);

    const severelyOverloaded = new RenderQualityManager({ devicePixelRatio: 2 });
    assert.ok(
        sampleUntilChange(severelyOverloaded, 0.125, 10) > 0,
        'sustained frames slower than 100 ms still lower resolution'
    );
});

test('renderer info frames aggregate passes and restore Three auto-reset behavior', () => {
    const info = {
        autoReset: true,
        render: { calls: 9, triangles: 90, points: 3, lines: 4 },
        memory: { geometries: 7, textures: 8 },
        reset() {
            this.render.calls = 0;
            this.render.triangles = 0;
            this.render.points = 0;
            this.render.lines = 0;
        }
    };
    const frame = beginRendererInfoFrame({ info });
    assert.equal(info.autoReset, false);
    assert.equal(info.render.calls, 0);

    // Stand in for the world, shadow, and post-process renderer calls.
    info.render.calls += 12;
    info.render.triangles += 250_000;
    info.render.points += 500;
    info.render.lines += 20;
    const metrics = endRendererInfoFrame(frame);

    assert.deepEqual(metrics, {
        calls: 12,
        triangles: 250_000,
        points: 500,
        lines: 20,
        geometries: 7,
        textures: 8
    });
    assert.equal(info.autoReset, true);
});

test('scene application resizes every render target, recompiles shadows, and defers for XR', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 1440, innerHeight: 900 };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const calls = [];
    const events = [];
    const material = { needsUpdate: false };
    const scene = Object.create(CoreScene);
    scene.grid = { modules: { emit: (event, payload) => events.push({ event, payload }) } };
    scene.scene = { traverse: (visitor) => visitor({ material }) };
    scene.renderer = {
        xr: { isPresenting: false },
        shadowMap: { enabled: true, type: THREE.PCFSoftShadowMap, needsUpdate: false },
        setPixelRatio: (value) => calls.push(['pixel-ratio', value]),
        setSize: (width, height) => calls.push(['renderer-size', width, height])
    };
    scene.postProcessManager = {
        setSize: (width, height, ratio) => calls.push(['post-size', width, height, ratio])
    };
    scene.renderQualityManager = new RenderQualityManager({ devicePixelRatio: 2 });
    scene._appliedRenderPixelRatio = null;
    scene._appliedShadowQuality = null;
    scene._renderQualityPending = false;

    const initial = scene._applyRenderQuality('initial');
    assert.equal(initial.pixelRatio, 1.5);
    assert.deepEqual(calls, [
        ['pixel-ratio', 1.5],
        ['renderer-size', 1440, 900],
        ['post-size', 1440, 900, 1.5]
    ]);
    assert.equal(scene.renderer.shadowMap.enabled, true);
    assert.equal(scene.renderer.shadowMap.type, THREE.PCFShadowMap);
    assert.equal(material.needsUpdate, true);
    assert.equal(events.at(-1).event, 'render:quality-changed');

    calls.length = 0;
    material.needsUpdate = false;
    scene.renderer.xr.isPresenting = true;
    scene.renderQualityManager.setRenderQuality('performance');
    const deferred = scene._applyRenderQuality('render-quality');
    assert.equal(deferred.pending, true);
    assert.deepEqual(calls, []);
    assert.equal(scene.renderer.shadowMap.enabled, true, 'XR keeps the applied shadow mode stable');
    const pendingStatus = CoreScene.api.getPerformanceStatus.call(scene);
    assert.equal(pendingStatus.desiredEffectiveShadowQuality, 'off');
    assert.equal(pendingStatus.effectiveShadowQuality, 'medium');
    assert.equal(pendingStatus.effectiveShadowQualityLabel, 'Medium');
    assert.equal(pendingStatus.appliedShadowQuality, 'medium');
    assert.equal(pendingStatus.shadowsEnabled, true);

    scene.renderer.xr.isPresenting = false;
    const applied = scene._applyRenderQuality('webxr-ended');
    assert.equal(applied.pending, false);
    assert.equal(applied.pixelRatio, 1);
    assert.equal(scene.renderer.shadowMap.enabled, false);
    assert.equal(material.needsUpdate, true);
    const appliedStatus = CoreScene.api.getPerformanceStatus.call(scene);
    assert.equal(appliedStatus.desiredEffectiveShadowQuality, 'off');
    assert.equal(appliedStatus.effectiveShadowQuality, 'off');
    assert.equal(appliedStatus.appliedShadowQuality, 'off');
    assert.equal(appliedStatus.shadowsEnabled, false);
    assert.deepEqual(calls, [
        ['pixel-ratio', 1],
        ['renderer-size', 1440, 900],
        ['post-size', 1440, 900, 1]
    ]);
});
