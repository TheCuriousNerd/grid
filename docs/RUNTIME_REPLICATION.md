# Component Runtime Replication

Tier 12 defines a bounded, opt-in contract for component simulation over Grid's
existing signed peer transport. It does not make every runtime multiplayer by
default. Component definitions remain `local-only` until a trusted adapter
declares state capture, application, validation, authority, and budgets.

Persistent authored component properties still use the Tier 8 transaction and
space-revision path. Runtime replication carries short-lived simulation state,
commands, and events; it must not turn animation frames, physics steps, or audio
clock samples into persistent property patches.

The implementation is split between:

- `ComponentReplicationContract.js`, which validates immutable definition
  metadata and stable simulation identities; and
- `ComponentReplicationManager.js`, which owns authority epochs, ordered wire
  streams, signed provenance checks, baselines, gaps, budgets, interpolation,
  prediction reconciliation, diagnostics, and teardown.

Both modules are dependency-injected. They do not import `core.network`,
`core.spaces`, the registry, or a particular runtime implementation.

## Replication modes

| Mode | Meaning |
|---|---|
| `authored-configuration` | Persistent authoring data. Commit through component transactions and the signed world path. |
| `owner-authored-command` | A bounded request sent to the active runtime authority and accepted or rejected there. |
| `authoritative-state` | Runtime state produced by one authority and consumed as baselines/deltas by followers. |
| `transient-event` | Ordered, declared runtime notification. It is not persisted and is never replayed before a baseline. |
| `predicted-presentation` | Authoritative state with follower-side presentation prediction and explicit reconciliation. |
| `local-only` | No shared runtime semantics. This is the default. |

Fields default to `authored-configuration`; runtimes default to `local-only`;
commands and events default to absent. A local-only runtime cannot declare
shared commands or events.

## Definition contract

A component definition may add a versioned `replication` descriptor:

```js
{
  propertySchema: {
    speed: { type: 'number' }
  },
  replication: {
    version: 1,
    fields: {
      '*': 'authored-configuration',
      speed: 'authored-configuration'
    },
    runtime: {
      mode: 'authoritative-state',
      authority: 'layer-owner', // layer-owner | object-owner | designated
      stateVersion: 1,
      snapshotHz: 10,
      interpolationDelayMs: 100,
      prediction: false,
      budgets: {
        maxStateBytes: 32768,
        maxDeltaBytes: 16384,
        maxEventBytes: 8192,
        maxCommandBytes: 8192,
        maxPacketBytes: 65536,
        maxMessagesPerSecond: 20,
        maxBytesPerSecond: 131072,
        messageBurst: 40,
        byteBurst: 262144,
        maxQueuedPackets: 128,
        maxPendingPredictions: 64
      },
      isActive(runtime, context) {},
      captureState(runtime, context) {},
      validateState(state, context) {},
      applyState(runtime, state, context) {},
      reduceDelta(state, delta, context) {},
      interpolateState(from, to, alpha, context) {},
      validateCommand(runtime, name, args, context) {},
      executeCommand(runtime, name, args, context) {},
      predictCommand(runtime, name, args, context) {},
      reconcilePrediction(runtime, prediction, resolution, context) {},
      applyEvent(runtime, data, context) {},
      measureDivergence(predicted, authoritative, context) {}
    },
    commands: {
      play: {
        mode: 'owner-authored-command',
        allow: 'owner', // owner | authority | permitted
        predict: false,
        maxBytes: 8192
      }
    },
    events: {
      finished: {
        mode: 'transient-event',
        reliable: true,
        maxBytes: 8192
      }
    }
  }
}
```

Shared state requires `captureState` and `applyState`. Declared commands require
`executeCommand`. Prediction requires `reconcilePrediction`, and a predicted
command additionally requires `predictCommand`. Hook values, modes, schema
field paths, rates, and byte limits are rejected at definition registration if
invalid. The normalized result is deeply frozen.

`validateState` must return exactly `true` to accept a state. `validateCommand`
is an adapter-level semantic check in addition to ownership/permission checks.
The manager clones values at the adapter boundary; wire values must therefore
remain structured-cloneable and JSON-bounded.

