# Objects and Components

GRID spaces are assembled from a small set of public concepts:

- An **Object** has a stable identity, name and metadata, a transform, and an
  optional collection of components. It exists in a space.
- A **Component** is an attachable capability or related collection of
  properties. Examples include displaying a model, playing audio, or receiving
  an interaction.
- An **Asset** is external content, such as a model, sound, image, animation, or
  script, referenced by content hash instead of embedded in an object.
- A **Child object** is a separately persisted object whose Parent / Attachment
  component visually follows another object through a serializable local
  transform. Component-owned visual nodes are not independently addressable
  child objects.
- A **Behavior** is attachable logic that responds to events and coordinates
  components.
- A **Script asset** is reusable code referenced by a behavior and executed by
  the capability-scoped [Creator Runtime](./CREATOR_RUNTIME.md).
- A **Trigger/action** connects an event to one or more operations without code.
- A **Prefab** is reusable configured content stored in the personal Inventory.
  It captures one object or an active Parent / Attachment subtree and can be
  placed as a detached copy or a linked instance.

This model is deliberately direct and event-driven. It extends GRID's existing
object lifecycle, renderer, asset store, editor, persistence, and multiplayer
messages; it is not a second scene architecture or a per-frame data-processing
framework.

## Serialized form

A component instance is plain JSON:

```json
{
  "id": "804522e8-3bd8-438f-90cd-7a4137494572",
  "type": "audio-source",
  "version": 1,
  "enabled": true,
  "properties": {
    "asset": {
      "hash": "4f2b6d91e82b4acae2b71e7f286e3588ad0ec8c8e465d50ddebf49950eb28ca1",
      "name": "jazz-loop.mp3",
      "mimeType": "audio/mpeg",
      "size": 1842330
    },
    "volume": 0.8,
    "loop": true,
    "autoplay": false,
    "spatial": true,
    "referenceDistance": 1,
    "maxDistance": 18,
    "rolloffFactor": 1
  }
}
```

`id` identifies this particular attachment, not its type. It must remain stable
through save, reload, and multiplayer synchronization so an object can have
multiple components of one type and a trigger can address one unambiguously.
Duplicating an object creates new component and action IDs and remaps self-scoped
references between components on the duplicate. Schema-typed space and external
references retain their original stable targets.

Object component records are stored in `data.components` alongside the
object's existing first-class identity and transform:

```json
{
  "id": "radio-1",
  "type": "core:cube",
  "data": {
    "name": "Radio",
    "position": { "x": 0, "y": 1, "z": 0 },
    "rotation": { "x": 0, "y": 0, "z": 0 },
    "scale": { "x": 1, "y": 1, "z": 1 },
    "components": []
  }
}
```

Space-level records use the same component shape in the `components` array of
the space snapshot. Existing spaces without either array load with no attached
components. World saves and full layer snapshots include the arrays, while the
normal JSON cloning path keeps unknown fields intact.

Only configuration belongs in these records. Loaded scene nodes, audio
elements, playback position, object URLs, caches, pending promises, and
behavior runtime state are transient and must never be written into them.

## Definition registry

`core.components` owns an owner-aware `ComponentRegistry`. A definition may
provide:

- `type` and positive integer `version`
- `displayName`, `description`, and `category`
- optional `keywords`: everyday search words, most relevant first
- optional `essentials`: the property keys shown first, in order; the rest wait
  under **More settings**
- optional `startProperties`: values a newly added component begins with, where
  they differ from `defaultProperties`
- `targets`: `object`, `space`, or both
- `allowMultiple`
- `defaultProperties`
- `propertySchema`, used by both validation and editor controls
- optional `validate(component)` checks
- optional version `migrations`
- optional named `actions`
- optional `runtimeControls` that render transient inspector controls backed by
  named actions
- optional `runtimeScope`: `active` (the default), `visible`, or `background`
- optional declarative `schedule` tasks and transaction-preparation hooks
- optional `createRuntime(context)` lifecycle factory

Runtime scope follows the layer lifecycle. `active` components run only in the
layer the user currently occupies. Presentation components that opt into
`visible` also run while their retained layer is shown as a Space Map overlay,
without making that layer editable, pickable, or part of active physics and
navigation queries. `background` components continue running whenever their
layer runtime is retained, even when it is hidden. Global environment,
interaction, physics, and navigation components remain active-only so
overlaid layers cannot compete for singleton renderer state or affect the
current layer's simulation.

The schema supports text, numbers with ranges, linked slider/number controls,
booleans, alpha-aware colors, choices, assets, three-dimensional direction
controls, behavior selectors, JSON textareas, trigger action lists, two- and
three-axis vectors, animation curves, color gradients, and references. It also
has recursive `struct`, typed `list` and `map`, `optional`, tagged `union`, and
`conditional` nodes. Defaults, validation, migration, cloning, diagnostics,
read-only rendering, and editor controls traverse the same normalized tree.
Unknown fields remain serializable unless a schema explicitly disallows them.
Asset fields are content-addressed manifests, not media bytes.

A field may also declare a `group` label (purely editor metadata, ignored by
validation). The editor renders each group as one collapsible section per
name, in first-appearance order, with ungrouped fields keeping their flat
position between sections. A section whose values differ from their defaults
starts open and carries a small modified marker; the user's open/collapse
choice is remembered for the editor's lifetime. Particle / Effects is the
reference user: its ~40 fields render as Playback, Emission, Shape, Motion,
Color & Size, Rotation, Texture, Placement, and Gizmos sections.

The asset control shows a thumbnail beside the current selection and inside
every picker row: images and videos preview their actual pixels when the
bytes are locally available (rows lazy-load as they scroll into view and a
remote-only asset never downloads bytes for a thumbnail), and every other
kind shows a stable file-kind icon. The picker re-lists files each time it
opens, so a file added since the last look is immediately choosable.

Recursive definitions use child schemas rather than an untyped JSON leaf:

```javascript
propertySchema: {
  source: {
    type: 'optional',
    value: {
      type: 'struct',
      fields: {
        target: {
          type: 'reference',
          targetKind: 'object',
          allowedScopes: ['self', 'space', 'external'],
          required: true
        },
        weights: { type: 'list', items: { type: 'number', min: 0 } },
        labels: { type: 'map', values: { type: 'string' } }
      }
    }
  }
}
```

Canonical references describe `kind` (`object`, `component`, or `space`),
`scope` (`self`, `space`, or `external`), and `state` (`resolved`, `missing`, or
`external`) along with the appropriate stable ID. The schema decides which
scopes are legal and whether a value is required. Legacy `objectRef` strings and
`componentRef` objects remain accepted at their existing fields and normalize
through the same visitor.

```json
[
  {
    "kind": "object", "scope": "space", "objectId": "radio-1",
    "required": true, "state": "resolved"
  },
  {
    "kind": "component", "scope": "self",
    "componentId": "804522e8-3bd8-438f-90cd-7a4137494572",
    "required": false, "state": "missing"
  },
  {
    "kind": "space", "scope": "external", "spaceId": "friend-space",
    "required": false, "state": "external"
  }
]
```

### Structured field types

The canonical value shapes for the structured field types live in
`src/modules/core/components/PropertyValues.js`, which the registry, the
editor, and component runtimes share (`normalizeVector2/3`, `sanitizeCurve`,
`evaluateCurve`, `sanitizeGradient`, `evaluateGradient`, `isValidCurve`,
`isValidGradient`).

**`vector2` / `vector3`** serialize as plain objects of finite numbers:

```json
{ "x": 0.5, "y": 1 }
{ "x": 0, "y": 1, "z": 0 }
```

Schema options: `min`, `max`, and `step` apply to every axis. The editor
renders one row of linked X/Y/Z number inputs and commits the whole vector as
a single property change.

**`curve`** serializes as an ascending key list over normalized time:

```json
[
  { "t": 0, "v": 0 },
  { "t": 0.4, "v": 1, "inTangent": 2, "outTangent": 0 },
  { "t": 1, "v": 0.2 }
]
```

`t` is clamped to 0..1 and must ascend; `v` must be finite. Optional
`inTangent`/`outTangent` are slopes (dv/dt); a segment with tangents on either
end evaluates as a cubic Hermite spline and otherwise interpolates linearly.
Evaluation outside the keyed range clamps to the end values; zero- and
one-key curves evaluate to `0` and the single key's value respectively.
Schema options: `minValue`/`maxValue` bound `v` during validation and set the
editor's vertical axis labels (default 0..1). The editor is a canvas strip:
drag keys (the world previews live while dragging and the change commits on
release as one undo entry), double-click empty space to add a key, and
right-click a key to remove it. The last key cannot be removed — a curve
needs at least one — and a cancelled drag restores the original keys.

**`gradient`** serializes as 1-32 ascending stops of serialized hex colors:

```json
[
  { "t": 0, "color": "#ff8800" },
  { "t": 1, "color": "#2244ff80" }
]
```

Colors use the shared `#RRGGBB` / `#RRGGBBAA` form, so alpha survives the
same way it does for `color` fields. `evaluateGradient` lerps the RGB
channels and alpha between neighboring stops and returns a serialized color
string. The editor shows the gradient over an alpha checkerboard, drags stop
handles along the bar (the world previews live while dragging and the change
commits on release), adds a stop with the interpolated color when the empty
bar is clicked, and edits the selected stop with an exact position-percent
input plus the standard color+alpha control; the last stop cannot be
removed.

**`objectRef`** is `null` or a non-empty stable object ID string (at most 128
characters). The editor offers a searchable dropdown of objects in the active
space by display name, type, and shortened ID; `(none)` commits `null`, and a saved ID that no
longer resolves stays selectable marked `(missing)`.

**`componentRef`** is `null` or an object addressing a component:

```json
{ "componentId": "804522e8-3bd8-438f-90cd-7a4137494572" }
{ "objectId": "radio-1", "componentId": "804522e8-3bd8-438f-90cd-7a4137494572" }
```

`componentId` is required and non-empty; `objectId` is optional and omitted
when the reference targets the record's own object or space. The editor pairs
a searchable object/space dropdown (starting with "This object"/"This space")
with a searchable component dropdown populated from that target's attachments.
Object components can select **This space** to reference space attachments such
as Navigation Mesh. Physics Joint body references, navigation mesh references,
and Behavior Tree perception references show compatible component types.
Type part of a name to filter, use the arrow keys and Enter to choose, or
press Escape to cancel the search. Typing alone does not change a reference.

**`behavior`** is `null` or a behavior type string (the empty string means
"no behavior chosen"). The editor lists the registered built-in behaviors and
preserves an uninstalled saved value marked "(not installed)".

All six types degrade to read-only controls in read-only inspectors.

On attachment or load, the registry clones JSON, applies defaults, migrates
older known versions one step at a time, and validates the result for its
target. A record from a newer version, or from a type whose module is not
installed, is preserved as opaque JSON. The editor shows an understandable
unknown or unsupported warning and does not offer unsafe property editing.
Saving never silently strips that record.

Definitions and behavior types carry the registering module's owner ID.
Unloading that module removes its definitions and tears down its live runtime
instances. A later reload or reinstall reconciles the preserved records and can
activate them again. The component module itself carries owner-tagged
registrations across its own hot reload and rebuilds transient runtimes.

### Transactions and revisions

Every editable target has a content-derived component revision computed from
its serialized component configuration, so it survives save/reload without
storing a runtime counter. Component-only editor history deliberately excludes
live object transforms: physics, animation, and legacy Spinner presentation
must not make an otherwise unchanged component graph stale. When a transaction
explicitly supplies a related object patch, its transaction revision includes
the captured supported object state as well and rechecks that full revision
through preparation, reconciliation, and commit. Obtain that matching revision
with `getComponentRevision(target, { includeObjectState: true })` or
`getComponentsWithRevision(target, { includeObjectState: true })`, then pass it
as `expectedRevision` alongside `objectPatch`. Editor mutations submit their
expected component revision; a stale editor receives a
`COMPONENT_REVISION_CONFLICT` with the expected revision, actual revision, and
current authored snapshot instead of overwriting newer data.

`components.api.applyComponentTransaction(target, operations, options)` accepts
an ordered, bounded batch of `add`, `insert`, `replace`, `remove`, `move`,
`enable`, and `set-properties` operations. The optional related object patch is
validated with the same command. Asset preparation and definition preflight run
before the live swap; validation, runtime reconciliation, and one space/network
destination commit then form the accepted boundary. The Component editor wraps
the complete before/after graph in one undo entry.

Changed runtime setup is awaited before the destination commit. Existing
resource-owning runtimes are suspended and fully cleaned up before the isolated
candidate starts; the accepted candidate runtime is promoted without a second
startup. Until promotion, `context.component` and `context.host.components`
contain the candidate while the entity/space's serialized component list stays
at its accepted old revision. Related object patches are validated for the
candidate but become visible only at the single live swap. Setup failure,
synchronous reconciliation failure, or a rejected write restores the authored
graph and reconciles the previous runtimes. Component definitions may use the
transaction preflight hooks and return a cleanup function for staged resources.
Runtimes still must honor the normal lifecycle contract: anything acquired by
`start()` must be released by `destroy()`, because undeclared external side
effects cannot be reversed generically. Live suspension, candidate setup, and
failed-candidate teardown share the bounded staging deadline and abort signal;
disposing an accepted staging lease gives teardown a fresh bounded deadline, so
a never-settling `destroy()` cannot hang a transaction or module reload.

`restoreComponentsSnapshot()` and `setComponentEnabled()` are asynchronous and
must be awaited; both cross the same runtime/preflight boundary. The explicit
`setComponentEnabledSync()` compatibility method exists for legacy callers that
cannot await. It rejects edits that require asynchronous preparation and should
not be used by new UI or module code.

### Editor hint: `runtime-enum`

A string property can declare `editor: 'runtime-enum'` plus a `runtimeOptions`
key to populate its inspector dropdown from live component runtime state
instead of a static `options` list:

```js
clip: { type: 'string', editor: 'runtime-enum', runtimeOptions: 'clips' }
```

The editor reads `getComponentRuntimeState(target, componentId)[runtimeOptions]`
— an array of strings or `{ value, label }` objects — and renders a select
from it. The saved value stays selectable even when the runtime list does not
contain it (shown as `(not in list)`), the control re-polls every ~500ms and
repopulates only when the list actually changes (never clobbering an open
dropdown or focused input), and it degrades to a plain text input while the
runtime exposes no options so authoring is never blocked. Components opt in by
returning the option array from their `getEditorState()`, e.g. Model Animation
exposes `{ clips, activeClip, playing }`.

The hint also works inside `list`, `struct`, and `map` values, so a repeated
field can pick from live runtime state. Mesh Renderer, Reflection / Light Probe,
and Shader Asset use a list of `runtime-enum` strings backed by `slots` for
material-slot selection, replacing hand-written selector JSON. A nested control
renders once rather than re-polling; it rebuilds with the rest of the card.

