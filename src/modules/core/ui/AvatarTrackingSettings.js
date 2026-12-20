// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createSettingsDisclosure } from './SettingsDisclosure.js';
import { AVATAR_TRACKING_GROUPS, AVATAR_TRACKING_PRESETS, avatarTrackingPreset, normalizeAvatarTracking } from '../../../../shared/avatar-tracking.js';

export function createAvatarTrackingSettings(grid) {
    const disclosure = createSettingsDisclosure(grid, 'tracking', 'Tracking & locomotion mix');
    disclosure.section.className += ' cyb-tracking-mix';
    const section = disclosure.body;
    const hint = document.createElement('p'); hint.className = 'cyb-hint'; hint.style.margin = '0';
    hint.textContent = 'Turn off tracking for a region to let Grid animate it. Upper body + locomotion keeps your hips and legs free for walking, running and jumping. These choices save to your profile.';
    const error = document.createElement('p'); error.className = 'cyb-hint'; error.style.cssText = 'margin:0;color:#f87171'; error.setAttribute('role', 'alert');
    const api = () => grid.modules.get('core.presence')?.api;
    let settings = normalizeAvatarTracking();
    const inputs = new Map();
    const commit = patch => {
        try {
            if (!api()?.setTrackingSettings) throw new Error('Presence tracking controls are unavailable.');
            settings = api().setTrackingSettings(patch);
            error.textContent = '';
        } catch (reason) { error.textContent = reason.message; }
        refresh();
    };
    const checkbox = (key, text) => {
        const label = document.createElement('label'); label.style.cssText = 'display:flex;align-items:center;gap:7px';
        const input = document.createElement('input'); input.type = 'checkbox'; input.setAttribute('aria-label', text);
        input.addEventListener('change', () => commit({ [key]: input.checked }));
        const caption = document.createElement('span'); caption.textContent = text;
        label.append(input, caption); inputs.set(key, input);
        return label;
    };
    section.append(hint, checkbox('enabled', 'Apply incoming tracking'));
    section.append(checkbox('share', 'Share tracking with people in this space'));
    const sharingHint = document.createElement('p'); sharingHint.className = 'cyb-hint'; sharingHint.style.margin = '0';
    sharingHint.textContent = 'Share your body pose and facial expressions with people in the same space. Your region, strength and smoothing choices apply. Viewers need a Grid version that supports tracking sharing.';
    section.append(sharingHint);
    const boneLabel = document.createElement('label'); boneLabel.textContent = 'Sender bone poses ';
    const boneSpace = document.createElement('select'); boneSpace.className = 'cyb-input'; boneSpace.setAttribute('aria-label', 'Sender bone poses');
    for (const [value, text] of [['raw', 'Original avatar bones'], ['normalized', 'Normalized humanoid bones']]) {
        const option = document.createElement('option'); option.value = value; option.textContent = text; boneSpace.append(option);
    }
    boneSpace.addEventListener('change', () => commit({ boneSpace: boneSpace.value }));
    boneLabel.append(boneSpace);
    const boneHint = document.createElement('p'); boneHint.className = 'cyb-hint'; boneHint.style.margin = '0';
    boneHint.textContent = 'Match your sender’s output: original bones use the same VRM in both apps. Normalized bones preserve this avatar’s rest pose when the sender uses a humanoid control rig. VRM 0 and VRM 1 axes are handled automatically.';
    const faceHint = document.createElement('p'); faceHint.className = 'cyb-hint'; faceHint.style.margin = '0';
    faceHint.textContent = 'Phone face tracking uses matching custom expressions when available. Otherwise, mouth opening, blinking, smiles and frowns use this avatar’s standard VRM expressions. Other detailed ARKit shapes require a compatible avatar.';
    section.append(boneLabel, boneHint, faceHint);
    const presetLabel = document.createElement('label'); presetLabel.textContent = 'Tracking preset ';
    const preset = document.createElement('select'); preset.className = 'cyb-input'; preset.setAttribute('aria-label', 'Tracking preset');
    for (const [key, value] of Object.entries(AVATAR_TRACKING_PRESETS)) {
        const option = document.createElement('option'); option.value = key; option.textContent = value.label; preset.append(option);
    }
    const custom = document.createElement('option'); custom.value = 'custom'; custom.textContent = 'Custom'; custom.disabled = true; preset.append(custom);
    preset.addEventListener('change', () => {
        const next = avatarTrackingPreset(preset.value);
        commit(Object.fromEntries(AVATAR_TRACKING_GROUPS.map(([key]) => [key, next[key]])));
    });
    presetLabel.append(preset); section.append(presetLabel);
    const regions = document.createElement('div'); regions.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px';
    for (const [key, label] of AVATAR_TRACKING_GROUPS) regions.append(checkbox(key, `Track ${label.toLowerCase()}`));
    section.append(regions);
    section.append(checkbox('footPlanting', 'Foot planting IK'));
    const plantingHint = document.createElement('p'); plantingHint.className = 'cyb-hint'; plantingHint.style.margin = '0';
    plantingHint.textContent = 'Hold each supporting foot on the ground while Grid animates the hips and legs. Releases for jumps, flight and full-body tracking. Turn hip and leg tracking off to use it.';
    section.append(plantingHint);
    const ranges = [];
    for (const [key, text, scale] of [
        ['strength', 'Tracking strength', 100],
        ['faceSmoothing', 'Face smoothing', 100 / 0.3],
        ['smoothing', 'Body tracking smoothing', 100 / 0.3],
        ['locomotionSmoothing', 'Locomotion smoothing', 100]
    ]) {
        const label = document.createElement('label'); label.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap';
        const caption = document.createElement('span'); caption.textContent = text;
        const input = document.createElement('input'); input.type = 'range'; input.min = '0'; input.max = '100'; input.step = '1';
        input.style.cssText = 'flex:1;min-width:100px'; input.setAttribute('aria-label', text);
        const output = document.createElement('span'); output.style.minWidth = '48px';
        const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'cyb-btn'; reset.textContent = 'Reset';
        reset.setAttribute('aria-label', 'Reset ' + text.toLowerCase());
        reset.addEventListener('click', () => commit({ [key]: normalizeAvatarTracking()[key] }));
        input.addEventListener('input', () => commit({ [key]: Number(input.value) / scale }));
        inputs.set(key, input); ranges.push({ input, output, key, scale, reset });
        label.append(caption, input, output, reset); section.append(label);
    }
    const smoothingHint = document.createElement('p'); smoothingHint.className = 'cyb-hint'; smoothingHint.style.margin = '0';
    smoothingHint.textContent = '0% turns smoothing off. Face smooths expressions, eyes and jaw; body smooths tracked joints, including head and neck. Locomotion smooths Grid’s animation transitions and step-speed changes, without delaying movement controls. Higher amounts add softness and delay. Tracking still fades back to animation when its signal ends.';
    const smoothingOff = document.createElement('button'); smoothingOff.type = 'button'; smoothingOff.className = 'cyb-btn'; smoothingOff.textContent = 'Turn off smoothing';
    smoothingOff.addEventListener('click', () => commit({ smoothing: 0, faceSmoothing: 0, locomotionSmoothing: 0 }));
    const resetMix = document.createElement('button'); resetMix.type = 'button'; resetMix.className = 'cyb-btn'; resetMix.textContent = 'Reset mix & smoothing';
    resetMix.title = 'Restore upper-body tracking, foot planting, strength and smoothing defaults. Keep receiver, sender format and sharing choices.';
    resetMix.addEventListener('click', () => {
        const defaults = normalizeAvatarTracking();
        const keys = [...AVATAR_TRACKING_GROUPS.map(([key]) => key), 'footPlanting', 'strength', 'smoothing', 'faceSmoothing', 'locomotionSmoothing'];
        commit(Object.fromEntries(keys.map(key => [key, defaults[key]])));
    });
    section.append(smoothingHint, smoothingOff, resetMix, error);
    function refresh() {
        const available = typeof api()?.getTrackingSettings === 'function' && typeof api()?.setTrackingSettings === 'function';
        if (available) settings = normalizeAvatarTracking(api().getTrackingSettings());
        for (const [key, input] of inputs) {
            input.disabled = !available;
            if (input.type === 'checkbox') input.checked = settings[key];
        }
        preset.disabled = !available;
        boneSpace.disabled = !available;
        boneSpace.value = settings.boneSpace;
        smoothingOff.disabled = !available;
        resetMix.disabled = !available;
        preset.value = Object.keys(AVATAR_TRACKING_PRESETS).find(key => {
            const candidate = avatarTrackingPreset(key);
            return AVATAR_TRACKING_GROUPS.every(([group]) => settings[group] === candidate[group]);
        }) || 'custom';
        for (const { input, output, key, scale, reset } of ranges) {
            reset.disabled = !available;
            if (document.activeElement !== input) input.value = String(Math.round(settings[key] * scale));
            const value = `${input.value}%${key !== 'strength' && Number(input.value) === 0 ? ' · off' : ''}`;
            output.textContent = value;
            input.setAttribute('aria-valuetext', value);
        }
        error.hidden = !error.textContent;
    }
    refresh();
    return { section: disclosure.section, refresh };
}
