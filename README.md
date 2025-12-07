# Grid

A local-first 3D spatial environment where users navigate, place, and interact with apps, models, desktops, and files in space. Built for desktop (Electron), browser, and WebXR.

## Overview

Grid reimagines computing as a spatial experience. Instead of windows trapped on a flat screen, your applications, files, and tools exist in a navigable 3D space. Connect with others on your local network or online to share and collaborate in real-time.

### Key Features

- **Spatial Computing**: Place and arrange apps, 3D models, virtual desktops, and files anywhere in 3D space
- **Universal Access**: Run in Electron (desktop), web browser, or WebXR headsets from a single codebase
- **Local-First**: Your environment lives on your machine. No cloud dependency, no latency, full ownership
- **Multiplayer**: Host your space for others or join spaces shared on your network or online
- **Interactive Programs**: Run and interact with applications directly within the 3D environment

## Tech Stack

- **Runtime**: Node.js
- **3D Engine**: Three.js
- **Desktop**: Electron
- **XR**: WebXR API
- **Networking**: [TBD - see Architecture]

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
# Development (browser)
npm run dev

# Desktop app
npm run electron

# Build for production
npm run build
```

## Architecture

### Core Concepts

**Space**: The 3D environment containing all placed objects. Each user has a personal space that can be shared.

**Entity**: Anything placed in the space—apps, models, files, desktops, or custom objects. Entities have position, rotation, scale, and behavior.

**Portal**: A connection point to another space, either local (network) or remote (online).

### Directory Structure

```
grid/
├── src/
│   ├── core/           # Core engine, scene management
│   ├── entities/       # Entity types (app, model, desktop, file)
│   ├── networking/     # P2P, sync, discovery
│   ├── input/          # Mouse, keyboard, XR controllers
│   ├── ui/             # Spatial UI components
│   └── platforms/      # Platform-specific code (electron, web, xr)
├── public/             # Static assets
├── electron/           # Electron main process
└── shared/             # Shared types and utilities
```

### Local-First & Sync

Grid uses a local-first architecture where your space is the source of truth. When connecting to others:

1. **Discovery**: Find available spaces via mDNS (local) or signaling server (online)
2. **Connection**: Establish peer-to-peer WebRTC connections
3. **Sync**: Replicate state using CRDTs for conflict-free collaboration
4. **Presence**: Share cursor/avatar positions in real-time

### Platform Abstraction

```
┌─────────────────────────────────────────┐
│              Grid Core                  │
├─────────────┬─────────────┬─────────────┤
│   Electron  │   Browser   │    WebXR    │
│   Adapter   │   Adapter   │   Adapter   │
└─────────────┴─────────────┴─────────────┘
```

Each platform adapter handles input, rendering context, and platform-specific APIs while sharing the core logic.

## Roadmap

- [ ] Core 3D navigation and camera controls
- [ ] Entity placement and manipulation
- [ ] File entity (drag files into space)
- [ ] Desktop/window entity (screen capture)
- [ ] App entity (iframe-based web apps)
- [ ] Local network discovery and connection
- [ ] Multi-user presence and sync
- [ ] WebXR controller support
- [ ] Online space sharing
- [ ] 3D model import (.glb, .gltf)
- [ ] Spatial audio
- [ ] Persistent spaces (save/load)

## Contributing

Contributions welcome. Please open an issue to discuss major changes before submitting a PR.

## License

[TBD]

---

*Grid: Your space. Your rules.*
