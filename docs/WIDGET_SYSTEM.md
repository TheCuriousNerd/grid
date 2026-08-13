# Widget System

`WidgetManager` provides consistent, screen-space widgets for status,
social, and utility UI. It owns the widget shell, actions, visibility,
collapse state, placement, stacking, persistence, and hot-reload recovery.
Widget builders own their feature-specific DOM and behavior.

Widgets are draggable by their header. Dragging undocks a widget into a free,
viewport-clamped position. Right-click a widget and choose **Lock widget
movement** to prevent accidental dragging; right-click again to unlock it.

Widgets are not floating windows. Use `core.ui.api.createWindow()` for
draggable/resizable windows or content that can be placed in the 3D world.
Context menus, notifications, full-screen modals, and transient interaction
overlays also remain separate UI primitives.

For an executable external-module example that pairs a circular launcher with
a managed window, module settings, Help pages, and scoped storage, see
[`public/modules/hello-grid.js`](../public/modules/hello-grid.js).

## Register a kind and create an instance

A kind is a reloadable builder plus metadata. An instance has a stable `id`,
`kind`, and serializable `params`:

```javascript
const KIND = 'com.example.clock:status';
const ID = 'com.example.clock:status';

export default {
  onLoad(grid, ctx) {
    const ui = grid.modules.get('core.ui');

    const unregister = ui.api.registerWidgetKind(
      KIND,
      ({ timeZone }) => {
        const content = document.createElement('div');
        content.textContent = `Timezone: ${timeZone}`;

        return {
          title: 'Clock',
          content,
          width: 280,
          status: { text: 'Running', tone: 'success' },
          actions: [{
            id: 'refresh',
            label: 'Refresh',
            variant: 'primary',
            onClick: () => grid.modules.get('core.ui')?.api?.getWidget(ID)
              ?.setStatus('Refreshed', 'info')
          }]
        };
      },
      {
        owner: grid.moduleId,
        label: 'Clock',
        description: 'Current time in a selected timezone.',
        defaultPlacement: 'top-right',
        defaultVisible: true
      }
    );
    ctx.use(unregister);

    ui.api.createWidget({
      id: ID,
      kind: KIND,
      params: { timeZone: 'UTC' }
    });

    // A core.ui reload replaces handles, so resolve the current one by id.
    ctx.setInterval(() => {
      grid.modules.get('core.ui')?.api?.getWidget(ID)
        ?.setSubtitle(new Date().toLocaleTimeString());
    }, 1000);
  }
};
```

Builders receive the instance `params` and must return fresh DOM each time.
Returning `null` or `false` declines creation. Strings passed as `content`
are rendered as text; create DOM nodes for structured markup.

The public `core.ui.api` methods are:

```javascript
registerWidgetKind(kind, builder, options) // disposer, or null on conflict
unregisterWidgetKind(kind)
createWidget({ id, kind, params, ...overrides })
getWidget(id)                            // live handle or null
listWidgets()                            // serializable summaries
removeWidget(id)
setWidgetVisible(id, visible)
toggleWidget(id)
setWidgetPlacement(id, placement, order)
resetWidgetLayout()                      // { restored, skipped, failed } id lists
setWidgetPosition(id, x, y)
setWidgetMovementLocked(id, locked)
groupWidgets(sourceId, targetId)
setWidgetGroupPopoutDirection(id, direction) // auto|left|right|up|down
ungroupWidget(id)
```

Creating an existing `id` returns its current handle. Registered kinds are
singletons by default, so omitting `id` uses the kind as the instance id.

## Kind options

`registerWidgetKind()` accepts:

| Option | Default | Purpose |
|---|---:|---|
| `owner` | `null` | Owning module id; external modules should pass `grid.moduleId`. |
| `replace` | `false` | Allow replacing a kind registered by another owner. |
| `label` | `null` | User-facing name and default title. |
| `description` | `''` | Description shown in Cyberdeck → Settings → Widgets. |
| `defaultPlacement` | `top-right` | Initial placement for new users. |
| `defaultVisible` | `true` | Initial visibility. |
| `defaultCollapsed` | `false` | Initial collapsed state. |
| `configurable` | `true` | Include the instance in Cyberdeck → Settings → Widgets. |
| `singleton` | `true` | Use the kind as the default instance id. |

A builder or `createWidget()` override may supply:

- Content: `title`, `subtitle`, `status`, `icon`, `content`, `actions`.
- Layout: `placement`, `order`, `width`, `maxWidth`, `className`.
- Corner controls: `cornerSnapping` plus an optional initial `cornerSlot`.
- Circular grouping: `groupable` (on by default for bare corner-snapping
  widgets), an optional initial `groupLeadId`, and an optional
  `groupPopoutDirection` (`auto` by default).
