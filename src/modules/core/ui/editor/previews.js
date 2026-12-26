// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { is3DModelType, resolveMimeType } from '../../files/FileTypeSupport.js';
import { importText } from './workspace.js';

// As in FileManager.openLocalFile, avoid materializing very large stored
// files. Only Grid's local storage API can supply a streaming URL.
export function largePreview({ name, mimeType, hash }, size, files) {
    const type = resolveMimeType(mimeType, name);
    const kind = type.split('/')[0];
    const downloadUrl = files?.getBlobUrl(hash, { downloadName: name });
    const file = { name, size, streamOnly: true, downloadUrl };
    if (kind === 'audio' || kind === 'video') {
        const url = files?.getBlobUrl(hash, { mimeType: type });
        if (url) return { ...file, kind, url };
    }
    return { ...file, kind: 'unsupported', reason: 'This file is too large to preview here.' };
}

// The viewer a file opens in, or null when it should be read as text.
export function mediaPreview(blob, { name, mimeType, modelUpAxis }) {
    const type = resolveMimeType(mimeType || blob.type, name);
    const file = { name, mimeType: type, blob, modelUpAxis };
    if (is3DModelType(type, name)) return { ...file, kind: 'model' };
    if (type === 'application/pdf' || /\.pdf$/i.test(name)) return { ...file, kind: 'pdf' };
    const kind = type.split('/')[0];
    if (['image', 'video', 'audio'].includes(kind)) {
        if (kind === 'image' && blob.size > 64 * 1024 * 1024) {
            return { ...file, kind: 'unsupported', reason: 'Image previews are limited to 64 MiB.' };
        }
        return { ...file, kind };
    }
    return null;
}

export async function readDocument(blob, meta) {
    if (!blob) throw new Error('File unavailable. Download it in Grid first.');
    const media = mediaPreview(blob, meta);
    if (media) return media;
    const { name, modelUpAxis } = meta;
    const file = { name, mimeType: resolveMimeType(meta.mimeType || blob.type, name), blob, modelUpAxis };
    try {
        return { name, text: await importText(blob) };
    } catch (error) {
        const reason = error instanceof TypeError ? 'This file is binary or uses an unsupported text encoding.' : error.message;
        return { ...file, kind: 'unsupported', reason };
    }
}

// Give each selection a fresh host. Late decoder callbacks can never replace
// the next tab, even when switching back to the same file.
export function mountPreview(host, file, viewers) {
    const controller = new AbortController();
    const { signal } = controller;
    const pane = document.createElement('div');
    pane.className = 'ge-preview';
    host.appendChild(pane);
    function unavailable(reason) {
        if (signal.aborted) return;
        const box = document.createElement('div');
        const title = document.createElement('h3');
        title.textContent = 'No preview available';
        box.append(title, reason);
        pane.replaceChildren(box);
    }
    if (file.kind === 'unsupported') {
        unavailable(file.reason);
    } else if (file.kind === 'text') {
        pane.classList.add('ge-reading');
        const note = document.createElement('p');
        note.textContent = file.reason;
        const text = document.createElement('pre');
        text.tabIndex = 0;
        text.textContent = file.text;
        pane.append(note, text);
    } else if (file.kind === 'model' || file.kind === 'pdf') {
        pane.textContent = 'Loading preview…';
        viewers.mountEditorPreview(pane, file, signal).catch(() =>
            unavailable('Grid could not render this file. It may be damaged or require additional resources.'));
    } else {
        const image = file.kind === 'image';
        const node = document.createElement(image ? 'img' : file.kind);
        const { blob, mimeType } = file;
        const url = file.url || URL.createObjectURL(blob.type === mimeType ? blob : blob.slice(0, blob.size, mimeType));
        node.setAttribute('aria-label', file.name);
        if (image) node.alt = file.name;
        else {
            node.controls = true;
            node.preload = 'metadata';
            node.playsInline = true;
            if (file.time) node.currentTime = file.time;
        }
        node.onerror = () => unavailable(image ? 'Grid could not decode this image.' :
            'This player could not read the file. Its format or codec may be unsupported.');
        node.src = url;
        pane.appendChild(node);
        signal.addEventListener('abort', () => {
            node.onerror = null;
            if (!image) {
                node.pause();
                file.time = node.currentTime;
            }
            node.removeAttribute('src');
            if (!image) node.load();
            if (!file.url) URL.revokeObjectURL(url);
        }, { once: true });
    }
    return () => { controller.abort(); pane.remove(); };
}
