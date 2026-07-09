# Module Hot Loading & Hooks

How Grid loads, unloads, reloads, and extends modules at runtime. This
documents what is actually implemented (see `src/core/ModuleManager.js`,
`src/core/ModuleContext.js`, `src/core/HookRegistry.js`,
`src/core/ModuleLoader.js`) — the aspirational spec lives in
`MODULE_SYSTEM.md`.

## Runtime module management

```javascript
const modules = grid.modules;          // or window.grid.modules in devtools

await modules.loadModule(id, def, manifest); // load a definition object
await modules.unloadModule(id);        // full teardown (refuses if depended on)
await modules.reloadModule(id);        // hot swap, preserving returned state
await modules.setEnabled(id, false);   // pause onUpdate without unloading
modules.list();                        // [{ id, state, manifest }]
modules.getState(id);                  // 'loading' | 'active' | 'disabled' | 'error'

await modules.loadFromURL(url);        // dynamic import of an external module
await modules.loadFromCode(code);      // same, from source text
await modules.install(url);            // loadFromURL + persist across boots
await modules.uninstall(id);           // unload + unpersist
```

From the in-game console (backquote key):

```
mod list
mod install /modules/hello-grid.js
mod unload ext.hello-grid
mod reload core.scene
mod disable core.presence
```

### Lifecycle events

The manager emits on the module event bus: `module:loaded`,
`module:before-unload`, `module:unloaded`, `module:reloaded`,
`module:enabled`, `module:disabled`, `module:error`, and `modules:ready`.
Registry-owning modules use these to purge a dead module's contributions
(entity types, console commands).

### Safety properties

- **Duplicate loads are refused** — reload instead.
- **Dependency checks**: `manifest.dependencies` ids must be loaded first;
  unloading a module that others depend on is refused (pass
  `{ force: true }` to override). Version ranges are not enforced yet.
- **Fault isolation**: a module whose `onUpdate` throws 5 frames in a row
  is auto-disabled instead of breaking every module after it in the loop.
- **Frame-boundary unloads**: unload/reload during the update loop is
  deferred to the end of the frame.
- **Rollback**: if a reload's new definition fails to load, the previous
  definition is restored.
- **Failed loads are torn down**: if `onLoad` throws, everything the
  module registered up to that point is cleaned up.

## The module context (`ctx`)

`onLoad(grid, ctx)` — the second argument tracks everything a module
registers and tears it down automatically on unload:

```javascript
export default {
  async onLoad(grid, ctx) {
    // Bus listeners via the grid facade are tracked automatically:
    grid.modules.on('entity:spawned', handler);      // auto-removed on unload

    ctx.addDOMListener(window, 'resize', onResize);  // tracked DOM listener
    ctx.setInterval(poll, 1000);                     // tracked timer
    ctx.use(disposerOrObjectWithDispose);            // adopt any cleanup
    fetch(url, { signal: ctx.signal });              // aborted on unload

    ctx.hooks.register('entity:spawn', fn);          // owner-tagged hook
    ctx.previousState;                               // state from hot reload
  }
};
```

The `grid` a module receives is a per-module facade: `grid.modules` routes
`on`/`off` through the context (everything else delegates to the real
manager), `grid.hooks` is the hook registry scoped to the module, and
`grid.moduleId` is the module's own id. `window.grid` remains the raw
engine.

### Hot-reload state carry-over

`onUnload(grid, { reloading })` distinguishes a hot swap from a real
unload. Whatever it returns comes back as `ctx.previousState`:

```javascript
export default {
  onUnload(grid, { reloading }) {
    if (reloading) return { importantData: this.importantData };
    this.teardownForReal();
  },
  async onLoad(grid, ctx) {
    this.importantData = ctx.previousState?.importantData ?? defaults;
  }
};
```

Registry-owning core modules use this to keep other modules' contributions
alive across their own reloads:

- `core.entities` keeps its live entity map and type registry;
- `core.console` keeps owner-tagged commands from other modules;
- `core.input` keeps key bindings and action listeners;
- `core.network` keeps listeners other modules registered on its emitter
  (and the chat emitter), re-attaching them before it reconnects;
- `core.ui` keeps the window-kind registry, and its WindowManager
  re-adopts placed-in-world windows from their anchor entities;
- `core.spaces` carries live layer/context/plaza state (so a reload never
  persists an empty world over the real one) and party membership,
  flushing any pending debounced persist during teardown;
- `core.users` carries the remote-user roster and listeners on its user
  and friends emitters; profile and friends re-load from storage;
