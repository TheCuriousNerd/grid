# AGENTS.md - Grid Development Guide

## What Grid Is

Grid is a local-first spatial computing environment. The renderer is a Three.js world in which users place and manipulate entities, files, media, models, and managed DOM windows. It runs in a browser or Electron and synchronizes local spaces over WebSocket and a LAN server mesh.

The repository is native ES modules (`"type": "module"`). The main runtime stack is patched Node.js 22.23.4+, 24.22.1+, or 26.12.1+, npm 9+, Three.js 0.180, Spark 2.1, Electron 43 (Chromium 150, bundled Node 24), Vite 6, Express 5, `ws`, and `pdfjs-dist` 6. Grid's branch-aware `engines` range and startup guard enforce the Node security-release floors even though `pdfjs-dist` 6 accepts older Node 22/24 releases.

Electron 43 is an intentional compatibility pin (the lockfile selects 43.8.3),
not a rolling latest-version requirement. Preserve the macOS 12 and Windows
32-bit compatibility assumptions when changing it; recheck Electron's support
schedule and platform requirements before carrying `build:win`'s `ia32` target
into a newer major.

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
- **Open a pull request, including a draft PR, only when the maintainer
  explicitly asks for one.** A request to prepare a release can include
  creating a GitHub release draft and uploading verified assets. It does
  not authorize a PR or publication. Reuse an already prepared version.
  See [release preparation](docs/RELEASE.md#release-preparation-and-pull-requests).
- Use [release-based versioning](docs/RELEASE.md#when-to-change-a-version).
  Routine PRs, merges, reviews, development builds and reloads leave release
  versions and `docs/releases/` alone. Identify development builds by commit
  and core images by their image ID. Mention user-facing changes, migrations
  and compatibility risks in the PR.
- Change a distributable's version once when preparing its release or at the
  maintainer's explicit request. For a shell release, synchronize package.json
  and both root package-lock.json versions, review verifiedCoreShells, and
  include one consolidated release document. A coordinated core uses that
  version. For a standalone core release use the image's own version and
  tested shell range. Document major or breaking core changes and migrations.
- For an independently released add-on, keep its client manifest and addon.json
  aligned where both exist. Built-in modules inherit the core version.
- Component integer versions describe saved-data compatibility, not PR or
  commit counts. Increment them only when a saved format or its meaning needs
  migration, and provide every consecutive `n -> n + 1` migration. Compatible
  optional properties with safe defaults and runtime-only fixes keep the
  component version. Apply the same compatibility reasoning to other data
  schema and protocol versions rather than bumping them with the app.

## Commands

```bash
npm install             # Install dependencies
npm run generate:icons  # Regenerate semantic SVG/icon artifacts

npm run dev             # Vite renderer only, http://localhost:5173
npm run server          # Express/WebSocket/P2P server, starts at port 312
npm run dev:full        # Server + Vite; normal browser development mode
npm run serve:remote    # Build + serve renderer/API/WS on one proxy-ready origin
npm run build:web       # dist/ for any static host + single-file dist/grid.html
npm run build:core-image # Portable coherent core-module image in dist-core-image/
npm run electron        # Vite + Electron + embedded server; renderer HMR enabled
npm run mvp             # Repo-local data; Electron serves existing dist/ (build first)

npm run smoke:test      # Deterministic server/WebSocket smoke suite
npm run test:runtime-security # Patched Node/Electron dependency and startup floors
npm run test:console    # Console manager lifecycle
npm run test:minimap    # Minimap and Space Map
npm run test:widgets    # Widget manager and FPS widget
npm run test:windows    # Managed windows
npm run test:desktop-windows # Native Grid windows, menus, and menu-bar preferences
npm run test:network    # Network panel, signed identity, mesh routing/recovery
npm run test:help       # Help registry, module pages, and wiki navigation
npm run test:icons      # Semantic icon manifest and generated artifacts
npm run test:objects    # Objects menu/world editing paths
npm run test:files      # File manager
npm run test:storage    # Large files, Electron references, blob GC
npm run test:spaces     # World saves, space persistence, layer access policies
npm run test:live-movement # Real transport for drawing and transform previews
npm run test:components # Component/logic/visual/VFX/model suites
npm run test:replication # Component authority, transport, reconnect, prediction
npm run test:cinematics # Camera director, animation clips/bindings, timelines
npm run test:rendering # Audio mixer, rendering/VFX, shader assets, World UI
npm run test:webxr      # XR sessions, hands/controllers, grabs, frame ownership
npm run test:physics    # Spatial queries, contacts, solver, Physics Lab scenarios, component adapters
npm run physics:lab     # Readable Physics Lab scorecard (headless edge-case scenarios)
npm run test:navigation # Navigation mesh, agents, perception, behavior trees
npm run test:input      # Keyboard/touch/gamepad/adapters and mobile viewport
npm run test:all        # Every test file, as pull requests run it
npm run test:remote     # Remote-origin and loopback access guards, compressed app files
npm run test:public-peers # Endpoint parsing/DNS, server identity, public mesh handshake
npm run test:standalone # In-browser (IndexedDB) storage backends and server detection
npm run test:camera     # Camera FOV, third-person behavior, and Flatland
npm run test:voice      # Voice transmission modes, devices, and levels
npm run test:profiles   # Profile vault and signed chat
npm run test:users      # Known peers, user settings, and friends UI
npm run test:prefabs    # Prefabs and legacy Object Template compatibility
npm run test:templates  # Compatibility alias for existing automation
npm run test:modules    # Source module loading, reload rollback, hash pins
npm run test:legacy     # Legacy-format registry and built-in migrations
npm run test:update     # Self-update service, routes, and guards
npm run test:core-images # Verified core-image install, activation, boot, and rollback
npm run test:feedback   # GitHub Issues launcher and server tests
npm run test:addons     # Self-contained server add-on discovery and routing
npm run test:player-stats # Player Stats authority, privacy, persistence, and panels
npm run test:inventory  # Inventory, module chips, Cyberdeck surfaces
npm run test:avatars    # VRM avatars, identity disc formats, Identity Disk Builder
npm run test:browser    # Browsed-content policy: guest URLs, sessions, panels, menus
npm run test:desktops   # OS screen/window sharing
npm run test:editor     # Built-in Grid Editor, workspaces, and folders on this computer
npm run test:build-mac  # macOS packaging/signing path guards
npm run build           # Browser bundle in dist/, including PDF runtime assets
npm run preview         # Preview dist/; run the backend separately for full features
npm run build:mac       # Universal macOS package in dist-electron/; needs notarization credentials
npm run build:mac:local # Signed, unnotarized local test build (not distributable)
npm run build:mac:unsigned # Unsigned local packaging smoke build (not distributable)
npm run build:win       # Windows installer + portable builds (x64 + 32-bit) in dist-electron/
npm run build:linux     # Linux x64 and ARM64 AppImages in dist-electron/
npm run build:all       # macOS, then Windows
```

There is no lint script. `npm run test:all` runs every test file, bundled
modules' included; the **Tests** workflow runs it on each pull request. It finds
files on disk, so a new test needs no registration, but a test that needs the
mesh must be named in a script that sets `GRID_P2P_NO_UDP=true`; all others run
with `GRID_DISABLE_P2P=true`. While working, run the focused script for the
changed surface plus `npm run build` and/or `npm run smoke:test` as the
verification matrix requires, then exercise affected UI in the browser or
Electron. `npm run mvp` invokes `electron:dev`, which starts Vite but launches Electron with
`npm_lifecycle_event=electron:dev`. `electron/main.js` selects Vite only for
`npm_lifecycle_event=electron`, so `mvp` serves existing `dist/` and requires
`npm run build` first. Use `DEV_LOCAL_DATA=true npm run electron` for repository
data with live renderer HMR. For local macOS packaging, default to
`npm run build:mac:unsigned`; signed or release builds need explicit intent.

The **Windows draft release** workflow is a separate, unsigned Windows 2022
packaging path. A manual run requires an existing unpublished draft tag and the
exact full 40-character source commit that draft targets; it never creates or
publishes a release. The build job has read-only contents access, checks out the
pinned source without persisted credentials, builds the combined x64/ia32 NSIS
installer plus portable app with signing disabled, and retains verified assets
for 14 days. Upload rechecks the draft target/version, preserves unrelated
assets, accepts identical reruns, and refuses same-name byte changes. PR runs
build the base application with the proposed workflow tools and never upload.
Run `node --test test/windows-release.test.mjs` for its local guards and see
`docs/WINDOWS_RELEASE.md`; that test does not prove GUI install/update behavior.

For runtime triage, the console supports `uptime`, `status`/`sysinfo`,
`memory`/`mem`, `errors [1-100|summary]`, `perf
[status|render|physics|components|nav|audio]`, and `doctor [--verbose]`/`health`.
Modules also own `storage [status|blobs|missing]`, `windows
[list|summary|info <id|title>]`, and `voice [status|peers|devices]`. These are
read-only observations, including graceful unavailable results. Preserve live
module lookups, owner-scoped registration/disposers, and bounded output without
private paths or credentials. See `docs/CONSOLE_COMMANDS.md` for usage.

## Runtime Topology and Data

- `src/main.js` creates `Engine` on `DOMContentLoaded` and exposes it as `window.grid` for devtools and automation.
- `src/core/Engine.js` loads core modules in dependency order, loads installed external modules, restores the startup space, and starts the update loop.
- Browser development normally uses Vite on 5173 and `server/server.js` on 312.
- Electron starts the backend itself. `npm run electron` loads Vite over HTTP;
  the packaged/static path (including the current `mvp` launcher) serves `dist/`
  from the backend and loads `http://localhost:<port>/index.html`.
- A server-backed boot may select one verified core image from
  `grid_data/.core-images/` before `Engine` initializes any `core.*` module.
  Electron main/preload, the server, profile gate, Engine/ModuleManager, image
  verifier, crash rollback, and bundled core remain the recovery runtime. A
  pending image is promoted only after complete startup; import/init failure or
  an unconfirmed process exit restores the prior confirmed image or bundled
  core. See `docs/CORE_IMAGES.md`.
- Electron keeps `sandbox: true`, `contextIsolation: true`, and
  `nodeIntegration: false`. The preload bridge grants narrow, user-initiated
  local-file-reference authority; do not expose raw filesystem paths or widen
  the renderer's Node access.
- Do not change the packaged app back to `file://`. Workers, blob workers, and the PDF WASM/font assets require an HTTP origin.
- The static web build also has a serverless IndexedDB mode. `main.js` selects it
  before profile startup: `?standalone=1` forces local, explicit server
  coordinates force a server, a non-HTTP(S) page is local, and an ordinary web
  page otherwise probes for Grid. A loopback page on another port than 312 first
  asks its own address (`pinOwnServer`) and, if a Grid answers, records
  `serverPort` in the URL; otherwise it would use whichever Grid holds 312. The
  URL carries it because core images bundle their own copy of
  `serverEndpoint.js`. `LocalGridStore` mirrors document, blob,
  partial-transfer, GC, and statistics shapes; `LocalProfileTransport` omits
  machine-wide app-settings. Network and update services stand down.
  The feedback button opens GitHub Issues in a new browser tab. Server-backed
  and standalone profiles and data are separate. Use world export and import
  to move between them.
- `npm run build:web` emits hosted `dist/` and self-contained `dist/grid.html`.
  A saved `file://` copy keeps IndexedDB persistence but cannot fetch sibling
  Draco/Basis decoders or PDF cmaps/fonts/WASM, and URL-installed modules need
  CORS for a `null` origin. These limitations do not apply to hosted `dist/`.
- The backend tries port 312 and increments if it is occupied. Electron passes the selected port in `?serverPort=`.
- Query parameters support local multi-client testing: `profile`, `serverHost`,
  `serverPort`, and `serverProtocol=ws|wss`. `profile` selects the old
  `grid-<name>` localStorage namespace only as a legacy identity/migration
  source; it does not select or isolate a modern profile. Once a vault is
  unlocked, the profile's generated ID owns its server documents and
  `grid-profile-<id>:` browser preferences.
- Boot parameters decide how a window starts: `guest=1` opens the guest profile without showing the picker, and `discoverable=1|0` sets how that session connects. Electron maps `--guest` and `--discoverable[=on|off]`/`--hidden` onto them (`electron/launch-flags.js` → `src/core/launchOptions.js`), spends them on the first window, and leaving a session strips both. An unreadable value is ignored on both sides rather than guessed. See `docs/PROFILES.md`.
- The launch profile picker reads public descriptors and identity vaults from
  the backend data directory. Full-profile vaults are password-encrypted;
  passwordless guest vaults can be upgraded in place without changing their
  profile ID, signing identity, or data. The password protects the private
  identity vault, not profile documents, browser preferences, Plaza state, or
  blob bytes. Profile-scoped browser preferences use namespaced localStorage;
  spaces, settings, signed message history, machine identity, and
  content-addressed blobs live under the backend data directory. See
  `docs/PROFILES.md`.
- `DEV_LOCAL_DATA=true` places Electron data in this repository's `grid_data/`; production Electron uses its application data directory.
- `GRID_USER_DATA_DIR=/absolute/path` overrides both Electron defaults, sets its
  `userData` root, and stores backend data in that root's `grid_data/`. Relative
  paths are rejected. Use a separate root for isolated build/scene QA; changing
  `?profile=` does not isolate modern profile data. Backend-only launchers have
  their own data-directory options, including `GRID_DATA_DIR` for `serve:remote`.
- `GRID_DISABLE_P2P=true` disables the server mesh. `GRID_P2P_NO_UDP=true` keeps a mesh test from using LAN discovery.
- `GRID_TRUSTED_ORIGINS` is a comma-separated allowlist of extra browser origins that may act as a renderer, empty by default. See "Remote access" below before adding one.
- Render quality is viewer-local preference, never authored scene state. Auto
  mode uses hysteresis; changes resize the renderer and post-processing together.
  While WebXR owns the framebuffer, desired settings may differ from applied
  settings and must remain reported as pending until XR exits. The Performance
  monitor exposes both states plus renderer counters.

## Repository Map

```text
src/
├── main.js                         Browser entry; exposes window.grid
├── profiles/                       Pre-engine profile picker and encrypted identity vaults
├── core/
│   ├── Engine.js                   Module load order, startup, update loop
│   ├── coreImageDefinitions.js     Bundled core definitions, image entry, Vite HMR
│   ├── CoreImageLoader.js          Pre-engine image selection/import and fallback
│   ├── CoreReload.js               Renderer reload and one-shot desktop handoff
│   ├── ModuleManager.js            Lifecycle, event bus, dependency checks
│   ├── ModuleContext.js            Tracked cleanup and scoped module facade
│   ├── HookRegistry.js             Priority hooks with owner cleanup
│   ├── ModuleLoader.js             Fresh URL/source imports for external modules
│   ├── LocalGridStore.js            Standalone IndexedDB storage backend
│   ├── serverEndpoint.js            Server/standalone mode selection and API base
│   ├── launchOptions.js            Guest/discoverability boot parameters read before the gate
│   └── semver.js                   Compatibility re-export of shared/semver.js
└── modules/core/
    ├── storage/                    localStorage + server files/blob store
    ├── crypto/                     ECDSA identity/signing
    ├── users/                      Profile, friends, blocking
    ├── input/                      Rebindable actions plus touch/gamepad/device adapters
    ├── scene/                      Three.js scene, cameras, renderers
    ├── webxr/                      Immersive session, input, frame, and grab ownership
    ├── audio/                      Shared listener and global/spatial audio
    ├── assets/                     Asset loading/cache and Gaussian-splat runtime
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
    ├── desktops/                   OS Screen Share
    ├── voice/                      WebRTC voice, VAD, spatial audio
    ├── console/                    In-world console and module commands
    ├── legacy/                     Registry of deprecated formats and their migrations
    ├── update/                     Self-update surface for source checkouts
    └── feedback/                   GitHub Issues launcher

electron/main.js                    Electron process and embedded HTTP server
electron/release-updater.js         Packaged-build update state machine (electron-updater)
electron/timed-profile-unlock.js    OS-sealed, bounded password-free profile reopen
shared/core-image-contract.js      Ordered core IDs, API/schema and image identity
shared/semver.js                   Shared module/image compatibility matching
server/server.js                    Express storage/static API + WebSocket router
server/core-images.js               Host verifier, install/selection, boot/rollback
server/compressed-assets.js         Gzip for built app files and the active core image
server/update.js                    Self-update service: git fast-forward + release checks
server/addons.js                    Generic lazy server-addon discovery and WS routing
server/p2p.js                       UDP discovery and inter-server mesh
server/peer-endpoints.js            Endpoint parsing, DNS resolution/validation, address classes
server/server-identity.js           Server identity key, profile ownership claims, invites
server/public-mesh.js               Opt-in public TLS listener and authenticated mesh handshake
vite.config.js                      Build config and PDF runtime asset copying
public/modules/hello-grid.js        Working external-module example
public/modules/*/addon.json         Optional self-contained client/server add-on manifests
public/modules/ai-dev/              AI Dev client, server adapter, MCP companion, tests
public/modules/player-stats/        Renderer-only Player Stats module and tests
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

Boot-time core images and live HMR are separate. `npm run build:core-image`
bundles every ordered `core.*` definition into one hashed ESM graph for a clean
next boot; partial images are rejected. Vite HMR remains the live source-edit
path. Unsigned images require the host-only Developer Mode switch, while normal
packaged use requires both Ed25519 and ML-DSA-65 signatures from a trusted core key pair.
Signing and verifying signed artifacts require a runtime with native ML-DSA support (patched Node 24 or 26, or packaged Electron). See
`docs/CORE_IMAGES.md`.

The ordered IDs/API/data schema in `shared/core-image-contract.js`, definitions
and HMR in `src/core/coreImageDefinitions.js`, and boot order in `Engine.js`
must agree. Image v1 uses data schema 1; durable writes must remain readable by
the bundled recovery core. Include workers and dynamic chunks in the hashed
graph, with asset URLs relative to their importing chunk. Images cannot update
Electron/preload, the backend/verifier, profile gate, Engine/ModuleManager, or
external add-ons; those need their own host/application or add-on update.

Install, select, reload, and confirm are separate steps. `update core latest`
and file/URL installation only store verified bytes; `update core activate
<image-id>` selects a pending next boot. `update core reload` reloads the current
renderer; `update restart` remains the shell/server restart path. Check running
and configured state plus boot confirmation after reconnecting. GitHub downloads
are HTTPS/host-allowlisted and bounded; never forward the read-only token to a
redirected content host. Installed-image deletion is host guarded and refuses
pending/active images, the image served this session, and last-known-good while
a pending image needs it for rollback. Capability-detect deletion
through `capabilities.deleteInstalledImage` (legacy `deletionReason` fallback);
an older backend cannot gain that operation from a newer core image.

Core reload uses `CoreReload.js` and the recovery page's loading curtain. Its
one-shot `sessionStorage` handoff is profile/URL-bound, expires after two minutes,
and carries presentation only. It never bypasses the profile gate; safe boot
skips restoration. The selected core and recovery shell both need support.
Immersive XR refuses reload. See the managed-window handoff rules below.

Core load order is defined explicitly in `Engine.js`: foundation (`storage`,
`crypto`, `console`, `users`, `input`), rendering (`scene`, `audio`, `assets`,
`ui`), collaboration (`network`, `chat`, `permissions`, `entities`, `spaces`,
`presence`), immersive input/presentation (`webxr`), creator/content systems
(`files`, `components`, `physics`,
`navigation`, `inventory`, `browser`, `desktops`), voice, the maintenance leaves (`legacy`,
`update`, `feedback`), then installed external modules. `core.legacy` is the owner-aware
registry of deprecated formats: entries detect legacy state and, when a safe
unattended conversion exists, migrate it (`legacy` console command; other
modules may register their own entries and they survive a core.legacy reload).
Cyberdeck → Data → Legacy exposes **Migrate All Available**: `migrateAll()` runs
sequentially, re-detects before each write, and reports remaining/report-only
entries. **Review Models** lists legacy model up-axis records and opens their
Properties for a user decision; never infer orientation or silently migrate
those report-only records. `test/legacy-manager.test.mjs` covers both boundaries.
`core.update` fronts the backend's guarded `/api/update` routes; privileged
update operations remain host-only.
`core.feedback` opens GitHub Issues in a Grid browser panel on desktop or
a new web tab. Never send a real report during testing.
Do not reorder it casually. `browser` sits near the end of the creator/content
group because it registers a window kind and a console command, and its
placed-panel owner gate reads `core.users`. `desktops` follows it because Screen
Share reuses the shared-surface transport implementation while keeping separate
signaling and Electron source authority.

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
7. Follow each shared registry's actual ownership contract. Entity types,
   component/behavior definitions, commands, widget kinds, Help pages,
   Settings sections, and Cyberdeck module actions are owner-aware and purge
   dead owners. Managed-window kinds are the exception: they are not
   owner-tagged or automatically purged, so every caller must pass the
   returned token-aware disposer to `ctx.use()`. Registry owners that
   hot-reload must carry valid foreign registrations into the replacement.
8. Never make an irreversible global patch. Store and restore the original value on unload.
9. Put module-owned profile data in `grid.storage`, not an unscoped
   `core.storage` key. Uninstall must not erase it. Modules with additional
   server-side state declare `dataLifecycle: true` and implement
   `onClearData(grid)` for the explicit Cyberdeck factory-reset path.

Unload/reload requested during an `onUpdate` pass, and automatic disable after
five consecutive update failures, are deferred until that frame ends so the
current load-order snapshot is not mutated underneath the loop. Those deferred
operations run one at a time; this is not a blanket queue for every lifecycle
call. Calls made outside those paths run immediately under the manager's
loading/unloading re-entrancy guards. The manager also rolls back failed reloads
and validates manifest dependencies. Reload also preserves the module's exact
update slot: both the replacement and a rollback restoration are inserted at
the old `loadOrder` index before `onLoad` or any observer can see them. Appending
and sorting later can put `core.scene` behind presence for one frame and make
the local avatar follow the previous camera pose.
Lifecycle events are `module:loaded`, `module:before-unload`,
`module:unloaded`, `module:reloaded`, `module:enabled`, `module:disabled`,
`module:error`, `module:scan`, `module:source-scan`, `modules:ready`,
`modules:order-changed`, `modules:safe-mode`, and `module:data-cleared`.

Every external source or URL load is risk-scanned (`src/core/ModuleScanner.js`)
before the bytes are evaluated: a lexical, advisory pass that warns about
potential issues and high-risk code — dynamic code execution, runtime code
loading, capture APIs, network use, storage/facade bypasses, Grid-internal
persistence keys, and obfuscation. Findings never veto a load (that is the
`module:load` hook's job); they are recorded per id (`getScanResult`), emitted
as `module:scan`, summarized on the console, shown in the Cyberdeck review
popup and row badges, and printable via `mod scan <id>` without evaluating
anything. `module:source-scan` is separate: it reports the bytes selected for an
external module's next URL load without replacing the last executed scan result;
the pending source scan clears after reload. Core modules ship in the bundle and
are not scanned.

Module Hub registries are discovery data, not trusted packages. External
registry, GitHub API/tree, manifest, and source reads are anonymous, bounded
HTTPS requests with credentials omitted and redirects refused; bundled modules
are the same-origin exception. GitHub refs are resolved to a 40-character
commit before raw paths are shown; discovery parses JSON/tree metadata only and
never evaluates JavaScript. Installation must scan and integrity-check the
exact reviewed bytes before loading them. An
`addon.json` with a server entry can advertise that requirement, but Module Hub
installs only its client entry; it does not provision or activate a backend
add-on. Preserve these boundaries in `ModuleCatalog.js` and the Module Hub UI.

### Updating installed external modules

Cyberdeck checks bundled modules, registries, and each installation's saved
URL or GitHub source without importing candidate JavaScript. Update discovery
requires an exported manifest version that can be inspected as a literal string
or constant string binding; a missing or dynamic version is unavailable rather
than guessed. Keep every check on the recorded registry, URL, or repository/ref:
another catalog entry with the same module ID must not replace that channel.

Approval installs the exact checked, scanned, integrity-pinned bytes. Discard a
pending result if the installed record changes before approval. A failed live
update restores the prior runtime and install record without clearing module
data; paused modules remain paused. Stopped or boot-disabled modules store the
new source without evaluating it, and staged dependency/load-order stamps come
from the new source before the next boot is sorted. If `dependencies`,
`loadAfter`, or other required manifest metadata cannot be inspected safely as
literals, require the existing module to be loaded before updating it. Rejected
staging leaves the saved source, settings, and disable flags unchanged. Server
add-on provisioning, core images, and application updates remain separate host
workflows. See `docs/HOT_RELOAD.md`.

Disables persist (storage key `disabledModules`): a disabled external is skipped at boot without being evaluated, a disabled core module loads then pauses, and essential modules (`core.storage`, `core.crypto`, `core.console`, `core.users`, `core.input`, `core.scene`, `core.ui`) can only be paused for the session. External load order is user-controllable (Cyberdeck drag/keyboard reorder, `setInstalledOrder`) and auto-sorted against manifest `dependencies`/`loadAfter`, and safe mode — the Cyberdeck button, `mod safemode`, or the session-only `?safeMode=1` boot parameter — recovers a core-only state. See `docs/HOT_RELOAD.md`.

Core hook points currently include:

- `core:before-reload` — awaited notification immediately before deliberate
  renderer reload; AI Dev can prepare its separate, bounded same-profile testing
  connection handoff. It is not part of the desktop presentation record.
- `module:load` — filter a proposed module load; return `null` to veto.
- `entity:spawn` — transform serializable spawn data or return `null` to veto.
- `files:gc-keep` — add live module-owned blob hashes to the supplied keep set,
  or return `null` when the module cannot safely answer and the entire GC pass
  must be skipped.

Hook filters keep the prior value when a handler returns `undefined`.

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

Before shipping module changes, run `npm run test:modules` plus the focused
surface test (`npm run test:windows` and/or `npm run test:widgets` for managed
UI). Reload the changed module twice and reload `core.network`, `core.ui`,
`core.scene`, and `core.entities`. Look for duplicated DOM, handlers, commands,
entities, and stale references. Then confirm disable/enable and a real unload
clean up correctly.

### Space-required external modules

A space's **Required Module** component may carry up to 16 external modules,
including dependencies, as signed content-addressed source assets (1 MiB each)
or legacy HTTP(S) URLs. New bytes are hash-checked, scanned, and shown for
explicit review before evaluation; acceptance retains the exact source in the
visitor's library disabled at launch. The scan is advisory and the accepted
JavaScript keeps normal external-module authority.

Each requirement also carries an optional author-supplied purpose. Preserve it
through serialization and legacy migration, render it as untrusted plain text
beside the exact source, fingerprint, and scan evidence, and say explicitly
when no purpose was provided. A purpose explains the author's intent; it is not
permission evidence and must never become markup.

With **Force enable in this space**, Grid leases the reviewed module and its
dependencies only while that space requires them. Leaving, disabling/removing
the component, switching the option off, a failed/cancelled join, safe mode, or
dependency cleanup must release borrowed activation in reverse load order;
modules the user personally kept enabled survive. Disabling a live requirement
must confirm against the current claim and may not loop it back on. **Kick
visitors who decline** performs review before the source layer, entities,
camera, or composition are replaced, so refusal preserves the prior space.
This is client-side join/activation policy, not server module attestation.

### Player Stats external module

`ext.player-stats` is a bundled optional renderer module, not a core module or
server add-on. Its active-layer owner/admin is authoritative for definitions,
values, and shared settings. Ordinary visitors are read-only and receive only
their own row plus mutually authorized party-visible rows; never answer with an
unfiltered owner snapshot. Cross-peer queries and edits use targeted signed
messages, one-use challenges, expected revisions, bounded payloads, and current
layer/role/party checks. The owner must be active for service, and automatic
panel opening stays off by default and waits for an authenticated owner reply.

Owner state lives under `layer:<id>` in the module's profile-local
`grid.storage` namespace. It is not part of world saves/exports, layer backups,
prefabs, entity/component replication, or a durable server transaction. Reload,
disable, unload, and reinstall retain that data; only explicit **Clear related
data** resets the namespace. Dispose network listeners, pending work, timers,
commands, and windows through the normal module lifecycle, and resolve core
dependencies live after reload. See `public/modules/player-stats/README.md`.

## WebXR Frame and Edit Ownership

`core.webxr` enters an immersive session only from user activation and owns a
tokenized `Engine.acquireFrameDriver()` lease while presenting. The normal
window RAF loop and hidden-worker fallback stop; Three's animation loop drives
the complete Grid update/post-update/render path exactly once per XR frame. On
exit the module releases the lease and the ordinary clock resumes from a
rebased timestamp. Do not add a second XR-only game loop or render path.

Head/controller poses and cloneable hand-joint snapshots are viewer-local
runtime data, not a multiplayer transport. Selection falls through the existing
entity interaction path. A grab begins through `WorldInteractions`' ordinary
transform gesture boundary, checks active-layer membership, movement locks,
`mutationAccess`, and owner authority, then previews locally without writing a
transform every frame. A successful `select`/`squeeze` release produces one
final commit and one undo entry; cancellation restores the original pose.

Permission loss, object removal, space replacement, session failure, dependency
pause, and module reload must cancel the preview and synchronously stop XR
callbacks before requesting session exit. Only one local transform gesture is
active at once. Run `npm run test:webxr`, and still verify entry/exit, hands or
controllers, grabbing, cancellation, and camera restoration on real hardware.

XR locomotion applies reference-space offsets after the engine render tick:
Three samples stereo eye cameras before the app callback, so changing space
before that tick would separate the visible world from input rays and hands.
Use handed `xr-standard` thumbstick slots, neutral rearming, and the shared
finite-floor/walk-collider helpers. Desktop navigation remains suspended.
Head/grip/wrist targets are local; avatar rotations reuse the existing tracking
preferences and consented canonical bone stream. The canvas-textured XR panel
provides controls and read-only managed-window text previews, not live DOM or
guest capture. Consume panel select/grip sequences before world interaction.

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
- A saved provider-defined type whose module is unavailable is not discarded or
  coerced into a built-in. `core.entities` retains it as a core-owned inert
  `UnavailableEntity` with the original type, ID, owner, bounded opaque data,
  and bounded `fallbackPresentation`. Persistence must use
  `getEntityPersistenceTransform()` so a placeholder's diagnostic pose never
  overwrites the authored transform. When the provider returns, or disappears
  after a successful load, reconcile the real entity and placeholder at the
  same ID. Failed restoration keeps the placeholder; degradation notifications
  appear only after the space join commits successfully.
- Module-authored user-visible changes must use the permission-aware active-world
  actions on `core.ui.api`: `spawnEntityFromData`,
  `spawnEntityGraphFromData`, `transformEntity`, `setEntityPresentation`, `renameEntity`,
  `removeEntity`, `removeEntities` (one undo step), and `interactEntity`. `inspectActiveWorld` is the matching
  sanitized read path. These APIs keep edits in the active layer, enforce
  layer permissions and per-object `mutationAccess`, reuse undo/persistence,
  and preserve the owner-authoritative request/validation path when a visitor
  edits someone else's layer. Do not bypass that boundary with raw registry
  mutations.
- `inspectActiveWorld({ query, entityId, after, limit })` pages only active
  objects, including hidden bones and objects filtered out of the hierarchy;
  search matches public name/type/ID and bounded bone key/model ID metadata,
  never arbitrary data. Display filters do not narrow module or AI Dev access. Follow
  `nextCursor` with the same filters and re-inspect exact IDs after changes.
  Summaries include bounded appearance/motion/torus geometry and allowlisted
  light/material fields, not full component records, window params, or file
  bytes. The generic API caps pages at 500; AI Dev caps them at 25.
- `setEntityPresentation` validates a fixed appearance/motion patch and uses the
  existing property commit and undo path. `frameEntities` moves only the local
  navigation camera around 1–64 distinct visible active objects; XR,
  orthographic, and cinematic cameras are refused. A `visible` flag alone does
  not establish that an object is in the captured view.
- Async graph placement accepts `{ signal, isCurrent }`, rechecks cancellation
  and spawn permission during placement, rolls back partial creation, and adds
  one undo entry only after success. Pass the caller's lifecycle boundary.
- History closures must re-resolve entities by id so delete/respawn sequences remain undoable.
- Inventory placement is the mirror of capture and is undoable in the same way.
  `InventoryManager._registerGroupedPlacementUndo` owns both halves of the
  entry: the spawned entities leave the world and, when the placement was not a
  `keep` copy-out, the records go back to the folder they came from at their
  original indices. A drop spanning several folders is still one entry, with a
  group per path. Redo respawns from id-stable snapshots rather than re-running
  `_spawnManifest`, so an entry recorded later against one of those objects
  still resolves after a round trip.
- Transform and property changes must persist/sync at the same commit boundary as the existing move, rotate, scale, rename, duplicate, and delete paths.
- Authored data properties written straight onto `entity.data` (the object
  Properties pane's colour, motion, and media settings) go through
  `_captureAuthoredProperties` / `_pushAuthoredPropertyUndo` in
  `WorldInteractions`, which snapshot only the keys an edit touches and restore
  them the way the pane wrote them: live value, folder-child metadata, runtime
  hook, one commit. A key the object never authored needs an entry in
  `AUTHORED_PROPERTY_DEFAULTS`, because a space patch is built from the keys
  present in `entity.data` and would otherwise outlive the undo. A control that
  previews continuously opens its snapshot at the first preview and settles on
  change or blur, so a whole drag stays one history entry.
- Open Properties position/rotation/scale fields follow the visible world pose
  during drag, rotate, and free-transform previews. Synchronize only the entity
  IDs currently previewing, skip the field the user is actively editing, and
  dispose the pane's subscription on close, refresh, tab switch, or `core.ui`
  reload. The displayed value is not a second persistence path; final commit and
  undo still belong to the transform gesture.
- Selection-outline interior dragging is an explicit setting. A multi-selection
  gets one permission-filtered helper spanning the group, and move/rotate/scale
  runs through a temporary shared-center proxy. Apply deltas back to each member
  without reparenting its live object (moving a DOM-backed entity can reload its
  guest), preserve Flatland canonical transforms, and settle the gesture as one
  preview/commit/undo boundary.
- Objects hierarchy drag targets have distinct semantics: the row center parents
  into that object, while row edges and inter-row gaps insert before/after at the
  target's parent level. Cross-parent insertion must preserve world poses,
  selected-group order, component identity where the parent is unchanged, and
  one undo entry. Validate permissions/cycles first and do not change manual
  order when a required detach/attach fails.

### Flatland presentation and editing

Flatland is a viewer-local `core.scene` view over the same canonical 3D space,
not a space type or a second serialization. Its orthographic navigation rig
keeps a grounded player anchor separate from camera altitude and restores the
retained first/third-person pose and Walk/Fly preference on exit. Authored
cameras and WebXR suspend its lens and presentation rather than mixing camera
types. Presence, physics, audio, navigation, persistence, Prefabs, and
replication continue to use canonical state and the public grounded player
pose. Whiteboard navigation — middle-drag, the Pointer Tools camera-drag
gestures, and wheel zoom toward the cursor — moves that same anchor; do not add
a separate camera offset, and do not lock the pointer for a canvas drag.

`FlatlandPresentationManager` applies viewer-only matrices after ordinary
module updates and shares them with WebGL rendering, raycasts, selection,
CSS3D windows/punch meshes, world DOM input, and local capture. Entity
registrations choose `upright`, `ground`, `camera-facing`, or `canonical`
presentation; external types default to `upright`. Bounded per-entity depth
bands and the matching picking order sort by world-anchor Z then entity ID.
A drawing that meets an older one (saved `strokeOrder`) is lifted to its level
so stroke direction never hides new ink (`FlatlandDrawingOrder.js`). Never
write render depth, lifts, or presentation matrices into durable state.
TransformControls edits a local proxy and converts move/rotate/scale back to
canonical transforms so the camera-facing correction is never absorbed into
undo, replication, or saves. Dispose presentation materials/proxies on exit or
unload and rebind after scene/input/physics/presence/UI reloads. See
`docs/FLATLAND.md` for the implemented slice versus explicitly future work.

### Pointer drawing, erasing, and live previews

Pointer Tools owns left/right drawing assignment without competing with the
existing selection, menu, camera, or gizmo routes. The Drawing Tools **Draw on
floor** preference chooses the stroke surface (grid floor instead of the
camera-facing plane) and must never switch the view mode. A completed brush gesture
creates one bounded `core:stroke` object through the permission-aware active
world API and therefore one persistence/replication/undo commit. Section and
whole-stroke erasing preview locally while held, batch all affected strokes
into one release transaction, cap the pending sample queue, and rebuild preview
geometry at most once per frame. Ink never triangle-raycasts other ink; hidden
roots, hidden ancestors, and hidden descendants are excluded before model
raycasts so invisible meshes cannot occlude the eraser.

Move/rotate/scale gestures use `TransformPreview` for bounded, throttled,
permission-checked display poses. A preview pins the authored persistence pose,
does not advance world revisions or enter undo, restores on cancellation,
expiry, permission loss, disconnect, or module teardown, and becomes durable
only through the ordinary final transform commit. Keep both sender and receiver
snapshots authored until that boundary.

### Creator and component runtime

Creator JavaScript assets and version-1 visual graphs execute as data inside a
dedicated bounded Worker per attachment. They do not receive ambient DOM,
Three.js, Node/Electron, filesystem, credentials, module facades, network,
nested-worker, wall-clock, or unrestricted scheduling authority. Source and
messages are size/schema bounded; dynamic import, `eval`, function
construction, and ambient network/storage APIs are unavailable. Authored
grants are allowlisted, checked in the Worker, and checked again by the host.

A completed creator callback proposes one command batch. Component properties,
creator storage, and object transforms commit through one Tier 8 transaction;
permission and live-host checks repeat before staging, the live swap, and the
durable commit. Failure rolls back the whole batch. Disable, deletion,
replacement, rollback, and module/dependency reload abort pending work,
terminate the Worker, clear host timers, reject pending queries, and release
asset references. Keep creator operations structured-cloneable, bounded by the
persisted quotas, and cancellation-aware.

Component replication is opt-in. Authored configuration persists through
component transactions and signed world revisions. Transient simulation,
commands, events, interpolation, and presentation use the Tier 12 replication
path and must not become per-frame property patches. Definitions default to
`local-only` runtime behavior unless a trusted adapter declares capture,
validation, application, authority, and budgets.

Disabling a replicated component is an authored stop, not a pause that may
restore transient transport state. Destroy its runtime/disposer and forget its
replication identity/checkpoint; re-enabling must start from authored defaults
(including autoplay) rather than a stale stopped or paused baseline.

The Media Screen GIF scheduler is intentionally registered in the runtime
constructor before asynchronous asset loading: one stable `render-adjacent`
task starts asleep, wakes only when animated bytes are installed, and sleeps
again on reset. Do not make task registration depend on decoder-time
`needsUpdate`; the scheduler has already inspected the runtime by then and the
GIF will remain on its first frame. Non-animated screens must keep the task
asleep rather than poll every frame.

Component `runtimeScope` follows layer lifecycle:

- `active` (the default) runs only in the layer the user occupies.
- `visible` also runs presentation while a retained layer is shown as a Space
  Map overlay. That overlay is not editable, pickable, or part of active
  physics/navigation queries.
- `background` continues while a retained layer runtime is hidden.

Parent-attachment structural transforms and the bounded core.assets rig-pose
pass use the private `REQUIRED_COMPONENT_CPU` scheduler capability. They must
still run when shared CPU budgets are exhausted so children never render a
frame behind their parent and a deferred VRM runtime is advanced exactly once.
Their measured CPU remains in profiler timing and the instance charge, but it
does not consume the deferable type/space/global CPU pools or receive CPU
runaway strikes. GPU, event, and queue budgets remain ordinary. Do not expose
this private symbol as an authorable component option. The `rig-pose` phase
runs after animation/late transforms and before pre-render attachment followers.
Restore the prior bone base before the next animation update; keep controls
owner-scoped and resolve model/module replacements live. Placed model FK/IK
controls must stay bound to their registered model source. Presence avatars may
explicitly register their own lease as a separate source; only the avatar
owner's controls may drive it. Do not serialize animated bone matrices. User
Properties position edits move the local player root, preserve the camera
offset, retain ordinary edit/teleport checks, and never move a remote user.
Avatar attachment IDs use `avatar-${publicKey}` on every viewer; keep the local
root alive while first-person presentation hides it. Identity disc builder
parts remain one attachment target.

Environment, interaction, physics, and navigation components stay active-only.
The public physics and navigation services likewise require stable caller-owned
tokens, owner-scoped cleanup, bounded cloneable inputs/results and diagnostics,
and cancellation for asynchronous navigation builds. Pair registrations with
their matching remove/owner-unregister calls through `ctx.use()`; never retain
live Three.js, DOM, or service internals in persisted records.

### Ground, colliders, and space movement policy

The configured Grid floor is one normalized finite footprint shared by its
rendered geometry, shadow receiver, Walk-mode fallback ground, and the physics
system's implicit ground body. Outside those bounds there is no implicit `y=0`
floor. Grid appearance changes must update every consumer through the scene
floor API/event; do not recreate a separate infinite floor. Loading a saved
pose below the floor preserves it rather than silently clamping it. Rotated box
Collider components retain the object's world rotation for both Walk support
and shared physics; do not reduce them to axis-aligned bounds.

### Rigid-body solver and Physics Lab

`PhysicsWorld` is a substepped XPBD solver (8 substeps, 3 position and 2
velocity iterations per substep by default) over real contact manifolds from
`PhysicsContacts.js`. Preserve these measured invariants; each has a Physics
Lab scenario or world test that fails without it:

- Contacts are ordered bottom-up along gravity and the last position pass uses
  shock propagation for supporting (mostly vertical) dynamic pairs only, and
  only when supporting contacts ground the lower body. Removing it makes stacks
  creep and sink; applying it to side-by-side pairs breaks Newton's cradle;
  holding a plank that hangs from joints pushes its load up with no reaction,
  and the loaded rope bridge never settles. Steps below full substeps (adaptive
  quality) still hold hanging supports, or a heavy load sinks through them.
- Rotation integration and velocity derivation use the exact exponential/log
  maps. The first-order pair leaks spin (about 5 % over 3 s).
- Round shapes keep contacts on the support point facing the normal; fixed
  body-local points make rolling bodies sink and lose speed. Static friction
  measures slip at the material point under that support point, carried back
  with the body's turn; measuring it at the core ignored rolling and kept the
  loaded rope bridge from settling.
- Compliant joint constraints accumulate λ per substep, so stiffness is
  independent of iteration counts. Creation-time joint snapping is translation
  only and adds no velocity. Hinge limits and motors act strictly about the
  hinge axis. A partial axis such as `{ y: 1 }` is exactly that axis.
- Joints that couple the same body pair are iterated locally (three passes)
  inside each position pass. With one pass the loaded rope bridge keeps
  swinging; alternating orders (global, per pair, or a forward-back sweep)
  measured worse at reduced substeps. The bridge is laterally unstable by
  nature (a boulder dropped 1 cm off center rolls off a bare deck), so its
  planks carry side boards; do not read a boulder resting against a board as
  solver drift.
- Moving bodies wake sleeping islands before contacts are built; a sleeping
  island must never act as a static wall for the step that reaches it.
- The `core.physics` fixed task carries the scheduler's required-CPU capability:
  the scheduler must never disable the world (that froze every body mid-motion
  when a large scene spawned). The module's world bounds itself instead with
  `adaptiveQuality` (never below four substeps) and `creationHoldSteps` (bodies
  created during a restore burst start together with their joints). Both are
  module-only options so headless worlds and tests stay deterministic.
- Flatland graph placement enlarges positions and object scale but not
  world-meter component data such as joint anchors; Physics Lab placement uses
  the `exactScale` graph option. Prefab graphs with joints placed in Flatland
  still need a component-aware scaling path.

`PhysicsScenarios.js` is the shared source for `npm run physics:lab`, the
`test:physics` scenario tests, and the in-world `physics lab spawn` command.
When behavior improves, tighten a check rather than loosening it. See
[`docs/PHYSICS.md`](./docs/PHYSICS.md).

Voluntary movement checks always resolve the active source layer, ignore Space
Map overlays, exempt the active layer's owner/admin, and treat **Allow general
teleportation** and **Allow teleporting to spawn** independently. **Go to Layer
Spawn** uses `(0, 0, 0)` when no spawn point is authored. Space Users fall
recovery applies only to the active layer while in Walk mode, never Flatland;
it deliberately uses the spawn/origin recovery position even when voluntary
teleportation is restricted, so a user cannot be stranded below the world.

### Procedural environments and surfaces

`SpaceLightingComponent` owns the optional asset-free HDR atmosphere. Existing
spaces retain Background/authored skybox mode by default. An enabled Space
Skybox, including its fallback color, takes precedence without deleting either
component's settings. Atmosphere registrations use owner tokens, so stale
cleanup cannot clear a replacement; dispose generated targets on teardown.

Time-of-day, moon phase/orbit, eclipses, cloud wind, and cloud evolution share
the sky clock. The layer owner publishes a timestamped baseline at 2 Hz;
visitors use network time for late join/reconnect and reject stale configuration.
Authored clock edits reset the baseline; Plaza retains local playback. These
are artistic sky/orbit controls, not a date/location ephemeris.

The WebGL2 GPU sky preserves render target, cube face/mip, XR, and auto-clear
state even on failure. Visible sky refresh is bounded to 30 Hz and the smaller
PBR panorama to once per second while animating. Keep HDR tone mapping and
screen-resolution celestial shading distinct from environment filtering.
Moon illumination/shadows respect phase, horizon, eclipse, and viewer quality.

Clouds use a bounded three-sample optical-depth approximation with self-shading
and sun/moon backlighting. CPU light attenuation and GPU visible absorption
must use the same field, clock, wind, and evolution parameters. Evolution can
continue with wind/day cycling paused; disabling Animate clouds stops both wind
and evolution. This is not weather simulation, a traversable volume, or projected
ground cloud shadows. Numerical attenuation alone does not prove the rendered
sun, moon, twilight, or clouds look correct; verify them in the target runtime.

Material / Surface's built-in procedural and natural presets need no assets or
custom-GLSL permission. Palette/motion edits update uniforms. Natural surfaces
apply color and bump before ordinary lighting; unlit materials get color only.
Relief changes normals, not geometry, collision, or shadows. Natural presets
default to constant-size object-aligned mapping; world mapping aligns adjacent
objects and object mapping retains legacy stretching. Only water animates among
the natural presets; it has no fluid simulation or scene refraction. Preserve
analytical gradients and filtered seams, and verify scale/orientation/distance
in rendered material QA. See `docs/OBJECT_COMPONENTS.md` and AI Dev's README.

### Prefabs and portable world saves

Prefab is the current product term; the durable Object Template filename,
`templates` compatibility projection, APIs, and events remain for older modules
and rollback builds. Definitions and placement support detached, linked,
nested, and variant Prefabs:

- Version-2 definitions hold one root and a parent-first graph of serializable
  nodes, transforms, components, asset dependencies, recorded internal
  reference paths, explicit external references, and preview/provenance data.
  Captures do not silently adopt an ineligible or cross-layer descendant.
- Placement preflights types, assets, permissions, positions, and IDs; assigns
  fresh world/component/action IDs; remaps recorded internal references; and
  defers component runtimes until the full graph exists. A child failure removes
  everything already spawned, and placement/removal uses one undo/redo entry.
- External reference handling is explicit:
  `externalPolicy: 'preserve' | 'clear' | 'resolve'` plus an
  `externalResolutions` map. Grid never guesses a target from its display name.
- Linked members retain definition/node provenance; roots retain stable node and
  component maps, source revisions, and property/structural overrides.
  Reconciliation preserves valid IDs and intentional removals, replaces each
  affected graph atomically, restarts runtimes only afterward, and uses normal
  owner-authoritative permission, persistence, replication, and undo paths.
- Nested mounts and variants retain layered definition/revision/base/mount-path
  provenance instead of flattening it into storage. Expansion rejects cycles,
  missing revisions, invalid mounts, more than 8 nested levels, or more than
  4,096 expanded objects. A definition keeps the latest 20 source revisions.
- Blob GC retention recursively includes every node, retained revision, nested
  dependency, and variant override. A `files:gc-keep` contributor must veto GC
  with `null` if its library is not ready to provide a complete keep set.

Portable world saves are versioned `.grid-save` JSON envelopes. Import validates
the envelope and snapshot, caps the UTF-8 file at 32 MiB, accepts only embedded
JPEG/WebP previews no larger than 640x360 and 64 KiB, and creates a new
independent local save ID/timestamp rather than adopting the exported record.
Creating/importing a save does not replace the world. Restore remains
owner-authoritative: only the active personal-layer owner with
`space:restore` may atomically replace the layer.

### Layer history

See [Subversion in Grid Desktop](docs/SVN.md) and run `npm run test:svn`
for the desktop SVN bridge. Keep read, merge and publication approvals separate.
Only the native host stages and submits a change. Preserve the operation
journal across failures so recovery cannot silently repeat a commit.
Check the previous path revision and the entire resulting Grid snapshot before
saving a receipt. Management operations use the same window-bound approvals.
The file cache never replaces a fresh SVN visibility check.

Personal layers keep a durable commit history: a content-addressed DAG of
entity/tree/commit objects in the existing blob store, with a per-identity index
in `layer_versions_<key16>.json`. See
[`docs/LAYER_SOURCE_CONTROL.md`](./docs/LAYER_SOURCE_CONTROL.md). Prefab
definitions keep the same kind of history on the same store, keyed by definition
id. The internal `history/HistoryService.js` registers providers by explicit kind
and unique index prefix. Each owner opens its own store and drains it on reload.
The Prefab twenty-snapshot ring remains the rollback-compatible projection.
Invariants that must not be relaxed:

- `history/History.js` decides which bytes are hashed. It canonicalizes the
  **complete persisted authored payload**; `_entityPropertyPatch` is a
  replication allow-list, not the persistence schema, and must never become the
  filter. Only the explicit `VOLATILE_FIELDS` list is stripped. Object keys sort;
  **array order is authored data** (component/action/waypoint order can change
  behavior), so only the entity map — an object keyed by id — is sorted.
- A commit reads its snapshot, world revision, and attribution set
  synchronously, writes every object before moving any ref, and clears
  attribution only after the refs document is durable.
- `_applyAuthoritativeSnapshot` is the single whole-world replacement path
  (rollback-safe replace, revision advance, signed `world-snapshot-replaced`,
  deferred-delta flush, `world:replaced`). World-save restore and history revert
  both use it; `_replaceLayerTransaction` alone leaves visitors on a stale world.
- Reverting moves history forward with a new commit rather than rewriting it,
  and refuses when a committed object is live in another layer instead of
  remapping its ID — remapping would destroy the lineage that later fork/merge
  work depends on.
- Applying part of a commit is per-object: each object goes out as an ordinary
  signed `layer-entity` delta, never as a whole-world replacement, and is
  *replaced* (remove + spawn with the stored record) rather than
  property-patched, so the complete authored payload comes back.
- Replace a live object with `spawn(..., { requiredId, replaceExisting: true })`,
  never by removing it first: a module may refuse the new one, or both.
- **The stored format is permanent.** The commit envelope never changes; anything
  an older build would misread is named in `needs`; unknown fields are written
  back; and an index from a newer build is view-only. A version that cannot be
  fully read says so, and is never treated as an empty world. One object can have
  `needs` too, and must when it refers to stored bytes other than in a `hash`
  field. Files of any type have to fit without a new format: see "Room for files
  of any type" in `docs/LAYER_SOURCE_CONTROL.md`. Read trees with
  `readTree()`, because long ones are stored in groups.
- Check commit kind, required features and store writability at mutation time,
  including API calls. Checkpoints preserve pending attribution for the next
  recorded version. A backup preserves distinct branches even at the same tip.
- Dependency and change set links identify other versions. They grant no
  authority or retention rights. Record an agent marker only, never its prompt.
  A file reference can go missing. Check the bytes before claiming that a
  backup holds them. Preserve historical objects when migrating a working copy.
- The Git layout in `HistoryGit.js` is frozen: the same version must always give
  the same Git commit, or existing backups can no longer be continued. Never
  regenerate `test/fixtures/history/`.
- Which attached files are on this computer is the one thing that can change a Git
  commit. `HistoryBackups.js` keeps what each saved or opened backup held, and that
  decides for versions already backed up. Record it only once a backup is saved, and
  make none when the record cannot be read.
- A version imported without a valid signature is always shown as unsigned.
- `shallow` lists versions this computer never received. Never add one that is
  kept here, and drop it once it arrives: the retention walk stops there, so
  cleanup could delete everything before it.
- The `retain` lists in the index segments are the GC root, because blob GC harvests
  `hash` fields from persisted documents and nothing else references a history
  object. `core.spaces` also contributes a `files:gc-keep` handler that returns
  `null` — vetoing the whole pass — when the index or a segment could not be read
  or is newer than this build.
- Index segments are rebuilt, so unlike the index they cannot carry a field an
  older build does not know. Any addition there makes that history view-only in
  older builds; put optional data in the index instead.
- A history lookup (a revision, an ancestor) walks as far as the history goes.
  Only a list for display takes a `limit`.
- Close a history store before a reload copies its state. What the old instance
  wrote afterwards would be lost at the replacement's next write.
- `core.storage.api.readFile` returns null for BOTH an absent document and a
  read that failed. Any caller that rewrites the whole document it read must use
  `readFileResult` and check `ok`; history does, because a failed read taken as
  "no history yet" would put a new root over every layer's refs.
- A bounded cache is never the only copy of an object. A live tree and an
  ID-space translation both name objects no commit contains; whoever built them
  passes them to the reader, because the object cache is a FIFO that evicts.
- Checkout moves head; revert records a forward commit. Committing after
  checking out a branch must extend that branch, and checkout refuses over
  uncommitted work unless explicitly forced.
- A fork keeps entity IDs and changes only actual collisions (against loaded
  *and* persisted layers), to `<original>~<8 hex>` — IDs are the lineage merge
  matches on, so never store a separate table. Match a fork to its source by
  owner, version, and shared objects, never by layer number.
- A merge treats both sides deleting as agreement and delete-versus-modify as a
  conflict; it merges space components and layer metadata too, not only entity
  hashes; and unresolved conflicts stop it rather than defaulting to a side.
  An imported branch is recorded as an `incoming` ref, which is both the
  review queue and the retention root that keeps GC off an unreviewed proposal.
- A Prefab commit's snapshot excludes `revisionHistory` and the thumbnail: the
  ring inside a commit would put every earlier revision in every commit. A
  variant merges its *overrides*, not nodes it does not have, and an override
  whose path the base itself changed is a conflict rather than a silent
  overwrite, inside nested Prefabs too. Compare a variant with its base applied:
  its own `nodes` are empty. An imported version-1 definition always becomes a copy, because that
  shape carries no author and the authority check would treat it as the
  receiver's own.
- Git backups are the only way to share history as a file. An import is untrusted:
  a version keeps its identity only when its files rebuild the hash it names, keeps
  its author only when the signature over that hash checks out, and never replaces
  a signature already held. Extra lines in a Git commit message are normal, not a
  reason to doubt it. Importing never touches a world.
- A shortened backup names the ancestors it stops at. They are recorded as
  `shallow` so the fail-closed retention walk can tell it from a corrupt one.

## Managed Windows and UI

Use `core.ui.api.createWindow()` rather than inventing a new floating panel. A managed window has standard chrome, focus, drag, resize, scrolling, and a control that places it in 3D as a `core:window` entity.

Any window that can be placed or restored must register a stable kind:

```javascript
const ui = grid.modules.get('core.ui');
const unregisterWindowKind = ui.api.registerWindowKind('example-panel', (params) => ({
  title: 'Example',
  content: buildFreshContent(params),
  width: 420,
  height: 520,
  resizable: true
}));
ctx.use(unregisterWindowKind);

ui.api.createWindow({
  kind: 'example-panel',
  params: { recordId },
  ...buildOptions({ recordId })
});
```

Window kinds deliberately have no owner field and are not purged automatically
when their producer unloads. `registerWindowKind()` returns a token-aware
disposer that resolves the current `core.ui` manager after a UI reload and
cannot remove a newer builder; always give it to `ctx.use()`. The disposer
closes desktop windows of that kind and detaches placed live views while leaving
their placeholder anchors intact. Builders must create fresh DOM and tolerate
referenced entities/modules not being ready yet. Unknown kinds remain
placeholder panels.

For a clean core reload, `WindowManager.captureDesktopSession()` retains up to
64 registered, unplaced windows in stacking order, including geometry,
minimized/maximized state, privacy choice, and body scroll. A producer may add
serializable `captureReloadState()` to its options; its builder receives
`{ restoring: true, reloadState }`. Keep credentials/grants out of this data.
Missing/invalid/oversized records are skipped, and matching boot-opened windows
are reused once. Placed windows restore through their world records instead.
Ordinary browser panels carry tabs and active index but exclude incognito and
sign-in flows. Live guests, unsaved forms, media, and arbitrary DOM do not survive
this clean boot; this mechanism is separate from module HMR state carry-over.

Destructive or privileged UI actions must await `core.ui.api.confirm(options)`.
Pass a lifecycle `signal`; cancellation, replacement, UI loss, or unload resolves
false. After approval, re-resolve live modules/targets and recheck permissions,
revisions, and destructive scope. A confirmation is not authority to mutate a
different object, changed file usage, or a replacement module instance. See
`ConfirmationDialog.js` and `test/confirmation-actions.test.mjs`.

Public and private placement have different serialization boundaries:

- A public `core:window` anchor stores the real `kind` and serializable
  `params`, so persistence, replication, or a UI hot reload can reconstruct the
  view for eligible peers.
- A private placement still uses a shared spatial anchor, but that anchor has a
  generic title and `core:private-window` kind, a `private: true` marker, and no
  real params. Only its owner keeps the real kind/params in profile-local
  `privateWindowPlacements:v1` storage; foreign clients cannot adopt the live
  view or learn reconstruction data from the entity snapshot.

Preserve these CSS3D invariants introduced with the in-space viewer work:

- The window's flex layout belongs in the `.grid-window` stylesheet class. Three's CSS3DRenderer writes `element.style.display`; an inline `display:flex` will be erased during placement and content will clip.
- The frame keeps `overflow:hidden`; the body uses `flex:1`, `min-height:0`, and `overflow:auto` so resized content scrolls.
- Placed-window wheel input is intercepted in capture phase and re-hit-tested by `WindowManager`. Do not let world zoom/drag handlers consume a wheel aimed at window content. Content that zooms on Ctrl + wheel or a trackpad pinch sets `data-grid-window-wheel-zoom="true"` on the element that listens, or a placed window scrolls it instead; `data-grid-window-wheel-control="true"` is for content that owns every wheel gesture.
- A tab strip inside a window goes through `ui/TabStripScroll.js`: give the strip `overflow-x:auto`, keep its tabs from shrinking below their labels (`flex:1 0 0; min-width:max-content` where the row divides evenly, `flex:0 0 auto` otherwise), and call `enableTabStripWheelScroll(strip)` so the wheel reaches tabs a resize pushed past the edge — Chromium, unlike Firefox, does not turn a vertical wheel into horizontal scrolling on its own. The marker attribute it sets is also how `WindowManager` recognises the strip on the placed-window wheel path, where the strip's own listener never runs. A panel that rebuilds its strip should read `captureTabStripOffset(oldStrip)` before the rebuild and pass the result to `restoreTabStripOffset(newStrip, offset)`; where the user scrolled to outranks revealing the selected tab, and a strip scrolled to its left edge is a position to restore, not a missing one. Pass `null` for the renders where the selection should win instead — a first render, or one that switched tabs, since a tab chosen from outside the strip can sit past its right edge.
- Keep the native resize handle usable for placed windows and verify both desktop and 3D forms.
- `contentPadding:false` creates a clipped inner `win.frame` inside an
  overflow-visible placement host, with exterior edge/corner grips. Native frame
  resizing synchronizes the host. Browser guests also use
  `guestResizeClearance:true`; the gap outside the frame is not content or a
  resize target. Preserve both hit-testing and maximize behavior.
- Store UI listener functions and implement `destroy()`; core UI destroys components in reverse creation order during hot reload.

Managed widgets use a different, owner-aware registry. External modules must
register a namespaced kind with `{ owner: grid.moduleId }`, give the returned
disposer to `ctx.use()`, and create instances with stable IDs:

```javascript
const unregisterWidgetKind = ui.api.registerWidgetKind(
  'com.example.status',
  buildFreshWidget,
  { owner: grid.moduleId, defaultPlacement: 'top-right' }
);
ctx.use(unregisterWidgetKind);
ui.api.createWidget({
  id: 'com.example.status',
  kind: 'com.example.status',
  params: { channel: 'main' }
});
```

`WidgetManager` rejects another owner unless `replace: true` is explicit,
purges kinds and instances on owner unload, and carries foreign definitions
through a `core.ui` reload. A UI reload replaces every widget handle, so do not
cache `core.ui`, the manager, or a handle; resolve the live instance by stable
ID through `grid.modules.get('core.ui')?.api?.getWidget(id)`.

The manager persists visibility, collapse, six-region placement/order, free
coordinates, movement lock, and corner slot by stable instance ID under
profile-local `widgetLayout:v1`. Small circular controls should use the shared
four-corner ordered slot model (`top-left`, `top-right`, `bottom-left`,
`bottom-right`, with base/horizontal/vertical positions) so occupied slots are
skipped and resizing stays coherent — but a `cornerSlot` **default** only suits
a control that ships visible. A slot is held by every instance that names it,
on screen or not, so a family of launchers that ship hidden must default to a
`defaultPlacement` region (only visible widgets take up room there) and keep
`cornerSnapping` for docking after a drag; see `WindowLauncherWidgets`. Hiding
or removing a launcher does not erase its saved layout. Any hideable
configurable widget must remain listed in Cyberdeck → Settings → UI → Buttons
or Panels so the user can re-enable it. Button rows expose visibility only;
keep saved corners, free positions, and groups when toggling them. Panel rows
retain their screen-region selectors. Settings → UI → General contains Reset All
for the UI preferences and shipped widget layout/visibility. Saved `widgets` and `ui:all` ids migrate to `ui:general`.

Mobile window title bars and circular controls use pointer-owned drags: unrelated
fingers must neither move nor release them. Preserve body scrolling/text selection
and title-bar button actions. A circle activates only on a tap; crossing the drag
threshold suppresses activation. Microphone release, cancellation, focus loss,
page hiding, or starting a drag ends hold-to-talk; keyboard dragging releases
its editable focus. Cancellation, lost capture, hiding, disposal, closing, and
minimizing must end the applicable drag. Reflow circular controls from settled
layer dimensions and safe-area bounds after rotation, retaining corners/groups;
zero-sized hidden layers must not overwrite saved positions. Dispose pending
layout frames and observers on teardown.

Circular launchers and panel widgets deliberately live in two sibling layers.
Corner-snapping circles use `grid-circular-widget-layer` below desktop windows;
panel widgets remain in `grid-widget-layer` above them. Route free-positioned
widgets back to the layer implied by their kind, and measure visible rendered
widgets across both layers when avoiding overlap. Hidden, collapsed, or
grouped-away widgets have no occupied rectangle; do not infer obstruction from
their saved placement or assume `#grid-widget-layer` contains every widget.
The circular layer and its expanded group fans stay below desktop windows.
Use native pointer hit targets: a window-covered portion must never reveal or
interact with a button, while exposed portions remain usable. Auto-hide
footprint/edge checks also respect windows, panels, menus, modal backdrops, and
pointer-event passthrough. Do not promote the layer above windows on hover.

A grouped circular member names `groupLeadId` instead of reserving its own
corner slot. Open groups may reorder members by dragging along the pop-out lane;
persist the resulting sequence and emit `widget:group-order-changed`. Dragging
away from the lane ungroups the member. Mobile uses folder groups by default;
desktop keeps the original actionable lead unless **Cyberdeck → Settings → UI →
General → Folder button groups on desktop** (`desktopFolderButtonGroups`, default
`false`) is enabled. This preference must not override mobile's folder layout.
In folder mode the closed group previews its lead's action under a separate
toggle; expanding leaves a folder at the anchor and
reveals the original lead action in the first pop-out slot. The toggle never
runs that action. Keep the actual action DOM/listeners intact, make its closed
preview inert, and reserve the extra expansion slot when checking collisions.
Touch opens/closes by tapping the toggle and dismisses by tapping outside.
Drags follow only their initiating pointer. Secondary touch taps must remain
actionable while another finger holds navigation, without a duplicate click.
Changes to the desktop preference or primary-pointer type refresh presentation
without rewriting saved group membership, positions, or order.
Do not remove a launcher merely because its window opened:
the same control must close, restore, or retract that window and keep its group
stable.

The optional **Auto-hide buttons** setting is presentation only and applies to
small circular controls on fine-pointer desktops. It must not rewrite widget
visibility, placement, order, grouping, corner slots, or saved layout. Tucked
controls reveal from their original footprint, the nearest edge corridor, and
either adjoining edge near a corner; focus, active drag/reorder, pressed
pointers, and an open context menu keep shown controls stable. Coarse pointers
disable the behavior, CSS honors reduced motion, and `ButtonAutoHide.destroy()`
removes its edge layer, timers, listeners, and classes.

Component-editor property rows are inert `div[role="group"]` containers, not
wrapping labels. Clicking a heading, description, or blank row space must not
activate the first range, checkbox, or color control. Every leaf input/select/
textarea still needs its own accessible name, normally through the visible
label's `aria-labelledby`.

`core.input.api.triggerAction(action)` runs an action's listeners without a key
press, and `hasActionListeners(action)` reports whether anything would answer.
An on-screen control that stands in for a keybind must go through these rather
than call the owning module's toggle directly, so button and key stay one path
and a rebound or cleared key changes nothing.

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

A module's own entry points live on that same row through
`core.ui.api.registerModuleAction(action, { owner: grid.moduleId })` — the same
owner/disposer/hot-reload contract as Help pages. The top action (`primary`
first, then `order`) becomes a launch button on the row and every action
appears in the row's right-click menu, so "open this module's main window"
is one click from where the module is managed. `run()` receives no arguments,
must close over the module's own scoped grid, and is refused while the owner
is paused; failures are contained and reported as a notification.
Registrations are bounded to 12 per owner and refused past the bound — never
trimmed at render, so an accepted action always has an entry point.

Help claims every link a page renders (`HelpMenu._helpLinkTarget`): `#help/<id>`
navigates the manual, a bare `#section` scrolls inside the page being read, and
http/https/mailto go through the shared outbound policy in
`ui/OutboundLinks.js` — the same one previewed Markdown uses. Anything else is
refused. Never let page markup reach the document's own navigation: an unclaimed
href replaces Grid itself. Electron's main-window opening policy separates
prepared broadcast output from ordinary HTTP(S)/same-origin blob windows. The
latter have an empty preload and no webviews. HTTP(S) opens create a separate
native window in the profile's hardened desktop-browser session; cancelling
the native popup is necessary because Electron 43's pre-created WebContents
ignores session/partition overrides. Both device permission paths use the
existing site-consent policy. Blob viewers retain their creator session for byte
access and native PDF rendering. Navigation stays on the original blob, with a
subframe exception for Chromium's built-in PDF viewer. File opens use `noopener`
and an inert MIME allowlist: active document source is plain text, unknown binary is
download-safe, and raster images/audio/video/PDF keep their native viewers.
Ordinary children retire when their owner document navigates, its renderer exits,
or its window closes; same-document and subframe navigation keep them alive.
`noopener` alone does not isolate same-origin file scripts from Grid storage.
Keep Help links on the shared outbound policy rather than relying on the native
window fallback.

Interface artwork comes from one semantic icon layer
(`ui/icons/IconManifest.js`). Feature code names an icon by what it means
(`iconToken('placeInSpace')`, `setGridIcon(el, 'placeInSpace')`) or passes the
`grid:<name>` token into any icon slot; shared renderers turn the token into
accessible SVG and leave unknown strings as text. Add or remap a name in the
manifest, list it in `GRID_ICON_GROUPS`, then regenerate with `npm run
generate:icons` — never import the underlying Tabler catalog,
hand-write path data, or reintroduce emoji in a feature module. The in-app
catalog is Help → Icon Reference (a live page built from the manifest); the
contract is in `docs/ICONS.md`.

User settings live in the Cyberdeck, not the Escape menu. The deck's Settings
tab (`ui/SettingsView.js`) holds seven sub-tabs — General, Keybinds, Hardware,
Permissions, UI, Module Settings, and Graphics — and the
selected sub-tab round-trips through the window's `settingsTab` param like
`dataTab` does. Modules contribute their own section with
`core.ui.api.registerSettingsSection(section, { owner: grid.moduleId })`, which
follows the same owner/disposer/hot-reload contract as the Help registry and
stores no values of its own. The Escape menu (`ui/MainMenu.js`) owns the
profile session panel and shortcuts for Settings and New Window; add settings
to the deck rather than growing it back. Every settings control saves itself
when it changes or loses focus, and disposing a pane commits a value still being
typed; do not add a pane-level Save button. Lowering the remote cache cap is the
one exception that asks first, because it deletes cached files. The search field
above the sub-tabs is fed by `ui/SettingsSearch.js`: a new built-in control needs
an entry there with its visible label and the words people use for it, and a test
renders the panes and fails when one is missing. Keys, widgets and module sections
are indexed from their registries. File → New Window and the Escape
shortcut use the same main-process window factory and existing server, with an
explicit profile-picker action so remembered unlock cannot choose an account.
Windows menu-bar visibility is an installation preference in Electron's
`window-preferences.json`, applied to all Grid windows and changed from
Settings → UI → General; it is not profile storage or a browsing-window setting.
`ProfileManager` merges profile-index edits against its last saved snapshot
under a shared Web Lock, so stale native windows preserve other accounts and
cannot resurrect deleted descriptors. Profile deletion uses the same commit path.
The one setting that cannot live there is startup discoverability: it has to be
decided before a session exists, so the profile picker's switch and
`--discoverable` write it directly (see `docs/PROFILES.md`).
Sections with `system:true` or `data:true` route to the top-level System or Data
page, including foreign module sections; preserve classification across
`core.ui` reload. Dispose the old pane on tab change/close so key capture,
polling, pending confirmations, and async device work cannot outlive it. Saved
`sound` and `widgets` tab IDs map to `hardware` and `ui:general`. A saved
Data → Previews view redirects to Settings → Graphics, which owns
rendering/shadow quality and avatar/model/image budgets. Permissions uses
`electron/system-permissions.js` for bounded status and fixed macOS Settings
IDs; it accepts no arbitrary URL/pane and never treats an unknown status as a
grant. Folder permission status and the operating system's Local Network
permission truth still require manual OS inspection. Nearby Peers separately
reports bounded runtime discovery diagnostics and may offer the fixed macOS
Local Network Settings destination; do not present those transport observations
as a definitive OS permission grant.

### Shared browser boundary

`core.browser:shared` is an opt-in, owner-authoritative managed-window kind, not
a mode of an ordinary browser panel. The Electron owner hosts the one real page;
eligible colocated viewers receive its active guest as WebRTC video/audio and,
when the owner enables the global Control switch, may send bounded page input.
Clicking Share from a private panel opens its current URL in a new temporary
shared session. It never converts the private panel, exposes its history, or
reuses its cookies.

Only this descriptor may enter the public, persisted/replicated anchor:

```javascript
{ version: 1, shareId: '<opaque id>', generation: '<opaque id>' }
```

The URL (including query/fragment), history, tab state, cookies, Electron
partition, and surface ID stay owner-local. SDP/ICE, live/control state, and
input are targeted transient signed messages. Accepted viewers see only the
guest's page pixels/audio, not the owner's Grid address bar or tab strip.
Duplicating an anchor mints a fresh descriptor and does not copy browsing
state.

Hosting requires Electron and a placed world anchor. Plain-browser clients may
view but cannot host. Before accepting a viewer or continuing input, the owner
rechecks active colocation, permission to visit the anchor layer, signed actor,
freshness, share generation, host lifecycle, and current negotiation/input
generation. Owner IDs on signaling must match the anchor owner. Sequence and
per-actor rate limits reject replay and floods; Electron independently checks
the exact surface/descriptor/actor/generation/sequence and input shape before
CDP dispatch. Pointer coordinates stay in `[0, 1]`, wheel deltas are clamped to
`[-1000, 1000]`, key/code strings are bounded, and each actor/input generation
is limited to 120 accepted inputs per second. `Escape` always returns focus to
Grid and is never forwarded. Control is a strong, global grant to every
eligible viewer, not a per-viewer permission; do not enable it on sensitive or
authenticated pages.

Capture uses an exact-frame, exact-surface, owner-bound, one-shot Electron grant
consumed by the immediately following `getDisplayMedia()` call and expired
after five seconds. Capture requests target 20 fps with a 30 fps maximum and
select that guest's video/audio frame rather than the desktop or system audio.
Each shared guest uses a fresh non-persistent hardened partition, never a
private-panel or pop-out jar. The main process forces sandbox/context isolation,
no Node/preloads/nested webviews/plugins/insecure content, web-only network
schemes with loopback blocking, denied downloads and
device/media/location/display-capture permissions, and only the small page
behavior permission set. Guest JavaScript has no Grid bridge.

Retraction, pause, active-tab/surface changes, capture failure/end, loss of
colocation or layer access, renderer-generation close, real unload, and window
close fail closed: capture, peers, and input authority are revoked before stale
state can be reused. A UI or browser-module hot reload may reconnect a surviving
anchor while carrying the owner's paused/control choice, but it must not revive
stale negotiations or page state. Persisted descriptors do not recover URL,
credentials, or the live session after teardown.

Current limits are part of the contract: public STUN but no TURN relay, no
recording, shared clipboard, file transfer, per-viewer control, or shared
session recovery. See `docs/SHARED_BROWSER.md` for the detailed signing,
generation, capture, input, and two-client verification matrix.

### Screen Share and remote desktop boundary

`core.desktops:share` is a public, owner-authoritative managed-window kind for
an explicitly chosen OS window or display. Use `share [window|screen]`;
`screen-share` and `window-share` are dedicated mode-specific commands.
Future remote desktop support should use a generic core controller for shared
connection/session management, configuration, and control lifecycle. External
modules should extend it with provider adapters and unsupported capabilities;
keep provider-specific logic out of Screen Share. The controller, provider
extension API, and generic native launch/input bridge are not implemented today.

The public anchor uses the same narrow descriptor shape shown above. Source id,
source type, application/window title, thumbnail, and capture stream object
remain owner-local and never enter entity params or signaling;
only encoded media tracks cross authorized peer connections. Electron main owns
the real `DesktopCapturerSource`; renderer code receives only an opaque
selection bound to the exact Grid window, renderer generation, share id, and
generation. Restored or duplicated anchors must come back without a source and
must never silently resume desktop capture.

Owner-local metadata is not pixel redaction: passwords, connection IDs,
notifications, or any other content visibly rendered inside the chosen source
are part of the stream. Picker copy and documentation must make that distinction
clear.

Shared browser and Screen Share must use the single broker in
`electron/display-capture.js`: an Electron Session has only one
`setDisplayMediaRequestHandler`, so a second independent handler would overwrite
the first feature's policy. Both paths prepare an exact-frame, one-shot,
five-second grant immediately before `getDisplayMedia()`. Desktop capture
targets 1280×720 at 20 fps (1920×1080/30 fps maxima), and
excludes Grid's own application windows from the native window picker.
Picker concurrency is one modal per owning Grid window, across all share
descriptors. Screen sources require a bounded, nonempty Electron `display_id`
that stays main-process-only. Window source capabilities authorize one actual
capture because native window handles are recyclable: pause, capture loss, or
UI/module/renderer reload must clear the selection and require another explicit
choice. A screen selection may be reused only while its stable display identity
still matches.
On Wayland/PipeWire, enumerate through the portal once, confirm that exact
source, and pass it directly to capture without re-enumeration. Portal sources
are one-shot, including displays; pause, loss, or UI/module reload requires a
new choice. Portal UI may choose either source type despite a dedicated shortcut.

Computer audio defaults off and requires explicit selection-time confirmation;
it can include other applications even when sharing one window. Bind audio to
the confirmed main-process selection so prepare cannot upgrade a video-only
grant. Windows, macOS 13+, and Linux support it: macOS 13–14.1 selects
ScreenCaptureKit, macOS 14.2+ uses CoreAudio Tap, and Linux enables PulseAudio
loopback (including pipewire-pulse). macOS 12 stays video-only; never fall back
to microphone capture. Keep owner preview muted and viewer mute/volume local.
Denied or missing/ended audio stops acquired media and reports failure; silence
alone does not. Mock tests cannot establish native audio or portal behavior.

The owner previews the stream in 2D or 3D and operates the original native
window. Every remote viewer is view-only: the viewer does not emit input and the
host transport independently refuses to enable it. `desktopCapturer` supplies
pixels, not external-window input injection. Any future controller or provider
input backend needs its own explicit consent and narrowly scoped host
integration. See `docs/SCREEN_SHARING.md`.

## Files, Media, Models, and PDF

File entities synchronize metadata manifests; bytes are keyed by SHA-256, stored locally, transferred in chunks, verified, and re-seeded by downloaders. Never embed large file bytes in entity snapshots.

Joining a space is expected to bring its content with it, and every downloader
is also a seed. These rules hold together and should not be relaxed one at a
time:

- The default data policy auto-downloads remote files (`autoDownload: 'always'`),
  bounded by `remoteCacheCapBytes` and `cleanupAfterDays`. Remote placeholders
  stay visible either way; Cyberdeck → Data still offers Never/Small.
- **Every owned layer assumes custody, not only one that is loaded or being
  rendered.** A visitor who drops a file into an unloaded layer still reaches
  the owner: the accepted cold delta persists its manifest and emits a
  metadata-only custody event while the uploader is connected; `core.files`
  independently verifies that exact id/hash against the owner-authoritative
  live or persisted layer before queueing it. Required owner custody is durable
  layer data, so Never/Small auto-download preferences and the remote-cache cap
  do not turn an authorized edit into a metadata-only missing file. The layer
  is not loaded merely to fetch its bytes. For a loaded layer, the ordinary
  `FileEntity` path still runs. In either case the request names the *file's*
  layer rather than the camera's — `_transferSpaceBindingForFile` resolves the
  live entity layer through `core.spaces` `getEntityLayerId`/`getLayerContext`,
  or its recorded cold-layer binding when no entity exists — so the provider is
  asked to authorize the space it actually signed its capability for, and the
  bytes are filed under that layer's space key (`owned` for a layer you own,
  which is also what keeps cache cleanup off them). Standing in a layer still
  takes priority: the rendered layer drains
  first, and background traffic holds at most `MAX_BACKGROUND_AUTO_DOWNLOADS`
  of the shared `MAX_CONCURRENT_AUTO_DOWNLOADS` slots. Admission control is not
  enough on its own, because a download is classified by the layer its file is
  in — leaving a layer turns transfers that are already running into background
  ones, still holding their slots. So when foreground work is waiting and
  background downloads have outstayed `MAX_BACKGROUND_DOWNLOADS_UNDER_DEMAND`
  (the reservation proper, which may be zero), the newest yields: it pauses,
  keeping its durable partial, and goes back on the queue to resume later.
  Only automatic downloads yield — one the user asked for by name is never
  demoted for walking somewhere. The parked-wait sweep applies the same order,
  reservation, and yield. Retention follows
  the same widening — `clearOldRemoteData` keeps every loaded layer's hashes
  via `_collectLoadedSpaceFileManifests` — while authorization deliberately
  keeps using the narrower current-space collector.
- A download asks candidates in likelihood order — the recorded uploader, the
  host of the space the *file* is in, then peers `core.presence` reports as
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

Files from the user's computer go where they are aimed. A drop on the world, or
the world menu's **Add Files…**, places them. A panel that takes files itself
marks its content with `data-grid-file-drop`, and the world's full-screen drop
overlay stands aside over it. The value `window` claims the whole surrounding
window, title bar included; use it only when the panel really handles a drop
anywhere in that window, as Inventory does. Inventory
stores such files without creating an entity (`storeFile` / `storeDirectory`),
because a placed file in a shared space is downloaded by everyone there: a drop
aimed at Inventory must never fall through to the world. `files/ComputerFiles.js`
owns drop snapshots and the system picker; open the picker synchronously from
the click. After bytes are stored, `core.files` emits `files:storage-changed` on
the module bus so catalog views refresh.

Deleting something the user made goes through `core.storage.api.trash.discard`,
which checks a full copy before it calls the caller's `remove`. The owning module
exposes `restoreTrashItem`. Grid Editor never writes to a real folder except from
an explicit save or file action. Read [docs/GRID_EDITOR.md](docs/GRID_EDITOR.md)
before changing either.

Everything placed in front of the user goes through `planBatchPlacement`
(`entities/BatchPlacement.js`): rows run across the viewer's sight line and a
group moves aside when its spots are taken. Do not add another fixed offset.
Flatland keeps world-axis rows.

An open folder's items are laid out by `layoutFolderShelf` in the folder's own
space and follow its position, rotation, and scale every frame
(`DirectoryEntity._carryChildren`). An item moved by hand keeps its new place on
the shelf. Drops are captured by `capturesPoint`, not by a radius around the
folder.

`FileEntity` supports images, video, audio, documents, code/text, archives,
GLB/GLTF/VRM/OBJ/STL/PLY/FBX models, and PLY/SPZ/SPLAT/KSPLAT/SOG/RAD Gaussian
splats. Model parsing is asynchronous, so keep the placeholder and failure
fallback valid. Media elements are lazy, and spatial audio uses the listener
exposed by `core.audio`.

Player VRM avatars use a narrower contract than ordinary model files. Import
accepts only a self-contained, uncompressed `.vrm` GLB with no external URIs.
Each viewer applies separate configurable source/accessor/texture/rig budgets:
the default source ceilings are 512 MiB for its own avatar and 32 MiB for remote
avatars, with validation before download where metadata permits. The profile
stores bounded content metadata and camera-orbit origin by content hash; the
bytes remain an Inventory/file blob. Equipping a VRM automatically shares only
that file and its selected fallback with strictly colocated peers. Signed
`purpose: 'avatar'` file requests go only to the avatar's owner, who checks the
current selection, space binding, visit permission (when hosting), and blocks
before serving each chunk and after storage awaits. Ordinary file authorization
and re-seeding remain separate; cached avatars confer no new sharing authority.
Viewer avatar/download budgets still apply. Never place avatar bytes or
reusable transfer capabilities in presence. Presence separates infrequent
appearance from motion ticks.

A primary VRM may name one lighter fallback VRM, with the identity disc as the
final fallback. Missing primary bytes keep the fallback mounted and trigger
bounded retries so a later authorized transfer can replace it; size, integrity,
format, or budget failures are permanent for that selection and must not retry.
Pause, forced-disc policy, replacement, profile change, module reload, and
entity teardown release active and late-arriving leases. First-person fading
and the orbit origin are viewer-local presentation and never mutate the shared
avatar rig. See `docs/VRM_AVATARS.md`.

The space **Users** component's **Force identity discs** option is likewise
presentation policy for the active layer, not a profile edit. It suppresses
VRM acquisition, releases live VRM leases, and restores each user's latest
selection when the policy, component runtime, or space ends. Owner-signed role
hints may exempt admins/editors and a bounded public-key list may exempt named
users, but those hints grant no access, edit, or administration authority;
unknown roles remain forced to discs and every exempt VRM still obeys the
viewer's resource limits. Overlay layers do not impose this policy.

Gaussian splats are continuous renderer-backed sources, not cloneable mesh
templates. Every live lease owns an independent source and releases it without
invalidating other leases; node-path extraction/description must refuse rather
than pretending the radiance field has a mesh hierarchy. All splats share the
scene's Spark renderer, which draws before authorable transparent content and
writes depth so later media, particles, labels, and DOM punches can order per
pixel. Preserve the explicit splat budget and the worker decode boundary.

Apple mobile devices, including desktop-UA iPads, use a conservative 128 MiB
per-asset working-set policy: a compact accumulator, native LOD, and
deterministic SPZ reduction before decoder output crosses to the main thread.
Status distinguishes source and rendered splat counts. The SPZ shader adapter
also decodes extended splats through local GLSL `out` variables before assigning
struct members; Safari/ANGLE rejects the direct-member form. Keep both policies
covered when changing Spark, SPZ, shader compilation, or asset budgets.

File and Inventory thumbnails are passive, local-only views. Query reference
status with `verifyReference: false`, lazy-load image/video previews only while
visible, use `?preview=1` for lightweight reads, keep video muted with metadata
preload, and disconnect observers/media on teardown. Preview reads must not
advance blob `lastAccessAt`; an explicit refresh/recovery action owns expensive
reference revalidation.

Text, JSON, and PDF files open in managed `file-viewer` windows through `WorldInteractions`. The PDF reader is `ui/PdfView.js` (layout and search arithmetic in `ui/PdfViewModel.js`, loading in `files/pdfDocument.js`), shared with the editor's preview. Images have an in-space visibility toggle; audio/video normally play on their entity with `MediaControls`.

PDF/Electron constraints are deliberate:

- Use `pdfjs-dist/legacy/build/*`, and keep using it after the Electron 43 bump.
  Two separate floors are in play and it is worth being precise, because a
  vaguer version of this rule was previously misread as describing a violation:
  - `pdfjs-dist` 6's **modern** build ships untranspiled and unpolyfilled
    (`SKIP_BABEL`), so its real floor is roughly Chrome 147 — `Math.sumPrecise`,
    `Map.prototype.getOrInsertComputed`, `Uint8Array.fromBase64`, `Promise.try`.
    Below that, `getDocument()` **hangs instead of rejecting**, which is why the
    watchdog in `files/pdfDocument.js` is load-bearing.
  - The **legacy** build's own declared floor is Chrome >= 125 (pdf.js
    `ENV_TARGETS`); it adds core-js polyfills but does not transpile syntax.
  Chromium 150 clears both, so the modern build would now technically run in
  Electron — but Grid also runs in whatever browser the user has, and that
  build has no polyfills at all. The legacy pin is what keeps the browser path
  working, so it is not an Electron-version workaround and does not expire with
  one. Gate any future switch on the *runtime's* Chrome version, never on
  "we upgraded Electron".
