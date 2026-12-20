// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * The device's sound preferences: what you hear, and how you talk.
 *
 * Settings → Hardware → Sound writes these keys through core.storage; core.audio and
 * core.voice read them back. They live here rather than beside the pane that
 * edits them because both of those modules need the keys and the normalizing,
 * and neither should have to import a DOM builder to get them.
 *
 * Levels are stored as 0..1 scalars, never percentages: the UI is the only
 * place a percentage exists. The two category levels are always multiplied by
 * the master level before anything is applied, so a stored category level is
 * meaningful on its own and master stays the one control that silences
 * everything.
 */

export const MASTER_VOLUME_SETTING = 'masterVolume';
export const MEDIA_VOLUME_SETTING = 'mediaVolume';
export const VOICE_VOLUME_SETTING = 'voiceVolume';
export const AUDIO_INPUT_DEVICE_SETTING = 'audioInputDeviceId';
export const AUDIO_OUTPUT_DEVICE_SETTING = 'audioOutputDeviceId';
export const VOICE_TRANSMIT_MODE_SETTING = 'voiceTransmitMode';

/**
 * The keybind action that opens the microphone while it is held. It has no
 * default key on purpose — a push-to-talk key that arrives pre-bound would
 * take a key away from whatever the user already put there, and the mode it
 * serves is off by default anyway. Settings → Keybinds still lists it, because
 * core.voice registers the action itself.
 */
export const PUSH_TO_TALK_ACTION = 'pushToTalk';

export const VOICE_ACTIVITY_MODE = 'voice-activity';
export const PUSH_TO_TALK_MODE = 'push-to-talk';
export const VOICE_TRANSMIT_MODES = Object.freeze([VOICE_ACTIVITY_MODE, PUSH_TO_TALK_MODE]);

export const DEFAULT_SOUND_PREFERENCES = Object.freeze({
    [MASTER_VOLUME_SETTING]: 1,
    [MEDIA_VOLUME_SETTING]: 1,
    [VOICE_VOLUME_SETTING]: 1,
    [AUDIO_INPUT_DEVICE_SETTING]: '',
    [AUDIO_OUTPUT_DEVICE_SETTING]: '',
    [VOICE_TRANSMIT_MODE_SETTING]: VOICE_ACTIVITY_MODE
});

export const SOUND_SETTING_KEYS = Object.freeze(Object.keys(DEFAULT_SOUND_PREFERENCES));

export function isSoundSetting(key) {
    return SOUND_SETTING_KEYS.includes(key);
}

/** Clamp a stored or typed level into 0..1, falling back when it is nonsense. */
export function normalizeVolume(value, fallback = 1) {
    const level = Number(value);
    if (Number.isFinite(level)) return Math.min(1, Math.max(0, level));
    const backup = Number(fallback);
    return Number.isFinite(backup) ? Math.min(1, Math.max(0, backup)) : 1;
}

export function normalizeTransmitMode(value) {
    return VOICE_TRANSMIT_MODES.includes(value) ? value : VOICE_ACTIVITY_MODE;
}

/**
 * Device ids are opaque strings the browser mints per origin, and an empty one
 * means "whatever the system picked". Anything that is not a plausible id is
 * read as the system default rather than passed to getUserMedia, which would
 * throw OverconstrainedError and leave the user with no microphone at all.
 */
export function normalizeDeviceId(value) {
    if (typeof value !== 'string') return '';
    const id = value.trim();
    return id.length > 0 && id.length <= 256 ? id : '';
}

/** The full preference set, normalized, from a raw user-settings object. */
export function readSoundPreferences(settings = {}) {
    const source = settings && typeof settings === 'object' ? settings : {};
    return Object.freeze({
        [MASTER_VOLUME_SETTING]: normalizeVolume(source[MASTER_VOLUME_SETTING], 1),
        [MEDIA_VOLUME_SETTING]: normalizeVolume(source[MEDIA_VOLUME_SETTING], 1),
        [VOICE_VOLUME_SETTING]: normalizeVolume(source[VOICE_VOLUME_SETTING], 1),
        [AUDIO_INPUT_DEVICE_SETTING]: normalizeDeviceId(source[AUDIO_INPUT_DEVICE_SETTING]),
        [AUDIO_OUTPUT_DEVICE_SETTING]: normalizeDeviceId(source[AUDIO_OUTPUT_DEVICE_SETTING]),
        [VOICE_TRANSMIT_MODE_SETTING]: normalizeTransmitMode(source[VOICE_TRANSMIT_MODE_SETTING])
    });
}

/** What everything except voice chat is actually played at. */
export function mediaOutputLevel(preferences = {}) {
    return normalizeVolume(preferences[MASTER_VOLUME_SETTING], 1)
        * normalizeVolume(preferences[MEDIA_VOLUME_SETTING], 1);
}

/** What other people's voices are actually played at. */
export function voiceOutputLevel(preferences = {}) {
    return normalizeVolume(preferences[MASTER_VOLUME_SETTING], 1)
        * normalizeVolume(preferences[VOICE_VOLUME_SETTING], 1);
}
