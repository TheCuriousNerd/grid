// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    PUSH_TO_TALK_ACTION,
    isSoundSetting,
    readSoundPreferences
} from '../../../core/soundPreferences.js';
import { VoiceManager } from './VoiceManager.js';

export function registerVoiceConsoleCommand(module, ctx = null) {
    const grid = module?.grid;
    const consoleApi = grid?.modules?.get?.('core.console')?.api;
    if (!consoleApi?.registerCommand) return false;
    const owner = grid.moduleId || 'core.voice';
    const log = (message, color = '#cbd5e1', level = 'log') =>
        grid.modules.get('core.console')?.api?.log?.(message, color, level);
    const dispose = consoleApi.registerCommand('voice', (args = []) => {
        const sub = String(args[0] || 'status').toLowerCase();
        if (args.length > 1 || !['status', 'peers', 'devices'].includes(sub)) {
            log('Usage: voice [status|peers|devices]', '#ff7272', 'error');
            return;
        }
        const api = grid.modules.get('core.voice')?.api || module.api;
        const diagnostics = api?.getDiagnostics?.();
        if (!diagnostics) {
            log('Voice diagnostics are unavailable.', '#ff7272', 'error');
            return;
        }
        if (sub === 'status') {
            log(
                `Voice: microphone ${diagnostics.enabled ? 'on' : 'off'} · `
                + `${diagnostics.muted ? 'muted' : 'unmuted'} · ${diagnostics.transmitMode}`
                + ` · ${diagnostics.transmitting ? 'transmitting' : 'idle'}`,
                '#67d8ef',
                'info'
            );
            log(
                `  ${diagnostics.peers?.length || 0} calls · context ${diagnostics.contextState}`
                + ` · level ${Math.round((Number(diagnostics.audioLevel) || 0) * 100)}%`
                + (diagnostics.transmissionBlocked
                    ? ` · blocked by ${diagnostics.transmissionBlockCount} subsystem(s)` : ''),
                '#cbd5e1'
            );
            return;
        }
        if (sub === 'devices') {
            log(`Voice devices: input ${diagnostics.inputDevice} · output ${diagnostics.outputDevice}`,
                '#67d8ef', 'info');
            log(
                `  audio context ${diagnostics.contextState} · output sink `
                + `${diagnostics.outputSinkApplied ? 'applied' : 'default/fallback'} · `
                + `volume ${Math.round((Number(diagnostics.outputVolume) || 0) * 100)}%`
            );
            return;
        }

        const peers = diagnostics.peers || [];
        log(`Voice peers (${peers.length}):`, '#67d8ef', 'info');
        if (!peers.length) log('  none', '#91a0b5', 'info');
        const network = grid.modules.get('core.network')?.api;
        for (const peer of peers) {
            const name = network?.getPeerById?.(peer.peerId)?.name || peer.peerId;
            const latency = peer.metrics?.latencyMs == null ? '--' : `${peer.metrics.latencyMs} ms`;
            log(
                `  ${name} · ${peer.state} · ${peer.quality} · latency ${latency}`
                + ` · audio ${peer.remoteAudio ? 'receiving' : 'pending'}`
            );
        }
    }, 'Inspect microphone, devices, and active voice calls', {
        owner,
        usage: 'voice [status|peers|devices]',
        examples: ['voice', 'voice peers', 'voice devices'],
        category: 'Voice'
    });
    if (dispose) ctx?.use?.(dispose);
    return !!dispose;
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.voice loading...');

        this.manager = new VoiceManager(grid);
        await this.manager.init();
        registerVoiceConsoleCommand(this, ctx);

        this._bindPushToTalk();
        this._watchSoundPreferences();

        // Bind API methods
        this.api.enableMicrophone = this.api.enableMicrophone.bind(this);
        this.api.disableMicrophone = this.api.disableMicrophone.bind(this);
        this.api.mute = this.api.mute.bind(this);
        this.api.unmute = this.api.unmute.bind(this);
        this.api.toggleMute = this.api.toggleMute.bind(this);
        this.api.setTransmissionBlocked = this.api.setTransmissionBlocked.bind(this);
        this.api.isTransmissionBlocked = this.api.isTransmissionBlocked.bind(this);
        this.api.startCall = this.api.startCall.bind(this);
        this.api.endCall = this.api.endCall.bind(this);
        this.api.endAllCalls = this.api.endAllCalls.bind(this);
        this.api.setVolume = this.api.setVolume.bind(this);
        this.api.setMasterVolume = this.api.setMasterVolume.bind(this);
        this.api.setTransmitMode = this.api.setTransmitMode.bind(this);
        this.api.getTransmitMode = this.api.getTransmitMode.bind(this);
        this.api.setPushToTalkActive = this.api.setPushToTalkActive.bind(this);
        this.api.isTransmitting = this.api.isTransmitting.bind(this);
        this.api.setInputDevice = this.api.setInputDevice.bind(this);
        this.api.setOutputDevice = this.api.setOutputDevice.bind(this);
        this.api.isEnabled = this.api.isEnabled.bind(this);
        this.api.isMuted = this.api.isMuted.bind(this);
        this.api.isSpeaking = this.api.isSpeaking.bind(this);
        this.api.getAudioLevel = this.api.getAudioLevel.bind(this);
        this.api.getConnectedPeers = this.api.getConnectedPeers.bind(this);
        this.api.getCallState = this.api.getCallState.bind(this);
        this.api.getDiagnostics = this.api.getDiagnostics.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    onUpdate(deltaTime) {
        // Update spatial audio positions
        if (this.manager) {
            this.manager.update();
        }
    },

    onUnload(grid) {
        const input = grid.modules.get('core.input');
        if (input?.api && this._onPushToTalkDown) {
            input.api.off?.(PUSH_TO_TALK_ACTION, this._onPushToTalkDown);
            input.api.offRelease?.(PUSH_TO_TALK_ACTION, this._onPushToTalkUp);
        }
        // The action row goes with the module that answers it. core.input
        // purges by owner too, so this only matters when core.input outlives
        // us in the other order.
        this._disposeAction?.();
        this._disposeAction = null;
        this._onPushToTalkDown = null;
        this._onPushToTalkUp = null;

        if (this._onSettingChanged) {
            grid.modules.off?.('settings:changed', this._onSettingChanged);
            this._onSettingChanged = null;
        }
        this._sound = null;

        if (this.manager) {
            this.manager.destroy();
        }
    },

    // The push-to-talk key. core.input keeps the action listed in the keybind
    // editor even with no key on it, which is how a blank default stays
    // discoverable instead of being a setting nothing can reach.
    _bindPushToTalk() {
        const input = this.grid.modules.get('core.input');
        if (!input?.api?.registerAction) return;
        this._disposeAction = input.api.registerAction(PUSH_TO_TALK_ACTION, {
            owner: this.grid.moduleId || 'core.voice'
        });
        this._onPushToTalkDown = () => this.manager?.setPushToTalkActive(true);
        this._onPushToTalkUp = () => this.manager?.setPushToTalkActive(false);
        input.api.on(PUSH_TO_TALK_ACTION, this._onPushToTalkDown);
        // Releases also arrive when the window loses focus or the key is
        // rebound mid-hold, so the microphone can never be left open.
        input.api.onRelease?.(PUSH_TO_TALK_ACTION, this._onPushToTalkUp);
    },

    _watchSoundPreferences() {
        // Levels and device choices are kept in memory and patched from the
        // event, so a slider drag is audible before the write lands.
        this._sound = null;
        this._onSettingChanged = (detail = {}) => {
            if (!isSoundSetting(detail.key) || !this._sound) return;
            this._sound = readSoundPreferences({ ...this._sound, [detail.key]: detail.value });
            this.manager?.applySoundPreferences(this._sound);
        };
        this.grid.modules.on('settings:changed', this._onSettingChanged);
        void this._loadSoundPreferences();
    },

    async _loadSoundPreferences() {
        const settings = await this.grid.modules.get('core.storage')?.api?.getUserSettings?.();
        // A reload can land while that read is in flight.
        if (!this.manager) return;
        this._sound = readSoundPreferences(settings || {});
        await this.manager.applySoundPreferences(this._sound);
    },

    api: {
        // Microphone control
        async enableMicrophone() {
            return await this.manager.enableMicrophone();
        },

        disableMicrophone() {
            this.manager.disableMicrophone();
        },

        // Mute control
        mute() {
            this.manager.mute();
        },

        unmute() {
            this.manager.unmute();
        },

        toggleMute() {
            return this.manager.toggleMute();
        },

        setTransmissionBlocked(reason, blocked) {
            return this.manager.setTransmissionBlocked(reason, blocked);
        },

        isTransmissionBlocked(reason = null) {
            return this.manager.isTransmissionBlocked(reason);
        },

        // Call management
        async startCall(peerId) {
            return await this.manager.startCall(peerId);
        },

        endCall(peerId) {
            return this.manager.endCall(peerId);
        },

        endAllCalls() {
            this.manager.endAllCalls();
        },

        // Volume control
        setVolume(peerId, volume) {
            this.manager.setVolume(peerId, volume);
        },

        setMasterVolume(volume) {
            return this.manager.setMasterVolume(volume);
        },

        // Voice activation vs push to talk
        setTransmitMode(mode) {
            return this.manager.setTransmitMode(mode);
        },

        getTransmitMode() {
            return this.manager.getTransmitMode();
        },

        setPushToTalkActive(active) {
            return this.manager.setPushToTalkActive(active);
        },

        isTransmitting() {
            return this.manager.isTransmitting();
        },

        // Devices
        async setInputDevice(deviceId) {
            return await this.manager.setInputDevice(deviceId);
        },

        async setOutputDevice(deviceId) {
            return await this.manager.setOutputDevice(deviceId);
        },

        // State getters
        isEnabled() {
            return this.manager.isEnabled();
        },

        isMuted() {
            return this.manager.isMuted();
        },

        isSpeaking() {
            return this.manager.isSpeaking();
        },

        getAudioLevel() {
            return this.manager.getAudioLevel();
        },

        getConnectedPeers() {
            return this.manager.getConnectedPeers();
        },

        getCallState(peerId) {
            return this.manager.getCallState(peerId);
        },

        getDiagnostics() {
            return this.manager.getDiagnostics();
        },

        // Event listeners
        on(event, callback) {
            this.manager.on(event, callback);
        },

        off(event, callback) {
            this.manager.off(event, callback);
        }
    }
};
