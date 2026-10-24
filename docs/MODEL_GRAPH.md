# Model Graph — component-native 3D model import

Status: **in progress**. This document describes giving an imported 3D model a
first-class equivalent in Grid's object and component system.

Implemented so far: node addressing, the graph description, per-node asset leases, the
`model-node` component, the unpack planner, and the `core:group` object type. Not yet
wired: the action that runs a plan against the world, the inspector tree, and export.
The "Phases" section at the end says which is which.

## The problem

A model authored in Blender arrives in Grid as an opaque block. Importing a `.glb` or `.vrm`
produces one object carrying one `model` component
(`src/modules/core/components/builtins/ModelComponent.js`). That component parses the
file, attaches the whole parsed root, and adds the entire Three.js subtree under the
object's mesh.

Everything the source file expressed as structure is therefore invisible to Grid:

- Child objects are Three.js nodes, not Grid objects. They cannot be selected, moved,
  renamed, given components, or referenced by another component.
- Lights and cameras authored in the model render as Three.js lights and cameras with
  no `render-light` or `camera` component behind them, so none of their properties are
  editable.
- Materials are reachable only through `mesh-renderer` / `material-surface` overrides,
  and only by material-slot selector.
- Animation clips exist only as runtime strings resolved off the sibling `model`
  component's lease.
- Nothing can be written back out. Grid has no model export path at all.

The goal is that a model imported from Blender is something you can open up, edit
inside Grid using ordinary objects and components, and — in principle — export back to
glTF.

## Getting a model out of Blender

Grid opens mesh interchange formats — `glb`, `gltf`, `vrm`, `obj`, `stl`, ordinary
`ply`, `fbx` — and Gaussian-splat formats — Gaussian `ply`, `spz`, `splat`, `ksplat`,
`sog`, and `rad` — not authoring project files. A `.blend` is serialized Blender internal state whose layout
tracks Blender's own data structures and changes between releases; opening one would mean
reimplementing a large part of Blender.

Keeping `.blend` files in a space is fine and Grid says nothing about it — they are
ordinary files. It is only when one is used **as a model**, by dropping it onto a model
asset slot, that Grid names the export to run instead of reporting an unsupported format.

Export **glTF 2.0** (`File → Export → glTF 2.0`), and prefer **`.glb`**: Grid stores one
content-addressed blob per asset, so a `.gltf` with separate `.bin` and texture files
arrives without its sidecars.

VRM avatars use the GLB-based, single-file `.vrm` interchange format and follow the
same content-addressed import path.

Gaussian splats are deliberately kept as one radiance-field asset rather than exposed
as mesh nodes: the individual Gaussian records are renderer data, not an authored scene
hierarchy. They can still be placed, transformed, resized, opacity-adjusted, picked,
viewed, budgeted, persisted, transferred, and used by the Model component.

Two things worth knowing about that export:

- **+Y up** is Blender's default and is correct — leave it on. It is why glTF and VRM need no
  orientation correction while OBJ, STL, and PLY do.
- Blender converts light power to candela and lux, which routinely exceeds Grid's
  `intensity` maximum of 100. Unpack clamps and reports every light it clamped, so an
  unpacked scene can be dimmer than authored.

Custom properties on Blender objects become glTF `extras`, which the model graph reports
per node. Node names come through, which is what lets a node path still resolve after you
edit the model and export it again.

## Current behavior

| Path | Result |
|---|---|
| Drop a model file into the world | `core:file` object; `FileEntity` renders a scaled preview of the whole parsed model |
| Attach a `model` component to any object | Whole parsed subtree added under that object's mesh, fit/centered/oriented by component properties |
| `core.assets.acquireModelAsset(hash, blob)` | Ordinary formats use a reference-counted parsed template and `SkeletonUtils.clone`; full VRM leases parse independently so each controller remains bound to its own bones |

Grid already has two pieces this work builds on directly:

- **Path-addressed material slots.** `indexRenderMaterialSlots()`
  (`src/modules/core/scene/RenderFeatureManager.js:506`) addresses a mesh inside an
  object's subtree as `name[index]/name[index]#materialIndex`. A stable sub-node
  addressing scheme already exists and is already persisted in `mesh-renderer`.
- **The prefab v2 node graph.** A prefab definition is a strictly parent-first list of
  `{ id, type, parentNodeId, transform, data }` nodes placed atomically through
  `spawnEntityGraphFromData()` with one undo entry, deferred component runtimes, and
  full rollback on any child failure (`src/modules/core/ui/WorldInteractions.js:2572`).
  A decomposed model is exactly that shape.

## Bone attachment empties

