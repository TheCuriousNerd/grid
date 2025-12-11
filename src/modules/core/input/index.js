import { InputController } from './InputController.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.input loading...');
        this.controller = new InputController();
    },

    getKeys() {
        return this.controller.keys;
    },

    getMouseDelta() {
        return this.controller.getMouseDelta();
    }
};
