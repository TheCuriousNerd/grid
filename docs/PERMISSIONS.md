# Grid Permissions System

This document contains the implemented layer/user permission model and a much
larger planned module-capability catalog. They are not the same enforcement
system.

## Current layer and object permission runtime

`core.permissions` currently enforces actions within owner-scoped layers. It
persists grants, revokes, access mode, visibility, whitelists, and per-user
levels; routes grant/revoke updates over the network; and checks visitor edits
on the layer owner's node.

Owners manage these policies from **Space Map → Access**. Each owned layer can
be Private, Friends, or Public, with explicit per-user Viewer, Editor, Admin,
or Blocked overrides. Private still admits explicit grants. Friends is resolved
against the owner's accepted local friend list, never a visitor claim. Public
and Friends visits receive a signed, session-only Viewer level from the owner;
explicit grants remain persisted and synchronized separately.

Changing visibility, revoking a rule, blocking a user, or removing a friend
revalidates active visitors. Anyone who no longer qualifies receives an
owner-authenticated kick and returns to the Plaza. An explicit Blocked rule
always overrides Public or Friends visibility; **Use default** removes that rule
and returns the person to the layer-wide policy.

Levels are `NONE`, `VIEWER`, `EDITOR`, `ADMIN`, and `OWNER`. Implemented action
checks are:

```text
entity:view       entity:spawn       entity:modify
entity:modify:own entity:delete      entity:delete:own
entity:duplicate  entity:permissions
space:view        space:modify       space:invite
space:kick        space:restore
layer:create      layer:delete       layer:permissions layer:join
presence:broadcast presence:view
```

The runtime API is reached through `grid.modules.get('core.permissions').api`
and exposes `can`, `canUser`, visit/join checks, level lookup, grant/revoke/clear,
layer permission/mode/visibility setters, whitelist helpers, session access,
and an event emitter. Layer IDs are owner-scoped; pass an owner public key when
querying a remote owner's layer.

### Per-object mutation access

Persisted world entities can narrow or extend who may edit and delete them.
Open an object's **Properties → Access** tab to choose one of these modes:

- **Inherit layer rules** — Editors can change the object; a Viewer can still
  change an object they own.
- **Only the object owner** — the object owner can change it at Viewer level.
- **Layer editors** — the object owner and users with Editor or Admin layer
  access can change it.
- **Specific people** — the object owner and up to 64 named public keys can
  change it at Viewer level.

The layer owner always retains moderation authority. Only the object owner or
layer owner can change the object's access policy; a named collaborator cannot
rewrite the rule that grants their access. Cloning also requires Editor-level
spawn rights in the destination layer, even when the user may edit the source.
The normalized policy is stored in `entity.data.mutationAccess`, travels with
space snapshots and live property deltas, and is preserved when the object is
duplicated.

These controls govern object mutation, not confidentiality. They do not hide
entity metadata or revoke file bytes that have already synchronized to a peer.
Expanded folder children are transient views of the directory's metadata and do
not expose an independent Access tab.

Current limitations:

- object rules cover edit/delete mutation, not object visibility, metadata
  disclosure, file download/read policy, or a full object/file capability matrix
- unrestricted external modules run as trusted renderer JavaScript
- manifest permission strings from the proposed catalog do not grant or enforce
  permissions. The [optional module sandbox](./MODULE_SANDBOX.md) has its own
  declaration, grant review, and capability API.

## Planned module capability catalog

Everything after this point is a design specification for a future
permission-enforced module system. The 100+ strings, consent flows, desktop
permissions, capability mismatch UI, and sandbox diagrams below are not current
runtime guarantees.

In the proposed design, every module (including core modules) declares the
permissions it needs. Permissions follow the format:

```
resource:operation[:scope]
```

## Permission Format

```
resource:operation        → applies to default scope
resource:operation:scope  → applies to specific scope
```

**Scopes:**
- `own` — Only resources created by this module/user
- `space` — Resources in the current space
- `global` — All resources across all spaces
- `system` — System-level access

If no scope is specified, the default depends on the resource (usually `own` or `space`).

## Quick Reference

Total permissions: **100+** across these categories:

