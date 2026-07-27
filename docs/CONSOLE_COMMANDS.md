# Console Commands

Press the backquote key (`` ` ``) to open Grid's managed developer console. Type `help` to
list registered commands or `help <command>` for usage, aliases, and examples.
Command names are case-insensitive, quoted arguments are supported, and Tab
completes top-level command names.

## Built-in commands

| Command | Purpose |
|---|---|
| `help [command]` (`?`) | List commands or show detailed help. |
| `clear` (`cls`) | Clear the active console tab. |
| `echo [text...]` | Print text to the console. |
| `reload` (`refresh`) | Reload the full page. |
| `mod ...` (`module`, `modules`) | Manage runtime modules — see [Modules](#modules) below. `mod ls` aliases `mod list`; `mod remove` aliases `mod uninstall`. |

## Modules

`mod` (aliases `module`, `modules`) supports:

- `mod list`, `mod install <url>`, and `mod uninstall <id>`
- `mod load <url>`, `mod unload <id>`, and `mod reload <id>`
- `mod enable <id>` and `mod disable <id>`
- `mod order`, `mod sort`, and `mod safemode`

`mod disable` persists: the id is recorded under the `disabledModules` storage
key and the module is skipped at the next launch (a disabled external is never
evaluated; a disabled core module loads, then pauses after startup). Essential
core modules (`core.storage`, `core.crypto`, `core.console`, `core.users`,
`core.input`, `core.scene`, `core.ui`) cannot be disabled persistently, so
`mod disable` falls back to pausing them until restart. `mod enable` clears the
persisted flag and also loads an installed module whose boot load was skipped.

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

`entities` is an alias for the entire `entity` command family.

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
| `layer clear <id> --yes` | Remove a layer's objects and persisted snapshot. |
| `layer delete <id> --yes` | Permanently delete a non-active personal layer. |

`spaces` and `layers` alias the entire `space` and `layer` command families,
respectively.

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
| `update` / `update status` | Show the checkout's branch, commit, and last check result. |
| `update check` | Fetch the upstream branch and list new commits. |
| `update apply` | Fast-forward the checkout, reinstall dependencies when they changed, and rebuild the renderer bundle when its sources changed. Refuses a dirty tree or diverged history. |
| `update restart` | Relaunch the desktop app (or reload the page) to finish an applied update. |
| `update auto on\|off` | Toggle the periodic background update check. |

`update` only works when Grid runs from a git checkout; packaged builds report
the self-update as unavailable. The backend performs the privileged steps
behind loopback-only routes, so only this machine's own renderer can trigger
them.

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
