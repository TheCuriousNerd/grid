# Native Grid authoring

Use built-in objects, components, actions, attachments and Prefabs for space content. Create an external module only when the user explicitly requests one. Do not replace a missing tool with a diagnostic module, custom right-click handler, or dummy Light. Tool limitations and Grid limitations are different.

## Discover, inspect, validate, edit, verify

1. `grid_observe_space` finds exact active objects. Do not assume a truncated page is the whole layer.
2. `grid_component_catalog {}` lists running component types and whether AI Dev can author them. Request `{type:"trigger"}` (or another exact type) for live property schemas, defaults, and action names. Unsupported authoring does not mean the type is absent from Grid.
3. `grid_inspect_components {entityId}` returns configuration, a revision, runtime status, and link diagnostics. Follow `nextCursor` for more components. For many existing objects use `{entityIds:[...]}` (up to 16) to read compact IDs/types and revisions in one call. Creation replies already include each new object's `componentRevision`; use it directly instead of separately inspecting every new empty object. Unsupported types expose metadata only, never scripts/private window contents.
4. `grid_edit_components {dryRun:true, edits:[{entityId, expectedRevision, operations:[...]}]}` validates without mutating. Operations use `op:"upsert"`, a stable `componentId`, `type`, and `properties`; `enable` and `remove` use an existing component ID. Component IDs are globally unique across all objects: generate a separate UUID for each new component and reuse that UUID for updates. Do not repeat names such as `assembly-parent` or `shutter-motion` on different objects. An upsert merges supplied properties. A single batch accepts 16 objects, 32 operations per object, 128 operations total; keep JSON below 16 KiB.
5. Apply the exact edits with `dryRun:false`. Batches preflight the complete proposed graph, use revision-checked transactions, roll back earlier edits if a later commit fails, and register one undo entry. A revision conflict requires re-inspection; never overwrite newer edits blindly. Initialize linked state/timers with `runInitialActions:false` / `autostart:false`, then test once all links exist.
6. `grid_interact_entity` exercises the same native interaction as a user. Re-inspect the actual affected target, not just the switch. Frame visible objects and capture the scene for visual work. A successful dispatch is not proof every asynchronous action completed; re-inspect status and resulting configuration/pose.

Replies report `budget.remainingEdits` and `remainingReads`. Reads and dry runs have a separate bounded allowance, so verification remains possible after the edit budget runs out. Primitive scale is 0.001–50; positions are -10000–10000. Primitive/object rotations are radians; component rotation fields say degrees explicitly. `group` creates an invisible transform-only root/pivot.

Catalog limits describe the authoring tool's actual supported subset, including restrictions on property writes inside actions. Component IDs must be unique across all loaded layers and space components, not just the active object set. Prefab capture/placement require `guardedPrefabCapture` / `guardedPrefabPlacement` in the catalog; update the core when the required guarded API is unavailable. These operations cancel if the profile, world or lifecycle changes during preparation.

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

## Portable assemblies and test scenario

Attach every intended member beneath one root, including switches and lights. `grid_prefabs {action:"capture",entityId:"ROOT_ID",name:"Temple pavilion"}` captures that hierarchy. Inspect the returned external-reference count; internal object/component links remap on placement, external links need explicit attention. `grid_prefabs {action:"place",prefabId:"PREFAB_ID",position:{x:30,y:0,z:0}}` places an independent copy. List with `{action:"list"}`. Returned records are metadata, not private prefab bytes.

For a Buddhist temple test, build a raised pavilion with columns, a tiered roof, a prayer hall, opening entrance shutters, and a separate lantern switch. Keep the scene respectful. Verify two open/close cycles and two lantern off/on cycles, capture a Prefab, and verify a moved/rotated copy controls only its own shutters and lanterns. Repeat after save/reload and component/module reloads. No temple-specific external module is needed.
