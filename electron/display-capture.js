// One display-media handler per Electron Session, with short-lived grants for
// the exact frame that is about to call getDisplayMedia().
//
// This module deliberately has no Electron imports. Callers supply a Session-
// shaped object, and tests can exercise the complete one-shot boundary in Node.

export const DISPLAY_CAPTURE_GRANT_TTL_MS = 5_000;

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

    const take = (state, key) => {
        const grant = state.grants.get(key);
        if (!grant) return null;
        drop(state, key, grant);
        return now() <= grant.expiresAt ? grant : null;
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

        const state = { grants: new Map() };
        session.setDisplayMediaRequestHandler((request, callback) => {
            if (typeof callback !== 'function') return;
            const key = displayCaptureFrameKey(request?.frame);
            const grant = key ? take(state, key) : null;
            if (!grant) {
                settle(callback, {});
                return;
            }

            let settled = false;
            const finish = (value) => {
                if (settled) return;
                settled = true;
                settle(callback, captureStreams(value) || {});
            };
            void Promise.resolve()
                .then(() => grant.resolve({
                    request,
                    session,
                    frameKey: key,
                    context: grant.context
                }))
                .then(finish, () => finish(null));
        });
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
        if (state.grants.has(key)) {
            throw new Error('Another display capture is already being prepared');
        }
        const grant = {
            resolve,
            context,
            expiresAt: now() + lifetime,
            timer: null
        };
        grant.timer = setTimer(() => drop(state, key, grant), lifetime);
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
        return cleared;
    };

    return {
        prepare,
        release,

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
