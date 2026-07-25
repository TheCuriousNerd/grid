# AI Dev: DEV inside Grid

AI Dev is a self-contained external add-on that gives Codex a visible presence,
a clean private conversation, and an explicit workspace handoff inside Grid.
DEV can also inspect the active space, move its capsule, create primitives,
transform or rename objects, and use interactions that already exist on an
object.

The whole feature lives in this removable folder:

- `addon.json` declares the client and on-demand server entries.
- `index.js` is the reloadable external module. It owns the conversation,
  Codex presence, and the narrowly allowlisted Grid action executor.
- `server/index.js` owns the loopback-only capability channel, paired-profile
  sessions, thread ownership, approval routing, and bounded event replay.
- `server/CodexAppServerAdapter.js` talks to `codex app-server --stdio`.
  OAuth tokens and raw app-server RPC never enter the renderer.
- `server/MockAgentAdapter.js` and `test/` are the add-on's deterministic test
  fixture and complete add-on-specific test surface.

The few core changes are provider-neutral module APIs: generic lazy server
add-ons, managed-window privacy, and permission-aware active-world actions.

## Use it

Start Grid normally. The server half remains dormant until the client module
makes its first trusted loopback connection.

```bash
npm run dev:full
# or the Electron build
npm run mvp
```

Install DEV once from Grid's console (backquote):

```text
mod install /modules/ai-dev/index.js
```

The Codex capsule appears in the active space. Right-click it and choose
**Open DEV window**. The console command `ai_dev` remains a keyboard-friendly
shortcut; other forms are `ai_dev sandbox`, `ai_dev repo`, and `ai_dev status`.

On first use, select **Authorize profile** in the Codex window. If Codex is not
already signed in, use **Sign in** and finish the returned ChatGPT OAuth flow.
Then type normally. Enter sends; Shift+Enter adds a line. Transport events such
as turn start/completion are not shown as messages. Commands and file activity
stay in an optional collapsed Activity row.

Drop files from the space, Inventory, or your computer anywhere on the DEV
window, or use **+ File** beside the composer for computer files. Grid reads
internal drops with copy semantics, so the source entity or Inventory item
stays in place, then copies each bounded attachment into the paired profile's
private AI Dev workspace. Source/doc files are passed to Codex as workspace
mentions and images use the app-server's local-image input; raw local paths
never enter the renderer or shared world state.

Examples of things you can ask:

- “Look around this space and tell me what you see.”
- “Move over beside the blue cube.”
- “Create a small green sphere in front of you and call it Beacon.”
- “Move Beacon two meters up and make it twice as large.”
- “Use the interaction on the control panel.”
- “Build and test a self-contained Grid module for a clock.”

DEV receives only a sanitized active-space view. It cannot use this bridge to
run arbitrary renderer code, read private window contents, inspect inactive
layers, access file bytes, or call arbitrary Grid methods.

## Conversation options

The main surface is intentionally just the thread. **Options** contains the
less-frequent controls:

- **Workspace** selects the isolated sandbox or the Grid repository.
- **Model** and **Reasoning** choose supported Codex settings.
- **Safety limits** controls approval wait time, optional turn time, world
  actions per turn, files per turn, and per-file size. Values are profile-local
  preferences and remain bounded by server hard ceilings.
- **Close current thread** deletes that saved AI Dev Codex thread.

Approval requests now open a blocking card over the DEV conversation and also
remain in the transcript. **Review later** dismisses only the popup; the request
stays visible until it is answered or expires.

## Durable conversations and reset

AI Dev starts non-ephemeral Codex threads and stores a bounded per-profile
thread index and transcript replay under `.addons/ai-dev/threads.json`. On a
Grid/server restart it resumes each thread by Codex thread id with the same
restricted permission profile and current workspace roots. Reloading,
unloading, uninstalling, or reinstalling `ext.ai-dev` does not delete this
state or the profile's private workspace.

To return AI Dev to factory settings for the active Grid profile, open
Cyberdeck → Modules, right-click `ext.ai-dev`, and choose **Clear related
data**. After confirmation, Grid deletes that profile's saved Codex threads,
private AI Dev workspace, pending attachments, pairing authorization,
capability session, and saved safety limits while keeping the module installed.
Other Grid profiles and other modules are not affected.

## Workspace review and files

The top-level **Chat** and **Workspace** tabs keep development output separate
from the conversation. Workspace lists the bounded files in the paired
profile's private sandbox in an IDE-style file list. Search matches names,
paths, types, and workspace categories; sort controls cover name, modified
date, size, and type. Rows show the containing path, file type, modified date,
size, category, and local cache state. Selecting a file loads a preview and
caches its exact bytes locally; binary files remain downloadable and placeable
even when they do not have a text preview.

Right-click a row (or use its actions button) to preview, review JavaScript
module source, download, place the file in the space, copy its relative
workspace path, delete it, or reset the whole workspace. The keyboard
context-menu key and Shift+F10 expose the same actions.

Each selected bounded file can be:

- downloaded with its workspace filename;
- placed in front of the camera as a normal `core:file` entity through
  `core.files`, with undo and redo;
- dragged into the space after its preview has finished loading;
- deleted from the sandbox with **Delete**, after a confirmation.

JavaScript modules use a deliberately explicit execution sequence:

1. **Review** freezes the selected source and reads its exported non-core
   manifest id.
2. **Syntax test** parses that exact source without evaluating it and rejects a
   workspace file that changed after review.
