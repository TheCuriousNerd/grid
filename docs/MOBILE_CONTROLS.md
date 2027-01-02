# Mobile window and circular-button gestures

Grid's mobile browser uses the same managed windows and circular controls as
desktop, with touch and pen gestures on their chrome.

## Pinching in Interact mode

In a 3D view, switch to **INTERACT** and pinch with two fingers on the world to
use the mouse-wheel control. Spread your fingers to move the camera closer to
your avatar; bring them together to pull the camera back. **MOVE** keeps its
joystick and look gestures.

While carrying an object with the first finger, add a second finger and pinch
to adjust its distance: spread to push the object away, or bring your fingers
together to pull it closer. The first finger continues the carry. Lifting only
the second finger keeps holding the object; lifting the original dragging
finger drops it. A remaining pinch finger stays idle until lifted.

In **Flatland**, a fresh two-finger gesture keeps the existing anchored pan and
zoom: the midpoint moves the canvas and the spacing zooms around it. During
an object carry, a second finger zooms the canvas around the pinch and the object
keeps its height. A drawing stroke stays
with its original finger and does not turn into a pinch.

## Windows

- Drag an ordinary popup by its title bar to move it. The title does not select
  text or open a text-selection callout during the gesture.
- Window contents retain their text selection, scrolling, links and inputs.
  Close, minimize, maximize and placement buttons keep their own actions, and
  are 44 × 44 px on a coarse pointer.
- A second finger can move a window while another finger holds the world
  joystick. Only the pointer that started the window drag may move or end it.
- Maximized windows must be restored before moving. Placed windows continue
  through the existing world-object movement and permission rules.
- Release keeps the window inside the managed desktop bounds. Cancellation,
  lost capture, page hiding, closing, minimizing and UI teardown end the drag.

## Long press for right-click menus

Hold one finger still for about half a second to open the menu a right click
would open. This works in the 3D world and on Grid's own interface: Inventory
and Prefabs, the Objects list, the title bars of placed windows, tabs, chat
names, and circular buttons. Lifting the finger leaves the menu open and does
not activate what was held.

- Moving, scrolling, adding a second finger, using a pen or mouse, or lifting
  early cancels it.
- Once the menu is open, a pen or mouse can use it while the finger still rests.
  A second finger can do so only where the browser reports taps during
  multi-touch; Chrome does not. Lifting the first finger always works.
- Text fields, and text that is already selected, keep the system's own long
  press for the caret, selection and **Paste**.
- Where nothing has a menu, the press is untouched: a slow tap still taps and
  text can still be selected.
- A draggable Inventory or Prefabs item can still be carried after its menu
  opens; keep holding, then move. The menu closes when the item lifts.
- The microphone circle does not open its menu this way, because touching it
  already talks or mutes. Its options are under **Cyberdeck → Settings**.
- In the Component Editor, a curve key is removed with its **Remove** button.

`src/modules/core/input/LongPressMenus.js` handles every window, because iPhone
and iPad browsers do not send `contextmenu` for a held finger. A window needs
only an ordinary `contextmenu` listener that calls `preventDefault()`. Set
`data-grid-long-press="off"` on an element whose own gesture is a hold, or whose
right click acts immediately instead of opening a menu. The world canvas belongs
to `TouchControls.js`. After a menu opens, the handler suppresses only what the
browser still sends for that press: events are matched by pointer id, or by the
nearest pointer when the event names none. The handler does not depend on the
touch-controls setting, and is replaced when `core.input` reloads. It does not
reach pages shown inside browser panels, or the desktop app's separate browser
window.

## Circular controls

- Tap a circle to perform its usual action; drag it to arrange the controls.
  Movement must cross the drag threshold before it becomes a drag. Releasing a
  drag does not also activate the button.
- Existing corner snapping, saved positions, groups, pop-out ordering and
  movement locks apply to touch and pen as well as mouse input.
- Tapping the keyboard circle focuses a full-size editable target. Starting a
  drag releases that focus rather than leaving the keyboard open over the world.
- The microphone circle keeps its hold-to-talk behavior. Release, cancellation,
  loss of focus or hiding the page ends a held transmission; moving it ends the
  hold and arranges the button instead.
- Unrelated fingers cannot move or release the active drag, including when
  another finger is navigating the world.

Circular controls respect the display's safe-area edges. MOVE/INTERACT shifts
above circles occupying its center lane, including expanded groups, and adapts
when the viewport or button layout changes.

After rotation or a viewport change, circular controls reflow using settled
layer dimensions, including late safe-area changes. Corner docking and group
membership remain intact. Hidden layers with zero dimensions do not overwrite
button positions. Pending layout work and observers are removed on UI teardown.

## Moving, rotating and undoing

**Edit → Move** and **Edit → Rotate** open Free Transform on the matching
handles while touch controls are active, because the desktop gestures follow a
hovering mouse and cancel with Esc. Drag a handle, then tap **Done**. A finger
that starts on a handle edits the object only, in both MOVE and INTERACT; it
does not steer, look or open a menu.

**Undo** and **Redo** are at the bottom of the empty-ground long-press menu, and
**Undo** is also on the transform toolbar. Deleting objects shows a notice with
**Undo** for eight seconds; it only reverses that deletion, never a later edit.

**Cyberdeck → Settings → UI → General → Control hints** hides on-screen tips
such as “hold Shift to snap”. Touch leaves out the Shift tip in either case.

