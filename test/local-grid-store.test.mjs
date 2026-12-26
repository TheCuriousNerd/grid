// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { LocalGridStore, MemoryGridStoreDriver } from '../src/core/LocalGridStore.js';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function makeStore() {
    const store = new LocalGridStore(new MemoryGridStoreDriver());
    await store.open();
    return store;
}

function blobOf(text, type = '') {
    return new Blob([text], type ? { type } : undefined);
}

const SESSION = 'test-partial-session-token';

test('documents round-trip, list, and delete', async () => {
    const store = await makeStore();

    assert.deepEqual(await store.readDocumentResult('missing.json'), { ok: true, content: null });

    const saved = await store.saveDocument('space_state.json', { entities: [1, 2] });
    assert.equal(saved.success, true);
    assert.equal(saved.path, 'space_state.json');

    const read = await store.readDocumentResult('space_state.json');
    assert.equal(read.ok, true);
    assert.deepEqual(read.content, { entities: [1, 2] });

    // The server stores serialized text and parses on read, so a JSON string
    // must come back as its parsed form.
    await store.saveDocument('stringy.json', '{"a":1}');
    assert.deepEqual((await store.readDocumentResult('stringy.json')).content, { a: 1 });

    assert.deepEqual((await store.listDocuments()).sort(), ['space_state.json', 'stringy.json']);

    assert.deepEqual(await store.deleteDocument('stringy.json'), { success: true, deleted: true });
    assert.deepEqual(await store.deleteDocument('stringy.json'), { success: true, deleted: false });
    assert.deepEqual(await store.listDocuments(), ['space_state.json']);
});

test('reserved and unsafe document names are refused', async () => {
    const store = await makeStore();
    for (const name of ['blob_metadata.json', 'app_settings.json', 'Blob_References.json']) {
        assert.equal((await store.saveDocument(name, { x: 1 })).error, 'Filename is reserved');
    }
    assert.equal((await store.saveDocument('../escape.json', { x: 1 })).error, 'Filename is reserved');
    assert.equal((await store.saveDocument('.hidden.json', { x: 1 })).error, 'Filename is reserved');
    assert.equal((await store.saveDocument('', { x: 1 })).error, 'Missing filename or content');
    // Reads of unsafe names look like missing files, matching the server 404.
    assert.deepEqual(await store.readDocumentResult('blob_metadata.json'), { ok: true, content: null });
});

test('storeBlob content-addresses and dedupes', async () => {
    const store = await makeStore();
    const content = 'hello grid';
    const expected = sha256(content);

    const progress = [];
    const first = await store.storeBlob(blobOf(content), { origin: 'owned' },
        (event) => progress.push(event));
    assert.equal(first.success, true);
    assert.equal(first.hash, expected);
    assert.equal(first.size, content.length);
    assert.equal(first.created, true);
    assert.ok(progress.length > 0);
    assert.equal(progress.at(-1).progress, 1);

    const again = await store.storeBlob(blobOf(content), { origin: 'owned' });
    assert.equal(again.created, false);

    assert.equal(await store.hasBlob(expected), true);
    assert.equal(await store.getBlobSize(expected), content.length);
    assert.equal(await new Response(await store.loadBlob(expected)).text(), content);
});

test('a stored file is read from storage, not from the file it came from', async () => {
    // IndexedDB copies the bytes. A File from a folder stops working once the
    // person deletes or changes the original.
    class CopyingDriver extends MemoryGridStoreDriver {
        async put(name, key, value) {
            await super.put(name, key, name === 'blobs' ? new Blob([await value.arrayBuffer()]) : value);
        }
    }
    const store = new LocalGridStore(new CopyingDriver());
    await store.open();
    const original = blobOf('still here');
    const { hash } = await store.storeBlob(original);
    original.arrayBuffer = original.text = async () => { throw new Error('NotFoundError'); };
    assert.notEqual(await store.loadBlob(hash), original);
    assert.equal(await (await store.loadBlob(hash)).text(), 'still here');
});

test('saveBlob verifies the declared hash', async () => {
    const store = await makeStore();
    const content = 'verified bytes';
    const hash = sha256(content);
    assert.equal(await store.saveBlob(hash, blobOf(content)), true);
    assert.equal(await store.saveBlob(sha256('something else'), blobOf(content)), false);
    assert.equal(await store.hasBlob(sha256('something else')), false);
});

test('loadBlobRange slices like Blob.slice', async () => {
    const store = await makeStore();
    const content = '0123456789';
    const { hash } = await store.storeBlob(blobOf(content));
    assert.equal(await new Response(await store.loadBlobRange(hash, 2, 5)).text(), '234');
    assert.equal(await new Response(await store.loadBlobRange(hash, 8, 99)).text(), '89');
    assert.equal(await store.loadBlobRange(hash, 11, 12), null);
    assert.equal(await store.loadBlobRange(sha256('missing'), 0, 4), null);
});

