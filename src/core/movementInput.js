// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const finite = (value) => Number.isFinite(value) ? value : 0;

// Compose analog, keyboard, and vertical movement before it is projected into
// camera space. Horizontal input is capped independently so a partial stick
// remains a throttle, then vertical flight is added and the final 3D vector is
// capped without shrinking a full vertical command down to the stick's size.
export function composeMovementInput({
    moveAxis = null,
    keyboardAxis = null,
    keys = {},
    allowVertical = false,
    allowDown = true
} = {}) {
    const analogX = finite(moveAxis?.x);
    const analogY = finite(moveAxis?.y);
    const analogActive = analogX !== 0 || analogY !== 0;

    let x;
    let y;
    if (keyboardAxis) {
        x = analogX + finite(keyboardAxis.x);
        y = analogY + finite(keyboardAxis.y);
    } else if (analogActive) {
        // Compatibility with an input provider that exposes an analog axis but
        // not a keyboard-only one: its movement booleans may be derived from
        // that same stick, so adding them would quantize the axis again.
        x = analogX;
        y = analogY;
    } else {
        x = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
        y = (keys.forward ? 1 : 0) - (keys.backward ? 1 : 0);
    }

    const horizontalLength = Math.hypot(x, y);
    if (horizontalLength > 1) {
        x /= horizontalLength;
        y /= horizontalLength;
    }

    let vertical = 0;
    if (allowVertical) {
        vertical = (keys.up ? 1 : 0) - (allowDown && keys.down ? 1 : 0);
    }

    const totalLength = Math.hypot(x, y, vertical);
    if (totalLength > 1) {
        x /= totalLength;
        y /= totalLength;
        vertical /= totalLength;
    }

    return { x, y, vertical };
}

// Project composed movement onto a heading. `forward` is the horizontal unit
// heading ({ x, z }); strafing always stays on the level right vector and the
// explicit vertical command always stays world-up.
//
// Camera-directed flight tilts only the forward/backward component by the
// view pitch, so looking up and pressing forward climbs toward the point in
// view and backward reverses it. The level heading is kept separately because
// the yaw basis stays stable near the pitch clamp, where the camera's own
// horizontal projection shrinks toward zero. A pitched forward vector is not
// orthogonal to world-up, so combining it with ascend/descend could exceed
// the requested throttle; the result is capped to the composed input's own
// magnitude, so no combination flies faster than the same input when level.
export function projectMovementInput({
    movement = null,
    forward = null,
    pitch = 0,
    cameraDirected = false
} = {}) {
    const x = finite(movement?.x);
    const y = finite(movement?.y);
    const vertical = finite(movement?.vertical);
    let fx = finite(forward?.x);
    let fz = finite(forward?.z);
    const headingLength = Math.hypot(fx, fz);
    if (headingLength > 0) {
        fx /= headingLength;
        fz /= headingLength;
    } else {
        fx = 0;
        fz = -1;
    }
    const tilt = cameraDirected ? Math.max(-Math.PI / 2, Math.min(Math.PI / 2, finite(pitch))) : 0;
    const cos = Math.cos(tilt);
    const sin = Math.sin(tilt);

    // right = forward x up, on the level plane.
    const result = {
        x: fx * cos * y - fz * x,
        y: sin * y + vertical,
        z: fz * cos * y + fx * x
    };

    const throttle = Math.hypot(x, y, vertical);
    const length = Math.hypot(result.x, result.y, result.z);
    if (length > throttle && length > 0) {
        const scale = throttle / length;
        result.x *= scale;
        result.y *= scale;
        result.z *= scale;
    }
    return result;
}
