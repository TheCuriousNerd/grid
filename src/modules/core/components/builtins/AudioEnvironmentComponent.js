// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const DEFAULT_BUSES = Object.freeze([
    { id: 'music', label: 'Music', parent: 'master', gain: 1, voiceLimit: 16 },
    { id: 'effects', label: 'Effects', parent: 'master', gain: 1, voiceLimit: 32 },
    { id: 'ambient', label: 'Ambient', parent: 'master', gain: 1, voiceLimit: 16 },
    { id: 'ui', label: 'UI', parent: 'master', gain: 1, voiceLimit: 8 }
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function worldPosition(context) {
    const object = context.object;
    if (object?.mesh?.getWorldPosition) {
        const target = object.mesh.position.clone();
        object.mesh.getWorldPosition(target);
        return { x: target.x, y: target.y, z: target.z };
    }
    const position = object?.position || object?.data?.position || {};
    return {
        x: Number(position.x) || 0,
        y: Number(position.y) || 0,
        z: Number(position.z) || 0
    };
}

export class AudioMixerComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol('audio-mixer-component');
        this.destroyed = false;
    }

    _apply() {
        const audio = this.context.grid.modules.get('core.audio');
        if (!audio?.api?.applyMixerConfiguration) {
            throw new Error('The shared audio mixer is unavailable');
        }
        const properties = this.context.getComponent()?.properties || {};
        const status = audio.api.applyMixerConfiguration(this.ownerToken, {
            buses: properties.buses,
            snapshots: properties.snapshots,
            activeSnapshot: properties.activeSnapshot,
            transition: properties.transition,
            listenerPolicy: properties.listenerPolicy,
            voiceLimit: properties.voiceLimit
        });
        this.context.setStatus('ready',
            `${status?.buses || 0} buses; ${status?.voices || 0}/${properties.voiceLimit} voices`);
    }

    start() {
        if (this.context.target?.kind !== 'space') {
            throw new Error('Audio Mixer requires a space host');
        }
        this._apply();
    }

    update() {
        this._apply();
    }

    getEditorState() {
        return this.context.grid.modules.get('core.audio')?.api?.getMixerDiagnostics?.() || {};
    }

    applySnapshot(args = {}) {
        const name = String(args.name || this.context.getComponent()?.properties?.activeSnapshot || '');
        return this.context.grid.modules.get('core.audio')?.api
            ?.applyMixerSnapshot?.(name, { fade: Number(args.fade) || 0 }) || false;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.context.grid.modules.get('core.audio')?.api?.resetMixerConfiguration?.(this.ownerToken);
    }
}

export class AudioZoneComponentRuntime {
    constructor(context) {
        this.context = context;
        this.handle = null;
        this.lastPosition = null;
        this.schedule = [{
            id: 'audio-zone-transform',
            phase: 'late-transform',
            method: 'updateFrame',
            continuous: true,
            sleepWhenHidden: true,
            updateRateHz: 10,
            cost: { cpuMs: 0.05 }
        }];
    }

    _config() {
        const properties = this.context.getComponent()?.properties || {};
        return {
            id: this.context.component.id,
            shape: properties.shape,
            position: this.context.target.kind === 'object' ? worldPosition(this.context) : { x: 0, y: 0, z: 0 },
            radius: properties.radius,
            size: properties.size,
            priority: properties.priority,
            gain: properties.gain,
            lowpass: properties.lowpass,
            reverb: properties.reverb,
            preset: properties.preset
        };
    }

    start() {
        const audio = this.context.grid.modules.get('core.audio');
        if (!audio?.api?.registerEnvironmentZone) {
            throw new Error('Audio environmental zones are unavailable');
        }
        this.handle = audio.api.registerEnvironmentZone(this._config());
        if (!this.handle) throw new Error('Audio zone registration was refused');
    }

    update() {
        this.handle?.update?.(this._config());
    }

