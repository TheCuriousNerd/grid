# Flatland Mode

Flatland is a local camera and interaction mode that presents Grid as a
top-down, orthographic canvas without creating a second world or rewriting the
shared transforms of objects in it. A Flatland user and a spatial first- or
third-person user occupy the same layer, see the same entity positions, and
continue to collaborate through the existing persistence, permissions, undo,
and replication paths.

This document records the contract for the implemented initial runtime slice.
Sections that describe later presentation-policy and editing work are
explicitly marked as follow-ups and must not be treated as implemented APIs.

## Product contract

Flatland should feel closer to Freeform or Excalidraw than to a top-down game:

- The camera looks straight down and uses an orthographic projection, so scale
  is stable across the viewport and zoom does not introduce perspective.
- Moving in Flatland pans a stable player anchor across the world's X/Z plane.
  The camera follows that anchor from above.
- The local avatar remains visible at the anchor. Other users see that avatar
  grounded at the sampled Walk Mode floor height rather than at the camera's
  altitude.
- Object position, rotation, scale, components, physics, audio, permissions,
  persistence, and replication remain canonical 3D state.
- Viewer-local presentation may make an object readable from above, but that
  presentation offset is never serialized, replicated, included in a Prefab,
  or absorbed by an editor gesture.
- Leaving Flatland restores the user's previous first- or third-person camera
  and their preferred Walk/Fly locomotion setting.

Flatland is not a separate space type, a 2D serialization format, or an
owner-authored transformation of every object. A single room may contain
spatial and Flatland viewers at the same time.

## State model

The public UI presents three camera choices:

```text
First Person | Third Person | Flatland
```

Internally, Flatland remains distinct from the existing first/third-person
choice:

```text
viewMode: spatial | flatland
spatialCameraMode: first | third
movementPreference: fly | walk
```

Keeping these axes separate avoids teaching every existing `cameraMode ===
'third'` branch about a third semantic state. Entering Flatland captures the
spatial camera mode and pose. Exiting materializes the Flatland player anchor
back into the retained spatial rig and restores that mode.

The initial persisted settings are:

- `viewMode`: `spatial` or `flatland` (`spatial` by default)
- `flatlandViewHeight`: the vertical span visible at zoom 1

The live anchor and transition state survive a `core.scene` hot reload but are
not user settings. The ordinary camera/player pose remains the durable location
source.

## Camera rig

Flatland owns a navigation `THREE.OrthographicCamera` in addition to the
ordinary perspective navigation camera.

- Camera position is the player anchor plus a fixed, implementation-private Y
  altitude.
- The camera looks down world -Y.
- Camera up is world -Z, making -Z the top of the north-up canvas and avoiding
  the singularity caused by looking parallel to Three.js's default Y-up vector.
- The frustum derives from `flatlandViewHeight` and the current viewport aspect.
- Wheel input changes view height exponentially within bounded minimum and
  maximum values.
- Resize recomputes the frustum without changing the world scale at the center.
- Space backgrounds remain world-axis oriented. Still, animated, and video
  skyboxes render as a horizontal backdrop centered at world X/Z `(0, 0)` in
  Flatland, so the background stays fixed to the canvas instead of following
  the user. The backdrop preserves the source texture's aspect ratio, covers
  the full authorable grid extent, and sits behind world objects and grid
  layers. Its complete image footprint is centered at world origin and sized
  to the maximum Flatland view; clamped edge pixels continue beyond that
  footprint without exposing a finite rectangle. Direct texture mapping keeps
  an equirectangular image legible from overhead instead of collapsing it
  toward a panorama pole or stretching one texel across the whole canvas.

Perspective-to-orthographic transitions use a projection cut. The camera
director already treats a mixed-projection blend as a cut; Flatland preserves
that typed-camera behavior rather than constructing an invalid hybrid
projection.

An authored camera temporarily suspends the Flatland lens and object
presentation. Releasing the authored camera resumes Flatland at the retained
anchor. WebXR entry suspends Flatland and restores it only after the immersive
session has returned control to desktop navigation.

## Object presentation and overlap

The **Model view** button beside Rotate cycles between **Front**, **Top Down**
and **Isometric**. Right-click it or press Down Arrow while it has focus to
choose a view. **Isometric** is the default. Grid remembers your choice for the local profile.

- **Front** uses the original Flatland presentation described below.
- **Top Down** shows the model from directly overhead in its spatial orientation.
- **Isometric** shows the model from above and to the side, with equal
  foreshortening on all three axes. Open the Model view menu while Isometric
  is selected to turn the view left or right by 90°. The four directions
  use world axes and preserve each model's own rotation. Grid remembers
  the direction for your local profile.

