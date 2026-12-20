// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const AUTO_HIDE_BUTTONS_SETTING = 'autoHideButtons';
const EDGES = ['left', 'right', 'top', 'bottom'];
const HIDE_DELAY = 900;
const CORNER_REVEAL_DISTANCE = 32;

/** Presentation only: never writes widget visibility, placement or grouping. */
export class ButtonAutoHide {
    constructor(manager) {
        this.manager = manager;
        this.enabled = false;
        this.revision = 0;
        this.disposers = [];
        this.revealed = new Set(EDGES);
        this.pointer = null;
        this.pressed = false;
        this.destroyed = false;
        this.timers = new Map();
        this.held = new Set();
    }

    init() {
        const listen = (target, type, handler) => {
            target?.addEventListener?.(type, handler, true);
            this.disposers.push(() => target?.removeEventListener?.(type, handler, true));
        };
        this.coarse = globalThis.window?.matchMedia?.('(hover: none), (pointer: coarse)');
        const mediaChanged = () => this.refresh();
        this.coarse?.addEventListener?.('change', mediaChanged);
        this.disposers.push(() => this.coarse?.removeEventListener?.('change', mediaChanged));
        this.layer = document.createElement('div');
        this.layer.className = 'grid-button-edges';
        this.targets = new Map();
        for (const edge of EDGES) {
            const target = document.createElement('button');
            target.type = 'button';
            target.className = 'grid-button-edge';
            target.dataset.edge = edge;
            target.setAttribute('aria-label', `Reveal ${edge} edge buttons`);
            listen(target, 'mouseenter', () => this.reveal(edge));
            listen(target, 'focus', () => this.reveal(edge));
            listen(target, 'click', () => this.reveal(edge));
            this.layer.appendChild(target);
            this.targets.set(edge, target);
        }
        document.body.appendChild(this.layer);
        listen(document, 'mousemove', (event) => {
            this.pointer = { x: event.clientX, y: event.clientY };
            this.pressed = !!event.buttons;
            this.refresh();
        });
        listen(document, 'pointerdown', () => { this.pressed = true; this.refresh(); });
        listen(document, 'pointerup', () => { this.pressed = false; this.refresh(); });
        listen(document, 'pointercancel', () => { this.pressed = false; this.refresh(); });
        // Menu dismissal and drag cleanup run after capture listeners. Observe
        // the settled interaction state so idle hiding resumes without a move.
        const settled = () => queueMicrotask(() => this.refresh());
        listen(document, 'click', settled);
        listen(document, 'keyup', settled);
        listen(document, 'pointerup', settled);
        listen(document, 'focusin', () => this.refresh());
        listen(document, 'focusout', () => queueMicrotask(() => this.refresh()));
        listen(globalThis.window, 'resize', () => this.refresh());
        listen(document, 'mouseleave', () => { this.pointer = null; this.refresh(); });
        listen(globalThis.window, 'blur', () => {
            this.pointer = null;
            this.pressed = false;
            this.refresh();
        });
        const bus = this.manager.grid.modules;
        const on = (type, handler) => {
            bus.on?.(type, handler);
            this.disposers.push(() => bus.off?.(type, handler));
        };
        on('settings:changed', ({ key, value } = {}) => {
            if (key !== AUTO_HIDE_BUTTONS_SETTING) return;
            this.revision++;
            this.setEnabled(value);
        });
        for (const type of ['created', 'removed', 'visibility-changed', 'temporary-visibility-changed',
            'placement-changed', 'position-changed', 'corner-slot-changed', 'group-changed']) {
            on(`widget:${type}`, () => this.refresh());
        }
        const revision = this.revision;
        Promise.resolve(bus.get('core.storage')?.api?.getUserSettings?.()).then((settings) => {
            if (!this.destroyed && this.revision === revision) this.setEnabled(settings?.[AUTO_HIDE_BUTTONS_SETTING]);
        }).catch(() => {});
        this.refresh();
    }

    setEnabled(value) {
        this.enabled = value === true;
        this.revealed.clear();
        this.clearTimers();
        this.refresh();
    }

    reveal(edge) {
        if (this.pressed || this.manager._dragState || this.manager._groupReorderState) return;
        this.revealed.add(edge);
        this.refresh();
    }

    schedule() {
        if (!this.enabled || this.destroyed) return;
        for (const edge of EDGES) {
            if (this.held.has(edge) || this.interacting || !this.revealed.has(edge)) {
                clearTimeout(this.timers.get(edge));
                this.timers.delete(edge);
            } else if (!this.timers.has(edge)) {
                this.timers.set(edge, setTimeout(() => {
                    this.timers.delete(edge);
                    this.revealed.delete(edge);
                    this.refresh(false);
                }, HIDE_DELAY));
            }
        }
    }

    clearTimers() {
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
    }

    pointerIsExposed() {
        if (!this.pointer) return false;
        // Tucked buttons cannot be the hit target. Only the world background
        // or another circular control may reveal them; windows, panels, menus
        // and modal backdrops keep their native pointer priority. Re-query on
        // every refresh rather than caching an event target across layout changes.
        const target = document.elementFromPoint?.(this.pointer.x, this.pointer.y);
        return !target || target === document.body || target === document.documentElement
            || target.classList?.contains('grid-scene-canvas')
            || this.manager.circularLayer?.contains(target);
    }

