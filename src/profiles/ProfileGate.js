import {
    GRID_AUTHOR,
    GRID_PRODUCT_NAME,
    GRID_VERSION
} from '../core/appInfo.js';

export class ProfileGate {
    constructor(manager, documentRef = document) {
        this.manager = manager;
        this.document = documentRef;
        this.root = null;
        this.panel = null;
        this.discoverSwitch = null;
        this.mobileRow = null;
        this.mobileSwitch = null;
        this.mobilePort = null;
        this.switchNote = null;
        this._resolve = null;
        this._busy = false;
        this._notice = '';
        // Display state for the corner switch. Until the user touches it the
        // switch follows whichever profile the panel is currently offering, so
        // it shows that profile's saved preference rather than a guess.
        this._discoverable = true;
        this._discoverableTouched = false;
        this._discoverRequest = 0;
        // Machine-wide, unlike discoverability: null until the backend answers
        // and the switch stays hidden while it is. One in-flight write at a
        // time; the switch paints the server's confirmed answer, not a hope.
        this._mobileAccess = null;
        this._mobileAccessPort = null;
        this._mobileBusy = false;
    }

    setNotice(message) {
        this._notice = String(message || '');
    }

    open({ action = null } = {}) {
        this._mount();
        // Profile vaults and message signing need crypto.subtle, which the
        // browser withholds outside secure contexts. That is exactly the shape
        // of a phone opening a plain-HTTP LAN address, so explain the working
        // path instead of failing deep inside key derivation.
        if (globalThis.isSecureContext === false || !globalThis.crypto?.subtle) {
            this._renderInsecureContext();
            return new Promise((resolve) => { this._resolve = resolve; });
        }
        // A launch flag is an explicit instruction, so the switch shows it and
        // stops following the selected profile's saved preference.
        const launched = this.manager?.getPendingDiscoverable?.() ?? null;
        if (launched !== null) this._setDiscoverable(launched, { touched: true });
        this._syncMobileAccess();
        if (action === 'create') this._renderCreate();
        else if (!this.manager.getProfiles().length && this.manager.getLegacyProfile()) this._renderLegacy();
        else if (!this.manager.getProfiles().length) this._renderCreate({ firstRun: true });
        else this._renderPicker();
        return new Promise((resolve) => { this._resolve = resolve; });
    }

    showFatalError(error) {
        if (!this.root) this._mount();
        // Nothing the switches write could survive an unreachable profile
        // store, so they do not pretend to be usable here.
        this.discoverRow?.remove?.();
        this.discoverRow = null;
        this.discoverSwitch = null;
        this.mobileRow?.remove?.();
        this.mobileRow = null;
        this.mobileSwitch = null;
        this.mobilePort = null;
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
        const header = this.document.createElement('div');
        header.className = 'profile-header';
        const brand = this.document.createElement('div');
        brand.className = 'profile-brand';
        brand.textContent = GRID_PRODUCT_NAME.toUpperCase();
        // Mobile access sits above Discoverable: the machine-wide switch over
        // the per-profile one. Both live outside the panel so they survive
        // every view change.
        const switches = this.document.createElement('div');
        switches.className = 'profile-switches';
        const note = this.document.createElement('div');
        note.className = 'profile-switch-note';
        this.switchNote = note;
        switches.append(this._buildMobileSwitch(), this._buildDiscoverSwitch(), note);
        header.append(brand, switches);
        shell.appendChild(header);
        this.panel = this.document.createElement('div');
        this.panel.className = 'profile-panel';
        shell.appendChild(this.panel);
        const about = this.document.createElement('footer');
        about.className = 'profile-about';
        about.textContent = `${GRID_PRODUCT_NAME} ${GRID_VERSION} · Made by ${GRID_AUTHOR}`;
        shell.appendChild(about);
        this.root.appendChild(shell);
        this.document.body.appendChild(this.root);
        this._injectStyles();
    }

