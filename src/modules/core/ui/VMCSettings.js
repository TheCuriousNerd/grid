// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createSettingsDisclosure } from './SettingsDisclosure.js';
import { createAvatarTrackingSettings } from './AvatarTrackingSettings.js';

/** Desktop receiver controls. Closing this view leaves the receiver running. */
export function createVMCSettings(grid) {
    const storageKey = 'vmcPort';
    const defaultPort = 39539;
    const validPort = value => Number.isInteger(value) && value >= 1024 && value <= 65535;
    let savedPort;
    try { savedPort = grid?.storage?.get?.(storageKey); } catch { /* Use the default if profile storage is unavailable. */ }
    const section = document.createElement('section');
    section.className = 'cyb-section cyb-vmc-settings';
    section.style.cssText = 'display:flex;flex-direction:column;gap:10px;margin-top:18px';
    const receiverDisclosure = createSettingsDisclosure(grid, 'vmc', 'OSC / VMC tracking');
    const hint = document.createElement('p'); hint.className = 'cyb-hint'; hint.style.margin = '0';
    hint.textContent = 'Send VMC bone rotations and facial expressions to 127.0.0.1 using the port below. Use the same VRM in your tracking app. Sharing with people in your space is controlled under Tracking & locomotion mix.';
    const label = document.createElement('label'); label.textContent = 'UDP port ';
    const port = document.createElement('input');
    port.className = 'cyb-input'; port.type = 'number'; port.min = '1024'; port.max = '65535'; port.step = '1';
    port.value = String(validPort(savedPort) ? savedPort : defaultPort); port.style.width = '110px'; port.setAttribute('aria-label', 'OSC / VMC UDP port');
    label.append(port);
    const actions = document.createElement('div'); actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
    const start = document.createElement('button'); start.type = 'button'; start.className = 'cyb-btn'; start.textContent = 'Start receiver';
    const stop = document.createElement('button'); stop.type = 'button'; stop.className = 'cyb-btn'; stop.textContent = 'Stop receiver';
    const resetPort = document.createElement('button'); resetPort.type = 'button'; resetPort.className = 'cyb-btn'; resetPort.textContent = 'Reset port';
    resetPort.title = `Reset to ${defaultPort}. Stop the receiver before changing ports.`;
    actions.append(start, stop, resetPort);
    const status = document.createElement('p'); status.className = 'cyb-hint'; status.style.margin = '0';
    status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const error = document.createElement('p'); error.className = 'cyb-hint'; error.style.cssText = 'margin:0;color:#f87171';
    error.setAttribute('role', 'alert');
    const sessionHint = document.createElement('p'); sessionHint.className = 'cyb-hint'; sessionHint.style.margin = '0';
    sessionHint.textContent = 'Stop the receiver before changing ports. Your port is remembered for this profile. Receiving starts off each session; closing Cyberdeck keeps it running.';
    receiverDisclosure.body.append(hint, label, actions, status, error, sessionHint);
    section.append(receiverDisclosure.section);
    const trackingControls = createAvatarTrackingSettings(grid);
    section.append(trackingControls.section);

    let active = false, disposed = false, timer = null, busy = '', reading = false, revision = 0;
    let receiver = null;
    const rememberPort = value => {
        if (!validPort(value) || value === savedPort) return;
        try {
            if (!grid?.storage?.set || grid.storage.set(storageKey, value) === false) throw new Error('Profile storage is unavailable.');
            savedPort = value;
        } catch (reason) { error.textContent = `Could not remember receiver port: ${reason.message}`; }
    };
    const bridge = () => {
        const api = globalThis.window?.gridDesktop?.vmc;
        return ['start', 'stop', 'status'].every(key => typeof api?.[key] === 'function') ? api : null;
    };
    const render = () => {
        const supported = !!bridge();
        port.disabled = !supported || !!busy || !receiver || receiver.running;
        resetPort.disabled = port.disabled || Number(port.value) === defaultPort;
        start.disabled = !supported || !!busy || !receiver || receiver.running;
        stop.disabled = !supported || !!busy || !receiver?.running;
        status.textContent = !supported ? 'OSC / VMC receiving requires the desktop app with VMC support.'
            : busy === 'start' ? 'Starting receiver…' : busy === 'stop' ? 'Stopping receiver…'
            : !receiver ? 'Checking receiver status…'
            : receiver.running ? `Receiving on 127.0.0.1:${receiver.port || 'active port'}` : 'Receiver stopped.';
        error.hidden = !error.textContent;
    };
    const apply = state => {
        if (typeof state?.running !== 'boolean' || state.supported === false) throw new Error('Receiver status is unavailable.');
        receiver = state;
        if (state.running && validPort(state.port)) {
            port.value = String(state.port);
            rememberPort(state.port);
        }
    };
    const schedule = () => {
        clearTimeout(timer);
        if (!active || disposed || !bridge()) return;
        timer = setTimeout(() => {
            if (!section.isConnected) { dispose(); return; }
            void refresh();
        }, 1000);
        timer.unref?.();
    };
    const refresh = async () => {
        trackingControls.refresh();
        if (disposed || !active || busy || reading || !bridge()) return;
        const token = ++revision;
        reading = true;
        try {
            const state = await bridge().status();
            if (disposed || token !== revision || !section.isConnected) return;
            apply(state);
        } catch (reason) {
            if (disposed || token !== revision || !section.isConnected) return;
            receiver = null;
            error.textContent = `Could not read receiver status: ${reason.message}`;
        } finally {
            reading = false;
            if (!disposed) { render(); schedule(); }
        }
    };
    const run = async action => {
        if (disposed || busy || !bridge()) return;
        const value = Number(port.value);
        if (action === 'start' && (!port.value.trim() || !validPort(value))) {
            error.textContent = 'Enter a whole-number port between 1024 and 65535.';
            port.setAttribute('aria-invalid', 'true'); render(); return;
        }
        ++revision; clearTimeout(timer); busy = action; error.textContent = '';
        if (action === 'start') rememberPort(value);
        port.removeAttribute('aria-invalid'); render();
        try {
            const state = await (action === 'start' ? bridge().start(value) : bridge().stop());
            if (disposed || !section.isConnected) return;
            apply(state);
        } catch (reason) {
            if (disposed || !section.isConnected) return;
            error.textContent = `Could not ${action} receiver: ${reason.message}`;
        } finally {
            busy = '';
            if (!disposed) { render(); schedule(); }
        }
    };
    start.addEventListener('click', () => { void run('start'); });
    stop.addEventListener('click', () => { void run('stop'); });
    resetPort.addEventListener('click', () => {
        if (resetPort.disabled || disposed) return;
        port.value = String(defaultPort); port.removeAttribute('aria-invalid'); error.textContent = '';
        rememberPort(defaultPort); render();
    });
    port.addEventListener('input', () => { port.removeAttribute('aria-invalid'); error.textContent = ''; render(); });
    port.addEventListener('change', () => { rememberPort(Number(port.value)); render(); });
    const dispose = () => { disposed = true; ++revision; clearTimeout(timer); };
    render();
    return {
        section,
        setActive(value) {
            active = value; ++revision; clearTimeout(timer);
            if (active && !disposed) void refresh();
        },
        dispose
    };
}
