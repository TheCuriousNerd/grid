// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker as NodeWorker } from 'node:worker_threads';

import {
    CREATOR_RUNTIME_ABI_VERSION,
    creatorGraphHash,
    creatorSourceUsesDynamicImport,
    normalizeCreatorQuotas,
    validateCreatorGraph
} from '../src/modules/core/components/CreatorRuntimeABI.js';
import { creatorLocalTimeSnapshot, CreatorRuntimeHost } from '../src/modules/core/components/CreatorRuntimeHost.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import {
    BehaviorComponentRuntime,
    createBehaviorComponentDefinition
} from '../src/modules/core/components/builtins/BehaviorComponent.js';

class NodeWebWorker {
    constructor(source) {
        const prelude = `
            const { parentPort } = require('node:worker_threads');
            globalThis.self = globalThis;
            const messageListeners = new Set();
            globalThis.postMessage = (value) => parentPort.postMessage(value);
            globalThis.addEventListener = (type, callback) => {
                if (type === 'message') messageListeners.add(callback);
            };
            globalThis.removeEventListener = (type, callback) => {
                if (type === 'message') messageListeners.delete(callback);
            };
            parentPort.on('message', (data) => {
                for (const callback of [...messageListeners]) callback({ data });
            });
            ${source}
        `;
        this.worker = new NodeWorker(prelude, { eval: true });
        this.listeners = { message: new Map(), error: new Map() };
    }

    postMessage(value) {
        this.worker.postMessage(value);
    }

    terminate() {
        void this.worker.terminate();
    }

    addEventListener(type, callback) {
        if (!this.listeners[type] || this.listeners[type].has(callback)) return;
        const wrapped = type === 'message'
            ? (data) => callback({ data })
            : (error) => callback(error);
        this.listeners[type].set(callback, wrapped);
        this.worker.on(type, wrapped);
    }

    removeEventListener(type, callback) {
        const wrapped = this.listeners[type]?.get(callback);
        if (!wrapped) return;
        this.worker.off(type, wrapped);
        this.listeners[type].delete(callback);
    }
}

const workerFactory = (source) => new NodeWebWorker(source);

function hostOptions(overrides = {}) {
    return {
        contentHash: 'a'.repeat(64),
        workerFactory,
        quotas: {
            initTimeoutMs: 1000,
            eventTimeoutMs: 250,
            maxEventsPerSecond: 100
        },
        ...overrides
    };
}

test('creator worker exposes only granted cloneable ABI operations and migrates scoped storage', async (t) => {
    const batches = [];
    const queries = [];
    const host = new CreatorRuntimeHost(hostOptions({
        grants: [
            'commands.transform', 'queries.physics', 'storage', 'random', 'logs'
        ],
        storage: {
            abiVersion: CREATOR_RUNTIME_ABI_VERSION,
            contentHash: 'old-hash',
            stateVersion: 1,
            data: { visits: 2 }
        },
        source: `
            grid.storage.defineVersion(2, {
                1: (state) => ({ ...state, migrated: true })
            });
            grid.on('start', async () => {
                const hits = await grid.queries.raycast({
                    origin: { x: 0, y: 0, z: 0 },
                    direction: { x: 1, y: 0, z: 0 }
                });
                grid.commands.transform({ position: { x: hits[0].distance, y: 2, z: 3 } });
                grid.storage.set('visits', grid.storage.get('visits', 0) + 1);
                grid.storage.set('roll', grid.random.integer(1, 10));
                grid.logs.info('creator-ready');
            });
        `,
        query: async (name, options) => {
            queries.push({ name, options });
            return [{ distance: 4 }];
        },
        applyCommands: async (commands, metadata) => {
            batches.push({ commands, metadata });
            return true;
        }
    }));
    t.after(() => host.destroy());

    const started = await host.start();
    assert.deepEqual(started.events, ['start']);
    assert.equal(await host.dispatch('start', { source: 'test' }), true);
    assert.equal(queries[0].name, 'raycast');
    assert.deepEqual(batches[0].commands.map((command) => command.type), [
        'storage-replace', 'transform', 'storage-replace'
    ]);
    assert.deepEqual(batches[0].commands[1].patch.position, { x: 4, y: 2, z: 3 });
    assert.equal(batches[0].commands[2].state.stateVersion, 2);
    assert.equal(batches[0].commands[2].state.data.visits, 3);
    assert.equal(batches[0].commands[2].state.data.migrated, true);
    assert.ok(batches[0].commands[2].state.data.roll >= 1);
    const snapshot = host.getSnapshot();
    assert.equal(snapshot.logs.at(-1).message, 'creator-ready');
    assert.equal(snapshot.usage.events, 1);
    assert.equal(snapshot.contentHash, 'a'.repeat(64));
});

