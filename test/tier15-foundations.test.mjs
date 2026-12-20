// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { AudioEnvironment, AudioMixer } from '../src/modules/core/audio/AudioMixer.js';
import {
    RenderFeatureManager,
    indexRenderMaterialSlots,
    selectLODLevel,
    selectRenderMaterialSlots
} from '../src/modules/core/scene/RenderFeatureManager.js';
import {
    normalizeShaderAsset,
    PostProcessStack,
    ShaderAssetManager
} from '../src/modules/core/scene/ShaderAssetManager.js';
import {
    normalizeWorldUIDocument,
    renderWorldUIDocument
} from '../src/modules/core/components/WorldUIDocument.js';
import { normalizeVFXAsset, VFXRuntime } from '../src/modules/core/components/VFXSystem.js';
import {
    createDecalComponentDefinition,
    createLODGroupComponentDefinition,
    createMeshRendererComponentDefinition,
    createPostProcessStackComponentDefinition,
    createReflectionProbeComponentDefinition,
    createRenderVisibilityComponentDefinition,
    createVFXGraphComponentDefinition
} from '../src/modules/core/components/builtins/RenderingFamilyComponents.js';
import {
    createAudioMixerComponentDefinition,
    createAudioZoneComponentDefinition
} from '../src/modules/core/components/builtins/AudioEnvironmentComponent.js';
import { createWorldUIComponentDefinition } from '../src/modules/core/components/builtins/WorldUIComponent.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';

class MockElement {
    constructor(tagName) {
        this.tagName = tagName.toUpperCase();
        this.children = [];
        this.style = {};
        this.dataset = {};
        this.attributes = new Map();
        this.listeners = new Map();
        this.classList = { add() {} };
        this.value = '';
        this.textContent = '';
        this.removed = false;
    }
    appendChild(child) { this.children.push(child); return child; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    remove() { this.removed = true; }
    focus() { this.focused = true; }
}

const mockDocument = { createElement: (tag) => new MockElement(tag) };

test('AudioMixer enforces stable global and per-bus voice allocation', () => {
    const mixer = new AudioMixer({ limits: { maxVoices: 2, maxVoicesPerBus: 1 } });
    mixer.registerBus({ id: 'effects', voiceLimit: 1 });
    const low = mixer.registerSource({ id: 'low', bus: 'effects', priority: 1 });
    const high = mixer.registerSource({ id: 'high', bus: 'effects', priority: 10 });
    const music = mixer.registerSource({ id: 'music', priority: 5 });

    assert.equal(high.audible, true);
    assert.equal(low.audible, false);
    assert.equal(music.audible, true);
    assert.equal(mixer.getDiagnostics().voiceCount, 2);
    assert.ok(mixer.getDiagnostics().steals >= 1);

    high.stop();
    assert.equal(low.audible, true);
    mixer.registerSnapshot('quiet', { master: { gain: 0.25 }, effects: { gain: 0.5 } });
    assert.equal(mixer.applySnapshot('quiet', { fade: 0.2 }), true);
    assert.equal(mixer.getDiagnostics().buses.find((bus) => bus.id === 'master').gain, 0.25);

    low.destroy();
    high.destroy();
    music.destroy();
    assert.equal(mixer.destroy(), true);
    assert.equal(mixer.destroy(), false);
});

test('AudioEnvironment applies bounded occlusion and highest-priority zones', async () => {
    let queries = 0;
    const environment = new AudioEnvironment({
        limits: { maxOcclusionQueriesPerTick: 1 },
        query: () => { queries++; return [{ normal: { y: 1 } }]; }
    });
    environment.registerZone({ id: 'room', radius: 10, gain: 0.8, lowpass: 4000, priority: 1 });
    environment.registerZone({ id: 'cave', radius: 5, gain: 0.5, lowpass: 1200, priority: 2 });
    const applied = [];
    const sources = [0, 1].map((index) => ({
        id: `source-${index}`,
        position: { x: index, y: 0, z: 0 },
        handle: { id: `source-${index}`, setEnvironment: (value) => applied.push(value) }
    }));
    const result = await environment.evaluate(sources, { x: 0, y: 0, z: 0 });
    assert.equal(queries, 1);
    assert.equal(result[0].zoneId, 'cave');
    assert.equal(result[0].blocked, true);
    assert.equal(applied.length, 2);
    assert.equal(environment.getDiagnostics().droppedQueries, 1);
});

test('RenderFeatureManager allocates by priority and restores capacity on teardown', () => {
    const manager = new RenderFeatureManager({ limits: { drawCalls: 2, triangles: 100 } });
    const changes = [];
    const low = manager.register(Symbol('low'), {
        id: 'low', priority: 1, cost: { drawCalls: 2, triangles: 40 },
        apply: () => changes.push('low:on'), suspend: () => changes.push('low:off')
    });
    const high = manager.register(Symbol('high'), {
        id: 'high', priority: 10, cost: { drawCalls: 2, triangles: 40 },
        apply: () => changes.push('high:on'), suspend: () => changes.push('high:off')
    });
    assert.equal(high.getStatus().active, true);
    assert.equal(low.getStatus().active, false);
    high.destroy();
    assert.equal(low.getStatus().active, true);
    assert.ok(changes.includes('low:on'));
    manager.destroy();
});

test('material-slot ids and LOD selection remain stable', () => {
    const root = new THREE.Group();
    root.name = 'Root';
    const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(),
        [new THREE.MeshStandardMaterial({ name: 'Body' }), new THREE.MeshStandardMaterial({ name: 'Trim' })]
    );
    mesh.name = 'Model';
    root.add(mesh);
    const slots = indexRenderMaterialSlots(root);
    assert.equal(slots.length, 2);
    assert.notEqual(slots[0].id, slots[1].id);
    assert.deepEqual(selectRenderMaterialSlots(root, [{ name: 'Trim' }]).map((slot) => slot.label), ['Trim']);
    assert.equal(selectLODLevel([
        { id: 'near', distance: 0 },
        { id: 'far', distance: 20 }
    ], 25).id, 'far');
});

