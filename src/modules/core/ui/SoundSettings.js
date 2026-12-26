// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Hardware settings for the Cyberdeck's Settings → Hardware sub-tab.
 *
 * Controllers lists every normalized core.input device and edits its mapping.
 * Sound controls how loud everything is and how voice chat talks. Camera
 * enumerates video devices and provides a deliberately local preview/test;
 * browser sites still choose their own device after Grid's per-site prompt.
 * The levels are three scalars — master, everything-but-voice, and voice —
 * because those are the three signal paths Grid can actually attenuate
 * separately. Every one of them is applied by core.audio and core.voice off
 * the shared settings:changed event, so a second open deck and a placed copy
 * follow along without this pane knowing they exist.
 *
 * The push-to-talk key itself is NOT edited here. It is a keybind like any
 * other and lives in Settings → Keybinds; this pane shows which key it is
 * (or that it has none) so the mode is never on with no way to talk.
 */

import { formatKeyName } from './HelpContent.js';
import {
    AUDIO_INPUT_DEVICE_SETTING,
    AUDIO_OUTPUT_DEVICE_SETTING,
    MASTER_VOLUME_SETTING,
    MEDIA_VOLUME_SETTING,
    PUSH_TO_TALK_ACTION,
    PUSH_TO_TALK_MODE,
    VOICE_ACTIVITY_MODE,
    VOICE_TRANSMIT_MODE_SETTING,
    VOICE_VOLUME_SETTING,
    normalizeDeviceId,
    normalizeTransmitMode,
    normalizeVolume
} from '../../../core/soundPreferences.js';

const SYSTEM_DEFAULT_LABEL = 'System default';
export const CAMERA_INPUT_DEVICE_SETTING = 'cameraInputDeviceId';

/** Percent for people, 0..1 for storage. */
export function volumeToPercent(value, fallback = 1) {
    return Math.round(normalizeVolume(value, fallback) * 100);
}

export function percentToVolume(value) {
    const percent = Number(value);
    return Number.isFinite(percent) ? Math.min(1, Math.max(0, percent / 100)) : 1;
}

/**
 * The devices worth offering, in the shape the selects want.
 *
 * Labels are empty until the page has been granted microphone access at least
 * once — that is a privacy rule, not a failure — so an unlabelled device is
 * given a positional name rather than shown as a blank row.
 */
export function describeDevices(devices = [], kind = 'audioinput') {
    const matching = (Array.isArray(devices) ? devices : [])
        .filter((device) => device?.kind === kind);
    return matching.map((device, index) => ({
        deviceId: String(device.deviceId || ''),
        label: String(device.label || '').trim()
            || (device.deviceId === 'default'
                ? SYSTEM_DEFAULT_LABEL
                : `${kind === 'audioinput'
                    ? 'Microphone'
                    : kind === 'videoinput' ? 'Camera' : 'Speakers'} ${index + 1}`)
    })).filter((device) => device.deviceId !== '');
}

/** The key bound to push-to-talk, or null when the user has not set one. */
export function pushToTalkKeys(grid) {
    const bindings = grid.modules.get('core.input')?.api?.getBindings?.() || [];
    return bindings
        .filter(({ action }) => action === PUSH_TO_TALK_ACTION)
        .map(({ key }) => key);
}

export function createHardwarePane(grid, { notify = null } = {}) {
    const pane = document.createElement('div');
    pane.className = 'cyb-settings-pane cyb-hardware cyb-sound';
    // A pane can be replaced while its settings read is still pending. Mark it
    // immediately so the async fill never attaches controls/subscriptions late.
    pane._dispose = () => {
        pane._hardwareDisposed = true;
        pane._disposeHardware?.();
    };
    pane._ready = fillHardwarePane(grid, pane, { notify });
    return pane;
}

// Compatibility for modules/tests that imported the old helper by name. The
// persisted Settings tab id is migrated separately in SettingsView.
export const createSoundPane = createHardwarePane;

