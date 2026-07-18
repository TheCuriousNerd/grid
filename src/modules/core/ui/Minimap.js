import * as THREE from 'three';

export const MINIMAP_WIDGET_KIND = 'core.ui:minimap';
export const MINIMAP_WIDGET_ID = 'core.ui:minimap';
export const MINIMAP_RANGE = 30;

const DEFAULT_CANVAS_SIZE = 216;
const GRID_STEP = 10;
const UPDATE_INTERVAL = 1 / 12;

const MARKER_COLORS = Object.freeze({
    object: '#a78bfa',
    file: '#fbbf24',
    player: '#22d3ee'
});

function finiteXZ(point) {
    return Number.isFinite(point?.x) && Number.isFinite(point?.z);
}

export function resolveMinimapCenter(scene) {
    const playerPosition = scene?.api?.getPlayerPose?.()?.position;
    const source = finiteXZ(playerPosition) ? playerPosition : scene?.camera?.position;
    if (!finiteXZ(source)) return null;
    return { x: Number(source.x), z: Number(source.z) };
}

/**
 * Convert a world X/Z position into a north-up minimap point. World -Z is
 * north, so increasing Z moves down the canvas.
 */
export function projectWorldToMinimap(position, center, range = MINIMAP_RANGE, size = DEFAULT_CANVAS_SIZE) {
    if (!finiteXZ(position) || !finiteXZ(center)) return null;
    const safeRange = Number(range);
    const safeSize = Number(size);
    if (!(safeRange > 0) || !(safeSize > 0)) return null;

    const dx = Number(position.x) - Number(center.x);
    const dz = Number(position.z) - Number(center.z);
    const distance = Math.hypot(dx, dz);
    const pixelsPerUnit = safeSize / (safeRange * 2);

    return {
        x: safeSize / 2 + dx * pixelsPerUnit,
        y: safeSize / 2 + dz * pixelsPerUnit,
        distance,
        visible: distance <= safeRange
    };
}

export function normalizeMinimapHeading(direction) {
    const x = Number(direction?.x);
    const z = Number(direction?.z);
    const length = Math.hypot(x, z);
    if (!Number.isFinite(length) || length < 0.0001) return { x: 0, y: -1 };
    return { x: x / length, y: z / length };
}

export function getMinimapMarkerKind(entity) {
    if (entity?.type === 'core:avatar') return 'player';
    if (entity?.type === 'core:file' || entity?.type === 'core:directory') return 'file';
    return 'object';
}

/**
 * Keep only entities that belong to the visible world. Persistent entities
 * follow the active layer set; transient folder children and remote avatars
 * follow their live mesh visibility.
 */
export function collectMinimapEntities(entities, activeEntityIds = null) {
    const hasActiveSet = activeEntityIds instanceof Set;
    return (entities || []).filter((entity) => {
        if (!entity || !finiteXZ(entity.position) || entity.data?.localUser) return false;
        if (entity.type === 'core:avatar' || entity.data?.transient) {
            return entity.mesh?.visible !== false;
        }
        if (hasActiveSet) return activeEntityIds.has(entity.id);
        return entity.mesh?.visible !== false;
    });
}

export class Minimap {
    constructor(grid, widgetManager) {
        this.grid = grid;
        this.widgetManager = widgetManager;
        this.canvas = null;
        this.context = null;
        this._unregisterKind = null;
        this._elapsed = UPDATE_INTERVAL;
        this._destroyed = false;
        this._forward = new THREE.Vector3(0, 0, -1);
    }

    init() {
        this._destroyed = false;
        this._injectStyles();

        this._unregisterKind = this.widgetManager.registerKind(
            MINIMAP_WIDGET_KIND,
            () => this._buildWidget(),
            {
                owner: this.grid.moduleId || 'core.ui',
                label: 'Minimap',
                description: 'A north-up view of nearby objects, files, and people.',
                defaultPlacement: 'bottom-right',
                defaultVisible: true,
                configurable: true
            }
        );

        this.widgetManager.create({
            id: MINIMAP_WIDGET_ID,
            kind: MINIMAP_WIDGET_KIND,
            params: {}
        });

        this.grid.modules.on('widget:visibility-changed', ({ id, visible }) => {
            if (id !== MINIMAP_WIDGET_ID || !visible) return;
            this._elapsed = UPDATE_INTERVAL;
            this.update(0);
        });

        this._visibilityHandler = () => {
            if (document.visibilityState === 'hidden') return;
            this._elapsed = UPDATE_INTERVAL;
            this.update(0);
        };
        document.addEventListener?.('visibilitychange', this._visibilityHandler);
    }

