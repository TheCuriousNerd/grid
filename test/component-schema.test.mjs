// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    applyComponentSchemaDefaults,
    cloneComponentSchemaValue,
    collectComponentSchemaAssets,
    collectComponentSchemaDiagnostics,
    createComponentPropertySchema,
    formatSchemaPath,
    mapComponentSchemaReferences,
    migrateComponentSchemaValue,
    normalizeComponentReference,
    normalizeComponentSchema,
    normalizeComponentSchemaReferences,
    validateComponentReference,
    validateComponentSchema,
    visitComponentSchema
} from '../src/modules/core/components/ComponentSchema.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

test('action-list diagnostics follow active schema branches and retain exact nested paths', () => {
    const schema = createComponentPropertySchema({
        enabled: { type: 'boolean' },
        queues: { type: 'map', values: { type: 'list', items: { type: 'union', discriminator: 'kind', variants: [
            { tag: 'run', schema: { type: 'struct', fields: { steps: { type: 'actions' } } } },
            { tag: 'data', schema: { type: 'object' } }
        ] } } },
        optional: { type: 'optional', value: { type: 'actions' } },
        conditional: { type: 'conditional', when: { path: 'enabled', equals: true },
            then: { type: 'actions' }, else: { type: 'object' } }
    });
    const wait = { type: 'wait', seconds: 1 };
    const value = { enabled: true, queues: { main: [
        { kind: 'run', steps: [wait] }, { kind: 'data', actions: [{ type: 'ordinary-metadata' }] }
    ] }, optional: [wait], conditional: [wait] };
    const { actionLists } = collectComponentSchemaDiagnostics(schema, value);
    assert.deepEqual(actionLists.map(entry => entry.path), [
        'properties.queues.main[0].steps', 'properties.optional', 'properties.conditional'
    ]);
    assert.deepEqual(actionLists[0].pathSegments, ['properties', 'queues', 'main', 0, 'steps']);
    actionLists[0].actions[0].seconds = 99;
    assert.equal(value.queues.main[0].steps[0].seconds, 1, 'discovery returns independent action values');
    value.enabled = false; value.conditional = { actions: [wait] }; delete value.optional;
    assert.equal(collectComponentSchemaDiagnostics(schema, value).actionLists.length, 1);
});

function recursiveSchema() {
    return createComponentPropertySchema({
        title: { type: 'string', default: 'Untitled', required: true },
        settings: {
            type: 'struct',
            fields: {
                enabled: { type: 'boolean', default: true },
                weights: { type: 'list', items: { type: 'number', min: 0 }, default: [1] },
                labels: { type: 'map', values: { type: 'string', default: 'label' } }
            }
        },
        note: { type: 'optional', value: { type: 'string', minLength: 2 } },
        payload: {
            type: 'union',
            discriminator: 'kind',
            default: { kind: 'text', value: 'hello' },
            variants: [
                {
                    tag: 'text',
                    schema: {
                        type: 'struct',
                        fields: {
                            kind: { type: 'enum', options: ['text'] },
                            value: { type: 'string', required: true }
                        }
                    }
                },
                {
                    tag: 'count',
                    schema: {
                        type: 'struct',
                        fields: {
                            kind: { type: 'enum', options: ['count'] },
                            value: { type: 'integer', min: 0 }
                        }
                    }
                }
            ]
        },
        advanced: {
            type: 'conditional',
            when: { property: 'mode', equals: 'advanced' },
            then: {
                type: 'struct',
                fields: { limit: { type: 'integer', default: 5, min: 1 } }
            },
            else: {
                type: 'struct',
                fields: { summary: { type: 'string', default: 'simple' } }
            }
        },
        mode: { type: 'enum', options: ['simple', 'advanced'], default: 'simple' }
    }, { settings: { labels: { primary: 'Primary' } } });
}

test('normalization and the canonical visitor cover every active recursive node', () => {
    const schema = normalizeComponentSchema(recursiveSchema());
    assert.equal(schema.type, 'struct');
    assert.equal(schema.fields.settings.type, 'struct');
    assert.equal(schema.fields.settings.fields.weights.type, 'list');
    assert.equal(schema.fields.settings.fields.labels.type, 'map');
    assert.equal(schema.fields.note.type, 'optional');
    assert.equal(schema.fields.payload.type, 'union');
    assert.equal(schema.fields.advanced.type, 'conditional');

    const paths = [];
    const branches = new Map();
    visitComponentSchema(schema, {
        mode: 'advanced',
        settings: { enabled: true, weights: [1, 2], labels: { primary: 'One' } },
        payload: { kind: 'count', value: 3 },
        advanced: { limit: 9 },
        opaque: { keep: true }
    }, (event) => {
        paths.push(event.path);
        if (event.branch) branches.set(event.path, event.branch.tag);
    });

    assert.ok(paths.includes('properties.settings.weights[1]'));
    assert.ok(paths.includes('properties.settings.labels.primary'));
    assert.ok(paths.includes('properties.payload'));
    assert.ok(paths.includes('properties.advanced.limit'));
    assert.ok(paths.includes('properties.opaque.keep'));
    assert.equal(branches.get('properties.payload'), 'count');
    assert.equal(branches.get('properties.advanced'), 'then');
    assert.equal(formatSchemaPath(['properties', 'odd.key', 2]), 'properties["odd.key"][2]');
});

