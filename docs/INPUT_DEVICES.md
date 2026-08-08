# Input Devices

This document describes the input-device runtime implemented by `core.input`.
It covers browser gamepads, simultaneous devices, persistent mappings, and the
adapter boundary for other peripherals.

## Current behavior

`core.input` polls the browser Gamepad API once per Grid update. A gamepad may
not become visible to the page until the user presses a button or moves a
control; after that, it appears in **Cyberdeck → Settings → Hardware →
Controllers & Input Devices**.

Every connected instance has its own runtime identity and owns its own input
claims. If two controllers hold `forward`, disconnecting either one leaves the
other controller's claim active. Keyboard and touch claims compose with device
claims through the same `InputController` rather than through parallel movement
systems.

The browser's `standard` gamepad layout has these defaults:

| Control | Grid target |
|---|---|
| Left stick | Move left/right and forward/back |
| Right stick | Look left/right and up/down |
| Bottom/right face buttons | Up/jump and down |
| Left/right bumpers | Rotate left/right |
| View/Select | Open Cyberdeck |
| Menu/Start | Open profile menu |
| Left stick press | Sprint |
| D-pad | Forward/back/left/right |

Unknown/raw gamepad layouts start unmapped. Grid does not guess a physical
control's meaning when the browser cannot identify its layout.

Mappings are profile-local. Buttons can target any action registered with
`core.input`; axes can target `move-x`, `move-y`, `look-x`, or `look-y`, with
an inversion and deadzone. A mapping is keyed to a device profile, so matching
controllers use the same layout while every connected instance remains an
independent input source. The Hardware pane can edit or reset the mapping.

## Public `core.input` device API

Read connected devices and their normalized state through the live module:

```js
const input = grid.modules.get('core.input')?.api;

input.getDeviceSupport();             // { gamepad, adapters }
input.getDevices();                   // serializable descriptors
input.getDeviceState('gamepad:0');    // serializable axes/buttons snapshot
input.getDeviceMapping('gamepad:0');  // { key, customized, mapping }
input.setDeviceMapping('gamepad:0', mapping);
input.resetDeviceMapping('gamepad:0');
```

`getDevices()` never returns the browser's raw `Gamepad`, HID device, serial
port, MIDI access object, or native handle. Descriptors contain strings,
control labels, counts, and local mapping metadata. State contains axes in
`[-1, 1]` and buttons shaped as `{ value, pressed, touched }`.

Device observers receive `connected`, `disconnected`, `mapping-changed`, and
`input` events. The returned disposer is hot-reload-aware and can be adopted by
the module context:

```js
const stop = input.onDeviceEvent((event) => {
  if (event.type === 'input') {
    console.log(event.device.id, event.changes);
  }
}, { owner: grid.moduleId });
ctx.use(stop);
```

The module bus also emits the lower-frequency lifecycle events
`input-device:connected`, `input-device:disconnected`, and
`input-device:mapping-changed`. Per-control input changes stay on the explicit
device observer rather than flooding the global bus.

## Adapters for other peripherals

Gamepad is the only built-in hardware provider. WebHID, WebMIDI, Web Serial,
native bridges, accessibility switches, and device-specific protocols need
their own consent and decoding logic. A module owns that work and registers the
result as normalized buttons and axes:

```js
const input = grid.modules.get('core.input')?.api;
const device = ctx.use(input.registerDevice({
  id: 'pedal-board-1',
  name: 'Pedal Board',
  type: 'hid',
  axes: ['Throttle'],
  buttons: ['Mode'],
  // Optional. Without this, non-standard controls begin unmapped.
  defaultMapping: {
    axes: [{ target: 'move-y', invert: false, deadzone: 0.1 }],
    buttons: ['sprint']
  }
}, { owner: grid.moduleId }));

device.update({
  timestamp: performance.now(),
  axes: [0.72],
  buttons: [{ value: 1, pressed: true, touched: false }]
});
```

The descriptor must declare its controls before updates begin. Grid bounds the
registry to 64 devices, 64 axes and 64 buttons per device, and the 128 most
recently edited saved mapping profiles. Extra state is ignored. The adapter
should pass a stable `mappingKey` when several runtime instances should share
one profile; otherwise Grid derives one from type, hardware id, layout, and
control counts.

The registration handle exposes `id`, `update(state)`, `getState()`, and
`dispose()`. Its methods resolve the current `core.input` instance, so the
handle remains valid after `core.input` reloads. Owner-tagged registrations and
observers are purged when their module unloads.

## Lifecycle and limits

- `core.input` carries mappings, action listeners, device observers, adapter
  registrations, normalized device state, and registration tokens across its
  own hot reload.
- A reload restores held movement state without replaying a button edge. A
  listener-driven hold or toggle must return to neutral before it can fire
  again, matching a keyboard key held across the reload.
- Disconnect and real unload release every action and analog claim owned by the
  affected device.
- Axis deadzones are applied per device before multiple analog sources are
  summed and clamped to the unit disc.
- Right-stick look is frame-rate independent and feeds the same delta path as
  mouse and touch look.
- The current adapter contract is input-only. Device output such as LEDs,
  force feedback, and protocol-specific haptics is not exposed yet.
- Core does not request WebHID, WebMIDI, Web Serial, or native permissions.
  Consent remains with the adapter that knows why it needs the device.
