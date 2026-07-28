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
    description: 'Demo module: spawns a spinning cube ring, hooks entities, and adds Help pages',
    dependencies: ['core.entities', 'core.scene', 'core.ui'],
};

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.spawnedIds = new Set();

        const ui = grid.modules.get('core.ui')?.api;
        ui?.showNotification?.('Hello Grid module loaded!', 3000);

        // Help is an owner-aware registry, just like other extension points.
        // A page may link to any registered page with #help/<page-id> — built-in
        // pages, its own other pages, or another module's — to a section of
        // itself with #<id>, and out to the web with an ordinary https link
        // (Help hands those to Grid's managed browser). Track the disposers so
        // the pages disappear on reload/uninstall.
        const manualId = `${grid.moduleId}:manual`;
        const commandsId = `${grid.moduleId}:commands`;

        ctx.use(ui?.registerHelpPage?.({
            id: manualId,
            icon: '👋',
            title: 'Hello Grid Module',
            blurb: 'Use the sample module and its spinning cube command.',
            section: 'Extensions',
            order: 1000,
            keywords: ['hello', 'sample', 'cube ring', 'module'],
            related: ['extensions', 'objects', 'console', commandsId],
            html: `
                <p>This page was registered by <code>ext.hello-grid</code>. Run
                <code>hello</code> in the Console to spawn six cubes in a ring —
                <a href="#help/${commandsId}">the command reference</a> is a second page this
                module registers, and <a href="#ring">the ring</a> is a section of this one.</p>
                <p>The ring uses ordinary <a href="#help/objects">world objects</a>, while the command and
                page follow the <a href="#help/extensions">module lifecycle</a>. Reload or uninstall the
                module to see its owned objects and documentation clean up together.</p>
                <h3 id="ring">The cube ring</h3>
                <p>Six cubes are spawned six metres ahead of the camera and spun from
                <code>onUpdate</code>. Grid's own module docs live in
                <a href="https://github.com/TheCuriousNerd/grid/tree/main/docs">the repository</a>; that
                link opens in Grid's browser rather than replacing the world.</p>
            `
        }, { owner: grid.moduleId }));

        // A second page, built as DOM instead of markup. `createLink` produces
        // an anchor Help already understands, so a builder never has to know how
        // page links are encoded.
        ctx.use(ui?.registerHelpPage?.({
            id: commandsId,
            icon: '⌨',
            title: 'Hello Grid Commands',
            blurb: 'What the module adds to the Console.',
            section: 'Extensions',
            order: 1001,
            keywords: ['hello', 'command', 'console'],
            related: [manualId, 'console'],
            searchText: 'hello command spawns six cubes in a ring in front of the camera',
            build({ createLink }) {
                const el = document.createElement('div');
                const line = document.createElement('p');
                line.append(
                    document.createTextNode('Run '),
                    Object.assign(document.createElement('code'), { textContent: 'hello' }),
                    document.createTextNode(' in the Console to spawn the ring. Back to '),
                    createLink(manualId, 'the module overview'),
                    document.createTextNode('.')
                );
                el.appendChild(line);
                return el;
            }
        }, { owner: grid.moduleId }));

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
            await this._spawnRing();
            consoleApi.log('Spawned a hello ring — unload me and it disappears', '#0f8');
        }, 'Spawn a ring of cubes in front of the camera', { owner: grid.moduleId });

        // The same entry point on the module's own Cyberdeck → Modules row.
        // Actions are an owner-aware registry like Help pages: `primary: true`
        // makes this the row's launch button, every action appears in the
        // row's right-click menu, and the disposer removes it on unload.
        ctx.use(ui?.registerModuleAction?.({
            id: `${grid.moduleId}:spawn-ring`,
            label: 'Spawn hello ring',
            icon: '👋',
            description: 'Spawn the demo cube ring in front of the camera',
            primary: true,
            run: () => this._spawnRing()
        }, { owner: grid.moduleId }));

        // Bus listeners registered through the scoped grid are cleaned up
        // automatically when this module unloads.
        grid.modules.on('entity:removed', ({ id }) => {
            this.spawnedIds.delete(id);
        });
    },

    async _spawnRing() {
        const entities = this.grid.modules.get('core.entities');
        const scene = this.grid.modules.get('core.scene');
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
