// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Cyberdeck → System → "This Grid server". Machine-wide, not profile-scoped:
// a server has one identity and at most one owning profile, shared by every
// profile on the installation.
//
// Everything destructive here goes through core.network's signing helpers,
// so the profile's private key never leaves its vault — only a signed claim,
// transfer, revocation, or challenge-bound request proof reaches the backend,
// and the backend refuses all of them from anywhere but this machine.

import { formatFingerprint, formatOwnerKey } from '../network/PublicServerTrust.js';

export class ServerIdentitySettings {
    constructor(grid) {
        this.grid = grid;
        this.container = null;
        this.state = null;
        this.busy = false;
    }

    get network() {
        return this.grid.modules.get('core.network')?.api ?? null;
    }

    get crypto() {
        return this.grid.modules.get('core.crypto')?.api ?? null;
    }

    render(container) {
        this.container = container;
        container.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'gsi-root';
        container.appendChild(root);
        this._root = root;
        this._renderLoading();
        const changed = ({ source } = {}) => { if (source !== this) void this.refresh(); };
        this.grid.modules.on?.('server-administration:changed', changed);
        void this.refresh();
        return () => {
            this.grid.modules.off?.('server-administration:changed', changed);
            this.container = null; this._root = null;
        };
    }

    _renderLoading() {
        if (!this._root) return;
        this._root.innerHTML = '';
        const loading = document.createElement('div');
        loading.className = 'gsi-note';
        loading.textContent = 'Reading this server\'s identity…';
        this._root.appendChild(loading);
    }

    async refresh() {
        const network = this.network;
        if (!network?.getServerIdentity) {
            this._renderUnavailable('Network services are unavailable.');
            return;
        }
        try {
            this.state = await network.getServerIdentity();
        } catch (error) {
            this._renderUnavailable(error?.message || 'This Grid has no server identity.');
            return;
        }
        this._renderState();
    }

    _renderUnavailable(message) {
        if (!this._root) return;
        this._root.innerHTML = '';
        const note = document.createElement('div');
        note.className = 'gsi-note gsi-note-error';
        note.textContent = message;
        this._root.appendChild(note);
    }

    _row(label, value, { mono = false } = {}) {
        const row = document.createElement('div');
        row.className = 'gsi-row';
        const term = document.createElement('span');
        term.className = 'gsi-row-label';
        term.textContent = label;
        const detail = document.createElement('span');
        detail.className = mono ? 'gsi-row-value gsi-mono' : 'gsi-row-value';
        detail.textContent = value;
        row.append(term, detail);
        return row;
    }

