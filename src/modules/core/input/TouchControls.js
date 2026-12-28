// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Touch driving for Grid: a thumb joystick for movement, a drag area for
// camera look, and the screen edges for altitude.
//
// Everything here feeds the existing InputController surface rather than
// growing a parallel one — the joystick writes moveAxis and the movement
// booleans, look accumulates into the same mouseDelta a mouse would, and the
// edges hold the same up/down actions Space and Z hold. The scene therefore
// needs to know almost nothing about touch: only that a throttle can arrive
// with the direction.
//
// Gestures are classified once, at touchstart, from where the finger landed,
// and a touch keeps that role until it lifts. Re-classifying mid-drag would
// turn a joystick push that wanders into the look zone into a camera spin.

// Distance in px from a screen edge that counts as the altitude strip. Narrow
// enough that the joystick still has the whole lower-left corner to live in.
const EDGE_STRIP_PX = 32;
// Full joystick deflection. Roughly a thumb's comfortable reach from where it
// first lands, not a fixed widget size — the stick is placed under the thumb.
const STICK_RADIUS_PX = 64;
// Deflection past which movement counts as a sprint, as a fraction of radius.
const SPRINT_AT = 0.85;
// Vertical travel before an edge drag starts changing altitude, so resting a
// hand on the bezel does not launch the player.
const LIFT_DEADZONE_PX = 16;
// A short, still touch is an ordinary world click rather than navigation.
// Keep the slop close to the joystick deadzone so natural finger jitter does
// not eat object selection, while an intentional drag never clicks on release.
export const TAP_SLOP_PX = 10;
const TAP_MAX_MS = 500;
const DOUBLE_TAP_SLOP_PX = 24;
const DOUBLE_TAP_MAX_MS = 500;
// A touch that stays put this long is a deliberate press, not a slow tap. It
// replays the desktop right-click contract, which is how touch reaches the
// world context menus. Long enough that a hesitant tap or a thumb settling
// onto the joystick does not open a menu; short enough to not feel stuck.
export const LONG_PRESS_MS = 550;
// Finger spacing below which a pinch ratio is too noisy to zoom by.
const PINCH_MIN_PX = 12;
// One natural-log spacing step maps to the existing mouse-wheel distance scale.
const PINCH_WHEEL_SCALE = 1000;

// Which control a touch drives, decided from its starting point.
export function classifyTouchZone(x, y, width, height, edgeStrip = EDGE_STRIP_PX) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (y < 0 || y > height) return null;
    // Edges win over the halves below: the left strip overlaps the joystick
    // half, and a deliberate bezel touch should mean altitude, not movement.
    if (x <= edgeStrip || x >= width - edgeStrip) return 'lift';
    return x < width / 2 ? 'move' : 'look';
}

// Joystick vector from its origin to the current thumb position. Screen y grows
// downward and forward is up, so y is inverted here rather than at every use.
export function computeStickAxis(originX, originY, x, y, radius = STICK_RADIUS_PX) {
    const dx = x - originX;
    const dy = y - originY;
    const distance = Math.hypot(dx, dy);
    if (distance === 0) return { x: 0, y: 0, deflection: 0 };
    const clamped = Math.min(distance, radius);
    const scale = clamped / radius / distance;
    return { x: dx * scale, y: -dy * scale, deflection: clamped / radius };
}

// Whether touch controls belong on this device. 'auto' asks the browser rather
// than sniffing the user agent: a coarse primary pointer plus real touch points
// is the combination that means "fingers", and it correctly excludes a laptop
// with a touchscreen it is not being driven by.
export function shouldEnableTouchControls(setting = 'auto', view = globalThis) {
    if (setting === 'on') return true;
    if (setting === 'off') return false;
    const points = Number(view?.navigator?.maxTouchPoints) || 0;
    if (points <= 0) return false;
    return view?.matchMedia?.('(pointer: coarse)')?.matches === true;
}

// The mode pill shares screen space with configurable circular launchers. Move
// it above only the controls crossing its lane, including stacked/open groups.
// Rectangle coordinates are relative to the touch overlay, not the page scroll.
export function computeTouchModeLift({ width, height, buttonWidth, buttonHeight, baseBottom, obstacles = [] }) {
    const gap = 10;
    const left = (width - buttonWidth) / 2;
    const right = left + buttonWidth;
    const blockers = obstacles.filter((rect) => rect &&
        [rect.left, rect.right, rect.top, rect.bottom].every(Number.isFinite) &&
        rect.right > left - gap && rect.left < right + gap && rect.bottom > rect.top);
    let lift = 0;
    for (let pass = 0; pass <= blockers.length; pass++) {
        const bottom = height - baseBottom - lift;
        const top = bottom - buttonHeight;
        const collisions = blockers.filter((rect) => rect.top < bottom + gap && rect.bottom > top - gap);
        if (!collisions.length) break;
        const next = Math.max(...collisions.map((rect) => height - rect.top + gap - baseBottom));
        if (next <= lift) break;
        lift = next;
    }
    // Keep the pill on-screen even if a user fills the center lane with controls.
    return Math.min(lift, Math.max(0, height - baseBottom - buttonHeight - gap));
}

