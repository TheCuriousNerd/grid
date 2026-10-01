export const AUTO_HIDE_BUTTONS_SETTING = 'autoHideButtons';
const EDGES = ['left', 'right', 'top', 'bottom'];
const HIDE_DELAY = 900;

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
        listen(document, 'focusin', () => this.refresh());
        listen(document, 'focusout', () => this.schedule());
        listen(globalThis.window, 'resize', () => this.refresh());
        listen(document, 'mouseleave', () => { this.pointer = null; this.schedule(); });
        listen(globalThis.window, 'blur', () => {
            this.pointer = null;
            this.pressed = false;
            this.schedule();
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
        this.revealed = new Set(EDGES);
        this.refresh();
    }

    reveal(edge) {
        if (this.pressed || this.manager._dragState || this.manager._groupReorderState) return;
        this.revealed.add(edge);
        const widget = [...this.manager.widgets.values()].find((item) => item.el.dataset.autoHideEdge === edge);
        if (widget) this.manager._raiseCircularLayer(widget);
        this.refresh();
    }

    schedule() {
        clearTimeout(this.timer);
        if (!this.enabled || this.destroyed) return;
        this.timer = setTimeout(() => {
            this.revealed.clear();
            this.refresh(false);
        }, HIDE_DELAY);
    }

    refresh(schedule = true) {
        if (this.destroyed) return;
        const active = this.enabled && !this.coarse?.matches;
        if (!active) {
            clearTimeout(this.timer);
            for (const widget of this.manager.widgets.values()) {
                widget.el.classList.remove('grid-button-auto-hide', 'grid-button-tucked');
            }
            for (const target of this.targets.values()) target.hidden = true;
            return;
        }
        const width = globalThis.window?.innerWidth || 0;
        const height = globalThis.window?.innerHeight || 0;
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
            widget.el.dataset.autoHideEdge = edge;
            const ownRect = widget.el.getBoundingClientRect?.() || rect;
            widget.el.style['--button-hide-x'] = `${edge === 'left' ? -ownRect.right - 12 : edge === 'right' ? width - ownRect.left + 12 : 0}px`;
            widget.el.style['--button-hide-y'] = `${edge === 'top' ? -ownRect.bottom - 12 : edge === 'bottom' ? height - ownRect.top + 12 : 0}px`;
            if (widget.visible && !widget.temporarilyHidden && !widget.el.hidden) occupied.add(edge);
            const p = this.pointer;
            const shown = !widget.el.classList.contains('grid-button-tucked');
            const hovered = shown && !widget.el.inert && p && ownRect
                && p.x >= ownRect.left - 12 && p.x <= ownRect.right + 12
                && p.y >= ownRect.top - 12 && p.y <= ownRect.bottom + 12;
            const focused = widget.el.contains?.(document.activeElement);
            if (hovered || focused || this.targets.get(edge)?.contains?.(document.activeElement)) held.add(edge);
            candidates.push({ widget, edge });
        }
        if (this.pointer && !this.pressed) {
            const { x, y } = this.pointer;
            if (x <= 12) held.add('left');
            if (x >= width - 12) held.add('right');
            if (y <= 12) held.add('top');
            if (y >= height - 12) held.add('bottom');
        }
        for (const edge of held) this.revealed.add(edge);
        const interacting = this.pressed || this.manager._dragState || this.manager._groupReorderState
            || this.manager.grid.modules.get('core.ui')?.contextMenu?.visible;
        for (const { widget, edge } of candidates) {
            const heldInteraction = interacting && !widget.el.classList.contains('grid-button-tucked');
            const tucked = active && !heldInteraction && !held.has(edge) && !this.revealed.has(edge);
            widget.el.classList.toggle('grid-button-tucked', tucked);
            if (active && held.has(edge) && !interacting) this.manager._raiseCircularLayer(widget);
        }
        if (!held.size && !interacting) this.manager._scheduleCircularLower();
        for (const [edge, target] of this.targets) target.hidden = !active || !occupied.has(edge);
        if (schedule) this.schedule();
    }

    destroy() {
        this.destroyed = true;
        clearTimeout(this.timer);
        for (const dispose of this.disposers.splice(0)) dispose();
        this.layer?.remove();
        for (const widget of this.manager.widgets.values()) {
            widget.el.classList.remove('grid-button-auto-hide', 'grid-button-tucked');
        }
    }
}
