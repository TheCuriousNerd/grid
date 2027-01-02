import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { unzipSync, zipSync } from 'three/examples/jsm/libs/fflate.module.js';

import { CryptoManager } from '../src/modules/core/crypto/CryptoManager.js';
import { normalizeAnyPrefab } from '../src/modules/core/inventory/ObjectTemplateManager.js';
import { prefabFromHistoryRecord } from '../src/modules/core/inventory/PrefabHistory.js';
import { describeBackup, describeImport, saveHistoryBackup } from '../src/modules/core/ui/HistoryBackup.js';
import { isZipFile } from '../src/modules/core/history/HistoryGit.js';
import { encodeHistoryObject, encodeTree, expandTree } from '../src/modules/core/history/History.js';
import { originalEntityId } from '../src/modules/core/history/HistoryMerge.js';
import { createHistoryService, fileHistoryProvider, historyService } from '../src/modules/core/history/HistoryService.js';
import copiesV1 from './fixtures/history/copies-v1.mjs';
import prefabV1 from './fixtures/history/prefab-v1.mjs';
import worldV1 from './fixtures/history/world-v1.mjs';

const hasGit = spawnSync('git', ['--version']).status === 0;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const clone = (value) => structuredClone(value);

async function realCrypto() {
    const crypto = new CryptoManager();
    crypto.keyPair = await globalThis.crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']
    );
    const raw = await globalThis.crypto.subtle.exportKey('raw', crypto.keyPair.publicKey);
    crypto.publicKeyHex = Buffer.from(raw).toString('hex');
    const signed = await crypto.sign('probe');
    return { crypto, key: signed.signer };
}

async function createStore({ documents = new Map(), blobs = new Map(), identity, definitions = [], kind, service = historyService } = {}) {
    const { crypto, key } = identity || await realCrypto();
    const writes = [];
    const storage = {
        async readFileResult(name) {
            return { ok: true, content: documents.has(name) ? clone(documents.get(name)) : null };
        },
        async saveFile(name, content) {
            writes.push(name);
            documents.set(name, clone(content));
            return { success: true };
        },
        async saveBlob(hash, blob) {
            const bytes = Buffer.from(typeof blob === 'string' ? blob : await blob.arrayBuffer());
            assert.equal(sha256(bytes), hash, 'only true bytes may be stored under a hash');
            blobs.set(hash, bytes);
            return true;
        },
        loadBlob: async (hash) => (blobs.has(hash) ? new Blob([blobs.get(hash)]) : null),
        hasBlob: async (hash) => blobs.has(hash)
    };
    const modules = {
        'core.storage': { api: storage },
        'core.crypto': { api: crypto },
        'core.users': { api: { getCurrentUser: () => ({ publicKey: key }) } },
        'core.components': { api: { listDefinitions: () => definitions } }
    };
    const store = service.open({ modules: { get: (id) => modules[id] || null } }, kind);
    await store.load();
    return { store, documents, blobs, writes, key, modules, identity: { crypto, key } };
}

let clock = 1766700000123;
const cube = (id, data = {}) => ({
    id: `${id}-0c1b1e2a-4000`, type: 'core:cube', data: { name: id, position: { x: 0.1 + 0.2, y: -0, z: 1e-7 }, ...data }
});
async function commit(harness, message, entities, extra = {}) {
    return await harness.store.commit({
        layerId: 0,
        layerInfo: { name: 'Garden', spaceId: 'g' },
        authorPublicKey: harness.key,
        message,
        committedAt: clock += 61234,
        snapshot: {
            components: [{ id: 'light', type: 'space:lighting', version: 2, properties: { sun: 0.3 } }],
            entities
        },
        ...extra
    });
}

function unpack(bytes) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-git-'));
    for (const [name, content] of Object.entries(unzipSync(bytes))) {
        fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
        if (name.endsWith('/')) fs.mkdirSync(path.join(folder, name), { recursive: true });
        else fs.writeFileSync(path.join(folder, name), content);
    }
    return { folder, repo: path.join(folder, fs.readdirSync(folder)[0]) };
}

function zipFolder(root, { withGit = true } = {}) {
    const files = {};
    const walk = (folder) => {
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const full = path.join(folder, entry.name);
            if (entry.isDirectory()) {
                if (withGit || entry.name !== '.git') walk(full);
            } else {
                const bytes = entry.isSymbolicLink() ? fs.readlinkSync(full, { encoding: 'buffer' }) : fs.readFileSync(full);
                files[`backup/${path.relative(root, full).split(path.sep).join('/')}`] = new Uint8Array(bytes);
            }
        }
    };
    walk(root);
    return zipSync(files);
}

// Git objects can be read-only on Windows. The asynchronous remover handles
// those attributes and retries transient sharing violations during teardown.
const removeFixture = folder => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 3 });
const gitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-git-config-'));
const globalConfig = path.join(gitHome, 'empty-global');
fs.writeFileSync(globalConfig, '');
test.after(() => removeFixture(gitHome));
const git = (cwd, ...args) => execFileSync('git', [
    '-c', 'user.name=Pat Example', '-c', 'user.email=pat@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'protocol.file.allow=always', '-c', 'maintenance.auto=false', ...args
], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }
}).trim();

const PNG = Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n\r\nnot really a picture')]);

// Two branches, a merge, a deletion, unusual text, an attached file, and one
// file whose bytes are gone.
async function sampleHistory() {
    const harness = await createStore();
    const picture = sha256(PNG);
    harness.blobs.set(picture, PNG);
    const lamp = cube('lamp', { future: { keep: [3, 1, 2] } });
    const door = cube('door', { name: 'Tür “ünï” 🚪' });
    const photo = cube('photo', { hash: picture });
    const lost = cube('lost', { hash: 'f'.repeat(64) });
    await commit(harness, 'First version', [lamp, door, photo, lost]);
    await harness.store.createBranch(0, 'idea');
    await commit(harness, '  Without the door\r\n\r\nand a longer note ', [lamp, photo, lost]);
    const ours = harness.store.getLayerRefs(0).head;
    await harness.store.setHead(0, { commit: harness.store.getLayerRefs(0).branches.idea, branch: 'idea' });
    const theirs = await commit(harness, '', [cube('lamp', { color: '#00ff00' }), door, photo, lost]);
    await harness.store.setHead(0, { commit: ours, branch: 'main' });
    const tree = await harness.store.readTree((await harness.store.readCommit(theirs.hash)).tree);
    const { [door.id]: gone, ...entities } = tree.entities;
    await harness.store.commitMerge({
        layerId: 0, ourHead: ours, theirHead: theirs.hash,
        merged: { layerInfo: tree.layerInfo, components: tree.components, entities },
        authorPublicKey: harness.key, message: 'Merged idea', committedAt: clock += 1000
    });
    return { ...harness, picture };
}

test('an exported history is a clean repository Git accepts, and it reads back identically', { skip: !hasGit }, async () => {
    const harness = await sampleHistory();
    const refs = harness.store.getLayerRefs(0);
    const { bytes, summary } = await harness.store.exportRepository(0, { label: 'My Garden' });
    assert.deepEqual(
        [summary.versions, summary.branches, summary.objects, summary.deletedObjects, summary.assets],
        [4, ['main', 'idea'], 3, 1, 1]
    );
    assert.deepEqual(summary.missingAssets, ['f'.repeat(64)], 'a file with no bytes is reported');

    const { folder, repo } = unpack(bytes);
    try {
        assert.equal(path.basename(repo), 'My-Garden');
        assert.equal(git(repo, 'fsck', '--strict', '--full'), '');
        assert.equal(git(repo, 'status', '--porcelain'), '', 'a fresh copy has no pending changes');
        assert.equal(git(repo, 'branch', '--show-current'), 'main');
        assert.equal(git(repo, 'log', '-1', '--format=%P').split(' ').length, 2, 'the merge kept both sides');
        assert.ok(fs.readFileSync(path.join(repo, `assets/${harness.picture}.png`)).equals(PNG));

        // Through a real clone, which repacks with deltas.
        const copy = path.join(folder, 'copy');
        git(folder, 'clone', '-q', '--no-local', repo, copy);
        git(copy, 'gc', '-q', '--aggressive', '--prune=now');
        const fresh = await createStore();
        const result = await fresh.store.importRepository(zipFolder(copy));
        assert.deepEqual([result.edited, result.unsigned, result.skipped.length], [0, 0, 0]);
        assert.equal(result.head, refs.head);
        assert.deepEqual(
            Object.fromEntries(result.branches.map(({ branch, hash }) => [branch, hash])), { main: refs.head }
        );
        assert.equal(result.remotes, 3);
        const mine = await harness.store.materialize(refs.head);
        assert.deepEqual((await fresh.store.materialize(refs.head)).snapshot, mine.snapshot);
        assert.equal((await fresh.store.readCommit(refs.branches.idea)).message, '');
        assert.ok(fresh.blobs.get(harness.picture).equals(PNG));
        assert.deepEqual(result.missingAssets, ['f'.repeat(64)]);
        for (const hash of result.commits) assert.ok(fresh.store.retainedHashes().has(hash));
        assert.ok(fresh.store.retainedHashes().has(harness.picture));
    } finally {
        await removeFixture(folder);
    }
});

test('a later export continues the earlier one', { skip: !hasGit }, async () => {
    const harness = await sampleHistory();
    const first = unpack((await harness.store.exportRepository(0)).bytes);
    await commit(harness, 'One more', [cube('lamp')]);
    const second = unpack((await harness.store.exportRepository(0)).bytes);
    try {
        const tip = git(first.repo, 'rev-parse', 'main');
        git(second.repo, 'merge-base', '--is-ancestor', tip, 'main');
        git(first.repo, 'pull', '-q', '--ff-only', second.repo, 'main');
        assert.equal(git(first.repo, 'rev-parse', 'main'), git(second.repo, 'rev-parse', 'main'));
    } finally {
        await removeFixture(first.folder);
        await removeFixture(second.folder);
    }
});

const tipOf = (bytes) => {
    const files = unzipSync(bytes);
    const name = Object.keys(files).find((entry) => entry.endsWith('/.git/refs/heads/main'));
    return new TextDecoder().decode(files[name]).trim();
};
const LOST = Buffer.from('a file that was not here the first time');

// `keep` is what choosing Save does; without it the backup was declined.
async function backUp(harness, { keep = true, layerId = 0, ...options } = {}) {
    const result = await harness.store.exportRepository(layerId, options);
    if (keep) await result.remember();
    return { ...result, tip: tipOf(result.bytes) };
}

async function withMissingFile() {
    const harness = await createStore();
    const hash = sha256(LOST);
    const photo = cube('photo', { hash });
    await commit(harness, 'One', [photo]);
    await commit(harness, 'Two', [photo, cube('lamp')]);
    return { ...harness, hash, photo };
}

test('a file that turns up later does not rewrite versions already backed up', { skip: !hasGit }, async () => {
    const harness = await withMissingFile();
    const first = await backUp(harness);
    assert.deepEqual(first.summary.missingAssets, [harness.hash]);

    harness.blobs.set(harness.hash, LOST);
    const same = await backUp(harness);
    assert.equal(same.tip, first.tip);
    assert.deepEqual([same.summary.missingAssets, same.summary.laterAssets], [[], [harness.hash]]);
    assert.match(describeBackup(same.summary, 1).map(({ text }) => text).join(), /next version you record/);

    await commit(harness, 'Three', [harness.photo]);
    const next = await backUp(harness);
    assert.deepEqual([next.summary.laterAssets, next.summary.lostAssets, next.summary.assets], [[], [], 1]);
    const [old, fresh] = [unpack(first.bytes), unpack(next.bytes)];
    try {
        git(old.repo, 'pull', '-q', '--ff-only', fresh.repo, 'main');
        assert.ok(fs.readFileSync(path.join(old.repo, `assets/${harness.hash}`)).equals(LOST));
    } finally {
        for (const { folder } of [old, fresh]) await removeFixture(folder);
    }

    // Another computer continues it too, once it has opened the backup.
    const other = await createStore({ identity: harness.identity });
    const { head } = await other.store.importRepository(next.bytes);
    assert.ok(other.blobs.get(harness.hash).equals(LOST));
    await other.store.adoptHistory(3, { commit: head });
    assert.equal((await backUp(other, { layerId: 3 })).tip, next.tip);
});

test('a declined backup leaves nothing to match', async () => {
    const harness = await withMissingFile();
    const documents = [...harness.documents.keys()];
    await backUp(harness, { keep: false });
    await backUp(harness, { currentOnly: true });
    assert.deepEqual([...harness.documents.keys()], documents);
    harness.blobs.set(harness.hash, LOST);
    const { summary } = await backUp(harness);
    assert.deepEqual([summary.assets, summary.laterAssets], [1, []]);
});

test('a backup that cannot continue the last one says so, and importing that one repairs it', async () => {
    const harness = await withMissingFile();
    harness.blobs.set(harness.hash, LOST);
    const first = await backUp(harness);
    harness.blobs.delete(harness.hash);
    const broken = await backUp(harness);
    assert.notEqual(broken.tip, first.tip);
    assert.deepEqual(broken.summary.lostAssets, [harness.hash]);
    assert.match(describeBackup(broken.summary, 1).map(({ text }) => text).join(), /import .*earlier/i);

    // The new one has its own line from here on.
    const again = await backUp(harness);
    assert.deepEqual([again.tip, again.summary.lostAssets], [broken.tip, []]);

    await harness.store.importRepository(first.bytes);
    assert.equal((await backUp(harness)).tip, first.tip);
});

test('a file left out for its size stays a note after it is gone', async () => {
    const harness = await createStore();
    const big = Buffer.alloc(51 * 1024 * 1024, 7);
    const hash = sha256(big);
    harness.blobs.set(hash, big);
    await commit(harness, 'Big', [cube('film', { hash })]);
    const first = await backUp(harness);
    harness.blobs.delete(hash);
    const second = await backUp(harness);
    assert.equal(second.tip, first.tip);
    assert.deepEqual(second.summary.largeAssets, [{ hash, size: big.length }]);
    const other = await createStore();
    const { head } = await other.store.importRepository(first.bytes);
    await other.store.adoptHistory(0, { commit: head });
    assert.equal((await backUp(other)).tip, first.tip);
});

test('a backup is not made when what earlier ones held cannot be read', async () => {
    const harness = await withMissingFile();
    await backUp(harness);
    const [name] = [...harness.documents.keys()].filter((entry) => entry.endsWith('_backups.json'));
    const text = JSON.stringify(harness.documents.get(name));
    assert.ok(!text.includes('"hash"'), 'the record must not keep files from being cleaned up');
    harness.documents.set(name, { ...harness.documents.get(name), version: 2 });
    await assert.rejects(harness.store.exportRepository(0), /newer version of Grid/);
    await harness.store.exportRepository(0, { currentOnly: true });
});

test('a backup of the current version stands alone, and is still that version', { skip: !hasGit }, async () => {
    const harness = await sampleHistory();
    const { head } = harness.store.getLayerRefs(0);
    const { bytes, filename, summary } = await harness.store.exportRepository(0, { label: 'Garden', currentOnly: true });
    assert.equal(filename, 'Garden-current-git.zip');
    assert.deepEqual(
        [summary.versions, summary.branches, summary.deletedObjects, summary.message],
        [1, ['main'], 0, 'Merged idea']
    );
    const { folder, repo } = unpack(bytes);
    try {
        assert.equal(git(repo, 'fsck', '--strict', '--full'), '');
        assert.equal(git(repo, 'status', '--porcelain'), '');
        assert.equal(git(repo, 'rev-list', '--count', '--all'), '1');
        const everything = git(repo, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)').split('\n')
            .map((id) => git(repo, 'cat-file', '-p', id)).join('\n');
        for (const past of ['door-0c1b1e2a', 'First version', 'Without the door']) {
            assert.ok(!everything.includes(past), `${past} is from an earlier version`);
        }

        // Somebody else edits it and sends it back.
        const file = git(repo, 'ls-files', 'objects').split('\n').find((entry) => entry.includes('photo'));
        const value = JSON.parse(fs.readFileSync(path.join(repo, file), 'utf8'));
        value.data.name = 'Edited';
        fs.writeFileSync(path.join(repo, file), JSON.stringify(value));
        git(repo, 'commit', '-qam', 'Edit');
        const fresh = await createStore();
        const received = await fresh.store.importRepository(bytes);
        assert.deepEqual([received.head, received.unsigned, received.edited], [head, 0, 0]);
        const edited = await harness.store.importRepository(zipFolder(repo));
        assert.equal(await harness.store.findMergeBase(head, edited.head), head, 'the edit can be merged');
    } finally {
        await removeFixture(folder);
    }
});