    refresh(schedule = true) {
        if (this.destroyed) return;
        const active = this.enabled && !this.coarse?.matches;
        if (!active) {
            this.clearTimers();
            for (const widget of this.manager.widgets.values()) {
                widget.el.classList.remove('grid-button-auto-hide', 'grid-button-tucked');
            }
            for (const target of this.targets.values()) target.hidden = true;
            return;
        }
        const width = globalThis.window?.innerWidth || 0;
        const height = globalThis.window?.innerHeight || 0;
        const pointerExposed = this.pointerIsExposed();
        const occupied = new Set();
        const held = new Set();
        const candidates = [];
        for (const widget of this.manager.widgets.values()) {
            const circular = this.manager._isCircularControl(widget);
            widget.el.classList.toggle('grid-button-auto-hide', active && circular);
            if (!active) widget.el.classList.remove('grid-button-tucked');
            if (!circular) continue;
            const root = this.manager._groupPresentation(widget).lead || widget;
            const rect = root.el.getBoundingClientRect?.();
            if (!rect || !width || !height) continue;
            // A group uses its displayed lead's nearest edge; ties prefer sides.
            const distances = [rect.left, width - rect.right, rect.top, height - rect.bottom];
            const edge = EDGES[distances.indexOf(Math.min(...distances))];
            // Corner controls can be approached from either adjoining edge.
            // Keep the nearest edge for the tuck animation, but share reveal
            // membership without revealing the rest of the neighboring rail.
            const revealEdges = EDGES.filter((candidate, index) => candidate === edge || distances[index] <= CORNER_REVEAL_DISTANCE);
            widget.el.dataset.autoHideEdge = edge;
            const ownRect = widget.el.getBoundingClientRect?.() || rect;
            const hideX = `${edge === 'left' ? -ownRect.right - 12 : edge === 'right' ? width - ownRect.left + 12 : 0}px`;
            const hideY = `${edge === 'top' ? -ownRect.bottom - 12 : edge === 'bottom' ? height - ownRect.top + 12 : 0}px`;
            widget.el.style.setProperty?.('--button-hide-x', hideX);
            widget.el.style.setProperty?.('--button-hide-y', hideY);
            // Keep the plain style object used by the test DOM inspectable.
            widget.el.style['--button-hide-x'] = hideX;
            widget.el.style['--button-hide-y'] = hideY;
            if (widget.visible && !widget.temporarilyHidden && !widget.el.hidden) {
                for (const candidate of revealEdges) occupied.add(candidate);
            }
            const p = this.pointer;
            const shown = !widget.el.classList.contains('grid-button-tucked');
            // Only the body translates; the root stays at its authored slot.
            // Reveal from that slot and its corridor to the nearest edge,
            // including while tucked, so the pointer can approach naturally.
            const eligible = widget.visible && !widget.temporarilyHidden && !widget.el.hidden && !widget.el.inert;
            const hovered = eligible && pointerExposed && (!this.pressed || shown) && p && ownRect
                && revealEdges.some((candidate) =>
                    p.x >= (candidate === 'left' ? 0 : ownRect.left - 16)
                    && p.x <= (candidate === 'right' ? width : ownRect.right + 16)
                    && p.y >= (candidate === 'top' ? 0 : ownRect.top - 16)
                    && p.y <= (candidate === 'bottom' ? height : ownRect.bottom + 16));
            const focused = widget.el.contains?.(document.activeElement);
            if (hovered || focused) held.add(edge);
            candidates.push({ widget, revealEdges });
        }
        if (pointerExposed && !this.pressed) {
            const { x, y } = this.pointer;
            if (x <= 12) held.add('left');
            if (x >= width - 12) held.add('right');
            if (y <= 12) held.add('top');
            if (y >= height - 12) held.add('bottom');
        }
        for (const [edge, target] of this.targets) {
            if (target.contains?.(document.activeElement)) held.add(edge);
        }
        for (const edge of held) this.revealed.add(edge);
        const interacting = this.pressed || this.manager._dragState || this.manager._groupReorderState
            || this.manager.grid.modules.get('core.ui')?.contextMenu?.visible;
        this.held = held;
        this.interacting = interacting;
        for (const { widget, revealEdges } of candidates) {
            const heldInteraction = interacting && !widget.el.classList.contains('grid-button-tucked');
            const tucked = active && !heldInteraction && !revealEdges.some((edge) => held.has(edge) || this.revealed.has(edge));
            widget.el.classList.toggle('grid-button-tucked', tucked);
        }
        for (const [edge, target] of this.targets) target.hidden = !active || !occupied.has(edge);
        if (schedule) this.schedule();
    }

    destroy() {
        this.destroyed = true;
        this.clearTimers();
        for (const dispose of this.disposers.splice(0)) dispose();
        this.layer?.remove();
        for (const widget of this.manager.widgets.values()) {
            widget.el.classList.remove('grid-button-auto-hide', 'grid-button-tucked');
        }
    }
}
