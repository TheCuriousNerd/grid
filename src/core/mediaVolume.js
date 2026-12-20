// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * The one level every bare media element in Grid is played at.
 *
 * Most of Grid's audio goes through the Three.js listener, so core.audio can
 * attenuate it with a single gain. What does not are the HTMLMediaElements
 * that never reach the audio graph — a media screen's <video>, the skybox
 * video, and the fallback paths that run when core.audio is unavailable.
 * `element.volume` is the only lever those have, and it is already spoken for
 * by the entity's own authored level, so setting it here directly would erase
 * whatever the space's author chose.
 *
 * Owners therefore call applyMediaElementVolume(element, authoredLevel)
 * instead of assigning `element.volume`. The authored level is kept on the
 * element, so a later change to the device level can re-scale every live
 * element without asking its owner again.
 *
 * Elements are tracked through WeakRefs: a media screen that is deleted, or a
 * file entity that is despawned, drops its element with no teardown call here.
 */

const AUTHORED_LEVEL = Symbol.for('grid.mediaVolume.authored');
const TRACKED = Symbol.for('grid.mediaVolume.tracked');

let deviceLevel = 1;
const tracked = new Set();
const listeners = new Set();

function clamp01(value, fallback = 1) {
    const level = Number(value);
    if (Number.isFinite(level)) return Math.min(1, Math.max(0, level));
    const backup = Number(fallback);
    return Number.isFinite(backup) ? Math.min(1, Math.max(0, backup)) : 1;
}

function track(element) {
    if (element[TRACKED] === true || typeof WeakRef !== 'function') return;
    element[TRACKED] = true;
    tracked.add(new WeakRef(element));
}

/** The device level everything below is scaled by (master × apps & media). */
export function getMediaVolume() {
    return deviceLevel;
}

/**
 * Play `element` at its authored level scaled by the device level. Pass the
 * authored level whenever the owner changes it; omit it to re-apply the level
 * already recorded (which is what a device-level change does).
 */
export function applyMediaElementVolume(element, authored = null) {
    if (!element || typeof element !== 'object') return null;
    if (authored !== null && authored !== undefined) {
        element[AUTHORED_LEVEL] = clamp01(authored, 1);
    }
    const level = clamp01(element[AUTHORED_LEVEL], 1) * deviceLevel;
    element.volume = level;
    track(element);
    return level;
}

/**
 * Set the device level and re-scale every element that is still alive.
 * Listeners are for the surfaces that cannot be scaled at all — a browser
 * panel's guest exposes mute and nothing else — so they are told the level
 * rather than handed an element.
 */
export function setMediaVolume(value) {
    deviceLevel = clamp01(value, 1);
    for (const ref of [...tracked]) {
        const element = ref.deref();
        if (!element) {
            tracked.delete(ref);
            continue;
        }
        element.volume = clamp01(element[AUTHORED_LEVEL], 1) * deviceLevel;
    }
    for (const listener of [...listeners]) {
        try {
            listener(deviceLevel);
        } catch (error) {
            console.warn('[Audio] Media-volume listener failed:', error);
        }
    }
    return deviceLevel;
}

export function onMediaVolumeChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
}
