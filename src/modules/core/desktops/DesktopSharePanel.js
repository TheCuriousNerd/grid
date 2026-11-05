const buttonStyle = [
    'flex:none',
    'padding:5px 10px',
    'border:1px solid #39424e',
    'border-radius:6px',
    'background:#222a33',
    'color:#dbe5ef',
    'font:12px system-ui,sans-serif',
    'cursor:pointer'
].join(';');

export function buildDesktopSharePanel(doc = globalThis.document, {
    mode = 'all',
    rustDesk = false,
    audioSupported = false,
    onChooseSource = null,
    onToggleSharing = null,
    onOpenRustDesk = null
} = {}) {
    const container = doc.createElement('div');
    container.style.cssText = 'display:flex;flex-direction:column;width:100%;height:100%;' +
        'min-height:0;background:#080b0f;color:#e8eef5;';

    const bar = doc.createElement('div');
    bar.style.cssText = 'display:flex;align-items:center;gap:7px;flex:none;padding:7px 9px;' +
        'background:#181d24;border-bottom:1px solid #2a3138;';

    const live = doc.createElement('span');
    live.textContent = '● READY';
    live.style.cssText = 'flex:none;color:#8ea0b4;font:700 12px system-ui,sans-serif;' +
        'letter-spacing:.04em;';

    const source = doc.createElement('span');
    source.textContent = 'No source selected';
    source.title = 'No source selected';
    source.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;' +
        'white-space:nowrap;color:#aab7c5;font:12px system-ui,sans-serif;';

    const choose = doc.createElement('button');
    choose.type = 'button';
    choose.textContent = 'Choose source';
    choose.style.cssText = buttonStyle;

    const rustDeskButton = doc.createElement('button');
    rustDeskButton.type = 'button';
    rustDeskButton.textContent = 'Open RustDesk';
    rustDeskButton.style.cssText = buttonStyle;
    rustDeskButton.hidden = rustDesk !== true;

    const pause = doc.createElement('button');
    pause.type = 'button';
    pause.textContent = 'Pause';
    pause.style.cssText = buttonStyle;

    bar.append(live, source, rustDeskButton, choose, pause);

    const stage = doc.createElement('div');
    stage.style.cssText = 'position:relative;flex:1;min-height:0;background:#030507;';

    const video = doc.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain;background:#030507;';

    const empty = doc.createElement('div');
    empty.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;' +
        'align-items:center;justify-content:center;gap:8px;padding:28px;text-align:center;' +
        'color:#8290a0;font:13px/1.45 system-ui,sans-serif;pointer-events:none;';

    const emptyTitle = doc.createElement('strong');
    emptyTitle.textContent = 'Choose an application window or display';
    emptyTitle.style.cssText = 'color:#dbe5ef;font-size:14px;';

    const emptyDetail = doc.createElement('span');
    emptyDetail.textContent = rustDesk
        ? 'Open RustDesk, then explicitly choose its window. Grid never reads RustDesk credentials.'
        : 'The source stays local. Its live video and any explicitly enabled computer audio are sent to authorized colocated viewers.';
    empty.append(emptyTitle, emptyDetail);

    const ownerNote = doc.createElement('div');
    ownerNote.textContent = 'Owner control: use the original OS window. Grid viewers are view-only.';
    ownerNote.style.cssText = 'position:absolute;left:10px;right:10px;bottom:9px;padding:6px 9px;' +
        'border:1px solid #2e3742;border-radius:7px;background:rgba(12,16,21,.86);' +
        'color:#aab7c5;font:11px system-ui,sans-serif;text-align:center;pointer-events:none;';

    stage.append(video, empty, ownerNote);
    const audioLabel = doc.createElement('label');
    audioLabel.style.cssText = 'padding:6px 10px;font:12px system-ui,sans-serif;';
    const audio = doc.createElement('input');
    audio.type = 'checkbox';
    audio.disabled = !audioSupported;
    const audioText = doc.createElement('span');
    audioText.textContent = audioSupported
        ? ' Share computer audio (including other apps). Applies when choosing a source.'
        : ' Computer audio sharing is unavailable on this platform.';
    audioLabel.append(audio, audioText);
    container.append(bar, audioLabel, stage);

    let ownerNoteTimer = null;
    let sharing = true;
    let hasStream = false;
    let destroyed = false;
    let choosing = false;
    let toggling = false;

    const updateLiveState = () => {
        if (!sharing) {
            live.textContent = '● PAUSED';
            live.style.color = '#f5b85c';
        } else if (hasStream) {
            live.textContent = '● LIVE';
            live.style.color = '#5ee7a0';
        } else {
            live.textContent = '● READY';
            live.style.color = '#8ea0b4';
        }
    };

    const setStatus = (message, { error = false } = {}) => {
        if (destroyed) return;
        if (typeof message === 'string' && message) {
            emptyTitle.textContent = message;
            emptyTitle.style.color = error ? '#ff8f8f' : '#dbe5ef';
        }
    };

    const chooseSource = async () => {
        if (destroyed || choosing || toggling || typeof onChooseSource !== 'function') return;
        choosing = true;
        choose.disabled = true;
        pause.disabled = true;
        choose.textContent = 'Choosing…';
        try {
            const selected = await onChooseSource(mode, audioSupported && audio.checked === true);
            if (selected?.selected === false
                && selected.cancelled !== true
                && selected.reason !== 'cancelled') {
                setStatus(selected.message || 'No capturable source is available', { error: true });
            }
            return selected;
        } catch (error) {
            setStatus(error?.message || 'Could not choose a source', { error: true });
            return { selected: false, reason: 'error', message: error?.message || String(error) };
        } finally {
            choosing = false;
            choose.disabled = false;
            pause.disabled = false;
            choose.textContent = source.textContent === 'No source selected'
                ? 'Choose source'
                : 'Change source';
        }
    };
    choose.addEventListener('click', chooseSource);

    pause.addEventListener('click', async () => {
        if (destroyed || choosing || toggling || typeof onToggleSharing !== 'function') return;
        toggling = true;
        pause.disabled = true;
        choose.disabled = true;
        try {
            const next = !sharing;
            const changed = await onToggleSharing(next);
            if (changed !== false) controller.setSharing(next);
        } finally {
            toggling = false;
            pause.disabled = false;
            choose.disabled = false;
        }
    });

    rustDeskButton.addEventListener('click', async () => {
        if (destroyed || typeof onOpenRustDesk !== 'function') return;
        rustDeskButton.disabled = true;
        try {
            const result = await onOpenRustDesk();
            if (result?.launched === false) {
                setStatus(result.message || 'RustDesk is not installed', { error: true });
            }
        } catch (error) {
            setStatus(error?.message || 'Could not open RustDesk', { error: true });
        } finally {
            rustDeskButton.disabled = false;
        }
    });

    const controller = {
        element: container,
        video,
        chooseSource,
        setAudioSupport(supported) {
            if (destroyed) return;
            audioSupported = supported === true;
            audio.disabled = !audioSupported;
            if (!audioSupported) audio.checked = false;
            audioText.textContent = audioSupported
                ? ' Share computer audio (including other apps). Applies when choosing a source.'
                : ' Computer audio sharing is unavailable on this platform.';
        },
        setSource(next = null) {
            if (destroyed) return;
            const name = typeof next?.name === 'string' && next.name
                ? next.name
                : 'No source selected';
            source.textContent = name;
            source.title = name;
            audio.checked = next?.shareComputerAudio === true;
            choose.textContent = name === 'No source selected' ? 'Choose source' : 'Change source';
            if (name === 'No source selected') {
                empty.style.display = 'flex';
                setStatus('Choose an application window or display');
            } else if (!video.srcObject) {
                empty.style.display = 'flex';
                setStatus(`Ready to capture ${name}`);
            }
        },
        setStream(stream) {
            if (destroyed) {
                stream?.getTracks?.().forEach((track) => track.stop());
                return;
            }
            clearTimeout(ownerNoteTimer);
            ownerNote.hidden = !stream;
            if (stream) {
                ownerNoteTimer = setTimeout(() => {
                    ownerNote.hidden = true;
                    ownerNoteTimer = null;
                }, 3000);
            }
            hasStream = !!stream;
            video.srcObject = stream || null;
            empty.style.display = stream ? 'none' : 'flex';
            updateLiveState();
            if (stream) void video.play?.().catch?.(() => {});
        },
        setSharing(enabled) {
            if (destroyed) return;
            sharing = enabled === true;
            updateLiveState();
            pause.textContent = sharing ? 'Pause' : 'Resume';
            if (!sharing) {
                empty.style.display = 'flex';
                setStatus('Sharing paused');
            }
        },
        setStatus,
        destroy() {
            destroyed = true;
            clearTimeout(ownerNoteTimer);
            video.pause?.();
            video.srcObject = null;
        }
    };

    container._gridDesktopSharePanel = controller;
    return controller;
}