test('servers that check what they receive accept a backup, and their ZIP download opens', { skip: !hasGit }, async () => {
    const harness = await sampleHistory();
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-git-server-'));
    const folders = [folder];
    try {
        for (const currentOnly of [false, true]) {
            const copy = unpack((await harness.store.exportRepository(0, { currentOnly })).bytes);
            folders.push(copy.folder);
            const server = path.join(folder, `server-${currentOnly}.git`);
            git(folder, 'init', '-q', '--bare', server);
            git(server, 'config', 'receive.fsckObjects', 'true');
            git(copy.repo, 'push', '-q', server, '--all');
            // What GitHub and Gitea run for "Download ZIP".
            const zip = path.join(folder, `${currentOnly}.zip`);
            git(server, 'archive', '--format=zip', '--prefix=garden/', '-o', zip, 'main');
            const result = await (await createStore()).store.importRepository(new Uint8Array(fs.readFileSync(zip)));
            assert.deepEqual([result.historyIncluded, result.commits.length], [false, 1]);
        }
        const other = path.join(folder, 'sha256');
        git(folder, 'init', '-q', '--object-format=sha256', other);
        fs.writeFileSync(path.join(other, 'file'), 'text');
        git(other, 'add', '.');
        git(other, 'commit', '-qm', 'One');
        git(other, 'gc', '-q');
        await assert.rejects(harness.store.importRepository(zipFolder(other)), /not a Grid backup/);
    } finally {
        for (const path of folders) await removeFixture(path);
    }
});

test('a file too large to include leaves a note that is not a Git LFS pointer', async () => {
    const harness = await createStore();
    const big = Buffer.alloc(51 * 1024 * 1024, 7);
    const hash = sha256(big);
    harness.blobs.set(hash, big);
    await commit(harness, 'Big', [cube('film', { hash })]);
    const { bytes, summary } = await harness.store.exportRepository(0, { label: 'Big' });
    assert.deepEqual(summary.largeAssets, [{ hash, size: big.length }]);
    const note = new TextDecoder().decode(unzipSync(bytes)[`Big/assets/${hash}`]);
    assert.match(note, /^This file was too large/);
    assert.ok(note.includes(hash) && !note.includes('git-lfs'));
    const result = await (await createStore()).store.importRepository(bytes);
    assert.deepEqual([result.edited, result.missingAssets], [0, [hash]]);
});

test('importing a shortened copy of a history that is already here keeps all of it', { skip: !hasGit }, async () => {
    const shorten = {
        'current version only': async ({ store }) => (await store.exportRepository(0, { currentOnly: true })).bytes,
        'a shallow clone': async ({ store }) => {
            const { folder, repo } = unpack((await store.exportRepository(0)).bytes);
            git(folder, 'clone', '-q', '--no-local', '--depth', '1', repo, 'short');
            const zip = zipFolder(path.join(folder, 'short'));
            await removeFixture(folder);
            return zip;
        }
    };
    for (const [name, make] of Object.entries(shorten)) {
        const harness = await sampleHistory();
        const kept = harness.store.retainedHashes();
        const short = await make(harness);
        const { head } = await harness.store.importRepository(short);
        // A shallow Git proposal temporarily keeps its original Git objects
        // too. Discarding it must restore exactly the prior retention set.
        const duringReview = harness.store.retainedHashes();
        for (const hash of kept) assert.ok(duringReview.has(hash), name);
        await harness.store.discardIncoming(head);
        assert.deepEqual(harness.store.retainedHashes(), kept, `${name}, discarded`);
        assert.equal((await harness.store.exportRepository(0)).summary.versions, 4, name);

        // The short copy first, then all of it.
        const full = (await harness.store.exportRepository(0)).bytes;
        const fresh = await createStore();
        await fresh.store.importRepository(short);
        await fresh.store.importRepository(full);
        for (const hash of kept) {
            if (hash !== 'f'.repeat(64)) assert.ok(fresh.store.retainedHashes().has(hash), `${name}, then a full backup`);
        }

        // The short copy while the original is in Trash.
        const saved = await harness.store.captureHistory(0);
        await harness.store.dropLayer(0);
        await harness.store.importRepository(short);
        await harness.store.restoreHistory(0, saved);
        await harness.store.discardIncoming(head);
        assert.deepEqual(harness.store.retainedHashes(), kept, `${name}, restored from Trash`);
    }
});

test('a history without its beginning can itself be backed up', async () => {
    const harness = await sampleHistory();
    const { head } = harness.store.getLayerRefs(0);
    const fresh = await createStore();
    await fresh.store.importRepository((await harness.store.exportRepository(0, { currentOnly: true })).bytes);
    await fresh.store.adoptHistory(3, { commit: head });
    const { summary } = await fresh.store.exportRepository(3);
    assert.deepEqual([summary.versions, summary.incomplete], [1, true]);
});

test('saving a backup asks what it should hold, and says what each kind gives away', async () => {
    const harness = await sampleHistory();
    const said = async (options) => {
        const { bytes, summary } = await harness.store.exportRepository(0, options);
        return describeBackup(summary, bytes.length).map(({ label = '', text }) => `${label}\n${text}`).join('\n');
    };
    const all = await said({});
    assert.match(all, /1 object you have since deleted/);
    assert.match(all, /GitHub, Gitea or any other Git service/);
    assert.match(all, /created without a README/);
    const current = await said({ currentOnly: true });
    assert.match(current, /only the current version, with 3 objects/);
    assert.match(current, /its message: “Merged idea”/);
    assert.match(current, /there were earlier versions/);
    assert.match(current, /new, empty repository/);
    assert.doesNotMatch(current, /since deleted|every recorded version/);

    // Declining either question saves nothing.
    for (const answers of [[false], [['current'], false]]) {
        const asked = [];
        const made = [];
        const grid = { modules: { get: () => ({ api: { confirm: async (options) => {
            asked.push(options);
            return answers[asked.length - 1];
        } } }) } };
        const saved = await saveHistoryBackup(grid, async (options) => {
            made.push(options);
            return await harness.store.exportRepository(0, options);
        });
        assert.equal(saved, null);
        assert.equal(asked.length, answers.length);
        assert.equal(asked[0].pickOne, true);
        assert.match(asked[0].message, /is a preview/);
        assert.deepEqual(asked[0].choices.map(({ id, checked }) => [id, checked]), [['all', true], ['current', false], ['current-lfs', false],
            ['current-sha256', false], ['bundle', false], ['portable', false], ['incremental', false],
            ['incremental-portable', false]]);
        assert.deepEqual(made, answers.length > 1 ? [{ currentOnly: true }] : []);
    }
});

test('versions edited or merged in Git arrive as new, unsigned versions', { skip: !hasGit }, async () => {
    const harness = await sampleHistory();
    const original = harness.store.getLayerRefs(0).head;
    const { folder, repo } = unpack((await harness.store.exportRepository(0)).bytes);
    try {
        const file = (name) => git(repo, 'ls-files', 'objects').split('\n').find((entry) => entry.includes(name));
        const edit = (name, change) => {
            const full = path.join(repo, file(name));
            const value = JSON.parse(fs.readFileSync(full, 'utf8'));
            change(value);
            fs.writeFileSync(full, `${JSON.stringify(value, null, 2)}\n`);
            git(repo, 'commit', '-qam', `Edit ${name}`);
        };
        git(repo, 'checkout', '-qb', 'other');
        edit('lamp', (value) => { value.data.color = '#0000ff'; });
        git(repo, 'checkout', '-q', 'main');
        edit('photo', (value) => { value.data.name = 'Picture'; });
        git(repo, 'merge', '-q', 'other', '-m', 'Combine');
        // A broken step that was put right afterwards.
        fs.writeFileSync(path.join(repo, file('lamp')), '<<<<<<< oops');
        git(repo, 'commit', '-qam', 'Broken');
        git(repo, 'revert', '--no-edit', 'HEAD');

        const result = await harness.store.importRepository(zipFolder(repo));
        assert.equal(result.skipped.length, 1);
        assert.equal(result.edited, 4);
        const { snapshot, commit: tip } = await harness.store.materialize(result.head);
        const named = Object.fromEntries(snapshot.entities.map((entity) => [entity.id.split('-')[0], entity.data]));
        assert.equal(named.lamp.color, '#0000ff');
        assert.equal(named.photo.name, 'Picture');
        assert.equal((tip ?? await harness.store.readCommit(result.head)).authorPublicKey, null);
        assert.equal((await harness.store.readCommit(result.head)).source.author, 'Pat Example');
        assert.equal(harness.store.getCommitSignature(result.head) ?? null, null);
        assert.equal(await harness.store.findMergeBase(original, result.head), original,
            'edits continue from the version they were made on');

        // GitHub's "Download ZIP" has the files and no history.
        const latest = await (await createStore()).store.importRepository(zipFolder(repo, { withGit: false }));
        assert.equal(latest.historyIncluded, false);
        assert.equal(latest.commits.length, 1);
    } finally {
        await removeFixture(folder);
    }
});

test('a version keeps its author when Git tools add to its message', { skip: !hasGit }, async () => {
    const harness = await sampleHistory();
    const { hash } = await commit(harness, 'Plan  \n\n\n# not a comment  \nend', [cube('lamp')]);
    const { folder, repo } = unpack((await harness.store.exportRepository(0)).bytes);
    const read = async () => {
        const fresh = await createStore();
        const result = await fresh.store.importRepository(zipFolder(repo));
        return { ...result, signature: fresh.store.getCommitSignature(result.head) ?? null };
    };
    try {
        const written = git(repo, 'log', '-1', '--format=%B');
        const at = written.indexOf('Grid-Version');
        const signature = harness.store.getCommitSignature(hash);
        const messages = {
            'a line after': `${written}\nSigned-off-by: Pat <pat@example.invalid>`,
            'a paragraph after': `${written}\n\nChange-Id: I0123\n`,
            'a line before': `${written.slice(0, at)}Signed-off-by: Pat <p@example.invalid>\n${written.slice(at)}`,
            'a line from a later Grid': written.replace('\nGrid-Meta', '\nGrid-Later: 1\nGrid-Meta'),
            'Windows line ends': `${written}\n`.replaceAll('\n', '\r\n'),
            'no last line end': written.trimEnd()
        };
        for (const [name, message] of Object.entries(messages)) {
            git(repo, 'commit', '-q', '--amend', '--cleanup=verbatim', '-m', message);
            const result = await read();
            assert.deepEqual([result.head, result.edited, result.signature], [hash, 0, signature], name);
        }
        // What rewriting history with a sign-off does, tidying included.
        git(repo, 'commit', '-q', '--amend', '--cleanup=verbatim', '-m', written);
        git(repo, 'commit', '-q', '--amend', '--no-edit', '--signoff', '--cleanup=strip');
        assert.match(git(repo, 'log', '-1', '--format=%B'), /Signed-off-by: Pat Example/);
        assert.equal((await read()).head, hash, 'tidied');

        // Different words are a different version.
        git(repo, 'checkout', '-q', 'idea~1');
        git(repo, 'commit', '-q', '--amend', '--cleanup=verbatim', '-m',
            git(repo, 'log', '-1', '--format=%B').replace('First version', 'Someone else\'s words'));
        git(repo, 'branch', '-qf', 'main');
        const edited = await read();
        assert.deepEqual([edited.edited, edited.signature], [1, null]);
    } finally {
        await removeFixture(folder);
    }
});

test('a copied object keeps a file name that says what it is a copy of', async () => {
    const harness = await createStore();
    const lamp = cube('lamp');
    const copy = { ...lamp, id: `${lamp.id}~0a1b2c3d` };
    await commit(harness, 'Two lamps', [lamp, copy, { ...lamp, id: 'Shouted-Name-0a1b' }]);
    const { bytes } = await harness.store.exportRepository(0, { label: 'x' });
    const names = Object.keys(unzipSync(bytes)).filter((file) => file.startsWith('x/objects/'))
        .map((file) => file.split('/').at(-1)).sort();
    assert.deepEqual(names.slice(1), [`${lamp.id}.json`, `${copy.id}.json`]);
    assert.match(names[0], /^id-[0-9a-f]{32}\.json$/);
    const result = await (await createStore()).store.importRepository(bytes);
    assert.deepEqual([result.edited, result.unsigned], [0, 0]);
});

test('a forged signature or a changed file is never presented as the original', { skip: !hasGit }, async () => {
    const harness = await sampleHistory();
    const { folder, repo } = unpack((await harness.store.exportRepository(0)).bytes);
    try {
        const message = git(repo, 'log', '-1', '--format=%B').replace(/Grid-Signature: ..../, 'Grid-Signature: 0000');
        git(repo, 'commit', '-q', '--amend', '--cleanup=verbatim', '-m', message);
        const asset = path.join(repo, `assets/${harness.picture}.png`);
        fs.writeFileSync(asset, 'swapped');
        git(repo, 'commit', '-qam', 'Swap the picture');
        const fresh = await createStore();
        const result = await fresh.store.importRepository(zipFolder(repo));
        assert.equal(fresh.store.getCommitSignature(harness.store.getLayerRefs(0).head) ?? null, null);
        assert.ok(result.unsigned >= 1);
        assert.ok(!result.missingAssets.includes(harness.picture));
        assert.ok(fresh.blobs.get(harness.picture).equals(PNG), 'an earlier version still has the real one');

        // Without earlier versions there is only the changed one.
        const files = await createStore();
        const without = await files.store.importRepository(zipFolder(repo, { withGit: false }));
        assert.ok(without.missingAssets.includes(harness.picture));
        assert.ok(!files.blobs.has(harness.picture));

        // Nor does it replace the good one its author holds.
        const { head } = harness.store.getLayerRefs(0);
        const ours = harness.store.getCommitSignature(head);
        await harness.store.importRepository(zipFolder(repo));
        assert.equal(harness.store.getCommitSignature(head), ours);
    } finally {
        await removeFixture(folder);
    }
});

test('Prefab history makes the same round trip and is kept apart from worlds', async () => {
    const kind = 'prefab';
    const harness = await createStore({ kind });
    const record = (revision) => ({ id: 'prefab-1', type: 'prefab:definition', data: { name: 'Chair', revision } });
    for (const revision of [1, 2]) {
        await harness.store.commit({
            layerId: 'prefab-1', layerInfo: { name: 'Chair' }, authorPublicKey: harness.key, worldRevision: revision,
            committedAt: clock += 1000, snapshot: { components: [], entities: [record(revision)] }
        });
    }
    const { bytes } = await harness.store.exportRepository('prefab-1', { label: 'Chair' });
    assert.ok(Object.keys(unzipSync(bytes)).includes('Chair/prefab.json'));
    const fresh = await createStore({ kind });
    const result = await fresh.store.importRepository(bytes);
    assert.deepEqual([result.head, result.unsigned], [harness.store.getLayerRefs('prefab-1').head, 0]);
    assert.equal((await fresh.store.readCommit(result.head)).kind, 'prefab');
    await assert.rejects((await createStore()).store.importRepository(bytes), /Import it from the Inventory/);
});

test('files that are not a Grid backup are refused without storing anything', async () => {
    const harness = await createStore();
    for (const files of [{ 'a.txt': new Uint8Array(3) }, { 'x/grid.json': new TextEncoder().encode('{"format":"other"}') }]) {
        await assert.rejects(harness.store.importRepository(zipSync(files)), /Grid backup/);
    }
    await assert.rejects(harness.store.importRepository(new Uint8Array(50)), /not a zip/);
    assert.equal(harness.blobs.size, 0);
    assert.equal(await isZipFile(new Blob([zipSync({ a: new Uint8Array(1) })])), true);
    assert.equal(await isZipFile(new Blob(['{"manifest":1}'])), false);
});

// --- the stored format -----------------------------------------------------

