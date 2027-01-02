// Only the native host creates working copies, chooses file paths and submits
// commits. The renderer supplies two structured Grid versions, never commands.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { readSvnManifest, SVN_MANIFEST, SVN_MAX_VERSIONS, SVN_MAX_FILE_ENTRIES } from '../shared/svn-project.js';
import { client, executable, readSvnLog, svnUrl } from './svn-history.js';

const execute = promisify(execFile);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const safeHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const check = (condition, message) => { if (!condition) throw new PublishError(message); };
class PublishError extends Error {}

function validate(request) {
    const { kind, head, revision, message, before, after, assets } = request;
    check(['world', 'prefab'].includes(kind) && safeHash(head) && Number.isSafeInteger(revision) && revision > 0
        && typeof message === 'string' && message.trim() && message.length <= 1000 && !/[\x00-\x1f\x7f]/.test(message)
        && Array.isArray(assets) && assets.length <= 5000, 'Invalid publication request');
    for (const value of [before, after]) {
        check(Array.isArray(value?.entities) && Array.isArray(value.components) && value.entities.length <= 5000
            && value.entities.every(e => typeof e?.id === 'string' && e.id && typeof e.type === 'string')
            && new Set(value.entities.map(e => e.id)).size === value.entities.length, 'Invalid Grid records');
        if (kind === 'prefab') check(value.entities.length === 1 && value.entities[0].type === 'prefab:definition'
            && value.entities[0].id === value.entities[0].data?.id, 'Invalid Prefab');
    }
}

function projectChanges(request, version) {
    const { before, after, kind } = request;
    const files = new Map(version.files.map(f => [f.name, f.bytes]));
    const read = name => JSON.parse(Buffer.from(files.get(name)).toString('utf8'));
    const marker = read('grid.json');
    check(marker.kind === kind && marker.format === 'grid-history' && marker.version === 1, 'The SVN project kind changed');
    const infoName = kind + '.json';
    const info = read(infoName);
    const metadata = value => ({ components: value.components,
        layerInfo: value.layerInfo ? { name: value.layerInfo.name ?? null, spaceId: value.layerInfo.spaceId ?? null } : null });
    const entity = value => {
        const copy = structuredClone(value);
        if (kind === 'prefab') delete copy.data.authorPublicKey;
        return copy;
    };
    const stale = 'The SVN project differs from the approved base. Pull and review first.';
    check(isDeepStrictEqual(metadata(info), metadata(before)), stale);
    const changes = new Map();
    if (!isDeepStrictEqual(metadata(before), metadata(after))) {
        changes.set(infoName, json({ ...info, ...metadata(after) }));
    }
    const paths = new Map();
    const attachments = new Map();
    for (const [name, bytes] of files) {
        if (name.startsWith('objects/')) {
            const value = read(name);
            check(!paths.has(value.id), 'Duplicate SVN object ID');
            paths.set(value.id, name);
        }
        if (name.startsWith('assets/')) attachments.set(name.slice(7, 71), bytes);
    }
    check(paths.size === before.entities.length, stale);
    const next = new Map(after.entities.map(e => [e.id, e]));
    for (const old of before.entities) {
        const name = paths.get(old.id);
        check(name && isDeepStrictEqual(entity(read(name)), entity(old)), stale);
        const updated = next.get(old.id);
        if (!updated) changes.set(name, null);
        else if (!isDeepStrictEqual(entity(old), entity(updated))) changes.set(name, json(entity(updated)));
    }
    for (const item of next.values()) {
        if (paths.has(item.id)) continue;
        const name = 'objects/id-' + sha(item.id) + '.json';
        check(!files.has(name), 'The new object path is occupied');
        changes.set(name, json(entity(item)));
    }
    for (const { hash, bytes } of request.assets) {
        check(safeHash(hash) && bytes instanceof Uint8Array && sha(bytes) === hash, 'Attachment identity mismatch');
        if (attachments.has(hash)) check(sha(attachments.get(hash)) === hash, 'Resolve the conflicting SVN attachment first.');
        else changes.set('assets/' + hash, Buffer.from(bytes));
    }
    if (files.has(SVN_MANIFEST)) readSvnManifest(files.get(SVN_MANIFEST));
    const portable = json({ format: 'grid-svn', version: 1, base: request.revision,
        commits: request.commits ?? [request.head] });
    check(readSvnManifest(portable).commits.at(-1) === request.head, 'Incorrect publication head');
    changes.set(SVN_MANIFEST, portable);
    let total = 0;
    for (const [name, bytes] of changes) {
        check(name === SVN_MANIFEST || /^(?:world\.json|prefab\.json|objects\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_~-]+\.json|assets\/[a-f0-9]{64})$/.test(name),
            'Use portable Grid paths before publishing.');
        const props = version.properties.filter(p => p.path === name);
        const eol = props.find(p => p.name === 'svn:eol-style')?.value;
        if (eol && bytes) {
            const ending = { CRLF: '\r\n', CR: '\r', LF: '\n', native: os.EOL }[eol];
            check(typeof ending === 'string', 'Unknown SVN line ending policy.');
            changes.set(name, Buffer.from(bytes.toString('utf8').replaceAll('\n', ending)));
        }
        if (bytes && props.some(p => p.name === 'svn:keywords')) {
            check(!/\$[A-Za-z][\w-]*:[^$\r\n]*\$/.test(bytes.toString('utf8')),
                'Expanded SVN keywords must be resolved in SVN first.');
        }
        total += changes.get(name)?.length || 0;
        check((changes.get(name)?.length || 0) <= 50 * 1024 * 1024 && total <= 128 * 1024 * 1024, 'Publication exceeds the size limit');
        check(!version.properties.some(p => p.path === name && (bytes === null
            || ['svn:special', 'svn:needs-lock'].includes(p.name))),
        'A property or lock needs review in an SVN client before this file can change.');
    }
    check(changes.size && changes.size <= 100, 'Publish between 1 and 100 changed files at a time.');
    return { changes, files };
}

