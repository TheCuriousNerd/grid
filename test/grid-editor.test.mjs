// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_BYTES, MAX_FILES, fileName, languageFor, restoreDrafts, newDraft, importText, draftState }
    from '../src/modules/core/ui/editor/workspace.js';
import { bindEditorDrops, droppedFiles } from '../src/modules/core/ui/editor/drops.js';
import { readDocument, largePreview } from '../src/modules/core/ui/editor/previews.js';
import { getHelpPage } from '../src/modules/core/ui/HelpContent.js';
import { BUNDLED_MODULES } from '../src/modules/core/ui/ModuleCatalog.js';
import { WINDOW_LAUNCHERS } from '../src/modules/core/ui/WindowLauncherWidgets.js';
import { collectNotices } from '../scripts/third-party-notices.mjs';
import { gridEditorPlugin } from '../scripts/grid-editor-bundle.mjs';

test('new profiles get an editable module example, never shared state', () => {
    const a = restoreDrafts(null);
    assert.match(a.files[0].text, /export const manifest/);
    a.files[0].text = 'another profile';
    assert.notEqual(restoreDrafts(null).files[0].text, a.files[0].text);
    assert.equal(restoreDrafts({ files: [null, {}] }).active, 'hello.js');
});

test('draft restoration preserves selection and text, deconflicts imported files and bounds the list', () => {
    const data = { active: 'b.ts', files: [{ name: 'a', text: 'data' }, { name: 'b.ts', text: '' }] };
    const copy = restoreDrafts(data);
    assert.deepEqual(copy, { ...data, tabs: ['a', 'b.ts'] });
    assert.equal(newDraft(copy.files, 'b.ts').name, 'b-2.ts');
    assert.equal(fileName(' b.ts ', copy.files, copy.files[1]), 'b.ts');
    assert.throws(() => fileName('a', copy.files, copy.files[1]));
    for (const name of ['', '../hello', '.', '..', 'x\\y', 'x\0y']) assert.throws(() => newDraft([], name));
    assert.throws(() => newDraft(Array(MAX_FILES).fill(copy.files[0])));
});

test('extension detection and UTF-8 import never interpret file contents', async () => {
    assert.equal(languageFor('data.JSON'), 'json');
    assert.equal(languageFor('script.mjs'), 'javascript');
    assert.equal(languageFor('main.ts'), 'typescript');
    assert.equal(languageFor('file.constructor'), 'plaintext');
    const text = '</script><script>throw Error()</script> λ';
    assert.equal(await importText(new Blob([text])), text);
    await assert.rejects(importText(new Blob(['one\0two'])), /Binary/);
    await assert.rejects(importText(new Blob([Uint8Array.of(255)])));
    await assert.rejects(importText(new Blob(['a'.repeat(MAX_BYTES + 1)])), /512/);
});

test('built-in editor is discoverable without the server add-on', () => {
    assert.equal(getHelpPage('grid-editor').title, 'Grid Editor');
    assert.equal(WINDOW_LAUNCHERS.find(l => l.key === 'editor').uiAPI, 'openGridEditor');
    assert.equal(BUNDLED_MODULES.some(m => m.id === 'ext.code-ide'), false);
    const registry = JSON.parse(readFileSync(new URL('../docs/module-registry/index.json', import.meta.url)));
    assert.equal(registry.modules.some(m => m.id === 'ext.code-ide'), false);
});

test('Monaco includes offline CSS, workers and upstream notices', async () => {
    const plugin = gridEditorPlugin();
    const source = await plugin.load(plugin.resolveId('virtual:grid-editor-runtime'));
    const bundle = JSON.parse(source.slice('export default '.length));
    assert.match(bundle.css, /monaco-editor/);
    assert.match(bundle.css, /data:font/);
    for (const key of ['editor', 'ts', 'json']) assert.ok(bundle.workers[key].length > 1000);
    const thirdParty = readFileSync(new URL('../node_modules/monaco-editor/ThirdPartyNotices.txt', import.meta.url),
        'utf8').replaceAll('\r\n', '\n').trim();
    assert.ok(collectNotices().text.includes(thirdParty));
});

