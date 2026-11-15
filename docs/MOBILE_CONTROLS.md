# Mobile window and circular-button gestures

Grid's mobile browser uses the same managed windows and circular controls as
desktop, with touch and pen gestures on their chrome.

## Windows

- Drag an ordinary popup by its title bar to move it. The title does not select
  text or open a text-selection callout during the gesture.
- Window contents retain their text selection, scrolling, links and inputs.
  Close, minimize, maximize and placement buttons keep their own actions.
- A second finger can move a window while another finger holds the world
  joystick. Only the pointer that started the window drag may move or end it.
- Maximized windows must be restored before moving. Placed windows continue
  through the existing world-object movement and permission rules.
- Release keeps the window inside the managed desktop bounds. Cancellation,
  lost capture, page hiding, closing, minimizing and UI teardown end the drag.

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

## Verification

```sh
npm run test:input
npm run test:widgets
npm run test:windows
npm run test:help
npm run build
```

On a touch browser, check a title-bar drag, a circular-button drag and ordinary
tap, folder expansion/member dragging, a joystick plus second-finger drag,
microphone hold/release, keyboard focus, movement locks, rotation, saved layout
after reload, and two successive reloads of the input and UI modules. Mouse
dragging and text selection inside window bodies must remain available.

The change passed 349 focused tests across these four suites and the production
build. Chrome mobile emulation at 360 × 732 exercised trusted touch input for
window/circle dragging, simultaneous joystick and second-finger window dragging,
group expansion/member movement, keyboard tap focus after a drag, and MOVE hit
testing. Microphone hold/release and drag arbitration used a temporary voice
stub without requesting microphone access. Mouse dragging and body text
selection also passed. Two successive reloads of each input and UI module
retained the arranged layout with one touch overlay and no duplicate widgets.
