// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

import { privacy, presets, fields, cleanStun, webOrigin } from '../users/Privacy.js';
import { rememberedHosts, forgetHost } from '../users/ServerTrust.js';
import { isStandaloneRuntime } from '../../../core/serverEndpoint.js';

function element(tag, parent, text, style) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (style) el.style.cssText = style;
    parent.appendChild(el);
    return el;
}

export function renderPrivacy(grid, pane) {
    const top = pane.scrollTop;
    pane.replaceChildren();
    const policy = privacy(grid);
    if (!policy) return element('p', pane, 'Profile settings are unavailable.');
    const p = policy.settings;
    const net = grid.modules.get('core.network')?.api;
    const discovery = net?.getDiscoverable?.() === true;
    const updates = grid.modules.get('core.update')?.api;
    const local = isStandaloneRuntime();
    let card;
    const note = text => element('div', card, text, 'color:#b2b6c8;font:12px/1.55 system-ui;overflow-wrap:anywhere');
    function group(title, description) {
        card = element('section', pane, '', 'color-scheme:dark;display:grid;gap:9px;background:#ffffff06;border:1px solid #ffffff19;border-radius:10px;padding:12px;margin-top:10px;');
        element('strong', card, title, 'color:#bfc5ff;font:600 14px system-ui');
        if (description) note(description);
    }
    const status = element('div', pane, '', 'color:#ffbb80;font:13px system-ui');
    status.setAttribute('role','status');
    const run = async fn => {
        try { await fn(); }
        catch (e) {
            status.textContent = e.message;
            pane.scrollTop = 0;
            return;
        }
        if (pane.isConnected) renderPrivacy(grid, pane);
    };
    function control(label, key, { options = fields[key], value = p[key], save, hint } = {}) {
        const row = element('label', card, '', 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;font:13px system-ui;color:#ececf3');
        element('span', row, label);
        const input = element(options ? 'select' : 'input', row);
        input.dataset.privacy = key;
        if (options) {
            for (const option of options) element('option', input, option).value = option;
            input.value = value;
        } else if (typeof value === 'boolean') {
            input.type = 'checkbox';
            input.checked = value;
        } else {
            input.type = key === 'upload' ? 'number' : 'text';
            input.value = value;
            input.placeholder = hint || '';
        }
        input.style.cssText = 'accent-color:#8794ff;border-radius:6px;border:1px solid #51546b;padding:6px;background:#1c1d29;color:#fafaff;max-width:100%;min-height:22px;min-width:18px;';
        input.onchange = () => run(async () => {
            const next = input.type === 'checkbox' ? input.checked : input.value;
            try {
                if (save) await save(next);
                else policy.update({ [key]: next });
            } catch (error) {
                if (input.type === 'checkbox') input.checked = value;
                else input.value = value;
                throw error;
            }
        });
        return input;
    }
    function action(text, fn) {
        const button = element('button', card, text);
        button.className = 'cyb-btn';
        button.type = 'button';
        button.onclick = () => run(fn);
    }

    const preset = Object.keys(presets).find(name =>
        (local || discovery === (name === 'Social')) &&
        Object.entries(presets[name]).every(([k,v]) => p[k] === v));
    group('Privacy & Permissions', 'Private limits sharing to friends and blocks websites in spaces. Balanced asks about unfamiliar sites and messages. Social enables local discovery, public profile fields and gaze.');
    const picker = control('Preset', 'preset', {
        options: ['Custom', 'Private', 'Balanced', 'Social'], value: preset || 'Custom',
        save: async name => {
            if (!presets[name]) return;
            policy.update(presets[name]);
            if (!local && !await net?.setDiscoverable(name === 'Social')) throw new Error('Check discovery in Network. The change could not be saved.');
        }
    });
    picker.options[0].disabled = true;
    if (!local) control('Local discovery', 'discovery', {
        value: discovery, save: async value => {
            if (!await net?.setDiscoverable(value)) throw new Error('Could not change discovery.');
        }
    });
    note(local ? 'Standalone mode keeps this profile in this browser.' :
        'No internet listing. Manage direct connections separately in Network (N).');
    control('Do Not Disturb', 'dnd');
    note('Silence notifications and decline incoming invitations, calls and new requests. Existing chats stay connected.');

    group('Profile & presence', 'Public fields are visible to connected users. Your public key still identifies you. Friends-only fields travel in direct presence updates.');
    control('Display name', 'name');
    control('Avatar', 'avatar');
    control('Biography', 'bio');
    control('Website', 'website', { hint: 'https://…', save: value => {
        if (value && (!webOrigin(value) || value.length > 500)) throw new Error('Enter a web address up to 500 characters.');
        policy.update({ website: value });
    } });
    control('Website visibility', 'links');
    control('Share position and movement', 'pose');
    control('Share gaze', 'gaze');
    note('Only in the same space. Body and head motion can still suggest where you look.');

    group('Communication', 'Requests and Ask prompt before accepting unfamiliar contacts.');
    control('Direct messages', 'messages');
    control('Friend requests', 'requests');
    control('Party invitations', 'invitations');
    control('Voice calls', 'calls');
    const blocked = new Set([...(policy.network?.blockedPeers || []), ...(grid.modules.get('core.users')?.api?.getBlockedUsers?.() || [])]);
    if (policy.accepted.size) action('Revoke message and call approvals', () => policy.accepted.clear());
    note('Block a user from their Network menu. Blocked users · ' + blocked.size);
    for (const key of blocked) {
        note(key);
        action('Unblock', () => {
            policy.network?.unblockPeer(key);
            grid.modules.get('core.users')?.api?.unblockUser?.(key);
        });
    }

    group('Websites in spaces', 'Media screens ask about the listed origins together. Pages can contact other sites. Your own browser tabs are separate.');
    control('External content', 'external');
    control('Trust an origin', 'origin', { value: '', hint: 'https://…', save: value => {
        const origin = webOrigin(value);
        if (!origin) throw new Error('Enter an HTTP or HTTPS address.');
        policy.update({ trusted: [...p.trusted, origin] });
    } });
    for (const origin of p.trusted) {
        note(origin);
        action('Forget origin', () => policy.update({ trusted: p.trusted.filter(o => o !== origin) }));
    }
    action('Clear session decisions and close embedded sites', () => policy.update({}));

    group('Sharing', 'Screen sharing is view-only. Shared browser panels start view-only. Use View on an active panel to grant control to selected viewers or everyone.');
    const manager = grid.modules.get('core.browser')?.sharedBrowser;
    for (const [id, host] of manager?.hosts || []) {
        if (host.allowControl) action('Revoke browser control · ' + id.slice(0,8), () => manager.setHostControl(id, false));
    }
    control('Redistribute cached files', 'redistribution');
    note('Help others in the same space download cached files. Your own shared files remain available.');
    control('Upload limit (KiB/s)', 'upload', { save: value => {
        if (!Number.isSafeInteger(+value) || (+value !== 0 && +value < 128) || +value > 1000000) throw new Error('Choose 0 or a whole number between 128 and 1000000.');
        policy.update({ upload: +value });
    } });
    note('0 means unlimited. Minimum 128 KiB/s. Applies to file transfer payloads, including avatar downloads by peers.');

    group('External services', 'Automatic uses Google STUN to find network routes for new voice and shared surfaces. STUN sees your IP address. Local only skips external STUN and may limit connectivity.');
    control('Custom STUN address', 'stunUrl', { hint: 'stun:host:port', save: value => {
        if (value && !cleanStun(value)) throw new Error('Enter stun:hostname:port without credentials.');
        policy.update({ stunUrl: value });
    } });
    control('STUN', 'stun', { save: stun => {
        if (stun === 'Custom' && !p.stunUrl) throw new Error('Enter the custom STUN address first.');
        policy.update({ stun });
    } });
    if (!local && updates?.isAutoCheckEnabled) control('Automatic update checks', 'updates', {
        value: updates.isAutoCheckEnabled(), save: value => updates.setAutoCheckEnabled(value)
    });
    note('Update checks and downloads contact GitHub or your configured remote. Publishers can see your address and requested releases. Registry searches and installs contact the providers you choose.');
    note('Feedback opens GitHub Issues. No report is attached. Grid sends no automatic analytics or crash reports. Unrestricted modules can make their own connections.');
    group('Server trust', 'Use Network (N) to inspect or forget trusted mesh servers. Profile hosts store your data. Forgetting a host prompts again on next launch.');
    if (grid.profileManager?.hostInfo) note('Operator statement (self-reported) · ' + (grid.profileManager.hostInfo.privacy || 'No privacy information provided'));
    for (const host of rememberedHosts()) {
        note(host);
        action('Forget profile host', () => forgetHost(host));
    }
    pane.scrollTop = top;
}
