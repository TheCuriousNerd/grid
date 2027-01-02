import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { readWorkingCopy, readSvnLog, registerSvnHistory, svnUrl } from '../electron/svn-history.js';
import { historyService } from '../src/modules/core/history/HistoryService.js';
import { importHistoryBackup } from '../src/modules/core/ui/HistoryBackup.js';
import { EventEmitter } from 'node:events';

const available = ['svn', 'svnadmin'].every(tool => spawnSync(tool, ['--version', '--quiet']).status === 0);
const real = { skip: !available && 'Install the SVN client and svnadmin for integration tests' };
const asFile = (name, data) => ({ name, bytes: Buffer.from(JSON.stringify(data)) });
function project(name = 'Lamp') {
    return [
        asFile('grid.json', { format: 'grid-history', version: 1, kind: 'world' }),
        asFile('world.json', { components: [], layerInfo: { name: 'Workshop' } }),
        asFile('objects/1a/lamp.json', { id: 'lamp', type: 'core:cube', data: { name } })
    ];
}
function source(files = project()) {
    return { uuid: 'f62047c0-7947-4e65-98cf-acacc267ad89', path: '/trunk', peg: 3, snapshot: true,
        versions: [{ path: '/trunk', revision: 2, author: 'Visitor', date: '2025-01-01T00:00:00Z',
            message: 'First', copies: [], properties: [], files }] };
}
async function open(documents = new Map(), blobs = new Map()) {
    const storage = {
        async readFileResult(key) { return { ok: true, content: structuredClone(documents.get(key) ?? null) }; },
        async saveFile(key, value) { documents.set(key, structuredClone(value)); return true; },
        async hasBlob(hash) { return blobs.has(hash); },
        async saveBlob(hash, bytes) { blobs.set(hash, bytes); return true; },
        async loadBlob(hash) { return blobs.get(hash); }
    };
    const grid = { modules: { get: id => id === 'core.storage' ? { api: storage } : null } };
    const store = historyService.open(grid);
    assert.ok(await store.load());
    return { store, storage, documents, blobs, reopen: () => open(documents, blobs) };
}

function fixture(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'grid-svn-test-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const repo = path.join(root, 'repo');
    const url = pathToFileURL(repo).href;
    const wc = path.join(root, 'wc');
    const svn = (...args) => execFileSync('svn', ['--non-interactive', ...args], { cwd: root, encoding: 'utf8' });
    execFileSync('svnadmin', ['create', repo]);
    fs.mkdirSync(path.join(root, 'project', 'objects', '1a'), { recursive: true });
    for (const file of project()) fs.writeFileSync(path.join(root, 'project', file.name), file.bytes);
    svn('import', 'project', url + '/trunk', '-m', 'Add lamp');
    svn('co', url + '/trunk', wc);
    return { root, wc, repo, url, svn };
}

test('offline snapshot excludes unversioned files and rejects dirty, mixed, sparse and switched sources', real, async t => {
    const { wc, repo, url, svn } = fixture(t);
    fs.writeFileSync(path.join(wc, 'objects', 'secret.json'), 'untracked');
    const before = svn('status', wc);
    fs.renameSync(repo, repo + '.offline');
    const input = await readWorkingCopy(wc);
    assert.equal(input.snapshot, true);
    assert.equal(input.versions[0].files.length, 3);
    assert.equal(svn('status', wc), before);
    fs.renameSync(repo + '.offline', repo);
    const file = path.join(wc, 'objects', '1a', 'lamp.json');
    fs.writeFileSync(file, project('Desk')[2].bytes);
    await assert.rejects(readWorkingCopy(wc), /clean SVN/);
    svn('ci', wc, '-m', 'Rename');
    await assert.rejects(readWorkingCopy(wc), /single-revision/);
    svn('up', wc, '--set-depth', 'files', '--force');
    await assert.rejects(readWorkingCopy(wc), /complete|clean/);
    svn('up', wc, '--set-depth', 'infinity');
    svn('cp', url + '/trunk', url + '/other', '-m', 'Copy');
    svn('switch', url + '/other/objects', path.join(wc, 'objects'));
    await assert.rejects(readWorkingCopy(wc), /clean|Switched/);
});

