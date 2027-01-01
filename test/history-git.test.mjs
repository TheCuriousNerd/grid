import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { unzipSync, zipSync } from 'three/examples/jsm/libs/fflate.module.js';

import { CryptoManager } from '../src/modules/core/crypto/CryptoManager.js';
import { normalizeAnyPrefab } from '../src/modules/core/inventory/ObjectTemplateManager.js';
import { prefabFromHistoryRecord } from '../src/modules/core/inventory/PrefabHistory.js';
import { describeBackup, saveHistoryBackup } from '../src/modules/core/ui/HistoryBackup.js';
import { isZipFile } from '../src/modules/core/history/HistoryGit.js';
import { encodeHistoryObject, encodeTree, expandTree } from '../src/modules/core/history/History.js';
import { originalEntityId } from '../src/modules/core/history/HistoryMerge.js';
import { createHistoryService, historyService } from '../src/modules/core/history/HistoryService.js';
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
        fs.writeFileSync(path.join(folder, name), content);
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
            } else files[`backup/${path.relative(root, full).split(path.sep).join('/')}`] = new Uint8Array(fs.readFileSync(full));
        }
    };
    walk(root);
    return zipSync(files);
}

const git = (cwd, ...args) => execFileSync('git', [
    '-c', 'user.name=Pat Example', '-c', 'user.email=pat@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'protocol.file.allow=always', '-c', 'maintenance.auto=false', ...args
], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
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
            Object.fromEntries(result.branches.map(({ branch, hash }) => [branch, hash])), refs.branches
        );
        const mine = await harness.store.materialize(refs.head);
        assert.deepEqual((await fresh.store.materialize(refs.head)).snapshot, mine.snapshot);
        assert.equal((await fresh.store.readCommit(refs.branches.idea)).message, '');
        assert.ok(fresh.blobs.get(harness.picture).equals(PNG));
        assert.deepEqual(result.missingAssets, ['f'.repeat(64)]);
        for (const hash of result.commits) assert.ok(fresh.store.retainedHashes().has(hash));
        assert.ok(fresh.store.retainedHashes().has(harness.picture));
    } finally {
        fs.rmSync(folder, { recursive: true });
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
        fs.rmSync(first.folder, { recursive: true });
        fs.rmSync(second.folder, { recursive: true });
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
        for (const { folder } of [old, fresh]) fs.rmSync(folder, { recursive: true });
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
        fs.rmSync(folder, { recursive: true });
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
        await assert.rejects(harness.store.importRepository(zipFolder(other)), /SHA-256.*ZIP/);
    } finally {
        for (const path of folders) fs.rmSync(path, { recursive: true });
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
            git(folder, 'clone', '-q', '--depth', '1', `file://${repo}`, 'short');
            const zip = zipFolder(path.join(folder, 'short'));
            fs.rmSync(folder, { recursive: true });
            return zip;
        }
    };
    for (const [name, make] of Object.entries(shorten)) {
        const harness = await sampleHistory();
        const kept = harness.store.retainedHashes();
        const short = await make(harness);
        const { head } = await harness.store.importRepository(short);
        assert.deepEqual(harness.store.retainedHashes(), kept, name);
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
        assert.deepEqual(asked[0].choices.map(({ id, checked }) => [id, checked]), [['all', true], ['current', false]]);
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
        fs.rmSync(folder, { recursive: true });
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
        fs.rmSync(folder, { recursive: true });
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
        fs.rmSync(folder, { recursive: true });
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
        fs.rmSync(folder, { recursive: true });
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
        fs.rmSync(folder, { recursive: true });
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
