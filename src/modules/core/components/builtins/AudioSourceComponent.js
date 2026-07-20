import * as THREE from 'three';
import {
    createWireSphereGizmo,
    disposeComponentGizmo,
    syncComponentGizmoWorldTransform,
    tagComponentGizmo
} from '../ComponentGizmos.js';
import { mediaPlaybackState, seekMediaElement } from './mediaPlayback.js';

export class AudioSourceComponentRuntime {
    constructor(context) {
        this.context = context;
        this.media = null;
        this.mediaPending = null;
        this.mediaGeneration = 0;
        this.destroyed = false;
        this.volumeGizmo = null;
        this.updatePriority = 110;
        this._gizmoPosition = new THREE.Vector3();
        this.spatialPolicyDisposer = null;
        this.spatialPolicyTask = null;
        this.fadeTimer = null;
    }

    async start() {
        this._bindSpatialPolicy();
        const component = this.context.getComponent();
        this._updateVolumeGizmo(component);
        if (!component.properties.asset) {
            this.context.setStatus('ready', 'Choose an audio asset');
            return;
        }
        if (component.properties.autoplay) await this.play();
    }

    _audioModule() {
        return this.context.grid?.modules?.get?.('core.audio') || null;
    }

    _shouldUseSpatialAudio(component = this.context.getComponent()) {
        return component?.properties?.spatial !== false
            && this.context.target?.kind === 'object'
            && this._audioModule()?.api?.isSpatialAudioEnabled?.() !== false;
    }

    _bindSpatialPolicy() {
        if (this.spatialPolicyDisposer) return;
        this.spatialPolicyDisposer = this._audioModule()?.api?.onSpatialPolicyChanged?.(() => {
            const previous = this.spatialPolicyTask || Promise.resolve();
            const task = previous
                .catch(() => {})
                .then(() => this._rebuildForSpatialPolicy())
                .catch((error) => {
                    if (!this.destroyed) {
                        this.context.setStatus?.('error', error?.message || String(error));
                        console.warn('[Audio Source] Spatial-policy rebuild failed:', error);
                    }
                })
                .finally(() => {
                    if (this.spatialPolicyTask === task) this.spatialPolicyTask = null;
                });
            this.spatialPolicyTask = task;
            return task;
        }) || null;
    }

    async _ensureMedia() {
        if (this.media) return this.media;
        if (!this.mediaPending) {
            const generation = this.mediaGeneration;
            const pending = this._createMedia(generation).finally(() => {
                if (this.mediaPending === pending) this.mediaPending = null;
            });
            this.mediaPending = pending;
        }
        return await this.mediaPending;
    }