    updateFrame() {
        if (this.context.target.kind !== 'object') return;
        const position = worldPosition(this.context);
        const serialized = `${position.x}:${position.y}:${position.z}`;
        if (serialized === this.lastPosition) return;
        this.lastPosition = serialized;
        this.handle?.update?.({ ...this._config(), position });
    }

    getEditorState() {
        return {
            zoneId: this.context.component.id,
            active: !!this.handle,
            position: this.context.target.kind === 'object' ? worldPosition(this.context) : null
        };
    }

    destroy() {
        this.handle?.destroy?.();
        this.handle = null;
    }
}

export function createAudioMixerComponentDefinition() {
    return {
        type: 'audio-mixer',
        version: 1,
        displayName: 'Audio Mixer',
        description: 'Sets the volume and effects for groups of sounds in this space.',
        keywords: ['volume', 'sound', 'loud', 'quiet', 'mute', 'music'],
        category: 'Audio',
        targets: ['space'],
        allowMultiple: false,
        replication: {
            runtime: 'local-only',
            fields: { '*': 'authored-configuration' },
            commands: { snapshot: 'local-only' }
        },
        defaultProperties: {
            buses: clone(DEFAULT_BUSES),
            snapshots: [],
            activeSnapshot: '',
            transition: 0.25,
            voiceLimit: 64,
            listenerPolicy: 'local-navigation-camera'
        },
        propertySchema: {
            buses: {
                type: 'list',
                label: 'Mixer buses',
                description: 'Every bus except master feeds its parent. Ids are referenced by sends and snapshots.',
                itemLabel: 'Bus',
                addLabel: '+ Add bus',
                maxItems: 32,
                items: {
                    type: 'struct',
                    fields: {
                        id: { type: 'string', label: 'Bus ID' },
                        label: { type: 'string', label: 'Display name' },
                        parent: {
                            type: 'string', label: 'Parent bus',
                            description: 'Blank on master; anything else defaults to master.'
                        },
                        gain: { type: 'number', label: 'Gain', min: 0, max: 4, step: 0.01 },
                        mute: { type: 'boolean', label: 'Mute' },
                        solo: { type: 'boolean', label: 'Solo' },
                        priority: {
                            type: 'number', label: 'Priority', min: -1000, max: 1000, step: 1,
                            group: 'Limits'
                        },
                        voiceLimit: {
                            type: 'integer', label: 'Voice limit', min: 0, max: 256, step: 1,
                            group: 'Limits'
                        },
                        filterConfig: {
                            type: 'struct',
                            label: 'Filter',
                            group: 'Filter',
                            fields: {
                                type: {
                                    type: 'enum', label: 'Filter type', options: [
                                        { value: 'none', label: 'None' },
                                        { value: 'lowpass', label: 'Low pass' },
                                        { value: 'highpass', label: 'High pass' },
                                        { value: 'bandpass', label: 'Band pass' }
                                    ]
                                },
                                frequency: {
                                    type: 'number', label: 'Frequency (Hz)',
                                    min: 20, max: 24000, step: 10,
                                    visibleWhen: {
                                        anyOf: [
                                            { property: 'type', equals: 'lowpass' },
                                            { property: 'type', equals: 'highpass' },
                                            { property: 'type', equals: 'bandpass' }
                                        ]
                                    }
                                },
                                q: {
                                    type: 'number', label: 'Resonance (Q)',
                                    min: 0.0001, max: 1000, step: 0.1,
                                    visibleWhen: {
                                        anyOf: [
                                            { property: 'type', equals: 'lowpass' },
                                            { property: 'type', equals: 'highpass' },
                                            { property: 'type', equals: 'bandpass' }
                                        ]
                                    }
                                }
                            }
                        },
                        sends: {
                            type: 'list', label: 'Sends', group: 'Sends',
                            itemLabel: 'Send', addLabel: '+ Add send', maxItems: 8,
                            items: {
                                type: 'struct',
                                fields: {
                                    bus: { type: 'string', label: 'To bus ID' },
                                    gain: { type: 'number', label: 'Send gain', min: 0, max: 4, step: 0.01 },
                                    preFader: { type: 'boolean', label: 'Pre-fader' }
                                }
                            }
                        }
                    }
                }
            },
            snapshots: {
                type: 'list',
                label: 'Snapshots',
                description: 'Named bus states the mixer can fade between.',
                itemLabel: 'Snapshot',
                addLabel: '+ Add snapshot',
                maxItems: 32,
                items: {
                    type: 'struct',
                    fields: {
                        id: { type: 'string', label: 'Snapshot name' },
                        buses: {
                            type: 'map',
                            label: 'Bus states',
                            description: 'Keyed by bus ID.',
                            values: {
                                type: 'struct',
                                fields: {
                                    gain: { type: 'number', label: 'Gain', min: 0, max: 4, step: 0.01 },
                                    mute: { type: 'boolean', label: 'Mute' },
                                    filterFrequency: {
                                        type: 'optional',
                                        label: 'Filter frequency (Hz)',
                                        value: { type: 'number', min: 20, max: 24000, step: 10 }
                                    }
                                }
                            }
                        }
                    }
                }
            },
            activeSnapshot: { type: 'string', label: 'Active snapshot' },
            transition: { type: 'number', label: 'Snapshot fade seconds', min: 0, max: 60, step: 0.05 },
            voiceLimit: { type: 'integer', label: 'Global voice limit', min: 1, max: 256 },
            listenerPolicy: {
                type: 'enum',
                label: 'Listener policy',
                options: [
                    { value: 'local-navigation-camera', label: 'Local navigation camera' },
                    { value: 'active-camera', label: 'Active local camera' },
                    { value: 'non-spatial', label: 'Non-spatial fallback' }
                ]
            }
        },
        actions: {
            snapshot: {
                label: 'Apply snapshot',
                execute: (runtime, args) => runtime?.applySnapshot?.(args) || false
            }
        },
        createRuntime: (context) => new AudioMixerComponentRuntime(context)
    };
}

