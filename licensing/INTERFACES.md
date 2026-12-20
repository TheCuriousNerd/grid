# Grid Zero module integration examples

These examples show how modules interact with Grid Zero. The
[runtime permissions](PERMISSIONS.md) describe the licensing terms.
Undocumented interfaces can change between versions. Runtime access
controls and user consent still apply.

## In-process modules

- [Loader](../src/core/ModuleManager.js) and [example](../public/modules/hello-grid.js).
  Export a manifest with id, name, version, description, icon, dependencies and
  optional dataLifecycle, plus a default definition with onLoad(grid, ctx),
  onReady, onUpdate, onEnable, onDisable, onSpaceEnter, onSpaceLeave, onUnload
  and onClearData. Include the state returned on reload. For an ordinary external install, use
  a distinct non-core ID. To replace a core module, see
  [Custom core images](#custom-core-images).
- [Scoped context](../src/core/ModuleContext.js). grid.moduleId, grid.ctx,
  ctx.moduleId, previousState, signal, on, off, addDOMListener, setInterval,
  setTimeout, clearTimer, requestAnimationFrame and use. grid.storage and
  ctx.storage support get, set, remove, clear and hasData in the module namespace.
- grid.modules.get, has, on, off and emit for the services below and cooperating
  independent modules. Include entity:spawned, entity:removed, module-owned events
  and data exchanged through those events. [grid.hooks and ctx.hooks](../src/core/HookRegistry.js)
  cover register, run, filter, first and has for entity:spawn and module-owned hooks.
- [core.ui.api](../src/modules/core/ui/index.js) includes registerWindowKind,
  createWindow, registerWidgetKind, getWidget, setWidgetVisible,
  registerSettingsSection, registerHelpPage, openHelpPage, registerModuleAction,
  showNotification, spawnEntityFromData, removeEntity and openGridEditor.
  Include rendering into a supplied DOM container and operating on one's own
  widget through el, x, y, movementLocked, setPosition, snapToCorner and hide.
  To reuse an existing window, read core.ui.windowManager.windows, match one's
  own kind, entityId and ownsEntity, and call activate or toggle3D on that window.
- [core.console.api](../src/modules/core/console/index.js) includes registerCommand and log.
  [core.entities.api](../src/modules/core/entities/index.js) includes registerType,
  get, spawn and remove for module-owned types and objects, plus reading id, type
  and data for ownership checks. For placement, read core.scene.camera.position
  and call camera.getWorldDirection. Three.js has its own terms.
- [core.components.api](../src/modules/core/components/index.js) includes
  registerDefinition and registerBehavior with independent definitions and their
  callbacks. An independent provider can implement equivalent functionality with
  its own identifiers. Check the target version for class and callback changes.

## Isolated modules and server add-ons

- [sandbox-v1](../docs/MODULE_SANDBOX.md) covers the grid-runtime header,
  id, permissions, networkOrigins and the worker's onLoad(api) contract.
  Example calls include permissions.has/list, events.on, ui.open/update,
  ui.form.open/update, widgets.create/update/remove, storage.get/set,
  network.request, files.pick/readText/release, media.select/status/toggle/seek,
  world.create/list/transform/configureComponent/remove. Use only granted capabilities.
- [Add-on host](../server/addons.js) covers addon.json metadata, client.entry,
  server.entry, activation and websocketPath. Export createServerAddon (or default)
  with manifest, slug, addonDir, dataDir, repoDir, isLoopbackAddress,
  isTrustedBrowserOrigin and signal. Return handleUpgrade(request, socket, head)
  and optional close(). A path argument gives no permission to copy Runtime code.

## Custom core images

You can build, share and use a custom `.gridcore` image that replaces
**any or all core modules**. For example, you can write your own interface
under the `core.ui` ID and keep the other Grid modules. The external module
installer reserves `core.*` IDs, so package your replacement with the rest
of the required modules in a [complete core image](../docs/CORE_IMAGES.md).

**What can I distribute?** Under [permission 1](PERMISSIONS.md#1-independent-modules-and-replacements),
you can license an independently written replacement on your own terms,
including commercially without disclosing its source. If you edit Grid’s
existing `core.ui` instead, those edits remain covered by the GPL. When
distributing an image, meet the [source obligations](PERMISSIONS.md#covered-source)
for the covered runtime and your changes to it. If you ship the replacement
separately, check the [module credit requirement](PERMISSIONS.md#credit-for-separately-distributed-modules).
For a standalone application, see [permission 2](PERMISSIONS.md#2-standalone-applications).

**How can I run it?** The official app normally requires a signature from
a trusted key. To try an unsigned image you built or reviewed, enable
[Developer Mode](../docs/CORE_IMAGES.md#signing-and-developer-mode) on the
host, install the image, activate it and reload. Compatibility and integrity
checks still apply. You don’t need a Grid Zero signing key to use this path.

Changing the loader, verifier or Electron host requires a full application
build. An independently written replacement can still qualify under
permission 1 even if it needs a modified loader.

## Compatibility and support

When reporting a problem, identify the Grid version and custom modules and
try to reproduce it on the reference build. Direct implementation access,
including private object traversal and runtime overrides, can break on upgrade.
The examples above describe integration points, without promising support
for third-party software.
