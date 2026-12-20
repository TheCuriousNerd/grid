// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Wheel scrolling for the tab strips at the top of Grid's windows.
 *
 * A window is resizable down to a couple hundred pixels, so every strip with
 * more than three tabs eventually runs out of room. The strips that overflow
 * (Cyberdeck, Settings, Help, Chat, Data) grow a horizontal scrollbar, and the
 * ones that used to divide the row evenly squeezed their labels instead; both
 * left the tabs unreachable without dragging a 4px scrollbar.
 *
 * Chromium does not translate a vertical wheel into horizontal scrolling for a
 * regular overflow container (Firefox does), so the strip has to do it itself.
 * `enableTabStripWheelScroll` marks the strip and converts the wheel gesture
 * while the pointer is over it; the event is only consumed when the strip can
 * actually move, so a strip that fits still scrolls the pane behind it.
 *
 * The marker attribute is what lets WindowManager do the same for a window
 * placed in the world: Chromium's wheel hit-testing does not reach 3D
 * transformed DOM, so those events are re-hit-tested and applied by hand, and
 * the ancestor walk needs a way to recognise a strip that scrolls sideways
 * rather than down.
 */

export const TAB_STRIP_SCROLL_ATTRIBUTE = 'data-grid-tab-strip';

// Chromium reports line-mode deltas for some mice; matches the step used for
// the panes elsewhere in the window chrome.
const WHEEL_LINE_HEIGHT_PX = 16;

/** @returns {boolean} whether `node` is a wheel-scrollable tab strip */
export function isTabStripElement(node) {
    return node?.getAttribute?.(TAB_STRIP_SCROLL_ATTRIBUTE) === 'true';
}

/**
 * Resolve a wheel event to a pixel distance along the strip. The dominant axis
 * wins so a trackpad's sideways gesture keeps working once the strip has taken
 * the event over from the browser.
 */
export function tabStripWheelDistance(event, element = null) {
    const deltaX = Number(event?.deltaX) || 0;
    const deltaY = Number(event?.deltaY) || 0;
    const delta = Math.abs(deltaX) > Math.abs(deltaY) ? deltaX : deltaY;
    if (!delta) return 0;
    const mode = Number(event?.deltaMode) || 0;
    if (mode === 1) return delta * WHEEL_LINE_HEIGHT_PX;
    if (mode === 2) return delta * (Number(element?.clientWidth) || 0);
    return delta;
}

/**
 * Apply a wheel gesture to a strip.
 * @returns {boolean} whether the strip moved. `false` means the strip fits, or
 *   is already against the end the gesture points at, and the event still
 *   belongs to whatever is underneath.
 */
export function scrollTabStripByWheel(element, event) {
    if (!element) return false;
    const distance = tabStripWheelDistance(event, element);
    if (!distance) return false;
    const overflow = (Number(element.scrollWidth) || 0) - (Number(element.clientWidth) || 0);
    if (overflow <= 1) return false;
    const current = Number(element.scrollLeft) || 0;
    const next = Math.max(0, Math.min(overflow, current + distance));
    if (next === current) return false;
    element.scrollLeft = next;
    return true;
}

/**
 * Let the wheel scroll `element` sideways while the pointer is over it.
 * @param {Element|null} element the tab strip
 * @returns {Element|null} the same element, for chaining onto a create call
 */
export function enableTabStripWheelScroll(element) {
    if (!element?.setAttribute || isTabStripElement(element)) return element;
    element.setAttribute(TAB_STRIP_SCROLL_ATTRIBUTE, 'true');
    element.addEventListener?.('wheel', (event) => {
        if (!scrollTabStripByWheel(element, event)) return;
        // Consumed only when it moved something, so the world underneath a
        // placed window never zooms and the pane never scrolls at the same time.
        event.preventDefault?.();
        event.stopPropagation?.();
    }, { passive: false });
    return element;
}

/**
 * Read the offset of the strip a rebuild is about to replace.
 * @returns {number|null} `null` when there was no strip to read, which is what
 *   tells `restoreTabStripOffset` there is nothing to put back. A strip the
 *   user scrolled to its left edge reads as 0, not as nothing.
 */
export function captureTabStripOffset(element) {
    const offset = Number(element?.scrollLeft);
    return Number.isFinite(offset) ? offset : null;
}

/**
 * Put back an offset captured before a rebuild. A panel that refreshes on its
 * own (presence ticks, layer events) otherwise snaps the strip back to the left
 * while the user is still reading it.
 *
 * Where the user scrolled to wins over the selected tab: revealing the
 * selection would drag a strip the user deliberately scrolled away from back to
 * whichever tab is open. Pass `null` for the cases where the selection should
 * win instead — a first render, or a rebuild that changed tabs — since a tab
 * chosen from somewhere other than the strip can sit past its right edge.
 * @param {Element|null} element the strip, already in the document
 * @param {number|null} offset the `scrollLeft` captured before the rebuild
 */
export function restoreTabStripOffset(element, offset) {
    if (!element) return element;
    const previous = Number(offset);
    if (offset === null || offset === undefined || !Number.isFinite(previous)) {
        revealActiveTabStripItem(element);
        return element;
    }
    element.scrollLeft = previous;
    return element;
}

/**
 * Scroll the strip so its selected tab is visible. Panels rebuild their strip
 * on every render, which resets the offset to 0 and can hide the tab the user
 * just picked. Offsets read as 0 before the strip is laid out, and then this
 * is a no-op — the fresh strip already starts at the left edge.
 */
export function revealActiveTabStripItem(element) {
    const active = element?.querySelector?.('.active')
        || element?.querySelector?.('[aria-selected="true"]')
        || element?.querySelector?.('[aria-pressed="true"]');
    if (!active) return false;
    const viewport = Number(element.clientWidth) || 0;
    const overflow = (Number(element.scrollWidth) || 0) - viewport;
    if (!viewport || overflow <= 1) return false;
    const current = Number(element.scrollLeft) || 0;
    // Rects already account for the scroll offset; the offset properties are
    // the fallback, and both read as 0 until the strip has been laid out.
    const stripBox = element.getBoundingClientRect?.();
    const activeBox = active.getBoundingClientRect?.();
    const left = stripBox && activeBox
        ? (Number(activeBox.left) || 0) - (Number(stripBox.left) || 0) + current
        : (Number(active.offsetLeft) || 0) - (Number(element.offsetLeft) || 0);
    const width = Number(activeBox?.width) || Number(active.offsetWidth) || 0;
    if (!width) return false;
    const next = left + width > current + viewport
        ? Math.min(overflow, left + width - viewport)
        : left < current ? Math.max(0, left) : current;
    if (next === current) return false;
    element.scrollLeft = next;
    return true;
}
