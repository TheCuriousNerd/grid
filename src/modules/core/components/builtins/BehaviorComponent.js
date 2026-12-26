// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { CreatorRuntimeHost } from '../CreatorRuntimeHost.js';
import {
    CREATOR_RUNTIME_ABI_VERSION,
    CREATOR_RUNTIME_DEFAULT_QUOTAS,
    CREATOR_RUNTIME_GRANTS,
    creatorGraphHash,
    normalizeCreatorGrants,
    normalizeCreatorQuotas,
    validateCreatorGraph
} from '../CreatorRuntimeABI.js';

const EVENT_HOOKS = {
    create: 'onCreate',
    start: 'onStart',
    interact: 'onInteract',
    enter: 'onEnter',
    exit: 'onExit',
    message: 'onMessage',
    destroy: 'onDestroy'
};

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function creatorMode(component) {
    const properties = component?.properties || {};
    if (properties.scriptAsset) return 'script';
    if (properties.visualGraph) return 'graph';
    return null;
}

function creatorConfigurationSignature(component) {
    const properties = component?.properties || {};
    return JSON.stringify({
        runtimeVersion: properties.runtimeVersion,
        scriptAsset: properties.scriptAsset,
        visualGraph: properties.visualGraph,
        grants: properties.grants,
        quotas: properties.quotas,
        properties: properties.properties
    });
}

function seedFromHash(hash) {
    let seed = 0x6d2b79f5;
    for (const character of String(hash || '')) {
        seed = Math.imul(seed ^ character.charCodeAt(0), 16777619);
    }
    return seed | 0;
}

function creatorStateOnlyChange(previous, next) {
    if (!previous || !next) return false;
    const clean = (component) => {
        const clone = JSON.parse(JSON.stringify(component));
        if (clone?.properties) {
            delete clone.properties.creatorState;
            delete clone.properties.persistentState;
        }
        return clone;
    };
    return JSON.stringify(clean(previous)) === JSON.stringify(clean(next));
}

export class BehaviorComponentRuntime {
    constructor(context) {
        this.context = context;
        this.behavior = null;
        this.api = context.createBehaviorAPI();
        this.creatorHost = null;
        this.creatorAssetReferenceId = null;
        this.creatorDiagnostics = [];
        this.creatorSignature = null;
        this.creatorActive = false;
        this.creatorActivationPromise = null;
        this.creatorUpdatePending = false;
        this.needsUpdate = false;
        this.scheduleTasks = null;
        this.destroyed = false;
    }

    async start() {
        const component = this.context.getComponent();
        const mode = creatorMode(component);
        if (mode) {
            await this._startCreator(component, mode);
            return;
        }

        const behaviorType = String(component.properties.behaviorType || '').trim();
        if (!behaviorType) {
            this.context.setStatus('ready', 'Choose a built-in behavior, script asset, or visual graph');
            return;
        }
        const definition = this.context.behaviorRegistry.get(behaviorType);
        if (!definition) {
            this.context.setStatus('unknown', `Behavior '${behaviorType}' is not installed`);
            return;
        }
        if (Array.isArray(definition.targets) && !definition.targets.includes(this.context.target.kind)) {
            this.context.setStatus(
                'unsupported',
                `${definition.displayName || behaviorType} cannot run on this target`
            );
            return;
        }

        this.behavior = definition;
        this.needsUpdate = definition.needsUpdate === true;
        await definition.onCreate?.(this.api);
        await definition.onStart?.(this.api);
    }

