import { encodeHistoryObject, isHistoryHash } from './History.js';
import { GITLINK, SYMLINK, checkGitPath, checkGitRefs, checkPortablePaths, gitObjectId, isGitId, bytesText } from './GitFormat.js';

import { lfsPointer } from '../../../../shared/git-lfs.js';

// The Grid DAG describes the world. A separate local DAG remembers the
// exact Git representation chosen when opening or merging a particular
// repository. Never trust a Grid-Meta trailer to name local blobs to export.
// Only committed files are retained, never the input ZIP, config or hooks.
export function captureGitOrigins({ keep, hashBytes, maxBytes, maxFileBytes, readLfs }) {
    const origins = new Map();
    const data = new Map();
    const blobs = new Map();
    const trees = new Map();
    const pointers = new Map();
    const lfs = new Map();
    let total = 0;

    async function store(bytes) {
        total += bytes.length;
        if (total > maxBytes || bytes.length > maxFileBytes) {
            throw new Error('The committed Git files are too large to preserve. Import a snapshot ZIP instead');
        }
        const hash = await hashBytes(bytes);
        data.set(hash, bytes);
        return hash;
    }

    async function capture(id, commit, version, files, modes, readBlob, shallow) {
        if (!trees.has(commit.tree)) {
            const entries = [];
            for (const [path, blobId] of files) {
                if (modes.get(path) === GITLINK) {
                    entries.push([path, GITLINK, blobId]);
                    continue;
                }
                if (!blobs.has(blobId)) {
                    const bytes = await readBlob(blobId);
                    if (await gitObjectId('blob', bytes, blobId.length === 64 ? 'sha256' : 'sha1') !== blobId) throw new Error('A Git file is damaged');
                    blobs.set(blobId, await store(bytes));
                    const pointer = lfsPointer(bytes);
                    if (pointer) {
                        const { oid, size } = pointer;
                        if (lfs.has(oid) && lfs.get(oid).size !== size) throw new Error('Inconsistent Git LFS sizes');
                        if (!lfs.has(oid)) {
                            const payload = await readLfs(oid);
                            if (payload) {
                                if (payload.length !== size || await hashBytes(payload) !== oid) {
                                    throw new Error('Git LFS content does not match its pointer');
                                }
                                data.set(oid, payload);
                            }
                            lfs.set(oid, { size, available: !!payload });
                        }
                        pointers.set(blobId, oid);
                    }
                }
                const entry = [path, modes.get(path), blobs.get(blobId)];
                if (pointers.has(blobId) && modes.get(path) !== SYMLINK) {
                    const oid = pointers.get(blobId);
                    entry.push(oid, lfs.get(oid).available);
                }
                entries.push(entry);
            }
            trees.set(commit.tree, await keep({ entries }));
        }
        const parents = shallow ? [] : commit.parents.map((parent) => origins.get(parent));
        origins.set(id, await keep({
            id, version, parents, tree: trees.get(commit.tree),
            ...(commit.targetType ? { targetType: commit.targetType } : { body: await store(commit.body) }),
            ...(shallow && commit.parents.length ? { boundary: commit.parents } : {})
        }));
    }

    // Non-branch refs are retention roots in their own right. Their targets
    // can be outside the Grid timeline (for example a notes commit).
    const tags = new Map();
    async function captureRef(ref, target, git, walk) {
        if (!isGitId(target)) return keep({ ref, target, parents: [] });
        let id = target;
        const chain = [];
        let expectedType;
        if (ref.startsWith('refs/tags/')) {
            while (!origins.has(id)) {
                const object = await git.read(id);
                if (!object || (expectedType && object.type !== expectedType)) throw new Error('Invalid Git tag target');
                if (object.type === 'commit') break;
                if (object.type === 'tree' || object.type === 'blob') {
                    const modes = new Map();
                    const files = object.type === 'tree' ? await git.listFiles(id, modes)
                        : new Map([['payload', id]]);
                    if (object.type === 'blob') modes.set('payload', '100644');
                    await capture(id, { tree: id, parents: [], targetType: object.type }, null,
                        files, modes, async key => (await git.read(key))?.body, false);
                    break;
                }
                if (object?.type !== 'tag' || chain.length >= 32 || await gitObjectId('tag', object.body, git.format) !== id) {
                    throw new Error('Invalid Git tag chain');
                }
                if (!tags.has(id)) tags.set(id, await store(object.body));
                chain.push([id, tags.get(id)]);
                const next = bytesText(object.body).match(/^object ([a-f0-9]+)\ntype (commit|tag|tree|blob)\n/);
                if (!next || !isGitId(next[1], git.format)) throw new Error('Invalid Git tag chain');
                id = next[1];
                expectedType = next[2];
            }
        }
        if (!origins.has(id)) await walk(id);
        return keep({ ref, target, chain, parents: [origins.get(id)] });
    }

    return { origins, data, lfs, capture, captureRef };
}

