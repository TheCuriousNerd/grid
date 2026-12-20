// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { ANIMATION_LIMITS } from '../components/AnimationAssets.js';

/** Enumerate authored target locations only; payloads and extension data are opaque. */
export function collectAnimationTargetFields(value, { sourceLibrary = false } = {}) {
    const fields = [];
    const list = (raw, max) => Array.isArray(raw) ? raw.slice(0, max) : [];
    const add = (field) => {
        if (fields.length < ANIMATION_LIMITS.maxRuntimeTargets) fields.push(field);
    };
    const actions = (record, path, label) => {
        add({ kind: 'actions', value: record?.actions || [], path: [...path, 'actions'], label });
    };
    const timeline = (asset, path, label) => {
        list(asset?.tracks, ANIMATION_LIMITS.maxTimelineTracks).forEach((track, index) => {
            const trackPath = [...path, 'tracks', index];
            const title = `${label} · ${track?.name || track?.id || `Track ${index + 1}`}`;
            if (track?.kind === 'camera') {
                add({ kind: 'camera', value: track.cameraId, path: [...trackPath, 'cameraId'], label: title });
            } else if (['model-animation', 'audio'].includes(track?.kind)) {
                add({ kind: 'component', value: track.target, path: [...trackPath, 'target'], label: title,
                    componentTypes: [track.kind === 'audio' ? 'audio-source' : 'model-animation'] });
            } else if (track?.kind === 'action') actions(track, trackPath, title);
        });
    };
    if (sourceLibrary) {
        list(value?.clips, ANIMATION_LIMITS.maxClips).forEach((clip, clipIndex) => {
            const path = ['clips', clipIndex];
            const title = clip?.name || clip?.id || `Clip ${clipIndex + 1}`;
            list(clip?.tracks, ANIMATION_LIMITS.maxTracksPerClip).forEach((track, index) => {
                add({ kind: track?.binding?.target?.kind === 'component' ? 'component' : 'object',
                    value: track?.binding?.target,
                    path: [...path, 'tracks', index, 'binding', 'target'],
                    label: `${title} · ${track?.name || track?.id || `Track ${index + 1}`}` });
            });
            list(clip?.events, ANIMATION_LIMITS.maxEventsPerClip).forEach((event, index) => {
                actions(event, [...path, 'events', index], `${title} · ${event?.name || `Event ${index + 1}`}`);
            });
        });
        list(value?.timelines, ANIMATION_LIMITS.maxTimelines).forEach((asset, index) => {
            timeline(asset, ['timelines', index], asset?.name || asset?.id || `Timeline ${index + 1}`);
        });
    } else timeline(value, [], value?.name || value?.id || 'Timeline');
    return fields;
}
