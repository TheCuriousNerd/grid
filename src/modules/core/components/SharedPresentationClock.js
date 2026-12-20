// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    createSharedPlaybackReplication,
    createSharedPlaybackState,
    resolveSharedPlaybackState,
    sharedPlaybackResolveNow,
    sharedPlaybackSampleClock
} from './SharedPlaybackReplication.js';

export const SHARED_PRESENTATION_CLOCK_COMPONENT_ID =
    'core:shared-presentation-clock';
export const SHARED_PRESENTATION_WRAP_SECONDS = 24 * 60 * 60;

function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function monotonicNow() {
    const value = globalThis.performance?.now?.();
    return Number.isFinite(value) ? value : Date.now();
}

export function wrapSharedPresentationSeconds(value) {
    const seconds = finite(value, 0);
    return ((seconds % SHARED_PRESENTATION_WRAP_SECONDS)
        + SHARED_PRESENTATION_WRAP_SECONDS) % SHARED_PRESENTATION_WRAP_SECONDS;
}

export function sharedPresentationElapsedSeconds(nowSeconds, epochMilliseconds = null) {
    const now = wrapSharedPresentationSeconds(nowSeconds);
    const epoch = Number(epochMilliseconds);
    if (!Number.isFinite(epoch) || epoch < 0) return now;
    return wrapSharedPresentationSeconds(now - epoch / 1000);
}

function localPublicKey(grid) {
    const users = grid.modules.get('core.users')?.api;
    return users?.getCurrentUser?.()?.publicKey
        || users?.getPublicKey?.()
        || null;
}

/**
 * Resolve one stable space identity for both the owner's local layer and a
 * visitor's collision-remapped runtime layer. Plaza deliberately has no
 * person-authority clock.
 *
 * `runtimeLayerId` is the local composition id. It may be negative for a
 * visiting layer even though the resulting wire identity always uses the
 * owner's non-negative layer id.
 */
export function resolveSharedPresentationClockIdentity(grid, runtimeLayerId = null) {
    const spaces = grid.modules.get('core.spaces')?.api;
    const context = spaces?.getContext?.() || null;
    const activeLayer = Number(spaces?.getActiveLayer?.());
    let layerId = runtimeLayerId === null || runtimeLayerId === undefined
        ? activeLayer
        : Number(runtimeLayerId);
    if (!Number.isSafeInteger(layerId)) return null;
    const isActiveRuntimeLayer = layerId === activeLayer;
    const layerContext = spaces?.getLayerContext?.(layerId)
        || (isActiveRuntimeLayer ? context : null);
    if (!layerContext || layerContext.type === 'plaza') return null;

    let layerOwner = spaces?.getLayerInfo?.(layerId)?.owner
        || layerContext.owner
        || (isActiveRuntimeLayer ? context?.owner : null)
        || null;
    if (layerContext.type === 'visiting' && layerId < 0) {
        layerId = Number(layerContext.targetLayer);
        layerOwner = layerContext.owner || null;
    }
    if (!Number.isSafeInteger(layerId) || layerId < 0
        || typeof layerOwner !== 'string' || !layerOwner) return null;
    return {
        version: 1,
        layerOwner,
        layerId,
        targetKind: 'space',
        targetId: String(layerId),
        componentId: SHARED_PRESENTATION_CLOCK_COMPONENT_ID
    };
}

const CLOCK_DEFINITION = Object.freeze({
    type: 'shared-presentation-clock',
    version: 1,
    propertySchema: Object.freeze({}),
    replication: createSharedPlaybackReplication({ snapshotHz: 2 })
});

/**
 * One sparse layer-owner phase anchor for stateless presentation.
 *
 * The owner's phase is derived from its clock, then sent through signed
 * component replication. A visitor in another server clock domain anchors the
 * received phase to local monotonic time instead of interpreting the owner's
 * absolute timestamp in its own domain.
 */
class SharedPresentationClockRuntime {
    constructor(grid, replication, identity, identityKey) {
        this.grid = grid;
        this.replication = replication;
        this.identity = identity;
        this.identityKey = identityKey;
        this.disposer = null;
        this.generation = 0;
        this.anchorSeconds = 0;
        this.anchorMonotonic = monotonicNow();
        this.hasAuthorityAnchor = false;
        this.context = {
            grid,
            replication: Object.freeze({
                isEnabled: () => !!this.replication,
                isShared: () => !!this.identity,
                isAuthority: () => !!this.identity
                    && this.replication?.isAuthority?.(this.identity) === true
            })
        };
    }