`isActive` is an optional synchronous traffic gate for conditionally shared
runtimes. It must return exactly `true` while automatic snapshots and baseline
recovery are useful. Returning anything else suppresses periodic publication,
initial/reconnect/retry baseline requests, and responses to baseline requests
without unregistering the runtime or changing its authority assignment.
Explicit publications remain available, and the next maintenance pass resumes
normal convergence when the hook becomes active again.

## Stable simulation identity

Every runtime stream is keyed by this immutable v1 identity:

```js
{
  version: 1,
  layerOwner,  // public key
  layerId,     // signed layer identifier
  targetKind, // object | space
  targetId,   // owner's wire entity ID, never a visitor's collision-remapped ID
  componentId // stable component record ID
}
```

The canonical key is the JSON encoding of those fields in that order. A space
target uses `String(layerId)` as `targetId`. This prevents two visiting layers,
or a wire ID and its local collision-remapped ID, from addressing the same
simulation accidentally.

## Authority and handoff

Each shared runtime has exactly one declared authority public key and a positive
authority epoch. Packets also carry monotonic ticks and state revisions.

1. Registration derives the initial authority from the `layer-owner`,
   `object-owner`, or explicit `designated` policy.
2. Only the matching local identity may call `acquireAuthority`.
3. `transferAuthority` aborts the old authority's signal and stops its outbound
   streams before returning an immutable handoff record with `epoch + 1`.
4. The integration persists and signs that assignment through the authored
   world/component transaction path.
5. The recipient applies the validated assignment with
   `adoptAuthorityAssignment`, then acquires locally if its public key matches.
6. Stale epochs are ignored; two keys for one epoch are a split-brain error.

Fixed layer-owner and object-owner runtimes may advance to a higher epoch when
the same verified authored owner remains the packet signer. This is the narrow
hot-reload/reconnect rollover path; it cannot change the authority key.
`designated` authority transitions still require an active scoped provider and
durable authored assignment.

The manager deliberately does not announce handoffs on its transient transport.
An authority change is durable authored state and must pass existing layer
permission and signature checks. Plaza remains excluded until it has an explicit
signed simulation-authority policy.

Trusted world-authority integrations enter through an owner-scoped provider
registry rather than receiving the raw replication manager. A provider declares
which stable identities it supports, validates signed inbound assignments and
permissioned commands, and persists outbound handoffs through the existing
authored transaction path. Matching providers arbitrate by explicit priority
and registration order; only the active provider's opaque owner token may apply
or transfer a runtime assignment. Provider registrations carry across a
`core.components` reload and are purged when their owner module unloads.

```js
const authorityToken = Symbol('example-authority');
ctx.use(components.api.registerReplicationAuthorityProvider(
    authorityToken,
    {
        supports(identity) {},
        validateAuthorityTransition(details) {},
        validateCommandPermission(details) {},
        validateAssignment({ identity, assignment, direction }) {},
        persistAuthorityAssignment({ identity, assignment }) {}
    },
    { owner: grid.moduleId, priority: 0 }
));
```

After validating a durable record, that owner calls
`applyRuntimeAuthorityAssignment(authorityToken, componentId, assignment)`.
An active authority transfers with `transferRuntimeAuthority(...)`; the old
authority stops before persistence and remains released if persistence fails.
This avoids an unauthored rollback or two live authorities.

Every authority hook receives an abort signal. Transfer, release, runtime
replacement, unregister, and manager destruction abort it so the old authority
cannot finish delayed commands or continue scheduling work.

## Signed ordered transport

The targeted typed message is `component-runtime-v1`; its payload contains one
packet. Packet kinds are:

- `baseline`: complete versioned runtime state and optional command acks;
- `delta`: one revision step over an accepted baseline;
- `event`: an ordered declared transient event at the current revision;
- `command`: a requester/session sequence, command ID, arguments, and expected
  revision/tick; and
- `reject`: an authority-signed rejection and authoritative rollback state.

Each authority-to-peer stream has its own contiguous sequence. This matters for
interest management: a baseline sent only to a late joiner does not make every
other peer observe a gap. State revisions are global to the simulation, while
catch-up baselines describe the current revision without advancing it.

