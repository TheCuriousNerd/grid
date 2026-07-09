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

        // Listeners: action -> Set of callbacks
        this.listeners = new Map();

        this.isRightMouseDown = false;
        this.mouseDelta = { x: 0, y: 0 };

        // Default bindings (Movement)
        this.bind('KeyW', 'forward');
        this.bind('KeyS', 'backward');
        this.bind('KeyA', 'left');
        this.bind('KeyD', 'right');
        this.bind('Space', 'up');
        this.bind('ControlLeft', 'down');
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
        if (this._windowHandlers) {
            for (const [event, handler] of Object.entries(this._windowHandlers)) {
                window.removeEventListener(event, handler);
            }
            this._windowHandlers = null;
        }
        this.listeners.clear();
        this.rightClickListeners?.clear();
    }

    // Snapshot for hot reload: bindings and foreign action listeners
    // survive a swap of this controller.
    captureState() {
        return {
            bindings: new Map(this.bindings),
            defaultBindings: new Map(this.defaultBindings),
            customized: this.customized,
            listeners: new Map([...this.listeners].map(([action, set]) => [action, new Set(set)])),
            rightClickListeners: this.rightClickListeners ? new Set(this.rightClickListeners) : null,
        };
    }

    restoreState(state) {
        if (!state) return;
        if (state.bindings) this.bindings = new Map(state.bindings);
        if (state.defaultBindings) this.defaultBindings = new Map(state.defaultBindings);
        if (typeof state.customized === 'boolean') this.customized = state.customized;
        if (state.listeners) this.listeners = new Map([...state.listeners].map(([action, set]) => [action, new Set(set)]));
        if (state.rightClickListeners) this.rightClickListeners = new Set(state.rightClickListeners);
    }

    bind(code, action) {
        this.defaultBindings.set(code, action);

        // A saved custom layout wins over default registrations for actions
        // it already covers (modules re-register their defaults every boot).
        if (this.customized) {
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

    // Replace the layout with a user-saved map of code -> action.
    applySavedBindings(map) {
        this.bindings = new Map(Object.entries(map));
        this.customized = true;
    }

    // Bind an additional key to an action (e.g. filling a second slot).
    // Returns the action displaced from that key, if any.
    addBinding(code, action) {
        if (!code || !action) return null;

        const displaced = this.bindings.get(code) || null;
        this.bindings.set(code, action);
        this.customized = true;

        if (displaced && displaced in this.keys) this.keys[displaced] = false;
        return displaced === action ? null : displaced;
    }

    // Remove a single key from the layout (its action keeps other keys).
    removeBinding(code) {
        const action = this.bindings.get(code);
        if (!action) return;

        this.bindings.delete(code);
        this.customized = true;
        if (action in this.keys) this.keys[action] = false;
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

        // Release any held state so keys don't stick through a rebind.
        if (action in this.keys) this.keys[action] = false;
        if (displaced && displaced in this.keys) this.keys[displaced] = false;

        return displaced === action ? null : displaced;
    }

    resetToDefaults() {
        this.bindings = new Map(this.defaultBindings);
        this.customized = false;
        for (const key of Object.keys(this.keys)) {
            this.keys[key] = false;
        }
    }

    getBindings() {
        // Return as array of { key, action } objects
        return Array.from(this.bindings.entries()).map(([key, action]) => ({ key, action }));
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

    onKeyDown(event) {
        // Ignore keyboard input when user is typing in text fields
        if (this._isTypingInTextField()) {
            return;
        }

        // console.log('InputController: KeyDown', event.code);
        const action = this.bindings.get(event.code);
        if (action) {
            console.log(`InputController: Triggering action '${action}' for key '${event.code}'`);
            // Update state if it's a known movement key
            if (action in this.keys) {
                this.keys[action] = true;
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
        // Ignore keyboard input when user is typing in text fields
        if (this._isTypingInTextField()) {
            return;
        }

        const action = this.bindings.get(event.code);
        if (action) {
            // Update state if it's a known movement key
            if (action in this.keys) {
                this.keys[action] = false;
            }
        }
    }

    _isTypingInTextField() {
        const activeElement = document.activeElement;
        if (!activeElement) return false;

        const tagName = activeElement.tagName.toLowerCase();
        const isContentEditable = activeElement.isContentEditable;

        // Check if user is typing in input, textarea, or contenteditable elements
        return (
            tagName === 'input' ||
            tagName === 'textarea' ||
            tagName === 'select' ||
            isContentEditable
        );
    }
}
