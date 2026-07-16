import { InputController } from './InputController.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.input loading...');
        this.controller = new InputController();

        // Apply a user-customized layout saved from the Keybinds menu.
        const saved = grid.modules.get('core.storage')?.api?.get?.('keybindings', null);
        if (saved && typeof saved === 'object' && Object.keys(saved).length > 0) {
            this.controller.applySavedBindings(saved);
            console.log('[Input] Applied saved keybindings');
        }

        // Hot reload: other modules' bindings and action listeners were
        // registered into the previous controller — carry them over so a
        // reload doesn't silently kill every consumer hotkey.
        const previous = ctx?.previousState;
        if (previous) {
            this.controller.restoreState(previous);
        }

        // Bind API methods to maintain correct 'this' context
        this.api.getKeys = this.api.getKeys.bind(this);
        this.api.getMouseDelta = this.api.getMouseDelta.bind(this);
        this.api.bind = this.api.bind.bind(this);
        this.api.unbind = this.api.unbind.bind(this);
        this.api.rebindKey = this.api.rebindKey.bind(this);
        this.api.addBinding = this.api.addBinding.bind(this);
        this.api.removeBinding = this.api.removeBinding.bind(this);
        this.api.resetBindings = this.api.resetBindings.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
        this.api.onSuppressedKeyDown = this.api.onSuppressedKeyDown.bind(this);
        this.api.offSuppressedKeyDown = this.api.offSuppressedKeyDown.bind(this);
        this.api.getBindings = this.api.getBindings.bind(this);
        this.api.onRightClick = this.api.onRightClick.bind(this);
        this.api.offRightClick = this.api.offRightClick.bind(this);
    },

    onUnload(grid, { reloading } = {}) {
        const state = reloading ? this.controller?.captureState() : null;
        this.controller?.dispose();
        this.controller = null;
        if (state) return state;
    },

    _saveBindings() {
        const storage = this.grid.modules.get('core.storage');
        const map = {};
        for (const { key, action } of this.controller.getBindings()) {
            map[key] = action;
        }
        storage?.api?.set?.('keybindings', map);
    },

    // Keep direct methods for backward compatibility
    getKeys() {
        return this.controller.keys;
    },

    getMouseDelta() {
        return this.controller.getMouseDelta();
    },

    // API object for consistent access pattern
    api: {
        getKeys() {
            return this.controller.keys;
        },

        getMouseDelta() {
            return this.controller.getMouseDelta();
        },

        bind(code, action) {
            this.controller.bind(code, action);
        },

        unbind(code) {
            this.controller.unbind(code);
        },

        // Move a binding to a different key and persist the layout.
        // Returns the action displaced from the new key, if any.
        rebindKey(oldCode, newCode) {
            const displaced = this.controller.rebindKey(oldCode, newCode);
            this._saveBindings();
            return displaced;
        },

        // Bind an extra key to an action and persist the layout.
        addBinding(code, action) {
            const displaced = this.controller.addBinding(code, action);
            this._saveBindings();
            return displaced;
        },

        // Remove one key from the layout and persist it.
        removeBinding(code) {
            this.controller.removeBinding(code);
            this._saveBindings();
        },

        // Restore the default layout and clear the saved one.
        resetBindings() {
            this.controller.resetToDefaults();
            this.grid.modules.get('core.storage')?.api?.set?.('keybindings', null);
        },

        on(action, callback) {
            this.controller.on(action, callback);
        },

        off(action, callback) {
            this.controller.off(action, callback);
        },

        onSuppressedKeyDown(callback) {
            this.controller.onSuppressedKeyDown(callback);
        },

        offSuppressedKeyDown(callback) {
            this.controller.offSuppressedKeyDown(callback);
        },

        getBindings() {
            return this.controller.getBindings();
        },

        onRightClick(callback) {
            this.controller.onRightClick(callback);
        },

        offRightClick(callback) {
            this.controller.offRightClick(callback);
        }
    }
};