### Editor hint: `objectRef`

A property that already stores an object id as a plain string can adopt the
reference picker without changing its serialized shape or its component version:

```js
parentObjectId: { type: 'string', editor: 'objectRef', label: 'Parent object' }
```

The control lists the active space's entities by display name, type, and
shortened id, and adds a **Pick** button that resolves the id by clicking the
object in the world. A string-typed field keeps committing `''` for "no object"
while a true `objectRef` field commits `null`, so adopting the hint never
rewrites saved data. Parent / Attachment and Portal / Spawn Point use it.

A component whose own sentinel means "this object" declares it so the value
stays a named choice instead of appearing as a missing reference:

```js
targetObjectId: { type: 'string', editor: 'objectRef', selfValue: 'self', selfLabel: 'This object' }
```

### Editor hint: `bitmask`

Three.js render layers are bits 0-31 of an integer. Authoring that as a decimal
means computing `1 + 8 = 9` to mean "layers 0 and 3", so an integer property can
declare `editor: 'bitmask'` to offer the bits directly:

```js
layerMask: { type: 'integer', editor: 'bitmask', min: 1, max: 2147483647 }
```

The control renders numbered checkboxes with an **All** / **None** pair and a
readout of the composed value; the stored property stays an integer. It composes
unsigned, so bit 31 round-trips as a positive number rather than a negative
signed read, and it refuses a mask below the schema's `min` instead of writing a
value the runtime would clamp back — `None` is disabled when a layer is
required. `bits` narrows the count below 32. Render Light, Mesh Renderer, Render
Layer / Visibility, and Camera use it.

### Conditional field visibility

A field may declare `visibleWhen` so the inspector only offers settings that do
something. The leaf form matches one sibling property:

```js
angle: { type: 'number', visibleWhen: { property: 'type', equals: 'spot' } }
range: { type: 'number', visibleWhen: { property: 'type', oneOf: ['point', 'spot'] } }
```

`allOf` and `anyOf` take arrays of those conditions when a field depends on more
than one property. Render Light uses this so shadow settings appear only when
shadows are enabled *and* the chosen light type can allocate a shadow map at
all — a record that enabled shadows as a spot light and was later switched to a
hemisphere light keeps `castShadow: true`, but the settings no longer apply:

```js
visibleWhen: {
    allOf: [
        { property: 'castShadow', equals: true },
        { property: 'type', oneOf: ['point', 'spot', 'directional'] }
    ]
}
```

Visibility is presentation only. A hidden field keeps its serialized value, and
validation, migration, and cloning ignore `visibleWhen` entirely.

### Editor gizmos

Components that occupy space the renderer does not otherwise draw — a light's
emission point, a projection volume, an arrival point, a motion path — expose a
`showGizmo` boolean and build their helper through
`src/modules/core/components/ComponentGizmos.js`. Shared builders cover wire
boxes, wire spheres, wire rectangles, direction arrows and cones, polyline
paths, pose markers, and camera frustums.

`createComponentGizmoController(context, { build, resolve, host, property })`
owns the lifecycle. A helper is shown when its `showGizmo` property is true
**or** while its card is focused in the inspector, so opening a component
reveals what it occupies without editing the object. `build` returns the
Object3D; the optional `resolve` returns the world `{ position, quaternion }`
for helpers that must stay in world units under a scaled or sheared host;
`host` defaults to the object's mesh and is overridden by space components and
by helpers authored in world coordinates. A builder that throws yields no
helper rather than failing the component runtime.

Every helper is tagged by `tagComponentGizmo`: raycasting is disabled, bounding
boxes are emptied so selection boxes, Go To framing, and name tags stay on
authored geometry, and `renderOrder` puts it above the scene. Helpers that
follow a moving host re-derive their placement from `updateFrame`, which
requires the runtime to set `needsUpdate = true`.

Current users: Light, Render Light, Trigger Volume, Collider / Walkable
Surface, Audio Source, Particle / Effects, Decal, Reflection / Light Probe,
Camera, Portal / Spawn Point, Space Spawn Point, Transform Animator, and
Parent / Attachment.

### Runtime lifecycle

For each enabled, valid attachment, `createRuntime(context)` may return an
object with these hooks:

- `start()` for lazy setup
- `update(component, previousSnapshot)` when persistent configuration changes
- `handleEvent(name, event)` for event-driven work
- `destroy()` for deterministic cleanup
- `updateFrame(deltaTime)` only when the runtime explicitly opts into updates
- `getEditorState()` for a small JSON-cloneable inspector snapshot such as
  elapsed and duration values; this state is read-only and never persisted

Scheduled work uses the fixed order `fixed`, `update`, `late-transform`,
`rig-pose`, `pre-render`, the renderer call, `render-adjacent`, and `events`. A definition or
runtime may provide declarative `schedule.tasks`; each task names its phase,
method, stable ID, and optional `before`/`after` edges. Cycles and
phase-contradicting edges reject registration with an actionable error. Legacy
`needsUpdate`, `updateFrame`, and numeric `updatePriority` values map onto
compatible phase tasks so existing components keep their relative behavior.
Ready tasks use explicit UTF-16 code-unit ordering rather than host locale
collation. A `replace: true` registration may replace only a task with the same
owner and component instance, so an ID collision cannot take over foreign work.

The shared fixed clock has a bounded catch-up count, pause, time scale, dropped
time reporting, and an interpolation alpha. Fixed tasks receive `fixedDelta` and
`fixedTick`; variable and render-side tasks receive the interpolation alpha but
must own any previous/current state they choose to interpolate. Component
simulation runs at `core.components`' ordinary module-update slot, after entity
updates. The engine then calls the renderer after every pre-render task and
before render-adjacent work, once all module updates have finished. Pausing
freezes fixed, update, late-transform, and scheduled-event delivery while
pre-render and render-adjacent presentation may continue with a zero delta.

Tasks are dirty-driven unless they explicitly request continuous work. They can
declare visibility or distance sleep and an update rate, and can deliberately
`markDirty`, `sleep`, or `wake` through their runtime context. An explicitly
declared events task uses the bounded queue and wakes its target by reason unless
it declares `wakeOnEvent: false`; an event that cannot run remains queued.
Promise-returning tasks do not overlap by default. A task must explicitly set
`allowOverlap: true` when concurrent invocations are safe. Standalone tasks
registered through `registerScheduledTask` must provide `owner: grid.moduleId`
and put the returned disposer in `ctx.use()`; ownership removes them on module
unload and carries still-live foreign registrations across a core.components
reload.
Legacy `handleEvent` delivery remains immediate for compatibility and does not
silently change semantics. Per-instance, per-type, per-space, and global CPU,
declared or runtime-reported GPU-unit, scheduled-event, and queue budgets bound
scheduled work.

Core parent attachments must update their structural poses every frame, so they
are exempt from CPU deferral and CPU strikes. Their measured CPU time remains in
profiler timings and instance usage, but does not consume the shared type, space,
or global CPU pools: those pools budget work the scheduler can defer. This keeps
required transforms from starving later sky, render, and event updates. GPU,
event, and queue limits still apply.

Only the **per-instance** budget measures a task's own appetite. Type, space and
global are pools shared with every other component in the scene, and being
refused a share of one says nothing about the task that was refused, so the two
outcomes are deliberately different:

- **Refused by a shared pool: deferred.** No strike, no disable. The task keeps
  its queued events and is paid the time it missed on its next run, so a
  postponed animation advances at the right speed instead of running slowly.
  Every phase without dependency edges rotates where it starts serving each
  frame, so an oversubscribed layer runs *everything* at a reduced rate rather
  than running part of it at full rate and starving a fixed tail forever. Watch
  `budgets.deferredLastFrame` in the profiler snapshot for this.
- **Over its own instance budget: struck.** Strikes must be consecutive within
  `strikeDecayFrames` and still disable a task at `disableAfter`, which is what
  contains a genuine runaway. That disable is probation rather than a verdict:
  the task keeps its subscriptions and is re-admitted after `probationFrames`
  with an exponential backoff and per-task jitter, up to `maxProbations`. That
  run is un-estimated and its measurement *replaces* `profile.averageMs`
  rather than blending into it — a blended run barely moves an average built
  over many frames, so the stale figure would reject the task again without
  executing it and burn the remaining probations on evidence it never
  gathered. A task that keeps overrunning still converges to off.

A disable from a **fault** (a throwing runtime) or an explicit `setEnabled`
still aborts the task's signal and clears its queue, and only an explicit
disable survives a hot reload.

`components.api.getComponentProfile(id)` and
`getComponentProfilerSnapshot()` expose phase/type/space/instance timings,
counts, states, wakes, sleeps, budgets, asset leases, declared particle/draw/GPU
usage, event queues, and reported network cost. Each editor card shows a compact
status and its toolbar opens the managed Component Profiler window for aggregate
and per-instance inspection. CPU time is measured; GPU/draw/particle/network
values are runtime-reported accounting, not hardware GPU timestamps or packet
capture.

Disabling or removing a component calls `destroy()`. Removing an object tears
down all of its component runtimes before the object's existing visual cleanup.
Changing spaces detaches the previous space runtime. Dependencies such as the
asset, audio, or file module can be hot-reloaded: affected runtimes suspend,
release resources, and rebuild when the dependency returns.

Runtime setup may be asynchronous. Implementations must tolerate removal or a
new generation winning while an asset is loading, and release any lease or
reference obtained by the stale generation.

Use `context.resolveAsset(asset, propertyName)` for content-addressed files and
keep its returned `referenceId` for as long as the runtime uses the asset. Call
`context.releaseAsset(referenceId)` when replacing or no longer using it. The
manager releases unresolved failures immediately and retains a teardown
backstop for disable, removal, reload, and object deletion; it does not discard
references before an in-place `update()`, so lightweight visibility or settings
changes can keep parsed models and media alive.

Shared component assets use the space named in their signed file grant when
requesting peer-to-peer transfers, including before entry and for background
layers. The provider still checks that grant and the visitor's access to the
space. Shared files and component configuration do not require public URLs;
external JavaScript requires the separate module review described below.

## Built-in vertical slice

### Model

The `model` component attaches to an object and resolves a content-addressed
model through `core.files` and the shared `core.assets` model loader. GLB/GLTF
is preferred for general models; VRM uses the same single-file glTF pipeline
for avatar assets. OBJ, STL, ordinary and Gaussian PLY, FBX, SPZ, SPLAT,
KSPLAT, SOG, and RAD are also supported by GRID. Gaussian assets use one shared
scene renderer so splats from separate files sort together. Current SPZ version
4, legacy SPZ versions 1-3, authored coordinate systems, antialiasing metadata,
and spherical harmonics through degree 4 are retained.

A modelling application's own project file — `.blend`, `.ma`/`.mb`, `.max`,
`.c4d`, `.skp` — is **not** one of those and never will be: these are
serialized internal state whose layout tracks the application's own data
structures and changes between releases, so opening one would mean
reimplementing a large part of that application. GRID recognises them
(`isSourceModelType` / `describeSourceModelType` in `files/FileTypeSupport.js`)
and names the export to run instead of failing with "unsupported format".

The guidance appears only where someone tries to use a project file **as a
model** — dropping one onto a model asset slot, or reaching the model parser.
Adding one to a space says nothing: a `.blend` is an ordinary file and belongs
in a space like any other, and a notice on every drop would be telling users
off for storing their own work. Prefer `.glb` over `.gltf` on export: GRID
stores one content-addressed blob per asset, so a `.gltf` would arrive without
its `.bin` and texture sidecars.
Models load lazily, are cloned from a reference-counted cache, retain skeleton
support, and are tagged for the existing selection/raycast path. The component
can show or hide the imported model, choose Auto/Y-up/Z-up source orientation,
fit and center it, hide the object's base visual, and apply component-local XYZ
offsets and rotations. Presentation controls multiply authored material opacity
and can enable wireframe or double-sided rendering. These operations update the
leased model in place and do not reparse the asset. Source-axis correction and
local transforms stay inside the component and never rewrite the object's world
transform. The same configured byte and vertex-or-splat safety limits used by ordinary
model files also apply to component models. Replacement, disable, removal, and
object deletion restore the base visual and material state, release the cache
lease, and dispose component-owned resources.

The ordinary object remains the main editing surface: identity, transform,
color, and file-specific controls stay on the first **Properties** tab. A Model
component adds a model capability to that object rather than turning it into a
second kind of object. Existing version 1 Model records migrate without an
orientation correction so saved spaces retain their previous appearance; new
attachments default to Auto.

The glTF pipeline decodes Draco-compressed geometry, KTX2/Basis compressed
textures, and meshopt buffers. Decoder assets are checked in under
`public/decoders/draco/` and `public/decoders/basis/`, so optimized
marketplace GLBs work fully offline. Every `GLTFLoader` Grid constructs — the
Model component, file-object previews, the model viewer, and the `core.assets`
URL cache — comes from `createModelGLTFLoader()`
(`src/modules/core/assets/ModelAssetLoader.js`) and shares one decoder set.
That factory also registers VRM support, including MToon materials and the VRM
runtime used for humanoid constraints, look-at, and spring-bone updates. Since
a VRM controller refers to the exact bones it was parsed with, full-model VRM
leases are independently parsed and disposed instead of cloning a cached
controller onto a different skeleton.
KTX2 transcoding needs the live renderer: `core.assets` calls
`configureModelLoaders({ renderer })` at startup and after scene reloads;
until then a KTX2 texture fails its individual load with an explicit message
rather than aborting the whole parse.

`castShadow` and `receiveShadow` (default true) let imported meshes
participate in the scene's shadow maps via the same fast path as
opacity/wireframe — no asset reload. `scaleMode` chooses `fit` (legacy
default — longest dimension normalized to `fitSize`) or `native`, which keeps
authored units multiplied by `scaleMultiplier` (0.001–1000) — e.g. `native`
at 0.01 for centimeter-authored sources.

### Object Light

The `light` component adds a Three.js point, spot, or directional light under
an object's visual root. Color, intensity, and local XYZ offset apply to every
mode. Point and spot lights also expose range and distance decay; spot lights
add cone angle and penumbra; spot and directional lights share a local XYZ
direction vector. A zero direction safely falls back to downward. The
component allows multiple instances so one object can compose several lights.
Point lights can show their range, while spot and directional lights can show
their direction and cone. Directional modes also provide a compact 3D direction
control in the component card, backed by the same normalized XYZ values stored
in the component.

Changing the light type replaces only that component's light and target nodes;
other property edits apply in place. Disable, removal, object deletion, module
reload, and type replacement detach both nodes and release any shadow maps that
Three.js may have allocated. Light nodes are not meshes and do not interfere
with object selection.

