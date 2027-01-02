import { lfsPath } from '../../../../shared/git-lfs.js';
import { unzipSync, zipSync, zlibSync } from 'three/examples/jsm/libs/fflate.module.js';

/**
 * Just enough of Git's file formats to write a repository Git accepts, and to
 * read one Git wrote. No Grid knowledge lives here; see HistoryGit.js.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const OBJECT_TYPES = { commit: 1, tree: 2, blob: 3, tag: 4 };
const TYPE_NAMES = ['', 'commit', 'tree', 'blob', 'tag'];
const DELTA_BY_OFFSET = 6;
const DELTA_BY_ID = 7;
const GIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export function hashWidth(format) {
    if (format === 'sha1') return 20;
    if (format === 'sha256') return 32;
    throw new Error('Unsupported Git object format');
}
const MAX_DELTA_DEPTH = 200;

export const SYMLINK = '120000';
export const GITLINK = '160000';
export const isGitId = (value, format) => typeof value === 'string' && GIT_ID.test(value)
    && (!format || value.length === hashWidth(format) * 2);
export const textBytes = (text) => encoder.encode(text);
export const bytesText = (bytes) => decoder.decode(bytes);

export function concat(parts) {
    const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

const toHex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

function fromHex(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let index = 0; index < out.length; index++) {
        out[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    }
    return out;
}

function uint32(...values) {
    const out = new Uint8Array(values.length * 4);
    const view = new DataView(out.buffer);
    values.forEach((value, index) => view.setUint32(index * 4, value >>> 0));
    return out;
}

export async function gitDigest(bytes, format) {
    return new Uint8Array(await globalThis.crypto.subtle.digest(hashWidth(format) === 20 ? 'SHA-1' : 'SHA-256', bytes));
}

function compareBytes(a, b) {
    const length = Math.min(a.length, b.length);
    for (let index = 0; index < length; index++) {
        if (a[index] !== b[index]) return a[index] - b[index];
    }
    return a.length - b.length;
}

export async function gitObjectId(type, body, format = 'sha1') {
    return toHex(await gitDigest(concat([textBytes(`${type} ${body.length}\0`), body]), format));
}

// Windows recognizes devices even with an extension, including superscript
// port numbers. Never rename a tracked path or ref to work around this.
export function isDeviceName(part) {
    return /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part);
}

// A Git tree is untrusted. Never let a tracked path become repository
// configuration, a hook, or a path outside the checkout on extraction.
export function checkGitPath(path) {
    if (path.length > 4096 || path.split('/').some((part) => (
        !part || /[\\:<>"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part)
        || isDeviceName(part) || textBytes(part).length > 255
        || /^(?:\.git|git~\d+)$/i.test(part.normalize('NFKC').replace(/\p{Cf}/gu, ''))
    ))) throw new Error('Unsafe path in Git tree');
}

// A ZIP must unpack on case-insensitive filesystems as well as on Linux.
// Never "fix" a ref name: a renamed branch can change the next push.
export function validGitBranch(name) {
    return typeof name === 'string' && !Object.hasOwn(Object.prototype, name)
        && name !== 'HEAD' && !name.startsWith('-') && validRefPath(name);
}

function validRefPath(name) {
    if (!name || name.includes('..') || name.includes('@{') || /[~^?*\[\x7f]/.test(name)
        || /[\s<>"|\uFFFD]/u.test(name) || textBytes(name).length > 1000) return false;
    try { checkGitPath(name); } catch { return false; }
    return name.split('/').every((part) => !part.startsWith('.') && !/\.lock$/i.test(part));
}

// The same collision rules apply to ref files, merged checkouts and
// authored relative file paths, regardless of the host's filesystem.
export function checkPortablePaths(names, message) {
    const used = new Set();
    const folders = new Map();
    for (const name of names) {
        const key = name.normalize('NFC').toLowerCase();
        if (used.has(key) || folders.has(key)) throw new Error(message);
        used.add(key);
        for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
            const folder = name.slice(0, i);
            const prefix = folder.normalize('NFC').toLowerCase();
            // Distinct folders such as Art/a and art/b would collapse into
            // one directory on extraction, even though the leaves differ.
            if (used.has(prefix) || (folders.has(prefix) && folders.get(prefix) !== folder)) throw new Error(message);
            folders.set(prefix, folder);
        }
    }
}

export function checkGitRefs(names) {
    const refs = [...names];
    for (const name of refs) {
        if (!/^refs\/(heads|tags|notes|remotes)\//.test(name) || !validRefPath(name)
            || (name.startsWith('refs/heads/') && !validGitBranch(name.slice(11)))) {
            throw new Error('Unsupported or unsafe Git ref name. Rename it in Git before importing or backing up');
        }
    }
    checkPortablePaths(refs, 'Conflicting Git refs. Rename case or file/folder collisions before backing up');
}

// --- writing ---------------------------------------------------------------

/** Collects Git objects, each once, and turns them into a packfile. */
export class GitWriter {
    constructor(checkSize, format = 'sha1') {
        this.format = format;
        this.width = hashWidth(format);
        this.checkSize = checkSize;
        this.objects = new Map();
        this.shallow = new Set();
        this.hasSymlinks = false;
    }

