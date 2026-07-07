# Grid MVP Task List

This checklist is based on the current codebase state as of 2026-03-05.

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
- Downloaded file blobs may be cached locally by hash; multi-provider reseeding/resume can be post-MVP.

## Current State Snapshot

Working foundation:
- Core engine/module loading, scene render loop, input, basic UI overlays
- Local server + WebSocket + LAN peer discovery
- Presence broadcasting and avatar spawning
- Chat systems (room chat + DM) and party/friends UI
- Voice signaling and WebRTC pipeline
- Layer persistence, remote layer snapshot sync, and permission persistence/routing
- File drag/drop entity spawning and local file preview for the uploader
- Production build succeeds (`npm run build`)
- Automated smoke checks for core networking routes (`npm run smoke:test`)

Main gaps blocking MVP quality:
- Bundle size/chunking and Electron security hardening remain open
- Permissions are still layer-centric and not yet a full object/file policy model
- Blob store has no garbage collection (orphaned blobs accumulate)
- Cross-server discovery on one machine needs a manually shared presence file; real-LAN UDP discovery is unverified on separate hardware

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
Supported set: primitives (`core:cube`, `core:sphere`, `core:pyramid`), files (`core:file`), directories (`core:directory`, display/expand only); avatars are transient presence objects and are never persisted or synced as layer content.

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

## P2 (Post-MVP / Growth)

- [ ] Performance pass on bundle size/chunking
- [ ] Electron security hardening (`contextIsolation`, preload bridge, tighten node integration)
- [ ] Deep permissions model completion (friends-only visibility checks, full policy matrix, object/file-level rules)
- [ ] Multi-provider file reseeding/resume/cross-network bridging
- [ ] WebXR, model pipeline depth, richer extension/module system parity with docs

## Recommended Execution Order

All P0 items are complete. Next:

1. Blob store garbage collection + real-LAN discovery validation on separate hardware
2. Module cleanup (extract the network panel UI out of NetworkManager, dedupe ChatManager naming)
3. P2 Electron hardening, performance, and expansion features
