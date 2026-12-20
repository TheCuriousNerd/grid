// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { iceServers, privacy } from '../users/Privacy.js';
import {
    AUDIO_INPUT_DEVICE_SETTING,
    AUDIO_OUTPUT_DEVICE_SETTING,
    PUSH_TO_TALK_MODE,
    VOICE_TRANSMIT_MODE_SETTING,
    normalizeDeviceId,
    normalizeTransmitMode,
    voiceOutputLevel
} from '../../../core/soundPreferences.js';

/**
 * VoiceManager - WebRTC voice chat with spatial audio
 *
 * Features:
 * - Microphone capture with echo cancellation, on a chosen input device
 * - Voice Activity Detection (VAD), or push-to-talk
 * - WebRTC peer connections for audio streaming
 * - Spatial audio positioning at avatar locations
 * - Mute/unmute controls, and a device-wide voice level
 */
export class VoiceManager {
    constructor(grid) {
        this.grid = grid;

        // Local state
        this.localStream = null;
        this.audioContext = null;
        this.analyser = null;
        this.mediaStreamSource = null;

        // WebRTC connections
        this.offers = new Map();
        this.peerConnections = new Map(); // peerId -> RTCPeerConnection
        this.remoteStreams = new Map(); // peerId -> { stream, audio, panner }

        // Voice state
        this.enabled = false;
        this.muted = false;
        // Independent systems can suspend microphone transmission without
        // rewriting the user's own mute preference. Reasons are idempotent:
        // removing Party's block, for example, cannot unmute the user or clear
        // a block owned by another feature.
        this.transmissionBlocks = new Set();
        this.speaking = false;
        this.audioLevel = 0;
        this.peerQuality = new Map(); // peerId -> { quality, metrics }
        this.lastStatsPoll = 0;
        this.statsIntervalMs = 2000;

        // How the microphone opens: always (voice activity) or only while the
        // push-to-talk key is held. Push-to-talk gates the track's `enabled`
        // flag rather than the capture itself — reopening getUserMedia on
        // every keypress would cost hundreds of milliseconds of the first word
        // and re-prompt on some platforms.
        this.transmitMode = 'voice-activity';
        this.pushToTalkHeld = false;

        // Devices and levels from Settings → Hardware → Sound. An empty id means the
        // system default.
        this.inputDeviceId = '';
        this.outputDeviceId = '';
        this.outputSinkApplied = false;
        this.outputVolume = 1;
        this.restartingCapture = null;

        // VAD settings
        this.vadThreshold = 0.02;
        this.vadSmoothingFrames = 5;
        this.vadHistory = [];

        // Spatial audio
        this.listener = null;

        // Event listeners
        this.eventListeners = new Map();
        this._networkHandlers = null;
        this._boundNetworkApi = null;
        this._onNetworkModuleChanged = null;

        // Animation frame for VAD
        this.vadAnimationFrame = null;
    }

    async init() {
        // Set up audio context for spatial audio
        this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
        this.listener = this.audioContext.listener;

        // Listen for network events
        this._setupNetworkListeners();
        this._onNetworkModuleChanged = ({ id }) => {
            if (id === 'core.network') this._bindNetworkListeners();
        };
        this.grid.modules.on?.('module:loaded', this._onNetworkModuleChanged);
        this.grid.modules.on?.('module:reloaded', this._onNetworkModuleChanged);

        console.log('[Voice] Initialized');
    }

    _setupNetworkListeners() {
        // Handlers are kept so destroy() can unhook them — otherwise a
        // dead manager keeps answering voice offers after unload. They also
        // stay reference-stable when core.network hot-swaps underneath us.
        this._networkHandlers = {
            'message': async (msg) => {
                if (msg.data?.type === 'voice-offer') {
                    await this._handleVoiceOffer(msg.from, msg.data);
                } else if (msg.data?.type === 'voice-answer') {
                    await this._handleVoiceAnswer(msg.from, msg.data);
                } else if (msg.data?.type === 'voice-ice') {
                    await this._handleIceCandidate(msg.from, msg.data);
                } else if (msg.data?.type === 'voice-end') {
                    this._handleVoiceEnd(msg.from);
                }
            },
            'peer-left': (peer) => this._handlePeerDeparture(peer, 'peer-left'),
            'peer-disconnected': (peer) =>
                this._handlePeerDeparture(peer, 'peer-disconnected')
        };

        this._bindNetworkListeners();
    }

