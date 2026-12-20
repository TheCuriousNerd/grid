# Module Hot Loading & Hooks

For coherent boot-time replacement of the complete built-in JavaScript core,
including signed GitHub artifacts and last-known-good rollback, see
[Core Images](./CORE_IMAGES.md). Core images and Vite HMR have different
boundaries: an image is selected before a clean boot, while HMR is the live
source-checkout iteration path described here.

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
await modules.setEnabled(id, false, { persist: true }); // ...and skip it at the next launch
await modules.enableInstalled(id);     // clear the disable flag; loads a skipped install
modules.list();                        // [{ id, state, manifest }]
modules.getState(id);                  // 'loading' | 'active' | 'disabled' | 'error'

await modules.loadFromURL(url);        // dynamic import of an external module
await modules.loadFromCode(code);      // same, from source text
await modules.loadOrReloadFromCode(code, { id, integrity, externalOnly: true }); // reviewed author loop
await modules.install(url);            // loadFromURL + persist across boots
await modules.installFromCode(code, { id, integrity }); // persist exact hash-pinned bytes
await modules.uninstall(id);           // unload + unpersist
await modules.clearRelatedData(id);    // explicit per-profile factory reset

modules.getInstalled();                // install records, in boot load order
modules.getScanResult(id);             // last advisory risk scan -> { origin, findings } | null
modules.setInstalledOrder(ids);        // persist an explicit external load order
modules.autoSortInstalled();           // stable dependency-aware sort -> { order, changed, warnings }
modules.checkInstalledOrder();         // ordering violations, for warnings
await modules.enterSafeMode();         // persist a core-only state, then unload externals
```

From the in-game console (backquote key):

See [CONSOLE_COMMANDS.md](CONSOLE_COMMANDS.md) for the complete built-in command
reference, aliases, argument rules, and extension registration metadata.

```
mod list
mod install /modules/hello-grid.js
mod unload ext.hello-grid
mod reload core.scene
mod disable core.presence
mod scan ext.hello-grid
mod order
mod sort
mod safemode
```

### Lifecycle events

The manager emits on the module event bus: `module:loaded`,
`module:before-unload`, `module:unloaded`, `module:reloaded`,
`module:enabled`, `module:disabled`, `module:space-usage-changed`
(temporary space activation or its personal enable choice changed), `module:error`, `module:scan`
(an external module's source was risk-scanned; carries the id, the scan
origin, and the advisory findings), `modules:ready`,
`modules:order-changed` (the persisted external load order changed), and
`modules:safe-mode` (safe mode ran; carries what was disabled, unloaded,
and re-enabled), plus `module:data-cleared` after an explicit related-data
reset. Registry-owning modules use these to purge a dead
module's contributions (entity types, console commands).

### Safety properties

- **Duplicate loads are refused** — reload instead.
- **Dependency checks**: `manifest.dependencies` ids must be loaded first
  (and satisfy declared version ranges — see below); unloading a module
  that others depend on is refused (pass `{ force: true }` to override).
- **Fault isolation**: a module whose `onUpdate` throws 5 frames in a row
  is auto-disabled (through its `onDisable` hook) instead of breaking
  every module after it in the loop.
- **Frame-boundary, serialized lifecycle ops**: unload/reload during the
  update loop is deferred to the end of the frame, and deferred ops run
  one at a time.
- **Re-entrancy guards**: a module that is still loading or already
  unloading cannot be unloaded concurrently.
- **Rollback**: if a reload's new definition fails to load (or is vetoed
  by a `module:load` hook), the previous definition is restored.
- **Failed loads are torn down**: if `onLoad` throws, everything the
  module registered up to that point is cleaned up.
- **Reload preserves update order**: both the replacement and any rollback
  occupy the original module's slot before load callbacks run. Reloading
  scene/input dependencies cannot move camera motion behind local presence
  and leave the visible avatar a frame behind its camera.
- **Persistent disables never evaluate skipped code**: `setEnabled(id,
  false, { persist: true })` records the id under the `disabledModules`
  storage key — written *before* the runtime flip, so a failed write
  changes nothing. At the next boot a disabled external is skipped without
  its source ever being evaluated; a disabled core module still loads
  (core order is required) and is paused through the normal disable
  lifecycle after `ready()`. Auto-disable after update errors is
  deliberately non-persistent — a transient fault should not follow the
  user across restarts.
- **Essential modules cannot be persist-disabled**: `core.storage`,
  `core.crypto`, `core.console`, `core.users`, `core.input`, `core.scene`,
  and `core.ui` (the exported `ESSENTIAL_MODULES`) refuse
  `{ persist: true }` — a persisted disable of any of them could strand
  the user with no storage, input, console, or Cyberdeck to undo it. A
  plain session-only disable still works; a restart recovers.
- **Disabled dependencies skip their dependents**: an installed module
  whose stamped hard dependency is a disabled **external** (or itself
  skipped) is not loaded either — attempting it would only produce a
  misleading hard error. Each such skip emits `module:error` with phase
  `dependency-disabled`. A disabled *core* dependency does not block
  anyone: core modules still load (paused), so their dependents load
  normally — `checkInstalledOrder` flags that case as a
  `disabled-dependency` warning instead.
- **Reinstalling clears the disable flag**: `install()`/`installFromCode()`
  prune the id from `disabledModules` on success — an explicit install is
  an explicit enable. A failed `enableInstalled()` restores the flag it
  cleared, so a broken module never silently re-enters the boot retry loop.
- **Module data is independent of installation**: `grid.storage` is a
  profile-local namespace keyed by module id. Reload, disable, uninstall, and
  reinstall preserve it. Only `clearRelatedData(id)` removes it. A manifest
  with `dataLifecycle: true` must be loaded and implement `onClearData(grid)`;
  Grid awaits that custom cleanup before removing the local namespace.
- **URL modules cannot claim core identity**: `install()`/`loadFromURL()`
  reject a `core.*` id or a module-authored `manifest.type` of `'core'`
  before anything runs (matching the existing source-install gate), and
  safe mode decides core-ness from the id namespace, never the manifest.

### Safe mode

The one-click reset for "a module broke my world": the **Safe mode**
button in the Cyberdeck Modules pane, or `mod safemode` in the console,
calls `modules.enterSafeMode()`. A call while a run is already in flight
returns `{ alreadyRunning: true }` immediately instead of the in-flight
promise (awaiting it from a lifecycle hook the run is driving would
deadlock), and loads that were already in flight when safe mode started
(a slow `install`/`enableInstalled` fetch) notice on resume and cancel
themselves rather than escaping the reset. It persists the clean state
FIRST —
every installed external flagged disabled, no core module disabled — then
unloads all loaded non-core modules (reverse load order, each unload
guarded) and re-enables any paused core modules. Persist-first is the
load-bearing guarantee: kill the page at any point after that single
write and the next boot still comes up core-only. The result reports what
was disabled, unloaded, and re-enabled; a module that refuses to unload
emits `module:error` with phase `safe-mode` without blocking the rest.

When even that is unreachable (a broken module or saved state takes down
the UI before you can click anything), boot with **`?safeMode=1`** in the
URL. For that session only, the engine skips `loadInstalled()` *and*
`applyPersistedDisabled()` — no installed module loads, no saved disable
applies, and nothing is mutated. A plain reload without the parameter
returns to normal behavior; the Cyberdeck/console action above is the
persistent form.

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
manager), `grid.hooks` is the hook registry scoped to the module,
`grid.storage` is persistent profile-local data owned by the module id, and
`grid.moduleId` is the module's own id. `window.grid` remains the raw engine.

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
- `core.input` keeps key bindings, action listeners, device observers, and
  adapter-backed device registrations/handles;
- `core.network` keeps listeners other modules registered on its emitter
  (and the chat emitter), re-attaching them before it reconnects;
- `core.ui` keeps the window-kind registry, and its WindowManager
  re-adopts placed-in-world windows from their anchor entities; its
  WidgetManager carries foreign widget-kind builders and kind-backed instance
  descriptors, then rebuilds their DOM under the fresh UI root;
- `core.spaces` carries live layer/context/plaza state (so a reload never
  persists an empty world over the real one) and party membership,
  flushing any pending debounced persist during teardown;
- `core.users` carries the remote-user roster and listeners on its user
  and friends emitters; profile and friends re-load from storage;
- `core.scene` carries the camera transform, and `core.entities`
  re-parents every live mesh into the fresh scene, so the world survives
  a renderer swap.

`core.storage` and `core.crypto` keep no carry-over state: everything they own
is persisted, so a reload simply re-initializes from disk. `core.permissions`
also reloads durable grants from disk, while carrying the session-only access
level learned from a signed Public/Friends layer response. During a profile
session, `core.crypto` re-imports the already unlocked vault identity as a
non-extractable signing key.

## Writing hot-reload-safe modules

Everything in this section exists because some core module got it wrong
first. Follow these rules and your module will survive its own reloads
*and* reloads of everything it depends on.

### The golden rules

1. **Every registration needs a way back out.** If you add a listener,
   timer, DOM node, entity type, command, or hook, something must remove
   it when you unload. Prefer registrations that clean themselves up
   (rules 2–3); anything else belongs in `onUnload`.
2. **Register through the tracked paths whenever one exists.** Bus
   listeners via `grid.modules.on(...)`, DOM listeners via
   `ctx.addDOMListener(...)`, timers via `ctx.setInterval/setTimeout`,
   hooks via `ctx.hooks.register(...)`, and anything that returns a
   disposer via `ctx.use(...)` are all removed for you. Code that uses
   only these needs no `onUnload` at all.
3. **Never pass an anonymous function to a foreign emitter.** Listeners
   on another module's private emitter (`network.api.on`,
   `presence.api.on`, `users.friends.on`, ...) are NOT context-tracked.
   Store the handler so you can `off()` it:

   ```javascript
   // BAD — unremovable; after a reload your dead instance keeps handling
   // events forever (this exact bug made unloaded presence re-spawn avatars):
   network.api.on('broadcast', (msg) => this._handle(msg));

   // GOOD — the pattern used by presence, voice, files, and chat:
   this._networkHandlers = {
     'broadcast': (msg) => this._handle(msg),
     'peer-left': (peer) => this._cleanup(peer.id),
   };
   for (const [event, handler] of Object.entries(this._networkHandlers)) {
     network.api.on(event, handler);
   }
   // ...and in destroy()/onUnload:
   for (const [event, handler] of Object.entries(this._networkHandlers)) {
     network.api.off(event, handler);
   }
   ```

   Additionally: these handlers are *carried across the emitter owner's
   reload*, so their bodies must resolve modules live
   (`this.grid.modules.get(...)` per call) — a `network` variable captured
   at registration time may point at a replaced instance by the time the
   handler fires.

4. **Never cache another module's instance in a field.** A cached
   manager, api object, or sub-object goes stale the moment that module
   hot-swaps. Look it up per call — the getter pattern keeps call sites
   unchanged:

   ```javascript
   // BAD — stale after core.storage reloads:
   constructor(grid) { this.storage = grid.modules.get('core.storage'); }

   // GOOD — always resolves the live module:
   get storage() { return this.grid.modules.get('core.storage'); }
   ```

   Caching your *own* module's objects (a manager you created) is fine —
   they live and die with you.
5. **`onLoad` must be re-runnable.** On a runtime reload the SAME
   definition object is re-used (`this` keeps its old fields), and under
   dev HMR a FRESH object arrives. Initialize every field you rely on in
   `onLoad`, don't assume a clean slate, and don't assume a dirty one.
6. **Distinguish reload from real unload.** `onUnload(grid, { reloading })`:
   on `reloading`, return the state the next instance should adopt and
   leave world objects alone; on a real unload, tear everything down
   (despawn what you spawned).
7. **Guard async work that can outlive you.** Pass `ctx.signal` to
   `fetch`, check a `_destroyed` flag in polling loops and timer
   callbacks, and use optional chaining on fields that teardown nulls
   (a notification fade-out timer firing after unload took down the ui
   module's error-free record).
8. **Never patch a global without a restore path.** Keep the originals
   and restore them in `onUnload`. The console module wraps
   `console.log/warn/error` this way; before it kept the originals, every
   reload chained another wrapper forever.

### If your module owns a registry

A registry owner (entity types, commands, window kinds, key bindings —
anything other modules register things *into*) has two extra duties:

- **Purge dead owners.** Take an `owner` tag on registration and listen
  for `module:unloaded` to drop that module's contributions. Refuse a
  different owner overwriting an existing entry (first-wins) unless it
  passes `replace: true` — collisions must be loud, not silent.
- **Carry foreign contributions across your own reload.** When YOU
  reload, other modules' registrations must survive: capture the registry
  in `onUnload({ reloading })` (copy it *before* your `destroy()` clears
  it — a subtle order-of-operations trap), return it, and restore it from
  `ctx.previousState` — but re-register your *own* entries fresh, since
  carried copies would reference your previous instance. See
  `core.console` (commands), `core.input` (bindings, listeners, and input-device registrations),
  `core.network` (emitter listeners), and `core.ui` (window kinds) for
  working examples.

### Reacting to a dependency's reload

If you attached something to another module's live objects, re-attach
when that module comes back:

```javascript
grid.modules.on('module:loaded', ({ id }) => {
  if (id === 'core.scene') this.manager?.setup(); // re-parent to the new camera
});
```

`core.entities` re-parents every mesh when `core.scene` reloads, and
`core.audio` re-attaches its listener to the new camera. The listener
itself is bus-registered through your facade, so it is cleaned up with
you — no leak.

### Checklist before you ship a module

Run these from the in-game console (backquote):

- [ ] `mod reload <your-id>` twice — no duplicated DOM, no double-firing
      handlers (right-click something; does one menu open, or two?), no
      repeated log lines per event.
- [ ] `mod unload <your-id>` — everything you created is gone: entities,
      DOM nodes, styles, commands, hotkeys. `mod load` brings it all back.
- [ ] `mod reload core.network`, `core.ui`, `core.scene`, `core.entities`
      — your module keeps working after each (its listeners were carried
      or re-registered; nothing references a dead instance).
- [ ] `mod disable <your-id>` / `mod enable <your-id>` — pauses and
      resumes cleanly.

### Symptom → cause

| Symptom after a reload | Likely cause | Fix |
|---|---|---|
| Events handled twice (double menus, double spawns) | Listener leaked from the previous instance | Rules 2–3: tracked registration or stored handler + `off()` |
| Old behavior keeps running after unload ("zombie") | Anonymous handler on a foreign emitter | Rule 3 |
| Writes go to a dead backend / api calls no-op | Cached module instance in a field | Rule 4: live getter |
| Your hotkey/command/type vanished after a *dependency* reloaded | Registry owner didn't carry contributions, or you didn't re-register | Registry duties above; `module:loaded` re-attach |
| Persisted data wiped after reload | Re-initialized empty state, then a debounced persist wrote it out | Rule 6: adopt `ctx.previousState` instead of starting empty (this nearly hit `core.spaces`) |
| Errors from timers after unload | Callback dereferencing nulled fields | Rule 7 |
| Behavior stacks up each reload (N log lines, N wrappers) | Irreversible global patch | Rule 8 |

## Updating installed external modules

Cyberdeck → Modules checks for newer versions when first opened and exposes
**Check for updates** in Installed / Runtime and Browse. It reads the bundled
modules, configured registries, and saved URL/GitHub sources without importing
JavaScript. Module versions must be literal strings (or constant string bindings)
in an exported `manifest`;
numeric versions and SemVer prereleases are compared in order, while equal
versions and build-label changes do not count as updates. A missing version,
unavailable source, or failed registry is reported in the check status.
Constant bindings may use JavaScript's semicolonless syntax. Saved absolute
URLs on the current Grid origin are supported alongside root-relative sources;
URLs on other origins must use HTTPS.

**Update to v…** opens the source review with the installed and available
versions. Approval installs the exact checked, scanned, integrity-pinned bytes.
Grid retains the originating registry or repository/ref separately from a
commit-pinned source URL so the next check can discover later versions. Update
checks stay within that recorded registry, URL, or repository; another catalog
with the same module ID cannot replace the update channel, even if its version
is higher. Pending updates against a changed installation are discarded. A
failed update restores the previous runtime and install record, preserving
module data. Paused modules
remain paused; stopped or boot-disabled modules store the update without
evaluating it until enabled. Staged updates replace their dependency and load-order
stamps from the new source before sorting the next boot. If those fields cannot
be read as literals, load the existing module before updating it. Metadata
inspection rejects escaped metadata strings and accessor, method, or prototype
overrides without replacing the previous source. Staging also requires the
manifest binding to appear only in its declaration: other references, including
aliases, earlier closures, and template expressions, require loading the existing
module before updating. This conservatively includes read-only references;
direct `eval` and escaped identifiers also require a loaded update. Discovery
still reads initializer metadata, and loaded updates validate the evaluated
manifest. Rejected staging leaves the saved source, settings, and disable flags
intact. An installation changed during
the integrity digest is
rejected before importing update code;
the live scan changes only after the replacement succeeds. Server add-on files
still need host provisioning;
core images and application updates remain under System.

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
| `files:gc-keep` | filter | Add live blob hashes to the keep set, or return `null` to skip GC when the owner cannot provide a complete answer |

### Ownership rules for shared registries

- **Entity types** (`entities.api.registerType(typeId, Class, { owner, replace })`):
  first registration wins; a different owner is refused with a warning
  unless it passes `replace: true`. Types are purged when their owner
  unloads. `registerType` returns an unregister function (feed it to
  `ctx.use()`), and that disposer is token-aware so an old module instance
  cannot remove its replacement's registration. Serialized live objects keep
  their original type, ID, data, layer membership, and access metadata as
  inert placeholders while the owner is disabled, unloaded, or unavailable;
  they swap back to the registered implementation only after the provider has
  completed loading. Provider construction failure leaves the safe placeholder
  in place and keeps its component runtime paused.
- **Console commands** (`console.api.registerCommand(name, cb, help, { owner })`):
  same first-wins rule, purged on owner unload.
- **Help pages** (`ui.api.registerHelpPage(page, { owner })`): stable page ids,
  builders, and static markup are owner-tagged, foreign pages survive a
  `core.ui` reload, and an old disposer cannot remove a newer replacement. Use
  a namespaced id and feed the returned disposer to `ctx.use()`.
- **Settings sections** (`ui.api.registerSettingsSection(section, { owner })`):
  the Cyberdeck's Settings → Module Settings sub-tab. Every section is foreign
  (there are no built-ins), so all of them survive a `core.ui` reload; a second
  owner is refused without `replace: true`, sections are purged on owner
  unload, and an old disposer cannot remove a newer replacement. Use a
  namespaced id and feed the returned disposer to `ctx.use()`.
- **Module actions** (`ui.api.registerModuleAction(action, { owner })`):
  launcher entries on the owner's Cyberdeck → Modules row — the top action is
  the row's launch button and all of them fill the row's right-click menu.
  Same contract as settings sections (foreign-only, reload-carried,
  owner-purged, token-aware disposers), and an action only runs while its
  owner is ACTIVE: a paused module keeps its registrations but its row stops
  offering them. Registrations are bounded to 12 per owner and refused past
  the bound, so every accepted action stays reachable from the menu.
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
  modules, in array order — the `installedModules` array *is* the
  external boot load order. A broken external module is skipped with an
  error — it never breaks boot — and a persistently disabled one is
  skipped without ever being evaluated.
- Installing stamps the record with the manifest's `dependencies` and
  `loadAfter` ids and auto-sorts the whole list — stably: entries the
  constraint graph doesn't touch keep their relative order — so a module
  lands after anything it declares it must follow. There is one record
  per module id (a reinstall replaces in place), and stamps are refreshed
  at boot and after a reload, so a drifted manifest cannot go stale.
- Manual reordering — dragging rows (or focusing the ⠿ handle and using
  Arrow Up/Down) in the Cyberdeck Modules pane, or
  `modules.setInstalledOrder(ids)` — applies at the next launch, as does
  `mod sort` / `modules.autoSortInstalled()`. `mod order` /
  `modules.checkInstalledOrder()` warn about orderings that will
  misbehave before they bite; circular constraints are warned about and
  left in place. Core load order is not part of any of this — it stays
  fixed in `Engine.js`.
- Reviewed source can be installed with `installFromCode`. Grid stores the
  exact source plus a lowercase `sha256-<hex>` integrity pin in the current
  profile. Boot verifies the pin before importing anything and skips changed
  or malformed records. `loadOrReloadFromCode` uses the normal state-carrying,
  rollback-aware reload path. `installFromCode` refuses source that claims a
  core id or core module type; review tools should pass `externalOnly: true`
  plus an explicit external `id` to transient load/reload methods for the same
  pre-import boundary. The exported manifest id must match that reviewed id.
- Every external source or URL load is risk-scanned before it is evaluated
  (`src/core/ModuleScanner.js`). The scan is a lexical heuristic over the
  exact bytes — it flags code that can run source outside the review (eval,
  dynamic import, remote static import/re-export, script injection), capture
  input/media/clipboard/location, talk to the network, bypass `grid.storage`
  or the scoped facade, touch Grid's own persistence keys, or resist reading
  (obfuscation/minification). Findings never block a load: they are recorded
  per id (`modules.getScanResult(id)`), emitted as `module:scan`, summarized
  on the console, shown in the Cyberdeck review popup and as row badges, and
  printable with `mod scan <id>` (which evaluates nothing). Absence of
  findings is not a safety guarantee; installing remains the user's
  decision.
  Two properties of the lexer are load bearing for the scan and should stay
  that way. Comments and literal string/template TEXT never reach the rules,
  so prose mentioning `eval` cannot raise a finding; a template's `${…}`
  interpolations, which *are* executable, are lexed into per-interpolation
  token lists and scanned. Keeping one list per interpolation is deliberate:
  the rules read neighbouring tokens to resolve chains like `document.cookie`,
  and a shared list would let `` `${a.b}${c}` `` invent a chain the source
  does not contain. What the scan still cannot follow is aliasing
  (`const f = window['fe' + 'tch']`) — hence obfuscation being a reported
  finding rather than something the scanner tries to defeat.

A complete working example ships at `public/modules/hello-grid.js`
(`mod install /modules/hello-grid.js` in dev) — it demonstrates the
practices above: a managed circular launcher widget, a stable managed-window
kind, module-owned settings and storage, Help pages, Cyberdeck actions, a
tracked command/hook/listeners, permission-aware world edits, state carry-over,
and an `onUnload` that removes what it spawned. External modules are subject to
the same rules as core ones ("Writing hot-reload-safe modules"); since users
install and remove them at runtime, clean unloading is not optional.

## Dev-time HMR

During `npm run dev` or `npm run electron`, Vite watches the core module
entries in [coreImageDefinitions.js](../src/core/coreImageDefinitions.js).
The `HOT_DEPS` handler queues changes and calls `reloadModule` to replace
a definition in the running world. Changes outside that boundary, including
`Engine.js`, `ModuleManager.js` and `main.js`, can reload the whole page.
See [Core Images](CORE_IMAGES.md) for selecting a complete image at startup.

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

## Optional sandbox execution

Unrestricted execution remains the default for everyone; existing installs are
unchanged, and advisory scans do not select or block either execution mode.
[MODULE_SANDBOX.md](MODULE_SANDBOX.md) documents explicit per-module opt-in,
source-bound selective permission review/revocation, host-rendered text/forms,
managed widgets with stable user layout, module-scoped storage, user-selected
Grid text files and media playback, bounded owned-primitive world/component edits,
and the Electron-only anonymous HTTPS capability. Failure never silently falls back to
unrestricted execution.

Sandbox lifecycle supports ready/update/space hooks and bounded JSON state
restoration. Updates coalesce at nominal 10 Hz; unload/disable revoke host access
before a 500 ms teardown callback, returning at most 8,192 serialized characters
for the next runtime. Handles are never restored. Reloading `core.ui`,
`core.storage`, `core.users`, `core.crypto`, `core.files`, `core.inventory` or
`core.entities` stops sandbox runtimes; explicitly
reload the sandbox after those dependencies are ready. Profile/grant changes
also revoke authority. A two-second heartbeat watchdog stops unresponsive
Workers, and immutable guards suppress child Workers; hard CPU/process-memory
quotas are unavailable, so memory denial of service remains possible. Electron
verifies a separate OS renderer process for each opted-in module; browser and
standalone builds have no such process separation. See the sandbox guide for
API quotas, practical limits, demo instructions and verified platforms.