async function command(cwd, signal, ...args) {
    return execute(await executable(), ['--non-interactive', '--no-auth-cache', ...args],
        { cwd, signal, windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024,
            env: { ...process.env, LC_ALL: process.platform === 'linux' ? 'C.UTF-8' : 'en_US.UTF-8' } });
}

async function verifyTip(run, url, request) {
    const [root] = await run('info', url + '@HEAD');
    const field = (node, name) => node?.children.find(c => c.name === name);
    check(field(field(root, 'repository'), 'uuid')?.text === request.uuid
        && decodeURIComponent(field(root, 'relative-url')?.text.slice(1)) === request.path
        && Number(field(root, 'commit')?.attrs.revision) === request.revision,
    'SVN has changed since the accepted base. Pull and review the incoming version.');
}

async function checkLocks(run, url, manifest) {
    // The unpegged URL asks for current locks, not historical ones. Tokens
    // stay in the host and are never acquired, released or stolen by Grid.
    for (const item of manifest) {
        if (item.action !== 'modify' && item.action !== 'delete') continue;
        const [entry] = await run('info', url + '/' + item.name);
        check(entry && !entry.children.some(child => child.name === 'lock'),
            'An affected file is locked. Ask the lock holder to finish before publishing.');
    }
}

async function stage(folder, url, request, version, signal) {
    const { changes, files } = projectChanges(request, version);
    const run = (...args) => command(folder, signal, ...args);
    const base = String(request.revision);
    // Sparse checkout avoids materializing unrelated files and external URLs.
    await run('checkout', '--ignore-externals', '--depth', 'empty', '-r', base, '--', url + '@' + base, '.');
    const directories = new Set();
    const manifest = [];
    for (const [name, bytes] of changes) {
        const parts = name.split('/');
        for (let i = 1; i < parts.length; i++) {
            const dir = parts.slice(0, i).join('/');
            if (directories.has(dir)) continue;
            await run('update', '--ignore-externals', '--depth', 'empty', '-r', base, '--', dir);
            const stat = await fs.lstat(path.join(folder, dir)).catch(() => null);
            if (!stat) {
                await run('mkdir', '--', dir);
                manifest.push({ action: 'add directory', name: dir });
            } else check(stat.isDirectory() && !stat.isSymbolicLink(), 'Unsafe directory in staging');
            directories.add(dir);
        }
        const file = path.join(folder, name);
        if (files.has(name)) {
            await run('update', '--ignore-externals', '--depth', 'empty', '-r', base, '--', name);
            check((await fs.lstat(file)).isFile(), 'Unsafe file in staging');
            const translated = version.properties.some(p => p.path === name && p.name === 'svn:keywords');
            const pristine = translated ? (await execute(await executable(),
                ['cat', '--ignore-keywords', '-r', 'BASE', '--', name],
                { cwd: folder, signal, encoding: 'buffer', timeout: 30000, maxBuffer: 50 * 1024 * 1024 })).stdout
                : await fs.readFile(file);
            check(sha(pristine) === sha(files.get(name)),
                'Unexpected working copy translation. Review it in SVN.');
        }
        if (bytes === null) await run('delete', '--', name);
        else {
            await fs.writeFile(file, bytes, { flag: files.has(name) ? 'w' : 'wx' });
            if (!files.has(name)) await run('add', '--no-auto-props', '--', name);
        }
        manifest.push({ name, action: bytes === null ? 'delete' : files.has(name) ? 'modify' : 'add',
            digest: bytes && sha(bytes), size: bytes?.length || 0 });
    }
    return manifest;
}