test('a long object list is split, stays independent of edit order, and reads back whole', async () => {
    const entities = {};
    for (let index = 0; index < 1000; index++) entities[`object-${index}`] = sha256(String(index));
    const tree = { version: 1, layerInfo: null, components: [], entities };
    const { root, groups } = await encodeTree(tree);
    assert.ok(groups.length > 8 && groups.length < 200);
    const parts = new Map(groups.map((group) => [group.hash, group.value]));
    assert.deepEqual((await expandTree(root.value, async (hash) => parts.get(hash))).tree, tree);
    const reversed = Object.fromEntries(Object.entries(entities).reverse());
    assert.equal((await encodeTree({ ...tree, entities: reversed })).root.hash, root.hash);
    const edited = await encodeTree({ ...tree, entities: { ...entities, 'object-5': sha256('new') } });
    assert.equal(edited.groups.filter(({ hash }) => !parts.has(hash)).length, 1, 'one edit rewrites one group');
    parts.delete(groups[0].hash);
    assert.equal((await expandTree(root.value, async (hash) => parts.get(hash))).tree, null,
        'a missing group is never read as an absence of objects');
});

test('each commit writes a bounded index, and every reachable hash stays listed', async () => {
    const harness = await createStore();
    const entities = Array.from({ length: 40 }, (_, index) => cube(`c${index}`));
    for (let index = 0; index < 300; index++) {
        entities[index % 40] = cube(`c${index % 40}`, { step: index });
        await commit(harness, `v${index}`, entities);
    }
    const index = harness.documents.get(harness.store.filename());
    assert.ok(JSON.stringify(index).length < 1000, 'the index itself does not grow with history');
    assert.ok(index.segments.length < 20);
    const listed = new Set([...harness.documents.values()].flatMap((document) => (document.retain || []).map(({ hash }) => hash)));
    assert.deepEqual([...harness.store.retainedHashes()].filter((hash) => !listed.has(hash)), []);

    const reopened = await createStore(harness);
    assert.deepEqual(reopened.store.retainedHashes(), harness.store.retainedHashes());
    const head = reopened.store.getLayerRefs(0).head;
    assert.ok(reopened.store.getCommitSignature(head));
    assert.ok(await reopened.store.verifyCommitSignature(head, reopened.store.getCommitSignature(head), harness.key));
    await reopened.store.dropLayer(0);
    const left = [...harness.documents.values()].flatMap((document) => document.retain || []);
    assert.deepEqual(left, [], 'dropped history leaves nothing listed');
});

test('an unreadable index segment stops writing instead of losing what it lists', async () => {
    const harness = await createStore();
    await commit(harness, 'one', [cube('a')]);
    harness.documents.delete(harness.store.index.segmentFilename(0));
    const reopened = await createStore(harness);
    assert.equal(reopened.store.unreadable, true);
    await assert.rejects(commit(reopened, 'two', [cube('b')]), /could not be read/);
});

test('an index from a newer Grid can be viewed but is never written over', async () => {
    const harness = await createStore();
    const first = await commit(harness, 'one', [cube('a')]);
    const name = harness.store.filename();
    harness.documents.set(name, { ...harness.documents.get(name), version: 2, needs: ['folders'], folders: { a: 1 } });
    const before = clone(harness.documents.get(name));
    const reopened = await createStore(harness);
    assert.deepEqual(reopened.store.newerFormat, ['index 2', 'folders']);
    assert.equal((await reopened.store.listCommits(0))[0].message, 'one');
    assert.equal((await reopened.store.materialize(first.hash)).snapshot.entities.length, 1);
    await assert.rejects(commit(reopened, 'two', [cube('b')]), /newer version of Grid/);
    await assert.rejects(reopened.store.createBranch(0, 'x'), /newer version of Grid/);
    assert.deepEqual(harness.documents.get(name), before);
});

test('unknown optional fields in the index survive being written by this build', async () => {
    const harness = await createStore();
    await commit(harness, 'one', [cube('a')]);
    const name = harness.store.filename();
    const document = harness.documents.get(name);
    document.theme = 'later';
    document.layers[0].pinned = true;
    const reopened = await createStore(harness);
    await commit(reopened, 'two', [cube('b')]);
    assert.equal(harness.documents.get(name).theme, 'later');
    assert.equal(harness.documents.get(name).layers[0].pinned, true);
});

test('versions this build cannot fully read say so, and newer components stay view only', async () => {
    const harness = await createStore({ definitions: [{ type: 'grid:timer', version: 2 }] });
    const timer = (version) => cube('t', { components: [{ id: 'c', type: 'grid:timer', version }] });
    const old = await commit(harness, 'fine', [timer(2)]);
    const newer = await commit(harness, 'newer timer', [timer(3), cube('plain')]);
    assert.equal((await harness.store.inspectAccess(old.hash)).level, 'full');
    assert.deepEqual(await harness.store.inspectAccess(newer.hash),
        { level: 'view', missing: ['grid:timer'], objects: [timer(3).id] });

    const put = async (value) => {
        const { hash, text } = await encodeHistoryObject(value);
        harness.blobs.set(hash, Buffer.from(text));
        return hash;
    };
    const { hash: ignored, ...base } = await harness.store.readCommit(newer.hash);
    const tree = await put({ version: 1, needs: ['regions'], regions: [] });
    const later = await put({ ...base, tree, parents: [newer.hash], message: 'From the future' });
    await harness.store.setHead(0, { commit: later, branch: 'main' });
    const [top] = await harness.store.listCommits(0);
    assert.deepEqual([top.message, top.access, top.missing], ['From the future', 'timeline', ['regions']]);
    assert.equal((await harness.store.inspectAccess(later)).level, 'timeline');
    assert.equal(await harness.store.materialize(later), null, 'never an empty world');
    assert.ok(harness.store.retainedHashes().has(newer.hash));
    await assert.rejects(harness.store.exportRepository(0), /needs a newer Grid/);
});

// A version as a later Grid might write it: one object holds a file in pieces.
async function historyWithNewerObject() {
    const harness = await createStore();
    const put = async (value) => {
        const { hash, text } = await encodeHistoryObject(value);
        harness.blobs.set(hash, Buffer.from(text));
        return hash;
    };
    const first = await commit(harness, 'one', [cube('lamp')]);
    const piece = sha256(Buffer.from('piece'));
    harness.blobs.set(piece, Buffer.from('piece'));
    const film = { id: 'film-0c1b1e2a-4000', type: 'core:file', data: { name: 'film.mov' }, needs: ['pieces'], pieces: [piece] };
    const { hash: ignored, ...base } = await harness.store.readCommit(first.hash);
    const { entities, ...tree } = await harness.store.readTree(base.tree);
    const { root } = await encodeTree({ ...tree, entities: { ...entities, [film.id]: await put(film) } });
    harness.blobs.set(root.hash, Buffer.from(root.text));
    const head = await put({ ...base, tree: root.hash, parents: [first.hash], message: 'Later Grid' });
    await harness.store.setHead(0, { commit: head, branch: 'main' });
    harness.store._retain.add(piece);
    return { harness, head, piece, film, first };
}

test('an object from a newer Grid is not misread, and what it uses is kept', async () => {
    const { harness, head, piece, film } = await historyWithNewerObject();
    assert.deepEqual(await harness.store.inspectAccess(head),
        { level: 'view', missing: ['pieces'], objects: [film.id], unreadable: [film.id] });
    await assert.rejects(harness.store.readEntityAt(head, film.id), /could not be read/);
    assert.equal((await harness.store.readEntityAt(head, cube('lamp').id)).type, 'core:cube');
    assert.equal(await harness.store.materialize(head), null, 'never copied without the part that is not understood');

    await harness.store.commit({
        layerId: 5, layerInfo: { name: 'Other', spaceId: 'g' }, authorPublicKey: harness.key, message: 'x',
        committedAt: 1, snapshot: { components: [], entities: [cube('other')] }
    });
    await harness.store.dropLayer(5);
    assert.ok(harness.store.retainedHashes().has(piece), 'an unrelated delete recomputes what is kept');
    await assert.rejects(harness.store.exportRepository(0), /needs a newer Grid/, 'not a backup with a hole in it');
});

test('a backup from a newer Grid keeps every file it came with', { skip: !hasGit }, async () => {
    const { harness, head, piece } = await historyWithNewerObject();
    // The newer Grid that wrote the backup understands its own objects.
    const sample = await createStore({ identity: harness.identity });
    await commit(sample, 'one', [cube('lamp')]);
    const { folder, repo } = unpack((await sample.store.exportRepository(0)).bytes);
    try {
        const { message, ...meta } = JSON.parse(harness.blobs.get(head));
        const tree = await harness.store.readTree(meta.tree);
        for (const hash of Object.values(tree.entities)) {
            const object = JSON.parse(harness.blobs.get(hash));
            fs.writeFileSync(path.join(repo, 'objects', `${object.id}.json`), JSON.stringify(object));
        }
        for (const entry of fs.readdirSync(path.join(repo, 'objects'), { withFileTypes: true })) {
            if (entry.isDirectory()) fs.rmSync(path.join(repo, 'objects', entry.name), { recursive: true });
        }
        fs.mkdirSync(path.join(repo, 'assets'), { recursive: true });
        fs.writeFileSync(path.join(repo, `assets/${piece}.bin`), 'piece');
        git(repo, 'add', '-A');
        git(repo, 'commit', '-qm', `${message}\n\nGrid-Version: ${head}\nGrid-Meta: ${JSON.stringify(meta)}`);
        const fresh = await createStore();
        const result = await fresh.store.importRepository(zipFolder(repo));
        assert.equal(result.head, head);
        assert.ok(fresh.blobs.has(piece) && fresh.store.retainedHashes().has(piece));
        // Without its history there is nothing to check it against.
        await assert.rejects((await createStore()).store.importRepository(zipFolder(repo, { withGit: false })),
            /newer version of Grid/);
    } finally {
        await removeFixture(folder);
    }
});

test('any type of file keeps its ending and its exact bytes through Git', { skip: !hasGit }, async () => {
    const files = {
        'notes.txt': 'one\r\ntwo\n', 'app.JS': 'let a;', 'report.docx': 'PK\x03\x04', 'art.psd': '8BPS\0',
        'photo.heic': '\0\0\0\x18ftypheic', 'archive.tar.gz': '\x1f\x8b', 'no ending': 'plain', 'empty.csv': '',
        'unnamed picture': '\x89PNG\r\n'
    };
    const endings = ['.txt', '.js', '.docx', '.psd', '.heic', '.gz', '', '.csv', '.png'];
    const harness = await createStore();
    const entities = Object.entries(files).map(([name, text], index) => {
        const bytes = Buffer.from(text, 'latin1');
        harness.blobs.set(sha256(bytes), bytes);
        return { id: `file-${index}-0c1b1e2a`, type: 'core:file', data: { name, hash: sha256(bytes) } };
    });
    await commit(harness, 'Files', entities);
    // Edited in place: the same object, with other content.
    const edited = Buffer.from('one\r\nthree\n');
    harness.blobs.set(sha256(edited), edited);
    entities[0] = { ...entities[0], data: { ...entities[0].data, hash: sha256(edited) } };
    const { hash } = await commit(harness, 'Edit', entities);
    const { folder, repo } = unpack((await harness.store.exportRepository(0)).bytes);
    try {
        assert.equal(git(repo, 'status', '--porcelain'), '');
        assert.deepEqual(fs.readdirSync(path.join(repo, 'assets')).sort(),
            entities.map(({ data }, index) => `${data.hash}${endings[index]}`).sort());
        git(folder, 'clone', '-q', repo, 'copy');
        const fresh = await createStore();
        const result = await fresh.store.importRepository(zipFolder(path.join(folder, 'copy')));
        assert.deepEqual([result.head, result.edited, result.missingAssets.length], [hash, 0, 0]);
        for (const text of [...Object.values(files), edited.toString('latin1')]) {
            const bytes = Buffer.from(text, 'latin1');
            assert.ok(fresh.blobs.get(sha256(bytes)).equals(bytes));
        }
    } finally {
        await removeFixture(folder);
    }
});

test('what made a version can be recorded later without a new format', async () => {
    const harness = await createStore();
    const first = await commit(harness, 'one', [cube('lamp')]);
    const { hash: ignored, ...base } = await harness.store.readCommit(first.hash);
    const source = { type: 'agent', name: 'Helper', task: { id: 'a1' } };
    const { hash, text } = await encodeHistoryObject({ ...base, parents: [first.hash], message: 'Tidied', source });
    harness.blobs.set(hash, Buffer.from(text));
    await harness.store.setHead(0, { commit: hash, branch: 'main' });
    const fresh = await createStore();
    const result = await fresh.store.importRepository((await harness.store.exportRepository(0)).bytes);
    assert.deepEqual([result.head, result.edited], [hash, 0]);
    assert.deepEqual((await fresh.store.readCommit(hash)).source, source);
    assert.equal((await fresh.store.inspectAccess(hash)).level, 'full');
});

test('checkpoints sit beside the versions, are thinned, and are kept on request', async () => {
    const harness = await createStore();
    const first = await commit(harness, 'one', [cube('a')]);
    assert.equal((await commit(harness, 'same', [cube('a')], { checkpoint: true })).committed, false);
    const kept = await commit(harness, 'keep me', [cube('a', { n: -1 })], { checkpoint: true });
    await harness.store.keepCheckpoint(0, kept.hash);
    for (let n = 0; n < 35; n++) await commit(harness, `auto ${n}`, [cube('a', { n })], { checkpoint: true });
    const refs = harness.store.getLayerRefs(0);
    assert.equal(refs.head, first.hash, 'a checkpoint moves nothing');
    assert.ok(refs.checkpoints.length <= 31);
    assert.ok(refs.checkpoints.some(({ commit: hash, automatic }) => hash === kept.hash && !automatic));
    assert.ok(harness.store.retainedHashes().has(kept.hash));
    assert.equal((await harness.store.listCommits(0)).length, 1);
    assert.equal((await harness.store.listCheckpoints(0))[0].message, 'auto 34');
});

// --- samples ----------------------------------------------------------------
// Files as each released format wrote them. Never regenerate one: if it stops
// opening, or its Git commit changes, people's existing backups break.

async function openSample(stored, kind) {
    const sample = structuredClone(stored);
    const harness = await createStore({
        documents: new Map(Object.entries(sample.documents)),
        identity: { crypto: new CryptoManager(), key: sample.author },
        blobs: new Map(Object.entries(sample.blobs).map(([hash, text]) => [hash, Buffer.from(text, 'base64')])),
        kind
    });
    assert.equal(harness.store.unreadable, false);
    assert.deepEqual([...await harness.store._collectReachable()].sort(), [...harness.store.retainedHashes()].sort());
    for (const [id, gitCommit] of Object.entries(sample.gitCommits || { 0: sample.gitCommit })) {
        const { head } = harness.store.getLayerRefs(id);
        const signature = harness.store.getCommitSignature(head);
        assert.ok(await harness.store.verifyCommitSignature(head, signature, sample.author));
        const { bytes } = await harness.store.exportRepository(id, { label: 'sample' });
        assert.equal(new TextDecoder().decode(unzipSync(bytes)['sample/.git/refs/heads/main']).trim(), gitCommit);
        const back = await (await createStore({ kind })).store.importRepository(bytes);
        assert.deepEqual([back.head, back.edited, back.unsigned], [head, 0, 0]);
    }
    return harness.store;
}

test('the version 1 world sample still opens, verifies, and gives the same Git commit', async () => {
    const store = await openSample(worldV1);
    const { snapshot } = await store.materialize(store.getLayerRefs(0).head);
    assert.equal(snapshot.entities.length, worldV1.objects);
});

