import { normalizeVMCFrame } from './vmc.js';
import { AVATAR_TRACKING_GROUPS, avatarTrackingBoneGroup } from './avatar-tracking.js';

export const BUILTIN_EMOTES = Object.freeze([
    { id: 'wave', label: 'Wave', action: 'waves', duration: 3 },
    { id: 'nod', label: 'Nod', action: 'nods', duration: 1.2 },
    { id: 'shake', label: 'Shake head', action: 'shakes their head', duration: 2 },
    { id: 'bow', label: 'Bow', action: 'bows', duration: 3 },
    { id: 'cheer', label: 'Cheer', action: 'cheers', duration: 3 },
    { id: 'think', label: 'Thinking', action: 'thinks', duration: 6 }
]);
export const EMOTE_FRAME_TTL = 750;
export const EMOTE_LIBRARY_LIMIT = 4096;
export const EMOTE_FILE_LIMIT = 8 * 1024 * 1024;
export const EMOTE_FBX_LIBRARY_LIMIT = 64 * 1024 * 1024;
export const EMOTE_IMPORT_BATCH_LIMIT = 64;
export const EMOTE_FORMATS = Object.freeze(['vrma', 'fbx', 'bvh']);
// FBX and GLB libraries are unpacked into standalone VRMA clips at import time.
export const EMOTE_IMPORT_FORMATS = Object.freeze([...EMOTE_FORMATS, 'glb']);
export const RESERVED_EMOTE_COMMANDS = Object.freeze(['me', 'emote', 'emotes', 'stopemote']);
const DEFAULT_EMOTE_COMMANDS = new Map([...BUILTIN_EMOTES.map(({ id }) => [id, id]), ['thinking', 'think']]);
export function normalizeEmoteCommandName(value) {
    if (typeof value !== 'string') return null;
    const name = value.trim().replace(/^\//, '').toLowerCase();
    return !name || /^[a-z][a-z0-9_-]{0,31}$/.test(name) ? name : null;
}
export const importedEmoteClipName = hash => `Grid Imported / ${hash}`;
export function emoteFileFormat(name) {
    const extension = String(name || '').split('.').at(-1).toLowerCase();
    return EMOTE_FORMATS.includes(extension) ? extension : null;
}

export function normalizeEmoteOptions(value = {}) {
    value = value && typeof value === 'object' ? value : {};
    return {
        faceBlend: Number.isFinite(value.faceBlend) ? Math.min(1, Math.max(0, value.faceBlend)) : 1,
        preview: value.preview === true
    };
}

export function normalizeEmoteParameters(id, value = {}) {
    value = value && typeof value === 'object' ? value : {};
    const parts = Object.fromEntries(AVATAR_TRACKING_GROUPS.map(([key]) => [key,
        typeof value.parts?.[key] === 'boolean' ? value.parts[key] : value.body === 'full' || !['hips', 'legs'].includes(key)]));
    return {
        body: parts.hips || parts.legs ? 'full' : 'upper', parts,
        speed: Number.isFinite(value.speed) ? Math.min(2, Math.max(0.25, value.speed)) : 1,
        loop: value.loop === true,
        holdLastFrame: value.holdLastFrame === true,
        overrideLocomotion: value.overrideLocomotion === true,
        ...(id === 'bow' ? { bowDepth: Number.isFinite(value.bowDepth) ? Math.min(90, Math.max(0, value.bowDepth)) : 25 } : {})
    };
}

export function patchEmoteParameters(id, current, patch = {}) {
    patch = patch && typeof patch === 'object' ? patch : {};
    const parts = { ...current.parts,
        ...(Object.hasOwn(patch, 'body') ? { hips: patch.body === 'full', legs: patch.body === 'full' } : {}), ...patch.parts };
    return normalizeEmoteParameters(id, { ...current, ...patch, parts });
}

// Filter before both local playback and transmission so peers see the same mix.
export function maskEmotePose(pose, parts) {
    return { ...pose, bones: pose.bones.filter(([name]) => parts[avatarTrackingBoneGroup(name)] === true),
        expressions: parts.face ? pose.expressions : [], hips: parts.hips ? pose.hips : null };
}

export function parseEmoteCommand(text, commands = DEFAULT_EMOTE_COMMANDS) {
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(String(text).trim());
    if (!match) return null;
    const command = match[1].toLowerCase(), argument = (match[2] || '').trim();
    if (command === 'emotes') return { type: 'open' };
    if (command === 'stopemote') return { type: 'stop' };
    if (command === 'me') return { type: 'action', text: argument };
    if (command === 'emote') return !argument ? { type: 'open' }
        : argument.toLowerCase() === 'stop' ? { type: 'stop' } : { type: 'play', id: argument };
    if (!argument && commands.has(command)) return { type: 'play', id: commands.get(command) };
    return null;
}

// Canonical VRM1 normalized rotations, not sender-specific raw bone axes.
// A frame contains only the currently performed pose; no files or history.
export function normalizeEmoteFrame(value) {
    if (!value || typeof value.id !== 'string' || !/^[\w-]{1,80}$/.test(value.id)
        || typeof value.label !== 'string' || value.label.length > 80
        || !Number.isFinite(value.weight) || value.weight < 0 || value.weight > 1
        || (value.faceWeight !== undefined && (!Number.isFinite(value.faceWeight) || value.faceWeight < 0 || value.faceWeight > 1))) return null;
    const pose = normalizeVMCFrame(value);
    if (!pose || new Set(pose.bones.map(([name]) => name)).size !== pose.bones.length
        || new Set(pose.expressions.map(([name]) => name)).size !== pose.expressions.length) return null;
    const hips = value.hips;
    if (hips !== null && hips !== undefined && (!Array.isArray(hips) || hips.length !== 3
        || hips.some(n => !Number.isFinite(n) || Math.abs(n) > 2))) return null;
    let emote;
    if (value.emote !== undefined) {
        if (value.emote?.type === 'custom') emote = { type: 'custom' };
        else if (value.emote?.type === 'builtin') {
            const entry = BUILTIN_EMOTES.find(item => item.id === value.emote.id);
            if (!entry || !Number.isFinite(value.emote.time) || value.emote.time < 0 || value.emote.time > entry.duration) return null;
            emote = { type: 'builtin', id: entry.id, time: value.emote.time,
                parameters: normalizeEmoteParameters(entry.id, value.emote.parameters) };
        } else return null;
    }
    return { ...pose, id: value.id, label: value.label, weight: value.weight, faceWeight: value.faceWeight ?? 1,
        body: value.body === 'full' ? 'full' : 'upper', hips: hips ? [...hips] : null,
        ...(emote ? { emote } : {}) };
}

export function normalizeAvatarPhysics(value = {}) {
    const number = (key, max) => Number.isFinite(value?.[key])
        ? Math.round(Math.max(0, Math.min(max, value[key])) * 100) / 100 : 1;
    return { enabled: value?.enabled !== false, collisions: value?.collisions !== false,
        stiffness: number('stiffness', 3), gravity: number('gravity', 3), damping: number('damping', 2) };
}
