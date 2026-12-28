// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

// Profile-local choices. Discovery and update checks retain their existing
// sources of truth so the picker, CLI and Cyberdeck cannot diverge.
export const presets = {
    Balanced: {
        name: 'Public', avatar: 'Public', bio: 'Friends', links: 'Hidden',
        pose: true, gaze: false, messages: 'Requests', requests: true,
        invitations: 'Everyone', calls: 'Ask', external: 'Ask first',
        redistribution: true, stun: 'Automatic', dnd: false
    }
};
presets.Private = {
    ...presets.Balanced, name: 'Hidden', avatar: 'Hidden', bio: 'Hidden',
    pose: false, messages: 'Friends', requests: false, invitations: 'Friends',
    calls: 'Friends', external: 'Block', redistribution: false, stun: 'Local only'
};
presets.Social = {
    ...presets.Balanced, bio: 'Public', links: 'Public', gaze: true, messages: 'Everyone'
};

export const fields = {
    name: ['Public','Friends','Hidden'], avatar: ['Public','Friends','Hidden'],
    bio: ['Public','Friends','Hidden'], links: ['Public','Friends','Hidden'],
    messages: ['Everyone','Requests','Friends','Nobody'],
    calls: ['Everyone','Ask','Friends','Nobody'],
    invitations: ['Everyone','Friends','Nobody'],
    external: ['Ask first','Allow','Block'], stun: ['Automatic','Local only','Custom']
};

