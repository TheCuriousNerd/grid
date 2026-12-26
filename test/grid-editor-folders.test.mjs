// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FolderFiles, checkName, decodeText, encodeText } from '../src/modules/core/ui/editor/FolderFiles.js';
import { FolderSession, GridSession } from '../src/modules/core/ui/editor/EditorSession.js';
import { DRAFTS_ID, LIST_KEY, WorkspaceStore } from '../src/modules/core/ui/editor/WorkspaceStore.js';
import { DRAFT_KEY } from '../src/modules/core/ui/editor/workspace.js';
import { GridEditor } from '../src/modules/core/ui/editor/GridEditor.js';
import { WorkspaceTabs } from '../src/modules/core/ui/editor/WorkspaceTabs.js';
import { rankFiles } from '../src/modules/core/ui/editor/findFile.js';

const failure = (name) => Object.assign(new Error(name), { name });
let clock = 1000;

// The parts of the File System Access API the editor uses, in memory.
class FakeFile {
    constructor(name, parent, bytes = new Uint8Array()) {
        Object.assign(this, { kind: 'file', name, parent, bytes, lastModified: ++clock });
    }
    async getFile() { return new File([this.bytes], this.name, { lastModified: this.lastModified }); }
    async createWritable() {
        const parts = [];
        return {
            write: async (part) => { if (this.parent.root.full) throw failure('QuotaExceededError'); parts.push(part); },
            abort: async () => {},
            close: async () => {
                this.bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
                this.lastModified = ++clock;
            }
        };
    }
    async move(name) {
        this.parent.entriesByName.delete(this.name);
        this.name = name;
        this.parent.entriesByName.set(name, this);
    }
    async isSameEntry(other) { return other === this; }
}

class FakeFolder {
    constructor(name, parent = null) {
        Object.assign(this, { kind: 'directory', name, parent, entriesByName: new Map(), permission: 'granted' });
        this.root = parent?.root ?? this;
    }
    async queryPermission() { return this.permission; }
    async requestPermission() { this.asked = (this.asked || 0) + 1; return this.permission = this.answer ?? 'granted'; }
    async *entries() { yield* this.entriesByName; }
    _get(name, kind, create) {
        const found = this.entriesByName.get(name);
        if (found && found.kind !== kind) throw failure('TypeMismatchError');
        if (found) return found;
        if (!create) throw failure('NotFoundError');
        const made = kind === 'file' ? new FakeFile(name, this) : new FakeFolder(name, this);
        this.entriesByName.set(name, made);
        return made;
    }
    async getDirectoryHandle(name, { create = false } = {}) { return this._get(name, 'directory', create); }
    async getFileHandle(name, { create = false } = {}) { return this._get(name, 'file', create); }
    async removeEntry(name) {
        const found = this.entriesByName.get(name);
        if (!found) throw failure('NotFoundError');
        if (this.root.locked === name) throw failure('NoModificationAllowedError');
        if (found.entriesByName?.size) throw failure('InvalidModificationError');
        this.entriesByName.delete(name);
    }
    async isSameEntry(other) { return other === this; }
    put(path, content) {
        const parts = path.split('/');
        let folder = this;
        for (const part of parts.slice(0, -1)) folder = folder._get(part, 'directory', true);
        const file = folder._get(parts.at(-1), 'file', true);
        file.bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
        file.lastModified = ++clock;
    }
    text(path) {
        let entry = this;
        for (const part of path.split('/')) entry = entry?.entriesByName?.get(part);
        return entry ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(entry.bytes) : null;
    }
}

function memory() {
    const saved = new Map();
    return {
        saved,
        get: (key) => saved.has(key) ? structuredClone(saved.get(key)) : undefined,
        set: (key, value) => void saved.set(key, structuredClone(value)),
        remove: (key) => void saved.delete(key)
    };
}

function database(saved = new Map()) {
    return {
        saved,
        all: async () => [...saved.values()],
        put: async (record, merge) => void saved.set(record.id, merge ? merge(saved.get(record.id)) : record),
        delete: async (id) => void saved.delete(id),
        close: async () => {}
    };
}

