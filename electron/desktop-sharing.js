import crypto from 'node:crypto';

import { displayCaptureFrameKey } from './display-capture.js';
import {
    createDesktopSharingSelectionRegistry,
    desktopSharingSourceTypes,
    filterDesktopSharingSources,
    isDesktopSharingOpaqueId,
    normalizeDesktopSharingMode,
    parseDesktopSharingDescriptor
} from './desktop-sharing-policy.js';

export const DESKTOP_SHARING_IPC = Object.freeze({
    choose: 'grid:desktop-sharing-choose',
    current: 'grid:desktop-sharing-current',
    prepare: 'grid:desktop-sharing-prepare',
    release: 'grid:desktop-sharing-release'
});

function descriptorFromPayload(payload) {
    return parseDesktopSharingDescriptor(payload?.descriptor || payload);
}

function pickerButtons(entries) {
    const counts = new Map();
    return entries.map((entry) => {
        const prefix = entry.type === 'screen' ? 'Screen' : 'Window';
        const base = `${prefix}: ${entry.label}`;
        const occurrence = (counts.get(base) || 0) + 1;
        counts.set(base, occurrence);
        return occurrence === 1 ? base : `${base} (${occurrence})`;
    });
}

function rendererSelection(selection, {
    cancelled = false,
    reason = null,
    message = null
} = {}) {
    if (!selection) {
        return {
            selected: false,
            cancelled,
            ...(typeof reason === 'string' && reason ? { reason } : {}),
            ...(typeof message === 'string' && message ? { message } : {})
        };
    }
    return {
        selected: true,
        cancelled: false,
        selectionId: selection.selectionId,
        name: selection.source.label,
        type: selection.source.type,
        mode: selection.mode
    };
}

/**
 * Register the local desktop-sharing authority.
 *
 * `auth(event)` must return the owning Grid BrowserWindow or null.
 * `generation(owner)` must return that window's current renderer generation.
 * No Electron singleton is imported here; the main process supplies every
 * authority-bearing dependency.
 */
