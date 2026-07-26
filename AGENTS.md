# AGENTS.md - Grid Development Guide

## What Grid Is

Grid is a local-first spatial computing environment. The renderer is a Three.js world in which users place and manipulate entities, files, media, models, and managed DOM windows. It runs in a browser or Electron and synchronizes local spaces over WebSocket and a LAN server mesh.

The repository is native ES modules (`"type": "module"`). The main runtime stack is Node.js 22.13+, npm 9+, Three.js 0.160, Electron 43 (Chromium 150, bundled Node 24), Vite 5, Express 5, `ws`, and `pdfjs-dist` 6. The Node floor comes from `pdfjs-dist` 6's own `engines` (`>=22.13.0 || >=24`), not from Grid's own code.

Electron 43 is deliberate rather than incidental: Electron supports only its three
newest majors, and 43 is the newest. It is also the last major that publishes
Windows 32-bit binaries — Electron 44 removes `ia32`, so `build:win` must lose its
32-bit target before that bump. Electron 43 requires macOS 12 or later.

Several properties of the browser panel are empirical findings about Electron
rather than documented contracts, and every one must be re-measured on each
Electron bump (all were verified on 43):

- The `webPreferences.partition` rewrite inside `will-attach-webview` binds a
  guest to the rewritten session.
- Electron's own webview implementation calls `attachShadow` in the main world —
  the only reason `src/core/guestIsolation.js` exists.
- A guest's HTML full screen promotes Electron's internal `<iframe>` into the
  embedder document's top layer at the viewport box, and **nothing contains it**:
  transform, will-change, `contain:layout`, `contain:layout paint`,
  `contain:strict`, filter, perspective and backdrop-filter on an ancestor were
  all measured escaping to the viewport, and author `!important` loses to the UA
  rule. `document.exitFullscreen()` in the embedder also ends the guest's full
  screen, so the embedder cannot opt out while the guest stays in. This is why
  `electron/browser-fullscreen.js` answers the Fullscreen API inside the guest
  instead, and why the panel — not Chromium — decides what full screen fills.
- `Page.addScriptToEvaluateOnNewDocument` over a guest's own debugger reaches
  every frame (top document, same-origin subframe and `about:blank` subframe all
  ran it once), while `session.registerPreloadScript({type:'frame'})` reached
  only the top document without `nodeIntegrationInSubFrames`. Video players live
  in subframes, so that difference chooses the injection mechanism.
  `webContents.debugger.attach()` also works while `--remote-debugging-port` is
  in use.
- Hiding a tab's host div with `display:none` keeps its guest alive with no
  re-attach: the document keeps its identity, timers keep running and
  requestAnimationFrame pauses. That is what makes a panel's background tabs
  cheap and is why they are mounted guests rather than saved URLs. The same
  property is why B hides a browser panel (`minimize`, which sets `hidden` on the
  window element) instead of closing it — closing destroys the element, and a
  guest belongs to its element.
- User activation is PER FRAME, and a video player usually sits in a subframe. A
  full screen that propagates up from the clicked frame therefore looks
  gesture-less to the top frame, which is why the panel's watcher reports from
  every frame rather than only the top one. Entering a real full screen also
  CONSUMES the activation, so the native `<video controls>` path always arrives
  with none left and Chromium's own grant stands in for it.
- A window cannot be dragged from inside its own body once a guest is in it. A
  press on an overlay of the panel's own IS delivered — the handler runs — and then
  every move goes to the guest, so the window never follows: true for mouse and
  pointer events, with and without `setPointerCapture`, and whether or not the
  overlay overlaps the guest. What decides it is CLEARANCE from the guest: pressing
  6px above its top edge loses the drag, 9px keeps it, and the window's own title
  bar sits 16px clear. So a full-screen page is inset below the title bar rather
  than covering it, and `beginWindowDrag` in WindowManager stays reachable only
  from the header.
- A guest cannot survive its element MOVING in the DOM, and the state-preserving
  move does not help: re-measured on Chromium 150 with both `appendChild` and
  `Element.prototype.moveBefore`, a fresh guest attached and the document was new
  (identity changed, scroll lost) in both cases. So placing a panel in the world
  or retracting it reloads the page — exactly one load per transition, measured —
  and that is a limit rather than a bug to fix. Scroll position is reported from
  the isolated world and restored after the reload, which is the part of "where I
  was" that can be recovered.

## Sources of Truth

- Read the implementation before assuming an older guide is current.
- `docs/HOT_RELOAD.md` documents the module behavior that is implemented today.
- `docs/MODULE_SYSTEM.md` is the larger module specification and contains aspirational behavior as well as implemented behavior.
- `docs/PERMISSIONS.md` and `docs/EXTENSION_API.md` now separate current runtime
  behavior from the larger historical design. Do not treat their planned
  capability catalog or historical multi-backend `grid.*` facades as
  implemented APIs. The current scoped `grid.storage` module-data namespace is
  the documented exception.
- Do not commit `grid_data/`; it contains per-install identities, spaces, permissions, and blobs.

## Commands