test('history follows a copy, pins operative paths, skips unrelated revisions and survives reload', real, async t => {
    const { wc, url, svn } = fixture(t);
    svn('propset', 'custom:test', 'A & B', wc);
    svn('ci', wc, '-m', 'Set property');
    svn('cp', url + '/trunk', url + '/branch', '-m', 'Copy');
    svn('mkdir', url + '/elsewhere', '-m', 'Unrelated');
    const read = () => readSvnLog(url + '/branch');
    const input = await read();
    assert.equal(input.peg, 4);
    assert.deepEqual(input.versions.map(v => [v.path, v.revision]), [['/trunk', 1], ['/trunk', 2], ['/branch', 3]]);
    assert.equal(input.versions[1].properties[0].value, 'A & B');
    assert.equal(input.versions[2].copies[0].from, '/trunk');
    const local = await open();
    const result = await local.store.importSvn(input);
    assert.equal(local.store.getLayerRefs(0), null);
    assert.equal((await local.store.readCommit(result.head)).authorPublicKey, null);
    assert.equal(local.store.getCommitSignature(result.head), null);
    const { store } = await local.reopen();
    assert.equal(store.listIncoming()[0].svn.peg, 4);
    assert.equal((await store.importSvn(await read())).head, result.head);
    assert.equal(store.listIncoming().length, 1);
    await store.adoptHistory(0, { commit: result.head, importId: result.importId, restored: true });
    await store.discardIncoming(result.head, result.importId);
    assert.equal((await store.listCommits(0)).length, 3);
    svn('mkdir', url + '/unrelated', '-m', 'Nothing changed here');
    assert.equal((await store.importSvn(await read())).unchanged, true);
    assert.equal(store.refs.extra.svnSources[0].peg, 5);
    assert.equal(store.listIncoming().length, 0);
    svn('switch', url + '/branch', wc);
    fs.writeFileSync(path.join(wc, 'objects', '1a', 'lamp.json'), project('Shelf')[2].bytes);
    svn('ci', wc, '-m', 'Shelf');
    const next = await store.importSvn(await read());
    assert.equal(next.commits.length, 4);
    assert.equal((await store.readCommit(next.head)).parents[0], result.head);
    assert.equal((await store.materialize(next.head)).snapshot.entities[0].data.name, 'Shelf');
    assert.equal((await store.importSvn(await read())).head, next.head);
    assert.equal(store.listIncoming().length, 1);
    assert.ok((await store.exportRepository(0)).bytes.length);
});

test('review, cancellation and invalid documents leave no installed history', async () => {
    const { store, documents, blobs } = await open();
    assert.equal(await store.importSvn(source(), { review: async () => false }), null);
    await assert.rejects(store.importSvn(source(), { signal: AbortSignal.abort() }), /abort/i);
    await assert.rejects(store.importSvn(source(project().slice(1))), /grid.json/);
    await assert.rejects(store.importSvn(source([...project(), asFile('objects/other.json', { id: 'lamp', type: 'cube' })])), /duplicate/);
    assert.equal(documents.size + blobs.size, 0);
    assert.deepEqual(store.listIncoming(), []);
});

test('only approved HTTPS connections reach the native reader', async () => {
    for (const url of ['file:///tmp/test', 'svn+ssh://server/path', 'http://server', 'https://user:secret@server/a', 'https://server/path?q=s']) {
        assert.throws(() => svnUrl(url), /HTTPS/);
    }
    const handlers = {};
    const win = { webContents: new EventEmitter(), isDestroyed: () => false };
    let prompts = 0;
    registerSvnHistory({ ipcMain: { handle: (key, fn) => { handlers[key] = fn; } }, auth: e => e.win,
        generation: () => 1, dialog: { showMessageBox: async () => { prompts++; return { response: 1 }; } } });
    await assert.rejects(handlers['grid:svn-read']({}, 'test', 'https://example.org/project'), /unavailable/);
    assert.equal(await handlers['grid:svn-read']({ win }, 'test', 'https://example.org/project'), null);
    assert.equal(prompts, 1);
    assert.equal(win.webContents.listenerCount('destroyed'), 0);
});

test('desktop import previews a snapshot and makes a single pending proposal', async t => {
    const { store } = await open();
    const desktop = globalThis.gridDesktop;
    t.after(() => { if (desktop) globalThis.gridDesktop = desktop; else delete globalThis.gridDesktop; });
    globalThis.gridDesktop = { readSvnHistory: async (id, url) => { assert.equal(url, null); return source(); } };
    const questions = [];
    const grid = { modules: { get: () => ({ api: { confirm: options => {
        questions.push(options);
        return options.pickOne ? ['local'] : true;
    } } }) } };
    const result = await importHistoryBackup(grid, new AbortController().signal, 'svn',
        (_, options) => store.importSvn(options.svn, options));
    assert.match(questions[1].message, /Lamp/);
    assert.equal(store.listIncoming()[0].head, result.head);
});

test('reusing a deleted SVN path starts a new lineage without erasing the first', real, async t => {
    const { url, svn } = fixture(t);
    const { store } = await open();
    const original = await store.importSvn(await readSvnLog(url + '/trunk'));
    svn('rm', url + '/trunk', '-m', 'Delete');
    svn('import', 'project', url + '/trunk', '-m', 'New project at old path');
    const fresh = await store.importSvn(await readSvnLog(url + '/trunk'));
    assert.notEqual(fresh.head, original.head);
    assert.deepEqual((await store.readCommit(fresh.head)).parents, []);
    assert.equal(store.listIncoming().length, 2);
    assert.equal((await store.readCommit(original.head)).source.revision, 1);
});

