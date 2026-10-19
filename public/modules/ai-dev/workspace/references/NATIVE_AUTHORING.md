# Native Grid authoring

Use registered object and space components, assets, actions, attachments and Prefabs for space content. Components from external modules are supported through the same live registry as built-ins; placing or editing one does not require creating a new module. Create an external module only when the user explicitly requests one. Do not replace a missing tool with a diagnostic module, custom right-click handler, or dummy Light.

## Discover, inspect, validate, edit, verify

1. `grid_observe_space` finds exact active objects. Do not assume a truncated page is the whole layer.
2. `grid_component_catalog {}` lists all registered types, including external modules. Follow `nextCursor`; filter `targetKind:"object"` or `"space"`. Request `{type:"trigger"}` for live schemas, defaults, target kinds, action names and declared argument schemas. There is no type allowlist. `property` narrows a large schema.
3. `grid_inspect_components {target:{kind:"object",id:"..."}}` returns authored configuration, a revision, status and link diagnostics. Use `{target:{kind:"space"}}` for the active layer. `entityId` remains an object alias. `componentId`/`property` narrow large replies; follow `nextCursor`. `{entityIds:[...]}` reads compact revisions for up to 16 objects. Creation replies include each object's `componentRevision`. Unregistered leftover components expose metadata and can be removed; register the definition before property edits. Private windows, host paths and share capabilities are excluded.
4. `grid_edit_components {dryRun:true, edits:[{target, expectedRevision, operations:[...]}]}` validates without mutating. Object and space targets can share one batch. Operations use `op:"upsert"`, a globally unique stable `componentId`, `type`, and `properties`; `enable` and `remove` use an existing ID. Reuse IDs for updates. An upsert merges supplied properties. A batch accepts 16 targets, 32 operations per target, 128 operations total; keep JSON below 64 KiB. Respect the live schema and target kinds, including declared source/graph/shader fields.
5. Apply the exact edits with `dryRun:false`. Batches preflight the complete proposed graph, use revision-checked transactions, roll back earlier edits if a later commit fails, and register one undo entry. A revision conflict requires re-inspection; never overwrite newer edits blindly. Initialize linked state/timers with `runInitialActions:false` / `autostart:false`, then test once all links exist.
6. `grid_interact_entity` exercises the same native interaction as a user. Re-inspect the actual affected target, not just the switch. Frame visible objects and capture the scene for visual work. A successful dispatch is not proof every asynchronous action completed; re-inspect status and resulting configuration/pose.

Replies report `budget.remainingEdits` and `remainingReads`. Reads and dry runs have a separate bounded allowance, so verification remains possible after the edit budget runs out. Primitive scale is 0.001–50; positions are -10000–10000. Primitive/object rotations are radians; component rotation fields say degrees explicitly. `group` creates an invisible transform-only root/pivot.

Component IDs are unique across all loaded layers and object/space hosts. Ordinary edit permissions apply; space edits require `space:modify`. Plaza and background layers are not editable tool targets. Registry changes, profile/world changes and dependency reload cancel stale preparation. Prefab capture/placement require the catalog's guarded APIs. Full registry authoring does not provide unrestricted filesystem, network or private UI access.

## Walk, turn and see from the avatar

The avatar is optional; `selfEntityId:null` is normal when disabled. AI Dev settings
include **Stand on ground** (on by default for spawned avatars). Inspect `self` in
`grid_observe_space` for mode, position, yaw/pitch and grounded/moving state.

`grid_move_self {offset:{x:0,y:0,z:2},relativeTo:"avatar",speed:2}` walks forward
two meters at 2 m/s. Local +Z is forward, +X is right; world offsets are the
default. Each walk is at most ten seconds and obeys capsule collisions/gravity;
check `reached`/`blocked` and the actual returned position. Offset Y must be zero;
absolute target Y is advisory because terrain controls elevation. Turn off the
setting for direct flying movement.

`grid_look_self {lookAt:{x:3,y:1,z:6}}` turns toward a point. Alternatively pass
absolute `yaw`/`pitch` in radians: yaw 0 faces world +Z, positive pitch looks up.
`grid_capture_avatar_pov {}` returns a native image from the avatar eyes/head
(estimated eye height for the capsule). Both leave the user's camera alone.
POV excludes the bot's own visual and all DOM/private panels, and refuses XR.
Look/POV never spawn a missing avatar. Use observe → walk/look → POV → verify
for embodied tasks; a blocked walk is a reason to inspect and choose a new path.

## Assets and registered actions

Use `grid_assets {action:"list",source:"space"}` or `source:"inventory"` to
discover reusable asset manifests. `source:"registered"` includes explicit
module asset registrations and assets in registered component defaults. Search with `query`, page with `after`, or
narrow to a folder path of Inventory IDs when `truncated` is true. `get` with a
returned `assetId` resolves its public manifest. Assign that manifest to a
declared asset property; do not invent hashes, capabilities or host paths.

For generated/imported files, list `source:"workspace"`, then call
`grid_assets {action:"import",path:"generated/model.glb"}` with a relative
private workspace path. Imports up to 10 MiB enter Inventory through normal
content-addressed storage and survive world undo. The guarded import may need
a core update; do not silently switch to arbitrary filesystem or network reads.
Creator script assets use this same workflow. Existing grants/quotas, shader
consent and source execution rules still apply when a component starts.

