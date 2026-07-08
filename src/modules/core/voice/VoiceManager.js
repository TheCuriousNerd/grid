/**
 * VoiceManager - WebRTC voice chat with spatial audio
 *
 * Features:
 * - Microphone capture with echo cancellation
 * - Voice Activity Detection (VAD)
 * - WebRTC peer connections for audio streaming
 * - Spatial audio positioning at avatar locations
 * - Mute/unmute controls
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
        this.peerConnections = new Map(); // peerId -> RTCPeerConnection
        this.remoteStreams = new Map(); // peerId -> { stream, audio, panner }

        // Voice state
        this.enabled = false;
        this.muted = false;
        this.speaking = false;
        this.audioLevel = 0;
        this.peerQuality = new Map(); // peerId -> { quality, metrics }
        this.lastStatsPoll = 0;
        this.statsIntervalMs = 2000;

        // VAD settings
        this.vadThreshold = 0.02;
        this.vadSmoothingFrames = 5;
        this.vadHistory = [];

        // Spatial audio
        this.listener = null;

        // Event listeners
        this.eventListeners = new Map();

        // Animation frame for VAD
        this.vadAnimationFrame = null;
    }

    async init() {
        // Set up audio context for spatial audio
        this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
        this.listener = this.audioContext.listener;

        // Listen for network events
        this._setupNetworkListeners();

        console.log('[Voice] Initialized');
    }

    _setupNetworkListeners() {
        const network = this.grid.modules.get('core.network');
        if (!network) return;

        // Handlers are kept so destroy() can unhook them — otherwise a
        // dead manager keeps answering voice offers after unload.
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
            'peer-left': (peer) => {
                this._cleanupPeerConnection(peer.id);
            }
        };

        for (const [event, handler] of Object.entries(this._networkHandlers)) {
            network.api.on(event, handler);
        }
    }

    // Enable microphone
    async enableMicrophone() {
        if (this.localStream) {
            console.log('[Voice] Microphone already enabled');
            return this.localStream;
        }

        try {
            this.localStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true
                }
            });

            // Set up VAD
            this._setupVAD();

            this.enabled = true;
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

        if (this.vadAnimationFrame) {
            cancelAnimationFrame(this.vadAnimationFrame);
            this.vadAnimationFrame = null;
        }

        this.enabled = false;
        this.speaking = false;
        this.audioLevel = 0;

        this._updatePresenceSpeaking(false, 0);
        this._emit('microphone-disabled');

        console.log('[Voice] Microphone disabled');
    }

    // Mute/unmute
    mute() {
        if (this.localStream) {
            this.localStream.getAudioTracks().forEach(track => {
                track.enabled = false;
            });
        }
        this.muted = true;
        this._emit('muted');
    }

    unmute() {
        if (this.localStream) {
            this.localStream.getAudioTracks().forEach(track => {
                track.enabled = true;
            });
        }
        this.muted = false;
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

        // Detect speaking
        const wasSpeaking = this.speaking;
        this.speaking = smoothedLevel > this.vadThreshold && !this.muted;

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
            return;
        }

        if (!this.localStream) {
            await this.enableMicrophone();
        }

        const pc = this._createPeerConnection(peerId);
        this.peerConnections.set(peerId, pc);

        // Add local stream
        this.localStream.getTracks().forEach(track => {
            pc.addTrack(track, this.localStream);
        });

        // Create and send offer
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        const network = this.grid.modules.get('core.network');
        network.api.sendMessage(peerId, {
            type: 'voice-offer',
            sdp: offer.sdp
        });

        console.log('[Voice] Started call with:', peerId);
        this._emit('call-started', { peerId });
    }

    async endCall(peerId) {
        this._cleanupPeerConnection(peerId);

        const network = this.grid.modules.get('core.network');
        network.api.sendMessage(peerId, {
            type: 'voice-end'
        });

        this._emit('call-ended', { peerId });
    }

    endAllCalls() {
        for (const peerId of this.peerConnections.keys()) {
            this.endCall(peerId);
        }
    }

    _createPeerConnection(peerId) {
        const config = {
            iceServers: [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' }
            ]
        };

        const pc = new RTCPeerConnection(config);

        // Handle ICE candidates
        pc.onicecandidate = (event) => {
            if (event.candidate) {
                const network = this.grid.modules.get('core.network');
                network.api.sendMessage(peerId, {
                    type: 'voice-ice',
                    candidate: event.candidate
                });
            }
        };

        // Handle connection state changes
        pc.onconnectionstatechange = () => {
            console.log(`[Voice] Connection state with ${peerId}:`, pc.connectionState);
            if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
                this._cleanupPeerConnection(peerId);
            }
        };

        // Handle incoming tracks
        pc.ontrack = (event) => {
            console.log('[Voice] Received remote track from:', peerId);
            this._setupRemoteStream(peerId, event.streams[0]);
        };

        return pc;
    }

    async _handleVoiceOffer(fromPeerId, data) {
        console.log('[Voice] Received offer from:', fromPeerId);

        if (!this.localStream) {
            await this.enableMicrophone();
        }

        let pc = this.peerConnections.get(fromPeerId);
        if (!pc) {
            pc = this._createPeerConnection(fromPeerId);
            this.peerConnections.set(fromPeerId, pc);
        }

        // Add local tracks
        this.localStream.getTracks().forEach(track => {
            const senders = pc.getSenders();
            const hasTrack = senders.some(s => s.track === track);
            if (!hasTrack) {
                pc.addTrack(track, this.localStream);
            }
        });

        // Set remote description and create answer
        await pc.setRemoteDescription(new RTCSessionDescription({
            type: 'offer',
            sdp: data.sdp
        }));

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        const network = this.grid.modules.get('core.network');
        network.api.sendMessage(fromPeerId, {
            type: 'voice-answer',
            sdp: answer.sdp
        });

        this._emit('call-received', { peerId: fromPeerId });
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
        this._emit('call-ended', { peerId: fromPeerId });
    }

    _cleanupPeerConnection(peerId) {
        const pc = this.peerConnections.get(peerId);
        if (pc) {
            pc.close();
            this.peerConnections.delete(peerId);
        }

        const remote = this.remoteStreams.get(peerId);
        if (remote) {
            if (remote.audio) {
                remote.audio.pause();
                remote.audio.srcObject = null;
            }
            if (remote.panner) {
                remote.panner.disconnect();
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

        // Create spatial audio nodes
        const source = this.audioContext.createMediaStreamSource(stream);
        const panner = this.audioContext.createPanner();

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
        panner.connect(this.audioContext.destination);

        // Store reference
        this.remoteStreams.set(peerId, {
            stream,
            audio,
            source,
            panner
        });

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
        if (!scene?.camera) return;

        const camera = scene.camera;

        // Update listener position
        if (this.listener.positionX) {
            this.listener.positionX.setValueAtTime(camera.position.x, this.audioContext.currentTime);
            this.listener.positionY.setValueAtTime(camera.position.y, this.audioContext.currentTime);
            this.listener.positionZ.setValueAtTime(camera.position.z, this.audioContext.currentTime);
        } else {
            // Fallback for older browsers
            this.listener.setPosition(camera.position.x, camera.position.y, camera.position.z);
        }

        // Update listener orientation
        if (!window.THREE?.Vector3) return;
        const forward = new window.THREE.Vector3();
        camera.getWorldDirection(forward);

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
        if (remote?.audio) {
            remote.audio.volume = Math.max(0, Math.min(1, volume));
        }
    }

    setMasterVolume(volume) {
        for (const [peerId] of this.remoteStreams) {
            this.setVolume(peerId, volume);
        }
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

    getConnectedPeers() {
        return Array.from(this.peerConnections.keys());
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
        const network = this.grid.modules.get('core.network');
        if (network && this._networkHandlers) {
            for (const [event, handler] of Object.entries(this._networkHandlers)) {
                network.api.off(event, handler);
            }
        }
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
