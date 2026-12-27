# Console Commands

Press the backquote key (`` ` ``) to open Grid's managed developer console. Type `help` to
list registered commands or `help <command>` for usage, aliases, and examples.
Command names are case-insensitive, quoted arguments are supported, and Tab
completes top-level command names.

The in-app **Help → Console Command Reference** shows every currently registered
command with a filter, usage, aliases, and examples. It updates as modules load
or unload. **Help → Broadcast & Display Capture** explains the camera output.

## Filtering output

**Filters** in the console's title row control what each tab captures and
shows. Each tab keeps its own selection. Messages unchecked in every tab are
dropped before formatting or storage in Grid's console; the browser's native
console still receives them. Enable a type before reproducing an issue.

- The **Log types** section toggles `log`, `info`, `debug`, `warn`, and `error`.
  **All** / **None** apply to those five rows only.
- **Command output** is a separate switch. It covers the command you type and
  everything that command prints — including anything it logs while awaiting.
  While it is on, that output stays visible even with every log type hidden, so
  **None** leaves a clean command transcript behind. Switch it off and command
  output is filtered by its own log type like any other line.

Retention keeps the newest 500 matching entries for each tab, storing shared
entries once. A noisy tab cannot evict a commands-only tab's transcript. Changing
filters, closing tabs, or clearing output releases entries no remaining tab
needs. Enabling a type later does not recover discarded messages. Search only
narrows the display and does not change capture or retention. Tab selections
and retained output survive module reloads.

Command output is drawn with an accent gutter, and its informational badges
(`LOG`, `INFO`, `DEBUG`) are dropped so multi-line replies such as `help` read
as a block; `WARN` and `ERROR` badges are kept, because severity still matters
inside command output.

Attribution follows the command for as long as it runs, including across an
`await`. That is what keeps the result of a slow `mod install` or `update apply`
in the transcript, and it also picks up module output the command caused. The
trade is that unrelated log traffic arriving during a long await is attributed
too; because the command filter only ever *adds* visibility, such a line is
still shown by its own log type and never disappears.

## Built-in commands

| Command | Purpose |
|---|---|
| `help [command]` (`?`) | List commands or show detailed help. |
| `clear` (`cls`) | Clear the active console tab. |
| `echo [text...]` | Print text to the console. |
| `reload` (`refresh`) | Reload the full page. |
| `uptime` | Report this runtime's elapsed time. |
| `status` (`sysinfo`) | Summarize the current runtime and loaded services. |
| `memory` (`mem`) | Report available memory/resource counters; unsupported metrics remain unavailable. |
| `errors [1-100\|summary]` (`error`) | Inspect bounded retained errors or their summary. |
| `perf [status\|render\|physics\|components\|nav\|audio]` (`performance`) | Inspect live subsystem performance counters. |
| `doctor [--verbose]` (`health`) | Run read-only runtime health checks. |
| `mod ...` (`module`, `modules`) | Manage runtime modules — see [Modules](#modules) below. `mod ls` aliases `mod list`; `mod remove` aliases `mod uninstall`. |

Diagnostics read the currently loaded services; they do not repair state or
enable a missing subsystem. Keep output bounded and sanitized, and distinguish
an unavailable measurement from a measured zero.

## Modules

`mod` (aliases `module`, `modules`) supports:

- `mod list`, `mod install <url>`, and `mod uninstall <id>`
- `mod load <url>`, `mod unload <id>`, and `mod reload <id>`
- `mod enable <id>` and `mod disable <id>`
- `mod scan <id>`
- `mod order`, `mod sort`, and `mod safemode`

`mod disable` persists: the id is recorded under the `disabledModules` storage
key and the module is skipped at the next launch (a disabled external is never
evaluated; a disabled core module loads, then pauses after startup). Essential
core modules (`core.storage`, `core.crypto`, `core.console`, `core.users`,
`core.input`, `core.scene`, `core.ui`) cannot be disabled persistently, so
`mod disable` falls back to pausing them until restart. `mod enable` clears the
persisted flag and also loads an installed module whose boot load was skipped.

`mod scan` runs the advisory risk scan without evaluating any module code: a
pinned source install scans its stored bytes, and a URL install (or a module
loaded from a URL) fetches the current text — the same content the next launch
would run. Findings print severity-first (`high` / `caution` / `info`) with
line numbers. Install, load, reload, enable, and boot already run the same
scan before evaluating and log its summary; findings never block a load.

`mod order` prints the persisted external load order with warnings for
orderings that will misbehave at the next launch; `mod sort` applies a stable
dependency-aware auto-sort. Both affect the next launch, not the running
session. `mod safemode` persists a core-only state first (every installed
external flagged disabled), then unloads external modules and re-enables any
paused core modules — the next boot comes up core-only even if the page dies
mid-way.

## Navigation and discovery

| Command | Purpose |
|---|---|
| `goto <entity-id\|name>` (`go`, `teleport`) | Move the local camera near an active, visible entity and face it. |
| `goto user <name\|public-key>` | Move the local camera near a colocated user's avatar. It never moves the remote user. |
| `goto <x> <y> <z>` / `tp <x> <y> <z>` | Move the local camera to exact finite world coordinates. |
| `where` | Print camera coordinates and the current space/layer context. |
| `who [query]` | List the local and known remote users, identities, availability, and colocation. |
| `me` | Print the local identity and presence status. |

Target resolution consistently prefers a complete ID or public key, then an
exact case-insensitive display name, then a unique name or ID prefix. Ambiguous
queries list the candidates instead of choosing one silently. A user who is not
colocated cannot be a `goto user` target; use `space visit` to enter their layer.

## Entities

| Command | Purpose |
|---|---|
| `spawn [type]` / `spawn <type> <x> <y> <z>` | Spawn a registered type through the permission-aware, undoable world action path. With no arguments, the type defaults to `cube`. |
| `entity types` | List registered entity types. |
| `entity list [query]` | List entities by name, ID, type, owner, or tag. |
| `entity info <id\|name>` | Print an entity's type, transform, visibility, layer status, owner, and tags. |
| `entity counts` | Count live entities by type. |
| `unpack [objectId] [--preview] [--depth N]` | Replace an object holding a Model component with the graph of objects that model describes. Acts on the current selection when no ID is given. `--preview` reports the object count and warnings without changing anything; `--depth N` promotes only N levels and keeps the rest inside the deepest objects. See [Model Graph](./MODEL_GRAPH.md). |
| `physics lab` / `physics lab list` | List the Physics Lab edge-case scenarios. |
| `physics lab run [id\|all]` | Run scenarios headlessly against the live solver build and print each measured check against its expectation. Read-only. |
| `physics lab spawn <id\|all> [x z]` | Place scenarios as ordinary objects with physics components, labels, and Reset/Go pads, at the given ground position or six meters ahead of the camera. See [Spatial Queries and Physics](./PHYSICS.md#physics-lab). |
| `physics lab clear [id\|all]` | Remove placed Physics Lab objects (all, or one scenario's) from the active layer as one undo step. |

`entities` is an alias for the entire `entity` command family.

`unpack` and `physics lab spawn` are the console commands that create many
objects at once. Both go through the same permission-aware, atomic,
single-undo-entry path as Prefab placement; `unpack` refuses rather than
partially building when a model would exceed the 256-object limit, and
`physics lab spawn` places at exact scale because its joints are calibrated in
meters. `physics lab clear` removes only objects carrying Physics Lab data, through
the same permission-checked, single-undo world path.

The console intentionally does not expose raw delete, move, rename, or clone
operations. Those mutations must remain permission-checked, undoable,
persisted, and synchronized through world interactions.

## Spaces and layers

| Command | Purpose |
|---|---|
| `space status\|list` | Inspect the current context or registered spaces. |
| `space plaza` | Enter the public Plaza. |
| `space home [layer]` | Return to one of the local user's personal layers. |
| `space visit <user> [layer]` | Request entry to another user's layer. |
| `layer list` | List personal layers and their load state. |
| `layer switch <id>` | Switch to a personal layer. |
| `layer create [name]` | Create a personal layer. |
| `layer rename <id> <name>` | Rename a personal layer. |
| `layer history [id]` | List a layer's recent commits, newest first. |
| `layer commit [id] [message]` | Record the layer's current state as a commit. |
| `layer diff [id] <commit> [base\|--live]` | Show what a commit changed, or what applying it would change. |
| `layer branch [id] [name] [from\|--delete]` | List, create, or delete branches. |
| `layer checkout <id> <branch\|commit> [--force]` | Move a layer to a branch tip or a commit. |
| `layer fork [id] [commit] [--name <name>]` | Copy a layer, a commit of one, or a visited layer into a new layer. |
| `layer package [id] [base]` | Build a signed portable history package. |
| `layer incoming` | List imported history waiting for review. |
| `layer merge <id> <commit> [--ours\|--theirs] [--unrelated]` | Three-way merge a commit or proposal into a layer. `--unrelated` allows one that has nothing in common with it. |
| `layer clear <id> --yes` | Remove a layer's objects and persisted snapshot. |
| `layer delete <id> --yes` | Permanently delete a non-active personal layer. |
| `layer apply <id> <commit> <objectId...> --yes` | Apply only the named objects from a commit. |
| `layer revert <id> <commit> --yes` | Replace the active layer with a commit; history moves forward. |

`spaces` and `layers` alias the entire `space` and `layer` command families,
respectively.

## Windows and sharing

| Command | Purpose |
|---|---|
| `browse [panel\|window\|shared] [url]` | Open a private browser panel, external browser window, or owner-authoritative shared browser. |
| `share [window\|screen]` | Explicitly choose an OS source for a placeable Screen Share. Remote viewers are view-only. |
| `screen-share` / `window-share` | Open Screen Share directly in display-only or application-window-only mode. |
| `windows [list\|summary\|info <id\|title>]` | Inspect managed windows without changing placement, focus, or privacy. |

Screen Share is available only in the Electron app. Its public world anchor
contains opaque share identity only; OS source IDs and titles stay local.
Future remote desktop support is planned around a generic core controller with
external modules extending its provider support.
See [Screen Sharing](./SCREEN_SHARING.md).

## Network

`net` (alias `network`) supports:

- `net status`, `net peers`, and `net recent`
- `net ping <user>` and `net quality [user]`
- `net diagnostics`, `net traffic`, `net clock`, and `net retry`
- `net discoverable on|off`
- `net disconnect <user> --yes`

## Maintenance

| Command | Purpose |
|---|---|
| `legacy scan` | Detect which deprecated data formats this install still carries. |
| `legacy list` | Describe every registered legacy surface and what retiring it unlocks. |
| `legacy migrate <id\|all>` | Run the safe unattended migrations. Report-only entries (for example a plaintext identity, which needs a password at the profile gate) are listed, never forced. |
| `update` / `update status` | Show the install's version, channel, checkout state, and last check results. |
| `update check` | Check the active channel: fetch the upstream branch and list new commits, or compare against the newest GitHub release. |
| `update apply` | Commits channel: fast-forward the checkout, reinstall dependencies when they changed, and rebuild the renderer bundle when its sources changed (refuses a dirty tree or diverged history). Releases channel: download and install the new packaged build, or open the release page when the build cannot replace itself. |
| `update restart` | Relaunch the desktop app (or reload the page) to finish an applied update. |
| `update auto on\|off` | Toggle the periodic background update check. |
| `update channel auto\|commits\|releases` | Choose the update channel. Auto follows commits on a git checkout and releases on a packaged build. |
| `update core status\|list` | Inspect running/configured core state and installed images. |
| `update core latest` | Download and verify the latest core image; does not activate it. |
| `update core install <github-url>` | Download and verify an allowed GitHub image URL; does not activate it. |
| `update core activate <image-id>` | Select an installed image for the next boot. |
| `update core bundled` | Select the bundled recovery core. |
| `update core dev on\|off` | Change host-only Developer Mode for unsigned images. |
| `update core reload` | Reload this renderer to boot the selected core without relaunching the Electron window/server. |

Core image installation, selection, reload, and successful boot confirmation are
separate outcomes. The clean reload refuses immersive XR and uses a bounded,
one-shot, profile/URL-bound desktop handoff. It restores supported window
presentation and ordinary browser tabs, not live guests, incognito/sign-in
flows, unsaved forms, or privileges. Safe boot skips restoration. Use
`update restart` for shell/backend updates: a core image cannot update those
layers. See [Core Images](./CORE_IMAGES.md).

`legacy migrate all` runs safe migrations sequentially and re-detects before
writing. Model up-axis review is report-only: use Cyberdeck → Data → Legacy →
Review Models and choose orientation explicitly.

Module-owned read-only diagnostics also include `storage [status|blobs|missing]`
for blob/reference state and `voice [status|peers|devices]` for voice runtime
state. They do not delete/revalidate files or start capture.

The backend performs the privileged commit-channel steps behind loopback-only
routes, so only this machine's own renderer can trigger them. Replacing a
packaged build is the Electron main process's authority (electron-updater);
the portable Windows build and unsigned macOS builds cannot self-replace and
fall back to the release download page.

## Extension commands

Modules should register commands with ownership and help metadata so console
reloads preserve them and module unloads clean them up:

```js
ctx.use(consoleApi.registerCommand('example', callback, 'Describe the action', {
    owner: grid.moduleId,
    aliases: ['ex'],
    usage: 'example <target>',
    examples: ['example "Project Board"'],
    category: 'Extensions'
}));
```

Resolve other modules live inside callbacks rather than caching their APIs;
dependencies can hot-swap while the command remains registered.