```bash
npm install             # Install dependencies

npm run dev             # Vite renderer only, http://localhost:5173
npm run server          # Express/WebSocket/P2P server, starts at port 312
npm run dev:full        # Server + Vite; normal browser development mode
npm run serve:remote    # Build + serve renderer/API/WS on one proxy-ready origin
npm run electron        # Vite + Electron + embedded server; renderer HMR enabled
npm run mvp             # Electron with DEV_LOCAL_DATA=true (repo-local grid_data)

npm run smoke:test      # Deterministic server/WebSocket smoke suite
npm run test:console    # Console manager lifecycle
npm run test:minimap    # Minimap and Space Map
npm run test:widgets    # Widget manager and FPS widget
npm run test:windows    # Managed windows
npm run test:help       # Help registry, module pages, and wiki navigation
npm run test:objects    # Objects menu/world editing paths
npm run test:files      # File manager
npm run test:storage    # Large files, Electron references, blob GC
npm run test:spaces     # World saves, space persistence, layer access policies
npm run test:components # Component/logic/visual/VFX/model suites
npm run test:replication # Component authority, transport, reconnect, prediction
npm run test:cinematics # Camera director, animation clips/bindings, timelines
npm run test:rendering # Audio mixer, rendering/VFX, shader assets, World UI
npm run test:physics    # Spatial queries, fixed physics, controllers, component adapters
npm run test:navigation # Navigation mesh, agents, perception, behavior trees
npm run test:input      # Input controller
npm run test:voice      # Voice transmission modes, devices, and levels
npm run test:profiles   # Profile vault and signed chat
npm run test:prefabs    # Prefabs and legacy Object Template compatibility
npm run test:templates  # Compatibility alias for existing automation
npm run test:modules    # Source module loading, reload rollback, hash pins
npm run test:addons     # Self-contained server add-on discovery and routing
npm run test:inventory  # Inventory, module chips, Cyberdeck surfaces
npm run test:browser    # Browsed-content policy: guest URLs, sessions, panels, menus
npm run test:code-ide   # Code IDE add-on
npm run build           # Browser bundle in dist/, including PDF runtime assets
npm run preview         # Preview dist/; run the backend separately for full features
npm run build:mac       # macOS package in dist-electron/
npm run build:win       # Windows portable builds (x64 + 32-bit) in dist-electron/
npm run build:all       # macOS, then Windows
```

There is no lint script or single catch-all test command. Run the focused script
for the changed surface plus `npm run build` and/or `npm run smoke:test` as the
verification matrix requires, then exercise affected UI in the browser or
Electron. Some tests are not wired into a package script; inspect
`test/*.test.mjs` for adjacent coverage. `npm run mvp` uses the packaged/static
HTTP path, so keep `dist/` current with `npm run build` when testing that mode.

## Runtime Topology and Data

- `src/main.js` creates `Engine` on `DOMContentLoaded` and exposes it as `window.grid` for devtools and automation.
- `src/core/Engine.js` loads core modules in dependency order, loads installed external modules, restores the startup space, and starts the update loop.
- Browser development normally uses Vite on 5173 and `server/server.js` on 312.
- Electron starts the backend itself. Development loads Vite over HTTP; the packaged/static path serves `dist/` from the backend and loads `http://localhost:<port>/index.html`.
- Electron keeps `sandbox: true`, `contextIsolation: true`, and
  `nodeIntegration: false`. The preload bridge grants narrow, user-initiated
  local-file-reference authority; do not expose raw filesystem paths or widen
  the renderer's Node access.
- Do not change the packaged app back to `file://`. Workers, blob workers, and the PDF WASM/font assets require an HTTP origin.
- The backend tries port 312 and increments if it is occupied. Electron passes the selected port in `?serverPort=`.
- Query parameters support local multi-client testing: `profile`, `serverHost`, `serverPort`, and `serverProtocol=ws|wss`. `profile` isolates localStorage identity/preferences on one browser origin.
- Boot parameters decide how a window starts: `guest=1` opens the guest profile without showing the picker, and `discoverable=1|0` sets how that session connects. Electron maps `--guest` and `--discoverable[=on|off]`/`--hidden` onto them (`electron/launch-flags.js` → `src/core/launchOptions.js`), spends them on the first window, and leaving a session strips both. An unreadable value is ignored on both sides rather than guessed. See `docs/PROFILES.md`.
- The launch profile picker reads public descriptors and password-encrypted identity vaults from the backend data directory. Profile-scoped browser preferences use namespaced localStorage; spaces, settings, signed message history, machine identity, and content-addressed blobs live under the backend data directory. See `docs/PROFILES.md`.
- `DEV_LOCAL_DATA=true` places Electron data in this repository's `grid_data/`; production Electron uses its application data directory.
- `GRID_DISABLE_P2P=true` disables the server mesh. `GRID_P2P_NO_UDP=true` keeps a mesh test from using LAN discovery.
- `GRID_TRUSTED_ORIGINS` is a comma-separated allowlist of extra browser origins that may act as a renderer, empty by default. See "Remote access" below before adding one.

## Repository Map