## Page scale after rotation

The viewport tag sets `minimum-scale=1.0`. Without it, returning from landscape
leaves the canvas wider than the screen, the browser zooms out to fit it, and
Grid sizes itself from that wider `innerWidth` until a reload. There is no
`maximum-scale`, so pinch zoom for reading still works.

## Adding files

Long-press empty ground and choose **Add Files…** to pick photos or files and
place them there. To keep files without placing them, open Inventory and tap
its **+** button; on the Local Files tab the same button stores only the file.

## Pasting into the world

Long-press empty ground and choose **Paste From Clipboard**. If the browser
blocks clipboard access, has no clipboard-read API, or returns no readable
content, Grid opens **Paste into Grid** with an editable box. Tap and hold in
that box, then choose the system **Paste** action. This uses the content the
browser provides for that paste; a blocked read does not mean the clipboard
is empty.

You can also type in the box and choose **Add text** to create a text file.
Typing alone does not place anything. Pasted file data takes precedence over a
filename or source URL included alongside it. If the browser does not provide
the actual file, choose **Add Files…** instead. A filename
alone cannot recover its contents.

Content uses the original ground point selected for **Paste From Clipboard**,
including when the system paste menu takes time to appear. Grid checks the
current file service and placement permission again before adding content.
**Cancel**, closing or minimizing the paste window, changing the world or
layer, losing placement permission, or reloading the UI cancels that request;
late clipboard results do not place files into the replacement world.

Paste in ordinary text fields, editors and browser panels keeps its normal
behavior. Outside an editable field, a keyboard paste places supported
clipboard content in front of the camera.

## Verification

```sh
npm run test:input
npm run test:widgets
npm run test:windows
npm run test:help
npm run test:objects
npm run test:files
npm run test:spaces
npm run build
```

On a touch browser, check a title-bar drag, a circular-button drag and ordinary
tap, folder expansion/member dragging, a joystick plus second-finger drag,
microphone hold/release, keyboard focus, movement locks, rotation, saved layout
after reload, and two successive reloads of the input and UI modules. Mouse
dragging and text selection inside window bodies must remain available.

For Interact pinching, check camera distance in both directions, object carry
with a second-finger pinch, second-finger release without a drop, and original
finger release with a drop. Confirm that Move joystick/look, Flatland anchored
pan/zoom, drawing, touches over windows, cancellation, and reload still retain
their existing behavior.

For long press, open a menu from a Prefabs card and from empty list space, an
Inventory item, a circular button and a placed window's title bar. Lifting must
leave the menu open. Check that scrolling, an early release and a second finger
open nothing, that a text field shows the system menu, that a dragged item still
moves, and that Android shows one menu rather than two. While the finger still
rests, click a menu item with a mouse or pen; it must work.

The original gesture checks passed 349 focused tests across the input, widget,
window and Help suites and the production build. Chrome mobile emulation at 360 × 732 exercised trusted touch input for
window/circle dragging, simultaneous joystick and second-finger window dragging,
group expansion/member movement, keyboard tap focus after a drag, and MOVE hit
testing. Microphone hold/release and drag arbitration used a temporary voice
stub without requesting microphone access. Mouse dragging and body text
selection also passed. Two successive reloads of each input and UI module
retained the arranged layout with one touch overlay and no duplicate widgets.

For clipboard recovery, check denied or unavailable clipboard reads, a system
paste of both text and a real file, typed text followed by **Add text**, and
cancellation before a pending read or file ingest finishes. Confirm the
original placement point, permission changes, world/layer changes, repeated
requests, UI reload, and ordinary paste inside an editable field. Automated
coverage lives in the objects, files and paste-window tests; the gesture
results above do not establish system-paste behavior on every mobile browser.

The clipboard follow-up passed the objects, files and spaces suites, alongside
the existing input, widget, window and Help checks and a fresh production build.
An isolated browser at 390 × 844 verified an empty-read fallback, system keyboard
paste of plain text, and paste of a real PNG with companion filename text. The
Objects list showed one text file and one 70-byte PNG; the companion filename
did not become a separate text file. This was a responsive viewport check,
not a physical-device touch or software-keyboard test.

The pinch follow-up passed 105 input tests, 111 camera tests, 334 object tests,
91 widget tests, 139 window tests and 28 Help tests, plus the production build.
A live isolated browser check used simulated DOM TouchEvents: bringing fingers
together pulled the camera from first person into third person, spreading them
zoomed back in, and a carried cube moved from 10.56 to 16.60 units away without
changing the camera distance. Releasing the second finger kept the cube held;
releasing the original finger dropped it. This verifies the event routing in
the running app; it does not replace a physical two-finger gesture check.

Review regression checks also cover adding a new finger while a consumed
Flatland carry-pinch finger remains down: that finger stays inactive until
lifted. A clipboard provider advertising `Files` without readable bytes does
not create a filename text object, even when its item list is empty or
protected. This applies to both recovery-window and ordinary world paste.
An isolated running browser verified both cases with simulated events before
and after two successive reloads of the input and UI modules. The recovery
window showed import guidance, and no filename objects were created.

Rotation recovery passed 92 widget tests and 106 input tests, plus the production
build. An isolated browser changed between 390 × 844 portrait and 844 × 390
landscape, then returned to portrait. Circular controls remained inside the
viewport before and after two UI reloads, with one widget layer and one circular
layer. This responsive browser check does not replace physical-device rotation
testing.
