// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    AUDIO_MIXER_LIMITS,
    AudioEnvironment,
    AudioMixer
} from './AudioMixer.js';

export class AudioManager {
    constructor(grid) {
        this.grid = grid;
        this.listener = new THREE.AudioListener();
        this.loader = new THREE.AudioLoader();
        this.sounds = new Map(); // Cache for buffers
        this.mixer = new AudioMixer({
            context: this.listener.context,
            destination: this.listener.getInput?.() || this.listener.gain
        });
        this.environment = new AudioEnvironment({
            query: (query) => {
                const physics = this.grid.modules.get('core.physics');
                if (query.kind !== 'segment' || !physics?.api?.segmentCast) return [];
                return physics.api.segmentCast({
                    start: query.from,
                    end: query.to,
                    maxResults: query.maxResults,
                    includeTriggers: query.includeTriggers,
                    layers: query.layers,
                    mask: query.mask
                }) || [];
            }
        });
        this.mixerOwner = null;
        this.mixerBusHandles = [];
        this.zoneHandles = new Map();
        this.sourceRecords = new Map();
        this.helperSounds = new Map();
        this.helperSoundSequence = 0;
        this.environmentElapsed = 0;
        this.listenerPolicy = 'local-navigation-camera';
        this.defaultVoiceLimit = this.mixer.limits.maxVoices;
        this.spatialPolicyListeners = new Set();
        // The device's own level, from Settings → Hardware → Sound. Deliberately not part
        // of the mixer bus graph: a space owns that graph through
        // applyConfiguration, and a space must never be able to turn the
        // user's volume back up. The listener gain sits downstream of every
        // bus, so this is the last thing that touches the signal.
        this.outputVolume = 1;
        this.outputDeviceId = '';
        this.destroyed = false;
    }

    setup() {
        // Attach listener to camera
        const sceneModule = this.grid.modules.get('core.scene');
        const camera = this.listenerPolicy === 'active-camera'
            ? sceneModule?.api?.getRenderCamera?.() || sceneModule?.camera
            : sceneModule?.api?.getNavigationCamera?.() || sceneModule?.camera;
        if (camera && this.isSpatialAudioEnabled()) {
            camera.add(this.listener);
            console.log('AudioListener attached to camera');
        } else {
            this.listener.parent?.remove?.(this.listener);
            if (!camera && this.isSpatialAudioEnabled()) {
                console.warn('core.scene not found or camera missing, audio might not work correctly');
            }
        }
    }

    /** Set the device output level (0..1) applied after the whole mixer. */
    setOutputVolume(value) {
        const level = Number(value);
        this.outputVolume = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 1;
        this.listener?.setMasterVolume?.(this.outputVolume);
        return this.outputVolume;
    }

    /**
     * Send the whole audio graph to a specific output device. Chromium only
     * grew AudioContext.setSinkId recently and browsers outside Electron may
     * not have it at all, so an unavailable sink is reported rather than
     * thrown — the user keeps their system default and the setting is inert.
     */
    async setOutputDevice(deviceId = '') {
        const next = typeof deviceId === 'string' ? deviceId : '';
        const context = this.listener?.context;
        if (typeof context?.setSinkId !== 'function') return false;
        if (next === this.outputDeviceId) return true;
        try {
            await context.setSinkId(next);
            this.outputDeviceId = next;
            return true;
        } catch (error) {
            console.warn('[Audio] Could not switch the output device:', error);
            return false;
        }
    }

    async loadSound(url) {
        if (this.sounds.has(url)) return this.sounds.get(url);

        return new Promise((resolve, reject) => {
            this.loader.load(
                url,
                (buffer) => {
                    this.sounds.set(url, buffer);
                    resolve(buffer);
                },
                (xhr) => {
                    // Progress
                },
                (err) => {
                    console.error('An error happened loading sound:', url, err);
                    reject(err);
                }
            );
        });
    }

    _ownHelperSound(sound, cleanup) {
        if (!sound || typeof cleanup !== 'function') return sound;
        const priorEnded = typeof sound.onEnded === 'function' ? sound.onEnded : null;
        const priorStop = typeof sound.stop === 'function' ? sound.stop.bind(sound) : null;
        let active = true;
        const finish = () => {
            if (!active) return false;
            active = false;
            this.helperSounds.delete(sound);
            cleanup();
            return true;
        };
        sound.onEnded = (...args) => {
            finish();
            return priorEnded?.call(sound, ...args);
        };
        if (priorStop) {
            sound.stop = (...args) => {
                try {
                    return priorStop(...args);
                } finally {
                    finish();
                }
            };
        }
        this.helperSounds.set(sound, finish);
        return sound;
    }

