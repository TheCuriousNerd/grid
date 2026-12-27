// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Shared multi-select behavior for windows that list items.
 *
 * Each list keeps its own selection store — the Objects window shares world
 * entity ids (and their 3D outline helpers) with WorldInteractions, while the
 * Inventory panes track content ids, hashes, or Prefab ids that never exist in
 * the scene. Only the interaction rules are the same everywhere, so this
 * module owns exactly those: what a modified click means, what Select All
 * means, and how the drag box maps to items.
 *
 * Callers translate the resulting id list into their own store, which keeps
 * permission filtering, undo, and highlight bookkeeping where they belong.
 */

// Keystrokes belong to the focused control while text is being edited: Ctrl+A
// in a search field must still select the text, not the whole list.
export function isTextEntryTarget(target) {
    if (!target) return false;
    if (target.isContentEditable) return true;
    const tag = String(target.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag !== 'input') return false;
    const type = String(target.type || 'text').toLowerCase();
    return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file']
        .includes(type);
}

export function isSelectAllShortcut(event) {
    return !!event && !!(event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey
        && String(event.key || '').toLowerCase() === 'a';
}

export function isDeselectAllShortcut(event) {
    return !!event && !!(event.ctrlKey || event.metaKey) && !!event.shiftKey && !event.altKey
        && String(event.key || '').toLowerCase() === 'a';
}

/**
 * Next selection for a click on `targetId`, following the conventions every
 * desktop file browser and outliner shares:
 *
 * - plain click replaces the selection and becomes the range anchor
 * - Ctrl/Cmd click toggles one item and moves the anchor to it
 * - Shift click selects the anchor..target run and leaves the anchor put, so
 *   repeated Shift clicks grow and shrink the same run
 * - Shift+Ctrl/Cmd click adds that run to what is already selected
 *
 * `orderedIds` must be the ids currently listed, in display order; anything
 * outside it (filtered out, or not selectable) cannot enter a range.
 */
export function resolveListClickSelection({
    selectedIds = [],
    orderedIds = [],
    anchorId = null,
    targetId,
    toggle = false,
    range = false
} = {}) {
    const target = targetId === null || targetId === undefined ? null : String(targetId);
    const order = orderedIds.map(String);
    const selected = selectedIds.map(String);
    if (target === null) return { ids: selected, anchorId };

    const anchor = anchorId === null || anchorId === undefined ? null : String(anchorId);
    if (range && anchor !== null) {
        const from = order.indexOf(anchor);
        const to = order.indexOf(target);
        if (from >= 0 && to >= 0) {
            const [start, end] = from < to ? [from, to] : [to, from];
            const run = order.slice(start, end + 1);
            return {
                ids: [...new Set(toggle ? [...selected, ...run] : run)],
                anchorId: anchor
            };
        }
    }

    if (toggle) {
        const next = new Set(selected);
        if (next.has(target)) next.delete(target);
        else next.add(target);
        return { ids: [...next], anchorId: target };
    }
    return { ids: [target], anchorId: target };
}

/**
 * Drag-box ("marquee") selection over a scrolling list.
 *
 * `axis: 'y'` sweeps a full-width band, which is what a row list wants — the
 * horizontal position of the pointer carries no meaning there. `axis: 'xy'`
 * draws a real rectangle for tiled grids, where two items can share a row.
 *
 * The overlay is drawn clipped to the container so a drag that leaves a small
 * window does not paint over the rest of the desktop, while hit testing uses
 * the unclamped pointer position so the drag still reaches rows scrolled just
 * past the edge.
 */
export class ListMarquee {
    constructor({
        axis = 'y',
        threshold = 4,
        className = 'grid-list-marquee',
        itemSelector,
        idOf = (element) => element?.dataset?.id ?? null,
        hitElementsOf = (element) => [element],
        isSelectable = () => true,
        onSelect = () => {},
        onEmptyClick = null
    } = {}) {
        this.axis = axis === 'xy' ? 'xy' : 'y';
        this.threshold = threshold;
        this.className = className;
        this.itemSelector = itemSelector;
        this.idOf = idOf;
        this.hitElementsOf = hitElementsOf;
        this.isSelectable = isSelectable;
        this.onSelect = onSelect;
        this.onEmptyClick = onEmptyClick;
        this._state = null;
        this._moveHandler = null;
        this._upHandler = null;
        this._cancelHandler = null;
    }

    get active() {
        return !!this._state;
    }

    get dragging() {
        return !!this._state?.moved;
    }

    // `baseIds` is the selection a Ctrl/Cmd drag adds to; it is captured once
    // at press time so sweeping back and forth cannot compound it.
    // Row-origin gestures leave a stationary click to the row handler.
    start(event, container, { baseIds = [], additive = null, clearOnClick = true } = {}) {
        if (!container) return;
        this.finish(null, { cancel: true });
        const rect = container.getBoundingClientRect?.() || {
            left: 0, top: 0, right: 0, bottom: 0
        };
        this._state = {
            container,
            startX: event?.clientX ?? 0,
            startY: event?.clientY ?? 0,
            currentX: event?.clientX ?? 0,
            currentY: event?.clientY ?? 0,
            moved: false,
            clearOnClick,
            additive: additive === null
                ? !!(event?.metaKey || event?.ctrlKey || event?.shiftKey)
                : !!additive,
            baseIds: baseIds.map(String),
            rect,
            overlay: null
        };
        this._moveHandler = (moveEvent) => this.update(moveEvent);
        this._upHandler = (upEvent) => this.finish(upEvent);
        // The system took the finger, or a long press opened a menu under it.
        // Neither is a click, so the selection stays for the menu to act on.
        this._cancelHandler = () => this.finish(null, { cancel: true });
        globalThis.window?.addEventListener?.('pointermove', this._moveHandler, true);
        globalThis.window?.addEventListener?.('pointerup', this._upHandler, true);
        globalThis.window?.addEventListener?.('pointercancel', this._cancelHandler, true);
        // A row owns its stationary click. Do not suppress the browser's
        // compatibility mouse/click events before this becomes a drag.
        if (clearOnClick) event?.preventDefault?.();
    }

    update(event) {
        const state = this._state;
        if (!state) return;
        state.currentX = event?.clientX ?? state.currentX;
        state.currentY = event?.clientY ?? state.currentY;
        if (!state.moved) {
            const travelled = this.axis === 'xy'
                ? Math.max(
                    Math.abs(state.currentX - state.startX),
                    Math.abs(state.currentY - state.startY))
                : Math.abs(state.currentY - state.startY);
            if (travelled < this.threshold) return;
            state.moved = true;
        }

        const box = this._box(state);
        if (!state.overlay) {
            state.overlay = document.createElement('div');
            state.overlay.className = this.className;
            document.body.appendChild(state.overlay);
        }
        const visible = {
            left: Math.max(box.left, state.rect.left),
            right: Math.min(box.right, state.rect.right),
            top: Math.max(box.top, state.rect.top),
            bottom: Math.min(box.bottom, state.rect.bottom)
        };
        state.overlay.style.left = `${visible.left}px`;
        state.overlay.style.top = `${visible.top}px`;
        state.overlay.style.width = `${Math.max(0, visible.right - visible.left)}px`;
        state.overlay.style.height = `${Math.max(0, visible.bottom - visible.top)}px`;

        const hitIds = [];
        for (const element of state.container.querySelectorAll?.(this.itemSelector) || []) {
            const id = this.idOf(element);
            if (id === null || id === undefined) continue;
            if (!this.isSelectable(element, id)) continue;
            // A caller may narrow contact to meaningful descendants (for
            // example an icon and its labels) while still selecting and
            // highlighting the enclosing item.
            const rawHitElements = this.hitElementsOf(element, id);
            const hitElements = rawHitElements == null
                ? []
                : typeof rawHitElements[Symbol.iterator] === 'function'
                    ? rawHitElements
                    : [rawHitElements];
            let intersects = false;
            for (const hitElement of hitElements) {
                const hitRect = hitElement?.getBoundingClientRect?.();
                if (!hitRect) continue;
                if (hitRect.bottom < box.top || hitRect.top > box.bottom) continue;
                if (this.axis === 'xy'
                    && (hitRect.right < box.left || hitRect.left > box.right)) continue;
                intersects = true;
                break;
            }
            if (!intersects) continue;
            hitIds.push(String(id));
        }
        this.onSelect(
            state.additive ? [...new Set([...state.baseIds, ...hitIds])] : hitIds,
            { additive: state.additive, baseIds: state.baseIds }
        );
        event?.preventDefault?.();
    }

    finish(event, { cancel = false } = {}) {
        const state = this._state;
        if (!state) return;
        globalThis.window?.removeEventListener?.('pointermove', this._moveHandler, true);
        globalThis.window?.removeEventListener?.('pointerup', this._upHandler, true);
        globalThis.window?.removeEventListener?.('pointercancel', this._cancelHandler, true);
        state.overlay?.remove?.();
        this._state = null;
        this._moveHandler = null;
        this._upHandler = null;
        this._cancelHandler = null;
        // A press on empty space that never became a drag is a click that
        // clears the selection — unless it was modified, which means the user
        // is adding to the selection rather than starting over.
        if (!cancel && !state.moved && !state.additive && state.clearOnClick) {
            if (this.onEmptyClick) this.onEmptyClick();
            else this.onSelect([], { additive: false, baseIds: state.baseIds });
        }
        if (state.moved || state.clearOnClick) event?.preventDefault?.();
    }

    destroy() {
        this.finish(null, { cancel: true });
    }

    _box(state) {
        const top = Math.min(state.startY, state.currentY);
        const bottom = Math.max(state.startY, state.currentY);
        if (this.axis !== 'xy') {
            return { left: state.rect.left, right: state.rect.right, top, bottom };
        }
        return {
            left: Math.min(state.startX, state.currentX),
            right: Math.max(state.startX, state.currentX),
            top,
            bottom
        };
    }
}

// Shared marquee paint. Both windows import the same rectangle so a drag looks
// identical wherever it starts, and it follows the user's selection color.
export const LIST_MARQUEE_CSS = `
    position: fixed;
    z-index: 2147483000;
    box-sizing: border-box;
    border: 1px solid var(--grid-selection-drag-color, #44aaff);
    background: var(--grid-selection-drag-color-16, rgba(68,170,255,0.16));
    pointer-events: none;
`;