// Walk iteratively, including Git steps that could not be shown as Grid
// versions. A broken intermediate JSON edit must not sever Git ancestry.
export async function readGitOrigins(roots, read, retain = new Set()) {
    const byVersion = new Map();
    const records = new Map();
    const trees = new Map();
    const pending = [...roots].reverse();
    const checked = async (hash) => {
        const value = await read(hash);
        if (!value || (await encodeHistoryObject(value)).hash !== hash) {
            throw new Error('Git history is missing or damaged. Import the complete repository again');
        }
        retain.add(hash);
        return value;
    };
    while (pending.length) {
        const hash = pending.pop();
        if (records.has(hash)) continue;
        const record = await checked(hash);
        records.set(hash, record);
        if (record.version && !byVersion.has(record.version)) byVersion.set(record.version, hash);
        if (record.ref) {
            for (const [, body] of record.chain || []) retain.add(body);
            pending.push(...record.parents);
            continue;
        }
        if (record.body) retain.add(record.body);
        if (!trees.has(record.tree)) {
            const { entries } = await checked(record.tree);
            for (const [, mode, blob, oid, available] of entries) {
                if (mode !== GITLINK) retain.add(blob);
                if (available) retain.add(oid);
            }
            trees.set(record.tree, entries);
        }
        pending.push(...record.parents);
    }
    return { byVersion, records, trees };
}

async function containsTarget(refHash, target, read) {
    const pending = [...(await read(refHash)).parents];
    const seen = new Set();
    while (pending.length) {
        const hash = pending.pop();
        if (seen.has(hash)) continue;
        seen.add(hash);
        const record = await read(hash);
        if (record.id === target) return true;
        pending.push(...record.parents);
    }
    return false;
}

// Keep remote updates separate from local branches. A tag / notes namespace
// cannot silently change ownership when two repositories are combined.
export async function combineGitRefs(existing = [], incoming = [], read) {
    if (!incoming.length) return existing;
    const refs = new Map();
    for (const hash of [...existing, ...incoming]) {
        const { ref, target } = await read(hash);
        const previous = refs.get(ref);
        if (previous && previous.target !== target) {
            const movable = !ref.startsWith('refs/tags/') && isGitId(target) && isGitId(previous.target);
            if (movable && await containsTarget(previous.hash, target, read)) continue;
            if (!movable || !await containsTarget(hash, previous.target, read)) {
                throw new Error(`Resolve conflicting Git ref ${ref} in Git before merging`);
            }
        }
        refs.set(ref, { target, hash });
    }
    checkGitRefs(refs.keys());
    if (refs.size > MAX_GIT_REFS) throw new Error('Too many Git refs to preserve');
    return [...refs.values()].map(({ hash }) => hash);
}

export const MAX_GIT_REFS = 512;

// Repository identity belongs to the imported graph. Never infer it from
// the width of a Grid key or LFS object, both of which are always SHA-256.
export async function gitFormatFor(roots, read, requested) {
    let format = requested;
    for (const root of roots) {
        const record = await read(root);
        const id = record?.id || record?.target;
        if (!isGitId(id)) continue;
        const next = id.length === 64 ? 'sha256' : 'sha1';
        if (format && format !== next) throw new Error('Cannot combine SHA-1 and SHA-256 Git histories');
        format = next;
    }
    return format || 'sha1';
}

