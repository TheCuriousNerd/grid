# Current Grid APIs for external modules

Use this short reference first. Verify capabilities against the installed runtime; optional APIs may be missing on older builds. See `hello-grid.js` for runnable code. This reference describes Grid's current implementation, not the full planned module specification.

## Entry and lifetime

Export `manifest = { id: 'ext.your-module', name, version, dependencies: ['core.ui', ...] }` and a default object with lifecycle methods. Write the exported manifest ID as a string literal so Workspace can identify it without executing it. Keep runtime code in one file: reviewed source is imported from a generated URL, so relative and bare imports will not resolve as a project bundle. `window.THREE` is Grid's Three.js namespace when required.

`onLoad(grid, ctx)` may run again on the same object. Initialize fields each time. `ctx.previousState` is the prior `onUnload(grid, { reloading: true })` result. Other hooks: `onReady(grid)`, `onUpdate(deltaTime)` (seconds), `onDisable(grid)`, `onEnable(grid)`, `onSpaceEnter(space)`, `onSpaceLeave(space)`.

- `grid.modules.get('core.ui')?.api`: resolve dependencies live, especially after an await. Never cache a foreign module across reloads.
- `grid.modules.on(event, handler)` / `ctx.on(event, handler)`: owned module-bus listeners.
- `ctx.addDOMListener(element, event, handler, options)`, `ctx.setTimeout(fn, ms)`, `ctx.setInterval(fn, ms)`, `ctx.requestAnimationFrame(fn)`, `ctx.clearTimer(id)`: tracked work. Disable is distinct from unload; pause module-owned work explicitly while disabled.
- `ctx.use(disposeFunction)`: tracked teardown. Foreign emitters still need their own `off` callback here.
- `ctx.signal`: abort signal. Also capture `const ctx = this.ctx` and compare it after awaits so an old operation cannot mutate a reloaded definition.
- `grid.storage.get(key, fallback)`, `.set(key, jsonValue)`, `.remove(key)`: this module's profile-local namespace. It survives reload, unload, and uninstall. Storage can throw; commit the UI state after a successful write.

## Windows, commands, and launchers

Resolve `const ui = grid.modules.get('core.ui').api` only for the immediate operation.

- `ui.registerWindowKind(kind, (params, context) => options)`: pass its returned disposer to `ctx.use`. It survives dependency reloads and can rebuild windows. Return null if the view must not be created. Window kinds are not automatically purged by owner.
- `ui.createWindow({ kind, params: {}, title, content: domNode, width, height, placeable: false, onDispose })`: returns a managed handle with `activate()`, `close()`, and `setTitle(title)`. Release per-window handlers/resources in `onDispose` as well as module cleanup. Keep params serializable.
- For singleton lookup, Grid's Hello Grid example reads `grid.modules.get('core.ui')?.windowManager?.windows`, filtering handles by exact kind and, for placed windows, ownership. This is a read-only registry lookup; do not retain the manager or change its collection.
- `ui.registerModuleAction({ id, label, icon: 'grid:sparkles', primary: true, run }, { owner: grid.moduleId })`: Cyberdeck launch action; track the returned disposer.
- `ui.registerSettingsSection({ id, label, render(container) }, { owner: grid.moduleId })`: module-owned settings. The render function may return view cleanup. Persist choices through `grid.storage` and track the registration disposer.
- `ui.showNotification(text, milliseconds)`.
- `grid.modules.get('core.console').api.registerCommand(name, args => ..., help, { owner: grid.moduleId, usage: name })`: returns a disposer; use `ctx.use`.

## World changes

Prefer the agent's available `grid_*` tools for a scene task. In module code use the permission-aware active-world `core.ui.api` boundary:

- `inspectActiveWorld({ entityId, search, limit, cursor })`: inspect bounded active-space summaries. Use the returned IDs and pagination; do not guess IDs.
- `await spawnEntityFromData('core:cube', { position: { x: 0, y: 1, z: -3 }, color: '#32b8da' }, 'Create example')`: returns the new entity or null on refusal; it also participates in undo. Do not spawn during onLoad just to prove a module runs.
- `setEntitiesMovementLocked(ids, locked, "Lock supports")`: 1–32 distinct active objects and a boolean. All targets must permit modification; returns summaries or null on refusal. One undo entry; preserves animation, physics and interactions. Observations report `movementLocked`.
- `transformEntity(id, { position, rotation, scale }, 'Move example')`, `renameEntity(id, name, 'Rename example')`, `removeEntity(id, 'Remove example')`: validate returned success. These honor active-layer and object permissions. Rotations are radians, position and scale are absolute.
- `grid.modules.get('core.entities').api.get(id)`: live object lookup. `core.spaces.api.getActiveEntityIds()` returns a Set; `getContext()` describes the current personal, plaza, or visiting context.

Own every object you create with explicit IDs/markers and the current user identity. Never mutate/remove a foreign object merely because its display name matches. After asynchronous creation, recheck context/owner and clean up only your exact stale result if necessary. Do not use raw entity mutation to bypass denied world actions.

Models, animation, materials, files, physics, and navigation have specialized APIs. Read the relevant source/reference and current tool schemas before using them; absence from this quick list is not permission to invent a method.

Object tooling exposes `inspectEntityProperties(id)` / `setEntityProperties(id, patch)` with a per-object scalar schema, and `setEntitiesVisibility(ids, visible)` for all-or-none batches of up to 32 active objects. `inspectDuplication(ids, {includeChildren})` expands the complete assembly; `await duplicateEntities(ids, {expectedEntityIds: plan.entityIds, includeChildren, offset}, {signal,isCurrent})` copies at most 32 objects atomically, preserving internal component/action/attachment links and complete linked Prefabs. Tie the call to the module lifecycle.

`inspectWorldHistory()` returns guarded top entries with IDs and explicit object/space targets. `await applyWorldHistory('undo'|'redo', entry.entryId, entry.entityIds, entry.space)` refuses stale or unauthorized entries. `registerWorldUndo({label,undo,redo}, {entityIds,space})` registers a world-only command with explicit modify targets; generic `registerUndo` entries stay opaque to AI Dev. Native spawn/delete paths use direction-specific spawn/delete guards.
