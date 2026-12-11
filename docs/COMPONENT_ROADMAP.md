# Component Power Roadmap

Goal: make Grid's object components feel like a real engine to creators — especially
people arriving from Unity. This roadmap came out of a full audit of the component
stack (framework, editor, models, particles, materials/lighting, logic components,
entity UX) on 2026-07-16.

## Original diagnosis (why components felt anemic)

These were the gaps at the start of the audit, not a description of current
source:

1. **The renderer had everything off** — no shadow maps, tone mapping,
   `scene.environment` IBL, fog, or post-processing. Material
   metalness/roughness sliders barely read because nothing reflected; emissive
   clipped to white; primitives were unlit wireframes that ignored lights.
2. **The property schema had no curve, gradient, vector, or object-reference
   types.**
   The framework (versioned migrations, generation-guarded async, permission-gated sync)
   is solid, but its field vocabulary capped every component at scalars and 2-stop lerps.
3. **Built-ins stopped at demo depth.** Particles were a point-cone emitter
   with hardcoded variance and no textures; materials had no texture map slots;
   models failed on Draco/KTX2-compressed GLBs; the Behavior pipeline shipped
   with zero registered behaviors.

Tiers are ordered by dependency: Tier 1 changes how every space looks immediately,
Tier 2 is the infrastructure the later tiers consume.

