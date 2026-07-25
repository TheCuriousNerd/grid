import {
    DEFAULT_SELECTION_DRAG_COLOR,
    DEFAULT_SELECTION_HIGHLIGHT_COLOR,
    SELECTION_DRAG_COLOR_SETTING,
    SELECTION_HIGHLIGHT_COLOR_SETTING,
    normalizeSelectionColor
} from './SelectionAppearance.js';
import {
    CONFIRM_GROUP_OBJECT_DELETE_SETTING,
    CONFIRM_SINGLE_OBJECT_DELETE_SETTING,
    DEFAULT_CONFIRM_GROUP_OBJECT_DELETE,
    DEFAULT_CONFIRM_SINGLE_OBJECT_DELETE
} from './DeletionPreferences.js';

// Opening this menu is the only entry point to the keybind editor, so its
// action is the one binding that may not be cleared away — with no key left
// for it there is no way back in to undo the clear.
const MENU_TOGGLE_ACTION = 'toggleMainMenu';

export class MainMenu {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get ui() { return this.grid.modules.get('core.ui'); }

    constructor(grid) {
        this.grid = grid;
        this.visible = false;

        // UI Elements
        this.container = null;
        this.contentArea = null;
        this.activeTab = 'spaces';
    }

    init() {
        this.setupInput();
        this.createInterface();
        this.injectStyles();
        this.grid.modules.on('widget:visibility-changed', ({ id, visible }) => {
            this._syncWidgetVisibility(id, visible);
        });
    }

    setupInput() {
        const input = this.grid.modules.get('core.input');
        if (input && input.api) {
            // Unbind existing ESC if any (Console uses it? No, Console uses ` now)
            // But we should check collisions.
            input.api.bind('Escape', MENU_TOGGLE_ACTION);
            this._toggleHandler = () => this.toggle();
            input.api.on(MENU_TOGGLE_ACTION, this._toggleHandler);
        }
    }

