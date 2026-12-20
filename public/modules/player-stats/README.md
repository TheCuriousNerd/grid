# Player Stats — bundled external module

A reusable game-mode foundation: health, optional energy/mana, custom numeric
parameters, player display, and owner/admin controls. Available through Module Hub
as an optional bundled external module.

## License

The [Grid Zero license](../../../licensing/TERMS.md) assigns the
[MIT license](../../../licensing/texts/MIT.txt) to this entire folder.
That includes the module, manifest, Stat Training example, tests, development
configuration and documentation. Include the copyright and permission notice
with copies or substantial portions. Grid services imported from outside
this folder keep their own terms.

## Install and use

Open **Cyberdeck → Modules → Browse** and install **Player Stats** from
Grid's bundled modules, alongside AI Dev. It is optional and runs
entirely in the renderer; it does not need a server add-on. Local editing also
works in standalone mode. Multiplayer uses Grid's normal server/mesh connection.

Alternatively, use Grid's console:

```text
mod install /modules/player-stats/index.js
stats
```

The optional dependency example can then be installed separately:

```text
mod install /modules/player-stats/example.js
train
```

`train` is a separate dependent module; it subtracts 10 health from the invoking
owner/admin and reports a refusal for ordinary players. Use the module action in
Cyberdeck → Modules to reopen Player Stats. The panel is private 2D UI, scrollable,
resizable, and keyboard accessible. Expand **Tune definitions**; select an existing
definition to edit, or choose **Add custom stat** to create one. Enable `energy`, rename it to
Mana, or add `mana`. Defaults are Health 0–100 at 100 (enabled while defined), Energy
0–100 at 100 (disabled). All numeric values are finite, bounded to ±1e9 and
clamped to the stat's range. Limits: 32 definitions, 128 retained players/layer.
Reset player resets all its values, including disabled stats.

### Full network test / desktop launch

Use an isolated data directory for network tests. For a built browser
server, choose an available port. The following example uses port 5187.

```sh
npm run build
GRID_DISABLE_P2P=true GRID_PORT=5187 GRID_HTTPS_PORT=5188 \
  GRID_DATA_DIR="$PWD/grid_data/player-stats-test" node scripts/serve-built.mjs
```

This starts a separate Grid server; it does not join the existing LAN mesh.
Open `http://localhost:5187/?serverPort=5187&guest=1`. Use distinct Grid identities
for multiplayer; a guest identity belongs to its server data directory. Two
isolated guest servers can connect through Grid's direct peer connection. Use
Grid's normal layer access and visit workflow. All participants
must install the module. The owner must keep that layer active. Grant Admin in
Grid's layer permissions for editing; Editor is intentionally view-only here.
For LAN multiplayer use Grid's normal explicit networking configuration instead
of treating this isolated local preview as a public server. Never share vaults.

For isolated Electron development:

```sh
GRID_DISABLE_P2P=true GRID_USER_DATA_DIR="$PWD/grid_data/player-stats-electron" npm run electron
```

Electron chooses its backend port; inspect the launched origin before installing.
No macOS application bundle was packaged or replaced. Use the repository's
unsigned packaging script if you later need a separate local `.app` build.

## Custom stat panels (v0.3.0)

Player Stats creates a **Vitals** HUD widget. Choose **Customize panel** from its
right-click menu, or **Customize stat panels** in the main `stats` window. The editor has a
live preview using actual current-layer values. No gameplay values change when
you customize presentation.

- Create up to eight independent panels; choose your own or a retained player.
- Choose stats and their order, with an individual color per stat.
- Use smooth bars, segmented bars, or number cards; stack rows or use two columns.
- Choose glass, solid, or minimal surfaces, background/text colors, width,
  corner radius, bar height, and glass opacity.
- Show/hide labels and values, or display values as percentages.
- The extra player caption is hidden by default. Add an optional subtitle with
  your own text; use `{player}` in the title or subtitle for the selected name.
- Drag panel headers to position them. Grid's widget menu supports layout and
  movement lock. Hiding a panel preserves its configuration; **Show panel** in
  the editor brings it back. **Remove panel** removes that panel's configuration.

Appearance and panel definitions are profile-local module data, separate from
the owner's gameplay ledger. Grid persists each widget's visibility and position.
They survive provider reload, core.ui reload, disable/enable and app restart.
A panel follows the active layer; a selected player absent from that layer shows
an unavailable message rather than another player's data. Disabled/missing stats
are omitted, and remote stale values carry a connection notice. Choose **Add custom stat** in either window to create an enabled stat. Its id
is generated from the label and can be adjusted before creation. Existing stats
are edited through **Tune definitions**; their ids stay fixed. Select an existing
stat there and choose **Delete stat**, then confirm its name to remove that
definition and its values for every player in the current layer. Panels stop
showing the deleted stat immediately. Deletion requires owner/admin authority. New definitions
and label changes update an already-open panel editor immediately. Clearing this module's data resets its panels too.

