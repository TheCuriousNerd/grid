# Spatial Queries and Physics

## Status and scope

`core.physics` is Grid's implemented, bounded CPU foundation for spatial
queries, authoritative dynamic rigid-body simulation, local simple constraints,
and capsule character movement. It is intentionally smaller than a production
game-physics engine.
The service establishes shared shape, filter, ownership, lifecycle, fixed-clock,
and persistence contracts so components do not each invent collision behavior.

The same JavaScript implementation runs in supported browsers and Electron. It
does not select a native backend and makes no cross-browser, cross-device, or
bitwise determinism claim. Equal configuration and inputs are processed in
stable proxy/body/task ID order within one supported JavaScript runtime.

## Runtime topology

The engine loads `core.physics` after `core.components`. Physics registers one
owned `fixed` task with the component scheduler; the scene's scheduler/render
seam therefore drives physics from the same bounded fixed clock as other fixed
component work. Reload or unload removes that task and all module-owned query,
body, joint, and controller state before a replacement registers.
If `core.components` reloads independently, physics removes its definitions and
fixed task before the unload, then reinstalls them against the replacement
registry/scheduler after it loads. The changing physics registry token lets
live component runtimes recreate their transient resources without duplicates.

The implementation has three reusable layers:

1. `SpatialQueryService` owns transient collision proxies and query filters.
2. `PhysicsWorld` owns fixed-step bodies, colliders, simple joints, sleep state,
   and bounded collision/trigger queues. Its colliders are also query proxies.
3. `CapsuleCharacterController` moves a kinematic capsule through the same query
   service used by other callers.

Public `core.physics.api` wrappers require a stable caller-owned token for every
mutable registration and for owner-private state, event, and configuration
reads. Creation returns a stable string ID; callers must pair it with the
matching remove call through `ctx.use`. `unregisterPhysicsOwner` is the
comprehensive owner cleanup for raw proxies, bodies, joints, controllers, and
pending owner event queues; the narrower unregister methods remain available
when those lifetimes differ. `unregisterBodyOwner` removes both bodies and
joints owned by that token. Do not mutate service maps or Three.js values
directly.

The principal public methods are:

- lifecycle/query proxies: `getRegistryToken`, `registerProxy`, `updateProxy`,
  `unregisterProxy`, `unregisterProxyOwner`, `unregisterPhysicsOwner`, and
  `getProxy`
- queries: `raycast`, `segmentCast`, `sphereCast`, `capsuleCast`, `boxCast`,
  `overlapSphere`, `overlapCapsule`, and `overlapBox`
- bodies/joints: `createBody`, `updateBody`, `removeBody`,
  `unregisterBodyOwner`, `getBodyState`, `setBodyTransform`,
  `setKinematicTarget`, `applyForce`, `applyImpulse`, `wakeBody`, `createJoint`,
  and `removeJoint`
- controllers: `createController`, `updateController`, `removeController`,
  `unregisterControllerOwner`, `moveController`, `teleportController`,
  `setControllerVelocity`, and `getControllerState`; `moveCharacter` and
  `teleportCharacter` address a managed `character-controller` by component ID
- bounded output/diagnostics: `drainCollisionEvents`, `drainTriggerEvents`,
  `getStats`, `getProfilerSnapshot`, `serializeConfiguration`, and `getLimits`

The exposed `upsertComponent*`/`removeComponent*` bridge methods are for the
built-in component adapters. Other modules should prefer raw owner-scoped
resources or register their own component definitions against the public
service. `getRegistryToken()` changes on a physics reload and lets a runtime
detect that its transient registration must be recreated.

Direct state and output signatures are owner scoped:
`getBodyState(ownerToken, id)`, `getControllerState(ownerToken, id)`,
`drainCollisionEvents(ownerToken, out?, maximum?)`,
`drainTriggerEvents(ownerToken, out?, maximum?)`, and
`serializeConfiguration(ownerToken)`. A public joint may connect only two
bodies owned by that same token. Built-in component joints use the private
adapter path because each component runtime deliberately owns its own resource.

## Spatial query service

A proxy has a stable ID, one normalized shape, position/rotation/scale, enabled
and trigger flags, a 16-bit layer and mask, and cloneable metadata. Metadata may
include object, component, owner, and layer identities. Register/update/remove
operations are owner checked; calling `unregisterProxyOwner` from the owner's
unload disposer removes all of its proxies without touching another owner's
registrations.

Supported proxy shapes are:

- box
- sphere
- capsule
- convex hull, bounded to a small authored vertex/triangle set
- static triangle mesh, with bounded vertices, triangles, and pair tests

Triangle-mesh shapes are static-only. A dynamic or kinematic body cannot adopt
one. Convex hull generation and mesh work are deliberately capped so malformed
authoring cannot create unbounded CPU work.

