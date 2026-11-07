# Grid Zero

Grid Zero is a local-first spatial creation and collaboration environment. It runs in
Electron or a browser and combines a Three.js world, editable objects and files,
creator components, managed 2D/3D UI, local profiles, and LAN multiplayer.

Grid Zero is under active development. The sections below describe what is in the
current source; planned work is kept separate under [What is next?](#what-is-next).

## What works today

- **Build spatial worlds** — spawn lit primitives, import common 3D formats,
  arrange nested objects, lock movement, edit transforms and properties, and use
  undo/redo for world changes.
- **Enter immersive XR** — in a compatible headset browser, enter an immersive
  session, map Vision Pro gaze-and-pinch or Quest hands/controllers to object
  actions, and grab permitted objects through the ordinary undo/persistence/sync
  path. Physical Vision Pro and Quest validation is tracked in the WebXR guide.
- **Author with components** — add models, lights, text, materials, media screens,
  audio, particles, camera effects, triggers, timers, state machines, animation,
  portals, spawn points, walkable colliders, and parent attachments without
  creating a new entity type.
- **Bring in local content** — drop or paste files into the world, browse local
  folders, render images/PDFs/text/media/models, store files in a personal
  inventory, and save configured objects as reusable Prefabs.
- **Manage spaces** — create personal layers, visit another user's layer, use the
  shared Plaza, configure layer entry and per-object edit/delete access, select a
  starting location/movement mode, and create named world saves. Any user can
  make a save; only the space owner can restore one when it replaces world objects.
- **Collaborate directly** — discover Grid servers on a LAN or manually pair with
  an explicitly exposed server over authenticated TLS, then see colocated presence,
  chat, call with spatial WebRTC audio, and transfer content-addressed files with
  SHA-256 verification and re-seeding.
- **Use isolated local profiles** — create a passwordless guest or a full profile,
  encrypt the signing identity with a password, switch or lock profiles, and
  export/import encrypted identity backups. Electron can optionally remember a
  full profile in operating-system secure storage for a bounded password-free
  reopen window after a clean quit.
- **Inspect and manage local data** — use the Cyberdeck Data page to review local
  traffic and storage, tune preview limits, clear caches, and access legacy-data
  utilities without mixing those controls into general settings.
- **Extend the runtime** — hot-load ES modules, register entity/component/window/
  widget kinds, use owned hooks and lifecycle cleanup, and reload modules without
  restarting the world.
- **Test a complete core runtime overlay** — build or install a verified
  `.gridcore` image that replaces the full JavaScript core on the next reload,
  with compatibility checks, signature policy, boot confirmation, and automatic
  rollback to a previously confirmed image or the bundled recovery core.

## Tech stack

| Area | Technology |
|---|---|
| Runtime | Patched Node.js 22.23.4+, 24.22.1+, or 26.12.1+; native ES modules |
| 3D | Three.js 0.180, Spark 2.1 Gaussian splats |
| Desktop | Electron 43 (Chromium 150, Node 24) |
| Build | Vite 5 |
| Backend | Express 5 + `ws` |
| Voice | WebRTC, spatial audio, voice activity detection |
| LAN discovery | UDP broadcast and server mesh |
| Direct public peers | TLS-only server mesh with profile-owned server identity |
| Identity | ECDSA signing; Argon2id/AES-256-GCM profile vaults |

WebXR has an initial immersive interaction slice targeting Apple Vision Pro and
Meta Quest; see [WebXR](./docs/WEBXR.md) for the hardware test matrix.
Electron app can explicitly share an OS window or display into a placeable,
view-only-for-peers Screen Share surface; `share rustdesk` launches an installed
RustDesk client and lets the owner select its native session window. Direct
in-panel remote-desktop input is not implemented yet.

## Getting started

### Prerequisites

```text
Node.js >= 22.23.4 < 23, >= 24.22.1 < 25, or >= 26.12.1 < 27
npm >= 9
```

### Install

```bash
git clone https://github.com/TheCuriousNerd/grid.git
cd grid
npm install
```

### Run

```bash
# Electron development: Vite HMR + embedded backend
npm run electron

# Browser development: backend + Vite
npm run dev:full

# Packaged/static HTTP path with repo-local grid_data
npm run build
npm run mvp

# Hosted dist/ plus a self-contained offline dist/grid.html
npm run build:web
```

Useful lower-level commands:

```bash
npm run dev          # Vite renderer only, http://localhost:5173
npm run server       # Backend only, starts at port 312
npm run serve:remote # Build + serve one proxy-ready renderer/API/WS origin
npm run preview      # Preview dist/; start the backend for full features
npm run build:web    # Hosted dist/ + self-contained offline dist/grid.html
npm run build:core-image # Complete portable core overlay in dist-core-image/
npm run build:mac:unsigned # Unpacked, unsigned macOS app for local development
npm run build:mac    # Signed + notarized macOS package in dist-electron/
npm run build:mac:local # Signed local-only macOS test package (not notarized)
npm run build:win    # Windows installer + portable builds (x64 + 32-bit) in dist-electron/
npm run build:linux  # Linux AppImage for the host architecture in dist-electron/
```

For routine local macOS packaging, use `npm run build:mac:unsigned`. It creates
an unpacked `.app` under the architecture-specific `dist-electron/mac*`
directory without requiring signing or notarization credentials. It is a local
development artifact, not a distributable release or updater asset, and macOS
may warn about or block it when it has been downloaded or moved between
machines.

Use `npm run build:mac:local` only when testing signing, entitlements, or other
behavior that needs a suitable local signing identity. It verifies the bundle's
signature but deliberately skips notarization.

`build:mac` refuses to silently emit an unnotarized release. Supply one complete
electron-builder notarization credential set in the environment: App Store
Connect API key variables, Apple ID/app-specific password/team variables, or an
`APPLE_KEYCHAIN_PROFILE` previously created with `xcrun notarytool
store-credentials`. The build then verifies the bundle signature, Gatekeeper
acceptance, and stapled ticket before it succeeds.

The backend tries port 312 and increments if it is occupied. Browser clients can
override the endpoint with `serverHost`, `serverPort`, and `serverProtocol=ws|wss`
query parameters. A `profile` query parameter isolates browser preferences for
local multi-client testing.

`npm run mvp` sets `DEV_LOCAL_DATA=true`, so it writes to this checkout's
`grid_data/`. In the current implementation it starts the development command
chain but Electron serves the previously built `dist/` renderer, so run
`npm run build` first. Do not commit that directory. Production Electron uses
its normal application data directory.

### Core runtime images

`npm run build:core-image` emits an unpacked image and portable `.gridcore`
artifact under `dist-core-image/`. A core image is a coherent, all-or-nothing
overlay for the JavaScript `core.*` modules; it does not replace Electron
main/preload, the backend, native integrations, the verifier, or the packaged-app
updater. Installation and activation are separate, and activation takes effect
only on the next reload.

Normal packaged use requires an Ed25519 signature from a key trusted by the
installed recovery runtime. Unsigned local or branch images require the
host-only **Developer Mode** switch. Manage images under **Cyberdeck → System →
Updates → Core runtime** or with the `update core …` console commands. See
[Core Images](./docs/CORE_IMAGES.md) for building, signing, GitHub installation,
rollback, and verification.

### Private phone or tablet access

The profile picker's **Mobile access** switch (above Discoverable) is the
simplest direct path. Turn it on, open the HTTP address once (normally
`http://<lan-or-tailscale-ip>:312`), and use the warning screen to:

1. Download and explicitly trust this Grid installation's local certificate
   authority on the phone.
2. Open the secure address it shows (normally
   `https://<lan-or-tailscale-ip>:313`).

Grid keeps localhost HTTP for Electron and adds the companion HTTPS listener for
phones. The local CA is generated once inside Grid's data directory; its private
key never leaves the host, while server certificates are reissued for the
machine's current private LAN and Tailscale IP addresses. The warning page shows
the CA's SHA-256 fingerprint. Install only the certificate downloaded from your
own Grid, and restart Grid after a network-address change so a new leaf
certificate includes it.

The switch is one machine-wide setting shared by every profile, applies while
Grid runs, and can only be changed on the machine itself. Plain
`http://<lan-ip>` intentionally stops at the warning because profiles need a
secure context; the trusted HTTPS address carries the renderer, storage API, and
secure WebSocket together.

Set `GRID_HTTPS_PORT` to choose the companion port. `GRID_HTTPS_HOSTS` may list
additional exact DNS names/IPs for the generated certificate:

```bash
GRID_PORT=312 GRID_HTTPS_PORT=8443 \
GRID_HTTPS_HOSTS="my-mac.tailnet.ts.net" \
npm run serve:remote
```

Tailscale Serve remains the no-certificate-install alternative. Turn Mobile
access on, run `tailscale serve 312`, and open
`https://<machine>.<tailnet>.ts.net` on the phone. A phone on the same LAN with
Tailscale installed normally connects peer-to-peer at LAN speed.

`GRID_TRUSTED_ORIGINS` remains the explicit-allowlist alternative for origins
the switch does not cover:

```bash
# Use the exact private HTTPS origin that the remote device will open.
GRID_TRUSTED_ORIGINS="https://my-mac.tailnet.ts.net" \
GRID_PORT=312 \
npm run serve:remote

# In another terminal, keep the private proxy in the foreground.
tailscale serve 312
```

Open the `https://…tailnet.ts.net` URL on the phone or tablet. `serve:remote`
builds the renderer and serves it together with the storage API and WebSocket;
the lower-level `npm run server` command does not serve the renderer. If port
312 is occupied, stop the conflicting process or choose a different
`GRID_PORT` and give the same port to the proxy.

Keep the Serve terminal open while using Grid and press Ctrl+C when Grid stops.
Avoid `--bg` for this temporary path: background Serve configurations persist
until explicitly disabled and could later expose an unrelated process that
reuses the port. See the current
[Tailscale Serve guide](https://tailscale.com/docs/features/tailscale-serve).

The standalone command uses this checkout's `grid_data/` by default. Set
`GRID_DATA_DIR` to an explicit directory to use another data set, and do not
point two running Grid processes at the same directory.

Keep this endpoint private. The proxy must connect to Grid over loopback,
preserve `Host`, support WebSocket upgrades, and expose HTTPS. Restrict access
with the proxy or tailnet ACL; do not use Tailscale Funnel or other public
ingress. `GRID_TRUSTED_ORIGINS` is not a login, and a Grid profile password
encrypts the identity vault only—not worlds, messages, preferences, cached
metadata, or file bytes.

## Controls

Bindings are editable in **Cyberdeck (`C`) → Settings → General → Keybinds**.
Click a slot to rebind it, or press its **✕** to clear that key; a cleared action
stays listed as unbound and stays that way across restarts until you bind it
again or reset to defaults.
Defaults include:

| Input | Action |
|---|---|
| W/A/S/D, Space or Page Up, Z or Page Down | Move / fly up / fly down |
| Q/E or ←/→, right-drag | Rotate / look |
| ↑/↓ | Tilt the camera up / down |
| Left Shift | Sprint |
| M / O / I / C | Space Map / Objects / Inventory / Cyberdeck |
| F / P / N / H / backquote | Friends / Party / Network / Help / Console |
| Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z | Undo / redo |
| Ctrl/Cmd+D | Duplicate selection |
| Shift while transforming | Snap |

In XR, press the round **WebXR** widget, or open
**Cyberdeck → Modules → `core.webxr` → Enter / Exit XR**, before the immersive
view replaces the page. The widget can be hidden or restored under
**Cyberdeck → Settings → Widgets**. Grid temporarily uses first-person navigation
and refuses entry while an authored cinematic camera owns the view. Apple Vision
Pro uses gaze-and-pinch for selection and grip-space movement; Quest hand select
(or a browser-reported hand grasp) grabs directly, controller squeeze/grip moves
objects, and controller trigger selects/interacts.

On coarse-pointer phones and tablets, touch controls enable automatically:
tap the world to select, double-tap to open or activate, drag the left half for
a movement joystick, drag the right half to look, and slide either screen edge
for altitude in Fly Mode. Override detection from
**Cyberdeck → Settings → General → Controls → Touch controls**.

## Architecture

`src/main.js` creates the `Engine`, which loads core modules in dependency order.
Modules communicate through a manager-owned event bus and live API lookups. The
renderer is exposed as `window.grid` for development and automation.

The core load order is:

```text
storage → crypto → console → users → input
scene → audio → assets → ui
network → chat → permissions → entities → spaces → presence → webxr
files → components → physics → navigation → inventory → browser → desktops → voice
legacy → update → feedback
```

Important runtime boundaries:

- Space/entity snapshots contain serializable state and file manifests, not
  large file bytes. Bytes live in a content-addressed blob store.
- Personal layers are owner-authoritative. The Plaza is P2P-persistent and merges
  entity records with tombstones.
- Electron serves both development and production over HTTP, not `file://`, so
  Workers, blobs, PDF workers, WASM, and font assets keep working.
- Electron renderer isolation is enabled (`sandbox`, `contextIsolation`, and a
  narrow preload bridge; Node integration is disabled).
- Before `Engine` loads any `core.*` module, the recovery runtime may select one
  complete verified core image. A pending image is confirmed only after module
  readiness and startup-space restoration; import, initialization, or process
  failure rolls back without replacing the bundled recovery core.
- External runtime modules are trusted JavaScript today. The large capability
  catalog in `docs/PERMISSIONS.md` is a design specification, not a module
  sandbox that is currently enforced.
- WebXR owns the frame cadence only while an immersive session is presenting;
  object changes still cross the same permission-aware UI action boundary as
  desktop transforms and commit once when a grab ends.

## External module authoring

Start with [`public/modules/hello-grid.js`](./public/modules/hello-grid.js) and
the current-runtime section of the [Extension API](./docs/EXTENSION_API.md).
Ordinary client-only external modules are trusted, single-file ES modules today.
The supported package exception is a self-contained server add-on with validated
client/server entries under `public/modules/<slug>/addon.json`; see
[Self-contained server add-ons](./docs/EXTENSION_API.md#self-contained-server-add-ons).
Broader directory/ZIP distribution and the permission-sandbox designs in the
longer specifications are not implemented runtime contracts.

For space content that should remain useful to people who do not have the
module installed, compose registered `core:*` entity types with built-in
components and create them through `core.ui`'s permission-aware active-world
actions. A missing optional component can then degrade to the recognizable base
object while its serialized record is preserved. A custom entity type whose
provider is missing, disabled, broken, or unloaded is retained under its original
type and stable ID as an inert core-rendered placeholder. Its opaque data and
permission metadata continue to round-trip, and Grid activates the real entity
automatically when the provider returns. Custom rendering, behavior,
interactions, and components remain paused in the meantime, so reserve custom
types for cases that cannot be represented through core objects, components,
assets, Prefabs, and behaviors. See
[Compatibility-first module authoring](./docs/EXTENSION_API.md#compatibility-first-module-authoring)
for the decision order, examples, and multiplayer checklist.

### Repository map

```text
src/
├── main.js                    Browser entry and Engine startup
├── profiles/                  Profile picker and encrypted identity vaults
├── core/                      Module manager, loader, contexts, hooks, semver
└── modules/core/
    ├── storage/ crypto/ users/ input/
    ├── scene/ audio/ assets/ ui/ webxr/
    ├── network/ chat/ permissions/
    ├── entities/ spaces/ presence/
    └── files/ components/ physics/ navigation/ inventory/ browser/ desktops/ voice/ console/
electron/                      Sandboxed desktop shell and preload bridge
server/                        HTTP storage, WebSocket routing, P2P mesh
shared/                        Contracts shared by renderer and backend
public/                        Static assets and example external module
scripts/                       Builds, packaging, and deterministic smoke tests
test/                          Focused Node test suites
docs/                          Runtime references, specs, and roadmaps
```

## Development and verification

There is no single all-tests script. Use the checks that match the changed
surface; run `npm run` to see the complete current list. Common groups include:

```bash
npm run build
npm run smoke:test

npm run test:console
npm run test:minimap
npm run test:widgets
npm run test:windows
npm run test:objects
npm run test:files
npm run test:storage
npm run test:spaces
npm run test:components
npm run test:replication
npm run test:rendering
npm run test:physics
npm run test:navigation
npm run test:input
npm run test:webxr
npm run test:profiles
npm run test:prefabs
npm run test:modules
npm run test:core-images
npm run test:addons
npm run test:inventory
npm run test:browser
npm run test:desktops
```

Renderer/module changes should also be exercised in the app. For module work,
reload the changed module twice and test reloads of its registry/dependencies;
see [Module Hot Loading & Hooks](./docs/HOT_RELOAD.md).

## Documentation

The status column matters: some older long-form documents are design
specifications and intentionally describe more than the current runtime.

| Document | Status | Purpose |
|---|---|---|
| [Local Profiles and Data](./docs/PROFILES.md) | Current runtime | Profile vaults, guests, data boundaries, backups, migration, signed chat |
| [Core Images](./docs/CORE_IMAGES.md) | Current runtime | Complete verified core overlays, signing, activation, boot confirmation, and rollback |
| [Public Peer Connections](./docs/PUBLIC_PEERS.md) | Current runtime | Internet-facing peer connections: server identity, profile ownership claims, TLS-only transport, trust states, operator setup |
| [Objects and Components](./docs/OBJECT_COMPONENTS.md) | Current runtime | Object/space components, editor, behaviors, Prefabs, persistence |
| [Model Graph](./docs/MODEL_GRAPH.md) | Partly implemented | Component-native 3D model import: node addressing, unpack planning, export |
| [Layer & Prefab Source Control](./docs/LAYER_SOURCE_CONTROL.md) | Current runtime | Layer and Prefab commit history: attribution, semantic diffs, selective apply, revert, branches, forks, signed packages, three-way merge/review, and Prefab publish/pull |
| [WebXR](./docs/WEBXR.md) | Initial runtime slice | Vision Pro gaze-and-pinch, Quest hands/controllers, session lifecycle, object grabbing, current limits |
| [Flatland Mode](./docs/FLATLAND.md) | Initial runtime slice | Viewer-local orthographic navigation, grounded presence, presentation policy, and staged implementation |
| [Identity Discs](./docs/IDENTITY_DISCS.md) | Current runtime | Classic (legacy) and composed disc formats, the Identity Disk Builder, wire and compatibility rules |
| [VFX and Shader Architecture](./docs/VFX_AND_SHADERS.md) | Current runtime | Particle, material-shader, and camera-effect contracts and safety boundaries |
| [Widget System](./docs/WIDGET_SYSTEM.md) | Current runtime | Managed widgets, persistence, movement locking, hot reload |
| [Shared Browser](./docs/SHARED_BROWSER.md) | Current runtime | Owner-authoritative shared web sessions, WebRTC, input and privacy boundaries |
| [Screen Sharing and RustDesk](./docs/SCREEN_SHARING.md) | Current runtime | Placeable OS capture, view-only peer streaming, and installed RustDesk launch boundary |
| [Icon System](./docs/ICONS.md) | Current runtime | Semantic icon names, `grid:` tokens, the in-app Icon Reference, regeneration |
| [Module Hot Loading & Hooks](./docs/HOT_RELOAD.md) | Current runtime | Lifecycle, contexts, hooks, external modules, HMR |
| [Console Commands](./docs/CONSOLE_COMMANDS.md) | Current runtime | Built-in commands and extension command registration |
| [Standalone Web Build](./docs/STANDALONE_WEB_BUILD.md) | Current runtime | Serverless static hosting with in-browser (IndexedDB) storage, plus the single-file offline `grid.html` |
| [Smoke Tests](./docs/SMOKE_TESTS.md) | Current runtime | Fast server/WebSocket validation and targeted test map |
| [Extension API](./docs/EXTENSION_API.md) | Mixed | Current runtime module surface and compatibility-first authoring first; historical planned API afterward |
| [Module System](./docs/MODULE_SYSTEM.md) | Mixed specification | Implemented runtime status plus the broader architecture design |
| [Permissions](./docs/PERMISSIONS.md) | Mixed specification | Current layer/object mutation model plus planned module capability catalog |
| [MVP Task List](./docs/MVP_TASK_LIST.md) | Status/history | MVP completion record, post-MVP work, remaining hardening |
| [Component Power Roadmap](./docs/COMPONENT_ROADMAP.md) | Roadmap | Landed component tiers and remaining engine/VFX work |

## What is next?

Current high-value gaps include:

- Validate UDP discovery on separate physical machines and harden Plaza merge
  edge cases.
- Add object confidentiality and file read/download policies beyond the current
  layer-entry and object-mutation controls.
- Add robust multi-provider transfer failover/resume plus relay/NAT-traversal fallback
  for servers that cannot accept a direct public connection.
- Split large renderer chunks and continue performance/budget tooling for VFX.
- Turn external modules into a permission-enforced distribution system; the
  current runtime loader treats installed code as trusted.
- Continue the explicit VFX/particle roadmap, including collision, events,
  sub-emitters, mesh/ribbon renderers, and GPU scalability.
- Expand the first WebXR slice with locomotion, visible hand/controller models,
  haptics, spatial UI, passthrough/AR capabilities, and hardware-tested comfort
  and performance settings.
- Add direct owner-only input for shared native windows and production TURN/audio
  policy for Screen Share.

See [MVP Task List](./docs/MVP_TASK_LIST.md) and
[Component Power Roadmap](./docs/COMPONENT_ROADMAP.md) for the detailed backlog.

## Contributing

Contributions are welcome. Please open an issue before a large architectural
change. Preserve module hot-reload cleanup, owner-authoritative mutations,
managed window/widget ownership, HTTP-served Electron, and content-addressed file
boundaries when extending the system. For external modules, prefer core entity
types and built-in components so persisted space content has a useful fallback
when the module is absent.

## License

TBD