export function createAudioZoneComponentDefinition() {
    return {
        type: 'audio-zone',
        version: 1,
        displayName: 'Audio Environment Zone',
        description: 'Changes how sound behaves inside an area, such as echo or muffling.',
        keywords: ['echo', 'reverb', 'muffle', 'sound', 'room'],
        essentials: ['shape', 'radius', 'size', 'preset', 'gain'],
        category: 'Audio',
        targets: ['object', 'space'],
        allowMultiple: true,
        replication: { runtime: 'local-only', fields: { '*': 'authored-configuration' } },
        defaultProperties: {
            shape: 'sphere',
            radius: 5,
            size: { x: 10, y: 10, z: 10 },
            priority: 0,
            gain: 1,
            lowpass: 24000,
            reverb: 0,
            preset: 'none'
        },
        propertySchema: {
            shape: {
                type: 'enum', label: 'Zone shape', options: [
                    { value: 'sphere', label: 'Sphere' },
                    { value: 'box', label: 'Box' }
                ]
            },
            radius: {
                type: 'number', label: 'Radius', min: 0.01, max: 10000, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'sphere' }
            },
            size: {
                type: 'vector3', label: 'Box size', min: 0.01, max: 10000,
                visibleWhen: { property: 'shape', equals: 'box' }
            },
            priority: { type: 'number', label: 'Priority', min: -1000, max: 1000, step: 1 },
            gain: { type: 'number', label: 'Environmental gain', min: 0, max: 1, step: 0.01 },
            lowpass: { type: 'number', label: 'Low-pass cutoff', min: 20, max: 24000, step: 10 },
            reverb: { type: 'number', label: 'Reverb send', min: 0, max: 1, step: 0.01 },
            preset: {
                type: 'enum', label: 'Environment preset',
                options: [
                    { value: 'none', label: 'None' },
                    { value: 'room', label: 'Room' },
                    { value: 'hall', label: 'Hall' },
                    { value: 'cave', label: 'Cave' },
                    { value: 'outdoors', label: 'Outdoors' }
                ]
            }
        },
        createRuntime: (context) => new AudioZoneComponentRuntime(context)
    };
}
