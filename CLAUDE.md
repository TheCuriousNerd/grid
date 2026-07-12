# CLAUDE.md - Grid OS Development Guide

## Project Overview

Grid is a local-first 3D spatial computing environment built with Node.js, Three.js, and Electron. Instead of traditional windowed interfaces, Grid reimagines computing as a navigable 3D space where users can place, interact with, and share apps, models, desktops, files, and custom objects.

## Tech Stack

- **Runtime:** Node.js (>=18.0.0), npm (>=9.0.0)
- **3D Rendering:** Three.js 0.160.0
- **Desktop:** Electron 28.0.0
- **Build Tool:** Vite 5.0.0
- **Backend:** Express 5.2.1, WebSocket (ws 8.18.3)

## Commands

```bash
# Development
npm install          # Install dependencies
npm run dev          # Run Vite dev server (localhost:5173)
npm run electron     # Run Electron desktop app with hot reload

# Production
npm run build        # Build for browser (output: dist/)
npm run build:mac    # Build macOS app (output: dist-electron/)
npm run build:win    # Build Windows app (output: dist-electron/)
npm run build:all    # Build for all platforms
npm run preview      # Preview production build
```

## Project Structure

```
src/
├── main.js                    # Entry point - initializes Engine
├── core/
│   ├── Engine.js              # Core orchestrator
│   └── ModuleManager.js       # Module loading and lifecycle
└── modules/core/              # Built-in core modules
    ├── storage/               # Local storage with API integration
    ├── crypto/                # ECDSA key generation, signing
    ├── users/                 # User management with crypto identity
    ├── input/                 # Input handling (keyboard, mouse)
    ├── scene/                 # Three.js scene management
    ├── ui/                    # UI manager and MainMenu
    ├── network/               # WebSocket messaging, signed messages
    ├── permissions/           # Layer-based permission system
    ├── entities/              # Entity system with CubeEntity
    ├── spaces/                # Space/layer management with permissions
    ├── presence/              # Real-time presence with AvatarEntity
    ├── files/                 # File/directory entities, drag-drop
    ├── inventory/             # Per-user file/folder stash window (I key)
    ├── voice/                 # WebRTC voice chat, spatial audio, VAD
    ├── console/               # In-game console
    ├── audio/                 # Audio system (stub)
    └── assets/                # Asset loading (stub)

electron/main.js               # Electron main process
server/server.js               # Express backend (port 312)
docs/                          # MODULE_SYSTEM.md, PERMISSIONS.md, EXTENSION_API.md
```

## Architecture

### Module System

All functionality is implemented as replaceable modules with lifecycle hooks:
- `onLoad(grid, ctx)` - Called when module is loaded; `ctx` tracks registrations for auto-cleanup and carries `ctx.previousState` on hot reload
- `onUpdate(deltaTime)` - Called every frame
- `onUnload(grid, { reloading })` - Called when unloading; return state to survive a hot reload
- `onEnable(grid)` / `onDisable(grid)` - Enable/disable hooks
- `onReady(grid)` - Called after all modules have loaded
- `onSpaceEnter(space)` / `onSpaceLeave(space)` - Space navigation

Modules can be hot-loaded/unloaded/reloaded at runtime (`grid.modules.reloadModule(id)`, `mod` console commands), external modules load dynamically via `grid.modules.install(url)`, and `grid.hooks` provides priority-ordered extension points with owner-tagged auto-cleanup. See `/docs/HOT_RELOAD.md`.

### Core Modules

| Module | Purpose | Status |
|--------|---------|--------|
| `core.storage` | Persistence, file operations | Implemented |
| `core.crypto` | ECDSA key generation, signing, verification | Implemented |
| `core.users` | User profiles, crypto-based identity | Implemented |
| `core.input` | Keyboard, mouse, gamepad events | Implemented |
| `core.scene` | Three.js scene, camera, rendering | Implemented |
| `core.ui` | UI manager, notifications | Implemented |
| `core.network` | WebSocket messaging, signed messages | Implemented |
| `core.permissions` | Layer-based permission system | Implemented |
| `core.entities` | Entity system, spawning | Implemented |
| `core.spaces` | Space/layer management with permissions | Implemented |
| `core.presence` | Real-time user presence, avatars | Implemented |
| `core.files` | File/directory entities, drag-drop | Implemented |
| `core.inventory` | Per-user file/folder stash, drag in/out of the world | Implemented |
| `core.voice` | WebRTC voice chat, VAD, spatial audio | Implemented |
| `core.console` | In-game console, logging | Implemented |
| `core.audio` | Audio playback | Stub |
| `core.assets` | Asset loading | Stub |

