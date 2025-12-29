export class InputController {
    constructor() {
        this.keys = {
            forward: false,
            backward: false,
            left: false,
            right: false,
            up: false,
            down: false,
            rotateLeft: false,
            rotateRight: false,
        };

        // Keybindings: code -> action (e.g., 'KeyW' -> 'moveForward')
        this.bindings = new Map();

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
        this.bind('KeyZ', 'down');
        this.bind('KeyQ', 'rotateLeft');
        this.bind('KeyE', 'rotateRight');

        window.addEventListener('keydown', (e) => this.onKeyDown(e));
        window.addEventListener('keyup', (e) => this.onKeyUp(e));

        window.addEventListener('mousedown', (e) => this.onMouseDown(e));
        window.addEventListener('mouseup', (e) => this.onMouseUp(e));
        window.addEventListener('mousemove', (e) => this.onMouseMove(e));
        window.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            // Emit right-click event with position
            this._emitRightClick(e.clientX, e.clientY, e);
        });
    }

    bind(code, action) {
        this.bindings.set(code, action);
    }

    unbind(code) {
        this.bindings.delete(code);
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