Downstream modules can use `api.openPanels()` to open the editor. They can also
continue building their own presentation from `getSnapshot()` and the change
event; presentation controls do not grant gameplay mutation authority.

## Visitors, parties, and shared defaults

Only the layer owner and Admins can edit statistics, definitions, panel designs,
or visitor settings. Ordinary visitors have a read-only window showing their own
stats. Members of the same Grid party can also see each other's stats there.
The owner filters each reply before sending it: unrelated visitors never receive
the full retained roster. Admins can see the whole roster.

In Player Stats → **Visitor panels**, an admin can:

- Choose **Use my panels as visitor defaults** to publish their current designs
  for this layer. The first upgrade seeds these defaults from the owner's panels.
  Later design changes are published explicitly using this button.
- Enable **Show panels automatically when visitors enter** (off by default).
  Visitors see the shared designs populated with their own stats. They can hide
  the HUD; polling does not reopen it repeatedly during that visit. With automatic
  display off, **Show my panels** opens it manually.

Shared designs are per layer; personal designs and widget positions stay local.
Entering another owner's layer does not overwrite your personal designs. Shared
panels always target self even if the publishing admin selected another player.
Required Module activation uses Grid's existing consent flow: automatic panel
opening happens only after activation and an authenticated owner response.
This module does not force acceptance or change required-module configuration.

Party visibility requires mutual, fresh signed membership claims with matching
party ID and leader. Each claim needs a one-use owner challenge and expires after
seven seconds without renewal. Leaving a party removes cached peer rows locally
and revokes sharing on the next successful owner query. The protocol protects
normal peers; it cannot prove an uncompromised client or erase data already seen.

All participants need v0.3.0 for this wire protocol; v0.2 clients do not interoperate.

## Downstream dependency contract (API v2)

Declare `dependencies: ['ext.player-stats', ...]`. The loader orders dependencies
but does not auto-download them: install the provider first. Resolve it live on
every use, especially after reloads:

```js
const stats = grid.modules.get('ext.player-stats')?.api;
const snapshot = stats.getSnapshot();
// {version, scope:{owner,layer}|null, available, stale, canManage,
//  revision, definitions, players:{[fullPublicKey]:{name,values:{health,...}}}}
await stats.refresh(); // authorized self/party or admin snapshot; may reject offline/without access
await stats.define('mana', {
  label: 'Mana', min: 0, max: 50, default: 25, enabled: true
});
await stats.set(playerPublicKey, 'health', 80);
await stats.adjust(playerPublicKey, 'health', -10);
await stats.reset(playerPublicKey);
await stats.remove('mana'); // delete definition and all player values in this layer
await stats.configure({autoOpen: true, panels: [/* normalized panel designs */]});
stats.open();
```

Snapshots are detached JSON copies. `getSnapshot()` reads/selects the current
scope, but does not wait for network sync; check `available` and `stale`.
Mutations are promises resolving to an accepted snapshot, or rejecting with a
human-readable reason (permission denied, inactive provider, offline timeout,
conflict, invalid data). Handle rejection; never assume optimistic success.
`define` replaces that definition: existing values clamp to new bounds; changing
a default affects future joins and Reset, not existing values. Disabled optional
stats retain values until explicitly deleted. `health` cannot be disabled.

Listen using the module-owned bus:

```js
grid.modules.on('ext.player-stats:changed', ({reason, snapshot}) => {
  // reason: 'mutation', 'synchronized', or 'reset'; repeated full snapshots are possible.
  // Render from snapshot; this is a local bus notification, not a wire command.
});
```

Scope changes clear cached remote state. A consumer that needs immediate scope
changes should inspect `getSnapshot()` as part of its own space lifecycle; the
change event is not a join/leave or damage/death event. There is no per-module
privileged gameplay grant: downstream mutation executes with the current user's
owner/admin authority. An ordinary player's module cannot directly deal damage.
Future combat needs an owner-run game rules service, not a client-supplied role.
`example.js` demonstrates this deliberate permission behavior.

## Authority, scope, lifecycle, and persistence

- Scope is `(full layer-owner public key, owner-local numeric layer ID)`, not the
  reusable `home` space template id, profile display name, or visiting runtime
  layer id. Plaza is unsupported because it has no signed owner authority.