export class TouchControls {
    constructor(controller, {
        documentRef = globalThis.document,
        view = globalThis,
        lookSensitivity = 1,
        resolveCanvas = null,
        resolveCanvasMode = null,
        resolveStrokeTool = null,
        resolveObjectDrag = null,
        resolveHandleDrag = null,
        now = () => globalThis.performance?.now?.() ?? Date.now(),
        createMouseEvent = null,
        createWheelEvent = null,
        setTimeoutFn = (...args) => globalThis.setTimeout?.(...args),
        clearTimeoutFn = (...args) => globalThis.clearTimeout?.(...args)
    } = {}) {
        this.controller = controller;
        this.document = documentRef;
        this.view = view;
        this.lookSensitivity = lookSensitivity;
        this.now = now;
        // Injected so tests can fire a long press without waiting on a clock.
        this.setTimeoutFn = setTimeoutFn;
        this.clearTimeoutFn = clearTimeoutFn;
        this.createMouseEvent = createMouseEvent || ((type, init) => {
            const MouseEventCtor = this.view?.MouseEvent || globalThis.MouseEvent;
            return MouseEventCtor ? new MouseEventCtor(type, init) : null;
        });
        this.createWheelEvent = createWheelEvent || ((type, init) => {
            const WheelEventCtor = this.view?.WheelEvent || globalThis.WheelEvent;
            return WheelEventCtor ? new WheelEventCtor(type, init) : null;
        });
        // Resolved per touch rather than held: core.input loads before
        // core.scene, so there is no renderer to point at during construction.
        this.resolveCanvas = resolveCanvas;
        // True while the world is a flat canvas (Flatland). There the look
        // zone drags the canvas and two fingers pinch it, because there is no
        // camera to turn. Asked per touch, never cached: the view can change
        // between gestures.
        this.resolveCanvasMode = resolveCanvasMode;
        // The Draw tool, when the UI has one. Looked up when a drag starts.
        this.resolveStrokeTool = resolveStrokeTool;
        this.resolveObjectDrag = resolveObjectDrag;
        // True once a transform handle has taken this press. Handles listen for
        // pointerdown, which arrives before touchstart.
        this.resolveHandleDrag = resolveHandleDrag;
        // Midpoint and spacing of the two pinching fingers at the last sample.
        this.pinch = null;
        this.wheelPinch = null;
        this.enabled = false;

        // Interact mode turns the whole screen into a synthetic mouse: one
        // touch drives mousedown/mousemove/mouseup drags so objects can be
        // grabbed, box-selected, and dropped exactly like the desktop pointer.
        // Navigation gestures are parked while it is on. The mobile
        // counterpart of the desktop free-look toggle, and toggled the same
        // way — double-tap on empty world space — plus the on-screen button.
        this.interactMode = false;

        // touch identifier -> gesture. Tracking by identifier is what lets the
        // joystick and a look drag coexist; indexing into event.touches would
        // swap their roles the moment either finger lifts.
        this.gestures = new Map();
        this.lastTap = null;
        this.lookPending = false;

        this.overlay = null;
        this.stickBase = null;
        this.stickKnob = null;
        this.liftBadge = null;
        this.modeButton = null;
        this.styleTag = null;
        this._modeLift = 0;
        this._modePlacementFrame = null;
        this._circularLayer = null;

        this._onTouchStart = this._handleTouchStart.bind(this);
        this._onTouchMove = this._handleTouchMove.bind(this);
        this._onTouchEnd = this._handleTouchEnd.bind(this);
    }

    get supportsWheelPinch() { return true; }

    enable() {
        if (this.enabled || !this.document) return;
        this.enabled = true;
        this._injectStyles();
        this._buildOverlay();
        this._startModePlacement();

        // Listening on the document rather than the canvas: core.input loads
        // before core.scene, so there is no canvas yet, and the ownership test
        // below is about the event target anyway.
        const options = { passive: false, capture: true };
        this.document.addEventListener('touchstart', this._onTouchStart, options);
        this.document.addEventListener('touchmove', this._onTouchMove, options);
        this.document.addEventListener('touchend', this._onTouchEnd, options);
        this.document.addEventListener('touchcancel', this._onTouchEnd, options);
    }

    disable() {
        if (!this.enabled) return;
        this.enabled = false;
        const options = { capture: true };
        this.document?.removeEventListener('touchstart', this._onTouchStart, options);
        this.document?.removeEventListener('touchmove', this._onTouchMove, options);
        this.document?.removeEventListener('touchend', this._onTouchEnd, options);
        this.document?.removeEventListener('touchcancel', this._onTouchEnd, options);
        this._releaseAll();
        this._stopModePlacement();
        this.overlay?.remove();
        this.styleTag?.remove();
        this.overlay = null;
        this.stickBase = null;
        this.stickKnob = null;
        this.liftBadge = null;
        this.modeButton = null;
        this.styleTag = null;
    }

    dispose() {
        this.disable();
        this.controller = null;
    }

    // A touch belongs to the world only if it landed on the world. Anything
    // over a Grid window, menu, or console is that widget's to handle, and
    // those already work through pointer events.
    //
    // Matching any <canvas> is not good enough: the minimap, the component
    // editor's curve control, and several file previews are canvases inside
    // managed windows, and claiming those would steer the world while the
    // user is dragging a curve. Only the scene renderer's own element counts.
    //
    // No renderer resolved means no world to drive yet, so nothing is claimed.
    _ownsTarget(target) {
        const canvas = this.resolveCanvas?.();
        return !!canvas && target === canvas;
    }