Queries include:

- raycast and segment cast
- sphere, capsule, and oriented-box cast
- sphere, capsule, and oriented-box overlap

Each query applies both sides of the layer/mask test, a trigger policy
(`exclude`, `include`, or `only`), active-layer filtering, the module's
permission filter, optional excluded IDs, and an optional caller predicate.
Results are sorted by distance and then proxy ID. Hits contain the proxy ID,
distance/time of impact, approximate point and normal, trigger/layer state, and
cloned metadata.

Public query wrappers always enforce active-layer and permission filtering;
caller-supplied bypass-looking fields are ignored. Layer-tagged proxies fail
closed while `core.permissions` or the active-layer service is unavailable.
Caller predicates receive cloned metadata and cannot mutate registry policy.
The solver has a private, unforgeable capability for its own body/body work, so
component reload order or cross-layer bookkeeping cannot turn off internal
collision reconciliation.
Direct `getProxy(id)` reads pass through the same active-layer and permission
boundary while internal service users retain an unfiltered lookup for solver
bookkeeping.

Callers may pass an output array for reuse. Query result count, proxy count,
sweep steps, refinement steps, convex/mesh sizes, and triangle pair tests are
hard capped. The service uses simple AABB broad-phase rejection followed by
bounded shape tests; it has no spatial BVH. Sweeps sample and refine a bounded
interval, so fast or very thin interactions may be missed. They are not
continuous collision detection.

## Fixed-step physics world

Bodies have stable IDs and are `static`, `kinematic`, or `dynamic`. Authored
configuration includes colliders, mass, friction, restitution, gravity or
gravity scale, linear/angular damping, translation/rotation locks, enabled
state, and sleep thresholds. Runtime state includes transforms, velocities,
forces, kinematic targets, sleep timers, contacts, and event queues.

The fixed step:

1. sorts bodies by stable ID and integrates enabled bodies;
2. solves the bounded joint list for a bounded iteration count;
3. updates query proxies;
4. detects overlaps, resolves simple dynamic contacts, and reconciles collision
   and trigger start/end pairs;
5. synchronizes final proxies and evaluates sleeping.

The module creates a nonserialized, module-owned static ground box at `y = 0`
covering 10 km by 10 km. It preserves Grid's baseline floor behavior without
making that solver body part of authored space configuration.

Disabling `core.physics` leaves owner-scoped registrations intact but gates its
fixed task completely. Enabling it resumes the same live world on the next
fixed step; unload remains the operation that destroys bodies and proxies.

The solver uses one approximate contact and impulse/friction response rather
than a full contact manifold. It does not provide continuous collision
detection, speculative contacts, island solving, soft bodies, fluids, or a
production stacking solver. Collision and trigger queues have fixed capacity;
overflow is counted in diagnostics rather than growing memory.

Supported joints are bounded fixed, distance, ball, hinge, and prismatic
constraints between existing stable body IDs. They establish identity,
lifecycle, serialization, and budget behavior, but currently omit motors,
limits, break forces, projection settings, and production-grade constraint
stability. Joint anchors are unscaled body-local distances expressed in world
meters; they rotate with their body but do not inherit an entity's visual scale.

Collision and trigger events are copied into bounded queues for each involved
public resource owner. System and component-generation tokens do not receive
undrainable queues. Draining one owner's queue neither exposes nor consumes
another owner's events, and event payloads are independent plain snapshots.
New pair delivery applies the public active-layer and `entity:view` boundary to
every participant, even though the private solver may continue reconciling a
hidden pair. A previously delivered pair may receive an identifier-only `end`
after a participant disappears or becomes hidden, closing the known lifecycle
without exposing a new contact pose. Resource teardown purges the departing
resource's queued events and emits `end` only to surviving owners; replacing an
owner generation under stable proxy IDs reconciles an `end` followed by a
`start`.

## Capsule character controller

The controller owns a capsule-shaped trigger proxy and moves against non-trigger
query proxies with the same layer/mask and permission rules as other queries.
It supports bounded slide iterations, slope filtering, step-up attempts,
ground snap, grounding state, moving-platform position deltas, velocity
reporting, and teleport with velocity/ground reset.

This is a kinematic controller, not a dynamic rigid body. It does not push a
general rigid-body stack, predict remote movement, or guarantee tunneling-free
motion. Moving-platform support follows a query proxy's translated position; it
is not a complete rotational platform solver.

Controller radius, half-height, skin width, step height, and ground snap are
world-meter values. Scaling the host object does not rescale the controller.

## Authored components

The component adapters persist configuration and reconstruct transient physics
state:

- `physics-collider` registers a box, sphere, capsule, convex, or static-mesh
  proxy and reconciles transform, enabled, trigger, walkable, layer, and mask
  changes.