### Billboard

The single-instance `billboard` component visually keeps an object upright and
yaw-facing the active local camera. Auto orientation recognizes ordinary image
file objects, whose preview plane is authored flat, and rotates that surface
upright before facing it toward the user. Authors can override the source as
flat or already upright and add a yaw offset for assets whose front direction
differs.

Billboarding runs after the ordinary object transform update and never mutates
the serialized object rotation. Disabling, removing, or reloading the component
restores the latest authored rotation. This makes the setting local-view
correct for every client while normal object persistence and synchronization
remain unchanged.

### General Object Rotation

Every object's ordinary **Properties** tab keeps the original **Spinner**
toggle, which tumbles around X and Y at its legacy fixed speed. Separate
**Rotate X**, **Rotate Y**, and **Rotate Z** toggles add continuous spin around
any combination of the object's own axes, sharing one **Rotate speed** control
that has both a slider and an editable number input. These remain first-class
object properties rather than components so ambient motion is available without
attaching behavior. All of them persist and duplicate, and follow the normal
multiplayer property-patch path. The serialized flag for the Y axis is `rotate`,
which predates the X and Z toggles (`rotateX`, `rotateZ`), so existing spaces,
prefabs, and patches load unchanged.

Ambient rotation and bobbing are both presentation state: they move the rendered
mesh without touching the serialized transform, so an animated object never
drifts its saved pose. Parent / Attachment resolves them as offsets inside the
attachment frame at every level of the chain, so a parented object keeps
spinning and hovering no matter how deeply it is nested, and a spinning or
bobbing parent carries its descendants with it. Both are suspended while a
transform gizmo owns the mesh so the gizmo's write-back cannot absorb the offset
into the real transform.

### Object Movement Lock

Every object's ordinary **Properties** tab also includes **Lock movement**.
The same state is available from **Edit → Lock Drag Movement** (or **Unlock
Drag Movement**) in the object's right-click menu. It prevents accidental
pickup/carry dragging, including the title-bar drag of a window placed in the
space, while deliberate Move and Transform tools remain available as a recovery
path. In a mixed selection, locked objects stay anchored while unlocked objects
the user may modify continue to move.

The lock is serialized with the object, duplicated and captured by the current
single-object Prefab snapshot, synchronized through the multiplayer property
patch, and preserved when files or folders move through expanded-folder
metadata or the inventory.

### Resizable

The single-instance `resizable` component grants an object a dedicated
**Edit → Resize** action while the component is enabled. Resize uses local X/Y
handles for width and height and keeps the object's depth unchanged, which
makes it suitable for ordinary image and video file objects as well as Media
Screen image, video, PDF, and web surfaces. Scaling the host keeps already
loaded media and web content alive during the gesture.

**Preserve proportions** is the default mode and keeps the starting X:Y ratio;
**Free width and height** allows independent planar scaling. Configurable
minimum and maximum scale bounds prevent a handle drag from collapsing or
exploding the object. Each completed drag creates one ordinary transform undo
entry and uses the existing persistence and multiplayer transform path. If the
component is disabled, removed, made invalid, or reconfigured during an active
drag, the unfinished drag is cancelled immediately. Free Transform and the
numeric Scale fields remain deliberate authoring tools even without this
runtime capability.

### Audio Source

The `audio-source` component attaches to an object or a space. It supports an
audio asset, volume, loop, autoplay, spatial mode, full-volume distance,
playback radius, and distance falloff. Object audio uses GRID's shared Three.js
listener and a positional node when spatial mode is enabled. Space audio is
ambient and therefore non-spatial.

Media elements and spatial nodes are lazy: they are created for autoplay or a
play/toggle action, not merely because the component exists. `play`, `pause`,
`stop`, `toggle`, and `seek` are registered component actions. Once playable
media is loaded, the expanded component card shows elapsed and total time with
a seekable progress control; playback position remains transient. Spatial
object audio can optionally show its full-volume and maximum-distance spheres.
Cleanup pauses media, clears its source, disconnects and removes the audio node,
revokes temporary URLs, and releases the file reference.

**Synchronize playback** is enabled by default. In an owned space the layer
owner publishes a sparse authoritative transport clock, and visitor commands
pass through the existing mutation-permission boundary. Followers align position
to network time without receiving audio frames. A local autoplay block keeps the
desired shared position and retries after a user gesture; mute, accessibility,
listener, mixer, and spatial presentation choices remain local. Turning the
option off restores per-client playback. A visitor hydrating an already-playing
source seeks to the resolved position at its current gain instead of replaying
the source's fade-in; a later shared play edge still applies the authored fade.

### Space Lighting

Select **Sky → Procedural atmosphere** to generate a seamless linear-HDR sky
without an asset. Its visible sun follows the existing directional light (the
opposite of the ray-travel vector). Sun height blends daylight, sunset and night;
haze, brightness, cloud coverage/detail and sun diameter are editable. Enable
**Sky reflections and ambient light** to also use it as the PBR environment.
Ambient hemisphere intensity/color remain independently editable. Clouds use an animated procedural volume approximation; direct
sun intensity remains authored separately from sky brightness. The GPU-generated HDR panorama is cached until its sky settings change. While
cycling, the sky updates at up to 30 Hz and a smaller PBR lighting panorama is
refreshed once per second to bound reflection-filtering cost.

Select **Sun position → Time of day** for a 0–24 hour slider (6 sunrise,
12 noon, 18 sunset). **Animate day / night** advances from that starting time;
**Full day length (minutes)** controls the complete 24-hour loop. The sun path
can rotate around the horizon. Direct sunlight fades out below the horizon and
ambient fill falls to a small night floor. The sky adds twilight, a moon and
stars. The layer owner publishes a timestamped sky-clock baseline at 2 Hz. Visitors
extrapolate using Grid's shared network clock, including late join and reconnect;
backgrounded owners publish the age of their last presented phase. Authored
clock edits reset the baseline and stale configurations are rejected. Existing
replication authority and provenance rules apply. Restored runtime baselines
preserve phase where available; a fresh owner runtime starts at the authored
time. Plaza has no fixed owner and retains local playback. Manual sun direction
remains available in Manual mode.

The moon has its own synodic cycle (default 29.53 game days), starting lunar age,
orbit inclination, ascending-node rotation, angular diameter, and visibility.
Its changing elongation shifts moonrise relative to sunrise. Illumination comes
from the relative sun/moon directions, producing crescent, quarter, gibbous and
full phases; the moon can be visible in daylight. The perspective sky shades the
moon at screen resolution, with procedural maria, crater relief, and a curved
terminator. Its texture frame follows the orbit continuously through the zenith.
Sun and moon discs fade per pixel through the same below-horizon band as the
atmosphere, rather than being clipped at the geometric horizon.
Sun and moon diameter sliders cover the common range up to 5 degrees; number
fields accept up to 179 degrees for oversized skies. No image assets are required.

**Simulate eclipses** enables disc-overlap solar eclipses (partial, total, or
annular), a corona near totality, and matching sunlight/ambient dimming. Near
full moon, an Earth-shadow approximation adds a soft penumbra and reddish umbra.
Starting day of year and year length move the lunar node alignment through
eclipse seasons. These effects use the shared sky clock and authored angular
diameters. This is an artistic orbital model with an approximate Earth shadow,
not a date/location astronomical ephemeris.

The procedural atmosphere supplies a separate cool directional moon light.
**Moon shadows** enables a separate lunar shadow map, respecting the viewer
shadow quality setting. Shadow contrast fades with the available moonlight,
including on the ground shadow catcher. **Full moon light intensity** is scaled by illuminated phase, horizon visibility,
and lunar eclipse shadow. **Night visibility floor** supplies faint indirect
fill and sky-reflection radiance even at new moon; set it to zero for darker
nights. These are artistic exposure controls rather than physical illuminance.
Cloud coverage reduces direct sun/moon light and ambient fill according to
**Cloud light attenuation**. The moving cloud field also occludes the visible
sun and samples density toward the sun and moon to reduce their direct light.
Cloud optical thickness controls exponential absorption through a bounded,
three-sample procedural cloud volume. Sun and phase/eclipsed moon lighting use
light-facing density probes for self-shading and forward-scattered edge light;
Cloud backlighting adjusts its strength. The same optical-depth calculation
attenuates direct scene lights. Dense clouds hide the HDR celestial discs.
This is a lightweight sky-volume approximation, not a weather simulation or a
camera-traversable cloud volume. This does not project spatially varying
cloud shadows onto the ground. **Animate clouds**, **Cloud speed**, and **Cloud wind
direction** move the cloud field using the shared clock, including with the
day/night cycle paused. **Cloud evolution speed** changes the relative motion of
noise octaves so formations billow and dissolve independently of wind. It defaults
to 0.015 per real second; zero keeps fixed shapes. Turning off **Animate clouds**
stops both wind and evolution. Evolution, visible absorption, and direct-light
occlusion all sample the same field at the shared clock position, including when
wind speed and day/night cycling are zero. Editing animation settings restarts
the shared preview clock.

An enabled Space Skybox, including its fallback color, takes precedence. Disable
that component to show the atmosphere; its media and settings are retained.
With **Sky colors → Custom sky gradient**, the gradient editor colors the visible
atmosphere: the left edge is the horizon and the right edge is overhead. Add or
remove color stops, drag their positions, and use stop alpha to reveal the natural
day/night atmosphere underneath. **Gradient height °** sets the elevation where
the final color is reached, allowing narrow horizon bands as well as broad sky
gradients. Colors interpolate in linear light and are affected by sky brightness,
exposure, and eclipse dimming. Opaque stops keep their authored colors through
the day/night cycle; clouds, the sun, moon, and stars retain their own shading.

**Full 360° sky** continues the upper atmosphere and cloud field into the lower
hemisphere instead of fading to dark ground. The atmosphere mirrors across the
horizon; celestial bodies keep their actual directions and can be seen below
the horizon. This is a background presentation option, not a change to physical
sun/moon light direction or intensity. **Lower-half color overlay** works in
either mode: choose a color, opacity, and angular edge softness. Opacity zero
reveals the sky and one covers it, including clouds and celestial bodies. Zero
edge softness produces a sharp horizon. The overlay only blends below the horizon.

These controls also affect the generated reflection/environment texture when
**Sky reflections and ambient light** is enabled; they do not overwrite the
separate **Ambient sky color**, **Ambient ground color**, or **Sun color** settings.
Existing atmospheres retain natural colors, hemisphere coverage, and no overlay.
**Cloud colors → Custom cloud colors** adds independent **Lit cloud color** and
**Cloud shadow color** pickers. They color illuminated faces/backlit edges and
ambient cloud interiors respectively, while retaining cloud density, absorption,
sun/moon illumination, and day/night/eclipse dimming. These choices do not recolor
the atmosphere or change the scene light colors. Natural cloud lighting remains
the default.
Turning off/removing Space Lighting releases its generated texture, and stale
runtime cleanup cannot remove a replacement sky. Existing spaces default to
**Background / authored skybox** so this feature does not replace saved looks.

The `space-lighting` component is the space's world-lighting panel. Its ambient
sky and ground colors provide orientation-aware fill, while its directional sun
illuminates the whole space from one authorable yaw/pitch direction. Ambient
intensity, sun intensity, and exposure use linked sliders with live preview;
color fields also preview while the native picker is being dragged. Lowering
ambient intensity makes the sun tint and shadows more pronounced. The sun can
be disabled without losing its authored color, intensity, or direction.

New attachments preserve the exact lighting direction and appearance that
legacy spaces receive without a component. Version 1 components are migrated
from the former key-light XYZ position into an equivalent normalized sun-ray
direction, so existing spaces do not rotate their lighting. The component also
controls tone mapping, sun shadows, the ground shadow catcher, and distance
fog. It is space-only and single-instance. Attach `light` components to objects
for local point, spot, or additional directional sources.

`core.scene` owns the actual lights and publishes token-guarded apply/reset
operations. Each component runtime uses an opaque owner identity, so cleanup
from a replaced runtime cannot reset a newer space's lighting. The component
suspends before a scene reload, resets the old scene, and reapplies after the
replacement scene loads. Disabling the component or leaving the space restores
the legacy defaults.

### Grid & Floor

The `space-grid` component controls the active space's ground presentation. It
can hide or show the grid, customize ordinary and center-line colors, choose
the footprint size and tile count with linked sliders and number inputs, show a
solid-color underlay, and tile optional content-addressed media. A circular
footprint clips the lines and uses the square footprint's side length as its
diameter. Because grid lines and the underlay are independent, authors can make
a texture-only floor, draw lines over a texture, draw lines over a solid color,
or hide the ground presentation entirely. When all three are enabled, the
underlay remains visible through transparent parts of the image and the grid
stays above both layers.

Turn on **Infinite floor** to keep walking beyond the original edge. **Grid
side length** sets the repeat distance for both lines and media. For example,
a side length of 100 with 50 tiles gives two world units between lines.
Center lines stay at the world origin. Turning the option off restores the
previous square or circular footprint. The visible surface follows each camera.
Collision extends across all X and Z coordinates, including locations far
from every camera. As elsewhere in the world, floating-point precision limits
how small a movement can be represented at extreme coordinates.

The footprint also bounds Walk Mode and physics collision and the ground shadow
catcher. Walking beyond a square edge or the circular rim starts a fall; authored
platforms below zero can catch the player. Shadows stop at the same edge as the
floor layers. Hiding grid lines or media does not remove collision, and floor
shaders do not deform the collider. Without a Grid component, the default floor
is a 100-unit square. Object Move, dragging, and Free Transform allow negative
heights, with the usual snap and undo behavior.

The floor accepts still images, animated GIF/APNG, and video, all tiled by the
same repeat control. Video floors carry the shared media transport used by
Media Screen and Space Skybox: autoplay, loop, mute, volume and speed are
authored, transport position is aligned for visitors through the space
authority, and local playback permission stays local. `play`, `pause`, `stop`,
`toggle`, `seek`, `replay`, `set-rate` and `set-loop` are exposed as component
actions, and a scrub control appears for video. Animated GIF/APNG frames are
decoded explicitly through `ImageDecoder` where available and aligned to the
authority's presentation phase, with a mounted-image fallback at a bounded
local cadence on runtimes without it. PDFs and HDR/EXR panoramas do not
classify as floor media — those belong to Media Screen and Space Skybox.

