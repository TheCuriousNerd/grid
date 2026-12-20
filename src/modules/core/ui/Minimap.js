// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

import { getEntityLabel } from './ObjectsMenu.js';
import { setGridIcon } from './icons/GridIcon.js';

export const MINIMAP_WIDGET_KIND = 'core.ui:minimap';
export const MINIMAP_WIDGET_ID = 'core.ui:minimap';
export const MINIMAP_RANGE = 30;
export const MINIMAP_HIT_RADIUS = 9;

const DEFAULT_CANVAS_SIZE = 216;
const GRID_STEP = 10;
const MIN_VIEW_RANGE = 8;
const MAX_VIEW_RANGE = 120;
const ZOOM_SENSITIVITY = 0.0015;
const WHEEL_LINE_HEIGHT = 16;
const KEYBOARD_PAN_FRACTION = 0.15;
const ZOOM_STEP_DELTA = 120;
const UPDATE_INTERVAL = 1 / 12;
const TOOLTIP_OFFSET = 14;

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

export function normalizeMinimapWheelDelta(deltaY, deltaMode = 0, pageSize = DEFAULT_CANVAS_SIZE) {
    const delta = Number(deltaY);
    if (!Number.isFinite(delta)) return 0;
    if (Number(deltaMode) === 1) return delta * WHEEL_LINE_HEIGHT;
    if (Number(deltaMode) === 2) {
        const safePageSize = Number(pageSize);
        return delta * (safePageSize > 0 ? safePageSize : DEFAULT_CANVAS_SIZE);
    }
    return delta;
}

export function getMinimapMarkerKind(entity) {
    if (entity?.type === 'core:avatar') return 'player';
    if (entity?.type === 'core:file' || entity?.type === 'core:directory') return 'file';
    return 'object';
}

export function formatMinimapDistance(distance) {
    const value = Number(distance);
    if (!Number.isFinite(value) || value < 0) return '';
    const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
    return `${rounded} unit${rounded === 1 ? '' : 's'} away`;
}

/**
 * Describe a marker the way the Objects menu names the same entity, so the
 * two surfaces never disagree about what an object is called.
 */
export function describeMinimapMarker(entity, distance) {
    const label = getEntityLabel(entity);
    const typeName = String(entity?.type || 'entity').split(':').pop() || 'entity';
    // The legend calls avatars people; the tooltip should not call them avatars.
    const typeLabel = entity?.type === 'core:avatar'
        ? 'Person'
        : typeName.charAt(0).toUpperCase() + typeName.slice(1);
    const distanceText = formatMinimapDistance(distance);
    // An unnamed object already reads as its type, so don't repeat it.
    const meta = typeLabel && typeLabel !== label
        ? [typeLabel, distanceText].filter(Boolean).join(' · ')
        : distanceText;
    return { label, meta };
}

/**
 * Find the marker under a canvas-space point. Later markers win ties because
 * they are painted last, which matches what the pointer appears to be over.
 */
