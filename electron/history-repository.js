// A one-shot, read-only snapshot of committed history. No source paths,
// command line options, credentials or file handles come from the renderer.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { lfsPath, lfsPointer } from '../shared/git-lfs.js';
import { folderRefusal } from './folder-access.js';

const MiB = 1024 * 1024;
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const supported = /^refs\/(heads|tags|notes|remotes)\//;
class RepositoryError extends Error {}
function requireState(ok, message) {
    if (!ok) throw new RepositoryError(message);
}

async function optional(file) {
    try { return await fs.lstat(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Reject symlinked files and intermediate directories, including redirected
// pack and LFS stores. Explicitly approved linked worktrees are resolved below.
async function read(root, relative, max = MiB) {
    const file = path.join(root, relative);
    const stat = await optional(file);
    if (!stat) return null;
    requireState(stat.isFile() && stat.size <= max && await fs.realpath(file) === file,
        'Unexpected link, file type or size in Git metadata');
    const handle = await fs.open(file, 'r');
    try {
        const opened = await handle.stat();
        requireState(opened.dev === stat.dev && opened.ino === stat.ino && opened.size === stat.size,
            'Repository changed during import. Try again');
        const bytes = Buffer.alloc(stat.size);
        let at = 0;
        while (at < bytes.length) {
            const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at);
            requireState(bytesRead, 'Repository changed during import. Try again');
            at += bytesRead;
        }
        return bytes;
    } finally { await handle.close(); }
}

async function children(root, relative) {
    const dir = path.join(root, relative);
    if (!await optional(dir)) return [];
    requireState(await fs.realpath(dir) === dir, 'Linked Git metadata directories are not supported');
    return fs.readdir(dir, { withFileTypes: true });
}

const text = async (root, name) => (await read(root, name))?.toString('utf8').trim() || '';

async function locate(folder, allowShared) {
    const root = await fs.realpath(folder);
    const dot = path.join(root, '.git');
    if ((await optional(dot))?.isDirectory()) return { common: dot, local: dot, linked: false };
    const pointer = (await text(root, '.git')).match(/^gitdir: (.+)$/)?.[1];
    requireState(pointer, 'Choose a Git checkout containing a .git folder or a linked worktree');
    const local = path.resolve(root, pointer);
    requireState(!local.startsWith('\\\\') && !/[\x00-\x1f]/.test(local), 'Unsupported worktree location');
    const parent = path.dirname(local);
    const common = path.dirname(parent);
    requireState(path.basename(parent) === 'worktrees' && await allowShared(common),
        'Access to the shared repository was not granted');
    requireState(await fs.realpath(common) === common, 'Linked Git metadata directories are not supported');
    const back = await text(local, 'gitdir');
    const shared = await text(local, 'commondir');
    requireState(back && shared && path.resolve(local, back) === dot && path.resolve(local, shared) === common,
        'The Git worktree link is incomplete. Repair it in Git before importing');
    return { common, local, linked: true };
}

// Run Git only against the private copy. In particular, never load the
// selected repository's config, includes, hooks, filters, alternates or grafts.
function commands(cwd, signal) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        !/^(GIT_|SSH_|GCM_|LD_|DYLD_)/i.test(name)));
    Object.assign(env, {
        // Git for Windows can reject Node's device path for the null file.
        GIT_CONFIG_GLOBAL: path.join(cwd, 'empty-global'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_LFS_SKIP_SMUDGE: '1', GIT_ALLOW_PROTOCOL: 'https:file',
        GIT_ATTR_NOSYSTEM: '1', LC_ALL: 'C'
    });
    return (args, input = '', { optional = false, network = false } = {}) => new Promise((resolve, reject) => {
        const options = ['-c', 'core.hooksPath=' + path.join(cwd, 'disabled-hooks'),
            '-c', 'http.followRedirects=false', '-c', 'protocol.ext.allow=never', '-c', 'maintenance.auto=false'];
        if (network && process.platform === 'darwin') options.push('-c', 'credential.helper=osxkeychain');
        if (network && process.platform === 'win32') options.push('-c', 'credential.helper=manager');
        const child = execFile('git', [...options, ...args], {
            cwd, env, windowsHide: true, signal, timeout: network ? 120000 : 30000,
            encoding: 'buffer', maxBuffer: 24 * MiB
        }, (error, output) => {
            if (!error) return resolve(output);
            if (optional && error.code === 1) return resolve(Buffer.alloc(0));
            reject(new RepositoryError(error.code === 'ENOENT' ? 'Install Git to open a checkout, or use Import ZIP'
                : network ? 'Git could not retrieve the missing objects. Check access or fetch with Git and try again'
                    : 'Git could not read this history. Check the repository and your Git version'));
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

async function metadata({ local, common }) {
    const files = new Map();
    let total = 0;
    const add = async (root, name) => {
        const bytes = await read(root, name, 8 * MiB);
        if (!bytes) return;
        total += bytes.length;
        requireState(total <= 32 * MiB && files.size < 4096, 'Too many Git references');
        files.set(name, bytes);
    };
    const visit = async (dir, depth = 0) => {
        requireState(depth < 64, 'Git reference is too deeply nested');
        for (const item of await children(common, dir)) {
            const name = dir + '/' + item.name;
            if (name.endsWith('.lock')) throw new RepositoryError('Git is updating refs. Retry when it finishes');
            if (item.isDirectory()) await visit(name, depth + 1);
            else await add(common, name);
        }
    };
    await add(local, 'HEAD');
    if (local !== common) {
        await add(local, 'commondir');
        await add(local, 'gitdir');
    }
    for (const name of ['config', 'packed-refs', 'shallow']) await add(common, name);
    if (!await optional(path.join(common, 'reftable/tables.list'))) {
        for (const dir of ['heads', 'tags', 'notes', 'remotes']) await visit('refs/' + dir);
    }
    if (await optional(path.join(common, 'reftable/tables.list'))) {
        const worktrees = (await children(common, 'worktrees')).filter(item => item.isDirectory());
        requireState(worktrees.length <= 512, 'Too many linked worktrees');
        for (const dir of ['', ...worktrees.map(item => 'worktrees/' + item.name + '/')]) {
            const table = dir + 'reftable/';
            await add(common, table + 'tables.list');
            const list = files.get(table + 'tables.list');
            requireState(list, 'Incomplete worktree reftable. Repair it in Git');
            for (const name of list.toString().trim().split('\n')) {
                requireState(/^[\w.-]+\.ref$/.test(name), 'Invalid worktree reftable');
                await add(common, table + name);
                requireState(files.has(table + name), 'Git changed during import. Try again');
            }
        }
    }
    return files;
}

async function copyObjects(common, target, current) {
    let count = 0;
    let total = 0;
    let promisor = false;
    const folders = (await children(common, 'objects')).filter(entry => /^[0-9a-f]{2}$/.test(entry.name));
    for (const dir of ['pack', ...folders.map(entry => entry.name)]) {
        const prefix = 'objects/' + dir;
        await fs.mkdir(path.join(target, prefix), { recursive: true });
        for (const item of await children(common, prefix)) {
            if (dir === 'pack' && item.name.endsWith('.promisor')) promisor = true;
            if (dir === 'pack' ? !/^pack-(?:[a-f0-9]{40}|[a-f0-9]{64})\.(pack|idx)$/.test(item.name) : !/^(?:[a-f0-9]{38}|[a-f0-9]{62})$/.test(item.name)) continue;
            const name = prefix + '/' + item.name;
            const file = path.join(common, name);
            const stat = await fs.lstat(file);
            total += stat.size;
            requireState(current() && ++count <= 200000 && total <= 1024 * MiB, 'Import cancelled or Git object store too large');
            requireState(stat.isFile() && await fs.realpath(file) === file, 'Linked Git object stores are not supported');
            const copied = path.join(target, name);
            await fs.copyFile(file, copied, fs.constants.COPYFILE_FICLONE);
            const after = await fs.lstat(file);
            requireState(stat.ino === after.ino && stat.dev === after.dev && stat.size === (await fs.stat(copied)).size
                && after.mtimeMs === stat.mtimeMs && await fs.realpath(file) === file,
            'Git objects changed during import. Try again');
        }
    }
    return promisor;
}

async function resolveRefs(files, run, target, location, format) {
    const init = ['init', '-q', '--bare', '--template=', '--object-format=' + format];
    const oid = format === 'sha256' ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/;
    const refs = new Map();
    const occupied = [];
    let head = files.get('HEAD')?.toString().trim();
    if (files.has('reftable/tables.list')) {
        await run([...init, '--ref-format=reftable']);
        // Only copy verified table files. Give each private stack a generated
        // name so Git never follows a worktree link into the source.
        const roots = [...files.keys()].filter(key => key.endsWith('reftable/tables.list'))
            .map(key => key.slice(0, -'reftable/tables.list'.length));
        const selected = location.linked ? 'worktrees/' + path.basename(location.local) + '/' : '';
        requireState(roots.includes(selected), 'The selected worktree has no reftable');
        for (const [index, root] of roots.entries()) {
            const prefix = root ? 'worktrees/w' + index + '/' : '';
            const dir = path.join(target, prefix, 'reftable');
            await fs.mkdir(dir, { recursive: true });
            const list = files.get(root + 'reftable/tables.list');
            for (const name of [...list.toString().trim().split('\n'), 'tables.list']) {
                await fs.writeFile(path.join(dir, name), files.get(root + 'reftable/' + name));
            }
            const name = prefix + 'HEAD';
            const symbolic = (await run(['symbolic-ref', '-q', name], '', { optional: true })).toString().trim();
            if (root === selected) {
                head = symbolic ? 'ref: ' + symbolic : (await run(['rev-parse', '--verify', name])).toString().trim();
            } else if (symbolic.startsWith('refs/heads/')) occupied.push(symbolic.slice(11));
        }
        const lines = (await run(['for-each-ref', '--format=%(refname) %(objectname) %(symref)'])).toString();
        for (const line of lines.split('\n')) {
            const [name, id, symbolic] = line.split(' ');
            if (supported.test(name)) refs.set(name, symbolic ? 'ref: ' + symbolic : id);
        }
    } else {
        await run(init);
        occupied.push(...await otherBranches(location));
        for (const line of (files.get('packed-refs')?.toString() || '').split('\n')) {
            const [id, name] = line.trim().split(' ');
            if (supported.test(name)) refs.set(name, id);
        }
        for (const [name, bytes] of files) if (supported.test(name)) refs.set(name, bytes.toString().trim());
    }
    requireState(oid.test(head) || (head?.startsWith('ref: refs/heads/') && oid.test(refs.get(head.slice(5)))),
        'The selected checkout has no readable HEAD');
    const tips = new Set(oid.test(head) ? [head] : []);
    for (const [name, value] of refs) {
        requireState(!/[\\:\x00-\x20]/.test(name) && !name.includes('..') && name.length < 1024, 'Invalid Git ref');
        if (oid.test(value)) tips.add(value);
        else requireState(value.startsWith('ref: refs/remotes/') && oid.test(refs.get(value.slice(5))), 'Unsupported Git ref');
    }
    requireState(refs.size <= 544, 'Too many Git refs');
    if (files.has('shallow')) {
        requireState(files.get('shallow').toString().trim().split('\n').every(id => oid.test(id)), 'Invalid Git shallow boundary');
        await fs.writeFile(path.join(target, 'shallow'), files.get('shallow'));
    }
    return { head, refs, tips: [...tips], occupied };
}

// Parse without probing the origin. In particular a UNC path, device name,
// escaped separator or alternate stream must never reach a filesystem call.
export function windowsFileOrigin(value) {
    if (!/^file:\/\/\/[a-z]:\/[^/]/i.test(value) || /[\\?#\x00-\x20]|%(?:2f|5c)/i.test(value)) return null;
    try {
        const parts = decodeURIComponent(value.slice('file:///C:/'.length)).replace(/\/$/, '').split('/');
        if (parts.some(part => !part || /[. ]$|[<>:"|?*\x00-\x1f]/.test(part)
            || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))) return null;
        return pathToFileURL(fileURLToPath(value, { windows: true }), { windows: true }).href;
    } catch { return null; }
}

// A drive letter can map to a network share. Check the drive and walk from
// its root, stopping before following any reparse point (including junctions).
// The script is fixed. The approved path is data, never PowerShell source.
async function checkWindowsOrigin(remote, signal) {
    const dir = fileURLToPath(remote);
    const script = [
        "$ErrorActionPreference = 'Stop'",
        '$root = [IO.Path]::GetPathRoot($env:GRID_GIT_ORIGIN)',
        'if ([IO.DriveInfo]::new($root).DriveType -ne [IO.DriveType]::Fixed) { exit 1 }',
        '$dir = $root',
        "foreach ($part in $env:GRID_GIT_ORIGIN.Substring(3).Split('\\')) {",
        '  if (!$part) { continue }',
        '  $dir = [IO.Path]::Combine($dir, $part)',
        '  $attrs = [IO.File]::GetAttributes($dir)',
        '  if (($attrs -band [IO.FileAttributes]::ReparsePoint) -or !($attrs -band [IO.FileAttributes]::Directory)) { exit 1 }',
        '}'
    ].join('\n');
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const local = await new Promise(resolve => {
        execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
            env: { ...process.env, GRID_GIT_ORIGIN: dir }, windowsHide: true, timeout: 10000, signal
        }, error => resolve(!error));
    });
    requireState(local && path.normalize(await fs.realpath(dir)).toLowerCase() === dir.replace(/\\$/, '').toLowerCase(),
        'Choose a local Git origin on a fixed drive without links, aliases or junctions');
}

async function remoteSource(files, run, target) {
    if (!files.has('config')) return null;
    await fs.writeFile(path.join(target, 'source-config'), files.get('config'));
    const value = (await run(['config', '--no-includes', '--file', 'source-config', '--get', 'remote.origin.url'],
        '', { optional: true })).toString().trim();
    if (!value || /[\x00-\x20]/.test(value)) return null;
    try {
        const url = new URL(value);
        if (url.username || url.password || url.search || url.hash) return null;
        if (url.protocol === 'https:' && !url.port) return url.href;
        if (url.protocol === 'file:' && !url.hostname) {
            if (process.platform === 'win32') return windowsFileOrigin(value);
            const dir = fileURLToPath(url);
            return pathToFileURL(await fs.realpath(dir)).href;
        }
    } catch { /* Non-standard remote. Fetch manually in Git. */ }
    return null;
}

// Only fetch object IDs reached by the selected refs. A partial clone can
// lack a tree whose children are not known until the first request finishes.
async function reachable(run, tips, partial, authorize) {
    const input = tips.join('\n') + '\n';
    let previous = '';
    for (let round = 0; round < 66; round++) {
        const list = (await run(['rev-list', '--objects', '--missing=print', '--no-object-names', '--stdin'], input))
            .toString().trim().split('\n');
        requireState(list.length <= 200000 && list.every(id => oid.test(id.replace(/^\?/, ''))), 'Invalid or oversized Git history');
        const missing = list.filter(id => id.startsWith('?')).map(id => id.slice(1));
        if (!missing.length) return list;
        const wanted = missing.join('\n') + '\n';
        requireState(partial && wanted !== previous, 'Missing Git objects. Fetch the complete repository before importing');
        const remote = await authorize('Git', missing.length);
        requireState(remote, 'The partial clone needs more Git objects. Fetch them in Git or allow retrieval');
        await run(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
            '--no-recurse-submodules', '--stdin', remote], wanted, { network: true });
        previous = wanted;
    }
    throw new RepositoryError('Too many nested partial-clone requests');
}

async function pointers(run, ids) {
    const sizes = (await run(['cat-file', '--batch-check'], ids.join('\n') + '\n')).toString().trim().split('\n');
    const small = [];
    let commits = 0;
    let total = 0;
    for (const line of sizes) {
        const [id, type, size] = line.split(' ');
        total += Number(size);
        if (type === 'commit') commits++;
        requireState(oid.test(id) && total <= 512 * MiB && commits <= 5000 && Number(size) <= 50 * MiB,
            'This checkout exceeds the Git history limits');
        if (type === 'blob' && Number(size) <= 1024) small.push(id);
    }
    const result = new Map();
    for (let i = 0; i < small.length; i += 2048) {
        const batch = await run(['cat-file', '--batch'], small.slice(i, i + 2048).join('\n') + '\n');
        for (let at = 0; at < batch.length;) {
            const end = batch.indexOf(10, at);
            const length = Number(batch.toString('ascii', at, end).split(' ')[2]);
            requireState(end >= at && Number.isInteger(length) && length >= 0 && length <= 1024, 'Git object cannot be read');
            const pointer = lfsPointer(batch.subarray(end + 1, end + 1 + length));
            if (pointer) {
                requireState(!result.has(pointer.oid) || result.get(pointer.oid) === pointer.size, 'Inconsistent Git LFS sizes');
                result.set(pointer.oid, pointer.size);
            }
            at = end + length + 2;
        }
    }
    return result;
}

async function otherBranches({ common, local }) {
    const branches = new Set();
    const add = async dir => {
        if (dir === local) return;
        const head = await text(dir, 'HEAD');
        if (head.startsWith('ref: refs/heads/')) branches.add(head.slice(16));
    };
    await add(common);
    const entries = await children(common, 'worktrees');
    requireState(entries.length <= 512, 'Too many linked worktrees');
    for (const item of entries) if (item.isDirectory()) await add(path.join(common, 'worktrees', item.name));
    return [...branches];
}

export async function snapshotRepository(folder, {
    allowShared = async () => false, allowFetch = async () => false,
    current = () => true, signal
} = {}) {
    const location = await locate(folder, allowShared);
    const { common, linked } = location;
    const files = await metadata(location);
    const format = files.get('config')?.toString().match(/^\s*objectformat\s*=\s*"?([\w-]+)/im)?.[1].toLowerCase() || 'sha1';
    requireState(['sha1', 'sha256'].includes(format), 'Unsupported Git object format');
    const reftable = files.has('reftable/tables.list');
    const staging = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'grid-history-'));
    const target = path.join(staging, 'repo.git');
    const run = commands(target, signal);
    try {
        await fs.mkdir(target);
        await fs.writeFile(path.join(target, 'empty-global'), '');
        const partial = await copyObjects(common, target, current)
            || /^\s*(partialclone\s*=|promisor\s*=\s*true)/im.test(files.get('config')?.toString() || '');
        const { refs, head, tips, occupied } = await resolveRefs(files, run, target, location, format);
        // Repacking alone can silently repair a damaged trailer. Verify the
        // private copy first, including the indexes we depend on for offsets.
        const indexes = (await children(target, 'objects/pack')).filter(item => item.name.endsWith('.idx'));
        requireState(indexes.length <= 4096, 'Too many Git packs');
        for (let i = 0; i < indexes.length; i += 128) {
            await run(['verify-pack', ...indexes.slice(i, i + 128).map(item => 'objects/pack/' + item.name)]);
        }
        const approved = new Map();
        const authorize = async (kind, count) => {
            const remote = approved.get(kind) || await remoteSource(files, run, target);
            if (!remote || !current()) return null;
            if (!approved.has(kind) && !await allowFetch({ remote, kind, count })) return null;
            if (!current()) return null;
            if (process.platform === 'win32' && remote.startsWith('file:')) {
                await checkWindowsOrigin(remote, signal);
                if (!current()) return null;
            }
            approved.set(kind, remote);
            return remote;
        };
        const ids = await reachable(run, tips, partial, authorize);
        const wanted = await pointers(run, ids);
        const entries = Object.create(null);
        let total = 0;
        const add = (name, bytes) => {
            total += bytes.length;
            requireState(total <= 510 * MiB, 'History and LFS payloads exceed the portable backup limit');
            entries['history/.git/' + name] = [new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), { level: 0 }];
        };
        const missing = new Map();
        const include = async (root, id, size) => {
            const file = lfsPath(id);
            const data = await read(root, file, Math.min(510 * MiB - total, size));
            if (!data) return false;
            requireState(data.length === size && createHash('sha256').update(data).digest('hex') === id,
                'Git LFS content does not match its pointer');
            add(file, data);
            return true;
        };
        for (const [id, size] of wanted) {
            if (!await include(common, id, size)) missing.set(id, size);
        }
        if (missing.size) {
            const remote = await authorize('Git LFS', missing.size);
            if (remote) {
                requireState([...missing.values()].reduce((sum, n) => sum + n, total) <= 510 * MiB,
                    'Git LFS payloads exceed the portable backup limit');
                // git-lfs walks every selected tip. Seed its isolated cache so
                // objects already verified locally need no server round trip.
                for (const id of wanted.keys()) {
                    if (missing.has(id)) continue;
                    const name = lfsPath(id);
                    const file = path.join(target, name);
                    await fs.mkdir(path.dirname(file), { recursive: true });
                    await fs.writeFile(file, entries['history/.git/' + name][0]);
                }
                await run(['remote', 'add', 'origin', remote]);
                // Pin the endpoint in the isolated repo. Never use the
                // tracked .lfsconfig or transfer agents from a checkout.
                const endpoint = remote.startsWith('file:') ? remote : remote.replace(/(?:\.git)?\/?$/, '.git/info/lfs');
                // A full set of SHA-256 tips exceeds Windows' command-line
                // limit. Each batch shares the same isolated LFS cache.
                for (let i = 0; i < tips.length; i += 256) {
                    await run(['-c', 'lfs.url=' + endpoint, '-c', 'lfs.basictransfersonly=true',
                        'lfs', 'fetch', '--all', 'origin', ...tips.slice(i, i + 256)], '', { network: true });
                }
                for (const [id, size] of missing) requireState(await include(target, id, size),
                    'Git LFS did not return all requested files');
            }
        }
        const pack = (await run(['pack-objects', '--quiet', '--window=0', '--no-reuse-object', '--no-reuse-delta',
            '../pack'], ids.join('\n') + '\n')).toString().trim();
        requireState(oid.test(pack), 'Git could not prepare the selected history');
        for (const suffix of ['idx', 'pack']) {
            const name = 'pack-' + pack + '.' + suffix;
            add('objects/pack/' + name, await fs.readFile(path.join(staging, name)));
        }
        for (const [name, value] of refs) add(name, Buffer.from(value + '\n'));
        add('HEAD', Buffer.from(head + '\n'));
        add('config', Buffer.from('[extensions]\n\tobjectformat = ' + format + '\n'
            + (partial ? '[remote "origin"]\n\tpromisor = true\n' : '')));
        if (files.has('shallow')) add('shallow', files.get('shallow'));
        const after = await metadata(location);
        requireState(current() && !signal?.aborted && after.size === files.size &&
            [...after].every(([key, value]) => files.get(key)?.equals(value)),
        'Git changed during import. Retry after the checkout is stable');
        return { bytes: zipSync(entries), linked, occupied, partial, format, reftable, fetched: [...approved.keys()] };
    } finally {
        await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 });
    }
}