An authored surface shader can also run on the floor. It uses the same bounded,
content-addressed shader assets as the Shader Material component — declared
uniforms with typed per-space overrides, `gridShaderTime`/`gridShaderDeltaTime`
resolved from the shared presentation clock, blend/depth presentation, and an
`expectedHash` pin — and it is gated by the same default-off **Custom shaders**
setting. A viewer who has not enabled it never compiles the GLSL: the shader
falls back to the plain floor, or hides the floor image layer when the asset
declares the `hidden` fallback. The shader draws on the floor image layer, so
that layer renders even when no image is assigned; `gridUv` is the floor's own
UV and `transformed.z` displaces the plane upward.

The grid, texture, and underlay are coplanar scene resources with explicit
depth offsets, keeping their ordering stable at shallow and distant views
without relying on tiny height differences.

New attachments exactly match GRID's legacy 100-by-100 helper: visible lines,
`#444444` center lines, `#222222` ordinary lines, and no solid underlay. The
component is space-only and single-instance. `core.scene` owns the unselectable
helper and floor meshes behind a token-guarded apply/reset API, and lends the
floor surface material to the current owner only; the component installs and
exactly restores its shader hook and never disposes the material. The component
runtime owns any decoded texture, video element, frame decoder, temporary
object URL, and asset reference. Media and shader load on independent
generations, so a broken image cannot cancel a working shader and a blocked
shader cannot hide a working floor. Stale async loads are discarded, and
disable, removal, space changes, scene reloads, and file reloads restore the
legacy floor without letting old cleanup overwrite the active space.

### Space Skybox

The `space-skybox` component applies a content-addressed equirectangular image,
animated image, HDR/EXR panorama, or video as a space background and keeps a
configurable fallback color visible while media resolves or when it is
unavailable. GIF/APNG animation uses explicitly selected decoder frames when
`ImageDecoder` is available; videos expose autoplay, loop, mute, volume, and
playback-rate settings. It is space-only and single-instance. The runtime uses
the ordinary component asset-reference path, loads lazily, rejects stale async
generations, and owns its texture, media element, object URL, and reference
cleanup. The scene only borrows the resulting texture.

Video transport synchronizes by default through the layer-owner playback
adapter. Play/pause/seek/rate/loop state may arrive before local bytes, then the
eventual video seeks to the current shared position. GIF/APNG frame selection
uses a sparse authority phase with exact bounded delay tables; different LAN
server clock offsets are re-anchored locally rather than compared directly.
Autoplay permission remains a local browser decision. `syncPlayback` and
`syncVisualTime` provide explicit local opt-outs. A mounted HTML-image fallback
cannot seek its browser-owned animation and therefore remains local cadence.

Disabling or removing the component, leaving the space, or reloading its scene
or file dependencies deterministically restores the default background.
Still-image HDR/EXR and ordinary equirectangular images may provide environment
lighting; six-face cubemaps and animated/video environment lighting remain out
of scope.

### Camera Effects

`space-camera-effects` is a single-instance space component that applies a
color effect to the local user's view of the 3D world. Built-in choices are
None, Vignette, Grayscale, Sepia, Pixelate, Scanlines, and Chromatic
Aberration; an intensity control blends the processed result back toward the
original frame. The effect applies only to the WebGL world canvas, so Grid's
DOM windows and controls remain readable.

`core.scene` owns the `EffectComposer`, render targets, and the fixed
RenderPass -> ShaderPass -> OutputPass pipeline for the one active local
camera. The space component lends it serializable configuration through an
opaque runtime token. A stale runtime therefore cannot reset its successor's
effect. The pipeline is lazy: None, zero intensity, a local opt-out, and spaces
without this component all retain the ordinary direct-render path without
allocating composer resources.

Custom GLSL is an inline fragment-body MVP, not an unrestricted post-process
stack. The body may read `uv`, `originalColor`, `uTime`, `uDeltaTime`,
`uFrame`, `uResolution`, `uCameraNear`, `uCameraFar`, and `uIntensity`, sample
`tDiffuse`, and write `color`. Grid wraps it in the existing fragment `main`
and intensity blend. Source is capped at 16 KiB of UTF-8, and blank bodies,
preprocessor directives, second `main` functions, loops, `return`, `discard`,
direct framebuffer/depth writes, image stores, and unbalanced wrapper braces
are rejected. Validation performs GLSL escaped-newline splicing before it
checks tokens, so those restrictions cannot be bypassed across physical lines.
The fullscreen effect material is compiled in isolation before the first
composed frame, so a broken material in the world is not attributed to the
camera pass. On a camera-pass compile or render failure the composer is
disposed, the component reports the bounded diagnostic, and that client falls
back to direct scene rendering until the configuration changes or the user
retries it.

Every user can turn **Space camera effects** off in their local Visual Effects
settings. This changes only that user's rendering; it does not edit the
space's synchronized component. When camera effects are allowed, built-in
presets need no further consent. Custom source is preserved but blocked unless
the user explicitly enables **Custom shaders**, a separate local setting that
defaults off and also governs Material Surface custom bodies. The current pass
has no depth, normal, or motion texture and cannot be ordered with additional
passes. See
`docs/VFX_AND_SHADERS.md` for the two shader contracts and ownership boundary.

### Ordinary Video Autoplay

Ordinary Video objects expose a persistent **Autoplay** property beside Loop
and Bezel. When enabled, the video makes one lazy playback attempt after it
appears. A remote video may retry once when its verified transfer completes;
there is no polling or per-frame retry loop. The setting follows object
snapshots, duplication, world saves, and multiplayer property patches.

Unmuted autoplay remains subject to browser policy. When Chromium rejects it,
the object records a transient blocked state, the Properties view and play
overlay show that state, and manual Play remains available. A user gesture
clears the blocked state rather than causing the automatic path to retry.

### Interaction

An enabled `interact` Trigger makes its object interactive by itself. The
optional `interaction` component, shown as **Interaction Settings** in the
editor, remains useful when an object needs shared interaction configuration
without a trigger of its own. Both use an **Interaction label** such as “Turn
radio on/off”; no public editor field asks authors to understand the internal
term “prompt.” The label appears in the object's context menu. **Activate
with** chooses **Single-click** or **Double-click** (the existing default).
Interaction Settings overrides the gesture of the primary labelled Trigger;
all Interact actions on that object share it. The first click activates a
single-click object once, and the remaining native double-click events do not
activate it again or open the object's legacy default. Dragging, media buttons
and Shift/Alt selection retain their editing behavior. Context-menu, API and
XR interactions continue to dispatch the same event independently of the click
choice. Both components use GRID's existing hit-testing, without a competing
global pointer handler.
An interact Trigger's **Available to** setting is serialized as
`audience: "everyone" | "owner"`. Owner-only triggers are filtered before the
context menu or double-click affordance is exposed, so synchronized private
controls do not appear as inert actions for visitors.

**Cyberdeck → Settings → UI → General → Selection Appearance → Highlight
interactable objects** is an optional local preference, off by default. It
outlines the object under the pointer, or under the center crosshair in mouse
look, using the selected-object outline color. Enabled Interaction components,
interact Triggers available to the viewer, and interactable portals qualify.
The active space's Users component can force these hover outlines off with
**Disable interaction highlighting**. This applies to everyone, including the
owner and admins, without changing personal preferences or interaction behavior.
Disabling the rule or leaving the space restores the viewer's preference.

### Trigger / Actions

The `trigger` component evaluates its actions in authored order. The initial
event is `interact`; the event representation can also carry named messages.
Supported operations are:

- play, pause, stop, or toggle an Audio Source
- enable, disable, or toggle a component
- set a property declared by the target component's schema
- invoke any named action exposed by a target component, with optional JSON
  arguments
- emit a named message/event

The editor shows the list as one sentence, such as "When clicked, turn on or off
Light on Lamp." The first menu of each action offers what the components on this
object can do, by name; optional JSON arguments are under More. A new action
starts with something useful that is already on the object, or a wait when there
is nothing. Dropping a component from another object's Properties window on an
action points it at that object. The editor never picks the trigger itself as a
target, because one click would then switch it off for good: with nothing else on
the object to act on, it asks for another object. Choosing the trigger by hand
still works, for a button that works once. New triggers start with a single click
(`activation: 'single-click'`); saved triggers keep their own setting.

A typical radio trigger is:

```json
{
  "id": "radio-trigger",
  "type": "trigger",
  "version": 1,
  "enabled": true,
  "properties": {
    "event": "interact",
    "prompt": "Turn radio on/off",
    "audience": "everyone",
    "actions": [
      {
        "id": "toggle-radio-audio",
        "type": "toggle-audio",
        "target": {
          "kind": "component",
          "objectId": "self",
          "componentId": "radio-audio-source"
        }
      }
    ]
  }
}
```

Because this trigger listens for `interact`, the radio needs no separate
Interaction Settings component. The serialized `prompt` key is retained for
backward compatibility, while the editor consistently presents it as
**Interaction label**.

`objectId` accepts `self` or an explicit stable object ID. Component operations
also require the stable component ID and verify that the component belongs to
the addressed object. The target object form leaves room for additional target
kinds without changing existing records. Action values are JSON; a
`set-property` action cannot bypass the registered schema. Generic component
actions are checked against the target definition. Their invocation trace is
bounded to 32 entries and rejects cycles, so a Timer cannot recursively fire
itself forever.

Triggers can listen for `enter`, repeating `stay`, and `exit` in addition to
interaction and messages. Those events are produced by Trigger Volume for the
local player. A target-free `wait` action pauses the current ordered action
list for up to 24 hours. Waits are lifecycle-owned: editing, stopping, or
removing the source component aborts the delay before a stale next action runs.

## Creator component pack

### Trigger Volume

`trigger-volume` adds invisible box or sphere bounds around an object. It
dispatches local-player `enter`, interval-driven `stay`, and `exit` events to
components on that object, supports local offsets, can filter for Walk Mode or
Fly Mode, and has a re-entry cooldown. Authors can temporarily show a
non-pickable wireframe volume while positioning it. Occupancy, cooldown, and
stay clocks are transient per client; only the authored bounds, interval, and
visibility preference persist.

### Timer / Sequence

`timer-sequence` runs an ordered action list after an initial delay. It may
repeat at an authored interval, stop after a maximum run count, and autostart.
Its `start`, `stop`, `reset`, and `fire` actions let another Trigger, State
Machine, or Timer coordinate it. Teardown clears scheduled and in-flight work,
and action execution preserves authored order.

### State Machine

`state-machine` provides named states, initial variables, conditional
transitions, and state-enter/state-exit/transition action lists through a
form-based editor. State renames update initial/from/to references atomically;
variable renames update transition conditions. The serialized format remains
plain versioned JSON for compatibility, but authors no longer edit raw JSON.
It can react directly to interaction, enter/exit, and named message events.
Callable actions set or toggle state, reset, set a variable, or fire a named
transition. Current state and variables are transient authoritative runtime
state from the layer owner; followers apply them without replaying action lists.
The authored machine definition persists and synchronizes separately.

### Transform Animator

`transform-animator` interpolates an object's position, Euler rotation, and
scale from its authored base through an optional ordered waypoint path. The base
is the object's current authored pose when the component starts, so adding it to
an object that was already moved, rotated or scaled leaves it in place. Each
waypoint has position, rotation, scale, duration, and easing; an empty path
retains the compatible single relative/absolute target. It supports
linear/ease-in/ease-out/ease-in-out timing, looping, ping-pong, autoplay, and
`play`, `pause`, `reverse`, `toggle`, `reset`, and `finish` actions. `toggle`
starts toward the target from the authored base on first use, returns toward
the base from the target, and reverses smoothly from the current pose while
moving. This is suitable for native door/window triggers without a custom
module. Use a Parent / Attachment hierarchy rooted at the hinge to move the
leaf, handle and trim together. Per-frame animation
does not create persistence or network churn. Deliberate reset and finish
actions commit once through the existing transform path; automatic endpoints
stay local so a relative autoplay animation cannot accumulate its offset after
every reload. Generic space persistence also reads the animator's authored
baseline rather than its current presentation frame, preserving the original
position, Euler rotation, and non-uniform XYZ scale across crashes and restarts.
At a non-looping endpoint and each loop/ping-pong endpoint, it runs the authored
`onComplete` action list, emits `component:transform-animation-complete`, and
sends the chainable `transform-animation-complete` component message.

**Synchronize playback** is enabled by default. The layer owner sends sparse
play state, phase, direction, cycle, and transport revision rather than per-frame
transforms. Followers predict play, pause, reverse, and toggle for presentation and
reconcile to authority samples; reset, finish, and completion action lists remain
authority-owned. Turning synchronization off keeps the animator local.

### Collider / Walkable Surface

`collider-walkable` lends an invisible box or sphere boundary to Walk Mode.
Bounds can block horizontal movement and upward passage, provide a walkable
top, or do both.
Walking slides along blocked axes, steps onto low surfaces, lands on authored
platforms, and retains the legacy y=0 floor when no collider is underneath.
Collider records are numeric transient scene data, follow live object
transforms, and never enter raycasting or serialized snapshots. Box dimensions
are measured in the object's rotated frame; ground, ceiling, physics queries,
and optional helpers follow that orientation, including sloped surfaces.
Nonuniform scale and local offsets are applied before rotation. Sheared parent
transforms use a conservative enclosure in the rotated frame.

### Portal / Spawn Point

`portal-spawn` can provide its own interaction affordance or be invoked by a
generic component action. It teleports the local user to coordinates, another
object plus an offset, or coordinates in a specific user's layer, with an
optional arrival yaw. A layer destination consists of an owner public key and a
layer ID; when the owner is left blank it resolves to the portal object's owner,
so layer `0` naturally means that owner's home layer. Remote travel uses the
normal owner-authoritative layer-entry request and a portal never grants or
raises permission to enter its destination. `set-spawn` stores a durable
personal spawn only for a layer owned by the current user; `return-to-spawn`
validates that ownership again before switching and teleporting. Portal
activation moves no world objects and clears pre-teleport camera momentum.

### Space Spawn Point

`space-spawn-point` is a single-instance space component that places each local
user at the configured position and yaw when they enter that space. Its editor
keeps the coordinates directly editable and provides **Set to current
location** to capture the author's current camera position and facing direction
in one persisted, synchronized update. Editing the point does not move users
who are already in the space; it takes effect on their next entry.

Arrivals land on the authored point exactly. Only when that puts someone inside
another person's avatar does `core.presence` step them aside, 2.5 or 4.5 metres
away: the newcomer moves during the first eight seconds, and two people who only
discover each other later resolve it by moving one of them. Walk mode refuses a
step through a solid collider or off a ledge. Flatland and XR are left alone. See
`src/modules/core/presence/ArrivalSeparation.js`.

### Users

`space-users` is a single-instance space component that controls local movement
for every user when they enter the space. **Starting mode** is a mutually
exclusive Fly Mode or Walk Mode choice. It selects the mode on entry without
preventing the user from switching afterward. Editing the choice affects the
next entry rather than changing the mode of users already in the space.
**Enforce mode** can be None, Fly Mode, or Walk Mode. Fly Mode and Walk Mode
take effect immediately and keep every local user in that mode while they
remain in the space; None leaves movement switching unrestricted.