test('recursive defaults preserve unknown fields and never mutate the source', () => {
    const source = {
        mode: 'advanced',
        settings: {
            labels: { secondary: undefined },
            pluginData: { nested: [1, 2, 3] }
        },
        opaque: { future: true }
    };
    const result = applyComponentSchemaDefaults(recursiveSchema(), source);

    assert.notEqual(result, source);
    assert.equal(source.settings.enabled, undefined);
    assert.equal(result.title, 'Untitled');
    assert.equal(result.settings.enabled, true);
    assert.deepEqual(result.settings.weights, [1]);
    assert.equal(result.settings.labels.primary, 'Primary');
    assert.equal(result.settings.labels.secondary, 'label');
    assert.deepEqual(result.settings.pluginData, { nested: [1, 2, 3] });
    assert.deepEqual(result.payload, { kind: 'text', value: 'hello' });
    assert.deepEqual(result.advanced, { limit: 5 });
    assert.equal(result.note, undefined, 'an absent optional node is not materialized');
    assert.deepEqual(result.opaque, { future: true });
});

test('conditional defaults do not depend on sibling declaration order', () => {
    const conditionalFirst = createComponentPropertySchema({
        details: {
            type: 'conditional',
            when: { property: 'mode', equals: 'advanced' },
            then: { type: 'struct', default: { depth: 4 }, fields: {
                depth: { type: 'number', default: 4 }
            } },
            else: { type: 'struct', default: { label: 'simple' }, fields: {
                label: { type: 'string', default: 'simple' }
            } }
        },
        mode: { type: 'enum', options: ['simple', 'advanced'], default: 'advanced' }
    });
    const discriminatorFirst = createComponentPropertySchema({
        mode: { type: 'enum', options: ['simple', 'advanced'], default: 'advanced' },
        details: conditionalFirst.fields.details
    });

    assert.deepEqual(applyComponentSchemaDefaults(conditionalFirst, {}), {
        mode: 'advanced',
        details: { depth: 4 }
    });
    assert.deepEqual(
        applyComponentSchemaDefaults(conditionalFirst, {}),
        applyComponentSchemaDefaults(discriminatorFirst, {})
    );
});

test('validation reports exact recursive paths across struct, list, map, union, and conditional nodes', () => {
    const errors = validateComponentSchema(recursiveSchema(), {
        title: '',
        mode: 'advanced',
        settings: {
            enabled: 'yes',
            weights: [1, -2, Number.NaN],
            labels: { primary: 12 }
        },
        note: 'x',
        payload: { kind: 'count', value: -1 },
        advanced: { limit: 0 }
    });
    const codesByPath = new Map(errors.map((entry) => [entry.path, entry.code]));

    assert.equal(codesByPath.get('properties.title'), 'schema.required');
    assert.equal(codesByPath.get('properties.settings.enabled'), 'schema.boolean');
    assert.equal(codesByPath.get('properties.settings.weights[1]'), 'schema.min');
    assert.equal(codesByPath.get('properties.settings.weights[2]'), 'schema.number');
    assert.equal(codesByPath.get('properties.settings.labels.primary'), 'schema.string');
    assert.equal(codesByPath.get('properties.note'), 'schema.min-length');
    assert.equal(codesByPath.get('properties.payload.value'), 'schema.min');
    assert.equal(codesByPath.get('properties.advanced.limit'), 'schema.min');

    const unionErrors = validateComponentSchema({
        type: 'union',
        discriminator: 'kind',
        variants: { text: { type: 'string' }, count: { type: 'integer' } }
    }, { kind: 'missing' }, { path: 'value' });
    assert.equal(unionErrors[0].path, 'value.kind');
    assert.equal(unionErrors[0].code, 'schema.union');
});

