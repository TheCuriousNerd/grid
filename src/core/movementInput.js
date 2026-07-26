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
