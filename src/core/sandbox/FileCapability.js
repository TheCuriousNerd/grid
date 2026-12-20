// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// A sandbox module can read bounded text from a file the person explicitly
// selects in Grid. The Worker sees only opaque handles and decoded text; it
// never receives a hash, inventory ID, path, Blob, File, or storage facade.
export const SANDBOX_FILE_LIMITS = Object.freeze({
    textBytes: 64 * 1024,
    handles: 4,
    pickerRequests: 8,
    readsInFlight: 2,
    pickerRows: 100,
    scannedWorldEntities: 500,
    scannedInventoryEntries: 500,
});

const HASH = /^[a-f0-9]{64}$/;
const forbiddenText = /[\p{Cc}\p{Cf}]/gu;
const hasForbiddenText = /[\p{Cc}\p{Cf}]/u;

function exactEmpty(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
        Reflect.ownKeys(args).length !== 0) throw new Error('Invalid sandbox file arguments');
}

function exactHandle(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
        Reflect.ownKeys(args).length !== 1 || !Object.hasOwn(args, 'handle') ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(args, 'handle'), 'value') ||
        typeof args.handle !== 'string' || args.handle.length > 128) {
        throw new Error('Invalid sandbox file handle');
    }
    return args.handle;
}

function label(value, maximum, fallback) {
    return typeof value === 'string'
        ? value.slice(0, maximum).replace(forbiddenText, ' ').trim() || fallback
        : fallback;
}

function isTextMime(value) {
    if (typeof value !== 'string' || value.length > 120 || hasForbiddenText.test(value)) return false;
    const mime = value.toLowerCase().split(';', 1)[0].trim();
    return mime.startsWith('text/') || ['application/json', 'application/xml', 'application/javascript',
        'application/yaml', 'application/x-yaml'].includes(mime) || /\+json$|\+xml$/.test(mime);
}

function metadata(record) {
    if (!record || typeof record !== 'object' || !HASH.test(record.hash || '') ||
        !isTextMime(record.mimeType)) return null;
    const size = Number.isSafeInteger(record.size) && record.size >= 0 ? record.size : null;
    return { hash: record.hash, name: label(record.name, 120, 'Untitled file'),
        mimeType: String(record.mimeType).toLowerCase().split(';', 1)[0].trim(), size };
}

