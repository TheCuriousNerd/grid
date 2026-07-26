// The Escape menu owns the profile session and nothing else. Settings,
// keybinds, widgets, module settings, and the startup space all live in the
// Cyberdeck's Settings tab (C); the one other control here is a shortcut that
// opens that tab rather than a second copy of it.
//
// This menu is still the only caller of profileManager.exitSession, so its
// toggle remains a binding that may never be cleared away. That guard moved
// into the keybind editor with the editor itself — see PROTECTED_ACTIONS in
// SettingsView.js, which protects this action and the Cyberdeck's toggle.
const MENU_TOGGLE_ACTION = 'toggleMainMenu';

export class MainMenu {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get ui() { return this.grid.modules.get('core.ui'); }

    constructor(grid) {
        this.grid = grid;
        this.visible = false;
        this.container = null;
    }

    init() {
        this.setupInput();
        this.createInterface();
        this.injectStyles();
    }

    setupInput() {
        const input = this.grid.modules.get('core.input');
        if (input && input.api) {
            input.api.bind('Escape', MENU_TOGGLE_ACTION);
            this._toggleHandler = () => this.toggle();
            input.api.on(MENU_TOGGLE_ACTION, this._toggleHandler);
        }
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off(MENU_TOGGLE_ACTION, this._toggleHandler);
            this._toggleHandler = null;
        }
        this.container?.remove();
        this.container = null;
        document.getElementById('grid-menu-styles')?.remove();
    }

    toggle() {
        this.visible = !this.visible;
        if (this.container) {
            if (this.visible) {
                this.container.classList.add('visible');
                this._syncProfileName();
            } else {
                this.container.classList.remove('visible');
            }
        }
    }

    createInterface() {
        if (this.container) return;

        this.container = document.createElement('div');
        this.container.id = 'main-menu';
        this.container.className = 'grid-main-menu';

        const card = document.createElement('div');
        card.className = 'mm-card';

        const logo = document.createElement('div');
        logo.className = 'mm-logo';
        logo.textContent = 'GRID OS';
        card.appendChild(logo);

        card.appendChild(this._createProfileSessionPanel());
        card.appendChild(this._createSettingsShortcut());

        // Nothing else opens the moved surfaces from here, so the menu says
        // where they went rather than leaving a dead end.
        const hint = document.createElement('p');
        hint.className = 'mm-hint';
        hint.textContent = 'Settings, keybinds, widgets, and module settings live in the '
            + 'Cyberdeck (C). Spaces and layers live in the Space Map (M).';
        card.appendChild(hint);

        this.container.appendChild(card);
        document.body.appendChild(this.container);
    }

    _createProfileSessionPanel() {
        const section = document.createElement('section');
        section.className = 'mm-profile-session';
        const session = this.grid.profileManager?.getSession?.();
        const profile = session?.profile;

        const label = document.createElement('div');
        label.className = 'mm-profile-label';
        label.textContent = session?.isGuest ? 'Active guest · no password' : 'Active profile';
        const name = document.createElement('strong');
        name.className = 'mm-profile-name';
        name.textContent = profile?.name || 'Local profile';
        section.append(label, name);

        const actions = [
            ['Switch Profile', 'switch'],
            ['Make New Profile', 'create'],
            ['Lock Profile', 'lock']
        ];
        for (const [text, action] of actions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'mm-profile-action' + (action === 'lock' ? ' danger' : '');
            button.textContent = text;
            button.dataset.profileAction = action;
            button.onclick = () => this._handleProfileAction(action);
            section.appendChild(button);
        }
        return section;
    }

    // The menu still owns no settings of its own; this is a jump link into
    // the Cyberdeck's Settings tab so the most common reason to open this
    // menu does not depend on knowing the C keybind.
    _createSettingsShortcut() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mm-settings-shortcut';
        button.dataset.menuAction = 'settings';

        const label = document.createElement('span');
        label.textContent = 'Open Settings';
        const where = document.createElement('span');
        where.className = 'mm-shortcut-where';
        where.textContent = 'Cyberdeck · C';
        button.append(label, where);

        button.onclick = () => this._openSettings();
        return button;
    }

    // Open first, close after: a deck that never opened would otherwise
    // leave the menu dismissed with nothing to show for the click.
    _openSettings() {
        const opened = this.ui?.api?.openCyberdeck?.('settings');
        if (!opened) {
            this.ui?.api?.showNotification?.('Could not open the Cyberdeck', 3000);
            return;
        }
        if (this.visible) this.toggle();
    }

    _syncProfileName() {
        const session = this.grid.profileManager?.getSession?.();
        const name = this.container?.querySelector?.('.mm-profile-name');
        if (name) {
            name.textContent = session?.profile?.name || 'Local profile';
        }
        const label = this.container?.querySelector?.('.mm-profile-label');
        if (label) label.textContent = session?.isGuest ? 'Active guest · no password' : 'Active profile';
    }

    async _handleProfileAction(action) {
        const manager = this.grid.profileManager;
        if (!manager?.exitSession) return;

        const files = this.grid.modules.get('core.files')?.manager;
        const activeTransfers = [...(files?.transfers?.values?.() || [])]
            .filter((transfer) => [
                'starting', 'preparing', 'queued', 'downloading', 'transferring', 'verifying'
            ].includes(transfer.state));
        if (activeTransfers.length && !globalThis.confirm?.(
            `${activeTransfers.length} file transfer${activeTransfers.length === 1 ? ' is' : 's are'} still active. Leave this profile anyway?`
        )) return;

        for (const button of this.container?.querySelectorAll?.('[data-profile-action]') || []) {
            button.disabled = true;
        }
        const current = this.container?.querySelector?.(`[data-profile-action="${action}"]`);
        if (current) current.textContent = action === 'create' ? 'Opening creator…' : 'Closing session…';
        try {
            await manager.exitSession(action);
        } catch (error) {
            console.error('[Profiles] Could not leave the active profile:', error);
            for (const button of this.container?.querySelectorAll?.('[data-profile-action]') || []) {
                button.disabled = false;
            }
            this.ui?.api?.showNotification?.('Could not close the profile session', 3500);
        }
    }

    injectStyles() {
        if (document.getElementById('grid-menu-styles')) return;

        const style = document.createElement('style');
        style.id = 'grid-menu-styles';
        style.textContent = `
            .grid-main-menu {
                position: absolute;
                top: 0; left: 0; width: 100%; height: 100%;
                background: rgba(10, 10, 12, 0.95);
                backdrop-filter: blur(20px);
                z-index: 10000;
                display: flex;
                align-items: center;
                justify-content: center;
                opacity: 0;
                pointer-events: none;
                transition: opacity 0.2s;
                color: #fff;
                font-family: 'Inter', system-ui, sans-serif;
            }
            .grid-main-menu.visible {
                opacity: 1;
                pointer-events: auto;
            }

            .mm-card {
                width: 320px;
                max-width: calc(100% - 40px);
                padding: 28px;
                background: rgba(255,255,255,0.03);
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 14px;
                display: flex;
                flex-direction: column;
                gap: 20px;
            }

            .mm-logo {
                font-size: 20px;
                font-weight: 800;
                letter-spacing: 2px;
                color: #fff;
                padding-bottom: 20px;
                border-bottom: 1px solid rgba(255,255,255,0.1);
            }

            .mm-profile-session {
                display: flex;
                flex-direction: column;
                gap: 7px;
            }
            .mm-profile-label {
                color: rgba(255,255,255,0.4);
                font-size: 10px;
                text-transform: uppercase;
                letter-spacing: 1.1px;
            }
            .mm-profile-name {
                margin-bottom: 5px;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                font-size: 14px;
            }
            .mm-profile-action {
                width: 100%;
                padding: 8px 10px;
                background: rgba(255,255,255,0.04);
                border: 1px solid rgba(255,255,255,0.2);
                color: #fff;
                border-radius: 6px;
                cursor: pointer;
                text-align: left;
                font-size: 12px;
                font-family: inherit;
            }
            .mm-profile-action:hover { background: rgba(255,255,255,0.1); }
            .mm-profile-action:disabled { opacity: 0.5; cursor: not-allowed; }
            .mm-profile-action.danger {
                background: rgba(200, 50, 50, 0.2);
                border-color: rgba(200, 50, 50, 0.4);
                color: #ffcccc;
            }
            .mm-profile-action.danger:hover { background: rgba(200, 50, 50, 0.4); }

            .mm-settings-shortcut {
                width: 100%;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                padding: 10px;
                background: rgba(99, 102, 241, 0.18);
                border: 1px solid rgba(99, 102, 241, 0.45);
                color: #e7e8ff;
                border-radius: 6px;
                cursor: pointer;
                text-align: left;
                font-size: 12px;
                font-family: inherit;
            }
            .mm-settings-shortcut:hover { background: rgba(99, 102, 241, 0.32); }
            .mm-shortcut-where {
                color: rgba(231, 232, 255, 0.55);
                font-size: 10px;
                letter-spacing: 0.6px;
                text-transform: uppercase;
                white-space: nowrap;
            }

            .mm-hint {
                margin: 0;
                padding-top: 16px;
                border-top: 1px solid rgba(255,255,255,0.1);
                color: rgba(255,255,255,0.45);
                font-size: 12px;
                line-height: 1.55;
            }

            /* Unscoped on purpose, and older than this menu: these are the
               app-wide defaults every plain button and select inherits.
               They outlived the menu's own tabs and stay until something
               owns them deliberately. */
            button, select {
                background: rgba(255,255,255,0.1);
                border: 1px solid rgba(255,255,255,0.2);
                color: #fff;
                padding: 6px 12px;
                border-radius: 6px;
                cursor: pointer;
            }
            button:hover { background: rgba(255,255,255,0.2); }
            button:disabled { opacity: 0.5; cursor: not-allowed; }

            button.primary {
                background: #6366f1;
                border-color: #6366f1;
            }
            button.primary:hover { background: #4f46e5; }

            button.danger {
                background: rgba(200, 50, 50, 0.2);
                border-color: rgba(200, 50, 50, 0.4);
                color: #ffcccc;
            }
            button.danger:hover { background: rgba(200, 50, 50, 0.4); }
        `;
        document.head.appendChild(style);
    }
}