| Category | Count | Description |
|----------|-------|-------------|
| Entities | 14 | Creating, reading, modifying, destroying entities |
| Scene | 12 | Three.js scene, camera, rendering |
| Input | 8 | Pointer, keyboard, XR, gamepad |
| UI | 12 | Spatial UI, overlays, menus, notifications |
| Storage | 8 | Local, synced, and space storage |
| Network | 10 | HTTP, WebSocket, WebRTC, broadcast |
| Users | 10 | User info, presence, following |
| Spaces | 14 | Space management, portals, permissions |
| Files | 8 | File system access |
| Clipboard | 2 | Read/write clipboard |
| Assets | 6 | Loading models, textures, audio |
| Audio | 8 | Playback, spatial audio, microphone |
| Desktops | 10 | Planned remote desktop controller/provider capabilities |
| Modules | 18 | Module management, inter-module communication |
| Permissions | 6 | Meta-permissions for permission management |
| System | 12 | System info, settings, updates |

---

## Planned Permission Reference

### Entities

| Permission | Description |
|------------|-------------|
| `entities:spawn` | Create new entities in current space |
| `entities:spawn:global` | Create entities in any space |
| `entities:read:own` | Read properties of own entities |
| `entities:read:space` | Read properties of any entity in space |
| `entities:modify:own` | Modify own entities |
| `entities:modify:space` | Modify any entity in space |
| `entities:destroy:own` | Destroy own entities |
| `entities:destroy:space` | Destroy any entity in space |
| `entities:register` | Register new entity types |
| `entities:list` | List all entities in space |
| `entities:query` | Query entities (by type, position, etc.) |
| `entities:observe` | Receive events when entities change |

### Scene

| Permission | Description |
|------------|-------------|
| `scene:read` | Access scene graph, raycast, get objects |
| `scene:modify` | Add/remove custom Three.js objects |
| `scene:environment` | Change skybox, lighting, fog |
| `scene:camera:read` | Read camera position/rotation |
| `scene:camera:modify` | Move/rotate camera programmatically |
| `scene:camera:control` | Take exclusive camera control |
| `scene:render:read` | Access render stats, canvas |
| `scene:render:modify` | Modify renderer settings, post-processing |

### Input

| Permission | Description |
|------------|-------------|
| `input:pointer` | Receive pointer events (mouse, touch, XR) |
| `input:keyboard` | Receive keyboard events |
| `input:xr` | Receive XR controller events |
| `input:gamepad` | Receive gamepad events |
| `input:capture` | Capture input exclusively (block other modules) |
| `input:simulate` | Simulate input events |

### UI

| Permission | Description |
|------------|-------------|
| `ui:spatial` | Create UI panels in 3D space |
| `ui:overlay` | Create 2D overlay UI |
| `ui:modal` | Show modal dialogs |
| `ui:notification` | Show notifications/toasts |
| `ui:contextmenu` | Register context menu items |
| `ui:toolbar` | Add items to main toolbar |
| `ui:sidebar` | Add panels to sidebar |
| `ui:settings` | Add settings page |
| `ui:theme:read` | Read current theme |
| `ui:theme:modify` | Modify theme/styles |

### Storage

| Permission | Description |
|------------|-------------|
| `storage:local` | Store data on local device |
| `storage:local:read` | Read local storage |
| `storage:local:write` | Write local storage |
| `storage:sync` | Store data synced across user's devices |
| `storage:space` | Store data shared with space |
| `storage:space:read` | Read space storage |
| `storage:space:write` | Write space storage |
| `storage:quota` | Check storage quota/usage |

### Network

| Permission | Description |
|------------|-------------|
| `network:fetch` | Make HTTP/HTTPS requests |
| `network:fetch:localhost` | Make requests to localhost |
| `network:fetch:local` | Make requests to local network |
| `network:websocket` | Open WebSocket connections |
| `network:webrtc` | Create WebRTC peer connections |
| `network:broadcast` | Broadcast messages to space users |
| `network:direct` | Send direct messages to specific users |
| `network:listen` | Listen on network ports (Electron only) |

### Users

| Permission | Description |
|------------|-------------|
| `users:self:read` | Read own user info |
| `users:self:modify` | Modify own profile/avatar |
| `users:list` | List users in current space |
| `users:read` | Read other users' info |
| `users:presence:read` | Read user presence data |
| `users:presence:write` | Set custom presence fields |
| `users:follow` | Follow another user's position |
| `users:teleport` | Teleport to another user |

### Spaces