export function cleanStun(value) {
    const match = /^stun:([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(String(value || '').trim());
    return match && (!match[2] || (+match[2] >= 1 && +match[2] <= 65535))
        ? match[0] : '';
}

export function webOrigin(value) {
    try {
        const url = new URL(value);
        if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.origin;
    } catch { /* invalid */ }
    return '';
}

export function normalizePrivacy(raw = {}) {
    const p = { ...presets.Balanced };
    for (const key of Object.keys(p)) {
        const value = raw?.[key];
        if (fields[key] ? fields[key].includes(value) : typeof value === 'boolean') p[key] = value;
    }
    p.stunUrl = cleanStun(raw?.stunUrl);
    if (p.stun === 'Custom' && !p.stunUrl) p.stun = 'Local only';
    p.upload = Number.isSafeInteger(raw?.upload) && raw.upload >= 128 ? Math.min(raw.upload, 1000000) : 0;
    p.website = typeof raw?.website === 'string' && webOrigin(raw.website) ? raw.website.slice(0, 500) : '';
    p.trusted = Array.isArray(raw?.trusted) ? [...new Set(raw.trusted.map(webOrigin).filter(Boolean))] : [];
    return p;
}

export function privacy(grid) {
    return grid?.modules?.get?.('core.users')?.privacy;
}

export function visible(setting, friend) {
    return setting === 'Public' || (setting === 'Friends' && friend === true);
}

// Use a positive list. In particular, never sign the whole vault profile as
// an identify proof that a server can forward to another server.
export function sharedProfile(user, p = presets.Balanced, friend = false) {
    const avatar = visible(p.avatar, friend);
    return {
        id: user.id, publicKey: user.publicKey,
        name: visible(p.name, friend) ? user.name : 'Grid user',
        color: avatar ? user.color : '#888888',
        bio: visible(p.bio, friend) ? user.bio || '' : '',
        avatarDisc: avatar ? user.avatarDisc : null,
        avatarNameLabel: avatar && visible(p.name, friend) ? user.avatarNameLabel : null,
        website: visible(p.links, friend) ? p.website || '' : ''
    };
}

export function iceServers(grid) {
    const p = privacy(grid)?.settings || presets.Balanced;
    if (p.stun === 'Custom') return p.stunUrl ? [{ urls: p.stunUrl }] : [];
    if (p.stun === 'Local only') return [];
    return [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
}

export class Privacy {
    constructor(grid) {
        this.grid = grid;
        this.settings = normalizePrivacy(this.storage?.get?.('privacy-v1'));
        this.accepted = new Set();
        this.screens = new Map();
        this.allowed = new Map();
        this.abort = new AbortController();
        this.pending = new Map();
    }

    get storage() { return this.grid.modules.get('core.storage')?.api; }
    get ui() { return this.grid.modules.get('core.ui')?.api; }
    get network() { return this.grid.modules.get('core.network')?.manager; }
    friend(key) { return this.grid.modules.get('core.users')?.api?.isFriend?.(key) === true; }
    blocked(key) {
        return !!key && (this.network?.blockedPeers?.has(key)
            || this.grid.modules.get('core.users')?.friends?.blockedUsers?.has(key));
    }

    update(changes) {
        const next = normalizePrivacy({ ...this.settings, ...changes });
        if (!this.storage?.set?.('privacy-v1', next)) throw new Error('Could not save privacy settings.');
        this.settings = next;
        if ('messages' in changes || 'calls' in changes || 'dnd' in changes || !Object.keys(changes).length) this.accepted.clear();
        this.grid.modules.emit?.('privacy:changed');
        const resetSites = 'external' in changes || 'trusted' in changes || !Object.keys(changes).length;
        if (resetSites) this.allowed.clear();
        this.grid.modules.get('core.presence')?.manager?._markAppearanceChanged?.();
        if (['name', 'bio', 'avatar', 'website', 'links'].some(key => key in changes)) this.network?.refreshPrivacy?.();
        if (resetSites) for (const screen of this.screens.keys()) screen.revokeWebsite?.();
    }

    _messageRequest(key) {
        // Use only the current shared profile, never a previously cached name.
        const presence = this.grid.modules.get('core.presence')?.api?.getPresence?.(key);
        const peer = this.network?.getPeerByPublicKey?.(key);
        const raw = presence?.name ?? (peer?.publicKeyVerified === true ? peer.name : null);
        const name = typeof raw === 'string'
            ? Array.from(raw.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ' ').trim()).slice(0, 64).join('')
            : '';
        const prefix = String(key).slice(0, 16) + '…';
        const sender = name && name !== 'Grid user' ? '“\u2068' + name + '\u2069” (' + prefix + ')' : prefix;
        return 'Allow messages from ' + sender + ' for this session?';
    }

    async allow(kind, key) {
        const id = kind + ':' + key;

        if (!key || this.blocked(key) || this.abort.signal.aborted) return false;
        const p = this.settings;
        const rule = p[kind];
        if (rule === 'Nobody' || (p.dnd && kind !== 'messages')) return false;
        if (rule === 'Everyone' || this.friend(key)) return true;
        if (rule === 'Friends') return false;
        if (this.accepted.has(id)) return true;
        if (p.dnd) return false;
        if (this.pending.has(id)) return this.pending.get(id);
        if (this.pending.size) return false;
        const request = (async () => {
            const accepted = await this.ui?.confirm?.({
                title: kind === 'calls' ? 'Incoming voice call' : 'Message request',
                message: kind === 'messages'
                    ? this._messageRequest(key)
                    : 'Allow ' + String(key).slice(0, 16) + '… for this session?',
                confirmLabel: 'Allow', signal: this.abort.signal
            });
            if (!accepted || this.abort.signal.aborted || p !== this.settings || this.blocked(key)) return false;
            this.accepted.add(id);
            return true;
        })();
        this.pending.set(id, request);
        try { return await request; }
        finally { this.pending.delete(id); }
    }

    space() {
        const c = this.grid.modules.get('core.spaces')?.api?.getContext?.();
        return JSON.stringify([c?.type, c?.owner, c?.targetLayer]);
    }

    async allowScreen(screen, url, related = []) {
        const origin = webOrigin(url);
        const p = this.settings;
        if (!origin || p.external === 'Block') return false;
        const space = this.space();
        if (p.external === 'Allow' || p.trusted.includes(origin)) return true;
        if (!this.allowed.has(space)) {
            const origins = [...new Set([origin, ...this.screens.values(), ...related.map(webOrigin)])]
                .filter(o => o && !p.trusted.includes(o)).slice(0, 64);
            if (this.screenPrompt) {
                await this.screenPrompt;
                return this.settings === p && this.space() === space && this.allowed.get(space)?.has(origin) === true;
            }
            this.screenPrompt = this.ui?.confirm?.({
                title: 'External websites in this space',
                message: 'These sites can see your IP address and load other services. Allow these origins for this space during this session?\n\n' + origins.join('\n'),
                confirmLabel: 'Allow listed sites', signal: this.abort.signal
            });
            let accepted;
            try { accepted = await this.screenPrompt; }
            finally { this.screenPrompt = null; }
            if (this.abort.signal.aborted || space !== this.space() || p !== this.settings) return false;
            if (this.allowed.size >= 128) this.allowed.delete(this.allowed.keys().next().value);
            this.allowed.set(space, new Set(accepted ? origins : []));
        }
        return this.allowed.get(space).has(origin) && (!screen || this.screens.get(screen) === origin);
    }
}