async function fillHardwarePane(grid, pane, { notify }) {
    const settings = await grid.modules.get('core.storage')?.api?.getUserSettings?.() || {};
    if (pane._hardwareDisposed) return;
    // Resolved at call time: these listeners outlive a core.storage reload,
    // and a captured module would write into the dead instance.
    const write = (key, value) =>
        grid.modules.get('core.storage')?.api?.setUserSetting?.(key, value);
    const announce = (key, value) => grid.modules.emit('settings:changed', { key, value });
    const say = (message, duration) => {
        if (notify) notify(message, duration);
        else grid.modules.get('core.ui')?.api?.showNotification?.(message, duration);
    };

    const makeGroup = (heading) => {
        const group = document.createElement('div');
        group.className = 'cyb-hardware-group';
        const label = document.createElement('div');
        label.className = 'cyb-hardware-group-heading';
        label.textContent = heading;
        group.appendChild(label);
        pane.appendChild(group);
        return group;
    };

    const makeSection = (group, heading) => {
        const section = document.createElement('div');
        section.className = 'cyb-settings-section';
        const label = document.createElement('div');
        label.className = 'cyb-settings-heading';
        label.textContent = heading;
        section.appendChild(label);
        group.appendChild(section);
        return section;
    };

    const disposeInputDevices = appendInputDevices(grid, {
        makeGroup,
        makeSection,
        say
    });

    // A level: slider plus a live percentage. `input` previews without
    // writing (the same shape the colour pickers use), `change` commits.
    const levelRow = (section, key, label, description) => {
        const row = settingRow(label, description, 'label');
        const value = document.createElement('span');
        value.className = 'cyb-sound-level';

        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = '0';
        slider.max = '100';
        slider.step = '1';
        slider.className = 'cyb-sound-slider';
        slider.dataset.settingKey = key;
        slider.value = String(volumeToPercent(settings[key], 1));
        slider.setAttribute('aria-label', label);
        value.textContent = `${slider.value}%`;

        slider.addEventListener('input', () => {
            value.textContent = `${Math.round(Number(slider.value) || 0)}%`;
            announce(key, percentToVolume(slider.value));
        });
        slider.addEventListener('change', async () => {
            const level = percentToVolume(slider.value);
            await write(key, level);
            announce(key, level);
        });

        row.append(slider, value);
        section.appendChild(row);
        return slider;
    };

    const soundGroup = makeGroup('Sound');
    const levels = makeSection(soundGroup, 'Volume');
    levelRow(
        levels,
        MASTER_VOLUME_SETTING,
        'Master',
        'Everything Grid plays, including other people\'s voices.'
    );
    levelRow(
        levels,
        MEDIA_VOLUME_SETTING,
        'Apps and media',
        'World sounds, video and audio you place, and media screens. '
        + 'Browser panels have no volume of their own — they go silent at zero '
        + 'and are otherwise muted per tab from the panel.'
    );
    levelRow(
        levels,
        VOICE_VOLUME_SETTING,
        'Voice chat',
        'How loud other people are in a call. Your own microphone level is not affected.'
    );

    const devices = makeSection(soundGroup, 'Devices');
    const inputSelect = deviceRow(
        devices,
        AUDIO_INPUT_DEVICE_SETTING,
        'Microphone',
        'Which device Grid records from. Changing this moves a call you are already in.'
    );
    const outputSelect = deviceRow(
        devices,
        AUDIO_OUTPUT_DEVICE_SETTING,
        'Speakers',
        'Which device Grid plays through.'
    );
    const devicesNote = document.createElement('div');
    devicesNote.className = 'cyb-settings-description cyb-sound-devices-note';
    devices.appendChild(devicesNote);

    const voice = makeSection(soundGroup, 'Voice Chat');
    const modeRow = settingRow(
        'Transmission',
        'Voice activated opens the microphone whenever you speak. '
        + 'Push to talk only sends while you hold the key.',
        'label'
    );
    const mode = document.createElement('select');
    mode.className = 'cyb-settings-select cyb-sound-transmit-mode';
    mode.setAttribute('aria-label', 'How your microphone transmits');
    for (const [value, label] of [
        [VOICE_ACTIVITY_MODE, 'Voice activated'],
        [PUSH_TO_TALK_MODE, 'Push to talk']
    ]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        mode.appendChild(option);
    }
    mode.value = normalizeTransmitMode(settings[VOICE_TRANSMIT_MODE_SETTING]);
    modeRow.append(mode);
    voice.appendChild(modeRow);

    // What the mode is worth right now. Push to talk with no key bound sends
    // nothing at all, which is a silence with no visible cause unless it is
    // said out loud here.
    const keyNote = document.createElement('div');
    keyNote.className = 'cyb-settings-description cyb-sound-ptt-key';
    const describeKey = () => {
        if (mode.value !== PUSH_TO_TALK_MODE) {
            keyNote.textContent = '';
            keyNote.hidden = true;
            return;
        }
        keyNote.hidden = false;
        const keys = pushToTalkKeys(grid);
        keyNote.textContent = keys.length
            ? `Hold ${keys.map(formatKeyName).join(' or ')}, or the round microphone button, to talk. `
                + 'Change the key in Settings → Keybinds.'
            : 'No push-to-talk key is set yet — hold the round microphone button to talk, '
                + 'or bind "Push to talk (hold)" in Settings → Keybinds.';
    };
    describeKey();
    voice.appendChild(keyNote);

    mode.addEventListener('change', async () => {
        const value = normalizeTransmitMode(mode.value);
        mode.value = value;
        await write(VOICE_TRANSMIT_MODE_SETTING, value);
        announce(VOICE_TRANSMIT_MODE_SETTING, value);
        describeKey();
        if (value === PUSH_TO_TALK_MODE && pushToTalkKeys(grid).length === 0) {
            say('Push to talk: hold the round microphone button, or bind a key in Settings → Keybinds',
                4500);
        }
    });

    const disposeMicrophone = appendMicrophoneToggle(grid, voice, { say });

    const cameraGroup = makeGroup('Camera');
    const cameras = makeSection(cameraGroup, 'Video device');
    const cameraSelect = deviceRow(
        cameras,
        CAMERA_INPUT_DEVICE_SETTING,
        'Camera',
        'Choose the camera used by the local test below. Browser pages ask separately '
        + 'and can offer their own device picker.'
    );
    const cameraNote = document.createElement('div');
    cameraNote.className = 'cyb-settings-description cyb-hardware-camera-note';
    cameras.appendChild(cameraNote);
    const disposeCamera = appendCameraTest(cameraGroup, cameraSelect, { say });
    pane._disposeHardware = () => {
        disposeCamera();
        disposeMicrophone();
        disposeInputDevices();
    };

    // Devices last: enumerating them is the only asynchronous part, and the
    // rest of the pane should not wait behind a permission prompt.
    await fillDeviceSelects(grid, {
        inputSelect,
        outputSelect,
        cameraSelect,
        devicesNote,
        cameraNote,
        settings,
        write,
        announce
    });
}