- `core.scene` carries the camera transform, and `core.entities`
  re-parents every live mesh into the fresh scene, so the world survives
  a renderer swap.

`core.storage`, `core.crypto`, and `core.permissions` keep no carry-over
state: everything they own is persisted, so a reload simply
re-initializes from disk (crypto re-loads the same identity keys).

## Hooks — extending without conflicts

Bus events are notifications; hooks are interception points with
priorities, owner tracking, and error isolation:

```javascript
// Register (higher priority runs first; auto-removed when module unloads)
ctx.hooks.register('entity:spawn', (data, type) => {
  if (type === 'core:cube') return { ...data, position: { ...data.position, y: 1 } };
  // return undefined -> keep value; return null -> veto
}, { priority: 10 });

// Any module can define its own hook point:
const result = await grid.hooks.filter('mymod:before-save', payload);
await grid.hooks.run('mymod:saved', { path });          // notify-all
const claimed = await grid.hooks.first('mymod:resolve', query); // first non-undefined wins
```

Hook points wired into the core today:

| Hook | Kind | Effect |
|------|------|--------|
| `module:load` | filter | Veto a module load by returning `null` |
| `entity:spawn` | filter | Adjust spawn data, or veto with `null` |

### Ownership rules for shared registries

- **Entity types** (`entities.api.registerType(typeId, Class, { owner, replace })`):
  first registration wins; a different owner is refused with a warning
  unless it passes `replace: true`. Types are purged when their owner
  unloads. `registerType` returns an unregister function (feed it to
  `ctx.use()`).
- **Console commands** (`console.api.registerCommand(name, cb, help, { owner })`):
  same first-wins rule, purged on owner unload.
- **Key bindings**: rebinding a key that maps to a different action logs a
  warning instead of silently hijacking it.

## External modules

External modules are plain ES modules fetched as text and imported through
a blob URL (fresh instance every load — no stale ES-module cache). They
load in the browser and in the packaged Electron app.

```javascript
export const manifest = {
  id: 'com.example.mymod',
  name: 'My Module',
  version: '1.0.0',
  dependencies: ['core.entities'],
};

export default {
  async onLoad(grid, ctx) { /* ... */ },
  onUpdate(deltaTime) { /* ... */ },
  onUnload(grid, { reloading }) { /* ... */ },
};
```

Constraints:

- **No bare imports** — there is no import map at runtime. Use
  `window.THREE` (published by `core.scene`) and
  `entities.api.getEntityBaseClass()` to subclass `Entity`; everything
  else arrives via `onLoad(grid, ctx)`.
- Modules installed with `mod install <url>` are persisted (storage key
  `installedModules`) and load automatically at boot, after all core
  modules. A broken external module is skipped with an error — it never
  breaks boot.

A complete working example ships at `public/modules/hello-grid.js`
(`mod install /modules/hello-grid.js` in dev).

## Dev-time HMR

With `npm run dev` / `npm run electron`, editing any core module (or
anything it imports) hot-swaps that module in the running world via
`reloadModule` instead of a full page reload — all 17 core modules are
in the accept boundary (`HOT_DEPS`, top of `src/core/Engine.js`).
Editing the core files themselves (`Engine.js`, `ModuleManager.js`,
`main.js`, ...) still falls back to Vite's full page reload.

## Version enforcement

`manifest.dependencies` given as an object (`{ "core.entities": "^1.0.0" }`)
is enforced at load time when the dependency declares a `version` in its
own manifest: exact versions, `^`, `~`, comparators (`>=` `>` `<=` `<`),
hyphen ranges, `1.x` wildcards, `||` alternatives, and `*` are supported
(see `src/core/semver.js`). Built-in core modules declare no version
today, so any range against them passes; array-form dependencies check
presence only.

## Known limitations

- Listeners registered on `core.network`'s private emitter
  (`network.api.on`) are not tracked by the module context. They survive
  a *network* reload via carry-over, but modules must still remove them
  in their own `onUnload` (presence, voice, files, and chat do).
- Managers should not cache other modules' instances in fields; core
  managers now use live `grid.modules.get(...)` getters — follow that
  pattern in new code.
- A `core.ui` reload resets transient UI state (open desktop windows,
  chat unread counts). Placed-in-world windows are rebuilt from their
  anchor entities.
- A `core.storage` reload leaves any in-flight save/load fetches
  un-aborted; they complete against the server harmlessly, but a reload
  in the middle of a large save can interleave with the next one.