test('failed index writes preserve the previous cursor and pending refs', async () => {
    const { store, storage } = await open();
    const first = await store.importSvn(source());
    const second = source(project('Desk'));
    second.peg = 4;
    second.versions[0].revision = 4;
    const save = storage.saveFile;
    storage.saveFile = async () => { throw new Error('out of space'); };
    await assert.rejects(store.importSvn(second), /out of space/);
    assert.deepEqual(store.listIncoming().map(entry => entry.head), [first.head]);
    assert.equal(store.refs.extra.svnSources[0].peg, 3);
    storage.saveFile = save;
    assert.notEqual((await store.importSvn(second)).head, first.head);
});

test('asset bytes must match referenced hashes and survive only while reachable', async () => {
    const { store, blobs, reopen } = await open();
    const { createHash } = await import('node:crypto');
    const bytes = Buffer.from('verified');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const files = project();
    files[2] = asFile('objects/1a/lamp.json', { id: 'lamp', type: 'core:cube', data: { hash } });
    files.push({ name: 'assets/' + hash, bytes: Buffer.from('different') });
    const missing = await store.importSvn(source(files));
    assert.deepEqual(missing.missingAssets, [hash]);
    assert.ok(!blobs.has(hash));
    files[3].bytes = bytes;
    const complete = await store.importSvn(source(files));
    assert.equal(complete.head, missing.head);
    assert.deepEqual(complete.missingAssets, []);
    assert.ok(blobs.has(hash));
    const loaded = (await reopen()).store;
    assert.ok(loaded.collectForGC(new Set()).has(hash));
    await loaded.discardIncoming(complete.head, complete.importId);
    assert.ok(!loaded.collectForGC(new Set()).has(hash));
});

test('an inaccessible ancestor cannot silently replace the approved path history', async () => {
    const { store } = await open();
    const input = source();
    input.snapshot = false;
    input.versions.unshift({ ...input.versions[0], revision: 1, files: project('old') });
    const previous = await store.importSvn(input);
    input.versions.shift();
    await assert.rejects(store.importSvn(input), /SVN history changed/);
    assert.equal(store.listIncoming()[0].head, previous.head);
});

import { preparePublication } from '../electron/svn-publish.js';
import { mergeSvnFields } from '../src/modules/core/history/SvnMerge.js';

test('SVN field merge combines independent edits and requires explicit resolutions', () => {
    const base = { name: 'Lamp', color: 'red', position: { x: 1, y: 1 }, removed: 1, asset: { hash: 'a'.repeat(64) } };
    const ours = { ...base, color: 'blue', position: { x: 2, y: 1 }, asset: { hash: 'b'.repeat(64) } };
    delete ours.removed;
    const theirs = { ...base, name: 'Desk', position: { x: 1, y: 2 }, removed: 2, asset: { hash: 'c'.repeat(64) } };
    const plan = mergeSvnFields(base, ours, theirs);
    assert.deepEqual(plan.conflicts.map(c => c.kind), ['attachment', 'move', 'delete/edit']);
    const resolved = mergeSvnFields(base, ours, theirs, {
        '["asset"]': 'theirs', '["position"]': { manual: { x: 2, y: 2 } }, '["removed"]': 'ours'
    });
    assert.equal(resolved.conflicts.length, 0);
    assert.deepEqual(resolved.value, { color: 'blue', name: 'Desk', position: { x: 2, y: 2 }, asset: theirs.asset });
});

async function publishing(t, property) {
    const f = fixture(t);
    if (property) {
        f.svn('propset', ...property, path.join(f.wc, 'objects/1a/lamp.json'));
        f.svn('ci', f.wc, '-m', 'Set property');
    }
    const local = await open();
    const { store } = local;
    const url = f.url + '/trunk';
    const imported = await store.importSvn(await readSvnLog(url));
    await store.adoptHistory(0, { commit: imported.head, importId: imported.importId, restored: true });
    await store.discardIncoming(imported.head, imported.importId);
    const material = await store.materialize(imported.head);
    material.snapshot.entities[0].data.name = 'Desk';
    const head = await store.commit({ layerId: 0, snapshot: material.snapshot, layerInfo: material.layerInfo, message: 'Rename' });
    let plan;
    const desktop = {
        async prepareSvnPublish(request) {
            plan = await preparePublication(request, path.join(f.root, 'journal'));
            return { token: 'approved' };
        },
        async finishSvnPublish() { return plan.submit(); },
        async cancelSvnPublish() { await plan.dispose(); }
    };
    const publish = (options = {}) => store.publishSvn(0, url, 'Rename lamp', { current: () => true, desktop, ...options });
    return { ...f, ...local, publish, desktop, head, projectUrl: url, preview: () => plan.preview };
}

