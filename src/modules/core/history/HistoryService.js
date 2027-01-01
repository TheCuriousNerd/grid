// Internal to the core image. Only immutable provider definitions are shared.
// The owning module keeps the store, write queue, profile and reload lifetime.
import { HISTORY_KIND_WORLD, HISTORY_KIND_PREFAB } from './History.js';
import { HistoryStore } from './HistoryStore.js';

const stringKey = (id) => typeof id === 'string' && id && !Object.hasOwn(Object.prototype, id) ? id : null;

async function resolvePrefab(grid, { id, revision }) {
    if (!revision || !stringKey(id)) return null;
    try {
        return await grid.modules.get('core.inventory')?.api?.findPrefabRevisionCommit?.(id, revision);
    } catch {
        // An unavailable library leaves a revision hint. Never invent a pin.
        return null;
    }
}

const world = {
    kind: HISTORY_KIND_WORLD,
    filePrefix: 'layer_versions_',
    normalizeKey(value) {
        if (typeof value !== 'number' && (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value))) return null;
        const id = Number(value);
        return Number.isSafeInteger(id) && id >= 0 ? id : null;
    },
    components: ({ data }) => [data?.components],
    resolveDependency: resolvePrefab,
    dependencies({ data }, add) {
        const link = data?.prefabInstance;
        if (!link) return;
        add(HISTORY_KIND_PREFAB, link.definitionId, link.definitionRevision);
        for (const [id, revision] of Object.entries(link.sourceRevisions || {})) {
            add(HISTORY_KIND_PREFAB, id, revision);
        }
    }
};
const prefab = {
    kind: HISTORY_KIND_PREFAB,
    filePrefix: 'prefab_history_',
    normalizeKey: stringKey,
    components({ data }) {
        const nodes = Array.isArray(data?.nodes) ? data.nodes : [];
        return [data?.data?.components, ...nodes.map((node) => node?.data?.components)];
    },
    resolveDependency: resolvePrefab,
    dependencies({ data }, add) {
        if (data?.variant) add(HISTORY_KIND_PREFAB, data.variant.baseDefinitionId, data.variant.baseRevision);
        for (const mount of Array.isArray(data?.nestedPrefabs) ? data.nestedPrefabs : []) {
            add(HISTORY_KIND_PREFAB, mount?.definitionId, mount?.definitionRevision);
        }
    }
};

// Keep registration private until there is a permissions model for third parties.
// A provider supplies data rules. Only the owner may apply a version to live state.
export function createHistoryService(providers) {
    const kinds = new Map();
    const prefixes = new Set();
    for (const provider of providers) {
        const { kind, filePrefix } = provider;
        if (typeof kind !== 'string' || typeof filePrefix !== 'string'
            || !/^[a-z][a-z0-9.-]*$/.test(kind) || !/^[a-z][a-z0-9_]*_$/.test(filePrefix)
            || kinds.has(kind) || prefixes.has(filePrefix)) {
            throw new Error('Invalid or duplicate history kind or index prefix');
        }
        prefixes.add(filePrefix);
        kinds.set(kind, Object.freeze({
            normalizeKey: stringKey, components: () => [], dependencies: () => {}, ...provider
        }));
    }
    return Object.freeze({
        open(grid, kind = HISTORY_KIND_WORLD) {
            if (!kinds.has(kind)) throw new Error('Unknown history provider');
            return new HistoryStore(grid, kinds.get(kind));
        }
    });
}

export const historyService = createHistoryService([world, prefab]);
