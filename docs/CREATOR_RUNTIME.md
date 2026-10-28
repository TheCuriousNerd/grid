# Creator Runtime ABI v1

Grid's Creator Runtime executes untrusted JavaScript and visual behavior graphs
in dedicated Web Workers. It is a bounded component-runtime substrate, not a
general browser or Node.js environment. Creator code never receives the engine,
Three.js objects, DOM objects, filesystem references, credentials, module
facades, or ambient network clients.

The `behavior` component supports exactly one execution frontend at a time:

- a trusted native `behaviorType` registered by an installed module;
- a content-addressed JavaScript `scriptAsset`; or
- a serialized `visualGraph` with `version: 1`.

JavaScript and graphs share the same ABI, grants, quotas, diagnostics, storage,
transaction boundary, query services, and lifecycle. TypeScript must be
compiled to JavaScript before it is uploaded.

## Isolation and identity

Every creator attachment owns one dedicated Worker. The renderer creates that
Worker from Grid's trusted host wrapper and transfers the verified script text
or validated graph as data. The asset SHA-256, or a canonical graph fingerprint,
is the runtime identity. Authored configuration pins `runtimeVersion: 1`; a
different version remains visible but does not execute.

The Worker wrapper captures the single protocol bridge and then removes ambient
network, nested-worker, persistence, scheduling, wall-clock, entropy, raw event,
and `postMessage` capabilities from both the Worker global and its prototype
chain before creator source is evaluated. Dynamic `import()`, `eval`, and
function-constructor code generation are rejected or removed so source cannot
reacquire a hidden browser capability. Browser DOM and Electron/Node APIs are
absent from a dedicated renderer Worker. Host messages are schema checked, size
bounded, and cloned in both directions. Unknown protocol messages are ignored.

This boundary does not claim an engine-level heap meter. Grid bounds the source,
every message, persistent storage, events, commands, queries, timers, and graph
steps. A callback that loops, allocates, or schedules endless promise work is
terminated when its host time budget expires; because command batches are not
applied until a callback completes, termination cannot leave a partial authored
mutation or an asset lease behind.

## Explicit grants

New creator attachments start with no grants. The authored `grants` list may
contain only:

| Grant | ABI surface |
| --- | --- |
| `commands.transform` | Authored position, rotation, or positive scale on this object |
| `commands.presentation` | Transient viewer-local transform presentation on this object |
| `commands.component` | Schema-declared property on a component attached to this host |
| `commands.action` | A registered transient component action on this host |
| `commands.emit` | A named message to this host |
| `queries.object` | Permission-filtered active-object transform/name/label snapshot and exact label lookup |
| `queries.components` | IDs, types, versions, and enabled state on this host |
| `queries.player` | Clone of the local player pose |
| `queries.time` | Viewer-local device date, time, timezone, and UTC offset snapshot |
| `queries.physics` | Tier 10 public casts and overlap queries |
| `timers` | Host-owned named one-shot or repeating timers |
| `random` | Seeded deterministic random sequence |
| `storage` | Versioned, size-bounded component storage |
| `logs` | Bounded inspector logs |

Creator code cannot edit its own script, graph, ABI version, grant list, quota
configuration, or content identity. It cannot target another host with a
component action or message. Grants are checked in the Worker for fast failure
and checked again at the host operation boundary.

## JavaScript API

Creator JavaScript is a function body evaluated with one argument, `grid`.
Register event handlers during initial evaluation:

```js
grid.storage.defineVersion(2, {
  1: (state) => ({ ...state, visits: Number(state.visits) || 0 })
});

grid.on('interact', async (event) => {
  const player = await grid.queries.player();
  grid.logs.info('interacted by', event?.userId || 'local user');
  grid.commands.transform({ position: player.position });
  grid.storage.set('visits', grid.storage.get('visits', 0) + 1);
});
```

Static imports are not valid in the function-body format, and dynamic imports
are intentionally rejected. Creator dependencies must be bundled into the
reviewed content-addressed script before it is attached. The token-shaped
`import(...)` spelling is conservatively reserved even inside comments and
string literals so lexical edge cases cannot disguise a network import.