test('legacy and canonical references normalize with kind, scope, policy, and resolution state', () => {
    const objectSchema = {
        type: 'objectRef',
        required: true,
        allowedScopes: ['self', 'space', 'external']
    };
    assert.deepEqual(normalizeComponentReference('cube-1', objectSchema), {
        kind: 'object',
        scope: 'space',
        required: true,
        objectId: 'cube-1',
        state: 'resolved'
    });

    const missing = normalizeComponentReference('gone', objectSchema, {
        resolveReference: () => false
    });
    assert.equal(missing.state, 'missing');
    assert.equal(validateComponentReference('gone', objectSchema, {
        path: 'properties.target',
        resolveReference: () => false
    }).at(-1).code, 'reference.required');

    const optional = normalizeComponentReference(null, {
        type: 'reference', targetKind: 'space', required: false, defaultScope: 'space'
    });
    assert.deepEqual(optional, {
        kind: 'space', scope: 'space', required: false, state: 'missing'
    });
    assert.deepEqual(validateComponentReference(null, {
        type: 'reference', targetKind: 'space', required: false, defaultScope: 'space'
    }), []);

    const external = normalizeComponentReference({
        kind: 'component',
        scope: 'external',
        objectId: 'remote-object',
        componentId: 'remote-component',
        required: false
    }, { type: 'componentRef', required: false });
    assert.equal(external.state, 'external');
    assert.deepEqual(validateComponentReference(external, {
        type: 'componentRef', required: false
    }), []);

    const bad = validateComponentReference({
        kind: 'component', scope: 'nearby', componentId: '', state: 'unknown'
    }, { type: 'componentRef', required: true }, { path: 'properties.source' });
    assert.ok(bad.some((entry) => entry.path === 'properties.source.scope'));
    assert.ok(bad.some((entry) => entry.path === 'properties.source.state'));
    assert.ok(bad.some((entry) => entry.path === 'properties.source.componentId'));
});

test('reference mapping and normalization work at arbitrary nested paths', () => {
    const schema = {
        type: 'struct',
        fields: {
            targets: {
                type: 'list',
                items: { type: 'reference', targetKind: 'object', required: true }
            },
            callbacks: {
                type: 'map',
                values: { type: 'componentRef', required: false }
            }
        }
    };
    const source = {
        targets: ['old-a', 'outside'],
        callbacks: { click: { componentId: 'old-component' } }
    };
    const mapped = mapComponentSchemaReferences(schema, source, (reference) => {
        if (reference.objectId === 'old-a') return { ...reference, objectId: 'new-a' };
        if (reference.componentId === 'old-component') {
            return { ...reference, componentId: 'new-component' };
        }
        return undefined;
    });
    assert.equal(mapped.targets[0].objectId, 'new-a');
    assert.equal(mapped.targets[1], 'outside', 'an unchanged legacy value retains its representation');
    assert.equal(mapped.callbacks.click.componentId, 'new-component');
    assert.equal(source.targets[0], 'old-a');

    const normalized = normalizeComponentSchemaReferences(schema, source);
    assert.equal(normalized.targets[0].kind, 'object');
    assert.equal(normalized.callbacks.click.kind, 'component');
});

test('asset collection, cloning, diagnostics, and migration reuse recursive traversal', () => {
    const schema = {
        type: 'struct',
        fields: {
            materials: {
                type: 'list',
                items: {
                    type: 'struct',
                    fields: { texture: { type: 'asset' }, strength: { type: 'number' } }
                }
            },
            target: { type: 'objectRef', required: false }
        }
    };
    const source = {
        materials: [{ texture: { hash: HASH_A, name: 'typed.png' }, strength: 1 }],
        target: 'cube-1',
        pluginOpaque: { nestedAsset: { hash: HASH_B, name: 'future.bin' } }
    };

    const assets = collectComponentSchemaAssets(schema, source);
    assert.deepEqual(assets.map(({ path, typed }) => [path, typed]), [
        ['properties.materials[0].texture', true],
        ['properties.pluginOpaque.nestedAsset', false]
    ]);

    const clone = cloneComponentSchemaValue(schema, source);
    clone.materials[0].texture.name = 'changed';
    assert.equal(source.materials[0].texture.name, 'typed.png');

    const diagnostics = collectComponentSchemaDiagnostics(schema, source);
    assert.deepEqual(diagnostics.errors, []);
    assert.equal(diagnostics.references[0].reference.objectId, 'cube-1');
    assert.ok(diagnostics.unknownPaths.includes('properties.pluginOpaque'));
    assert.equal(diagnostics.assets.length, 2);

    const visited = [];
    const migrated = migrateComponentSchemaValue(schema, source, (value, event, versions) => {
        visited.push([event.path, versions.fromVersion, versions.toVersion]);
        if (event.type === 'number') return value * 2;
        return undefined;
    }, { fromVersion: 1, toVersion: 2 });
    assert.equal(migrated.materials[0].strength, 2);
    assert.equal(source.materials[0].strength, 1);
    assert.ok(visited.some(([path, from, to]) =>
        path === 'properties.materials[0].strength' && from === 1 && to === 2));
});
