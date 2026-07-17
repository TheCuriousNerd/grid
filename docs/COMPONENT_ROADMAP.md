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
PR #70), and the bounded shader/camera-effects Tier 5 landed in PR #85 on
2026-07-17. The checked items below are implemented on `main`. Unchecked items
are the remaining roadmap; they must not be inferred from a similarly named control.
The current runtime contracts and ownership model are documented in
`docs/VFX_AND_SHADERS.md`.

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
- [ ] Per-material-slot targeting for overrides (stretch)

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

## Unity Shuriken / Unreal Niagara parity gaps (future)

The current particle component is one CPU emitter and one point-sprite renderer;
Material Surface is one fragment hook; Camera Effects is one color-only pass.
Reaching engine-class authoring requires the following explicit work.
The official Unity and Epic comparison sources are linked in
`docs/VFX_AND_SHADERS.md`.

### Effect composition and modules

- [ ] Reusable VFX assets containing multiple emitters with shared transforms,
      parameters, start/stop state, and deterministic orchestration
- [ ] An ordered, enableable particle module stack instead of one flat property
      schema (spawn, initialize, forces, color, size, rotation, renderer)
- [ ] Module presets, duplication, per-module reset, and versioned migration for
      both built-in and trusted extension modules
- [ ] Timeline/scrubbing preview, warmup controls, emitter solo/mute, bounds
      inspection, and per-module runtime diagnostics

### Simulation, collision, and events

- [ ] World geometry, plane, and optional depth-buffer collision with bounce,
      friction, kill, and collision-quality controls
- [ ] Spawn, death, collision, and custom particle events with bounded event
      queues and no per-frame persistence/network traffic
- [ ] Sub-emitters triggered by those events, with recursion/depth, live-count,
      and per-frame spawn budgets
- [ ] Attractors, force volumes, vector fields, orbit/vortex modules, velocity
      over life, and inherit-emitter-velocity controls

### Particle renderers

- [ ] Dedicated billboard/sprite renderer controls (camera-facing mode,
      stretched billboards, sort mode, soft particles, lighting, and shadows)
- [ ] Instanced mesh particles with material/LOD rules
- [ ] Ribbon and trail renderers with width/color over life and bounded segment
      storage
- [ ] Optional light and decal outputs with strict per-effect and global budgets

### GPU budget, LOD, and scalability

- [ ] GPU simulation/compaction for high counts, with a documented CPU fallback
      and deterministic expectations
- [ ] Per-effect and global live-particle, spawn, draw-call, texture-memory, and
      simulation-time budgets with profiler visibility
- [ ] Distance/screen-size LOD, update-rate scaling, offscreen sleep/culling,
      fixed bounds, and quality tiers for desktop, integrated GPUs, and XR
- [ ] Stable transparent sorting policy across emitters and renderer types

### Shader assets and authoring

- [ ] Reusable content-addressed shader assets instead of only inline component
      text, with dependency/include policy and explicit compatibility versions
- [ ] Declared scalar/vector/color/texture uniforms exposed as safe component
      fields and instance overrides
- [ ] A shader/node editor, preview mesh, compile diagnostics, and generated
      source inspection
- [ ] Vertex-stage/deformation hooks, per-material-slot targeting, shared shader
      variants, and an intentional shadow/depth-pass contract
- [ ] Surface-shader failure fallback and diagnostics comparable to Camera
      Effects, plus author and client GPU-cost tooling

### Post-processing stack

- [ ] Ordered multiple passes with per-pass enable, intensity, parameters, and
      deterministic output/tone-mapping placement
- [ ] Reusable post-process assets/presets and space-level stack editing
- [ ] Depth, normal, and motion inputs for fog, outlines, SSAO, depth of field,
      motion blur, and other scene-aware effects
- [ ] HDR bloom and exposure-aware effects, render-target format selection,
      resolution scaling, pass fusion, and VR/stereo support
- [ ] Per-pass failure isolation and local accessibility/performance overrides
      beyond the current all-camera-effects toggle

## Tier 6 — Logic & editor power

- [ ] Starter behavior pack: spin, hover/bob, look-at, patrol, follow-player
      (registry + capability API already built, ships empty)
- [ ] `wait` action type in trigger action lists (turns them into sequencing tools)
- [ ] Trigger volume `stay` event + repeat interval
- [ ] TransformAnimator: multi-waypoint paths + completion event
- [ ] Form-based State Machine editor (replace raw JSON textareas)
- [ ] Undo for component edits (UndoHistory exists; ComponentEditor bypasses it)
- [ ] Live preview while scrubbing sliders (commit on `input` with debounce)
- [x] Copy/paste components through a versioned in-app/system clipboard format
- [ ] Per-field reset-to-default
- [ ] Drag-and-drop into asset slots; click-to-pick object references
- [ ] Selection-driven gizmo visibility (show light/volume gizmos when selected)
