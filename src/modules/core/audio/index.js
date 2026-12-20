// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { setMediaVolume } from '../../../core/mediaVolume.js';
import {
    AUDIO_OUTPUT_DEVICE_SETTING,
    MASTER_VOLUME_SETTING,
    MEDIA_VOLUME_SETTING,
    mediaOutputLevel,
    readSoundPreferences
} from '../../../core/soundPreferences.js';
import { AudioManager } from './AudioManager.js';

// The keys this module answers to. Colour pickers emit settings:changed on
// every frame of a drag, so the handler filters before it does any work.
const WATCHED_SETTINGS = [
    MASTER_VOLUME_SETTING,
    MEDIA_VOLUME_SETTING,
    AUDIO_OUTPUT_DEVICE_SETTING
];

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.audio loading...');

        this.manager = new AudioManager(grid);
        this._updatePending = null;
        this._sound = null;

        // We need to wait for scene to be ready/loaded if it's not already
        // But since load order is manual in Engine.js, we assume scene is loaded or we check in setup
        this.manager.setup();

        // The scene module builds a new camera when it hot-reloads —
        // re-parent the audio listener or spatial audio goes silent.
        grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.scene') this.manager?.setup();
        });
        grid.modules.on('camera:active-changed', () => {
            if (this.manager?.listenerPolicy === 'active-camera') this.manager.setup();
        });
        // Viewer-local projection changes replace the navigation camera even
        // while an authored camera retains render authority. Re-parent the
        // default local-navigation listener at that exact seam.
        grid.modules.on('camera:navigation-changed', () => {
            if (this.manager?.listenerPolicy === 'local-navigation-camera') {
                this.manager.setup();
            }
        });

        // Settings → Hardware → Sound. The levels are kept in memory and patched from the
        // event rather than re-read from storage, so dragging a slider is
        // audible before the write lands.
        this._onSettingChanged = (detail = {}) => {
            if (!WATCHED_SETTINGS.includes(detail.key) || !this._sound) return;
            this._sound = readSoundPreferences({ ...this._sound, [detail.key]: detail.value });
            this._applySoundPreferences();
        };
        grid.modules.on('settings:changed', this._onSettingChanged);
        void this._loadSoundPreferences();

        // Bind API
        this.api.playGlobal = this.api.playGlobal.bind(this);
        this.api.playSpatial = this.api.playSpatial.bind(this);
        this.api.getListener = this.api.getListener.bind(this);
        this.api.registerSource = this.api.registerSource.bind(this);
        this.api.applyMixerConfiguration = this.api.applyMixerConfiguration.bind(this);
        this.api.resetMixerConfiguration = this.api.resetMixerConfiguration.bind(this);
        this.api.applyMixerSnapshot = this.api.applyMixerSnapshot.bind(this);
        this.api.getMixerDiagnostics = this.api.getMixerDiagnostics.bind(this);
        this.api.registerEnvironmentZone = this.api.registerEnvironmentZone.bind(this);
        this.api.setAccessibilityPolicy = this.api.setAccessibilityPolicy.bind(this);
        this.api.isSpatialAudioEnabled = this.api.isSpatialAudioEnabled.bind(this);
        this.api.onSpatialPolicyChanged = this.api.onSpatialPolicyChanged.bind(this);
        this.api.canSelectOutputDevice = this.api.canSelectOutputDevice.bind(this);
    },

    async onUnload(grid) {
        if (this._onSettingChanged) {
            grid.modules.off?.('settings:changed', this._onSettingChanged);
            this._onSettingChanged = null;
        }
        await this._updatePending?.catch?.(() => {});
        this._updatePending = null;
        this.manager?.destroy?.();
        this.manager = null;
        this._sound = null;
    },

    async _loadSoundPreferences() {
        const settings = await this.grid.modules.get('core.storage')?.api?.getUserSettings?.();
        // A reload can land while that read is in flight; the manager the
        // levels were meant for is gone by then.
        if (!this.manager) return;
        this._sound = readSoundPreferences(settings || {});
        this._applySoundPreferences();
    },

    _applySoundPreferences() {
        if (!this.manager || !this._sound) return;
        const level = mediaOutputLevel(this._sound);
        this.manager.setOutputVolume(level);
        // Media elements that never reach the audio graph (a media screen's
        // video, the skybox) are scaled separately — the listener gain cannot
        // see them.
        setMediaVolume(level);
        void this.manager.setOutputDevice(this._sound[AUDIO_OUTPUT_DEVICE_SETTING]);
    },

    onUpdate(deltaTime) {
        // Environment evaluation is internally throttled and query bounded.
        if (this._updatePending || !this.manager) return;
        const manager = this.manager;
        const update = Promise.resolve()
            .then(() => manager.update(deltaTime))
            .catch((error) => {
                console.warn('[Audio] Environment update failed:', error);
            })
            .finally(() => {
                if (this._updatePending === update) this._updatePending = null;
            });
        this._updatePending = update;
    },

    api: {
        async playGlobal(url, volume, loop) {
            return await this.manager.playGlobal(url, volume, loop);
        },

        async playSpatial(url, position, volume, refDistance, loop) {
            return await this.manager.playSpatial(url, position, volume, refDistance, loop);
        },

        // The camera-attached AudioListener — entities that emit positional
        // audio (media files, etc.) build their THREE audio nodes off this.
        getListener() {
            return this.manager.listener;
        },

        registerSource(options = {}) {
            return this.manager?.registerSource?.(options) || null;
        },

        applyMixerConfiguration(ownerToken, value = {}) {
            return this.manager?.applyConfiguration?.(ownerToken, value) || null;
        },

        resetMixerConfiguration(ownerToken) {
            return this.manager?.resetConfiguration?.(ownerToken) || false;
        },

        applyMixerSnapshot(name, options = {}) {
            return this.manager?.mixer?.applySnapshot?.(name, options) || false;
        },

        getMixerDiagnostics() {
            return {
                ...(this.manager?.mixer?.getDiagnostics?.() || {}),
                environment: this.manager?.environment?.getDiagnostics?.() || {}
            };
        },

        registerEnvironmentZone(value = {}) {
            return this.manager?.registerZone?.(value) || null;
        },

        setAccessibilityPolicy(value = {}) {
            return this.manager?.setAccessibilityPolicy?.(value) || null;
        },

        isSpatialAudioEnabled() {
            return this.manager?.isSpatialAudioEnabled?.() !== false;
        },

        onSpatialPolicyChanged(listener) {
            return this.manager?.onSpatialPolicyChanged?.(listener) || (() => {});
        },

        // Whether this runtime can route Grid's audio to a chosen device at
        // all. Settings → Hardware → Sound asks before offering the control.
        canSelectOutputDevice() {
            return typeof this.manager?.listener?.context?.setSinkId === 'function';
        }
    }
};