**Use custom movement physics** is off by default, so existing spaces keep the
viewer’s normal movement settings. Enable it to apply these settings to every
user in the active space, including the owner and admins. Changes apply during
movement immediately; disabling the toggle, disabling the component, or leaving
the space restores normal movement without changing saved viewer preferences.
Overlay spaces do not contribute movement settings.

| Setting | Default | Allowed range | Applies to |
| --- | ---: | ---: | --- |
| Run speed | 6 | 0–100 | Walk Mode and Flatland |
| Sprint speed | 15 | 0–100 | Walk Mode and Flatland |
| Crouch speed | 2.4 | 0–100 | Walk Mode |
| Fly speed | 6 | 0–1,000 | Fly Mode, horizontal and vertical |
| Fly sprint speed | 15 | 0–1,000 | Fly Mode, horizontal and vertical |
| Jump speed | 5.5 | 0–100 | Walk Mode, upward launch speed |
| Gravity | 16 | 0–1,000 | Walk Mode, downward acceleration |
| Movement acceleration | 10 | 0.1–100 | Movement and stopping response rate |

Speeds use world units per second. Gravity is a positive downward magnitude in
world units per second squared; zero adds no falling acceleration. Jump speed
zero removes upward jump motion. Movement acceleration is the velocity response
rate per second: higher values reach the target speed and stop faster. These
settings control user locomotion, while world-object gravity remains under the
physics settings. Walk Mode uses the same gravity and jump settings with the
native capsule controller and its fallback collision path. Fly Mode and Flatland
do not gain gravity or jumping from these settings.

**Reset after falling** is off by default. When enabled, a falling Walk Mode
user whose feet pass below **Fall reset distance** beneath world ground (Y=0)
returns to the active space’s enabled Spawn Point, or the default entry position
(0, 5, 10) if none exists. The distance defaults to 100 world units and can be
edited from 1 to 1,000,000. Grounded users on below-floor platforms, Fly Mode,
Flatland, and overlay spaces do not trigger recovery. Recovery clears movement
and keeps the current movement mode; like entry placement, it still works when
voluntary teleportation is disabled. Disabling the toggle stops recovery checks.

**Disable teleport to spawn** blocks manual return-to-spawn actions, including
the map's world-origin fallback. **Disable teleportation** also blocks Go To,
`goto` / `go` / `teleport` / `tp` commands, and portal actions. Admins and the
space owner bypass both settings. Automatic spawn placement on space entry
still works. Both settings default to off and apply only from the active
layer's enabled Users component, with role and policy checked on each action.

**Block placing files** prevents user placement of files and folders, including
OS drops, clipboard paste, Inventory placement, and copies. **Block spawning
objects** prevents all user-created world objects, including files, drawings,
Prefabs, and duplicates. **Block selecting objects** disables click and box
selection, selection in Objects, pickup dragging, and XR grabs. Buttons, media playback,
existing objects, world loading, and component-driven spawning still work.
All three blocks default to off. **Exempt owner and admins from editing blocks**
defaults to on; turn it off to apply these rules to everyone. Space settings
remain accessible so the owner/admin can undo the policy. These rules do not
delete files from Inventory or storage. The layer owner also checks placement
requests from visitors, including when that layer is not currently loaded.

**Block custom animations** and **Block built-in emotes** independently prevent
users from playing imported animations or Grid's built-in gestures on their own
avatars in the active space. Both default to off and apply to everyone, including
the owner and admins; the editing-block exemption above does not exempt emotes.
Buttons, slash commands and local previews obey the rules. Enabling a block stops
matching playback and cancels pending loads; it never removes saved animations,
changes their parameters, or prevents imports and library editing. Locomotion,
live tracking, text-only `/me` actions and animations on world models (including
AI Dev avatars) are unaffected. Space modules forcing animation on players is a
separate capability and is not provided by these settings.

### Empty helpers and bone anchors

New **Empty Object** placements include **Empty Helper**, with local axes, box
or sphere markers, a world-unit size, and a visibility toggle. Existing saved
empties are unchanged; add Empty Helper from their Components tab if needed.
Helpers do not add geometry to object bounds or create collision surfaces.
Use empties as pivots, prop sockets, light/effect origins, trigger hosts, or
parents for an assembly.

For a placed VRM or skinned model, choose **Create bone anchors** on its Model
component or object context menu. This creates one ordinary empty per loaded
bone (up to 512) in one undo operation, skips existing anchors, and leaves the
imported skeleton and skin together. Model-file previews support the context
menu too. `bones list [objectId]` lists loaded targets; `bones create [objectId]`
creates the same anchors for a selected or named model. Anchors nest under the
nearest imported parent bone, with skeleton roots under the model/user. Their
**Rig model** keeps the original source, so hierarchy nesting does not apply
bone transforms twice. The default/manual Objects view preserves imported
sibling order; explicit manual ordering and other sort modes remain available.

Creating or recreating bone anchors or joint controls places direct bone-following
props under the matching helpers in Objects. Choosing **Create bone anchors**
also moves props from joint controls to their matching anchors; **Create joint
controls** moves them back to matching controls. Both helper sets stay available,
and existing helpers are reused. This works when some destination helpers are
missing, and repeating the same Create adds no duplicates or history.

Switching preserves exact position, rotation, scale, component IDs, and prop
subtrees. Creation and prop parenting share one Undo step. Disabled prop
bindings remain disabled. Props under other authored parents and pose/IK drivers
keep their hierarchy. Props restored under joint controls keep their bone
binding, so they follow the final posed bone even when a blended FK control or
unreachable IK target has a different gizmo position or rotation.

The Model component's **Bones** dropdown offers **As authored**, **Show all**
and **Hide all**. Show all draws the loaded skeleton and reveals created FK/IK
joint helpers; Hide all hides those helpers and their pick targets without
pausing the rig or changing its pose. Create a pose rig first when a model has
no editable joint objects. As authored keeps each helper's individual display
setting. Opening a specific helper's component card can still reveal it for
inspection. Prop sockets and bend poles retain their own display settings.

The Objects window has a separate **View → Bone objects** filter. It changes
only that viewer's hierarchy listing. Hidden or filtered bone entities remain
in `core.entities` and `core.ui.inspectActiveWorld()` with the same IDs,
permissions, component bindings and transforms. Modules and AI Dev can still
inspect or edit them. World inspection exposes bounded `bone` metadata
(`modelObjectId`, stable `key`, and `mode`) and can search by bone key or model
ID as well as name/type/ID. Neither display option is an access restriction.

In **Parent / Attachment**, select the model as **Parent object** and choose a
**Parent bone**. Blank follows the object origin. VRM humanoid references use
stable names such as `humanoid:leftHand`; extra skin bones and other glTF rigs
use node paths so duplicate bone names stay distinct. Position, rotation and
scale fields are offsets inside that bone's current frame. Parent props, lights
or effects to the anchor through the ordinary hierarchy. These anchors follow
the rendered pose after skeletal controls and VRM constraints. Dynamic rigid
bodies still own their own simulation and should not also be treated as visual
bone followers.

**Create pose rig** on the same Model component or object context menu creates
another set of empties, nested like the imported joint hierarchy. `bones rig
[objectId]` does the same. Existing followers and controls are counted separately,
so creating either set again skips its existing bones. Each control keeps the
original model in **Rig model** even when its hierarchy parent is another control;
this avoids applying the imported joint hierarchy twice.

The same Model component offers **Remove bone anchors** and **Remove joint
controls**. Each removes only the corresponding generated set as one undoable
operation, including helpers created by earlier Grid versions. Undo restores
their IDs, offsets, component settings, and original prop parenting. Attached
props are rebound directly to the same bones with exact local transforms,
including offsets from a transformed anchor. Their descendants keep following
those props. Every affected prop must be editable; failed rebinding leaves the
helpers and attachments intact. A helper used as another control's rig model
or IK pole still requires choosing a different source/pole before removal. Imported bones, the model asset, and the other helper set remain.

Select a joint control and use ordinary Move/Rotate/Scale tools or Properties.
**Bone behavior → Pose joint (FK)** applies its local position, rotation and scale
offset over the current animation pose. **Pose blend** blends that offset from
zero to one. Children of the joint move with the skeleton, including separate
attachment anchors and props. **Reset bone offset** restores zero translation and
rotation, unit scale, with one undo entry. Transform gestures preview the rig,
support cancellation, and commit one undoable edit.

For a hand or foot control, choose **IK target (two joints)** and move the empty.
The solver rotates its two parent joints toward that target, preserves limb
segment lengths, and uses the target rotation for the end joint. **IK pole object**
can reference another empty to choose elbow or knee bend direction; otherwise
use the rig-space **IK bend direction**. Out-of-reach targets clamp to limb reach
and report that state. Overlapping IK chains and duplicate controls on one joint
report a conflict rather than combining nondeterministically. IK is applied after
FK and can override rotations of those two parent joints.

**IK target space → Model space (planted)** measures the target offsets from the
placed model origin, independently of its posed or animated bones. Set the foot
targets at the desired stance, then lower the hips with Move: the feet stay at
those targets while the knees bend toward their pole controls. Moving the whole
model carries its targets with it. **Bone offset (follows pose)** keeps the
existing joint-relative behavior. Switching spaces changes the meaning of Local
position/rotation; place the target in the new space before posing.

While a rig joint is selected, the gizmo toolbar shows **Pins** for the left and
right hands and feet that have enabled humanoid IK controls. Click a limb to
toggle **Pinned** (stays at its target while hips move) or **Free** (follows the
body). Each toggle preserves the current target position, rotation and scale,
commits one undoable edit, and retains the existing pose blend and knee/elbow
pole. The buttons update after undo/redo and other component edits.

**Set Start** saves the whole rig’s current authored pose, including FK joints,
IK targets, blend weights, pin states and referenced empty bend controls.
**Reset Pose** restores that starting pose as one undoable action. Both commands
use the existing component edit/permission path; an interrupted reset rolls
back its accepted edits when their revisions and permissions still match.
The starting pose persists on a rig control and addresses members by bone key,
so it travels with a complete rig in saves and prefabs. Object placement,
model bindings, helper appearance and bone-following attachments keep their
current configuration. Set Start again after adding or removing rig controls.

Posing requires permission to modify both the control and its model. It runs
after animation, before VRM constraints/springs and before attachment followers;
VRM runtime time advances once per frame. Disabling or removing controls restores
the animation pose. Controls bind to placed models, including skinned islands
kept together by Unpack. A placed-model source stays independent of presence;
a user avatar can explicitly expose its own rig through its Avatar properties tab.
This implements FK and two-joint IK, not a full DCC constraint stack, automatic
ragdolls, or animation baking. Bone controls require TRS transforms; a world edit
that would require shear is rejected so its helper cannot disagree with the rig.

Bindings and offsets persist as component data and survive model reloads and
prefab placement. A loading model reports a waiting attachment; missing bones
use the object's saved fallback rather than a different joint. Moving an
anchor to a different object in the hierarchy removes its bone binding and
preserves its world position. No animated bone matrices are saved each frame.

### Parent / Attachment

`parent-attachment` visually composes one object's mesh from another object's
world transform and an authored local position, rotation, and scale. Nested
attachments work across stable object IDs in the active layer; missing parents
and direct or indirect cycles are reported on the component. The child
object's ordinary serialized transform remains its exact fallback, so disable,
removal, or parent loss restores it without rewriting persistence each frame.
When rotated non-uniform scaling makes a deeper world-preserving local transform
contain shear, Grid stores an internal exact local matrix alongside the editable
TRS fields. Editing those fields returns the attachment to the ordinary TRS path.

A resolved world transform can also contain shear that no position/rotation/scale
triple can express — a rotating ancestor with non-uniform scale is the common
case. The runtime writes that exact matrix straight onto the child's visual root
instead of a lossy decomposition, so a nested child no longer wobbles or breathes
as the ancestor turns. Ordinary poses keep using automatic matrix composition,
and reclaiming the pose (component removal, an editor gesture, an unparent)
restores it.

Each update refreshes the render-parent ancestry and the child's own subtree.
Unrelated scene branches are left for the normal render pass, keeping large
assemblies inexpensive while updating attached descendants in the same frame.

An attached object still animates itself. Ambient Spinner and Rotate spin,
behaviors, the Transform Animator, and the scripting transform API all move an
object by writing a live transform over a serializable base; the runtime applies
only that delta, inside the attachment frame, at every level of the chain. So a
parented object spins around its own axes while still following its parent, and
authoring paths continue to resolve the authored pose so a transient animation
frame can never be baked into a saved local transform.

That split is deliberate: transform gestures edit the authored pose, so grabbing
an object whose ancestor has ambient rotation enabled shows the hierarchy at its
authored rotation for the duration of the gesture and resumes the ambient spin on
release. A grab-and-release that moves nothing leaves the stored local transform
byte-identical, which is what keeps a spinning assembly reload-stable.

The Objects window presents this relationship as an indented hierarchy. Drag
one row onto another to parent it, drag onto empty list space to unparent it,
or select several rows and drag them as a batch. Grid creates or updates the
Parent / Attachment components and computes new local transforms so the moved
objects do not jump in world space. These hierarchy edits participate in the
normal permission, persistence, synchronization, undo, and redo paths.

### Model Animation

`model-animation` discovers clips on an attached Model component or ordinary
model file object. A blank clip name uses the first clip; status text lists
available names after loading. It supports speed, repeat/once/ping-pong loop
modes, cross-fades, autoplay, and `play`, `pause`, `stop`, `toggle`, and
`restart` actions. The shared model loader preserves glTF animation clips on
cached templates and their skeleton-safe lease clones.

