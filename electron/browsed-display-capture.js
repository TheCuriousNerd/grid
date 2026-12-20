// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { filterDesktopSharingSources } from './desktop-sharing-policy.js';

function contentsForFrame(webContentsModule, frame) {
    try {
        const top = frame?.top || frame;
        return top ? webContentsModule.fromFrame(top) : null;
    } catch {
        return null;
    }
}

function windowForFrame(BrowserWindowClass, webContentsModule, frame) {
    const contents = contentsForFrame(webContentsModule, frame);
    return contents ? BrowserWindowClass.fromWebContents(contents) : null;
}

function sameSource(left, right) {
    return left?.source?.id === right?.source?.id
        && left?.type === right?.type
        && left?.titleFingerprint === right?.titleFingerprint
        && (left?.type !== 'screen' || left?.displayId === right?.displayId);
}

/**
 * Build the fallback used when an arbitrary browsed page calls
 * getDisplayMedia(). All source objects remain in the Electron main process.
 */
export function createBrowsedDisplayMediaRequester({
    BrowserWindowClass,
    webContentsModule,
    desktopCapturer,
    chooseSource,
    pickerCoordinator,
    excludeSource = null,
    supportsLoopback = () => false,
    pipeWirePortal = false
} = {}) {
    if (typeof BrowserWindowClass?.fromWebContents !== 'function'
        || typeof webContentsModule?.fromFrame !== 'function'
        || typeof desktopCapturer?.getSources !== 'function'
        || typeof chooseSource !== 'function'
        || typeof pickerCoordinator?.run !== 'function'
        || typeof supportsLoopback !== 'function') {
        throw new TypeError('Browsed display capture dependencies are incomplete');
    }

    return async function requestBrowsedDisplayMedia({
        origin,
        request,
        context = 'browser'
    } = {}) {
        // On Wayland/PipeWire, each getSources() call may open the system
        // portal. This flow deliberately enumerates twice to re-identify the
        // chosen source, so it cannot safely operate through that portal.
        if (pipeWirePortal) return null;
        if (typeof origin !== 'string' || !origin || !request?.frame) return null;
        const frame = request.frame;
        const contents = contentsForFrame(webContentsModule, frame);
        const parent = contents ? BrowserWindowClass.fromWebContents(contents) : null;
        if (!parent || parent.isDestroyed?.() === true) return null;
        const expectedUrl = typeof frame.url === 'string' ? frame.url : '';

        const frameStillCurrent = () => {
            try {
                return parent.isDestroyed?.() !== true
                    && frame.isDestroyed?.() !== true
                    && frame.detached !== true
                    && frame.url === expectedUrl
                    && (typeof frame.origin !== 'string' || frame.origin === origin)
                    && windowForFrame(BrowserWindowClass, webContentsModule, frame) === parent;
            } catch {
                return false;
            }
        };
        const filterSources = (sources) => filterDesktopSharingSources(sources, {
            mode: 'all',
            // A one-shot browser grant is re-identified immediately by its
            // bounded id/type/label fingerprint. Unlike persistent Screen
            // Share selections, it does not need a stable display identity.
            requireDisplayId: false,
            excludeSource: typeof excludeSource === 'function'
                ? (source, details) => excludeSource(source, {
                    ...details,
                    owner: parent
                })
                : null
        });
        const abortController = new AbortController();
        const abortForTeardown = () => abortController.abort();
        const abortForNavigation = (details = {}) => {
            if (details.frame === frame || details.isMainFrame === true) {
                abortForTeardown();
            }
        };
        contents.on?.('did-start-navigation', abortForNavigation);
        contents.on?.('destroyed', abortForTeardown);
        contents.on?.('render-process-gone', abortForTeardown);
        try {
            const coordinated = await pickerCoordinator.run(parent, async () => {
                if (!frameStillCurrent() || abortController.signal.aborted) return null;
                let entries;
                try {
                    entries = filterSources(await desktopCapturer.getSources({
                        types: ['screen', 'window'],
                        thumbnailSize: { width: 320, height: 180 },
                        fetchWindowIcons: true
                    }));
                } catch {
                    return null;
                }
                if (!entries.length
                    || !frameStillCurrent()
                    || abortController.signal.aborted) return null;

                const audioRequested = request.audioRequested === true;
                const shareComputerAudio = audioRequested && supportsLoopback();
                const selectedSource = await chooseSource({
                    parent,
                    sources: entries.map((entry) => entry.source),
                    target: origin,
                    shared: context === 'shared browser',
                    shareComputerAudio,
                    audioUnavailable: audioRequested && !shareComputerAudio,
                    signal: abortController.signal
                });
                if (!selectedSource
                    || !frameStillCurrent()
                    || abortController.signal.aborted) return null;
                const selected = entries.find((entry) => entry.source === selectedSource);
                if (!selected) return null;

                let liveEntries;
                try {
                    liveEntries = filterSources(await desktopCapturer.getSources({
                        types: ['screen', 'window'],
                        thumbnailSize: { width: 0, height: 0 },
                        fetchWindowIcons: false
                    }));
                } catch {
                    return null;
                }
                if (!frameStillCurrent() || abortController.signal.aborted) return null;
                const live = liveEntries.find((entry) => sameSource(entry, selected));
                if (!live) return null;
                return {
                    video: live.source,
                    ...(shareComputerAudio ? { audio: 'loopback' } : {})
                };
            });
            return coordinated.acquired ? coordinated.value : null;
        } finally {
            contents.removeListener?.('did-start-navigation', abortForNavigation);
            contents.removeListener?.('destroyed', abortForTeardown);
            contents.removeListener?.('render-process-gone', abortForTeardown);
        }
    };
}