    _bindNetworkListeners() {
        // Network's core definition may be reused while its manager is
        // replaced. Calling off/on through the live API deliberately refreshes
        // the carried listener set in that case; distinct module objects work
        // through the same path.
        this._unbindNetworkListeners();
        const api = this.grid.modules.get('core.network')?.api;
        if (!api?.on) return;
        for (const [event, handler] of Object.entries(this._networkHandlers)) {
            api.on(event, handler);
        }
        this._boundNetworkApi = api;
    }

    _unbindNetworkListeners() {
        if (!this._boundNetworkApi || !this._networkHandlers) return;
        for (const [event, handler] of Object.entries(this._networkHandlers)) {
            this._boundNetworkApi.off?.(event, handler);
        }
        this._boundNetworkApi = null;
    }

    _handlePeerDeparture(peer, reason) {
        const peerId = peer?.id;
        if (!peerId) return;
        const hadCall = this.peerConnections.has(peerId)
            || this.remoteStreams.has(peerId);
        this._cleanupPeerConnection(peerId);
        if (!hadCall) return;
        this._emit('call-state-changed', { peerId, state: 'idle', reason });
        this._emit('call-ended', { peerId, reason });
    }

    // Open the capture device the user chose, or the system default. An
    // `exact` device id is what makes the choice stick — a bare id is only a
    // preference and Chromium silently falls back — so a device that has been
    // unplugged fails loudly enough to report instead of quietly recording
    // from somewhere else.
    _openMicrophone() {
        const audio = {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
        };
        if (this.inputDeviceId) audio.deviceId = { exact: this.inputDeviceId };
        return navigator.mediaDevices.getUserMedia({ audio });
    }

    // Enable microphone
    async enableMicrophone() {
        if (this.localStream) {
            console.log('[Voice] Microphone already enabled');
            return this.localStream;
        }

        try {
            this.localStream = await this._openMicrophone();

            // Set up VAD
            this._setupVAD();

            this.enabled = true;
            // Push-to-talk starts closed: the mic is live but no track leaves
            // until the key is held.
            this._applyTransmitState();
            this._emit('microphone-enabled');

            console.log('[Voice] Microphone enabled');
            return this.localStream;
        } catch (e) {
            console.error('[Voice] Failed to enable microphone:', e);
            this._emit('microphone-error', { error: e.message });
            throw e;
        }
    }

    // Disable microphone
    disableMicrophone() {
        if (this.localStream) {
            this.localStream.getTracks().forEach(track => track.stop());
            this.localStream = null;
        }

        this._teardownVAD();

        this.enabled = false;
        this.speaking = false;
        this.audioLevel = 0;
        this.pushToTalkHeld = false;

        this._updatePresenceSpeaking(false, 0);
        this._emit('microphone-disabled');

        console.log('[Voice] Microphone disabled');
    }

    // Mute/unmute
    mute() {
        this.muted = true;
        this._applyTransmitState();
        this._emit('muted');
    }

    unmute() {
        this.muted = false;
        this._applyTransmitState();
        this._emit('unmuted');
    }

    toggleMute() {
        if (this.muted) {
            this.unmute();
        } else {
            this.mute();
        }
        return this.muted;
    }

    setTransmissionBlocked(reason, blocked) {
        const token = typeof reason === 'string' ? reason.trim() : '';
        if (!token || token.length > 120) return false;
        const hadReason = this.transmissionBlocks.has(token);
        if (blocked === true) this.transmissionBlocks.add(token);
        else this.transmissionBlocks.delete(token);
        const hasReason = this.transmissionBlocks.has(token);
        if (hadReason !== hasReason) {
            this._applyTransmitState();
            this._emit('transmission-block-changed', {
                reason: token,
                blocked: hasReason,
                blockedReasons: Object.freeze([...this.transmissionBlocks])
            });
        }
        return hasReason;
    }

    isTransmissionBlocked(reason = null) {
        if (reason === null || reason === undefined) {
            return this.transmissionBlocks.size > 0;
        }
        return this.transmissionBlocks.has(String(reason));
    }

    // --- Transmission mode ---

    setTransmitMode(mode) {
        const next = normalizeTransmitMode(mode);
        if (next === this.transmitMode) return next;
        this.transmitMode = next;
        // Leaving push-to-talk with the key still down would strand the hold.
        if (next !== PUSH_TO_TALK_MODE) this.pushToTalkHeld = false;
        this._applyTransmitState();
        this._emit('transmit-mode-changed', { mode: next });
        return next;
    }

    getTransmitMode() {
        return this.transmitMode;
    }