The angle applies to visible imported models, solid primitives and groups
with enabled Model or Mesh Renderer components. The camera, grid, image
cards, drawings, windows and stacking order stay in place. Each model turns
around its own anchor for display, without modifying the saved transform.

In Front view, upright objects use their projected front to determine the canvas angle;
objects already authored flat use their projected up axis. The stronger of
these projections determines the angle, so small upright pitch does not turn
an almost-zero projected up vector into an arbitrary canvas roll. Intentional
world yaw remains visible. Saved rotations are unchanged by a view switch.

New image imports placed in Flatland start flat and aligned to the square
grid, without face-user yaw. Images placed in the normal 3D view keep their
auto-facing rotation when entering Flatland. Explicit rotations from saves,
copies, and later edits are preserved in both views.

For connected structures, select the pieces in Flatland and right-click
**Flatland presentation → Ground**. Each piece keeps its overhead footprint
in every model view. The highest visible surface wins when drawing and
picking, so a roof can cover a floor regardless of their Z positions.
This setting is saved and shared per object. **Type default** removes it.

Right-click an object or selection in Flatland and open **Flatland order**.
**Keep on Top** draws it above **Automatic** objects. **Keep Below** draws
it underneath them. Use the Objects list to reach a covered object. Choosing
**Automatic** removes the override. This choice travels with the object in
saves and shared spaces. It leaves the 3D transform and material opacity intact.

Explicit order also applies to Ground objects without changing their orientation.
**Automatic** restores the saved depth behavior.

Within each canvas level, greater world-anchor Z renders on top of smaller Z, regardless of avatar position,
object height, rotation, or media/model type. Exact-Z ties use ascending entity
ID, with the later ID on top. Hierarchy roots use their actual world anchors.
Ground-policy surfaces retain ordinary floor depth behind presented objects.

A drawing's anchor is the first point the pen touched, so the anchor alone would
let the direction of a stroke decide whether it can be seen. Each new drawing
therefore saves a `strokeOrder` one higher than the drawings already loaded. A
drawing that meets an older one is lifted to that drawing's level and covers it.
The lift compares ink and visible fills in X/Z, within the same Flatland order,
and is never saved. Drawings that do not meet, drawings saved before
`strokeOrder` existed, and all other objects keep the anchor rule.

Viewer-local material copies map each object's projected geometry into a
separate bounded clip-depth band. Internal model depth remains ordered within
its band, and geometry, lighting and shadow transforms remain unchanged.
Transparent content follows the same order for correct blending. Picking
uses the same entity ordering. Leaving Flatland restores the original materials,
render order and matrices; scene unload also disposes cached temporary materials.
The presentation and order overrides are stored independently. The renderer computes depth bands locally.

Flatland Rotate mode and middle-drag rotation turn around world Y using
horizontal movement. Vertical movement and Alt do not introduce hidden pitch
or roll; Shift in Rotate mode snaps the planar turn to 15-degree increments.
Free Transform uses X/Z translation, Y rotation and local width/height scaling.
Dragging an object keeps its exact height, including while snapping. The wheel
zooms the canvas under the cursor during a drag, and a second finger does the
same on touch, because there is no carry distance to change from overhead.
Hold Shift while scaling to preserve the proportions at the start of the drag.
Release Shift during the drag to return to the selected axes.
The Y rotation ring uses planar angular motion, independent of camera altitude,
and its helper renders above object content.

## Toolbar and import defaults