// Verify the sparse checkout again after the native confirmation. The
// revision must contain precisely the paths and bytes shown in the preview.
async function inspectStage(folder, manifest, run) {
    const expected = new Map(manifest.map(item => [item.name, item]));
    const statuses = await run('status', folder + '@', ['--ignore-externals', '--no-ignore']);
    for (const target of statuses) {
        for (const entry of target.children) {
            const name = path.relative(folder, entry.attrs.path).split(path.sep).join('/');
            const status = entry.children.find(child => child.name === 'wc-status')?.attrs;
            const item = expected.get(name);
            check(item && status && (item.action === 'add' || status.props !== 'modified')
                && !status.switched && !status['tree-conflicted']
                && status.item === ({ add: 'added', 'add directory': 'added', modify: 'modified', delete: 'deleted' })[item.action],
            'The staging checkout changed. Prepare a new preview.');
            if (item.digest) {
                const file = path.join(folder, name);
                check((await fs.lstat(file)).isFile() && sha(await fs.readFile(file)) === item.digest,
                    'Staged content differs from the approved version.');
            }
            expected.delete(name);
        }
    }
    check(expected.size === 0, 'Staging omitted part of the approved change.');
    const properties = [];
    const added = new Set(manifest.filter(item => item.action.startsWith('add')).map(item => item.name));
    for (const target of await run('proplist', folder + '@', ['-v', '-R'])) {
        const name = path.relative(folder, target.attrs.path).split(path.sep).join('/');
        for (const prop of target.children) {
            if (added.has(name)) {
                check(prop.attrs.name === 'svn:mime-type' && /^[a-zA-Z0-9.+/-]+$/.test(prop.text),
                    'Unexpected property on a new file. Review it in SVN.');
                properties.push(name + ' · ' + prop.attrs.name + ' = ' + prop.text);
            }
        }
    }
    return properties.sort();
}

// SVN commits only guard affected files. Another writer can change an
// unrelated project file between the tip check and the transaction.
function projectDigest(version, changes = [], additions = []) {
    const files = new Map(version.files.map(file => [file.name, sha(file.bytes)]));
    for (const item of changes) {
        if (item.action === 'delete') files.delete(item.name);
        else if (item.digest) files.set(item.name, item.digest);
    }
    const props = version.properties.map(p => [p.path, p.name, p.encoding, p.value]);
    for (const line of additions) {
        const [file, property] = line.split(' · ');
        const [name, value] = property.split(' = ');
        props.push([file, name, 'text', value]);
    }
    return sha(JSON.stringify([Array.from(files).sort(), props.sort()]));
}