Supported events are `create`, `start`, `interact`, `enter`, `exit`, `message`,
`timer`, `update`, and `destroy`. An `update` handler opts the attachment into a
bounded scheduler task at the authored `updateRateHz` (maximum 30 Hz). Event
handlers on one attachment are serialized and cannot overlap.

The ABI exposes:

```text
grid.version
grid.properties
grid.on(event, callback)

grid.commands.transform(patch)
grid.commands.presentTransform(patch)
grid.commands.releaseTransform()
grid.commands.setComponentProperty(componentId, property, value)
grid.commands.invoke(componentId, action, args)
grid.commands.emit(name, payload, target = null)

grid.queries.object(id = self)
grid.queries.objectByLabel(label)
grid.queries.components()
grid.queries.player()
grid.queries.localTime()
grid.queries.raycast(options)
grid.queries.segmentCast(options)
grid.queries.sphereCast(options)
grid.queries.capsuleCast(options)
grid.queries.boxCast(options)
grid.queries.overlapSphere(options)
grid.queries.overlapCapsule(options)
grid.queries.overlapBox(options)

grid.timers.set(name, delayMs, payload, { id, repeat })
grid.timers.clear(id)
grid.random.next()
grid.random.integer(minimum, maximum)

grid.storage.defineVersion(version, migrationsByPriorVersion)
grid.storage.get(key, fallback)
grid.storage.snapshot()
grid.storage.set(key, value)
grid.storage.delete(key)

grid.logs.debug(...values)
grid.logs.info(...values)
grid.logs.warn(...values)
grid.logs.error(...values)
```

All arguments and results must be structured-cloneable. `grid.properties` is a
clone of the Behavior settings. Object queries intentionally omit arbitrary
entity metadata and component queries omit properties and asset grants, so a
script cannot discover another user's private component data.

### Viewer-local civil time

`await grid.queries.localTime()` requires `queries.time` and samples the viewing
device’s system clock. It returns a clone with `epochMilliseconds`, `year`,
`month` (1–12), `day`, `weekday` (0–6, Sunday first), `hours` (0–23), `minutes`,
`seconds`, `milliseconds`, `timezoneOffsetMinutes` (UTC minus local time), and
`timeZone` (the system IANA name, or `null` when unavailable). Each call samples
again, so operating-system clock, timezone, and daylight-saving changes appear
on the next query. The snapshot is not a shared simulation or network clock.

The query uses the existing per-event query and message quotas. It grants no
ambient `Date`, `performance`, timers, locale APIs, or persistence. Use a bounded
`update` handler or granted timer for repeated reads, and request only the
separate command grants the script needs to display the result.

```js
grid.on('update', async () => {
  const local = await grid.queries.localTime();
  const hourAngle = (local.hours % 12 + local.minutes / 60
    + local.seconds / 3600) * Math.PI / 6;
  grid.commands.presentTransform({ rotation: { x: 0, y: 0, z: -hourAngle } });
});
```

### Viewer-local transform presentation

`grid.commands.presentTransform(patch)` requires `commands.presentation`. Its
absolute position, rotation (radians), and positive scale patch controls only
this behavior’s viewer-local display pose. It does not save an authored
transform or send it to peers. `grid.commands.releaseTransform()` releases that
pose explicitly; disable, replacement, restart, and teardown release it too.
Only supplied axes are controlled. Concurrent Behavior presentations use the
shared animation binding system; releasing one reveals any remaining
contributions, and releasing the last restores the authored pose.
Both operations use the normal per-event command and message quotas. They need
no authored-transform grant. The local-time example above requires only
`queries.time` and `commands.presentation`.

## Writes, queries, and cancellation

A completed event returns one proposed command batch. Authored component,
creator-storage, and object-transform changes are combined into one Tier 8
component transaction. The transaction re-resolves the active host and checks
permission before staging, before the live swap, and immediately before the
durable destination commit. A failure rolls back the complete batch. Script
storage is ordinary authored component state and is never an ambient database.
Presentation commands run as one reversible batch after runtime reconciliation
and before that durable commit, so animation conflicts cannot persist partial
property or storage changes. Rollback restores this Behavior's previous
contributions and blend order while preserving other writers.

Tier 10 queries use the public query facade, which forces active-layer filtering
and evaluates `entity:view` permission for every proxy. Direct object reads
perform equivalent active-membership and permission checks. Query results are
bounded clones.