test('the version 1 sample of copied layers still opens and still names what it was copied from', async () => {
    const store = await openSample(copiesV1);
    const source = store.getLayerRefs(0).head;
    const names = async (head) => Object.keys((await store.readTree((await store.readCommit(head)).tree)).entities);
    const originals = await names(source);
    for (const [id, commit] of [[1, source], [2, null]]) {
        const { head, upstream } = store.getLayerRefs(id);
        const first = await store.firstVersion(head);
        assert.equal(first.commit.forkedFrom.commit, commit);
        assert.deepEqual(upstream, first.commit.forkedFrom);
        assert.deepEqual((await names(first.hash)).map(originalEntityId).sort(), originals.sort());
    }
    assert.match((await store.readCommit(store.getLayerRefs(1).head)).message, /^# A heading, and room {2}\n\n\nfor more$/);
});

test('the version 1 Prefab sample still opens as a Prefab', async () => {
    const store = await openSample(prefabV1, 'prefab');
    const [id] = Object.keys(prefabV1.gitCommits);
    const definitions = await Promise.all((await store.listCommits(id)).map(async ({ hash }) => (
        prefabFromHistoryRecord((await store.materialize(hash)).snapshot.entities[0])
    )));
    assert.deepEqual(definitions.map(({ name, revision }) => [name, revision]),
        [['Desk lamp 💡', 2], ['Lamp', 2], ['Lamp', undefined]], 'the first is the legacy shape');
    for (const definition of definitions) assert.equal(normalizeAnyPrefab(definition)?.id, id);
});

test('a version is found by its hash on any branch and however far back', async () => {
    const harness = await createStore();
    const first = await commit(harness, 'first', [cube('lamp')]);
    await harness.store.createBranch(0, 'idea');
    await harness.store.setHead(0, { commit: first.hash, branch: 'idea' });
    const idea = await commit(harness, 'idea', [cube('lamp', { color: '#00ff00' })]);
    await harness.store.setHead(0, { commit: first.hash, branch: 'main' });
    for (let i = 0; i < 205; i++) await commit(harness, `v${i}`, [cube('lamp', { step: i })]);
    const find = async (prefix) => (await harness.store.findCommits(0, prefix)).map(({ message }) => message);
    assert.deepEqual(await find(first.hash), ['first']);
    assert.deepEqual(await find(idea.hash.slice(0, 12)), ['idea']);
    assert.equal((await find('')).length, 207, 'each version once');
    assert.deepEqual(await find('0'.repeat(64)), []);
});

test('a version made in Git belongs to the history it continues', async () => {
    const harness = await createStore();
    const { hash, commit: recorded } = await commit(harness, 'first', [cube('lamp')]);
    const made = await encodeHistoryObject({ ...recorded, history: null, parents: [hash], source: { type: 'git' } });
    harness.blobs.set(made.hash, Buffer.from(made.text));
    assert.equal(await harness.store.historyIdOf(made.hash), recorded.history);
    const fresh = await createStore({ blobs: harness.blobs });
    await fresh.store.adoptHistory(3, { commit: made.hash, restored: true });
    assert.equal(fresh.store.getLayerRefs(3).id, recorded.history);
    await fresh.store.adoptHistory(4, { commit: made.hash });
    assert.notEqual(fresh.store.getLayerRefs(4).id, recorded.history, 'a fork is a history of its own');
});

test('a third provider can share the store without assuming string keys mean Prefabs', async () => {
    const provider = { kind: 'workspace', filePrefix: 'workspaces_' };
    const service = createHistoryService([provider]);
    assert.throws(() => createHistoryService([provider, { ...provider, kind: 'other' }]), /duplicate/);
    assert.throws(() => createHistoryService([provider, { ...provider, filePrefix: 'other_' }]), /duplicate/);
    const options = { service, kind: provider.kind };
    const harness = await createStore(options);
    const { store, blobs } = harness;
    const hash = sha256(PNG);
    blobs.set(hash, PNG);
    const file = (path) => ({ id: 'stable-id', type: 'file', data: { path, hash } });
    const record = async (path) => store.commit({
        layerId: 'workspace-1', snapshot: { entities: [file(path)] }, authorPublicKey: harness.key
    });
    const first = await record('before.png');
    await store.createBranch('workspace-1', 'before');
    const second = await record('subfolder/after.png');
    assert.deepEqual(second.changes.changed, ['stable-id']);
    assert.equal((await store.readCommit(first.hash)).kind, 'workspace');
    assert.ok(store.filename().startsWith(provider.filePrefix));
    assert.ok(store.collectForGC(new Set()).has(hash));
    const { bytes } = await store.exportRepository('workspace-1');
    const fresh = await createStore(options);
    const imported = await fresh.store.importRepository(bytes);
    assert.deepEqual([imported.head, imported.unsigned, imported.branches.length], [second.hash, 0, 2]);
    const restored = await fresh.store.materialize(imported.head);
    assert.deepEqual(restored.snapshot.entities, [file('subfolder/after.png')]);
    assert.deepEqual(fresh.blobs.get(hash), PNG);
    const worlds = (await createStore()).store;
    assert.equal(worlds.adoptState(store.captureState()), false);
    await assert.rejects(worlds.importRepository(bytes), /does not know/);
    await store.close();
    assert.equal(store.collectForGC(new Set()), null);
    await assert.rejects(record('closed.png'), /reloaded/);
});

test('signed provenance, dependency pins and coordinated version references round trip', async () => {
    const harness = await createStore();
    const pin = 'c'.repeat(64);
    harness.modules['core.inventory'] = { api: {
        findPrefabRevisionCommit: async (id, revision) => id === 'lamp' && revision === 7 ? pin : null
    } };
    const link = { definitionId: 'lamp', definitionRevision: 7, sourceRevisions: { lamp: 7, bulb: 1 } };
    const member = { kind: 'prefab', history: 'lamp-history', commit: pin };
    const changeSet = { id: 'project-1', members: [member] };
    const source = { type: 'agent', prompt: 'private' };
    const { hash } = await commit(harness, 'Project', [cube('table', { prefabInstance: link })], { changeSet, source });
    const { bytes, summary } = await harness.store.exportRepository(0, { currentOnly: true });
    assert.equal(summary.externalDependencies, 2);
    assert.equal(summary.allAssetBytesIncluded, true);
    assert.match(describeBackup(summary, bytes.length).map(({ text }) => text).join(), /Linked histories/);
    const fresh = await createStore();
    const imported = await fresh.store.importRepository(bytes);
    assert.equal(imported.unsigned, 0);
    assert.equal(imported.head, hash);
    const version = await fresh.store.readCommit(hash);
    assert.deepEqual(version.source, { type: 'agent' });
    assert.equal(version.authorPublicKey, harness.key);
    assert.deepEqual(version.changeSet, changeSet);
    assert.deepEqual(version.dependencies, [
        { kind: 'prefab', id: 'bulb', revision: 1 },
        { kind: 'prefab', id: 'lamp', revision: 7, commit: pin }
    ]);
    assert.equal(fresh.store.retainedHashes().has(pin), false);
    await assert.rejects(commit(harness, 'Bad link', [], {
        changeSet: { id: 'project-2', members: [{ ...member, commit: 'missing' }] }
    }), /change set member/);
    assert.equal(harness.store.getLayerRefs(0).head, hash);
});

test('preservation distinguishes a reference, a managed copy, and bytes verified for export', async () => {
    const harness = await createStore();
    const hash = sha256(PNG);
    const { hash: version } = await commit(harness, 'Picture', [cube('frame', { hash })]);
    const inspect = async () => (await harness.store.inspectPreservation(version)).assets[0].state;
    assert.equal(await inspect(), 'unknown');
    for (const [storageKind, state] of [['reference', 'referenced'], ['copy', 'preserved'], ['missing', 'missing']]) {
        harness.modules['core.storage'].api.getBlobStatus = async (key, options) => {
            assert.equal(key, hash);
            assert.equal(options.verifyReference, false);
            return { storageKind, available: storageKind !== 'missing' };
        };
        assert.equal(await inspect(), state);
    }
    harness.blobs.set(hash, Buffer.from('replacement'));
    const bad = await harness.store.exportRepository(0);
    assert.deepEqual(bad.summary.missingAssets, [hash]);
    assert.equal(bad.summary.allAssetBytesIncluded, false);
    harness.blobs.set(hash, PNG);
    assert.equal((await harness.store.exportRepository(0)).summary.allAssetBytesIncluded, true);
});

test('migrating a working copy cannot change stored payloads or Git identities', async () => {
    const harness = await createStore();
    const { hash } = await commit(harness, 'Legacy', [cube('box', {
        components: [{ type: 'timer', version: 1, properties: { seconds: 5 } }]
    })]);
    const before = await backUp(harness);
    const { snapshot, commit: original } = await harness.store.materialize(hash);
    const timer = snapshot.entities[0].data.components[0];
    timer.version = 2;
    timer.properties = { milliseconds: 5000 };
    snapshot.components.length = 0;
    original.parents.push('e'.repeat(64));
    const again = await harness.store.materialize(hash);
    assert.equal(again.snapshot.entities[0].data.components[0].properties.seconds, 5);
    assert.equal(again.snapshot.components.length, 1);
    assert.deepEqual(again.commit.parents, []);
    assert.equal((await backUp(harness)).tip, before.tip);
});

test('cleanup waits for the index to become durable', async () => {
    const { store } = await createStore();
    const pending = store.commit({ layerId: 0, snapshot: { entities: [cube('a')] } });
    assert.equal(store.collectForGC(new Set()), null);
    const { hash } = await pending;
    assert.ok(store.collectForGC(new Set()).has(hash));
});

async function openClone(harness, repo, layerId = 0) {
    const imported = await harness.store.importRepository(zipFolder(repo));
    await harness.store.adoptHistory(layerId, {
        commit: imported.head,
        branch: imported.branches[0].branch,
        branches: Object.fromEntries(imported.branches.map(({ hash, branch }) => [branch, hash])),
        restored: true
    });
    for (const { hash } of imported.branches) await harness.store.discardIncoming(hash);
    return imported;
}

test('two Git → Grid → Git pushes fast-forward a checked remote and keep native merges and files',
    { skip: !hasGit }, async (t) => {
        const first = await createStore();
        await commit(first, 'Start', [cube('lamp')]);
        const { folder, repo } = unpack((await backUp(first)).bytes);
        t.after(() => removeFixture(folder));
        const remote = path.join(folder, 'server.git');
        git(folder, 'clone', '--bare', repo, remote);
        git(remote, 'config', 'receive.fsckObjects', 'true');
        git(remote, 'config', 'receive.denyNonFastForwards', 'true');
        git(repo, 'remote', 'add', 'origin', remote);
        git(repo, 'switch', '-qc', 'feature/light');
        fs.writeFileSync(path.join(repo, 'README.md'), 'Team notes\n');
        fs.writeFileSync(path.join(repo, 'run.sh'), 'echo example\n');
        git(repo, 'add', '--chmod=+x', 'run.sh');
        git(repo, 'add', 'README.md');
        git(repo, 'commit', '-qm', 'Tools');
        const feature = git(repo, 'rev-parse', 'HEAD');
        git(repo, 'switch', '-q', 'main');
        const lamp = path.join(repo, git(repo, 'ls-files', 'objects'));
        for (const round of [1, 2]) {
            const edited = JSON.parse(fs.readFileSync(lamp, 'utf8'));
            edited.data.name = `Git ${round}`;
            fs.writeFileSync(lamp, JSON.stringify(edited));
            git(repo, 'commit', '-qam', 'Edit in Git', '--author=Collaborator <other@example.invalid>',
                '--date=2025-02-03T10:20:30+0545', '-m', 'Long body '.repeat(90));
            if (round === 1) git(repo, 'merge', '-q', 'feature/light', '-m', 'Combine');
            git(repo, 'push', '-q', '--all', 'origin');
            const tip = git(repo, 'rev-parse', 'HEAD');
            const gitLog = git(repo, 'rev-list', '--parents', 'main');
            const clone = path.join(folder, `clone${round}`);
            git(folder, 'clone', '-q', '--no-local', remote, clone);
            git(clone, 'gc', '-q', '--prune=now');
            // Untracked files, repository configuration and hooks are never carried forward.
            fs.writeFileSync(path.join(clone, 'private.txt'), 'local');
            fs.mkdirSync(path.join(clone, '.git/hooks'), { recursive: true });
            fs.writeFileSync(path.join(clone, '.git/hooks/post-commit'), 'local hook');
            const fresh = await createStore();
            const imported = await openClone(fresh, clone);
            assert.equal(fresh.store.getCommitSignature(imported.head), null);
            const reopened = await createStore(fresh);
            const snapshot = (await reopened.store.materialize(imported.head)).snapshot;
            assert.equal(snapshot.entities[0].data.name, `Git ${round}`);
            assert.equal((await backUp(reopened)).tip, tip, 'unmodified export preserves the exact tip');
            await commit(reopened, `Grid ${round}`, [cube('lamp', { name: `Grid ${round}` })]);
            const saved = await backUp(reopened);
            assert.equal(saved.summary.preservesGit, true);
            const copy = unpack(saved.bytes);
            t.after(() => removeFixture(copy.folder));
            assert.equal(git(copy.repo, 'fsck', '--strict', '--full'), '');
            assert.equal(git(copy.repo, 'status', '--porcelain'), '');
            assert.equal(git(copy.repo, 'rev-list', '--parents', 'main^'), gitLog);
            assert.equal(git(copy.repo, 'rev-parse', 'refs/remotes/origin/feature/light'), feature);
            assert.equal(git(copy.repo, 'branch', '--list', 'feature/light'), '');
            assert.equal(git(copy.repo, 'show', 'HEAD:README.md'), 'Team notes');
            assert.match(git(copy.repo, 'ls-tree', 'HEAD', 'run.sh'), /^100755 /);
            assert.equal(git(copy.repo, 'remote'), '');
            for (const file of ['private.txt', '.git/hooks/post-commit']) {
                assert.equal(fs.existsSync(path.join(copy.repo, file)), false);
            }
            git(copy.repo, 'push', '-q', remote, '--all');
            git(repo, 'pull', '-q', '--ff-only', 'origin', 'main');
            assert.equal(git(repo, 'rev-parse', 'HEAD'), saved.tip);
            assert.equal(JSON.parse(fs.readFileSync(lamp, 'utf8')).data.name, `Grid ${round}`);
        }
    });

test('a Grid merge continues the incoming Git side even across an unreadable intermediate commit',
    { skip: !hasGit }, async (t) => {
        const local = await createStore();
        await commit(local, 'Shared', [cube('lamp')]);
        const { folder, repo } = unpack((await backUp(local)).bytes);
        t.after(() => removeFixture(folder));
        const file = path.join(repo, git(repo, 'ls-files', 'objects'));
        const before = fs.readFileSync(file);
        fs.writeFileSync(file, 'unfinished');
        git(repo, 'commit', '-qam', 'Broken JSON');
        fs.writeFileSync(file, before);
        fs.writeFileSync(path.join(repo, 'notes'), 'keep me');
        git(repo, 'add', '-A');
        git(repo, 'commit', '-qm', 'Fixed');
        const tip = git(repo, 'rev-parse', 'HEAD');
        const ours = await commit(local, 'Meanwhile', [cube('lamp'), cube('desk')]);
        const incoming = await local.store.importRepository(zipFolder(repo));
        assert.equal(incoming.skipped.length, 1);
        const ourTip = (await backUp(local)).tip;
        await local.store.commitMerge({
            layerId: 0, ourHead: ours.hash, theirHead: incoming.head,
            merged: await local.store.readTree(ours.tree), message: 'Reconcile', authorPublicKey: local.key
        });
        await local.store.discardIncoming(incoming.head);
        const saved = await local.store.captureHistory(0);
        await local.store.dropLayer(0);
        assert.equal(local.store.retainedHashes().size, 0);
        await local.store.restoreHistory(0, saved);
        const output = unpack((await backUp(local)).bytes);
        t.after(() => removeFixture(output.folder));
        assert.equal(git(output.repo, 'log', '-1', '--format=%P'), `${ourTip} ${tip}`);
        assert.equal(git(output.repo, 'show', 'HEAD:notes'), 'keep me');
        assert.equal(git(output.repo, 'fsck', '--strict'), '');
        const snapshot = unpack((await backUp(local, { currentOnly: true })).bytes);
        t.after(() => removeFixture(snapshot.folder));
        assert.equal(git(snapshot.repo, 'rev-list', '--count', '--all'), '1');
        assert.equal(fs.existsSync(path.join(snapshot.repo, 'notes')), false);
        local.blobs.delete(sha256(Buffer.from('keep me')));
        await assert.rejects(backUp(local), /preserve Git history/);
    });

test('Git-only headers survive an amendment without changing Grid authorship or another layer',
    { skip: !hasGit }, async (t) => {
        const local = await createStore();
        const version = await commit(local, 'Start', [cube('lamp')]);
        const first = await backUp(local);
        const { folder, repo } = unpack(first.bytes);
        t.after(() => removeFixture(folder));
        // An opaque multi-line header exercises byte preservation. Neither
        // Grid nor this test treats the example as a verified Git signature.
        const header = 'gpgsig -----BEGIN SSH SIGNATURE-----\n example\n -----END SSH SIGNATURE-----';
        const body = git(repo, 'cat-file', 'commit', 'HEAD').replace('\n\n', `\n${header}\n\n`);
        const file = path.join(folder, 'body');
        fs.writeFileSync(file, body + '\n\nSigned-off-by: Pat Example <pat@example.invalid>\n');
        const amended = git(repo, 'hash-object', '-w', '-t', 'commit', file);
        git(repo, 'update-ref', 'HEAD', amended);
        const result = await local.store.importRepository(zipFolder(repo));
        assert.equal(result.head, version.hash);
        assert.equal(result.unsigned, 0);
        assert.equal((await backUp(local)).tip, first.tip, 'preview cannot substitute a different Git commit');
        await local.store.adoptHistory(1, { commit: result.head, restored: true });
        await local.store.discardIncoming(result.head);
        assert.equal((await backUp(local, { layerId: 1 })).tip, amended);
        assert.equal((await backUp(local)).tip, first.tip);
    });

test('Git file changes and deletions on one side survive a Grid merge', { skip: !hasGit }, async (t) => {
    const first = await createStore();
    await commit(first, 'Shared', [cube('lamp')]);
    const { folder, repo } = unpack((await backUp(first)).bytes);
    t.after(() => removeFixture(folder));
    fs.writeFileSync(path.join(repo, 'old.txt'), 'old');
    git(repo, 'add', 'old.txt');
    git(repo, 'commit', '-qm', 'File');
    const local = await createStore();
    await openClone(local, repo);
    const ours = await commit(local, 'Local', [cube('desk')]);
    git(repo, 'rm', '-q', 'old.txt');
    fs.writeFileSync(path.join(repo, 'README.md'), 'Edited');
    git(repo, 'commit', '-qam', 'Remove old file');
    const incoming = await local.store.importRepository(zipFolder(repo));
    await local.store.commitMerge({
        layerId: 0, ourHead: ours.hash, theirHead: incoming.head,
        merged: await local.store.readTree(ours.tree), message: 'Merge', authorPublicKey: local.key
    });
    const output = unpack((await backUp(local)).bytes);
    t.after(() => removeFixture(output.folder));
    assert.equal(git(output.repo, 'ls-files', 'old.txt'), '');
    assert.equal(git(output.repo, 'show', 'HEAD:README.md'), 'Edited');
    assert.equal(git(output.repo, 'rev-parse', 'HEAD^2'), git(repo, 'rev-parse', 'HEAD'));
});

test('a link cannot supply a Grid record or cause a partial import', { skip: !hasGit }, async (t) => {
    const original = await createStore();
    await commit(original, 'Start', [cube('lamp')]);
    const { folder, repo } = unpack((await backUp(original)).bytes);
    t.after(() => removeFixture(folder));
    git(repo, 'update-index', '--add', '--cacheinfo', '120000', git(repo, 'rev-parse', 'HEAD:README.md'), 'world.json');
    git(repo, 'commit', '-qm', 'Link');
    const fresh = await createStore();
    await assert.rejects(fresh.store.importRepository(zipFolder(repo)), /must be regular files/);
    assert.equal(fresh.writes.length, 0);
    assert.equal(fresh.blobs.size, 0);
});

test('dropping a Git branch releases files unique to it and keeps the remaining history',
    { skip: !hasGit }, async (t) => {
        const original = await createStore();
        await commit(original, 'Base', [cube('lamp')]);
        const { folder, repo } = unpack((await backUp(original)).bytes);
        t.after(() => removeFixture(folder));
        const tip = git(repo, 'rev-parse', 'main');
        git(repo, 'switch', '-qc', 'discard');
        const note = Buffer.from('branch-only');
        fs.writeFileSync(path.join(repo, 'draft.txt'), note);
        git(repo, 'add', 'draft.txt');
        git(repo, 'commit', '-qm', 'Unmerged');
        git(repo, 'switch', '-q', 'main');
        const local = await createStore();
        await openClone(local, repo);
        assert.ok(local.store.retainedHashes().has(sha256(note)));
        await local.store.deleteBranch(0, 'discard');
        assert.equal(local.store.retainedHashes().has(sha256(note)), false);
        assert.equal((await backUp(local)).tip, tip);
    });

test('a shallow clone with a symlink and uninitialized submodule pushes normally and deepens in place',
    { skip: !hasGit }, async (t) => {
        const original = await createStore();
        await commit(original, 'Grid base', [cube('lamp')]);
        const { folder, repo } = unpack((await backUp(original)).bytes);
        t.after(() => removeFixture(folder));
        const child = path.join(folder, 'child');
        git(folder, 'init', '-q', child);
        fs.writeFileSync(path.join(child, 'private.txt'), 'Do not include this repository');
        git(child, 'add', '.');
        git(child, 'commit', '-qm', 'Child');
        const pin = git(child, 'rev-parse', 'HEAD');
        const target = '../outside-the-repository';
        fs.writeFileSync(path.join(folder, 'target'), target);
        const linkBlob = git(repo, 'hash-object', '-w', path.join(folder, 'target'));
        git(repo, 'update-index', '--add', '--cacheinfo', '120000', linkBlob, 'alias');
        git(repo, 'commit', '-qm', 'Link');
        const linkCommit = git(repo, 'rev-parse', 'HEAD');
        git(repo, 'submodule', 'add', '-q', child, 'lib/widget');
        git(repo, 'commit', '-qm', 'Pin');
        const tip = git(repo, 'rev-parse', 'HEAD');
        const remote = path.join(folder, 'remote.git');
        git(folder, 'clone', '-q', '--bare', repo, remote);
        git(remote, 'config', 'receive.fsckObjects', 'true');
        git(remote, 'config', 'receive.denyNonFastForwards', 'true');
        const short = path.join(folder, 'short');
        git(folder, 'clone', '-q', '-c', 'core.symlinks=false', '--no-local', '--depth=1', remote, short);
        const local = await createStore();
        const imported = await openClone(local, short);
        assert.equal(imported.shallowGit, true);
        assert.equal(imported.symlinks, 1);
        assert.deepEqual(imported.submodules, [{ path: 'lib/widget', commit: pin, checkout: 'missing' }]);
        assert.match(describeImport(imported), /no checkout/);
        assert.equal(await local.store.hasShallowAncestor(imported.head), true);
        assert.equal((await local.store.diffCommit(imported.head)).shallow, true);
        assert.equal((await local.store.summarizeCommit(imported.head)).shallow, true);
        assert.equal((await backUp(local)).tip, tip);
        const next = await commit(local, 'After shallow import', [cube('lamp'), cube('desk')]);
        const saved = await backUp(local);
        assert.ok(saved.summary.shallowGit && saved.summary.incomplete);
        assert.deepEqual(saved.summary.submodules, imported.submodules);
        const notice = describeBackup(saved.summary, saved.bytes.length).map((block) => block.text).join(' ');
        assert.match(notice, /lib\/widget @/);
        assert.match(notice, /plain text/);
        assert.match(notice, /deeper clone/);
        const check = (backup, boundary) => {
            const copy = unpack(backup.bytes);
            t.after(() => removeFixture(copy.folder));
            const cwd = copy.repo;
            assert.equal(git(cwd, 'rev-parse', 'HEAD'), saved.tip);
            assert.equal(git(cwd, 'rev-parse', 'HEAD^'), tip);
            assert.equal(git(cwd, 'rev-parse', '--is-shallow-repository'), String(!!boundary));
            if (boundary) assert.equal(fs.readFileSync(path.join(cwd, '.git/shallow'), 'utf8').trim(), boundary);
            assert.equal(git(cwd, 'fsck', '--strict', '--full'), '');
            assert.equal(git(cwd, 'status', '--porcelain'), '');
            assert.equal(git(cwd, 'config', 'core.symlinks'), 'false');
            assert.equal(fs.lstatSync(path.join(cwd, 'alias')).isFile(), true);
            assert.equal(fs.readFileSync(path.join(cwd, 'alias'), 'utf8'), target);
            assert.equal(git(cwd, 'ls-tree', 'HEAD', 'alias'), `120000 blob ${linkBlob}\talias`);
            assert.equal(git(cwd, 'ls-tree', 'HEAD', 'lib/widget'), `160000 commit ${pin}\tlib/widget`);
            assert.equal(git(cwd, 'rev-parse', 'HEAD:.gitmodules'), git(repo, 'rev-parse', 'HEAD:.gitmodules'));
            assert.deepEqual(fs.readdirSync(path.join(cwd, 'lib/widget')), []);
            assert.equal(fs.existsSync(path.join(cwd, '.git/modules')), false);
            assert.throws(() => git(cwd, 'cat-file', '-e', pin));
            return cwd;
        };
        const output = check(saved, tip);
        git(output, 'push', '-q', remote, 'main');
        assert.equal(git(remote, 'rev-parse', 'main'), saved.tip);
        // Only an explicit Git operation checks out the disposable child.
        git(output, 'submodule', 'update', '--init', '-q');
        const nested = path.join(output, 'lib/widget');
        assert.equal(git(nested, 'rev-parse', 'HEAD'), pin);
        const preview = await createStore();
        const synced = await preview.store.importRepository(zipFolder(output));
        assert.equal(synced.submodules[0].checkout, 'matched');
        git(nested, 'commit', '-q', '--allow-empty', '-m', 'Different revision');
        const mismatch = await preview.store.importRepository(zipFolder(output));
        assert.equal(mismatch.submodules[0].checkout, 'different');
        assert.equal(mismatch.submodules[0].commit, pin);
        assert.ok(!preview.blobs.has(sha256(Buffer.from('Do not include this repository'))));
        // A deeper clone of the original repository, without the new Grid
        // commit, still fills the gap under it. Its tip is never adopted.
        const partial = path.join(folder, 'partial');
        git(folder, 'clone', '-q', '-c', 'core.symlinks=false', '--no-local', '--depth=2', repo, partial);
        const more = await local.store.importRepository(zipFolder(partial));
        assert.equal(more.head, imported.head);
        await local.store.discardIncoming(more.head);
        check(await backUp(local), linkCommit);
        git(partial, 'fetch', '-q', '--unshallow');
        const full = await local.store.importRepository(zipFolder(partial));
        assert.equal(full.head, imported.head);
        await local.store.discardIncoming(full.head);
        const reopened = await createStore(local);
        assert.equal(reopened.store.getLayerRefs(0).head, next.hash);
        assert.equal((await reopened.store.listCommits(0)).length, 4);
        assert.equal(await reopened.store.hasShallowAncestor(next.hash), false);
        const final = await backUp(reopened);
        assert.equal(final.summary.incomplete, false);
        const deep = check(final, null);
        const other = await createStore();
        const entire = await openClone(other, deep);
        assert.equal(entire.head, next.hash);
        assert.equal((await other.store.listCommits(0)).length, 4);
        assert.equal((await backUp(other)).tip, saved.tip);
        const single = await backUp(reopened, { currentOnly: true });
        assert.equal(single.summary.symlinks, 0);
        assert.deepEqual(single.summary.submodules, []);
        assert.equal(single.summary.shallowGit, false);
    });

test('a shallow Grid merge tip keeps its signature and both parents across a failed then successful deepening',
    { skip: !hasGit }, async (t) => {
        const original = await sampleHistory();
        const saved = await backUp(original);
        const { folder, repo } = unpack(saved.bytes);
        t.after(() => removeFixture(folder));
        const short = path.join(folder, 'short');
        git(folder, 'clone', '-q', '--no-local', '--depth=1', repo, short);
        const local = await createStore();
        const imported = await openClone(local, short);
        assert.equal(imported.unsigned, 0);
        assert.equal(await local.store.hasShallowAncestor(imported.head), true);
        const added = await commit(local, 'Local continuation', [cube('sky')]);
        const before = await backUp(local);
        assert.equal(before.summary.shallowGit, true);
        const storage = local.modules['core.storage'].api;
        const write = storage.saveFile;
        storage.saveFile = (name, data) => name === local.store.filename()
            ? { error: 'Rejected depth update' } : write(name, data);
        await assert.rejects(local.store.importRepository(saved.bytes), /Rejected depth update/);
        storage.saveFile = write;
        assert.equal((await backUp(local)).summary.shallowGit, true);
        assert.equal((await local.store.listCommits(0)).length, 2);
        const full = await local.store.importRepository(saved.bytes);
        await local.store.discardIncoming(full.head);
        const reopened = await createStore(local);
        const after = await backUp(reopened);
        assert.equal(after.tip, before.tip);
        assert.equal(after.summary.shallowGit, false);
        assert.equal(reopened.store.getLayerRefs(0).head, added.hash);
        assert.equal(await reopened.store.hasShallowAncestor(added.hash), false);
        const deep = unpack(after.bytes);
        t.after(() => removeFixture(deep.folder));
        assert.equal(git(deep.repo, 'rev-parse', 'HEAD^'), saved.tip);
        assert.equal(git(deep.repo, 'rev-list', '--parents', 'HEAD^'), git(repo, 'rev-list', '--parents', 'HEAD'));
        assert.equal(git(deep.repo, 'fsck', '--strict', '--full'), '');
    });

function extracted(t, backup) {
    const { folder, repo } = unpack(backup.bytes);
    t.after(() => removeFixture(folder));
    return repo;
}

async function gardenRepo(t) {
    const seed = await createStore();
    await commit(seed, 'Garden', [cube('lamp')]);
    return extracted(t, await backUp(seed));
}

test('detached HEAD stays detached, even at a shared tip, and a Grid edit leaves every branch in place',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        const branch = 'feature/éclairage+fog';
        git(repo, 'branch', branch);
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'On main');
        const before = git(repo, 'show-ref');
        for (const rev of ['main', 'main^']) {
            git(repo, 'switch', '-q', '--detach', rev);
            const local = await createStore();
            const imported = await local.store.importRepository(zipFolder(repo));
            assert.equal(imported.detached, true);
            await local.store.adoptHistory(0, { commit: imported.head, restored: true });
            const reopened = await createStore(local);
            assert.equal(reopened.store.getLayerRefs(0).branch, null);
            await commit(reopened, 'Detached edit', [cube('desk')]);
            const output = extracted(t, await reopened.store.exportRepository(0));
            assert.equal(git(output, 'branch', '--show-current'), '');
            assert.equal(git(output, 'show-ref'), before);
            assert.equal(git(output, 'rev-parse', 'HEAD^'), git(repo, 'rev-parse', rev));
            assert.equal(git(output, 'fsck', '--strict', '--full'), '');
        }
        git(repo, 'switch', '-q', branch);
        const local = await createStore();
        await openClone(local, repo);
        const reopened = await createStore(local);
        assert.equal(reopened.store.getLayerRefs(0).branch, branch);
        await commit(reopened, 'On feature', [cube('desk')]);
        const output = extracted(t, await reopened.store.exportRepository(0));
        assert.equal(git(output, 'branch', '--show-current'), branch);
        assert.equal(git(output, 'rev-parse', 'main'), git(repo, 'rev-parse', 'main'));
    });