async function reconcile(url, journal, signal) {
    const history = await readSvnLog(url, signal);
    const matches = history.versions.filter(v => v.message === journal.log && v.revision > journal.base);
    check(history.uuid === journal.uuid && history.path === journal.path && matches.length === 1,
        'SVN outcome uncertain. Check the server log for ' + journal.operation + '. No duplicate commit was sent.');
    const version = matches[0];
    const prior = history.versions[history.versions.indexOf(version) - 1];
    check(prior?.revision === journal.base && journal.expected &&
        projectDigest(version) === journal.expected,
    'SVN accepted r' + version.revision + ' but the project changed. Pull for review before publishing again.');
    const files = new Map(version.files.map(f => [f.name, f.bytes]));
    for (const change of journal.manifest) {
        if (change.action === 'add directory') continue;
        check(change.digest ? files.has(change.name) && sha(files.get(change.name)) === change.digest : !files.has(change.name),
            'SVN committed content differs from the approved change. Review the server before continuing.');
    }
    if (journal.properties) {
        const added = new Set(journal.manifest.filter(item => item.action.startsWith('add')).map(item => item.name));
        const actual = version.properties.filter(prop => added.has(prop.path))
            .map(prop => prop.path + ' · ' + prop.name + ' = ' + prop.value).sort();
        check(isDeepStrictEqual(actual, journal.properties), 'Committed properties differ from the approved change.');
    }
    history.versions = history.versions.slice(0, history.versions.indexOf(version) + 1);
    history.peg = version.revision;
    return { history, operation: journal.operation, revision: version.revision };
}

const submitting = new Set();
const journalFile = (dir, uuid, project, base) =>
    path.join(dir, sha(JSON.stringify([uuid, project, base])) + '.json');