    destroy() {
        this._destroyed = true;
        document.removeEventListener?.('visibilitychange', this._visibilityHandler);
        this._visibilityHandler = null;
        this._unregisterKind?.();
        this._unregisterKind = null;
        this.canvas = null;
        this.context = null;
        document.getElementById('grid-minimap-styles')?.remove();
    }

    update(deltaTime = 0) {
        if (this._destroyed || document.visibilityState === 'hidden') return;
        const widget = this.widgetManager?.get?.(MINIMAP_WIDGET_ID);
        if (!widget?.visible || widget.collapsed || !this.canvas || !this.context) return;

        this._elapsed += Math.max(0, Number(deltaTime) || 0);
        if (this._elapsed < UPDATE_INTERVAL) return;
        this._elapsed = 0;
        this._draw();
    }

    _buildWidget() {
        const content = document.createElement('div');
        content.className = 'grid-minimap';

        const canvas = document.createElement('canvas');
        canvas.className = 'grid-minimap__canvas';
        canvas.width = DEFAULT_CANVAS_SIZE;
        canvas.height = DEFAULT_CANVAS_SIZE;
        canvas.setAttribute('role', 'img');
        canvas.setAttribute(
            'aria-label',
            'North-up minimap centered on you. Purple markers are objects, gold markers are files, and cyan markers are people.'
        );
        content.appendChild(canvas);

        const legend = document.createElement('div');
        legend.className = 'grid-minimap__legend';
        for (const [kind, label] of [['object', 'Objects'], ['file', 'Files'], ['player', 'People']]) {
            const item = document.createElement('span');
            item.className = 'grid-minimap__legend-item';
            const swatch = document.createElement('span');
            swatch.className = 'grid-minimap__legend-swatch';
            swatch.style.background = MARKER_COLORS[kind];
            item.append(swatch, label);
            legend.appendChild(item);
        }
        content.appendChild(legend);

        this.canvas = canvas;
        this.context = canvas.getContext?.('2d') || null;

        return {
            title: 'Minimap',
            subtitle: `${MINIMAP_RANGE * 2} units across · north up`,
            content,
            className: 'grid-minimap-widget',
            width: 240,
            ariaLabel: 'Minimap widget',
            onCreate: () => {
                this._elapsed = UPDATE_INTERVAL;
                this.update(0);
            },
            onDestroy: () => {
                if (this.canvas === canvas) {
                    this.canvas = null;
                    this.context = null;
                }
            }
        };
    }

    _draw() {
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?.camera;
        const center = resolveMinimapCenter(scene);
        if (!camera?.position || !center) return;

        const size = this._resizeCanvas();
        if (!(size > 0)) return;

        const ctx = this.context;
        const midpoint = size / 2;

        ctx.clearRect(0, 0, size, size);
        ctx.save();
        ctx.beginPath();
        ctx.arc(midpoint, midpoint, midpoint - 1, 0, Math.PI * 2);
        ctx.clip();

        ctx.fillStyle = '#080b14';
        ctx.fillRect(0, 0, size, size);
        this._drawGrid(ctx, center, size);
        this._drawRangeRings(ctx, midpoint, size);

        const entities = this.grid.modules.get('core.entities')?.api?.getAll?.() || [];
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const markers = collectMinimapEntities(entities, activeIds)
            .map((entity) => ({
                entity,
                kind: getMinimapMarkerKind(entity),
                point: projectWorldToMinimap(entity.position, center, MINIMAP_RANGE, size)
            }))
            .filter(({ point }) => point?.visible)
            .sort((a, b) => (a.kind === 'player' ? 1 : 0) - (b.kind === 'player' ? 1 : 0));

        for (const marker of markers) this._drawMarker(ctx, marker);

        camera.getWorldDirection?.(this._forward);
        this._drawLocalPlayer(ctx, midpoint, normalizeMinimapHeading(this._forward));
        ctx.restore();

        this._drawFrame(ctx, midpoint, size);
    }

    _resizeCanvas() {
        const rectWidth = Number(this.canvas.getBoundingClientRect?.().width);
        const cssSize = Math.max(1, Math.round(
            rectWidth || Number(this.canvas.clientWidth) || DEFAULT_CANVAS_SIZE
        ));
        const dpr = Math.max(1, Number(globalThis.window?.devicePixelRatio) || 1);
        const pixelSize = Math.max(1, Math.round(cssSize * dpr));

        if (this.canvas.width !== pixelSize || this.canvas.height !== pixelSize) {
            this.canvas.width = pixelSize;
            this.canvas.height = pixelSize;
        }
        this.context.setTransform(dpr, 0, 0, dpr, 0, 0);
        return cssSize;
    }