- Text selection and search need `getTextContent()`, which needs `ReadableStream`
  async iteration (Chrome 124) and throws below it. A page without a text layer
  must still be drawn.
- Only pages near the visible part are in the DOM, drawn one at a time and
  released by a pixel budget. A page only costs pixels once it is drawn, so room
  is made just before each canvas is allocated. Never cap the page count.
- Position pages from `scrollTop` and the computed layout, never
  `getBoundingClientRect()`, which is projected in a placed window. Moving a
  window between 2D and 3D resets its scroll without a scroll event; the reader
  restores it. A reader ends with its window's `onDispose`, not on disconnect.
- Importing the legacy build installs core-js polyfills onto the renderer's
  globals (`Promise.try`, `URL.parse`, `Set.prototype.union`, …). Since pdf.js
  is dynamically imported only when a PDF opens, nothing outside the PDF path
  may rely on those globals — they appear only after a user opens a PDF.
- Keep PDF.js dynamically imported so it does not enter the initial renderer bundle.
- `vite.config.js` copies `cmaps`, `standard_fonts`, `wasm`, and `iccs` to `dist/pdfjs/`. Preserve those URLs or scanned/print PDF images may silently disappear.
- The production app must stay on HTTP, not `file://`, so workers and runtime assets load.
- Keep `plugins: true` in Electron while the browser PDF iframe remains the watchdog fallback.
- Test real PDFs containing images, not only generated text PDFs; verify open, scroll, resize, place in 3D, close/reopen cache, and fallback behavior.

