// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Trust policy for public Grid server connections.
//
// The backend authenticates a server cryptographically: by the time a
// connection reaches here, the far side has proved possession of its identity
// key and, if it published an ownership claim, that claim's signatures have
// been verified against that same proven key. What is left is the question
// only the connecting user can answer — *should I talk to this server?* —
// and that is what this module decides, from three inputs:
//
//   * the profile's durable friend public keys and block list;
//   * the profile's own pins of servers it has connected to before;
//   * whether the user is redeeming a pairing invite right now.
//
// Verified ownership establishes reachability and nothing else. A server
// belonging to a friend still gets no automatic access to private layers,
// inventory, files, or administrative operations: space permissions and
// signed, space-bound file capabilities remain authoritative everywhere else
// in Grid, and none of them consult this decision.

export const TRUST_STATES = {
    VERIFIED_FRIEND: 'verified-friend',
    PREVIOUSLY_TRUSTED: 'previously-trusted',
    UNCLAIMED: 'unclaimed',
    OWNERSHIP_CHANGED: 'ownership-changed',
    IDENTITY_CHANGED: 'identity-changed',
    INVALID_CLAIM: 'invalid-claim',
    BLOCKED: 'blocked'
};

// States that may connect without asking the user again.
const AUTOMATIC = new Set([TRUST_STATES.PREVIOUSLY_TRUSTED]);
// States no confirmation can rescue: the user must resolve them explicitly
// (unblock, or forget the pin) before a connection is even offered.
const HARD_STOP = new Set([
    TRUST_STATES.BLOCKED,
    TRUST_STATES.OWNERSHIP_CHANGED,
    TRUST_STATES.IDENTITY_CHANGED,
    TRUST_STATES.INVALID_CLAIM
]);

export function isAutomaticTrustState(state) {
    return AUTOMATIC.has(state);
}

export function isHardStopTrustState(state) {
    return HARD_STOP.has(state);
}

// Short, stable rendering of a 64-hex fingerprint: five groups of four, which
// is short enough to read aloud over a phone call and long enough (80 bits)
// that producing a collision is not a practical attack.
export function formatFingerprint(fingerprint) {
    if (typeof fingerprint !== 'string' || fingerprint.length < 20) return '';
    return fingerprint.slice(0, 20).toUpperCase().match(/.{4}/g).join('-');
}

export function formatOwnerKey(publicKey) {
    if (typeof publicKey !== 'string' || publicKey.length < 20) return '';
    return `${publicKey.slice(0, 10)}…${publicKey.slice(-6)}`;
}