    /** Called from the push-to-talk keybind's press and release. */
    setPushToTalkActive(active) {
        const held = active === true;
        if (held === this.pushToTalkHeld) return this.isTransmitting();
        this.pushToTalkHeld = held;
        // Held state is tracked in either mode so switching to push-to-talk
        // with the key already down does not need a fresh press.
        if (this.transmitMode === PUSH_TO_TALK_MODE) {
            this._applyTransmitState();
            this._emit(held ? 'push-to-talk-start' : 'push-to-talk-stop');
        }
        return this.isTransmitting();
    }

    /** Whether anything the microphone hears is currently leaving this device. */
    isTransmitting() {
        if (!this.enabled || this.muted || this.transmissionBlocks.size > 0) return false;
        return this.transmitMode !== PUSH_TO_TALK_MODE || this.pushToTalkHeld;
    }

    // The single place track.enabled is decided. User mute, scoped transmission
    // blocks, push-to-talk, and capture restarts all funnel through here so no
    // two of them can disagree about whether the microphone is open.
    _applyTransmitState() {
        const live = this.isTransmitting();
        this.localStream?.getAudioTracks?.().forEach((track) => {
            track.enabled = live;
        });
        if (!live && this.speaking) {
            this.speaking = false;
            this._updatePresenceSpeaking(false, this.audioLevel);
            this._emit('speaking-stop');
        }
        return live;
    }

    // --- Devices and levels ---

    /** Apply the device's stored sound preferences (Settings → Hardware → Sound). */
    applySoundPreferences(preferences = {}) {
        this.setMasterVolume(voiceOutputLevel(preferences));
        this.setTransmitMode(preferences[VOICE_TRANSMIT_MODE_SETTING]);
        void this.setOutputDevice(preferences[AUDIO_OUTPUT_DEVICE_SETTING]);
        return this.setInputDevice(preferences[AUDIO_INPUT_DEVICE_SETTING]);
    }

    /**
     * Choose the capture device. A live microphone is moved onto the new
     * device in place: the tracks already negotiated with every peer are
     * replaced rather than renegotiated, so switching headsets mid-call does
     * not drop the call.
     */
    async setInputDevice(deviceId = '') {
        const next = normalizeDeviceId(deviceId);
        if (next === this.inputDeviceId) return false;
        this.inputDeviceId = next;
        if (!this.localStream) return true;
        await this._restartCapture();
        return true;
    }

    async _restartCapture() {
        // Two changes in quick succession (a device pick, then another) must
        // not both open a stream and leave one orphaned.
        if (this.restartingCapture) await this.restartingCapture.catch(() => {});
        const attempt = (async () => {
            const previous = this.localStream;
            if (!previous) return false;
            let stream;
            try {
                stream = await this._openMicrophone();
            } catch (error) {
                console.error('[Voice] Could not switch microphone:', error);
                this._emit('microphone-error', { error: error?.message || String(error) });
                return false;
            }
            if (this.localStream !== previous) {
                // The microphone was turned off while we were opening this one.
                stream.getTracks().forEach((track) => track.stop());
                return false;
            }

            this.localStream = stream;
            const [track] = stream.getAudioTracks();
            for (const pc of this.peerConnections.values()) {
                for (const sender of pc.getSenders()) {
                    if (sender.track?.kind !== 'audio') continue;
                    try {
                        await sender.replaceTrack(track);
                    } catch (error) {
                        console.warn('[Voice] Could not move a call to the new microphone:', error);
                    }
                }
            }
            previous.getTracks().forEach((old) => old.stop());
            this._teardownVAD();
            this._setupVAD();
            this._applyTransmitState();
            this._emit('microphone-changed', { deviceId: this.inputDeviceId });
            return true;
        })();
        this.restartingCapture = attempt;
        try {
            return await attempt;
        } finally {
            if (this.restartingCapture === attempt) this.restartingCapture = null;
        }
    }

    /**
     * Send what you hear to a specific output device. Both halves need it: the
     * spatial graph runs through the AudioContext, while each peer keeps an
     * <audio> element of its own.
     */
    async setOutputDevice(deviceId = '') {
        const next = normalizeDeviceId(deviceId);
        // Dragging a level slider re-announces every sound setting on each
        // frame, and setSinkId is a real device switch, not a no-op.
        if (next === this.outputDeviceId && this.outputSinkApplied) return true;
        this.outputDeviceId = next;
        this.outputSinkApplied = true;
        const pending = [this._applyContextSink()];
        for (const remote of this.remoteStreams.values()) {
            pending.push(this._applyElementSink(remote.audio));
        }
        await Promise.all(pending);
        return true;
    }

    async _applyContextSink() {
        if (typeof this.audioContext?.setSinkId !== 'function') return false;
        try {
            await this.audioContext.setSinkId(this.outputDeviceId);
            return true;
        } catch (error) {
            console.warn('[Voice] Could not switch the voice output device:', error);
            return false;
        }
    }