- Behavior: `visible`, `collapsed`, `collapsible`, `dismissible`,
  `draggable`, `movementLocked`, `interactive`, `configurable`, `singleton`.
- Accessibility: `role`, `ariaLabel`.
- Callbacks: `onCreate(handle)`, `onDestroy(handle)`,
  `onVisibilityChange(visible, handle)`, and
  `onCollapseChange(collapsed, handle)`.

`status` may be text or `{ text, tone }`. Supported tones are `neutral`,
`success`, `warning`, `danger`, and `info`. Each action accepts `id`, `label`,
`title`, `variant`, `enabled`, and `onClick(event, handle)`; `primary` is the
built-in emphasized variant.

## Handle

`createWidget()` returns a handle with stable identity and current state:
`id`, `kind`, `params`, `owner`, `placement`, `order`, `visible`, `collapsed`,
`x`, `y`, `cornerSlot`, `groupLeadId`, `groupPopoutDirection`,
`movementLocked`, and the shell nodes `el`, `header`, and `body`.

Use its methods to update the managed shell:

```javascript
handle.show();
handle.hide();
handle.toggle();
handle.expand();
handle.collapse();
handle.setVisible(true);
handle.setCollapsed(false);
handle.setPlacement('bottom-left', 10);
handle.setPosition(80, 120);
handle.setCornerSlot({ corner: 'bottom-right', axis: 'vertical', index: 1 });
handle.snapToCorner({ distance: 80 });
handle.setGroup('com.example.clock:launcher');
handle.leaveGroup();
handle.setGroupPopoutDirection('left');
handle.setMovementLocked(true);
handle.setTitle('Clock');
handle.setSubtitle('12:30 PM');
handle.setStatus('Offline', 'danger');
handle.setContent(freshDomNode);
handle.setActionEnabled('refresh', false);
handle.update({ visible: true, placement: 'top-center' });
handle.destroy();
```

The dismiss button hides an instance; it does not destroy it or discard its
layout. Collapse, visibility, placement, and order changes emit
`widget:collapse-changed`, `widget:visibility-changed`, and
`widget:placement-changed`. Free movement and movement locking emit
`widget:position-changed` and `widget:movement-lock-changed`. Corner docking
emits `widget:corner-slot-changed`. Creation and removal emit
`widget:created` and `widget:removed`. Group membership emits
`widget:group-changed`; its pop-out preference emits
`widget:group-popout-direction-changed`.

## Placements and persistence

The six supported placements are:

- `top-left`, `top-center`, `top-right`
- `bottom-left`, `bottom-center`, `bottom-right`

Each placement is a managed flex region. Widgets stack by `order`; bottom
regions grow upward. Do not give widget content its own fixed or absolute
screen coordinates.

Dragging a widget header moves it out of its placement region and stores a
free `x`/`y` position. The manager clamps free positions to the viewport,
including after a resize. Selecting a placement in Cyberdeck → Settings →
Widgets, or calling
`setPlacement()`, docks the widget back into that region and clears its free
coordinates. Buttons and form controls in the header do not start a drag.

Small circular controls may opt into corner snapping with
`cornerSnapping: { size, gap, edge, snapDistance }`. The four corners each
provide a base slot plus horizontal and vertical slots that grow inward.
`cornerSlot` is `{ corner, axis, index }`, where the corner is `top-left`,
`top-right`, `bottom-left`, or `bottom-right`, and the axis is `horizontal` or
`vertical`. This allows controls to form a row, column, or L around a corner.
Occupied slots are skipped. Dragging away clears the slot; dropping back
within the snap distance selects the nearest open slot. Corner slots are
recomputed on viewport resize.

Grid's Chat, push-to-talk, Flatland, mobile-keyboard, WebXR, and Feedback
launchers use this shared circular-control behavior. Their visibility and
positions are managed in the same place as every other widget rather than by
feature-specific screen coordinates.

A launcher stays on screen while the window it opens is open. Only the user
turns a widget off; one that removes itself as soon as it works leaves a hole in
its corner row and drops any group it leads, and it takes away the control that
closes the window again or restores a minimized one. A launcher is a toggle, the
same as the key that opens the same window: the second click closes what the
first one opened. The chat launcher retitles itself for each of those states —
"Open chat", "Close chat", "Show chat" while chat is minimized, or "Bring chat
back to the desktop" while it is placed in the world — so the tooltip names what
a click will do. Closing means the desktop copy only; a window placed into the
world is retracted rather than deleted.