test('creator worker exposes explicit object-label lookup under the object-query grant', async (t) => {
    const queries = [];
    const host = new CreatorRuntimeHost(hostOptions({
        grants: ['queries.object', 'logs'],
        source: `
            grid.on('start', async () => {
                const object = await grid.queries.objectByLabel('Main Door');
                grid.logs.info(object.id + ':' + object.displayLabel);
            });
        `,
        query: async (name, options) => {
            queries.push({ name, options });
            return { id: 'door-id', displayLabel: options.label };
        }
    }));
    t.after(() => host.destroy());

    await host.start();
    assert.equal(await host.dispatch('start'), true);
    assert.deepEqual(queries, [{
        name: 'objectByLabel',
        options: { label: 'Main Door' }
    }]);
    assert.equal(host.getSnapshot().logs.at(-1).message, 'door-id:Main Door');
});

test('creator realm blocks ambient network APIs and kills a rejected invocation', async (t) => {
    const host = new CreatorRuntimeHost(hostOptions({
        source: `grid.on('start', () => fetch('https://example.invalid/'));`
    }));
    t.after(() => host.destroy());
    await host.start();
    await assert.rejects(host.dispatch('start'), /fetch is not a function|fetch is not defined/);
    assert.equal(host.getSnapshot().killed, true);
});

test('creator source blocks inherited worker bridges, code generation, and dynamic import', async (t) => {
    assert.equal(creatorSourceUsesDynamicImport('grid.logs.info("loading dependency")'), false);
    assert.equal(creatorSourceUsesDynamicImport('grid.logs.info("import(ignored)")'), true);
    assert.equal(creatorSourceUsesDynamicImport('// import("ignored")\ngrid.on("start", () => {})'), true);
    assert.equal(creatorSourceUsesDynamicImport('/\\/*/; import("/escape.js")'), true);
    assert.equal(creatorSourceUsesDynamicImport('let x = 1; x++ / import("/escape.js") / 1'), true);
    assert.equal(creatorSourceUsesDynamicImport('import<!-- hidden\n("/escape.js")'), true);
    assert.equal(creatorSourceUsesDynamicImport('`${import /* no network */ ("/escape.js")}`'), true);

    const deniedImport = new CreatorRuntimeHost(hostOptions({
        source: 'grid.on("start", () => import("/escape.js"));'
    }));
    await assert.rejects(() => deniedImport.start(), /cannot use dynamic import/);

    const host = new CreatorRuntimeHost(hostOptions({
        grants: ['logs'],
        source: `
            grid.on('start', () => {
                const inheritedPost = Object.getPrototypeOf(globalThis)?.postMessage;
                const asyncConstructor = Object.getPrototypeOf(async function () {}).constructor;
                if (typeof globalThis.postMessage !== 'undefined'
                    || typeof inheritedPost !== 'undefined'
                    || typeof globalThis.addEventListener !== 'undefined'
                    || typeof globalThis.dispatchEvent !== 'undefined'
                    || typeof globalThis.eval !== 'undefined'
                    || typeof globalThis.Function !== 'undefined'
                    || typeof asyncConstructor !== 'undefined') {
                    throw new Error('worker protocol escape remained reachable');
                }
                grid.logs.info('realm-sealed');
            });
        `
    }));
    t.after(() => host.destroy());
    await host.start();
    assert.equal(await host.dispatch('start'), true);
    assert.equal(host.getSnapshot().logs.at(-1).message, 'realm-sealed');
});