```text
src/
├── main.js                         Browser entry; exposes window.grid
├── profiles/                       Pre-engine profile picker and encrypted identity vaults
├── core/
│   ├── Engine.js                   Module load order, HMR boundary, update loop
│   ├── ModuleManager.js            Lifecycle, event bus, dependency checks
│   ├── ModuleContext.js            Tracked cleanup and scoped module facade
│   ├── HookRegistry.js             Priority hooks with owner cleanup
│   ├── ModuleLoader.js             Fresh URL/source imports for external modules
│   ├── launchOptions.js            Guest/discoverability boot parameters read before the gate
│   └── semver.js                   Manifest dependency range matching
└── modules/core/
    ├── storage/                    localStorage + server files/blob store
    ├── crypto/                     ECDSA identity/signing
    ├── users/                      Profile, friends, blocking
    ├── input/                      Rebindable keyboard/mouse actions
    ├── scene/                      Three.js scene, cameras, renderers
    ├── audio/                      Shared listener and global/spatial audio
    ├── assets/                     Asset loading/cache
    ├── ui/                         Managed windows and world interactions
    ├── network/                    WebSocket client, room chat, diagnostics
    ├── chat/                       Direct messages
    ├── permissions/                Layer capabilities and enforcement
    ├── entities/                   Entity registry and base/default entities
    ├── spaces/                     Personal layers, plaza, parties, persistence
    ├── presence/                   Avatars and colocated presence
    ├── files/                      File entities, blobs, transfer, media controls
    ├── components/                 Object/space component registry and runtime
    ├── physics/                    Spatial queries, fixed-step bodies, controllers
    ├── navigation/                 Nav data/queries, agents, perception, behavior trees
    ├── inventory/                  Per-user file/folder stash window, world drag in/out
    ├── browser/                    Placeable web panels, desktop browser windows
    ├── voice/                      WebRTC voice, VAD, spatial audio
    └── console/                    In-world console and module commands

electron/main.js                    Electron process and embedded HTTP server
server/server.js                    Express storage/static API + WebSocket router
server/addons.js                    Generic lazy server-addon discovery and WS routing
server/p2p.js                       UDP discovery and inter-server mesh
vite.config.js                      Build config and PDF runtime asset copying
public/modules/hello-grid.js        Working external-module example
public/modules/*/addon.json         Optional self-contained client/server add-on manifests
scripts/smoke-test.mjs              Server/network smoke checks
test/                               Focused Node test suites
docs/                               Architecture and feature documentation
```

High-change UI files deserve special attention:

- `ui/WindowManager.js`: desktop windows, CSS3D placement, rebuild-by-kind, scrolling, resize.
- `ui/WorldInteractions.js`: selection, transforms, undo/redo, context actions, file viewers.
- `ui/UndoHistory.js`: 100-entry command stack for world edits.
- `files/entities/FileEntity.js`: file visualization, model loading, media playback.
- `files/MediaControls.js`: 3D play/pause/scrub UI.

## Module System and Hot Reload

Core load order is defined explicitly in `Engine.js`: foundation (`storage`,
`crypto`, `console`, `users`, `input`), rendering (`scene`, `audio`, `assets`,
`ui`), collaboration (`network`, `chat`, `permissions`, `entities`, `spaces`,
`presence`), creator/content systems (`files`, `components`, `physics`,
`navigation`, `inventory`, `browser`), voice, then installed external modules.
Do not reorder it casually. `browser` sits last in the creator/content group
because it registers a window kind and a console command, and its placed-panel
owner gate reads `core.users`.

`core.browser` was `ext.web-browser`, an installable external module, until the
browser-panel follow-up work. Two compatibility obligations came with the move
and must not be dropped: it also registers the old `ext.web-browser:browser`
window kind, because placed panels record their kind and nothing rewrites those
records; and at load it uninstalls a leftover `ext.web-browser` record, because
both modules would otherwise claim the same window kind and the same `browse`
command and the registries refuse the second owner rather than choosing.

Supported lifecycle hooks are:

- `onLoad(grid, ctx)`
- `onReady(grid)`
- `onUpdate(deltaTime)`
- `onUnload(grid, { reloading })`
- `onEnable(grid)` / `onDisable(grid)`
- `onSpaceEnter(space)` / `onSpaceLeave(space)`

The `grid` supplied to a module is scoped. `grid.modules.on()` registrations are owned by that module; `grid.hooks` is owner-scoped; `grid.moduleId` identifies the owner. `window.grid` remains the raw engine.
`grid.storage` is a profile-local namespace owned by `grid.moduleId`; reload,
disable, unload, uninstall, and reinstall preserve it until the user explicitly
clears the module's related data.

### Hot-reload rules

Every new or changed module must survive its own reload and reloads of its dependencies:

1. Register bus listeners through `grid.modules.on`, DOM listeners through `ctx.addDOMListener`, timers/RAF through `ctx`, hooks through `ctx.hooks`, and cleanup functions through `ctx.use`.
2. Foreign emitters such as `network.api.on`, `users.api.on`, or manager-owned emitters are not context tracked. Store handler references and remove them with `off()` during teardown.
3. Do not cache another module instance or API in a long-lived field/closure. Resolve it live with `this.grid.modules.get(id)` or a getter, because the dependency may hot-swap.
4. Make `onLoad` re-runnable. Runtime reload may reuse the definition object; Vite HMR may supply a fresh one.
5. For reloads, return live state from `onUnload(..., { reloading: true })` and restore it from `ctx.previousState`. For a real unload, destroy resources and world objects.
6. Guard asynchronous work with `ctx.signal` or a destroyed flag so a dead instance cannot mutate the replacement.
7. Shared registries must tag registrations by owner, purge unloaded owners,
   and carry foreign registrations across their own reload. Entity types,
   component/behavior definitions, commands, keybindings, network listeners,
   window kinds, widget kinds, and Help pages already use this pattern.
8. Never make an irreversible global patch. Store and restore the original value on unload.
9. Put module-owned profile data in `grid.storage`, not an unscoped
   `core.storage` key. Uninstall must not erase it. Modules with additional
   server-side state declare `dataLifecycle: true` and implement
   `onClearData(grid)` for the explicit Cyberdeck factory-reset path.