// Decide what a connection means to this profile.
//
//   summary  the backend's verified view of the far server
//   context  { friendKeys, blockedKeys, pin, invited, knownPeers }
//
// Returns { state, title, detail, canConnect, requiresConfirmation, owner }.
export function evaluateServerTrust(summary, context = {}) {
    const {
        friendKeys = [],
        blockedKeys = [],
        pin = null,
        invited = false,
        peerNames = {}
    } = context;

    const friends = friendKeys instanceof Set ? friendKeys : new Set(friendKeys);
    const blocked = blockedKeys instanceof Set ? blockedKeys : new Set(blockedKeys);
    const owner = summary?.ownerPublicKey ?? null;
    // Own-property lookup only: a bare `peerNames[owner]` would resolve
    // inherited names like `constructor` to something truthy and non-string.
    const named = owner && Object.prototype.hasOwnProperty.call(peerNames, owner)
        ? peerNames[owner]
        : null;
    const ownerName = typeof named === 'string' && named ? named : null;
    const describeOwner = ownerName ? `${ownerName} (${formatOwnerKey(owner)})` : formatOwnerKey(owner);

    const base = {
        owner,
        ownerName,
        fingerprint: summary?.fingerprint ?? null,
        serverPublicKey: summary?.serverPublicKey ?? null,
        generation: summary?.generation ?? null,
        canConnect: false,
        requiresConfirmation: false
    };

    if (!summary?.serverPublicKey) {
        return {
            ...base,
            state: TRUST_STATES.INVALID_CLAIM,
            title: 'Unidentified server',
            detail: 'That server did not present a Grid identity.'
        };
    }

    if (owner && blocked.has(owner)) {
        return {
            ...base,
            state: TRUST_STATES.BLOCKED,
            title: 'Blocked owner',
            detail: `This server belongs to ${describeOwner}, who you have blocked.`
        };
    }

    // A pin is keyed by server identity, so reaching this branch means the
    // key itself already matched (or followed a verified rotation chain).
    // What can still have changed is WHO owns it, and that is the one case
    // that must stop hard rather than ask: a server changing hands silently
    // is exactly how a friend-verified name would be inherited by someone
    // else.
    if (pin && pin.ownerPublicKey && owner && pin.ownerPublicKey !== owner) {
        return {
            ...base,
            state: TRUST_STATES.OWNERSHIP_CHANGED,
            title: 'Ownership changed',
            detail: `You trusted this server when it belonged to ${formatOwnerKey(pin.ownerPublicKey)}. `
                + `It now claims ${describeOwner}. Forget the saved server before connecting again.`
        };
    }
    if (pin && pin.ownerPublicKey && !owner) {
        return {
            ...base,
            state: TRUST_STATES.OWNERSHIP_CHANGED,
            title: 'Ownership withdrawn',
            detail: 'This server no longer claims an owner. Forget the saved server before connecting again.',
            previousOwner: pin.ownerPublicKey
        };
    }
    // A claim whose generation went BACKWARDS is a rollback: a captured older
    // claim replayed after a transfer. Forward movement is normal.
    if (pin && Number.isInteger(pin.generation) && Number.isInteger(summary.generation)
        && summary.generation < pin.generation) {
        return {
            ...base,
            state: TRUST_STATES.OWNERSHIP_CHANGED,
            title: 'Ownership rolled back',
            detail: `This server presented an older ownership claim (generation ${summary.generation}) `
                + `than the one you trusted (generation ${pin.generation}).`
        };
    }

    if (summary.claimState === 'invalid') {
        return {
            ...base,
            state: TRUST_STATES.INVALID_CLAIM,
            title: 'Invalid ownership claim',
            detail: 'That server presented an ownership claim Grid could not verify.'
        };
    }

    if (!pin && summary.claimState === 'valid' && owner && friends.has(owner)) {
        return {
            ...base,
            state: TRUST_STATES.VERIFIED_FRIEND,
            requiresConfirmation: !invited,
            title: `Verified server owned by ${ownerName || 'your friend'}`,
            detail: `${describeOwner} signed this server's identity, and they are in your friends list.`,
            canConnect: true
        };
    }

    if (pin) {
        return {
            ...base,
            state: TRUST_STATES.PREVIOUSLY_TRUSTED,
            title: 'Previously trusted server',
            detail: owner
                ? `You have connected to this server before. Its owner is ${describeOwner}.`
                : 'You have connected to this server before. It does not claim an owner.',
            canConnect: true
        };
    }

    if (invited) {
        return {
            ...base,
            state: TRUST_STATES.UNCLAIMED,
            title: 'Paired with an invite',
            detail: `This server accepted your one-time invite. Its fingerprint is ${formatFingerprint(summary.fingerprint)}.`,
            canConnect: true,
            requiresConfirmation: false
        };
    }

    const expired = summary.claimState === 'expired';
    return {
        ...base,
        state: TRUST_STATES.UNCLAIMED,
        title: expired ? 'Expired ownership claim' : 'Unrecognized server',
        detail: expired
            ? `This server's ownership claim from ${describeOwner} has expired. Confirm the fingerprint `
                + `${formatFingerprint(summary.fingerprint)} before connecting.`
            : (owner
                ? `This server claims ${describeOwner}, who is not in your friends list. `
                    + `Confirm the fingerprint ${formatFingerprint(summary.fingerprint)} before connecting.`
                : `This server does not claim an owner. Confirm the fingerprint `
                    + `${formatFingerprint(summary.fingerprint)} with whoever runs it before connecting.`),
        canConnect: true,
        requiresConfirmation: true
    };
}

// Build the durable pin written after a user accepts a connection. Only
// identity travels into it — never a token, never a private key, and the
// address is kept separately as history so a moved server is still the same
// server.
// Find this profile's pin for a server, following any rotation the handshake
// verified.
//
// A pin is keyed by the identity key that was current when it was made. When
// a server rotates, the summary presents the NEW key plus the signed links
// proving the old key authorised it — so a lookup by the new key alone misses
// the pin and reports a server the user has trusted for months as
// unrecognized. The rotation chain is exactly what exists to prevent that.
export function findServerPin(pins, summary) {
    if (!Array.isArray(pins) || !summary?.serverPublicKey) return null;
    const direct = pins.find((pin) => pin.serverPublicKey === summary.serverPublicKey);
    if (direct) return direct;

    // Walk the verified links backwards: any pin whose key is a link's old
    // key, where that link leads (possibly through further links) to the key
    // presented now.
    const rotations = Array.isArray(summary.rotations) ? summary.rotations : [];
    if (rotations.length === 0) return null;
    const byOldKey = new Map();
    for (const link of rotations) {
        if (link?.oldServerPublicKey && link?.newServerPublicKey) {
            byOldKey.set(link.oldServerPublicKey, link.newServerPublicKey);
        }
    }
    for (const pin of pins) {
        let key = pin.serverPublicKey;
        // Bounded by the chain length; a cycle cannot outrun it.
        for (let step = 0; step < byOldKey.size + 1; step += 1) {
            const next = byOldKey.get(key);
            if (!next) break;
            if (next === summary.serverPublicKey) return pin;
            key = next;
        }
    }
    return null;
}