### Entity System

Entities are game objects with position, rotation, scale, and custom behavior:
- Base class: `/src/modules/core/entities/Entity.js`
- Default entities:
  - `CubeEntity` (`core:cube`) - Simple 3D cube
  - `AvatarEntity` (`core:avatar`) - Disc-style user avatar with presence
  - `FileEntity` (`core:file`) - File representation with type-specific visuals
  - `DirectoryEntity` (`core:directory`) - Expandable folder container

### Input Controls

- **W/A/S/D** - Movement
- **Arrow keys** - Rotation
- **Space/Ctrl** - Up/Down
- **Mouse** - Camera look
- **Escape** - Main menu
- **H** - Help window (docs, controls, features)
- **I** - Inventory window (per-user file/folder stash)
- **C** - Cyberdeck (edit profile/bio, avatar color, first/third-person camera, module manager; drag modules into the space as inspectable chips)

### Storage API (Port 312)

- `POST /api/storage/save` - Save file
- `GET /api/storage/load/:filename` - Load file
- `GET /api/storage/list` - List files

## Development Patterns

### Module Pattern
```javascript
export default {
  async onLoad(grid, ctx) {
    this.grid = grid;
    // Registrations via grid.modules.on / ctx.* are auto-removed on unload;
    // ctx.previousState carries state across hot reloads.
  },
  api: {
    // Public API methods
  },
  onUpdate(deltaTime) {
    // Frame updates
  },
  onUnload(grid, { reloading }) {
    // Remove foreign-emitter listeners; return state if reloading.
  }
};
```
See `/docs/HOT_RELOAD.md` ("Writing hot-reload-safe modules") for the rules
new modules must follow: tracked registrations, stored handlers for foreign
emitters, live module lookups instead of cached instances, and state
carry-over.

### Entity Pattern
```javascript
export class MyEntity extends Entity {
  static type = 'my-entity';
  static name = 'My Entity';

  async onCreate() { /* Create Three.js mesh */ }
  onUpdate(deltaTime) { /* Update logic */ }
}
```

### API Access
```javascript
const entities = grid.modules.get('core.entities');
const entity = await entities.api.spawn('core:cube', { position: { x: 0, y: 1, z: 0 } });
```

### Event Bus
```javascript
grid.modules.emit('event-name', data);
grid.modules.on('event-name', (data) => {});
grid.modules.off('event-name', handler);
```

## Key Files

| File | Purpose |
|------|---------|
| `src/main.js` | Application entry point |
| `src/core/Engine.js` | Core orchestrator (+ dev HMR accept boundary) |
| `src/core/ModuleManager.js` | Module load/unload/reload, event bus, fault isolation |
| `src/core/ModuleContext.js` | Per-module tracked registrations, auto-cleanup |
| `src/core/HookRegistry.js` | Named extension points with priorities/ownership |
| `src/core/ModuleLoader.js` | Dynamic import of external modules (blob URL) |
| `src/modules/core/scene/index.js` | Three.js scene setup |
| `src/modules/core/entities/index.js` | Entity system |
| `public/modules/hello-grid.js` | Example external module |
| `electron/main.js` | Electron main process |
| `server/server.js` | Express backend |

## Documentation

- `/docs/MODULE_SYSTEM.md` - Complete module specification (1000+ lines)
- `/docs/HOT_RELOAD.md` - Module hot loading, hooks, and external modules (implemented behavior)
- `/docs/PERMISSIONS.md` - 100+ capability-based permissions
- `/docs/EXTENSION_API.md` - Extension development guide
