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
import { captureGitOrigins, gitFormatFor, gitReplay, inheritGitFiles, readGitOrigins, MAX_GIT_REFS } from './GitOrigins.js';
import { assetFilter } from './GitAttributes.js';
import { lfsPath, lfsPointer, pointerBytes } from '../../../../shared/git-lfs.js';
import { BackupLog } from './HistoryBackups.js';
import { GITLINK, SYMLINK, GitReader, GitWriter, bytesText, checkGitRefs, isDeviceName, textBytes } from './GitFormat.js';
import { isBundle, runArchiveTask } from './GitBundle.js';

async function archiveTask(task, signal) {
    signal?.throwIfAborted();
    if (typeof Worker === 'undefined') return runArchiveTask(task);
    const { default: ArchiveWorker } = await import('./GitArchiveWorker.js?worker&inline');
    signal?.throwIfAborted();
    const worker = new ArchiveWorker();
    let cancel;
    try {
        return await new Promise((resolve, reject) => {
            cancel = () => reject(signal.reason);
            signal?.addEventListener('abort', cancel, { once: true });
            worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.result);
            worker.onerror = () => reject(new Error('Git archive worker failed'));
            worker.onmessageerror = () => reject(new Error('Could not receive the Git archive'));
            worker.postMessage(task);
        });
    } finally {
        signal?.removeEventListener('abort', cancel);
        worker.terminate();
    }
}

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
export const GIT_IMPORT_MAX_BRANCHES = 32;

function checkBranchCount(count) {
    if (count > GIT_IMPORT_MAX_BRANCHES) throw new Error('Too many Git branches to preserve. Use at most 32 local branches');
}

function checkBudget() {
    let commits = 0;
    let bytes = 0;
    return (type, size) => {
        if (type === 'commit' && ++commits > GIT_IMPORT_MAX_VERSIONS) {
            throw new Error('This repository has too many versions to reopen in Grid');
        }
        if (type === 'tree') return;
        bytes += size;
        if (size > GIT_ASSET_MAX_BYTES || bytes > GIT_ASSETS_MAX_BYTES) {
            throw new Error('The committed Git contents would be too large to reopen in Grid');
        }
    };
}

function refSummary(names) {
    const all = [...names];
    const count = (prefix) => all.filter((name) => name.startsWith('refs/' + prefix + '/')).length;
    return { tags: count('tags'), notes: count('notes'), remotes: count('remotes') };
}

