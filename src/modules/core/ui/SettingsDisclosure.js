// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/** Native, keyboard-accessible disclosure with profile-local open state. */
export function createSettingsDisclosure(grid, key, title, { open = false } = {}) {
    const section = document.createElement('details');
    section.className = 'cyb-section cyb-settings-disclosure';
    let saved;
    try { saved = grid?.storage?.get?.('avatarSectionOpen'); } catch { /* default */ }
    section.open = typeof saved?.[key] === 'boolean' ? saved[key] : open;
    const summary = document.createElement('summary');
    summary.textContent = title;
    summary.style.cssText = 'cursor:pointer;font-weight:600;padding:10px 0';
    const body = document.createElement('div');
    body.style.cssText = 'display:flex;flex-direction:column;gap:10px;padding:4px 0 12px';
    section.append(summary, body);
    section.addEventListener('toggle', () => {
        if (!section.isConnected) return;
        try {
            grid?.storage?.set?.('avatarSectionOpen', { ...grid.storage.get('avatarSectionOpen'), [key]: section.open });
        } catch { /* Disclosure remains usable when preference storage is unavailable. */ }
    });
    return { section, body };
}
