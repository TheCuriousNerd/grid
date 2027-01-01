import {
    HISTORY_KIND_PREFAB,
    HISTORY_KIND_WORLD,
    canonicalize,
    collectAssetHashes,
    commitObject,
    encodeHistoryObject,
    encodeTree,
    hashCanonicalText,
    isHistoryHash,
    missingHistoryFeatures,
    treeObject
} from './History.js';
import { BackupLog } from './HistoryBackups.js';
import { GitReader, GitWriter, bytesText, readZip, textBytes, zipRepository } from './GitFormat.js';

/**
 * Grid history as an ordinary Git repository, and back.
 *
 *   grid.json                    what this repository is; the same in every version
 *   world.json or prefab.json    name, space, and world-level components
 *   objects/<xx>/<id>.json       one readable file per object
 *   assets/<sha256>.<ext>        the files those objects use
 *
 * Each Grid version is one Git commit. What Git has no place for goes in
 * trailers at the end of the commit message rather than in a file, because a
 * file every version changes would conflict on every Git merge.
 *
 * The conversion is fixed: the same version always gives the same Git commit,
 * so a later export continues an earlier one instead of rewriting it. Changing
 * anything written here (the constant files, the JSON layout, the trailers)
 * breaks that for every backup already made. Add a new layout version instead.
 * The one thing that differs between computers is which attached files are here,
 * so `HistoryBackups.js` remembers what earlier backups held.
 *
 * Reading back rebuilds each version and compares hashes. One that matches is
 * the original, signature included. One that does not was made or edited in
 * Git; it is kept as a new, unsigned version that says so.
 */

export const GIT_LAYOUT_VERSION = 1;
export const GIT_EXPORT_EXTENSION = '.zip';

// GitHub warns above 50 MiB and refuses above 100 MiB. Others vary; this is safe
// everywhere.
export const GIT_ASSET_MAX_BYTES = 50 * 1024 * 1024;
// All of them together. A backup holds each file twice (history and folder)
// and is built in memory.
const GIT_ASSETS_MAX_BYTES = 200 * 1024 * 1024;
export const GIT_IMPORT_MAX_BYTES = 512 * 1024 * 1024;
const GIT_UNPACKED_MAX_BYTES = 1024 * 1024 * 1024;
const GIT_OBJECT_MAX_BYTES = 128 * 1024 * 1024;
const GIT_IMPORT_MAX_VERSIONS = 5000;
const GIT_IMPORT_MAX_BRANCHES = 32;

// Refuses an oversized zip before its bytes are read.
export async function isZipFile(file) {
    if (typeof file?.slice !== 'function') return false;
    const start = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const zip = start[0] === 0x50 && start[1] === 0x4b && start[2] === 3 && start[3] === 4;
    if (zip && file.size > GIT_IMPORT_MAX_BYTES) throw new Error('This backup is too large to read');
    return zip;
}

const NO_MESSAGE = '(no message)';
// Left in place of a file that is too large. Not a Git LFS pointer, which would
// promise a file no server was ever sent; some refuse an upload over that.
const LEFT_OUT = 'This file was too large for a Grid backup, so it is not included.\n';
async function assetHash(bytes) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const leftOutNote = (hash, size) => `${LEFT_OUT}sha256 ${hash}\nsize ${size}\n`;
const CONSTANT_FILES = {
    '.gitattributes': '* text eol=lf\nassets/** -text\n',
    'README.md': '# Grid backup\n\n'
        + 'This repository was made by Grid Zero (https://gridzero.dev). Each version is a commit.\n\n'
        + '- To open the latest version, download this repository as a zip and import that file\n'
        + '  in Grid.\n'
        + '- To bring back every version, clone it with Git, zip the whole folder, and import that.\n'
};
const INFO_FILES = { [HISTORY_KIND_WORLD]: 'world.json', [HISTORY_KIND_PREFAB]: 'prefab.json' };
const infoFile = (kind) => INFO_FILES[kind] || 'info.json';

function sorted(value) {
    if (Array.isArray(value)) return value.map(sorted);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
}

const prettyJson = (value) => textBytes(`${JSON.stringify(sorted(value), null, 2)}\n`);

