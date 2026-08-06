import { NetworkManager } from './NetworkManager.js';
import { RoomChatManager } from './RoomChatManager.js';
import { resolveUserTarget } from '../console/CommandUtils.js';
import {
    SERVER_IDENTITY_SETTINGS_STYLES,
    ServerIdentitySettings
} from '../ui/ServerIdentitySettings.js';

const CONSOLE_COLORS = {
    info: '#67d8ef',
    success: '#5ee6a8',
    muted: '#b9c2cc',
    error: '#ff7272'
};

function shortId(value) {
    const text = String(value || '');
    return text.length > 12 ? `${text.slice(0, 8)}...` : text;
}

function formatPeer(peer) {
    const name = peer?.name || 'Unknown user';
    const peerId = shortId(peer?.id || peer?.machineId);
    const publicKey = shortId(peer?.publicKey);
    const identifiers = [peerId, publicKey].filter(Boolean).join(' · ');
    return identifiers ? `${name} · ${identifiers}` : name;
}

function formatMetrics(metrics = {}) {
    const latency = metrics.latencyMs == null ? '--' : `${metrics.latencyMs} ms`;
    const jitter = metrics.jitterMs == null ? '--' : `${metrics.jitterMs} ms`;
    const loss = metrics.packetLoss == null ? '--' : `${metrics.packetLoss}%`;
    return `${metrics.health || 'unknown'} · latency ${latency} · jitter ${jitter} · loss ${loss}`;
}

function resolveActivePeer(grid, query, api) {
    const target = resolveUserTarget(grid, query);
    const peers = api.getPeers?.() || [];
    const peer = target.peer
        || peers.find((candidate) => candidate.id === target.peerId)
        || peers.find((candidate) => candidate.publicKey && candidate.publicKey === target.publicKey)
        || peers.find((candidate) => candidate.id === target.userId || candidate.id === target.id);
    if (!peer?.id) {
        throw new Error(`${target.name || query} is not connected.`);
    }
    return { ...target, peer, peerId: peer.id };
}

function registerOwnedCommand(consoleApi, ctx, name, callback, help, options) {
    const unregister = consoleApi.registerCommand(name, callback, help, options);
    ctx?.use?.(unregister);
}