The `clip` property uses the `runtime-enum` editor: the inspector dropdown is
populated live from the runtime's `getEditorState()` (`{ clips, activeClip,
playing }`), while the stored value stays a free-text string so a saved name
missing from the current list is preserved. `speed` accepts −8..8; negative
speeds play in reverse (a reversed one-shot starts from the clip's end). When
a non-looping clip finishes, the component runs its `onFinished` action list
(the same validated no-code operations as Trigger/Timer/State Machine) and
emits an `animation-finished` component message so message triggers can
chain. The `play` action accepts optional `{ clip, fadeSeconds, speed }` and
`restart` accepts `{ clip }`: transient overrides for the current playback
only — authored properties are never mutated, and editing `clip` or `speed`
clears the matching override.

**Synchronize playback** is enabled by default. The layer owner publishes the
active clip and a sparse authoritative phase/direction clock; a follower can
apply it after the model finishes loading without receiving animation frames.
Only the authority runs `onFinished` and its message chain. Shared clip changes
use deterministic hard cuts because sparse state does not encode mixer blend
weights, warp state, or transition start instants. Turning the option off keeps
clip playback local and preserves authored cross-fades.

### Text / Sign

`text-sign` creates a canvas-backed, raycast-tagged sign with wrapped multiline
text, alignment, font size, foreground/background colors, background opacity,
world size, and local offset. Each object may host multiple signs. An optional
yaw billboard makes a sign face the local camera without mutating the object's
authored rotation. Color alpha is combined with the sign's authored opacity.

With `autoSize` on, the sign fits its text: lines wrap at about 22 letter
heights, `fontSize` sets the height of the letters in the world, and `width` and
`height` are ignored. The lower edge stays still and the sign grows upward. New
signs start this way. Signs saved without `autoSize` keep their set size.

### Material / Surface

`material-surface` non-destructively clones and restyles the object's base and
late-loaded model materials. It supports multiplicative tint and opacity,
added emissive color, optional roughness and metalness overrides, wireframe,
and double-sided rendering. Component-owned signs and particles opt out. On
disable, replacement, model disposal, or teardown, temporary clones are
unwrapped and disposed while exact original material pointers are restored.

**Material slots** narrow which materials the component touches, using the same
picker, the same selector shape, and the same `slots` runtime option key as Mesh
Renderer, Reflection Probe, and Shader Material. An empty list means every
material on the object, which is what the component did before slot targeting
existed. A slot the component does not target keeps its authored material
exactly, including any shader hook the source installed.

Two switches make the component able to state a material rather than only adjust
one, which is what an imported glTF material needs:

- **Use exactly this color** uses the tint as an absolute color instead of
  multiplying the authored one. A multiplier cannot express a
  `baseColorFactor` over an arbitrary source material.
- **Replace the model's own glow** uses the glow color as authored and keeps
  **Glow strength** in the material's own `emissiveIntensity` instead of
  folding it into the color, so an authored emissive strength survives a round
  trip. The default additive path still normalizes intensity to 1 and combines
  both terms in rendered space.

Version 3 adds those three properties. The v2 migration writes defaults that
reproduce version 2's appearance exactly: no slot selectors, both switches off.

Two optional glow settings are off when a saved record does not have them:

- `glowKeepsColor` stops a strong glow from washing out to white under filmic
  tone mapping. Strength approaches a ceiling set by the hue, and the lit
  surface underneath fades as the glow gets stronger. New components start with
  this on.
- `glowLight` adds one point light in the glow color, because an emissive
  surface does not light the objects around it. It is off for new components
  too, since many real lights slow a space down. The light is removed when the
  glow is black or has no strength, and when the component stops.

Slot ids are measured relative to the object's own mesh. They were previously
measured from the scene root, and because Grid's scene is flat every id began
with the host object's index among its scene siblings — so a saved selector
stopped matching whenever an unrelated object was added or removed anywhere
before it. Mesh Renderer, Reflection Probe, and Shader Material share the fix.

Six texture map slots layer onto the override clones: **Albedo** (sRGB),
**Normal** (+ strength 0–5), **Roughness**, **Metalness**, **Emissive**
(sRGB; a black emissive base is lifted to white when a map is assigned so the
map is visible), and **Occlusion** (+ strength; the texture's UV `channel` is
forced to 0 so meshes without a second UV set still darken). Maps load once
per slot through the component asset pipeline (reference-counted,
generation-guarded, cached outside the per-frame reconcile), re-apply after
every authored-material resync, follow the authored material's `flipY`
convention so glTF-imported models are never upside down, and skip materials
that lack the slot. **Tiling X/Y** and **offset X/Y** apply to every loaded
map without reloading images.

A **Transparency** mode (default `inherit` = the previous opacity-driven
behavior) adds explicit paths: `opaque` forces solid rendering, `cutout`
discards pixels below the **Alpha cutoff** while staying in the depth-writing
pass (opacity/tint-alpha still scale the tested alpha, enabling dissolves),
and `fade` forces alpha blending even at full opacity.

Version 2 adds a **Surface shader** mode without replacing the authored
material or its PBR lighting path. Presets include Hologram, Energy Pulse,
Scanlines, Iridescent Flow, and Posterized Light, plus Custom Only. Grid first
runs an authored material's own `onBeforeCompile` hook, then injects the preset
and optional custom statements immediately before Three.js's opaque output;
tone mapping, color conversion, and fog still run afterward. A deterministic
program-cache key includes the selected preset and custom source. The same
hook is applied to late-loaded model meshes, and teardown restores the exact
original material pointers and hooks.

Custom surface statements may read `gridTime`, `gridDeltaTime`,
`gridIntensity`, `gridLocalPosition`, and `gridUv`, and may modify
`outgoingLight` or `diffuseColor.a`. Authored custom source is preserved but
blocked unless that user enables the default-off local **Custom shaders**
setting; built-in surface presets remain active without that consent. Source
is capped at 4,096 characters. Validation performs GLSL escaped-newline
splicing before comment/token checks and rejects preprocessor directives,
`main`, loops, `return`, `discard`, direct framebuffer/depth writes, and braces
that are unbalanced or would close Grid's wrapper block. This is a bounded GLSL
extension point, not a shader graph or a security/performance sandbox: syntax
errors and expensive loop-free expressions can still fail or burden a client's
GPU. It exposes no author-defined uniforms, texture inputs, vertex body,
includes, or reusable shader assets yet. Version 1 attachments migrate to
Standard Surface mode, preserving their previous appearance.

### Media Screen

`media-screen` places an image, video, selected PDF page, or web address on an
object surface. File sources use content-addressed component asset references;
images and PDFs become owned textures, while video adds autoplay, loop, mute,
volume, speed, and generic playback actions. Contain, cover, and stretch fit
modes share authored size, local position/rotation, opacity, background color,
double-sided controls, optional bezel visibility, image/media alpha
transparency, plus an optional **Replace base visual** toggle. Enabling
transparency hides the bezel backing so transparent pixels reveal the world;
the separate opacity control still fades the whole screen. Still images are
downsampled to a 2048-pixel maximum dimension before GPU upload and skip mipmap
generation so large source files do not consume unbounded world texture memory.

Video screens expose a live elapsed/total-time progress control in their
expanded component card and can seek without persisting playback position.
Background color alpha is combined with the screen's authored opacity.
Video transport synchronizes by default through a sparse layer-owner adapter.
Play, pause, stop, toggle, seek, replay, rate, and loop changes use signed
permission-checked commands; late joiners restore the current position rather
than restarting autoplay. Missing local bytes and browser autoplay consent stay
local, so a blocked client can join the shared clock after a gesture without
stopping other viewers. `syncPlayback: false` keeps a screen deliberately local.
Animated image screens use a separate sparse authority phase. GIF/APNG delays
are read from bounded timing metadata, while WebP/AVIF sequences use the first
decoded frame duration as a deterministic uniform fallback. ImageDecoder
runtimes therefore select the same frame after late join or cross-server
reconnect. A mounted HTML-image compatibility path cannot seek and stays on its
local browser cadence; `syncVisualTime: false` explicitly chooses local timing.

Web sources use the UI module's managed CSS3D surface layer and may be made
non-interactive while the object is being selected or transformed. They run in
a credentialless, no-referrer sandboxed iframe. Serialized space data never
loads a web origin automatically: every client must choose **Load website** on
the surface first. Scripts default off and remain separately author-controlled;
same-origin privileges are never granted, and a site's own frame policy may
still refuse the embed. UI reload tears down and rebuilds these surfaces. PDF
rendering uses the same lazy legacy PDF.js build, packaged HTTP runtime assets,
and bounded startup policy as the managed file viewer.

### Particle / Effects

`particle-effects` (version 4) is a Shuriken-lite CPU emitter rendered as one
point-sprite batch. Color and size use
Tier 2 field types: **`colorOverLife`** is an alpha-aware gradient sampled per
particle from an interpolated lookup table, **`sizeOverLife`** is a curve
(min 0), and the old forced end-of-life fade is the explicit **`fadeOut`**
boolean. Saved v1 components migrate automatically — `startColor`/`endColor`
become a two-stop gradient, `startSize`/`endSize` a two-key curve, scalar
`gravity` a vector, and `fadeOut` is forced on — so existing content renders
identically.

**Emitter shapes** (`shape`): `point` (legacy default), `sphere`,
`hemisphere`, `box`, `circle`, and `cone`, with `shapeRadius`,
`radiusThickness` (0 = fill the volume, 1 = surface/edge only), `arc`
(azimuth degrees for the radius shapes), and `boxSize`. Point, cone, and box
emit along the authored direction with `spread`; sphere/hemisphere emit
outward from their shell; circle emits radially in its disc. Every shape is
oriented by the authored direction.

**Motion**: `gravity` is a full vector3; `speedVariance`/`lifetimeVariance`
(defaults 0.25/0.2 match the old hardcoded ranges) randomize per particle;
`damping` applies drag; `noiseStrength` + `noiseFrequency` add cheap
pseudo-curl turbulence. **`simulationSpace: 'world'`** parents the points to
the scene root and spawns at the emitter's world transform, so smoke trails
detach and stay put while the object moves (`local` remains the default).

**Rendering**: `blending` picks normal alpha, additive glow, subtractive
darkening, or multiply tinting. Subtractive and multiply fold particle alpha
into their color factors so soft sprite edges, alpha gradients, and lifetime
fades remain gradual. World file-image planes render early and write depth for
visible texels, so per-fragment depth rather than emitter-origin sorting
decides which image/particle surface is in front without forcing particles
above unrelated transparent signs. An optional image
**`texture`** replaces the procedural soft disc (sRGB, loaded through the
component asset pipeline so P2P transfer and blob GC keep working);
`tilesX`/`tilesY` (1–16) turn it into a flipbook whose frame is computed
in-shader from particle progress when `frameOverLife` is on. `startRotation`
(random ±degrees), `rotationSpeed` (deg/s), and `rotationSpeedVariance`
rotate sprites per particle.

**Emission timing**: `duration` (0 = infinite) with `looping`, `startDelay`,
scheduled bursts via `burstInterval` + `burstCount` (the `burst` action still
accepts `args.count`), and `prewarm` to start fully populated. The `start`,
`stop`, `burst`, and `reset` actions stay composable with the no-code logic
components.

Version 3 added an authorable per-emitter random **seed**, **playback speed**
(0 freezes advancement), and Fixed 60 Hz or legacy Per Frame simulation.
Fixed stepping makes a seeded effect reproduce the same particle state when
the same simulated time and action schedule arrive in different render-frame
chunks. In world space it also queues sampled emitter motion and consumes the
matching path slice alongside each fixed step, preserving the ordering of
time-rate and distance-rate emissions across equivalent frame chunking.
`restart` clears live particles and replays the authored seed exactly;
`pause`/`resume` freeze and continue existing particles, while the inspector
also exposes Restart, Pause, Resume, and Burst controls. Pause and playback
speed 0 keep rebasing emitter motion so frozen movement does not create a
catch-up trail, but preserve any fractional distance threshold already earned.
Existing v2 saves migrate to Per Frame timing so their integration behavior
does not silently change; version 3 made Fixed 60 Hz the default for new
emitters.

Version 4 expands the persisted blending enum with alpha-aware subtractive and
multiply modes. Existing normal and additive effects migrate without changing
their authored properties or appearance.

New effects also enable **Synchronize effect timing** by default. The layer
owner publishes sparse deterministic seed/phase, emitting/paused state, and
action edges; each visitor renders its own particles with bounded catch-up.
Live particle arrays are never serialized. Start, stop, pause/resume,
restart/reset, and burst actions therefore line up without turning every
simulation step into a network or persistence write. Authors can disable
`syncPlayback` for a deliberately local effect.

Recent joins replay at most four seconds. An older join restores a compact
generator checkpoint and begins with an empty live pool, so future emissions
and IDs align while particles that were already alive on the authority are
intentionally absent until their remaining lifetime expires.

Prewarm in Fixed mode uses exact 60 Hz steps when a lifetime fits within the
240-step cap (up to four seconds). Legacy Per Frame mode keeps its previous
30 Hz-targeted full-span cadence. Longer prewarm spans are still bounded to 240
steps and approximate the full lifetime with larger steps.

World-space emitters may also set **Particles per world unit**. Grid samples
the thresholds along the emitter's movement segment, rather than clumping the
whole distance burst at the latest transform, which produces continuous trails
from fast-moving objects even when time emission is zero. Distance catch-up is
bounded to 512 particles per rendered frame and consumes excess whole
thresholds instead of building an unbounded backlog. Fixed-step catch-up is
likewise bounded to 30 simulation steps per rendered frame.

**Performance**: particle objects are pooled (no allocation per emit), GPU
buffers are sized to the authored `maxParticles` and re-uploaded only over
the live range, and the hard cap is 5,000 particles (default `maxParticles`
stays 256). Everything is disposed on teardown. Optional non-pickable helpers
show the direction (with the spread cone for shapes that travel along it) and
the emitter volume or estimated travel bounds while authoring.

## Spatial queries and physics

`core.physics` is the shared, bounded CPU foundation for scene queries and
local simulation. It loads after `core.components`, registers one fixed
scheduler task, and exposes owner-scoped APIs for proxies, bodies, joints, and
capsule controllers. Four component definitions bridge authored object data to
that service:

- **Physics Collider**: box, sphere, capsule, convex, or bounded static triangle
  mesh; layer/mask, trigger/walkable, enabled state, and live transform
- **Rigid Body**: static, kinematic, or dynamic body with mass, gravity scale,
  damping, translation/rotation locks, sleep, friction, restitution, and
  rolling resistance; actions Apply Force, Apply Impulse, Wake, and Reset to
  Start Pose (the persisted authored transform, at rest)
- **Character Controller**: kinematic capsule movement with slope filtering,
  steps, grounding/snap, moving-platform deltas, sliding, and teleport reset
- **Physics Joint**: bounded fixed, distance, ball, hinge, or prismatic
  constraints between stable body identities, with spring stiffness and
  damping, optional limits (hinge degrees, ball swing cone, prismatic/distance
  meters), motors, and opt-in collision between the jointed bodies. A zero
  distance rest length keeps the distance at creation

The query service provides ray and segment casts, sphere/capsule/box sweeps,
and sphere/capsule/box overlaps. Queries apply 16-bit layer/mask pairs, trigger
policy, active-layer and permission filters, caller predicates, and stable
distance/ID ordering. Callers may provide a result array for reuse; result and
proxy counts are capped. Proxies carry cloneable object/component/owner/layer
metadata and are registered, updated, and removed by an owner token so module
or component teardown cannot remove another owner's proxy.

The rigid-body world is a substepped XPBD solver with shape-accurate contact
manifolds, real inertia, angular joint constraints, and island sleeping. It
advances at the shared fixed phase, bounds catch-up and its own step cost, sorts
identities before solving, and bounds collision/trigger queues. Only authored component
configuration is persisted. Position/velocity caches, contact pairs, event
queues, controller grounding, and other solver state are transient local state.
See [PHYSICS.md](./PHYSICS.md) for the complete contract and limitations.

## Behaviors and script assets

The `behavior` component is the event-driven logic foundation. It stores a
registered `behaviorType`, a content-addressed `scriptAsset`, or a
`visualGraph`, with configured properties and optional persistent state.
Trusted installed modules may register behavior implementations with:

- `onCreate`
- `onStart`
- `onInteract`
- `onEnter`
- `onExit`
- `onMessage`
- `onDestroy`
- `onUpdate`, only when `needsUpdate: true` is explicitly declared

Create/start, interaction, message, destroy, and opted-in update routing are in
place. Core ships five trusted, configurable starter behaviors: **Spin**,
**Hover / Bob**, **Look At**, **Patrol**, and **Follow Player**. Trigger Volume
produces local-player enter/stay/exit events; attaching a behavior alone does
not synthesize occupancy events.

Behavior implementations receive a constrained API instead of the raw engine:

- read their object, attached components, and configured properties
- read another active object by stable ID and the local player pose
- apply a presentation-only transform to their own object; persistence keeps
  the authored transform and teardown restores it when no later edit superseded it
- invoke supported actions on components attached to the same host
- update schema-declared component properties
- emit named events/messages
- use an ephemeral `runtimeState` object
- read or intentionally replace JSON `persistentState`

Runtime state disappears on teardown. Persistent state follows the normal
component mutation, permission, save, and synchronization path.

### Creator script security

Content-addressed JavaScript and version-1 visual graphs now run in dedicated,
terminable Workers through the clone-only Creator Runtime ABI. They start with
no grants, receive no raw engine/DOM/filesystem/credential/network objects, and
can inspect or change the world only through explicit, quota-bound messages.
Public Tier 10 queries recheck visibility; authored writes are combined into a
Tier 8 transaction with permission checks at every commit boundary. Source,
messages, storage, events, commands, queries, timers, graph steps, and execution
time are bounded. Compilation/runtime diagnostics, logs, state inspection,
pause/resume/restart, version pins, and sequential state migrations are exposed
in the component inspector.

See [CREATOR_RUNTIME.md](./CREATOR_RUNTIME.md) for the exact ABI, graph format,
isolation boundary, quota semantics, and deliberate limitations. In particular,
the Worker host does not claim a browser-engine heap meter or multiplayer
authority; it terminates over-time work before applying its deferred mutation
batch. User code never runs in Electron's main or preload process.

Registered native behavior implementations are still trusted installed module
code. Their constrained in-renderer API remains an authoring contract, not a
sandbox for a malicious installed module.

## Editor

The object inspector includes a Components section. It lists attachments,
searches available types, expands schema-driven property controls,
uses the existing file inventory as an asset picker, toggles enabled state, and
confirms removal. Validation and runtime/asset-loading failures appear on the
component card. Unknown records remain visible with their properties read-only;
records that still have a unique stable ID can be reordered or removed without
interpreting their opaque configuration. Attached components can be dragged
into a new order; the handle also supports the Up and Down arrow keys. The
order is stored in the component array and is the authored order in which live
event handlers are invoked, so reordering remains deterministic after save and
reload. Actions inside one Trigger are awaited sequentially; separate component
handlers begin in order but may finish independently when they perform
asynchronous work.

Focusing the add field lists common components for that target. Typing an
everyday word such as `bounce`, `glow`, or `door` ranks matches by name, then
by the definition's `keywords`, then by its description; category only orders
the full list, which a single space shows. The arrow keys move the highlight,
Enter adds it, and clicking anywhere on a row adds that component. The
Component List window searches the same words. Write `description` for someone
who has not read the source: say what the object will do. `keywords` are never
saved with a component, so they can change at any time.

Drag any number field sideways to change it, or click it to type. Shift is ten
times finer, Ctrl or Command snaps to the field's `step`, and Escape cancels.
`enableNumberScrub` in `NumberScrub.js` only fires the field's own `input` and
`change` events, so bounds, preview, saving, and undo stay with the field.
Numbers, X/Y/Z values, sliders, and colors preview at most every 75 ms while
they change and commit once, as a single undo step. A value refused part-way
is skipped; only a refused final value shows an error. Text previews while
typing only when its schema sets `livePreview: true`, because a half-typed
address or name can start a download or break a reference. Focus stays in
place through the rebuild after a commit, so Tab moves from X to Y to Z.

A card shows its name, an **On** switch, and a **⋮** menu with **Copy**, **Show
details** (type, version, ID, and timings), and **Remove**, which asks first
and can be undone. When a definition lists `essentials`, the card opens with those
settings and folds the rest into **More settings**. A dot marks changed values
inside, and the section opens by itself when the component has an error. A
definition without `essentials` shows every setting, as before. Scheduler
timings appear on the card only when the component has been stopped or failed.

`defaultProperties` fill gaps in saved records, so changing one changes objects
people already made. To give new components a better start, set
`startProperties` instead: the add field and the Component List pass them as
ordinary saved values, and **Reset** returns to them. `addComponent` calls from
code still begin at `defaultProperties`.

A file field lists files from this space and this device, and can take a new
one: **Add a file from this device**, or drop one on the field. The file is
stored without also placing it in the world.

The **⋮** menu of each card has **Copy**, and every object/space component editor has
**Paste**. GRID keeps a reliable in-app copy and also writes versioned JSON to
the system clipboard when browser permission allows it. Paste accepts only an
installed component type compatible with the target and current edit
permissions; it prepares referenced assets, enforces `allowMultiple`, creates
fresh component/action IDs, remaps self-references, and preserves enabled state.

Every editable field with a declared default has a local **Reset** control.
Slider scrubbing applies a throttled live runtime preview and records one undo
entry when the scrub completes. Add, paste, remove, reorder, enable, and property
changes also share the ordinary 100-entry world undo/redo history. Asset slots
accept compatible drags from Inventory or local Grid storage, and object
reference fields can enter a one-click world picker instead of requiring an ID.
Expanding a light, audio/trigger volume, collider, or particle component card
temporarily focuses its non-pickable gizmo; closing or collapsing the focused
card removes that editor-only visualization unless its explicit visibility
toggle remains enabled.

All component color controls pair the native color well with alpha controls.
Opaque values retain the compact `#RRGGBB` form and translucent values serialize
as `#RRGGBBAA`. Components without a meaningful alpha channel, such as emitted
light color, preserve the setting while using its RGB portion in Three.js.
The ordinary object Properties picker and avatar color picker use the same
alpha model; authored opacity is restored after persistence for built-in and
extension entity materials and composes with temporary file availability fades.

