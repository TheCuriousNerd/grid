# Grid

A local-first 3D spatial environment where you navigate, place, and interact with apps, models, desktops, and files in space. Built for desktop (Electron) and browser, with WebXR planned.

---

## What is Grid?

Grid reimagines computing as a spatial experience. Instead of windows trapped on a flat screen, your applications, files, and tools exist in a navigable 3D space you control.

- **Place anything in space** — 3D models, files, primitives, and custom objects (apps and remote desktops planned)
- **Connect with others** — Host your space or join others on your local network
- **Extend everything** — The entire system is modular; swap out core components or add new ones
- **Own your data** — Local-first architecture means your space lives on your machine

```
┌────────────────────────────────────────────────────────────────┐
│                         Your Grid Space                        │
│                                                                │
│    ┌─────────┐      ┌─────────┐      ┌─────────┐               │
│    │ Desktop │      │  3D     │      │  App    │               │
│    │ (Linux) │      │ Model   │      │ (Web)   │               │
│    └─────────┘      └─────────┘      └─────────┘               │
│                                                                │
│         ┌─────────┐            ┌─────────┐                     │
│         │ Desktop │            │  Files  │                     │
│         │ (Win)   │            │  .pdf   │                     │
│         └─────────┘            └─────────┘                     │
│                                                                │
│    ◉ You        ◉ Friend 1        ◉ Friend 2                   │
└────────────────────────────────────────────────────────────────┘
```

---

## Tech Stack

| Component | Technology |
|-----------|------------|
| Runtime | Node.js |
| 3D Engine | Three.js |
| Desktop | Electron |
| Build | Vite |
| Backend | Express + WebSocket (ws) |
| Voice | WebRTC (spatial audio, voice activity detection) |
| LAN Discovery | UDP broadcast |
| Identity | ECDSA keypairs (signed messages) |
| XR *(planned)* | WebXR API |
| Remote Desktop *(planned)* | RustDesk |

---

## Getting Started

### Prerequisites

```bash
node >= 18.0.0
npm >= 9.0.0
```

### Installation

```bash
git clone https://github.com/thecuriousnerd/grid.git
cd grid
npm install
```

### Running

```bash
# Canonical MVP run mode (desktop + local data in repo)
npm run mvp

# Desktop app (Electron, default data directory)
npm run electron

# Browser + local server (development only)
npm run dev:full

# Build for production
npm run build

# Run smoke checks for core networking flows
npm run smoke:test
```

Custom network endpoint (browser/Electron query params):

`?serverHost=<host>&serverPort=<port>&serverProtocol=ws|wss`

---

## Architecture

### Core Concepts

| Concept | Description |
|---------|-------------|
| **Space / Layer** | A 3D environment containing objects. You have personal layers that can be shared, plus the communal plaza. |
| **Object** | Anything placed in a space — models, files, primitives, avatars. Has identity, transform, metadata, and optional components. |
| **Module** | A unit of functionality. Everything in Grid is a module, including core features. |
| **Portal** | A connection point to another space (planned). |

### Everything is a Module

Grid follows a fully modular architecture. Core functionality like scene rendering, object management, and even the module manager itself are implemented as modules that can be replaced or extended.

```
┌─────────────────────────────────────────────────────────────┐
│                      Grid Runtime                           │
│  ┌────────────────────────────────────────────────────────┐ │
│  │                  Module Manager                        │ │
│  └────────────────────────────────────────────────────────┘ │
│       │           │           │           │           │     │
│  ┌────▼───┐  ┌────▼───┐  ┌────▼───┐  ┌────▼───┐  ┌────▼───┐ │
│  │ Scene  │  │Objects │  │ Input  │  │Network │  │ Files  │ │
│  │ Module │  │ Module │  │ Module │  │ Module │  │ Module │ │
│  └────────┘  └────────┘  └────────┘  └────────┘  └────────┘ │
│       ▲           ▲           ▲           ▲           ▲     │
│       └───────────┴───────────┴───────────┴───────────┘     │
│                    User & Third-Party Modules               │
│  ┌────────┐  ┌────────┐  ┌────────┐  ┌────────┐             │
│  │Physics │  │ Audio  │  │Widgets │  │  ...   │             │
│  └────────┘  └────────┘  └────────┘  └────────┘             │
└─────────────────────────────────────────────────────────────┘
```

Modules can:
- Register new entity types
- Expose APIs for other modules
- Replace core modules with alternatives
- Declare dependencies on other modules

See [MODULE_SYSTEM.md](./docs/MODULE_SYSTEM.md) for the full specification.

### Local-First & Multiplayer

Your space is the source of truth. When connecting with others:

1. **Discovery** — Local servers find each other via UDP broadcast on the LAN
2. **Connection** — Peers exchange ECDSA-signed messages over WebSocket
3. **Sync** — Owner-authoritative layer sync: visitors' edits are routed to the layer owner, permission-checked, applied, and rebroadcast. The communal plaza is P2P-persistent — every node records plaza deltas and nodes merge state (union-by-id with tombstones) on entry, so the plaza only goes down if all nodes go down.
4. **Presence** — Real-time avatar positions, colocation-gated so you only see users in the same space
5. **Files** — File objects sync as manifests (hash/size/mime/owner); bytes transfer in chunks with SHA-256 verification into a content-addressed blob store, and downloaders become re-seeders
6. **Voice** — WebRTC voice calls with spatial audio and voice activity detection

### Permissions

Layers have per-user permission levels (owner/editor/viewer) with public/private visibility. Grants and revokes propagate over the network, persist across restarts, and are enforced owner-side — a revoke bounces the visitor back to the plaza, and owners can kick visitors without changing permissions. See [PERMISSIONS.md](./docs/PERMISSIONS.md).

