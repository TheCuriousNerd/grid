// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createSettingsDisclosure } from './SettingsDisclosure.js';
import { prepareVrmAvatar } from './AvatarImport.js';
import { getAvatarModelHeight, MAX_AVATAR_SCALE, MIN_AVATAR_SCALE, normalizeAvatarModel } from '../../../../shared/avatar-model.js';
import { appendIconLabel, setGridIcon } from './icons/GridIcon.js';
import { acquireAvatarModel } from '../presence/AvatarModel.js';
import { renderAvatarPhysicsSettings } from './AvatarPhysicsSettings.js';
import { hiddenAvatarHashes } from './AvatarPickerState.js';

export function renderAvatarModelSettings(pane, grid, profile, commit, { controlsPane = null } = {}) {
    let selection = normalizeAvatarModel(profile?.avatarModel);
    const defaults = normalizeAvatarModel();
    let operation = 0;
    let physicsPanel = null;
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
    const hidden = hiddenAvatarHashes(grid);
    const visit = (items, path = []) => {
        for (const meta of items || []) {
            if (meta.isDirectory) visit(meta.children, [...path, meta.cid]);
            else if (/\.vrm$/i.test(meta.name || '') && !hidden.has(meta.hash)) records.push({ meta, path });
        }
    };
    visit(grid.modules.get('core.inventory')?.api?.getItems?.());
    const closeMenu = () => { menu.hidden = true; trigger.setAttribute('aria-expanded', 'false'); };
    const save = next => { selection = normalizeAvatarModel(next); commit({ avatarModel: selection }); syncOrigin(); rebuildPicker(); physicsPanel?.refresh(); };
    const rebuildPicker = () => {
        rebuildFallback();
        syncModelControls();
        trigger.innerHTML = '';
        const label = document.createElement('span');
        if (selection.kind === 'vrm') label.textContent = selection.name;
        else appendIconLabel(label, 'identityDisc', 'Identity Disk', { size: 16 });
        const arrow = document.createElement('span'); arrow.textContent = ' ▾'; arrow.setAttribute('aria-hidden', 'true');
        trigger.append(label, arrow);
        menu.innerHTML = '';
        const entries = [{ disc: true }, ...records];
        if (selection.kind === 'vrm' && !records.some(record => record.meta.hash === selection.hash)) entries.push({ meta: selection, path: [] });
        for (const entry of entries) {
            const row = document.createElement('div'); row.style.cssText = 'display:flex;align-items:center;gap:4px';
            const choice = document.createElement('button'); choice.type = 'button'; choice.className = 'cyb-btn';
            choice.style.cssText = 'flex:1;min-width:0;text-align:left;justify-content:flex-start;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
            if (entry.disc) appendIconLabel(choice, 'identityDisc', 'Identity Disk', { size: 16 });
            else choice.textContent = entry.meta.name;
            choice.setAttribute('role', 'menuitemradio'); choice.setAttribute('aria-checked', String(entry.disc ? selection.kind !== 'vrm' : selection.hash === entry.meta.hash));
            choice.addEventListener('click', () => { closeMenu(); trigger.focus(); void chooseAvatar(entry); });
            row.append(choice);
            if (!entry.disc) {
                const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'cyb-btn cyb-avatar-delete';
                remove.style.cssText = 'flex:none;width:32px;height:32px;padding:6px;color:#f87171';
                const label = `Remove ${entry.meta.name} from Cyberdeck`;
                remove.setAttribute('role', 'menuitem'); remove.setAttribute('aria-label', label); remove.title = label;
                setGridIcon(remove, 'close', { size: 16 });
                remove.addEventListener('click', async () => {
                    const token = ++operation; remove.disabled = true;
                    try {
                        const removeAvatar = grid.modules.get('core.ui')?.api?.removeAvatarFromCyberdeck;
                        if (!removeAvatar) throw new Error('Cyberdeck avatar settings are unavailable.');
                        const removed = await removeAvatar(entry.meta.hash);
                        if (token !== operation || !section.isConnected) return;
                        if (!removed) { remove.disabled = false; return; }
                        for (let i = records.length - 1; i >= 0; i--) if (records[i].meta.hash === entry.meta.hash) records.splice(i, 1);
                        if (selection.hash === entry.meta.hash) selection = normalizeAvatarModel({ ...selection, kind: 'disc' });
                        if (selection.fallback?.hash === entry.meta.hash) selection = normalizeAvatarModel({ ...selection, fallback: null });
                        syncOrigin(); rebuildPicker(); trigger.focus();
                        status.textContent = `Removed ${entry.meta.name} from Cyberdeck. Files in Inventory and worlds are kept.`;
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
    const use = async (meta, blob, importing = false, path = []) => {
        const token = ++operation;
        status.textContent = 'Validating avatar…';
        try {
            const prepared = await prepareVrmAvatar(grid, meta, blob, {
                model: selection, store: importing, isCurrent: () => token === operation && section.isConnected
            });
            if (!prepared) return;
            meta = prepared.meta;
            if (!records.some(record => record.meta.hash === meta.hash)) records.push({ meta, path: prepared.path || path });
            save(prepared.model);
            status.textContent = `Selected ${selection.name}`;

        } catch (error) {
            if (token === operation && section.isConnected) status.textContent = error.message;
        }
    };
    const chooseAvatar = async record => {
        if (record.disc) { ++operation; save({ ...selection, kind: 'disc' }); status.textContent = 'Identity Disk selected'; return; }
        if (!record.meta.cid) return;
        const token = ++operation;
        try {
            const [file] = await grid.modules.get('core.inventory')?.api?.readFiles?.([{ cid: record.meta.cid, path: record.path }]) || [];
            if (token !== operation || !section.isConnected) return;
            if (!file) throw new Error('Inventory avatar bytes unavailable');
            await use(file.meta, file.blob, false, record.path);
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
    const heightLabel = document.createElement('label'); heightLabel.textContent = 'Base avatar height (m) ';
    const height = document.createElement('input'); height.className = 'cyb-input'; height.style.width = '80px'; height.type = 'number'; height.min = '0.8'; height.max = '2.4'; height.step = '0.1'; height.value = String(selection.height);
    height.setAttribute('aria-label', 'Base avatar height');
    height.addEventListener('change', () => {
        if (!height.value.trim() || !Number.isFinite(Number(height.value))) { syncModelControls(); return; }
        ++operation; save({ ...selection, height: Number(height.value) });
    });
    heightLabel.append(height);
    const heightRow = document.createElement('div'); heightRow.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap';
    const resetHeight = document.createElement('button'); resetHeight.type = 'button'; resetHeight.className = 'cyb-btn';
    resetHeight.textContent = `Reset to ${defaults.height} m`; resetHeight.setAttribute('aria-label', 'Reset base avatar height');
    resetHeight.addEventListener('click', () => { ++operation; save({ ...selection, height: defaults.height }); });
    heightRow.append(heightLabel, resetHeight);
    const scaleRow = document.createElement('div'); scaleRow.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap';
    const scaleLabel = document.createElement('label'); scaleLabel.textContent = 'Avatar scale (×) ';
    const scale = document.createElement('input'); scale.className = 'cyb-input'; scale.style.width = '80px'; scale.type = 'number';
    scale.min = String(MIN_AVATAR_SCALE); scale.max = String(MAX_AVATAR_SCALE); scale.step = '0.05'; scale.setAttribute('aria-label', 'Avatar scale');
    const resetScale = document.createElement('button'); resetScale.type = 'button'; resetScale.className = 'cyb-btn'; resetScale.textContent = 'Reset to 1.0×';
    resetScale.setAttribute('aria-label', 'Reset avatar scale to 1.0×'); resetScale.style.flexShrink = '0';
    const scaleHint = document.createElement('p'); scaleHint.className = 'cyb-hint'; scaleHint.style.margin = '0';
    const syncModelControls = () => {
        height.value = String(selection.height);
        scale.value = String(selection.scale);
        scale.disabled = selection.kind !== 'vrm';
        resetScale.disabled = scale.disabled || selection.scale === 1;
        resetHeight.disabled = selection.height === defaults.height;
        scaleHint.textContent = `Size: ${getAvatarModelHeight(selection).toFixed(2)} m (${MIN_AVATAR_SCALE}–${MAX_AVATAR_SCALE}×). Camera orbit and first-person height follow your scale. Saved with your profile.`;
    };
    scale.addEventListener('change', () => {
        if (!scale.value.trim() || !Number.isFinite(Number(scale.value))) { syncModelControls(); return; }
        ++operation; save({ ...selection, scale: Number(scale.value) });
    });
    resetScale.addEventListener('click', () => { ++operation; save({ ...selection, scale: 1 }); });
    scaleLabel.append(scale); scaleRow.append(scaleLabel, resetScale);
    const animationLabel = document.createElement('label');
    const animation = document.createElement('input'); animation.type = 'checkbox'; animation.checked = selection.animate;
    animation.addEventListener('change', () => { ++operation; save({ ...selection, animate: animation.checked }); });
    const animationText = document.createElement('span'); animationText.textContent = ' Animate walking, running, crouching and jumping';
    animationLabel.append(animation, animationText);
    const importRow = document.createElement('div');
    importRow.className = 'cyb-avatar-import-row';
    importRow.style.cssText = 'display:flex;align-items:stretch;gap:10px';
    const dropZone = document.createElement('div');
    dropZone.className = 'cyb-avatar-drop';
    dropZone.dataset.gridEntityDrop = 'core:file';
    dropZone.setAttribute('aria-label', 'Drop a VRM avatar');
    dropZone.style.cssText = 'flex:1;min-width:0;padding:12px;border:1px dashed #6366f1;border-radius:8px;text-align:center';
    dropZone.textContent = 'Drop a VRM here';
    const hover = active => { dropZone.style.background = active ? 'rgba(99,102,241,.2)' : ''; };
    const importDropped = async (read, importing = true) => {
        const token = ++operation;
        try {
            const { meta, blob, path = [] } = await read();
            if (token !== operation || !section.isConnected) return;
            if (!/\.vrm$/i.test(meta?.name || '')) throw new Error('Drop one VRM avatar file');
            if (!blob) throw new Error('Avatar bytes unavailable');
            // World/native drops are copied into inventory. Existing inventory files are reused.
            await use(meta, blob, importing, path);
        } catch (error) { if (token === operation && section.isConnected) status.textContent = error.message; }
    };
    dropZone.addEventListener('grid:entity-drop', event => {
        const entities = grid.modules.get('core.entities')?.api;
        const ids = Array.from(event.detail?.entityIds || []);
        const entity = ids.length === 1 ? entities?.get?.(ids[0]) : null;
        if (entity?.type !== 'core:file' || !/\.vrm$/i.test(entity.data?.name || '')) return;
        event.preventDefault(); event.stopPropagation(); hover(false);
        event.detail.preserveEntities?.(ids);
        const meta = structuredClone(entity.data);
        event.detail.respondWith?.(importDropped(async () => ({ meta,
            blob: await grid.modules.get('core.files')?.api?.ensureBlob?.(entity.id, meta) })));
    });
    const inventoryMime = 'application/x-grid-inventory', localMime = 'application/x-grid-local-file';
    const accepts = event => Array.from(event.dataTransfer?.types || []).some(type =>
        ['Files', inventoryMime, localMime].includes(type));
    for (const type of ['dragenter', 'dragover']) dropZone.addEventListener(type, event => {
        if (!accepts(event)) return;
        event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy'; hover(true);
    });
    dropZone.addEventListener('dragleave', event => {
        if (!dropZone.contains(event.relatedTarget)) hover(false);
    });
    dropZone.addEventListener('drop', event => {
        if (!accepts(event)) return;
        event.preventDefault(); event.stopPropagation(); hover(false);
        try {
            const transfer = event.dataTransfer;
            const types = Array.from(transfer.types || []);
            if (types.includes(inventoryMime)) {
                const records = structuredClone(JSON.parse(transfer.getData(inventoryMime)).records);
                if (!Array.isArray(records) || records.length !== 1) throw new Error('Drop one VRM avatar file');
                void importDropped(async () => {
                    const [file] = await grid.modules.get('core.inventory')?.api?.readFiles?.(records) || [];
                    if (!file) throw new Error('Inventory avatar bytes unavailable');
                    return { ...file, path: records[0].path || [] };
                }, false);
            } else if (types.includes(localMime)) {
                const meta = structuredClone(JSON.parse(transfer.getData(localMime)).file);
                void importDropped(async () => ({ meta, blob: await grid.modules.get('core.files')?.api?.ensureBlob?.(null, meta) }));
            } else {
                const files = Array.from(transfer.files || []);
                if (files.length !== 1) throw new Error('Drop one VRM avatar file');
                const file = files[0];
                void importDropped(async () => ({ meta: { name: file.name }, blob: file }));
            }
        } catch (error) { status.textContent = error.message; }
    });
    importRow.append(dropZone, importButton);
    const removalHint = document.createElement('p'); removalHint.className = 'cyb-hint'; removalHint.style.margin = '0';
    removalHint.textContent = 'Removing an avatar here keeps its files in Inventory and worlds. Import the VRM again to add it back.';
    section.append(title, picker, importRow, input, removalHint, status);
    const modelDisclosure = createSettingsDisclosure(grid, 'model', 'Avatar size & fallback', { open: true });
    const controls = modelDisclosure.body;
    const fallbackLabel = document.createElement('label'); fallbackLabel.textContent = 'Fallback VRM avatar';
    const fallback = document.createElement('select'); fallback.className = 'cyb-input';
    fallback.setAttribute('aria-label', 'Fallback VRM avatar');
    const fallbackHint = document.createElement('p'); fallbackHint.className = 'cyb-hint'; fallbackHint.style.margin = '0';
    fallbackHint.textContent = 'Your selected avatar and fallback are automatically shared with peers in the same space. A lighter fallback is used when the primary VRM exceeds a viewer’s limits or cannot load. If neither works, the identity disc is shown.';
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
            const next = normalizeAvatarModel({ ...file.meta, kind: 'vrm', height: selection.height, scale: selection.scale, animate: selection.animate });
            lease = await acquireAvatarModel(grid, next, file.blob, { own: true });
            if (token !== operation || !section.isConnected) return;
            save({ ...selection, fallback: next });
            status.textContent = `Fallback selected: ${next.name}`;
        } catch (error) {
            if (token === operation && section.isConnected) { status.textContent = error.message; rebuildFallback(); }
        } finally { lease?.release(); }
    });
    fallbackLabel.append(fallback);
    controls.append(fallbackLabel, fallbackHint, heightRow, scaleRow, scaleHint, animationLabel);
    const originDisclosure = createSettingsDisclosure(grid, 'origin', 'Camera orbit origin');
    const originSection = originDisclosure.body;
    const originHint = document.createElement('p'); originHint.className = 'cyb-hint'; originHint.style.margin = '0';
    originHint.textContent = 'Set the height above this avatar’s feet to orbit around its head. Saved separately for each VRM and follows avatar scale. This becomes the zero point for camera Y offsets and the first-person eye origin.';
    const originLabel = document.createElement('label'); originLabel.textContent = 'Origin height (m) ';
    const origin = document.createElement('input'); origin.type = 'number'; origin.className = 'cyb-input'; origin.style.width = '100px';
    origin.min = '0'; origin.max = '50'; origin.step = '0.05'; origin.setAttribute('aria-label', 'VRM orbit origin height');
    const capture = document.createElement('button'); capture.type = 'button'; capture.className = 'cyb-btn'; capture.textContent = 'Use current camera height';
    const clearOrigin = document.createElement('button'); clearOrigin.type = 'button'; clearOrigin.className = 'cyb-btn'; clearOrigin.textContent = 'Reset orbit origin';
    clearOrigin.title = 'Remove this avatar’s saved origin while preserving the current camera height as a Y offset.';
    const originStatus = document.createElement('p'); originStatus.className = 'cyb-hint'; originStatus.style.margin = '0'; originStatus.setAttribute('role', 'status');
    const originApi = () => grid.modules.get('core.scene')?.api;
    const syncOrigin = () => {
        const state = originApi()?.getAvatarOrbitOrigin?.();
        const available = selection.kind === 'vrm' && state?.avatarKey === `vrm:${selection.hash}`
            && typeof originApi()?.setAvatarOrbitOriginHeight === 'function';
        origin.disabled = capture.disabled = !available;
        clearOrigin.disabled = !available || !state.custom;
        origin.value = String(available ? state.height : 0.3);
        origin.max = String(state?.maxHeight ?? 50);
        originStatus.textContent = available ? (state.custom ? 'Custom origin saved for this VRM.' : 'Adjust camera Y, then capture it, or enter a height manually.') : 'Select a VRM avatar to set its orbit origin.';
    };
    origin.addEventListener('change', () => {
        if (!origin.value.trim() || !Number.isFinite(Number(origin.value))) { syncOrigin(); return; }
        originApi()?.setAvatarOrbitOriginHeight?.(Number(origin.value), { avatarKey: `vrm:${selection.hash}` });
        syncOrigin();
    });
    capture.addEventListener('click', () => {
        const state = originApi()?.getAvatarOrbitOrigin?.();
        if (state?.currentHeight < 0 || state?.currentHeight > (state?.maxHeight ?? 50)) {
            originStatus.textContent = `Set the camera origin between 0 and ${state?.maxHeight ?? 50} metres above the avatar’s feet before capturing.`;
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
    originSection.append(originHint, originLabel, capture, clearOrigin, originStatus);

    syncOrigin();
    rebuildPicker();
    (controlsPane || section).append(modelDisclosure.section, originDisclosure.section);
    const emotes = document.createElement('button'); emotes.type = 'button'; emotes.className = 'cyb-btn'; emotes.textContent = 'Open Avatar Emotes';
    emotes.addEventListener('click', () => grid.modules.get('core.ui')?.api?.openAvatarEmotes?.());
    (controlsPane || section).append(emotes);
    physicsPanel = renderAvatarPhysicsSettings(controlsPane || section, grid);
    pane.append(section);
}