export async function gitReplay(source, writer) {
    const roots = [...(source.gitOrigins || []), ...(source.gitRefs || [])];
    const { byVersion, records, trees } = await readGitOrigins(roots, source.readObject);
    const written = new Set();
    const filesByTree = new Map();
    const lfsObjects = new Map();
    const blobs = new Map();
    const damaged = () => new Error('Cannot preserve Git history. Import the complete repository again');
    const load = async (hash) => {
        const bytes = isHistoryHash(hash) && await source.loadAsset(hash);
        if (!bytes) throw damaged();
        return bytes;
    };

    async function replayRoot(root) {
        if (!root) return null;
        const pending = [root];
        while (pending.length) {
            const hash = pending.pop();
            if (written.has(hash)) continue;
            const record = records.get(hash);
            if (!filesByTree.has(record.tree)) {
                const files = new Map();
                for (const [path, mode, blob, lfs, available] of trees.get(record.tree)) {
                    checkGitPath(path);
                    if (mode === GITLINK) {
                        if (!isGitId(blob)) throw damaged();
                        files.set(path, { id: blob, mode });
                        continue;
                    }
                    if (mode === SYMLINK) writer.hasSymlinks = true;
                    if (!blobs.has(blob)) {
                        const bytes = await load(blob);
                        blobs.set(blob, { bytes, id: await writer.add('blob', bytes) });
                    }
                    const file = { ...blobs.get(blob), mode, lfs };
                    if (lfs) {
                        const pointer = lfsPointer(file.bytes);
                        if (pointer?.oid !== lfs) throw damaged();
                        if (available && !lfsObjects.get(lfs)) {
                            const payload = await load(lfs);
                            if (payload.length !== pointer.size || await source.hashBytes(payload) !== lfs) throw damaged();
                            lfsObjects.set(lfs, payload);
                        } else if (!lfsObjects.has(lfs)) lfsObjects.set(lfs, null);
                    }
                    files.set(path, file);
                }
                filesByTree.set(record.tree, {
                    files, id: record.targetType === 'blob' ? files.get('payload')?.id : await writer.addTree(files)
                });
            }
            if (record.targetType) {
                if (filesByTree.get(record.tree).id !== record.id) throw damaged();
                written.add(hash);
                pending.pop();
                continue;
            }
            const body = await load(record.body);
            const headers = bytesText(body).split('\n\n', 1)[0].split('\n');
            const parents = headers.filter((line) => line.startsWith('parent ')).map((line) => line.slice(7));
            const expected = record.boundary || record.parents.map((parent) => records.get(parent).id);
            if (!isGitId(record.id) || await writer.add('commit', body) !== record.id
                || headers[0] !== `tree ${filesByTree.get(record.tree).id}`
                || parents.length !== expected.length
                || parents.some((id, i) => !isGitId(id) || id !== expected[i])) throw damaged();
            if (record.boundary) writer.shallow.add(record.id);
            written.add(hash);
            pending.push(...record.parents);
        }
        const record = records.get(root);
        return { id: record.id, files: filesByTree.get(record.tree).files };
    }
    const refs = new Map();
    for (const hash of source.gitRefs || []) {
        const { ref, target, chain, parents } = records.get(hash);
        if (isGitId(target)) {
            let expected = target;
            for (const [id, body] of chain) {
                const bytes = await load(body);
                if (id !== expected || await writer.add('tag', bytes) !== id) throw damaged();
                expected = bytesText(bytes).match(/^object ([a-f0-9]+)\n/)?.[1];
            }
            if ((await replayRoot(parents[0]))?.id !== expected) throw damaged();
        } else if (!/^ref: refs\/remotes\/[^\r\n]+$/.test(target)) throw damaged();
        refs.set(ref, target);
    }
    for (const target of refs.values()) {
        if (!isGitId(target) && !isGitId(refs.get(target.slice(5)))) throw damaged();
    }
    return { refs, lfsObjects, replay: (version) => replayRoot(byVersion.get(version)) };
}

