# Multi-Instance Per Machine Implementation Plan

> **For Hermes:** Use subagent-driven-development skill to implement this plan task-by-task.

**Goal:** Let one physical machine host multiple independent GRID instances so multiple agents or multiple users/headsets can join the same shared space without identity/storage collisions.

**Architecture:** Split the current overloaded concept of "machine" into three layers: **host machine**, **server instance**, and **client profile/session**. Discovery and peer transport should key on server instance identity, while user identity, settings, and presence should key on a separate client profile/session id. Multiple browser/Electron windows on one machine should be able to attach either to the same local server or to different local servers with isolated data roots.

**Tech Stack:** Electron, Vite, Express/WebSocket, localStorage, file-backed storage, Playwright.

---

## Current blockers observed

1. `server/p2p.js` uses `machineId + serverPort` as the effective peer/server identity.
2. `electron/main.js` has a single `grid_data` dir per app userData path.
3. `src/modules/core/storage/StorageManager.js` namespaces browser prefs only by `grid`, so same-origin browser windows can collide unless Playwright/browser contexts isolate storage.
4. File-backed user settings currently live in shared filenames like `user_settings.json` and `space_state.json`, which implies one profile per data directory.

## Target model

- **machineId** = physical host fingerprint; stable per host.
- **instanceId** = one local server/runtime instance on that host.
- **profileId** = one user/agent/headset identity attached to a server.
- **sessionId** = ephemeral client connection id for presence/debugging.

This makes these scenarios clean:
- many agents on one machine -> same machineId, many profileIds, optionally one or many instanceIds
- two VR headsets on one machine -> same machineId, two profileIds, same instanceId
- two local sandboxes on one machine -> same machineId, two instanceIds, isolated data dirs

## Recommended implementation order

### Phase 1: Formalize IDs
- Add `instanceId`, `profileId`, and `sessionId` concepts.
- Keep `machineId` only for host-level discovery and diagnostics.
- Update network payloads and peer UI to expose all four where useful.

### Phase 2: Parameterized storage roots
- Add query/env support for `instanceId` and `profileId`.
- Derive server data root as `grid_data/instances/<instanceId>/...`.
- Derive user/profile files as `profiles/<profileId>/user_settings.json`, `profiles/<profileId>/space_state.json`, etc.
- Derive browser localStorage namespace as `grid:<instanceId>:<profileId>`.

### Phase 3: Multi-window / multi-headset attach model
- Allow multiple renderer windows to connect to one explicit `serverHost/serverPort`.
- Ensure each renderer can choose or receive a distinct `profileId`.
- Avoid assuming one local window == one local server.

### Phase 4: Testing
- Extend Playwright same-machine tests from isolated browser contexts to explicit profile ids.
- Add a test for two clients sharing one server but using different `profileId`s.
- Add a test for two local servers on one machine with distinct `instanceId`s and data roots.
- Preserve the nova-praxis cross-machine check as a separate transport test.

## Suggested first code changes

1. `src/modules/core/storage/StorageManager.js`
   - Parse `instanceId` and `profileId` from query params.
   - Build `namespace = grid:${instanceId}:${profileId}`.
   - Build file paths/API filenames under profile-specific roots.

2. `electron/main.js`
   - Accept env vars like `GRID_INSTANCE_ID`, `GRID_PROFILE_ID`, `GRID_DATA_ROOT`.
   - Start server against `grid_data/instances/<instanceId>`.
   - Pass `instanceId` and `profileId` into renderer query params.

3. `server/server.js`
   - Accept explicit data root / instance id.
   - Ensure startup can run multiple local instances without shared files except optional host-level discovery dir.

4. `server/p2p.js`
   - Keep `machineId` for host discovery.
   - Use `instanceId` when identifying a server/runtime.
   - Do not treat same-machine peers as the same thing; treat same machine + different instance as valid distinct servers.

5. `tests/e2e/network.spec.js`
   - Add coverage for same server + different profiles.
   - Add coverage for different local instance ids.

## Product rule of thumb

If two entities should be able to exist simultaneously on one host, they must not share identity or storage keys by default.

## Immediate next implementation target

**Best next step:** introduce `instanceId` and `profileId` plumbing end-to-end before changing VR/headset UX. That gives a clean foundation for agents, browsers, Electron windows, and future headset-specific attachment flows.