// Ids are normally UUIDs, and a copy adds `~` and eight digits. Anything a file
// system could trip over (case, reserved names, length) gets a hashed name; the
// real id is inside the file.
async function objectPath(id) {
    const digest = await hashCanonicalText(id);
    const name = /^[a-z0-9][a-z0-9-]{7,79}(?:~[0-9a-f]{8})?$/.test(id) ? id : `id-${digest.slice(0, 32)}`;
    return `objects/${digest.slice(0, 2)}/${name}.json`;
}

// A file keeps the ending the version's own records give it, whatever its type, so
// it opens in the right app. Where two of them disagree, the first in order counts.
function collectEndings(value, into = new Map()) {
    if (!value || typeof value !== 'object') return into;
    const hash = String(value.hash || '').toLowerCase();
    const ending = typeof value.name === 'string'
        && value.name.match(/\.[a-z0-9]{1,16}$/i)?.[0].toLowerCase();
    if (ending && isHistoryHash(hash) && !(into.get(hash) <= ending)) into.set(hash, ending);
    for (const child of Object.values(value)) collectEndings(child, into);
    return into;
}

// For a file whose name has no ending. Part of the layout: adding a type here
// would change the Git ids of backups that already hold one.
function sniffedEnding(bytes) {
    const ascii = (from, to) => String.fromCharCode(...bytes.subarray(from, to));
    if (ascii(1, 4) === 'PNG') return '.png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg';
    if (ascii(0, 4) === 'GIF8') return '.gif';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return '.webp';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return '.wav';
    if (ascii(0, 4) === 'glTF') return '.glb';
    if (ascii(0, 4) === '%PDF') return '.pdf';
    if (ascii(0, 4) === 'OggS') return '.ogg';
    if (ascii(0, 3) === 'ID3') return '.mp3';
    if (ascii(4, 8) === 'ftyp') return '.mp4';
    return '';
}

// Grid's branch names are looser than Git's.
function gitBranchName(name) {
    return name.split('/')
        .map((part) => part.replace(/\.{2,}/g, '.').replace(/^\.+|\.+$/g, '').replace(/\.lock$/i, '-lock'))
        .filter(Boolean).join('/') || 'branch';
}

function commitMessage(hash, commit, signature) {
    const { message = '', ...meta } = commit;
    // Tidied the way Git itself does when a commit is amended or rebased. What
    // that would still change is kept in full below.
    const cleaned = message.replace(/\r\n?/g, '\n').replace(/\0/g, '')
        .replace(/[^\S\n]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
    const shown = bytesText(textBytes(cleaned)) || NO_MESSAGE;
    if (shown !== message || /^#/m.test(shown)) meta.message = message;
    return `${shown}\n\nGrid-Version: ${hash}\nGrid-Meta: ${canonicalize(meta)}\n`
        + (signature ? `Grid-Signature: ${signature}\n` : '');
}

// Git tools add lines of their own (a sign-off, a change id) before, between, or
// after these. That is no reason to doubt a version: its hash decides that.
function parseMessage(raw) {
    const text = raw.replace(/\r\n/g, '\n');
    const at = text.lastIndexOf('\nGrid-Version: ');
    if (at < 0) return { message: text.trim(), meta: null };
    const line = (name) => text.slice(at).match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1] ?? null;
    const message = text.slice(0, Math.max(0, text.lastIndexOf('\n\n', at)));
    try {
        return {
            message,
            version: line('Grid-Version'),
            meta: { message, ...JSON.parse(line('Grid-Meta')) },
            signature: line('Grid-Signature')
        };
    } catch {
        return { message, meta: null };
    }
}

function folderName(label) {
    return String(label || '').normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^[.-]+|[.-]+$/g, '').slice(0, 48) || 'grid-history';
}

/**
 * Build the zip. `source` is `{ branches, head, readCommit, readTreeParts,
 * readObject, getSignature, loadAsset, backups }`; `head` is a branch name or a
 * version, and `backups` what earlier ones held. Returns `{ bytes, filename,
 * summary, log }`, where the summary says what a person should know before
 * putting the file anywhere public, and the log is for `backups` once this one
 * is saved. With `currentOnly`, the
 * folder and file get their own name, so unzipping one never lands in a full
 * backup's repository.
 */