    async _createMedia(generation) {
        const component = this.context.getComponent();
        const asset = component.properties.asset;
        if (!asset) throw new Error('Choose an audio asset');
        if (typeof document === 'undefined') throw new Error('Audio playback requires a renderer');

        const { blob, referenceId } = await this.context.resolveAsset(asset, 'asset');
        if (this.destroyed || generation !== this.mediaGeneration) {
            this.context.releaseAsset(referenceId);
            return null;
        }

        const files = this.context.grid.modules.get('core.files');
        let url = null;
        let revokeUrl = false;
        let element = null;
        let node = null;
        let mixerHandle = null;
        const audio = this._audioModule();
        const spatial = this._shouldUseSpatialAudio(component);
        try {
            url = files?.api?.getBlobUrl?.(asset.hash) || null;
            if (!url) {
                url = URL.createObjectURL(blob);
                revokeUrl = true;
            }
            element = document.createElement('audio');
            if (!revokeUrl) element.crossOrigin = 'anonymous';
            element.src = url;
            element.preload = 'auto';
            element.playsInline = true;

            const listener = audio?.api?.getListener?.();
            if (listener) {
                node = spatial ? new THREE.PositionalAudio(listener) : new THREE.Audio(listener);
                node.setMediaElementSource(element);
                if (spatial) {
                    node.setRefDistance(Number(component.properties.referenceDistance) || 1);
                    node.setMaxDistance(Number(component.properties.maxDistance) || 25);
                    const rolloff = Number(component.properties.rolloffFactor);
                    node.setRolloffFactor(Number.isFinite(rolloff) ? Math.max(0, rolloff) : 1);
                    this.context.object?.mesh?.add?.(node);
                }
                if (audio?.api?.registerSource) {
                    mixerHandle = audio.api.registerSource({
                        id: `component:${component.id}`,
                        node: node.gain,
                        transport: element,
                        bus: component.properties.bus,
                        priority: component.properties.priority,
                        gain: Number(component.properties.volume) || 0,
                        spatial,
                        occlusion: component.properties.occlusion !== false,
                        occludedGain: component.properties.occludedGain,
                        position: () => {
                            const position = new THREE.Vector3();
                            if (spatial && this.context.object?.mesh?.getWorldPosition) {
                                this.context.object.mesh.getWorldPosition(position);
                            }
                            return position;
                        },
                        active: false
                    });
                }
            }
        } catch (error) {
            try { element?.pause?.(); } catch { /* setup already failed */ }
            element?.removeAttribute?.('src');
            try { element?.load?.(); } catch { /* setup already failed */ }
            try { node?.disconnect?.(); } catch { /* not connected */ }
            try { node?.gain?.disconnect?.(); } catch { /* not connected */ }
            node?.removeFromParent?.();
            mixerHandle?.destroy?.();
            if (revokeUrl) URL.revokeObjectURL(url);
            this.context.releaseAsset(referenceId);
            throw error;
        }

        if (this.destroyed || generation !== this.mediaGeneration) {
            try { element.pause(); } catch { /* already stopped */ }
            element.removeAttribute('src');
            element.load?.();
            try { node?.disconnect?.(); } catch { /* not connected */ }
            try { node?.gain?.disconnect?.(); } catch { /* not connected */ }
            node?.removeFromParent?.();
            mixerHandle?.destroy?.();
            if (revokeUrl) URL.revokeObjectURL(url);
            this.context.releaseAsset(referenceId);
            return null;
        }

        const media = {
            element, node, mixerHandle, url, revokeUrl, spatial, referenceId, generation
        };
        media.onEnded = () => this._handleMediaEnded(media);
        element.addEventListener?.('ended', media.onEnded);
        this.media = media;
        this._applySettings();
        return this.media;
    }

    _handleMediaEnded(media) {
        if (this.destroyed || !media || this.media !== media) return false;
        // Native media completion does not pass through pause()/stop(). Clear
        // the mixer's requested bit immediately so finished one-shots cannot
        // retain or steal a bounded voice.
        return media.mixerHandle?.stop?.({ fade: 0 }) || false;
    }

    _applySettings() {
        if (!this.media) return;
        const component = this.context.getComponent();
        const volume = Math.max(0, Number(component.properties.volume) || 0);
        this.media.element.loop = component.properties.loop === true;
        if (this.media.node) {
            this.media.node.setVolume(this.media.mixerHandle ? 1 : volume);
            this.media.mixerHandle?.update?.({
                gain: volume,
                bus: component.properties.bus,
                priority: component.properties.priority,
                spatial: this.media.spatial,
                active: !this.media.element.paused && !this.media.element.ended
            });
            if (this.media.spatial) {
                this.media.node.setRefDistance(Math.max(0.01,
                    Number(component.properties.referenceDistance) || 1));
                this.media.node.setMaxDistance(Math.max(0.01,
                    Number(component.properties.maxDistance) || 25));
                const rolloff = Number(component.properties.rolloffFactor);
                this.media.node.setRolloffFactor(Number.isFinite(rolloff)
                    ? Math.max(0, rolloff)
                    : 1);
            }
        } else {
            this.media.element.volume = Math.min(1, volume);
        }
    }