Followers require a baseline before deltas or events. A missing sequence or
revision buffers only a bounded diagnostic sample, rate-limits an internal
baseline request, and does not speculate across the gap. The returned baseline
supersedes the gap buffer. Packet IDs and command IDs have bounded dedupe maps;
command sessions also require contiguous requester sequences.

A newly registered follower also sends that internal baseline request
proactively. This closes the late-join case where the authority has not yet seen
the visitor and therefore cannot include it in interest for a periodic baseline.
Maintenance retries the request, subject to the same cooldown, permission, and
interest checks, until a valid baseline has been applied, so late-join or
re-registration convergence does not depend on a later mutation.

Inbound processing fails closed unless all of these hold:

- the outer message was cryptographically verified;
- `signer`, identified `peerId`, and signed timestamp are present and fresh;
- the identified peer's current public key exactly equals `signer`;
- state, event, and rejection packets are signed by the declared authority; and
- the packet authority key/epoch matches the authored assignment, or a supplied
  authority-transition validator accepts a newer signed assignment.

The optional provenance hook may tighten those checks; it cannot bypass them.
Integration must use `sendSignedToPeer`. It must not use the unsigned fallback of
`broadcastSigned`, and it must not accept an unknown peer merely because a
signature is mathematically valid.

## Interest, opaque definitions, and budgets

The integration supplies the currently interested peers for an identity. At
minimum this is the verified, connected set allowed to observe that layer and
target. A newly interested peer receives a baseline before a delta or event.
Leaving interest stops sends; it does not mutate persistent component data.

Valid signed state/event packets for an unavailable component definition are
preserved opaquely. Preservation is capped by identity count, packet count,
bytes, and TTL. When the definition returns after install or hot reload, the
newest baseline and subsequent packets replay through normal validation. Opaque
commands and rejections are never executed or retained.

Token buckets apply independently to global, space, and simulation-instance
inbound/outbound work. Definitions can lower, but never exceed, the hard 64 KiB
packet cap. State, delta, command, and event payloads also have individual caps.
Budget exhaustion drops work, updates diagnostics, and rolls back pending local
prediction; it cannot create an unbounded queue.

Outbound instance buckets are destination-specific, while global and space
buckets remain aggregate safety caps. Peer fan-out and maintenance record order
rotate, so aggregate pressure degrades destinations in turn instead of
permanently starving the lexically later peer. Departed peer streams and their
bucket state expire after the packet-age window.

## Interpolation and prediction

Followers may retain a bounded sample buffer and render behind the authority by
`interpolationDelayMs`. Numeric leaves interpolate; discrete values switch at
the endpoint unless the adapter supplies `interpolateState`. A baseline applies
immediately as a reset so late join and reconnect do not animate from unknown
state.

Prediction is presentation-only and opt-in per command. The adapter records a
prediction, then reconciles it on an acknowledged baseline/delta, signed reject,
send failure, budget failure, or timeout. Rejections include authoritative state
so optimistic presentation can roll back coherently. Prediction never grants
permission and never persists the predicted value as authored configuration.

### Network-aligned playback time

Shared playback samples use `core.network.api.getNetworkTime()` rather than
assuming that two device clocks agree. The existing latency ping/pong records
the client send/receive and server receive/send timestamps, rejects malformed or
out-of-bounds observations, keeps at most 20 samples, and selects the lowest-
round-trip sample as the offset estimate. Each backend process supplies a stable
clock ID for its lifetime; a different LAN server or restarted backend therefore
has a different domain, and samples from distinct domains are never blended.
The estimate expires after 20 seconds without a valid sample. Diagnostics expose
synchronization/freshness, clock ID, offset, round trip, sample count, and the
last-sample time. Before the first valid sample, and after expiry, playback falls
back to the local wall clock.

This is a presentation-alignment clock, not distributed simulation consensus or
sample-accurate audio scheduling. Sparse state carries an authority sample time,
play state, position, direction/rate, cycle, transport revision, clock ID, and a
bounded `phaseAge`. Rendered playback advances by monotonic elapsed time rather
than offset deltas. If a background authority's render loop stalls while
maintenance still publishes, `phaseAge` records how old its last presented phase
is. A follower in the same fresh clock domain advances against aligned absolute
time. For a foreign, cross-server, stale, or missing domain, it applies only that
bounded phase age instead of comparing unrelated wall-clock values, then resumes
monotonic local progression. Neither path synthesizes crossed cues or completion
events.