export async function exportHistoryToGit(source, {
    label = '', kind = HISTORY_KIND_WORLD, currentOnly = false
} = {}) {
    const writer = new GitWriter();
    const objectBlobs = new Map();
    const assetBlobs = new Map();
    const assetFiles = new Map();
    const assetNotes = new Map();
    const log = new BackupLog();
    const commits = new Map();
    const everObjects = new Set();
    const missingAssets = new Set();
    const external = new Set();
    let assisted = false;
    let coordinated = false;
    let omittedBytes = false;
    const lostAssets = new Set();
    const messages = [];
    const authors = new Set();
    let assetBytes = 0;
    let boundaries = 0;
    let tipFiles = null;
    let tipObjects = 0;
    let laterAssets = [];

    const addFile = async (bytes) => ({ id: await writer.add('blob', bytes), bytes });
    const constants = {
        'grid.json': prettyJson({ format: 'grid-history', kind, version: GIT_LAYOUT_VERSION })
    };
    for (const [path, text] of Object.entries(CONSTANT_FILES)) constants[path] = textBytes(text);
    const constantFiles = [];
    for (const [path, bytes] of Object.entries(constants)) {
        constantFiles.push([path, await addFile(bytes)]);
    }

    // Only its place in the repository is kept, not the bytes.
    const loadAsset = async (hash) => {
        let bytes = await source.loadAsset(hash);
        if (bytes && await assetHash(bytes) !== hash) bytes = null;
        assetBlobs.set(hash, !!bytes);
        return bytes;
    };

    // The file, the note in its place, or null, for one version. What an
    // earlier backup did with that version comes first; see HistoryBackups.
    const addAsset = async (hash, version, commit, ending) => {
        const keptFile = () => {
            const { sniffed, file } = assetFiles.get(hash);
            return [`assets/${hash}${ending ?? sniffed}`, file];
        };
        const decided = await source.backups?.decided(version, commit, hash);
        const done = (state, entry, details) => {
            if (state !== 'kept') omittedBytes = true;
            log.add(version, commit, hash, state, details);
            return entry;
        };
        const note = async (size) => {
            if (!assetNotes.has(hash)) {
                const text = textBytes(leftOutNote(hash, size));
                assetNotes.set(hash, { size, entry: [`assets/${hash}`, await addFile(text)] });
            }
            return done('noted', assetNotes.get(hash).entry, { size });
        };
        if (decided?.state === 'missing') {
            if (!assetBlobs.has(hash)) await loadAsset(hash);
            if (!assetBlobs.get(hash)) missingAssets.add(hash);
            return done('missing', null);
        }
        if (decided?.state === 'noted') return await note(decided.size);
        if (assetFiles.has(hash)) return done('kept', keptFile());
        if (!decided && assetNotes.has(hash)) return await note(assetNotes.get(hash).size);

        const bytes = assetBlobs.get(hash) === false ? null : await loadAsset(hash);
        if (!bytes) {
            missingAssets.add(hash);
            if (decided) lostAssets.add(hash);
            return done('missing', null, { lost: !!decided });
        }
        if (!decided && (bytes.length > GIT_ASSET_MAX_BYTES
            || assetBytes + bytes.length > GIT_ASSETS_MAX_BYTES)) {
            return await note(bytes.length);
        }
        assetBytes += bytes.length;
        assetFiles.set(hash, { sniffed: sniffedEnding(bytes), file: await addFile(bytes) });
        return done('kept', keptFile());
    };

    const addObject = async (hash) => {
        if (!objectBlobs.has(hash)) {
            const object = await source.readObject(hash);
            if (!object) throw new Error(`Object ${hash.slice(0, 8)} is missing or unreadable`);
            if (missingHistoryFeatures(object).length) {
                throw new Error(`Object ${hash.slice(0, 8)} needs a newer Grid, so it cannot be backed up here`);
            }
            // Derive dependencies from the payload too, so v1 and unsigned
            // Git edits get the same warning as newly recorded versions.
            for (const { kind, id } of source.dependencies?.(object) || []) {
                external.add(JSON.stringify([kind, id]));
            }
            objectBlobs.set(hash, {
                file: [await objectPath(object.id), await addFile(prettyJson(object))],
                assets: collectAssetHashes(object, new Set()),
                endings: collectEndings(object)
            });
        }
        return objectBlobs.get(hash);
    };

    const convert = async (hash, commit) => {
        const { tree, missing = [] } = await source.readTreeParts(commit.tree);
        missing.push(...missingHistoryFeatures(commit));
        if (commit.kind !== kind) missing.push('kind');
        if (!tree || missing.length) {
            throw new Error(missing.length
                ? `Version ${hash.slice(0, 8)} needs a newer Grid, so it cannot be backed up here`
                : `Version ${hash.slice(0, 8)} is missing or unreadable`);
        }
        assisted ||= commit.source?.type === 'agent';
        coordinated ||= !!commit.changeSet;
        const { entities, version, ...info } = tree;
        const files = new Map(constantFiles);
        files.set(infoFile(kind), await addFile(prettyJson(info)));
        const assets = collectAssetHashes(tree.components ?? [], new Set());
        const endings = collectEndings(tree.components ?? []);
        for (const [id, objectHash] of Object.entries(entities)) {
            const object = await addObject(objectHash);
            files.set(...object.file);
            everObjects.add(id);
            for (const asset of object.assets) assets.add(asset);
            for (const [asset, ending] of object.endings) {
                if (!(endings.get(asset) <= ending)) endings.set(asset, ending);
            }
        }
        const later = [];
        for (const asset of assets) {
            const file = await addAsset(asset, hash, commit, endings.get(asset));
            if (file) files.set(...file);
            else if (assetBlobs.get(asset)) later.push(asset);
        }

        const parents = [];
        for (const parent of commit.parents || []) {
            if (commits.has(parent)) parents.push(commits.get(parent));
            else boundaries++;
        }
        const key = commit.authorPublicKey || 'unknown';
        authors.add(key);
        for (const author of Object.keys(commit.authors || {})) authors.add(author);
        if (commit.message) messages.push(commit.message);
        const who = `Grid user <${key.slice(0, 16).replace(/[^A-Za-z0-9]/g, '') || 'unknown'}@grid.invalid> `
            + `${Math.max(0, Math.floor((commit.committedAt || 0) / 1000))} +0000`;
        const { hash: ignored, ...stored } = commit;
        commits.set(hash, await writer.add('commit', textBytes(
            `tree ${await writer.addTree(new Map([...files].map(([path, { id }]) => [path, id])))}\n`
            + parents.map((id) => `parent ${id}\n`).join('')
            + `author ${who}\ncommitter ${who}\n\n`
            + commitMessage(hash, stored, source.getSignature(hash))
        )));
        return { files, objects: Object.keys(entities).length, later };
    };

    const branches = {};
    const used = new Set();
    const tips = Object.entries(source.branches);
    let headBranch = null;
    if (!source.branches[source.head] && isHistoryHash(source.head)
        && !tips.some(([, hash]) => hash === source.head)) {
        tips.push(['current', source.head]);
    }
    if (!tips.length) throw new Error('There is no recorded history to back up');
    const headName = source.branches[source.head]
        ? source.head
        : tips.find(([, hash]) => hash === source.head)?.[0] || tips[0][0];

    let lastPause = performance.now();
    for (const [name, tip] of tips) {
        // Parents first, without recursion: histories are long chains.
        const pending = [tip];
        while (pending.length) {
            const hash = pending.at(-1);
            if (commits.has(hash)) {
                pending.pop();
                continue;
            }
            const commit = await source.readCommit(hash);
            if (!commit) throw new Error(`Version ${hash.slice(0, 8)} is missing or unreadable`);
            const waiting = [];
            for (const parent of commit.parents || []) {
                if (!commits.has(parent) && !source.shallow?.has(parent)) waiting.push(parent);
            }
            if (waiting.length) {
                pending.push(...waiting);
                continue;
            }
            const converted = await convert(hash, commit);
            if (hash === source.branches[headName] || hash === source.head) {
                tipFiles = converted.files;
                tipObjects = converted.objects;
                laterAssets = converted.later;
            }
            pending.pop();
            if (performance.now() - lastPause > 30) {
                await new Promise((resolve) => setTimeout(resolve, 0));
                lastPause = performance.now();
            }
        }
        let gitName = gitBranchName(name);
        // Git keeps branches as files, so `a` and `a/b`, or two names that
        // differ only in case, cannot both exist.
        const clashes = (candidate) => [...used].some((other) => {
            const [a, b] = [other.toLowerCase(), candidate.toLowerCase()];
            return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
        });
        for (let n = 2; clashes(gitName); n++) gitName = `${gitBranchName(name).replaceAll('/', '-')}-${n}`;
        used.add(gitName);
        branches[gitName] = commits.get(tip);
        if (name === headName) headBranch = gitName;
    }

    const folder = `${folderName(label)}${currentOnly ? '-current' : ''}`;
    return {
        bytes: await zipRepository({ folder, writer, branches, head: headBranch, files: tipFiles }),
        filename: `${folder}-git${GIT_EXPORT_EXTENSION}`,
        summary: {
            versions: commits.size,
            externalDependencies: external.size,
            assisted,
            coordinated,
            allAssetBytesIncluded: !omittedBytes,
            branches: Object.keys(branches),
            objects: tipObjects,
            deletedObjects: everObjects.size - tipObjects,
            messages: messages.length,
            authors: authors.size,
            assets: assetFiles.size,
            assetBytes,
            missingAssets: [...missingAssets],
            largeAssets: [...assetNotes].map(([hash, { size }]) => ({ hash, size })),
            // Here now, but not when the latest version was first backed up.
            laterAssets,
            // In an earlier backup but gone since, so this one cannot continue it.
            lostAssets: [...lostAssets],
            incomplete: boundaries > 0
        },
        log
    };
}

