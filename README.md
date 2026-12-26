# Grid Zero

Grid Zero is a opensource local-first cyberspace shell for the browser and desktop.
Arrange files, 3D models and tools in a space of your own. Write code in
Grid Editor, build interactive objects and invite others to work alongside you.
You can work offline without a hosted account.

**Alpha Release** · Back up important spaces before experimenting.

[First session](#first-session) · [Documentation](docs/README.md) · [Verify downloads](docs/RELEASE_SIGNATURES.md) · [Privacy](PRIVACY.md) · [Roadmap](ROADMAP.md) · [Contributing](CONTRIBUTING.md)

Desktop downloads include a universal macOS build (Apple Silicon and Intel),
Windows installer and portable builds (x64 and 32-bit), and separate Linux
AppImages (x86_64 and ARM64). Intel Mac and 32-bit Windows support is best effort.

## First session

From a fresh checkout, use npm 9 or newer and a supported Node.js release
in the 22.x (22.23.4+), 24.x (24.22.1+) or 26.x (26.12.1+) line.

```sh
npm ci
npm run dev:full
```

Open the local Vite URL printed in the terminal, normally
<http://localhost:5173>. Both processes need to keep running. For a solo trial
with browser storage, append `?standalone=1` to that URL. For a server-backed
session, review **Local discovery** before entering a profile. Press Ctrl+C in
the terminal to stop the development servers.

1. Choose a guest profile for a quick trial. Guests reopen without a password.
2. Press **O** to explore Objects. Try placing a cube and use **Ctrl/Cmd+Z** to undo.
3. Drop a copy of a non-sensitive image into your space. Press **I** for Inventory.
4. Press **Escape → Open Grid Editor** to try the local editor. Press **H** for Help.

Before inviting someone, check [what you share](PRIVACY.md). A profile password
protects your signing key. Space documents and file bytes can remain readable
on disk. [Learn about profiles and backups](docs/PROFILES.md).

## Choose a runtime

| Goal | Run from the checkout |
| --- | --- |
| Desktop with hot reload, browser panels and screen sharing | `npm run electron` |
| Desktop with a built renderer and checkout-local data | `npm run build`, then `npm run mvp` |
| Browser with the Grid server | `npm run dev:full` |
| Phone or tablet on a trusted network | Follow [private mobile access](docs/MOBILE_ACCESS.md) or serve a built client with `npm run serve:remote` |
| Static site and saved HTML | `npm run build:web` generates `dist/` and `dist/grid.html`. See [offline limitations](docs/STANDALONE_WEB_BUILD.md). |

To isolate Electron from an existing installation, set `GRID_USER_DATA_DIR` to
a new absolute directory before launch. To disable the server mesh for a test,
set `GRID_DISABLE_P2P=true`. The two settings control different things.

## Working in Grid

| Default controls | Action |
| --- | --- |
| W/A/S/D and right-drag | Move and look around |
| Space or Page Up / Z or Page Down | Ascend / descend in Fly Mode |
| M / O / I / C | Space Map / Objects / Inventory / Cyberdeck |
| N / H / backquote | Network / Help / Console |
| Ctrl/Cmd+Z / Ctrl/Cmd+Shift+Z | Undo / redo |

Fly Mode keeps forward and backward movement level by default. Enable
**Cyberdeck → Settings → General → Controls → Camera-directed Fly Mode**
to fly where you look in first person. With default bindings, hold **Q/E** to roll and release to
keep the angle. Press **Q + E** together or switch to walking to ease back
to level. **A/D** strafe and **←/→** turn.

Change bindings in **Cyberdeck → Settings → Keybinds**. Try
[Flatland](docs/FLATLAND.md) for a top-down workspace, [touch controls](docs/MOBILE_CONTROLS.md)
on mobile or [WebXR](docs/WEBXR.md) with a compatible headset.

**Create.** Combine objects into reusable [Prefabs](docs/OBJECT_COMPONENTS.md).
Add [physics](docs/PHYSICS.md), [animation](docs/ANIMATION_TIMELINES.md) and
[interactive behaviour](docs/CREATOR_RUNTIME.md). Review [layer permissions](docs/PERMISSIONS.md)
before letting others edit. Share a browser panel or [screen](docs/SCREEN_SHARING.md)
from the desktop app.

**Edit.** Open Grid Editor from Escape, the Cyberdeck or the `editor` console
command. Keep several workspaces open as tabs. Drafts save by themselves in
your profile. **Open Folder…** edits real files on your computer, which change
only when you press Save. Deleted files go to Grid's own [Trash](docs/GRID_EDITOR.md).
Monaco runs locally.
Images, audio, video, PDFs and 3D models have read-only previews where supported.
Opening a draft does not run its code. No VS Code Server is required.

## Build an extension

Start with [Hello Grid](public/modules/hello-grid.js) and the
[current extension API](docs/EXTENSION_API.md#current-runtime-api).
Most modules run unrestricted in the renderer. Review the source and publisher
before installing any module. The [optional sandbox](docs/MODULE_SANDBOX.md)
has a smaller capability-based API. Prefer built-in components for shared
content that should work when a module is missing.

## Project history

I started out building a VTubing app. Somewhere along the way, I ended
up building a desktop you could walk through.

That first project was called **CyberNerd**. I built it in Unity and used
motion capture to animate my avatar. It let you walk around a scene, put
objects wherever you wanted, and interact with them.

In January 2025, I started **PraxisOS**, a browser desktop with a dock,
a file, and an app manager. I wanted to step into that desktop
the way I could step into a scene in CyberNerd. If I was working on a
3D model, I wanted to open a reference image and leave it hanging in
the air right beside the model.

PraxisOS needed a PHP server, and I wanted to be able to take the whole
workspace offline. So I started **Grid** from scratch in JavaScript,
bringing along ideas from both projects in December 2025.

Then after a lot of planning on how modules, UI, networking and 
everything would work the project became open to contributors and users.

In July 2026, Grid became **Grid Zero**.

- [TheCuriousNerd](https://github.com/TheCuriousNerd)

[grid-readme]: https://github.com/TheCuriousNerd/grid/commit/f360f118394a6415c43780cfb328398cb1bcd1eb "GitHub-signed commit f360f118"
[grid-setup]: https://github.com/TheCuriousNerd/grid/commit/919e7e6ad277de02a9fd419ca61e5d004672d032 "GitHub-signed commit 919e7e6a"
[grid-modules]: https://github.com/TheCuriousNerd/grid/commit/13e85c2d374f345a84929ec98028fde584205826 "GitHub-signed commit 13e85c2d"
[grid-design]: https://github.com/TheCuriousNerd/grid/commit/02c642286d407444fd4c6a5ac16279c7f87762c6 "GitHub-signed commit 02c64228"

## Project and support

- Use the bug button to browse [GitHub Issues](https://github.com/TheCuriousNerd/grid/issues), report bugs or suggest features.
  [Report security concerns privately](SECURITY.md).
- Read the [contribution guide](CONTRIBUTING.md), [code of conduct](CODE_OF_CONDUCT.md)
  and [governance model](GOVERNANCE.md).
- See [AGENTS.md](AGENTS.md) for runtime architecture, test commands and build rules.
  Open **Help → About → Third-party notices** for offline credits and see the
  [notice inventory guide](THIRD-PARTY-NOTICES.md).

## License

Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

Contributors retain copyright in their work. See the [license](LICENSE.md)
for this distribution.
The [Grid Zero runtime terms](licensing/TERMS.md)
combine [GPL-3.0-only](licensing/texts/GPL-3.0-only.txt) with
[three additional permissions](licensing/PERMISSIONS.md) for modules,
standalone applications and app stores.

The entire [Player Stats folder](public/modules/player-stats/README.md)
and the [six module starters](licensing/README.md#start-a-module) use
[MIT](licensing/texts/MIT.txt). See the [licensing guide](licensing/README.md)
for documentation and artwork, and [third-party notices](THIRD-PARTY-NOTICES.md)
for dependencies. For older source snapshots, see the
[historical licensing notice](licensing/README.md#earlier-versions-in-git).

## Special Thanks

I want to thank everyone who has supported me, especially [PerpetualHelix](https://github.com/PerpetualHelix) and friends  
while developing Grid Zero and its many prior incarnations.

This project would not be possible without all the support, I look forward to what all of you create!

