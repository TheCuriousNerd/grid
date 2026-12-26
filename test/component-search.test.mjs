// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';

import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import {
    COMMON_COMPONENT_TYPES,
    commonComponentDefinitions,
    searchComponentDefinitions
} from '../src/modules/core/components/ComponentSearch.js';

const builtins = new URL('../src/modules/core/components/builtins/', import.meta.url);
const sources = [
    ...readdirSync(builtins).filter((name) => name.endsWith('Component.js') || name.endsWith('Components.js'))
        .map((name) => new URL(name, builtins)),
    new URL('../src/modules/core/physics/index.js', import.meta.url),
    new URL('../src/modules/core/navigation/NavigationComponents.js', import.meta.url)
];
const registry = new ComponentRegistry();
const builtinDefinitions = [];
for (const source of sources) {
    for (const [name, create] of Object.entries(await import(source))) {
        if (!/^create\w+ComponentDefinition$/.test(name)) continue;
        builtinDefinitions.push(create());
        registry.register(create());
    }
}
const objects = registry.list('object');
const spaces = registry.list('space');
const first = (definitions, query) => searchComponentDefinitions(definitions, query)[0]?.type;

test('everyday words find the component that does the job', () => {
    const expected = {
        fall: 'rigid-body', gravity: 'rigid-body', bounce: 'rigid-body', physics: 'rigid-body',
        drop: 'rigid-body', glow: 'material-surface', emissive: 'material-surface',
        bright: 'material-surface', light: 'light', sound: 'audio-source', music: 'audio-source',
        audio: 'audio-source', click: 'trigger', open: 'trigger', door: 'transform-animator',
        button: 'world-ui', move: 'transform-animator', spin: 'behavior', rotate: 'behavior',
        sign: 'text-sign', text: 'text-sign', label: 'text-sign', video: 'media-screen',
        picture: 'media-screen', image: 'media-screen', follow: 'parent-attachment',
        teleport: 'portal-spawn', smoke: 'particle-effects', fire: 'particle-effects',
        sparkle: 'particle-effects', color: 'material-surface', texture: 'material-surface',
        solid: 'physics-collider', wall: 'collider-walkable', hover: 'behavior',
        jump: 'character-controller', tooltip: 'text-sign'
    };
    assert.equal(Object.keys(expected).length, 37);
    const found = Object.fromEntries(Object.keys(expected).map((word) => [word, first(objects, word)]));
    assert.deepEqual(found, expected);
});

test('space searches lead with the space component', () => {
    assert.deepEqual(['sky', 'sun', 'fog', 'floor', 'spawn', 'bloom', 'volume'].map((word) => first(spaces, word)), [
        'space-skybox', 'space-lighting', 'space-lighting', 'space-grid',
        'space-spawn-point', 'post-process-stack', 'audio-mixer'
    ]);
});

test('names, types, inflections, short phrases, and half-typed words all work', () => {
    assert.equal(first(objects, 'Rigid Body'), 'rigid-body');
    assert.equal(first(objects, 'rigid-body'), 'rigid-body');
    assert.equal(first(objects, 'physics collider'), 'physics-collider');
    assert.equal(first(objects, 'bouncing'), 'rigid-body');
    assert.equal(first(objects, 'falling'), 'rigid-body');
    assert.equal(first(objects, 'spinning'), 'behavior');
    assert.equal(first(objects, 'sounds'), 'audio-source');
    assert.equal(first(objects, 'make it glow'), 'material-surface');
    assert.equal(first(objects, 'play a sound'), 'audio-source');
    assert.equal(first(objects, 'grav'), 'rigid-body');
    assert.deepEqual(searchComponentDefinitions(objects, 'zzzz'), []);
    assert.deepEqual(searchComponentDefinitions(objects, '  '), []);
});

test('a phrase narrows the list, and only falls back when no component matches it all', () => {
    const narrowed = searchComponentDefinitions(objects, 'physics joint').map(({ type }) => type);
    assert.deepEqual(narrowed, ['physics-joint']);
    assert.equal(first(objects, 'gravity zzzz'), 'rigid-body');
});

test('every built-in component has search words and the common list exists', () => {
    const all = registry.list();
    assert.deepEqual(all.filter(({ keywords }) => !keywords.length).map(({ type }) => type), []);
    const types = new Set(all.map(({ type }) => type));
    assert.deepEqual(COMMON_COMPONENT_TYPES.filter((type) => !types.has(type)), []);
    assert.equal(commonComponentDefinitions(objects)[0].type, 'rigid-body');
    assert.ok(commonComponentDefinitions(spaces).every(({ targets }) => targets.includes('space')));
});

test('modules can supply keywords, and malformed ones are ignored', () => {
    const own = new ComponentRegistry();
    const define = (type, keywords) => own.register({
        type, version: 1, targets: ['object'], displayName: type, keywords, createRuntime: () => ({})
    });
    define('mod:pet', [' Dog ', 'dog', 7, null, 'cat']);
    define('mod:none', 'dog');
    define('mod:absent', undefined);
    assert.deepEqual(own.get('mod:pet').keywords, ['dog', 'cat']);
    assert.deepEqual(own.get('mod:none').keywords, []);
    assert.deepEqual(own.get('mod:absent').keywords, []);
    assert.deepEqual(searchComponentDefinitions(own.list(), 'dog').map(({ type }) => type), ['mod:pet']);
});

test('new components start useful while saved ones keep their fallback values', () => {
    const body = registry.get('rigid-body');
    assert.equal(body.startProperties.bodyType, 'dynamic', 'a new Rigid Body falls');
    assert.equal(registry.create('rigid-body', {}, { targetKind: 'object' }).properties.bodyType, 'static',
        'a record saved without a body type still does not move');
    for (const definition of builtinDefinitions) {
        const { type, targets, startProperties } = definition;
        if (!startProperties) continue;
        assert.deepEqual(registry.get(type).startProperties, startProperties, `${type}: every key is a setting`);
        const targetKind = targets.includes('object') ? 'object' : targets[0];
        const created = registry.create(type, startProperties, { targetKind });
        assert.deepEqual(registry.prepare(created, targetKind).errors, [], type);
    }
});

test('settings shown first exist, and long components choose them', () => {
    for (const { type, essentials = [], propertySchema } of builtinDefinitions) {
        for (const key of essentials) assert.ok(propertySchema[key], `${type}: ${key}`);
        const visible = Object.values(propertySchema || {}).filter((schema) => schema.editor !== 'hidden');
        if (visible.length >= 10) assert.ok(essentials.length, `${type} shows ${visible.length} settings at once`);
        assert.deepEqual(registry.get(type).essentials, essentials);
    }
});