## Current subsystem policy

| Subsystem | Declared mode | Runtime enabled | Reconnect rule |
|---|---|---:|---|
| State Machine | `authoritative-state` | Yes, Tier 16 | Restore state/variables from authority baseline; only authority runs actions. |
| Transform Animator | `predicted-presentation` | Yes | Restore sparse play state/progress; predict safe transport controls and reconcile without sending per-frame transforms. |
| Model Animation | `authoritative-state` | Yes | Restore clip, phase, direction/rate, cycle, and play state after the model becomes available. |
| Dynamic Rigid Body | `authoritative-state` | Yes | The layer owner simulates; visitors interpolate 10 Hz position, rotation, velocity, angular velocity, and sleep snapshots. |
| Controllers and collision/trigger events | `local-only` | No | Controllers still run locally and collision/trigger events are not a shared authoritative event stream. |
| AI/navigation | `local-only` | No | Restart locally until Tier 14 authority and path lifetimes exist. |
| Timeline | `authoritative-state` by default | Yes | New timelines use the replicated clock; only authority fires cues/actions. Authors can select a local clock instead. |
| Audio Source | `authoritative-state` | Yes | Restore sparse transport position/state; audible autoplay consent and accessibility remain local. |
| FileEntity audio/video, Media Screen video, and Space Skybox video | `authoritative-state` | Yes | Restore sparse transport, position, rate, loop cycle, and asset identity; missing bytes and autoplay consent remain local. |
| FileEntity GIF/model and explicitly decoded Media Screen/Space Skybox animation | `authoritative-state` | Yes | Restore an authority-stamped presentation phase, then continue monotonically in the receiver's clock domain. |
| Particles/VFX | `authoritative-state` | Yes | Replicate sparse deterministic transport, seed/phase, and action edges; each peer reconstructs bounded live particles locally. |
| Shader/material/post-process time | shared stateless time | Yes | Derive time/frame presentation from a sparse per-layer owner phase anchor; composed overlays retain their own clock and compiled resources stay local. |
| Remaining rendering presentation | `local-only` | No | Rebuild local materials, probes, and presentation layers from authored configuration. |
| World UI runtime/input | `local-only` | No | Rebuild the authored document locally; focus, values, scroll, input, and emitted events stay local. |
| Creator runtime | `local-only` | No | Restart isolated worker state; no ambient network authority. |
| Linked Prefab authored reconciliation | `authored-configuration` | Yes, existing path | Signed world snapshots/deltas carry entity graph and source revisions. |

Declaring a future mode does not silently enable it. Each shared subsystem needs
an explicit adapter, deterministic state/version rules, authority tests, late
join/reconnect tests, and measured budgets before its policy flips to enabled.

### State Machine activation

State Machine is the first live runtime adapter. The authored layer owner is the
sole fixed authority; the matching local signer auto-acquires that role from the
stable owner/layer identity, while visitors remain followers. `set-state`,
`toggle`, `reset`, `set-variable`, and `trigger` travel as signed, bounded
`owner-authored-command` packets. Remote commands use the same object mutation
policy as component edits (or `space:modify` for a space component), so peer
connectivity alone never grants execution authority.

The authority executes exit/transition/enter action lists exactly once and then
publishes `{ state, variables }`. Followers apply that state without replaying
the action lists. One-Hz preserved-revision baselines make late join and
reconnect converge even when no later mutation occurs. State remains transient:
authored configuration still persists through component transactions, while
current state and variables stay on the bounded runtime stream.

### Synchronized playback activation

Transform Animator, Model Animation, Audio Source, Media Screen media,
FileEntity media/visual presentation, Space Skybox media, Particle Effects, and
VFX Graph opt into a layer-owner stream by default. Their `syncPlayback` or
`syncVisualTime` switch (where exposed) keeps deliberately local presentation
available. New timelines default to `clock: "replicated"`
with `replicateClock: true`; selecting a local clock keeps them local. Plaza
continues to run these components locally because it has no signed simulation
authority.

