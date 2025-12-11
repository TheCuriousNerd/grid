export class ModuleManager {
    constructor(grid) {
        this.grid = grid;
        this.modules = new Map(); // id -> module instance
        this.manifests = new Map(); // id -> manifest
        this.loadOrder = [];
    }

    async loadModule(id, moduleDef, manifest = {}) {
        console.log(`Loading module: ${id}`);

        // Simple manifest validation
        manifest.id = id;
        this.manifests.set(id, manifest);

        // Instantiate
        const module = moduleDef; // For now assuming moduleDef is the export object
        this.modules.set(id, module);
        this.loadOrder.push(id);

        // Lifecycle: onLoad
        if (module.onLoad) {
            await module.onLoad(this.grid);
        }

        return module;
    }

    get(id) {
        return this.modules.get(id);
    }

    has(id) {
        return this.modules.has(id);
    }

    update(deltaTime) {
        for (const id of this.loadOrder) {
            const module = this.modules.get(id);
            if (module.onUpdate) {
                module.onUpdate(deltaTime);
            }
        }
    }

    // Event bus implementation
    emit(event, data) {
        if (this.listeners && this.listeners.has(event)) {
            for (const handler of this.listeners.get(event)) {
                try {
                    handler(data);
                } catch (e) {
                    console.error(`Error in event handler for ${event}:`, e);
                }
            }
        }
    }

    on(event, handler) {
        if (!this.listeners) this.listeners = new Map();
        if (!this.listeners.has(event)) {
            this.listeners.set(event, new Set());
        }
        this.listeners.get(event).add(handler);
    }

    off(event, handler) {
        if (this.listeners && this.listeners.has(event)) {
            this.listeners.get(event).delete(handler);
        }
    }
}
