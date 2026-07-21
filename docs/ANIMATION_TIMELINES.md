# Camera, Animation, and Timeline Runtime

Tier 13 adds cinematic cameras and a bounded, reversible animation presentation
layer. The bounded Tier 17 slice can align selected playback to a fixed layer
owner, but it does not let authored content replace the user's navigation rig,
write persistence during playback, or bypass local camera consent.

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
and real time. A timeline uses the Tier 12 playback adapter only when both
`clock: "replicated"` and `replicateClock: true` are explicitly authored.
Revision, epoch, session, and tick ordering fail closed. Every other timeline
continues to use its selected local clock. The adapter sends sparse playhead /
transport samples resolved against `core.network`'s aligned clock; it never
sends evaluated property frames.

Each backend process exposes one stable clock ID for its lifetime. Clients keep
at most 20 valid four-timestamp latency observations, select the lowest-round-
trip observation, and stop treating the estimate as synchronized after 20
seconds without a valid sample. Presentation advances with monotonic elapsed
time between renders, so replacing the filtered offset cannot jump animation.
When a hidden or background authority publishes maintenance state without
rendering, the sample carries a bounded `phaseAge` measured since its last
presented frame. Matching clock IDs can use aligned absolute time; foreign,
cross-server, stale, or missing clock domains use that phase age instead of
comparing unrelated wall clocks, then continue with monotonic local progress.

Transform Animator and Model Animation use the same sparse clock record. The
former is `predicted-presentation` for play, pause, and reverse, with explicit
reconciliation; reset and finish remain authoritative. Model Animation is
`authoritative-state` and restores clip, play state, phase, direction/rate, and
cycle after its model is ready. Shared Model Animation changes are deterministic
hard cuts because sparse state cannot reconstruct Three.js blend weights and
warp schedules. With `syncPlayback: false`, playback stays local and retains the
authored cross-fades. Both components expose `syncPlayback`; disabling it retains
their previous local runtime behavior.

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

For a shared timeline, only the authority dispatches cues, action tracks, and
completion side effects. Followers apply presentation at the resolved playhead
without replaying crossed segments. Camera cuts still pass through local consent,
so synchronized time never forces an authored camera on another user. A missing
clip, timeline, target, or camera produces a bounded diagnostic and does not
invalidate other tracks.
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
records. Reload creates fresh local playback or, for opted-in shared playback,
waits for a validated authority baseline. Reverse, loop, seek, preview restore,
missing-target recovery, and replicated clock ordering remain focused camera,
animation, binding, and runtime-replication test surfaces.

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
npm run test:replication
npm run build
```

The synchronized-playback release gate also requires two isolated profiles,
late join and reconnect without a later mutation, repeated `core.network` and
`core.components` reloads, authority-only cue/completion behavior, and profiler
budget inspection.