    _updateVolumeGizmo(component = this.context.getComponent()) {
        disposeComponentGizmo(this.volumeGizmo);
        this.volumeGizmo = null;
        const properties = component?.properties || {};
        if (this.destroyed
            || (properties.showVolume !== true && this.context.isEditorFocused?.() !== true)
            || !this._shouldUseSpatialAudio(component)
            || this.context.target?.kind !== 'object'
            || !this.context.object?.mesh?.add) return;
        const componentId = component?.id;
        const root = tagComponentGizmo(new THREE.Group(), componentId);
        root.name = `grid-audio-volume:${componentId || 'unknown'}`;
        root.add(
            createWireSphereGizmo({
                radius: Math.max(0.01, Number(properties.referenceDistance) || 1),
                color: 0xfacc15,
                opacity: 0.7,
                componentId
            }),
            createWireSphereGizmo({
                radius: Math.max(0.01, Number(properties.maxDistance) || 25),
                color: 0x38bdf8,
                opacity: 0.42,
                componentId
            })
        );
        this.volumeGizmo = root;
        this.context.object.mesh.add(root);
        this._syncVolumeGizmoWorldTransform();
    }

    _syncVolumeGizmoWorldTransform() {
        const mesh = this.context.object?.mesh;
        if (!this.volumeGizmo || !mesh || this.destroyed) return;
        mesh.updateWorldMatrix?.(true, false);
        mesh.getWorldPosition(this._gizmoPosition);
        syncComponentGizmoWorldTransform(this.volumeGizmo, mesh, {
            position: this._gizmoPosition
        });
    }

    updateFrame() {
        this._syncVolumeGizmoWorldTransform();
    }

    setEditorFocused() {
        this._updateVolumeGizmo();
    }

    async play() {
        const media = await this._ensureMedia();
        if (!media || this.destroyed) return false;
        return await this._beginPlayback(media);
    }

    async _beginPlayback(media) {
        this._clearFadeTimer();
        const audioContext = media.node?.context;
        if (audioContext?.state === 'suspended') {
            try { await audioContext.resume(); } catch { /* browser gesture policy may still deny */ }
        }
        const component = this.context.getComponent();
        const fadeIn = Math.max(0, Number(component?.properties?.fadeIn) || 0);
        const volume = Math.max(0, Number(component?.properties?.volume) || 0);
        if (media.mixerHandle && fadeIn > 0) {
            media.mixerHandle.update({ gain: 0, active: false });
        }
        await media.element.play();
        if (media.mixerHandle && fadeIn > 0) {
            media.mixerHandle.start({ invokeTransport: false });
            media.mixerHandle.fadeTo(volume, fadeIn);
        } else {
            media.mixerHandle?.update?.({ gain: volume });
            media.mixerHandle?.start?.({ invokeTransport: false });
        }
        return true;
    }

    seek(value) {
        return seekMediaElement(this.media?.element, value);
    }

    getEditorState() {
        const state = { playback: mediaPlaybackState(this.media?.element) };
        if (this.media?.mixerHandle) {
            state.mixer = {
                id: this.media.mixerHandle.id,
                audible: this.media.mixerHandle.audible
            };
        }
        return state;
    }

    pause() {
        return this._endPlayback({ reset: false });
    }

    stop() {
        return this._endPlayback({ reset: true });
    }

    _endPlayback({ reset }) {
        const media = this.media;
        if (!media) return false;
        this._clearFadeTimer();
        const fade = Math.max(0, Number(
            this.context.getComponent?.()?.properties?.fadeOut
        ) || 0);
        const finish = (pause = true) => {
            if (this.media !== media) return;
            if (pause) {
                try { media.element.pause(); } catch { /* already stopped */ }
            }
            if (reset) {
                try { media.element.currentTime = 0; } catch { /* metadata not ready */ }
            }
        };
        if (media.mixerHandle) {
            media.mixerHandle.stop({ fade, onStopped: () => finish(false) });
            return true;
        }
        if (fade > 0) {
            const gain = media.node?.gain?.gain;
            const time = media.node?.context?.currentTime || 0;
            try {
                gain?.cancelScheduledValues?.(time);
                gain?.setValueAtTime?.(Number(gain.value) || 0, time);
                gain?.linearRampToValueAtTime?.(0, time + fade);
            } catch { /* non-Web-Audio fallback remains timer bounded */ }
            this.fadeTimer = globalThis.setTimeout(() => {
                this.fadeTimer = null;
                finish();
            }, fade * 1000);
        } else {
            finish();
        }
        return true;
    }