    async _applyElementSink(audio) {
        if (typeof audio?.setSinkId !== 'function') return false;
        try {
            await audio.setSinkId(this.outputDeviceId);
            return true;
        } catch (error) {
            console.warn('[Voice] Could not switch a call to the chosen speakers:', error);
            return false;
        }
    }

    // Voice Activity Detection
    _setupVAD() {
        if (!this.localStream || !this.audioContext) return;

        // Resume audio context if suspended
        if (this.audioContext.state === 'suspended') {
            this.audioContext.resume();
        }

        // Create analyser
        this.analyser = this.audioContext.createAnalyser();
        this.analyser.fftSize = 256;
        this.analyser.smoothingTimeConstant = 0.5;

        // Connect stream to analyser
        this.mediaStreamSource = this.audioContext.createMediaStreamSource(this.localStream);
        this.mediaStreamSource.connect(this.analyser);

        // Start VAD loop
        this._vadLoop();
    }

    _teardownVAD() {
        if (this.vadAnimationFrame) {
            cancelAnimationFrame(this.vadAnimationFrame);
            this.vadAnimationFrame = null;
        }
        // The source node holds the old stream alive; a capture restart that
        // left it connected would stack one analyser per device change.
        try {
            this.mediaStreamSource?.disconnect();
        } catch {
            // Already torn down with its context.
        }
        this.mediaStreamSource = null;
        this.analyser = null;
        this.vadHistory = [];
    }

    _vadLoop() {
        if (!this.analyser || !this.enabled) return;

        const dataArray = new Uint8Array(this.analyser.frequencyBinCount);
        this.analyser.getByteFrequencyData(dataArray);

        // Calculate RMS level
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
            const normalized = dataArray[i] / 255;
            sum += normalized * normalized;
        }
        const rms = Math.sqrt(sum / dataArray.length);

        // Smooth the level
        this.vadHistory.push(rms);
        if (this.vadHistory.length > this.vadSmoothingFrames) {
            this.vadHistory.shift();
        }
        const smoothedLevel = this.vadHistory.reduce((a, b) => a + b, 0) / this.vadHistory.length;

        // Update audio level
        this.audioLevel = smoothedLevel;

        // Detect speaking. Push-to-talk means a level above the threshold is
        // not the same as being heard, so the gate is the same one the tracks
        // answer to.
        const wasSpeaking = this.speaking;
        this.speaking = smoothedLevel > this.vadThreshold && this.isTransmitting();

        // Emit events on state change
        if (this.speaking !== wasSpeaking) {
            if (this.speaking) {
                this._emit('speaking-start');
            } else {
                this._emit('speaking-stop');
            }
        }

        // Update presence
        this._updatePresenceSpeaking(this.speaking, this.audioLevel);