test('publishing preserves custom properties and supports keyword translation', real, async t => {
    const f = await publishing(t, ['custom:material', 'wood']);
    assert.equal((await f.publish()).revision, 3);
    assert.equal(f.svn('propget', 'custom:material', f.projectUrl + '/objects/1a/lamp.json').trim(), 'wood');
    const translated = await publishing(t, ['svn:keywords', 'Id']);
    assert.equal((await translated.publish()).revision, 3);
    assert.equal(translated.svn('propget', 'svn:keywords', translated.projectUrl + '/objects/1a/lamp.json').trim(), 'Id');
});

test('publication is isolated, verified and reconciled after a lost response without a duplicate', real, async t => {
    const f = await publishing(t);
    const finish = f.desktop.finishSvnPublish;
    f.desktop.finishSvnPublish = async () => {
        assert.match(f.preview(), /modify objects\/1a\/lamp.json/);
        f.svn('mkdir', f.url + '/unrelated', '-m', 'Unrelated');
        const result = await finish();
        assert.equal(result.revision, 3);
        throw new Error('connection lost');
    };
    await assert.rejects(f.publish(), /connection lost/);
    f.desktop.finishSvnPublish = finish;
    const receipt = await f.publish();
    assert.match(f.preview(), /without sending another commit/);
    assert.equal(receipt.revision, 3);
    assert.equal(f.svn('info', '--show-item', 'revision', f.projectUrl).trim(), '3');
    assert.equal(f.svn('status', f.wc), '');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.wc, 'objects/1a/lamp.json'))).data.name, 'Lamp');
    f.svn('co', f.projectUrl, 'fresh');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'fresh/objects/1a/lamp.json'))).data.name, 'Desk');
    const { store } = await f.reopen();
    assert.equal((await store.svnBase(0)).revision, 3);
    const pull = await store.importSvn(await readSvnLog(f.projectUrl));
    assert.ok(pull.unchanged);
    assert.equal(store.listIncoming().length, 0);
    assert.equal(store.getLayerRefs(0).head, f.head.hash);
});

test('stale approvals and conflicting remote edits block publication', real, async t => {
    const f = await publishing(t);
    let allowed = true;
    const prepare = f.desktop.prepareSvnPublish;
    f.desktop.prepareSvnPublish = async request => {
        const result = await prepare(request);
        allowed = false;
        return result;
    };
    await assert.rejects(f.publish({ current: () => allowed }), /permission changed/);
    assert.equal(f.svn('info', '--show-item', 'revision', f.projectUrl).trim(), '1');
    const finish = f.desktop.finishSvnPublish;
    f.desktop.finishSvnPublish = async () => {
        fs.writeFileSync(path.join(f.wc, 'objects/1a/lamp.json'), project('Rival')[2].bytes);
        f.svn('ci', f.wc, '-m', 'Rival edit');
        return finish();
    };
    await assert.rejects(f.publish(), /SVN has changed/);
    assert.equal(f.svn('info', '--show-item', 'revision', f.projectUrl).trim(), '2');
});

test('staging previews and commits additions, deletions and verified binary attachments only', real, async t => {
    const f = await publishing(t);
    const { createHash } = await import('node:crypto');
    const data = Buffer.from([0, 255, 0, 1]);
    const hash = createHash('sha256').update(data).digest('hex');
    const plan = await preparePublication({ url: f.projectUrl, head: f.head.hash, kind: 'world',
        revision: 1, uuid: (await f.store.svnBase(0)).uuid, path: '/trunk', message: 'Replace',
        before: { components: [], layerInfo: { name: 'Workshop' }, entities: [JSON.parse(project()[2].bytes)] },
        after: { components: [], layerInfo: { name: 'Workshop' }, entities: [{ id: 'new', type: 'core:file', data: { hash } }] },
        assets: [{ hash, bytes: data }] }, path.join(f.root, 'journal'));
    t.after(() => plan.dispose());
    assert.match(plan.preview, /delete objects\/1a\/lamp.json/);
    assert.match(plan.preview, /add objects\/id-/);
    assert.ok(plan.preview.includes('add assets/' + hash));
    await plan.submit();
    f.svn('co', f.projectUrl, 'fresh');
    assert.deepEqual(fs.readFileSync(path.join(f.root, 'fresh/assets', hash)), data);
    assert.ok(!fs.existsSync(path.join(f.root, 'fresh/objects/1a/lamp.json')));
});

test('server rejection leaves no published revision and allows a corrected retry',
    real, async t => {
        const f = await publishing(t);
        const win = process.platform === 'win32';
        const hook = path.join(f.repo, win ? 'hooks/pre-commit.bat' : 'hooks/pre-commit');
        fs.writeFileSync(hook, win ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o700 });
        await assert.rejects(f.publish(), /rejected/);
        assert.equal(f.svn('info', '--show-item', 'revision', f.projectUrl).trim(), '1');
        fs.unlinkSync(hook);
        assert.equal((await f.publish()).revision, 2);
    });

