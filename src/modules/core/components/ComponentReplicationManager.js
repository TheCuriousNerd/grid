// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    COMPONENT_REPLICATION_PROTOCOL_VERSION,
    DEFAULT_REPLICATION_BUDGETS,
    ReplicationMode,
    RuntimeAuthorityPolicy,
    RuntimeCommandAccess,
    createSimulationIdentity,
    interpolateReplicationState,
    mergeReplicationState,
    normalizeComponentReplicationDefinition,
    simulationIdentityKey
} from './ComponentReplicationContract.js';

export const COMPONENT_REPLICATION_MESSAGE_TYPE = 'component-runtime-v1';
export const INTERNAL_BASELINE_REQUEST_COMMAND = '@baseline-request';

export const ReplicationPacketKind = Object.freeze({
    BASELINE: 'baseline',
    DELTA: 'delta',
    EVENT: 'event',
    COMMAND: 'command',
    REJECT: 'reject'
});

const PACKET_KIND_SET = new Set(Object.values(ReplicationPacketKind));
const AUTHORITY_PACKET_KINDS = new Set([
    ReplicationPacketKind.BASELINE,
    ReplicationPacketKind.DELTA,
    ReplicationPacketKind.EVENT,
    ReplicationPacketKind.REJECT
]);
const ORDERED_STATE_PACKET_KINDS = new Set([
    ReplicationPacketKind.BASELINE,
    ReplicationPacketKind.DELTA,
    ReplicationPacketKind.EVENT
]);
const OPAQUE_PACKET_KINDS = new Set([
    ReplicationPacketKind.BASELINE,
    ReplicationPacketKind.DELTA,
    ReplicationPacketKind.EVENT
]);

export const DEFAULT_REPLICATION_MANAGER_LIMITS = Object.freeze({
    maxClockSkewMs: 60_000,
    maxPacketAgeMs: 5 * 60_000,
    maxDedupeEntries: 2048,
    maxInterpolationSamples: 32,
    maxGapBufferPackets: 128,
    maxOpaqueIdentities: 512,
    maxOpaquePackets: 4096,
    maxOpaqueBytes: 4 * 1024 * 1024,
    opaqueTtlMs: 5 * 60_000,
    predictionTtlMs: 15_000,
    baselineRequestCooldownMs: 1000,
    globalMessagesPerSecond: 512,
    globalMessageBurst: 1024,
    globalBytesPerSecond: 2 * 1024 * 1024,
    globalByteBurst: 4 * 1024 * 1024,
    spaceMessagesPerSecond: 128,
    spaceMessageBurst: 256,
    spaceBytesPerSecond: 512 * 1024,
    spaceByteBurst: 1024 * 1024
});

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function cloneValue(value, fallback = null) {
    if (value === undefined) return fallback;
    try {
        return structuredClone(value);
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return fallback;
        }
    }
}

function safeError(error) {
    return error?.message || String(error || 'Unknown replication error');
}

function codeUnitCompare(left, right) {
    const a = String(left);
    const b = String(right);
    if (a === b) return 0;
    return a < b ? -1 : 1;
}

function jsonBytes(value) {
    let encoded;
    try {
        encoded = JSON.stringify(value);
    } catch {
        return Infinity;
    }
    if (typeof encoded !== 'string') return Infinity;
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(encoded).byteLength;
    // UTF-8 byte count without relying on Node-only Buffer.
    return unescape(encodeURIComponent(encoded)).length;
}