    destroy() {
        this._cancelKeyCapture();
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
                this.renderContent();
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

        // Sidebar
        const sidebar = document.createElement('div');
        sidebar.className = 'mm-sidebar';

        const logo = document.createElement('div');
        logo.className = 'mm-logo';
        logo.textContent = 'GRID OS';
        sidebar.appendChild(logo);

        const nav = document.createElement('nav');
        nav.className = 'mm-nav';

        const items = [
            { id: 'spaces', label: 'Spaces & Layers', icon: 'layers' },
            { id: 'keybinds', label: 'Keybinds', icon: 'keyboard' },
            { id: 'settings', label: 'Settings', icon: 'settings' }
        ];

        items.forEach(item => {
            const btn = document.createElement('button');
            btn.className = 'mm-nav-item';
            btn.textContent = item.label;
            btn.onclick = () => this.switchTab(item.id);
            if (item.id === this.activeTab) btn.classList.add('active');
            nav.appendChild(btn);
        });

        sidebar.appendChild(nav);
        sidebar.appendChild(this._createProfileSessionPanel());

        // Content Area
        this.contentArea = document.createElement('div');
        this.contentArea.className = 'mm-content';

        this.container.appendChild(sidebar);
        this.container.appendChild(this.contentArea);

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

    switchTab(tabId) {
        this.activeTab = tabId;

        // Update Nav
        const buttons = this.container.querySelectorAll('.mm-nav-item');
        buttons.forEach(btn => {
            if (btn.textContent.toLowerCase().includes(tabId.split('&')[0].trim().toLowerCase())) { // Rough match
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
        });

        // Fix for precise matching if labels change
        // lazy fix: reset all, find by text

        // Re-render
        this.renderContent();
    }

    renderContent() {
        this.contentArea.innerHTML = '';

        const title = document.createElement('h2');
        title.className = 'mm-section-title';

        switch (this.activeTab) {
            case 'spaces':
                title.textContent = 'Spaces & Layers';
                this.contentArea.appendChild(title);
                this.renderSpacesContent();
                break;
            case 'keybinds':
                title.textContent = 'Keybinds';
                this.contentArea.appendChild(title);
                this.renderKeybindsContent();
                break;
            case 'settings':
                title.textContent = 'Settings';
                this.contentArea.appendChild(title);
                this.renderSettingsContent();
                break;
        }
    }

    async renderSettingsContent() {
        const storage = this.grid.modules.get('core.storage');
        const settings = await storage?.api?.getUserSettings?.() || {};

        // Toggle rows: label + description + checkbox, persisted to user
        // settings; listeners react live via the settings:changed event.
        const toggleRow = (
            section,
            key,
            label,
            description,
            { defaultValue = true } = {}
        ) => {
            const row = document.createElement('div');
            row.className = 'mm-list-item';
            row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;';

            const text = document.createElement('div');
            const name = document.createElement('div');
            name.textContent = label;
            const desc = document.createElement('div');
            desc.textContent = description;
            desc.style.cssText = 'font-size:12px;opacity:0.6;margin-top:2px;';
            text.append(name, desc);

            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = Object.prototype.hasOwnProperty.call(settings, key)
                ? settings[key] === true
                : defaultValue;
            box.style.cursor = 'pointer';
            box.addEventListener('change', async () => {
                await storage?.api?.setUserSetting?.(key, box.checked);
                this.grid.modules.emit('settings:changed', { key, value: box.checked });
            });

            row.append(text, box);
            section.appendChild(row);
        };

        const makeSection = (heading) => {
            const section = document.createElement('div');
            section.className = 'mm-section';
            const label = document.createElement('div');
            label.className = 'mm-settings-heading';
            label.textContent = heading;
            section.appendChild(label);
            this.contentArea.appendChild(section);
            return section;
        };

        const colorRow = (section, key, label, description, defaultValue) => {
            const row = document.createElement('label');
            row.className = 'mm-list-item mm-color-setting';

            const text = document.createElement('div');
            const name = document.createElement('div');
            name.textContent = label;
            const desc = document.createElement('div');
            desc.textContent = description;
            desc.className = 'mm-setting-description';
            text.append(name, desc);

            const picker = document.createElement('input');
            picker.type = 'color';
            picker.value = normalizeSelectionColor(settings[key], defaultValue);
            picker.title = label;
            picker.setAttribute('aria-label', label);
            picker.addEventListener('input', () => {
                const value = normalizeSelectionColor(picker.value, defaultValue);
                this.grid.modules.emit('settings:changed', { key, value });
            });
            picker.addEventListener('change', async () => {
                const value = normalizeSelectionColor(picker.value, defaultValue);
                picker.value = value;
                await storage?.api?.setUserSetting?.(key, value);
                this.grid.modules.emit('settings:changed', { key, value });
            });

            row.append(text, picker);
            section.appendChild(row);
        };

        const controls = makeSection('Controls');
        toggleRow(
            controls,
            'doubleClickMouseLook',
            'Double-click mouse look',
            'Double-click empty space to lock the mouse and steer the camera; Esc or double-click again to release.'
        );

        const visualEffects = makeSection('Visual Effects');
        toggleRow(
            visualEffects,
            'allowSpaceCameraEffects',
            'Space camera effects',
            'Allow the active space to color and stylize the 3D world. Grid windows and controls remain unaffected.'
        );

        toggleRow(
            visualEffects,
            'allowAuthoredCameras',
            'Authored cameras',
            'Allow trusted spaces to switch from your navigation view to timeline and automatic cameras on this device.',
            { defaultValue: false }
        );
        toggleRow(
            visualEffects,
            'allowCustomShaders',
            'Custom shaders',
            'Allow spaces to run authored material and camera GLSL on this device. Keep this off unless you trust the space.',
            { defaultValue: false }
        );

        const selectionAppearance = makeSection('Selection Appearance');
        colorRow(
            selectionAppearance,
            SELECTION_DRAG_COLOR_SETTING,
            'Box selection drag',
            'Color of the marquee drawn while selecting objects by dragging.',
            DEFAULT_SELECTION_DRAG_COLOR
        );
        colorRow(
            selectionAppearance,
            SELECTION_HIGHLIGHT_COLOR_SETTING,
            'Selected object outline',
            'Color used to highlight selected and hovered objects.',
            DEFAULT_SELECTION_HIGHLIGHT_COLOR
        );

        const placement = makeSection('Placement');
        toggleRow(
            placement,
            'spawnImagesAndPdfsFlat',
            'Spawn images and PDFs flat',
            'Lay newly placed images and PDFs face-up instead of standing them upright toward you.'
        );

        const inventory = makeSection('Inventory');
        toggleRow(
            inventory,
            'inventoryCopyOnDragOut',
            'Copy items on drag out',
            'Dragging an item into the world places a copy and keeps it stored; hold Alt to move it out. When off, dragging moves the item and Alt places a copy.'
        );

        const deletion = makeSection('Object Deletion');
        toggleRow(
            deletion,
            CONFIRM_SINGLE_OBJECT_DELETE_SETTING,
            'Confirm deleting one object',
            'Ask before deleting a single selected object or using its Delete menu action.',
            { defaultValue: DEFAULT_CONFIRM_SINGLE_OBJECT_DELETE }
        );
        toggleRow(
            deletion,
            CONFIRM_GROUP_OBJECT_DELETE_SETTING,
            'Confirm deleting multiple objects',
            'Ask before deleting a group of selected objects.',
            { defaultValue: DEFAULT_CONFIRM_GROUP_OBJECT_DELETE }
        );

        const widgets = makeSection('Widgets');
        const managedWidgets = (this.ui?.api?.listWidgets?.() || [])
            .filter((widget) => widget.configurable)
            .sort((a, b) => a.label.localeCompare(b.label));

        if (!managedWidgets.length) {
            const empty = document.createElement('div');
            empty.className = 'mm-list-item';
            empty.textContent = 'No configurable widgets are available.';
            empty.style.opacity = '0.65';
            widgets.appendChild(empty);
        }

        for (const widget of managedWidgets) {
            const row = document.createElement('div');
            row.className = 'mm-list-item';
            row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;';

            const text = document.createElement('div');
            text.style.flex = '1';
            const name = document.createElement('div');
            name.textContent = widget.label;
            const desc = document.createElement('div');
            desc.textContent = widget.description || 'Managed screen widget';
            desc.style.cssText = 'font-size:12px;opacity:0.6;margin-top:2px;';
            text.append(name, desc);

            const placement = document.createElement('select');
            placement.title = `Placement for ${widget.label}`;
            placement.setAttribute('aria-label', `Placement for ${widget.label}`);
            placement.style.cssText =
                'background:#171923;color:#eee;border:1px solid #3f3f46;border-radius:6px;padding:5px;';
            for (const value of [
                'top-left', 'top-center', 'top-right',
                'bottom-left', 'bottom-center', 'bottom-right'
            ]) {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = value.replace('-', ' ');
                option.selected = value === widget.placement;
                placement.appendChild(option);
            }
            placement.addEventListener('change', () => {
                this.ui?.api?.setWidgetPlacement?.(widget.id, placement.value);
            });

            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = widget.visible;
            box.title = `Show ${widget.label}`;
            box.setAttribute('aria-label', `Show ${widget.label}`);
            box.className = 'mm-widget-visibility-toggle';
            box.dataset.widgetId = widget.id;
            box.style.cursor = 'pointer';
            box.addEventListener('change', () => {
                this.ui?.api?.setWidgetVisible?.(widget.id, box.checked);
            });

            row.append(text, placement, box);
            widgets.appendChild(row);
        }
    }

    _syncWidgetVisibility(id, visible) {
        for (const box of this.container?.querySelectorAll?.('.mm-widget-visibility-toggle') || []) {
            if (box.dataset.widgetId === id) box.checked = visible === true;
        }
    }

    renderSpacesContent() {
        const spacesModule = this.grid.modules.get('core.spaces');
        if (!spacesModule) return;

        const context = spacesModule.api.getContext ? spacesModule.api.getContext() : { type: 'personal' };

        // Current Context Panel
        const contextPanel = document.createElement('div');
        contextPanel.className = 'mm-panel';
        contextPanel.style.marginBottom = '20px';

        const contextLabel = context.type === 'plaza' ? '🌐 Plaza (Public)' :
            context.type === 'visiting' ? `👤 Visiting ${context.owner?.slice(0, 8)}...` :
                '🏠 Personal Layer';

        contextPanel.innerHTML = `
            <div class="mm-context-header">
                <span class="mm-context-label">${contextLabel}</span>
            </div>
        `;

        // Navigation Buttons
        const navButtons = document.createElement('div');
        navButtons.className = 'mm-actions';
        navButtons.style.marginTop = '12px';

        // Go to Plaza button
        if (context.type !== 'plaza') {
            const plazaBtn = document.createElement('button');
            plazaBtn.textContent = '🌐 Go to Plaza';
            plazaBtn.className = 'primary';
            plazaBtn.onclick = async () => {
                await spacesModule.manager.loadPlaza();
                this.renderContent();
            };
            navButtons.appendChild(plazaBtn);
        }

        // Go to Personal Layer button
        if (context.type !== 'personal') {
            const homeBtn = document.createElement('button');
            homeBtn.textContent = '🏠 Go to My Layer';
            homeBtn.onclick = async () => {
                await spacesModule.manager.loadPersonalLayer(0);
                this.renderContent();
            };
            navButtons.appendChild(homeBtn);
        }

        contextPanel.appendChild(navButtons);

        // Startup Preference Toggle
        const prefRow = document.createElement('div');
        prefRow.className = 'mm-toggle-row';
        prefRow.innerHTML = `
            <span>Start in Plaza</span>
            <label class="mm-toggle">
                <input type="checkbox" id="startup-pref-toggle">
                <span class="mm-toggle-slider"></span>
            </label>
        `;
        contextPanel.appendChild(prefRow);

        this.contentArea.appendChild(contextPanel);

        // Load current preference and set toggle state
        spacesModule.api.getStartupPreference().then(pref => {
            const toggle = prefRow.querySelector('#startup-pref-toggle');
            if (toggle) {
                toggle.checked = (pref === 'plaza');
                toggle.onchange = async () => {
                    await spacesModule.api.setStartupPreference(toggle.checked ? 'plaza' : 'layer0');
                };
            }
        });

        // Layer switching and management live in the Space Map (M key).
        const hint = document.createElement('div');
        hint.className = 'mm-panel';
        hint.innerHTML = '<p style="color:rgba(255,255,255,0.5);margin:0;font-size:13px;">Manage and switch layers in the Space Map (press <strong>M</strong>).</p>';
        this.contentArea.appendChild(hint);
    }

    renderKeybindsContent() {
        const input = this.grid.modules.get('core.input');

        if (!input || !input.api || !input.api.getBindings) {
            this.contentArea.innerHTML = '<p class="mm-error">Input module not available</p>';
            return;
        }

        this._cancelKeyCapture();

        const bindings = input.api.getBindings();
        const ui = this.grid.modules.get('core.ui');

        const desc = document.createElement('p');
        desc.className = 'mm-desc';
        desc.textContent = 'Click a slot, then press the new key. Esc cancels, Backspace clears. '
            + 'Use ✕ to clear a key and leave the action unbound.';
        this.contentArea.appendChild(desc);

        if (input.api.resetBindings) {
            const resetBtn = document.createElement('button');
            resetBtn.className = 'mm-btn';
            resetBtn.textContent = 'Reset to Defaults';
            resetBtn.onclick = () => {
                input.api.resetBindings();
                ui?.api?.showNotification?.('Keybindings reset to defaults', 2500);
                this.switchTab('keybinds');
            };
            this.contentArea.appendChild(resetBtn);
        }

        const list = document.createElement('div');
        list.className = 'mm-list';

        // One row per action, with two key slots (primary + alternate) so
        // multiple keys for the same action don't render as duplicate lines.
        const byAction = new Map();
        // Actions the user emptied have no bindings left to derive a row from,
        // so start from the registry — otherwise clearing an action's last key
        // deletes its row and nothing but Reset to Defaults can bring it back.
        (input.api.getActions?.() || []).forEach((action) => byAction.set(action, []));
        bindings.forEach(({ key, action }) => {
            if (!byAction.has(action)) byAction.set(action, []);
            byAction.get(action).push(key);
        });

        if (byAction.size === 0) {
            list.innerHTML = '<div class="mm-empty">No keybindings registered</div>';
        } else {
            for (const [action, keys] of byAction) {
                const row = document.createElement('div');
                row.className = 'mm-list-item mm-keybind-item';

                const slotCount = Math.max(2, keys.length);
                for (let i = 0; i < slotCount; i++) {
                    const code = keys[i] || null;
                    row.appendChild(this._buildKeybindSlot(row, code, action, keys.length));
                }

                const actionEl = document.createElement('span');
                actionEl.className = 'mm-keybind-action';
                actionEl.textContent = action;
                if (keys.length === 0) {
                    const note = document.createElement('span');
                    note.className = 'mm-keybind-note';
                    note.textContent = 'unbound';
                    actionEl.appendChild(note);
                }
                row.appendChild(actionEl);

                list.appendChild(row);
            }
        }

        this.contentArea.appendChild(list);
    }

    // One key slot: click it to (re)bind, or press its ✕ to clear that key on
    // the spot. The ✕ is the only clear that does not require guessing that
    // Backspace does something while a capture is listening.
    _buildKeybindSlot(row, code, action, boundKeyCount) {
        const slot = document.createElement('span');
        slot.className = 'mm-keybind-key' + (code ? '' : ' mm-keybind-empty');
        slot.onclick = () => this._beginKeyCapture(row, slot, code, action);

        const label = document.createElement('span');
        label.className = 'mm-keybind-label';
        label.textContent = code ? this._formatKeyName(code) : '+';
        slot.appendChild(label);

        if (!code) return slot;

        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'mm-keybind-clear';
        clear.textContent = '✕';
        clear.title = `Clear ${this._formatKeyName(code)} from "${action}"`;
        clear.setAttribute('aria-label', clear.title);
        clear.onclick = (event) => {
            event.stopPropagation();
            this._clearKeybind(code, action, boundKeyCount);
        };
        slot.appendChild(clear);
        return slot;
    }

    _clearKeybind(code, action, boundKeyCount) {
        this._cancelKeyCapture();

        const input = this.grid.modules.get('core.input');
        if (!input?.api?.removeBinding) return;
        const ui = this.grid.modules.get('core.ui');

        const isLastKey = boundKeyCount <= 1;
        if (isLastKey && action === MENU_TOGGLE_ACTION) {
            ui?.api?.showNotification?.(
                `"${action}" needs at least one key — it is how you reopen this menu`, 3500);
            this.switchTab('keybinds');
            return;
        }

        input.api.removeBinding(code);
        if (isLastKey) ui?.api?.showNotification?.(`"${action}" is now unbound`, 2500);
        this.switchTab('keybinds'); // re-render with the new layout
    }

    // Wait for the next keypress and apply it to the clicked slot:
    // filled slot -> rebind (Backspace clears it), empty slot -> add binding.
    _beginKeyCapture(row, slotEl, oldCode, action) {
        this._cancelKeyCapture();

        const input = this.grid.modules.get('core.input');
        const ui = this.grid.modules.get('core.ui');
        if (!input?.api?.rebindKey) return;

        const labelEl = slotEl.querySelector('.mm-keybind-label') || slotEl;
        const restoreLabel = labelEl.textContent;
        labelEl.textContent = 'Press a key…';
        row.classList.add('mm-keybind-listening');

        this._keyCaptureHandler = (e) => {
            e.preventDefault();
            e.stopPropagation();
            this._cancelKeyCapture();

            if (e.code === 'Escape') {
                labelEl.textContent = restoreLabel;
                row.classList.remove('mm-keybind-listening');
                return;
            }

            if (e.code === 'Backspace') {
                if (oldCode) {
                    const remaining = input.api.getBindings()
                        .filter(({ action: bound }) => bound === action).length;
                    this._clearKeybind(oldCode, action, remaining);
                } else {
                    labelEl.textContent = restoreLabel;
                    row.classList.remove('mm-keybind-listening');
                }
                return;
            }

            // Taking this menu's last key strands it the same way clearing
            // would, so it is refused for the same reason.
            if (this._wouldStrandMenuToggle(input, e.code, action)) {
                ui?.api?.showNotification?.(
                    `${this._formatKeyName(e.code)} is the last key for "${MENU_TOGGLE_ACTION}" — give that action another key first`,
                    3500);
                this.switchTab('keybinds');
                return;
            }

            const displaced = oldCode
                ? input.api.rebindKey(oldCode, e.code)
                : input.api.addBinding(e.code, action);
            if (displaced) {
                ui?.api?.showNotification?.(`${this._formatKeyName(e.code)} was unbound from "${displaced}"`, 3000);
            }
            this.switchTab('keybinds'); // re-render with the new layout
        };

        // Capture phase so the pressed key doesn't also trigger its action.
        window.addEventListener('keydown', this._keyCaptureHandler, true);
    }

    // True when binding `code` to `action` would leave the menu toggle with
    // no keys, which would make the keybind editor unreachable.
    _wouldStrandMenuToggle(input, code, action) {
        if (action === MENU_TOGGLE_ACTION) return false;

        const bindings = input.api.getBindings();
        const owner = bindings.find(({ key }) => key === code)?.action;
        if (owner !== MENU_TOGGLE_ACTION) return false;
        return bindings.filter(({ action: bound }) => bound === MENU_TOGGLE_ACTION).length <= 1;
    }

    _cancelKeyCapture() {
        if (this._keyCaptureHandler) {
            window.removeEventListener('keydown', this._keyCaptureHandler, true);
            this._keyCaptureHandler = null;
        }
    }

    _formatKeyName(keyCode) {
        // Convert key codes to readable names
        const keyMap = {
            'Backquote': '`',
            'Escape': 'ESC',
            'Space': 'SPACE',
            'Enter': 'ENTER',
            'Tab': 'TAB',
            'ShiftLeft': 'L-SHIFT',
            'ShiftRight': 'R-SHIFT',
            'ControlLeft': 'L-CTRL',
            'ControlRight': 'R-CTRL',
            'AltLeft': 'L-ALT',
            'AltRight': 'R-ALT',
            'ArrowUp': '↑',
            'ArrowDown': '↓',
            'ArrowLeft': '←',
            'ArrowRight': '→'
        };

        if (keyMap[keyCode]) return keyMap[keyCode];
        if (keyCode.startsWith('Key')) return keyCode.slice(3);
        if (keyCode.startsWith('Digit')) return keyCode.slice(5);
        return keyCode;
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

            .mm-sidebar {
                width: 250px;
                background: rgba(255,255,255,0.03);
                border-right: 1px solid rgba(255,255,255,0.1);
                padding: 20px;
                display: flex;
                flex-direction: column;
                gap: 20px;
            }

            .mm-logo {
                font-size: 20px;
                font-weight: 800;
                letter-spacing: 2px;
                color: #fff;
                margin-bottom: 20px;
                padding-bottom: 20px;
                border-bottom: 1px solid rgba(255,255,255,0.1);
            }

            .mm-nav {
                display: flex;
                flex-direction: column;
                gap: 5px;
            }

            .mm-profile-session {
                margin-top: auto;
                padding-top: 16px;
                border-top: 1px solid rgba(255,255,255,0.1);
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
                text-align: left;
                font-size: 12px;
            }
            .mm-profile-action:hover { background: rgba(255,255,255,0.1); }

            .mm-nav-item {
                background: transparent;
                border: none;
                color: rgba(255,255,255,0.6);
                text-align: left;
                padding: 12px;
                border-radius: 8px;
                cursor: pointer;
                transition: all 0.2s;
                font-weight: 500;
            }
            .mm-nav-item:hover {
                background: rgba(255,255,255,0.05);
                color: #fff;
            }
            .mm-nav-item.active {
                background: #6366f1;
                color: #fff;
            }

            .mm-content {
                flex: 1;
                padding: 40px;
                overflow-y: auto;
            }

            .mm-section-title {
                font-size: 24px;
                margin-bottom: 30px;
                font-weight: 300;
                border-bottom: 1px solid rgba(255,255,255,0.1);
                padding-bottom: 10px;
            }

            .mm-panel {
                background: rgba(255,255,255,0.02);
                border: 1px solid rgba(255,255,255,0.05);
                border-radius: 12px;
                padding: 20px;
            }

            .mm-list {
                display: flex;
                flex-direction: column;
                gap: 10px;
                margin-top: 20px;
            }

            .mm-list-item {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 15px;
                background: rgba(0,0,0,0.3);
                border-radius: 8px;
                border: 1px solid transparent;
            }
            .mm-list-item.active {
                border-color: #6366f1;
                background: rgba(99, 102, 241, 0.1);
            }

            .mm-actions {
                display: flex;
                gap: 10px;
                align-items: center;
            }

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
            .mm-btn {
                padding: 6px 12px;
            }

            button.danger {
                background: rgba(200, 50, 50, 0.2);
                border-color: rgba(200, 50, 50, 0.4);
                color: #ffcccc;
            }
            button.danger:hover { background: rgba(200, 50, 50, 0.4); }

            .mm-desc {
                color: rgba(255,255,255,0.5);
                font-size: 13px;
                margin: 0;
            }
            .mm-section {
                margin-top: 24px;
            }
            .mm-settings-heading {
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 1.2px;
                color: rgba(255,255,255,0.4);
                margin-bottom: 10px;
            }
            .mm-section .mm-list-item + .mm-list-item {
                margin-top: 10px;
            }
            .mm-color-setting {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
                cursor: pointer;
            }
            .mm-color-setting > div { min-width: 0; }
            .mm-setting-description {
                font-size: 12px;
                opacity: 0.6;
                margin-top: 2px;
            }
            .mm-color-setting input[type="color"] {
                width: 42px;
                height: 32px;
                flex: 0 0 auto;
                padding: 2px;
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 6px;
                background: rgba(255,255,255,0.08);
                cursor: pointer;
            }
            .mm-empty {
                text-align: center;
                padding: 24px;
                color: rgba(255,255,255,0.3);
                font-style: italic;
                background: rgba(255,255,255,0.02);
                border-radius: 8px;
                border: 1px dashed rgba(255,255,255,0.1);
            }
            .mm-error {
                color: #ff6b6b;
            }
            .mm-keybind-item {
                display: flex;
                align-items: center;
                gap: 16px;
            }
            .mm-keybind-key {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 6px;
                background: rgba(255,255,255,0.1);
                border: 1px solid rgba(255,255,255,0.2);
                padding: 6px 12px;
                border-radius: 6px;
                font-family: monospace;
                font-weight: 600;
                font-size: 13px;
                min-width: 60px;
                text-align: center;
            }
            .mm-keybind-clear {
                border: none;
                background: none;
                padding: 0;
                margin: 0;
                color: inherit;
                font: inherit;
                font-size: 11px;
                line-height: 1;
                opacity: 0.35;
                cursor: pointer;
            }
            .mm-keybind-clear:hover,
            .mm-keybind-clear:focus-visible {
                opacity: 1;
                color: #ff6b6b;
            }
            .mm-keybind-action {
                color: rgba(255,255,255,0.7);
                font-size: 14px;
            }
            .mm-keybind-note {
                margin-left: 8px;
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 1px;
                opacity: 0.4;
            }
            .mm-keybind-key {
                cursor: pointer;
            }
            .mm-keybind-key:hover {
                border-color: rgba(99, 102, 241, 0.6);
            }
            .mm-keybind-empty {
                opacity: 0.4;
                border-style: dashed;
            }
            .mm-keybind-listening .mm-keybind-key {
                border-color: #6366f1;
                color: #a5b4fc;
                background: rgba(99, 102, 241, 0.15);
            }
            .mm-keybind-listening .mm-keybind-clear {
                display: none;
            }
            .mm-toggle-row {
                display: flex;
                justify-content: space-between;
                align-items: center;
                margin-top: 16px;
                padding-top: 16px;
                border-top: 1px solid rgba(255,255,255,0.1);
            }
            .mm-toggle {
                position: relative;
                display: inline-block;
                width: 44px;
                height: 24px;
            }
            .mm-toggle input {
                opacity: 0;
                width: 0;
                height: 0;
            }
            .mm-toggle-slider {
                position: absolute;
                cursor: pointer;
                top: 0; left: 0; right: 0; bottom: 0;
                background: rgba(255,255,255,0.1);
                border-radius: 24px;
                transition: 0.3s;
            }
            .mm-toggle-slider:before {
                position: absolute;
                content: "";
                height: 18px;
                width: 18px;
                left: 3px;
                bottom: 3px;
                background: #fff;
                border-radius: 50%;
                transition: 0.3s;
            }
            .mm-toggle input:checked + .mm-toggle-slider {
                background: #6366f1;
            }
            .mm-toggle input:checked + .mm-toggle-slider:before {
                transform: translateX(20px);
            }
            .mm-context-header {
                display: flex;
                align-items: center;
                gap: 12px;
            }
            .mm-context-label {
                font-size: 18px;
                font-weight: 600;
            }
        `;
        document.head.appendChild(style);
    }
}
