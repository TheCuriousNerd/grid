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

## Navigation and input

The initial control contract is:

| Input | Flatland action |
|---|---|
| Move actions / WASD / arrow-equivalent bindings | Pan the player anchor in camera-screen X/Z |
| Sprint | Increase pan speed through the existing sprint multiplier |
| Wheel | Zoom around the player anchor |
| Pointer | Remain unlocked for selecting, dragging, and marquee selection |
| Mouse look / rotate-left / rotate-right | Suppressed while north-up Flatland is active |
| Jump/Fly Up and Fly Down | Suppressed; Flatland does not alter the saved Walk/Fly preference |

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

This is a follow-up to the initial camera/presence slice. Until it lands,
objects retain their canonical orientation under the orthographic camera.

The complete Flatland experience needs one camera-scoped presentation resolver
shared by WebGL rendering, raycasting, selection bounds, transform controls,
CSS3D placed windows, punch meshes, and local camera capture. A visual transform
that is applied only during rendering is insufficient: users would see an
object in one place while hover, clicks, outlines, and DOM input remain in
another.

The planned policies are:

| Policy | Intended content | Flatland behavior |
|---|---|---|
| `upright` | Models, files, most primitives | Map local +Y to canvas up around the entity anchor |
| `ground` | Grid/floor planes, avatar discs, intentionally horizontal content | Retain canonical orientation |
| `camera-facing` | Images, video, documents, placed windows | Face the Flatland camera while preserving planar rotation |
| `canonical` | Terrain, environment geometry, particles, lights, explicit opt-outs | Retain canonical orientation |

The display transform order is:

```text
shared position
  -> authored/component/ambient rotation
  -> Flatland presentation basis
  -> visible content
```

Applying authored rotation before the Flatland basis makes an ordinary Y-axis
rotation read as a canvas rotation while X/Z motion can continue to tumble in
depth. A bounds-derived offset moves the presentation slightly toward the
camera so tilted content does not intersect the floor. That offset affects
neither the entity anchor nor depth-aware world services.

Presentation policy belongs to entity registration/runtime metadata, not
ordinary entity data, unless a future creator-facing feature deliberately
authors it. External entity types need a bounded opt-in/opt-out API before the
runtime can claim universal flattening.

## Editing contract

The initial camera/presence slice keeps the existing editing tools. The full
Flatland editing pass should adapt them as follows:

- Move and drag operate on X/Z at the entity's canonical Y.
- The primary rotation handle edits canonical Y rotation.
- Planar resize maps screen width/height onto the entity's presentation axes
  without serializing the Flatland tilt.
- Marquee selection uses presentation bounds, not only canonical root points.
- Selection helpers and TransformControls consume the same presentation matrix
  as rendering and raycasting.
- Beginning an editor gesture suspends transient presentation safely; ending it
  commits only the canonical entity transform through `core.ui`'s existing
  permission-aware active-world actions.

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
windows must remain canonical until the shared presentation resolver lands;
they must not receive a WebGL-only approximation.

## Initial implementation slice

The first runtime slice is intentionally bounded:

1. Add the separate spatial/Flatland view state and settings.
2. Add and resize the orthographic navigation camera.
3. Enter/exit Flatland while preserving the spatial camera mode and pose.
4. Pan on X/Z, zoom with the wheel, and suppress incompatible look/vertical
   movement.
5. Ground `getPlayerPose()` through the existing Walk Mode floor query without
   enabling Walk Mode physics.
6. Show and update the local avatar in Flatland.
7. Add the Flatland choice to Cyberdeck Camera & movement.
8. Cover transition, zoom, resize, movement, pose, persistence, hot reload, and
   presence visibility with focused tests.

Viewer-local object reorientation and Flatland-specific transform controls land
as the next slice because they require one coherent rendering-and-interaction
boundary. Shipping a render-only tilt would create misleading selection and DOM
behavior.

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