// All modifying operations go through the same expiring, window-bound
// approval token as publication. A URL lock is never broken with --force.
export async function prepareSvnAction(request, journalDir, signal = AbortSignal.timeout(180000)) {
    const { action, url, uuid, path: project, revision, target } = request;
    const run = await client(signal);
    const field = (node, key) => node?.children.find(item => item.name === key);
    const [root] = await run('info', url + '@HEAD');
    const repo = field(root, 'repository');
    check(field(repo, 'uuid')?.text === uuid && decodeURIComponent(field(root, 'relative-url')?.text.slice(1)) === project
        && root?.attrs.kind === 'dir' && Number.isSafeInteger(revision) && revision > 0, 'Check the SVN project URL.');
    const tip = Number(field(root, 'commit')?.attrs.revision);
    const summary = url + '\nAccepted r' + revision + ' · server r' + tip;
    const plan = (label, preview, submit) => ({ label, preview: summary + '\n' + preview, submit, dispose: async () => {} });
    const record = journalFile(journalDir, uuid, project, revision);
    const raw = await fs.readFile(record, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (action === 'status') {
        const state = tip === revision ? 'Server revision matches the accepted base.' : 'Pull and review changes.';
        const pending = raw === undefined ? '' : '\nA publication record exists. Use Review publication.';
        return plan('Close', state + pending, async () => ({ message: state + pending }));
    }
    if (action === 'recover') {
        check(raw !== undefined, 'No publication is pending at this base.');
        check(!submitting.has(record), 'A submission is still running.');
        const journal = JSON.parse(raw);
        check(journal.destination === sha(url) && journal.uuid === uuid && journal.path === project
            && journal.base === revision, 'Use the original destination to check this submission.');
        if (tip !== revision) {
            const result = await reconcile(url, journal, signal);
            const message = 'Verified r' + result.revision + '. Resume Publish with the same versions to save the local receipt, or pull for review.';
            return plan('Close', message, async () => ({ message }));
        }
        // A dropped connection can leave a transaction running. Only an
        // explicit user decision after independent confirmation can retire it.
        return plan('Archive attempt', 'Operation ' + journal.operation + '\n' + journal.log +
            '\nNo new project revision is visible. Confirm with the server administrator that this attempt ended without committing before archiving. This permits a new manual submission.', async current => {
            await verifyTip(run, url, request);
            const latest = await fs.readFile(record, 'utf8');
            check(current() && !submitting.has(record) && latest === raw && !signal.aborted, 'Review the current publication again.');
            await fs.rename(record, record + '.' + randomUUID() + '.archived');
            return { message: 'Attempt archived. Nothing was submitted.' };
        });
    }
    check(tip === revision, 'Pull the latest SVN revision before continuing.');
    check(typeof target === 'string' && target.length <= 512 && target.split('/').every(part =>
        /^[a-zA-Z0-9_-][a-zA-Z0-9._~-]*$/.test(part)), 'Choose a portable relative SVN path.');
    if (action === 'branch') {
        const base = field(repo, 'root')?.text;
        check(base && new URL(base).origin === new URL(url).origin && !new URL(base).username
            && !new URL(base).password && url.startsWith(base + '/'), 'Repository origin changed.');
        const destination = base + '/' + target;
        check(!destination.startsWith(url + '/') && destination !== url, 'Choose a separate branch path.');
        const message = 'Copy ' + project + ' at r' + revision + ' to /' + target;
        return plan('Create branch', message + '\n' + destination + '\nThis creates a permanent repository revision.', async current => {
            await verifyTip(run, url, request);
            const tool = path.join(path.dirname(await executable()), process.platform === 'win32' ? 'svnmucc.exe' : 'svnmucc');
            check(await fs.stat(tool).then(info => info.isFile(), () => false), 'Install svnmucc alongside SVN to create branches.');
            check(current() && !signal.aborted, 'Branch creation cancelled.');
            // svnmucc cp fails if the destination exists. svn copy could
            // instead silently create a child under the existing directory.
            await execute(tool, ['--non-interactive', '--no-auth-cache', '-r', root.attrs.revision,
                '-m', message, 'cp', String(revision), url, destination], { signal, timeout: 60000, windowsHide: true });
            const [copy] = await run('info', destination + '@HEAD');
            check(field(field(copy, 'repository'), 'uuid')?.text === uuid && copy.attrs.kind === 'dir',
                'Verify branch creation with SVN.');
            return { message: 'Created ' + destination + '. Open that URL separately to review it.' };
        });
    }
    check(['lock', 'unlock'].includes(action) && /^(?:world\.json|prefab\.json|objects\/.+\.json|assets\/[a-f0-9]{64})$/.test(target),
        'Choose a versioned Grid file.');
    const file = url + '/' + target;
    const inspect = async () => {
        const [entry] = await run('info', file);
        check(entry?.attrs.kind === 'file' && field(field(entry, 'repository'), 'uuid')?.text === uuid, 'File unavailable.');
        return field(entry, 'lock');
    };
    const previous = await inspect();
    check(Boolean(previous) === (action === 'unlock'), previous ? 'This file is already locked.' : 'No lock found.');
    const verb = previous ? 'Release lock' : 'Lock file';
    return plan(verb, file + (previous ? '\nOwner: ' + field(previous, 'owner')?.text :
        '\nRelease this reservation before publishing from a separate checkout.'), async current => {
        await verifyTip(run, url, request);
        check(isDeepStrictEqual(previous, await inspect()) && current() && !signal.aborted, 'Lock changed. Check it again.');
        await command(os.tmpdir(), signal, action, '--', file);
        check(Boolean(await inspect()) === (action === 'lock'), 'Check the lock state in SVN.');
        return { message: action === 'lock' ? 'SVN file locked.' : 'SVN lock released.' };
    });
}

function describeChanges(before, after) {
    const lines = [];
    let visited = 0;
    const show = item => item === undefined ? '(absent)' : JSON.stringify(item).slice(0, 120);
    const visit = (a, b, name) => {
        if (++visited > 12000 || lines.length >= 24 || a === b) return;
        if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
            for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
                visit(a[key], b[key], name + '.' + key);
                if (visited > 12000 || lines.length >= 24) break;
            }
        } else lines.push(name + '   ' + show(a) + ' → ' + show(b));
    };
    const keyed = ({ entities, components, layerInfo }) => ({
        objects: Object.fromEntries(entities.map(item => [item.id, item])), components, layerInfo
    });
    visit(keyed(before), keyed(after), 'Grid');
    if (visited > 12000 || lines.length >= 24) lines.push('Summary truncated. Review the full version in History.');
    return lines;
}

