// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// A sandbox can control only one Grid-managed audio/video object selected by
// the user and confirmed for this runtime. File bytes and transport URLs stay
// behind core.files; opaque handles never name arbitrary entities.
const MAX_SEEK_SECONDS = 7 * 24 * 60 * 60;
const MAX_SELECTION_DIALOGS = 8;
const HASH = /^[0-9a-f]{64}$/;
const CONTROL = /[\p{Cc}\p{Cf}]/gu;

function fields(value, allowed, required = []) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
        Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key) ||
            !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value') ||
            Object.getOwnPropertyDescriptor(value, key).enumerable !== true) ||
        required.some(key => !Object.hasOwn(value, key))) {
        throw new Error('Invalid sandbox media arguments');
    }
}

function finiteTime(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SEEK_SECONDS;
}

function playbackState(entity) {
    const state = entity.mediaPlaybackRuntime?.()?.getEditorState?.()?.playback;
    const element = entity._media?.el;
    const raw = state || {
        available: !!element,
        currentTime: element?.currentTime,
        duration: element?.duration,
        paused: element?.paused,
        ended: element?.ended
    };
    return {
        available: raw.available === true,
        currentTime: finiteTime(raw.currentTime) ? raw.currentTime : 0,
        duration: finiteTime(raw.duration) ? raw.duration : null,
        paused: raw.paused !== false,
        ended: raw.ended === true
    };
}

