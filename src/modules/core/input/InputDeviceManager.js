// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Normalized, multi-device input for core.input.
 *
 * The browser Gamepad API is the built-in provider. Other hardware stays
 * device-specific — WebHID, WebMIDI, Web Serial, accessibility switches, and
 * native bridges all have different consent and decoding contracts — so
 * modules can register an adapter that supplies the same buttons/axes shape.
 * No raw browser or native device object crosses this boundary.
 */

export const INPUT_DEVICE_MAPPING_VERSION = 1;
export const INPUT_DEVICE_MAPPINGS_KEY = 'inputDeviceMappings';

export const AXIS_TARGETS = Object.freeze([
    'move-x',
    'move-y',
    'look-x',
    'look-y'
]);

const AXIS_TARGET_SET = new Set(AXIS_TARGETS);
const MAX_DEVICES = 64;
const MAX_CONTROLS = 64;
const MAX_PROFILES = 128;
const MAX_TEXT = 256;
const BUTTON_THRESHOLD = 0.5;
// Converted into the mouse-delta units core.scene already consumes. At full
// deflection this is 1.8 rad/s with scene's current 0.002 look speed.
const LOOK_UNITS_PER_SECOND = 900;

export const STANDARD_GAMEPAD_AXIS_LABELS = Object.freeze([
    'Left stick horizontal',
    'Left stick vertical',
    'Right stick horizontal',
    'Right stick vertical'
]);

export const STANDARD_GAMEPAD_BUTTON_LABELS = Object.freeze([
    'Bottom face button',
    'Right face button',
    'Left face button',
    'Top face button',
    'Left bumper',
    'Right bumper',
    'Left trigger',
    'Right trigger',
    'View / Select',
    'Menu / Start',
    'Left stick press',
    'Right stick press',
    'D-pad up',
    'D-pad down',
    'D-pad left',
    'D-pad right',
    'Home'
]);