export function registerHistoryRepository({ ipcMain, auth, dialog, generation, home, dataDir }) {
    const active = new WeakSet();
    ipcMain.handle('grid:history-repository', async event => {
        const win = auth(event);
        requireState(win && !active.has(win), 'Repository import unavailable');
        const token = generation(win);
        const current = () => !win.isDestroyed() && generation(win) === token;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        const contents = win.webContents;
        active.add(win);
        contents.once('did-start-loading', cancel);
        contents.once('destroyed', cancel);
        try {
            const selection = await dialog.showOpenDialog(win, {
                title: 'Import committed Grid history from a Git checkout',
                buttonLabel: 'Review history', properties: ['openDirectory'], defaultPath: home
            });
            if (!current() || controller.signal.aborted || selection.canceled || !selection.filePaths.length) return null;
            const selected = await fs.realpath(selection.filePaths[0]);
            const canonicalData = await fs.realpath(dataDir).catch(() => dataDir);
            const canonicalHome = await fs.realpath(home);
            const check = folder => requireState(!folderRefusal(folder, { home: canonicalHome, dataDir: canonicalData }),
                'Choose a project folder outside Grid data and system directories');
            check(selected);
            const confirm = async (message, detail) => current() && !controller.signal.aborted &&
                (await dialog.showMessageBox(win, { type: 'question', buttons: ['Allow', 'Cancel'],
                    defaultId: 1, cancelId: 1, noLink: true, message, detail })).response === 0 && current();
            const result = await snapshotRepository(selected, {
                current, signal: controller.signal,
                allowShared: async folder => {
                    check(folder);
                    return confirm('Read this worktree’s shared Git history?', folder +
                        '\n\nThis includes committed branches, tags, notes, tracking refs and cached Git LFS content.');
                },
                allowFetch: async ({ remote, kind, count }) => {
                    if (remote.startsWith('file:')) check(fileURLToPath(remote));
                    return confirm('Retrieve missing ' + kind + ' objects from this origin?',
                        remote + '\n\nOnly allow a trusted source. Git may use saved credentials. ' +
                        count + ' missing objects found. More may be needed for this import. No refs will be pushed.');
                }
            });
            return current() && !controller.signal.aborted ? result : null;
        } catch (error) {
            if (controller.signal.aborted || !current()) return null;
            throw new Error(error instanceof RepositoryError ? error.message : 'Could not read the selected Git repository');
        } finally {
            contents.removeListener('did-start-loading', cancel);
            contents.removeListener('destroyed', cancel);
            active.delete(win);
        }
    });
}