Drag the toolbar background to reposition it. Drag the edge handle to change
its width. Click the top-left button to cycle the lower tool drawer, or
right-click it for [drawer choices and customization](POINTER_TOOLS.md#tool-drawers).
Right-click the toolbar to hide it. Right-click the Flatland button, the
Pointer Tools button or the body of the Pointer Tools window to show or hide
the toolbar without changing views. **Cyberdeck → Settings → General →
Placement** also has **Show Flatland toolbar**. The toolbar remembers its
position and stays out of sight in 3D.

Choose **Scale** or **Rotate** in the toolbar or Pointer Tools, then click
an editable object to show its transform handles. Drag a handle to edit the
object. Click an empty part of the canvas or choose **Done** to dismiss the
handles. The tool stays assigned for the next object.

Turn off **Bob imported files and folders** in the same section to keep new
imports still in either view. Existing objects keep their own Bob setting,
which you can change in Properties.

## Navigation and input

The initial control contract is:

| Input | Flatland action |
|---|---|
| Move actions / WASD / arrow-equivalent bindings | Pan the player anchor in camera-screen X/Z |
| Sprint | Increase pan speed through the existing sprint multiplier |
| Wheel | Zoom toward the cursor: the world point under it stays put |
| Middle-drag on the canvas | Drag the canvas |
| Right-drag / left-drag with that button's Camera drag on | Drag the canvas |
| Touch: one-finger drag on the right half | Drag the canvas |
| Touch: two fingers anywhere | Pinch-zoom around their midpoint and drag the canvas with it |
| Pointer | Remain unlocked for selecting, dragging, and marquee selection |
| Mouse look / rotate-left / rotate-right / look-up / look-down | Suppressed while north-up Flatland is active |
| Jump/Fly Up and Fly Down | Suppressed; Flatland does not alter the saved Walk/Fly preference |

Canvas dragging is the whiteboard grab: the content follows the cursor exactly
at any zoom, the pointer is never locked, and a right-drag that travels does
not open the context menu. It reuses the Pointer Tools camera-drag assignments,
so a button assigned to Draw or to drag selection keeps that job; the middle
button always pans unless an object carry is using it to rotate. Dragging and
cursor zoom move the same player anchor that the move keys do — the camera has
no separate offset — so the avatar, presence, and audio stay under the view
center. Pan pixels are collected per event and spent once per frame, and are
discarded when Flatland exits or an authored camera suspends navigation.

Horizontal motion is intentionally collision-free in the initial mode. Walls
must not turn the canvas into a maze. The avatar height is sampled from the
Walk Mode ground resolver at the current X/Z location, but Walk Mode's capsule,
gravity, jump, horizontal collision, and ceiling behavior do not own Flatland
movement.

## Player pose and presence

Flatland keeps a `flatlandPlayerPosition` independent of the overhead camera.
`core.scene.api.getPlayerPose()` returns that grounded position while the mode
is active. This lets presence, trigger volumes, spatial audio, navigation
behaviors, Go To, and other existing pose consumers continue to find the user
where their avatar is rather than where their camera renders.

The local self avatar is visible in Flatland. Remote users see the ordinary
avatar disc at the grounded anchor; Flatland does not change the remote avatar
geometry. Player yaw follows the most recent non-zero planar movement direction
and otherwise retains the last spatial yaw. Flatland must not broadcast the
overhead camera's straight-down pitch as gaze. The initial runtime uses a
neutral gaze pitch; a future cursor-derived gaze target may replace it.

Advertising `viewMode: 'flatland'` as optional activity metadata may support a
small UI indicator later, but it is not needed to locate or render the avatar.

## Viewer-local object presentation

Flatland uses one camera-scoped presentation resolver shared by WebGL
rendering, raycasting, selection bounds, CSS3D placed windows, punch meshes,
world DOM surfaces, and local camera capture. The resolver applies after every
ordinary module has updated and remains active between rendered frames, so
hover, clicks, outlines, and DOM input consume the same pose the user sees. It
restores the exact live component/authored root matrix before the next
simulation tick.

Entity-type registrations accept one of four bounded policies:

| Policy | Intended content | Flatland behavior |
|---|---|---|
| `upright` | Models, files, most primitives | Map local +Y to canvas up around the entity anchor |
| `ground` | Grid/floor planes, avatar discs, intentionally horizontal content | Retain canonical orientation |
| `camera-facing` | Images, video, documents, placed windows | Face the Flatland camera while preserving planar rotation |
| `canonical` | Terrain, environment geometry, particles, lights, explicit opt-outs | Retain canonical orientation |

The display transform is derived from:

```text
shared position
  -> authored/component/ambient orientation
  -> camera-facing correction around the entity anchor
  -> visible content
```

The resolver projects the live authored/component up direction into the
north-up canvas and turns local +Z toward the overhead camera. An ordinary
upright object's Y-axis rotation therefore reads as a canvas rotation, while
content already authored flat retains its projected up direction instead of
receiving a second 90-degree tilt. It changes only the root's temporary matrix:
entity position, rotation, scale, component state, persistence, Prefabs,
physics, and replication remain canonical.

Presentation policy belongs to entity registration/runtime metadata, not
ordinary entity data. Built-in files and placed windows use `camera-facing`,
most primitives and module/directory objects use `upright`, while floor planes
and avatar discs use `ground`. External entity types default to `upright` and
may explicitly register `ground` or `canonical` when flattening would be
incorrect.

## Editing contract

The presentation slice keeps ordinary movement and rotation edits on canonical
entity state. Selection helpers refresh after the presentation basis is
applied. TransformControls attaches to a viewer-local proxy in Flatland, so the
object remains billboarded for the entire gesture while proxy changes are
converted back to its canonical transform. Move exposes world X/Z, rotate
exposes world Y, and resize/scale exposes the presented local width and height;
the camera-facing correction itself is never absorbed into a saved rotation.

Using **Place in world** from Flatland lays a desktop window face-up just
above the grid, with the title bar toward the top of the canvas. The window
stays flat when you switch to 3D. Switching views leaves existing anchors
unchanged. Windows placed from 3D still start upright and face you.

New placements use the current orthographic view height to target roughly ten
percent of the canvas height. The multiplier starts at 1x when closely zoomed,
is 2x at the default view, grows with zoom-out, and is capped at 16x. This is an
authored placement scale and therefore persists and synchronizes normally.
Restore, replication, undo, and duplication do not reapply it. Multi-object
Prefab placement scales both object sizes and offsets around the root so the
layout remains proportional.

Shapes added from the canvas menu line up with the grid instead of facing the
viewer, and rest on the clicked ground at whatever size they receive. Planes lie
0.005 units above it, just under the plane that ink and text use. An Empty Object is squared but keeps its usual
height. Shapes added in the 3D view still face the viewer.

A later Flatland-specific editing pass may further adapt the tools as follows:

- Marquee selection uses presentation bounds, not only canonical root points.
- Direct carry-drag could use a ground-plane cursor mapping instead of its
  spatial fixed-distance ray.

## Runtime ownership and lifecycle

The Flatland rig is owned by `core.scene`. It must:

- persist its user settings through `core.storage`;
- emit `camera:view-mode-changed` without changing the existing meaning of
  `camera:mode-changed`;
- retain live anchor/zoom state through a `core.scene` hot reload;
- rebind safely after `core.input`, `core.physics`, `core.presence`, or `core.ui`
  reloads;
- clear timers, temporary cameras, presentation owners, and input state on real
  unload;
- avoid caching foreign module instances across dependency reloads.

`core.presence` treats Flatland like third person for self-avatar visibility but
continues to broadcast only the public player pose. `core.ui` adds Flatland to
Camera & movement and refreshes it from `camera:view-mode-changed`. Placed DOM
windows and their depth-tested punch meshes use the same presentation matrix as
their WebGL anchor.

## Initial implementation slice

The first runtime slice is intentionally bounded:

1. Add the separate spatial/Flatland view state and settings.
2. Add and resize the orthographic navigation camera.
3. Enter/exit Flatland while preserving the spatial camera mode and pose.
4. Pan on X/Z with the move keys or by dragging the canvas, zoom toward the
   cursor with the wheel, and suppress incompatible look/vertical movement.
5. Ground `getPlayerPose()` through the existing Walk Mode floor query without
   enabling Walk Mode physics.
6. Show and update the local avatar in Flatland.
7. Add the Flatland choice to Cyberdeck Camera & movement.
8. Cover transition, zoom, resize, movement, pose, persistence, hot reload, and
   presence visibility with focused tests.

The viewer-local presentation slice additionally billboards registered object
types, synchronizes selection and DOM surfaces to that pose, restores canonical
matrices before simulation and authored-camera rendering, and immediately
removes the basis when Flatland exits.

## Acceptance criteria

The initial slice is complete when:

- Flatland can be entered and exited repeatedly without camera jumps or
  accumulating listeners/resources.
- Entering from either first or third person and leaving returns to that mode.
- Pan speed is independent of zoom and viewport size.
- Wheel zoom is bounded and stable across window resize.
- The local avatar stays centered beneath the camera and remote presence uses
  its grounded position.
- Flatland does not persistently enable/disable Walk Mode or alter the user's
  preferred locomotion.
- An authored camera or WebXR session cannot leave the render and interaction
  cameras disagreeing.
- Still, animated, and video skyboxes fill the Flatland viewport, stay centered
  at world origin, and do not drift with the user as the camera pans.
- Reloading `core.scene`, `core.input`, `core.ui`, `core.presence`, and
  `core.physics` does not duplicate controls, avatars, or input handlers.
- Current first/third-person, Walk/Fly, camera FOV, presence, and placed-window
  behavior remains covered and unchanged outside Flatland.
- Images, video, documents, models, primitives, and placed windows face the
  Flatland camera according to their registered policy, while floors and
  avatars retain their intended ground presentation.
- The viewer-local basis never changes serialized or replicated transforms and
  is removed immediately when Flatland exits or an authored camera takes over.
- WebGL raycasts, selection outlines, placed CSS3D windows, punch meshes, and
  world DOM input remain aligned with the Flatland presentation.
