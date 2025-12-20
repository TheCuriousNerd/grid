import { VoiceManager } from './VoiceManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.voice loading...');

        this.manager = new VoiceManager(grid);
        await this.manager.init();

        // Bind API methods
        this.api.enableMicrophone = this.api.enableMicrophone.bind(this);
        this.api.disableMicrophone = this.api.disableMicrophone.bind(this);
        this.api.mute = this.api.mute.bind(this);
        this.api.unmute = this.api.unmute.bind(this);
        this.api.toggleMute = this.api.toggleMute.bind(this);
        this.api.startCall = this.api.startCall.bind(this);
        this.api.endCall = this.api.endCall.bind(this);
        this.api.endAllCalls = this.api.endAllCalls.bind(this);
        this.api.setVolume = this.api.setVolume.bind(this);
        this.api.setMasterVolume = this.api.setMasterVolume.bind(this);
        this.api.isEnabled = this.api.isEnabled.bind(this);
        this.api.isMuted = this.api.isMuted.bind(this);
        this.api.isSpeaking = this.api.isSpeaking.bind(this);
        this.api.getAudioLevel = this.api.getAudioLevel.bind(this);
        this.api.getConnectedPeers = this.api.getConnectedPeers.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    onUpdate(deltaTime) {
        // Update spatial audio positions
        if (this.manager) {
            this.manager.update();
        }
    },

    onUnload() {
        if (this.manager) {
            this.manager.destroy();
        }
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
            this.manager.setMasterVolume(volume);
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

        // Event listeners
        on(event, callback) {
            this.manager.on(event, callback);
        },

        off(event, callback) {
            this.manager.off(event, callback);
        }
    }
};