    async _startCreator(component, mode) {
        const runtimeVersion = Number(component.properties.runtimeVersion);
        if (runtimeVersion !== CREATOR_RUNTIME_ABI_VERSION) {
            this.context.setStatus(
                'unsupported',
                `Creator runtime ABI ${runtimeVersion || 'unknown'} is not supported; pin ABI ${CREATOR_RUNTIME_ABI_VERSION}`
            );
            return;
        }
        let source = null;
        let graph = null;
        let contentHash;
        if (mode === 'script') {
            const asset = component.properties.scriptAsset;
            const mimeType = String(asset?.mimeType || '').toLowerCase();
            const name = String(asset?.name || '').toLowerCase();
            if (mimeType.includes('typescript') || name.endsWith('.ts') || name.endsWith('.tsx')) {
                throw new Error('Creator scripts must be JavaScript; TypeScript must be compiled before upload');
            }
            const resolved = await this.context.resolveAsset(asset, 'scriptAsset');
            this.creatorAssetReferenceId = resolved.referenceId;
            source = await resolved.blob.text();
            contentHash = String(asset.hash || '').toLowerCase();
        } else {
            const validation = validateCreatorGraph(
                component.properties.visualGraph,
                component.properties.quotas
            );
            if (!validation.valid) throw new Error(validation.errors.join('; '));
            graph = validation.graph;
            contentHash = creatorGraphHash(graph);
        }

        this.creatorSignature = creatorConfigurationSignature(component);
        this.creatorHost = new CreatorRuntimeHost({
            contentHash,
            source,
            graph,
            properties: component.properties.properties,
            grants: component.properties.grants,
            quotas: component.properties.quotas,
            storage: component.properties.creatorState,
            seed: seedFromHash(contentHash),
            signal: this.context.signal,
            query: (name, options) => this.context.executeCreatorQuery(name, options),
            applyCommands: (commands, metadata) =>
                this.context.executeCreatorCommands(commands, metadata),
            onDiagnostic: (diagnostic) => {
                this.creatorDiagnostics.push(diagnostic);
                if (this.creatorDiagnostics.length > 64) {
                    this.creatorDiagnostics.splice(0, this.creatorDiagnostics.length - 64);
                }
            }
        });
        await this.creatorHost.start();
        this.needsUpdate = this.creatorHost.events.includes('update');
        if (this.needsUpdate) {
            const quotas = normalizeCreatorQuotas(component.properties.quotas);
            this.scheduleTasks = [{
                id: 'creator-update',
                phase: 'update',
                method: 'updateFrame',
                continuous: true,
                dirty: true,
                allowOverlap: false,
                updateRateHz: quotas.updateRateHz,
                budgets: { cpuMs: Math.max(1, quotas.eventTimeoutMs) }
            }];
        }
        if (!this.context.isStaging) await this._activateCreator();
    }

    async _activateCreator() {
        if (!this.creatorHost || this.creatorActive || this.destroyed) return false;
        if (this.creatorActivationPromise) return this.creatorActivationPromise;
        const host = this.creatorHost;
        const activation = (async () => {
            await host.dispatch('create', {
                target: this.context.target,
                componentId: this.context.getComponent()?.id
            });
            await host.dispatch('start', {
                target: this.context.target,
                componentId: this.context.getComponent()?.id
            });
            if (this.creatorHost !== host || this.destroyed) return false;
            this.creatorActive = true;
            this._reportCreatorUsage();
            return true;
        })();
        this.creatorActivationPromise = activation;
        try {
            return await activation;
        } finally {
            if (this.creatorActivationPromise === activation) {
                this.creatorActivationPromise = null;
            }
        }
    }

    promote() {
        if (!this.creatorHost || this.creatorActive || this.destroyed) return false;
        void this._activateCreator().catch((error) => {
            if (!this.destroyed) this.context.setStatus('error', error?.message || String(error));
        });
        return true;
    }

    async handleEvent(eventName, event) {
        if (this.destroyed) return false;
        if (this.creatorHost) {
            if (!this.creatorActive) return false;
            const handled = await this.creatorHost.dispatch(eventName, event, {
                depth: Array.isArray(event?._messageTrace) ? event._messageTrace.length : 0
            });
            this._reportCreatorUsage();
            return handled;
        }
        if (!this.behavior) return false;
        const hook = EVENT_HOOKS[eventName];
        if (!hook || typeof this.behavior[hook] !== 'function') return false;
        await this.behavior[hook](this.api, event);
        return true;
    }

    updateFrame(deltaTime) {
        if (this.creatorHost) {
            if (!this.creatorActive || this.creatorUpdatePending || this.destroyed) return;
            this.creatorUpdatePending = true;
            void this.creatorHost.dispatch('update', { deltaTime: Number(deltaTime) || 0 })
                .then(() => this._reportCreatorUsage())
                .catch((error) => {
                    if (!this.destroyed) this.context.setStatus('error', error?.message || String(error));
                })
                .finally(() => { this.creatorUpdatePending = false; });
            return;
        }
        if (this.behavior?.needsUpdate === true && typeof this.behavior.onUpdate === 'function') {
            this.behavior.onUpdate(this.api, deltaTime);
        }
    }

    async update() {
        const component = this.context.getComponent();
        if (this.creatorHost && creatorMode(component)
            && creatorConfigurationSignature(component) === this.creatorSignature) {
            // Script storage is committed through a Tier 8 transaction. The
            // worker already owns that exact state, so the resulting authored
            // record update must not recursively restart its own runtime.
            return;
        }
        const previous = this.behavior;
        this.behavior = null;
        this.needsUpdate = false;
        this.scheduleTasks = null;
        try {
            await previous?.onDestroy?.(this.api);
        } finally {
            try {
                await this._disposeCreatorHost({ dispatchDestroy: true });
            } finally {
                this.api.releaseObjectTransform?.();
            }
        }
        if (!this.destroyed) await this.start();
    }

    async pauseCreator() {
        const paused = await this.creatorHost?.pause?.();
        this._reportCreatorUsage();
        return paused === true;
    }

