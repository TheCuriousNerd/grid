// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { ConsoleManager } from './ConsoleManager.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.console loading...');

        this.manager = new ConsoleManager(grid);
        // Hot reload: restore the bounded log stream, console tabs and
        // commands other modules had registered.
        this.manager.init(ctx?.previousState);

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
        this.api.listCommands = this.manager.listCommands.bind(this.manager);
        this.api.log = this.manager.log.bind(this.manager);
        this.api.registerCommand = this.manager.registerCommand.bind(this.manager);
        this.api.unregisterCommand = this.manager.unregisterCommand.bind(this.manager);
        this.api.setupInput = this.manager.setupInput.bind(this.manager);
    },

    onUnload(grid, { reloading } = {}) {
        // Capture before dispose() closes the managed window and clears the
        // command registry.
        const state = reloading && this.manager ? this.manager.captureState() : null;

        // Restores the patched console.* and removes managed console views.
        this.manager?.dispose();
        this.manager = null;

        if (state) return state;
    },

    api: {
        listCommands() {
            return this.manager?.listCommands() || [];
        },

        log(message, color, level) {
            this.manager.log(message, color, level);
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