test('closing tabs keeps drafts and excludes transient previews from storage', () => {
    const files = [newDraft([], 'a'), newDraft([], 'b')];
    const preview = { name: 'private.mp4', blob: new Blob(['bytes']) };
    const saved = draftState(files, [preview, files[1]], preview);
    assert.deepEqual(saved, { files, tabs: ['b'], active: 'b' });
    assert.deepEqual(restoreDrafts(saved), saved);
    assert.deepEqual(restoreDrafts({ ...saved, tabs: ['b', 'missing', 'b'] }), saved);
    assert.deepEqual(restoreDrafts(draftState(files, [], null)), { files, tabs: [], active: null });
    assert.deepEqual(restoreDrafts(draftState([], [], null)), { files: [], tabs: [], active: null });
});

test('preview formats bypass text decoding and unsupported files retain their bytes', async () => {
    const blob = new Blob([new Uint8Array(MAX_BYTES + 1)]);
    for (const [name, kind] of Object.entries({
        'clip.mp4': 'video', 'song.wav': 'audio', 'image.png': 'image', 'page.pdf': 'pdf',
        'scene.glb': 'model', 'mesh.obj': 'model', 'unknown.bin': 'unsupported'
    })) {
        const file = await readDocument(blob, { name });
        assert.equal(file.kind, kind, name);
        assert.equal(file.blob, blob);
    }
    for (const bytes of [[0], [255], [1, 2, 3]]) {
        const file = await readDocument(new Blob([Uint8Array.from(bytes)]), { name: 'binary' });
        assert.equal(file.kind, 'unsupported');
        assert.ok(file.reason);
    }
    assert.deepEqual(await readDocument(new Blob(['hello']), { name: 'a.txt' }), { name: 'a.txt', text: 'hello' });
});

test('large local videos stream without creating a multi-gigabyte blob', () => {
    const meta = { hash: 'test', name: 'clip.mp4' };
    const files = { getBlobUrl: (hash, options) => options.downloadName ? '/download' : '/stream' };
    const preview = largePreview(meta, 2 ** 31, files);
    assert.equal(preview.kind, 'video');
    assert.equal(preview.url, '/stream');
    assert.equal(preview.downloadUrl, '/download');
    assert.equal(largePreview(meta, 2 ** 31, null).kind, 'unsupported');
});

test('editor snapshots external drops in order and skips directories', () => {
    const a = new File(['a'], 'a.js');
    const b = new File(['b'], 'b.png');
    const transfer = { types: ['Files'], items: [
        { kind: 'file', getAsFile: () => a },
        { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) },
        { kind: 'file', getAsFile: () => b }
    ] };
    const targets = droppedFiles(transfer);
    transfer.items.length = 0;
    assert.deepEqual(targets, [{ file: a }, { file: b }]);
    assert.deepEqual(droppedFiles({ types: ['Files'], files: [b] }), [{ file: b }]);
});

test('editor accepts Grid file transfers without moving them or interpreting plain text', () => {
    const transfer = (type, data) => ({
        types: ['application/x-grid-' + type, 'text/plain'],
        getData: key => key === 'text/plain' ? 'ignored' : JSON.stringify(data)
    });
    const records = [{ cid: 'one', path: ['folder'] }, { cid: 'two', path: [] }];
    assert.deepEqual(droppedFiles(transfer('inventory', { records })), records.map(record => ({ record })));
    const files = [{ name: 'a', hash: '1' }, { name: 'b', hash: '2' }];
    assert.deepEqual(droppedFiles(transfer('local-file', { files, file: files[1] })),
        files.map(localFile => ({ localFile })));
    assert.deepEqual(droppedFiles(transfer('local-file', { file: files[0] })), [{ localFile: files[0] }]);
    assert.deepEqual(droppedFiles(transfer('object-hierarchy', ['box', 'file']), id => id === 'file'),
        [{ entityId: 'file' }]);
});

