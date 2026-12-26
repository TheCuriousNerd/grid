# Grid Zero documentation

Start with the [project README](../README.md) to run Grid from source or
[AGENTS.md](../AGENTS.md) to find implementation entry points and development rules.

See the [privacy guide](../PRIVACY.md), [security reporting process](../SECURITY.md)
and [roadmap](../ROADMAP.md) before sharing a project or planning an integration.

## Setup and operation

- [Local profiles and data](./PROFILES.md) covers guests, vaults, backups, and migration.
- [Private mobile access](./MOBILE_ACCESS.md) covers HTTPS on a LAN or tailnet.
- [Grid Editor and Trash](./GRID_EDITOR.md) covers workspaces, folder access, and restoring deleted items.
- [Standalone web build](./STANDALONE_WEB_BUILD.md) covers static hosting, offline use, and browser-local storage.
- [PDF fonts](./PDF_FONTS.md) describes the shipped fonts, their source and offline limits.
- [Public peer connections](./PUBLIC_PEERS.md) covers configured server-to-server connections over TLS.
- [Operating-system permissions](./SYSTEM_PERMISSIONS.md) covers macOS permissions and System Settings.
- [Console commands](./CONSOLE_COMMANDS.md) covers in-app diagnostics and command registration.
- [macOS builds](./MACOS_BUILDS.md), [Windows draft releases](./WINDOWS_RELEASE.md), and [Core Images](./CORE_IMAGES.md) cover packaging and updating.

## Features and runtime guides

| Topic | Guides |
| --- | --- |
| Input and navigation | [Input devices](./INPUT_DEVICES.md), [Mobile controls](./MOBILE_CONTROLS.md), [Flatland](./FLATLAND.md), [WebXR](./WEBXR.md), [Pointer tools](./POINTER_TOOLS.md) |
| World authoring | [Objects and components](./OBJECT_COMPONENTS.md), [Physics](./PHYSICS.md), [Navigation and AI](./NAVIGATION_AI.md), [Cameras and timelines](./ANIMATION_TIMELINES.md), [Model Graph](./MODEL_GRAPH.md) (in progress), [Layer and Prefab history](./LAYER_SOURCE_CONTROL.md) |
| Presentation | [Audio, rendering, and world UI](./AUDIO_RENDERING_WORLD_UI.md), [VFX and shaders](./VFX_AND_SHADERS.md), [Widgets](./WIDGET_SYSTEM.md), [Icons](./ICONS.md) |
| Profiles and avatars | [Identity discs](./IDENTITY_DISCS.md), [VRM avatars](./VRM_AVATARS.md) |
| Shared surfaces and output | [Shared browser](./SHARED_BROWSER.md), [Screen sharing](./SCREEN_SHARING.md), [Broadcast](./BROADCAST.md) |
| Extending Grid | [Hot reload](./HOT_RELOAD.md), [Current Extension API](./EXTENSION_API.md#current-runtime-api), [Optional module sandbox](./MODULE_SANDBOX.md), [Module registry format](./module-registry/README.md) |
| Authored behavior | [Creator Runtime](./CREATOR_RUNTIME.md), [Runtime replication](./RUNTIME_REPLICATION.md) |
| Access and feedback | [Current layer and object permissions](./PERMISSIONS.md#current-layer-and-object-permission-runtime), [GitHub Issues and feedback](./FEEDBACK.md) |
| Verification | [Smoke tests](./SMOKE_TESTS.md), [Flatland depth checks](./testing/FLATLAND_DEPTH.md) |

## Designs and project history

- [Module System](./MODULE_SYSTEM.md), [Permissions](./PERMISSIONS.md), and
  [Extension API](./EXTENSION_API.md) mix implemented behavior with earlier
  designs. Start with their current-runtime sections when writing code.
- [Module Interface](./MODULE_INTERFACE.md) proposes a versioned module API.
  Its inventory describes the checkout at the time of the proposal. Use the current Extension API above for working examples.
- [Component Power Roadmap](./COMPONENT_ROADMAP.md) records the July audit and
  tier-by-tier work. Use the feature guides above for current behavior.
- [MVP Task List](./MVP_TASK_LIST.md) records the original milestones. See the [roadmap](../ROADMAP.md) for current priorities.
