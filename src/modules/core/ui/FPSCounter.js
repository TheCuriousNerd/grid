export const FPS_WIDGET_KIND = 'core.ui:fps';
export const FPS_WIDGET_ID = 'core.ui:fps';

const SAMPLE_INTERVAL = 0.5;

/**
 * Lightweight frame-rate widget driven by a context-owned animation-frame
 * loop. It does no sampling work while hidden and resets before each newly
 * visible sample so time spent in Settings or a background tab is not counted.
 */
export class FPSCounter {
    constructor(grid, widgetManager, ctx) {
        this.grid = grid;
        this.widgetManager = widgetManager;
        this.ctx = ctx;
        this.valueEl = null;
        this._unregisterKind = null;
        this._elapsed = 0;
        this._frames = 0;
        this._lastFrameTime = null;
        this._rafId = null;
        this._destroyed = false;
    }

    init() {
        this._destroyed = false;
        this._injectStyles();

        this._unregisterKind = this.widgetManager.registerKind(
            FPS_WIDGET_KIND,
            () => this._buildWidget(),
            {
                owner: this.grid.moduleId || 'core.ui',
                label: 'FPS counter',
                description: 'Live renderer frame rate, sampled twice per second.',
                defaultPlacement: 'top-right',
                defaultVisible: false,
                configurable: true
            }
        );

        // A reload may restore the stable instance before this component has
        // replaced its builder. Rebuild it from the current closure; removing
        // an instance deliberately keeps the manager-owned saved layout.
        this.widgetManager.remove?.(FPS_WIDGET_ID);
        this.widgetManager.create({
            id: FPS_WIDGET_ID,
            kind: FPS_WIDGET_KIND,
            params: {}
        });

        this.grid.modules.on('widget:visibility-changed', ({ id, visible }) => {
            if (id !== FPS_WIDGET_ID) return;
            this._resetSample();
            if (visible) this._ensureFrameLoop();
        });

        this._visibilityHandler = () => {
            this._resetSample();
            if (document.visibilityState === 'visible') this._ensureFrameLoop();
        };
        document.addEventListener?.('visibilitychange', this._visibilityHandler);
    }

    destroy() {
        this._destroyed = true;
        document.removeEventListener?.('visibilitychange', this._visibilityHandler);
        this._visibilityHandler = null;
        this._rafId = null;
        this._unregisterKind?.();
        this._unregisterKind = null;
        this.valueEl = null;
        document.getElementById('grid-fps-counter-styles')?.remove();
    }

    update(deltaTime = 0) {
        if (this._destroyed || document.visibilityState === 'hidden') return;
        const widget = this.widgetManager?.get?.(FPS_WIDGET_ID);
        if (!widget?.visible || !this.valueEl) return;

        const frameTime = Number(deltaTime);
        if (!Number.isFinite(frameTime) || frameTime <= 0) return;

        this._elapsed += frameTime;
        this._frames += 1;
        if (this._elapsed < SAMPLE_INTERVAL) return;

        const fps = Math.max(0, Math.round(this._frames / this._elapsed));
        this.valueEl.textContent = String(fps);
        this.valueEl.dataset.tone = fps < 30 ? 'low' : fps < 50 ? 'medium' : 'high';
        this.valueEl.setAttribute('aria-label', `${fps} frames per second`);
        this._resetSample();
    }

    _resetSample() {
        this._elapsed = 0;
        this._frames = 0;
        this._lastFrameTime = null;
    }

    _ensureFrameLoop() {
        if (this._destroyed || this._rafId !== null || document.visibilityState === 'hidden') return;
        if (!this.widgetManager?.get?.(FPS_WIDGET_ID)?.visible) return;
        if (!this.ctx?.requestAnimationFrame) return;

        this._rafId = this.ctx.requestAnimationFrame((timestamp) => {
            this._rafId = null;
            if (this._destroyed || document.visibilityState === 'hidden') {
                this._resetSample();
                return;
            }
            if (!this.widgetManager?.get?.(FPS_WIDGET_ID)?.visible) {
                this._resetSample();
                return;
            }

            if (Number.isFinite(this._lastFrameTime)) {
                this.update((timestamp - this._lastFrameTime) / 1000);
            }
            this._lastFrameTime = timestamp;
            this._ensureFrameLoop();
        });
    }

    _buildWidget() {
        const content = document.createElement('div');
        content.className = 'grid-fps-counter';

        const value = document.createElement('output');
        value.className = 'grid-fps-counter__value';
        value.textContent = '—';
        value.setAttribute('aria-label', 'Frame rate pending');

        const unit = document.createElement('span');
        unit.className = 'grid-fps-counter__unit';
        unit.textContent = 'FPS';
        unit.setAttribute('aria-hidden', 'true');

        content.append(value, unit);
        this.valueEl = value;

        return {
            title: 'Frame rate',
            content,
            width: 168,
            collapsible: false,
            dismissible: true,
            className: 'grid-fps-counter-widget',
            ariaLabel: 'Frames per second counter',
            onCreate: () => {
                this._resetSample();
                this._ensureFrameLoop();
            },
            onDestroy: () => {
                if (this.valueEl === value) this.valueEl = null;
            }
        };
    }

    _injectStyles() {
        document.getElementById('grid-fps-counter-styles')?.remove();
        const style = document.createElement('style');
        style.id = 'grid-fps-counter-styles';
        style.textContent = `
            .grid-fps-counter-widget .grid-widget__body {
                padding: 10px 14px 12px;
            }
            .grid-fps-counter {
                display: flex;
                align-items: baseline;
                justify-content: center;
                gap: 7px;
                font-variant-numeric: tabular-nums;
            }
            .grid-fps-counter__value {
                color: #86efac;
                font: 700 28px/1 Inter, system-ui, sans-serif;
                letter-spacing: -0.6px;
            }
            .grid-fps-counter__value[data-tone="medium"] { color: #fcd34d; }
            .grid-fps-counter__value[data-tone="low"] { color: #fca5a5; }
            .grid-fps-counter__unit {
                color: rgba(255, 255, 255, 0.58);
                font-size: 11px;
                font-weight: 700;
                letter-spacing: 0.08em;
            }
        `;
        document.head.appendChild(style);
    }
}
