// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Renderer reload continuity belongs to this process and this exact window.
// No credentials go to disk, URLs, localStorage, or sessionStorage.
export class ProfileReloadSessionStore {
    constructor({ now = () => Date.now(), ttlMs = 60_000 } = {}) {
        this.now = now;
        this.ttlMs = ttlMs;
        this.records = new Map();
    }

    arm(windowId, url, profileId, vaultKey) {
        this.revoke(windowId);
        if (!/^[a-zA-Z0-9-]{8,64}$/.test(profileId || '') || typeof vaultKey !== 'string'
            || !/^[A-Za-z0-9+/]{43}=$/.test(vaultKey)) throw new Error('Invalid reload session');
        const address = new URL(url);
        if (address.protocol !== 'http:' || address.hostname !== 'localhost'
            || address.searchParams.has('profileAction') || address.searchParams.has('guest')) return false;
        const key = Buffer.from(vaultKey, 'base64');
        if (key.length !== 32) throw new Error('Invalid reload session');
        this.records.set(windowId, { url: address.href, profileId, key, pendingAt: null });
        return true;
    }

    navigate(windowId, url, sameDocument = false) {
        const record = this.records.get(windowId);
        if (!record) return;
        if (sameDocument && url === record.url) return;
        // Any second navigation, redirect, or different address cancels the
        // handoff. A failed reload cannot turn into a reusable unlock token.
        if (sameDocument || url !== record.url || record.pendingAt !== null) {
            this.revoke(windowId);
            return;
        }
        record.pendingAt = this.now();
    }

    consume(windowId, url) {
        const record = this.records.get(windowId);
        if (!record || record.pendingAt === null) return null;
        const age = this.now() - record.pendingAt;
        const result = record.url === url && age >= 0 && age <= this.ttlMs
            ? { profileId: record.profileId, vaultKey: record.key.toString('base64') }
            : null;
        this.revoke(windowId);
        return result;
    }

    revoke(windowId) {
        const record = this.records.get(windowId);
        record?.key.fill(0);
        return this.records.delete(windowId);
    }
}