    _button(text, { primary = false, danger = false, onClick, preserveStatus = false } = {}) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `gsi-button${primary ? ' primary' : ''}${danger ? ' danger' : ''}`;
        button.textContent = text;
        button.onclick = () => this._run(button, onClick, { preserveStatus });
        return button;
    }

    // One action at a time, and every failure lands in the status line rather
    // than a thrown promise nobody sees.
    async _run(button, action, { preserveStatus = false } = {}) {
        if (this.busy || typeof action !== 'function') return;
        this.busy = true;
        const previous = button.textContent;
        button.disabled = true;
        button.textContent = 'Working…';
        try {
            await action();
            // An action that rendered something into the status line keeps it.
            // Clearing and re-rendering here destroyed the pairing invite the
            // instant it appeared — and the token is shown once, never stored
            // in plaintext, and single-use, so it was unrecoverable.
            if (!preserveStatus) {
                this._setStatus('', null);
                await this.refresh();
                this.grid.modules.emit?.('server-administration:changed', { source: this });
            }
        } catch (error) {
            const message = error?.message || 'That did not work.';
            try { await this.refresh(); } catch { /* keep the current view */ }
            this._setStatus(message, 'error');
        } finally {
            this.busy = false;
            button.disabled = false;
            button.textContent = previous;
        }
    }

    _setStatus(message, tone) {
        if (!this._status) return;
        this._status.textContent = message;
        this._status.className = `gsi-status${tone ? ` ${tone}` : ''}`;
    }

    _renderState() {
        if (!this._root) return;
        const state = this.state;
        this._root.innerHTML = '';

        if (state?.unavailable) {
            const section = document.createElement('section');
            section.className = 'gsi-section';
            const note = document.createElement('p');
            note.className = 'gsi-note gsi-note-error';
            note.textContent = state.error || 'This server identity is unavailable.';
            section.appendChild(note);
            if (state.recoveryPhrase) {
                const detail = document.createElement('p');
                detail.className = 'gsi-note';
                detail.textContent = 'Local Grid and LAN networking remain available. Recovery quarantines '
                    + 'the damaged identity directory and creates a brand-new public identity; '
                    + 'every peer must trust it again.';
                section.appendChild(detail);
                const actions = document.createElement('div');
                actions.className = 'gsi-actions';
                actions.appendChild(this._button('Recover with a new identity…', {
                    danger: true,
                    onClick: async () => {
                        const typed = globalThis.prompt?.(
                            `Type ${state.recoveryPhrase} to quarantine the damaged identity:`);
                        if (typed !== state.recoveryPhrase) return;
                        await this.network.recoverServerIdentity(typed);
                    }
                }));
                section.appendChild(actions);
            }
            this._root.appendChild(section);
            const status = document.createElement('div');
            status.className = 'gsi-status';
            this._status = status;
            this._root.appendChild(status);
            return;
        }

        const identity = document.createElement('section');
        identity.className = 'gsi-section';
        identity.appendChild(this._row('Server fingerprint',
            formatFingerprint(state.fingerprint) || 'unavailable', { mono: true }));
        identity.appendChild(this._row('Machine ID', state.machineId || 'unknown', { mono: true }));

        const owner = state.claim?.claim?.ownerPublicKey ?? null;
        const myKey = this.crypto?.getPublicKey?.() ?? null;
        const isGuest = this.grid.profileManager?.getSession?.()?.isGuest === true;
        const ownedByMe = !!owner && owner === myKey;
        identity.appendChild(this._row('Ownership', owner
            ? `${ownedByMe ? 'This profile' : formatOwnerKey(owner)} · generation ${state.claim.claim.generation}`
            : (state.claimState === 'revoked' ? 'Revoked' : 'Unclaimed')));
        if (state.claim?.claim?.validUntil) {
            identity.appendChild(this._row('Claim valid until',
                new Date(state.claim.claim.validUntil).toLocaleDateString()));
        }
        this._root.appendChild(identity);

        const status = document.createElement('div');
        status.className = 'gsi-status';
        this._status = status;
        this._root.appendChild(status);

        this._root.appendChild(this._renderOwnershipActions({ owner, myKey, ownedByMe, isGuest }));
        this._root.appendChild(this._renderAdministration({ owner, myKey, ownedByMe, isGuest }));
        this._root.appendChild(this._renderPublicMesh());
    }

    _renderAdministration({ owner, myKey, ownedByMe, isGuest }) {
        const section = document.createElement('section'); section.className = 'gsi-section';
        const heading = document.createElement('h3'); heading.textContent = 'Server administration'; section.append(heading);
        const state = this.state.administration;
        const isAdmin = ownedByMe || state?.admins?.includes(myKey);
        const canManage = !!isAdmin && !isGuest && state?.canManage !== false;
        const note = document.createElement('p'); note.className = 'gsi-note';
        note.textContent = !owner ? 'Claim this server with a full profile to manage guest profiles, mobile access, and local accounts.'
            : !canManage ? 'Only the server owner and appointed administrators on this machine can manage these settings.'
            : ownedByMe ? 'You are the server owner. You can appoint administrators and manage local profiles.'
            : 'You are an administrator. You can manage guest profiles, mobile access, and regular local profiles. Only the owner can change administrator roles.';
        section.append(note);
        const label = document.createElement('label'); label.className = 'gsi-toggle';
        const toggle = document.createElement('input'); toggle.type = 'checkbox';
        toggle.setAttribute('aria-label', 'Allow mobile access'); toggle.checked = state?.mobileAccess === true;
        toggle.disabled = !canManage || !state;
        const text = document.createElement('span'); text.textContent = 'Allow mobile access'; label.append(toggle, text); section.append(label);
        const mobileNote = document.createElement('p'); mobileNote.className = 'gsi-note';
        mobileNote.textContent = 'Let phones and other devices on your local network or tailnet open this Grid. Shared by every profile.'
            + (state?.mobileAccess && state?.localHttpsPort ? ` HTTPS port ${state.localHttpsPort}.` : '');
        section.append(mobileNote);
        toggle.onchange = () => this._run(toggle, () => this.network.setServerMobileAccess(toggle.checked));
        const guestLabel = document.createElement('label'); guestLabel.className = 'gsi-toggle';
        const guests = document.createElement('input'); guests.type = 'checkbox';
        guests.setAttribute('aria-label', 'Allow guest profiles'); guests.checked = state?.guestProfilesAllowed !== false;
        guests.disabled = !canManage || typeof state?.guestProfilesAllowed !== 'boolean';
        const guestText = document.createElement('span'); guestText.textContent = 'Allow guest profiles';
        guestLabel.append(guests, guestText); section.append(guestLabel);
        const guestNote = document.createElement('p'); guestNote.className = 'gsi-note';
        guestNote.textContent = 'Allow passwordless guest profiles on this server. Turning this off ends active guest sessions and blocks guest entry and creation. Existing guest data is retained.';
        section.append(guestNote);
        guests.onchange = () => this._run(guests, () => this.network.setServerGuestProfilesAllowed(guests.checked));
        if (!canManage) return section;
        const profiles = document.createElement('div'); section.append(profiles);
        profiles.textContent = 'Reading local profiles…';
        void this.network.listServerProfiles().then(result => {
            if (!this._root?.contains(section)) return;
            profiles.innerHTML = '';
            for (const profile of result.profiles || []) {
                const row = document.createElement('div'); row.className = 'gsi-section';
                row.append(this._row(profile.name, `${profile.role} · ${profile.status} · ${profile.id}`));
                const protectedProfile = profile.role === 'owner' || profile.publicKey === myKey
                    || (!ownedByMe && profile.role === 'admin');
                if (!protectedProfile) {
                    const actions = document.createElement('div'); actions.className = 'gsi-actions';
                    const run = async (action, confirmName = null) => {
                        const result = await this.network.administerServerProfile({ profileId: profile.id,
                            publicKey: profile.publicKey, action, confirmName });
                        if (result.cleanupFailures) throw new Error('Profile deleted; some orphaned files could not be removed.');
                    };
                    actions.append(this._button(profile.status === 'disabled' ? 'Enable profile' : 'Disable profile', {
                        onClick: () => run(profile.status === 'disabled' ? 'enable' : 'disable') }));
                    if (ownedByMe && !profile.guest) actions.append(this._button(profile.role === 'admin' ? 'Remove admin role' : 'Make administrator', {
                        onClick: () => run(profile.role === 'admin' ? 'revoke-admin' : 'grant-admin') }));
                    actions.append(this._button('Delete profile and data…', { danger: true, onClick: async () => {
                        const typed = globalThis.prompt?.(`Permanently delete ${profile.name} (${profile.id}) and its profile documents? Shared blobs and shared legacy documents are retained. Type the profile name exactly to confirm:`);
                        if (typed !== profile.name) return;
                        await run('delete', typed);
                    } }));
                    row.append(actions);
                }
                profiles.append(row);
            }
        }).catch(error => { if (this._root?.contains(section)) profiles.textContent = error.message; });
        return section;
    }

    _renderOwnershipActions({ owner, myKey, ownedByMe, isGuest }) {
        const section = document.createElement('section');
        section.className = 'gsi-section';
        const actions = document.createElement('div');
        actions.className = 'gsi-actions';

        const pending = this.state.pendingTransfer?.transfer ?? null;
        if (pending && pending.toOwnerPublicKey === myKey) {
            const note = document.createElement('p');
            note.className = 'gsi-note';
            note.textContent = `${formatOwnerKey(pending.fromOwnerPublicKey)} offered you ownership of this server.`;
            section.appendChild(note);
            if (isGuest) {
                const guestNote = document.createElement('p');
                guestNote.className = 'gsi-note gsi-note-error';
                guestNote.textContent = 'Upgrade this Guest to a Full Profile before accepting ownership.';
                section.appendChild(guestNote);
            } else {
                actions.appendChild(this._button('Accept ownership', {
                    primary: true,
                    onClick: () => this.network.acceptServerOwnership()
                }));
            }
        } else if (pending && ownedByMe) {
            const note = document.createElement('p');
            note.className = 'gsi-note';
            note.textContent = `Ownership is offered to ${formatOwnerKey(pending.toOwnerPublicKey)}, `
                + 'and takes effect when they accept it.';
            section.appendChild(note);
            if (!isGuest) {
                actions.appendChild(this._button('Cancel transfer', {
                    danger: true,
                    onClick: () => this.network.cancelServerOwnershipTransfer()
                }));
            }
        }

        if (!owner) {
            const note = document.createElement('p');
            note.className = 'gsi-note';
            note.textContent = isGuest
                ? 'Turn this Guest into a Full Profile before claiming a public server. Guest vaults have no secret.'
                : (myKey
                    ? 'Claim this server so friends can verify it belongs to you when they connect to it over the Internet.'
                    : 'Unlock a full profile to claim this server.');
            section.appendChild(note);
            if (myKey && !isGuest) {
                actions.appendChild(this._button('Claim this server', {
                    primary: true,
                    onClick: () => this.network.claimServer()
                }));
            }
        } else if (ownedByMe) {
            if (isGuest) {
                const note = document.createElement('p');
                note.className = 'gsi-note gsi-note-error';
                note.textContent = 'This Guest currently owns the server. Upgrade it to a Full Profile '
                    + 'before renewing, transferring, revoking, or rotating the identity.';
                section.appendChild(note);
            } else {
                actions.appendChild(this._button('Renew claim', {
                    onClick: () => this.network.claimServer()
                }));

                actions.appendChild(this._button('Transfer ownership…', {
                    onClick: async () => {
                        const key = globalThis.prompt?.(
                            'Paste the new owner\'s full profile public key:');
                        if (!key) return;
                        await this.network.transferServerOwnership(key.trim());
                    }
                }));
                actions.appendChild(this._button('Revoke ownership', {
                    danger: true,
                    onClick: async () => {
                        if (!globalThis.confirm?.(
                            'Revoke this server\'s ownership claim? Friends will stop seeing it as yours.')) return;
                        await this.network.revokeServerClaim();
                    }
                }));
                actions.appendChild(this._button('Rotate server identity', {
                    danger: true,
                    onClick: async () => {
                        if (!globalThis.confirm?.(
                            'Rotate this server\'s identity key? Peers follow the signed rotation, '
                            + 'but anyone who pinned the old key by fingerprint must confirm it again.')) return;
                        await this.network.rotateServerIdentity();
                    }
                }));
            }
        } else {
            const note = document.createElement('p');
            note.className = 'gsi-note';
            note.textContent = `This server is owned by ${formatOwnerKey(owner)}. `
                + 'Only that profile can change its ownership.';
            section.appendChild(note);
        }

        // Available whether or not this profile owns the server: an invite is
        // how ANY inbound connection is admitted, and an unclaimed server
        // needs one just as much as a claimed one.
        actions.appendChild(this._button('Create pairing invite', {
            primary: !owner,
            preserveStatus: true,
            onClick: async () => {
                if (!this.state?.publicMesh?.enabled) {
                    throw new Error('Enable the public Grid listener before creating a short-lived invite');
                }
                const host = globalThis.prompt?.(
                    'Enter the public hostname or IP address peers can reach:');
                if (!host?.trim()) return;
                const rawHost = host.trim();
                if (/\s|[/?#@]/.test(rawHost) || /^[a-z][a-z0-9+.-]*:\/\//i.test(rawHost)
                    || /^\[[^\]]+]:\d+$/.test(rawHost)
                    || /^[^:]+:\d+$/.test(rawHost)
                    || (rawHost.startsWith('[') !== rawHost.endsWith(']'))) {
                    throw new Error('Enter only the public hostname or IP address, without a URL or port');
                }
                const invite = await this.network.createPairingInvite();
                this._showInvite(invite, rawHost);
            }
        }));

        if (!owner || ownedByMe) actions.appendChild(this._button('Reset server identity…', {
            danger: true,
            onClick: async () => {
                const fingerprint = formatFingerprint(this.state.fingerprint);
                const expected = `RESET ${fingerprint}`;
                const typed = globalThis.prompt?.(
                    'This creates a brand-new identity, clears every trusted server and invite, '
                    + `and cannot be undone. Type ${expected} to continue:`);
                if (typed !== expected) return;
                await this.network.resetServerIdentity(typed);
            }
        }));

        section.appendChild(actions);

        const boundary = document.createElement('p');
        boundary.className = 'gsi-note gsi-note-muted';
        boundary.textContent = 'Verified ownership lets friends confirm which server they reached. '
            + 'The owner can appoint administrators and manage this server’s local profiles and mobile access. '
            + 'Space permissions and signed file capabilities still control access to shared world content.';
        section.appendChild(boundary);
        return section;
    }

    _showInvite(invite, host) {
        if (!this._status || !invite?.token) return;
        // The token is shown once and never persisted in plaintext anywhere,
        // so it has to be copyable from here.
        const port = this.state?.publicMesh?.port
            || this.state?.publicMeshSettings?.port
            || 4312;
        const normalizedHost = host.includes(':') && !host.startsWith('[')
            ? `[${host}]`
            : host;
        const link = `grid://connect?host=${encodeURIComponent(normalizedHost)}&port=${port}`
            + `&key=${invite.fingerprint}&token=${invite.token}`;
        this._status.textContent = '';
        this._status.className = 'gsi-status';
        const note = document.createElement('div');
        note.textContent = `Single-use invite, valid until ${new Date(invite.expiresAt).toLocaleTimeString()}. `
            + 'It is already bound to this server fingerprint:';
        const field = document.createElement('textarea');
        field.className = 'gsi-invite';
        field.readOnly = true;
        field.rows = 3;
        field.value = link;
        field.onclick = () => field.select?.();
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'gsi-button primary';
        copy.textContent = 'Copy invite';
        copy.onclick = async () => {
            try {
                await navigator.clipboard.writeText(link);
                copy.textContent = 'Copied';
            } catch {
                field.select?.();
                globalThis.document?.execCommand?.('copy');
            }
        };
        this._status.append(note, field, copy);
    }

    _renderPublicMesh() {
        const section = document.createElement('section');
        section.className = 'gsi-section';
        const settings = this.state.publicMeshSettings ?? { enabled: false, port: 4312 };
        const listener = this.state.publicMesh ?? null;
        const controlsLocked = this.state.publicMeshEnvForced === true
            || this.state.publicMeshCanManage === false;

        const label = document.createElement('label');
        label.className = 'gsi-toggle';
        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.checked = settings.enabled === true;
        toggle.disabled = controlsLocked;
        const text = document.createElement('span');
        text.textContent = 'Accept public Grid connections';
        label.append(toggle, text);
        section.appendChild(label);

        const note = document.createElement('p');
        note.className = 'gsi-note';
        note.textContent = this.state.publicMeshEnvForced
            ? 'The public listener is forced on by GRID_PUBLIC_P2P for this session.'
            : 'Off by default. When on, Grid opens a separate TLS listener that only speaks the '
                + 'authenticated mesh handshake — no renderer, storage, or settings API is reachable through it. '
                + 'Your router still has to forward the port. The generated self-signed certificate works for raw IP '
                + 'connections; a DNS hostname needs a matching public certificate below.';
        section.appendChild(note);

        // The switch reads like "open to the Internet", so say plainly that
        // it is not: an exposed port still admits only invited or already
        // trusted servers.
        const admission = document.createElement('p');
        admission.className = 'gsi-note gsi-note-muted';
        admission.textContent = 'Turning this on does not let strangers in. A server connecting to yours '
            + 'must redeem a pairing invite you created, or be one this Grid installation already trusted. '
            + 'The trust list and callback permission are machine-wide across local profiles.';
        section.appendChild(admission);
        if (this.state.allowedServers) {
            section.appendChild(this._row('Servers allowed to call in',
                String(this.state.allowedServers)));
        }

        if (settings.enabled && !listener?.enabled) {
            const warning = document.createElement('p');
            warning.className = 'gsi-note gsi-note-error';
            warning.textContent = listener?.error
                ? `Public connections are configured on, but no listener is running: ${listener.error}`
                : 'Public connections are configured on, but no listener is running. '
                    + 'Re-apply the setting and check the certificate path or port.';
            section.appendChild(warning);
        }

        if (listener?.enabled) {
            // actual listener details below
            section.appendChild(this._row('Listening on', `port ${listener.port}`));
            // TLS always terminates here — there is no proxy-terminated mode
            // — so show the certificate instead of a transport that can only
            // have one value.
            if (listener.tlsFingerprint) {
                section.appendChild(this._row('Certificate',
                    formatFingerprint(listener.tlsFingerprint), { mono: true }));
            }
            section.appendChild(this._row('Connected servers', String(listener.authenticatedPeers ?? 0)));
        }

        const portRow = document.createElement('div');
        portRow.className = 'gsi-row';
        const portLabel = document.createElement('label');
        portLabel.className = 'gsi-row-label';
        portLabel.textContent = 'Port';
        const port = document.createElement('input');
        port.type = 'number';
        port.className = 'gsi-port';
        port.min = '1';
        port.max = '65535';
        port.value = String(settings.port ?? 4312);
        port.disabled = controlsLocked;
        portRow.append(portLabel, port);
        section.appendChild(portRow);

        const certRow = document.createElement('div');
        certRow.className = 'gsi-row';
        const certLabel = document.createElement('label');
        certLabel.className = 'gsi-row-label';
        certLabel.textContent = 'Certificate PEM';
        const certPath = document.createElement('input');
        certPath.type = 'text';
        certPath.className = 'gsi-path';
        certPath.placeholder = '/path/to/fullchain.pem';
        certPath.value = settings.certPath ?? '';
        certPath.disabled = controlsLocked;
        certRow.append(certLabel, certPath);
        section.appendChild(certRow);

        const keyRow = document.createElement('div');
        keyRow.className = 'gsi-row';
        const keyLabel = document.createElement('label');
        keyLabel.className = 'gsi-row-label';
        keyLabel.textContent = 'Private key PEM';
        const keyPath = document.createElement('input');
        keyPath.type = 'text';
        keyPath.className = 'gsi-path';
        keyPath.placeholder = '/path/to/privkey.pem';
        keyPath.value = settings.keyPath ?? '';
        keyPath.disabled = controlsLocked;
        keyRow.append(keyLabel, keyPath);
        section.appendChild(keyRow);

        const apply = this._button('Apply', {
            onClick: () => this.network.setPublicMeshSettings({
                enabled: toggle.checked,
                port: Number(port.value) || 4312,
                certPath: certPath.value.trim() || null,
                keyPath: keyPath.value.trim() || null
            })
        });
        apply.disabled = controlsLocked;
        const actions = document.createElement('div');
        actions.className = 'gsi-actions';
        actions.appendChild(apply);
        section.appendChild(actions);
        return section;
    }
}

