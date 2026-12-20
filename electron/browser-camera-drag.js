// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Only physical right-button drags leave the guest. Page coordinates and
// ordinary pointer motion never cross into Grid's renderer.
export function createBrowserCameraDrag({ send, showMenu = () => {}, enabled = () => true }) {
    let held = false;
    let moved = false;
    let dx = 0;
    let dy = 0;
    let travel = 0;
    let pendingMenu = null;
    let previousPoint = null;
    let suppressReleasedMenu = false;
    const screenPoint = (input) => Number.isFinite(input.globalX) && Number.isFinite(input.globalY)
        ? { x: input.globalX, y: input.globalY } : null;

    const reset = () => {
        held = moved = false;
        dx = dy = travel = 0;
        pendingMenu = null;
        previousPoint = null;
        suppressReleasedMenu = false;
    };
    const cancel = () => {
        if (held && moved) send({ type: 'end', movementX: 0, movementY: 0 });
        reset();
    };
    return {
        cancel,
        crossSurface() {
            // World input between guests may already have applied that travel.
            previousPoint = null;
        },
        mouse(event, input) {
            if (!enabled()) { cancel(); return; }
            if (input.type === 'mouseDown' && input.button === 'right') {
                reset();
                held = true;
                previousPoint = screenPoint(input);
            } else if (input.type === 'mouseMove') {
                // Electron's observed native payload uses `button`, and omits
                // modifiers entirely. Accept modifiers for injected input too.
                const rightHeld = input.button === 'right'
                    || input.modifiers?.includes('rightButtonDown');
                if (!rightHeld) {
                    cancel();
                    return;
                }
                if (!held) reset();
                // A drag may have begun on the world canvas and crossed into
                // this guest before pointer lock was granted.
                held = true;
                const point = screenPoint(input);
                // Screen coordinates survive CSS3D movement of the guest;
                // guest-local x/y would feed camera movement back into itself.
                // CDP input can report zero movement deltas even while moving.
                const screenX = point && previousPoint ? point.x - previousPoint.x : 0;
                const screenY = point && previousPoint ? point.y - previousPoint.y : 0;
                const useScreen = screenX !== 0 || screenY !== 0;
                const x = useScreen ? screenX : Number.isFinite(input.movementX) ? input.movementX : 0;
                const y = useScreen ? screenY : Number.isFinite(input.movementY) ? input.movementY : 0;
                previousPoint = point;
                if (x === 0 && y === 0) return;
                dx += x; dy += y;
                travel += Math.hypot(x, y);
                if (!moved && travel <= 5) return;
                const type = moved ? 'move' : 'start';
                moved = true;
                pendingMenu = null;
                event.preventDefault();
                send({ type, movementX: dx, movementY: dy });
                dx = dy = 0;
            } else if (input.type === 'mouseUp' && input.button === 'right') {
                const dragged = moved;
                const menu = pendingMenu;
                reset();
                if (dragged) {
                    event.preventDefault();
                    send({ type: 'end', movementX: 0, movementY: 0 });
                    // Some platforms request this gesture's menu after mouseup.
                    // Keep a single pending mouse-menu suppression, not drag state.
                    suppressReleasedMenu = true;
                } else if (menu) {
                    menu.show(menu.params);
                }
            } else if (input.type === 'contextMenu' && moved) {
                event.preventDefault();
            }
        },
        menu(params, show = showMenu) {
            if (!enabled()) { cancel(); show(params); return; }
            // Touch, pen and keyboard menus belong to their own gestures, even
            // when no idle mousemove followed the completed right-button drag.
            const source = params.menuSourceType;
            if (source && source !== 'mouse' && source !== 'none') {
                if (!held) suppressReleasedMenu = false;
                show(params);
                return;
            }
            if (moved || suppressReleasedMenu) {
                suppressReleasedMenu = false;
                return;
            }
            // macOS requests the menu on press; other platforms do so on
            // release. Wait for release on either platform before opening it.
            if (held) pendingMenu = { params, show };
            else show(params);
        }
    };
}

// A window has one physical mouse gesture, even when its samples arrive from
// several guest processes. Keep its start surface as the IPC identity so every
// move and the final release reach the same preload gesture.
export function createBrowserCameraDragRouter({ send, enabled = () => true }) {
    let currentSurface = null;
    let originSurface = null;
    const drag = createBrowserCameraDrag({
        enabled: () => enabled(currentSurface),
        send: (gesture) => {
            if (gesture.type === 'start') originSurface = currentSurface;
            if (originSurface) send(originSurface, gesture);
            if (gesture.type === 'end') originSurface = null;
        }
    });
    return {
        reset() {
            drag.cancel();
            currentSurface = originSurface = null;
        },
        hostMouse(input) {
            // The renderer already consumes host movement. Break the guest's
            // coordinate segment even when the pointer returns to the same guest.
            drag.crossSurface();
            const released = input.type === 'mouseUp' && input.button === 'right';
            const idle = input.type === 'mouseMove' && input.button !== 'right'
                && !input.modifiers?.includes('rightButtonDown');
            if (released || idle) drag.cancel();
            currentSurface = null;
        },
        mouse(surface, event, input) {
            if (surface !== currentSurface) drag.crossSurface();
            currentSurface = surface;
            drag.mouse(event, input);
        },
        menu(params, show) { drag.menu(params, show); },
        cancel(surface) {
            // Closing a guest the pointer has left must not cancel the drag
            // currently being sampled in another guest.
            if (surface !== currentSurface) return;
            drag.cancel();
            currentSurface = null;
        }
    };
}
