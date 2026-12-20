// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { AVATAR_LIMITS_SETTING, AVATAR_LIMIT_DEFAULTS, AVATAR_LIMIT_MAX,
    AVATAR_QUALITY_PRESETS, avatarQualityPreset, normalizeAvatarLimits } from '../../../../shared/avatar-limits.js';

export function createAvatarLimitSettings(grid) {
    const section = document.createElement('section');
    section.className = 'file-data-section';
    const heading = document.createElement('h3'); heading.textContent = 'VRM avatar quality';
    const hint = document.createElement('p');
    hint.textContent = 'Choose resource limits separately for your avatar and other people’s avatars. Presets apply immediately. Medium is the default for others and supports standard VRoid avatars. High allows more complex avatars. Avatars above the limit use their lighter fallback or identity disc; meshes are not simplified.';
    section.append(heading, hint);
    const inputs = {}, presets = {};
    const controls = [];
    let disposed = false, busy = false, ready = false;
    const definitions = [['bytes', 'File size (MiB)', 1024 * 1024],
        ['elements', 'Geometry elements (including morph targets)', 1],
        ['textureDimension', 'Maximum texture edge (px)', 1],
        ['texturePixels', 'Total texture pixels (Mi pixels)', 1024 * 1024],
        ['rigScale', 'Rig complexity multiplier', 1]];
    const status = document.createElement('p'); status.setAttribute('role', 'status');
    const setEnabled = () => { for (const control of controls) control.disabled = disposed || !ready || busy; };
    const rawScope = scope => Object.fromEntries(definitions.map(([key, , unit]) =>
        [key, Number(inputs[scope][key].value) * unit]));
    const markPreset = scope => {
        const id = avatarQualityPreset(rawScope(scope), scope === 'own');
        for (const [key, button] of Object.entries(presets[scope])) {
            button.setAttribute('aria-pressed', String(key === id));
            button.classList.toggle('primary', key === id);
        }
    };
    const paintScope = (scope, value) => {
        const limits = normalizeAvatarLimits(value, scope === 'own');
        for (const [key, , unit] of definitions) inputs[scope][key].value = String(limits[key] / unit);
        markPreset(scope);
    };
    const paint = value => { for (const scope of ['own', 'remote']) paintScope(scope, value?.[scope]); };
    const persist = async patch => {
        if (disposed || busy || !ready) return;
        busy = true; setEnabled();
        try {
            // Resolve live and merge untouched scopes from storage. A preset for
            // your avatar must never reset other people's saved resource limits.
            const storage = grid.modules.get('core.storage')?.api;
            if (!storage?.setUserSetting) throw new Error('Settings storage unavailable');
            const settings = await storage.getUserSettings();
            if (disposed) return;
            const value = { ...settings?.[AVATAR_LIMITS_SETTING], ...patch };
            if (await storage.setUserSetting(AVATAR_LIMITS_SETTING, value) === false) throw new Error('Avatar limits could not be saved');
            if (disposed) return;
            grid.modules.emit('settings:changed', { key: AVATAR_LIMITS_SETTING, value });
            for (const [scope, limits] of Object.entries(patch)) paintScope(scope, limits);
            status.textContent = 'Avatar limits saved. Avatars are being refreshed.';
        } catch (error) { if (!disposed) status.textContent = error.message; }
        finally { busy = false; if (!disposed) setEnabled(); }
    };
    for (const [scope, title] of [['own', 'Your avatar'], ['remote', 'Other people’s avatars']]) {
        const label = document.createElement('h4'); label.textContent = title; section.append(label);
        inputs[scope] = {}; presets[scope] = {};
        const buttons = document.createElement('div'); buttons.className = 'file-data-actions';
        buttons.setAttribute('role', 'group'); buttons.setAttribute('aria-label', `${title}: quality`);
        for (const [id, limits] of Object.entries(AVATAR_QUALITY_PRESETS)) {
            const button = document.createElement('button'); button.type = 'button'; button.className = 'file-data-btn';
            button.textContent = id[0].toUpperCase() + id.slice(1);
            button.setAttribute('aria-label', `${title}: ${button.textContent}`);
            button.title = `${limits.bytes / (1024 * 1024)} MiB, ${(limits.elements / 1_000_000)} million geometry elements, ${limits.textureDimension}px textures`;
            button.disabled = true; controls.push(button); presets[scope][id] = button;
            button.addEventListener('click', () => persist({ [scope]: limits }));
            buttons.append(button);
        }
        section.append(buttons);
        const advanced = document.createElement('details');
        const summary = document.createElement('summary'); summary.textContent = 'Advanced limits'; advanced.append(summary);
        for (const [key, name, unit] of definitions) {
            const row = document.createElement('label'); row.className = 'file-data-field';
            const text = document.createElement('span'); text.textContent = name;
            const input = document.createElement('input'); input.type = 'number'; input.className = 'file-data-input';
            input.min = '0'; input.max = String(AVATAR_LIMIT_MAX[key] / unit); input.step = key === 'texturePixels' ? 'any' : '1';
            input.setAttribute('aria-label', `${title}: ${name}`);
            input.value = String(AVATAR_LIMIT_DEFAULTS[scope][key] / unit);
            input.disabled = true; controls.push(input);
            input.addEventListener('keydown', event => event.stopPropagation());
            input.addEventListener('input', () => { markPreset(scope); status.textContent = 'Choose Save avatar limits to apply custom values.'; });
            inputs[scope][key] = input;
            row.append(text, input); advanced.append(row);
        }
        section.append(advanced);
    }
    const save = document.createElement('button'); save.type = 'button'; save.className = 'file-data-btn'; save.textContent = 'Save avatar limits'; save.disabled = true; controls.push(save);
    save.addEventListener('click', () => {
        const value = {};
        for (const scope of ['own', 'remote']) {
            for (const input of Object.values(inputs[scope])) {
                if (!input.value.trim() || !input.checkValidity()) {
                    input.closest('details').open = true; input.reportValidity(); return;
                }
            }
            value[scope] = normalizeAvatarLimits(rawScope(scope), scope === 'own');
        }
        void persist(value);
    });
    const restore = document.createElement('button'); restore.type = 'button'; restore.className = 'file-data-btn'; restore.textContent = 'Restore avatar defaults'; restore.disabled = true; controls.push(restore);
    restore.addEventListener('click', () => { paint(AVATAR_LIMIT_DEFAULTS); status.textContent = 'Defaults filled in. Save avatar limits to apply them.'; });
    const actions = document.createElement('div'); actions.className = 'file-data-actions'; actions.append(save, restore);
    section.append(actions, status);
    section._ready = (async () => {
        try {
            const storage = grid.modules.get('core.storage')?.api;
            if (!storage?.getUserSettings || !storage?.setUserSetting) throw new Error('Settings storage unavailable');
            const settings = await storage.getUserSettings();
            if (disposed) return;
            paint(settings?.[AVATAR_LIMITS_SETTING]); ready = true; setEnabled();
        } catch (error) { if (!disposed) status.textContent = error.message; }
    })();
    section._dispose = () => { disposed = true; setEnabled(); };
    return section;
}
