// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { renderPrivacy } from './PrivacyPane.js';
import { SANDBOX_PERMISSION_LABELS } from '../../../core/sandbox/Permissions.js';
import { importVrmAvatarFile } from './AvatarImport.js';
import { renderAvatarModelSettings } from './AvatarModelSettings.js';
import { createVMCSettings } from './VMCSettings.js';
import { DiscPreview3D } from './DiscPreview3D.js';
import { ModuleHubView } from './ModuleHubView.js';
import { fetchCatalogSource, moduleUpdateSource } from './ModuleCatalog.js';
import { inspectModuleMetadata } from '../../../core/ModuleVersion.js';
import { normalizeAvatarNameLabel } from '../../../../shared/avatar-name-label.js';
import { ModuleEntity } from './ModuleEntity.js';
import {
    ESSENTIAL_MODULES,
    computeCodeIntegrity
} from '../../../core/ModuleManager.js';
import {
    inspectModuleTokens,
    scanModuleSource,
    summarizeScanFindings
} from '../../../core/ModuleScanner.js';
import {
    AVATAR_DISC_EFFECTS,
    AVATAR_DISC_MOTION_STYLES,
    AVATAR_DISC_STYLES,
    MAX_AVATAR_DISC_VARIANT,
    avatarDiscSignatureArchetype,
    avatarDiscSignatureArchetypeLabel,
    getAvatarDiscEffect,
    getAvatarDiscStyle,
    isComposedAvatarDisc,
    normalizeAvatarDisc,
    toClassicAvatarDisc
} from '../../../core/avatarDisc.js';
import { serializeColor, splitSerializedColor } from '../../../core/color.js';
import { AVATAR_DISC_SVG, avatarDiscSvgMarkup } from '../../../core/avatarDiscSvg.js';
import {
    MAX_DISC_PRESETS,
    deleteDiscPreset,
    readDiscPresets,
    saveDiscPreset
} from './DiscPresets.js';
import {
    createDataManagerView,
    removeFileDataStyles
} from './FileDataView.js';
import {
    createSettingsView,
    createSystemPane,
    ensureSettingsStyles,
    removeSettingsStyles
} from './SettingsView.js';
import { revealSetting } from './SettingsSearch.js';
import { appendIconLabel, renderIconValue, setGridIcon } from './icons/GridIcon.js';
import {
    captureTabStripOffset,
    enableTabStripWheelScroll,
    restoreTabStripOffset
} from './TabStripScroll.js';
import {
    DEFAULT_CAMERA_FOV,
    MIN_CAMERA_FOV,
    MAX_CAMERA_FOV,
    DEFAULT_THIRD_PERSON_POSITION_OFFSET,
    DEFAULT_THIRD_PERSON_ROTATION_OFFSET,
    MIN_THIRD_PERSON_DISTANCE,
    MAX_THIRD_PERSON_DISTANCE,
    MAX_THIRD_PERSON_POSITION_OFFSET,
    MAX_THIRD_PERSON_ROTATION_OFFSET
} from '../scene/index.js';

export const MODULE_MIME = 'application/x-grid-module';
export const GRID_MODULE_DESCRIPTOR_FORMAT = 'grid-module';
export const GRID_MODULE_DESCRIPTOR_VERSION = 1;
export const INVENTORY_FILE_MIME = 'application/x-grid-inventory';
export const LOCAL_FILE_MIME = 'application/x-grid-local-file';

const MAX_MODULE_SOURCE_BYTES = 1024 * 1024;
const MAX_MODULE_DESCRIPTOR_BYTES = 3 * 1024 * 1024;
const MAX_MODULE_DROP_ENTRIES = 256;
const MAX_MODULE_DROP_DEPTH = 8;
const MAX_MODULE_DROP_PATH_LENGTH = 512;
const MAX_ADDON_MANIFEST_BYTES = 64 * 1024;
const VALID_INTEGRITY = /^sha256-[a-f0-9]{64}$/;

function sourceBytes(text) {
    return new TextEncoder().encode(text).byteLength;
}

function transferTypes(dataTransfer) {
    return Array.from(dataTransfer?.types || []);
}

function gridFileFromBlob(meta, blob) {
    if (!blob) throw new Error(`No local bytes are available for ${meta?.name || 'that file'}`);
    const name = typeof meta?.name === 'string' && meta.name.trim()
        ? meta.name.trim()
        : 'module.js';
    return new File([blob], name, {
        type: meta?.mimeType || blob.type || '',
        lastModified: Number.isFinite(Number(meta?.lastModified))
            ? Number(meta.lastModified)
            : Date.now()
    });
}

export function snapshotGridModuleDrop(dataTransfer) {
    const types = transferTypes(dataTransfer);
    if (types.includes(INVENTORY_FILE_MIME)) {
        let payload = null;
        try {
            payload = JSON.parse(dataTransfer.getData(INVENTORY_FILE_MIME));
        } catch {
            throw new Error('The Inventory drag payload is invalid');
        }
        return {
            kind: 'inventory',
            records: Array.isArray(payload?.records)
                ? structuredClone(payload.records)
                : []
        };
    }
    if (types.includes(LOCAL_FILE_MIME)) {
        let payload = null;
        try {
            payload = JSON.parse(dataTransfer.getData(LOCAL_FILE_MIME));
        } catch {
            throw new Error('The local file drag payload is invalid');
        }
        return {
            kind: 'local',
            file: payload?.file && typeof payload.file === 'object'
                ? structuredClone(payload.file)
                : null
        };
    }
    return null;
}

function responseContentLength(response) {
    const value = response?.headers?.get?.('content-length');
    if (typeof value !== 'string' || !/^\s*\d+\s*$/.test(value)) return null;
    try {
        return BigInt(value.trim());
    } catch {
        return null;
    }
}

function responseByteChunk(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    throw new Error('Module source response returned a non-byte stream');
}

async function readBoundedResponseText(response, maximum, tooLargeMessage) {
    const body = response?.body;
    const declaredLength = responseContentLength(response);
    if (declaredLength !== null && declaredLength > BigInt(maximum)) {
        try {
            await body?.cancel?.('Module source exceeds the export limit');
        } catch {
            // The size error below is authoritative; cancellation is best-effort.
        }
        throw new Error(tooLargeMessage);
    }

    let reader = body?.getReader?.();
    let release = () => reader?.releaseLock?.();
    if (!reader && typeof body?.[Symbol.asyncIterator] === 'function') {
        const iterator = body[Symbol.asyncIterator]();
        reader = {
            read: () => iterator.next(),
            cancel: () => iterator.return?.()
        };
        release = () => {};
    }
    if (!reader || typeof reader.read !== 'function') {
        throw new Error(
            'Current module source cannot be safely exported because bounded response streaming is unavailable'
        );
    }

    let cancelled = false;
    const cancel = async () => {
        if (cancelled) return;
        cancelled = true;
        try {
            await reader.cancel?.('Module source exceeds the export limit');
        } catch {
            // Preserve the original size/read error.
        }
    };
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = responseByteChunk(value);
            total += chunk.byteLength;
            if (total > maximum) {
                await cancel();
                throw new Error(tooLargeMessage);
            }
            chunks.push(chunk);
        }
    } catch (error) {
        await cancel();
        throw error;
    } finally {
        release();
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
}

function assertExternalModuleId(id, label = 'Module id') {
    if (typeof id !== 'string' || !id ||
        id.length > 128 ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) {
        throw new Error(`${label} must be a valid external module id`);
    }
    if (id.startsWith('core.')) {
        throw new Error(`${label} cannot target a core module`);
    }
    return id;
}

/**
 * Return the literal id from `export const manifest = { id: "…" }`.
 * The conservative shape keeps a dropped file from choosing its install
 * authority through executable getters, spreads, or computed properties.
 */
export function extractExternalManifestId(source) {
    if (typeof source !== 'string') throw new TypeError('Module source must be a string');
    const tokens = inspectModuleTokens(source);
    for (let index = 0; index < tokens.length - 4; index++) {
        if (tokens[index].value !== 'export' ||
            !['const', 'let', 'var'].includes(tokens[index + 1]?.value) ||
            tokens[index + 2]?.value !== 'manifest' ||
            tokens[index + 3]?.value !== '=' ||
            tokens[index + 4]?.value !== '{') {
            continue;
        }
        let depth = 1;
        for (let cursor = index + 5; cursor < tokens.length && depth > 0; cursor++) {
            const token = tokens[cursor];
            if (token.value === '{') {
                depth++;
                continue;
            }
            if (token.value === '}') {
                depth--;
                continue;
            }
            if (depth !== 1 || token.value !== 'id') continue;
            if (tokens[cursor + 1]?.value !== ':' ||
                tokens[cursor + 2]?.type !== 'string') {
                throw new Error('Module manifest.id must be a literal string');
            }
            return assertExternalModuleId(
                tokens[cursor + 2].value,
                'Module manifest id'
            );
        }
        throw new Error('Module manifest must declare a literal external id');
    }
    throw new Error(
        'Module source must export a literal manifest with an external id'
    );
}

/**
 * Find the first module dependency syntax. Imported files cannot resolve from
 * Grid's content-pinned blob URL, so native imports are rejected before review.
 */
export function findUnsupportedModuleImport(source) {
    const tokens = inspectModuleTokens(source);
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        const previous = tokens[index - 1];
        if (token.value === 'import' && previous?.value !== '.') {
            const next = tokens[index + 1];
            if (next?.value === '.') continue; // import.meta is self-contained.
            if (next?.value === '(') {
                const specifier = tokens[index + 2]?.type === 'string'
                    ? tokens[index + 2].value
                    : null;
                return { kind: 'dynamic-import', specifier };
            }
            if (next?.type === 'string') {
                return { kind: 'import', specifier: next.value };
            }
            for (let cursor = index + 1; cursor < tokens.length; cursor++) {
                if (tokens[cursor].value === ';') break;
                if (tokens[cursor].value === 'from' &&
                    tokens[cursor + 1]?.type === 'string') {
                    return { kind: 'import', specifier: tokens[cursor + 1].value };
                }
            }
            return { kind: 'import', specifier: null };
        }
        if (token.value === 'export' &&
            ['*', '{'].includes(tokens[index + 1]?.value)) {
            for (let cursor = index + 1; cursor < tokens.length; cursor++) {
                if (tokens[cursor].value === ';') break;
                if (tokens[cursor].value === 'from' &&
                    tokens[cursor + 1]?.type === 'string') {
                    return { kind: 're-export', specifier: tokens[cursor + 1].value };
                }
            }
        }
    }
    return null;
}

export function parseGridModuleDescriptor(text) {
    let descriptor;
    try {
        descriptor = JSON.parse(text);
    } catch (error) {
        throw new Error(`Invalid .grid-module.json: ${error.message}`);
    }
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
        throw new Error('Invalid .grid-module.json: expected an object');
    }
    if (descriptor.format !== GRID_MODULE_DESCRIPTOR_FORMAT ||
        descriptor.version !== GRID_MODULE_DESCRIPTOR_VERSION) {
        throw new Error(
            `Unsupported module descriptor (expected ${GRID_MODULE_DESCRIPTOR_FORMAT} v${GRID_MODULE_DESCRIPTOR_VERSION})`
        );
    }
    assertExternalModuleId(descriptor.id, 'Descriptor id');
    if (typeof descriptor.source !== 'string') {
        throw new Error('Module descriptor must include source text');
    }
    if (descriptor.integrity !== undefined &&
        !VALID_INTEGRITY.test(descriptor.integrity)) {
        throw new Error('Module descriptor has an invalid SHA-256 integrity value');
    }
    return {
        format: GRID_MODULE_DESCRIPTOR_FORMAT,
        version: GRID_MODULE_DESCRIPTOR_VERSION,
        id: descriptor.id,
        source: descriptor.source,
        ...(descriptor.integrity ? { integrity: descriptor.integrity } : {}),
        ...(typeof descriptor.name === 'string' ? { name: descriptor.name } : {}),
        ...(typeof descriptor.sourceUrl === 'string'
            ? { sourceUrl: descriptor.sourceUrl }
            : {})
    };
}

export function createGridModuleDescriptor({
    id, source, integrity, name = null, sourceUrl = null
}) {
    assertExternalModuleId(id, 'Descriptor id');
    if (typeof source !== 'string') throw new TypeError('Module source must be a string');
    if (!VALID_INTEGRITY.test(integrity || '')) {
        throw new Error('A valid SHA-256 integrity value is required');
    }
    return {
        format: GRID_MODULE_DESCRIPTOR_FORMAT,
        version: GRID_MODULE_DESCRIPTOR_VERSION,
        id,
        ...(name ? { name } : {}),
        source,
        integrity,
        ...(sourceUrl ? { sourceUrl } : {})
    };
}

/**
 * Snapshot the protected drag store synchronously. Chromium may invalidate
 * DataTransferItem access as soon as the event handler yields.
 */
export function snapshotNativeModuleDrop(dataTransfer) {
    const items = Array.from(dataTransfer?.items || [])
        .filter((item) => item.kind === 'file')
        .map((item) => ({
            entry: item.webkitGetAsEntry?.() || null,
            file: item.getAsFile?.() || null
        }));
    if (!items.length) {
        const files = Array.from(dataTransfer?.files || []);
        return { kind: 'files', files };
    }
    return { kind: 'entries', items };
}

function fileFromEntry(entry) {
    return new Promise((resolve, reject) => {
        entry.file(resolve, (error) =>
            reject(error || new Error(`Could not read '${entry.name}'`)));
    });
}

async function directoryEntries(entry) {
    const reader = entry.createReader();
    const entries = [];
    while (true) {
        const batch = await new Promise((resolve, reject) => {
            reader.readEntries(resolve, (error) =>
                reject(error || new Error(`Could not read folder '${entry.name}'`)));
        });
        if (!batch?.length) break;
        entries.push(...batch);
        if (entries.length > MAX_MODULE_DROP_ENTRIES) {
            throw new Error(
                `Module folder contains too many entries (maximum ${MAX_MODULE_DROP_ENTRIES})`
            );
        }
    }
    return entries;
}

function assertDropPath(path, depth) {
    if (depth > MAX_MODULE_DROP_DEPTH) {
        throw new Error(
            `Module folder is nested too deeply (maximum ${MAX_MODULE_DROP_DEPTH} levels)`
        );
    }
    if (path.length > MAX_MODULE_DROP_PATH_LENGTH) {
        throw new Error(
            `Module folder contains a path longer than ${MAX_MODULE_DROP_PATH_LENGTH} characters`
        );
    }
}

async function collectEntryFiles(entry, path, depth, state) {
    assertDropPath(path, depth);
    state.count++;
    if (state.count > MAX_MODULE_DROP_ENTRIES) {
        throw new Error(
            `Module folder contains too many entries (maximum ${MAX_MODULE_DROP_ENTRIES})`
        );
    }
    if (entry.isFile) {
        state.files.push({ path, file: await fileFromEntry(entry) });
        return;
    }
    if (!entry.isDirectory) {
        throw new Error(`Unsupported dropped entry '${path}'`);
    }
    for (const child of await directoryEntries(entry)) {
        await collectEntryFiles(
            child,
            `${path}/${child.name}`,
            depth + 1,
            state
        );
    }
}

async function collectModuleDropFiles(snapshot) {
    if (snapshot?.kind === 'files') {
        const files = Array.from(snapshot.files || []);
        if (!files.length) throw new Error('No module file or folder was provided');
        const records = files.map((file) => ({
            path: file.webkitRelativePath || file.name,
            file
        }));
        if (records.length > MAX_MODULE_DROP_ENTRIES) {
            throw new Error(
                `Module folder contains too many files (maximum ${MAX_MODULE_DROP_ENTRIES})`
            );
        }
        for (const record of records) {
            const depth = record.path.split('/').filter(Boolean).length - 1;
            assertDropPath(record.path, depth);
        }
        const folderSelection = records.some((record) => record.path.includes('/'));
        if (!folderSelection && records.length !== 1) {
            throw new Error('Import one module file or one module folder at a time');
        }
        if (folderSelection) {
            const roots = new Set(records.map((record) => record.path.split('/')[0]));
            if (roots.size !== 1) {
                throw new Error('Import one module folder at a time');
            }
        }
        return {
            kind: folderSelection ? 'folder' : 'file',
            rootName: folderSelection
                ? records[0].path.split('/')[0]
                : records[0].file.name,
            files: records
        };
    }

    const items = Array.from(snapshot?.items || []);
    if (items.length !== 1) {
        throw new Error('Drop one module file or one module folder at a time');
    }
    const item = items[0];
    if (!item.entry) {
        if (!item.file) throw new Error('The dropped item could not be read');
        return {
            kind: 'file',
            rootName: item.file.name,
            files: [{ path: item.file.name, file: item.file }]
        };
    }
    const state = { count: 0, files: [] };
    await collectEntryFiles(item.entry, item.entry.name, 0, state);
    if (!state.files.length) throw new Error('The dropped module folder is empty');
    return {
        kind: item.entry.isDirectory ? 'folder' : 'file',
        rootName: item.entry.name,
        files: state.files
    };
}