export function buildServerPin(summary, { address = null, label = null, now = Date.now() } = {}) {
    return {
        serverPublicKey: summary.serverPublicKey,
        fingerprint: summary.fingerprint,
        ownerPublicKey: summary.ownerPublicKey ?? null,
        generation: Number.isInteger(summary.generation) ? summary.generation : null,
        label: label || null,
        addresses: address ? [address] : [],
        firstTrustedAt: now,
        lastConnectedAt: now
    };
}

// Fold a fresh successful connection into an existing pin: address history
// grows (most recent first, bounded), ownership generation moves forward, and
// nothing else is overwritten.
export function updateServerPin(pin, summary, { address = null, now = Date.now() } = {}) {
    const addresses = pin.addresses ? [...pin.addresses] : [];
    if (address) {
        const existing = addresses.indexOf(address);
        if (existing !== -1) addresses.splice(existing, 1);
        addresses.unshift(address);
    }
    return {
        ...pin,
        ownerPublicKey: summary.ownerPublicKey ?? pin.ownerPublicKey ?? null,
        generation: Number.isInteger(summary.generation)
            ? Math.max(summary.generation, pin.generation ?? summary.generation)
            : pin.generation ?? null,
        fingerprint: summary.fingerprint ?? pin.fingerprint,
        addresses: addresses.slice(0, 8),
        lastConnectedAt: now
    };
}

// Does this look like a private/loopback IP literal — the LAN and Tailscale
// targets the existing direct-connection path already handles?
//
// This is a ROUTING hint, not a security boundary: it only decides which
// backend route the UI calls, and both routes re-derive the classification
// authoritatively (server/peer-endpoints.js) before dialing anything. A
// hostname is never treated as private here even if it resolves that way,
// because the renderer must not resolve DNS to make trust decisions.
export function looksPrivateLiteral(address) {
    const raw = String(address || '').trim();
    if (!raw) return false;
    const bracketed = raw.match(/^\[([^\]]+)](?::\d+)?$/);
    const host = bracketed ? bracketed[1] : raw.replace(/:\d+$/, '');
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
        const octets = ipv4.slice(1).map(Number);
        // Every octet, not just the two the range checks read: `192.168.999.9`
        // is not an address at all, and calling it private would route it to
        // the LAN path to fail there with an unrelated message.
        if (octets.some((octet) => octet > 255)) return false;
        const [a, b] = octets;
        return a === 127 || a === 10
            || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168)
            || (a === 100 && b >= 64 && b <= 127)
            || (a === 169 && b === 254);
    }
    if (!host.includes(':')) return false;
    const lower = host.toLowerCase();
    return lower === '::1'
        || lower.startsWith('fc') || lower.startsWith('fd')
        || /^fe[89ab]/.test(lower);
}

// Parse a grid:// pairing invite. Deliberately narrow: only the four fields
// the pairing flow defines, no path, and a fingerprint/token shape check, so
// a pasted link cannot smuggle a different destination past the user.
export function parsePairingInvite(text) {
    const raw = typeof text === 'string' ? text.trim() : '';
    if (!raw.startsWith('grid://connect?')) return null;
    let params;
    try {
        const url = new URL(raw);
        // Both checks are unconditional. Guarding the path check behind the
        // hostname check meant `grid://connect/anything?host=…` was accepted,
        // because a matching host skipped the path test entirely — which is
        // the opposite of the "no path" rule this parser claims.
        if (url.hostname !== 'connect') return null;
        if (url.pathname && url.pathname !== '' && url.pathname !== '/') return null;
        params = url.searchParams;
    } catch {
        return null;
    }
    const host = params.get('host');
    const port = params.get('port');
    const key = params.get('key');
    const token = params.get('token');
    if (!host || host.length > 260) return null;
    if (port !== null && !/^\d{1,5}$/.test(port)) return null;
    if (key !== null && !/^[0-9a-f]{64}$/i.test(key)) return null;
    if (token !== null && (token.length < 16 || token.length > 128 || !/^[A-Za-z0-9._~-]+$/.test(token))) {
        return null;
    }
    const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return {
        address: port ? `${bracketed}:${port}` : bracketed,
        fingerprint: key ? key.toLowerCase() : null,
        token: token || null
    };
}
