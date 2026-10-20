# Grid Module Interface — design

Status: **design proposal, written 19 October 2026 against `main` at
`a32bd300`. Nothing in this document is implemented yet.** It audits the
boundary external modules have today, proposes the versioned interface that
should replace it, and says what the licence exception should point at. The
per-method catalog in Appendix A was generated from the live `api` objects of
every `core.*` module on that commit and is a first classification to prune,
not a decision.

Related documents: the current runtime contract in
[EXTENSION_API.md](./EXTENSION_API.md) and [HOT_RELOAD.md](./HOT_RELOAD.md),
the opt-in isolated runtime in [MODULE_SANDBOX.md](./MODULE_SANDBOX.md), and
the licensing drafts in the private `grid-research` repository
(`licensing/decision.md`, `licensing/drafts/module-exception.md`).

## 1. Why this exists

The licensing direction is AGPLv3 for the core with a written exception that
lets a module carry any licence. The exception draft defines an "Independent
Module" as one that "interacts with Grid Zero only through the Module
Interface, as described in the Module Interface specification published with
the version of Grid Zero in use". That specification does not exist. The
draft's own review notes flag the two problems this design has to solve:

1. **Reachable or listed?** Today anything reachable from the objects handed
   to `onLoad` counts as the interface, which makes the exception cover
   effectively the whole renderer. The stricter alternative is a listed
   surface, which "must be kept in step with the code".
2. **Is there a named, versioned document?** `EXTENSION_API.md` mixes the
   current API with a historical planned design.

The answer proposed here: the interface is a **listed surface that the
runtime enforces and that the specification is generated from**, so the
document cannot drift from the code because they are the same declaration.
A module author can then answer "do I only use the Module Interface?" with a
tool, not a lawyer.

Beyond the licence, the same boundary is what makes a module ecosystem
possible at all: modules that only touch catalogued members survive core
refactors, can be unit tested against a fake, and can be migrated into the
isolated runtime when their needs fit it.

## 2. Today's boundary, audited

### 2.1 Three runtimes, three different contracts

