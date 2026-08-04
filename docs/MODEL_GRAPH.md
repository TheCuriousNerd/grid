# Model Graph — component-native 3D model import

Status: **design / in progress**. This document is the working plan for giving an
imported 3D model a first-class equivalent in Grid's object and component system.
Sections marked *Planned* are not implemented yet; sections marked *Current* describe
behavior that exists on `main` today.

## The problem

A model authored in Blender arrives in Grid as an opaque block. Importing a `.glb`
produces one object carrying one `model` component
(`src/modules/core/components/builtins/ModelComponent.js`). That component parses the
file, clones the whole parsed root, and adds the entire Three.js subtree under the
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

## Current behavior

| Path | Result |
|---|---|
| Drop a model file into the world | `core:file` object; `FileEntity` renders a scaled preview of the whole parsed model |
| Attach a `model` component to any object | Whole parsed subtree added under that object's mesh, fit/centered/oriented by component properties |
| `core.assets.acquireModelAsset(hash, blob)` | Reference-counted parse cache; each lease is a `SkeletonUtils.clone` of the whole template with per-lease material clones |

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

## The missing primitive

Nothing in Grid can reference *part* of a model asset. The `model` component's `asset`
property is a whole-file manifest, and `allowMultiple` is `false`. Mapping N glTF nodes
onto N Grid objects with today's components would mean each object re-instantiating the
entire file.

*Planned:* a **`model-node`** component — the sub-asset addressing primitive.

```jsonc
{
  "type": "model-node",
  "properties": {
    "asset": { "hash": "…", "name": "chair.glb" },  // same manifest shape as `model`
    "nodePath": "Armature[0]/Seat[2]",              // childPath() form, stable
    "includeDescendants": false,
    "importId": "…"                                 // groups nodes from one unpack
  }
}
```

Its runtime acquires the same reference-counted lease as `model`, so one parse serves
every object from that file, and clones **only** the addressed subtree rather than the
whole model. The node's transform inside the model is baked into the Grid object's own
transform at unpack time and the cloned node is reset to identity, so moving the Grid
object moves that part of the model and nothing else.

## Concept mapping

| Source (glTF / Three.js) | Grid equivalent | Status |
|---|---|---|
| Node hierarchy | Object graph joined by `parent-attachment` | exists |
| Transform (TRS, incl. shear) | `parent-attachment` local TRS + exact `localMatrix` fallback | exists |
| Mesh / primitive | `model-node` component | **new** |
| Empty / armature root / collection | `core:group` transform-only object type | **new** |
| Material | `material-surface` override + `mesh-renderer` material slots | needs extension (override layer, not an absolute material) |
| `KHR_lights_punctual` light | `render-light` / `light` component | needs extension (intensity unit conversion) |
| Camera (perspective / orthographic) | `camera` component | exists |
| Animation clip | `model-animation` on the retained root | constrained — see below |
| Skinned mesh + skeleton | one atomic `model-node` subtree | constrained — see below |
| Morph targets | carried inside the atomic subtree | not individually editable |
| Grid components with no glTF meaning | glTF `extras` on export | **new** |

## Default behavior

Import does **not** change. Dropping a model in the world still produces one object with
one `model` component, and that stays the default.

Decomposition is an explicit action — **Unpack model into objects** — for three reasons:

1. Placement is hard-capped at **256 objects** in four separate places (prefab capture,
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

- **Skinned meshes cannot be split.** A `SkinnedMesh` is valid only alongside its
  skeleton, which `SkeletonUtils.clone` preserves by cloning a whole root. Any subtree
  containing skinning is promoted as one atomic object; its bones are not individually
  promoted.
- **Unpacking a node removes it from the model's animation.** Clip tracks bind by node
  name within one `AnimationMixer` root. By default, unpack refuses to promote nodes
  targeted by an animation track, and says so.
- **Negative scale is rejected today.** `attachmentPropertiesForLocalMatrix` refuses
  mirrored and near-zero scale (`ParentAttachmentComponent.js:177-185`), and glTF uses
  negative scale for mirroring routinely. Those nodes stay inside their parent's atomic
  subtree until that restriction is revisited.
- **Round-trip is lossy.** Grid components with no glTF meaning (behaviors, triggers,
  physics, interaction) are written to `extras`, which other tools ignore. Material
  fidelity is bounded by what `material-surface` can express as an override.
- **The prefab format discards unknown fields.** `normalizePrefabDefinition` is a
  whitelist; per-node model provenance has to be carried inside node `data` (which is
  opaque JSON) rather than as a new definition field.

## Phases

**Phase 1 — see the structure.** A Model Graph outliner in the component inspector: the
parsed hierarchy as a tree with node kinds, mesh/vertex counts, material names, and clip
list. Read-only, plus per-node visibility. Ships on its own and is the diagnostic
surface everything later depends on.

**Phase 2 — `model-node` component.** Sub-asset addressing with subtree-only cloning and
shared leases. Attachable by hand; not yet produced automatically.

**Phase 3 — Unpack.** Walk the parsed graph, classify nodes (mesh / light / camera /
empty / atomic-skinned), emit a parent-first record list, spawn through
`spawnEntityGraphFromData` as one undo entry. Adds the `core:group` object type.

**Phase 4 — Export.** Rebuild an `Object3D` from the object graph and run
`GLTFExporter`, writing a `.glb` blob through `core.files` with Grid component records
in `extras`.

## Verification

Per `AGENTS.md`: `npm run test:components`, `npm run test:prefabs`, `npm run
test:objects`, `npm run test:spaces`, plus `npm run build`. Every new registry
registration is paired with its `ctx.use()` disposer and survives two consecutive
reloads of its owner and of `core.ui`, `core.scene`, and `core.entities`. Unpack of a
real multi-node Blender export is exercised in the running app.
