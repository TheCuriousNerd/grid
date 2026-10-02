import { normalizeAvatarModel } from '../../../../shared/avatar-model.js';
import { acquireAvatarModel } from '../presence/AvatarModel.js';

export function renderAvatarModelSettings(pane, grid, profile, commit, { controlsPane = null } = {}) {
    let selection = normalizeAvatarModel(profile?.avatarModel);
    let operation = 0;
    const section = document.createElement('section');
    section.className = 'cyb-section';
    section.style.cssText = 'display:flex;flex-direction:column;gap:10px;margin-bottom:18px';
    const title = document.createElement('h3'); title.textContent = 'Player avatar'; title.style.margin = '0';
    const hint = document.createElement('p'); hint.className = 'cyb-hint'; hint.style.margin = '0';
    hint.textContent = 'Use the identity disc or a VRM 0.x / 1.0 avatar (self-contained, at most 32 MiB). Share the VRM file in your space so peers can download it. Missing or unsupported files use the disc.';
    const status = document.createElement('p'); status.className = 'cyb-hint'; status.style.margin = '0'; status.setAttribute('role', 'status');
    const picker = document.createElement('select'); picker.className = 'cyb-input'; picker.setAttribute('aria-label', 'Avatar from inventory');
    const disc = document.createElement('option'); disc.value = ''; disc.textContent = 'Identity disc'; picker.append(disc);
    const records = [];
    const visit = (items, path = []) => {
        for (const meta of items || []) {
            if (meta.isDirectory) visit(meta.children, [...path, meta.cid]);
            else if (/\.vrm$/i.test(meta.name || '')) records.push({ meta, path });
        }
    };
    visit(grid.modules.get('core.inventory')?.api?.getItems?.());
    records.forEach(({ meta }, index) => {
        const option = document.createElement('option'); option.value = String(index + 1); option.textContent = meta.name;
        picker.append(option);
        if (meta.hash === selection.hash) picker.value = option.value;
    });
    if (selection.kind === 'vrm' && picker.value === '') {
        const option = document.createElement('option'); option.value = 'current'; option.textContent = selection.name + ' (selected)';
        picker.append(option); picker.value = 'current';
    }
    const save = next => { selection = normalizeAvatarModel(next); commit({ avatarModel: selection }); syncOrigin(); };
    const use = async (meta, blob, importing = false) => {
        const token = ++operation;
        status.textContent = 'Validating avatar…';
        let lease;
        try {
            if (blob.size > 32 * 1024 * 1024) throw new Error('VRM must be at most 32 MiB');
            const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
            const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
            const next = normalizeAvatarModel({ ...selection, ...meta, kind: 'vrm', hash: meta.hash || hash, size: blob.size });
            lease = await acquireAvatarModel(grid, next, blob);
            if (token !== operation || !section.isConnected) return;
            if (importing) {
                meta = await grid.modules.get('core.inventory')?.api?.addFile?.(blob);
                if (!meta?.hash) throw new Error('Could not save avatar to inventory');
            }
            if (token !== operation || !section.isConnected) return;
            save({ ...next, hash: meta.hash, name: meta.name });
            status.textContent = `Selected ${selection.name}`;
            if (importing) {
                const option = document.createElement('option'); option.value = 'current'; option.textContent = selection.name;
                picker.querySelector('option[value="current"]')?.remove(); picker.append(option); picker.value = 'current';
            }
        } catch (error) {
            if (token === operation && section.isConnected) status.textContent = error.message;
        } finally { lease?.release(); }
    };
    picker.addEventListener('change', async () => {
        if (!picker.value) { ++operation; save({ ...selection, kind: 'disc' }); status.textContent = 'Identity disc selected'; return; }
        const record = records[Number(picker.value) - 1];
        if (!record) return;
        const token = ++operation;
        try {
            const [file] = await grid.modules.get('core.inventory')?.api?.readFiles?.([{ cid: record.meta.cid, path: record.path }]) || [];
            if (token !== operation || !section.isConnected) return;
            if (!file) throw new Error('Inventory avatar bytes unavailable');
            await use(file.meta, file.blob);
        } catch (error) { status.textContent = error.message; }
    });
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
    section.append(title, hint, picker, importButton, input, status);
    const controls = document.createElement('section');
    controls.className = 'cyb-section';
    controls.style.cssText = 'display:flex;flex-direction:column;gap:10px';
    controls.append(heightLabel, animationLabel);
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
    (controlsPane || section).append(controls);
    pane.append(section);
}