| Permission | Description |
|------------|-------------|
| `spaces:current:read` | Read current space info |
| `spaces:current:modify` | Modify current space settings |
| `spaces:list` | List available spaces |
| `spaces:create` | Create new spaces |
| `spaces:delete` | Delete spaces |
| `spaces:join` | Join other spaces |
| `spaces:leave` | Leave current space |
| `spaces:invite` | Invite users to space |
| `spaces:kick` | Remove users from space |
| `spaces:permissions` | Modify space permissions |
| `spaces:portal` | Create portals to other spaces |

### Files

| Permission | Description |
|------------|-------------|
| `files:read` | Read files from user's system |
| `files:write` | Write files to user's system |
| `files:picker` | Open file picker dialogs |
| `files:drag` | Receive file drag-and-drop |
| `files:watch` | Watch files for changes |
| `files:temp` | Create temporary files |

### Clipboard

| Permission | Description |
|------------|-------------|
| `clipboard:read` | Read clipboard contents |
| `clipboard:write` | Write to clipboard |

### Assets

| Permission | Description |
|------------|-------------|
| `assets:load` | Load assets from module bundle |
| `assets:load:url` | Load assets from URLs |
| `assets:cache` | Use asset cache |
| `assets:preload` | Preload assets in background |

### Audio

| Permission | Description |
|------------|-------------|
| `audio:play` | Play audio/sounds |
| `audio:spatial` | Create spatial audio sources |
| `audio:microphone` | Access microphone |
| `audio:capture` | Capture audio from desktops |
| `audio:analyze` | Analyze audio (FFT, etc.) |

### Remote desktop controller and providers (planned)

These proposed capabilities describe a future generic core controller with
external modules extending its provider support. They are not permissions
implemented by `core.desktops`. Core currently provides view-only Screen Share
with explicit OS source selection; the remote desktop controller, provider
extension API, client-launch API, and input API are not implemented.
See [Screen Sharing](./SCREEN_SHARING.md).

| Permission | Description |
|------------|-------------|
| `desktops:list` | List available/connected desktops |
| `desktops:connect` | Connect to a desktop |
| `desktops:disconnect` | Disconnect from a desktop |
| `desktops:stream` | Receive video stream |
| `desktops:input` | Send input to desktop |
| `desktops:clipboard` | Sync clipboard with desktop |
| `desktops:file` | Transfer files to/from desktop |
| `desktops:share` | Share desktop with space users |
| `desktops:manage` | Manage remote desktop provider settings/servers |

---

## Module Manager

The Module Manager is itself a module with special permissions. Other modules can interact with it through these permissions.

### Modules - Core Operations

| Permission | Description |
|------------|-------------|
| `modules:self:read` | Read own module info (version, status, etc.) |
| `modules:self:storage` | Access own module's data directory |
| `modules:self:reload` | Trigger hot-reload of own module |
| `modules:list` | List installed modules |
| `modules:read` | Read other modules' metadata |
| `modules:install` | Install new modules |
| `modules:install:url` | Install modules from URLs |
| `modules:install:file` | Install modules from local files |
| `modules:uninstall` | Uninstall modules |
| `modules:enable` | Enable disabled modules |
| `modules:disable` | Disable modules |
| `modules:reload` | Hot-reload any module |
| `modules:update` | Update modules to newer versions |
| `modules:update:auto` | Enable auto-updates for modules |

### Modules - Settings & Configuration

| Permission | Description |
|------------|-------------|
| `modules:settings:own:read` | Read own module's settings |
| `modules:settings:own:write` | Write own module's settings |
| `modules:settings:read` | Read other modules' settings |
| `modules:settings:write` | Write other modules' settings |
| `modules:config:read` | Read module configurations |
| `modules:config:write` | Write module configurations |

### Modules - Inter-Module Communication

| Permission | Description |
|------------|-------------|
| `modules:api:expose` | Expose APIs for other modules to call |
| `modules:api:call` | Call other modules' exposed APIs |
| `modules:api:call:specific` | Call specific module's API (use with scope) |
| `modules:events:emit` | Emit events other modules can hear |
| `modules:events:emit:global` | Emit events to all modules (not just listeners) |
| `modules:events:listen` | Listen to other modules' events |
| `modules:events:listen:all` | Listen to all module events (wildcard) |
| `modules:ipc` | Direct inter-process communication |

### Modules - Dependencies & Capabilities

| Permission | Description |
|------------|-------------|
| `modules:dependencies:read` | Read module dependency trees |
| `modules:dependencies:resolve` | Resolve and fetch missing dependencies |
| `modules:capabilities:read` | Read module capabilities |
| `modules:capabilities:provide` | Register new capabilities |
| `modules:replace` | Replace/override other modules |
| `modules:replace:core` | Replace core modules (dangerous) |