- Player identity is the full P-256 public key from `core.users`. New keys mean
  new players. Names are bounded presentation hints supplied on first join;
  they are not identity or proof of presence. Every authorized client polling
  the owner registers itself with defaults. Owner registers on entering layer.
- The roster is **retained participants**, not an online-presence list. No
  presence claim, heartbeat expiry or automatic deletion/reset on leave. Returning
  with the same key resumes values. Anyone the owner permits to visit can query
  stats while the owner has that layer active; the module cannot attest that a
  querying trusted client actually rendered/joined the world. All authorized
  readers receive only their own player record and mutually authorized party records;
  admins receive the full retained roster. Definition metadata remains shared.
- Only the active layer's owner writes its ledger. Incoming mutations require
  `core.network` verified signed typed events and owner-side
  `core.permissions.getLevel(signer, layer) >= 3` (Admin=3, Owner=4), plus current
  `canUserVisitLayer`. Remote UI permission hints are not trusted by the owner.
  Local owner authority follows `getLayerContext` plus current user's key.
- Wire type `ext.player-stats:v2` uses targeted signed requests/replies through
  `sendSignedToPublicKey`; nothing broadcasts the ledger to unrelated peers.
  Replies must be signed by the scope owner and correlate to an outstanding
  random request id. Edits consume a 10-second, single-use owner-issued challenge
  and require the exact base revision. Replay/expiry/concurrent edits reject;
  refresh and retry intentionally. No automatic retry of non-idempotent edits.
- Visitors poll an owner-filtered snapshot every 3 seconds; a successful edit returns it
  immediately to the editor. Other clients see it on their next poll. After
  10 seconds without a reply the snapshot is stale; requests time out after 8
  seconds. Reconnect, late join and owner restart recover by correlated full
  query, without a permanent monotonic session revision assumption.
- Owner state is stored as `layer:<id>` in scoped `grid.storage`, owned by
  `ext.player-stats` within the owner's current Grid profile. Writes happen
  before acknowledging accepted edits. A thrown/false scoped-storage failure
  does not commit the staged mutation. This is Grid's synchronous profile-local
  JSON storage contract, **not** a durable server transaction or cross-device
  replication guarantee. It is not part of world saves/exports, layer backups,
  prefab data, or entity/component replication. Back it up separately if needed.
- Module reload/disable/unload/reinstall keeps owner data; the explicit Cyberdeck
  **Clear related data** resets the namespace (all layers); the active owner re-registers at defaults. Reload closes the
  panel; run `stats` to reopen. Disable/unload detaches the foreign network
  listener, rejects pending work and closes panels. An already-sent edit may still arrive; query the owner before retrying after interruption. `ctx` owns timers, style,
  commands, module action, stable window-kind disposer and bus listeners.
  Dependencies are resolved live. `core.network` replacement rebinds the listener.
- Owner leaving/switching layers, going offline, disabling the provider, or a
  visitor losing access stops service. Visitor caches clear on leaving/switching
  and are never promoted to authoritative storage. No leader election, owner
  migration, server-authoritative simulation, regeneration, death semantics,
  rollback, or offline multi-writer merge is claimed.
- Grid external JavaScript is trusted renderer code, not sandboxed. These gates
  protect this module's normal cross-peer protocol; another installed malicious
  module or devtools on the owner's own client can bypass local JavaScript.
  Do not interpret this as competitive anti-cheat or server enforcement.

## Current API coupling and gaps

Verified against this checkout: `src/core/ModuleManager.js`, `ModuleContext.js`,
`docs/HOT_RELOAD.md`, current (not historical) `docs/EXTENSION_API.md`,
`core.network` signing/typed-event routing, `core.permissions`, and
`core.spaces.getLayerContext`. Runtime files import no core source, no Three.js,
and no npm dependencies. They call real live `core.*.api` services. Window
cleanup/focus additionally reads `core.ui.windowManager.windows`, a concrete
implementation coupling because a complete public window lookup API is absent.

There is no implemented shared `grid.storage.space`, authenticated generic
module RPC, owner-hosted background layer service, or module-specific game-role
grant. This external package implements its own small protocol and profile ledger
using existing contracts. A general persisted background multiplayer game service
would need broader design work; no such core refactor was made here. Packaging
as an external module alone establishes no licensing conclusion.

## Validation

```sh
npm run test:player-stats
npm run test:modules
npm run test:windows
npm run test:live-movement
npm run build
```

See `validation/RESULTS.md` for actual runs and UI evidence. Socket tests need
permission to bind local ports. The transport test uses three generated P-256
identities, real Grid server/WebSockets, NetworkManager verification and actual
PermissionManager grants; DOM/rendering and active-layer selection are fixture
stand-ins. It does not replace two-human or cross-machine gameplay testing.
