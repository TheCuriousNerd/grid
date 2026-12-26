// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// A focused browser panel is an arbitrary web page that may be showing a text
// field, so it counts as both interactive and editable. Two selectors, because
// two things can be focused: the <webview> itself when it sits in the light
// DOM, and the panel's host div — which is what `document.activeElement`
// reports for Grid's own panels, since the guest lives in a closed shadow root
// and focus retargets to the host.
//
// Chromium normally routes keys straight to the focused guest's process, so
// these keys never reach Grid at all and the checks below rarely fire. That is
// not something to rely on: anything that injects keys into the host renderer
// while a panel is focused bypasses the routing entirely and would otherwise
// walk the avatar while the user types.
const BROWSER_PANEL_SELECTOR = 'webview,[data-grid-browser-host]';
const MOBILE_KEYBOARD_PROXY_ATTRIBUTE = 'data-grid-mobile-keyboard-proxy';

const INTERACTIVE_KEYBOARD_SELECTOR = [
    'input',
    'textarea',
    'select',
    'button',
    'a[href]',
    '[contenteditable="true"]',
    '[role="button"]',
    '[role="checkbox"]',
    '[role="switch"]',
    '[role="slider"]',
    '[role="tab"]',
    '[role="tree"]',
    '[role="treeitem"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[data-grid-world-surface="true"]',
    BROWSER_PANEL_SELECTOR
].join(',');

const EDITABLE_KEYBOARD_SELECTOR =
    `input,textarea,select,[contenteditable="true"],${BROWSER_PANEL_SELECTOR}`;

// Ctrl/Cmd+Z belongs to whatever is holding a text caret, because the platform
// answers it there with its own per-field text undo. Nothing else does: a
// button, checkbox, slider, colour swatch, select or tree row has no undo of
// its own, so the chord stays Grid's while one of them is focused. That is what
// keeps an edit made in a panel — the Component Editor, the properties pane —
// undoable without clicking back to the world first.
const NATIVE_UNDO_SELECTOR =
    `textarea,[contenteditable="true"],${BROWSER_PANEL_SELECTOR}`;
const NATIVE_UNDO_INPUT_TYPES = new Set([
    'text', 'search', 'url', 'tel', 'email', 'password', 'number'
]);

function isBrowserPanelTarget(element) {
    const tagName = String(element.tagName || '').toLowerCase();
    if (tagName === 'webview') return true;
    return element.hasAttribute?.('data-grid-browser-host') === true;
}

// The mobile keyboard launcher focuses a real text control because iOS only
// exposes its software keyboard to an editable element focused directly from a
// user gesture. It is not a text field from Grid's point of view: its sole job
// is to turn software-keyboard key events back into the same shortcuts a
// physical keyboard sends.
export function isMobileKeyboardProxy(element) {
    if (!element || typeof element !== 'object') return false;
    if (element.getAttribute?.(MOBILE_KEYBOARD_PROXY_ATTRIBUTE) === 'true') return true;
    const owner = element.closest?.(`[${MOBILE_KEYBOARD_PROXY_ATTRIBUTE}="true"]`);
    return owner?.getAttribute?.(MOBILE_KEYBOARD_PROXY_ATTRIBUTE) === 'true';
}

