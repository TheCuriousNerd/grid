# Grid Extension API

This document describes the API for creating Grid extensions. Extensions can add new entity types, modify behaviors, create UI, and interact with the multiplayer system.

## Extension Structure

```
my-extension/
├── manifest.json       # Extension metadata and permissions
├── index.js            # Main entry point
├── entities/           # Custom entity definitions
│   └── clock.js
├── ui/                 # UI components
│   └── settings-panel.js
└── assets/             # Models, textures, sounds
    └── clock-model.glb
```

## Manifest

Every extension requires a `manifest.json`:

```json
{
  "id": "com.example.my-extension",
  "name": "My Extension",
  "version": "1.0.0",
  "description": "Adds clocks and timers to your space",
  "author": "Your Name",
  "homepage": "https://github.com/you/my-extension",
  
  "entry": "index.js",
  
  "permissions": [
    "entities:spawn",
    "entities:modify",
    "storage:local",
    "network:fetch"
  ],
  
  "entities": [
    {
      "type": "clock",
      "name": "Clock",
      "icon": "assets/clock-icon.png",
      "spawnable": true
    }
  ],
  
  "menu": [
    {
      "label": "Add Clock",
      "action": "spawn:clock",
      "icon": "assets/clock-icon.png",
      "category": "objects"
    }
  ],
  
  "settings": {
    "schema": "ui/settings-schema.json"
  }
}
```

## Entry Point

The main entry point exports an extension object:

```javascript
// index.js
import { ClockEntity } from './entities/clock.js';
import { SettingsPanel } from './ui/settings-panel.js';

export default {
  
  // Called when extension is loaded
  async onLoad(grid) {
    console.log('Extension loaded!');
    
    // Store reference for later use
    this.grid = grid;
    
    // Register custom entities
    grid.entities.register('clock', ClockEntity);
    
    // Register UI panels
    grid.ui.registerPanel('my-extension-settings', SettingsPanel);
  },
  
  // Called when extension is unloaded
  async onUnload(grid) {
    // Cleanup resources
  },
  
  // Called when user enters a space
  onSpaceEnter(space) {
    // Initialize per-space state
  },
  
  // Called when user leaves a space
  onSpaceLeave(space) {
    // Cleanup per-space state
  },
  
  // Called every frame (use sparingly)
  onUpdate(deltaTime) {
    // Per-frame logic
  },
  
  // Called when any entity is spawned
  onEntitySpawn(entity) {
    // React to new entities
  },
  
  // Called when any entity is destroyed
  onEntityDestroy(entity) {
    // Cleanup references
  },
  
  // Called when a user joins the current space
  onUserJoin(user) {
    // React to new users
  },
  
  // Called when a user leaves
  onUserLeave(user) {
    // Cleanup user state
  }
};
```

---

## Core APIs

### grid.entities

Manage entities in the space.

```javascript
// Spawn an entity
const clock = await grid.entities.spawn('clock', {
  position: { x: 0, y: 1.5, z: -2 },
  rotation: { x: 0, y: 0, z: 0 },
  scale: { x: 1, y: 1, z: 1 },
  properties: {
    timezone: 'America/New_York',
    style: '24h'
  }
});

// Find entities
const allClocks = grid.entities.findByType('clock');
const entity = grid.entities.findById('entity-uuid');
const nearby = grid.entities.findInRadius(position, radius);

// Modify entities
entity.setPosition({ x: 1, y: 2, z: 3 });
entity.setRotation({ x: 0, y: Math.PI, z: 0 });
entity.setScale({ x: 2, y: 2, z: 2 });
entity.setProperty('timezone', 'Europe/London');

// Destroy entities
await grid.entities.destroy(entity);
await grid.entities.destroyById('entity-uuid');

// Listen for changes
grid.entities.on('spawn', (entity) => { });
grid.entities.on('destroy', (entity) => { });
grid.entities.on('modify', (entity, changes) => { });

// Register custom entity type
grid.entities.register('my-entity', MyEntityClass);
```

### grid.scene

Access the Three.js scene and rendering.