test('remote tips, tag-only ancestry, nested annotated tags and notes survive packed refs, GC and reload',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        git(repo, 'notes', 'add', '-m', 'Review note');
        git(repo, 'switch', '--detach', '-q');
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'Remote ahead');
        git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
        git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
        git(repo, 'update-ref', 'refs/remotes/team/main', 'HEAD^');
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'Tag only');
        git(repo, 'tag', 'light');
        git(repo, 'tag', '-a', 'release/v1', '-m', 'Annotated tag');
        git(repo, 'tag', '-a', 'nested', 'release/v1', '-m', 'Outer tag');
        git(repo, 'switch', '-q', 'main');
        git(repo, 'gc', '-q');
        const expected = git(repo, 'show-ref', '-d');
        const fresh = await createStore();
        const read = await openClone(fresh, repo);
        assert.deepEqual([read.remotes, read.tags, read.notes], [3, 3, 1]);
        for (const hash of fresh.blobs.keys()) if (!fresh.store.retainedHashes().has(hash)) fresh.blobs.delete(hash);
        const reopened = await createStore(fresh);
        const output = extracted(t, await backUp(reopened));
        assert.equal(git(output, 'show-ref', '-d'), expected);
        assert.equal(git(output, 'notes', 'show'), 'Review note');
        assert.equal(git(output, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/main');
        assert.equal(git(output, 'fsck', '--strict', '--full'), '');
        assert.equal(git(output, 'remote'), '');
        const second = await createStore();
        await openClone(second, output);
        await commit(second, 'Local change', [cube('desk')]);
        const edited = extracted(t, await backUp(second));
        const others = (cwd) => git(cwd, 'for-each-ref', 'refs/tags', 'refs/remotes', 'refs/notes');
        assert.equal(others(edited), others(repo));
        const current = extracted(t, await backUp(second, { currentOnly: true }));
        assert.equal(others(current), '');
    });

