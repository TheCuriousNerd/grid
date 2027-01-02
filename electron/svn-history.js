// Read-only, user-selected SVN sources. Never accept paths, flags or credentials over IPC.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { svnPathIndex, SVN_MANIFEST, SVN_MAX_VERSIONS, SVN_MAX_FILE_ENTRIES } from '../shared/svn-project.js';
import sax from 'sax';
import { folderRefusal } from './folder-access.js';

const execute = promisify(execFile);
const MiB = 1024 * 1024;
// Keep completed file reads through a cancelled pull. Each reuse still
// requires fresh server visibility of the file at its immutable revision.
export function svnReadCache() {
    const files = new Map();
    let size = 0;
    return {
        async fetch(key, load) {
            let bytes = files.get(key);
            if (bytes) files.delete(key);
            else {
                bytes = await load();
                size += bytes.length;
            }
            files.set(key, bytes);
            while (size > 96 * MiB || files.size > 10000) {
                const oldest = files.keys().next().value;
                size -= files.get(oldest).length;
                files.delete(oldest);
            }
            return bytes;
        }
    };
}
class SvnError extends Error {}
function requireSvn(condition, message) {
    if (!condition) throw new SvnError(message);
}

export async function executable(stat = fs.stat) {
    const candidates = process.platform === 'win32'
        ? ['TortoiseSVN', 'VisualSVN', 'Subversion'].map(name =>
            path.join(process.env.ProgramFiles || 'C:\\Program Files', name, 'bin', 'svn.exe'))
        : ['/opt/homebrew/bin/svn', '/usr/local/bin/svn', '/usr/bin/svn'];
    for (const file of candidates) {
        if (await stat(file).then(stat => stat.isFile(), () => false)) return file;
    }
    throw new SvnError('Install the Subversion command-line client to read SVN projects.');
}

// Parse only the bounded output of the installed client. No DTDs or custom entities.
function xml(buffer) {
    const parser = sax.parser(true, { strictEntities: true });
    const root = { children: [] };
    const stack = [root];
    parser.ondoctype = () => { throw new SvnError('Unexpected SVN document type'); };
    parser.onopentag = ({ name, attributes }) => {
        requireSvn(stack.length < 20, 'Invalid SVN metadata');
        const node = { name, attrs: attributes, children: [], text: '' };
        stack.at(-1).children.push(node);
        stack.push(node);
    };
    parser.ontext = parser.oncdata = text => { stack.at(-1).text += text; };
    parser.onclosetag = () => stack.pop();
    // Normalize physical XML line endings before SAX parses references.
    // Windows svn emits CRLF even inside a multi-line log message.
    parser.write(buffer.toString('utf8').replace(/\r\n?/g, '\n')).close();
    return root.children[0].children;
}

const child = (node, name) => node?.children.find(n => n.name === name);
const field = (node, name) => child(node, name)?.text || '';
const repoPath = node => decodeURIComponent(field(node, 'relative-url').slice(1));
const uuid = node => field(child(node, 'repository'), 'uuid');
function revision(value) {
    const n = Number(value);
    requireSvn(Number.isSafeInteger(n) && n > 0, 'Invalid or uncommitted SVN revision');
    return n;
}

export function svnUrl(input) {
    let url;
    try { url = new URL(input); } catch {}
    requireSvn(typeof input === 'string' && input.length <= 2048 && url?.protocol === 'https:'
        && !/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%(?:2f|5c|00)/i.test(input)
        && !url.username && !url.password && !url.search && !url.hash && !/[\s\\?#]/.test(input),
    'Enter an HTTPS repository URL without credentials, a query or a fragment.');
    return url.href.replace(/\/$/, '');
}

export async function client(signal, invoke = execute) {
    const file = await executable();
    let remaining = 192 * MiB;
    const run = async (command, target, options = []) => {
        signal.throwIfAborted();
        const binary = command === 'cat';
        requireSvn(remaining > 0, 'SVN import exceeds the read limit');
        try {
            const { stdout, stderr } = await invoke(file, [command, '--non-interactive', '--no-auth-cache',
                ...(binary ? ['--ignore-keywords'] : ['--xml']), ...options, '--', target], {
                signal, encoding: 'buffer', windowsHide: true, timeout: 30000,
                maxBuffer: Math.min(remaining, (binary ? 50 : 8) * MiB),
                env: { ...process.env, LC_ALL: process.platform === 'linux' ? 'C.UTF-8' : 'en_US.UTF-8' }
            });
            requireSvn(!stderr.length, 'SVN reported an incomplete read. Check access and the selected revision.');
            remaining -= stdout.length;
            return binary ? stdout : xml(stdout);
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof SvnError) throw error;
            const detail = String(error.stderr || '');
            if (/E230001|E175002.*certificate/i.test(detail)) throw new SvnError('SVN certificate verification failed. Check system trust.');
            if (/E170001|E215004|E22000[14]/.test(detail)) throw new SvnError('SVN access denied. Check authentication and path permissions.');
            throw new SvnError('SVN could not read the project. Check access, certificates, revision and size limits.');
        }
    };
    run.remaining = () => remaining;
    return run;
}

