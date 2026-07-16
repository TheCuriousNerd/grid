# Component Power Roadmap

Goal: make Grid's object components feel like a real engine to creators — especially
people arriving from Unity. This roadmap came out of a full audit of the component
stack (framework, editor, models, particles, materials/lighting, logic components,
entity UX) on 2026-07-16.

## Diagnosis (why components felt anemic)

1. **The renderer shipped with everything off** — no shadow maps, no tone mapping,
   no `scene.environment` IBL, no fog, no post-processing. Material metalness/roughness
   sliders barely read because nothing reflected; emissive clipped to white; primitives
   were unlit wireframes that ignored lights entirely.
2. **The property schema had no curve, gradient, vector, or object-reference types.**
   The framework (versioned migrations, generation-guarded async, permission-gated sync)
   is solid, but its field vocabulary capped every component at scalars and 2-stop lerps.
3. **Built-ins stop at demo depth.** Particles are a point-cone emitter with hardcoded
   variance and no textures; materials have zero texture map slots; models fail on
   Draco/KTX2-compressed GLBs; the Behavior pipeline ships with zero registered behaviors.

Tiers are ordered by dependency: Tier 1 changes how every space looks immediately,
Tier 2 is the infrastructure the later tiers consume.

**Status:** Tiers 1-4 landed 2026-07-16 (Tier 1+2: PR #68; Tier 3+4 stacked on it) — all suites green (component/objects/
spaces/templates/scene-environment, 250 tests), reviewed with adversarial
verification, and verified live in the browser (shadows, IBL, new primitives,
and every new field editor exercised end to end).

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

- [x] Blending mode enum (normal/additive) — the sparks/glow look
- [x] Texture sprites + flipbook (texture sheet) animation
- [x] Emitter shapes: sphere, hemisphere, box, circle, cone-with-radius (+ arc)
- [x] World-space simulation toggle (smoke trails detach from moving objects)
- [x] Gradient color-over-lifetime + curve size-over-lifetime (consumes Tier 2)
- [x] Authorable speed/lifetime variance (replace hardcoded ±25% / ±20%)
- [x] Per-particle rotation (start rotation + rotation over lifetime)
- [x] Scheduled/looping bursts; duration/looping/start-delay/prewarm
- [x] 3D gravity vector + drag; optional noise/turbulence
- [x] Optional fade-out toggle (stop force-multiplying alpha by 1-progress)
- [x] Perf: particle pooling, partial buffer uploads, then raise the 2000 cap

## Tier 4 — Materials & models

- [x] Texture map slots on Material Surface: albedo, normal (+scale), roughness,
      metalness, emissive, AO — with tiling/offset (asset pipeline already proven
      in SpaceGridComponent)
- [x] Transparency mode enum: opaque / cutout (alphaTest) / fade
- [x] Draco + KTX2 + meshopt decoders wired into GLTFLoader (bundled locally) —
      unblocks optimized marketplace GLBs
- [x] castShadow/receiveShadow toggles on Model component
- [x] Animation clip dropdown (from loaded clips) instead of free-text field
- [x] Animation finished events surfaced to triggers; `play {clip, fade, speed}` args
- [x] Native-scale mode (`fit` vs `native × multiplier`) for real-world-unit models
- [ ] Per-material-slot targeting for overrides (stretch)

## Tier 5 — Logic & editor power

- [ ] Starter behavior pack: spin, hover/bob, look-at, patrol, follow-player
      (registry + capability API already built, ships empty)
- [ ] `wait` action type in trigger action lists (turns them into sequencing tools)
- [ ] Trigger volume `stay` event + repeat interval
- [ ] TransformAnimator: multi-waypoint paths + completion event
- [ ] Form-based State Machine editor (replace raw JSON textareas)
- [ ] Undo for component edits (UndoHistory exists; ComponentEditor bypasses it)
- [ ] Live preview while scrubbing sliders (commit on `input` with debounce)
- [ ] Copy/paste component + per-field reset-to-default
- [ ] Drag-and-drop into asset slots; click-to-pick object references
- [ ] Selection-driven gizmo visibility (show light/volume gizmos when selected)