    async playGlobal(url, volume = 1.0, loop = false) {
        try {
            const buffer = await this.loadSound(url);
            const sound = new THREE.Audio(this.listener);
            sound.setBuffer(buffer);
            sound.setLoop(loop);
            const source = this.registerSource({
                id: `global:${url}:${++this.helperSoundSequence}`,
                node: sound.gain,
                gain: volume,
                spatial: false,
                active: true
            });
            sound.setVolume(source ? 1 : volume);
            this._ownHelperSound(sound, () => source?.destroy?.());
            sound.play();
            return sound;
        } catch (e) {
            console.error('Failed to play global sound:', e);
            return null;
        }
    }

    async playSpatial(url, position, volume = 1.0, refDistance = 1, loop = false) {
        try {
            const buffer = await this.loadSound(url);
            const spatial = this.isSpatialAudioEnabled();
            const sound = spatial
                ? new THREE.PositionalAudio(this.listener)
                : new THREE.Audio(this.listener);
            sound.setBuffer(buffer);
            if (spatial) sound.setRefDistance(refDistance);
            sound.setLoop(loop);

            // Create a dummy object or attach to existing mesh if passed?
            // For now, let's assume we just want to play at a position.
            // PositionalAudio needs to be added to an Object3D in the scene to work properly with transforms.
            const source = new THREE.Object3D();
            source.position.set(position.x, position.y, position.z);

            const sceneModule = this.grid.modules.get('core.scene');
            if (sceneModule && sceneModule.scene) {
                sceneModule.scene.add(source);
                source.add(sound);

                const mixerSource = this.registerSource({
                    id: `spatial:${url}:${++this.helperSoundSequence}`,
                    node: sound.gain,
                    gain: volume,
                    spatial,
                    position: () => source.position,
                    active: true
                });
                sound.setVolume(mixerSource ? 1 : volume);
                this._ownHelperSound(sound, () => {
                    mixerSource?.destroy?.();
                    source.removeFromParent?.();
                });
                sound.play();
                return sound;
            } else {
                console.warn('Cannot play spatial audio: scene not found');
            }
        } catch (e) {
            console.error('Failed to play spatial sound:', e);
            return null;
        }
    }

    registerSource(options = {}) {
        const handle = this.mixer.registerSource(options);
        const record = {
            id: handle.id,
            handle,
            position: typeof options.position === 'function'
                ? options.position
                : () => options.position || { x: 0, y: 0, z: 0 },
            occlusion: options.occlusion !== false,
            occludedGain: options.occludedGain,
            spatial: options.spatial !== false
        };
        this.sourceRecords.set(handle.id, record);
        const destroy = handle.destroy.bind(handle);
        const update = handle.update.bind(handle);
        handle.update = (patch = {}) => {
            if (patch.position !== undefined) {
                record.position = typeof patch.position === 'function'
                    ? patch.position
                    : () => patch.position || { x: 0, y: 0, z: 0 };
            }
            if (patch.occlusion !== undefined) record.occlusion = patch.occlusion !== false;
            if (patch.occludedGain !== undefined) record.occludedGain = patch.occludedGain;
            if (patch.spatial !== undefined) record.spatial = patch.spatial !== false;
            return update(patch);
        };
        handle.destroy = () => {
            this.sourceRecords.delete(handle.id);
            return destroy();
        };
        return handle;
    }

    applyConfiguration(ownerToken, value = {}) {
        if (ownerToken === null || ownerToken === undefined) return null;
        if (!value || typeof value !== 'object' || Array.isArray(value)) value = {};
        if (this.mixerOwner !== ownerToken) this._clearMixerConfiguration();
        this.mixerOwner = ownerToken;
        const previousSpatial = this.isSpatialAudioEnabled();
        const buses = Array.isArray(value.buses) ? value.buses : [];
        const nextIds = new Set(buses.map((bus) => String(bus?.id || '')).filter(Boolean));
        for (const handle of this.mixerBusHandles.splice(0)) handle.destroy?.();
        this.mixer.clearSnapshots();
        const voiceLimit = this.mixer.setVoiceLimit(Number.isFinite(Number(value.voiceLimit))
            ? Number(value.voiceLimit)
            : this.defaultVoiceLimit);
        this._resetMasterBus(voiceLimit);
        for (const bus of buses) {
            if (!bus?.id || bus.id === 'master') {
                if (bus?.id === 'master') this.mixer.updateBus('master', bus);
                continue;
            }
            this.mixerBusHandles.push(this.mixer.registerBus(bus));
        }
        for (const snapshot of Array.isArray(value.snapshots) ? value.snapshots : []) {
            if (snapshot?.id || snapshot?.name) {
                this.mixer.registerSnapshot(snapshot.id || snapshot.name, snapshot.values || snapshot.buses || {});
            }
        }
        this.listenerPolicy = ['local-navigation-camera', 'active-camera', 'non-spatial']
            .includes(value.listenerPolicy) ? value.listenerPolicy : 'local-navigation-camera';
        this.setup();
        this._notifySpatialPolicyChanged(previousSpatial);
        if (value.activeSnapshot) {
            this.mixer.applySnapshot(value.activeSnapshot, { fade: Number(value.transition) || 0 });
        }
        // `nextIds` is intentionally materialized before rebuild so malformed
        // duplicate records cannot silently expand the active graph.
        return { buses: nextIds.size, voices: this.mixer.getDiagnostics().voiceCount };
    }

