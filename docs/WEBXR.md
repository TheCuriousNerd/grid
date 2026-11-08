# WebXR

`core.webxr` is Grid's first immersive-browser vertical slice. It hands the
complete engine update/render cadence to the WebXR compositor while a session is
active, translates headset input into Grid object actions, and gives the normal
desktop frame loop back when the session ends.

The runtime includes controller locomotion, tracked avatar head/arms, local hand
markers, and a compositor-visible controls/window-preview panel. It reuses Grid
object permissions and avatar-sharing preferences. Full DOM windows and browser
interaction inside immersion remain a separate slice.

## Entering and leaving XR

WebXR is available only in the browser build on a compatible headset. Electron
can host Grid and its data, but an immersive session must be requested by the
headset browser.

1. Open Grid on the headset over a trusted HTTPS origin. Grid's **Mobile access**
   path provides a local HTTPS listener suitable for private LAN testing.
2. Unlock or create a profile and enter a space.
3. Press the round **WebXR** screen widget. It is shown by default when the
   browser exposes WebXR and runs the session request directly inside that
   button activation because browsers require a user gesture to enter immersive
   XR. The button turns green while an immersive session is presenting.
4. If the widget was hidden, restore it under **Cyberdeck → Settings → Widgets**,
   or use **Cyberdeck → Modules → `core.webxr` → Enter / Exit XR**.
5. Leave through the headset/browser's normal exit affordance, or press the same
   round widget/module action after the page becomes visible again.

The WebXR button uses Grid's normal widget behavior: drag it to another position,
right-click it to hide it, and use Settings → Widgets to toggle it or return it
to a named screen corner. Its visibility and position persist with the rest of
the widget layout.

The console also provides:

```text
xr status
xr refresh
xr enter
xr exit
xr walk
xr fly
xr panel
```

`xr enter` is primarily diagnostic; browsers may reject it when the console
submission is not accepted as transient user activation. The Cyberdeck action is
the canonical entry path.

## Input model

Grid listens to the session's input-source events instead of assuming that useful
inputs are always controller slots zero and one.

| Platform/input | Pick target | Move anchor | Action |
|---|---|---|---|
| Apple Vision Pro natural input | `transient-pointer.targetRaySpace` (gaze at pinch start) | `gripSpace` (pinching fingers) | Pinch starts a possible grab; release without meaningful motion selects/interacts |
| Quest tracked hand | Hand input's `targetRaySpace` | `gripSpace` when supplied, otherwise the target-ray pose | Primary select starts a possible grab; browser-reported hand squeeze/grasp is accepted too |
| Quest motion controller | Controller target ray | Controller `gripSpace` | Squeeze/grip grabs; trigger select activates/interacts |
| Other gaze/screen/controller input | Target ray | No grab unless it maps to the rules above | Primary select activates/interacts |

The session requests `hand-tracking` as an optional feature. When granted,
`core.webxr.api.getHands()` exposes local, transient snapshots for the complete
standard articulated hand joint set. Joint poses are presentation/input data
only: they are not serialized, persisted, or broadcast.

Apple's natural input and articulated hand data are deliberately treated as two
different sources. On Vision Pro the persistent hand-joint sources provide pose
data but do not produce select events; the ephemeral `transient-pointer` carries
the gaze-and-pinch action. Relevant platform references:

- [Introducing Natural Input for WebXR in Apple Vision Pro](https://webkit.org/blog/15162/introducing-natural-input-for-webxr-in-apple-vision-pro/)
- [WebXR Hand Input Module](https://immersive-web.github.io/webxr-hand-input/)
- [WebXR Device API](https://immersive-web.github.io/webxr/)

## Movement, controls, and window previews

Use tracked controllers exposed by the headset browser as `xr-standard` input
sources. Controls are selected by handedness, not controller array order:

| Input | Action |
|---|---|
| Left thumbstick | Head-yaw-relative forward/back and strafe |
| Right thumbstick left/right | 30° snap turn about the current head position; return to center for another turn |
| Right primary face button (Quest A / standard-layout PS VR Cross) | Switch walking / flying |
| Left primary face button (Quest X / standard-layout PS VR Square) | Toggle the controls/window panel in front of the head |
| Right thumbstick up/down, flying | Ascend/descend; diagonal turning does not also change altitude |
| Trigger / hand pinch | Activate panel controls or world objects |
| Controller grip/squeeze | Grab world objects |

The initial mode follows the desktop walking preference. Walking uses Grid's
finite floor, registered walk colliders, step/ceiling checks, and space movement
speed/gravity policy. Active-space enforced walk/fly modes apply to XR mode
changes and reconcile live policy edits without changing desktop preferences.
Configured fall recovery returns a falling XR walker to the same spawn position
and yaw as desktop recovery, even when voluntary teleports are restricted.
Flying allows free vertical movement. Physical room-scale
movement remains directly tracked; collision checks constrain artificial movement,
not the user's physical head. Teleport, jump, smooth turn, and configurable XR
comfort speeds are not included yet. Tracking loss, system overlays, and source
reconnection require neutral sticks before movement resumes.

Two actions are listed in the existing keybind editor: `xrToggleMovementMode`
and `xrTogglePanel`. They ship without assigned keyboard keys to preserve saved
layouts (M remains Space Map). Controller bindings currently use the fixed table
above. Hands alone can select the panel, but do not yet have directional
locomotion or a summon gesture after hiding it; use a controller, assigned key,
or exit/re-enter to restore the panel.

The panel opens on entry, stays in the world, and can be summoned again in front
of the viewer. It offers walk/fly, exit, and the list of existing managed windows.
Window selections show bounded read-only **text snapshots**. Inputs, editable
content, iframe/webview content, and hidden text are omitted. A window can be
focused while exiting XR to use its full desktop UI. This does not texture-capture
DOM windows or provide live web pages, forms, or a virtual keyboard in the headset.
Panel gestures consume the complete select sequence so they cannot also select
or grab a world object behind the panel.

### Avatar presence

The headset drives the current player position/yaw and avatar head orientation.
Controller grip poses, or tracked-hand wrists when no controller is present,
drive the avatar's arm IK and hand orientation. Small local grip/wrist markers
remain visible even when the first-person avatar is hidden or a disc is selected.
Full finger articulation, controller models, pelvis/leg IK, and floor-anchored
physical crouching are not part of this slice.

VRM tracking respects the existing avatar tracking enable, strength, and body-group
settings. Sharing uses the existing consent-controlled canonical bone stream;
raw room poses and articulated joint snapshots are not broadcast. Losing a hand
releases its target, and losing head tracking or leaving XR clears the override.

### Headset compatibility

Quest 3 controllers are the standard-layout test target. Vision Pro with
PlayStation VR controllers is supported **when Safari exposes tracked poses and
an `xr-standard` gamepad**. Pairing a controller at the OS level alone is not a
WebXR capability guarantee. Unknown mappings and touchpad-only sources are not
guessed. Check `xr status` for source profiles and locomotion availability; actual
Vision Pro/Safari and Quest Browser testing is still required.

## Entry pose and reference space

Grid refuses entry while an authored cinematic camera owns presentation and
temporarily switches third-person navigation to first person without changing
the saved preference. On the first immersive frame, it calibrates a custom offset
reference space so the headset starts at the navigation camera's world position
and yaw. When entering from Walk mode, physical floor height is aligned to the
player's feet instead of reusing the avatar-dependent desktop eye height.
Physical head pitch and roll remain floor-aligned rather than inheriting
the desktop camera's tilt. The computed reference space is then shared with the
input manager, so gaze rays, hand grips, and rendered world coordinates stay in
the same frame. Leaving XR restores the pre-session camera transform, movement
state, and prior first/third-person mode.

If the runtime cannot create an `XRRigidTransform` or offset reference space, Grid
continues with the base `local-floor` reference space and reports the fallback in
its status instead of failing the session.

## Object grabbing and authority

A grab does not write a transform every frame.

1. The XR ray resolves an object in the active layer.
2. The core-private transform gesture adapter asks `WorldInteractions` to begin
   its ordinary transform edit. Movement locks, active-layer membership,
   layer/object mutation permissions, and competing desktop transforms are
   checked before the gesture starts.
3. XR frames update a local visual preview. The object keeps its initial offset
   from the hand/controller, so it does not snap to the anchor.
4. Releasing the gesture produces one final transform commit and one undo entry.
   Persistence, multiplayer synchronization, visitor-owner validation, parent
   attachment suspension/restoration, and undo therefore stay on Grid's existing
   object-edit path.
5. A WebXR action is committed only after its successful `select` or `squeeze`
   event. A cancelled action may still emit `selectend`/`squeezeend`; Grid treats
   that as rollback rather than placement.
6. Permission loss, object removal, world replacement, module reload, dependency
   teardown, or session failure cancels the preview and restores the original
   transform.

Vision Pro and tracked-hand selects use a small motion threshold (18 mm or 4°).
Below that threshold the gesture behaves as a selection/interaction; above it,
it becomes a grab. Controller squeeze and a browser-reported hand grasp are
always treated as intentional grabs. Stationary activation falls through to the
same file/entity default used by desktop double-click when no authored Interaction
component claims it. Pickable media-control meshes reuse their desktop transport
and permission path rather than grabbing the host object.

Only one Grid transform gesture can be active locally at once in this slice.
Additional simultaneous pinches/controllers are ignored until the current grab
ends.

## Runtime API and events

The core module exposes:

```js
const xr = grid.modules.get('core.webxr')?.api;

await xr.refreshSupport();
await xr.enter();       // must be called from user activation
await xr.exit();
await xr.toggle();

xr.isSupported();
xr.isPresenting();
xr.getSession();        // live XRSession; core/trusted code only
xr.getHands();          // JSON-cloneable local joint snapshots
xr.getStatus();
xr.setMovementMode('walk'); // or 'fly'; session-local
xr.toggleMovementMode();
xr.togglePanel();
```

Status is also emitted as `webxr:status`. Session and interaction notifications include:

```text
webxr:session-started
webxr:session-ended
webxr:reference-space-calibrated
webxr:input-sources-changed
webxr:hand-tracking-changed
webxr:grab-start
webxr:grab-end
webxr:grab-cancelled
webxr:selected
```

These events are local runtime notifications. They are not a new multiplayer
event transport and do not bypass object authority.

## Frame ownership and rendering

`Engine.acquireFrameDriver()` is a tokenized lease for compositor-owned frame
sources. While WebXR owns the lease:

- the normal window `requestAnimationFrame` loop and hidden-worker fallback stop;
- Three.js `renderer.setAnimationLoop()` invokes Grid's complete module update
  and scene post-update/render path once per XR frame;
- `core.webxr.onUpdate()` receives the current `XRFrame` only during that tick;
- tracked camera and avatar targets are updated before module updates;
- locomotion offsets are applied after rendering, for the next frame, because
  Three.js samples stereo eye cameras before invoking the app callback;
- the first calibration frame waits for aligned stereo cameras before rendering;
- the ordinary loop resumes with a rebased timestamp after release.

Grid's current post-processing manager already falls back to direct scene
rendering while `renderer.xr.isPresenting`, so stereo XR never attempts to run the
single-camera desktop `EffectComposer` pipeline.

Dependency pauses and unloads synchronously stop XR callbacks and cancel active
previews before requesting session exit, so a disabled module or hot-swap cannot
leave WebXR mutating an inactive renderer or world surface. Entry is also refused
while a required runtime dependency is not active.

## Verification

Automated input/gesture checks:

```bash
npm run test:webxr
```

The suite verifies:

- Vision Pro transient-pointer classification and select-based grab semantics;
- distinct Quest hand versus controller mappings, including hand grasp/squeeze;
- input-source summaries with persistent hands plus ephemeral pointers;
- successful versus cancelled `select`/`squeeze` commit decisions;
- concurrent session-exit requests sharing one browser end/teardown path;
- failed browser session end still forcing deterministic local teardown;
- entry refusal and synchronous teardown when a runtime dependency is paused;
- authored-camera refusal plus temporary camera and movement-mode restoration;
- desktop input and residual camera motion being drained before immersive frames;
- final tracked poses being sampled on successful `select` and `squeeze`;
- many preview updates collapsing into one transform commit and undo record;
- cancellation/restoration after permission loss;
- refusal for movement-locked objects and competing desktop gestures;
- unchanged gestures producing no false placement/undo record;
- controller handedness/mapping, neutral-stick rearming, snap pivot, walk/fly
  transitions, finite floor, step and collision behavior;
- avatar target precedence, loss/cleanup, tracking preferences, and arm IK;
- spatial panel placement, cancellation, previews, and resource disposal;
- frame pose/reference ordering and desktop navigation suppression.

Hardware verification remains mandatory. Suggested matrix:

### Apple Vision Pro / Safari

- With PlayStation VR controllers paired, confirm `xr status` reports left/right
  tracked-pointer sources with `xr-standard` mappings. Verify sticks, Cross
  walk/fly, Square panel, trigger selection and grip grabbing.
- Confirm headset yaw/pitch and both hand targets drive a tracking-enabled VRM;
  check the existing sharing toggle with a second peer.
- Verify walking floor/steps, flight ascent/descent, snap-turn head pivot,
  system-overlay pause, controller reconnect, and panel preview/exit.

- Enter from the module action over Grid's trusted HTTPS origin.
- Confirm a simple cube can be selected with a stationary pinch.
- Confirm a pinch-drag follows the fingers rather than appearing at the face.
- Enable hand tracking and confirm transient-pointer selection still works while
  two persistent hand sources are present.
- Grab a parent-attached object and confirm release preserves the visible world
  transform and attachment relationship.
- Revoke edit permission during a grab and confirm the object restores.
- Exit through Safari/visionOS and confirm desktop rendering resumes once.

### Meta Quest Browser

- On Quest 3, test the same movement/presence/panel matrix using A and X.
- Physically crouch and walk while using sticks; inspect marker/ray alignment
  and verify the world does not move twice or drift during snap turns.

- Confirm hand primary select grabs and stationary release interacts.
- Confirm controller squeeze/grip moves an object while trigger selects it.
- Confirm movement-locked and read-only objects cannot be grabbed.
- Confirm session exit, page hide/show, and `core.webxr` reload leave no duplicate
  callbacks or stuck transforms.

## Current limits and next slices

Not implemented yet:

- Teleport arcs, smooth turning, recentering, explicit seated calibration, or
  comfort settings;
- Detailed hand/controller models, world-target rays/hover feedback, or haptics
  (simple grip markers and panel cursor are available);
- two-hand scaling/rotation or simultaneous object grabs;
- Full live spatial DOM windows/Cyberdeck, virtual keyboard, or text input
  inside immersion (the XR panel offers read-only text previews);
- `immersive-ar`, passthrough controls, plane/mesh detection, anchors, hit-test,
  depth sensing, or Apple-specific room features;
- Raw articulated hand-joint sharing, full-body XR IK, or remote manipulation
  previews (avatar head/arm rotations use existing consented tracking sharing);
- per-headset quality profiles, fixed-foveation controls, dynamic resolution,
  stereo post-processing, or measured performance budgets;
- automated browser-level WebXR emulation and physical-device CI.