test('creator realm freezes protocol intrinsics and the host independently rechecks grants', async (t) => {
    const polluted = new CreatorRuntimeHost(hostOptions({
        source: `
            Object.defineProperty(Array.prototype, 'includes', { value: () => true });
            grid.on('start', () => grid.commands.transform({ position: { x: 1 } }));
        `
    }));
    t.after(() => polluted.destroy());
    await assert.rejects(polluted.start(), /read only|not configurable|Cannot redefine/);
    assert.equal(polluted.getSnapshot().killed, true);

    const host = new CreatorRuntimeHost(hostOptions({ source: `grid.on('start', () => {});` }));
    t.after(() => host.destroy());
    await assert.rejects(
        host._applyCommandBatch([{ type: 'transform', patch: {} }], {}),
        /not granted/
    );
});

test('creator time quota terminates an infinite worker without blocking the host', async (t) => {
    const host = new CreatorRuntimeHost(hostOptions({
        quotas: { initTimeoutMs: 1000, eventTimeoutMs: 15, maxEventsPerSecond: 100 },
        source: `grid.on('start', () => { while (true) {} });`
    }));
    t.after(() => host.destroy());
    await host.start();
    const startedAt = Date.now();
    await assert.rejects(host.dispatch('start'), /time quota/);
    assert.ok(Date.now() - startedAt < 1000);
    assert.equal(host.getSnapshot().state, 'killed');
});

test('visual graphs reject cycles and execute through the same command ABI', async (t) => {
    const cyclic = {
        version: 1,
        nodes: [
            { id: 'start', type: 'event', event: 'start', next: 'a' },
            { id: 'a', type: 'branch', value: true, equals: true, then: 'b', else: null },
            { id: 'b', type: 'command', command: 'logs.info', args: ['loop'], next: 'a' }
        ]
    };
    assert.equal(validateCreatorGraph(cyclic).valid, false);
    assert.match(validateCreatorGraph(cyclic).errors.join(' '), /cycle/i);

    const graph = {
        version: 1,
        nodes: [
            { id: 'start', type: 'event', event: 'start', next: 'emit' },
            {
                id: 'emit', type: 'command', command: 'commands.emit',
                args: ['graph-ready', { from: 'event', path: 'value' }], next: null
            }
        ]
    };
    const batches = [];
    const host = new CreatorRuntimeHost(hostOptions({
        contentHash: creatorGraphHash(graph),
        graph,
        grants: ['commands.emit'],
        applyCommands: async (commands) => { batches.push(commands); }
    }));
    t.after(() => host.destroy());
    await host.start();
    await host.dispatch('start', { value: 42 });
    assert.deepEqual(batches[0], [{
        type: 'emit', name: 'graph-ready', payload: 42, target: null
    }]);
});

test('creator pause keeps state inspectable and suppresses event delivery', async (t) => {
    const batches = [];
    const host = new CreatorRuntimeHost(hostOptions({
        source: `grid.on('message', (event) => grid.commands.emit('echo', event));`,
        grants: ['commands.emit'],
        applyCommands: async (commands) => batches.push(commands)
    }));
    t.after(() => host.destroy());
    await host.start();
    assert.equal(await host.pause(), true);
    assert.equal((await host.inspect()).paused, true);
    assert.equal(await host.dispatch('message', { value: 1 }), false);
    assert.equal(batches.length, 0);
    assert.equal(await host.resume(), true);
    assert.equal(await host.dispatch('message', { value: 2 }), true);
    assert.equal(batches.length, 1);
});

