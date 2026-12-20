// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy, visible } from '../users/Privacy.js';
import { normalizeAvatarTrackingFrame, TRACKING_FRAME_TTL, TRACKING_SEND_INTERVAL } from '../../../../shared/avatar-tracking-frame.js';

/** Ephemeral, signed tracking, limited to authorized viewers of this space. */
export class AvatarTrackingStream {
    constructor(grid, ctx, now = () => performance.now()) {
        this.grid = grid; this.now = now; this.remote = new Map();
        this.lastSent = -Infinity; this.revision = 0;
        this.handler = event => this.receive(event);
        this.bindNetwork();
        grid.modules.on('module:before-unload', ({ id }) => {
            if (this.destroyed) return;
            if (id === 'core.network') this.unbindNetwork();
            if (['core.network', 'core.users', 'core.assets', 'core.entities', 'core.scene', 'core.spaces'].includes(id)) this.clear();
        });
        grid.modules.on('module:loaded', ({ id }) => { if (!this.destroyed && id === 'core.network') this.bindNetwork(); });
        for (const event of ['context:changed', 'layer:changed']) grid.modules.on(event, () => this.clear());
        ctx?.use?.(() => this.destroy());
    }
    get presence() { return this.grid.modules.get('core.presence'); }
    get network() { return this.grid.modules.get('core.network'); }
    get roomId() { return this.network?.api?.chat?.getActiveRoomId?.() || null; }
    bindNetwork() { this.network?.api?.on?.('avatar-tracking', this.handler); }
    unbindNetwork() { this.network?.api?.off?.('avatar-tracking', this.handler); }
    eligible(key, peerId = null) {
        const peer = this.network?.api?.getPeers?.().find(item => item.publicKey === key && (!peerId || item.id === peerId));
        if (!peer || this.network?.manager?.blockedPeers?.has(peer.id) || this.network?.manager?.blockedPeers?.has(key)) return false;
        if (!this.presence?.api?.isColocated?.(key, { requireActivity: true })) return false;
        const context = this.grid.modules.get('core.spaces')?.api?.getContext?.();
        return context?.type !== 'personal'
            || this.grid.modules.get('core.permissions')?.api?.canUserVisitLayer?.(key, context.targetLayer ?? 0) === true;
    }
    receive(event) {
        if (this.destroyed || this.presence?.manager?._paused || event?.verified !== true || !event.signature
            || !event.fromPeerId || !this.roomId || event.payload?.roomId !== this.roomId
            || !this.eligible(event.signer, event.fromPeerId)) return false;
        const previous = this.remote.get(event.signer), now = this.now();
        const clock = event.clockId === event.receiverClockId ? event.receivedNetworkAt : Date.now();
        if (!Number.isFinite(event.timestamp) || !Number.isFinite(clock) || Math.abs(clock - event.timestamp) > 3000
            || event.timestamp <= (previous?.timestamp ?? -Infinity)
            || (event.payload.frame !== null && previous && now - previous.received < 25)) return false;
        const frame = event.payload.frame === null ? null : normalizeAvatarTrackingFrame(event.payload.frame);
        if (event.payload.frame !== null && (!frame || frame.avatarHash !== this.presence?.api?.getPresence?.(event.signer)?.avatarModel?.hash)) return false;
        if (!previous && this.remote.size >= 256) return false;
        this.remote.set(event.signer, { frame, roomId: this.roomId, timestamp: event.timestamp, received: now });
        return true;
    }
    getFrame(key) {
        const entry = this.remote.get(key);
        if (this.destroyed || this.presence?.manager?._paused || !entry || entry.roomId !== this.roomId || this.now() - entry.received >= TRACKING_FRAME_TTL
            || !this.eligible(key) || entry.frame?.avatarHash !== this.presence?.api?.getPresence?.(key)?.avatarModel?.hash) return null;
        return entry.frame;
    }
    update() {
        if (this.destroyed) return;
        for (const [key, entry] of this.remote) {
            if (!this.eligible(key)) this.remote.delete(key);
            else if (this.now() - entry.received >= TRACKING_FRAME_TTL) entry.frame = null;
        }
        if (this.sending || this.now() - this.lastSent < TRACKING_SEND_INTERVAL) return;
        const lease = this.presence?.manager?.selfAvatar?._avatarLease;
        const sharing = !this.presence?.manager?._paused && this.presence?.api?.getTrackingSettings?.().share !== false;
        const policy = privacy(this.grid);
        let frame = sharing && policy?.settings.pose !== false ? lease?.getSharedTrackingFrame?.() || null : null;
        if (frame && policy && !policy.settings.gaze) frame = {
            ...frame, bones: frame.bones.filter(([name]) => !/eye/i.test(name)),
            expressions: frame.expressions.filter(([name]) => !/^look/i.test(name))
        };
        if (!frame && !this.wasSharing) return;
        const network = this.network, roomId = this.roomId, revision = this.revision;
        if (!roomId || network?.api?.getConnectionStatus?.() !== 'connected') return;
        const peers = (network.api.getPeers?.() || []).filter(peer => this.eligible(peer.publicKey, peer.id)
            && (!policy || visible(policy.settings.avatar, policy.friend(peer.publicKey)))).slice(0, 256);
        const sampledAt = this.now();
        this.lastSent = sampledAt; this.wasSharing = !!frame;
        if (!peers.length) return;
        this.sending = true;
        const settings = policy?.settings;
        const isCurrent = peer => settings === privacy(this.grid)?.settings && !this.destroyed && this.now() - sampledAt < TRACKING_FRAME_TTL
            && this.revision === revision && this.network === network
            && this.roomId === roomId && this.eligible(peer.publicKey, peer.id)
            && (!frame || (!this.presence?.manager?._paused && this.presence?.api?.getTrackingSettings?.().share !== false
                && this.presence?.manager?.selfAvatar?._avatarLease === lease));
        // The network checks again after signing and drops congested/stale
        // sends instead of putting old poses into its identify/reconnect queue.
        void Promise.allSettled(peers.map(peer => network.api.sendSignedToPeer(peer.id, 'avatar-tracking', { roomId, frame },
            { ephemeral: true, isCurrent: () => isCurrent(peer) })))
            .finally(() => { this.sending = false; });
    }
    invalidateLocal() { this.revision++; this.lastSent = -Infinity; }
    clear() { this.invalidateLocal(); this.remote.clear(); }
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true; this.clear(); this.unbindNetwork();
    }
}