    // Machine-wide Mobile access: while Grid runs, phones and other devices on
    // the user's own network or tailnet may open it. Shared by every profile,
    // stored with the backend, and enforced by the server's own guards — the
    // switch here only reads and writes that one setting.
    _buildMobileSwitch() {
        const row = this.document.createElement('div');
        row.className = 'profile-discover profile-mobile';
        row.title = 'Let phones and other devices on your own network or tailnet open '
            + 'this Grid while it runs — over HTTPS, for example through Tailscale Serve. '
            + 'One setting for this whole machine, shared by every profile. '
            + 'Turn it on only on networks you trust.';
        // Hidden until the backend confirms it supports the setting.
        row.style.display = 'none';

        const label = this.document.createElement('span');
        label.className = 'profile-discover-label';
        label.textContent = 'Mobile access';

        const port = this.document.createElement('span');
        port.className = 'profile-mobile-port';
        port.style.display = 'none';

        const button = this.document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'switch');
        const knob = this.document.createElement('span');
        knob.className = 'profile-discover-knob';
        button.appendChild(knob);
        button.onclick = () => this._setMobileAccess(this._mobileAccess !== true);

        row.append(label, port, button);
        this.mobileRow = row;
        this.mobileSwitch = button;
        this.mobilePort = port;
        this._paintMobileSwitch();
        return row;
    }

    _syncMobileAccess() {
        const read = this.manager?.readMobileAccessInfo
            ? Promise.resolve(this.manager.readMobileAccessInfo())
            : Promise.resolve(this.manager?.readMobileAccess?.());
        return read
            .catch(() => null)
            .then((state) => {
                if (state === null || state === undefined || !this.mobileRow) return;
                if (typeof state === 'object') {
                    this._mobileAccess = state.mobileAccess === true;
                    this._mobileAccessPort = Number.isInteger(state.localHttps?.port)
                        ? state.localHttps.port
                        : null;
                } else {
                    this._mobileAccess = state === true;
                    this._mobileAccessPort = null;
                }
                this.mobileRow.style.display = '';
                this._paintMobileSwitch();
            });
    }

    async _setMobileAccess(value) {
        if (this._mobileBusy || !this.mobileSwitch) return;
        this._mobileBusy = true;
        this.mobileSwitch.disabled = true;
        this._setSwitchNote('');
        try {
            this._mobileAccess = await this.manager.setMobileAccess(value === true);
            this._setSwitchNote(this._mobileAccess
                ? 'Mobile access is on for this machine while Grid runs.'
                : '');
        } catch (error) {
            // The server refuses remote writers; only the host machine's own
            // renderer may flip its switch.
            this._setSwitchNote(error?.message || 'Mobile access could not be changed');
        } finally {
            this._mobileBusy = false;
            if (this.mobileSwitch) {
                this.mobileSwitch.disabled = false;
                this._paintMobileSwitch();
            }
        }
    }

    _paintMobileSwitch() {
        const button = this.mobileSwitch;
        if (!button) return;
        const on = this._mobileAccess === true;
        const httpsPort = Number.isInteger(this._mobileAccessPort)
            ? this._mobileAccessPort
            : null;
        button.className = `profile-discover-switch${on ? ' on' : ''}`;
        button.setAttribute('aria-checked', on ? 'true' : 'false');
        button.setAttribute('aria-label', on
            ? `Mobile access is on${httpsPort ? ` at HTTPS port ${httpsPort}` : ''}: devices on your network or tailnet can open this Grid. Turn off to make it loopback-only.`
            : 'Mobile access off: only this machine can open Grid. Turn on to allow your own devices.');
        if (this.mobilePort) {
            this.mobilePort.textContent = on && httpsPort
                ? `HTTPS ${httpsPort}`
                : '';
            this.mobilePort.style.display = this.mobilePort.textContent ? '' : 'none';
        }
    }

    _setSwitchNote(message) {
        if (this.switchNote) this.switchNote.textContent = String(message || '');
    }

    // A remote page reached over plain HTTP: the whole profile system is
    // unusable there, so say why and name the path that works instead of
    // failing inside key derivation with a TypeError.
    _renderInsecureContext() {
        this.mobileRow?.remove?.();
        this.discoverRow?.remove?.();
        this.mobileRow = null;
        this.mobileSwitch = null;
        this.mobilePort = null;
        this.discoverRow = null;
        this.discoverSwitch = null;
        this._resetPanel();
        this._heading(
            'Grid needs a secure connection',
            'Profiles are protected with cryptography the browser only enables on '
            + 'secure origins, and this page was opened over plain HTTP.'
        );
        const advice = this.document.createElement('p');
        advice.className = 'profile-note';
        advice.textContent = 'Open this Grid through an HTTPS proxy such as '
            + 'Tailscale Serve, then retry. If this Grid is also offering direct '
            + 'HTTPS, its certificate setup options will appear below.';
        this.panel.appendChild(advice);
        const localHttps = this.document.createElement('div');
        localHttps.className = 'profile-local-https';
        localHttps.style.display = 'none';
        this.panel.appendChild(localHttps);
        void this._loadLocalHttpsAdvice(localHttps, advice);
        const retry = this._button('Retry', 'primary');
        retry.onclick = () => globalThis.location?.reload?.();
        this.panel.appendChild(retry);
    }

    async _loadLocalHttpsAdvice(container, advice) {
        const info = await Promise.resolve(this.manager?.readMobileAccessInfo?.())
            .catch(() => null);
        if (!container?.parentElement || !info?.localHttps) return;

        let current;
        try {
            current = new URL(globalThis.location?.href);
        } catch {
            return;
        }
        const secure = new URL(current.href);
        const currentHostname = current.hostname
            .replace(/^\[|\]$/g, '')
            .toLowerCase();
        const certificateDns = info.localHttps.certificateHosts?.dns || [];
        const certificateIps = info.localHttps.certificateHosts?.ips || [];
        const certificateNames = new Set(
            [...certificateDns, ...certificateIps].map((value) =>
                String(value).toLowerCase())
        );
        let changedHostname = false;
        if (!certificateNames.has(currentHostname)) {
            const nonLoopback = certificateIps.filter((address) =>
                address !== '127.0.0.1' && address !== '::1');
            const tailnetAddress = nonLoopback.find((address) => {
                if (address.toLowerCase().startsWith('fd7a:115c:a1e0:')) return true;
                const parts = address.split('.').map(Number);
                return parts.length === 4
                    && parts[0] === 100
                    && parts[1] >= 64
                    && parts[1] <= 127;
            });
            const fallback = currentHostname.endsWith('.ts.net')
                ? (tailnetAddress || nonLoopback[0])
                : nonLoopback[0];
            if (!fallback) return;
            secure.hostname = fallback.includes(':') ? `[${fallback}]` : fallback;
            changedHostname = true;
        }
        secure.protocol = 'https:';
        secure.port = String(info.localHttps.port);
        const caUrl = new URL(info.localHttps.caPath, current.href);

        const steps = this.document.createElement('p');
        steps.className = 'profile-note profile-local-https-copy';
        steps.textContent = 'Install and explicitly trust the Grid Local HTTPS CA, '
            + 'then return here and open secure Grid. The CA private key stays in '
            + 'this Grid installation.'
            + (changedHostname
                ? ' The secure link uses a private IP covered by the certificate.'
                : '');
        const deviceHelp = this.document.createElement('p');
        deviceHelp.className = 'profile-note profile-local-https-help';
        deviceHelp.textContent = 'iPhone/iPad: install the downloaded profile in '
            + 'Settings → General → VPN & Device Management, then enable full trust '
            + 'in Settings → General → About → Certificate Trust Settings. On other '
            + 'devices, use the system CA-certificate install flow.';

        const actions = this.document.createElement('div');
        actions.className = 'profile-actions';
        const certificate = this.document.createElement('a');
        certificate.className = 'profile-button secondary';
        certificate.href = caUrl.href;
        certificate.textContent = '1. Download local certificate';
        const openSecure = this.document.createElement('a');
        openSecure.className = 'profile-button primary';
        openSecure.href = secure.href;
        openSecure.textContent = '2. Open secure Grid';
        actions.append(certificate, openSecure);

        container.replaceChildren(steps, deviceHelp, actions);
        if (info.localHttps.caFingerprint) {
            const fingerprint = this.document.createElement('p');
            fingerprint.className = 'profile-ca-fingerprint';
            fingerprint.textContent = `CA SHA-256 ${info.localHttps.caFingerprint}`;
            container.appendChild(fingerprint);
        }
        if (advice?.parentElement) {
            advice.textContent = 'This Grid can provide a direct HTTPS connection. '
                + 'Trust its private local certificate on this device once, then open '
                + 'the secure address below. Tailscale Serve remains an alternative '
                + 'that needs no certificate installation.';
        }
        container.style.display = '';
    }

    // The switch lives outside the panel so it survives every view change, and
    // so a profile can be made discoverable — or hidden — before its identity
    // is ever unlocked.
    _buildDiscoverSwitch() {
        const row = this.document.createElement('div');
        row.className = 'profile-discover';
        row.title = 'Whether other people on this network can find you as soon as you enter. '
            + 'Grid remembers this for the profile you open, and the Network panel can change it later.';

        const label = this.document.createElement('span');
        label.className = 'profile-discover-label';
        label.textContent = 'Discoverable';

        const button = this.document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'switch');
        const knob = this.document.createElement('span');
        knob.className = 'profile-discover-knob';
        button.appendChild(knob);
        button.onclick = () => this._setDiscoverable(!this._discoverable, { touched: true });

        row.append(label, button);
        this.discoverRow = row;
        this.discoverSwitch = button;
        this._paintDiscoverSwitch();
        return row;
    }

    _setDiscoverable(value, { touched = false } = {}) {
        this._discoverable = value === true;
        if (touched) {
            this._discoverableTouched = true;
            this.manager?.setPendingDiscoverable?.(this._discoverable);
        }
        this._paintDiscoverSwitch();
    }

    _paintDiscoverSwitch() {
        const button = this.discoverSwitch;
        if (!button) return;
        button.className = `profile-discover-switch${this._discoverable ? ' on' : ''}`;
        button.setAttribute('aria-checked', this._discoverable ? 'true' : 'false');
        button.setAttribute('aria-label', this._discoverable
            ? 'Discoverable on entry. Turn off to enter hidden.'
            : 'Hidden on entry. Turn on to be discoverable.');
    }

    // Follows the profile the current view would open, and falls back to Grid's
    // default when that view opens a profile with no stored preference. A stale
    // read from an earlier view must never repaint a later one, hence the
    // request token.
    _syncDiscoverTarget(target = {}) {
        const token = ++this._discoverRequest;
        if (this._discoverableTouched) return Promise.resolve();
        return Promise.resolve(this.manager?.readStartupDiscoverable?.(target))
            .catch(() => null)
            .then((saved) => {
                if (token !== this._discoverRequest || this._discoverableTouched) return;
                this._setDiscoverable(saved === null || saved === undefined ? true : saved);
            });
    }

    _renderPicker(message = '') {
        this._resetPanel();
        this._heading('Choose a profile', 'Unlock a local identity, or enter as a guest without a password.');
        this._renderNotice();
        this._syncDiscoverTarget({ profileId: this.manager?.getLastUsedProfileId?.() || null });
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
            // A guest card enters straight from here, so the switch has to
            // describe that profile before the click rather than after it. A
            // password card reaches its own view, which syncs there anyway.
            button.onpointerenter = () => this._syncDiscoverTarget({ profileId: profile.id });
            button.onfocus = () => this._syncDiscoverTarget({ profileId: profile.id });
            button.onclick = profile.guest
                ? () => this._run(button, status, null, async () => {
                    const session = await this.manager.unlockGuestProfile(profile.id);
                    this._finish(session);
                }, (error) => {
                    if (error?.code !== 'PROFILE_PASSWORD_REQUIRED') return false;
                    this._renderUnlock(profile);
                    return true;
                })
                : () => {
                    this._syncDiscoverTarget({ profileId: profile.id });
                    return this._run(button, status, 'Opening…', async () => {
                        const session = await this.manager.trySessionTimedUnlock(profile.id);
                        if (session) this._finish(session);
                        else this._renderUnlock(profile);
                    });
                };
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
            // This button only exists when there is no guest profile yet, so
            // the session it starts begins at Grid's default.
            guest.onpointerenter = () => this._syncDiscoverTarget();
            guest.onfocus = () => this._syncDiscoverTarget();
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
        this._syncDiscoverTarget({ profileId: profile.id });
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
        this._renderNotice();
        // A profile that does not exist yet has nothing stored, so the switch
        // shows the default this creation will actually connect with.
        this._syncDiscoverTarget();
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
        // Securing keeps the settings this install already wrote, including
        // whatever it last chose here.
        this._syncDiscoverTarget({ legacy: true });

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
        this.discoverRow = null;
        this.discoverSwitch = null;
        this.mobileRow = null;
        this.mobileSwitch = null;
        this.mobilePort = null;
        this.switchNote = null;
        resolve?.(session);
    }

    _resetPanel() {
        this.panel.replaceChildren();
    }

    // Shown once, for something that happened before this view existed — a
    // guest launch that could not open its profile, for instance.
    _renderNotice() {
        const notice = this._notice;
        this._notice = '';
        if (notice) this._status(notice, 'error');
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
            .profile-header { display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:12px;margin:0 0 18px 4px; }
            .profile-brand { color:#fff;font-size:19px;font-weight:800;letter-spacing:3px; }
            .profile-switches { display:flex;flex-direction:column;align-items:flex-end;gap:8px; }
            .profile-switch-note { max-width:280px;color:rgba(190,240,255,.75);font-size:11px;line-height:1.45;text-align:right; }
            .profile-switch-note:empty { display:none; }
            .profile-discover { display:flex;align-items:center;gap:9px;padding:5px 6px 5px 12px;border:1px solid rgba(255,255,255,.1);border-radius:999px;background:rgba(22,22,28,.9); }
            .profile-discover-label { color:rgba(255,255,255,.55);font-size:12px;font-weight:600; }
            .profile-mobile-port { padding:2px 6px;border:1px solid rgba(129,140,248,.38);border-radius:999px;background:rgba(99,102,241,.12);color:#c7d2fe;font:700 10px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.03em; }
            .profile-discover-switch { position:relative;box-sizing:border-box;width:38px;height:22px;padding:0;border:1px solid rgba(255,255,255,.18);border-radius:999px;background:rgba(0,0,0,.35);cursor:pointer;transition:background .15s,border-color .15s; }
            .profile-discover-switch:hover,.profile-discover-switch:focus-visible { border-color:rgba(129,140,248,.7);outline:none; }
            .profile-discover-switch.on { background:#6366f1;border-color:#6366f1; }
            .profile-discover-knob { position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:rgba(255,255,255,.7);transition:transform .15s,background .15s; }
            .profile-discover-switch.on .profile-discover-knob { transform:translateX(16px);background:#fff; }
            .profile-panel { padding:30px;border:1px solid rgba(255,255,255,.1);border-radius:16px;background:rgba(22,22,28,.94);box-shadow:0 28px 80px rgba(0,0,0,.48); }
            .profile-about { margin:14px 4px 0;color:rgba(255,255,255,.38);font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;text-align:center;letter-spacing:.02em; }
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
            a.profile-button { box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;text-decoration:none; }
            .profile-button:hover:not(:disabled),.profile-button:focus-visible { background:rgba(255,255,255,.14);outline:none; }
            .profile-button.primary { background:#6366f1;border-color:#6366f1; }
            .profile-button.primary:hover:not(:disabled) { background:#4f46e5; }
            .profile-button.secondary { background:transparent; }
            .profile-button.quiet { min-height:auto;padding:2px 0;border:0;background:transparent;color:#a5b4fc; }
            .profile-button:disabled { opacity:.55;cursor:wait; }
            .profile-form { display:flex;flex-direction:column;gap:15px; }
            .profile-field { display:flex;flex-direction:column;gap:6px;color:rgba(255,255,255,.64);font-size:12px;font-weight:600; }
            /* iOS magnifies focused controls whose computed text size is below
               16px, regardless of viewport width. Keep keyboard autofocus
               without changing Grid's visual viewport scale. */
            .profile-field input { box-sizing:border-box;width:100%;padding:11px 12px;border:1px solid rgba(255,255,255,.14);border-radius:7px;background:rgba(0,0,0,.28);color:#fff;font:16px inherit;outline:none; }
            .profile-field input:focus { border-color:#818cf8;box-shadow:0 0 0 3px rgba(99,102,241,.16); }
            .profile-field input::placeholder { color:rgba(255,255,255,.27); }
            .profile-status { min-height:18px;color:#fca5a5;font-size:12px;line-height:1.45; }
            .profile-status:empty { display:none; }
            .profile-status.success { color:#86efac;margin-bottom:12px; }
            .profile-note { margin:18px 0 0;color:rgba(255,255,255,.4);font-size:12px;line-height:1.5; }
            .profile-local-https { margin:14px 0 18px;padding:14px;border:1px solid rgba(99,102,241,.3);border-radius:9px;background:rgba(99,102,241,.08); }
            .profile-local-https-copy { margin:0;color:rgba(255,255,255,.62); }
            .profile-local-https-help { margin:8px 0 0;color:rgba(255,255,255,.46); }
            .profile-ca-fingerprint { overflow-wrap:anywhere;margin:10px 0 0;color:rgba(255,255,255,.38);font:10px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace; }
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
