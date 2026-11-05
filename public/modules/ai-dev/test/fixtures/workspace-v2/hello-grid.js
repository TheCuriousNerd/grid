export const manifest = {
    id: 'ext.hello-workspace',
    name: 'Hello Workspace',
    version: '1.0.0',
    dependencies: ['core.entities', 'core.console']
};

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.spawnedIds = new Set();
        const consoleApi = grid.modules.get('core.console')?.api;
        ctx.use(consoleApi?.registerCommand?.('hello_workspace', async () => {
            const entity = await grid.modules.get('core.entities')?.api?.spawn?.('core:cube', {
                position: { x: 0, y: 1, z: -3 }
            });
            if (entity) this.spawnedIds.add(entity.id);
        }, 'Spawn a cube owned by this example', { owner: grid.moduleId }));
    },

    onUnload(grid) {
        const entities = grid.modules.get('core.entities');
        for (const id of this.spawnedIds || []) entities?.api?.remove?.(id);
        this.spawnedIds?.clear?.();
        this.grid = null;
    }
};
