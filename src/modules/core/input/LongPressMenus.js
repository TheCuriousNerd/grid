// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Long press as right click for Grid's own DOM: windows, lists, launchers.
//
// Every menu inside Grid's UI opens from the browser's `contextmenu` event.
// Android Chrome sends one for a held finger; iPhone and iPad browsers never
// do, which put all of those menus out of reach there. This is the one place
// that fills the gap, by dispatching the missing event at the held point, so a
// window needs nothing beyond its ordinary `contextmenu` listener.
//
// The world canvas is not handled here. TouchControls owns every touch that
// lands on it, long press included.
//
// Whether anything answers a press is only known once the event has been sent.
// A press nobody answers is therefore left completely alone — the slow tap
// still clicks, the held slider still drags, and the system still selects text.

import { LONG_PRESS_MS, TAP_SLOP_PX } from './TouchControls.js';

// Put this on an element whose own gesture is a hold (push to talk), or whose
// right click acts at once instead of opening a menu.
export const LONG_PRESS_OPT_OUT = 'data-grid-long-press';
// How long after release a browser may still deliver what belongs to the press:
// compatibility mouse events, a click, or a `contextmenu` of its own.
const SETTLE_MS = 700;
// Set from the answer until the press has settled. WebKit starts a text selection
// about 100ms after the menu opens, and again as the finger lifts, unless the
// text is unselectable by then.
const HELD_CLASS = 'grid-long-press-held';
const STYLE_ID = 'grid-long-press-styles';
const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'radio', 'submit', 'reset', 'image']);

const TOUCH_TYPES = ['touchstart', 'touchmove', 'touchend', 'touchcancel'];
const RELEASE_TYPES = ['touchmove', 'touchend', 'touchcancel'];
const POINTER_TYPES = ['pointermove', 'pointerup', 'pointercancel'];
const FOLLOW_UP_TYPES = ['mousedown', 'mouseup', 'click', 'contextmenu', 'dragstart', 'selectstart'];

// A field the system edits: long press there places the caret, selects, and
// offers Paste. The mobile keyboard launcher is an input only so that a tap can
// raise the keyboard, so it counts as the button it looks like.
function ownsLongPress(target) {
    const field = target.closest?.('input, textarea, select, [contenteditable]');
    if (!field) return target.isContentEditable === true;
    if (field.getAttribute?.('data-grid-mobile-keyboard-proxy') === 'true') return false;
    if (String(field.tagName).toUpperCase() === 'INPUT') {
        return !NON_TEXT_INPUTS.has(String(field.type || 'text').toLowerCase());
    }
    return field.getAttribute?.('contenteditable') !== 'false';
}

export class LongPressMenus {
    constructor({
        documentRef = globalThis.document,
        view = globalThis.window,
        resolveCanvas = null,
        onCarry = null,
        createEvent = null,
        setTimeoutFn = (...args) => globalThis.setTimeout?.(...args),
        clearTimeoutFn = (...args) => globalThis.clearTimeout?.(...args)
    } = {}) {
        this.document = documentRef;
        this.view = view;
        // Looked up per touch: core.input loads before core.scene.
        this.resolveCanvas = resolveCanvas;
        // Called when a held row is dragged away after its menu opened.
        this.onCarry = onCarry;
        this.createEvent = createEvent || ((kind, type, init) => {
            const Ctor = this.view?.[kind] || globalThis[kind];
            return Ctor ? new Ctor(type, init) : null;
        });
        this.setTimeoutFn = setTimeoutFn;
        this.clearTimeoutFn = clearTimeoutFn;
        this.enabled = false;
        // A finger that may still become a long press.
        this.pending = null;
        // A press that opened something, until its follow-up events are over.
        this.answered = null;
        this.pointerId = null;

        this._onTouch = this._handleTouch.bind(this);
        this._onScroll = this._handleScroll.bind(this);
        this._onPointerDown = this._handlePointerDown.bind(this);
        this._onPointer = this._handlePointer.bind(this);
        this._onFollowUp = this._handleFollowUp.bind(this);
        this._onExit = () => this._reset();
    }

    enable() {
        if (this.enabled || !this.document || !this.view?.addEventListener) return;
        this.enabled = true;
        this._injectStyles();
        // Not passive: WebKit decides at touchstart, from the listeners already
        // present, whether the rest of the touch can be cancelled.
        for (const type of TOUCH_TYPES) {
            this.document.addEventListener(type, this._onTouch, { passive: false, capture: true });
        }
        // Scroll does not bubble; capture sees it on whichever element moved.
        this.document.addEventListener('scroll', this._onScroll, true);
        // On the window, ahead of any gesture listener a press can install.
        this.view.addEventListener('pointerdown', this._onPointerDown, true);
        for (const type of POINTER_TYPES) this.view.addEventListener(type, this._onPointer, true);
        for (const type of FOLLOW_UP_TYPES) this.view.addEventListener(type, this._onFollowUp, true);
        this.view.addEventListener('blur', this._onExit);
        this.view.addEventListener('pagehide', this._onExit);
    }

