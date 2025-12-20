import { InputController } from './InputController.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.input loading...');
        this.controller = new InputController();

        // Bind API methods to maintain correct 'this' context
        this.api.getKeys = this.api.getKeys.bind(this);
        this.api.getMouseDelta = this.api.getMouseDelta.bind(this);
        this.api.bind = this.api.bind.bind(this);
        this.api.unbind = this.api.unbind.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
        this.api.getBindings = this.api.getBindings.bind(this);
        this.api.onRightClick = this.api.onRightClick.bind(this);
        this.api.offRightClick = this.api.offRightClick.bind(this);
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

        on(action, callback) {
            this.controller.on(action, callback);
        },

        off(action, callback) {
            this.controller.off(action, callback);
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
