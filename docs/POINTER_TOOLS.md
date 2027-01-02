# Pointer Tools and drawing annotations

Open **Objects → Annotations → Pointer Tools**. Left and right mouse buttons
have independent assignments. Their initial/default actions remain selection
and drag-box (left), and context menu/camera look (right). Assigning Draw
replaces the assigned button's world action. Restore default mouse actions
returns both buttons to their original behavior.

The left button has independent **Click selection** and **Drag selection**
toggles, both on by default and when resetting mouse actions. Enable both to
click an object to select it or drag a selection box. Click selection prevents
object pickup on press; Shift-click adds or removes objects, and clicking empty
space clears the selection (Shift-click preserves it). A drag selects the box
without also selecting the object under the release point. With only Click
selection enabled, moving beyond click jitter cancels the click. Explicit
Move/Transform tools remain available for selected objects.

Enabling either selection toggle turns off Draw. Drag selection also turns off
camera drag. Shift-drag toggles the objects inside the box. Camera drag disables
drag selection but still allows stationary clicks to select. Draw disables both
selection toggles. Preferences survive reloads. Right mouse supports Menu, Draw,
and camera drag; right-drag selection is no longer available, including in older
saved preferences.

Right camera drag turns the identity disk with the camera by default and leaves
VRM body facing unchanged. **Cyberdeck → Settings → General → Controls** has
separate **Disable VRM turning on right-drag** (defaults on) and **Disable
identity disk turning on right-drag** (defaults off) toggles. Each preference
persists independently and applies when that avatar type is selected. Left
camera drag always leaves body facing unchanged; these controls do not move
the player's position.

**Look speed** and **Invert vertical look** in the same section apply to every
mouse and touch look gesture in the 3D view. Controllers keep their own per-axis
invert under **Settings → Hardware**, and Flatland panning is unaffected.

Right-click **Pointer Tools** to toggle the draggable toolbar in the current
view. It starts hidden in regular camera mode and visible in Flatland.
Each view remembers its toolbar position, visibility and both mouse buttons.
Existing profiles start with their previous assignments in both views.
Ink color and brush settings are shared. Model view is only available in Flatland.

## Tool drawers

Drag an empty part of the toolbar to move it. Drag the edge handle to resize
it or focus the handle and use Left and Right. Double-click it to restore the
default width. The two views share the width, icon order and active drawer.

Click the top-left button to cycle the lower row. Right-click, tap the corner
or press Down Arrow for Drawing, each module with toolbar tools, All tools and
your own drawers. Switching drawers keeps your current tool assigned.

Choose **Manage drawers** or expand **Tool drawers** in Pointer Tools. Enter a
name and press **Add**. Drag icons from either mouse row into the dashed strip,
or choose **Add a tool**. The resulting shortcuts use the left mouse button.
Click an icon in the custom drawer editor to remove it. Disabled module tools
return to their saved slots when enabled again.

Drag icons within a row to reorder them or use Alt+Left and Alt+Right.
**Reset toolbar layout** restores width, default icon order and the Drawing
drawer. **Reset** in Pointer Tools also restores mouse assignments for the
current view. Both preserve your custom drawers.

The Flatland toolbar has two rows. The top row includes selection,
pan, scale, rotation, model view, the ink color picker and settings. Click
Model view to cycle through Front, Top Down and Isometric. The drawing row
shares one Shape button between Rectangle and Ellipse. Click to use the
last shape. Right-click either grouped button, click its corner or press
Down Arrow while focused to choose an option. Line stays separate.

- **Text** opens an inline editor at the click. Enter or clicking away saves
  a Text Sign. Shift+Enter adds a line and Escape cancels. Click existing text
  with the tool, or double-click canvas text with any selection tool, to edit its
  words in place. Canvas text keeps its letter size; a sign sized by hand keeps
  its width and height. An authored double-click interaction takes priority.
- **Ink color** in either the toolbar or Drawing Tools offers Spectrum, Wheel
  and Swatches views. Grid remembers the last view for this profile. Enter a
  six-digit hex color for precision. Escape restores the starting color.
- **Fill** paints the enclosed area you click. Combine lines, freehand strokes
  and shapes on the same drawing plane. Inner boundaries stay clear. A simple
  shape keeps its own fill. A composite fill is a separate drawing you can
  move, undo or erase as a whole. Click an existing fill, line or outline
  to replace its color. Touching, editable strokes and fills of the same
  color on that plane change together in a single undo step. Grid colors
  entire strokes. Clicking typed lettering recolors the whole text object.
- Right-click **Draw** or press Down Arrow while it has focus to adjust brush
  size and opacity without switching tools. Click outside or press Escape to close.
