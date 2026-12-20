// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { setGridIcon } from './icons/GridIcon.js';

export const MOBILE_KEYBOARD_WIDGET_KIND = 'core.ui:mobile-keyboard';
export const MOBILE_KEYBOARD_WIDGET_ID = 'core.ui:mobile-keyboard';

const BUTTON_SIZE = 48;
const SCREEN_EDGE = 20;
const STACK_GAP = 10;
const CORNER_SNAP_DISTANCE = 80;

const CHARACTER_CODES = Object.freeze({
    ' ': 'Space',
    '\n': 'Enter',
    '\r': 'Enter',
    '`': 'Backquote',
    '-': 'Minus',
    '=': 'Equal',
    '[': 'BracketLeft',
    ']': 'BracketRight',
    '\\': 'Backslash',
    ';': 'Semicolon',
    "'": 'Quote',
    ',': 'Comma',
    '.': 'Period',
    '/': 'Slash'
});

export function codeForMobileCharacter(character) {
    if (typeof character !== 'string' || Array.from(character).length !== 1) return null;
    if (/^[a-z]$/i.test(character)) return `Key${character.toUpperCase()}`;
    if (/^[0-9]$/.test(character)) return `Digit${character}`;
    return CHARACTER_CODES[character] || null;
}

function usableKeyboardCode(code) {
    return typeof code === 'string' && code.length > 0 && code !== 'Unidentified';
}

/**
 * MobileKeyboardWidget - a managed launcher for the operating system keyboard.
 *
 * iOS does not expose an API that opens the software keyboard on demand. It
 * does open it when the user taps a real editable element. The circular
 * launcher therefore contains a full-size app-owned input over its icon. The
 * InputController recognizes that input as a keyboard proxy and lets its key
 * events drive normal Grid bindings.
 *
 * The widget kind only exists while touch controls are active. Consequently a
 * device entering mobile mode gets the button by default, while a user's saved
 * hidden state still wins on later activations through WidgetManager layout
 * persistence.
 */
export class MobileKeyboardWidget {
    constructor(grid, widgetManager) {
        this.grid = grid;
        this.widgetManager = widgetManager;
        this.button = null;
        this.proxy = null;
        this._unregisterKind = null;
        this._destroyed = false;
        this._keyboardOpen = false;
        this._handledProxyCode = null;
        this._dispatchingProxyFallback = false;
    }

    init() {
        this._destroyed = false;
        this._injectStyles();

        this._onTouchControlsChanged = (state) => {
            this._setMobileActive(state?.active === true);
        };
        this._onModuleLoaded = ({ id } = {}) => {
            if (id === 'core.input') this._syncFromInput();
        };
        this._onModuleUnloaded = ({ id } = {}) => {
            if (id === 'core.input') this._setMobileActive(false);
        };
        this.grid.modules.on?.('touch-controls:changed', this._onTouchControlsChanged);
        this.grid.modules.on?.('module:loaded', this._onModuleLoaded);
        this.grid.modules.on?.('module:unloaded', this._onModuleUnloaded);

        this._onPagePress = (event) => {
            if (!this._keyboardOpen || !this.proxy) return;
            if (event?.target === this.proxy || this.button?.contains?.(event?.target)) return;
            this.proxy.blur?.();
        };
        // Pointer events cover current iOS and Android; touchstart is retained
        // for older WebKit. Repeating blur is harmless when both are emitted.
        document.addEventListener?.('pointerdown', this._onPagePress, true);
        document.addEventListener?.('touchstart', this._onPagePress, true);

        // Register once even on desktop so an inactive descriptor captured by
        // a preceding core.ui instance is purged cleanly. _setMobileActive()
        // immediately unregisters it again when touch controls are inactive.
        this._ensureKind();
        this._syncFromInput();
    }

    destroy() {
        this._destroyed = true;
        document.removeEventListener?.('pointerdown', this._onPagePress, true);
        document.removeEventListener?.('touchstart', this._onPagePress, true);
        this.grid.modules.off?.('touch-controls:changed', this._onTouchControlsChanged);
        this.grid.modules.off?.('module:loaded', this._onModuleLoaded);
        this.grid.modules.off?.('module:unloaded', this._onModuleUnloaded);
        this._onPagePress = null;
        this._onTouchControlsChanged = null;
        this._onModuleLoaded = null;
        this._onModuleUnloaded = null;
        this._closeKeyboard();
        this.proxy?.remove();
        this.proxy = null;
        this.button = null;
        this._handledProxyCode = null;
        this._unregisterKind?.();
        this._unregisterKind = null;
        document.getElementById('grid-mobile-keyboard-widget-styles')?.remove();
    }

