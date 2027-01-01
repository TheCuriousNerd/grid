# Grid Extension API

This document contains two different layers:

1. **Current runtime API** — the module loader and scoped surface implemented in
   the source today.
2. **Historical planned API** — the larger `grid.entities`, multi-backend `grid.storage`,
   `.gridext`, sandbox, and registry design retained below for product planning.

Do not copy code from the historical section into a current module without first
checking the implementation. In particular, runtime modules do not currently
receive top-level `grid.entities`, `grid.ui`, the planned
`grid.storage.local/sync/space` backends, or `grid.network` facades, and
manifest permissions are not an enforced security sandbox. The current
top-level `grid.storage` is the smaller profile-local module-data namespace
documented below. See the [optional module sandbox](./MODULE_SANDBOX.md) for
its separate runtime declaration and capability API.

## Current runtime API

External modules are plain ES modules fetched as source and imported through a
fresh Blob URL. They export an optional `manifest` and a default module
definition:

```javascript
export const manifest = {
  id: 'ext.example',
  name: 'Example',
  version: '1.0.0',
  dependencies: ['core.entities', 'core.ui']
};

export default {
  onLoad(grid, ctx) {
    this.grid = grid;

    grid.modules.get('core.ui')?.api?.showNotification?.('Example loaded');

    // Scoped bus listeners are removed automatically on unload.
    grid.modules.on('entity:removed', ({ id }) => {
      console.log('Removed', id);
    });

    // Track returned disposers with the module context.
    const entities = grid.modules.get('core.entities');
    const Entity = entities.api.getEntityBaseClass();
    class ExampleEntity extends Entity {}
    ctx.use(entities.api.registerType('ext.example:object', ExampleEntity, {
      owner: grid.moduleId
    }));
  },

  onUpdate(deltaTime) {
    // Called while the module is active.
  },

  onUnload(grid, { reloading } = {}) {
    // Remove foreign-emitter listeners and owned world resources here.
    // Return serializable/live state only when reloading if it should survive.
    if (reloading) return { /* state for ctx.previousState */ };
  }
};
```

Use `core.ui.api.confirm` for an in-app confirmation instead of the browser's
blocking `window.confirm`:

```javascript
const accepted = await grid.modules.get('core.ui')?.api?.confirm?.({
  title: 'Delete saved item?',
  message: 'This permanently removes the selected saved item.',
  confirmLabel: 'Delete item',
  signal: ctx.signal
});
if (!accepted || ctx.signal.aborted) return;
// Recheck the target and relevant state before performing the action.
```

Confirmations use standard WindowManager chrome: they open in front, can be
dragged by their title bar, and cannot be placed into the shared world.
The promise resolves to `true` only after explicit confirmation. Cancel, Escape,
an aborted signal, a replacement dialog, or a UI module unload resolves it to
`false`. The action row stays at the bottom-right when the window grows, and
small windows remain scrollable. Messages render as plain-text paragraphs.
For structured content, pass `blocks` instead of the displayed message: an array
of `{ type: 'paragraph' | 'code', text, label? }` entries. Code blocks use a
monospace inset panel; optional labels appear above their text. All content is
rendered as text, never HTML. For example:

```javascript
blocks: [
  { type: 'paragraph', text: 'Delete this saved object?' },
  { type: 'code', label: 'Red cube', text: 'core:cube\nobject-id' },
  { type: 'paragraph', text: 'You can undo this action.' }
]
```

Resolve the UI API live, pass the owning
module or view's abort signal, and account for state changes while awaiting the
dialog. This UI does not grant privileged Electron permissions.

Install and manage a module from the in-world console:

```text
mod install /modules/hello-grid.js
mod list
mod reload ext.hello-grid
mod disable ext.hello-grid
mod enable ext.hello-grid
mod uninstall ext.hello-grid
```

The complete executable example is
[`public/modules/hello-grid.js`](../public/modules/hello-grid.js). It includes
a configurable circular launcher widget, a stable managed window, module-owned
settings and scoped storage, two Help pages, Cyberdeck actions, a Console
command, permission-aware world edits, and hot-reload-safe cleanup.

### Compatibility-first module authoring

Treat the serialized space as a shared format, not as private module state. A
participant may visit it with your module installed, disabled, outdated, or
missing. The most compatible module leaves a recognizable, permission-aware
world on every one of those paths.

Use this decision order for user-visible space content:

1. **Compose core objects and built-in components first.** Start with a stable
   `core:*` entity type, then add appearance, media, physics, interaction,
   animation, behavior, or VFX through the built-in component records described
   in [Objects and Components](./OBJECT_COMPONENTS.md). These records use the
   ordinary save, Prefab, asset, replication, and editor paths. On a compatible
   Grid installation, they require no external module to render or operate.
2. **Create and change content through `core.ui` active-world actions.** Use
   `spawnEntityFromData`, `spawnEntityGraphFromData`, `transformEntity`,
   `setEntityPresentation`, `setEntitiesMovementLocked`, `renameEntity`, `removeEntity`,
   `removeEntities` (several objects as one undo step), and `interactEntity`.
   They keep the active layer's permission, owner-authority, undo, persistence, and synchronization
   boundaries intact. Do not use the raw entity registry for ordinary
   user-visible edits.
3. **Keep module-only state outside the shared object shape.** Preferences,
   caches, and private indexes belong in scoped `grid.storage`. Large media
   belongs in Grid's content-addressed file/asset system. Raw Three.js nodes are
   appropriate for transient local presentation only; they are not durable,
   synchronized, or interactable Grid objects.
4. **Add an external component definition only for a capability core cannot
   express.** Keep a meaningful core base entity and stable fallback appearance.
   A client missing that definition still keeps the component record and can
   show the base object, but it does not run the missing component's rendering,
   behavior, or actions. Never present that degraded object as fully
   interactive.
5. **Register a custom entity type only as a last resort.** A client without an
   active provider retains the entity's original type, stable ID, serialized
   data, transforms, owner, and object access policy in an inert core-rendered
   placeholder. Grid does not run its custom renderer, behavior, interactions,
   or component records. Registering or enabling the provider replaces the
   placeholder with the real implementation under the same ID; disabling,
   unloading, or unregistering it returns the entity to its placeholder without
   changing layer membership. Provider construction failure also degrades a
   restored or replicated record instead of aborting the whole layer. These
   same-ID transitions emit `entity:implementation-replaced` and
   `entity:changed` (`reason: 'implementation-replaced'`), not the ordinary
   `entity:removed` or `entity:spawned` lifecycle used for world edits.

   The only provider-authored presentation data the placeholder interprets is
   this optional, versioned schema:

   ```javascript
   fallbackPresentation: {
     version: 1,
     shape: 'box',                 // box | sphere | cylinder | pyramid | capsule
     color: '#336699',             // exactly six hexadecimal RGB digits
     label: 'Information marker',  // whitespace-normalized, at most 96 characters
     bounds: { x: 1, y: 2, z: 1 }  // each axis clamped to 0.05–16
   }
   ```

   URLs, HTML, shaders, asset references, and provider-specific fields are never
   interpreted by the fallback. Renderer resources are globally bounded (512
   visible placeholder meshes, 64 labels, and 64 shared material colors); every
   record is still retained when a visual budget is exhausted. Never embed
   executable code, secrets, or unbounded payloads as fallback metadata.