test('recovery after a failed local receipt write uses the journal after restart', real, async t => {
    const f = await publishing(t);
    const save = f.storage.saveFile;
    f.storage.saveFile = async () => { throw new Error('disk full'); };
    await assert.rejects(f.publish(), /disk full/);
    f.storage.saveFile = save;
    const { store } = await f.reopen();
    const receipt = await store.publishSvn(0, f.projectUrl, 'Rename lamp', { current: () => true, desktop: f.desktop });
    assert.equal(receipt.revision, 2);
    assert.equal(f.svn('info', '--show-item', 'revision', f.projectUrl).trim(), '2');
});

test('queued and grouped revisions survive restart, fresh import and linked Git export', real, async t => {
    const { unzipSync } = await import('fflate');
    const f = await publishing(t);
    const git = await f.store.exportRepository(0);
    const archive = unzipSync(git.bytes);
    const ref = Object.keys(archive).find(name => name.endsWith('/.git/refs/heads/main'));
    const original = Buffer.from(archive[ref]).toString().trim();
    await git.remember(() => true);
    const ids = [];
    for (const name of ['New', 'Last']) {
        const state = await f.store.materialize(f.store.getLayerRefs(0).head);
        state.snapshot.entities[0].data.name = name;
        ids.push((await f.store.commit({ layerId: 0, snapshot: state.snapshot, layerInfo: state.layerInfo, message: name })).hash);
    }
    assert.equal(await f.publish({ choose: () => null }), null);
    const first = await f.publish();
    assert.deepEqual(first.commits, [f.head.hash]);
    assert.equal(first.remaining, 2);
    const { store } = await f.reopen();
    const group = await store.publishSvn(0, f.projectUrl, 'Two changes', {
        current: () => true, desktop: f.desktop, choose: queue => {
            assert.deepEqual(queue.map(item => item.id), ids);
            return 'group';
        }
    });
    assert.equal(group.revision, 3);
    assert.deepEqual(group.commits, ids);
    assert.equal((await store.svnBase(0, f.head.hash)).revision, 2);
    f.svn('co', f.projectUrl, 'verify');
    const fresh = await open();
    const input = await readWorkingCopy(path.join(f.root, 'verify'));
    const imported = await fresh.store.importSvn(input);
    assert.deepEqual((await fresh.store.readCommit(imported.head)).source.manifest.commits, ids);
    assert.equal((await fresh.store.materialize(imported.head)).snapshot.entities[0].data.name, 'Last');
    const history = await readSvnLog(f.projectUrl);
    assert.equal((await store.importSvn(history)).unchanged, true);
    const again = unzipSync((await store.exportRepository(0)).bytes);
    // Ask stock Git so both packed and loose archives are covered.
    const cwd = path.join(f.root, 'linked');
    for (const [name, bytes] of Object.entries(again)) {
        if (!name.includes('/.git/') || name.endsWith('/')) continue;
        const file = path.join(cwd, name.slice(name.indexOf('/') + 1));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
    }
    const runGit = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    assert.equal(runGit('cat-file', '-t', original), 'commit');
    assert.equal(runGit('rev-parse', 'HEAD~2'), original);
});

test('an active SVN lock blocks approval and stays with its owner', real, async t => {
    const f = await publishing(t);
    const file = path.join(f.wc, 'objects/1a/lamp.json');
    f.svn('lock', file, '-m', 'Editing');
    await assert.rejects(f.publish(), /locked/);
    assert.match(f.svn('info', '--xml', file), /<lock>/);
    f.svn('unlock', file);
    assert.equal((await f.publish()).revision, 2);
});

test('case and Unicode collisions, traversal, unknown manifests and cancellation leave no pending state', async () => {
    const { store } = await open();
    for (const [a, b] of [['A', 'a'], ['é', 'e\u0301']]) {
        await assert.rejects(store.importSvn(source([...project(), asFile('objects/' + a + '/a.json', { id: 'a', type: 't' }),
            asFile('objects/' + b + '/b.json', { id: 'b', type: 't' })])), /collision/);
    }
    await assert.rejects(store.importSvn(source([...project(), asFile('../outside', {})])), /Unsafe/);
    await assert.rejects(store.importSvn(source([...project(), asFile('.grid-svn.json', { version: 2 })])), /Unsupported/);
    await assert.rejects(store.importSvn(source(), { signal: AbortSignal.abort() }), /abort/i);
    assert.throws(() => svnUrl('https://example.org/%2e%2e/secret'));
    assert.equal(store.listIncoming().length, 0);
});

