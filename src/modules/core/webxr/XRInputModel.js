// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export function classifyXRInputSource(source) {
    if (!source || typeof source !== 'object') return 'unknown';
    if (source.targetRayMode === 'transient-pointer') return 'transient-pointer';
    if (source.hand) return 'hand';
    if (source.targetRayMode === 'tracked-pointer' || source.gripSpace) return 'controller';
    if (source.targetRayMode === 'screen') return 'screen';
    if (source.targetRayMode === 'gaze') return 'gaze';
    return 'unknown';
}

export function shouldStartXRGrab(eventType, source) {
    const kind = classifyXRInputSource(source);
    if (eventType === 'squeezestart') return kind === 'controller' || kind === 'hand';
    if (eventType !== 'selectstart') return false;
    return kind === 'transient-pointer' || kind === 'hand';
}

export function didXRActionComplete(trigger, state) {
    if (trigger === 'select') return state?.selectCompleted === true;
    if (trigger === 'squeeze') return state?.squeezeCompleted === true;
    return false;
}

export function shouldCommitXRGrab(state) {
    return state?.moved === true && didXRActionComplete(state?.trigger, state);
}

export function summarizeXRInputSources(session) {
    const summary = {
        total: 0,
        hands: 0,
        controllers: 0,
        transientPointers: 0,
        other: 0
    };
    for (const source of Array.from(session?.inputSources || [])) {
        summary.total++;
        const kind = classifyXRInputSource(source);
        if (kind === 'hand') summary.hands++;
        else if (kind === 'controller') summary.controllers++;
        else if (kind === 'transient-pointer') summary.transientPointers++;
        else summary.other++;
    }
    return summary;
}