        // Continue loop
        this.vadAnimationFrame = requestAnimationFrame(() => this._vadLoop());
    }

    _updatePresenceSpeaking(speaking, level) {
        const presence = this.grid.modules.get('core.presence');
        if (presence) {
            presence.api.setSpeaking(speaking, level);
        }
    }

    // WebRTC Connection Management

    async startCall(peerId) {
        if (this.peerConnections.has(peerId)) {
            console.log('[Voice] Already connected to peer:', peerId);
            return false;
        }

        // Reserve the peer before microphone permission or capture startup can
        // yield. The UI can immediately show "Calling", a second click cannot
        // race in another connection, and endCall() can cancel the attempt.
        const pc = this._createPeerConnection(peerId);
        this.peerConnections.set(peerId, pc);
        this._emit('call-state-changed', { peerId, state: 'calling' });

        try {
            if (!this.localStream) {
                await this.enableMicrophone();
            }
            // The user can cancel while the microphone prompt is open.
            if (this.peerConnections.get(peerId) !== pc) return false;

            // Add local stream
            this.localStream.getTracks().forEach(track => {
                pc.addTrack(track, this.localStream);
            });

            // Create and send offer
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            // Do not send an offer after Cancel Call closed this connection.
            if (this.peerConnections.get(peerId) !== pc) return false;

            const network = this.grid.modules.get('core.network');
            network.api.sendMessage(peerId, {
                type: 'voice-offer',
                sdp: offer.sdp
            });

            console.log('[Voice] Started call with:', peerId);
            this._emit('call-started', { peerId });
            return true;
        } catch (error) {
            // A cancellation can make an in-flight WebRTC promise reject. The
            // cancel path already announced idle and is not a call failure.
            if (this.peerConnections.get(peerId) !== pc) return false;
            // Creating an offer or sending it can fail after the connection was
            // reserved. Retire that reservation so callers do not remain in a
            // permanent "Calling" state.
            this._cleanupPeerConnection(peerId);
            this._emit('call-state-changed', {
                peerId,
                state: 'idle',
                reason: 'start-failed'
            });
            this._emit('call-ended', { peerId, reason: 'start-failed' });
            throw error;
        }
    }

    async endCall(peerId) {
        this._cleanupPeerConnection(peerId);

        // Hanging up is also the teardown path, and core.network may already
        // be gone by the time it runs — the call is over either way, so a
        // missing module must not turn it into a rejection.
        this.grid.modules.get('core.network')?.api?.sendMessage?.(peerId, {
            type: 'voice-end'
        });

        this._emit('call-state-changed', { peerId, state: 'idle', reason: 'local-end' });
        this._emit('call-ended', { peerId });
    }

    endAllCalls() {
        for (const peerId of this.peerConnections.keys()) {
            this.endCall(peerId);
        }
    }

    _createPeerConnection(peerId) {
        const config = {
            iceServers: iceServers(this.grid)
        };

        const pc = new RTCPeerConnection(config);

        // Handle ICE candidates
        pc.onicecandidate = (event) => {
            if (event.candidate) {
                this.grid.modules.get('core.network')?.api?.sendMessage?.(peerId, {
                    type: 'voice-ice',
                    candidate: event.candidate
                });
            }
        };

        // Handle connection state changes
        pc.onconnectionstatechange = () => {
            this._handlePeerConnectionStateChange(peerId, pc);
        };

        // Handle incoming tracks
        pc.ontrack = (event) => {
            console.log('[Voice] Received remote track from:', peerId);
            this._setupRemoteStream(peerId, event.streams[0]);
        };

        return pc;
    }

    _handlePeerConnectionStateChange(peerId, pc) {
        // A closed, replaced connection can deliver one final event. It no
        // longer represents the peer's live call state.
        if (this.peerConnections.get(peerId) !== pc) return;

        console.log(`[Voice] Connection state with ${peerId}:`, pc.connectionState);
        const state = this.getCallState(peerId);
        this._emit('call-state-changed', {
            peerId,
            state,
            connectionState: pc.connectionState
        });

        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            const reason = pc.connectionState;
            this._cleanupPeerConnection(peerId);
            this._emit('call-ended', { peerId, reason });
        }
    }

    async _handleVoiceOffer(fromPeerId, data) {
        console.log('[Voice] Received offer from:', fromPeerId);

        // Reserve the peer before microphone permission can yield. A local
        // hang-up or a remote voice-end removes this exact connection, and
        // every post-await identity check below then turns the old offer into a
        // no-op instead of answering it as a zombie call.
        let candidates = [];
        let pc = this.peerConnections.get(fromPeerId);
        if (!pc) {
            const policy = privacy(this.grid);
            if (policy) {
                const peer = policy.network?.getPeerById(fromPeerId);
                if (!peer?.publicKeyVerified || this.offers.has(fromPeerId)) return false;
                const offer = { candidates: [] };
                this.offers.set(fromPeerId, offer);
                const accept = await policy.allow('calls', peer.publicKey);
                if (this.offers.get(fromPeerId) !== offer) return false;
                this.offers.delete(fromPeerId);
                if (this.peerConnections.has(fromPeerId) || policy.network?.getPeerById(fromPeerId) !== peer) return false;
                if (!accept || policy.blocked(peer.publicKey)) {
                    this.grid.modules.get('core.network')?.api?.sendMessage?.(fromPeerId, { type: 'voice-end' });
                    return false;
                }
                candidates = offer.candidates;
            }
            pc = this._createPeerConnection(fromPeerId);
            this.peerConnections.set(fromPeerId, pc);
            this._emit('call-state-changed', { peerId: fromPeerId, state: 'calling' });
        }

        try {
            if (!this.localStream) {
                await this.enableMicrophone();
            }
            if (this.peerConnections.get(fromPeerId) !== pc) return false;

            // Add local tracks
            this.localStream.getTracks().forEach(track => {
                const senders = pc.getSenders();
                const hasTrack = senders.some(s => s.track === track);
                if (!hasTrack) {
                    pc.addTrack(track, this.localStream);
                }
            });

            // Set remote description and create answer. Each await is a point
            // where voice-end/endCall may retire this reservation.
            await pc.setRemoteDescription(new RTCSessionDescription({
                type: 'offer',
                sdp: data.sdp
            }));
            if (this.peerConnections.get(fromPeerId) !== pc) return false;

            for (const candidate of candidates) {
                if (this.peerConnections.get(fromPeerId) !== pc) return false;
                await this._handleIceCandidate(fromPeerId, candidate);
            }
            if (this.peerConnections.get(fromPeerId) !== pc) return false;
            const answer = await pc.createAnswer();
            if (this.peerConnections.get(fromPeerId) !== pc) return false;
            await pc.setLocalDescription(answer);
            if (this.peerConnections.get(fromPeerId) !== pc) return false;

            this.grid.modules.get('core.network')?.api?.sendMessage?.(fromPeerId, {
                type: 'voice-answer',
                sdp: answer.sdp
            });

            this._emit('call-received', { peerId: fromPeerId });
            return true;
        } catch (error) {
            // Cancellation can close the PC while an SDP promise is pending.
            // The cancelling path already emitted idle/call-ended.
            if (this.peerConnections.get(fromPeerId) !== pc) return false;
            this._cleanupPeerConnection(fromPeerId);
            this._emit('call-state-changed', {
                peerId: fromPeerId,
                state: 'idle',
                reason: 'answer-failed'
            });
            this._emit('call-ended', { peerId: fromPeerId, reason: 'answer-failed' });
            throw error;
        }
    }

    async _handleVoiceAnswer(fromPeerId, data) {
        console.log('[Voice] Received answer from:', fromPeerId);

        const pc = this.peerConnections.get(fromPeerId);
        if (!pc) return;

        await pc.setRemoteDescription(new RTCSessionDescription({
            type: 'answer',
            sdp: data.sdp
        }));
    }

    async _handleIceCandidate(fromPeerId, data) {
        const offer = this.offers?.get(fromPeerId);
        if (offer && offer.candidates.length < 128) offer.candidates.push(data);
        const pc = this.peerConnections.get(fromPeerId);
        if (!pc) return;

        try {
            await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
        } catch (e) {
            console.warn('[Voice] Failed to add ICE candidate:', e);
        }
    }

    _handleVoiceEnd(fromPeerId) {
        console.log('[Voice] Call ended by:', fromPeerId);
        this._cleanupPeerConnection(fromPeerId);
        this._emit('call-state-changed', {
            peerId: fromPeerId,
            state: 'idle',
            reason: 'remote-end'
        });
        this._emit('call-ended', { peerId: fromPeerId });
    }

    _cleanupPeerConnection(peerId) {
        this.offers?.delete(peerId);
        const pc = this.peerConnections.get(peerId);
        if (pc) {
            // Remove it before close(): Chromium may synchronously deliver the
            // final state callback, which must not revive or double-end it.
            this.peerConnections.delete(peerId);
            pc.close();
        }

        const remote = this.remoteStreams.get(peerId);
        if (remote) {
            if (remote.audio) {
                remote.audio.pause();
                remote.audio.srcObject = null;
            }
            for (const node of [remote.source, remote.panner, remote.gain]) {
                try {
                    node?.disconnect();
                } catch {
                    // The context may already be closed.
                }
            }
            this.remoteStreams.delete(peerId);
        }

        this.peerQuality.delete(peerId);
    }

    // Spatial Audio

    _setupRemoteStream(peerId, stream) {
        // Create audio element
        const audio = new Audio();
        audio.srcObject = stream;
        audio.autoplay = true;

        // Create spatial audio nodes. The gain after the panner is what the
        // voice level actually moves — the element's own `volume` only covers
        // the element half of the path, and the spatial half would stay loud.
        const source = this.audioContext.createMediaStreamSource(stream);
        const panner = this.audioContext.createPanner();
        const gain = this.audioContext.createGain();

        // Configure panner for 3D audio
        panner.panningModel = 'HRTF';
        panner.distanceModel = 'inverse';
        panner.refDistance = 1;
        panner.maxDistance = 50;
        panner.rolloffFactor = 1;
        panner.coneInnerAngle = 360;
        panner.coneOuterAngle = 0;
        panner.coneOuterGain = 0;

        // Connect nodes
        source.connect(panner);
        panner.connect(gain);
        gain.connect(this.audioContext.destination);

        // Store reference. `volume` is this peer's own level; the device-wide
        // voice level multiplies it.
        this.remoteStreams.set(peerId, {
            stream,
            audio,
            source,
            panner,
            gain,
            volume: 1
        });
        this._applyRemoteVolume(peerId);
        void this._applyElementSink(audio);

        // Initial position update
        this._updateSpatialPosition(peerId);

        this._emit('remote-stream-added', { peerId, stream });
    }

    _updateSpatialPosition(peerId) {
        const remote = this.remoteStreams.get(peerId);
        if (!remote || !remote.panner) return;

        // Presence is keyed by public key; map peerId -> public key first.
        const network = this.grid.modules.get('core.network');
        const peer = network?.api?.getPeerById?.(peerId);
        const presenceKey = peer?.publicKey || peerId;

        // Get avatar position for this peer/public key.
        const presence = this.grid.modules.get('core.presence');
        const peerPresence = presence?.api?.getPresence(presenceKey);

        if (peerPresence?.position) {
            const { x, y, z } = peerPresence.position;
            remote.panner.positionX.setValueAtTime(x, this.audioContext.currentTime);
            remote.panner.positionY.setValueAtTime(y, this.audioContext.currentTime);
            remote.panner.positionZ.setValueAtTime(z, this.audioContext.currentTime);
        }
    }

    _updateListenerPosition() {
        if (!this.listener) return;

        const scene = this.grid.modules.get('core.scene');
        if (!scene) return;
        const flatland = scene.api?.getViewMode?.() === 'flatland';
        const pose = flatland ? scene.api?.getPlayerPose?.() : null;
        const camera = scene.api?.getNavigationCamera?.() || scene.camera;
        if (!pose?.position && !camera?.position) return;
        const position = pose?.position || camera.position;

        // Update listener position
        if (this.listener.positionX) {
            this.listener.positionX.setValueAtTime(position.x, this.audioContext.currentTime);
            this.listener.positionY.setValueAtTime(position.y, this.audioContext.currentTime);
            this.listener.positionZ.setValueAtTime(position.z, this.audioContext.currentTime);
        } else {
            this.listener.setPosition(position.x, position.y, position.z);
        }

        // Update listener orientation
        let forward;
        if (pose?.rotation) {
            const yaw = Number(pose.rotation.y) || 0;
            forward = { x: -Math.sin(yaw), y: 0, z: -Math.cos(yaw) };
        } else if (typeof camera?.getWorldDirection === 'function'
            && camera.position?.clone) {
            forward = camera.position.clone().set(0, 0, 0);
            camera.getWorldDirection(forward);
        } else {
            forward = { x: 0, y: 0, z: -1 };
        }

        if (this.listener.forwardX) {
            this.listener.forwardX.setValueAtTime(forward.x, this.audioContext.currentTime);
            this.listener.forwardY.setValueAtTime(forward.y, this.audioContext.currentTime);
            this.listener.forwardZ.setValueAtTime(forward.z, this.audioContext.currentTime);
            this.listener.upX.setValueAtTime(0, this.audioContext.currentTime);
            this.listener.upY.setValueAtTime(1, this.audioContext.currentTime);
            this.listener.upZ.setValueAtTime(0, this.audioContext.currentTime);
        } else {
            this.listener.setOrientation(forward.x, forward.y, forward.z, 0, 1, 0);
        }
    }

    // Called from module's onUpdate
    update() {
        // Update listener position for spatial audio
        this._updateListenerPosition();

        // Update all remote stream positions
        for (const peerId of this.remoteStreams.keys()) {
            this._updateSpatialPosition(peerId);
        }

        this._maybeCollectStats();
    }

    // Volume control
    setVolume(peerId, volume) {
        const remote = this.remoteStreams.get(peerId);
        if (!remote) return;
        remote.volume = Math.max(0, Math.min(1, Number(volume) || 0));
        this._applyRemoteVolume(peerId);
    }

    // The device's voice level, from Settings → Hardware → Sound. Multiplies whatever
    // each peer was individually set to.
    setMasterVolume(volume) {
        const level = Number(volume);
        this.outputVolume = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 1;
        for (const peerId of this.remoteStreams.keys()) this._applyRemoteVolume(peerId);
        return this.outputVolume;
    }

    _applyRemoteVolume(peerId) {
        const remote = this.remoteStreams.get(peerId);
        if (!remote) return 0;
        const level = Math.max(0, Math.min(1, remote.volume ?? 1)) * this.outputVolume;
        // Both halves of the path, because either one alone leaves the other
        // playing at full level.
        if (remote.gain) remote.gain.gain.value = level;
        if (remote.audio) remote.audio.volume = level;
        return level;
    }

    // Getters
    isEnabled() {
        return this.enabled;
    }

    isMuted() {
        return this.muted;
    }

    isSpeaking() {
        return this.speaking;
    }

    getAudioLevel() {
        return this.audioLevel;
    }

    getDiagnostics() {
        return {
            enabled: this.enabled,
            muted: this.muted,
            transmitting: this.isTransmitting(),
            speaking: this.speaking,
            audioLevel: this.audioLevel,
            transmitMode: this.transmitMode,
            transmissionBlocked: this.transmissionBlocks.size > 0,
            transmissionBlockCount: this.transmissionBlocks.size,
            contextState: this.audioContext?.state || 'unavailable',
            inputDevice: this.inputDeviceId ? 'custom' : 'system default',
            outputDevice: this.outputDeviceId ? 'custom' : 'system default',
            outputSinkApplied: this.outputSinkApplied,
            outputVolume: this.outputVolume,
            peers: [...this.peerConnections.keys()].map((peerId) => ({
                peerId,
                state: this.getCallState(peerId),
                remoteAudio: this.remoteStreams.has(peerId),
                quality: this.peerQuality.get(peerId)?.quality || 'unknown',
                metrics: { ...(this.peerQuality.get(peerId)?.metrics || {}) }
            }))
        };
    }

    getConnectedPeers() {
        return Array.from(this.peerConnections.keys());
    }

    getCallState(peerId) {
        const pc = this.peerConnections.get(peerId);
        if (!pc) return 'idle';
        if (pc.connectionState === 'connected') return 'connected';
        if (pc.connectionState === 'disconnected'
            || pc.connectionState === 'failed'
            || pc.connectionState === 'closed') {
            return 'idle';
        }
        // WebRTC begins in "new" while the offer/answer and ICE negotiation
        // are in flight. Present that separately from a connected call.
        return 'calling';
    }

    // Event system
    _emit(event, data = {}) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Voice] Error in ${event} listener:`, e);
                }
            });
        }
    }

    on(event, callback) {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, new Set());
        }
        this.eventListeners.get(event).add(callback);
    }

    off(event, callback) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.delete(callback);
        }
    }

    // Cleanup
    destroy() {
        this.offers.clear();
        if (this._onNetworkModuleChanged) {
            this.grid.modules.off?.('module:loaded', this._onNetworkModuleChanged);
            this.grid.modules.off?.('module:reloaded', this._onNetworkModuleChanged);
            this._onNetworkModuleChanged = null;
        }
        this._unbindNetworkListeners();
        this._networkHandlers = null;

        this.endAllCalls();
        this.disableMicrophone();

        if (this.audioContext) {
            this.audioContext.close();
            this.audioContext = null;
        }

        this.eventListeners.clear();
    }

    _maybeCollectStats() {
        const now = performance.now();
        if (now - this.lastStatsPoll < this.statsIntervalMs) return;
        this.lastStatsPoll = now;

        for (const [peerId, pc] of this.peerConnections.entries()) {
            pc.getStats().then((report) => {
                let rtt = null;
                let jitter = null;
                let packetsLost = 0;
                let packetsTotal = 0;

                report.forEach((stat) => {
                    if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.currentRoundTripTime) {
                        rtt = Math.round(stat.currentRoundTripTime * 1000);
                    }
                    if (stat.type === 'remote-inbound-rtp' && stat.kind === 'audio') {
                        if (typeof stat.jitter === 'number') {
                            jitter = Math.round(stat.jitter * 1000);
                        }
                        const lost = stat.packetsLost || 0;
                        const received = stat.packetsReceived || 0;
                        packetsLost += lost;
                        packetsTotal += lost + received;
                    }
                });

                const lossPct = packetsTotal > 0 ? Math.round((packetsLost / packetsTotal) * 100) : 0;
                const quality = this._scoreQuality({ rtt, jitter, lossPct });
                const metrics = {
                    latencyMs: rtt,
                    jitterMs: jitter ?? 0,
                    packetLoss: lossPct
                };

                this.peerQuality.set(peerId, { quality, metrics });
                this._emit('quality-update', { peerId, quality, metrics });
                this._updateAvatarQuality(peerId, quality, metrics);
            }).catch((e) => {
                console.warn('[Voice] Failed to read stats', e);
            });
        }
    }

    _scoreQuality({ rtt, jitter, lossPct }) {
        if ((rtt !== null && rtt > 300) || (jitter !== null && jitter > 60) || lossPct > 8) return 'poor';
        if ((rtt !== null && rtt > 180) || (jitter !== null && jitter > 30) || lossPct > 3) return 'warning';
        return 'good';
    }

    _updateAvatarQuality(peerId, quality, metrics) {
        const network = this.grid.modules.get('core.network');
        const peer = network?.api?.getPeers?.().find(p => p.id === peerId);
        if (!peer?.publicKey) return;

        const presence = this.grid.modules.get('core.presence');
        const avatar = presence?.api?.getAvatarEntity(peer.publicKey);
        if (avatar?.setQualityLevel) {
            avatar.setQualityLevel(quality, metrics);
        }
    }
}
