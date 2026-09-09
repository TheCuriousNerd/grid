// core.desktops — explicit, owner-authoritative sharing of an OS window or
// display into a managed Grid window. The selected DesktopCapturerSource stays
// in Electron's main process; only the same opaque share descriptor used by the
// shared-browser transport enters a public world anchor.

import {
    SharedBrowserManager,
    createSharedBrowserDescriptor
} from '../browser/SharedBrowserManager.js';
import { parseSharedBrowserParams } from '../../../../electron/browser-sharing-policy.js';
import { captureDesktopStream } from './captureDesktopStream.js';
import { buildDesktopSharePanel } from './DesktopSharePanel.js';

export const DESKTOP_SHARE_WINDOW_KIND = 'core.desktops:share';

export const DESKTOP_SHARE_SIGNAL = Object.freeze({
    request: 'desktop-share-request',
    offer: 'desktop-share-offer',
    answer: 'desktop-share-answer',
    ice: 'desktop-share-ice',
    state: 'desktop-share-state',
    input: 'desktop-share-input',
    leave: 'desktop-share-leave'
});

export function hasDesktopShareBridge(target = globalThis) {
    const bridge = target?.gridDesktop?.desktopShare;
    return typeof bridge?.choose === 'function'
        && typeof bridge?.cancelPicker === 'function'
        && typeof bridge?.current === 'function'
        && typeof bridge?.prepare === 'function'
        && typeof bridge?.release === 'function';
}

function normalizeShareMode(value) {
    if (value === 'screen' || value === 'window') return value;
    return 'all';
}