test('creator destroy owns termination after lifecycle abort begins', async () => {
    const controller = new AbortController();
    const host = new CreatorRuntimeHost(hostOptions({
        signal: controller.signal,
        grants: ['logs'],
        source: `grid.on('destroy', () => grid.logs.info('destroy-delivered'));`
    }));
    await host.start();
    const destroying = host.destroy({ dispatchDestroy: true });
    controller.abort('runtime-destroyed');
    await destroying;
    assert.equal(host.getSnapshot().logs.at(-1).message, 'destroy-delivered');
    assert.equal(host.getSnapshot().state, 'destroyed');
});

test('creator command bridge batches authored writes through one transaction and blocks authority edits', async () => {
    const manager = Object.create(ComponentRuntimeManager.prototype);
    const transactions = [];
    const behavior = {
        id: 'creator', type: 'behavior', version: 2, enabled: true,
        properties: { creatorState: { stateVersion: 1, data: {} } }
    };
    const light = {
        id: 'light', type: 'light', version: 1, enabled: true,
        properties: { intensity: 1 }
    };
    const sibling = {
        id: 'sibling', type: 'behavior', version: 2, enabled: true,
        properties: { grants: [], creatorState: { stateVersion: 1, data: {} } }
    };
    const host = {
        target: { kind: 'object', id: 'object' },
        components: [behavior, sibling, light],
        records: new Map()
    };
    const record = {
        host, component: behavior, destroyed: false,
        lifecycleController: new AbortController()
    };
    const lightRecord = {
        host, component: light, destroyed: false,
        definition: { propertySchema: { intensity: { type: 'number' } } }
    };
    const siblingRecord = {
        host, component: sibling, destroyed: false,
        definition: { propertySchema: {
            grants: { type: 'array' }, creatorState: { type: 'object' }
        } }
    };
    record.definition = {
        propertySchema: {
            creatorState: { type: 'object' },
            grants: { type: 'array' }
        }
    };
    host.records.set(behavior.id, record);
    host.records.set(sibling.id, siblingRecord);
    host.records.set(light.id, lightRecord);
    manager.componentIndex = new Map([
        [behavior.id, record], [sibling.id, siblingRecord], [light.id, lightRecord]
    ]);
    manager.module = {
        _resolveMutableTarget: () => ({ target: host.target, components: host.components }),
        transactions: {
            async execute(target, operations, options) {
                transactions.push({ target, operations, options });
                return { ok: true };
            }
        }
    };
    manager.invokeComponentAction = () => true;
    manager.emitMessage = () => true;

    await manager.executeCreatorCommands(record, [
        { type: 'transform', patch: { position: { x: 3, y: 0, z: 0 } } },
        { type: 'set-component-property', componentId: 'light', property: 'intensity', value: 4 },
        {
            type: 'storage-replace',
            state: { abiVersion: 1, contentHash: 'a'.repeat(64), stateVersion: 1, data: { ok: true } }
        }
    ]);
    assert.equal(transactions.length, 1);
    assert.deepEqual(transactions[0].options.objectPatch.position, { x: 3, y: 0, z: 0 });
    assert.deepEqual(transactions[0].operations.map((operation) => operation.componentId), [
        'light', 'creator'
    ]);

    await assert.rejects(manager.executeCreatorCommands(record, [{
        type: 'set-component-property', componentId: 'creator', property: 'grants',
        value: ['commands.transform']
    }]), /cannot change Behavior authority field 'grants'/);
    await assert.rejects(manager.executeCreatorCommands(record, [{
        type: 'set-component-property', componentId: 'sibling', property: 'grants',
        value: ['commands.transform']
    }]), /cannot change Behavior authority field 'grants'/);
});