The manager serializes lifecycle work at frame boundaries, rolls back failed reloads, validates manifest dependencies, and disables a module after five consecutive `onUpdate` failures. Lifecycle events include `module:loaded`, `module:before-unload`, `module:unloaded`, `module:reloaded`, `module:enabled`, `module:disabled`, `module:error`, and `modules:ready`.

Disables persist (storage key `disabledModules`): a disabled external is skipped at boot without being evaluated, a disabled core module loads then pauses, and essential modules (`core.storage`, `core.crypto`, `core.console`, `core.users`, `core.input`, `core.scene`, `core.ui`) can only be paused for the session. External load order is user-controllable (Cyberdeck drag/keyboard reorder, `setInstalledOrder`) and auto-sorted against manifest `dependencies`/`loadAfter`, and safe mode — the Cyberdeck button, `mod safemode`, or the session-only `?safeMode=1` boot parameter — recovers a core-only state. See `docs/HOT_RELOAD.md`.

Core hook points currently include the `module:load` filter and `entity:spawn` filter. Hooks can transform a value or veto with `null`.

Use the in-game console (backquote) to test lifecycle behavior:

```text
mod list
mod install /modules/hello-grid.js
mod reload core.ui
mod disable core.presence
mod enable core.presence
mod unload ext.hello-grid
mod safemode
```

Before shipping module changes, reload the changed module twice and reload `core.network`, `core.ui`, `core.scene`, and `core.entities`. Look for duplicated DOM, handlers, commands, entities, and stale references. Then confirm disable/enable and a real unload clean up correctly.

## Entities, Editing, and Persistence

`Entity` is the base world object and owns position, Euler rotation, scale, `data`, a Three.js object, optional name tag, update behavior, and cleanup. Registered types currently include:

- `core:cube`, `core:sphere`, `core:pyramid`, `core:cylinder`, `core:plane`,
  `core:capsule`, `core:torus`, `core:window`
- `core:avatar`
- `core:file`, `core:directory`

Register types with an owner and preserve the unregister disposer:

```javascript
const entities = grid.modules.get('core.entities');
ctx.use(entities.api.registerType('example:thing', ThingEntity, {
  owner: grid.moduleId
}));
```

`entities.api.spawn(type, data)` runs the `entity:spawn` hook, stamps an owner when missing, awaits `onCreate`, tags existing meshes for raycasting, adds the object to the scene, and emits `entity:spawned`.

Important entity rules:

- If a subclass adds meshes asynchronously after `spawn()` completes, tag the added meshes with `userData.entityId`; otherwise they will not be picked.
- Dispose geometry, materials, textures, media nodes, controls, and event listeners in `onDestroy`.
- Keep `entity.data` serializable. Space persistence and network sync use entity snapshots.
- Route user-visible world mutations through `WorldInteractions`/`UndoHistory` when possible. History closures must re-resolve entities by id so delete/respawn sequences remain undoable.
- Transform and property changes must persist/sync at the same commit boundary as the existing move, rotate, scale, rename, duplicate, and delete paths.

## Managed Windows and UI

Use `core.ui.api.createWindow()` rather than inventing a new floating panel. A managed window has standard chrome, focus, drag, resize, scrolling, and a control that places it in 3D as a `core:window` entity.

Any window that can be placed or restored must register a stable kind:

```javascript
windowManager.registerKind('example-panel', (params) => ({
  title: 'Example',
  content: buildFreshContent(params),
  width: 420,
  height: 520,
  resizable: true
}));

ui.api.createWindow({
  kind: 'example-panel',
  params: { recordId },
  ...buildOptions({ recordId })
});
```

`kind` and serializable `params` are stored on the anchor entity so the view can be reconstructed after persistence, sync, or a UI hot reload. Builders must create fresh DOM and tolerate referenced entities/modules not being ready yet. Unknown kinds remain placeholder panels.

Preserve these CSS3D invariants introduced with the in-space viewer work:

- The window's flex layout belongs in the `.grid-window` stylesheet class. Three's CSS3DRenderer writes `element.style.display`; an inline `display:flex` will be erased during placement and content will clip.
- The frame keeps `overflow:hidden`; the body uses `flex:1`, `min-height:0`, and `overflow:auto` so resized content scrolls.
- Placed-window wheel input is intercepted in capture phase and re-hit-tested by `WindowManager`. Do not let world zoom/drag handlers consume a wheel aimed at window content.
- Keep the native resize handle usable for placed windows and verify both desktop and 3D forms.
- Store UI listener functions and implement `destroy()`; core UI destroys components in reverse creation order during hot reload.

`WorldInteractions` owns object selection, box selection, move/rotate/free-transform, snapping, copy/paste transforms, align/distribute, duplicate, undo/redo, properties, context menus, and file opening. Extend the existing interaction state machines instead of adding competing global input handlers.

The Help window is a registry-backed manual. External modules register stable,
owner-namespaced pages with `core.ui.api.registerHelpPage(page, {
owner: grid.moduleId })`, pass the disposer to `ctx.use()`, and link between
pages with `#help/<page-id>` — built-in pages and other modules' pages alike.
Page builders receive a narrow navigation/view context rather than core.ui's
scoped grid and must return fresh DOM. Foreign pages survive a core.ui reload,
disappear on owner unload, and may remain in a Help tab history as an
unavailable page until their module returns. A module with listed pages also
gets a 📖 button on its Cyberdeck → Modules row.