// Grid has no editor for these paths. A Git-side deletion is a change too.
export async function inheritGitFiles(parents, inherited, mergeBase) {
    const [ours, theirs] = parents.map((parent) => inherited.get(parent));
    if (!ours || !theirs || ours === theirs) return ours || theirs;
    const base = inherited.get(await mergeBase(...parents)) || new Map();
    const same = (a, b) => a?.id === b?.id && a?.mode === b?.mode;
    const result = new Map();
    for (const path of new Set([...ours.keys(), ...theirs.keys()])) {
        const left = ours.get(path);
        const right = theirs.get(path);
        const before = base.get(path);
        if (!same(left, right) && !same(left, before) && !same(right, before)) {
            throw new Error(`Merge conflicting repository file ${path} in Git before backing up`);
        }
        const file = same(left, before) ? right : left;
        if (file) result.set(path, file);
    }
    checkPortablePaths(result.keys(), 'Merge conflicting repository paths in Git first');
    return result;
}

// Only local manifests change when an import fills a shallow boundary.
// Match exact Git objects, never branch labels or unverified Grid trailers.
// Rebuild references from the oldest changed parent up, without recursion.
export async function deepenGitOrigins(roots, read, save) {
    const { records, trees } = await readGitOrigins(roots, read);
    const replacements = new Map();
    // A later copy of the same native commit can supply previously missing
    // objects. Never claim arbitrary local blobs on the strength of a pointer.
    const verified = new Map();
    for (const { id, tree } of records.values()) {
        if (!tree) continue;
        for (const [, , blob, oid, available] of trees.get(tree)) {
            if (available) {
                if (!verified.has(id)) verified.set(id, new Set());
                verified.get(id).add(blob);
            }
        }
    }
    if (!verified.size && ![...records.values()].some((record) => record.boundary)) return replacements;
    const complete = new Map();
    for (const [hash, record] of records) {
        if (!record.boundary) complete.set(record.id, hash);
    }
    for (const root of roots) {
        const pending = [root];
        while (pending.length) {
            const hash = pending.at(-1);
            if (replacements.has(hash)) {
                pending.pop();
                continue;
            }
            const record = records.get(hash);
            const deeper = record.boundary && complete.get(record.id);
            if (deeper) {
                if (!replacements.has(deeper)) pending.push(deeper);
                else replacements.set(hash, replacements.get(deeper));
                continue;
            }
            const waiting = record.parents.filter((parent) => !replacements.has(parent));
            if (waiting.length) {
                pending.push(...waiting);
                continue;
            }
            const parents = record.parents.map((parent) => replacements.get(parent));
            let next = hash;
            let tree = record.tree;
            const present = verified.get(record.id);
            if (present && trees.get(tree).some(([, , blob, oid, available]) => oid && !available && present.has(blob))) {
                const entries = trees.get(tree).map(entry => entry[3] && present.has(entry[2])
                    ? [...entry.slice(0, 4), true] : entry);
                const encoded = await encodeHistoryObject({ entries });
                await save(encoded);
                tree = encoded.hash;
            }
            if (tree !== record.tree || parents.some((parent, i) => parent !== record.parents[i])) {
                const encoded = await encodeHistoryObject({ ...record, parents, ...(tree ? { tree } : {}) });
                await save(encoded);
                next = encoded.hash;
            }
            replacements.set(hash, next);
        }
    }
    return replacements;
}

// Unsigned native commits have a stable identity even when the available
// history starts in the middle of a branch. Resolve their Grid parent hashes
// from the verified Git graph, skipping non-Grid steps just like import.
export function gitAncestry({ records, byVersion }) {
    const links = new Map();
    for (const [version, root] of byVersion) {
        const record = records.get(root);
        const parents = new Set();
        const visited = new Set();
        const pending = [...record.parents].reverse();
        let shallow = !!record.boundary;
        while (pending.length) {
            const hash = pending.pop();
            if (visited.has(hash)) continue;
            visited.add(hash);
            const step = records.get(hash);
            if (step.version) parents.add(step.version);
            else {
                shallow ||= !!step.boundary;
                pending.push(...[...step.parents].reverse());
            }
        }
        links.set(version, { id: record.id, parents: [...parents], shallow });
    }
    return links;
}