3. **Load for session** executes the verified hash until Grid closes, or
   **Load & install** persists the exact reviewed source and integrity pin.

Nothing in the file list, preview, download, or drag path evaluates JavaScript.
Both load actions also retain an inert, content-addressed copy of the reviewed
source. A module chip placed from Cyberdeck can expose that copy as a readable
file, and installed/session modules can export it without re-evaluating code.
The same Workspace review surface opens when a world module chip emits the
provider-neutral `module-artifact:review-requested` action.

The sandbox is the default. Each paired profile gets a stable server-owned
directory under:

```text
.addons/ai-dev/workspaces/<profile-key-hash>/
├── AGENTS.md
├── README.md
├── module.js
└── references/
    ├── hello-grid.js
    ├── MODULE_SYSTEM.md
    └── HOT_RELOAD.md
```

### Cleaning up the workspace

Both removal paths are confirmed in the renderer, resolve the target through
the same no-symlink sandbox walk the review path uses, and are not undoable.

- **Delete** removes one selected file, from the actions row or the row's
  context menu. The containing directory stays in place, and a deleted import
  also leaves the pending-attachment tray. `AGENTS.md` and `README.md` are
  rejected: the server rewrites their managed guidance block on every workspace
  request, so a piecemeal delete could not stick. Reset rebuilds them instead.
- **Reset**, beside the file-list refresh control, deletes every file and
  directory in the private workspace and restores exactly the scaffold above,
  including a fresh starter `module.js` and the bundled references. It also
  clears unsent attachment copies and any frozen review of a workspace file. A
  planted symbolic link is unlinked in place, never followed. The server
  refuses to reset while a Codex turn is running or starting, so stop the turn
  first; the window also holds Reset back while a dropped file is still being
  read or uploaded, since that copy would land in the rebuilt sandbox.

The injected `grid_ai_dev_restricted` permission profile exposes only that
directory as a read/write workspace, plus Codex's minimal runtime files, with
network access disabled. It does not alter the user's global Codex config. If
the installed Codex cannot enforce this profile, AI Dev fails closed.

Repository mode is available only when `GRID_AI_DEV_REPO` identifies a real
Grid checkout. Each repository thread requires a fresh profile-signed
confirmation and still runs with network disabled:

```bash
GRID_AI_DEV_REPO="/absolute/path/to/grid" npm run mvp
```

## In-space actions

The adapter registers fixed Codex dynamic tools at thread start:

- `grid_observe_space`
- `grid_move_self`
- `grid_spawn_primitive`
- `grid_transform_entity`
- `grid_rename_entity`
- `grid_interact_entity`

Tool calls return to the exact Grid window that starts the current turn; they
are never broadcast to every tab or player. The client verifies that the active
Grid public key still owns the capability session, validates and bounds every
argument, then uses generic `core.ui` actions. Those actions enforce active
layer membership and normal Grid permissions and reuse undo, persistence, and
visitor-authority flows. A turn has a bounded action count and outstanding calls
fail on timeout, interruption, disconnect, thread close, or add-on shutdown.

## Window privacy

Window-placement privacy is a Grid feature, not an AI-specific panel. Every
managed desktop window has a privacy button in its title bar. AI Dev starts
private by default, but the same control works on other windows:

- Public placement shares the registered window kind and serializable params.
- Private placement shares only a generic blank anchor; reconstruction details
  remain in the owner's profile-scoped local storage.
- Privacy cannot change while the window is placed. Retract it to the desktop,
  toggle privacy, and place it again.

Private placement protects the live DOM surface from peers; it is not encrypted
at-rest secret storage. The visible DEV capsule is intentionally public
presence and rotates while Codex is working.

## Packaged macOS app

The add-on and its tests/assets are copied into the macOS package. Build with:

```bash
npm run build:mac
```

Quit any running copy before installing the DMG. The packaged app locates Codex
at `/Applications/Codex.app/Contents/Resources/codex`; set `GRID_CODEX_BIN` to
an absolute executable path if it is installed elsewhere. The current macOS
target is unsigned and unnotarized, so normal Gatekeeper/signing constraints
remain separate from AI Dev.

## Security boundaries

- `/api/addons/ai-dev` accepts only loopback upgrades from a trusted localhost
  browser Origin and never joins Grid's roster, P2P mesh, or broadcast fan-out.
- A profile proves possession of its unlocked P-256 identity and then requires
  an explicit, socket-bound local authorization confirmation.
- The random session secret is stored through profile-scoped Grid storage and
  is never placed in world data or window params.
- Threads, replay, approvals, and Grid actions belong to one capability
  session. Another profile cannot read, approve, interrupt, or execute them.
- Command, file-change, and permission escalation still require the existing
  approval flow. Sandbox mode cannot expand filesystem or network authority.

External JavaScript modules remain trusted renderer code after a user installs
them. The Codex sandbox and world-action allowlist do not turn installed module
JavaScript into a fine-grained capability sandbox.

## Verification

The add-on-specific tests stay with the add-on:

```bash
GRID_DISABLE_P2P=true node --test public/modules/ai-dev/test/*.test.mjs
npm run test:addons
npm run test:modules
npm run test:windows
npm run test:objects
npm run test:spaces
npm run smoke:test
npm run build
```

For release validation, reload `ext.ai-dev` twice and reload `core.ui`,
`core.entities`, `core.components`, `core.spaces`, and `core.network`. Exercise conversation
formatting, an observe/create/transform/interact sequence, undo/redo,
persistence, and two-profile privacy. In Electron, confirm the same flow on the
packaged HTTP path.