    _handleTouchStart(event) {
        if (!this._ownsTarget(event.target)) {
            // Native double-click counting is target-specific. A tap on a
            // window or menu between two world taps must break the pending
            // canvas sequence rather than opening whatever the second world
            // tap happens to land on.
            this.lastTap = null;
            // This may also be a second finger landing on UI while the first
            // is still a tap-eligible world gesture. The UI touch is not ours
            // to claim, but its arrival still turns the interaction into
            // multi-touch intent; otherwise lifting the first finger would
            // replay an unintended world click behind the UI.
            for (const gesture of this.gestures.values()) {
                this._suppressGesture(gesture);
            }
            return;
        }
        if (this.resolveHandleDrag?.()) {
            // The finger is dragging a transform handle. Steering, looking or
            // opening a menu from the same finger would fight the edit.
            this.lastTap = null;
            for (const gesture of this.gestures.values()) this._suppressGesture(gesture);
            event.preventDefault();
            return;
        }
        const width = this.view?.innerWidth || 0;
        const height = this.view?.innerHeight || 0;
        const canvasMode = this._canvasMode();
        const candidates = [...event.changedTouches]
            .map((touch) => {
                // Interact mode has no zones: every owned touch is the cursor.
                const zone = this.interactMode ? 'cursor' : classifyTouchZone(
                    touch.clientX,
                    touch.clientY,
                    width,
                    height
                );
                // A flat canvas has nothing to look around; that drag moves it.
                return { touch, kind: canvasMode && zone === 'look' ? 'pan' : zone };
            })
            .filter(({ kind }) => !!kind);
        // A second owned finger is navigation/zoom intent even when it lands
        // in a zone already occupied by the first and is therefore ignored as
        // a controller. Invalidate the existing tap before that early skip.
        const multiTouchIntent = this.gestures.size > 0 ||
            candidates.length > 1 ||
            Number(event.touches?.length) > 1;
        if (multiTouchIntent) {
            this.lastTap = null;
            for (const gesture of this.gestures.values()) {
                this._suppressGesture(gesture);
            }
        }

        // Two fingers on a flat canvas are a pinch wherever they landed. A
        // third finger while pinching is ignored rather than given a zone.
        const wheelPinching = !!this.wheelPinch || (this.interactMode
            && (!canvasMode || !!this.resolveObjectDrag?.()) && this._beginWheelPinch(candidates));
        const pinching = wheelPinching || !!this.pinch || (canvasMode && this._beginPinch(candidates));

        for (const { touch, kind } of pinching ? [] : candidates) {
            // MOVE keeps one gesture per navigation zone. INTERACT promotes
            // an eligible world pair above; consumed/ignored fingers never
            // become another cursor in the middle of a gesture.
            if ([...this.gestures.values()].some((g) => g.kind === kind)) continue;

            const gesture = {
                kind,
                startX: touch.clientX,
                startY: touch.clientY,
                startedAt: this.now(),
                tapEligible: !multiTouchIntent,
                // Multi-touch intent also rules out promoting this touch into
                // a synthetic drag later; tapEligible alone cannot carry that,
                // because ordinary drag movement clears it too.
                suppressed: multiTouchIntent,
                dragging: false,
                longPressed: false,
                longPressTimer: null,
                originX: touch.clientX,
                originY: touch.clientY,
                lastX: touch.clientX,
                lastY: touch.clientY
            };
            this.gestures.set(touch.identifier, gesture);
            if (gesture.tapEligible) {
                gesture.longPressTimer = this.setTimeoutFn(
                    () => this._fireLongPress(touch.identifier),
                    LONG_PRESS_MS
                );
            }

            if (kind === 'move') this._showStick(touch.clientX, touch.clientY);
        }

        // Cover two tracked control zones in case a future caller supplies no
        // event.touches list and candidates were classified separately.
        if (this.gestures.size > 1) {
            for (const gesture of this.gestures.values()) this._suppressGesture(gesture);
        }

        if (this.gestures.size > 0) {
            // Mirrors onCanvasMouseDown in core.scene, which blurs before it
            // cancels for exactly this reason: preventDefault suppresses the
            // compatibility mouse events, and with them Chromium's focus
            // transfer. Without this a text field in a managed window keeps
            // focus — and on a phone keeps the on-screen keyboard up, over the
            // joystick — while the player is trying to drive. The mouse path
            // cannot cover this, because a claimed touch never synthesizes the
            // mousedown that would run it.
            this.document?.activeElement?.blur?.();
            event.preventDefault();
        }
    }

    _handleTouchMove(event) {
        let claimed = false;
        let pinchMoved = false;
        let wheelPinchMoved = false;

        for (const touch of event.changedTouches) {
            const gesture = this.gestures.get(touch.identifier);
            if (!gesture) continue;
            claimed = true;
            if (!Number.isFinite(touch.clientX) || !Number.isFinite(touch.clientY)) {
                if (this.wheelPinch?.ids.includes(touch.identifier)) this.wheelPinch.sample = null;
                continue;
            }
            if (this.wheelPinch?.ids.includes(touch.identifier)) wheelPinchMoved = true;
            if (Math.hypot(
                touch.clientX - gesture.startX,
                touch.clientY - gesture.startY
            ) > TAP_SLOP_PX) {
                gesture.tapEligible = false;
                // Real movement means a drag, not a press.
                this._cancelLongPress(gesture);
            }

            // A fired long press consumed this touch: the context menu is up
            // and the finger resting on the glass must not keep steering.
            if (gesture.longPressed || gesture.kind === 'inert') {
                gesture.lastX = touch.clientX;
                gesture.lastY = touch.clientY;
                continue;
            }

            if (gesture.kind === 'move') this._updateStick(gesture, touch);
            else if (gesture.kind === 'look') this._updateLook(gesture, touch);
            else if (gesture.kind === 'pan') this._updatePan(gesture, touch);
            else if (gesture.kind === 'pinch') pinchMoved = true;
            else if (gesture.kind === 'wheel-pinch') { /* spacing is sampled after both fingers */ }
            else if (gesture.kind === 'cursor') this._updateCursor(gesture, touch);
            else if (gesture.kind === 'lift') this._updateLift(gesture, touch);

            gesture.lastX = touch.clientX;
            gesture.lastY = touch.clientY;
        }
        // Once per event, after both fingers have their new positions.
        if (pinchMoved) this._updatePinch();
        if (wheelPinchMoved) this._updateWheelPinch();

        // Only swallow scroll/zoom for touches we are actually driving, so a
        // drag inside a Grid window still scrolls it.
        if (claimed) event.preventDefault();
    }

