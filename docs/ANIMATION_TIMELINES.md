# Camera, Animation, and Timeline Runtime

Tier 13 adds local cinematic cameras and a bounded, reversible animation
presentation layer. It does not let authored content replace the user's
navigation rig, write persistence during playback, or claim network authority.

## Camera ownership and consent

`core.scene` owns the `CameraDirector`, the navigation camera, and the current
render camera. Camera components register typed perspective or orthographic
cameras with the director; they never assign scene globals directly. A
registration includes clipping planes, clear mode/color, Three.js culling mask,
priority, enabled state, blend duration, and one activation policy:

- `manual`: only an explicit local preview or activation can select it.
- `timeline`: a timeline may select it after the local user has enabled authored
  camera consent.
- `automatic`: priority arbitration may select it after that same consent.

The local setting is available through
`core.scene.api.setAuthoredCameraConsent(enabled)` and is stored as
`allowAuthoredCameras`. It is never replicated. Manual component controls are a
one-camera local consent action and do not change the global setting.

The director owns switching and compatible-projection blends. A perspective to
orthographic transition uses a projection cut rather than exposing an invalid
generic camera to raycasts. Navigation input is suspended while an authored
camera is active. Releasing, disabling, unloading, or deleting the selected
camera synchronously restores a valid camera. Preview leases are nested and
revision checked, so ending an older preview cannot overwrite a later local
selection.

## Versioned authored assets

Timeline component properties intentionally keep these records separate:

- `sourceAssets` is a versioned library of animation clips and reusable nested
  timelines.
- `timelineAsset` is the versioned top-level sequencer record.
- component playback fields (`autoplay`, loop mode, speed, and clock choice)
  are authored configuration covered by the component version.
- playhead, direction, cycle, preview leases, recording drafts, cue history,
  and received clock samples are transient runtime state.

Animation clips contain typed tracks, schema-addressed bindings, keyframes,
step/linear/cubic interpolation, numeric/vector tangents, events, and ordered
override/additive layers with masks, weights, mute, and solo state. Object
bindings are limited to typed transform paths. Component bindings must resolve
to a compatible leaf in that component's property schema and the target runtime
must expose a reversible presentation adapter.

The supported local clocks are scaled simulation time, fixed simulation time,
and real time. A timeline can also accept a versioned replicated clock sample,
but only after `replicateClock` is explicitly authored and only through a Tier
12 validated authority adapter. Revision, session, and tick ordering fail
closed. Timeline runtime remains declared `local-only`; accepting a validated
clock is not itself a replication transport.

## Sequencer evaluation

A timeline can contain clip/property tracks, camera cuts, model-animation cues,
audio cues, action lists, markers, and nested timelines. Tracks have stable IDs,
priority, mute/solo state, bounded time spans, and optional loop/speed/weight
parameters where applicable. Nested assets are cycle checked and depth limited.
Per-frame evaluation, cue, owner, target, track, key, and diagnostic limits are
part of the file format contract in `ANIMATION_LIMITS`.

Playback evaluates into two side-effect boundaries:

1. Property contributions go through `AnimationBindingManager` under an owner
   token. It captures an authored base, applies only presentation state, hides
   transient transforms from persistence, restores exactly on release, and
   re-resolves targets after deletion, restore, disable/enable, or hot reload.
2. Cues are dispatched only when the runtime clock crosses their authored time.
   Seeking and editor scrubbing never fire them. Loop cycle and direction are
   part of each cue identity, and large resume deltas advance the clock
   analytically after the bounded cue segment budget is exhausted.

Camera cuts still pass through local consent. A missing clip, timeline, target,
or camera produces a bounded diagnostic and does not invalidate other tracks.
Reappearing targets are acquired on a later evaluation without changing the
authored asset.

## Editing and persistence boundaries

`begin-preview`, `seek-preview`, and `end-preview` create a reversible editor
lease. Pointer movement changes only presentation state. Closing the editor or
ending preview clears that lease and restores the exact captured state.

Recording samples into an isolated clip draft. `record-keyframe` and
`stop-record` return one `sourceAssets` patch to the editor; the ordinary
component transaction/undo path commits it. Passing `commit: true` requests one
component property write at that boundary. No record or scrub sample performs a
persistence or network write by itself.

Saving serializes only component configuration and the two authored asset
records. Reload creates fresh transient playback at a deterministic boundary.
Reverse, loop, seek, preview restore, missing-target recovery, and replicated
clock ordering are covered by the focused camera, animation, and binding tests.

## Diagnostics and focused verification

Camera director state reports the selected camera, projection, consent,
transition progress, navigation suspension, revisions, and the last rejected
activation. Timeline editor state reports playhead, direction, cycle, clock,
preview/record state, replicated clock ordering, evaluation counts, limits, and
bounded diagnostics. The binding manager reports live owners, targets,
persistence leases, limits, and missing/rebound/apply failures.

Run:

```bash
node --test test/camera-director.test.mjs \
  test/animation-binding-manager.test.mjs \
  test/animation-timeline.test.mjs
npm run test:components
npm run build
```
