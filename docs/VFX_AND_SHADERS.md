# VFX and Shader Architecture

This guide covers the original Particle Effects, Material Surface, and Space
Camera Effects components. The [rendering family guide](./AUDIO_RENDERING_WORLD_UI.md#shared-rendering-ownership)
covers the additional VFX Graph, Shader Asset, and Post-process Stack components.

| System | Serialized host | Runtime owner | Current scope |
|---|---|---|---|
| `particle-effects` v4 | Object component | Component runtime | One CPU emitter rendered as one point-sprite batch |
| `material-surface` v3 | Object component | Component runtime wrapping authored materials | PBR-preserving fragment statements on the object's mesh materials |
| `space-camera-effects` v1 | Space component | `core.scene` `PostProcessManager` | One color-only full-screen pass for the active local camera |

They share the ordinary component permission, persistence, migration, and
synchronization paths. They do not share shader source, render targets, or
lifecycle ownership, and they are not yet a Unity VFX Graph, Shuriken module
stack, Unreal Niagara system, or general post-processing graph. The remaining
work is tracked in `docs/COMPONENT_ROADMAP.md`.

## Particle / Effects v4

The emitter simulation remains CPU-side. A runtime owns its particle pool,
typed geometry buffers, shader material, optional texture reference, and
transient accumulators. Only authored properties persist. With
`syncPlayback` enabled (the default), the layer owner publishes sparse
transport, seed/phase, emitter state, and action edges; live particles and
geometry buffers never cross the network.

### Timing and reproducibility

- Every emitter has its own Mulberry32 random stream. Shape sampling, speed and
  lifetime variance, rotation variance, and turbulence seeds all consume that
  stream; Grid never mutates global random state.
- `restart` clears live particles, resets the authored seed, and starts the
  timing window again. Given the same component properties and the same action
  and simulation schedule, it reproduces the particle sequence.
- New emitters default to fixed 60 Hz integration. This makes equivalent
  elapsed time produce the same state across different render-frame chunking.
  Render-frame emitter movement is queued as timed path segments and consumed
  alongside each fixed step, so time-rate and distance-rate emission keep the
  same ordering and seeded result across equivalent frame chunking.
  Fixed catch-up is capped at 30 steps in one rendered frame, so a long stall
  is intentionally bounded rather than simulated without limit; accepted
  motion is compressed into that bounded simulation span.
- Version 2 saves migrate to Per Frame timing. This preserves their old
  integration behavior instead of silently changing an existing effect.
- Playback speed scales time emission and particle aging. Zero freezes that
  simulation. `pause` also freezes live particles. Both states continue to
  rebase the observed emitter transform, so movement while frozen cannot turn
  into a catch-up trail, while preserving the fractional distance threshold
  and partial fixed-step progress already accumulated before the freeze.
- Fixed-mode prewarm uses exact 1/60-second steps when the lifetime fits the
  240-step budget (up to four seconds). Legacy Per Frame mode keeps its prior
  30 Hz-targeted full-span cadence. Prewarm never exceeds 240 steps; longer
  spans approximate the full lifetime with larger steps.

Deterministic here means deterministic within this CPU implementation and
input schedule. Shared playback is not a live authoritative particle snapshot
or lockstep network guarantee: each peer reconstructs presentation locally,
catch-up is capped at four seconds, and algorithm changes still require an
explicit compatibility path. Start, stop, pause/resume, restart/reset, and
burst requests use signed permission-checked commands; only the authority emits
effect side effects.

For an older late join, Grid restores a compact generator checkpoint instead of
simulating unbounded history. The follower intentionally starts with no live
particles, but generator state, future IDs, scheduled emission, and later action
edges continue from the authority checkpoint. Existing authority particles are
therefore absent only for their remaining lifetime.

### Time and distance emission

Particles per second, scheduled bursts, start delay, duration, looping, and
prewarm use the simulation clock. In world simulation space,
`rateOverDistance` may additionally emit particles per world unit along host
motion. Samples are interpolated at distance thresholds between the previous
and current emitter positions so a fast transform leaves an even trail.

Distance emission is presentation behavior: it observes the host's local
client transform and does not persist particle positions. At most 512
distance-scheduled particles are retained from one rendered movement frame;
excess whole thresholds are consumed so a teleport cannot create an unbounded
catch-up queue. The ordinary `maxParticles` capacity still applies.

### Current renderer boundary

All live particles in one component use one `THREE.Points` object and one
shader material. It supports a procedural soft disc or one image/flipbook,
normal, additive, subtractive, or multiply blending, gradient color, curve
size, sprite rotation, and local or world simulation. Multiply and subtractive
fold particle alpha into their color factors so soft edges and fades remain
gradual. It does not provide mesh particles, ribbons,
stretched billboards, soft-particle depth fades, collision, events,
sub-emitters, GPU simulation, or engine-wide LOD/budget arbitration.

## Material / Surface v3 shader contract

Surface shader mode clones the targeted authored material slots, just as
Standard Surface mode does. It does not replace them with a raw `ShaderMaterial`.
Instead, Grid:

1. calls the authored material's `onBeforeCompile` hook;
2. adds local-position and UV varyings at Three.js's standard project hook;
3. runs the selected preset and optional custom fragment statements immediately
   before the standard opaque output hook; and
4. lets Three.js continue through output, tone mapping, color conversion, and
   fog.

This preserves the base material's lighting model, maps, defines, shadow
participation, and authored compile hook when it exposes the expected standard
shader chunks. A source-derived key is appended to the authored
`customProgramCacheKey`, so different custom bodies cannot accidentally share a
compiled program. Late-loaded meshes are reconciled too. Disable, replacement,
or teardown clears tracked uniform sets, disposes the clones, and restores the
exact original material pointers.

### Available fragment names

Custom statements may read:

- `gridTime`: synchronized presentation seconds by default, with accumulated
  local runtime time as the offline or explicit `syncTime: false` fallback;
- `gridDeltaTime`: the latest bounded frame delta;
- `gridIntensity`: the authored 0..4 intensity;
- `gridLocalPosition`: the material vertex's transformed local position; and
- `gridUv`: the material UV.

The supported outputs are modifications to `outgoingLight` and
`diffuseColor.a`. The body runs once per rendered fragment. It cannot declare
author-defined uniforms or texture slots through the component schema, and
there is no custom vertex body, include mechanism, shader asset, node graph, or
material-slot selector in this version.

### Validation and failure behavior

Built-in surface presets run without additional consent. Authored custom source
stays serialized but is omitted from the compiled body unless that user enables
the shared, default-off **Custom shaders** setting under Visual Effects. The
component reports the blocked state locally; changing consent rebuilds the hook
without editing synchronized component data.

Custom source is limited to 4,096 JavaScript characters. Validation first
applies GLSL escaped-newline splicing, then removes comments, so a blocked token
cannot be hidden across physical lines. It rejects preprocessor directives,
calls or definitions of `main`, `for`/`while`/`do` loops, `return`, `discard`,
direct framebuffer/depth output names, and braces that are unbalanced or would
close Grid's wrapper block. These checks reduce obvious unbounded or
structurally incompatible input; they do not prove GLSL syntax, portability, or
GPU cost. An invalid expression may still cause Three.js's material shader
compilation to fail, and Material Surface does not yet have the direct-render
fallback/status diagnostics that Camera Effects has.

If an authored/third-party material does not expose the standard
`<project_vertex>` and `<opaque_fragment>` hooks after its own compile hook,
Grid warns and leaves that shader uninjected. Standard restyling still follows
the component's ordinary material path.

## Space Camera Effects v1

Camera Effects is space-authored but client-rendered. The component serializes
only a preset, 0..1 intensity, and inline custom fragment body. Its runtime
passes that configuration and an opaque owner token to `core.scene`; it never
owns an `EffectComposer` or render target itself.

`PostProcessManager` is the sole renderer-bound owner for the active local
camera. Its `uTime` and `uFrame` derive from the fresh network presentation
clock when available and retain local accumulated timing while offline. An
active effect creates exactly this pipeline:

1. `RenderPass` draws the Three.js world;
2. one `ShaderPass` applies the selected color body; and
3. `OutputPass` writes the final output.

None, zero intensity, a space without the component, or the local opt-out uses
the original direct `renderer.render(scene, camera)` path and creates no
composer. Runtime owner tokens make reset conditional: cleanup from an old
space/component runtime cannot erase a newer owner's effect. Resize and device
pixel ratio changes update the composer and `uResolution`; scene teardown
disposes every pass and render target.

Grid UI is not part of this composer. Managed DOM windows, menus, and controls
remain outside the processed WebGL world canvas. Each user can independently
disable **Space camera effects** in Visual Effects settings. The synchronized
space component remains authored and other users may continue to see it.
Built-in presets need no additional consent. Authored custom GLSL is preserved
but does not run unless that user explicitly enables **Custom shaders**,
which defaults off and responds immediately when changed.

### Custom camera fragment contract

The wrapper provides:

- `uv` and `originalColor`;
- mutable `color`, which the body should write;
- `tDiffuse` for additional samples of the current color frame;
- `uTime`, `uDeltaTime`, and `uFrame`;
- `uResolution` in physical pixels;
- camera scalar values `uCameraNear` and `uCameraFar`; and
- `uIntensity`, followed by Grid's final mix from original to processed color.

The source limit is 16 KiB of UTF-8. Validation applies GLSL escaped-newline
splicing before comment stripping so blocked tokens cannot be split across
physical lines. Empty custom bodies, preprocessor directives, second `main`
functions, loops, `return`, `discard`, direct framebuffer/depth writes, image
stores, and braces that are unbalanced or would close Grid's wrapper are
rejected. This keeps Grid's final intensity blend in control of the output.
Camera near/far values do not imply a depth texture: v1 supplies only the
rendered color frame, so depth-, normal-, and motion-aware effects are not
implemented.

The manager checks only the fullscreen effect pass, into an offscreen composer
buffer, while Three.js's shader-error hook is installed. The scene RenderPass
is outside that validation window, so a broken world material cannot be
misattributed to and disable a valid camera effect. A camera-pass compile or
runtime failure disposes the pipeline, restores the screen render target,
reports a bounded error on the component, and redraws the ordinary scene
directly. Later frames stay on the direct path until the component changes or
the local setting is toggled to retry.

## Trust and performance boundary

Both custom shader fields are serialized authored data and can reach other
clients through the normal space/object synchronization path. When allowed to
run, they execute only as WebGL GLSL in each client's renderer; neither field
executes JavaScript or code in Electron's main/preload process. Both custom
material and camera source require explicit per-user **Custom shaders**
consent. That isolation does not make shaders free or fully safe: a
syntactically valid, loop-free fragment expression can still be expensive on a
large surface or full-resolution frame.

Permissions decide who may edit the hosting object or space. Source caps,
structural validation, lazy resource ownership, the Camera Effects local
opt-out, and default-off custom-shader consent bound the MVP. Shader Asset and Post-process Stack extend those boundaries with declared
inputs, compatibility validation, renderer budgets, and diagnostics. GPU
particle simulation remains open in the
[component roadmap](./COMPONENT_ROADMAP.md#vfx-shader-and-post-processing-growth).

## Official parity references

- [Unity Particle System module component reference](https://docs.unity3d.com/Manual/ParticleSystemModules.html)
  is the comparison baseline for an enableable module-oriented particle
  component, including emission, shape, lifetime, collision, sub-emitter,
  trail, light, custom-data, and renderer modules.
- [Epic's Niagara overview](https://dev.epicgames.com/documentation/en-us/unreal-engine/overview-of-niagara-effects-for-unreal-engine)
  describes the broader system/emitter/module/parameter model, ordered stacks,
  multiple renderers, reusable modules, and authoring workflow behind the
  roadmap's Niagara comparisons.
- [Epic's Niagara events and event handlers overview](https://dev.epicgames.com/documentation/unreal-engine/events-and-event-handlers-in-niagara-effects-for-unreal-engine)
  is the reference for emitter interaction through generated location, death,
  and collision events and event-handler responses.