test('an asset edited under an old hash follows the new bytes without changing the older version',
    { skip: !hasGit }, async (t) => {
        const seed = await sampleHistory();
        const repo = extracted(t, await backUp(seed));
        const changed = Buffer.from('a new picture');
        const hash = sha256(changed);
        fs.writeFileSync(path.join(repo, 'assets', seed.picture + '.png'), changed);
        git(repo, 'commit', '-qam', 'Replace image');
        const local = await createStore();
        const read = await openClone(local, repo);
        assert.equal(read.changedAssets, 1);
        const { snapshot, commit: tip } = await local.store.materialize(read.head);
        const picture = (value) => value.entities.find((entity) => entity.data.name === 'photo').data.hash;
        assert.equal(picture(snapshot), hash);
        assert.equal(picture((await local.store.materialize(tip.parents[0])).snapshot), seed.picture);
        assert.ok(local.blobs.get(hash).equals(changed));
        assert.equal(local.store.getCommitSignature(read.head), null);
        await commit(local, 'Unrelated', [...snapshot.entities, cube('desk')]);
        const out = extracted(t, await backUp(local));
        assert.equal(git(out, 'rev-parse', 'HEAD^'), git(repo, 'rev-parse', 'HEAD'));
        assert.equal(git(out, 'show', 'HEAD:assets/' + hash), changed.toString());
        assert.equal(git(out, 'ls-files', 'assets/' + seed.picture + '.png'), '');
    });

test('LFS pointers survive an ordinary edit and are never stored as the promised attachment',
    { skip: !hasGit }, async (t) => {
        const seed = await withMissingFile();
        const repo = extracted(t, await backUp(seed));
        const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + seed.hash + '\nsize 27\n';
        fs.mkdirSync(path.join(repo, 'assets'));
        fs.writeFileSync(path.join(repo, 'assets', seed.hash), pointer);
        git(repo, 'add', 'assets');
        git(repo, 'commit', '-qm', 'LFS');
        const local = await createStore();
        const read = await openClone(local, repo);
        assert.equal(read.lfsPointers, 1);
        assert.ok(read.missingAssets.includes(seed.hash));
        assert.equal(local.blobs.has(seed.hash), false);
        local.blobs.set(seed.hash, LOST);
        await commit(local, 'Add desk', [seed.photo, cube('desk')]);
        const backup = await backUp(local);
        assert.equal(backup.summary.allAssetBytesIncluded, false);
        assert.match(JSON.stringify(describeBackup(backup.summary, backup.bytes.length)), /Git LFS/);
        const out = extracted(t, backup);
        assert.equal(git(out, 'show', 'HEAD:assets/' + seed.hash), pointer.trim());
        assert.equal(git(out, 'rev-parse', 'HEAD^'), git(repo, 'rev-parse', 'HEAD'));
        assert.equal(git(out, 'fsck', '--strict', '--full'), '');
    });

test('a conflict outside Grid stops a merge before any ref or storage write', { skip: !hasGit }, async (t) => {
    const repo = await gardenRepo(t);
    git(repo, 'switch', '-qc', 'other');
    fs.writeFileSync(path.join(repo, 'README.md'), 'Their edit');
    git(repo, 'commit', '-qam', 'Theirs');
    git(repo, 'switch', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'README.md'), 'My edit');
    git(repo, 'commit', '-qam', 'Ours');
    const local = await createStore();
    await openClone(local, repo);
    const refs = local.store.getLayerRefs(0);
    const writes = local.writes.length;
    const blobs = local.blobs.size;
    await assert.rejects(local.store.preflightGitMerge(0, refs.branches.other), /README.md/);
    await assert.rejects(local.store.commitMerge({
        layerId: 0, ourHead: refs.head, theirHead: refs.branches.other, merged: {}
    }), /README.md/);
    assert.deepEqual(local.store.getLayerRefs(0), refs);
    assert.deepEqual([local.blobs.size, local.writes.length], [blobs, writes]);
    assert.equal((await backUp(local)).tip, git(repo, 'rev-parse', 'HEAD'));
});

test('portable paths reject device names and invalid components without changing Git identities', async () => {
    const { checkGitPath, checkPortablePaths, validGitBranch } = await import('../src/modules/core/history/GitFormat.js');
    for (const part of ['CON', 'aux.json', 'PrN.txt', 'NUL .bin', 'LPT³', 'CoM1.foo', 'CONOUT$',
        'a?b', 'a|b', 'a*b', 'a"b', '<a>', 'x'.repeat(256), 'ø'.repeat(128)]) {
        assert.throws(() => checkGitPath('a/' + part + '/item'), /Unsafe path/);
        assert.equal(validGitBranch('feature/' + part), false);
    }
    for (const name of ['auxiliary', 'com10', 'null.txt', 'a b', 'ø'.repeat(127)]) checkGitPath(name);
    for (const names of [['Art/a', 'art/b'], ['é/a', 'e\u0301/b']]) {
        assert.throws(() => checkPortablePaths(names, 'Conflicting folders'), /Conflicting folders/);
    }
    checkPortablePaths(['e\u0301/a', 'e\u0301/b'], 'Conflicting folders');
    const local = await createStore();
    await commit(local, 'Garden', [cube('lamp')]);
    const first = await local.store.exportRepository(0);
    const backup = await local.store.exportRepository(0, { label: 'NUL.txt' });
    assert.equal(backup.filename, 'grid-history-git.zip');
    assert.deepEqual(backup.bytes, first.bytes);
    const long = await local.store.exportRepository(0, { label: 'a'.repeat(47) + '.txt' });
    assert.ok(Object.keys(unzipSync(long.bytes)).every(name => name.startsWith('a'.repeat(47) + '/')));
});

test('full backup limits and ref safety apply before producing an unreadable ZIP', async () => {
    const local = await createStore();
    await commit(local, 'Garden', [cube('lamp')]);
    for (let i = 1; i < 32; i++) await local.store.createBranch(0, 'alias-' + i);
    const fresh = await createStore();
    const accepted = await fresh.store.importRepository((await local.store.exportRepository(0)).bytes);
    assert.equal(accepted.branches.length, 32);
    await local.store.createBranch(0, 'extra');
    await assert.rejects(local.store.exportRepository(0), /32 local branches/);
    const current = await local.store.exportRepository(0, { currentOnly: true });
    assert.equal(current.summary.branches.length, 1);
    const files = unzipSync(current.bytes);
    const main = Object.keys(files).find((name) => name.endsWith('refs/heads/main'));
    for (const bad of ['../hooks/pre-commit', 'constructor', 'MAIN', 'main/two', 'bad.lock']) {
        const original = { ...files, [main.slice(0, -4) + bad]: files[main] };
        await assert.rejects(fresh.store.importRepository(zipSync(original)), /Git ref/);
    }
});

test('linked worktrees and missing promised objects fail before storing anything', { skip: !hasGit }, async (t) => {
    const repo = await gardenRepo(t);
    const linked = path.join(path.dirname(repo), 'worktree');
    git(repo, 'worktree', 'add', '-q', '--detach', linked);
    const local = await createStore();
    await assert.rejects(local.store.importRepository(zipFolder(linked)), /linked worktree/);
    git(repo, 'config', 'remote.origin.promisor', 'true');
    const full = zipFolder(repo);
    const files = unzipSync(full);
    for (const name of Object.keys(files)) if (name.endsWith('.pack') || name.endsWith('.idx')) delete files[name];
    await assert.rejects(local.store.importRepository(zipSync(files)), /partial clone/);
    assert.equal(local.blobs.size, 0);
    assert.equal((await local.store.importRepository(full)).partial, true);
});

test('staged, unstaged and untracked changes stay out of history and import warns about the boundary',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        fs.writeFileSync(path.join(repo, 'README.md'), 'Staged');
        git(repo, 'add', 'README.md');
        fs.appendFileSync(path.join(repo, 'README.md'), 'Unstaged');
        fs.writeFileSync(path.join(repo, 'private.txt'), 'Local');
        const local = await createStore();
        const read = await openClone(local, repo);
        assert.match(describeImport(read), /committed files only/);
        const out = extracted(t, await backUp(local));
        assert.equal(git(out, 'status', '--porcelain'), '');
        assert.equal(git(out, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'HEAD'));
        assert.equal(fs.existsSync(path.join(out, 'private.txt')), false);
    });

// Every provider must survive the same staged workflow. Add an example
// here before a new owner starts writing durable history.
const fileService = createHistoryService([fileHistoryProvider]);
const fileRecord = (path, hash, id = 'stable-id') => ({ id, type: 'file', data: { path, hash } });
for (const { kind, key, service, record } of [
    { kind: 'world', key: 0, record: (name, hash) => cube('art', { name, hash }) },
    { kind: 'prefab', key: 'chair', record: (name, hash) => ({
        id: 'chair', type: 'prefab:definition', data: { name, revision: 1, data: { hash } }
    }) },
    { kind: 'files', key: 'library', service: fileService, record: fileRecord }
]) {
    test(kind + ' history preserves identity through a rename, Git edit, reload and fast-forward',
        { skip: !hasGit }, async (t) => {
            const profile = { kind, service };
            const owner = await createStore(profile);
            const save = async (local, name, bytes) => {
                const hash = sha256(bytes);
                local.blobs.set(hash, bytes);
                return local.store.commit({
                    layerId: key, authorPublicKey: local.key, snapshot: { entities: [record(name, hash)] }
                });
            };
            const first = await save(owner, 'before.png', PNG);
            const renamed = await save(owner, 'art/after.png', PNG);
            assert.deepEqual(renamed.changes.changed, [record('', '').id]);
            const repo = extracted(t, await owner.store.exportRepository(key));
            git(repo, 'tag', '-a', 'before', '-m', 'Before rename', 'HEAD^');
            fs.writeFileSync(path.join(repo, 'README.md'), 'From Git');
            git(repo, 'commit', '-qam', 'Native');
            const fresh = await createStore(profile);
            const opened = await openClone(fresh, repo, key);
            assert.equal(opened.unsigned, 1);
            assert.equal(fresh.store.getCommitSignature(first.hash), owner.store.getCommitSignature(first.hash));
            const local = await createStore({ ...fresh, ...profile });
            await save(local, 'art/after.png', LOST);
            assert.deepEqual((await local.store.materialize(first.hash)).snapshot.entities,
                (await owner.store.materialize(first.hash)).snapshot.entities);
            for (const bytes of [PNG, LOST]) assert.ok(local.store.collectForGC(new Set()).has(sha256(bytes)));
            const full = extracted(t, await local.store.exportRepository(key));
            assert.equal(git(full, 'fsck', '--strict', '--full'), '');
            assert.equal(git(full, 'rev-parse', 'HEAD^'), git(repo, 'rev-parse', 'HEAD'));
            assert.equal(git(full, 'rev-parse', 'before'), git(repo, 'rev-parse', 'before'));
            assert.equal(git(full, 'show', 'HEAD:README.md'), 'From Git');
            const remote = path.join(path.dirname(repo), 'origin.git');
            git(repo, 'clone', '--bare', '-q', repo, remote);
            git(remote, 'config', 'receive.denyNonFastForwards', 'true');
            git(remote, 'config', 'receive.fsckObjects', 'true');
            git(full, 'push', '-q', remote, 'main');
            assert.equal(git(remote, 'rev-parse', 'main'), git(full, 'rev-parse', 'HEAD'));
            const current = extracted(t, await local.store.exportRepository(key, { currentOnly: true }));
            assert.equal(git(current, 'rev-list', '--all', '--count'), '1');
            assert.equal(git(current, 'tag'), '');
        });
}

test('an opt-in file provider validates stable IDs, paths and content on local and imported writes', async () => {
    const local = await createStore({ service: fileService, kind: 'files' });
    const file = fileRecord('folder/image.png', sha256(PNG));
    for (const entities of [
        [fileRecord('../outside', sha256(PNG))], [fileRecord('image', 'wrong')],
        [file, fileRecord('other', sha256(PNG))], [file, fileRecord('Folder/Image.png', sha256(PNG), 'other')],
        [file, fileRecord('folder', sha256(PNG), 'other')]
    ]) {
        await assert.rejects(local.store.commit({ layerId: 'library', snapshot: { entities } }), /file|path/i);
    }
    assert.equal(local.writes.length, 0);
    const sender = await createStore({ service: fileService, kind: 'files' });
    await sender.store.commit({ layerId: 'library', snapshot: { entities: [file] } });
    const zip = unzipSync((await sender.store.exportRepository('library')).bytes);
    const files = Object.fromEntries(Object.entries(zip).filter(([key]) => !key.includes('/.git/')));
    const key = Object.keys(files).find((name) => name.includes('/objects/'));
    files[key] = new TextEncoder().encode(JSON.stringify(fileRecord('/absolute', sha256(PNG))));
    await assert.rejects(local.store.importRepository(zipSync(files)), /Unsafe path/);
    assert.equal(local.blobs.size, 0);
});

test('one-sided Git file edits on divergent branches use the shared base during merge preview',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        git(repo, 'switch', '-qc', 'edit');
        fs.writeFileSync(path.join(repo, 'README.md'), 'A change on one side');
        git(repo, 'commit', '-qam', 'Edit');
        git(repo, 'switch', '-q', 'main');
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'Unrelated');
        const local = await createStore();
        await openClone(local, repo);
        const { head, branches } = local.store.getLayerRefs(0);
        await local.store.commitMerge({
            layerId: 0, ourHead: head, theirHead: branches.edit,
            merged: await local.store.readTree((await local.store.readCommit(head)).tree)
        });
        const output = extracted(t, await backUp(local));
        assert.equal(git(output, 'show', 'HEAD:README.md'), 'A change on one side');
        assert.equal(git(output, 'fsck', '--strict', '--full'), '');
    });

test('a detached repository with no named refs still opens in Git', { skip: !hasGit }, async (t) => {
    const repo = await gardenRepo(t);
    git(repo, 'switch', '-q', '--detach');
    git(repo, 'branch', '-D', 'main');
    const local = await createStore();
    const imported = await local.store.importRepository(zipFolder(repo));
    await local.store.adoptHistory(0, { commit: imported.head, restored: true });
    const output = extracted(t, await local.store.exportRepository(0));
    assert.equal(git(output, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'HEAD'));
    assert.equal(git(output, 'for-each-ref'), '');
    assert.equal(git(output, 'fsck', '--strict', '--full'), '');
});

test('incoming notes and remote refs can fast-forward, but a moved tag stops the merge',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        git(repo, 'tag', 'v1');
        git(repo, 'notes', 'add', '-m', 'One');
        git(repo, 'update-ref', 'refs/remotes/team/main', 'HEAD');
        const local = await createStore();
        await openClone(local, repo);
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'Two');
        git(repo, 'notes', 'add', '-m', 'Two');
        git(repo, 'update-ref', 'refs/remotes/team/main', 'HEAD');
        const next = await local.store.importRepository(zipFolder(repo));
        const refs = local.store.getLayerRefs(0);
        await local.store.commitMerge({
            layerId: 0, ourHead: refs.head, theirHead: next.head,
            merged: await local.store.readTree((await local.store.readCommit(next.head)).tree)
        });
        await local.store.discardIncoming(next.head);
        const output = extracted(t, await backUp(local));
        assert.equal(git(output, 'notes', 'show', 'HEAD^2'), 'Two');
        assert.equal(git(output, 'rev-parse', 'refs/remotes/team/main'), git(repo, 'rev-parse', 'HEAD'));
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'Three');
        git(repo, 'tag', '-f', 'v1');
        const moved = await local.store.importRepository(zipFolder(repo));
        await assert.rejects(local.store.preflightGitMerge(0, moved.head), /refs\/tags\/v1/);
    });