export function createFileCapability({ grid, ctx, moduleId, isCurrent, panelBudget }) {
    if (!moduleId || !grid?.modules?.get || !ctx?.signal || typeof isCurrent !== 'function') {
        throw new Error('Sandbox file capability requires a current module context');
    }
    const modules = id => grid.modules.get(id)?.api;
    const sessionOwner = modules('core.users')?.getCurrentUser?.()?.publicKey;
    if (typeof sessionOwner !== 'string' || !sessionOwner) {
        throw new Error('Sandbox file capability requires an unlocked profile');
    }
    let disposed = false;
    let picker = null;
    let reads = 0;
    let pickerRequests = 0;
    let worldEpoch = 0;
    const handles = new Map();
    const active = () => !disposed && !ctx.signal.aborted && isCurrent() === true &&
        modules('core.users')?.getCurrentUser?.()?.publicKey === sessionOwner;
    const check = () => { if (!active()) { dispose(); throw new Error('Sandbox file generation revoked'); } };
    const worldKey = () => {
        const spaces = modules('core.spaces');
        const layerId = spaces?.getActiveLayer?.();
        if (!Number.isSafeInteger(layerId)) return null;
        const layers = spaces?.getLayers?.();
        if (!(layers instanceof Map) || !layers.has(layerId)) return null;
        const spaceId = layers.get(layerId);
        if (typeof spaceId !== 'string' || !spaceId) return null;
        const context = spaces?.getContext?.() || {};
        return JSON.stringify([worldEpoch, layerId, spaceId, context.type, context.owner, context.targetLayer]);
    };
    const canViewWorld = () => {
        const key = worldKey();
        const layerId = modules('core.spaces')?.getActiveLayer?.();
        return key !== null && modules('core.permissions')?.can?.('entity:view', { layerId }) === true;
    };
    const worldRecord = (entityId, expectedKey) => {
        check();
        if (!canViewWorld() || worldKey() !== expectedKey) return null;
        const summary = modules('core.ui')?.inspectActiveWorld?.({ entityId, limit: 1 })?.entities?.[0];
        if (!summary || summary.id !== entityId || summary.type !== 'core:file' ||
            summary.visible !== true || summary.owner !== sessionOwner) return null;
        const entity = modules('core.entities')?.get?.(entityId);
        if (entity?.id !== entityId || entity?.type !== 'core:file' || entity.data?.owner !== sessionOwner) return null;
        return metadata(entity.data);
    };
    const inventoryRecord = (path, cid) => {
        check();
        const entries = modules('core.inventory')?.getItems?.(path);
        if (!Array.isArray(entries)) return null;
        const item = entries.slice(0, SANDBOX_FILE_LIMITS.scannedInventoryEntries)
            .find(entry => entry?.cid === cid && entry.isDirectory !== true);
        return metadata(item);
    };
    const resolveSelection = selected => {
        const live = selected.source === 'world'
            ? worldRecord(selected.entityId, selected.worldKey)
            : inventoryRecord(selected.path, selected.cid);
        return live && live.hash === selected.hash && live.mimeType === selected.mimeType ? live : null;
    };
    const candidates = () => {
        check();
        const output = [];
        if (canViewWorld()) {
            const key = worldKey();
            const page = modules('core.ui')?.inspectActiveWorld?.({ query: 'core:file', limit: SANDBOX_FILE_LIMITS.scannedWorldEntities });
            for (const item of page?.entities || []) {
                if (output.length >= SANDBOX_FILE_LIMITS.pickerRows / 2) break;
                if (item?.type !== 'core:file' || item.visible !== true || item.owner !== sessionOwner) continue;
                const entity = modules('core.entities')?.get?.(item.id);
                if (entity?.id !== item.id || entity.type !== 'core:file' || entity.data?.owner !== sessionOwner) continue;
                const data = metadata(entity.data);
                if (!data || (data.size !== null && data.size > SANDBOX_FILE_LIMITS.textBytes)) continue;
                output.push({ source: 'world', entityId: item.id, worldKey: key, ...data });
            }
        }
        let scanned = 0;
        const inventory = modules('core.inventory');
        const walk = (path, depth) => {
            if (depth > 6 || output.length >= SANDBOX_FILE_LIMITS.pickerRows ||
                scanned >= SANDBOX_FILE_LIMITS.scannedInventoryEntries) return;
            const entries = inventory?.getItems?.(path);
            if (!Array.isArray(entries)) return;
            for (const entry of entries) {
                if (++scanned > SANDBOX_FILE_LIMITS.scannedInventoryEntries ||
                    output.length >= SANDBOX_FILE_LIMITS.pickerRows) break;
                if (typeof entry?.cid !== 'string' || entry.cid.length > 160) continue;
                if (entry.isDirectory === true) {
                    walk([...path, entry.cid], depth + 1);
                    continue;
                }
                const data = metadata(entry);
                if (data && (data.size === null || data.size <= SANDBOX_FILE_LIMITS.textBytes)) {
                    output.push({ source: 'inventory', path: [...path], cid: entry.cid, ...data });
                }
            }
        };
        walk([], 0);
        return output;
    };
    const finishPicker = (state, result = null, error = null) => {
        if (!state || state.done) return;
        state.done = true;
        if (picker === state) picker = null;
        if (state.leased) { state.leased = false; panelBudget.release(); }
        try { state.window?.close?.(); } catch { /* Disposed UI has already closed it. */ }
        if (error) state.reject(error);
        else state.resolve(result);
    };
    function dispose() {
        if (disposed) return;
        disposed = true;
        handles.clear();
        finishPicker(picker);
        ctx.signal.removeEventListener('abort', dispose);
    }
    ctx.signal.addEventListener('abort', dispose, { once: true });
    ctx.use?.(dispose);
    // A returned world key can be textually identical to an earlier one after
    // visiting another space and coming back. The epoch makes old consent
    // permanently stale even when the same entity instance survives.
    for (const event of ['context:changed', 'layer:changed', 'space:loaded',
        'layer:runtime-loaded', 'layer:runtime-released', 'layer:deleted']) {
        ctx.on?.(event, () => {
            worldEpoch++;
            for (const [handle, selected] of handles) {
                if (selected.source === 'world') handles.delete(handle);
            }
            finishPicker(picker);
        });
    }

    const operations = {
        'files.pick': { permission: 'files.read', run(args) {
            check(); exactEmpty(args);
            if (picker) throw new Error('Sandbox file picker already open');
            if (pickerRequests >= SANDBOX_FILE_LIMITS.pickerRequests) throw new Error('Sandbox file picker quota exceeded');
            if (handles.size >= SANDBOX_FILE_LIMITS.handles) throw new Error('Sandbox file handle quota exceeded');
            const ui = modules('core.ui');
            if (typeof ui?.createWindow !== 'function') throw new Error('Grid file picker unavailable');
            const offered = candidates();
            pickerRequests++;
            return new Promise((resolve, reject) => {
                const state = { resolve, reject, done: false, window: null, leased: false, busy: false };
                try {
                    if (panelBudget) {
                        if (panelBudget.acquire() === false) throw new Error('Sandbox shared panel quota exceeded');
                        state.leased = true;
                    }
                    const root = document.createElement('div');
                    root.style.cssText = 'display:flex;flex-direction:column;gap:10px;padding:8px;min-width:0;max-height:60vh;overflow:auto';
                    const intro = document.createElement('p');
                    intro.textContent = `Choose a Grid text file to share with ${moduleId}. Only this selected file can be read by this sandbox runtime.`;
                    root.append(intro);
                    const status = document.createElement('p');
                    status.setAttribute('role', 'status');
                    status.textContent = offered.length ? '' : 'No eligible text files are available in the active world or Inventory.';
                    root.append(status);
                    for (const item of offered) {
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.textContent = `${item.name} · ${item.source === 'world' ? 'Active world' : 'Inventory'} · ${item.size ?? 'unknown'} bytes`;
                        button.style.cssText = 'text-align:left;padding:8px;white-space:normal;overflow-wrap:anywhere';
                        button.addEventListener('click', async event => {
                            if (event.isTrusted !== true || event.target !== button || state.done ||
                                picker !== state || state.busy) return;
                            state.busy = true;
                            try {
                                check();
                                const live = resolveSelection(item);
                                if (!live) throw new Error('File changed or is no longer available');
                                const files = modules('core.files');
                                const availability = await files?.getLocalStorageStatus?.(live.hash);
                                check();
                                if (state.done || picker !== state) return;
                                if (modules('core.files') !== files || !resolveSelection(item) || availability?.available !== true) {
                                    throw new Error('File is not available locally');
                                }
                                const id = item.source === 'world' ? item.entityId : null;
                                const size = await files?.getAuthoritativeFileSize?.(id, {
                                    hash: live.hash, mimeType: live.mimeType, size: live.size
                                });
                                check();
                                if (state.done || picker !== state) return;
                                if (modules('core.files') !== files || !resolveSelection(item) ||
                                    !Number.isSafeInteger(size) || size < 0 || size > SANDBOX_FILE_LIMITS.textBytes) {
                                    throw new Error('Selected text file is unavailable or oversized');
                                }
                                const handle = crypto.randomUUID();
                                handles.set(handle, item);
                                finishPicker(state, { handle, name: live.name, mimeType: live.mimeType,
                                    size, source: item.source });
                            } catch (error) {
                                if (!active()) finishPicker(state);
                                else if (!state.done) status.textContent = error.message || 'Unable to select that file';
                            } finally { state.busy = false; }
                        });
                        root.append(button);
                    }
                    const cancel = document.createElement('button');
                    cancel.type = 'button'; cancel.textContent = 'Cancel';
                    cancel.addEventListener('click', event => {
                        if (event.isTrusted === true && event.target === cancel) finishPicker(state);
                    });
                    root.append(cancel);
                    picker = state;
                    state.window = ui.createWindow({ title: `${moduleId} · sandbox-v1 · Select a text file`,
                        content: root, width: 440, height: 420, minWidth: 280, minHeight: 180,
                        placeable: false, onDispose: () => finishPicker(state) });
                    if (!state.window?.close) throw new Error('Grid file picker failed to open');
                    check();
                } catch (error) {
                    finishPicker(state, null, error);
                }
            });
        } },
        'files.readText': { permission: 'files.read', async run(args) {
            check();
            const selected = handles.get(exactHandle(args));
            if (!selected) throw new Error('Unknown or stale sandbox file handle');
            if (reads >= SANDBOX_FILE_LIMITS.readsInFlight) throw new Error('Sandbox file read concurrency quota exceeded');
            reads++;
            try {
                const meta = resolveSelection(selected);
                if (!meta) throw new Error('Selected file changed or is no longer available');
                const files = modules('core.files');
                const storage = modules('core.storage');
                if (!files?.getLocalStorageStatus || !files?.getAuthoritativeFileSize ||
                    !storage?.loadBlobRange) {
                    throw new Error('Grid local file storage unavailable');
                }
                const status = await files.getLocalStorageStatus(meta.hash);
                check();
                if (modules('core.files') !== files || status?.available !== true || !resolveSelection(selected)) {
                    throw new Error('Selected file is not available locally');
                }
                const id = selected.source === 'world' ? selected.entityId : null;
                const size = await files.getAuthoritativeFileSize(id, { hash: meta.hash, mimeType: meta.mimeType, size: meta.size });
                check();
                if (modules('core.files') !== files || !resolveSelection(selected) || !Number.isSafeInteger(size) ||
                    size < 0 || size > SANDBOX_FILE_LIMITS.textBytes) throw new Error('Sandbox text file size quota exceeded');
                // loadBlobRange uses the backend's Range route or a Blob slice
                // in standalone mode. Never materialize the whole file before
                // checking its actual size; request one byte past the quota to
                // detect a changed or misreported size.
                const blob = await storage.loadBlobRange(meta.hash, 0, SANDBOX_FILE_LIMITS.textBytes + 1);
                check();
                if (modules('core.files') !== files || modules('core.storage') !== storage ||
                    !resolveSelection(selected)) throw new Error('Selected file changed during read');
                if (!blob || !Number.isSafeInteger(blob.size) ||
                    blob.size > SANDBOX_FILE_LIMITS.textBytes) {
                    throw new Error('Sandbox text file unavailable or oversized');
                }
                const bytes = await blob.arrayBuffer();
                check();
                if (!resolveSelection(selected) || bytes.byteLength > SANDBOX_FILE_LIMITS.textBytes) {
                    throw new Error('Sandbox text file changed or oversized');
                }
                return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
            } finally { reads--; }
        } },
        'files.release': { permission: 'files.read', run(args) {
            check();
            const handle = exactHandle(args);
            if (!handles.delete(handle)) throw new Error('Unknown or stale sandbox file handle');
            return null;
        } },
    };
    return { operations, dispose };
}
