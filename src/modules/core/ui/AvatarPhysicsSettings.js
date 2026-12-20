// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { normalizeAvatarPhysics } from '../../../../shared/avatar-emotes.js';
import { createSettingsDisclosure } from './SettingsDisclosure.js';

export function renderAvatarPhysicsSettings(pane, grid) {
    const { section, body } = createSettingsDisclosure(grid, 'avatarPhysics', 'Hair & spring physics');
    const api = () => grid.modules.get('core.presence')?.api;
    const hint = document.createElement('p'); hint.className = 'cyb-hint'; hint.style.margin = '0';
    hint.textContent = 'Tune this avatar’s authored springs (hair, clothing and accessories). Multipliers preserve differences between bones. Saved separately for each VRM.';
    const status = document.createElement('p'); status.className = 'cyb-hint'; status.setAttribute('role', 'status'); status.style.margin = '0';
    const inputs = new Map();
    const resetButtons = [];
    const refresh = () => {
        const value = api()?.getAvatarPhysicsSettings?.() || normalizeAvatarPhysics();
        const runtime = api()?.getAvatarPhysicsStatus?.();
        for (const [key, input] of inputs) {
            input.disabled = !runtime?.joints;
            if (input.type === 'checkbox') input.checked = value[key]; else input.value = String(value[key]);
        }
        for (const reset of resetButtons) reset.disabled = !runtime?.joints;
        status.textContent = runtime ? `${runtime.joints} spring joints · ${runtime.colliders} colliders${runtime.joints ? '' : ' · This VRM has no spring bones.'}` : 'Select a loaded VRM to tune its physics.';
    };
    body.append(hint);
    for (const [key, label, max] of [['enabled', 'Enable spring physics'], ['collisions', 'Use avatar colliders'],
        ['stiffness', 'Stiffness ×', 3], ['damping', 'Damping ×', 2], ['gravity', 'Gravity ×', 3]]) {
        const row = document.createElement('label'); row.textContent = label + ' ';
        const input = document.createElement('input'); input.setAttribute('aria-label', label);
        input.type = max ? 'number' : 'checkbox';
        if (max) { input.min = '0'; input.max = String(max); input.step = '0.1'; input.className = 'cyb-input'; input.style.cssText = 'width:85px;font-size:16px'; }
        inputs.set(key, input); row.append(input); body.append(row);
        input.addEventListener('change', () => {
            try {
                if (max && (!input.value.trim() || !Number.isFinite(Number(input.value)))) { refresh(); return; }
                api()?.setAvatarPhysicsSettings?.({ [key]: max ? Number(input.value) : input.checked }); refresh();
            } catch (error) { status.textContent = error.message; }
        });
        if (max) {
            const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'cyb-btn'; reset.textContent = 'Reset';
            reset.setAttribute('aria-label', 'Reset ' + key + ' multiplier'); reset.style.marginLeft = '8px';
            reset.addEventListener('click', () => {
                try { api()?.setAvatarPhysicsSettings?.({ [key]: normalizeAvatarPhysics()[key] }); refresh(); }
                catch (error) { status.textContent = error.message; }
            });
            row.append(reset); resetButtons.push(reset);
        }
    }
    const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'cyb-btn'; reset.textContent = 'Reset to avatar defaults';
    reset.addEventListener('click', () => {
        try { api()?.setAvatarPhysicsSettings?.(normalizeAvatarPhysics()); api()?.resetAvatarPhysics?.(); refresh(); }
        catch (error) { status.textContent = error.message; }
    });
    section.addEventListener('toggle', () => { if (section.open) refresh(); });
    body.append(reset, status); pane.append(section); refresh(); return { refresh };
}