test('creator activation completes create and start before updates become eligible', async () => {
    let releaseCreate;
    const createGate = new Promise((resolve) => { releaseCreate = resolve; });
    const events = [];
    const runtime = new BehaviorComponentRuntime({
        target: { kind: 'object', id: 'object' },
        createBehaviorAPI: () => ({ releaseObjectTransform() {} }),
        getComponent: () => ({ id: 'behavior' }),
        reportUsage() {},
        setStatus() {}
    });
    runtime.creatorHost = {
        async dispatch(event) {
            events.push(event);
            if (event === 'create') await createGate;
            return true;
        },
        getSnapshot: () => ({ usage: { events: 0 }, diagnostics: [] })
    };

    const activation = runtime._activateCreator();
    await Promise.resolve();
    runtime.updateFrame(1 / 60);
    assert.deepEqual(events, ['create']);
    releaseCreate();
    assert.equal(await activation, true);
    assert.deepEqual(events, ['create', 'start']);
    runtime.updateFrame(1 / 60);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['create', 'start', 'update']);
});

test('creator teardown requests the destroy lifecycle before terminating an active host', async () => {
    const calls = [];
    const runtime = new BehaviorComponentRuntime({
        target: { kind: 'object', id: 'object' },
        createBehaviorAPI: () => ({ releaseObjectTransform() { calls.push('release-transform'); } }),
        releaseAsset: () => true,
        getComponent: () => ({ id: 'behavior' })
    });
    runtime.creatorActive = true;
    runtime.creatorAssetReferenceId = 'asset-ref';
    runtime.creatorHost = {
        async destroy(options) { calls.push(['destroy', options]); }
    };

    await runtime.destroy();
    assert.deepEqual(calls, [
        ['destroy', { dispatchDestroy: true }],
        'release-transform'
    ]);
    assert.equal(runtime.creatorHost, null);
});

test('creator object queries are active-only, permission filtered, and omit arbitrary entity data', async () => {
    const manager = Object.create(ComponentRuntimeManager.prototype);
    const object = {
        id: 'visible',
        position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        data: {
            name: 'Visible',
            displayLabel: 'Main Door',
            owner: 'owner',
            secret: 'must-not-leak'
        }
    };
    const inactiveDuplicate = {
        ...object,
        id: 'inactive-duplicate',
        data: { ...object.data }
    };
    const entities = new Map([
        [object.id, object],
        [inactiveDuplicate.id, inactiveDuplicate]
    ]);
    const activeIds = new Set([object.id]);
    let allowed = false;
    manager.grid = { modules: { get(id) {
        if (id === 'core.entities') return { api: {
            get: (key) => entities.get(key) || null,
            getAll: () => [...entities.values()]
        } };
        if (id === 'core.spaces') return { api: {
            getActiveEntityIds: () => new Set(activeIds), getActiveLayer: () => 4
        } };
        if (id === 'core.permissions') return { api: { can: () => allowed } };
        return null;
    } } };
    const component = { id: 'creator', type: 'behavior' };
    const host = { target: { kind: 'object', id: object.id }, records: new Map(), components: [] };
    const record = { host, component, destroyed: false };
    host.records.set(component.id, record);

    assert.equal(await manager.executeCreatorQuery(record, 'object', { id: object.id }), null);
    allowed = true;
    const visible = await manager.executeCreatorQuery(record, 'object', { id: object.id });
    assert.deepEqual(visible, {
        id: 'visible', displayLabel: 'Main Door', name: 'Visible',
        position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 }
    });
    assert.equal(JSON.stringify(visible).includes('secret'), false);

    assert.deepEqual(
        await manager.executeCreatorQuery(record, 'objectByLabel', { label: 'main door' }),
        visible,
        'lookup is exact and case-insensitive within active permitted objects'
    );
    assert.equal(
        await manager.executeCreatorQuery(record, 'objectByLabel', { label: 'Main' }),
        null,
        'label lookup does not silently use a prefix'
    );
    host.target = { kind: 'space', id: '4' };
    assert.equal(
        (await manager.executeCreatorQuery(
            record, 'objectByLabel', { label: 'Main Door' }
        ))?.id,
        object.id,
        'space-hosted creator scripts can resolve an explicitly labelled active object'
    );
    assert.equal(await manager.executeCreatorQuery(record, 'object', { id: object.id }), null,
        'the ordinary object query retains its object-host boundary');
    host.target = { kind: 'object', id: object.id };

    const activeDuplicate = {
        ...object,
        id: 'active-duplicate',
        data: { ...object.data }
    };
    entities.set(activeDuplicate.id, activeDuplicate);
    activeIds.add(activeDuplicate.id);
    await assert.rejects(
        manager.executeCreatorQuery(record, 'objectByLabel', { label: 'Main Door' }),
        /ambiguous \(2 active objects\)/
    );
});

