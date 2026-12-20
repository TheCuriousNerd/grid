// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    SHARED_PRESENTATION_WRAP_SECONDS,
    wrapSharedPresentationSeconds
} from './SharedPresentationClock.js';

const PRESENTATION_TIME_WRAP_SECONDS = SHARED_PRESENTATION_WRAP_SECONDS;

function finiteDelta(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.min(0.25, Math.max(0, numeric)) : 0;
}

/**
 * Resolve non-stateful visual time (shader uniforms, procedural material
 * motion, and similar presentation) against the component host layer owner's
 * sparse presentation-phase anchor.
 *
 * The replicated phase avoids comparing absolute timestamps from different LAN
 * servers. The daily wrap keeps float uniforms precise. Stateful simulations
 * still need their own authority/checkpoint adapter.
 */
export function updateSharedPresentationTime(
    context,
    tracker,
    deltaTime = 0,
    enabled = true
) {
    const delta = finiteDelta(deltaTime);
    const target = tracker && typeof tracker === 'object' ? tracker : {};
    const components = context?.grid?.modules?.get?.('core.components')?.api;
    const shared = components?.getSharedPresentationTime?.({
        layerId: context?.host?.layerId,
        entityId: context?.object?.id,
        target: context?.target
    }) || null;
    const synchronized = enabled === true
        && shared?.synchronized === true
        && Number.isFinite(Number(shared?.time));
    const sharedTime = synchronized
        ? wrapSharedPresentationSeconds(shared.time)
        : null;

    if (sharedTime !== null) {
        target.time = sharedTime;
        target.delta = delta;
        target.synchronized = true;
        target.clockId = String(shared.source || 'replicated-authority');
    } else {
        target.time = Math.max(0, Number(target.time) || 0) + delta;
        target.delta = delta;
        target.synchronized = false;
        target.clockId = '';
    }
    return target;
}

export { PRESENTATION_TIME_WRAP_SECONDS };
