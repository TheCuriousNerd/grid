# Grid MVP Task List

The MVP sections record the original milestone. All P0 and P1 items were
completed. The [growth status](#p2-post-mvp--growth) below reflects the current
checkout. See the [documentation index](./README.md) for feature guides.

## MVP Target (recommended)

Ship a stable **desktop-first (Electron)**, local-first shared-space MVP where users can:
- Enter a 3D space and navigate reliably
- Discover peers on local network and join their layers
- See presence/avatars in real time
- Spawn a small supported set of objects in a layer
- Re-enter a layer and see the same shared objects/state
- Interact with objects with clear rules (`select`, `open`, `move`, `delete` where permitted)
- Use text chat + basic direct messaging
- Use voice calls between peers
- Persist user settings, layer permissions, and layer/object state
- Drop files into a space as shared objects and download bytes on demand from a current provider

## Scope Assumptions For MVP

- Layer sync should carry object manifests/state, not raw file payloads.
- File entities should sync immediately as world objects using metadata (`id`, `hash`, `name`, `size`, `mimeType`, `owner`, and provider info or equivalent).
- Binary file data should be fetched on demand from the authoritative peer or another current provider.
- Downloaded file blobs may be cached locally by hash and become re-seedable.

## MVP Foundation

Working foundation:
- Core engine/module loading, scene render loop, input, basic UI overlays
- Local server + WebSocket + LAN peer discovery
- Presence broadcasting and avatar spawning (colocation-gated to the shared space)
- Chat systems (room chat + DM) and party/friends UI
- Voice signaling and WebRTC pipeline with spatial audio
- Layer persistence, remote layer snapshot sync, and permission persistence/routing
- Owner-authoritative layer sync (visitor edits validated by the layer owner) and P2P-persistent plaza (delta recording + tombstone merge on entry)
- File drag/drop entity spawning, clipboard paste, image previews, and manifest-based chunked file transfer with a content-addressed blob store (with GC)
- 3D model and Gaussian-splat file rendering (.glb, .gltf, .vrm, .obj, .stl, ordinary/Gaussian .ply, .fbx, .spz, .splat, .ksplat, .sog, .rad) with Show-model toggle
- Managed desktop/placed windows, screen widgets, minimap, object hierarchy,
  inventory, and reusable Prefabs
- Object and space components for models, media, audio, logic, interaction,
  environment, particles, material shaders, and camera effects
- Named world saves in Space Map, with owner-only destructive restore
- Passwordless guest profiles and password-encrypted local identity vaults with
  profile switching, locking, backup/import, and scoped preferences/documents
- Sandboxed Electron renderer with context isolation, Node integration disabled,
  and a narrow preload bridge for user-granted local-file references
- Smoothed movement, rebindable keybinds, background liveness (engine keeps ticking while hidden/minimized)
- Production build succeeds (`npm run build`)
- Automated smoke checks for core networking routes (`npm run smoke:test`) plus
  focused Node suites for console, UI, files/storage, spaces, components, input,
  profiles, and Prefabs

## P0 (Must Have Before MVP)

- [x] Fix permissions persistence API wiring
Done when:
- `PermissionManager` uses storage APIs that actually exist (`saveFile/readFile` or equivalent)
- Grants/revokes survive restart and reload correctly

- [x] Fix permission update network event routing
Done when:
- Permission updates sent over network are received and applied by other peers
- `canVisitLayer()` reflects newly granted/revoked access without manual hacks

- [x] Implement real remote layer entry sync (or explicitly scope it out of MVP UX)
Done when:
- Entering a peer layer loads meaningful remote state (not just notification/context switch)
- If temporarily scoped out, UI no longer implies it works and the path is clearly labeled unavailable

- [x] Persist personal layer/entity state
Done when:
- Spawned entities (at minimum files + basic objects) are restored on restart
- Layer metadata and active layer/context restore correctly

- [x] Define and support one canonical run mode for MVP
Done when:
- Documented command path works end-to-end with storage/network dependencies
- README run instructions match actual required processes

- [x] Add MVP smoke tests (manual script or automated)
Done when:
- At least: app boot, peer connect, chat send/receive, permission grant/revoke routing, voice signaling setup
- Local script can run these checks repeatably

- [x] Define and validate the supported object set for MVP
Done when:
- The MVP explicitly names which objects are supported in shared layers (at minimum files and basic primitives; directories only if their interaction model is clear)
- Each supported object has defined persistence, sync, and interaction behavior
Supported set at MVP completion: primitives (`core:cube`, `core:sphere`,
`core:pyramid`), files (`core:file`), and directories (`core:directory`,
display/expand only). The current source also registers cylinder, plane, capsule,
torus, and managed window anchors. Avatars remain transient presence objects and
are never persisted or synced as layer content.

- [x] Validate shared object sync + persistence for the supported set
Done when:
- Supported objects can be spawned into a layer and are restored after restart/reload
- A remote user entering that layer sees the same supported objects with consistent basic state
Verified with two identities on two servers: plaza spawn/move/delete sync live; visitor edits are routed to the layer owner, permission-checked, applied, and rebroadcast; personal layers restore after reload.

- [x] Ship basic object interaction for supported objects
Done when:
- Supported objects can be selected and at minimum opened/activated, moved, and deleted subject to permissions
- Unavailable actions are visible in UI instead of silently failing
Right-click ground: spawn menu. Right-click object: Move / Clone / Delete (+ Open/Download for files), permission-gated with disabled items shown. Double-click activates (opens files).

- [x] Ship manifest-based shared file download
Done when:
- File entities sync as manifests/state without embedding raw blobs in layer snapshots
- A remote user can request and download file bytes from the current provider
- File entities show a clear unavailable/offline state when no provider is reachable
Manifests carry hash/size/mime/owner only. Bytes transfer in chunks with SHA-256 verification, are cached in a content-addressed server blob store (`grid_data/blobs/`) that survives restarts, and downloaders automatically become re-seeders. Unreachable providers surface a retryable `unavailable` state.

## P1 (High Value, Can Land During MVP Hardening)

- [x] Unify or clearly separate DM chat vs room collaboration chat
Done when:
- Product behavior is obvious to users and code ownership is clear (one source of truth per chat mode)

- [x] Hide incomplete transfer actions until real shared download exists
Done when:
- The current UI no longer implies peer file transfer already works

- [x] Fix spatial voice positioning identity mapping
Done when:
- Remote audio positions track avatar/publicKey correctly during movement

- [x] Improve peer/user lifecycle consistency
Done when:
- Remote users are removed from user store on disconnect
- Reconnect/disconnect states are consistent and not stale in UI

- [x] Make network host/endpoint configurable
Done when:
- Non-default host/port can be configured without code edits

## Post-MVP Work Landed (since P0/P1 completion)

- [x] Blob store garbage collection (`POST /api/storage/blobs/gc`, keep-list + grace period, triggered by FileManager after boot)
- [x] Module cleanup: network panel UI extracted from NetworkManager into `ui/NetworkPanel.js`; ChatManager naming deduped (`network/RoomChatManager.js`, `chat/DirectMessageManager.js`)
- [x] Layer visibility/permissions over network: colocation-gated presence,
  owner-scoped permission levels, Space Map Access controls for
  Private/Friends/Public visibility, explicit Viewer/Editor/Admin/Blocked
  overrides, signed session access, active-visitor revalidation, and owner kick
  without permission change
- [x] Plaza P2P persistence: per-node `plaza_state.json` delta recording (even while away/offline), two-way merge with tombstones on plaza entry
- [x] Dynamic layers with Space Map management window (including Clear that persists as empty)
- [x] 3D model and Gaussian-splat import and rendering (.glb, .gltf, .vrm, .obj, .stl, ordinary/Gaussian .ply, .fbx, .spz, .splat, .ksplat, .sog, .rad) with Show-model toggle, scene lighting, whole-bounds click detection
- [x] Clipboard paste into world (images and text spawn as file entities); file previews survive restarts, transfers, and layer round trips
- [x] Movement polish (velocity smoothing, sprint, normalized diagonals) and rebindable keybinds with persistence and a MainMenu editor
- [x] Background liveness: engine ticks via Web Worker while the tab is hidden; Electron disables background throttling
- [x] Runtime module lifecycle: load/unload/reload, owner-scoped contexts and
  hooks, dependency validation, state carry-over, update fault isolation, and
  Vite HMR across all core modules
- [x] Managed UI: reload-safe window kinds, 3D placed windows, persistent widgets,
  minimap/FPS/network/social widgets, free dragging, and movement locking
- [x] Personal inventory, local-file/folder ingest, reusable Prefabs,
  nested object hierarchy, and component-aware persistence/undo flows
- [x] Extensible object/space components, including creator logic, portals/spawn
  points, media/audio, models/materials, particles, post-processing, and custom
  shader consent boundaries
- [x] Named world saves with overwrite/delete and owner-only destructive restore
- [x] Local guest/full profiles with Argon2id/AES-GCM identity vaults, migration,
  password rotation, encrypted identity backup/import, and profile isolation
- [x] Electron renderer hardening: sandbox and context isolation enabled, Node
  integration disabled, and disk-path authority constrained to a preload/IPC
  capability flow
- [x] Blob GC protects manifests across every local profile and fails closed when
  a profile document cannot be read
- [x] Per-object mutation access with owner-only, layer-Editor, and named-person
  policies, owner-authoritative visitor enforcement, and Properties Access controls

## P2 (Post-MVP / Growth)

### Landed

- [x] **File transfer resilience.** The file manager resumes durable partial
  downloads, retries or switches providers, and can pull separate chunks from
  multiple seeders. Focused tests cover resume and provider loss.
  [File manager tests](../test/file-manager.test.mjs)
- [x] **Direct cross-network connections.** Grid servers can pair over
  authenticated TLS when a public listener is reachable.
  [Public peer connections](./PUBLIC_PEERS.md)
- [x] **Opt-in module isolation and consent.** The sandbox reviews and enforces
  its own scoped grants for modules that opt in. Module Hub supports registry
  and GitHub installs. Unrestricted modules remain the default.
  [Module sandbox](./MODULE_SANDBOX.md) · [Module registry](./module-registry/README.md)
- [x] **File fetch authorization.** Peer transfers check the space binding and
  the requester's access. Signed share capabilities authorize applicable
  assets, including component and module assets re-seeded by a layer host.
  A full per-object confidentiality and file policy is still open.
  [File manager](../src/modules/core/files/FileManager.js)
- [x] **XR locomotion and spatial UI.** Controller walk/fly and snap turn,
  tracked avatar head and arms, local hand markers, and a spatial controls panel
  with read-only window previews are implemented. [WebXR](./WEBXR.md)
- [x] **Screen Share audio.** An explicit computer-audio option and viewer
  controls are implemented. The guide records local macOS capture evidence and
  the remaining platform checks. [Screen Sharing](./SCREEN_SHARING.md#computer-audio)

### Still open or awaiting validation

- [ ] Record UDP discovery validation across separate physical LAN devices.
  The runtime implements UDP discovery, and the Help guide covers permission
  and firewall recovery.
- [ ] Measure the current production build and improve bundle size and loading
  where the results justify it.
- [ ] Expand access controls to cover object confidentiality and a broader
  per-file read/download policy. [Permissions](./PERMISSIONS.md)
- [ ] Extend module trust and distribution beyond the opt-in capability set.
  [Module System](./MODULE_SYSTEM.md)
- [ ] Add a relay or NAT traversal path for Grid servers that cannot accept
  direct public connections. [Public peer limits](./PUBLIC_PEERS.md#not-in-this-version)
- [ ] Harden Plaza sync when a peer missed a deletion and the responding node
  lacks its tombstone. The current merge honors known tombstones and ages them
  out after 30 days. [Space manager](../src/modules/core/spaces/SpaceManager.js)
- [ ] Record physical headset validation, expand comfort controls, and add
  live spatial windows. [WebXR test matrix](./WEBXR.md#verification)
- [ ] Verify Screen Share audio across supported platforms and validate
  production TURN for shared media. [Screen Share platform checks](./SCREEN_SHARING.md#platform-verification)
- [ ] Develop a provider-neutral remote desktop controller and external provider
  integration. [Screen Sharing](./SCREEN_SHARING.md)
- [ ] Continue UI/runtime cleanup and reduce boot log noise.
- [ ] Extend the landed VFX Graph with visual authoring, GPU simulation, and
  richer collision, renderer, and LOD controls.
  [Component roadmap](./COMPONENT_ROADMAP.md#vfx-shader-and-post-processing-growth)