const AXIS_TARGET_OPTIONS = [
    ['move-x', 'Move left / right'],
    ['move-y', 'Move forward / back'],
    ['look-x', 'Look left / right'],
    ['look-y', 'Look up / down']
];

function appendOption(select, value, label) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
    return option;
}

function axisBindingValue(binding) {
    return binding?.target ? `${binding.target}:${binding.invert === true ? '1' : '0'}` : '';
}

function parseAxisBinding(value, previous = null) {
    if (!value) return { target: null, invert: false, deadzone: previous?.deadzone ?? 0.15 };
    const separator = value.lastIndexOf(':');
    const target = separator >= 0 ? value.slice(0, separator) : value;
    return {
        target,
        invert: separator >= 0 && value.slice(separator + 1) === '1',
        deadzone: previous?.deadzone ?? 0.15
    };
}

/** Live controller/peripheral mapping surface for Settings → Hardware. */
function appendInputDevices(grid, { makeGroup, makeSection, say }) {
    const group = makeGroup('Controllers & Input Devices');
    const section = makeSection(group, 'Connected devices');
    const intro = document.createElement('div');
    intro.className = 'cyb-settings-description';
    intro.textContent = 'Gamepads appear after you press a button. Hardware adapter modules can add '
        + 'accessibility controls, MIDI, HID, serial, and other peripherals here without exposing raw devices.';
    section.appendChild(intro);

    const list = document.createElement('div');
    list.className = 'cyb-input-device-list';
    section.appendChild(list);

    const liveInput = () => grid.modules.get('core.input')?.api || null;
    const render = () => {
        list.innerHTML = '';
        const input = liveInput();
        if (!input?.getDevices) {
            const unavailable = document.createElement('div');
            unavailable.className = 'cyb-settings-description';
            unavailable.textContent = 'Input device support is unavailable.';
            list.appendChild(unavailable);
            return;
        }
        const devices = input.getDevices();
        if (devices.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'cyb-settings-description cyb-input-device-empty';
            const support = input.getDeviceSupport?.();
            empty.textContent = support?.gamepad === false
                ? 'This build cannot read browser gamepads. Adapter-backed peripherals will still appear here.'
                : 'No controller is active. Connect one and press a button, or enable a hardware adapter module.';
            list.appendChild(empty);
            return;
        }

        for (const device of devices) {
            const profile = input.getDeviceMapping?.(device.id);
            if (!profile) continue;
            const card = document.createElement('div');
            card.className = 'cyb-input-device-card';
            card.dataset.deviceId = device.id;

            const header = document.createElement('div');
            header.className = 'cyb-input-device-header';
            const identity = document.createElement('div');
            identity.className = 'cyb-input-device-identity';
            const name = document.createElement('div');
            name.className = 'cyb-input-device-name';
            name.textContent = device.name;
            const meta = document.createElement('div');
            meta.className = 'cyb-settings-description cyb-input-device-meta';
            const layout = device.mapping === 'standard' ? 'standard layout' : 'custom/raw layout';
            meta.textContent = `${device.type} · ${layout} · ${profile.customized ? 'custom mapping' : 'default mapping'}`;
            identity.append(name, meta);
            const reset = document.createElement('button');
            reset.type = 'button';
            reset.className = 'cyb-btn cyb-btn-small cyb-input-device-reset';
            reset.textContent = 'Reset mapping';
            reset.disabled = !profile.customized;
            reset.addEventListener('click', () => {
                const live = liveInput();
                if (!live?.resetDeviceMapping?.(device.id)) return;
                say(`${device.name} mapping reset`, 2500);
                render();
            });
            header.append(identity, reset);
            card.appendChild(header);

            if (device.axes.length > 0) {
                const axes = document.createElement('details');
                axes.className = 'cyb-input-device-controls';
                axes.open = true;
                const summary = document.createElement('summary');
                summary.textContent = `Axes (${device.axes.length})`;
                axes.appendChild(summary);
                device.axes.forEach((control, index) => {
                    const row = settingRow(control.label, null, 'label');
                    row.className += ' cyb-input-device-control';
                    const select = document.createElement('select');
                    select.className = 'cyb-settings-select cyb-input-device-axis';
                    select.dataset.deviceId = device.id;
                    select.dataset.controlIndex = String(index);
                    select.setAttribute('aria-label', `${device.name}: ${control.label}`);
                    appendOption(select, '', 'Unmapped');
                    for (const [target, label] of AXIS_TARGET_OPTIONS) {
                        appendOption(select, `${target}:0`, label);
                        appendOption(select, `${target}:1`, `${label} (inverted)`);
                    }
                    select.value = axisBindingValue(profile.mapping.axes[index]);
                    select.addEventListener('change', () => {
                        const live = liveInput();
                        const current = live?.getDeviceMapping?.(device.id);
                        if (!current) return;
                        current.mapping.axes[index] = parseAxisBinding(
                            select.value,
                            current.mapping.axes[index]
                        );
                        live.setDeviceMapping?.(device.id, current.mapping);
                        render();
                    });
                    row.appendChild(select);
                    axes.appendChild(row);
                });
                card.appendChild(axes);
            }

            if (device.buttons.length > 0) {
                const buttons = document.createElement('details');
                buttons.className = 'cyb-input-device-controls';
                const summary = document.createElement('summary');
                summary.textContent = `Buttons (${device.buttons.length})`;
                buttons.appendChild(summary);
                const actions = input.getActions?.() || [];
                device.buttons.forEach((control, index) => {
                    const row = settingRow(control.label, null, 'label');
                    row.className += ' cyb-input-device-control';
                    const select = document.createElement('select');
                    select.className = 'cyb-settings-select cyb-input-device-button';
                    select.dataset.deviceId = device.id;
                    select.dataset.controlIndex = String(index);
                    select.setAttribute('aria-label', `${device.name}: ${control.label}`);
                    appendOption(select, '', 'Unmapped');
                    const mapped = profile.mapping.buttons[index];
                    const choices = mapped && !actions.includes(mapped) ? [...actions, mapped] : actions;
                    for (const action of choices) appendOption(select, action, action);
                    select.value = mapped || '';
                    select.addEventListener('change', () => {
                        const live = liveInput();
                        const current = live?.getDeviceMapping?.(device.id);
                        if (!current) return;
                        current.mapping.buttons[index] = select.value || null;
                        live.setDeviceMapping?.(device.id, current.mapping);
                        render();
                    });
                    row.appendChild(select);
                    buttons.appendChild(row);
                });
                card.appendChild(buttons);
            }

            const scope = document.createElement('div');
            scope.className = 'cyb-settings-description cyb-input-device-scope';
            scope.textContent = 'This mapping is saved for this device profile and applies to every matching device.';
            card.appendChild(scope);
            list.appendChild(card);
        }
    };

    const events = [
        'input-device:connected',
        'input-device:disconnected',
        'input-device:mapping-changed'
    ];
    for (const event of events) grid.modules.on?.(event, render);
    const onModuleChanged = ({ id } = {}) => {
        if (id === 'core.input') render();
    };
    grid.modules.on?.('module:loaded', onModuleChanged);
    grid.modules.on?.('module:reloaded', onModuleChanged);
    grid.modules.on?.('module:unloaded', onModuleChanged);
    render();

    return () => {
        for (const event of events) grid.modules.off?.(event, render);
        grid.modules.off?.('module:loaded', onModuleChanged);
        grid.modules.off?.('module:reloaded', onModuleChanged);
        grid.modules.off?.('module:unloaded', onModuleChanged);
    };
}

