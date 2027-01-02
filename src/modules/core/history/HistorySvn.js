// SVN uses the visible Grid document layout. No Git pack, signature,
// working-copy administrative file or repository credential enters a commit.
import { readSvnManifest, SVN_MANIFEST, svnPathIndex, SVN_MAX_VERSIONS, SVN_MAX_FILE_ENTRIES } from '../../../../shared/svn-project.js';
import {
    collectAssetHashes, commitObject, encodeHistoryObject, encodeTree,
    HISTORY_KIND_PREFAB, HISTORY_KIND_WORLD, missingHistoryFeatures, treeObject
} from './History.js';

const decode = new TextDecoder('utf-8', { fatal: true });
const check = (ok, message) => { if (!ok) throw new Error(message); };
const validPath = value => typeof value === 'string' && value.startsWith('/') && value.length <= 4096
    && !/[\x00-\x1f\\]/.test(value) && !value.split('/').some(part => part === '..' || part === '.');

function parse(bytes, name) {
    check(bytes instanceof Uint8Array, 'Missing SVN project file ' + name);
    let value;
    try { value = JSON.parse(decode.decode(bytes)); } catch { throw new Error('Invalid JSON in ' + name); }
    check(value && typeof value === 'object' && !Array.isArray(value) && !missingHistoryFeatures(value).length,
        'Unsupported SVN project document ' + name);
    return value;
}

async function assetDigest(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function prepareSvnImport(input, kind, { signal, onProgress } = {}) {
    const { uuid, path, peg, versions, snapshot } = input;
    check([HISTORY_KIND_WORLD, HISTORY_KIND_PREFAB].includes(kind)
        && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid)
        && validPath(path) && Number.isSafeInteger(peg) && typeof snapshot === 'boolean'
        && Array.isArray(versions) && versions.length && versions.length <= (snapshot ? 1 : SVN_MAX_VERSIONS),
    'Invalid SVN source');
    const objects = new Map();
    const assets = new Map();
    const needed = new Set();
    const commits = [];
    let previous = 0;
    let definitionId;
    let objectNames;
    const seen = new WeakSet();
    const digests = new WeakMap();
    const records = new WeakMap();
    let entries = 0;
    let budget = 192 * 1024 * 1024;
    let externals = false;
    for (const version of versions) {
        signal?.throwIfAborted();
        const { revision, date, message, author, copies, properties } = version;
        check(Number.isSafeInteger(revision) && revision > previous && revision <= peg && validPath(version.path)
            && Number.isFinite(Date.parse(date)) && typeof message === 'string' && typeof author === 'string'
            && Array.isArray(properties) && Array.isArray(copies) && version.files.length <= 5000,
        'Invalid SVN revision metadata');
        previous = revision;
        externals ||= properties.some(p => p.name === 'svn:externals');
        const files = new Map();
        const register = svnPathIndex();
        for (const { name, bytes } of version.files) {
            register(name);
            check(bytes instanceof Uint8Array && !files.has(name) && ++entries <= SVN_MAX_FILE_ENTRIES
                && (seen.has(bytes) || (budget -= bytes.length) >= 0),
                'Duplicate file or oversized SVN import');
            seen.add(bytes);
            files.set(name, bytes);
        }
        const manifest = files.has(SVN_MANIFEST) ? readSvnManifest(files.get(SVN_MANIFEST)) : null;
        const marker = parse(files.get('grid.json'), 'grid.json');
        check(marker.format === 'grid-history' && marker.version === 1 && !marker.needs,
            'Unsupported Grid layout in SVN');
        check(marker.kind === kind, 'This SVN project holds a different kind of Grid history. Choose the matching import window.');
        const infoName = kind === HISTORY_KIND_PREFAB ? 'prefab.json' : 'world.json';
        const info = parse(files.get(infoName), infoName);
        check(Array.isArray(info.components), 'Invalid Grid component list');
        const entities = {};
        let worldRevision = 0;
        objectNames = [];
        for (const [name, bytes] of files) {
            signal?.throwIfAborted();
            const hash = name.match(/^assets\/([a-f0-9]{64})(?:\.[a-z0-9]+)?$/)?.[1];
            if (hash) {
                if (!digests.has(bytes)) digests.set(bytes, await assetDigest(bytes));
                if (digests.get(bytes) === hash) assets.set(hash, bytes);
                // A Grid omission note or an unresolved LFS pointer is not asset data.
                continue;
            }
            if (!/^objects\/(?:[^/]+\/)*[^/]+\.json$/.test(name)) continue;
            const cached = records.get(bytes);
            const value = cached?.value || parse(bytes, name);
            check(typeof value.id === 'string' && value.id && !(value.id in entities)
                && typeof value.type === 'string' && value.type, 'Invalid or duplicate SVN object');
            if (kind === HISTORY_KIND_PREFAB) {
                check(value.type === 'prefab:definition' && value.data?.id === value.id
                    && (!definitionId || definitionId === value.id), 'Expected one consistent Prefab identity');
                definitionId = value.id;
                worldRevision = Number.isSafeInteger(value.data.revision) ? value.data.revision : 1;
                delete value.data.authorPublicKey;
            }
            const encoded = cached?.encoded || await encodeHistoryObject(value);
            if (!cached) records.set(bytes, { value, encoded });
            objects.set(encoded.hash, encoded.text);
            entities[value.id] = encoded.hash;
            objectNames.push(String(value.data?.name || value.id).slice(0, 96));
            collectAssetHashes(value, needed);
        }
        check(kind !== HISTORY_KIND_PREFAB || objectNames.length === 1, 'Expected one Prefab definition');
        collectAssetHashes(info.components, needed);
        const { root, groups } = await encodeTree(treeObject({ layerInfo: info.layerInfo, components: info.components, entities }));
        for (const part of [root, ...groups]) objects.set(part.hash, part.text);
        // The fetch peg can advance on an unrelated server change. Only the
        // operative path and revision belong in the immutable version.
        const commit = await encodeHistoryObject({
            ...commitObject({ kind, tree: root.hash, parents: commits.slice(-1), worldRevision,
                message, committedAt: Date.parse(date) }),
            source: { type: 'svn', uuid, path: version.path, revision, author, copies, properties, snapshot, ...(manifest && { manifest }) }
        });
        objects.set(commit.hash, commit.text);
        commits.push(commit.hash);
        onProgress?.(commits.length);
    }
    check(versions.at(-1).path === path, 'SVN path changed during import');
    const source = { uuid, path, peg, revision: previous, snapshot };
    return {
        source, objects, commits, head: commits.at(-1), objectNames, externals,
        label: 'SVN r' + previous + ' ' + path,
        assets: new Map([...assets].filter(([hash]) => needed.has(hash))),
        missingAssets: [...needed].filter(hash => !assets.has(hash))
    };
}