// Trash as the editor sees it: keep, then remove, and keep nothing if that fails.
function fakeTrash() {
    const items = [];
    const blobs = new Map();
    let stored = 0;
    return {
        items,
        storeFile: async (file) => {
            const hash = `h${++stored}`;
            blobs.set(hash, new Blob([await file.arrayBuffer()]));
            return { hash, size: file.size };
        },
        discard: async (entry, remove) => {
            items.push(structuredClone(entry));
            try {
                if (await remove() !== false) return true;
            } catch (error) { items.pop(); throw error; }
            items.pop();
            return false;
        },
        loadBlob: async (hash) => blobs.get(hash)
    };
}

async function openFolder(setup = () => {}, { db = database(), handle = new FakeFolder('project') } = {}) {
    setup(handle);
    const store = new WorkspaceStore(memory(), db);
    store.load();
    await store.loadFolders();
    const record = store.add('folder', handle.name);
    const trash = fakeTrash();
    const make = (state) => new FolderSession(record, store, { trash: () => trash, folder: new FolderFiles(handle), state });
    const session = make();
    await session.connect();
    return { handle, store, record, trash, session, make, db };
}

test('text keeps its byte order mark and line endings through a save', () => {
    for (const raw of ['a\nb\n', 'a\r\nb\r\n', '\uFEFFa\r\nb', '', 'λ no newline']) {
        const bytes = new TextEncoder().encode(raw);
        assert.deepEqual(encodeText(decodeText(bytes)), bytes);
    }
    assert.equal(decodeText(new TextEncoder().encode('a\r\nb\n')).mixedEol, true);
    assert.equal(decodeText(new Uint8Array([72, 0xe9, 108])), null, 'other encodings are not opened as editable text');
    assert.equal(decodeText(new Uint8Array([1, 0, 2])), null);
    for (const name of ['', '..', 'a/b', 'a\\b', 'a\0']) assert.throws(() => checkName(name));
});

test('typing never writes; Save writes only that file', async () => {
    const { handle, session } = await openFolder((folder) => { folder.put('a.js', 'a\r\n'); folder.put('b.js', 'b'); });
    const a = await session.openPath('a.js');
    const b = await session.openPath('b.js');
    session.edit(a, 'changed\n');
    session.edit(b, 'also changed');
    await session.keep();
    assert.equal(handle.text('a.js'), 'a\r\n');
    assert.equal(session.unsaved, 2);
    assert.equal(await session.save(a), true);
    assert.equal(handle.text('a.js'), 'changed\r\n');
    assert.equal(handle.text('b.js'), 'b');
    assert.equal(await session.saveAll(), 0);
    assert.equal(handle.text('b.js'), 'also changed');
    assert.equal(session.unsaved, 0);
});

test('a file changed by another program is never overwritten without an answer', async () => {
    const { handle, session } = await openFolder((folder) => folder.put('a.js', 'one'));
    const file = await session.openPath('a.js');
    session.edit(file, 'mine');
    handle.put('a.js', 'theirs');
    assert.equal(await session.save(file), false);
    assert.equal(file.conflict, true);
    assert.equal(handle.text('a.js'), 'theirs');
    assert.equal(await session.diskText(file), 'theirs');
    assert.equal(await session.save(file, { overwrite: true }), true);
    assert.equal(handle.text('a.js'), 'mine');
    assert.equal(file.conflict, false);

    handle.put('a.js', 'theirs again');
    await session.sync();
    assert.equal(file.text, 'theirs again', 'a file with nothing unsaved follows the disk');
    session.edit(file, 'mine again');
    handle.put('a.js', 'third');
    await session.sync();
    assert.equal(file.conflict, true);
    await session.revert(file);
    assert.deepEqual([file.text, file.conflict, session.unsaved], ['third', false, 0]);
});

test('a file deleted outside Grid keeps its text and can be saved again', async () => {
    const { handle, session } = await openFolder((folder) => folder.put('src/a.js', 'one'));
    const file = await session.openPath('src/a.js');
    handle.entriesByName.clear();
    await session.sync();
    assert.equal(file.deleted, true);
    assert.equal(session.unsaved, 1);
    assert.equal(await session.save(file), false);
    assert.equal(await session.save(file, { overwrite: true }), true);
    assert.equal(handle.text('src/a.js'), 'one');
});