test('getBlobUrl mints a fresh caller-owned object URL per call', async () => {
    const store = await makeStore();
    const { hash } = await store.storeBlob(blobOf('media bytes', 'text/plain'));
    const url = store.getBlobUrl(hash, {});
    assert.ok(typeof url === 'string' && url.startsWith('blob:'));
    // Existing UI revokes blob: URLs it used (image previews), so a second
    // consumer must get its own URL that survives the first one's revocation.
    const second = store.getBlobUrl(hash, {});
    assert.notEqual(second, url);
    URL.revokeObjectURL(url);
    assert.equal(await (await fetch(second)).text(), 'media bytes');
    assert.ok(store.getBlobUrl(hash, { mimeType: 'application/octet-stream' }).startsWith('blob:'));
    assert.equal(store.getBlobUrl(sha256('missing'), {}), null);
});

test('blob handles are warmed from the driver on open', async () => {
    const driver = new MemoryGridStoreDriver();
    const first = new LocalGridStore(driver);
    await first.open();
    const { hash } = await first.storeBlob(blobOf('persisted'));

    const second = new LocalGridStore(driver);
    await second.open();
    assert.ok(second.getBlobUrl(hash, {}).startsWith('blob:'));
    assert.equal(await new Response(await second.loadBlob(hash)).text(), 'persisted');
});

test('getBlobStatus and revalidate report copy or missing', async () => {
    const store = await makeStore();
    const { hash } = await store.storeBlob(blobOf('status me'), { origin: 'owned', spaceKey: 'plaza' });
    const status = await store.getBlobStatus(hash);
    assert.equal(status.storageKind, 'copy');
    assert.equal(status.available, true);
    assert.equal(status.origin, 'owned');
    assert.equal(status.spaceKey, 'plaza');

    const missing = await store.getBlobStatus(sha256('absent'));
    assert.equal(missing.storageKind, 'missing');
    assert.equal(missing.available, false);
    assert.equal(missing.reason, 'not-found');

    assert.equal((await store.revalidateBlobReference(hash)).repaired, false);
});

test('owned origin is never downgraded by a later remote ingest', async () => {
    const store = await makeStore();
    const { hash } = await store.storeBlob(blobOf('sticky'), { origin: 'owned' });
    await store.storeBlob(blobOf('sticky'), { origin: 'remote' });
    assert.equal((await store.getBlobStatus(hash)).origin, 'owned');
});

test('deleteBlob protects hashes referenced by other profiles', async () => {
    const store = await makeStore();
    const { hash } = await store.storeBlob(blobOf('shared bytes'));
    await store.saveDocument('profile_other_inventory.json', { items: [{ blobHash: hash }] });

    const denied = await store.deleteBlob(hash, 'active');
    assert.equal(denied.success, false);
    assert.equal(denied.protectedByOtherProfiles, true);
    assert.equal(denied.protectedUsageCount, 1);
    assert.equal(await store.hasBlob(hash), true);

    // The same reference under the active profile's own prefix does not block.
    await store.deleteDocument('profile_other_inventory.json');
    await store.saveDocument('profile_active_inventory.json', { items: [{ blobHash: hash }] });
    const allowed = await store.deleteBlob(hash, 'active');
    assert.equal(allowed.success, true);
    assert.equal(allowed.deleted, true);
    assert.equal(allowed.freedBytes, 'shared bytes'.length);
    assert.equal(await store.hasBlob(hash), false);
});

test('gcBlobs keeps the keep-list, document references, remote cache, and recent blobs', async () => {
    const store = await makeStore();
    const kept = await store.storeBlob(blobOf('keep me'), { origin: 'owned' });
    const referenced = await store.storeBlob(blobOf('referenced'), { origin: 'owned' });
    const remote = await store.storeBlob(blobOf('remote cache'), { origin: 'remote' });
    const fresh = await store.storeBlob(blobOf('fresh orphan'), { origin: 'owned' });
    const stale = await store.storeBlob(blobOf('stale orphan'), { origin: 'owned' });
    await store.saveDocument('world_saves_abc.json', { file: { hash: referenced.hash } });
    // Age the stale orphan past the one-hour grace window.
    const staleMeta = await store.driver.get('blobMeta', stale.hash);
    await store.driver.put('blobMeta', stale.hash, {
        ...staleMeta,
        createdAt: Date.now() - 2 * 60 * 60 * 1000,
        lastAccessAt: Date.now() - 2 * 60 * 60 * 1000
    });

    const result = await store.gcBlobs([kept.hash]);
    assert.equal(result.deleted, 1);
    assert.equal(result.deletedBlobs, 1);
    assert.equal(result.kept, 2);
    assert.equal(result.skippedRecent, 1);
    assert.equal(result.skippedRemote, 1);
    assert.equal(await store.hasBlob(kept.hash), true);
    assert.equal(await store.hasBlob(referenced.hash), true);
    assert.equal(await store.hasBlob(remote.hash), true);
    assert.equal(await store.hasBlob(fresh.hash), true);
    assert.equal(await store.hasBlob(stale.hash), false);
});

