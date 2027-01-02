// Standard v2/v3 bundles carry a pack without its index. The optional ZIP
// companion keeps the original HEAD, symbolic refs and verified LFS cache.
import { Inflate, zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { lfsPath } from '../../../../shared/git-lfs.js';
import {
    GitReader, GitWriter, zipRepository, applyDelta, bytesText, checkGitRefs, concat, gitDigest, gitObjectId,
    hashWidth, isGitId, readZip, textBytes
} from './GitFormat.js';

const MiB = 1024 * 1024;
const limits = { maxBytes: 1024 * MiB, maxObjectBytes: 128 * MiB };
const types = ['', 'commit', 'tree', 'blob', 'tag'];
const metadata = 'grid-bundle.json';
const filename = 'history.bundle';
const prefix = '.git/';
const hex = bytes => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

function check(ok, reason = 'Damaged or unsupported Git bundle') {
    if (!ok) throw new Error(reason);
}

export function isBundle(bytes) {
    return /^# v[23] git bundle\n/.test(bytesText(bytes.subarray(0, 16)));
}

function header(bytes) {
    const lines = [];
    let at = 0;
    for (;;) {
        const end = bytes.indexOf(10, at);
        check(end >= at && end < MiB && lines.length < 6000);
        const line = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(at, end));
        at = end + 1;
        if (!line) break;
        lines.push(line);
    }
    const signature = lines.shift();
    check(['# v2 git bundle', '# v3 git bundle'].includes(signature));
    const version = Number(signature[3]);
    let format = 'sha1';
    if (lines[0]?.startsWith('@object-format=')) {
        check(version === 3);
        format = lines.shift().slice(15);
    }
    hashWidth(format);
    const refs = new Map();
    const required = new Set();
    for (const line of lines) {
        check(!line.startsWith('@'), 'Unsupported Git bundle capability. Use an unfiltered bundle');
        const [id, name] = line.split(' ');
        if (id.startsWith('-')) {
            check(!refs.size && isGitId(id.slice(1), format));
            required.add(id.slice(1));
        } else {
            check(isGitId(id, format) && name && line === id + ' ' + name && !refs.has(name));
            refs.set(name, id);
        }
    }
    check(refs.size && refs.size <= 545);
    checkGitRefs([...refs.keys()].filter(name => name !== 'HEAD'));
    return { version, format, refs, required, pack: bytes.subarray(at) };
}

// Inflate exposes no public member length. Use the same final-block and
// residual-bit accounting as Gunzip in Three's pinned fflate module. Verify
// the zlib header and Adler trailer independently before trusting the span.
function member(bytes, at, size) {
    check((bytes[at] & 15) === 8 && !(bytes[at + 1] & 32) &&
        (bytes[at] * 256 + bytes[at + 1]) % 31 === 0);
    at += 2;
    const body = new Uint8Array(size);
    let written = 0;
    const stream = new Inflate(chunk => {
        check(written + chunk.length <= size);
        body.set(chunk, written);
        written += chunk.length;
    });
    do {
        check(at < bytes.length);
        const chunk = bytes.subarray(at, at + 8192);
        stream.push(chunk, false);
        at += chunk.length;
    } while (!stream.s.f || stream.s.l);
    at -= stream.p.length - (stream.s.p ? 1 : 0);
    check(written === size && at + 4 <= bytes.length);
    let a = 1, b = 0;
    for (const byte of body) {
        a = (a + byte) % 65521;
        b = (b + a) % 65521;
    }
    check(new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0) === b * 65536 + a);
    return { body, end: at + 4 };
}

