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
    const presetLabel = document.createElement('label'); presetLabel.textContent = 'Tracking preset ';
    const preset = document.createElement('select'); preset.className = 'cyb-input'; preset.setAttribute('aria-label', 'Tracking preset');
    for (const [key, value] of Object.entries(AVATAR_TRACKING_PRESETS)) {
        const option = document.createElement('option'); option.value = key; option.textContent = value.label; preset.append(option);
    }
    const custom = document.createElement('option'); custom.value = 'custom'; custom.textContent = 'Custom'; custom.disabled = true; preset.append(custom);
    preset.addEventListener('change', () => commit({ ...avatarTrackingPreset(preset.value), enabled: settings.enabled, footPlanting: settings.footPlanting, strength: settings.strength, smoothing: settings.smoothing }));
    presetLabel.append(preset); section.append(presetLabel);
    const regions = document.createElement('div'); regions.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px';
    for (const [key, label] of AVATAR_TRACKING_GROUPS) regions.append(checkbox(key, `Track ${label.toLowerCase()}`));
    section.append(regions);
    section.append(checkbox('footPlanting', 'Foot planting IK'));
    const plantingHint = document.createElement('p'); plantingHint.className = 'cyb-hint'; plantingHint.style.margin = '0';
    plantingHint.textContent = 'Hold each supporting foot on the ground while Grid animates the hips and legs. Releases for jumps, flight and full-body tracking. Turn hip and leg tracking off to use it.';
    section.append(plantingHint);
    const ranges = [];
    for (const [key, text, max, scale, suffix] of [['strength', 'Tracking strength', 100, 100, '%'], ['smoothing', 'Tracking smoothing', 300, 1000, ' ms']]) {
        const label = document.createElement('label'); label.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap';
        const caption = document.createElement('span'); caption.textContent = text;
        const input = document.createElement('input'); input.type = 'range'; input.min = '0'; input.max = String(max); input.step = key === 'smoothing' ? '10' : '1';
        input.style.cssText = 'flex:1;min-width:100px'; input.setAttribute('aria-label', text);
        const output = document.createElement('span'); output.style.minWidth = '48px';
        input.addEventListener('input', () => { output.textContent = `${input.value}${suffix}`; });
        input.addEventListener('change', () => commit({ [key]: Number(input.value) / scale }));
        inputs.set(key, input); ranges.push({ input, output, key, scale, suffix });
        label.append(caption, input, output); section.append(label);
    }
    const smoothingHint = document.createElement('p'); smoothingHint.className = 'cyb-hint'; smoothingHint.style.margin = '0';
    smoothingHint.textContent = 'Strength blends tracking over animation. Higher smoothing reduces jitter and adds delay; 0 ms responds immediately. Manual bone edits still apply after tracking.';
    section.append(smoothingHint, error);
    function refresh() {
        const available = typeof api()?.getTrackingSettings === 'function' && typeof api()?.setTrackingSettings === 'function';
        if (available) settings = normalizeAvatarTracking(api().getTrackingSettings());
        for (const [key, input] of inputs) {
            input.disabled = !available;
            if (input.type === 'checkbox') input.checked = settings[key];
        }
        preset.disabled = !available;
        preset.value = Object.keys(AVATAR_TRACKING_PRESETS).find(key => {
            const candidate = avatarTrackingPreset(key);
            return AVATAR_TRACKING_GROUPS.every(([group]) => settings[group] === candidate[group]);
        }) || 'custom';
        for (const { input, output, key, scale, suffix } of ranges) {
            if (document.activeElement !== input) input.value = String(Math.round(settings[key] * scale));
            output.textContent = `${input.value}${suffix}`;
        }
        error.hidden = !error.textContent;
    }
    refresh();
    return { section: disclosure.section, refresh };
}