**Status:** Tiers 1-4 landed 2026-07-16 (Tier 1+2: PR #68; Tier 3+4:
PR #70), the bounded shader/camera-effects Tier 5 landed in PR #85 on
2026-07-17, Tier 7's compatibility-first rename landed in PR #101, Tier 6
logic/editor power landed 2026-07-19, and Tier 7 detached multi-object Prefabs
landed in PR #104. Tier 7 linked instances, nested Prefabs, and variants were
completed 2026-07-20. The bounded Tier 12-15 authority, cinematic, navigation,
audio/rendering, and World UI foundations were completed 2026-07-20. Checked
items are implemented in the current source. Unchecked items are the remaining
roadmap; they must not be inferred from a similarly named control.
The current runtime contracts and ownership model are documented in
`docs/VFX_AND_SHADERS.md`, `docs/RUNTIME_REPLICATION.md`,
`docs/ANIMATION_TIMELINES.md`, `docs/NAVIGATION_AI.md`, and
`docs/AUDIO_RENDERING_WORLD_UI.md`.

## Tier 1 — Renderer & defaults ("make it look like an engine")

- [x] ACES filmic tone mapping by default, with tone-mapping mode + exposure controls
      on the Space Lighting component (`src/modules/core/scene/index.js`,
      `builtins/SpaceLightingComponent.js`)
- [x] Real-time shadows: PCF-soft shadow maps, key-light shadows on by default,
      per-light `castShadow` (+ map size/bias) on the Light component, and a
      shadow-catcher ground plane so shadows land on the unlit grid floor
- [x] Skybox drives image-based lighting: still equirect skyboxes feed
      `scene.environment` (toggleable via the Space Skybox component) so
      metalness/roughness visibly work
- [x] HDR skybox support: `.hdr` / `.exr` equirect loading (RGBELoader/EXRLoader)
- [x] Fog controls on Space Lighting (enabled/color/near/far)
- [x] Primitives spawn solid + lit (MeshStandardMaterial, shadows on); wireframe is
      an opt-in synced toggle (`PrimitiveEntity.js`, `CubeEntity.js`,
      `SpaceManager.js` property whitelist)
- [x] New spawnable primitives: cylinder, plane, capsule, torus

## Tier 2 — Schema field types (the enabler)

- [x] `vector2` / `vector3` field types with single-row linked editors
      (`ComponentRegistry.js` validation + `ComponentEditor.js` controls)
- [x] `curve` field type — keyframe list `[{t, v, inTangent?, outTangent?}]` with a
      canvas curve editor and a shared `evaluateCurve()` helper
      (`components/PropertyValues.js`)
- [x] `gradient` field type — multi-stop `[{t, color}]` (alpha-aware hex) with a
      gradient-bar editor and `evaluateGradient()` helper
- [x] `objectRef` / `componentRef` field types with entity/component pickers instead
      of hand-typed UUID strings
- [x] Close the validation hole: `behavior` field type gets a validator case
- [x] Docs updated: field-type table in `docs/OBJECT_COMPONENTS.md`

Follow-up (not in this pass): migrate existing builtins (Light offsets, particle
direction triplets, start/end color pairs) onto the new field types via version
migrations.

## Tier 3 — Particles overhaul (Shuriken-lite)

- [x] Blending mode enum (normal/additive/subtractive/multiply) for glow,
      darkening, and tint effects with alpha-aware soft edges
- [x] Texture sprites + flipbook (texture sheet) animation
- [x] Emitter shapes: sphere, hemisphere, box, circle, cone-with-radius (+ arc)
- [x] World-space simulation toggle (smoke trails detach from moving objects)
- [x] Gradient color-over-lifetime + curve size-over-lifetime (consumes Tier 2)
- [x] Authorable speed/lifetime variance (replace hardcoded ±25% / ±20%)
- [x] Per-particle rotation (start rotation + rotation over lifetime)
- [x] Scheduled/looping bursts; duration/looping/start-delay/prewarm
- [x] 3D gravity vector + drag; optional noise/turbulence
- [x] Optional fade-out toggle (stop force-multiplying alpha by 1-progress)
- [x] Deterministic per-emitter random seed plus exact seeded restart
- [x] Fixed 60 Hz simulation option, legacy per-frame option, playback speed,
      pause, and resume; fixed ticks consume matching world-motion slices for
      frame-chunk-consistent time/distance ordering, while frozen states rebase
      motion without losing fractional distance progress (v2 saves migrate to
      legacy frame timing)
- [x] Bounded prewarm: exact 60 Hz fixed steps within 240 ticks, legacy
      30 Hz-targeted cadence, and full-span approximation beyond the cap
- [x] World-space rate-over-distance trails with path interpolation and bounded
      catch-up
- [x] Perf: particle pooling, live-range buffer uploads, default capacity 256,
      and a 5,000-particle hard cap per component

## Tier 4 — Materials & models

- [x] Texture map slots on Material Surface: albedo, normal (+scale), roughness,
      metalness, emissive, AO — with tiling/offset (asset pipeline already proven
      in SpaceGridComponent)
- [x] Transparency mode enum: opaque / cutout (alphaTest) / fade
- [x] Material Surface v2 shader MVP: PBR-preserving fragment presets, bounded
      inline custom statements, time/intensity/local-position/UV inputs, source
      cache keys, and exact restoration of authored hooks/material pointers
- [x] Default-off local Custom shaders consent for authored material GLSL;
      built-in presets remain usable, and validation closes escaped-newline,
      early-exit/discard, framebuffer/depth-output, and wrapper-brace bypasses
- [x] Draco + KTX2 + meshopt decoders wired into GLTFLoader (bundled locally) —
      unblocks optimized marketplace GLBs
- [x] castShadow/receiveShadow toggles on Model component
- [x] Animation clip dropdown (from loaded clips) instead of free-text field
- [x] Animation finished events surfaced to triggers; `play {clip, fade, speed}` args
- [x] Native-scale mode (`fit` vs `native × multiplier`) for real-world-unit models
- [x] Per-material-slot targeting for overrides — Material / Surface v3 shares the
      rendering family's slot picker; slot ids are now object-relative, so a saved
      selector no longer breaks when an unrelated object enters or leaves the scene
- [x] Absolute base color and absolute emissive (with strength kept separate) on
      Material / Surface, so an imported glTF material can be stated rather than
      only adjusted — see [`docs/MODEL_GRAPH.md`](./MODEL_GRAPH.md)

## Tier 5 — Space camera effects MVP

- [x] Single space-owned color pass for the active local camera, with None,
      Vignette, Grayscale, Sepia, Pixelate, Scanlines, Chromatic Aberration, and
      bounded inline custom GLSL
- [x] Scene-owned lazy RenderPass -> ShaderPass -> OutputPass pipeline; inactive
      spaces retain direct rendering without composer/render-target allocation
- [x] Owner-token lifecycle protection across replacement and scene reload
- [x] Isolated first-render effect-shader diagnostics, failure disposal, and
      direct-render fallback without blaming unrelated scene materials
- [x] Per-user live opt-out plus shared, default-off custom-shader consent in
      Visual Effects settings; UI and managed windows remain outside the world effect
- [x] Hardened custom-body wrapper validation for escaped-newline token
      splicing, early exits/discard, direct framebuffer/depth writes, and
      unbalanced/escaping braces; fixed built-in presets remain consent-free

## VFX, shader, and post-processing growth

The original parity checklist grouped shipped foundations and larger engine
features in single items. The status below applies to VFX Graph, Shader Asset,
and Post-process Stack. The original Particle Effects, Material Surface, and
Space Camera Effects components retain their own contracts.
[Rendering family guide](./AUDIO_RENDERING_WORLD_UI.md#shared-rendering-ownership) · [Original component contracts](./VFX_AND_SHADERS.md)

### Effect composition and simulation

- [x] Versioned multi-emitter VFX assets with independently enabled emitters
      and modules, seeded CPU simulation, and graph start/stop/restart/burst.
      Shared playback synchronizes sparse timing and action edges.
- [x] Physics scene-query collision with bounce and kill. Spawn, death, and
      collision events have bounded queues, and event-driven sub-emitters have
      recursion depth, per-trigger spawn, and live-particle caps.
- [x] Built-in gravity, drag, noise, attraction, vortex, color-over-life, and
      size-over-life behavior.
- [ ] General-purpose ordered spawn, initialize, update, and renderer module
      stages, with reusable module presets, duplication, reset, and migration.
      The evaluator currently runs a fixed sequence of built-in behaviors.
- [ ] Visual graph/timeline authoring, scrubbing, warmup controls, emitter
      solo/mute, bounds inspection, and per-module diagnostics. VFX Graph's
      asset uses JSON authoring.
- [ ] Dedicated plane and depth-buffer collision, friction response, and
      author-facing collision quality controls beyond the current query budget.
- [ ] Authored custom particle events, force volumes, vector fields,
      velocity-over-life curves, and inherit-emitter-velocity controls.

### Particle rendering and scalability

- [x] Point sprites, instanced built-in meshes, bounded line-segment ribbons,
      and budgeted point-light and decal-plane outputs.
- [x] Per-effect caps for live particles, scheduled spawn, events, collision
      queries, and ribbons. The scene arbitrates particle, emitter, draw-call, light, decal,
      and ribbon reservations. Allocation and VFX counters are inspectable.
- [x] Distance-based emission scaling, offscreen spawn throttling and sleep,
      and stable back-to-front sorting within an emitter when sorting is enabled.
- [ ] Billboard facing and stretching controls, soft particles, lighting and
      shadows, arbitrary authored mesh/material and per-particle mesh LOD,
      width/color-over-life trails, and projected VFX decals.
- [ ] GPU simulation and compaction. A GPU request currently uses deterministic
      CPU fallback.
- [ ] Screen-size LOD, adaptive simulation frequency, authored fixed bounds,
      platform quality tiers, and sorting across emitters and output types.
- [ ] VFX-specific texture-memory and measured simulation-time budgets alongside
      the existing resource caps and scheduler budgets.

### Shader assets and authoring

- [x] Reusable content-addressed shader assets with compatibility validation,
      typed scalar/vector/color/texture uniforms, and per-instance overrides.
      The inspector provides forms for declarations and values.
- [x] Bounded vertex and fragment hooks, stable per-material-slot targeting,
      compile diagnostics, and declared fallback on the Shader Asset component.
- [ ] Dependency/include support, reusable variants, and explicit
      shadow/depth-pass integration for custom vertex deformation.
- [ ] Visual node editing, a dedicated preview mesh, generated-source
      inspection, and author/client GPU-cost tooling.
- [ ] Bring equivalent compile diagnostics and fallback to the original
      Material Surface inline shader path.

### Post-processing

- [x] Ordered enabled passes with intensity, parameters, and deterministic
      pre/post-tone-map placement. Spaces can edit stacks, reuse content-addressed
      pass assets, and override intensity or disable passes on an instance.
- [x] Bounded depth, normal, and camera-motion inputs with built-in depth fog,
      outlines, SSAO, depth of field, motion blur, and bloom.
- [x] HDR composer targets, per-pass resolution scaling, compatible color-pass
      fusion, and isolated pass failures. Viewers can disable camera effects or
      withhold custom shader consent.
- [ ] Authored target-format selection, broader exposure-aware effects and
      object motion vectors, and a stereo-safe XR composer. XR uses the
      direct-render path when a compatible composer is unavailable.
- [ ] Viewer-local per-pass accessibility and performance overrides. The
      space-level disabled-pass list is authored state.

## Tier 6 — Logic & editor power

- [x] Starter behavior pack: spin, hover/bob, look-at, patrol, follow-player
      through the trusted behavior registry and narrow transform/player-query capabilities
- [x] `wait` action type in trigger action lists (turns them into sequencing tools)
- [x] Trigger volume `stay` event + repeat interval
- [x] TransformAnimator: multi-waypoint paths + completion event
- [x] Form-based State Machine editor (replace raw JSON textareas)
- [x] Undo for component edits through the shared `UndoHistory`
- [x] Live preview while scrubbing sliders (commit on `input` with debounce)
- [x] Copy/paste components through a versioned in-app/system clipboard format
- [x] Per-field reset-to-default
- [x] Drag-and-drop into asset slots; click-to-pick object references
- [x] Selection-driven gizmo visibility (expanded component cards focus their light/volume helpers)

## Tier 7 — Prefabs & persistent hierarchy

**Product terminology:** **Prefab** is the user-facing term going forward.
**Object Template** remains a compatibility name for the current implementation
until its storage, events, and extension API have additive Prefab replacements.
Renaming the feature must not silently promise linked-instance behavior that has
not landed yet.

### Current compatibility baseline

`ObjectTemplateManager` currently stores version-1, per-profile files named
`object_templates_<profile-key>.json` with a top-level `templates` array. Capture
copies one supported object's serializable data, authored rotation/scale,
components, and asset manifests while stripping world identity and position.
Placement creates a detached copy through the ordinary undoable spawn path,
assigns fresh object/component/action IDs, and remaps component/action references
within the copied object's `self` target. Explicit references to other world
objects remain external and produce a warning when unresolved.

Parent / Attachment already provides a visible, editable hierarchy, but its
objects remain independently persisted records. It is transform propagation,
not ownership, a prefab boundary, or a nested scene graph. The first Prefab
phases must preserve those two existing contracts before adding links or
ownership semantics.

### Phase A — Compatibility-first product rename

- [x] Rename user-facing **Templates**, **Save as Template**, and **Object
      Templates…** surfaces to **Prefabs**, **Save as Prefab**, and **Prefabs…**
- [x] Add Prefab-named inventory API methods and events as additive aliases;
      retain existing Template methods/events for installed modules under the
      compatibility contract below
- [x] Continue reading the version-1 `object_templates_*.json` shape and preserve
      its asset-GC keep-set behavior; do not rename or destructively rewrite the
      store until a versioned migration and rollback path exist
- [x] Define **Prefab Definition**, **Detached Prefab Instance**, **Linked Prefab
      Instance**, **Override**, **Apply**, **Revert**, and **Unpack** in the Help
      and architecture docs

Phase A compatibility contract:

| Preferred name | Legacy compatibility name |
|---|---|
| `PrefabManager`, `PrefabPane`, `PREFAB_STORE_VERSION` | `ObjectTemplateManager`, `ObjectTemplatePane`, `OBJECT_TEMPLATE_STORE_VERSION` |
| `openPrefabs`, `createPrefab`, `instantiatePrefab` | `openTemplates`, `createObjectTemplate`, `instantiateObjectTemplate` |
| `listPrefabs`, `renamePrefab`, `removePrefab`, `canCreatePrefab` | `listObjectTemplates`, `renameObjectTemplate`, `removeObjectTemplate`, `canCreateObjectTemplate` |
| `prefabs:changed` | `templates:changed` |

Both change events fire once per successful mutation and address the same live
library. The version-1 filename, top-level `templates` payload, and placed-window
`templates` tab parameter remain the write format so rollback builds can still
read new changes. Legacy names have no scheduled removal date. Retiring any of
them requires an explicit breaking-release notice plus versioned, rollback-safe
store and placed-window migrations.

Acceptance criteria:

- Existing version-1 libraries load without user action or data loss, including
  component assets and explicit external-target warnings.
- Placing a renamed Prefab produces the same fresh IDs, self-reference remapping,
  permissions, asset rebinding, and single undo entry as placing the old Template.
- Legacy API calls and the legacy change event remain functional and covered by
  tests while new Prefab-named calls receive equivalent results.
- A library written by the compatibility release remains readable after a
  module reload and application restart.

### Phase B — Detached multi-object Prefabs

- [x] Introduce a versioned Prefab definition containing one root plus an ordered
      set of locally identified object records, parent relationships, local
      transforms, component records, asset dependencies, and declared external
      references
- [x] Capture a selected Parent / Attachment subtree without turning arbitrary
      cross-layer attachments into ownership; reject cycles and make excluded or
      cross-layer objects explicit before saving
- [x] Instantiate the complete graph atomically, assigning fresh world,
      component, and action IDs and remapping every internal object/component
      reference before any runtime starts
- [x] Keep unresolved external references explicit, inspectable, and policy
      driven (preserve, clear, or resolve at placement) instead of guessing by
      object name
- [x] Add preview metadata only as derived/cacheable data; it must not become a
      required source of truth for placement

Acceptance criteria:

- A nested object tree survives capture, placement, space persistence, world-save
  restore, duplication, and a core inventory/UI reload with its world transforms
  and authored component order intact.
- Two placements share no world/component/action IDs, while all references that
  were internal to the captured tree point to the corresponding new placement.
- Missing assets, permissions, types, or a failed child spawn leave no partial
  tree; successful placement and removal each participate in one undo/redo unit.
- Every referenced content hash remains protected by blob GC, and destination
  space capabilities are freshly bound instead of copied from the source.

### Phase C — Linked Prefab instances and overrides

- [x] Formalize the existing definition ID as a persistent source identity, add
      definition revisions, and give each placed graph an instance ID plus a
      stable definition-node-to-world-object mapping
- [x] Store instance overrides as intentional, property-granular patches rather
      than opaque expanded copies; identify structural additions/removals
      separately
- [x] Implement **Apply**, **Revert**, and **Unpack**, with permission checks,
      conflict diagnostics, and complete undo/redo transactions
- [x] Reconcile a definition revision into live and persisted instances without
      overwriting local overrides, losing unknown component records, or reviving
      intentionally removed children
- [x] Define multiplayer authority for definition edits and instance reconciliation
      before sharing linked updates between users

Acceptance criteria:

- Editing a definition updates unoverridden fields on its instances while local
  overrides remain unchanged and visibly attributable.
- Revert restores the selected value or subtree from the definition; Apply writes
  the intended override back as a new authorized definition revision; Unpack
  removes the source link while preserving the current graph exactly.
- Offline/reconnect, module hot reload, save/restore, and two-profile replication
  converge on one definition revision without duplicate objects or lost overrides.
- Older clients or missing component definitions preserve opaque records and fail
  visibly instead of flattening or deleting unsupported content.

### Phase D — Nested Prefabs and variants

- [x] Allow definitions to contain linked child Prefabs with stable mount points
      and explicit transform/reference boundaries
- [x] Add Prefab Variants as a base-definition reference plus validated overrides,
      not a second full copy
- [x] Detect direct and indirect definition cycles, bound nesting depth and total
      instantiated objects, and report the exact dependency path
- [x] Add dependency inspection, instance provenance, and safe rebase tooling for
      deleted/replaced nested definitions

Acceptance criteria:

- Nested definitions and variants preserve their separate provenance and override
  layers through placement, reload, duplication, Apply/Revert, and Unpack.
- Cycles, missing bases, over-budget graphs, and incompatible revisions cannot
  partially instantiate or corrupt the saved definition.
- A definition update touches only dependent instances and exposes bounded timing,
  object-count, and reconciliation diagnostics.

### Prefab verification matrix

`npm run test:prefabs` is the preferred regression suite and includes paired
Prefab/Object-Template compatibility assertions. Until compatibility aliases are
retired, `npm run test:templates` remains an alias for existing automation.
Multi-object and linked work additionally requires focused hierarchy/reference
tests, `npm run test:components`, `npm run test:spaces`, and `npm run build`.
Exercise capture/place/undo/redo, definition edit, Apply/Revert/Unpack,
save/restore, inventory and UI reload, missing types/assets, blob GC, and at least
two isolated profiles before declaring a linked-instance phase complete.

## Broader engine-parity program

The program is larger than adding more built-in component names. Grid has
versioned component definitions, owner-aware registration, guarded async
runtimes, content-addressed assets, permission-gated persistent edits, hot
reload, and a useful creator pack. The tiers below record completed foundations
and the implementation order for what remains; they are not a claim that Grid
will match every Unity, Godot, or Unreal subsystem.

Each tier distinguishes the current foundation from planned work. A later tier
may prototype against local-only state, but it must not advertise multiplayer,
deterministic, or safe untrusted-code support until the prerequisite contract is
complete.

## Tier 8 — Transactional component data & recursive schemas

**Implemented foundation:** component authoring now uses content-derived
revisions and an owner-neutral transaction coordinator. The coordinator stages
component operations and the supported related object patch, validates the
complete candidate, reconciles runtimes, and performs one destination commit.
The editor records that accepted graph as one undo command. Recursive schemas,
typed references, and their shared visitor are used by the registry, editor,
duplication/Prefab remapping, runtime asset discovery, and diagnostics.

- [x] Add one transaction/command boundary for property batches, component
      add/remove/reorder/enable, and related object changes, with validation,
      runtime reconciliation, persistence/sync, and undo/redo committed once
- [x] Roll back the whole transaction on permission, asset preparation,
      validation, runtime setup, or destination-write failure; never expose a
      partially mutated live record
- [x] Add recursive `struct`, typed list/map, optional/union, and conditional
      schema nodes whose defaults, validation, migration, editor controls, and
      read-only rendering share one canonical traversal
- [x] Formalize typed target/reference values with target kind, scope, required
      versus optional policy, and missing/external state instead of scattering
      string-ID conventions through individual components
- [x] Reuse the recursive visitor for clipboard, Prefab remapping, asset-GC
      discovery, duplication, unknown-field preservation, and diagnostics
- [x] Add revision-aware patches so concurrent or stale editors fail with an
      inspectable conflict instead of silently replacing newer configuration

Async transactions await changed runtime setup before committing. Any setup
failure restores the authored graph and reconciles the prior runtimes; component
definitions may also stage resources with `prepareTransaction`. As elsewhere in
the module lifecycle, a runtime still must make `destroy()` release everything
it acquired—Grid cannot reverse an undeclared external side effect.

Acceptance and ordering: this boundary is now in place before source-linked
Prefab graphs or a general visual scripting editor. One undo restores the
entire pre-transaction graph, one persistence/network commit represents the
accepted result, and a rejected edit leaves serialized data, runtime state,
asset leases, and peer-visible state unchanged.

## Tier 9 — Lifecycle scheduling, budgets & profiling

**Implemented foundation:** component runtimes may declare work in fixed,
update, late-transform, pre-render, render-adjacent, and event phases. The scene
render call is the seam between pre-render and render-adjacent. Stable dependency
ordering, a bounded fixed clock, dirty/sleep policies, hierarchical accounting,
and profiler snapshots are shared by built-in and external runtime tasks. Legacy
numeric priorities are mapped onto phases for compatibility. Legacy runtime
events remain immediate; only runtimes that explicitly declare an events task
use the bounded scheduler queue. Component-slot simulation precedes the
engine-owned post-update render seam. Pause freezes simulation and queued-event
delivery while zero-delta render presentation remains available; async tasks do
not overlap unless they explicitly opt in.

- [x] Replace ad-hoc numeric ordering with declared phases (fixed simulation,
      variable update, late transform, pre-render, render-adjacent, and events)
      plus dependency edges, stable tie-breaking, and actionable cycle errors
- [x] Add explicit fixed-step clocks, bounded catch-up, pause/time-scale policy,
      and documented interpolation boundaries shared by physics, animation, AI,
      and deterministic VFX
- [x] Make runtimes dirty/event driven by default, with visibility/distance
      sleep, update-rate scaling, and deliberate wake reasons rather than
      unconditional polling
- [x] Enforce per-instance, per-type, per-space, and global CPU/GPU/event budgets
      with bounded queues and graceful throttling or disablement
- [x] Expose a profiler for phase/type/instance timings, update counts, runtime
      status, asset leases, particle/draw budgets, event queues, and network cost
- [x] Add lifecycle conformance tests for reload, dependency suspension,
      disable/enable, async cancellation, target deletion, and budget exhaustion

CPU time is measured around task entrypoints. GPU, particle, draw, and network
figures are declared or reported accounting units, not browser GPU timestamps or
packet capture. They make limits and attribution enforceable at the component
contract without claiming hardware-level measurement. Scheduler-specific tests
cover phase order, clocks, sleep/wake, budgets, replacement, and teardown; the
existing component lifecycle suites retain dependency suspension,
disable/enable, async-cancellation, and deletion coverage.

Acceptance and ordering: the phase/budget contract is now in place before the
runtime grows more physics, animation, navigation, or script-driven frame work.
Equal inputs produce stable phase order; a runaway instance is attributable and
containable; two reloads do not duplicate work; and disabled, sleeping, or
deleted components consume no continuing runtime budget.

## Tier 10 — Spatial queries & physics foundation

**Implemented CPU foundation:** `core.physics` owns a bounded spatial-query scene,
a fixed-step rigid-body world, capsule character controllers, and the component
adapters that keep their transient proxies synchronized with authored objects.
The implementation favors stable ordering, explicit budgets, and cleanup over a
large solver feature set.

- [x] Introduce one scene-query service for ray, segment, sphere, capsule, and
      box casts plus overlap tests, with collision layers/masks, trigger policy,
      stable hit ordering, ownership metadata, and allocation-bounded results
- [x] Separate reusable collider shapes from Walk Mode, supporting box, sphere,
      capsule, convex, and deliberately bounded static mesh shapes with live
      transform and enable/disable reconciliation
- [x] Add a fixed-step physics world with static, kinematic, and dynamic rigid
      bodies; explicit mass/material/gravity/locking controls; sleeping; and
      bounded collision/trigger event queues
- [x] Build the character controller on the same capsule/query contracts,
      including slopes, steps, grounding, moving platforms, and teleport reset
- [x] Add joints/constraints only after body identity, lifecycle, scale rules,
      serialization, and solver budgets are stable
- [x] Define deterministic expectations and a browser/Electron backend strategy;
      do not imply cross-engine or cross-device bitwise determinism without proof

This is a deliberately small CPU implementation, not a full game-physics
backend. It has no BVH, continuous collision detection, full contact manifolds,
soft bodies, or native/WASM backend. Triangle meshes are static-only, sweep and
contact results are bounded approximations, and the basic joint solver is not a
production constraint engine. Stable ordering is expected within one supported
JavaScript runtime for equal inputs; Grid makes no cross-browser, cross-device,
or bitwise determinism claim. Simulation authority is local, and persistence
stores authored configuration only—not velocities, contact caches, queues, or
other solver state. See [PHYSICS.md](./PHYSICS.md).

Acceptance and ordering: queries come before rigid bodies and are also consumed
by navigation, creator behaviors, VFX collision, audio occlusion, and perception.
Spawn/delete/reload must create and remove query/physics proxies exactly once;
casts must respect active layers and permissions; fixed-step stress tests must
remain bounded; and object persistence must store configuration, never opaque
solver internals.

## Tier 11 — Safe creator behaviors & scripting substrate

**Implemented bounded substrate:** trusted installed modules retain the native
behavior registry, while content-addressed creator JavaScript and version-1
visual graphs execute in dedicated Workers through one clone-only ABI. Explicit
grants, quota-owned resources, deferred transactional commands, permission-
filtered queries, and visible diagnostics keep the substrate smaller than a
general browser, C#, GDScript, or gameplay-module environment.

- [x] Ship the Tier 6 native starter behaviors first to exercise the capability
      API and establish expected event, query, transform, and action semantics
- [x] Define a versioned creator-runtime ABI made only of cloneable commands,
      events, queries, timers, deterministic random sources, and scoped storage;
      provide no raw DOM, engine object, filesystem, credential, or network access
- [x] Execute untrusted behavior code in an isolated worker/realm with explicit
      grants, content-hash identity, cancellation, memory/time/event quotas, and
      a kill path that cannot strand mutations or asset references
- [x] Route all writes through Tier 8 transactions and all world inspection
      through narrow services such as Tier 10 queries, with per-operation
      permission checks rather than ambient authority
- [x] Add compile/runtime diagnostics, source locations, logs, debugger pause,
      state inspection, compatible version pinning, and reload/state-migration
      rules without exposing other users' private data
- [x] Treat a visual graph as another frontend for the same bounded ABI, not a
      privileged execution path; validate cycles and cap graph/event recursion

Acceptance and ordering: native behaviors may grow before sandboxed scripts,
but arbitrary user code stays inert until isolation and budgets are demonstrably
enforced. A malicious or infinite script must not freeze rendering, escape its
grants, persist an unauthorized edit, or survive unload; missing/incompatible
code must preserve its authored record and fail visibly.

Creator Runtime v1 bounds cloneable source/messages/storage rather than claiming
an engine-level heap meter. Over-time or over-budget work is terminated in its
own Worker before its deferred command batch is applied. Script/graph state is
authored component data, lifecycle teardown clears Workers/timers/asset leases,
and staged candidates do not receive events before transaction promotion. See
[CREATOR_RUNTIME.md](./CREATOR_RUNTIME.md).

## Tier 12 — Multiplayer runtime authority & replication

**Implemented bounded contract:** persistent component configuration continues
to use existing object/layer permissions and sync paths. Runtime replication now
has explicit declarations, authority/ordering/provenance rules, signed transport,
owner-scoped validated provider handoff, a lifecycle-scoped runtime facade,
budgets, prediction/reconciliation, and diagnostics. Built-ins remain
deliberately local-only unless their definition and an authority provider opt in;
the contract does not retroactively make local simulation multiplayer-ready.

- [x] Declare per-field and per-runtime replication modes: authored
      configuration, owner-authored command, authoritative state, transient
      event, predicted presentation, or explicitly local-only
- [x] Define authority acquisition/transfer, stable simulation identity,
      monotonic revisions/ticks, validation, rejection, and signed provenance
      for shared component and Prefab-definition mutations
- [x] Add ordered snapshot/delta/event transport with late-join baselines,
      interest management, deduplication, rate/size budgets, and opaque record
      preservation for clients missing a definition
- [x] Add interpolation and, only where valuable, client prediction plus
      reconciliation; never turn every frame into a persisted property patch
- [x] Specify authority and reconnect behavior for physics bodies, AI agents,
      timelines, state machines, media/audio clocks, particles, and linked
      Prefab reconciliation before enabling each shared runtime
- [x] Surface latency, authority owner, revision, rejected commands, divergence,
      and bandwidth in runtime diagnostics and the profiler

Acceptance and ordering: define this contract before calling any new simulation
or cinematic feature multiplayer-ready. Two isolated profiles plus reconnect and
late join must converge without duplicate events or objects; rejected optimistic
work must roll back coherently; ownership transfer must not run two authorities;
and replication must stay within declared bandwidth/event budgets.

## Tier 13 — Camera components, animation & timelines

**Implemented bounded foundation:** `core.scene` owns separate navigation and
render cameras plus a consent-gated director. Versioned animation and timeline
assets evaluate typed presentation tracks, camera cuts, cues, nesting, preview,
recording, and deterministic local or validated-clock playback without turning
scrubbing into persistence writes.

- [x] Add Camera components with perspective/orthographic projection, clipping,
      clear/culling settings, priority, enabled state, preview, and an explicit
      local-user activation/consent policy
- [x] Add camera switching and blends through a camera director rather than
      letting components replace scene globals; preserve navigation ownership
      and safe fallback when a camera disappears
- [x] Introduce versioned animation clips with typed tracks targeting transforms
      and schema-addressed component properties, interpolation/tangents, events,
      layers/blending, masks, and deterministic clock selection
- [x] Build a timeline/sequencer asset over those clips for camera cuts, object
      and component tracks, model animation, audio, actions, markers, nesting,
      solo/mute, and bounded evaluation
- [x] Add keyframing, record, scrub, preview/restore, and runtime diagnostics;
      scrubbing must be a reversible editor preview rather than a persistence or
      network write on every pointer movement
- [x] Keep animation source assets, authored timeline state, transient playback
      state, and optional replicated clock state separate and versioned

Acceptance and ordering: camera and animation share Tier 9 clocks and Tier 8
typed property paths; networked playback requires a validated Tier 12 authority
adapter and remains opt-in rather than implied by the component. Saving,
reload, reverse/loop, seeking, and missing-target recovery must be deterministic;
closing preview restores the exact authored state; and deleting the active camera
must return control without trapping the user.

## Tier 14 — Navigation & engine-native AI

**Implemented bounded foundation:** `core.navigation` builds deterministic
heightfield graph data from explicit collider inputs and owns bounded path,
obstacle, agent, perception, blackboard, behavior-tree, and state-graph services.
Owner/server modes fail closed without a Tier 12 authority provider; local mode
and observer presentation remain usable without claiming shared AI.

- [x] Build versioned, content-addressed navigation data from explicit collider/
      walkable inputs, with async cancellable builds, agent radius/height/slope/
      step profiles, validation, and visible debug overlays
- [x] Add path and nearest-point queries, off-mesh links, area types/costs,
      dynamic obstacles, partial-path diagnostics, and bounded cache invalidation
- [x] Add Navigation Agent and Obstacle components with acceleration, stopping,
      avoidance quality tiers, stuck detection, and sleep/update-rate budgets
- [x] Provide engine-native perception queries (distance, view cone, occlusion,
      trigger/message input) on Tier 10 services, never unrestricted scene access
- [x] Add inspectable blackboards and behavior-tree/state-graph assets whose
      actions use the same safe capability ABI as creator behaviors
- [x] Define server/owner authority, path-result lifetime, and presentation
      interpolation before claiming shared AI behavior

Acceptance and ordering: navigation consumes stable colliders/queries and the
runtime budget system; shared agents additionally depend on Tier 12. Rebuilding
or unloading geometry must not leave stale paths, over-budget crowds must degrade
predictably, saved navigation inputs must rebuild without machine-specific state,
and two authorities must never drive one shared agent.

## Tier 15 — Audio, rendering & world-UI component families

**Implemented bounded families:** Audio Source now routes through a shared mixer
and environment service; renderer features compose through shared budget and
presentation ownership; and World UI renders validated accessible documents on
trusted local DOM surfaces. Authored records persist normally while live audio,
GPU, DOM, focus, and event state remains transient and explicitly local-only.

### Audio family

- [x] Add mixer buses, sends, snapshots, priorities/voice limits, metering,
      filters, reverb zones, listener policy, fades/scheduling, and sample-accurate
      clock hooks where the browser backend supports them
- [x] Add query-based occlusion/obstruction and bounded environmental zones,
      with clear local accessibility controls and graceful non-spatial fallback

### Rendering family

- [x] Add first-class mesh renderer/material-slot, LOD group, decal, reflection/
      light probe, richer light, render-layer, and visibility/occlusion components
      over shared renderer budgets and asset/material ownership rules
- [x] Land bounded ordered post-processing, content-addressed shader assets,
      per-material-slot ownership, and multi-emitter VFX foundations without
      letting individual components replace shared renderer state or bypass
      GPU-cost policy. The [growth checklist](#vfx-shader-and-post-processing-growth)
      tracks the remaining authoring, GPU simulation, and renderer work.

### World-UI family

- [x] Define a component-owned UI document/layout model with canvas/panel, text,
      image, button, input, scroll, anchors, focus/navigation, localization, and
      accessible event semantics; reuse managed-window/input services where they
      fit instead of creating a second global UI stack
- [x] Separate trusted local DOM surfaces from replicated authored UI data and
      sandboxed behavior events; remote web content must retain the existing
      framing, consent, and compositor limitations

Acceptance and ordering: add these as small vertical slices after shared schema,
transactions, scheduling, queries, and profiler contracts are available. Every
family must survive save/restore and dependency reload, dispose GPU/audio/DOM
resources exactly once, expose realistic budgets and fallbacks, remain usable
with accessibility/performance overrides, and document which behavior is local,
authored/persistent, or actually replicated.

## Tier 16 — Shared runtime activation

**First bounded vertical slice:** activate State Machine on the Tier 12 runtime
contract before widening replication to physics, AI, timelines, media, or VFX.
Current state and variables are transient authoritative data; authored states,
transitions, actions, and initial variables continue through normal component
transactions and persistence.

- [x] Auto-acquire fixed layer-owner authority only for the matching local
      signer; keep visitors as followers and Plaza fail-closed
- [x] Route State Machine actions through signed, bounded runtime commands and
      validate remote callers against object/space mutation permissions
- [x] Execute exit/transition/enter action chains exactly once on the authority,
      including reentrant transitions, then publish the final state
- [x] Apply state and variable baselines on followers without replaying authored
      actions or writing transient state into persisted component properties
- [x] Send preserved-revision periodic baselines so late join and reconnect
      converge without requiring a later mutation
- [x] Cover permission rejection, convergence, fixed-owner activation,
      reentrant queues, late join/reconnect, dependency reload, two isolated
      profiles, profiler diagnostics, and the normal build gate

Acceptance and ordering: this tier is complete when two isolated profiles show
one authority, one follower, and exactly-once actions across reconnect and
`core.network`/`core.components` reload. Transform Animator prediction is the
next separate slice; it is not implied by State Machine activation.

## Tier 17 — Network-aligned synchronized playback

**Bounded slice complete:** align presentation clocks for visitors without
streaming animation transforms, mixer nodes, or media frames. The layer owner
remains the fixed runtime authority, authored configuration still follows the
ordinary signed component path, and Plaza remains fail-closed. Focused
replication/cinematic/rendering suites, a two-profile late-join exercise,
dependency reloads, and the build gate cover this bounded contract.

- [x] Derive a bounded network-aligned wall clock from server latency
      probes with stable server-lifetime clock IDs, expose offset/round-trip
      diagnostics, expire stale samples, and bridge hidden or foreign-clock
      playback with bounded monotonic phase age
- [x] Have a newly registered follower proactively request its first baseline,
      then retry through the rate-limited maintenance path until one arrives
- [x] Activate Transform Animator as `predicted-presentation`: predict safe
      play/pause/reverse controls, reconcile to sparse authority samples, and
      keep completion actions authority-only
- [x] Activate Model Animation and Audio Source as sparse
      `authoritative-state` clocks, including delayed asset readiness and local
      browser audio-consent recovery; synchronized model changes hard-cut while
      local opt-out retains cross-fades, and hydrated audio joins current gain
      without suppressing fades on later play edges
- [x] Default new Timelines to `clock: "replicated"` plus
      `replicateClock: true`; local clock choices remain an explicit opt-out,
      and followers do not replay cues, action lists, or bypass camera consent
- [x] Extend sparse transport to FileEntity audio/video, Media Screen video,
      Space Skybox video, Particle Effects, and VFX Graph, keeping browser
      autoplay/asset readiness local and never serializing media frames or live
      particle buffers
- [x] Add authoritative Dynamic Rigid Body snapshots and permission-checked
      force/impulse/wake commands while leaving controllers and contact events
      local
- [x] Align FileEntity GIF/model and explicitly decoded Media Screen/Space
      Skybox animation through a sparse authority-stamped phase that bridges
      foreign server clocks; anchor shader/material, post-process, ambient
      entity, and built-in behavior presentation to one sparse layer-owner
      phase with a Plaza/local fallback
- [x] Cover permission rejection, pause/seek/reverse/loop convergence, late
      join/reconnect, missing assets, autoplay blocking, hot reload, profiler
      budgets, and two isolated profiles before calling the slice complete

Acceptance and ordering: synchronized playback sends sparse versioned transport
state (`time`, play state, direction/rate, cycle, transport revision, and a
network-aligned sample time), not per-frame presentation data or persistent
property patches. `syncPlayback: false` keeps Transform Animator, Model
Animation, Audio Source, Media Screen, Space Skybox, Particle Effects, or VFX
Graph local. FileEntity, Media Screen, and Space Skybox animated visuals expose
the equivalent `syncVisualTime` opt-out. Dynamic Rigid Body exposes its own
`syncSimulation` opt-out. Character controllers, collision/trigger events,
navigation/AI runtime, Creator runtime state, remaining rendering presentation
state, and World UI runtime/input events remain separate future adapters rather
than being implied by this tier.

## Cross-tier release rule

A checked box in these tiers should identify a tested runtime contract, not only
an inspector control. Each vertical slice needs focused unit coverage, component
and persistence tests, two consecutive module reloads, `npm run build`, and a
real UI exercise. Physics, authority, untrusted scripting, or multiplayer claims
also require adversarial/budget tests and at least two isolated profiles. Partial
delivery should be named as such; no tier by itself constitutes full engine
parity.
