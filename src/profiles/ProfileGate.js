export class ProfileGate {
    constructor(manager, documentRef = document) {
        this.manager = manager;
        this.document = documentRef;
        this.root = null;
        this.panel = null;
        this._resolve = null;
        this._busy = false;
    }

    open({ action = null } = {}) {
        this._mount();
        if (action === 'create') this._renderCreate();
        else if (!this.manager.getProfiles().length && this.manager.getLegacyProfile()) this._renderLegacy();
        else if (!this.manager.getProfiles().length) this._renderCreate({ firstRun: true });
        else this._renderPicker();
        return new Promise((resolve) => { this._resolve = resolve; });
    }

    showFatalError(error) {
        if (!this.root) this._mount();
        this._resetPanel();
        this._heading('Grid could not open profiles', 'The local profile store is unavailable, so Grid stayed offline and did not load an identity.');
        const status = this._status(error?.message || 'Unknown profile storage error', 'error');
        status.style.display = 'block';
        const retry = this._button('Retry', 'primary');
        retry.onclick = () => globalThis.location?.reload?.();
        this.panel.appendChild(retry);
    }

    _mount() {
        this.document.getElementById('grid-profile-gate')?.remove();
        this.document.getElementById('grid-profile-gate-styles')?.remove();

        this.root = this.document.createElement('main');
        this.root.id = 'grid-profile-gate';
        this.root.className = 'profile-gate';
        this.root.setAttribute('aria-label', 'Grid profiles');

        const shell = this.document.createElement('section');
        shell.className = 'profile-shell';
        const brand = this.document.createElement('div');
        brand.className = 'profile-brand';
        brand.textContent = 'GRID OS';
        shell.appendChild(brand);
        this.panel = this.document.createElement('div');
        this.panel.className = 'profile-panel';
        shell.appendChild(this.panel);
        this.root.appendChild(shell);
        this.document.body.appendChild(this.root);
        this._injectStyles();
    }

    _renderPicker(message = '') {
        this._resetPanel();
        this._heading('Choose a profile', 'Unlock a local identity, or enter as a guest without a password.');
        const status = this._status(message, message ? 'success' : 'error');

        const profiles = [...this.manager.getProfiles()].sort((a, b) =>
            (b.lastUsed || 0) - (a.lastUsed || 0));
        const list = this.document.createElement('div');
        list.className = 'profile-list';
        for (const profile of profiles) {
            const button = this.document.createElement('button');
            button.type = 'button';
            button.className = 'profile-card';
            button.style.setProperty('--profile-color', profile.color || '#6366f1');
            button.setAttribute('aria-label', profile.guest
                ? `Enter ${profile.name} without a password`
                : `Unlock ${profile.name}`);

            const text = this.document.createElement('span');
            text.className = 'profile-card-copy';
            const name = this.document.createElement('strong');
            name.textContent = profile.name;
            if (profile.guest) {
                const badge = this.document.createElement('small');
                badge.className = 'profile-guest-badge';
                badge.textContent = 'GUEST';
                name.append(' ', badge);
            }
            const identity = this.document.createElement('span');
            identity.textContent = `Identity ${this._fingerprint(profile.publicKey)}`;
            text.append(name, identity);
            const used = this.document.createElement('span');
            used.className = 'profile-card-used';
            used.textContent = profile.lastUsed ? this._formatWhen(profile.lastUsed) : 'Not used yet';
            button.append(text, used);
            button.onclick = profile.guest
                ? () => this._run(button, status, null, async () => {
                    const session = await this.manager.unlockGuestProfile(profile.id);
                    this._finish(session);
                }, (error) => {
                    if (error?.code !== 'PROFILE_PASSWORD_REQUIRED') return false;
                    this._renderUnlock(profile);
                    return true;
                })
                : () => this._renderUnlock(profile);
            list.appendChild(button);
        }
        this.panel.appendChild(list);

        const legacy = this.manager.getLegacyProfile();
        if (legacy) {
            const legacyButton = this._button('Secure existing legacy profile', 'secondary');
            legacyButton.onclick = () => this._renderLegacy();
            this.panel.appendChild(legacyButton);
        }

        const actions = this.document.createElement('div');
        actions.className = 'profile-actions';
        const create = this._button('Make New Profile', 'primary');
        create.onclick = () => this._renderCreate();
        const guest = profiles.some((profile) => profile.guest)
            ? null
            : this._button('Continue as Guest', 'secondary');
        if (guest) {
            guest.onclick = () => this._run(guest, status, 'Entering…', async () => {
                const session = await this.manager.enterGuestProfile();
                this._finish(session);
            });
        }
        const importButton = this._button('Import Backup', 'secondary');
        const input = this.document.createElement('input');
        input.type = 'file';
        input.accept = '.grid-profile,.json,application/json';
        input.hidden = true;
        input.addEventListener('change', () => this._importFile(input.files?.[0]));
        importButton.onclick = () => input.click();
        actions.append(create);
        if (guest) actions.append(guest);
        actions.append(importButton, input);
        this.panel.appendChild(actions);
    }

    _renderUnlock(profile) {
        this._resetPanel();
        this._backButton(() => this._renderPicker());
        this._heading(profile.name, `Unlock identity ${this._fingerprint(profile.publicKey)}`);
        const form = this.document.createElement('form');
        form.className = 'profile-form';
        const password = this._input('Password', 'password', 'Profile password');
        password.input.autocomplete = 'current-password';
        const status = this._status('', 'error');
        const submit = this._button('Unlock Profile', 'primary');
        submit.type = 'submit';
        form.append(password.row, status, submit);
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            await this._run(submit, status, 'Unlocking…', async () => {
                const session = await this.manager.unlockProfile(profile.id, password.input.value);
                password.input.value = '';
                this._finish(session);
            });
        });
        this.panel.appendChild(form);
        queueMicrotask(() => password.input.focus());
    }

    _renderCreate({ firstRun = false } = {}) {
        this._resetPanel();
        if (!firstRun && (this.manager.getProfiles().length || this.manager.getLegacyProfile())) {
            this._backButton(() => this._renderPicker());
        }
        this._heading(
            firstRun ? 'Create your Grid profile' : 'Make a new profile',
            'This password encrypts the signing identity stored on this machine.'
        );
        const form = this.document.createElement('form');
        form.className = 'profile-form';
        const name = this._input('Display name', 'text', 'How others will see you');
        name.input.maxLength = 32;
        name.input.autocomplete = 'nickname';
        const password = this._input('Password', 'password', 'At least 10 characters');
        password.input.autocomplete = 'new-password';
        const confirm = this._input('Confirm password', 'password', 'Enter it again');
        confirm.input.autocomplete = 'new-password';
        const status = this._status('', 'error');
        const submit = this._button('Create and Enter Grid', 'primary');
        submit.type = 'submit';
        form.append(name.row, password.row, confirm.row, status, submit);
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (password.input.value !== confirm.input.value) {
                status.textContent = 'Passwords do not match';
                return;
            }
            await this._run(submit, status, 'Creating identity…', async () => {
                const session = await this.manager.createProfile({
                    name: name.input.value,
                    password: password.input.value
                });
                password.input.value = '';
                confirm.input.value = '';
                this._finish(session);
            });
        });
        this.panel.appendChild(form);
        const guestStatus = this._status('', 'error');
        const guestAction = this.document.createElement('div');
        guestAction.className = 'profile-guest-action';
        const separator = this.document.createElement('span');
        separator.textContent = 'or';
        const guest = this._button('Continue as Guest', 'secondary');
        guest.onclick = () => this._run(guest, guestStatus, 'Entering…', async () => {
            const session = await this.manager.enterGuestProfile();
            this._finish(session);
        });
        guestAction.append(separator, guest);
        this.panel.append(guestStatus, guestAction);
        const note = this.document.createElement('p');
        note.className = 'profile-note';
        note.textContent = 'Guests reopen without a password and can be upgraded later from the Cyberdeck. Grid cannot reset a forgotten profile password.';
        this.panel.appendChild(note);
        queueMicrotask(() => name.input.focus());
    }

    _renderLegacy() {
        const legacy = this.manager.getLegacyProfile();
        if (!legacy) return this._renderPicker();
        this._resetPanel();
        if (this.manager.getProfiles().length) this._backButton(() => this._renderPicker());
        this._heading('Secure your existing profile', 'Keep the same public identity and personal world, but move the private key into an encrypted vault.');

        const summary = this.document.createElement('div');
        summary.className = 'profile-legacy-summary';
        const name = this.document.createElement('strong');
        name.textContent = legacy.name || 'Existing Grid profile';
        const key = this.document.createElement('span');
        key.textContent = `Identity ${this._fingerprint(legacy.publicKey)}`;
        summary.append(name, key);
        this.panel.appendChild(summary);

        const form = this.document.createElement('form');
        form.className = 'profile-form';
        const password = this._input('New password', 'password', 'At least 10 characters');
        password.input.autocomplete = 'new-password';
        const confirm = this._input('Confirm password', 'password', 'Enter it again');
        confirm.input.autocomplete = 'new-password';
        const status = this._status('', 'error');
        const submit = this._button('Secure and Enter Grid', 'primary');
        submit.type = 'submit';
        form.append(password.row, confirm.row, status, submit);
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (password.input.value !== confirm.input.value) {
                status.textContent = 'Passwords do not match';
                return;
            }
            await this._run(submit, status, 'Encrypting existing identity…', async () => {
                const session = await this.manager.secureLegacyProfile(password.input.value);
                password.input.value = '';
                confirm.input.value = '';
                this._finish(session);
            });
        });
        this.panel.appendChild(form);
    }

    async _importFile(file) {
        if (!file) return;
        try {
            const backup = JSON.parse(await file.text());
            const profile = await this.manager.importProfile(backup);
            this._renderPicker(`${profile.name} was imported. Select it to unlock.`);
        } catch (error) {
            this._renderPicker();
            this._status(error?.message || 'Could not import that profile', 'error');
        }
    }

    async _run(button, status, busyLabel, work, onError = null) {
        if (this._busy) return;
        this._busy = true;
        const original = button.textContent;
        button.disabled = true;
        if (busyLabel) button.textContent = busyLabel;
        status.textContent = '';
        await this._nextPaint();
        try {
            await work();
        } catch (error) {
            if (!onError?.(error)) {
                status.textContent = error?.message || 'Something went wrong';
            }
        } finally {
            this._busy = false;
            if (button.isConnected) {
                button.disabled = false;
                if (busyLabel) button.textContent = original;
            }
        }
    }

    // Yields so the busy label can paint before key derivation blocks the
    // thread. Hidden tabs never fire requestAnimationFrame, so the timeout
    // fallback keeps profile actions from parking forever in background tabs.
    _nextPaint(timeoutMs = 100) {
        return new Promise((resolve) => {
            let settled = false;
            const settle = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(settle, timeoutMs);
            globalThis.requestAnimationFrame?.(settle);
        });
    }

    _finish(session) {
        const resolve = this._resolve;
        this._resolve = null;
        this.root?.remove();
        this.document.getElementById('grid-profile-gate-styles')?.remove();
        this.root = null;
        resolve?.(session);
    }

    _resetPanel() {
        this.panel.replaceChildren();
    }

    _heading(title, description) {
        const heading = this.document.createElement('h1');
        heading.textContent = title;
        const copy = this.document.createElement('p');
        copy.className = 'profile-description';
        copy.textContent = description;
        this.panel.append(heading, copy);
    }

    _backButton(action) {
        const button = this._button('Back to profiles', 'quiet');
        button.classList.add('profile-back');
        button.onclick = action;
        this.panel.appendChild(button);
    }

    _input(label, type, placeholder) {
        const row = this.document.createElement('label');
        row.className = 'profile-field';
        const text = this.document.createElement('span');
        text.textContent = label;
        const input = this.document.createElement('input');
        input.type = type;
        input.placeholder = placeholder;
        input.required = true;
        row.append(text, input);
        return { row, input };
    }

    _button(label, variant) {
        const button = this.document.createElement('button');
        button.type = 'button';
        button.className = `profile-button ${variant || ''}`.trim();
        button.textContent = label;
        return button;
    }

    _status(message, kind) {
        const status = this.document.createElement('div');
        status.className = `profile-status ${kind || ''}`.trim();
        status.setAttribute('role', 'status');
        status.textContent = message;
        this.panel.appendChild(status);
        return status;
    }

    _fingerprint(publicKey) {
        const key = String(publicKey || '');
        if (!key) return 'Unavailable';
        return `${key.slice(0, 10)}…${key.slice(-6)}`;
    }

    _formatWhen(value) {
        const date = new Date(value);
        const today = new Date();
        if (date.toDateString() === today.toDateString()) {
            return `Used ${date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
        }
        return `Used ${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
    }

    _injectStyles() {
        const style = this.document.createElement('style');
        style.id = 'grid-profile-gate-styles';
        style.textContent = `
            .profile-gate { position:fixed;inset:0;z-index:50000;display:grid;place-items:center;overflow:auto;padding:32px;box-sizing:border-box;background:radial-gradient(circle at 50% 15%,rgba(99,102,241,.16),transparent 34%),#09090c;color:#fff;font-family:'Inter',system-ui,sans-serif; }
            .profile-shell { width:min(620px,100%); }
            .profile-brand { margin:0 0 18px 4px;color:#fff;font-size:19px;font-weight:800;letter-spacing:3px; }
            .profile-panel { padding:30px;border:1px solid rgba(255,255,255,.1);border-radius:16px;background:rgba(22,22,28,.94);box-shadow:0 28px 80px rgba(0,0,0,.48); }
            .profile-panel h1 { margin:0;font-size:27px;font-weight:500;letter-spacing:-.02em; }
            .profile-description { margin:9px 0 24px;color:rgba(255,255,255,.58);font-size:14px;line-height:1.55; }
            .profile-list { display:flex;flex-direction:column;gap:10px;margin-bottom:18px; }
            .profile-card { width:100%;display:flex;align-items:center;justify-content:space-between;gap:18px;padding:16px 18px;border:1px solid rgba(255,255,255,.1);border-left:3px solid var(--profile-color);border-radius:10px;background:rgba(0,0,0,.22);color:#fff;text-align:left;cursor:pointer; }
            .profile-card:hover,.profile-card:focus-visible { border-color:rgba(129,140,248,.7);background:rgba(99,102,241,.11);outline:none; }
            .profile-card-copy { min-width:0;display:flex;flex-direction:column;gap:5px; }
            .profile-card-copy strong { overflow:hidden;text-overflow:ellipsis;font-size:16px; }
            .profile-guest-badge { display:inline-block;padding:2px 5px;border:1px solid rgba(129,140,248,.45);border-radius:4px;color:#c7d2fe;font:700 9px ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;vertical-align:2px; }
            .profile-card-copy span,.profile-card-used { color:rgba(255,255,255,.47);font:12px ui-monospace,SFMono-Regular,Menlo,monospace; }
            .profile-card-used { flex-shrink:0;font-family:inherit; }
            .profile-actions { display:flex;flex-wrap:wrap;gap:10px;margin-top:14px; }
            .profile-button { min-height:38px;padding:8px 14px;border:1px solid rgba(255,255,255,.16);border-radius:7px;background:rgba(255,255,255,.07);color:#fff;font:600 13px inherit;cursor:pointer; }
            .profile-button:hover:not(:disabled),.profile-button:focus-visible { background:rgba(255,255,255,.14);outline:none; }
            .profile-button.primary { background:#6366f1;border-color:#6366f1; }
            .profile-button.primary:hover:not(:disabled) { background:#4f46e5; }
            .profile-button.secondary { background:transparent; }
            .profile-button.quiet { min-height:auto;padding:2px 0;border:0;background:transparent;color:#a5b4fc; }
            .profile-button:disabled { opacity:.55;cursor:wait; }
            .profile-form { display:flex;flex-direction:column;gap:15px; }
            .profile-field { display:flex;flex-direction:column;gap:6px;color:rgba(255,255,255,.64);font-size:12px;font-weight:600; }
            .profile-field input { box-sizing:border-box;width:100%;padding:11px 12px;border:1px solid rgba(255,255,255,.14);border-radius:7px;background:rgba(0,0,0,.28);color:#fff;font:14px inherit;outline:none; }
            .profile-field input:focus { border-color:#818cf8;box-shadow:0 0 0 3px rgba(99,102,241,.16); }
            .profile-field input::placeholder { color:rgba(255,255,255,.27); }
            .profile-status { min-height:18px;color:#fca5a5;font-size:12px;line-height:1.45; }
            .profile-status:empty { display:none; }
            .profile-status.success { color:#86efac;margin-bottom:12px; }
            .profile-note { margin:18px 0 0;color:rgba(255,255,255,.4);font-size:12px;line-height:1.5; }
            .profile-guest-action { display:flex;align-items:center;gap:12px;margin-top:4px; }
            .profile-guest-action::before,.profile-guest-action::after { content:'';height:1px;flex:1;background:rgba(255,255,255,.1); }
            .profile-guest-action span { color:rgba(255,255,255,.35);font-size:12px; }
            .profile-legacy-summary { display:flex;flex-direction:column;gap:5px;margin-bottom:18px;padding:15px;border:1px solid rgba(99,102,241,.3);border-radius:9px;background:rgba(99,102,241,.08); }
            .profile-legacy-summary span { color:rgba(255,255,255,.5);font:12px ui-monospace,SFMono-Regular,Menlo,monospace; }
            .profile-back { margin-bottom:20px; }
            @media (max-width:600px) { .profile-gate{padding:16px}.profile-panel{padding:22px}.profile-actions{flex-direction:column}.profile-card{align-items:flex-start;flex-direction:column}.profile-card-used{align-self:flex-start} }
        `;
        this.document.head.appendChild(style);
    }
}