export const SERVER_IDENTITY_SETTINGS_STYLES = `
    .gsi-root {
        display: flex;
        flex-direction: column;
        gap: 14px;
        font-size: 12px;
        color: #e2e8f0;
    }

    .gsi-section {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 12px;
        border: 1px solid rgba(255, 255, 255, 0.1);
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.025);
    }

    .gsi-row {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        align-items: baseline;
    }

    .gsi-row-label {
        color: #94a3b8;
        flex: 0 0 auto;
    }

    .gsi-row-value {
        text-align: right;
        overflow-wrap: anywhere;
    }

    .gsi-mono {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }

    .gsi-note {
        margin: 0;
        line-height: 1.5;
        color: #cbd5e1;
    }

    .gsi-note-muted {
        color: #94a3b8;
    }

    .gsi-note-error {
        color: #fca5a5;
    }

    .gsi-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
    }

    .gsi-button {
        padding: 6px 12px;
        border-radius: 6px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: rgba(255, 255, 255, 0.06);
        color: #e2e8f0;
        cursor: pointer;
        font-size: 12px;
    }

    .gsi-button:hover:not(:disabled) {
        background: rgba(255, 255, 255, 0.12);
    }

    .gsi-button:disabled {
        opacity: 0.5;
        cursor: default;
    }

    .gsi-button.primary {
        border-color: rgba(96, 165, 250, 0.5);
        background: rgba(59, 130, 246, 0.25);
    }

    .gsi-button.danger {
        border-color: rgba(248, 113, 113, 0.4);
        color: #fca5a5;
    }

    .gsi-status {
        min-height: 0;
        line-height: 1.5;
        display: flex;
        flex-direction: column;
        gap: 6px;
    }

    .gsi-status.error {
        color: #fca5a5;
    }

    .gsi-invite {
        width: 100%;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11px;
        resize: vertical;
        background: rgba(0, 0, 0, 0.3);
        color: #e2e8f0;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 6px;
        padding: 6px;
    }

    .gsi-toggle {
        display: flex;
        align-items: center;
        gap: 8px;
        cursor: pointer;
    }

    .gsi-port {
        width: 90px;
        background: rgba(0, 0, 0, 0.3);
        color: #e2e8f0;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 6px;
        padding: 4px 6px;
    }

    .gsi-path {
        min-width: 0;
        width: min(360px, 65%);
        background: rgba(0, 0, 0, 0.3);
        color: #e2e8f0;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 6px;
        padding: 4px 6px;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11px;
    }
`;