export function registerNetworkConsoleCommands(module, ctx = null) {
    const grid = module.grid;
    const consoleApi = grid.modules.get('core.console')?.api;
    if (!consoleApi?.registerCommand) return false;

    const owner = grid.moduleId || 'core.network';
    const getConsole = () => grid.modules.get('core.console')?.api;
    const getNetwork = () => grid.modules.get('core.network')?.api || module.api;
    const log = (message, kind = 'info') => {
        getConsole()?.log?.(
            message,
            CONSOLE_COLORS[kind] || CONSOLE_COLORS.info,
            kind === 'error' ? 'error' : 'info'
        );
    };

    registerOwnedCommand(consoleApi, ctx, 'net', async (args) => {
        const api = getNetwork();
        if (!api) {
            log('net: Network services are unavailable.', 'error');
            return;
        }

        const subcommand = String(args[0] || 'status').toLowerCase();
        try {
            switch (subcommand) {
                case 'status': {
                    const peers = api.getPeers?.() || [];
                    const metrics = api.getMetrics?.() || {};
                    const status = api.getConnectionStatus?.() || 'unknown';
                    const discoverable = api.getDiscoverable?.() ? 'on' : 'off';
                    log(`Network: ${status} · health ${metrics.health || api.getConnectionHealth?.() || 'unknown'} · peers ${peers.length} · discoverable ${discoverable}`);
                    const clientId = api.getClientId?.();
                    if (clientId) log(`  client ${clientId}`, 'muted');
                    break;
                }
                case 'peers': {
                    const peers = api.getPeers?.() || [];
                    log(`Connected peers (${peers.length}):`);
                    if (!peers.length) log('  none', 'muted');
                    for (const peer of peers) log(`  ${formatPeer(peer)}`, 'muted');
                    break;
                }
                case 'recent': {
                    const recent = api.getRecentConnections?.() || [];
                    log(`Recent connections (${recent.length}):`);
                    if (!recent.length) log('  none', 'muted');
                    for (const peer of recent) {
                        const seen = Number.isFinite(peer.lastSeen)
                            ? new Date(peer.lastSeen).toLocaleString()
                            : 'unknown time';
                        log(`  ${formatPeer(peer)} · last seen ${seen}`, 'muted');
                    }
                    break;
                }
                case 'ping': {
                    if (!args[1]) throw new Error('Usage: net ping <target>');
                    const target = resolveActivePeer(grid, args.slice(1).join(' '), api);
                    const sent = await api.pingPeer?.(target.peerId);
                    if (sent !== true) throw new Error(`Could not ping ${target.name || target.peer.name || args[1]}.`);
                    log(`Ping sent to ${target.name || target.peer.name || shortId(target.peerId)}.`, 'success');
                    break;
                }
                case 'quality': {
                    if (args[1]) {
                        const target = resolveActivePeer(grid, args.slice(1).join(' '), api);
                        const quality = api.getPeerQuality?.(target.peerId);
                        if (!quality) {
                            log(`No quality sample is available for ${target.name || target.peer.name || shortId(target.peerId)}.`, 'muted');
                            break;
                        }
                        const details = quality.metrics && Object.keys(quality.metrics).length
                            ? ` · ${formatMetrics(quality.metrics)}`
                            : '';
                        log(`${target.name || target.peer.name || shortId(target.peerId)}: ${quality.quality || 'unknown'}${details}`);
                        break;
                    }

                    log(`Connection quality: ${formatMetrics(api.getMetrics?.() || {})}`);
                    const qualities = api.getPeerQuality?.() || [];
                    const peers = api.getPeers?.() || [];
                    for (const quality of qualities) {
                        const peer = peers.find((candidate) => candidate.id === quality.peerId);
                        log(`  ${peer?.name || shortId(quality.peerId)}: ${quality.quality || 'unknown'}`, 'muted');
                    }
                    break;
                }
                case 'traffic': {
                    const traffic = api.getTrafficStats?.() || {};
                    const sent = traffic.sent || {};
                    const received = traffic.received || {};
                    log(`Traffic since ${new Date(traffic.since || Date.now()).toLocaleTimeString()}:`);
                    log(`  sent ${sent.messages || 0} frames · ${sent.bytes || 0} bytes`, 'muted');
                    log(`  received ${received.messages || 0} frames · ${received.bytes || 0} bytes`, 'muted');
                    for (const entry of (sent.types || []).slice(0, 8)) {
                        log(`  ↑ ${entry.type}: ${entry.messages} · ${entry.bytes} bytes`, 'muted');
                    }
                    for (const entry of (received.types || []).slice(0, 8)) {
                        log(`  ↓ ${entry.type}: ${entry.messages} · ${entry.bytes} bytes`, 'muted');
                    }
                    break;
                }
                case 'clock': {
                    const clock = api.getClockDiagnostics?.() || {};
                    log(`Server clock: ${clock.synchronized ? 'synchronized' : 'not synchronized'}`);
                    log(`  offset ${Math.round(clock.offsetMs || 0)} ms · rtt ${clock.rttMs == null ? '--' : `${Math.round(clock.rttMs)} ms`}`
                        + ` · ${clock.sampleCount || 0} sample(s)`, 'muted');
                    if (clock.clockId) log(`  domain ${clock.clockId}`, 'muted');
                    break;
                }
                case 'diagnostics': {
                    const diagnostics = api.getDiagnostics?.() || {};
                    log(`Diagnostics: ${formatMetrics(diagnostics.metrics || {})}`);
                    const connection = diagnostics.connection || {};
                    log(`  ${connection.url || 'no endpoint'} · socket ${connection.readyStateLabel || 'unknown'}`
                        + ` · ${connection.peerCount || 0} peer(s) · ${connection.reconnectAttempts || 0} reconnect(s)`, 'muted');
                    const latency = diagnostics.latency || {};
                    log(`  latency median ${latency.median == null ? '--' : `${latency.median} ms`}`
                        + ` · p95 ${latency.p95 == null ? '--' : `${latency.p95} ms`}`
                        + ` · ${latency.probesLost || 0}/${latency.probesSent || 0} probes lost`, 'muted');
                    const entries = Array.isArray(diagnostics.log) ? diagnostics.log.slice(0, 10) : [];
                    log(`Recent network events (${entries.length} shown):`, 'muted');
                    if (!entries.length) log('  none', 'muted');
                    for (const entry of entries) {
                        const timestamp = Number.isFinite(entry.timestamp)
                            ? new Date(entry.timestamp).toLocaleTimeString()
                            : '--';
                        const detail = entry.message || entry.reason || entry.type || 'event';
                        log(`  ${timestamp} · ${entry.type || 'event'} · ${detail}`, 'muted');
                    }
                    break;
                }
                case 'retry': {
                    const retried = await api.retryConnection?.();
                    if (retried !== true) throw new Error('Could not retry the connection.');
                    log('Network reconnect requested.', 'success');
                    break;
                }
                case 'discoverable': {
                    const setting = String(args[1] || '').toLowerCase();
                    if (!['on', 'off'].includes(setting)) {
                        throw new Error('Usage: net discoverable on | off');
                    }
                    const value = setting === 'on';
                    const updated = await api.setDiscoverable?.(value);
                    if (updated !== true) throw new Error(`Could not turn discoverability ${setting}.`);
                    log(`Network discoverability is ${setting}.`, 'success');
                    break;
                }
                case 'disconnect': {
                    if (args.length < 2) throw new Error('Usage: net disconnect <target> --yes');
                    if (args.at(-1) !== '--yes') {
                        throw new Error('Disconnecting removes the active peer session. Re-run with --yes.');
                    }
                    const query = args.slice(1, -1).join(' ').trim();
                    if (!query) throw new Error('Usage: net disconnect <target> --yes');
                    const target = resolveActivePeer(grid, query, api);
                    const disconnected = await api.disconnectPeer?.(target.peerId);
                    if (disconnected !== true) {
                        throw new Error(`Could not disconnect ${target.name || target.peer.name || query}.`);
                    }
                    log(`Disconnected ${target.name || target.peer.name || shortId(target.peerId)}.`, 'success');
                    break;
                }
                default:
                    throw new Error('Usage: net status | peers | recent | ping <target> | quality [target] | diagnostics | traffic | clock | retry | discoverable on|off | disconnect <target> --yes');
            }
        } catch (error) {
            log(`net: ${error.message}`, 'error');
        }
    }, 'Inspect and control Grid network connections.', {
        owner,
        usage: 'net status | peers | recent | ping <target> | quality [target] | diagnostics | traffic | clock | retry | discoverable on|off | disconnect <target> --yes',
        examples: ['net status', 'net peers', 'net ping "Alex"', 'net discoverable off'],
        category: 'Network',
        aliases: ['network']
    });

    return true;
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        console.log('core.network loading...');

        this.manager = new NetworkManager(grid);

        // Hot reload: listeners other modules registered on the previous
        // manager (presence, voice, files, chat, users, permissions) are
        // re-attached BEFORE init() so they see the reconnection events.
        const previous = ctx?.previousState;
        if (previous?.netListeners) {
            for (const [event, handlers] of previous.netListeners) {
                for (const handler of handlers) {
                    this.manager.on(event, handler);
                }
            }
        }

        await this.manager.init();

        // Bind all API methods BEFORE initializing ChatManager
        // This ensures ChatManager can properly attach event listeners
        this.api.toggle = this.api.toggle.bind(this);
        this.api.getPeers = this.api.getPeers.bind(this);
        this.api.getConnectionStatus = this.api.getConnectionStatus.bind(this);
        this.api.pingPeer = this.api.pingPeer.bind(this);
        this.api.getDiscoverable = this.api.getDiscoverable.bind(this);
        this.api.setDiscoverable = this.api.setDiscoverable.bind(this);
        this.api.getClientId = this.api.getClientId.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
        this.api.sendMessage = this.api.sendMessage.bind(this);
        this.api.sendSignedToPeer = this.api.sendSignedToPeer.bind(this);
        this.api.sendSignedToPublicKey = this.api.sendSignedToPublicKey.bind(this);
        this.api.broadcast = this.api.broadcast.bind(this);
        this.api.sendSigned = this.api.sendSigned.bind(this);
        this.api.broadcastSigned = this.api.broadcastSigned.bind(this);
        this.api.getVerifiedPeers = this.api.getVerifiedPeers.bind(this);
        this.api.isPeerVerified = this.api.isPeerVerified.bind(this);
        this.api.sendFriendEvent = this.api.sendFriendEvent.bind(this);
        this.api.getPeerByPublicKey = this.api.getPeerByPublicKey.bind(this);
        this.api.getPeerById = this.api.getPeerById.bind(this);
        this.api.disconnectPeer = this.api.disconnectPeer.bind(this);
        this.api.getRecentConnections = this.api.getRecentConnections.bind(this);
        this.api.buildPeerContextMenu = this.api.buildPeerContextMenu.bind(this);
        this.api.getChatManager = this.api.getChatManager.bind(this);
        this.api.getCollabChatManager = this.api.getCollabChatManager.bind(this);
        this.api.sendToPublicKey = this.api.sendToPublicKey.bind(this);
        this.api.getMetrics = this.api.getMetrics.bind(this);
        this.api.getDiagnostics = this.api.getDiagnostics.bind(this);
        this.api.getConnectionInfo = this.api.getConnectionInfo.bind(this);
        this.api.getLatencyStats = this.api.getLatencyStats.bind(this);
        this.api.getTrafficStats = this.api.getTrafficStats.bind(this);
        this.api.resetTraffic = this.api.resetTraffic.bind(this);
        this.api.probeNow = this.api.probeNow.bind(this);
        this.api.clearDiagnosticsLog = this.api.clearDiagnosticsLog.bind(this);
        this.api.getNetworkTime = this.api.getNetworkTime.bind(this);
        this.api.getNetworkClockId = this.api.getNetworkClockId.bind(this);
        this.api.getClockDiagnostics = this.api.getClockDiagnostics.bind(this);
        this.api.retryConnection = this.api.retryConnection.bind(this);
        this.api.getConnectionHealth = this.api.getConnectionHealth.bind(this);
        this.api.getPeerQuality = this.api.getPeerQuality.bind(this);
        this.api.openDiagnostics = this.api.openDiagnostics.bind(this);

        registerNetworkConsoleCommands(this, ctx);

        // Initialize room chat AFTER API methods are bound
        this.chat = new RoomChatManager(grid);
        if (previous?.chatListeners) {
            for (const [event, handlers] of previous.chatListeners) {
                for (const handler of handlers) {
                    this.chat.on(event, handler);
                }
            }
        }
        await this.chat.init();
        this.api.chat = this.chat.getPublicAPI();
    },

    // core.ui loads after core.network, so the Cyberdeck contribution waits
    // for onReady. Server identity is machine-wide rather than per profile,
    // which is why it renders in System rather than Module Settings.
    onReady(grid) {
        const scoped = grid || this.grid;
        const ui = scoped.modules.get('core.ui');
        if (!ui?.api?.registerSettingsSection) return;

        if (typeof document !== 'undefined' && !document.getElementById('grid-server-identity-styles')) {
            const style = document.createElement('style');
            style.id = 'grid-server-identity-styles';
            style.textContent = SERVER_IDENTITY_SETTINGS_STYLES;
            document.head.appendChild(style);
            this.ctx?.use?.(() => style.remove());
        }

        this.ctx?.use?.(ui.api.registerSettingsSection({
            id: 'core.network:server-identity',
            label: 'This Grid server',
            description: 'Server identity, profile ownership, and public connections',
            icon: 'grid:network',
            order: 360,
            system: true,
            render: (container) => {
                const view = new ServerIdentitySettings(scoped);
                return view.render(container);
            }
        }, { owner: scoped.moduleId }));
    },

    // Closes the socket without triggering auto-reconnect and stops
    // timers. On a hot reload, foreign listeners on the manager's emitter
    // and the chat emitter are captured (after our own internal handlers
    // detach) and re-attached by the next instance.
    async onUnload(grid, { reloading } = {}) {
        await this.manager?.quiesce?.();

        // Chat detaches its own manager listeners first, so the captured
        // sets below contain only foreign handlers.
        this.chat?.destroy?.();

        let state;
        if (reloading && this.manager) {
            state = {
                netListeners: new Map(
                    [...this.manager.eventListeners]
                        .filter(([, handlers]) => handlers.size > 0)
                        .map(([event, handlers]) => [event, new Set(handlers)])
                ),
                chatListeners: this.chat
                    ? new Map(
                        [...this.chat.listeners]
                            .filter(([, handlers]) => handlers.size > 0)
                            .map(([event, handlers]) => [event, new Set(handlers)])
                    )
                    : null,
            };
        }

        this.manager?.destroy();
        this.manager = null;
        this.chat = null;
        return state;
    },

    api: {
        toggle() {
            this.manager.toggle();
        },

        getPeers() {
            return this.manager.peers || [];
        },

        getConnectionStatus() {
            return this.manager?.connectionStatus || 'disconnected';
        },

        pingPeer(peerId) {
            const peer = this.manager.peers.find(p => p.id === peerId);
            if (!peer) return false;
            this.manager._pingPeer(peer);
            return true;
        },

        getDiscoverable() {
            return this.manager.discoverable;
        },

        async setDiscoverable(value) {
            await this.manager.setDiscoverable(value);
            return this.manager.discoverable === value;
        },

        getClientId() {
            return this.manager.clientId;
        },

        on(event, callback) {
            if (this.manager?.on) {
                this.manager.on(event, callback);
            }
        },

        off(event, callback) {
            if (this.manager?.off) {
                this.manager.off(event, callback);
            }
        },

        sendMessage(peerId, data) {
            this.manager.sendMessage(peerId, data);
        },

        async sendSignedToPeer(peerId, type, payload) {
            return await this.manager.sendSignedToPeer(peerId, type, payload);
        },

        async sendSignedToPublicKey(publicKey, type, payload) {
            return await this.manager.sendSignedToPublicKey(publicKey, type, payload);
        },

        broadcast(data) {
            this.manager.broadcast(data);
        },

        async sendSigned(type, payload) {
            return await this.manager.sendSigned(type, payload);
        },

        async broadcastSigned(type, payload) {
            return await this.manager.broadcastSigned(type, payload);
        },

        async sendFriendEvent(peerId, event) {
            return await this.manager.sendFriendEvent(peerId, event);
        },

        getPeerByPublicKey(publicKey) {
            return this.manager.getPeerByPublicKey(publicKey);
        },

        getPeerById(peerId) {
            return this.manager.getPeerById(peerId);
        },

        getVerifiedPeers() {
            return this.manager.getVerifiedPeers();
        },

        isPeerVerified(publicKey) {
            return this.manager.isPeerVerified(publicKey);
        },

        disconnectPeer(peerId) {
            if (!this.manager.getPeerById(peerId)) return false;
            this.manager.disconnectPeer(peerId);
            return true;
        },

        getRecentConnections() {
            return this.manager.getRecentConnections();
        },

        buildPeerContextMenu(peer, options = {}) {
            return this.manager.buildPeerContextMenu(peer, options);
        },

        getChatManager() {
            return this.chat;
        },

        getCollabChatManager() {
            return this.chat;
        },

        sendToPublicKey(publicKey, data) {
            return this.manager.sendToPublicKey(publicKey, data);
        },

        getMetrics() {
            return { ...this.manager.metrics, health: this.manager.connectionHealth };
        },

        getNetworkTime(localNow = Date.now()) {
            return this.manager?.getNetworkTime?.(localNow) ?? localNow;
        },

        getNetworkClockId() {
            return this.manager?.getNetworkClockId?.() || null;
        },

        getClockDiagnostics() {
            return this.manager?.getClockDiagnostics?.() || {
                synchronized: false,
                clockId: null,
                offsetMs: 0,
                rttMs: null,
                sampleCount: 0,
                lastSampleAt: null
            };
        },

        // Optional calls: a manager from a previous module version (mid hot
        // reload) may predate any of these collectors.
        getDiagnostics() {
            return {
                metrics: { ...this.manager.metrics, health: this.manager.connectionHealth },
                connection: this.manager.getConnectionInfo?.() || null,
                latency: this.manager.getLatencyStats?.() || null,
                traffic: this.manager.getTrafficStats?.() || null,
                clock: this.manager.getClockDiagnostics(),
                log: [...this.manager.diagnosticsLog]
            };
        },

        getConnectionInfo() {
            return this.manager.getConnectionInfo?.() || null;
        },

        getLatencyStats() {
            return this.manager.getLatencyStats?.() || null;
        },

        getTrafficStats() {
            return this.manager.getTrafficStats?.() || null;
        },

        resetTraffic() {
            this.manager.resetTraffic();
            return true;
        },

        probeNow() {
            return this.manager.probeNow();
        },

        clearDiagnosticsLog() {
            this.manager.clearDiagnosticsLog();
            return true;
        },

        retryConnection() {
            return this.manager.retryConnection() === true;
        },

        async connectDirectPeer(address) {
            return await this.manager.connectDirectPeer(address);
        },

        // Public (Internet-facing) peer connections. The dial and the mutual
        // signed handshake happen in the backend; this returns either a
        // completed connection or a trust decision the UI must resolve.
        async connectPublicPeer(address, options = {}) {
            return await this.manager.connectPublicPeer(address, options);
        },

        async completePublicConnection(pending, accept, options = {}) {
            return await this.manager.completePublicConnection(pending, accept, options);
        },

        evaluatePublicServer(summary, options = {}) {
            return this.manager.evaluatePublicServer(summary, options);
        },

        getTrustedServers() {
            return this.manager.getTrustedServers();
        },

        getTrustedServer(serverPublicKey) {
            return this.manager.getTrustedServer(serverPublicKey);
        },

        async forgetTrustedServer(serverPublicKey) {
            return await this.manager.forgetTrustedServer(serverPublicKey);
        },

        // Machine-local server identity and ownership.
        async getServerIdentity() {
            return await this.manager.getServerIdentity();
        },

        async claimServer(options = {}) {
            return await this.manager.claimServer(options);
        },

        async revokeServerClaim() {
            return await this.manager.revokeServerClaim();
        },

        async transferServerOwnership(toOwnerPublicKey) {
            return await this.manager.transferServerOwnership(toOwnerPublicKey);
        },

        async acceptServerOwnership(options = {}) {
            return await this.manager.acceptServerOwnership(options);
        },

        async rotateServerIdentity() {
            return await this.manager.rotateServerIdentity();
        },

        async resetServerIdentity() {
            return await this.manager.resetServerIdentity();
        },

        async createPairingInvite() {
            return await this.manager.createPairingInvite();
        },

        async setPublicMeshSettings(settings) {
            return await this.manager.setPublicMeshSettings(settings);
        },

        getConnectionHealth() {
            return this.manager.connectionHealth;
        },

        getPeerQuality(peerId = null) {
            return this.manager.getPeerQuality(peerId);
        },

        openDiagnostics(tab = null) {
            this.manager.openDiagnostics(tab);
        }
    }
};
