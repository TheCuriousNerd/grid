# Audio, Rendering, and World UI Components

Tier 15 adds bounded component families over shared audio, renderer, physics,
asset, input, and UI services. These are engine foundations, not a claim of
desktop-engine feature parity: every authored record is serializable, every
runtime allocation has one owner, and unsupported backends degrade explicitly.

## State and trust boundaries

| Surface | Authored and persisted | Transient and local | Runtime replicated now |
|---|---|---|---|
| Audio | mixer buses, sends, snapshots, zones, source routing, playback sync opt-outs | Web Audio nodes, voice allocation, meters, schedules, occlusion, listener/accessibility/browser consent | Audio Source, FileEntity media, Media Screen video, and Space Skybox video sparse transport |
| Rendering | mesh/slot policy, LOD, lights, decals, probes, visibility, shader/post/VFX assets | materials, targets, compiled hooks, probe textures, live particles, presentation layers | particle/VFX sparse deterministic transport, authority-stamped animated-image/file phases, plus shared shader/material/post-process time |
| World UI | bounded document/layout, asset references, labels and event names | DOM, focus, input values, scroll, throttling and emitted events | none; events are `local-only` |

The Tier 12 declarations make these boundaries machine-readable. Persisted
configuration, including a World UI document, still uses ordinary component
transactions, space synchronization, and permissions; the last column refers
only to live runtime state/events.
Transient state never becomes a per-frame object or space property patch.

## Audio family

`core.audio` owns one `AudioMixer` and `AudioEnvironment`. The space-level
Audio Mixer component supplies a bounded bus graph with parent routing, gain,
mute/solo, filters, pre/post-fader sends, named snapshots, fades, priority voice
allocation, global/per-bus limits, meters, dynamic-range presets, and a local
listener policy. Audio Source registers through that mixer while preserving its
existing media lifecycle and deterministic cleanup.

With `syncPlayback` enabled, the layer owner publishes sparse Audio Source
transport state: play/pause/stop, position, loop cycle, transport revision, and
a `core.network`-aligned sample time. Visitors advance that state to their local
aligned time instead of receiving audio frames. Play, pause, stop, toggle, and
seek are permission-checked authority commands. The desired shared state remains
valid even when the audio asset is still loading.

Audible playback remains subject to each user's browser and accessibility
policy. An autoplay rejection does not abort component registration or discard
the shared clock; Grid reports that audio is synchronized but blocked, then
retries after a local user gesture. Local mute, mixer allocation, spatialization,
occlusion, listener policy, and volume remain local presentation decisions.
When a late join or reconnect hydrates an already-playing source, the follower
seeks to the resolved position and joins at the current authored gain rather
than replaying `fadeIn` from zero. A later authoritative transition from paused
or stopped to playing still uses the authored fade, while repeated maintenance
samples do not restart it.

Scheduling exposes Web Audio time when that backend exists. A compatible
buffer-backed transport with `start(when)` can honor sample-accurate starts;
the built-in HTML media Audio Source uses best-effort timers and does not claim
sample accuracy. Delayed starts and fades are cancellable; the fallback backend
retains ordering, voice stealing, snapshot, and diagnostic behavior. Reverb
uses one shared bounded convolution path, and the optional compressor implements
the reduced and night dynamic-range modes.

FileEntity audio/video, Media Screen video, and video Space Skyboxes use the
same sparse transport principles with asset identity, rate, loop, and late-byte
recovery. Runtime registration precedes local asset hydration, so an already
playing source catches up when its bytes arrive instead of restarting from its
authored autoplay setting. Audible consent and volume are still per client.

Audio Environment Zone components declare sphere or box regions with priority,
gain, low-pass obstruction, and reverb send. The environment evaluates at most
the declared occlusion-query budget per tick through `core.physics` segment
casts. Missing physics, disabled spatial audio/occlusion/reverb accessibility
settings, or unavailable Web Audio fail to audible non-spatial behavior instead
of silencing a source. The highest-priority applicable zone wins, with stable ID
ordering as the tie breaker.

Hard limits are published as `AUDIO_MIXER_LIMITS`: 32 buses, 8 sends per bus,
32 snapshots, 256 registered sources, 64 active voices, 32 voices per bus, 64
zones, and 16 occlusion queries per environment tick by default.

## Shared rendering ownership

`RenderFeatureManager` arbitrates draw-call, triangle, texture, light, shadow,
decal, probe, post-pass, shader-program, VFX-emitter, particle, and ribbon
budgets. Higher-priority features win deterministically. A failed feature is
quarantined, releases its reservation immediately, and retries only after an
explicit update.

Reservations use renderer-facing work rather than one nominal unit per
component: projected Decals charge generated geometry, Reflection Probes charge
the visible scene across six cube faces plus the complete mip chain, shadowed
lights charge current caster draw calls/triangles and every shadow-map face,
and post stacks include full-size composer buffers, auxiliary inputs, and each
authored resolution-scaled target. Probe reservations refresh before capture;
component rebuilds refresh the other reservations.

