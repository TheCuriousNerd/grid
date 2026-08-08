# Grid Module System

This document combines implemented module-runtime behavior with the broader
architecture specification for dependencies, replacement, distribution, and
multiplayer capability handling.

## Document status

Implemented today:

- object/class module definitions and lifecycle hooks
- explicit core load order and required dependency checks
- semver range validation when a dependency declares a version
- runtime load, unload, reload, enable, disable, install, and uninstall
- persistent enable/disable (storage key `disabledModules`), with essential
  core modules protected from a persisted disable
- safe mode: the persist-first core-only reset (Cyberdeck button,
  `mod safemode`) plus the session-only `?safeMode=1` boot parameter
- user-controllable load order for installed external modules, with a stable
  dependency auto-sort over manifest `dependencies` and `loadAfter`
- the `loadAfter` manifest ordering hint
- owner-scoped event listeners, hooks, DOM listeners, timers, RAF, and disposers
- reload state carry-over, rollback, and per-frame fault isolation
- external modules loaded from URL or source code
- an advisory pre-evaluation risk scan of every external source/URL load
  (warnings about eval/dynamic imports, capture APIs, network use, storage
  and facade bypasses, Grid-internal keys, and obfuscation), surfaced in the
  Cyberdeck review popup, module rows, `module:scan` events,
  `modules.getScanResult(id)`, and `mod scan <id>` — see
  [HOT_RELOAD.md](./HOT_RELOAD.md); findings inform the user and never block
  a load
- `module:load` and `entity:spawn` filter hooks
- `core.components` transactional authoring, phased runtime scheduler, budgets,
  and profiler API
- `core.physics` bounded CPU scene queries, fixed-step bodies/joints, shared
  dynamic-body presentation, and local capsule controllers

Still specification/roadmap material:

- directory/ZIP packages driven by the full manifest shown below
- optional dependency resolution, capability negotiation, conflicts, and API
  compatibility mapping