    async add(type, body) {
        const id = await gitObjectId(type, body, this.format);
        if (!this.objects.has(id)) {
            this.checkSize?.(type, body.length);
            this.objects.set(id, { type, size: body.length, body });
        }
        return id;
    }

    // `files` maps slash-separated paths to { id, mode }. Git sorts a folder as if
    // its name ended in a slash.
    async addTree(files, depth = 0) {
        if (!depth) checkPortablePaths(files.keys(), 'Conflicting Git paths');
        if (depth > 64 || files.size > 100000) throw new Error('Too many Git files or nested folders');
        const folder = new Map();
        for (const [path, file] of files) {
            const slash = path.indexOf('/');
            if (slash < 0) {
                if (folder.has(path)) throw new Error('Conflicting Git file and folder');
                folder.set(path, file);
                continue;
            }
            const name = path.slice(0, slash);
            if (!folder.has(name)) folder.set(name, new Map());
            if (!(folder.get(name) instanceof Map)) throw new Error('Conflicting Git file and folder');
            folder.get(name).set(path.slice(slash + 1), file);
        }
        const entries = [];
        for (const [name, child] of folder) {
            const isFolder = child instanceof Map;
            if (!isFolder && !isGitId(child.id, this.format)) throw new Error('Mismatched Git tree object format');
            entries.push({
                sort: textBytes(isFolder ? `${name}/` : name),
                bytes: concat([
                    textBytes(`${isFolder ? '40000' : child.mode || '100644'} ${name}\0`),
                    fromHex(isFolder ? await this.addTree(child, depth + 1) : child.id)
                ])
            });
        }
        entries.sort((a, b) => compareBytes(a.sort, b.sort));
        return await this.add('tree', concat(entries.map(({ bytes }) => bytes)));
    }

    /** `{ name, pack, idx }`: a version 2 pack without deltas, and its index. */
    async pack(exclude = new Set()) {
        const chunks = [concat([textBytes('PACK'), uint32(2, 0)])];
        let offset = chunks[0].length;
        const entries = [];
        for (const [id, { type, size, body }] of this.objects) {
            if (exclude.has(id)) continue;
            const data = zlibSync(body);
            const header = [];
            let rest = Math.floor(size / 16);
            header.push((OBJECT_TYPES[type] << 4) | (size & 15) | (rest ? 128 : 0));
            while (rest) {
                const more = Math.floor(rest / 128);
                header.push((rest & 127) | (more ? 128 : 0));
                rest = more;
            }
            const head = Uint8Array.from(header);
            entries.push({ id, offset, crc: crc32(data, crc32(head)) });
            chunks.push(head, data);
            offset += head.length + data.length;
        }
        chunks[0].set(uint32(entries.length), 8);
        const body = concat(chunks);
        const packSum = await gitDigest(body, this.format);

        entries.sort((a, b) => (a.id < b.id ? -1 : 1));
        const fanout = new Array(256).fill(0);
        for (const { id } of entries) fanout[parseInt(id.slice(0, 2), 16)]++;
        for (let index = 1; index < 256; index++) fanout[index] += fanout[index - 1];
        const idx = concat([
            Uint8Array.of(0xff, 0x74, 0x4f, 0x63), uint32(2), uint32(...fanout),
            ...entries.map(({ id }) => fromHex(id)),
            ...entries.map(({ crc }) => uint32(crc)),
            ...entries.map((entry) => uint32(entry.offset)),
            packSum
        ]);
        return {
            name: `pack-${toHex(packSum)}`,
            pack: concat([body, packSum]),
            idx: concat([idx, await gitDigest(idx, this.format)])
        };
    }
}

