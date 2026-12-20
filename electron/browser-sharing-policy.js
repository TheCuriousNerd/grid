// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Pure validation shared by the renderer's collaboration controller and the
// Electron main-process input gate. There are deliberately no Electron or DOM
// imports here so the complete trust boundary is covered by Node tests.

export const SHARED_BROWSER_DESCRIPTOR_VERSION = 1;
export const SHARED_BROWSER_SIGNAL_MAX_AGE_MS = 15_000;
export const SHARED_BROWSER_INPUT_RATE_WINDOW_MS = 1_000;
export const SHARED_BROWSER_INPUT_RATE_LIMIT = 120;
export const SHARED_BROWSER_CAPTURE_GRANT_TTL_MS = 5_000;

const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ACTOR_ID_RE = /^[A-Za-z0-9_-]{16,512}$/;
const INPUT_TYPES = new Set([
    'pointerMove',
    'pointerDown',
    'pointerUp',
    'wheel',
    'keyDown',
    'keyUp'
]);

const finite = (value) => Number.isFinite(Number(value));
const clampNumber = (value, min, max) => Math.min(max, Math.max(min, Number(value)));

function normalizedClockId(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') return false;
    const id = value.trim();
    return id && id.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(id)
        ? id
        : false;
}

export function isSharedBrowserOpaqueId(value) {
    return typeof value === 'string' && OPAQUE_ID_RE.test(value);
}

export function isSharedBrowserActorId(value) {
    return typeof value === 'string' && ACTOR_ID_RE.test(value);
}

export function createSharedBrowserCaptureGrantStore({
    now = () => Date.now(),
    setTimer = (callback, delay) => setTimeout(callback, delay),
    clearTimer = (timer) => clearTimeout(timer),
    ttlMs = SHARED_BROWSER_CAPTURE_GRANT_TTL_MS
} = {}) {
    const grants = new Map();

    return {
        get size() { return grants.size; },

        set(key, value) {
            const previous = grants.get(key);
            if (previous) clearTimer(previous.timer);
            const grant = {
                ...value,
                expiresAt: now() + ttlMs,
                timer: null
            };
            grant.timer = setTimer(() => {
                if (grants.get(key) === grant) grants.delete(key);
            }, ttlMs);
            grant.timer?.unref?.();
            grants.set(key, grant);
            return grant;
        },

        take(key) {
            const grant = grants.get(key);
            if (!grant) return null;
            grants.delete(key);
            clearTimer(grant.timer);
            return now() <= grant.expiresAt ? grant : null;
        },

        clear() {
            for (const grant of grants.values()) clearTimer(grant.timer);
            grants.clear();
        }
    };
}

/**
 * The complete public anchor vocabulary for a shared browser. Keeping this
 * constructor narrow is the privacy boundary: callers cannot accidentally
 * serialize a URL, history entry, cookie, partition, or surface id.
 */
export function sharedBrowserParams({ shareId, generation } = {}) {
    if (!isSharedBrowserOpaqueId(shareId) || !isSharedBrowserOpaqueId(generation)) return null;
    return {
        version: SHARED_BROWSER_DESCRIPTOR_VERSION,
        shareId,
        generation
    };
}

export function parseSharedBrowserParams(value) {
    if (!value || typeof value !== 'object') return null;
    if (value.version !== SHARED_BROWSER_DESCRIPTOR_VERSION) return null;
    return sharedBrowserParams(value);
}

export function isFreshSharedBrowserSignal(event, {
    networkNow = Number(event?.receivedNetworkAt),
    localNow = Date.now(),
    localClockId = event?.receiverClockId,
    maxAgeMs = SHARED_BROWSER_SIGNAL_MAX_AGE_MS
} = {}) {
    if (event?.verified !== true || !isSharedBrowserActorId(event?.signer)) return false;
    const senderClockId = normalizedClockId(event.clockId);
    const receiverClockId = normalizedClockId(event.receiverClockId);
    const currentClockId = normalizedClockId(localClockId);
    if (senderClockId === false || receiverClockId === false || currentClockId === false) {
        return false;
    }
    if (receiverClockId !== currentClockId) return false;
    const signedAt = Number(event.timestamp);
    if (!Number.isFinite(signedAt)) return false;

    // Signed server time is comparable only inside one clock domain. Across
    // Grid's server mesh, the receiver-stamped local receipt time is the
    // unspoofable freshness boundary; comparing two unrelated server clocks
    // would reject every legitimate cross-server viewer.
    const matchingClockDomain = !!senderClockId
        && !!currentClockId
        && senderClockId === currentClockId;
    if (matchingClockDomain) {
        const receivedNetworkAt = Number(networkNow);
        if (!Number.isFinite(receivedNetworkAt)) return false;
        return signedAt <= receivedNetworkAt + 2_000
            && receivedNetworkAt - signedAt <= maxAgeMs;
    }

    const receivedAt = Number(event.receivedAt);
    const localReceivedAt = Number(localNow);
    if (!Number.isFinite(receivedAt)
        || !Number.isFinite(localReceivedAt)) return false;
    return receivedAt <= localReceivedAt + 2_000
        && localReceivedAt - receivedAt <= maxAgeMs;
}

