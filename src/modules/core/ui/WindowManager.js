// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { createWindowRenderer } from './WindowRenderer.js';
import { CSS3DObject } from 'three/addons/renderers/CSS3DRenderer.js';
import { WINDOW_WORLD_SCALE } from '../entities/default/WindowEntity.js';
import {
    DEFAULT_MAXIMIZE_WINDOWS_EDGE_TO_EDGE,
    MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING,
    normalizeMaximizeWindowsEdgeToEdge
} from './WindowPreferences.js';
import { appendIconLabel, setGridIcon } from './icons/GridIcon.js';
import { isTabStripElement, scrollTabStripByWheel } from './TabStripScroll.js';

export const PRIVATE_WINDOW_ANCHOR_KIND = 'core:private-window';
// Punch meshes render only on this layer, enabled solely on the main render
// camera each frame (core.scene renderFrame). Offscreen renders that reuse
// the shared scene — reflection probes, minimap, world-save previews — never
// enable it, so they keep real pixels instead of alpha-0 window holes.
export const PLACED_WINDOW_PUNCH_LAYER = 30;
const PRIVATE_WINDOW_RECORDS_KEY = 'privateWindowPlacements:v1';
const MIN_WINDOW_PLACEMENT_DISTANCE = 3.5;
const WINDOW_PLACEMENT_MARGIN = 1.15;
const DESKTOP_WINDOW_MARGIN = 20;
// How long the element size must hold still before a placed window commits it.
// Long enough that a resize drag is one commit rather than one per frame, short
// enough that letting go feels like it took effect.
const WINDOW_RESIZE_COMMIT_DELAY = 200;
const WINDOW_EDGE_RESIZE_HANDLE_SIZE = 7;
// Electron guests need measured clearance from a press target or Chromium
// reroutes the subsequent motion into the guest process.
const ELECTRON_GUEST_RESIZE_CLEARANCE = 9;
const WINDOW_BODY_VERTICAL_PADDING = ELECTRON_GUEST_RESIZE_CLEARANCE + 1;
// How far a corner reaches along each edge it meets. Edge strips leave this
// inset for our corner grips and Chromium's native bottom-right resizer.
const WINDOW_CORNER_RESIZE_HANDLE_REACH =
    WINDOW_EDGE_RESIZE_HANDLE_SIZE + ELECTRON_GUEST_RESIZE_CLEARANCE;
const PLACED_WINDOW_HEADER_GAP = 8;
// A minimized box is a click target first and a draggable second, so a press
// only becomes a drag once it has clearly outrun a click.
const MINIMIZED_DRAG_THRESHOLD = 4;
// The box geometry the stylesheet below is written from. Dragging measures the
// live element and only falls back to these, but the parked-box clamp and the
// bottom-row band have to agree with the sheet either way.
const MINIMIZED_BOX_WIDTH = 220;
const MINIMIZED_BOX_HEIGHT = 36;
const MINIMIZED_DOCK_INSET = 12;
// How far above the bottom edge a dragged box still counts as "on the bottom
// bar" and lands back in the shared row. Deep enough that letting go anywhere
// near the row docks, shallow enough that the rest of the screen is free
// placement. Grows with the row when boxes wrap onto several lines.
const MINIMIZED_DOCK_BAND = 96;
const PLACED_WINDOW_OCCLUSION_INTERVAL_SECONDS = 0.25;
const PLACED_WINDOW_OCCLUSION_EPSILON = 0.001;
const PLACED_WINDOW_OCCLUSION_ALPHA_EPSILON = 0.01;
const PLACED_WINDOW_PARTICLE_ALPHA_EPSILON = 0.001;
const GRID_PARTICLE_SIZE_SCALE = 300;
const GRID_PARTICLE_NAME_PREFIX = 'grid-particle-effect:';
const WORLD_SURFACE_COMPOSITING_OVERLAY = 'overlay';
const WORLD_SURFACE_COMPOSITING_OPAQUE_PUNCH = 'opaque-punch';
// Matches the .grid-window chrome's border-radius so the punch-through
// silhouette follows the frame's rounded corners.
const PLACED_WINDOW_CORNER_RADIUS_PIXELS = 6;
const REFUSE_WINDOW_DUPLICATION = () => null;

function isPlainParamsObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function haveSameSerializedParams(left, right) {
    try {
        return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
    } catch {
        return false;
    }
}

function finiteDimension(...values) {
    for (const value of values) {
        const numeric = Number(value);
        if (Number.isFinite(numeric) && numeric > 0) return numeric;
    }
    return 1;
}

function placedWindowPixelSize(win, entity) {
    return {
        width: finiteDimension(
            win?.el?.offsetWidth,
            win?.el?.clientWidth,
            entity?.data?.width,
            win?.desktopWidth,
            260
        ),
        height: finiteDimension(
            win?.el?.offsetHeight,
            win?.el?.clientHeight,
            entity?.data?.height,
            win?.desktopHeight,
            180
        )
    };
}

// A world surface's element is authored with explicit pixel dimensions
// (Media Screen frames, World UI documents), but layout may not have run
// before the CSS3D renderer first adopts it — fall back to the inline style.
function worldSurfacePixelSize(surface) {
    const element = surface?.element;
    return {
        width: finiteDimension(
            element?.offsetWidth,
            element?.clientWidth,
            Number.parseFloat(element?.style?.width)
        ),
        height: finiteDimension(
            element?.offsetHeight,
            element?.clientHeight,
            Number.parseFloat(element?.style?.height)
        )
    };
}

function normalizeWorldSurfaceCompositingMode(mode) {
    return mode === WORLD_SURFACE_COMPOSITING_OPAQUE_PUNCH
        ? WORLD_SURFACE_COMPOSITING_OPAQUE_PUNCH
        : WORLD_SURFACE_COMPOSITING_OVERLAY;
}

function isGaussianSplatSource(object) {
    return !!object?.userData?.gridGaussianSplat
        && object.userData?.gridGaussianSplatRenderer !== true;
}

// Rounded-rectangle silhouette for a placed window's punch-through mesh,
// authored in CSS pixel units in the window's local plane (the CSS3DObject
// maps one geometry unit to one element pixel before world scaling).
function createPlacedWindowPunchGeometry(width, height, radius = PLACED_WINDOW_CORNER_RADIUS_PIXELS) {
    const w = Math.max(1, Number(width) || 1);
    const h = Math.max(1, Number(height) || 1);
    const r = THREE.MathUtils.clamp(Number(radius) || 0, 0, Math.min(w, h) / 2);
    const shape = new THREE.Shape();
    const x = -w / 2;
    const y = -h / 2;
    shape.moveTo(x + r, y);
    shape.lineTo(x + w - r, y);
    if (r > 0) shape.absarc(x + w - r, y + r, r, -Math.PI / 2, 0, false);
    shape.lineTo(x + w, y + h - r);
    if (r > 0) shape.absarc(x + w - r, y + h - r, r, 0, Math.PI / 2, false);
    shape.lineTo(x + r, y + h);
    if (r > 0) shape.absarc(x + r, y + h - r, r, Math.PI / 2, Math.PI, false);
    shape.lineTo(x, y + r);
    if (r > 0) shape.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5, false);
    return new THREE.ShapeGeometry(shape, 8);
}

export function clampDesktopWindowPosition({
    x,
    y,
    width,
    height,
    viewportWidth = window.innerWidth,
    viewportHeight = window.innerHeight,
    margin = DESKTOP_WINDOW_MARGIN
} = {}) {
    const finite = (value, fallback) => Number.isFinite(Number(value))
        ? Number(value)
        : fallback;
    const safeMargin = Math.max(0, finite(margin, DESKTOP_WINDOW_MARGIN));
    const panelWidth = Math.max(1, finite(width, 260));
    const panelHeight = Math.max(1, finite(height, 200));
    const screenWidth = Math.max(1, finite(viewportWidth, panelWidth));
    const screenHeight = Math.max(1, finite(viewportHeight, panelHeight));
    const minX = Math.min(safeMargin, Math.max(0, screenWidth - panelWidth));
    const minY = Math.min(safeMargin, Math.max(0, screenHeight - panelHeight));
    const maxX = Math.max(minX, screenWidth - panelWidth - safeMargin);
    const maxY = Math.max(minY, screenHeight - panelHeight - safeMargin);

    return {
        x: THREE.MathUtils.clamp(finite(x, minX), minX, maxX),
        y: THREE.MathUtils.clamp(finite(y, minY), minY, maxY)
    };
}

// Above the grid surface, below floor ink (0.01 world units).
const FLATLAND_WINDOW_HEIGHT = 0.005;

function placedWindowDistance(rect, camera) {
    const width = Math.max(1, Number(rect?.width) || 260) * WINDOW_WORLD_SCALE;
    const height = Math.max(1, Number(rect?.height) || 180) * WINDOW_WORLD_SCALE;
    const halfWidth = width / 2;
    const halfHeight = height / 2;
    const fov = THREE.MathUtils.degToRad(
        Number.isFinite(Number(camera?.fov)) ? Number(camera.fov) : 75
    );
    const tanHalfVertical = Math.max(0.01, Math.tan(fov / 2));
    const aspect = Number(camera?.aspect) > 0
        ? Number(camera.aspect)
        : Math.max(0.01, window.innerWidth / Math.max(1, window.innerHeight));
    const tanHalfHorizontal = tanHalfVertical * aspect;

    // Placed windows stay upright, so a pitched camera sees the top or
    // bottom edge closer than the center. Include that depth skew when
    // choosing a distance, then leave a margin around the full panel so its
    // title bar and resize handle both begin inside the viewport.
    const direction = new THREE.Vector3();
    camera.getWorldDirection(direction);
    const verticalProjection = Math.sqrt(Math.max(0, 1 - direction.y ** 2));
    const depthSkew = halfHeight * Math.abs(direction.y);
    const verticalFit = depthSkew + halfHeight * verticalProjection / tanHalfVertical;
    const horizontalFit = depthSkew + halfWidth / tanHalfHorizontal;

    return Math.max(
        MIN_WINDOW_PLACEMENT_DISTANCE,
        Math.max(verticalFit, horizontalFit) * WINDOW_PLACEMENT_MARGIN
    );
}

function projectedWindowBounds(position, rect, camera) {
    const viewportWidth = Math.max(1, window.innerWidth);
    const viewportHeight = Math.max(1, window.innerHeight);
    const forward = new THREE.Vector3();
    camera.getWorldDirection(forward);
    const depth = position.clone().sub(camera.position).dot(forward);
    if (!(depth > 0)) return null;

    const fov = THREE.MathUtils.degToRad(
        Number.isFinite(Number(camera?.fov)) ? Number(camera.fov) : 75
    );
    const pixelsPerWorldUnit = viewportHeight /
        (2 * depth * Math.max(0.01, Math.tan(fov / 2)));
    const center = position.clone().project(camera);
    const width = Math.max(1, Number(rect?.width) || 260) *
        WINDOW_WORLD_SCALE * pixelsPerWorldUnit;
    const height = Math.max(1, Number(rect?.height) || 180) *
        WINDOW_WORLD_SCALE * pixelsPerWorldUnit;
    const centerX = (center.x + 1) * viewportWidth / 2;
    const centerY = (1 - center.y) * viewportHeight / 2;

    return {
        left: centerX - width / 2,
        right: centerX + width / 2,
        top: centerY - height / 2,
        bottom: centerY + height / 2,
        width,
        height,
        pixelsPerWorldUnit
    };
}

/**
 * WindowManager - consistent floating windows for modules.
 *
 * ui.api.createWindow({ title, content, x, y, width, resizable,
 * placeable, privatePlacement }) returns a
 * handle. Every window gets the same chrome: a draggable title bar, focus
 * z-ordering, optional edge/native-corner resize handles, minimize and close buttons,
 * and a cube-shaped toggle that places the window into 3D space as a
 * core:window entity — synced like any other entity, so other users see it
 * (as a titled placeholder panel). Minimized desktop windows become compact
 * standalone boxes along the bottom edge; there is deliberately no taskbar.
 * Those boxes are draggable: within the bottom row they reorder, and dragged
 * out of it they park anywhere on screen and stay there across restores.
 * The placing user keeps the live window, anchored to the entity; dragging
 * its title bar then moves the entity through the normal entity-drag tools.
 */
export class WindowManager {
    constructor(grid) {
        this.grid = grid;
        this.windows = new Set();
        this.zCounter = 9000;

        // Registered content builders: kind -> (params, context) => create()
        // options. Adoption passes the anchor entity in context so builders
        // with privacy boundaries can validate authoritative entity data
        // instead of trusting serializable params alone.
        // Public placements store kind+params on the anchor. Private
        // placements instead keep reconstruction data in profile-scoped
        // storage keyed by entity id; peers receive only a generic anchor.
        this.kinds = new Map();
        // Some public window params name a live resource rather than passive
        // presentation state. Those kinds can provide a copy transform so the
        // generic entity duplicator does not alias one resource from two
        // anchors. Kept separate so `kinds` remains the long-standing
        // kind -> builder registry used by reload state and tests.
        this.kindDuplicateParams = new Map();
        this.privatePlacementRecords = new Map();
        this._placing = false; // suppress self-adoption during _toggle3D

        // CSS3D layers (created lazily on first place-in-world or world
        // surface). Placed windows and explicitly opaque world surfaces live
        // behind the transparent WebGL canvas and reveal themselves through
        // matching depth-tested punch meshes. Arbitrary DOM defaults to a
        // separate overlay so translucent pixels blend with the real scene
        // instead of exposing the page background through a rectangular hole.
        this.cssUnderlayRenderer = null;
        this.cssUnderlayScene = null;
        // Lightweight harnesses may inject only one scene; the scene helpers
        // retain a fallback for those partial fakes.
        this.cssRenderer = null;
        this.cssScene = null;
        this.worldSurfaces = new Set();

        // 'behind' composites windows under the punched canvas. 'overlay'
        // stacks the window layer above the canvas again whenever the frame
        // goes through the post-process composer (which may not preserve
        // destination alpha) or WebXR presents the scene.
        this.windowLayerMode = 'behind';
        // Punch materials keyed by THREE side constant: windows and
        // double-sided surfaces share the DoubleSide material; single-sided
        // surfaces need FrontSide so no hole opens behind their hidden
        // backface (the scene must keep its real pixels there).
        this.placedWindowPunchMaterials = new Map();

        // Input routing: while the pointer rests on a visible (unoccluded)
        // window pixel the canvas drops pointer-events so the browser
        // delivers fully native events to the DOM under it; everywhere else
        // the canvas keeps world input. The forwarding path below remains as
        // a backstop when Chromium's transformed-DOM hit test misses.
        this.placedWindowRaycaster = new THREE.Raycaster();
        this.placedWindowCameraPosition = new THREE.Vector3();
        this.placedWindowInverseMatrix = new THREE.Matrix4();
        this.placedWindowLocalOrigin = new THREE.Vector3();
        this.placedWindowLocalDirection = new THREE.Vector3();
        this.placedWindowLocalPoint = new THREE.Vector3();
        this.placedWindowWorldPoint = new THREE.Vector3();
        this.placedWindowTextureSampleUv = new THREE.Vector2();
        this.placedWindowPointViewportSize = new THREE.Vector2();
        this.placedWindowPointLocalPosition = new THREE.Vector3();
        this.placedWindowPointWorldPosition = new THREE.Vector3();
        this.placedWindowPointViewPosition = new THREE.Vector3();
        this.placedWindowPointProjectedPosition = new THREE.Vector3();
        this.placedWindowPresentationMatrix = new THREE.Matrix4();
        this.placedWindowOcclusionElapsed = PLACED_WINDOW_OCCLUSION_INTERVAL_SECONDS;
        this.placedWindowOcclusionDirty = true;
        this.placedWindowOcclusionScene = null;
        this.placedWindowOcclusionLayerMask = null;
        this.placedWindowOcclusionCandidates = [];
        this.placedWindowOcclusionHits = [];
        this.placedWindowTraversalStack = [];
        this.placedWindowOcclusionSampleCanvas = null;
        this.placedWindowOcclusionSampleContext = null;
        this.placedWindowUnsampleableTextureSources = new WeakSet();
        this.fallbackCanvas = null;
        this.fallbackWindowListeners = null;
        this.forwardingPlacedWindowEvent = false;
        this.activeFallbackTarget = null;
        this.placedWindowPointer = { x: null, y: null };
        this.canvasPointerEventsSuppressed = false;
        this.canvasPointerEventsPrevious = '';
        this.canvasStackingPrevious = null;

        // Invisible flex layout for minimized-window boxes. It is created
        // lazily and removed again when the final box is restored or closed,
        // so the UI never gains a visible taskbar/background strip. Boxes the
        // user dragged off the bottom edge stay in it as fixed-position
        // children, out of the flex flow but under the same lifetime.
        this.minimizedDock = null;
        // The in-flight minimized-box drag: { win, cancel }. Only one pointer
        // gesture can own a box at a time, and closing that window (or tearing
        // the manager down) has to end the gesture with it.
        this.minimizedDrag = null;
        // Only one touch/pen can own a desktop title-bar drag at a time.
        this.windowTouchDrag = null;
        this.styleEl = null;
        this.maximizeWindowsEdgeToEdge = DEFAULT_MAXIMIZE_WINDOWS_EDGE_TO_EDGE;
        this.maximizeWindowSettingRevision = 0;
    }

    // previousKinds: window-kind registry carried across a ui hot reload,
    // so kinds registered by OTHER modules (e.g. core.network's panels)
    // survive; this module's own components re-register theirs fresh.
    init(previousKinds = null, previousKindDuplicateParams = null) {
        if (previousKinds) {
            for (const [kind, builder] of previousKinds) {
                this.kinds.set(kind, builder);
            }
        }
        if (previousKindDuplicateParams) {
            for (const [kind, duplicateParams] of previousKindDuplicateParams) {
                // Keep fail-closed tombstones even while their producer is
                // unloaded. Placed anchors outlive kind builders, and copying
                // one during that gap must not alias a live session/resource.
                if (typeof duplicateParams === 'function') {
                    this.kindDuplicateParams.set(kind, duplicateParams);
                }
            }
        }

        this.grid.modules.on('entity:removed', ({ id, reason }) => {
            this.placedWindowOcclusionDirty = true;
            for (const win of this.windows) {
                if (win.entityId !== id) continue;
                // A layer unload or world replacement removes an anchor only
                // from the current runtime. Discard the live surface and keep
                // its owner-local reconstruction record so the persisted
                // anchor can be adopted once when it is loaded again.
                if (reason === 'layer-unload'
                    || reason?.startsWith?.('world-save')
                    || reason?.startsWith?.('remote-world-save')
                    || reason?.startsWith?.('remote-layer-sync')) {
                    this._discard(win);
                    continue;
                }
                // Your own retracted/deleted window returns to the desktop;
                // an adopted view of someone else's window just goes away.
                if (win.ownsEntity) {
                    if (win.privatePlacement) this._forgetPrivatePlacement(id);
                    this._restoreTo2D(win);
                }
                else this._discard(win);
            }
        });

        this.grid.modules.on('entity:spawned', ({ entity }) => {
            this.placedWindowOcclusionDirty = true;
            if (entity?.type === 'core:window') this._maybeAdopt(entity);
        });

        this.grid.modules.on('entity:implementation-replaced', ({ id, entity }) => {
            this.placedWindowOcclusionDirty = true;
            if (entity?.type !== 'core:window') return;
            if (!entity.isUnavailableType) {
                this._maybeAdopt(entity);
                return;
            }
            for (const win of this.windows) {
                if (win.entityId !== id) continue;
                if (win.ownsEntity) this._restoreTo2D(win);
                else this._discard(win);
            }
        });

        this.grid.modules.on('component:changed', () => {
            this.placedWindowOcclusionDirty = true;
        });

        this.grid.modules.on('scene:before-render', ({ camera, deltaTime } = {}) => {
            this._syncWorldDomFrame(camera, deltaTime);
        });

        this._onResize = () => {
            this.cssRenderer?.setSize(window.innerWidth, window.innerHeight);
            this.cssUnderlayRenderer?.setSize(window.innerWidth, window.innerHeight);
            for (const win of this.windows) {
                // A maximized window tracks the viewport rather than being
                // clamped to it, or it would keep its old size and stop looking
                // maximized once the viewport changed.
                if (win.preMaximize !== null && !win.entityId && !win.minimized) {
                    this._applyMaximizedRect(win);
                    continue;
                }
                // A box parked away from the bottom bar is positioned in
                // viewport coordinates, so a shrinking viewport can strand it
                // off-screen exactly like an unclamped window.
                if (win.minimized) this._clampFreeMinimizedBox(win);
                this._clampDesktopWindow(win);
            }
        };
        window.addEventListener('resize', this._onResize);

        const loadedSettingRevision = this.maximizeWindowSettingRevision;
        Promise.resolve(
            this.grid.modules.get('core.storage')?.api?.getUserSettings?.()
        ).then((settings) => {
            if (this._destroyed
                || this.maximizeWindowSettingRevision !== loadedSettingRevision) return;
            this._setMaximizeWindowsEdgeToEdge(
                settings?.[MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING]
            );
        }).catch(() => {});
        this.grid.modules.on('settings:changed', ({ key, value } = {}) => {
            if (key !== MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING) return;
            this.maximizeWindowSettingRevision++;
            this._setMaximizeWindowsEdgeToEdge(value);
        });

        // Capture phase so the world (camera zoom, drag distance) never
        // sees wheel input aimed at a placed window.
        this._onGlobalWheel = this._onGlobalWheel.bind(this);
        window.addEventListener('wheel', this._onGlobalWheel, { passive: false, capture: true });

        this._onWindowBlur = () => this._clearPlacedWindowInputRoutes();
        this._onVisibilityChange = () => {
            if (document.hidden === true || document.visibilityState === 'hidden') {
                this.windowTouchDrag?.cancel();
                this._clearPlacedWindowInputRoutes();
            }
        };
        window.addEventListener('blur', this._onWindowBlur);
        document.addEventListener?.('visibilitychange', this._onVisibilityChange);

    }