The authority publishes sparse preserved-revision baselines and accepts only the
declared, permission-checked transport commands. Transform Animator predicts
play, pause, and reverse as presentation-only operations; reset/finish and all
Model Animation, Audio Source, and Timeline commands wait for authoritative
resolution. Followers resolve elapsed time against the aligned network clock.
Completion actions, timeline cues/action tracks, and emitted finish chains run
only on the authority so a late join or correction cannot duplicate side
effects. Camera cuts still require each user's local authored-camera consent.
FileEntity and object Media Screen/Audio Source transport commands use the
narrow Viewer-level `entity:media-control` permission, so a friend who can visit
the layer can play, pause, and seek without gaining authored object-edit rights.
Changing media properties still follows the ordinary entity-mutation boundary;
space media commands still require `space:modify`.

Synchronized Model Animation always hard-cuts to the replicated clip and phase;
the sparse record cannot reproduce Three.js blend weights, warp state, and a
transition start instant deterministically. `syncPlayback: false` keeps the
authored local cross-fade behavior.

Audio Source, FileEntity media, Media Screen, and Space Skybox keep logical
desired transport separate from audible/decoded readiness. A browser autoplay
rejection or missing local blob cannot prevent runtime registration or baseline
application; the client reports the local block and retries after consent or
asset arrival. This preserves shared position while retaining local mute,
listener, accessibility, mixer allocation, and browser-consent policy. Initial
hydration of an already-playing Audio Source joins at current gain instead of
replaying `fadeIn`; later authoritative play edges still retain the authored
fade.

Particle Effects and VFX Graph never send live particle arrays. The authority
sends sparse phase, seed/emitter state, and bounded action edges; followers
reconstruct recent deterministic presentation with capped catch-up. After more
than four seconds, a late join restores a compact generator checkpoint and an
empty live pool: future emissions align, but particles already alive on the
authority are intentionally omitted until they would have aged out. Dynamic Rigid
Body uses a separate 10 Hz state adapter: the layer owner simulates, followers
use kinematic proxies and interpolation, and force/impulse/wake requests pass
through the ordinary object-mutation permission boundary.

FileEntity GIF/model presentation and explicitly decoded Media Screen/Space
Skybox animation use a sparse authority-stamped phase. A receiver advances
absolute time only when the sample and local network clocks name the same
domain; across LAN server domains it applies the bounded sample age and then
continues from a local monotonic anchor. This avoids treating unrelated server
offsets as animation age. GIF and APNG frame-delay tables are read without eager
pixel-frame decoding and are bounded to 4096 entries. Media Screen WebP/AVIF
sequences use a deterministic uniform cadence when no bounded delay table is
available. An older runtime that falls back to a mounted HTML image has no
seekable frame API and therefore retains browser-owned local cadence.

Shader Asset, Material Surface, scene post-processing, ambient entity motion,
and built-in time-driven behaviors consume one synthetic
`core:shared-presentation-clock` per personal layer. The layer owner publishes a
sparse signed phase; visitors in another backend clock domain re-anchor that
phase to local monotonic time. A loaded layer keeps serving its authorized
current visitors even when the owner renders another layer; releasing the layer
retires the synthetic replication identity. Plaza has no person authority and
deliberately uses a local fallback. Character controllers, collision/trigger
events, navigation/AI runtime, Creator runtime state, remaining rendering state,
and World UI runtime/input events remain local.

## Integration points

The foundation becomes active through these bounded hooks:

1. **Component registry:** normalize `definition.replication` during trusted
   definition registration and retain the frozen descriptor. A missing
   descriptor must remain the safe local-only default. Reject invalid adapters
   before a runtime is constructed.
2. **Runtime manager:** on promotion, construct the stable identity from the
   target layer, owner wire ID, and component ID, then register the concrete
   runtime and its lifecycle-scoped `reportUsage`. Component runtimes receive a
   narrow `context.replication` facade for identity, authority status/signal,
   diagnostics, ticks, state/event publication, and declared commands; they do
   not receive acquisition or handoff authority. Unregister before destroying
   the runtime. Authority-only adapters must gate their scheduled work on
   `context.replication.isAuthority()` and its authority abort signal.