export function isInteractiveKeyboardTarget(element) {
    if (!element || typeof element !== 'object') return false;
    if (isMobileKeyboardProxy(element)) return false;
    if (element.isContentEditable) return true;
    if (isBrowserPanelTarget(element)) return true;
    const tagName = String(element.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select', 'button'].includes(tagName)) return true;
    if (tagName === 'a' && (element.href || element.getAttribute?.('href'))) return true;
    return !!element.closest?.(INTERACTIVE_KEYBOARD_SELECTOR);
}

export function isEditableKeyboardTarget(element) {
    if (!element || typeof element !== 'object') return false;
    if (isMobileKeyboardProxy(element)) return false;
    if (element.isContentEditable) return true;
    if (isBrowserPanelTarget(element)) return true;
    const tagName = String(element.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(tagName)) return true;
    return !!element.closest?.(EDITABLE_KEYBOARD_SELECTOR);
}

export function ownsNativeUndoTarget(element) {
    if (!element || typeof element !== 'object') return false;
    if (isMobileKeyboardProxy(element)) return false;
    if (element.isContentEditable) return true;
    if (isBrowserPanelTarget(element)) return true;
    const tagName = String(element.tagName || '').toLowerCase();
    if (tagName === 'textarea') return true;
    if (tagName === 'input') {
        // An input with no type attribute is a text field.
        return NATIVE_UNDO_INPUT_TYPES.has(String(element.type || 'text').toLowerCase());
    }
    return !!element.closest?.(NATIVE_UNDO_SELECTOR);
}

export function keyboardEventOwnsNativeUndo(event, documentRef = globalThis.document) {
    return ownsNativeUndoTarget(event?.target)
        || ownsNativeUndoTarget(documentRef?.activeElement);
}

export function keyboardEventTargetsInteractiveUI(event, documentRef = globalThis.document) {
    return isInteractiveKeyboardTarget(event?.target)
        || isInteractiveKeyboardTarget(documentRef?.activeElement);
}

export function keyboardEventTargetsEditableUI(event, documentRef = globalThis.document) {
    return isEditableKeyboardTarget(event?.target)
        || isEditableKeyboardTarget(documentRef?.activeElement);
}

export class InputController {
    constructor() {
        this.keys = {
            forward: false,
            backward: false,
            left: false,
            right: false,
            up: false,
            down: false,
            sprint: false,
            rotateLeft: false,
            rotateRight: false,
            lookUp: false,
            lookDown: false,
        };

        // Keybindings: code -> action (e.g., 'KeyW' -> 'moveForward')
        this.bindings = new Map();

        // Every bind() call is recorded here so a user layout can be reset.
        this.defaultBindings = new Map();

        // True when a user-customized layout is active; default bind() calls
        // from modules then defer to it instead of re-adding default keys.
        this.customized = false;

        // Actions the user deliberately left with no keys. Without this,
        // "no binding for this action" is indistinguishable from "module
        // hasn't registered its default yet", so the next bind() call — every
        // module re-registers on boot and on hot reload — would hand the
        // default key straight back and the clear would look like a reset.
        this.unboundActions = new Set();

        // Actions registered without a default key. Nothing binds them, so
        // they would be invisible to the keybind editor and unreachable
        // forever; this is what gives push-to-talk a row to be bound from.
        // Unlike unboundActions these are not a user decision, so they are
        // never persisted and a reset to defaults leaves them alone.
        //
        // Keyed by action to its owning module, because this is a shared
        // registry: a module that unloads must take its actions with it, or
        // the editor keeps offering rows whose listeners are gone.
        this.keylessActions = new Map();

        // Listeners: action -> Set of callbacks
        this.listeners = new Map();
        // Release listeners: action -> Set of callbacks, fired on keyup and
        // whenever held state is dropped. Hold-to-do-something actions need
        // the end of the press as much as the start, and a press that is
        // never reported as finished (focus left, module unloaded) would
        // leave the thing it opened open.
        this.releaseListeners = new Map();
        // action -> the set of KEYS currently holding it down. An action can
        // have two keys bound, and both can be down at once; tracking the
        // action alone would let the first release close it while the other
        // key is still held — for push to talk, that cuts the microphone
        // mid-sentence.
        this.heldKeys = new Map();
        // Observers for keydowns deliberately withheld from world actions.
        // This lets gesture owners invalidate partial gestures without
        // accidentally activating their normal action while UI has focus.
        this.suppressedKeyDownListeners = new Set();

        this.isRightMouseDown = false;
        this.mouseDelta = { x: 0, y: 0 };
        // The part of mouseDelta that came from a controller, and that part of
        // the last delta read. Look speed and invert apply to mouse and touch only.
        this.deviceLook = { x: 0, y: 0 };
        this.readDeviceLook = { x: 0, y: 0 };
        // Touch navigation of a flat canvas view: screen pixels the canvas was
        // dragged, and a pinch as a view-size factor around a screen point.
        this.canvasGesture = { panX: 0, panY: 0, scale: 1, centerX: null, centerY: null };

        // A held action can have more than one non-keyboard source at once.
        // Touch is one source; every connected controller gets its own source,
        // and adapters for other peripherals do too. Releasing or unplugging
        // one device therefore cannot cancel the same action on another.
        this._heldBySource = new Map();
        // Kept as an alias for older diagnostics that inspected this field.
        this._heldByTouch = new Set();
        this._heldBySource.set('touch', this._heldByTouch);

        // Analog movement from a pointing device that has one — today the
        // touch joystick. x strafes right, y drives forward, and the vector's
        // length is the throttle, so this is a level rather than a delta and
        // reading it must not clear it. Keyboard input leaves it at zero and
        // every consumer keeps the four-way boolean behavior.
        this.moveAxis = { x: 0, y: 0 };
        this.moveAxes = new Map();

        // Default bindings (Movement)
        this.bind('KeyW', 'forward');
        this.bind('KeyS', 'backward');
        this.bind('KeyA', 'left');
        this.bind('KeyD', 'right');
        this.bind('Space', 'up');
        this.bind('KeyZ', 'down');
        this.bind('ShiftLeft', 'sprint');
        this.bind('KeyQ', 'rotateLeft');
        this.bind('KeyE', 'rotateRight');

        // Keyboard-only camera control, for anyone without a mouse to drag or
        // who would rather not hold a button to look around. The arrows are a
        // second key on the yaw actions rather than a
        // parallel pair, so one row in the keybind editor owns turning left and
        // one owns turning right; pitch gets its
        // own actions. Page Up/Page Down join the vertical movement actions for
        // the same reason: they are Space and Z under a different key.
        this.bind('ArrowLeft', 'rotateLeft');
        this.bind('ArrowRight', 'rotateRight');
        this.bind('ArrowUp', 'lookUp');
        this.bind('ArrowDown', 'lookDown');
        this.bind('PageUp', 'up');
        this.bind('PageDown', 'down');

        // Handlers are kept so dispose() can remove them — a reloaded
        // input module must not leave a second set processing every key.
        this._windowHandlers = {
            keydown: (e) => this.onKeyDown(e),
            keyup: (e) => this.onKeyUp(e),
            mousedown: (e) => this.onMouseDown(e),
            mouseup: (e) => this.onMouseUp(e),
            mousemove: (e) => this.onMouseMove(e),
            focusin: (e) => this.onFocusIn(e),
            blur: () => this._releaseAllInputState(),
            contextmenu: (e) => {
                e.preventDefault();
                // Emit right-click event with position
                this._emitRightClick(e.clientX, e.clientY, e);
            }
        };

        // Presses are suppressible: UI layers stop keydown propagation to keep
        // world bindings from firing behind them, and bubble-phase listening
        // respects that. Releases are not: a keyup or mouseup stopped on its
        // way to the window (the context menu and Objects list both shield
        // their keystrokes that way) would leave the avatar walking — or the
        // camera dragging — on a button that is no longer down, until the key
        // is pressed and released again. Ending a press is always safe, so
        // releases are observed in the capture phase, which no deeper
        // handler's stopPropagation() can reach. focusin joins them because
        // it is an observation, not a shortcut any UI layer owns.
        this._captureEvents = new Set(['keyup', 'mouseup', 'focusin']);

        for (const [event, handler] of Object.entries(this._windowHandlers)) {
            window.addEventListener(event, handler, this._captureEvents.has(event));
        }
    }

    dispose() {
        this._releaseAllInputState();
        if (this._windowHandlers) {
            for (const [event, handler] of Object.entries(this._windowHandlers)) {
                window.removeEventListener(event, handler, this._captureEvents.has(event));
            }
            this._windowHandlers = null;
        }
        this.listeners.clear();
        this.releaseListeners.clear();
        this.suppressedKeyDownListeners.clear();
        this.rightClickListeners?.clear();
    }

    // Snapshot for hot reload: bindings and foreign action listeners
    // survive a swap of this controller.
    captureState() {
        return {
            bindings: new Map(this.bindings),
            defaultBindings: new Map(this.defaultBindings),
            customized: this.customized,
            unboundActions: new Set(this.unboundActions),
            keylessActions: new Map(this.keylessActions),
            listeners: new Map([...this.listeners].map(([action, set]) => [action, new Set(set)])),
            releaseListeners: new Map(
                [...this.releaseListeners].map(([action, set]) => [action, new Set(set)])),
            suppressedKeyDownListeners: new Set(this.suppressedKeyDownListeners),
            rightClickListeners: this.rightClickListeners ? new Set(this.rightClickListeners) : null,
        };
    }

    restoreState(state) {
        if (!state) return;
        if (state.bindings) this.bindings = new Map(state.bindings);
        if (state.defaultBindings) this.defaultBindings = new Map(state.defaultBindings);
        if (typeof state.customized === 'boolean') this.customized = state.customized;
        if (state.unboundActions) this.unboundActions = new Set(state.unboundActions);
        if (state.keylessActions) this.keylessActions = new Map(state.keylessActions);
        if (state.listeners) this.listeners = new Map([...state.listeners].map(([action, set]) => [action, new Set(set)]));
        if (state.releaseListeners) {
            this.releaseListeners = new Map(
                [...state.releaseListeners].map(([action, set]) => [action, new Set(set)]));
        }
        if (state.suppressedKeyDownListeners) {
            this.suppressedKeyDownListeners = new Set(state.suppressedKeyDownListeners);
        }
        if (state.rightClickListeners) this.rightClickListeners = new Set(state.rightClickListeners);
    }

    setDirectionalMovement(enabled) {
        const defaults = enabled
            ? { KeyA: 'left', KeyD: 'right', KeyQ: 'rotateLeft', KeyE: 'rotateRight' }
            : { KeyA: 'rotateLeft', KeyD: 'rotateRight', KeyQ: 'left', KeyE: 'right' };
        this._releaseKeyboardAndPointerState();
        for (const [code, action] of Object.entries(defaults)) {
            this.defaultBindings.set(code, action);
            // Explicit layouts remain owned by the keybind editor.
            if (!this.customized) this.bindings.set(code, action);
        }
    }

    bind(code, action) {
        this.defaultBindings.set(code, action);

        // A saved custom layout wins over default registrations for actions
        // it already covers, or that the user deliberately cleared (modules
        // re-register their defaults every boot).
        if (this.customized) {
            if (this.unboundActions.has(action)) return;
            for (const bound of this.bindings.values()) {
                if (bound === action) return;
            }

            // An action the layout says nothing about is new since it was
            // saved, so it does get its default key — but never by taking one
            // the user assigned to something else. Arriving unbound is one
            // click to fix in the keybind editor; quietly stealing the key
            // would break a binding they chose, and could strand the action
            // that had it.
            const holder = this.bindings.get(code);
            if (holder && holder !== action) {
                console.warn(
                    `[Input] '${action}' starts unbound: its default key '${code}' ` +
                    `belongs to '${holder}' in the saved layout`
                );
                return;
            }
        }

        // Surface silent key conflicts between modules instead of
        // last-write-wins with no trace.
        const current = this.bindings.get(code);
        if (current && current !== action) {
            console.warn(`[Input] Key '${code}' rebound from '${current}' to '${action}'`);
        }

        this.bindings.set(code, action);
    }

    unbind(code) {
        this.bindings.delete(code);
    }

    // Declare an action that ships with no key at all. It shows up in the
    // keybind editor like any other, so the user can give it one; until then
    // nothing triggers it. Returns a disposer, and the owner is what lets an
    // unloading module's actions be purged without it.
    registerAction(action, { owner = null } = {}) {
        if (typeof action !== 'string' || !action) return null;
        if (!owner) {
            console.warn(
                `[Input] Action '${action}' was registered with no owner; ` +
                'it will not be removed automatically when its module unloads'
            );
        }
        this.keylessActions.set(action, owner);
        return () => {
            if (this.keylessActions.get(action) === owner) this.unregisterAction(action);
        };
    }

    unregisterAction(action) {
        // The user's own binding for it is deliberately left alone: they may
        // reinstall or re-enable the module, and silently dropping the key
        // they chose would be the same as resetting it.
        return this.keylessActions.delete(action);
    }

    purgeActionsByOwner(owner) {
        if (!owner) return 0;
        let removed = 0;
        for (const [action, actionOwner] of [...this.keylessActions]) {
            if (actionOwner === owner && this.unregisterAction(action)) removed++;
        }
        return removed;
    }

    // Replace the layout with a user-saved map of code -> action, plus the
    // actions that layout deliberately leaves with no keys at all.
    applySavedBindings(map, unboundActions = []) {
        this.bindings = new Map(Object.entries(map));
        this.unboundActions = new Set(unboundActions);
        this.customized = true;

        // A layout cannot mention an action that did not exist when it was
        // saved, and replacing the map wholesale would leave every such action
        // with no key at all. Modules registering later are already covered,
        // because their bind() calls run after this; the ones registered
        // BEFORE it — this class's own movement and camera defaults — are not,
        // so replay them through the same guard. Anything the layout already
        // covers or deliberately cleared is left exactly as saved.
        for (const [code, action] of [...this.defaultBindings]) {
            this.bind(code, action);
        }
    }

    // Bind an additional key to an action (e.g. filling a second slot).
    // Returns the action displaced from that key, if any.
    addBinding(code, action) {
        if (!code || !action) return null;

        const displaced = this.bindings.get(code) || null;
        this.bindings.set(code, action);
        this.customized = true;
        this.unboundActions.delete(action);
        if (displaced) this._markUnboundIfLastKey(displaced);

        this._releaseKeyboardAction(displaced);
        return displaced === action ? null : displaced;
    }

    // Remove a single key from the layout (its action keeps other keys).
    removeBinding(code) {
        const action = this.bindings.get(code);
        if (!action) return;

        this.bindings.delete(code);
        this.customized = true;
        this._markUnboundIfLastKey(action);
        this._releaseKeyboardAction(action);
        // The keyup for a key that is no longer bound resolves to nothing, so
        // a rebind under a held key is the last chance to end the press.
    }

    // Drop every key for an action at once, leaving it deliberately unbound.
    clearAction(action) {
        if (!action) return;

        for (const [code, bound] of [...this.bindings]) {
            if (bound === action) this.bindings.delete(code);
        }
        this.customized = true;
        this.unboundActions.add(action);
        this._releaseKeyboardAction(action);
    }

    // An action with no keys left is only "unbound" if the user emptied it;
    // this runs from the paths where they did.
    _markUnboundIfLastKey(action) {
        for (const bound of this.bindings.values()) {
            if (bound === action) return;
        }
        this.unboundActions.add(action);
    }

    // Move a binding to a different key. Returns the action that was
    // displaced from the new key, if any (the caller can surface it).
    rebindKey(oldCode, newCode) {
        const action = this.bindings.get(oldCode);
        if (!action || !newCode || oldCode === newCode) return null;

        const displaced = this.bindings.get(newCode) || null;
        this.bindings.delete(oldCode);
        this.bindings.set(newCode, action);
        this.customized = true;
        this.unboundActions.delete(action);
        // Stealing another action's last key leaves it unbound on purpose;
        // otherwise its module would re-claim that key on the next boot and
        // silently take the binding back from the action the user gave it to.
        if (displaced) this._markUnboundIfLastKey(displaced);

        // Release any held state so keys don't stick through a rebind. Only
        // the keyboard's claim is dropped; a touch holding the same action is
        // not affected by which key it happens to also be bound to.
        this._releaseKeyboardAction(action);
        this._releaseKeyboardAction(displaced);

        return displaced === action ? null : displaced;
    }

    resetToDefaults() {
        this.bindings = new Map(this.defaultBindings);
        this.customized = false;
        this.unboundActions.clear();
        // Clear every source too, or the next compose resurrects a hold from a
        // key, touch, or controller that is no longer down.
        const heldActions = this._allHeldActions();
        this.heldKeys.clear();
        for (const held of this._heldBySource.values()) held.clear();
        this.moveAxes.clear();
        for (const key of Object.keys(this.keys)) {
            this.keys[key] = false;
        }
        this.moveAxis.x = 0;
        this.moveAxis.y = 0;
        for (const action of heldActions) this._notifyRelease(action);
    }

    getBindings() {
        // Return as array of { key, action } objects
        return Array.from(this.bindings.entries()).map(([key, action]) => ({ key, action }));
    }

    // Every action the editor should list, including ones the user emptied —
    // a cleared action still needs a row to be rebindable from.
    getActions() {
        const actions = [];
        const seen = new Set();
        const add = (action) => {
            if (!action || seen.has(action)) return;
            seen.add(action);
            actions.push(action);
        };
        // Registration order first so the list stays stable as keys move.
        for (const action of this.defaultBindings.values()) add(action);
        for (const action of this.keylessActions.keys()) add(action);
        for (const action of this.bindings.values()) add(action);
        for (const action of this.unboundActions) add(action);
        return actions;
    }

    isActionUnbound(action) {
        return this.unboundActions.has(action);
    }

    on(action, callback) {
        if (!this.listeners.has(action)) {
            this.listeners.set(action, new Set());
        }
        this.listeners.get(action).add(callback);
    }

    off(action, callback) {
        if (this.listeners.has(action)) {
            this.listeners.get(action).delete(callback);
        }
    }

    /**
     * Run an action's listeners without a key press, for on-screen controls
     * that mean the same thing as the keybind. Going through the action rather
     * than the owning module's own toggle keeps button and key on one path,
     * and keeps working when the user has cleared the key entirely.
     *
     * Returns false when nothing is listening — the owning module is absent,
     * or never bound the action — which is what a launcher reads to show
     * itself as unavailable instead of doing nothing on click.
     */
    triggerAction(action, event = null) {
        const callbacks = this.listeners.get(action);
        if (!callbacks?.size) return false;
        // onKeyDown dispatches through here too, so a listener that throws is
        // contained the same way whichever end it came from, and never
        // strands the listeners behind it.
        for (const callback of [...callbacks]) {
            try {
                callback(event);
            } catch (error) {
                console.error(`[Input] Error in '${action}' listener:`, error);
            }
        }
        return true;
    }

    hasActionListeners(action) {
        return (this.listeners.get(action)?.size || 0) > 0;
    }

    onRelease(action, callback) {
        if (typeof callback !== 'function') return;
        if (!this.releaseListeners.has(action)) {
            this.releaseListeners.set(action, new Set());
        }
        this.releaseListeners.get(action).add(callback);
    }

    offRelease(action, callback) {
        this.releaseListeners.get(action)?.delete(callback);
    }

    _notifyRelease(action, event = null) {
        for (const callback of this.releaseListeners.get(action) || []) {
            try {
                callback(event);
            } catch (error) {
                console.error(`[Input] Error in release listener for '${action}':`, error);
            }
        }
        return true;
    }

    _isActionHeld(action) {
        if ((this.heldKeys.get(action)?.size || 0) > 0) return true;
        for (const held of this._heldBySource.values()) {
            if (held.has(action)) return true;
        }
        return false;
    }

    _allHeldActions() {
        const actions = new Set(this.heldKeys.keys());
        for (const held of this._heldBySource.values()) {
            for (const action of held) actions.add(action);
        }
        return actions;
    }

    // End the keyboard's press regardless of how many keys were holding it.
    // Polled movement release observers are deliberately source-specific:
    // existing touch composition relies on observing the key release while the
    // composed movement value remains held by touch. Listener-only hold actions
    // (push to talk, extension actions) use the global last-source rule so a
    // controller can keep them alive after their keyboard key is released.
    _emitRelease(action, event = null) {
        if (!this.heldKeys.delete(action)) return false;
        this._composeAction(action);
        if (action in this.keys || !this._isActionHeld(action)) {
            this._notifyRelease(action, event);
        }
        return true;
    }

    // One key came up. The action is only released once its LAST held key has.
    _releaseKey(action, code, event = null) {
        const held = this.heldKeys.get(action);
        if (!held) return false;
        held.delete(code);
        if (held.size > 0) return false;
        return this._emitRelease(action, event);
    }

    onSuppressedKeyDown(callback) {
        if (typeof callback === 'function') this.suppressedKeyDownListeners.add(callback);
    }

    offSuppressedKeyDown(callback) {
        this.suppressedKeyDownListeners.delete(callback);
    }

    // Right-click event handlers
    onRightClick(callback) {
        if (!this.rightClickListeners) {
            this.rightClickListeners = new Set();
        }
        this.rightClickListeners.add(callback);
    }

    offRightClick(callback) {
        if (this.rightClickListeners) {
            this.rightClickListeners.delete(callback);
        }
    }

    _emitRightClick(x, y, event) {
        if (!this.rightClickListeners) return;

        this.rightClickListeners.forEach(cb => {
            try {
                cb({ x, y, event });
            } catch (e) {
                console.error('[Input] Error in right-click listener:', e);
            }
        });
    }

    onMouseDown(event) {
        if (event.button === 2) { // Right click
            this.isRightMouseDown = true;
        }
    }

    onMouseUp(event) {
        if (event.button === 2) {
            this.isRightMouseDown = false;
        }
    }

    onMouseMove(event) {
        if (this.isRightMouseDown) {
            this.mouseDelta.x += event.movementX;
            this.mouseDelta.y += event.movementY;
        }
    }

    getMouseDelta() {
        const delta = { ...this.mouseDelta };
        this.mouseDelta = { x: 0, y: 0 }; // Reset after reading
        this.readDeviceLook = this.deviceLook;
        this.deviceLook = { x: 0, y: 0 };
        return delta;
    }

    /** The controller's share of the delta getMouseDelta() last returned. */
    getDeviceLookDelta() {
        return { ...this.readDeviceLook };
    }

    // Look input from a device with no mouse. Camera look already flows
    // through mouseDelta, so touch drags join it there rather than growing a
    // second path the scene would have to consume separately.
    addLookDelta(x = 0, y = 0, { device = false } = {}) {
        if (Number.isFinite(x)) {
            this.mouseDelta.x += x;
            if (device) this.deviceLook.x += x;
        }
        if (Number.isFinite(y)) {
            this.mouseDelta.y += y;
            if (device) this.deviceLook.y += y;
        }
    }

    // Canvas navigation from a device with no wheel or middle button. Deltas
    // accumulate between frames like mouseDelta; `scale` multiplies the view
    // size (below 1 zooms in) around the latest `centerX`/`centerY`.
    addCanvasGesture({ panX = 0, panY = 0, scale = 1, centerX = null, centerY = null } = {}) {
        const gesture = this.canvasGesture;
        if (Number.isFinite(panX)) gesture.panX += panX;
        if (Number.isFinite(panY)) gesture.panY += panY;
        if (Number.isFinite(scale) && scale > 0) gesture.scale *= scale;
        if (Number.isFinite(centerX) && Number.isFinite(centerY)) {
            gesture.centerX = centerX;
            gesture.centerY = centerY;
        }
    }

    // Null when nothing happened since the last read.
    consumeCanvasGesture() {
        const gesture = this.canvasGesture;
        if (gesture.panX === 0 && gesture.panY === 0 && gesture.scale === 1) return null;
        this.canvasGesture = { panX: 0, panY: 0, scale: 1, centerX: null, centerY: null };
        return gesture;
    }

    // Drive an analog stick owned by one source. Also mirrors the vector onto
    // the four directional booleans: getKeys() is the documented way to read
    // movement, and a module that reads it should not see a motionless player
    // while any stick is held.
    setMoveAxis(x = 0, y = 0, source = 'touch', {
        deadzone = 0.15,
        mirrorActions = true
    } = {}) {
        const safeX = Number.isFinite(x) ? x : 0;
        const safeY = Number.isFinite(y) ? y : 0;
        // Past full deflection the direction is still meaningful but the
        // throttle is not, so clamp to the unit disc instead of the unit square
        // — a diagonal push must not outrun a straight one.
        const rawLength = Math.hypot(safeX, safeY);
        const length = Math.min(1, rawLength);

        // A thumb resting on glass is never exactly centered. The deadzone has
        // to zero the VECTOR, not just the booleans: core.scene treats any
        // nonzero axis as analog and scales speed by its length, so clearing
        // only the booleans still leaves the player creeping.
        //
        // Remapped rather than merely zeroed so speed is continuous — a hard
        // cut would make the stick jump straight to 15% throttle the instant
        // it engages.
        const boundedDeadzone = Number.isFinite(deadzone)
            ? Math.min(0.95, Math.max(0, deadzone))
            : 0.15;
        const throttle = length <= boundedDeadzone
            ? 0
            : (length - boundedDeadzone) / (1 - boundedDeadzone);
        // Scale by the raw length, not the clamped one. Otherwise an external
        // caller passing (1, 1) keeps that sqrt(2) magnitude even though the
        // comment and API contract say the vector is clamped to the unit disc.
        const scale = rawLength > 0 ? throttle / rawLength : 0;
        const axis = { x: safeX * scale, y: safeY * scale };
        const sourceId = String(source || 'touch');
        if (axis.x === 0 && axis.y === 0) this.moveAxes.delete(sourceId);
        else this.moveAxes.set(sourceId, axis);
        this._composeMoveAxis();

        // Device buttons already own their action claims and edge events. They
        // can add a digital vector to movement without creating a second set
        // of derived directional claims for the same physical controls.
        if (!mirrorActions) return;

        // Derived from the remapped vector so the booleans agree with it; a
        // component threshold keeps a mostly-forward push from flickering
        // left/right as the thumb wobbles. Routed through setActionState so a
        // stick that is not pushing left does not release a held A key.
        const component = 0.1;
        const absoluteX = Math.abs(axis.x);
        const absoluteY = Math.abs(axis.y);
        // The dominant nonzero component must always be represented through
        // getKeys(), even at low throttle just outside the radial deadzone.
        // Secondary components still need to clear the threshold so ordinary
        // thumb wobble does not flicker a perpendicular direction.
        const horizontalActive = absoluteX > 0 &&
            (absoluteX >= absoluteY || absoluteX > component);
        const verticalActive = absoluteY > 0 &&
            (absoluteY >= absoluteX || absoluteY > component);
        this.setActionState('right', horizontalActive && axis.x > 0, sourceId);
        this.setActionState('left', horizontalActive && axis.x < 0, sourceId);
        this.setActionState('forward', verticalActive && axis.y > 0, sourceId);
        this.setActionState('backward', verticalActive && axis.y < 0, sourceId);
    }

    _composeMoveAxis() {
        let x = 0;
        let y = 0;
        for (const axis of this.moveAxes.values()) {
            x += axis.x;
            y += axis.y;
        }
        const length = Math.hypot(x, y);
        if (length > 1) {
            x /= length;
            y /= length;
        }
        this.moveAxis.x = x;
        this.moveAxis.y = y;
    }

    getMoveAxis() {
        return { ...this.moveAxis };
    }

    // Read only accepted key presses. Never change bindings or swallow yaw
    // from a second source (arrows, remapped keys or a controller).
    getFlightControls() {
        // A saved layout owns even assignments that match the defaults.
        if (this.customized) {
            return {
                rotateLeft: this.keys.rotateLeft, rotateRight: this.keys.rotateRight,
                rollLeft: false, rollRight: false, strafe: this.getKeyboardMoveAxis().x
            };
        }
        const side = (turn, strafe, rollCode, strafeCode) => {
            const turning = this.heldKeys.get(turn);
            const sideways = this.heldKeys.get(strafe);
            const mmo = this.bindings.get(rollCode) === strafe;
            let yaw = false;
            if (turning) for (const code of turning) {
                if (code !== rollCode && !(mmo && code === strafeCode)) yaw = true;
            }
            for (const actions of this._heldBySource.values()) {
                if (actions.has(turn)) yaw = true;
            }
            const roll = turning?.has(rollCode) || (mmo && sideways?.has(rollCode));
            const slide = mmo ? turning?.has(strafeCode) : sideways?.size;
            return { yaw, roll: !!roll, slide: !!slide };
        };
        const left = side('rotateLeft', 'left', 'KeyQ', 'KeyA');
        const right = side('rotateRight', 'right', 'KeyE', 'KeyD');
        return {
            rotateLeft: left.yaw, rotateRight: right.yaw,
            rollLeft: left.roll, rollRight: right.roll,
            strafe: Number(right.slide) - Number(left.slide)
        };
    }

    // Keyboard-only horizontal input lets the scene combine a paired keyboard
    // with the analog stick without re-adding the booleans the stick mirrors.
    getKeyboardMoveAxis() {
        const held = (action) => (this.heldKeys.get(action)?.size || 0) > 0;
        return {
            x: (held('right') ? 1 : 0) - (held('left') ? 1 : 0),
            y: (held('forward') ? 1 : 0) - (held('backward') ? 1 : 0)
        };
    }

    // Hold or release a movement action from a source that is not a key.
    setActionState(action, pressed, source = 'touch') {
        if (!(action in this.keys)) return;
        const sourceId = String(source || 'touch');
        let held = this._heldBySource.get(sourceId);
        if (!held) {
            held = new Set();
            this._heldBySource.set(sourceId, held);
        }
        if (pressed) held.add(action);
        else held.delete(action);
        this._composeAction(action);
    }

    // Button-like device input also drives listener actions (window toggles,
    // push to talk, extension actions). The first source starts the action and
    // the last source ends it; two controllers mapped to the same action never
    // double-toggle or release each other.
    setDeviceActionState(action, pressed, source, event = null, { trigger = true } = {}) {
        if (typeof action !== 'string' || !action) return false;
        const sourceId = String(source || 'device');
        let held = this._heldBySource.get(sourceId);
        if (!held) {
            held = new Set();
            this._heldBySource.set(sourceId, held);
        }
        const sourceHeld = held.has(action);
        const globallyHeld = this._isActionHeld(action);
        if (pressed) {
            if (sourceHeld) return false;
            held.add(action);
            this._composeAction(action);
            if (!globallyHeld && trigger) this.triggerAction(action, event);
            return true;
        }
        if (!sourceHeld) return false;
        held.delete(action);
        this._composeAction(action);
        if (globallyHeld && !this._isActionHeld(action) && trigger) {
            this._notifyRelease(action, event);
        }
        return true;
    }

    releaseInputSource(source, event = null) {
        const sourceId = String(source || '');
        if (!sourceId) return false;
        const held = this._heldBySource.get(sourceId);
        const actions = held ? [...held] : [];
        const axisRemoved = this.moveAxes.delete(sourceId);
        if (held) {
            held.clear();
            if (sourceId !== 'touch') this._heldBySource.delete(sourceId);
        }
        for (const action of actions) {
            this._composeAction(action);
            if (!this._isActionHeld(action)) this._notifyRelease(action, event);
        }
        if (axisRemoved) this._composeMoveAxis();
        return actions.length > 0 || axisRemoved;
    }

    // An action is held while ANY source holds it.
    _composeAction(action) {
        if (!(action in this.keys)) return;
        this.keys[action] = this._isActionHeld(action);
    }

    // Rebinding takes a key away mid-hold, so the keyboard's claim has to go
    // with it. A touch holding the same action keeps its own claim.
    _releaseKeyboardAction(action, event = null) {
        if (!action) return;
        this._emitRelease(action, event);
        this._composeAction(action);
    }

    // Focus moving into an embedded browsing context — a browser panel's
    // <webview>, the shadow host that stands in for it, or an iframe — takes
    // the keyboard with it: Chromium delivers every later key event to the
    // guest document, so the keyup for a press held right now will never
    // reach this window, and window blur does not fire either (the OS window
    // keeps focus). This moment is the last chance to end those presses.
    // Mouse buttons follow the same rule, so drag-look state resets with
    // them. Touch holds are exempt: touch events keep targeting the element
    // the touch started on, whatever has focus.
    onFocusIn(event) {
        const target = event?.target;
        if (!target || typeof target !== 'object') return;
        const tagName = String(target.tagName || '').toLowerCase();
        if (tagName !== 'iframe' && !isBrowserPanelTarget(target)) return;
        this._releaseKeyboardAndPointerState();
    }

    // Ends every press whose matching release event can no longer reach this
    // window. Touch state is deliberately left alone; its end events are
    // delivered to the touched element, not the focused one.
    _releaseKeyboardAndPointerState() {
        for (const action of [...this.heldKeys.keys()]) this._emitRelease(action);
        this.isRightMouseDown = false;
        this.mouseDelta.x = 0;
        this.mouseDelta.y = 0;
        this.deviceLook = { x: 0, y: 0 };
    }

    _releaseAllInputState() {
        const heldActions = this._allHeldActions();
        this.heldKeys.clear();
        for (const held of this._heldBySource.values()) held.clear();
        this.moveAxes.clear();
        this.isRightMouseDown = false;
        this.mouseDelta.x = 0;
        this.mouseDelta.y = 0;
        this.deviceLook = { x: 0, y: 0 };
        for (const key of Object.keys(this.keys)) this.keys[key] = false;
        this.moveAxis.x = 0;
        this.moveAxis.y = 0;
        // Losing focus mid-press is exactly when a hold-to-do-something action
        // must be told the press ended: nothing else will ever report the
        // release, and the thing it opened would stay open.
        for (const action of heldActions) this._notifyRelease(action);
    }

    onKeyDown(event) {
        const action = this.bindings.get(event?.code);
        const targetsInteractiveUI = keyboardEventTargetsInteractiveUI(event);
        const targetsEditableUI = keyboardEventTargetsEditableUI(event);
        const isHeldWorldAction = !!action && action in this.keys;
        const isNativeActivationKey = ['Space', 'Enter', 'NumpadEnter'].includes(event?.code);
        // Electron's macOS DevTools accelerator reaches the renderer before
        // opening DevTools. Matching just KeyI also toggled Inventory behind
        // it. Keep this native chord separate from Grid's Ctrl/Cmd+Shift+I
        // browser-panel forwarding shortcut, which still belongs to Inventory.
        const modifiedWorldKey = action === 'down' && (event?.ctrlKey || event?.metaKey || event?.altKey)
            && !/^(Control|Meta|Alt)(Left|Right)$/.test(event?.code || '');
        const opensNativeDevTools = event?.code === 'KeyI' && event.metaKey && event.altKey;
        // Editable controls keep every shortcut. Buttons, links, and ARIA
        // widgets only keep held world movement and their native activation
        // keys; window shortcuts such as Escape continue to work after a
        // button was clicked.
        if (event?.defaultPrevented || event?.isComposing || opensNativeDevTools || modifiedWorldKey
            || targetsEditableUI
            || (targetsInteractiveUI && (isHeldWorldAction || isNativeActivationKey))) {
            for (const callback of this.suppressedKeyDownListeners) {
                try {
                    callback({ action: action || null, event });
                } catch (error) {
                    console.error('[Input] Error in suppressed-key listener:', error);
                }
            }
            return;
        }

        if (action) {
            if (!this.heldKeys.has(action)) this.heldKeys.set(action, new Set());
            this.heldKeys.get(action).add(event?.code);
            // Update state after recording the key so multiple bindings for
            // the same movement action compose correctly.
            this._composeAction(action);

            // The same dispatch an on-screen control gets, so a key and the
            // button that stands in for it cannot drift apart — including in
            // how a throwing listener is contained.
            this.triggerAction(action, event);
        }
    }

    onKeyUp(event) {
        // Releases always clear held movement state. Focus may move into a UI
        // control while a world key is held; ignoring that keyup would leave
        // the player drifting until the key was pressed again.
        const action = this.bindings.get(event.code);
        if (action) {
            this._releaseKey(action, event.code, event);
            this._composeAction(action);
        }
    }

    _isTypingInTextField(event = null) {
        return keyboardEventTargetsInteractiveUI(event);
    }
}