test('getBlobStats aggregates origins, spaces, and partials', async () => {
    const store = await makeStore();
    await store.storeBlob(blobOf('owned bytes!'), { origin: 'owned', spaceKey: 'plaza' });
    await store.storeBlob(blobOf('remote bytes'), { origin: 'remote' });

    const stats = await store.getBlobStats();
    assert.equal(stats.count, 2);
    assert.equal(stats.totalCount, 2);
    assert.equal(stats.totalBytes, 24);
    assert.equal(stats.ownedBytes, 12);
    assert.equal(stats.remoteBytes, 12);
    assert.equal(stats.byOrigin.owned.count, 1);
    assert.equal(stats.bySpace.plaza.bytes, 12);
    assert.equal(stats.referenceCount, 0);
    assert.equal(stats.entries, undefined);

    const detailed = await store.getBlobStats({ details: true });
    assert.equal(detailed.entries.length, 2);
    assert.deepEqual(detailed.references, []);
});

test('cleanupBlobs evicts only remote cache beyond the target', async () => {
    const store = await makeStore();
    const owned = await store.storeBlob(blobOf('owned stays!'), { origin: 'owned' });
    const remoteOld = await store.storeBlob(blobOf('old remote 1'), { origin: 'remote' });
    const remoteNew = await store.storeBlob(blobOf('new remote 2'), { origin: 'remote' });
    const oldMeta = await store.driver.get('blobMeta', remoteOld.hash);
    await store.driver.put('blobMeta', remoteOld.hash, {
        ...oldMeta, createdAt: 1000, lastAccessAt: 1000
    });

    const result = await store.cleanupBlobs({ olderThanMs: 0, targetRemoteBytes: 12 });
    assert.equal(result.deleted, 1);
    assert.equal(result.deletedBlobs, 1);
    assert.equal(result.freedBytes, 12);
    assert.equal(result.remainingRemoteBytes, 12);
    assert.equal(result.skippedOwned, 1);
    assert.equal(await store.hasBlob(owned.hash), true);
    assert.equal(await store.hasBlob(remoteOld.hash), false);
    assert.equal(await store.hasBlob(remoteNew.hash), true);
});

test('partial chunks assemble, verify, and promote into the blob store', async () => {
    const store = await makeStore();
    const content = 'abcdefghij';
    const hash = sha256(content);
    const meta = { total: 3, size: 10, chunkSize: 4, session: SESSION };

    const first = await store.savePartialChunk(hash, 0, blobOf('abcd'), meta);
    assert.equal(first.completedChunks, 1);
    assert.equal(first.complete, false);

    // Same chunk again is idempotent.
    const repeat = await store.savePartialChunk(hash, 0, blobOf('abcd'), meta);
    assert.equal(repeat.completedChunks, 1);

    await store.savePartialChunk(hash, 1, blobOf('efgh'), meta);
    const last = await store.savePartialChunk(hash, 2, blobOf('ij'), meta);
    assert.equal(last.complete, true);
    assert.equal(last.downloadedBytes, 10);

    const status = await store.getPartial(hash);
    assert.deepEqual(status.completedRanges, [[0, 2]]);

    const finalized = await store.finalizePartial(hash, { session: SESSION, origin: 'remote' });
    assert.deepEqual(finalized, { success: true, hash, size: 10 });
    assert.equal(await new Response(await store.loadBlob(hash)).text(), content);
    assert.equal(await store.getPartial(hash), null);
    assert.equal((await store.getBlobStatus(hash)).origin, 'remote');
});

test('partial session and metadata conflicts are rejected', async () => {
    const store = await makeStore();
    const hash = sha256('conflict target');
    const meta = { total: 2, size: 8, chunkSize: 4, session: SESSION };
    await store.savePartialChunk(hash, 0, blobOf('aaaa'), meta);

    const otherSession = await store.savePartialChunk(hash, 1, blobOf('bbbb'), {
        ...meta, session: 'a-different-session-token'
    });
    assert.equal(otherSession.success, false);
    assert.equal(otherSession.status, 409);

    // The chunk matches its own claimed shape, so the conflict with the
    // existing download's metadata is what gets reported.
    const otherShape = await store.savePartialChunk(hash, 1, blobOf('bb'), {
        ...meta, chunkSize: 2, total: 4
    });
    assert.equal(otherShape.success, false);
    assert.equal(otherShape.status, 409);

    const wrongSize = await store.savePartialChunk(hash, 1, blobOf('bb'), meta);
    assert.equal(wrongSize.success, false);

    const early = await store.finalizePartial(hash, { session: SESSION });
    assert.equal(early.success, false);
    assert.equal(early.status, 409);

    assert.equal(await store.deletePartial(hash, 'a-different-session-token'), false);
    assert.equal(await store.deletePartial(hash, SESSION), true);
    assert.equal(await store.getPartial(hash), null);
});

test('a complete-but-corrupt partial is discarded on finalize', async () => {
    const store = await makeStore();
    const hash = sha256('the promised bytes');
    const meta = { total: 1, size: 5, chunkSize: 5, session: SESSION };
    await store.savePartialChunk(hash, 0, blobOf('wrong'), meta);
    const finalized = await store.finalizePartial(hash, { session: SESSION });
    assert.equal(finalized.success, false);
    assert.match(finalized.error, /does not match hash/);
    assert.equal(await store.getPartial(hash), null);
    assert.equal(await store.hasBlob(hash), false);
});