export function findMinimapMarkerAt(markers, x, y, radius = MINIMAP_HIT_RADIUS) {
    if (!Array.isArray(markers) || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    let best = null;
    let bestDistance = Infinity;
    for (const marker of markers) {
        if (!Number.isFinite(marker?.x) || !Number.isFinite(marker?.y)) continue;
        const distance = Math.hypot(marker.x - x, marker.y - y);
        if (distance > radius || distance > bestDistance) continue;
        best = marker;
        bestDistance = distance;
    }
    return best;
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
        this.tooltip = null;
        this._tooltipParts = null;
        this._unregisterKind = null;
        this._elapsed = UPDATE_INTERVAL;
        this._destroyed = false;
        this._forward = new THREE.Vector3(0, 0, -1);
        this._markers = [];
        this._pointer = null;
        this._hoveredId = null;
        this._viewRange = MINIMAP_RANGE;
        this._pan = { x: 0, z: 0 };
        this._drag = null;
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
                defaultVisible: false,
                configurable: true
            }
        );

        this.widgetManager.create({
            id: MINIMAP_WIDGET_ID,
            kind: MINIMAP_WIDGET_KIND,
            params: {}
        });

        this.grid.modules.on('widget:visibility-changed', ({ id, visible }) => {
            if (id !== MINIMAP_WIDGET_ID) return;
            if (!visible) {
                this._drag = null;
                this._clearHover();
                return;
            }
            this._elapsed = UPDATE_INTERVAL;
            this.update(0);
        });

        this._visibilityHandler = () => {
            if (document.visibilityState === 'hidden') {
                this._drag = null;
                this._clearHover();
                return;
            }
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
        this._drag = null;
        this._clearHover();
        this.tooltip?.remove();
        this.tooltip = null;
        this._tooltipParts = null;
        this.canvas = null;
        this.context = null;
        this._markers = [];
        document.getElementById('grid-minimap-styles')?.remove();
    }

    update(deltaTime = 0) {
        if (this._destroyed || document.visibilityState === 'hidden') return;
        const widget = this.widgetManager?.get?.(MINIMAP_WIDGET_ID);
        if (!widget?.visible || widget.collapsed || !this.canvas || !this.context) {
            // A widget that disappears mid-hover never fires mouseleave.
            if (this._pointer || this._hoveredId) this._clearHover();
            return;
        }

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
        canvas.tabIndex = 0;
        canvas.setAttribute(
            'aria-label',
            'North-up minimap. Purple markers are objects, gold markers are files, and cyan markers are people. '
            + 'Scroll or use plus and minus to zoom. Drag or use the arrow keys to pan. '
            + 'Double-click, press Home, or use the center control to recenter on you at the default zoom. '
            + 'Point at a marker for its name, or right-click it for that object’s actions.'
        );
        canvas.title = 'Scroll or +/− to zoom · drag or arrows to pan · double-click or Home to reset';
        canvas.addEventListener?.('wheel', (event) => this._onWheel(event), { passive: false });
        canvas.addEventListener?.('keydown', (event) => this._onKeyDown(event));
        canvas.addEventListener?.('pointerdown', (event) => this._onPointerDown(event));
        canvas.addEventListener?.('pointermove', (event) => this._onPointerMove(event));
        canvas.addEventListener?.('pointerup', (event) => this._onPointerUp(event));
        canvas.addEventListener?.('pointercancel', (event) => this._onPointerUp(event));
        canvas.addEventListener?.('mouseleave', () => {
            if (!this._drag) this._clearHover();
        });
        canvas.addEventListener?.('dblclick', (event) => this._onDoubleClick(event));
        canvas.addEventListener?.('contextmenu', (event) => this._onContextMenu(event));
        content.appendChild(canvas);

        const controls = document.createElement('div');
        controls.className = 'grid-minimap__controls';
        for (const [label, icon, action] of [
            ['Zoom out', 'minus', () => this._zoomFromCenter(ZOOM_STEP_DELTA)],
            ['Center map on you', 'focus', () => this._resetView()],
            ['Zoom in', 'plus', () => this._zoomFromCenter(-ZOOM_STEP_DELTA)]
        ]) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'grid-minimap__control';
            setGridIcon(button, icon, { size: 16 });
            button.title = label;
            button.setAttribute('aria-label', label);
            button.addEventListener?.('pointerdown', (event) => event.stopPropagation?.());
            button.addEventListener?.('click', (event) => {
                event.preventDefault?.();
                event.stopPropagation?.();
                action();
            });
            controls.appendChild(button);
        }
        content.appendChild(controls);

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
                    this._drag = null;
                    this._clearHover();
                    this.canvas = null;
                    this.context = null;
                    this._markers = [];
                }
            }
        };
    }

    _draw() {
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?.camera;
        const playerCenter = resolveMinimapCenter(scene);
        if (!camera?.position || !playerCenter) {
            this._setMarkers([]);
            return;
        }
        const center = {
            x: playerCenter.x + this._pan.x,
            z: playerCenter.z + this._pan.z
        };
        const range = this._viewRange;

        const size = this._resizeCanvas();
        if (!(size > 0)) {
            this._setMarkers([]);
            return;
        }

        const ctx = this.context;
        const midpoint = size / 2;

        ctx.clearRect(0, 0, size, size);
        ctx.save();
        ctx.beginPath();
        ctx.arc(midpoint, midpoint, midpoint - 1, 0, Math.PI * 2);
        ctx.clip();

        ctx.fillStyle = '#080b14';
        ctx.fillRect(0, 0, size, size);
        this._drawGrid(ctx, center, range, size);
        this._drawRangeRings(ctx, midpoint, size);

        const entities = this.grid.modules.get('core.entities')?.api?.getAll?.() || [];
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const markers = collectMinimapEntities(entities, activeIds)
            .map((entity) => ({
                entity,
                kind: getMinimapMarkerKind(entity),
                point: projectWorldToMinimap(entity.position, center, range, size),
                distance: Math.hypot(
                    Number(entity.position.x) - playerCenter.x,
                    Number(entity.position.z) - playerCenter.z
                )
            }))
            .filter(({ point }) => point?.visible)
            .sort((a, b) => (a.kind === 'player' ? 1 : 0) - (b.kind === 'player' ? 1 : 0));

        this._setMarkers(markers.map(({ entity, kind, point, distance }) => ({
            entityId: entity.id,
            kind,
            x: point.x,
            y: point.y,
            ...describeMinimapMarker(entity, distance)
        })));

        for (const marker of markers) this._drawMarker(ctx, marker);

        camera.getWorldDirection?.(this._forward);
        const playerPoint = projectWorldToMinimap(playerCenter, center, range, size);
        if (playerPoint?.visible) {
            this._drawLocalPlayer(ctx, playerPoint.x, playerPoint.y, normalizeMinimapHeading(this._forward));
        }
        ctx.restore();

        this._drawFrame(ctx, midpoint, size);
    }

    _setMarkers(markers) {
        this._markers = markers;
        this._refreshHover();
    }

    _canvasPoint(event) {
        const rect = this.canvas?.getBoundingClientRect?.();
        if (!rect || !Number.isFinite(event?.clientX) || !Number.isFinite(event?.clientY)) return null;
        return {
            x: event.clientX - (Number(rect.left) || 0),
            y: event.clientY - (Number(rect.top) || 0),
            clientX: event.clientX,
            clientY: event.clientY
        };
    }

    _onPointerMove(event) {
        const pointer = this._canvasPoint(event);
        if (!pointer) return;
        if (this._drag && this._matchesDragPointer(event)) {
            const size = this._canvasCssSize();
            if (!(size > 0)) return;
            const worldUnitsPerPixel = this._viewRange * 2 / size;
            this._pan.x = this._drag.panX - (pointer.x - this._drag.x) * worldUnitsPerPixel;
            this._pan.z = this._drag.panZ - (pointer.y - this._drag.y) * worldUnitsPerPixel;
            this._pointer = null;
            this._hoveredId = null;
            this._hideTooltip();
            event.preventDefault?.();
            event.stopPropagation?.();
            this._redrawNow();
            if (this.canvas?.style) this.canvas.style.cursor = 'grabbing';
            return;
        }
        this._pointer = pointer;
        this._refreshHover();
    }

    _onPointerDown(event) {
        if ((event?.button ?? 0) !== 0) return;
        const pointer = this._canvasPoint(event);
        if (!pointer) return;
        this._drag = {
            pointerId: event?.pointerId,
            x: pointer.x,
            y: pointer.y,
            panX: this._pan.x,
            panZ: this._pan.z
        };
        this.canvas?.setPointerCapture?.(event.pointerId);
        this._pointer = null;
        this._hoveredId = null;
        this._hideTooltip();
        event.preventDefault?.();
        event.stopPropagation?.();
        this._redrawNow();
        if (this.canvas?.style) this.canvas.style.cursor = 'grabbing';
    }

    _onPointerUp(event) {
        if (!this._drag || !this._matchesDragPointer(event)) return;
        if (event?.pointerId !== undefined && this.canvas?.hasPointerCapture?.(event.pointerId)) {
            this.canvas.releasePointerCapture?.(event.pointerId);
        }
        this._drag = null;
        const pointer = this._canvasPoint(event);
        if (pointer) this._pointer = pointer;
        this._refreshHover();
        event.preventDefault?.();
        event.stopPropagation?.();
    }

    _matchesDragPointer(event) {
        return this._drag?.pointerId === undefined
            || event?.pointerId === undefined
            || event.pointerId === this._drag.pointerId;
    }

    _onWheel(event) {
        const pointer = this._canvasPoint(event);
        const size = this._canvasCssSize();
        const delta = normalizeMinimapWheelDelta(event?.deltaY, event?.deltaMode, size);
        if (!pointer || !Number.isFinite(delta) || !delta || !(size > 0)) return;

        const horizontal = pointer.x / size * 2 - 1;
        const vertical = pointer.y / size * 2 - 1;
        if (!this._applyZoomDelta(delta, horizontal, vertical)) {
            event.preventDefault?.();
            event.stopPropagation?.();
            return;
        }

        this._pointer = pointer;
        event.preventDefault?.();
        event.stopPropagation?.();
        this._redrawNow();
    }

    _onDoubleClick(event) {
        const pointer = this._canvasPoint(event);
        this._resetView(pointer);
        event.preventDefault?.();
        event.stopPropagation?.();
    }

    _onKeyDown(event) {
        if (event?.altKey || event?.ctrlKey || event?.metaKey) return;
        const step = this._viewRange * KEYBOARD_PAN_FRACTION;
        let handled = true;
        switch (event?.key) {
            case 'ArrowLeft':
                this._pan.x -= step;
                break;
            case 'ArrowRight':
                this._pan.x += step;
                break;
            case 'ArrowUp':
                this._pan.z -= step;
                break;
            case 'ArrowDown':
                this._pan.z += step;
                break;
            case '+':
            case '=':
                this._zoomFromCenter(-ZOOM_STEP_DELTA);
                break;
            case '-':
            case '_':
                this._zoomFromCenter(ZOOM_STEP_DELTA);
                break;
            case 'Home':
            case '0':
                this._resetView();
                break;
            default:
                handled = false;
        }
        if (!handled) return;
        if (event.key.startsWith('Arrow')) {
            this._clearHover();
            this._redrawNow();
        }
        event.preventDefault?.();
        event.stopPropagation?.();
    }

    _zoomFromCenter(delta) {
        if (!this._applyZoomDelta(delta)) return false;
        this._clearHover();
        this._redrawNow();
        return true;
    }

    _applyZoomDelta(delta, horizontal = 0, vertical = 0) {
        const oldRange = this._viewRange;
        const newRange = Math.min(
            MAX_VIEW_RANGE,
            Math.max(MIN_VIEW_RANGE, oldRange * Math.exp(delta * ZOOM_SENSITIVITY))
        );
        if (newRange === oldRange) return false;
        // Keep the selected world point stationary while zooming.
        this._pan.x += horizontal * (oldRange - newRange);
        this._pan.z += vertical * (oldRange - newRange);
        this._viewRange = newRange;
        this._updateSubtitle();
        return true;
    }

    _resetView(pointer = null) {
        this._viewRange = MINIMAP_RANGE;
        this._pan.x = 0;
        this._pan.z = 0;
        this._pointer = pointer;
        this._hoveredId = null;
        this._hideTooltip();
        this._updateSubtitle();
        this._redrawNow();
    }

    _canvasCssSize() {
        const rect = this.canvas?.getBoundingClientRect?.();
        return Math.max(0, Number(rect?.width) || Number(this.canvas?.clientWidth) || 0);
    }

    _redrawNow() {
        this._elapsed = UPDATE_INTERVAL;
        this.update(0);
    }

    _updateSubtitle() {
        this.widgetManager?.setSubtitle?.(
            MINIMAP_WIDGET_ID,
            `${Math.round(this._viewRange * 2)} units across · north up`
        );
    }

    /**
     * Resolve what the pointer is over from the markers of the last frame, so
     * the label keeps up with objects (and people) that move underneath it.
     */
    _refreshHover() {
        const marker = this._pointer
            ? findMinimapMarkerAt(this._markers, this._pointer.x, this._pointer.y)
            : null;
        this._hoveredId = marker?.entityId || null;
        if (this.canvas?.style) this.canvas.style.cursor = marker ? 'pointer' : '';
        if (!marker) {
            this._hideTooltip();
            return;
        }
        this._showTooltip(marker, this._pointer.clientX, this._pointer.clientY);
    }

    _clearHover() {
        this._pointer = null;
        this._hoveredId = null;
        if (this.canvas?.style) this.canvas.style.cursor = '';
        this._hideTooltip();
    }

    _onContextMenu(event) {
        const pointer = this._canvasPoint(event);
        const marker = pointer
            ? findMinimapMarkerAt(this._markers, pointer.x, pointer.y)
            : null;
        // Empty map space keeps the widget's own placement menu.
        if (!marker) return;

        event.preventDefault?.();
        event.stopPropagation?.();
        this._hideTooltip();
        // The same event every other surface raises, so objects, files, and
        // people get their usual menus instead of a minimap-only subset.
        this.grid.modules.emit?.('entity:rightclicked', {
            entityId: marker.entityId,
            screenX: pointer.clientX,
            screenY: pointer.clientY,
            source: 'minimap'
        });
    }

    _ensureTooltip() {
        if (this.tooltip?.parentNode) return this.tooltip;
        const tooltip = document.createElement('div');
        tooltip.className = 'grid-minimap__tooltip';
        tooltip.setAttribute('role', 'status');
        tooltip.hidden = true;

        const swatch = document.createElement('span');
        swatch.className = 'grid-minimap__tooltip-swatch';
        const name = document.createElement('span');
        name.className = 'grid-minimap__tooltip-name';
        const meta = document.createElement('span');
        meta.className = 'grid-minimap__tooltip-meta';
        tooltip.append(swatch, name, meta);

        document.body.appendChild(tooltip);
        this.tooltip = tooltip;
        this._tooltipParts = { swatch, name, meta };
        return tooltip;
    }

    _showTooltip(marker, clientX, clientY) {
        const tooltip = this._ensureTooltip();
        const { swatch, name, meta } = this._tooltipParts;
        swatch.style.background = MARKER_COLORS[marker.kind] || MARKER_COLORS.object;
        name.textContent = marker.label;
        meta.textContent = marker.meta || '';
        meta.hidden = !marker.meta;
        tooltip.hidden = false;

        const rect = tooltip.getBoundingClientRect?.() || { width: 0, height: 0 };
        const viewWidth = Number(globalThis.window?.innerWidth) || 0;
        const viewHeight = Number(globalThis.window?.innerHeight) || 0;
        let x = clientX + TOOLTIP_OFFSET;
        let y = clientY + TOOLTIP_OFFSET;
        // Bottom-right is the minimap's default home, so flip rather than clamp.
        if (viewWidth && x + rect.width > viewWidth - 8) x = clientX - TOOLTIP_OFFSET - rect.width;
        if (viewHeight && y + rect.height > viewHeight - 8) y = clientY - TOOLTIP_OFFSET - rect.height;
        tooltip.style.left = `${Math.max(8, x)}px`;
        tooltip.style.top = `${Math.max(8, y)}px`;
    }

    _hideTooltip() {
        if (!this.tooltip) return;
        this.tooltip.hidden = true;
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

    _drawGrid(ctx, center, range, size) {
        const pixelsPerUnit = size / (range * 2);
        const minX = center.x - range;
        const maxX = center.x + range;
        const minZ = center.z - range;
        const maxZ = center.z + range;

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

    _drawMarker(ctx, { entity, kind, point }) {
        ctx.save();
        ctx.translate(point.x, point.y);

        if (this._hoveredId && entity?.id === this._hoveredId) {
            ctx.beginPath();
            ctx.arc(0, 0, MINIMAP_HIT_RADIUS, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
            ctx.lineWidth = 1.5;
            ctx.stroke();
        }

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

    _drawLocalPlayer(ctx, x, y, heading) {
        const perpendicular = { x: -heading.y, y: heading.x };
        ctx.save();
        ctx.translate(x, y);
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
                cursor: grab;
                touch-action: none;
                user-select: none;
            }
            .grid-minimap__canvas:focus-visible {
                outline: 2px solid rgba(165, 180, 252, 0.9);
                outline-offset: 2px;
            }
            .grid-minimap__controls {
                display: flex;
                justify-content: center;
                gap: 6px;
                margin-top: 8px;
            }
            .grid-minimap__control {
                min-width: 28px;
                height: 24px;
                padding: 0 8px;
                color: rgba(255, 255, 255, 0.82);
                font: 600 14px/1 Inter, system-ui, sans-serif;
                background: rgba(255, 255, 255, 0.06);
                border: 1px solid rgba(255, 255, 255, 0.12);
                border-radius: 6px;
                cursor: pointer;
            }
            .grid-minimap__control:hover {
                color: #ffffff;
                background: rgba(129, 140, 248, 0.2);
                border-color: rgba(165, 180, 252, 0.4);
            }
            .grid-minimap__control:focus-visible {
                outline: 2px solid rgba(165, 180, 252, 0.9);
                outline-offset: 1px;
            }
            .grid-minimap__tooltip {
                position: fixed;
                z-index: 99990;
                display: flex;
                align-items: baseline;
                gap: 7px;
                max-width: 260px;
                padding: 6px 10px;
                box-sizing: border-box;
                color: #f4f4f5;
                font: 12px/1.35 Inter, system-ui, sans-serif;
                background: rgba(13, 15, 23, 0.94);
                border: 1px solid rgba(255, 255, 255, 0.12);
                border-radius: 8px;
                box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
                pointer-events: none;
                white-space: nowrap;
                overflow: hidden;
            }
            .grid-minimap__tooltip[hidden] { display: none; }
            .grid-minimap__tooltip-swatch {
                flex: 0 0 auto;
                align-self: center;
                width: 7px;
                height: 7px;
                border-radius: 2px;
                box-shadow: 0 0 6px currentColor;
            }
            .grid-minimap__tooltip-name {
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                font-weight: 600;
            }
            .grid-minimap__tooltip-meta {
                flex: 0 0 auto;
                color: rgba(255, 255, 255, 0.55);
                font-size: 10px;
            }
            .grid-minimap__tooltip-meta[hidden] { display: none; }
            .grid-minimap__legend {
                display: flex;
                flex-wrap: wrap;
                justify-content: center;
                gap: 4px 10px;
                margin-top: 6px;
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