test('mixed line endings are only rewritten after a choice', async () => {
    const { handle, session } = await openFolder((folder) => folder.put('a.txt', 'a\r\nb\nc'));
    const file = await session.openPath('a.txt');
    session.edit(file, 'a\nb\nc!');
    assert.equal(await session.save(file), false);
    assert.equal(file.askEol, true);
    assert.equal(handle.text('a.txt'), 'a\r\nb\nc');
    assert.equal(await session.save(file, { eol: '\r\n' }), true);
    assert.equal(handle.text('a.txt'), 'a\r\nb\r\nc!');
});

test('a failed write leaves the text unsaved and the file as it was', async () => {
    const { handle, session } = await openFolder((folder) => folder.put('a.js', 'one'));
    const file = await session.openPath('a.js');
    session.edit(file, 'two');
    handle.full = true;
    await assert.rejects(session.save(file), { name: 'QuotaExceededError' });
    assert.equal(session.isDirty(file), true);
    assert.equal(handle.text('a.js'), 'one');
});

test('unsaved text outlives its tab, its window and a restart', async () => {
    const { handle, session, store, record, make } = await openFolder((folder) => folder.put('a.js', 'one'));
    const file = await session.openPath('a.js');
    session.edit(file, 'unsaved');
    session.closeTab(file);
    assert.equal(session.unsaved, 1);
    await session.keep();
    session.destroy();
    assert.equal(record.unsaved, 1);

    handle.permission = 'prompt';
    const later = make(store.folderData.get(record.id).state);
    assert.equal(await later.connect(false), false, 'reconnecting without a click must not ask');
    assert.equal(handle.asked, undefined);
    assert.equal(await later.connect(true), true);
    assert.equal(handle.asked, 1);
    const again = await later.openPath('a.js');
    assert.equal(again.text, 'unsaved');
    assert.equal(later.isDirty(again), true);
    assert.equal(await later.save(again), true);
    assert.equal(handle.text('a.js'), 'unsaved');
});

test('two Grid windows on one folder do not drop each other’s unsaved text', async () => {
    const { session, store, record, make, db } = await openFolder((folder) => { folder.put('a', '1'); folder.put('b', '2'); });
    const other = make();
    await other.connect();
    session.edit(await session.openPath('a'), 'from one');
    await session.keep();
    other.edit(await other.openPath('b'), 'from two');
    await other.keep();
    const kept = () => db.saved.get(record.id).state.drafts.map((draft) => draft.text).sort();
    assert.deepEqual(kept(), ['from one', 'from two']);
    await session.save(session.files.get('a'));
    assert.deepEqual(kept(), ['from two'], 'text saved here is not brought back');
    assert.ok(store);
});

test('a folder goes to Trash with its files and unsaved text, and comes back', async () => {
    const { handle, session, trash } = await openFolder((folder) => {
        folder.put('src/a.js', 'a');
        folder.put('src/deep/b.bin', new Uint8Array([0, 1, 2]));
        folder.put('keep.js', 'k');
    });
    session.edit(await session.openPath('src/a.js'), 'a, unsaved');
    await session.openPath('keep.js');
    await session.discard('src', true);
    assert.deepEqual([...handle.entriesByName.keys()], ['keep.js']);
    assert.deepEqual(session.tabs.map((tab) => tab.path), ['keep.js']);
    assert.equal(session.unsaved, 0);

    handle.put('src/new.js', 'made since');
    const root = await session.restore(trash.items[0].payload, trash.loadBlob);
    assert.equal(root, 'src (restored)');
    assert.equal(handle.text('src/new.js'), 'made since');
    assert.equal(handle.text(`${root}/a.js`), 'a');
    assert.equal(handle.text(`${root}/deep/b.bin`), '\0\x01\x02');
    assert.equal(session.files.get(`${root}/a.js`).text, 'a, unsaved');
    assert.equal(session.unsaved, 1);
});

