# Camera output for OBS

Grid Zero can render a saved space camera into a separate native **Grid Zero
Broadcast** window. The editor camera remains independent. Scene-only video
output supports opaque or transparent backgrounds; it does not send audio or
start an OBS stream.

## Start a feed

1. Open the apartment or another existing space and select the usual avatar and
   VMC receiver. Broadcast reuses that live avatar; no second receiver is needed.
   `vmc status` reports validated frame, active bone and facial-channel counts
   as well as socket state, so an open port can be distinguished from live input.
2. Open **Broadcast** from the Cyberdeck's grouped launcher, or enter `broadcast`
   in the Developer Console.
3. Face the desired shot, enter a camera name, and choose **Save camera from my
   current view**. Repeat for other shots. Each camera is an ordinary world
   object with a Camera component. Space saves retain its name, transform and
   projection. **Camera properties…** opens the existing object/component editor
   to change its placement or field of view.
4. Select an output camera, resolution and frame rate. Default: 1280 × 720 at
   30 fps. HD, Full HD, portrait and square presets are available. Window size
   scales the image; it does not change the configured render resolution.
5. Optionally enable **Borderless output window** before opening it. Drag the
   output canvas to move a borderless window; close it through Broadcast controls.
   Changing native frame style requires closing and reopening the output.
6. Choose **Open broadcast output**. In OBS, add a **macOS Screen Capture**
   source, choose window capture, and select **Grid Zero Broadcast**. Older OBS
   versions may label the source **Window Capture**. Frame/crop the source as
   appropriate for the capture mode and installed OBS version.
7. Change **Output camera** to cut between shots. This preserves the native
   capture window. **Follow navigation camera** is a deliberate preview option;
   a saved camera gives an independent shot.

The camera picker follows the avatar picker's menu pattern: each saved camera
has an **X** beside its name. Deleting a standalone camera removes its ordinary
camera object through world history. For a camera attached to a model or a group
with children, only the Camera component is removed; the other content is kept.
Deletion first opens the shared confirmation dialog, naming the camera, what
will be removed and the blank-output effect. Cancel/unload leaves the camera
untouched. After approval, the target, module/world identity, revisions, edit
permissions and deletion scope are checked again before mutation. Changes while
the dialog is open require a fresh confirmation. Deletion supports Undo/Redo. The navigation
camera has no delete control and cannot be deleted through this path.

Deleting the active camera leaves its output blank until you explicitly choose
another camera. Undo restores the same camera ID and can resume that shot. It
never silently exposes the navigation view.

## Transparent backgrounds

Close output, enable **Transparent background (alpha)**, then open it again.
The canvas, page and native window all preserve alpha, with no chroma key.
The output clears the space's sky/background to zero alpha and hides Grid's
managed panorama/video background surfaces for that render pass. Meshes, lights,
VRM avatars and environment lighting remain. An apartment wall is still visible
geometry; this option does not cut the avatar out of a furnished room.

