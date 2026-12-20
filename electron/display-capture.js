// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// One display-media handler per Electron Session, with short-lived grants for
// the exact frame that is about to call getDisplayMedia().
//
// This module deliberately has no Electron imports. Callers supply a Session-
// shaped object, and tests can exercise the complete one-shot boundary in Node.

export const DISPLAY_CAPTURE_GRANT_TTL_MS = 5_000;
export const DISPLAY_CAPTURE_EXPIRED_FRAME_LIMIT = 128;

const FRAME_KEY_RE = /^\d+:\d+$/;

export function displayCaptureFrameKey(frame) {
    try {
        const processId = Number(frame?.processId);
        const routingId = Number(frame?.routingId);
        if (!Number.isInteger(processId) || processId < 0
            || !Number.isInteger(routingId) || routingId < 0) {
            return null;
        }
        return `${processId}:${routingId}`;
    } catch {
        return null;
    }
}

function sameContext(actual, expected) {
    if (!actual || typeof actual !== 'object'
        || !expected || typeof expected !== 'object') return false;
    const keys = Object.keys(expected);
    return keys.length === Object.keys(actual).length
        && keys.every((key) => actual[key] === expected[key]);
}

function normalizedFrameKey(frame, frameKey) {
    if (typeof frameKey === 'string' && FRAME_KEY_RE.test(frameKey)) return frameKey;
    return displayCaptureFrameKey(frame);
}

function captureStreams(value) {
    try {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        return ('video' in value || 'audio' in value) ? value : null;
    } catch {
        return null;
    }
}

/**
 * Multiplex short-lived capture resolvers onto one Session handler.
 *
 * `prepare()` consumes nothing by itself. The next getDisplayMedia request
 * from the same frame atomically takes the grant, then awaits its
 * resolver. Missing, expired, rejected, and malformed resolutions all deny.
 */
