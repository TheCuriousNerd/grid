# Spatial Queries and Physics

## Status and scope

`core.physics` is Grid's implemented, bounded CPU foundation for spatial
queries, authoritative dynamic rigid-body simulation, joints, and capsule
character movement. The solver is a substepped XPBD rigid-body solver
(Müller et al., "Detailed Rigid Body Simulation with Extended Position Based
Dynamics", 2020) with shape-accurate contact manifolds. It is intentionally
smaller than a production game-physics engine, and its behavior is measured
by the Physics Lab scenario suite described below.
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

The implementation has five reusable layers:

1. `SpatialQueryService` owns transient collision proxies and query filters.
2. `PhysicsContacts` generates contact manifolds between world shapes.
3. `PhysicsWorld` owns fixed-step bodies, colliders, joints, sleep islands, and
   bounded collision/trigger queues. Its colliders are also query proxies.
4. `CapsuleCharacterController` moves a kinematic capsule through the same query
   service used by other callers.
5. `PhysicsScenarios` / `PhysicsLab` define the measured edge-case scenarios
   and turn them into headless checks or in-world objects.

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
  `setKinematicTarget`, `setBodyEditing`, `applyForce`, `applyImpulse`, `wakeBody`, `createJoint`,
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
configuration includes colliders, mass, friction, restitution, rolling
resistance, gravity or gravity scale, linear/angular damping,
translation/rotation locks, enabled state, and sleep thresholds. Runtime state
includes transforms, velocities, forces, kinematic targets, sleep timers, island
membership, and event queues.

Mass properties come from the enabled, non-trigger colliders: box, sphere,
capsule, and convex (bounding-box approximation) volumes split the body's mass,
and each collider contributes its rotated inertia plus the parallel-axis term.
Off-diagonal products are omitted and the body origin is treated as the centre
of mass. Rotation locks zero the matching rows and columns of the world inverse
inertia; translation locks remove the matching linear inverse mass.

Each fixed step (default 1/60 s):

1. snapshots poses, resolves kinematic targets into a per-substep path, and
   snaps newly created joints into a valid pose without adding velocity
   (translation only for point constraints);
2. runs a sort-and-sweep broad phase over every enabled proxy's AABB, grown by
   a 2 cm speculative margin plus each side's travel this step, and wakes
   sleeping islands that a moving body is about to reach;
3. generates contact manifolds once per step, sharing derived polyhedra across
   candidate pairs for that pass. Pairs within the margin become speculative
   contacts, so 60 m/s pellets do not pass through 10 cm walls;
4. runs `substeps` substeps (default 8) for moving bodies and active joints;
   resting islands skip solver work while retaining collision bookkeeping.
   Each integrates bodies (exact rotation
   exponential map, gyroscopic term), solves joints and contact normals/static
   friction for `constraintIterations` passes (default 3), derives velocities
   from positions, then runs `velocityIterations` passes (default 2) of
   restitution, cone-clamped dynamic friction, rolling resistance, joint
   damping, and motors;
5. synchronizes proxies, reconciles collision/trigger start/end pairs, and
   updates sleep islands.

Contacts carry a per-point normal, body-local anchors, and a signed separation.
Round shapes (spheres, capsules) keep the contact on the support point facing
the normal, so a rolling body's contact stays at its bottom. Contacts are solved
bottom-up along gravity; the final position pass uses shock propagation (the
lower body of a supporting dynamic pair is held) so tall stacks neither sink nor
creep. Only a lower body grounded through a chain of supporting contacts is
held: holding a plank that hangs from joints lifts its load with no reaction and
keeps a loaded rope bridge swinging. Steps running below full substeps (adaptive
quality) still hold hanging supports so a heavy load cannot sink through them.
Static friction measures slip at the material point under a round shape's
contact, carried back with the body's turn, so rolling is not mistaken for
slip. Restitution uses the larger coefficient of the pair and only applies
above an approach speed of `max(0.2 m/s, 2|g|h)`; friction and rolling
resistance use the geometric mean of the pair. Rolling resistance is a lever arm
in meters (default 0.002): the resisting torque is arm × normal force.

Supported joints are fixed, distance, ball, hinge, and prismatic. Hinge, fixed,
and prismatic joints constrain orientation as well as position. Joint options:

- `stiffness` 1 is rigid; lower values are springs with
  k = 1000 · s / (1 − s) N/m (or N·m/rad), and `damping` adds velocity damping
  along the joint. Compliant constraints accumulate λ per substep, so their
  stiffness does not change with iteration counts.
- `limits` `{ lower, upper }`: hinge angle in degrees, ball swing cone (`upper`)
  in degrees, prismatic travel and distance range (rope) in meters.
- `motor` `{ speed, maxForce }`: hinge degrees per second, prismatic meters per
  second, with the drive applied strictly about/along the joint axis.
- `collideConnected` (default false) controls contacts between the two bodies.
- A missing `restLength` keeps the anchors' distance at creation; partial axis
  objects such as `{ y: 1 }` mean exactly that axis.

World rotation locks take precedence over hinge limits and motors. An endpoint
whose locks prevent rotation about the hinge axis stays still; the other
endpoint receives the correction or drive if it can rotate about that axis.

Rigid point joints solve their three position coordinates on fixed world axes,
so tiny residual errors cannot choose a different correction axis each pass
and build up link spin in a resting chain.

Joint anchors are unscaled body-local distances expressed in world meters; they
rotate with their body but do not inherit an entity's visual scale.

Sleeping is island based: dynamic bodies linked by touching contacts or joints
sleep together once every member has been below its threshold for its delay,
and wake together. Explicit forces, impulses, and transforms wake the whole
sleeping island. Moving kinematic joint endpoints also wake attached islands,
even when their colliders are far apart. Bodies driven by a motor stay awake.
Moving bodies wake sleeping islands before contacts are built, so sleepers
participate in the first impact step rather than absorbing it as a static wall.

Unchanged proxy transforms retain their world geometry. Contacts initialize
stationary endpoints once per detection pass; dynamic and kinematic endpoints
continue to follow every solver update. The contact cache never spans a step,
so moving a static support is visible on the next detection pass.

Two options are meant for live worlds and are enabled by `core.physics`, not by
default: `adaptiveQuality` keeps a moving average of step cost and sheds
substeps (never below four) when it exceeds `stepBudgetMs` (default 6 ms, the task's declared budget),
restoring them after a calm stretch, and stops catch-up within a frame once the
budget is spent (counted as dropped time). `creationHoldSteps` holds dynamic
bodies created during a burst of body/joint creation (for example a space
restore spawning objects across frames) until creation has been quiet for that
many steps, capped at one second, so a contraption starts with its joints.

The module creates a nonserialized, module-owned static ground body matching the
configured grid floor. Infinite mode uses a horizontal slab from Y = −0.1 to
Y = 0. Rays, swept shapes and rigid-body contacts test its two faces directly.
The slab has no X or Z boundary and stays fixed across camera moves and
teleports. Switching back to a finite footprint wakes sleeping bodies so
unsupported objects fall.

Disabling `core.physics` leaves owner-scoped
registrations intact but gates its fixed task completely. Enabling it resumes
the same live world on the next fixed step; unload remains the operation that
destroys bodies and proxies.

Collision and trigger events are copied into bounded queues for each involved
public resource owner. System and component-generation tokens do not receive
undrainable queues. Draining one owner's queue neither exposes nor consumes
another owner's events, and event payloads are independent plain snapshots.
A collision pair is active while its closest points are within 5 mm or its
contact engaged during the step; event normals point from B toward A (they push
A out of B). New pair delivery applies the public active-layer and
`entity:view` boundary to every participant, even though the private solver may
continue reconciling a hidden pair. A previously delivered pair may receive an
identifier-only `end` after a participant disappears or becomes hidden, closing
the known lifecycle without exposing a new contact pose. Resource teardown
purges the departing resource's queued events and emits `end` only to surviving
owners; replacing an owner generation under stable proxy IDs reconciles an `end`
followed by a `start`.

## Capsule character controller

The controller owns a capsule-shaped trigger proxy and moves against non-trigger
query proxies with the same layer/mask and permission rules as other queries.
It supports bounded slide iterations, slope filtering, step-up attempts,
ground snap, grounding state, moving-platform position deltas, velocity
reporting, and teleport with velocity/ground reset.

Controller capsule casts use `initialOverlap: 'escape'` to permit outward or
tangential motion from a starting overlap. For an initially overlapping static
mesh, escape is checked per triangle so later walls and ceilings in that same
proxy still block. Ordinary casts retain their zero-distance initial-hit result.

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
  constraint configuration, including stiffness/damping, `limitEnabled` with
  `lowerLimit`/`upperLimit`, `motorEnabled` with `motorSpeed`/`motorMaxForce`,
  and `collideConnected`. A zero `restLength` keeps the distance at creation.

The rigid-body component's **Reset to Start Pose** action (`reset`) returns a
dynamic body to its persisted authored transform at rest. It is an
owner-authored replicated command like Apply Impulse and Wake, and it is what
Physics Lab reset buttons invoke.

A Rigid Body added in the editor starts as `dynamic` with some bounce. One saved
without a `bodyType`, or added from code without one, is `static`.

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
re-bases the body and resets velocity at that commit boundary. Fixed physics
consumes those edits before writing its simulated pose. While a user carries
or transforms an object, its dynamic body stays pinned to that edit, including
against attached joint loads; release or cancel restores normal simulation
from rest. The hold is transient and does not change the authored body type.
The owner-scoped `setBodyEditing(ownerToken, bodyId, editing)` API provides the
same live hold for raw dynamic bodies.

Static and kinematic bodies, joints, and character controllers remain local
simulation. Collision and trigger events are not an authoritative replicated
event stream. Gameplay that needs rollback, client prediction, shared
controller intent, or authoritative contact events still needs a later
multiplayer contract.

## Profiling and budgets

The physics fixed task is visible in the Component Profiler. It is registered
with the scheduler's required-CPU capability, like structural transforms: the
scheduler never defers, strikes, or disables it for CPU, because disabling the
world simulation freezes every body in the space mid-motion. The world bounds
its own cost instead (adaptive substeps and catch-up, see above). The query
service and world also cap proxies, results, sweep work, bodies, colliders per
body, contacts, joints, iterations, catch-up, controllers, and queued events.
`getStats().world` reports contacts, the effective and configured substep
counts, the last and average fixed-step cost, dropped time, and queue overflow.

These limits contain work; they are not proof of a real-time deadline on every
machine. GPU accounting is not relevant to the current CPU solver.

## Physics Lab

`PhysicsScenarios.js` defines 21 edge-case scenarios (joints, contacts,
stacking) as plain data plus measured checks: a 12-link chain with a 7.5:1 tip
weight, a large-amplitude pendulum period, Newton's cradle, a hinged door with
limits, a motorized windmill with compound colliders, a limited prismatic
slider, a rope bridge catching a boulder, damped springs, a 250:1 mass-ratio
chain, an 8-box stack, a pyramid, a friction ramp, rolling ball and convex
wheel, restitution ladder, bullet-through-wall and falling plate, dominoes, a
corner drop, a mixed-shape pile, a kinematic carry, sleep-island wake-up, and
120:1 heavy-on-light stacking.

- `npm run physics:lab [id ...]` prints the headless scorecard; every scenario
  is also a test in `npm run test:physics`.
- In Grid, `physics lab` lists scenarios, `physics lab run [id|all]` measures
  them against the live solver build, and
  `physics lab spawn <id|all> [x z]` places them as ordinary objects (Rigid
  Body, Physics Collider, Physics Joint components, a backdrop label, a blue
  Reset pad and, where the scenario has an event, an orange Go pad) through the
  permission-aware, single-undo graph spawn path. Placement uses exact scale:
  Flatland's placement enlargement would not scale joint anchors.
  `physics lab clear [id|all]` removes placed lab objects on the active layer as
  one undo step, for example before spawning an updated lab.

Joints that couple the same two bodies (for example a plank's two edge hinges)
are iterated locally three times per pass: with a single sequential pass the
loaded rope bridge never comes to rest. The bridge itself is laterally unstable
(a deck hanging from two ropes banks as it swings, so a boulder dropped 1 cm off
center rolls off a bare deck); its planks carry side boards as a real plank
bridge would, and its checks require the loaded bridge to settle and sleep.

Known limits the lab documents: position-based integration dissipates about
1.8 %/s of a 90° pendulum's energy at 8 substeps (halving with each doubling);
contacts that engage in the same substep share momentum, so a Newton's cradle
needs clearance larger than one substep of travel; fewer than four substeps let
long chains gain energy.

## Performance benchmark

`node scripts/physics-benchmark.mjs` measures solver CPU milliseconds per fixed
step. It runs deterministic workloads with adaptive quality and creation holds
disabled, fixing the solver at 60 Hz, eight substeps, three position iterations,
and two velocity iterations. Each workload is rebuilt three times; each run
discards 60 warmup steps and measures the next 120. The report includes mean,
median, and nearest-rank p95 across measured steps, with per-run timings and
start/end body, sleeping-body, joint, and contact counts in `--json` output.

The workloads cover:

- `lab-all`: all 21 Physics Lab scenarios in one world, with separate IDs and
  spaced positions, their impulses and kinematic motion, and one shared floor;
- `sleeping-static`: 255 sleeping boxes on 256 static supports, plus the floor,
  at the world's 512-body limit;
- `independent-contacts`: 64 awake boxes/spheres touching the floor in separate
  islands, exercising contacts without joints or inter-body collisions;
- `body-limit`: the same independent-contact workload with 511 awake bodies
  plus the floor, exposing scaling at the declared body limit.

For example:

```bash
node scripts/physics-benchmark.mjs --json > /tmp/physics-before.json
node scripts/physics-benchmark.mjs lab-all independent-contacts --runs 5
node scripts/physics-benchmark.mjs body-limit --warmup 60 --steps 240 --runs 3
```

Compare the same arguments on the same idle host and Node version. Timings
exclude setup, event/kinematic controls, validation, component traversal, and
rendering, so they cannot be interpreted as renderer FPS. No wall-clock timing
threshold fails the command: host load, JIT compilation, and garbage collection
affect measurements. Non-finite state (including recovered bodies), contact
overflow, dropped simulation time, unexpected wake-up in the sleeping workload,
or changed solver quality do fail it. Run the Physics Lab scorecard and focused
tests separately to check physical correctness; the benchmark measures only a
short, fixed simulation window and does not evaluate scenario expectations.

## Deliberate omissions

The current foundation has no:

- BVH or other spatial broad-phase structure beyond sort-and-sweep
- true continuous collision detection (speculative contacts only cover one
  step of travel)
- off-diagonal inertia products or centre-of-mass offsets from compound colliders
- heightfields, soft bodies, cloth, fluids, vehicles, or ragdolls
- joint breakage, twist limits, or position-target drives
- native, WASM, worker, or alternate browser/Electron backend
- cross-device bitwise determinism guarantee
- client prediction, rollback, shared controller intent, or authoritative
  contact-event replication. Dynamic Rigid Body already supports owner-authoritative
  snapshots and interpolation.

Those additions must preserve the existing owner cleanup, bounded query,
configuration-only persistence, scheduler, and permission boundaries.

## Verification

Run the focused physics/query/contact/scenario tests through
`npm run test:physics` (`npm run physics:lab` for the readable scorecard), the
component integration suite through `npm run test:components`, then
`npm run build`. Solver changes must keep every Physics Lab scenario passing;
tighten a check rather than loosen it when behavior improves. Changes to module lifecycle also require reloading
`core.physics` twice and reloading `core.components`, `core.scene`,
`core.entities`, and `core.ui`; verify disable/enable and real unload remove all
tasks, bodies, controllers, joints, proxies, and events. Browser/Electron checks
should cover casts and overlaps, dynamic/static contact, a trigger, sleep/wake,
controller slope/step/platform/teleport behavior, persistence reload, and
bounded stress/overflow diagnostics.