/** Label + description + control, matching every other settings row. */
function settingRow(label, description, tag = 'div') {
    const row = document.createElement(tag);
    row.className = 'cyb-settings-row';

    const text = document.createElement('div');
    text.className = 'cyb-settings-row-text';
    const name = document.createElement('div');
    name.textContent = label;
    text.appendChild(name);
    if (description) {
        const desc = document.createElement('div');
        desc.className = 'cyb-settings-description';
        desc.textContent = description;
        text.appendChild(desc);
    }

    row.appendChild(text);
    return row;
}

function deviceRow(section, key, label, description) {
    const row = settingRow(label, description, 'label');
    const select = document.createElement('select');
    select.className = 'cyb-settings-select cyb-sound-device';
    select.dataset.settingKey = key;
    select.setAttribute('aria-label', label);
    select.disabled = true; // enabled once the device list is known
    const option = document.createElement('option');
    option.value = '';
    option.textContent = SYSTEM_DEFAULT_LABEL;
    option.selected = true;
    select.appendChild(option);
    row.append(select);
    section.appendChild(row);
    return select;
}

async function fillDeviceSelects(grid, {
    inputSelect,
    outputSelect,
    cameraSelect,
    devicesNote,
    cameraNote,
    settings,
    write,
    announce
}) {
    const media = globalThis.navigator?.mediaDevices;
    const canSelectOutput =
        grid.modules.get('core.audio')?.api?.canSelectOutputDevice?.() === true;

    if (typeof media?.enumerateDevices !== 'function') {
        devicesNote.textContent =
            'This build cannot list hardware devices, so Grid uses whatever the system picked.';
        cameraNote.textContent = 'This build cannot list cameras.';
        return;
    }

    let devices = [];
    try {
        devices = await media.enumerateDevices();
    } catch (error) {
        devicesNote.textContent = `Hardware devices could not be listed: ${error?.message || error}`;
        cameraNote.textContent = devicesNote.textContent;
        return;
    }

    const fill = (select, kind, key, enabled) => {
        const stored = normalizeDeviceId(settings[key]);
        const listed = describeDevices(devices, kind);
        select.innerHTML = '';
        const system = document.createElement('option');
        system.value = '';
        system.textContent = SYSTEM_DEFAULT_LABEL;
        system.selected = stored === '';
        select.appendChild(system);
        for (const device of listed) {
            const option = document.createElement('option');
            option.value = device.deviceId;
            option.textContent = device.label;
            option.selected = device.deviceId === stored;
            select.appendChild(option);
        }
        // A device that has been unplugged since it was chosen is no longer in
        // the list; saying so beats silently showing "System default" while
        // the stored id is still what everything tries to open.
        if (stored && !listed.some((device) => device.deviceId === stored)) {
            const missing = document.createElement('option');
            missing.value = stored;
            missing.textContent = 'Previously chosen device (not connected)';
            missing.selected = true;
            select.appendChild(missing);
        }
        select.value = stored;
        select.disabled = !enabled;
        select.addEventListener('change', async () => {
            const value = normalizeDeviceId(select.value);
            await write(key, value);
            announce(key, value);
        });
        return listed;
    };

    const inputs = fill(inputSelect, 'audioinput', AUDIO_INPUT_DEVICE_SETTING, true);
    fill(outputSelect, 'audiooutput', AUDIO_OUTPUT_DEVICE_SETTING, canSelectOutput);
    const cameras = fill(cameraSelect, 'videoinput', CAMERA_INPUT_DEVICE_SETTING, true);

    const notes = [];
    if (!canSelectOutput) {
        notes.push('This build cannot choose an output device, so Grid follows the system default.');
    }
    // Device labels stay blank until the page has held a microphone once.
    if (inputs.length > 0 && inputs.every((device) => !device.label.match(/[a-z]/i))) {
        notes.push('Turn the microphone on once to see real device names.');
    }
    devicesNote.textContent = notes.join(' ');
    cameraNote.textContent = cameras.length === 0
        ? 'No camera is currently available.'
        : 'Testing is local to this Settings pane and stops when you leave it.';
}