function positiveSafeInteger(value, fallback = null) {
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function nonNegativeSafeInteger(value, fallback = null) {
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : fallback;
}

function normalizedReason(value, fallback) {
    const text = typeof value === 'string' ? value.trim() : '';
    return (text || fallback).slice(0, 1024);
}

function normalizedClockId(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') return false;
    const id = value.trim();
    return id && id.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(id)
        ? id
        : false;
}

function randomId(randomUUID, prefix = 'rep') {
    try {
        const value = randomUUID?.();
        if (typeof value === 'string' && value) return value;
    } catch { /* deterministic fallback below */ }
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function cloneDiagnostics(value) {
    return cloneValue(value, {});
}

class TokenBucket {
    constructor(rate, burst, now) {
        this.rate = Math.max(0, Number(rate) || 0);
        this.capacity = Math.max(0, Number(burst) || 0);
        this.tokens = this.capacity;
        this.updatedAt = now;
    }

    refill(now) {
        const elapsed = Math.max(0, Number(now) - Number(this.updatedAt)) / 1000;
        this.updatedAt = now;
        this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.rate);
    }

    canConsume(amount, now) {
        this.refill(now);
        return this.tokens + 1e-9 >= amount;
    }

    consume(amount, now) {
        if (!this.canConsume(amount, now)) return false;
        this.tokens -= amount;
        return true;
    }
}

function createDiagnostics(now) {
    return {
        createdAt: now,
        updatedAt: now,
        status: 'registered',
        authorityOwner: null,
        authorityEpoch: 0,
        tick: 0,
        revision: 0,
        latencyMs: null,
        messagesSent: 0,
        messagesReceived: 0,
        bytesSent: 0,
        bytesReceived: 0,
        droppedPackets: 0,
        duplicatePackets: 0,
        stalePackets: 0,
        gapCount: 0,
        baselineRequests: 0,
        rejectedCommands: 0,
        acceptedCommands: 0,
        predictions: 0,
        reconciliations: 0,
        divergence: 0,
        opaquePackets: 0,
        interpolationSamples: 0,
        lastReject: null,
        lastGap: null,
        lastError: null
    };
}

function authorityForContract(identity, replication, options = {}) {
    if (replication.runtime.authority === RuntimeAuthorityPolicy.OBJECT_OWNER) {
        // Object-owner authority is a distinct authored principal. Falling
        // back to the layer owner silently widens authority for guest-owned
        // objects, so integrations must resolve the live object owner.
        return typeof options.objectOwnerPublicKey === 'string'
            ? options.objectOwnerPublicKey : '';
    }
    if (replication.runtime.authority === RuntimeAuthorityPolicy.DESIGNATED) {
        return String(options.designatedAuthorityPublicKey
            || options.authorityPublicKey || '');
    }
    return String(options.authorityPublicKey || identity.layerOwner || '');
}

function normalizeInterestedPeer(raw) {
    if (typeof raw === 'string' && raw) return { peerId: raw, publicKey: null };
    if (!isPlainObject(raw)) return null;
    const peerId = String(raw.peerId || raw.id || '');
    if (!peerId) return null;
    return {
        peerId,
        publicKey: typeof raw.publicKey === 'string' && raw.publicKey ? raw.publicKey : null
    };
}

export class ComponentReplicationError extends Error {
    constructor(message, code = 'COMPONENT_REPLICATION_ERROR', details = null) {
        super(String(message || 'Component replication failed'));
        this.name = 'ComponentReplicationError';
        this.code = code;
        this.details = cloneValue(details, details);
    }
}

/**
 * Bounded runtime replication kernel.
 *
 * Required integration is injected instead of importing core.network,
 * core.spaces, or core.components. This keeps transport verification and unit
 * tests deterministic, and lets module reload replace those dependencies.
 */
export class ComponentReplicationManager {
    constructor(options = {}) {
        this.now = typeof options.now === 'function' ? options.now : () => Date.now();
        // Wire timestamps use the server-aligned clock when available. Keep
        // budgets, TTLs, and maintenance on the local clock so acquiring a
        // clock sample cannot discontinuously refill or stall token buckets.
        this.networkNow = typeof options.networkNow === 'function'
            ? options.networkNow : this.now;
        this.getNetworkClockId = typeof options.getNetworkClockId === 'function'
            ? options.getNetworkClockId : () => null;
        this.randomUUID = typeof options.randomUUID === 'function'
            ? options.randomUUID
            : () => globalThis.crypto?.randomUUID?.();
        this.getLocalPublicKey = typeof options.getLocalPublicKey === 'function'
            ? options.getLocalPublicKey : () => null;
        this.getPeerPublicKey = typeof options.getPeerPublicKey === 'function'
            ? options.getPeerPublicKey : () => null;
        this.resolvePeerForPublicKey = typeof options.resolvePeerForPublicKey === 'function'
            ? options.resolvePeerForPublicKey : () => null;
        this.listInterestedPeers = typeof options.listInterestedPeers === 'function'
            ? options.listInterestedPeers : () => [];
        this.sendSigned = typeof options.sendSigned === 'function'
            ? options.sendSigned : async () => false;
        this.subscribeSigned = typeof options.subscribeSigned === 'function'
            ? options.subscribeSigned : null;
        this.validateProvenanceHook = typeof options.validateProvenance === 'function'
            ? options.validateProvenance : null;
        this.validateAuthorityTransition = typeof options.validateAuthorityTransition === 'function'
            ? options.validateAuthorityTransition : null;
        this.validateCommandPermission = typeof options.validateCommandPermission === 'function'
            ? options.validateCommandPermission : null;
        this.onDiagnostic = typeof options.onDiagnostic === 'function'
            ? options.onDiagnostic : null;
        this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
        this.reportUsageHook = typeof options.reportUsage === 'function'
            ? options.reportUsage : null;
        this.setInterval = typeof options.setInterval === 'function'
            ? options.setInterval : globalThis.setInterval?.bind(globalThis);
        this.clearInterval = typeof options.clearInterval === 'function'
            ? options.clearInterval : globalThis.clearInterval?.bind(globalThis);
        this.limits = {
            ...DEFAULT_REPLICATION_MANAGER_LIMITS,
            ...(isPlainObject(options.limits) ? options.limits : {})
        };

        this.records = new Map();
        this.opaque = new Map();
        this.opaquePacketCount = 0;
        this.opaqueBytes = 0;
        this.buckets = new Map();
        this.destroyed = false;
        this.started = false;
        this.transportDisposer = null;
        this.maintenanceTimer = null;
        this.maintenanceIntervalMs = null;
        this.maintenanceCursor = 0;
        this.commandSessionId = randomId(this.randomUUID, 'command-session');
        this.reloadState = new Map();
        for (const entry of Array.isArray(options.reloadState) ? options.reloadState : []) {
            try {
                const identity = createSimulationIdentity(entry?.identity);
                this.reloadState.set(simulationIdentityKey(identity), {
                    identity,
                    authorityPublicKey: String(entry.authorityPublicKey || ''),
                    epoch: positiveSafeInteger(entry.epoch, 1),
                    role: String(entry.role || 'follower'),
                    tick: nonNegativeSafeInteger(entry.tick, 0),
                    stateRevision: nonNegativeSafeInteger(entry.stateRevision, 0),
                    hasState: entry.hasState === true,
                    currentState: cloneValue(entry.currentState, null),
                    incoming: cloneValue(entry.incoming, null)
                });
            } catch { /* ignore stale or malformed hot-reload entries */ }
        }
        this.globalDiagnostics = createDiagnostics(this.now());
        this.globalDiagnostics.status = 'idle';
    }

    start() {
        if (this.destroyed) return false;
        if (this.started) return true;
        this.started = true;
        this.globalDiagnostics.status = 'running';
        this._bindTransport();
        this._refreshMaintenanceTimer();
        return true;
    }

    _maintenanceCadenceMs() {
        let fastestSnapshotHz = 0;
        for (const record of this.records.values()) {
            if (!record.registered || !record.replication
                || record.replication.runtime.mode === ReplicationMode.LOCAL_ONLY) continue;
            fastestSnapshotHz = Math.max(
                fastestSnapshotHz,
                Number(record.replication.runtime.snapshotHz) || 0
            );
        }
        // Maintenance also owns expiry, prediction timeouts, and late-follower
        // baseline retries, so retain the historical one-second heartbeat when
        // there is no shared runtime. A registered runtime tightens that
        // heartbeat to its declared snapshot cadence, bounded by the contract's
        // 60 Hz ceiling.
        return fastestSnapshotHz > 0
            ? Math.max(1000 / 60, Math.min(1000, 1000 / fastestSnapshotHz))
            : 1000;
    }

    _refreshMaintenanceTimer() {
        if (!this.started || this.destroyed || !this.setInterval) return false;
        const intervalMs = this._maintenanceCadenceMs();
        if (this.maintenanceTimer !== null
            && this.maintenanceIntervalMs === intervalMs) return false;
        if (this.maintenanceTimer !== null) {
            this.clearInterval?.(this.maintenanceTimer);
            this.maintenanceTimer = null;
        }
        this.maintenanceIntervalMs = intervalMs;
        this.maintenanceTimer = this.setInterval(() => {
            void this._maintenance().catch((error) => this._recordGlobalError(error));
        }, intervalMs);
        this.maintenanceTimer?.unref?.();
        return true;
    }

    _bindTransport() {
        if (this.destroyed || !this.started || !this.subscribeSigned
            || this.transportDisposer) return false;
        try {
            const disposer = this.subscribeSigned(
                COMPONENT_REPLICATION_MESSAGE_TYPE,
                (message) => {
                    const packet = message?.payload?.packet ?? message?.packet ?? message?.payload;
                    void this.receive(packet, message).catch((error) => {
                        this._recordGlobalError(error);
                    });
                }
            );
            if (typeof disposer === 'function') this.transportDisposer = disposer;
            return typeof disposer === 'function';
        } catch (error) {
            this._recordGlobalError(error);
            return false;
        }
    }

    unbindTransport() {
        const disposer = this.transportDisposer;
        this.transportDisposer = null;
        if (typeof disposer !== 'function') return false;
        try {
            disposer();
            return true;
        } catch (error) {
            this._recordGlobalError(error);
            return false;
        }
    }

    rebindTransport() {
        if (this.destroyed || !this.started) return false;
        this.unbindTransport();
        const rebound = this._bindTransport();
        if (rebound) this._rebaselineFollowersAfterTransportChange();
        return rebound;
    }

    _rebaselineFollowersAfterTransportChange() {
        for (const record of this.records.values()) {
            if (!record.registered || !record.runtime
                || record.role !== 'follower'
                || record.replication?.runtime?.mode === ReplicationMode.LOCAL_ONLY
                || !this._isRuntimeActive(record)) continue;

            // A network-module reload can assign either endpoint a new peer id
            // and clears the replacement manager's verified-signer cache. Keep
            // presenting the last applied state, but make the ordered stream
            // accept one fresh authority baseline (including a sequence that
            // restarted for a new peer id) and let maintenance retry until the
            // replacement socket has finished identifying.
            const previousStream = record.incoming;
            record.incoming = {
                epoch: record.epoch,
                lastSequence: 0,
                hasBaseline: false,
                revision: 0
            };
            record.gapBuffer = [];
            record.interpolationBuffer = [];
            record.lastBaselineRequestAt = -Infinity;
            record.diagnostics.status = 'awaiting-baseline';
            record.diagnostics.updatedAt = this.now();
            this._diagnostic(record, 'transport-rebaseline-requested', {
                lastSequence: previousStream.lastSequence,
                revision: previousStream.revision
            });
            void this._requestBaseline(record).catch((error) =>
                this._recordError(record, error, 'transport-rebaseline-failed'));
        }
    }

    registerRuntime(options = {}) {
        this._assertAlive();
        const identity = createSimulationIdentity(options.identity);
        const key = simulationIdentityKey(identity);
        const replication = normalizeComponentReplicationDefinition(
            options.definition || options.replication || {},
            { propertySchema: options.propertySchema || options.definition?.propertySchema || {} }
        );
        const authorityPublicKey = authorityForContract(identity, replication, options);
        const objectOwnerPublicKey = typeof options.objectOwnerPublicKey === 'string'
            ? options.objectOwnerPublicKey : '';
        const explicitOwnerPublicKey = typeof options.ownerPublicKey === 'string'
            ? options.ownerPublicKey : '';
        const ownerPublicKey = explicitOwnerPublicKey
            || objectOwnerPublicKey
            || (identity.targetKind === 'space' ? identity.layerOwner : '');
        if (replication.runtime.authority === RuntimeAuthorityPolicy.DESIGNATED
            && !authorityPublicKey) {
            throw new ComponentReplicationError(
                'A designated-authority runtime requires authorityPublicKey',
                'COMPONENT_AUTHORITY_REQUIRED',
                { identity }
            );
        }
        if (replication.runtime.authority === RuntimeAuthorityPolicy.OBJECT_OWNER
            && (!objectOwnerPublicKey || ownerPublicKey !== objectOwnerPublicKey)) {
            throw new ComponentReplicationError(
                'An object-owner runtime requires the current object owner public key',
                'COMPONENT_OBJECT_OWNER_REQUIRED',
                { identity }
            );
        }
        const now = this.now();
        const previous = this.records.get(key);
        const replacementHasState = !!previous && previous.currentState !== null;
        const carried = previous ? null : this.reloadState.get(key) || null;
        if (carried) this.reloadState.delete(key);
        const generation = (previous?.generation || 0) + 1;
        const carriedEpoch = positiveSafeInteger(carried?.epoch, 1);
        const epoch = positiveSafeInteger(
            options.epoch,
            carried
                ? options.acquire === true && carried.role === 'authority'
                    ? carriedEpoch + 1
                    : carriedEpoch
                : previous?.epoch || 1
        );
        const record = previous || this._createRecord(identity, key, now);
        record.identity = identity;
        record.replication = replication;
        record.runtime = options.runtime || null;
        record.ownerPublicKey = ownerPublicKey;
        record.authorityPublicKey = authorityPublicKey;
        record.epoch = epoch;
        if (carried) {
            record.tick = carried.tick;
            record.stateRevision = carried.stateRevision;
            record.currentState = carried.hasState
                ? cloneValue(carried.currentState, null)
                : null;
            record.pendingReloadState = carried.hasState;
            record.incoming = isPlainObject(carried.incoming)
                ? cloneValue(carried.incoming, record.incoming)
                : record.incoming;
        } else if (replacementHasState) {
            // Space snapshot reconciliation can replace an object runtime while
            // the replication manager (and its same-identity record) remains
            // live. Restore the last validated authority state into the new
            // runtime just like a core.components hot reload; otherwise the
            // rebuilt object stays at authored defaults while the record still
            // believes its old runtime already consumed the baseline.
            record.pendingReloadState = true;
        }
        record.generation = generation;
        record.registered = true;
        record.reportUsage = typeof options.reportUsage === 'function'
            ? options.reportUsage : null;
        record.diagnostics.authorityOwner = authorityPublicKey;
        record.diagnostics.authorityEpoch = epoch;
        record.diagnostics.tick = record.tick;
        record.diagnostics.revision = record.stateRevision;
        record.diagnostics.status = replication.runtime.mode === ReplicationMode.LOCAL_ONLY
            ? 'local-only' : 'follower';
        record.authorityController?.abort?.('runtime-registration-replaced');
        record.authorityController = new AbortController();
        record.role = replication.runtime.mode === ReplicationMode.LOCAL_ONLY
            ? 'local' : 'follower';
        record.lastSnapshotAt = -Infinity;
        record.snapshotPublishPending = false;
        this.records.set(key, record);
        this._refreshMaintenanceTimer();

        if (options.acquire === true && replication.runtime.mode !== ReplicationMode.LOCAL_ONLY) {
            this.acquireAuthority(identity, {
                publicKey: authorityPublicKey,
                epoch,
                tick: options.tick,
                reason: 'registration'
            });
        }
        queueMicrotask(() => {
            if (!this.destroyed && this.records.get(key)?.generation === generation) {
                void this.replayOpaque(identity);
                // A fresh follower may be the first signed message the owner
                // sees from a visiting peer. Proactively requesting a baseline
                // both proves that peer's signer and avoids waiting for an
                // unrelated runtime mutation before late-join convergence.
                if (this.started
                    && record.replication?.runtime?.mode !== ReplicationMode.LOCAL_ONLY
                    && record.role !== 'authority'
                    && this._isRuntimeActive(record)
                    && record.incoming?.hasBaseline !== true) {
                    void this._requestBaseline(record).catch((error) =>
                        this._recordError(record, error, 'initial-baseline-request-failed'));
                }
            }
        });

        let active = true;
        return () => {
            if (!active) return false;
            active = false;
            const live = this.records.get(key);
            if (!live || live.generation !== generation) return false;
            live.registered = false;
            live.runtime = null;
            live.replication = null;
            live.reportUsage = null;
            live.role = 'unavailable';
            live.authorityController?.abort?.('runtime-unregistered');
            live.diagnostics.status = 'definition-unavailable';
            live.diagnostics.updatedAt = this.now();
            this._refreshMaintenanceTimer();
            return true;
        };
    }

    async restoreRegisteredRuntime(rawIdentity) {
        const record = this._requireRecord(rawIdentity);
        if (!record.pendingReloadState) return false;
        record.pendingReloadState = false;
        const state = cloneValue(record.currentState, null);
        await this._validateState(record, state, { kind: 'hot-reload-restore' });
        await this._applyState(record, state, {
            baseline: true,
            reset: true,
            restored: true,
            tick: record.tick,
            revision: record.stateRevision,
            provenance: { local: true, hotReload: true }
        });
        return true;
    }

    exportReloadState() {
        return [...this.records.values()]
            .filter((record) => record.registered && record.replication
                && record.replication.runtime.mode !== ReplicationMode.LOCAL_ONLY)
            .map((record) => ({
                identity: cloneValue(record.identity, null),
                authorityPublicKey: record.authorityPublicKey,
                epoch: record.epoch,
                role: record.role,
                tick: record.tick,
                stateRevision: record.stateRevision,
                hasState: record.currentState !== null,
                currentState: cloneValue(record.currentState, null),
                incoming: cloneValue(record.incoming, null)
            }));
    }

    _createRecord(identity, key, now) {
        return {
            key,
            identity,
            replication: null,
            runtime: null,
            ownerPublicKey: identity.targetKind === 'space' ? identity.layerOwner : '',
            authorityPublicKey: identity.layerOwner,
            epoch: 1,
            role: 'unavailable',
            registered: false,
            generation: 0,
            tick: 0,
            stateRevision: 0,
            currentState: null,
            pendingReloadState: false,
            authorityController: new AbortController(),
            incoming: {
                epoch: 0,
                lastSequence: 0,
                hasBaseline: false,
                revision: 0
            },
            outgoingPeers: new Map(),
            fanoutCursor: 0,
            commandSequence: 0,
            outboundCommandTail: Promise.resolve(),
            incomingCommandSequences: new Map(),
            outboundTail: Promise.resolve(),
            lastSnapshotAt: -Infinity,
            snapshotPublishPending: false,
            seenPacketIds: new Map(),
            seenCommandIds: new Map(),
            gapBuffer: [],
            interpolationBuffer: [],
            pendingPredictions: new Map(),
            lastBaselineRequestAt: -Infinity,
            lastBaselinePacket: null,
            reportUsage: null,
            diagnostics: createDiagnostics(now)
        };
    }

    forgetIdentity(rawIdentity) {
        const key = this._key(rawIdentity);
        const record = this.records.get(key);
        if (!record) return false;
        record.authorityController?.abort?.('replication-identity-forgotten');
        this.records.delete(key);
        this._dropOpaqueIdentity(key);
        for (const bucketKey of [...this.buckets.keys()]) {
            if (bucketKey.includes(`:${key}:`)) this.buckets.delete(bucketKey);
        }
        this._refreshMaintenanceTimer();
        return true;
    }

    getRecord(rawIdentity) {
        try {
            return this.records.get(this._key(rawIdentity)) || null;
        } catch {
            return null;
        }
    }

    isAuthority(rawIdentity) {
        const record = this.getRecord(rawIdentity);
        return !!record && record.registered && record.role === 'authority'
            && record.replication?.runtime?.mode !== ReplicationMode.LOCAL_ONLY
            && record.authorityPublicKey === this.getLocalPublicKey();
    }

    acquireAuthority(rawIdentity, options = {}) {
        const record = this._requireRecord(rawIdentity);
        if (!record.registered || !record.replication) {
            throw new ComponentReplicationError(
                'Cannot acquire authority without a registered runtime',
                'COMPONENT_RUNTIME_UNAVAILABLE'
            );
        }
        if (record.replication.runtime.mode === ReplicationMode.LOCAL_ONLY) {
            throw new ComponentReplicationError(
                'A local-only runtime has no shared authority',
                'COMPONENT_RUNTIME_LOCAL_ONLY'
            );
        }
        const localPublicKey = String(this.getLocalPublicKey() || '');
        const publicKey = String(options.publicKey || record.authorityPublicKey || '');
        if (!localPublicKey || publicKey !== localPublicKey) {
            throw new ComponentReplicationError(
                'Only the designated local identity may acquire this runtime',
                'COMPONENT_AUTHORITY_IDENTITY_MISMATCH',
                { localPublicKey, authorityPublicKey: publicKey }
            );
        }
        const epoch = positiveSafeInteger(options.epoch, record.epoch || 1);
        if (epoch < record.epoch) {
            throw new ComponentReplicationError(
                'Authority epoch cannot move backwards',
                'COMPONENT_AUTHORITY_EPOCH_STALE',
                { currentEpoch: record.epoch, requestedEpoch: epoch }
            );
        }
        if (record.role === 'authority' && epoch === record.epoch
            && record.authorityPublicKey === publicKey) return true;

        record.authorityController?.abort?.('authority-reacquired');
        record.authorityController = new AbortController();
        record.authorityPublicKey = publicKey;
        record.epoch = epoch;
        record.role = 'authority';
        record.tick = nonNegativeSafeInteger(options.tick, record.tick || 0);
        record.outgoingPeers.clear();
        record.commandSequence = 0;
        record.incomingCommandSequences.clear();
        record.diagnostics.status = 'authority';
        record.diagnostics.authorityOwner = publicKey;
        record.diagnostics.authorityEpoch = epoch;
        record.diagnostics.tick = record.tick;
        record.diagnostics.updatedAt = this.now();
        this._diagnostic(record, 'authority-acquired', {
            reason: normalizedReason(options.reason, 'authority acquired')
        });
        return true;
    }

    /**
     * Stop the old authority before returning the authored handoff record. The
     * caller must persist/sign this record through the Tier 8/world authority
     * path before the recipient calls adoptAuthorityAssignment/acquireAuthority.
     */
    transferAuthority(rawIdentity, nextPublicKey, options = {}) {
        const record = this._requireRecord(rawIdentity);
        if (!this.isAuthority(record.identity)) {
            throw new ComponentReplicationError(
                'Only the active authority can initiate a handoff',
                'COMPONENT_AUTHORITY_REQUIRED'
            );
        }
        const next = String(nextPublicKey || '').trim();
        if (!next || next === record.authorityPublicKey) {
            throw new ComponentReplicationError(
                'Authority transfer requires a different public key',
                'COMPONENT_AUTHORITY_TRANSFER_INVALID'
            );
        }
        const previousPublicKey = record.authorityPublicKey;
        const previousEpoch = record.epoch;
        const epoch = positiveSafeInteger(options.epoch, previousEpoch + 1);
        if (epoch <= previousEpoch) {
            throw new ComponentReplicationError(
                'Authority transfer must increment the epoch',
                'COMPONENT_AUTHORITY_EPOCH_STALE'
            );
        }
        const effectiveAfterTick = nonNegativeSafeInteger(
            options.effectiveAfterTick,
            record.tick + 1
        );
        record.authorityController?.abort?.('authority-transferred');
        record.authorityController = new AbortController();
        record.role = 'follower';
        record.authorityPublicKey = next;
        record.epoch = epoch;
        record.outgoingPeers.clear();
        record.diagnostics.status = 'handoff';
        record.diagnostics.authorityOwner = next;
        record.diagnostics.authorityEpoch = epoch;
        record.diagnostics.updatedAt = this.now();
        const transfer = Object.freeze({
            version: COMPONENT_REPLICATION_PROTOCOL_VERSION,
            identity: record.identity,
            fromPublicKey: previousPublicKey,
            toPublicKey: next,
            previousEpoch,
            epoch,
            effectiveAfterTick,
            reason: normalizedReason(options.reason, 'authority transferred')
        });
        this._diagnostic(record, 'authority-transferred', transfer);
        return transfer;
    }

    adoptAuthorityAssignment(rawIdentity, assignment = {}) {
        const record = this._requireRecord(rawIdentity);
        const publicKey = String(
            assignment.authorityPublicKey || assignment.toPublicKey || ''
        ).trim();
        const epoch = positiveSafeInteger(assignment.epoch, null);
        if (!publicKey || !epoch) {
            throw new ComponentReplicationError(
                'Authority assignment requires publicKey and epoch',
                'COMPONENT_AUTHORITY_TRANSFER_INVALID'
            );
        }
        if (epoch < record.epoch) return false;
        if (epoch === record.epoch && publicKey !== record.authorityPublicKey) {
            throw new ComponentReplicationError(
                'One epoch cannot designate two authorities',
                'COMPONENT_AUTHORITY_SPLIT_BRAIN',
                { epoch, existing: record.authorityPublicKey, incoming: publicKey }
            );
        }
        record.authorityController?.abort?.('authority-assignment-updated');
        record.authorityController = new AbortController();
        record.authorityPublicKey = publicKey;
        record.epoch = epoch;
        record.role = 'follower';
        record.incoming = { epoch, lastSequence: 0, hasBaseline: false, revision: 0 };
        record.outgoingPeers.clear();
        record.gapBuffer = [];
        record.interpolationBuffer = [];
        record.diagnostics.status = 'follower';
        record.diagnostics.authorityOwner = publicKey;
        record.diagnostics.authorityEpoch = epoch;
        record.diagnostics.updatedAt = this.now();
        if (assignment.acquireIfLocal !== false && publicKey === this.getLocalPublicKey()) {
            return this.acquireAuthority(record.identity, {
                publicKey,
                epoch,
                tick: assignment.effectiveAfterTick,
                reason: assignment.reason || 'authored authority assignment'
            });
        }
        return true;
    }

    releaseAuthority(rawIdentity, options = {}) {
        const record = this._requireRecord(rawIdentity);
        const wasAuthority = record.role === 'authority';
        record.authorityController?.abort?.('authority-released');
        record.authorityController = new AbortController();
        record.role = 'released';
        record.outgoingPeers.clear();
        record.diagnostics.status = 'released';
        record.diagnostics.updatedAt = this.now();
        this._diagnostic(record, 'authority-released', {
            reason: normalizedReason(options.reason, 'authority released')
        });
        return wasAuthority;
    }

    advanceAuthorityTick(rawIdentity, count = 1) {
        const record = this._requireAuthority(rawIdentity);
        const amount = positiveSafeInteger(count, 1);
        if (record.tick > Number.MAX_SAFE_INTEGER - amount) {
            throw new ComponentReplicationError(
                'Authority tick exhausted safe integer range',
                'COMPONENT_AUTHORITY_TICK_EXHAUSTED'
            );
        }
        record.tick += amount;
        record.diagnostics.tick = record.tick;
        record.diagnostics.updatedAt = this.now();
        return record.tick;
    }

    publishBaseline(rawIdentity, state = undefined, options = {}) {
        const record = this._requireAuthority(rawIdentity);
        return this._enqueueAuthorityOperation(record, (live) =>
            this._publishBaseline(live, state, options));
    }

    async _publishBaseline(record, state, options) {
        const nextState = state === undefined
            ? await this._captureState(record)
            : cloneValue(state, null);
        await this._validateState(record, nextState, { kind: ReplicationPacketKind.BASELINE });
        record.currentState = cloneValue(nextState, null);
        // Catch-up baselines describe the current revision. Advancing here
        // would create an invisible revision gap for every other peer.
        record.stateRevision = options.preserveRevision === true
            ? Math.max(record.stateRevision, 1)
            : Math.max(record.stateRevision + 1, 1);
        record.lastSnapshotAt = this.now();
        if (options.preserveRevision !== true || options.tick !== undefined) {
            this._setTick(record, options.tick);
        }
        const peers = options.peerId
            ? [{ peerId: String(options.peerId), publicKey: options.peerPublicKey || null }]
            : this._rotateFanout(record, await this._interestedPeers(record));
        const results = [];
        for (const peer of peers) {
            results.push(await this._sendAuthorityPacket(record, peer, ReplicationPacketKind.BASELINE, {
                state: cloneValue(nextState, null),
                stateVersion: record.replication.runtime.stateVersion,
                ackCommandIds: this._normalizeAckIds(options.ackCommandIds)
            }, { forceBaseline: true }));
        }
        return this._publishResult(results, record);
    }

    publishDelta(rawIdentity, delta, options = {}) {
        const record = this._requireAuthority(rawIdentity);
        return this._enqueueAuthorityOperation(record, (live) =>
            this._publishDelta(live, delta, options));
    }

    async _publishDelta(record, delta, options) {
        const reducer = record.replication.runtime.reduceDelta;
        const nextState = reducer
            ? await reducer(cloneValue(record.currentState, null), cloneValue(delta, null), {
                identity: record.identity,
                tick: record.tick,
                signal: record.authorityController.signal
            })
            : mergeReplicationState(record.currentState, delta);
        await this._validateState(record, nextState, { kind: ReplicationPacketKind.DELTA });
        record.currentState = cloneValue(nextState, null);
        record.stateRevision = Math.max(record.stateRevision + 1, 1);
        record.lastSnapshotAt = this.now();
        this._setTick(record, options.tick);
        const peers = options.peerId
            ? [{ peerId: String(options.peerId), publicKey: options.peerPublicKey || null }]
            : this._rotateFanout(record, await this._interestedPeers(record));
        const results = [];
        for (const peer of peers) {
            const stream = this._peerStream(record, peer.peerId);
            if (!stream.baselineSent) {
                results.push(await this._sendAuthorityPacket(
                    record,
                    peer,
                    ReplicationPacketKind.BASELINE,
                    {
                        state: cloneValue(nextState, null),
                        stateVersion: record.replication.runtime.stateVersion,
                        ackCommandIds: this._normalizeAckIds(options.ackCommandIds)
                    },
                    { forceBaseline: true }
                ));
                continue;
            }
            results.push(await this._sendAuthorityPacket(record, peer, ReplicationPacketKind.DELTA, {
                delta: cloneValue(delta, null),
                stateVersion: record.replication.runtime.stateVersion,
                ackCommandIds: this._normalizeAckIds(options.ackCommandIds)
            }));
        }
        return this._publishResult(results, record);
    }

    async _publishPeriodicSnapshot(record) {
        if (!this._isRuntimeActive(record)) return false;
        const runtime = record.replication?.runtime;
        if (record.currentState !== null
            && runtime?.interpolationDelayMs > 0
            && typeof runtime.reduceDelta === 'function'
            && typeof runtime.interpolateState === 'function') {
            const state = await this._captureState(record);
            return await this.publishDelta(record.identity, state);
        }
        return await this.publishBaseline(record.identity, undefined, {
            preserveRevision: true
        });
    }

    publishEvent(rawIdentity, name, data = null, options = {}) {
        const record = this._requireAuthority(rawIdentity);
        return this._enqueueAuthorityOperation(record, (live) =>
            this._publishEvent(live, name, data, options));
    }

    async _publishEvent(record, name, data, options) {
        const eventName = String(name || '').trim();
        const descriptor = record.replication.events[eventName];
        if (!descriptor || descriptor.mode !== ReplicationMode.TRANSIENT_EVENT) {
            throw new ComponentReplicationError(
                `Runtime event '${eventName || 'unknown'}' is not declared for replication`,
                'COMPONENT_EVENT_NOT_REPLICATED'
            );
        }
        this._setTick(record, options.tick);
        const eventId = String(options.eventId || randomId(this.randomUUID, 'event'));
        const peers = options.peerId
            ? [{ peerId: String(options.peerId), publicKey: options.peerPublicKey || null }]
            : await this._interestedPeers(record);
        const results = [];
        for (const peer of peers) {
            const stream = this._peerStream(record, peer.peerId);
            if (!stream.baselineSent) {
                const state = record.currentState === null
                    ? await this._captureState(record)
                    : record.currentState;
                record.currentState = cloneValue(state, null);
                record.stateRevision = Math.max(record.stateRevision, 1);
                results.push(await this._sendAuthorityPacket(
                    record,
                    peer,
                    ReplicationPacketKind.BASELINE,
                    {
                        state: cloneValue(record.currentState, null),
                        stateVersion: record.replication.runtime.stateVersion,
                        ackCommandIds: []
                    },
                    { forceBaseline: true }
                ));
            }
            results.push(await this._sendAuthorityPacket(record, peer, ReplicationPacketKind.EVENT, {
                name: eventName,
                data: cloneValue(data, null),
                eventId
            }, { eventMaxBytes: descriptor.maxBytes }));
        }
        return this._publishResult(results, record);
    }

    async sendCommand(rawIdentity, name, args = null, options = {}) {
        const record = this._requireRecord(rawIdentity);
        if (!record.registered || !record.replication) {
            throw new ComponentReplicationError(
                'Cannot send a command for an unavailable runtime',
                'COMPONENT_RUNTIME_UNAVAILABLE'
            );
        }
        const commandName = String(name || '').trim();
        const descriptor = record.replication.commands[commandName];
        if (!descriptor || descriptor.mode !== ReplicationMode.OWNER_AUTHORED_COMMAND) {
            throw new ComponentReplicationError(
                `Runtime command '${commandName || 'unknown'}' is not declared for replication`,
                'COMPONENT_COMMAND_NOT_REPLICATED'
            );
        }
        if (this.isAuthority(record.identity)) {
            return await this._executeLocalCommand(record, commandName, args, options);
        }
        const resolvedPeer = options.peerId
            ? { peerId: String(options.peerId), publicKey: record.authorityPublicKey }
            : normalizeInterestedPeer(await this.resolvePeerForPublicKey(record.authorityPublicKey));
        if (!resolvedPeer?.peerId) {
            throw new ComponentReplicationError(
                'The runtime authority is not reachable',
                'COMPONENT_AUTHORITY_UNREACHABLE'
            );
        }
        const commandId = String(options.commandId || randomId(this.randomUUID, 'command'));
        return await this._enqueueCommandOperation(record, async () => {
            const prediction = descriptor.predict
                ? await this._beginPrediction(record, commandId, commandName, args)
                : null;
            const nextSequence = record.commandSequence + 1;
            const packet = this._packet(record, ReplicationPacketKind.COMMAND, {
                commandId,
                name: commandName,
                args: cloneValue(args, null),
                expectedRevision: nonNegativeSafeInteger(
                    options.expectedRevision, record.stateRevision),
                expectedTick: nonNegativeSafeInteger(options.expectedTick, record.tick)
            }, {
                sequence: nextSequence,
                channel: 'command',
                commandSessionId: this.commandSessionId,
                authorityPublicKey: record.authorityPublicKey
            });
            const bytes = jsonBytes(packet);
            if (bytes > descriptor.maxBytes
                || !this._consumeBudget(record, 'out', packet.kind, bytes, {
                    peerId: resolvedPeer.peerId
                })) {
                await this._failPrediction(record, commandId, 'command-budget-exhausted');
                this._drop(record, 'command-budget-exhausted', { bytes, commandName });
                return { sent: false, commandId, predicted: !!prediction };
            }
            const sent = await this._sendPacket(record, resolvedPeer, packet, bytes);
            // Only wire-visible commands advance the contiguous session. The
            // queue prevents a later command from overtaking a failed send.
            if (sent) record.commandSequence = nextSequence;
            else await this._failPrediction(record, commandId, 'command-send-failed');
            return { sent, commandId, predicted: !!prediction };
        });
    }

    async _executeLocalCommand(record, commandName, args, options) {
        const commandId = String(options.commandId || randomId(this.randomUUID, 'command'));
        const result = await this._executeCommand(record, {
            commandId,
            name: commandName,
            args: cloneValue(args, null)
        }, {
            signer: this.getLocalPublicKey(),
            peerId: null,
            local: true,
            localContext: options.localContext || null
        });
        if (result?.accepted === false) {
            return { sent: false, commandId, accepted: false, reason: result.reason };
        }
        await this._publishCommandResult(record, commandId, result, options);
        return { sent: true, commandId, accepted: true };
    }

    async receive(rawPacket, provenance = {}) {
        this._assertAlive();
        const validated = this._validatePacket(rawPacket);
        if (!validated) return false;
        const { packet, identity, key, bytes } = validated;
        const provenanceResult = await this._validateProvenance(packet, provenance);
        if (!provenanceResult.valid) {
            this.globalDiagnostics.droppedPackets += 1;
            this.globalDiagnostics.lastError = provenanceResult.reason;
            this.globalDiagnostics.updatedAt = this.now();
            this._emitDiagnostic(null, 'provenance-rejected', {
                identity,
                reason: provenanceResult.reason
            });
            return false;
        }

        let record = this.records.get(key);
        if (!record?.registered || !record.replication) {
            if (OPAQUE_PACKET_KINDS.has(packet.kind)) {
                return this._storeOpaque(identity, packet, provenance, bytes);
            }
            return false;
        }
        if (!this._consumeBudget(record, 'in', packet.kind, bytes)) {
            this._drop(record, 'inbound-budget-exhausted', { bytes, kind: packet.kind });
            return false;
        }
        this._recordReceived(record, bytes, provenanceResult.latencyMs);

        if (!await this._validateAuthorityPacket(record, packet, provenanceResult)) return false;
        if (this._seenPacket(record, packet.id)) {
            record.diagnostics.duplicatePackets += 1;
            record.diagnostics.updatedAt = this.now();
            return false;
        }

        if (packet.kind === ReplicationPacketKind.COMMAND) {
            return await this._receiveCommand(record, packet, provenanceResult);
        }
        if (packet.kind === ReplicationPacketKind.REJECT) {
            this._rememberPacket(record, packet.id);
            return await this._receiveReject(record, packet);
        }
        return await this._receiveOrderedState(record, packet, provenanceResult);
    }

    async _validateAuthorityPacket(record, packet, provenance) {
        if (packet.authority.epoch !== record.epoch
            || packet.authority.publicKey !== record.authorityPublicKey) {
            if (packet.authority.epoch > record.epoch && this.validateAuthorityTransition) {
                const accepted = await this.validateAuthorityTransition({
                    identity: record.identity,
                    currentAuthority: record.authorityPublicKey,
                    currentEpoch: record.epoch,
                    packet,
                    provenance
                });
                if (accepted === true) {
                    this.adoptAuthorityAssignment(record.identity, {
                        authorityPublicKey: packet.authority.publicKey,
                        epoch: packet.authority.epoch,
                        acquireIfLocal: false,
                        reason: 'validated signed authority transition'
                    });
                    return true;
                }
            }
            record.diagnostics.stalePackets += 1;
            this._drop(record, 'authority-epoch-mismatch', {
                packetAuthority: packet.authority,
                expectedAuthority: {
                    publicKey: record.authorityPublicKey,
                    epoch: record.epoch
                }
            });
            return false;
        }
        if (AUTHORITY_PACKET_KINDS.has(packet.kind)
            && provenance.signer !== record.authorityPublicKey) {
            this._drop(record, 'authority-signer-mismatch', {
                signer: provenance.signer,
                authority: record.authorityPublicKey
            });
            return false;
        }
        return true;
    }

    async _receiveOrderedState(record, packet, provenance) {
        const incoming = record.incoming;
        if (incoming.epoch !== packet.authority.epoch) {
            record.incoming = {
                epoch: packet.authority.epoch,
                lastSequence: 0,
                hasBaseline: false,
                revision: 0
            };
        }
        const stream = record.incoming;
        if (stream.hasBaseline && packet.tick < record.tick) {
            record.diagnostics.stalePackets += 1;
            this._drop(record, 'authority-tick-regressed', {
                received: packet.tick,
                current: record.tick
            });
            return false;
        }
        if (packet.kind === ReplicationPacketKind.BASELINE) {
            if (packet.sequence <= stream.lastSequence && stream.hasBaseline) {
                record.diagnostics.duplicatePackets += 1;
                return false;
            }
            if (stream.hasBaseline && packet.revision < stream.revision) {
                record.diagnostics.stalePackets += 1;
                this._drop(record, 'state-revision-regressed', {
                    received: packet.revision,
                    current: stream.revision
                });
                return false;
            }
            this._rememberPacket(record, packet.id);
            const applied = await this._applyBaseline(record, packet, provenance);
            if (!applied) return false;
            stream.lastSequence = packet.sequence;
            stream.hasBaseline = true;
            stream.revision = packet.revision;
            record.gapBuffer = [];
            return true;
        }

        if (!stream.hasBaseline || packet.sequence !== stream.lastSequence + 1) {
            if (packet.sequence <= stream.lastSequence) {
                record.diagnostics.duplicatePackets += 1;
                return false;
            }
            this._bufferGap(record, packet, provenance);
            await this._requestBaseline(record, provenance.peerId);
            return false;
        }
        if (packet.kind === ReplicationPacketKind.DELTA
            && packet.revision !== stream.revision + 1) {
            this._bufferGap(record, packet, provenance);
            await this._requestBaseline(record, provenance.peerId);
            return false;
        }
        if (packet.kind === ReplicationPacketKind.EVENT
            && packet.revision !== stream.revision) {
            this._bufferGap(record, packet, provenance);
            await this._requestBaseline(record, provenance.peerId);
            return false;
        }

        this._rememberPacket(record, packet.id);
        let applied = false;
        if (packet.kind === ReplicationPacketKind.DELTA) {
            applied = await this._applyDelta(record, packet, provenance);
            if (applied) stream.revision = packet.revision;
        } else if (packet.kind === ReplicationPacketKind.EVENT) {
            applied = await this._applyEvent(record, packet, provenance);
        }
        if (applied) stream.lastSequence = packet.sequence;
        return applied;
    }

    async _applyBaseline(record, packet, provenance) {
        const state = cloneValue(packet.payload?.state, null);
        if (packet.payload?.stateVersion !== record.replication.runtime.stateVersion) {
            this._drop(record, 'state-version-mismatch', {
                expected: record.replication.runtime.stateVersion,
                received: packet.payload?.stateVersion
            });
            return false;
        }
        try {
            await this._validateState(record, state, { kind: packet.kind, packet });
            record.currentState = cloneValue(state, null);
            record.stateRevision = packet.revision;
            record.tick = Math.max(record.tick, packet.tick);
            record.interpolationBuffer = [];
            await this._applyState(record, state, {
                baseline: true,
                reset: true,
                tick: packet.tick,
                revision: packet.revision,
                provenance
            });
            this._queueInterpolation(record, state, packet, provenance);
            await this._reconcileAcknowledgedPredictions(
                record,
                packet.payload?.ackCommandIds,
                packet
            );
            this._updateStateDiagnostics(record, packet);
            return true;
        } catch (error) {
            this._recordError(record, error, 'baseline-apply-failed');
            return false;
        }
    }

    async _applyDelta(record, packet, provenance) {
        try {
            const deltaBytes = jsonBytes(packet.payload?.delta);
            if (!Number.isFinite(deltaBytes)
                || deltaBytes > record.replication.runtime.budgets.maxDeltaBytes) {
                this._drop(record, 'delta-byte-budget-exhausted', { deltaBytes });
                return false;
            }
            const reducer = record.replication.runtime.reduceDelta;
            const state = reducer
                ? await reducer(
                    cloneValue(record.currentState, null),
                    cloneValue(packet.payload?.delta, null),
                    { identity: record.identity, packet, provenance }
                )
                : mergeReplicationState(record.currentState, packet.payload?.delta);
            await this._validateState(record, state, { kind: packet.kind, packet });
            record.currentState = cloneValue(state, null);
            record.stateRevision = packet.revision;
            record.tick = Math.max(record.tick, packet.tick);
            this._queueInterpolation(record, state, packet, provenance);
            if (record.replication.runtime.interpolationDelayMs === 0) {
                await this._applyState(record, state, {
                    delta: true,
                    tick: packet.tick,
                    revision: packet.revision,
                    provenance
                });
            }
            await this._reconcileAcknowledgedPredictions(
                record,
                packet.payload?.ackCommandIds,
                packet
            );
            this._updateStateDiagnostics(record, packet);
            return true;
        } catch (error) {
            this._recordError(record, error, 'delta-apply-failed');
            return false;
        }
    }

    async _applyEvent(record, packet, provenance) {
        const name = String(packet.payload?.name || '');
        const descriptor = record.replication.events[name];
        if (!descriptor || descriptor.mode !== ReplicationMode.TRANSIENT_EVENT) {
            this._drop(record, 'undeclared-event', { name });
            return false;
        }
        const eventBytes = jsonBytes(packet.payload?.data);
        if (!Number.isFinite(eventBytes) || eventBytes > descriptor.maxBytes) {
            this._drop(record, 'event-byte-budget-exhausted', { name, eventBytes });
            return false;
        }
        try {
            if (record.replication.runtime.applyEvent) {
                await record.replication.runtime.applyEvent(
                    record.runtime,
                    cloneValue(packet.payload?.data, null),
                    {
                        name,
                        eventId: packet.payload?.eventId,
                        identity: record.identity,
                        tick: packet.tick,
                        signal: record.authorityController.signal,
                        provenance
                    }
                );
            }
            this.onEvent?.({
                identity: record.identity,
                name,
                data: cloneValue(packet.payload?.data, null),
                eventId: packet.payload?.eventId,
                tick: packet.tick,
                provenance
            });
            record.tick = Math.max(record.tick, packet.tick);
            record.diagnostics.tick = record.tick;
            record.diagnostics.updatedAt = this.now();
            return true;
        } catch (error) {
            this._recordError(record, error, 'event-apply-failed');
            return false;
        }
    }

    async _receiveCommand(record, packet, provenance) {
        if (!this.isAuthority(record.identity)) return false;
        const payload = packet.payload || {};
        const commandId = String(payload.commandId || '');
        if (!commandId || this._seenCommand(record, commandId)) {
            record.diagnostics.duplicatePackets += 1;
            return false;
        }
        const sessionId = String(packet.commandSessionId || '');
        const sequenceKey = `${provenance.signer}\n${sessionId}`;
        const previousSequence = record.incomingCommandSequences.get(sequenceKey) || 0;
        if (!sessionId || packet.sequence !== previousSequence + 1) {
            await this._sendReject(record, provenance.peerId, {
                commandId,
                code: 'COMMAND_SEQUENCE_GAP',
                reason: 'Command sequence is not contiguous',
                expectedSequence: previousSequence + 1
            });
            return false;
        }
        record.incomingCommandSequences.set(sequenceKey, packet.sequence);
        this._rememberCommand(record, commandId);

        if (payload.name === INTERNAL_BASELINE_REQUEST_COMMAND) {
            if (!this._isRuntimeActive(record)) {
                this._drop(record, 'baseline-request-runtime-inactive', {
                    peerId: provenance.peerId,
                    signer: provenance.signer
                });
                return false;
            }
            if (!await this._baselineRequestAllowed(record, provenance)) {
                record.diagnostics.rejectedCommands += 1;
                this._drop(record, 'baseline-request-not-interested', {
                    peerId: provenance.peerId,
                    signer: provenance.signer
                });
                return false;
            }
            await this.publishBaseline(
                record.identity,
                record.currentState === null ? undefined : record.currentState,
                {
                    peerId: provenance.peerId,
                    peerPublicKey: provenance.signer,
                    preserveRevision: record.currentState !== null
                }
            );
            return true;
        }

        const descriptor = record.replication.commands[payload.name];
        if (!descriptor || descriptor.mode !== ReplicationMode.OWNER_AUTHORED_COMMAND) {
            await this._sendReject(record, provenance.peerId, {
                commandId,
                code: 'COMMAND_UNDECLARED',
                reason: 'Runtime command is not declared'
            });
            return false;
        }
        const commandBytes = jsonBytes(packet);
        if (!Number.isFinite(commandBytes) || commandBytes > descriptor.maxBytes) {
            await this._sendReject(record, provenance.peerId, {
                commandId,
                code: 'COMMAND_BYTE_BUDGET_EXHAUSTED',
                reason: 'Runtime command exceeds its declared byte budget'
            });
            return false;
        }
        const expectedRevision = nonNegativeSafeInteger(payload.expectedRevision, null);
        const expectedTick = nonNegativeSafeInteger(payload.expectedTick, null);
        if (expectedRevision === null || expectedTick === null) {
            await this._sendReject(record, provenance.peerId, {
                commandId,
                code: 'COMMAND_EXPECTATION_MISSING',
                reason: 'Runtime command requires expected revision and tick'
            });
            return false;
        }
        if (expectedRevision !== record.stateRevision) {
            await this._sendReject(record, provenance.peerId, {
                commandId,
                code: 'COMMAND_REVISION_MISMATCH',
                reason: 'Runtime command was authored against a stale revision',
                authoritativeState: record.currentState
            });
            return false;
        }
        if (expectedTick > record.tick) {
            await this._sendReject(record, provenance.peerId, {
                commandId,
                code: 'COMMAND_TICK_AHEAD',
                reason: 'Runtime command expects a future authority tick',
                authoritativeState: record.currentState
            });
            return false;
        }
        const allowed = await this._commandAllowed(record, descriptor, payload, provenance);
        if (!allowed) {
            record.diagnostics.rejectedCommands += 1;
            await this._sendReject(record, provenance.peerId, {
                commandId,
                code: 'COMMAND_PERMISSION_DENIED',
                reason: 'Runtime command permission was denied'
            });
            return false;
        }

        let result;
        try {
            result = await this._executeCommand(record, payload, provenance);
        } catch (error) {
            this._recordError(record, error, 'command-execution-failed');
            await this._sendReject(record, provenance.peerId, {
                commandId,
                code: 'COMMAND_EXECUTION_FAILED',
                reason: safeError(error)
            });
            return false;
        }
        if (result?.accepted === false || result?.reject) {
            record.diagnostics.rejectedCommands += 1;
            await this._sendReject(record, provenance.peerId, {
                commandId,
                code: result.code || 'COMMAND_REJECTED',
                reason: result.reason || 'Runtime command was rejected',
                authoritativeState: result.authoritativeState
            });
            return false;
        }
        record.diagnostics.acceptedCommands += 1;
        await this._publishCommandResult(record, commandId, result, {
            peerId: provenance.peerId,
            peerPublicKey: provenance.signer
        });
        return true;
    }

    async _commandAllowed(record, descriptor, payload, provenance) {
        if (descriptor.allow === RuntimeCommandAccess.OWNER
            && provenance.signer !== record.ownerPublicKey) return false;
        if (descriptor.allow === RuntimeCommandAccess.AUTHORITY
            && provenance.signer !== record.authorityPublicKey) return false;
        if (descriptor.allow === RuntimeCommandAccess.PERMITTED) {
            if (!this.validateCommandPermission) return false;
            if (!await this.validateCommandPermission({
                identity: record.identity,
                command: payload.name,
                args: cloneValue(payload.args, null),
                signer: provenance.signer,
                peerId: provenance.peerId,
                authorityPublicKey: record.authorityPublicKey,
                ownerPublicKey: record.ownerPublicKey
            })) return false;
        }
        if (record.replication.runtime.validateCommand) {
            return await record.replication.runtime.validateCommand(
                record.runtime,
                payload.name,
                cloneValue(payload.args, null),
                {
                    identity: record.identity,
                    signer: provenance.signer,
                    peerId: provenance.peerId,
                    tick: record.tick,
                    revision: record.stateRevision,
                    signal: record.authorityController.signal
                }
            ) === true;
        }
        return true;
    }

    async _executeCommand(record, payload, provenance) {
        const execute = record.replication.runtime.executeCommand;
        if (typeof execute !== 'function') {
            throw new ComponentReplicationError(
                'This runtime has no command executor',
                'COMPONENT_COMMAND_EXECUTOR_MISSING'
            );
        }
        return await execute(
            record.runtime,
            payload.name,
            cloneValue(payload.args, null),
            {
                identity: record.identity,
                commandId: payload.commandId,
                signer: provenance.signer,
                peerId: provenance.peerId,
                tick: record.tick,
                revision: record.stateRevision,
                signal: record.authorityController.signal,
                // Local action traces and editor provenance are never cloned
                // into command packets. They are available only when the
                // active authority invokes its own runtime.
                localContext: provenance.local === true
                    ? provenance.localContext || null
                    : null
            }
        );
    }

    async _publishCommandResult(record, commandId, result = {}, options = {}) {
        const ackCommandIds = [commandId];
        if (result?.delta !== undefined) {
            await this.publishDelta(record.identity, result.delta, { ackCommandIds });
        } else {
            const state = result?.state === undefined ? await this._captureState(record) : result.state;
            await this.publishBaseline(record.identity, state, { ackCommandIds });
        }
        for (const event of Array.isArray(result?.events) ? result.events : []) {
            if (!event?.name) continue;
            await this.publishEvent(record.identity, event.name, event.data, {
                eventId: event.eventId
            });
        }
        // Ensure an interested requester receives the acknowledgement even if
        // the integration's interest snapshot has not caught up yet.
        if (options.peerId) {
            await this.publishBaseline(record.identity, record.currentState, {
                peerId: options.peerId,
                peerPublicKey: options.peerPublicKey,
                ackCommandIds,
                preserveRevision: true
            });
        }
    }

    async _sendReject(record, peerId, details) {
        if (!peerId) return false;
        const packet = this._packet(record, ReplicationPacketKind.REJECT, {
            commandId: String(details.commandId || ''),
            code: String(details.code || 'COMMAND_REJECTED'),
            reason: normalizedReason(details.reason, 'Runtime command rejected'),
            expectedSequence: positiveSafeInteger(details.expectedSequence, undefined),
            authoritativeState: cloneValue(details.authoritativeState, record.currentState)
        }, {
            sequence: 0,
            channel: 'response'
        });
        const bytes = jsonBytes(packet);
        if (!this._consumeBudget(record, 'out', packet.kind, bytes, { peerId })) {
            this._drop(record, 'reject-budget-exhausted', { bytes });
            return false;
        }
        const publicKey = this.getPeerPublicKey(peerId) || null;
        return await this._sendPacket(record, { peerId, publicKey }, packet, bytes);
    }

    async _receiveReject(record, packet) {
        const commandId = String(packet.payload?.commandId || '');
        const prediction = record.pendingPredictions.get(commandId);
        record.diagnostics.rejectedCommands += 1;
        record.diagnostics.lastReject = {
            commandId,
            code: packet.payload?.code || 'COMMAND_REJECTED',
            reason: packet.payload?.reason || 'Runtime command rejected',
            at: this.now()
        };
        if (!prediction) return true;
        let authoritativeState = packet.payload?.authoritativeState;
        if (authoritativeState === undefined || authoritativeState === null) {
            authoritativeState = record.currentState;
        } else {
            try {
                await this._validateState(record, authoritativeState, {
                    kind: packet.kind,
                    packet
                });
            } catch (error) {
                this._recordError(record, error, 'reject-state-invalid');
                return false;
            }
        }
        record.pendingPredictions.delete(commandId);
        await this._reconcilePrediction(record, prediction, {
            accepted: false,
            commandId,
            reason: packet.payload?.reason,
            code: packet.payload?.code,
            authoritativeState: cloneValue(authoritativeState, record.currentState)
        });
        return true;
    }

    async _beginPrediction(record, commandId, name, args) {
        const hook = record.replication.runtime.predictCommand;
        if (!hook) return null;
        if (record.pendingPredictions.size >= record.replication.runtime.budgets.maxPendingPredictions) {
            throw new ComponentReplicationError(
                'Pending prediction budget exhausted',
                'COMPONENT_PREDICTION_BUDGET_EXHAUSTED'
            );
        }
        const result = await hook(record.runtime, name, cloneValue(args, null), {
            identity: record.identity,
            commandId,
            tick: record.tick,
            revision: record.stateRevision,
            signal: record.authorityController.signal
        });
        const prediction = {
            commandId,
            name,
            args: cloneValue(args, null),
            value: result,
            createdAt: this.now(),
            tick: record.tick,
            revision: record.stateRevision
        };
        record.pendingPredictions.set(commandId, prediction);
        record.diagnostics.predictions += 1;
        record.diagnostics.updatedAt = this.now();
        return prediction;
    }

    async _failPrediction(record, commandId, reason) {
        const prediction = record.pendingPredictions.get(commandId);
        if (!prediction) return false;
        record.pendingPredictions.delete(commandId);
        await this._reconcilePrediction(record, prediction, {
            accepted: false,
            commandId,
            reason,
            authoritativeState: cloneValue(record.currentState, null)
        });
        return true;
    }

    async _reconcileAcknowledgedPredictions(record, rawIds, packet) {
        const ids = this._normalizeAckIds(rawIds);
        for (const commandId of ids) {
            const prediction = record.pendingPredictions.get(commandId);
            if (!prediction) continue;
            record.pendingPredictions.delete(commandId);
            await this._reconcilePrediction(record, prediction, {
                accepted: true,
                commandId,
                packet,
                authoritativeState: cloneValue(record.currentState, null)
            });
        }
    }

    async _reconcilePrediction(record, prediction, resolution) {
        try {
            await record.replication.runtime.reconcilePrediction?.(
                record.runtime,
                prediction,
                resolution,
                {
                    identity: record.identity,
                    tick: record.tick,
                    revision: record.stateRevision,
                    signal: record.authorityController.signal
                }
            );
            record.diagnostics.reconciliations += 1;
            if (record.replication.runtime.measureDivergence) {
                const divergence = Number(await record.replication.runtime.measureDivergence(
                    prediction.value,
                    resolution.authoritativeState,
                    { identity: record.identity, accepted: resolution.accepted }
                ));
                if (Number.isFinite(divergence)) record.diagnostics.divergence = divergence;
            }
            record.diagnostics.updatedAt = this.now();
        } catch (error) {
            this._recordError(record, error, 'prediction-reconciliation-failed');
        }
    }

    _queueInterpolation(record, state, packet, provenance = null) {
        if (record.replication.runtime.interpolationDelayMs <= 0) return;
        // `packet.sentAt` belongs to the authority backend's clock domain.
        // It is comparable to this follower's network clock only when
        // provenance established a matching domain. Mesh-routed packets use
        // the trusted local receipt timeline instead so server wall-clock skew
        // cannot freeze or snap interpolation.
        const presentationAt = provenance?.freshnessSource === 'signed-clock'
            ? Number(packet.sentAt)
            : this.networkNow();
        record.interpolationBuffer.push({
            state: cloneValue(state, null),
            tick: packet.tick,
            revision: packet.revision,
            sentAt: packet.sentAt,
            presentationAt,
            receivedAt: this.now()
        });
        record.interpolationBuffer.sort((left, right) =>
            left.presentationAt - right.presentationAt || left.tick - right.tick);
        while (record.interpolationBuffer.length > this.limits.maxInterpolationSamples) {
            record.interpolationBuffer.shift();
        }
        record.diagnostics.interpolationSamples = record.interpolationBuffer.length;
        record.diagnostics.updatedAt = this.now();
    }

    async update(now = this.networkNow()) {
        if (this.destroyed) return false;
        const pending = [];
        for (const record of this.records.values()) {
            if (!record.registered || !record.replication || !record.runtime
                || record.role === 'authority'
                || record.replication.runtime.interpolationDelayMs <= 0
                || !record.interpolationBuffer.length) continue;
            const targetTime = now - record.replication.runtime.interpolationDelayMs;
            const samples = record.interpolationBuffer;
            while (samples.length > 2 && samples[1].presentationAt <= targetTime) samples.shift();
            let from = samples[0];
            let to = samples[1] || from;
            let alpha = to.presentationAt === from.presentationAt
                ? 1
                : (targetTime - from.presentationAt)
                    / (to.presentationAt - from.presentationAt);
            alpha = Math.max(0, Math.min(1, alpha));
            const interpolate = record.replication.runtime.interpolateState;
            const state = interpolate
                ? await interpolate(
                    cloneValue(from.state, null),
                    cloneValue(to.state, null),
                    alpha,
                    { identity: record.identity, from, to }
                )
                : interpolateReplicationState(from.state, to.state, alpha);
            pending.push(this._applyState(record, state, {
                interpolated: true,
                alpha,
                fromTick: from.tick,
                toTick: to.tick,
                tick: to.tick,
                revision: to.revision
            }).catch((error) => this._recordError(
                record, error, 'interpolation-apply-failed')));
            record.diagnostics.interpolationSamples = samples.length;
        }
        if (pending.length) await Promise.allSettled(pending);
        return true;
    }

    async replayOpaque(rawIdentity) {
        const key = this._key(rawIdentity);
        const record = this.records.get(key);
        const entry = this.opaque.get(key);
        if (!record?.registered || !record.replication || !entry?.packets?.length) return 0;
        const packets = [...entry.packets]
            .sort((left, right) => left.packet.authority.epoch - right.packet.authority.epoch
                || left.packet.sequence - right.packet.sequence);
        this._dropOpaqueIdentity(key);
        let applied = 0;
        // The newest baseline supersedes every older opaque state. Retain only
        // packets at/after it, then let normal sequence validation handle gaps.
        let start = -1;
        for (let index = 0; index < packets.length; index++) {
            if (packets[index].packet.kind === ReplicationPacketKind.BASELINE) start = index;
        }
        const replay = start >= 0 ? packets.slice(start) : packets;
        for (const item of replay) {
            if (await this.receive(item.packet, item.provenance)) applied += 1;
        }
        return applied;
    }

    _storeOpaque(identity, packet, provenance, bytes) {
        this._pruneOpaque();
        if (!Number.isFinite(bytes) || bytes > DEFAULT_REPLICATION_BUDGETS.maxPacketBytes) {
            return false;
        }
        const key = simulationIdentityKey(identity);
        let entry = this.opaque.get(key);
        if (!entry) {
            entry = { identity, packets: [], bytes: 0, updatedAt: this.now() };
            this.opaque.set(key, entry);
        }
        if (entry.packets.some((item) => item.packet.id === packet.id)) return false;
        entry.packets.push({
            packet: cloneValue(packet, packet),
            provenance: cloneValue(provenance, provenance),
            bytes,
            receivedAt: this.now()
        });
        entry.bytes += bytes;
        entry.updatedAt = this.now();
        this.opaquePacketCount += 1;
        this.opaqueBytes += bytes;
        this.globalDiagnostics.opaquePackets += 1;
        this.globalDiagnostics.updatedAt = this.now();
        this._enforceOpaqueLimits();
        return true;
    }

    _enforceOpaqueLimits() {
        const oldestEntry = () => [...this.opaque.entries()]
            .sort((left, right) => left[1].updatedAt - right[1].updatedAt
                || codeUnitCompare(left[0], right[0]))[0];
        while (this.opaque.size > this.limits.maxOpaqueIdentities) {
            const candidate = oldestEntry();
            if (!candidate) break;
            this._dropOpaqueIdentity(candidate[0]);
        }
        while (this.opaquePacketCount > this.limits.maxOpaquePackets
            || this.opaqueBytes > this.limits.maxOpaqueBytes) {
            const candidate = oldestEntry();
            if (!candidate) break;
            const [key, entry] = candidate;
            const removed = entry.packets.shift();
            if (!removed) {
                this._dropOpaqueIdentity(key);
                continue;
            }
            entry.bytes -= removed.bytes;
            this.opaquePacketCount -= 1;
            this.opaqueBytes -= removed.bytes;
            if (!entry.packets.length) this.opaque.delete(key);
        }
    }

    _dropOpaqueIdentity(key) {
        const entry = this.opaque.get(key);
        if (!entry) return false;
        this.opaque.delete(key);
        this.opaquePacketCount -= entry.packets.length;
        this.opaqueBytes -= entry.bytes;
        return true;
    }

    _pruneOpaque(now = this.now()) {
        for (const [key, entry] of this.opaque) {
            if (now - entry.updatedAt > this.limits.opaqueTtlMs) {
                this._dropOpaqueIdentity(key);
            }
        }
    }

    _bufferGap(record, packet, provenance) {
        if (!record.gapBuffer.some((entry) => entry.packet.id === packet.id)) {
            record.gapBuffer.push({
                packet: cloneValue(packet, packet),
                provenance: cloneValue(provenance, provenance),
                receivedAt: this.now()
            });
        }
        while (record.gapBuffer.length > Math.min(
            this.limits.maxGapBufferPackets,
            record.replication.runtime.budgets.maxQueuedPackets
        )) record.gapBuffer.shift();
        record.diagnostics.gapCount += 1;
        record.diagnostics.lastGap = {
            expected: record.incoming.lastSequence + 1,
            received: packet.sequence,
            at: this.now()
        };
        record.diagnostics.updatedAt = this.now();
        this._diagnostic(record, 'sequence-gap', record.diagnostics.lastGap);
    }

    async _requestBaseline(record, authorityPeerId = null) {
        return await this._enqueueCommandOperation(record, async () => {
            if (!this._isRuntimeActive(record)) return false;
            const now = this.now();
            if (now - record.lastBaselineRequestAt
                < this.limits.baselineRequestCooldownMs) return false;
            const peer = authorityPeerId
                ? { peerId: String(authorityPeerId), publicKey: record.authorityPublicKey }
                : normalizeInterestedPeer(
                    await this.resolvePeerForPublicKey(record.authorityPublicKey));
            if (!peer?.peerId) return false;
            const nextSequence = record.commandSequence + 1;
            const packet = this._packet(record, ReplicationPacketKind.COMMAND, {
                commandId: randomId(this.randomUUID, 'baseline-request'),
                name: INTERNAL_BASELINE_REQUEST_COMMAND,
                args: {
                    lastSequence: record.incoming.lastSequence,
                    revision: record.incoming.revision
                }
            }, {
                sequence: nextSequence,
                channel: 'command',
                commandSessionId: this.commandSessionId
            });
            const bytes = jsonBytes(packet);
            if (!this._consumeBudget(record, 'out', packet.kind, bytes, {
                peerId: peer.peerId
            })) return false;
            record.diagnostics.baselineRequests += 1;
            const sent = await this._sendPacket(record, peer, packet, bytes);
            if (sent) {
                record.commandSequence = nextSequence;
                record.lastBaselineRequestAt = now;
            }
            return sent;
        });
    }

    async _captureState(record) {
        const hook = record.replication.runtime.captureState;
        if (typeof hook !== 'function') {
            throw new ComponentReplicationError(
                'Shared runtime has no state capture hook',
                'COMPONENT_STATE_CAPTURE_MISSING'
            );
        }
        const state = await hook(record.runtime, {
            identity: record.identity,
            tick: record.tick,
            revision: record.stateRevision,
            signal: record.authorityController.signal
        });
        return cloneValue(state, null);
    }

    _isRuntimeActive(record) {
        if (!record?.registered || !record.runtime
            || record.replication?.runtime?.mode === ReplicationMode.LOCAL_ONLY) {
            return false;
        }
        const hook = record.replication.runtime.isActive;
        if (typeof hook !== 'function') return true;
        try {
            return hook(record.runtime, {
                identity: record.identity,
                role: record.role,
                tick: record.tick,
                revision: record.stateRevision,
                signal: record.authorityController.signal
            }) === true;
        } catch (error) {
            this._recordError(record, error, 'runtime-active-check-failed');
            return false;
        }
    }

    async _validateState(record, state, context) {
        const bytes = jsonBytes(state);
        if (!Number.isFinite(bytes) || bytes > record.replication.runtime.budgets.maxStateBytes) {
            throw new ComponentReplicationError(
                'Runtime state exceeds its declared byte budget',
                'COMPONENT_STATE_BUDGET_EXHAUSTED',
                { bytes, limit: record.replication.runtime.budgets.maxStateBytes }
            );
        }
        if (record.replication.runtime.validateState) {
            const result = await record.replication.runtime.validateState(
                cloneValue(state, null),
                { identity: record.identity, ...context }
            );
            if (result !== true) {
                throw new ComponentReplicationError(
                    typeof result === 'string' ? result : 'Runtime state validation failed',
                    'COMPONENT_STATE_INVALID'
                );
            }
        }
        return true;
    }

    async _applyState(record, state, context) {
        const hook = record.replication.runtime.applyState;
        if (typeof hook !== 'function') return false;
        await hook(record.runtime, cloneValue(state, null), {
            identity: record.identity,
            signal: record.authorityController.signal,
            ...context
        });
        return true;
    }

    _setTick(record, rawTick) {
        if (rawTick === undefined || rawTick === null) {
            this.advanceAuthorityTick(record.identity);
            return record.tick;
        }
        const tick = nonNegativeSafeInteger(rawTick, null);
        if (tick === null || tick < record.tick) {
            throw new ComponentReplicationError(
                'Authority tick cannot move backwards',
                'COMPONENT_AUTHORITY_TICK_STALE'
            );
        }
        record.tick = tick;
        record.diagnostics.tick = tick;
        return tick;
    }

    _packet(record, kind, payload, options = {}) {
        return {
            protocolVersion: COMPONENT_REPLICATION_PROTOCOL_VERSION,
            id: String(options.id || randomId(this.randomUUID, kind)),
            kind,
            channel: options.channel || 'authority',
            identity: record.identity,
            authority: {
                publicKey: String(options.authorityPublicKey || record.authorityPublicKey),
                epoch: record.epoch
            },
            tick: nonNegativeSafeInteger(options.tick, record.tick),
            sequence: nonNegativeSafeInteger(options.sequence, 0),
            revision: nonNegativeSafeInteger(options.revision, record.stateRevision),
            sentAt: this.networkNow(),
            ...(options.commandSessionId ? { commandSessionId: options.commandSessionId } : {}),
            payload: cloneValue(payload, payload)
        };
    }

    async _sendAuthorityPacket(record, peer, kind, payload, options = {}) {
        const stream = this._peerStream(record, peer.peerId);
        stream.sequence += 1;
        const packet = this._packet(record, kind, payload, {
            sequence: stream.sequence,
            channel: 'authority'
        });
        const bytes = jsonBytes(packet);
        const maxPayloadBytes = kind === ReplicationPacketKind.EVENT
            ? options.eventMaxBytes || record.replication.runtime.budgets.maxEventBytes
            : kind === ReplicationPacketKind.DELTA
                ? record.replication.runtime.budgets.maxDeltaBytes
                : record.replication.runtime.budgets.maxStateBytes;
        const boundedPayload = kind === ReplicationPacketKind.BASELINE
            ? payload.state
            : kind === ReplicationPacketKind.DELTA
                ? payload.delta
                : payload.data;
        const payloadBytes = jsonBytes(boundedPayload);
        if (payloadBytes > maxPayloadBytes
            || !this._consumeBudget(record, 'out', kind, bytes, {
                peerId: peer.peerId
            })) {
            stream.sequence -= 1;
            this._drop(record, 'outbound-budget-exhausted', {
                kind, bytes, payloadBytes, peerId: peer.peerId
            });
            return { sent: false, packet, peerId: peer.peerId, bytes };
        }
        const sent = await this._sendPacket(record, peer, packet, bytes);
        if (!sent) {
            stream.sequence -= 1;
        } else if (kind === ReplicationPacketKind.BASELINE) {
            stream.baselineSent = true;
            stream.baselineRevision = record.stateRevision;
            record.lastBaselinePacket = cloneValue(packet, packet);
        }
        return { sent, packet, peerId: peer.peerId, bytes };
    }

    async _sendPacket(record, peer, packet, bytes) {
        try {
            const result = await this.sendSigned(
                peer.peerId,
                COMPONENT_REPLICATION_MESSAGE_TYPE,
                { packet }
            );
            const sent = result !== false && result !== null && result !== undefined;
            if (sent) {
                record.diagnostics.messagesSent += 1;
                record.diagnostics.bytesSent += bytes;
                record.diagnostics.updatedAt = this.now();
                this.globalDiagnostics.messagesSent += 1;
                this.globalDiagnostics.bytesSent += bytes;
                this.globalDiagnostics.updatedAt = this.now();
                this._reportUsage(record, bytes, 1);
            } else {
                this._drop(record, 'signed-send-failed', { peerId: peer.peerId, kind: packet.kind });
            }
            return sent;
        } catch (error) {
            this._recordError(record, error, 'signed-send-failed');
            return false;
        }
    }

    _validatePacket(rawPacket) {
        if (!isPlainObject(rawPacket)
            || rawPacket.protocolVersion !== COMPONENT_REPLICATION_PROTOCOL_VERSION
            || !PACKET_KIND_SET.has(rawPacket.kind)
            || typeof rawPacket.id !== 'string' || !rawPacket.id
            || rawPacket.id.length > 512
            || !isPlainObject(rawPacket.authority)
            || typeof rawPacket.authority.publicKey !== 'string'
            || !rawPacket.authority.publicKey
            || !positiveSafeInteger(rawPacket.authority.epoch)
            || nonNegativeSafeInteger(rawPacket.tick, null) === null
            || nonNegativeSafeInteger(rawPacket.sequence, null) === null
            || nonNegativeSafeInteger(rawPacket.revision, null) === null
            || !Number.isFinite(Number(rawPacket.sentAt))) {
            this.globalDiagnostics.droppedPackets += 1;
            this.globalDiagnostics.lastError = 'Malformed replication packet';
            return null;
        }
        let identity;
        try {
            identity = createSimulationIdentity(rawPacket.identity);
        } catch {
            this.globalDiagnostics.droppedPackets += 1;
            this.globalDiagnostics.lastError = 'Malformed simulation identity';
            return null;
        }
        const packet = {
            ...cloneValue(rawPacket, rawPacket),
            identity,
            authority: {
                publicKey: rawPacket.authority.publicKey,
                epoch: rawPacket.authority.epoch
            }
        };
        const bytes = jsonBytes(packet);
        if (!Number.isFinite(bytes) || bytes > DEFAULT_REPLICATION_BUDGETS.maxPacketBytes) {
            this.globalDiagnostics.droppedPackets += 1;
            this.globalDiagnostics.lastError = 'Replication packet exceeds the hard byte cap';
            return null;
        }
        return { packet, identity, key: simulationIdentityKey(identity), bytes };
    }

    async _validateProvenance(packet, rawProvenance) {
        const provenance = isPlainObject(rawProvenance) ? rawProvenance : {};
        const verified = provenance.verified === true;
        const signer = String(provenance.signer || '');
        const peerId = String(provenance.peerId || provenance.fromPeerId || '');
        const peerPublicKey = peerId ? await this.getPeerPublicKey(peerId) : null;
        const signedAt = Number(provenance.timestamp ?? provenance.signedAt);
        const senderClockId = normalizedClockId(provenance.clockId);
        const receiverClockId = normalizedClockId(provenance.receiverClockId);
        let localClockId;
        try {
            localClockId = normalizedClockId(this.getNetworkClockId());
        } catch {
            return { valid: false, reason: 'Local clock domain is unavailable' };
        }
        const networkNow = this.networkNow();
        const localNow = this.now();
        if (!verified) return { valid: false, reason: 'Signature was not verified' };
        if (!signer || !peerId || !peerPublicKey || peerPublicKey !== signer) {
            return { valid: false, reason: 'Signer does not match an identified peer' };
        }
        if (senderClockId === false || receiverClockId === false || localClockId === false) {
            return { valid: false, reason: 'Clock provenance is malformed' };
        }
        if (!Number.isFinite(signedAt)) {
            return { valid: false, reason: 'Signed provenance timestamp is malformed' };
        }

        const matchingClockDomain = !!senderClockId
            && !!localClockId
            && senderClockId === localClockId;
        const receivedAt = Number(provenance.receivedAt);
        let freshnessSource;
        let latencyMs;
        if (matchingClockDomain) {
            if (!Number.isFinite(networkNow)
                || signedAt < networkNow - this.limits.maxPacketAgeMs
                || signedAt > networkNow + this.limits.maxClockSkewMs) {
                return { valid: false, reason: 'Signed provenance is stale or future-dated' };
            }
            freshnessSource = 'signed-clock';
            latencyMs = Math.max(0, networkNow - signedAt);
        } else if (!Number.isFinite(receivedAt)
            || !Number.isFinite(localNow)
            || receiverClockId !== localClockId
            || receivedAt < localNow - this.limits.maxPacketAgeMs
            || receivedAt > localNow + this.limits.maxClockSkewMs) {
            return { valid: false, reason: 'Local receipt provenance is stale or unavailable' };
        } else {
            freshnessSource = 'local-receipt';
            latencyMs = Math.max(0, localNow - receivedAt);
        }
        if (!Number.isFinite(latencyMs)) {
            return { valid: false, reason: 'Signed provenance is stale or future-dated' };
        }
        if (AUTHORITY_PACKET_KINDS.has(packet.kind)
            && signer !== packet.authority.publicKey) {
            return { valid: false, reason: 'Authority packet signer mismatch' };
        }
        if (this.validateProvenanceHook) {
            const result = await this.validateProvenanceHook({
                packet,
                provenance: {
                    ...provenance,
                    signer,
                    peerId,
                    peerPublicKey,
                    signedAt,
                    senderClockId,
                    receiverClockId,
                    localClockId,
                    freshnessSource
                }
            });
            if (result !== true) {
                return {
                    valid: false,
                    reason: typeof result === 'string' ? result : 'Provenance policy rejected the packet'
                };
            }
        }
        return {
            valid: true,
            signer,
            peerId,
            peerPublicKey,
            signedAt,
            senderClockId,
            receiverClockId,
            localClockId,
            freshnessSource,
            signature: provenance.signature || null,
            latencyMs
        };
    }

    _consumeBudget(record, direction, kind, bytes, options = {}) {
        if (!Number.isFinite(bytes) || bytes < 0) return false;
        const now = this.now();
        const instance = record?.replication?.runtime?.budgets || DEFAULT_REPLICATION_BUDGETS;
        if (bytes > instance.maxPacketBytes) return false;
        const scopes = [
            {
                key: `${direction}:global`,
                messageRate: this.limits.globalMessagesPerSecond,
                messageBurst: this.limits.globalMessageBurst,
                byteRate: this.limits.globalBytesPerSecond,
                byteBurst: this.limits.globalByteBurst
            },
            {
                key: `${direction}:space:${record.identity.layerOwner}:${record.identity.layerId}`,
                messageRate: this.limits.spaceMessagesPerSecond,
                messageBurst: this.limits.spaceMessageBurst,
                byteRate: this.limits.spaceBytesPerSecond,
                byteBurst: this.limits.spaceByteBurst
            },
            {
                // Outbound fanout is one logical stream per interested peer.
                // Sharing one instance bucket across all destinations made the
                // lexically later followers starve once a multi-peer stream
                // exhausted its burst allowance.
                key: `${direction}:instance:${record.key}${
                    direction === 'out' && options.peerId
                        ? `:peer:${String(options.peerId)}`
                        : ''
                }`,
                messageRate: instance.maxMessagesPerSecond,
                messageBurst: instance.messageBurst,
                byteRate: instance.maxBytesPerSecond,
                byteBurst: instance.byteBurst
            }
        ];
        const buckets = scopes.map((scope) => ({
            messages: this._bucket(`${scope.key}:messages`, scope.messageRate, scope.messageBurst, now),
            bytes: this._bucket(`${scope.key}:bytes`, scope.byteRate, scope.byteBurst, now)
        }));
        if (buckets.some((bucket) => !bucket.messages.canConsume(1, now)
            || !bucket.bytes.canConsume(bytes, now))) return false;
        for (const bucket of buckets) {
            bucket.messages.consume(1, now);
            bucket.bytes.consume(bytes, now);
        }
        return true;
    }

    _bucket(key, rate, burst, now) {
        let bucket = this.buckets.get(key);
        if (!bucket) {
            bucket = new TokenBucket(rate, burst, now);
            this.buckets.set(key, bucket);
        }
        return bucket;
    }

    async _interestedPeers(record) {
        const raw = await this.listInterestedPeers(record.identity);
        const values = Array.isArray(raw) ? raw : [];
        const peers = new Map();
        for (const candidate of values) {
            const peer = normalizeInterestedPeer(candidate);
            if (!peer || peer.publicKey === this.getLocalPublicKey()) continue;
            peers.set(peer.peerId, peer);
        }
        this._pruneExpiredOutboundPeers(record, new Set(peers.keys()));
        return [...peers.values()].sort((left, right) =>
            codeUnitCompare(left.peerId, right.peerId));
    }

    _pruneExpiredOutboundPeers(record, activePeerIds) {
        const now = this.now();
        for (const [peerId, stream] of record.outgoingPeers) {
            if (activePeerIds.has(peerId)
                || now - Number(stream.lastSeenAt || 0) <= this.limits.maxPacketAgeMs) {
                continue;
            }
            record.outgoingPeers.delete(peerId);
            const prefix = `out:instance:${record.key}:peer:${peerId}`;
            this.buckets.delete(`${prefix}:messages`);
            this.buckets.delete(`${prefix}:bytes`);
        }
    }

    _rotateFanout(record, peers) {
        if (!Array.isArray(peers) || peers.length < 2) return peers || [];
        const start = Math.max(0, Number(record.fanoutCursor) || 0) % peers.length;
        record.fanoutCursor = (start + 1) % peers.length;
        return peers.slice(start).concat(peers.slice(0, start));
    }

    async _baselineRequestAllowed(record, provenance) {
        try {
            const peers = await this._interestedPeers(record);
            return peers.some((peer) => peer.peerId === provenance.peerId
                && !!peer.publicKey
                && peer.publicKey === provenance.signer);
        } catch (error) {
            this._recordError(record, error, 'baseline-interest-resolution-failed');
            return false;
        }
    }

    _peerStream(record, peerId) {
        let stream = record.outgoingPeers.get(peerId);
        if (!stream) {
            stream = {
                sequence: 0,
                baselineSent: false,
                baselineRevision: 0,
                lastSeenAt: this.now()
            };
            record.outgoingPeers.set(peerId, stream);
        }
        stream.lastSeenAt = this.now();
        return stream;
    }

    _enqueueAuthorityOperation(record, operation) {
        const generation = record.generation;
        const previous = record.outboundTail || Promise.resolve();
        const queued = previous.catch(() => {}).then(async () => {
            const live = this._requireAuthority(record.identity);
            if (live !== record || live.generation !== generation) {
                throw new ComponentReplicationError(
                    'Component runtime was replaced before its replication operation ran',
                    'COMPONENT_RUNTIME_REPLACED'
                );
            }
            return await operation(live);
        });
        record.outboundTail = queued.then(() => undefined, () => undefined);
        return queued;
    }

    _enqueueCommandOperation(record, operation) {
        const generation = record.generation;
        const previous = record.outboundCommandTail || Promise.resolve();
        const queued = previous.catch(() => {}).then(async () => {
            if (this.destroyed || !record.registered
                || this.records.get(record.key) !== record
                || record.generation !== generation) {
                throw new ComponentReplicationError(
                    'Component runtime was replaced before its command was sent',
                    'COMPONENT_RUNTIME_REPLACED'
                );
            }
            return await operation(record);
        });
        record.outboundCommandTail = queued.then(() => undefined, () => undefined);
        return queued;
    }

    _publishResult(results, record) {
        return {
            sent: results.filter((result) => result?.sent).length,
            attempted: results.length,
            tick: record.tick,
            revision: record.stateRevision,
            packets: results.map((result) => result?.packet).filter(Boolean)
        };
    }

    _normalizeAckIds(value) {
        if (!Array.isArray(value)) return [];
        return [...new Set(value.filter((item) => typeof item === 'string' && item)
            .slice(0, 64))];
    }

    _seenPacket(record, id) {
        return record.seenPacketIds.has(id);
    }

    _rememberPacket(record, id) {
        record.seenPacketIds.set(id, this.now());
        while (record.seenPacketIds.size > this.limits.maxDedupeEntries) {
            record.seenPacketIds.delete(record.seenPacketIds.keys().next().value);
        }
    }

    _seenCommand(record, id) {
        return record.seenCommandIds.has(id);
    }

    _rememberCommand(record, id) {
        record.seenCommandIds.set(id, this.now());
        while (record.seenCommandIds.size > this.limits.maxDedupeEntries) {
            record.seenCommandIds.delete(record.seenCommandIds.keys().next().value);
        }
    }

    _recordReceived(record, bytes, latencyMs) {
        record.diagnostics.messagesReceived += 1;
        record.diagnostics.bytesReceived += bytes;
        record.diagnostics.latencyMs = latencyMs;
        record.diagnostics.updatedAt = this.now();
        this.globalDiagnostics.messagesReceived += 1;
        this.globalDiagnostics.bytesReceived += bytes;
        this.globalDiagnostics.latencyMs = latencyMs;
        this.globalDiagnostics.updatedAt = this.now();
        this._reportUsage(record, bytes, 1);
    }

    _reportUsage(record, bytes, messages) {
        const metrics = {
            networkBytes: bytes,
            networkMessages: messages,
            replication: this._recordSnapshot(record)
        };
        try { record.reportUsage?.(metrics); } catch { /* profiler hook only */ }
        try { this.reportUsageHook?.(record.identity, metrics); } catch { /* profiler hook only */ }
    }

    _updateStateDiagnostics(record, packet) {
        record.diagnostics.authorityOwner = record.authorityPublicKey;
        record.diagnostics.authorityEpoch = record.epoch;
        record.diagnostics.tick = record.tick;
        record.diagnostics.revision = record.stateRevision;
        record.diagnostics.status = record.role === 'authority' ? 'authority' : 'follower';
        record.diagnostics.updatedAt = this.now();
        this._diagnostic(record, 'state-accepted', {
            kind: packet.kind,
            tick: packet.tick,
            revision: packet.revision,
            sequence: packet.sequence
        });
    }

    _drop(record, reason, details = {}) {
        if (record) {
            record.diagnostics.droppedPackets += 1;
            record.diagnostics.lastError = reason;
            record.diagnostics.updatedAt = this.now();
        }
        this.globalDiagnostics.droppedPackets += 1;
        this.globalDiagnostics.lastError = reason;
        this.globalDiagnostics.updatedAt = this.now();
        this._emitDiagnostic(record, 'packet-dropped', { reason, ...details });
    }

    _recordError(record, error, type) {
        if (error?.code === 'COMPONENT_RUNTIME_REPLACED') {
            // Queued authority/command work captures its runtime generation.
            // Snapshot reconciliation and hot reload intentionally invalidate
            // that work when they install a replacement, so this is lifecycle
            // cancellation rather than a replication fault.
            this._emitDiagnostic(record, 'lifecycle-operation-cancelled', {
                operation: type,
                code: error.code
            });
            return false;
        }
        const message = safeError(error);
        if (record) {
            record.diagnostics.lastError = message;
            record.diagnostics.updatedAt = this.now();
        }
        this.globalDiagnostics.lastError = message;
        this.globalDiagnostics.updatedAt = this.now();
        this._emitDiagnostic(record, type, { message });
        return true;
    }

    _recordGlobalError(error) {
        this._recordError(null, error, 'transport-handler-failed');
    }

    _diagnostic(record, type, details = {}) {
        this._emitDiagnostic(record, type, details);
    }

    _emitDiagnostic(record, type, details = {}) {
        try {
            this.onDiagnostic?.({
                type,
                timestamp: this.now(),
                identity: record?.identity || details.identity || null,
                ...cloneValue(details, details)
            });
        } catch { /* diagnostics cannot affect replication */ }
    }

    getDiagnostics(rawIdentity = null) {
        if (rawIdentity) {
            const record = this.getRecord(rawIdentity);
            return record ? this._recordSnapshot(record) : null;
        }
        return {
            global: cloneDiagnostics(this.globalDiagnostics),
            opaque: {
                identities: this.opaque.size,
                packets: this.opaquePacketCount,
                bytes: this.opaqueBytes
            },
            runtimes: [...this.records.values()]
                .map((record) => this._recordSnapshot(record))
                .sort((left, right) => codeUnitCompare(left.key, right.key))
        };
    }

    getProfilerSnapshot() {
        return this.getDiagnostics();
    }

    _recordSnapshot(record) {
        return {
            key: record.key,
            identity: record.identity,
            mode: record.replication?.runtime?.mode || ReplicationMode.LOCAL_ONLY,
            status: record.diagnostics.status,
            registered: record.registered,
            role: record.role,
            authorityOwner: record.authorityPublicKey,
            authorityEpoch: record.epoch,
            tick: record.tick,
            revision: record.stateRevision,
            latencyMs: record.diagnostics.latencyMs,
            rejectedCommands: record.diagnostics.rejectedCommands,
            divergence: record.diagnostics.divergence,
            bandwidth: {
                sentBytes: record.diagnostics.bytesSent,
                receivedBytes: record.diagnostics.bytesReceived,
                sentMessages: record.diagnostics.messagesSent,
                receivedMessages: record.diagnostics.messagesReceived
            },
            queues: {
                gaps: record.gapBuffer.length,
                interpolation: record.interpolationBuffer.length,
                predictions: record.pendingPredictions.size
            },
            diagnostics: cloneDiagnostics(record.diagnostics)
        };
    }

    async _maintenance() {
        if (this.destroyed) return;
        const now = this.now();
        const pendingSnapshots = [];
        this._pruneOpaque(now);
        const records = [...this.records.values()];
        const start = records.length
            ? this.maintenanceCursor % records.length
            : 0;
        this.maintenanceCursor = records.length
            ? (start + 1) % records.length
            : 0;
        const orderedRecords = records.slice(start).concat(records.slice(0, start));
        for (const record of orderedRecords) {
            const runtimeActive = this._isRuntimeActive(record);
            const snapshotHz = Number(record.replication?.runtime?.snapshotHz || 0);
            const snapshotInterval = snapshotHz > 0 ? 1000 / snapshotHz : Infinity;
            if (runtimeActive && record.role === 'authority'
                && snapshotHz > 0 && !record.snapshotPublishPending
                && now - record.lastSnapshotAt >= snapshotInterval) {
                record.snapshotPublishPending = true;
                const publish = this._publishPeriodicSnapshot(record).catch((error) => {
                    this._recordError(record, error, 'periodic-baseline-failed');
                }).finally(() => {
                    record.snapshotPublishPending = false;
                });
                pendingSnapshots.push(publish);
            }
            if (runtimeActive
                && record.role !== 'authority'
                && record.incoming?.hasBaseline !== true) {
                pendingSnapshots.push(this._requestBaseline(record).catch((error) => {
                    this._recordError(record, error, 'baseline-retry-failed');
                    return false;
                }));
            }
            for (const [commandId, prediction] of record.pendingPredictions) {
                if (now - prediction.createdAt <= this.limits.predictionTtlMs) continue;
                void this._failPrediction(record, commandId, 'prediction-timeout');
            }
            for (const [id, timestamp] of record.seenPacketIds) {
                if (now - timestamp > this.limits.maxPacketAgeMs) record.seenPacketIds.delete(id);
            }
            for (const [id, timestamp] of record.seenCommandIds) {
                if (now - timestamp > this.limits.maxPacketAgeMs) record.seenCommandIds.delete(id);
            }
        }
        if (pendingSnapshots.length) await Promise.allSettled(pendingSnapshots);
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        this.started = false;
        if (this.maintenanceTimer !== null) {
            this.clearInterval?.(this.maintenanceTimer);
            this.maintenanceTimer = null;
        }
        this.maintenanceIntervalMs = null;
        this.unbindTransport();
        for (const record of this.records.values()) {
            record.authorityController?.abort?.('component-replication-destroyed');
            record.runtime = null;
            record.replication = null;
            record.pendingPredictions.clear();
            record.interpolationBuffer = [];
            record.gapBuffer = [];
            record.outgoingPeers.clear();
        }
        this.records.clear();
        this.opaque.clear();
        this.opaquePacketCount = 0;
        this.opaqueBytes = 0;
        this.buckets.clear();
        this.globalDiagnostics.status = 'destroyed';
        this.globalDiagnostics.updatedAt = this.now();
        return true;
    }

    _key(rawIdentity) {
        return simulationIdentityKey(rawIdentity);
    }

    _requireRecord(rawIdentity) {
        const record = this.getRecord(rawIdentity);
        if (!record) {
            throw new ComponentReplicationError(
                'Unknown component simulation identity',
                'COMPONENT_SIMULATION_UNKNOWN'
            );
        }
        return record;
    }

    _requireAuthority(rawIdentity) {
        const record = this._requireRecord(rawIdentity);
        if (!this.isAuthority(record.identity)) {
            throw new ComponentReplicationError(
                'This client is not the active runtime authority',
                'COMPONENT_AUTHORITY_REQUIRED',
                {
                    authorityPublicKey: record.authorityPublicKey,
                    epoch: record.epoch
                }
            );
        }
        return record;
    }

    _assertAlive() {
        if (this.destroyed) {
            throw new ComponentReplicationError(
                'Component replication manager is destroyed',
                'COMPONENT_REPLICATION_DESTROYED'
            );
        }
    }
}
