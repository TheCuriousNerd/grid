// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const FPS_WIDGET_KIND = 'core.ui:fps';
export const FPS_WIDGET_ID = 'core.ui:fps';

const SAMPLE_INTERVAL = 0.5;

export function formatPerformanceCount(value) {
    const number = Math.max(0, Number(value) || 0);
    if (number >= 1_000_000_000) {
        return `${(number / 1_000_000_000)
            .toFixed(number >= 10_000_000_000 ? 0 : 1)}B`;
    }
    if (number >= 1_000_000) {
        return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 0 : 1)}M`;
    }
    if (number >= 1_000) {
        return `${(number / 1_000).toFixed(number >= 10_000 ? 0 : 1)}K`;
    }
    return String(Math.round(number));
}

function finiteOrNull(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/**
 * Lightweight frame-rate widget driven by a context-owned animation-frame
 * loop. It does no sampling work while hidden and resets before each newly
 * visible sample so time spent hidden or in a background tab is not counted.
 */
export class FPSCounter {
    constructor(grid, widgetManager, ctx) {
        this.grid = grid;
        this.widgetManager = widgetManager;
        this.ctx = ctx;
        this.valueEl = null;
        this.detailsEl = null;
        this.metricEls = null;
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
                label: 'Performance monitor',
                description: 'Live frame rate, draw calls, triangles, resolution, and shadow quality.',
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
        this.detailsEl = null;
        this.metricEls = null;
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
        this._updatePerformanceDetails(fps);
        this._resetSample();
    }

    _updatePerformanceDetails(fps) {
        if (!this.metricEls) return;
        // Resolve the live scene module each sample so this widget survives a
        // core.scene reload without retaining its renderer or API closure.
        const status = this.grid.modules.get?.('core.scene')?.api?.getPerformanceStatus?.() || null;
        const render = status?.render || null;
        const averageFrameMs = finiteOrNull(status?.averageFrameMs) ?? (fps > 0 ? 1000 / fps : null);
        const renderScale = finiteOrNull(status?.renderScale);
        const pixelRatio = finiteOrNull(status?.appliedPixelRatio)
            ?? finiteOrNull(status?.pixelRatio);

        this.metricEls.frame.textContent = averageFrameMs === null
            ? '—'
            : `${averageFrameMs.toFixed(1)} ms`;
        this.metricEls.calls.textContent = render
            ? formatPerformanceCount(render.calls)
            : '—';
        this.metricEls.triangles.textContent = render
            ? formatPerformanceCount(render.triangles)
            : '—';
        this.metricEls.resolution.textContent = renderScale === null
            ? '—'
            : `${Math.round(renderScale * 100)}%${pixelRatio === null
                ? ''
                : ` · ${pixelRatio.toFixed(2)}×`}`;
        this.metricEls.resources.textContent = render
            ? `${formatPerformanceCount(render.geometries)} geo · `
                + `${formatPerformanceCount(render.textures)} tex`
            : '—';
        const renderLabel = status?.renderQualityLabel || 'Unavailable';
        const shadowLabel = status?.effectiveShadowQualityLabel
            || (status?.shadowsEnabled === false ? 'Off' : '—');
        this.metricEls.quality.textContent = `${renderLabel} · shadows ${String(shadowLabel).toLowerCase()}`;

        const summary = [
            `${fps} frames per second`,
            this.metricEls.frame.textContent,
            `${this.metricEls.calls.textContent} draw calls`,
            `${this.metricEls.triangles.textContent} triangles`,
            `${this.metricEls.resolution.textContent} resolution`,
            this.metricEls.quality.textContent
        ].join(', ');
        this.detailsEl?.setAttribute('aria-label', summary);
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

        const primary = document.createElement('div');
        primary.className = 'grid-fps-counter__primary';
        primary.append(value, unit);

        const details = document.createElement('div');
        details.className = 'grid-fps-counter__details';
        const metricEls = {};
        const metric = (key, label, { wide = false } = {}) => {
            const row = document.createElement('div');
            row.className = `grid-fps-counter__metric${wide ? ' grid-fps-counter__metric--wide' : ''}`;
            const name = document.createElement('span');
            name.className = 'grid-fps-counter__metric-label';
            name.textContent = label;
            const output = document.createElement('output');
            output.className = 'grid-fps-counter__metric-value';
            output.textContent = '—';
            row.append(name, output);
            details.appendChild(row);
            metricEls[key] = output;
        };
        metric('frame', 'Frame');
        metric('calls', 'Draw calls');
        metric('triangles', 'Triangles');
        metric('resolution', 'Resolution');
        metric('resources', 'GPU assets');
        metric('quality', 'Mode', { wide: true });

        content.append(primary, details);
        this.valueEl = value;
        this.detailsEl = details;
        this.metricEls = metricEls;

        return {
            title: 'Performance',
            content,
            width: 240,
            collapsible: false,
            dismissible: true,
            className: 'grid-fps-counter-widget',
            ariaLabel: 'Renderer performance monitor',
            onCreate: () => {
                this._resetSample();
                this._ensureFrameLoop();
            },
            onDestroy: () => {
                if (this.valueEl === value) {
                    this.valueEl = null;
                    this.detailsEl = null;
                    this.metricEls = null;
                }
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
                flex-direction: column;
                gap: 10px;
                font-variant-numeric: tabular-nums;
            }
            .grid-fps-counter__primary {
                display: flex;
                align-items: baseline;
                justify-content: center;
                gap: 7px;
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
            .grid-fps-counter__details {
                display: grid;
                grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
                gap: 7px 12px;
                padding-top: 9px;
                border-top: 1px solid rgba(255, 255, 255, 0.1);
            }
            .grid-fps-counter__metric {
                display: flex;
                min-width: 0;
                flex-direction: column;
                gap: 2px;
            }
            .grid-fps-counter__metric--wide { grid-column: 1 / -1; }
            .grid-fps-counter__metric-label {
                color: rgba(255, 255, 255, 0.46);
                font-size: 9px;
                font-weight: 700;
                letter-spacing: 0.06em;
                text-transform: uppercase;
            }
            .grid-fps-counter__metric-value {
                overflow: hidden;
                color: rgba(255, 255, 255, 0.84);
                font-size: 11px;
                font-weight: 650;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
        `;
        document.head.appendChild(style);
    }
}