    async resumeCreator() {
        const resumed = await this.creatorHost?.resume?.();
        this._reportCreatorUsage();
        return resumed === true;
    }

    async restartCreator() {
        if (!this.creatorHost) return false;
        try {
            await this._disposeCreatorHost({ dispatchDestroy: true });
        } finally {
            this.api.releaseObjectTransform?.();
        }
        this.needsUpdate = false;
        this.scheduleTasks = null;
        if (this.destroyed) return false;
        await this._startCreator(this.context.getComponent(), creatorMode(this.context.getComponent()));
        return true;
    }

    getEditorState() {
        return {
            creatorRuntime: this.creatorHost?.getSnapshot?.() || null
        };
    }

    _reportCreatorUsage() {
        const snapshot = this.creatorHost?.getSnapshot?.();
        if (!snapshot) return;
        this.context.reportUsage?.({
            runtimeStatus: snapshot.state,
            runtimeMessage: snapshot.diagnostics?.at?.(-1)?.message || '',
            events: { queued: 0, processed: snapshot.usage?.events || 0 }
        });
    }

    async _disposeCreatorHost({ dispatchDestroy = false } = {}) {
        const host = this.creatorHost;
        if (!host) return false;
        const assetReferenceId = this.creatorAssetReferenceId;
        const shouldDispatch = dispatchDestroy
            && (this.creatorActive || !!this.creatorActivationPromise);
        // Detach first so an in-flight activation cannot mark a terminating
        // host active after its queued destroy callback completes.
        this.creatorHost = null;
        this.creatorActive = false;
        this.creatorAssetReferenceId = null;
        try {
            await host.destroy({ dispatchDestroy: shouldDispatch });
        } finally {
            if (assetReferenceId) this.context.releaseAsset?.(assetReferenceId);
        }
        return true;
    }

    async destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        const behavior = this.behavior;
        this.behavior = null;
        this.needsUpdate = false;
        this.scheduleTasks = null;
        let teardown;
        try {
            // Start both cleanups even if a trusted behavior throws. Wrapping
            // that hook also turns a synchronous exception into a joined task.
            teardown = Promise.allSettled([
                (async () => behavior?.onDestroy?.(this.api))(),
                this._disposeCreatorHost({ dispatchDestroy: true })
            ]);
        } finally {
            // The manager may replace this runtime before asynchronous cleanup
            // settles. Release now, while this generation still owns its pose.
            this.api.releaseObjectTransform?.();
        }
        const results = await teardown;
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
    }
}

const grantOptions = CREATOR_RUNTIME_GRANTS.map((value) => ({ value, label: value }));