// Fail closed across crashes. The exclusive record is synced before invoking
// svn commit. Even a lost response may mean the server accepted the change.
export async function preparePublication(request, journalDir, signal = AbortSignal.timeout(180000)) {
    validate(request);
    const { url, head, revision: base, uuid, path: project } = request;
    await fs.mkdir(journalDir, { recursive: true, mode: 0o700 });
    const journalPath = journalFile(journalDir, uuid, project, base);
    const prior = await fs.readFile(journalPath, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (prior !== undefined) {
        const journal = JSON.parse(prior);
        check(journal.head === head && journal.destination === sha(url), 'An earlier publication needs reconciliation. Pull before retrying.');
        return { recovery: true, preview: 'Check the outcome of ' + journal.operation + ' without sending another commit.',
            submit: () => reconcile(url, journal, signal), dispose: async () => {} };
    }
    const run = await client(signal);
    await verifyTip(run, url, request);
    const budget = {};
    const history = await readSvnLog(url, signal, null, budget);
    check(history.uuid === uuid && history.path === project && history.versions.at(-1).revision === base,
        'The repository changed while reading it.');
    check(history.versions.length < SVN_MAX_VERSIONS, 'This project would exceed the SVN history reader limit.');
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-svn-stage-'));
    const dispose = () => fs.rm(folder, { recursive: true, force: true, maxRetries: 3 });
    try {
        const manifest = await stage(folder, url, request, history.versions.at(-1), signal);
        // A pull reads the entire path history plus the next complete snapshot.
        // Estimate it from the previous read, reserving space for new XML metadata.
        const sizes = new Map(history.versions.at(-1).files.map(file => [file.name, file.bytes.length]));
        let projected = budget.latest + 1024 * 1024;
        let addedBytes = 0;
        for (const item of manifest) {
            if (item.action === 'add directory') continue;
            addedBytes += item.size;
            projected += item.size - (sizes.get(item.name) || 0);
            if (item.action === 'delete') sizes.delete(item.name);
            else sizes.set(item.name, item.size);
        }
        check(sizes.size <= 5000 && projected <= budget.remaining && budget.uniqueBytes + addedBytes <= 192 * 1024 * 1024
            && budget.fileCount + sizes.size <= SVN_MAX_FILE_ENTRIES, 'The new snapshot would exceed the SVN read budget.');
        await checkLocks(run, url, manifest);
        const properties = await inspectStage(folder, manifest, run);
        const operation = randomUUID();
        const log = request.message.trim() + '\n\nGrid-Operation: ' + operation + '\nGrid-Version: ' + head;
        const journal = { operation, head, base, uuid, path: project, destination: sha(url), manifest, properties, log,
            expected: projectDigest(history.versions.at(-1), manifest, properties) };
        const preview = [url, 'Base r' + base, ...manifest.map(item =>
            item.action + ' ' + item.name + (item.digest ? ' (' + item.size + ' bytes)' : '')),
        'Grid versions in .grid-svn.json:', ...(request.commits ?? [head]),
        ...describeChanges(request.before, request.after),
        ...properties, 'Existing file properties are preserved. No externals are included.', '', log].join('\n');
        return { preview, dispose, async submit(current = () => true) {
            check(isDeepStrictEqual(properties, await inspectStage(folder, manifest, run)),
                'The staging properties changed. Prepare a new preview.');
            await verifyTip(run, url, request);
            await checkLocks(run, url, manifest);
            check(current(), 'Publication cancelled');
            check(!submitting.has(journalPath), 'Another submission is in progress.');
            submitting.add(journalPath);
            try {
                const temp = journalPath + '.' + operation + '.tmp';
                try {
                    const handle = await fs.open(temp, 'wx', 0o600);
                    try {
                        await handle.writeFile(JSON.stringify(journal));
                        await handle.sync();
                    } finally { await handle.close(); }
                    // Install a complete record without replacing another publisher's journal.
                    await fs.link(temp, journalPath);
                } finally { await fs.rm(temp, { force: true }); }
                if (!current() || signal.aborted) {
                    await fs.unlink(journalPath);
                    throw new PublishError('Publication cancelled');
                }
                try {
                    await command(folder, signal, 'commit', '--depth', 'infinity', '-m', log, '--', '.');
                } catch (error) {
                    // Explicit pre-commit rejection cannot have assigned a revision.
                    if (/E165001:/.test(error.stderr || '')) {
                        await fs.unlink(journalPath);
                        throw new PublishError('The server rejected this change before committing.');
                    }
                }
                return await reconcile(url, journal, signal);
            } finally { submitting.delete(journalPath); }
        } };
    } catch (error) {
        await dispose();
        throw error;
    }
}

export function registerSvnPublish({ ipcMain, dialog, auth, generation, journalDir }) {
    const active = new WeakMap();
    const sanitized = error => new Error(error instanceof PublishError ? error.message
        : 'SVN could not verify the operation. Check the server history before retrying.');
    ipcMain.handle('grid:svn-prepare', async (event, request) => {
        const win = auth(event);
        check(win && !active.has(win), 'SVN publication unavailable');
        const url = svnUrl(request?.url);
        const contents = win.webContents;
        const start = generation(win);
        const controller = new AbortController();
        const token = randomUUID();
        const task = { token, submitted: false };
        const current = () => active.get(win) === task && !win.isDestroyed() && generation(win) === start
            && !controller.signal.aborted;
        const cancel = () => { void task.close(); };
        const timer = setTimeout(cancel, 180000);
        task.close = async () => {
            clearTimeout(timer);
            contents.removeListener('did-start-loading', cancel);
            contents.removeListener('destroyed', cancel);
            controller.abort();
            if (active.get(win) === task) active.delete(win);
            await task.plan?.dispose();
        };
        task.current = current;
        active.set(win, task);
        contents.once('did-start-loading', cancel);
        contents.once('destroyed', cancel);
        const confirm = async (message, detail, label) => current() && (await dialog.showMessageBox(win, {
            message, detail, type: 'warning', buttons: [label, 'Cancel'], cancelId: 1, defaultId: 1, noLink: true
        })).response === 0 && current();
        try {
            if (!await confirm(request.action ? 'Review this SVN project?' : 'Prepare this SVN change?', url + '\nOnly use a trusted server. SVN may use saved credentials.', 'Read project')) return null;
            task.plan = await (request.action ? prepareSvnAction : preparePublication)({ ...request, url }, journalDir, controller.signal);
            if (!await confirm('Review the SVN operation', task.plan.preview,
                task.plan.label || (task.plan.recovery ? 'Verify only' : 'Publish revision'))) return null;
            task.ready = true;
            return { token };
        } catch (error) {
            throw sanitized(error);
        } finally {
            if (!task.ready) await task.close();
        }
    });
    ipcMain.handle('grid:svn-finish', async (event, token) => {
        const task = active.get(auth(event));
        check(task?.ready && task.token === token && !task.submitted && task.current(), 'SVN approval expired');
        task.submitted = true;
        try { return await task.plan.submit(task.current); }
        catch (error) { throw sanitized(error); }
        finally { await task.close(); }
    });
    ipcMain.handle('grid:svn-abandon', async (event, token) => {
        const task = active.get(auth(event));
        if (task && task.token === token && !task.submitted) await task.close();
    });
}