    _authoritySeconds() {
        const network = this.grid.modules.get('core.network')?.api;
        const milliseconds = Number(network?.getNetworkTime?.(Date.now()));
        return wrapSharedPresentationSeconds(
            (Number.isFinite(milliseconds) ? milliseconds : Date.now()) / 1000
        );
    }

    _anchoredSeconds() {
        const elapsed = Math.max(0, monotonicNow() - this.anchorMonotonic) / 1000;
        return wrapSharedPresentationSeconds(this.anchorSeconds + elapsed);
    }

    isAuthority() {
        return !!this.identity
            && this.replication?.isAuthority?.(this.identity) === true;
    }

    getSnapshot() {
        if (this.isAuthority()) {
            return {
                time: this._authoritySeconds(),
                synchronized: true,
                source: 'authority'
            };
        }
        if (this.identity && this.hasAuthorityAnchor) {
            return {
                time: this._anchoredSeconds(),
                synchronized: true,
                source: 'replicated-authority'
            };
        }
        return {
            time: wrapSharedPresentationSeconds(Date.now() / 1000),
            synchronized: false,
            source: 'local-fallback'
        };
    }

    usesSharedPlayback() {
        return !!this.identity;
    }

    captureReplicatedState() {
        const clock = sharedPlaybackSampleClock(this.context, null);
        return createSharedPlaybackState({
            enabled: true,
            time: this._authoritySeconds(),
            playing: true,
            rate: 1,
            sampledAt: clock.now,
            clockSynchronized: clock.synchronized,
            clockId: clock.id,
            phaseAge: 0
        });
    }

    applyReplicatedState(state) {
        const resolved = resolveSharedPlaybackState(state, {
            now: sharedPlaybackResolveNow(this.context, state)
        });
        this.anchorSeconds = wrapSharedPresentationSeconds(resolved.time);
        this.anchorMonotonic = monotonicNow();
        this.hasAuthorityAnchor = true;
        return true;
    }

    async _initialize(generation) {
        if (generation !== this.generation || !this.identity) return false;
        const restored = await this.replication
            ?.restoreRegisteredRuntime?.(this.identity) === true;
        if (generation !== this.generation || !this.identity) return false;
        if (this.isAuthority()) {
            await this.replication.publishBaseline(
                this.identity,
                this.captureReplicatedState(),
                restored ? { preserveRevision: true } : {}
            );
        }
        return true;
    }

    start() {
        if (!this.identity || !this.replication || this.disposer) return false;
        this.generation++;
        this.hasAuthorityAnchor = false;
        const acquire = this.identity.layerOwner === localPublicKey(this.grid);
        this.disposer = this.replication.registerRuntime({
            identity: this.identity,
            definition: CLOCK_DEFINITION,
            runtime: this,
            ownerPublicKey: this.identity.layerOwner,
            acquire
        });
        const generation = this.generation;
        queueMicrotask(() => {
            void this._initialize(generation).catch((error) => {
                if (generation === this.generation) {
                    console.warn('[Components] Shared presentation clock failed:', error);
                }
            });
        });
        return true;
    }

    destroy({ forgetIdentity = false } = {}) {
        const identity = this.identity;
        this.generation++;
        this.disposer?.();
        this.disposer = null;
        if (forgetIdentity && identity) {
            this.replication?.forgetIdentity?.(identity);
        }
        this.identity = null;
        this.identityKey = '';
        this.hasAuthorityAnchor = false;
    }
}

function identityKey(identity) {
    return identity ? JSON.stringify([
        identity.layerOwner,
        identity.layerId,
        identity.targetKind,
        identity.targetId,
        identity.componentId
    ]) : '';
}

function localFallbackSnapshot() {
    return {
        time: wrapSharedPresentationSeconds(Date.now() / 1000),
        synchronized: false,
        source: 'local-fallback'
    };
}

/**
 * Sparse presentation clocks keyed by stable layer identity.
 *
 * A renderer can compose several local or visiting layers at once. Their
 * runtime layer ids are local implementation details and can differ between
 * peers, so each visible/loaded layer maps to the owner's stable wire identity
 * before a clock is registered. Consumers select by their entity/component
 * host layer; the active layer remains the compatibility default for
 * space-global effects and newly authored epochs.
 */
export class SharedPresentationClock {
    constructor(grid, replication) {
        this.grid = grid;
        this.replication = replication;
        this.entries = new Map();
        this.layerKeys = new Map();
    }

    _runtimeLayerIds() {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const ids = new Set();
        const add = (value) => {
            const id = Number(value);
            if (Number.isSafeInteger(id)) ids.add(id);
        };
        for (const id of spaces?.getLoadedLayerIds?.() || []) add(id);
        for (const id of spaces?.getVisibleLayerIds?.() || []) add(id);
        add(spaces?.getActiveLayer?.());
        return [...ids];
    }