/**
 * Read a zipped repository, or a site's "Download ZIP" (GitHub, Gitea), which
 * has the files but not the history. Changes nothing; returns what to store:
 *
 *   { kind, label, heads: [{ hash, branch }], commits: Map hash → info,
 *     objects: Map hash → text, signatures: Map, assets: Map hash → bytes,
 *     boundaries, skipped, missingAssets, historyIncluded, newer, log }
 *
 * `info` is `{ original, signed }`. `verifySignature(hash, signature, key)`
 * decides `signed`.
 */
export async function importHistoryFromGit(zipBytes, { kind: expectedKind, verifySignature }) {
    if (zipBytes.length > GIT_IMPORT_MAX_BYTES) throw new Error('This backup is too large to read');
    const archive = readZip(zipBytes, { maxBytes: GIT_UNPACKED_MAX_BYTES });
    const gitFolder = GitReader.locate(archive);

    const objects = new Map();
    const commits = new Map();
    const signatures = new Map();
    const assetBlobs = new Map();
    const neededAssets = new Set();
    const versionAssets = [];
    const boundaries = new Set();
    const skipped = [];
    const parsedObjects = new Map();
    let kind = null;
    let newer = false;

    const keep = async (value) => {
        const encoded = await encodeHistoryObject(value);
        objects.set(encoded.hash, encoded.text);
        return encoded.hash;
    };

    // `files` maps path → blob key, `read(key)` gives its bytes.
    const readVersion = async (files, read) => {
        const json = async (path) => {
            try {
                return JSON.parse(bytesText(await read(files.get(path))));
            } catch {
                throw new Error(`${path} is not valid JSON`);
            }
        };
        if (!files.has('grid.json')) throw new Error('This is not a Grid backup');
        const about = await json('grid.json');
        if (about?.format !== 'grid-history') throw new Error('This is not a Grid backup');
        if (about.kind !== expectedKind) {
            throw new Error(about.kind === HISTORY_KIND_PREFAB
                ? 'This backup holds a Prefab. Import it from the Inventory instead'
                : about.kind === HISTORY_KIND_WORLD
                    ? 'This backup holds a world. Import it from Layer History instead'
                    : 'This backup holds something this version of Grid does not know');
        }
        kind = about.kind;
        const info = files.has(infoFile(kind)) ? await json(infoFile(kind)) : {};
        const entities = {};
        const values = [];
        const assets = new Map();
        for (const [path, key] of files) {
            if (path.startsWith('assets/')) {
                const hash = path.match(/^assets\/([0-9a-f]{64})(?:\.[a-z0-9]+)?$/)?.[1];
                if (!hash) continue;
                assets.set(hash, key);
                // One version can hold a note where another has the file.
                if (!assetBlobs.has(hash)) assetBlobs.set(hash, new Map());
                assetBlobs.get(hash).set(key, () => read(key));
                continue;
            }
            if (!path.startsWith('objects/') || !path.endsWith('.json')) continue;
            let parsed = parsedObjects.get(key);
            if (!parsed) {
                const value = await json(path);
                if (typeof value?.id !== 'string' || !value.id || typeof value.type !== 'string'
                    || value.id === '__proto__') {
                    throw new Error(`${path} is not a Grid object`);
                }
                parsed = { id: value.id, value, ...(await encodeHistoryObject(value)) };
                parsedObjects.set(key, parsed);
            }
            if (entities[parsed.id]) throw new Error(`Two files describe object ${parsed.id}`);
            entities[parsed.id] = parsed.hash;
            values.push(parsed);
        }
        return {
            info, entities, values, assets,
            newerLayout: about.version !== GIT_LAYOUT_VERSION || !!about.needs,
            newer: missingHistoryFeatures(info).length > 0
                || values.some(({ value }) => missingHistoryFeatures(value).length > 0)
        };
    };

    const keepTree = async (tree, values) => {
        const { root, groups } = await encodeTree(tree);
        for (const part of [root, ...groups]) objects.set(part.hash, part.text);
        for (const { hash, text, value } of values) {
            objects.set(hash, text);
            collectAssetHashes(value, neededAssets);
        }
        collectAssetHashes(tree.components ?? [], neededAssets);
        return root.hash;
    };

    // A version made or edited outside Grid: new, unsigned, and marked.
    const adopt = async ({ info, entities, values }, details) => {
        const tree = await keepTree({
            ...info,
            ...treeObject({
                layerInfo: info.layerInfo,
                components: Array.isArray(info.components) ? info.components : [],
                entities
            })
        }, values);
        const hash = await keep({
            ...commitObject({ kind, tree, ...details }),
            source: { type: 'git', author: String(details.authorName || '').slice(0, 80) }
        });
        commits.set(hash, { original: false, signed: false });
        return hash;
    };

    const heads = [];
    let label = '';
    if (!gitFolder) {
        const about = [...archive.keys()].filter((path) => /(^|\/)grid\.json$/.test(path))
            .sort((a, b) => a.length - b.length)[0];
        if (!about) throw new Error('This zip does not hold a Grid backup');
        const prefix = about.slice(0, -'grid.json'.length);
        const files = new Map([...archive.keys()].filter((path) => path.startsWith(prefix))
            .map((path) => [path.slice(prefix.length), path]));
        const version = await readVersion(files, async (path) => archive.get(path));
        if (version.newerLayout || version.newer) {
            throw new Error('This backup was made by a newer version of Grid');
        }
        label = version.info.layerInfo?.name || '';
        heads.push({
            branch: null,
            hash: await adopt(version, {
                committedAt: Date.now(),
                message: 'Imported from files, without earlier versions'
            })
        });
    } else {
        const git = new GitReader(archive, gitFolder, { maxObjectBytes: GIT_OBJECT_MAX_BYTES });
        const { head, branch: currentBranch, branches, shallow } = git.refs();
        const tips = Object.entries(branches)
            .sort(([a, idA], [b, idB]) => (idB === head) - (idA === head)
                || (b === currentBranch) - (a === currentBranch) || (a < b ? -1 : 1));
        if (head && !tips.some(([, id]) => id === head)) tips.unshift([null, head]);
        if (!tips.length) throw new Error('This Git repository has no commits');

        // Git commit → the Grid versions that stand for it.
        const mapped = new Map();
        const readBlob = async (id) => {
            const blob = await git.read(id);
            if (blob?.type !== 'blob') throw new Error('a file is missing');
            return blob.body;
        };
        let name = '';
        const convert = async (id, commit) => {
            const parents = [...new Set(commit.parents.flatMap((parent) => mapped.get(parent) || []))];
            const { message, meta, version: named, signature } = parseMessage(commit.message);
            const files = await git.listFiles(commit.tree);
            const version = await readVersion(files, readBlob);
            name = version.info.layerInfo?.name || '';

            // A newer layout may keep files in places this build would drop.
            if (meta && meta.kind !== kind) throw new Error('The commit belongs to another kind of history');
            if (!version.newerLayout && meta && isHistoryHash(meta.tree)) {
                const tree = { version: 1, ...version.info, entities: version.entities };
                const [{ root }, encoded] = [await encodeTree(tree), await encodeHistoryObject(meta)];
                if (root.hash === meta.tree && encoded.hash === named) {
                    await keepTree(tree, version.values);
                    objects.set(encoded.hash, encoded.text);
                    const signed = !!signature
                        && await verifySignature(named, signature, meta.authorPublicKey);
                    if (signed) signatures.set(named, signature);
                    commits.set(named, { original: true, signed });
                    const needed = collectAssetHashes(tree.components ?? [], new Set());
                    for (const { value } of version.values) collectAssetHashes(value, needed);
                    if (version.newer || missingHistoryFeatures(meta).length) {
                        // Which of its files it uses is not known here: keep all.
                        newer = true;
                        for (const asset of version.assets.keys()) neededAssets.add(asset);
                    }
                    versionAssets.push({ version: named, commit: meta, needed, files: version.assets });
                    for (const parent of meta.parents || []) boundaries.add(parent);
                    return [named];
                }
            }
            if (version.newerLayout || version.newer
                || (meta && missingHistoryFeatures(meta).length)) {
                throw new Error('it was made by a newer version of Grid');
            }
            return [await adopt(version, {
                history: meta?.history || null,
                parents,
                committedAt: commit.authoredAt,
                authorName: commit.authorName,
                message: message.slice(0, 500)
            })];
        };

        for (const [branch, tip] of tips.slice(0, GIT_IMPORT_MAX_BRANCHES)) {
            const pending = [tip];
            while (pending.length) {
                const id = pending.at(-1);
                if (mapped.has(id)) {
                    pending.pop();
                    continue;
                }
                if (mapped.size >= GIT_IMPORT_MAX_VERSIONS) {
                    throw new Error('This repository has too many versions to import');
                }
                const commit = await git.readCommit(id);
                if (!commit) throw new Error(`Git commit ${id.slice(0, 8)} is missing or damaged`);
                const waiting = shallow.has(id) ? [] : commit.parents.filter((parent) => !mapped.has(parent));
                if (waiting.length) {
                    pending.push(...waiting);
                    continue;
                }
                try {
                    mapped.set(id, await convert(id, commit));
                } catch (error) {
                    if (id === tip) {
                        // Other branches may still be fine; the main one has to be.
                        if (id === tips[0][1]) {
                            throw new Error(`The latest version cannot be read: ${error.message}`);
                        }
                    }
                    // A broken step in between (a half-resolved merge, a first
                    // commit without Grid files) is left out, and what follows
                    // it continues from what came before.
                    skipped.push({ id, reason: error.message });
                    mapped.set(id, commit.parents.flatMap((parent) => mapped.get(parent) || []));
                }
                pending.pop();
            }
            // The name the layer has now, not the one it started with.
            label ||= name;
            const hash = skipped.some(({ id }) => id === tip) ? null : mapped.get(tip)[0];
            if (hash) heads.push({ hash, branch });
        }
    }

    const assets = new Map();
    const missingAssets = [];
    const notes = new Map();
    for (const hash of neededAssets) {
        for (const [key, read] of assetBlobs.get(hash) || []) {
            const bytes = await read();
            const actual = bytes && await assetHash(bytes);
            if (actual === hash) assets.set(hash, bytes);
            else if (bytes?.length < 1000) {
                // The note left in place of a large file, or an altered one.
                const size = Number(bytesText(bytes).match(/\nsize (\d+)\n$/)?.[1]);
                if (bytesText(bytes) === leftOutNote(hash, size)) notes.set(key, size);
            }
        }
        if (!assets.has(hash)) missingAssets.push(hash);
    }
    const log = new BackupLog();
    for (const { version, commit, needed, files } of versionAssets) {
        for (const hash of needed) {
            const key = files.get(hash);
            if (key === undefined) log.add(version, commit, hash, 'missing');
            else if (notes.has(key)) log.add(version, commit, hash, 'noted', { size: notes.get(key) });
            else log.add(version, commit, hash, 'kept');
        }
    }
    return {
        kind,
        label,
        heads,
        commits,
        objects,
        signatures,
        assets,
        missingAssets,
        skipped,
        historyIncluded: !!gitFolder,
        newer,
        log,
        boundaries: [...boundaries].filter((hash) => !commits.has(hash))
    };
}