    _drawGrid(ctx, center, size) {
        const pixelsPerUnit = size / (MINIMAP_RANGE * 2);
        const minX = center.x - MINIMAP_RANGE;
        const maxX = center.x + MINIMAP_RANGE;
        const minZ = center.z - MINIMAP_RANGE;
        const maxZ = center.z + MINIMAP_RANGE;

        ctx.lineWidth = 1;
        for (let worldX = Math.ceil(minX / GRID_STEP) * GRID_STEP; worldX <= maxX; worldX += GRID_STEP) {
            const x = size / 2 + (worldX - center.x) * pixelsPerUnit;
            ctx.strokeStyle = Math.abs(worldX) < 0.001
                ? 'rgba(129, 140, 248, 0.34)'
                : 'rgba(255, 255, 255, 0.07)';
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, size);
            ctx.stroke();
        }
        for (let worldZ = Math.ceil(minZ / GRID_STEP) * GRID_STEP; worldZ <= maxZ; worldZ += GRID_STEP) {
            const y = size / 2 + (worldZ - center.z) * pixelsPerUnit;
            ctx.strokeStyle = Math.abs(worldZ) < 0.001
                ? 'rgba(129, 140, 248, 0.34)'
                : 'rgba(255, 255, 255, 0.07)';
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(size, y);
            ctx.stroke();
        }
    }

    _drawRangeRings(ctx, midpoint, size) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
        ctx.lineWidth = 1;
        for (const fraction of [1 / 3, 2 / 3]) {
            ctx.beginPath();
            ctx.arc(midpoint, midpoint, (size / 2 - 2) * fraction, 0, Math.PI * 2);
            ctx.stroke();
        }
    }

    _drawMarker(ctx, { kind, point }) {
        ctx.save();
        ctx.translate(point.x, point.y);
        ctx.fillStyle = MARKER_COLORS[kind] || MARKER_COLORS.object;
        ctx.strokeStyle = 'rgba(8, 11, 20, 0.9)';
        ctx.lineWidth = 1.5;

        if (kind === 'player') {
            ctx.beginPath();
            ctx.arc(0, 0, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
        } else if (kind === 'file') {
            ctx.rotate(Math.PI / 4);
            ctx.beginPath();
            ctx.rect(-3.5, -3.5, 7, 7);
            ctx.fill();
            ctx.stroke();
        } else {
            ctx.beginPath();
            ctx.rect(-3, -3, 6, 6);
            ctx.fill();
            ctx.stroke();
        }
        ctx.restore();
    }

    _drawLocalPlayer(ctx, midpoint, heading) {
        const perpendicular = { x: -heading.y, y: heading.x };
        ctx.save();
        ctx.translate(midpoint, midpoint);
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#312e81';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(heading.x * 11, heading.y * 11);
        ctx.lineTo(
            -heading.x * 6 + perpendicular.x * 5.5,
            -heading.y * 6 + perpendicular.y * 5.5
        );
        ctx.lineTo(
            -heading.x * 6 - perpendicular.x * 5.5,
            -heading.y * 6 - perpendicular.y * 5.5
        );
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
    }

    _drawFrame(ctx, midpoint, size) {
        ctx.strokeStyle = 'rgba(165, 180, 252, 0.62)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(midpoint, midpoint, midpoint - 2, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
        ctx.font = '700 10px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('N', midpoint, 12);
        ctx.fillText('E', size - 12, midpoint);
        ctx.fillText('S', midpoint, size - 12);
        ctx.fillText('W', 12, midpoint);
    }

    _injectStyles() {
        document.getElementById('grid-minimap-styles')?.remove();
        const style = document.createElement('style');
        style.id = 'grid-minimap-styles';
        style.textContent = `
            .grid-minimap-widget .grid-widget__body {
                padding: 10px 11px 9px;
                overflow: hidden;
            }
            .grid-minimap {
                width: 100%;
                min-width: 0;
            }
            .grid-minimap__canvas {
                display: block;
                width: 100%;
                height: auto;
                aspect-ratio: 1;
                border-radius: 50%;
                background: #080b14;
                box-shadow: inset 0 0 24px rgba(0, 0, 0, 0.45);
                pointer-events: none;
            }
            .grid-minimap__legend {
                display: flex;
                flex-wrap: wrap;
                justify-content: center;
                gap: 4px 10px;
                margin-top: 8px;
                color: rgba(255, 255, 255, 0.58);
                font-size: 9px;
            }
            .grid-minimap__legend-item {
                display: inline-flex;
                align-items: center;
                gap: 4px;
            }
            .grid-minimap__legend-swatch {
                width: 6px;
                height: 6px;
                border-radius: 2px;
                box-shadow: 0 0 5px currentColor;
            }
        `;
        document.head.appendChild(style);
    }
}