Help claims every link a page renders (`HelpMenu._helpLinkTarget`): `#help/<id>`
navigates the manual, a bare `#section` scrolls inside the page being read, and
http/https/mailto go through the shared outbound policy in
`ui/OutboundLinks.js` — the same one previewed Markdown uses. Anything else is
refused. Never let page markup reach the document's own navigation: the Electron
main window installs no window-open handler, so an unclaimed `target="_blank"`
spawns an unmanaged BrowserWindow and an unclaimed href replaces Grid itself.

User settings live in the Cyberdeck, not the Escape menu. The deck's Settings
tab (`ui/SettingsView.js`) holds three sub-tabs — General (the keybind editor
plus controls, visual effects, selection colors, placement, inventory, object
deletion, and the startup space), Widgets, and Module Settings — and the
selected sub-tab round-trips through the window's `settingsTab` param like
`dataTab` does. Modules contribute their own section with
`core.ui.api.registerSettingsSection(section, { owner: grid.moduleId })`, which
follows the same owner/disposer/hot-reload contract as the Help registry and
stores no values of its own. The Escape menu (`ui/MainMenu.js`) owns only the
profile session panel; add settings to the deck rather than growing it back.
The one setting that cannot live there is startup discoverability: it has to be
decided before a session exists, so the profile picker's switch and
`--discoverable` write it directly (see `docs/PROFILES.md`).

## Files, Media, Models, and PDF

File entities synchronize metadata manifests; bytes are keyed by SHA-256, stored locally, transferred in chunks, verified, and re-seeded by downloaders. Never embed large file bytes in entity snapshots.

Joining a space is expected to bring its content with it, and every downloader
is also a seed. These rules hold together and should not be relaxed one at a
time:

- The default data policy auto-downloads remote files (`autoDownload: 'always'`),
  bounded by `remoteCacheCapBytes` and `cleanupAfterDays`. Remote placeholders
  stay visible either way; Cyberdeck → Data still offers Never/Small.
- A download asks candidates in likelihood order — the recorded uploader, the
  host of the space being visited, then peers `core.presence` reports as
  colocated — capped at `MAX_PROVIDER_CANDIDATES`. One aggregate download opens
  up to `MAX_ACTIVE_SWARM_PROVIDERS` authenticated provider sessions (and never
  more sessions than chunks), assigns a different missing chunk to every ready
  peer, and keeps only one chunk in flight per peer. A decline, timeout, or send
  failure retires that session and reassigns its chunk without failing healthy
  sessions. Every session writes through the aggregate's one durable partial
  token, so pause/cancel/finalize still owns exactly one hash-level lifecycle.
  Only peers with a **complete verified blob** seed today; uploading a partial
  download would require independently verifiable piece hashes and a partial
  read API. A provider the user has **blocked** ends the request outright: a
  stand-in must never route around a block, so every in-flight check tests the
  recorded uploader, the peer actually sending, and completed contributors
  (`_transferIsBlocked`). Recheck it after each await that precedes publishing
  bytes — the durable chunk write and the finalize step both have one.
- An offline provider — or one that answers "try again shortly" — is parked in
  `_providerWaits` and retried rather than failing permanently. Waits remember
  the recorded uploader separately from the peers left to try, survive a
  `core.files` reload, hold until the bytes actually arrive (a signed request
  is not proof of delivery), and give up after `MAX_PROVIDER_WAIT_ATTEMPTS`
  until a roster change makes them interesting again. The retry sweep starts no
  more than `MAX_CONCURRENT_AUTO_DOWNLOADS` at a time and is re-driven whenever
  a transfer ends: a provider serves only `MAX_ACTIVE_UPLOADS_PER_PEER` at
  once, so a host reconnecting to a room full of parked downloads must drain
  them, not stampede and collect "upload limit reached" for most of the room.
  The auto-download drain and the parked-wait sweep share one
  `_activeTransferCount()`, which scans `transfersByHash` rather than
  `transfers`: a request reserves its hash as `starting` and only registers
  after awaiting storage and admission, so two drains reading `transfers`
  would each admit one more and overshoot the limit together. A `starting`
  reservation is also what `destroy()` must retire and `onUnload` must carry —
  `updateVisualState` writes into `entity.data`, which outlives the module, so
  an abandoned reservation otherwise leaves a file showing progress forever.
- On the provider side there are two ways to be allowed to serve a hash, and
  both exclude `assetReference` manifests — component and module JSON is
  collaborator editable, so those still need the manifest owner's signed,
  space-bound capability:
  - **Owner of the layer.** Any non-`assetReference` hash present in a personal
    layer you own goes to a requester who passed `canUserVisitLayer`. They
    already receive that layer's whole snapshot on entry, so this widens the
    route, not the audience.
  - **Re-seeding (`_mayReseedInSpace`).** A peer holding the bytes may serve
    them when the requested binding is the space it is *currently* in, the
    requester is colocated per `core.presence`
    (`isColocated(key, { requireActivity: true })` — an unplaceable peer counts
    as absent), and the hash is live content of that space. Deliberate
    consequence: an owner can no longer withdraw bytes from a peer still in the
    room, which is inherent to re-seeding.

  Plaza content re-seeds under the same rule; forging a *manifest* to claim
  ownership of someone's hash remains strictly owner-signed.