## Profiles and Local Data Boundaries

Modern full profiles and passwordless guests both use an unlocked generated
profile ID for server documents and `grid-profile-<id>:` browser preferences.
The `?profile=<name>` query is only an old localStorage
`grid-<name>` identity/migration selector; never use it as a modern isolation or
authorization boundary. Guests have the same signed identity and scoped data as
full profiles, but their vault has no secret and may be upgraded in place. A
profile password encrypts only the identity vault, not worlds, messages,
settings/preferences, Plaza state, or content-addressed blob bytes.

Desktop full profiles can opt into password-free timed reopen (5 minutes to
24 hours). Enabling it verifies the current password and seals the derived vault
key through Electron OS secure storage; no password or key goes into ordinary
preferences. Linux `basic_text` and unavailable secure storage fail closed.
The timer starts on clean quit, and main consumes a credential before returning
it; successful unlock re-arms it. Crash residue, expiry, backward clock changes,
or corruption require a password. Explicit guest/picker actions still win.
Switch Profile can authorize reuse within the same process; Lock revokes all
session credentials, and profile deletion revokes its credential. Preserve the
distinction in `ProfileManager` and `electron/timed-profile-unlock.js`.

Deliberate renderer reload has a separate Electron-process-only continuity
handoff. A full profile arms its already-derived vault key for the exact native
window and exact `http://localhost/...` address; the next main-frame navigation
may consume it once within 60 seconds, then `ProfileManager` decrypts the vault
again and revalidates the identity before activation. Nothing is written to
disk, URL, localStorage, or sessionStorage, guests/action URLs cannot arm it,
and app restart cannot retain it. Lock, switch, delete, close, navigation away,
redirect, failed load, repeated navigation, renderer crash, address/window
mismatch, expiry, or failed vault validation revokes and zeroes the key. Keep
this boundary distinct from the longer timed-reopen credential and the
presentation-only core-reload handoff.

