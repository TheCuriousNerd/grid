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
const GIT_ID = /^[0-9a-f]{40}$/;
const MAX_DELTA_DEPTH = 200;

export const isGitId = (value) => GIT_ID.test(value);
export const textBytes = (text) => encoder.encode(text);
export const bytesText = (bytes) => decoder.decode(bytes);

function concat(parts) {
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

async function sha1(bytes) {
    return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-1', bytes));
}

function compareBytes(a, b) {
    const length = Math.min(a.length, b.length);
    for (let index = 0; index < length; index++) {
        if (a[index] !== b[index]) return a[index] - b[index];
    }
    return a.length - b.length;
}

// --- writing ---------------------------------------------------------------

/** Collects Git objects, each once, and turns them into a packfile. */
export class GitWriter {
    constructor() {
        this.objects = new Map();
    }

    async add(type, body) {
        const id = toHex(await sha1(concat([textBytes(`${type} ${body.length}\0`), body])));
        if (!this.objects.has(id)) {
            this.objects.set(id, { type, size: body.length, data: zlibSync(body) });
        }
        return id;
    }

    // `files` maps slash-separated paths to blob ids. Git sorts a folder as if
    // its name ended in a slash.
    async addTree(files) {
        const folder = new Map();
        for (const [path, id] of files) {
            const slash = path.indexOf('/');
            if (slash < 0) {
                folder.set(path, id);
                continue;
            }
            const name = path.slice(0, slash);
            if (!folder.has(name)) folder.set(name, new Map());
            folder.get(name).set(path.slice(slash + 1), id);
        }
        const entries = [];
        for (const [name, child] of folder) {
            const isFolder = child instanceof Map;
            entries.push({
                sort: textBytes(isFolder ? `${name}/` : name),
                bytes: concat([
                    textBytes(`${isFolder ? '40000' : '100644'} ${name}\0`),
                    fromHex(isFolder ? await this.addTree(child) : child)
                ])
            });
        }
        entries.sort((a, b) => compareBytes(a.sort, b.sort));
        return await this.add('tree', concat(entries.map(({ bytes }) => bytes)));
    }

    /** `{ name, pack, idx }`: a version 2 pack without deltas, and its index. */
    async pack() {
        const chunks = [concat([textBytes('PACK'), uint32(2, this.objects.size)])];
        let offset = chunks[0].length;
        const entries = [];
        for (const [id, { type, size, data }] of this.objects) {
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
        const body = concat(chunks);
        const packSum = await sha1(body);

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
            idx: concat([idx, await sha1(idx)])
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
async function stagingArea(files) {
    const entries = files
        .map(([path, file]) => ({ name: textBytes(path), ...file }))
        .sort((a, b) => compareBytes(a.name, b.name));
    const body = concat([
        textBytes('DIRC'), uint32(2, entries.length),
        ...entries.flatMap(({ name, id, size }) => [
            uint32(0, 0, 0, 0, 0, 0, 0o100644, 0, 0, size),
            fromHex(id),
            Uint8Array.of((Math.min(name.length, 0xfff) >> 8) & 0xff, Math.min(name.length, 0xfff) & 0xff),
            name,
            new Uint8Array(8 - ((62 + name.length) % 8))
        ])
    ]);
    return concat([body, await sha1(body)]);
}

/**
 * A zip holding one folder: a working Git repository with `head` checked out.
 *
 * `branches` maps names to commit ids; `files` maps the checked-out paths to
 * `{ id, bytes }`.
 */
export async function zipRepository({ folder, writer, branches, head, files }) {
    const { name, pack, idx } = await writer.pack();
    const inGit = {
        HEAD: `ref: refs/heads/${head}\n`,
        config: '[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n',
        [`objects/pack/${name}.pack`]: pack,
        [`objects/pack/${name}.idx`]: idx,
        index: await stagingArea(
            [...files].map(([path, { id, bytes }]) => [path, { id, size: bytes.length }])
        )
    };
    for (const [branch, id] of Object.entries(branches)) inGit[`refs/heads/${branch}`] = `${id}\n`;

    const entries = {};
    for (const [path, content] of Object.entries(inGit)) {
        entries[`${folder}/.git/${path}`] = [
            typeof content === 'string' ? textBytes(content) : content,
            { level: path.endsWith('.pack') ? 0 : 6 }
        ];
    }
    for (const [path, { bytes }] of files) entries[`${folder}/${path}`] = [bytes, { level: 6 }];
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

function applyDelta(base, delta, maxBytes) {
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
        // Off by default everywhere, but Gitea offers the first when a
        // repository is made. Read as usual, it looks empty or damaged.
        if (/^\s*(objectformat\s*=\s*"?sha256|refstorage\s*=\s*"?reftable)/im.test(this._text('config'))) {
            throw new Error('This Git repository is stored in a way Grid cannot read (SHA-256 or reftable). '
                + 'Download it as a ZIP from the website instead, which has the latest version');
        }
        for (const path of files.keys()) {
            if (path.startsWith(`${prefix}objects/pack/`) && path.endsWith('.idx')) this._readIdx(path);
        }
    }

    // The folder of the outermost `.git`, or null when the zip has none.
    static locate(files) {
        const found = [...files.keys()]
            .filter((path) => path === '.git/HEAD' || path.endsWith('/.git/HEAD'))
            .sort((a, b) => a.length - b.length)[0];
        return found ? found.slice(0, -'HEAD'.length) : null;
    }

    _text(path) {
        const bytes = this.files.get(this.prefix + path);
        return bytes ? bytesText(bytes) : '';
    }

    /** `{ head, branches: { name: id }, shallow: Set }`. Local branches win. */
    refs() {
        const refs = {};
        for (const line of this._text('packed-refs').split('\n')) {
            const [id, name] = line.trim().split(' ');
            if (isGitId(id) && name) refs[name] = id;
        }
        for (const path of this.files.keys()) {
            if (!path.startsWith(`${this.prefix}refs/`)) continue;
            const name = path.slice(this.prefix.length);
            const id = this._text(name).trim();
            if (isGitId(id)) refs[name] = id;
        }
        const branches = {};
        for (const [name, id] of Object.entries(refs)) {
            const remote = name.match(/^refs\/remotes\/[^/]+\/(.+)$/)?.[1];
            if (remote && remote !== 'HEAD') branches[remote] = id;
        }
        for (const [name, id] of Object.entries(refs)) {
            const local = name.match(/^refs\/heads\/(.+)$/)?.[1];
            if (local) branches[local] = id;
        }
        const head = this._text('HEAD').trim();
        return {
            branch: head.match(/^ref: refs\/heads\/(.+)$/)?.[1] ?? null,
            head: isGitId(head) ? head : refs[head.replace(/^ref: /, '')] || null,
            branches,
            shallow: new Set(this._text('shallow').split('\n').map((id) => id.trim()).filter(isGitId))
        };
    }

    _readIdx(path) {
        const pack = this.files.get(path.replace(/\.idx$/, '.pack'));
        const idx = this.files.get(path);
        if (!pack) return;
        const view = new DataView(idx.buffer, idx.byteOffset, idx.byteLength);
        if (view.getUint32(0) !== 0xff744f63 || view.getUint32(4) !== 2) {
            throw new Error('This Git repository uses a pack format Grid cannot read');
        }
        const count = view.getUint32(8 + 255 * 4);
        const ids = 8 + 256 * 4;
        const offsets = ids + count * 24;
        const large = offsets + count * 4;
        if (large + 40 > idx.length) throw new Error('A Git pack index is damaged');
        const entries = [];
        for (let index = 0; index < count; index++) {
            let offset = view.getUint32(offsets + index * 4);
            if (offset & 0x80000000) {
                offset = Number(view.getBigUint64(large + (offset & 0x7fffffff) * 8));
            }
            entries.push({ id: toHex(idx.subarray(ids + index * 20, ids + index * 20 + 20)), offset });
        }
        entries.sort((a, b) => a.offset - b.offset);
        const ends = new Map();
        entries.forEach((entry, index) => {
            const end = entries[index + 1]?.offset ?? pack.length - 20;
            ends.set(entry.offset, end);
            this.located.set(entry.id, { pack, offset: entry.offset, ends });
        });
    }

    /** `{ type, body }`, or null when the repository does not have it. */
    async read(id, depth = 0) {
        const located = this.located.get(id);
        if (located) return await this._readPacked(located, located.offset, depth);
        const loose = this.files.get(`${this.prefix}objects/${id.slice(0, 2)}/${id.slice(2)}`);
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
            base = await this.read(toHex(pack.subarray(at, at + 20)), depth + 1);
            at += 20;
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
        const text = bytesText(object.body);
        const split = text.indexOf('\n\n');
        const headers = text.slice(0, split < 0 ? undefined : split).split('\n');
        const value = (name) => headers.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
        const author = (value('author') || '').match(/^(.*) <[^>]*> (-?\d+) /);
        return {
            tree: value('tree'),
            parents: headers.filter((line) => line.startsWith('parent ')).map((line) => line.slice(7)),
            authorName: author?.[1] || '',
            authoredAt: Number(author?.[2] || 0) * 1000,
            message: split < 0 ? '' : text.slice(split + 2)
        };
    }

    /** Every file below a tree as path → blob id. Links and submodules are skipped. */
    async listFiles(treeId, prefix = '', into = new Map(), depth = 0) {
        const object = await this.read(treeId);
        if (object?.type !== 'tree') throw new Error('A Git folder is missing or damaged');
        const { body } = object;
        for (let at = 0; at < body.length;) {
            const space = body.indexOf(32, at);
            const end = body.indexOf(0, space);
            if (space < 0 || end < 0 || end + 21 > body.length) throw new Error('A Git folder is damaged');
            const mode = bytesText(body.subarray(at, space));
            const name = bytesText(body.subarray(space + 1, end));
            const id = toHex(body.subarray(end + 1, end + 21));
            at = end + 21;
            if (mode === '40000') {
                if (depth < 16) await this.listFiles(id, `${prefix}${name}/`, into, depth + 1);
            } else if (mode.startsWith('100')) {
                into.set(prefix + name, id);
            }
        }
        return into;
    }
}
