import { AVATAR_LIMITS_SETTING, AVATAR_LIMIT_DEFAULTS, AVATAR_LIMIT_MAX,
    normalizeAvatarLimits } from '../../../../shared/avatar-limits.js';

export function createAvatarLimitSettings(grid) {
    const section = document.createElement('section');
    section.className = 'file-data-section';
    const heading = document.createElement('h3'); heading.textContent = 'VRM avatar resources';
    const hint = document.createElement('p');
    hint.textContent = 'These limits apply to player avatars separately from in-world models. Peers above your limits keep their identity disk. Set file size to 0 to disable VRMs. Higher budgets use more CPU and GPU memory.';
    section.append(heading, hint);
    const inputs = {};
    let disposed = false;
    const definitions = [['bytes', 'File size (MiB)', 1024 * 1024],
        ['elements', 'Geometry elements (including morph targets)', 1],
        ['textureDimension', 'Maximum texture edge (px)', 1],
        ['texturePixels', 'Total texture pixels (Mi pixels)', 1024 * 1024],
        ['rigScale', 'Rig complexity multiplier', 1]];
    for (const [scope, title] of [['own', 'Your avatar'], ['remote', 'Other people’s avatars']]) {
        const label = document.createElement('h4'); label.textContent = title; section.append(label);
        inputs[scope] = {};
        for (const [key, name, unit] of definitions) {
            const row = document.createElement('label'); row.className = 'file-data-field';
            const text = document.createElement('span'); text.textContent = name;
            const input = document.createElement('input'); input.type = 'number'; input.className = 'file-data-input';
            input.min = '0'; input.max = String(AVATAR_LIMIT_MAX[key] / unit); input.step = key === 'texturePixels' ? '0.1' : '1';
            input.setAttribute('aria-label', `${title}: ${name}`);
            input.value = String(AVATAR_LIMIT_DEFAULTS[scope][key] / unit);
            input.disabled = true;
            input.addEventListener('keydown', event => event.stopPropagation());
            inputs[scope][key] = input;
            row.append(text, input); section.append(row);
        }
    }
    const status = document.createElement('p'); status.setAttribute('role', 'status');
    const save = document.createElement('button'); save.className = 'file-data-btn'; save.textContent = 'Save avatar limits'; save.disabled = true;
    const paint = value => {
        for (const scope of ['own', 'remote']) {
            const limits = normalizeAvatarLimits(value?.[scope], scope === 'own');
            for (const [key, , unit] of definitions) inputs[scope][key].value = String(limits[key] / unit);
        }
    };
    const restore = document.createElement('button'); restore.className = 'file-data-btn'; restore.textContent = 'Restore avatar defaults';
    restore.addEventListener('click', () => { paint(AVATAR_LIMIT_DEFAULTS); status.textContent = 'Defaults filled in. Save avatar limits to apply them.'; });
    save.addEventListener('click', async () => {
        const value = {};
        for (const scope of ['own', 'remote']) {
            const raw = {};
            for (const [key, , unit] of definitions) {
                const input = inputs[scope][key];
                if (!input.value.trim() || !input.checkValidity()) { input.reportValidity(); return; }
                raw[key] = Number(input.value) * unit;
            }
            value[scope] = normalizeAvatarLimits(raw, scope === 'own');
        }
        save.disabled = true;
        try {
            const storage = grid.modules.get('core.storage')?.api;
            if (!storage?.setUserSetting) throw new Error('Settings storage unavailable');
            if (await storage.setUserSetting(AVATAR_LIMITS_SETTING, value) === false) throw new Error('Avatar limits could not be saved');
            if (disposed) return;
            grid.modules.emit('settings:changed', { key: AVATAR_LIMITS_SETTING, value });
            paint(value); status.textContent = 'Avatar limits saved. Avatars are being refreshed.';
        } catch (error) { if (!disposed) status.textContent = error.message; }
        finally { if (!disposed) save.disabled = false; }
    });
    section.append(save, restore, status);
    void (async () => {
        try {
            const settings = await grid.modules.get('core.storage')?.api?.getUserSettings?.();
            if (disposed) return;
            paint(settings?.[AVATAR_LIMITS_SETTING]);
            for (const scope of Object.values(inputs)) for (const input of Object.values(scope)) input.disabled = false;
            save.disabled = false;
        } catch (error) { if (!disposed) status.textContent = error.message; }
    })();
    section._dispose = () => { disposed = true; };
    return section;
}