export function createMediaCapability({ grid, ctx, moduleId, isCurrent }) {
    const sessionOwner = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
    const handles = new Map();
    let disposed = false;
    let selecting = false;
    let selectionDialogs = 0;
    let worldEpoch = 0;
    const api = id => grid.modules.get(id)?.api;
    const current = () => !disposed && !ctx.signal.aborted && isCurrent() === true &&
        typeof sessionOwner === 'string' && sessionOwner.length > 0 &&
        api('core.users')?.getCurrentUser?.()?.publicKey === sessionOwner;
    const check = () => { if (!current()) throw new Error('Sandbox media generation revoked'); };
    const layer = () => {
        const value = api('core.spaces')?.getActiveLayer?.();
        if (!Number.isSafeInteger(value)) throw new Error('Active world unavailable');
        return value;
    };
    const worldKey = () => {
        const space = api('core.spaces');
        const activeLayer = layer();
        const layers = space?.getLayers?.();
        if (!(layers instanceof Map)) throw new Error('Active world identity unavailable');
        const context = space.getContext?.();
        return JSON.stringify([worldEpoch, activeLayer, layers.get(activeLayer),
            context?.type, context?.owner, context?.targetLayer]);
    };
    const selected = () => {
        const ids = api('core.ui')?.getSelectedObjectIds?.();
        if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== 'string' ||
            !ids[0] || ids[0].length > 160) {
            throw new Error('Select exactly one media object in Grid first');
        }
        return ids[0];
    };
    const permitted = (action, entity) => {
        const allowed = api('core.permissions')?.can?.(action, {
            layerId: layer(), targetOwnerId: entity.data?.owner,
            targetAccess: entity.data?.mutationAccess ?? null
        });
        if (allowed !== true) throw new Error('Media permission denied');
    };
    const resolve = (id, record = null) => {
        check();
        const space = api('core.spaces');
        const activeIds = space?.getActiveEntityIds?.();
        if (!(activeIds instanceof Set ? activeIds.has(id) : Array.isArray(activeIds) && activeIds.includes(id))) {
            throw new Error('Selected media is no longer in the active world');
        }
        const entity = api('core.entities')?.get?.(id);
        if (!entity || entity.type !== 'core:file' || entity.isMediaFile?.() !== true || entity._destroyed) {
            throw new Error('Selected object is not a current Grid media file');
        }
        const mime = entity.data?.mimeType;
        const kind = typeof mime === 'string' && mime.startsWith('audio/') ? 'audio'
            : typeof mime === 'string' && mime.startsWith('video/') ? 'video' : null;
        const hash = entity.data?.hash;
        if (!kind || !HASH.test(hash || '') ||
            entity.data?.preparing === true || entity.data?.transient === true) {
            throw new Error('Choose a ready Grid-managed audio or video file');
        }
        permitted('entity:view', entity);
        permitted('entity:media-control', entity);
        const summaries = api('core.ui')?.inspectActiveWorld?.({ entityId: id, limit: 1 })?.entities;
        const summary = Array.isArray(summaries) ? summaries.find(item => item?.id === id) : null;
        if (!summary || summary.type !== 'core:file' || summary.visible !== true) {
            throw new Error('Selected media is not visible in the active world');
        }
        if (record && (record.entity !== entity || record.hash !== hash ||
            record.owner !== entity.data?.owner || record.worldKey !== worldKey())) {
            throw new Error('Selected media handle is stale');
        }
        return { entity, summary, kind, hash };
    };
    const status = (record, resolved) => ({
        handle: record.handle,
        name: String(resolved.summary.name || 'media').replace(CONTROL, ' ').slice(0, 120),
        kind: resolved.kind,
        ...playbackState(resolved.entity)
    });
    const owned = args => {
        fields(args, ['handle'], ['handle']);
        if (typeof args.handle !== 'string') throw new Error('Invalid media handle');
        const record = handles.get(args.handle);
        if (!record) throw new Error('Unknown or stale media handle');
        return { record, resolved: resolve(record.id, record) };
    };
    const locallyAvailable = async (record, resolved) => {
        const files = api('core.files');
        if (typeof files?.hasBlobFor !== 'function' || await files.hasBlobFor(resolved.hash) !== true) {
            throw new Error('Selected media bytes are not held in Grid storage');
        }
        const live = resolve(record.id, record);
        if (!live.entity._media?.el) {
            if (typeof live.entity._ensureMedia !== 'function' || await live.entity._ensureMedia({ localOnly: true }) !== true) {
                throw new Error('Grid media could not be prepared');
            }
        }
        return resolve(record.id, record);
    };
    const dispose = () => {
        disposed = true;
        handles.clear();
        ctx.signal.removeEventListener('abort', dispose);
    };
    ctx.signal.addEventListener('abort', dispose, { once: true });
    ctx.use?.(dispose);
    for (const event of ['context:changed', 'layer:changed', 'space:loaded',
        'layer:runtime-loaded', 'layer:runtime-released', 'layer:deleted']) {
        ctx.on?.(event, () => { worldEpoch++; handles.clear(); });
    }

    return {
        operations: {
            'media.select': { permission: 'media.playback', async run(args) {
                fields(args, []);
                check();
                if (selecting) throw new Error('A media selection is already pending');
                if (handles.size >= 2) throw new Error('Sandbox media selection quota exceeded');
                if (selectionDialogs >= MAX_SELECTION_DIALOGS) throw new Error('Sandbox media selection dialog quota exceeded');
                const id = selected();
                const { entity, summary, kind, hash } = resolve(id);
                const owner = entity.data?.owner;
                const key = worldKey();
                const name = String(summary.name || 'media').replace(CONTROL, ' ').slice(0, 120);
                const ui = api('core.ui');
                if (typeof ui?.confirm !== 'function') throw new Error('Media selection confirmation unavailable');
                selectionDialogs++;
                selecting = true;
                let approved;
                try {
                    approved = await ui.confirm({
                        title: `Allow media control: ${moduleId}`,
                        message: `Allow ${moduleId} to play, pause, and seek the selected ${kind} file “${name}” in this world? This access ends when the module stops or the world changes. File bytes are not shared.`,
                        confirmLabel: 'Allow media control', signal: ctx.signal
                    });
                } finally { selecting = false; }
                if (approved !== true || api('core.ui') !== ui) throw new Error('Media selection denied');
                if (selected() !== id) throw new Error('Media selection changed during confirmation');
                const updated = resolve(id);
                if (updated.entity !== entity || updated.hash !== hash || entity.data?.owner !== owner || worldKey() !== key) {
                    throw new Error('Media selection changed during confirmation');
                }
                const handle = crypto.randomUUID();
                const record = { handle, id, entity, hash, owner: entity.data?.owner, worldKey: key, busy: false };
                handles.set(handle, record);
                return status(record, updated);
            } },
            'media.status': { permission: 'media.playback', run(args) {
                const { record, resolved } = owned(args);
                return status(record, resolved);
            } },
            'media.toggle': { permission: 'media.playback', async run(args) {
                const { record, resolved } = owned(args);
                if (record.busy) throw new Error('Media action already pending');
                record.busy = true;
                try {
                    const ready = await locallyAvailable(record, resolved);
                    if (typeof ready.entity.togglePlayback !== 'function' || await ready.entity.togglePlayback({
                        localOnly: true, assertAuthorized: () => resolve(record.id, record)
                    }) !== true) {
                        throw new Error('Grid media playback rejected');
                    }
                    return status(record, resolve(record.id, record));
                } finally { record.busy = false; }
            } },
            'media.seek': { permission: 'media.playback', async run(args) {
                fields(args, ['handle', 'time'], ['handle', 'time']);
                if (!finiteTime(args.time)) throw new Error('Invalid media seek time');
                const { record, resolved } = owned({ handle: args.handle });
                if (record.busy) throw new Error('Media action already pending');
                record.busy = true;
                try {
                    const ready = await locallyAvailable(record, resolved);
                    const duration = playbackState(ready.entity).duration;
                    if (duration === null || duration <= 0 || args.time > duration) {
                        throw new Error('Media duration unavailable or seek is out of range');
                    }
                    if (typeof ready.entity.seekToFraction !== 'function' ||
                        await ready.entity.seekToFraction(args.time / duration, {
                            localOnly: true, assertAuthorized: () => resolve(record.id, record)
                        }) !== true) {
                        throw new Error('Grid media seek rejected');
                    }
                    return status(record, resolve(record.id, record));
                } finally { record.busy = false; }
            } }
        },
        dispose
    };
}