function clean(entries) {
    for (const entry of entries) {
        const status = child(entry, 'wc-status')?.attrs;
        if (!status) continue;
        requireSvn(!status.switched, 'Switched path. Select an unswitched working copy or read the HTTPS URL.');
        requireSvn(['unversioned', 'ignored', 'external', 'normal'].includes(status.item)
            && !['modified', 'conflicted'].includes(status.props)
            && !status.switched && !status['tree-conflicted'] && !status['wc-locked'],
        'Choose a clean SVN working copy. Save local edits separately or resolve conflicts in SVN first.');
    }
}

async function inspectWorkingCopy(run, folder) {
    const target = folder + '@';
    const status = await run('status', target, ['--ignore-externals']);
    for (const node of status) clean(node.children);
    const entries = await run('info', target, ['--depth', 'infinity']);
    const root = entries[0];
    requireSvn(root?.attrs.kind === 'dir', 'Choose a versioned project directory');
    for (const entry of entries) {
        const wc = child(entry, 'wc-info');
        requireSvn(entry.attrs.revision === root.attrs.revision, 'Mixed revisions. Update to a single-revision working copy in SVN first.');
        requireSvn(entry.attrs.kind !== 'dir' || field(wc, 'depth') === 'infinity',
            'Sparse working copy. Select a complete checkout or read the HTTPS URL.');
        requireSvn(wc && uuid(entry) === uuid(root)
            && field(wc, 'schedule') === 'normal' && field(wc, 'store-pristine') !== 'no',
        'Use a complete, single-revision working copy with local pristine files.');
        const relative = path.relative(folder, entry.attrs.path).split(path.sep).join('/');
        requireSvn(repoPath(entry) === path.posix.join(repoPath(root), relative),
            'Switched paths are not supported in an SVN snapshot.');
    }
    return entries;
}