Escape → Delete Profile is intentionally destructive and two-step: the user
must type the active display name with exact case and separately choose **Yes,
delete profile**. The manager first shuts the engine down so modules can flush
spaces and message history, then removes that profile's identity vault,
profile-scoped server documents, index entry, and browser preferences before
returning to the picker. It does not directly remove machine-wide
`plaza_state.json` or shared `blobs/`; normal cross-profile reference/cleanup
rules own those. Keep the exact-name check in both UI state and
`ProfileManager.deleteCurrentProfile()`.

## Storage and Network Server

The Express backend and WebSocket router share one HTTP server. When a static directory is supplied, it also serves the built renderer.

Storage routes:

- profile documents: `POST /api/storage/save`, `GET
  /api/storage/load/:filename`, `DELETE /api/storage/file/:filename`, and `GET
  /api/storage/list`
- native-reference jobs: `POST /api/storage/references/jobs`, then `GET` or
  `DELETE /api/storage/references/jobs/:jobId`
- missing-file recovery observation/cancellation: `GET` or `DELETE
  /api/storage/recovery/jobs/:jobId`
- complete blobs: unknown-hash `POST /api/storage/blob`, verified known-hash
  `POST /api/storage/blob/:hash`, `GET`/`HEAD /api/storage/blob/:hash`, and
  `GET /api/storage/blob/:hash/status`; explicit retained-reference repair uses
  `POST /api/storage/blob/:hash/revalidate`, and Grid-local deletion uses
  `DELETE /api/storage/blob/:hash`