Component disable, deletion, replacement, module reload, dependency reload, or
transaction rollback aborts the runtime signal, terminates the Worker, clears
host timers, rejects pending queries, and releases the script asset reference.
A staged transaction may compile a candidate Worker, but lifecycle events do not
run until the candidate is promoted.

## Quotas and diagnostics

Every attachment persists explicit, clamped quotas for:

- initialization and per-event wall time;
- source, message, and storage bytes;
- commands and queries per event;
- events per second and event recursion depth;
- live timers;
- graph nodes and steps; and
- update frequency.

Compilation and runtime failures include phase, message, stack, and source
line/column when the browser supplies them. Logs and diagnostics are bounded
ring buffers. The component inspector shows content identity, ABI, runtime
state, handlers, quota usage, storage, logs, and diagnostics. **Pause creator
runtime** stops event delivery while preserving inspectable state; Resume and
Restart are explicit runtime actions. Restart always reloads the pinned content
hash and compatible persisted state.

Storage upgrades are sequential. A script calls `defineVersion` with one
migration for every earlier version. Missing migrations, invalid output,
oversized output, or state newer than the script's declared version fail
visibly without rewriting the authored record.

## Visual graph v1

A visual graph is serialized data, not a privileged executor:

```json
{
  "version": 1,
  "nodes": [
    { "id": "on-start", "type": "event", "event": "start", "next": "announce" },
    {
      "id": "announce",
      "type": "command",
      "command": "commands.emit",
      "args": ["ready", { "from": "event", "path": "target.id" }],
      "next": null
    }
  ]
}
```

Node types are `event`, `command`, `query`, and `branch`. Command and query names
must resolve to the ABI methods documented above. Values may read a path from
`event`, graph `variables`, or `storage`. Query nodes can save a cloneable result
under `assign`; branch nodes compare `value` and `equals` with exact equality.

Grid rejects duplicate/missing IDs, missing edges, unsupported operations,
graphs without an event entry, and every reachable cycle before Worker startup.
The Worker independently enforces a step limit, while host message traces cap
event recursion. Graphs therefore cannot use cycles as an implicit unbounded
loop; repeating work must use a quota-owned timer or update event.

### The visual graph editor

The Behavior card's "Visual graph" property opens a node editor window
(`VisualGraphEditorWindow`, window kind `visual-graph-editor`) instead of a raw
JSON field; "Edit as JSON" remains available on the card for hand authoring.
The editor is a frontend for the same serialized format:

- The palette is derived from the ABI operation list in
  `VisualGraphModel.js`. Every command/query node shows the exact grant the
  Worker will demand, missing grants surface as warnings, and the inspector
  can enable them through the ordinary permission-checked component write.
- Diagnostics come from `validateCreatorGraph` plus editor-level checks
  (unreachable nodes, events with no next step, empty required arguments),
  each mapped back to its node.
- Node arguments edit as typed fields (component pickers, transform patches,
  timer options) or as `{ from: event | variables | storage, path }` bindings —
  the same value resolution the graph runner performs.
- A recipe gallery inserts small validated starter graphs (door swing, toggle
  signal, presence audio, heartbeat timer, follow player, …).
- Apply writes `visualGraph` through `setComponentProperties`, clearing
  `behaviorType`/`scriptAsset` so the component keeps exactly one execution
  mode; applying an empty canvas clears the graph. Applying with zero local
  changes is disabled.

Editor layout is stored as `node.ui = { x, y }` (and optional top-level
`comments`), which the validator clones through and the Worker ignores. Layout
therefore changes the canonical graph serialization and its content hash:
moving a node restarts the runtime like any other authored graph edit, but
persisted creator storage carries across because storage identity survives a
content-hash change with its data intact. Breakpoints, stepping, and live wire
values need Worker instrumentation and stay out of v1.

## Deliberate limits

Creator Runtime v1 is local execution. It does not assign multiplayer authority,
replicate transient events, make local physics authoritative, provide arbitrary
network access, expose a package manager, or promise cross-browser bitwise
determinism. Those concerns remain in later roadmap tiers. Native installed
module behaviors remain trusted code and continue to use their existing narrow
in-renderer capability API.
