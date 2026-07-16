function finiteNonNegative(value, fallback = 0) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
}

/**
 * Return the serializable, time-based state consumed by component editor
 * playback controls. Playback position deliberately remains runtime-only: it
 * must not turn the component/property persistence path into a media clock.
 */
export function mediaPlaybackState(element) {
    if (!element) {
        return {
            available: false,
            currentTime: 0,
            duration: null,
            paused: true,
            ended: false
        };
    }
    const duration = Number(element.duration);
    return {
        available: true,
        currentTime: finiteNonNegative(element.currentTime),
        duration: Number.isFinite(duration) && duration >= 0 ? duration : null,
        paused: element.paused !== false,
        ended: element.ended === true
    };
}

function requestedSeekTime(value) {
    if (typeof value === 'number') return value;
    if (!value || typeof value !== 'object') return NaN;
    for (const key of ['time', 'seconds', 'currentTime', 'value']) {
        if (value[key] !== undefined) return Number(value[key]);
    }
    return NaN;
}

export function seekMediaElement(element, value) {
    if (!element) return false;
    const requested = requestedSeekTime(value);
    if (!Number.isFinite(requested)) return false;
    const duration = Number(element.duration);
    const maximum = Number.isFinite(duration) && duration >= 0 ? duration : Infinity;
    const time = Math.min(maximum, Math.max(0, requested));
    try {
        element.currentTime = time;
        return true;
    } catch {
        // Metadata or a seekable range may not be available yet.
        return false;
    }
}
