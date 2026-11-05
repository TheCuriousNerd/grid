# Navigation and engine-native AI

Tier 14 introduces a bounded foundation for navigation meshes, path queries,
dynamic obstacles, centrally scheduled agents, perception, and inspectable AI
assets. The contracts are renderer-independent and accept/return structured-
cloneable records. Live Three.js objects, DOM nodes, functions, and physics
handles never enter persisted navigation data.

## Navigation data

`buildNavigationMesh(input, { signal })` consumes only explicit sources:

```js
{
  sources: [{
    id: 'floor-a',
    enabled: true,
    walkable: true,
    solid: true,
    area: 'default',
    cost: 1,
    shape: { type: 'box', size: { x: 10, y: 0.2, z: 10 } },
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 }
  }],
  links: [{
    id: 'jump-a',
    start: { x: -1, y: 0, z: 0 },
    end: { x: 1, y: 0, z: 0 },
    bidirectional: true,
    area: 'jump',
    cost: 1.5,
    snapDistance: 2
  }],
  profile: {
    cellSize: 0.5,
    cellHeight: 0.2,
    agentRadius: 0.35,
    agentHeight: 1.7,
    maxSlope: 45,
    stepHeight: 0.4,
    allowDiagonal: true,
    maxCells: 65536
  }
}
```

Sources are normalized and sorted by stable ID before hashing. The SHA-256
hash therefore identifies build inputs rather than machine state or iteration
order. Output is versioned and contains cloneable cells, deterministic neighbor
edges, resolved/unresolved links, bounds, profile, and build diagnostics. A
build yields periodically, checks its `AbortSignal`, and never publishes a
cancelled or superseded result.

This foundation uses a conservative heightfield graph; it is not Recast, a
voxel volume, hierarchical pathfinding, or a substitute for arbitrary dynamic
mesh baking. Its hard limits are declared in `NAVIGATION_BUILD_LIMITS`.

## Queries, obstacles, and path lifetime

`NavigationService` owns meshes, active build jobs, dynamic box/sphere
obstacles, nearest-point queries, and A*. All mutations carry an owner token.
Replacing another owner's mesh, obstacle, or active build is rejected.

Queries are bounded by visited cells/nodes. Area multipliers are query-local,
partial results identify whether the graph was disconnected or the node budget
was reached, and cache entries use deterministic LRU eviction. Obstacle edits
increment a mesh-local revision and clear only that mesh's bounded cache.

Every result carries this lifetime tuple:

```js
{
  meshId,
  navHash,
  generation,
  obstacleRevision
}
```

Consumers must call `isPathCurrent(meshId, path)` before continuing a retained
path. Rebuild, replacement, or obstacle changes make old results stale even if
their points still happen to be usable.

`navigationDebugSegments(data)` returns a bounded set of cloneable line
segments. The core module owns the actual Three.js overlay and disposes it on
mesh removal/reload; component runtimes only request visibility.

## Agents

`NavigationAgentSystem` is a deterministic, round-robin scheduler over stable
agent IDs. It limits agents and repaths per step, clamps frame delta, applies
per-agent update rates, and sleeps agents without destinations. Avoidance uses
a stable nearest-neighbor order and a hard neighbor limit. Physics integration
is injected through synchronous `getPose` and `moveAgent` adapters.

Stuck detection compares requested and actual displacement. A stuck agent
invalidates its retained path, emits one bounded diagnostic, and repaths through
the normal per-step budget rather than running an unbounded recovery loop.

Authority is checked before each simulated step. An authority epoch change
invalidates path and velocity intent before the new authority advances. A
non-authority instance is an observer and can consume authoritative snapshots
through `applyAuthoritativeSnapshot`; `getPresentationState` interpolates
presentation without writing component properties every frame.

The system provides the simulation boundary, not network transport. `owner`
and `server` modes are shared only after Tier 12 selects exactly one authority,
delivers monotonic snapshots, and rejects stale epochs. Without that provider,
components must stay explicitly local.

## Perception

`PerceptionService` evaluates cloneable candidate descriptors. It provides:

- distance and optional tag filters;
- a normalized view cone;
- occlusion through the Tier 10 `SpatialQueryService.segmentCast` API;
- authority/permission filtering before candidate metadata is returned; and
- bounded trigger/message inboxes with deterministic sequence numbers.

Candidate, result, raycast, sensor, inbox, payload, and tag limits are all hard
bounds. If the occlusion ray budget is exhausted, remaining candidates fail
closed rather than being reported as visible. No behavior receives scene or
physics service access directly.

## Behavior trees, state graphs, and blackboards

