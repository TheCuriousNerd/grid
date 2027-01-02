import { canonicalize, encodeHistoryObject, isHistoryHash } from './History.js';

const equal = (a, b) => a === b || (a !== undefined && b !== undefined && canonicalize(a) === canonicalize(b));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Preserve ordering. Arrays of records can be aligned only when all three
// agree on the identities and their order. Moves and assets are indivisible.
export function mergeSvnFields(base, ours, theirs, resolutions = {}, prefix = []) {
    const conflicts = [];
    function merge(b, o, t, path) {
        if (equal(o, t) || equal(b, t)) return o;
        if (equal(b, o)) return t;
        const key = path.at(-1);
        const binary = key === 'hash' || [b, o, t].some(v => record(v) && isHistoryHash(v.hash));
        const move = ['position', 'rotation', 'scale', 'parentNodeId', 'parentId'].includes(key);
        if (!binary && !move && [b, o, t].every(record) && b.type === o.type && b.type === t.type) {
            const keys = [...new Set([...Object.keys(b), ...Object.keys(o), ...Object.keys(t)])].sort();
            const get = (value, name) => Object.hasOwn(value, name) ? value[name] : undefined;
            return Object.fromEntries(keys.map(name => [name, merge(get(b, name), get(o, name), get(t, name),
                [...path, name])]).filter(([, value]) => value !== undefined));
        }
        if ([b, o, t].every(Array.isArray) && b.length === o.length && b.length === t.length
            && b.every((v, i) => v?.id && v.id === o[i]?.id && v.id === t[i]?.id)) {
            return b.map((v, i) => merge(v, o[i], t[i], [...path, i]));
        }
        const id = JSON.stringify(path);
        const choice = resolutions[id];
        if (choice === 'ours') return o;
        if (choice === 'theirs') return t;
        if (record(choice) && Object.hasOwn(choice, 'manual')) {
            const value = choice.manual;
            const shape = input => input === null ? 'null' : Array.isArray(input) ? 'array' : typeof input;
            const examples = [o, t].filter(input => input !== undefined);
            if (key === 'id' || key === 'type' || (key === 'hash' && !isHistoryHash(value))
                || !examples.some(example => shape(example) === shape(value))
                || (move && Array.isArray(value) && !examples.some(example => Array.isArray(example)
                    && value.length === example.length && value.every(Number.isFinite)))) {
                throw new Error('Invalid manual resolution for ' + path.join('.'));
            }
            return value;
        }
        const kind = o === undefined || t === undefined ? 'delete/edit' : binary ? 'attachment'
            : move ? 'move' : 'property';
        conflicts.push({ id, kind, path: path.join('.'), base: b, ours: o, theirs: t });
        return o;
    }
    return { value: merge(base, ours, theirs, prefix), conflicts };
}

// HistoryMerge already resolved whole-object additions, removals and
// one-sided changes. Refine only the overlapping changes in this proposal.
export async function refineSvnMerge(store, plan, resolutions) {
    const pending = new Map(plan.pendingWrites.map(e => [e.hash, e.value]));
    const read = async hash => {
        if (!hash) return undefined;
        const value = pending.get(hash) || await store.readObject(hash);
        if (!value) throw new Error('A merge input is unreadable');
        return value;
    };
    const conflicts = [];
    for (const item of plan.merged.conflicts) {
        const section = item.kind === 'components' ? 'components' : item.kind === 'layer-info' ? 'layerInfo' : null;
        const sides = [item.base, item.ours, item.theirs];
        const [b, o, t] = section ? sides : await Promise.all(sides.map(read));
        const result = mergeSvnFields(b, o, t, resolutions, section ? [section] : ['objects', item.id]);
        conflicts.push(...result.conflicts);
        const { value } = result;
        if (section) {
            if (section === 'components' ? !Array.isArray(value) : value !== null && !record(value)) {
                throw new Error('Invalid merged layer metadata');
            }
            plan.merged[section] = value;
        } else if (value === undefined) delete plan.merged.entities[item.id];
        else {
            if (value?.id !== item.id || typeof value.type !== 'string' || !record(value.data)) {
                throw new Error('Invalid merged object');
            }
            const encoded = await encodeHistoryObject(value);
            plan.pendingWrites.push({ ...encoded, value });
            plan.merged.entities[item.id] = encoded.hash;
        }
    }
    plan.merged.conflicts = [];
    return conflicts;
}

export function mergeSvnPrefab(base, ours, theirs, resolutions) {
    const content = definition => {
        const { revision, revisionHistory, updatedAt, createdAt, thumbnail, authorPublicKey, ...fields } = definition;
        return fields;
    };
    const merged = mergeSvnFields(content(base), content(ours), content(theirs), resolutions, ['prefab']);
    if (merged.value?.id !== ours.id) throw new Error('The merged Prefab must keep its identity');
    return merged;
}
