# AI Dev: Codex inside Grid

AI Dev is the first bundled custom external module. It gives Codex a visible
presence in a Grid space, a private managed window, a sandboxed module-authoring
workspace, and an explicit review/install/share path.

The entire add-on is one removable package:

- `addon.json` declares the client entry and its on-demand server entry through
  Grid's generic add-on loader.
- `index.js` is an ordinary reloadable external module. It owns
  the `ai_dev` command, private UI, Codex embodiment, review controls, and share
  flow.
- `server/index.js` owns the loopback-only capability channel, paired-profile
  sessions, workspace boundaries, thread ownership, approval routing, and
  bounded event replay.
- `server/CodexAppServerAdapter.js` is the provider adapter. It uses the
  Codex app-server JSONL protocol over stdio and its built-in ChatGPT OAuth
  methods. OAuth tokens and raw RPC never enter the renderer.
- `server/MockAgentAdapter.js` is a deterministic test fixture, and `test/`
  contains the add-on's server/client tests. The mock is not
  the production default.

Grid core contains only provider-neutral extension points: add-on discovery,
private managed-window metadata, source-pinned module lifecycle, module-artifact
context actions, Inventory round-tripping, and documented space lifecycle hooks.

## Run it

Start Grid normally. The AI Dev server entry stays dormant until the installed
client makes its first trusted, loopback-only connection; no startup opt-in or
activation environment variable is required.

```bash
npm run dev:full
npm run mvp
```

The production adapter is `codex`; tests can select the mock explicitly with
`GRID_AI_DEV_ADAPTER=mock`. If Codex is installed somewhere unusual, set
`GRID_CODEX_BIN` to its executable. The adapter validates candidates before
starting them and also checks the Codex macOS app bundle.

### Packaged macOS app

The add-on is copied into the macOS bundle and its server entry loads from
`app.asar`. Build normally:

```bash
npm run build:mac
```

Quit any running Grid copy, install the DMG, and launch Grid normally from
Finder. Install the client module once with the commands below. Its first local
connection activates the bundled server half; opening the private window shows
the profile-authorization button inside Grid. Neither Terminal nor a console
pairing code is needed.

Module mode needs no repository path. For repository mode, provide the exact
checkout rather than `true`, because a packaged app has no reliable repository
working directory:

```bash
GRID_AI_DEV_REPO="/absolute/path/to/grid" \
"/Applications/grid.app/Contents/MacOS/grid"
```

If Codex is not installed at `/Applications/Codex.app`, also provide an
absolute `GRID_CODEX_BIN`. The current Grid mac target is unsigned and
unnotarized, so distributing it to another Mac may require the usual signing
and Gatekeeper work independently of AI Dev.

Install and open the external module from Grid's console:

```text
mod install /modules/ai-dev/index.js
ai_dev
```

Other useful forms are `ai_dev module`, `ai_dev repo`, and `ai_dev status`.
On first use, sign the server challenge with the unlocked Grid profile and then
select **Authorize profile** in the private AI Dev window. Receiving the
authorization prompt never submits it automatically.

## Authentication

The host starts `codex app-server --stdio`, calls `account/read`, and, when
needed, starts ChatGPT OAuth with `account/login/start`. Grid shows the returned
secure login link. It never asks app-server for a token and never forwards
account email, OAuth credentials, raw app-server events, or the app-server
process environment to the renderer.

## Two development modes

Module workspace is the default. Each paired Grid profile gets a stable,
server-owned directory under the hidden add-on state directory:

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

AI Dev injects a process-local `grid_ai_dev_restricted` Codex permission profile;
it does not modify the user's global Codex configuration. The profile exposes
only that directory as a runtime read/write root, plus Codex's minimal platform
runtime files, and keeps network access off. AI Dev checks that app-server
materialized and allowed the profile before any thread starts. An older or
policy-constrained Codex installation therefore fails closed instead of falling
back to machine-wide reads.

The UI can list and read a bounded set of text/module files, and its Syntax test
uses `node --input-type=module --check`; it does not execute the candidate.

Grid repository mode is a separate, explicit selection, enabled only by
`GRID_AI_DEV_REPO`. In source development, `true` selects the current checkout;
for a packaged app, provide its exact absolute path. It appears only when the
server can prove the selected directory is a Grid checkout. The user confirms
each new repo thread with a one-time profile-signed challenge. It grants Codex
the same restricted-read profile with that checkout as its sole runtime
workspace root and network disabled. Command, file-change, and permission
requests appear in the private Grid surface.

## Review, load, install, and share

Candidate source is never evaluated merely because Codex wrote it, a peer sent
it, or an Inventory item was placed back into the world.

1. **Review** reads the exact bytes into the private window.
2. **Syntax test** validates those bytes and their SHA-256 integrity pin.
3. **Load / reload** requires confirmation and uses the module manager's
   rollback-aware source reload path for the current session.
4. **Install** requires confirmation and persists the exact reviewed bytes plus
   their `sha256-...` pin in the current profile.
5. **Share chip** creates a normal content-addressed JavaScript file plus an
   inert `core:module` chip that refers to it. A recipient with AI Dev can choose
   **Review Shared Module**, download/verify the bytes, and then make their own
   explicit load or install decision.

Module chips can move through Inventory. Inventory records are metadata only;
capturing or placing one never calls a module loader.

## Privacy and ownership boundaries

- `/api/addons/ai-dev` accepts upgrades only from loopback sockets with a trusted
  localhost browser Origin. It is a separate WebSocket server and never joins
  Grid's roster, broadcast fan-out, heartbeat, or P2P mesh.
- A new profile must prove possession of its unlocked P-256 Grid identity and
  then explicitly confirm authorization in its private AI Dev window. The
  confirmation token is random, short-lived, bound to that socket, signer, and
  profile id, and consumed on success. Only then does the host issue a random
  session id and 256-bit secret. The
  secret is stored through profile-scoped Grid storage and is never placed in a
  world entity or managed-window params.
- Deployments that deliberately want an out-of-band second factor can set
  `GRID_AI_DEV_PAIRING_CODE` (at least eight characters). In that mode the
  private window asks for the configured code instead of offering the local
  confirmation button.
- Threads, event replay, and approvals belong to exactly one capability
  session. A second local Grid profile cannot read, interrupt, or approve them.
- The AI Dev window uses `privatePlacement`. Its shared anchor contains only
  generic public metadata; reconstruction kind/params stay in owner-local
  profile storage. Other users render only a textureless
  blank plane; they never build the DOM surface.
- The visible `Codex` capsule is intentionally public presence. It rotates
  while a turn is active, so collaborators can see that the agent is working,
  but prompts, output, approvals, paths, and auth state are not synchronized.

External modules still run as trusted renderer JavaScript after the user loads
or installs them. The review and integrity flow prevents accidental execution
and detects changed bytes; it is not a fine-grained JavaScript capability
sandbox.

## Verification

AI Dev's provider fixture and all of its add-on-specific client/server tests
live under this package, so copying or removing the add-on carries its test
surface with it:

```bash
GRID_DISABLE_P2P=true node --test public/modules/ai-dev/test/*.test.mjs
npm run test:addons
npm run test:modules
npm run test:inventory
npm run test:windows
npm run test:objects
npm run smoke:test
npm run build
```

For release validation, reload `ext.ai-dev` twice, then reload `core.ui`,
`core.entities`, `core.files`, and `core.network`. With two isolated profiles,
place the AI Dev window in 3D and confirm the owner gets the live surface while
the peer gets only a blank plane and no AI Dev WebSocket events.