- blob accounting/deletion: `POST /api/storage/blobs/gc`, `GET
  /api/storage/blobs/stats`, and `POST /api/storage/blobs/cleanup`
- resumable downloads: `GET /api/storage/partial/:hash`, `PUT
  /api/storage/partial/:hash/:seq`, `POST
  /api/storage/partial/:hash/finalize`, and `DELETE
  /api/storage/partial/:hash`

Blob status has two modes. Passive callers append `?passive=1` and receive the
last known retained-reference state without touching or hashing the external
file; inventory rows, thumbnails, statistics, and background UI must use this
path. An explicit user refresh/recovery calls revalidation and may hash the
retained source. "Delete Local Copy…" first enumerates every affected active or
saved space and inventory record for confirmation, then removes only Grid's
blob/reference. It never deletes the external original and fails closed while
another local profile still depends on the hash.

Self-update routes (`server/update.js`, consumed by `core.update`): `GET
/api/update/status`, `POST /api/update/check`, and `POST /api/update/apply`.
Status and check sit behind the same renderer guard as `/api/storage` (which
admits Mobile access and allowlisted proxied clients), so any trusted
renderer can see update state. **Apply is host-machine only**: it runs child
processes and replaces the host's code, so it uses the same strict
loopback-address + loopback-Origin guard as the app-settings write
(`isHostMachineWriteRequest`) — a phone or proxied renderer can read update
state and never trigger one. Two channels exist and the default is
automatic: a git checkout follows **commits**, a packaged install follows
**releases**.

- **Commits (source) channel.** The routes accept no free-form parameters
  (check takes one closed channel enum) and run a fixed git/npm command
  sequence (fetch, `--ff-only` merge, install only when the lockfile changed,
  `vite build` only when renderer sources changed) with one job at a time. A
  dirty tree or diverged history refuses cleanly. Apply returns immediately
  and progress is polled through status, because an install/build outlasts
  HTTP deadlines. Installs without a `.git` checkout report
  `supported: false` rather than mounting an ability they cannot honor. Local
  and SSH remotes use their native trust boundary. For a GitHub HTTPS remote,
  the exact fetched branch SHA must also match the GitHub API response received
  through Grid's patched Node TLS stack before Grid displays or merges it;
  HTTP, `git://`, non-GitHub HTTPS, and unknown transports fail closed.
- **Releases channel.** The server only performs the read-only version check
  against the GitHub Releases API (repo from package.json `repository`, own
  version from package.json `version`). Replacing a packaged build is the
  Electron main process's authority: `electron/release-updater.js` wraps
  electron-updater behind the gated `grid:release-update` IPC verb set
  (state/check/download/install; downloads are explicit, never automatic)
  and streams a bounded state machine to the renderer via
  `gridDesktop.releaseUpdates`. Builds that cannot self-replace — dev runs,
  the Windows portable target (no `app-update.yml`), unsigned macOS builds
  (Squirrel refuses at install) — report why, and the renderer falls back to
  opening the release page.

Before packaging a desktop update, verify that the release version is newer
than the previous published desktop version and matches both root lockfile
entries. Rebuilding the same candidate does not advance the version.
Publishing uses `npm run publish:mac` / `publish:win` with `GH_TOKEN` set (electron-builder
uploads the artifacts AND the `latest*.yml` feed files the updater reads — a
hand-made release without those yml files is invisible to it). `publish:mac`
also requires Apple notarization credentials in the environment — so does plain
`build:mac`, which refuses to run without them; see macOS signing below. The
NSIS Windows target and the mac zip target exist for the updater; dmg and
portable remain for manual installs.

Public GitHub updates need no credentials. Keep npm's top-level private
flag independent of the GitHub release feed. Private feeds may use an
operator's read-only token in Cyberdeck → System or GH_TOKEN / GITHUB_TOKEN.
The packaged source of truth is `resources/app-update.yml`: electron-builder
strips its `build` field from the packaged `package.json`. Before every check,
rebuild `autoUpdater`'s GitHub feed from that config and pass the current token
as the provider token; request headers alone do not select
`PrivateGitHubProvider`. Reconfiguring each check also makes a stored, replaced,
or cleared token take effect without restarting the app.
Never embed a GitHub credential in the source or distribution.

macOS signing: `mac.hardenedRuntime` is on with
`build/entitlements.mac.plist` (allow-jit + unsigned-executable-memory for
V8, audio-input for voice — a signed build without that entitlement silently
loses the microphone even though unsigned dev builds worked) and a
`NSMicrophoneUsageDescription`. With the Developer ID certificate in the
keychain, electron-builder signs automatically. Notarization is not optional:
`mac.notarize` is `true` in the build config, and both `npm run build:mac` and
`npm run publish:mac` go through `scripts/build-mac.mjs`, which exits 1 before
building unless the environment carries one COMPLETE credential set:

- `APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER` (App Store Connect
  API key), or
- `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`, or
- `APPLE_KEYCHAIN_PROFILE` (created with `xcrun notarytool store-credentials`).

Supply those from the shell/CI environment only; never commit credential values
to this repository. After packaging, the script verifies `codesign --verify
--deep --strict` always, plus `spctl -a -vv -t exec` and `xcrun stapler
validate` for release builds, so a build whose notarization silently failed
fails the command instead of shipping.

`npm run build:mac:local` is the escape hatch when you have the certificate but
no notarization credentials: it signs, passes `-c.mac.notarize=false`, and skips
the Gatekeeper/stapler checks. Its output is a local test artifact only —
Gatekeeper's quarantine blocks an unnotarized build on other machines — so
never distribute it or publish it as a release. (`npm run build:mac:unsigned`
goes further and skips signing entirely, for packaging smoke tests.)

Signing is also what makes macOS in-place updates possible at all —
Squirrel.Mac refuses unsigned builds at install time.

Blob hashes are lowercase SHA-256 and uploads are verified. Serve blobs relative to `BLOB_DIR`; absolute `sendFile` paths can fail when a checkout lives under a dotted directory.

Native file authority stays out of the renderer HTTP surface. Electron exchanges
an explicitly user-selected source path for a short-lived one-shot token through
the direct `createFileReferenceToken` function; HTTP sees only that opaque
token. Missing-file searches likewise start only through the direct
`startMissingFileSearch(sourcePath, targets)` authority. HTTP may observe or
cancel the resulting opaque job ID, but may never submit a local directory for
the server to scan or receive private absolute paths/fingerprints. The separate
`startKnownLocationMissingFileSearch(targets)` bridge rechecks retained private
locations without revealing them; the renderer still supplies only bounded
hash/size targets. If those exact locations fail, the user may choose the
ordinary directory-search path explicitly.

`startServer(preferredPort, dataDir, staticDir, options)` resolves to `{ server,
port, httpsServer, httpsPort, httpsCaFingerprint, wss, getP2P,
getServerIdentity, getPublicMesh, addonHost, createFileReferenceToken,
startMissingFileSearch, startKnownLocationMissingFileSearch,
cancelMissingFileSearch, updateService }`.
`options.localHttps` enables the companion listener. Tests should close upgraded
WebSocket/P2P/add-on resources as well as the HTTP server when they create them.
`server.close()` closes companion HTTPS first and its callback waits for add-on
shutdown and data-directory lock release.

Renderer WebSocket clients receive a random challenge and must identify before
joining the roster or sending other frames. The signed proof must bind that
challenge and the exact identify payload to the advertised P-256 public key.
For direct or ping routing, an exact live peer ID wins even if a public-key hint
differs; public-key fallback is allowed only to a live connection that proved it
holds that key. Relayed roster proofs are independently signature-checked,
their wire `publicKeyVerified` claim is ignored, and their signed timestamp must
be fresh (currently within five minutes). A mesh participant must not be able to
replace an exact route by replaying a captured proof.

Broadcasts skip unidentified, hidden, add-on, and P2P sockets. P2P sockets are
tagged `isP2P` and must never re-enter renderer fan-out, or servers create a
broadcast storm. Mesh messages use deduplication. Outbound mesh sockets live in
`P2PManager.peers`, outside the main server's inbound `wss.clients` heartbeat
sweep, so `P2PManager` must ping/pong them itself, terminate dead links, and let
the discovery prune loop deterministically redial the one designated side (with
the bounded reverse-direction fallback for one-way inbound blocking).
Renderer-side recent-connection persistence remains debounced.

LAN discovery diagnostics are bounded to `disabled`, `access-failed`, `error`,
`searching`, `connected`, and `no-peers`; after 15 seconds without a connection,
`searching` becomes `no-peers`. Expose counts only, never peer addresses or
identities. A failed explicit UDP discovery bind can be followed by an implicit
ephemeral send bind, but that send capability must not clear the original
receive/discovery error. On macOS, access failures, errors, and a persistent
no-peer result may offer **Open Local Network Settings** with guidance to toggle
Grid Zero and reopen it. Direct/manual connections remain usable independently
of whether broadcast discovery found anyone.

Layer discovery belongs to `SpaceManager`'s targeted, owner-signed catalogs.
Filter every response for the requesting identity's visit permission before
including layer IDs/names. Require a verified signer matching both the live
peer and payload owner; bound and validate catalog entries. Presence must not
broadcast layer lists or restore them from old hot-reload state. Catalogs are
navigation metadata, not authorization to enter a layer. Preserve refresh/rate
limits and keep reachable catalogs through a connection-health dip.

### Self-contained server add-ons

Packages under `public/modules/<slug>/` become add-ons only through a validated,
bounded `addon.json`. Server entries must stay inside the package and reserve
exactly `/api/addons/<slug>`. Unknown, inexact, invalid, or failed routes close
without falling through to the renderer/P2P socket. The default `on-demand`
entry is imported only after loopback and trusted Grid-browser Origin checks;
`eager` imports at server startup. Activation is single-flight with a bounded
pending-upgrade queue and timeout.

The factory receives a bounded context and `AbortSignal`, returns
`handleUpgrade()` plus optional async `close()`, and stays active until server
shutdown. Grid aborts, drains in-flight handoffs, and awaits add-ons in reverse
activation order before releasing the data-directory lock. Add-on sockets are
deliberately separate from renderer identify/roster/broadcast/heartbeat and the
P2P mesh. Therefore every add-on still owns its own authentication,
authorization, payload/rate/idle limits, protocol validation, socket cleanup,
and private state; passing Grid's origin gate is not application authentication.

### AI Dev and local MCP delegation

`public/modules/ai-dev/` is a removable external add-on (`ext.ai-dev`), not part
of a core image. Its client owns the private DEV window and allowlisted world
actions; `server/index.js` owns paired-profile sessions, private workspaces,
durable threads, approval routing, and replay. `CodexAppServerAdapter.js` runs
`codex app-server --stdio`; OAuth secrets and raw RPC stay out of the renderer.
Install with `mod install /modules/ai-dev/index.js`. Codex executable candidates
must answer `--version`; `GRID_CODEX_BIN` can prefer an absolute installation.

The loopback/trusted-Origin add-on gate is followed by unlocked P-256 identity
proof and explicit socket-bound pairing. Thread data, approvals, and actions
belong to that capability session. Default workspaces use an enforced restricted
permission profile with networking disabled; unsupported enforcement fails
closed. Repository threads require `GRID_AI_DEV_REPO` plus fresh signed consent.
Reload/uninstall preserves private workspace and threads; explicit **Clear
related data** resets only the active profile's AI Dev state.

On native Windows, inject only the process-local `grid_ai_dev_restricted`
profile, preserve the minimal `LOCALAPPDATA` child environment required by MXC,
and prefer `features.prefer_mxc=true`. Never add effective `:root` read access,
edit repository instructions to grant it, or disable the sandbox when the
legacy elevated Windows sandbox reports that requirement. Use a current Codex
CLI with compatible MXC policy support, or run both Grid and Codex in WSL/Linux;
the failure occurs before repository `AGENTS.md` can safely remediate it.

Delegation is a separate opt-in through `DelegationBridge.js` and the stdio MCP
companion. It uses an ephemeral loopback port, rejects browser Origins, and
keeps its bearer token in an OS-user-private connection file, never renderer
state. It targets the exact enabling Grid window, exposes only delegated tasks,
and cannot select repository mode or read personal conversations. Disconnect,
profile change, disable, or unload/reload revokes access and pending work. Shared
approvals use native user elicitation or the Grid card, first answer wins;
there is no agent-callable approval tool. Test the actual native approval UI
before claiming end-to-end support.