| Runtime | Entry | What the module receives | Boundary |
|---|---|---|---|
| Unrestricted external module (default) | `export default { onLoad(grid, ctx) }` plus `export const manifest` | The scoped facade from `createScopedGrid` in `src/core/ModuleContext.js` | None beyond convention. The facade includes `grid.engine` (the raw `Engine`) and `grid.profileManager`, and `grid.modules.get(id)` returns the whole module instance |
| `sandbox-v1` (opt-in, PR #406) | First-line `// grid-runtime: {...}` declaration | A MessagePort-brokered capability object: `ui`, `widgets`, `storage`, `world`, `files`, `media`, `network`, `events`, `permissions` | Real: opaque-origin Worker, CSP, per-op permission, quotas, Electron process separation |
| Server add-on | `public/modules/<slug>/addon.json` + `createServerAddon(context)` | A frozen `{ manifest, slug, addonDir, dataDir, repoDir, isLoopbackAddress, isTrustedBrowserOrigin, signal }` (`server/addons.js`) | Minimal and already explicit |

Creator scripts and visual graphs run in a fourth boundary, the Creator
Runtime ABI ([CREATOR_RUNTIME.md](./CREATOR_RUNTIME.md)). They are user
content inside a space, not modules, and this design treats them that way
(see §12).

### 2.2 What the unrestricted facade actually hands out

`createScopedGrid(engine, manager, context)` returns:

```javascript
{ engine, profileManager, modules: ScopedModules, hooks, storage, ctx, moduleId }
```

`ScopedModules.get(id)` delegates to `ModuleManager.get`, which returns the
module *instance*. For `core.ui` that instance carries `windowManager`,
`widgetManager`, `cyberdeck`, `spaceMap` and every other private field; for
`core.scene` it carries `scene`, `renderer`, `camera`. `ScopedModules` also
exposes the raw `modules`, `manifests`, `loadOrder` Maps and the raw
`HookRegistry`. `window.grid` is the raw engine and `window.THREE` is the
Three.js namespace, both ambient globals.

A subclassed entity leaks the same way from the other direction: the `Entity`
constructor in `src/modules/core/entities/Entity.js` stores its fourth
argument as `this.grid`, and `core.entities` passes its own scoped facade
there, so every custom entity instance holds `core.entities`' facade,
`grid.engine` included, regardless of which module registered the type.

Nothing is frozen, nothing is versioned, and no core module declares a
`version` in its manifest, so semver `dependencies` ranges against core pass
trivially ([HOT_RELOAD.md, "Version enforcement"](./HOT_RELOAD.md#version-enforcement)).

### 2.3 How far the shipped modules reach past `api`

The four shipped external modules are the realistic ceiling of what a module
needs. They mostly stay on `.api`, and where they do not, the reach-through
marks a missing method rather than a need for internals:

| Module | Reach-through | What was actually needed |
|---|---|---|
| `ext.player-stats` | `core.ui.windowManager.windows` (4 sites) | Find or close this module's windows by kind |
| `ext.ai-dev` | `core.ui.windowManager.windows` (2), `core.update.manager` (2), `core.scene.renderer.xr.isPresenting`, `core.scene.camera` | List windows, trigger a core renderer reload, "is XR presenting" (which `core.webxr.api.isPresenting` already answers), the live camera (which `core.scene.api.getNavigationCamera` already returns) |
| `ext.code-ide` | `core.ui.windowManager` (1) | Window lookup |
| `ext.hello-grid` | `core.ui.windowManager` (1), `window.THREE` | Window lookup, Three.js |

Everything else they do — windows, widgets, settings sections, Help pages,
module actions, console commands, scoped storage, active-world actions,
component transactions, prefab capture, file/inventory access, signed
network messages, identity signing, permission checks, layer context — goes
through `api` objects. That is the evidence that a listed interface can be
complete enough.

### 2.4 Size of the surface

The 27 core modules publish **756** `api` methods, and `ScopedModules` adds
38 more, for 794 in total. The biggest are `core.spaces` (79), `core.scene` (72),
`core.network` (64), `core.ui` (64), `core.components` (60), `core.physics`
(56) and `core.files` (49). A large share of those are host or editor
plumbing that other core modules call (server-identity administration,
layer composition, missing-file searches, scheduler control, placement
preparation). They are public because core modules talk to each other
through `api`, not because a third-party module should see them. Appendix A
proposes keeping **278** of them off the interface.

### 2.5 Documents

`EXTENSION_API.md` is honest about being two layers, but the legal reviewer
needs a document whose every sentence is current. `MODULE_SYSTEM.md` and
`PERMISSIONS.md` have the same mixed status. The README's status map already
labels them "Mixed".

## 3. Goals and non-goals

Goals, in priority order:

1. **A boundary a tool can check.** Interface membership is decided by a
   catalog in source; the facade, the reference document, the conformance
   test and the risk scanner all read the same catalog.
2. **Sufficient for real modules.** Every capability the four shipped
   modules use must have a catalogued member, so the boundary is proven by
   dogfooding rather than asserted.
3. **Stable under core change.** The interface has its own semver, separate
   from Grid's release version and from any core module's internals.
4. **One mental model across trust tiers.** A module written against
   `grid.world.*` should mean the same thing whether it runs in-process or in
   the isolated runtime, so that moving a module into the sandbox is a
   question of which members it uses, not a rewrite.
5. **No forced rewrite.** Existing modules keep working on a legacy facade
   through a deprecation window.

Non-goals:

- Turning the in-process tier into a security boundary. Trusted modules
  stay trusted renderer JavaScript; `sandbox-v1` remains the isolation story.
- Redesigning the sandbox-v1 message protocol. It is kept and mapped.
- Versioning content formats (entity data, component records, Prefabs,
  world saves). Those already carry their own versions and migrations and
  stay a separate contract (§12).

## 4. Architecture

### 4.1 One interface, two bindings

The Module Interface is a set of **namespaces** on the `grid` object handed
to `onLoad`, organised by what a module wants to do rather than by which core
module happens to implement it:

```text
grid.api          version, tier, has(path), moduleId, manifest
grid.events       on / off / once / emit        (bus; emit limited to <moduleId>:*)
grid.hooks        register / filter / run / first (owner scoped, as today)
grid.lifecycle    signal, use, timers, RAF, addDOMListener, previousState (today's ctx)
grid.storage      module-scoped profile data (today's grid.storage, plus keys())
grid.ui           windows, widgets, confirm, notify, context menus, settings sections,
                  module actions, Help pages, Cyberdeck
grid.world        active-world actions: inspect, spawn, spawnGraph, transform, rename,
                  setPresentation, remove, interact, frame, get, getAll, selection
grid.entities     type registry and the Entity base class
grid.components   definitions, behaviors, transactions, runtime state, scheduler tasks
grid.spaces       context, layers, templates, world saves, parties, transform commits
grid.permissions  can / canUser / getLevel / layer policy readers (+ owner mutators)
grid.users        current user, remote users, known peers, friends, blocks
grid.identity     public key, user id, sign, verify, color from key
grid.network      peers, verified peers, signed send/broadcast, message events, time
grid.presence     local and remote presence
grid.chat         direct messages
grid.voice        state readers, mute, calls
grid.files        store, blobs, URLs, file/directory entities, asset references,
                  transfers, media playback runtime
grid.inventory    items, add, read, place, capture, Prefabs, object templates
grid.assets       cached model/texture/audio loading
grid.scene        cameras, poses, modes, presentation (lighting, atmosphere, effects,
                  shaders, post-processing), walk colliders, and grid.scene.root
grid.three        the Three.js namespace (replaces window.THREE)
grid.physics      proxies, casts, overlaps, bodies, joints, controllers (token owned)
grid.navigation   meshes, paths, agents, sensors
grid.audio        global/spatial playback, listener, sources, zones
grid.input        actions, bindings, devices, touch state readers
grid.console      log, register/unregister command
grid.browser      open, openShared
grid.desktops     openShare
grid.xr           isSupported, isPresenting, getStatus, enter/exit/toggle
grid.legacy       registerMigration / unregisterMigration
grid.host         platform, version, productName, profile {id, displayName},
                  isDeveloperMode, reloadRenderer()
grid.modules      list, get(id) → descriptor, has, getState, scan results
grid.modules.manage  install, uninstall, enable, reload, order, safe mode (management tier)
```

Each catalog entry carries a **tier**: `trusted` (in-process binding only),
`isolated` (sandbox binding only) or `both`. The in-process binding may hand
out live objects where the spec says so (§4.5); the isolated binding is
clone-only and asynchronous, exactly as `sandbox-v1` is today.

Appendix A maps every current `api` method onto these namespaces. The
mapping is one-to-one with existing implementations: the facade for a
namespace is built by picking methods off the implementing core module's
`api` at call time (resolved live, so hot reload keeps working), not by
writing new wrappers. New code is needed only for the handful of gaps in §6.

### 4.2 Declared interface version

A module declares the interface major it was written against:

```javascript
export const manifest = {
  id: 'com.example.weather',
  version: '1.4.0',
  api: '1',                      // Module Interface major
  dependencies: ['core.ui'],     // still honoured for load order
};
```

- `api: '1'` → the loader binds the **v1 facade**: frozen namespaces, no
  `engine`, no `profileManager`, descriptors instead of module instances.
- No `api` field → the **legacy facade** (exactly today's
  `createScopedGrid`), logged once at load as deprecated and badged in
  Cyberdeck → Modules. The legacy facade is not part of the Module Interface
  and the specification says so in its first paragraph.
- An `api` major the running Grid does not implement → the load is refused
  with a clear error, the same way an unmet dependency is today.

For `sandbox-v1` the first-line declaration already names the runtime; it
gains the same `api` field, with the isolated tier implying the clone-only
binding.

Core modules get a manifest `version` at the same time (one number for all
of them, tied to the interface minor), so semver ranges in `dependencies`
start meaning something. The Hub's update checker already reads manifest
versions as literals, so this costs nothing there.

### 4.3 The catalog is the single source of truth

A new file, `src/core/interface/catalog.js`, declares every member:

```javascript
export const INTERFACE_MAJOR = 1;
export const INTERFACE_MINOR = 0;

export const CATALOG = Object.freeze({
  'world.spawn': {
    from: ['core.ui', 'spawnEntityFromData'],
    tier: 'both',
    since: '1.0',
    stability: 'stable',
    isolated: 'world.create',          // sandbox-v1 operation name
  },
  'ui.listWindows': {
    from: ['core.ui', 'listWindows'],
    tier: 'trusted',
    since: '1.0',
    stability: 'stable',
  },
  'entities.Entity': {
    from: ['core.entities', 'getEntityBaseClass'],
    tier: 'trusted',
    kind: 'class',                     // documented extension point, §4.5
    since: '1.0',
  },
  // ...
});

export const EVENTS = Object.freeze({ 'entity:spawned': { payload: '...' }, /* ... */ });
export const HOOKS = Object.freeze({ 'entity:spawn': { kind: 'filter' }, /* ... */ });
```

Four consumers read it and nothing else:

1. **The runtime facade.** `createScopedGrid` for `api: '1'` builds the
   namespaces from `CATALOG`. A member whose `from` does not resolve to a
   function is a boot-time test failure, not a silent `undefined`. This also
   retires the class of bug where a method added to `ModuleManager` but not to
   `ScopedModules` is invisible to modules.
2. **The reference document.** `docs/MODULE_INTERFACE.md` (this file, once
   implemented) gains a generated section, and `core.ui` registers a Help page
   from the same data, so the spec shipped "with the version of Grid Zero in
   use" is literally inside that version.
3. **The conformance test.** `test/module-interface.test.mjs` asserts
   (a) every catalog entry resolves on a booted core, (b) every public `api`
   method on every core module is either catalogued or listed in an explicit
   `INTERNAL` set with a one-line reason, and (c) no member marked `stable`
   disappeared since the last minor. Adding an `api` method without deciding
   its status fails CI.
4. **The risk scanner.** `src/core/ModuleScanner.js` already has rules for
   "facade bypasses" and Grid-internal keys. For `api: '1'` modules it adds an
   `interface` rule family that reports `grid.engine`, `window.grid`,
   `.windowManager`, `.renderer`, `.scene`, `.camera`, `.manager`, and any
   `modules.get(...).<non-api member>` as **interface violations**, badged
   separately from risk findings. Findings stay advisory for loading; they
   are decisive for the Hub listing policy (§13, phase 3).

### 4.4 `grid.modules.get(id)` returns a descriptor

```javascript
const ui = grid.modules.get('core.ui');
// { id: 'core.ui', version: '1.0.0', state: 'active', api: Object.freeze(publicApi) }
```

`api` here is the module's published `api` object filtered to catalogued
members. This is the one behavioural change that closes the reach-throughs
in §2.3, and it is why the four gap methods in §6 must land in the same
change as the facade.

For external modules calling each other, `get('ext.other')` returns the
other module's own `api` unfiltered (there is no catalog for third-party
modules), together with `version` so callers can range-check.

### 4.5 Live objects and class extension points

The in-process binding deliberately hands out some live objects. The
specification names each one and the members a module may rely on; anything
else on those objects is internal even if enumerable:

| Live object | Where | Members that are interface |
|---|---|---|
| `Entity` base class | `grid.entities.Entity` | constructor `(id, type, data, grid)`, fields `id`, `type`, `data`, `position`, `rotation`, `scale`, `mesh`, `nameTag`, `grid`; lifecycle `onCreate`, `onUpdate`, `onDestroy`, `onHoverStart`, `onHoverEnd`; `applyStoredAppearance`, `applyVisibility`. Subclassing and overriding these is use of the interface. Patching the prototype is not. In v1 the `grid` field becomes the registering module's v1 facade instead of `core.entities`' own (§6). |
| Entity instances | `grid.world.get(id)` | The same members, read-mostly; mutate through `grid.world` and `grid.components` |
| Window handle | `grid.ui.createWindow` | `close`, `focus`, `setTitle`, `refresh`, `setTab`, `activate`, `minimize`, `restore`, `toggleMaximize`, `isMaximized`, `setPrivatePlacement`, `onDispose`, and the module's own `content` node |
| Widget handle | `grid.ui.getWidget` | the handle methods in [WIDGET_SYSTEM.md, "Handle"](./WIDGET_SYSTEM.md#handle) |
| Three.js objects | `grid.three`, `grid.scene.root`, camera getters, `acquireModelAssetNode` | Three.js's own API. `grid.scene.root` is a per-module `Group` the facade attaches to the scene and removes on unload; it is transient presentation, never persisted or replicated |
| DOM nodes | window and widget `content`, settings `render(container)`, Help `build` | The module owns nodes it creates; Grid's own DOM is not interface |
| Physics / navigation registry tokens | `getRegistryToken` | Opaque; pass back only |
| `AbortSignal` | `grid.lifecycle.signal`, dialog `signal` | Standard |

Component definitions, behaviors, window kinds, widget kinds, replication
and navigation authority providers are plain objects or builder functions
and need no class contract.

### 4.6 Events and hook points are catalogued

Today a module can subscribe to any bus event, which makes every internal
emit an accidental API. The catalog lists the public events with payload
shapes (`entity:spawned`, `entity:removed`, `entity:changed`,
`entity:implementation-replaced`, `context:changed`, `space:loaded`,
`space:components-changed`, `layer:changed`, `permissions:changed`,
`settings:changed`, `component:changed`, `module:*`, `modules:ready`, …) and the
hook points (`module:load`, `entity:spawn`, `files:gc-keep`,
`core:before-reload`). The v1 facade still delivers uncatalogued events (it
would be hostile to drop them silently) but the conformance test flags a
module test that depends on one, and the document does not promise them.

A module may `emit` only names prefixed with its own id, as
[MODULE_SYSTEM.md](./MODULE_SYSTEM.md#event-namespacing) already asks; the
v1 facade enforces it.

### 4.7 Content formats are a separate contract

Serialized entity data, component records, Prefab definitions, world saves,
identity discs and the space-required-module component are the **content
interface**. They are already versioned per record and migrated by
`core.legacy` and component `migrations`. They are not part of the Module
Interface catalog and not part of the licence question about modules: a
world file is user content whichever module authored it.

## 5. The namespace catalog, by intent

Appendix A has every member. This section says what each namespace is for,
which members are headline, what is deliberately excluded, and whether an
isolated binding exists today.

### `grid.api`, `grid.lifecycle`, `grid.events`, `grid.hooks`, `grid.storage`

Unchanged in behaviour from today's `ctx`, `grid.modules.on/off/emit`,
`grid.hooks` and `grid.storage`. Additions: `api.version` (`'1.0'`),
`api.has('world.spawnGraph')` for feature detection, `storage.keys()` to
match the sandbox, and `events.once`. `storage` has an isolated binding
already (`sandbox.data.v1` inside the same namespace), so it is `both`.

### `grid.ui`

Managed windows (`createWindow`, `registerWindowKind`, **`listWindows({ kind, owner })`**,
**`getWindow(id)`**), widgets (the full set from WIDGET_SYSTEM.md), `confirm`,
`notify` (today `showNotification`), context menus, `registerSettingsSection`,
`registerModuleAction`, `registerHelpPage`/`openHelpPage`/`listHelpPages`,
`openCyberdeck`, `showEntityProperties`, `showUserProfile`, `createWorldSurface`.
Excluded: `addElement`/`removeElement` (raw nodes into Grid's UI root),
pointer-tool state readers, `importVrmAvatar`, `openDiscBuilder`,
`openTutorial`, `removeFileReferences`, `getWindowDiagnostics`. Isolated
binding: text panels, forms and widgets exist in `sandbox-v1` with host-owned
DOM; `confirm` should gain one.

### `grid.world`

The compatibility-first path that [EXTENSION_API.md](./EXTENSION_API.md#compatibility-first-module-authoring)
already tells modules to prefer: `inspect` (`inspectActiveWorld`), `spawn`
(`spawnEntityFromData`), `spawnGraph`, `transform`, `rename`, `setPresentation`,
`remove`, `interact`, `frame`, `goTo`, `teleportTo`, `pick`, `getSelectedIds`,
`registerUndo`, plus read access `get(id)` and `getAll()` from the entity
registry and `removeOwnedByTag` from spaces. The raw registry's `spawn` and
`clear` are excluded; raw `remove` stays, marked experimental, for the
cleanup-of-own-entities case `hello-grid` demonstrates. Isolated binding:
`world.list/create/transform/presentation/rename/remove` in `sandbox-v1`.

### `grid.entities`

The type registry and the base class: `registerType`, `unregisterType`,
`getTypes`, `isTypeAvailable`, `whenTypeReconciliationSettled`,
`getSpawnFacingRotation`, `Entity`. Trusted only.

### `grid.components`

Definitions and behaviors (`registerDefinition`, `unregisterDefinition`,
`registerBehavior`, `listDefinitions`, `listBehaviors`), reads
(`getComponents`, `getComponentRevision`, `getComponentsWithRevision`,
`getComponentRuntimeState`, `getComponentStatus`, `validateComponent`,
`getSchemaDiagnostics`), writes through the transactional path
(`applyComponentTransaction`, `addComponent`, `removeComponent`,
`setComponentEnabled`, `setComponentProperty/ies`), runtime
(`invokeComponentAction`, `reconcileObject`, `markComponentDirty`,
`wakeComponent`, `sleepComponent`, `getSharedPresentationTime`), and
experimental scheduler, profiler, replication-authority and object-event
members. Excluded: scheduler pause/time-scale and frame runners, snapshot
restore, editor-only actions, attach/detach, paste/move (editor plumbing).
Isolated binding: bounded `configureComponent`/`removeComponent` for light and
material-surface in `sandbox-v1`.

### `grid.spaces`

`getContext`, `getActiveLayer`, `listLayers`, `getLayerInfo`,
`getEntityLayerId`, `getActiveEntityIds`, `getVisibleEntityIds`,
`switchLayer`, `enterUserLayer`, `returnHome`, `returnToPlaza`,
`registerTemplate` (today `register`), world saves (`listWorldSaves`,
`listWorldEntries`, `createWorldSave`, `exportWorldSave`), `commitEntityTransform`,
transform preview (experimental), space components (experimental), the party
API (experimental), `removeOwnedEntitiesByTag`. Excluded: layer
create/rename/delete/reorder, overlays and composition, pending-entity
staging, visitor kicks and revalidation, startup preference, world-save
restore/overwrite/delete/import (host UI confirms those).

### `grid.permissions`, `grid.users`, `grid.identity`

Readers are stable; `grant/revoke/setLayer*` stay available because the
owner-only check already lives in `core.permissions`. `users` keeps the
friend and block flows (they confirm through Grid UI) and drops profile
mutation and peer-table maintenance. `identity` is `core.crypto` minus
`generateKeyPair`.

### `grid.network`, `grid.presence`, `grid.chat`, `grid.voice`

`network` keeps peer discovery, verification, signed send/broadcast, message
events, network time and diagnostics reads; unsigned `sendMessage/broadcast`
are experimental and discouraged. Everything about server identity, claims,
ownership transfer, trusted-server records, pairing invites and public-mesh
settings is host administration and is excluded. `voice` keeps state readers
and user-gesture actions, excludes device selection.

### `grid.files`, `grid.inventory`, `grid.assets`

`files` merges the content paths of `core.files` with the blob paths of
`core.storage` (`storeBlob`, `loadBlob`, `hasBlob`, `getBlobUrl`,
`getBlobStatus`) so a module never touches raw `core.storage` keys.
Excluded: local-file deletion and missing-file searches, cache policy, media
entity property appliers. `inventory` keeps items, Prefabs and object
templates; `assets` is included whole, with the model-unpack planning family
marked experimental. Isolated binding: `files.pick/readText/release` and
`media.select/status/toggle/seek` (user-selected items only).

### `grid.scene`, `grid.three`

Camera and pose readers, mode readers, performance status, presentation
(`applyLighting`, `applyAtmosphere`, `applyBackground`, `applyCameraEffects`
and resets, shader and post-process registration as experimental), walk
colliders, `captureCameraFrame`, and **`grid.scene.root`** (§4.5). Mode
*setters* (`setCameraMode`, `setViewMode`, `setWalkMode`, FOV, quality,
flatland height, third-person offsets) are user settings and excluded;
placement preparation, flatland suspend/resume, render-feature manager and
`renderFrame` are core plumbing and excluded.

### `grid.physics`, `grid.navigation`, `grid.audio`, `grid.input`

Physics and navigation are already token-owned and designed for callers;
they are included whole except the `*Component*` adapters `core.components`
uses and the navigation build-source resolver. `audio` keeps playback,
listener, sources and zones and excludes mixer configuration. `input` keeps
`registerAction`, action events, `triggerAction`, state readers and the
device family (experimental); global rebinding and device-mapping mutation
are excluded, matching HOT_RELOAD's "do not replace core key bindings".

### `grid.console`, `grid.browser`, `grid.desktops`, `grid.xr`, `grid.legacy`

Included as they are, minus `console.setupInput` and `xr.refreshSupport`.

### `grid.host`

New, small, read-mostly: `platform` (`electron | browser | standalone`),
`version`, `productName`, `profile: { id, displayName }`, `isDeveloperMode`,
`getUpdateStatus`, `getCoreImageStatus`, and `reloadRenderer()` which goes
through `core.ui.confirm` and the existing `CoreReload` path. This is what
`ext.ai-dev` reaches `core.update.manager` for today.

### `grid.modules` and `grid.modules.manage`

Introspection (`list`, `get` → descriptor, `has`, `getState`, scan results,
installed list and order checks) is stable. Install, uninstall, enable,
reload, reorder, safe mode, sandbox permission edits and space-module
leases move under `manage`, tagged **management**: catalogued and stable,
but the reference document says plainly that these act on the user's
installation and that Cyberdeck is the intended UI. A Module Hub written as
a module is the legitimate caller.

## 6. Gaps to fill before v1 can replace raw access

Each of these is small and has a known caller (the entity `grid` field is the
one that touches core behaviour rather than adding a method):

| New member | Replaces | Implementation note |
|---|---|---|
| `ui.listWindows({ kind?, owner? })`, `ui.getWindow(id)` | `windowManager.windows` scans in all four shipped modules | Return descriptors `{ id, kind, title, placed, owner }` plus the handle for the caller's own windows |
| `host.reloadRenderer()` | `core.update.manager.reloadCore` in `ai-dev` | Confirm, then the existing `UpdateManager.reloadCore({ canReload })` path, which uses the `CoreReload` handoff and refuses in immersive XR |
| Owner-scoped `grid` on entity instances | `core.entities`' facade as `this.grid` | `registerType` records the owner; construction passes that owner's facade (core-owned types keep the current behaviour) |
| `scene.root` | Modules adding nodes to the raw scene | One `THREE.Group` per module, attached by the facade, removed with the context |
| `three` | `window.THREE` | Same object `core.scene` publishes today |
| `storage.keys()` | — | Parity with `sandbox-v1` storage |
| `modules.get` descriptor | Module instances | Freeze `{ id, version, state, api }`; `api` filtered by catalog for `core.*` |
| Core manifest `version` | Unversioned core | One constant in `src/core/coreImageDefinitions.js` stamped onto each core manifest |
| `events.emit` namespace check | Convention only | Reject names that do not start with `<moduleId>:` |

`xr.isPresenting` and `scene.getNavigationCamera` already exist; `ai-dev`
simply did not use them.

## 7. Enforcement

The v1 facade enforces by construction: there is no `engine` property to
read, so the only remaining escapes are the `window.grid` global and
prototype walking from a live object. Neither can be removed from a trusted
renderer, and the design does not pretend otherwise. Instead:

- **Scanner rule family `interface`** (§4.3) reports escapes before
  evaluation, badged "Uses Grid internals" on the module row, in the review
  popup and in `mod scan`.
- **Cyberdeck → Modules** shows the declared `api` major next to the version
  and the execution mode, so a user can see "legacy", "api 1" or
  "sandbox-v1" at a glance.
- **Conformance harness** in the interface package (§8): `createTestGrid()`
  builds a fake implementing the catalog with recording and permission
  simulation, and `assertInterfaceOnly(source)` runs the scanner rules in
  Node. Module authors run both in their own CI.
- **Hub listing policy** (phase 3): catalog entries in the public registry
  require `api` and a clean `interface` scan; the Hub shows the badge for
  direct GitHub installs.

## 8. The interface as a separately licensed package

The licence research notes Grafana's approach: plugin-facing packages under
Apache-2.0, core under AGPL, so plugins never touch AGPL code directly. It
was set aside because "Grid has no separate SDK package today". This design
creates one, without moving any runtime code out of the core:

`@grid-zero/module-api` (name provisional), MIT or Apache-2.0, containing:

- `catalog.json` — generated from `src/core/interface/catalog.js` at release,
  the machine-readable spec for one interface major.
- `index.d.ts` — TypeScript types for every namespace, generated from the
  catalog plus hand-written parameter types.
- `manifest.schema.json` — the module manifest and `addon.json` schemas.
- `testing/` — `createTestGrid()` and `assertInterfaceOnly()`.
- `templates/` — `hello-grid.js`, the sandbox examples and the server add-on
  skeleton, under CC0 or MIT so copying them is unambiguously allowed. This
  is what the exception's "material the Module Interface specification
  invites module authors to copy" points at.

Nothing in the package executes inside Grid. External modules still cannot
use bare imports at runtime (`src/core/ModuleLoader.js` has no import map),
so the package is a development dependency only. Keeping it code-free on the
runtime side is deliberate: the boundary stays "the runtime hands you
objects", and the package is the description of those objects.

The core repository keeps `src/core/interface/catalog.js` as the source and
a build script (`scripts/build-module-api.mjs`) that emits the package. The
package version equals the interface version.

## 9. Versioning and stability policy

- **Interface semver, independent of Grid's version.** `1.x` only adds
  members, events, hook points and optional parameters. Removing or changing
  the meaning of a `stable` member needs `2.0`.
- **Per-member stability.** `stable`, `experimental` (may change in a minor;
  the facade logs once per module per experimental member the first time it
  is called, and the reference document marks it), `deprecated` (still works
  for at least one minor; logged; badged).
- **Deprecation of the legacy facade** is a policy decision (§14) and not a
  catalog change.
- **Core module `version`** moves with the interface minor. `dependencies`
  ranges work against it from phase 1.
- **Payload shapes** of catalogued events and the argument shapes of
  catalogued methods are part of the contract; additive fields are minor,
  removed or retyped fields are major.
- **Documented limits** (window counts, inspection page sizes, source size,
  sandbox quotas) may be raised in a minor and lowered only in a major.
- **The isolated binding's quotas** stay documented in MODULE_SANDBOX.md and
  are referenced, not duplicated, by the catalog.

## 10. Relationship to `sandbox-v1` and progressive trust

`sandbox-v1` is already the isolated binding of a subset of this interface
under slightly different names (`api.world.create` for `world.spawn`,
`api.widgets.create` for `ui.createWidget`, `api.ui.open` for a text panel).
The catalog records the mapping per member (`isolated: 'world.create'`)
rather than renaming the protocol. Over time:

- New isolated capabilities are specified as the isolated binding of an
  existing namespace member, so the two tiers converge in naming.
- A module that uses only `both` members and declares `api: '1'` can be
  offered the sandbox at install time ("this module can run isolated").
  That is the progressive-trust path the sandbox PR left open, and it is
  what makes a module marketplace with meaningful permission review
  possible later.
- Members that can never have an isolated binding (anything returning a
  live object) are marked `trusted` and explain why in the reference.

The sandbox's permission names (`ui.text`, `ui.controls`, `ui.widgets`,
`storage`, `network`, `world.read`, `world.edit`, `files.read`,
`media.playback`) are unchanged and become the names used when, in a later
major, the trusted tier gains permission prompts of its own.

## 11. Server add-on interface

`server/addons.js` already freezes the context it passes to
`createServerAddon`. The design names it **server add-on interface v1** and
publishes it in the same reference document:

```javascript
createServerAddon({ manifest, slug, addonDir, dataDir, repoDir,
                    isLoopbackAddress, isTrustedBrowserOrigin, signal })
  → { handleUpgrade(request, socket, head), close?() }
```

`addon.json` carries `api: '1'` alongside `client` and `server`. Proposed
additions for 1.x, all additive: a `log` function tagged with the slug, and
a `profileDir(profileId)` resolver so an add-on never derives Grid's profile
layout itself. Server add-ons are out of the renderer boundary entirely and
the reference says so.

## 12. What the licence text should point at

The exception draft's definitions can stay almost as written; what changes
is what they point to:

> "Module Interface" means, for a version of Grid Zero, the members listed
> in that version's Module Interface specification for the interface major
> the module declares (`docs/MODULE_INTERFACE.md`, generated from
> `src/core/interface/catalog.js`, and the identical catalog published as
> `@grid-zero/module-api`), the module manifest and `addon.json` formats, the
> documented extension points of the classes that specification names, and
> the server add-on interface. Members of Grid Zero that are reachable but
> not listed are not part of the Module Interface.

And the mechanical test an author or a reviewer can run:

1. The module declares `api` (or a `sandbox-v1` runtime declaration).
2. `assertInterfaceOnly()` reports no `interface` findings.
3. The module contains no Grid source other than files from the package's
   `templates/` directory.

Answers for the items the draft asked a reviewer to test:

- **Reachable vs listed:** listed, enforced by the facade, checked by the
  scanner and the conformance test.
- **A named, versioned specification:** this document plus the catalog,
  versioned by interface major and shipped inside each release and in Help.
  `EXTENSION_API.md`'s historical half should move to a clearly labelled
  `docs/history/` file so no current document mixes layers.
- **Bundled modules:** `hello-grid.js`, `sandbox-hello.js`,
  `sandbox-workbench.js`, `sandbox-content-demo.js` and the player-stats
  `example.js` are templates and should be MIT or CC0. `ext.ai-dev`,
  `ext.code-ide` and `ext.player-stats` stay AGPL in the repository and are
  migrated to `api: '1'` first, which is the proof that the interface is
  sufficient for serious modules.
- **Assets and worlds:** §4.7; content formats and Creator scripts are user
  content, not modules, and the specification says so in one sentence.
- **Subclassing the entity base class:** §4.5 names the members; the
  reference states that extending them is use of the interface.

## 13. Migration plan

Each phase is independently shippable and leaves every existing module
working.

**Phase 0 — documents (no code).** Split the historical half out of
`EXTENSION_API.md`. Decide the bundled modules' licences. Prune Appendix A
into the agreed v1 set. Decide the open questions in §14.

**Phase 1 — the boundary exists.**
`src/core/interface/catalog.js`; `createScopedGrid` builds the v1 facade from
it when `manifest.api === '1'` and keeps today's facade otherwise;
`grid.modules.get` descriptors; the six new members from §6; a core manifest
`version`; `test/module-interface.test.mjs`; scanner `interface` rules;
Cyberdeck badges. Migrate `hello-grid.js` to `api: '1'` in the same PR so
the test suite exercises the real facade. Then `ext.player-stats`,
`ext.code-ide`, `ext.ai-dev`, each removing its reach-throughs.

**Phase 2 — the specification is published.** Generated reference section
and Help page; `scripts/build-module-api.mjs`; the `@grid-zero/module-api`
package with types, schemas, test grid, templates; `README.md` status map
row. This is the phase that has to land before the licence goes public,
because the exception text names the package and the document.

**Phase 3 — policy.** Hub listing requires `api` and a clean interface scan;
legacy facade behind a Developer Mode switch or a per-module acknowledgement
(§14); Help and the review popup explain the badge. Begin aligning new
isolated capabilities with namespace members.

**Phase 4 — convergence (2.0 candidates).** Isolated binding for `confirm`,
`components` reads, `spaces.getContext`; "can run isolated" offer at install;
permission prompts for selected trusted members; retire the legacy facade.

Existing tests to extend rather than replace: `test/module-manager.test.mjs`
(facade shape), `test/module-scanner*.test.mjs` (new rule family),
`test/hello-grid-module.test.mjs` (runs against the v1 facade),
`test/module-sandbox.test.mjs` (declaration gains `api`).

## 14. Decisions this design needs from you

1. **Package split.** Publish `@grid-zero/module-api` under MIT or
   Apache-2.0, or keep the specification in-repo only? The package is the
   cleaner legal story and the better developer experience; it also commits
   you to a release step. Recommendation: yes, Apache-2.0 (patent grant,
   same as Grafana's choice).
2. **How hard to deprecate legacy.** Warning plus badge only, or a Developer
   Mode gate for modules without `api`? Recommendation: warning and badge
   through 1.x, gate at 2.0, Hub listing requires `api` from phase 3.
3. **Management members.** Keep `grid.modules.manage` available to any
   `api: '1'` module, or restrict it to modules the user marks as managers?
   Recommendation: keep available, documented as acting on the user's
   installation; revisit when trusted-tier prompts arrive.
4. **Example licences.** CC0 or MIT for templates? Recommendation: MIT, so
   attribution travels with copied code and the choice matches the package.
5. **Experimental namespaces.** Ship party, transform preview, replication
   authority, scheduler tasks and model unpacking in 1.0 as `experimental`,
   or hold them back until they settle? Recommendation: ship as
   experimental; the per-member stability tag exists for this.
6. **Appendix A pruning.** The classification was made by one pass over the
   method names and their callers. Each `internal` row is a claim that no
   third-party module should need it; each `stable` row is a promise.

## Appendix A — generated catalog proposal

Generated on 19 October 2026 from the `api` object literal of each
`src/modules/core/*/index.js` and the `ScopedModules` members in
`src/core/ModuleContext.js`. "Status" is the proposed v1 stability;
"internal" means the method stays public between core modules but leaves the
Module Interface. "Tier" marks members that already have an isolated binding
in `sandbox-v1`.

Totals: 794 current public methods; 405 proposed stable, 111 proposed
experimental, 278 proposed internal; 15 already have an isolated binding.

### `core.ui` (64 public methods, 47 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `confirm` | `grid.ui` | stable | trusted + isolated |
| `showNotification` | `grid.ui` | stable | trusted |
| `addElement` | — | internal | — |
| `removeElement` | — | internal | — |
| `showContextMenu` | `grid.ui` | stable | trusted |
| `hideContextMenu` | `grid.ui` | stable | trusted |
| `showUserProfile` | `grid.ui` | experimental | trusted |
| `openCyberdeck` | `grid.ui` | stable | trusted |
| `importVrmAvatar` | — | internal | — |
| `openDiscBuilder` | — | internal | — |
| `goToEntity` | `grid.world` | experimental | trusted |
| `showEntityProperties` | `grid.world` | stable | trusted |
| `teleportTo` | `grid.world` | experimental | trusted |
| `registerUndo` | `grid.world` | experimental | trusted |
| `pickEntity` | `grid.world` | experimental | trusted |
| `spawnEntity` | — | internal | — |
| `openPointerTools` | — | internal | — |
| `isPointerToolAssigned` | — | internal | — |
| `isLeftDragCameraEnabled` | — | internal | — |
| `canBeginPointerCamera` | — | internal | — |
| `isRightDragCameraEnabled` | — | internal | — |
| `isPointerDragSelectionEnabled` | — | internal | — |
| `isPointerClickSelectionEnabled` | — | internal | — |
| `beginPointerTool` | — | internal | — |
| `spawnEntityFromData` | `grid.world` | stable | trusted + isolated |
| `spawnEntityGraphFromData` | `grid.world` | stable | trusted |
| `replaceEntityWithGraph` | — | internal | — |
| `getSelectedObjectIds` | `grid.world` | stable | trusted |
| `inspectActiveWorld` | `grid.world` | stable | trusted + isolated |
| `transformEntity` | `grid.world` | stable | trusted + isolated |
| `setEntityPresentation` | `grid.world` | stable | trusted + isolated |
| `frameEntities` | `grid.world` | stable | trusted |
| `renameEntity` | `grid.world` | stable | trusted + isolated |
| `removeEntity` | `grid.world` | stable | trusted + isolated |
| `removeFileReferences` | — | internal | — |
| `interactEntity` | `grid.world` | stable | trusted |
| `createWindow` | `grid.ui` | stable | trusted |
| `createWorldSurface` | `grid.ui` | experimental | trusted |
| `registerWindowKind` | `grid.ui` | stable | trusted |
| `registerWidgetKind` | `grid.ui` | stable | trusted |
| `registerHelpPage` | `grid.ui` | stable | trusted |
| `listHelpPages` | `grid.ui` | stable | trusted |
| `openHelpPage` | `grid.ui` | stable | trusted |
| `openTutorial` | — | internal | — |
| `registerSettingsSection` | `grid.ui` | stable | trusted |
| `listSettingsSections` | `grid.ui` | stable | trusted |
| `registerModuleAction` | `grid.ui` | stable | trusted |
| `listModuleActions` | `grid.ui` | stable | trusted |
| `runModuleAction` | `grid.ui` | stable | trusted |
| `unregisterWidgetKind` | `grid.ui` | stable | trusted |
| `createWidget` | `grid.ui` | stable | trusted + isolated |
| `getWidget` | `grid.ui` | stable | trusted + isolated |
| `listWidgets` | `grid.ui` | stable | trusted |
| `removeWidget` | `grid.ui` | stable | trusted + isolated |
| `setWidgetVisible` | `grid.ui` | stable | trusted |
| `toggleWidget` | `grid.ui` | stable | trusted |
| `setWidgetPlacement` | `grid.ui` | stable | trusted |
| `resetWidgetLayout` | `grid.ui` | stable | trusted |
| `setWidgetPosition` | `grid.ui` | stable | trusted |
| `setWidgetMovementLocked` | `grid.ui` | stable | trusted |
| `groupWidgets` | `grid.ui` | stable | trusted |
| `setWidgetGroupPopoutDirection` | `grid.ui` | stable | trusted |
| `getWindowDiagnostics` | — | internal | — |
| `ungroupWidget` | `grid.ui` | stable | trusted |

### `core.entities` (15 public methods, 11 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `registerType` | `grid.entities` | stable | trusted |
| `unregisterType` | `grid.entities` | stable | trusted |
| `purgeTypesByOwner` | — | internal | — |
| `getTypes` | `grid.entities` | stable | trusted |
| `isTypeAvailable` | `grid.entities` | stable | trusted |
| `isUnavailable` | `grid.entities` | stable | trusted |
| `whenTypeReconciliationSettled` | `grid.entities` | experimental | trusted |
| `getFlatlandPresentationPolicy` | — | internal | — |
| `getEntityBaseClass` | `grid.entities` | stable | trusted |
| `getSpawnFacingRotation` | `grid.entities` | experimental | trusted |
| `spawn` | — | internal | — |
| `get` | `grid.world` | stable | trusted |
| `getAll` | `grid.world` | stable | trusted |
| `remove` | `grid.world` | experimental | trusted |
| `clear` | — | internal | — |

### `core.components` (60 public methods, 40 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `reviewSpaceRequirements` | — | internal | — |
| `getSharedPresentationTime` | `grid.components` | stable | trusted |
| `registerDefinition` | `grid.components` | stable | trusted |
| `registerCoreEntityRuntime` | — | internal | — |
| `unregisterDefinition` | `grid.components` | stable | trusted |
| `registerBehavior` | `grid.components` | stable | trusted |
| `listDefinitions` | `grid.components` | stable | trusted |
| `getReplicationDiagnostics` | — | internal | — |
| `getRuntimeReplicationIdentity` | `grid.components` | experimental | trusted |
| `getRuntimeReplicationDiagnostics` | — | internal | — |
| `listReplicationAuthorityProviders` | `grid.components` | experimental | trusted |
| `registerReplicationAuthorityProvider` | `grid.components` | experimental | trusted |
| `unregisterReplicationAuthorityProvider` | `grid.components` | experimental | trusted |
| `applyRuntimeAuthorityAssignment` | — | internal | — |
| `transferRuntimeAuthority` | `grid.components` | experimental | trusted |
| `listBehaviors` | `grid.components` | stable | trusted |
| `getComponents` | `grid.components` | stable | trusted + isolated |
| `getComponentRevision` | `grid.components` | stable | trusted |
| `getComponentsWithRevision` | `grid.components` | stable | trusted |
| `applyComponentTransaction` | `grid.components` | stable | trusted |
| `restoreComponentsSnapshot` | — | internal | — |
| `addComponent` | `grid.components` | stable | trusted + isolated |
| `pasteComponent` | — | internal | — |
| `removeComponent` | `grid.components` | stable | trusted + isolated |
| `moveComponent` | — | internal | — |
| `setComponentEnabled` | `grid.components` | stable | trusted + isolated |
| `setComponentEnabledSync` | — | internal | — |
| `setComponentProperty` | `grid.components` | stable | trusted |
| `setComponentProperties` | `grid.components` | stable | trusted + isolated |
| `validateComponent` | `grid.components` | stable | trusted |
| `getSchemaDiagnostics` | `grid.components` | stable | trusted |
| `mapComponentReferences` | — | internal | — |
| `getComponentStatus` | `grid.components` | stable | trusted |
| `getStatus` | `grid.components` | experimental | trusted |
| `getComponentRuntimeState` | `grid.components` | stable | trusted |
| `getComponentProfile` | `grid.components` | experimental | trusted |
| `getComponentProfilerSnapshot` | `grid.components` | experimental | trusted |
| `openComponentProfiler` | `grid.components` | experimental | trusted |
| `openComponentList` | `grid.components` | experimental | trusted |
| `openVisualGraphEditor` | `grid.components` | experimental | trusted |
| `getComponentScheduleStatus` | `grid.components` | experimental | trusted |
| `registerScheduledTask` | `grid.components` | experimental | trusted |
| `setSchedulerPaused` | — | internal | — |
| `setSchedulerTimeScale` | — | internal | — |
| `markComponentDirty` | `grid.components` | stable | trusted |
| `wakeComponent` | `grid.components` | stable | trusted |
| `sleepComponent` | `grid.components` | stable | trusted |
| `runScheduledFrame` | — | internal | — |
| `runScheduledRenderFrame` | — | internal | — |
| `attachObject` | — | internal | — |
| `detachObject` | — | internal | — |
| `reconcileObject` | `grid.components` | stable | trusted |
| `dispatchObjectEvent` | `grid.components` | experimental | trusted |
| `invokeComponentAction` | `grid.components` | stable | trusted |
| `invokeEditorComponentAction` | — | internal | — |
| `getInteraction` | — | internal | — |
| `getResizePolicy` | — | internal | — |
| `collectAssetReferences` | `grid.components` | experimental | trusted |
| `cloneComponents` | `grid.components` | stable | trusted |
| `prepareDetachedComponents` | — | internal | — |

### `core.spaces` (79 public methods, 39 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `getAvatarPermissionLevel` | — | internal | — |
| `load` | — | internal | — |
| `register` | `grid.spaces` | stable | trusted |
| `getSpaces` | — | internal | — |
| `getLayers` | — | internal | — |
| `listLayers` | `grid.spaces` | stable | trusted |
| `listNetworkLayers` | — | internal | — |
| `listLayerComposition` | — | internal | — |
| `refreshNetworkLayers` | — | internal | — |
| `getActiveLayer` | `grid.spaces` | stable | trusted |
| `getActiveEntityIds` | `grid.spaces` | stable | trusted |
| `getVisibleEntityIds` | `grid.spaces` | stable | trusted |
| `getVisibleLayerIds` | — | internal | — |
| `getLoadedEntityIds` | — | internal | — |
| `getLoadedLayerIds` | — | internal | — |
| `getEntityLayerId` | `grid.spaces` | stable | trusted |
| `moveEntitiesToLayer` | — | internal | — |
| `moveEntityToLayer` | — | internal | — |
| `removeOwnedEntitiesByTag` | `grid.spaces` | stable | trusted |
| `getLayerContext` | — | internal | — |
| `getRemoteWireEntityId` | — | internal | — |
| `getSpaceComponents` | `grid.spaces` | experimental | trusted |
| `commitSpaceComponents` | `grid.spaces` | experimental | trusted |
| `registerPendingEntity` | — | internal | — |
| `commitPendingEntity` | — | internal | — |
| `discardPendingEntity` | — | internal | — |
| `switchLayer` | `grid.spaces` | stable | trusted |
| `setLayerRuntimeLoaded` | — | internal | — |
| `setLayerOverlay` | — | internal | — |
| `setNetworkLayerOverlay` | — | internal | — |
| `activateLayerComposition` | — | internal | — |
| `reorderLayers` | — | internal | — |
| `reorderLayerComposition` | — | internal | — |
| `restoreBackgroundLayers` | — | internal | — |
| `unloadLayer` | — | internal | — |
| `createLayer` | — | internal | — |
| `renameLayer` | — | internal | — |
| `deleteLayer` | — | internal | — |
| `getLayerInfo` | `grid.spaces` | stable | trusted |
| `listWorldSaves` | `grid.spaces` | stable | trusted |
| `listWorldEntries` | `grid.spaces` | stable | trusted |
| `createWorldSave` | `grid.spaces` | stable | trusted |
| `exportWorldSave` | `grid.spaces` | stable | trusted |
| `importWorldSaveFile` | — | internal | — |
| `overwriteWorldSave` | — | internal | — |
| `setWorldSavePreview` | — | internal | — |
| `clearWorldSavePreview` | — | internal | — |
| `deleteWorldSave` | — | internal | — |
| `canRestoreWorldSave` | — | internal | — |
| `restoreWorldSave` | — | internal | — |
| `enterUserLayer` | `grid.spaces` | stable | trusted |
| `kickVisitor` | — | internal | — |
| `revalidateVisitors` | — | internal | — |
| `returnToPlaza` | `grid.spaces` | stable | trusted |
| `returnHome` | `grid.spaces` | stable | trusted |
| `getContext` | `grid.spaces` | stable | trusted |
| `beginTransformPreview` | `grid.spaces` | experimental | trusted |
| `updateTransformPreview` | `grid.spaces` | experimental | trusted |
| `endTransformPreview` | `grid.spaces` | experimental | trusted |
| `commitEntityTransform` | `grid.spaces` | stable | trusted |
| `refreshEntityVisibility` | — | internal | — |
| `getStartupPreference` | — | internal | — |
| `setStartupPreference` | — | internal | — |
| `getParty` | `grid.spaces` | experimental | trusted |
| `getPartyCapabilities` | `grid.spaces` | experimental | trusted |
| `getPendingPartyInvites` | `grid.spaces` | experimental | trusted |
| `createParty` | `grid.spaces` | experimental | trusted |
| `leaveParty` | `grid.spaces` | experimental | trusted |
| `inviteUser` | `grid.spaces` | experimental | trusted |
| `acceptInvite` | `grid.spaces` | experimental | trusted |
| `declineInvite` | `grid.spaces` | experimental | trusted |
| `createInviteLink` | `grid.spaces` | experimental | trusted |
| `setFollowLeader` | `grid.spaces` | experimental | trusted |
| `setGroupMute` | `grid.spaces` | experimental | trusted |
| `addWaypoint` | `grid.spaces` | experimental | trusted |
| `getInviteTargets` | `grid.spaces` | experimental | trusted |
| `sendPartyMessage` | `grid.spaces` | experimental | trusted |
| `getPartyMessages` | `grid.spaces` | experimental | trusted |
| `clearPartyMessages` | `grid.spaces` | experimental | trusted |

### `core.permissions` (19 public methods, 17 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `can` | `grid.permissions` | stable | trusted |
| `canUser` | `grid.permissions` | stable | trusted |
| `canUserVisitLayer` | `grid.permissions` | stable | trusted |
| `getLevel` | `grid.permissions` | stable | trusted |
| `grant` | `grid.permissions` | stable | trusted |
| `revoke` | `grid.permissions` | stable | trusted |
| `clearUserPermission` | `grid.permissions` | stable | trusted |
| `canJoinLayer` | `grid.permissions` | stable | trusted |
| `canVisitLayer` | `grid.permissions` | stable | trusted |
| `setLayerPermissions` | `grid.permissions` | stable | trusted |
| `getLayerPermissions` | `grid.permissions` | stable | trusted |
| `setLayerMode` | `grid.permissions` | stable | trusted |
| `setLayerVisibility` | `grid.permissions` | stable | trusted |
| `recordRemoteAccess` | — | internal | — |
| `clearRemoteAccess` | — | internal | — |
| `allowUser` | `grid.permissions` | stable | trusted |
| `disallowUser` | `grid.permissions` | stable | trusted |
| `on` | `grid.permissions` | stable | trusted |
| `off` | `grid.permissions` | stable | trusted |

### `core.users` (26 public methods, 20 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `getCurrentUser` | `grid.users` | stable | trusted |
| `updateProfile` | — | internal | — |
| `updateProfilePersisted` | — | internal | — |
| `getPublicKey` | `grid.users` | stable | trusted |
| `getRemoteUsers` | `grid.users` | stable | trusted |
| `getRemoteUser` | `grid.users` | stable | trusted |
| `getUserById` | `grid.users` | stable | trusted |
| `addRemoteUser` | — | internal | — |
| `removeRemoteUser` | — | internal | — |
| `rememberPeer` | — | internal | — |
| `getKnownPeer` | `grid.users` | stable | trusted |
| `getKnownPeers` | `grid.users` | stable | trusted |
| `forgetPeer` | — | internal | — |
| `getFriends` | `grid.users` | stable | trusted |
| `isFriend` | `grid.users` | stable | trusted |
| `getFriendRequests` | `grid.users` | stable | trusted |
| `sendFriendRequest` | `grid.users` | stable | trusted |
| `acceptFriendRequest` | `grid.users` | stable | trusted |
| `rejectFriendRequest` | `grid.users` | stable | trusted |
| `cancelFriendRequest` | `grid.users` | stable | trusted |
| `removeFriend` | `grid.users` | stable | trusted |
| `blockUser` | `grid.users` | stable | trusted |
| `unblockUser` | `grid.users` | stable | trusted |
| `getBlockedUsers` | `grid.users` | stable | trusted |
| `on` | `grid.users` | stable | trusted |
| `off` | `grid.users` | stable | trusted |

### `core.crypto` (7 public methods, 6 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `getPublicKey` | `grid.identity` | stable | trusted |
| `getPublicKeyJwk` | `grid.identity` | stable | trusted |
| `getUserId` | `grid.identity` | stable | trusted |
| `sign` | `grid.identity` | stable | trusted |
| `verify` | `grid.identity` | stable | trusted |
| `generateColorFromKey` | `grid.identity` | stable | trusted |
| `generateKeyPair` | — | internal | — |

### `core.network` (64 public methods, 32 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `toggle` | — | internal | — |
| `getPeers` | `grid.network` | stable | trusted |
| `getConnectionStatus` | `grid.network` | stable | trusted |
| `pingPeer` | `grid.network` | stable | trusted |
| `getDiscoverable` | `grid.network` | stable | trusted |
| `setDiscoverable` | `grid.network` | stable | trusted |
| `getClientId` | `grid.network` | stable | trusted |
| `on` | `grid.network` | stable | trusted |
| `off` | `grid.network` | stable | trusted |
| `sendMessage` | `grid.network` | experimental | trusted |
| `sendSignedToPeer` | `grid.network` | stable | trusted |
| `sendSignedToPublicKey` | `grid.network` | stable | trusted |
| `broadcast` | `grid.network` | experimental | trusted |
| `sendSigned` | `grid.network` | stable | trusted |
| `broadcastSigned` | `grid.network` | stable | trusted |
| `sendFriendEvent` | — | internal | — |
| `getPeerByPublicKey` | `grid.network` | stable | trusted |
| `getPeerById` | `grid.network` | stable | trusted |
| `getVerifiedPeers` | `grid.network` | stable | trusted |
| `isPeerVerified` | `grid.network` | stable | trusted |
| `disconnectPeer` | — | internal | — |
| `getRecentConnections` | `grid.network` | experimental | trusted |
| `buildPeerContextMenu` | — | internal | — |
| `getChatManager` | — | internal | — |
| `getCollabChatManager` | — | internal | — |
| `sendToPublicKey` | `grid.network` | experimental | trusted |
| `getMetrics` | `grid.network` | experimental | trusted |
| `getNetworkTime` | `grid.network` | stable | trusted |
| `getNetworkClockId` | `grid.network` | experimental | trusted |
| `getClockDiagnostics` | `grid.network` | experimental | trusted |
| `getDiagnostics` | `grid.network` | stable | trusted |
| `getConnectionInfo` | `grid.network` | stable | trusted |
| `getLatencyStats` | `grid.network` | experimental | trusted |
| `getTrafficStats` | `grid.network` | experimental | trusted |
| `resetTraffic` | — | internal | — |
| `probeNow` | — | internal | — |
| `clearDiagnosticsLog` | — | internal | — |
| `retryConnection` | — | internal | — |
| `connectDirectPeer` | — | internal | — |
| `connectPublicPeer` | — | internal | — |
| `completePublicConnection` | — | internal | — |
| `evaluatePublicServer` | — | internal | — |
| `getTrustedServers` | — | internal | — |
| `getTrustedServer` | — | internal | — |
| `forgetTrustedServer` | — | internal | — |
| `getServerIdentity` | `grid.network` | stable | trusted |
| `setServerMobileAccess` | — | internal | — |
| `setServerGuestProfilesAllowed` | — | internal | — |
| `listServerProfiles` | — | internal | — |
| `administerServerProfile` | — | internal | — |
| `recoverServerIdentity` | — | internal | — |
| `claimServer` | — | internal | — |
| `revokeServerClaim` | — | internal | — |
| `transferServerOwnership` | — | internal | — |
| `acceptServerOwnership` | — | internal | — |
| `cancelServerOwnershipTransfer` | — | internal | — |
| `rotateServerIdentity` | — | internal | — |
| `resetServerIdentity` | — | internal | — |
| `createPairingInvite` | — | internal | — |
| `refreshOwnedServerClaim` | — | internal | — |
| `setPublicMeshSettings` | — | internal | — |
| `getConnectionHealth` | `grid.network` | experimental | trusted |
| `getPeerQuality` | `grid.network` | experimental | trusted |
| `openDiagnostics` | `grid.network` | experimental | trusted |

### `core.presence` (14 public methods, 13 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `getLocalPresence` | `grid.presence` | stable | trusted |
| `setStatus` | `grid.presence` | stable | trusted |
| `setAvailability` | `grid.presence` | stable | trusted |
| `setSpeaking` | `grid.presence` | stable | trusted |
| `setGazeTarget` | `grid.presence` | stable | trusted |
| `setActivity` | `grid.presence` | stable | trusted |
| `getRemotePresences` | `grid.presence` | stable | trusted |
| `getPresence` | `grid.presence` | stable | trusted |
| `getAvatarEntity` | `grid.presence` | stable | trusted |
| `isColocated` | `grid.presence` | stable | trusted |
| `getColocatedPublicKeys` | `grid.presence` | stable | trusted |
| `setBroadcastRate` | — | internal | — |
| `on` | `grid.presence` | stable | trusted |
| `off` | `grid.presence` | stable | trusted |

### `core.chat` (9 public methods, 9 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `sendDirectMessage` | `grid.chat` | stable | trusted |
| `sendDM` | `grid.chat` | stable | trusted |
| `getThread` | `grid.chat` | stable | trusted |
| `getDirectThread` | `grid.chat` | stable | trusted |
| `listThreads` | `grid.chat` | stable | trusted |
| `clearThread` | `grid.chat` | stable | trusted |
| `getMode` | `grid.chat` | stable | trusted |
| `on` | `grid.chat` | stable | trusted |
| `off` | `grid.chat` | stable | trusted |

### `core.voice` (27 public methods, 24 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `enableMicrophone` | `grid.voice` | stable | trusted |
| `disableMicrophone` | `grid.voice` | stable | trusted |
| `mute` | `grid.voice` | stable | trusted |
| `unmute` | `grid.voice` | stable | trusted |
| `toggleMute` | `grid.voice` | stable | trusted |
| `setTransmissionBlocked` | — | internal | — |
| `isTransmissionBlocked` | `grid.voice` | stable | trusted |
| `startCall` | `grid.voice` | experimental | trusted |
| `endCall` | `grid.voice` | experimental | trusted |
| `endAllCalls` | `grid.voice` | experimental | trusted |
| `setVolume` | `grid.voice` | stable | trusted |
| `setMasterVolume` | `grid.voice` | stable | trusted |
| `setTransmitMode` | `grid.voice` | experimental | trusted |
| `getTransmitMode` | `grid.voice` | experimental | trusted |
| `setPushToTalkActive` | `grid.voice` | experimental | trusted |
| `isTransmitting` | `grid.voice` | stable | trusted |
| `setInputDevice` | — | internal | — |
| `setOutputDevice` | — | internal | — |
| `isEnabled` | `grid.voice` | stable | trusted |
| `isMuted` | `grid.voice` | stable | trusted |
| `isSpeaking` | `grid.voice` | stable | trusted |
| `getAudioLevel` | `grid.voice` | stable | trusted |
| `getConnectedPeers` | `grid.voice` | stable | trusted |
| `getCallState` | `grid.voice` | stable | trusted |
| `getDiagnostics` | `grid.voice` | stable | trusted |
| `on` | `grid.voice` | stable | trusted |
| `off` | `grid.voice` | stable | trusted |

### `core.files` (49 public methods, 19 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `registerMediaPlaybackEntity` | — | internal | — |
| `unregisterMediaPlaybackEntity` | — | internal | — |
| `getMediaPlaybackRuntime` | `grid.files` | experimental | trusted |
| `spawnFileEntity` | `grid.files` | stable | trusted |
| `storeFile` | `grid.files` | stable | trusted |
| `spawnDirectoryEntity` | `grid.files` | stable | trusted |
| `getFileBlob` | `grid.files` | stable | trusted |
| `ensureBlob` | `grid.files` | stable | trusted |
| `openLocalFile` | — | internal | — |
| `getFileInfo` | `grid.files` | stable | trusted |
| `registerAssetReference` | `grid.files` | stable | trusted |
| `unregisterAssetReference` | `grid.files` | stable | trusted |
| `hasBlobFor` | `grid.files` | stable | trusted |
| `getLocalStorageStatus` | — | internal | — |
| `prepareManifestForCurrentSpace` | — | internal | — |
| `getBlobUrl` | `grid.files` | stable | trusted |
| `removeFile` | — | internal | — |
| `renameFile` | — | internal | — |
| `requestTransfer` | `grid.files` | experimental | trusted |
| `pauseTransfer` | `grid.files` | experimental | trusted |
| `resumeTransfer` | `grid.files` | experimental | trusted |
| `cancelTransfer` | `grid.files` | experimental | trusted |
| `maybeAutoDownload` | — | internal | — |
| `getTransferSnapshot` | `grid.files` | experimental | trusted |
| `getAuthoritativeFileSize` | — | internal | — |
| `getDataUsageSnapshot` | — | internal | — |
| `listCurrentSpaceFiles` | `grid.files` | stable | trusted |
| `listLocalStorageFiles` | — | internal | — |
| `listMissingFiles` | — | internal | — |
| `inspectFileUsage` | — | internal | — |
| `inspectFileDeletion` | — | internal | — |
| `confirmFileDeletion` | — | internal | — |
| `deleteLocalFiles` | — | internal | — |
| `restoreMissingFiles` | — | internal | — |
| `searchMissingFilesOnDesktop` | — | internal | — |
| `searchMissingFilesAtKnownLocations` | — | internal | — |
| `openMissingFileFinder` | — | internal | — |
| `clearOldRemoteData` | — | internal | — |
| `getDownloadCachePolicy` | — | internal | — |
| `getModelPreviewLimitBytes` | — | internal | — |
| `getPreviewLimits` | — | internal | — |
| `setDownloadCachePolicy` | — | internal | — |
| `applyAnimationLoop` | — | internal | — |
| `applyAutoplay` | — | internal | — |
| `applyAnimationSpeed` | — | internal | — |
| `applyPlaybackRate` | — | internal | — |
| `applyBezelVisibility` | — | internal | — |
| `on` | `grid.files` | stable | trusted |
| `off` | `grid.files` | stable | trusted |

### `core.storage` (39 public methods, 9 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `set` | — | internal | — |
| `get` | — | internal | — |
| `remove` | — | internal | — |
| `clear` | — | internal | — |
| `saveFile` | — | internal | — |
| `readFile` | — | internal | — |
| `save` | — | internal | — |
| `load` | — | internal | — |
| `listFiles` | — | internal | — |
| `storeBlob` | `grid.files` | stable | trusted |
| `saveBlob` | `grid.files` | stable | trusted |
| `canReferenceLocalFile` | — | internal | — |
| `referenceBlob` | — | internal | — |
| `releaseLocalFileReference` | — | internal | — |
| `cancelLocalFileReference` | — | internal | — |
| `canSearchMissingFiles` | — | internal | — |
| `canSearchKnownFileLocations` | — | internal | — |
| `startMissingFileSearch` | — | internal | — |
| `startKnownLocationMissingFileSearch` | — | internal | — |
| `getMissingFileSearch` | — | internal | — |
| `cancelMissingFileSearch` | — | internal | — |
| `loadBlob` | `grid.files` | stable | trusted |
| `loadBlobRange` | `grid.files` | experimental | trusted |
| `hasBlob` | `grid.files` | stable | trusted |
| `getBlobStatus` | `grid.files` | experimental | trusted |
| `revalidateBlobReference` | — | internal | — |
| `deleteBlob` | — | internal | — |
| `getBlobUrl` | `grid.files` | stable | trusted |
| `gcBlobs` | — | internal | — |
| `getBlobStats` | `grid.files` | experimental | trusted |
| `getBlobSize` | `grid.files` | experimental | trusted |
| `cleanupBlobs` | — | internal | — |
| `getPartial` | — | internal | — |
| `savePartialChunk` | — | internal | — |
| `finalizePartial` | — | internal | — |
| `deletePartial` | — | internal | — |
| `getUserSettings` | — | internal | — |
| `readUserSettings` | — | internal | — |
| `setUserSetting` | — | internal | — |

### `core.inventory` (40 public methods, 34 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `toggle` | — | internal | — |
| `open` | `grid.inventory` | stable | trusted |
| `openPrefabs` | `grid.inventory` | stable | trusted |
| `openTemplates` | — | internal | — |
| `captureEntities` | `grid.inventory` | stable | trusted |
| `addFile` | `grid.inventory` | stable | trusted |
| `readFiles` | `grid.inventory` | stable | trusted |
| `deleteAvatar` | — | internal | — |
| `placeInWorld` | `grid.inventory` | stable | trusted |
| `getItems` | `grid.inventory` | stable | trusted |
| `search` | `grid.inventory` | stable | trusted |
| `canCaptureEntity` | `grid.inventory` | stable | trusted |
| `supportsGuardedPrefabCapture` | `grid.inventory` | stable | trusted |
| `supportsAuthorizedPrefabCapture` | `grid.inventory` | stable | trusted |
| `supportsGuardedPrefabPlacement` | `grid.inventory` | stable | trusted |
| `createPrefab` | `grid.inventory` | stable | trusted |
| `buildPrefabRecords` | — | internal | — |
| `instantiatePrefab` | `grid.inventory` | stable | trusted |
| `instantiateLinkedPrefab` | `grid.inventory` | experimental | trusted |
| `createPrefabVariant` | `grid.inventory` | experimental | trusted |
| `addNestedPrefab` | `grid.inventory` | experimental | trusted |
| `removeNestedPrefab` | `grid.inventory` | experimental | trusted |
| `rebasePrefabDependency` | — | internal | — |
| `inspectPrefabDependencies` | `grid.inventory` | experimental | trusted |
| `inspectPrefabInstance` | `grid.inventory` | experimental | trusted |
| `capturePrefabOverrides` | `grid.inventory` | experimental | trusted |
| `applyPrefabOverrides` | `grid.inventory` | experimental | trusted |
| `revertPrefabOverrides` | `grid.inventory` | experimental | trusted |
| `unpackPrefabInstance` | `grid.inventory` | experimental | trusted |
| `reconcilePrefabInstance` | — | internal | — |
| `listPrefabs` | `grid.inventory` | stable | trusted |
| `renamePrefab` | `grid.inventory` | stable | trusted |
| `removePrefab` | `grid.inventory` | stable | trusted |
| `canCreatePrefab` | `grid.inventory` | stable | trusted |
| `createObjectTemplate` | `grid.inventory` | stable | trusted |
| `instantiateObjectTemplate` | `grid.inventory` | stable | trusted |
| `listObjectTemplates` | `grid.inventory` | stable | trusted |
| `renameObjectTemplate` | `grid.inventory` | stable | trusted |
| `removeObjectTemplate` | `grid.inventory` | stable | trusted |
| `canCreateObjectTemplate` | `grid.inventory` | stable | trusted |

### `core.assets` (7 public methods, 7 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `load` | `grid.assets` | stable | trusted |
| `get` | `grid.assets` | stable | trusted |
| `acquireModelAsset` | `grid.assets` | stable | trusted |
| `acquireModelAssetNode` | `grid.assets` | experimental | trusted |
| `describeModelAsset` | `grid.assets` | experimental | trusted |
| `planModelUnpack` | `grid.assets` | experimental | trusted |
| `unpackModelObject` | `grid.assets` | experimental | trusted |

### `core.scene` (72 public methods, 33 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `ensureGaussianSplatRenderer` | — | internal | — |
| `getNavigationCamera` | `grid.scene` | stable | trusted |
| `getRenderCamera` | `grid.scene` | stable | trusted |
| `getPerformanceStatus` | `grid.scene` | stable | trusted |
| `setRenderQuality` | — | internal | — |
| `setShadowQuality` | — | internal | — |
| `usesPlacedDomRenderSeam` | — | internal | — |
| `getInteractionCamera` | `grid.scene` | stable | trusted |
| `isFlatlandPresentationActive` | `grid.scene` | stable | trusted |
| `getFlatlandPresentationMatrix` | — | internal | — |
| `suspendFlatlandPresentation` | — | internal | — |
| `resumeFlatlandPresentation` | — | internal | — |
| `refreshFlatlandPresentation` | — | internal | — |
| `getPlacementScaleMultiplier` | — | internal | — |
| `preparePlacementData` | — | internal | — |
| `preparePlacementGraph` | — | internal | — |
| `getPlacementPose` | — | internal | — |
| `getCameraDirector` | `grid.scene` | experimental | trusted |
| `setAuthoredCameraConsent` | — | internal | — |
| `getRenderFeatureManager` | — | internal | — |
| `getRenderFeatureDiagnostics` | `grid.scene` | experimental | trusted |
| `registerShaderAsset` | `grid.scene` | experimental | trusted |
| `getShaderDiagnostics` | `grid.scene` | experimental | trusted |
| `registerPostProcessAsset` | `grid.scene` | experimental | trusted |
| `getPostProcessAssetDiagnostics` | `grid.scene` | experimental | trusted |
| `applyPostProcessStack` | `grid.scene` | experimental | trusted |
| `resetPostProcessStack` | `grid.scene` | experimental | trusted |
| `getPostProcessStackStatus` | `grid.scene` | experimental | trusted |
| `getCameraMode` | `grid.scene` | stable | trusted |
| `getViewMode` | `grid.scene` | stable | trusted |
| `setViewMode` | — | internal | — |
| `toggleFlatlandMode` | — | internal | — |
| `getFlatlandViewHeight` | — | internal | — |
| `setFlatlandViewHeight` | — | internal | — |
| `setCameraMode` | — | internal | — |
| `toggleCameraMode` | — | internal | — |
| `getAvatarOrbitOrigin` | — | internal | — |
| `setAvatarOrbitOriginHeight` | — | internal | — |
| `resetAvatarOrbitOrigin` | — | internal | — |
| `captureAvatarOrbitOrigin` | — | internal | — |
| `getThirdPersonOffsets` | — | internal | — |
| `setThirdPersonPositionOffset` | — | internal | — |
| `setThirdPersonRotationOffset` | — | internal | — |
| `resetThirdPersonOffsets` | — | internal | — |
| `getWalkMode` | `grid.scene` | stable | trusted |
| `setWalkMode` | — | internal | — |
| `toggleWalkMode` | — | internal | — |
| `resetMovement` | — | internal | — |
| `registerWalkCollider` | `grid.scene` | stable | trusted |
| `getWalkColliderRegistryToken` | — | internal | — |
| `updateWalkCollider` | `grid.scene` | stable | trusted |
| `unregisterWalkCollider` | `grid.scene` | stable | trusted |
| `getCameraFov` | `grid.scene` | stable | trusted |
| `renderFrame` | — | internal | — |
| `captureCameraFrame` | `grid.scene` | experimental | trusted |
| `setCameraFov` | — | internal | — |
| `applyCameraEffects` | `grid.scene` | stable | trusted |
| `resetCameraEffects` | `grid.scene` | stable | trusted |
| `getCameraEffectsStatus` | `grid.scene` | stable | trusted |
| `applyLighting` | `grid.scene` | stable | trusted |
| `resetLighting` | `grid.scene` | stable | trusted |
| `renderAtmosphereTexture` | — | internal | — |
| `applyAtmosphere` | `grid.scene` | stable | trusted |
| `resetAtmosphere` | `grid.scene` | stable | trusted |
| `applyBackground` | `grid.scene` | stable | trusted |
| `resetBackground` | `grid.scene` | stable | trusted |
| `getGridFloorBounds` | `grid.scene` | stable | trusted |
| `applyGridAppearance` | — | internal | — |
| `resetGridAppearance` | — | internal | — |
| `getGridFloorMaterial` | — | internal | — |
| `getLocalAvatarOpacity` | — | internal | — |
| `getPlayerPose` | `grid.scene` | stable | trusted |

### `core.physics` (56 public methods, 44 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `getRegistryToken` | `grid.physics` | stable | trusted |
| `registerProxy` | `grid.physics` | stable | trusted |
| `updateProxy` | `grid.physics` | stable | trusted |
| `unregisterProxy` | `grid.physics` | stable | trusted |
| `unregisterProxyOwner` | `grid.physics` | stable | trusted |
| `getProxy` | `grid.physics` | stable | trusted |
| `getNavigationBuildSources` | — | internal | — |
| `getObjectProxyIds` | `grid.physics` | stable | trusted |
| `raycast` | `grid.physics` | stable | trusted |
| `segmentCast` | `grid.physics` | stable | trusted |
| `sphereCast` | `grid.physics` | stable | trusted |
| `capsuleCast` | `grid.physics` | stable | trusted |
| `boxCast` | `grid.physics` | stable | trusted |
| `overlapSphere` | `grid.physics` | stable | trusted |
| `overlapCapsule` | `grid.physics` | stable | trusted |
| `overlapBox` | `grid.physics` | stable | trusted |
| `createBody` | `grid.physics` | stable | trusted |
| `updateBody` | `grid.physics` | stable | trusted |
| `removeBody` | `grid.physics` | stable | trusted |
| `unregisterBodyOwner` | `grid.physics` | stable | trusted |
| `unregisterPhysicsOwner` | `grid.physics` | stable | trusted |
| `getBodyState` | `grid.physics` | stable | trusted |
| `setBodyTransform` | `grid.physics` | stable | trusted |
| `setKinematicTarget` | `grid.physics` | stable | trusted |
| `applyForce` | `grid.physics` | stable | trusted |
| `applyImpulse` | `grid.physics` | stable | trusted |
| `wakeBody` | `grid.physics` | stable | trusted |
| `createJoint` | `grid.physics` | stable | trusted |
| `removeJoint` | `grid.physics` | stable | trusted |
| `drainCollisionEvents` | `grid.physics` | stable | trusted |
| `drainTriggerEvents` | `grid.physics` | stable | trusted |
| `createController` | `grid.physics` | stable | trusted |
| `updateController` | `grid.physics` | stable | trusted |
| `removeController` | `grid.physics` | stable | trusted |
| `unregisterControllerOwner` | `grid.physics` | stable | trusted |
| `moveController` | `grid.physics` | stable | trusted |
| `teleportController` | `grid.physics` | stable | trusted |
| `setControllerVelocity` | `grid.physics` | stable | trusted |
| `getControllerState` | `grid.physics` | stable | trusted |
| `moveCharacter` | `grid.physics` | stable | trusted |
| `getCharacterState` | `grid.physics` | stable | trusted |
| `teleportCharacter` | `grid.physics` | stable | trusted |
| `upsertComponentCollider` | — | internal | — |
| `removeComponentCollider` | — | internal | — |
| `isComponentColliderConsumed` | — | internal | — |
| `upsertComponentBody` | — | internal | — |
| `removeComponentBody` | — | internal | — |
| `upsertComponentController` | — | internal | — |
| `removeComponentController` | — | internal | — |
| `upsertComponentJoint` | — | internal | — |
| `removeComponentJoint` | — | internal | — |
| `isComponentJointRegistered` | — | internal | — |
| `getStats` | `grid.physics` | stable | trusted |
| `getProfilerSnapshot` | `grid.physics` | stable | trusted |
| `serializeConfiguration` | — | internal | — |
| `getLimits` | `grid.physics` | stable | trusted |

### `core.navigation` (26 public methods, 25 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `isEnabled` | `grid.navigation` | stable | trusted |
| `getRegistryToken` | `grid.navigation` | stable | trusted |
| `resolveBuildSources` | — | internal | — |
| `buildMesh` | `grid.navigation` | stable | trusted |
| `removeMesh` | `grid.navigation` | stable | trusted |
| `setMeshDebug` | `grid.navigation` | stable | trusted |
| `getMeshStatus` | `grid.navigation` | stable | trusted |
| `findPath` | `grid.navigation` | stable | trusted |
| `nearestPoint` | `grid.navigation` | stable | trusted |
| `isPathCurrent` | `grid.navigation` | stable | trusted |
| `upsertObstacle` | `grid.navigation` | stable | trusted |
| `removeObstacle` | `grid.navigation` | stable | trusted |
| `upsertAgent` | `grid.navigation` | stable | trusted |
| `removeAgent` | `grid.navigation` | stable | trusted |
| `setAgentDestination` | `grid.navigation` | stable | trusted |
| `getAgentState` | `grid.navigation` | stable | trusted |
| `getAgentPresentationState` | `grid.navigation` | experimental | trusted |
| `applyAuthoritativeAgentSnapshot` | `grid.navigation` | experimental | trusted |
| `upsertSensor` | `grid.navigation` | stable | trusted |
| `removeSensor` | `grid.navigation` | stable | trusted |
| `sense` | `grid.navigation` | stable | trusted |
| `pushPerceptionInput` | `grid.navigation` | experimental | trusted |
| `canRunBehavior` | `grid.navigation` | experimental | trusted |
| `executeBehaviorQuery` | `grid.navigation` | experimental | trusted |
| `registerAuthorityProvider` | `grid.navigation` | experimental | trusted |
| `getDiagnostics` | `grid.navigation` | stable | trusted |

### `core.audio` (13 public methods, 7 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `playGlobal` | `grid.audio` | stable | trusted |
| `playSpatial` | `grid.audio` | stable | trusted |
| `getListener` | `grid.audio` | stable | trusted |
| `registerSource` | `grid.audio` | stable | trusted |
| `applyMixerConfiguration` | — | internal | — |
| `resetMixerConfiguration` | — | internal | — |
| `applyMixerSnapshot` | — | internal | — |
| `getMixerDiagnostics` | — | internal | — |
| `registerEnvironmentZone` | `grid.audio` | stable | trusted |
| `setAccessibilityPolicy` | — | internal | — |
| `isSpatialAudioEnabled` | `grid.audio` | stable | trusted |
| `onSpatialPolicyChanged` | `grid.audio` | stable | trusted |
| `canSelectOutputDevice` | — | internal | — |

### `core.input` (39 public methods, 23 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `getKeys` | `grid.input` | stable | trusted |
| `getMouseDelta` | `grid.input` | stable | trusted |
| `getMoveAxis` | `grid.input` | stable | trusted |
| `getKeyboardMoveAxis` | — | internal | — |
| `getTouchControls` | `grid.input` | stable | trusted |
| `setTouchControls` | — | internal | — |
| `setTouchInteractMode` | — | internal | — |
| `toggleTouchInteractMode` | — | internal | — |
| `bind` | — | internal | — |
| `unbind` | — | internal | — |
| `rebindKey` | — | internal | — |
| `addBinding` | — | internal | — |
| `removeBinding` | — | internal | — |
| `clearAction` | — | internal | — |
| `registerAction` | `grid.input` | stable | trusted |
| `unregisterAction` | `grid.input` | stable | trusted |
| `getActions` | `grid.input` | stable | trusted |
| `isActionUnbound` | `grid.input` | stable | trusted |
| `resetBindings` | — | internal | — |
| `on` | `grid.input` | stable | trusted |
| `off` | `grid.input` | stable | trusted |
| `triggerAction` | `grid.input` | stable | trusted |
| `hasActionListeners` | `grid.input` | stable | trusted |
| `onRelease` | `grid.input` | stable | trusted |
| `offRelease` | `grid.input` | stable | trusted |
| `onSuppressedKeyDown` | — | internal | — |
| `offSuppressedKeyDown` | — | internal | — |
| `getBindings` | `grid.input` | stable | trusted |
| `getDeviceSupport` | `grid.input` | experimental | trusted |
| `getDevices` | `grid.input` | experimental | trusted |
| `getDeviceState` | `grid.input` | experimental | trusted |
| `getDeviceMapping` | — | internal | — |
| `setDeviceMapping` | — | internal | — |
| `resetDeviceMapping` | — | internal | — |
| `onDeviceEvent` | `grid.input` | experimental | trusted |
| `offDeviceEvent` | `grid.input` | experimental | trusted |
| `registerDevice` | `grid.input` | experimental | trusted |
| `onRightClick` | `grid.input` | stable | trusted |
| `offRightClick` | `grid.input` | stable | trusted |

### `core.console` (4 public methods, 3 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `log` | `grid.console` | stable | trusted |
| `registerCommand` | `grid.console` | stable | trusted |
| `unregisterCommand` | `grid.console` | stable | trusted |
| `setupInput` | — | internal | — |

### `core.browser` (2 public methods, 2 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `open` | `grid.browser` | stable | trusted |
| `openShared` | `grid.browser` | stable | trusted |

### `core.desktops` (1 public methods, 1 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `openShare` | `grid.desktops` | stable | trusted |

### `core.webxr` (9 public methods, 8 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `refreshSupport` | — | internal | — |
| `enter` | `grid.xr` | stable | trusted |
| `exit` | `grid.xr` | stable | trusted |
| `toggle` | `grid.xr` | stable | trusted |
| `isSupported` | `grid.xr` | stable | trusted |
| `isPresenting` | `grid.xr` | stable | trusted |
| `getSession` | `grid.xr` | experimental | trusted |
| `getHands` | `grid.xr` | experimental | trusted |
| `getStatus` | `grid.xr` | stable | trusted |

### `core.legacy` (6 public methods, 2 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `registerMigration` | `grid.legacy` | stable | trusted |
| `unregisterMigration` | `grid.legacy` | stable | trusted |
| `listMigrations` | — | internal | — |
| `scan` | — | internal | — |
| `migrate` | — | internal | — |
| `migrateAll` | — | internal | — |

### `core.update` (8 public methods, 3 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `getStatus` | `grid.host` | stable | trusted |
| `check` | — | internal | — |
| `apply` | — | internal | — |
| `getCoreImageStatus` | `grid.host` | stable | trusted |
| `activateCoreImage` | — | internal | — |
| `useBundledCore` | — | internal | — |
| `isAutoCheckEnabled` | `grid.host` | stable | trusted |
| `setAutoCheckEnabled` | — | internal | — |

### `core.feedback` (1 public methods, 0 proposed for the interface)

| Current `api` method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `open` | — | internal | — |

### `ModuleManager` through `grid.modules`

| Current method | Proposed namespace | Status | Tier |
|---|---|---|---|
| `get` | `grid.modules` | stable | trusted |
| `has` | `grid.modules` | stable | trusted |
| `list` | `grid.modules` | stable | trusted |
| `getState` | `grid.modules` | stable | trusted |
| `getInstalled` | `grid.modules` | stable | trusted |
| `getDisabledIds` | `grid.modules` | stable | trusted |
| `getScanResult` | `grid.modules` | stable | trusted |
| `getInstalledSourceScanResult` | `grid.modules` | stable | trusted |
| `checkInstalledOrder` | `grid.modules` | stable | trusted |
| `getSandboxPermissions` | `grid.modules` | stable | trusted |
| `getExecutionStatus` | `grid.modules` | stable | trusted |
| `getExecutionMode` | `grid.modules` | stable | trusted |
| `getSpaceModuleUsage` | `grid.modules` | stable | trusted |
| `hasRelatedData` | `grid.modules` | stable | trusted |
| `on` | `grid.events` | stable | trusted |
| `off` | `grid.events` | stable | trusted |
| `emit` | `grid.events` | stable | trusted |
| `loadModule` | `grid.modules.manage` | stable (management) | trusted |
| `unloadModule` | `grid.modules.manage` | stable (management) | trusted |
| `reloadModule` | `grid.modules.manage` | stable (management) | trusted |
| `setEnabled` | `grid.modules.manage` | stable (management) | trusted |
| `enableInstalled` | `grid.modules.manage` | stable (management) | trusted |
| `enterSafeMode` | `grid.modules.manage` | stable (management) | trusted |
| `setInstalledOrder` | `grid.modules.manage` | stable (management) | trusted |
| `autoSortInstalled` | `grid.modules.manage` | stable (management) | trusted |
| `install` | `grid.modules.manage` | stable (management) | trusted |
| `installFromCode` | `grid.modules.manage` | stable (management) | trusted |
| `uninstall` | `grid.modules.manage` | stable (management) | trusted |
| `clearRelatedData` | `grid.modules.manage` | stable (management) | trusted |
| `loadFromURL` | `grid.modules.manage` | stable (management) | trusted |
| `loadFromCode` | `grid.modules.manage` | stable (management) | trusted |
| `loadOrReloadFromCode` | `grid.modules.manage` | stable (management) | trusted |
| `reloadFromCode` | `grid.modules.manage` | stable (management) | trusted |
| `setSandboxPermissions` | `grid.modules.manage` | stable (management) | trusted |
| `revokeSandboxPermissions` | `grid.modules.manage` | stable (management) | trusted |
| `rescanInstalled` | `grid.modules.manage` | stable (management) | trusted |
| `acquireSpaceModule` | `grid.modules.manage` | stable (management) | trusted |
| `finalizeSpaceModuleJoin` | `grid.modules.manage` | stable (management) | trusted |

### Excluded members of the current facade

| Member | Why it leaves the interface |
|---|---|
| `grid.engine` | Raw Engine. Replaced by `grid.host` readers and `grid.scene` presentation methods. |
| `grid.profileManager` | Vault/session authority. Replaced by `grid.host.profile` (id, display name) and `grid.identity`. |
| `grid.modules.get(id)` returning the module instance | Exposes `windowManager`, `renderer`, `camera`, `manager`, every private field. Returns a descriptor `{ id, version, state, api }` instead. |
| `grid.modules.modules` / `.manifests` / `.loadOrder` / `.hooks` | Raw manager Maps and registry. `grid.modules.list()` and `grid.hooks` cover the legitimate reads. |
| `ctx.manager` | Raw manager reference used by the sandbox host; not module facing. |
| `window.grid` | Debug global for the console. Stays, but is not the interface. |
| `window.THREE` | Replaced by `grid.three` so the dependency is declared rather than ambient. |