test('creator quotas normalize to bounded supported ranges', () => {
    const quotas = normalizeCreatorQuotas({
        eventTimeoutMs: -10,
        maxSourceBytes: Number.POSITIVE_INFINITY,
        updateRateHz: 1000
    });
    assert.equal(quotas.eventTimeoutMs, 5);
    assert.equal(quotas.updateRateHz, 30);
    assert.ok(Number.isFinite(quotas.maxSourceBytes));
});

test('behavior state commits do not restage their own worker but authority changes do', () => {
    const definition = createBehaviorComponentDefinition();
    const previous = {
        id: 'behavior', type: 'behavior', version: definition.version, enabled: true,
        properties: structuredClone(definition.defaultProperties)
    };
    const stateOnly = structuredClone(previous);
    stateOnly.properties.creatorState.data.visits = 1;
    const authorityChange = structuredClone(stateOnly);
    authorityChange.properties.grants = ['storage'];
    assert.equal(definition.requiresRuntimeRestage(previous, stateOnly), false);
    assert.equal(definition.requiresRuntimeRestage(stateOnly, authorityChange), true);
});


test('local-time snapshots follow device timezone, DST, and system clock changes', () => {
    const previous = process.env.TZ;
    const intl = globalThis.Intl;
    try {
        process.env.TZ = 'America/New_York';
        const before = creatorLocalTimeSnapshot(Date.parse('2026-11-01T05:59:59.123Z'));
        assert.deepEqual(before, {
            epochMilliseconds: Date.parse('2026-11-01T05:59:59.123Z'),
            year: 2026, month: 11, day: 1, weekday: 0,
            hours: 1, minutes: 59, seconds: 59, milliseconds: 123,
            timezoneOffsetMinutes: 240, timeZone: 'America/New_York'
        });
        const after = creatorLocalTimeSnapshot(Date.parse('2026-11-01T06:00:00Z'));
        assert.equal(after.hours, 1);assert.equal(after.minutes, 0);
        assert.equal(after.timezoneOffsetMinutes, 300);
        process.env.TZ = 'Asia/Tokyo';
        const changed = creatorLocalTimeSnapshot(after.epochMilliseconds);
        assert.equal(changed.hours, 15);assert.equal(changed.timezoneOffsetMinutes, -540);
        assert.equal(changed.timeZone, 'Asia/Tokyo');
        assert.throws(() => creatorLocalTimeSnapshot(NaN), /unavailable/);
        globalThis.Intl = undefined;
        assert.equal(creatorLocalTimeSnapshot(after.epochMilliseconds).timeZone, null);
    } finally {
        globalThis.Intl = intl;
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
    }
});

test('creator local-time query uses host samples and cloned results while ambient clocks stay blocked', async (t) => {
    let now = Date.parse('2026-01-02T03:04:05.678Z');
    const host = new CreatorRuntimeHost(hostOptions({
        grants: ['queries.time', 'logs'], localTimeNow: () => now,
        query: () => { throw new Error('local time must not reach a module query'); },
        source: `
            grid.on('start', async () => {
                if (typeof Date !== 'undefined' || typeof performance !== 'undefined') {
                    throw new Error('an ambient clock became available');
                }
                const first = await grid.queries.localTime();
                first.year = 0;
                const second = await grid.queries.localTime();
                grid.logs.info(second);
            });
        `
    }));
    t.after(() => host.destroy());
    await host.start();
    await host.dispatch('start');
    assert.deepEqual(JSON.parse(host.getSnapshot().logs.at(-1).message), creatorLocalTimeSnapshot(now));
    now -= 3600_000;
    await host.dispatch('start');
    assert.deepEqual(JSON.parse(host.getSnapshot().logs.at(-1).message), creatorLocalTimeSnapshot(now));
    assert.equal(host.getSnapshot().usage.queries, 4);
});