    _handleTouchEnd(event) {
        let claimed = false;
        if (event.type === 'touchcancel' && this.wheelPinch
            && [...event.changedTouches].some(touch => this.wheelPinch.ids.includes(touch.identifier))) {
            for (const touch of event.changedTouches) {
                const gesture = this.gestures.get(touch.identifier);
                if (gesture && Number.isFinite(touch.clientX) && Number.isFinite(touch.clientY)) {
                    gesture.lastX = touch.clientX;
                    gesture.lastY = touch.clientY;
                }
            }
            this._endWheelPinch(null, { cancelled: true });
        }
        for (const touch of event.changedTouches) {
            const gesture = this.gestures.get(touch.identifier);
            if (!gesture) continue;
            claimed = true;
            if (this.wheelPinch?.ids.includes(touch.identifier)) this._endWheelPinch(touch.identifier);
            this.gestures.delete(touch.identifier);
            this._cancelLongPress(gesture);
            const endedAt = this.now();
            const shouldClick = event.type !== 'touchcancel' &&
                gesture.tapEligible &&
                endedAt - gesture.startedAt <= TAP_MAX_MS;

            if (gesture.kind === 'move') {
                this.controller?.setMoveAxis(0, 0);
                this.controller?.setActionState('sprint', false);
                this._hideStick();
            } else if (gesture.kind === 'lift') {
                this.controller?.setActionState('up', false);
                this.controller?.setActionState('down', false);
                this._hideLift();
            } else if (gesture.kind === 'pinch') {
                this._endPinch();
            } else if (gesture.kind === 'cursor' && gesture.stroke) {
                // Lifting the finger commits the stroke; a cancelled touch
                // discards it, as a cancelled pointer does on desktop.
                gesture.stroke.end?.(touch.clientX, touch.clientY, {
                    cancelled: event.type === 'touchcancel'
                });
                this.lastTap = null;
                continue;
            } else if (gesture.kind === 'cursor' && gesture.dragging) {
                // The desktop drag contract ends in mouseup and then a click
                // on the same element, which the drag state machines expect
                // and swallow. touchcancel gets the same closure: leaving a
                // drag without its mouseup would strand the carried object on
                // the cursor until some later unrelated press.
                this._dispatchCursorEvent('mouseup', touch.clientX, touch.clientY, {
                    button: 0,
                    buttons: 0
                });
                this._dispatchCursorEvent('click', touch.clientX, touch.clientY, {
                    button: 0,
                    buttons: 0
                });
                this.lastTap = null;
                continue;
            }

            if (shouldClick) this._dispatchTap(touch, endedAt);
            else this.lastTap = null;
        }
        if (claimed) event.preventDefault();
    }

    // The scene's established selection/drag contract is mouse-based. A
    // claimed touch suppresses compatibility mouse events, so a true tap
    // replays the same left-button sequence at release. Dispatching through
    // the canvas (rather than calling scene methods) keeps every module-owned
    // mousedown/mouseup/click listener in the normal order.
    _dispatchTap(touch, endedAt) {
        const canvas = this.resolveCanvas?.();
        if (!canvas?.dispatchEvent) return;
        const previous = this.lastTap;
        const isDoubleTap = !!previous &&
            previous.canvas === canvas &&
            endedAt - previous.endedAt <= DOUBLE_TAP_MAX_MS &&
            Math.hypot(
                touch.clientX - previous.clientX,
                touch.clientY - previous.clientY
            ) <= DOUBLE_TAP_SLOP_PX;
        const detail = isDoubleTap ? 2 : 1;
        const common = {
            bubbles: true,
            cancelable: true,
            view: this.view,
            button: 0,
            detail,
            clientX: touch.clientX,
            clientY: touch.clientY
        };
        for (const [type, buttons] of [
            ['mousedown', 1],
            ['mouseup', 0],
            ['click', 0]
        ]) {
            const event = this.createMouseEvent?.(type, { ...common, buttons });
            if (event) canvas.dispatchEvent(event);
        }
        if (isDoubleTap) {
            const event = this.createMouseEvent?.('dblclick', {
                ...common,
                buttons: 0
            });
            if (event) canvas.dispatchEvent(event);
            this.lastTap = null;
        } else {
            this.lastTap = {
                canvas,
                endedAt,
                clientX: touch.clientX,
                clientY: touch.clientY
            };
        }
    }

    // Swap between driving the avatar and driving a synthetic mouse cursor.
    // Session state on purpose: navigation is the base posture, exactly like
    // desktop free-look, so a fresh boot always starts in it.
    setInteractMode(enabled) {
        const next = enabled === true;
        if (next === this.interactMode) return;
        // End whatever the old mode was holding first — including an active
        // synthetic drag, which must not survive into the other mode.
        this._releaseAll();
        this.interactMode = next;
        this._paintModeButton();
    }

    // A gesture that can no longer be a tap, a long press, or become a drag —
    // another finger arrived, or UI was touched mid-sequence. Already-running
    // drags keep running: a second knuckle brushing the glass must not drop
    // the object being carried.
    _suppressGesture(gesture) {
        gesture.tapEligible = false;
        if (!gesture.dragging) gesture.suppressed = true;
        this._cancelLongPress(gesture);
    }

    _cancelLongPress(gesture) {
        if (gesture.longPressTimer === null || gesture.longPressTimer === undefined) return;
        this.clearTimeoutFn(gesture.longPressTimer);
        gesture.longPressTimer = null;
    }

    _fireLongPress(identifier) {
        const gesture = this.gestures.get(identifier);
        if (!gesture || !gesture.tapEligible || gesture.longPressed) return;
        gesture.longPressed = true;
        gesture.tapEligible = false;
        gesture.longPressTimer = null;
        gesture.suppressed = true;
        // The still finger may be parked on the joystick or an edge strip.
        // Release those holds before the menu opens over them.
        this._releaseGestureControls(gesture);
        this.lastTap = null;
        this._dispatchRightClick(gesture.lastX, gesture.lastY);
        // A menu appearing under a finger that never moved needs an
        // acknowledgment the eyes may miss. No-op where unsupported.
        this.view?.navigator?.vibrate?.(20);
    }