```javascript
// Access Three.js objects (read-only for most extensions)
const scene = grid.scene.getScene();       // THREE.Scene
const camera = grid.scene.getCamera();     // THREE.Camera
const renderer = grid.scene.getRenderer(); // THREE.WebGLRenderer

// Add custom Three.js objects (requires 'scene:modify' permission)
const myMesh = new THREE.Mesh(geometry, material);
grid.scene.add(myMesh);
grid.scene.remove(myMesh);

// Raycasting
const hits = grid.scene.raycast(origin, direction);
const hit = grid.scene.raycastFromCamera(screenX, screenY);

// Environment
grid.scene.setSkybox(texture);
grid.scene.setAmbientLight(color, intensity);
grid.scene.setFog(color, near, far);
```

### grid.input

Handle user input across platforms.

```javascript
// Pointer (mouse, touch, XR controller)
grid.input.on('pointerdown', (event) => {
  event.position;    // { x, y } screen coords
  event.worldPoint;  // { x, y, z } world coords (if hit)
  event.entity;      // Entity hit (if any)
  event.button;      // 0=left, 1=middle, 2=right
  event.source;      // 'mouse' | 'touch' | 'xr-left' | 'xr-right'
});

grid.input.on('pointermove', (event) => { });
grid.input.on('pointerup', (event) => { });

// Keyboard
grid.input.on('keydown', (event) => {
  event.key;         // 'a', 'Enter', 'Escape', etc.
  event.code;        // 'KeyA', 'Enter', 'Escape', etc.
  event.modifiers;   // { shift, ctrl, alt, meta }
});

grid.input.on('keyup', (event) => { });

// Check current state
const isPressed = grid.input.isKeyDown('Space');
const isPointerDown = grid.input.isPointerDown(0);
const pointerPos = grid.input.getPointerPosition();

// XR-specific
grid.input.on('xr-select', (event) => {
  event.hand;        // 'left' | 'right'
  event.controller;  // XR controller reference
});

grid.input.on('xr-squeeze', (event) => { });

// Grab/drag helpers
grid.input.enableDrag(entity, {
  onDragStart: (e) => { },
  onDrag: (e) => { },
  onDragEnd: (e) => { }
});
```

### grid.ui

Create spatial and overlay UI.

```javascript
// Spatial UI (exists in 3D space)
const panel = grid.ui.createSpatialPanel({
  width: 0.5,        // meters
  height: 0.3,
  position: { x: 0, y: 1.5, z: -1 },
  content: `
    <div class="my-panel">
      <h1>Hello Grid</h1>
      <button id="my-btn">Click me</button>
    </div>
  `,
  styles: `
    .my-panel { padding: 20px; }
    .my-panel h1 { color: white; }
  `
});

panel.on('click', '#my-btn', () => {
  console.log('Button clicked!');
});

panel.update({ content: '<div>New content</div>' });
panel.destroy();

// Attach UI to entity (follows entity)
const label = grid.ui.attachToEntity(entity, {
  offset: { x: 0, y: 0.5, z: 0 },
  content: '<div class="label">Clock</div>',
  billboard: true  // Always face camera
});

// Overlay UI (screen-space, 2D)
const overlay = grid.ui.createOverlay({
  position: 'bottom-right',  // or { x: 100, y: 100 }
  content: '<div class="status">Connected</div>'
});

// Context menu
grid.ui.registerContextMenu('clock', [
  { label: 'Set Timezone', action: 'set-timezone', icon: '🌍' },
  { label: 'Toggle 24h', action: 'toggle-format' },
  { type: 'separator' },
  { label: 'Delete', action: 'delete', danger: true }
]);

grid.ui.on('context-menu', 'clock', (action, entity) => {
  if (action === 'set-timezone') {
    showTimezoneDialog(entity);
  }
});

// Notifications
grid.ui.notify('Clock added!', { duration: 3000, type: 'success' });
grid.ui.notify('Error occurred', { type: 'error' });
```

### grid.storage

Persist data locally or sync across devices.

```javascript
// Local storage (per-device)
await grid.storage.local.set('my-key', { foo: 'bar' });
const value = await grid.storage.local.get('my-key');
await grid.storage.local.remove('my-key');

// Synced storage (across user's devices, requires permission)
await grid.storage.sync.set('preferences', { theme: 'dark' });
const prefs = await grid.storage.sync.get('preferences');

// Space storage (shared with space, requires permission)
await grid.storage.space.set('shared-state', { count: 42 });
const state = await grid.storage.space.get('shared-state');

// Listen for changes
grid.storage.space.on('change', (key, value, userId) => {
  console.log(`${userId} changed ${key}`);
});
```

### grid.network

Network operations for extensions.