test('copied branch with renamed files preserves metadata, unrelated links and empty directories', real, async t => {
    const f = fixture(t);
    const file = path.join(f.wc, 'objects/1a/lamp.json');
    const moved = path.join(f.wc, 'objects/1a/renamed.json');
    f.svn('move', file, moved);
    f.svn('propset', 'svn:executable', '*', moved);
    f.svn('propset', 'svn:eol-style', 'CRLF', moved);
    f.svn('mkdir', path.join(f.wc, 'empty'));
    f.svn('propset', 'svn:externals', '^/unrelated external', f.wc);
    if (process.platform !== 'win32') {
        fs.symlinkSync('../outside', path.join(f.wc, 'link'));
        f.svn('add', path.join(f.wc, 'link'));
    }
    f.svn('ci', f.wc, '-m', 'Organize');
    f.svn('copy', f.url + '/trunk', f.url + '/branch', '-m', 'Branch');
    const url = f.url + '/branch';
    const history = await readSvnLog(url);
    assert.ok(history.versions[1].copies.some(copy => copy.from.endsWith('lamp.json')));
    assert.ok(history.versions[2].properties.some(p => p.name === 'svn:externals' && p.value === '[excluded]'));
    const before = { components: [], layerInfo: { name: 'Workshop' }, entities: [JSON.parse(project()[2].bytes)] };
    const after = structuredClone(before);
    after.entities[0].data.name = 'Branch edit';
    const plan = await preparePublication({ url, head: 'a'.repeat(64), kind: 'world', revision: 3,
        uuid: history.uuid, path: '/branch', message: 'Branch edit', before, after, assets: [] }, path.join(f.root, 'journal'));
    t.after(() => plan.dispose());
    await plan.submit();
    f.svn('co', '--ignore-externals', url, 'fresh');
    const fresh = path.join(f.root, 'fresh');
    const result = path.join(fresh, 'objects/1a/renamed.json');
    assert.equal(JSON.parse(fs.readFileSync(result)).data.name, 'Branch edit');
    assert.ok(fs.readFileSync(result, 'utf8').includes('\r\n'));
    assert.equal(f.svn('propget', 'svn:executable', result).trim(), '*');
    assert.ok(fs.statSync(path.join(fresh, 'empty')).isDirectory());
    if (process.platform !== 'win32') assert.equal(fs.readlinkSync(path.join(fresh, 'link')), '../outside');
    assert.equal(JSON.parse(f.svn('cat', f.url + '/trunk/objects/1a/renamed.json')).data.name, 'Lamp');
    f.svn('up', '--ignore-externals', f.wc);
    f.svn('merge', '-c', '4', url, f.wc);
    f.svn('ci', f.wc, '-m', 'Merge the branch');
    const merged = await readSvnLog(f.url + '/trunk');
    const last = merged.versions.at(-1);
    assert.ok(last.properties.some(p => p.name === 'svn:mergeinfo' && p.value.includes('/branch:4')));
    const { store } = await open();
    const received = await store.importSvn(merged);
    assert.equal((await store.readCommit(received.head)).parents.length, 1);
    assert.equal((await store.materialize(received.head)).snapshot.entities[0].data.name, 'Branch edit');
});

test('a tag stays read-only after reload and an oversized history does not replace the source', async () => {
    const f = await open();
    const input = { ...source(), role: 'tag', snapshot: false };
    const result = await f.store.importSvn(input);
    await f.store.adoptHistory(0, { commit: result.head, importId: result.importId, restored: true });
    const state = await f.store.materialize(result.head);
    state.snapshot.entities[0].data.name = 'edit';
    await f.store.commit({ layerId: 0, snapshot: state.snapshot, layerInfo: state.layerInfo });
    const { store } = await f.reopen();
    await assert.rejects(store.publishSvn(0, 'https://example.org/tag', 'edit', { current: () => true }), /read-only tag/);
    const many = Array.from({ length: 2049 }, (_, i) => ({ ...input.versions[0], revision: i + 1 }));
    await assert.rejects(store.importSvn({ ...input, peg: 2049, versions: many }), /Invalid SVN source/);
    assert.equal(store.refs.extra.svnSources[0].head, result.head);
    const { executable } = await import('../electron/svn-history.js');
    await assert.rejects(executable(async () => { throw new Error('not found'); }), /Install the Subversion/);
});

test('a versioned symlink in a Grid record is never followed', real, async t => {
    const f = fixture(t);
    const name = path.join(f.wc, 'objects/escape.json');
    // Commit SVN's portable link representation even on systems without native symlink privileges.
    if (process.platform === 'win32') fs.writeFileSync(name, 'link ../../outside');
    else fs.symlinkSync('../../outside', name);
    f.svn('add', name);
    if (process.platform === 'win32') f.svn('propset', 'svn:special', '*', name);
    f.svn('ci', f.wc, '-m', 'Special file');
    f.svn('up', f.wc);
    await assert.rejects(readWorkingCopy(f.wc), /symlink/);
    await assert.rejects(readSvnLog(f.url + '/trunk'), /symlink/);
});