test('nothing is removed when a file changes on its way to Trash', async () => {
    const { handle, session, trash } = await openFolder((folder) => { folder.put('d/a', '1'); folder.put('d/b', '2'); });
    const { storeFile } = trash;
    trash.storeFile = async (file) => { if (file.name === 'b') handle.put('d/a', 'newer'); return await storeFile(file); };
    await assert.rejects(session.discard('d', true), /changed while it was moving/);
    assert.deepEqual([handle.text('d/a'), handle.text('d/b'), trash.items.length], ['newer', '2', 0]);
});

test('what the computer refuses to remove is reported and stays open', async () => {
    const { handle, session, trash } = await openFolder((folder) => { folder.put('d/a', '1'); folder.put('d/b', '2'); });
    await session.openPath('d/a');
    handle.locked = 'a';
    await assert.rejects(session.discard('d', true), /still in the folder/);
    assert.deepEqual([handle.text('d/a'), handle.text('d/b')], ['1', null]);
    assert.equal(trash.items.length, 1, 'the full copy is kept');
    assert.deepEqual(session.tabs.map((tab) => tab.path), ['d/a']);
});

test('renaming never replaces another file, but may change upper and lower case', async () => {
    const { handle, session } = await openFolder((folder) => { folder.put('a.js', '1'); folder.put('b.js', '2'); });
    session.edit(await session.openPath('a.js'), 'unsaved');
    await assert.rejects(session.rename('a.js', 'b.js'), /already exists/);
    await assert.rejects(session.rename('a.js', '../c.js'), /slashes/);
    await assert.rejects(session.create('', '../evil'), /slashes/);
    await assert.rejects(session.create('', 'b.js'), /already exists/);
    await session.rename('a.js', 'A.js');
    assert.equal(handle.text('A.js'), '1');
    assert.equal(session.files.get('A.js').text, 'unsaved');
    assert.equal(session.files.has('a.js'), false);
});

test('Find File skips installed packages and Git’s own files', async () => {
    const { session } = await openFolder((folder) => {
        for (const path of ['src/EditorWindow.js', 'README.md', 'node_modules/p/index.js', '.git/HEAD']) folder.put(path, '');
    });
    const { files, complete } = await session.folder.find();
    assert.deepEqual(files.sort(), ['README.md', 'src/EditorWindow.js']);
    assert.equal(complete, true);
    assert.deepEqual([...session.listings.get('')].map((entry) => entry.name), ['node_modules', 'src', 'README.md']);
    assert.deepEqual(rankFiles(['src/window/index.js', 'src/windows.js', 'win/a.js'], 'windows'), ['src/windows.js', 'src/window/index.js']);
    assert.deepEqual(rankFiles(files, 'edwin'), ['src/EditorWindow.js']);
    assert.deepEqual(rankFiles(files, 'zzz'), []);
});

test('existing drafts become the first workspace without being rewritten', () => {
    const storage = memory();
    const drafts = { files: [{ name: 'mine.js', text: 'x' }], tabs: ['mine.js'], active: 'mine.js' };
    storage.set(DRAFT_KEY, drafts);
    const store = new WorkspaceStore(storage, database());
    store.load();
    assert.deepEqual(store.open().map((record) => record.name), ['Drafts']);
    const session = new GridSession(store.get(DRAFTS_ID), store, { trash: () => fakeTrash() });
    assert.equal(session.active.text, 'x');
    assert.equal(session.keep(), true);
    assert.deepEqual(storage.get(DRAFT_KEY), drafts, 'an older Grid still reads them');
});

test('workspaces share a limit, and Drafts can always be saved', () => {
    const storage = memory();
    const store = new WorkspaceStore(storage, database());
    store.load();
    const text = (count) => ({ files: [{ name: 'a', text: 'x'.repeat(count) }], tabs: [], active: null });
    for (const name of ['one', 'two']) store.saveText(store.add('grid', name).id, text(900_000));
    const third = store.add('grid', 'three').id;
    assert.throws(() => store.saveText(third, text(900_000)), /2 MiB together/);
    store.saveText(DRAFTS_ID, text(400_000));
    assert.throws(() => store.saveText(third, text(1_200_000)), /1 MiB/);
    assert.equal(store.text(third).files.length, 0, 'an empty workspace gets no example file');
});

