// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export function createEphemeralPartitionPool({ createPartition, prepare, clear }) {
    if (typeof createPartition !== 'function' || typeof prepare !== 'function'
        || typeof clear !== 'function') {
        throw new TypeError('An ephemeral partition pool needs create, prepare, and clear functions');
    }

    const entries = new Map();
    const liveLeases = new WeakSet();

    return {
        acquire(scope) {
            if (typeof scope !== 'string' || scope === '') {
                throw new TypeError('An ephemeral partition scope is required');
            }
            let entry = entries.get(scope);
            if (!entry) {
                const partition = createPartition(scope);
                entry = { scope, partition, session: prepare(partition), count: 0 };
                entries.set(scope, entry);
            }
            entry.count++;
            const lease = { scope, partition: entry.partition };
            liveLeases.add(lease);
            return lease;
        },

        release(lease) {
            if (!lease || !liveLeases.has(lease)) return { released: false, retired: false };
            liveLeases.delete(lease);
            const entry = entries.get(lease.scope);
            if (!entry || entry.partition !== lease.partition) {
                return { released: false, retired: false };
            }
            entry.count = Math.max(0, entry.count - 1);
            if (entry.count > 0) return { released: true, retired: false };

            entries.delete(lease.scope);
            const cleanup = Promise.resolve().then(() => clear(entry.session, entry.partition));
            void cleanup.catch(() => {});
            return { released: true, retired: true, cleanup };
        },

        current(scope) {
            const entry = entries.get(scope);
            return entry ? { ...entry } : null;
        },

        get size() {
            return entries.size;
        }
    };
}