For example, a module can create authored content that remains a normal Grid
object by attaching built-in component records at spawn time:

```javascript
const ui = grid.modules.get('core.ui')?.api;

await ui.spawnEntityFromData('core:cube', {
  name: 'Information marker',
  color: '#33ccff',
  position: { x: 0, y: 1, z: -3 },
  components: [{
    id: crypto.randomUUID(),
    type: 'billboard',
    version: 1,
    enabled: true,
    properties: { sourceOrientation: 'upright', yawOffset: 0 }
  }]
}, 'create information marker');
```

The cube supplies a durable recognizable visual and selection target; Billboard
is a built-in capability. More involved content should combine built-in model,
media, material, text, interaction, trigger, behavior, animation, physics, and
rendering components instead of hiding equivalent work inside a custom entity.

Compatibility also includes runtime behavior:

- Make installation/load unsurprising. Register actions, commands, settings,
  Help, and managed UI in `onLoad`; require an explicit user action before
  spawning content, taking camera/input focus, or starting an experience unless
  background operation is the module's stated purpose.
- Namespace every id, declare only real required dependencies, resolve module
  APIs live, and pair registrations with `ctx.use()` or another tracked cleanup
  path. Do not replace core key bindings or global behavior just to add a module
  shortcut.
- Keep persistent records JSON-cloneable, version component data, and migrate
  old shapes. Preserve unknown fields rather than rewriting records owned by a
  missing or newer provider.
- Test with the module enabled, disabled, unloaded, reloaded twice, and absent
  while restoring or visiting its authored space. Reload `core.components`,
  `core.entities`, `core.ui`, and every declared dependency. Verify that core
  content remains visible, permissions still apply, and no stale UI, listener,
  input capture, or transient scene node survives teardown.

This guidance is about graceful compatibility, not a security boundary.
Unrestricted modules execute as trusted renderer JavaScript. Modules targeting
isolation must use the [optional sandbox API](./MODULE_SANDBOX.md).

### Self-contained server add-ons

An optional external module may keep a server half, client half, tests, and
documentation in one `public/modules/<slug>/` package. Grid core discovers only
packages with a validated `addon.json`. A server entry activates on its first
trusted exact-route WebSocket connection by default, so installing or enabling
the client module at runtime needs no process restart or startup flag.

```json
{
  "id": "ext.example",
  "client": { "entry": "index.js" },
  "server": {
    "entry": "server/index.js",
    "activation": "on-demand",
    "websocketPath": "/api/addons/example"
  }
}
```

The server entry exports `createServerAddon(context)` and returns
`handleUpgrade(request, socket, head)` plus an optional async `close()`. The
route is forced to `/api/addons/<slug>`; entries cannot traverse outside their
package. Grid checks loopback and a trusted local browser Origin before it
imports on-demand code, single-flights concurrent activation, bounds waiting
upgrades, and fails unknown or broken routes closed. The optional `eager`
activation mode imports during Grid server startup; omit `activation` for the
default `on-demand` behavior. Once activated, a server half stays live until
Grid shuts down so renderer reloads do not destroy its sessions. The add-on
still owns stronger origin checks, authentication, authorization, protocol
limits, idle cleanup, and private state. `handleUpgrade` should hand a socket to
the add-on's WebSocket server synchronously; if it returns a promise, Grid tracks
that work through shutdown. The factory receives an `AbortSignal` and trusted
server add-ons must honor it and make `close()` settle. Adding new server code to the modules
directory requires a server restart so discovery can validate and pin its
paths; activating an already discovered package does not. Ordinary client-only
external modules need no `addon.json`.

### Scoped `grid` surface

Modules currently receive:

| Member | Purpose |
|---|---|
| `grid.moduleId` | The owner id assigned to the loaded module |
| `grid.modules` | Live module lookup, tracked event bus, lifecycle/install operations |
| `grid.hooks` | Owner-scoped hook registration |
| `grid.storage` | Profile-local data namespace owned by this module id |
| `grid.ctx` / `ctx` | Tracked DOM listeners, timers, RAF, disposers, abort signal, previous state |
| `grid.engine` | Raw engine reference; use narrowly |
| `grid.profileManager` | Current local profile manager |

Use `grid.modules.get('core.<name>')` at the moment an API is needed. Do not
cache another module instance in a long-lived closure because dependencies can
hot-swap.

### Module-owned profile data

`grid.storage` is a synchronous, JSON-backed namespace scoped to
`grid.moduleId`:

```javascript
grid.storage.set('preferences', { compact: true });
const preferences = grid.storage.get('preferences', { compact: false });
grid.storage.remove('preferences');
```

Reload, disable, unload, uninstall, and reinstall leave this data intact. The
Cyberdeck Modules tab exposes **Clear related data** from an external module
row's context menu; that explicit reset removes the namespace. A module with
additional server-side or custom state declares `dataLifecycle: true` in its
manifest and implements `async onClearData(grid)`. Grid calls that hook first
and removes the local namespace only after it succeeds. A persist-disabled
module with a custom lifecycle must be loaded before the reset can run, so Grid
never claims that server-side data was cleared without executing its owner.

### Managed windows and active-world actions

Use `core.ui` for module-owned windows and user-visible world changes. The
generic action methods below stay inside the active layer, enforce the same
permissions as Grid's object UI, and reuse its undo, persistence, and visiting
space authority flows:

```javascript
const ui = grid.modules.get('core.ui')?.api;

const world = ui.inspectActiveWorld({ limit: 100 });
// Bounded summaries: identity, finite transforms, appearance/motion,
// supported geometry/component fields, interaction and permission flags.

await ui.spawnEntityFromData('core:cube', {
  position: { x: 0, y: 1, z: -3 },
  color: '#33ccff',
  name: 'Example cube'
}, 'example create');

ui.transformEntity(entityId, {
  position: { x: 1, y: 2, z: 3 }
}, 'example move');
ui.renameEntity(entityId, 'Renamed object', 'example rename');
ui.setEntityPresentation(entityId, { color: '#66ccff', opacity: 0.8 });
ui.setEntitiesMovementLocked([entityId], true, 'lock support');
ui.frameEntities([entityId]); // Local navigation camera only; not a world edit.
ui.removeEntity(entityId, 'example delete');
ui.removeEntities([firstId, secondId], 'example delete'); // One undo step.
// For generated bone helpers, rebind surviving children directly to their bones:
ui.removeEntities(helperIds, 'remove bone helpers', { preserveBoneAttachments: true });
ui.interactEntity(entityId, grid.moduleId);
```