    _resolveRuntimeLayer(selector = null) {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (selector !== null && selector !== undefined && selector !== ''
            && typeof selector !== 'object'
            && Number.isSafeInteger(Number(selector))) return Number(selector);
        if (selector && typeof selector === 'object') {
            if (selector.layerId !== null && selector.layerId !== undefined
                && selector.layerId !== ''
                && Number.isSafeInteger(Number(selector.layerId))) {
                return Number(selector.layerId);
            }
            const entityId = selector.entityId
                ?? selector.objectId
                ?? (selector.target?.kind === 'object' ? selector.target.id : null);
            if (entityId !== null && entityId !== undefined) {
                const resolvedLayer = spaces?.getEntityLayerId?.(entityId);
                if (resolvedLayer !== null && resolvedLayer !== undefined
                    && resolvedLayer !== '') {
                    const entityLayer = Number(resolvedLayer);
                    if (Number.isSafeInteger(entityLayer)) return entityLayer;
                }
            }
            if (selector.target?.kind === 'space') {
                const targetLayer = Number(selector.target.id);
                if (Number.isSafeInteger(targetLayer)) return targetLayer;
            }
        }
        const activeLayer = Number(spaces?.getActiveLayer?.());
        return Number.isSafeInteger(activeLayer) ? activeLayer : null;
    }

    _entryForLayer(runtimeLayerId) {
        if (!Number.isSafeInteger(Number(runtimeLayerId))) return null;
        const layerKey = this.layerKeys.get(Number(runtimeLayerId));
        if (layerKey) return this.entries.get(layerKey) || null;
        const identity = resolveSharedPresentationClockIdentity(
            this.grid,
            Number(runtimeLayerId)
        );
        return this.entries.get(identityKey(identity)) || null;
    }

    get identity() {
        return this._entryForLayer(this._resolveRuntimeLayer())?.identity || null;
    }

    get identityKey() {
        return identityKey(this.identity);
    }

    getIdentity(candidate) {
        return this.entries.get(identityKey(candidate))?.identity || null;
    }

    hasIdentity(candidate) {
        return !!this.getIdentity(candidate);
    }

    isAuthority(selector = null) {
        return this._entryForLayer(this._resolveRuntimeLayer(selector))
            ?.isAuthority?.() === true;
    }

    usesSharedPlayback(selector = null) {
        return !!this._entryForLayer(this._resolveRuntimeLayer(selector));
    }

    getSnapshot(selector = null) {
        return this._entryForLayer(this._resolveRuntimeLayer(selector))
            ?.getSnapshot?.() || localFallbackSnapshot();
    }

    // Compatibility helpers for focused clock tests and callers that operate
    // on the active layer explicitly.
    captureReplicatedState() {
        return this._entryForLayer(this._resolveRuntimeLayer())
            ?.captureReplicatedState?.() || null;
    }

    applyReplicatedState(state) {
        return this._entryForLayer(this._resolveRuntimeLayer())
            ?.applyReplicatedState?.(state) || false;
    }

    sync() {
        const desired = new Map();
        const nextLayerKeys = new Map();
        for (const runtimeLayerId of this._runtimeLayerIds()) {
            const identity = resolveSharedPresentationClockIdentity(
                this.grid,
                runtimeLayerId
            );
            const key = identityKey(identity);
            if (!key) continue;
            nextLayerKeys.set(runtimeLayerId, key);
            if (!desired.has(key)) desired.set(key, identity);
        }

        let changed = this.layerKeys.size !== nextLayerKeys.size
            || [...nextLayerKeys].some(([layerId, key]) =>
                this.layerKeys.get(layerId) !== key);

        for (const [key, entry] of [...this.entries]) {
            if (desired.has(key)) continue;
            entry.destroy({ forgetIdentity: true });
            this.entries.delete(key);
            changed = true;
        }
        for (const [key, identity] of desired) {
            if (this.entries.has(key)) continue;
            const entry = new SharedPresentationClockRuntime(
                this.grid,
                this.replication,
                identity,
                key
            );
            this.entries.set(key, entry);
            entry.start();
            changed = true;
        }
        this.layerKeys = nextLayerKeys;
        return changed;
    }

    destroy({ preserveReplication = false } = {}) {
        for (const entry of this.entries.values()) {
            entry.destroy({ forgetIdentity: preserveReplication !== true });
        }
        this.entries.clear();
        this.layerKeys.clear();
    }
}