    // Called after core.ui's own window producers have registered fresh
    // builders. Deferring this scan prevents a hot reload from rebuilding a
    // placed window with a stale core.ui closure carried in previousKinds;
    // foreign builders remain valid and are restored by this final pass.
    restore() {
        const entities = this.grid.modules.get('core.entities');
        for (const entity of entities?.api?.getAll?.() || []) {
            if (entity.type === 'core:window') this._maybeAdopt(entity);
        }
    }

    getDiagnostics() {
        const windows = [...this.windows].map((win, index) => {
            const state = win.entityId
                ? 'placed'
                : win.minimized
                    ? 'minimized'
                    : win.preMaximize !== null
                        ? 'maximized'
                        : 'desktop';
            return {
                id: win.entityId || `desktop-${index + 1}`,
                title: String(win.title || 'Window'),
                kind: String(win.kind || 'unregistered'),
                state,
                entityId: win.entityId || null,
                visible: win.el?.hidden !== true && !win.minimized,
                placeable: win.placeable === true,
                resizable: win.resizable === true,
                privatePlacement: win.privatePlacement === true
            };
        });
        return {
            registeredKinds: this.kinds.size,
            worldSurfaces: this.worldSurfaces.size,
            layerMode: this.windowLayerMode,
            windows
        };
    }

    captureDesktopSession() {
        const records = [];
        let size = 0;
        const windows = [...this.windows].sort((a, b) =>
            (Number(a.el.style.zIndex) || 0) - (Number(b.el.style.zIndex) || 0));
        for (const win of windows) {
            if (win.entityId || !this.kinds.has(win.kind) || records.length >= 64) continue;
            try {
                const rect = win.el.getBoundingClientRect();
                const base = win.preMaximize || win.el.style;
                const record = JSON.parse(JSON.stringify({
                    kind: win.kind, params: win.params || {},
                    state: win.captureReloadState?.(),
                    x: parseFloat(base.left) || 0, y: parseFloat(base.top) || 0,
                    width: parseFloat(base.width) || rect.width || win.desktopWidth,
                    height: parseFloat(base.height) || rect.height || win.desktopHeight,
                    minimized: win.minimized, maximized: win.preMaximize !== null,
                    minimizedFreePosition: win.minimizedFreePosition,
                    privatePlacement: win.privatePlacement,
                    scrollTop: win.body.scrollTop || 0
                }));
                // A broken or oversized producer must not cost other windows.
                const length = JSON.stringify(record).length;
                if (length <= 32 * 1024 && size + length <= 240 * 1024) {
                    records.push(record);
                    size += length;
                }
            } catch { /* non-serializable producer: skip */ }
        }
        return records;
    }

    restoreDesktopSession(records) {
        if (!Array.isArray(records)) return;
        const existing = [...this.windows].filter(win => !win.entityId);
        for (const record of records.slice(0, 64)) {
            try {
                if (!record || !isPlainParamsObject(record.params)) continue;
                const builder = this.kinds.get(record.kind);
                if (!builder) continue;
                const { x, y, width, height } = record;
                if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) continue;
                // A producer may already open a default window on boot. Match
                // each once, while still allowing several windows of one kind.
                const index = existing.findIndex(win => win.kind === record.kind
                    && haveSameSerializedParams(win.params || {}, record.params));
                let win = index < 0 ? null : existing.splice(index, 1)[0];
                if (!win) {
                    const options = builder(record.params, { restoring: true, reloadState: record.state });
                    if (!options) continue;
                    win = this.create({ ...options, kind: record.kind, params: record.params,
                        x, y, width, height, privatePlacement: record.privatePlacement === true });
                } else {
                    if (win.minimized) this._restoreMinimized(win, { focus: false });
                    if (win.preMaximize) this._toggleMaximize(win, { maximized: false });
                    Object.assign(win.el.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
                    this._clampDesktopWindow(win);
                }
                this._activate(win);
                if (record.maximized === true) this._toggleMaximize(win, { maximized: true });
                const freePosition = record.minimizedFreePosition;
                win.minimizedFreePosition = freePosition
                    && Number.isFinite(freePosition.x) && Number.isFinite(freePosition.y)
                    ? { x: freePosition.x, y: freePosition.y }
                    : null;
                if (record.minimized === true) this._minimize(win);
                win.body.scrollTop = Math.max(0, Number(record.scrollTop) || 0);
            } catch (error) {
                console.warn('[Windows] Could not restore a desktop window:', error);
            }
        }
    }

    destroy() {
        this._destroyed = true;

        this.minimizedDrag?.cancel();
        this.windowTouchDrag?.cancel();
        this._bindPlacedWindowFallbackCanvas(null);

        for (const surface of [...this.worldSurfaces]) surface.destroy();

        // Placed-in-world windows keep their anchor entities (they persist
        // and are re-adopted on the next load); only the live views and
        // desktop windows are torn down.
        for (const win of [...this.windows]) {
            if (win.entityId) this._detach(win);
            else this._discard(win);
        }

        if (this._onResize) {
            window.removeEventListener('resize', this._onResize);
            this._onResize = null;
        }
        if (this._onGlobalWheel) {
            window.removeEventListener('wheel', this._onGlobalWheel, { passive: false, capture: true });
            this._onGlobalWheel = null;
        }
        if (this._onWindowBlur) {
            window.removeEventListener('blur', this._onWindowBlur);
            this._onWindowBlur = null;
        }
        if (this._onVisibilityChange) {
            document.removeEventListener?.('visibilitychange', this._onVisibilityChange);
            this._onVisibilityChange = null;
        }
        this.cssRenderer?.domElement?.remove();
        this.cssRenderer = null;
        this.cssScene = null;
        this.cssUnderlayRenderer?.domElement?.remove();
        this.cssUnderlayRenderer = null;
        this.cssUnderlayScene = null;
        this.placedWindowOcclusionCandidates.length = 0;
        this.placedWindowOcclusionHits.length = 0;
        this.placedWindowTraversalStack.length = 0;
        for (const material of this.placedWindowPunchMaterials.values()) material.dispose?.();
        this.placedWindowPunchMaterials.clear();
        this.placedWindowOcclusionSampleCanvas = null;
        this.placedWindowOcclusionSampleContext = null;
        this.placedWindowUnsampleableTextureSources = new WeakSet();
        this.minimizedDock?.remove();
        this.minimizedDock = null;
        this.styleEl?.remove();
        this.styleEl = null;
        this.kinds.clear();
        this.kindDuplicateParams.clear();
    }

    registerKind(kind, builder, options = null) {
        let duplicateParams = null;
        let invalidDuplicateParams = false;
        // The historical API accepted only kind+builder, so tolerate null and
        // unrelated legacy extra arguments. Once an options object explicitly
        // names a policy, though, an invalid value must refuse duplication
        // instead of silently restoring the unsafe copy-by-alias behavior.
        if (options && (typeof options === 'object' || typeof options === 'function')) {
            try {
                duplicateParams = options.duplicateParams;
                invalidDuplicateParams = duplicateParams != null
                    && typeof duplicateParams !== 'function';
            } catch {
                invalidDuplicateParams = true;
            }
        }

        this.kinds.set(kind, builder);
        if (typeof duplicateParams === 'function') {
            this.kindDuplicateParams.set(kind, duplicateParams);
        } else if (invalidDuplicateParams) {
            this.kindDuplicateParams.set(kind, REFUSE_WINDOW_DUPLICATION);
        } else {
            this.kindDuplicateParams.delete(kind);
        }

        // Adopt placed window entities of this kind that have no live view
        // yet — after the registering module hot-reloads, the entities are
        // still in the world but their windows were torn down. (At boot
        // core.entities loads later, so this scan is a harmless no-op.)
        const entities = this.grid.modules.get('core.entities');
        for (const entity of entities?.api?.getAll?.() || []) {
            const entityKind = entity.data?.private === true
                ? this._getPrivatePlacement(entity.id)?.kind
                : entity.data?.kind;
            if (entity.type === 'core:window' && entityKind === kind) {
                this._maybeAdopt(entity);
            }
        }

        // Disposer for the registering module's unload: closes this kind's
        // desktop windows and detaches placed views (placeholders stay).
        return () => {
            // core.ui can hot-swap while the registering module stays alive.
            // Resolve the current manager so this disposer never mutates the
            // destroyed manager it originally closed over.
            const manager = this.grid.modules.get('core.ui')?.windowManager || this;
            if (manager.kinds.get(kind) !== builder) return;
            manager.kinds.delete(kind);
            if (manager.kindDuplicateParams.has(kind)) {
                manager.kindDuplicateParams.set(kind, REFUSE_WINDOW_DUPLICATION);
            }
            for (const win of [...manager.windows]) {
                if (win.kind !== kind) continue;
                if (win.entityId) manager._detach(win);
                else manager._discard(win);
            }
        };
    }

