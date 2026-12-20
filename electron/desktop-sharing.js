// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import crypto from 'node:crypto';
import { supportsDesktopAudio } from './desktop-audio.js';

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
    capabilities: 'grid:desktop-sharing-capabilities',
    choose: 'grid:desktop-sharing-choose',
    cancelPicker: 'grid:desktop-sharing-cancel-picker',
    current: 'grid:desktop-sharing-current',
    prepare: 'grid:desktop-sharing-prepare',
    release: 'grid:desktop-sharing-release'
});

function descriptorFromPayload(payload) {
    return parseDesktopSharingDescriptor(payload?.descriptor || payload);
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
        shareComputerAudio: selection.shareComputerAudio === true,
        ...(selection.portal ? { portal: true } : {}),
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
    chooseSource,
    pickerCoordinator,
    auth,
    generation,
    broker,
    excludeSource = null,
    pipeWirePortal = false,
    createSelectionId = () => crypto.randomBytes(24).toString('base64url'),
    registry = null,
    platform = process.platform,
    systemVersion = process.getSystemVersion?.() || ''
} = {}) {
    if (typeof ipcMain?.handle !== 'function'
        || typeof desktopCapturer?.getSources !== 'function'
        || typeof chooseSource !== 'function'
        || typeof pickerCoordinator?.run !== 'function'
        || typeof auth !== 'function'
        || typeof generation !== 'function'
        || typeof broker?.prepare !== 'function'
        || typeof broker?.release !== 'function') {
        throw new TypeError('Desktop sharing IPC dependencies are incomplete');
    }
    const audioSupported = supportsDesktopAudio(platform, systemVersion);
    const selections = registry || createDesktopSharingSelectionRegistry({
        createSelectionId
    });
    const activePickers = new WeakMap();
    const activePickerTokens = new Set();

    const withPickerAbort = async (context, task) => {
        const token = {
            owner: context.owner,
            ownerGeneration: context.ownerGeneration,
            descriptor: context.descriptor,
            controller: new AbortController()
        };
        activePickers.set(context.owner, token);
        activePickerTokens.add(token);
        try {
            return await task(token.controller.signal);
        } finally {
            if (activePickers.get(context.owner) === token) {
                activePickers.delete(context.owner);
            }
            activePickerTokens.delete(token);
        }
    };

    const abortOwnerPicker = (owner, shouldAbort = () => true) => {
        const token = activePickers.get(owner);
        if (!token || !shouldAbort(token)) return false;
        activePickers.delete(owner);
        activePickerTokens.delete(token);
        token.controller.abort();
        return true;
    };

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

    ipcMain.handle(DESKTOP_SHARING_IPC.capabilities, (event, payload = {}) => {
        contextFor(event, payload);
        return { audioSupported };
    });

    ipcMain.handle(DESKTOP_SHARING_IPC.choose, async (event, payload = {}) => {
        const context = contextFor(event, payload);
        if (payload.shareComputerAudio === true && !audioSupported) {
            return rendererSelection(null, {
                reason: 'audio-unsupported',
                message: 'Computer audio sharing requires macOS 13 or later, Windows, or Linux with PulseAudio.'
            });
        }
        const chooseTask = async (pickerSignal) => {
            if (pickerSignal.aborted) {
                return rendererSelection(null, { cancelled: true, reason: 'stale' });
            }
            const expectedSelectionId = selections.current(context)?.selectionId || null;
            const mode = normalizeDesktopSharingMode(payload.mode, 'all');
            const types = pipeWirePortal ? ['screen', 'window'] : desktopSharingSourceTypes(mode);
            const shareComputerAudio = audioSupported && payload.shareComputerAudio === true;
            let entries;
            try {
                const sources = await desktopCapturer.getSources({
                    types,
                    thumbnailSize: { width: 320, height: 180 },
                    fetchWindowIcons: true
                });
                if (pickerSignal.aborted || !ownerStillCurrent(context)) {
                    return rendererSelection(null, { cancelled: true, reason: 'stale' });
                }
                entries = filterDesktopSharingSources(sources, {
                    mode: pipeWirePortal ? 'all' : mode,
                    requireDisplayId: !pipeWirePortal,
                    excludeSource: typeof excludeSource === 'function'
                        ? (source, details) => excludeSource(source, {
                            ...details,
                            owner: context.owner
                        })
                        : null
                });
            } catch {
                if (pickerSignal.aborted || !ownerStillCurrent(context)) {
                    return rendererSelection(null, { cancelled: true, reason: 'stale' });
                }
                throw new Error('Could not enumerate shareable screens and windows');
            }
            if (!entries.length || (pipeWirePortal && entries.length !== 1)) {
                return rendererSelection(null, {
                    reason: 'unavailable',
                    message: 'No capturable screens or windows are available'
                });
            }

            let selectedSource;
            try {
                selectedSource = await chooseSource({
                    parent: context.owner,
                    sources: entries.map((entry) => entry.source),
                    target: 'Grid',
                    shareComputerAudio,
                    privacyMessage: 'Everything visible inside the selected source can be shared with authorized viewers.',
                    signal: pickerSignal
                });
            } catch {
                if (pickerSignal.aborted || !ownerStillCurrent(context)) {
                    return rendererSelection(null, { cancelled: true, reason: 'stale' });
                }
                throw new Error('Could not open the screen-sharing picker');
            }
            if (pickerSignal.aborted || !ownerStillCurrent(context)) {
                return rendererSelection(null, { cancelled: true, reason: 'stale' });
            }
            const entry = entries.find((candidate) => candidate.source === selectedSource);
            if (!entry) {
                return rendererSelection(null, { cancelled: true, reason: 'cancelled' });
            }
            const currentSelectionId = selections.current(context)?.selectionId || null;
            if (currentSelectionId !== expectedSelectionId) {
                return rendererSelection(null, { cancelled: true, reason: 'stale' });
            }

            if (pipeWirePortal) {
                const selection = selections.select({
                    ...context, mode, source: entry.source, sourceType: entry.type,
                    label: entry.label, shareComputerAudio, portal: true
                });
                if (!selection) throw new Error('Too many desktop shares are selected');
                return rendererSelection(selection);
            }

            // The picker may stay open while windows close, rename, or reuse an
            // OS handle. Re-enumerate and require the exact id/type/title
            // fingerprint before minting a renderer capability.
            let liveEntries;
            try {
                const liveSources = await desktopCapturer.getSources({
                    types,
                    thumbnailSize: { width: 0, height: 0 },
                    fetchWindowIcons: false
                });
                if (pickerSignal.aborted || !ownerStillCurrent(context)) {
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
                if (pickerSignal.aborted || !ownerStillCurrent(context)) {
                    return rendererSelection(null, { cancelled: true, reason: 'stale' });
                }
                return rendererSelection(null, {
                    reason: 'unavailable',
                    message: 'The selected source could not be verified'
                });
            }
            const liveEntry = liveEntries.find((candidate) => (
                candidate.source?.id === entry.source?.id
                && candidate.type === entry.type
                && candidate.titleFingerprint === entry.titleFingerprint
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
                shareComputerAudio,
                source: liveEntry.source,
                sourceType: liveEntry.type,
                label: liveEntry.label
            });
            if (!selection) throw new Error('Too many desktop shares are selected');
            return rendererSelection(selection);
        };
        const coordinated = await pickerCoordinator.run(
            context.owner,
            () => withPickerAbort(context, chooseTask)
        );
        if (!coordinated.acquired) {
            return rendererSelection(null, {
                reason: 'busy',
                message: 'A source picker is already open for this Grid window'
            });
        }
        return coordinated.value;
    });

    ipcMain.handle(DESKTOP_SHARING_IPC.cancelPicker, (event, payload = {}) => {
        const context = contextFor(event, payload);
        const cancelled = abortOwnerPicker(
            context.owner,
            (token) => (
                token.ownerGeneration === context.ownerGeneration
                && token.descriptor.shareId === context.descriptor.shareId
                && token.descriptor.generation === context.descriptor.generation
            )
        );
        return { cancelled };
    });

    ipcMain.handle(DESKTOP_SHARING_IPC.current, (event, payload = {}) => {
        const context = contextFor(event, payload);
        return rendererSelection(selections.current(context));
    });

    ipcMain.handle(DESKTOP_SHARING_IPC.prepare, async (event, payload = {}) => {
        const context = contextFor(event, payload);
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
            if (selected.portal) {
                // The OS portal already authorized this exact object. Reopening
                // it would ask again and could silently select a different source.
                entries = [{ source: selected.source, type: selected.sourceType,
                    titleFingerprint: selected.titleFingerprint, displayId: selected.displayId }];
            } else {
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
            }
        } catch {
            return { prepared: false, reason: 'source-unavailable' };
        }
        if (!ownerStillCurrent(context) || !selections.resolve(criteria)) {
            return { prepared: false, reason: 'stale' };
        }
        const liveEntry = entries.find((candidate) => (
            candidate.source?.id === selected.source?.id
            && candidate.type === selected.sourceType
            && candidate.titleFingerprint === selected.titleFingerprint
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
                    return { video: liveEntry.source,
                        ...(authorized.shareComputerAudio && audioSupported
                            ? { audio: 'loopback' } : {}) };
                }
            });
        } catch {
            return { prepared: false, reason: 'busy' };
        }
        return { prepared: true, shareComputerAudio: selected.shareComputerAudio === true };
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
            abortOwnerPicker(owner);
            return selections.releaseOwner(owner);
        },

        releaseGeneration(owner, currentGeneration) {
            abortOwnerPicker(
                owner,
                (token) => token.ownerGeneration !== currentGeneration
            );
            return selections.releaseGeneration(owner, currentGeneration);
        },

        dispose() {
            for (const token of [...activePickerTokens]) {
                activePickers.delete(token.owner);
                activePickerTokens.delete(token);
                token.controller.abort();
            }
            for (const channel of Object.values(DESKTOP_SHARING_IPC)) {
                ipcMain.removeHandler?.(channel);
            }
            selections.clear();
        }
    };
}
