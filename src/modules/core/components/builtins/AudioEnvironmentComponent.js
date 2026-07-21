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
        description: 'Owns bounded authored-audio buses, sends, snapshots, voice limits, meters, scheduling, and local listener policy for this space.',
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
                type: 'any',
                label: 'Mixer buses (JSON)',
                description: 'Bus records may declare parent, gain, mute/solo, filters, sends, priority, and a per-bus voice limit.'
            },
            snapshots: {
                type: 'any',
                label: 'Snapshots (JSON)',
                description: 'Named bounded bus-gain/filter states for smooth transitions.'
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
        description: 'Applies bounded gain, low-pass obstruction, and reverb policy to sources/listeners inside a box or sphere.',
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
            shape: { type: 'enum', options: ['sphere', 'box'], label: 'Zone shape' },
            radius: {
                type: 'number', label: 'Radius', min: 0.01, max: 10000, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'sphere' }
            },
            size: {
                type: 'vector3', label: 'Box size', min: 0.01, max: 10000,
                visibleWhen: { property: 'shape', equals: 'box' }
            },
            priority: { type: 'number', label: 'Priority', min: -1000, max: 1000 },
            gain: { type: 'number', label: 'Environmental gain', min: 0, max: 1, step: 0.01 },
            lowpass: { type: 'number', label: 'Low-pass cutoff', min: 20, max: 24000, step: 10 },
            reverb: { type: 'number', label: 'Reverb send', min: 0, max: 1, step: 0.01 },
            preset: {
                type: 'enum', label: 'Environment preset',
                options: ['none', 'room', 'hall', 'cave', 'outdoors']
            }
        },
        createRuntime: (context) => new AudioZoneComponentRuntime(context)
    };
}
