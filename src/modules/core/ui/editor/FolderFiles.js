// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Real files in one folder the person chose, over the browser's File System
 * Access API. Nothing outside that folder is reachable, and nothing is written
 * except through `write`, `create`, `rename` and `remove` below.
 *
 * Paths are relative to the folder and use "/" on every system.
 */
export const MAX_TEXT_BYTES = 5 * 1024 * 1024;
export const MAX_TRASH_BYTES = 500 * 1024 * 1024;
export const MAX_TRASH_FILES = 5000;
const MAX_FIND_FILES = 20000;
// Shown in the tree and openable, but too large and generated to search.
const UNSEARCHED = new Set(['node_modules', 'bower_components', 'dist', 'build', 'out', 'target', 'vendor',
    'coverage', 'venv', '.venv', '__pycache__', '.next', '.cache', 'Pods']);

export const canOpenFolders = () => typeof globalThis.showDirectoryPicker === 'function';
export const parentPath = (path) => path.split('/').slice(0, -1).join('/');
export const baseName = (path) => path.split('/').at(-1);
export const joinPath = (folder, name) => folder ? `${folder}/${name}` : name;
export const isInside = (path, folder) => path === folder || path.startsWith(`${folder}/`);

const named = (name, message, extra) => Object.assign(new Error(message), { name, ...extra });
const missing = (error) => error?.name === 'NotFoundError' || error?.name === 'TypeMismatchError';

export function checkName(name) {
    const value = String(name ?? '').trim();
    if (!value || value.length > 255 || /[\\/\x00-\x1f]/.test(value) || /^\.{1,2}$/.test(value)) {
        throw new Error('Use a name without slashes.');
    }
    return value;
}

export async function hashBytes(buffer) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Text is edited with "\n" only. What the file really used is kept beside it
// and put back on save, so an edit never rewrites lines nobody touched.
export function decodeText(buffer) {
    let raw;
    try {
        raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    } catch {
        return null;
    }
    if (/[\x00-\x08\x0e-\x1f]/.test(raw)) return null;
    const windows = raw.match(/\r\n/g)?.length || 0;
    const unix = (raw.match(/\n/g)?.length || 0) - windows;
    const old = (raw.match(/\r/g)?.length || 0) - windows;
    const bom = raw.startsWith('\uFEFF');
    return {
        text: raw.slice(bom ? 1 : 0).replace(/\r\n?/g, '\n'),
        bom,
        eol: windows > unix + old ? '\r\n' : '\n',
        mixedEol: old > 0 || (windows > 0 && unix > 0)
    };
}

export function encodeText({ text, bom, eol }) {
    const body = eol === '\r\n' ? text.replaceAll('\n', '\r\n') : text;
    return new TextEncoder().encode((bom ? '\uFEFF' : '') + body);
}

// Readable text in some other encoding can still be looked at.
export function decodeForeignText(buffer) {
    const bytes = new Uint8Array(buffer);
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
        : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'windows-1252';
    const text = new TextDecoder(encoding).decode(buffer);
    return /[\x00-\x08\x0e-\x1f]/.test(text) ? null : text;
}

// A File describes the version on disk when it was made. Reading one after
// another program saved again throws, so ask once more for the current one.
async function readFile(handle) {
    for (let attempt = 0; ; attempt++) {
        const file = await handle.getFile();
        try {
            return { file, buffer: await file.arrayBuffer() };
        } catch (error) {
            if (error?.name !== 'NotReadableError' || attempt >= 2) throw error;
        }
    }
}

export class FolderFiles {
    constructor(handle) {
        this.handle = handle;
        this.name = handle.name;
    }

    // Browsers require a click before they show their question, so `ask` only
    // works from one.
    async permitted(ask = false) {
        const mode = { mode: 'readwrite' };
        if (await this.handle.queryPermission(mode) === 'granted') return true;
        return ask && await this.handle.requestPermission(mode) === 'granted';
    }

    async folder(path = '', { create = false } = {}) {
        let handle = this.handle;
        for (const part of path ? path.split('/') : []) {
            handle = await handle.getDirectoryHandle(part, { create });
        }
        return handle;
    }

    async fileHandle(path) {
        return await (await this.folder(parentPath(path))).getFileHandle(baseName(path));
    }

    async exists(path) {
        try {
            const folder = await this.folder(parentPath(path));
            try {
                return await folder.getFileHandle(baseName(path));
            } catch (error) {
                if (error?.name === 'NotFoundError') return null;
                return await folder.getDirectoryHandle(baseName(path));
            }
        } catch (error) {
            if (missing(error)) return null;
            throw error;
        }
    }

    async list(path = '', { hidden = false } = {}) {
        const entries = [];
        for await (const [name, handle] of (await this.folder(path)).entries()) {
            if (!hidden && name === '.git') continue;
            entries.push({ name, path: joinPath(path, name), directory: handle.kind === 'directory' });
        }
        const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        return entries.sort((a, b) => b.directory - a.directory || order.compare(a.name, b.name));
    }

    async stat(path) {
        const { size, lastModified } = await (await this.fileHandle(path)).getFile();
        return { size, lastModified };
    }