    _releaseGestureControls(gesture) {
        if (gesture.kind === 'move') {
            this.controller?.setMoveAxis(0, 0);
            this.controller?.setActionState('sprint', false);
            this._hideStick();
        } else if (gesture.kind === 'lift') {
            this.controller?.setActionState('up', false);
            this.controller?.setActionState('down', false);
            this._hideLift();
        }
    }

    // The desktop world menus open on a right mousedown/mouseup pair whose
    // pointer never traveled, dispatched on the canvas; contextmenu follows
    // for anyone observing the native sequence. Replaying exactly that keeps
    // the scene's raycast, the entity/world menu split, and every listener
    // order identical to a physical right click.
    _dispatchRightClick(x, y) {
        const canvas = this.resolveCanvas?.();
        if (!canvas?.dispatchEvent) return;
        const common = {
            bubbles: true,
            cancelable: true,
            view: this.view,
            detail: 1,
            clientX: x,
            clientY: y,
            button: 2
        };
        for (const [type, buttons] of [
            ['mousedown', 2],
            ['mouseup', 0],
            ['contextmenu', 0]
        ]) {
            const event = this.createMouseEvent?.(type, { ...common, buttons });
            if (event) canvas.dispatchEvent(event);
        }
    }

    // Interact mode's finger-as-mouse. The mousedown is deferred until the
    // touch commits to being a drag: a tap keeps the established replay-at-
    // release path, and a long press must not have already pressed a button
    // when the menu opens. When the drag does start, the mousedown lands on
    // the original touch point so it grabs what the finger first covered.
    _updateCursor(gesture, touch) {
        if (!gesture.dragging) {
            if (gesture.suppressed) return;
            const moved = Math.hypot(
                touch.clientX - gesture.startX,
                touch.clientY - gesture.startY
            ) > TAP_SLOP_PX;
            if (!moved) return;
            gesture.dragging = true;
            this.lastTap = null;
            // Draw owns the drag when it is the primary action. It cannot take
            // the synthetic mouse route: that route is the object-editing
            // contract, and Draw deliberately ignores synthetic mouse events.
            const stroke = this.resolveStrokeTool?.() || null;
            if (stroke?.begin?.(gesture.startX, gesture.startY) === true) {
                gesture.stroke = stroke;
            } else {
                this._dispatchCursorEvent('mousedown', gesture.startX, gesture.startY, {
                    button: 0,
                    buttons: 1
                });
            }
        }
        if (gesture.stroke) {
            gesture.stroke.move?.(touch.clientX, touch.clientY);
            return;
        }
        this._dispatchCursorEvent('mousemove', touch.clientX, touch.clientY, {
            button: 0,
            buttons: 1,
            // Some interaction paths read movement deltas rather than client
            // coordinates; give the synthetic stream both.
            movementX: touch.clientX - gesture.lastX,
            movementY: touch.clientY - gesture.lastY
        });
    }

    _dispatchCursorEvent(type, x, y, extra = {}) {
        const canvas = this.resolveCanvas?.();
        if (!canvas?.dispatchEvent) return;
        const event = this.createMouseEvent?.(type, {
            bubbles: true,
            cancelable: true,
            view: this.view,
            detail: 1,
            clientX: x,
            clientY: y,
            ...extra
        });
        if (event) canvas.dispatchEvent(event);
    }

    _updateStick(gesture, touch) {
        // Follow the thumb once it passes full deflection. Without this the
        // stick runs out of travel exactly when the player is trying hardest
        // to keep moving, and holding a direction becomes a wrist exercise.
        const dx = touch.clientX - gesture.originX;
        const dy = touch.clientY - gesture.originY;
        const distance = Math.hypot(dx, dy);
        if (distance > STICK_RADIUS_PX) {
            const pull = (distance - STICK_RADIUS_PX) / distance;
            gesture.originX += dx * pull;
            gesture.originY += dy * pull;
        }

        const axis = computeStickAxis(
            gesture.originX, gesture.originY, touch.clientX, touch.clientY
        );
        this.controller?.setMoveAxis(axis.x, axis.y);
        this.controller?.setActionState('sprint', axis.deflection >= SPRINT_AT);
        this._drawStick(gesture, axis);
    }

    _canvasMode() {
        return this.resolveCanvasMode?.() === true;
    }

    // One finger dragging a flat canvas. Raw pixels, not look sensitivity: the
    // canvas has to stay under the finger.
    _updatePan(gesture, touch) {
        if (!this._canvasMode()) return;
        if (!gesture.panning && Math.hypot(
            touch.clientX - gesture.startX, touch.clientY - gesture.startY
        ) <= TAP_SLOP_PX) return;
        // The first sample past the slop starts from here, so the canvas does
        // not jump by the slop distance.
        if (gesture.panning) {
            this.controller?.addCanvasGesture?.({
                panX: touch.clientX - gesture.lastX,
                panY: touch.clientY - gesture.lastY
            });
        }
        gesture.panning = true;
    }

    // Promote to a two-finger pinch when exactly two fingers are available:
    // one already down plus a new one, or two landing together. A finger that
    // is carrying an object or holding a context menu open keeps its job.
    _beginPinch(candidates) {
        const held = [...this.gestures.values()];
        if (held.length > 1 || held.some((g) => g.dragging || g.longPressed || g.kind === 'inert')) return false;
        if (held.length + candidates.length < 2) return false;
        for (const gesture of held) {
            this._releaseGestureControls(gesture);
            this._suppressGesture(gesture);
            gesture.kind = 'pinch';
        }
        for (const { touch } of candidates.slice(0, 2 - held.length)) {
            this.gestures.set(touch.identifier, {
                kind: 'pinch',
                startX: touch.clientX,
                startY: touch.clientY,
                startedAt: this.now(),
                tapEligible: false,
                suppressed: true,
                dragging: false,
                longPressed: false,
                longPressTimer: null,
                originX: touch.clientX,
                originY: touch.clientY,
                lastX: touch.clientX,
                lastY: touch.clientY
            });
        }
        this.pinch = this._measurePinch();
        this.lastTap = null;
        return true;
    }

