# Grid MVP Task List

This checklist is based on the current codebase state as of 2026-02-26.

## MVP Target (recommended)

Ship a stable **desktop-first (Electron)** MVP where users can:
- Enter a 3D space and navigate reliably
- See/discover peers on local network
- See presence/avatars in real time
- Use text chat + basic direct messaging
- Use voice calls between peers
- Persist user settings and layer permissions
- Enter other users' layers with working permission gates

## Current State Snapshot

Working foundation:
- Core engine/module loading, scene render loop, input, basic UI overlays
- Local server + WebSocket + LAN peer discovery
- Presence broadcasting and avatar spawning
- Chat systems (room chat + DM) and party/friends UI
- Voice signaling and WebRTC pipeline
- File drag/drop entity spawning
- Production build succeeds (`npm run build`)

Main gaps blocking MVP quality:
- Permission persistence path is broken (API mismatch)
- Permission sync events are not wired end-to-end
- Entering another user's layer is mostly a placeholder flow (no actual layer content sync)
- No durable persistence for layer/entity state (spaces are mostly static definitions)
- Browser dev mode story is unclear/incomplete vs README promise
- No automated tests/smoke checks for critical flows

## P0 (Must Have Before MVP)

- [ ] Fix permissions persistence API wiring
Done when:
- `PermissionManager` uses storage APIs that actually exist (`saveFile/readFile` or equivalent)
- Grants/revokes survive restart and reload correctly

- [ ] Fix permission update network event routing
Done when:
- Permission updates sent over network are received and applied by other peers
- `canVisitLayer()` reflects newly granted/revoked access without manual hacks

- [ ] Implement real remote layer entry sync (or explicitly scope it out of MVP UX)
Done when:
- Entering a peer layer loads meaningful remote state (not just notification/context switch)
- If temporarily scoped out, UI no longer implies it works and the path is clearly labeled unavailable

- [ ] Persist personal layer/entity state
Done when:
- Spawned entities (at minimum files + basic objects) are restored on restart
- Layer metadata and active layer/context restore correctly

- [ ] Define and support one canonical run mode for MVP
Done when:
- Documented command path works end-to-end with storage/network dependencies
- README run instructions match actual required processes

- [ ] Add MVP smoke tests (manual script or automated)
Done when:
- At least: app boot, peer connect, presence exchange, chat send/receive, permission grant/revoke, voice call setup
- CI or local script can run these checks repeatably

## P1 (High Value, Can Land During MVP Hardening)

- [ ] Unify or clearly separate DM chat vs room collaboration chat
Done when:
- Product behavior is obvious to users and code ownership is clear (one source of truth per chat mode)

- [ ] Complete file-sharing path or hide incomplete transfer actions
Done when:
- Remote file transfer actually works, or “request transfer” UI is disabled/not exposed

- [ ] Fix spatial voice positioning identity mapping
Done when:
- Remote audio positions track avatar/publicKey correctly during movement

- [ ] Improve peer/user lifecycle consistency
Done when:
- Remote users are removed from user store on disconnect
- Reconnect/disconnect states are consistent and not stale in UI

- [ ] Make network host/endpoint configurable
Done when:
- Non-default host/port can be configured without code edits

## P2 (Post-MVP / Growth)

- [ ] Performance pass on bundle size/chunking
- [ ] Electron security hardening (`contextIsolation`, preload bridge, tighten node integration)
- [ ] Deep permissions model completion (friends-only visibility checks, full policy matrix)
- [ ] WebXR, model pipeline depth, richer extension/module system parity with docs

## Recommended Execution Order

1. P0 permissions persistence + sync wiring
2. P0 remote layer entry + persistence
3. P0 run mode/docs + smoke tests
4. P1 chat/file/voice consistency fixes
5. P2 performance and expansion features