`FileEntity` supports images, video, audio, documents, code/text, archives, and GLB/GLTF/OBJ/STL/PLY/FBX models. Model parsing is asynchronous, so keep the placeholder and failure fallback valid. Media elements are lazy, and spatial audio uses the listener exposed by `core.audio`.

Text, JSON, and PDF files open in managed `file-viewer` windows through `WorldInteractions`. Images have an in-space visibility toggle; audio/video normally play on their entity with `MediaControls`.

PDF/Electron constraints are deliberate:

- Use `pdfjs-dist/legacy/build/*`, and keep using it after the Electron 43 bump.
  Two separate floors are in play and it is worth being precise, because a
  vaguer version of this rule was previously misread as describing a violation:
  - `pdfjs-dist` 6's **modern** build ships untranspiled and unpolyfilled
    (`SKIP_BABEL`), so its real floor is roughly Chrome 147 — `Math.sumPrecise`,
    `Map.prototype.getOrInsertComputed`, `Uint8Array.fromBase64`, `Promise.try`.
    Below that, `getDocument()` **hangs instead of rejecting**, which is why the
    watchdog in `WorldInteractions._loadPdfDocument` is load-bearing.
  - The **legacy** build's own declared floor is Chrome >= 125 (pdf.js
    `ENV_TARGETS`); it adds core-js polyfills but does not transpile syntax.
  Chromium 150 clears both, so the modern build would now technically run in
  Electron — but Grid also runs in whatever browser the user has, and that
  build has no polyfills at all. The legacy pin is what keeps the browser path
  working, so it is not an Electron-version workaround and does not expire with
  one. Gate any future switch on the *runtime's* Chrome version, never on
  "we upgraded Electron".
- One latent consequence of the old Chromium 120 pairing is now fixed by the
  bump: `getTextContent()` needs `ReadableStream` async iteration (Chrome 124)
  and threw below it. Grid never called it, so PDF text selection/search was
  quietly unavailable; on Chromium 150 it works.
- Importing the legacy build installs core-js polyfills onto the renderer's
  globals (`Promise.try`, `URL.parse`, `Set.prototype.union`, …). Since pdf.js
  is dynamically imported only when a PDF opens, nothing outside the PDF path
  may rely on those globals — they appear only after a user opens a PDF.
- Keep PDF.js dynamically imported so it does not enter the initial renderer bundle.
- `vite.config.js` copies `cmaps`, `standard_fonts`, `wasm`, and `iccs` to `dist/pdfjs/`. Preserve those URLs or scanned/print PDF images may silently disappear.
- The production app must stay on HTTP, not `file://`, so workers and runtime assets load.
- Keep `plugins: true` in Electron while the browser PDF iframe remains the watchdog fallback.
- Test real PDFs containing images, not only generated text PDFs; verify open, scroll, resize, place in 3D, close/reopen cache, and fallback behavior.

## Storage and Network Server

The Express backend and WebSocket router share one HTTP server. When a static directory is supplied, it also serves the built renderer.

Storage routes:

- `POST /api/storage/save`
- `GET /api/storage/load/:filename`
- `GET /api/storage/list`
- `POST /api/storage/blob/:hash`
- `GET`/`HEAD /api/storage/blob/:hash`
- `POST /api/storage/blobs/gc`

Blob hashes are lowercase SHA-256 and uploads are verified. Serve blobs relative to `BLOB_DIR`; absolute `sendFile` paths can fail when a checkout lives under a dotted directory.

WebSocket clients identify before joining the roster. Broadcasts skip unidentified, hidden, and P2P sockets. P2P sockets are tagged `isP2P` and must never re-enter client fan-out, or servers create a broadcast storm. Mesh messages use deduplication, and recent-connection persistence is debounced. Preserve those boundaries when adding message types.

`startServer(preferredPort, dataDir, staticDir)` resolves to `{ server, port, wss,
getP2P, createFileReferenceToken }`; tests should close upgraded WebSocket/P2P
resources as well as the HTTP server when they create them.

### Remote access

`server.listen(port)` binds every interface, so the port is open on the LAN. Four
guards keep Grid loopback-only anyway, and they split into two kinds:

- **Address** — `isLoopbackAddress` gates the storage API and the renderer
  WebSocket upgrade. A LAN or public client fails here and cannot forge its way
  past it.
- **Name** — `isTrustedBrowserOrigin` (CORS and the WebSocket `Origin`) and
  `isLoopbackHostHeader` (the bundle, and DNS-rebinding defense) check what the
  request calls this machine.

`GRID_TRUSTED_ORIGINS` relaxes the **name** guards only. That is what makes it
safe: a reverse proxy such as `tailscale serve` terminates remotely and dials
this server over loopback, so it passes the address guards on its own merit and
needs only its name trusted. A direct LAN client still fails, including one that
forges the allowlisted `Host`. Never relax the address guards to reach a client.
No-Origin renderer WebSockets are reserved for direct loopback tools; proxy
requests need the allowlisted browser `Origin`, even if a proxy rewrites `Host`.

`npm run server` is backend-only and does not serve the renderer. Use the
dedicated built/static path behind the proxy:

```bash
# The URL must be the exact private HTTPS origin the phone will open.
GRID_TRUSTED_ORIGINS="https://my-mac.tailnet.ts.net" \
GRID_PORT=312 \
npm run serve:remote

# In another terminal, keep the private proxy in the foreground.
tailscale serve 312
```