const { snapshotRepository, registerHistoryRepository, windowsFileOrigin } = await import('../electron/history-repository.js');
const { lfsPath, pointerBytes } = await import('../shared/git-lfs.js');
const hasLfs = hasGit && spawnSync('git', ['lfs', 'version']).status === 0;

test('pending repositories survive queue pressure, shared heads, restart and selective dismissal',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        const local = await createStore();
        git(repo, 'switch', '-qc', 'unique');
        git(repo, 'commit', '-qm', 'only here', '--allow-empty');
        git(repo, 'switch', '-q', 'main');
        git(repo, 'tag', 'first-copy');
        const first = await local.store.importRepository(zipFolder(repo));
        const side = first.branches.find(entry => entry.branch === 'unique').hash;
        git(repo, 'tag', '-d', 'first-copy');
        git(repo, 'branch', '-D', 'unique');
        for (let i = 1; i < 32; i++) git(repo, 'branch', 'copy-' + i);
        const bytes = zipFolder(repo);
        for (let i = 0; i < 8; i++) await local.store.importRepository(bytes);
        const reopened = await createStore(local);
        assert.equal(reopened.store.listIncoming().length, 258);
        assert.ok(reopened.store.retainedHashes().has(side));
        const before = reopened.writes.length;
        await assert.rejects(reopened.store.importRepository(bytes), /queue is full/);
        assert.equal(reopened.writes.length, before);
        await reopened.store.adoptHistory(0, { commit: first.head, restored: true, importId: first.importId });
        const out = extracted(t, await backUp(reopened));
        assert.equal(git(out, 'tag'), 'first-copy');
        assert.equal(git(out, 'branch', '--list', 'copy-1'), '');
        await reopened.store.discardIncoming(first.head, first.importId);
        assert.equal(reopened.store.listIncoming().length, 257);
        assert.equal(await reopened.store.discardIncoming(first.head, first.importId), false);
        const { importId } = reopened.store.listIncoming()[0];
        await reopened.store.adoptHistory(1, { commit: first.head, restored: true, importId, importedBranch: 'copy-3' });
        assert.equal(reopened.store.getLayerRefs(1).branch, 'copy-3');
        await reopened.store.discardIncoming(first.head, importId, 'copy-3');
        assert.equal(reopened.store.listIncoming().length, 256);
    });

test('current-only LFS exports use verified portable objects and keep tracking new Grid assets',
    { skip: !hasGit }, async (t) => {
        const seed = await withMissingFile();
        seed.blobs.set(seed.hash, LOST);
        await assert.rejects(seed.store.exportRepository(0, { lfs: true }), /current-only/);
        const backup = await seed.store.exportRepository(0, { currentOnly: true, lfs: true });
        assert.equal(backup.summary.allAssetBytesIncluded, true);
        assert.equal(backup.summary.lfsBytes, LOST.length);
        const repo = extracted(t, backup);
        const native = git(repo, 'rev-parse', 'HEAD');
        const payload = path.join(repo, '.git', lfsPath(seed.hash));
        assert.deepEqual(fs.readFileSync(payload), LOST);
        assert.match(git(repo, 'show', 'HEAD:assets/' + seed.hash), /oid sha256:/);
        const fresh = await createStore();
        fs.writeFileSync(payload, Buffer.alloc(LOST.length));
        await assert.rejects(fresh.store.importRepository(zipFolder(repo)), /does not match/);
        assert.equal(fresh.blobs.size, 0);
        fs.writeFileSync(payload, LOST);
        const read = await openClone(fresh, repo);
        assert.deepEqual(read.missingLfs, []);
        const reopened = await createStore(fresh);
        assert.ok(reopened.store.retainedHashes().has(seed.hash));
        const hash = sha256(PNG);
        reopened.blobs.set(hash, PNG);
        await commit(reopened, 'Replacement picture', [cube('photo', { hash })]);
        const saved = await backUp(reopened);
        const out = extracted(t, saved);
        assert.equal(saved.summary.lfsPointers, 2);
        assert.equal(git(out, 'rev-parse', 'HEAD^'), native);
        assert.equal(git(out, 'show', 'HEAD:assets/' + hash + '.png'), Buffer.from(pointerBytes(hash, PNG.length)).toString().trim());
        assert.deepEqual(fs.readFileSync(path.join(out, '.git', lfsPath(hash))), PNG);
        assert.equal(git(out, 'fsck', '--strict', '--full'), '');
        if (hasLfs) {
            git(out, 'lfs', 'install', '--local', '--skip-repo');
            git(out, 'lfs', 'fsck', '--pointers');
            git(out, 'lfs', 'fsck', '--objects');
            git(out, 'lfs', 'checkout');
            assert.deepEqual(fs.readFileSync(path.join(out, 'assets', hash + '.png')), PNG);
            assert.equal(git(out, 'status', '--porcelain'), '');
        }
    });

test('a tag-only LFS file outside assets is disclosed, repairable and retained offline',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        const hash = sha256(LOST);
        git(repo, 'switch', '-qc', 'draft');
        fs.writeFileSync(path.join(repo, 'model.psd'), pointerBytes(hash, LOST.length));
        git(repo, 'add', 'model.psd');
        git(repo, 'commit', '-qm', 'source');
        git(repo, 'tag', '-am', 'Drawing', 'drawing');
        git(repo, 'switch', '-q', 'main');
        git(repo, 'branch', '-D', 'draft');
        git(repo, 'notes', 'add', '-m', 'preserve');
        const local = await createStore();
        const read = await openClone(local, repo);
        assert.deepEqual(read.missingLfs, [hash]);
        assert.match(describeImport(read), /0 of 1 Git LFS/);
        assert.equal((await backUp(local)).summary.allAssetBytesIncluded, false);
        const file = path.join(repo, '.git', lfsPath(hash));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, LOST);
        const { bytes } = await snapshotRepository(repo);
        const complete = await local.store.importRepository(bytes);
        assert.deepEqual(complete.missingLfs, []);
        await local.store.discardIncoming(complete.head, complete.importId);
        const reopened = await createStore(local);
        assert.ok(reopened.store.retainedHashes().has(hash));
        const saved = await backUp(reopened);
        assert.equal(saved.summary.allAssetBytesIncluded, true);
        const out = extracted(t, saved);
        assert.equal(git(out, 'show-ref'), git(repo, 'show-ref'));
        assert.deepEqual(fs.readFileSync(path.join(out, '.git', lfsPath(hash))), LOST);
    });

test('tracking matches Git path rules and nested overrides without running arbitrary filters', async () => {
    const { assetFilter } = await import('../src/modules/core/history/GitAttributes.js');
    const rules = new Map([
        ['.gitattributes', { bytes: Buffer.from('assets/** filter=lfs\n') }],
        ['assets/.gitattributes', { bytes: Buffer.from('*.png -filter\n/a[0-9]?.png filter=lfs\n') }]
    ]);
    const match = assetFilter(rules);
    assert.equal(match('assets/a2c.png'), true);
    assert.equal(match('assets/still.png'), false);
    assert.equal(match('assets/more/mesh.obj'), true);
    assert.equal(match('other/mesh.obj'), false);
    rules.set('.gitattributes', { bytes: Buffer.from('* filter=custom') });
    assert.throws(() => assetFilter(rules)('assets/x.bin'), /custom Git filters/);
});

test('linked and sparse checkout imports use the selected HEAD and ignore the index and worktree',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        const linked = path.join(path.dirname(repo), 'second checkout');
        git(repo, 'worktree', 'add', '-q', '-b', 'side', linked);
        git(linked, 'commit', '-qm', 'Side', '--allow-empty');
        git(linked, 'sparse-checkout', 'set', '--cone', 'missing');
        fs.writeFileSync(path.join(linked, 'unsaved.txt'), 'never included');
        git(linked, 'add', 'unsaved.txt');
        const status = git(linked, 'status', '--porcelain');
        await assert.rejects(snapshotRepository(linked), /not granted/);
        // Windows TEMP may use an 8.3 alias. Git writes the expanded path.
        const common = await fs.promises.realpath(path.join(repo, '.git'));
        const result = await snapshotRepository(linked, { allowShared: async folder => {
            assert.equal(folder, common);
            return true;
        } });
        assert.equal(result.linked, true);
        assert.deepEqual(result.occupied, ['main']);
        const local = await createStore();
        const read = await local.store.importRepository(result.bytes);
        await local.store.adoptHistory(0, { commit: read.head, restored: true });
        const out = extracted(t, await backUp(local));
        assert.equal(git(out, 'show-ref'), git(repo, 'show-ref'));
        assert.equal(git(out, 'branch', '--show-current'), 'side');
        assert.equal(git(out, 'ls-files', 'unsaved.txt'), '');
        assert.equal(git(linked, 'status', '--porcelain'), status);
        assert.equal(git(out, 'fsck', '--strict', '--full'), '');
        // Git for Windows hides the worktree pointer. Create the broken
        // fixture separately so we never need to overwrite that file.
        const broken = path.join(path.dirname(repo), 'broken checkout');
        fs.mkdirSync(broken);
        fs.writeFileSync(path.join(broken, '.git'), 'gitdir: ' + path.join(common, 'worktrees', 'absent'));
        await assert.rejects(snapshotRepository(broken, { allowShared: async () => true }), /incomplete/);
    });

test('a partial checkout fetches only with consent, detects concurrent updates and reopens offline',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        const clone = path.join(path.dirname(repo), 'filtered');
        git(repo, 'config', 'uploadpack.allowFilter', 'true');
        git(repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
        git(repo, 'clone', '-q', '--no-local', '--filter=blob:none', '--no-checkout', repo, clone);
        git(clone, 'remote', 'set-url', 'origin', pathToFileURL(fs.realpathSync.native(repo)).href);
        const packs = () => fs.readdirSync(path.join(clone, '.git/objects/pack')).sort();
        const initial = packs();
        await assert.rejects(snapshotRepository(clone), /needs more Git objects/);
        if (process.platform === 'win32') {
            const junction = path.join(fs.realpathSync.native(path.dirname(repo)), 'linked origin');
            fs.symlinkSync(repo, junction, 'junction');
            const origin = git(clone, 'remote', 'get-url', 'origin');
            git(clone, 'remote', 'set-url', 'origin', pathToFileURL(junction).href);
            await assert.rejects(snapshotRepository(clone, { allowFetch: async () => true }), /junctions/);
            git(clone, 'remote', 'set-url', 'origin', origin);
        }
        await assert.rejects(snapshotRepository(clone, { allowFetch: async () => {
            git(clone, 'branch', 'concurrent');
            return true;
        } }), /changed during import/);
        const result = await snapshotRepository(clone, { allowFetch: async ({ kind, remote, count }) => {
            assert.equal(kind, 'Git');
            assert.equal(remote, pathToFileURL(fs.realpathSync.native(repo)).href);
            assert.ok(count > 0);
            return true;
        } });
        assert.equal(result.partial, true);
        assert.deepEqual(result.fetched, ['Git']);
        assert.deepEqual(packs(), initial);
        const local = await createStore();
        const read = await local.store.importRepository(result.bytes);
        await local.store.adoptHistory(0, { commit: read.head, restored: true });
        fs.renameSync(repo, repo + '-offline');
        const out = extracted(t, await backUp(await createStore(local)));
        assert.equal(git(out, 'show-ref'), git(clone, 'show-ref'));
        assert.equal(git(out, 'fsck', '--strict', '--full'), '');
    });

test('real Git LFS transfer to a local origin and back keeps Git commits and the source cache intact',
    { skip: !hasLfs }, async (t) => {
        const seed = await withMissingFile();
        const repo = extracted(t, await backUp(seed));
        git(repo, 'lfs', 'install', '--local', '--skip-repo');
        git(repo, 'lfs', 'track', 'assets/**');
        fs.mkdirSync(path.join(repo, 'assets'));
        fs.writeFileSync(path.join(repo, 'assets', seed.hash), LOST);
        git(repo, 'add', 'assets', '.gitattributes');
        git(repo, 'commit', '-qm', 'Start tracking');
        const local = await createStore();
        await openClone(local, repo);
        const hash = sha256(PNG);
        local.blobs.set(hash, PNG);
        await commit(local, 'Add image', [cube('photo', { hash })]);
        const out = extracted(t, await backUp(local));
        git(out, 'lfs', 'install', '--local', '--skip-repo');
        git(out, 'lfs', 'fsck', '--pointers');
        const remote = path.join(path.dirname(repo), 'remote.git');
        git(repo, 'init', '-q', '--bare', remote);
        // Windows TEMP can contain an 8.3 alias. Use the real directory
        // spelling for the approved endpoint, as in the partial clone test.
        const origin = pathToFileURL(fs.realpathSync.native(remote)).href;
        git(out, 'remote', 'add', 'origin', origin);
        git(out, 'lfs', 'push', '--all', 'origin');
        git(out, 'push', '-q', 'origin', 'main');
        const file = path.join(out, '.git', lfsPath(hash));
        fs.unlinkSync(file);
        const offline = await snapshotRepository(out);
        assert.deepEqual((await (await createStore()).store.importRepository(offline.bytes)).missingLfs, [hash]);
        const result = await snapshotRepository(out, { allowFetch: async ({ kind, count, remote }) => {
            assert.equal(remote, origin);
            return kind === 'Git LFS' && count === 1;
        } });
        assert.deepEqual(result.fetched, ['Git LFS']);
        assert.equal(fs.existsSync(file), false);
        const restored = await createStore();
        const read = await restored.store.importRepository(result.bytes);
        assert.deepEqual(read.missingLfs, []);
        assert.deepEqual(restored.blobs.get(hash), PNG);
        await restored.store.adoptHistory(0, { commit: read.head, restored: true });
        const copy = extracted(t, await backUp(restored));
        assert.equal(git(copy, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'main'));
        git(copy, 'lfs', 'fsck', '--objects');
    });

test('desktop selection is single-use, main-window-only and cancelled by navigation', async (t) => {
    const { EventEmitter } = await import('node:events');
    const win = { webContents: new EventEmitter(), isDestroyed: () => false };
    let handle;
    let finish;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-picker-'));
    t.after(() => removeFixture(root));
    registerHistoryRepository({
        ipcMain: { handle(name, fn) { assert.equal(name, 'grid:history-repository'); handle = fn; } },
        auth: event => event === win ? win : null, generation: () => 1,
        home: os.homedir(), dataDir: fs.realpathSync(root),
        dialog: { showOpenDialog: () => new Promise(resolve => { finish = resolve; }) }
    });
    await assert.rejects(handle({}), /unavailable/);
    const pending = handle(win);
    await assert.rejects(handle(win), /unavailable/);
    win.webContents.emit('did-start-loading');
    finish({ canceled: false, filePaths: [root] });
    assert.equal(await pending, null);
    assert.equal(win.webContents.listenerCount('destroyed'), 0);
    const forbidden = handle(win);
    finish({ canceled: false, filePaths: [root] });
    await assert.rejects(forbidden, /outside Grid data/);
});

test('native snapshots reject redirected metadata, incomplete writes and incompatible formats',
    { skip: !hasGit }, async (t) => {
        const repo = await gardenRepo(t);
        const dot = path.join(repo, '.git');
        const lock = path.join(dot, 'refs/heads/main.lock');
        fs.writeFileSync(lock, '');
        await assert.rejects(snapshotRepository(repo), /updating refs/);
        fs.unlinkSync(lock);
        await assert.rejects(snapshotRepository(repo, { current: () => false }), /cancelled/);
        const bundle = path.join(path.dirname(repo), 'archive.bundle');
        git(repo, 'bundle', 'create', bundle, '--all');
        await assert.rejects(snapshotRepository(bundle));
        const sha = path.join(path.dirname(repo), 'sha');
        if (spawnSync('git', ['init', '--object-format=sha256', sha]).status === 0) {
            await assert.rejects(snapshotRepository(sha), /no readable HEAD/);
        }
        if (process.platform !== 'win32') {
            fs.renameSync(path.join(dot, 'HEAD'), path.join(dot, 'original'));
            fs.symlinkSync('original', path.join(dot, 'HEAD'));
            await assert.rejects(snapshotRepository(repo), /Unexpected link/);
        }
    });