export function normalizeSharedBrowserInput(value) {
    if (!value || typeof value !== 'object' || !INPUT_TYPES.has(value.type)) return null;
    const type = value.type;

    if (type === 'pointerMove' || type === 'pointerDown' || type === 'pointerUp') {
        if (!finite(value.x) || !finite(value.y)) return null;
        const x = Number(value.x);
        const y = Number(value.y);
        if (x < 0 || x > 1 || y < 0 || y > 1) return null;
        const button = Number.isInteger(value.button) ? value.button : 0;
        const buttons = Number.isInteger(value.buttons) ? value.buttons : 0;
        if (button < 0 || button > 4 || buttons < 0 || buttons > 31) return null;
        return {
            type,
            x,
            y,
            button,
            buttons,
            modifiers: normalizeModifiers(value.modifiers)
        };
    }

    if (type === 'wheel') {
        if (!finite(value.x) || !finite(value.y)
            || !finite(value.deltaX) || !finite(value.deltaY)) return null;
        const x = Number(value.x);
        const y = Number(value.y);
        if (x < 0 || x > 1 || y < 0 || y > 1) return null;
        return {
            type,
            x,
            y,
            deltaX: clampNumber(value.deltaX, -1_000, 1_000),
            deltaY: clampNumber(value.deltaY, -1_000, 1_000),
            modifiers: normalizeModifiers(value.modifiers)
        };
    }

    const key = typeof value.key === 'string' ? value.key.slice(0, 64) : '';
    const code = typeof value.code === 'string' ? value.code.slice(0, 64) : '';
    if (!key && !code) return null;
    if (key.includes('\0') || code.includes('\0')) return null;
    return {
        type,
        key,
        code,
        repeat: value.repeat === true,
        modifiers: normalizeModifiers(value.modifiers)
    };
}

function normalizeModifiers(value) {
    return {
        alt: value?.alt === true,
        control: value?.control === true,
        meta: value?.meta === true,
        shift: value?.shift === true
    };
}

export function validateSharedBrowserInputEnvelope(value, {
    shareId,
    generation,
    actor = null,
    inputGeneration = null,
    lastSequence = 0
} = {}) {
    if (!value || typeof value !== 'object') return { valid: false, reason: 'invalid-envelope' };
    if (value.shareId !== shareId || value.generation !== generation) {
        return { valid: false, reason: 'wrong-session' };
    }
    if (actor !== null && value.actor !== actor) {
        return { valid: false, reason: 'wrong-actor' };
    }
    if (inputGeneration !== null
        && (!isSharedBrowserOpaqueId(inputGeneration)
            || value.inputGeneration !== inputGeneration)) {
        return { valid: false, reason: 'wrong-input-generation' };
    }
    const sequence = Number(value.sequence);
    if (!Number.isSafeInteger(sequence) || sequence <= 0 || sequence <= lastSequence) {
        return { valid: false, reason: 'stale-sequence' };
    }
    const input = normalizeSharedBrowserInput(value.input);
    if (!input) return { valid: false, reason: 'invalid-input' };
    return { valid: true, sequence, input };
}

/**
 * Fixed-window input limiter. Sequence validation happens first, so rejected
 * duplicates do not consume another rate slot and cannot be used to starve the
 * legitimate next input.
 */
export function createSharedBrowserInputGate({
    now = () => Date.now(),
    windowMs = SHARED_BROWSER_INPUT_RATE_WINDOW_MS,
    limit = SHARED_BROWSER_INPUT_RATE_LIMIT
} = {}) {
    const actors = new Map();

    return {
        accept(envelope, expected) {
            const actor = expected?.actor;
            if (!isSharedBrowserActorId(actor)) {
                return { valid: false, reason: 'invalid-actor' };
            }
            const inputGeneration = expected?.inputGeneration || null;
            const key = inputGeneration ? `${actor}:${inputGeneration}` : actor;
            const current = actors.get(key) || { lastSequence: 0, times: [] };
            const parsed = validateSharedBrowserInputEnvelope(envelope, {
                ...expected,
                lastSequence: current.lastSequence
            });
            if (!parsed.valid) return parsed;

            const at = now();
            const cutoff = at - windowMs;
            current.times = current.times.filter((time) => time > cutoff);
            if (current.times.length >= limit) {
                actors.set(key, current);
                return { valid: false, reason: 'rate-limit' };
            }
            current.times.push(at);
            current.lastSequence = parsed.sequence;
            actors.set(key, current);
            return parsed;
        },

        forget(actor) {
            actors.delete(actor);
            const prefix = `${actor}:`;
            for (const key of actors.keys()) {
                if (key.startsWith(prefix)) actors.delete(key);
            }
        },

        clear() {
            actors.clear();
        }
    };
}
