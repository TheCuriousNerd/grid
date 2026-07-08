// Example external Grid module.
//
// Install it at runtime from the in-game console (` key):
//   mod install /modules/hello-grid.js
// Remove it again with:
//   mod uninstall ext.hello-grid
//
// External modules are plain ES modules loaded over HTTP at runtime. They
// cannot use bare imports ('three' etc.) — everything arrives through
// onLoad(grid, ctx). Use window.THREE for Three.js and
// entities.api.getEntityBaseClass() to subclass Entity.

export const manifest = {
    id: 'ext.hello-grid',
    name: 'Hello Grid',
    version: '1.0.0',
    description: 'Demo module: spawns a spinning cube ring, hooks entity spawns',
    dependencies: ['core.entities', 'core.scene'],
};

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.spawnedIds = new Set();

        grid.modules.get('core.ui')?.api?.showNotification?.('Hello Grid module loaded!', 3000);

        // A hook: keep every spawned entity above the ground plane. Other
        // modules' spawns pass through here — return a modified data
        // object (or null to veto the spawn entirely).
        ctx.hooks.register('entity:spawn', (data) => {
            if (data?.position && data.position.y < 0.25) {
                return { ...data, position: { ...data.position, y: 0.25 } };
            }
        });

        // A console command, owner-tagged so it disappears on unload.
        const consoleApi = grid.modules.get('core.console')?.api;
        consoleApi?.registerCommand?.('hello', async () => {
            const entities = grid.modules.get('core.entities');
            const scene = grid.modules.get('core.scene');
            if (!entities || !scene?.camera) return;

            const center = scene.camera.position;
            const THREE = window.THREE;
            const dir = scene.camera.getWorldDirection(new THREE.Vector3());

            for (let i = 0; i < 6; i++) {
                const angle = (i / 6) * Math.PI * 2;
                const entity = await entities.api.spawn('core:cube', {
                    position: {
                        x: center.x + dir.x * 6 + Math.cos(angle) * 2,
                        y: Math.max(0.5, center.y + dir.y * 6),
                        z: center.z + dir.z * 6 + Math.sin(angle) * 2,
                    },
                });
                if (entity) this.spawnedIds.add(entity.id);
            }
            consoleApi.log('Spawned a hello ring — unload me and it disappears', '#0f8');
        }, 'Spawn a ring of cubes in front of the camera', { owner: grid.moduleId });

        // Bus listeners registered through the scoped grid are cleaned up
        // automatically when this module unloads.
        grid.modules.on('entity:removed', ({ id }) => {
            this.spawnedIds.delete(id);
        });
    },

    // Runs every frame while the module is active (mod disable pauses it).
    onUpdate(deltaTime) {
        const entities = this.grid.modules.get('core.entities');
        if (!entities) return;
        for (const id of this.spawnedIds) {
            const entity = entities.api.get(id);
            if (entity) entity.rotation.y += deltaTime;
        }
    },

    onUnload(grid) {
        // Despawn what we created; our hook, command, and bus listeners
        // are removed automatically by the module system.
        const entities = grid.modules.get('core.entities');
        for (const id of this.spawnedIds) {
            entities?.api?.remove(id);
        }
        this.spawnedIds.clear();
        grid.modules.get('core.ui')?.api?.showNotification?.('Hello Grid module unloaded', 3000);
    },
};