test('loopback svnserve enforces authentication and path authorization', {
    skip: !available || spawnSync('svnserve', ['--version', '--quiet']).status !== 0
}, async t => {
    const { createServer } = await import('node:net');
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const { randomUUID } = await import('node:crypto');
    const f = fixture(t);
    f.svn('mkdir', f.url + '/private', '-m', 'Restricted');
    const config = path.join(f.repo, 'conf');
    const secret = randomUUID();
    fs.writeFileSync(path.join(config, 'svnserve.conf'),
        '[general]\nanon-access = none\nauth-access = write\npassword-db = passwd\nauthz-db = authz\nrealm = ' + randomUUID() + '\n');
    fs.writeFileSync(path.join(config, 'passwd'), '[users]\nreader = ' + secret + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(config, 'authz'), '[/]\nreader = r\n[/private]\nreader =\n');
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const server = spawn('svnserve', ['-d', '--foreground', '--listen-host', '127.0.0.1',
        '--listen-port', String(port), '-r', f.repo], { stdio: 'ignore' });
    try {
        const root = 'svn://127.0.0.1:' + port;
        const cli = (...args) => spawnSync('svn', ['--non-interactive', '--no-auth-cache',
            '--config-dir', path.join(f.root, 'client'), '--username', 'reader', '--password-from-stdin', ...args],
        { input: secret + '\n', encoding: 'utf8', timeout: 5000 });
        let read;
        for (let i = 0; i < 20; i++) {
            await new Promise(resolve => setTimeout(resolve, 100));
            read = cli('cat', root + '/trunk/grid.json');
            if (read.status === 0) break;
        }
        assert.equal(read.status, 0, read.stderr);
        assert.equal(JSON.parse(read.stdout).format, 'grid-history');
        assert.notEqual(cli('info', root + '/private').status, 0);
        assert.notEqual(cli('mkdir', root + '/trunk/forbidden', '-m', 'Denied').status, 0);
        await assert.rejects(readSvnLog(root + '/trunk'), /access|credentials/i);
        // Supply the test account over stdin without saving credentials.
        // The production host uses the user's configured client instead.
        const authenticated = (file, args, options) => {
            const result = spawnSync(file, ['--config-dir', path.join(f.root, 'client'), '--username', 'reader',
                '--password-from-stdin', ...args], { ...options, input: Buffer.from(secret + '\n') });
            if (result.status !== 0) throw Object.assign(new Error('SVN failed'), { stderr: result.stderr });
            return result;
        };
        const readAsUser = path => readSvnLog(root + path, undefined, null, null, authenticated);
        assert.equal((await readAsUser('/trunk')).versions.length, 1);
        await assert.rejects(readAsUser('/private'), /access/i);
        assert.equal(f.svn('info', '--show-item', 'revision', f.url).trim(), '2');
    } finally {
        if (server.exitCode === null && server.signalCode === null) {
            const exit = once(server, 'exit');
            server.kill();
            await exit;
        }
    }
});

test('the desktop reader rejects an untrusted HTTPS certificate', {
    skip: !available || spawnSync('openssl', ['version']).status !== 0
}, async t => {
    const { createServer } = await import('node:https');
    const { once } = await import('node:events');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-svn-tls-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=localhost', '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: dir, stdio: 'ignore' });
    let requests = 0;
    const server = createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')),
        cert: fs.readFileSync(path.join(dir, 'cert.pem')) }, (_, res) => { requests++; res.end(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        await assert.rejects(readSvnLog('https://127.0.0.1:' + server.address().port + '/project'), /certificate/i);
        assert.equal(requests, 0);
    } finally { server.close(); }
});

test('a concurrent project edit between final approval and commit cannot be marked synchronized', real, async t => {
    const f = await publishing(t);
    const { default: host } = await import('node:fs/promises');
    const original = host.open;
    let raced = false;
    t.mock.method(host, 'open', async (name, flags, ...args) => {
        if (!raced && flags === 'wx' && path.dirname(name) === path.join(f.root, 'journal')) {
            raced = true;
            fs.writeFileSync(path.join(f.wc, 'world.json'), JSON.stringify({ components: [], layerInfo: { name: 'Concurrent' } }));
            f.svn('ci', f.wc, '-m', 'Other user');
        }
        return original(name, flags, ...args);
    });
    await assert.rejects(f.publish(), /concurrent|review/i);
    assert.ok(raced);
    assert.equal((await f.store.svnBase(0)).revision, 1);
    const pull = await f.store.importSvn(await readSvnLog(f.projectUrl));
    assert.equal(pull.unchanged, false);
    assert.equal((await f.store.materialize(pull.head)).layerInfo.name, 'Concurrent');
    assert.equal((await f.store.materialize(pull.head)).snapshot.entities[0].data.name, 'Desk');
    await assert.rejects(f.publish(), /concurrent|review/i);
    assert.equal(f.svn('info', '--show-item', 'revision', f.url).trim(), '3');
});

