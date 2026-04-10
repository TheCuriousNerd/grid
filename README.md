# Grid

A local-first 3D spatial environment where you navigate, place, and interact with apps, models, desktops, and files in space. Built for desktop (Electron), browser, and WebXR.

---

## What is Grid?

Grid reimagines computing as a spatial experience. Instead of windows trapped on a flat screen, your applications, files, and tools exist in a navigable 3D space you control.

- **Place anything in space** — Apps, 3D models, remote desktops, files, or custom objects
- **Connect with others** — Host your space or join others on your local network or online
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
| XR | WebXR API |
| Remote Desktop | RustDesk |
| Sync | CRDTs (Yjs) |
| Networking | WebRTC, mDNS |

---

## Getting Started

### Prerequisites

```bash
node >= 18.0.0
npm >= 9.0.0
```

For remote desktop streaming:
- [RustDesk](https://rustdesk.com/) installed on machines you want to access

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

# Run Playwright multi-client browser tests
npm run test:e2e
```

For LAN-accessible dev UI on another machine:

```bash
npm run dev:full:lan
```

Custom network endpoint (browser/Electron query params):

`?serverHost=<host>&serverPort=<port>&serverProtocol=ws|wss`

---

## Architecture

### Core Concepts

| Concept | Description |
|---------|-------------|
| **Space** | A 3D environment containing entities. You have a personal space that can be shared. |
| **Entity** | Anything placed in space — apps, models, files, desktops. Has position, rotation, scale, behavior. |
| **Module** | A unit of functionality. Everything in Grid is a module, including core features. |
| **Portal** | A connection point to another space (local network or online). |

### Everything is a Module

Grid follows a fully modular architecture. Core functionality like scene rendering, entity management, and even the module manager itself are implemented as modules that can be replaced or extended.

```
┌─────────────────────────────────────────────────────────────┐
│                      Grid Runtime                           │
│  ┌────────────────────────────────────────────────────────┐ │
│  │                  Module Manager                        │ │
│  └────────────────────────────────────────────────────────┘ │
│       │           │           │           │           │     │
│  ┌────▼───┐  ┌────▼───┐  ┌────▼───┐  ┌────▼───┐  ┌────▼───┐ │
│  │ Scene  │  │Entities│  │ Input  │  │Network │  │Desktops│ │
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

### Remote Desktops via RustDesk

Grid integrates with RustDesk to stream and control remote computers as entities in your space.

```
┌──────────────────────────────────────────────────┐
│                   Grid Space                     │
│  ┌─────────┐  ┌─────────┐  ┌─────────┐           │
│  │Desktop 1│  │Desktop 2│  │Desktop 3│           │
│  │ (local) │  │  (LAN)  │  │(remote) │           │
│  └────┬────┘  └────┬────┘  └────┬────┘           │
└───────┼────────────┼────────────┼────────────────┘
        │            │            │
        ▼            ▼            ▼
   ┌─────────────────────────────────┐
   │      RustDesk Protocol          │
   │  (P2P, NAT traversal, relay)    │
   └─────────────────────────────────┘
```

Each desktop entity renders the remote screen as a texture, forwards input, and can be shared with other users in your space.

### Local-First & Multiplayer

Your space is the source of truth. When connecting with others:

1. **Discovery** — Find spaces via mDNS (local) or signaling server (online)
2. **Connection** — Peer-to-peer WebRTC connections
3. **Sync** — CRDT-based state replication for conflict-free collaboration
4. **Presence** — Real-time cursor/avatar positions

### Platform Support

```
┌─────────────────────────────────────────┐
│              Grid Core                  │
├─────────────┬─────────────┬─────────────┤
│   Electron  │   Browser   │    WebXR    │
│   Adapter   │   Adapter   │   Adapter   │
└─────────────┴─────────────┴─────────────┘
```

Each adapter handles platform-specific input, rendering context, and APIs while sharing the core logic.

---

## Project Structure

```
grid/
├── src/
│   ├── core/           # Core runtime, module loader
│   ├── modules/        # Built-in modules
│   │   ├── scene/      # Three.js scene management
│   │   ├── entities/   # Entity system
│   │   ├── input/      # Input handling (mouse, keyboard, XR)
│   │   ├── network/    # P2P, WebRTC, sync
│   │   ├── desktops/   # RustDesk integration
│   │   ├── ui/         # Spatial and overlay UI
│   │   └── ...
│   └── platforms/      # Platform adapters (electron, web, xr)
├── modules/            # User-installed modules
├── public/             # Static assets
├── electron/           # Electron main process
├── docs/               # Documentation
│   ├── MODULE_SYSTEM.md
│   └── PERMISSIONS.md
└── shared/             # Shared types and utilities
```

---

## Roadmap

### Phase 1: Foundation
- [ ] Core 3D navigation and camera controls
- [ ] Entity system with placement and manipulation
- [ ] Module loader and permission system
- [ ] File entity (drag files into space)
- [ ] Persistent spaces (save/load)

### Phase 2: Desktop Integration
- [ ] RustDesk integration for remote desktops
- [ ] Multi-desktop management
- [ ] Input forwarding (keyboard, mouse)
- [ ] Clipboard sync between desktops

### Phase 3: Multiplayer
- [ ] Local network discovery (mDNS)
- [ ] WebRTC peer connections
- [ ] CRDT state sync
- [ ] Multi-user presence and avatars
- [ ] Screen sharing via RustDesk

### Phase 4: Extensibility
- [ ] Module API (entities, UI, events)
- [ ] Permission request flow
- [ ] In-space module sharing
- [ ] Module registry/discovery

### Phase 5: XR & Beyond
- [ ] WebXR controller support
- [ ] Hand tracking
- [ ] 3D model import (.glb, .gltf)
- [ ] Spatial audio
- [ ] Portal navigation between spaces
- [ ] Online space federation

---

## Documentation

| Document | Description |
|----------|-------------|
| [MODULE_SYSTEM.md](./docs/MODULE_SYSTEM.md) | Module architecture, dependencies, core replacement |
| [PERMISSIONS.md](./docs/PERMISSIONS.md) | Complete permission reference (100+ permissions) |
| [EXTENSION_API.md](./docs/EXTENSION_API.md) | API reference for module developers |
| [SMOKE_TESTS.md](./docs/SMOKE_TESTS.md) | Quick validation flow for core MVP networking paths |
| [PLAYWRIGHT.md](./docs/PLAYWRIGHT.md) | Browser E2E setup for multi-client and cross-machine testing |

---

## Contributing

Contributions welcome. Please open an issue to discuss significant changes before submitting a PR.

Areas where help is needed:
- WebXR testing and controller mappings
- RustDesk protocol integration
- CRDT sync optimization
- Documentation and examples

---

## License

[TBD]

---

*Grid: Your space. Your rules.*