Properties windows are pinned to the object they inspect. Opening Properties
for another object creates another independently draggable/placeable managed
window; reopening the same object focuses its existing window. If an inspected
object is deleted, that window shows an unavailable state and reconnects if the
same stable object ID returns through undo or restore. Component disclosure,
add-panel, and search state survive an in-place Properties refresh, and local
component commits coalesce their change notification into one editor render so
editing a value does not flash or collapse the active section.

The Space Map includes a Components tab for the active space. It uses the same
registry, schema controls, statuses, and asset picker. Space permission checks
follow the existing administrator/`space:modify` path. Plaza-wide components
are currently read-only: Plaza object edits use an intentionally unsigned
community replication model, which is not a safe authority model for ambient,
policy, or behavior configuration. Trusted components shipped in the static
Plaza definition may run, but peers cannot replace that list.

## Prefabs (detached, linked, nested, and variant definitions)

**Prefab** is the product term for this feature going forward. The implementation
is still backed by the historical Object Template filename, events, and API
aliases so installed modules and rollback builds remain compatible.

Saving a supported object captures its active, eligible Parent / Attachment
subtree. A version-2 definition contains one root and a parent-first list of
definition-local nodes, local transforms (including an exact matrix fallback for
shear), component records, asset dependencies, recorded internal-reference paths,
declared external references, and derived preview metadata. The selected root is
detached from any source parent;
cross-layer or unsupported descendants are not silently adopted and are listed
as exclusions on the Prefab card. Attachment cycles are rejected. A single object
without hierarchy exclusions may retain the version-1 definition shape.

Saving also captures a rendered preview of the objects that were stored. The
capture clones their live meshes into a detached scene and renders one framed
three-quarter view, so the visible frame is never disturbed and no world
geometry or material is mutated or disposed. The result is a bounded inline
`image/webp` or `image/jpeg` data URL (at most 128x96 and 16 KB, validated on
the way in and out exactly like a world-save preview) stored on the record as
`thumbnail`. It is presentation state: attaching one leaves `updatedAt` and the
revision alone, revision snapshots drop it, and a Prefab card falls back to the
type icon whenever it is absent. A library saved before previews existed grows
one the first time each definition is placed. A new variant borrows its base's
image so its card is not blank, marked `inherited` so the variant's own first
placement replaces it with a capture of its overrides rather than skipping as
though it already had one. **Update Preview** on the card renders again from a
linked instance or from a single selected world object of the same type, and
**Clear Preview** removes it. A capture that is attempted and fails is reported
as an error rather than as a missing source object, and a capture that resolves
after a `core.inventory` reload is dropped instead of written over the
replacement manager's library.

The durable file remains `object_templates_<profile-key>.json`. When a library
contains a version-2 graph, it adds `prefabsVersion: 2` and a `prefabs` array while
continuing to write the top-level version-1 `templates` array as a root-only
compatibility projection. A rollback build can therefore read, rename, remove,
or place the root object. On return to a newer build, a newer compatibility edit
or deletion wins rather than resurrecting stale rich data. Hot-reload state uses
the same rich/preferred plus root-only/legacy split.

The personal Inventory can search, rename, delete, and place a definition
repeatedly. Placement preflights all types, assets, permissions, positions, and
IDs; prepares destination-space asset capabilities; assigns fresh world,
component, and action IDs; remaps internal object/component references; and then
spawns the parent-first graph. Component runtimes are deferred until every object
exists. A failed child spawn removes everything already created. Placement and
its whole-graph removal/restore use one undo/redo entry. Definitions and placement
are bounded to 4,096 objects. Recorded paths provide the fallback for references
whose component definition is temporarily unavailable; ordinary strings are never
treated as references merely because they equal a definition-local node ID.

External references remain stable IDs in the definition and are surfaced on the
Prefab card. `instantiatePrefab(id, position, options)` accepts an
`externalPolicy` of `preserve` (default), `clear`, or `resolve`, plus an
`externalResolutions` map from saved IDs to destination IDs. This is explicit
reference policy; Grid never guesses by object name.

Plain **Place**, double-click, and `instantiatePrefab()` remain backward-compatible
detached placement paths. **Place Linked** or `instantiateLinkedPrefab()` creates a
linked graph. Every linked member persists a definition/node provenance record;
the root additionally owns the stable definition-node-to-world-object map,
component map, source revisions, property overrides, and separate structural
addition/removal lists. These are ordinary serializable entity fields, so spaces,
world saves, reload, reconnect, duplication, and remote snapshots preserve the
link without introducing a second persistence graph.

Definitions have an owner and monotonically increasing revision. The manager
retains the latest 20 source revisions so an offline or restored instance can
compare itself with the exact source it last saw, derive property-granular
overrides, and reconcile to the current definition. Reconciliation preserves
world and component IDs for existing nodes, gives new definition nodes fresh IDs,
does not revive intentionally removed branches, retains opaque/unknown component
records as overrides, and replaces the affected graph atomically before component
runtimes restart. Only instances whose source-revision map contains the changed
definition are considered.

Right-click any linked member to inspect overrides, **Apply**, **Revert**, or
**Unpack**. Apply writes selected patches as a new owner-authorized definition
revision; Revert restores selected definition values or structural branches; and
Unpack removes link metadata without changing the visible graph. Each interactive
operation registers one complete undo/redo transaction. Definition mutation is
restricted to the profile that owns the personal library. Instance reconciliation
uses the existing object modify/delete/spawn checks, then persists and replicates
ordinary owner-authoritative entity changes. Other profiles receive the reconciled
world revision; they do not gain authority to mutate the owner's local definition.
Each definition-driven pass emits `prefab:reconciled` with the affected object
total, instance count, elapsed time, successes, and failures; per-instance graphs
remain capped at 4,096 objects. An individual failure also emits
`prefab:reconcile-error` without stopping unrelated instances.

A definition may contain linked child Prefabs at stable mount IDs. Each mount has
an explicit parent node, local transform, reference boundary, source revision, and
its own override layer. Variants store only a base-definition reference plus
validated patches; current base revisions flow into the variant while historical
instances can still resolve their recorded base revision. Expansion preserves
per-node definition, revision, base, and mount-path provenance instead of flattening
it back into storage. Direct/indirect cycles, more than eight nested levels, more
than 4,096 expanded objects, missing definitions, invalid mounts, and unavailable
revisions fail before spawning and report the dependency path. Deletion is blocked
while definitions depend on the source; `rebasePrefabDependency()` validates and
reconciles a replacement first.

Prefab terminology used by the roadmap:

- A **Prefab Definition** is the reusable saved source record in the personal
  Inventory library.
- A **Detached Prefab Instance** is an independently persisted placement;
  it retains no source/revision link after spawning.
- A **Linked Prefab Instance** retains its definition identity, revision, stable
  node map, provenance, and explicit override layers.
- An **Override** is an intentional instance-level difference from that definition.
- **Apply** writes selected overrides back as a new definition revision;
  **Revert** restores selected values from the definition; **Unpack** removes the
  source link while preserving the placed object graph exactly.

Prefab assets must be available locally before capture. Every node, retained
revision, nested dependency, and variant override hash joins the inventory's
recursive blob-GC keep set. Placement rebinds locally held assets to the destination
space rather than reusing stale share capabilities. Preserved external targets warn
when they do not exist in the active space.

The preferred inventory APIs are:

| Operation | API |
|---|---|
| Detached / linked placement | `instantiatePrefab(...)` / `instantiateLinkedPrefab(...)` |
| Variant creation | `createPrefabVariant(baseId, name, overrides)` |
| Nested dependency | `addNestedPrefab(...)`, `removeNestedPrefab(...)`, `rebasePrefabDependency(...)` |
| Inspection | `inspectPrefabDependencies(id)`, `inspectPrefabInstance(instanceOrEntityId)` |
| Instance lifecycle | `capturePrefabOverrides(...)`, `applyPrefabOverrides(...)`, `revertPrefabOverrides(...)`, `unpackPrefabInstance(...)`, `reconcilePrefabInstance(...)` |