test('a second window’s workspaces are kept, and removed ones stay removed', () => {
    const storage = memory();
    const one = new WorkspaceStore(storage, database());
    const two = new WorkspaceStore(storage, database());
    one.load();
    two.load();
    const made = one.add('grid', 'made in one');
    one.save();
    two.add('grid', 'made in two');
    two.save();
    assert.deepEqual(storage.get(LIST_KEY).list.map((record) => record.name).sort(), ['Drafts', 'made in one', 'made in two']);
    two.remove(made.id);
    two.save();
    assert.deepEqual(storage.get(LIST_KEY).list.map((record) => record.name), ['Drafts', 'made in two']);
});

// The editor with stand-in windows: which workspaces exist and what is kept.
async function editorWith({ db = database(), storage = memory() } = {}) {
    const trash = fakeTrash();
    const notices = [];
    const editor = new GridEditor({ modules: { get: (id) => ({
        'core.storage': { api: { trash, loadBlob: trash.loadBlob } },
        'core.ui': { api: { showNotification: (text) => notices.push(text) } }
    })[id] } });
    editor.store = new WorkspaceStore(storage, db);
    editor.store.load();
    await editor.store.loadFolders();
    editor._ready = Promise.resolve();
    const window = () => {
        const win = { activeId: null, session: null, render() {}, release() {}, message() {}, connect: async () => true,
            win: { activate() {}, close() {} }, show(id) { win.activeId = id; win.session = id ? editor.session(id) : null; } };
        editor.windows.add(win);
        return win;
    };
    editor.main = window();
    return { editor, trash, notices, storage, db, window };
}

test('a detached window can take workspaces whose own window was closed', async () => {
    for (const bring of [
        (editor, win) => editor._copies(win),
        (editor, win) => editor.reopen(DRAFTS_ID, win)
    ]) {
        const { editor, window } = await editorWith();
        const other = editor.store.add('grid', 'Notes');
        const side = window();
        editor.move(other.id, side);
        const { main } = editor;
        editor.windowClosed(main);
        side.show(null);
        bring(editor, side);
        assert.equal(side.session?.id, DRAFTS_ID);
        assert.deepEqual(editor.recordsFor(side).map((record) => record.id).sort(), [DRAFTS_ID, other.id].sort(),
            'it has a tab there');
    }
});

test('text typed while something moves to Trash is never thrown away', async () => {
    const { handle, session, trash } = await openFolder((folder) => folder.put('d/a.js', 'one'));
    const file = await session.openPath('d/a.js');
    session.edit(file, 'two');
    const { discard } = trash;
    trash.discard = async (entry, remove) => { session.edit(file, 'three'); return await discard(entry, remove); };
    await assert.rejects(session.discard('d', true), /changed/);
    assert.deepEqual([handle.text('d/a.js'), file.text, session.tabs.length, trash.items.length], ['one', 'three', 1, 0]);

    const { editor, trash: other } = await editorWith();
    const record = editor.store.add('grid', 'Notes');
    const notes = editor.session(record.id);
    const draft = notes.add('a.js', 'one');
    const keep = other.discard;
    other.discard = async (entry, remove) => { notes.edit(draft, `${draft.text}!`); return await keep(entry, remove); };
    await assert.rejects(notes.discard(draft), /changed/);
    assert.deepEqual([notes.files.length, draft.text], [1, 'one!']);
    await assert.rejects(editor.discardWorkspace(record.id), /changed/);
    assert.equal(editor.store.text(record.id).files[0].text, 'one!!');
    assert.equal(other.items.length, 0);
});

test('text typed while the files are being removed stays open', async () => {
    const { handle, session } = await openFolder((folder) => { folder.put('d/a.js', 'one'); folder.put('d/b.js', 'b'); });
    const file = await session.openPath('d/a.js');
    const { remove } = session.folder;
    session.folder.remove = async function (entries) {
        const left = await remove.call(this, entries);
        session.edit(file, 'typed late');
        return left;
    };
    await session.discard('d', true);
    assert.equal(handle.text('d/a.js'), null);
    assert.deepEqual([file.text, file.deleted, session.unsaved], ['typed late', true, 1]);
});