let crcTable = null;
function crc32(bytes, previous = 0) {
    crcTable ??= Uint32Array.from({ length: 256 }, (_, index) => {
        let value = index;
        for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        return value;
    });
    let crc = ~previous;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    return ~crc >>> 0;
}

// The staging area for a checkout of `files` ([path, { id, size }]), so a
// freshly unzipped repository reports no changes. Times are zero, which makes
// Git compare content the first time instead of trusting them.
async function stagingArea(files, format) {
    const entries = files
        .map(([path, file]) => ({ name: textBytes(path), ...file }))
        .sort((a, b) => compareBytes(a.name, b.name));
    const body = concat([
        textBytes('DIRC'), uint32(2, entries.length),
        ...entries.flatMap(({ name, id, size, mode }) => [
            uint32(0, 0, 0, 0, 0, 0, parseInt(mode || '100644', 8), 0, 0, size),
            fromHex(id),
            Uint8Array.of((Math.min(name.length, 0xfff) >> 8) & 0xff, Math.min(name.length, 0xfff) & 0xff),
            name,
            new Uint8Array(8 - ((42 + hashWidth(format) + name.length) % 8))
        ])
    ]);
    return concat([body, await gitDigest(body, format)]);
}

/**
 * A zip holding one folder: a working Git repository with `head` checked out.
 *
 * `branches` maps names to commit ids; `files` maps the checked-out paths to
 * `{ id, bytes }`.
 */
export async function zipRepository({ folder, writer, branches, head, detached, files, refs = new Map(), lfsObjects = new Map(), maxBytes = Infinity }) {
    const { name, pack, idx } = await writer.pack();
    const inGit = {
        HEAD: detached ? `${detached}\n` : `ref: refs/heads/${head}\n`,
        config: '[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n',
        [`objects/pack/${name}.pack`]: pack,
        [`objects/pack/${name}.idx`]: idx,
        index: await stagingArea(
            [...files].map(([path, { id, bytes, mode }]) => [path, { id, mode, size: bytes?.length ?? 0 }]), writer.format
        )
    };
    // Keep the tree and index native, while the ZIP extracts only plain
    // files and empty directories. Never install a link or a nested checkout.
    if (writer.hasSymlinks) inGit.config += '\tsymlinks = false\n';
    if (writer.format === 'sha256') {
        inGit.config = inGit.config.replace('repositoryformatversion = 0', 'repositoryformatversion = 1')
            + '[extensions]\n\tobjectformat = sha256\n';
    }
    if (writer.shallow.size) inGit.shallow = [...writer.shallow].sort().join('\n') + '\n';
    for (const [branch, id] of Object.entries(branches)) inGit[`refs/heads/${branch}`] = `${id}\n`;

    checkGitRefs([...Object.keys(branches).map((name) => 'refs/heads/' + name), ...refs.keys()]);
    for (const [name, target] of refs) inGit[name] = target + '\n';
    for (const [oid, bytes] of lfsObjects) if (bytes) inGit[lfsPath(oid)] = bytes;
    const entries = {};
    // Git requires a refs directory even when HEAD is the only root.
    if (!Object.keys(branches).length && !refs.size) {
        entries[`${folder}/.git/refs/`] = [new Uint8Array(), { attrs: 16 }];
    }
    for (const [path, content] of Object.entries(inGit)) {
        entries[`${folder}/.git/${path}`] = [
            typeof content === 'string' ? textBytes(content) : content,
            { level: path.endsWith('.pack') || path.startsWith('lfs/') ? 0 : 6 }
        ];
    }
    for (const [path, { bytes, mode }] of files) {
        checkGitPath(path);
        if (mode === GITLINK) {
            entries[`${folder}/${path}/`] = [new Uint8Array(), { attrs: 16 }];
            continue;
        }
        entries[`${folder}/${path}`] = [bytes, {
            level: 6, ...(mode === '100755' ? { os: 3, attrs: 0o100755 << 16 } : {})
        }];
    }
    const contents = Object.values(entries);
    if (contents.length > 200000 || contents.reduce((n, [bytes]) => n + bytes.length, 0) > maxBytes) {
        throw new Error('This backup would be too large to reopen');
    }
    return zipSync(entries, { mtime: new Date(1980, 0, 1, 12) });
}