`inspectActiveWorld()` deliberately omits arbitrary `entity.data`, window
params, file manifests/bytes, and inactive layers. `interactEntity()` only
dispatches an interaction already authored for that active object; it does not
create a general event or script-execution capability.

Inspection accepts `{ query, entityId, after, limit }` (100 records by default,
500 maximum). Search matches exposed name/type/ID plus a bone object's stable
bone key or model ID; follow `nextCursor` as `after` with the same filters.
Hidden objects and bones filtered out of the Objects window remain queryable
and editable through the same active-layer permissions. Bone summaries expose
`bone: { modelObjectId, key, mode }`; they never expose live skeleton nodes.
Appearance/motion, torus geometry, and
allowlisted light/material fields are summaries, not arbitrary component data.
Re-inspect exact IDs after changes instead of assuming a truncated page contains
every object.

`setEntitiesMovementLocked(ids, locked, label)` accepts 1–32 distinct active IDs
and a boolean. It checks all modify permissions before writing, persists and
syncs locks, and records one undo entry. It returns sanitized summaries (including
`movementLocked`) or null on refusal. Locks prevent direct dragging and preserve
physics, animation and interactions; descendants must be targeted explicitly.

`inspectEntityProperties(id)` returns a per-object scalar schema and values;
`setEntityProperties(id, patch)` validates the entire patch and uses native
property persistence/runtime/undo. It includes applicable file/media and model
orientation controls. Model axis changes must be separate patches.
`setEntitiesVisibility(ids, visible)` preflights 1–32 active targets and records
one undo entry, updating rendered visibility immediately.

`inspectDuplication(ids, { includeChildren })` reports a complete assembly plan.
`await duplicateEntities(ids, { expectedEntityIds: plan.entityIds, includeChildren,
offset }, { signal, isCurrent })` copies up to 32 objects atomically. Internal
typed references, native action targets, attachments and linked Prefab provenance
are remapped; external links remain external. Missing component definitions are
refused. Stale plans, permission/lifecycle changes and placement failures leave
no partial copies or history entry.

`inspectWorldHistory()` exposes only guarded native top entries. Repeat the
returned ID and targets in `await applyWorldHistory(action, entryId, entityIds,
space)`; stale/denied requests fail. Generic module undo entries remain opaque.
`registerWorldUndo(entry, { entityIds, space })` adds metadata and current
profile/layer/modify guards to an object/space command. Use ordinary
`registerUndo` for other kinds of state; never label private UI or settings
changes as world edits. Native spawn/delete paths use direction-specific guards.

`setEntityPresentation()` validates color, opacity, rotation/bob flags and
speed, wireframe and Flatland presentation through the permission-aware property/undo path.
Use `ui.setEntityPresentation(entityId, { flatlandPresentation: 'ground' })`
to preserve a structure's footprint and geometric depth for every viewer.
Use `'default'` to remove the override. Isolated modules can pass the same
property to `world.presentation`. New entity data can include
`flatlandPresentation: 'ground'`. The instance lookup
`entities.getFlatlandPresentationPolicy(entity)` honors the saved override.
Passing the type ID returns the registered default. Explicit Flatland order
takes precedence for stacking until reset to Automatic.
`frameEntities()` accepts 1–64 distinct visible active objects and refuses XR,
orthographic, and cinematic cameras. Object visibility does not prove that it
is inside the current camera frame.

`spawnEntityGraphFromData(records, historyLabel, { signal, isCurrent })` rechecks
cancellation and spawn permission during placement, rolls back partial creation,
and adds one undo entry only on success. Tie asynchronous placement to the
caller's lifecycle.

`spawnBoneAnchorGraph(records, modelId, helperIds, options)` uses the same
placement boundary and returns `{ spawned, reattachedCount }`. It additionally
reparents direct bone followers and props on the opposite helper set beneath
matching anchors, or joint controls with `options.pose: true`, while preserving
exact transforms, checking every affected prop's edit permission, rolling back failed placement/rebinding, and recording
one Undo for both parts. An empty record list can reuse existing helpers and
switch props between the sets. Other authored prop subtrees keep their hierarchy.
Ordinary empty prop followers carry `boneHelperRole: 'prop'` on their Parent /
Attachment record so helper removal and recreation preserve their identity.
Props nested beneath controls retain their explicit bone binding so they follow
the final posed joint, including blended FK and clamped IK, rather than the gizmo
frame. Normally call
`core.assets.api.createModelBoneAnchors` instead of constructing helper graphs.

Create DOM panels with `core.ui.api.createWindow()`, register a stable kind for
reload/persistence reconstruction, and keep params serializable. Every managed
desktop window has Grid's world-placement privacy toggle. A producer may set
`privatePlacement: true` as its initial default, but the privacy control and
serialization boundary belong to `WindowManager`, not the module. Placement
privacy cannot change while a window is in 3D; retract it before toggling.

Pass the token-aware window-kind registration disposer to `ctx.use()`; these
kinds are not automatically purged by owner. For a clean core reload, an
unplaced registered window can supply serializable `captureReloadState()` in
its creation options; its kind builder receives `{ restoring: true,
reloadState }`. This is bounded presentation-only state, never credentials or
grants, and is separate from module HMR. Placed windows restore from world
records. See [Core Images](./CORE_IMAGES.md).

Await `core.ui.api.confirm(options)` for destructive or privileged UI actions,
passing a lifecycle `signal`. Cancellation or UI teardown resolves false.
After approval, re-resolve targets/modules and recheck permissions and scope;
an answer for an old target cannot authorize changing its replacement.

### World templates

External modules can publish a starting world in Space Map's World Library.
Use an owner-namespaced id, pass the exact module owner, and track the returned
disposer so unload and hot reload cannot leave a stale definition behind:

```javascript
const spaces = grid.modules.get('core.spaces')?.api;

ctx.use(spaces.register(`${grid.moduleId}:starter`, {
  name: 'Weather Studio',
  description: 'A starting point for the weather module.',
  components: [],
  entities: [{
    type: 'core:cube',
    data: { position: { x: 0, y: 1, z: 0 } }
  }]
}, { owner: grid.moduleId }));
```

Registered templates are runtime-only and module-owned. They cannot be deleted
or overwritten as user saves, disappear when their owner unloads, and survive a
`core.spaces` reload while that owner remains loaded. The World Library labels
external definitions with their module owner; only definitions registered by
`core.spaces` itself are presented as built-in content.

### Pointer tools

A renderer module with access to `core.ui` can register a mouse tool in
`onLoad(grid, ctx)`. Include `core.ui` in the module's dependencies.

