# Objects and Components

GRID spaces are assembled from a small set of public concepts:

- An **Object** has a stable identity, name and metadata, a transform, and an
  optional collection of components. It exists in a space.
- A **Component** is an attachable capability or related collection of
  properties. Examples include displaying a model, playing audio, or receiving
  an interaction.
- An **Asset** is external content, such as a model, sound, image, animation, or
  script, referenced by content hash instead of embedded in an object.
- A **Child object** is a separately positioned object attached hierarchically
  to another object. A general child-object graph is a future extension; visual
  nodes owned by a component are not independently addressable child objects.
- A **Behavior** is attachable logic that responds to events and coordinates
  components.
- A **Script asset** is reusable code referenced by a behavior. Script assets
  are data only in the current release and are not executed.
- A **Trigger/action** connects an event to one or more operations without code.
- An **Object template** is a reusable configured object and component
  collection. The data model is designed to support templates, but a template
  library is not part of this release.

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
Duplicating an object creates new component and action IDs and remaps references
between components on the duplicate.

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
- `targets`: `object`, `space`, or both
- `allowMultiple`
- `defaultProperties`
- `propertySchema`, used by both validation and editor controls
- optional `validate(component)` checks
- optional version `migrations`
- optional named `actions`
- optional `createRuntime(context)` lifecycle factory

The current schema supports text, numbers with ranges, booleans, choices,
assets, objects, arrays, behavior selectors, and trigger action lists. Asset
fields are content-addressed manifests, not media bytes.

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

### Runtime lifecycle

For each enabled, valid attachment, `createRuntime(context)` may return an
object with these hooks:

- `start()` for lazy setup
- `update(component, previousSnapshot)` when persistent configuration changes
- `handleEvent(name, event)` for event-driven work
- `destroy()` for deterministic cleanup
- `updateFrame(deltaTime)` only when the runtime explicitly opts into updates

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

## Built-in vertical slice

### Model

The `model` component attaches to an object and resolves a content-addressed
model through `core.files` and the shared `core.assets` model loader. GLB/GLTF
is preferred; OBJ, STL, PLY, and FBX use the formats already supported by GRID.
Models load lazily, are cloned from a reference-counted cache, retain skeleton
support, and are tagged for the existing selection/raycast path. The component
can show or hide the imported model, choose Auto/Y-up/Z-up source orientation,
fit and center it, and hide the object's base visual. Source-axis correction is
applied inside the component and never rewrites the object's world rotation.
The same configured byte and vertex safety limits used by ordinary model files
also apply to component models. Replacement, disable, removal, and object
deletion restore the base visual, release the cache lease, and dispose
component-owned resources.

The ordinary object remains the main editing surface: identity, transform,
color, and file-specific controls stay on the first **Properties** tab. A Model
component adds a model capability to that object rather than turning it into a
second kind of object. Existing version 1 Model records migrate without an
orientation correction so saved spaces retain their previous appearance; new
attachments default to Auto.

### Audio Source

The `audio-source` component attaches to an object or a space. It supports an
audio asset, volume, loop, autoplay, spatial mode, full-volume distance,
playback radius, and distance falloff. Object audio uses GRID's shared Three.js
listener and a positional node when spatial mode is enabled. Space audio is
ambient and therefore non-spatial.

Media elements and spatial nodes are lazy: they are created for autoplay or a
play/toggle action, not merely because the component exists. `play`, `pause`,
`stop`, and `toggle` are registered component actions. Cleanup pauses media,
clears its source, disconnects and removes the audio node, revokes temporary
URLs, and releases the file reference.

### Space Lighting

The `space-lighting` component configures one space's hemisphere fill and
directional key light. New attachments use the exact colors, intensities, and
key position that legacy spaces receive without a component, so attaching it
does not unexpectedly change the world's appearance. The schema exposes sky,
ground, and key colors; fill and key intensities; and the key light's XYZ
position. It is space-only and single-instance. Shadows and object-owned
point/spot lights remain outside this component.

`core.scene` owns the actual lights and publishes token-guarded apply/reset
operations. Each component runtime uses an opaque owner identity, so cleanup
from a replaced runtime cannot reset a newer space's lighting. The component
suspends before a scene reload, resets the old scene, and reapplies after the
replacement scene loads. Disabling the component or leaving the space restores
the legacy defaults.

### Space Skybox

The `space-skybox` component applies a content-addressed equirectangular image
as a space background and keeps a configurable fallback color visible while
the image resolves or when it is unavailable. It is space-only and
single-instance. The runtime uses the ordinary component asset-reference path,
loads lazily, rejects stale async generations, and owns its texture, object URL,
and reference cleanup. The scene only borrows the resulting texture.

Disabling or removing the component, leaving the space, or reloading its scene
or file dependencies deterministically restores the default background. This
first version supports ordinary image assets; HDR/EXR, six-face cubemaps,
reflections, and image-based lighting wait for a shared texture/PMREM lease.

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
term “prompt.” The label appears in the object's context menu, and a
double-click dispatches the same interaction event through GRID's existing
hit-testing. Neither component installs a competing global pointer handler.

### Trigger / Actions