function clamp(value, min, max, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function text(value, fallback = '') {
    const normalized = String(value ?? '').trim();
    return (normalized || fallback).slice(0, MAX_TEXT);
}

function count(value) {
    return Math.min(MAX_CONTROLS, Math.max(0, Math.trunc(Number(value) || 0)));
}

function controlLabels(value, requestedCount, prefix, standardLabels = []) {
    const source = Array.isArray(value) ? value : [];
    const total = count(source.length || requestedCount);
    return Array.from({ length: total }, (_, index) => {
        const entry = source[index];
        const label = typeof entry === 'string' ? entry : entry?.label;
        return Object.freeze({
            id: `${prefix}:${index}`,
            label: text(label, standardLabels[index] || `${prefix === 'button' ? 'Button' : 'Axis'} ${index + 1}`)
        });
    });
}

function mappingProfileKey({ type, hardwareId, mapping, axes, buttons, mappingKey }) {
    const explicit = text(mappingKey);
    if (explicit) return explicit;
    return [type, hardwareId, mapping || 'raw', axes.length, buttons.length]
        .map((part) => encodeURIComponent(String(part)))
        .join(':');
}

function normalizeAxisBinding(binding) {
    if (!binding || typeof binding !== 'object') {
        return { target: null, invert: false, deadzone: 0.15 };
    }
    const target = AXIS_TARGET_SET.has(binding.target) ? binding.target : null;
    return {
        target,
        invert: binding.invert === true,
        deadzone: clamp(binding.deadzone, 0, 0.95, 0.15)
    };
}

function normalizeButtonBinding(action) {
    if (typeof action !== 'string') return null;
    const normalized = text(action);
    return normalized || null;
}

export function normalizeDeviceMapping(mapping, descriptor) {
    const axes = Array.from({ length: descriptor?.axes?.length || 0 }, (_, index) =>
        normalizeAxisBinding(mapping?.axes?.[index]));
    const buttons = Array.from({ length: descriptor?.buttons?.length || 0 }, (_, index) =>
        normalizeButtonBinding(mapping?.buttons?.[index]));
    return { version: INPUT_DEVICE_MAPPING_VERSION, axes, buttons };
}

function standardGamepadMapping(descriptor) {
    const mapping = normalizeDeviceMapping(null, descriptor);
    const axis = (index, target, invert = false) => {
        if (!mapping.axes[index]) return;
        mapping.axes[index] = { target, invert, deadzone: 0.15 };
    };
    const button = (index, action) => {
        if (index < mapping.buttons.length) mapping.buttons[index] = action;
    };

    axis(0, 'move-x');
    axis(1, 'move-y', true);
    axis(2, 'look-x');
    axis(3, 'look-y');

    button(0, 'up');
    button(1, 'down');
    button(4, 'rotateLeft');
    button(5, 'rotateRight');
    button(8, 'toggleCyberdeck');
    button(9, 'toggleMainMenu');
    button(10, 'sprint');
    button(12, 'forward');
    button(13, 'backward');
    button(14, 'left');
    button(15, 'right');
    return mapping;
}

export function defaultDeviceMapping(descriptor) {
    if (descriptor?.defaultMapping) {
        return normalizeDeviceMapping(descriptor.defaultMapping, descriptor);
    }
    return descriptor?.mapping === 'standard'
        ? standardGamepadMapping(descriptor)
        : normalizeDeviceMapping(null, descriptor);
}

export function readSavedDeviceMappings(saved) {
    const profiles = new Map();
    if (!saved || saved.version !== INPUT_DEVICE_MAPPING_VERSION
        || !Array.isArray(saved.profiles)) return profiles;
    for (const entry of saved.profiles.slice(0, MAX_PROFILES)) {
        const key = text(entry?.key);
        if (!key || !entry?.mapping || typeof entry.mapping !== 'object') continue;
        // Control counts are device-dependent, so final normalization happens
        // when this profile is paired with a connected descriptor.
        profiles.set(key, {
            version: INPUT_DEVICE_MAPPING_VERSION,
            axes: Array.isArray(entry.mapping.axes)
                ? entry.mapping.axes.slice(0, MAX_CONTROLS).map(normalizeAxisBinding)
                : [],
            buttons: Array.isArray(entry.mapping.buttons)
                ? entry.mapping.buttons.slice(0, MAX_CONTROLS).map(normalizeButtonBinding)
                : []
        });
    }
    return profiles;
}

export function serializeDeviceMappings(profiles) {
    return {
        version: INPUT_DEVICE_MAPPING_VERSION,
        profiles: [...(profiles || new Map())]
            .slice(0, MAX_PROFILES)
            .map(([key, mapping]) => ({
                key,
                mapping: {
                    version: INPUT_DEVICE_MAPPING_VERSION,
                    axes: mapping.axes.map((axis) => ({ ...axis })),
                    buttons: [...mapping.buttons]
                }
            }))
    };
}

function normalizeDescriptor(raw, {
    runtimeId,
    builtIn = false,
    defaultType = 'peripheral'
} = {}) {
    if (!raw || typeof raw !== 'object') return null;
    const hardwareId = text(raw.hardwareId ?? raw.id);
    if (!hardwareId) return null;
    const type = text(raw.type, defaultType).toLowerCase();
    const mapping = text(raw.mapping);
    const standard = mapping === 'standard';
    const axes = controlLabels(
        raw.axes,
        raw.axisCount,
        'axis',
        standard ? STANDARD_GAMEPAD_AXIS_LABELS : []
    );
    const buttons = controlLabels(
        raw.buttons,
        raw.buttonCount,
        'button',
        standard ? STANDARD_GAMEPAD_BUTTON_LABELS : []
    );
    const descriptor = {
        id: text(runtimeId ?? raw.runtimeId ?? raw.id),
        hardwareId,
        name: text(raw.name, hardwareId),
        type,
        mapping,
        axes,
        buttons,
        builtIn: builtIn === true,
        defaultMapping: null
    };
    if (raw.defaultMapping && typeof raw.defaultMapping === 'object') {
        descriptor.defaultMapping = normalizeDeviceMapping(raw.defaultMapping, descriptor);
    }
    descriptor.mappingKey = mappingProfileKey({
        ...descriptor,
        mappingKey: raw.mappingKey
    });
    return descriptor;
}

export function describeGamepad(gamepad) {
    const index = Math.max(0, Math.trunc(Number(gamepad?.index) || 0));
    return normalizeDescriptor({
        id: text(gamepad?.id, `Gamepad ${index + 1}`),
        hardwareId: text(gamepad?.id, `gamepad-${index}`),
        name: text(gamepad?.id, `Gamepad ${index + 1}`),
        type: 'gamepad',
        mapping: text(gamepad?.mapping),
        axisCount: gamepad?.axes?.length || 0,
        buttonCount: gamepad?.buttons?.length || 0
    }, {
        runtimeId: `gamepad:${index}`,
        builtIn: true,
        defaultType: 'gamepad'
    });
}

function normalizeButton(button) {
    const value = typeof button === 'number' ? button : button?.value;
    const normalized = clamp(value, 0, 1, 0);
    return {
        value: normalized,
        pressed: typeof button?.pressed === 'boolean'
            ? button.pressed
            : normalized > BUTTON_THRESHOLD,
        touched: button?.touched === true
    };
}

function normalizeState(raw, descriptor) {
    return {
        timestamp: Math.max(0, Number(raw?.timestamp) || 0),
        axes: Array.from({ length: descriptor.axes.length }, (_, index) =>
            clamp(raw?.axes?.[index], -1, 1, 0)),
        buttons: Array.from({ length: descriptor.buttons.length }, (_, index) =>
            normalizeButton(raw?.buttons?.[index]))
    };
}

function statesEqual(left, right) {
    if (!left || !right || left.axes.length !== right.axes.length
        || left.buttons.length !== right.buttons.length) return false;
    for (let i = 0; i < left.axes.length; i++) {
        if (Math.abs(left.axes[i] - right.axes[i]) > 1e-5) return false;
    }
    for (let i = 0; i < left.buttons.length; i++) {
        const a = left.buttons[i];
        const b = right.buttons[i];
        if (a.pressed !== b.pressed || a.touched !== b.touched
            || Math.abs(a.value - b.value) > 1e-5) return false;
    }
    return true;
}

function publicDescriptor(record) {
    const descriptor = record.descriptor;
    return {
        id: descriptor.id,
        hardwareId: descriptor.hardwareId,
        name: descriptor.name,
        type: descriptor.type,
        mapping: descriptor.mapping,
        mappingKey: descriptor.mappingKey,
        axes: descriptor.axes.map((axis) => ({ ...axis })),
        buttons: descriptor.buttons.map((button) => ({ ...button })),
        connected: true,
        builtIn: descriptor.builtIn,
        owner: record.owner || null
    };
}

function publicState(record) {
    return {
        deviceId: record.descriptor.id,
        timestamp: record.state.timestamp,
        axes: [...record.state.axes],
        buttons: record.state.buttons.map((button) => ({ ...button }))
    };
}

function stateChanges(previous, next) {
    const changes = [];
    for (let index = 0; index < next.axes.length; index++) {
        const value = next.axes[index];
        if (!previous || Math.abs(value - previous.axes[index]) > 1e-5) {
            changes.push({ control: `axis:${index}`, kind: 'axis', index, value });
        }
    }
    for (let index = 0; index < next.buttons.length; index++) {
        const button = next.buttons[index];
        const before = previous?.buttons?.[index];
        if (!before || button.pressed !== before.pressed || button.touched !== before.touched
            || Math.abs(button.value - before.value) > 1e-5) {
            changes.push({
                control: `button:${index}`,
                kind: 'button',
                index,
                value: button.value,
                pressed: button.pressed,
                touched: button.touched
            });
        }
    }
    return changes;
}

function radialDeadzone(x, y, deadzone) {
    const length = Math.hypot(x, y);
    const boundedDeadzone = clamp(deadzone, 0, 0.95, 0.15);
    if (length <= boundedDeadzone || length === 0) return { x: 0, y: 0 };
    const throttle = Math.min(1, (length - boundedDeadzone) / (1 - boundedDeadzone));
    return { x: x / length * throttle, y: y / length * throttle };
}

function strongest(current, candidate) {
    return Math.abs(candidate) > Math.abs(current) ? candidate : current;
}

function eventForAction(record, action, control, value) {
    return {
        source: 'input-device',
        deviceId: record.descriptor.id,
        deviceType: record.descriptor.type,
        action,
        control,
        value,
        repeat: false
    };
}

export class InputDeviceManager {
    constructor(controller, {
        view = globalThis.window || globalThis,
        savedMappings = null,
        emit = null,
        onMappingsChanged = null
    } = {}) {
        this.controller = controller;
        this.view = view;
        this.navigator = view?.navigator || globalThis.navigator;
        this.emit = typeof emit === 'function' ? emit : null;
        this.onMappingsChanged = typeof onMappingsChanged === 'function'
            ? onMappingsChanged
            : null;
        this.records = new Map();
        this.tokens = new Map();
        this.listeners = new Set();
        this.savedMappings = readSavedDeviceMappings(savedMappings);
        this.sequence = 0;
        this.disposed = false;

        this._onGamepadChanged = () => this.pollGamepads();
        this.view?.addEventListener?.('gamepadconnected', this._onGamepadChanged);
        this.view?.addEventListener?.('gamepaddisconnected', this._onGamepadChanged);
    }

    getSupport() {
        return {
            gamepad: typeof this.navigator?.getGamepads === 'function',
            adapters: true
        };
    }

    getDevices() {
        return [...this.records.values()]
            .sort((a, b) => a.sequence - b.sequence)
            .map(publicDescriptor);
    }

    getDeviceState(deviceId) {
        const record = this.records.get(deviceId);
        return record ? publicState(record) : null;
    }

    getDeviceMapping(deviceId) {
        const record = this.records.get(deviceId);
        if (!record) return null;
        const saved = this.savedMappings.get(record.descriptor.mappingKey);
        const mapping = saved
            ? normalizeDeviceMapping(saved, record.descriptor)
            : defaultDeviceMapping(record.descriptor);
        return {
            key: record.descriptor.mappingKey,
            customized: !!saved,
            mapping
        };
    }

    setDeviceMapping(deviceId, mapping) {
        const record = this.records.get(deviceId);
        if (!record) return null;
        const normalized = normalizeDeviceMapping(mapping, record.descriptor);
        const mappingKey = record.descriptor.mappingKey;
        // Keep persistence bounded while retaining the profiles the user
        // touched most recently. Insertion order gives us a tiny LRU without
        // adding timestamps to the stored format.
        if (this.savedMappings.has(mappingKey)) this.savedMappings.delete(mappingKey);
        while (this.savedMappings.size >= MAX_PROFILES) {
            this.savedMappings.delete(this.savedMappings.keys().next().value);
        }
        this.savedMappings.set(mappingKey, normalized);
        this._mappingChanged(mappingKey);
        return this.getDeviceMapping(deviceId);
    }

    resetDeviceMapping(deviceId) {
        const record = this.records.get(deviceId);
        if (!record) return null;
        this.savedMappings.delete(record.descriptor.mappingKey);
        this._mappingChanged(record.descriptor.mappingKey);
        return this.getDeviceMapping(deviceId);
    }

    _mappingChanged(mappingKey) {
        for (const record of this.records.values()) {
            if (record.descriptor.mappingKey === mappingKey) {
                this._applyRecord(record, 0);
            }
        }
        const saved = serializeDeviceMappings(this.savedMappings);
        this.onMappingsChanged?.(saved);
        const devices = [...this.records.values()]
            .filter((record) => record.descriptor.mappingKey === mappingKey)
            .map(publicDescriptor);
        this._notify({ type: 'mapping-changed', mappingKey, devices }, true);
    }

    subscribe(callback, { owner = null } = {}) {
        if (typeof callback !== 'function') return null;
        const token = Symbol('input-device-observer');
        const entry = { callback, owner, token };
        this.listeners.add(entry);
        const dispose = () => this.unsubscribeToken(token);
        dispose.token = token;
        return dispose;
    }

    unsubscribeToken(token) {
        for (const entry of this.listeners) {
            if (entry.token !== token) continue;
            this.listeners.delete(entry);
            return true;
        }
        return false;
    }

    unsubscribe(callback) {
        let removed = false;
        for (const entry of [...this.listeners]) {
            if (entry.callback === callback) {
                this.listeners.delete(entry);
                removed = true;
            }
        }
        return removed;
    }

    registerDevice(rawDescriptor, { owner = null, token = Symbol('input-device') } = {}) {
        if (this.disposed || this.records.size >= MAX_DEVICES) return null;
        const hardwareId = text(rawDescriptor?.id);
        const type = text(rawDescriptor?.type, 'peripheral').toLowerCase();
        if (!hardwareId) return null;
        const ownerId = text(owner, 'anonymous');
        const runtimeId = `adapter:${encodeURIComponent(ownerId)}:${encodeURIComponent(type)}:${encodeURIComponent(hardwareId)}`;
        if (this.records.has(runtimeId) || this.tokens.has(token)) {
            console.warn(`[Input] Device '${runtimeId}' is already registered`);
            return null;
        }
        const descriptor = normalizeDescriptor(rawDescriptor, { runtimeId });
        if (!descriptor) return null;
        const record = this._makeRecord({ descriptor, owner, token, builtIn: false });
        this._connectRecord(record);
        return { id: descriptor.id, token };
    }

    updateRegisteredDevice(token, state) {
        const record = this.tokens.get(token);
        if (!record || record.builtIn) return false;
        return this._setState(record, state, { applyNow: true });
    }

    disconnectRegisteredDevice(token) {
        const record = this.tokens.get(token);
        if (!record || record.builtIn) return false;
        return this._disconnectRecord(record, { notify: true });
    }

    getRegisteredDeviceState(token) {
        const record = this.tokens.get(token);
        return record ? publicState(record) : null;
    }

    purgeOwner(owner) {
        if (!owner) return 0;
        let removed = 0;
        for (const record of [...this.records.values()]) {
            if (!record.builtIn && record.owner === owner
                && this._disconnectRecord(record, { notify: true })) removed++;
        }
        for (const entry of [...this.listeners]) {
            if (entry.owner === owner) this.listeners.delete(entry);
        }
        return removed;
    }

    _makeRecord({ descriptor, owner = null, token, builtIn, gamepadIndex = null, state = null }) {
        return {
            descriptor,
            owner,
            token,
            builtIn: builtIn === true,
            gamepadIndex,
            state: normalizeState(state, descriptor),
            activeActions: new Set(),
            sequence: this.sequence++
        };
    }

    _connectRecord(record, { notify = true, trigger = false } = {}) {
        this.records.set(record.descriptor.id, record);
        this.tokens.set(record.token, record);
        this._applyRecord(record, 0, { trigger });
        if (notify) this._notify({ type: 'connected', device: publicDescriptor(record) }, true);
    }

    _disconnectRecord(record, { notify = true } = {}) {
        if (this.records.get(record.descriptor.id) !== record) return false;
        this._releaseRecord(record);
        this.records.delete(record.descriptor.id);
        this.tokens.delete(record.token);
        if (notify) {
            this._notify({
                type: 'disconnected',
                device: { ...publicDescriptor(record), connected: false }
            }, true);
        }
        return true;
    }

    _releaseRecord(record) {
        record.activeActions.clear();
        this.controller?.releaseInputSource?.(`${record.descriptor.id}:buttons`);
        this.controller?.releaseInputSource?.(`${record.descriptor.id}:move`);
        this.controller?.releaseInputSource?.(`${record.descriptor.id}:button-move`);
    }

    pollGamepads() {
        if (this.disposed || typeof this.navigator?.getGamepads !== 'function') return false;
        let gamepads;
        try {
            gamepads = [...(this.navigator.getGamepads() || [])];
        } catch {
            return false;
        }
        const seen = new Set();
        for (const gamepad of gamepads) {
            if (!gamepad || gamepad.connected === false) continue;
            const descriptor = describeGamepad(gamepad);
            if (!descriptor) continue;
            seen.add(descriptor.id);
            let record = this.records.get(descriptor.id);
            const changedHardware = record && (!record.builtIn
                || record.descriptor.mappingKey !== descriptor.mappingKey);
            if (changedHardware) {
                this._disconnectRecord(record, { notify: true });
                record = null;
            }
            if (!record) {
                if (this.records.size >= MAX_DEVICES) continue;
                record = this._makeRecord({
                    descriptor,
                    token: Symbol(descriptor.id),
                    builtIn: true,
                    gamepadIndex: gamepad.index
                });
                this._connectRecord(record);
            }
            this._setState(record, gamepad, { applyNow: false });
        }
        for (const record of [...this.records.values()]) {
            if (record.builtIn && !seen.has(record.descriptor.id)) {
                this._disconnectRecord(record, { notify: true });
            }
        }
        return true;
    }

    _setState(record, rawState, { applyNow = false } = {}) {
        const next = normalizeState(rawState, record.descriptor);
        const previous = record.state;
        if (statesEqual(previous, next)) {
            // A neutral polling sample still carries the device's latest
            // timestamp. Keep that metadata current without manufacturing an
            // input-change event for an otherwise identical state.
            previous.timestamp = next.timestamp;
            return false;
        }
        record.state = next;
        if (applyNow) this._applyRecord(record, 0);
        const changes = stateChanges(previous, next);
        if (changes.length > 0) {
            this._notify({
                type: 'input',
                device: publicDescriptor(record),
                state: publicState(record),
                changes
            }, false);
        }
        return true;
    }

    update(deltaTime = 0) {
        if (this.disposed) return;
        this.pollGamepads();
        const delta = clamp(deltaTime, 0, 0.1, 0);
        for (const record of this.records.values()) this._applyRecord(record, delta);
    }

    _applyRecord(record, deltaTime, { trigger = true } = {}) {
        const profile = this.getDeviceMapping(record.descriptor.id);
        if (!profile) return;
        const mapping = profile.mapping;
        const desiredActions = new Map();
        for (let index = 0; index < mapping.buttons.length; index++) {
            const action = mapping.buttons[index];
            const button = record.state.buttons[index];
            if (!action || !button?.pressed) continue;
            if (!desiredActions.has(action)) {
                desiredActions.set(action, eventForAction(
                    record,
                    action,
                    `button:${index}`,
                    button.value
                ));
            }
        }

        const buttonSource = `${record.descriptor.id}:buttons`;
        for (const action of record.activeActions) {
            if (!desiredActions.has(action)) {
                this.controller?.setDeviceActionState?.(
                    action,
                    false,
                    buttonSource,
                    eventForAction(record, action, null, 0),
                    { trigger }
                );
            }
        }
        for (const [action, event] of desiredActions) {
            if (!record.activeActions.has(action)) {
                // Reload restores polled movement state, but a listener-driven
                // button edge (menu toggle, push to talk, extension action)
                // cannot be replayed safely. Remember it as consumed until the
                // physical control returns to neutral, matching held keyboard
                // behavior across an input reload.
                if (!trigger && !(action in (this.controller?.keys || {}))) continue;
                this.controller?.setDeviceActionState?.(
                    action,
                    true,
                    buttonSource,
                    event,
                    { trigger }
                );
            }
        }
        record.activeActions = new Set(desiredActions.keys());

        const values = { 'move-x': 0, 'move-y': 0, 'look-x': 0, 'look-y': 0 };
        const deadzones = { move: 0, look: 0 };
        for (let index = 0; index < mapping.axes.length; index++) {
            const binding = mapping.axes[index];
            if (!binding?.target) continue;
            const raw = record.state.axes[index] || 0;
            const value = binding.invert ? -raw : raw;
            values[binding.target] = strongest(values[binding.target], value);
            const group = binding.target.startsWith('move') ? 'move' : 'look';
            deadzones[group] = Math.max(deadzones[group], binding.deadzone);
        }
        const move = radialDeadzone(values['move-x'], values['move-y'], deadzones.move);
        const digitalMove = {
            x: Number(desiredActions.has('right')) - Number(desiredActions.has('left')),
            y: Number(desiredActions.has('forward')) - Number(desiredActions.has('backward'))
        };
        const look = radialDeadzone(values['look-x'], values['look-y'], deadzones.look);
        this.controller?.setMoveAxis?.(
            move.x,
            move.y,
            `${record.descriptor.id}:move`,
            { deadzone: 0 }
        );
        this.controller?.setMoveAxis?.(
            digitalMove.x,
            digitalMove.y,
            `${record.descriptor.id}:button-move`,
            { deadzone: 0, mirrorActions: false }
        );
        if (deltaTime > 0 && (look.x !== 0 || look.y !== 0)) {
            this.controller?.addLookDelta?.(
                look.x * LOOK_UNITS_PER_SECOND * deltaTime,
                look.y * LOOK_UNITS_PER_SECOND * deltaTime,
                { device: true }
            );
        }
    }

    _notify(event, emitBus) {
        for (const entry of [...this.listeners]) {
            try {
                entry.callback(event);
            } catch (error) {
                console.error('[Input] Error in device listener:', error);
            }
        }
        if (emitBus) this.emit?.(`input-device:${event.type}`, event);
    }

    captureState() {
        return {
            records: [...this.records.values()].map((record) => ({
                descriptor: record.descriptor,
                owner: record.owner,
                token: record.token,
                builtIn: record.builtIn,
                gamepadIndex: record.gamepadIndex,
                state: publicState(record),
                sequence: record.sequence
            })),
            listeners: [...this.listeners],
            sequence: this.sequence
        };
    }

    restoreState(state) {
        if (!state || typeof state !== 'object') return;
        this.listeners = new Set(Array.isArray(state.listeners) ? state.listeners : []);
        this.sequence = Math.max(this.sequence, Number(state.sequence) || 0);
        for (const carried of Array.isArray(state.records) ? state.records.slice(0, MAX_DEVICES) : []) {
            const descriptor = normalizeDescriptor(carried.descriptor, {
                runtimeId: carried.descriptor?.id,
                builtIn: carried.builtIn,
                defaultType: carried.descriptor?.type
            });
            if (!descriptor || this.records.has(descriptor.id)) continue;
            const record = this._makeRecord({
                descriptor,
                owner: carried.owner,
                token: carried.token || Symbol(descriptor.id),
                builtIn: carried.builtIn,
                gamepadIndex: carried.gamepadIndex,
                state: carried.state
            });
            record.sequence = Number.isFinite(carried.sequence) ? carried.sequence : record.sequence;
            this._connectRecord(record, { notify: false, trigger: false });
        }
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this.view?.removeEventListener?.('gamepadconnected', this._onGamepadChanged);
        this.view?.removeEventListener?.('gamepaddisconnected', this._onGamepadChanged);
        for (const record of [...this.records.values()]) {
            this._disconnectRecord(record, { notify: false });
        }
        this.listeners.clear();
        this.controller = null;
        this.emit = null;
        this.onMappingsChanged = null;
    }
}