    dispose() {
        if (!this.enabled) return;
        this.enabled = false;
        this._reset();
        for (const type of TOUCH_TYPES) this.document.removeEventListener(type, this._onTouch, true);
        this.document.removeEventListener('scroll', this._onScroll, true);
        this.view.removeEventListener('pointerdown', this._onPointerDown, true);
        for (const type of POINTER_TYPES) this.view.removeEventListener(type, this._onPointer, true);
        for (const type of FOLLOW_UP_TYPES) this.view.removeEventListener(type, this._onFollowUp, true);
        this.view.removeEventListener('blur', this._onExit);
        this.view.removeEventListener('pagehide', this._onExit);
        this.styleTag?.remove();
        this.styleTag = null;
    }

    _reset() {
        this._cancelPending();
        this._endAnswered();
        this.pointerId = null;
    }

    _injectStyles() {
        if (!this.document.head) return;
        const style = this.document.createElement('style');
        style.id = STYLE_ID;
        // The image rule has to be in place before the touch: WebKit has
        // settled on its Save Image sheet by the time a menu could open. It
        // covers pictures that are part of a control, not images as content.
        style.textContent = `
            .${HELD_CLASS}, .${HELD_CLASS} * {
                -webkit-user-select: none !important; user-select: none !important;
            }
            :is(button, [role="option"], [role="treeitem"], [draggable="true"], .grid-widget) img {
                -webkit-touch-callout: none;
            }
        `;
        this.document.head.appendChild(style);
        this.styleTag = style;
    }

    _accepts(target) {
        return !!target?.closest
            && target !== this.resolveCanvas?.()
            && !target.closest(`[${LONG_PRESS_OPT_OUT}="off"]`)
            && !ownsLongPress(target);
    }

    _handleTouch(event) {
        if (event.type === 'touchstart') this._start(event);
        else if (event.type === 'touchmove') this._move(event);
        else this._end(event);
    }

    _start(event) {
        this._cancelPending();
        // Any second finger, wherever it lands, makes this another gesture.
        if (event.touches.length !== 1 || event.changedTouches.length !== 1) return;
        this._endAnswered();
        const touch = event.changedTouches[0];
        const target = event.target?.nodeType === 3 ? event.target.parentElement : event.target;
        if (!this._accepts(target)) return;
        const press = {
            id: touch.identifier,
            pointerId: this.pointerId,
            target,
            source: event.target,
            x: touch.clientX,
            y: touch.clientY,
            timer: null
        };
        press.timer = this.setTimeoutFn(() => this._fire(press), LONG_PRESS_MS);
        this.pending = press;
        // Touch events keep going to the element the finger landed on. If a
        // list re-renders and drops it, they no longer pass through the
        // document, so listen on the element as well.
        for (const type of RELEASE_TYPES) {
            press.source.addEventListener?.(type, this._onTouch, { passive: false });
        }
    }

    _move(event) {
        for (const touch of event.changedTouches) {
            const press = this.pending;
            if (press?.id === touch.identifier
                && Math.hypot(touch.clientX - press.x, touch.clientY - press.y) > TAP_SLOP_PX) {
                this._cancelPending();
            }
            // The menu is open: the resting finger must not scroll what is under it.
            if (this._holds(touch) && event.cancelable) event.preventDefault();
        }
    }

    _end(event) {
        for (const touch of event.changedTouches) {
            if (this.pending?.id === touch.identifier) this._cancelPending();
            if (!this._holds(touch)) continue;
            // This is what stops the release from clicking the pressed element.
            if (event.type === 'touchend' && event.cancelable) event.preventDefault();
            // A lifted row whose touch the system took is being carried off;
            // the menu that opened over it has nothing left to act on.
            const carried = event.type === 'touchcancel' && this.answered.lifted;
            this._release();
            if (carried) this.onCarry?.();
        }
    }

    _holds(touch) {
        return !!this.answered && !this.answered.released && this.answered.id === touch.identifier;
    }

    _handleScroll(event) {
        // Only scrolling that carries the pressed element along. A log
        // elsewhere scrolling itself is not the finger's doing.
        if (this.pending && event.target?.contains?.(this.pending.target)) this._cancelPending();
    }

    _handlePointerDown(event) {
        const mouse = event.pointerType === 'mouse';
        // A pen or mouse sends no touch, but like a second finger it makes a
        // waiting press another gesture. A finger's own pointerdown comes first.
        this._cancelPending();
        // A real mouse is a new input; nothing it does is left over.
        if (mouse && this.answered?.released) this._endAnswered();
        // While the first finger rests, a pen, a mouse or another finger can
        // use the open menu. Remember where, to tell its events apart.
        this.answered?.others.push({
            pointerId: event.pointerId, target: event.target, x: event.clientX, y: event.clientY
        });
        if (!mouse) this.pointerId = event.pointerId;
    }