// Refuses an oversized zip before its bytes are read.
export async function isZipFile(file) {
    if (typeof file?.slice !== 'function') return false;
    const start = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const zip = start[0] === 0x50 && start[1] === 0x4b && start[2] === 3 && start[3] === 4;
    if ((zip || isBundle(start)) && file.size > GIT_IMPORT_MAX_BYTES) throw new Error('This backup is too large to read');
    return zip || isBundle(start);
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

// Special entries are opaque repository metadata. They may never stand
// in for a Grid document or be followed to find attachment bytes.
function gridPath(path, kind) {
    return path === 'grid.json' || path === infoFile(kind)
        || /^objects\/.*\.json$/.test(path)
        || /^assets\/[0-9a-f]{64}(?:\.[a-z0-9]+)?$/.test(path);
}

// Project only paths that follow a Grid edit. Keep LFS pointers opaque
// while their referenced content is in use, even if a local blob exists.
function repositoryFiles(files, kind) {
    const extras = new Map();
    for (const [path, file] of files) {
        if (!gridPath(path, kind)) extras.set(path, file);
        else if (file.lfs && path.startsWith('assets/')) {
            extras.set(path.replace(/^assets\/[a-f0-9]{64}/, 'assets/' + file.lfs), file);
        }
    }
    return extras;
}

// Run the same three-way decision as export, using content hashes instead
// of loading the actual file bytes. Do this before touching the live world.
export async function checkGitMerge(roots, parents, { read, mergeBase, kind }) {
    if (!roots.length) return;
    const { records, trees, byVersion } = await readGitOrigins(roots, read);
    const files = new Map();
    const base = await mergeBase(...parents);
    const pending = base ? [...parents, base] : [...parents];
    while (pending.length) {
        const version = pending.at(-1);
        if (!files.has(version)) {
            const original = records.get(byVersion.get(version));
            if (original) {
                const entries = trees.get(original.tree).map(([path, mode, id, lfs]) => [path, { mode, id, lfs }]);
                files.set(version, repositoryFiles(entries, kind));
            } else {
                const ancestors = (await read(version))?.parents || [];
                const waiting = ancestors.filter((parent) => !files.has(parent));
                if (waiting.length) {
                    pending.push(...waiting);
                    continue;
                }
                files.set(version, await inheritGitFiles(ancestors, files, mergeBase));
            }
        }
        pending.pop();
    }
    await inheritGitFiles(parents, files, () => base);
}

function linkSummary(files, git) {
    const submodules = [];
    let symlinks = 0;
    for (const [path, { mode, id }] of files) {
        if (mode === SYMLINK) symlinks++;
        if (mode === GITLINK) {
            submodules.push({ path, commit: id, checkout: git?.submoduleCheckout(path, id) ?? 'missing' });
        }
    }
    return { symlinks, submodules };
}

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
    const name = String(label || '').normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^[.-]+/, '').slice(0, 48).replace(/[.-]+$/, '');
    return name && !isDeviceName(name) ? name : 'grid-history';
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
    label = '', kind = HISTORY_KIND_WORLD, currentOnly = false, lfs = false, objectFormat, bundle, base, signal, onProgress
} = {}) {
    signal?.throwIfAborted();
    if (bundle && !['raw', 'portable'].includes(bundle)) throw new Error('Unknown Git bundle format');
    if (base && !bundle) throw new Error('A base requires a Git bundle');
    const tips = Object.entries(source.branches);
    checkBranchCount(tips.length);
    checkGitRefs(tips.map(([name]) => 'refs/heads/' + name));
    const detached = source.detached === true;
    const headTip = detached ? source.head : source.branches[source.head];
    if (!headTip) throw new Error('There is no recorded history to back up');
    if (detached) tips.unshift([null, headTip]);
    const format = await gitFormatFor([...(source.gitOrigins || []), ...(source.gitRefs || [])], source.readObject, objectFormat);
    const writer = new GitWriter(checkBudget(), format);
    if (lfs && !currentOnly) throw new Error('Start LFS tracking with a current-only copy or commit .gitattributes in Git');
    const { refs, replay, lfsObjects } = await gitReplay({ ...source, hashBytes: assetHash }, writer);
    const inherited = new Map();
    const objectBlobs = new Map();
    const assetBlobs = new Map();
    const assetFiles = new Map();
    const assetNotes = new Map();
    const log = new BackupLog();
    const commits = new Map();
    const everObjects = new Set();
    const missingAssets = new Set();
    const external = new Set();
    let svn = false;
    let assisted = false;
    let coordinated = false;
    let omittedBytes = false;
    const lostAssets = new Set();
    const messages = [];
    const authors = new Set();
    let assetBytes = 0;
    let lfsBytes = 0;
    let boundaries = 0;
    let tipFiles = null;
    let tipObjects = 0;
    let laterAssets = [];

    // Delay writing until the representation is known. A replayed commit
    // must not leave reconstructed files dangling in the pack.
    const addFile = (bytes) => ({ bytes });
    const constants = {
        'grid.json': prettyJson({ format: 'grid-history', kind, version: GIT_LAYOUT_VERSION })
    };
    for (const [path, text] of Object.entries(CONSTANT_FILES)) constants[path] = textBytes(text);
    if (lfs) constants['.gitattributes'] = textBytes(CONSTANT_FILES['.gitattributes']
        + 'assets/** filter=lfs diff=lfs merge=lfs -text\n');
    const constantFiles = [];
    for (const [path, bytes] of Object.entries(constants)) {
        constantFiles.push([path, addFile(bytes)]);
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
    const addAsset = async (hash, version, commit, ending, tracked) => {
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
        const note = (size) => {
            if (!assetNotes.has(hash)) {
                const text = textBytes(leftOutNote(hash, size));
                assetNotes.set(hash, { size, entry: [`assets/${hash}`, addFile(text)] });
            }
            return done('noted', assetNotes.get(hash).entry, { size });
        };
        let loaded;
        if (tracked) {
            const bytes = loaded = assetFiles.get(hash)?.file.bytes || lfsObjects.get(hash) || await loadAsset(hash);
            const path = 'assets/' + hash + (ending ?? (bytes ? sniffedEnding(bytes) : ''));
            if (tracked(path)) {
                if (decided?.state === 'missing') return done('missing', null);
                if (!bytes) throw new Error('A Git LFS asset is missing. Restore its contents before creating a new pointer');
                if (!bytes.length) return done('kept', [path, addFile(bytes)]);
                if (!lfsObjects.get(hash)) {
                    lfsBytes += bytes.length;
                    if (lfsBytes > GIT_IMPORT_MAX_BYTES) throw new Error('Git LFS contents exceed the portable backup limit');
                }
                lfsObjects.set(hash, bytes);
                return done('kept', [path, addFile(pointerBytes(hash, bytes.length))]);
            }
            if (bytes && !assetFiles.has(hash) && !assetNotes.has(hash)) assetBlobs.set(hash, true);
        }
        if (decided?.state === 'missing') {
            if (!assetBlobs.has(hash)) await loadAsset(hash);
            if (!assetBlobs.get(hash)) missingAssets.add(hash);
            return done('missing', null);
        }
        if (decided?.state === 'noted') return note(decided.size);
        if (assetFiles.has(hash)) return done('kept', keptFile());
        if (!decided && assetNotes.has(hash)) return note(assetNotes.get(hash).size);

        const bytes = assetBlobs.get(hash) === false ? null : loaded ?? await loadAsset(hash);
        if (!bytes) {
            missingAssets.add(hash);
            if (decided) lostAssets.add(hash);
            return done('missing', null, { lost: !!decided });
        }
        if (!decided && (bytes.length > GIT_ASSET_MAX_BYTES
            || assetBytes + bytes.length > GIT_ASSETS_MAX_BYTES)) {
            return note(bytes.length);
        }
        assetBytes += bytes.length;
        assetFiles.set(hash, { sniffed: sniffedEnding(bytes), file: addFile(bytes) });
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
                file: [await objectPath(object.id), addFile(prettyJson(object))],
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
        svn ||= commit.source?.type === 'svn';
        assisted ||= commit.source?.type === 'agent';
        coordinated ||= !!commit.changeSet;
        const { entities, version, ...info } = tree;
        const files = new Map(constantFiles);
        files.set(infoFile(kind), addFile(prettyJson(info)));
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
        const original = currentOnly ? null : await replay(hash);
        const extras = original ? repositoryFiles(original.files, kind)
            : await inheritGitFiles(commit.parents || [], inherited, source.mergeBase);
        const pointers = new Set();
        if (extras) {
            for (const path of Object.keys(CONSTANT_FILES)) files.delete(path);
            const kept = new Map();
            for (const [path, file] of extras) {
                if (file.lfs && gridPath(path, kind)) {
                    if (!original && !assets.has(file.lfs)) continue;
                    pointers.add(file.lfs);
                }
                kept.set(path, file);
                files.set(path, file);
            }
            inherited.set(hash, kept);
        }
        const tracked = !original && (extras || lfs) ? assetFilter(files) : null;
        if (tracked && [...files.keys()].some(path => gridPath(path, kind) && !path.startsWith('assets/') && tracked(path))) {
            throw new Error('Grid JSON records cannot be Git LFS pointers. Narrow the filter rules to assets');
        }
        const later = [];
        for (const asset of assets) {
            if (pointers.has(asset)) {
                log.add(hash, commit, asset, lfsObjects.get(asset) ? 'kept' : 'missing');
                continue;
            }
            const file = await addAsset(asset, hash, commit, endings.get(asset), tracked);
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
        if (original) {
            commits.set(hash, original.id);
            return { files: original.files, objects: Object.keys(entities).length, later };
        }
        if (!currentOnly && commit.source?.gitCommit && !commit.parents?.some((id) => source.shallow?.has(id))) {
            throw new Error('Missing original Git commit. Import the full repository again');
        }
        for (const file of files.values()) file.id ??= await writer.add('blob', file.bytes);
        const who = `Grid user <${key.slice(0, 16).replace(/[^A-Za-z0-9]/g, '') || 'unknown'}@grid.invalid> `
            + `${Math.max(0, Math.floor((commit.committedAt || 0) / 1000))} +0000`;
        const { hash: ignored, ...stored } = commit;
        commits.set(hash, await writer.add('commit', textBytes(
            `tree ${await writer.addTree(files)}\n`
            + parents.map((id) => `parent ${id}\n`).join('')
            + `author ${who}\ncommitter ${who}\n\n`
            + commitMessage(hash, stored, source.getSignature(hash))
        )));
        return { files, objects: Object.keys(entities).length, later };
    };

    const branches = {};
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
            signal?.throwIfAborted();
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
            if (hash === headTip) {
                tipFiles = converted.files;
                tipObjects = converted.objects;
                laterAssets = converted.later;
            }
            pending.pop();
            if (performance.now() - lastPause > 30) {
                onProgress?.(commits.size);
                await new Promise((resolve) => setTimeout(resolve, 0));
                lastPause = performance.now();
            }
        }
        if (name !== null) branches[name] = commits.get(tip);
    }

    const folder = `${folderName(label)}${currentOnly ? '-current' : ''}`;
    const missingLfs = [...lfsObjects].filter(([, bytes]) => !bytes).map(([oid]) => oid);
    const bytes = await archiveTask({
        folder, format, objects: writer.objects, shallow: writer.shallow, hasSymlinks: writer.hasSymlinks,
        bundle, base, portable: bundle === 'portable',
        branches, head: source.head, detached: detached && commits.get(headTip),
        files: tipFiles, refs, lfsObjects, maxBytes: GIT_UNPACKED_MAX_BYTES
    }, signal);
    if (bytes.length > GIT_IMPORT_MAX_BYTES) throw new Error('This backup would be too large to reopen');
    return {
        bytes,
        filename: folder + (bundle === 'raw' ? '.bundle' : bundle ? '-bundle.zip' : '-git' + GIT_EXPORT_EXTENSION),
        summary: {
            objectFormat: format,
            bundle, incremental: !!base,
            versions: commits.size,
            detached,
            lfsPointers: lfsObjects.size,
            missingLfs,
            lfsBytes: bundle === 'raw' ? 0 : [...lfsObjects.values()].reduce((sum, bytes) => sum + (bytes?.length || 0), 0),
            ...refSummary(refs.keys()),
            preservesGit: inherited.size > 0,
            shallowGit: writer.shallow.size > 0,
            ...linkSummary(tipFiles),
            externalDependencies: external.size,
            svn,
            assisted,
            coordinated,
            allAssetBytesIncluded: !omittedBytes && !missingLfs.length && !(bundle === 'raw' && lfsObjects.size),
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
            incomplete: boundaries > 0 || writer.shallow.size > 0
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
export async function importHistoryFromGit(zipBytes, { kind: expectedKind, verifySignature, validateSnapshot, base, signal, onProgress }) {
    if (zipBytes.length > GIT_IMPORT_MAX_BYTES) throw new Error('This backup is too large to read');
    const { archive, objects: unpacked, bundle } = await archiveTask({ bytes: zipBytes, base }, signal);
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
    const inspectedAssets = new Map();
    const changedAssets = new Set();
    const lfsPointers = new Set();
    let tracksLfs = false;
    let kind = null;
    let newer = false;
    let shallowGit = false;
    let links = {};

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
            } catch (error) {
                if (!(error instanceof SyntaxError)) throw error;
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
        const replacements = new Map();
        for (const [path, key] of files) {
            if (path.startsWith('assets/')) {
                const hash = path.match(/^assets\/([0-9a-f]{64})(?:\.[a-z0-9]+)?$/)?.[1];
                if (!hash) continue;
                if (assets.has(hash)) throw new Error('Multiple files claim the same Grid asset');
                assets.set(hash, key);
                if (!inspectedAssets.has(key)) {
                    const bytes = await read(key);
                    const pointer = lfsPointer(bytes);
                    if (pointer?.extended) throw new Error('Grid cannot decode Git LFS extensions on assets');
                    const lfs = pointer?.oid;
                    const text = bytes.length < 1000 ? bytesText(bytes) : '';
                    const size = Number(text.match(/\nsize (\d+)\n$/)?.[1]);
                    const actual = lfs || await assetHash(bytes);
                    inspectedAssets.set(key, { actual, lfs, text, size });
                }
                const { actual, lfs, text, size } = inspectedAssets.get(key);
                if (lfs) lfsPointers.add(lfs);
                if (actual !== hash && text !== leftOutNote(hash, size)) {
                    changedAssets.add(key);
                    if (gitFolder) {
                        replacements.set(hash, actual);
                        if (!lfs) {
                            if (!assetBlobs.has(actual)) assetBlobs.set(actual, new Map());
                            assetBlobs.get(actual).set(key, () => read(key));
                        }
                    }
                }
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
        if (replacements.size) {
            // Only the unsigned Grid projection changes. Never patch a cached
            // entity, an earlier version, or the original Git object.
            const remap = (value) => JSON.parse(JSON.stringify(value, (key, child) =>
                key === 'hash' && typeof child === 'string' ? replacements.get(child.toLowerCase()) || child : child));
            if (info.components) info.components = remap(info.components);
            for (const [i, parsed] of values.entries()) {
                const value = remap(parsed.value);
                values[i] = { id: parsed.id, value, ...(await encodeHistoryObject(value)) };
                entities[parsed.id] = values[i].hash;
            }
        }
        validateSnapshot?.({ entities: values.map(({ value }) => value), components: info.components });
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
            source: {
                type: 'git', author: String(details.authorName || '').slice(0, 80),
                ...(details.gitCommit ? { gitCommit: details.gitCommit, gitParents: details.gitParents } : {})
            }
        });
        commits.set(hash, { original: false, signed: false });
        return hash;
    };

    const heads = [];
    const gitRoots = new Map();
    const gitRefs = [];
    let refCounts = {};
    let detached = false;
    let partial = false;
    let objectFormat = null;
    const archiveGit = captureGitOrigins({
        keep, hashBytes: assetHash, readLfs: oid => archive.get(gitFolder + lfsPath(oid)), maxBytes: GIT_ASSETS_MAX_BYTES, maxFileBytes: GIT_ASSET_MAX_BYTES
    });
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
        git.unpacked = unpacked;
        await git.verifyPacks();
        objectFormat = git.format;
        const { head, branch: currentBranch, branches, other, shallow } = git.refs();
        detached = currentBranch === null;
        partial = git.partial;
        refCounts = refSummary(other.keys());
        checkBranchCount(Object.keys(branches).length);
        if (other.size > MAX_GIT_REFS) throw new Error('Too many Git refs to preserve');
        shallowGit = shallow.size > 0;
        const tips = Object.entries(branches)
            .sort(([a, idA], [b, idB]) => (idB === head) - (idA === head)
                || (b === currentBranch) - (a === currentBranch) || (a < b ? -1 : 1));
        if (detached) tips.unshift([null, head]);

        // Git commit → its Grid version, if readable.
        const mapped = new Map();
        const readBlob = async (id) => {
            const blob = await git.read(id);
            if (blob?.type !== 'blob') throw new Error('a file is missing');
            return blob.body;
        };
        let name = '';
        const convert = async (id, commit, files) => {
            const { message, meta, version: named, signature } = parseMessage(commit.message);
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
                    return named;
                }
            }
            if (version.newerLayout || version.newer
                || (meta && missingHistoryFeatures(meta).length)) {
                throw new Error('it was made by a newer version of Grid');
            }
            return adopt(version, {
                history: meta?.history || null,
                // The same native commit must map to the same unsigned Grid
                // version at every clone depth. Resolve the timeline from its
                // Git parents at read time (see GitOrigins.gitAncestry).
                gitCommit: id,
                gitParents: commit.parents,
                committedAt: commit.authoredAt,
                authorName: commit.authorName,
                message: message.slice(0, 500)
            });
        };

        const walk = async (tip, auxiliary = false) => {
            const pending = [tip];
            while (pending.length) {
                const id = pending.at(-1);
                if (archiveGit.origins.has(id)) {
                    pending.pop();
                    continue;
                }
                if (archiveGit.origins.size >= GIT_IMPORT_MAX_VERSIONS) {
                    throw new Error('This repository has too many versions to import');
                }
                signal?.throwIfAborted();
                const commit = await git.readCommit(id);
                if (!commit) throw new Error(`Git commit ${id.slice(0, 8)} is missing or damaged`);
                const waiting = shallow.has(id) ? [] : commit.parents.filter((parent) => !archiveGit.origins.has(parent));
                if (waiting.length) {
                    pending.push(...waiting);
                    continue;
                }
                const modes = new Map();
                const files = await git.listFiles(commit.tree, modes);
                if (auxiliary) {
                    await archiveGit.capture(id, commit, null, files, modes, readBlob, shallow.has(id));
                    pending.pop();
                    continue;
                }
                for (const [path, mode] of modes) {
                    if ((mode === GITLINK || mode === SYMLINK)
                        && (gridPath(path, expectedKind) || path === 'assets' || path === 'objects')) {
                        throw new Error('Grid records and assets must be regular files');
                    }
                }
                if (id === tips[0][1]) {
                    for (const path of ['.gitattributes', 'assets/.gitattributes']) {
                        if (files.has(path) && /filter=lfs/.test(bytesText(await readBlob(files.get(path))))) tracksLfs = true;
                    }
                    links = linkSummary([...modes].map(([path, mode]) => [path, { mode, id: files.get(path) }]), git);
                }
                let version = null;
                try {
                    version = await convert(id, commit, files);
                    mapped.set(id, version);
                } catch (error) {
                    if (tips.some(([, tipId]) => tipId === id)) {
                        throw new Error(`The latest version cannot be read: ${error.message}`);
                    }
                    // A broken step in between (a half-resolved merge, a first
                    // commit without Grid files) is left out, and what follows
                    // it continues from what came before.
                    skipped.push({ id, reason: error.message });
                }
                await archiveGit.capture(id, commit, version, files, modes, readBlob, shallow.has(id));
                if (archiveGit.origins.size % 100 === 0) onProgress?.(archiveGit.origins.size);
                pending.pop();
            }
        };
        for (const [branch, tip] of tips) {
            await walk(tip);
            // The name the layer has now, not the one it started with.
            label ||= name;
            const hash = mapped.get(tip);
            const same = heads.find((entry) => entry.hash === hash);
            if (same && gitRoots.get(same.branch) !== archiveGit.origins.get(tip)) {
                throw new Error('Two Git tips represent the same Grid version with different commits. Import each branch separately');
            }
            heads.push({ hash, branch });
            gitRoots.set(branch, archiveGit.origins.get(tip));
        }
        for (const [ref, target] of other) {
            gitRefs.push(await archiveGit.captureRef(ref, target, git, (id) => walk(id, true)));
        }
    }

    const assets = new Map();
    for (const [oid, { available }] of archiveGit.lfs) {
        lfsPointers.add(oid);
        if (available) assets.set(oid, archiveGit.data.get(oid));
    }
    const missingLfs = [...lfsPointers].filter(oid => !assets.has(oid));
    const missingAssets = [];
    const notes = new Map();
    for (const hash of neededAssets) {
        for (const [key, read] of assetBlobs.get(hash) || []) {
            const bytes = await read();
            if (inspectedAssets.get(key)?.lfs) continue;
            const actual = inspectedAssets.get(key)?.actual;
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
            if (key === undefined || (inspectedAssets.get(key)?.lfs && !assets.has(hash))) log.add(version, commit, hash, 'missing');
            else if (notes.has(key)) log.add(version, commit, hash, 'noted', { size: notes.get(key) });
            else log.add(version, commit, hash, 'kept');
        }
    }
    const absentParents = [...boundaries].filter((hash) => !commits.has(hash));
    // Current-only copies are intentionally separate roots, even if they
    // identify a Grid version whose complete ancestry is already here.
    if (!bundle && objectFormat === 'sha1' && !gitRefs.length && !tracksLfs && !lfsPointers.size && !detached && !shallowGit && absentParents.length && commits.size === 1 && !skipped.length) gitRoots.clear();
    return {
        kind,
        label,
        heads,
        gitRoots,
        gitRefs,
        detached,
        partial,
        objectFormat,
        bundle,
        ...refCounts,
        lfsPointers: lfsPointers.size,
        missingLfs,
        changedAssets: changedAssets.size,
        gitData: gitRoots.size ? archiveGit.data : new Map(),
        commits,
        objects,
        signatures,
        assets,
        missingAssets,
        skipped,
        historyIncluded: !!gitFolder,
        shallowGit,
        ...links,
        newer,
        log,
        boundaries: absentParents
    };
}