// --- reading ---------------------------------------------------------------

/** Files of a zip by path. Refuses one that would unpack past `maxBytes`. */
export function readZip(bytes, { maxBytes, maxFiles = 200000 }) {
    let total = 0;
    let count = 0;
    let files;
    try {
        files = unzipSync(bytes, {
            filter: (file) => {
                if (file.name.endsWith('/')) return false;
                total += file.originalSize;
                count++;
                if (total > maxBytes || count > maxFiles) throw new Error('TOO_LARGE');
                return true;
            }
        });
    } catch (error) {
        throw new Error(error?.message === 'TOO_LARGE'
            ? 'This backup is too large to read'
            : 'This file is not a zip that Grid can read');
    }
    return new Map(Object.entries(files));
}

// Streamed so a small file cannot expand without limit.
async function inflate(bytes, expected) {
    const reader = new Blob([bytes]).stream()
        .pipeThrough(new DecompressionStream('deflate')).getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > expected) {
            await reader.cancel().catch(() => {});
            throw new Error('A Git object is larger than it says');
        }
        chunks.push(value);
    }
    return concat(chunks);
}

export function applyDelta(base, delta, maxBytes) {
    let at = 0;
    const size = () => {
        let value = 0;
        let factor = 1;
        for (;;) {
            const byte = delta[at++];
            if (byte === undefined) throw new Error('A Git object is damaged');
            value += (byte & 127) * factor;
            if (!(byte & 128)) return value;
            factor *= 128;
        }
    };
    if (size() !== base.length) throw new Error('A Git object is damaged');
    const parts = [];
    const expected = size();
    if (expected > maxBytes) throw new Error('A Git object is too large to read');
    let total = 0;
    while (at < delta.length) {
        const op = delta[at++];
        let part;
        if (op & 128) {
            let offset = 0;
            let length = 0;
            for (let bit = 0; bit < 4; bit++) if (op & (1 << bit)) offset += delta[at++] * 256 ** bit;
            for (let bit = 0; bit < 3; bit++) if (op & (16 << bit)) length += delta[at++] * 256 ** bit;
            part = base.subarray(offset, offset + (length || 0x10000));
        } else {
            part = delta.subarray(at, at + op);
            at += op;
        }
        total += part.length;
        if (!part.length || total > expected) throw new Error('A Git object is damaged');
        parts.push(part);
    }
    if (total !== expected) throw new Error('A Git object is damaged');
    return concat(parts);
}