export function createBehaviorComponentDefinition() {
    return {
        type: 'behavior',
        version: 2,
        displayName: 'Behavior',
        description: 'Makes the object spin, hover, follow, or run a script.',
        keywords: ['spin', 'rotate', 'hover', 'bob', 'follow', 'patrol', 'jump', 'move', 'script', 'code'],
        category: 'Behavior',
        targets: ['object', 'space'],
        runtimeScope: 'background',
        allowMultiple: true,
        defaultProperties: {
            runtimeVersion: CREATOR_RUNTIME_ABI_VERSION,
            behaviorType: '',
            scriptAsset: null,
            visualGraph: null,
            grants: [],
            quotas: { ...CREATOR_RUNTIME_DEFAULT_QUOTAS },
            properties: {},
            persistentState: {},
            creatorState: {
                abiVersion: CREATOR_RUNTIME_ABI_VERSION,
                contentHash: null,
                stateVersion: 1,
                data: {}
            }
        },
        propertySchema: {
            runtimeVersion: {
                type: 'integer', label: 'Creator ABI version', min: 1, max: 1,
                description: 'Pins script and visual-graph execution to a compatible clone-only ABI.'
            },
            behaviorType: {
                type: 'behavior',
                label: 'Built-in behavior',
                description: 'Trusted behavior type registered by an installed module.'
            },
            scriptAsset: {
                type: 'asset',
                assetKind: 'creator-script',
                label: 'Creator JavaScript',
                description: 'Runs only in an isolated worker under the explicit grants below.'
            },
            visualGraph: {
                type: 'json',
                editor: 'visual-graph',
                label: 'Visual graph',
                description: 'A bounded acyclic graph frontend for the exact same creator ABI.'
            },
            grants: {
                type: 'list',
                label: 'Explicit grants',
                description: 'No creator command, query, timer, storage, random, or log capability is ambient.',
                items: { type: 'enum', options: grantOptions },
                maxItems: CREATOR_RUNTIME_GRANTS.length
            },
            quotas: {
                type: 'struct',
                label: 'Runtime quotas',
                fields: {
                    eventTimeoutMs: { type: 'integer', label: 'Event time (ms)', min: 5, max: 1000 },
                    initTimeoutMs: { type: 'integer', label: 'Compile time (ms)', min: 25, max: 5000 },
                    maxSourceBytes: { type: 'integer', label: 'Source bytes', min: 1024, max: 1048576 },
                    maxMessageBytes: { type: 'integer', label: 'Message bytes', min: 1024, max: 1048576 },
                    maxStorageBytes: { type: 'integer', label: 'Storage bytes', min: 1024, max: 1048576 },
                    maxCommandsPerEvent: { type: 'integer', label: 'Commands / event', min: 1, max: 512 },
                    maxQueriesPerEvent: { type: 'integer', label: 'Queries / event', min: 0, max: 256 },
                    maxEventsPerSecond: { type: 'integer', label: 'Events / second', min: 1, max: 240 },
                    maxTimers: { type: 'integer', label: 'Live timers', min: 0, max: 256 },
                    maxEventDepth: { type: 'integer', label: 'Event depth', min: 1, max: 32 },
                    maxGraphNodes: { type: 'integer', label: 'Graph nodes', min: 1, max: 512 },
                    maxGraphSteps: { type: 'integer', label: 'Graph steps / event', min: 1, max: 2048 },
                    updateRateHz: { type: 'integer', label: 'Update rate (Hz)', min: 1, max: 30 }
                }
            },
            properties: {
                type: 'object',
                label: 'Behavior settings',
                editor: 'behavior-properties'
            },
            persistentState: { type: 'object', label: 'Native persistent state', editor: 'hidden' },
            creatorState: { type: 'object', label: 'Creator runtime state', editor: 'hidden' }
        },
        migrations: {
            1(component) {
                return {
                    ...component,
                    version: 2,
                    properties: {
                        runtimeVersion: CREATOR_RUNTIME_ABI_VERSION,
                        behaviorType: '',
                        scriptAsset: null,
                        visualGraph: null,
                        grants: [],
                        quotas: { ...CREATOR_RUNTIME_DEFAULT_QUOTAS },
                        properties: {},
                        persistentState: {},
                        creatorState: {
                            abiVersion: CREATOR_RUNTIME_ABI_VERSION,
                            contentHash: null,
                            stateVersion: 1,
                            data: {}
                        },
                        ...(isPlainObject(component.properties) ? component.properties : {})
                    }
                };
            }
        },
        validate(component) {
            const properties = component?.properties || {};
            const modes = [
                String(properties.behaviorType || '').trim() ? 'behavior' : null,
                properties.scriptAsset ? 'script' : null,
                properties.visualGraph ? 'graph' : null
            ].filter(Boolean);
            const errors = [];
            if (modes.length > 1) {
                errors.push('Choose only one built-in behavior, creator script, or visual graph');
            }
            if (Number(properties.runtimeVersion) !== CREATOR_RUNTIME_ABI_VERSION) {
                errors.push(`Creator ABI version must be ${CREATOR_RUNTIME_ABI_VERSION}`);
            }
            const grants = normalizeCreatorGrants(properties.grants);
            if (grants.length !== (Array.isArray(properties.grants) ? properties.grants.length : 0)) {
                errors.push('Creator grants contain an unknown or duplicate capability');
            }
            if (properties.visualGraph) {
                errors.push(...validateCreatorGraph(properties.visualGraph, properties.quotas).errors);
            }
            return errors;
        },
        requiresRuntimeRestage(previous, next) {
            return !creatorStateOnlyChange(previous, next);
        },
        actions: {
            pause: (runtime) => runtime.pauseCreator(),
            resume: (runtime) => runtime.resumeCreator(),
            restart: (runtime) => runtime.restartCreator()
        },
        runtimeControls: [
            {
                type: 'button', action: 'pause', label: 'Pause creator runtime',
                visibleWhen: (properties) => !!(properties.scriptAsset || properties.visualGraph),
                description: 'Debugger pause: stops event delivery while keeping state inspectable.'
            },
            {
                type: 'button', action: 'resume', label: 'Resume creator runtime',
                visibleWhen: (properties) => !!(properties.scriptAsset || properties.visualGraph)
            },
            {
                type: 'button', action: 'restart', label: 'Restart creator runtime',
                visibleWhen: (properties) => !!(properties.scriptAsset || properties.visualGraph),
                description: 'Terminates the worker and reloads the pinned content hash and persisted state.'
            },
            {
                type: 'creator-diagnostics', stateKey: 'creatorRuntime',
                visibleWhen: (properties) => !!(properties.scriptAsset || properties.visualGraph)
            }
        ],
        createRuntime: (context) => new BehaviorComponentRuntime(context)
    };
}