### Remote Desktops via RustDesk *(planned)*

Grid will integrate with RustDesk to stream and control remote computers as objects in your space — each desktop object rendering the remote screen as a texture, forwarding input, and shareable with other users. Not yet implemented.

### Platform Support

```
┌─────────────────────────────────────────┐
│              Grid Core                  │
├─────────────┬─────────────┬─────────────┤
│   Electron  │   Browser   │    WebXR    │
│  (primary)  │  (working)  │  (planned)  │
└─────────────┴─────────────┴─────────────┘
```

---

## Project Structure

```
grid/
├── src/
│   ├── main.js             # Entry point - initializes Engine
│   ├── core/               # Engine, ModuleManager (module loader + event bus)
│   └── modules/core/       # Built-in core modules
│       ├── scene/          # Three.js scene, camera, rendering
│       ├── entities/       # Historical path for the object runtime and spawning
│       ├── input/          # Keyboard, mouse, rebindable keybinds
│       ├── network/        # WebSocket messaging, signed messages, room chat
│       ├── spaces/         # Space/layer management, plaza sync, permissions
│       ├── presence/       # Real-time presence, avatars
│       ├── files/          # File/model objects, drag-drop, blob transfer
│       ├── voice/          # WebRTC voice chat, spatial audio, VAD
│       ├── chat/           # Direct messaging
│       ├── permissions/    # Layer-based permission system
│       ├── storage/        # Persistence, file operations
│       ├── crypto/         # ECDSA key generation, signing
│       ├── users/          # User profiles, crypto-based identity
│       ├── ui/             # Menus, windows, network panel, notifications
│       └── console/        # In-game console
├── electron/               # Electron main process
├── server/                 # Express + WebSocket backend, UDP peer discovery
├── scripts/                # Smoke tests
├── public/                 # Static assets
└── docs/                   # Documentation
```

---

## Roadmap

### Phase 1: Foundation ✅
- [x] Core 3D navigation and camera controls (velocity smoothing, sprint, rebindable keybinds)
- [x] Object system with placement and manipulation (spawn, move, clone, delete, right-click menus)
- [x] Module loader and permission system
- [x] File objects (drag files into space, paste from clipboard, image previews)
- [x] Persistent spaces (save/load, per-layer state restored on restart)

### Phase 2: Multiplayer ✅ *(mostly)*
- [x] Local network discovery (UDP broadcast between servers)
- [x] Peer connections with signed messages (WebSocket)
- [x] Shared state sync (owner-authoritative layer sync; P2P-persistent plaza with tombstone merge)
- [x] Multi-user presence and avatars (colocation-gated)
- [x] Text chat (room chat + direct messages) and friends list
- [x] Voice calls (WebRTC, spatial audio, voice activity detection)
- [x] Shared file transfer (manifest-based, chunked, SHA-256 verified, content-addressed blob store with re-seeding)
- [x] Layer permissions over the network (grant/revoke/kick, public/private visibility)
- [ ] LAN discovery validated on separate physical machines
- [ ] CRDT-based sync (current sync is owner-authoritative snapshots/deltas)

### Phase 3: Desktop Integration
- [ ] RustDesk integration for remote desktops
- [ ] Multi-desktop management
- [ ] Input forwarding (keyboard, mouse)
- [ ] Clipboard sync between desktops
- [ ] Screen sharing

### Phase 4: Extensibility
- [x] Module API (objects, UI, events, lifecycle hooks)
- [x] Layer-based permission grants and enforcement
- [ ] Full object/file-level permission policy model
- [ ] In-space module sharing
- [ ] Module registry/discovery

### Phase 5: XR & Beyond
- [x] 3D model import (.glb, .gltf, .obj, .stl, .ply, .fbx)
- [x] Spatial audio (voice)
- [ ] WebXR controller support
- [ ] Hand tracking
- [ ] Portal navigation between spaces
- [ ] Online space federation

### Hardening (post-MVP)
- [ ] Electron security hardening (contextIsolation, preload bridge)
- [ ] Bundle size/chunking performance pass
- [ ] Multi-provider file reseeding/resume

See [MVP_TASK_LIST.md](./docs/MVP_TASK_LIST.md) for the detailed MVP checklist — all P0 and P1 items are complete.

---

## Documentation

| Document | Description |
|----------|-------------|
| [PROFILES.md](./docs/PROFILES.md) | Local profile vaults, passwords, data locations, backups, and signed chat |
| [OBJECT_COMPONENTS.md](./docs/OBJECT_COMPONENTS.md) | Extensible object and space components, triggers, behaviors, and script security |
| [MODULE_SYSTEM.md](./docs/MODULE_SYSTEM.md) | Module architecture, dependencies, core replacement |
| [PERMISSIONS.md](./docs/PERMISSIONS.md) | Complete permission reference (100+ permissions) |
| [EXTENSION_API.md](./docs/EXTENSION_API.md) | API reference for module developers |
| [MVP_TASK_LIST.md](./docs/MVP_TASK_LIST.md) | MVP scope and task checklist (source of truth for status) |
| [SMOKE_TESTS.md](./docs/SMOKE_TESTS.md) | Quick validation flow for core MVP networking paths |

---

## Contributing

Contributions welcome. Please open an issue to discuss significant changes before submitting a PR.

Areas where help is needed:
- LAN discovery testing on real multi-machine networks
- RustDesk protocol integration
- WebXR testing and controller mappings
- Electron security hardening
- Documentation and examples

---

## License

[TBD]

---

*Grid: Your space. Your rules.*