`grid_component_action {target,componentId,action,args,expectedRevision}` invokes
a registered action using the inspected revision and current permissions.
Inspect `actionDetails`, any declared argument schema and module docs first.
Absent argument schemas mean the component validates its own bounded JSON args.
Existing confirmations and editor-only gates remain authoritative; a declined
action is not success. Actions may affect transient state without an undo entry.
Inspect resulting configuration/status/pose and visually verify relevant work.

## Wall switch controlling a separate lantern

Keep the Light on the lantern, not the wall switch. Inspect the lantern's exact light component ID and the switch's revision. Upsert a `trigger` on the switch:

```json
{"event":"interact","audience":"everyone","prompt":"Toggle lantern","actions":[{"type":"toggle-component","target":{"kind":"component","objectId":"LANTERN_OBJECT_ID","componentId":"LANTERN_LIGHT_COMPONENT_ID"}}]}
```

Use real inspected IDs in place of the placeholders. The switch needs no Light. Test off/on twice and inspect the lantern each time. `everyone` controls the interaction audience; ordinary layer/object mutation and authority rules still apply. Verify visitor behavior separately before claiming multiplayer success.

## Hinged door or shutter with attached trim

Create a `group` at the hinge and attach it to the building root using `parent-attachment`. Attach the leaf and its handle/trim to the hinge group with local offsets and scales. Attach a `transform-animator` to the hinge: relative `rotationY:90`, `duration:0.6`, `autoplay:false`, `loop:false`, `syncPlayback:true`. The group rotates about the hinge rather than rotating the leaf around its center. Inspect the schema for exact fields.

An Open / Close trigger invokes the animator's `toggle` action. It starts from the authored closed base on the first interaction and reverses smoothly when used mid-animation. Discover actions first: older cores without `toggle` need a core update; do not guess its availability or substitute `reverse`, whose initial behavior is different. State Machine can coordinate additional open/closed effects. Its running state is transient; authored initial state and saved pose are distinct.

All visible leaf parts can trigger the same hinge animator. Use `audience:"everyone"` when the request includes visitors. Test attached-part motion after moving, rotating and resizing the whole assembly. The inspector reports authored/runtime entity transforms; attached meshes additionally resolve their parent/local frame.

## Native physics

Discover `physics-collider`, `rigid-body` and `physics-joint` in the live catalog.
They use the same revision-checked edits, dry runs, rollback and undo as other
native components. Configure collider shape/dimensions and a static, kinematic
or dynamic rigid body. A body without a collider uses the core's scaled unit-box
fallback. Component rotations are labelled in degrees; joint anchors are
unscaled body-local distances in world metres. Vector coordinates are bounded
to ±10,000; geometry lists to 128 entries within the ordinary request budget.

Joint `bodyA`/`bodyB` are references such as
`{kind:"component",objectId:"OBJECT_ID",componentId:"RIGID_BODY_COMPONENT_ID"}`.
Use real IDs. Null `bodyA` uses the rigid body on the joint's host; enabled joints
need an explicit `bodyB` and two distinct enabled rigid bodies. Both hosts must be active
and editable. Bodies and joints can be created in the same batch even when a
body appears later in it. Disabled joints may be staged without targets. Remove
or disable dependent joints in the same batch before removing or disabling their bodies.

Rigid Body actions `applyForce` and `applyImpulse` accept
`args:{value:{x:0,y:5,z:0}}` (each axis ±10,000); `wake` takes `args:{}`.
Author these through a native trigger's `invoke-component-action`, then use
`grid_interact_entity` and inspect the affected body and joint statuses. Inspect
`actionArguments` in the body catalog. If another user or runtime disables a body,
its joint waits until the body is enabled again. Simulation transforms/velocity are transient;
configuration and the authored initial pose are what persist.

Acceptance recipe: create a falling sphere and a static anchor with two dynamic
links connected by distance joints. Dry-run, apply, let simulation advance,
exercise an impulse, and verify visible motion and ready joint status. Test
undo/redo and save/reload, then capture and place two copies and verify each
joint targets only bodies within its own copy. A successful edit or scripted
motion does not prove physics behavior. The current solver has approximate
contacts and basic constraints, without production joint motors/limits/stability.

## Portable assemblies and test scenario

Attach every intended member beneath one root, including switches and lights. `grid_prefabs {action:"capture",entityId:"ROOT_ID",name:"Temple pavilion"}` captures that hierarchy. Inspect the returned external-reference count; internal object/component links remap on placement, external links need explicit attention. `grid_prefabs {action:"place",prefabId:"PREFAB_ID",position:{x:30,y:0,z:0}}` places an independent copy. List with `{action:"list"}`. Returned records are metadata, not private prefab bytes.

For a Buddhist temple test, build a raised pavilion with columns, a tiered roof, a prayer hall, opening entrance shutters, and a separate lantern switch. Keep the scene respectful. Verify two open/close cycles and two lantern off/on cycles, capture a Prefab, and verify a moved/rotated copy controls only its own shutters and lanterns. Repeat after save/reload and component/module reloads. No temple-specific external module is needed.