- automatic replacement/remapping of a core module
- multiplayer module mismatch UX and a generic placeholder renderer for custom
  entity types whose provider is unavailable; authors should follow the
  current [compatibility-first module guidance](./EXTENSION_API.md#compatibility-first-module-authoring)
  in the meantime
- permission-enforced or sandboxed third-party modules
- the proposed `grid:testing` framework and debug facade

For the concise implemented contract, use [HOT_RELOAD.md](./HOT_RELOAD.md) and
the current section of [EXTENSION_API.md](./EXTENSION_API.md). External modules
are trusted renderer JavaScript today; declaring planned permission strings does
not isolate them.

## Table of Contents

1. [Module Structure](#module-structure)
2. [Manifest Reference](#manifest-reference)
3. [Dependencies](#dependencies)
4. [Core Modules & Alternatives](#core-modules--alternatives)
5. [Module API](#module-api)
6. [Entity System](#entity-system)
7. [Inter-Module Communication](#inter-module-communication)
8. [Multiplayer & Permission Conflicts](#multiplayer--permission-conflicts)
9. [Development & Testing](#development--testing)

---

## Module Structure

```
my-module/
├── manifest.json       # Module metadata, permissions, dependencies
├── index.js            # Main entry point
├── entities/           # Custom entity definitions
├── ui/                 # UI components
├── lib/                # Internal libraries
└── assets/             # Models, textures, sounds
```

---

## Manifest Reference

Complete manifest with all options:

```json
{
  "id": "com.example.my-module",
  "name": "My Module",
  "version": "1.0.0",
  "description": "A brief description of what this module does",
  "author": {
    "name": "Your Name",
    "email": "you@example.com",
    "url": "https://yoursite.com"
  },
  "license": "MIT",
  "homepage": "https://github.com/you/my-module",
  "repository": "https://github.com/you/my-module",
  
  "entry": "index.js",
  
  "grid": {
    "minVersion": "1.0.0",
    "maxVersion": "2.x"
  },
  
  "type": "user",
  
  "dependencies": {
    "core.entities": "^1.0.0",
    "core.scene": "^1.0.0",
    "com.example.physics": "^2.1.0"
  },
  
  "loadAfter": [
    "com.example.other-module"
  ],
  
  "optionalDependencies": {
    "core.audio": "^1.0.0",
    "com.example.analytics": "^1.0.0"
  },
  
  "provides": [
    "physics-engine",
    "collision-detection"
  ],
  
  "replaces": "core.physics",
  
  "conflicts": [
    "com.other.incompatible-module"
  ],
  
  "permissions": [
    "entities:spawn",
    "entities:modify:own",
    "storage:local"
  ],
  
  "optionalPermissions": [
    "network:fetch",
    "audio:play"
  ],
  
  "entities": [
    {
      "type": "custom-object",
      "name": "Custom Object",
      "icon": "assets/icon.png",
      "spawnable": true,
      "category": "objects"
    }
  ],
  
  "exposes": {
    "api": [
      "createThing",
      "destroyThing",
      "configure"
    ],
    "events": [
      "thing:created",
      "thing:destroyed"
    ]
  },
  
  "settings": {
    "schema": "settings-schema.json"
  },
  
  "ui": {
    "toolbar": [
      {
        "id": "my-tool",
        "icon": "assets/tool-icon.png",
        "tooltip": "My Tool"
      }
    ],
    "sidebar": [
      {
        "id": "my-panel",
        "title": "My Panel",
        "icon": "assets/panel-icon.png"
      }
    ],
    "contextMenu": [
      {
        "target": "custom-object",
        "items": [
          { "label": "Configure", "action": "configure" }
        ]
      }
    ]
  }
}
```

> **Implemented:** module settings are contributed imperatively at runtime with
> `core.ui`'s `registerSettingsSection(section, { owner })`, which renders them
> in the Cyberdeck's Settings → Module Settings sub-tab. The manifest's
> `settings.schema` above is not read by anything. See
> [EXTENSION_API.md](./EXTENSION_API.md#module-settings).

> **Implemented:** a module's own entry points ("open my main window" and
> other one-click commands) are likewise contributed imperatively at runtime
> with `core.ui`'s `registerModuleAction(action, { owner })`, which surfaces
> them on the module's Cyberdeck → Modules row as a launch button plus
> right-click menu entries. The manifest `ui` block above is not read by
> anything. See
> [EXTENSION_API.md](./EXTENSION_API.md#module-launcher-actions).

> **Implemented:** `loadAfter` is a soft ordering hint for installed external
> modules — an array of module ids this module prefers to load after. Unlike
> `dependencies` it is never enforced at load time; it only steers the
> persisted load order (the auto-sort and the `mod order` warnings). See
> [Load Order](#load-order).

---

## Dependencies

Modules can declare dependencies on other modules, including core modules.

### Dependency Types

```json
{
  "dependencies": {
    "core.entities": "^1.0.0",
    "com.example.required-module": "^2.0.0"
  },
  
  "optionalDependencies": {
    "core.audio": "^1.0.0"
  },
  
  "peerDependencies": {
    "com.example.shared-lib": "^1.0.0"
  }
}
```

| Type | Behavior |
|------|----------|
| `dependencies` | Required. Module won't load without these. |
| `optionalDependencies` | Enhanced functionality if present. Module works without them. |
| `peerDependencies` | Must be installed by user, not bundled. For shared libraries. |

### Version Syntax

Uses semver ranges:

| Syntax | Meaning |
|--------|---------|
| `1.2.3` | Exactly this version |
| `^1.2.3` | Compatible with 1.2.3 (1.x.x where x >= 2.3) |
| `~1.2.3` | Approximately 1.2.3 (1.2.x where x >= 3) |
| `>=1.0.0` | Any version >= 1.0.0 |
| `1.0.0 - 2.0.0` | Range inclusive |
| `*` | Any version |

### Checking Dependencies at Runtime

```javascript
export default {
  async onLoad(grid) {
    // Check if optional dependency is available
    if (grid.modules.has('core.audio')) {
      const audio = grid.modules.get('core.audio');
      this.enableSoundEffects(audio);
    }
    
    // Get required dependency (guaranteed to exist)
    const entities = grid.modules.get('core.entities');
  }
};
```

### Dependency Resolution

```
┌──────────────────────────────────────────────────────────┐
│               Dependency Resolution Flow                  │
├──────────────────────────────────────────────────────────┤
│                                                           │
│  1. User installs "my-module"                            │
│                    │                                      │
│                    ▼                                      │
│  2. Module Manager reads manifest.json                   │
│     ┌─────────────────────────────────────┐              │
│     │ dependencies:                        │              │
│     │   core.entities: ^1.0.0              │              │
│     │   com.example.physics: ^2.0.0        │              │
│     └─────────────────────────────────────┘              │
│                    │                                      │
│                    ▼                                      │
│  3. Check each dependency                                │
│     ┌─────────────────────────────────────┐              │
│     │ core.entities@1.2.0  ✓ installed    │              │
│     │ com.example.physics  ✗ missing      │              │
│     └─────────────────────────────────────┘              │
│                    │                                      │
│                    ▼                                      │
│  4. Prompt user                                          │
│     ┌─────────────────────────────────────┐              │
│     │ "my-module" requires:               │              │
│     │                                      │              │
│     │ ☐ com.example.physics (v2.0.0+)     │              │
│     │                                      │
│     │ [Install Dependencies] [Cancel]      │              │
│     └─────────────────────────────────────┘              │
│                    │                                      │
│                    ▼                                      │
│  5. Install missing deps, then install module            │
│                                                           │
└──────────────────────────────────────────────────────────┘
```

### Load Order

Modules load after their dependencies:

```
core.scene ──────────────────┐
                             ├──► core.entities ──┐
core.storage ────────────────┘                    │
                                                  ├──► my-module
com.example.physics ──────────────────────────────┘
```

> **Implemented** for installed external modules: the persisted install list
> is the boot load order, and the manager keeps it dependency-ordered with a
> stable topological sort over each record's stamped manifest `dependencies`
> and `loadAfter` ids — run at install time and on demand via `mod sort` /
> `autoSortInstalled()`, with manual control via the Cyberdeck Modules pane or
> `setInstalledOrder()`. Circular constraints keep their current order and are
> reported as warnings. Core module order is not part of this — it remains
> fixed and explicit in `Engine.js`. Everything else in this Dependencies
> section beyond what the Document status lists as implemented (resolving and
> installing missing dependencies, optional/peer dependency handling) remains
> roadmap.

---

## Core Modules & Alternatives

Grid's core functionality is implemented as modules. The manager can load,
disable, unload, and reload them, but the automatic alternative-provider and API
remapping flow described later in this section is not implemented.

### Core Module List

| Module ID | Purpose |
|---|---|
| `core.storage` | Browser/server documents and blob storage |
| `core.crypto` | Signing identity and verification |
| `core.console` | In-world console and command registry |
| `core.users` | Local profile plus friends/blocking state |
| `core.input` | Rebindable keyboard, touch, multi-gamepad, and adapter-backed peripheral input ([details](./INPUT_DEVICES.md)) |
| `core.scene` | Three.js scenes, cameras, renderers, post-processing |
| `core.audio` | Shared listener and global/spatial audio |
| `core.assets` | Cached model/texture/audio/media loading |
| `core.ui` | Managed windows, widgets, menus, and world interactions |
| `core.network` | WebSocket client, peer state, room chat, diagnostics |
| `core.chat` | Signed direct-message history |
| `core.permissions` | Layer access and action levels |
| `core.entities` | Entity type registry and active entities |
| `core.spaces` | Layers, Plaza, parties, saves, persistence |
| `core.presence` | Colocated avatars and presence updates |
| `core.files` | File/directory entities, blobs, transfers, media |
| `core.components` | Object/space component registry and runtime |
| `core.physics` | Spatial queries, authoritative dynamic bodies, local joints/controllers |
| `core.inventory` | Personal file stash and Prefabs |
| `core.voice` | WebRTC calls, VAD, and spatial voice |

### Current component and physics services

`core.components` now provides the transactional component-authoring boundary
and the shared runtime scheduler. External component definitions may declare
fixed/update/late-transform/pre-render/render-adjacent/event work, dependency
edges, dirty/sleep/rate policy, non-overlapping async work, and accounting
estimates. Simulation phases run at the component module's update slot and the
engine completes render phases after all module updates. Standalone registrations
are owner tagged, survive a components reload, and are removed with their owner.
See
[OBJECT_COMPONENTS.md](./OBJECT_COMPONENTS.md).

`core.physics` is a concrete core module, not merely the replacement example
used below. Its public mutable-resource methods take a caller-owned token and
manage bounded query proxies, local static/kinematic/dynamic bodies, simple
joints, and capsule controllers. The API also exposes casts, overlaps, bounded
event drains, state, and profiler/configuration snapshots. Its transient
simulation is local authority; only authored component configuration is
persisted or synchronized. It is the same bounded JavaScript CPU backend in the
browser and Electron, with no cross-device bitwise determinism claim. See
[PHYSICS.md](./PHYSICS.md).

### Providing Alternatives

> **Specification:** the `provides` / `replaces` / `implements` flow below is a
> proposed design, not current `ModuleManager` behavior.

A module can declare that it provides functionality to replace a core module:

```json
{
  "id": "com.example.better-physics",
  "name": "Better Physics Engine",
  
  "provides": [
    "physics-engine"
  ],
  
  "replaces": "core.physics",
  
  "implements": {
    "core.physics": "1.0.0"
  }
}
```

| Field | Purpose |
|-------|---------|
| `provides` | Abstract capabilities this module provides |
| `replaces` | Which core module this can substitute for |
| `implements` | API compatibility version (for type checking) |

### Replacement Flow

```
┌──────────────────────────────────────────────────────────┐
│                Core Module Replacement                    │
├──────────────────────────────────────────────────────────┤
│                                                           │
│  1. User installs "better-physics"                       │
│     (declares: replaces "core.physics")                  │
│                    │                                      │
│                    ▼                                      │
│  2. Module Manager detects replacement                   │
│     ┌─────────────────────────────────────┐              │
│     │ "Better Physics" can replace        │              │
│     │ "Core Physics"                       │              │
│     │                                      │              │
│     │ ○ Keep both (run side-by-side)      │              │
│     │ ● Replace core.physics              │              │
│     │ ○ Install but don't activate        │              │
│     │                          [Continue] │              │
│     └─────────────────────────────────────┘              │
│                    │                                      │
│                    ▼                                      │
│  3. If replacing:                                        │
│     - Disable core.physics                               │
│     - Enable better-physics                              │
│     - Remap API calls: grid.physics → better-physics    │
│                    │                                      │
│                    ▼                                      │
│  4. Other modules using "core.physics" API              │
│     continue working transparently                       │
│                                                           │
└──────────────────────────────────────────────────────────┘
```

### API Compatibility

When a module replaces a core module, it must implement the same API:

```javascript
// Proposed replacement compatibility contract. This is illustrative rather
// than the complete current core.physics API; see PHYSICS.md.
interface PhysicsAPI {
  registerProxy(ownerToken: object, descriptor: ProxyDescriptor): string;
  unregisterProxyOwner(ownerToken: object): number;
  raycast(options: RaycastOptions, out?: RaycastHit[]): RaycastHit[];
  createBody(ownerToken: object, configuration: BodyConfiguration): string;
  updateBody(ownerToken: object, id: string, patch: object): boolean;
  removeBody(ownerToken: object, id: string): boolean;
  getBodyState(ownerToken: object, id: string): BodyState | null;
  getStats(): PhysicsStats;
}

// better-physics must implement all of these
export default {
  api: {
    registerProxy(ownerToken, descriptor) { /* custom implementation */ },
    unregisterProxyOwner(ownerToken) { /* ... */ },
    raycast(options, out) { /* ... */ },
    createBody(ownerToken, configuration) { /* ... */ },
    updateBody(ownerToken, id, patch) { /* ... */ },
    removeBody(ownerToken, id) { /* ... */ },
    getBodyState(ownerToken, id) { /* ... */ },
    getStats() { /* ... */ },
    
    // Can also add extra methods
    createSoftBody(options) { /* extension */ }
  }
};
```

### Reverting to Core

Users can always revert:

```
Cyberdeck → Modules → core.physics
  Status: Replaced by "Better Physics"
  [Restore Core Module]
```

---

## Module API

### Lifecycle

```javascript
export default {
  // Called when module is first loaded. `ctx` tracks registrations for
  // auto-cleanup and carries ctx.previousState on hot reload — see
  // HOT_RELOAD.md, "Writing hot-reload-safe modules".
  async onLoad(grid, ctx) {
    this.grid = grid;
    
    // Initialize your module
    await this.setup();
  },
  
  // Called when module is being unloaded. On a hot reload
  // (reloading=true), return state for the next instance to adopt.
  async onUnload(grid, { reloading }) {
    // Cleanup resources
    await this.cleanup();
  },
  
  // Called when module is enabled (after being disabled)
  async onEnable(grid) {
    // Resume functionality
  },
  
  // Called when module is disabled (but not unloaded)
  async onDisable(grid) {
    // Pause functionality, hide UI
  },
  
  // Called when all modules have loaded
  async onReady(grid) {
    // Safe to interact with other modules
  },
  
  // Called when entering a space
  onSpaceEnter(space) { },
  
  // Called when leaving a space
  onSpaceLeave(space) { },
  
  // Called every frame (use sparingly)
  onUpdate(deltaTime) { },
  
  // Called when an entity is spawned
  onEntitySpawn(entity) { },
  
  // Called when an entity is destroyed
  onEntityDestroy(entity) { },
  
  // Called when a user joins
  onUserJoin(user) { },
  
  // Called when a user leaves
  onUserLeave(user) { }
};
```

### Grid Object

The `grid` object provides access to all APIs:

```javascript
grid.modules      // Module manager
grid.entities     // Entity system
grid.scene        // Three.js scene
grid.input        // Input handling
grid.ui           // UI system
grid.storage      // Storage backends
grid.network      // Networking
grid.spaces       // Space management
grid.users        // User/presence
grid.assets       // Asset loading
grid.audio        // Audio system
grid.permissions  // Permission system
grid.events       // Global event bus
```

---

## Entity System

### Defining Entities

```javascript
// entities/my-entity.js
import { Entity } from 'grid:core';

export class MyEntity extends Entity {
  
  // Metadata
  static type = 'my-entity';
  static name = 'My Entity';
  static icon = './assets/icon.png';
  
  // Synced properties (replicated to all users)
  static properties = {
    label: {
      type: 'string',
      default: 'Untitled',
      sync: true,
      validate: (v) => v.length <= 100
    },
    color: {
      type: 'color',
      default: '#ffffff',
      sync: true
    },
    power: {
      type: 'number',
      default: 1,
      min: 0,
      max: 10,
      sync: true
    },
    mode: {
      type: 'enum',
      values: ['active', 'passive', 'disabled'],
      default: 'active',
      sync: true
    },
    visible: {
      type: 'boolean',
      default: true,
      sync: true
    }
  };
  
  // Local-only state (not synced)
  static localState = {
    hovered: { type: 'boolean', default: false },
    animationTime: { type: 'number', default: 0 }
  };
  
  // Inspector UI configuration
  static inspector = {
    sections: [
      {
        title: 'General',
        fields: ['label', 'color', 'visible']
      },
      {
        title: 'Behavior',
        fields: ['power', 'mode']
      }
    ]
  };
  
  // Lifecycle methods
  async onCreate() { }
  onUpdate(deltaTime) { }
  onPropertyChange(key, value, oldValue) { }
  onInteract(event) { }
  onHoverEnter() { }
  onHoverLeave() { }
  onSelect() { }
  onDeselect() { }
  onDestroy() { }
  
  // Network callbacks
  onOwnershipTransfer(newOwner, oldOwner) { }
  onSyncReceive(changes) { }
}
```

### Entity Ownership

Each entity has an owner (the user who created it). Ownership affects permissions:

```javascript
// Check ownership
const isOwner = entity.isOwnedBy(grid.users.self);
const owner = entity.getOwner();

// Transfer ownership (requires entities:ownership permission)
await entity.transferOwnership(newOwnerId);

// Entity emits event
entity.on('ownership-transfer', (newOwner, oldOwner) => { });
```

---

## Inter-Module Communication

Modules can communicate through exposed APIs and events.

### Exposing an API

```javascript
// In manifest.json
{
  "exposes": {
    "api": ["doSomething", "getSomething"],
    "events": ["something:happened"]
  }
}

// In index.js
export default {
  api: {
    doSomething(param) {
      // Other modules can call this
      return this.internalMethod(param);
    },
    
    getSomething() {
      return this.data;
    }
  },
  
  someInternalMethod() {
    // Emit event other modules can listen to
    this.grid.modules.emit('my-module:something:happened', { data: 123 });
  }
};
```

### Calling Other Module APIs

```javascript
async onLoad(grid, ctx) {
  const physics = grid.modules.get('core.physics');
  const ownerToken = {};
  const proxyId = physics.api.registerProxy(ownerToken, {
    id: `${grid.moduleId}:sensor`,
    shape: { type: 'sphere', radius: 1 },
    position: { x: 0, y: 1, z: 0 },
    trigger: true,
    layers: 1,
    mask: 0xffff
  });
  ctx.use(() => physics.api.unregisterProxy(ownerToken, proxyId));

  const hits = physics.api.raycast({
    origin: { x: 0, y: 1, z: 5 },
    direction: { x: 0, y: 0, z: -1 },
    maxDistance: 10,
    triggers: 'include',
    maxResults: 8
  }, []);
}
```

### Event Namespacing

Events are namespaced by module ID:

```javascript
// Emitting (from my-module)
grid.modules.emit('my-module:custom-event', data);

// Listening
grid.modules.on('com.example.other:their-event', handler);

// Wildcard listening (requires elevated permissions)
grid.modules.on('*:error', handleAnyError);
```

---

## Multiplayer & Permission Conflicts

When users in the same space have different modules or permissions, Grid handles this gracefully.

### Capability Announcements

When joining a space, users announce their capabilities:

```javascript
// Automatic on space join
{
  userId: 'user-123',
  modules: {
    'core.entities': '1.2.0',
    'core.scene': '1.0.0',
    'com.example.physics': '2.1.0',
    'com.example.custom-entities': '1.0.0'
  },
  permissions: [
    'entities:spawn',
    'entities:modify:own',
    // ...
  ],
  entityTypes: [
    'core:cube',
    'core:sphere',
    'custom-entities:fancy-lamp'
  ]
}
```

### Capability Mismatch Handling

When another user's actions require capabilities you don't have:

```
┌──────────────────────────────────────────────────────────┐
│              Capability Mismatch Scenarios               │
├──────────────────────────────────────────────────────────┤
│                                                           │
│  SCENARIO 1: Missing Entity Type                         │
│  ─────────────────────────────────                       │
│  User A spawns "fancy-lamp" (from module you don't have) │
│                                                           │
│  Your view:                                              │
│  ┌─────────────────────────────────────┐                 │
│  │            Space                     │                 │
│  │                                      │                 │
│  │    [Cube]    [?]    [Sphere]        │                 │
│  │              │                       │                 │
│  │              └─ Placeholder          │                 │
│  │                 "fancy-lamp"         │                 │
│  │                 (unknown entity)     │                 │
│  └─────────────────────────────────────┘                 │
│                                                           │
│  Interacting with placeholder shows:                     │
│  ┌─────────────────────────────────────┐                 │
│  │ Unknown Entity: "fancy-lamp"        │                 │
│  │ From module: com.example.custom     │                 │
│  │ Owner: User A                        │                 │
│  │                                      │                 │
│  │ [Install Module] [Hide] [Details]   │                 │
│  └─────────────────────────────────────┘                 │
│                                                           │
├──────────────────────────────────────────────────────────┤
│                                                           │
│  SCENARIO 2: Missing Permission                          │
│  ───────────────────────────────                         │
│  You try to modify User A's entity but lack permission   │
│                                                           │
│  ┌─────────────────────────────────────┐                 │
│  │ Cannot modify this entity           │                 │
│  │                                      │                 │
│  │ Required: entities:modify:space     │                 │
│  │ You have: entities:modify:own       │                 │
│  │                                      │                 │
│  │ The space owner has restricted      │                 │
│  │ modification of others' entities.   │                 │
│  │                                      │                 │
│  │ [Request Permission] [OK]           │                 │
│  └─────────────────────────────────────┘                 │
│                                                           │
├──────────────────────────────────────────────────────────┤
│                                                           │
│  SCENARIO 3: Action Blocked                              │
│  ─────────────────────────────                           │
│  Module tries network request without permission         │
│                                                           │
│  Developer console / dev menu:                           │
│  ┌─────────────────────────────────────┐                 │
│  │ ⚠ Permission Denied                 │                 │
│  │ Module: com.example.weather         │                 │
│  │ Action: network:fetch               │                 │
│  │ URL: https://api.weather.com/...    │                 │
│  │ Time: 12:34:56                       │                 │
│  │                                      │                 │
│  │ [Grant Permission] [Ignore] [Block] │                 │
│  └─────────────────────────────────────┘                 │
│                                                           │
└──────────────────────────────────────────────────────────┘
```

### Placeholder Entity

When you receive an entity type you can't render:

```javascript
// Grid automatically creates a placeholder
class PlaceholderEntity extends Entity {
  static type = '__placeholder__';
  
  constructor(originalType, originalData, sourceModule) {
    this.originalType = originalType;      // 'fancy-lamp'
    this.originalData = originalData;      // Serialized state
    this.sourceModule = sourceModule;      // 'com.example.custom'
    this.ownerUserId = originalData.owner;
  }
  
  async onCreate() {
    // Render placeholder box
    this.mesh = this.createPlaceholderMesh();
    
    // Show indicator
    this.label = this.createLabel(`Unknown: ${this.originalType}`);
  }
  
  onInteract(event) {
    if (event.type === 'click') {
      this.showInfoPanel();
    }
  }
  
  showInfoPanel() {
    grid.ui.showModal({
      title: 'Unknown Entity',
      content: `
        <div class="unknown-entity-info">
          <p><strong>Type:</strong> ${this.originalType}</p>
          <p><strong>Module:</strong> ${this.sourceModule}</p>
          <p><strong>Owner:</strong> ${this.getOwnerName()}</p>
          <p>You don't have the module that provides this entity.</p>
        </div>
      `,
      buttons: [
        { 
          label: 'Install Module', 
          action: 'install',
          primary: true 
        },
        { label: 'Hide Entity', action: 'hide' },
        { label: 'Details', action: 'details' }
      ],
      onAction: async (action) => {
        if (action === 'install') {
          await grid.modules.install(this.sourceModule);
        } else if (action === 'hide') {
          this.setVisible(false);
        }
      }
    });
  }
  
  // If user installs the module, placeholder is replaced
  async upgradeToReal() {
    const RealEntity = grid.entities.getType(this.originalType);
    const realEntity = await grid.entities.spawn(this.originalType, {
      ...this.originalData,
      position: this.getPosition(),
      rotation: this.getRotation()
    });
    
    // Transfer ID to maintain references
    realEntity.id = this.id;
    
    // Destroy placeholder
    this.destroy();
    
    return realEntity;
  }
}
```

### Permission Conflict Events

Modules can listen for and respond to permission issues:

```javascript
// Listen for permission denials affecting your module
grid.permissions.on('denied', (event) => {
  console.log(`Permission denied: ${event.permission}`);
  console.log(`Action: ${event.action}`);
  console.log(`Module: ${event.moduleId}`);
});

// Listen for capability mismatches in space
grid.spaces.on('capability-mismatch', (event) => {
  console.log(`User ${event.userId} missing: ${event.missing}`);
});

// Check if an action will succeed before trying
const canModify = grid.permissions.check('entities:modify:space');
if (!canModify) {
  grid.ui.notify('You cannot modify other users\' entities in this space');
}
```

### Developer Menu

The developer menu shows all permission events and capability mismatches:

```
┌─────────────────────────────────────────────────────────────┐
│ Developer Menu                                        [×]  │
├─────────────────────────────────────────────────────────────┤
│ [Console] [Network] [Permissions] [Modules] [Performance]  │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│ Permission Events                              [Clear]     │
│ ─────────────────────────────────────────────────────────  │
│                                                             │
│ 12:34:56  ⚠ DENIED   network:fetch                         │
│           Module: com.example.weather                       │
│           Reason: Not in allowed permissions                │
│           [Grant] [Details]                                 │
│                                                             │
│ 12:34:52  ✓ GRANTED  entities:spawn                        │
│           Module: com.example.furniture                     │
│                                                             │
│ 12:34:48  ⚠ MISMATCH entity-type: fancy-lamp               │
│           User: Alice                                       │
│           Module: com.example.custom                        │
│           [Install] [Ignore]                                │
│                                                             │
│ 12:34:45  ✓ GRANTED  storage:local                         │
│           Module: com.example.notes                         │
│                                                             │
│ Capability Summary                                          │
│ ─────────────────────────────────────────────────────────  │
│ You: 12 modules, 34 permissions, 28 entity types           │
│ Space: 3 users                                              │
│   Alice: +2 modules you don't have                         │
│   Bob: -1 module (missing core.audio)                      │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

### Space-Level Visualization

For in-space permission feedback:

```javascript
// Configure how permission issues appear in space
grid.spaces.setCapabilityDisplay({
  // Unknown entities
  unknownEntity: {
    style: 'placeholder',    // 'placeholder' | 'outline' | 'icon' | 'hidden'
    color: '#ff9800',
    showLabel: true,
    interactive: true
  },
  
  // Actions you can't perform
  deniedAction: {
    showIndicator: true,     // Show lock icon on entity
    showNotification: true,  // Toast notification
    logToConsole: true       // Dev console
  },
  
  // Users missing capabilities
  userMismatch: {
    showBadge: true,         // Badge on user avatar
    showInList: true         // Show in users panel
  }
});
```

### Graceful Degradation

Modules should handle missing capabilities gracefully:

```javascript
// Good: Check before acting
async spawnWithPhysics(position) {
  const entity = await grid.entities.spawn('my-entity', { position });
  
  // Physics is optional
  if (grid.modules.has('core.physics')) {
    const physics = grid.modules.get('core.physics');
    this.physicsOwner ||= {};
    physics.api.createBody(this.physicsOwner, {
      id: entity.id,
      type: 'dynamic',
      position,
      mass: 1,
      colliders: [{
        id: 'shape',
        shape: { type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } }
      }]
    });
    // onUnload must call unregisterBodyOwner(this.physicsOwner).
  } else {
    // Fallback: no physics, just static object
    console.log('Physics not available, spawning static entity');
  }
  
  return entity;
}

// Good: Declare optional features
{
  "optionalDependencies": {
    "core.physics": "^1.0.0"
  }
}

// Good: Feature detection
if (grid.features.has('physics')) {
  this.enablePhysicsMode();
} else {
  this.enableStaticMode();
}
```

---

## Development & Testing

### Debug Mode

```javascript
// Enable verbose logging
grid.debug.enable('my-module');
grid.debug.enable('my-module:entities');
grid.debug.enable('*'); // Everything

// Scoped logging
grid.debug.log('my-module', 'Entity created', entity);
grid.debug.warn('my-module', 'Deprecated method used');
grid.debug.error('my-module', 'Failed to load asset', error);

// Performance markers
grid.debug.time('my-module:heavy-operation');
doHeavyOperation();
grid.debug.timeEnd('my-module:heavy-operation');
```

### Testing Framework

```javascript
// test/my-entity.test.js
import { createTestEnvironment } from 'grid:testing';
import MyModule from '../index.js';

describe('MyModule', () => {
  let env;
  
  beforeEach(async () => {
    env = await createTestEnvironment({
      modules: [MyModule],
      permissions: ['entities:spawn', 'storage:local']
    });
  });
  
  afterEach(async () => {
    await env.destroy();
  });
  
  it('should spawn entity with default properties', async () => {
    const entity = await env.spawn('my-entity');
    expect(entity.getProperty('label')).toBe('Untitled');
  });
  
  it('should sync properties to other users', async () => {
    // Create second simulated user
    const user2 = await env.addUser('user-2');
    
    const entity = await env.spawn('my-entity');
    entity.setProperty('label', 'Hello');
    
    // Wait for sync
    await env.waitForSync();
    
    // Check user2's view
    const entity2 = user2.entities.getById(entity.id);
    expect(entity2.getProperty('label')).toBe('Hello');
  });
  
  it('should show placeholder for unknown entity types', async () => {
    const user2 = await env.addUser('user-2', {
      modules: []  // User 2 has no modules
    });
    
    const entity = await env.spawn('my-entity');
    await env.waitForSync();
    
    // User 2 sees placeholder
    const placeholder = user2.entities.getById(entity.id);
    expect(placeholder.type).toBe('__placeholder__');
    expect(placeholder.originalType).toBe('my-entity');
  });
});
```

### Hot Reload

Hot loading is implemented — see **[HOT_RELOAD.md](./HOT_RELOAD.md)** for
the full reference (runtime load/unload/reload, the module context,
hooks, external modules, and dev HMR).

During development (`npm run dev` / `npm run electron`), editing a core
module hot-swaps it in the running world:

```
# Changes trigger:
# 1. Module unload (onUnload(grid, { reloading: true }) called)
# 2. Code reload
# 3. Module load (onLoad(grid, ctx) called)
# 4. State restoration via ctx.previousState
```

Implement state preservation for hot reload:

```javascript
export default {
  // Save state before unload; tear down fully on a real unload
  onUnload(grid, { reloading }) {
    if (reloading) {
      return {
        myState: this.importantData,
        entities: this.trackedEntities.map(e => e.id)
      };
    }
    this.cleanup();
  },

  // Restore state after reload
  async onLoad(grid, ctx) {
    const previousState = ctx.previousState;
    if (previousState) {
      const entities = grid.modules.get('core.entities');
      this.importantData = previousState.myState;
      this.trackedEntities = previousState.entities
        .map(id => entities.api.get(id))
        .filter(Boolean);
    }
  }
};
```