`serve:remote` builds `dist/`, then serves the renderer, storage API, and
renderer WebSocket from the same Grid process. It fails rather than incrementing
to another port when `GRID_PORT` is occupied, because a proxy left on the old
port could otherwise reach the wrong process. By default it uses this checkout's
`grid_data/`; set `GRID_DATA_DIR` to an explicit directory when that is not the
intended data set. The data-directory lock prevents sharing one directory with
another running Grid server or Electron instance.

Stop the foreground Serve command with Ctrl+C when Grid stops. Do not casually
add `--bg`: that configuration persists across reboot and Tailscale restarts
until it is explicitly disabled, and could later expose an unrelated process
that reuses the backend port.

The reverse proxy must preserve `Host`, support WebSocket upgrades, connect to
Grid over loopback, and publish a private HTTPS origin. Extra trusted origins
must be `https://`; plaintext entries are ignored.

The proxy's access policy is the remote authorization boundary.
`GRID_TRUSTED_ORIGINS` is an origin allowlist, not a user login or secret, and a
Grid profile password encrypts only that profile's local identity vault—not
worlds, messages, preferences, cached metadata, or file bytes. Restrict the
proxy to the intended tailnet users with ACLs. Do not use Tailscale Funnel, a
public ingress, or another generally reachable proxy until Grid has a separate
application-level remote authentication layer.

Two client-side requirements come with it, both already handled:

- `crypto.subtle` is used on the boot path (profile vaults), so a remote origin
  must be a secure context. Plain `http://<lan-ip>` can never work; HTTPS or a
  loopback origin can.
- `src/core/serverEndpoint.js` resolves the API base. A proxied origin fronts
  both the bundle and `/api`, so it uses same-origin URLs; loopback names the
  server port because Vite dev serves the page from a different one.

## Default Controls

Bindings are user-rebindable; register actions through `core.input` rather than raw keydown handlers.

- W/A/S/D: move; Space: up; Z: down; Left Shift: sprint
- Q/E: rotate; right-drag: look
- Escape: profile menu/cancel active interaction; profile switch, create, and lock are all it holds
- M: Space Map; O: Objects; I: Inventory; C: Cyberdeck; F: Friends; P: Party; N: Network;
  H: Help; B: Browser; backquote: console
- Inside a focused browser panel the page owns single keys, so those toggles are
  reachable as Ctrl/Cmd+Shift plus the same key; Escape hands the keyboard back.
  The forwarded set is fixed in the main process (`electron/browser-panel-policy.js`)
  and deliberately excludes held movement and world editing.
- Ctrl/Cmd+Z: undo; Ctrl/Cmd+Shift+Z or Ctrl+Y: redo; Ctrl/Cmd+D: duplicate
- Shift during transforms: snap; 1/2/3 during free transform: move/rotate/scale
- Inside an item list (Objects, Inventory, Local Files, Prefabs): click selects,
  Ctrl/Cmd+click toggles, Shift+click extends a range, dragging empty list space
  box-selects, and Ctrl/Cmd+A / Ctrl/Cmd+Shift+A select or clear everything the
  list currently shows. These are window-scoped DOM shortcuts rather than
  `core.input` actions; `src/modules/core/ui/ListSelection.js` owns the rules and
  each window maps the resulting ids into its own selection store.

Input ignores shortcuts while typing in form controls. Keep new actions compatible with saved custom key layouts and surface key conflicts instead of silently overwriting them.

### Touch

Enabled automatically on a coarse pointer, and forced either way through
`core.input`'s `setTouchControls('auto' | 'on' | 'off')`. Gestures are classified
once at touchstart from where the finger landed and keep that role until it
lifts; only touches whose target is the world renderer canvas are claimed, so
windows and menus keep their own pointer handling.

- Tap the world: select through the existing scene click path. Moving more
  than the tap slop, holding too long, adding a second finger, or cancellation
  suppresses the click.
- Double-tap nearby: dispatch the established scene `dblclick` path after the
  second click, so files, folders, and authored interactions retain their
  existing open/activate policy.
- Left half: virtual joystick, placed where the thumb lands and following it
  past full deflection. Push past 85% to sprint.
- Right half: drag to look.
- Either screen edge: slide up or down for altitude (fly mode; `up`/`down` are
  already no-ops in walk mode).

The joystick reports a 360° vector through `getMoveAxis()`, whose length is a
throttle, and mirrors onto the four movement booleans so `getKeys()` consumers
still see motion. `core.scene` reads movement from the module object, not from
`module.api` — a reader added only to `api` reads as undefined there and
silently disables analog input without any other symptom.

## Verification Matrix

Choose tests based on the changed surface, and report what was not exercised.