test('unsaved text that cannot be kept stays in Trash', async () => {
    const { session, trash, db } = await openFolder((folder) => folder.put('a.js', 'one'));
    session.edit(await session.openPath('a.js'), 'unsaved');
    await session.discard('a.js', false);
    db.put = async () => { throw failure('QuotaExceededError'); };
    await assert.rejects(session.restore(trash.items[0].payload, trash.loadBlob), /still in Trash/);
});

test('closing a folder waits until its unsaved text is kept', async () => {
    const db = database();
    const { editor, notices } = await editorWith({ db });
    const handle = new FakeFolder('project');
    handle.put('a.js', 'one');
    await editor.addFolder(handle, editor.main);
    const { id } = editor.store.records.at(-1);
    const session = editor.session(id);
    await session.connect();
    session.edit(await session.openPath('a.js'), 'unsaved');

    const { put } = db;
    db.put = async () => { throw failure('QuotaExceededError'); };
    await editor.close(id);
    assert.equal(editor.store.get(id).open, true);
    assert.equal(editor.sessions.get(id), session);
    assert.equal(session.files.get('a.js').text, 'unsaved');
    assert.equal(session.destroyed, false);
    assert.match(notices.at(-1), /stays open/);
    assert.equal(notices.some((text) => /are kept/.test(text)), false);

    db.put = put;
    await editor.close(id);
    assert.equal(editor.store.get(id).open, false);
    assert.equal(editor.sessions.has(id), false);
    assert.equal(db.saved.get(id).state.drafts[0].text, 'unsaved');
    assert.match(notices.at(-1), /are kept/);
});

test('a folder reopened while it is closing keeps its session', async () => {
    const { editor } = await editorWith();
    await editor.addFolder(new FakeFolder('project'), editor.main);
    const { id } = editor.store.records.at(-1);
    const session = editor.session(id);
    const closing = editor.close(id);
    editor.reopen(id, editor.main);
    await closing;
    assert.equal(editor.session(id), session);
    assert.equal(session.destroyed, false);
});

test('a workspace that cannot be taken off the list keeps its text', async () => {
    const { editor, storage, trash } = await editorWith();
    const record = editor.store.add('grid', 'Notes');
    editor.session(record.id).add('a.js', 'precious');
    editor.session(record.id).keep();
    editor.store.save();
    const { set } = storage;
    storage.set = (key, value) => { if (key === LIST_KEY) throw failure('QuotaExceededError'); set(key, value); };
    await assert.rejects(editor.discardWorkspace(record.id));
    assert.equal(editor.store.get(record.id)?.open, true);
    assert.equal(editor.store.text(record.id).files[0].text, 'precious');
    assert.equal(trash.items.length, 0);
    storage.set = set;
    const { remove } = storage;
    storage.remove = () => { throw failure('QuotaExceededError'); };
    await editor.discardWorkspace(record.id);
    storage.remove = remove;
    assert.equal(editor.store.get(record.id), null);
    assert.equal(storage.get(LIST_KEY).list.some((entry) => entry.id === record.id), false);
    assert.equal(trash.items.length, 1, 'text left behind does not undo the delete');

    const listed = editor.store.records.length;
    storage.set = (key, value) => { if (key === LIST_KEY) throw failure('QuotaExceededError'); set(key, value); };
    await assert.rejects(editor.restoreTrashItem(trash.items[0], trash.items[0].payload));
    assert.equal(editor.store.records.length, listed, 'a failed restore leaves nothing half made');
    storage.set = set;
    await editor.restoreTrashItem(trash.items[0], trash.items[0].payload);
    assert.equal(editor.store.text(editor.store.records.at(-1).id).files[0].text, 'precious');
});

test('a workspace can be moved to a new window from the main one, and back', async () => {
    const { editor, window } = await editorWith();
    const menu = (host) => {
        let items;
        host.ui = { showContextMenu: (x, y, entries) => { items = entries; } };
        WorkspaceTabs.prototype._tabMenu.call({ host, editor, _removeItem: () => ({}) }, 0, 0, editor.store.get(DRAFTS_ID));
        return items.map((item) => item.label);
    };
    assert.ok(menu(editor.main).includes('Move to New Window'));
    assert.ok(!menu(editor.main).includes('Move to Main Window'));
    assert.ok(menu(window()).includes('Move to Main Window'));
});