The original Object Template APIs and events remain additive compatibility aliases
for detached operations. They do not silently create source links.

## Persistence, assets, and multiplayer

Object component configuration participates in the existing object snapshot
and property-patch path. Component additions, removal, enabled state, and
property or ordering changes therefore persist at the same commit boundary as
other object edits and use the existing object-modify authority checks. Space
components use a `space-components` delta guarded by `space:modify`. Cold
snapshots, active layers, world saves, restore, and remote ID remapping all
carry component records. Legacy snapshots with no component array remain
valid.

Only stable asset manifests travel with configuration. Media bytes remain in
the content-addressed blob store and use the existing transfer protocol. File
garbage collection and transfer authorization include component asset
references, including hash-bearing records whose definition is temporarily
unavailable.

Persistent component configuration converges through GRID's normal signed
personal-layer/visitor request flow. Component asset sharing additionally
requires the provider's signed capability binding its content hash to that
exact destination space; an editable serialized `owner` field is never proof
of authorization. Render caches and live per-frame simulation arrays remain
local, but bounded runtime adapters now share selected transient state:
playback transport, deterministic effects phase, and dynamic rigid-body
snapshots. Stateless shader/material/post-process, ambient entity, and built-in
behavior time derives from a sparse per-layer owner presentation phase and uses
a local fallback in Plaza. Composed overlays resolve their own host layer
instead of inheriting whichever layer the viewer made active. None of those
runtime samples become component property patches.
Interactions, triggers, collision/trigger events, and undeclared behavior
messages still execute locally.

## Adding a component type

Keep the definition, validation, editor schema, runtime, and actions together.
For example:

```javascript
export function createStatusComponentDefinition() {
  return {
    type: 'example:status',
    version: 1,
    displayName: 'Status',
    description: 'Adds a short status label to an object.',
    keywords: ['status', 'label', 'badge'],
    category: 'Information',
    targets: ['object'],
    allowMultiple: false,
    defaultProperties: { label: '' },
    propertySchema: {
      label: { type: 'string', label: 'Label', required: true }
    },
    actions: {
      clear: {
        displayName: 'Clear label',
        execute(runtime) { return runtime.clear(); }
      }
    },
    createRuntime(context) {
      return {
        start() { /* create only transient resources */ },
        clear() { /* perform the supported operation */ },
        update() { /* reconcile changed configuration */ },
        destroy() { /* remove listeners and dispose owned resources */ }
      };
    }
  };
}
```

For a core type, place its definition/runtime under
`src/modules/core/components/builtins/` and add its factory to
`BUILTIN_DEFINITIONS` in `src/modules/core/components/index.js`. This is a
registration list, not a runtime type switch.

An installed module can register the same definition without changing core:

```javascript
export const manifest = {
  id: 'ext.example.status',
  name: 'Status Component',
  version: '1.0.0',
  dependencies: ['core.components']
};

export default {
  async onLoad(grid, ctx) {
    const components = grid.modules.get('core.components');
    const dispose = components.api.registerDefinition(
      createStatusComponentDefinition(),
      { owner: grid.moduleId }
    );
    if (!dispose) throw new Error('Could not register example:status');
    ctx.use(dispose);
  }
};
```

Always supply `owner: grid.moduleId` and adopt the returned disposer. The
registry also purges registrations by owner on module unload, but an explicit
disposer makes normal teardown and partial setup failure deterministic. Use
version migrations when changing saved property shape; do not reuse a version
number for incompatible data.

Trusted behavior types use `components.api.registerBehavior(definition,
{ owner: grid.moduleId })` and the same disposer pattern.

## Performance rules

- Prefer `handleEvent` and named actions to `updateFrame`.
- Prefer dirty/event tasks; opt into continuous scheduling only when the runtime
  truly needs it, and declare visibility/distance/rate sleep when appropriate.
- Declare scheduler dependencies and GPU/event cost; report asset, particle,
  draw, and network usage so profiler attribution stays useful.
- Resolve assets only when a runtime needs them; share loaders and cache leases.
- Keep disabled components runtime-free.
- Store small JSON references, never media payloads or scene objects.
- Reconcile on configuration commits, not every frame.
- Dispose listeners, media nodes, URLs, geometry, materials, and leases in
  `destroy()` and guard slow asynchronous setup against stale generations.

## Current limitations and next steps

- Space Lighting includes ambient fill, a directional sun, and an authored
  procedural atmosphere. For budgeted area lights, render layers, and
  reflection/light probes, use the [rendering components](./AUDIO_RENDERING_WORLD_UI.md#shared-rendering-ownership).
  Light cookies, temperature/IES, volumetrics, and shadow cascades remain open.
- Space Skybox supports still and animated equirectangular images, video,
  HDR/EXR, and still-image PMREM lighting. Six-face cubemaps, skybox rotation
  and intensity controls, animated/video environment lighting, and blending
  remain open.
- Grid & Floor repeats one image, animation, or video evenly on both axes.
  Independent U/V scale, UV offset, texture rotation, and an infinite
  camera-following grid can extend its schema later. Its shader is a surface
  stage on the floor image layer only: it does not displace or shade the grid
  lines or the solid underlay, and an unmuted floor video plays through the
  global mixer rather than from a position in the space.
- Parent / Attachment is visual transform propagation, not an ownership or
  Prefab-instance graph: the Objects hierarchy manages its components but does
  not move persistence records across layers.
- The physics foundation is a bounded JavaScript CPU implementation, not a full
  production physics engine. There is no BVH, continuous collision detection,
  full contact-manifold solver, soft-body system, or native/WASM backend.
  Triangle meshes are static-only; convex/mesh sweeps and contacts are bounded
  approximations. Joints support bounded limits and hinge/prismatic velocity
  motors. Breakage and position-target drives remain open. [Physics](./PHYSICS.md)
- Dynamic Rigid Body simulation is layer-owner authoritative by default:
  visitors interpolate bounded 10 Hz state and send force/impulse/wake commands
  through object-mutation permissions. `syncSimulation: false`, static and
  kinematic bodies, joints, and character controllers remain local. Equal
  inputs have stable ordering within one supported JavaScript runtime, but GRID
  makes no cross-browser, cross-device, or bitwise determinism claim.
  Collision/trigger events are not replicated.
- Prefab preview thumbnails are rendered from live world objects, never rebuilt
  from a stored definition, so a Prefab that has never been placed in this
  install shows its type icon until it is. A preview is a snapshot of how the
  objects looked at capture time; it does not follow later definition revisions
  on its own. Linked reconciliation is owner-authoritative and shares the resulting
  entity graph; definition libraries themselves are personal, not a collaborative
  multi-writer document.
- Interaction and Trigger components remain local event producers, as do named
  behavior messages. State Machine and the bounded shared-playback components
  route declared controls through signed runtime commands; the layer owner runs
  accepted side effects once, and followers apply state without replaying action
  lists or crossed cues.
- Plaza-wide component editing and replication need a future signed authority
  and revision model; the current editor deliberately exposes Plaza components
  as read-only.
- Trigger Volume currently represents only the local player. Multiplayer
  enter/stay/exit and object/object overlap remain future event producers.
- State Machine variables/current state are transient authoritative runtime data
  replicated from the layer owner; they are not persisted as authored component
  properties. A `core.components` hot reload carries that transient state in
  memory, advances the fixed-owner epoch, and does not replay action lists; an
  application restart still begins from authored initial configuration.
  Transform Animator, Model Animation, Audio Source, Timeline, FileEntity
  audio/video and GIF/model presentation, Media Screen media, Space Skybox
  media, Particle Effects, and VFX Graph now have bounded sparse runtime
  adapters. Dynamic Rigid Body has bounded interpolated state, while
  shader/material/post-process, ambient entity, and built-in behavior time use
  a stateless shared presentation clock. Those states
  remain transient rather than persisted; live particles, web activation
  consent, mounted-image fallback cadence, and render resources remain local.
  Character controllers, collision/trigger events, navigation/AI runtime,
  Creator runtime state, remaining rendering presentation, and World UI
  runtime/input events remain per-client. Persisting selected runtime state
  still needs an explicit authored checkpoint rather than per-frame property
  writes.
- Model Animation clips are picked from a live runtime-populated dropdown
  (`runtime-enum`), falling back to free text while clips load. Text / Sign
  uses available system fonts.
- Particle Effects is a single point-sprite emitter. **VFX Graph** provides
  multi-emitter composition, bounded collision/events, sub-emitters, primitive
  mesh particles, and ribbons.
- Material Surface supports slot targeting and inline fragment source.
  **Shader Asset** adds reusable assets, typed uniforms, and vertex hooks.
  **Post-process Stack** adds ordered passes with depth, normal, and
  camera-motion inputs alongside the original color-only Camera Effects.
  [Rendering family guide](./AUDIO_RENDERING_WORLD_UI.md#shared-rendering-ownership)
- Media Screen web surfaces follow the same CSS3D overlay constraints as
  placed windows: remote sites may block framing. A throttled grid of depth
  rays applies a coarse alpha mask when world geometry covers only part of a
  surface, including transparent/depth-write-free visuals such as particles.
  Exact per-pixel clipping of a DOM iframe against WebGL geometry would still
  require a compositor-level depth bridge or a noninteractive snapshot.
- Cross-object action targets use searchable scene-object and compatible-component
  pickers while retaining stable IDs in the action record. Choose **Another object…**
  under Target object, then search by name. Component drops remain supported;
  **Use ID** explicitly accepts a pasted ID for a target unavailable locally.
  Incomplete object/component choices stay in the editor until a complete target
  can be saved. Property and callable-action menus use the chosen component's
  definition for both local and cross-object targets.
- Visual Graph uses searchable literal object and component arguments. Object
  queries store IDs; label queries store explicit display labels. Component
  operations remain limited to sibling components on the graph's host, as
  required by the creator runtime. Bound arguments retain their dynamic source.
- Timeline / Sequencer exposes named target controls for clip bindings, camera
  cuts, audio/model cues, clip events, and action cues in the main and nested
  timelines. Target edits preserve keys, timing, payloads, and extension data;
  the full source remains available under **Timeline data (JSON)**.
- Navigation Mesh source lists add a selected object directly, without first
  trying to save an empty required reference.
- Trusted installed modules can register component and behavior types. Module
  distribution and optional grant review are covered in the
  [Extension API](./EXTENSION_API.md#current-runtime-api) and
  [module sandbox guide](./MODULE_SANDBOX.md).

### Internal compatibility note

Some existing source filenames, class names, event names, permission strings,
and wire fields still use the historical term `Entity`. They remain for storage
and network compatibility. New user-facing UI, documentation, component APIs,
and product concepts should say **Object**.

## Required space modules

Add **Required Module** to a space in its component editor (category **Modules**).
Use **Required modules** to select installed external modules (`ext.*`). One card
holds up to 16 modules, including their external dependencies. The editor stores
the selected source as signed, content-addressed file assets shared peer-to-peer
with authorized visitors; no hosted module URL is needed. Source is capped at
1 MiB per module. Existing single-module URL cards migrate into the list and
retain their source URLs and settings. Legacy cross-origin URLs still need CORS.

New source is shown for review before evaluation: ID, shared file or URL, author-supplied
purpose, SHA-256 fingerprint, and advisory scan findings. Accepting keeps the
exact reviewed source in the visitor's module library, disabled at launch by
default. **Force enable in this space** defaults to on. It temporarily activates
accepted modules while that space is active. Leaving, removing/disabling the
requirement, or switching the setting off disables borrowed modules while
retaining their source. Their space-only runtime is unloaded to clean up
listeners and UI as well as updates. Modules already personally enabled remain enabled.
With force-enable off, new source is retained without importing or initializing
it. Known installed modules reuse their previously reviewed source.

Cyberdeck marks current space requirements with a yellow ring around the runtime
status dot and a **space required** label. Routine activation and reconciliation
do not add progress or success toasts. Modules may still display their own notices.
Each module row has one three-dot actions button. It opens the same complete
menu as right-click, including module actions, help, lifecycle controls, source
scanning and downloads, and data/removal operations. Long menus scroll.

In Cyberdeck, **Keep enabled outside this space** explicitly makes temporary
activation a personal enable choice. Disabling and then explicitly enabling
also keeps it enabled elsewhere and at future launches. Disabling a current
space requirement first warns that its game mode or other features may break.
Cancel leaves it running; confirming leaves it off without a re-enable loop.
A later join may activate it temporarily again. This does not install arbitrary
unlisted dependencies; the editor includes installed external dependencies in
load order when sharing a module.

**Kick visitors who decline** defaults to off. When enabled, review happens
before joining. Declining or failing to prepare a mandatory module fails the
join, preserving the source space, camera, and composition. This also applies
to promoting remote overlays. Failed joins release any modules prepared during
that attempt. Visitors can retry and accept later; no rejection or ban is saved.
The component's **Review / retry loading** action retries a failed request.

Peer-shared source is always checked against its content hash. An optional `sha256-` pin followed by 64 lowercase hexadecimal characters rejects
changed freshly downloaded source before review. Previously installed modules
with the requested ID are reused. Sources are limited to 1 MiB; leaving or
changing a requirement invalidates pending consent. Scanning is advisory and
modules retain their ordinary JavaScript authority. This is a client-side join
and activation policy, not server-enforced module attestation.

## Space Users: identity discs

Enable **Force identity discs** in the space's **Users** component to show local
and remote users as their configured identity discs while that layer is active.
The setting defaults to off. It suppresses VRM acquisition before downloading,
releases existing VRM visuals, and advertises your effective disc appearance to
peers. It also applies to avatars that join later and to incoming profile changes.
Turning it off, disabling/removing Users, disabling Components, or leaving the
space restores the latest selected avatar. Profile avatar choices and customized
disc designs are preserved. Users components in overlay layers do not impose
this setting on the active space.


**Exempt admins** and **Exempt editors** are independent Users toggles, both off
by default. Admins includes the space owner; exempting editors does not exempt
admins. They affect only forced identity discs. Exempt users keep their selected
avatars, subject to each viewer's avatar limits. Role changes take effect while
in the space. Remote avatars use presentation-only role hints sent by the space
owner in authenticated layer snapshots and catalogs; these do not grant editing
or administration rights. Unknown roles remain subject to the disc rule.


**Exempt specific users** adds individual exceptions independently of role.
Choose a known/connected user or paste their full public key, then select
**Add user exemption**. Use **Remove** on a row to revoke that exception.
The list starts empty, stores up to 256 distinct identities, and follows users
across display-name changes. It grants no space access or editing rights.
Adding/removing someone applies while they are in the space; their selected
avatar remains subject to each viewer's resource limits. The list travels with
the space's Users component and affects only the active layer.