    _clearFadeTimer() {
        if (this.fadeTimer === null) return false;
        globalThis.clearTimeout(this.fadeTimer);
        this.fadeTimer = null;
        return true;
    }

    async toggle() {
        if (this.media && !this.media.element.paused && !this.media.element.ended) {
            return this.pause();
        }
        return await this.play();
    }

    async update(nextComponent, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* rebuild */ }
        const next = nextComponent.properties || {};
        const before = previous?.properties || {};
        this._updateVolumeGizmo(nextComponent);
        const requiresRebuild = before.asset?.hash !== next.asset?.hash
            || before.spatial !== next.spatial;
        const wasPlaying = !!this.media && !this.media.element.paused && !this.media.element.ended;
        if (requiresRebuild) {
            await this._disposeMedia();
            if (next.autoplay || wasPlaying) await this.play();
        } else {
            this._applySettings();
            if (next.autoplay && !this.media) await this.play();
        }
    }

    async _rebuildForSpatialPolicy() {
        this._updateVolumeGizmo();
        const media = this.media;
        if (!media || media.spatial === this._shouldUseSpatialAudio()) return false;
        const wasPlaying = !media.element.paused && !media.element.ended;
        const currentTime = Number(media.element.currentTime) || 0;
        await this._disposeMedia();
        if (this.destroyed) return false;
        const replacement = await this._ensureMedia();
        if (!replacement || this.destroyed) return false;
        try { replacement.element.currentTime = currentTime; } catch { /* metadata may not be ready */ }
        if (wasPlaying) await this._beginPlayback(replacement);
        return true;
    }

    async _disposeMedia() {
        this._clearFadeTimer();
        this.mediaGeneration++;
        const pending = this.mediaPending;
        this.mediaPending = null;
        const dispose = (media) => {
            if (!media) return;
            media.element.removeEventListener?.('ended', media.onEnded);
            try { media.element.pause(); } catch { /* already stopped */ }
            media.element.removeAttribute('src');
            media.element.load?.();
            try { media.node?.disconnect?.(); } catch { /* not connected */ }
            // THREE.Audio.disconnect() releases its source/panner but leaves
            // the gain node wired to the shared listener. Detach that final
            // Web Audio edge so rebuild/removal cannot leak live nodes.
            try { media.node?.gain?.disconnect?.(); } catch { /* not connected */ }
            media.mixerHandle?.destroy?.();
            media.node?.removeFromParent?.();
            if (media.revokeUrl) URL.revokeObjectURL(media.url);
            if (media.referenceId) {
                this.context.releaseAsset(media.referenceId);
            }
        };
        const media = this.media;
        this.media = null;
        dispose(media);
        if (pending) {
            try { await pending; } catch { /* failed setup has nothing else to release */ }
        }
        // A property change can race lazy creation without destroying the
        // runtime. Dispose media that finished after the first capture too.
        const lateMedia = this.media;
        if (lateMedia?.generation < this.mediaGeneration) {
            this.media = null;
            if (lateMedia !== media) dispose(lateMedia);
        }
    }

    async destroy() {
        this.destroyed = true;
        this.spatialPolicyDisposer?.();
        this.spatialPolicyDisposer = null;
        await this.spatialPolicyTask?.catch?.(() => {});
        this.spatialPolicyTask = null;
        disposeComponentGizmo(this.volumeGizmo);
        this.volumeGizmo = null;
        await this._disposeMedia();
    }
}

