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
    '[role="menuitem"]',
    '[role="option"]',
    '[data-grid-world-surface="true"]',
    BROWSER_PANEL_SELECTOR
].join(',');

const EDITABLE_KEYBOARD_SELECTOR =
    `input,textarea,select,[contenteditable="true"],${BROWSER_PANEL_SELECTOR}`;

function isBrowserPanelTarget(element) {
    const tagName = String(element.tagName || '').toLowerCase();
    if (tagName === 'webview') return true;
    return element.hasAttribute?.('data-grid-browser-host') === true;
}

export function isInteractiveKeyboardTarget(element) {
    if (!element || typeof element !== 'object') return false;
    if (element.isContentEditable) return true;
    if (isBrowserPanelTarget(element)) return true;
    const tagName = String(element.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select', 'button'].includes(tagName)) return true;
    if (tagName === 'a' && (element.href || element.getAttribute?.('href'))) return true;
    return !!element.closest?.(INTERACTIVE_KEYBOARD_SELECTOR);
}

export function isEditableKeyboardTarget(element) {
    if (!element || typeof element !== 'object') return false;
    if (element.isContentEditable) return true;
    if (isBrowserPanelTarget(element)) return true;
    const tagName = String(element.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(tagName)) return true;
    return !!element.closest?.(EDITABLE_KEYBOARD_SELECTOR);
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

        // Listeners: action -> Set of callbacks
        this.listeners = new Map();
        // Observers for keydowns deliberately withheld from world actions.
        // This lets gesture owners invalidate partial gestures without
        // accidentally activating their normal action while UI has focus.
        this.suppressedKeyDownListeners = new Set();

        this.isRightMouseDown = false;
        this.mouseDelta = { x: 0, y: 0 };

        // A held action can have more than one source at once: an iPad with a
        // paired keyboard drives both. Tracking them separately and composing
        // is what keeps a touch release from clearing a physically held key
        // (and vice versa) — writing this.keys directly from either source
        // makes the last writer win and strands the other until its next press.
        this._heldByKeyboard = new Set();
        this._heldByTouch = new Set();

        // Analog movement from a pointing device that has one — today the
        // touch joystick. x strafes right, y drives forward, and the vector's
        // length is the throttle, so this is a level rather than a delta and
        // reading it must not clear it. Keyboard input leaves it at zero and
        // every consumer keeps the four-way boolean behavior.
        this.moveAxis = { x: 0, y: 0 };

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

        // Handlers are kept so dispose() can remove them — a reloaded
        // input module must not leave a second set processing every key.
        this._windowHandlers = {
            keydown: (e) => this.onKeyDown(e),
            keyup: (e) => this.onKeyUp(e),
            mousedown: (e) => this.onMouseDown(e),
            mouseup: (e) => this.onMouseUp(e),
            mousemove: (e) => this.onMouseMove(e),
            blur: () => this._releaseAllInputState(),
            contextmenu: (e) => {
                e.preventDefault();
                // Emit right-click event with position
                this._emitRightClick(e.clientX, e.clientY, e);
            }
        };

        for (const [event, handler] of Object.entries(this._windowHandlers)) {
            window.addEventListener(event, handler);
        }
    }

    dispose() {
        this._releaseAllInputState();
        if (this._windowHandlers) {
            for (const [event, handler] of Object.entries(this._windowHandlers)) {
                window.removeEventListener(event, handler);
            }
            this._windowHandlers = null;
        }
        this.listeners.clear();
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
            listeners: new Map([...this.listeners].map(([action, set]) => [action, new Set(set)])),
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
        if (state.listeners) this.listeners = new Map([...state.listeners].map(([action, set]) => [action, new Set(set)]));
        if (state.suppressedKeyDownListeners) {
            this.suppressedKeyDownListeners = new Set(state.suppressedKeyDownListeners);
        }
        if (state.rightClickListeners) this.rightClickListeners = new Set(state.rightClickListeners);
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

    // Replace the layout with a user-saved map of code -> action, plus the
    // actions that layout deliberately leaves with no keys at all.
    applySavedBindings(map, unboundActions = []) {
        this.bindings = new Map(Object.entries(map));
        this.unboundActions = new Set(unboundActions);
        this.customized = true;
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
        // Clear the sources too, or the next compose resurrects a hold from a
        // key that is no longer down.
        this._heldByKeyboard.clear();
        this._heldByTouch.clear();
        for (const key of Object.keys(this.keys)) {
            this.keys[key] = false;
        }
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
        return delta;
    }

    // Look input from a device with no mouse. Camera look already flows
    // through mouseDelta, so touch drags join it there rather than growing a
    // second path the scene would have to consume separately.
    addLookDelta(x = 0, y = 0) {
        if (Number.isFinite(x)) this.mouseDelta.x += x;
        if (Number.isFinite(y)) this.mouseDelta.y += y;
    }

    // Drive an analog stick. Also mirrors the vector onto the four directional
    // booleans: getKeys() is the documented way to read movement, and a module
    // that reads it should not see a motionless player while the stick is held.
    setMoveAxis(x = 0, y = 0) {
        const safeX = Number.isFinite(x) ? x : 0;
        const safeY = Number.isFinite(y) ? y : 0;
        // Past full deflection the direction is still meaningful but the
        // throttle is not, so clamp to the unit disc instead of the unit square
        // — a diagonal push must not outrun a straight one.
        const length = Math.min(1, Math.hypot(safeX, safeY));

        // A thumb resting on glass is never exactly centered. The deadzone has
        // to zero the VECTOR, not just the booleans: core.scene treats any
        // nonzero axis as analog and scales speed by its length, so clearing
        // only the booleans still leaves the player creeping.
        //
        // Remapped rather than merely zeroed so speed is continuous — a hard
        // cut would make the stick jump straight to 15% throttle the instant
        // it engages.
        const deadzone = 0.15;
        const throttle = length <= deadzone ? 0 : (length - deadzone) / (1 - deadzone);
        const scale = length > 0 ? throttle / length : 0;
        this.moveAxis.x = safeX * scale;
        this.moveAxis.y = safeY * scale;

        // Derived from the remapped vector so the booleans agree with it; a
        // component threshold keeps a mostly-forward push from flickering
        // left/right as the thumb wobbles. Routed through setActionState so a
        // stick that is not pushing left does not release a held A key.
        const component = 0.1;
        this.setActionState('right', this.moveAxis.x > component);
        this.setActionState('left', this.moveAxis.x < -component);
        this.setActionState('forward', this.moveAxis.y > component);
        this.setActionState('backward', this.moveAxis.y < -component);
    }

    getMoveAxis() {
        return { ...this.moveAxis };
    }

    // Hold or release a movement action from a source that is not a key.
    setActionState(action, pressed) {
        if (!(action in this.keys)) return;
        if (pressed) this._heldByTouch.add(action);
        else this._heldByTouch.delete(action);
        this._composeAction(action);
    }

    // An action is held while ANY source holds it.
    _composeAction(action) {
        if (!(action in this.keys)) return;
        this.keys[action] = this._heldByKeyboard.has(action) ||
            this._heldByTouch.has(action);
    }

    // Rebinding takes a key away mid-hold, so the keyboard's claim has to go
    // with it. A touch holding the same action keeps its own claim.
    _releaseKeyboardAction(action) {
        if (!action || !(action in this.keys)) return;
        this._heldByKeyboard.delete(action);
        this._composeAction(action);
    }

    _releaseAllInputState() {
        this._heldByKeyboard.clear();
        this._heldByTouch.clear();
        for (const key of Object.keys(this.keys)) this.keys[key] = false;
        this.isRightMouseDown = false;
        this.mouseDelta.x = 0;
        this.mouseDelta.y = 0;
        this.moveAxis.x = 0;
        this.moveAxis.y = 0;
    }

    onKeyDown(event) {
        const action = this.bindings.get(event?.code);
        const targetsInteractiveUI = keyboardEventTargetsInteractiveUI(event);
        const targetsEditableUI = keyboardEventTargetsEditableUI(event);
        const isHeldWorldAction = !!action && action in this.keys;
        const isNativeActivationKey = ['Space', 'Enter', 'NumpadEnter'].includes(event?.code);
        // Editable controls keep every shortcut. Buttons, links, and ARIA
        // widgets only keep held world movement and their native activation
        // keys; window shortcuts such as Escape continue to work after a
        // button was clicked.
        if (event?.defaultPrevented || event?.isComposing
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

        // console.log('InputController: KeyDown', event.code);
        if (action) {
            console.log(`InputController: Triggering action '${action}' for key '${event.code}'`);
            // Update state if it's a known movement key
            if (action in this.keys) {
                this._heldByKeyboard.add(action);
                this._composeAction(action);
            }

            // Trigger listeners
            const callbacks = this.listeners.get(action);
            if (callbacks) {
                console.log(`InputController: Found ${callbacks.size} listeners for '${action}'`);
                callbacks.forEach(cb => cb(event));
            } else {
                console.warn(`InputController: No listeners for action '${action}'`);
            }
        } else {
            // console.log(`InputController: No binding for '${event.code}'`);
        }
    }

    onKeyUp(event) {
        // Releases always clear held movement state. Focus may move into a UI
        // control while a world key is held; ignoring that keyup would leave
        // the player drifting until the key was pressed again.
        const action = this.bindings.get(event.code);
        if (action) {
            // Update state if it's a known movement key
            this._releaseKeyboardAction(action);
        }
    }

    _isTypingInTextField(event = null) {
        return keyboardEventTargetsInteractiveUI(event);
    }
}