    _syncFromInput() {
        const active = this.grid.modules.get('core.input')
            ?.api?.getTouchControls?.()?.active === true;
        this._setMobileActive(active);
    }

    _setMobileActive(active) {
        if (this._destroyed) return;
        if (active) {
            this._ensureKind();
            if (!this.widgetManager.get?.(MOBILE_KEYBOARD_WIDGET_ID)) {
                this.widgetManager.create({
                    id: MOBILE_KEYBOARD_WIDGET_ID,
                    kind: MOBILE_KEYBOARD_WIDGET_KIND,
                    params: {}
                });
            }
            return;
        }

        this._closeKeyboard();
        this.proxy?.remove();
        this.proxy = null;
        this.button = null;
        // unregisterKind removes live and pending instances without deleting
        // their persisted layout, so a deliberate Settings/close choice wins
        // if mobile mode is enabled again.
        this._unregisterKind?.();
        this._unregisterKind = null;
    }

    _ensureKind() {
        if (this._unregisterKind) return;
        this._unregisterKind = this.widgetManager.registerKind(
            MOBILE_KEYBOARD_WIDGET_KIND,
            () => this._buildWidget(),
            {
                owner: this.grid.moduleId || 'core.ui',
                label: 'Mobile keyboard button',
                description:
                    'Shows the device keyboard for Grid shortcuts while touch controls are active.',
                defaultPlacement: 'bottom-left',
                defaultVisible: true,
                configurable: true
            }
        );
    }