/**
 * A local camera preview gives the Hardware choice an honest consumer without
 * granting any site access. Capture starts only on this button and every track
 * is stopped when the test ends or the pane is replaced.
 */
function appendCameraTest(section, cameraSelect, { say }) {
    const row = settingRow(
        'Camera test',
        'Preview the selected camera locally. Nothing is sent or recorded.'
    );
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cyb-hardware-camera-test';
    button.textContent = 'Test camera';
    button.disabled = typeof globalThis.navigator?.mediaDevices?.getUserMedia !== 'function';
    row.appendChild(button);

    const preview = document.createElement('video');
    preview.className = 'cyb-hardware-camera-preview';
    preview.autoplay = true;
    preview.muted = true;
    preview.playsInline = true;
    preview.hidden = true;
    section.append(row, preview);

    let stream = null;
    let disposed = false;
    let requestGeneration = 0;
    const stopTracks = (target) => {
        for (const track of target?.getTracks?.() || []) {
            try { track.stop(); } catch { /* already ended */ }
        }
    };
    const stop = () => {
        requestGeneration++;
        stopTracks(stream);
        stream = null;
        preview.srcObject = null;
        preview.hidden = true;
        button.textContent = 'Test camera';
    };

    button.addEventListener('click', async () => {
        if (stream) {
            stop();
            return;
        }
        const media = globalThis.navigator?.mediaDevices;
        if (typeof media?.getUserMedia !== 'function') return;
        const generation = ++requestGeneration;
        button.disabled = true;
        try {
            const deviceId = normalizeDeviceId(cameraSelect.value);
            const nextStream = await media.getUserMedia({
                audio: false,
                video: deviceId ? { deviceId: { exact: deviceId } } : true
            });
            if (disposed || generation !== requestGeneration) {
                stopTracks(nextStream);
                return;
            }
            stream = nextStream;
            preview.srcObject = stream;
            preview.hidden = false;
            button.textContent = 'Stop camera test';
            await preview.play?.();
        } catch (error) {
            stop();
            if (!disposed) say(`Camera unavailable: ${error?.message || error}`, 4000);
        } finally {
            if (!disposed) button.disabled = false;
        }
    });

    return () => {
        disposed = true;
        stop();
    };
}