/** Reads the repository found in a zip: loose objects, packs, and branches. */
export class GitReader {
    constructor(files, prefix, { maxObjectBytes }) {
        this.files = files;
        this.prefix = prefix;
        this.maxObjectBytes = maxObjectBytes;
        this.located = new Map();
        const config = this._text('config');
        if (/^\s*refstorage\s*=\s*"?reftable/im.test(config)) {
            throw new Error('Open a reftable checkout with the desktop Git picker');
        }
        this.format = config.match(/^\s*objectformat\s*=\s*"?([\w-]+)/im)?.[1].toLowerCase() || 'sha1';
        this.width = hashWidth(this.format);
        this.indexes = [];
        this.partial = /^\s*(?:partialclone\s*=|promisor\s*=\s*true)/im.test(this._text('config'));
        for (const path of files.keys()) {
            if (path.startsWith(`${prefix}objects/pack/`) && path.endsWith('.promisor')) this.partial = true;
            if (path.startsWith(`${prefix}objects/pack/`) && path.endsWith('.idx')) this.indexes.push(path);
        }
    }

    // The folder of the outermost `.git`, or null when the zip has none.
    static locate(files) {
        const found = [...files.keys()]
            .filter((path) => path === '.git/HEAD' || path.endsWith('/.git/HEAD'))
            .sort((a, b) => a.length - b.length)[0];
        const linked = [...files.keys()].find((path) => (path === '.git' || path.endsWith('/.git'))
            && files.has(path.slice(0, -4) + 'grid.json') && (!found || path.length < found.length - 5));
        if (linked) throw new Error('This linked worktree has no Git object directory. Zip a self-contained clone including its .git folder');
        return found ? found.slice(0, -'HEAD'.length) : null;
    }

    _text(path) {
        const bytes = this.files.get(this.prefix + path);
        return bytes ? bytesText(bytes) : '';
    }

    // A checkout in the ZIP is a hint only. Inspect the standard layouts,
    // never follow a gitdir pointer or load a nested repository's config.
    submoduleCheckout(path, pin) {
        const base = this.prefix.slice(0, -'.git/'.length) + path + '/.git';
        const directory = this.files.has(base + '/HEAD') ? base + '/'
            : this.files.has(base) ? this.prefix + 'modules/' + path + '/' : null;
        if (!directory) return 'missing';
        const text = (name) => bytesText(this.files.get(directory + name) || new Uint8Array()).trim();
        let id = text('HEAD');
        const branch = id.match(/^ref: (refs\/heads\/[\w./-]+)$/)?.[1];
        if (branch && !branch.includes('..')) {
            id = text(branch) || text('packed-refs').split('\n')
                .find((line) => line.endsWith(' ' + branch))?.split(' ')[0];
        }
        return !isGitId(id) ? 'unknown' : id === pin ? 'matched' : 'different';
    }

    refs() {
        const refs = new Map();
        const add = (name, value) => {
            if (!/^refs\/(heads|remotes|tags|notes)\//.test(name)) return;
            if (!isGitId(value, this.format) && !(name.startsWith('refs/remotes/') && value.startsWith('ref: refs/remotes/'))) {
                throw new Error('Unsupported Git reference');
            }
            refs.set(name, value);
        };
        for (const line of this._text('packed-refs').split('\n')) {
            const [id, name] = line.trim().split(' ');
            if (name) add(name, id);
        }
        for (const path of this.files.keys()) {
            if (!path.startsWith(this.prefix + 'refs/')) continue;
            const name = path.slice(this.prefix.length);
            add(name, this._text(name).trim());
        }
        checkGitRefs(refs.keys());
        const branches = Object.create(null);
        const other = new Map();
        for (const [name, id] of refs) {
            if (name.startsWith('refs/heads/')) branches[name.slice(11)] = id;
            else {
                if (!isGitId(id) && !isGitId(refs.get(id.slice(5)))) throw new Error('Dangling Git symbolic ref');
                other.set(name, id);
            }
        }
        const text = this._text('HEAD').trim();
        const branch = text.match(/^ref: refs\/heads\/(.+)$/)?.[1] ?? null;
        const head = branch ? branches[branch] : text;
        if (!isGitId(head, this.format)) throw new Error('This Git repository has no commits or an invalid HEAD');
        const shallow = new Set(this._text('shallow').split('\n').map((id) => id.trim()).filter(Boolean));
        for (const id of shallow) if (!isGitId(id, this.format)) throw new Error('Invalid Git shallow boundary');
        return { branch, head, branches, other, shallow };
    }

    async verifyPacks() {
        for (const path of this.indexes) await this._readIdx(path);
    }

    async _readIdx(path) {
        const pack = this.files.get(path.replace(/\.idx$/, '.pack'));
        const idx = this.files.get(path);
        const n = this.width;
        if (!pack || pack.length < 12 + n || idx.length < 1032 + n * 2) throw new Error('Incomplete Git pack');
        const header = new DataView(pack.buffer, pack.byteOffset, 12);
        if (header.getUint32(0) !== 0x5041434b || ![2, 3].includes(header.getUint32(4))
            || compareBytes(await gitDigest(pack.subarray(0, -n), this.format), pack.subarray(-n))
            || compareBytes(pack.subarray(-n), idx.subarray(-2 * n, -n))
            || compareBytes(await gitDigest(idx.subarray(0, -n), this.format), idx.subarray(-n))) {
            throw new Error('Git pack or index checksum mismatch');
        }
        const view = new DataView(idx.buffer, idx.byteOffset, idx.byteLength);
        if (view.getUint32(0) !== 0xff744f63 || view.getUint32(4) !== 2) {
            throw new Error('This Git repository uses a pack format Grid cannot read');
        }
        const count = view.getUint32(8 + 255 * 4);
        const ids = 8 + 256 * 4;
        const offsets = ids + count * (n + 4);
        const large = offsets + count * 4;
        if (count > 200000 || count !== header.getUint32(8) || large + 2 * n > idx.length) throw new Error('A Git pack index is damaged');
        const entries = [];
        let high = 0;
        let first = 0;
        for (let index = 0; index < count; index++) {
            const name = idx.subarray(ids + index * n, ids + (index + 1) * n);
            while (first < name[0]) {
                if (view.getUint32(8 + first++ * 4) !== index) throw new Error('Invalid Git pack fanout');
            }
            if (index && compareBytes(idx.subarray(ids + (index - 1) * n, ids + index * n), name) >= 0) {
                throw new Error('Unsorted Git pack index');
            }
            let offset = view.getUint32(offsets + index * 4);
            if (offset & 0x80000000) {
                high++;
                offset = Number(view.getBigUint64(large + (offset & 0x7fffffff) * 8));
            }
            entries.push({ id: toHex(name), offset, crc: view.getUint32(ids + count * n + index * 4) });
        }
        while (first < 256) {
            if (view.getUint32(8 + first++ * 4) !== count) throw new Error('Invalid Git pack fanout');
        }
        if (large + high * 8 + 2 * n !== idx.length) throw new Error('Invalid Git pack index length');
        entries.sort((a, b) => a.offset - b.offset);
        const ends = new Map();
        entries.forEach((entry, index) => {
            const end = entries[index + 1]?.offset ?? pack.length - n;
            if (entry.offset < 12 || entry.offset >= end) throw new Error('Invalid Git pack offset');
            if ((!index && entry.offset !== 12) || crc32(pack.subarray(entry.offset, end)) !== entry.crc) {
                throw new Error('Git pack entry checksum mismatch');
            }
            ends.set(entry.offset, end);
            this.located.set(entry.id, { pack, offset: entry.offset, ends });
        });
    }

    /** `{ type, body }`, or null when the repository does not have it. */
    async read(id, depth = 0) {
        if (!isGitId(id, this.format)) throw new Error('Mismatched Git object format');
        if (this.unpacked?.has(id)) return this.unpacked.get(id);
        const located = this.located.get(id);
        if (located) return await this._readPacked(located, located.offset, depth);
        const loose = this.files.get(`${this.prefix}objects/${id.slice(0, 2)}/${id.slice(2)}`);
        if (!loose && this.partial) throw new Error('This partial clone is missing Git objects. Fetch the full history and file contents in Git before importing');
        if (!loose) return null;
        const raw = await inflate(loose, this.maxObjectBytes + 64);
        const end = raw.indexOf(0);
        const [type, size] = bytesText(raw.subarray(0, end)).split(' ');
        const body = raw.subarray(end + 1);
        if (!OBJECT_TYPES[type] || Number(size) !== body.length) throw new Error('A Git object is damaged');
        return { type, body };
    }

    async _readPacked({ pack, ends }, offset, depth) {
        if (depth > MAX_DELTA_DEPTH || !ends.has(offset)) throw new Error('A Git object is damaged');
        let at = offset;
        let byte = pack[at++];
        const kind = (byte >> 4) & 7;
        let size = byte & 15;
        let factor = 16;
        while (byte & 128) {
            byte = pack[at++];
            size += (byte & 127) * factor;
            factor *= 128;
        }
        if (size > this.maxObjectBytes) throw new Error('A Git object is too large to read');
        let base = null;
        if (kind === DELTA_BY_OFFSET) {
            byte = pack[at++];
            let back = byte & 127;
            while (byte & 128) {
                byte = pack[at++];
                back = (back + 1) * 128 + (byte & 127);
            }
            base = await this._readPacked({ pack, ends }, offset - back, depth + 1);
        } else if (kind === DELTA_BY_ID) {
            base = await this.read(toHex(pack.subarray(at, at + this.width)), depth + 1);
            at += this.width;
            if (!base) throw new Error('A Git object is missing');
        }
        const body = await inflate(pack.subarray(at, ends.get(offset)), size);
        if (body.length !== size) throw new Error('A Git object is damaged');
        if (base) return { type: base.type, body: applyDelta(base.body, body, this.maxObjectBytes) };
        if (!TYPE_NAMES[kind]) throw new Error('A Git object is damaged');
        return { type: TYPE_NAMES[kind], body };
    }

    async readCommit(id) {
        const object = await this.read(id);
        if (object?.type !== 'commit') return null;
        if (await gitObjectId('commit', object.body, this.format) !== id) throw new Error('A Git commit is damaged');
        const text = bytesText(object.body);
        const split = text.indexOf('\n\n');
        const headers = text.slice(0, split < 0 ? undefined : split).split('\n');
        const value = (name) => headers.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
        const parents = headers.filter((line) => line.startsWith('parent ')).map((line) => line.slice(7));
        if (!isGitId(value('tree'), this.format) || !parents.every(id => isGitId(id, this.format))) throw new Error('Invalid Git commit references');
        const author = (value('author') || '').match(/^(.*) <[^>]*> (-?\d+) /);
        return {
            body: object.body,
            tree: value('tree'),
            parents,
            authorName: author?.[1] || '',
            authoredAt: Number(author?.[2] || 0) * 1000,
            message: split < 0 ? '' : text.slice(split + 2)
        };
    }

    /** A gitlink names a commit in another repository, never a local blob. */
    async listFiles(treeId, modes = new Map(), prefix = '', into = new Map(), depth = 0) {
        const object = await this.read(treeId);
        if (object?.type !== 'tree') throw new Error('A Git folder is missing or damaged');
        const { body } = object;
        if (await gitObjectId('tree', body, this.format) !== treeId) throw new Error('A Git tree is damaged');
        if (depth > 64 || (depth && !body.length)) throw new Error('Unsupported Git folder');
        const names = new Set();
        for (let at = 0; at < body.length;) {
            const space = body.indexOf(32, at);
            const end = body.indexOf(0, space);
            if (space < 0 || end < 0 || end + 1 + this.width > body.length) throw new Error('A Git folder is damaged');
            const mode = bytesText(body.subarray(at, space));
            const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body.subarray(space + 1, end));
            checkGitPath(prefix + name);
            const portable = name.normalize('NFC').toLowerCase();
            if (name.includes('/') || names.has(portable)) throw new Error('Conflicting Git paths');
            names.add(portable);
            const id = toHex(body.subarray(end + 1, end + 1 + this.width));
            at = end + 1 + this.width;
            if (mode === '40000') {
                await this.listFiles(id, modes, `${prefix}${name}/`, into, depth + 1);
            } else if (['100644', '100755', SYMLINK, GITLINK].includes(mode)) {
                if ((mode === SYMLINK || mode === GITLINK)
                    && /^(?:\.gitmodules|\.gitattributes|\.gitignore)$/i.test(name)) {
                    throw new Error('Git control files must be regular files');
                }
                if (into.size >= 100000) throw new Error('Too many Git files');
                into.set(prefix + name, id);
                modes.set(prefix + name, mode);
            } else {
                throw new Error('Unsupported Git file mode');
            }
        }
        return into;
    }
}