    _fire(press) {
        if (this.pending !== press) return;
        this._cancelPending();
        // The pressed row may have been replaced while the finger rested on it.
        const target = press.target.isConnected === false
            ? this.document.elementFromPoint?.(press.x, press.y)
            : press.target;
        if (!this._accepts(target) || this._isSelected(target)) return;
        if (!this._dispatchContextMenu(target, press)) return;

        this.answered = {
            ...press,
            draggable: !!target.closest('[draggable="true"]'),
            lifted: false,
            released: false,
            // Pointers that went down since.
            others: [],
            settleTimer: null
        };
        for (const type of RELEASE_TYPES) {
            press.source.addEventListener?.(type, this._onTouch, { passive: false });
        }
        this.document.documentElement?.classList?.add(HELD_CLASS);
        // The same finger may have begun a widget drag, a box selection or a
        // map pan at pointerdown. End it the way a system gesture would, so
        // that lifting the finger does not finish it under the open menu.
        if (press.pointerId !== null) {
            const cancel = this.createEvent('PointerEvent', 'pointercancel', {
                bubbles: true, composed: true, view: this.view,
                pointerId: press.pointerId, pointerType: 'touch', isPrimary: true,
                clientX: press.x, clientY: press.y
            });
            if (cancel) (target.isConnected === false ? this.document : target).dispatchEvent(cancel);
        }
        // Acknowledge a menu that opens under a finger. No-op where unsupported.
        this.view?.navigator?.vibrate?.(20);
    }

    // Pressing on text that is already selected asks for the system's own
    // Copy menu.
    _isSelected(target) {
        const selection = this.document.getSelection?.();
        return !!selection && !selection.isCollapsed && selection.containsNode?.(target, true) === true;
    }

    // Returns whether something in Grid answered. Answering means claiming the
    // event, by preventDefault or stopPropagation, before it leaves the
    // document. The window is too late to look: InputController prevents the
    // browser's menu there for every right click, answered or not.
    _dispatchContextMenu(target, { x, y }) {
        const event = this.createEvent('MouseEvent', 'contextmenu', {
            bubbles: true, cancelable: true, composed: true, view: this.view,
            button: 2, buttons: 0, clientX: x, clientY: y
        });
        if (!event) return false;
        let answered = true;
        const probe = (seen) => {
            if (seen === event) answered = seen.defaultPrevented;
        };
        this.document.addEventListener('contextmenu', probe);
        try {
            target.dispatchEvent(event);
        } finally {
            this.document.removeEventListener('contextmenu', probe);
        }
        return answered;
    }

    // The rest of the pressing pointer's life, after its gesture was ended.
    _handlePointer(event) {
        if (event.isTrusted === false || !this.answered) return;
        if (event.pointerId === this.answered.pointerId) event.stopImmediatePropagation();
    }

    // Whether a follow-up event comes from a pointer that went down after the
    // answered press. Mouse and drag events name no pointer, and Chrome gives a
    // pen's `contextmenu` an id its pointerdown never had, so an event without
    // a known id belongs to whichever pointer went down nearest to it.
    _isFromAnother(event) {
        const press = this.answered;
        if (!press.others.length || event.pointerId === press.pointerId) return false;
        if (press.others.some((other) => other.pointerId === event.pointerId)) return true;
        if (event.clientX === undefined) {
            // `selectstart` has no position, only the element it starts in.
            return !press.target.contains(event.target)
                && press.others.some((other) => other.target?.contains?.(event.target));
        }
        const distance = ({ x, y }) => Math.hypot(event.clientX - x, event.clientY - y);
        return press.others.some((other) => distance(other) < distance(press));
    }

    // What a browser may still send for a press Grid has already answered.
    // iOS sends `mousedown` before it lifts a draggable row, which would
    // dismiss the menu; Chrome on Windows sends `contextmenu` on release.
    _handleFollowUp(event) {
        // Script-made events, such as TouchControls' own, are never leftovers.
        if (event.isTrusted === false) return;
        if (event.type === 'contextmenu') this._cancelPending();
        if (!this.answered || event.pointerType === 'mouse') return;
        if (event.type === 'click' && event.detail === 0) return;
        if (this._isFromAnother(event)) return;
        // A draggable row can still be carried off after its menu opened.
        if (this.answered.draggable && !this.answered.released) {
            if (event.type === 'dragstart') {
                this.answered.lifted = true;
                return;
            }
            // Preventing this one would cancel the drag it announces.
            if (event.type === 'mousedown') {
                event.stopImmediatePropagation();
                return;
            }
        }
        if (event.cancelable) event.preventDefault();
        event.stopImmediatePropagation();
    }

    _forget(press) {
        for (const type of RELEASE_TYPES) press.source.removeEventListener?.(type, this._onTouch);
    }

    _cancelPending() {
        const press = this.pending;
        if (!press) return;
        this.pending = null;
        this.clearTimeoutFn(press.timer);
        this._forget(press);
    }

    _release() {
        const press = this.answered;
        press.released = true;
        press.settleTimer = this.setTimeoutFn(() => {
            if (this.answered === press) this._endAnswered();
        }, SETTLE_MS);
        this._forget(press);
    }

    _endAnswered() {
        const press = this.answered;
        if (!press) return;
        this.answered = null;
        this.clearTimeoutFn(press.settleTimer);
        this._forget(press);
        this.document.documentElement?.classList?.remove(HELD_CLASS);
    }
}