test('paged history reuses unchanged bytes across 130 revisions and resumes after cancellation', real, async t => {
    const f = fixture(t);
    const { svnReadCache } = await import('../electron/svn-history.js');
    const { promisify } = await import('node:util');
    const execute = promisify((await import('node:child_process')).execFile);
    const props = (key, value) => 'K ' + key.length + '\n' + key + '\nV ' + value.length + '\n' + value + '\nPROPS-END\n';
    let dump = 'SVN-fs-dump-format-version: 2\n\n';
    for (let i = 2; i <= 130; i++) {
        const date = props('svn:date', '2026-01-01T00:00:00.000000Z');
        const data = props('custom:count', String(i));
        dump += 'Revision-number: ' + i + '\nProp-content-length: ' + date.length
            + '\nContent-length: ' + date.length + '\n\n' + date + '\n'
            + 'Node-path: trunk\nNode-kind: dir\nNode-action: change\nProp-content-length: ' + data.length
            + '\nContent-length: ' + data.length + '\n\n' + data + '\n\n';
    }
    execFileSync('svnadmin', ['load', '-q', f.repo], { input: dump });
    const cache = svnReadCache();
    const controller = new AbortController();
    let reads = 0;
    let pages = 0;
    const invoke = async (file, args, options) => {
        if (args[0] === 'log') pages++;
        if (args[0] === 'cat' && ++reads === 3) controller.abort();
        return execute(file, args, options);
    };
    const read = signal => readSvnLog(f.url + '/trunk', signal, null, null, invoke, cache);
    await assert.rejects(read(controller.signal), /abort/i);
    const input = await read(AbortSignal.timeout(170000));
    assert.equal(input.versions.length, 130);
    assert.equal(pages, 6);
    assert.equal(reads, 4);
    assert.equal(input.versions.at(-1).properties[0].value, '130');
    const { store } = await open();
    assert.equal((await store.importSvn(input)).commits.length, 130);
});

test('management verifies status, reserves files and creates exact branch copies', real, async t => {
    const { prepareSvnAction } = await import('../electron/svn-publish.js');
    const f = await publishing(t);
    const state = await f.store.svnStatus(0);
    assert.equal(state.unpublished, true);
    const prepare = (action, target) => prepareSvnAction({ ...state, url: f.projectUrl, action, target }, path.join(f.root, 'journal'));
    assert.match((await prepare('status')).preview, /server r1/);
    const file = 'objects/1a/lamp.json';
    const lock = await prepare('lock', file);
    await assert.rejects(lock.submit(() => false), /changed/);
    await lock.submit(() => true);
    assert.match(f.svn('info', '--xml', f.projectUrl + '/' + file), /<lock>/);
    await (await prepare('unlock', file)).submit(() => true);
    assert.doesNotMatch(f.svn('info', '--xml', f.projectUrl + '/' + file), /<lock>/);
    await assert.rejects(prepare('branch', '../escape'), /relative/);
    if (spawnSync('svnmucc', ['--version']).status === 0) {
        const branch = await prepare('branch', 'feature');
        await branch.submit(() => true);
        const copied = await readSvnLog(f.url + '/feature');
        assert.equal(copied.versions.at(-1).copies[0].from, '/trunk');
        await assert.rejects((await prepare('branch', 'feature')).submit(() => true));
        assert.equal(f.svn('info', '--show-item', 'revision', f.url).trim(), '2');
    }
});

test('publication review archives only an explicitly confirmed, unchanged failed attempt', real, async t => {
    const { prepareSvnAction } = await import('../electron/svn-publish.js');
    const { createHash } = await import('node:crypto');
    const f = await publishing(t);
    const state = await f.store.svnStatus(0);
    const dir = path.join(f.root, 'journal');
    fs.mkdirSync(dir);
    const digest = text => createHash('sha256').update(text).digest('hex');
    const record = path.join(dir, digest(JSON.stringify([state.uuid, state.path, 1])) + '.json');
    fs.writeFileSync(record, JSON.stringify({ uuid: state.uuid, path: state.path, base: 1,
        head: state.head, operation: 'local-test', log: 'Unsent', destination: digest(f.projectUrl) }));
    const review = () => prepareSvnAction({ ...state, action: 'recover', url: f.projectUrl }, dir);
    const plan = await review();
    await assert.rejects(plan.submit(() => false), /Review/);
    assert.ok(fs.existsSync(record));
    await plan.submit(() => true);
    assert.ok(fs.readdirSync(dir).some(name => name.endsWith('.archived')));
    assert.equal((await f.publish()).revision, 2);
    assert.match(f.preview(), /Lamp.*Desk/);
    assert.match((await review()).preview, /Verified r2/);
});