    /**
     * Return replacement params for a newly duplicated public window anchor.
     * `undefined` means the kind has no special policy; `null` vetoes a copy.
     * A registered policy must return JSON-serializable object params so a
     * module cannot accidentally put live DOM/session state on the entity.
     */
    duplicateWindowParams(kind, params, context = {}) {
        const duplicateParams = this.kindDuplicateParams.get(kind);
        if (!duplicateParams) return undefined;
        let replacement;
        try {
            replacement = duplicateParams(params, context);
            // This duplication seam is deliberately synchronous. Treat a
            // thenable as an invalid policy result, and observe native Promise
            // rejection so a mistaken async callback cannot become an
            // unrelated unhandled-rejection failure later.
            if (replacement && typeof replacement.then === 'function') {
                Promise.resolve(replacement).catch(() => {});
                return null;
            }
            if (!isPlainParamsObject(replacement)) return null;
            const serialized = JSON.stringify(replacement);
            const parsed = JSON.parse(serialized);
            return isPlainParamsObject(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }

    // A core:window entity appeared (persistence reload or a peer placed
    // one). If we know how to build its content, show the live window
    // anchored to it instead of the placeholder panel.
    _maybeAdopt(entity, isRetry = false) {
        if (this._placing || this._destroyed) return;
        for (const win of this.windows) {
            if (win.entityId === entity.id) return;
        }

        // Private windows are an owner-only DOM surface. This check belongs
        // here, before the kind builder is called, so every producer gets the
        // same boundary and a foreign client cannot learn private content by
        // registering (or retaining across hot reload) the same window kind.
        // Use the authoritative entity owner rather than serializable params.
        const myKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const ownsEntity = !!myKey && entity.data?.owner === myKey;
        const privatePlacement = entity.data?.private === true;
        if (privatePlacement && !ownsEntity) return;

        const privateRecord = privatePlacement
            ? this._getPrivatePlacement(entity.id)
            : null;
        const kind = privatePlacement ? privateRecord?.kind : entity.data?.kind;
        const params = privatePlacement ? privateRecord?.params : entity.data?.params;
        const builder = this.kinds.get(kind);
        if (!builder) return; // unknown content: placeholder panel stays
        const storedWidth = Number(entity.data?.width);
        const storedHeight = Number(entity.data?.height);

        // Deleting/retracting an owned public anchor returns its live window to
        // the desktop. Undo may then respawn that exact entity id. Reattach the
        // existing window so live producer state (notably a browser guest) is
        // not stranded in a stale desktop copy while a blank second view is
        // built for the restored anchor.
        const returningWindow = !privatePlacement && ownsEntity
            ? [...this.windows].find((win) => (
                !win.entityId
                && win.ownsEntity
                && win.lastEntityId === entity.id
                && win.kind === kind
                && haveSameSerializedParams(win.params, params)
            ))
            : null;
        if (returningWindow) {
            returningWindow.params = params;
            // This bypasses the ordinary place button, so normalize the same
            // desktop-only state that _toggle3D normally clears. The restored
            // public anchor is authoritative even if the returned window was
            // temporarily marked private on the desktop.
            if (returningWindow.minimized) {
                this._restoreMinimized(returningWindow, { focus: false });
            }
            if (returningWindow.preMaximize !== null) {
                this._toggleMaximize(returningWindow, { maximized: false });
            }
            returningWindow.setPrivatePlacement(false);
            if (Number.isFinite(storedWidth) && storedWidth > 0) {
                returningWindow.el.style.width = `${storedWidth}px`;
            }
            if (Number.isFinite(storedHeight) && storedHeight > 0) {
                returningWindow.el.style.height = `${storedHeight}px`;
            }
            this._attachTo3D(returningWindow, entity);
            return;
        }

        const options = builder(params || {}, { entity, adopting: true });
        if (!options) {
            // Content prerequisites may spawn later in the same layer load
            // (e.g. the entity a properties window points at) — retry once.
            if (!isRetry) {
                setTimeout(() => {
                    const entities = this.grid.modules.get('core.entities');
                    if (entities?.api?.get?.(entity.id)) this._maybeAdopt(entity, true);
                }, 800);
            }
            return;
        }

        // Rebuild at the size recorded on the anchor, not the size the kind
        // builder declares. The anchor is authoritative — it is what the owner's
        // resizes commit to and what peers render — so without this a persistence
        // reload, a core.ui hot reload, or a kind re-registration would silently
        // snap every resized window back to its builder's default. A legacy
        // anchor from before sizes were committed simply has neither field.
        const win = this.create({
            ...options,
            ...(Number.isFinite(storedWidth) && storedWidth > 0 ? { width: storedWidth } : {}),
            ...(Number.isFinite(storedHeight) && storedHeight > 0 ? { height: storedHeight } : {}),
            kind,
            params,
            privatePlacement
        });

        win.ownsEntity = ownsEntity;
        this._attachTo3D(win, entity);
    }

    _privatePlacementStorage() {
        return this.grid.modules.get('core.storage')?.api || null;
    }

    _readPrivatePlacements() {
        const stored = this._privatePlacementStorage()?.get?.(PRIVATE_WINDOW_RECORDS_KEY, {});
        return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    }

    _getPrivatePlacement(entityId) {
        if (!entityId) return null;
        const cached = this.privatePlacementRecords.get(entityId);
        if (cached) return cached;
        const records = this._readPrivatePlacements();
        if (!Object.hasOwn(records, entityId)) return null;
        const record = records[entityId];
        if (!record || typeof record.kind !== 'string' || !record.kind) return null;
        const normalized = {
            kind: record.kind,
            params: record.params && typeof record.params === 'object' ? record.params : null
        };
        this.privatePlacementRecords.set(entityId, normalized);
        return normalized;
    }

    _rememberPrivatePlacement(entityId, kind, params) {
        if (!entityId || typeof kind !== 'string' || !kind) return false;
        let record;
        try {
            record = {
                kind,
                params: params == null ? null : JSON.parse(JSON.stringify(params))
            };
        } catch {
            return false;
        }
        const storage = this._privatePlacementStorage();
        // Without a storage backend the kind/params of a private placement live
        // only in this session's memory, so the window could never be rebuilt
        // after a reload — the anchor would survive as an unrecoverable blank
        // placeholder. Report the failure instead of succeeding into that
        // state; the caller unwinds the anchor and tells the user.
        if (!storage?.set) return false;
        const records = this._readPrivatePlacements();
        const next = { ...records, [entityId]: record };
        if (storage.set(PRIVATE_WINDOW_RECORDS_KEY, next) === false) return false;
        this.privatePlacementRecords.set(entityId, record);
        return true;
    }

    _forgetPrivatePlacement(entityId) {
        if (!entityId) return;
        this.privatePlacementRecords.delete(entityId);
        const storage = this._privatePlacementStorage();
        if (!storage?.set) return;
        const records = this._readPrivatePlacements();
        if (!Object.hasOwn(records, entityId)) return;
        const next = { ...records };
        delete next[entityId];
        storage.set(PRIVATE_WINDOW_RECORDS_KEY, next);
    }

    onUpdate(deltaTime) {
        if (!this.cssRenderer && !this.cssUnderlayRenderer) return;

        const scene = this.grid.modules.get('core.scene');
        this._bindPlacedWindowFallbackCanvas(scene?.renderer?.domElement || null);
        // Production synchronizes at core.scene's final pre-render seam,
        // after components and every other ordinary module have updated.
        // Lightweight test harnesses without that API keep this fallback.
        if (scene?.api?.usesPlacedDomRenderSeam?.() === true) return;
        const camera = scene?.api?.getRenderCamera?.() || scene?.renderCamera || scene?.camera;
        this._syncWorldDomFrame(camera, deltaTime);
    }

    _syncWorldDomFrame(camera, deltaTime = 0) {
        if ((!this.cssRenderer && !this.cssUnderlayRenderer) || !camera) return;

        const scene = this.grid.modules.get('core.scene');
        const entities = this.grid.modules.get('core.entities');
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const visibleEntityIds = spaces?.getVisibleEntityIds?.()
            || spaces?.getActiveEntityIds?.();
        this._bindPlacedWindowFallbackCanvas(scene?.renderer?.domElement || null);

        this._syncPlacedWindowLayerMode(scene);

        // Anchor live windows and their punch meshes to their world entities.
        let anyPlaced = false;
        for (const win of this.windows) {
            if (!win.cssObj || !win.entityId) continue;
            anyPlaced = true;
            const entity = entities?.api?.get?.(win.entityId);
            if (!entity) continue;
            this._syncPlacedWindowTransform(win.cssObj, entity, scene);
            this._syncPlacedWindowVisibility(win, entity, visibleEntityIds);
            this._syncPlacedWindowPunch(win, entity, scene, camera);
        }

        for (const surface of this.worldSurfaces) this._syncWorldSurface(surface, scene, camera);

        // Resolve transforms before hit-testing the window planes so the
        // interaction geometry matches the exact frame being drawn.
        this.cssScene?.updateMatrixWorld?.(true);
        this.cssUnderlayScene?.updateMatrixWorld?.(true);

        this._refreshPlacedWindowOcclusionCandidates(scene, camera, deltaTime, {
            hasInputTargets: anyPlaced || this._anyInteractivePunchedWorldSurface()
        });

        // Re-evaluate hover every frame: the camera or world can move under
        // a stationary pointer and flip which layer should receive input.
        this._syncPlacedWindowHover();

        if (this.cssUnderlayRenderer) {
            this.cssUnderlayRenderer.render(this.cssUnderlayScene, camera);
        }
        if (this.cssRenderer) {
            this.cssRenderer.render(this.cssScene, camera);
        }
    }

    _syncPlacedWindowTransform(object, entity, scene = null) {
        if (!object || !entity) return false;
        object.matrixAutoUpdate = true;
        object.position.copy(entity.position);
        object.rotation.copy(entity.rotation);
        object.scale.setScalar(WINDOW_WORLD_SCALE * entity.scale.x);
        object.updateMatrix?.();
        const presented = scene?.api?.getFlatlandPresentationMatrix?.(
            entity,
            object.matrix,
            this.placedWindowPresentationMatrix
        );
        if (presented) {
            object.matrix.copy(presented);
            object.matrixAutoUpdate = false;
        }
        object.matrixWorldNeedsUpdate = true;
        return true;
    }

    // Placed windows composite behind the WebGL canvas and rely on the
    // renderer preserving punched pixels at alpha 0. Grid's post-process
    // pipeline explicitly carries that alpha through every pass, so camera
    // effects keep normal world occlusion. Unknown/legacy composers and WebXR
    // remain on the conservative overlay path.
    _syncPlacedWindowLayerMode(scene) {
        const compositing = scene?.postProcessManager?.isCompositing?.() === true;
        const preservesAlpha = scene?.postProcessManager
            ?.preservesPlacedDomAlpha?.() === true;
        const presenting = scene?.renderer?.xr?.isPresenting === true;
        const mode = presenting || (compositing && !preservesAlpha) ? 'overlay' : 'behind';
        if (mode === this.windowLayerMode) return;
        this.windowLayerMode = mode;
        if (this.cssUnderlayRenderer?.domElement?.style) {
            // Overlay mode raises the underlay's placed windows and explicitly
            // opaque surfaces above the canvas. Translucent DOM remains in the
            // independent z-index 5 overlay in either mode.
            this.cssUnderlayRenderer.domElement.style.zIndex = mode === 'behind' ? '1' : '4';
        }
        this._syncPlacedWindowHover();
    }

    _syncPlacedWindowPunch(win, entity, scene, camera = null) {
        const sceneRoot = scene?.scene;
        if (!sceneRoot?.add) return;
        const size = placedWindowPixelSize(win, entity);
        let mesh = win.punchMesh;
        if (!mesh) {
            mesh = new THREE.Mesh(
                createPlacedWindowPunchGeometry(size.width, size.height),
                this._getPlacedWindowPunchMaterial()
            );
            mesh.name = 'grid-placed-window-punch';
            // The punch exists purely to clear canvas pixels: never picked,
            // never shadowed, never treated as an input occluder, and only
            // rendered by the main camera (offscreen captures skip it).
            mesh.raycast = () => {};
            mesh.castShadow = false;
            mesh.receiveShadow = false;
            mesh.layers.set(PLACED_WINDOW_PUNCH_LAYER);
            mesh.userData.gridPlacedWindowPunch = true;
            win.punchMesh = mesh;
            win.punchSize = { width: size.width, height: size.height };
        } else if (win.punchSize?.width !== size.width
            || win.punchSize?.height !== size.height) {
            mesh.geometry?.dispose?.();
            mesh.geometry = createPlacedWindowPunchGeometry(size.width, size.height);
            win.punchSize = { width: size.width, height: size.height };
        }
        // A core.scene reload replaces the scene graph; re-adopt the mesh.
        if (mesh.parent !== sceneRoot) sceneRoot.add(mesh);
        this._syncPlacedWindowTransform(mesh, entity, scene);
        const cssVisibleToCamera = !camera?.layers || !win.cssObj?.layers
            || win.cssObj.layers.test(camera.layers);
        if (!cssVisibleToCamera) this._clearActiveFallbackTarget({ win });
        mesh.visible = this.windowLayerMode === 'behind'
            && win.cssObj?.visible !== false
            // CSS3DRenderer applies the camera layer mask to the paired DOM
            // object. Never leave a layer-30 hole when that DOM is culled.
            && cssVisibleToCamera;
    }

    _getPlacedWindowPunchMaterial(side = THREE.DoubleSide) {
        const cached = this.placedWindowPunchMaterials.get(side);
        if (cached) return cached;
        const material = new THREE.MeshBasicMaterial({
            color: 0x000000,
            opacity: 0,
            transparent: false,
            side,
            fog: false,
            toneMapped: false
        });
        // NoBlending replaces the framebuffer pixel with (0,0,0,0) wherever
        // the punch is the nearest surface, letting the DOM window show
        // through the alpha:true canvas; anything closer overdraws the hole.
        material.blending = THREE.NoBlending;
        material.depthWrite = true;
        material.depthTest = true;
        // Prefer the window when it sits flush against world geometry (a
        // surface's own backing/bezel mesh is the common coplanar case).
        material.polygonOffset = true;
        material.polygonOffsetFactor = -1;
        material.polygonOffsetUnits = -1;
        material.name = 'grid-placed-window-punch';
        this.placedWindowPunchMaterials.set(side, material);
        return material;
    }

    _removePlacedWindowPunch(win) {
        const mesh = win?.punchMesh;
        if (!mesh) return;
        win.punchMesh = null;
        win.punchSize = null;
        mesh.removeFromParent?.();
        mesh.geometry?.dispose?.();
    }

    _collectPlacedWindowOcclusionCandidates(sceneRoot, camera) {
        this.placedWindowOcclusionCandidates.length = 0;
        this.placedWindowTraversalStack.length = 0;
        if (!sceneRoot || !camera) {
            this.placedWindowOcclusionDirty = true;
            return false;
        }
        camera.updateWorldMatrix?.(true, false);
        camera.getWorldPosition?.(this.placedWindowCameraPosition);
        if (!camera.getWorldPosition) this.placedWindowCameraPosition.copy(camera.position);
        this.placedWindowRaycaster.camera = camera;
        if (camera.layers) this.placedWindowRaycaster.layers.mask = camera.layers.mask;
        sceneRoot.updateMatrixWorld?.(true);

        this.placedWindowTraversalStack.push(...(sceneRoot.children || []));
        while (this.placedWindowTraversalStack.length) {
            const object = this.placedWindowTraversalStack.pop();
            if (!object || object.visible === false) continue;
            if (object.children?.length) this.placedWindowTraversalStack.push(...object.children);
            const gaussianSplat = isGaussianSplatSource(object);
            // Thin helpers/selection outlines use generous ray thresholds and
            // would steal pointer input for a one-pixel line. Limit input
            // occluders to rendered surfaces, sprites, point renderers, and
            // raycastable Gaussian sources. Never let a window's own punch or
            // Spark's shared full-screen draw mesh count as world cover.
            if (object.isLine || object.isLine2 || object.isLineSegments2
                || object.type === 'SelectionBoxHelper'
                || object.userData?.selectionEntityId
                || object.userData?.gridPlacedWindowPunch
                || object.userData?.gridGaussianSplatRenderer
                || ((!object.isMesh && !object.isSprite && !object.isPoints && !gaussianSplat)
                || (!object.material && !gaussianSplat)
                || (object.isPoints
                    ? !object.geometry?.getAttribute?.('position')
                    : typeof object.raycast !== 'function'))) continue;
            if (object.layers && !object.layers.test(this.placedWindowRaycaster.layers)) continue;
            this.placedWindowOcclusionCandidates.push(object);
        }
        this.placedWindowOcclusionDirty = false;
        this.placedWindowOcclusionScene = sceneRoot;
        this.placedWindowOcclusionLayerMask = camera.layers?.mask ?? null;
        return true;
    }

    _refreshPlacedWindowOcclusionCandidates(
        scene,
        camera,
        deltaTime = 0,
        { hasInputTargets = null } = {}
    ) {
        const targets = hasInputTargets === null
            ? this._anyPlacedWindowVisible() || this._anyInteractivePunchedWorldSurface()
            : hasInputTargets === true;
        const sceneRoot = scene?.scene;
        const layerMask = camera?.layers?.mask ?? null;
        if (!targets) {
            this.placedWindowOcclusionCandidates.length = 0;
            this.placedWindowOcclusionDirty = false;
            this.placedWindowOcclusionScene = sceneRoot || null;
            this.placedWindowOcclusionLayerMask = layerMask;
            this.placedWindowOcclusionElapsed = 0;
            return false;
        }

        const elapsed = Number(deltaTime);
        this.placedWindowOcclusionElapsed += Number.isFinite(elapsed) && elapsed >= 0
            ? elapsed
            : PLACED_WINDOW_OCCLUSION_INTERVAL_SECONDS;
        const stale = this.placedWindowOcclusionDirty
            || this.placedWindowOcclusionScene !== sceneRoot
            || this.placedWindowOcclusionLayerMask !== layerMask
            || this.placedWindowOcclusionElapsed >= PLACED_WINDOW_OCCLUSION_INTERVAL_SECONDS;
        if (!stale) return false;
        this.placedWindowOcclusionElapsed = 0;
        return this._collectPlacedWindowOcclusionCandidates(sceneRoot, camera);
    }

    _raycastPlacedWindowOcclusion(candidates = null) {
        // Test candidates individually so the first qualifying foreground hit
        // can stop the pointer ray early. intersectObjects() gathers and
        // sorts every hit, which is wasted work for a boolean answer.
        for (const object of candidates || this.placedWindowOcclusionCandidates) {
            // Point renderers use screen-space shader sizes that Three's
            // world-threshold raycast cannot reproduce. They are projected
            // once below after the regular surface raycasts finish.
            if (object?.isPoints) continue;
            this.placedWindowOcclusionHits.length = 0;
            try {
                object.raycast(this.placedWindowRaycaster, this.placedWindowOcclusionHits);
            } catch {
                continue;
            }
            for (const hit of this.placedWindowOcclusionHits) {
                if (!Number.isFinite(hit?.distance)
                    || hit.distance < this.placedWindowRaycaster.near
                    || hit.distance > this.placedWindowRaycaster.far) continue;
                if (this._isPlacedWindowOccludingHit(hit)) return true;
            }
        }
        return false;
    }

    _getPlacedWindowDrawingBufferSize(
        sceneModule,
        camera,
        fallbackWidth,
        fallbackHeight
    ) {
        const renderer = sceneModule?.renderer;
        const size = this.placedWindowPointViewportSize;
        size.set(0, 0);
        if (renderer?.getDrawingBufferSize) {
            try {
                const resolved = renderer.getDrawingBufferSize(size);
                if (resolved && resolved !== size) size.copy(resolved);
            } catch { /* renderer can be between contexts during reload */ }
        }
        let width = Number(size.x || renderer?.domElement?.width);
        let height = Number(size.y || renderer?.domElement?.height);
        if (!Number.isFinite(width) || width <= 0) width = Number(fallbackWidth);
        if (!Number.isFinite(height) || height <= 0) height = Number(fallbackHeight);
        if ((!Number.isFinite(width) || width <= 0) && height > 0 && camera?.aspect > 0) {
            width = height * camera.aspect;
        }
        size.set(
            Number.isFinite(width) && width > 0 ? width : 0,
            Number.isFinite(height) && height > 0 ? height : 0
        );
        return size;
    }

    _hasPlacedWindowPointOcclusion({
        sceneModule,
        camera,
        ndcX,
        ndcY,
        targetDistance,
        viewportWidth,
        viewportHeight,
        candidates = null
    } = {}) {
        if (!camera?.projectionMatrix || !Number.isFinite(targetDistance)) return false;
        const drawingBufferSize = this._getPlacedWindowDrawingBufferSize(
            sceneModule,
            camera,
            viewportWidth,
            viewportHeight
        );
        if (drawingBufferSize.x <= 0 || drawingBufferSize.y <= 0) return false;

        const targetWorldPosition = this.placedWindowWorldPoint
            .copy(this.placedWindowRaycaster.ray.direction)
            .multiplyScalar(targetDistance)
            .add(this.placedWindowRaycaster.ray.origin);
        const targetViewDepth = -this.placedWindowPointViewPosition
            .copy(targetWorldPosition)
            .applyMatrix4(camera.matrixWorldInverse).z;
        if (!Number.isFinite(targetViewDepth)) return false;

        const pixelX = (Number(ndcX) * 0.5 + 0.5) * drawingBufferSize.x;
        const pixelY = (0.5 - Number(ndcY) * 0.5) * drawingBufferSize.y;
        const pixelRatio = drawingBufferSize.y / Math.max(1, Number(viewportHeight) || 1);

        for (const object of candidates || this.placedWindowOcclusionCandidates) {
            if (!object?.isPoints) continue;
            let hidden = false;
            for (let current = object; current; current = current.parent) {
                if (current.visible === false) {
                    hidden = true;
                    break;
                }
            }
            if (hidden) continue;

            const material = Array.isArray(object.material)
                ? object.material[0]
                : object.material;
            if (!material || material.visible === false || material.colorWrite === false) continue;
            const opacity = THREE.MathUtils.clamp(
                Number.isFinite(Number(material.opacity)) ? Number(material.opacity) : 1,
                0,
                1
            );
            if (material.transparent === true
                && opacity <= PLACED_WINDOW_OCCLUSION_ALPHA_EPSILON) continue;
            const alphaTest = THREE.MathUtils.clamp(
                Number.isFinite(Number(material.alphaTest)) ? Number(material.alphaTest) : 0,
                0,
                1
            );
            if (alphaTest > 0 && opacity < alphaTest) continue;

            const geometry = object.geometry;
            const position = geometry?.getAttribute?.('position');
            if (!position) continue;
            const sizes = geometry.getAttribute('aSize');
            const alphas = geometry.getAttribute('aAlpha');
            const isGridParticle = String(object.name || '').startsWith(
                GRID_PARTICLE_NAME_PREFIX
            ) && sizes && alphas;
            const index = geometry.index;
            const available = index?.count ?? position.count;
            const start = Math.max(0, Math.floor(Number(geometry.drawRange?.start) || 0));
            const requestedCount = Number(geometry.drawRange?.count);
            const count = Number.isFinite(requestedCount)
                ? Math.max(0, Math.floor(requestedCount))
                : available - start;
            const end = Math.min(available, start + count);

            for (let cursor = start; cursor < end; cursor++) {
                const pointIndex = index ? index.getX(cursor) : cursor;
                if (!Number.isInteger(pointIndex) || pointIndex < 0
                    || pointIndex >= position.count) continue;
                if (isGridParticle) {
                    if (pointIndex >= sizes.count || pointIndex >= alphas.count) continue;
                    const alpha = Number(alphas.getX(pointIndex));
                    if (!Number.isFinite(alpha)
                        || alpha < PLACED_WINDOW_PARTICLE_ALPHA_EPSILON) continue;
                }

                this.placedWindowPointLocalPosition.fromBufferAttribute(position, pointIndex);
                this.placedWindowPointWorldPosition.copy(this.placedWindowPointLocalPosition)
                    .applyMatrix4(object.matrixWorld);
                this.placedWindowPointViewPosition.copy(this.placedWindowPointWorldPosition)
                    .applyMatrix4(camera.matrixWorldInverse);
                const viewDepth = -this.placedWindowPointViewPosition.z;
                if (!Number.isFinite(viewDepth) || viewDepth < camera.near
                    || viewDepth > camera.far
                    || viewDepth >= targetViewDepth - PLACED_WINDOW_OCCLUSION_EPSILON) {
                    continue;
                }

                this.placedWindowPointProjectedPosition.copy(this.placedWindowPointViewPosition)
                    .applyMatrix4(camera.projectionMatrix);
                if (this.placedWindowPointProjectedPosition.z < -1
                    || this.placedWindowPointProjectedPosition.z > 1) continue;
                const pointPixelX = (this.placedWindowPointProjectedPosition.x * 0.5 + 0.5)
                    * drawingBufferSize.x;
                const pointPixelY = (0.5 - this.placedWindowPointProjectedPosition.y * 0.5)
                    * drawingBufferSize.y;

                let diameter;
                if (isGridParticle) {
                    const size = Number(sizes.getX(pointIndex));
                    if (!Number.isFinite(size)) continue;
                    diameter = Math.max(
                        1,
                        Math.max(0, size) * GRID_PARTICLE_SIZE_SCALE / Math.max(0.1, viewDepth)
                    );
                } else {
                    const size = Number(material.size);
                    if (Number.isFinite(size) && size <= 0) continue;
                    const resolvedSize = Number.isFinite(size) ? size : 1;
                    diameter = camera.isPerspectiveCamera && material.sizeAttenuation !== false
                        ? resolvedSize * drawingBufferSize.y * 0.5 / Math.max(0.1, viewDepth)
                        : resolvedSize * pixelRatio;
                    diameter = Math.max(1, diameter);
                }
                const radius = diameter * 0.5;
                const dx = pointPixelX - pixelX;
                const dy = pointPixelY - pixelY;
                const coversPixel = isGridParticle
                    ? dx * dx + dy * dy <= radius * radius
                    : Math.abs(dx) <= radius && Math.abs(dy) <= radius;
                if (coversPixel) return true;
            }
        }
        return false;
    }

    _isPlacedWindowOccludingHit(hit) {
        let current = hit?.object;
        while (current) {
            if (current.visible === false) return false;
            current = current.parent;
        }
        if (isGaussianSplatSource(hit?.object)) {
            // Spark's raycast already applies the source's per-splat opacity
            // threshold. Honor the model-wide opacity multiplier as well so
            // a hidden radiance field cannot keep stealing DOM input.
            const opacity = THREE.MathUtils.clamp(
                Number.isFinite(Number(hit.object.opacity)) ? Number(hit.object.opacity) : 1,
                0,
                1
            );
            return opacity > PLACED_WINDOW_OCCLUSION_ALPHA_EPSILON;
        }
        const material = this._placedWindowMaterialForHit(hit);
        if (!material || material.visible === false || material.colorWrite === false) return false;
        const opacity = THREE.MathUtils.clamp(
            Number.isFinite(Number(material.opacity)) ? Number(material.opacity) : 1,
            0,
            1
        );
        if (material.transparent === true
            && opacity <= PLACED_WINDOW_OCCLUSION_ALPHA_EPSILON) return false;

        let effectiveAlpha = opacity;
        const usesFragmentAlpha = material.transparent === true || Number(material.alphaTest) > 0;
        if (material.map && usesFragmentAlpha) {
            const sampledAlpha = this._samplePlacedWindowTextureChannel(
                material.map,
                hit,
                'alpha'
            );
            // Cross-origin and unsupported sources stay conservative: hiding
            // DOM behind a rendered texel is safer than leaking it through a
            // surface whose alpha Chromium will not let us inspect.
            if (sampledAlpha !== null) effectiveAlpha *= sampledAlpha;
        }
        if (material.alphaMap && usesFragmentAlpha) {
            // Three consumes the alpha map's green channel, with a UV
            // transform independent from the color map.
            const sampledAlphaMap = this._samplePlacedWindowTextureChannel(
                material.alphaMap,
                hit,
                'green'
            );
            if (sampledAlphaMap !== null) effectiveAlpha *= sampledAlphaMap;
        }
        const alphaTest = THREE.MathUtils.clamp(
            Number.isFinite(Number(material.alphaTest)) ? Number(material.alphaTest) : 0,
            0,
            1
        );
        if (alphaTest > 0 && effectiveAlpha < alphaTest) return false;
        return material.transparent !== true
            || effectiveAlpha > PLACED_WINDOW_OCCLUSION_ALPHA_EPSILON;
    }

    _placedWindowMaterialForHit(hit) {
        const material = hit?.object?.material;
        if (!Array.isArray(material)) return material || null;
        const index = Number(hit?.face?.materialIndex);
        return material[Number.isInteger(index) ? index : 0] || null;
    }

    _samplePlacedWindowTextureChannel(texture, hit, channel) {
        const source = texture?.image;
        const uvChannel = Math.max(0, Math.floor(Number(texture?.channel) || 0));
        const sourceUv = uvChannel > 0
            ? (hit?.[`uv${uvChannel}`] || (uvChannel === 1 ? hit?.uv2 : null) || hit?.uv)
            : hit?.uv;
        if (!source || !sourceUv || !texture?.transformUv) return null;
        this.placedWindowTextureSampleUv.copy(sourceUv);
        if (texture.matrixAutoUpdate !== false) texture.updateMatrix?.();
        texture.transformUv(this.placedWindowTextureSampleUv);
        if (!Number.isFinite(this.placedWindowTextureSampleUv.x)
            || !Number.isFinite(this.placedWindowTextureSampleUv.y)) return null;

        const width = Math.floor(Number(source.naturalWidth || source.videoWidth || source.width));
        const height = Math.floor(Number(source.naturalHeight || source.videoHeight || source.height));
        if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
            return null;
        }
        const x = THREE.MathUtils.clamp(
            Math.floor(this.placedWindowTextureSampleUv.x * width),
            0,
            width - 1
        );
        const y = THREE.MathUtils.clamp(
            Math.floor(this.placedWindowTextureSampleUv.y * height),
            0,
            height - 1
        );
        if (ArrayBuffer.isView(source.data)) {
            return this._samplePlacedWindowDataTextureChannel(
                texture,
                source.data,
                width,
                height,
                x,
                y,
                channel
            );
        }
        if ((typeof source !== 'object' && typeof source !== 'function')
            || this.placedWindowUnsampleableTextureSources.has(source)) return null;
        const context = this._getPlacedWindowOcclusionSampleContext();
        if (!context) return null;
        try {
            context.clearRect(0, 0, 1, 1);
            context.drawImage(source, x, y, 1, 1, 0, 0, 1, 1);
            const data = context.getImageData(0, 0, 1, 1).data;
            return data[channel === 'green' ? 1 : 3] / 255;
        } catch {
            this.placedWindowUnsampleableTextureSources.add(source);
            return null;
        }
    }

    _samplePlacedWindowDataTextureChannel(texture, data, width, height, x, y, channel) {
        const pixels = width * height;
        const channels = pixels > 0 ? data.length / pixels : 0;
        if (!Number.isInteger(channels) || channels <= 0) return null;
        const component = channel === 'green' ? 1 : 3;
        if (component >= channels) return channel === 'alpha' ? 1 : null;
        const value = Number(data[(y * width + x) * channels + component]);
        if (!Number.isFinite(value)) return null;
        if (data instanceof Uint8Array || data instanceof Uint8ClampedArray) {
            return THREE.MathUtils.clamp(value / 255, 0, 1);
        }
        if (data instanceof Float32Array && texture.type === THREE.FloatType) {
            return THREE.MathUtils.clamp(value, 0, 1);
        }
        if (texture.type === THREE.UnsignedShortType) {
            return THREE.MathUtils.clamp(value / 65535, 0, 1);
        }
        if (texture.type === THREE.UnsignedIntType) {
            return THREE.MathUtils.clamp(value / 4294967295, 0, 1);
        }
        return null;
    }

    _getPlacedWindowOcclusionSampleContext() {
        if (this.placedWindowOcclusionSampleContext) {
            return this.placedWindowOcclusionSampleContext;
        }
        try {
            const canvas = typeof globalThis.OffscreenCanvas === 'function'
                ? new globalThis.OffscreenCanvas(1, 1)
                : globalThis.document?.createElement?.('canvas');
            if (!canvas) return null;
            canvas.width = 1;
            canvas.height = 1;
            const context = canvas.getContext?.('2d', { willReadFrequently: true });
            if (!context?.drawImage || !context?.getImageData || !context?.clearRect) return null;
            context.imageSmoothingEnabled = false;
            this.placedWindowOcclusionSampleCanvas = canvas;
            this.placedWindowOcclusionSampleContext = context;
            return context;
        } catch {
            return null;
        }
    }

    _syncPlacedWindowPointerEvents(win) {
        if (!win?.el?.style) return;
        const interactive = win.placedWindowBaseVisible !== false;
        win.el.style.pointerEvents = interactive ? 'auto' : 'none';
    }

    // Track the WebGL canvas and route input around it. Listeners live on
    // window in the capture phase so they observe canvas-targeted events
    // before core.scene's own canvas handlers can act on them, and hover
    // updates see every pointer position regardless of target.
    _bindPlacedWindowFallbackCanvas(canvas) {
        if (canvas === this.fallbackCanvas) return;
        this._setCanvasPointerEventsSuppressed(false);
        this._restoreCanvasStacking();
        this.fallbackCanvas = canvas || null;
        this.activeFallbackTarget = null;
        if (!this.fallbackCanvas) {
            this._unbindPlacedWindowFallbackListeners();
            return;
        }
        this._applyCanvasStacking();
        if (this.fallbackWindowListeners || typeof window?.addEventListener !== 'function') return;

        const eventTypes = [
            'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
            'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu',
            'dragover'
        ];
        this.fallbackWindowListeners = eventTypes.map((type) => {
            const listener = (event) => this._handlePlacedWindowGlobalEvent(type, event);
            window.addEventListener(type, listener, true);
            return [type, listener];
        });
    }

    _handlePlacedWindowGlobalEvent(type, event) {
        // Native pointer events pause during HTML5 drags; dragover keeps the
        // hover state current so a drop over a visible window pixel reaches
        // the window's own DOM drop targets. pointerdown refreshes it too so
        // a press without a preceding move (touch, tests) routes correctly.
        if (type === 'pointermove' || type === 'dragover' || type === 'pointerdown') {
            this._updatePlacedWindowHover(event.clientX, event.clientY);
        }
        // While the canvas is suppressed, a Chromium transformed-DOM hit-test
        // miss drops the event through the pointer-events:none underlay onto
        // the page itself. Treat those fall-through targets as forwardable so
        // the math hit test can still deliver the event to the window.
        const fallThrough = this.canvasPointerEventsSuppressed
            && (event.target === document.body
                || event.target === document.documentElement
                || event.target === this.cssUnderlayRenderer?.domElement);
        if (type !== 'dragover'
            && (event.target === this.fallbackCanvas || fallThrough)) {
            this._forwardPlacedWindowCanvasEvent(event);
        }
        if (type === 'pointerup' || type === 'pointercancel') {
            // The forwarded-pointerup path clears this too, but pointer
            // capture or a release over unrelated DOM can retarget the real
            // pointerup away from the canvas; never let a stale press record
            // reroute the next world click into a window.
            this.activeFallbackTarget = null;
            // Touch pointers cease to exist on release; keeping their last
            // coordinate would freeze the canvas at pointer-events:none and
            // blackhole every subsequent world tap.
            if (event.pointerType && event.pointerType !== 'mouse') {
                this._clearPlacedWindowHoverPointer();
            }
        }
    }

    _clearPlacedWindowHoverPointer() {
        this.placedWindowPointer.x = null;
        this.placedWindowPointer.y = null;
        this._syncPlacedWindowHover();
    }

    _clearActiveFallbackTarget({ win = null, surface = null } = {}) {
        const active = this.activeFallbackTarget;
        if (!active || (win && active.win !== win) || (surface && active.surface !== surface)) {
            return false;
        }
        if (!win && !surface) return false;
        this.activeFallbackTarget = null;
        return true;
    }

    _clearPlacedWindowInputRoutes() {
        this.activeFallbackTarget = null;
        this._clearPlacedWindowHoverPointer();
    }

    _unbindPlacedWindowFallbackListeners() {
        if (!this.fallbackWindowListeners) return;
        for (const [type, listener] of this.fallbackWindowListeners) {
            window.removeEventListener?.(type, listener, true);
        }
        this.fallbackWindowListeners = null;
    }

    // The in-flow canvas needs an explicit positive stacking level so the
    // window underlay (z-index 1) slides beneath it while remaining
    // hit-testable. Stored styles are restored whenever the canvas unbinds
    // (scene reload, UI teardown) so the patch is never irreversible.
    _applyCanvasStacking() {
        const style = this.fallbackCanvas?.style;
        if (!style) return;
        this.canvasStackingPrevious = { position: style.position || '', zIndex: style.zIndex || '' };
        if (!style.position) style.position = 'relative';
        if (!style.zIndex) style.zIndex = '2';
    }

    _restoreCanvasStacking() {
        const style = this.fallbackCanvas?.style;
        if (!style || !this.canvasStackingPrevious) {
            this.canvasStackingPrevious = null;
            return;
        }
        style.position = this.canvasStackingPrevious.position;
        style.zIndex = this.canvasStackingPrevious.zIndex;
        this.canvasStackingPrevious = null;
    }

    _updatePlacedWindowHover(clientX, clientY) {
        const x = Number(clientX);
        const y = Number(clientY);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        this.placedWindowPointer.x = x;
        this.placedWindowPointer.y = y;
        this._syncPlacedWindowHover();
    }

    // While the pointer rests on a visible window or interactive-surface
    // pixel, the canvas drops pointer-events so Chromium delivers fully
    // native input (hover styles, focus, text selection, iframes, native
    // resize) to the DOM stacked beneath it. Everywhere else the canvas owns
    // input for the world.
    _syncPlacedWindowHover() {
        const canvas = this.fallbackCanvas;
        if (!canvas?.style) return;
        let overWindow = false;
        if (this.windowLayerMode === 'behind'
            && this.placedWindowPointer.x !== null
            && !this._destroyed
            && (this._anyPlacedWindowVisible() || this._anyInteractivePunchedWorldSurface())) {
            overWindow = !!this._hitTestPlacedWindowAtScreen(
                this.placedWindowPointer.x,
                this.placedWindowPointer.y
            );
        }
        this._setCanvasPointerEventsSuppressed(overWindow);
    }

    _anyPlacedWindowVisible() {
        for (const win of this.windows) {
            if (win.cssObj && win.entityId && win.placedWindowBaseVisible !== false) return true;
        }
        return false;
    }

    // Overlay surfaces already receive native DOM input above the canvas.
    // Only punch-through surfaces need the canvas-yielding input path.
    _anyInteractivePunchedWorldSurface() {
        for (const surface of this.worldSurfaces) {
            if (!surface.destroyed && surface.interactive
                && surface.compositingMode === WORLD_SURFACE_COMPOSITING_OPAQUE_PUNCH
                && surface.cssObj?.visible !== false) return true;
        }
        return false;
    }

    _setCanvasPointerEventsSuppressed(suppressed) {
        const canvas = this.fallbackCanvas;
        if (!canvas?.style) {
            this.canvasPointerEventsSuppressed = false;
            return;
        }
        if (suppressed === this.canvasPointerEventsSuppressed) return;
        this.canvasPointerEventsSuppressed = suppressed;
        if (suppressed) {
            this.canvasPointerEventsPrevious = canvas.style.pointerEvents || '';
            canvas.style.pointerEvents = 'none';
        } else {
            canvas.style.pointerEvents = this.canvasPointerEventsPrevious || '';
        }
    }

    _forwardPlacedWindowCanvasEvent(event) {
        if (this.forwardingPlacedWindowEvent || !event) return false;
        const isMove = event.type === 'pointermove';
        const active = this.activeFallbackTarget;
        if (isMove && !active) return false;

        const hit = this._hitTestPlacedWindowAtScreen(event.clientX, event.clientY, {
            includeOverlaySurfaces: true
        })
            || (active ? { ...active, localX: active.localX, localY: active.localY } : null);
        if (!hit?.element) return false;
        const target = active?.target && isMove
            ? active.target
            : hit.resizeEdge ? hit.win?.resizeHandles?.[hit.resizeEdge]
            : this._elementAtPlacedWindowPoint(
                hit.element,
                hit.localX,
                hit.localY,
                event.clientX,
                event.clientY
            );
        if (!target?.dispatchEvent) return false;

        event.stopImmediatePropagation?.();
        event.stopPropagation?.();
        if (!event.type.startsWith('pointer')) event.preventDefault?.();

        if (event.type === 'pointerdown') {
            this.activeFallbackTarget = {
                win: hit.win || null,
                surface: hit.surface || null,
                element: hit.element,
                target,
                localX: hit.localX,
                localY: hit.localY,
                pointerId: event.pointerId
            };
        }
        if (event.type === 'mousedown') {
            try { target.focus?.({ preventScroll: true }); } catch { target.focus?.(); }
        }

        const PointerEventCtor = globalThis.PointerEvent;
        const MouseEventCtor = globalThis.MouseEvent;
        const EventCtor = event.type.startsWith('pointer') && typeof PointerEventCtor === 'function'
            ? PointerEventCtor
            : MouseEventCtor;
        if (typeof EventCtor !== 'function') return false;
        const init = {
            bubbles: true,
            cancelable: true,
            composed: true,
            view: globalThis.window,
            detail: Number(event.detail) || 0,
            screenX: Number(event.screenX) || 0,
            screenY: Number(event.screenY) || 0,
            clientX: Number(event.clientX) || 0,
            clientY: Number(event.clientY) || 0,
            button: Number(event.button) || 0,
            buttons: Number(event.buttons) || 0,
            ctrlKey: event.ctrlKey === true,
            shiftKey: event.shiftKey === true,
            altKey: event.altKey === true,
            metaKey: event.metaKey === true,
            relatedTarget: null,
            pointerId: Number(event.pointerId) || 0,
            width: Number(event.width) || 1,
            height: Number(event.height) || 1,
            pressure: Number(event.pressure) || 0,
            pointerType: event.pointerType || 'mouse',
            isPrimary: event.isPrimary !== false
        };
        this.forwardingPlacedWindowEvent = true;
        try {
            target.dispatchEvent(new EventCtor(event.type, init));
        } finally {
            this.forwardingPlacedWindowEvent = false;
            if (event.type === 'pointerup' || event.type === 'pointercancel') {
                this.activeFallbackTarget = null;
            }
        }
        return true;
    }

    _exteriorResizeEdge(win, x, y, { width, height }) {
        if (!win?.exteriorResize || win.preMaximize !== null) return null;
        const gap = win.guestResizeClearance ? ELECTRON_GUEST_RESIZE_CLEARANCE : 0;
        const strip = WINDOW_EDGE_RESIZE_HANDLE_SIZE;
        const corner = WINDOW_CORNER_RESIZE_HANDLE_REACH;
        if (y >= -gap - corner && y <= -gap) {
            if (x >= -gap - corner && x <= -gap) return 'top-left';
            if (x >= width + gap && x <= width + gap + corner) return 'top-right';
        }
        if (y >= height + gap && y <= height + gap + corner) {
            if (x >= -gap - corner && x <= -gap) return 'bottom-left';
            if (x >= width + gap && x <= width + gap + corner) return 'bottom-right';
        }
        if (y >= 0 && y <= height) {
            if (x >= -gap - strip && x <= -gap) return 'left';
            if (x >= width + gap && x <= width + gap + strip) return 'right';
        }
        if (x >= 0 && x <= width && y >= height + gap && y <= height + gap + strip) return 'bottom';
        return null;
    }

    _hitTestPlacedWindowAtScreen(
        clientX,
        clientY,
        { includeOverlaySurfaces = false } = {}
    ) {
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?.api?.getRenderCamera?.() || scene?.renderCamera || scene?.camera;
        if (!camera) return null;
        const canvas = scene?.renderer?.domElement || this.fallbackCanvas;
        const bounds = canvas?.getBoundingClientRect?.() || {
            left: 0,
            top: 0,
            width: window.innerWidth,
            height: window.innerHeight
        };
        const viewportWidth = finiteDimension(bounds.width, window.innerWidth);
        const viewportHeight = finiteDimension(bounds.height, window.innerHeight);
        const x = ((Number(clientX) - (Number(bounds.left) || 0)) / viewportWidth) * 2 - 1;
        const y = -((Number(clientY) - (Number(bounds.top) || 0)) / viewportHeight) * 2 + 1;
        camera.updateWorldMatrix?.(true, false);
        this.placedWindowRaycaster.setFromCamera(new THREE.Vector2(x, y), camera);

        const entities = this.grid.modules.get('core.entities');
        let nearest = null;
        let nearestOverlay = null;

        // Windows and interactive world surfaces share one plane-intersection
        // test in element pixel space; the nearest hit along the ray wins, so
        // a surface in front of a window (or vice versa) takes the input.
        const testPlane = (matrix, size, result, frontSideOnly = false, overlay = false) => {
            if (!matrix || Math.abs(matrix.determinant?.() ?? 0) < 1e-12) return;
            this.placedWindowInverseMatrix.copy(matrix).invert();
            this.placedWindowLocalOrigin.copy(this.placedWindowRaycaster.ray.origin)
                .applyMatrix4(this.placedWindowInverseMatrix);
            // CSS3D backface visibility and THREE.FrontSide are defined in
            // the surface's local plane. Testing local camera z remains
            // correct when a rotated child inherits non-uniform scale and
            // its matrixWorld contains shear; a world-space matrix column is
            // not the transformed plane normal in that case.
            if (frontSideOnly && this.placedWindowLocalOrigin.z <= 0) return;
            this.placedWindowLocalDirection.copy(this.placedWindowRaycaster.ray.direction)
                .transformDirection(this.placedWindowInverseMatrix);
            const denominator = this.placedWindowLocalDirection.z;
            if (Math.abs(denominator) < 1e-9) return;
            const distanceAlongLocalRay = -this.placedWindowLocalOrigin.z / denominator;
            if (distanceAlongLocalRay < 0) return;
            this.placedWindowLocalPoint.copy(this.placedWindowLocalDirection)
                .multiplyScalar(distanceAlongLocalRay)
                .add(this.placedWindowLocalOrigin);
            const localX = this.placedWindowLocalPoint.x + size.width / 2;
            const localY = size.height / 2 - this.placedWindowLocalPoint.y;
            const resizeEdge = this._exteriorResizeEdge(result.win, localX, localY, size);
            if (!resizeEdge && (localX < 0 || localX > size.width || localY < 0 || localY > size.height)) return;
            this.placedWindowWorldPoint.copy(this.placedWindowLocalPoint).applyMatrix4(matrix);
            const distance = this.placedWindowRaycaster.ray.origin
                .distanceTo(this.placedWindowWorldPoint);
            const previous = overlay ? nearestOverlay : nearest;
            if (!previous || distance < previous.distance) {
                const hit = { ...result, localX, localY, distance, resizeEdge };
                if (overlay) nearestOverlay = hit;
                else nearest = hit;
            }
        };

        for (const win of this.windows) {
            if (!win.cssObj || !win.entityId || win.placedWindowBaseVisible === false) continue;
            if (camera.layers && win.cssObj.layers
                && !win.cssObj.layers.test(camera.layers)) continue;
            const entity = entities?.api?.get?.(win.entityId);
            if (!entity) continue;
            win.cssObj.updateMatrixWorld?.(true);
            testPlane(
                win.cssObj.matrixWorld,
                placedWindowPixelSize(win, entity),
                { win, entity, element: win.el }
            );
        }

        for (const surface of this.worldSurfaces) {
            if (surface.destroyed || !surface.interactive
                || surface.cssObj?.visible === false || !surface.element) continue;
            if (camera.layers && surface.cssObj?.layers
                && !surface.cssObj.layers.test(camera.layers)) continue;
            const overlay = surface.compositingMode !== WORLD_SURFACE_COMPOSITING_OPAQUE_PUNCH;
            if (overlay && !includeOverlaySurfaces) continue;
            surface.anchor?.updateWorldMatrix?.(true, false);
            const matrix = surface.anchor?.matrixWorld;
            testPlane(
                matrix,
                worldSurfacePixelSize(surface),
                { surface, element: surface.element },
                !surface.doubleSided,
                overlay
            );
        }

        // Overlay DOM sits above the entire WebGL/underlay stack regardless
        // of world distance. When Chromium misses transformed-DOM hit testing,
        // its nearest overlay surface must therefore win before any punched
        // window or WebGL occlusion check.
        if (nearestOverlay) return nearestOverlay;

        // Punch-through occlusion is per pixel on the GPU; mirror it for
        // input with one alpha-aware ray toward the nearest window point.
        // Anything qualifying in front of the nearest window also covers
        // every farther window along the same ray, so one test suffices.
        // In overlay mode (post-processing/XR) windows draw unoccluded above
        // the canvas, so the ray gate is skipped to match what is visible.
        if (nearest && this.windowLayerMode === 'behind') {
            // Entity/component changes invalidate membership immediately; an
            // input event can arrive before the next scheduled render seam.
            this._refreshPlacedWindowOcclusionCandidates(scene, camera, 0);
            const raycaster = this.placedWindowRaycaster;
            const previousNear = raycaster.near;
            const previousFar = raycaster.far;
            raycaster.near = 0;
            raycaster.far = Math.max(
                0,
                nearest.distance - PLACED_WINDOW_OCCLUSION_EPSILON
            );
            let covered = false;
            try {
                covered = this._raycastPlacedWindowOcclusion()
                    || this._hasPlacedWindowPointOcclusion({
                        sceneModule: scene,
                        camera,
                        ndcX: x,
                        ndcY: y,
                        targetDistance: nearest.distance,
                        viewportWidth,
                        viewportHeight
                    });
            } finally {
                raycaster.near = previousNear;
                raycaster.far = previousFar;
            }
            if (covered) return null;
        }
        return nearest;
    }

    // `element` is the hit plane's DOM root: a placed window's el or a world
    // surface's element.
    _elementAtPlacedWindowPoint(element, localX, localY, clientX, clientY) {
        if (!element) return null;
        if (typeof document.elementFromPoint !== 'function') return element;
        const cameraElement = element.parentElement || element.parentNode;
        const viewElement = cameraElement?.parentElement || cameraElement?.parentNode;
        if (!cameraElement?.style) return element;
        const saved = [];
        const setStyle = (node, property, value) => {
            if (!node?.style) return;
            saved.push([node, property, node.style[property]]);
            node.style[property] = value;
        };
        // Touch releases hover before the compatibility click. The canvas
        // can then cover the entire renderer stacking context. Occlusion was
        // already checked, so exclude it only for this synchronous probe.
        setStyle(this.fallbackCanvas, 'pointerEvents', 'none');
        setStyle(viewElement, 'transform', 'none');
        setStyle(viewElement, 'zIndex', '2147483647');
        setStyle(cameraElement, 'transform', 'none');
        setStyle(element, 'transform', `translate(${clientX - localX}px,${clientY - localY}px)`);
        setStyle(element, 'left', '0px');
        setStyle(element, 'top', '0px');
        setStyle(element, 'zIndex', '2147483647');
        setStyle(element, 'visibility', 'visible');
        setStyle(element, 'pointerEvents', 'auto');
        let target = null;
        try {
            target = document.elementFromPoint(clientX, clientY);
        } finally {
            for (let index = saved.length - 1; index >= 0; index--) {
                const [node, property, value] = saved[index];
                node.style[property] = value;
            }
        }
        return element.contains?.(target) ? target : element;
    }

    /**
     * Add a DOM element that follows a Three.js Object3D. Arbitrary DOM uses
     * the overlay by default so its own alpha composites over scene pixels.
     * Callers may opt a fully opaque rectangular surface into
     * `opaque-punch`, which places it behind the canvas and gives it a
     * depth-tested punch mesh. The caller owns the anchor and must dispose
     * the returned handle with its runtime.
     */
    createWorldSurface({
        element,
        anchor,
        interactive = true,
        doubleSided = false,
        compositingMode = WORLD_SURFACE_COMPOSITING_OVERLAY
    } = {}) {
        if (!element || !anchor?.matrixWorld) {
            throw new Error('World surfaces require a DOM element and a Three.js anchor');
        }
        this._ensureCss3d();
        const cssObj = new CSS3DObject(element);
        cssObj.matrixAutoUpdate = false;
        const initiallyInteractive = Boolean(interactive);
        element.dataset.gridWorldSurface = 'true';
        element.dataset.gridWorldSurfaceInteractive = initiallyInteractive ? 'true' : 'false';
        // CSS3DObject initializes pointer events to auto, so apply the
        // authored interaction mode after construction.
        element.style.pointerEvents = initiallyInteractive ? 'auto' : 'none';
        element.inert = !initiallyInteractive;
        element.style.backfaceVisibility = doubleSided ? 'visible' : 'hidden';
        const surface = {
            element,
            anchor,
            cssObj,
            interactive: initiallyInteractive,
            doubleSided: doubleSided === true,
            compositingMode: null,
            punchMesh: null,
            punchSize: null,
            destroyed: false,
            _syncInteraction: () => {
                const active = !surface.destroyed && surface.interactive
                    && cssObj.visible !== false;
                element.style.pointerEvents = active ? 'auto' : 'none';
                element.inert = !active;
                element.dataset.gridWorldSurfaceInteractive = active ? 'true' : 'false';
            },
            setInteractive: (enabled) => {
                if (surface.destroyed) return false;
                surface.interactive = Boolean(enabled);
                surface._syncInteraction();
                if (!surface.interactive) {
                    this._clearActiveFallbackTarget({ surface });
                    if (element.contains?.(document.activeElement)) {
                        document.activeElement?.blur?.();
                    }
                }
                this._syncPlacedWindowHover();
                return true;
            },
            focus: (node = element) => {
                if (surface.destroyed || !surface.interactive || cssObj.visible === false
                    || !element.contains?.(node)) {
                    return false;
                }
                node.focus?.();
                return typeof node.focus === 'function';
            },
            setDoubleSided: (enabled) => {
                if (surface.destroyed) return false;
                surface.doubleSided = enabled === true;
                element.style.backfaceVisibility = enabled ? 'visible' : 'hidden';
                if (surface.punchMesh) {
                    surface.punchMesh.material = this._getPlacedWindowPunchMaterial(
                        surface.doubleSided ? THREE.DoubleSide : THREE.FrontSide
                    );
                }
                this._clearActiveFallbackTarget({ surface });
                this._syncPlacedWindowHover();
                return true;
            },
            setCompositingMode: (mode) => {
                if (surface.destroyed) return false;
                this._setWorldSurfaceCompositingMode(surface, mode);
                return true;
            },
            destroy: () => {
                if (surface.destroyed) return false;
                surface.destroyed = true;
                surface._syncInteraction();
                if (element.contains?.(document.activeElement)) document.activeElement?.blur?.();
                this._clearActiveFallbackTarget({ surface });
                this.worldSurfaces.delete(surface);
                this.placedWindowOcclusionDirty = true;
                this._removeWorldSurfacePunch(surface);
                cssObj.removeFromParent?.();
                element.remove?.();
                this._syncPlacedWindowHover();
                return true;
            }
        };
        this.worldSurfaces.add(surface);
        this._setWorldSurfaceCompositingMode(surface, compositingMode);
        this._syncWorldSurface(surface, this.grid.modules.get('core.scene'));
        return surface;
    }

    _worldSurfaceSceneForCompositingMode(mode) {
        return normalizeWorldSurfaceCompositingMode(mode)
            === WORLD_SURFACE_COMPOSITING_OPAQUE_PUNCH
            ? (this.cssUnderlayScene || this.cssScene)
            : (this.cssScene || this.cssUnderlayScene);
    }

    _setWorldSurfaceCompositingMode(surface, mode) {
        if (!surface || surface.destroyed) return false;
        const normalized = normalizeWorldSurfaceCompositingMode(mode);
        surface.compositingMode = normalized;
        this.placedWindowOcclusionDirty = true;
        const targetScene = this._worldSurfaceSceneForCompositingMode(normalized);
        if (targetScene && surface.cssObj?.parent !== targetScene) {
            targetScene.add(surface.cssObj);
        }
        if (normalized === WORLD_SURFACE_COMPOSITING_OPAQUE_PUNCH) {
            this._syncWorldSurfacePunch(surface, this.grid.modules.get('core.scene'));
        } else {
            this._removeWorldSurfacePunch(surface);
        }
        this._clearActiveFallbackTarget({ surface });
        this._syncPlacedWindowHover();
        return true;
    }

    _syncWorldSurface(surface, scene = null, camera = null) {
        if (surface.destroyed || !surface.anchor) return;
        surface.anchor.updateWorldMatrix?.(true, false);
        // Preserve the complete transform, including shear introduced by a
        // rotated child under non-uniform parent scale. TRS decomposition
        // loses that information and makes a DOM screen drift from its
        // matching WebGL plane.
        surface.cssObj.matrix.copy(surface.anchor.matrixWorld);
        surface.cssObj.matrixWorldNeedsUpdate = true;
        const visible = this._isObjectHierarchyVisible(surface.anchor);
        surface.cssObj.visible = visible;
        surface._syncInteraction?.();
        const cssVisibleToCamera = !camera?.layers || !surface.cssObj?.layers
            || surface.cssObj.layers.test(camera.layers);
        if (!visible || !cssVisibleToCamera) this._clearActiveFallbackTarget({ surface });
        this._syncWorldSurfacePunch(surface, scene, camera);
    }

    // World surfaces punch the canvas exactly like placed windows: the mesh
    // is authored in element pixel units (the anchor's scale maps px to
    // world, mirroring what CSS3DRenderer does with the copied matrix) and
    // adopts the anchor's full world matrix, shear included.
    _syncWorldSurfacePunch(surface, scene, camera = null) {
        if (surface?.compositingMode !== WORLD_SURFACE_COMPOSITING_OPAQUE_PUNCH) {
            this._removeWorldSurfacePunch(surface);
            return;
        }
        const sceneRoot = scene?.scene;
        if (!sceneRoot?.add) return;
        const size = worldSurfacePixelSize(surface);
        let mesh = surface.punchMesh;
        if (!mesh) {
            mesh = new THREE.Mesh(
                new THREE.PlaneGeometry(size.width, size.height),
                this._getPlacedWindowPunchMaterial(
                    surface.doubleSided ? THREE.DoubleSide : THREE.FrontSide
                )
            );
            mesh.name = 'grid-world-surface-punch';
            // Same contract as window punches: never picked, never shadowed,
            // never an input occluder, main render camera only.
            mesh.raycast = () => {};
            mesh.castShadow = false;
            mesh.receiveShadow = false;
            mesh.layers.set(PLACED_WINDOW_PUNCH_LAYER);
            mesh.userData.gridPlacedWindowPunch = true;
            mesh.matrixAutoUpdate = false;
            surface.punchMesh = mesh;
            surface.punchSize = { width: size.width, height: size.height };
        } else if (surface.punchSize?.width !== size.width
            || surface.punchSize?.height !== size.height) {
            mesh.geometry?.dispose?.();
            mesh.geometry = new THREE.PlaneGeometry(size.width, size.height);
            surface.punchSize = { width: size.width, height: size.height };
        }
        // A core.scene reload replaces the scene graph; re-adopt the mesh.
        if (mesh.parent !== sceneRoot) sceneRoot.add(mesh);
        mesh.matrix.copy(surface.anchor.matrixWorld);
        mesh.matrixWorldNeedsUpdate = true;
        const cssVisibleToCamera = !camera?.layers || !surface.cssObj?.layers
            || surface.cssObj.layers.test(camera.layers);
        mesh.visible = this.windowLayerMode === 'behind'
            && surface.cssObj?.visible !== false
            && cssVisibleToCamera;
    }

    _removeWorldSurfacePunch(surface) {
        const mesh = surface?.punchMesh;
        if (!mesh) return;
        surface.punchMesh = null;
        surface.punchSize = null;
        mesh.removeFromParent?.();
        mesh.geometry?.dispose?.();
    }

    _isObjectHierarchyVisible(object) {
        for (let current = object; current; current = current.parent) {
            if (current.visible === false) return false;
        }
        return true;
    }

    // Content that owns a live resource — a browser guest, a media element —
    // needs to know when it stops being on screen. Hiding a window only stops
    // it being drawn; anything it is playing keeps playing.
    _notifyVisibilityChange(win, visible) {
        if (!win?.onVisibilityChange) return;
        if (win.lastNotifiedVisible === visible) return;
        win.lastNotifiedVisible = visible;
        try {
            win.onVisibilityChange(visible, win);
        } catch (error) {
            console.warn('[WindowManager] onVisibilityChange failed:', error);
        }
    }

    _syncPlacedWindowVisibility(win, entity, visibleEntityIds = null) {
        if (!win?.cssObj || !entity) return false;
        const layerVisible = !(visibleEntityIds instanceof Set) || visibleEntityIds.has(entity.id);
        const visible = layerVisible && entity.data?.visible !== false;
        win.placedWindowBaseVisible = visible;
        win.cssObj.visible = visible;
        this._syncPlacedWindowPointerEvents(win);
        this._notifyVisibilityChange(win, visible);
        if (!visible) this._clearActiveFallbackTarget({ win });

        // A live CSS view replaces the core:window placeholder. Keep that
        // placeholder suppressed independently of authored/layer visibility;
        // the CSS object above is the visible representation while attached.
        if (entity.mesh) entity.mesh.visible = false;
        return visible;
    }

    create({
        title = 'Window', content = null, x = 120, y = 120, width = 260,
        height = null, resizable = true, minWidth = 180, minHeight = 80,
        contentPadding = true, guestResizeClearance = false,
        kind = null, params = null, placeable = true, privatePlacement = false,
        onDispose = null, onPlacementChange = null, onVisibilityChange = null,
        refresh = null, setTab = null, captureReloadState = null
    } = {}) {
        // Flex column so the body is the part that gives when the window is
        // resized smaller than its content — it scrolls instead of clipping.
        // The layout lives in a class, NOT inline style: CSS3DRenderer
        // drives per-object visibility by writing element.style.display,
        // which would wipe an inline `display:flex` (and silently break
        // the whole layout) the moment the window is placed into 3D.
        this._ensureStyles();

        const el = document.createElement('div');
        el.className = 'grid-window';
        const maxDesktopHeight = Math.max(80, window.innerHeight - DESKTOP_WINDOW_MARGIN * 2);
        const initialPosition = clampDesktopWindowPosition({
            x,
            y,
            width,
            height: Math.min(height || 200, maxDesktopHeight)
        });
        el.style.cssText =
            'position:fixed;' +
            // Placed windows use the opaque-punch underlay. Keep their root
            // fully opaque so transparent child pixels reveal this surface,
            // never the page background through an alpha-0 canvas hole.
            'background:rgb(20,20,30);border:1px solid #444;border-radius:6px;' +
            'color:#eee;font:13px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,0.5);' +
            'box-sizing:border-box;' +
            `width:${width}px;${height ? `height:${height}px;` : ''}` +
            `max-width:${Math.max(80, window.innerWidth - DESKTOP_WINDOW_MARGIN * 2)}px;` +
            `max-height:${maxDesktopHeight}px;` +
            `left:${initialPosition.x}px;` +
            `top:${initialPosition.y}px;z-index:${++this.zCounter};`;
        // Keep the resolved coordinates directly addressable in lightweight
        // DOM harnesses as well as in the browser's parsed CSS declaration.
        el.style.left = `${initialPosition.x}px`;
        el.style.top = `${initialPosition.y}px`;

        // Title bar: title, world-placement status/move controls, place-in-world
        // toggle, privacy toggle, minimize, close. Privacy is managed here
        // rather than by individual window producers so every restorable
        // window gets the same world-placement boundary and accessible control.
        const header = document.createElement('div');
        header.dataset.gridWindowHeader = '';
        header.style.cssText =
            'display:flex;flex:0 0 auto;justify-content:space-between;align-items:center;gap:6px;' +
            'padding:8px 10px;border-bottom:1px solid #444;cursor:move;' +
            'user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;touch-action:none;';
        const titleEl = document.createElement('span');
        titleEl.textContent = title;
        titleEl.style.cssText = 'font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';

        const chromeBtn = (label) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.gridWindowChrome = '';
            btn.title = label;
            btn.setAttribute('aria-label', label);
            btn.style.cssText =
                'background:none;border:none;color:#aaa;cursor:pointer;font-size:14px;padding:0 2px;line-height:1;';
            btn.addEventListener('mouseenter', () => { btn.style.color = '#fff'; });
            btn.addEventListener('mouseleave', () => {
                btn.style.color = win.entityId && btn === toggle3dBtn
                    ? '#4af'
                    : win.privatePlacement && btn === privacyBtn
                        ? '#a78bfa'
                        : '#aaa';
            });
            return btn;
        };

        const isPlaceable = placeable !== false;
        const isPrivatePlacement = isPlaceable && privatePlacement === true;
        const toggle3dBtn = chromeBtn('Place in world (visible to others)');
        setGridIcon(toggle3dBtn, 'cube', { size: 13 });
        const privacyBtn = chromeBtn('Make world placement private');
        privacyBtn.className = 'grid-window-privacy-toggle';
        privacyBtn.hidden = !isPlaceable;
        privacyBtn.disabled = !isPlaceable;
        const privateBadge = document.createElement('span');
        privateBadge.className = 'grid-window-private-badge';
        privateBadge.hidden = true;
        privateBadge.title = 'Private window — contents are visible only to you';
        privateBadge.setAttribute('aria-label', privateBadge.title);
        appendIconLabel(privateBadge, 'lock', 'Private', { size: 12 });
        const move3dBtn = chromeBtn('Move window in 3D — drag');
        move3dBtn.className = 'grid-window-move-3d';
        move3dBtn.hidden = true;
        move3dBtn.disabled = true;
        setGridIcon(move3dBtn, 'move', { size: 13 });
        const minimizeBtn = chromeBtn('Minimize');
        setGridIcon(minimizeBtn, 'minus', { size: 13 });
        // Only for a window the user can actually resize; maximizing one with a
        // fixed size would be a control that visibly does nothing.
        const maximizeBtn = chromeBtn('Maximize');
        maximizeBtn.className = 'grid-window-maximize';
        maximizeBtn.hidden = !resizable;
        maximizeBtn.disabled = !resizable;
        setGridIcon(maximizeBtn, 'windowMaximize', { size: 13 });
        const closeBtn = chromeBtn('Close');
        setGridIcon(closeBtn, 'close', { size: 13 });

        header.append(
            titleEl,
            privateBadge,
            move3dBtn,
            toggle3dBtn,
            privacyBtn,
            maximizeBtn,
            minimizeBtn,
            closeBtn
        );
        const exteriorResize = resizable && !contentPadding;
        const frame = exteriorResize ? document.createElement('div') : el;
        if (exteriorResize) {
            frame.className = 'grid-window-frame';
            frame.style.cssText = 'position:relative;overflow:hidden;flex:none;box-sizing:border-box;' +
                'background:rgb(20,20,30);border:1px solid #444;border-radius:6px;' +
                'box-shadow:0 4px 16px rgba(0,0,0,0.5);';
            frame.style.width = '100%';
            frame.style.height = '100%';
            el.style.background = 'transparent';
            el.style.border = 'none';
            el.style.borderRadius = '0';
            el.style.boxShadow = 'none';
            el.appendChild(frame);
        }
        frame.appendChild(header);

        // Body: caller content goes here. flex + min-height:0 lets it shrink
        // below its content size, at which point overflow:auto kicks in.
        const body = document.createElement('div');
        body.className = 'grid-window-body';
        // Flush panels resize from outside their visible frame. This keeps
        // scrollbars unobstructed and native guests clear of the press targets
        // without reserving a visible gutter inside the window.
        el.dataset.gridWindowExteriorResize = String(exteriorResize);
        el.dataset.gridWindowGuestClearance = String(exteriorResize && guestResizeClearance);
        const resizeFrame = resizable && contentPadding
            ? `margin:0 ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px;`
            : '';
        const bodyPadding = contentPadding ? `${WINDOW_BODY_VERTICAL_PADDING}px 12px` : '0';
        body.style.cssText =
            `padding:${bodyPadding};${resizeFrame}` +
            'overflow:auto;flex:1 1 auto;min-height:0;';
        if (content) body.appendChild(content);
        frame.appendChild(body);

        const resizeHandles = {};
        if (resizable) {
            // The clipped frame retains the native corner in both desktop and
            // CSS3D forms; exterior mouse grips are siblings, never content.
            el.style.resize = exteriorResize ? 'none' : 'both';
            el.style.overflow = exteriorResize ? 'visible' : 'hidden';
            frame.style.resize = 'both';
            frame.style.minWidth = `${minWidth}px`;
            frame.style.minHeight = `${minHeight}px`;
            el.style.minWidth = `${minWidth}px`;
            el.style.minHeight = `${minHeight}px`;
            // Corner grips are appended last so that a corner, not an edge strip,
            // owns any pixel the two ever end up sharing.
            const edges = ['left', 'right', 'bottom', 'top-left', 'top-right', 'bottom-left'];
            if (exteriorResize) edges.push('bottom-right');
            for (const edge of edges) {
                const corner = edge.includes('-');
                const handle = document.createElement('div');
                handle.className = 'grid-window-resize-handle';
                handle.dataset.edge = edge;
                handle.setAttribute('role', 'separator');
                handle.setAttribute(
                    'aria-label',
                    corner
                        ? `Resize window from ${edge} corner`
                        : `Resize window from ${edge} edge`
                );
                // A corner drives both axes at once, so it has no single
                // orientation to report.
                if (!corner) {
                    handle.setAttribute('aria-orientation', edge === 'bottom' ? 'horizontal' : 'vertical');
                }
                el.appendChild(handle);
                resizeHandles[edge] = handle;
            }
        }

        const win = {
            captureReloadState: typeof captureReloadState === 'function' ? captureReloadState : null,
            el, frame, body, header, titleEl, title, resizable, kind, params,
            minWidth, minHeight, resizeHandles, exteriorResize, guestResizeClearance,
            desktopWidth: width,
            desktopHeight: height || 200,
            placeable: isPlaceable,
            privatePlacement: isPrivatePlacement,
            entityId: null,
            lastEntityId: null,
            ownsEntity: false,
            cssObj: null,
            prev2D: null,
            minimized: false,
            minimizedEl: null,
            // Where this window's minimized box sits when the user dragged it
            // off the bottom bar: viewport {x, y}, or null while it belongs to
            // the shared row. Remembered across restore/minimize cycles, since
            // a box that was deliberately parked somewhere should come back
            // there rather than silently rejoining the row.
            minimizedFreePosition: null,
            // Set when a press on the box turned into a drag, so the click
            // that follows the release does not also restore or close it.
            minimizedDragMoved: false,
            // The native CSS corner has no JS gesture end. A ResizeObserver
            // plus a trailing debounce commits that path; explicit edge grips
            // commit on release through the same size boundary.
            resizeObserver: null,
            resizeTimer: null,
            resizeShield: null,
            finishEdgeResize: null,
            // The rect to go back to when a maximized window is restored. Its
            // presence IS the maximized flag.
            preMaximize: null,
            onDispose: typeof onDispose === 'function' ? onDispose : null,
            onPlacementChange: typeof onPlacementChange === 'function'
                ? onPlacementChange
                : null,
            onVisibilityChange: typeof onVisibilityChange === 'function'
                ? onVisibilityChange
                : null,
            // Windows start visible, so only a flip to hidden notifies.
            lastNotifiedVisible: true,
            setTitle: (nextTitle) => {
                if (!this.windows.has(win)) return false;
                const next = String(nextTitle || 'Window');
                win.title = next;
                titleEl.textContent = next;
                if (win.minimizedEl) {
                    const restore = win.minimizedEl.querySelector('.grid-window-minimized-restore');
                    if (restore) {
                        restore.textContent = next;
                        restore.title = `Restore ${next}`;
                        restore.setAttribute('aria-label', `Restore ${next}`);
                    }
                    const close = win.minimizedEl.querySelector('.grid-window-minimized-close');
                    if (close) {
                        close.title = `Close ${next}`;
                        close.setAttribute('aria-label', `Close ${next}`);
                    }
                }
                return true;
            },
            refresh: typeof refresh === 'function' ? () => {
                if (!this.windows.has(win)) return false;
                refresh(win);
                return true;
            } : null,
            setTab: typeof setTab === 'function' ? (name) => {
                if (!this.windows.has(win)) return false;
                setTab(name, win);
                return true;
            } : null,
            activate: () => this._activate(win),
            close: () => this._close(win),
            minimize: () => this._minimize(win),
            restore: () => this._restoreMinimized(win),
            toggleMaximize: () => this._toggleMaximize(win),
            isMaximized: () => win.preMaximize !== null,
            setPrivatePlacement: (value) => {
                if (!this.windows.has(win) || win.entityId || !win.placeable) return false;
                win.privatePlacement = value === true;
                syncPrivacyChrome();
                return true;
            },
            toggle3D: () => this._toggle3D(win)
        };

        const syncPrivacyChrome = () => {
            const isPrivate = win.privatePlacement === true;
            const privacyLabel = isPrivate
                ? 'Private in world — click to make visible to others'
                : 'Visible in world — click to make private';
            privacyBtn.title = privacyLabel;
            privacyBtn.setAttribute('aria-label', privacyLabel);
            privacyBtn.setAttribute('aria-pressed', String(isPrivate));
            privacyBtn.style.color = isPrivate ? '#a78bfa' : '#aaa';
            setGridIcon(privacyBtn, isPrivate ? 'lock' : 'lockOpen', { size: 13 });
            if (!win.entityId) {
                toggle3dBtn.title = isPrivate
                    ? 'Place private window in world (contents visible only to you)'
                    : 'Place in world (visible to others)';
                toggle3dBtn.setAttribute('aria-label', toggle3dBtn.title);
            }
        };

        closeBtn.addEventListener('click', () => win.close());
        minimizeBtn.addEventListener('click', () => win.minimize());
        maximizeBtn.addEventListener('click', () => win.toggleMaximize());
        toggle3dBtn.addEventListener('click', () => win.toggle3D());
        privacyBtn.addEventListener('click', () => {
            win.setPrivatePlacement(!win.privatePlacement);
        });
        win.toggle3dBtn = toggle3dBtn;
        toggle3dBtn.hidden = !isPlaceable;
        toggle3dBtn.disabled = !isPlaceable;
        win.privacyBtn = privacyBtn;
        win.privateBadge = privateBadge;
        win.move3dBtn = move3dBtn;
        // Keep the original handle while exposing the distinct placed-state
        // badge above. Existing callers may still inspect the desktop toggle.
        win.privateIndicator = privacyBtn;
        win.minimizeBtn = minimizeBtn;
        win.maximizeBtn = maximizeBtn;
        this._syncMaximizeChrome(win);
        syncPrivacyChrome();

        // Focus desktop windows. A placed window lives in a full-screen CSS3D
        // overlay, so explicitly stop its press at the live DOM surface: no
        // document-level world handler should interpret a control press as a
        // gesture on the WebGL scene underneath.
        el.addEventListener('mousedown', (e) => {
            el.style.zIndex = `${++this.zCounter}`;
            if (win.entityId) e.stopPropagation();
        });

        // Title-bar drag: moves the window in 2D; in 3D mode it hands the
        // anchor entity to the normal entity-drag tools instead.
        const beginPlacedDrag = (e) => {
            if (e.button !== 0 || !win.entityId) return false;
            e.preventDefault();
            e.stopPropagation();
            header.style.cursor = 'grabbing';
            const restoreCursor = () => {
                header.style.cursor = win.entityId ? 'grab' : 'move';
                window.removeEventListener('mouseup', restoreCursor);
            };
            window.addEventListener('mouseup', restoreCursor);
            this.grid.modules.emit('entity:mousedown', {
                entityId: win.entityId,
                screenX: e.clientX,
                screenY: e.clientY,
                alt: e.altKey === true,
                source: 'placed-window'
            });
            return true;
        };

        // Dragging by the title bar. Kept as its own function because the
        // condition it encodes is subtle: a drag can only be started from
        // something OUTSIDE the window's body. Measured with a browser panel — a
        // press inside the body is delivered, and then every move goes to the
        // page's own process, so the window never follows. That is why content
        // which wants the whole window (a page in full screen) is inset below this
        // bar rather than covering it.
        const beginWindowDrag = (e) => {
            if (!this.windows.has(win) || e.button !== 0) return false;
            if (beginPlacedDrag(e)) return true;
            // A desktop-maximized window has no meaningful drag position.
            // Letting this gesture install move handlers leaves it marked
            // maximized while mouse-up clamps it back to the ordinary inset
            // bounds. Besides shrinking an edge-to-edge window, that creates
            // an impossible half-maximized state. Double-click remains the
            // explicit title-bar gesture that restores the saved rect.
            if (win.preMaximize !== null) return false;
            e.preventDefault();

            const offsetX = e.clientX - el.offsetLeft;
            const offsetY = e.clientY - el.offsetTop;
            const move = (ev) => {
                el.style.left = `${ev.clientX - offsetX}px`;
                el.style.top = `${ev.clientY - offsetY}px`;
            };
            const up = () => {
                window.removeEventListener('mousemove', move);
                window.removeEventListener('mouseup', up);
                this._clampDesktopWindow(win);
            };
            window.addEventListener('mousemove', move);
            window.addEventListener('mouseup', up);
            return true;
        };

        // The chrome controls own their presses; title-bar gestures (drag,
        // double-click, context menu) must never also fire from inside them.
        const onChromeButton = (target) => [
            closeBtn, minimizeBtn, maximizeBtn, toggle3dBtn, privacyBtn, move3dBtn
        ].some((btn) => btn.contains(target));

        header.addEventListener('mousedown', (e) => {
            if (e.button !== 0 || onChromeButton(e.target)) return;
            beginWindowDrag(e);
        });

        // WebKit emits compatibility mouse events only after a finger lifts.
        // Own the live touch/pen stream on the title bar, while body scrolling,
        // text selection and chrome-button taps retain their native behavior.
        // A second finger may start this drag while the first holds the world
        // joystick; ownership belongs to this pointer, not the global primary.
        // Placed windows keep the existing permission-aware entity drag funnel.
        header.addEventListener('pointerdown', (e) => {
            if ((e.pointerType !== 'touch' && e.pointerType !== 'pen')
                || e.button !== 0 || onChromeButton(e.target)
                || !this.windows.has(win) || win.entityId || win.minimized
                || win.preMaximize !== null || this.windowTouchDrag) return;
            e.preventDefault();
            e.stopPropagation();
            el.style.zIndex = `${++this.zCounter}`;
            const pointerId = e.pointerId;
            const offsetX = e.clientX - el.offsetLeft;
            const offsetY = e.clientY - el.offsetTop;
            const move = (event) => {
                if (event.pointerId !== pointerId) return;
                if (!this.windows.has(win) || win.entityId || win.minimized || win.preMaximize !== null) {
                    finish();
                    return;
                }
                event.preventDefault();
                el.style.left = `${event.clientX - offsetX}px`;
                el.style.top = `${event.clientY - offsetY}px`;
            };
            const end = (event) => {
                if (event.pointerId === pointerId) finish();
            };
            const finish = () => {
                if (this.windowTouchDrag?.cancel !== finish) return;
                this.windowTouchDrag = null;
                window.removeEventListener('pointermove', move, true);
                window.removeEventListener('pointerup', end, true);
                window.removeEventListener('pointercancel', end, true);
                window.removeEventListener('blur', finish);
                header.removeEventListener('lostpointercapture', end);
                try { header.releasePointerCapture?.(pointerId); } catch {}
                if (this.windows.has(win) && !win.entityId && !win.minimized && win.preMaximize === null) {
                    this._clampDesktopWindow(win);
                }
            };
            this.windowTouchDrag = { win, cancel: finish };
            window.addEventListener('pointermove', move, { passive: false, capture: true });
            window.addEventListener('pointerup', end, true);
            window.addEventListener('pointercancel', end, true);
            window.addEventListener('blur', finish);
            header.addEventListener('lostpointercapture', end);
            try { header.setPointerCapture?.(pointerId); } catch {}
        });

        // Double-click on the title bar toggles maximize, the desktop-OS
        // convention. toggleMaximize itself refuses placed and fixed-size
        // windows, so a 3D title bar keeps meaning "drag to move".
        header.addEventListener('dblclick', (e) => {
            if (onChromeButton(e.target)) return;
            win.toggleMaximize();
        });

        // The dedicated grip makes the 3D move path visible instead of
        // relying on users discovering that the entire title bar is special.
        // It uses the same permission-aware entity drag funnel as the title.
        move3dBtn.addEventListener('mousedown', beginPlacedDrag);
        move3dBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });

        // The live CSS3D surface hides the anchor mesh, so a right-click on
        // its title bar never reaches the WebGL raycaster. Forward that
        // gesture through the same entity menu path as a visible mesh. Keep
        // the body untouched because its content may own context menus of its
        // own (the Objects hierarchy is one example).
        header.addEventListener('contextmenu', (e) => {
            if (!win.entityId || onChromeButton(e.target)) return;
            e.preventDefault();
            e.stopPropagation();
            this.grid.modules.emit('entity:rightclicked', {
                entityId: win.entityId,
                screenX: e.clientX,
                screenY: e.clientY,
                source: 'placed-window'
            });
        });

        document.body.appendChild(el);
        this.windows.add(win);
        for (const [edge, handle] of Object.entries(resizeHandles)) {
            handle.addEventListener('mousedown', (event) => {
                this._beginEdgeResize(win, edge, event);
            });
        }
        this._clampDesktopWindow(win);
        // Observed for the window's whole life, not only while placed: a desktop
        // resize has to refresh the fallback dimensions too, and one
        // construction site with one teardown site in _discard is what survives
        // the hot-reload matrix. The guard is required — the fake DOM in
        // test/window-manager.test.mjs has no ResizeObserver.
        if (typeof ResizeObserver === 'function') {
            win.resizeObserver = new ResizeObserver(() => {
                this._syncNativeFrameSize(win);
                this._onWindowElementResize(win);
            });
            win.resizeObserver.observe(el);
            if (frame !== el) win.resizeObserver.observe(frame);
        }
        // A back-reference from the content node to its own window, so content can
        // close itself or start a drag without the code that BUILT it having to
        // hand the handle over. That distinction matters for adopted windows: a
        // kind builder returns options before the window exists, so it has no
        // handle to pass on, and a panel rebuilt from an anchor would otherwise be
        // the one case unable to act on its own window.
        if (content && typeof content === 'object') content._gridWindowHandle = win;
        return win;
    }

    _syncNativeFrameSize(win) {
        const frame = win?.frame;
        if (!win?.exteriorResize || !frame || !this.windows.has(win)) return;
        // Chromium writes pixel dimensions on the element it natively resizes.
        // Reflect those onto the placement host, then return the frame to fill
        // sizing so custom edge drags, restores, and network sizes still work.
        if (frame.style.width === '100%' && frame.style.height === '100%') return;
        if (win.preMaximize === null) {
            const width = finiteDimension(frame.offsetWidth, Number.parseFloat(frame.style.width));
            const height = finiteDimension(frame.offsetHeight, Number.parseFloat(frame.style.height));
            const maxWidth = Number.parseFloat(win.el.style.maxWidth) || window.innerWidth;
            const maxHeight = Number.parseFloat(win.el.style.maxHeight) || window.innerHeight;
            win.el.style.width = `${Math.round(THREE.MathUtils.clamp(width, win.minWidth, Math.max(win.minWidth, maxWidth)))}px`;
            win.el.style.height = `${Math.round(THREE.MathUtils.clamp(height, win.minHeight, Math.max(win.minHeight, maxHeight)))}px`;
        }
        frame.style.width = '100%';
        frame.style.height = '100%';
    }

    _placedWindowResizePoint(win, clientX, clientY) {
        if (!win?.cssObj || !win.entityId) return null;
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?.api?.getRenderCamera?.() || scene?.renderCamera || scene?.camera;
        if (!camera) return null;
        const canvas = scene?.renderer?.domElement || this.fallbackCanvas;
        const bounds = canvas?.getBoundingClientRect?.() || {
            left: 0,
            top: 0,
            width: window.innerWidth,
            height: window.innerHeight
        };
        const viewportWidth = finiteDimension(bounds.width, window.innerWidth);
        const viewportHeight = finiteDimension(bounds.height, window.innerHeight);
        const x = ((Number(clientX) - (Number(bounds.left) || 0)) / viewportWidth) * 2 - 1;
        const y = -((Number(clientY) - (Number(bounds.top) || 0)) / viewportHeight) * 2 + 1;

        camera.updateWorldMatrix?.(true, false);
        this.placedWindowRaycaster.setFromCamera(new THREE.Vector2(x, y), camera);
        win.cssObj.updateMatrixWorld?.(true);
        const matrix = win.cssObj.matrixWorld;
        if (!matrix || Math.abs(matrix.determinant?.() ?? 0) < 1e-12) return null;

        this.placedWindowInverseMatrix.copy(matrix).invert();
        this.placedWindowLocalOrigin.copy(this.placedWindowRaycaster.ray.origin)
            .applyMatrix4(this.placedWindowInverseMatrix);
        this.placedWindowLocalDirection.copy(this.placedWindowRaycaster.ray.direction)
            .transformDirection(this.placedWindowInverseMatrix);
        const denominator = this.placedWindowLocalDirection.z;
        if (Math.abs(denominator) < 1e-9) return null;
        const distanceAlongLocalRay = -this.placedWindowLocalOrigin.z / denominator;
        if (distanceAlongLocalRay < 0) return null;
        this.placedWindowLocalPoint.copy(this.placedWindowLocalDirection)
            .multiplyScalar(distanceAlongLocalRay)
            .add(this.placedWindowLocalOrigin);
        return {
            x: this.placedWindowLocalPoint.x,
            // DOM pixels grow downward while the CSS3D plane's local Y grows up.
            y: -this.placedWindowLocalPoint.y
        };
    }

    _beginEdgeResize(win, edge, event) {
        if (!win?.resizable || !this.windows.has(win) || win.preMaximize !== null
            || event?.button !== 0) return false;
        event.preventDefault?.();
        event.stopPropagation?.();

        const rect = win.el.getBoundingClientRect?.() || {};
        const startWidth = finiteDimension(
            win.el.offsetWidth,
            win.el.clientWidth,
            Number.parseFloat(win.el.style.width),
            win.desktopWidth
        );
        const startHeight = finiteDimension(
            win.el.offsetHeight,
            win.el.clientHeight,
            Number.parseFloat(win.el.style.height),
            win.desktopHeight
        );
        const startLeft = Number.isFinite(Number(rect.left))
            ? Number(rect.left)
            : Number.parseFloat(win.el.style.left) || 0;
        const startTop = Number.isFinite(Number(rect.top))
            ? Number(rect.top)
            : Number.parseFloat(win.el.style.top) || 0;
        const startScreen = {
            x: Number(event.clientX) || 0,
            y: Number(event.clientY) || 0
        };
        const startPlaced = win.entityId
            ? this._placedWindowResizePoint(win, startScreen.x, startScreen.y)
            : null;
        // A corner grip drives both axes; the edges each drive one. Which side
        // stays pinned is what separates a left drag from a right one.
        const horizontal = edge !== 'bottom';
        const vertical = edge === 'bottom' || edge.includes('-');
        const pinsRightEdge = edge === 'left' || edge.endsWith('-left');
        const pinsBottomEdge = edge.startsWith('top-');
        const cursor = edge === 'bottom-left' || edge === 'top-right'
            ? 'nesw-resize'
            : edge === 'bottom-right' || edge === 'top-left' ? 'nwse-resize'
                : edge === 'bottom' ? 'ns-resize' : 'ew-resize';

        // A browser guest can steal all motion after the initial edge press.
        // A temporary top-level shield owns the rest of this one gesture in
        // both desktop and CSS3D forms, then disappears on release.
        win.finishEdgeResize?.();
        const shield = document.createElement('div');
        shield.className = 'grid-window-resize-shield';
        shield.style.cursor = cursor;
        document.body.appendChild(shield);
        win.resizeShield = shield;

        const move = (moveEvent) => {
            if (!this.windows.has(win)) return;
            moveEvent.preventDefault?.();
            moveEvent.stopPropagation?.();
            let deltaX = (Number(moveEvent.clientX) || 0) - startScreen.x;
            let deltaY = (Number(moveEvent.clientY) || 0) - startScreen.y;
            if (win.entityId && startPlaced) {
                const current = this._placedWindowResizePoint(
                    win,
                    moveEvent.clientX,
                    moveEvent.clientY
                );
                if (current) {
                    // A CSS3DObject is centered on its anchor. Doubling the
                    // local-plane delta keeps the dragged edge under the
                    // pointer while the opposite edge expands symmetrically.
                    deltaX = (current.x - startPlaced.x) * 2;
                    deltaY = (current.y - startPlaced.y) * 2;
                }
            }

            const maxWidth = Math.max(
                win.minWidth,
                Number.parseFloat(win.el.style.maxWidth)
                    || window.innerWidth - DESKTOP_WINDOW_MARGIN * 2
            );
            const maxHeight = Math.max(
                win.minHeight,
                Number.parseFloat(win.el.style.maxHeight)
                    || window.innerHeight - DESKTOP_WINDOW_MARGIN * 2
            );
            if (horizontal) {
                const requested = pinsRightEdge
                    ? startWidth - deltaX
                    : startWidth + deltaX;
                const width = THREE.MathUtils.clamp(requested, win.minWidth, maxWidth);
                win.el.style.width = `${Math.round(width)}px`;
                if (!win.entityId && pinsRightEdge) {
                    win.el.style.left = `${Math.round(startLeft + startWidth - width)}px`;
                }
            }
            if (vertical) {
                const height = THREE.MathUtils.clamp(
                    pinsBottomEdge ? startHeight - deltaY : startHeight + deltaY,
                    win.minHeight,
                    maxHeight
                );
                win.el.style.height = `${Math.round(height)}px`;
                if (!win.entityId && pinsBottomEdge) {
                    win.el.style.top = `${Math.round(startTop + startHeight - height)}px`;
                }
            }
            this.placedWindowOcclusionDirty = true;
        };

        const finish = () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', finish);
            window.removeEventListener('blur', finish);
            shield.removeEventListener?.('mousemove', move);
            shield.removeEventListener?.('mouseup', finish);
            shield.remove();
            if (win.resizeShield === shield) win.resizeShield = null;
            if (win.finishEdgeResize === finish) win.finishEdgeResize = null;
            if (!this.windows.has(win)) return;
            this._cancelWindowSizeCommit(win);
            this._commitWindowSize(win);
            if (!win.entityId) this._clampDesktopWindow(win);
        };

        win.finishEdgeResize = finish;
        shield.addEventListener('mousemove', move);
        shield.addEventListener('mouseup', finish);
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', finish);
        // A mouse release outside the app is not guaranteed to return to this
        // window. Blur is the cancellation seam that prevents the full-screen
        // guest shield from surviving an abandoned gesture.
        window.addEventListener('blur', finish);
        return true;
    }

    // The native corner produces no JS event and no gesture end, so a settled
    // size is inferred from the observer going quiet. Edge grips finish
    // explicitly but share this path while moving. Trailing debounce,
    // in the house style (cf. SpaceManager._schedulePersist): a drag collapses to
    // one commit, which matters because every broadcast bumps a world revision
    // and peers hard-fail on revision gaps.
    _onWindowElementResize(win) {
        if (this._destroyed || !this.windows.has(win)) return;
        if (win.resizeTimer) clearTimeout(win.resizeTimer);
        win.resizeTimer = setTimeout(() => {
            win.resizeTimer = null;
            this._commitWindowSize(win);
        }, WINDOW_RESIZE_COMMIT_DELAY);
    }

    _cancelWindowSizeCommit(win) {
        if (!win?.resizeTimer) return;
        clearTimeout(win.resizeTimer);
        win.resizeTimer = null;
    }

    // Fill the viewport, or go back to the previous rect. Only for desktop
    // windows: a placed window's size is its shape in the world, and "the
    // viewport" means nothing to it — the 3D form keeps its resize grips and
    // native corner, while the maximize control is hidden exactly like minimize.
    _toggleMaximize(win, { maximized = null } = {}) {
        if (!win?.el || !this.windows.has(win) || !win.resizable) return false;
        if (win.entityId) return false;
        const shouldMaximize = maximized === null ? win.preMaximize === null : maximized === true;
        if (shouldMaximize === (win.preMaximize !== null)) return false;
        // A maximize on a minimized window would restore into a rect the user
        // cannot see being replaced.
        if (win.minimized) this._restoreMinimized(win, { focus: false });

        if (shouldMaximize) {
            const rect = win.el.getBoundingClientRect();
            win.preMaximize = {
                left: win.el.style.left,
                top: win.el.style.top,
                width: `${Math.round(rect.width)}px`,
                height: `${Math.round(rect.height)}px`
            };
            this._applyMaximizedRect(win);
        } else {
            const previous = win.preMaximize;
            win.preMaximize = null;
            win.el.style.left = previous.left;
            win.el.style.top = previous.top;
            win.el.style.width = previous.width;
            win.el.style.height = previous.height;
            this._clampDesktopWindow(win);
        }
        this._syncMaximizeChrome(win);
        this._activate(win);
        return true;
    }

    // Fill the viewport, inset by the same margin _clampDesktopWindow uses so
    // maximized and clamped agree on how large a window may be.
    _applyMaximizedRect(win) {
        const margin = this.maximizeWindowsEdgeToEdge ? 0 : DESKTOP_WINDOW_MARGIN;
        const width = Math.max(80, window.innerWidth - margin * 2);
        const height = Math.max(80, window.innerHeight - margin * 2);
        win.el.style.left = `${margin}px`;
        win.el.style.top = `${margin}px`;
        win.el.style.width = `${width}px`;
        win.el.style.height = `${height}px`;
        // The ordinary desktop limits reserve the standard margin. Override
        // them while maximized so the edge-to-edge option can truly reach the
        // viewport boundary rather than being capped at the inset size.
        win.el.style.maxWidth = `${width}px`;
        win.el.style.maxHeight = `${height}px`;
        win.el.dataset.gridWindowEdgeToEdge = String(
            this.maximizeWindowsEdgeToEdge
        );
    }

    _setMaximizeWindowsEdgeToEdge(value) {
        const next = normalizeMaximizeWindowsEdgeToEdge(value);
        if (next === this.maximizeWindowsEdgeToEdge) return false;
        this.maximizeWindowsEdgeToEdge = next;
        for (const win of this.windows) {
            if (win.preMaximize !== null && !win.entityId && !win.minimized) {
                this._applyMaximizedRect(win);
            }
        }
        return true;
    }

    _syncMaximizeChrome(win) {
        const button = win?.maximizeBtn;
        if (!button) return;
        const maximized = win.preMaximize !== null;
        if (win.el?.dataset) win.el.dataset.gridWindowMaximized = String(maximized);
        if (!maximized && win.el?.dataset) win.el.dataset.gridWindowEdgeToEdge = 'false';
        // The custom grips are disabled through CSS while maximized. Keep the
        // native bottom-right corner in the same state so it cannot produce a
        // resized-but-still-maximized intermediate rect.
        if (win.el?.style) {
            win.el.style.resize = maximized
                ? 'none'
                : win.resizable && !win.exteriorResize ? 'both' : 'none';
        }
        if (win.frame?.style) win.frame.style.resize = !maximized && win.resizable ? 'both' : 'none';
        setGridIcon(button, maximized ? 'windowRestore' : 'windowMaximize', { size: 13 });
        button.title = maximized ? 'Restore' : 'Maximize';
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-pressed', String(maximized));
    }

    // Write a settled pixel size onto the anchor entity and commit it through the
    // same boundary every other property change uses, so it replicates to peers
    // and persists with the space. Before this, `entity.data.width/height` were
    // written once at placement and never again, so another user's placeholder
    // plane kept the size the window had when it was placed.
    _commitWindowSize(win) {
        if (this._destroyed || !this.windows.has(win) || !win.el) return false;
        const width = Math.round(win.el.offsetWidth || win.el.clientWidth || 0);
        const height = Math.round(win.el.offsetHeight || win.el.clientHeight || 0);
        // A hidden placed window measures 0x0: CSS3DRenderer writes
        // `display:none` on the element when its CSS3DObject is invisible, which
        // _syncPlacedWindowVisibility does for a layer the user switched away
        // from. Committing that would collapse every peer's placeholder.
        if (width <= 0 || height <= 0) return false;

        if (!win.entityId) {
            // A desktop resize. Nothing to replicate, but these are the
            // fallbacks placedWindowPixelSize and _clampDesktopWindow read, and
            // they were previously frozen at their construction values.
            win.desktopWidth = width;
            win.desktopHeight = height;
            return false;
        }
        // Never rewrite an anchor this client does not own; a foreign live view
        // is a courtesy, not authority over someone else's object.
        if (!win.ownsEntity) return false;

        const entity = this.grid.modules.get('core.entities')?.api?.get?.(win.entityId);
        if (!entity?.data) return false;
        if (entity.data.width === width && entity.data.height === height) return false;

        // Both halves are required: the local write is what persistence
        // serializes (it deep-clones entity.data), and the overrides are what
        // reach peers — commitEntityTransform deliberately never writes its
        // overrides into local data.
        entity.data.width = width;
        entity.data.height = height;
        // The owner's own placeholder mesh is hidden behind the live DOM view, so
        // this is invisible to them — but leaving it at the placement size makes
        // the anchor's data and its geometry disagree, which anything reading the
        // mesh (raycasting, occlusion, a later re-adoption) would then get wrong.
        entity.applyPanelSize?.();
        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(win.entityId, {
            propertyOverrides: { width, height }
        });
        return true;
    }

    _clampDesktopWindow(win) {
        if (!win?.el || win.entityId || win.minimized) return false;
        const maxWidth = Math.max(80, window.innerWidth - DESKTOP_WINDOW_MARGIN * 2);
        const maxHeight = Math.max(80, window.innerHeight - DESKTOP_WINDOW_MARGIN * 2);
        win.el.style.maxWidth = `${maxWidth}px`;
        win.el.style.maxHeight = `${maxHeight}px`;

        const rect = win.el.getBoundingClientRect?.();
        const measuredWidth = Number(rect?.width) > 0
            ? Number(rect.width)
            : Math.min(Number(win.desktopWidth) || 260, maxWidth);
        const measuredHeight = Number(rect?.height) > 0
            ? Number(rect.height)
            : Math.min(Number(win.desktopHeight) || 200, maxHeight);
        const position = clampDesktopWindowPosition({
            x: Number.parseFloat(win.el.style.left),
            y: Number.parseFloat(win.el.style.top),
            width: measuredWidth,
            height: measuredHeight
        });
        win.el.style.left = `${position.x}px`;
        win.el.style.top = `${position.y}px`;
        return true;
    }

    _ensureStyles() {
        let style = document.getElementById('grid-window-styles');
        if (!style) {
            style = document.createElement('style');
            style.id = 'grid-window-styles';
            document.head.appendChild(style);
        }
        this.styleEl = style;

        // Rewrite the owned sheet when used so a hot-reloaded manager never
        // inherits stale window rules from an earlier generation.
        style.textContent = `
            .grid-window, .grid-window-frame { display: flex; flex-direction: column; }
            .grid-window[hidden] { display: none; }
            .grid-window-resize-handle {
                position: absolute;
                z-index: 2147483646;
                display: block;
                touch-action: none;
                user-select: none;
            }
            .grid-window-resize-handle[data-edge="left"] {
                top: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                bottom: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                left: 0;
                width: ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px;
                cursor: ew-resize;
            }
            .grid-window-resize-handle[data-edge="right"] {
                top: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                right: 0;
                bottom: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                width: ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px;
                cursor: ew-resize;
            }
            .grid-window-resize-handle[data-edge="bottom"] {
                right: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                bottom: 0;
                left: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                height: ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px;
                cursor: ns-resize;
            }
            .grid-window-resize-handle[data-edge="top-left"],
            .grid-window-resize-handle[data-edge="top-right"] {
                top: 0;
                width: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                height: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
            }
            .grid-window-resize-handle[data-edge="top-left"] {
                left: 0;
                cursor: nwse-resize;
                /* Leave the title-bar controls inside the frame strips clear. */
                clip-path: polygon(
                    0 0,
                    ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px 0,
                    ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px,
                    ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px,
                    ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px,
                    0 ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px
                );
            }
            .grid-window-resize-handle[data-edge="top-right"] {
                right: 0;
                cursor: nesw-resize;
                clip-path: polygon(
                    0 0,
                    ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px 0,
                    ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px,
                    ${WINDOW_CORNER_RESIZE_HANDLE_REACH - WINDOW_EDGE_RESIZE_HANDLE_SIZE}px ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px,
                    ${WINDOW_CORNER_RESIZE_HANDLE_REACH - WINDOW_EDGE_RESIZE_HANDLE_SIZE}px ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px,
                    0 ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px
                );
            }
            .grid-window-resize-handle[data-edge="bottom-left"] {
                bottom: 0;
                left: 0;
                width: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                height: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                cursor: nesw-resize;
                /* An L, not a square. The filled arms are the frame strip the
                   body's margin already reserves; the notch is the only part of
                   the square that would reach inward past it, to within ~3px of
                   an Electron guest — close enough that the press lands but the
                   motion after it goes to the guest. Clipped away, every
                   pressable pixel keeps the same clearance the edge strips have. */
                clip-path: polygon(
                    0 0,
                    ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px 0,
                    ${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px ${WINDOW_CORNER_RESIZE_HANDLE_REACH - WINDOW_EDGE_RESIZE_HANDLE_SIZE}px,
                    ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px ${WINDOW_CORNER_RESIZE_HANDLE_REACH - WINDOW_EDGE_RESIZE_HANDLE_SIZE}px,
                    ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px,
                    0 ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px
                );
            }
            .grid-window[data-grid-window-exterior-resize="true"] {
                --resize-gap: 0px;
            }
            .grid-window[data-grid-window-guest-clearance="true"] {
                --resize-gap: ${ELECTRON_GUEST_RESIZE_CLEARANCE}px;
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-frame > .grid-window-body {
                border-radius: 0 0 5px 5px;
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="left"] {
                left: calc(-${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px - var(--resize-gap));
                top: 0;
                bottom: 0;
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="right"] {
                right: calc(-${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px - var(--resize-gap));
                top: 0;
                bottom: 0;
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="bottom"] {
                bottom: calc(-${WINDOW_EDGE_RESIZE_HANDLE_SIZE}px - var(--resize-gap));
                left: 0;
                right: 0;
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="top-left"],
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="top-right"],
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="bottom-left"],
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="bottom-right"] {
                width: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                height: ${WINDOW_CORNER_RESIZE_HANDLE_REACH}px;
                clip-path: none;
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="top-left"],
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="top-right"] {
                top: calc(-${WINDOW_CORNER_RESIZE_HANDLE_REACH}px - var(--resize-gap));
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="bottom-left"],
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="bottom-right"] {
                bottom: calc(-${WINDOW_CORNER_RESIZE_HANDLE_REACH}px - var(--resize-gap));
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="top-left"],
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="bottom-left"] {
                left: calc(-${WINDOW_CORNER_RESIZE_HANDLE_REACH}px - var(--resize-gap));
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="top-right"],
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="bottom-right"] {
                right: calc(-${WINDOW_CORNER_RESIZE_HANDLE_REACH}px - var(--resize-gap));
            }
            .grid-window[data-grid-window-exterior-resize="true"] > .grid-window-resize-handle[data-edge="bottom-right"] {
                cursor: nwse-resize;
            }
            .grid-window[data-grid-window-maximized="true"] > .grid-window-resize-handle {
                pointer-events: none;
            }
            .grid-window[data-grid-window-edge-to-edge="true"],
            .grid-window[data-grid-window-edge-to-edge="true"] > .grid-window-body,
            .grid-window[data-grid-window-edge-to-edge="true"] > .grid-window-frame,
            .grid-window[data-grid-window-edge-to-edge="true"] > .grid-window-frame > .grid-window-body {
                border-radius: 0 !important;
            }
            .grid-window-resize-shield,
            .grid-window-drag-shield {
                position: fixed;
                inset: 0;
                z-index: 2147483647;
                background: transparent;
                user-select: none;
            }
            .grid-window-body,
            .grid-window-body * {
                scrollbar-width: thin;
                scrollbar-color: #4a4a58 transparent;
            }
            .grid-window-body::-webkit-scrollbar,
            .grid-window-body *::-webkit-scrollbar {
                width: 8px;
                height: 8px;
            }
            .grid-window-body::-webkit-scrollbar-track,
            .grid-window-body *::-webkit-scrollbar-track {
                background: transparent;
            }
            .grid-window-body::-webkit-scrollbar-thumb,
            .grid-window-body *::-webkit-scrollbar-thumb {
                min-height: 28px;
                border: 2px solid transparent;
                border-radius: 999px;
                background: #4a4a58;
                background-clip: padding-box;
            }
            .grid-window-body::-webkit-scrollbar-thumb:hover,
            .grid-window-body *::-webkit-scrollbar-thumb:hover {
                background: #6b7280;
                background-clip: padding-box;
            }
            .grid-window-body::-webkit-scrollbar-corner,
            .grid-window-body *::-webkit-scrollbar-corner {
                background: transparent;
            }
            .grid-window-private-badge {
                display: inline-flex;
                flex: 0 0 auto;
                align-items: center;
                gap: 4px;
                padding: 3px 6px;
                border: 1px solid rgba(167, 139, 250, 0.5);
                border-radius: 999px;
                color: #c4b5fd;
                background: rgba(91, 33, 182, 0.22);
                font-size: 10px;
                font-weight: 700;
                letter-spacing: 0.02em;
                line-height: 1;
                cursor: help;
            }
            .grid-window-private-badge[hidden] { display: none; }
            .grid-window-move-3d { touch-action: none; }
            .grid-window-minimized-dock {
                position: fixed;
                left: ${MINIMIZED_DOCK_INSET}px;
                right: ${MINIMIZED_DOCK_INSET}px;
                bottom: ${MINIMIZED_DOCK_INSET}px;
                display: flex;
                flex-wrap: wrap;
                align-items: flex-end;
                gap: 8px;
                pointer-events: none;
                z-index: 9999;
            }
            .grid-window-minimized {
                box-sizing: border-box;
                display: flex;
                flex: 0 1 ${MINIMIZED_BOX_WIDTH}px;
                min-width: 140px;
                max-width: ${MINIMIZED_BOX_WIDTH}px;
                height: ${MINIMIZED_BOX_HEIGHT}px;
                overflow: hidden;
                pointer-events: auto;
                color: #eee;
                background: rgba(20, 20, 30, 0.96);
                border: 1px solid #555;
                border-radius: 6px;
                box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
                font: 13px system-ui, sans-serif;
                user-select: none;
            }
            .grid-window-minimized:hover,
            .grid-window-minimized:focus-within {
                border-color: #777;
                background: rgba(30, 30, 43, 0.98);
            }
            /* Fixed positioning is what takes a parked box out of the row's
               flex flow, so the boxes still docked close the gap behind it. */
            .grid-window-minimized--free {
                position: fixed;
                width: ${MINIMIZED_BOX_WIDTH}px;
                max-width: none;
            }
            .grid-window-minimized--dragging {
                z-index: 1;
                border-color: #8ab4ff;
                box-shadow: 0 10px 28px rgba(0, 0, 0, 0.6);
                cursor: grabbing;
                opacity: 0.92;
            }
            .grid-window-minimized--dragging * { cursor: grabbing; }
            /* The gap a dragged box would drop into. Sized from the box it
               stands in for, so the row does not reflow under the cursor. */
            .grid-window-minimized-slot {
                box-sizing: border-box;
                flex: 0 0 auto;
                height: ${MINIMIZED_BOX_HEIGHT}px;
                border: 1px dashed #6b7280;
                border-radius: 6px;
                background: rgba(255, 255, 255, 0.04);
                pointer-events: none;
            }
            .grid-window-minimized-restore,
            .grid-window-minimized-close {
                border: 0;
                color: inherit;
                background: transparent;
                font: inherit;
                cursor: pointer;
            }
            .grid-window-minimized-restore {
                flex: 1 1 auto;
                min-width: 0;
                overflow: hidden;
                padding: 0 10px;
                text-align: left;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .grid-window-minimized-close {
                flex: 0 0 34px;
                padding: 0;
                color: #aaa;
                font-size: 14px;
            }
            .grid-window-minimized-restore:hover,
            .grid-window-minimized-restore:focus-visible,
            .grid-window-minimized-close:hover,
            .grid-window-minimized-close:focus-visible {
                color: #fff;
                outline: none;
                background: rgba(255, 255, 255, 0.08);
            }
            @media (max-width: 480px) {
                .grid-window-minimized { flex-basis: 180px; min-width: 120px; }
            }
            /* Finger-sized title-bar controls. The inline chrome styles are
               sized for a mouse, hence !important; [hidden] still wins. */
            @media (pointer: coarse) {
                [data-grid-window-header] { gap: 0 !important; padding: 0 0 0 10px !important; }
                [data-grid-window-chrome]:not([hidden]) {
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    flex: 0 0 44px;
                    height: 44px;
                }
                .grid-window-minimized-close { flex-basis: 44px; }
            }
        `;
    }

    _ensureMinimizedDock() {
        if (this.minimizedDock?.parentNode) return this.minimizedDock;

        const dock = document.createElement('div');
        dock.className = 'grid-window-minimized-dock';
        dock.setAttribute('aria-label', 'Minimized windows');
        document.body.appendChild(dock);
        this.minimizedDock = dock;
        return dock;
    }

    // Bring an existing window back into view. Singleton producers use this
    // instead of manipulating z-index directly so a minimized copy is
    // restored before it is focused or treated as already open.
    _activate(win) {
        if (!this.windows.has(win)) return false;

        if (win.minimized) this._restoreMinimized(win);
        else {
            if (win.preMaximize !== null && !win.entityId) {
                this._applyMaximizedRect(win);
            } else {
                this._clampDesktopWindow(win);
            }
            win.el.style.zIndex = `${++this.zCounter}`;
        }
        return true;
    }

    _minimize(win) {
        // World windows are shared spatial objects rather than desktop
        // windows. Their minimize control is hidden while placed, and this
        // guard also protects callers using the handle programmatically.
        if (!this.windows.has(win) || win.minimized || win.entityId) return;
        if (this.windowTouchDrag?.win === win) this.windowTouchDrag.cancel();

        const item = document.createElement('div');
        item.className = 'grid-window-minimized';

        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'grid-window-minimized-restore';
        restoreBtn.textContent = win.title;
        restoreBtn.title = `Restore ${win.title}`;
        restoreBtn.setAttribute('aria-label', `Restore ${win.title}`);

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'grid-window-minimized-close';
        setGridIcon(closeBtn, 'close', { size: 14 });
        closeBtn.title = `Close ${win.title}`;
        closeBtn.setAttribute('aria-label', `Close ${win.title}`);

        // Both controls sit inside the drag surface, so the click that ends a
        // drag must not also act on the box it just moved.
        restoreBtn.addEventListener('click', (event) => {
            if (this._consumeMinimizedDragClick(win, event)) return;
            this._restoreMinimized(win);
        });
        closeBtn.addEventListener('click', (event) => {
            if (this._consumeMinimizedDragClick(win, event)) return;
            this._close(win);
        });
        item.append(restoreBtn, closeBtn);
        // The whole box is the drag handle — a box is too small to spend part
        // of it on a grip, and the label is the obvious thing to grab.
        item.addEventListener('mousedown', (event) => {
            this._beginMinimizedDrag(win, event);
        });
        this._ensureMinimizedDock().appendChild(item);

        win.minimized = true;
        win.minimizedEl = item;
        win.minimizedDragMoved = false;
        // A box the user parked away from the bottom bar earlier returns
        // there; one that never left the row joins its end.
        this._applyFreeMinimizedPosition(win);
        win.el.hidden = true;
        this._notifyVisibilityChange(win, false);
        restoreBtn.focus();
    }

    _restoreMinimized(win, { focus = true } = {}) {
        if (!this.windows.has(win) || !win.minimized) return;

        this._removeMinimizedEntry(win);
        win.el.hidden = false;
        this._clampDesktopWindow(win);
        win.el.style.zIndex = `${++this.zCounter}`;
        this._notifyVisibilityChange(win, true);
        if (focus) win.minimizeBtn?.focus();
    }

    _removeMinimizedEntry(win) {
        // Losing the element mid-gesture would strand the drag's listeners and
        // its drop gap, so the gesture ends first — on the box that still
        // exists — and commits wherever it had reached.
        if (this.minimizedDrag?.win === win) this.minimizedDrag.cancel();
        win.minimizedEl?.remove();
        win.minimizedEl = null;
        win.minimized = false;
        win.minimizedDragMoved = false;

        if (this.minimizedDock && !this.minimizedDock.children.length) {
            this.minimizedDock.remove();
            this.minimizedDock = null;
        }
    }

    // True once for the click that a completed drag leaves behind: the press
    // and the release both land on the box, so the browser reports a click the
    // user never meant. Any other press clears the flag, so a gesture that
    // never produced a click cannot swallow a later one.
    _consumeMinimizedDragClick(win, event) {
        if (!win?.minimizedDragMoved) return false;
        win.minimizedDragMoved = false;
        // Keyboard and programmatic activation report detail === 0 and do not
        // belong to the pointer gesture that armed this suppression.
        return event?.detail !== 0;
    }

    _isFreeMinimizedBox(node) {
        return node?.classList?.contains?.('grid-window-minimized--free') === true;
    }

    // Park a minimized box at a viewport position, or (with null) hand it back
    // to the bottom row's flex flow.
    _applyFreeMinimizedPosition(win, position = win?.minimizedFreePosition) {
        const item = win?.minimizedEl;
        if (!item) return false;

        if (!position || !Number.isFinite(Number(position.x)) || !Number.isFinite(Number(position.y))) {
            win.minimizedFreePosition = null;
            item.classList.remove('grid-window-minimized--free');
            item.style.left = '';
            item.style.top = '';
            item.style.width = '';
            return true;
        }

        win.minimizedFreePosition = { x: Number(position.x), y: Number(position.y) };
        item.classList.add('grid-window-minimized--free');
        this._clampFreeMinimizedBox(win);
        return true;
    }

    _clampFreeMinimizedBox(win) {
        const item = win?.minimizedEl;
        const position = win?.minimizedFreePosition;
        if (!item || !position) return false;

        const rect = item.getBoundingClientRect?.();
        const clamped = clampDesktopWindowPosition({
            x: position.x,
            y: position.y,
            width: Number(rect?.width) > 0 ? Number(rect.width) : MINIMIZED_BOX_WIDTH,
            height: Number(rect?.height) > 0 ? Number(rect.height) : MINIMIZED_BOX_HEIGHT,
            margin: MINIMIZED_DOCK_INSET
        });
        win.minimizedFreePosition = { x: clamped.x, y: clamped.y };
        item.style.left = `${clamped.x}px`;
        item.style.top = `${clamped.y}px`;
        return true;
    }

    // The band along the bottom edge that still counts as the shared row.
    // Release inside it and the box docks; release anywhere else and it stays
    // where it was dropped.
    _isOverMinimizedDock(y) {
        const viewportHeight = Number(window.innerHeight);
        if (!(viewportHeight > 0)) return false;

        let bandTop = viewportHeight - MINIMIZED_DOCK_BAND;
        const rect = this.minimizedDock?.getBoundingClientRect?.();
        // Docked boxes wrap onto more lines than the default band is deep, and
        // every one of those lines is part of the row.
        if (Number(rect?.height) > 0 && Number.isFinite(Number(rect?.top))) {
            bandTop = Math.min(bandTop, Number(rect.top) - MINIMIZED_DOCK_INSET);
        }
        return Number(y) >= bandTop;
    }

    // Which docked box a drop at (x, y) would land in front of, or null for
    // the end of the row. Reading order, so a wrapped row resolves the same way
    // a single line does: the first box whose right half the cursor has not yet
    // reached, on a line the cursor has not yet passed.
    _minimizedInsertionAnchor(win, x, y) {
        const candidates = [];
        for (const child of this.minimizedDock?.children || []) {
            // Only boxes still in the row are landmarks. The drop gap is not a
            // candidate for its own position, and a parked box holds no place
            // in the flow to land in front of.
            if (child.classList?.contains?.('grid-window-minimized') !== true) continue;
            if (child === win?.minimizedEl || this._isFreeMinimizedBox(child)) continue;
            const rect = child.getBoundingClientRect?.();
            if (!rect) continue;
            candidates.push({ child, rect });
        }

        // Resolve one flex line at a time. Passing the right edge of a
        // non-final line lands before the first item on the following line,
        // rather than appending after the entire wrapped dock.
        for (let start = 0; start < candidates.length;) {
            const rowTop = Number(candidates[start].rect.top);
            let end = start;
            while (end + 1 < candidates.length
                && Math.abs(Number(candidates[end + 1].rect.top) - rowTop) < 1) {
                end++;
            }
            const rowBottom = Math.max(...candidates
                .slice(start, end + 1)
                .map(({ rect }) => Number(rect.bottom)));
            if (Number(y) < rowBottom) {
                for (let index = start; index <= end; index++) {
                    const { child, rect } = candidates[index];
                    if (Number(x) < Number(rect.left) + Number(rect.width) / 2) return child;
                }
                return candidates[end + 1]?.child || null;
            }
            start = end + 1;
        }
        return null;
    }

    // Drag a minimized box: reorder it within the bottom row, or pull it out
    // of the row and park it anywhere on screen. Mouse events rather than
    // pointer events, matching the title-bar drag this mirrors.
    _beginMinimizedDrag(win, event) {
        const item = win?.minimizedEl;
        const dock = this.minimizedDock;
        if (!item || !dock || !win.minimized || event?.button !== 0) return false;

        // Any fresh press disarms the previous drag's click suppression —
        // including a press this method goes on to decline. A drag released
        // off the box (past the viewport edge, say) never produces the click it
        // armed, and that stale flag would otherwise eat this gesture's.
        this.minimizedDrag?.cancel();
        win.minimizedDragMoved = false;

        // A press on the close button is a close, not a grab; the box would
        // otherwise slide out from under the control being aimed at.
        if (item.querySelector?.('.grid-window-minimized-close')?.contains?.(event.target)) {
            return false;
        }

        const rect = item.getBoundingClientRect?.();
        const startX = Number(event.clientX) || 0;
        const startY = Number(event.clientY) || 0;
        // Keep the box under the part of it that was grabbed, and keep its
        // measured width: a row box may be narrower than its 220px basis, and
        // resizing it as it lifts out reads as a glitch.
        const width = Number(rect?.width) > 0 ? Number(rect.width) : MINIMIZED_BOX_WIDTH;
        const grabX = rect ? startX - Number(rect.left) : width / 2;
        const grabY = rect ? startY - Number(rect.top) : MINIMIZED_BOX_HEIGHT / 2;

        let dragging = false;
        let slot = null;
        let shield = null;

        const removeSlot = () => {
            slot?.remove();
            slot = null;
        };

        // The in-flow sibling that follows a node, skipping the dragged box —
        // it is fixed-positioned while dragging, so it no longer holds a place
        // in the row even though it is still a child of the dock.
        const nextDockedSibling = (node) => {
            let next = node?.nextSibling || null;
            while (next === item) next = next.nextSibling || null;
            return next;
        };

        const syncSlot = (x, y) => {
            if (!this._isOverMinimizedDock(y)) {
                removeSlot();
                return;
            }
            if (!slot) {
                slot = document.createElement('div');
                slot.className = 'grid-window-minimized-slot';
                slot.style.width = `${width}px`;
            }
            const anchor = this._minimizedInsertionAnchor(win, x, y);
            if (slot.parentNode === dock && nextDockedSibling(slot) === anchor) return;
            if (anchor) dock.insertBefore(slot, anchor);
            else dock.appendChild(slot);
        };

        const move = (ev) => {
            const x = Number(ev.clientX) || 0;
            const y = Number(ev.clientY) || 0;
            if (!dragging) {
                if (Math.abs(x - startX) < MINIMIZED_DRAG_THRESHOLD
                    && Math.abs(y - startY) < MINIMIZED_DRAG_THRESHOLD) return;
                dragging = true;
                win.minimizedDragMoved = true;
                item.classList.add('grid-window-minimized--free');
                item.classList.add('grid-window-minimized--dragging');
                item.style.width = `${width}px`;
                // A browser guest anywhere along the path would otherwise take
                // the rest of the motion, exactly as it does for an edge
                // resize. A transparent top-level shield owns this gesture
                // until it ends.
                shield = document.createElement('div');
                shield.className = 'grid-window-drag-shield';
                shield.style.cursor = 'grabbing';
                shield.addEventListener('mousemove', move);
                shield.addEventListener('mouseup', finish);
                document.body.appendChild(shield);
            }
            ev.preventDefault?.();
            ev.stopPropagation?.();
            item.style.left = `${x - grabX}px`;
            item.style.top = `${y - grabY}px`;
            syncSlot(x, y);
        };

        const cleanup = () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', finish);
            window.removeEventListener('blur', finish);
            shield?.removeEventListener?.('mousemove', move);
            shield?.removeEventListener?.('mouseup', finish);
            shield?.remove();
            shield = null;
            if (this.minimizedDrag?.win === win) this.minimizedDrag = null;
        };

        // Also the cancel path (window closed or manager torn down mid-drag):
        // the box commits wherever the gesture had already put it, which is
        // what the user was looking at.
        const finish = () => {
            cleanup();
            if (!dragging) return;
            // The shield's own release bubbles on to the window listener, and
            // a cancel can arrive on top of either; the gesture ends once.
            dragging = false;
            item.classList.remove('grid-window-minimized--dragging');
            if (slot?.parentNode === dock) {
                dock.insertBefore(item, slot);
                removeSlot();
                this._applyFreeMinimizedPosition(win, null);
                return;
            }
            removeSlot();
            this._applyFreeMinimizedPosition(win, {
                x: Number.parseFloat(item.style.left),
                y: Number.parseFloat(item.style.top)
            });
        };

        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', finish);
        // A release outside the app never comes back as a mouseup here, and an
        // abandoned gesture must not leave its shield over the whole UI.
        window.addEventListener('blur', finish);
        this.minimizedDrag = { win, cancel: finish };
        return true;
    }

    _close(win) {
        if (!this.windows.has(win)) return;

        if (win.entityId) {
            if (win.ownsEntity) {
                // Retract the shared window entirely.
                const entityId = win.entityId;
                this._restoreTo2D(win);
                if (win.privatePlacement) this._forgetPrivatePlacement(entityId);
                this.grid.modules.get('core.entities')?.api?.remove?.(entityId);
            } else {
                // Someone else's window: only close our live view; the
                // placeholder panel comes back for us.
                this._detach(win);
                return;
            }
        }

        this._discard(win);
    }

    // Remove the live window element without touching any entity.
    _discard(win) {
        // Delete first so a disposer that indirectly closes the same window
        // cannot re-enter teardown. Every terminal path funnels through this
        // method; minimize and 2D/3D transitions deliberately do not.
        if (!this.windows.delete(win)) return;
        if (this.windowTouchDrag?.win === win) this.windowTouchDrag.cancel();
        // Before the disposers: a pending size commit must never outlive the
        // window, and destroy() during a core.ui reload routes every window
        // through here.
        this._cancelWindowSizeCommit(win);
        win.finishEdgeResize?.();
        win.resizeObserver?.disconnect?.();
        win.resizeObserver = null;
        this.placedWindowOcclusionDirty = true;
        this._clearActiveFallbackTarget({ win });
        this._removeMinimizedEntry(win);
        const onDispose = win.onDispose;
        win.onDispose = null;
        try {
            onDispose?.();
        } catch (error) {
            console.warn('[WindowManager] Window disposal failed:', error);
        }
        if (win.cssObj) {
            win.cssObj.removeFromParent?.();
            win.cssObj = null;
        }
        this._removePlacedWindowPunch(win);
        win.placedWindowBaseVisible = null;
        win.entityId = null;
        win.el.remove();
        this._syncPlacedWindowHover();
    }

    // Stop showing the live view of a (foreign) window entity and reveal
    // its placeholder panel again.
    _detach(win) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(win.entityId);
        if (entity?.mesh) {
            const refreshed = this.grid.modules.get('core.spaces')?.api
                ?.refreshEntityVisibility?.(entity.id);
            if (!refreshed) {
                if (typeof entity.applyVisibility === 'function') entity.applyVisibility(true);
                else entity.mesh.visible = entity.data?.visible !== false;
            }
        }
        this._discard(win);
    }

    // Placed windows belong on the behind-canvas underlay. Lightweight
    // harnesses may inject a single scene through _ensureCss3d; fall back to
    // it so partial fakes keep working.
    _placedWindowScene() {
        return this.cssUnderlayScene || this.cssScene;
    }

    _ensureCss3d() {
        if (!this.cssRenderer) {
            // Arbitrary DOM stays above the canvas. This is the only layering
            // path that can preserve scene pixels beneath translucent CSS,
            // iframe content, masks, rounded corners, and other internal
            // alpha that WindowManager cannot inspect safely.
            this.cssRenderer = createWindowRenderer();
            this.cssRenderer.setSize(window.innerWidth, window.innerHeight);
            const overlayDom = this.cssRenderer.domElement;
            overlayDom.style.cssText =
                'position:fixed;top:0;left:0;z-index:5;pointer-events:none;';
            document.body.appendChild(overlayDom);
            this.cssScene = new THREE.Scene();
        }

        if (this.cssUnderlayRenderer) return;

        // The underlay hosts placed windows and only world surfaces whose
        // callers guarantee a fully opaque rectangle. Each shows through its
        // alpha-0 punch. The canvas uses a positive stacking level because
        // Chromium will not hit-test transformed DOM in a negative-z context.
        this.cssUnderlayRenderer = createWindowRenderer();
        this.cssUnderlayRenderer.setSize(window.innerWidth, window.innerHeight);
        const underlayDom = this.cssUnderlayRenderer.domElement;
        underlayDom.style.cssText =
            `position:fixed;top:0;left:0;z-index:${this.windowLayerMode === 'behind' ? 1 : 4};`
            + 'pointer-events:none;';
        document.body.appendChild(underlayDom);

        this.cssUnderlayScene = new THREE.Scene();
    }

    _cascadePlacedWindowPosition(position, rect, camera) {
        let bounds = projectedWindowBounds(position, rect, camera);
        if (!bounds) return position;

        const overlappingHeaders = [];
        for (const placed of this.windows) {
            if (!placed.entityId || placed.cssObj?.visible === false || placed.el?.hidden) continue;
            if (placed.el?.style?.pointerEvents === 'none') continue;
            const headerRect = placed.header?.getBoundingClientRect?.();
            if (!(Number(headerRect?.width) > 0) || !(Number(headerRect?.height) > 0)) continue;
            const overlapsHorizontally = headerRect.right > bounds.left && headerRect.left < bounds.right;
            const overlapsVertically = headerRect.bottom > bounds.top && headerRect.top < bounds.bottom;
            if (overlapsHorizontally && overlapsVertically) overlappingHeaders.push(headerRect);
        }
        if (overlappingHeaders.length === 0) return position;

        // Managed windows share one CSS3D layer. If two anchors begin on the
        // camera ray, the newer DOM surface completely covers the older one,
        // including its move grip. Prefer cascading below every overlapping
        // title bar, but switch above them when there is not enough room for
        // the full new panel. This keeps both its title bar and native resize
        // handle usable instead of trading one inaccessible control for the
        // other.
        const minTop = DESKTOP_WINDOW_MARGIN;
        let maxTop = Math.max(
            minTop,
            window.innerHeight - bounds.height - DESKTOP_WINDOW_MARGIN
        );
        let desiredBelowTop = Math.max(
            bounds.top,
            ...overlappingHeaders.map((headerRect) => headerRect.bottom + PLACED_WINDOW_HEADER_GAP)
        );
        let desiredAboveTop = Math.min(
            bounds.top,
            ...overlappingHeaders.map((headerRect) => (
                headerRect.top - PLACED_WINDOW_HEADER_GAP - bounds.height
            ))
        );
        let targetTop;
        if (desiredBelowTop <= maxTop) {
            targetTop = Math.max(minTop, desiredBelowTop);
        } else if (desiredAboveTop >= minTop) {
            targetTop = Math.min(maxTop, desiredAboveTop);
        } else {
            // The panel may be too large to fit on either side at its initial
            // depth. Move it farther from the camera until the larger free
            // region can contain the full projected panel, then cascade into
            // that region. This preserves both windows' controls without
            // clipping the new panel's resize edges.
            const highestHeaderTop = Math.min(...overlappingHeaders.map((headerRect) => headerRect.top));
            const lowestHeaderBottom = Math.max(...overlappingHeaders.map((headerRect) => headerRect.bottom));
            const availableAbove = highestHeaderTop - PLACED_WINDOW_HEADER_GAP - minTop;
            const availableBelow = window.innerHeight - DESKTOP_WINDOW_MARGIN -
                lowestHeaderBottom - PLACED_WINDOW_HEADER_GAP;
            const placeAbove = availableAbove >= availableBelow;
            const availableHeight = Math.max(0, placeAbove ? availableAbove : availableBelow);

            if (availableHeight > 0 && bounds.height > availableHeight) {
                const forward = new THREE.Vector3();
                camera.getWorldDirection(forward);
                const depth = position.clone().sub(camera.position).dot(forward);
                // CSS3DRenderer's transformed DOM bounds can be slightly
                // larger than the pinhole projection estimate. Reuse the
                // initial-placement safety margin so the browser-rendered
                // title bar and resize edge remain comfortably in frame.
                const targetDepth = depth * (bounds.height / availableHeight) *
                    WINDOW_PLACEMENT_MARGIN;
                position.copy(camera.position).addScaledVector(forward, targetDepth);
                bounds = projectedWindowBounds(position, rect, camera) || bounds;
                maxTop = Math.max(
                    minTop,
                    window.innerHeight - bounds.height - DESKTOP_WINDOW_MARGIN
                );
                desiredBelowTop = Math.max(
                    bounds.top,
                    ...overlappingHeaders.map((headerRect) => (
                        headerRect.bottom + PLACED_WINDOW_HEADER_GAP
                    ))
                );
                desiredAboveTop = Math.min(
                    bounds.top,
                    ...overlappingHeaders.map((headerRect) => (
                        headerRect.top - PLACED_WINDOW_HEADER_GAP - bounds.height
                    ))
                );
            }

            targetTop = placeAbove
                ? Math.max(minTop, desiredAboveTop)
                : Math.min(maxTop, desiredBelowTop);
        }
        const offsetPixels = targetTop - bounds.top;
        if (Math.abs(offsetPixels) < 0.001) return position;

        const cameraUp = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1).normalize();
        position.addScaledVector(cameraUp, -offsetPixels / bounds.pixelsPerWorldUnit);
        position.y = Math.max(position.y, 0.5);
        return position;
    }

    async _toggle3D(win) {
        if (!win.placeable) return;

        // A minimized window has no useful client rect. Restore it before a
        // programmatic place-in-world request (the visible button itself is
        // inaccessible while minimized).
        if (win.minimized) this._restoreMinimized(win, { focus: false });
        // Same reasoning for maximized, and it is the fix for a real trap: a
        // maximized window placed and then retracted kept its viewport-sized
        // element (_restoreTo2D restores prev2D's left/top only) while the chrome
        // reported it as unmaximized, so the saved rect was unreachable and the
        // next Maximize click captured the maximized size as the "previous" one.
        // Un-maximizing first means no maximized state can survive a placement —
        // and placing a screen-filling window would have produced an enormous
        // world panel anyway.
        if (win.preMaximize !== null && !win.entityId) {
            this._toggleMaximize(win, { maximized: false });
        }

        if (win.entityId) {
            if (win.ownsEntity) {
                // Back to the desktop: removing the entity triggers _restoreTo2D.
                if (win.privatePlacement) this._forgetPrivatePlacement(win.entityId);
                this.grid.modules.get('core.entities')?.api?.remove?.(win.entityId);
            } else {
                this._detach(win);
            }
            return;
        }

        const scene = this.grid.modules.get('core.scene');
        const entities = this.grid.modules.get('core.entities');
        if ((!scene?.camera && !scene?.api?.getPlacementPose) || !entities?.api?.spawn) return;

        const rect = win.el.getBoundingClientRect();

        // In spatial view the anchor faces the user. Tall windows (notably the
        // Objects hierarchy) need more than the old fixed 3.5 m distance or
        // their title bar starts outside the viewport and the window appears
        // stuck immediately after placement.
        const interactionCamera = scene.api?.getInteractionCamera?.()
            || scene.renderCamera
            || scene.navigationCamera
            || scene.camera;
        const flatland = scene.api?.getViewMode?.() === 'flatland';
        const sizingCamera = flatland
            ? scene.camera || interactionCamera
            : interactionCamera || scene.camera;
        const distance = placedWindowDistance(rect, sizingCamera);
        const placement = scene.api?.getPlacementPose?.({
            distance, minY: flatland ? FLATLAND_WINDOW_HEIGHT : 0.5
        });
        const onGrid = flatland || placement?.source === 'flatland-player';
        let pos;
        let rotationY;
        if (placement?.position) {
            pos = new THREE.Vector3(
                placement.position.x,
                placement.position.y,
                placement.position.z
            );
            rotationY = Number(placement.rotation?.y) || 0;
            if (!onGrid && interactionCamera) {
                this._cascadePlacedWindowPosition(pos, rect, interactionCamera);
            }
        } else {
            const camera = scene.camera;
            const dir = new THREE.Vector3();
            camera.getWorldDirection(dir);
            pos = camera.position.clone().addScaledVector(dir, distance);
            rotationY = Math.atan2(
                camera.position.x - pos.x,
                camera.position.z - pos.z
            );
            if (!onGrid) this._cascadePlacedWindowPosition(pos, rect, camera);
        }

        this._placing = true;
        let entity;
        try {
            entity = await entities.api.spawn('core:window', {
                // Author the pose only on placement. Reopening or changing
                // views must keep the saved transform, including later edits.
                position: { x: pos.x, y: onGrid ? FLATLAND_WINDOW_HEIGHT : Math.max(pos.y, 0.5), z: pos.z },
                rotation: onGrid ? { x: -Math.PI / 2, y: 0, z: 0 } : { x: 0, y: rotationY, z: 0 },
                // A private anchor is still a shared spatial object, so use a
                // generic title in its serialized data. The owner keeps the
                // real title solely in the live DOM view.
                title: win.privatePlacement ? 'Private window' : win.title,
                width: Math.round(rect.width),
                height: Math.round(rect.height),
                kind: win.privatePlacement ? PRIVATE_WINDOW_ANCHOR_KIND : win.kind,
                ...(win.privatePlacement ? {} : { params: win.params }),
                private: win.privatePlacement === true
            }, { placement: true });
        } finally {
            this._placing = false;
        }

        if (!entity) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.('Cannot place windows here', 2500);
            return;
        }

        // Stable kinds retain owner-local reconstruction data across reloads.
        // A kindless window is already transient when placed publicly; allow
        // the same session-only behavior privately rather than presenting a
        // generic privacy control that fails when clicked.
        if (win.privatePlacement && win.kind &&
            !this._rememberPrivatePlacement(entity.id, win.kind, win.params)) {
            this.grid.modules.get('core.entities')?.api?.remove?.(entity.id);
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                'Could not save private window placement', 2500
            );
            return;
        }

        // The desktop window can be closed (or this manager can be destroyed
        // by a UI reload) while the anchor spawn is awaiting permission or a
        // frame boundary. Cancel that late result instead of attaching an
        // untracked element and persisting an orphan anchor.
        if (this._destroyed || !this.windows.has(win)) {
            if (win.privatePlacement) this._forgetPrivatePlacement(entity.id);
            this.grid.modules.get('core.entities')?.api?.remove?.(entity.id);
            return;
        }

        win.ownsEntity = true;
        win.el.style.width = `${Math.round(rect.width)}px`;
        this._attachTo3D(win, entity);
    }

    _attachTo3D(win, entity) {
        if (win.minimized) this._restoreMinimized(win, { focus: false });
        // Every attachment path must establish the same invariant as the place
        // button: a world panel is never still marked as desktop-maximized.
        // Adoption/undo can call this seam directly.
        if (win.preMaximize !== null && !win.entityId) {
            this._toggleMaximize(win, { maximized: false });
        }
        // A measurement taken as a desktop window must not land as a placed one
        // (or the reverse, in _restoreTo2D): the two mean different things —
        // desktop fallbacks versus a replicated anchor size.
        this._cancelWindowSizeCommit(win);

        // The user with the live window sees it instead of the placeholder.
        if (entity.mesh) entity.mesh.visible = false;

        this._ensureCss3d();
        win.entityId = entity.id;
        win.lastEntityId = entity.id;
        win.prev2D = { left: win.el.style.left, top: win.el.style.top };
        // Screen-position offsets would displace the element inside the 3D
        // transform space; CSS3DObject positions it via transform alone.
        // Resize grips remain live under the 3D transform and translate screen
        // movement through the window's local plane; the native bottom-right
        // corner remains available too. Either path changes the element's pixel
        // size, which is the window's shape in space.
        win.el.style.left = '';
        win.el.style.top = '';
        win.el.style.pointerEvents = 'auto';
        win.el.dataset.gridWindowPlacement = 'world';
        win.header.style.cursor = 'grab';
        win.header.title = 'Drag to move this window in 3D. Right-click for object actions.';
        win.move3dBtn.hidden = false;
        win.move3dBtn.disabled = false;
        win.privateBadge.hidden = win.privatePlacement !== true;
        win.toggle3dBtn.style.color = '#4af';
        win.toggle3dBtn.title = win.ownsEntity ? 'Bring back to desktop' : 'Close this view (placeholder stays)';
        win.toggle3dBtn.setAttribute('aria-label', win.toggle3dBtn.title);
        win.privacyBtn.hidden = true;
        win.privacyBtn.disabled = true;
        win.minimizeBtn.hidden = true;
        // A placed window is sized by its edges/corner; "fill the viewport" has
        // no meaning for a plane in the world.
        win.maximizeBtn.hidden = true;
        win.maximizeBtn.disabled = true;

        win.cssObj = new CSS3DObject(win.el);
        this.placedWindowOcclusionDirty = true;
        win.placedWindowBaseVisible = true;
        this._syncPlacedWindowTransform(
            win.cssObj,
            entity,
            this.grid.modules.get('core.scene')
        );
        this._placedWindowScene().add(win.cssObj);
        this._syncPlacedWindowVisibility(
            win,
            entity,
            this.grid.modules.get('core.spaces')?.api?.getVisibleEntityIds?.()
                || this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.()
        );
        this._syncPlacedWindowPunch(win, entity, this.grid.modules.get('core.scene'));
        win.onPlacementChange?.('world', win);
    }

    // Wheel-scrolling for placed windows and interactive world surfaces.
    // Chromium's wheel hit-testing
    // doesn't reach into 3D-transformed DOM (the event targets the WebGL
    // canvas underneath — regular mouse events are fine), so wheel events
    // are intercepted document-wide, re-hit-tested with elementFromPoint
    // (which does understand the transforms), and either applied to the
    // nearest scrollable node inside a placed window or consumed by an
    // interactive surface before it can zoom/drag the world underneath.
    _onGlobalWheel(e) {
        if (this.forwardingPlacedWindowEvent) return;
        let anyCssWheelTarget = false;
        for (const win of this.windows) {
            if (win.entityId) { anyCssWheelTarget = true; break; }
        }
        if (!anyCssWheelTarget) {
            for (const surface of this.worldSurfaces) {
                if (!surface.destroyed && surface.interactive) {
                    anyCssWheelTarget = true;
                    break;
                }
            }
        }
        if (!anyCssWheelTarget) return;

        const hit = document.elementFromPoint?.(e.clientX, e.clientY) || null;

        for (const win of this.windows) {
            if (!win.entityId || !win.el.contains(hit)) continue;
            this._consumePlacedWindowWheel(e, win, hit, false);
            return;
        }

        // Overlay surfaces are intentionally absent from the underlay's math
        // hit test. Honor the browser's actual topmost DOM target before a
        // fallback ray can select a punched window or surface behind it.
        for (const surface of this.worldSurfaces) {
            if (surface.destroyed || !surface.interactive || surface.cssObj?.visible === false
                || !surface.element?.contains?.(hit)) continue;
            e.preventDefault();
            e.stopPropagation();
            return;
        }

        // elementFromPoint is the Chromium path that becomes unreliable near
        // the CSS perspective plane and at grazing angles. Fall back to the
        // same world-plane intersection used by pointer forwarding.
        const fallbackHit = this._hitTestPlacedWindowAtScreen(e.clientX, e.clientY, {
            includeOverlaySurfaces: true
        });
        if (fallbackHit?.win) {
            const target = this._elementAtPlacedWindowPoint(
                fallbackHit.element,
                fallbackHit.localX,
                fallbackHit.localY,
                e.clientX,
                e.clientY
            );
            this._consumePlacedWindowWheel(e, fallbackHit.win, target, true);
            return;
        }
        if (fallbackHit?.surface) {
            // Same contract as the elementFromPoint surface branch below: an
            // interactive surface owns the wheel gesture so it can never
            // zoom/drag the world underneath (iframes consume their own
            // wheel events natively and never reach this handler).
            e.preventDefault();
            e.stopPropagation();
            return;
        }

    }

    _consumePlacedWindowWheel(event, win, target, forwarded) {
        // Interactive controls such as the 3D model viewer own their wheel
        // gesture. On the native DOM path, leave delivery to the browser. On
        // the fallback canvas path, synthesize the equivalent target event.
        if (target?.getAttribute?.('data-grid-window-wheel-control') === 'true') {
            event.preventDefault?.();
            if (!forwarded) return;
            event.stopPropagation?.();
            this._forwardWheel(event, target);
            return;
        }
        let node = target;
        const boundary = win?.el?.parentElement || win?.el?.parentNode;
        while (node && node !== boundary) {
            // A tab strip scrolls sideways under the same vertical gesture,
            // and its own wheel listener never runs here: the native event
            // went to the canvas, not into the transformed DOM.
            if (isTabStripElement(node) && scrollTabStripByWheel(node, event)) break;
            // Content that zooms on Ctrl + wheel or a trackpad pinch gets that
            // gesture, and still scrolls here on a plain wheel.
            if (event.ctrlKey && node.getAttribute?.('data-grid-window-wheel-zoom') === 'true') {
                this._forwardWheel(event, node);
                break;
            }
            if (node.scrollHeight > node.clientHeight + 1
                && /(auto|scroll)/.test(getComputedStyle(node).overflowY)) {
                node.scrollTop += event.deltaY;
                break;
            }
            node = node.parentElement || node.parentNode;
        }
        // Consumed by the window either way — never zoom/drag the world
        // through a window you're pointing at.
        event.preventDefault?.();
        event.stopPropagation?.();
    }

    _forwardWheel(event, target) {
        const WheelEventCtor = globalThis.WheelEvent;
        if (typeof WheelEventCtor !== 'function' || !target.dispatchEvent) return;
        this.forwardingPlacedWindowEvent = true;
        try {
            target.dispatchEvent(new WheelEventCtor('wheel', {
                bubbles: true,
                cancelable: true,
                composed: true,
                clientX: Number(event.clientX) || 0,
                clientY: Number(event.clientY) || 0,
                deltaX: Number(event.deltaX) || 0,
                deltaY: Number(event.deltaY) || 0,
                deltaZ: Number(event.deltaZ) || 0,
                deltaMode: Number(event.deltaMode) || 0,
                ctrlKey: event.ctrlKey === true,
                shiftKey: event.shiftKey === true,
                altKey: event.altKey === true,
                metaKey: event.metaKey === true
            }));
        } finally {
            this.forwardingPlacedWindowEvent = false;
        }
    }

    _restoreTo2D(win) {
        if (!win.entityId) return;

        // See _attachTo3D: a measurement from the placed form must not commit
        // after the window is back on the desktop, where its anchor is gone.
        this._cancelWindowSizeCommit(win);
        // Coming back from the world restores prev2D, so a maximized rect saved
        // before placement is stale — the window is not maximized any more.
        win.preMaximize = null;
        this._syncMaximizeChrome(win);
        this.placedWindowOcclusionDirty = true;
        this._clearActiveFallbackTarget({ win });

        if (win.cssObj) {
            win.cssObj.removeFromParent?.();
            win.cssObj = null;
        }
        this._removePlacedWindowPunch(win);
        win.placedWindowBaseVisible = null;
        win.lastEntityId = win.entityId;
        win.entityId = null;

        document.body.appendChild(win.el);
        win.el.style.position = 'fixed';
        win.el.style.transform = '';
        win.el.style.left = win.prev2D?.left || '120px';
        win.el.style.top = win.prev2D?.top || '120px';
        win.el.style.resize = win.resizable && !win.exteriorResize ? 'both' : 'none';
        if (win.frame?.style) win.frame.style.resize = win.resizable ? 'both' : 'none';
        win.el.style.zIndex = `${++this.zCounter}`;
        delete win.el.dataset.gridWindowPlacement;
        win.header.style.cursor = 'move';
        win.header.title = '';
        win.move3dBtn.hidden = true;
        win.move3dBtn.disabled = true;
        win.privateBadge.hidden = true;
        win.toggle3dBtn.style.color = '#aaa';
        win.toggle3dBtn.title = win.privatePlacement
            ? 'Place private window in world (contents visible only to you)'
            : 'Place in world (visible to others)';
        win.toggle3dBtn.setAttribute('aria-label', win.toggle3dBtn.title);
        win.privacyBtn.hidden = false;
        win.privacyBtn.disabled = false;
        win.minimizeBtn.hidden = false;
        win.maximizeBtn.hidden = !win.resizable;
        win.maximizeBtn.disabled = !win.resizable;
        this._clampDesktopWindow(win);
        this._syncPlacedWindowHover();
        win.onPlacementChange?.('desktop', win);
    }
}