### Modules - Sharing & Distribution

| Permission | Description |
|------------|-------------|
| `modules:share` | Share modules with users in space |
| `modules:share:global` | Share modules with anyone (publish) |
| `modules:receive` | Receive shared modules |
| `modules:export` | Export modules as .gridmod files |
| `modules:import` | Import modules from files |
| `modules:sign` | Sign modules cryptographically |
| `modules:verify` | Verify module signatures |

### Permissions (Meta)

| Permission | Description |
|------------|-------------|
| `permissions:self:read` | Read own granted permissions |
| `permissions:self:list` | List all own permissions |
| `permissions:read` | Read any module's permissions |
| `permissions:request` | Request new permissions at runtime |
| `permissions:request:silent` | Request without user prompt (pre-approved only) |
| `permissions:grant` | Grant permissions to modules |
| `permissions:grant:temporary` | Grant time-limited permissions |
| `permissions:revoke` | Revoke permissions from modules |
| `permissions:revoke:own` | Revoke own optional permissions |
| `permissions:register` | Register new permission types |
| `permissions:register:group` | Register permission groups |
| `permissions:delegate` | Delegate permissions to other modules |
| `permissions:audit` | Read permission audit log |

---

## System

| Permission | Description |
|------------|-------------|
| `system:info` | Read system info (platform, version, etc.) |
| `system:settings:read` | Read Grid settings |
| `system:settings:write` | Modify Grid settings |
| `system:logs:read` | Read application logs |
| `system:logs:write` | Write to logs |
| `system:metrics` | Access performance metrics |
| `system:shutdown` | Shutdown Grid |
| `system:restart` | Restart Grid |
| `system:update` | Check for and apply updates |
| `system:dev` | Access developer tools |
| `system:unsafe` | Bypass sandbox restrictions (dangerous!) |

---

## Permission Groups

Common permission sets can be grouped for convenience:

```json
{
  "permissionGroups": {
    "basic": [
      "entities:spawn",
      "entities:read:own",
      "entities:modify:own",
      "entities:destroy:own",
      "storage:local",
      "ui:spatial",
      "ui:notification"
    ],
    "social": [
      "users:list",
      "users:read",
      "users:presence:read",
      "users:presence:write",
      "network:broadcast"
    ],
    "full-entity-access": [
      "entities:spawn",
      "entities:read:space",
      "entities:modify:space",
      "entities:destroy:space",
      "entities:register",
      "entities:list",
      "entities:query",
      "entities:observe"
    ],
    "developer": [
      "system:logs:read",
      "system:logs:write",
      "system:metrics",
      "system:dev"
    ]
  }
}
```

Usage in manifest:

```json
{
  "permissions": [
    "group:basic",
    "group:social",
    "network:fetch"
  ]
}
```

---

## Permission Levels

Some permissions have implied levels. Requesting a higher level grants lower levels:

```
entities:modify:space  →  includes entities:modify:own
entities:modify:own    →  includes entities:read:own
storage:space          →  includes storage:space:read + storage:space:write
```

---

## Permission Request Flow

```
┌──────────────────────────────────────────────────────────────┐
│                    Permission Request Flow                    │
├──────────────────────────────────────────────────────────────┤
│                                                               │
│  1. Module declares permissions in manifest                   │
│     ┌─────────────────────────────────────────┐              │
│     │ manifest.json                           │              │
│     │ { "permissions": ["entities:spawn"] }   │              │
│     └─────────────────────────────────────────┘              │
│                         │                                     │
│                         ▼                                     │
│  2. On install: User reviews and approves                    │
│     ┌─────────────────────────────────────────┐              │
│     │ "Clock Widget" requests:                │              │
│     │ ☑ Create objects in your space          │              │
│     │ ☑ Store data locally                    │              │
│     │                          [Allow] [Deny] │              │
│     └─────────────────────────────────────────┘              │
│                         │                                     │
│                         ▼                                     │
│  3. Runtime: Module can request additional permissions       │
│     ┌─────────────────────────────────────────┐              │
│     │ grid.permissions.request('network:fetch')│              │
│     └─────────────────────────────────────────┘              │
│                         │                                     │
│                         ▼                                     │
│  4. User prompted if not pre-approved                        │
│     ┌─────────────────────────────────────────┐              │
│     │ "Clock Widget" wants to:                │              │
│     │ • Make network requests                 │              │
│     │ Reason: "Fetch timezone data"           │              │
│     │                          [Allow] [Deny] │              │
│     └─────────────────────────────────────────┘              │
│                                                               │
└──────────────────────────────────────────────────────────────┘
```