3. **Spaces/transactions:** map visiting local entity IDs back to owner wire IDs;
   derive fixed owner authority, command permissions, and interest from the
   active layer. Designated authority assignment/epochs still persist through
   the Tier 8 signed authored mutation path. Do not enable shared runtimes on
   Plaza.
4. **Network:** inject `sendSignedToPeer`, peer lookup by ID/public key, and a
   typed `component-runtime-v1` listener. The listener disposer must pair
   `network.api.on(type, handler)` with `off` during unload. Resolve network and
   spaces modules live rather than retaining stale module instances across hot
   reload.
5. **Scheduler/profiler:** pass `{ networkBytes, networkMessages }` to the
   instance schedule handle's `reportMetrics`; merge the manager's profiler
   snapshot into runtime diagnostics. Registered shared runtimes without a
   schedule, including State Machine, receive a zero-CPU profiler row so their
   role, epoch, revision, latency, rejection, bandwidth, and divergence data
   remain visible.
6. **Built-ins:** State Machine uses fixed layer-owner authority and
   permission-checked commands. Sparse playback adapters cover Transform
   Animator, Model Animation, Audio Source, Timeline, FileEntity media, Media
   Screen, Space Skybox, Particle Effects, and VFX Graph. Dynamic Rigid Body has
   a bounded interpolated state adapter. Sparse authority phase aligns
   GIF/model and explicitly decoded screen/skybox animations; stateless
   presentation time aligns shader/material, post-process, ambient entity, and
   built-in behavior phase without serializing frames. Character controllers,
   collision/trigger events,
   AI/navigation, Creator runtime, remaining rendering, and World UI runtime
   state stay local.
7. **Lifecycle:** start once after dependencies are ready; on `core.network`
   reload, replace the transport subscription. A `core.components` reload
   captures shared state at `module:before-unload`, before owner-type suspension,
   restores it without replaying authored actions, and increments a continuing
   fixed authority's epoch. A real unload calls `destroy()` to dispose the
   listener/timer, abort authority work, clear predictions/interpolation/gaps,
   and release opaque/budget state.

`getDiagnostics(identity)` and `getProfilerSnapshot()` expose authority owner,
epoch, tick, revision, latency, rejected commands, divergence, bytes/messages,
gap/interpolation/prediction queue depths, drops, duplicate counts, and last
errors. Diagnostics callbacks are observational and cannot affect replication.

## Verification

`test/component-replication.test.mjs` covers:

- all six modes, defaults, invalid definitions, and subsystem policy;
- canonical owner-wire simulation identity;
- epoch handoff and old-authority shutdown;
- signed baseline/delta/event convergence, concurrent publish serialization,
  and dedupe;
- fail-closed provenance plus stricter validation hooks;
- a three-peer gap/catch-up case proving targeted baselines do not break an
  unaffected peer's revision stream;
- opaque late-definition replay;
- interest filtering, state byte caps, and token-bucket throttling;
- predicted-command rollback on signed rejection;
- State Machine permission routing, authority-only action execution, final-state
  convergence after reentrant transitions, and periodic late-join/reconnect
  baselines;
- State Machine visiting-context rebind, fixed-owner epoch rollover, repeat
  hot-reload state carry, and unscheduled profiler visibility;
- interpolated presentation; and
- transport, timer, authority-signal, and queue teardown.

Full runtime integration additionally requires two isolated profiles, late join,
reconnect, ownership transfer, module reload twice, dependency reload, and
bandwidth/profiler observation for every subsystem that opts in.

The focused shared-time matrix additionally exercises predicted-command
rollback, pause/seek/reverse/loop phase convergence, a baseline requested before
any later mutation, delayed media/model readiness, blocked autoplay recovery,
authority-only cues/completion actions, media asset-identity rejection,
particle/VFX action edges, rigid-body interpolation and command routing, local
opt-outs, cross-server visual-phase anchoring, video-skybox late-byte recovery,
and mounted-image compatibility fallback.