// Both offset and ID deltas occur in real bundles. Resolve forward references
// in bounded passes. Only prerequisite ancestry may be used as an external base.
async function unpack({ pack, format }, objects) {
    const n = hashWidth(format);
    check(pack.length >= 12 + n && bytesText(pack.subarray(0, 4)) === 'PACK');
    const data = pack.subarray(0, -n);
    check(hex(await gitDigest(data, format)) === hex(pack.subarray(-n)), 'Git bundle pack checksum mismatch');
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    const count = view.getUint32(8);
    check([2, 3].includes(view.getUint32(4)) && count <= 200000);
    let at = 12, total = 0;
    const byte = () => {
        check(at < data.length);
        return data[at++];
    };
    const offsets = new Map();
    let pending = [];
    const budget = length => {
        total += length;
        check(length <= limits.maxObjectBytes && total <= 512 * MiB, 'Git bundle is too large to open');
    };
    for (let i = 0; i < count; i++) {
        const offset = at;
        let c = byte();
        const kind = (c >> 4) & 7;
        let size = c & 15;
        for (let factor = 16; c & 128; factor *= 128) {
            c = byte();
            size += (c & 127) * factor;
        }
        budget(size);
        let base;
        if (kind === 6) {
            c = byte();
            let back = c & 127;
            while (c & 128) {
                c = byte();
                back = (back + 1) * 128 + (c & 127);
            }
            base = offset - back;
            check(back > 0 && base >= 12);
        } else if (kind === 7) {
            base = hex(data.subarray(at, at + n));
            at += n;
        } else check(types[kind]);
        const { body, end } = member(data, at, size);
        at = end;
        pending.push({ offset, type: types[kind], body, base });
    }
    check(at === data.length);
    for (let pass = 0; pending.length; pass++) {
        check(pass < 200, 'Git bundle delta chain too deep');
        const waiting = [];
        for (const entry of pending) {
            let { type, body, base, offset } = entry;
            if (base !== undefined) {
                const parent = typeof base === 'string' ? objects.get(base) : offsets.get(base);
                if (!parent) { waiting.push(entry); continue; }
                type = parent.type;
                body = applyDelta(parent.body, body, limits.maxObjectBytes);
                budget(body.length);
            }
            const id = await gitObjectId(type, body, format);
            const object = { type, body };
            offsets.set(offset, object);
            objects.set(id, object);
        }
        check(waiting.length < pending.length, 'Missing Git bundle delta base');
        pending = waiting;
    }
}

// Verify the entire prerequisite closure, including trees and blobs. A
// shallow boundary alone cannot satisfy a bundle's prerequisites.
async function ancestry(git, required) {
    const objects = new Map();
    const pending = [...required].map(id => [id, 'commit']);
    let size = 0;
    while (pending.length) {
        const [id, type] = pending.pop();
        const object = objects.get(id) || await git.read(id);
        check(object?.type === type, 'Missing Git bundle prerequisite ' + id);
        if (objects.has(id)) continue;
        const { body } = object;
        size += body.length;
        check(size <= 512 * MiB && objects.size < 200000, 'Git bundle base is too large');
        check(await gitObjectId(type, body, git.format) === id, 'Damaged Git bundle prerequisite');
        objects.set(id, object);
        if (type === 'commit') {
            const commit = await git.readCommit(id);
            pending.push([commit.tree, 'tree'], ...commit.parents.map(parent => [parent, 'commit']));
        } else if (type === 'tree') {
            let at = 0;
            while (at < body.length) {
                const space = body.indexOf(32, at);
                const end = body.indexOf(0, space);
                check(space >= at && end > space && end + 1 + git.width <= body.length);
                const mode = bytesText(body.subarray(at, space));
                at = end + 1 + git.width;
                if (mode !== '160000') pending.push([hex(body.subarray(end + 1, at)), mode === '40000' ? 'tree' : 'blob']);
            }
        }
    }
    return objects;
}

async function openBase(bytes, format) {
    check(bytes?.length, 'This incremental Git bundle needs its base backup');
    const { archive, objects } = await openArchive(bytes);
    const folder = GitReader.locate(archive);
    check(folder, 'Choose the original full Git backup or bundle');
    const git = new GitReader(archive, folder, limits);
    check(git.format === format, 'Git bundle base uses a different object format');
    git.unpacked = objects;
    await git.verifyPacks();
    return git;
}