| Change | Minimum verification |
|---|---|
| Any renderer/module code | `npm run build`; reload the changed module twice |
| Server/network/storage | `npm run smoke:test`; targeted WebSocket/API behavior |
| Remote access/origin guards | `npm run test:remote`; confirm a LAN client is still refused the bundle, the storage API, and the WebSocket upgrade — including one forging an allowlisted `Host` |
| Touch/input | `npm run test:input`; on a coarse-pointer viewport drive joystick, look, and edge altitude, and confirm release clears every held action |
| Module lifecycle/registry | Reload self plus `core.network`, `core.ui`, `core.scene`, `core.entities`; unload and disable/enable |
| Entity/world interaction | Spawn, persist/reload, select/raycast, transform, undo/redo, delete/restore |
| Managed window | Desktop drag/resize/scroll/maximize, place in 3D, wheel, resize, retract, persistence reload; a resize must reach a second profile |
| Browsed web content | `npm run test:browser`; the panel reload matrix below; right-click, full screen, zoom, and Ctrl/Cmd+Shift shortcuts in both a desktop and a placed panel |
| Managed widget | `npm run test:widgets`; dock/free drag, movement lock, persistence, UI reload |
| Help/manual page | `npm run test:help`; links/history/search, cross-module and outbound links, owner unload, UI reload, placed-window restore |
| Files/models/media | Fresh local bytes, persisted blob restore, remote/transfer path, cleanup |
| Components/Prefabs/VFX | `npm run test:components` and/or `npm run test:prefabs`; edit, persist/reload, duplicate, sync, cleanup |
| Runtime replication | `npm run test:replication`; two profiles, reconnect/late join, authority transfer, rejection and budget diagnostics |
| Cameras/animation/timelines | `npm run test:cinematics`; activate/consent, blend, scrub/restore, reverse/loop/seek, missing-target fallback |
| Navigation/AI | `npm run test:navigation` and `npm run test:physics`; rebuild/cancel, path invalidation, agent budgets, authority fail-closed |
| Audio/rendering/World UI | `npm run test:rendering`; accessibility fallbacks, renderer/audio budgets, focus/navigation, dependency reload and cleanup |
| PDF or Electron loading | `npm run build`; packaged/static HTTP path; real image-bearing PDF and fallback |
| Multiplayer/permissions | At least two isolated profiles; owner and visitor behavior; reconnect/reload |
| Profiles/identity/chat signing | `npm run test:profiles`; create, wrong-password rejection, unlock, switch/lock, password change, backup/import, legacy migration, and signed-message reload |
| Profile launch flags/discoverability | `npm run test:profiles`; `--guest` with and without `--discoverable=off`, the picker switch across views, and a relaunch that keeps the state |

The automated smoke suite covers server boot, peer discovery, room broadcast, direct-message routing, and voice signaling. It is not a UI or Electron end-to-end suite.

### The browser panel reload matrix

Unit tests do not prove any of the panel's lifecycle works. Drive the real app:

```bash
DEV_LOCAL_DATA=true GRID_DISABLE_P2P=true node_modules/.bin/electron electron/main.js --remote-debugging-port=9222
```

The profile gate blocks engine boot until a profile is chosen, so click "Continue
as Guest" (first run) or the guest `button.profile-card`. Guests are separate CDP
targets (`type: "webview"`), so state inside them can be measured directly.

Then, with a panel open: reload `core.browser` twice, then `core.ui`,
`core.network`, `core.scene`, `core.entities`, then unload. After each step
`gridDesktop.browserPanel.count()` must return to zero and no `webview` target
may be left behind. Place and retract a panel at least twice as well — each cycle
destroys and recreates the guest, which is the case the surface token exists to
survive.

Two things in this area are measurements rather than documented Electron
behaviour, and both must be re-measured on every Electron bump: the
`webPreferences.partition` rewrite in `will-attach-webview`, and Electron's
webview calling `attachShadow` in the main world (which is the only reason
`src/core/guestIsolation.js` exists — with the lock removed, main-world code can
capture the element and read the guest's cookies).

## Recent PR Invariants to Preserve

- PR #23 added runtime hot loading, module contexts, hook ownership, dependency checks, HMR, state carry-over, and fault isolation. New code must follow the hot-reload rules above.
- PR #24 added the in-space PDF/text viewer, HTTP-served packaged app, bundled PDF runtime assets, placed-window scrolling, and placed-window resize. Do not regress the HTTP origin or CSS3D/window input workarounds.
- PRs #19-#22 expanded transform history, media playback, Help navigation, and general window scrolling. New interactions should participate in undo/redo, and new panels should use `WindowManager`.
- PRs #49-#73 added the component runtime, Prefabs (originally Object Templates)/hierarchy, richer
  media/model/environment/logic components, creator controls, and space/user
  components. Preserve component IDs/versions, asset manifests, owner-aware
  registries, permission-aware commits, and reload-safe runtime reconciliation.
- PRs #74 and #77 added encrypted full profiles and passwordless guests. Keep
  public profile descriptors separate from identity vault secrets, keep profile
  document/localStorage namespaces isolated, and preserve migration/upgrade
  recovery semantics.
- PRs #84-#85 hardened cross-profile blob GC and added bounded particle,
  material-shader, and camera-effect systems. GC must consider every local
  profile and fail closed; custom shaders remain default-off, opt-in, bounded
  renderer inputs rather than general script execution.
- PR #155 added the in-Grid browser panel: a real `<webview>` guest in a managed
  window that composites and hit-tests through the CSS3D underlay. The follow-up
  work moved it to `core.browser`, took Electron to 43, and added full screen
  contained to the window, a Grid-owned guest context menu, a forwarded
  Ctrl/Cmd+Shift shortcut layer, guest focus containment, per-site zoom, and a
  per-session PAC that blackholes hostnames resolving to loopback. Preserve:
  the two panel partitions and the pop-out's are never unified in any direction;
  identity rides in the `partition` attribute because nothing else survives
  re-attach; the embedder window's `fullscreenable` flag must stay STABLE across a
  guest's whole full-screen cycle; no context-menu item may use a `role`; and the
  forwarded-key allowlist stays in the main process so a module cannot ask it to
  relay arbitrary keystrokes out of a page.
