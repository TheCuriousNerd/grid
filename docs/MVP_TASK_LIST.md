# Grid MVP Task List

This checklist records the MVP completion state from 2026-07-08 and has been
refreshed against the current source through 2026-07-17. All P0 and P1 items are
complete; see "Post-MVP Work Landed" for the larger creator, profile, UI, and
security systems added since. The P0/P1 done conditions are retained as project
history rather than a complete description of today's product.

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
  Robust multi-provider failover/resume and cross-network bridging remain
  post-MVP work.

## Current State Snapshot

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

Main remaining gaps:
- Bundle size/chunking remains open; VFX also needs broader runtime budget and
  scalability tooling
- Permissions are layer-centric (owner-scoped levels, Private/Friends/Public
  visibility, explicit Viewer/Editor/Admin/Blocked rules, revoke hard-lock, and
  active-visitor revalidation) but not yet a full object/file policy model
- External modules run as trusted renderer JavaScript. The planned module
  capability catalog is not an enforced sandbox or consent flow yet
- Cross-server discovery on one machine needs a manually shared presence file; real-LAN UDP discovery is unverified on separate hardware
- Plaza merge edge case: a node offline during a remove that later serves the only sync response can resurrect the removed entity (tombstone eventually propagates via any merge contact)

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

- [ ] Real-LAN UDP discovery validation on separate physical hardware
- [ ] Performance pass on bundle size/chunking (~1MB single chunk today)
- [ ] Deep permissions model completion (object confidentiality plus file
  read/download rules beyond the landed object mutation policies)
- [ ] Permission-enforced external-module installation, consent, isolation, and distribution
- [ ] Multi-provider file failover/resume/cross-network bridging
- [ ] Plaza merge hardening (close the offline-node tombstone resurrection edge case)
- [ ] Expand the initial WebXR and Screen Share slices with physical XR
  validation, locomotion/spatial UI, and production TURN/audio policy
- [ ] Develop a provider-neutral core remote desktop controller for connection,
  configuration, and control lifecycle, extended by external provider modules
- [ ] Remaining UI/runtime cleanup and boot log noise reduction
- [ ] Advanced particle/VFX composition, collision/events, renderer types, and
  GPU/LOD budget work tracked in `COMPONENT_ROADMAP.md`

## Recommended Execution Order

All P0 and P1 items are complete, and the post-MVP creator/profile/security work
above has landed. Next:

1. Real-LAN discovery validation on separate hardware
2. Bundle/VFX performance and Plaza merge hardening
3. Deep permissions plus an enforceable external-module trust model
4. Multi-provider transfer resilience plus WebXR and Screen Share follow-up work