test('shader assets are bounded, content addressed, and post passes fail independently', async () => {
    const asset = normalizeShaderAsset({
        name: 'Tint',
        fragmentBody: 'color.rgb *= uTint;',
        uniforms: [{ name: 'uTint', type: 'color', default: '#ffffff' }],
        materialSlots: [{ name: 'Body' }]
    });
    assert.equal(asset.uniforms[0].name, 'uTint');
    assert.throws(() => normalizeShaderAsset({ fragmentBody: 'while (true) {}' }), /cannot contain loops/);

    const manager = new ShaderAssetManager({ compiler: async () => { throw new Error('compile failed'); } });
    const handle = await manager.register(asset);
    assert.match(handle.hash, /^[a-f0-9]{64}$/);
    assert.equal(await handle.compile({ owner: 'test' }), null);
    assert.equal(manager.get(handle.hash).status, 'error');

    const stack = new PostProcessStack();
    const owner = Symbol('space');
    const first = stack.register(owner, { id: 'first', order: 2, effect: 'bloom' });
    stack.register(owner, { id: 'second', order: 1, effect: 'outline', inputs: ['depth', 'normal'] });
    assert.deepEqual(stack.list().map((pass) => pass.id), ['second', 'first']);
    assert.equal('owner' in stack.list()[0], false);
    assert.equal('owner' in stack.diagnostics()[0], false);
    first.fail(new Error('bad pass'));
    assert.deepEqual(stack.list().map((pass) => pass.id), ['second']);
    assert.deepEqual(stack.requirements(), ['depth', 'normal']);
    handle.release();
});

