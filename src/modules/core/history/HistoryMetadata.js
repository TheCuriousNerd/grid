// An exact commit identifies immutable content. A revision alone is a hint:
// undo can reuse a Prefab revision number. Neither is a blob-retention root
// or permission to read, install or execute another provider's content.
import { isHistoryHash } from './History.js';

function validId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= 256;
}

export function dependenciesOf(provider, records) {
    const entries = new Map();
    const add = (kind, id, revision) => {
        if (!validId(id) || !validId(kind)) return;
        const entry = { kind, id };
        if (Number.isSafeInteger(revision) && revision > 0) entry.revision = revision;
        entries.set(JSON.stringify(entry), entry);
    };
    for (const record of records) provider.dependencies(record, add);
    return [...entries.keys()].sort().map((key) => entries.get(key));
}

// Capture optional context before queueing work. Never serialize an agent's
// prompt, credentials, local paths or arbitrary fields supplied by a caller.
export function captureContext({ source, changeSet } = {}) {
    const context = {};
    if (source != null) {
        if (source.type !== 'agent') throw new Error('Unsupported history source');
        context.source = { type: 'agent' };
    }
    if (changeSet != null) {
        if (!validId(changeSet.id) || !Array.isArray(changeSet.members) || changeSet.members.length > 256) {
            throw new Error('Invalid history change set');
        }
        // Each member must already exist. No cycle of commit hashes and
        // no implication of an atomic multi-store write.
        const members = changeSet.members.map(({ kind, history, commit }) => {
            if (!validId(kind) || !validId(history) || !isHistoryHash(commit)) {
                throw new Error('Invalid history change set member');
            }
            return { kind, history, commit };
        });
        context.changeSet = { id: changeSet.id, members };
    }
    return context;
}