function properties(nodes, root, local) {
    const properties = [];
    for (const target of nodes) {
        const relative = local ? path.relative(root, target.attrs.path).split(path.sep).join('/')
            : decodeURIComponent(target.attrs.path.slice(root.length).replace(/^\//, ''));
        requireSvn(!relative.startsWith('..') && !path.isAbsolute(relative), 'Invalid SVN property path');
        for (const prop of target.children) {
            const name = prop.attrs.name;
            // Never follow externals or copy their possibly credential-bearing URLs.
            properties.push({ path: relative, name, encoding: prop.attrs.encoding || 'text',
                value: name === 'svn:externals' ? '[excluded]' : prop.text });
        }
    }
    return properties.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.name < b.name ? -1 : 1);
}

async function snapshot(run, entries, root, rev, local, cache) {
    const prefix = repoPath(entries[0]);
    const target = root + '@' + (local ? '' : rev);
    const props = properties(await run('proplist', target, ['-v', '-R']), root, local);
    const files = [];
    const register = svnPathIndex();
    // Reserve future output paths even if a conflicting file is outside
    // the current Grid snapshot and would otherwise be ignored.
    for (const name of [SVN_MANIFEST, 'objects', 'assets']) register(name);
    for (const entry of entries.slice(1)) {
        const name = path.posix.relative(prefix, repoPath(entry));
        try { register(name); } catch (error) { throw new SvnError(error.message); }
        if (entry.attrs.kind !== 'file') continue;
        if (name !== SVN_MANIFEST && !/^(grid\.json|world\.json|prefab\.json|objects\/(?:[^/]+\/)*[^/]+\.json|assets\/[a-f0-9]{64}(\.[a-z0-9]+)?)$/.test(name)) continue;
        requireSvn(!/[\\\x00-\x1f]/.test(name) && files.length < 5000, 'Unsafe path or too many SVN files');
        requireSvn(!props.some(p => p.path === name && p.name === 'svn:special'),
            'A Grid document or attachment cannot be an SVN symlink.');
        const file = local ? path.join(root, name) : root + '/' + name.split('/').map(encodeURIComponent).join('/');
        if (local) requireSvn(await fs.realpath(file) === file && (await fs.lstat(file)).isFile(),
            'Links are not supported in SVN working copies.');
        const load = () => run('cat', file + '@' + (local ? '' : rev), ['-r', local ? 'BASE' : String(rev)]);
        const changed = child(entry, 'commit')?.attrs.revision;
        const bytes = !local && changed && cache
            ? await cache.fetch(JSON.stringify([uuid(entry), file, changed]), load) : await load();
        files.push({ name, bytes });
    }
    requireSvn(files.some(f => f.name === 'grid.json'), 'Select an SVN project containing grid.json at its root.');
    return { path: prefix, properties: props, files };
}

export async function readWorkingCopy(folder, signal = AbortSignal.timeout(180000)) {
    folder = await fs.realpath(folder);
    const run = await client(signal);
    const entries = await inspectWorkingCopy(run, folder);
    const root = entries[0];
    const peg = revision(root.attrs.revision);
    const commit = child(root, 'commit');
    const data = await snapshot(run, entries, folder, peg, true);
    const again = await inspectWorkingCopy(run, folder);
    const fingerprint = nodes => nodes.map(n => [repoPath(n), uuid(n), n.attrs.revision, field(child(n, 'wc-info'), 'checksum')]).sort();
    requireSvn(JSON.stringify(fingerprint(entries)) === JSON.stringify(fingerprint(again)),
        'The SVN working copy changed. Retry when it is stable.');
    return { uuid: uuid(root), path: data.path, peg, snapshot: true, versions: [{
        ...data, revision: revision(commit.attrs.revision), author: field(commit, 'author'),
        date: field(commit, 'date'), message: 'SVN working copy snapshot', copies: []
    }] };
}

// URL is already approved by the host. File URLs are used only by disposable
// native tests. No renderer-provided local URL is admitted by the IPC handler.
export async function readSvnLog(url, signal = AbortSignal.timeout(180000), pinned = null, budget = null, invoke = execute, cache = svnReadCache()) {
    const run = await client(signal, invoke);
    const [root] = await run('info', url + '@' + (pinned ?? 'HEAD'));
    requireSvn(root?.attrs.kind === 'dir', 'Select a Grid project directory in SVN.');
    const peg = revision(root.attrs.revision);
    const target = url + '@' + peg;
    const entries = [];
    const pageSize = 64;
    for (let high = peg; high > 0;) {
        const page = await run('log', target, ['-v', '-r', high + ':1', '--limit', String(pageSize + 1)]);
        for (const entry of page.slice(0, pageSize)) {
            const number = revision(entry.attrs.revision);
            requireSvn(number <= high, 'SVN history pagination changed.');
            high = number - 1;
            entries.push(entry);
        }
        requireSvn(entries.length <= SVN_MAX_VERSIONS, 'Too many SVN versions. Try a working copy snapshot.');
        if (page.length <= pageSize) break;
    }
    requireSvn(entries.length, 'History unavailable. Check read access.');
    const versions = [];
    const seen = new WeakSet();
    let total = 0;
    let fileCount = 0;
    for (const entry of entries.reverse()) {
        const start = run.remaining();
        const rev = revision(entry.attrs.revision);
        const nodes = await run('info', target, ['-r', String(rev), '--depth', 'infinity']);
        const versionRoot = nodes[0];
        requireSvn(uuid(versionRoot) === uuid(root) && versionRoot.attrs.kind === 'dir'
            && field(child(versionRoot, 'repository'), 'root') === field(child(root, 'repository'), 'root'),
        'Repository identity changed during SVN history import.');
        const prefix = repoPath(versionRoot);
        const changes = child(entry, 'paths')?.children || [];
        const relevant = changes.filter(n => n.text === prefix || n.text.startsWith(prefix === '/' ? '/' : prefix + '/')
            || prefix.startsWith(n.text + '/'));
        requireSvn(relevant.length && field(entry, 'date'), 'Incomplete SVN log. Check repository read permissions.');
        const copies = relevant.filter(n => n.attrs['copyfrom-path']).map(n => ({
            path: n.text, from: n.attrs['copyfrom-path'], revision: revision(n.attrs['copyfrom-rev'])
        }));
        // Address the historical location through the original approved
        // repository, never through an arbitrary URL embedded in a log message.
        const historical = field(versionRoot, 'url');
        requireSvn(new URL(historical).origin === new URL(url).origin && new URL(historical).protocol === new URL(url).protocol,
            'The repository changed origin while following SVN history.');
        const data = await snapshot(run, nodes, historical, rev, false, cache);
        fileCount += data.files.length;
        for (const { bytes } of data.files) {
            if (seen.has(bytes)) continue;
            seen.add(bytes);
            total += bytes.length;
        }
        requireSvn(total <= 192 * MiB && fileCount <= SVN_MAX_FILE_ENTRIES, 'SVN history exceeds the import budget.');
        if (!versions.length && prefix !== '/') {
            requireSvn(relevant.some(n => ['A', 'R'].includes(n.attrs.action)
                && (n.text === prefix || prefix.startsWith(n.text + '/')) && !n.attrs['copyfrom-path']),
            'The beginning of this SVN path is unavailable. Check read access or import a snapshot.');
        }
        if (budget) {
            budget.latest = start - run.remaining();
            budget.fileCount = fileCount;
            budget.uniqueBytes = total;
            budget.remaining = run.remaining();
        }
        versions.push({ ...data, revision: rev, copies, author: field(entry, 'author'),
            message: field(entry, 'msg'), date: field(entry, 'date') });
    }
    requireSvn(versions.at(-1).revision === revision(child(root, 'commit').attrs.revision),
        'The latest SVN change is unavailable. Check repository access.');
    return { uuid: uuid(root), path: repoPath(root), peg, snapshot: false, versions };
}

export function registerSvnHistory({ ipcMain, auth, dialog, generation, home, dataDir }) {
    const active = new WeakMap();
    const caches = new WeakMap();
    ipcMain.handle('grid:svn-cancel', (event, id) => {
        const task = active.get(auth(event));
        if (task && task.id === id) task.controller.abort();
    });
    ipcMain.handle('grid:svn-read', async (event, id, remote) => {
        const win = auth(event);
        requireSvn(win && !active.has(win) && typeof id === 'string' && id.length <= 64, 'SVN import unavailable');
        const token = generation(win);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        const contents = win.webContents;
        const current = () => !win.isDestroyed() && generation(win) === token && !controller.signal.aborted;
        active.set(win, { id, controller });
        contents.once('did-start-loading', cancel);
        contents.once('destroyed', cancel);
        try {
            let source;
            if (remote !== null) {
                source = svnUrl(remote);
                const answer = await dialog.showMessageBox(win, {
                    type: 'question', buttons: ['Read history', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
                    message: 'Read this SVN repository over HTTPS?',
                    detail: source + '\n\nSubversion may use saved credentials. Grid will read visible versions, copy history and properties. Only allow a trusted repository.'
                });
                if (!current() || answer.response !== 0) return null;
            } else {
                const selected = await dialog.showOpenDialog(win, {
                    title: 'Read a clean Grid SVN working copy', buttonLabel: 'Review snapshot',
                    properties: ['openDirectory'], defaultPath: home
                });
                if (!current() || selected.canceled || !selected.filePaths.length) return null;
                source = await fs.realpath(selected.filePaths[0]);
                requireSvn(!folderRefusal(source, { home: await fs.realpath(home), dataDir: await fs.realpath(dataDir).catch(() => dataDir) }),
                    'Choose a project outside Grid data and system directories.');
            }
            if (!current()) return null;
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]);
            let session = caches.get(win);
            if (!session || session.generation !== token || session.url !== source) {
                session = { generation: token, url: source, cache: svnReadCache() };
                caches.set(win, session);
            }
            const result = await (remote === null ? readWorkingCopy(source, signal)
                : readSvnLog(source, signal, null, null, execute, session.cache));
            return current() ? result : null;
        } catch (error) {
            if (!current()) return null;
            throw new Error(error instanceof SvnError ? error.message : 'Could not finish reading this SVN project.');
        } finally {
            contents.removeListener('did-start-loading', cancel);
            contents.removeListener('destroyed', cancel);
            active.delete(win);
        }
    });
}