Alpha output uses a fixed-size borderless native window, following Electron's
[transparent-window constraints](https://www.electronjs.org/docs/latest/tutorial/custom-window-styles#limitations).
Opaque output remains resizable. Output resolution/cadence can still be changed;
close/reopen to change native transparency or window presentation. Do not open
DevTools on the output window itself, because Electron makes that window opaque.
Use **macOS Screen Capture → Window Capture** in OBS and test over a colored source
to distinguish preserved transparency from a black background. Display capture
includes the desktop visible behind the window.

If a selected camera disappears or is disabled, the output goes blank and
reports that it is unavailable. It never silently switches to the editor view.
Closing the native window releases its renderer. Closing just the controls
panel leaves the feed running; reopening the panel recovers its controls.

## Spatial camera buttons

Select a saved camera and choose **Place camera switch button**. The resulting
object uses the existing Trigger component to invoke the target Camera
component's `broadcast` action. Save it with the space like any other object.

The local broadcaster must explicitly enable **Allow in-space camera switches**
while the feed is running. Without that session consent the action does nothing.
Closing output or reloading the scene revokes consent. A button cannot open a
native window or activate the editor's cinematic camera. Existing emote controls
and VMC tracking keep their existing behavior.

## Rendering and lifecycle

The parent Grid renderer shares its live Three.js scene graph, animation and
tracking state with one additional WebGLRenderer drawing into the child's
canvas. It performs one extra scene render per delivered output frame, uses its
own GPU resource cache, and does no per-frame CPU pixel readback, encoding or
scene synchronization over IPC. Start with 720p/30 for complex apartments.

GPU-generated textures need separate pixels in each WebGL context. A renderer-local
cache regenerates procedural-sky panoramas/environments and reflection-probe
cubemaps for output, with its own automatic PMREM filtering. Source capture
revisions invalidate those resources. Sky copies retain the uniform values from
their successful source capture, including throttled environment updates; probes
recapture the current shared scene at the source capture cadence. Probe copies
can therefore differ from an older manual capture if objects moved afterward.
Scene/material/uniform bindings and graphics state are restored after the pass,
including failures. Producer teardown and output stop release local resources.
An unregistered render-target texture reports an explicit output error rather
than silently sampling empty pixels. CPU-backed image textures keep their normal
per-context upload behavior. These resource updates add GPU work beyond the
ordinary output scene render; they do not duplicate the simulation.

Same-origin `window.open()` children can share an Electron renderer process and
be drawn into by their opener, as documented in Electron's
[window creation API](https://www.electronjs.org/docs/latest/api/window-open).
The native process accepts only a short-lived, owner-bound prepared output URL.
The child retains sandbox and context isolation, has an empty preload, cannot
navigate elsewhere or open popups, and is closed when its owner reloads,
crashes, locks/leaves the profile, or closes. It loads no Grid engine/profile.

While broadcast is running, the hidden editor's existing worker loop requests
the output cadence (up to 60 fps) rather than its ordinary 10 Hz. This is a
target cadence; scene complexity, system load and capture overhead can lower
actual delivered frames. WebXR retains exclusive frame ownership: output pauses
to blank during immersive XR and resumes afterward.

A scene dependency reload rebinds the existing native window with a fresh
canvas and retains the latest selected camera/configuration. UI reload closes
the output and retains control settings; reopen it explicitly. Graphics context
loss reports a recoverable error; close and reopen output.

## MVP limits and extension points

- Meshes, VRM avatars and scene lights are included. Editor panels, labels,
  selection/frustum/transform helpers and the navigation grid are excluded.
- Placed browser/DOM windows and Gaussian splats are excluded. Spark's renderer
  is bound to the main GL context. The independent output also omits the main
  post-processing chain; camera effects can therefore differ from the editor.
- Output has no audio transport. Use existing audio routing for OBS. In opaque
  mode a camera's transparent clear configuration still uses an opaque clear;
  the output-level alpha option explicitly enables transparent backgrounds.
- One output window is supported. Native virtual cameras,
  transitions, multiple outputs, paths/keyframes, picture-in-picture, overlays,
  Stream Deck/OSC and remote controls remain future work. The independent
  selection/render seam and reusable Camera actions are their starting points.

## Verification

`npm run test:broadcast` covers camera persistence through the normal serializer,
independent projection/selection, camera deletion/undo and navigation protection,
transparent clears and background restoration, real Trigger-to-Camera actions and consent,
frame cadence, lost cameras, rendering restoration, native owner isolation,
initial navigation, context/window teardown, and scene reload rebinding.

Run `npm run build` and relevant camera, cinematic, rendering, input, window,
widget, avatar/VMC, space, module and WebXR suites for related changes. Native
macOS window creation and actual OBS capture require live verification; unit
tests alone do not establish capture compatibility or apartment performance.

For a real two-context WebGL regression check, run Vite and open
`/test/fixtures/broadcast-gpu-qa.html`. Its nine visible checks compare actual
procedural-sky lighting and reflection-probe pixels, revision updates, editor
restoration, alpha and output recreation. Readbacks are bounded test measurements;
the production output path does not read pixels back to the CPU.


### Live macOS check — 2026-10-29

An unsigned isolated macOS arm64 build was exercised with Electron 43.8.3 and
OBS Studio 32.2.2. A separate guest profile loaded a copy of the user's saved
layer-11 apartment: 33 content entities, its environment components and managed
assets, with private browser windows excluded. The original app/data stayed in
place.

The dedicated borderless window was captured using OBS's **macOS Screen Capture
→ Window Capture**, with cursor capture off and the source fitted to the canvas.
Saved camera cuts retained that capture window. The ordinary **Switch to
Apartment wide** cube's context interaction also changed the selected output
camera while OBS continued showing the scene. The real VRM was visible, Skeletor
sent live UDP VMC input (54 active bones and increasing validated frame counts),
and the existing Cheer emote control reported playback with output running.
This verifies the control and live tracking paths; it does not establish the
quality of simultaneous tracking/emote blending for every avatar.

Scene and presence were each reloaded twice; scene rebind preserved the native
output, and the VMC receiver could be restarted after presence cleanup. UI was
reloaded twice and closed output as documented; reopening and selecting the new
native window restored OBS capture. OBS showed 30 fps during the spot check.
Streaming/recording was not started, and a long stream/performance soak remains
manual validation.

### Alpha and camera deletion follow-up — 2026-10-29

The unsigned `d66efbba` build was checked in the native macOS client. The camera
menu exposed an X for saved cameras and no X for navigation. A disposable saved
camera was deleted with its X, restored with native Undo, then removed with Redo.

On the isolated Home layer, alpha output of the actual VRM was captured in OBS
using Window Capture. A purple Color source below the capture remained visible
around the avatar, confirming actual alpha compositing without a chroma-key
filter. The temporary color and duplicate test references were then removed.
The final capture was rebound to the reopened native output, with one capture
reference left in the QA scene; streaming and recording stayed stopped.

With alpha enabled, scene reload was exercised twice without replacing the
native capture window; OBS retained transparent compositing. UI reload was
exercised twice, correctly closing output while retaining alpha/borderless
options. Output reopened with those settings. VMC remained live afterward
(54 bones, 51 facial channels and increasing validated frame counts).
