import { ConsoleManager } from './ConsoleManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.console loading...');

        this.manager = new ConsoleManager(grid);
        this.manager.init();

        // Bind API
        this.api.log = this.manager.log.bind(this.manager);
        this.api.registerCommand = this.manager.registerCommand.bind(this.manager);
        this.api.setupInput = this.manager.setupInput.bind(this.manager);
    },

    api: {
        log(message, color) {
            this.manager.log(message, color);
        },

        registerCommand(name, callback, help) {
            this.manager.registerCommand(name, callback, help);
        },

        setupInput() {
            this.manager.setupInput();
        }
    }
};