AI assets are versioned, clone-only, validated, and content-addressed. A
behavior tree is an acyclic graph of bounded composite/decorator/leaf nodes. A
state graph contains bounded states, ordered transitions, and entry/tick/exit
command lists. Both use the same two-capability ABI as creator behaviors:

```js
{
  query(name, options),
  applyCommands(commands, metadata)
}
```

There is no ambient entity registry, scene traversal, timer, network, storage,
or mutation capability. Blackboard values are flat, cloneable, inspectable,
revisioned, and limited by key/value/total bytes. `$blackboard` templates copy a
value into query options or commands. Tick steps, queries, commands, queued
events, diagnostics, and tree depth are bounded. Ticks never overlap; a second
tick while a capability request is pending returns `busy`.

Runtime blackboard/execution state is transient unless an explicit authority
snapshot persists it. Authored asset and initial blackboard remain normal
component configuration. This separation prevents per-frame simulation state
from becoming persistence or replication patches.

## Component surface

`NavigationComponents.js` exports version-1 definitions for:

- `navigation-mesh` (space)
- `navigation-obstacle` (object)
- `navigation-agent` (object)
- `ai-perception` (object)
- `behavior-tree` (object or space)

The definitions use explicit references, scheduler update rates, stable runtime
IDs derived from component IDs, and owner-scoped teardown. They re-register
when the `core.navigation` registry token changes, so a navigation module reload
does not leave a runtime attached to the old service.

Obstacle components wait for asynchronous mesh construction without losing
their scheduled retry. They report loading until the target mesh is available,
then register normally; temporary mesh removal and rebuild use the same path.
Authority, ownership, and obstacle-budget failures still report errors.

## Core integration contract

The `core.navigation` module should be loaded after `core.physics`. Its scoped
API is the only bridge used by component runtimes:

```text
getRegistryToken()
resolveBuildSources(sourceRefs, { target, componentId, signal })
buildMesh(ownerToken, meshId, input, options)
removeMesh(ownerToken, meshId)
setMeshDebug(ownerToken, meshId, options)
upsertObstacle(ownerToken, descriptor)
removeObstacle(ownerToken, obstacleId)
upsertAgent(ownerToken, descriptor)
removeAgent(ownerToken, agentId)
setAgentDestination(ownerToken, agentId, destination)
getAgentState(agentId)
upsertSensor(ownerToken, descriptor)
removeSensor(ownerToken, sensorId)
sense(sensorId, request)
pushPerceptionInput(sensorId, input)
canRunBehavior(authority, operation, details)
executeBehaviorQuery({ componentId, objectId, sensorId, name, options })
```

Integration responsibilities are intentionally narrow:

1. `Engine.js` loads `core.navigation` after physics and before modules that
   register its components.
2. The navigation module constructs `NavigationService`,
   `NavigationAgentSystem`, and `PerceptionService`; its update hook steps the
   agent system once with the engine delta.
3. `resolveBuildSources` snapshots referenced Collider / Walkable components or
   other explicitly approved static geometry into cloneable source records.
4. Agent `getPose` resolves the current entity. `moveAgent` delegates to Tier 10
   character/body movement and returns the actual resulting pose so stuck
   detection observes collisions.
5. Perception receives the Tier 10 spatial-query service, a permission-aware
   candidate provider, and layer/mask context.
6. Tier 12 supplies authority decisions/epochs and publishes observer
   snapshots. A trusted integration registers the same authored authority path
   with both `core.components.api.registerReplicationAuthorityProvider(...)`
   and `core.navigation.api.registerAuthorityProvider(...)`; the former owns
   signed assignment/handoff while the latter exposes `canSimulate`, `getEpoch`,
   and monotonic agent snapshots. The local fallback must never pretend
   owner/server simulation is shared, and the built-in navigation definitions
   remain explicitly local-only until a tested shared adapter opts in.
7. `core.components` registers the five factories with owner cleanup. Module
   unload removes all meshes, obstacles, agents, sensors, debug geometry, and
   pending builds owned by that module.

## Verification

Focused Node coverage lives in `test/navigation-mesh.test.mjs` and
`test/navigation-ai.test.mjs`. It covers stable identity, cancellation,
off-mesh links, bounded/cached A*, obstacle invalidation, ownership and
authority rejection, fair agent degradation, observer/stuck behavior,
perception budgets and occlusion, inbox truncation, behavior capability
isolation, non-overlap, execution budgets, state graphs, and blackboard limits.

Renderer integration must additionally build the app, reload `core.navigation`
twice, reload `core.physics`, `core.components`, `core.scene`, and
`core.entities`, inspect the debug overlay, persist/reload source references,
and test owner/observer handoff with two isolated profiles before shared AI is
declared ready.
