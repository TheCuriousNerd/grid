import { ConsoleManager } from './ConsoleManager.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.console loading...');

        this.manager = new ConsoleManager(grid);
        // Hot reload: restore commands other modules had registered.
        this.manager.init(ctx?.previousState?.commands);

        // At boot core.input loads after us and the Engine calls
        // setupInput(); on a hot reload input is already there.
        if (grid.modules.has('core.input')) {
            this.manager.setupInput();
        }

        // Commands registered with an owner tag vanish with their module.
        grid.modules.on('module:unloaded', ({ id }) => {
            this.manager?.purgeCommandsByOwner(id);
        });

        // Bind API
        this.api.log = this.manager.log.bind(this.manager);
        this.api.registerCommand = this.manager.registerCommand.bind(this.manager);
        this.api.unregisterCommand = this.manager.unregisterCommand.bind(this.manager);
        this.api.setupInput = this.manager.setupInput.bind(this.manager);
    },

    onUnload(grid, { reloading } = {}) {
        // Copy before dispose() clears the map.
        const commands = reloading && this.manager ? new Map(this.manager.commands) : null;

        // Restores the patched console.* and removes the overlay.
        this.manager?.dispose();
        this.manager = null;

        if (commands) return { commands };
    },

    api: {
        log(message, color) {
            this.manager.log(message, color);
        },

        registerCommand(name, callback, help, options) {
            return this.manager.registerCommand(name, callback, help, options);
        },

        unregisterCommand(name) {
            this.manager.unregisterCommand(name);
        },

        setupInput() {
            this.manager.setupInput();
        }
    }
};