Direct context/diagnostic tools return bounded sanitized observations. Scene
screenshots exclude DOM panels, browser guests, and desktop UI and refuse XR.
World tools use permission-aware `core.ui` actions and revision-checked component
transactions. Batch authoring caps at 32 primitives with rollback and one undo;
`grid_set_movement_locked` locks/unlocks up to 32 inspected active objects,
preflights every modify permission, persists/syncs and records one undo entry.
Observations expose `movementLocked`; locks preserve component motion and
interactions and do not implicitly include descendants. Each target counts
toward the shared edit budget. It requires the core UI batch API and current toolset 6.
Object Properties tools expose an applicable scalar schema, with validated edits
through native runtime/persistence/undo. Visibility batches preflight up to 32
objects. Duplication inspects and requires the complete target plan (descendants
by default and entire linked Prefabs), remaps internal component/action links,
and rolls back partial copies. Missing component definitions are refused.
AI Dev world edits use `core.ui.runWorldMutation` across asynchronous preparation,
commit, and rollback. The history-owned lease refuses overlapping tool edits and
native/tool undo/redo; do not acquire it recursively inside a history callback.
Read-only tools and camera framing do not acquire it. Archived roots load their
saved transcript without resuming a provider. The next explicit send resumes or
recreates a missing rollout from bounded saved context; failed recovery must never
prune the persisted record. Persist the pending-recovery gate atomically with
archive restoration and its successful explicit-send recovery. Tool interactions
request completion-aware component dispatch; wait for all handlers and nested
trigger messages, and refuse scheduled event queues without completion tracking.
Guarded history requires exact top-entry IDs and object/space targets, current
profile/layer and permissions; opaque native entries are never skipped. Each
copy/visibility target and each history object/space target counts toward the
shared edit allowance. These additions require toolset 6 and the updated core.
Native component tools discover live schemas and inspect bounded configuration,
status and links. Revision-checked edits support every registered built-in or
external-module component on its declared object/space target kinds; there is
no type allowlist. Mixed active object/space batches share revision, rollback
and undo checks. Space edits require `space:modify`; Plaza and background layers
are not tool edit targets. Registered source/graph/shader fields retain native
runtime grants, quotas and consent. Unknown records remain opaque and removable.
`grid_assets` discovers active-space/Inventory assets and imports private
workspace files through guarded Inventory/file storage. Strip private local
reference fields, resolve available assets, and prepare destination sharing;
never return paths/capabilities or accept arbitrary host-file reads. Import
checks profile/module identity and cancellation again in the save queue,
rejects storage error results, and publishes items only after persistence.
Cancellation during a completed save compensates the original profile's
document before releasing the queue; reloads carry that queue and cleanup
failures must be reported.
Remember imported Inventory locations beyond the bounded discovery scan and
revalidate their item/hash before use. Core schema diagnostics expose typed
`actionLists`; validate their nested targets and arguments, including Timeline
tracks, source-asset cues, external-module fields and future property writes.
`grid_component_action` invokes registered runtime actions with inspected
revisions and current permissions; native confirmations/editor-only gates
remain authoritative. Actions need not create undo entries. Physics joint
targets must be distinct enabled rigid-body components on active editable objects;
same-batch bodies resolve before commit. Body removal/history guard dependent
active joints, including body disabling from declarative actions, and
force/impulse action arguments use bounded `{value:{x,y,z}}`; `wake` and
`reset` (Reset to Start Pose) take no arguments.
Native content is the default; create external modules only when explicitly
requested. Component batches preflight revisions/references, roll back earlier
commits after a failure, and register one undo entry. Reads/dry runs have a
separate bounded turn allowance and replies include remaining budgets.
Observe, edit, frame/capture, and re-inspect IDs to verify.
Saving creates a named snapshot; export starts a local download, which does not
prove a file was written or publish/upload the scene. Saved provider threads retain their original tool definitions. AI Dev 0.19.4
adds an explicit Upgrade tools continuation: copy the retained transcript into
a new current-tool conversation, archive the intact original, pass bounded
recent context and allow ancestor-only history reads without cross-chat access.
No new turn starts automatically. Archive/restore is reversible and refuses
busy descendants/queued input; archived roots free active-chat slots while
remaining inside the total saved-thread bound. Conversation access defaults
off, persists per profile, is checked on every server-side `grid_conversations`
call, and never grants delegated tasks access to personal chat history. Agent
tools cannot delete chats, change this setting or upgrade tools. Large pastes
become ordinary bounded file attachments; failures preserve text. Input errors
include actual/allowed/excess counts. Activity starts at turn start, with
provider reasoning summaries in a separate disclosure; never expose raw or
encrypted reasoning payloads. Reconnect delegation after reload.

Model, reasoning effort, and Fast/standard service tier are owner-scoped,
persisted per root thread, validated against the provider's current model
capabilities, and passed explicitly on each new turn. A failed durable settings
write restores the prior in-memory values; switching the visible thread while
a save is pending must not apply its response to another thread.

The composer supports native `turn/steer` input and a bounded eight-message
follow-up queue. Pending input belongs to its submitting profile, thread and
exact Grid window. Steering preserves the active turn's settings and shared
world-action budget; queued turns read current thread settings at dispatch.
Attachments are reserved and revalidated at dispatch. Stop, disconnect,
revocation, failed/interrupted turns and shutdown cancel pending work. Restart
keeps the private message/status history but never automatically replays queued
input. Receipt IDs deduplicate exact retries; uncertain steering delivery must
not be retried as a fresh turn. The updated client and server are both required.

AI Dev 0.19.13 keeps edits and resends in one stable Grid chat. Each edit saves
its original message/reply path; always-visible arrows and a counter select
versions, including nested edits and later follow-ups. Inactive histories stay
server-side and native provider IDs remain separate from the Grid chat ID.
Version selection resumes the matching provider with the current restricted
runtime settings; stale requests, busy descendants and pending input refuse a
switch. Versions persist with profile history, work in Archive without restoring
it, and are deleted with the chat. New edits stop at 32 saved paths or 32 MiB of
snapshots rather than discarding older versions. Older overwritten messages are
not retroactively versioned. The updated client and server are both required.

AI Dev tracks native provider-reported sub-agents only when their parent is
already an owned thread; a browser request cannot attach an arbitrary Codex
thread. Each root is bounded to 24 descendants. Children inherit the root's
workspace mode/roots, controller socket, delegation authority, and model
defaults, and share the root's per-turn world-action budget. Stop/delete walks
descendants before the parent and cancels their turns, tool calls, and approval
requests. Session/delegation disconnect, profile change, clear-data, or server
shutdown must revoke the same authority for every descendant. The Sub-agents
view is observational: it does not create a second ownership path.

`grid_dev_core_image` additionally requires **Enable core image testing**, scoped
to the current connection. It allows machine-wide selection and connected-page
reload; unsigned images separately require host Developer Mode. Install reads
an absolute local `.gridcore` file (70 MiB maximum), then uses the existing host
verifier. Install → activate → reload → reconnect → compare running/pending and
confirmed status are separate operations. A scheduled reload proves no boot.
Mutations require `coreImageAbortSupported`; older cores must be updated through
Core runtime settings first. Revocation aborts outstanding calls but cannot undo
a host operation already committed. This grant cannot update the backend,
Electron, or AI Dev itself. See `public/modules/ai-dev/README.md` for the full
workflow and `GRID_DISABLE_P2P=true node --test public/modules/ai-dev/test/*.test.mjs`
for add-on tests, which are not covered by `test:addons` alone.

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
forges the allowlisted `Host`. Never relax the address guards to reach a client
outside the Mobile access switch below — and never, under any mechanism, to the
public internet.
No-Origin renderer WebSockets are reserved for direct loopback tools; proxy
requests need the allowlisted browser `Origin`, even if a proxy rewrites `Host`.

Other devices receive the built app files and the active core image gzipped
(`server/compressed-assets.js`). Files are compressed on first request and kept
in a bounded memory cache; the machine running Grid gets them uncompressed. The
access guards run first, core images are compressed only from bytes that just
passed their hash check, and `no-store` stays. Do not extend this to other `/api`
routes, which can mix private and caller-chosen content.

#### Mobile access

**Cyberdeck → System → This Grid server → Server administration → Allow mobile access** is the
counterpart of `GRID_TRUSTED_ORIGINS` for the common case: "let my own phone
open the Grid running on this machine, over my LAN or my tailnet". It is
machine-wide app state, shared by every profile, persisted by the server in
`app_settings.json` under the data directory, served through `GET/PUT
/api/app-settings`, and consulted live — flipping it needs no restart.
Only the owner or an appointed administrator may change it, using a host-local,
single-use signed request. It is absent from the profile picker and General settings.
`server/profile-administration.js` stores admin grants and profile disable/delete
state in the reserved `profile_administration.json` catalog. Only the owner can
appoint/revoke admins or manage another admin; neither may disable/delete the owner
or their own active admin profile. Disable blocks profile entry, scoped documents,
and connected renderer sessions. Delete tombstones first, then removes that
profile's vault/scoped records while preserving shared blobs and shared legacy data.
Admin grants are bound to the current server identity, owner, and claim generation.
When a connected client receives `profile-access-denied`, stop accepting queued
network messages and reconnects, await engine shutdown so module writes drain,
clear the unlocked session, and reach the picker once. Repeated denials already
queued on the socket must be harmless; navigating first would leave live modules
or a reconnecting transport behind the denied profile.

Packaged/static launches keep the existing localhost HTTP listener and add a
companion HTTPS listener (normally the next port). The HTTP insecure-context
screen exposes the exact secure address and the per-install CA certificate the
phone must explicitly trust once.

While it is ON, the guards widen by exactly this much:

- **Address** — renderer surfaces (bundle, storage API, WebSocket upgrade,
  `/api/app-settings` reads) also accept clients from private networks:
  RFC 1918, CGNAT `100.64/10` (Tailscale), link-local, and IPv6 ULA
  (`isPrivateNetworkAddress`). The public internet is never accepted.