- `rigid-body` creates a static, kinematic, or dynamic body and applies its
  authored mass/material/gravity/damping/lock/sleep configuration.
- `character-controller` creates a kinematic capsule controller with authored
  size, slope, step, snap, and filtering values.
- `physics-joint` connects two stable rigid-body targets with one supported
  constraint configuration.

An object may have multiple Physics Collider components but only one Rigid Body
and one Character Controller. A rigid body consumes its object's collider
components; without one it uses a unit-box fallback scaled with the object.
Collider shape scale and local offset inherit the host object's scale; runtime
body position and rotation changes do not rebuild a consumed collider.
Attaching a Character Controller does not invent movement input. Trusted code
moves it through `moveCharacter(componentId, delta, options)` or the owner-scoped
controller API. Component-addressed movement additionally requires the
controller's live host to remain in the active layer and `entity:modify`
permission against the host's current owner and mutation policy. Those authority
inputs are resolved at the call boundary rather than trusted from a cached
controller snapshot.

The adapters use owner cleanup and component generations, so spawn, reconcile,
disable, delete, module reload, and object teardown create or remove each proxy
exactly once. A missing target produces component status instead of leaving an
orphaned solver object.

## Persistence and authority

Only authored component configuration follows the existing object/space
persistence path. `serializeConfiguration(ownerToken)`
reports that owner's raw API-created proxy/body/joint/controller configuration
for diagnostics/export;
it omits the implicit ground and component-managed resources because their
component records are already authoritative. Scene/component bridges likewise
mark mirrored raw proxies as configuration-managed, so those mirrors are
excluded. Grid does not serialize or sync
body velocities, forces, sleep timers, contact caches, collision/trigger
queues, controller grounding, accumulated fixed time, or interpolation state.

Dynamic Rigid Body components synchronize by default when a signed layer owner
exists. The owner alone simulates the dynamic body and publishes bounded 10 Hz
position, rotation, velocity, angular-velocity, and sleep state. Visitors hold a
kinematic proxy and interpolate with a 100 ms presentation delay; late join and
reconnect converge from periodic baselines. Apply Force, Apply Impulse, and
Wake are signed owner-authored commands checked against the same object-mutation
permission boundary as component edits. `syncSimulation: false` restores
independent local simulation.

Each destination has its own outbound instance bucket, while the global and
space buckets remain aggregate caps. Fan-out and maintenance order rotate on
successive sweeps, so pressure may reduce update frequency but does not
permanently favor one follower by peer-ID sort order. Stale departed-peer
streams and their bucket state are pruned after the replication packet-age
window.

Shared motion is transient rather than a stream of persistent transform
patches. The runtime keeps the authored transform as the persistence view, so a
physics frame cannot rewrite a save; a deliberate external transform edit
re-bases the body and resets velocity at that commit boundary.

Static and kinematic bodies, joints, and character controllers remain local
simulation. Collision and trigger events are not an authoritative replicated
event stream. Gameplay that needs rollback, client prediction, shared
controller intent, or authoritative contact events still needs a later
multiplayer contract.

## Profiling and budgets

The physics fixed task is visible in the Component Profiler and consumes the
scheduler's fixed-phase CPU/declarative budget. The query service and world also
cap proxies, results, sweep work, bodies, colliders per body, joints, solver
iterations, catch-up, controllers, and queued events. Diagnostics expose counts,
fixed ticks, interpolation alpha, dropped time, and queue overflow.

These limits contain work; they are not proof of a real-time deadline on every
machine. GPU accounting is not relevant to the current CPU solver.

## Deliberate omissions

The current foundation has no:

- BVH or other accelerated broad-phase structure
- continuous collision detection or full contact manifolds
- compound mass/inertia calculation or advanced rotational collision response
- heightfields, soft bodies, cloth, fluids, vehicles, or ragdolls
- production joint motors/limits/breakage
- native, WASM, worker, or alternate browser/Electron backend
- cross-device bitwise determinism guarantee
- network-authoritative physics, prediction, rollback, or state replication

Those additions must preserve the existing owner cleanup, bounded query,
configuration-only persistence, scheduler, and permission boundaries.

## Verification

Run the focused physics/query tests through `npm run test:physics`, the
component integration suite through `npm run test:components`, then
`npm run build`. Changes to module lifecycle also require reloading
`core.physics` twice and reloading `core.components`, `core.scene`,
`core.entities`, and `core.ui`; verify disable/enable and real unload remove all
tasks, bodies, controllers, joints, proxies, and events. Browser/Electron checks
should cover casts and overlaps, dynamic/static contact, a trigger, sleep/wake,
controller slope/step/platform/teleport behavior, persistence reload, and
bounded stress/overflow diagnostics.
