// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Helpers for panels that rebuild a list from live state.
 *
 * Grid's list surfaces (Objects, the component editors, the Component List)
 * re-render by throwing the old DOM away and building fresh rows. Two browser
 * behaviours move the viewport when they do that, and both read to the user as
 * the panel scrolling itself back to where it was before:
 *
 * - a scroll container clamps its offset against whatever content it can
 *   measure, so a rebuild that forces layout while the container is empty
 *   leaves the offset at 0;
 * - `element.focus()` scrolls the element into view, so reattaching focus after
 *   a rebuild drags the panel to whichever row happened to hold focus — even
 *   when the user has since scrolled somewhere else.
 *
 * `captureScrollOffsets` snapshots the node and its ancestors before the swap;
 * the returned function puts the offsets back once the new DOM is in place.
 * Elements that do not scroll always report 0, so they are skipped and no
 * computed styles are read.
 */

/**
 * Snapshot the scroll offsets of `node` and every ancestor.
 * @param {Node|null} node
 * @returns {() => void} restores the captured offsets
 */
export function captureScrollOffsets(node) {
    const saved = [];
    for (let current = node; current; current = current.parentNode) {
        const top = Number(current.scrollTop) || 0;
        const left = Number(current.scrollLeft) || 0;
        if (top) saved.push([current, 'scrollTop', top]);
        if (left) saved.push([current, 'scrollLeft', left]);
    }
    return () => {
        for (const [element, axis, value] of saved) {
            // A shorter list clamps the assignment back down on its own; the
            // point is only to undo an offset the rebuild itself dropped.
            if (element[axis] !== value) element[axis] = value;
        }
    };
}

/**
 * Focus an element without scrolling it into view. Used where focus is being
 * reattached after a rebuild rather than moved by the user.
 * @param {Element|null} element
 * @returns {boolean} whether a focus call was made
 */
export function focusWithoutScrolling(element) {
    if (typeof element?.focus !== 'function') return false;
    try {
        element.focus({ preventScroll: true });
    } catch {
        element.focus();
    }
    return true;
}
