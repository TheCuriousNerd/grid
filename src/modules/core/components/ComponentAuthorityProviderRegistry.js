// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const PROVIDER_METHODS = Object.freeze([
    'validateAuthorityTransition',
    'validateCommandPermission',
    'validateAssignment',
    'persistAuthorityAssignment'
]);

function priority(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(-1000, Math.min(1000, Math.trunc(numeric)));
}

function ownerName(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function isProvider(value) {
    return !!value && typeof value === 'object'
        && PROVIDER_METHODS.some((method) => typeof value[method] === 'function');
}

/**
 * Owner-scoped arbitration for trusted authored-authority integrations.
 *
 * The replication manager deliberately has no ambient world-write authority.
 * A provider may validate inbound handoffs, permissioned commands, and authored
 * assignment persistence, but only the highest-priority matching provider is
 * active for an identity. Tokens keep teardown and control calls owner-safe.
 */
export class ComponentAuthorityProviderRegistry {
    constructor(previousRecords = null) {
        this.records = new Map();
        this.sequence = 0;
        if (!(previousRecords instanceof Map)) return;
        for (const [ownerToken, record] of previousRecords) {
            if (ownerToken === null || ownerToken === undefined
                || !isProvider(record?.provider)
                || !ownerName(record?.owner)) continue;
            const sequence = Number.isSafeInteger(record.sequence) && record.sequence > 0
                ? record.sequence : ++this.sequence;
            this.sequence = Math.max(this.sequence, sequence);
            this.records.set(ownerToken, Object.freeze({
                ownerToken,
                owner: ownerName(record.owner),
                provider: record.provider,
                priority: priority(record.priority),
                sequence
            }));
        }
    }

    register(ownerToken, provider, options = {}) {
        if (ownerToken === null || ownerToken === undefined) {
            throw new Error('A replication authority provider requires an owner token');
        }
        const owner = ownerName(options.owner);
        if (!owner) {
            throw new Error('A replication authority provider requires its module owner');
        }
        if (!isProvider(provider)) {
            throw new Error('A replication authority provider requires a validation or persistence hook');
        }
        const existing = this.records.get(ownerToken);
        if (existing && existing.owner !== owner) {
            throw new Error('A replication authority provider token is already owned by another module');
        }
        const record = Object.freeze({
            ownerToken,
            owner,
            provider,
            priority: priority(options.priority),
            sequence: ++this.sequence
        });
        this.records.set(ownerToken, record);
        let active = true;
        return () => {
            if (!active) return false;
            active = false;
            return this.unregister(ownerToken, provider);
        };
    }

    unregister(ownerToken, provider = null) {
        const record = this.records.get(ownerToken);
        if (!record || (provider && record.provider !== provider)) return false;
        return this.records.delete(ownerToken);
    }

    purgeOwner(owner) {
        const normalizedOwner = ownerName(owner);
        let removed = 0;
        for (const [ownerToken, record] of this.records) {
            if (record.owner !== normalizedOwner) continue;
            this.records.delete(ownerToken);
            removed++;
        }
        return removed;
    }

    _matches(record, identity, operation, details) {
        if (typeof record?.provider?.supports !== 'function') return true;
        try {
            return record.provider.supports(identity, operation, details) === true;
        } catch {
            return false;
        }
    }

    resolve(identity, operation = 'authority', details = null) {
        let selected = null;
        for (const record of this.records.values()) {
            if (!this._matches(record, identity, operation, details)) continue;
            if (!selected || record.priority > selected.priority
                || (record.priority === selected.priority
                    && record.sequence > selected.sequence)) {
                selected = record;
            }
        }
        return selected;
    }

    resolveOwned(ownerToken, identity, operation = 'authority', details = null) {
        const selected = this.resolve(identity, operation, details);
        return selected?.ownerToken === ownerToken ? selected : null;
    }

    async validate(method, identity, details = null) {
        const selected = this.resolve(identity, method, details);
        const callback = selected?.provider?.[method];
        if (typeof callback !== 'function') return false;
        try {
            return await callback.call(selected.provider, details) === true;
        } catch {
            return false;
        }
    }

    exportRecords() {
        return new Map(this.records);
    }

    getDiagnostics() {
        return [...this.records.values()]
            .map((record) => ({
                owner: record.owner,
                priority: record.priority,
                sequence: record.sequence,
                methods: PROVIDER_METHODS.filter((method) =>
                    typeof record.provider[method] === 'function')
            }))
            .sort((left, right) => right.priority - left.priority
                || right.sequence - left.sequence);
    }

    destroy() {
        const count = this.records.size;
        this.records.clear();
        return count;
    }
}

export default ComponentAuthorityProviderRegistry;
