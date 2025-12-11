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

    // Event bus stub
    emit(event, data) {
        // Simple implementation for now
        console.log(`[Event] ${event}`, data);
    }

    on(event, handler) {
        // Stub
    }
}