- **Eyedropper** picks the displayed color at the clicked point on images,
  models and other scene surfaces. Drawings, fills and text keep their exact
  saved colors. The toolbar and Drawing Tools share the result.

Draw properties apply to new strokes: brush width and ink color, plus distance
in front of the navigation camera. Regular view draws on a camera-facing plane
fixed at press time. The default distance is **3 world units**, an implementation
default that can be adjusted from 0.2 to 100. Flatland draws on the ground grid
at y=0.01, just above the grid to avoid depth fighting. Points are sampled in
world coordinates, so Flatland's ordinary new-object placement scaling is
explicitly skipped.

**Draw on floor** (`flatDrawing`, off by default) puts new strokes on the
ground grid without changing the camera. Toggle it with the grid icon beside
Rotate on the regular toolbar or in Drawing Tools. Both controls stay in sync.
Flatland always draws on the grid, so the toggle is hidden there. The
saved 3D choice returns with the 3D view. Camera distance is hidden while the
floor is the surface. From a perspective camera a ray can miss the floor (the
sky) or meet it near the horizon; samples beyond 250 world units are skipped,
and a press with no usable floor point does not start a stroke.

Fills, ink and text on one plane use the fixed depth steps in
`src/core/surfaceDepth.js`, so text stays readable over ink, and ink over fills,
from any 3D camera angle.

The Pointer Tools window is deliberately small: one block per mouse button
with its live status, the Select/Menu–Draw switch, and option chips (Click
select, Drag select, Camera drag) on a single wrapping line. In Flatland the
Camera drag chips drag the canvas instead of turning the view; see
`docs/FLATLAND.md`.

On a touch device, set the left action to Draw and switch the touch layer to
INTERACT (double-tap empty space or the bottom-center button): a one-finger
drag then draws or erases, starting where the finger first touched. In MOVE
mode fingers keep navigating, and in Flatland two fingers still pinch and drag
the canvas in either mode, so drawing and moving the board never need a trip
back to this window. The right-button assignment has no touch equivalent.

Release creates one `core:stroke` object containing only ink geometry, without
a panel, frame, or background. It appears in Annotations and the ordinary
Objects hierarchy. Normal selection, properties, transforms, duplication,
removal, undo/redo, layer ownership, persistence, and entity synchronization
apply. The serializable points, plane normal, color, and width recreate its
mesh when the world is loaded. `annotationKind: 'drawing'` leaves a classification
field for later annotation providers; sticky notes/canvas/Excalidraw are not
implemented here.

Assignments and Draw properties are profile-local `core.ui` module data.
Stroke previews are transient and are removed on Escape, pointer cancellation,
capture loss, blur, view/context change, dependency unload, or UI teardown.
Pressing UI never starts a world stroke; release over UI cancels it. Unassigned
mouse actions and TouchControls' synthetic edit route keep their existing
behavior. Drawing is unavailable during another edit gesture, mouse look,
authored camera shots, immersive XR, or when object creation is forbidden.
Each stroke is capped at 1024 sampled points (with an on-screen notice); release
and begin another stroke to continue.

The single-object active-world spawn API now accepts cancellation `signal` /
`isCurrent` options and `placement: false` for geometry already sampled in world
coordinates. Cancellation and permission are checked again after asynchronous
creation; cancelled placement removes the object without an undo entry.


For a VRM, **Cyberdeck → Avatar → VRM → Camera orbit origin** saves a baseline
height above that avatar’s feet. Adjust camera Position Y (or Ctrl-scroll) to
place the pivot at the head, then choose **Use current camera height**. Capture
preserves the view and resets relative Position Y to zero. **Origin height (m)**
sets the baseline manually. **Reset orbit origin** removes the saved baseline
and restores the corresponding relative Y offset without moving the view. The origin follows the VRM’s content hash across
renames, switches, restarts and reloads; each VRM has its own value. Subsequent
Y offsets are relative to that origin, and first-person handoffs use the same
eye height. Setting an origin never moves the avatar or collision body.


The Avatar picker lists the Identity Disk and VRMs from inventory. Each VRM has
its own red X action; the Identity Disk has none. Deletion uses the existing
file-removal confirmation and removes only that inventory entry. Deleting the
active VRM switches to the Identity Disk. A selected VRM whose inventory entry
is already missing can also be removed from the avatar selection.

Your own VRM stays fully opaque in third person and fades only during the
actual camera handoff into first person. Pulling back reverses the fade. Zoom keeps the same avatar and
spring simulation alive through first person, so pulling back does not reload
the model or restart its physics. This is viewer-local: peers see your normal
avatar, and zoom does not move the player body or Walk Mode capsule.