```javascript
// HTTP requests (requires 'network:fetch' permission)
const response = await grid.network.fetch('https://api.example.com/data');
const data = await response.json();

// WebSocket (requires 'network:websocket' permission)
const ws = await grid.network.connectWebSocket('wss://example.com/socket');
ws.on('message', (data) => { });
ws.send({ type: 'hello' });

// Broadcast to users in space (requires 'network:broadcast' permission)
grid.network.broadcast('my-extension:event', { foo: 'bar' });
grid.network.on('my-extension:event', (data, fromUser) => {
  console.log(`Received from ${fromUser.name}:`, data);
});

// Send to specific user
grid.network.sendTo(userId, 'my-extension:private', { secret: 'data' });
```

### grid.users

Access information about users in the space.

```javascript
// Current user
const me = grid.users.getCurrentUser();
me.id;
me.name;
me.avatar;
me.position;
me.rotation;

// All users in space
const users = grid.users.getAll();

// Get specific user
const user = grid.users.getById(userId);

// User presence
grid.users.on('join', (user) => { });
grid.users.on('leave', (user) => { });
grid.users.on('move', (user, position, rotation) => { });

// Set custom presence data
grid.users.setPresence('status', 'busy');
grid.users.setPresence('custom-cursor', { type: 'pencil' });

// Read other user's presence
const status = user.getPresence('status');
```

### grid.assets

Load and manage assets.

```javascript
// Load from extension bundle
const model = await grid.assets.loadModel('./assets/clock-model.glb');
const texture = await grid.assets.loadTexture('./assets/clock-face.png');
const audio = await grid.assets.loadAudio('./assets/tick.mp3');

// Load from URL (requires 'network:fetch' permission)
const remoteModel = await grid.assets.loadModel('https://example.com/model.glb');

// Preload assets
await grid.assets.preload([
  './assets/model1.glb',
  './assets/model2.glb',
  './assets/texture.png'
]);

// Play audio
const sound = grid.assets.playSound(audio, {
  position: { x: 0, y: 1, z: 0 },  // Spatial audio
  volume: 0.5,
  loop: false
});
sound.stop();
```

---

## Custom Entities

Define custom entity types by extending the base Entity class:

```javascript
// entities/clock.js
import { Entity } from 'grid:core';

export class ClockEntity extends Entity {
  
  // Define properties with defaults and validation
  static properties = {
    timezone: {
      type: 'string',
      default: 'UTC',
      sync: true  // Synced across network
    },
    format: {
      type: 'enum',
      values: ['12h', '24h'],
      default: '24h',
      sync: true
    },
    showSeconds: {
      type: 'boolean',
      default: true,
      sync: true
    }
  };
  
  // Inspector UI for editing in Grid
  static inspector = {
    sections: [
      {
        title: 'Time Settings',
        fields: ['timezone', 'format', 'showSeconds']
      }
    ]
  };
  
  async onCreate() {
    // Load assets
    this.model = await this.loadAsset('./assets/clock-model.glb');
    
    // Add to scene
    this.object3D.add(this.model);
    
    // Create UI
    this.display = this.createSpatialUI({
      width: 0.2,
      height: 0.1,
      offset: { x: 0, y: 0.15, z: 0.01 }
    });
    
    // Start update loop
    this.startUpdating();
  }
  
  onUpdate(deltaTime) {
    // Update clock display
    const time = this.getCurrentTime();
    this.display.setContent(`<div class="time">${time}</div>`);
  }
  
  onPropertyChange(key, value, oldValue) {
    if (key === 'timezone') {
      // React to property changes
      this.updateTimezone(value);
    }
  }
  
  onInteract(event) {
    // Called when user clicks/selects entity
    if (event.type === 'click') {
      this.toggleFormat();
    }
  }
  
  onHoverEnter() {
    this.setHighlight(true);
  }
  
  onHoverLeave() {
    this.setHighlight(false);
  }
  
  onDestroy() {
    // Cleanup
    this.display.destroy();
  }
  
  // Custom methods
  getCurrentTime() {
    const now = new Date();
    const options = {
      timeZone: this.getProperty('timezone'),
      hour: '2-digit',
      minute: '2-digit',
      second: this.getProperty('showSeconds') ? '2-digit' : undefined,
      hour12: this.getProperty('format') === '12h'
    };
    return now.toLocaleTimeString('en-US', options);
  }
  
  toggleFormat() {
    const current = this.getProperty('format');
    this.setProperty('format', current === '12h' ? '24h' : '12h');
  }
}
```