    _clearMixerConfiguration() {
        for (const handle of this.mixerBusHandles.splice(0)) handle.destroy?.();
        this.mixer.clearSnapshots();
        const voiceLimit = this.defaultVoiceLimit || AUDIO_MIXER_LIMITS.maxVoices;
        this.mixer.setVoiceLimit(voiceLimit);
        this._resetMasterBus(voiceLimit);
        this.mixer.setDynamicRange(this.environment?.settings?.dynamicRange || 'full');
        this.mixerOwner = null;
    }

    _resetMasterBus(voiceLimit) {
        this.mixer.updateBus('master', {
            label: 'Master', parent: '', gain: 1, mute: false, solo: false,
            voiceLimit,
            filterConfig: { type: 'none', frequency: 20000, q: 1 },
            sends: []
        });
    }

    resetConfiguration(ownerToken) {
        if (this.mixerOwner !== ownerToken) return false;
        const previousSpatial = this.isSpatialAudioEnabled();
        this._clearMixerConfiguration();
        this.listenerPolicy = 'local-navigation-camera';
        this.setup();
        this._notifySpatialPolicyChanged(previousSpatial);
        return true;
    }

    registerZone(value = {}) {
        const zoneId = String(value.id || '').trim();
        if (!zoneId) return null;
        this.zoneHandles.get(zoneId)?.destroy?.();
        let dispose = this.environment.registerZone(value);
        let current = { ...value, id: zoneId };
        const handle = {
            id: zoneId,
            update: (patch = {}) => {
                dispose?.();
                current = { ...current, ...patch, id: zoneId };
                dispose = this.environment.registerZone(current);
                return true;
            },
            destroy: () => {
                if (!dispose) return false;
                dispose();
                dispose = null;
                if (this.zoneHandles.get(zoneId) === handle) this.zoneHandles.delete(zoneId);
                return true;
            }
        };
        this.zoneHandles.set(zoneId, handle);
        return handle;
    }

    async update(deltaTime = 0) {
        if (this.destroyed) return;
        this.environmentElapsed += Math.max(0, Number(deltaTime) || 0);
        if (this.environmentElapsed < 0.1) return;
        this.environmentElapsed %= 0.1;
        const scene = this.grid.modules.get('core.scene');
        const listener = (this.listenerPolicy === 'active-camera'
            ? scene?.api?.getRenderCamera?.()?.position
            : scene?.api?.getPlayerPose?.()?.position)
            || scene?.camera?.position
            || { x: 0, y: 0, z: 0 };
        const sources = [...this.sourceRecords.values()].map((record) => ({
            id: record.id,
            handle: record.handle,
            position: record.position?.() || { x: 0, y: 0, z: 0 },
            occlusion: record.occlusion,
            occludedGain: record.occludedGain,
            spatial: record.spatial
        }));
        await this.environment.evaluate(sources, listener);
        if (this.destroyed) return;
        this.mixer.sampleMeters();
    }

    isSpatialAudioEnabled() {
        return this.listenerPolicy !== 'non-spatial'
            && this.environment?.settings?.spatial !== false;
    }

    setAccessibilityPolicy(value = {}) {
        const previousSpatial = this.isSpatialAudioEnabled();
        const settings = this.environment.setSettings(value);
        this.mixer.setDynamicRange(settings.dynamicRange);
        this.setup();
        this._notifySpatialPolicyChanged(previousSpatial);
        return settings;
    }

    onSpatialPolicyChanged(listener) {
        if (typeof listener !== 'function' || this.destroyed) return () => {};
        this.spatialPolicyListeners.add(listener);
        return () => this.spatialPolicyListeners.delete(listener);
    }

    _notifySpatialPolicyChanged(previousSpatial) {
        const enabled = this.isSpatialAudioEnabled();
        if (previousSpatial === enabled) return false;
        const detail = { enabled };
        this.grid.modules.emit?.('audio:spatial-policy-changed', detail);
        for (const listener of [...this.spatialPolicyListeners]) {
            try {
                Promise.resolve(listener(detail)).catch((error) => {
                    console.warn('[Audio] Spatial-policy listener failed:', error);
                });
            } catch (error) {
                console.warn('[Audio] Spatial-policy listener failed:', error);
            }
        }
        return true;
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        this.spatialPolicyListeners.clear();
        for (const [sound, finish] of [...this.helperSounds]) {
            try { sound.stop?.(); } catch { finish(); }
        }
        this.helperSounds.clear();
        for (const handle of [...this.zoneHandles.values()]) handle.destroy?.();
        this.zoneHandles.clear();
        for (const record of [...this.sourceRecords.values()]) record.handle?.destroy?.();
        this.sourceRecords.clear();
        this._clearMixerConfiguration();
        this.environment.destroy();
        this.mixer.destroy();
        this.listener.parent?.remove?.(this.listener);
        return true;
    }
}
