// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const DRAFT_KEY = 'grid-editor.v1';
export const MAX_BYTES = 512 * 1024;
export const MAX_FILES = 32;

const extensions = {
    js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    ts: 'typescript', tsx: 'typescript', json: 'json', html: 'html', htm: 'html',
    css: 'css', md: 'markdown', py: 'python', yml: 'yaml', yaml: 'yaml',
    sh: 'shell', rs: 'rust', cpp: 'cpp', go: 'go', sql: 'sql'
};
export function languageFor(name) {
    if (!name.includes('.')) return 'plaintext';
    const ext = name.toLowerCase().split('.').pop();
    return Object.hasOwn(extensions, ext) ? extensions[ext] : 'plaintext';
}

export function fileName(name, files, except) {
    const value = name.trim();
    if (!value || value.length > 100 || /[\\/\x00-\x1f]/.test(value) || /^\.{1,2}$/.test(value)) {
        throw new Error('Use a file name of 1–100 characters without slashes.');
    }
    if (files.some(f => f !== except && f.name === value)) throw new Error('That draft name is in use.');
    return value;
}

export function newDraft(files, name = 'untitled.js', text = '') {
    if (files.length >= MAX_FILES) throw new Error('Download and delete a draft first. Maximum 32 files.');
    const base = fileName(name, []);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const extension = dot > 0 ? base.slice(dot) : '';
    let candidate = base;
    for (let i = 2; files.some(file => file.name === candidate); i++) {
        candidate = stem + '-' + i + extension;
    }
    return { name: fileName(candidate, files), text };
}

export async function importText(blob) {
    if (!blob || blob.size > MAX_BYTES) throw new Error('Open a UTF-8 text file up to 512 KiB.');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer());
    if (/[\x00-\x08\x0e-\x1f]/.test(text)) throw new Error('Binary files cannot be opened as text.');
    return text;
}

export function restoreDrafts(data) {
    const files = [];
    for (const file of Array.isArray(data?.files) ? data.files.slice(0, MAX_FILES) : []) {
        if (typeof file?.name !== 'string' || typeof file.text !== 'string') continue;
        try { files.push(newDraft(files, file.name, file.text)); } catch { /* Skip malformed records. */ }
    }
    if (!files.length && !Array.isArray(data?.tabs)) files.push(newDraft([], 'hello.js', `// Grid module starter. Editing this file does not run it.
export const manifest = {
    id: 'ext.my-first-module',
    name: 'My first module',
    version: '1.0.0',
    dependencies: ['core.ui']
};

export default {
    onLoad(grid, ctx) {
        const ui = grid.modules.get('core.ui')?.api;
        ui?.showNotification?.('Hello from Grid Editor');
    }
};
`));
    const names = new Set(files.map(file => file.name));
    const tabs = Array.isArray(data?.tabs)
        ? [...new Set(data.tabs.filter(name => names.has(name)))]
        : [...names];
    return { files, tabs, active: tabs.includes(data?.active) ? data.active : tabs[0] ?? null };
}

// The tab strip also contains session-only previews. Never serialize their
// bytes, metadata, playback positions or file handles into profile storage.
export function draftState(files, tabs, active) {
    const names = tabs.filter(tab => files.includes(tab)).map(tab => tab.name);
    return { files, tabs: names, active: files.includes(active) ? active.name : names.at(-1) ?? null };
}