```js
ctx.use(grid.modules.get('core.ui').api.registerPointerTool({
    id: 'coordinates',
    label: 'Coordinates',
    icon: 'ruler',
    shortcut: 'c',
    onStart({ point }) {
        if (!point) return;
        const coordinates = point.toArray().map(n => n.toFixed(2)).join(', ');
        grid.modules.get('core.ui')?.api?.showNotification(coordinates, 2000);
    }
}, { owner: grid.moduleId }));
```

For a drawer button that leaves both mouse assignments unchanged, use
`ui.registerToolbarAction({ id, label, icon, onActivate({ anchor }) { ... } }, { owner: grid.moduleId })`.
Pass its disposer to `ctx.use`. Actions share tool IDs and custom drawer ordering.
With `dropdown: true`, click, right-click and ArrowDown invoke the same action.
The module owns the popup and its cleanup. Use `ui.openWidgetSettings(id)` to
open Settings → UI → Buttons and focus a circular widget's visibility toggle.
Check for these methods when supporting earlier clients.

The tool appears in both mouse assignment rows in Pointer Tools. Grid groups
canvas tools by their owning module in the Flatland and spatial toolbar
drawer menus. Click the drawer button to cycle, or right-click to choose.
Users can also pin these tools in custom drawers. The module ID and tool ID
identify a saved slot across reloads. Keep both stable. Disabling a module
hides its tools without deleting the user's ordering or custom slots.
Use `canvas: false` to omit the toolbar entry. Each id is local to its owner.
Icons use the Grid manifest name. An optional unique lowercase letter or digit
selects the tool while its button strip has focus. An optional
`openSettings({ key })` callback opens the module's own settings for the
selected `left` or `right` button.

The required `onStart` and optional `onMove` and `onEnd` callbacks receive
`{ button, clientX, clientY, point, flatland }`. The world point is a fresh
Three.js vector on the drawing plane, or null for a missed or out-of-range
intersection. Flatland always uses the floor. Release over UI, Escape, loss
of focus, a tool or context change, and module teardown cancel the gesture.
Implement `onCancel({ button })` to clear previews. Callbacks run without
waiting for promises. Guard asynchronous work against cancellation and
use the normal permission-checked APIs for edits.

Module assignments temporarily override the saved mouse actions. A UI
reload retains the registrations. Removing or disabling the provider
restores the underlying mouse actions. The API is for direct renderer
modules and does not grant additional sandbox capabilities.

### Module settings

A module that has its own preferences contributes a section to the Cyberdeck's
**Settings → Module Settings** sub-tab. Use a stable, owner-namespaced id, pass
the module owner, and give the returned disposer to `ctx.use()`:

```javascript
const ui = grid.modules.get('core.ui')?.api;

ctx.use(ui.registerSettingsSection({
  id: `${grid.moduleId}:options`,
  label: 'Weather',
  description: 'Units and refresh interval for weather displays.',
  icon: '🌦️',
  order: 1000,
  render(container) {
    const units = document.createElement('select');
    // …build your own controls…
    units.addEventListener('change', async () => {
      await grid.storage.set('units', units.value);
    });
    container.appendChild(units);
  }
}, { owner: grid.moduleId }));
```

Passing `system: true` moves the section out of Module Settings and into the
Cyberdeck's top-level **System** tab instead — reserved for host maintenance
surfaces (self-update, legacy-data migrations), not per-module preferences.

`render(container, context)` runs every time the sub-tab is shown and owns the
DOM it appends. `context` carries `{ notify }`, where `notify(message)` raises a
Grid notification; like Help page builders, it never receives `core.ui`'s scoped
grid, so close over your own module-scoped `grid` as the example does. A section
that throws is contained: the failure is reported in that section's block and
the rest of the pane still renders.

The pane is rebuilt whenever the deck re-renders, so a section that subscribes
to anything must hand the subscription back. Return a teardown function (or
`{ dispose }`) from `render` and it runs when the pane is replaced or the window
closes; without one, each rebuild leaves another live listener behind:

```javascript
render(container) {
  const onUpdate = () => { /* … */ };
  grid.modules.on('weather:updated', onUpdate);
  container.appendChild(buildControls());
  return () => grid.modules.off('weather:updated', onUpdate);
}
```

The registry stores no values. Persist settings yourself through the scoped
`grid.storage` module-data namespace (or a `<moduleId>:<name>:v1` key on
`core.storage`). Do not write to the core user-settings blob — that namespace is
owned by Grid, is not namespaced per module, and is not cleared when a module's
data is cleared.

### Module launcher actions

A module whose main surface is a window — or that has a few commands worth one
click — registers launcher actions. They appear where the module is managed,
its **Cyberdeck → Modules** row: the top action (`primary` first, then
`order`) becomes a launch button on the row, and every action is offered in
the row's right-click menu. Use a stable, owner-namespaced id, pass the module
owner, and give the returned disposer to `ctx.use()`:

```javascript
const ui = grid.modules.get('core.ui')?.api;

ctx.use(ui.registerModuleAction({
  id: `${grid.moduleId}:open`,
  label: 'Open Weather',
  icon: '🌦️',
  description: 'Open the weather dashboard window',
  primary: true,               // this one is the row's launch button
  run: () => this.open()
}, { owner: grid.moduleId }));
```

`run()` receives no arguments; close over your own module-scoped `grid` as the
example does. Actions attach to their owner's row only, and they run only
while that module is active — a paused module keeps its registrations, but its
row stops offering them until it is enabled again. A throw or a rejected
promise is contained and surfaced as a notification rather than breaking the
deck. `icon` defaults to ⚡ and `order` to 1000.

A module may register at most 12 actions; a registration past the bound is
refused with a console warning (and `null` instead of a disposer) rather than
trimmed at render time, so an action can never exist without an entry point.
The row menu is a launcher — put a real command surface behind a window or
the Console, not in thirteen menu items.

### Help manual pages

External modules can add searchable pages to the built-in Help manual. Use a
stable, owner-namespaced id, pass the module owner, and give the returned
disposer to `ctx.use()`:

```javascript
const ui = grid.modules.get('core.ui')?.api;
const pageId = `${grid.moduleId}:manual`;

ctx.use(ui.registerHelpPage({
  id: pageId,
  icon: '🌦️',
  title: 'Weather Module',
  blurb: 'Read forecasts and place weather displays.',
  section: 'Extensions',
  order: 1000,
  keywords: ['weather', 'forecast'],
  related: ['objects', 'widgets'],
  html: `
    <p>Weather displays behave like other
      <a href="#help/objects">world objects</a>.
    </p>
  `
}, { owner: grid.moduleId }));

ui.openHelpPage(pageId);             // current Help tab, or a new Help window
ui.openHelpPage(pageId, { newTab: true });
```