function relativeDropPath(path, rootName, isFolder) {
    if (!isFolder) return path;
    const prefix = `${rootName}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function normalizeAddonEntry(entry) {
    if (typeof entry !== 'string' || !/\.m?js$/i.test(entry)) {
        throw new Error('addon.json client.entry must point to one .js or .mjs file');
    }
    const normalized = entry.replaceAll('\\', '/').replace(/^\.\//, '');
    const segments = normalized.split('/');
    if (!normalized || normalized.startsWith('/') ||
        segments.some((segment) => !segment || segment === '.' || segment === '..')) {
        throw new Error('addon.json client.entry must stay inside the dropped folder');
    }
    return normalized;
}

async function readImportFile(file, label, maximum = MAX_MODULE_SOURCE_BYTES) {
    if (Number.isFinite(file?.size) && file.size > maximum) {
        throw new Error(`${label} is too large (maximum ${Math.round(maximum / 1024)} KiB)`);
    }
    if (typeof file?.text !== 'function') {
        throw new Error(`${label} cannot be read as text`);
    }
    const text = await file.text();
    if (sourceBytes(text) > maximum) {
        throw new Error(`${label} is too large (maximum ${Math.round(maximum / 1024)} KiB)`);
    }
    return text;
}

async function candidateFromModuleDrop(snapshot) {
    const collected = await collectModuleDropFiles(snapshot);
    const isFolder = collected.kind === 'folder';
    const records = collected.files.map((record) => ({
        ...record,
        relativePath: relativeDropPath(record.path, collected.rootName, isFolder)
    }));
    const byPath = new Map(records.map((record) => [record.relativePath, record]));

    let sourceRecord;
    let expectedId = null;
    let expectedIntegrity = null;
    let displayName = null;
    let origin;
    let note = null;
    let allowDeclaredIdWithoutManifest = false;

    if (!isFolder) {
        const record = records[0];
        const lowerName = record.file.name.toLowerCase();
        if (lowerName.endsWith('.grid-module.json')) {
            const descriptor = parseGridModuleDescriptor(
                await readImportFile(
                    record.file,
                    record.file.name,
                    MAX_MODULE_DESCRIPTOR_BYTES
                )
            );
            sourceRecord = {
                file: {
                    name: `${descriptor.id}.js`,
                    size: sourceBytes(descriptor.source),
                    text: async () => descriptor.source
                },
                relativePath: `${descriptor.id}.js`
            };
            expectedId = descriptor.id;
            expectedIntegrity = descriptor.integrity || null;
            displayName = descriptor.name || null;
            origin = record.file.name;
            allowDeclaredIdWithoutManifest = true;
        } else if (/\.m?js$/i.test(record.file.name)) {
            sourceRecord = record;
            origin = record.file.name;
        } else {
            throw new Error(
                'Import a .js/.mjs module, a .grid-module.json descriptor, or a module folder'
            );
        }
    } else {
        const addonRecord = byPath.get('addon.json');
        if (addonRecord) {
            const addonText = await readImportFile(
                addonRecord.file,
                'addon.json',
                MAX_ADDON_MANIFEST_BYTES
            );
            let addon;
            try {
                addon = JSON.parse(addonText);
            } catch (error) {
                throw new Error(`Invalid addon.json: ${error.message}`);
            }
            if (!addon || typeof addon !== 'object' || Array.isArray(addon)) {
                throw new Error('Invalid addon.json: expected an object');
            }
            expectedId = assertExternalModuleId(addon.id, 'addon.json id');
            allowDeclaredIdWithoutManifest = true;
            displayName = typeof addon.name === 'string' ? addon.name : null;
            const clientEntry = normalizeAddonEntry(addon.client?.entry);
            sourceRecord = byPath.get(clientEntry);
            if (!sourceRecord) {
                throw new Error(
                    `addon.json client.entry '${clientEntry}' was not found in the dropped folder`
                );
            }
            origin = `${collected.rootName}/${clientEntry}`;
            if (addon.server) {
                note =
                    'This import installs only addon.json’s client entry. Server-side addon files are not installed from the Cyberdeck.';
            }
        } else {
            const recognized = ['module.js', 'module.mjs', 'index.js', 'index.mjs']
                .filter((path) => byPath.has(path));
            if (recognized.length > 1) {
                throw new Error(
                    `Module folder is ambiguous: found multiple entry files (${recognized.join(', ')})`
                );
            }
            if (!recognized.length) {
                throw new Error(
                    'Module folder needs module.js, module.mjs, index.js, index.mjs, or addon.json with client.entry'
                );
            }
            sourceRecord = byPath.get(recognized[0]);
            origin = `${collected.rootName}/${recognized[0]}`;
        }
    }

    const source = await readImportFile(
        sourceRecord.file,
        sourceRecord.relativePath || sourceRecord.file.name
    );
    const unsupportedImport = findUnsupportedModuleImport(source);
    if (unsupportedImport) {
        const specifier = unsupportedImport.specifier
            ? ` '${unsupportedImport.specifier}'`
            : '';
        const relative = unsupportedImport.specifier?.startsWith('.') ? ' relative' : '';
        const importWarning =
            `The selected entry appears to use${relative} imports${specifier}. ` +
            'Grid persists only this reviewed file, so bundle dependencies first; ' +
            'installing this single entry may fail or leave later dynamic imports unavailable.';
        note = [note, importWarning].filter(Boolean).join(' ');
    }
    let moduleId;
    try {
        moduleId = extractExternalManifestId(source);
    } catch (error) {
        const mayUseDeclaredId = [
            'Module source must export',
            'Module manifest must declare',
            'Module manifest.id must be'
        ].some((prefix) => error.message.startsWith(prefix));
        if (allowDeclaredIdWithoutManifest && expectedId && mayUseDeclaredId) {
            moduleId = expectedId;
        } else {
            throw error;
        }
    }
    if (expectedId && expectedId !== moduleId) {
        throw new Error(
            `Reviewed manifest id '${moduleId}' does not match declared id '${expectedId}'`
        );
    }
    const integrity = await computeCodeIntegrity(source);
    if (expectedIntegrity && integrity !== expectedIntegrity) {
        throw new Error(
            `Module descriptor integrity mismatch (expected ${expectedIntegrity}, got ${integrity})`
        );
    }
    return {
        moduleId,
        source,
        integrity,
        name: displayName,
        origin,
        note,
        // Advisory pre-install scan of the exact reviewed bytes. Staging
        // still runs no module code; the scan is lexical.
        scan: scanModuleSource(source),
        importWarning: unsupportedImport ? true : false
    };
}

/**
 * CyberdeckWindow - your deck (C key, rebindable as 'toggleCyberdeck').
 *
 * Six tabs for yourself:
 * - Profile: editable display name, bio, identity key.
 * - Avatar: layered disc design, color, display name,
 *   first/third-person camera switching, Walk/Fly movement, and field-of-view
 *   controls.
 * - Settings: everything the Escape menu used to hold, in five sub-tabs
 *   (SettingsView.js) — General, Keybinds, Hardware (Sound and Camera),
 *   Widgets, and Module Settings.
 * - Modules: the runtime module manager — every loaded module with its
 *   live state, core modules marked ⬢, enable/disable/reload controls,
 *   uninstall for external modules, and install-from-URL. Rows drag out
 *   into the space as core:module "chips" (ModuleEntity) that behave like
 *   regular objects; drag a chip back onto the tab to reclaim it.
 * - Data: local-only traffic and storage, model preview limits, cache cleanup,
 *   automatic download/storage-cap settings, and legacy-data migrations.
 * - System: host maintenance — the update controls (commits/releases channels
 *   and the stored GitHub token), rendered from settings sections registered
 *   with system:true.
 *
 * Opened for another user (View Profile anywhere) it shows their profile
 * read-only, built from the roster and live presence.
 *
 * Registered as window kind 'cyberdeck' with params
 * { user, tab, dataTab, settingsTab, systemTab }, so a placed-in-world copy rebuilds
 * after reload — and peers adopting it see a read-only profile of the same
 * user, never their own data in it.
 */

// Preset avatar colors offered in the Avatar tab.
const AVATAR_PRESETS = [
    '#6366f1', '#8b5cf6', '#ec4899', '#ef4444', '#f97316', '#f59e0b',
    '#facc15', '#22c55e', '#10b981', '#06b6d4', '#3b82f6', '#e5e7eb'
];

const AVAILABILITY = {
    online: { label: 'Online', color: '#22c55e' },
    away: { label: 'Away', color: '#f59e0b' },
    dnd: { label: 'Do Not Disturb', color: '#ef4444' },
    offline: { label: 'Offline', color: '#777' }
};

const MODULE_STATE_META = {
    active: { label: 'active', color: '#22c55e' },
    disabled: { label: 'disabled', color: '#f59e0b' },
    loading: { label: 'loading', color: '#60a5fa' },
    unloading: { label: 'unloading', color: '#60a5fa' },
    error: { label: 'error', color: '#ef4444' },
    missing: { label: 'not loaded', color: '#777' }
};

export class CyberdeckWindow {
    constructor(grid, windowManager) {
        this.grid = grid;
        this._confirmationLifetime = new AbortController();
        this.windowManager = windowManager;
        this._moduleHub = new ModuleHubView(grid, (entry, signal, update) => this._reviewCatalogModule(entry, signal, update));
        this._moduleHub.listeners.add(() => this._refreshAll());
        this._moduleErrors = new Map(); // moduleId -> last error message
        // Live module-row drag (dataTransfer is unreadable during dragover,
        // so validity checks ride instance state instead).
        this._modDrag = null;
        this._refreshDeferred = false; // refresh requested mid-drag
        this._focusHandle = null; // { id, root }: restore keyboard focus after reorder
        // A native file/folder drop is inert until this exact source snapshot
        // is shown in review and the user explicitly installs it.
        this._moduleReview = null;
        this._moduleReviewWindow = null;
        this._moduleScanWindow = null;
        this._moduleImportBusy = false;
        this._destroyed = false;
        this._keyCapture = false; // a Settings keybind slot is awaiting a key
    }

    init() {
        this._injectStyles();

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyC', 'toggleCyberdeck');
            // Modified presses stay with the browser: Ctrl/Cmd+C is copy.
            this._toggleHandler = (e) => {
                if (e?.ctrlKey || e?.metaKey || e?.altKey) return;
                this.toggle();
            };
            input.api.on('toggleCyberdeck', this._toggleHandler);
        }

        this.windowManager?.registerKind?.('cyberdeck', (params, context) =>
            this._buildOptions(params, context));

        // Open windows re-render when profiles or presence change. These are
        // foreign private emitters, so the handlers are kept for destroy().
        this._refreshHandler = () => this._refreshAll();
        const users = this.grid.modules.get('core.users');
        if (users?.api?.on) {
            for (const event of ['profile-updated', 'user-joined', 'user-updated', 'user-left']) {
                users.api.on(event, this._refreshHandler);
            }
        }

        // core.presence loads AFTER core.ui (and its listener map resets on
        // its hot reload), so its subscription binds via the module bus —
        // same pattern as ObjectsMenu. Bus registrations are auto-removed
        // when core.ui unloads.
        this._bindPresence();
        this.grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.presence') {
                this._bindPresence();
                this._refreshAll(); // catch up windows opened before presence loaded
            }
        });
        this.grid.modules.on('module:before-unload', ({ id }) => {
            if (id === 'core.presence') this._unbindPresence();
        });

        for (const event of [
            'camera:mode-changed',
            'camera:view-mode-changed',
            'camera:fov-changed'
        ]) {
            this.grid.modules.on(event, () => this._refreshAll());
        }
        this.grid.modules.on(
            'camera:third-person-offsets-changed',
            (offsets) => this._syncThirdPersonOffsetControls(offsets)
        );
        // Walk Mode has a focused in-place sync so every desktop/placed copy
        // updates even when another control in that window currently has focus
        // (the general refresh deliberately skips roots with active inputs).
        this.grid.modules.on('camera:walk-mode-changed', ({ enabled } = {}) =>
            this._syncWalkModeControls(enabled));

        // Settings tab: module-contributed sections come and go with their
        // modules, and widget visibility is synced in place (see
        // _syncWidgetVisibility) so an open pane never loses its scroll or a
        // half-finished interaction to a full re-render.
        this.grid.modules.on('settings:sections-changed', this._refreshHandler);
        this.grid.modules.on('privacy:changed', this._refreshHandler);
        // Modules tab: a module's manual button appears and disappears with the
        // Help pages it registers.
        this.grid.modules.on('help:pages-changed', this._refreshHandler);
        // Modules tab: launcher buttons and right-click entries follow the
        // module-action registry the same way.
        this.grid.modules.on('module-actions:changed', this._refreshHandler);
        // UI settings list live instances, so a module may create/remove a
        // widget after its own load event. Refresh only on widget lifecycle;
        // content updates keep the current controls, focus and scroll intact.
        for (const event of ['widget:created', 'widget:removed']) {
            this.grid.modules.on(event, this._refreshHandler);
        }
        this.grid.modules.on('widget:visibility-changed', ({ id, visible } = {}) =>
            this._syncWidgetVisibility(id, visible));
        // A reset moves every widget, regroups them, and flips visibility, so
        // the in-place checkbox sync is not enough — the pane's grouping and
        // placement selects have to be rebuilt from the new state.
        this.grid.modules.on('widget:layout-reset', this._refreshHandler);

        // Modules tab live refresh + error capture (bus, auto-cleaned).
        for (const event of ['module:loaded', 'module:unloaded', 'module:reloaded',
            'module:enabled', 'module:disabled', 'module:space-usage-changed', 'modules:ready',
            'modules:order-changed', 'modules:safe-mode', 'module:data-cleared', 'module:sandbox-status', 'module:sandbox-permissions']) {
            this.grid.modules.on(event, this._refreshHandler);
        }
        this.grid.modules.on('module:error', ({ id, error, phase }) => {
            this._moduleErrors.set(id, `${phase}: ${error?.message || error}`);
            this._refreshAll();
        });
        // A module that loads, reloads, or re-enables cleanly has recovered.
        for (const event of ['module:loaded', 'module:reloaded', 'module:enabled']) {
            this.grid.modules.on(event, ({ id }) => this._moduleErrors.delete(id));
        }

        // Module rows drag out via HTML5 DnD; releasing anywhere on the
        // 3D canvas places the chip in front of the camera.
        this._onDocDragOver = (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
        };
        this._onDocDrop = (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            e.preventDefault();
            if (e.target?.closest?.('.cyb-root')) return; // internal drop
            this._dropModuleIntoWorld(e);
        };
        document.addEventListener('dragover', this._onDocDragOver);
        document.addEventListener('drop', this._onDocDrop);

        // dragend always fires on the drag source (even for cancelled or
        // world drops) and bubbles here: sweep drag classes and run any
        // refresh that was deferred while the drag was in flight.
        this._onDocDragEnd = () => {
            if (!this._modDrag) return;
            this._modDrag = null;
            for (const el of document.querySelectorAll(
                '.cyb-mod-drag-source, .cyb-mod-drop-hover, .cyb-drop-before, .cyb-drop-after')) {
                el.classList.remove('cyb-mod-drag-source', 'cyb-mod-drop-hover',
                    'cyb-drop-before', 'cyb-drop-after');
                delete el.dataset.dropPosition;
            }
            if (this._refreshDeferred) {
                this._refreshDeferred = false;
                this._refreshAll();
            }
        };
        document.addEventListener('dragend', this._onDocDragEnd);
    }

    // Called from the ui module's onReady: core.entities loads after
    // core.ui, so the chip type registers once every module is up (and
    // again after a core.ui hot reload — replace:true refreshes the class).
    registerEntityType() {
        this.grid.modules.get('core.entities')?.api?.registerType?.(
            'core:module', ModuleEntity, {
                owner: 'core.ui',
                replace: true,
                flatlandPresentation: 'upright'
            });
    }

    destroy() {
        this._confirmationLifetime.abort();
        this._destroyed = true;
        this._moduleHub?.destroy();
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleCyberdeck', this._toggleHandler);
            this._toggleHandler = null;
        }
        if (this._refreshHandler) {
            const users = this.grid.modules.get('core.users');
            if (users?.api?.off) {
                for (const event of ['profile-updated', 'user-joined', 'user-updated', 'user-left']) {
                    users.api.off(event, this._refreshHandler);
                }
            }
            this._unbindPresence();
            this._refreshHandler = null;
        }
        document.removeEventListener('dragover', this._onDocDragOver);
        document.removeEventListener('drop', this._onDocDrop);
        document.removeEventListener('dragend', this._onDocDragEnd);
        this._moduleReviewWindow?.close?.();
        this._moduleReviewWindow = null;
        this._moduleReview = null;
        this._moduleScanWindow?.close?.();
        this._moduleScanWindow = null;
        // A pending keybind capture holds a window listener that outlives the
        // window it belongs to unless every open deck is released here.
        for (const view of document.querySelectorAll('.cyb-settings')) {
            view._disposeSettingsView?.();
        }
        // System panes poll update status while visible; their timers must
        // not outlive the module that owns the API they poll.
        for (const view of document.querySelectorAll('.cyb-system')) {
            view._disposeSystemView?.();
        }
        for (const view of document.querySelectorAll('.cyb-avatar-view')) {
            view._disposeAvatarView?.();
        }
        this._keyCapture = false;
        document.getElementById('cyberdeck-styles')?.remove();
        removeFileDataStyles();
        removeSettingsStyles();
    }

    _bindPresence() {
        const presence = this.grid.modules.get('core.presence');
        if (!presence?.api?.on || !this._refreshHandler) return;
        for (const event of ['user-enter', 'user-leave', 'status-change']) {
            presence.api.on(event, this._refreshHandler);
        }
    }

    _unbindPresence() {
        const presence = this.grid.modules.get('core.presence');
        if (!presence?.api?.off || !this._refreshHandler) return;
        for (const event of ['user-enter', 'user-leave', 'status-change']) {
            presence.api.off(event, this._refreshHandler);
        }
    }

    // C toggles the desktop copy of YOUR deck; placed copies and other
    // users' profile windows stay.
    toggle() {
        const me = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const myKey = me?.publicKey || me?.id || null;
        const desktopWin = [...this.windowManager.windows].find(
            (w) => w.kind === 'cyberdeck' && !w.entityId && w.params?.user === myKey);
        if (desktopWin) {
            // A minimized deck is still in windows and still matches here, so
            // closing it outright would discard a window the user only parked
            // in the dock. Toggling it brings it back instead — the same shape
            // every other kind toggle uses (help, inventory, space map).
            if (desktopWin.minimized) desktopWin.activate();
            else desktopWin.close();
            return;
        }
        this.open();
    }

    // Open the deck: own (all tabs) by default, or any user's read-only
    // profile by public key (falls back to user id for peers without one).
    // tab is one of 'profile'|'avatar'|'settings'|'modules'|'data'|'system'.
    async importVrmAvatar(source) {
        if (this._avatarImportBusy || this._destroyed) return null;
        const key = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!key) return null;
        const isCurrent = () => !this._destroyed
            && this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === key;
        this._avatarImportBusy = true;
        try {
            const result = await importVrmAvatarFile(this.grid, source, { isCurrent });
            if (!result || !isCurrent()) return null;
            this.open(null, 'avatar');
            this._notify(`Added ${result.meta.name} to your avatar list`);
            return result.meta;
        } catch (error) {
            if (isCurrent()) this._notify(`Avatar import failed: ${error.message}`, 5000);
            return null;
        } finally { this._avatarImportBusy = false; }
    }

    open(userKey = null, tab = null, settingsTab = null) {
        const me = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const key = userKey || me?.publicKey || me?.id || null;
        if (!key) return null;

        // One desktop window per user: re-focus instead of stacking copies.
        const existing = [...this.windowManager.windows].find(
            (w) => w.kind === 'cyberdeck' && !w.entityId && w.params?.user === key);
        if (existing) {
            // A minimized deck is still a live window, so re-focusing alone
            // raises a hidden element: every caller here asked for an open
            // deck, and one of them (the Escape menu's Settings shortcut)
            // dismisses itself on the strength of what this returns.
            if (existing.minimized) existing.restore?.();
            existing.el.dispatchEvent(new MouseEvent('mousedown')); // bring to front
            if (tab) {
                const root = existing.el.querySelector('.cyb-root');
                if (root?._cyb) {
                    root._cyb.tab = tab;
                    if (settingsTab) {
                        root._cyb.settingsTab = settingsTab;
                        root._cyb.settingsQuery = '';
                    }
                    this._render(root);
                }
            }
            return existing;
        }

        const params = {
            user: key,
            tab: tab || 'profile',
            dataTab: 'overview',
            settingsTab: settingsTab || 'general',
            systemTab: 'core.update:updates'
        };
        const options = this._buildOptions(params);
        return this.windowManager.create({
            ...options,
            x: Math.max(20, Math.round(window.innerWidth / 2 - options.width / 2)),
            y: 90,
            kind: 'cyberdeck',
            params
        });
    }

    // Window-kind builder. params.user is always a concrete key, so a copy
    // placed into the world shows the same user on every client.
    _buildOptions(params = {}, context = {}) {
        const me = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const myKeys = new Set([me?.publicKey, me?.id].filter(Boolean));
        // A peer-controlled placed window must never gain private tabs by
        // setting params.user to this client's public key. Adopted windows
        // show private data only when their authoritative anchor is ours.
        const privateTabs = !context.adopting || myKeys.has(context.entity?.data?.owner);
        const root = document.createElement('div');
        root.className = 'cyb-root';
        root._cyb = {
            user: params.user || null,
            tab: params.tab === 'data' && params.dataTab === 'previews' ? 'settings' : params.tab || 'profile',
            dataTab: params.dataTab === 'previews' ? 'overview' : params.dataTab || 'overview',
            settingsTab: params.tab === 'data' && params.dataTab === 'previews' ? 'graphics' : params.settingsTab || 'general',
            avatarTab: ['general', 'disc', 'vrm'].includes(params.avatarTab) ? params.avatarTab : 'general',
            systemTab: params.systemTab || 'core.update:updates',
            moduleCoreExpanded: false,
            moduleFilter: '',
            moduleView: 'installed',
            privateTabs
        };
        // Read-only peer adoptions never rewrite the serialized owner view.
        root._paramsRef = privateTabs ? params : null;
        this._render(root);

        const info = this._resolveUser(root._cyb.user);
        return {
            title: info.isSelf && privateTabs ? 'Cyberdeck' : `Profile — ${info.name}`,
            content: root,
            contentPadding: false,
            // Closing the window is a terminal path that never re-renders, so
            // it is the only place a pane's own teardown can still run: the
            // Data view's polling and a pending Settings keybind capture both
            // outlive the element otherwise. Placing in 3D and minimizing
            // deliberately do not come through here.
            onDispose: () => {
                root.querySelector('.file-data-manager')?._disposeFileDataView?.();
                root.querySelector('.cyb-settings')?._disposeSettingsView?.();
                root.querySelector('.cyb-system')?._disposeSystemView?.();
                root.querySelector('.cyb-avatar-view')?._disposeAvatarView?.();
            },
            // The default gives content-heavy panes useful working room while
            // the minimum still lets a user keep a compact deck. All six tabs
            // of your own deck have to fit without scrolling the strip.
            width: 640,
            height: 560,
            minWidth: 340,
            minHeight: 360
        };
    }

    // Gather everything known about a user from the users roster and live
    // presence. Tolerates unknown keys (peer left, never announced).
    _resolveUser(key) {
        const users = this.grid.modules.get('core.users')?.api;
        const presenceApi = this.grid.modules.get('core.presence')?.api;
        const me = users?.getCurrentUser?.();

        if (me && (key === me.publicKey || key === me.id)) {
            return {
                isSelf: true,
                key: me.publicKey || me.id,
                profile: me,
                presence: presenceApi?.getLocalPresence?.() || null,
                name: me.name || 'You',
                online: true
            };
        }

        const profile = (users?.getRemoteUsers?.() || []).find(
            (u) => u.publicKey === key || u.id === key) || null;
        const presence = presenceApi?.getPresence?.(key) || null;
        return {
            isSelf: false,
            key,
            profile,
            presence,
            // Live presence beats the roster: renames ride the presence
            // ticks, while the roster only refreshes on the change diff.
            name: presence?.name || profile?.name || `User ${String(key).slice(0, 8)}`,
            online: !!presence
        };
    }

    _color(info) {
        if (info.isSelf) return info.profile?.color || '#6366f1';
        return info.presence?.color || info.profile?.color || '#6366f1';
    }

    // --- Rendering ---

    // Re-render every open deck window (they share no state). Skipped for
    // windows the user is currently typing in — those refresh on the next
    // event after the field commits on blur. Debounced with a timeout, not
    // rAF: the engine keeps running while the page is hidden, and rAF
    // wouldn't fire there.
    _refreshAll() {
        // ctx.setTimeout: auto-cleared on unload, so a refresh queued by a
        // continuation that outlives this instance (e.g. reloading core.ui
        // from its own Modules tab) can't re-render with dead closures.
        if (this._refreshQueued || this.grid.ctx?.disposed) return;
        this._refreshQueued = true;
        const schedule = this.grid.ctx?.setTimeout?.bind(this.grid.ctx) || setTimeout;
        schedule(() => {
            this._refreshQueued = false;
            // A keybind capture owns the next keystroke and the slot it will
            // write into. Rebuilding under it would orphan both, so the
            // refresh waits for the capture to resolve (see
            // _renderSettingsPane, which flushes it).
            if (this._keyCapture) {
                this._refreshDeferred = true;
                return;
            }
            // Rebuilding the rows mid-drag would destroy the drag source and
            // cancel the drag (in ANY window — the source may live in a
            // different deck than the drop target). The doc-level dragend
            // flushes this deferral. A source that was destroyed mid-drag
            // never fires dragend, so treat a disconnected source as a dead
            // drag rather than deferring refreshes forever.
            if (this._modDrag) {
                if (this._modDrag.sourceEl?.isConnected === false) {
                    this._modDrag = null;
                } else {
                    this._refreshDeferred = true;
                    return;
                }
            }
            for (const root of document.querySelectorAll('.cyb-root')) {
                const active = document.activeElement;
                if (active && root.contains(active) &&
                    (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')) {
                    continue;
                }
                this._render(root);
            }
        }, 50);
    }

    _render(root) {
        const state = root._cyb;
        if (!state) return;
        const previousPane = root.querySelector('.cyb-pane');
        const sameTab = root._cybRenderedTab === state.tab;
        const previousScrollTop = sameTab && Number.isFinite(previousPane?.scrollTop)
            ? previousPane.scrollTop
            : 0;
        // Panes contain their own scrollers — the pattern gallery is 16 tiles
        // in a 268px box — and restoring only the pane leaves those pinned at
        // the top. Any element that opts in with `data-cyb-scroll` keeps its
        // offset across the rebuild, keyed by name so it survives the DOM being
        // thrown away entirely.
        const previousInnerScroll = new Map();
        if (sameTab && previousPane) {
            for (const node of previousPane.querySelectorAll('[data-cyb-scroll]')) {
                if (node.scrollTop) previousInnerScroll.set(node.dataset.cybScroll, node.scrollTop);
            }
        }
        const info = this._resolveUser(state.user);

        const tabs = info.isSelf && state.privateTabs
            ? [['profile', 'grid:profile', 'Profile'], ['avatar', 'grid:palette', 'Avatar'],
                ['settings', 'grid:settings', 'Settings'], ['privacy', 'grid:shieldCheck', 'Privacy'], ['modules', 'grid:puzzle', 'Modules'],
                ['data', 'grid:database', 'Data'], ['system', 'grid:desktop', 'System']]
            : [['profile', 'grid:profile', 'Profile']];
        if (!tabs.some(([id]) => id === state.tab)) state.tab = 'profile';
        this._syncParams(root);

        root.querySelector('.file-data-manager')?._disposeFileDataView?.();
        root.querySelector('.cyb-settings')?._disposeSettingsView?.();
        root.querySelector('.cyb-system')?._disposeSystemView?.();
        root.querySelector('.cyb-avatar-view')?._disposeAvatarView?.();
        // Six tabs outgrow a narrow deck, and the strip is rebuilt here like
        // everything else; keep where the user scrolled it to, unless this
        // render switched tabs — a tab opened from outside the strip (a param,
        // a peer's deck) can sit past the right edge.
        const previousTabOffset = sameTab
            ? captureTabStripOffset(root.querySelector('.cyb-tabs'))
            : null;
        root.innerHTML = '';

        if (tabs.length > 1) {
            const strip = document.createElement('div');
            strip.className = 'cyb-tabs';
            strip.setAttribute('role', 'tablist');
            strip.setAttribute('aria-label', 'Cyberdeck views');
            for (const [id, icon, label] of tabs) {
                const tab = document.createElement('button');
                tab.type = 'button';
                tab.setAttribute('role', 'tab');
                tab.setAttribute('aria-selected', String(state.tab === id));
                tab.tabIndex = state.tab === id ? 0 : -1;
                tab.className = 'cyb-tab' + (state.tab === id ? ' active' : '');
                appendIconLabel(tab, icon, label, { size: 17 });
                tab.onclick = () => {
                    state.tab = id;
                    this._render(root);
                };
                tab.onkeydown = (event) => {
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                    event.preventDefault();
                    const buttons = [...strip.querySelectorAll('[role="tab"]')];
                    const index = buttons.indexOf(tab);
                    const nextIndex = event.key === 'Home' ? 0
                        : event.key === 'End' ? buttons.length - 1
                            : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
                    buttons[nextIndex]?.click();
                    queueMicrotask(() => root.querySelector('[role="tab"][aria-selected="true"]')?.focus());
                };
                strip.appendChild(tab);
            }
            enableTabStripWheelScroll(strip);
            root.appendChild(strip);
            restoreTabStripOffset(strip, previousTabOffset);
        }

        const pane = document.createElement('div');
        pane.className = 'cyb-pane';
        root.appendChild(pane);

        if (state.tab === 'avatar' && info.isSelf && state.privateTabs) {
            this._renderAvatarPane(pane, info);
        } else if (state.tab === 'privacy' && info.isSelf && state.privateTabs) {
            renderPrivacy(this.grid, pane);
        } else if (state.tab === 'settings' && info.isSelf && state.privateTabs) {
            this._renderSettingsPane(pane, root);
        } else if (state.tab === 'modules' && info.isSelf && state.privateTabs) {
            this._renderModulesPane(pane);
        } else if (state.tab === 'data' && info.isSelf && state.privateTabs) {
            this._renderDataPane(pane, root);
        } else if (state.tab === 'system' && info.isSelf && state.privateTabs) {
            this._renderSystemPane(pane, root);
        } else {
            this._renderProfilePane(pane, info);
        }
        root._cybRenderedTab = state.tab;
        pane.scrollTop = previousScrollTop;
        for (const node of pane.querySelectorAll('[data-cyb-scroll]')) {
            const offset = previousInnerScroll.get(node.dataset.cybScroll);
            if (offset) node.scrollTop = offset;
        }

        // The Settings pane fills in behind an async user-settings read, so the
        // restore above lands on a pane that is still empty and the position is
        // lost — and this deck re-renders on every presence tick. Re-apply once
        // the content exists, but only if nothing scrolled in the meantime, so
        // a user who moved during the gap is never yanked back.
        const settingsReady = previousScrollTop
            ? pane.querySelector('.cyb-settings')?._settingsReady
            : null;
        settingsReady?.then?.(() => {
            if (pane.isConnected !== false && pane.scrollTop === 0) {
                pane.scrollTop = previousScrollTop;
            }
        });
    }

    _syncParams(root) {
        if (!root._paramsRef) return;
        root._paramsRef.user = root._cyb.user;
        root._paramsRef.tab = root._cyb.tab;
        root._paramsRef.dataTab = root._cyb.dataTab;
        root._paramsRef.settingsTab = root._cyb.settingsTab;
        root._paramsRef.systemTab = root._cyb.systemTab;
    }

    // --- Settings tab ---

    _renderSettingsPane(pane, root) {
        pane.appendChild(createSettingsView(this.grid, {
            initialTab: root._cyb.settingsTab,
            onTabChange: (settingsTab) => {
                root._cyb.settingsTab = settingsTab;
                this._syncParams(root);
            },
            // A pending keybind capture is holding DOM it is about to write
            // into; rebuilding under it would swallow the keystroke.
            onCaptureChange: (active) => {
                this._keyCapture = active;
                if (active || !this._refreshDeferred) return;
                this._refreshDeferred = false;
                this._refreshAll();
            },
            query: root._cyb.settingsQuery || '',
            onQueryChange: (query) => { root._cyb.settingsQuery = query; },
            onOpenElsewhere: (entry) => {
                root._cyb.tab = entry.tab;
                const viewKey = { data: 'dataTab', system: 'systemTab', avatar: 'avatarTab' }[entry.tab];
                if (viewKey && entry.view) root._cyb[viewKey] = entry.view;
                this._render(root);
                const opened = root.querySelector('.cyb-pane');
                // Stop looking if the user has already moved on.
                void revealSetting(() => root._cyb.tab === entry.tab && opened?.isConnected
                    ? root.querySelector('.cyb-pane') : null, entry, { signal: this.grid.ctx?.signal });
            },
            notify: (message, duration) => this._notify(message, duration)
        }));
    }

    // Widget visibility can change from the Space Map, a hotkey, or another
    // open deck, so the checkboxes are synced in place rather than by a
    // re-render (which would drop a half-finished settings interaction).
    _syncWidgetVisibility(id, visible) {
        for (const box of document.querySelectorAll('.cyb-widget-visibility-toggle')) {
            if (box.dataset.widgetId === id) box.checked = visible === true;
        }
    }

    // --- Data tab ---

    _renderDataPane(pane, root) {
        pane.classList.add('cyb-pane-data');
        pane.appendChild(createDataManagerView(this.grid, {
            initialTab: root._cyb.dataTab,
            onTabChange: (dataTab) => {
                root._cyb.dataTab = dataTab;
                this._syncParams(root);
            },
            notify: (message) => this._notify(message)
        }));
    }

    // --- System tab ---

    // Host maintenance, built from settings sections registered with
    // system:true (core.update's channels/token controls). The pane exposes
    // its disposer under a deck-owned name so
    // every teardown path (re-render, window close, core.ui unload) can stop
    // its status poller.
    _renderSystemPane(pane, root) {
        const view = createSystemPane(this.grid, {
            initialTab: root._cyb.systemTab,
            onTabChange: (systemTab) => {
                root._cyb.systemTab = systemTab;
                this._syncParams(root);
            },
            notify: (message, duration) => this._notify(message, duration)
        });
        view.classList.add('cyb-system');
        view._disposeSystemView = view._dispose;
        pane.appendChild(view);
    }

    // --- Profile tab ---

    _renderProfilePane(pane, info) {
        pane.appendChild(this._buildHeader(info));

        const form = document.createElement('div');
        form.className = 'cyb-fields';

        if (info.isSelf) {
            form.appendChild(this._buildNameField(info));
            form.appendChild(this._buildBioField(info));
        } else {
            const availability = info.presence?.availability || info.presence?.status
                || (info.online ? 'online' : 'offline');
            form.appendChild(this._readonlyField('Status', this._availabilityLabel(availability)));
            if (info.presence?.activity?.label) {
                form.appendChild(this._readonlyField('Activity', info.presence.activity.label));
            }
            const bio = info.presence?.bio ?? info.profile?.bio;
            if (info.presence?.website) form.appendChild(this._readonlyField('Website', String(info.presence.website).slice(0, 500)));
            if (bio) form.appendChild(this._readonlyField('Bio', bio, { multiline: true }));
            if (!info.online && info.profile?.lastSeen) {
                form.appendChild(this._readonlyField('Last seen', this._formatWhen(info.profile.lastSeen)));
            }
        }

        form.appendChild(this._buildIdentityField(info));
        if (info.profile?.created) {
            form.appendChild(this._readonlyField('Member since', this._formatWhen(info.profile.created)));
        }

        pane.appendChild(form);

        if (info.isSelf) {
            pane.appendChild(this._buildSecuritySection());

            const hint = document.createElement('div');
            hint.className = 'cyb-hint';
            hint.textContent = 'Changes save automatically. Choose who can see profile fields in Privacy.';
            pane.appendChild(hint);
        } else if (!info.online) {
            const hint = document.createElement('div');
            hint.className = 'cyb-hint';
            hint.textContent = 'This user is not currently connected — showing the last known profile.';
            pane.appendChild(hint);
        }
    }

    _buildHeader(info) {
        const header = document.createElement('div');
        header.className = 'cyb-header';

        header.appendChild(this._avatarPreview(
            this._color(info),
            64,
            info.presence?.avatarDisc || info.profile?.avatarDisc,
            // Identity patterns are derived from the owner's key, not carried
            // in the profile, so every preview has to be told whose disc it is.
            { seed: info.key || info.profile?.publicKey || '' }
        ));

        const idBlock = document.createElement('div');
        idBlock.className = 'cyb-header-id';

        const name = document.createElement('div');
        name.className = 'cyb-header-name';
        name.textContent = info.name;
        name.title = info.name;

        const status = document.createElement('div');
        status.className = 'cyb-header-status';
        const availability = info.isSelf
            ? (info.presence?.availability || 'online')
            : (info.presence?.availability || info.presence?.status || (info.online ? 'online' : 'offline'));
        const meta = AVAILABILITY[availability] || AVAILABILITY.online;
        const dot = document.createElement('span');
        dot.className = 'cyb-status-dot';
        dot.style.background = meta.color;
        status.append(dot, document.createTextNode(info.isSelf ? `${meta.label} (you)` : meta.label));

        idBlock.append(name, status);
        header.appendChild(idBlock);
        return header;
    }

    // Disc-avatar likeness, seen at the same shallow angle the world uses. It
    // renders the SAME layer descriptors the 3D disc is built from, so a new
    // pattern never has to be drawn twice. Colors can come from a remote
    // peer's broadcast, so everything interpolated into markup has already
    // been through normalizeAvatarDisc.
    _avatarPreview(color, size = 64, avatarDisc = null, options = {}) {
        const safe = splitSerializedColor(color, '#6366f1').serialized;
        const appearance = normalizeAvatarDisc(avatarDisc, safe);
        const wrap = document.createElement('div');
        wrap.className = 'cyb-avatar';
        wrap.style.width = `${size}px`;
        wrap.style.height = `${size}px`;
        wrap.dataset.discStyle = appearance.style;
        wrap.dataset.discEffect = appearance.effect;
        wrap.dataset.discFormat = isComposedAvatarDisc(appearance) ? 'composed' : 'classic';
        wrap.innerHTML = `<svg viewBox="0 0 120 120" width="${size}" height="${size}" ` +
            'aria-hidden="true">' +
            this._avatarPreviewMarkup(appearance, safe, options) +
            '</svg>';
        return wrap;
    }

    // Projection of the horizontal disc: a radius fraction of 1 is the rim.
    static PREVIEW_CX = AVATAR_DISC_SVG.CX;
    static PREVIEW_CY = AVATAR_DISC_SVG.CY;
    static PREVIEW_RX = AVATAR_DISC_SVG.RX;
    static PREVIEW_RY = AVATAR_DISC_SVG.RY;

    // The drawing itself lives in core/avatarDiscSvg.js so the Identity Disk
    // Builder, the roster, and this window all show one likeness.
    _avatarPreviewMarkup(appearance, safe, options = {}) {
        return avatarDiscSvgMarkup(appearance, safe, options);
    }

    _createAvatarDiscStage(host) {
        if (typeof globalThis.WebGLRenderingContext !== 'function'
            && typeof globalThis.WebGL2RenderingContext !== 'function') return null;
        return new DiscPreview3D(host);
    }

    _buildNameField(info) {
        const row = this._fieldRow('Display name');
        const input = document.createElement('input');
        input.className = 'cyb-input';
        input.type = 'text';
        input.maxLength = 32;
        input.value = info.profile?.name || '';
        input.placeholder = 'Display name';

        input.addEventListener('keydown', (e) => {
            e.stopPropagation(); // keep typing away from world hotkeys
            if (e.key === 'Enter') input.blur();
            if (e.key === 'Escape') {
                input.value = info.profile?.name || '';
                input.blur();
            }
        });
        input.addEventListener('blur', () => {
            const name = input.value.trim();
            if (!name || name === info.profile?.name) {
                input.value = info.profile?.name || '';
                return;
            }
            this._commit({ name });
        });

        row.appendChild(input);
        return row;
    }

    _buildBioField(info) {
        const row = this._fieldRow('Bio');
        const input = document.createElement('textarea');
        input.className = 'cyb-input cyb-textarea';
        input.maxLength = 200;
        input.rows = 3;
        input.value = info.profile?.bio || '';
        input.placeholder = 'Say something about yourself…';

        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Escape') {
                input.value = info.profile?.bio || '';
                input.blur();
            }
        });
        input.addEventListener('blur', () => {
            const bio = input.value.trim();
            if (bio === (info.profile?.bio || '')) return;
            this._commit({ bio });
        });

        row.appendChild(input);
        return row;
    }

    _buildIdentityField(info) {
        const row = this._fieldRow('Identity');
        const line = document.createElement('div');
        line.className = 'cyb-identity';

        const key = document.createElement('code');
        key.className = 'cyb-key';
        const keyText = String(info.key || '');
        key.textContent = keyText.length > 20
            ? `${keyText.slice(0, 12)}…${keyText.slice(-6)}`
            : keyText;
        key.title = keyText;

        const copy = document.createElement('button');
        copy.className = 'cyb-btn cyb-btn-small';
        appendIconLabel(copy, 'copy', 'Copy', { size: 16 });
        copy.title = 'Copy full public key';
        copy.onclick = () => {
            navigator.clipboard?.writeText(keyText).then(() => {
                this.grid.modules.get('core.ui')?.api?.showNotification?.('Public key copied', 2000);
            }).catch(() => {});
        };

        line.append(key, copy);
        row.appendChild(line);
        return row;
    }

    _buildSecuritySection() {
        const section = document.createElement('section');
        section.className = 'cyb-security';

        const isGuest = this.grid.profileManager?.getSession?.()?.isGuest === true;

        const heading = document.createElement('div');
        heading.className = 'cyb-security-heading';
        heading.textContent = 'Security & recovery';

        const copy = document.createElement('div');
        copy.className = 'cyb-security-copy';
        copy.textContent = isGuest
            ? 'This guest has no password, so anyone with access to this machine can open it. Turn it into a full profile to protect the same identity, worlds, messages, and inventory with a password.'
            : 'Your private identity key is encrypted with your profile password. Keep an encrypted backup off this machine; it restores the identity, not worlds, messages, or files.';

        const actions = document.createElement('div');
        actions.className = 'cyb-security-actions';

        const changeButton = document.createElement('button');
        changeButton.type = 'button';
        changeButton.className = 'cyb-btn';
        changeButton.textContent = isGuest ? 'Turn Guest into Full Profile' : 'Change password';

        const exportButton = document.createElement('button');
        exportButton.type = 'button';
        exportButton.className = 'cyb-btn';
        exportButton.textContent = 'Export encrypted backup';

        const status = document.createElement('div');
        status.className = 'cyb-security-status';
        status.setAttribute('role', 'status');

        const changeForm = isGuest
            ? this._buildGuestUpgradeForm(status, changeButton)
            : this._buildPasswordChangeForm(status, changeButton);
        const timedUnlock = isGuest ? null : this._buildTimedUnlockForm(status);
        changeButton.onclick = () => {
            const opening = changeForm.hidden;
            changeForm.hidden = !opening;
            changeButton.textContent = opening
                ? (isGuest ? 'Cancel profile upgrade' : 'Cancel password change')
                : (isGuest ? 'Turn Guest into Full Profile' : 'Change password');
            status.textContent = '';
            if (opening) changeForm.querySelector('input')?.focus();
        };
        exportButton.onclick = () => this._exportProfileBackup(status, exportButton);

        actions.append(changeButton);
        if (!isGuest) actions.append(exportButton);
        section.append(heading, copy, actions, changeForm);
        if (timedUnlock) section.append(timedUnlock);
        section.append(status);
        return section;
    }

    _buildTimedUnlockForm(status) {
        const form = document.createElement('form');
        form.className = 'cyb-timed-unlock';

        const heading = document.createElement('div');
        heading.className = 'cyb-security-heading';
        heading.textContent = 'Password-free reopen window';

        const warning = document.createElement('div');
        warning.className = 'cyb-security-copy cyb-timed-unlock-warning';
        warning.textContent = 'The timer starts when Grid fully quits. During the selected window, '
            + 'anyone who can use your signed-in computer account can reopen this profile without '
            + 'its password. Lock Profile cancels the window immediately.';

        const fields = document.createElement('div');
        fields.className = 'cyb-timed-unlock-fields';

        const durationLabel = document.createElement('label');
        durationLabel.className = 'cyb-password-field';
        const durationText = document.createElement('span');
        durationText.textContent = 'Require password after Grid has been closed for';
        const duration = document.createElement('select');
        duration.className = 'cyb-input';
        duration.disabled = true;
        const durations = [
            [0, 'Every launch'],
            [5 * 60 * 1000, '5 minutes'],
            [15 * 60 * 1000, '15 minutes'],
            [30 * 60 * 1000, '30 minutes'],
            [60 * 60 * 1000, '1 hour'],
            [4 * 60 * 60 * 1000, '4 hours'],
            [8 * 60 * 60 * 1000, '8 hours'],
            [24 * 60 * 60 * 1000, '24 hours (maximum)']
        ];
        for (const [value, label] of durations) {
            const option = document.createElement('option');
            option.value = String(value);
            option.textContent = label;
            duration.appendChild(option);
        }
        durationLabel.append(durationText, duration);

        const current = this._passwordInput('Current password', 'current-password');
        current.input.placeholder = 'Required when enabling or changing the window';

        const submit = document.createElement('button');
        submit.type = 'submit';
        submit.className = 'cyb-btn cyb-btn-primary';
        submit.textContent = 'Save reopen window';
        submit.disabled = true;

        fields.append(durationLabel, current.row, submit);
        form.append(heading, warning, fields);

        let secureStorageAvailable = false;
        const updateControls = () => {
            const disabling = Number(duration.value) === 0;
            duration.disabled = false;
            current.input.disabled = !secureStorageAvailable || disabling;
            current.input.required = secureStorageAvailable && !disabling;
            submit.disabled = !secureStorageAvailable && !disabling;
        };
        duration.addEventListener('change', () => {
            updateControls();
        });
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            const durationMs = Number(duration.value);
            submit.disabled = true;
            status.textContent = durationMs === 0
                ? 'Disabling password-free reopen…'
                : 'Protecting the timed unlock with operating-system secure storage…';
            status.dataset.tone = '';
            try {
                await this.grid.profileManager?.setTimedUnlockDuration?.(
                    durationMs,
                    current.input.value
                );
                current.input.value = '';
                status.textContent = durationMs === 0
                    ? 'A password will be required on every launch.'
                    : `Password-free reopen set to ${duration.selectedOptions?.[0]?.textContent || 'the selected window'}.`;
                status.dataset.tone = 'success';
            } catch (error) {
                status.textContent = error?.message || 'Could not update the reopen window.';
                status.dataset.tone = 'error';
            } finally {
                updateControls();
            }
        });
        form.addEventListener('keydown', (event) => event.stopPropagation());

        Promise.resolve(this.grid.profileManager?.getTimedUnlockStatus?.()).then((state) => {
            duration.value = String(state?.durationMs || 0);
            secureStorageAvailable = state?.available === true;
            if (!state?.available) {
                warning.textContent = `${state?.reason || 'Timed unlock is unavailable on this system.'} `
                    + 'You can still choose Every launch to remove the saved preference.';
                updateControls();
                return;
            }
            updateControls();
        }).catch((error) => {
            warning.textContent = error?.message || 'Timed unlock is unavailable on this system.';
            updateControls();
        });

        return form;
    }

    _buildGuestUpgradeForm(status, toggleButton) {
        const form = document.createElement('form');
        form.className = 'cyb-password-form';
        form.hidden = true;

        const next = this._passwordInput('New password', 'new-password');
        const confirm = this._passwordInput('Confirm new password', 'new-password');

        const submit = document.createElement('button');
        submit.type = 'submit';
        submit.className = 'cyb-btn cyb-btn-primary';
        submit.textContent = 'Upgrade Profile';

        form.append(next.row, confirm.row, submit);
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (next.input.value !== confirm.input.value) {
                status.textContent = 'Passwords do not match.';
                status.dataset.tone = 'error';
                confirm.input.focus();
                return;
            }

            submit.disabled = true;
            status.textContent = 'Protecting the guest identity…';
            status.dataset.tone = '';
            try {
                await this.grid.profileManager?.upgradeGuestProfile?.(next.input.value);
                form.reset();
                form.hidden = true;
                toggleButton.textContent = 'Change password';
                status.textContent = 'Profile upgraded. Your identity and local data were kept.';
                status.dataset.tone = 'success';
                this._refreshAll();
            } catch (error) {
                status.textContent = error?.message || 'Could not upgrade the guest profile.';
                status.dataset.tone = 'error';
            } finally {
                submit.disabled = false;
            }
        });
        form.addEventListener('keydown', (event) => event.stopPropagation());
        return form;
    }

    _buildPasswordChangeForm(status, toggleButton) {
        const form = document.createElement('form');
        form.className = 'cyb-password-form';
        form.hidden = true;

        const current = this._passwordInput('Current password', 'current-password');
        const next = this._passwordInput('New password', 'new-password');
        const confirm = this._passwordInput('Confirm new password', 'new-password');

        const submit = document.createElement('button');
        submit.type = 'submit';
        submit.className = 'cyb-btn cyb-btn-primary';
        submit.textContent = 'Update password';

        form.append(current.row, next.row, confirm.row, submit);
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (next.input.value !== confirm.input.value) {
                status.textContent = 'New passwords do not match.';
                status.dataset.tone = 'error';
                confirm.input.focus();
                return;
            }

            submit.disabled = true;
            status.textContent = 'Updating encrypted vault…';
            status.dataset.tone = '';
            try {
                await this.grid.profileManager?.changePassword?.(
                    current.input.value,
                    next.input.value
                );
                form.reset();
                form.hidden = true;
                toggleButton.textContent = 'Change password';
                status.textContent = 'Password updated.';
                status.dataset.tone = 'success';
            } catch (error) {
                status.textContent = error?.message || 'Could not change the password.';
                status.dataset.tone = 'error';
            } finally {
                submit.disabled = false;
            }
        });
        form.addEventListener('keydown', (event) => event.stopPropagation());
        return form;
    }

    _passwordInput(label, autocomplete) {
        const row = document.createElement('label');
        row.className = 'cyb-password-field';
        const text = document.createElement('span');
        text.textContent = label;
        const input = document.createElement('input');
        input.className = 'cyb-input';
        input.type = 'password';
        input.required = true;
        input.minLength = 10;
        input.autocomplete = autocomplete;
        row.append(text, input);
        return { row, input };
    }

    async _exportProfileBackup(status, button) {
        button.disabled = true;
        status.textContent = 'Preparing encrypted backup…';
        status.dataset.tone = '';
        try {
            const backup = await this.grid.profileManager?.exportCurrentProfile?.();
            if (!backup) throw new Error('Profile backup is unavailable');

            const blob = new Blob([JSON.stringify(backup, null, 2)], {
                type: 'application/json'
            });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            const profileName = String(backup.profile?.name || 'profile')
                .trim()
                .replace(/[^a-zA-Z0-9_-]+/g, '-')
                .replace(/^-|-$/g, '') || 'profile';
            link.href = url;
            link.download = `${profileName}.grid-profile.json`;
            link.click();
            URL.revokeObjectURL(url);
            status.textContent = 'Encrypted backup exported. Import it from the profile picker.';
            status.dataset.tone = 'success';
        } catch (error) {
            status.textContent = error?.message || 'Could not export the profile backup.';
            status.dataset.tone = 'error';
        } finally {
            button.disabled = false;
        }
    }

    // --- Avatar tab ---

    // --- Saved disc configurations ---
    //
    // The list itself lives in DiscPresets.js, because the Identity Disk
    // Builder keeps the same library. These wrappers stay so everything in
    // this window reads it one way.

    static MAX_DISC_PRESETS = MAX_DISC_PRESETS;

    _discPresets() {
        return readDiscPresets(this.grid.storage);
    }

    _saveDiscPreset(name, disc) {
        return saveDiscPreset(this.grid.storage, name, disc);
    }

    _deleteDiscPreset(name) {
        return deleteDiscPreset(this.grid.storage, name);
    }

    // The name a custom design is kept under when a classic control replaces
    // it. Picking a classic pattern is a one-click action in a gallery, so it
    // must never be the click that loses an hour in the builder.
    static CUSTOM_DISC_STASH = 'Last custom design';

    _stashCustomDisc(disc) {
        if (!isComposedAvatarDisc(disc)) return false;
        return this._saveDiscPreset(CyberdeckWindow.CUSTOM_DISC_STASH, disc);
    }

    /**
     * Whether `disc` may be replaced by `next` without losing a design. True
     * when there is no design to lose, when `next` carries the same one, when
     * the library already holds it, or when it was stashed just now. False
     * means the stash could not be written, and the caller must not replace
     * the disc: the note beside these controls promises the design is kept.
     */
    _preserveCustomDisc(disc, next = null) {
        if (!isComposedAvatarDisc(disc)) return true;
        const design = JSON.stringify(disc.design);
        if (isComposedAvatarDisc(next) && JSON.stringify(next.design) === design) return true;
        if (this._discPresets().some((entry) =>
            isComposedAvatarDisc(entry.disc) && JSON.stringify(entry.disc.design) === design)) {
            return true;
        }
        if (this._stashCustomDisc(disc)) return true;
        this._notify('Could not keep your custom design in Saved discs, so it was not ' +
            'replaced. Save it from the Identity Disk Builder first.', 5000);
        return false;
    }

    // Percent slider shared by detail, motion, and effect intensity. `set()`
    // exists because those values are also written by pattern and effect
    // picks, and a slider that lies about the committed value is worse than
    // no readout at all.
    _discRangeControl(label, className, value, onInput, onChange) {
        const control = document.createElement('label');
        control.className = `cyb-disc-control ${className}`;
        const line = document.createElement('span');
        const name = document.createElement('span');
        name.textContent = label;
        const output = document.createElement('output');
        output.textContent = `${value}%`;
        line.append(name, output);
        const range = document.createElement('input');
        range.type = 'range';
        range.min = '0';
        range.max = '100';
        range.step = '1';
        range.value = String(value);
        range.setAttribute('aria-label', `Avatar disc ${label.toLowerCase()}`);
        range.addEventListener('input', () => {
            output.textContent = `${range.value}%`;
            onInput(Number(range.value));
        });
        range.addEventListener('change', () => onChange(Number(range.value)));
        control.append(line, range);
        return {
            control,
            range,
            set(next) {
                range.value = String(next);
                output.textContent = `${next}%`;
            }
        };
    }

    _renderAvatarPane(pane, info) {
        ensureSettingsStyles();
        const root = pane.closest?.('.cyb-root');
        const state = root?._cyb || { avatarTab: 'general' };
        const tabs = document.createElement('div');
        tabs.className = 'cyb-subtabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', 'Avatar settings');
        const panels = new Map();
        const buttons = [];
        const definitions = [['general', 'General'], ['disc', 'Identity Disk'], ['vrm', 'VRM']];
        let syncDiscStage = () => {};
        const vmcControls = createVMCSettings(this.grid);
        const select = id => {
            state.avatarTab = id;
            if (root?._paramsRef) root._paramsRef.avatarTab = id;
            for (const [index, [key]] of definitions.entries()) {
                const active = key === id;
                buttons[index].className = 'cyb-subtab' + (active ? ' active' : '');
                buttons[index].setAttribute('aria-selected', String(active));
                buttons[index].tabIndex = active ? 0 : -1;
                panels.get(key).hidden = !active;
                panels.get(key).style.display = active ? '' : 'none';
            }
            syncDiscStage();
            vmcControls.setActive(id === 'vrm');
        };
        for (const [id, label] of definitions) {
            const button = document.createElement('button');
            button.type = 'button'; button.textContent = label;
            button.setAttribute('role', 'tab');
            button.addEventListener('click', () => select(id));
            button.addEventListener('keydown', event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const index = definitions.findIndex(([key]) => key === id);
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? 2
                    : (index + (event.key === 'ArrowRight' ? 1 : 2)) % 3;
                select(definitions[next][0]); buttons[next].focus();
            });
            buttons.push(button); tabs.append(button);
            const panel = document.createElement('section');
            panel.className = 'cyb-avatar-tab-pane'; panel.dataset.avatarTab = id;
            panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-label', label);
            panels.set(id, panel);
        }
        renderAvatarModelSettings(pane, this.grid, info.profile, fields => this._commit(fields),
            { controlsPane: panels.get('vrm') });
        panels.get('vrm').append(vmcControls.section);
        pane.append(tabs, ...panels.values());
        enableTabStripWheelScroll(tabs);
        select(panels.has(state.avatarTab) ? state.avatarTab : 'general');
        const generalForm = document.createElement('div'); generalForm.className = 'cyb-fields';
        panels.get('general').append(generalForm);
        const diskPane = panels.get('disc');
        const color = splitSerializedColor(this._color(info), '#6366f1');
        const seed = info.key || info.profile?.publicKey || '';
        let currentRgb = color.rgb;
        let currentAlpha = color.alpha;
        let currentDisc = normalizeAvatarDisc(info.profile?.avatarDisc, color.serialized);
        let defaultCopy = null;
        // Pattern tiles rewrite detail and motion, effects rewrite intensity,
        // and a reset rewrites everything — so each section registers how to
        // re-read itself instead of every handler poking its neighbours.
        const refreshers = [];
        const refreshControls = () => {
            for (const refresh of refreshers) refresh();
        };

        const updateDefaultCopy = () => {
            if (!defaultCopy) return;
            const defaults = normalizeAvatarDisc(null,
                serializeColor(currentRgb, currentAlpha));
            defaultCopy.textContent = `Default: Relay · graphite shell ${defaults.body.toUpperCase()} · ` +
                `secondary derived from Identity glow (${defaults.accent.toUpperCase()}) · ` +
                `forward marker matches Identity glow (${defaults.marker.toUpperCase()}) · ` +
                `${defaults.detail}% detail · ${defaults.motion}% motion`;
        };

        // Live preview: swatch clicks and picker drags update it before commit.
        // Only the stage animates; sixteen animated thumbnails would spend
        // real frame time to say something a static shape already says.
        const preview = document.createElement('div');
        preview.className = 'cyb-avatar-stage';
        const previewViewport = document.createElement('div');
        previewViewport.className = 'cyb-avatar-stage-viewport';
        const previewAvatar = this._avatarPreview(color.serialized, 112, currentDisc,
            { seed, animated: true });
        previewViewport.appendChild(previewAvatar);
        preview.appendChild(previewViewport);
        const previewName = document.createElement('div');
        previewName.className = 'cyb-avatar-stage-name';
        previewName.textContent = info.name;
        const previewMeta = document.createElement('div');
        previewMeta.className = 'cyb-avatar-stage-meta';
        preview.append(previewName, previewMeta);
        const overview = document.createElement('div');
        overview.className = 'cyb-disc-overview';
        overview.appendChild(preview);
        diskPane.appendChild(overview);

        // Match the builder/world with a real AvatarEntity. Only this large
        // preview owns a WebGL context; small gallery tiles stay static SVGs.
        let discStage = null;
        let stageDisposed = false;
        const stopDiscStage = () => {
            discStage?.dispose();
            discStage = null;
            previewAvatar.hidden = false;
        };
        pane.classList.add('cyb-avatar-view');
        pane._disposeAvatarView = () => {
            stageDisposed = true;
            stopDiscStage();
            vmcControls.dispose();
        };
        syncDiscStage = () => {
            if (stageDisposed || state.avatarTab !== 'disc') { stopDiscStage(); return; }
            if (discStage) return;
            const stage = this._createAvatarDiscStage(previewViewport);
            if (!stage) return;
            discStage = stage;
            void stage.start({ name: info.name, color: serializeColor(currentRgb, currentAlpha),
                publicKey: seed, disc: currentDisc }).then(started => {
                if (stageDisposed || discStage !== stage) { stage.dispose(); return; }
                if (!started) { stopDiscStage(); return; }
                stage.setLabelVisible(false);
                stage.setFloorVisible(false);
                previewAvatar.hidden = true;
            }).catch(error => {
                if (discStage === stage) stopDiscStage();
                console.warn('[Cyberdeck] 3D disc preview unavailable:', error?.message || error);
            });
        };
        syncDiscStage();

        const updateStageMeta = () => {
            if (isComposedAvatarDisc(currentDisc)) {
                const count = currentDisc.design.layers.length;
                previewMeta.textContent =
                    `Custom design · ${count} ${count === 1 ? 'layer' : 'layers'}`;
                return;
            }
            const style = getAvatarDiscStyle(currentDisc.style);
            const effect = getAvatarDiscEffect(currentDisc.effect);
            previewMeta.textContent = effect.id === 'none'
                ? style.label
                : `${style.label} · ${effect.label} ${currentDisc.glow}%`;
        };

        // The builder is where a disc is composed; this tab stays the quick
        // editor for classic patterns and for the colours and motion both
        // formats share.
        const builderCard = document.createElement('div');
        builderCard.className = 'cyb-disc-builder-card';
        const openBuilder = document.createElement('button');
        openBuilder.type = 'button';
        openBuilder.className = 'cyb-btn cyb-btn-primary cyb-disc-open-builder';
        appendIconLabel(openBuilder, 'layers', 'Open Identity Disk Builder', { size: 16 });
        // Live lookup: this window outlives a core.ui reload's builder.
        openBuilder.onclick = () =>
            this.grid.modules.get('core.ui')?.api?.openDiscBuilder?.();
        builderCard.append(openBuilder, this._buildNameField(info));
        overview.appendChild(builderCard);

        const repaint = (value) => {
            const resolved = splitSerializedColor(value, '#6366f1');
            currentRgb = resolved.rgb;
            currentAlpha = resolved.alpha;
            const refreshed = this._avatarPreview(resolved.serialized, 112, currentDisc,
                { seed, animated: true });
            previewAvatar.innerHTML = refreshed.innerHTML;
            previewAvatar.dataset.discStyle = refreshed.dataset.discStyle;
            previewAvatar.dataset.discEffect = refreshed.dataset.discEffect;
            previewAvatar.dataset.discFormat = refreshed.dataset.discFormat;
            discStage?.setColor(resolved.serialized);
            discStage?.setDisc(currentDisc);
            updateDefaultCopy();
            updateStageMeta();
        };

        const repaintDisc = (value) => {
            currentDisc = normalizeAvatarDisc(value,
                serializeColor(currentRgb, currentAlpha));
            repaint(serializeColor(currentRgb, currentAlpha));
        };

        // Only a commit resyncs the other controls: a slider drag emits an
        // input event per pixel, and rebuilding sixteen gallery thumbnails on
        // each one would be paid for in dropped frames.
        const commitDisc = (value) => {
            repaintDisc(value);
            refreshControls();
            this._commit({ avatarDisc: currentDisc });
        };

        const commitColor = (serialized) => {
            repaint(serialized);
            refreshControls();
            this._commit({ color: serialized });
        };

        const form = document.createElement('div');
        form.className = 'cyb-fields';

        let currentNameLabel = normalizeAvatarNameLabel(info.profile?.avatarNameLabel);
        const nameLabelRow = this._fieldRow('Name label');
        const namePlacement = document.createElement('select');
        namePlacement.className = 'cyb-input';
        namePlacement.setAttribute('aria-label', 'Player name placement');
        for (const [value, text] of [['above', 'Above avatar'], ['below', 'Below avatar'], ['hidden', 'Hidden']]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            namePlacement.appendChild(option);
        }
        const nameDistance = document.createElement('input');
        nameDistance.type = 'number';
        nameDistance.className = 'cyb-input';
        nameDistance.min = '0';
        nameDistance.max = '2';
        nameDistance.step = '0.05';
        nameDistance.setAttribute('aria-label', 'Player name gap in meters');
        const distanceLabel = document.createElement('label');
        distanceLabel.textContent = 'Gap from avatar (m)';
        distanceLabel.appendChild(nameDistance);
        const syncNameLabel = () => {
            namePlacement.value = currentNameLabel.placement;
            nameDistance.value = String(currentNameLabel.distance);
            nameDistance.disabled = currentNameLabel.placement === 'hidden';
            previewName.hidden = currentNameLabel.placement === 'hidden';
            previewName.style.order = currentNameLabel.placement === 'above' ? '-1' : '0';
            previewName.style.margin = currentNameLabel.placement === 'above'
                ? `0 0 ${currentNameLabel.distance * 24}px` : `${currentNameLabel.distance * 24}px 0 0`;
        };
        const commitNameLabel = () => {
            currentNameLabel = normalizeAvatarNameLabel({ placement: namePlacement.value, distance: nameDistance.value === '' ? undefined : Number(nameDistance.value) });
            syncNameLabel();
            this._commit({ avatarNameLabel: currentNameLabel });
        };
        namePlacement.onchange = commitNameLabel;
        nameDistance.onchange = commitNameLabel;
        nameDistance.onkeydown = event => event.stopPropagation();
        nameLabelRow.append(namePlacement, distanceLabel);
        generalForm.appendChild(nameLabelRow);
        syncNameLabel();

        // Pattern gallery. Every tile renders the real layer descriptors in
        // the user's own colors, so choosing is a matter of looking rather
        // than reading four adjectives.
        const legacyPatterns = document.createElement('details');
        legacyPatterns.className = 'cyb-disc-legacy';
        const legacySummary = document.createElement('summary');
        legacySummary.textContent = 'Legacy disc settings';
        legacyPatterns.appendChild(legacySummary);
        const patternRow = document.createElement('div');
        patternRow.className = 'cyb-field';
        const patternHelp = document.createElement('div');
        patternHelp.className = 'cyb-disc-explainer';
        patternHelp.textContent = 'Each pattern is a starting point — colors, detail, ' +
            'motion, and effects stay adjustable afterwards. Signature is generated from ' +
            'your public key, so no other identity can produce it.';
        patternRow.appendChild(patternHelp);
        const classicNote = document.createElement('div');
        classicNote.className = 'cyb-disc-explainer cyb-disc-classic-note';
        classicNote.textContent = 'Picking a classic pattern replaces your custom design. ' +
            `It is kept under Saved discs as “${CyberdeckWindow.CUSTOM_DISC_STASH}”, so you ` +
            'can come back to it.';
        patternRow.appendChild(classicNote);
        refreshers.push(() => {
            classicNote.hidden = !isComposedAvatarDisc(currentDisc);
        });

        const patterns = document.createElement('div');
        patterns.className = 'cyb-disc-patterns';
        patterns.dataset.cybScroll = 'disc-patterns';
        const patternTiles = [];
        let lastGroup = null;
        for (const style of AVATAR_DISC_STYLES) {
            if (style.group !== lastGroup) {
                lastGroup = style.group;
                const heading = document.createElement('div');
                heading.className = 'cyb-disc-group';
                heading.textContent = style.group;
                patterns.appendChild(heading);
            }
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'cyb-disc-pattern';
            button.dataset.discStyle = style.id;
            button.title = style.description;
            const thumb = document.createElement('div');
            thumb.className = 'cyb-disc-thumb';
            const title = document.createElement('strong');
            title.textContent = style.label;
            button.append(thumb, title);
            button.onclick = () => {
                // A classic disc is its scalars and nothing else, so the
                // design goes — into the library, not away.
                if (!this._preserveCustomDisc(currentDisc)) return;
                commitDisc({
                    ...toClassicAvatarDisc(currentDisc),
                    style: style.id,
                    detail: style.detail,
                    motion: style.motion
                });
            };
            patterns.appendChild(button);
            patternTiles.push({ style, button, thumb });
        }
        refreshers.push(() => {
            // While a custom design is worn no classic pattern is the active
            // one; its `style` is only what an older build falls back to.
            const composed = isComposedAvatarDisc(currentDisc);
            for (const tile of patternTiles) {
                const active = !composed && tile.style.id === currentDisc.style;
                tile.button.className = 'cyb-disc-pattern' + (active ? ' active' : '');
                // Tiles show each pattern at ITS defaults, not the current
                // detail: the gallery is a menu, not sixteen views of one dial.
                const shape = this._avatarPreview(
                    serializeColor(currentRgb, currentAlpha), 46,
                    {
                        ...toClassicAvatarDisc(currentDisc),
                        style: tile.style.id,
                        detail: tile.style.detail,
                        effect: 'none',
                        glow: 0
                    },
                    { seed });
                tile.thumb.innerHTML = shape.innerHTML;
            }
        });
        patternRow.appendChild(patterns);
        legacyPatterns.appendChild(patternRow);
        form.appendChild(legacyPatterns);

        // Identity pattern: the only control that changes the layout itself,
        // and it is deliberately a reroll rather than a free editor — the disc
        // has to stay derivable from the key by every peer.
        const signatureRow = this._fieldRow('Signature variant');
        const signatureHelp = document.createElement('div');
        signatureHelp.className = 'cyb-disc-explainer';
        signatureHelp.textContent = 'Your key picks the layout. Rerolling walks to a ' +
            'different arrangement of the same identity — peers rebuild it locally from ' +
            'your public key and this number, so nothing extra is broadcast.';
        const signatureLine = document.createElement('div');
        signatureLine.className = 'cyb-disc-signature';
        const signatureValue = document.createElement('output');
        signatureValue.className = 'cyb-disc-variant';
        const reroll = document.createElement('button');
        reroll.type = 'button';
        reroll.className = 'cyb-btn cyb-btn-small cyb-disc-reroll';
        appendIconLabel(reroll, 'refresh', 'Reroll signature', { size: 16 });
        reroll.onclick = () => commitDisc({
            ...currentDisc,
            style: 'signature',
            variant: (currentDisc.variant + 1) % (MAX_AVATAR_DISC_VARIANT + 1)
        });
        const resetVariant = document.createElement('button');
        resetVariant.type = 'button';
        resetVariant.className = 'cyb-btn cyb-btn-small cyb-disc-variant-reset';
        appendIconLabel(resetVariant, 'reset', 'First', { size: 16 });
        resetVariant.title = 'Back to the arrangement your key produces on its own';
        resetVariant.onclick = () => commitDisc({ ...currentDisc, variant: 0 });
        signatureLine.append(signatureValue, reroll, resetVariant);
        signatureRow.append(signatureHelp, signatureLine);
        refreshers.push(() => {
            const identity = !isComposedAvatarDisc(currentDisc)
                && getAvatarDiscStyle(currentDisc.style).identity === true;
            signatureRow.hidden = !identity;
            // Naming the structure turns a reroll into a readable outcome
            // rather than "the disc changed somehow".
            const archetype = avatarDiscSignatureArchetypeLabel(
                avatarDiscSignatureArchetype(seed, currentDisc.variant));
            signatureValue.textContent =
                `Variant ${currentDisc.variant} · ${archetype}`;
            resetVariant.disabled = currentDisc.variant === 0;
        });
        legacyPatterns.appendChild(signatureRow);

        // Ambient effects sit on top of whatever pattern is selected.
        const effectRow = this._fieldRow('Ambient effect');
        const effectHelp = document.createElement('div');
        effectHelp.className = 'cyb-disc-explainer';
        effectHelp.textContent = 'Effects run on their own clock, so a frozen pattern ' +
            'with a live effect is a valid combination. Intensity scales all of them.';
        effectRow.appendChild(effectHelp);
        const effects = document.createElement('div');
        effects.className = 'cyb-disc-chips';
        const effectChips = [];
        for (const effect of AVATAR_DISC_EFFECTS) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'cyb-disc-chip cyb-disc-effect';
            chip.dataset.discEffect = effect.id;
            chip.title = effect.description;
            chip.textContent = effect.label;
            chip.onclick = () => commitDisc({
                ...currentDisc,
                effect: effect.id,
                glow: effect.glow
            });
            effects.appendChild(chip);
            effectChips.push({ effect, chip });
        }
        effectRow.appendChild(effects);

        const glowControl = this._discRangeControl('Intensity', 'cyb-disc-glow',
            currentDisc.glow,
            (glow) => repaintDisc({ ...currentDisc, glow }),
            (glow) => commitDisc({ ...currentDisc, glow }));
        effectRow.appendChild(glowControl.control);
        refreshers.push(() => {
            // A custom design stacks its own effects in the builder; the
            // classic `effect` beside it is only the fallback, and offering
            // it here would look like a control that does nothing.
            const composed = isComposedAvatarDisc(currentDisc);
            for (const entry of effectChips) {
                entry.chip.className = 'cyb-disc-chip cyb-disc-effect' +
                    (!composed && entry.effect.id === currentDisc.effect ? ' active' : '');
                entry.chip.disabled = composed;
            }
            glowControl.set(currentDisc.glow);
            glowControl.range.disabled = composed || currentDisc.effect === 'none';
            effectHelp.textContent = composed
                ? 'Your custom design carries its own effects — up to three at once. ' +
                    'Edit them in the Identity Disk Builder.'
                : 'Effects run on their own clock, so a frozen pattern ' +
                    'with a live effect is a valid combination. Intensity scales all of them.';
        });
        legacyPatterns.appendChild(effectRow);

        const designRow = this._fieldRow('Disc materials & signal');
        const designHelp = document.createElement('div');
        designHelp.className = 'cyb-disc-explainer';
        designHelp.textContent = 'Identity glow colors the primary tracks. Shell colors the ' +
            'physical rim. Secondary glow colors the supporting data tracks. Forward marker ' +
            'colors the small dot that shows which way your avatar is facing.';
        designRow.appendChild(designHelp);
        const designGrid = document.createElement('div');
        designGrid.className = 'cyb-disc-design';

        const colorControl = (label, className, value, field) => {
            const control = document.createElement('label');
            control.className = `cyb-disc-control ${className}-control`;
            const line = document.createElement('span');
            const text = document.createElement('span');
            text.textContent = label;
            const output = document.createElement('output');
            output.textContent = value.toUpperCase();
            line.append(text, output);
            const picker = document.createElement('input');
            picker.type = 'color';
            picker.className = className;
            picker.value = value;
            picker.setAttribute('aria-label', `Avatar disc ${label.toLowerCase()} color`);
            picker.addEventListener('input', () => {
                output.textContent = picker.value.toUpperCase();
                repaintDisc({ ...currentDisc, [field]: picker.value });
            });
            picker.addEventListener('change', () =>
                commitDisc({ ...currentDisc, [field]: picker.value }));
            control.append(line, picker);
            // A reset — or an identity recolor, which re-derives the secondary
            // glow — writes these fields without touching the picker.
            refreshers.push(() => {
                picker.value = currentDisc[field];
                output.textContent = currentDisc[field].toUpperCase();
            });
            return control;
        };
        const bodyControl = colorControl(
            'Shell', 'cyb-disc-body', currentDisc.body, 'body');
        const accentControl = colorControl(
            'Secondary glow', 'cyb-disc-accent', currentDisc.accent, 'accent');
        const markerControl = colorControl(
            'Forward marker', 'cyb-disc-marker', currentDisc.marker, 'marker');
        const markerAlphaControl = this._discRangeControl(
            'Marker opacity', 'cyb-disc-marker-alpha', currentDisc.markerAlpha,
            (markerAlpha) => repaintDisc({ ...currentDisc, markerAlpha }),
            (markerAlpha) => commitDisc({ ...currentDisc, markerAlpha }));
        refreshers.push(() => markerAlphaControl.set(currentDisc.markerAlpha));

        const detailControl = this._discRangeControl('Detail', 'cyb-disc-detail',
            currentDisc.detail,
            (detail) => repaintDisc({ ...currentDisc, detail }),
            (detail) => commitDisc({ ...currentDisc, detail }));
        const motionControl = this._discRangeControl('Motion', 'cyb-disc-motion',
            currentDisc.motion,
            (motion) => repaintDisc({ ...currentDisc, motion }),
            (motion) => commitDisc({ ...currentDisc, motion }));

        const resetDisc = document.createElement('button');
        resetDisc.type = 'button';
        resetDisc.className = 'cyb-btn cyb-btn-small cyb-disc-reset';
        appendIconLabel(resetDisc, 'reset', 'Reset disc signature', { size: 16 });
        resetDisc.title = 'Restore Relay, graphite shell, identity-derived secondary glow, ' +
            'an Identity-glow forward marker, 76% detail, and 34% motion';
        resetDisc.onclick = () => {
            if (!this._preserveCustomDisc(currentDisc)) return;
            commitDisc(null);
        };

        designGrid.append(
            bodyControl,
            accentControl,
            markerControl,
            markerAlphaControl.control,
            detailControl.control,
            motionControl.control,
            resetDisc
        );
        designRow.appendChild(designGrid);
        defaultCopy = document.createElement('div');
        defaultCopy.className = 'cyb-disc-default-copy';
        updateDefaultCopy();
        designRow.appendChild(defaultCopy);
        legacyPatterns.appendChild(designRow);

        // A pattern pick rewrites detail and motion, so the sliders have to
        // follow the gallery rather than only drive it.
        refreshers.push(() => {
            detailControl.set(currentDisc.detail);
            motionControl.set(currentDisc.motion);
            // Detail is a dial on a classic pattern; a custom design has a
            // count on every layer instead.
            detailControl.range.disabled = isComposedAvatarDisc(currentDisc);
        });

        // Saved configurations.
        const presetRow = this._fieldRow('Saved discs');
        const presetHelp = document.createElement('div');
        presetHelp.className = 'cyb-disc-explainer';
        presetHelp.textContent = 'Keep a disc you like and come back to it. Saved discs ' +
            'stay on this device and are only published when you apply one. A saved ' +
            'Signature keeps its variant, so it rebuilds exactly — applied to a ' +
            'different identity it becomes that key’s take on the same look.';
        presetRow.appendChild(presetHelp);

        const presetSave = document.createElement('div');
        presetSave.className = 'cyb-disc-preset-save';
        const presetName = document.createElement('input');
        presetName.type = 'text';
        presetName.className = 'cyb-input cyb-disc-preset-name';
        presetName.maxLength = 32;
        presetName.placeholder = 'Name this disc…';
        presetName.addEventListener('keydown', (event) => {
            event.stopPropagation();
            if (event.key === 'Enter') saveButton.onclick();
        });
        const saveButton = document.createElement('button');
        saveButton.type = 'button';
        saveButton.className = 'cyb-btn cyb-btn-small cyb-disc-preset-add';
        appendIconLabel(saveButton, 'save', 'Save', { size: 16 });
        saveButton.onclick = () => {
            if (!this._saveDiscPreset(presetName.value, currentDisc)) return;
            presetName.value = '';
            refreshControls();
        };
        presetSave.append(presetName, saveButton);
        presetRow.appendChild(presetSave);

        const presetList = document.createElement('div');
        presetList.className = 'cyb-disc-presets';
        presetRow.appendChild(presetList);
        refreshers.push(() => {
            presetList.innerHTML = '';
            const presets = this._discPresets();
            if (!presets.length) {
                const empty = document.createElement('div');
                empty.className = 'cyb-disc-explainer cyb-disc-presets-empty';
                empty.textContent = 'Nothing saved yet.';
                presetList.appendChild(empty);
                return;
            }
            for (const preset of presets) {
                const entry = document.createElement('div');
                entry.className = 'cyb-disc-preset';
                const apply = document.createElement('button');
                apply.type = 'button';
                apply.className = 'cyb-disc-preset-apply';
                apply.title = `Apply “${preset.name}”`;
                const thumb = document.createElement('span');
                thumb.className = 'cyb-disc-preset-thumb';
                thumb.innerHTML = this._avatarPreview(
                    serializeColor(currentRgb, currentAlpha), 30, preset.disc,
                    { seed }).innerHTML;
                const label = document.createElement('span');
                label.textContent = preset.name;
                apply.append(thumb, label);
                apply.onclick = () => {
                    // A saved disc replaces the one being worn like any
                    // other pick, so an unsaved design is kept first.
                    if (!this._preserveCustomDisc(currentDisc, preset.disc)) return;
                    commitDisc(preset.disc);
                };
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'cyb-btn cyb-btn-icon cyb-disc-preset-remove';
                setGridIcon(remove, 'close', { size: 15 });
                remove.title = `Forget “${preset.name}”`;
                remove.onclick = () => {
                    this._deleteDiscPreset(preset.name);
                    refreshControls();
                };
                entry.append(apply, remove);
                presetList.appendChild(entry);
            }
        });
        legacyPatterns.appendChild(presetRow);

        // Motion: how fast is the slider above; this is in what manner.
        const motionRow = this._fieldRow('Animation');
        const motionHelp = document.createElement('div');
        motionHelp.className = 'cyb-disc-explainer';
        motionHelp.textContent = 'Motion above sets the speed; this sets the manner. ' +
            'Direction flips every track at once, and Hover is the height the disc ' +
            'breathes at — take it to zero for a disc that sits perfectly still.';
        motionRow.appendChild(motionHelp);

        const motionStyles = document.createElement('div');
        motionStyles.className = 'cyb-disc-chips';
        const motionChips = [];
        for (const entry of AVATAR_DISC_MOTION_STYLES) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'cyb-disc-chip cyb-disc-motion-style';
            chip.dataset.motionStyle = entry.id;
            chip.title = entry.description;
            chip.textContent = entry.label;
            chip.onclick = () => commitDisc({ ...currentDisc, motionStyle: entry.id });
            motionStyles.appendChild(chip);
            motionChips.push({ entry, chip });
        }
        motionRow.appendChild(motionStyles);

        const motionExtras = document.createElement('div');
        motionExtras.className = 'cyb-disc-design cyb-disc-motion-extras';
        const reverseButton = document.createElement('button');
        reverseButton.type = 'button';
        reverseButton.className = 'cyb-btn cyb-btn-small cyb-disc-reverse';
        reverseButton.onclick = () =>
            commitDisc({ ...currentDisc, reverse: !currentDisc.reverse });
        const bobControl = this._discRangeControl('Hover', 'cyb-disc-bob',
            currentDisc.bob,
            (bob) => repaintDisc({ ...currentDisc, bob }),
            (bob) => commitDisc({ ...currentDisc, bob }));
        motionExtras.append(bobControl.control, reverseButton);
        motionRow.appendChild(motionExtras);
        refreshers.push(() => {
            for (const entry of motionChips) {
                entry.chip.className = 'cyb-disc-chip cyb-disc-motion-style' +
                    (entry.entry.id === currentDisc.motionStyle ? ' active' : '');
                entry.chip.disabled = currentDisc.motion === 0;
            }
            reverseButton.textContent = currentDisc.reverse
                ? '↺ Reversed' : '↻ Forward';
            reverseButton.title = currentDisc.reverse
                ? 'Tracks turn counter-clockwise; click for clockwise'
                : 'Tracks turn clockwise; click to reverse every track at once';
            reverseButton.disabled = currentDisc.motion === 0;
            bobControl.set(currentDisc.bob);
        });
        legacyPatterns.appendChild(motionRow);

        refreshControls();
        updateStageMeta();

        // Color: preset swatches + free picker + identity reset.
        const colorRow = this._fieldRow('Identity glow');
        const identityHelp = document.createElement('div');
        identityHelp.className = 'cyb-disc-explainer';
        identityHelp.textContent = 'Your primary luminous tracks and public profile color. ' +
            'Transparency applies to the luminous tracks, not the physical shell.';
        colorRow.appendChild(identityHelp);

        const swatches = document.createElement('div');
        swatches.className = 'cyb-swatches';
        for (const preset of AVATAR_PRESETS) {
            const swatch = document.createElement('button');
            swatch.className = 'cyb-swatch' + (preset.toLowerCase() === color.rgb ? ' active' : '');
            swatch.style.background = preset;
            swatch.title = preset;
            swatch.onclick = () => {
                picker.value = preset;
                commitColor(serializeColor(preset, currentAlpha));
            };
            swatches.appendChild(swatch);
        }
        colorRow.appendChild(swatches);

        const pickerLine = document.createElement('div');
        pickerLine.className = 'cyb-picker-line';

        const picker = document.createElement('input');
        picker.type = 'color';
        picker.className = 'cyb-color-picker';
        picker.value = color.rgb;
        picker.title = 'Pick the primary identity glow color';
        picker.setAttribute('aria-label', 'Avatar identity glow color');
        picker.addEventListener('input', () =>
            repaint(serializeColor(picker.value, currentAlpha))); // live preview while dragging
        picker.addEventListener('change', () =>
            commitColor(serializeColor(picker.value, currentAlpha)));

        const alphaRange = document.createElement('input');
        alphaRange.type = 'range';
        alphaRange.min = '0';
        alphaRange.max = '100';
        alphaRange.step = '1';
        alphaRange.value = String(Math.round(color.alpha * 100));
        alphaRange.className = 'cyb-color-alpha';
        alphaRange.title = 'Avatar color transparency';
        alphaRange.setAttribute('aria-label', 'Avatar color alpha percent');

        const alphaNumber = document.createElement('input');
        alphaNumber.type = 'number';
        alphaNumber.min = '0';
        alphaNumber.max = '100';
        alphaNumber.step = '1';
        alphaNumber.value = alphaRange.value;
        alphaNumber.className = 'cyb-input cyb-color-alpha-number';
        alphaNumber.title = 'Avatar color alpha percentage';
        alphaNumber.setAttribute('aria-label', 'Avatar color alpha percent');

        const alphaUnit = document.createElement('span');
        alphaUnit.className = 'cyb-color-alpha-unit';
        alphaUnit.textContent = '%';

        const setAlpha = (percent) => {
            const numeric = Number(percent);
            if (!Number.isFinite(numeric)) return false;
            const serialized = serializeColor(currentRgb,
                Math.min(100, Math.max(0, numeric)) / 100);
            repaint(serialized);
            const display = String(Math.round(currentAlpha * 100));
            alphaRange.value = display;
            alphaNumber.value = display;
            return true;
        };
        alphaRange.addEventListener('input', () => setAlpha(alphaRange.value));
        alphaRange.addEventListener('change', () =>
            commitColor(serializeColor(currentRgb, currentAlpha)));
        alphaNumber.addEventListener('change', () => {
            if (!setAlpha(alphaNumber.value)) {
                alphaNumber.value = String(Math.round(currentAlpha * 100));
                return;
            }
            commitColor(serializeColor(currentRgb, currentAlpha));
        });
        alphaNumber.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') alphaNumber.blur();
            event.stopPropagation();
        });

        const reset = document.createElement('button');
        reset.className = 'cyb-btn cyb-btn-small';
        appendIconLabel(reset, 'reset', 'Identity color', { size: 16 });
        reset.title = 'Back to the color derived from your public key';
        reset.onclick = () => {
            const derived = this.grid.modules.get('core.crypto')?.api
                ?.generateColorFromKey?.(info.profile?.publicKey);
            if (!derived) return;
            picker.value = splitSerializedColor(derived, '#6366f1').rgb;
            commitColor(serializeColor(picker.value, currentAlpha));
        };

        pickerLine.append(picker, alphaRange, alphaNumber, alphaUnit, reset);
        colorRow.appendChild(pickerLine);
        legacyPatterns.appendChild(colorRow);

        // Camera: first/third-person spatial views or Flatland, Walk/Fly
        // movement, plus a live FOV preview that only writes settings when the
        // slider gesture commits.
        const camRow = this._fieldRow('Camera & movement');
        const sceneApi = this.grid.modules.get('core.scene')?.api;
        const mode = sceneApi?.getViewMode?.() === 'flatland'
            ? 'flatland'
            : sceneApi?.getCameraMode?.() || 'first';

        const camButtons = document.createElement('div');
        camButtons.className = 'cyb-cam-buttons';
        for (const [value, iconName, label] of [
            ['first', 'focus', 'First Person'],
            ['third', 'avatar', 'Third Person'],
            ['flatland', 'layers', 'Flatland']
        ]) {
            const btn = document.createElement('button');
            btn.className = 'cyb-btn cyb-cam-btn' + (mode === value ? ' active' : '');
            appendIconLabel(btn, iconName, label, { size: 16 });
            btn.disabled = value === 'flatland'
                ? !sceneApi?.setViewMode
                : !sceneApi?.setCameraMode;
            // Live lookup: core.scene can hot-swap under this closure.
            btn.onclick = () => {
                const liveApi = this.grid.modules.get('core.scene')?.api;
                if (value === 'flatland') liveApi?.setViewMode?.('flatland');
                else liveApi?.setCameraMode?.(value);
            }; // camera mode/view events re-render
            camButtons.appendChild(btn);
        }
        camRow.appendChild(camButtons);

        const walkButtons = document.createElement('div');
        walkButtons.className = 'cyb-cam-buttons';
        const walkButton = document.createElement('button');
        walkButton.type = 'button';
        walkButton.className = 'cyb-btn cyb-cam-btn cyb-walk-mode-btn';
        walkButton.setAttribute('aria-label', 'Walk Mode');
        walkButton.title =
            'Walk Mode adds gravity and jumping. Double-press your Jump/Fly Up key ' +
            '(Space by default) to switch between Walk and Fly.';
        this._setWalkModeButtonState(walkButton, sceneApi);
        const stopWorldSpace = (event) => {
            if (event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar') {
                // Keep native keyboard button activation, but do not let that
                // Space press become a world jump or half of a Walk/Fly toggle.
                event.stopPropagation();
            }
        };
        walkButton.addEventListener('keydown', stopWorldSpace);
        walkButton.onclick = () => {
            // Live lookup: core.scene may hot-swap while this window remains.
            const liveApi = this.grid.modules.get('core.scene')?.api;
            if (typeof liveApi?.toggleWalkMode === 'function') {
                liveApi.toggleWalkMode();
            } else if (typeof liveApi?.setWalkMode === 'function') {
                liveApi.setWalkMode(liveApi.getWalkMode?.() !== true);
            }
        };
        walkButtons.appendChild(walkButton);
        camRow.appendChild(walkButtons);

        const fov = sceneApi?.getCameraFov?.() ?? DEFAULT_CAMERA_FOV;
        const fovControls = document.createElement('div');
        fovControls.className = 'cyb-fov-controls';

        const fovHeader = document.createElement('div');
        fovHeader.className = 'cyb-fov-header';
        const fovLabel = document.createElement('label');
        fovLabel.className = 'cyb-fov-label';
        fovLabel.textContent = 'Field of view';
        const fovValue = document.createElement('output');
        fovValue.className = 'cyb-fov-value';
        fovValue.textContent = `${fov}°`;
        fovHeader.append(fovLabel, fovValue);

        const fovLine = document.createElement('div');
        fovLine.className = 'cyb-fov-line';
        const fovSlider = document.createElement('input');
        fovSlider.className = 'cyb-fov-slider';
        fovSlider.type = 'range';
        fovSlider.min = String(MIN_CAMERA_FOV);
        fovSlider.max = String(MAX_CAMERA_FOV);
        fovSlider.step = '1';
        fovSlider.value = String(fov);
        fovSlider.setAttribute('aria-label', 'Camera field of view');
        fovSlider.setAttribute('aria-valuetext', `${fov} degrees`);
        fovSlider.disabled = !sceneApi?.setCameraFov;

        const updateFovControl = (value) => {
            fovSlider.value = String(value);
            fovSlider.setAttribute('aria-valuetext', `${value} degrees`);
            fovValue.textContent = `${value}°`;
        };
        fovSlider.addEventListener('input', () => {
            // Live lookup: core.scene may hot-swap while this window remains.
            const value = this.grid.modules.get('core.scene')?.api
                ?.setCameraFov?.(fovSlider.value, { persist: false });
            if (value != null) updateFovControl(value);
        });
        fovSlider.addEventListener('change', () => {
            const value = this.grid.modules.get('core.scene')?.api
                ?.setCameraFov?.(fovSlider.value);
            if (value != null) updateFovControl(value);
        });

        const resetFov = document.createElement('button');
        resetFov.className = 'cyb-btn cyb-btn-small';
        appendIconLabel(resetFov, 'reset', '75°', { size: 16 });
        resetFov.title = 'Reset field of view to 75 degrees';
        resetFov.disabled = !sceneApi?.setCameraFov;
        resetFov.onclick = () => {
            const value = this.grid.modules.get('core.scene')?.api
                ?.setCameraFov?.(DEFAULT_CAMERA_FOV);
            if (value != null) updateFovControl(value);
        };

        fovLine.append(fovSlider, resetFov);
        fovControls.append(fovHeader, fovLine);
        camRow.appendChild(fovControls);
        camRow.appendChild(this._buildThirdPersonOffsetControls(sceneApi));

        const camHint = document.createElement('div');
        camHint.className = 'cyb-hint';
        camHint.textContent = 'Third person keeps your avatar at your player position. Scroll over ' +
            'the world to move the camera closer or farther away, including smooth first-person ' +
            'handoffs at the near limit; scroll back to pull out into third person. Hold Ctrl while ' +
            'scrolling to raise or lower it. Position X and Y are measured from the avatar disc ' +
            'center in both Fly and Walk Mode; for VRMs, Y is relative to the saved orbit origin. Their reset value is 0. Camera height (Position Y) ' +
            'is saved separately for each avatar. VRM Y offsets use metres at 1× and follow avatar scale. VRM first person keeps that height as the eye location. ' +
            'Walk Mode adds gravity: press your Jump/Fly Up key once to jump, or double-press ' +
            'it to switch between Walk and Fly (Space by default). Flatland is a north-up ' +
            'orthographic canvas; scroll over the world to zoom it. FOV changes only the ' +
            'spatial first- and third-person views.';
        camRow.appendChild(camHint);
        generalForm.appendChild(camRow);

        diskPane.appendChild(form);
    }

    _buildThirdPersonOffsetControls(
        sceneApi = this.grid.modules.get('core.scene')?.api
    ) {
        const offsets = sceneApi?.getThirdPersonOffsets?.() || {
            position: DEFAULT_THIRD_PERSON_POSITION_OFFSET,
            rotation: DEFAULT_THIRD_PERSON_ROTATION_OFFSET
        };
        const section = document.createElement('div');
        section.className = 'cyb-third-person-offsets';

        const header = document.createElement('div');
        header.className = 'cyb-third-person-offset-header';
        const title = document.createElement('span');
        title.className = 'cyb-fov-label';
        title.textContent = 'Third-person camera offsets';
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'cyb-btn cyb-btn-small';
        appendIconLabel(reset, 'reset', 'Reset', { size: 16 });
        reset.title = 'Reset third-person position and rotation offsets';
        reset.disabled = typeof sceneApi?.resetThirdPersonOffsets !== 'function';
        reset.onclick = () => this.grid.modules.get('core.scene')?.api
            ?.resetThirdPersonOffsets?.();
        header.append(title, reset);
        section.appendChild(header);

        const buildGroup = (group, label, values) => {
            const wrapper = document.createElement('div');
            wrapper.className = 'cyb-third-person-offset-group';
            const groupLabel = document.createElement('span');
            groupLabel.className = 'cyb-third-person-offset-label';
            groupLabel.textContent = label;
            wrapper.appendChild(groupLabel);

            const grid = document.createElement('div');
            grid.className = 'cyb-third-person-offset-grid';
            for (const axis of ['x', 'y', 'z']) {
                const field = document.createElement('label');
                field.className = 'cyb-third-person-axis';
                const axisLabel = document.createElement('span');
                axisLabel.textContent = axis.toUpperCase();
                const input = document.createElement('input');
                input.type = 'number';
                input.className = 'cyb-input cyb-third-person-offset-input';
                input.dataset.offsetGroup = group;
                input.dataset.offsetAxis = axis;
                input.value = String(values?.[axis] ?? 0);
                input.step = group === 'position' ? '0.1' : '1';
                input.min = String(group === 'position' && axis === 'z'
                    ? MIN_THIRD_PERSON_DISTANCE
                    : group === 'position'
                        ? -MAX_THIRD_PERSON_POSITION_OFFSET
                        : -MAX_THIRD_PERSON_ROTATION_OFFSET);
                input.max = String(group === 'position' && axis === 'z'
                    ? MAX_THIRD_PERSON_DISTANCE
                    : group === 'position'
                        ? MAX_THIRD_PERSON_POSITION_OFFSET
                        : MAX_THIRD_PERSON_ROTATION_OFFSET);
                input.setAttribute(
                    'aria-label',
                    `Third person ${group} ${axis.toUpperCase()} offset`
                );

                let lastPersistedValue = input.value;
                const apply = (persist) => {
                    if (input.value.trim() === '') return;
                    if (persist && input.value === lastPersistedValue) return;
                    const numeric = Number(input.value);
                    if (!Number.isFinite(numeric)) return;
                    const liveApi = this.grid.modules.get('core.scene')?.api;
                    const current = liveApi?.getThirdPersonOffsets?.()?.[group]
                        || values
                        || {};
                    const next = { ...current, [axis]: numeric };
                    const result = group === 'position'
                        ? liveApi?.setThirdPersonPositionOffset?.(next, { persist })
                        : liveApi?.setThirdPersonRotationOffset?.(next, { persist });
                    if (result) {
                        input.value = String(result[axis]);
                        if (persist) lastPersistedValue = input.value;
                    }
                };
                input.addEventListener('input', () => apply(false));
                input.addEventListener('change', () => apply(true));
                input.addEventListener('blur', () => apply(true));
                input.addEventListener('keydown', (event) => {
                    event.stopPropagation();
                    if (event.key === 'Enter') input.blur();
                });
                field.append(axisLabel, input);
                grid.appendChild(field);
            }
            wrapper.appendChild(grid);
            return wrapper;
        };

        section.append(
            buildGroup('position', 'Position', offsets.position),
            buildGroup('rotation', 'Rotation (degrees)', offsets.rotation)
        );
        return section;
    }

    _syncThirdPersonOffsetControls(offsets = undefined) {
        const current = offsets || this.grid.modules.get('core.scene')?.api
            ?.getThirdPersonOffsets?.();
        if (!current) return;
        for (const input of document.querySelectorAll?.('.cyb-third-person-offset-input') || []) {
            if (document.activeElement === input) continue;
            const group = input.dataset?.offsetGroup;
            const axis = input.dataset?.offsetAxis;
            const value = current?.[group]?.[axis];
            if (Number.isFinite(value)) input.value = String(value);
        }
    }

    _setWalkModeButtonState(
        button,
        sceneApi = this.grid.modules.get('core.scene')?.api,
        enabled = sceneApi?.getWalkMode?.() === true
    ) {
        if (!button) return;
        const available = typeof sceneApi?.toggleWalkMode === 'function'
            || typeof sceneApi?.setWalkMode === 'function';
        button.className = 'cyb-btn cyb-cam-btn cyb-walk-mode-btn' +
            (enabled ? ' active' : '');
        appendIconLabel(button, 'move', enabled ? 'Walk Mode: On' : 'Walk Mode: Off', { size: 16 });
        button.disabled = !available;
        button.title =
            'Walk Mode adds gravity and jumping. Double-press your Jump/Fly Up key ' +
            '(Space by default) to switch between Walk and Fly.';
        button.setAttribute('aria-pressed', String(enabled));
    }

    _syncWalkModeControls(enabled = undefined) {
        const sceneApi = this.grid.modules.get('core.scene')?.api;
        const active = typeof enabled === 'boolean'
            ? enabled
            : sceneApi?.getWalkMode?.() === true;
        for (const button of document.querySelectorAll?.('.cyb-walk-mode-btn') || []) {
            this._setWalkModeButtonState(button, sceneApi, active);
        }
    }

    // --- Modules tab ---

    // Loaded modules from the manager, merged with installed-but-not-loaded
    // externals (their boot load may have failed or been disabled), plus
    // the persisted disable flag and the entry's slot in the load order.
    _moduleRows() {
        const loaded = this.grid.modules.list?.() || [];
        const loadedIds = new Set(loaded.map((m) => m.id));
        const installed = this.grid.modules.getInstalled?.() || [];
        const disabledIds = new Set(this.grid.modules.getDisabledIds?.() || []);
        const installedById = new Map(installed.map((entry) => [entry.id, entry]));
        const orderIndex = new Map(installed.map((entry, index) => [entry.id, index]));
        const describeInstalled = (entry) => {
            const pinnedCode = entry?.kind === 'code' ||
                Object.prototype.hasOwnProperty.call(entry || {}, 'code');
            return {
                installKind: pinnedCode ? 'code' : entry?.url ? 'url' : null,
                code: pinnedCode && typeof entry?.code === 'string' ? entry.code : null,
                integrity: pinnedCode ? entry?.integrity || null : null,
                artifact: entry?.artifact || null,
                source: pinnedCode
                    ? (entry?.integrity ? `pinned:${entry.integrity}` : 'pinned source')
                    : entry?.url || null
            };
        };

        const rows = loaded.map(({ id, state, manifest }) => {
            const entry = installedById.get(id);
            const details = describeInstalled(entry);
            const runtimeArtifact = manifest?.artifact &&
                typeof manifest.artifact === 'object'
                ? manifest.artifact
                : null;
            const integrity = details.integrity || manifest?.integrity || null;
            return {
                id,
                state,
                manifest,
                isCore: manifest?.type === 'core',
                ...details,
                integrity,
                artifact: details.artifact || runtimeArtifact,
                source: manifest?.source && manifest.source !== 'inline'
                    ? manifest.source
                    : details.source || (
                        manifest?.sourceType === 'code' && integrity
                            ? `pinned:${integrity}`
                            : null
                    ),
                installed: !!entry,
                orderIndex: orderIndex.has(id) ? orderIndex.get(id) : null,
                disabledPersistent: disabledIds.has(id)
            };
        });
        for (const entry of installed) {
            if (loadedIds.has(entry.id)) continue;
            rows.push({
                id: entry.id, state: null, manifest: entry.version ? { version: entry.version } : null,
                isCore: false, ...describeInstalled(entry), installed: true,
                orderIndex: orderIndex.get(entry.id),
                disabledPersistent: disabledIds.has(entry.id)
            });
        }
        return rows;
    }

    async _reviewCatalogModule(entry, signal, update = null) {
        if (this._moduleImportBusy || this._moduleReview) {
            throw new Error('Finish or cancel the current module review first');
        }
        this._moduleImportBusy = true;
        try {
            if (update && this._moduleHub.updateFor(entry.id) !== update) {
                throw new Error('Module update changed; check for updates again');
            }
            const resolved = update?.resolved || await fetchCatalogSource(entry, signal);
            const id = resolved.id || inspectModuleMetadata(resolved.source).id || extractExternalManifestId(resolved.source);
            const integrity = await computeCodeIntegrity(resolved.source);
            if (resolved.integrity && resolved.integrity !== integrity) {
                throw new Error('Module source does not match the catalog integrity pin');
            }
            const descriptor = createGridModuleDescriptor({
                id, source: resolved.source, integrity,
                name: resolved.name, sourceUrl: resolved.url
            });
            const text = JSON.stringify(descriptor);
            const candidate = await candidateFromModuleDrop({ kind: 'files', files: [{
                name: `${id}.grid-module.json`, size: sourceBytes(text), text: async () => text
            }] });
            candidate.origin = resolved.url;
            candidate.updateSource = update?.updateSource || moduleUpdateSource(entry);
            candidate.update = update ? {
                version: update.version, currentVersion: update.currentVersion,
                expectedInstall: update.expectedInstall
            } : null;
            candidate.note = [candidate.note, resolved.server
                ? 'Only the client entry is installed. Server add-on files must already be available on this Grid host.'
                : null].filter(Boolean).join(' ');
            if (this._destroyed || signal?.aborted) return;
            this._moduleReview = Object.freeze(candidate);
            this._openModuleReviewPopup(candidate);
        } finally { this._moduleImportBusy = false; }
    }

    async _stageNativeModuleImport(snapshot) {
        if (this._moduleImportBusy) {
            this._notify('A module import is already being inspected');
            return null;
        }
        this._moduleImportBusy = true;
        try {
            const candidate = await candidateFromModuleDrop(snapshot);
            this._moduleReview = Object.freeze(candidate);
            this._notify(
                `${candidate.moduleId} is ready for review — no code has run`,
                3500
            );
            this._openModuleReviewPopup(candidate);
            return candidate;
        } catch (error) {
            this._notify(`Module import rejected: ${error.message}`, 5000);
            return null;
        } finally {
            this._moduleImportBusy = false;
            this._refreshAll();
        }
    }

    async _resolveGridModuleDrop(snapshot) {
        if (snapshot?.kind === 'inventory') {
            const sources = await this.grid.modules.get('core.inventory')?.api
                ?.readFiles?.(snapshot.records || []) || [];
            if (!sources.length) {
                throw new Error('No readable file was found in that Inventory drop');
            }
            return sources.map(({ meta, blob }) => gridFileFromBlob(meta, blob));
        }
        if (snapshot?.kind === 'local') {
            const meta = snapshot.file;
            if (!meta?.hash) throw new Error('The local file drag payload is incomplete');
            const blob = await this.grid.modules.get('core.files')?.api
                ?.ensureBlob?.(null, meta);
            return [gridFileFromBlob(meta, blob)];
        }
        if (snapshot?.kind === 'world') {
            const entities = this.grid.modules.get('core.entities');
            const files = this.grid.modules.get('core.files')?.api;
            const resolved = [];
            for (const id of snapshot.entityIds || []) {
                const entity = entities?.api?.get?.(id);
                if (entity?.type !== 'core:file') continue;
                const blob = await files?.ensureBlob?.(id, entity.data);
                resolved.push(gridFileFromBlob(entity.data, blob));
            }
            if (!resolved.length) {
                throw new Error('No readable file was found in that space drop');
            }
            return resolved;
        }
        throw new Error('That Grid file drop is not supported');
    }

    async _stageGridModuleImport(snapshot) {
        try {
            const files = await this._resolveGridModuleDrop(snapshot);
            return await this._stageNativeModuleImport({ kind: 'files', files });
        } catch (error) {
            this._notify(`Module import rejected: ${error.message}`, 5000);
            return null;
        }
    }

    async _storeImportedModuleArtifact(candidate) {
        const files = this.grid.modules.get('core.files')?.api;
        if (typeof files?.storeFile !== 'function') {
            throw new Error('File storage is unavailable; the module cannot be made portable');
        }
        const name = this._moduleExportFilename(candidate.moduleId, '.js');
        const file = new File([candidate.source], name, {
            type: 'text/javascript',
            lastModified: Date.now()
        });
        const stored = await files.storeFile(file);
        if (!stored?.hash) {
            throw new Error('Could not store the reviewed source as a portable artifact');
        }
        if (`sha256-${stored.hash}` !== candidate.integrity) {
            throw new Error('Stored module bytes do not match the reviewed hash');
        }
        return {
            ...stored,
            fileId: `module-artifact-${stored.hash}`,
            integrity: candidate.integrity,
            origin: candidate.origin
        };
    }

    _renderModuleImportControls(pane) {
        const importBox = document.createElement('section');
        importBox.className = 'cyb-mod-import';
        importBox.setAttribute('aria-label', 'Add a module');

        const dropZone = document.createElement('div');
        dropZone.className = 'cyb-mod-import-zone';

        const title = document.createElement('strong');
        title.textContent = 'Drop a module anywhere in this tab';
        const detail = document.createElement('span');
        detail.textContent =
            '.js/.mjs, folder, or .grid-module.json · always reviewed before install';
        dropZone.append(title, detail);

        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = '.js,.mjs,.grid-module.json,application/json,text/javascript';
        fileInput.className = 'cyb-mod-import-input';
        fileInput.hidden = true;

        const folderInput = document.createElement('input');
        folderInput.type = 'file';
        folderInput.className = 'cyb-mod-import-input';
        folderInput.hidden = true;
        folderInput.setAttribute('webkitdirectory', '');
        folderInput.setAttribute('directory', '');

        const controls = document.createElement('div');
        controls.className = 'cyb-mod-import-buttons';
        const fileButton = document.createElement('button');
        fileButton.type = 'button';
        fileButton.className = 'cyb-btn';
        fileButton.textContent = 'File…';
        fileButton.title = 'Choose a .js/.mjs module or .grid-module.json descriptor';
        fileButton.onclick = () => fileInput.click();

        const folderButton = document.createElement('button');
        folderButton.type = 'button';
        folderButton.className = 'cyb-btn';
        folderButton.textContent = 'Folder…';
        folderButton.title = 'Choose a folder with one self-contained Grid module entry';
        folderButton.onclick = () => folderInput.click();

        const urlButton = document.createElement('button');
        urlButton.type = 'button';
        urlButton.className = 'cyb-btn';
        urlButton.textContent = 'URL…';
        urlButton.title = 'Install a module that Grid can fetch again at every launch';
        urlButton.setAttribute('aria-expanded', 'false');

        const urlBar = document.createElement('div');
        urlBar.className = 'cyb-mod-urlbar';
        urlBar.hidden = true;
        const urlInput = document.createElement('input');
        urlInput.className = 'cyb-input cyb-mod-url';
        urlInput.type = 'text';
        urlInput.placeholder = 'Module URL (e.g. /modules/hello-grid.js)';
        const installBtn = document.createElement('button');
        installBtn.type = 'button';
        installBtn.className = 'cyb-btn';
        installBtn.textContent = 'Install URL';
        installBtn.title = 'Load the module now and fetch it again on every boot';
        installBtn.onclick = async () => {
            const url = urlInput.value.trim();
            if (!url) return;
            installBtn.disabled = true;
            try {
                const resolved = new URL(url, window.location.origin).href;
                const module = await this.grid.modules.install(resolved);
                this._notify(module ? 'Module installed' : 'Module load was vetoed');
            } catch (error) {
                this._notify(`Install failed: ${error.message}`, 4000);
            } finally {
                installBtn.disabled = false;
                this._refreshAll();
            }
        };
        urlInput.addEventListener('keydown', (event) => {
            event.stopPropagation();
            if (event.key === 'Enter') installBtn.click();
            if (event.key === 'Escape') {
                urlBar.hidden = true;
                urlButton.setAttribute('aria-expanded', 'false');
                urlButton.focus();
            }
        });
        urlButton.onclick = () => {
            urlBar.hidden = !urlBar.hidden;
            urlButton.setAttribute('aria-expanded', String(!urlBar.hidden));
            if (!urlBar.hidden) urlInput.focus();
        };
        urlBar.append(urlInput, installBtn);
        controls.append(fileButton, folderButton, urlButton);

        const stageInput = (input) => {
            const files = Array.from(input.files || []);
            input.value = '';
            if (!files.length) return;
            void this._stageNativeModuleImport({ kind: 'files', files });
        };
        fileInput.addEventListener('change', () => stageInput(fileInput));
        folderInput.addEventListener('change', () => stageInput(folderInput));

        const isNativeFileDrag = (event) =>
            transferTypes(event.dataTransfer).includes('Files');
        const isGridFileDrag = (event) => {
            const types = transferTypes(event.dataTransfer);
            return types.includes(INVENTORY_FILE_MIME) || types.includes(LOCAL_FILE_MIME);
        };
        // The entire pane is the file target. Row/chip drags use a different
        // MIME type, so their reorder and world-placement behavior remains
        // independent from module-file import.
        pane.dataset.gridEntityDrop = 'core:file';
        const setDropHover = (hovering) => {
            if (hovering) pane.classList.add('cyb-mod-import-hover');
            else pane.classList.remove('cyb-mod-import-hover');
        };
        for (const type of ['dragenter', 'dragover']) {
            pane.addEventListener(type, (event) => {
                if (!isNativeFileDrag(event) && !isGridFileDrag(event)) return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = 'copy';
                setDropHover(true);
            });
        }
        pane.addEventListener('dragleave', (event) => {
            if (event.relatedTarget && pane.contains(event.relatedTarget)) return;
            setDropHover(false);
        });
        pane.addEventListener('drop', (event) => {
            if (!isNativeFileDrag(event) && !isGridFileDrag(event)) return;
            event.preventDefault();
            event.stopPropagation();
            // A drop normally has no following dragleave. Clear the overlay
            // before parsing so a rejected protected payload cannot strand it.
            setDropHover(false);
            // Keep snapshots synchronous and before any promise is created:
            // Chromium protects native entries and custom drag payloads after
            // this dispatch.
            let snapshot;
            try {
                snapshot = isGridFileDrag(event)
                    ? snapshotGridModuleDrop(event.dataTransfer)
                    : snapshotNativeModuleDrop(event.dataTransfer);
            } catch (error) {
                this._notify(`Module import rejected: ${error.message}`, 5000);
                return;
            }
            if (snapshot?.kind === 'inventory' || snapshot?.kind === 'local') {
                void this._stageGridModuleImport(snapshot);
            } else {
                void this._stageNativeModuleImport(snapshot);
            }
        });
        pane.addEventListener('grid:entity-drop',
            (event) => this._onModuleFileDrop(event));

        const dropNotice = document.createElement('div');
        dropNotice.className = 'cyb-mod-drop-notice';
        dropNotice.textContent = 'Drop to review this module';
        dropNotice.setAttribute('aria-hidden', 'true');

        importBox.append(dropZone, controls, urlBar, fileInput, folderInput);
        pane.appendChild(importBox);
        pane.appendChild(dropNotice);
    }

    // The scan block sits between the authority warning and the source so
    // the reviewer reads "what this code can do" before the code itself.
    // Findings are advisory: they inform the decision, they never gate it.
    _buildModuleScanSection(findings, {
        jumpToLine = null,
        reviewAction = 'installing'
    } = {}) {
        const section = document.createElement('section');
        section.className = 'cyb-mod-scan';
        section.setAttribute('aria-label', 'Automatic risk scan');

        const list = Array.isArray(findings) ? findings : [];
        const heading = document.createElement('div');
        heading.className = 'cyb-mod-scan-heading';
        heading.textContent = `Automatic scan — ${summarizeScanFindings(list)}`;
        section.appendChild(heading);

        const severityLabels = { high: 'high risk', caution: 'caution', info: 'note' };
        for (const finding of list) {
            const row = document.createElement('div');
            row.className = 'cyb-mod-scan-finding';
            row.dataset.severity = finding.severity;
            const chip = document.createElement('span');
            chip.className = 'cyb-mod-scan-severity';
            chip.textContent = severityLabels[finding.severity] || finding.severity;
            const message = document.createElement('span');
            message.className = 'cyb-mod-scan-message';
            message.textContent = finding.message;
            row.append(chip, message);
            const findingLines = Array.isArray(finding.lines)
                ? finding.lines.filter((line) =>
                    Number.isInteger(line) && line > 0)
                : [];
            if (findingLines.length) {
                const lineLinks = document.createElement('span');
                lineLinks.className = 'cyb-mod-scan-lines';
                lineLinks.setAttribute(
                    'aria-label',
                    `Affected line${findingLines.length === 1 ? '' : 's'}`
                );
                for (const [index, line] of findingLines.entries()) {
                    const link = document.createElement('button');
                    link.type = 'button';
                    link.className = 'cyb-mod-scan-line';
                    link.textContent = String(line);
                    link.title = `Show line ${line} in the source`;
                    link.setAttribute('aria-label', `Show source line ${line}`);
                    link.onclick = () => jumpToLine?.(line);
                    lineLinks.appendChild(link);
                    if (index < findingLines.length - 1) {
                        const separator = document.createElement('span');
                        separator.className = 'cyb-mod-scan-line-separator';
                        separator.textContent = ',';
                        lineLinks.appendChild(separator);
                    }
                }
                if (finding.count > findingLines.length) {
                    const more = document.createElement('span');
                    more.className = 'cyb-mod-scan-line-more';
                    more.textContent = '…';
                    lineLinks.appendChild(more);
                }
                row.appendChild(lineLinks);
            }
            section.appendChild(row);
        }

        const disclaimer = document.createElement('div');
        disclaimer.className = 'cyb-mod-scan-disclaimer';
        disclaimer.textContent = list.length
            ? `Heuristic scan of the exact bytes below; it flags capabilities, not intent — read the source before ${reviewAction}.`
            : `Heuristic scan of the exact bytes below; finding nothing is not a safety guarantee — read the source before ${reviewAction}.`;
        section.appendChild(disclaimer);
        return section;
    }

    _buildModuleSourceViewer(sourceText) {
        const source = typeof sourceText === 'string' ? sourceText : '';
        let lineCount = 1;
        for (let index = 0; index < source.length; index++) {
            if (source.charCodeAt(index) === 10) lineCount++;
        }

        const viewer = document.createElement('div');
        viewer.className = 'cyb-mod-review-source-viewer';
        viewer.tabIndex = 0;
        viewer.setAttribute('role', 'region');
        viewer.setAttribute(
            'aria-label',
            `Module source, ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`
        );

        const activeLine = document.createElement('div');
        activeLine.className = 'cyb-mod-source-active-line';
        activeLine.hidden = true;
        activeLine.setAttribute('aria-hidden', 'true');

        const gutter = document.createElement('pre');
        gutter.className = 'cyb-mod-source-gutter';
        gutter.textContent = Array.from(
            { length: lineCount },
            (_unused, index) => String(index + 1)
        ).join('\n');
        gutter.setAttribute('aria-hidden', 'true');

        const code = document.createElement('pre');
        code.className = 'cyb-mod-review-source';
        code.textContent = source;

        viewer.append(activeLine, gutter, code);

        const jumpToLine = (requestedLine) => {
            const line = Math.min(lineCount, Math.max(1, Number(requestedLine) || 1));
            const styles = typeof globalThis.getComputedStyle === 'function'
                ? globalThis.getComputedStyle(code)
                : null;
            const computedLineHeight = Number.parseFloat(styles?.lineHeight);
            const computedPaddingTop = Number.parseFloat(styles?.paddingTop);
            const lineHeight = Number.isFinite(computedLineHeight) &&
                computedLineHeight > 0
                ? computedLineHeight
                : 14.5;
            const paddingTop = Number.isFinite(computedPaddingTop)
                ? computedPaddingTop
                : 7;
            const targetTop = paddingTop + ((line - 1) * lineHeight);
            const viewportHeight = Number(viewer.clientHeight) || 0;
            viewer.scrollTop = Math.max(
                0,
                targetTop - Math.max(0, (viewportHeight - lineHeight) / 2)
            );
            viewer.dataset.activeLine = String(line);
            activeLine.hidden = false;
            activeLine.style.top = `${targetTop}px`;
            activeLine.style.height = `${lineHeight}px`;
            viewer.focus({ preventScroll: true });
        };

        return { viewer, code, jumpToLine };
    }

    _buildModuleReviewPrompt(candidate, close, { installable = true } = {}) {
        const review = document.createElement('section');
        review.className = 'cyb-mod-review';
        review.setAttribute('role', installable ? 'alertdialog' : 'document');
        if (installable) review.setAttribute('aria-modal', 'true');
        review.setAttribute(
            'aria-label',
            installable
                ? `Review module ${candidate.moduleId}`
                : `Source scan for module ${candidate.moduleId}`
        );

        const heading = document.createElement('div');
        heading.className = 'cyb-mod-review-heading';
        heading.textContent = installable
            ? candidate.update ? 'Review module update' : 'Review module before install'
            : 'Installed source scan';

        const metadata = document.createElement('dl');
        metadata.className = 'cyb-mod-review-meta';
        const addMetadata = (label, value) => {
            const term = document.createElement('dt');
            term.textContent = label;
            const detail = document.createElement('dd');
            detail.textContent = value;
            metadata.append(term, detail);
        };
        addMetadata('External id', candidate.moduleId);
        if (candidate.update) addMetadata('Version', `v${candidate.update.currentVersion} → v${candidate.update.version}`);
        addMetadata('Source', candidate.origin);
        addMetadata('SHA-256', candidate.integrity);

        if (candidate.note) {
            const note = document.createElement('div');
            note.className = 'cyb-mod-review-note';
            note.textContent = candidate.note;
            review.append(heading, metadata, note);
        } else {
            review.append(heading, metadata);
        }

        const warning = document.createElement('div');
        warning.className = 'cyb-mod-review-warning';
        warning.textContent = installable
            ? 'Installing executes this JavaScript with Grid renderer/module authority. Review the exact bytes below. Preparing this review has not run any code.'
            : 'This is the exact JavaScript inspected by the rescan. Rescanning did not execute, reload, enable, or unload the module.';
        review.appendChild(warning);

        const sourcePreview = this._buildModuleSourceViewer(candidate.source);
        review.appendChild(this._buildModuleScanSection(candidate.scan, {
            jumpToLine: sourcePreview.jumpToLine,
            reviewAction: installable
                ? candidate.update ? 'updating' : 'installing'
                : 'reloading or enabling the module'
        }));
        review.appendChild(sourcePreview.viewer);

        const actions = document.createElement('div');
        actions.className = 'cyb-mod-review-actions';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'cyb-btn';
        cancel.textContent = installable ? 'Cancel' : 'Close';
        if (!installable) cancel.classList.add('cyb-mod-scan-close');
        cancel.onclick = () => {
            if (this._moduleImportBusy) return;
            close();
        };

        if (!installable) {
            actions.appendChild(cancel);
            review.appendChild(actions);
            return {
                review,
                install: null,
                cancel,
                sourceViewer: sourcePreview.viewer
            };
        }

        const install = document.createElement('button');
        install.type = 'button';
        install.className = 'cyb-btn cyb-mod-review-install';
        install.textContent = candidate.update
            ? `Update ${candidate.moduleId} to v${candidate.update.version}`
            : `Install ${candidate.moduleId}`;
        install.title = 'Evaluate and persist the exact reviewed source';
        install.onclick = async () => {
            if (this._moduleImportBusy || this._moduleReview !== candidate) return;
            this._moduleImportBusy = true;
            install.disabled = true;
            cancel.disabled = true;
            try {
                const integrity = await computeCodeIntegrity(candidate.source);
                if (integrity !== candidate.integrity) {
                    throw new Error('Reviewed module bytes changed before installation');
                }
                const artifact = await this._storeImportedModuleArtifact(candidate);
                if (this._destroyed || this._moduleReview !== candidate) {
                    throw new Error('Module review was closed before installation');
                }
                const module = await this.grid.modules.installFromCode(
                    candidate.source,
                    {
                        id: candidate.moduleId,
                        integrity: candidate.integrity,
                        artifact,
                        ...(candidate.updateSource ? { updateSource: candidate.updateSource } : {}),
                        ...(candidate.update ? { update: true, expectedInstall: candidate.update.expectedInstall } : {})
                    }
                );
                if (module === null) {
                    throw new Error('Module load was vetoed');
                }
                this._notify(candidate.update
                    ? `${candidate.moduleId} updated to v${candidate.update.version}`
                    : `${candidate.moduleId} installed from reviewed source`, 3500);
                close();
            } catch (error) {
                this._notify(`${candidate.update ? 'Update' : 'Install'} failed: ${error.message}`, 5000);
            } finally {
                this._moduleImportBusy = false;
                install.disabled = false;
                cancel.disabled = false;
                this._refreshAll();
                this._moduleHub?.notify();
            }
        };
        actions.append(cancel, install);
        review.appendChild(actions);
        return {
            review,
            install,
            cancel,
            sourceViewer: sourcePreview.viewer
        };
    }

    _openModuleReviewPopup(candidate) {
        if (!candidate || typeof this.windowManager?.create !== 'function') return null;
        this._moduleReviewWindow?.close?.();

        let win = null;
        const close = () => win?.close?.();
        const prompt = this._buildModuleReviewPrompt(candidate, close);
        const viewportWidth = globalThis.window?.innerWidth || 1024;
        const viewportHeight = globalThis.window?.innerHeight || 768;
        win = this.windowManager.create({
            title: `Review module${candidate.update ? ' update' : ''} — ${candidate.moduleId}`,
            content: prompt.review,
            width: Math.min(700, Math.max(360, viewportWidth - 48)),
            height: Math.min(620, Math.max(420, viewportHeight - 96)),
            minWidth: 340,
            minHeight: 360,
            resizable: true,
            placeable: false,
            onDispose: () => {
                if (this._moduleReviewWindow === win) this._moduleReviewWindow = null;
                if (this._moduleReview === candidate) this._moduleReview = null;
                this._refreshAll();
            }
        });
        this._moduleReviewWindow = win;
        queueMicrotask(() => prompt.install.focus());
        return win;
    }

    _openModuleScanPopup(candidate) {
        if (this._destroyed || !candidate ||
            typeof this.windowManager?.create !== 'function') return null;
        this._moduleScanWindow?.close?.();

        let win = null;
        const close = () => win?.close?.();
        const prompt = this._buildModuleReviewPrompt(
            candidate,
            close,
            { installable: false }
        );
        const viewportWidth = globalThis.window?.innerWidth || 1024;
        const viewportHeight = globalThis.window?.innerHeight || 768;
        win = this.windowManager.create({
            title: `Source scan — ${candidate.moduleId}`,
            content: prompt.review,
            width: Math.min(700, Math.max(360, viewportWidth - 48)),
            height: Math.min(620, Math.max(420, viewportHeight - 96)),
            minWidth: 340,
            minHeight: 360,
            resizable: true,
            placeable: false,
            onDispose: () => {
                if (this._moduleScanWindow === win) this._moduleScanWindow = null;
            }
        });
        this._moduleScanWindow = win;
        queueMicrotask(() => prompt.cancel.focus());
        return win;
    }

    _renderModulesPane(pane) {
        pane.classList.add('cyb-pane-modules');
        const root = pane.closest?.('.cyb-root');
        if (root?._cyb && this._moduleHub) {
            ensureSettingsStyles();
            const views = document.createElement('div');
            views.className = 'cyb-subtabs';
            views.setAttribute('role', 'tablist');
            views.setAttribute('aria-label', 'Module views');
            for (const [id, label] of [['installed', 'Installed / Runtime'], ['browse', 'Browse']]) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'cyb-subtab' + (root._cyb.moduleView === id ? ' active' : '');
                button.textContent = label;
                button.setAttribute('role', 'tab');
                button.setAttribute('aria-selected', String(root._cyb.moduleView === id));
                button.tabIndex = root._cyb.moduleView === id ? 0 : -1;
                button.addEventListener('click', () => { root._cyb.moduleView = id; this._render(root); });
                button.addEventListener('keydown', (event) => {
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                    event.preventDefault();
                    root._cyb.moduleView = event.key === 'Home' ? 'installed'
                        : event.key === 'End' ? 'browse' : id === 'installed' ? 'browse' : 'installed';
                    this._render(root);
                    root.querySelector('.cyb-subtab.active')?.focus();
                });
                views.append(button);
            }
            enableTabStripWheelScroll(views);
            pane.append(views);
            if (root._cyb.moduleView === 'browse') {
                this._moduleHub.render(pane);
                return;
            }
        }
        this._renderModuleImportControls(pane);

        const rows = this._moduleRows();
        if (root?._cyb && this._moduleHub && !this._moduleHub.updatesChecked) void this._moduleHub.checkUpdates();
        const helpPagesByOwner = this._helpPagesByOwner();
        const actionsByOwner = this._moduleActionsByOwner();
        const violations = this.grid.modules.checkInstalledOrder?.() || [];
        const violationsById = new Map();
        for (const violation of violations) {
            if (!violationsById.has(violation.id)) violationsById.set(violation.id, []);
            violationsById.get(violation.id).push(violation);
        }
        // Ordering violations are fixable by the sorter; missing/disabled
        // dependencies are not — they need an install or an enable.
        const sortable = violations.some(
            (violation) => violation.kind === 'dependency' || violation.kind === 'loadAfter');

        // One compact row handles navigation and maintenance. URL install is
        // intentionally secondary inside the add strip above.
        const toolbar = document.createElement('div');
        toolbar.className = 'cyb-mod-toolbar';

        const filterInput = document.createElement('input');
        filterInput.type = 'search';
        filterInput.className = 'cyb-input cyb-mod-filter';
        filterInput.placeholder = 'Filter modules…';
        filterInput.setAttribute('aria-label', 'Filter modules');

        const safeBtn = document.createElement('button');
        safeBtn.className = 'cyb-btn cyb-mod-safe';
        appendIconLabel(safeBtn, 'shieldCheck', 'Safe mode', { size: 16 });
        safeBtn.title = 'Unload every external module now, skip them all at the next launch, and re-enable every core module';
        safeBtn.onclick = () => this._confirmSafeMode(safeBtn);

        const sortBtn = document.createElement('button');
        sortBtn.className = 'cyb-btn cyb-mod-sort' + (sortable ? ' cyb-btn-warn' : '');
        appendIconLabel(sortBtn, 'sort', 'Auto-sort', { size: 16 });
        sortBtn.title = 'Order external modules so anything they depend on loads first (applies at the next launch)';
        sortBtn.onclick = () => this._moduleOp(async () => {
            const result = this.grid.modules.autoSortInstalled();
            if (result.warnings?.length) {
                this._notify(`Auto-sort: ${result.warnings[0].message}`, 4000);
            } else {
                this._notify(result.changed
                    ? 'Load order updated — applies at the next launch'
                    : 'Load order already satisfies every constraint');
            }
        });

        const updateBtn = document.createElement('button');
        updateBtn.type = 'button';
        updateBtn.className = 'cyb-btn cyb-mod-check-updates';
        appendIconLabel(updateBtn, 'refresh', this._moduleHub?.checkingUpdates ? 'Checking…' : 'Check for updates', { size: 16 });
        updateBtn.disabled = !!this._moduleHub?.checkingUpdates;
        updateBtn.onclick = () => void this._moduleHub?.checkUpdates({ refresh: true });
        toolbar.append(filterInput, updateBtn, sortBtn, safeBtn);
        pane.appendChild(toolbar);
        if (this._moduleHub?.updateMessage) {
            const status = document.createElement('p');
            status.className = 'cyb-mod-hint cyb-mod-update-status';
            status.setAttribute('role', 'status');
            status.textContent = this._moduleHub.updateMessage;
            pane.appendChild(status);
        }

        if (violations.length) {
            const warnbar = document.createElement('div');
            warnbar.className = 'cyb-mod-warnbar';
            warnbar.textContent =
                `⚠ ${violations.length} load-order issue${violations.length === 1 ? '' : 's'}` +
                (sortable ? ' — Auto-sort fixes ordering problems' : '');
            warnbar.title = violations.map((violation) => violation.message).join('\n');
            pane.appendChild(warnbar);
        }

        // Module list: one scroll container split into sections. It still
        // accepts module chips dragged back from the world (the dataset
        // value declares the accepted entity types).
        const list = document.createElement('div');
        list.className = 'cyb-mod-list';
        // Keep file acceptance on the nested list as well as the pane. World
        // drop targeting stops at the closest marked element, and its custom
        // event does not bubble, so this target must route both accepted types.
        list.dataset.gridEntityDrop = 'core:module core:file';
        list.addEventListener('grid:entity-drop', (event) => {
            this._onChipDrop(event);
            this._onModuleFileDrop(event);
        });

        // A row is "disabled" when paused right now or flagged to be
        // skipped at launch; an ACTIVE row with the flag stays in the
        // enabled section with an "off at launch" badge instead of showing
        // a running module under Disabled.
        const isDisabledRow = (row) =>
            row.state === 'disabled' || (!row.state && row.disabledPersistent);
        const coreRows = rows.filter((row) => row.isCore && !isDisabledRow(row));
        const externalRows = rows.filter((row) => !row.isCore && !isDisabledRow(row))
            .sort((a, b) => (a.orderIndex ?? Infinity) - (b.orderIndex ?? Infinity));
        const disabledRows = rows.filter(isDisabledRow);

        const sectionTitle = (text, hintText) => {
            const el = document.createElement('div');
            el.className = 'cyb-mod-section-title';
            el.textContent = text;
            if (hintText) el.title = hintText;
            return el;
        };

        const rootEl = pane.closest?.('.cyb-root') || null;
        const rootState = rootEl?._cyb || null;
        filterInput.value = rootState?.moduleFilter || '';

        // Put the modules people installed first. They are the primary
        // management task, while the engine's long built-in list is reference
        // material and starts collapsed below the actionable sections.
        const externalGroup = document.createElement('section');
        externalGroup.className = 'cyb-mod-section-group cyb-mod-external-group';
        externalGroup.appendChild(sectionTitle(
            `Installed (${externalRows.length}) — load order`,
            'Drag rows (or focus ⠿ and use Arrow Up/Down) to reorder; the order applies at the next launch.'));
        const externalSection = document.createElement('div');
        externalSection.className = 'cyb-mod-externals';
        // Visible orderable sequence: keyboard reorder swaps against THESE
        // neighbors (the full installed array may hold hidden disabled
        // entries between them).
        // Resolve the sequence at keypress time so filtering cannot leave a
        // hidden module acting as the visible row's keyboard neighbor.
        const orderableIds = () =>
            [...externalSection.querySelectorAll('.cyb-mod-row-orderable')]
                .filter((element) => !element.hidden)
                .map((element) => element.dataset.moduleId);
        for (const row of externalRows) {
            externalSection.appendChild(this._buildModuleRow(row, {
                section: 'external',
                orderable: row.installed,
                orderableIds,
                root: rootEl,
                helpPages: helpPagesByOwner.get(row.id),
                moduleActions: actionsByOwner.get(row.id),
                violations: violationsById.get(row.id),
                scan: this.grid.modules.getScanResult?.(row.id),
                sourceScan: this.grid.modules.getInstalledSourceScanResult?.(row.id)
            }));
        }
        if (!externalRows.length) {
            externalSection.appendChild(this._sectionEmpty('No external modules enabled.'));
        }
        this._makeEnabledDropTarget(externalSection);
        externalGroup.appendChild(externalSection);
        list.appendChild(externalGroup);

        const disabledGroup = document.createElement('section');
        disabledGroup.className = 'cyb-mod-section-group cyb-mod-disabled-group';
        disabledGroup.appendChild(sectionTitle(`Disabled (${disabledRows.length})`,
            'Disabled external modules are skipped at launch; disabled core modules load paused. Essential core modules cannot be disabled persistently.'));
        const disabledSection = document.createElement('div');
        disabledSection.className = 'cyb-mod-disabled';
        for (const row of disabledRows) {
            disabledSection.appendChild(this._buildModuleRow(row, {
                section: 'disabled',
                helpPages: helpPagesByOwner.get(row.id),
                moduleActions: actionsByOwner.get(row.id),
                violations: violationsById.get(row.id),
                scan: this.grid.modules.getScanResult?.(row.id),
                sourceScan: this.grid.modules.getInstalledSourceScanResult?.(row.id)
            }));
        }
        if (!disabledRows.length) {
            disabledSection.appendChild(this._sectionEmpty('Drag a module here to disable it.'));
        }
        this._makeDisabledDropTarget(disabledSection);
        disabledGroup.appendChild(disabledSection);
        list.appendChild(disabledGroup);

        const coreDetails = document.createElement('details');
        coreDetails.className = 'cyb-mod-core-group';
        coreDetails.open = rootState?.moduleCoreExpanded === true;
        const coreSummary = document.createElement('summary');
        coreSummary.className = 'cyb-mod-section-title cyb-mod-core-summary';
        coreSummary.textContent = `Core (${coreRows.length}) — built in`;
        coreSummary.title =
            'Core load order is fixed by the engine. Expand to inspect or reload built-in modules.';
        coreDetails.appendChild(coreSummary);
        const coreSection = document.createElement('div');
        coreSection.className = 'cyb-mod-core';
        for (const row of coreRows) {
            coreSection.appendChild(this._buildModuleRow(row, {
                section: 'core',
                helpPages: helpPagesByOwner.get(row.id),
                moduleActions: actionsByOwner.get(row.id),
                violations: violationsById.get(row.id)
            }));
        }
        coreDetails.appendChild(coreSection);
        coreDetails.addEventListener('toggle', () => {
            // Search may temporarily expand Core to reveal a match; only a
            // deliberate disclosure change is remembered across live refreshes.
            if (rootState && !filterInput.value.trim()) {
                rootState.moduleCoreExpanded = coreDetails.open;
            }
        });
        list.appendChild(coreDetails);

        const searchEmpty = this._sectionEmpty('No modules match that filter.');
        searchEmpty.classList.add('cyb-mod-search-empty');
        searchEmpty.hidden = true;
        list.appendChild(searchEmpty);

        pane.appendChild(list);

        const applyFilter = () => {
            const query = filterInput.value.trim().toLowerCase();
            if (rootState) rootState.moduleFilter = filterInput.value;
            let matched = 0;
            for (const row of list.querySelectorAll('.cyb-mod-row')) {
                row.hidden = !!query && !row.dataset.searchText?.includes(query);
                if (!row.hidden) matched++;
            }
            const hasVisibleRow = (section) =>
                [...section.querySelectorAll('.cyb-mod-row')].some((row) => !row.hidden);
            externalGroup.hidden = !!query && !hasVisibleRow(externalSection);
            disabledGroup.hidden = !!query && !hasVisibleRow(disabledSection);
            const coreHasMatch = hasVisibleRow(coreSection);
            coreDetails.hidden = !!query && !coreHasMatch;
            coreDetails.open = query
                ? coreHasMatch
                : rootState?.moduleCoreExpanded === true;
            searchEmpty.hidden = !query || matched > 0;
        };
        filterInput.addEventListener('input', applyFilter);
        filterInput.addEventListener('keydown', (event) => {
            event.stopPropagation();
            if (event.key !== 'Escape' || !filterInput.value) return;
            filterInput.value = '';
            applyFilter();
        });
        applyFilter();

        const hint = document.createElement('div');
        hint.className = 'cyb-hint';
        hint.textContent =
            `${rows.length} total · drag a row into the space to inspect it as an object.`;
        pane.appendChild(hint);
    }

    // One page opens straight into Help; several are offered in a menu so a
    // module with a multi-page manual does not pick for the reader. core.ui is
    // resolved per click rather than captured: a page can be unregistered (or
    // core.ui reloaded) between this pane's render and the click.
    _openModuleManual(pages, btn) {
        const open = (page) => {
            const api = this.grid.modules.get('core.ui')?.api;
            if (!api?.openHelpPage?.(page.id)) {
                this._notify(`“${page.title}” is no longer registered`);
            }
        };
        if (pages.length === 1) {
            open(pages[0]);
            return;
        }
        const rect = btn.getBoundingClientRect();
        this.grid.modules.get('core.ui')?.api?.showContextMenu?.(
            rect.left,
            rect.bottom + 4,
            pages.slice(0, 12).map((page) => ({
                label: `Help page: ${page.title}`,
                icon: page.icon || 'grid:book',
                action: () => open(page)
            }))
        );
    }

    // Manual pages grouped by the module that registered them. Built-in pages
    // (owner core.ui) are the whole manual and already have the H key, so the
    // core.ui row does not sprout a button for all of them.
    _helpPagesByOwner() {
        const pages = this.grid.modules.get('core.ui')?.api?.listHelpPages?.() || [];
        const byOwner = new Map();
        for (const page of pages) {
            if (!page.owner || page.owner === 'core.ui') continue;
            // An unlisted page is a linked subpage, not an entry point.
            if (page.listed === false) continue;
            if (!byOwner.has(page.owner)) byOwner.set(page.owner, []);
            byOwner.get(page.owner).push(page);
        }
        return byOwner;
    }

    // Launcher actions grouped by the module that registered them (an action
    // only ever appears on its owner's row). The registry sorts primary
    // first, so index 0 of a module's list is its headline "open the main
    // window" entry.
    _moduleActionsByOwner() {
        const actions = this.grid.modules.get('core.ui')?.api?.listModuleActions?.() || [];
        const byOwner = new Map();
        for (const action of actions) {
            if (!action.owner) continue;
            if (!byOwner.has(action.owner)) byOwner.set(action.owner, []);
            byOwner.get(action.owner).push(action);
        }
        return byOwner;
    }

    // Runs through the live registry rather than a captured closure: core.ui
    // may have reloaded since this row rendered, and the registry itself
    // refuses an action whose owner is no longer ACTIVE. The paused case is
    // told apart first — a menu opened just before a disable elsewhere should
    // say "paused", not claim the action is gone.
    _runModuleAction(action) {
        const state = this.grid.modules.getState?.(action.owner);
        if (state !== undefined && state !== 'active') {
            this._notify(`${action.owner} is paused — enable it to use “${action.label}”`);
            return;
        }
        const api = this.grid.modules.get('core.ui')?.api;
        if (!api?.runModuleAction?.(action.id)) {
            this._notify(`“${action.label}” is no longer available`);
        }
    }

    _sectionEmpty(text) {
        const el = document.createElement('div');
        el.className = 'cyb-mod-empty';
        el.textContent = text;
        return el;
    }

    _installedIds() {
        return (this.grid.modules.getInstalled?.() || []).map((entry) => entry.id);
    }

    _moveInstalledToEnd(id) {
        const all = this._installedIds();
        if (!all.includes(id)) return;
        const ids = all.filter((other) => other !== id);
        ids.push(id);
        this._moduleOp(() => this.grid.modules.setInstalledOrder(ids));
    }

    _moveInstalledNextTo(id, targetId, after) {
        const all = this._installedIds();
        if (!all.includes(id) || !all.includes(targetId) || id === targetId) return;
        const ids = all.filter((other) => other !== id);
        ids.splice(ids.indexOf(targetId) + (after ? 1 : 0), 0, id);
        this._moduleOp(() => this.grid.modules.setInstalledOrder(ids));
    }

    _clearModDropIndicators() {
        for (const el of document.querySelectorAll('.cyb-drop-before, .cyb-drop-after')) {
            el.classList.remove('cyb-drop-before', 'cyb-drop-after');
            delete el.dataset.dropPosition;
        }
    }

    // The enabled-externals background accepts a disabled row (enable it)
    // or an orderable row (move it to the end of the load order). Drops on
    // the rows themselves are handled by the rows (reorder targets).
    _makeEnabledDropTarget(section) {
        const accepts = (drag) => !!drag &&
            (drag.fromDisabled || (drag.orderable && !drag.isCore));
        // Only yield to rows that actually handle drops themselves —
        // non-orderable rows fall through to the section behavior instead
        // of becoming dead-zones with a valid-drop cursor.
        section.addEventListener('dragover', (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            if (e.target?.closest?.('.cyb-mod-row-orderable')) return;
            if (!accepts(this._modDrag)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            section.classList.add('cyb-mod-drop-hover');
        });
        section.addEventListener('dragleave', (e) => {
            if (e.relatedTarget && section.contains(e.relatedTarget)) return;
            section.classList.remove('cyb-mod-drop-hover');
        });
        section.addEventListener('drop', (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            if (e.target?.closest?.('.cyb-mod-row-orderable')) return;
            const drag = this._modDrag;
            if (!accepts(drag)) return;
            e.preventDefault();
            e.stopPropagation();
            section.classList.remove('cyb-mod-drop-hover');
            if (drag.fromDisabled) {
                this._moduleOp(() => this.grid.modules.enableInstalled(drag.id));
            } else {
                this._moveInstalledToEnd(drag.id);
            }
        });
    }

    // The disabled section accepts any enabled, non-essential row — drops
    // directly on its rows included (they are not reorder targets).
    _makeDisabledDropTarget(section) {
        const accepts = (drag) => !!drag && !drag.fromDisabled && !drag.isEssential;
        section.addEventListener('dragover', (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            if (!accepts(this._modDrag)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            section.classList.add('cyb-mod-drop-hover');
        });
        section.addEventListener('dragleave', (e) => {
            if (e.relatedTarget && section.contains(e.relatedTarget)) return;
            section.classList.remove('cyb-mod-drop-hover');
        });
        section.addEventListener('drop', (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            const drag = this._modDrag;
            if (!accepts(drag)) return;
            e.preventDefault();
            e.stopPropagation();
            section.classList.remove('cyb-mod-drop-hover');
            this._moduleOp(async () => {
                await this.grid.modules.setEnabled(drag.id, false, { persist: true });
                this._notify(`${drag.id} disabled — ${drag.isCore
                    ? 'loads paused at the next launch'
                    : 'skipped at the next launch'}`);
            });
        });
    }

    async _reviewSandboxPermissions(row) {
        const before = this.grid.modules.getSandboxPermissions?.(row.id);
        if (!before) return;
        if (!before.granted) {
            this._notify('No saved grant for this source. Reload the module to review permissions.', 4000);
            return;
        }
        const granted = new Set(before.grantedPermissions || []);
        const choices = before.permissions.map((permission) => ({
            id: permission,
            label: `${permission} — ${SANDBOX_PERMISSION_LABELS[permission] || permission}`,
            checked: granted.has(permission)
        }));
        const warning = before.permissions.includes('files.read') && before.permissions.includes('network')
            ? '\nIf both files.read and network are allowed, the module can send selected file text to an approved HTTPS destination.' : '';
        const resourceBoundary = before.limits?.processIsolated === true
            ? `Electron runs this module in a verified separate renderer process. It stops a runner after a sampled working set over ${Math.round(before.limits.sampledWorkingSetKiB / 1024)} MiB or sustained CPU over ${before.limits.sampledCpuCorePercent}% of one core. Sampling is not a hard resource cap.`
            : 'This runtime has a Worker heartbeat but no per-module CPU or memory cap.';
        const selected = await this.grid.modules.get('core.ui')?.api?.confirm?.({
            title: `Sandbox permissions: ${row.id}`,
            message: `Choose the permissions to allow for this exact module source.\nHTTPS destinations (when network is allowed): ${before.networkOrigins.join(', ') || 'none'}${warning}\nStatus: ${before.status || 'not running'}${before.reason ? '\n' + before.reason : ''}\n\nSaving a change stops the module. Reload it to use the new selection. ${resourceBoundary}`,
            choices,
            confirmLabel: 'Save permissions', cancelLabel: 'Cancel',
            signal: this._confirmationLifetime.signal
        });
        if (!Array.isArray(selected)) return;
        const current = this.grid.modules.getSandboxPermissions?.(row.id);
        if (!current || current.fingerprint !== before.fingerprint ||
            current.revision !== before.revision) {
            this._notify('Sandbox grant changed. Reopen permissions.', 4000);
            return;
        }
        await this._moduleOp(() => this.grid.modules.setSandboxPermissions(row.id, selected, {
            expectedKey: before.fingerprint, expectedRevision: before.revision
        }));
    }

    async _revokeSandboxPermissions(row) {
        const before = this.grid.modules.getSandboxPermissions?.(row.id);
        if (!before?.granted) return;
        const approved = await this.grid.modules.get('core.ui')?.api?.confirm?.({
            title: `Revoke sandbox access: ${row.id}`,
            message: 'Revoke this exact-source grant and stop the module now? Reloading will require a new permission review.',
            confirmLabel: 'Revoke access', cancelLabel: 'Keep access',
            signal: this._confirmationLifetime.signal
        });
        if (!approved) return;
        const current = this.grid.modules.getSandboxPermissions?.(row.id);
        if (!current || current.fingerprint !== before.fingerprint ||
            current.revision !== before.revision) return;
        await this._moduleOp(() => this.grid.modules.revokeSandboxPermissions(row.id));
    }

    _confirmSafeMode(btn) {
        const externals = this._moduleRows().filter((row) => !row.isCore);
        const rect = btn.getBoundingClientRect();
        this.grid.modules.get('core.ui')?.api?.showContextMenu?.(rect.left, rect.bottom + 4, [
            {
                label: `Safe mode: disable all ${externals.length} external module${externals.length === 1 ? '' : 's'}, run core only`,
                icon: 'grid:warning',
                action: () => this._moduleOp(async () => {
                    const result = await this.grid.modules.enterSafeMode();
                    if (result.alreadyRunning) {
                        this._notify('Safe mode is already in progress');
                        return;
                    }
                    const failed = result.failures?.length
                        ? ` (${result.failures.length} failed to unload — see console)`
                        : '';
                    this._notify(
                        `Safe mode: ${result.unloaded.length} unloaded, ` +
                        `${result.disabledPersisted.length} skipped at next launch, ` +
                        `${result.reenabled.length} core re-enabled${failed}`, 5000);
                })
            }
        ]);
    }

    _buildModuleRow(row, options = {}) {
        const el = document.createElement('div');
        el.className = 'cyb-mod-row';
        el.draggable = true;
        el.dataset.moduleId = row.id;
        el.dataset.searchText = [
            row.id,
            row.manifest?.name,
            row.manifest?.version,
            row.source,
            row.state,
            ...(options.moduleActions || []).map((action) => action.label)
        ].filter(Boolean).join(' ').toLowerCase();

        el.addEventListener('dragstart', (e) => {
            // Sweep any stale drag record (a source destroyed mid-drag never
            // fires dragend) before starting a new one.
            this._onDocDragEnd?.();
            e.dataTransfer.setData(MODULE_MIME, JSON.stringify({
                moduleId: row.id,
                moduleType: row.isCore ? 'core' : 'user',
                source: row.source,
                version: row.manifest?.version || null,
                integrity: row.integrity || null,
                artifact: row.artifact || null
            }));
            // copyMove: copy for world chip drops, move for the internal
            // section/reorder targets ('copy' alone makes Chromium treat a
            // 'move' drop target as invalid and never fire its drop).
            e.dataTransfer.effectAllowed = 'copyMove';
            this._modDrag = {
                id: row.id,
                isCore: row.isCore,
                isEssential: ESSENTIAL_MODULES.includes(row.id),
                fromDisabled: options.section === 'disabled',
                orderable: !!options.orderable,
                installed: !!row.installed,
                sourceEl: el
            };
            // Class change in place — re-rendering here would remove the
            // dragged node and cancel the drag.
            el.classList.add('cyb-mod-drag-source');
        });

        if (options.orderable) {
            // Marks the row as a drop-handling target: the section
            // background only yields to rows carrying this class, so
            // non-orderable rows are not silent dead-zones.
            el.classList.add('cyb-mod-row-orderable');
            // The row doubles as a reorder target (midpoint decides
            // before/after); a drag from the Disabled section dropped on a
            // row simply enables it.
            el.addEventListener('dragover', (e) => {
                if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
                const drag = this._modDrag;
                if (!drag || drag.id === row.id) return;
                const reorder = drag.orderable && !drag.fromDisabled;
                if (!reorder && !drag.fromDisabled) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'move';
                if (reorder) {
                    const rect = el.getBoundingClientRect();
                    const after = e.clientY >= rect.top + rect.height / 2;
                    this._clearModDropIndicators();
                    el.classList.add(after ? 'cyb-drop-after' : 'cyb-drop-before');
                    el.dataset.dropPosition = after ? 'after' : 'before';
                }
            });
            el.addEventListener('dragleave', (e) => {
                if (e.relatedTarget && el.contains(e.relatedTarget)) return;
                el.classList.remove('cyb-drop-before', 'cyb-drop-after');
                delete el.dataset.dropPosition;
            });
            el.addEventListener('drop', (e) => {
                if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
                const drag = this._modDrag;
                if (!drag || drag.id === row.id) return;
                e.preventDefault();
                e.stopPropagation();
                if (drag.fromDisabled) {
                    this._moduleOp(() => this.grid.modules.enableInstalled(drag.id));
                } else if (drag.orderable) {
                    const after = el.dataset.dropPosition === 'after';
                    this._moveInstalledNextTo(drag.id, row.id, after);
                }
                this._clearModDropIndicators();
            });
        }

        const meta = MODULE_STATE_META[row.state] || MODULE_STATE_META.missing;
        const dot = document.createElement('span');
        dot.className = 'cyb-mod-dot';
        dot.style.background = meta.color;
        dot.title = meta.label;
        const spaceUsage = this.grid.modules.getSpaceModuleUsage?.(row.id);
        if (spaceUsage) {
            dot.classList.add('cyb-mod-dot-space-required');
            dot.title = `${meta.label} — required by the current space`;
            dot.setAttribute('aria-label', dot.title);
        }

        const main = document.createElement('div');
        main.className = 'cyb-mod-main';

        const nameLine = document.createElement('div');
        nameLine.className = 'cyb-mod-name';
        nameLine.textContent = row.id;
        nameLine.title = row.source ? `${row.id} — ${row.source}` : row.id;
        if (spaceUsage) {
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge cyb-mod-badge-warn cyb-mod-badge-space-required';
            badge.textContent = 'space required';
            badge.title = 'Required by the current space. Disabling this module may break space features.';
            nameLine.appendChild(badge);
        }

        if (row.isCore) {
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge cyb-mod-badge-core';
            badge.textContent = '⬢ core';
            badge.title = 'Built-in core module';
            nameLine.appendChild(badge);
        } else {
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge';
            badge.textContent = row.installed ? 'installed' : 'ext';
            badge.title = row.source || 'External module';
            nameLine.appendChild(badge);
        }
        const modeBadge = document.createElement('span');
        modeBadge.className = 'cyb-mod-badge';
        const actualMode = this.grid.modules.getExecutionMode?.(row.id);
        const runtimeStatus = this.grid.modules.getExecutionStatus?.(row.id);
        modeBadge.textContent = actualMode ? actualMode + (runtimeStatus ? ` · ${runtimeStatus}` : '') : 'not running';
        modeBadge.title = 'Execution runtime of the loaded instance; risk scan labels are advisory.';
        nameLine.appendChild(modeBadge);
        if (row.manifest?.version) {
            const version = document.createElement('span');
            version.className = 'cyb-mod-version';
            version.textContent = `v${row.manifest.version}`;
            nameLine.appendChild(version);
        }
        if (row.state === 'active' && row.disabledPersistent) {
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge cyb-mod-badge-warn';
            badge.textContent = 'off at launch';
            badge.title = 'Running now, but flagged disabled — it will not load at the next launch. Enable it to clear the flag.';
            nameLine.appendChild(badge);
        }
        if (options.violations?.length) {
            const severe = options.violations.some(
                (violation) => violation.kind === 'missing-dependency');
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge ' +
                (severe ? 'cyb-mod-badge-error' : 'cyb-mod-badge-warn');
            badge.textContent = '⚠ order';
            badge.title = options.violations.map((violation) => violation.message).join('\n');
            nameLine.appendChild(badge);
        }
        // Risk-scan badge from the module manager's last scan of this id
        // (install, boot, or reload). Advisory, like the review popup;
        // info-only results stay off the row so a docs link in a benign
        // module does not read as a warning.
        const scanFindings = options.scan?.findings;
        if (scanFindings?.some((finding) => finding.severity !== 'info')) {
            const high = scanFindings.filter(
                (finding) => finding.severity === 'high').length;
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge cyb-mod-badge-scan ' +
                (high ? 'cyb-mod-badge-error' : 'cyb-mod-badge-warn');
            badge.textContent = high
                ? `⚠ ${high} high-risk`
                : '⚠ scan';
            badge.title = scanFindings
                .map((finding) => `[${finding.severity}] ${finding.message}`)
                .join('\n');
            nameLine.appendChild(badge);
        }
        // A manual rescan of a loaded URL describes what that URL would load
        // next, not necessarily the bytes running now. Show it separately so
        // it can never clear or rewrite the live module's risk badge.
        const sourceScanFindings = options.sourceScan?.findings;
        if (sourceScanFindings?.some((finding) => finding.severity !== 'info')) {
            const high = sourceScanFindings.filter(
                (finding) => finding.severity === 'high').length;
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge cyb-mod-badge-scan ' +
                'cyb-mod-badge-source-scan ' +
                (high ? 'cyb-mod-badge-error' : 'cyb-mod-badge-warn');
            badge.textContent = high
                ? `⚠ source: ${high} high-risk`
                : '⚠ source scan';
            badge.title =
                'Latest installed URL source rescan (may differ from the module running now):\n' +
                sourceScanFindings
                    .map((finding) => `[${finding.severity}] ${finding.message}`)
                    .join('\n');
            nameLine.appendChild(badge);
        }

        const sub = document.createElement('div');
        sub.className = 'cyb-mod-sub';
        const error = this._moduleErrors.get(row.id);
        if (error) {
            sub.textContent = `⚠ ${error}`;
            sub.classList.add('cyb-mod-error');
            sub.title = error;
        } else if (row.state === 'disabled') {
            // Same section, different durability — say which one this is.
            // (A disabled core module still loads at boot, just paused;
            // only externals are skipped outright.)
            sub.textContent = row.disabledPersistent
                ? (row.isCore
                    ? 'disabled — paused at next launch'
                    : 'disabled — skipped at next launch')
                : 'paused (this session only)';
        } else if (!row.state && row.disabledPersistent) {
            sub.textContent = 'disabled — not loaded';
        } else {
            sub.textContent = meta.label;
        }

        main.append(nameLine, sub);

        const actions = document.createElement('div');
        actions.className = 'cyb-mod-actions';
        const update = row.installed && this._moduleHub?.updateFor(row.id);
        const reviewUpdate = async () => {
            try { await this._moduleHub.reviewUpdate(row.id); }
            catch (error) { this._notify(`Update review failed: ${error.message}`, 5000); }
        };
        if (update) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'cyb-btn cyb-mod-update';
            button.textContent = `Update to v${update.version}`;
            button.title = `Review update from ${update.resolved.url}`;
            button.onclick = () => void reviewUpdate();
            actions.appendChild(button);
        }

        // Both entry points use this one inventory of actions. Keep runtime
        // and persistence operations here so the compact row loses nothing.
        const items = [];
        const add = (label, icon, action) => items.push({ label, icon, action });
        if (update) add(`Review update to v${update.version}`, 'grid:refresh', () => void reviewUpdate());
        const section = () => {
            if (items.length && !items.at(-1).separator) items.push({ separator: true });
        };
        const sandboxPermissions = this.grid.modules.getSandboxPermissions?.(row.id);
        if (actualMode === 'sandbox-v1' || sandboxPermissions) {
            add('Sandbox permissions…', 'grid:settings', () => this._reviewSandboxPermissions(row));
            if (sandboxPermissions?.granted) {
                add('Revoke all sandbox access…', 'grid:warning', () => this._revokeSandboxPermissions(row));
            }
        }
        const rowActions = row.state === 'active' ? (options.moduleActions || []) : [];
        for (const action of rowActions) {
            add(action.label, action.icon, () => this._runModuleAction(action));
        }
        const helpPages = options.helpPages || [];
        if (helpPages.length) {
            section();
            for (const page of helpPages) {
                add(`Help page: ${page.title}`, page.icon || 'grid:book',
                    () => this._openModuleManual([page], el));
            }
        }
        section();
        const isEssential = ESSENTIAL_MODULES.includes(row.id);
        if (row.state === 'active' || row.state === 'disabled') {
            if (row.state === 'active') {
                if (row.disabledPersistent) {
                    add(spaceUsage ? 'Keep enabled outside this space' : 'Keep at launch (clear the disable flag)',
                        'grid:play', () => this._moduleOp(() =>
                            this.grid.modules.setEnabled(row.id, true, { persist: true })));
                }
                add(isEssential
                    ? 'Pause until restart (essential — cannot be disabled persistently)'
                    : row.isCore ? 'Disable (loads paused at the next launch)'
                        : 'Disable (skipped at the next launch)',
                'grid:pause', () => this._moduleOp(() => isEssential
                    ? this.grid.modules.setEnabled(row.id, false)
                    : this.grid.modules.setEnabled(row.id, false, { persist: true })));
            } else {
                add('Enable', 'grid:play', () => this._moduleOp(() => this.grid.modules.enableInstalled(row.id)));
            }
            add('Reload (hot swap)', 'grid:refresh', () => this._moduleOp(async () => {
                if (row.installKind === 'code' && row.code) {
                    await this.grid.modules.reloadFromCode(row.code, {
                        id: row.id, integrity: row.integrity, externalOnly: true
                    });
                } else {
                    await this.grid.modules.reloadModule(row.id);
                }
                // Reloading a temporary space module is not a personal keep
                // choice. Preserve its disabled-at-launch flag.
                if (row.disabledPersistent && !spaceUsage) {
                    await this.grid.modules.setEnabled(row.id, true, { persist: true });
                }
            }));
        } else if (!row.state && row.installed && (
            (row.installKind === 'code' && row.code) || (row.installKind !== 'code' && row.source)
        )) {
            add(row.disabledPersistent ? 'Enable and load now' : 'Load now', 'grid:play',
                () => this._moduleOp(() => this.grid.modules.enableInstalled(row.id)));
        }
        if (!row.isCore) {
            if (row.installed && (row.state === 'active' || row.state === 'disabled')) {
                add('Stop now (keep installed)', 'grid:stop',
                    () => this._moduleOp(() => this.grid.modules.unloadModule(row.id)));
            }
            section();
            if (row.installed) add('Rescan source', 'grid:search', () => void this._rescanModule(row));
            if (this._canExportModuleRow(row)) {
                const exact = row.installKind === 'code' || /^[a-f0-9]{64}$/.test(row.artifact?.hash || '');
                add(exact ? 'Download exact pinned JavaScript' : 'Fetch and download current JavaScript',
                    'grid:download', () => this._downloadModuleRow(row, { descriptor: false }));
                add(exact ? 'Download portable pinned descriptor' : 'Fetch current source into a portable descriptor',
                    'grid:download', () => this._downloadModuleRow(row, { descriptor: true }));
            }
            section();
            add(`Clear related data for ${row.id}…`, 'grid:clean', () => void this._clearModuleData(row));
            add(row.installed ? `Uninstall ${row.id}…` : `Unload ${row.id}…`, 'grid:delete', () => {
                // Retain the existing second-step confirmation for removal.
                const rect = menuButton.getBoundingClientRect();
                this.grid.modules.get('core.ui')?.api?.showContextMenu?.(rect.left, rect.bottom + 4, [{
                    label: row.installed ? `Uninstall ${row.id}` : `Unload ${row.id}`,
                    icon: 'grid:warning',
                    action: () => this._moduleOp(() => row.installed
                        ? this.grid.modules.uninstall(row.id) : this.grid.modules.unloadModule(row.id))
                }]);
            });
        }
        const showMenu = (x, y) => this.grid.modules.get('core.ui')?.api?.showContextMenu?.(
            x, y, [{ header: row.id }, ...items]);
        const menuButton = document.createElement('button');
        menuButton.type = 'button';
        menuButton.className = 'cyb-btn cyb-btn-icon cyb-mod-menu';
        setGridIcon(menuButton, 'more', { size: 17 });
        menuButton.title = `Module actions for ${row.id}`;
        menuButton.setAttribute('aria-label', menuButton.title);
        menuButton.setAttribute('aria-haspopup', 'menu');
        menuButton.onclick = (event) => {
            event.stopPropagation();
            const rect = menuButton.getBoundingClientRect();
            showMenu(rect.left, rect.bottom + 4);
        };
        actions.appendChild(menuButton);
        el.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            event.stopPropagation();
            showMenu(event.clientX, event.clientY);
        });

        if (options.orderable) {
            // Focusable handle: the keyboard path for reordering (also the
            // only path in a placed window whose list cannot auto-scroll
            // mid-drag).
            const handle = document.createElement('button');
            handle.type = 'button';
            handle.className = 'cyb-mod-handle';
            setGridIcon(handle, 'menu', { size: 16 });
            handle.title = 'Load order: drag the row, or focus this and use Arrow Up/Down';
            handle.setAttribute('aria-label', `Load order for ${row.id}`);
            handle.addEventListener('keydown', (e) => {
                if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
                e.preventDefault();
                e.stopPropagation();
                // Move relative to the VISIBLE neighbor — swapping raw
                // installed-array indices would trade places with hidden
                // disabled entries and look like a dead keypress.
                const visible = typeof options.orderableIds === 'function'
                    ? options.orderableIds()
                    : (options.orderableIds || []);
                const index = visible.indexOf(row.id);
                const neighbor = e.key === 'ArrowUp'
                    ? visible[index - 1] : visible[index + 1];
                if (index === -1 || !neighbor) return;
                this._focusHandle = { id: row.id, root: options.root || null };
                this._moveInstalledNextTo(row.id, neighbor, e.key === 'ArrowDown');
            });
            if (this._focusHandle?.id === row.id &&
                (!this._focusHandle.root || !options.root ||
                    this._focusHandle.root === options.root)) {
                this._focusHandle = null;
                queueMicrotask(() => handle.focus());
            }
            el.append(handle, dot, main, actions);
        } else {
            el.append(dot, main, actions);
        }
        return el;
    }

    async _rescanModule(row) {
        await this._moduleOp(async () => {
            const result = await this.grid.modules.rescanInstalled(row.id);
            if (this._destroyed) return;
            const separateFromRuntime = row.installKind === 'url' &&
                (row.state === 'active' || row.state === 'disabled');
            if (typeof result.source !== 'string') {
                throw new Error(`Rescan of '${row.id}' returned no source preview`);
            }
            const integrity = await computeCodeIntegrity(result.source);
            if (this._destroyed) return;
            this._openModuleScanPopup(Object.freeze({
                moduleId: row.id,
                origin: row.source || 'installed source',
                integrity,
                source: result.source,
                scan: result.findings,
                note: separateFromRuntime
                    ? 'This URL is already running. The preview shows what the installed URL serves now; it may differ from the JavaScript currently in memory.'
                    : 'The preview shows the installed bytes that were scanned. Runtime state was not changed.'
            }));
            this._notify(`${row.id} ${separateFromRuntime
                ? 'installed URL rescan complete'
                : 'rescan complete'} — ${summarizeScanFindings(result.findings)}` +
                (separateFromRuntime ? '; running-module scan unchanged' : ''), 4000);
        });
    }

    async _clearModuleData(row) {
        const message =
            `Clear all data ${row.id} registered for this profile?\n\n` +
            'This keeps the module installed, but resets its saved settings, ' +
            'threads, workspaces, and other custom data. This cannot be undone.';
        if (!await this.grid.modules.get('core.ui')?.api?.confirm?.({
            title: 'Clear module data?', message, confirmLabel: 'Clear data',
            signal: this._confirmationLifetime.signal
        }) || this._destroyed) return;
        await this._moduleOp(async () => {
            const result = await this.grid.modules.clearRelatedData(row.id);
            const cleared = result.localDataCleared || result.custom;
            this._notify(
                cleared
                    ? `${row.id} related data cleared`
                    : `${row.id} had no registered data for this profile`,
                4000
            );
        });
    }

    async _resolveModuleExport(row) {
        let source;
        let sourceUrl = null;
        if (row.installKind === 'code' && typeof row.code === 'string') {
            source = row.code;
            const integrity = await computeCodeIntegrity(source);
            if (row.integrity && integrity !== row.integrity) {
                throw new Error(
                    `Pinned source integrity mismatch for ${row.id}; export was cancelled`
                );
            }
            return {
                id: row.id,
                source,
                integrity,
                name: row.manifest?.name || null,
                sourceUrl
            };
        }

        if (/^[a-f0-9]{64}$/.test(row.artifact?.hash || '')) {
            const blob = await this.grid.modules.get('core.files')?.api
                ?.ensureBlob?.(null, row.artifact);
            if (!blob) {
                throw new Error(`Portable source bytes are unavailable for ${row.id}`);
            }
            if (blob.size > MAX_MODULE_SOURCE_BYTES) {
                throw new Error(
                    `Pinned source for ${row.id} is too large to export (maximum 1 MiB)`
                );
            }
            source = await blob.text();
            const integrity = await computeCodeIntegrity(source);
            const expected = row.integrity || row.artifact.integrity ||
                `sha256-${row.artifact.hash}`;
            if (expected && integrity !== expected) {
                throw new Error(
                    `Portable source integrity mismatch for ${row.id}; export was cancelled`
                );
            }
            return {
                id: row.id,
                source,
                integrity,
                name: row.manifest?.name || null,
                sourceUrl
            };
        }

        if (typeof row.source !== 'string' || !row.source ||
            row.source.startsWith('pinned:')) {
            throw new Error(`No exportable source is available for ${row.id}`);
        }
        sourceUrl = row.source;
        let response;
        try {
            response = await fetch(sourceUrl, { cache: 'no-store' });
        } catch (error) {
            throw new Error(`Could not fetch current source for ${row.id}: ${error.message}`);
        }
        if (!response.ok) {
            throw new Error(
                `Could not fetch current source for ${row.id}: HTTP ${response.status}`
            );
        }
        source = await readBoundedResponseText(
            response,
            MAX_MODULE_SOURCE_BYTES,
            `Current source for ${row.id} is too large to export (maximum 1 MiB)`
        );
        // URL installs may derive their id from a filename and omit a
        // manifest. If they do declare one, do not label different current
        // bytes as the installed row.
        try {
            const declaredId = extractExternalManifestId(source);
            if (declaredId !== row.id) {
                throw new Error(
                    `Fetched source declares '${declaredId}', not '${row.id}'`
                );
            }
        } catch (error) {
            // URL installs are allowed to derive their id from the filename,
            // so an absent or non-literal authored id is not an export error.
            // A literal-but-invalid/core id still fails closed.
            const mayDeriveFromUrl = [
                'Module source must export',
                'Module manifest must declare',
                'Module manifest.id must be'
            ].some((prefix) => error.message.startsWith(prefix));
            if (!mayDeriveFromUrl) throw error;
        }
        return {
            id: row.id,
            source,
            integrity: await computeCodeIntegrity(source),
            name: row.manifest?.name || null,
            sourceUrl
        };
    }

    _canExportModuleRow(row) {
        if (row?.installKind === 'code') return typeof row.code === 'string';
        if (/^[a-f0-9]{64}$/.test(row?.artifact?.hash || '')) return true;
        return typeof row?.source === 'string' && !!row.source &&
            !row.source.startsWith('pinned:');
    }

    _moduleExportFilename(id, suffix) {
        const safe = String(id || 'grid-module')
            .replace(/[^A-Za-z0-9._-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'grid-module';
        return `${safe}${suffix}`;
    }

    _downloadText(text, filename, type) {
        const blob = new Blob([text], { type });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.hidden = true;
        document.body.appendChild(anchor);
        try {
            anchor.click();
        } finally {
            anchor.remove();
            URL.revokeObjectURL(url);
        }
    }

    async _exportModuleRow(row, { descriptor = false } = {}) {
        const resolved = await this._resolveModuleExport(row);
        if (descriptor) {
            const portable = createGridModuleDescriptor(resolved);
            const text = `${JSON.stringify(portable, null, 2)}\n`;
            const filename = this._moduleExportFilename(
                resolved.id,
                '.grid-module.json'
            );
            this._downloadText(text, filename, 'application/json');
            return { filename, text, resolved };
        }
        const filename = this._moduleExportFilename(resolved.id, '.js');
        this._downloadText(resolved.source, filename, 'text/javascript');
        return { filename, text: resolved.source, resolved };
    }

    _downloadModuleRow(row, options) {
        void this._exportModuleRow(row, options).then(({ filename }) => {
            this._notify(`Downloaded ${filename}`, 3000);
        }).catch((error) => {
            this._notify(`Export failed: ${error.message}`, 5000);
        });
    }

    _showModuleExportMenu(row, button) {
        const ui = this.grid.modules.get('core.ui')?.api;
        const rect = button.getBoundingClientRect();
        if (!ui?.showContextMenu) {
            this._downloadModuleRow(row, { descriptor: false });
            return;
        }
        const pinned = row.installKind === 'code' ||
            /^[a-f0-9]{64}$/.test(row.artifact?.hash || '');
        ui.showContextMenu(rect.left, rect.bottom + 4, [
            {
                label: pinned
                    ? 'Download exact pinned JavaScript'
                    : 'Fetch and download current JavaScript',
                icon: 'JS',
                action: () => this._downloadModuleRow(row, { descriptor: false })
            },
            {
                label: pinned
                    ? 'Download portable pinned descriptor'
                    : 'Fetch current source into a portable descriptor',
                icon: '{}',
                action: () => this._downloadModuleRow(row, { descriptor: true })
            }
        ]);
    }

    // Run a module lifecycle op; errors (dependents, fetch failures) go to
    // a notification. Bus events refresh the rows either way.
    async _moduleOp(fn) {
        try {
            await fn();
        } catch (e) {
            if (!this._destroyed) this._notify(e?.message || String(e), 4000);
        }
        if (!this._destroyed) this._refreshAll();
    }

    _notify(text, duration = 2500) {
        this.grid.modules.get('core.ui')?.api?.showNotification?.(text, duration);
    }

    // --- Module chips: drag out / drag in ---

    // Module chips dragged out of the Cyberdeck materialize in front of the
    // user, matching files and inventory objects.
    _dropPosition(_clientX, _clientY) {
        const scene = this.grid.modules.get('core.scene');
        const placement = scene?.api?.getPlacementPose?.({ distance: 3, minY: 0.6 });
        if (placement?.position) return { ...placement.position };
        if (scene?.camera) {
            const dir = scene.camera.getWorldDirection(
                scene.camera.position.clone().set(0, 0, 0));
            const p = scene.camera.position.clone().addScaledVector(dir, 3);
            return { x: p.x, y: Math.max(0.6, p.y), z: p.z };
        }
        return { x: 0, y: 0.6, z: -3 };
    }

    async _prepareModuleArtifactForCurrentSpace(payload) {
        const files = this.grid.modules.get('core.files')?.api;
        let artifact = payload?.artifact && typeof payload.artifact === 'object'
            ? JSON.parse(JSON.stringify(payload.artifact))
            : null;
        const row = this._moduleRows().find((candidate) =>
            candidate.id === payload?.moduleId);
        const declaredPins = [
            payload?.integrity,
            row?.integrity,
            artifact?.integrity
        ].filter((value) => typeof value === 'string' && value);
        if (new Set(declaredPins).size > 1) {
            throw new Error(
                `Pinned source metadata disagrees for ${payload.moduleId}; placement was cancelled`
            );
        }
        const expected = declaredPins[0] || null;
        const artifactMatchesPin = artifact?.hash &&
            /^[a-f0-9]{64}$/.test(artifact.hash) &&
            (!expected || `sha256-${artifact.hash}` === expected);

        // Inactive profiles can leave a source artifact outside the active
        // profile's GC view. A pinned install still has the exact reviewed
        // bytes, so restore the content-addressed artifact before sharing the
        // chip instead of emitting a permanently remote placeholder.
        if (row?.installKind === 'code' && typeof row.code === 'string') {
            const integrity = await computeCodeIntegrity(row.code);
            if (expected && integrity !== expected) {
                throw new Error(
                    `Pinned source integrity mismatch for ${payload.moduleId}; placement was cancelled`
                );
            }
            const available = artifactMatchesPin &&
                await files?.hasBlobFor?.(artifact.hash);
            if (!available) {
                artifact = await this._storeImportedModuleArtifact({
                    moduleId: payload.moduleId,
                    source: row.code,
                    integrity,
                    origin: artifact?.origin || 'installed'
                });
            }
        } else if (artifact && !artifactMatchesPin) {
            throw new Error(
                `Portable source integrity mismatch for ${payload.moduleId}; placement was cancelled`
            );
        }

        if (artifact) {
            if (typeof files?.prepareManifestForCurrentSpace !== 'function') {
                throw new Error(
                    `File sharing is unavailable; ${payload.moduleId} was not placed`
                );
            }
            artifact = await files.prepareManifestForCurrentSpace(artifact);
        }
        return artifact;
    }

    async _dropModuleIntoWorld(e) {
        let payload = null;
        try {
            payload = JSON.parse(e.dataTransfer.getData(MODULE_MIME));
        } catch (err) { /* not ours */ }
        if (!payload?.moduleId) return;

        const permissions = this.grid.modules.get('core.permissions');
        const spaces = this.grid.modules.get('core.spaces');
        const visiting = spaces?.api?.getContext?.()?.type === 'visiting';
        if (!visiting && permissions?.api?.can &&
            !permissions.api.can('entity:spawn', { layerId: spaces?.api?.getActiveLayer?.() })) {
            this._notify('You cannot place objects here', 3000);
            return;
        }

        let artifact = null;
        try {
            artifact = await this._prepareModuleArtifactForCurrentSpace(payload);
        } catch (error) {
            this._notify(error.message || 'Could not prepare module source for this space', 5000);
            return;
        }

        const entities = this.grid.modules.get('core.entities');
        const entity = await entities?.api?.spawn?.('core:module', {
            position: this._dropPosition(e.clientX, e.clientY),
            moduleId: payload.moduleId,
            name: payload.moduleId,
            moduleType: payload.moduleType || 'user',
            source: payload.source || null,
            version: payload.version || null,
            ...(payload.integrity ? { integrity: payload.integrity } : {}),
            ...(artifact ? { artifact } : {})
        }, { userInitiated: true });
        if (entity) {
            spaces?.api?.commitEntityTransform?.(entity.id);
            // A placed chip is a world spawn like any other: undoable.
            this.grid.modules.get('core.ui')?.worldInteractions
                ?._pushSpawnUndo?.('place module chip', [entity]);
            this._notify(`Placed ${payload.moduleId} — double-click it to look inside`, 3000);
        }
    }

    // A world entity was dropped on the modules list: reclaim module chips
    // (the module itself is always listed — the chip is just its handle).
    _onChipDrop(e) {
        const entities = this.grid.modules.get('core.entities');
        const chips = (e.detail?.entityIds || [])
            .map((id) => entities?.api?.get?.(id))
            .filter((entity) => entity?.type === 'core:module');
        if (!chips.length) return; // leave the drop to the world

        e.preventDefault(); // consumed: WorldInteractions skips world placement
        // Canonical undo snapshots (WorldInteractions folds the full
        // transform into data and keeps stable ids): undo restores each
        // chip with its rotation/scale under its original id, so redo
        // removes exactly those — never a sibling chip that happens to
        // reference the same module.
        const world = this.grid.modules.get('core.ui')?.worldInteractions;
        const snapshots = chips
            .map((chip) => world?._serializeEntity?.(chip))
            .filter(Boolean);
        e.detail.respondWith?.((async () => {
            for (const chip of chips) {
                entities.api.remove(chip.id);
            }
            if (snapshots.length) {
                e.detail.registerUndo?.({
                    label: 'reclaim module chip',
                    undo: () => this.grid.modules.get('core.ui')
                        ?.worldInteractions?._respawnSnapshots?.(snapshots),
                    redo: () => {
                        const live = this.grid.modules.get('core.entities');
                        for (const snap of snapshots) {
                            live?.api?.remove?.(snap.id);
                        }
                    }
                });
            }
            this._notify(`Reclaimed ${chips.length} module chip${chips.length === 1 ? '' : 's'}`);
        })());
    }

    // A world file released on either the pane or its nested list is copied
    // into the review flow. The closest DOM target receives a non-bubbling
    // event, so both targets share this handler explicitly.
    _onModuleFileDrop(event) {
        if (event.defaultPrevented) return;
        const entities = this.grid.modules.get('core.entities');
        const entityIds = Array.from(event.detail?.entityIds || [])
            .filter((id) => entities?.api?.get?.(id)?.type === 'core:file');
        if (!entityIds.length) return;
        event.preventDefault();
        event.detail.preserveEntities?.(entityIds);
        event.detail.respondWith?.(
            this._stageGridModuleImport({ kind: 'world', entityIds })
        );
    }

    // --- Shared helpers ---

    _fieldRow(label) {
        const row = document.createElement('div');
        row.className = 'cyb-field';
        const labelEl = document.createElement('label');
        labelEl.className = 'cyb-label';
        labelEl.textContent = label;
        row.appendChild(labelEl);
        return row;
    }

    _readonlyField(label, value, { multiline = false } = {}) {
        const row = this._fieldRow(label);
        const el = document.createElement('div');
        el.className = 'cyb-value' + (multiline ? ' cyb-value-multiline' : '');
        el.textContent = value;
        row.appendChild(el);
        return row;
    }

    _availabilityLabel(availability) {
        return (AVAILABILITY[availability] || AVAILABILITY.online).label;
    }

    _formatWhen(timestamp) {
        try {
            return new Date(timestamp).toLocaleDateString(undefined, {
                year: 'numeric', month: 'short', day: 'numeric'
            });
        } catch (e) {
            return '';
        }
    }

    // Persist profile fields; the users module emits 'profile-updated',
    // which refreshes every open window and (via core.presence) pushes the
    // change into the live broadcast so peers see it immediately.
    _commit(fields) {
        this.grid.modules.get('core.users')?.api?.updateProfile?.(fields);
    }

    _injectStyles() {
        if (document.getElementById('cyberdeck-styles')) return;

        const style = document.createElement('style');
        style.id = 'cyberdeck-styles';
        style.textContent = `
            .cyb-root {
                display: flex;
                flex-direction: column;
                gap: 8px;
                height: 100%;
                font-family: 'Inter', system-ui, sans-serif;
            }

            /* Five tabs no longer fit the 340px minimum width, so the strip
               scrolls instead of clipping whichever one lands last. */
            .cyb-tabs {
                display: flex;
                gap: 4px;
                flex-shrink: 0;
                overflow-x: auto;
                scrollbar-width: thin;
                border-bottom: 1px solid rgba(255,255,255,0.1);
                padding: 10px 12px 6px;
            }
            .cyb-tabs::-webkit-scrollbar { height: 4px; }
            .cyb-tabs::-webkit-scrollbar-thumb { background: #555; border-radius: 2px; }
            .cyb-tab {
                appearance: none;
                border: 0;
                background: transparent;
                color: rgba(255,255,255,0.55);
                font-size: 12px;
                font-weight: 600;
                padding: 5px 9px;
                border-radius: 6px;
                cursor: pointer;
                user-select: none;
                flex: 0 0 auto;
                white-space: nowrap;
            }
            .cyb-tab:hover { background: rgba(255,255,255,0.08); color: #fff; }
            .cyb-tab.active {
                background: rgba(99,102,241,0.25);
                color: #c7d2fe;
            }

            .cyb-pane {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
                padding: 0 12px 10px;
            }
            .cyb-pane::-webkit-scrollbar { width: 5px; }
            .cyb-pane::-webkit-scrollbar-thumb { background: #555; border-radius: 3px; }
            .cyb-pane-modules {
                position: relative;
                display: flex;
                flex-direction: column;
                overflow: hidden;
                border-radius: 8px;
            }

            .cyb-header {
                display: flex;
                align-items: center;
                gap: 14px;
                padding: 6px 2px 12px 2px;
                border-bottom: 1px solid rgba(255,255,255,0.08);
                margin-bottom: 10px;
            }
            .cyb-avatar { flex-shrink: 0; }
            .cyb-header-id { min-width: 0; }
            .cyb-header-name {
                font-size: 16px;
                font-weight: 600;
                color: #fff;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .cyb-header-status {
                display: flex;
                align-items: center;
                gap: 6px;
                margin-top: 4px;
                font-size: 12px;
                color: rgba(255,255,255,0.6);
            }
            .cyb-status-dot {
                width: 8px;
                height: 8px;
                border-radius: 50%;
                flex-shrink: 0;
            }

            .cyb-avatar-tab-pane { padding-top: 12px; }
            .cyb-fields { display: flex; flex-direction: column; gap: 12px; }
            .cyb-field { display: flex; flex-direction: column; gap: 5px; }
            .cyb-label {
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 1px;
                color: rgba(255,255,255,0.4);
            }
            .cyb-value {
                font-size: 13px;
                color: rgba(255,255,255,0.85);
            }
            .cyb-value-multiline { white-space: pre-wrap; line-height: 1.5; }

            .cyb-input {
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 6px;
                color: #fff;
                font-size: 13px;
                font-family: inherit;
                padding: 6px 10px;
            }
            .cyb-input:focus {
                outline: none;
                border-color: rgba(99,102,241,0.6);
            }
            .cyb-input::placeholder { color: rgba(255,255,255,0.3); }
            .cyb-textarea { resize: vertical; min-height: 48px; }

            .cyb-identity {
                display: flex;
                align-items: center;
                gap: 8px;
            }
            .cyb-key {
                background: rgba(255,255,255,0.08);
                border-radius: 4px;
                padding: 3px 7px;
                font-size: 12px;
                color: rgba(255,255,255,0.75);
            }

            .cyb-btn {
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.15);
                color: rgba(255,255,255,0.75);
                border-radius: 6px;
                cursor: pointer;
                font-size: 12px;
                font-family: inherit;
                padding: 6px 12px;
            }
            .cyb-btn:hover:not(:disabled) {
                background: rgba(255,255,255,0.15);
                color: #fff;
            }
            .cyb-btn:disabled { opacity: 0.4; cursor: default; }
            .cyb-btn-small { padding: 3px 9px; flex-shrink: 0; }
            .cyb-btn-icon { padding: 3px 7px; font-size: 12px; line-height: 1.4; }
            .cyb-btn-primary {
                background: rgba(99,102,241,0.28);
                border-color: rgba(99,102,241,0.65);
                color: #e0e7ff;
            }

            .cyb-security {
                display: flex;
                flex-direction: column;
                gap: 8px;
                margin-top: 16px;
                padding: 12px;
                border: 1px solid rgba(99,102,241,0.28);
                border-radius: 9px;
                background: rgba(99,102,241,0.07);
            }
            .cyb-security-heading {
                color: #e0e7ff;
                font-size: 12px;
                font-weight: 700;
                letter-spacing: 0.08em;
                text-transform: uppercase;
            }
            .cyb-security-copy {
                color: rgba(255,255,255,0.55);
                font-size: 11px;
                line-height: 1.5;
            }
            .cyb-security-actions { display: flex; flex-wrap: wrap; gap: 7px; }
            .cyb-password-form {
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                align-items: end;
                gap: 7px;
                margin-top: 2px;
                padding-top: 9px;
                border-top: 1px solid rgba(255,255,255,0.09);
            }
            .cyb-password-form[hidden] { display: none; }
            .cyb-timed-unlock {
                display: flex;
                flex-direction: column;
                gap: 7px;
                margin-top: 4px;
                padding-top: 11px;
                border-top: 1px solid rgba(255,255,255,0.09);
            }
            .cyb-timed-unlock-warning {
                padding: 7px 9px;
                border: 1px solid rgba(251,191,36,0.25);
                border-radius: 6px;
                background: rgba(251,191,36,0.07);
                color: rgba(254,243,199,0.75);
            }
            .cyb-timed-unlock-fields {
                display: grid;
                grid-template-columns: minmax(180px, 1.3fr) minmax(160px, 1fr) auto;
                align-items: end;
                gap: 7px;
            }
            .cyb-password-field {
                display: flex;
                flex-direction: column;
                gap: 4px;
                color: rgba(255,255,255,0.48);
                font-size: 10px;
            }
            .cyb-password-field .cyb-input { min-width: 0; }
            .cyb-security-status {
                min-height: 1.4em;
                color: rgba(255,255,255,0.55);
                font-size: 11px;
                line-height: 1.4;
            }
            .cyb-security-status[data-tone="error"] { color: #fca5a5; }
            .cyb-security-status[data-tone="success"] { color: #86efac; }
            @media (max-width: 560px) {
                .cyb-password-form { grid-template-columns: 1fr; }
                .cyb-timed-unlock-fields { grid-template-columns: 1fr; }
            }

            .cyb-disc-overview {
                display: grid;
                grid-template-columns: minmax(110px, 0.8fr) minmax(0, 1.2fr);
                gap: 12px;
                align-items: center;
                margin-bottom: 12px;
            }
            .cyb-avatar-drop.grid-entity-drop-hover {
                background: rgba(99,102,241,.2);
                border-color: #a5b4fc;
            }
            .cyb-avatar-stage {
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 4px;
                min-width: 0;
                padding: 6px 0 8px;
                margin: 0;
                background: rgba(255,255,255,0.03);
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 10px;
            }
            .cyb-avatar-stage-viewport {
                position: relative;
                width: 100%;
                height: 120px;
                display: flex;
                align-items: center;
                justify-content: center;
                overflow: hidden;
            }
            .cyb-avatar-stage-viewport > canvas {
                position: absolute;
                inset: 0;
                display: block;
                width: 100%;
                height: 100%;
                touch-action: none;
            }
            .cyb-disc-builder-card {
                display: flex;
                flex-direction: column;
                gap: 10px;
                align-items: stretch;
                min-width: 0;
                margin: 0;
                padding: 10px 12px;
                border: 1px solid rgba(99,102,241,0.34);
                border-radius: 10px;
                background: rgba(99,102,241,0.09);
            }
            .cyb-disc-open-builder { flex-shrink: 0; font-weight: 600; white-space: normal; }
            .cyb-disc-classic-note { color: #fde68a; }
            .cyb-disc-classic-note[hidden] { display: none; }
            .cyb-disc-detail input[type="range"]:disabled { opacity: 0.35; }
            .cyb-avatar-stage-name {
                font-size: 13px;
                font-weight: 600;
                color: #fff;
            }
            .cyb-avatar-stage-meta {
                margin-top: 2px;
                font-size: 10px;
                letter-spacing: 0.06em;
                text-transform: uppercase;
                color: rgba(165,243,252,0.55);
            }

            .cyb-disc-legacy > summary {
                cursor: pointer;
                padding: 8px 0;
                font-size: 11px;
                font-weight: 600;
                color: rgba(255,255,255,0.65);
            }
            .cyb-disc-legacy > summary::marker { color: #a5b4fc; }
            .cyb-settings-disclosure > summary:focus-visible,
            .cyb-disc-legacy > summary:focus-visible {
                outline: 2px solid #6366f1;
                outline-offset: 2px;
                border-radius: 4px;
            }
            .cyb-disc-legacy > .cyb-field { margin-top: 8px; }
            .cyb-disc-patterns {
                display: grid;
                grid-template-columns: repeat(4, minmax(0, 1fr));
                gap: 6px;
                max-height: 268px;
                overflow-y: auto;
                padding-right: 4px;
            }
            .cyb-disc-patterns::-webkit-scrollbar { width: 5px; }
            .cyb-disc-patterns::-webkit-scrollbar-thumb {
                background: #555;
                border-radius: 3px;
            }
            .cyb-disc-group {
                grid-column: 1 / -1;
                margin-top: 2px;
                font-size: 9px;
                letter-spacing: 0.14em;
                text-transform: uppercase;
                color: rgba(255,255,255,0.32);
            }
            .cyb-disc-group:first-child { margin-top: 0; }
            .cyb-disc-pattern {
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 3px;
                min-width: 0;
                padding: 6px 4px;
                border: 1px solid rgba(255,255,255,0.11);
                border-radius: 8px;
                background: rgba(255,255,255,0.035);
                color: rgba(255,255,255,0.72);
                cursor: pointer;
            }
            .cyb-disc-thumb {
                display: flex;
                width: 46px;
                height: 46px;
                align-items: center;
                justify-content: center;
            }
            .cyb-disc-thumb svg { display: block; }
            .cyb-disc-pattern strong {
                display: block;
                overflow: hidden;
                max-width: 100%;
                color: #f8fafc;
                font-size: 10px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .cyb-disc-pattern:hover,
            .cyb-disc-pattern:focus-visible {
                border-color: rgba(129,140,248,0.55);
                background: rgba(99,102,241,0.11);
                outline: none;
            }
            .cyb-disc-pattern.active {
                border-color: rgba(103,232,249,0.72);
                box-shadow: inset 0 0 18px rgba(34,211,238,0.08);
            }

            .cyb-disc-chips {
                display: flex;
                flex-wrap: wrap;
                gap: 5px;
            }
            .cyb-disc-chip {
                padding: 4px 9px;
                border: 1px solid rgba(255,255,255,0.13);
                border-radius: 999px;
                background: rgba(255,255,255,0.04);
                color: rgba(255,255,255,0.7);
                cursor: pointer;
                font-family: inherit;
                font-size: 11px;
            }
            .cyb-disc-chip:hover:not(:disabled),
            .cyb-disc-chip:focus-visible {
                border-color: rgba(129,140,248,0.55);
                background: rgba(99,102,241,0.14);
                color: #fff;
                outline: none;
            }
            .cyb-disc-chip.active {
                border-color: rgba(103,232,249,0.7);
                background: rgba(34,211,238,0.16);
                color: #cffafe;
            }
            .cyb-disc-glow { margin-top: 8px; }
            .cyb-disc-glow input[type="range"]:disabled { opacity: 0.35; }
            .cyb-disc-chip:disabled {
                opacity: 0.35;
                cursor: default;
            }
            .cyb-disc-motion-extras {
                grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
                margin-top: 9px;
            }
            .cyb-disc-bob input[type="range"]:disabled { opacity: 0.35; }

            .cyb-disc-preset-save {
                display: flex;
                gap: 6px;
                margin-bottom: 7px;
            }
            .cyb-disc-preset-name { flex: 1; min-width: 0; }
            .cyb-disc-presets {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
            }
            .cyb-disc-preset {
                display: flex;
                align-items: stretch;
                overflow: hidden;
                border: 1px solid rgba(255,255,255,0.13);
                border-radius: 8px;
                background: rgba(255,255,255,0.04);
            }
            .cyb-disc-preset-apply {
                display: flex;
                align-items: center;
                gap: 6px;
                max-width: 190px;
                padding: 4px 4px 4px 6px;
                border: none;
                background: none;
                color: rgba(255,255,255,0.82);
                cursor: pointer;
                font-family: inherit;
                font-size: 11px;
            }
            .cyb-disc-preset-apply span:last-child {
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .cyb-disc-preset-thumb {
                display: flex;
                flex-shrink: 0;
                width: 30px;
                height: 30px;
                align-items: center;
            }
            .cyb-disc-preset-thumb svg { display: block; }
            .cyb-disc-preset:hover { border-color: rgba(129,140,248,0.55); }
            .cyb-disc-preset-apply:hover { color: #fff; }
            .cyb-disc-preset-remove {
                border: none;
                border-left: 1px solid rgba(255,255,255,0.12);
                border-radius: 0;
                background: none;
                color: rgba(255,255,255,0.4);
            }
            .cyb-disc-preset-remove:hover:not(:disabled) {
                background: rgba(248,113,113,0.2);
                color: #fecaca;
            }
            .cyb-disc-presets-empty { padding: 2px 0; }

            .cyb-disc-signature {
                display: flex;
                align-items: center;
                flex-wrap: wrap;
                gap: 7px;
                margin-top: 6px;
            }
            /* .cyb-field sets display:flex, which outranks the UA [hidden] rule. */
            .cyb-field[hidden] { display: none; }
            .cyb-disc-variant {
                flex: 1;
                min-width: 90px;
                color: rgba(165,243,252,0.7);
                font: 11px ui-monospace, SFMono-Regular, Menlo, monospace;
            }
            .cyb-disc-design {
                display: grid;
                grid-template-columns: repeat(3, minmax(92px, 1fr));
                gap: 10px;
                align-items: end;
            }
            .cyb-disc-explainer,
            .cyb-disc-default-copy {
                color: rgba(255,255,255,0.46);
                font-size: 10px;
                line-height: 1.45;
            }
            .cyb-disc-default-copy {
                margin-top: 1px;
                color: rgba(165,243,252,0.58);
            }
            .cyb-disc-reset { grid-column: 1 / -1; }
            .cyb-disc-control {
                display: flex;
                min-width: 0;
                flex-direction: column;
                gap: 6px;
                color: rgba(255,255,255,0.52);
                font-size: 10px;
            }
            .cyb-disc-control > span {
                display: flex;
                justify-content: space-between;
                gap: 8px;
            }
            .cyb-disc-control output {
                color: rgba(255,255,255,0.34);
                font: 9px ui-monospace, SFMono-Regular, Menlo, monospace;
            }
            .cyb-disc-control input[type="range"] {
                width: 100%;
                margin: 0;
                accent-color: #67e8f9;
            }
            .cyb-disc-body,
            .cyb-disc-accent,
            .cyb-disc-marker {
                width: 100%;
                height: 28px;
                padding: 0;
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 6px;
                background: transparent;
                cursor: pointer;
            }
            @media (max-width: 620px) {
                .cyb-disc-patterns { grid-template-columns: repeat(3, minmax(0, 1fr)); }
                .cyb-disc-design { grid-template-columns: repeat(2, minmax(0, 1fr)); }
            }

            .cyb-swatches {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
            }
            .cyb-swatch {
                width: 24px;
                height: 24px;
                border-radius: 6px;
                border: 2px solid transparent;
                cursor: pointer;
                padding: 0;
            }
            .cyb-swatch:hover { transform: scale(1.12); }
            .cyb-swatch.active {
                border-color: #fff;
                box-shadow: 0 0 0 2px rgba(99,102,241,0.7);
            }

            .cyb-picker-line {
                display: flex;
                align-items: center;
                gap: 8px;
                margin-top: 6px;
            }
            .cyb-color-picker {
                width: 42px;
                height: 28px;
                padding: 0;
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 6px;
                background: transparent;
                cursor: pointer;
            }
            .cyb-color-alpha {
                flex: 1;
                min-width: 70px;
                accent-color: #6366f1;
                cursor: pointer;
            }
            .cyb-color-alpha-number {
                width: 50px;
                flex-shrink: 0;
                box-sizing: border-box;
                padding: 4px 5px;
                text-align: right;
                font-variant-numeric: tabular-nums;
            }
            .cyb-color-alpha-unit {
                margin-left: -5px;
                font-size: 11px;
                color: rgba(255,255,255,0.45);
            }

            .cyb-cam-buttons { display: flex; gap: 8px; }
            .cyb-cam-btn { flex: 1; }
            .cyb-cam-btn.active {
                background: rgba(99,102,241,0.25);
                border-color: rgba(99,102,241,0.6);
                color: #c7d2fe;
            }

            .cyb-fov-controls {
                display: flex;
                flex-direction: column;
                gap: 6px;
                margin-top: 7px;
                padding-top: 8px;
                border-top: 1px solid rgba(255,255,255,0.08);
            }
            .cyb-fov-header,
            .cyb-fov-line {
                display: flex;
                align-items: center;
                gap: 10px;
            }
            .cyb-fov-header { justify-content: space-between; }
            .cyb-fov-label {
                font-size: 12px;
                color: rgba(255,255,255,0.72);
            }
            .cyb-fov-value {
                min-width: 34px;
                text-align: right;
                font-size: 12px;
                font-variant-numeric: tabular-nums;
                color: #c7d2fe;
            }
            .cyb-fov-slider {
                flex: 1;
                min-width: 0;
                accent-color: #6366f1;
                cursor: pointer;
            }
            .cyb-fov-slider:disabled { opacity: 0.4; cursor: default; }

            .cyb-third-person-offsets {
                display: flex;
                flex-direction: column;
                gap: 8px;
                margin-top: 7px;
                padding-top: 8px;
                border-top: 1px solid rgba(255,255,255,0.08);
            }
            .cyb-third-person-offset-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
            }
            .cyb-third-person-offset-group {
                display: flex;
                flex-direction: column;
                gap: 4px;
            }
            .cyb-third-person-offset-label {
                color: rgba(255,255,255,0.48);
                font-size: 10px;
                letter-spacing: 0.05em;
                text-transform: uppercase;
            }
            .cyb-third-person-offset-grid {
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                gap: 6px;
            }
            .cyb-third-person-axis {
                display: grid;
                grid-template-columns: auto minmax(0, 1fr);
                align-items: center;
                gap: 5px;
                color: rgba(255,255,255,0.42);
                font-size: 10px;
            }
            .cyb-third-person-offset-input {
                min-width: 0;
                width: 100%;
                box-sizing: border-box;
                padding: 4px 5px;
                text-align: right;
                font-variant-numeric: tabular-nums;
            }

            .cyb-hint {
                margin-top: 10px;
                font-size: 11px;
                line-height: 1.5;
                color: rgba(255,255,255,0.4);
                flex-shrink: 0;
            }

            /* Modules tab */
            .cyb-mod-import {
                display: flex;
                align-items: center;
                flex-wrap: wrap;
                gap: 6px;
                flex-shrink: 0;
                margin: 1px 1px 6px;
            }
            .cyb-mod-import-zone {
                display: flex;
                flex-direction: column;
                justify-content: center;
                flex: 1 1 220px;
                gap: 1px;
                min-width: 0;
                min-height: 34px;
                box-sizing: border-box;
                padding: 5px 8px;
                border: 1px dashed rgba(129,140,248,0.5);
                border-radius: 7px;
                background: rgba(99,102,241,0.06);
                color: rgba(255,255,255,0.62);
                font-size: 10px;
                line-height: 1.25;
                cursor: copy;
            }
            .cyb-mod-import-zone strong {
                color: #e0e7ff;
                font-size: 11px;
            }
            .cyb-mod-import-buttons {
                display: flex;
                gap: 4px;
                flex: 0 0 auto;
            }
            .cyb-mod-urlbar {
                display: flex;
                flex: 1 0 100%;
                gap: 6px;
            }
            .cyb-mod-urlbar[hidden] { display: none; }
            .cyb-mod-url { flex: 1; min-width: 0; }
            .cyb-mod-drop-notice {
                display: none;
                position: absolute;
                inset: 6px;
                z-index: 20;
                align-items: center;
                justify-content: center;
                pointer-events: none;
                border: 2px dashed #a5b4fc;
                border-radius: 9px;
                background: rgba(17,18,27,0.92);
                color: #e0e7ff;
                font-size: 14px;
                font-weight: 700;
                letter-spacing: 0.01em;
            }
            .cyb-pane-modules.cyb-mod-import-hover .cyb-mod-drop-notice {
                display: flex;
            }
            .cyb-pane-modules.cyb-mod-import-hover {
                background: rgba(99,102,241,0.08);
            }
            .cyb-mod-review {
                display: flex;
                flex-direction: column;
                gap: 7px;
                box-sizing: border-box;
                width: 100%;
                height: 100%;
                min-height: 0;
                padding: 4px;
                overflow: hidden;
                background: transparent;
            }
            .cyb-mod-review-heading {
                color: #fef3c7;
                font-size: 13px;
                font-weight: 700;
            }
            .cyb-mod-review-meta {
                display: grid;
                grid-template-columns: auto minmax(0, 1fr);
                gap: 2px 8px;
                margin: 0;
                font-size: 10px;
            }
            .cyb-mod-review-meta dt { color: rgba(255,255,255,0.42); }
            .cyb-mod-review-meta dd {
                min-width: 0;
                margin: 0;
                color: rgba(255,255,255,0.76);
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .cyb-mod-review-warning,
            .cyb-mod-review-note {
                padding: 6px 7px;
                border-radius: 5px;
                font-size: 10px;
                line-height: 1.4;
            }
            .cyb-mod-review-warning {
                color: #fde68a;
                background: rgba(245,158,11,0.12);
            }
            .cyb-mod-review-note {
                color: #bae6fd;
                background: rgba(14,165,233,0.1);
            }
            .cyb-mod-scan {
                display: flex;
                flex-direction: column;
                gap: 3px;
                flex-shrink: 0;
                max-height: 34%;
                overflow-y: auto;
                padding: 6px 7px;
                border-radius: 5px;
                border: 1px solid rgba(255,255,255,0.08);
                background: rgba(255,255,255,0.04);
                scrollbar-width: thin;
            }
            .cyb-mod-scan-heading {
                color: rgba(255,255,255,0.85);
                font-size: 10px;
                font-weight: 700;
            }
            .cyb-mod-scan-finding {
                display: flex;
                align-items: baseline;
                gap: 6px;
                font-size: 10px;
                line-height: 1.4;
            }
            .cyb-mod-scan-severity {
                flex-shrink: 0;
                padding: 0 5px;
                border-radius: 4px;
                font-size: 9px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.02em;
            }
            .cyb-mod-scan-finding[data-severity="high"] .cyb-mod-scan-severity {
                color: #fecaca;
                background: rgba(239,68,68,0.22);
            }
            .cyb-mod-scan-finding[data-severity="caution"] .cyb-mod-scan-severity {
                color: #fde68a;
                background: rgba(245,158,11,0.18);
            }
            .cyb-mod-scan-finding[data-severity="info"] .cyb-mod-scan-severity {
                color: #bae6fd;
                background: rgba(14,165,233,0.16);
            }
            .cyb-mod-scan-message {
                min-width: 0;
                color: rgba(255,255,255,0.78);
            }
            .cyb-mod-scan-lines {
                display: inline-flex;
                flex-shrink: 0;
                align-items: baseline;
                gap: 2px;
                color: rgba(255,255,255,0.5);
            }
            .cyb-mod-scan-lines::before {
                content: "line";
                margin-left: 1px;
                font-size: 9px;
            }
            .cyb-mod-scan-lines:has(.cyb-mod-scan-line-separator)::before {
                content: "lines";
            }
            .cyb-mod-scan-line {
                appearance: none;
                padding: 0;
                border: 0;
                border-bottom: 1px solid rgba(147,197,253,0.55);
                background: transparent;
                color: #93c5fd;
                font: inherit;
                line-height: inherit;
                cursor: pointer;
            }
            .cyb-mod-scan-line:hover,
            .cyb-mod-scan-line:focus-visible {
                color: #dbeafe;
                border-bottom-color: currentColor;
                outline: none;
            }
            .cyb-mod-scan-line-separator,
            .cyb-mod-scan-line-more {
                color: rgba(255,255,255,0.42);
            }
            .cyb-mod-scan-disclaimer {
                color: rgba(255,255,255,0.45);
                font-size: 9px;
                line-height: 1.35;
            }
            .cyb-mod-review-source-viewer {
                position: relative;
                display: flex;
                flex: 1 1 auto;
                min-height: 120px;
                margin: 0;
                overflow: auto;
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 5px;
                background: #090b12;
                color: #d1d5db;
                font: 10px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
                scrollbar-width: thin;
            }
            .cyb-mod-review-source-viewer:focus {
                outline: 1px solid rgba(147,197,253,0.7);
                outline-offset: -1px;
            }
            .cyb-mod-source-gutter,
            .cyb-mod-review-source {
                box-sizing: border-box;
                min-height: 100%;
                margin: 0;
                padding-top: 7px;
                padding-bottom: 7px;
                font: inherit;
                line-height: inherit;
                white-space: pre;
            }
            .cyb-mod-source-gutter {
                position: sticky;
                left: 0;
                z-index: 2;
                flex: 0 0 auto;
                min-width: 34px;
                padding-right: 8px;
                padding-left: 7px;
                border-right: 1px solid rgba(255,255,255,0.08);
                background: #0d1019;
                color: rgba(255,255,255,0.34);
                text-align: right;
                user-select: none;
            }
            .cyb-mod-review-source {
                position: relative;
                z-index: 1;
                flex: 0 0 auto;
                min-width: calc(100% - 34px);
                padding-right: 10px;
                padding-left: 10px;
                background: transparent;
                color: #d1d5db;
            }
            .cyb-mod-source-active-line {
                position: absolute;
                z-index: 0;
                left: 0;
                right: 0;
                height: 14.5px;
                background: rgba(59,130,246,0.15);
                border-top: 1px solid rgba(96,165,250,0.22);
                border-bottom: 1px solid rgba(96,165,250,0.22);
                pointer-events: none;
            }
            .cyb-mod-source-active-line[hidden] { display: none; }
            .cyb-mod-review-actions {
                display: flex;
                justify-content: flex-end;
                gap: 6px;
                flex-shrink: 0;
            }
            .cyb-hub { display: flex; flex-direction: column; gap: 16px; flex: 1; min-width: 0; min-height: 0; overflow-y: auto; scrollbar-width: thin; container-type: inline-size; }
            .cyb-hub > * { flex-shrink: 0; }
            .cyb-hub h3, .cyb-hub p { margin: 0; }
            .cyb-hub-intro { display: flex; flex-direction: column; gap: 7px; padding-top: 6px; }
            .cyb-hub-intro h3 { font-size: 24px; line-height: 1.2; font-weight: 700; letter-spacing: -0.02em; }
            .cyb-hub-intro p { font-size: 13px; line-height: 1.5; color: var(--text-secondary, #94a3b8); }
            .cyb-hub .cyb-input { flex: 1; min-width: 0; }
            .cyb-hub-search { display: flex; align-items: center; gap: 10px; padding: 0 12px; min-height: 40px; border: 1px solid #3f3f46; border-radius: 7px; background: rgba(255,255,255,0.04); color: #94a3b8; }
            .cyb-hub-search:focus-within { border-color: #6366f1; outline: 2px solid rgba(99,102,241,0.3); outline-offset: 1px; }
            .cyb-hub-search .cyb-input { border: 0; background: transparent; padding: 10px 0; font-size: 13px; outline: none; }
            .cyb-hub-search > .grid-icon { flex-shrink: 0; }
            .cyb-hub-sources summary { cursor: pointer; padding: 2px 0; font-size: 13px; }
            .cyb-hub-sources summary:focus-visible { outline: 2px solid #6366f1; outline-offset: 4px; border-radius: 3px; }
            .cyb-hub-sources-label { display: inline-flex; align-items: center; gap: 9px; vertical-align: middle; margin-left: 5px; }
            .cyb-hub-sources-label .grid-icon { color: #94a3b8; }
            .cyb-hub-sources[open] > .cyb-mod-toolbar { margin-top: 12px; }
            .cyb-hub-registry { padding: 10px 0; border-bottom: 1px solid #ffffff18; }
            .cyb-hub-registry small, .cyb-hub-info small { overflow-wrap: anywhere; color: var(--text-secondary, #94a3b8); line-height: 1.5; }
            .cyb-hub-status, .cyb-hub-error { color: #fbbf24; font-size: 12px; overflow-wrap: anywhere; }
            .cyb-hub-status { display: flex; align-items: flex-start; gap: 8px; line-height: 1.5; }
            .cyb-hub-status[hidden] { display: none; }
            .cyb-hub-status .grid-icon { flex-shrink: 0; margin-top: 1px; }
            .cyb-hub-list { border-top: 1px solid #ffffff18; }
            .cyb-hub-row { display: grid; grid-template-columns: 44px minmax(0,1fr) auto; align-items: center; gap: 14px; padding: 18px 0; border-bottom: 1px solid #ffffff18; }
            .cyb-hub-row:last-child { border-bottom: 0; }
            .cyb-hub-icon { display: flex; align-items: center; justify-content: center; width: 44px; height: 44px; border: 1px solid #343849; border-radius: 10px; background: #202331; color: #a5b4fc; }
            .cyb-hub-info { min-width: 0; }
            .cyb-hub-info strong { font-size: 15px; line-height: 1.35; font-weight: 650; }
            .cyb-hub-info p { margin: 5px 0; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
            .cyb-hub-info small { font-size: 11px; }
            .cyb-hub-row .cyb-btn { min-height: 34px; padding: 7px 12px; font-size: 12px; white-space: nowrap; }
            .cyb-hub-row .cyb-btn:focus-visible { outline: 2px solid #6366f1; outline-offset: 3px; }
            .cyb-hub-list > .cyb-mod-hint { padding: 20px 0; line-height: 1.5; }
            @container (max-width: 440px) {
                .cyb-hub-row { grid-template-columns: 36px minmax(0,1fr); gap: 10px 12px; padding: 16px 0; }
                .cyb-hub-icon { width: 36px; height: 36px; align-self: start; }
                .cyb-hub-row .cyb-btn { grid-column: 2; justify-self: start; }
            }
            .cyb-mod-review-install {
                border-color: rgba(245,158,11,0.65);
                background: rgba(245,158,11,0.16);
                color: #fef3c7;
                font-weight: 700;
            }
            .cyb-mod-list {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
                display: flex;
                flex-direction: column;
                gap: 3px;
                padding: 2px;
                border-radius: 8px;
            }
            .cyb-mod-list::-webkit-scrollbar { width: 5px; }
            .cyb-mod-list::-webkit-scrollbar-thumb { background: #555; border-radius: 3px; }
            .cyb-mod-list.grid-entity-drop-hover {
                outline: 2px dashed #6366f1;
                outline-offset: -3px;
                background: rgba(99,102,241,0.08);
            }
            .cyb-mod-row {
                display: flex;
                align-items: center;
                gap: 9px;
                padding: 6px 8px;
                border-radius: 7px;
                background: rgba(255,255,255,0.03);
                border: 1px solid rgba(255,255,255,0.06);
                cursor: grab;
                user-select: none;
            }
            .cyb-mod-row[hidden],
            .cyb-mod-section-group[hidden],
            .cyb-mod-core-group[hidden] {
                display: none !important;
            }
            .cyb-mod-row:hover {
                background: rgba(99,102,241,0.1);
                border-color: rgba(99,102,241,0.4);
            }
            .cyb-mod-row:active { cursor: grabbing; }
            .cyb-mod-dot {
                width: 9px;
                height: 9px;
                border-radius: 50%;
                flex-shrink: 0;
                box-shadow: 0 0 6px currentColor;
            }
            .cyb-mod-dot-space-required {
                outline: 2px solid #fbbf24;
                outline-offset: 2px;
            }
            .cyb-mod-main { flex: 1; min-width: 0; }
            .cyb-mod-name {
                display: flex;
                align-items: center;
                gap: 7px;
                font-size: 12px;
                font-weight: 600;
                color: #eee;
                overflow: hidden;
                white-space: nowrap;
            }
            .cyb-mod-badge {
                font-size: 9px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.5px;
                padding: 1px 6px;
                border-radius: 4px;
                background: rgba(6,182,212,0.15);
                color: #67e8f9;
                flex-shrink: 0;
            }
            .cyb-mod-badge-core {
                background: rgba(99,102,241,0.2);
                color: #c7d2fe;
            }
            .cyb-mod-version {
                font-size: 10px;
                color: rgba(255,255,255,0.4);
                flex-shrink: 0;
            }
            .cyb-mod-sub {
                font-size: 10px;
                color: rgba(255,255,255,0.4);
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .cyb-mod-error { color: #fca5a5; }
            .cyb-mod-actions {
                display: flex;
                gap: 4px;
                flex-shrink: 0;
            }
            .cyb-mod-toolbar {
                display: flex;
                align-items: center;
                flex-wrap: wrap;
                gap: 6px;
                flex-shrink: 0;
                margin-bottom: 6px;
            }
            .cyb-mod-filter { flex: 1 1 150px; min-width: 110px; }
            .cyb-btn-warn {
                border-color: rgba(245,158,11,0.55);
                color: #fbbf24;
            }
            .cyb-mod-warnbar {
                flex-shrink: 0;
                font-size: 11px;
                color: #fbbf24;
                background: rgba(245,158,11,0.08);
                border: 1px solid rgba(245,158,11,0.25);
                border-radius: 6px;
                padding: 6px 8px;
                margin-bottom: 8px;
            }
            .cyb-mod-section-title {
                font-size: 10px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.08em;
                color: rgba(255,255,255,0.45);
                margin: 8px 2px 2px;
                flex-shrink: 0;
            }
            .cyb-mod-section-group,
            .cyb-mod-core-group {
                flex-shrink: 0;
            }
            .cyb-mod-core-group {
                margin: 4px 0 0;
            }
            .cyb-mod-core-summary {
                cursor: pointer;
                padding: 6px 7px;
                margin: 0 2px;
                border-radius: 6px;
                background: rgba(255,255,255,0.025);
            }
            .cyb-mod-core-summary::marker { color: #a5b4fc; }
            .cyb-mod-core-summary:hover,
            .cyb-mod-core-summary:focus-visible {
                background: rgba(99,102,241,0.1);
                color: #c7d2fe;
                outline: none;
            }
            .cyb-mod-core, .cyb-mod-externals, .cyb-mod-disabled {
                display: flex;
                flex-direction: column;
                gap: 3px;
                border-radius: 8px;
                padding: 2px;
                border: 1px dashed transparent;
                min-height: 30px;
                /* The outer .cyb-mod-list scrolls; sections must never be
                   flex-squeezed or their rows overflow onto later sections. */
                flex-shrink: 0;
            }
            .cyb-mod-row { flex-shrink: 0; }
            .cyb-mod-disabled { border-color: rgba(255,255,255,0.08); }
            .cyb-mod-drop-hover {
                border-color: rgba(99,102,241,0.6);
                background: rgba(99,102,241,0.08);
            }
            .cyb-mod-empty {
                font-size: 11px;
                color: rgba(255,255,255,0.35);
                padding: 6px 8px;
            }
            .cyb-mod-search-empty {
                padding: 18px 8px;
                text-align: center;
            }
            .cyb-mod-drag-source { opacity: 0.5; }
            .cyb-mod-row.cyb-drop-before { box-shadow: inset 0 3px 0 #818cf8; }
            .cyb-mod-row.cyb-drop-after { box-shadow: inset 0 -3px 0 #818cf8; }
            .cyb-mod-handle {
                background: none;
                border: none;
                color: rgba(255,255,255,0.4);
                cursor: grab;
                font-size: 12px;
                padding: 2px 2px 2px 0;
                flex-shrink: 0;
            }
            .cyb-mod-handle:focus-visible {
                outline: 1px solid #6366f1;
                border-radius: 4px;
                color: #fff;
            }
            .cyb-mod-badge-warn {
                background: rgba(245,158,11,0.15);
                color: #fbbf24;
            }
            .cyb-mod-badge-error {
                background: rgba(239,68,68,0.15);
                color: #fca5a5;
            }
        `;
        document.head.appendChild(style);
    }
}