### Entity Lifecycle

```
┌─────────────────────────────────────────────────────────┐
│                    Entity Lifecycle                      │
├─────────────────────────────────────────────────────────┤
│                                                          │
│  spawn()                                                 │
│     │                                                    │
│     ▼                                                    │
│  ┌──────────┐                                            │
│  │ onCreate │ ◄── Load assets, setup scene objects       │
│  └────┬─────┘                                            │
│       │                                                  │
│       ▼                                                  │
│  ┌──────────────┐                                        │
│  │ onSpaceSync  │ ◄── Receive initial state from host    │
│  └──────┬───────┘     (multiplayer only)                 │
│         │                                                │
│         ▼                                                │
│  ┌─────────────────────────────────────────────────┐     │
│  │              Active State                        │     │
│  │  ┌──────────┐  ┌──────────────────┐             │     │
│  │  │ onUpdate │  │ onPropertyChange │             │     │
│  │  └──────────┘  └──────────────────┘             │     │
│  │  ┌────────────┐  ┌─────────────┐               │     │
│  │  │ onInteract │  │ onHover*    │               │     │
│  │  └────────────┘  └─────────────┘               │     │
│  └─────────────────────────────────────────────────┘     │
│         │                                                │
│         ▼                                                │
│  ┌───────────┐                                           │
│  │ onDestroy │ ◄── Cleanup resources                     │
│  └───────────┘                                           │
│                                                          │
└─────────────────────────────────────────────────────────┘
```

---

## Permissions

Extensions must declare permissions in their manifest. Users are prompted to approve permissions when installing.

| Permission | Description |
|------------|-------------|
| `entities:spawn` | Create new entities |
| `entities:modify` | Modify any entity (not just own) |
| `entities:destroy` | Destroy any entity |
| `scene:modify` | Add custom objects to scene |
| `storage:local` | Store data locally |
| `storage:sync` | Sync data across devices |
| `storage:space` | Store data in shared space |
| `network:fetch` | Make HTTP requests |
| `network:websocket` | Open WebSocket connections |
| `network:broadcast` | Send messages to other users |
| `users:read` | Access user information |
| `users:presence` | Set custom presence data |
| `clipboard:read` | Read clipboard |
| `clipboard:write` | Write to clipboard |
| `files:read` | Read files from user's system |
| `files:write` | Write files to user's system |
| `desktops:access` | Access RustDesk connections |

### Permission Checks at Runtime

```javascript
// Check if permission is granted
if (grid.permissions.has('network:fetch')) {
  const data = await grid.network.fetch(url);
}

// Request permission at runtime
const granted = await grid.permissions.request('files:read');
if (granted) {
  const file = await grid.files.open();
}
```

---

## Sharing Extensions

### In-Space Sharing

Extensions can be shared directly within a Grid space:

```javascript
// Share extension with all users in space
grid.extensions.shareWithSpace('com.example.my-extension');

// Share with specific user
grid.extensions.shareWithUser('com.example.my-extension', userId);

// Listen for shared extensions
grid.extensions.on('shared', (extensionInfo, fromUser) => {
  // Show install prompt to user
  grid.ui.showExtensionInstallPrompt(extensionInfo);
});
```

### Export/Import

```javascript
// Export extension as .gridext file
const blob = await grid.extensions.export('com.example.my-extension');
saveAs(blob, 'my-extension.gridext');

// Import from file
const file = await grid.files.open({ accept: '.gridext' });
await grid.extensions.import(file);
```

### Extension Bundle Format

The `.gridext` format is a ZIP archive containing:

```
my-extension.gridext (ZIP)
├── manifest.json
├── index.js
├── entities/
├── ui/
├── assets/
└── signature.json    # Optional: cryptographic signature
```

---

## Development Tools

### Debug Mode

```javascript
// Enable debug logging
grid.debug.enable('my-extension');

// Log with namespace
grid.debug.log('my-extension', 'Entity spawned', entity);

// Performance markers
grid.debug.markStart('my-operation');
// ... do work
grid.debug.markEnd('my-operation');  // Logs duration
```

### Hot Reload

During development, extensions can be hot-reloaded:

```bash
# Watch mode
grid dev --extension ./my-extension

# Extension reloads on file changes
```

### Testing

