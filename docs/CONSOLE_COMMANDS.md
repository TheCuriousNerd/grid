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
| `mod ...` (`module`, `modules`) | List, install, uninstall, load, unload, reload, enable, or disable runtime modules. `mod ls` aliases `mod list`; `mod remove` aliases `mod uninstall`. |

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
- `net diagnostics` and `net retry`
- `net discoverable on|off`
- `net disconnect <user> --yes`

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