`registerHelpPage()` accepts exactly one of `html` or `build`. Common metadata is
`icon`, `blurb`, `section`, `order`, `keywords`, `related`, and `listed`;
`listed: false` keeps a linked subpage off the Home index while leaving it
searchable. A module's listed pages also get a 📖 button on its
**Cyberdeck → Modules** row, so its manual is reachable from where the module is
managed.

#### Linking

Help claims every link a page renders, so a page never navigates Grid's own
window:

| Href | What happens |
| --- | --- |
| `#help/<page-id>` | Navigates Help — a built-in page, one of your own, or another module's. Middle-click, Cmd/Ctrl-click, Shift-click, or `target="_blank"` opens another Help tab. |
| `#section-id` | Scrolls to that `id` inside the page being read (resolved within the page, so ids cannot collide with Grid's own DOM). |
| `http:`, `https:`, `mailto:` | Handed to Grid's managed browser (`core.browser`), or reported to the reader when no surface can take it. |
| anything else | Refused, with a console warning — `javascript:`, `data:`, `file:`, and relative paths included. |

`data-help-page="<page-id>"` on any element works like the `#help/` form, for
pages built as DOM. Links may target a temporarily missing module page; Help
preserves that id and makes the page available again if its owner is reinstalled.

A `build` function must synchronously return a fresh DOM node or
`{ content, dispose }`. It receives only a narrow
`{ pageId, signal, navigate, openTab, createLink }` context, not `core.ui`'s
scoped `grid`; close over your own module-scoped `grid` when needed. Supply
`searchText` because Help never executes builders to populate its search index.
Abort work when `signal` fires, and use `dispose` for listeners or resources tied
to that rendered view.

Page HTML is trusted, unsanitized renderer markup. Unrestricted modules run
as trusted renderer JavaScript, but page authors must still put user, file, or
network text into DOM with `textContent` rather than interpolating it into
`html`. Definitions are runtime-only; placed Help windows persist only bounded
page-id histories. Foreign pages survive a `core.ui` reload and are purged when
their owner unloads.

### Current lifecycle hooks

- `onLoad(grid, ctx)`
- `onReady(grid)`
- `onUpdate(deltaTime)`
- `onUnload(grid, { reloading })`
- `onEnable(grid)` / `onDisable(grid)`
- `onSpaceEnter(space)` / `onSpaceLeave(space)`

For module-owned world objects that persist between visits, teardown can call
`core.spaces.api.removeOwnedEntitiesByTag(tag, ownerPublicKey)`. It returns the
number removed, requires the current profile's public key, and matches only
objects whose own `data[tag]` is exactly `true`. It removes matching objects
from loaded layers, unloaded personal-layer snapshots, and saved Plaza content
through the usual persistence and replication paths. Named world saves remain
unchanged. Use this for disable/unload cleanup; ordinary world edits still use
the active-world actions above.

Current hook points include `module:load` and `entity:spawn`. Return a transformed
value or `null` to veto from a filter hook.

### Loader constraints and trust boundary

- External modules cannot use bare imports such as `import * as THREE from
  'three'`; use runtime-provided APIs and `window.THREE` where necessary.
- Source loaded from a URL is fetched with `cache: 'no-store'` and re-imported
  fresh on reload.
- The loader validates declared dependencies and versions when versions are
  available, but it does not isolate module JavaScript or enforce the permission
  strings in the planned manifest format below.
- Installed external code therefore has renderer-level authority and must be
  treated as trusted code.
- Follow [HOT_RELOAD.md](./HOT_RELOAD.md), [WIDGET_SYSTEM.md](./WIDGET_SYSTEM.md),
  and the registration sections of [OBJECT_COMPONENTS.md](./OBJECT_COMPONENTS.md)
  for implemented extension patterns.

---

## Historical planned API design

The remainder of this file is a design specification. It is useful for naming
and product direction, but many APIs and workflows below are not implemented.

### Extension Structure

```
my-extension/
├── manifest.json       # Extension metadata and permissions
├── index.js            # Main entry point
├── entities/           # Custom entity definitions
│   └── clock.js
├── ui/                 # UI components
│   └── settings-panel.js
└── assets/             # Models, textures, sounds
    └── clock-model.glb
```

## Manifest

Every extension requires a `manifest.json`:

```json
{
  "id": "com.example.my-extension",
  "name": "My Extension",
  "version": "1.0.0",
  "description": "Adds clocks and timers to your space",
  "author": "Your Name",
  "homepage": "https://github.com/you/my-extension",
  
  "entry": "index.js",
  
  "permissions": [
    "entities:spawn",
    "entities:modify",
    "storage:local",
    "network:fetch"
  ],
  
  "entities": [
    {
      "type": "clock",
      "name": "Clock",
      "icon": "assets/clock-icon.png",
      "spawnable": true
    }
  ],
  
  "menu": [
    {
      "label": "Add Clock",
      "action": "spawn:clock",
      "icon": "assets/clock-icon.png",
      "category": "objects"
    }
  ],
  
  "settings": {
    "schema": "ui/settings-schema.json"
  }
}
```

## Entry Point

The main entry point exports an extension object:

```javascript
// index.js
import { ClockEntity } from './entities/clock.js';
import { SettingsPanel } from './ui/settings-panel.js';

export default {
  
  // Called when extension is loaded
  async onLoad(grid) {
    console.log('Extension loaded!');
    
    // Store reference for later use
    this.grid = grid;
    
    // Register custom entities
    grid.entities.register('clock', ClockEntity);
    
    // Register UI panels
    grid.ui.registerPanel('my-extension-settings', SettingsPanel);
  },
  
  // Called when extension is unloaded
  async onUnload(grid) {
    // Cleanup resources
  },
  
  // Called when user enters a space
  onSpaceEnter(space) {
    // Initialize per-space state
  },
  
  // Called when user leaves a space
  onSpaceLeave(space) {
    // Cleanup per-space state
  },
  
  // Called every frame (use sparingly)
  onUpdate(deltaTime) {
    // Per-frame logic
  },
  
  // Called when any entity is spawned
  onEntitySpawn(entity) {
    // React to new entities
  },
  
  // Called when any entity is destroyed
  onEntityDestroy(entity) {
    // Cleanup references
  },
  
  // Called when a user joins the current space
  onUserJoin(user) {
    // React to new users
  },
  
  // Called when a user leaves
  onUserLeave(user) {
    // Cleanup user state
  }
};
```

---

## Core APIs

### grid.entities

Manage entities in the space.

```javascript
// Spawn an entity
const clock = await grid.entities.spawn('clock', {
  position: { x: 0, y: 1.5, z: -2 },
  rotation: { x: 0, y: 0, z: 0 },
  scale: { x: 1, y: 1, z: 1 },
  properties: {
    timezone: 'America/New_York',
    style: '24h'
  }
});

// Find entities
const allClocks = grid.entities.findByType('clock');
const entity = grid.entities.findById('entity-uuid');
const nearby = grid.entities.findInRadius(position, radius);

// Modify entities
entity.setPosition({ x: 1, y: 2, z: 3 });
entity.setRotation({ x: 0, y: Math.PI, z: 0 });
entity.setScale({ x: 2, y: 2, z: 2 });
entity.setProperty('timezone', 'Europe/London');

// Destroy entities
await grid.entities.destroy(entity);
await grid.entities.destroyById('entity-uuid');

// Listen for changes
grid.entities.on('spawn', (entity) => { });
grid.entities.on('destroy', (entity) => { });
grid.entities.on('modify', (entity, changes) => { });

// Register custom entity type
grid.entities.register('my-entity', MyEntityClass);
```

### grid.scene

Access the Three.js scene and rendering.

```javascript
// Access Three.js objects (read-only for most extensions)
const scene = grid.scene.getScene();       // THREE.Scene
const camera = grid.scene.getCamera();     // THREE.Camera
const renderer = grid.scene.getRenderer(); // THREE.WebGLRenderer

// Add custom Three.js objects (requires 'scene:modify' permission)
const myMesh = new THREE.Mesh(geometry, material);
grid.scene.add(myMesh);
grid.scene.remove(myMesh);

// Raycasting
const hits = grid.scene.raycast(origin, direction);
const hit = grid.scene.raycastFromCamera(screenX, screenY);

// Environment
grid.scene.setSkybox(texture);
grid.scene.setAmbientLight(color, intensity);
grid.scene.setFog(color, near, far);
```

### grid.input

Handle user input across platforms.

```javascript
// Pointer (mouse, touch, XR controller)
grid.input.on('pointerdown', (event) => {
  event.position;    // { x, y } screen coords
  event.worldPoint;  // { x, y, z } world coords (if hit)
  event.entity;      // Entity hit (if any)
  event.button;      // 0=left, 1=middle, 2=right
  event.source;      // 'mouse' | 'touch' | 'xr-left' | 'xr-right'
});

grid.input.on('pointermove', (event) => { });
grid.input.on('pointerup', (event) => { });

// Keyboard
grid.input.on('keydown', (event) => {
  event.key;         // 'a', 'Enter', 'Escape', etc.
  event.code;        // 'KeyA', 'Enter', 'Escape', etc.
  event.modifiers;   // { shift, ctrl, alt, meta }
});

grid.input.on('keyup', (event) => { });

// Check current state
const isPressed = grid.input.isKeyDown('Space');
const isPointerDown = grid.input.isPointerDown(0);
const pointerPos = grid.input.getPointerPosition();

// XR-specific
grid.input.on('xr-select', (event) => {
  event.hand;        // 'left' | 'right'
  event.controller;  // XR controller reference
});

grid.input.on('xr-squeeze', (event) => { });

// Grab/drag helpers
grid.input.enableDrag(entity, {
  onDragStart: (e) => { },
  onDrag: (e) => { },
  onDragEnd: (e) => { }
});
```

### grid.ui

Create spatial and overlay UI.

```javascript
// Spatial UI (exists in 3D space)
const panel = grid.ui.createSpatialPanel({
  width: 0.5,        // meters
  height: 0.3,
  position: { x: 0, y: 1.5, z: -1 },
  content: `
    <div class="my-panel">
      <h1>Hello Grid</h1>
      <button id="my-btn">Click me</button>
    </div>
  `,
  styles: `
    .my-panel { padding: 20px; }
    .my-panel h1 { color: white; }
  `
});

panel.on('click', '#my-btn', () => {
  console.log('Button clicked!');
});

panel.update({ content: '<div>New content</div>' });
panel.destroy();

// Attach UI to entity (follows entity)
const label = grid.ui.attachToEntity(entity, {
  offset: { x: 0, y: 0.5, z: 0 },
  content: '<div class="label">Clock</div>',
  billboard: true  // Always face camera
});

// Overlay UI (screen-space, 2D)
const overlay = grid.ui.createOverlay({
  position: 'bottom-right',  // or { x: 100, y: 100 }
  content: '<div class="status">Connected</div>'
});

// Context menu
grid.ui.registerContextMenu('clock', [
  { label: 'Set Timezone', action: 'set-timezone', icon: '🌍' },
  { label: 'Toggle 24h', action: 'toggle-format' },
  { type: 'separator' },
  { label: 'Delete', action: 'delete', danger: true }
]);

grid.ui.on('context-menu', 'clock', (action, entity) => {
  if (action === 'set-timezone') {
    showTimezoneDialog(entity);
  }
});

// Notifications
grid.ui.notify('Clock added!', { duration: 3000, type: 'success' });
grid.ui.notify('Error occurred', { type: 'error' });
```

### grid.storage

Persist data locally or sync across devices.

```javascript
// Local storage (per-device)
await grid.storage.local.set('my-key', { foo: 'bar' });
const value = await grid.storage.local.get('my-key');
await grid.storage.local.remove('my-key');

// Synced storage (across user's devices, requires permission)
await grid.storage.sync.set('preferences', { theme: 'dark' });
const prefs = await grid.storage.sync.get('preferences');

// Space storage (shared with space, requires permission)
await grid.storage.space.set('shared-state', { count: 42 });
const state = await grid.storage.space.get('shared-state');

// Listen for changes
grid.storage.space.on('change', (key, value, userId) => {
  console.log(`${userId} changed ${key}`);
});
```

### grid.network

Network operations for extensions.

```javascript
// HTTP requests (requires 'network:fetch' permission)
const response = await grid.network.fetch('https://api.example.com/data');
const data = await response.json();

// WebSocket (requires 'network:websocket' permission)
const ws = await grid.network.connectWebSocket('wss://example.com/socket');
ws.on('message', (data) => { });
ws.send({ type: 'hello' });

// Broadcast to users in space (requires 'network:broadcast' permission)
grid.network.broadcast('my-extension:event', { foo: 'bar' });
grid.network.on('my-extension:event', (data, fromUser) => {
  console.log(`Received from ${fromUser.name}:`, data);
});

// Send to specific user
grid.network.sendTo(userId, 'my-extension:private', { secret: 'data' });
```

### grid.users

Access information about users in the space.

```javascript
// Current user
const me = grid.users.getCurrentUser();
me.id;
me.name;
me.avatar;
me.position;
me.rotation;

// All users in space
const users = grid.users.getAll();

// Get specific user
const user = grid.users.getById(userId);

// User presence
grid.users.on('join', (user) => { });
grid.users.on('leave', (user) => { });
grid.users.on('move', (user, position, rotation) => { });

// Set custom presence data
grid.users.setPresence('status', 'busy');
grid.users.setPresence('custom-cursor', { type: 'pencil' });

// Read other user's presence
const status = user.getPresence('status');
```

### grid.assets

Load and manage assets.

```javascript
// Load from extension bundle
const model = await grid.assets.loadModel('./assets/clock-model.glb');
const texture = await grid.assets.loadTexture('./assets/clock-face.png');
const audio = await grid.assets.loadAudio('./assets/tick.mp3');

// Load from URL (requires 'network:fetch' permission)
const remoteModel = await grid.assets.loadModel('https://example.com/model.glb');

// Preload assets
await grid.assets.preload([
  './assets/model1.glb',
  './assets/model2.glb',
  './assets/texture.png'
]);

// Play audio
const sound = grid.assets.playSound(audio, {
  position: { x: 0, y: 1, z: 0 },  // Spatial audio
  volume: 0.5,
  loop: false
});
sound.stop();
```

---

## Custom Entities

Define custom entity types by extending the base Entity class:

```javascript
// entities/clock.js
import { Entity } from 'grid:core';

export class ClockEntity extends Entity {
  
  // Define properties with defaults and validation
  static properties = {
    timezone: {
      type: 'string',
      default: 'UTC',
      sync: true  // Synced across network
    },
    format: {
      type: 'enum',
      values: ['12h', '24h'],
      default: '24h',
      sync: true
    },
    showSeconds: {
      type: 'boolean',
      default: true,
      sync: true
    }
  };
  
  // Inspector UI for editing in Grid
  static inspector = {
    sections: [
      {
        title: 'Time Settings',
        fields: ['timezone', 'format', 'showSeconds']
      }
    ]
  };
  
  async onCreate() {
    // Load assets
    this.model = await this.loadAsset('./assets/clock-model.glb');
    
    // Add to scene
    this.object3D.add(this.model);
    
    // Create UI
    this.display = this.createSpatialUI({
      width: 0.2,
      height: 0.1,
      offset: { x: 0, y: 0.15, z: 0.01 }
    });
    
    // Start update loop
    this.startUpdating();
  }
  
  onUpdate(deltaTime) {
    // Update clock display
    const time = this.getCurrentTime();
    this.display.setContent(`<div class="time">${time}</div>`);
  }
  
  onPropertyChange(key, value, oldValue) {
    if (key === 'timezone') {
      // React to property changes
      this.updateTimezone(value);
    }
  }
  
  onInteract(event) {
    // Called when user clicks/selects entity
    if (event.type === 'click') {
      this.toggleFormat();
    }
  }
  
  onHoverEnter() {
    this.setHighlight(true);
  }
  
  onHoverLeave() {
    this.setHighlight(false);
  }
  
  onDestroy() {
    // Cleanup
    this.display.destroy();
  }
  
  // Custom methods
  getCurrentTime() {
    const now = new Date();
    const options = {
      timeZone: this.getProperty('timezone'),
      hour: '2-digit',
      minute: '2-digit',
      second: this.getProperty('showSeconds') ? '2-digit' : undefined,
      hour12: this.getProperty('format') === '12h'
    };
    return now.toLocaleTimeString('en-US', options);
  }
  
  toggleFormat() {
    const current = this.getProperty('format');
    this.setProperty('format', current === '12h' ? '24h' : '12h');
  }
}
```

### Entity Lifecycle

```
┌─────────────────────────────────────────────────────────┐
│                    Entity Lifecycle                      │
├─────────────────────────────────────────────────────────┤
│                                                          │
│  spawn()                                                 │
│     │                                                    │
│     ▼                                                    │
│  ┌──────────┐                                            │
│  │ onCreate │ ◄── Load assets, setup scene objects       │
│  └────┬─────┘                                            │
│       │                                                  │
│       ▼                                                  │
│  ┌──────────────┐                                        │
│  │ onSpaceSync  │ ◄── Receive initial state from host    │
│  └──────┬───────┘     (multiplayer only)                 │
│         │                                                │
│         ▼                                                │
│  ┌─────────────────────────────────────────────────┐     │
│  │              Active State                        │     │
│  │  ┌──────────┐  ┌──────────────────┐             │     │
│  │  │ onUpdate │  │ onPropertyChange │             │     │
│  │  └──────────┘  └──────────────────┘             │     │
│  │  ┌────────────┐  ┌─────────────┐               │     │
│  │  │ onInteract │  │ onHover*    │               │     │
│  │  └────────────┘  └─────────────┘               │     │
│  └─────────────────────────────────────────────────┘     │
│         │                                                │
│         ▼                                                │
│  ┌───────────┐                                           │
│  │ onDestroy │ ◄── Cleanup resources                     │
│  └───────────┘                                           │
│                                                          │
└─────────────────────────────────────────────────────────┘
```

---

## Permissions

Extensions must declare permissions in their manifest. Users are prompted to approve permissions when installing.

| Permission | Description |
|------------|-------------|
| `entities:spawn` | Create new entities |
| `entities:modify` | Modify any entity (not just own) |
| `entities:destroy` | Destroy any entity |
| `scene:modify` | Add custom objects to scene |
| `storage:local` | Store data locally |
| `storage:sync` | Sync data across devices |
| `storage:space` | Store data in shared space |
| `network:fetch` | Make HTTP requests |
| `network:websocket` | Open WebSocket connections |
| `network:broadcast` | Send messages to other users |
| `users:read` | Access user information |
| `users:presence` | Set custom presence data |
| `clipboard:read` | Read clipboard |
| `clipboard:write` | Write to clipboard |
| `files:read` | Read files from user's system |
| `files:write` | Write files to user's system |
| `desktops:access` | Planned remote desktop controller/provider access; no implemented connection, launch, or provider extension API |

### Permission Checks at Runtime

```javascript
// Check if permission is granted
if (grid.permissions.has('network:fetch')) {
  const data = await grid.network.fetch(url);
}

// Request permission at runtime
const granted = await grid.permissions.request('files:read');
if (granted) {
  const file = await grid.files.open();
}
```

---

## Sharing Extensions

### In-Space Sharing

Extensions can be shared directly within a Grid space:

```javascript
// Share extension with all users in space
grid.extensions.shareWithSpace('com.example.my-extension');

// Share with specific user
grid.extensions.shareWithUser('com.example.my-extension', userId);

// Listen for shared extensions
grid.extensions.on('shared', (extensionInfo, fromUser) => {
  // Show install prompt to user
  grid.ui.showExtensionInstallPrompt(extensionInfo);
});
```

### Export/Import

```javascript
// Export extension as .gridext file
const blob = await grid.extensions.export('com.example.my-extension');
saveAs(blob, 'my-extension.gridext');

// Import from file
const file = await grid.files.open({ accept: '.gridext' });
await grid.extensions.import(file);
```

### Extension Bundle Format

The `.gridext` format is a ZIP archive containing:

```
my-extension.gridext (ZIP)
├── manifest.json
├── index.js
├── entities/
├── ui/
├── assets/
└── signature.json    # Optional: cryptographic signature
```

---

## Development Tools

### Debug Mode

```javascript
// Enable debug logging
grid.debug.enable('my-extension');

// Log with namespace
grid.debug.log('my-extension', 'Entity spawned', entity);

// Performance markers
grid.debug.markStart('my-operation');
// ... do work
grid.debug.markEnd('my-operation');  // Logs duration
```

### Hot Reload

During development, extensions can be hot-reloaded:

```bash
# Watch mode
grid dev --extension ./my-extension

# Extension reloads on file changes
```

### Testing

```javascript
// test/clock.test.js
import { createTestSpace } from 'grid:testing';
import { ClockEntity } from '../entities/clock.js';

describe('ClockEntity', () => {
  let space;
  
  beforeEach(async () => {
    space = await createTestSpace();
    space.registerEntity('clock', ClockEntity);
  });
  
  afterEach(async () => {
    await space.destroy();
  });
  
  it('should spawn with default timezone', async () => {
    const clock = await space.spawn('clock');
    expect(clock.getProperty('timezone')).toBe('UTC');
  });
  
  it('should toggle format on click', async () => {
    const clock = await space.spawn('clock');
    await space.simulateClick(clock);
    expect(clock.getProperty('format')).toBe('12h');
  });
});
```

---

## Example: Complete Extension

Here's a complete example of a "Sticky Notes" extension:

```javascript
// manifest.json
{
  "id": "com.grid.sticky-notes",
  "name": "Sticky Notes",
  "version": "1.0.0",
  "description": "Add colorful sticky notes to your space",
  "entry": "index.js",
  "permissions": [
    "entities:spawn",
    "entities:modify",
    "storage:space"
  ],
  "entities": [
    {
      "type": "sticky-note",
      "name": "Sticky Note",
      "icon": "assets/icon.png",
      "spawnable": true
    }
  ],
  "menu": [
    {
      "label": "Add Sticky Note",
      "action": "spawn:sticky-note",
      "icon": "assets/icon.png",
      "category": "objects"
    }
  ]
}
```

```javascript
// index.js
import { StickyNoteEntity } from './entities/sticky-note.js';

export default {
  async onLoad(grid) {
    grid.entities.register('sticky-note', StickyNoteEntity);
  }
};
```

```javascript
// entities/sticky-note.js
import { Entity } from 'grid:core';

export class StickyNoteEntity extends Entity {
  
  static properties = {
    text: { type: 'string', default: '', sync: true },
    color: { 
      type: 'enum', 
      values: ['yellow', 'pink', 'blue', 'green'],
      default: 'yellow',
      sync: true
    }
  };
  
  static inspector = {
    sections: [
      {
        title: 'Note',
        fields: [
          { key: 'text', type: 'textarea' },
          { key: 'color', type: 'color-picker' }
        ]
      }
    ]
  };
  
  async onCreate() {
    // Create note geometry
    const geometry = new THREE.PlaneGeometry(0.3, 0.3);
    const material = new THREE.MeshStandardMaterial({
      color: this.getColor(),
      side: THREE.DoubleSide
    });
    
    this.mesh = new THREE.Mesh(geometry, material);
    this.object3D.add(this.mesh);
    
    // Create text display
    this.textPanel = this.createSpatialUI({
      width: 0.28,
      height: 0.28,
      offset: { x: 0, y: 0, z: 0.001 }
    });
    
    this.updateDisplay();
  }
  
  onPropertyChange(key, value) {
    if (key === 'color') {
      this.mesh.material.color.set(this.getColor());
    }
    if (key === 'text') {
      this.updateDisplay();
    }
  }
  
  onInteract(event) {
    if (event.type === 'dblclick') {
      this.openEditor();
    }
  }
  
  getColor() {
    const colors = {
      yellow: '#fff740',
      pink: '#ff7eb9',
      blue: '#7afcff',
      green: '#98ff98'
    };
    return colors[this.getProperty('color')];
  }
  
  updateDisplay() {
    this.textPanel.setContent(`
      <div style="
        padding: 10px;
        font-family: 'Comic Sans MS', cursive;
        font-size: 14px;
        word-wrap: break-word;
      ">
        ${this.getProperty('text') || 'Double-click to edit'}
      </div>
    `);
  }
  
  openEditor() {
    this.grid.ui.showModal({
      title: 'Edit Note',
      content: `
        <textarea 
          id="note-text" 
          style="width: 100%; height: 150px;"
        >${this.getProperty('text')}</textarea>
      `,
      buttons: [
        { label: 'Cancel', action: 'cancel' },
        { label: 'Save', action: 'save', primary: true }
      ],
      onAction: (action, modal) => {
        if (action === 'save') {
          const text = modal.querySelector('#note-text').value;
          this.setProperty('text', text);
        }
      }
    });
  }
}
```

---

## API Versioning

The extension API is versioned. Declare the minimum API version in your manifest:

```json
{
  "grid": {
    "minVersion": "1.0.0",
    "maxVersion": "2.x"
  }
}
```

Grid will warn users if an extension may be incompatible with their version.


### User avatar object targets

Active colocated presence avatars are included by `core.ui.api.inspectActiveWorld`
even when the local first-person avatar is hidden. Their stable entity ID is
`avatar-${publicKey}`, the same for the owner and other viewers. Their
`canDelete` is false; only the local avatar may report `canModify`, subject to
ordinary edit permission. `transformEntity(id, { position: { x, y, z } })` moves
that local player through the scene's root-position path, respects teleport
restrictions, and supports undo. Rotation/scale, arbitrary presentation changes,
rename, removal, and duplication remain unsupported for presence-owned avatars.

A saved child's Parent / Attachment may reference a live user root or VRM bone.
`core.assets.api.listModelBones(id)` lists its bounded bone targets without
revealing the parser or live Three.js nodes; `parentValue`, `depth`, and `order`
describe their imported hierarchy and traversal order.
`createModelBoneAnchors(id, { pose })`
creates nested, permission-checked saved empties. Both follow-anchor and joint-control
creation reparent direct bone-following props and props on the opposite helper
set under matching helpers without changing their transforms, reuse existing
helpers, and report `reattachedCount` when props were moved. Creation and parenting share one Undo. Posing additionally requires
the avatar owner. `removeModelBoneAnchors(id, { pose })` removes the corresponding
generated anchor/control set as one undoable operation and returns
`{ objectCount, remainingCount }`. It checks source edit and every helper's delete
permission and each affected child's edit permission before mutation. Surviving
props are rebound directly to the same bones with exact local transforms, and
one Undo restores both helpers and original bindings. References that use a
helper as an IK pole or rig model must be changed explicitly before removal. `core.presence.api.setAvatarBoneDisplay(id, 'show' | 'hide' | 'authored')`
is viewer-local and leaves these public targets active. Identity disc builder
parts do not expose separate attachment targets.