---

## Runtime Permission API

```javascript
// Check if permission is granted
if (grid.permissions.has('network:fetch')) {
  // safe to use
}

// Check multiple
if (grid.permissions.hasAll(['network:fetch', 'storage:local'])) {
  // all granted
}

if (grid.permissions.hasAny(['audio:microphone', 'audio:capture'])) {
  // at least one granted
}

// Request permission at runtime
const result = await grid.permissions.request('network:fetch', {
  reason: 'Fetch timezone data from API'
});

if (result.granted) {
  // permission was granted
}

// Request multiple
const results = await grid.permissions.requestMultiple([
  'network:fetch',
  'storage:sync'
], {
  reason: 'Sync settings across your devices'
});

// List own permissions
const myPerms = grid.permissions.list();
// → ['entities:spawn', 'storage:local', ...]

// Listen for permission changes
grid.permissions.on('granted', (permission) => { });
grid.permissions.on('revoked', (permission) => { });
```

---

## Core Modules

This is a proposed mapping between core responsibilities and capability groups,
not the current core-module inventory or an enforced grant list:

| Module | Description | Key Permissions Used |
|--------|-------------|---------------------|
| `core.module-manager` | Manages modules | `modules:*`, `permissions:*`, `system:*` |
| `core.scene` | Three.js scene management | `scene:*` |
| `core.entities` | Entity system | `entities:*` |
| `core.input` | Input handling | `input:*` |
| `core.ui` | UI system | `ui:*` |
| `core.storage` | Storage backends | `storage:*`, `files:*` |
| `core.network` | Networking/P2P | `network:*` |
| `core.spaces` | Space management | `spaces:*` |
| `core.users` | User/presence system | `users:*` |
| `core.desktops` | View-only Screen Share (current); generic remote desktop controller with external providers is planned | No implemented `desktops:*` capability grants |
| `core.assets` | Asset loading | `assets:*` |
| `core.audio` | Audio system | `audio:*` |

In the proposed model, third-party modules would never receive `system:unsafe`
or `permissions:grant/revoke` without explicit user override.

---

## Security Considerations

### Dangerous Permission Combinations

Some permission combinations require extra scrutiny:

| Combination | Risk | Mitigation |
|-------------|------|------------|
| `network:fetch` + `files:read` | Data exfiltration | Warn user prominently |
| `input:capture` + `desktops:input` | Keystroke hijacking | Require explicit activation |
| `modules:install` + `network:fetch` | Auto-install malware | Block or require approval per install |
| `system:unsafe` + anything | Full system access | Never grant to third-party |

### Permission Escalation Prevention

In the proposed enforcement model, modules would not be able to:
- Grant themselves permissions
- Grant permissions to other modules (unless they have `permissions:grant`)
- Access other modules' private storage
- Impersonate other modules

### Proposed Sandbox Enforcement

```
┌─────────────────────────────────────────────────────────┐
│                    Grid Runtime                          │
│  ┌─────────────────────────────────────────────────┐    │
│  │              Core Modules (trusted)              │    │
│  │  module-manager │ scene │ entities │ network    │    │
│  └─────────────────────────────────────────────────┘    │
│                          │                               │
│               Permission Boundary                        │
│                          │                               │
│  ┌─────────────────────────────────────────────────┐    │
│  │            User Modules (sandboxed)              │    │
│  │  ┌─────────┐  ┌─────────┐  ┌─────────┐         │    │
│  │  │Module A │  │Module B │  │Module C │         │    │
│  │  │perms: 3 │  │perms: 5 │  │perms: 2 │         │    │
│  │  └─────────┘  └─────────┘  └─────────┘         │    │
│  │      │              │             │             │    │
│  │      └──────────────┼─────────────┘             │    │
│  │                     │                           │    │
│  │            ┌────────▼────────┐                  │    │
│  │            │ Permission Gate │                  │    │
│  │            │   (API Proxy)   │                  │    │
│  │            └─────────────────┘                  │    │
│  └─────────────────────────────────────────────────┘    │
└─────────────────────────────────────────────────────────┘
```

---

## Capability Mismatch Handling

In multiplayer scenarios, users may have different modules installed or different permissions granted. Grid handles these mismatches gracefully.