export function createDisplayCaptureBroker({
    now = () => Date.now(),
    setTimer = (callback, delay) => setTimeout(callback, delay),
    clearTimer = (timer) => clearTimeout(timer),
    ttlMs = DISPLAY_CAPTURE_GRANT_TTL_MS
} = {}) {
    const lifetime = Number.isFinite(Number(ttlMs))
        ? Math.min(60_000, Math.max(1, Number(ttlMs)))
        : DISPLAY_CAPTURE_GRANT_TTL_MS;
    const sessions = new WeakMap();
    const states = new Set();

    const drop = (state, key, expected = null) => {
        const grant = state.grants.get(key);
        if (!grant || (expected && grant !== expected)) return false;
        state.grants.delete(key);
        clearTimer(grant.timer);
        return true;
    };

    const rememberExpired = (state, key) => {
        // A frame that never follows through must not grow session state
        // without bound. Keep the newest intents; each is still spent by the
        // first matching request or superseded by a fresh explicit prepare.
        state.expired.delete(key);
        state.expired.add(key);
        while (state.expired.size > DISPLAY_CAPTURE_EXPIRED_FRAME_LIMIT) {
            state.expired.delete(state.expired.values().next().value);
        }
    };

    const expire = (state, key, expected) => {
        if (!drop(state, key, expected)) return false;
        rememberExpired(state, key);
        return true;
    };

    const take = (state, key) => {
        if (state.inFlight.has(key)) return { kind: 'deny' };
        if (state.expired.delete(key)) return { kind: 'deny' };
        const grant = state.grants.get(key);
        if (!grant) return { kind: 'none' };
        drop(state, key, grant);
        if (now() > grant.expiresAt) return { kind: 'deny' };
        state.inFlight.add(key);
        return { kind: 'grant', grant };
    };

    const settle = (callback, value) => {
        try {
            callback(value);
        } catch {
            // The request was torn down while an async resolver was pending.
        }
    };

    const ensureSession = (session) => {
        if (!session || typeof session.setDisplayMediaRequestHandler !== 'function') {
            return null;
        }
        const existing = sessions.get(session);
        if (existing) return existing;

        const state = {
            grants: new Map(),
            expired: new Set(),
            inFlight: new Set(),
            fallback: null
        };
        session.setDisplayMediaRequestHandler((request, callback) => {
            if (typeof callback !== 'function') return;
            const key = displayCaptureFrameKey(request?.frame);
            const taken = key ? take(state, key) : { kind: 'none' };

            let settled = false;
            const finish = (value) => {
                if (settled) return;
                settled = true;
                settle(callback, captureStreams(value) || {});
            };
            if (taken.kind === 'deny') {
                finish(null);
                return;
            }
            if (taken.kind === 'none') {
                if (typeof state.fallback !== 'function') {
                    finish(null);
                    return;
                }
                void Promise.resolve()
                    .then(() => state.fallback({ request, session }))
                    .then(finish, () => finish(null));
                return;
            }
            const grant = taken.grant;
            const finishGrant = (value) => {
                state.inFlight.delete(key);
                finish(value);
            };
            void Promise.resolve()
                .then(() => grant.resolve({
                    request,
                    session,
                    frameKey: key,
                    context: grant.context
                }))
                .then(finishGrant, () => finishGrant(null));
        }, { useSystemPicker: false });
        sessions.set(session, state);
        states.add(state);
        return state;
    };

    const prepare = ({
        session,
        frame = null,
        frameKey = null,
        resolve,
        context = null
    } = {}) => {
        if (typeof resolve !== 'function') {
            throw new TypeError('Display capture grants need a resolver');
        }
        if (!context || typeof context !== 'object'
            || Array.isArray(context)
            || Object.keys(context).length === 0) {
            throw new TypeError('Display capture grants need an exact context');
        }
        const key = normalizedFrameKey(frame, frameKey);
        if (!key) throw new TypeError('Display capture grants need a valid frame');
        const state = ensureSession(session);
        if (!state) throw new TypeError('Display capture grants need an Electron Session');

        // Two capture features share this handler. Replacing an outstanding
        // grant could make the earlier getDisplayMedia() consume the newer
        // feature's source, so overlap must fail closed.
        if (state.grants.has(key) || state.inFlight.has(key)) {
            throw new Error('Another display capture is already being prepared');
        }
        // A fresh explicit capture supersedes a stale expired intent. Without
        // another prepare, the expired intent instead denies the next request
        // from this frame rather than accidentally reaching the site fallback.
        state.expired.delete(key);
        const grant = {
            resolve,
            context,
            expiresAt: now() + lifetime,
            timer: null
        };
        grant.timer = setTimer(() => expire(state, key, grant), lifetime);
        grant.timer?.unref?.();
        state.grants.set(key, grant);

        return {
            prepared: true,
            expiresAt: grant.expiresAt,
            release: () => drop(state, key, grant)
        };
    };

    const release = ({
        session,
        frame = null,
        frameKey = null,
        context = null
    } = {}) => {
        const state = sessions.get(session);
        const key = normalizedFrameKey(frame, frameKey);
        if (!state || !key) return false;
        const grant = state.grants.get(key);
        return !!grant && sameContext(grant.context, context)
            && drop(state, key, grant);
    };

    const clearState = (state) => {
        let cleared = 0;
        for (const [key, grant] of [...state.grants]) {
            if (drop(state, key, grant)) cleared++;
        }
        state.expired.clear();
        return cleared;
    };

    return {
        prepare,
        release,

        configureSession(session, { fallback = null } = {}) {
            if (fallback !== null && typeof fallback !== 'function') {
                throw new TypeError('Display capture fallback must be a function');
            }
            const state = ensureSession(session);
            if (!state) return false;
            if (fallback !== null) {
                if (state.fallback && state.fallback !== fallback) {
                    throw new Error('Display capture session already has a fallback');
                }
                state.fallback = fallback;
            }
            return true;
        },

        install(session) {
            return !!ensureSession(session);
        },

        pending(session) {
            return sessions.get(session)?.grants.size || 0;
        },

        clearSession(session) {
            const state = sessions.get(session);
            return state ? clearState(state) : 0;
        },

        clear() {
            let cleared = 0;
            for (const state of states) cleared += clearState(state);
            return cleared;
        }
    };
}