Placed VRMs and skinned models now expose loaded bone targets through
**Parent / Attachment → Parent bone**. **Create bone anchors** on the Model
card or object context menu creates ordinary `core:group` children with editable
bone-local offsets and optional **Empty Helper** markers. The `bones list` and
`bones create` console commands accept an object ID or the current selection.
The rig remains one imported skeleton; anchors follow its final rendered pose
without cloning the model per joint or serializing animated transforms.
**Create pose rig** (or `bones rig`) adds nested empty controls that drive those
same joints through the ordinary transform tools. Parent / Attachment selects
FK joint offsets or two-joint IK targets, optional pole empties, and animation
blend weight. Controls persist offsets and references. Posing placed models
does not edit the player's presence avatar or create a ragdoll.
See [Object Components](OBJECT_COMPONENTS.md#empty-helpers-and-bone-anchors).

## The missing primitive

Nothing in Grid could reference *part* of a model asset. The `model` component's `asset`
property is a whole-file manifest, and `allowMultiple` is `false`. Mapping N glTF nodes
onto N Grid objects with today's components would mean each object re-instantiating the
entire file.

The **`model-node`** component is the sub-asset addressing primitive
(`src/modules/core/components/builtins/ModelNodeComponent.js`):

```jsonc
{
  "type": "model-node",
  "properties": {
    "asset": { "hash": "…", "name": "chair.glb" },  // same manifest shape as `model`
    "nodePath": "Armature[0]/Seat[2]",
    "nodeName": "Seat",                             // recorded, so a swapped asset shows up
    "includeDescendants": false
  }
}
```

Its runtime acquires a lease from the same reference-counted template cache as `model`
(`AssetManager.acquireModelAssetNode`), so one parse and one copy of the file's geometry
and textures serve every object taken from it, and it clones **only** the addressed
subtree. The node's placement inside the model is baked into the Grid object's own
transform at unpack time and the clone is reset to identity, so dragging the object moves
that part of the model and nothing else.

Every `model-node` record stores the same asset hash. Per-node uploads are not an option:
they would defeat content-address dedup, multiply the transfer and share-capability
surface, and break blob GC retention, which finds live hashes by deep-walking for a field
named `hash`.

### Node addressing

A node's address is a path measured from the parsed model root — one
`Name[siblingIndex]` step per level, `''` for the root itself:

```
Armature[0]/Torso[1]/LeftArm[0]
```

The material-slot scheme in `RenderFeatureManager` could not be reused. It walks up while
a parent exists, so for model content it measures from the live *scene* root and embeds
Grid's own wrapper groups; its ids change when a component is recreated or a sibling is
added. A path measured from the parsed root is a property of the file rather than of the
scene, so every lease agrees on it, it survives save and reload, it reads back against the
source file, and it can still resolve after re-exporting from Blender when node names are
stable. A path that no longer matches resolves to `null` rather than to a neighbour, so a
replaced asset surfaces as an error instead of silently wrong geometry.

### Cohesion islands

Some subtrees cannot be split into separate objects. `describeModelGraph` reports them as
islands; each becomes one object holding its whole subtree. Three structural causes:

- **Skinning.** A clone that leaves its bones behind points at the *template's* bones, and
  the template is never in a scene, so the mesh would hold its bind pose forever. The
  skinned mesh and every bone of its skeleton stay together.
- **Animation.** Clip tracks resolve by node name within one `AnimationMixer` root, so
  every node a clip drives stays with that clip's other targets.
- **Mirroring.** `attachmentPropertiesForLocalMatrix` rejects negative and near-zero
  scale, and glTF uses negative scale for mirroring routinely. A mirrored node stays
  inside its parent rather than becoming an object that could not represent its own
  transform.

Nested islands collapse into the outermost one. A retained subtree carries the parsed
root's clips on its own root, which is what lets the existing `model-animation` component
drive an island without modification — it finds its mixer source by looking for the
nearest node with a non-empty `.animations`.

## Concept mapping

| Source (glTF / Three.js) | Grid equivalent | Status |
|---|---|---|
| Node hierarchy | object graph joined by `parent-attachment` | done |
| Transform (TRS, incl. shear) | `parent-attachment` local TRS + exact `localMatrix` fallback | done |
| Mesh / primitive | `model-node` component | done |
| Empty / armature root / collection | `core:group` transform-only object type | done |
| `KHR_lights_punctual` light | `light` component, aimed down the node's own -Z | done, clamped |
| Camera (perspective / orthographic) | `camera` component | done, lossy for orthographic |
| Animation clip | `model-animation` on the retained island root | done, constrained |
| Skinned mesh + skeleton | one island, kept whole | done, constrained |
| Morph targets | carried inside the island | not individually editable |
| Material | `material-surface`, per slot | done, see below |
| Grid components with no glTF meaning | glTF `extras` on export | not started |

**Lights** are clamped to Grid's `intensity` maximum of 100, and the plan reports every
clamp. `GLTFLoader` writes candela and lux values that routinely exceed that, so an
unpacked sun looks dimmer than authored until the schema's range is revisited.

**Materials.** `material-surface` was an override layer only — it multiplied the authored
colour, folded emissive strength into the emissive colour, and touched every material on
the object at once. Version 3 keeps all of that as the default and adds the three things a
glTF material record needs:

- **`materialSlots`** targets individual material slots, using the same picker and the
  same runtime option key as Mesh Renderer, Reflection Probe, and Shader Material. An
  empty list still means every material, which is what the component always did.
- **`overrideBaseColor`** sets an absolute colour instead of multiplying. A multiplier
  cannot express a `baseColorFactor` over an arbitrary source.
- **`overrideEmissive`** sets an absolute emissive colour and keeps strength in
  `emissiveIntensity` instead of folding it into the colour, so
  `KHR_materials_emissive_strength` survives a round trip.

Metallic, roughness, normal (+scale), occlusion (+strength), the texture slots, alpha mode
and cutoff, and double-sidedness were already expressible. The v2→v3 migration adds the
three new properties with defaults that reproduce version 2's appearance exactly.

Slot ids are now measured **relative to the object's own mesh**. They used to be measured
from the scene root, and because Grid's scene is flat that meant every id began with the
host object's index among its scene siblings — so a saved selector silently stopped
matching whenever an unrelated object was added or removed. That affected Mesh Renderer,
Reflection Probe, and Shader Material too, and is fixed for all of them.

## Default behavior

Import does **not** change. Dropping a model in the world still produces one object with
one `model` component, and that stays the default.

Decomposition is an explicit action — **Unpack model into objects** — for three reasons:

1. Placement is hard-capped at **4,096 objects** in four separate places (prefab capture,
   normalize, nested expansion, and `spawnEntityGraphFromData`). Real Blender exports
   routinely exceed that. Unpack must therefore be scoped and bounded, not automatic.
2. Every promoted node becomes a persisted, replicated world object with its own
   snapshot. A 400-node scene silently becoming 400 world objects is a serious cost the
   user should choose.
3. Most imported models are props. The structure only matters when you actually want to
   edit it.

Unpack is scoped: whole tree, one level, or a selected node's children, with a preflight
that reports the resulting object count before anything is spawned.

## Honest constraints

These are limits of the approach, not bugs to fix later:

- **Islands stay whole.** Skinning, animation binding, and mirrored transforms each make a
  subtree indivisible, for the reasons above. Their interiors are not individually
  editable as Grid objects.
- **Round-trip is lossy.** Grid components with no glTF meaning (behaviours, triggers,
  physics, interaction) have nowhere to go but `extras`, which other tools ignore.
  `GLTFExporter` in Three 0.160 also refuses `ShaderMaterial` outright, re-encodes KTX2
  textures through a live `WebGLRenderer` as PNG, and cannot write Draco or meshopt. An
  export UI has to report unexportable materials rather than emit a quietly wrong file.
- **The prefab format discards unknown fields.** `normalizePrefabDefinition` is a
  whitelist, so per-node model provenance has to ride inside node `data` (opaque JSON)
  rather than as a new definition field.
- **4,096 objects is a hard ceiling.** It is enforced in four separate places. Unpacking a
  large scene means unpacking part of it, or limiting depth.

## Phases

**Done — addressing and description.** `ModelGraph.js`: node paths, the serializable
graph description (hierarchy, meshes, materials, lights, cameras, glTF extras, clip
targets), and cohesion islands. `ModelAssetLoader.cloneModelAssetNode` and
`AssetManager.acquireModelAssetNode` / `describeModelAsset`.

**Done — `model-node` component.** Sub-asset addressing with subtree-only cloning over a
shared lease. Attachable by hand today.

**Done — unpack planning.** `ModelUnpackPlan.planModelUnpack` turns a graph into a prefab
v2 definition plus the warnings to show first, or refuses with a count. Adds `core:group`.

**Done — running the plan.** `core.ui.api.replaceEntityWithGraph` swaps one object for a
whole graph as a single undo entry, restoring the original if the spawn fails.
`core.inventory.api.buildPrefabRecords` builds placeable records for a definition made on
the fly. `core.assets.api.unpackModelObject` orchestrates the three steps, and the
`unpack` console command drives it:

```text
unpack --preview          # object count and warnings, changes nothing
unpack                    # unpack the selected object
unpack <objectId> --depth 1
```

**Done — per-slot materials.** `material-surface` version 3: slot targeting, absolute base
colour, and absolute emissive with a separate strength.

**Next — a context-menu entry.** `unpack` is reachable from the console today; the
right-click action on an object holding a Model component is not wired yet.

**Next — the model graph inspector.** The parsed hierarchy as a tree, with node kinds,
counts, materials, clips, and which nodes are islands and why.

**Next — export.** Rebuild an `Object3D` from the object graph — Grid's scene is flat and
entity meshes carry hit proxies, gizmos, and name tags, so neither the scene nor an entity
mesh can be handed to an exporter directly — then run a dynamically imported
`GLTFExporter` and write the `.glb` through `core.files`.

## Verification

Per `AGENTS.md`: `npm run test:components`, `test:prefabs`, `test:objects`, `test:spaces`,
`test:files`, `test:inventory`, plus `npm run build` and `npm run smoke:test`. Every new
registry registration is paired with its `ctx.use()` disposer and survives two consecutive
reloads of its owner and of `core.ui`, `core.scene`, and `core.entities`.

Two things unit tests cannot cover here, and which must be exercised in the running app
before this is called finished: unpacking a real multi-node Blender export, and
`GLTFExporter`, which cannot run under `node --test` at all because it constructs a
`FileReader` on both its GLB and JSON paths.
