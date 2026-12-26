// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Drag a number field sideways to change it; click it to type.
 *
 * The drag only moves the field's value and fires the same `input` and
 * `change` events typing does: `input` for every step and one `change` on
 * release. Bounds, live preview, persistence, and the single undo entry all
 * stay with whatever already listens to the field.
 *
 * Shift moves ten times finer. Ctrl or Command snaps to the field's step.
 * Escape puts the starting value back.
 */

const STYLE_ID = 'grid-number-scrub-styles';
const MOUSE_THRESHOLD = 3;
const TOUCH_THRESHOLD = 8;
/** Pixels that cover a short bounded range such as 0 to 1 from end to end. */
const RANGE_PIXELS = 300;

function injectStyles() {
    if (typeof document === 'undefined' || !document.head?.appendChild) return;
    if (document.getElementById?.(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
        input.grid-scrub { cursor:ew-resize;appearance:textfield;-moz-appearance:textfield;touch-action:pan-y; }
        input.grid-scrub:focus { cursor:text; }
        input.grid-scrub:disabled { cursor:not-allowed; }
        input.grid-scrub::-webkit-inner-spin-button, input.grid-scrub::-webkit-outer-spin-button { appearance:none;-webkit-appearance:none;margin:0; }
        .grid-scrubbing, .grid-scrubbing * { cursor:ew-resize !important;user-select:none; }
    `;
    document.head.appendChild(style);
}

function finite(value) {
    if (value === '' || value === null || value === undefined) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/** How far one pixel moves the value, scaled to the field and its size. */
export function scrubSpeed(start, { min = null, max = null, step = 0.1 } = {}) {
    const free = Math.max(step / 5, Math.abs(start) / 100);
    const range = min !== null && max !== null ? max - min : Infinity;
    return range > 0 ? Math.min(free, range / RANGE_PIXELS) : free;
}

/** Decimal places needed to write a step exactly: 2 for 0.25, 1 for 0.5. */
function decimalsOf(unit) {
    let places = 0;
    while (places < 8 && Math.abs(unit - Number(unit.toFixed(places))) > unit * 1e-9) places++;
    return places;
}

/** The value after dragging `pixels` from `start`. */
export function scrubValue(start, pixels, {
    min = null, max = null, step = 0.1, integer = false, speed = null,
    quantum = null, fine = false, snap = false
} = {}) {
    const perPixel = (speed ?? scrubSpeed(start, { min, max, step })) * (fine ? 0.1 : 1);
    // Round to a tidy digit about as small as one pixel can move, and keep
    // fields that step by whole amounts, such as font size, whole.
    const tidy = quantum ?? (step >= 1 && !fine ? step : Math.min(step, 10 ** Math.round(Math.log10(perPixel))));
    const unit = integer ? Math.max(1, Math.round(step)) : snap || !(tidy > 0) ? step : tidy;
    let next = Math.round((start + pixels * perPixel) / unit) * unit;
    // Drop float noise first, so a bound finer than the step is kept exactly.
    next = Number(next.toFixed(decimalsOf(unit)));
    if (min !== null) next = Math.max(min, next);
    if (max !== null) next = Math.min(max, next);
    return next;
}

/**
 * @param {HTMLInputElement} input a number field
 * @param {{integer?: boolean, speed?: number, quantum?: number, min?: number, max?: number}} options
 *   `speed` fixes the change per pixel and `quantum` the smallest change;
 *   `min` and `max` bound the drag only.
 */
export function enableNumberScrub(input, options = {}) {
    injectStyles();
    input.classList?.add?.('grid-scrub');
    if (!input.title) input.title = 'Drag sideways to change, or click to type';

    input.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || event.isPrimary === false || input.disabled || input.readOnly) return;
        const doc = input.ownerDocument;
        // A focused field is being typed in: leave text selection alone.
        if (doc?.activeElement === input) return;
        const view = doc?.defaultView;
        if (!view) return;

        const initialText = input.value;
        const step = finite(input.step) || (options.integer ? 1 : 0.1);
        const limits = {
            min: options.min ?? finite(input.min),
            max: options.max ?? finite(input.max),
            step,
            integer: options.integer === true,
            speed: options.speed ?? null,
            quantum: options.quantum ?? null
        };
        const start = finite(initialText) ?? Math.max(limits.min ?? 0, Math.min(limits.max ?? 0, 0));
        const threshold = event.pointerType === 'touch' ? TOUCH_THRESHOLD : MOUSE_THRESHOLD;
        const pressX = event.clientX;
        let originX = pressX;
        let base = start;
        let modifiers = '';
        let dragging = false;

        const emit = (type) => input.dispatchEvent(new view.Event(type, { bubbles: true }));
        const finish = () => {
            // Listeners live on the window rather than using pointer capture,
            // because a refresh can replace the field part-way through a drag.
            view.removeEventListener('pointermove', move, true);
            view.removeEventListener('pointerup', up, true);
            view.removeEventListener('pointercancel', cancel, true);
            view.removeEventListener('keydown', key, true);
            doc.documentElement.classList.remove('grid-scrubbing');
        };
        // A field whose panel closed or rebuilt must not go on changing things.
        const detached = () => {
            if (input.isConnected !== false) return false;
            finish();
            return true;
        };
        const move = (next) => {
            if (next.pointerId !== event.pointerId || detached()) return;
            if (!dragging) {
                if (Math.abs(next.clientX - pressX) < threshold) return;
                dragging = true;
                originX = next.clientX;
                // Another field may still hold typed text; let it commit.
                doc.activeElement?.blur?.();
                doc.documentElement.classList.add('grid-scrubbing');
            }
            next.preventDefault();
            const fine = next.shiftKey;
            const snap = next.ctrlKey || next.metaKey;
            const current = `${fine}:${snap}`;
            if (current !== modifiers) {
                // Continue from here, so pressing Shift never makes it jump.
                if (modifiers) {
                    base = finite(input.value) ?? base;
                    originX = next.clientX;
                }
                modifiers = current;
            }
            const speed = limits.speed ?? scrubSpeed(start, limits);
            const text = String(scrubValue(base, next.clientX - originX, { ...limits, speed, fine, snap }));
            if (text === input.value) return;
            input.value = text;
            emit('input');
        };
        const up = (next) => {
            if (next.pointerId !== event.pointerId || detached()) return;
            finish();
            if (dragging) {
                emit('change');
                return;
            }
            input.focus();
            input.select?.();
        };
        const revert = () => {
            if (detached()) return;
            finish();
            if (!dragging) return;
            input.value = initialText;
            emit('input');
            emit('change');
        };
        const cancel = (next) => {
            if (next.pointerId === event.pointerId) revert();
        };
        const key = (next) => {
            if (next.key !== 'Escape' || !dragging) return;
            next.preventDefault();
            next.stopPropagation();
            revert();
        };
        view.addEventListener('pointermove', move, true);
        view.addEventListener('pointerup', up, true);
        view.addEventListener('pointercancel', cancel, true);
        view.addEventListener('keydown', key, true);
    });
    // Keep the press from focusing the field and starting a text selection;
    // a press that turns out to be a click focuses it on release.
    input.addEventListener('mousedown', (event) => {
        if (event.button === 0 && !input.disabled && input.ownerDocument?.activeElement !== input) {
            event.preventDefault();
        }
    });
    return input;
}