    async file(path) {
        return await (await this.fileHandle(path)).getFile();
    }

    async read(path) {
        const { file, buffer } = await readFile(await this.fileHandle(path));
        return { file, buffer, hash: await hashBytes(buffer), size: file.size, lastModified: file.lastModified };
    }

    /**
     * Replace a file, but only while it still holds what `expected` names.
     * Pass null to write whatever is there now, or when the file is new.
     */
    async write(path, bytes, expected = null) {
        const wanted = await hashBytes(bytes);
        let handle;
        if (expected) {
            let current;
            try {
                handle = await this.fileHandle(path);
                current = await hashBytes((await readFile(handle)).buffer);
            } catch (error) {
                if (missing(error)) throw named('FileChangedError', 'This file was deleted outside Grid.', { deleted: true });
                throw error;
            }
            if (current !== expected && current !== wanted) {
                throw named('FileChangedError', 'This file changed outside Grid.', { deleted: false });
            }
        } else {
            const folder = await this.folder(parentPath(path), { create: true });
            handle = await folder.getFileHandle(baseName(path), { create: true });
        }
        const writer = await handle.createWritable();
        try {
            await writer.write(bytes);
        } catch (error) {
            await writer.abort().catch(() => {});
            throw error;
        }
        await writer.close();
        const { file, buffer } = await readFile(handle);
        if (await hashBytes(buffer) !== wanted) throw new Error('The saved file does not match your text. Save again.');
        return { hash: wanted, size: file.size, lastModified: file.lastModified };
    }

    async create(path, { directory = false } = {}) {
        checkName(baseName(path));
        if (await this.exists(path)) throw new Error(`“${baseName(path)}” already exists here.`);
        const folder = await this.folder(parentPath(path));
        if (directory) await folder.getDirectoryHandle(baseName(path), { create: true });
        else await folder.getFileHandle(baseName(path), { create: true });
    }

    // Files only: browsers have no way to rename a folder in one step.
    async rename(path, name) {
        const next = joinPath(parentPath(path), checkName(name));
        if (next === path) return path;
        const handle = await this.fileHandle(path);
        const occupant = await this.exists(next);
        // On most Macs and PCs "a.js" and "A.js" are the same file.
        if (occupant && !await occupant.isSameEntry(handle)) throw new Error(`“${baseName(next)}” already exists here.`);
        if (typeof handle.move !== 'function') throw new Error('This browser cannot rename files.');
        await handle.move(baseName(next));
        return next;
    }

    // Every file below the folder, for Find File. Reads folders level by level
    // so files near the top are found first.
    async find(signal) {
        const files = [];
        const queue = [''];
        while (queue.length && files.length < MAX_FIND_FILES) {
            signal?.throwIfAborted();
            const listed = await Promise.all(queue.splice(0, 16).map((path) => this.list(path).catch(() => [])));
            for (const entry of listed.flat()) {
                if (!entry.directory) files.push(entry.path);
                else if (!UNSEARCHED.has(entry.name)) queue.push(entry.path);
            }
        }
        return { files: files.slice(0, MAX_FIND_FILES), complete: !queue.length && files.length <= MAX_FIND_FILES };
    }

    // Everything at a path, with hidden entries, folders before what is in them.
    async collect(path) {
        const root = await this.exists(path);
        if (!root) throw new Error('This item is no longer in the folder.');
        if (root.kind === 'file') return [{ path, directory: false, file: await root.getFile() }];
        const entries = [{ path, directory: true }];
        let bytes = 0;
        for (let at = 0; at < entries.length; at++) {
            if (!entries[at].directory) continue;
            for (const entry of await this.list(entries[at].path, { hidden: true })) {
                const file = entry.directory ? null : await this.file(entry.path);
                bytes += file?.size || 0;
                entries.push({ path: entry.path, directory: entry.directory, file });
                if (entries.length > MAX_TRASH_FILES || bytes > MAX_TRASH_BYTES) {
                    throw new Error('This folder is too large for Trash (limit 5,000 items or 500 MB). '
                        + 'Delete it with your computer’s file manager instead.');
                }
            }
        }
        return entries;
    }

    /**
     * Remove exactly what `collect` returned. Nothing is removed when any file
     * changed since. Folders go last and only when empty, so an entry the
     * browser cannot see, such as a symbolic link, is left alone with them.
     * Returns the paths that stayed; throws only when everything stayed.
     */
    async remove(entries) {
        for (const { path, file } of entries) {
            if (!file) continue;
            const now = await this.stat(path);
            if (now.size !== file.size || now.lastModified !== file.lastModified) {
                throw new Error(`“${baseName(path)}” changed while it was moving to Trash. Try again.`);
            }
        }
        const left = [];
        let failure = null;
        for (const { path, directory } of [...entries].reverse().sort((a, b) => a.directory - b.directory)) {
            try {
                await (await this.folder(parentPath(path))).removeEntry(baseName(path));
            } catch (error) {
                left.push(path);
                failure = error;
            }
        }
        if (left.length === entries.length) throw failure;
        return left;
    }
}