    // A wheel pinch leaves an already pressed cursor alive. That one finger
    // keeps the original mouse drag; the other only adjusts its wheel distance.
    _beginWheelPinch(candidates) {
        const held = [...this.gestures.entries()];
        if (held.length > 1 || held.some(([, gesture]) => gesture.stroke || gesture.longPressed
            || gesture.kind !== 'cursor')) return false;
        const added = candidates.filter(({ touch }) => !this.gestures.has(touch.identifier));
        if (held.length + added.length < 2) return false;
        const ids = held.map(([identifier]) => identifier);
        let primaryId = null;
        for (const [identifier, gesture] of held) {
            this._suppressGesture(gesture);
            if (gesture.dragging) primaryId = identifier;
            else gesture.kind = 'wheel-pinch';
        }
        for (const { touch } of added.slice(0, 2 - held.length)) {
            ids.push(touch.identifier);
            this.gestures.set(touch.identifier, {
                kind: 'wheel-pinch', startX: touch.clientX, startY: touch.clientY,
                startedAt: this.now(), tapEligible: false, suppressed: true,
                dragging: false, longPressed: false, longPressTimer: null,
                originX: touch.clientX, originY: touch.clientY,
                lastX: touch.clientX, lastY: touch.clientY
            });
        }
        this.wheelPinch = { ids, primaryId, sample: null };
        this.wheelPinch.sample = this._measureWheelPinch();
        this.lastTap = null;
        return true;
    }

    _measureWheelPinch() {
        const pair = this.wheelPinch?.ids.map(id => this.gestures.get(id));
        if (!pair || pair.some(gesture => !gesture
            || !Number.isFinite(gesture.lastX) || !Number.isFinite(gesture.lastY))) return null;
        const [a, b] = pair;
        const distance = Math.hypot(a.lastX - b.lastX, a.lastY - b.lastY);
        const midX = (a.lastX + b.lastX) / 2;
        const midY = (a.lastY + b.lastY) / 2;
        return [distance, midX, midY].every(Number.isFinite) ? { distance, midX, midY } : null;
    }