- **Name** — `Host` values that are rebinding-proof without an allowlist are
  accepted: **private-network** literal IPs (no DNS involved, nothing to
  rebind; the private-range restriction exists because a reverse proxy dials
  over loopback, so a public literal would otherwise hand a publicly exposed
  proxy renderer access) and `*.ts.net` (resolves only through Tailscale's
  DNS to Tailscale-assigned addresses, so a tailnet owner cannot point one at
  loopback or a victim's LAN). Origins must additionally be `https:`, for the
  same two reasons the env allowlist is HTTPS-only: the profile gate needs a
  secure context, and a rebinding attempt against an HTTPS origin cannot
  authenticate a certificate for the attacker's name. The generated direct
  certificate contains only localhost, current private interface addresses,
  the machine hostname, and exact `GRID_HTTPS_HOSTS` additions. Any other DNS
  name still requires `GRID_TRUSTED_ORIGINS`.

Three invariants deliberately survive the switch: no-Origin WebSockets remain
strictly loopback native tools; **writing** `/api/app-settings` requires a
loopback address plus a loopback browser `Origin` (or a genuine no-Origin
local tool) — a Tailscale-proxied phone arrives over loopback too, but its
Origin is the proxy's name, so a remote client can read the switch and never
flip it in either direction; and `app_settings.json` is in
`RESERVED_STORAGE_FILES`, so the generic `/api/storage` filename API cannot
read, list, write, or delete it — the loopback-gated route is its only
writer, and a connected renderer cannot rewrite the next boot's state by
filename. The live flag moves only after a successful persist, so a failed
write cannot leave the guards wider than the stored state and the picker's
display. Boot with a missing or unreadable settings file fails closed to
loopback-only. `GET /api/local-https-ca.cer` follows the ordinary renderer read
guard and serves only the public CA certificate, never either private key.

Direct HTTPS uses a persistent CA and a renewable leaf under
`<data-dir>/.grid-local-https/`. The directory and private keys are
host-readable only; the CA remains stable across restarts so a phone trusts it
once, while the leaf is reissued when its private-IP/DNS SAN set changes or it
nears expiry. `node-forge` creates the cross-platform X.509 material, and Node's
HTTPS server must enforce at least TLS 1.2. Keep the HTTP and HTTPS transports
on the same Express app, origin/address guards, timeout policy, WebSocket
upgrade handler, and shutdown lifecycle. A CA/certificate error may leave local
Electron HTTP usable, but must be reported and must not advertise a dead secure
port.

What this enables, concretely: with the switch ON, a phone first opens
`http://<private-ip>:<http-port>`, downloads and explicitly trusts its own Grid
CA from the warning screen, then follows the shown
`https://<private-ip>:<https-port>` link. That origin carries the renderer,
storage API, and `wss://` socket together. `GRID_HTTPS_PORT` selects the secure
port; `GRID_HTTPS_HOSTS` adds exact names or IPs to the leaf certificate, and a
network-address change requires a restart to reissue the leaf. A phone opening
plain HTTP still cannot boot Grid — `crypto.subtle` needs a secure context — so
the gate remains onboarding only rather than failing inside key derivation.

With `tailscale serve` fronting the HTTP port, a phone can instead open
`https://<machine>.<tailnet>.ts.net` without installing Grid's CA — including a
phone on the same LAN, which Tailscale connects peer-to-peer at LAN speed. An
operator-managed HTTPS proxy on the LAN works the same way.

The switch is an availability decision, not an authentication layer: like the
env allowlist, it deliberately adds no user login, so whoever your network
policy lets reach the port gets what a local renderer gets. Tailscale ACLs (or
the LAN's own membership) remain the remote authorization boundary, exactly as
above. Turn it on only on networks where that is acceptable.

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
renderer WebSocket from the same Grid process over HTTP and companion HTTPS.
It fails rather than incrementing either configured port when `GRID_PORT` or
`GRID_HTTPS_PORT` is occupied, because a proxy/link left on the old port could
otherwise reach the wrong process. By default it uses this checkout's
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

#### Public peer connections

The direct-connection path from PR #296 stays private-address-only. Reaching a
server over the Internet is a **separate** path with a separate listener and a
separate trust model; see `docs/PUBLIC_PEERS.md`. The invariants:

- **The public listener is not the renderer listener.** `server/public-mesh.js`
  creates its own http(s) server exposing exactly three routes — the public
  identity document, a health probe, and the mesh WebSocket upgrade. Never
  mount the Express app, a storage route, `/api/app-settings`, update,
  feedback, or a server-identity route on it. A test asserts each of those
  404s there.
- **Off by default, and Mobile access does not imply it.** The switch is
  machine-wide app state (`publicMesh` in `app_settings.json`), written only
  through the host-machine-guarded route; `GRID_PUBLIC_P2P*` forces it on for
  one session without persisting. The listener is applied *before* the setting
  persists, so an unreadable certificate fails the request instead of
  persisting as enabled-but-broken.
- **`x-grid-p2p` grants nothing publicly.** A public socket is pending until
  the mutual signed handshake completes; only then does
  `P2PManager.adoptAuthenticatedPeer` register it. The header remains the LAN
  mesh's admission and that is unchanged.
- **The transcript is the channel binding.** Both nonces, both server identity
  keys, the negotiated version, and the TLS certificate fingerprint are signed
  by both sides. A raw-IP endpoint at a proxy-terminated listener has no
  binding available and is refused rather than trusted on the application
  proof alone.
- **TLS only, never a `ws://` fallback**, at any point in the public path,
  and **TLS must terminate at Grid's own listener**. There is deliberately no
  proxy-terminated mode: the certificate attestation IS the channel binding,
  and a transcript without one can be relayed verbatim by a man in the middle
  who holds a valid certificate for the name (DNS control is enough to get
  one). Binding the hostname does not fix it — the attacker uses the same
  hostname. A dialer refuses a listener that presents no fingerprint.
  Operators front the port with a TLS **pass-through** proxy (nginx `stream` +
  `ssl_preread`, HAProxy `mode tcp`), never a terminating one.
- **Inbound admission is not implied by a completed handshake.** The handshake
  proves who is calling; it says nothing about whether this machine wants to
  talk to them, and inbound has no user to ask. An inbound peer must redeem a
  pairing invite or already be a server this machine trusted outbound
  (`allowedServers` in the identity service's trust file, populated by invite
  redemption and by accepting an outbound connection). Without that gate,
  opening the port hands the mesh to anyone who can reach it.
- **Server identity is separate from `.machine_id`.** The machine id stays a
  routing label. The identity key lives in `<data-dir>/server_identity/` at
  mode 0600, is imported non-extractable/sign-only, and a corrupt key file
  raises at boot rather than minting a new identity peers would not recognize.
- **Ownership binds a profile to a server key, never to an address.** One
  owner per server; claims carry a generation and validity window; every
  mutation is machine-local, challenge-bound (single-use), and signature
  verified, with the request proof's body hash covering the durable record.
  Durable records are signed *without* the challenge because remote peers
  verify them without seeing it.
- **Remote-server trust grants reachability, not content permission.** Local
  server ownership authorizes local account/mobile administration, but a remote
  ownership claim or trust decision grants no access to private layers, files,
  or inventory. `core.permissions`, `core.spaces`, and signed space-bound file
  capabilities remain authoritative for shared world content.
- **Ownership changes hard-stop.** A pinned server that changes owner, drops
  its owner, or presents a lower generation is refused outright and its held
  socket is closed — not offered with a confirmation. Rotation is the only
  identity change a client follows, and only through links the retired key
  signed.
- **DNS answers are validated and pinned per attempt.** Every A/AAAA answer
  must be public for the public path; a mixed public/private set is the
  rebinding shape and is refused. The dial uses the pinned address while the
  hostname carries SNI and WebPKI validation; retries re-resolve.
- **Automatic redials re-check ownership.** A redial admits without asking
  anyone, so it must re-apply what the user was asked the first time: a link
  that returns with a different owner, or an older claim generation, is
  refused rather than silently reconnected.
- **An authenticated public peer is keyed by its proven identity key**, not by
  the machine id it claims. A machine id is self-asserted and only charset
  checked, so keying on it would let a public peer name itself after a LAN
  peer and inherit that peer's targeted routes.
- **The main port's mesh upgrade is private-address only.** That path has no
  cryptography at all — the header is its whole admission — which is
  acceptable only because LAN, Tailscale, and the direct-connect path are
  private by construction. Public peers arrive at the dedicated listener and
  authenticate before reaching `P2PManager`.
- **Public mesh teardown is awaited** in `server.close()` alongside add-ons.
  An unclosed listener or outbound TLS socket keeps the process alive after
  close reports done. Tests that boot a server must close `wss` before
  `server`, for the same reason the existing mesh tests do.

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

- **Directional movement** is on by default: W/S move forward/backward, A/D
  strafe, and Q/E rotate; travel faces the avatar along movement, including S.
  Turning it off selects MMO mode: W/S move along the avatar heading, A/D rotate,
  and Q/E strafe. Saved custom keybindings
  take priority over either default layout. Space or Page Up moves up/jumps, Z
  or Page Down crouches while grounded and descends in flight, and Left Shift sprints.
  Crouch defaults to hold; Settings → General → Toggle crouch enables press-to-toggle.
  Crouching reduces movement speed and capsule height; low ceilings block standing.
- Fly Mode forward/backward travel is level by default. The profile-local
  `cameraDirectedFlight` setting (Settings → General → Camera-directed Fly
  Mode, off by default) tilts only that component by the first-person view
  pitch; strafing stays level, explicit ascend/descend still adds world-up, and
  `projectMovementInput` caps the result at the composed input's magnitude so
  no combination outruns level flight. Walk Mode, third person, Flatland,
  WebXR and authored cameras retain their existing controls.
- Left/Right arrows rotate and Up/Down arrows tilt in both movement modes;
  right-drag looks. When avatar turning is enabled for the selected avatar type,
  the whole right-drag gesture owns facing and movement uses its new heading in
  the same frame. After release, directional travel owns facing again; MMO
  strafing/backing preserves it.
  Keyboard yaw and pitch both turn at `rotateSpeed`, are clamped to the same
  pole as mouse look, and are suppressed in Flatland along with mouse look.
- An unclaimed desktop double-click toggles free look. Entity interactions,
  files, and media may mark the gesture handled first; Flatland keeps the
  pointer available, and an active touch layout toggles drive/interact mode
  instead of requesting pointer lock.
- Escape: profile menu/cancel active interaction; profile switch, create, lock,
  and Delete Profile are the session actions it holds. Deletion requires the
  exact case-sensitive display name plus the separate Yes action.
- M: Space Map; O: Objects; I: Inventory; C: Cyberdeck; F: Friends; P: Party; N: Network;
  H: Help; B: Browser; backquote: console
- Inside a focused browser panel the page owns single keys, so those toggles are
  reachable as Ctrl/Cmd+Shift plus the same key; Escape hands the keyboard back.
  The forwarded set is fixed in the main process (`electron/browser-panel-policy.js`)
  and deliberately excludes held movement and world editing.
- Ctrl/Cmd+Z: undo; Ctrl/Cmd+Shift+Z or Ctrl+Y: redo; Ctrl/Cmd+D: duplicate.
  Undo and redo reach the world history from anywhere in Grid's own UI, because
  every panel pushes onto that one history and a panel that swallowed the chord
  would make its own edits unreachable. The exception is a target that answers
  the chord itself — a text caret or a browser guest — which is what
  `keyboardEventOwnsNativeUndo` in `input/InputController.js` decides. The wider
  `keyboardEventTargetsInteractiveUI` guard still applies to every other world
  shortcut, so Ctrl/Cmd+D does not fire from a focused list or button.
- Shift during transforms: snap; 1/2/3 during free transform: move/rotate/scale
- Inside an item list (Objects, Inventory, Local Files, Prefabs): click selects,
  Ctrl/Cmd+click toggles, Shift+click extends a range, dragging empty list space
  box-selects, and Ctrl/Cmd+A / Ctrl/Cmd+Shift+A select or clear everything the
  list currently shows. These are window-scoped DOM shortcuts rather than
  `core.input` actions; `src/modules/core/ui/ListSelection.js` owns the rules and
  each window maps the resulting ids into its own selection store.

Input ignores shortcuts while typing in form controls. Keep new actions compatible with saved custom key layouts and surface key conflicts instead of silently overwriting them.

### Input devices

`core.input` polls browser gamepads once per Grid update and composes every
device's independent claims with keyboard and touch through the same
`InputController`. Standard-layout gamepads have defaults; raw layouts stay
unmapped rather than guessing. Mapping profiles are profile-local, while each
connected instance retains its own runtime identity so disconnecting one device
does not release another device's held action.

The public device API exposes only bounded cloneable descriptors and normalized
axes/buttons, never raw `Gamepad`, HID, MIDI, Serial, or native handles. Other
peripherals register through an owner-scoped normalized adapter with stable
tokens/disposers; cap controls and saved mappings as `InputDeviceManager` does,
release every action on disconnect/unload, and carry registrations safely across
`core.input` reload. The adapter owns WebHID/WebMIDI/Web Serial/native consent
and decoding. Core requests no permissions and the current contract is
input-only, without LEDs, force feedback, or protocol-specific output.

### Touch

Enabled automatically on a coarse pointer, and forced either way through
`core.input`'s `setTouchControls('auto' | 'on' | 'off')`. Gestures are classified
once at touchstart from where the finger landed and keep that role until it
lifts; only touches whose target is the world renderer canvas are claimed, so
windows and menus keep their own pointer handling.

On coarse-pointer WebKit, editable text inputs, textareas, selects, and editable
content must compute to at least 16px or iOS magnifies the viewport on focus.
Apply that narrowly to editable controls; buttons, ranges, checkboxes, file/color
pickers, and other non-text inputs remain excluded. Do not solve focus zoom with
`maximum-scale` or `user-scalable=no`: normal page/pinch zoom stays available.

Touch has two modes, swapped by double-tapping empty world space or the
bottom-center MOVE/INTERACT button (the overlay's one interactive element).
The empty-space double-tap is routed in `core.scene`'s `onCanvasDoubleClick`:
when the touch layer is active it toggles interact mode where a desktop
pointer would toggle free-look, because pointer lock is meaningless without a
hover pointer. Interact mode is session state like free-look, but it survives
a `core.input` hot reload via `touchInteractMode` in the module's carried
state.

Move mode (the base posture):

- Tap the world: select through the existing scene click path. Moving more
  than the tap slop, holding too long, adding a second finger, or cancellation
  suppresses the click.
- Double-tap nearby: dispatch the established scene `dblclick` path after the
  second click, so files, folders, and authored interactions retain their
  existing open/activate policy.
- Left half: virtual joystick, placed where the thumb lands and following it
  past full deflection. Push past 85% to sprint.
- Right half: drag to look and turn the avatar, so forward follows the new
  heading in the same frame. Touch steering owns facing between samples for
  both disc and VRM avatars, independently of desktop right-drag preferences.
- Either screen edge: slide up or down for altitude (fly mode; `up`/`down` are
  already no-ops in walk mode).

Flat canvas (Flatland), both modes: `resolveCanvasMode` tells the touch layer
the world is a canvas, asked per touch and never cached. There the right half
classifies as `pan` instead of `look` and drags the canvas pixel for pixel
(raw pixels, not look sensitivity), and two available fingers become a `pinch`
wherever they landed: their midpoint drags the canvas and their spacing zooms
around it. Starting a pinch releases the joystick, a third finger is ignored,
and the finger left behind keeps panning. A finger already carrying an object
or holding a long-press menu is never promoted. Both gestures accumulate in
`InputController.addCanvasGesture` and `core.scene` drains them with
`consumeCanvasGesture()` (on the module object and the api) into the same
anchor pan and cursor-anchored zoom the mouse uses. The left-half joystick
still moves the anchor.

Finger drawing (interact mode, any view): when a cursor drag starts, the touch
layer asks `core.ui`'s `getTouchStrokeTool()` (via `resolveStrokeTool`) to
begin a stroke at the original touch point. If the left action is Draw the
finger drives `PointerTools.beginTouch/moveTouch/endTouch` under the reserved
pointer id `'touch'` and no synthetic mouse drag is dispatched; otherwise
`begin` answers false and the ordinary synthetic drag runs. Lifting commits,
`touchcancel`, a mode swap, or disable discards. Draw still rejects synthetic
mouse events and non-mouse pointer events; this entry point is the only touch
route, so do not loosen those guards to make touch draw.

Interact mode: a single owned touch is a synthetic mouse cursor.
A drag past the tap slop dispatches `mousedown` (at the original touch point,
so it grabs what the finger first covered), a `mousemove` stream carrying both
client coordinates and movement deltas, then `mouseup` and the click the drag
state machines expect to swallow — so carry-drags, box select, and DOM drops
run unchanged. Taps and double-taps keep the replay-at-release path. A second
finger never becomes a second cursor. An eligible two-finger Interact pinch
routes through wheel controls: in 3D it changes camera distance, or carried-object
distance while the original finger keeps carrying. Releasing the second finger
keeps the carry; releasing the original finger drops it. Consumed pinch fingers
stay idle until lifted, even when another finger arrives. Fresh Flatland pairs
retain anchored canvas pan/zoom; a pinch during a Flatland carry zooms the canvas
(`zoomCanvasDuringCarry`) because canvas drags must keep each object's height, and a
drawing stroke retains its original finger. MOVE retains joystick/look gestures.
Mode swaps, cancellation, and disable settle the owned gesture without stranding
`WorldInteractions` mid-carry. See `docs/MOBILE_CONTROLS.md`.

World clipboard placement must preserve its original requested ground point.
Denied, unavailable, or empty programmatic reads open the editable **Paste into
Grid** recovery window; a blocked read does not establish an empty clipboard.
Typing requires explicit **Add text**. Actual pasted files take precedence over
companion filename/URL text; advertised files without readable bytes require
original-file import guidance, never a filename text object. Re-resolve the file
service and placement permission before ingestion. Cancel, close, minimize,
world/layer change, permission loss, and UI reload revoke pending placement;
late results must not enter a replacement world. Editable fields retain normal
paste behavior. See `src/modules/core/ui/ClipboardPasteWindow.js` and `docs/MOBILE_CONTROLS.md`.

Long press (both modes): a touch that stays inside the tap slop for
`LONG_PRESS_MS` replays the desktop right-click contract on the canvas — an
untraveled `mousedown`/`mouseup` button-2 pair, then `contextmenu` — which is
how touch reaches the entity and world context menus. It releases whatever
control the still finger was parked on (joystick, edge strip) before the menu
opens, consumes the touch, and suppresses the tap click.

`LongPressMenus.js` does the same for Grid's DOM, since iOS browsers never send
`contextmenu` for a held finger. Do not add per-window long-press code: an
ordinary `contextmenu` listener that calls `preventDefault()` is enough. A press
nothing answers must stay untouched. Mark an element whose own gesture is a hold,
or whose right click acts at once, with `data-grid-long-press="off"`. Text
fields, already selected text and the world canvas are excluded. See
`docs/MOBILE_CONTROLS.md`.

The joystick reports a 360° vector through `getMoveAxis()`, whose length is a
throttle, and mirrors onto the four movement booleans so `getKeys()` consumers
still see motion. `core.scene` reads movement from the module object, not from
`module.api` — a reader added only to `api` reads as undefined there and
silently disables analog input without any other symptom.
`getTouchControls()` also reports `interactMode`, toggled through
`setTouchInteractMode` / `toggleTouchInteractMode` on the api.
`isTouchLooking()` is available on both the module and api. Sample it before
`getMouseDelta()`, which consumes the pending touch sample; this preserves the
final steering delta when touchend arrives before the next frame. Mode swaps,
disable, and reload release the active gesture.

## Verification Matrix

Choose tests based on the changed surface, and report what was not exercised.

| Change | Minimum verification |
|---|---|
| Any renderer/module code | `npm run build`; reload the changed module twice |
| Server/network transport | `npm run test:network` and `npm run smoke:test`; signed identify, exact-id/key-fallback routing, relayed-proof rejection, mesh heartbeat/redial, targeted WebSocket behavior, bounded LAN discovery states, 15-second no-peer transition, preserved explicit-bind errors, and macOS recovery affordance |
| Storage/reference/recovery | `npm run test:storage` and `npm run smoke:test`; passive status versus explicit revalidation, known-location then chosen-folder recovery, consumer-named local deletion, cross-profile protection, thumbnail reads that do not touch `lastAccessAt`, document/blob/partial APIs, native authority, and cancellation |
| Self-contained server add-on | `npm run test:addons`; exact-route/trusted-origin activation, bounded waiters, failure closure, socket separation, and awaited shutdown |
| AI Dev/delegation | `GRID_DISABLE_P2P=true node --test public/modules/ai-dev/test/*.test.mjs`, `npm run test:addons`, `npm run test:modules`, `npm run test:windows`, `npm run test:objects`, `npm run test:spaces`, `npm run smoke:test`, and `npm run build`; two-profile privacy, per-thread model/reasoning/Fast persistence and rollback, provider-owned bounded sub-agent trees, shared world-action budgets, descendant stop/delete/approval cancellation, actual native/Grid approval routing, exact-window inspection, cancellation/revocation, reload dependencies, observe/edit/undo/save/capture, and Windows MXC preference/minimal environment/root-read refusal; for core-image tools add core-image checks, session opt-in, abort-capability refusal, and reconnect/running-image confirmation |
| Player Stats external module | `npm run test:player-stats`, plus an actual two-profile pass for UI-sensitive changes; owner/admin edits, visitor read-only behavior, self/party filtering, signed challenge/revision rejection, authenticated auto-open, layer switching, profile-local persistence, reload/disable/unload cleanup, and explicit data reset |
| Standalone/static-host storage | `npm run test:standalone`; document/blob/partial parity against the server shapes, profile vault round-trip on the local transport, standalone preference/probe decisions, and the server-only surfaces standing down |
| Public peer connections | `npm run test:public-peers`, plus `npm run test:network` and `npm run test:remote` for the LAN/origin regressions; verify endpoint parsing and DNS rebinding rejection, the claim lifecycle (claim, refresh, transfer, revoke, rotate, destructive recovery), a forged `x-grid-p2p` header and a replayed transcript both failing admission, the public listener 404ing every renderer/storage/admin route, invite single-use and expiry, and an ownership change hard-stopping instead of connecting |
| Remote access/origin guards | `npm run test:remote`; confirm a LAN client is still refused the bundle, storage API, CA download, and WebSocket upgrade — including one forging an allowlisted `Host` — with Mobile access off; with it on, verify a trusted direct TLS handshake, HTTPS storage, `wss://`, stable CA across restart, and that a remote client still cannot write `/api/app-settings` |
| Touch/input | `npm run test:input`; keyboard, touch, gamepad mapping/disconnect/reload, bounded owner adapters, and preserved browser zoom with 16px iOS editable controls; on a coarse viewport drive joystick/look/altitude, long-press both context menus plus one window list, one launcher and one text field, enter interact mode, drag/box-select, and swap modes mid-drag; Interact camera/carry pinch in both directions, original versus second-finger release, consumed-finger rearming, Flatland/drawing arbitration; pointer-owned window/circle dragging with simultaneous joystick, tap suppression, PTT cancellation, rotation/safe-area layout and two input/UI reloads; run adjacent clipboard-paste-window coverage with objects/files/spaces checks for denied reads, real file versus filename, original placement, permission/layer changes and cancellation. Responsive or simulated events do not replace physical-device pinch, software-keyboard paste, or rotation checks |
| Module lifecycle/registry | `npm run test:modules` and `npm run test:live-movement`; preserve the replacement/rollback update slot before callbacks; reload self plus `core.network`, `core.ui`, `core.scene`, `core.entities`; unload and disable/enable; verify bounded anonymous commit-pinned Module Hub discovery, recorded-channel update checks, exact reviewed-source integrity, changed-install rejection, live rollback, paused/stopped/boot-disabled behavior, staged manifest constraints, and separation from server add-on/core/application updates; distinguish pending `module:source-scan` from the last executed scan |
| Core images | `npm run test:core-images`, `npm run test:modules`, `npm run test:update`, `npm run build:core-image`, and `npm run build`; real served entry/chunks/workers, install versus activation, full-startup confirmation, import/init/process-exit rollback, host-only unsigned Developer Mode, token/redirect policy, deletion guards and older-backend capability detection |
| Core renderer reload | Core-image checks plus `npm run test:windows`, `npm run test:browser`, and `npm run test:profiles`; retain desktop geometry/order/scroll and ordinary tabs, skip placed/incognito/sign-in records, reuse boot-opened windows once, consume presentation and full-profile credentials once at their separate boundaries, enforce exact window/address/profile/expiry/safe-boot gates, reject XR and cancelled reload, retain rollback; verify in Electron that its native window stays alive |
| Legacy migrations | `npm run test:legacy`; re-detect before each write, sequential bulk results and report-only retention, manual model up-axis review, foreign identity isolation, and refusal while `legacyFiles` is pending |
| Self-update service/routes | `npm run test:update` and `npm run test:remote`; confirm a foreign origin is refused, apply refuses a dirty tree and diverged history, GitHub HTTPS fetches require an independently authenticated exact branch SHA, unverifiable transports fail closed, install/build steps run only when their inputs changed, and an invalid channel is a 400 |
| Packaged release updates | `npm run test:update`; support detection must name why a build cannot self-replace, packaged feed metadata comes from `app-update.yml`, every private check rebuilds the provider with the current token, downloads stay explicit, and unsigned/missing-feed errors surface with a hint |
| GitHub Issues widget/service | `npm run test:feedback`, `npm run test:widgets`, and `npm run build`; confirm the launcher opens GitHub Issues on desktop and web, drag does not open it, hide/restore works, direct-call local compatibility routes stay guarded, and routine QA creates no real issue |
| Entity/world interaction | `npm run test:objects`, `npm run test:spaces`, `npm run test:live-movement`, `node --test test/group-transform.test.mjs`, and focused entity tests; filtered/cursored inspection, presentation validation/undo, framing restrictions, cancelled graph rollback, interior selection dragging, shared-center multi-transform without reparenting, cross-parent before/after hierarchy insertion and failure rollback, spawn/persist/reload/select/transform/delete/restore, bounded drawing and one-transaction erase, hidden-root raycast exclusion, transient permission-checked transform previews that stay out of snapshots/revisions/undo until final commit, live Properties preview without overwriting active input, one commit/undo, unavailable-provider same-ID round-trip |
| Ground, colliders, and space movement | `npm run test:components`, `npm run test:physics`, `npm run test:spaces`, `npm run test:objects`, and `node --test test/scene-environment.test.mjs`; shared finite render/Walk/physics floor bounds, no outside fallback floor, below-floor reload preservation, rotated collider parity, active-layer owner/admin teleport policy, independent spawn/general restrictions, origin fallback, Walk-only fall recovery, and handled/Flatland/touch double-click behavior |
| Managed window/confirmation | `npm run test:windows`; desktop/placed drag/resize/scroll/maximize including flush frames/exterior grips/guest clearance, privacy/replicated resizing, retract/persistence/owner unload/UI reload; confirmation must await, abort with lifecycle, fail closed, and recheck changed targets after approval |
| Settings | `npm run test:inventory` and `npm run test:build-mac`; seven-tab navigation and saved-ID compatibility, System/Data routing, section survival on UI reload, pane/key-capture teardown, fixed-id OS permission bridge and unknown-status fallback |
| Console diagnostics | `npm run test:console`, `npm run test:windows`, `npm run test:voice`, and `npm run test:storage`; read-only bounded output, unavailable metrics, live dependency lookup, owner unload and console reload |
| Browsed web content | `npm run test:browser`; the panel reload matrix below; right-click, full screen, zoom, and Ctrl/Cmd+Shift shortcuts in both a desktop and a placed panel |
| Shared browser | `npm run test:browser`, `npm run build`, and the two-client matrix below; verify the narrow anchor, temporary partition, live/pause/control/revoke/reconnect lifecycle, and full teardown |
| Screen Share | `npm run test:desktops`, `npm run test:browser`, `npm run test:windows`, and `npm run build`; explicit default-Cancel source/audio consent, view-only second client picture/sound and mute/volume, source end/reload/denial cleanup, one-shot Wayland portal re-selection, private source metadata; repeat native audio/portal checks on supported platforms |
| Managed widget | `npm run test:widgets`; stable-id restore, six-region/four-corner docking, circular groups/reorder, split layers with window-covered pixels inert and exposed portions interactive without stealing drags/overlays, fine-pointer auto-hide with edge/corner/original-footprint reveal and no persisted layout mutation, reduced motion/coarse-pointer behavior, free drag, movement lock, hide/re-enable, owner unload, persistence, and UI reload |
| Help/manual page | `npm run test:help`; links/history/search, cross-module and outbound links, owner unload, UI reload, placed-window restore |
| Semantic icons | `npm run generate:icons` then `npm run test:icons`; manifest groups, generated asset parity, accessible SVG, and unknown-token text fallback |
| Files/models/media | `npm run test:files`, `npm run test:components`, `npm run test:storage`, and `npm run test:avatars`; fresh/persisted/remote bytes, background-layer custody, passive/lazy previews, self-contained VRM validation and own/remote budgets, fallback/missing-byte retry/lease cleanup, authorized avatar sharing and disc fallback, Gaussian-splat formats, independent leases, depth order, iOS LOD, Safari shader compilation, and cleanup |
| Components/creator runtime/VFX | `npm run test:components`; transaction rollback, Worker/grant/quota/cancellation boundaries, replicated disable checkpoint invalidation, private required structural CPU versus ordinary shared/GPU/event/queue budgets, constructor-time sleeping GIF schedule/wake, inert accessible property rows, edit, persist/reload, duplicate, sync, and cleanup |
| Space-required modules/avatar policy | `npm run test:components`, `npm run test:spaces`, `npm run test:modules`, and `npm run test:avatars`; untrusted plain-text purpose beside exact reviewed source/hash/scan, dependency ordering, temporary versus personal enable state, disable confirmation, cancelled/declined pre-join rollback, safe-mode cleanup, active-layer forced discs, live role/user exemptions without authority changes, and selected-avatar restoration |
| Procedural sky/materials | `npm run test:components`, `npm run test:replication`, `node --test test/scene-environment.test.mjs`, and `npm run build`; skybox precedence, GPU/XR state restoration, texture cleanup, clock join/reconnect, cloud optical-depth/evolution CPU/GPU parity, moon/eclipse/horizon continuity, uniform-only material edits and gradient/seam filtering; visually check day/night, clouds, shadows and material scale/orientation in the target build |
| Runtime replication | `npm run test:replication`; two profiles, reconnect/late join, authority transfer, rejection and budget diagnostics |
| Prefabs | `npm run test:prefabs`; detached/linked/nested/variant placement, explicit references, limits, atomic rollback/reconciliation, undo, legacy projection, and recursive asset retention |
| Layer history/commits | `npm run test:spaces` and `npm run test:storage`; canonical round trip, unchanged-object dedupe, owner-only commit/revert, visitor attribution, signed replacement on revert, and blob GC retaining every reachable history object |
| Layer history diff/apply | `npm run test:spaces`; component matching by stable id, live-direction diffs, selective apply as per-object signed deltas, complete authored payload on restore, and per-component revert leaving the rest of the object alone |
| Layer branches/forks | `npm run test:spaces`; checkout extending the branch it checked out, detached-head representation, refusal over uncommitted work, forks keeping IDs and changing only colliding ones, and forks merging back whatever number their source has |
| History format/Git backups | `npm run test:spaces`; real Git accepting an export and its clone reading back identically, a later export extending an earlier one, a current-only export holding nothing older, importing a shortened copy without losing protection for the full history, Git edits and merges arriving unsigned, newer formats staying viewable and unwritten, bounded index writes, and the frozen samples |
| Layer merge/review | `npm run test:spaces`; both-sides-deleted as agreement, delete-versus-modify as a conflict, component and metadata conflicts, deterministic merge base, two-parent merge commits through the signed replacement path, ID translation into a fork whose IDs changed, and incoming proposals surviving GC until discarded |
| Prefab history | `npm run test:prefabs`; a commit per revision alongside the still-capped ring, a revision readable past it, forward-moving revert, variant merge-from-base with base-changed conflicts, sharing and adopting keeping upstream lineage, and a deleted Prefab's history becoming collectible |
| Portable world saves/layers | `npm run test:spaces`; `.grid-save` validation, independent import, owner-only atomic restore, active/visible/background runtimes, requester-filtered owner-signed catalogs, rejection of unsigned/mismatched responses, presence privacy and health-dip retention |
| Cameras/Flatland/animation/timelines | `npm run test:camera`, `npm run test:input`, and `npm run test:cinematics`; MMO/directional default mapping and custom-binding precedence, right-drag facing ownership with same-frame travel and per-avatar opt-out, Flatland enter/exit/zoom/resize/grounded pose, viewer-only presentation/depth/picking/transform proxies and dependency reload, authored-camera/WebXR suspension, plus cinematic activate/consent, blend, scrub/restore, reverse/loop/seek, and missing-target fallback |
| Physics solver, joints, contacts | `npm run test:physics` (includes every Physics Lab scenario), `npm run physics:lab`, `npm run test:components`, `npm run test:replication`, `npm run test:navigation`, AI Dev tests, and `npm run build`; then `physics lab spawn all` in a live client: every component `ready`, the physics task never budget-disabled, Reset/Go pads working, and a reload restoring jointed scenarios intact |
| Navigation/AI | `npm run test:navigation` and `npm run test:physics`; rebuild/cancel, path invalidation, agent budgets, authority fail-closed |
| Audio/rendering/World UI | `npm run test:rendering`; viewer-local adaptive quality/hysteresis, renderer plus post-process resize, desired-versus-applied WebXR state, Performance monitor counters, accessibility fallbacks, budgets, focus/navigation, dependency reload and cleanup |
| WebXR | `npm run test:webxr`; session/frame-driver ownership, hand/controller input, selection versus grab threshold, permission-aware local preview, one final commit/undo, cancellation, dependency teardown, and camera restoration; repeat core interactions on real hardware |
| PDF or Electron loading | `npm run test:files` and `npm run build`; packaged/static HTTP path; real image-bearing PDF, a document of 100+ pages, search and selection on desktop and in a placed window, and fallback |
| macOS packaging paths | `npm run test:build-mac`; use `npm run build:mac:unsigned` for an unsigned local packaging smoke build, `build:mac:local` only with a signing identity, and release `build:mac` only with complete notarization credentials |
| Windows draft-release packaging | `node --test test/windows-release.test.mjs`; exact source/draft/tag/version guards, unsigned x64/ia32 PE checks, installer/blockmap/updater/checksum parity, immutable same-name upload behavior and preservation of existing assets; run the Windows workflow for real packages and exercise install/update separately |
| Multiplayer/permissions | At least two isolated profiles; owner and visitor behavior; reconnect/reload |
| Profiles/identity/chat signing | `npm run test:profiles`; create/full/guest upgrade, wrong-password rejection, unlock/switch/lock/delete, local/shared cleanup, password change, backup/import, migration, signed-message reload; timed unlock secure-storage refusal, clean-quit timing, consume/re-arm, switch authorization, Lock revocation, crash/expiry/clock/corruption; separate exact-window/address one-shot renderer-reload credentials and revocation; queued server denial drains networking/shutdown before one picker transition; absolute `GRID_USER_DATA_DIR` isolation |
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

### The shared-browser two-client matrix

Automated browser tests cover policy, panels, and sharing together:

```bash
npm run test:browser
npm run build
git diff --check
```

They do not prove real capture, WebRTC media, or Electron input dispatch. Use an
Electron owner and a second isolated profile in the same space:

1. Run `browse shared https://example.com`, place the shared window, and verify
   the viewer receives the page's video and guest audio.
2. Inspect the anchor and confirm `params` contains only `version`, `shareId`,
   and `generation`.
3. Navigate and switch tabs on the owner. The viewer must follow the active
   guest and must not remain on the old tab after a failed replacement.
4. Pause/resume LIVE and confirm tracks stop and reconnect. Rebuild
   `core.browser` and `core.ui` while live and while paused; live reconnects,
   while paused must stay paused.
5. Enable Control and exercise pointer, wheel, and keyboard input. `Escape` must
   return focus locally without reaching the guest.
6. Revoke Control, then leave active colocation or the permitted layer. Input
   must be rejected and the peer stream must close.
7. Rejoin/reconnect and require a fresh stream/negotiation rather than reusing
   stale input or capture authority.
8. Close/retract the shared window and confirm tracks, peers, capture grants,
   and input gates are gone. A new share must start signed out in a new
   temporary partition.

On every Electron bump, remeasure both the shared guest's
`will-attach-webview` partition rewrite and exact-frame `WebFrameMain` capture,
in addition to the ordinary panel empirical contracts at the top of this guide.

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
- The avatar-disc rework replaced two parallel drawing routines with one
  catalog. `src/core/avatarDisc.js` owns the pattern styles, the ambient
  effects, and `buildAvatarDiscLayers()`, which returns renderer-agnostic layer
  descriptors; `AvatarEntity` rasterizes them into Three.js meshes and the
  Cyberdeck preview rasterizes the same descriptors into SVG. Adding a pattern
  is a catalog entry, never a second drawing routine. Preserve:
  - The **`signature` pattern is derived from the owner's public key** (plus a
    small `variant` integer) and must never be transmitted. Peers rebuild it
    from the `publicKey` already in the presence payload, so the seeded RNG has
    to stay synchronous, pure, and engine-stable — hence FNV-1a and mulberry32
    rather than `crypto.subtle`. It is a layout seed, not a security primitive.
  - Identity discs are built from **structural archetypes**, and the archetype
    is the FIRST value drawn from the seeded stream. That ordering is load
    bearing: `avatarDiscSignatureArchetype()` recovers it with a single draw so
    the Cyberdeck can name what a reroll produced, and a test asserts the label
    agrees with the geometry. Seeding parameters alone produced discs that all
    read as concentric bands with a centre dot — variety has to come from
    different structures, not from more numbers. Two properties are tested and
    should stay tested: every archetype is reachable, and fewer than 10% of
    discs fall below the density floor that made them look unfinished.
  - `sanitizeLayer` lowers every authoring helper into one explicit form —
    angular layers become a `marks` array whose entries carry their own
    placement, radii, role, and opacity. Renderers must not re-derive spacing
    or alternation; that is what lets a pattern place marks irregularly.
  - The SVG preview draws **exact projected geometry**, not stroked dashes: a
    horizontal circle projects to an ellipse and a circular arc to an
    elliptical arc on it, so `A` commands reproduce the disc rather than
    approximating it. Dash patterns cannot express per-mark placement at all.
  - Non-identity patterns must **ignore the seed**, or two peers would disagree
    about a disc the user authored.
  - `MAX_AVATAR_DISC_PRIMITIVES` is a real budget, not a guideline: the
    composed face is cloned onto the underside, so every primitive is drawn
    twice on every disc in the room. Layers share one geometry and one material
    per role; do not go back to a material per segment.
  - Catalog order **is** the gallery's layout — the Cyberdeck emits a group
    heading whenever the group changes as it walks the list, so a style filed
    away from its group strands a heading. A test holds this.
  - Motion has a speed (`motion`) and a manner (`motionStyle`), and the two
    are separate on purpose. `applyAvatarDiscMotionStyle` maps an accumulated
    angle onto a displayed rotation and `avatarDiscMotionRate` shapes the rate;
    both renderers call them, so a style cannot come to mean two things. Layers
    keep their own accumulated angle rather than their displayed rotation —
    that is what lets `tick`/`sway` change style or direction mid-flight
    without losing their place. Rates must stay non-negative: direction is the
    `reverse` flag's job, not a rate that goes through zero.
  - `setAvatarDisc` classifies what changed before it does anything.
    Motion fields are read live by the update loop and must NOT rebuild;
    colour fields only retint. A rebuild discards the accumulated angles, so
    rebuilding on a motion change snaps every track back to its authored start
    — the exact thing the accumulated angle exists to prevent. The rebuilds
    that do have to happen carry the angles across by position.
  - An eccentric layer's offset group is the PARENT of its spin group. Nested
    the other way the layer orbits the disc origin in 3D while the SVG preview
    — which pivots at the layer centre — shows it spinning in place.
  - Seeded opacity comes off an eight-rung ladder (`alpha()` in the signature
    context), because renderers share one material per (role, opacity) pair
    and a continuous draw mints a material per mark. Authored catalog values
    never pass through it and stay exact.
  - Saved discs live in core.ui's profile-scoped `grid.storage`, not in the
    profile, and are re-normalized on read so a preset written before a schema
    field existed comes back complete.
  - Appearance no longer rides the 10 Hz tick. `PresenceManager` splits the
    broadcast: a motion tick carries pose/gaze/speaking plus a short identity
    key, and the complete presence goes out on change, when a peer joins, on
    reconnect, and on the `APPEARANCE_HEARTBEAT_MS` heartbeat. The reason it
    was done: appearance size no longer multiplies by ten, so the disc schema
    is free to grow.
    Invariants that hold this together:
    - **The receiver MERGES.** `_handlePresenceUpdate` folds each payload onto
      the stored record. Replacing would blank a peer's name, colour, disc and
      activity nine ticks in ten — and `activity` is what decides both avatar
      visibility and whether a peer may re-seed bytes (`_mayReseedInSpace`).
    - **The first broadcast of a session is always complete**, as is the first
      one after a reconnect. A peer cannot interpolate someone it has never
      been introduced to.
    - **Motion ticks identify by `k`**, `shortPresenceKey(publicKey)` — the
      `'04' + 16 hex` prefix, 64 bits. Receivers learn short→full from any
      packet carrying the full key and DROP ticks for unlearned prefixes (the
      heartbeat introduces their owner within seconds); departure forgets the
      mapping. Presence broadcasts are unsigned either way, so the prefix
      weakens nothing. The mapping never keys a record — `remotePresences`
      stays keyed by the full public key.
    - **An unmoving avatar sends no motion ticks.** The tick is suppressed
      when its rounded wire form is unchanged; the signature is the serialized
      payload, so camera jitter below the rounding step cannot defeat it and
      any rendered change (pose, gaze, speaking) restarts the stream. Nothing
      sweeps presences by time — removal is event-driven — so the appearance
      heartbeat is the only liveness an idle peer needs.
    - **Speaking stays explicit on every tick.** Under merge semantics an
      omitted field means "unchanged", so omitting `speaking:false` would
      leave a peer's rings on forever. Gaze, by contrast, is replaced
      wholesale, which is what lets an unset target be omitted AND clear.
      `audioLevel` rides only while speaking, so the receive boundary enforces
      the pairing: merging a `speaking:false` payload zeroes the stored level.
      The party HUD meters that stored level without consulting `speaking`,
      and the merge alone would freeze it at the last spoken value.
    - **No revision counter on the wire.** A per-session counter resets when
      the manager is rebuilt — a module reload is enough — so a receiver
      cannot treat it as monotonic. The part of appearance that did outgrow
      the heartbeat, a composed disc's design, is carried by a content digest
      plus a request for the body instead (see the composed-disc notes below).
    Motion coordinates are rounded on the wire (millimetres, milliradians);
    an unrounded double is ~19 characters of precision nothing resolves.
  - An unknown or missing `effect` / `motionStyle` resolves to the inert
    default, so profiles written before either existed keep looking and moving
    exactly the way they did.
- Composed identity discs and the Identity Disk Builder added a second disc
  format beside the classic one; `docs/IDENTITY_DISCS.md` is the reference.
  A **classic** disc is the thirteen scalars and one catalog pattern. A
  **composed** disc keeps those scalars and adds `v: 2` and a `design` (layers,
  palette, shell, marker, stacked effects) authored in the builder. Both are
  supported indefinitely. Preserve:
  - **Classic discs are frozen.** `normalizeAvatarDisc` returns exactly the
    thirteen keys for a classic disc, and the classic catalog, the classic
    world path, and the classic preview path are untouched. One test hashes
    the normalized disc, layer descriptors, and animated preview markup across
    the whole catalog against a digest recorded before composed discs existed;
    if it fails, a classic disc changed. New capability goes in composed
    branches (`layer.shapes`, `isComposedAvatarDisc`), never into the classic
    ones.
  - **The classic fields ARE the compatibility layer.** They ride every
    composed disc in every wire form, because an older build reads the fields
    it knows and ignores the rest. Never move a shared field (colors, motion)
    into the design, never make a composed disc valid without its classic
    fields, and keep `syncClassicFallback` on the apply path so the fallback
    effect follows the design.
  - **`design` decides the format, not `v`.** A claimed version with no usable
    design is a classic disc. Callers that spread a disc carry its design
    along, so anything that means "switch to a classic pattern" must go
    through `toClassicAvatarDisc` first — spreading the current disc into each
    gallery tile once drew the custom design sixteen times.
  - **One parameter spec drives normalization, lowering, and the builder's
    control** (`DISC_LAYER_KINDS`, `DISC_LAYER_COMMON`, `DISC_SHELL_PARAMS`,
    `DISC_MARKER_PARAMS`). Add a field there, not in three places. A design is
    bounded JSON: clamped and rounded numbers, closed choice lists, text
    stripped of control/format characters, capped layers and serialized size,
    and normalizing is a fixed point. A field that does nothing in its
    configuration is not written.
  - **Layers lower into shapes, and both renderers consume the shapes.** A new
    layer kind is one lowering function; it must not grow a drawing routine
    per renderer. The world merges shapes that share a color and opacity into
    one geometry, which is why a composed disc's budget is triangles
    (`MAX_AVATAR_DISC_TRIANGLES`, trimmed deterministically so every peer
    drops the same marks) and not the classic per-mark primitive count.
  - **Lifted, tilted, or floating layers are not mirrored.** Face layers are
    cloned onto the underside with the face; a layer in space is one object in
    the room and lives in `_discSpatialVisuals`. An orbiting but flat layer is
    still a face layer.
  - **Authored designs do not read the owner's key.** Scatter and uneven
    lengths are seeded by an integer in the design. The one exception is a
    glyph ring whose `source` is `key`, which prints a fingerprint every peer
    already holds. The key-seeded generator (`generateSignatureDesign`) runs
    once on the owner's machine and produces ordinary authored data, so it may
    change freely — unlike the classic `signature` pattern, which every peer
    rebuilds and so can never change.
  - **Glyph text is drawn on other people's screens.** It is sanitized in the
    schema and escaped in the preview; the world draws it into a canvas, never
    into markup.
  - **The design rides a digest, not the heartbeat.** A complete appearance
    broadcast carries `design` plus `dh`; a bare heartbeat carries the classic
    fields, `v`, and `dh`. A receiver without that design broadcasts
    `presence-design-request` and the owner answers, rate limited both ways.
    `dh` is attached on send and stripped on receive and is never part of a
    stored disc; the receiver keys its cache by the SENDER's digest, because
    recomputing it would disagree whenever two builds normalize differently
    and the receiver would ask forever. A classic disc is never wrapped.
  - **The builder edits a draft.** Nothing reaches the profile until Apply,
    which is the only path from the builder to `updateProfilePersisted`. Keep
    the recoverable draft until both the encrypted vault and profile index have
    been durably written; a rejection, unavailable save API, close/reload during
    the write, or a false/empty result leaves the draft dirty and the applied
    profile unchanged for retry. Edits made while a save is pending remain
    dirty relative to the successfully saved snapshot. A control mid-gesture
    `preview`s (no history) and commits on release, so a drag is one undo step;
    the panel is rebuilt on commit only — rebuilding it under a slider ends the
    drag — and restores scroll and the focused control by `data-dsk-key`. The
    stage holds a real, unregistered `AvatarEntity` in a private scene; on close
    it must dispose the entity, renderer, and WebGL context. Builder teardown
    must also call its `registerKind()` disposer so desktop builders close and
    placed views detach without removing a newer registration.
  - **Replacing a custom design from the Cyberdeck stashes it** under Saved
    discs. A classic pattern is one click in a gallery and must never be the
    click that loses the design. Every replacing control — pattern tiles,
    reset, and applying a saved disc — goes through `_preserveCustomDisc`,
    which refuses the replacement when the design is not already in the
    library and the stash cannot be written.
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
- PR #220 added the separate `core.browser:shared` owner-authoritative stream.
  Preserve ordinary-panel privacy, the three-field public descriptor,
  owner-local URL/session/surface state, fresh non-persistent shared partitions,
  signed/bounded signaling and input, one-shot exact-frame capture grants, and
  fail-closed revocation on pause, retract, surface change, permission loss,
  reload, and teardown. Do not imply the current product has TURN, recording,
  shared clipboard/file transfer, per-viewer control, or session recovery.
- The sign-in follow-up flipped panel persistence: ordinary tabs share a
  profile-scoped `persist:grid-panel-browser-<opaque scope>` partition by default
  (so one login covers every panel in that unlocked profile but never another
  Grid profile), and a random per-profile epoch became the incognito jar — per-tab
  incognito surfaces (`persist: false`), excluded from session restore,
  browsing history and per-site zoom writes. Overlapping tabs lease one random
  epoch; the last release retires that partition synchronously before asynchronous
  storage/cache/auth cleanup, so an immediate reopen cannot reuse or race it. The ⋯
  menu's "Clear browsing data…" is the user-facing way out of the kept
  session: a window-authorized IPC (`grid:browser-clear-data`) empties the
  active profile's persistent jar and current incognito epoch, then reloads
  only that profile's live non-shared guests, behind an in-chrome confirmation
  menu. Preserve: panel, pop-out, and shared-browser partitions remain isolated
  from one another; a browsed guest presents ONE coherent Chrome identity —
  `normalizeBrowsedUserAgent` strips the Electron and app tokens and reduces
  the version to real Chrome's `x.0.0.0` wire form, and
  `applyBrowsedIdentity` (electron/browser-identity.js) sets that string,
  `navigator.userAgentData` and the `Sec-CH-UA` headers together through CDP's
  `Emulation.setUserAgentOverride`, because `session.setUserAgent` changes the
  string alone and leaves the metadata reporting Chromium with no
  `Google Chrome` brand, which no real Chrome does. A panel webview mounts on
  `about:blank`; main waits for this override before its first real navigation. Do not reintroduce the
  per-host Firefox impersonation this replaced: measured on the live sign-in
  page, a Firefox UA string is contradicted in one line of JavaScript each by
  `navigator.userAgentData` (Chromium-only), `navigator.vendor` and
  `window.chrome`, and imitating a different ENGINE cannot be finished — V8
  stack formats and WebGL strings are not shimmable. Sign-in itself is NOT
  guaranteed and no claim here should imply it is: Google does not support
  embedded browsers, and its refusal is a background risk verdict — measured
  landing on `/v3/signin/rejected` with the identifier field still empty, and
  a session that passed once (through 2-Step Verification) was refused later.
  Sign-in pages (`isSignInFlowUrl`) are never written into the panel session
  record — a restored accounts tab can only re-show a dead flow's rejection
  screen. The URL bound is a runaway brake at
  16 KiB, not a shape judgment — Google's post-login
  `accounts.youtube.com/accounts/SetSID` redirect measured ~3 KiB and the old
  2 KiB cap was exactly the "address cannot be opened in a browser panel"
  login bug; and every browsed session gets the `select-webauthn-account`
  picker (electron/browser-webauthn.js) — without a listener, Chromium
  cancels multi-account passkey sign-ins outright. macOS Touch ID passkeys
  stay env-gated (`GRID_WEBAUTHN_KEYCHAIN_GROUP`) until a signed build's
  `keychain-access-groups` entitlement carries the same group.
- Bookmarks and a browser Settings page were added to both browsing surfaces.
  They are profile-local records alongside history, home and per-site zoom
  (`core.browser:bookmarks:v1`, `core.browser:settings:v1`), never replicated,
  never placed in the world and never reachable from a shared browser — a
  shared window is public and temporary, so its star and bookmarks bar are
  hidden outright. Preserve: settings are read once per panel and refreshed
  through `onBrowserRecordsChanged`, because the toolbar syncs on every
  main-process state push and must not read storage there; every settings field
  is one of a fixed set, so a corrupted record can only fall back to a default;
  the search engine is passed INTO `resolveBrowserInput` rather than read by
  `urls.js`, which would make `urls.js` and `store.js` a cycle; a search
  template's `%s` is filled with a FUNCTION replacement, because `$&` inside an
  encoded query is a `String.replace` substitution pattern; the bookmark cap
  refuses the next bookmark instead of evicting the oldest, since unlike history
  every entry was kept deliberately; and the desktop window keeps its OWN
  bookmarks, settings and search choice in its own `grid-external-browser:`
  scope, mirroring rather than sharing the panel's — its cookie jar is separate
  too. The desktop window resolves a SEARCH itself (so its engine choice
  applies) and passes anything address-shaped through unchanged for
  `electron/browser-urls.js` to resolve authoritatively; `createTab` there
  requires a real web address, which is why a blank new tab is a panel-only
  setting.

  Two things about zoom moved with the Settings default, and both are
  load-bearing:

  - `rememberHostZoom` no longer deletes a host at level 0. That sentinel was
    correct while a missing entry meant "leave the guest alone"; a default zoom
    makes it mean "use the default", so deleting would leave 100% as the one
    level a site could never be pinned at. The map does not grow from passive
    browsing — the only writers are an explicit zoom gesture and the wheel
    handler below.
  - A zoom level set while a document is LOADING is discarded. Measured on
    Electron 43: the default arrived on `did-navigate` and the page still came
    up at 100%, because Chromium re-initializes a guest's zoom from the session
    as the page comes up, while the same level set on an idle page sticks. So
    the panel asserts the level when the address changes AND again when loading
    finishes, and never on the pushes in between — main's command handler ends
    in `pushState`, so a continuous re-assert would re-enter through the state
    channel. Ctrl/Cmd+wheel is applied by main and only reported back, so a
    level that arrives on an idle page with no navigation is read as the user's
    own gesture and remembered, which is what makes the wheel as durable as the
    ⋯ menu's control.

  A bookmark stores the guest's FULL address, which the state channel does not
  carry: `statePathFor` reduces every push to origin+pathname because that is
  where single-use tokens live and those pushes feed history, the session and
  placed tabs. So the panel asks for it explicitly with the `current-url`
  command — an early return alongside `open-window`, which already hands the
  same value back for the same reason — once per navigation, and falls back to
  the reduced address if that cannot be answered. `pushState` also carries a
  `navigation` counter, bumped on `did-navigate`/`did-navigate-in-page` and
  containing no part of the address: without it two pages that differ only in
  their query (one video and the next) are indistinguishable to the renderer,
  and the star would describe the wrong one. Do not widen the reduction in
  `statePathFor` to solve this — the explicit, user-initiated read is the
  boundary.