test('World UI validates bounds, renders text without HTML, localizes, and rate limits events', () => {
    const documentModel = {
        version: 1,
        id: 'controls',
        localeNamespace: 'demo',
        root: {
            id: 'root', type: 'canvas', children: [
                { id: 'copy', type: 'text', text: { key: 'hello', fallback: '<b>Unsafe</b>' } },
                { id: 'go', type: 'button', text: 'Go', event: 'go' },
                { id: 'name', type: 'input', maxLength: 4, value: '' }
            ]
        }
    };
    const normalized = normalizeWorldUIDocument(documentModel);
    assert.equal(normalized.nodeCount, 4);
    assert.equal(normalizeWorldUIDocument(normalized).root.children[0].style.width, null,
        'normalization is idempotent and does not collapse auto-sized nodes');
    const events = [];
    let now = 10;
    const view = renderWorldUIDocument(documentModel, {
        document: mockDocument,
        localize: (key, fallback) => key === 'demo.hello' ? '<i>Translated</i>' : fallback,
        onEvent: (event) => events.push(event),
        now: () => now,
        limits: { maxEventsPerSecond: 1 }
    });
    assert.equal(view.nodes.get('copy').textContent, '<i>Translated</i>');
    assert.equal(view.nodes.get('copy').children.length, 0);
    view.nodes.get('go').listeners.get('click')();
    view.nodes.get('go').listeners.get('click')();
    assert.equal(events.length, 1);
    assert.equal(view.diagnostics.droppedEvents, 1);
    now += 1001;
    view.nodes.get('go').listeners.get('click')();
    assert.equal(events.length, 2);
    assert.equal(view.destroy(), true);
    assert.equal(view.destroy(), false);

    assert.throws(() => normalizeWorldUIDocument({
        root: { id: 'root', type: 'canvas', children: [
            { id: 'same', type: 'text' }, { id: 'same', type: 'button' }
        ] }
    }), /Duplicate/);
});

test('VFX assets simulate deterministically with modules, collisions, sub-emitters, and budgets', () => {
    const asset = normalizeVFXAsset({
        id: 'impact',
        fixedStep: 1 / 60,
        budgets: { particles: 16, spawnPerStep: 8, eventsPerStep: 8, ribbonSegments: 8 },
        emitters: [
            {
                id: 'main', rate: 60, lifetime: 0.1, maxParticles: 8,
                direction: { x: 0, y: -1, z: 0 },
                modules: [
                    { type: 'gravity', parameters: { y: -1 } },
                    { type: 'collision', parameters: { bounce: 0.5 } },
                    { type: 'sub-emitter', parameters: { trigger: 'collision', emitterId: 'child', count: 1 } }
                ]
            },
            { id: 'child', enabled: false, rate: 0, lifetime: 0.05, maxParticles: 8 }
        ]
    });
    const events = [];
    const runtime = new VFXRuntime(asset, {
        collision: ({ to }) => to.y <= 0 ? { hit: true, normal: { x: 0, y: 1, z: 0 } } : null,
        onEvent: (event) => events.push(event)
    });
    runtime.update(1 / 30, { position: { y: 0 } });
    const first = runtime.getSnapshot();
    assert.ok(first.particles.length <= 16);
    assert.ok(events.some((event) => event.type === 'collision'));
    assert.ok(first.diagnostics.emitters.find((entry) => entry.id === 'child').particles > 0);
    runtime.restart();
    runtime.update(1 / 30, { position: { y: 0 } });
    const second = runtime.getSnapshot();
    assert.deepEqual(
        first.particles.map(({ x, y, z, vx, vy, vz }) => ({ x, y, z, vx, vy, vz })),
        second.particles.map(({ x, y, z, vx, vy, vz }) => ({ x, y, z, vx, vy, vz }))
    );
    runtime.destroy();
});

test('Tier 15 component definitions register with bounded authored/runtime modes', () => {
    const registry = new ComponentRegistry();
    const creators = [
        createAudioMixerComponentDefinition,
        createAudioZoneComponentDefinition,
        createMeshRendererComponentDefinition,
        createLODGroupComponentDefinition,
        createDecalComponentDefinition,
        createReflectionProbeComponentDefinition,
        createRenderVisibilityComponentDefinition,
        createPostProcessStackComponentDefinition,
        createVFXGraphComponentDefinition,
        createWorldUIComponentDefinition
    ];
    for (const create of creators) registry.register(create(), { owner: 'test' });
    assert.deepEqual(registry.list().map((definition) => definition.type).sort(), [
        'audio-mixer', 'audio-zone', 'decal', 'lod-group', 'mesh-renderer',
        'post-process-stack', 'reflection-probe', 'render-visibility', 'vfx-graph', 'world-ui'
    ]);
    assert.equal(registry.get('world-ui').replication.runtime.mode, 'local-only');
    assert.equal(registry.get('vfx-graph').replication.runtime.mode, 'authoritative-state');
});