The `trigger` component evaluates its actions in authored order. The initial
event is `interact`; the event representation can also carry named messages.
Supported operations are:

- play, pause, stop, or toggle an Audio Source
- enable or disable a component
- set a property declared by the target component's schema
- emit a named message/event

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
`set-property` action cannot bypass the registered schema.

## Behaviors and script assets

The `behavior` component is the event-driven logic foundation. It stores a
registered `behaviorType` or a future `scriptAsset`, configured `properties`,
and optional `persistentState`. Trusted installed modules may register behavior
implementations with:

- `onCreate`
- `onStart`
- `onInteract`
- `onEnter`
- `onExit`
- `onMessage`
- `onDestroy`
- `onUpdate`, only when `needsUpdate: true` is explicitly declared

Create/start, interaction, message, destroy, and opted-in update routing are in
place. Enter/exit hooks establish the interface for future volume or presence
event producers; attaching a behavior alone does not synthesize those events.

Behavior implementations receive a constrained API instead of the raw engine:

- read their object, attached components, and configured properties
- invoke supported actions on components attached to the same host
- update schema-declared component properties
- emit named events/messages
- use an ephemeral `runtimeState` object
- read or intentionally replace JSON `persistentState`

Runtime state disappears on teardown. Persistent state follows the normal
component mutation, permission, save, and synchronization path.

### Script security

GRID does **not** execute arbitrary script assets in this release. A configured
script asset remains serialized and is shown as unsupported until a real
capability sandbox exists. The implementation does not use `eval`, `new
Function`, or a script injection equivalent.

In particular, user-provided code must never run in Electron's main or preload
process. Context isolation and the existing renderer/main boundary remain
unchanged. A future script host needs an independently reviewed isolation
boundary, explicit capabilities, validated message serialization, lifecycle
and resource limits, and a way to terminate unresponsive work. Merely wrapping
code in a JavaScript function or hiding the raw engine object is not a security
boundary.

Registered built-in behavior implementations are trusted installed module
code. The constrained API is their authoring contract; it is not a sandbox for
a malicious installed module.

## Editor

The object inspector includes a Components section. It lists attachments,
groups and searches available types, expands schema-driven property controls,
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

Properties windows are pinned to the object they inspect. Opening Properties
for another object creates another independently draggable/placeable managed
window; reopening the same object focuses its existing window. If an inspected
object is deleted, that window shows an unavailable state and reconnects if the
same stable object ID returns through undo or restore.

The Space Map includes a Components tab for the active space. It uses the same
registry, schema controls, statuses, and asset picker. Space permission checks
follow the existing administrator/`space:modify` path. Plaza-wide components
are currently read-only: Plaza object edits use an intentionally unsigned
community replication model, which is not a safe authority model for ambient,
policy, or behavior configuration. Trusted components shipped in the static
Plaza definition may run, but peers cannot replace that list.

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
of authorization. Transient audio playback position, render caches,
and per-frame behavior state are intentionally not synchronized. In this
release, an interaction or trigger executes locally; live play/pause/message
events are not yet replicated as discrete multiplayer events. A later event
transport should reuse stable object/component IDs and existing authority
rules, not introduce a second networking system.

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
- Opt into per-frame behavior updates only when the behavior truly needs them.
- Resolve assets only when a runtime needs them; share loaders and cache leases.
- Keep disabled components runtime-free.
- Store small JSON references, never media payloads or scene objects.
- Reconcile on configuration commits, not every frame.
- Dispose listeners, media nodes, URLs, geometry, materials, and leases in
  `destroy()` and guard slow asynchronous setup against stale generations.

## Current limitations and next steps

- Space Lighting intentionally controls only the hemisphere fill and
  directional key. Shadows and per-object point/spot lights belong in a future
  object-level Light component.
- Space Skybox currently supports ordinary equirectangular image assets and a
  color fallback. HDR/EXR, six-face cubemaps, reflections, and image-based
  lighting need a shared texture/PMREM lease.
- Script assets remain inert until GRID has a capability-based sandbox.
- A persistent, general child-object hierarchy and transform propagation are
  not implemented by this slice.
- Object template capture, browsing, and instantiation are not yet implemented.
- Interaction, trigger execution, audio transport state, and named behavior
  messages are local runtime events; only persistent configuration is currently
  synchronized.
- Plaza-wide component editing and replication need a future signed authority
  and revision model; the current editor deliberately exposes Plaza components
  as read-only.
- Enter/exit behavior hooks need a future volume, navigation, or presence event
  producer.
- Model components now share the ordinary model formats, source orientation,
  visibility, and preview safety policy. Other file-specific capabilities and
  model animation/viewer actions remain future component types or actions;
  they should extend the same registry rather than special-case object kinds.
- Cross-object targets use stable IDs but the editor currently emphasizes
  components on `self`; richer object and space target pickers can be added
  without changing the action record shape.
- Plugin registration is available to trusted installed modules. Distribution,
  permission review, and any future safe script-asset host remain separate
  concerns.

### Internal compatibility note

Some existing source filenames, class names, event names, permission strings,
and wire fields still use the historical term `Entity`. They remain for storage
and network compatibility. New user-facing UI, documentation, component APIs,
and product concepts should say **Object**.