The circular-control layer draws below desktop windows, so an overlapping 2D
window reads as one uninterrupted surface instead of having launchers punched
over its content. Panel-style widgets remain in their separate above-window
layer, where an overlap does not hide or disable them. Chat still measures
visible widgets across both layers before it places a new window and opens above
them, or beside them when there is no headroom, keeping both the launcher rail
and the new window controls separately reachable. Measure the rendered widgets
rather than reading saved placements: a hidden, collapsed, or grouped-away
widget measures zero and is in nobody's way. Only the placement of a new window
is chosen this way — a window the user has moved keeps its own coordinates.

A `cornerSlot` default is right for a control that ships visible, because the
slot it names is the slot it keeps. It is the wrong default for a control that
ships hidden: a slot is reserved by every instance that holds it, on screen or
not, so a family of mostly-hidden launchers would leave the ones the user turns
on separated by the gaps of the ones they did not. Give those a
`defaultPlacement` region instead, where only visible widgets take up room, and
keep `cornerSnapping` so any of them still docks into the corner model once
dragged.

Defaults must not collide. Every circle that ships visible with a slot claims
one index across the whole application — Chat, push-to-talk, Flatland,
Feedback, and each window launcher — so a new one has to take a free index
rather than a plausible-looking one. A default that lands on a taken slot is
not an error; `create()` walks outward to the next open index, which quietly
moves a control somewhere nobody chose. The full list of shipped slots is in
[Window launchers](#window-launchers) below.

A widget that ships as part of a group names `groupLeadId` instead of a slot.
The two are exclusive: a member's own slot is honoured first and immediately
takes it back out of the group. Members are positioned by their lead, so they
reserve nothing.

Open a circle group, then drag one of its expanded members along the pop-out
lane to reorder it. The other members reflow as the dragged button crosses
their slots, and the resulting order is saved with the profile. Dragging the
button away from that lane keeps the existing behavior and removes it from the
group. The button shown while the group is closed remains its anchored lead.
Committing a changed sequence emits `widget:group-order-changed` with the
group's lead id and its newly ordered member ids.

## Window launchers

`WindowLauncherWidgets` (`src/modules/core/ui/WindowLauncherWidgets.js`) is a
round button for each of Grid's windows — Cyberdeck, Objects, Inventory,
Network, Space Map, Web Browser, Help, Party, Friends, Console — plus one for
Screen Share. All eleven ship visible, docked, and partly grouped, and any of
them can be hidden from its right-click menu or from Cyberdeck → Settings →
Widgets and turned back on there.

This is the arrangement they and the other circular controls start in:

| Slot | Control |
| --- | --- |
| bottom-right, base | Chat |
| bottom-right, vertical 1 | Push-to-talk |
| bottom-right, vertical 2 | Inventory — leads Objects |
| bottom-right, vertical 3 | Flatland — leads WebXR |
| bottom-right, vertical 4 | Feedback |
| bottom-right, horizontal 1 | Friends — leads Party |
| bottom-right, horizontal 2 | Space Map |
| bottom-right, horizontal 3 | Cyberdeck — leads Network and Web Browser |
| top-right, base | Help |
| top-right, vertical 1 | Screen Share |
| bottom-left, base | Console, or the mobile keyboard where that is shown |

Each launcher names its own starting position in `WINDOW_LAUNCHERS`: `slot` for
a corner slot, or `groupUnder` for the launcher it stacks behind. Saved layout
always wins over both, so an existing profile keeps whatever it was left in and
only a screen nobody has arranged gets the table above.

A launcher does not call its window's own toggle. It fires the same input
action the window's keybind fires, through `core.input.api.triggerAction()`,
so the button and the key stay one path and a rebound or cleared key changes
nothing about the button. `hasActionListeners()` answers whether anything would
respond, which is how a launcher whose module is not loaded shows itself as
unavailable rather than looking live and doing nothing. Screen Share is the
exception: it opens a new share rather than toggling one window, so it calls
`core.desktops.api.openShare()` and reports a refusal as a notification.

Adding a window is one entry in `WINDOW_LAUNCHERS` — a key, label, icon token,
the input action it fires, and either the free corner slot it starts in or the
launcher it starts grouped under.

## Circular widget groups

Bare widgets with `cornerSnapping` participate in launcher grouping by
default. Dragging one launcher directly on top of another makes the drop target
the group lead. The lead's original button and icon remain the primary control;
a stacked-disc cue shows that more controls are behind it.

Hovering or focusing the lead expands its live member widgets. In **Auto**, a
group in the true corner slot keeps the established inward vertical fan. A
group farther along a vertical edge stack opens horizontally toward the
center; one farther along a horizontal edge row opens vertically toward the
center. Free groups open away from their nearest viewport edge. If another
launcher occupies the chosen expansion lane, it and the launchers beyond it
shift temporarily while the group is open instead of overlapping the revealed
buttons; saved positions do not change.

Right-click any widget in a group and use **Preferred pop-out** to choose
**Auto**, **Left**, **Right**, **Up**, or **Down**. A preferred direction is
used when it fits; the automatic alternatives remain a viewport-safety
fallback. Moving the lead moves the whole group. Dragging an expanded member
away removes only that member. Right-click a member and choose **Remove from
widget group**, or right-click the lead and choose **Ungroup widgets**, for an
explicit non-drag path.

Custom circular controls that arbitrate click or hold versus drag should finish
a real drag with `handle.snapToCorner({ grouping: true })`. Ordinary
programmatic snapping leaves grouping off, so asking for an occupied corner
slot still finds the next open slot. Set `groupable: false` on a bare corner
control whose interaction or shape should never join a launcher group.

Right-clicking any draggable widget opens its movement menu. Movement locking
only blocks user dragging; manager APIs may still reposition or dock a locked
widget. Set `draggable: false` for a widget that should never expose movement
controls.

The manager stores `visible`, `collapsed`, `placement`, `order`, free `x`/`y`
coordinates, corner slots, group lead ids, group pop-out preferences, and
movement lock state by stable instance id in profile-namespaced local storage
under `widgetLayout:v1`.
Saved state wins over kind defaults and creation overrides. Removing an
instance leaves this preference intact so recreating the same id restores its
layout. Configurable live widgets appear automatically in
Cyberdeck → Settings → Widgets, in two lists: **Circle Buttons**, where each
group lead is followed by the buttons stacked behind it, and **Panels** for
everything with its own title bar. `listWidgets()` reports `circular` and
`groupLeadId` so a pane can rebuild that shape without reaching into the
manager.

`resetWidgetLayout()` — Settings → Widgets → **Reset to Defaults** — discards
the saved layout and comes back up on the shipped defaults. Because defaults
are only ever resolved in `create()` against an empty saved layout, this
destroys and rebuilds each instance in creation order rather than patching it.

It returns, and emits as `widget:layout-reset`, three id lists, because a reset
does not reach every widget the same way:

| List | What happened | Where it is |
| --- | --- | --- |
| `restored` | Rebuilt against its kind's defaults. | Its default slot or group. |
| `skipped` | Created inline, so no descriptor to rebuild from. | Still on screen, unmoved — and its saved entry is written back rather than cleared with the rest, so a restart does not move it either. |
| `failed` | Its builder declined or threw on the way back up. | Off screen; the descriptor is queued in `pendingWidgets`, so the owner's next `registerKind` brings it back. |

Report the last two apart. They look different on screen — one is still sitting
there, the other is gone — and a flat "reset" over a screen that visibly did
not fully move claims more than happened.

The Cyberdeck listens for the event to re-render the pane: visibility,
grouping, and placement all move at once, so the in-place checkbox sync is not
enough.

## Ownership and hot reload

- Pass `{ owner: grid.moduleId }` when registering a kind. Kind ids owned by
  another module are refused unless `replace: true` is explicit.
- Keep the unregister function with `ctx.use()`. `WidgetManager` also purges
  every kind owned by a module when that module unloads.
- Builders must return fresh DOM and tolerate being called again. Keep
  `params` serializable so an instance can be reconstructed.
- Do not cache `core.ui`, `WidgetManager`, or a widget handle for later use.
  A `core.ui` reload creates a fresh manager and fresh DOM. Resolve the module
  and handle live with `grid.modules.get('core.ui')?.api?.getWidget(id)`.
- During a `core.ui` reload, foreign kind builders and kind-backed instance
  descriptors are carried forward. Core UI kinds re-register fresh builders,
  then every instance is rebuilt under the new UI root. Persisted layout is
  authoritative over the captured descriptor.
- A real owner-module unload destroys its live instances and removes callable
  builders. A later reinstall may still reuse the user's saved layout.
- A component that replaces its own instance against a fresh builder must call
  `removeWidget(id, { preserveGroups: true })`. A plain removal treats the
  widget as gone: if it is currently leading a launcher group, its members are
  ungrouped *and persisted that way*, so the rebuild would permanently dissolve
  a group the user built. Only a genuine removal should detach, which is why
  that stays the default.