export function createAudioSourceComponentDefinition() {
    const invoke = (method) => ({
        displayName: `${method.charAt(0).toUpperCase()}${method.slice(1)} audio`,
        execute(runtime, args) {
            return runtime[method](args);
        }
    });
    return {
        type: 'audio-source',
        version: 2,
        displayName: 'Audio Source',
        description: 'Plays a content-addressed audio asset from an object or as space ambience.',
        category: 'Media',
        targets: ['object', 'space'],
        allowMultiple: true,
        defaultProperties: {
            asset: null,
            volume: 1,
            loop: false,
            autoplay: false,
            spatial: true,
            showVolume: false,
            referenceDistance: 1,
            maxDistance: 25,
            rolloffFactor: 1,
            bus: 'effects',
            priority: 0,
            fadeIn: 0,
            fadeOut: 0,
            occlusion: true,
            occludedGain: 0.35
        },
        propertySchema: {
            asset: { type: 'asset', assetKind: 'audio', label: 'Audio asset' },
            volume: {
                type: 'number', label: 'Volume', min: 0, max: 10, step: 0.05,
                description: '1 is the authored level; higher values boost quiet sources.'
            },
            loop: { type: 'boolean', label: 'Loop' },
            autoplay: { type: 'boolean', label: 'Autoplay' },
            spatial: {
                type: 'boolean', label: 'Spatial audio',
                description: 'Space-level audio is ambient and ignores spatial placement.'
            },
            showVolume: {
                type: 'boolean', label: 'Show playback volume',
                description: 'Shows full-volume and maximum-distance spheres for object spatial audio.',
                visibleWhen: { property: 'spatial', equals: true }
            },
            referenceDistance: {
                type: 'number', label: 'Full-volume distance', min: 0.01, max: 10000, step: 0.1
            },
            maxDistance: {
                type: 'number', label: 'Playback radius', min: 0.01, max: 100000, step: 1
            },
            rolloffFactor: {
                type: 'number', label: 'Distance falloff', min: 0, max: 10, step: 0.1
            },
            bus: {
                type: 'string', label: 'Mixer bus',
                description: 'Routes through the active space Audio Mixer; missing buses fall back to Master.'
            },
            priority: {
                type: 'number', label: 'Voice priority', min: -1000, max: 1000,
                description: 'Higher-priority sources survive bounded voice allocation first.'
            },
            fadeIn: { type: 'number', label: 'Fade in seconds', min: 0, max: 60, step: 0.05 },
            fadeOut: { type: 'number', label: 'Fade out seconds', min: 0, max: 60, step: 0.05 },
            occlusion: {
                type: 'boolean', label: 'Query-based occlusion',
                description: 'Uses bounded Tier 10 segment queries and respects each user’s local audio accessibility settings.'
            },
            occludedGain: {
                type: 'number', label: 'Occluded volume', min: 0, max: 1, step: 0.01,
                visibleWhen: { property: 'occlusion', equals: true }
            }
        },
        migrations: {
            1(component) {
                return {
                    ...component,
                    version: 2,
                    enabled: component.enabled !== false,
                    properties: {
                        ...(component.properties || {}),
                        bus: 'effects',
                        priority: 0,
                        fadeIn: 0,
                        fadeOut: 0,
                        occlusion: true,
                        occludedGain: 0.35
                    }
                };
            }
        },
        replication: {
            runtime: 'local-only',
            fields: { '*': 'authored-configuration' },
            commands: {
                play: 'local-only',
                pause: 'local-only',
                stop: 'local-only',
                toggle: 'local-only',
                seek: 'local-only'
            }
        },
        actions: {
            play: invoke('play'),
            pause: invoke('pause'),
            stop: invoke('stop'),
            toggle: invoke('toggle'),
            seek: invoke('seek')
        },
        runtimeControls: [{
            type: 'time-progress',
            stateKey: 'playback',
            action: 'seek',
            label: 'Playback'
        }],
        createRuntime: (context) => new AudioSourceComponentRuntime(context)
    };
}