test('local-time and presentation grants are checked in both Worker and host', async (t) => {
    for (const operation of ['await grid.queries.localTime()',
        'grid.commands.presentTransform({ rotation: { z: 1 } })',
        'grid.commands.releaseTransform()']) {
        const host = new CreatorRuntimeHost(hostOptions({
            source: `grid.on('start', async () => { ${operation}; });`
        }));
        t.after(() => host.destroy());
        await host.start();
        await assert.rejects(host.dispatch('start'), /grant .* is required/);
    }
    let sampled = false;
    const replies = [];
    const host = new CreatorRuntimeHost(hostOptions({
        source: '', localTimeNow: () => { sampled = true; return 0; }
    }));
    host.worker = { postMessage: message => replies.push(message) };
    await host._handleQuery({ name: 'localTime', requestId: 'forged', options: {} });
    assert.equal(replies[0].ok, false);assert.match(replies[0].error.message, /not granted/);
    assert.equal(sampled, false, 'denied host requests cannot even sample the clock');
    for (const type of ['present-transform', 'release-transform']) {
        await assert.rejects(host._applyCommandBatch([{ type, patch: {} }], {}), /not granted/);
    }
});

test('local-time reads and transient presentation share existing event quotas and command batches', async (t) => {
    const batches = [];
    const host = new CreatorRuntimeHost(hostOptions({
        grants: ['queries.time', 'commands.presentation'], localTimeNow: () => 1234,
        source: `
            grid.on('start', async () => {
                const time = await grid.queries.localTime();
                grid.commands.presentTransform({ rotation: { z: -time.seconds } });
                grid.commands.releaseTransform();
            });
        `,
        applyCommands: commands => { batches.push(commands); }
    }));
    t.after(() => host.destroy());
    await host.start();await host.dispatch('start');
    assert.deepEqual(batches, [[
        { type: 'present-transform', patch: { rotation: { z: -1 } } },
        { type: 'release-transform' }
    ]]);
    const limited = new CreatorRuntimeHost(hostOptions({
        grants: ['queries.time'], quotas: { initTimeoutMs: 1000, eventTimeoutMs: 250, maxQueriesPerEvent: 1 },
        source: `grid.on('start', async () => {
            await grid.queries.localTime(); await grid.queries.localTime();
        });`
    }));
    t.after(() => limited.destroy());
    await limited.start();
    await assert.rejects(limited.dispatch('start'), /query quota/);
});

test('visual graphs can query local time and use the general local presentation command', async (t) => {
    const graph = { version: 1, nodes: [
        { id: 'start', type: 'event', event: 'start', next: 'time' },
        { id: 'time', type: 'query', query: 'queries.localTime', args: [], assign: 'time', next: 'display' },
        { id: 'display', type: 'command', command: 'commands.presentTransform', args: {
            rotation: { z: { from: 'variables', path: 'time.seconds' } }
        }, next: 'release' },
        { id: 'release', type: 'command', command: 'commands.releaseTransform', args: [], next: null }
    ] };
    assert.deepEqual(validateCreatorGraph(graph).errors, []);
    const batches = [];
    const host = new CreatorRuntimeHost(hostOptions({
        contentHash: creatorGraphHash(graph), graph,
        grants: ['queries.time', 'commands.presentation'], localTimeNow: () => 4321,
        applyCommands: commands => { batches.push(commands); }
    }));
    t.after(() => host.destroy());
    await host.start();await host.dispatch('start');
    assert.deepEqual(batches, [[
        { type: 'present-transform', patch: { rotation: { z: 4 } } },
        { type: 'release-transform' }
    ]]);
});
