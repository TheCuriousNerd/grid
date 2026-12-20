// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const AUDIO_MIXER_LIMITS = Object.freeze({
    maxBuses: 32,
    maxSendsPerBus: 8,
    maxSnapshots: 32,
    maxSources: 256,
    maxVoices: 64,
    maxVoicesPerBus: 32,
    maxZones: 64,
    maxOcclusionQueriesPerTick: 16
});

function finite(value, fallback, min = -Infinity, max = Infinity) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function integer(value, fallback, min, max) {
    return Math.round(finite(value, fallback, min, max));
}

function id(value, fallback = '') {
    return String(value ?? fallback).trim().slice(0, 128);
}

function clone(value, fallback = null) {
    try {
        return typeof structuredClone === 'function'
            ? structuredClone(value)
            : JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function setParam(param, value, atTime = null, fade = 0) {
    if (!param) return;
    const time = Number.isFinite(atTime) ? atTime : param.context?.currentTime || 0;
    try {
        param.cancelScheduledValues?.(time);
        if (fade > 0 && typeof param.linearRampToValueAtTime === 'function') {
            param.setValueAtTime?.(Number(param.value) || 0, time);
            param.linearRampToValueAtTime(value, time + fade);
        } else if (typeof param.setValueAtTime === 'function') {
            param.setValueAtTime(value, time);
        } else {
            param.value = value;
        }
    } catch {
        try { param.value = value; } catch { /* optional backend */ }
    }
}

function makeGain(context, value = 1) {
    if (!context?.createGain) return null;
    const node = context.createGain();
    setParam(node.gain, value, context.currentTime || 0);
    return node;
}

function disconnect(node) {
    try { node?.disconnect?.(); } catch { /* already disconnected */ }
}

function makeReverbImpulse(context, seconds = 1.25) {
    if (!context?.createBuffer || !Number.isFinite(context.sampleRate)) return null;
    const length = Math.max(1, Math.min(
        Math.round(context.sampleRate * seconds),
        Math.round(context.sampleRate * 4)
    ));
    const buffer = context.createBuffer(2, length, context.sampleRate);
    let seed = 0x9e3779b9;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const data = buffer.getChannelData(channel);
        for (let index = 0; index < data.length; index++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const noise = seed / 0xffffffff * 2 - 1;
            const decay = (1 - index / Math.max(1, data.length - 1)) ** 2.5;
            data[index] = noise * decay * 0.35;
        }
    }
    return buffer;
}

function sourceSort(a, b) {
    return b.priority - a.priority
        || a.createdAt - b.createdAt
        || a.id.localeCompare(b.id);
}

function normalizeBus(raw = {}, limits = AUDIO_MIXER_LIMITS) {
    const priorFilter = raw.filterConfig || raw.filter;
    const busId = id(raw.id);
    return {
        id: busId,
        label: String(raw.label || raw.id || 'Bus').slice(0, 256),
        parent: busId === 'master' ? '' : id(raw.parent || 'master', 'master'),
        gain: finite(raw.gain, 1, 0, 4),
        mute: raw.mute === true,
        solo: raw.solo === true,
        voiceLimit: integer(raw.voiceLimit, limits.maxVoicesPerBus, 0, limits.maxVoices),
        priority: finite(raw.priority, 0, -1000, 1000),
        filterConfig: {
            type: ['none', 'lowpass', 'highpass', 'bandpass'].includes(priorFilter?.type)
                ? priorFilter.type : 'none',
            frequency: finite(priorFilter?.frequency, 20000, 20, 24000),
            q: finite(priorFilter?.q, 1, 0.0001, 1000)
        },
        sends: (Array.isArray(raw.sends) ? raw.sends : [])
            .slice(0, limits.maxSendsPerBus)
            .map((send) => ({
                bus: id(send?.bus),
                gain: finite(send?.gain, 0, 0, 4),
                preFader: send?.preFader === true
            }))
            .filter((send) => send.bus)
    };
}

/**
 * Renderer-independent authored-audio mixer. When a Web Audio context exists,
 * it owns the bus graph; otherwise the same voice, snapshot, scheduling, and
 * diagnostic contracts continue as a graceful non-spatial fallback.
 */
export class AudioMixer {
    constructor(options = {}) {
        this.context = options.context || null;
        this.destination = options.destination || this.context?.destination || null;
        this.limits = { ...AUDIO_MIXER_LIMITS, ...(options.limits || {}) };
        this.now = typeof options.now === 'function'
            ? options.now
            : () => this.context?.currentTime ?? Date.now() / 1000;
        this.setTimer = typeof options.setTimer === 'function'
            ? options.setTimer
            : (callback, delay) => globalThis.setTimeout(callback, delay);
        this.clearTimer = typeof options.clearTimer === 'function'
            ? options.clearTimer
            : (timer) => globalThis.clearTimeout(timer);
        this.buses = new Map();
        this.sources = new Map();
        this.snapshots = new Map();
        this.destroyed = false;
        this.sequence = 0;
        this.stealCount = 0;
        this.dynamicRange = 'full';
        this.compressor = this.context?.createDynamicsCompressor?.() || null;
        this.reverbInput = makeGain(this.context, 1);
        this.reverbNode = this.context?.createConvolver?.() || null;
        this.reverbOutput = makeGain(this.context, 1);
        if (this.reverbNode) this.reverbNode.buffer = makeReverbImpulse(this.context);
        this._createBus({ id: 'master', parent: '', label: 'Master', voiceLimit: this.limits.maxVoices });
        this._connectEnvironmentGraph();
        this.setDynamicRange(options.dynamicRange || 'full');
    }

    _connectEnvironmentGraph() {
        disconnect(this.compressor);
        disconnect(this.reverbInput);
        disconnect(this.reverbNode);
        disconnect(this.reverbOutput);
        if (this.compressor && this.destination) this.compressor.connect(this.destination);
        if (this.reverbInput && this.reverbNode && this.reverbOutput) {
            this.reverbInput.connect(this.reverbNode);
            this.reverbNode.connect(this.reverbOutput);
            const master = this.buses.get('master');
            if (master?.input) this.reverbOutput.connect(master.input);
        }
    }

    _createBus(raw) {
        const config = normalizeBus(raw, this.limits);
        if (!config.id) throw new TypeError('Audio buses require an id');
        const input = makeGain(this.context, 1);
        const fader = makeGain(this.context, config.mute ? 0 : config.gain);
        const analyser = this.context?.createAnalyser?.() || null;
        if (analyser) {
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.7;
        }
        const filter = this.context?.createBiquadFilter?.() || null;
        if (filter) {
            filter.type = config.filterConfig.type === 'none' ? 'allpass' : config.filterConfig.type;
            setParam(filter.frequency, config.filterConfig.frequency);
            setParam(filter.Q, config.filterConfig.q);
        }
        const record = {
            ...config,
            input,
            fader,
            filter,
            analyser,
            sendNodes: [],
            meter: { peak: 0, rms: 0 },
            destroyed: false
        };
        this.buses.set(config.id, record);
        this._rebuildGraph();
        return record;
    }

    registerBus(raw) {
        if (this.destroyed) throw new Error('Audio mixer is destroyed');
        const config = normalizeBus(raw, this.limits);
        const existing = this.buses.get(config.id);
        if (!existing && this.buses.size >= this.limits.maxBuses) {
            throw new RangeError(`Audio mixer supports at most ${this.limits.maxBuses} buses`);
        }
        if (existing) {
            Object.assign(existing, config);
            this._applyBus(existing);
            this._rebuildGraph();
        } else {
            this._createBus(config);
        }
        for (const source of this.sources.values()) {
            if (source.requestedBus === config.id) source.bus = config.id;
        }
        this._rebuildGraph();
        this._allocateVoices();
        let active = true;
        return {
            id: config.id,
            update: (next) => active && this.updateBus(config.id, next),
            destroy: () => {
                if (!active) return false;
                active = false;
                return this.unregisterBus(config.id);
            }
        };
    }

    updateBus(busId, patch = {}) {
        const record = this.buses.get(id(busId));
        if (!record) return false;
        const merged = { ...record, ...patch, id: record.id };
        if (patch.filter !== undefined && patch.filterConfig === undefined) {
            merged.filterConfig = patch.filter;
        }
        const next = normalizeBus(merged, this.limits);
        Object.assign(record, next);
        this._applyBus(record);
        this._rebuildGraph();
        this._allocateVoices();
        return true;
    }

    _applyBus(record, options = {}) {
        const gain = record.mute ? 0 : record.gain;
        setParam(record.fader?.gain, gain, this.now(), finite(options.fade, 0, 0, 60));
        if (record.filter) {
            record.filter.type = record.filterConfig.type === 'none'
                ? 'allpass' : record.filterConfig.type;
            setParam(record.filter.frequency, record.filterConfig.frequency, this.now());
            setParam(record.filter.Q, record.filterConfig.q, this.now());
        }
    }

    unregisterBus(busId) {
        const key = id(busId);
        if (key === 'master') return false;
        const record = this.buses.get(key);
        if (!record) return false;
        this.buses.delete(key);
        record.destroyed = true;
        disconnect(record.input);
        disconnect(record.filter);
        disconnect(record.fader);
        disconnect(record.analyser);
        record.sendNodes.forEach(disconnect);
        for (const source of this.sources.values()) {
            if (source.bus === key) source.bus = 'master';
        }
        this._rebuildGraph();
        this._allocateVoices();
        return true;
    }

    _rebuildGraph() {
        if (this.destroyed) return;
        for (const bus of this.buses.values()) {
            disconnect(bus.input);
            disconnect(bus.filter);
            disconnect(bus.fader);
            disconnect(bus.analyser);
            bus.sendNodes.forEach(disconnect);
            bus.sendNodes = [];
            if (!bus.input || !bus.fader) continue;
            let cursor = bus.input;
            if (bus.filter) {
                cursor.connect(bus.filter);
                cursor = bus.filter;
            }
            cursor.connect(bus.fader);
            if (bus.analyser) {
                bus.fader.connect(bus.analyser);
                cursor = bus.analyser;
            } else {
                cursor = bus.fader;
            }
            if (bus.id === 'master') {
                if (this.compressor) cursor.connect(this.compressor);
                else if (this.destination) cursor.connect(this.destination);
            }
            else {
                const parent = this.buses.get(bus.parent) || this.buses.get('master');
                if (parent?.input) cursor.connect(parent.input);
                else if (this.destination) cursor.connect(this.destination);
            }
            for (const send of bus.sends) {
                const target = this.buses.get(send.bus);
                if (!target?.input || target === bus) continue;
                const gain = makeGain(this.context, send.gain);
                if (!gain) continue;
                (send.preFader ? bus.input : cursor).connect(gain);
                gain.connect(target.input);
                bus.sendNodes.push(gain);
            }
        }
        this._connectEnvironmentGraph();
        for (const source of this.sources.values()) this._connectSource(source);
    }

    clearSnapshots() {
        const count = this.snapshots.size;
        this.snapshots.clear();
        return count;
    }

    setDynamicRange(value = 'full') {
        const mode = ['full', 'reduced', 'night'].includes(value) ? value : 'full';
        this.dynamicRange = mode;
        const settings = mode === 'night'
            ? { threshold: -28, knee: 18, ratio: 10, attack: 0.01, release: 0.35 }
            : mode === 'reduced'
                ? { threshold: -18, knee: 24, ratio: 4, attack: 0.01, release: 0.25 }
                : { threshold: 0, knee: 0, ratio: 1, attack: 0.003, release: 0.25 };
        for (const [key, setting] of Object.entries(settings)) {
            setParam(this.compressor?.[key], setting, this.now());
        }
        return mode;
    }

    setVoiceLimit(value = this.limits.maxVoices) {
        this.limits.maxVoices = integer(
            value,
            AUDIO_MIXER_LIMITS.maxVoices,
            1,
            256
        );
        this._allocateVoices();
        return this.limits.maxVoices;
    }

    registerSnapshot(name, values = {}) {
        const key = id(name);
        if (!key) throw new TypeError('Audio snapshots require a name');
        if (!this.snapshots.has(key) && this.snapshots.size >= this.limits.maxSnapshots) {
            throw new RangeError(`Audio mixer supports at most ${this.limits.maxSnapshots} snapshots`);
        }
        const buses = {};
        for (const [busId, value] of Object.entries(values?.buses || values || {})) {
            buses[id(busId)] = {
                gain: finite(value?.gain ?? value, 1, 0, 4),
                mute: value?.mute === true,
                filterFrequency: finite(value?.filterFrequency, null, 20, 24000)
            };
        }
        this.snapshots.set(key, { id: key, buses });
        return key;
    }

    applySnapshot(name, { fade = 0 } = {}) {
        const snapshot = this.snapshots.get(id(name));
        if (!snapshot) return false;
        for (const [busId, value] of Object.entries(snapshot.buses)) {
            const bus = this.buses.get(busId);
            if (!bus) continue;
            bus.gain = value.gain;
            bus.mute = value.mute;
            setParam(bus.fader?.gain, bus.mute ? 0 : bus.gain, this.now(), finite(fade, 0, 0, 60));
            if (value.filterFrequency !== null) {
                setParam(bus.filter?.frequency, value.filterFrequency, this.now(), finite(fade, 0, 0, 60));
            }
        }
        return true;
    }

    registerSource(raw = {}) {
        if (this.destroyed) throw new Error('Audio mixer is destroyed');
        const sourceId = id(raw.id || `source-${++this.sequence}`);
        if (!sourceId) throw new TypeError('Audio sources require an id');
        if (!this.sources.has(sourceId) && this.sources.size >= this.limits.maxSources) {
            throw new RangeError(`Audio mixer supports at most ${this.limits.maxSources} sources`);
        }
        this.sources.get(sourceId)?.handle?.destroy?.();
        const input = makeGain(this.context, finite(raw.gain, 1, 0, 4));
        const filter = this.context?.createBiquadFilter?.() || null;
        if (filter) {
            filter.type = 'lowpass';
            setParam(filter.frequency, 24000);
            setParam(filter.Q, 0.7);
        }
        const record = {
            id: sourceId,
            node: raw.node || null,
            transport: raw.transport || raw.node || null,
            input,
            filter,
            requestedBus: id(raw.bus || 'master', 'master') || 'master',
            bus: this.buses.has(id(raw.bus || 'master')) ? id(raw.bus || 'master') : 'master',
            gain: finite(raw.gain, 1, 0, 4),
            priority: finite(raw.priority, 0, -1000, 1000),
            createdAt: ++this.sequence,
            requested: raw.active !== false,
            audible: false,
            onAudibleChanged: typeof raw.onAudibleChanged === 'function'
                ? raw.onAudibleChanged : null,
            onSteal: typeof raw.onSteal === 'function' ? raw.onSteal : null,
            environmentalGain: 1,
            lowpass: 24000,
            reverb: 0,
            reverbSend: makeGain(this.context, 0),
            spatial: raw.spatial !== false,
            scheduledAt: null,
            startTimer: null,
            stopTimer: null,
            stopCallback: null,
            stopping: false,
            destroyed: false
        };
        this.sources.set(sourceId, record);
        this._connectSource(record);
        this._allocateVoices();
        let active = true;
        const handle = {
            id: sourceId,
            get audible() { return record.audible; },
            update: (patch) => active && this.updateSource(sourceId, patch),
            start: (options) => active && this.startSource(sourceId, options),
            stop: (options) => active && this.stopSource(sourceId, options),
            fadeTo: (gain, duration) => active && this.fadeSource(sourceId, gain, duration),
            setEnvironment: (value) => active && this.setSourceEnvironment(sourceId, value),
            destroy: () => {
                if (!active) return false;
                active = false;
                return this.unregisterSource(sourceId);
            }
        };
        record.handle = handle;
        return handle;
    }

    _connectSource(record) {
        if (!record?.input) return;
        disconnect(record.input);
        disconnect(record.filter);
        disconnect(record.reverbSend);
        const bus = this.buses.get(record.bus) || this.buses.get('master');
        if (bus?.input) record.input.connect(bus.input);
        if (record.reverbSend && this.reverbInput) {
            record.input.connect(record.reverbSend);
            record.reverbSend.connect(this.reverbInput);
        }
        try {
            if (record.node?.connect && record.node !== record.input) {
                disconnect(record.node);
                if (record.filter) {
                    record.node.connect(record.filter);
                    record.filter.connect(record.input);
                } else {
                    record.node.connect(record.input);
                }
            }
        } catch { /* external media graph may already be connected */ }
    }

    updateSource(sourceId, patch = {}) {
        const record = this.sources.get(id(sourceId));
        if (!record) return false;
        if (patch.bus !== undefined) {
            record.requestedBus = id(patch.bus || 'master', 'master') || 'master';
            record.bus = this.buses.has(record.requestedBus) ? record.requestedBus : 'master';
        }
        if (patch.priority !== undefined) record.priority = finite(patch.priority, record.priority, -1000, 1000);
        if (patch.gain !== undefined) record.gain = finite(patch.gain, record.gain, 0, 4);
        if (patch.active !== undefined) record.requested = patch.active === true;
        if (patch.spatial !== undefined) record.spatial = patch.spatial !== false;
        this._connectSource(record);
        this._applySourceGain(record);
        this._allocateVoices();
        return true;
    }

    startSource(sourceId, options = {}) {
        const record = this.sources.get(id(sourceId));
        if (!record) return false;
        this._clearSourceTimer(record, 'startTimer');
        this._clearSourceTimer(record, 'stopTimer');
        record.stopCallback = null;
        record.stopping = false;
        record.requested = true;
        const delay = finite(options.delay, 0, 0, 86400);
        record.scheduledAt = this.now() + delay;
        const when = record.scheduledAt;
        const transport = record.transport;
        const invokeTransport = options.invokeTransport !== false;
        try {
            if (invokeTransport && typeof transport?.start === 'function') transport.start(when);
            else if (invokeTransport && typeof transport?.play === 'function') {
                // HTML media cannot promise sample-accurate starts. Preserve
                // the requested clock in diagnostics and start best-effort.
                if (delay <= 0) Promise.resolve(transport.play()).catch(() => {});
                else {
                    record.startTimer = this.setTimer(() => {
                        record.startTimer = null;
                        if (record.destroyed || !record.requested || record.scheduledAt !== when) return;
                        Promise.resolve(transport.play()).catch(() => {});
                    }, delay * 1000);
                }
            }
        } catch { /* an already-started source still participates in allocation */ }
        this._allocateVoices();
        this._applySourceGain(record, 0.015);
        return when;
    }

    stopSource(sourceId, { fade = 0, onStopped = null } = {}) {
        const record = this.sources.get(id(sourceId));
        if (!record) return false;
        const duration = finite(fade, 0, 0, 60);
        this._clearSourceTimer(record, 'startTimer');
        this._clearSourceTimer(record, 'stopTimer');
        record.stopCallback = typeof onStopped === 'function' ? onStopped : null;
        record.scheduledAt = null;
        if (duration > 0 && record.requested) {
            record.stopping = true;
            setParam(record.input?.gain, 0, this.now(), duration);
            try { record.transport?.stop?.(this.now() + duration); } catch { /* optional source */ }
            record.stopTimer = this.setTimer(() => {
                record.stopTimer = null;
                this._finishSourceStop(record);
            }, duration * 1000);
            return true;
        }
        this._finishSourceStop(record);
        return true;
    }

    _finishSourceStop(record) {
        if (!record || record.destroyed) return false;
        this._clearSourceTimer(record, 'startTimer');
        record.requested = false;
        record.scheduledAt = null;
        record.stopping = false;
        try { record.transport?.stop?.(this.now()); } catch { /* optional source */ }
        try { record.transport?.pause?.(); } catch { /* optional media */ }
        this._allocateVoices();
        const callback = record.stopCallback;
        record.stopCallback = null;
        try { callback?.(); } catch { /* caller cleanup must not break allocation */ }
        return true;
    }

    _clearSourceTimer(record, key) {
        const timer = record?.[key];
        if (timer === null || timer === undefined) return false;
        this.clearTimer(timer);
        record[key] = null;
        return true;
    }

    fadeSource(sourceId, gain, duration = 0) {
        const record = this.sources.get(id(sourceId));
        if (!record) return false;
        record.gain = finite(gain, record.gain, 0, 4);
        setParam(
            record.input?.gain,
            record.audible ? record.gain * record.environmentalGain : 0,
            this.now(),
            finite(duration, 0, 0, 60)
        );
        return true;
    }

    setSourceEnvironment(sourceId, value = {}) {
        const record = this.sources.get(id(sourceId));
        if (!record) return false;
        record.environmentalGain = finite(value.gain, 1, 0, 1);
        record.lowpass = finite(value.lowpass, 24000, 20, 24000);
        record.reverb = finite(value.reverb, 0, 0, 1);
        if (value.spatial !== undefined) record.spatial = value.spatial !== false;
        setParam(
            record.filter?.frequency,
            record.lowpass,
            this.now(),
            finite(value.smoothing, 0.08, 0, 10)
        );
        setParam(record.reverbSend?.gain, record.reverb, this.now(),
            finite(value.smoothing, 0.08, 0, 10));
        this._applySourceGain(record, finite(value.smoothing, 0.08, 0, 10));
        return true;
    }

    _applySourceGain(record, fade = 0) {
        setParam(
            record.input?.gain,
            record.audible ? record.gain * record.environmentalGain : 0,
            this.now(),
            fade
        );
    }

    _allocateVoices() {
        const solo = new Set([...this.buses.values()].filter((bus) => bus.solo).map((bus) => bus.id));
        const requested = [...this.sources.values()]
            .filter((source) => source.requested && (!solo.size || solo.has(source.bus)))
            .sort(sourceSort);
        const selected = new Set();
        const perBus = new Map();
        for (const source of requested) {
            if (selected.size >= this.limits.maxVoices) break;
            const bus = this.buses.get(source.bus) || this.buses.get('master');
            const count = perBus.get(bus.id) || 0;
            if (count >= bus.voiceLimit) continue;
            selected.add(source.id);
            perBus.set(bus.id, count + 1);
        }
        for (const source of this.sources.values()) {
            const next = selected.has(source.id);
            if (source.audible === next) continue;
            const wasAudible = source.audible;
            source.audible = next;
            this._applySourceGain(source, 0.015);
            source.onAudibleChanged?.(next);
            if (wasAudible && !next && source.requested) {
                this.stealCount++;
                source.onSteal?.({ reason: 'voice-budget', sourceId: source.id });
            }
        }
        return selected.size;
    }

    unregisterSource(sourceId) {
        const record = this.sources.get(id(sourceId));
        if (!record) return false;
        this.sources.delete(record.id);
        record.destroyed = true;
        this._clearSourceTimer(record, 'startTimer');
        this._clearSourceTimer(record, 'stopTimer');
        record.stopCallback = null;
        try { record.transport?.stop?.(this.now()); } catch { /* optional source */ }
        try { record.transport?.pause?.(); } catch { /* optional media */ }
        disconnect(record.input);
        disconnect(record.filter);
        disconnect(record.reverbSend);
        record.audible = false;
        this._allocateVoices();
        return true;
    }

    sampleMeters() {
        for (const bus of this.buses.values()) {
            if (!bus.analyser?.getFloatTimeDomainData) continue;
            const data = new Float32Array(bus.analyser.fftSize || 256);
            bus.analyser.getFloatTimeDomainData(data);
            let peak = 0;
            let sum = 0;
            for (const value of data) {
                const absolute = Math.abs(value);
                peak = Math.max(peak, absolute);
                sum += value * value;
            }
            bus.meter = { peak, rms: Math.sqrt(sum / Math.max(1, data.length)) };
        }
        return this.getDiagnostics().buses;
    }

    getDiagnostics() {
        return {
            context: this.context ? 'web-audio' : 'fallback',
            sampleAccurateScheduling: !!this.context,
            buses: [...this.buses.values()].map((bus) => ({
                id: bus.id,
                parent: bus.parent,
                gain: bus.gain,
                mute: bus.mute,
                solo: bus.solo,
                voices: [...this.sources.values()].filter((source) =>
                    source.bus === bus.id && source.audible).length,
                voiceLimit: bus.voiceLimit,
                meter: { ...bus.meter }
            })),
            sources: [...this.sources.values()].map((source) => ({
                id: source.id,
                bus: source.bus,
                requestedBus: source.requestedBus,
                priority: source.priority,
                requested: source.requested,
                audible: source.audible,
                scheduledAt: source.scheduledAt,
                environmentalGain: source.environmentalGain,
                lowpass: source.lowpass,
                reverb: source.reverb,
                spatial: source.spatial
            })),
            voiceCount: [...this.sources.values()].filter((source) => source.audible).length,
            steals: this.stealCount,
            dynamicRange: this.dynamicRange
        };
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        for (const source of this.sources.values()) {
            this._clearSourceTimer(source, 'startTimer');
            this._clearSourceTimer(source, 'stopTimer');
            source.stopCallback = null;
            source.destroyed = true;
            try { source.transport?.stop?.(this.now()); } catch { /* optional source */ }
            try { source.transport?.pause?.(); } catch { /* optional media */ }
            disconnect(source.input);
            disconnect(source.filter);
            disconnect(source.reverbSend);
        }
        this.sources.clear();
        for (const bus of this.buses.values()) {
            disconnect(bus.input);
            disconnect(bus.filter);
            disconnect(bus.fader);
            disconnect(bus.analyser);
            bus.sendNodes.forEach(disconnect);
        }
        this.buses.clear();
        this.snapshots.clear();
        disconnect(this.compressor);
        disconnect(this.reverbInput);
        disconnect(this.reverbNode);
        disconnect(this.reverbOutput);
        this.compressor = null;
        this.reverbInput = null;
        this.reverbNode = null;
        this.reverbOutput = null;
        return true;
    }
}

function point(value = {}) {
    return {
        x: finite(value.x, 0),
        y: finite(value.y, 0),
        z: finite(value.z, 0)
    };
}

function distanceSquared(a, b) {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return dx * dx + dy * dy + dz * dz;
}

function insideZone(position, zone) {
    if (zone.shape === 'sphere') return distanceSquared(position, zone.position) <= zone.radius ** 2;
    return Math.abs(position.x - zone.position.x) <= zone.size.x / 2
        && Math.abs(position.y - zone.position.y) <= zone.size.y / 2
        && Math.abs(position.z - zone.position.z) <= zone.size.z / 2;
}

/** Query-bounded environmental audio policy layered over AudioMixer handles. */
export class AudioEnvironment {
    constructor(options = {}) {
        this.query = typeof options.query === 'function' ? options.query : null;
        this.limits = { ...AUDIO_MIXER_LIMITS, ...(options.limits || {}) };
        this.settings = this._normalizeSettings(options.settings || {}, {
            spatial: true,
            occlusion: true,
            reverb: true,
            dynamicRange: 'full'
        });
        this.zones = new Map();
        this.cursor = 0;
        this.queryCount = 0;
        this.droppedQueries = 0;
    }

    _normalizeSettings(patch = {}, current = this.settings) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) patch = {};
        const next = { ...current };
        for (const key of ['spatial', 'occlusion', 'reverb']) {
            if (typeof patch[key] === 'boolean') next[key] = patch[key];
        }
        if (['full', 'reduced', 'night'].includes(patch.dynamicRange)) {
            next.dynamicRange = patch.dynamicRange;
        }
        return next;
    }

    registerZone(raw = {}) {
        const zoneId = id(raw.id);
        if (!zoneId) throw new TypeError('Audio zones require an id');
        if (!this.zones.has(zoneId) && this.zones.size >= this.limits.maxZones) {
            throw new RangeError(`Audio environment supports at most ${this.limits.maxZones} zones`);
        }
        const zone = {
            id: zoneId,
            shape: raw.shape === 'box' ? 'box' : 'sphere',
            position: point(raw.position),
            radius: finite(raw.radius, 5, 0.01, 10000),
            size: {
                x: finite(raw.size?.x, 10, 0.01, 10000),
                y: finite(raw.size?.y, 10, 0.01, 10000),
                z: finite(raw.size?.z, 10, 0.01, 10000)
            },
            priority: finite(raw.priority, 0, -1000, 1000),
            gain: finite(raw.gain, 1, 0, 1),
            lowpass: finite(raw.lowpass, 24000, 20, 24000),
            reverb: finite(raw.reverb, 0, 0, 1)
        };
        this.zones.set(zoneId, zone);
        return () => this.zones.delete(zoneId);
    }

    setSettings(patch = {}) {
        this.settings = this._normalizeSettings(patch);
        return { ...this.settings };
    }

    async evaluate(sources = [], listenerPosition = {}, options = {}) {
        const listener = point(listenerPosition);
        const entries = Array.isArray(sources) ? sources : [];
        this.queryCount = 0;
        const results = [];
        for (let offset = 0; offset < entries.length; offset++) {
            const source = entries[(this.cursor + offset) % Math.max(1, entries.length)];
            if (!source?.handle) continue;
            const position = point(source.position);
            const spatial = this.settings.spatial && source.spatial !== false;
            const zones = spatial
                ? [...this.zones.values()]
                    .filter((zone) => insideZone(position, zone) || insideZone(listener, zone))
                    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
                : [];
            const zone = zones[0] || null;
            let blocked = false;
            if (spatial && this.settings.occlusion && source.occlusion !== false && this.query) {
                if (this.queryCount < this.limits.maxOcclusionQueriesPerTick) {
                    this.queryCount++;
                    const hits = await this.query({
                        kind: 'segment',
                        from: listener,
                        to: position,
                        maxResults: 1,
                        includeTriggers: false,
                        ...(options.queryOptions || {})
                    });
                    blocked = Array.isArray(hits) ? hits.length > 0 : !!hits?.hits?.length;
                } else {
                    this.droppedQueries++;
                }
            }
            const occlusionGain = blocked ? finite(source.occludedGain, 0.35, 0, 1) : 1;
            const gain = occlusionGain * (zone?.gain ?? 1);
            const lowpass = Math.min(blocked ? 1600 : 24000, zone?.lowpass ?? 24000);
            source.handle.setEnvironment({
                gain,
                lowpass,
                reverb: this.settings.reverb ? zone?.reverb || 0 : 0,
                spatial,
                smoothing: 0.08
            });
            results.push({ sourceId: source.id || source.handle.id, blocked, zoneId: zone?.id || null, gain, lowpass });
        }
        this.cursor = entries.length ? (this.cursor + this.queryCount) % entries.length : 0;
        return results;
    }

    getDiagnostics() {
        return {
            zones: this.zones.size,
            queryCount: this.queryCount,
            droppedQueries: this.droppedQueries,
            settings: { ...this.settings }
        };
    }

    destroy() {
        this.zones.clear();
    }
}