```javascript
// test/clock.test.js
import { createTestSpace } from 'grid:testing';
import { ClockEntity } from '../entities/clock.js';

describe('ClockEntity', () => {
  let space;
  
  beforeEach(async () => {
    space = await createTestSpace();
    space.registerEntity('clock', ClockEntity);
  });
  
  afterEach(async () => {
    await space.destroy();
  });
  
  it('should spawn with default timezone', async () => {
    const clock = await space.spawn('clock');
    expect(clock.getProperty('timezone')).toBe('UTC');
  });
  
  it('should toggle format on click', async () => {
    const clock = await space.spawn('clock');
    await space.simulateClick(clock);
    expect(clock.getProperty('format')).toBe('12h');
  });
});
```

---

## Example: Complete Extension

Here's a complete example of a "Sticky Notes" extension:

```javascript
// manifest.json
{
  "id": "com.grid.sticky-notes",
  "name": "Sticky Notes",
  "version": "1.0.0",
  "description": "Add colorful sticky notes to your space",
  "entry": "index.js",
  "permissions": [
    "entities:spawn",
    "entities:modify",
    "storage:space"
  ],
  "entities": [
    {
      "type": "sticky-note",
      "name": "Sticky Note",
      "icon": "assets/icon.png",
      "spawnable": true
    }
  ],
  "menu": [
    {
      "label": "Add Sticky Note",
      "action": "spawn:sticky-note",
      "icon": "assets/icon.png",
      "category": "objects"
    }
  ]
}
```

```javascript
// index.js
import { StickyNoteEntity } from './entities/sticky-note.js';

export default {
  async onLoad(grid) {
    grid.entities.register('sticky-note', StickyNoteEntity);
  }
};
```

```javascript
// entities/sticky-note.js
import { Entity } from 'grid:core';

export class StickyNoteEntity extends Entity {
  
  static properties = {
    text: { type: 'string', default: '', sync: true },
    color: { 
      type: 'enum', 
      values: ['yellow', 'pink', 'blue', 'green'],
      default: 'yellow',
      sync: true
    }
  };
  
  static inspector = {
    sections: [
      {
        title: 'Note',
        fields: [
          { key: 'text', type: 'textarea' },
          { key: 'color', type: 'color-picker' }
        ]
      }
    ]
  };
  
  async onCreate() {
    // Create note geometry
    const geometry = new THREE.PlaneGeometry(0.3, 0.3);
    const material = new THREE.MeshStandardMaterial({
      color: this.getColor(),
      side: THREE.DoubleSide
    });
    
    this.mesh = new THREE.Mesh(geometry, material);
    this.object3D.add(this.mesh);
    
    // Create text display
    this.textPanel = this.createSpatialUI({
      width: 0.28,
      height: 0.28,
      offset: { x: 0, y: 0, z: 0.001 }
    });
    
    this.updateDisplay();
  }
  
  onPropertyChange(key, value) {
    if (key === 'color') {
      this.mesh.material.color.set(this.getColor());
    }
    if (key === 'text') {
      this.updateDisplay();
    }
  }
  
  onInteract(event) {
    if (event.type === 'dblclick') {
      this.openEditor();
    }
  }
  
  getColor() {
    const colors = {
      yellow: '#fff740',
      pink: '#ff7eb9',
      blue: '#7afcff',
      green: '#98ff98'
    };
    return colors[this.getProperty('color')];
  }
  
  updateDisplay() {
    this.textPanel.setContent(`
      <div style="
        padding: 10px;
        font-family: 'Comic Sans MS', cursive;
        font-size: 14px;
        word-wrap: break-word;
      ">
        ${this.getProperty('text') || 'Double-click to edit'}
      </div>
    `);
  }
  
  openEditor() {
    this.grid.ui.showModal({
      title: 'Edit Note',
      content: `
        <textarea 
          id="note-text" 
          style="width: 100%; height: 150px;"
        >${this.getProperty('text')}</textarea>
      `,
      buttons: [
        { label: 'Cancel', action: 'cancel' },
        { label: 'Save', action: 'save', primary: true }
      ],
      onAction: (action, modal) => {
        if (action === 'save') {
          const text = modal.querySelector('#note-text').value;
          this.setProperty('text', text);
        }
      }
    });
  }
}
```

---

## API Versioning

The extension API is versioned. Declare the minimum API version in your manifest:

```json
{
  "grid": {
    "minVersion": "1.0.0",
    "maxVersion": "2.x"
  }
}
```

Grid will warn users if an extension may be incompatible with their version.