### Mismatch Types

| Type | Cause | Visual Handling |
|------|-------|-----------------|
| Unknown Entity | User spawned entity from module you don't have | Placeholder object |
| Missing Permission | You lack permission for an action | Lock indicator, toast |
| Module Version Mismatch | Different versions of same module | Warning indicator |
| Missing Capability | Module feature requires unavailable capability | Degraded functionality |

### Placeholder System

When another user spawns an entity type you can't render:

The current runtime preserves the entity's original identity and permission
metadata; `isUnavailableType` is a private live marker, not serialized state.
The install prompt and module registry flow described later in this section are
still design material.

```javascript
// What you see instead of the real entity
PlaceholderEntity {
  id: 'entity-uuid',
  type: 'fancy-lamp',                    // Original type is unchanged
  data: {                                // Original serialized state is retained
    owner: 'user-abc',
    mutationAccess: { mode: 'owner' },
    fallbackPresentation: { version: 1, shape: 'box', color: '#f59e0b' }
  },
  isUnavailableType: true,               // Runtime-only marker
  
  // Visual representation
  mesh: bounded shared primitive,
  label: 'Unavailable: fancy-lamp',
  
  // Interactions
  inspector: unavailable-provider notice,
  customRenderingBehaviorAndComponents: paused
}
```

### Permission Flags

When a permission check fails, a flag is raised:

```javascript
// Flag structure
{
  type: 'permission-denied',
  permission: 'entities:modify:space',
  moduleId: 'com.example.editor',
  action: 'modify-entity',
  target: 'entity-uuid',
  timestamp: Date.now(),
  
  // Context for debugging
  context: {
    requiredScope: 'space',
    userScope: 'own',
    entityOwner: 'other-user-id'
  }
}
```

### Flag Display Options

Flags can be shown in multiple ways based on user preference:

```javascript
// Configure in settings
grid.settings.set('permissionDisplay', {
  // Developer menu (always available)
  devMenu: true,
  
  // In-space indicators
  spatial: {
    enabled: true,
    showOnEntity: true,         // Lock icon on entity
    showPlaceholders: true,     // Unknown entity placeholders
    placeholderStyle: 'box',    // 'box' | 'outline' | 'icon'
  },
  
  // Overlay notifications
  notifications: {
    enabled: true,
    duration: 3000,
    position: 'bottom-right'
  },
  
  // Console logging
  console: {
    enabled: true,
    level: 'warn'              // 'debug' | 'info' | 'warn' | 'error'
  }
});
```

### Requesting Missing Capabilities

When you encounter something you can't access:

```javascript
// User clicks "Install Module" on placeholder
async function handleInstallRequest(placeholder) {
  const moduleId = placeholder.sourceModule;
  
  // Check if module is available
  const available = await grid.modules.registry.check(moduleId);
  
  if (available) {
    // Show install prompt
    const approved = await grid.ui.confirm({
      title: `Install ${available.name}?`,
      message: `This will allow you to see "${placeholder.originalType}" entities.`,
      details: `Module: ${moduleId}\nVersion: ${available.version}\nPermissions required: ${available.permissions.length}`
    });
    
    if (approved) {
      await grid.modules.install(moduleId);
      // Placeholder automatically upgrades to real entity
    }
  } else {
    // Module not in registry
    grid.ui.notify(`Module "${moduleId}" is not available in the registry.`);
  }
}
```

---

## Example: Module Manager Manifest

Since Module Manager is itself a module:

```json
{
  "id": "core.module-manager",
  "name": "Module Manager",
  "version": "1.0.0",
  "type": "core",
  "description": "Manages Grid modules and permissions",
  
  "permissions": [
    "modules:list",
    "modules:install",
    "modules:uninstall",
    "modules:enable",
    "modules:disable",
    "modules:reload",
    "modules:settings:read",
    "modules:settings:write",
    "modules:api:call",
    "permissions:read",
    "permissions:grant",
    "permissions:revoke",
    "permissions:register",
    "storage:local",
    "ui:sidebar",
    "ui:modal",
    "ui:settings",
    "network:fetch"
  ],
  
  "exposes": {
    "api": [
      "install",
      "uninstall",
      "enable",
      "disable",
      "list",
      "get",
      "reload"
    ],
    "events": [
      "module:installed",
      "module:uninstalled",
      "module:enabled",
      "module:disabled",
      "module:error"
    ]
  }
}
```
