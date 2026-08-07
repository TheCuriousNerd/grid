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
        void this.refresh();
        return () => { this.container = null; this._root = null; };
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
            }
        } catch (error) {
            this._setStatus(error?.message || 'That did not work.', 'error');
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

        const identity = document.createElement('section');
        identity.className = 'gsi-section';
        identity.appendChild(this._row('Server fingerprint',
            formatFingerprint(state.fingerprint) || 'unavailable', { mono: true }));
        identity.appendChild(this._row('Machine ID', state.machineId || 'unknown', { mono: true }));

        const owner = state.claim?.claim?.ownerPublicKey ?? null;
        const myKey = this.crypto?.getPublicKey?.() ?? null;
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

        this._root.appendChild(this._renderOwnershipActions({ owner, myKey, ownedByMe }));
        this._root.appendChild(this._renderPublicMesh());
    }

    _renderOwnershipActions({ owner, myKey, ownedByMe }) {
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
            actions.appendChild(this._button('Accept ownership', {
                primary: true,
                onClick: () => this.network.acceptServerOwnership()
            }));
        } else if (pending && ownedByMe) {
            const note = document.createElement('p');
            note.className = 'gsi-note';
            note.textContent = `Ownership is offered to ${formatOwnerKey(pending.toOwnerPublicKey)}, `
                + 'and takes effect when they accept it.';
            section.appendChild(note);
        }

        if (!owner) {
            const note = document.createElement('p');
            note.className = 'gsi-note';
            note.textContent = myKey
                ? 'Claim this server so friends can verify it belongs to you when they connect to it over the Internet.'
                : 'Unlock a full profile to claim this server.';
            section.appendChild(note);
            if (myKey) {
                actions.appendChild(this._button('Claim this server', {
                    primary: true,
                    onClick: () => this.network.claimServer()
                }));
            }
        } else if (ownedByMe) {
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
                const invite = await this.network.createPairingInvite();
                this._showInvite(invite);
            }
        }));

        actions.appendChild(this._button('Reset server identity…', {
            danger: true,
            onClick: async () => {
                if (!globalThis.confirm?.(
                    'Destroy this server\'s identity and ownership claim? '
                    + 'Every peer that trusted this server will see a brand-new, untrusted server. '
                    + 'This cannot be undone.')) return;
                await this.network.resetServerIdentity();
            }
        }));

        section.appendChild(actions);

        const boundary = document.createElement('p');
        boundary.className = 'gsi-note gsi-note-muted';
        boundary.textContent = 'Verified ownership lets friends confirm which server they reached. '
            + 'It does not grant access to private layers, inventory, files, or administrative '
            + 'operations — space permissions and signed file capabilities still decide those.';
        section.appendChild(boundary);
        return section;
    }

    _showInvite(invite) {
        if (!this._status || !invite?.token) return;
        // The token is shown once and never persisted in plaintext anywhere,
        // so it has to be copyable from here.
        const port = this.state?.publicMesh?.port
            || this.state?.publicMeshSettings?.port
            || 4312;
        const link = `grid://connect?host=<this server's address>&port=${port}`
            + `&key=${invite.fingerprint}&token=${invite.token}`;
        this._status.textContent = '';
        this._status.className = 'gsi-status';
        const note = document.createElement('div');
        note.textContent = `Single-use invite, valid until ${new Date(invite.expiresAt).toLocaleTimeString()}. `
            + 'Replace the host with the address your peer can reach:';
        const field = document.createElement('textarea');
        field.className = 'gsi-invite';
        field.readOnly = true;
        field.rows = 3;
        field.value = link;
        field.onclick = () => field.select?.();
        this._status.append(note, field);
    }

    _renderPublicMesh() {
        const section = document.createElement('section');
        section.className = 'gsi-section';
        const settings = this.state.publicMeshSettings ?? { enabled: false, port: 4312 };
        const listener = this.state.publicMesh ?? null;

        const label = document.createElement('label');
        label.className = 'gsi-toggle';
        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.checked = settings.enabled === true;
        toggle.disabled = this.state.publicMeshEnvForced === true;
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
                + 'Your router still has to forward the port.';
        section.appendChild(note);

        // The switch reads like "open to the Internet", so say plainly that
        // it is not: an exposed port still admits only invited or already
        // trusted servers.
        const admission = document.createElement('p');
        admission.className = 'gsi-note gsi-note-muted';
        admission.textContent = 'Turning this on does not let strangers in. A server connecting to yours '
            + 'must redeem a pairing invite you created, or be one you already connected out to and '
            + 'trusted. Anything else is refused.';
        section.appendChild(admission);
        if (this.state.allowedServers) {
            section.appendChild(this._row('Servers allowed to call in',
                String(this.state.allowedServers)));
        }

        if (listener?.enabled) {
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
        port.disabled = this.state.publicMeshEnvForced === true;
        portRow.append(portLabel, port);
        section.appendChild(portRow);

        const apply = this._button('Apply', {
            onClick: () => this.network.setPublicMeshSettings({
                enabled: toggle.checked,
                port: Number(port.value) || 4312,
                certPath: settings.certPath ?? null,
                keyPath: settings.keyPath ?? null
            })
        });
        apply.disabled = this.state.publicMeshEnvForced === true;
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
`;