export function registerDesktopSharingIpc({
    ipcMain,
    desktopCapturer,
    dialog,
    auth,
    generation,
    broker,
    excludeSource = null,
    pipeWirePortal = false,
    createSelectionId = () => crypto.randomBytes(24).toString('base64url'),
    registry = null
} = {}) {
    if (typeof ipcMain?.handle !== 'function'
        || typeof desktopCapturer?.getSources !== 'function'
        || typeof dialog?.showMessageBox !== 'function'
        || typeof auth !== 'function'
        || typeof generation !== 'function'
        || typeof broker?.prepare !== 'function'
        || typeof broker?.release !== 'function') {
        throw new TypeError('Desktop sharing IPC dependencies are incomplete');
    }
    const selections = registry || createDesktopSharingSelectionRegistry({
        createSelectionId
    });
    const pendingPickers = new WeakMap();

    const contextFor = (event, payload) => {
        const owner = auth(event);
        if (!owner) throw new Error('Desktop sharing request is not authorized');
        const ownerGeneration = generation(owner);
        if (!Number.isSafeInteger(ownerGeneration) || ownerGeneration < 0) {
            throw new Error('Desktop sharing renderer generation is unavailable');
        }
        const descriptor = descriptorFromPayload(payload);
        if (!descriptor) throw new Error('Desktop sharing identity is invalid');
        return { owner, ownerGeneration, descriptor };
    };

    const ownerStillCurrent = ({ owner, ownerGeneration }) => {
        try {
            return owner?.isDestroyed?.() !== true
                && generation(owner) === ownerGeneration;
        } catch {
            return false;
        }
    };

    ipcMain.handle(DESKTOP_SHARING_IPC.choose, async (event, payload = {}) => {
        const context = contextFor(event, payload);
        if (pipeWirePortal === true) {
            return rendererSelection(null, {
                reason: 'unsupported',
                message: 'Linux PipeWire sharing needs Grid’s dedicated portal flow'
            });
        }
        if (pendingPickers.has(context.owner)) {
            return rendererSelection(null, {
                reason: 'busy',
                message: 'A source picker is already open for this Grid window'
            });
        }
        const pickerToken = {};
        pendingPickers.set(context.owner, pickerToken);
        const chooseTask = (async () => {
        const expectedSelectionId = selections.current(context)?.selectionId || null;
        const mode = normalizeDesktopSharingMode(payload.mode, 'all');
        const types = desktopSharingSourceTypes(mode);
        let entries;
        try {
            const sources = await desktopCapturer.getSources({
                types,
                thumbnailSize: { width: 0, height: 0 },
                fetchWindowIcons: false
            });
            if (!ownerStillCurrent(context)) {
                return rendererSelection(null, { cancelled: true, reason: 'stale' });
            }
            entries = filterDesktopSharingSources(sources, {
                mode,
                excludeSource: typeof excludeSource === 'function'
                    ? (source, details) => excludeSource(source, {
                        ...details,
                        owner: context.owner
                    })
                    : null
            });
        } catch {
            if (!ownerStillCurrent(context)) {
                return rendererSelection(null, { cancelled: true, reason: 'stale' });
            }
            throw new Error('Could not enumerate shareable screens and windows');
        }
        if (!entries.length) {
            return rendererSelection(null, {
                reason: 'unavailable',
                message: 'No capturable screens or windows are available'
            });
        }

        const buttons = [...pickerButtons(entries), 'Cancel'];
        const cancelId = buttons.length - 1;
        const options = {
            type: 'question',
            buttons,
            defaultId: cancelId,
            cancelId,
            noLink: true,
            title: 'Share a screen or window',
            message: mode === 'screen'
                ? 'Choose a screen to share in Grid'
                : mode === 'window'
                    ? 'Choose a window to share in Grid'
                    : 'Choose a screen or window to share in Grid',
            detail: 'Everything visible inside the selected source can be shared with authorized viewers. Nothing is shared until you choose it.'
        };

        let choice;
        try {
            choice = await dialog.showMessageBox(context.owner, options);
        } catch {
            if (!ownerStillCurrent(context)) {
                return rendererSelection(null, { cancelled: true, reason: 'stale' });
            }
            throw new Error('Could not open the screen-sharing picker');
        }
        if (!ownerStillCurrent(context)) {
            return rendererSelection(null, { cancelled: true, reason: 'stale' });
        }
        const entry = entries[choice?.response];
        if (!entry) {
            return rendererSelection(null, { cancelled: true, reason: 'cancelled' });
        }
        const currentSelectionId = selections.current(context)?.selectionId || null;
        if (currentSelectionId !== expectedSelectionId) {
            return rendererSelection(null, { cancelled: true, reason: 'stale' });
        }

        // The native dialog may stay open while windows close, rename, or reuse
        // an OS handle. Re-enumerate and require the exact id/type/label
        // fingerprint before minting a renderer capability.
        let liveEntries;
        try {
            const liveSources = await desktopCapturer.getSources({
                types,
                thumbnailSize: { width: 0, height: 0 },
                fetchWindowIcons: false
            });
            if (!ownerStillCurrent(context)) {
                return rendererSelection(null, { cancelled: true, reason: 'stale' });
            }
            liveEntries = filterDesktopSharingSources(liveSources, {
                mode,
                excludeSource: typeof excludeSource === 'function'
                    ? (source, details) => excludeSource(source, {
                        ...details,
                        owner: context.owner
                    })
                    : null
            });
        } catch {
            return rendererSelection(null, {
                reason: 'unavailable',
                message: 'The selected source could not be verified'
            });
        }
        const liveEntry = liveEntries.find((candidate) => (
            candidate.source?.id === entry.source?.id
            && candidate.type === entry.type
            && candidate.label === entry.label
            && (entry.type !== 'screen'
                || candidate.displayId === entry.displayId)
        ));
        if (!liveEntry) {
            return rendererSelection(null, {
                reason: 'source-changed',
                message: 'The selected source changed or closed. Choose it again.'
            });
        }
        if ((selections.current(context)?.selectionId || null) !== expectedSelectionId) {
            return rendererSelection(null, { cancelled: true, reason: 'stale' });
        }
        const selection = selections.select({
            ...context,
            mode,
            source: liveEntry.source,
            sourceType: liveEntry.type,
            label: liveEntry.label
        });
        if (!selection) throw new Error('Too many desktop shares are selected');
        return rendererSelection(selection);
        })();
        try {
            return await chooseTask;
        } finally {
            if (pendingPickers.get(context.owner) === pickerToken) {
                pendingPickers.delete(context.owner);
            }
        }
    });

    ipcMain.handle(DESKTOP_SHARING_IPC.current, (event, payload = {}) => {
        const context = contextFor(event, payload);
        return rendererSelection(selections.current(context));
    });

    ipcMain.handle(DESKTOP_SHARING_IPC.prepare, async (event, payload = {}) => {
        const context = contextFor(event, payload);
        if (pipeWirePortal === true) {
            return { prepared: false, reason: 'unsupported' };
        }
        const selectionId = payload.selectionId;
        if (!isDesktopSharingOpaqueId(selectionId)) {
            throw new Error('Desktop sharing selection is invalid');
        }
        const session = event.sender?.session;
        const frameKey = displayCaptureFrameKey(event.senderFrame);
        if (!session || !frameKey) {
            throw new Error('Desktop sharing capture frame is unavailable');
        }
        const criteria = { ...context, selectionId };
        const current = selections.current(context);
        const selected = selections.resolve(criteria);
        if (current?.selectionId !== selectionId || !selected) {
            return { prepared: false };
        }

        let entries;
        try {
            const sources = await desktopCapturer.getSources({
                types: [selected.sourceType],
                thumbnailSize: { width: 0, height: 0 },
                fetchWindowIcons: false
            });
            entries = filterDesktopSharingSources(sources, {
                mode: selected.mode,
                excludeSource: typeof excludeSource === 'function'
                    ? (source, details) => excludeSource(source, {
                        ...details,
                        owner: context.owner
                    })
                    : null
            });
        } catch {
            return { prepared: false, reason: 'source-unavailable' };
        }
        if (!ownerStillCurrent(context) || !selections.resolve(criteria)) {
            return { prepared: false, reason: 'stale' };
        }
        const liveEntry = entries.find((candidate) => (
            candidate.source?.id === selected.source?.id
            && candidate.type === selected.sourceType
            && candidate.label === selected.label
            && (selected.sourceType !== 'screen'
                || candidate.displayId === selected.displayId)
        ));
        if (!liveEntry) {
            selections.release(criteria);
            return { prepared: false, reason: 'source-ended' };
        }

        const grantContext = {
            kind: 'desktop',
            shareId: context.descriptor.shareId,
            generation: context.descriptor.generation,
            selectionId
        };
        try {
            broker.prepare({
                session,
                frameKey,
                context: grantContext,
                resolve: async () => {
                    if (!ownerStillCurrent(context)) return null;
                    const authorized = selections.consumeForCapture(criteria);
                    if (!authorized) return null;
                    return { video: liveEntry.source };
                }
            });
        } catch {
            return { prepared: false, reason: 'busy' };
        }
        return { prepared: true };
    });

    ipcMain.handle(DESKTOP_SHARING_IPC.release, (event, payload = {}) => {
        const context = contextFor(event, payload);
        const selectionId = payload.selectionId;
        if (!isDesktopSharingOpaqueId(selectionId)) {
            throw new Error('Desktop sharing selection is invalid');
        }
        const criteria = { ...context, selectionId };
        if (!selections.resolve(criteria)) return { released: false };
        const released = selections.release(criteria);
        const session = event.sender?.session;
        const frameKey = displayCaptureFrameKey(event.senderFrame);
        if (released && session && frameKey) {
            broker.release({
                session,
                frameKey,
                context: {
                    kind: 'desktop',
                    shareId: context.descriptor.shareId,
                    generation: context.descriptor.generation,
                    selectionId
                }
            });
        }
        return { released };
    });

    return {
        selections,

        releaseOwner(owner) {
            return selections.releaseOwner(owner);
        },

        releaseGeneration(owner, currentGeneration) {
            return selections.releaseGeneration(owner, currentGeneration);
        },

        dispose() {
            for (const channel of Object.values(DESKTOP_SHARING_IPC)) {
                ipcMain.removeHandler?.(channel);
            }
            selections.clear();
        }
    };
}
