import { normalizeAvatarModel } from '../../../../shared/avatar-model.js';
import { setGridIcon } from './icons/GridIcon.js';
import { acquireAvatarModel } from '../presence/AvatarModel.js';

export function renderAvatarModelSettings(pane, grid, profile, commit, { controlsPane = null } = {}) {
    let selection = normalizeAvatarModel(profile?.avatarModel);
    let operation = 0;
    const section = document.createElement('section');
    section.className = 'cyb-section';
    section.style.cssText = 'display:flex;flex-direction:column;gap:10px;margin-bottom:18px';
    const title = document.createElement('h3'); title.textContent = 'Player avatar'; title.style.margin = '0';
    const status = document.createElement('p'); status.className = 'cyb-hint'; status.style.margin = '0'; status.setAttribute('role', 'status');
    const picker = document.createElement('div'); picker.className = 'cyb-avatar-picker';
    picker.style.cssText = 'display:flex;flex-direction:column;gap:4px';
    const trigger = document.createElement('button'); trigger.type = 'button'; trigger.className = 'cyb-input';
    trigger.style.cssText = 'display:flex;align-items:center;justify-content:space-between;text-align:left;cursor:pointer;width:100%';
    trigger.setAttribute('aria-label', 'Avatar from inventory'); trigger.setAttribute('aria-haspopup', 'menu'); trigger.setAttribute('aria-expanded', 'false');
    const menu = document.createElement('div'); menu.className = 'cyb-avatar-picker-menu'; menu.hidden = true;
    menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', 'Available avatars');
    menu.style.cssText = 'max-height:240px;overflow:auto;border:1px solid #454552;border-radius:8px;padding:4px;background:#181820';
    picker.append(trigger, menu);
    const records = [];
    const visit = (items, path = []) => {
        for (const meta of items || []) {
            if (meta.isDirectory) visit(meta.children, [...path, meta.cid]);
            else if (/\.vrm$/i.test(meta.name || '')) records.push({ meta, path });
        }
    };
    visit(grid.modules.get('core.inventory')?.api?.getItems?.());
    const closeMenu = () => { menu.hidden = true; trigger.setAttribute('aria-expanded', 'false'); };
    const save = next => { selection = normalizeAvatarModel(next); commit({ avatarModel: selection }); syncOrigin(); rebuildPicker(); };
    const rebuildPicker = () => {
        rebuildFallback();
        trigger.textContent = `${selection.kind === 'vrm' ? selection.name : 'Identity Disk'} ▾`;
        menu.innerHTML = '';
        const entries = [{ disc: true }, ...records];
        if (selection.kind === 'vrm' && !records.some(record => record.meta.hash === selection.hash)) entries.push({ meta: selection, path: [] });
        for (const entry of entries) {
            const row = document.createElement('div'); row.style.cssText = 'display:flex;align-items:center;gap:4px';
            const choice = document.createElement('button'); choice.type = 'button'; choice.className = 'cyb-btn';
            choice.style.cssText = 'flex:1;min-width:0;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
            choice.textContent = entry.disc ? 'Identity Disk' : entry.meta.name;
            choice.setAttribute('role', 'menuitemradio'); choice.setAttribute('aria-checked', String(entry.disc ? selection.kind !== 'vrm' : selection.hash === entry.meta.hash));
            choice.addEventListener('click', () => { closeMenu(); trigger.focus(); void chooseAvatar(entry); });
            row.append(choice);
            if (!entry.disc) {
                const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'cyb-btn cyb-avatar-delete';
                remove.style.cssText = 'flex:none;width:32px;height:32px;padding:6px;color:#f87171';
                remove.setAttribute('role', 'menuitem'); remove.setAttribute('aria-label', `Delete ${entry.meta.name}`); remove.title = `Delete ${entry.meta.name}`;
                setGridIcon(remove, 'close', { size: 16 });
                remove.addEventListener('click', async () => {
                    ++operation; remove.disabled = true;
                    try {
                        const deleted = await grid.modules.get('core.inventory')?.api?.deleteAvatar?.({ cid: entry.meta.cid, path: entry.path, hash: entry.meta.hash });
                        if (!section.isConnected) return;
                        if (!deleted) { remove.disabled = false; return; }
                        const index = records.indexOf(entry); if (index >= 0) records.splice(index, 1);
                        if (selection.hash === entry.meta.hash) selection = normalizeAvatarModel({ ...selection, kind: 'disc' });
                        if (selection.fallback?.hash === entry.meta.hash) selection = normalizeAvatarModel({ ...selection, fallback: null });
                        syncOrigin(); rebuildPicker(); trigger.focus();
                        status.textContent = `Deleted ${entry.meta.name}`;
                    } catch (error) { if (section.isConnected) { status.textContent = error.message; remove.disabled = false; } }
                });
                row.append(remove);
            }
            menu.append(row);
        }
    };
    trigger.addEventListener('click', () => { menu.hidden = !menu.hidden; trigger.setAttribute('aria-expanded', String(!menu.hidden)); });
    trigger.addEventListener('keydown', event => {
        if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
        event.preventDefault(); menu.hidden = false; trigger.setAttribute('aria-expanded', 'true');
        const items = menu.querySelectorAll('button'); items[event.key === 'ArrowDown' ? 0 : items.length - 1]?.focus();
    });
    menu.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); closeMenu(); trigger.focus(); return; }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); const items = [...menu.querySelectorAll('button')].filter(item => !item.disabled);
        const index = items.indexOf(document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
        items[next]?.focus();
    });
    picker.addEventListener('focusout', event => {
        // During a focus transition activeElement can briefly be the body.
        // Trust the destination so the menu does not vanish before its click.
        if (event.relatedTarget && picker.contains(event.relatedTarget)) return;
        queueMicrotask(() => { if (!picker.contains(document.activeElement)) closeMenu(); });
    });
    const use = async (meta, blob, importing = false) => {
        const token = ++operation;
        status.textContent = 'Validating avatar…';
        let lease;
        try {
            const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
            const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
            const next = normalizeAvatarModel({ ...selection, ...meta, kind: 'vrm', hash: meta.hash || hash, size: blob.size });
            lease = await acquireAvatarModel(grid, next, blob, { own: true });
            if (token !== operation || !section.isConnected) return;
            if (importing) {
                meta = await grid.modules.get('core.inventory')?.api?.addFile?.(blob);
                if (!meta?.hash) throw new Error('Could not save avatar to inventory');
            }
            if (token !== operation || !section.isConnected) return;
            save({ ...next, hash: meta.hash, name: meta.name });
            status.textContent = `Selected ${selection.name}`;
            if (importing) { records.push({ meta, path: [] }); rebuildPicker(); }

        } catch (error) {
            if (token === operation && section.isConnected) status.textContent = error.message;
        } finally { lease?.release(); }
    };
    const chooseAvatar = async record => {
        if (record.disc) { ++operation; save({ ...selection, kind: 'disc' }); status.textContent = 'Identity Disk selected'; return; }
        if (!record.meta.cid) return;
        const token = ++operation;
        try {
            const [file] = await grid.modules.get('core.inventory')?.api?.readFiles?.([{ cid: record.meta.cid, path: record.path }]) || [];
            if (token !== operation || !section.isConnected) return;
            if (!file) throw new Error('Inventory avatar bytes unavailable');
            await use(file.meta, file.blob);
        } catch (error) { if (token === operation && section.isConnected) status.textContent = error.message; }
    };
    const input = document.createElement('input'); input.type = 'file'; input.accept = '.vrm';
    input.setAttribute('aria-label', 'Import VRM avatar');
    input.style.display = 'none';
    const importButton = document.createElement('button'); importButton.type = 'button';
    importButton.className = 'cyb-btn'; importButton.textContent = 'Import VRM avatar…';
    importButton.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
        const file = input.files?.[0];
        if (file) void use({ name: file.name }, file, true);
        input.value = '';
    });
    const heightLabel = document.createElement('label'); heightLabel.textContent = 'Avatar height (m) ';
    const height = document.createElement('input'); height.className = 'cyb-input'; height.style.width = '80px'; height.type = 'number'; height.min = '0.8'; height.max = '2.4'; height.step = '0.1'; height.value = String(selection.height);
    height.addEventListener('change', () => { ++operation; save({ ...selection, height: Number(height.value) }); height.value = String(selection.height); });
    heightLabel.append(height);
    const animationLabel = document.createElement('label');
    const animation = document.createElement('input'); animation.type = 'checkbox'; animation.checked = selection.animate;
    animation.addEventListener('change', () => { ++operation; save({ ...selection, animate: animation.checked }); });
    const animationText = document.createElement('span'); animationText.textContent = ' Animate walking, running and jumping';
    animationLabel.append(animation, animationText);
    section.append(title, picker, importButton, input, status);
    const controls = document.createElement('section');
    controls.className = 'cyb-section';
    controls.style.cssText = 'display:flex;flex-direction:column;gap:10px';
    const fallbackLabel = document.createElement('label'); fallbackLabel.textContent = 'Fallback VRM avatar';
    const fallback = document.createElement('select'); fallback.className = 'cyb-input';
    fallback.setAttribute('aria-label', 'Fallback VRM avatar');
    const fallbackHint = document.createElement('p'); fallbackHint.className = 'cyb-hint'; fallbackHint.style.margin = '0';
    fallbackHint.textContent = 'Choose a lighter avatar from your inventory. Used when the primary VRM exceeds the viewer’s limits or cannot load. If neither works, the identity disc is shown. Share both files so peers can download them.';
    const rebuildFallback = () => {
        fallback.innerHTML = '';
        const none = document.createElement('option'); none.value = ''; none.textContent = 'Identity disc (no fallback VRM)'; fallback.append(none);
        const seen = new Set([selection.hash]);
        const entries = [...records.map(record => record.meta), selection.fallback].filter(Boolean);
        for (const meta of entries) {
            if (seen.has(meta.hash)) continue;
            seen.add(meta.hash);
            const option = document.createElement('option'); option.value = meta.hash;
            option.textContent = `${meta.name} (${(meta.size / (1024 * 1024)).toFixed(1)} MiB)`;
            fallback.append(option);
        }
        fallback.value = selection.fallback?.hash || '';
    };
    fallback.addEventListener('change', async () => {
        const hash = fallback.value;
        const token = ++operation;
        if (!hash) { save({ ...selection, fallback: null }); status.textContent = 'Identity disc fallback selected'; return; }
        const record = records.find(item => item.meta.hash === hash);
        if (!record) { rebuildFallback(); return; }
        status.textContent = 'Validating fallback avatar…';
        let lease;
        try {
            const [file] = await grid.modules.get('core.inventory')?.api?.readFiles?.([{ cid: record.meta.cid, path: record.path }]) || [];
            if (token !== operation || !section.isConnected) return;
            if (!file) throw new Error('Inventory avatar bytes unavailable');
            const next = normalizeAvatarModel({ ...file.meta, kind: 'vrm', height: selection.height, animate: selection.animate });
            lease = await acquireAvatarModel(grid, next, file.blob, { own: true });
            if (token !== operation || !section.isConnected) return;
            save({ ...selection, fallback: next });
            status.textContent = `Fallback selected: ${next.name}`;
        } catch (error) {
            if (token === operation && section.isConnected) { status.textContent = error.message; rebuildFallback(); }
        } finally { lease?.release(); }
    });
    fallbackLabel.append(fallback);
    controls.append(fallbackLabel, fallbackHint, heightLabel, animationLabel);
    const originSection = document.createElement('section');
    originSection.className = 'cyb-section';
    originSection.style.cssText = 'display:flex;flex-direction:column;gap:10px;margin-top:12px';
    const originTitle = document.createElement('h3'); originTitle.textContent = 'Camera orbit origin'; originTitle.style.margin = '0';
    const originHint = document.createElement('p'); originHint.className = 'cyb-hint'; originHint.style.margin = '0';
    originHint.textContent = 'Set the height above this avatar’s feet to orbit around its head. Saved separately for each VRM. This becomes the zero point for camera Y offsets and the first-person eye origin.';
    const originLabel = document.createElement('label'); originLabel.textContent = 'Origin height (m) ';
    const origin = document.createElement('input'); origin.type = 'number'; origin.className = 'cyb-input'; origin.style.width = '100px';
    origin.min = '0'; origin.max = '50'; origin.step = '0.05'; origin.setAttribute('aria-label', 'VRM orbit origin height');
    const capture = document.createElement('button'); capture.type = 'button'; capture.className = 'cyb-btn'; capture.textContent = 'Use current camera height';
    const clearOrigin = document.createElement('button'); clearOrigin.type = 'button'; clearOrigin.className = 'cyb-btn'; clearOrigin.textContent = 'Clear saved origin';
    const originStatus = document.createElement('p'); originStatus.className = 'cyb-hint'; originStatus.style.margin = '0'; originStatus.setAttribute('role', 'status');
    const originApi = () => grid.modules.get('core.scene')?.api;
    const syncOrigin = () => {
        const state = originApi()?.getAvatarOrbitOrigin?.();
        const available = selection.kind === 'vrm' && state?.avatarKey === `vrm:${selection.hash}`
            && typeof originApi()?.setAvatarOrbitOriginHeight === 'function';
        origin.disabled = capture.disabled = !available;
        clearOrigin.disabled = !available || !state.custom;
        origin.value = String(available ? state.height : 0.3);
        originStatus.textContent = available ? (state.custom ? 'Custom origin saved for this VRM.' : 'Adjust camera Y, then capture it, or enter a height manually.') : 'Select a VRM avatar to set its orbit origin.';
    };
    origin.addEventListener('change', () => {
        if (!origin.value.trim() || !Number.isFinite(Number(origin.value))) { syncOrigin(); return; }
        originApi()?.setAvatarOrbitOriginHeight?.(Number(origin.value), { avatarKey: `vrm:${selection.hash}` });
        syncOrigin();
    });
    capture.addEventListener('click', () => {
        const state = originApi()?.getAvatarOrbitOrigin?.();
        if (state?.currentHeight < 0 || state?.currentHeight > 50) {
            originStatus.textContent = 'Set the camera origin between 0 and 50 metres above the avatar’s feet before capturing.';
            return;
        }
        if (state?.avatarKey === `vrm:${selection.hash}`) originApi()?.captureAvatarOrbitOrigin?.({ avatarKey: state.avatarKey });
        syncOrigin();
    });
    clearOrigin.addEventListener('click', () => {
        const result = originApi()?.resetAvatarOrbitOrigin?.({ avatarKey: `vrm:${selection.hash}` });
        syncOrigin();
        if (!result) originStatus.textContent = 'Reduce the camera Y offset before clearing this origin.';
    });
    originLabel.append(origin);
    originSection.append(originTitle, originHint, originLabel, capture, clearOrigin, originStatus);
    controls.append(originSection);
    syncOrigin();
    rebuildPicker();
    (controlsPane || section).append(controls);
    pane.append(section);
}