    _updateWheelPinch() {
        const previous = this.wheelPinch?.sample;
        const next = this._measureWheelPinch();
        if (!this.wheelPinch) return;
        this.wheelPinch.sample = next;
        if (!previous || !next || previous.distance < PINCH_MIN_PX || next.distance < PINCH_MIN_PX) return;
        const deltaY = -PINCH_WHEEL_SCALE * Math.log(next.distance / previous.distance);
        if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 1e-6) return;
        const canvas = this.resolveCanvas?.();
        if (!canvas?.dispatchEvent) return;
        const event = this.createWheelEvent?.('wheel', {
            bubbles: true, cancelable: true, view: this.view, deltaMode: 0,
            deltaX: 0, deltaY, deltaZ: 0, clientX: next.midX, clientY: next.midY,
            ctrlKey: false, metaKey: false, shiftKey: false, altKey: false
        });
        // Canvas listeners get first refusal. A held object's window listener
        // receives the same bubbling event through the ordinary mouse path.
        if (event) canvas.dispatchEvent(event);
    }

    _endWheelPinch(endedId, { cancelled = false } = {}) {
        const pair = this.wheelPinch;
        if (!pair) return;
        this.wheelPinch = null;
        const primary = this.gestures.get(pair.primaryId);
        if (cancelled && primary?.kind === 'cursor' && primary.dragging) {
            this._dispatchCursorEvent('mouseup', primary.lastX, primary.lastY, { button: 0, buttons: 0 });
            this._dispatchCursorEvent('click', primary.lastX, primary.lastY, { button: 0, buttons: 0 });
            primary.dragging = false;
        }
        const resumePrimary = !cancelled && pair.primaryId !== null && endedId !== pair.primaryId;
        for (const identifier of pair.ids) {
            if (identifier === endedId || (resumePrimary && identifier === pair.primaryId)) continue;
            const gesture = this.gestures.get(identifier);
            if (gesture) {
                gesture.kind = 'inert';
                gesture.tapEligible = false;
                gesture.suppressed = true;
                this._cancelLongPress(gesture);
            }
        }
        this.lastTap = null;
    }

    _measurePinch() {
        const [a, b] = [...this.gestures.values()].filter((g) => g.kind === 'pinch');
        if (!a || !b) return null;
        return {
            midX: (a.lastX + b.lastX) / 2,
            midY: (a.lastY + b.lastY) / 2,
            distance: Math.hypot(a.lastX - b.lastX, a.lastY - b.lastY)
        };
    }

    // The midpoint drags the canvas and the spacing zooms it around that
    // midpoint, so the two world points under the fingers stay under them.
    _updatePinch() {
        const previous = this.pinch;
        const next = this._measurePinch();
        if (!previous || !next) return;
        this.pinch = next;
        if (!this._canvasMode()) return;
        const usable = previous.distance >= PINCH_MIN_PX && next.distance >= PINCH_MIN_PX;
        this.controller?.addCanvasGesture?.({
            panX: next.midX - previous.midX,
            panY: next.midY - previous.midY,
            scale: usable ? previous.distance / next.distance : 1,
            centerX: next.midX,
            centerY: next.midY
        });
    }

    // The finger left on the glass keeps dragging the canvas from where it is.
    _endPinch() {
        this.pinch = null;
        for (const gesture of this.gestures.values()) {
            if (gesture.kind !== 'pinch') continue;
            gesture.kind = 'pan';
            gesture.panning = true;
        }
    }

    _updateLook(gesture, touch) {
        if ((gesture.looking || Math.hypot(
            touch.clientX - gesture.startX, touch.clientY - gesture.startY
        ) > TAP_SLOP_PX)
            && (touch.clientX !== gesture.lastX || touch.clientY !== gesture.lastY)) {
            gesture.looking = true;
            this.lookPending = true;
        }
        this.controller?.addLookDelta(
            (touch.clientX - gesture.lastX) * this.lookSensitivity,
            (touch.clientY - gesture.lastY) * this.lookSensitivity
        );
    }

    // Steering lasts for the gesture, including frames between touch samples.
    // A tap or long press in the look zone must not take over avatar facing.
    isLooking() {
        return this.enabled && !this.interactMode && (this.lookPending || [...this.gestures.values()].some(
            (gesture) => gesture.kind === 'look' && gesture.looking && !gesture.longPressed
        ));
    }

    // Keep the final sample steering even if touchend arrives before the frame.
    consumeLook() {
        this.lookPending = false;
    }

    _updateLift(gesture, touch) {
        const travel = touch.clientY - gesture.originY;
        const rising = travel <= -LIFT_DEADZONE_PX;
        const falling = travel >= LIFT_DEADZONE_PX;
        this.controller?.setActionState('up', rising);
        this.controller?.setActionState('down', falling);
        if (rising || falling) this._showLift(touch.clientX, touch.clientY, rising);
        else this._hideLift();
    }

    _releaseAll() {
        for (const gesture of this.gestures.values()) {
            this._cancelLongPress(gesture);
            // Close out a live synthetic drag: the drag state machines listen
            // for a real mouseup and would otherwise keep carrying the object
            // after a disable or mode swap mid-drag.
            if (gesture.stroke) {
                // A mode swap or disable mid-stroke abandons the stroke.
                gesture.stroke.end?.(gesture.lastX, gesture.lastY, { cancelled: true });
            } else if (gesture.kind === 'cursor' && gesture.dragging) {
                this._dispatchCursorEvent('mouseup', gesture.lastX, gesture.lastY, {
                    button: 0,
                    buttons: 0
                });
                this._dispatchCursorEvent('click', gesture.lastX, gesture.lastY, {
                    button: 0,
                    buttons: 0
                });
            }
        }
        this.gestures.clear();
        this.pinch = null;
        this.wheelPinch = null;
        this.lastTap = null;
        this.lookPending = false;
        this.controller?.setMoveAxis(0, 0);
        this.controller?.setActionState('sprint', false);
        this.controller?.setActionState('up', false);
        this.controller?.setActionState('down', false);
        this._hideStick();
        this._hideLift();
    }

    _injectStyles() {
        if (!this.document || this.styleTag) return;
        const style = this.document.createElement('style');
        style.id = 'grid-touch-controls-styles';
        // touch-action on the canvas is what stops the browser claiming a drag
        // as a scroll or a pinch-zoom before preventDefault is ever consulted.
        style.textContent = `
            .grid-scene-canvas { touch-action: none; }
            .grid-touch-overlay {
                position: fixed; inset: 0; pointer-events: none; z-index: 40;
            }
            .grid-touch-stick, .grid-touch-knob, .grid-touch-lift {
                position: absolute; display: none; transform: translate(-50%, -50%);
                border-radius: 50%; box-sizing: border-box;
            }
            .grid-touch-stick {
                width: ${STICK_RADIUS_PX * 2}px; height: ${STICK_RADIUS_PX * 2}px;
                border: 2px solid rgba(255,255,255,0.28);
                background: rgba(0,0,0,0.18);
            }
            .grid-touch-knob {
                width: 52px; height: 52px;
                border: 2px solid rgba(255,255,255,0.55);
                background: rgba(255,255,255,0.22);
            }
            .grid-touch-lift {
                width: 44px; height: 44px; border-radius: 22px;
                border: 2px solid rgba(255,255,255,0.45);
                background: rgba(0,0,0,0.35); color: rgba(255,255,255,0.9);
                font: 600 20px/40px system-ui, sans-serif; text-align: center;
            }
            .grid-touch-mode {
                position: absolute; left: 50%;
                bottom: calc(14px + env(safe-area-inset-bottom, 0px));
                transform: translateX(-50%);
                pointer-events: auto;
                min-height: 44px; padding: 7px 16px; border-radius: 999px;
                border: 2px solid rgba(255,255,255,0.30);
                background: rgba(0,0,0,0.38); color: rgba(255,255,255,0.85);
                font: 700 12px/1 system-ui, sans-serif; letter-spacing: 0.12em;
                touch-action: manipulation;
            }
            .grid-touch-mode.interact {
                border-color: rgba(120,220,255,0.75);
                background: rgba(30,90,120,0.45); color: rgba(190,240,255,0.95);
            }
        `;
        this.document.head?.appendChild(style);
        this.styleTag = style;
    }

    _buildOverlay() {
        if (!this.document || this.overlay) return;
        const make = (className) => {
            const el = this.document.createElement('div');
            el.className = className;
            return el;
        };
        this.overlay = make('grid-touch-overlay');
        this.stickBase = make('grid-touch-stick');
        this.stickKnob = make('grid-touch-knob');
        this.liftBadge = make('grid-touch-lift');
        // The one interactive element in an otherwise pass-through overlay.
        // Its target is the button, never the canvas, so the world-touch
        // claim above ignores it and a plain click handler is enough.
        const button = this.document.createElement('button');
        button.type = 'button';
        button.className = 'grid-touch-mode';
        button.setAttribute('role', 'switch');
        button.title = 'Swap between driving and interacting. '
            + 'Double-tap empty world space does the same.';
        button.addEventListener('click', () => this.setInteractMode(!this.interactMode));
        this.modeButton = button;
        this._paintModeButton();
        this.overlay.append(this.stickBase, this.stickKnob, this.liftBadge, button);
        this.document.body?.appendChild(this.overlay);
    }

    _paintModeButton() {
        const button = this.modeButton;
        if (!button) return;
        button.className = `grid-touch-mode${this.interactMode ? ' interact' : ''}`;
        button.textContent = this.interactMode ? 'INTERACT' : 'MOVE';
        button.setAttribute('aria-checked', this.interactMode ? 'true' : 'false');
        button.setAttribute('aria-label', this.interactMode
            ? 'Interact mode: touches grab and drag the world. Tap to drive instead.'
            : 'Move mode: joystick and look. Tap to interact with the world instead.');
        this._scheduleModePlacement();
    }

    _startModePlacement() {
        this._onModeLayout = () => this._scheduleModePlacement();
        this.view?.addEventListener?.('resize', this._onModeLayout);
        this.view?.visualViewport?.addEventListener?.('resize', this._onModeLayout);
        const Observer = this.view?.MutationObserver || globalThis.MutationObserver;
        if (Observer) {
            // core.input precedes core.ui. Watch direct body children so the
            // circular layer can be discovered/replaced on a UI reload, without
            // observing the world's per-frame CSS transforms or window content.
            this._modeBodyObserver = new Observer(this._onModeLayout);
            if (this.document.body) this._modeBodyObserver.observe(this.document.body, { childList: true });
            this._modeWidgetObserver = new Observer(this._onModeLayout);
        }
        this._scheduleModePlacement();
    }

    _stopModePlacement() {
        this.view?.removeEventListener?.('resize', this._onModeLayout);
        this.view?.visualViewport?.removeEventListener?.('resize', this._onModeLayout);
        this._modeBodyObserver?.disconnect();
        this._modeWidgetObserver?.disconnect();
        if (this._modePlacementFrame !== null) this.view?.cancelAnimationFrame?.(this._modePlacementFrame);
        this._modeBodyObserver = this._modeWidgetObserver = null;
        this._modePlacementFrame = null;
        this._circularLayer?.removeEventListener?.('transitionend', this._onModeLayout);
        this._circularLayer = null;
        this._modeLift = 0;
        this._onModeLayout = null;
    }

    _scheduleModePlacement() {
        if (!this.enabled || !this._onModeLayout || this._modePlacementFrame !== null) return;
        if (this.view?.requestAnimationFrame) {
            this._modePlacementFrame = this.view.requestAnimationFrame(() => {
                this._modePlacementFrame = null;
                this._updateModePlacement();
            });
        } else this._updateModePlacement();
    }

    _updateModePlacement() {
        if (!this.enabled || !this.modeButton) return;
        const layer = this.document.getElementById?.('grid-circular-widget-layer') || null;
        if (layer !== this._circularLayer) {
            this._modeWidgetObserver?.disconnect();
            this._circularLayer?.removeEventListener?.('transitionend', this._onModeLayout);
            this._circularLayer = layer;
            layer?.addEventListener?.('transitionend', this._onModeLayout);
            if (layer) this._modeWidgetObserver?.observe(layer, {
                childList: true, subtree: true, attributes: true,
                attributeFilter: ['class', 'style', 'hidden']
            });
        }
        const overlay = this.overlay.getBoundingClientRect?.();
        const width = overlay?.width || this.view?.innerWidth || 0;
        const height = overlay?.height || this.view?.innerHeight || 0;
        const button = this.modeButton.getBoundingClientRect?.();
        const computed = this.view?.getComputedStyle?.(this.modeButton);
        // The resolved bottom includes env(safe-area-inset-bottom). Subtract
        // the previous lift so returning to a wider viewport lowers it again.
        const resolvedBottom = parseFloat(computed?.bottom);
        const baseBottom = Number.isFinite(resolvedBottom) ? resolvedBottom - this._modeLift : 14;
        const obstacles = [];
        for (const widget of layer?.querySelectorAll?.('.grid-widget--bare') || []) {
            const style = this.view?.getComputedStyle?.(widget);
            if (widget.hidden || style?.display === 'none' || style?.visibility === 'hidden'
                || style?.pointerEvents === 'none' || style?.opacity === '0') continue;
            const rect = widget.getBoundingClientRect?.();
            if (!rect?.width || !rect?.height) continue;
            obstacles.push({
                left: rect.left - (overlay?.left || 0), right: rect.right - (overlay?.left || 0),
                top: rect.top - (overlay?.top || 0), bottom: rect.bottom - (overlay?.top || 0)
            });
        }
        this._modeLift = computeTouchModeLift({
            width, height, buttonWidth: button?.width || 116,
            buttonHeight: button?.height || 44, baseBottom, obstacles
        });
        this.modeButton.style.bottom = `calc(14px + env(safe-area-inset-bottom, 0px) + ${this._modeLift}px)`;
    }

    _showStick(x, y) {
        if (!this.stickBase) return;
        for (const el of [this.stickBase, this.stickKnob]) {
            el.style.display = 'block';
            el.style.left = `${x}px`;
            el.style.top = `${y}px`;
        }
    }

    _drawStick(gesture, axis) {
        if (!this.stickBase) return;
        this.stickBase.style.left = `${gesture.originX}px`;
        this.stickBase.style.top = `${gesture.originY}px`;
        this.stickKnob.style.left = `${gesture.originX + axis.x * STICK_RADIUS_PX}px`;
        this.stickKnob.style.top = `${gesture.originY - axis.y * STICK_RADIUS_PX}px`;
        this.stickKnob.style.background = axis.deflection >= SPRINT_AT
            ? 'rgba(120,220,255,0.40)'
            : 'rgba(255,255,255,0.22)';
    }

    _hideStick() {
        if (!this.stickBase) return;
        this.stickBase.style.display = 'none';
        this.stickKnob.style.display = 'none';
    }

    _showLift(x, y, rising) {
        if (!this.liftBadge) return;
        this.liftBadge.style.display = 'block';
        this.liftBadge.style.left = `${x}px`;
        this.liftBadge.style.top = `${y}px`;
        this.liftBadge.textContent = rising ? '↑' : '↓';
    }

    _hideLift() {
        if (this.liftBadge) this.liftBadge.style.display = 'none';
    }
}