export default {
    _windowOptions(content, descriptor, {
        owner,
        manager = this.manager,
        registration,
        panel = null
    }) {
        const disposeShare = () => {
            if (owner) {
                const anchorStillLive = manager?.isHostAnchorLive(
                    descriptor.shareId,
                    registration
                );
                const removed = manager?.unregisterHost(
                    descriptor.shareId,
                    registration,
                    { notify: !anchorStillLive }
                );
                if (removed) {
                    void globalThis.gridDesktop?.desktopShare?.cancelPicker?.(
                        descriptor
                    );
                }
                const local = this.localShares?.get(descriptor.shareId);
                if (removed
                    && !anchorStillLive
                    && local?.registration === registration) {
                    if (local.selection?.selectionId) {
                        void globalThis.gridDesktop?.desktopShare?.release?.(
                            descriptor,
                            local.selection.selectionId
                        );
                    }
                    this.localShares.delete(descriptor.shareId);
                }
            } else {
                manager?.unregisterViewer(descriptor.shareId, registration);
            }
            panel?.destroy?.();
        };

        return {
            title: 'Screen Share',
            contentPadding: false,
            content,
            width: 760,
            height: 560,
            resizable: true,
            privatePlacement: false,
            onDispose: disposeShare,
            onPlacementChange: (mode, win) => {
                if (!owner) return;
                const entityId = mode === 'world' ? win?.entityId || null : null;
                manager?.setHostEntity(descriptor.shareId, entityId, registration);
            }
        };
    },

    _buildHost(descriptor, {
        entityId = null,
        mode = 'all',
        rustDesk = false
    } = {}) {
        const manager = this.manager;
        if (!hasDesktopShareBridge()) return null;
        if (!manager?.canRegisterHost(descriptor, { entityId })) return null;

        const bridge = globalThis.gridDesktop?.desktopShare;
        const shareMode = normalizeShareMode(mode);
        let registration = null;
        let selection = null;
        let local = null;
        let selectionEpoch = 0;

        const isCurrent = () => (
            this.disabled !== true
            && manager.hosts.get(descriptor.shareId) === registration
            && this.localShares.get(descriptor.shareId) === local
        );
        const releaseSelection = async (picked = selection) => {
            const selectionId = picked?.selectionId;
            if (!selectionId) return false;
            try {
                const released = await bridge?.release?.(descriptor, selectionId);
                return released?.released === true;
            } finally {
                if (selection?.selectionId === selectionId) selection = null;
                if (local?.selection?.selectionId === selectionId) local.selection = null;
            }
        };

        const panel = buildDesktopSharePanel(globalThis.document, {
            mode: shareMode,
            rustDesk,
            onChooseSource: async (requestedMode, shareComputerAudio) => {
                if (this.disabled) {
                    return {
                        selected: false,
                        reason: 'disabled',
                        message: 'Screen sharing is disabled'
                    };
                }
                const result = await bridge?.choose?.(
                    descriptor,
                    normalizeShareMode(requestedMode),
                    shareComputerAudio
                );
                if (!result?.selected || !result.selectionId) return result;
                if (!isCurrent()) {
                    await bridge?.release?.(descriptor, result.selectionId);
                    return { selected: false, cancelled: true, reason: 'stale' };
                }
                selectionEpoch++;
                selection = result;
                local.selection = result;
                panel.setSource(result);
                await manager.setHostSurface(
                    descriptor.shareId,
                    result.selectionId,
                    registration
                );
                try {
                    const enabled = await manager.setHostShareEnabled(
                        descriptor.shareId,
                        true,
                        registration
                    );
                    if (!enabled || !isCurrent()) {
                        await releaseSelection(result);
                        await manager.setHostSurface(
                            descriptor.shareId,
                            null,
                            registration
                        );
                        panel.setSource(null);
                        return {
                            selected: false,
                            reason: 'capture-failed',
                            message: 'The selected source is not available'
                        };
                    }
                    panel.setSharing(true);
                } catch (error) {
                    await releaseSelection(result);
                    await manager.setHostSurface(descriptor.shareId, null, registration);
                    panel.setSource(null);
                    throw error;
                }
                return result;
            },
            onToggleSharing: async (enabled) => {
                if (this.disabled) return false;
                const changed = await manager.setHostShareEnabled(
                    descriptor.shareId,
                    enabled,
                    registration
                );
                if (!enabled && changed && (selection?.type === 'window' || selection?.portal === true)) {
                    const stoppedWindow = selection;
                    await releaseSelection(stoppedWindow);
                    await manager.setHostSurface(
                        descriptor.shareId,
                        null,
                        registration
                    );
                    panel.setSource(null);
                    panel.setSharing(false);
                    panel.setStatus(
                        'Sharing stopped. Choose the source again to resume.'
                    );
                    // The panel state was applied after the exact capability
                    // release; keep its generic toggle wrapper from replacing
                    // the more useful re-selection message.
                    return false;
                }
                if (enabled && !changed) {
                    panel.setStatus(
                        selection
                            ? 'The selected source is no longer available'
                            : 'Choose a source before resuming',
                        { error: true }
                    );
                }
                return changed;
            },
            onOpenRustDesk: async () => {
                if (this.disabled) {
                    return { launched: false, message: 'Screen sharing is disabled' };
                }
                return await globalThis.gridDesktop?.rustDesk?.launch?.();
            }
        });

        void Promise.resolve(bridge?.capabilities?.(descriptor)).then((capabilities) => {
            if (capabilities) panel.setAudioSupport(capabilities.audioSupported === true);
        }).catch(() => panel.setAudioSupport(false));

        registration = manager.registerHost(descriptor, panel.element, {
            entityId,
            controlSupported: false,
            keepCaptureAlive: true,
            initialShareEnabled: false,
            reconnectOnCaptureEnd: false,
            maxViewers: 4,
            onStream: (stream) => panel.setStream(stream),
            onCaptureEnded: async ({ surfaceId } = {}) => {
                const ended = local?.selection;
                if (ended?.selectionId !== surfaceId) return;
                await releaseSelection(ended);
                panel.setSource(null);
                panel.setSharing(false);
                panel.setStatus('Sharing stopped. Choose a source to share again.');
            },
            captureStream: async ({ surfaceId, descriptor: active, mediaDevices }) => {
                const prepared = await bridge?.prepare?.(surfaceId, active);
                if (!prepared?.prepared) {
                    throw new Error(
                        prepared?.reason === 'busy'
                            ? 'Another Grid capture is starting; try again'
                            : 'Choose the application window or display again'
                    );
                }
                return await captureDesktopStream(mediaDevices, prepared.shareComputerAudio === true);
            }
        });
        if (!registration) {
            panel.destroy();
            return null;
        }

        local = {
            descriptor,
            registration,
            panel,
            mode: shareMode,
            rustDesk: rustDesk === true,
            selection: null
        };
        this.localShares.set(descriptor.shareId, local);
        if (this.disabled) {
            panel.setSharing(false);
            panel.setStatus('Screen sharing is disabled');
        }

        // A core.ui or module rebuild in the same renderer generation may
        // re-adopt an owner-local selection. A full renderer/app restart cannot:
        // Electron drops selections with the old generation, so persisted
        // anchors always come back inert.
        const currentLookup = Promise.resolve(bridge?.current?.(descriptor));
        const currentLookupEpoch = selectionEpoch;
        local.currentLookup = currentLookup;
        void currentLookup.then(async (current) => {
            if (!isCurrent()) {
                const replacement = this.localShares?.get(descriptor.shareId);
                // A same-descriptor UI rebuild adopts this capability through
                // its own current() lookup. If no live replacement can do so,
                // exact-release the delayed result instead of leaking it.
                if (current?.selected
                    && current.selectionId
                    && (this.disabled || !replacement)) {
                    await bridge?.release?.(descriptor, current.selectionId);
                }
                return;
            }
            if (selectionEpoch !== currentLookupEpoch) {
                if (current?.selected && current.selectionId) {
                    await bridge?.release?.(descriptor, current.selectionId);
                }
                return;
            }
            if (!current?.selected || !current.selectionId) {
                if (registration.shareEnabled) {
                    await manager.setHostShareEnabled(
                        descriptor.shareId,
                        false,
                        registration
                    );
                    await manager.setHostSurface(
                        descriptor.shareId,
                        null,
                        registration
                    );
                    panel.setSource(null);
                    panel.setSharing(false);
                    panel.setStatus('Choose an application window or display');
                }
                return;
            }
            if (local.selection?.selectionId
                && local.selection.selectionId !== current.selectionId) {
                // current() crossed a successful Choose source transition and
                // returned the capability that was current when IPC began.
                // Exact-release that stale id; never roll the live panel back.
                await bridge?.release?.(descriptor, current.selectionId);
                return;
            }
            selection = current;
            local.selection = current;
            panel.setSource(current);
            await manager.setHostSurface(
                descriptor.shareId,
                current.selectionId,
                registration
            );
            if (!registration.shareEnabled) {
                panel.setSharing(false);
                return;
            }
            try {
                const stream = await manager.startHostCapture(descriptor.shareId, registration);
                if (!stream) throw new Error('Screen capture did not restart');
                panel.setSharing(true);
            } catch (error) {
                await manager.setHostShareEnabled(descriptor.shareId, false, registration);
                await releaseSelection(current);
                await manager.setHostSurface(descriptor.shareId, null, registration);
                panel.setSource(null);
                panel.setStatus(error?.message || 'Screen capture is unavailable', { error: true });
            }
        }).catch(() => {});

        return this._windowOptions(panel.element, descriptor, {
            owner: true,
            manager,
            registration,
            panel
        });
    },

    async onLoad(grid, ctx) {
        this.grid = grid;
        this.disabled = false;
        this.localShares = new Map();
        this.reloadShareOptions = new Map();
        for (const record of Array.isArray(ctx.previousState?.localOptions)
            ? ctx.previousState.localOptions
            : []) {
            if (typeof record?.shareId !== 'string' || !record.shareId) continue;
            this.reloadShareOptions.set(record.shareId, {
                mode: normalizeShareMode(record.mode),
                rustDesk: record.rustDesk === true
            });
        }
        this.manager = new SharedBrowserManager(grid, {
            bridge: null,
            signals: DESKTOP_SHARE_SIGNAL,
            reloadHosts: ctx.previousState?.hosts
        });
        this.manager.start();
        grid.modules.on('module:loaded', ({ id } = {}) => {
            if (id === 'core.network') this.manager?.rebindNetwork();
        });

        const ui = grid.modules.get('core.ui')?.api;
        const buildShare = (params = {}, context = {}) => {
            const descriptor = parseSharedBrowserParams(params);
            if (!descriptor || !context.entity) return null;
            const me = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            const ownerKey = context.entity.data?.owner;
            if (!me || !ownerKey) return null;
            const entityId = context.entity.id || null;
            if (me === ownerKey) {
                const existing = this.localShares.get(descriptor.shareId);
                const ownerOptions = existing
                    ? { mode: existing.mode, rustDesk: existing.rustDesk }
                    : this.reloadShareOptions.get(descriptor.shareId) || {};
                this.reloadShareOptions.delete(descriptor.shareId);
                return this._buildHost(descriptor, { entityId, ...ownerOptions });
            }

            const manager = this.manager;
            if (!manager?.canCreateViewer(descriptor, ownerKey, { entityId })) return null;
            const content = manager.createViewer(descriptor, ownerKey, {
                entityId,
                viewerOptions: {
                    label: 'Shared screen',
                    waitingText: 'Waiting for the owner to share a window or display…',
                    pausedText: 'The owner paused screen sharing.',
                    controlSupported: false,
                    videoFit: 'contain'
                }
            });
            const registration = content?._gridSharedBrowserRegistration;
            if (!content || !registration) return null;
            if (this.disabled) {
                content._gridSharedBrowserViewer?.setState?.({
                    sharing: false,
                    allowControl: false,
                    status: 'Screen sharing is disabled locally'
                });
            }
            return this._windowOptions(content, descriptor, {
                owner: false,
                manager,
                registration
            });
        };

        ctx.use(ui?.registerWindowKind?.(
            DESKTOP_SHARE_WINDOW_KIND,
            buildShare,
            {
                duplicateParams(params) {
                    return parseSharedBrowserParams(params)
                        ? createSharedBrowserDescriptor()
                        : null;
                }
            }
        ));

        const self = this;
        this.api = {
            async openShare({ mode = 'all', rustDesk = false } = {}) {
                if (self.disabled) {
                    throw new Error('Screen sharing is disabled');
                }
                if (!hasDesktopShareBridge()) {
                    throw new Error('Screen sharing needs the Grid desktop app');
                }
                if (typeof globalThis.RTCPeerConnection !== 'function') {
                    throw new Error('Screen sharing needs WebRTC');
                }
                const uiApi = self.grid.modules.get('core.ui')?.api;
                if (typeof uiApi?.createWindow !== 'function') {
                    throw new Error('Grid windows are unavailable (core.ui is not ready)');
                }
                const descriptor = createSharedBrowserDescriptor();
                const options = self._buildHost(descriptor, {
                    mode: normalizeShareMode(mode),
                    rustDesk: rustDesk === true
                });
                if (!options) throw new Error('Could not reserve a unique screen share');
                uiApi.createWindow({
                    kind: DESKTOP_SHARE_WINDOW_KIND,
                    params: descriptor,
                    ...options
                });

                const local = self.localShares.get(descriptor.shareId);
                let selected = null;
                if (rustDesk) {
                    const rustDeskBridge = globalThis.gridDesktop?.rustDesk;
                    const status = await rustDeskBridge?.status?.();
                    if (status?.supported === false) {
                        local?.panel?.setStatus(
                            'RustDesk launch is not supported on this platform',
                            { error: true }
                        );
                    } else {
                        const launched = await rustDeskBridge?.launch?.();
                        if (launched?.launched === false) {
                            local?.panel?.setStatus(
                                launched.message || 'RustDesk is not installed',
                                { error: true }
                            );
                        } else {
                            // Process spawn is earlier than native window
                            // readiness. Keep selection explicit and let the
                            // owner choose once RustDesk is visibly ready.
                            local?.panel?.setStatus(
                                'RustDesk opened. Choose source when its window appears.'
                            );
                        }
                    }
                } else {
                    selected = await local?.panel?.chooseSource?.();
                }
                return {
                    desktop: true,
                    shared: true,
                    selected: selected?.selected === true,
                    ...descriptor
                };
            }
        };

        const consoleApi = grid.modules.get('core.console')?.api;
        const runShareCommand = async ({ mode, rustDesk = false }) => {
            try {
                const opened = await this.api.openShare({ mode, rustDesk });
                consoleApi.log(
                    opened.selected
                        ? 'Opened Screen Share — place it in the world for colocated viewers'
                        : rustDesk
                            ? 'Opened RustDesk Screen Share — choose its window when ready'
                            : 'Opened Screen Share without a source; use Choose source when ready',
                    '#0f8'
                );
            } catch (error) {
                consoleApi.log(`Could not start screen sharing: ${error?.message || error}`, '#f66');
            }
        };
        consoleApi?.registerCommand?.('share', async (args = []) => {
            const modeName = String(args[0] || '').toLowerCase();
            if (modeName && !['window', 'screen', 'rustdesk'].includes(modeName)) {
                consoleApi.log('Usage: share [window|screen|rustdesk]', '#f66');
                return;
            }
            const rustDesk = modeName === 'rustdesk';
            const mode = modeName === 'screen' ? 'screen' : modeName ? 'window' : 'all';
            await runShareCommand({ mode, rustDesk });
        }, 'share [window|screen|rustdesk] — share an OS source in a placeable Grid window', {
            owner: grid.moduleId,
            category: 'Windows'
        });
        consoleApi?.registerCommand?.('screen-share', async () => {
            await runShareCommand({ mode: 'screen' });
        }, 'screen-share — share a display in a placeable Grid window', {
            owner: grid.moduleId,
            category: 'Windows'
        });
        consoleApi?.registerCommand?.('window-share', async () => {
            await runShareCommand({ mode: 'window' });
        }, 'window-share — share an application window in a placeable Grid window', {
            owner: grid.moduleId,
            category: 'Windows'
        });
    },

    async onDisable() {
        if (this.disabled) return;
        this.disabled = true;
        const bridge = globalThis.gridDesktop?.desktopShare;
        // Revoke every local stream and peer, and initiate signed pause state,
        // before awaiting any renderer/main IPC. One stalled release must not
        // leave a later share transmitting.
        const releases = [];
        for (const local of this.localShares.values()) {
            releases.push(Promise.resolve(
                bridge?.cancelPicker?.(local.descriptor)
            ).catch(() => {}));
            void this.manager?.setHostShareEnabled?.(
                local.descriptor.shareId,
                false,
                local.registration,
                { resumeProbe: true }
            );
            void this.manager?.setHostSurface?.(
                local.descriptor.shareId,
                null,
                local.registration
            );
            if (local.selection?.selectionId) {
                releases.push(Promise.resolve(
                    bridge?.release?.(
                        local.descriptor,
                        local.selection.selectionId
                    )
                ).catch(() => {}));
            }
            local.selection = null;
            local.panel.setSource(null);
            local.panel.setSharing(false);
            local.panel.setStatus('Screen sharing is disabled');
        }
        // Leave/peer-left handlers are now safe to unbind: every known viewer
        // has already had its pause notification initiated.
        this.manager?.suspend?.();
        await Promise.all(releases);
    },

    onEnable() {
        if (!this.disabled) return;
        this.disabled = false;
        this.manager?.resume?.();
        for (const local of this.localShares.values()) {
            local.panel.setStatus('Choose an application window or display');
        }
    },

    async onUnload(_grid, { reloading } = {}) {
        const manager = this.manager;
        const bridge = globalThis.gridDesktop?.desktopShare;
        // Module reload does not replace Electron's BrowserWindow generation,
        // so explicitly retire every descriptor-owned picker before carrying
        // any placed hosts into the replacement module.
        await Promise.allSettled(
            [...this.localShares.values()].map((local) =>
                Promise.resolve(bridge?.cancelPicker?.(local.descriptor)))
        );
        // Let any already-issued current() IPC resolve while its exact local
        // registration is still present. This prevents the old callback from
        // mistaking a placed-share reload handoff for terminal abandonment.
        await Promise.allSettled(
            [...this.localShares.values()]
                .map((local) => local.currentLookup)
                .filter(Boolean)
        );
        // Only a placed anchor is reconstructed after a module reload. Desktop
        // 2D windows are closed by the kind disposer, so carrying their source
        // capability would leave an invisible selection and rebuild reservation.
        const reloadableShareIds = new Set();
        if (reloading) {
            for (const local of this.localShares.values()) {
                if (manager?.isHostAnchorLive?.(
                    local.descriptor.shareId,
                    local.registration
                )) {
                    reloadableShareIds.add(local.descriptor.shareId);
                }
            }
        }
        const localOptions = [...this.localShares.values()]
            .filter((local) => reloadableShareIds.has(local.descriptor.shareId))
            .map((local) => ({
                shareId: local.descriptor.shareId,
                mode: local.mode,
                rustDesk: local.rustDesk
            }));
        const windowShareIds = new Set(
            [...this.localShares.values()]
                .filter((local) => (local.selection?.type === 'window' || local.selection?.portal === true))
                .map((local) => local.descriptor.shareId)
        );
        await Promise.allSettled(
            [...this.localShares.values()]
                .filter((local) => windowShareIds.has(local.descriptor.shareId))
                .map(async (local) => {
                    await manager?.setHostShareEnabled?.(
                        local.descriptor.shareId,
                        false,
                        local.registration
                    );
                    await manager?.setHostSurface?.(
                        local.descriptor.shareId,
                        null,
                        local.registration
                    );
                })
        );
        manager?.destroy({ notify: !reloading });
        const hosts = reloading
            ? (manager?.captureReloadState?.() || []).filter(
                (record) => reloadableShareIds.has(record?.descriptor?.shareId)
            ).map((record) => (
                windowShareIds.has(record?.descriptor?.shareId)
                    ? { ...record, shareEnabled: false, allowControl: false }
                    : record
            ))
            : null;
        const releases = [];
        for (const { descriptor, selection } of this.localShares.values()) {
            if (!selection?.selectionId
                || (reloading
                    && reloadableShareIds.has(descriptor.shareId)
                    && selection.type !== 'window' && !selection.portal)) {
                continue;
            }
            releases.push(Promise.resolve(
                bridge?.release?.(
                    descriptor,
                    selection.selectionId
                )
            ).catch(() => {}));
        }
        await Promise.all(releases);
        for (const { panel } of this.localShares.values()) panel.destroy();
        this.localShares.clear();
        this.manager = null;
        this.api = null;
        this.grid = null;
        this.reloadShareOptions = null;
        this.disabled = false;
        return reloading ? { hosts, localOptions } : undefined;
    }
};
