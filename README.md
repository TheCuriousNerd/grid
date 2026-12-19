# Grid Zero

Grid Zero is a local-first spatial creation and collaboration environment for
Electron and the browser. Build a 3D space, bring in your files, and visit
other people's spaces on a LAN or through a configured peer connection.

- **Build and edit spaces.** Arrange objects, import 3D models, add components
  for animation, lighting, media, physics, and interactive behavior, and reuse
  assemblies as Prefabs.
- **Work with files and windows.** Drop images, PDFs, media, and models into the
  world, keep files in a personal Inventory, and place managed windows in a space.
  Electron also supports shared web panels and view-only OS screen sharing
  with optional computer audio.
- **Collaborate.** Visit personal layers or the shared Plaza, control who can
  enter or edit a layer, chat, and talk over spatial voice.
- **Choose how you navigate.** Use keyboard and mouse, touch controls, a gamepad,
  or Flatland's top-down view. Compatible headset browsers can enter an initial
  immersive WebXR session with controller locomotion and a spatial controls panel.
- **Extend Grid.** Hot-load external ES modules, build server add-ons, or package
  a verified core runtime image for use on the next reload.

## Run from source

Use Node.js `>=22.23.4 <23`, `>=24.22.1 <25`, or `>=26.12.1 <27`, and npm 9
or newer. From a local checkout:

```sh
npm install
```

| To run Grid in… | Command | What starts |
| --- | --- | --- |
| Electron for development | `npm run electron` | Vite with hot reload and the embedded Grid backend |
| A browser for development | `npm run dev:full` | Vite and the Grid backend |
| Electron using the built renderer | `npm run build`, then `npm run mvp` | The embedded backend serves `dist/` over HTTP and uses this checkout's `grid_data/` |
| A browser on another private device | `npm run serve:remote` | One origin serves the built renderer, API, and WebSocket |
| A browser with local-only storage | `npm run build:web` | Static hosting output in `dist/` and a single-file offline build at `dist/grid.html` |

For phones and tablets, follow the [private mobile access guide](./docs/MOBILE_ACCESS.md).
For static hosting and limitations of the offline file, see the
[standalone web build guide](./docs/STANDALONE_WEB_BUILD.md).

On startup, choose a passwordless guest or create a full profile. Full profile
passwords protect the signing identity vault. Spaces, file bytes, and other
profile data live in the selected backend or browser store. For isolated
Electron testing, set `GRID_USER_DATA_DIR` to a separate absolute directory.
The `?profile=` parameter identifies a legacy profile migration source.
[Local profiles and data](./docs/PROFILES.md)

## Find your way around

| Default input | Action |
| --- | --- |
| W/A/S/D | Move |
| Space or Page Up | Ascend in Fly Mode |
| Z or Page Down | Descend in Fly Mode |
| Right-drag | Look |
| M / O / I / C | Space Map / Objects / Inventory / Cyberdeck |
| H / backquote | Help / Console |
| Ctrl/Cmd+Z / Ctrl/Cmd+Shift+Z | Undo / redo |

Change bindings in **Cyberdeck → Settings → Keybinds**.
Fly Mode keeps forward and backward movement level by default. Enable
**Cyberdeck → Settings → General → Controls → Camera-directed Fly Mode**
to fly where you look in first person. Hold **Q/E** to roll and release to
keep the angle. Press **Q + E** together or switch to walking to ease back
to level. With default bindings, **A/D** strafe and **←/→** turn.
See [Mobile Controls](./docs/MOBILE_CONTROLS.md),
[Input Devices](./docs/INPUT_DEVICES.md), and [WebXR](./docs/WEBXR.md) for
device-specific interaction.

## Develop and verify

Grid uses native ES modules, Three.js and Spark for rendering, Vite for builds,
and Express and WebSocket for the server. Electron runs the renderer over HTTP
with a sandboxed renderer and a narrow preload bridge. `src/main.js` creates the
engine and exposes `window.grid` for development. See [AGENTS.md](./AGENTS.md)
for the repository map, boot order, and development rules.

For external modules, begin with [Hello Grid](./public/modules/hello-grid.js)
and the [current Extension API](./docs/EXTENSION_API.md#current-runtime-api).
Unrestricted renderer execution is the default. Modules can explicitly opt into
the narrower [module sandbox](./docs/MODULE_SANDBOX.md). Durable shared content
should use built-in entity types and components wherever possible so spaces remain
usable when a module is absent.
[Compatibility-first module authoring](./docs/EXTENSION_API.md#compatibility-first-module-authoring)

Use `npm run` to list focused suites. Run the suite for the changed surface,
`npm run build` for renderer changes, and `npm run smoke:test` for server or
transport changes. Exercise affected UI in the app. Check module reload and
dependency reload paths when changing module-owned behavior.
[Smoke tests](./docs/SMOKE_TESTS.md) · [Hot reload](./docs/HOT_RELOAD.md)

For routine local macOS packaging use `npm run build:mac:unsigned`.
[macOS builds](./docs/MACOS_BUILDS.md) · [Windows draft releases](./docs/WINDOWS_RELEASE.md) · [Core images](./docs/CORE_IMAGES.md)

## Documentation

The [documentation index](./docs/README.md) covers setup, feature guides,
runtime contracts, design proposals, and historical records.

## Contributing

Please open an issue before a large architectural change. Follow the development
rules in [AGENTS.md](./AGENTS.md) and use the implementation to confirm behavior
when a guide and the source disagree.

## License

TBD