    _buildWidget() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'grid-mobile-keyboard-button';
        button.title = 'Open the mobile keyboard';
        button.setAttribute('aria-label', 'Open mobile keyboard');
        const icon = document.createElement('span');
        icon.setAttribute('aria-hidden', 'true');
        setGridIcon(icon, 'keyboard', { size: 22 });
        button.appendChild(icon);
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._openKeyboard();
        });
        this.button = button;
        const content = document.createElement('div');
        content.className = 'grid-mobile-keyboard-launcher';
        content.appendChild(button);
        // A tap must land on an actual editable control, rather than focusing
        // a clipped 2px field after the button click. Mobile WebKit can focus it
        // without presenting its software keyboard. Keep this input mounted
        // and rendered while focused; hiding its ancestor would dismiss it.
        content.appendChild(this._ensureProxy());

        return {
            chrome: 'bare',
            content,
            width: BUTTON_SIZE,
            className: 'grid-mobile-keyboard-widget',
            ariaLabel: 'Mobile keyboard',
            cornerSnapping: {
                size: BUTTON_SIZE,
                gap: STACK_GAP,
                edge: SCREEN_EDGE,
                snapDistance: CORNER_SNAP_DISTANCE
            },
            cornerSlot: {
                corner: 'bottom-left',
                axis: 'vertical',
                index: 0
            },
            contextMenuItems: (widget) => [{
                label: 'Hide this button',
                icon: 'grid:close',
                action: () => widget.hide()
            }],
            onVisibilityChange: (visible) => {
                if (!visible) this._closeKeyboard();
            },
            onDestroy: () => {
                this._closeKeyboard();
                if (this.button === button) this.button = null;
            }
        };
    }

    _ensureProxy() {
        if (this.proxy?.isConnected || this.proxy?.parentNode) return this.proxy;
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'grid-mobile-keyboard-proxy';
        input.setAttribute('data-grid-mobile-keyboard-proxy', 'true');
        input.setAttribute('aria-label', 'Mobile keyboard input');
        input.setAttribute('autocomplete', 'off');
        input.setAttribute('autocorrect', 'off');
        input.setAttribute('autocapitalize', 'none');
        input.setAttribute('enterkeyhint', 'done');
        input.setAttribute('inputmode', 'text');
        input.tabIndex = -1;
        input.spellcheck = false;
        input.addEventListener('focus', () => this._setKeyboardOpen(true));
        input.addEventListener('blur', () => this._setKeyboardOpen(false));
        input.addEventListener('keydown', (event) => {
            if (this._dispatchingProxyFallback) return;
            this._handledProxyCode = usableKeyboardCode(event.code) ? event.code : null;
        });
        input.addEventListener('keyup', (event) => {
            if (event.code === this._handledProxyCode) this._handledProxyCode = null;
        });
        // A hardware keyboard and some software keyboards provide a useful
        // KeyboardEvent.code, which InputController has already handled by the
        // time input fires. IME/composition paths frequently provide only
        // inserted text, so translate that committed text into equivalent
        // press/release pairs before clearing the proxy.
        input.addEventListener('input', (event) => {
            if (event.isComposing) return;
            const text = typeof input.value === 'string' && input.value.length
                ? input.value
                : (typeof event.data === 'string' ? event.data : '');
            const handledCode = this._handledProxyCode;
            this._handledProxyCode = null;
            const characters = Array.from(text || '');
            const duplicateOfKeydown = characters.length === 1
                && codeForMobileCharacter(characters[0]) === handledCode;
            if (!duplicateOfKeydown) this._dispatchInsertedText(input, characters);
            // Do not retain typed text, offer corrections, or let an
            // ever-growing value change the keyboard's behavior.
            input.value = '';
        });
        document.body?.appendChild(input);
        this.proxy = input;
        return input;
    }

    _dispatchInsertedText(input, characters) {
        const KeyboardEventCtor = document.defaultView?.KeyboardEvent
            || globalThis.KeyboardEvent;
        if (typeof KeyboardEventCtor !== 'function') return false;

        let dispatched = false;
        this._dispatchingProxyFallback = true;
        try {
            for (const key of characters) {
                const code = codeForMobileCharacter(key);
                if (!code) continue;
                const init = {
                    key,
                    code,
                    bubbles: true,
                    cancelable: true,
                    composed: true
                };
                input.dispatchEvent(new KeyboardEventCtor('keydown', init));
                input.dispatchEvent(new KeyboardEventCtor('keyup', init));
                dispatched = true;
            }
        } finally {
            this._dispatchingProxyFallback = false;
        }
        return dispatched;
    }

    _openKeyboard() {
        const input = this._ensureProxy();
        if (!input) return false;
        try {
            input.focus({ preventScroll: true });
        } catch {
            input.focus?.();
        }
        // Some lightweight/test DOMs do not fire focus, while browsers do.
        if (document.activeElement === input) this._setKeyboardOpen(true);
        return document.activeElement === input;
    }

    _closeKeyboard() {
        this.proxy?.blur?.();
        this._setKeyboardOpen(false);
    }

    _setKeyboardOpen(open) {
        const next = open === true;
        this._keyboardOpen = next;
        if (!next) this._handledProxyCode = null;
        const widget = this.widgetManager.get?.(MOBILE_KEYBOARD_WIDGET_ID);
        widget?.el?.classList?.toggle('grid-mobile-keyboard-widget--open', next);
        if (widget?.el) widget.el.dataset.keyboardOpen = next ? 'true' : 'false';
    }

    _injectStyles() {
        document.getElementById('grid-mobile-keyboard-widget-styles')?.remove();
        const style = document.createElement('style');
        style.id = 'grid-mobile-keyboard-widget-styles';
        style.textContent = `
            .grid-mobile-keyboard-widget { width: ${BUTTON_SIZE}px; }
            .grid-mobile-keyboard-launcher {
                position: relative;
                width: ${BUTTON_SIZE}px;
                height: ${BUTTON_SIZE}px;
            }
            .grid-mobile-keyboard-widget--open,
            .grid-mobile-keyboard-widget--open .grid-mobile-keyboard-proxy {
                pointer-events: none;
            }
            .grid-mobile-keyboard-widget--open .grid-mobile-keyboard-button {
                visibility: hidden;
            }
            .grid-mobile-keyboard-button {
                display: grid;
                place-items: center;
                width: ${BUTTON_SIZE}px;
                height: ${BUTTON_SIZE}px;
                padding: 0;
                box-sizing: border-box;
                color: #f8fafc;
                background: rgba(19, 22, 30, 0.92);
                border: 1px solid rgba(255, 255, 255, 0.14);
                border-radius: 50%;
                box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
                cursor: pointer;
                touch-action: manipulation;
                transition: border-color 120ms ease, transform 120ms ease;
            }
            .grid-mobile-keyboard-button:hover {
                border-color: rgba(255, 255, 255, 0.34);
                transform: translateY(-1px);
            }
            .grid-mobile-keyboard-button:focus-visible {
                outline: 2px solid #67e8f9;
                outline-offset: 3px;
            }
            .grid-mobile-keyboard-button span {
                display: block;
                font: 600 22px/1 system-ui, sans-serif;
                transform: translateY(-1px);
                pointer-events: none;
            }
            .grid-mobile-keyboard-proxy {
                position: absolute;
                inset: 0;
                width: ${BUTTON_SIZE}px;
                height: ${BUTTON_SIZE}px;
                box-sizing: border-box;
                margin: 0;
                padding: 0;
                border: 0;
                border-radius: 50%;
                appearance: none;
                opacity: 1;
                color: transparent;
                background: transparent;
                caret-color: transparent;
                pointer-events: auto;
                font-size: 16px;
                touch-action: manipulation;
                cursor: pointer;
            }
            .grid-mobile-keyboard-proxy:focus { outline: none; }
            @media (prefers-reduced-motion: reduce) {
                .grid-mobile-keyboard-button { transition: none; }
            }
        `;
        document.head?.appendChild(style);
    }
}