test('world drops preserve all companions and resolve Alt copies to their original file', async () => {
    const win = { el: Object.assign(new EventTarget(), { dataset: {}, ownerDocument: new EventTarget() }), activate() {} };
    const doc = new EventTarget();
    const controller = new AbortController();
    const ids = ['copy', 'box'];
    let preserved, response, opened;
    bindEditorDrops(win, { classList: { remove() {} } }, { contentDocument: doc }, controller.signal,
        id => id === 'copy', async targets => { opened = targets; }, assert.fail);
    const event = new CustomEvent('grid:entity-drop', { cancelable: true, detail: {
        entityIds: ids, sourceEntityIdByDraggedId: new Map([['copy', 'source']]),
        preserveEntities: values => { preserved = values; },
        respondWith: promise => { response = promise; }
    } });
    assert.equal(win.el.dispatchEvent(event), false);
    await response;
    assert.deepEqual(preserved, ids);
    assert.deepEqual(opened, [{ entityId: 'source' }]);
    controller.abort();
    assert.equal(win.el.dispatchEvent(new CustomEvent('grid:entity-drop', { cancelable: true })), true);
});

test('Monaco file drops consume the transfer, leave text alone and stop on editor disposal', () => {
    const doc = Object.assign(new EventTarget(), { getElementById: () => null });
    const el = Object.assign(new EventTarget(), { dataset: {}, ownerDocument: doc });
    const frame = { contentDocument: new EventTarget() };
    const root = { classList: { remove() {}, add() {} } };
    const lifetime = new AbortController();
    const opened = [];
    bindEditorDrops({ el, activate() {} }, root, frame, lifetime.signal, () => false,
        files => opened.push(...files), assert.fail);
    const file = new File(['sample'], 'test.txt');
    const dispatch = (type, types) => {
        const event = new Event(type, { cancelable: true });
        event.dataTransfer = { types, files: [file] };
        frame.contentDocument.dispatchEvent(event);
        return event;
    };
    assert.equal(dispatch('drop', ['text/plain']).defaultPrevented, false);
    assert.equal(dispatch('dragover', ['Files']).dataTransfer.dropEffect, 'copy');
    assert.equal(dispatch('drop', ['Files']).defaultPrevented, true);
    lifetime.abort();
    assert.equal(dispatch('drop', ['Files']).defaultPrevented, false);
    assert.deepEqual(opened, [{ file }]);
});

test('PDF.js gets a renderer-local byte view for iframe files and retains URL range loading', async () => {
    const { runInNewContext } = await import('node:vm');
    const { pdfSource } = await import('../src/modules/core/files/pdfSource.js');
    const foreign = runInNewContext('new Uint8Array([37, 80, 68, 70]).buffer');
    assert.equal(foreign instanceof ArrayBuffer, false);
    const { data } = await pdfSource({ arrayBuffer: async () => foreign });
    assert.ok(data instanceof Uint8Array);
    assert.equal(data.buffer, foreign);
    assert.deepEqual([...data], [37, 80, 68, 70]);
    assert.deepEqual(await pdfSource('/blob/test'), {
        url: '/blob/test', disableAutoFetch: true, rangeChunkSize: 262144
    });
});

test('desktop fallback types only bounded PDF data and preserves every byte', async () => {
    const { pdfFallbackBlob } = await import('../src/modules/core/files/pdfSource.js');
    const source = new Blob(['%PDF-1.7\n', Uint8Array.of(255, 0, 1)], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(source);
    try {
        const result = await pdfFallbackBlob(url);
        assert.equal(result.type, 'application/pdf');
        assert.deepEqual(await result.arrayBuffer(), await source.arrayBuffer());
        await assert.rejects(pdfFallbackBlob(url, AbortSignal.abort()), { name: 'AbortError' });
    } finally {
        URL.revokeObjectURL(url);
    }
    await assert.rejects(pdfFallbackBlob(new Blob(['<html>'])), /Invalid PDF/);
    await assert.rejects(pdfFallbackBlob({ size: 64 * 1024 * 1024 + 1 }), /64 MiB/);
});