/**
 * The microphone's own on/off. Push to talk gates a microphone that is already
 * open, so without this the mode has nothing to gate until a party or a call
 * happens to turn it on.
 *
 * Returns a teardown for the subscriptions below.
 */
function appendMicrophoneToggle(grid, section, { say }) {
    const row = settingRow(
        'Microphone',
        'Turn your microphone on to talk. Granting access is also what lets Grid '
        + 'show real device names above.'
    );
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'cyb-sound-mic-toggle';
    row.append(box);
    section.appendChild(row);

    const MIC_EVENTS = ['microphone-enabled', 'microphone-disabled'];
    const sync = () => {
        const api = grid.modules.get('core.voice')?.api;
        box.checked = api?.isEnabled?.() === true;
        box.disabled = !api?.enableMicrophone;
        box.title = box.disabled ? 'The voice module is unavailable' : '';
    };

    // core.ui loads before core.voice, and core.voice can reload on its own
    // afterwards. Resolving the module once would leave this control disabled
    // for the life of the pane and listening to an api object that is gone, so
    // both the state and the subscription are renewed whenever it changes.
    //
    // The events matter because this checkbox is not the only thing that turns
    // the microphone on — the round push-to-talk button drives the same state.
    let bound = null;
    const rebind = () => {
        for (const event of MIC_EVENTS) bound?.off?.(event, sync);
        bound = grid.modules.get('core.voice')?.api || null;
        for (const event of MIC_EVENTS) bound?.on?.(event, sync);
        sync();
    };
    rebind();

    const onModuleChanged = ({ id } = {}) => {
        if (id === 'core.voice') rebind();
    };
    grid.modules.on?.('module:loaded', onModuleChanged);
    grid.modules.on?.('module:unloaded', onModuleChanged);

    box.addEventListener('change', async () => {
        // Read the module live: this listener outlives a core.voice reload.
        const api = grid.modules.get('core.voice')?.api;
        if (!api) return;
        if (!box.checked) {
            api.disableMicrophone?.();
            return;
        }
        try {
            await api.enableMicrophone?.();
        } catch (error) {
            box.checked = false;
            say(`Microphone unavailable: ${error?.message || error}`, 4000);
        }
    });

    return () => {
        grid.modules.off?.('module:loaded', onModuleChanged);
        grid.modules.off?.('module:unloaded', onModuleChanged);
        for (const event of MIC_EVENTS) bound?.off?.(event, sync);
        bound = null;
    };
}