test('a reftable checkout keeps symbolic and annotated refs when Git supports it', { skip: !hasGit }, async t => {
    const repo = await gardenRepo(t);
    git(repo, 'tag', '-am', 'tag', 'v1');
    const clone = path.join(path.dirname(repo), 'reftable');
    if (spawnSync('git', ['init', '--ref-format=reftable', clone]).status !== 0) return t.skip('requires reftable');
    await removeFixture(clone);
    git(repo, 'clone', '-q', '--ref-format=reftable', repo, clone);
    const local = await createStore();
    const result = await snapshotRepository(clone);
    const read = await local.store.importRepository(result.bytes);
    await local.store.adoptHistory(0, { commit: read.head, restored: true });
    assert.equal(git(extracted(t, await backUp(local)), 'show-ref'), git(clone, 'show-ref'));
});

async function adoptArchive(bytes, options) {
    const local = await createStore();
    const read = await local.store.importRepository(bytes, options);
    await local.store.adoptHistory(0, { commit: read.head, restored: true, importId: read.importId });
    for (const entry of read.branches) await local.store.discardIncoming(entry.hash, read.importId);
    return { local: await createStore(local), read };
}

for (const objectFormat of ['sha1', 'sha256']) {
    test(objectFormat + ' packed and loose Git objects, tag targets, checked push and exact restore', { skip: !hasGit }, async t => {
        const initial = await sampleHistory();
        const archive = await initial.store.exportRepository(0, { objectFormat });
        const repo = extracted(t, archive);
        assert.equal(git(repo, 'rev-parse', '--show-object-format'), objectFormat);
        assert.equal(git(repo, 'status', '--porcelain'), '');
        git(repo, 'tag', '-am', 'Snapshot', 'tree', 'HEAD^{tree}');
        git(repo, 'tag', 'blob', 'HEAD:grid.json');
        git(repo, 'tag', '-am', 'Record', 'annotated', 'HEAD:world.json');
        git(repo, 'notes', 'add', '-m', 'Keep the notes');
        git(repo, 'commit', '-qm', 'Native', '--allow-empty');
        const before = git(repo, 'show-ref');
        const tip = git(repo, 'rev-parse', 'HEAD');
        const remote = path.join(path.dirname(repo), 'origin.git');
        git(repo, 'clone', '-q', '--bare', repo, remote);
        git(remote, 'config', 'receive.denyNonFastForwards', 'true');
        git(remote, 'config', 'receive.fsckObjects', 'true');
        for (const packed of [false, true]) {
            if (packed) git(repo, 'gc', '-q', '--aggressive');
            const bytes = packed ? (await snapshotRepository(repo)).bytes : zipFolder(repo);
            const { local, read } = await adoptArchive(bytes);
            assert.equal(read.objectFormat, objectFormat);
            assert.equal(git(extracted(t, await backUp(local)), 'show-ref'), before);
            await assert.rejects(local.store.exportRepository(0, {
                objectFormat: objectFormat === 'sha1' ? 'sha256' : 'sha1'
            }), /Cannot combine/);
            if (!packed) continue;
            await commit(local, 'Grid', [cube('lamp')]);
            const out = extracted(t, await backUp(local));
            assert.equal(git(out, 'fsck', '--strict', '--full'), '');
            assert.equal(git(out, 'rev-parse', 'HEAD^'), tip);
            git(out, 'push', '-q', remote, 'main');
            assert.equal(git(remote, 'rev-parse', 'main'), git(out, 'rev-parse', 'main'));
        }
    });

    test(objectFormat + ' full and incremental bundles interoperate with Git, including thin packs',
        { skip: !hasGit }, async t => {
            const seed = await createStore();
            await commit(seed, 'Root', [cube('lamp')]);
            const repo = extracted(t, await seed.store.exportRepository(0, { objectFormat }));
            const file = path.join(path.dirname(repo), 'test.bundle');
            const notes = path.join(repo, 'notes.txt');
            fs.writeFileSync(notes, 'A long shared line of text.\n'.repeat(4000));
            git(repo, 'add', 'notes.txt');
            git(repo, 'commit', '-qm', 'Base');
            const first = git(repo, 'rev-parse', 'HEAD');
            git(repo, 'bundle', 'create', file, '--all');
            const base = new Uint8Array(fs.readFileSync(file));
            assert.equal(await isZipFile(new Blob([base])), true);
            for (let i = 0; i < 4; i++) {
                fs.appendFileSync(notes, 'line ' + i + '\n');
                git(repo, 'commit', '-qam', 'Change ' + i);
            }
            const tip = git(repo, 'rev-parse', 'HEAD');
            git(repo, 'bundle', 'create', file, first + '..main');
            const delta = new Uint8Array(fs.readFileSync(file));
            const untouched = await createStore();
            await assert.rejects(untouched.store.importRepository(delta), /needs its base/);
            const wrong = (await seed.store.exportRepository(0, { objectFormat })).bytes;
            await assert.rejects(untouched.store.importRepository(delta, { base: wrong }), /prerequisite/);
            assert.equal(untouched.blobs.size, 0);
            const { local, read } = await adoptArchive(delta, { base });
            assert.ok(read.bundle.incremental);
            assert.equal(git(extracted(t, await backUp(local)), 'rev-parse', 'HEAD'), tip);
            await commit(local, 'Grid edit', [cube('after')]);
            for (const bundle of ['raw', 'portable']) {
                for (const prior of [undefined, base]) {
                    const options = { bundle, base: prior };
                    const archive = await local.store.exportRepository(0, options);
                    const raw = bundle === 'raw' ? archive.bytes : unzipSync(archive.bytes)['history.bundle'];
                    fs.writeFileSync(file, raw);
                    git(repo, 'bundle', 'verify', file);
                    const copy = await adoptArchive(archive.bytes, options);
                    const out = extracted(t, await backUp(copy.local));
                    assert.equal(git(out, 'fsck', '--strict', '--full'), '');
                    assert.equal(git(out, 'rev-parse', 'HEAD^'), tip);
                    git(repo, 'fetch', '-q', file, 'main');
                    assert.equal(git(repo, 'rev-parse', 'FETCH_HEAD'), git(out, 'rev-parse', 'HEAD'));
                }
            }
        });

    test(objectFormat + ' linked reftable stacks keep selected, occupied and detached HEADs separate',
        { skip: !hasGit }, async t => {
            const seed = await createStore();
            await commit(seed, 'Root', [cube('desk')]);
            const repo = extracted(t, await seed.store.exportRepository(0, { objectFormat }));
            const table = path.join(path.dirname(repo), 'tables');
            if (spawnSync('git', ['init', '--ref-format=reftable', table]).status !== 0) return t.skip('requires reftable');
            await removeFixture(table);
            git(repo, 'clone', '-q', '--ref-format=reftable', repo, table);
            const link = path.join(path.dirname(repo), 'linked checkout');
            git(table, 'worktree', 'add', '-q', '-b', 'side', link);
            git(link, 'commit', '--allow-empty', '-qm', 'Side');
            await assert.rejects(snapshotRepository(link), /not granted/);
            assert.deepEqual((await snapshotRepository(table)).occupied, ['side']);
            for (const detached of [false, true]) {
                if (detached) git(link, 'switch', '-q', '--detach', 'HEAD^');
                const snap = await snapshotRepository(link, { allowShared: async () => true });
                assert.deepEqual(snap.occupied, ['main']);
                const { local, read } = await adoptArchive(snap.bytes);
                assert.equal(read.detached, detached);
                const out = extracted(t, await backUp(local));
                assert.equal(git(out, 'rev-parse', 'HEAD'), git(link, 'rev-parse', 'HEAD'));
                assert.equal(git(out, 'branch', '--show-current'), detached ? '' : 'side');
            }
        });

    test(objectFormat + ' pack, index and bundle corruption are rejected before writes', async () => {
        const seed = await createStore();
        await commit(seed, 'Garden', [cube('tree')]);
        const fresh = await createStore();
        const files = unzipSync((await seed.store.exportRepository(0, { objectFormat })).bytes);
        for (const suffix of ['.pack', '.idx']) {
            const key = Object.keys(files).find(name => name.endsWith(suffix));
            const bytes = files[key].slice();
            bytes[bytes.length - 1] ^= 1;
            await assert.rejects(fresh.store.importRepository(zipSync({ ...files, [key]: bytes })), /checksum/);
        }
        const { bytes } = await seed.store.exportRepository(0, { objectFormat, bundle: 'raw' });
        bytes[bytes.length - 1] ^= 1;
        await assert.rejects(fresh.store.importRepository(bytes), /checksum/);
        assert.equal(fresh.blobs.size, 0);
        assert.equal(fresh.writes.length, 0);
    });
}

test('portable bundles retain LFS payloads, active branch and symbolic refs that raw bundles omit',
    { skip: !hasGit }, async t => {
        const seed = await withMissingFile();
        seed.blobs.set(seed.hash, LOST);
        const repo = extracted(t, await seed.store.exportRepository(0, { currentOnly: true, lfs: true }));
        git(repo, 'branch', 'another');
        git(repo, 'update-ref', 'refs/remotes/team/main', 'HEAD');
        git(repo, 'symbolic-ref', 'refs/remotes/team/HEAD', 'refs/remotes/team/main');
        const local = await createStore();
        await openClone(local, repo);
        const raw = await local.store.exportRepository(0, { bundle: 'raw' });
        assert.equal(raw.summary.allAssetBytesIncluded, false);
        const plain = await adoptArchive(raw.bytes);
        assert.deepEqual(plain.read.missingLfs, [seed.hash]);
        assert.equal(plain.read.detached, true);
        assert.ok(plain.read.bundle.ambiguous);
        const saved = await local.store.exportRepository(0, { bundle: 'portable' });
        const copy = await adoptArchive(saved.bytes);
        assert.deepEqual(copy.read.missingLfs, []);
        const out = extracted(t, await backUp(copy.local));
        assert.equal(git(out, 'symbolic-ref', 'refs/remotes/team/HEAD'), 'refs/remotes/team/main');
        assert.equal(git(out, 'branch', '--show-current'), 'main');
        assert.deepEqual(fs.readFileSync(path.join(out, '.git', lfsPath(seed.hash))), LOST);
    });

test('declined and aborted archive reviews never publish refs or write blobs', async () => {
    const seed = await createStore();
    await commit(seed, 'Garden', [cube('tree')]);
    const fresh = await createStore();
    const options = { bundle: 'raw', objectFormat: 'sha256' };
    const { bytes } = await seed.store.exportRepository(0, options);
    const controller = new AbortController();
    const signal = controller.signal;
    assert.equal(await fresh.store.importRepository(bytes, { review: info => {
        assert.equal(info.objectFormat, 'sha256');
        assert.equal(info.bundle.version, 3);
        return false;
    } }), null);
    await assert.rejects(fresh.store.importRepository(bytes, { signal, review: () => {
        controller.abort();
        return true;
    } }), /abort/i);
    await assert.rejects(seed.store.exportRepository(0, { ...options, signal }), /abort/i);
    assert.equal(fresh.blobs.size, 0);
    assert.equal(fresh.store.listIncoming().length, 0);
});

test('sha256 selection persists after saving and cannot silently switch formats on merge', { skip: !hasGit }, async t => {
    const local = await createStore();
    await commit(local, 'Root', [cube('origin')]);
    const sha1 = extracted(t, await local.store.exportRepository(0));
    const initial = await local.store.exportRepository(0, { objectFormat: 'sha256' });
    await initial.remember();
    const reopened = await createStore(local);
    await commit(reopened, 'Next', [cube('next')]);
    const next = extracted(t, await backUp(reopened));
    assert.equal(git(next, 'rev-parse', 'HEAD^'), git(extracted(t, initial), 'rev-parse', 'HEAD'));
    git(sha1, 'commit', '-qm', 'Other', '--allow-empty');
    const proposal = await reopened.store.importRepository(zipFolder(sha1));
    const before = reopened.store.getLayerRefs(0);
    await assert.rejects(reopened.store.preflightGitMerge(0, proposal.head, proposal.importId), /Cannot combine/);
    assert.deepEqual(reopened.store.getLayerRefs(0), before);
});

test('sha256 desktop preflight detects damaged source packs before repacking', { skip: !hasGit }, async t => {
    const seed = await createStore();
    await commit(seed, 'Source', [cube('lamp')]);
    const repo = extracted(t, await seed.store.exportRepository(0, { objectFormat: 'sha256' }));
    const packs = path.join(repo, '.git/objects/pack');
    const file = path.join(packs, fs.readdirSync(packs).find(entry => entry.endsWith('.pack')));
    const data = fs.readFileSync(file);
    data[data.length - 1] ^= 1;
    fs.writeFileSync(file, data);
    await assert.rejects(snapshotRepository(repo), /could not read/);
});

test('sha1 filtered bundles and missing prerequisites fail without publishing a proposal', async () => {
    const seed = await createStore();
    await commit(seed, 'Root', [cube('lamp')]);
    const { bytes } = await seed.store.exportRepository(0, { bundle: 'raw' });
    const fresh = await createStore();
    for (const cap of ['@filter=blob:none', '@unknown']) {
        const filtered = Buffer.concat([Buffer.from('# v3 git bundle\n' + cap + '\n'), bytes.subarray(16)]);
        await assert.rejects(fresh.store.importRepository(filtered), /capability/);
    }
    assert.equal(fresh.store.listIncoming().length, 0);
    assert.equal(fresh.blobs.size, 0);
});

test('Windows file origins require an explicit drive and ordinary directory names', () => {
    const explicit = 'file:///D:/Art%20Assets/caf%C3%A9.git';
    assert.equal(windowsFileOrigin(explicit), explicit);
    for (const url of [
        'file://host/share/repo', 'file:////host/share/repo', 'file://localhost/C:/repo',
        'file:///C:/', 'file:///C:/../repo', 'file:///C:/%2e%2e/repo', 'file:///C:/a%5Cb',
        'file:///C:/a%2fb', 'file:///C:/dir%00', 'file:///C:/aux.txt', 'file:///C:/a:stream',
        'file:///C:/dir%20', 'file:///C:/repo?x', 'file:///C:/repo#x', 'file:///C:/%zz'
    ]) assert.equal(windowsFileOrigin(url), null, url);
});

test('outstanding exports cannot change a saved attachment decision in either order', async () => {
    for (const missingFirst of [true, false]) {
        const local = await withMissingFile();
        const missing = await backUp(local, { keep: false });
        local.blobs.set(local.hash, LOST);
        const available = await backUp(local, { keep: false });
        assert.notEqual(missing.tip, available.tip);
        const [first, stale] = missingFirst ? [missing, available] : [available, missing];
        await first.remember();
        await assert.rejects(stale.remember(), /prepare the backup again/i);
        assert.equal((await backUp(await createStore(local))).tip, first.tip);
    }
});

test('closing during the backup log write leaves attachment choices open', async () => {
    const local = await withMissingFile();
    const prepared = await backUp(local, { keep: false });
    const controller = new AbortController();
    const storage = local.store._storage();
    const save = storage.saveFile.bind(storage);
    storage.saveFile = async (name, content) => {
        const result = await save(name, content);
        if (name.endsWith('_backups.json')) controller.abort();
        return result;
    };
    const grid = { modules: { get: () => ({ api: {
        confirm: async options => options.pickOne ? ['all'] : true
    } }) } };
    assert.equal(await saveHistoryBackup(grid, async () => prepared, controller.signal), null);
    assert.ok(controller.signal.aborted);
    local.blobs.set(local.hash, LOST);
    assert.notEqual((await backUp(await createStore(local))).tip, prepared.tip);
});

test('new branches must remain exportable together with existing refs', async () => {
    const { store } = await sampleHistory();
    const before = store.getLayerRefs(0);
    for (const name of ['MAIN', 'main/topic']) {
        await assert.rejects(store.createBranch(0, name), /Conflicting Git refs/);
        await assert.rejects(store.setHead(0, { commit: before.head, branch: name }), /Conflicting Git refs/);
        assert.deepEqual(store.getLayerRefs(0), before);
    }
    await store.createBranch(0, 'work/topic');
    await assert.rejects(store.createBranch(0, 'work'), /Conflicting Git refs/);
    assert.ok((await store.exportRepository(0)).bytes.length);
});