Its `RenderPresentationManager` composes independent node and material owners.
Mesh Renderer, LOD, visibility, Reflection Probe, Shader Asset, and Material /
Surface therefore layer changes over the same authored base. Removing one
owner restores the surviving layers and, after the last owner, the exact base
material/node state. Components never replace the scene renderer or keep a
foreign material wrapper as their restoration source.

The first-class rendering components are:

- **Mesh Renderer:** visibility, shadows, layers, tint/opacity, wireframe, and
  stable material-slot selection.
- **LOD Group:** deterministic child selection by render-camera distance.
- **Decal:** bounded geometry projected against a selected host mesh.
- **Reflection / Light Probe:** throttled cube capture applied through material
  ownership; captured textures are transient and renderer-owned.
- **Render Light:** point, spot, directional, hemisphere, and rectangular area
  modes with shared light/shadow budgets.
- **Render Layer / Visibility:** distance, layer, frustum, and bounded
  physics-query occlusion; the host's own proxies are excluded.
- **Post-process Stack:** ordered reusable pass assets with explicit inputs,
  priority, enable/disable, scale, pre/post-tone-map placement, and per-pass
  failure isolation.
- **Shader Asset:** content-addressed surface programs, typed uniforms, stable
  slot selectors, and exact hook restoration behind default-off Custom shaders
  consent.
- **VFX Graph:** versioned emitters/modules with sprite, mesh-primitive, ribbon,
  light, and decal-plane outputs plus bounded collisions and event chaining.

### Post-processing and shader fallbacks

The scene owns the composer, HDR render target, depth/normal/camera-motion
inputs, tone-map boundary, low-resolution intermediate targets, and color-pass
fusion. Built-in outline, depth fog, depth of field, motion blur, SSAO, bloom,
and color effects declare only the inputs they use. One invalid pass is omitted
without discarding its siblings. XR uses the scene's direct-render safe path
when a compatible composer path is not available.

Shader source validation rejects arbitrary entry points, loops, early exits,
discard/depth/framebuffer writes, and unbounded selectors. Reusable assets carry
a content hash and instance-local uniforms. Authored GLSL remains inert until
the user enables **Cyberdeck → Settings → General → Visual Effects → Custom shaders**.

VFX assets may request a GPU backend, but this foundation reports and uses the
deterministic `cpu-fallback`; it does not pretend to provide compute-particle or
Niagara parity. Mesh output is bounded to built-in primitives, ribbon output is
line based, and VFX decal output is a bounded plane. Dedicated Decal components
use projected geometry.

Particle Effects and VFX Graph synchronize transport by default without sending
live particle buffers. The layer owner publishes sparse phase, seed/emitter
state, and bounded action edges; visitors reconstruct up to four seconds of the
deterministic CPU presentation. Older joins restore a compact generator
checkpoint with no live-particle array, preserving future emissions while
intentionally omitting the authority's already-live particles. Shader Asset and
Material Surface expose a `syncTime` opt-out and otherwise derive their time
uniforms from the personal layer's sparse owner phase. Scene post-process
`uTime`/`uFrame` uses that same presentation clock. Every loaded composition
layer keeps its own owner phase, so an overlaid visitor layer does not inherit
the viewer's active-layer clock. Foreign server domains re-anchor locally;
Plaza falls back to local time. Compiled shaders, render targets, probe
textures, and draw buffers remain local resources.

## World UI family

World UI accepts a versioned document containing only `canvas`, `panel`,
`text`, `image`, `button`, `input`, and `scroll` nodes. The validator caps node
count, depth, children, text/input lengths, event rate, and payload size. Layout
supports row/column flow, grid, anchors, size constraints, padding, gaps, and
scrolling. Text and accessible names can carry localization keys with authored
fallback strings.

The runtime creates trusted native elements through DOM constructors; it never
accepts HTML, script, CSS text, or remote web URLs. Images resolve through
Grid's asset pipeline. Buttons and inputs emit bounded JSON event records into
the existing component event boundary. Authored event names are data, not code,
and remain local until a future explicitly permissioned Tier 12 command/event
contract enables sharing.

Focus, directional navigation, keyboard/input suppression, form values, scroll
positions, and input enablement are transient. `WindowManager`,
`InputController`, and `WorldInteractions` recognize the trusted surface
boundary so typing or navigating a panel cannot trigger world shortcuts. A UI
module reload reconstructs fresh DOM; teardown removes listeners, focus state,
asset handles, and the CSS3D surface exactly once.

## Verification

Run the focused family suite and adjacent integration suites:

```bash
npm run test:rendering
npm run test:components
npm run test:replication
npm run test:input
npm run test:windows
npm run build
```

Runtime release checks additionally reload `core.audio`, `core.scene`,
`core.ui`, and `core.components` twice, restore a persisted host, exercise the
settings consent toggles and World UI focus in a real browser, and inspect
manager diagnostics for duplicate owners or leaked resources.