export async function openArchive(bytes, base) {
    check(bytes.length <= 512 * MiB, 'This backup is too large to read');
    const zip = isBundle(bytes) ? null : readZip(bytes, limits);
    if (zip && !(zip.has(metadata) && zip.has(filename))) return { archive: zip };
    const bundle = header(zip ? zip.get(filename) : bytes);
    const { format, version, refs, required } = bundle;
    const prior = required.size ? await openBase(base, format) : null;
    const objects = prior ? await ancestry(prior, required) : new Map();
    await unpack(bundle, objects);
    const archive = new Map([[prefix + 'config', textBytes('[extensions]\nobjectformat = ' + format)]]);
    const head = refs.get('HEAD');
    refs.delete('HEAD');
    const branches = [...refs].filter(([key]) => key.startsWith('refs/heads/'));
    const matches = branches.filter(([, id]) => id === head);
    let checkout = matches.length === 1 ? 'ref: ' + matches[0][0] : head;
    if (!head) {
        check(branches.length, 'A Git bundle needs a branch or HEAD to open in Grid');
        checkout = 'ref: ' + branches[0][0];
    }
    if (zip) {
        check(zip.get(metadata).length <= MiB);
        const meta = JSON.parse(bytesText(zip.get(metadata)));
        check(meta.version === 1 && (meta.head === head ||
            (meta.head?.startsWith('ref: refs/heads/') && refs.get(meta.head.slice(5)) === head)));
        checkout = meta.head;
        for (const [name, target] of Object.entries(meta.symbolic)) {
            check(name.startsWith('refs/remotes/') && target.startsWith('refs/remotes/') &&
                refs.has(name) && refs.get(name) === refs.get(target));
            refs.set(name, 'ref: ' + target);
        }
    }
    for (const [name, value] of refs) archive.set(prefix + name, textBytes(value));
    archive.set(prefix + 'HEAD', textBytes(checkout));
    for (const [name, value] of prior?.files || []) {
        if (name.startsWith(prior.prefix + 'lfs/objects/')) archive.set(prefix + name.slice(prior.prefix.length), value);
    }
    for (const [name, value] of zip || []) {
        if (name.startsWith('lfs/objects/')) archive.set(prefix + name, value);
    }
    return { archive, objects, bundle: { version, incremental: !!required.size,
        companion: !!zip, ambiguous: !zip && (!head || matches.length > 1) } };
}

export async function writeBundle({ writer, branches, head, detached, refs, lfsObjects, base, portable }) {
    check(!writer.shallow.size, 'Deepen the shallow history before creating a Git bundle');
    const { format } = writer;
    const lines = [format === 'sha1' ? '# v2 git bundle' : '# v3 git bundle\n@object-format=sha256'];
    let exclude;
    if (base) {
        const prior = await openBase(base, format);
        const { head: id } = prior.refs();
        check(writer.objects.get(id)?.type === 'commit', 'The base tip is not in the exported Git history');
        exclude = new Set((await ancestry(prior, [id])).keys());
        lines.push('-' + id + ' Grid base');
    }
    const symbolic = Object.create(null);
    const tip = detached || branches[head];
    for (const [name, id] of Object.entries(branches)) lines.push(id + ' refs/heads/' + name);
    for (const [name, id] of refs) {
        if (id.startsWith('ref: ')) symbolic[name] = id.slice(5);
        lines.push((id.startsWith('ref: ') ? refs.get(id.slice(5)) : id) + ' ' + name);
    }
    lines.push(tip + ' HEAD', '', '');
    const { pack } = await writer.pack(exclude);
    const bytes = concat([textBytes(lines.join('\n')), pack]);
    if (!portable) return bytes;
    const entries = { [filename]: bytes, [metadata]: textBytes(JSON.stringify({
        version: 1, head: detached || 'ref: refs/heads/' + head, symbolic
    })) };
    for (const [id, data] of lfsObjects) if (data) entries[lfsPath(id)] = data;
    return zipSync(entries, { level: 0, mtime: new Date(1980, 0, 1, 12) });
}

export async function runArchiveTask(task) {
    if (task.bytes) return openArchive(task.bytes, task.base);
    // Restore the writer prototype after structured cloning across the worker.
    task.writer = Object.assign(new GitWriter(null, task.format), { objects: task.objects,
        shallow: task.shallow, hasSymlinks: task.hasSymlinks });
    return task.bundle ? writeBundle(task) : zipRepository(task);
}
