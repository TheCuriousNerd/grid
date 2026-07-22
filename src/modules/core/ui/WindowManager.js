import * as THREE from 'three';
import { CSS3DRenderer, CSS3DObject } from 'three/addons/renderers/CSS3DRenderer.js';
import { WINDOW_WORLD_SCALE } from '../entities/default/WindowEntity.js';

export const PRIVATE_WINDOW_ANCHOR_KIND = 'core:private-window';
const PRIVATE_WINDOW_RECORDS_KEY = 'privateWindowPlacements:v1';
const MIN_WINDOW_PLACEMENT_DISTANCE = 3.5;
const WINDOW_PLACEMENT_MARGIN = 1.15;
const DESKTOP_WINDOW_MARGIN = 20;
const PLACED_WINDOW_HEADER_GAP = 8;
const PLACED_WINDOW_OCCLUSION_EPSILON = 0.001;
const PLACED_WINDOW_OCCLUSION_ALPHA_EPSILON = 0.01;
const PLACED_WINDOW_PORTAL_RADIUS_PIXELS = 6;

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
 * privatePlacement }) returns a
 * handle. Every window gets the same chrome: a draggable title bar, focus
 * z-ordering, an optional native resize handle, minimize and close buttons,
 * and a cube-shaped toggle that places the window into 3D space as a
 * core:window entity — synced like any other entity, so other users see it
 * (as a titled placeholder panel). Minimized desktop windows become compact
 * standalone boxes along the bottom edge; there is deliberately no taskbar.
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
        this.privatePlacementRecords = new Map();
        this._placing = false; // suppress self-adoption during _toggle3D

        // Generic world surfaces remain above WebGL and keep their existing
        // component-specific behavior. Managed windows use a second CSS3D
        // layer below the alpha-enabled WebGL canvas so scene-owned portal
        // proxies can compose them with native GPU depth.
        this.cssRenderer = null;
        this.cssScene = null;
        this.portalCssRenderer = null;
        this.portalCssScene = null;
        // Lightweight DOM surfaces (for example a Media Screen iframe) share
        // the managed CSS3D renderer without pretending to be windows.  Each
        // surface follows a Three.js anchor owned by its component runtime.
        this.worldSurfaces = new Set();

        // Portal visuals are resolved entirely on the GPU. A single event-time
        // ray is retained only to route input aimed at world geometry that is
        // visibly in front of a live DOM window.
        this.placedWindowRaycaster = new THREE.Raycaster();
        this.placedWindowCameraPosition = new THREE.Vector3();
        this.placedWindowInverseMatrix = new THREE.Matrix4();
        this.placedWindowLocalOrigin = new THREE.Vector3();
        this.placedWindowLocalDirection = new THREE.Vector3();
        this.placedWindowLocalPoint = new THREE.Vector3();
        this.placedWindowWorldPoint = new THREE.Vector3();
        this.placedWindowTextureSampleUv = new THREE.Vector2();
        this.placedWindowOcclusionCandidates = [];
        this.placedWindowOcclusionHits = [];
        this.placedWindowTraversalStack = [];
        // Candidate membership and world matrices describe the last rendered
        // frame. Reuse them for bursty input (notably trackpad wheel events),
        // then invalidate at the next pre-render seam before transforms can be
        // presented again.
        this.placedWindowOcclusionFrameToken = 0;
        this.placedWindowOcclusionCandidateFrameToken = -1;
        this.placedWindowOcclusionCandidateScene = null;
        this.placedWindowOcclusionCandidateCamera = null;
        this.placedWindowOcclusionCandidateLayerMask = null;
        this.placedWindowOcclusionResultCache = new WeakMap();
        this.placedWindowHoverDecisionWindow = null;
        this.placedWindowHoverDecision = null;
        this.placedWindowOcclusionSampleCanvas = null;
        this.placedWindowOcclusionSampleContext = null;
        this.placedWindowUnsampleableTextureSources = new WeakSet();
        this.fallbackCanvas = null;
        this.fallbackCanvasListeners = null;
        this.forwardingPlacedWindowEvent = false;
        this.activeFallbackTarget = null;
        this.activeWorldPointerRoute = null;
        this.activeWorldMouseRoute = null;
        this.occludedHoverWindow = null;

        // Invisible flex layout for minimized-window boxes. It is created
        // lazily and removed again when the final box is restored or closed,
        // so the UI never gains a visible taskbar/background strip.
        this.minimizedDock = null;
        this.styleEl = null;
    }

    // previousKinds: window-kind registry carried across a ui hot reload,
    // so kinds registered by OTHER modules (e.g. core.network's panels)
    // survive; this module's own components re-register theirs fresh.
    init(previousKinds = null) {
        if (previousKinds) {
            for (const [kind, builder] of previousKinds) {
                this.kinds.set(kind, builder);
            }
        }

        this.grid.modules.on('entity:removed', ({ id, reason }) => {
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
            if (entity?.type === 'core:window') this._maybeAdopt(entity);
        });

        this.grid.modules.on('scene:before-render', ({ camera } = {}) => {
            this._syncWorldDomFrame(camera);
        });

        this._onResize = () => {
            this.cssRenderer?.setSize(window.innerWidth, window.innerHeight);
            this.portalCssRenderer?.setSize(window.innerWidth, window.innerHeight);
            for (const win of this.windows) this._clampDesktopWindow(win);
        };
        window.addEventListener('resize', this._onResize);

        // Capture phase so the world (camera zoom, drag distance) never
        // sees wheel input aimed at a placed window.
        this._onGlobalWheel = this._onGlobalWheel.bind(this);
        window.addEventListener('wheel', this._onGlobalWheel, { passive: false, capture: true });

        this._onPlacedWindowPointerEvent = this._onPlacedWindowPointerEvent.bind(this);
        this._placedWindowPointerEventTypes = [
            'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
            'mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'contextmenu'
        ];
        for (const type of this._placedWindowPointerEventTypes) {
            window.addEventListener(type, this._onPlacedWindowPointerEvent, true);
        }

        this._onPlacedWindowInputRouteLoss = () => {
            this._clearPlacedWindowInputRoutes();
        };
        this._onPlacedWindowVisibilityChange = () => {
            if (document.hidden === true || document.visibilityState === 'hidden') {
                this._clearPlacedWindowInputRoutes();
            }
        };
        window.addEventListener('blur', this._onPlacedWindowInputRouteLoss);
        document.addEventListener('visibilitychange', this._onPlacedWindowVisibilityChange);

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

    destroy() {
        this._destroyed = true;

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
        if (this._onPlacedWindowPointerEvent) {
            for (const type of this._placedWindowPointerEventTypes || []) {
                window.removeEventListener(type, this._onPlacedWindowPointerEvent, true);
            }
            this._onPlacedWindowPointerEvent = null;
            this._placedWindowPointerEventTypes = null;
        }
        if (this._onPlacedWindowInputRouteLoss) {
            window.removeEventListener('blur', this._onPlacedWindowInputRouteLoss);
            this._onPlacedWindowInputRouteLoss = null;
        }
        if (this._onPlacedWindowVisibilityChange) {
            document.removeEventListener('visibilitychange', this._onPlacedWindowVisibilityChange);
            this._onPlacedWindowVisibilityChange = null;
        }
        this.cssRenderer?.domElement?.remove();
        this.cssRenderer = null;
        this.cssScene = null;
        this.portalCssRenderer?.domElement?.remove();
        this.portalCssRenderer = null;
        this.portalCssScene = null;
        this.placedWindowOcclusionCandidates.length = 0;
        this.placedWindowOcclusionHits.length = 0;
        this.placedWindowTraversalStack.length = 0;
        this.placedWindowOcclusionCandidateFrameToken = -1;
        this.placedWindowOcclusionCandidateScene = null;
        this.placedWindowOcclusionCandidateCamera = null;
        this.placedWindowOcclusionCandidateLayerMask = null;
        this.placedWindowOcclusionResultCache = new WeakMap();
        this._clearPlacedWindowHoverDecision();
        this.placedWindowOcclusionSampleCanvas = null;
        this.placedWindowOcclusionSampleContext = null;
        this.placedWindowUnsampleableTextureSources = new WeakSet();
        this._clearPlacedWindowInputRoutes();
        this.minimizedDock?.remove();
        this.minimizedDock = null;
        this.styleEl?.remove();
        this.styleEl = null;
        this.kinds.clear();
    }

    registerKind(kind, builder) {
        this.kinds.set(kind, builder);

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
            for (const win of [...manager.windows]) {
                if (win.kind !== kind) continue;
                if (win.entityId) manager._detach(win);
                else manager._discard(win);
            }
        };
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

        const win = this.create({
            ...options,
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
        if (storage?.set) {
            const records = this._readPrivatePlacements();
            const next = { ...records, [entityId]: record };
            if (storage.set(PRIVATE_WINDOW_RECORDS_KEY, next) === false) return false;
        }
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

    onUpdate(_deltaTime) {
        const scene = this.grid.modules.get('core.scene');
        this._bindPlacedWindowFallbackCanvas(
            scene?.api?.getInputElement?.() || scene?.renderer?.domElement || null
        );
        // Production rendering synchronizes portals at core.scene's final
        // pre-render seam, after every module has updated. Minimal/headless
        // harnesses without that seam retain the direct fallback.
        if (scene?.api?.usesWorldDomRenderSeam?.() === true) return;
        const camera = scene?.api?.getRenderCamera?.() || scene?.renderCamera || scene?.camera;
        this._syncWorldDomFrame(camera);
    }

    _syncWorldDomFrame(camera) {
        this._beginPlacedWindowOcclusionFrame();
        if ((!this.cssRenderer && !this.portalCssRenderer) || !camera) return;

        const scene = this.grid.modules.get('core.scene');
        const entities = this.grid.modules.get('core.entities');
        const activeEntityIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        this._bindPlacedWindowFallbackCanvas(
            scene?.api?.getInputElement?.() || scene?.renderer?.domElement || null
        );

        // Anchor live windows to their world entities.
        for (const win of this.windows) {
            if (!win.cssObj || !win.entityId) continue;
            const entity = entities?.api?.get?.(win.entityId);
            if (!entity) continue;
            win.cssObj.position.copy(entity.position);
            win.cssObj.rotation.copy(entity.rotation);
            win.cssObj.scale.setScalar(WINDOW_WORLD_SCALE * entity.scale.x);
            this._syncPlacedWindowVisibility(win, entity, activeEntityIds);
            win.cssObj.updateMatrixWorld?.(true);
            this._syncPlacedWindowPortal(win, entity, scene);
        }

        for (const surface of this.worldSurfaces) this._syncWorldSurface(surface);

        this.cssScene?.updateMatrixWorld?.(true);
        this.portalCssScene?.updateMatrixWorld?.(true);
        this.cssRenderer?.render(this.cssScene, camera);
        this.portalCssRenderer?.render(this.portalCssScene, camera);
    }

    _syncPlacedWindowPortal(win, entity, scene) {
        if (!win?.cssObj || !entity) return false;
        const size = placedWindowPixelSize(win, entity);
        if (!win.portalHandle || win.portalHandle.destroyed) {
            win.portalHandle = scene?.api?.createWorldDomPortal?.({
                matrix: win.cssObj.matrixWorld,
                width: size.width,
                height: size.height,
                radius: PLACED_WINDOW_PORTAL_RADIUS_PIXELS,
                visible: win.placedWindowBaseVisible !== false
                    && win.cssObj.visible !== false
            }) || null;
        }
        return win.portalHandle?.update?.({
            matrix: win.cssObj.matrixWorld,
            width: size.width,
            height: size.height,
            radius: PLACED_WINDOW_PORTAL_RADIUS_PIXELS,
            visible: win.placedWindowBaseVisible !== false
                && win.cssObj.visible !== false
        }) === true;
    }

    _collectPlacedWindowOcclusionCandidates(sceneRoot, camera) {
        const layerMask = camera?.layers?.mask ?? null;
        if (this.placedWindowOcclusionCandidateFrameToken
                === this.placedWindowOcclusionFrameToken
            && this.placedWindowOcclusionCandidateScene === sceneRoot
            && this.placedWindowOcclusionCandidateCamera === camera
            && this.placedWindowOcclusionCandidateLayerMask === layerMask) {
            return;
        }
        this.placedWindowOcclusionCandidates.length = 0;
        this.placedWindowTraversalStack.length = 0;
        if (!sceneRoot || !camera) return;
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
            // Thin helpers/selection outlines use generous ray thresholds and
            // would erase an entire mask cell for a one-pixel line. Limit
            // occlusion to rendered surfaces and sprites; point effects keep
            // their existing component-specific projection path.
            if (object.isLine || object.isLine2 || object.isLineSegments2
                || object.type === 'SelectionBoxHelper'
                || object.userData?.selectionEntityId
                || ((!object.isMesh && !object.isSprite)
                || !object.material || typeof object.raycast !== 'function')) continue;
            if (object.layers && !object.layers.test(this.placedWindowRaycaster.layers)) continue;
            this.placedWindowOcclusionCandidates.push(object);
        }
        this.placedWindowOcclusionCandidateFrameToken = this.placedWindowOcclusionFrameToken;
        this.placedWindowOcclusionCandidateScene = sceneRoot;
        this.placedWindowOcclusionCandidateCamera = camera;
        this.placedWindowOcclusionCandidateLayerMask = layerMask;
    }

    _beginPlacedWindowOcclusionFrame() {
        this.placedWindowOcclusionFrameToken++;
        this.placedWindowOcclusionCandidateFrameToken = -1;
        this.placedWindowOcclusionCandidateScene = null;
        this.placedWindowOcclusionCandidateCamera = null;
        this.placedWindowOcclusionCandidateLayerMask = null;
        this.placedWindowOcclusionResultCache = new WeakMap();
        this._clearPlacedWindowHoverDecision();
    }

    _raycastPlacedWindowOcclusion(candidates = null) {
        // Event-time input routing tests candidates individually so the first
        // qualifying foreground hit can stop without gathering and sorting
        // every intersection.
        for (const object of candidates || this.placedWindowOcclusionCandidates) {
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

    _isPlacedWindowOccludingHit(hit) {
        let current = hit?.object;
        while (current) {
            if (current.visible === false) return false;
            current = current.parent;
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
        const interactive = win.placedWindowBaseVisible !== false
            && this.occludedHoverWindow !== win;
        win.el.style.pointerEvents = interactive ? 'auto' : 'none';
    }

    _setPlacedWindowOccludedHover(win = null) {
        const next = win?.entityId && win?.el ? win : null;
        if (this.occludedHoverWindow === next) return false;
        const previous = this.occludedHoverWindow;
        this.occludedHoverWindow = next;
        if (previous?.el) {
            previous.el.classList?.remove?.('grid-window--occluded-hover');
            this._syncPlacedWindowPointerEvents(previous);
        }
        if (next?.el) {
            next.el.classList?.add?.('grid-window--occluded-hover');
            this._syncPlacedWindowPointerEvents(next);
        }
        return true;
    }

    _onPlacedWindowPointerEvent(event) {
        if (this.forwardingPlacedWindowEvent || !event) return;
        const isPointer = event.type.startsWith('pointer');
        const isMouse = event.type.startsWith('mouse');
        const pointerRoute = isPointer
            && this.activeWorldPointerRoute
            && Number(event.pointerId) === this.activeWorldPointerRoute.pointerId
            ? this.activeWorldPointerRoute
            : null;
        const mouseRoute = isMouse ? this.activeWorldMouseRoute : null;
        const activeRoute = pointerRoute || mouseRoute;
        if (activeRoute) {
            this._forwardPlacedWindowEventToWorld(event, {
                // Preserve the browser's compatibility mouse stream. Core
                // scene dragging still consumes mousedown/move/up, while
                // TransformControls consumes the canonical pointer stream.
                preventDefault: !isPointer
            });
            if (event.type === 'pointerup' || event.type === 'pointercancel') {
                this.activeWorldPointerRoute = null;
                // A canceled pointer produces no compatibility mouseup. Clear
                // the mouse half of the same physical gesture here so it
                // cannot hijack later mouse input after an OS/browser cancel.
                if (event.type === 'pointercancel') this.activeWorldMouseRoute = null;
            } else if (event.type === 'mouseup') {
                this.activeWorldMouseRoute = null;
            }
            return;
        }

        const isHoverMove = event.type === 'pointermove' || event.type === 'mousemove';
        if (event.type === 'pointerup' || event.type === 'pointercancel'
            || event.type === 'mouseup') return;

        let win = null;
        for (const candidate of this.windows) {
            if (!candidate.entityId || !candidate.el?.contains?.(event.target)) continue;
            win = candidate;
            break;
        }
        if (!win) {
            // When an occluded window has pointer-events disabled, the input
            // surface beneath it becomes the target and its capture listener
            // performs the world-plane hit test. Any other target means the
            // cursor left the placed window, so restore its DOM affordances.
            if (isHoverMove && event.target !== this.fallbackCanvas
                && !this.fallbackCanvas?.contains?.(event.target)) {
                this._setPlacedWindowOccludedHover(null);
                this._clearPlacedWindowHoverDecision();
            }
            return;
        }

        const covered = isHoverMove
            ? this._isPlacedWindowHoverOccludedAtScreen(win, event.clientX, event.clientY)
            : this._isPlacedWindowOccludedAtScreen(win, event.clientX, event.clientY);
        if (!covered) {
            if (isHoverMove) this._setPlacedWindowOccludedHover(null);
            return;
        }

        if (isHoverMove) {
            this._setPlacedWindowOccludedHover(win);
            this._forwardPlacedWindowEventToWorld(event, { preventDefault: false });
            return;
        }

        if (event.type === 'pointerdown') {
            this.activeWorldPointerRoute = {
                pointerId: Number(event.pointerId) || 0,
                win
            };
        } else if (event.type === 'mousedown') {
            this.activeWorldMouseRoute = { win };
        }
        this._forwardPlacedWindowEventToWorld(event, {
            preventDefault: !isPointer
        });
    }

    _clearPlacedWindowInputRoutes() {
        this.activeWorldPointerRoute = null;
        this.activeWorldMouseRoute = null;
        this.activeFallbackTarget = null;
        this._setPlacedWindowOccludedHover(null);
        this._clearPlacedWindowHoverDecision();
    }

    _clearPlacedWindowHoverDecision(win = null) {
        if (win && this.placedWindowHoverDecisionWindow !== win) return false;
        this.placedWindowHoverDecisionWindow = null;
        this.placedWindowHoverDecision = null;
        return true;
    }

    _isPlacedWindowHoverOccludedAtScreen(win, clientX, clientY, knownHit = null) {
        if (this.placedWindowHoverDecisionWindow === win
            && typeof this.placedWindowHoverDecision === 'boolean') {
            return this.placedWindowHoverDecision;
        }
        if (this.placedWindowHoverDecisionWindow !== win) {
            this._clearPlacedWindowHoverDecision();
        }
        const covered = this._isPlacedWindowOccludedAtScreen(
            win,
            clientX,
            clientY,
            knownHit
        );
        this.placedWindowHoverDecisionWindow = win;
        this.placedWindowHoverDecision = covered;
        return covered;
    }

    _isPlacedWindowOccludedAtScreen(win, clientX, clientY, knownHit = null) {
        const cacheableWindow = win !== null
            && (typeof win === 'object' || typeof win === 'function');
        const coordinateKey = `${Number(clientX)},${Number(clientY)}`;
        let windowResults = cacheableWindow
            ? this.placedWindowOcclusionResultCache.get(win)
            : null;
        if (windowResults?.has(coordinateKey)) return windowResults.get(coordinateKey);
        const remember = (result) => {
            const normalized = result === true;
            if (cacheableWindow) {
                if (!windowResults) {
                    windowResults = new Map();
                    this.placedWindowOcclusionResultCache.set(win, windowResults);
                }
                windowResults.set(coordinateKey, normalized);
            }
            return normalized;
        };
        const hit = knownHit || this._hitTestPlacedWindowAtScreen(clientX, clientY, win);
        if (!hit || hit.win !== win) return remember(false);
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?.api?.getRenderCamera?.() || scene?.renderCamera || scene?.camera;
        if (!scene?.scene || !camera) return remember(false);
        this._collectPlacedWindowOcclusionCandidates(scene.scene, camera);
        this.placedWindowRaycaster.near = Math.max(0, Number(camera.near) || 0);
        this.placedWindowRaycaster.far = Math.max(
            0,
            hit.distance - PLACED_WINDOW_OCCLUSION_EPSILON
        );
        return remember(this._raycastPlacedWindowOcclusion());
    }

    _forwardPlacedWindowEventToWorld(event, { preventDefault = true } = {}) {
        const scene = this.grid.modules.get('core.scene');
        const target = scene?.api?.getInputElement?.() || scene?.renderer?.domElement;
        if (!target?.dispatchEvent) return false;
        const PointerEventCtor = globalThis.PointerEvent;
        const MouseEventCtor = globalThis.MouseEvent;
        const WheelEventCtor = globalThis.WheelEvent;
        const EventCtor = event.type === 'wheel' && typeof WheelEventCtor === 'function'
            ? WheelEventCtor
            : event.type.startsWith('pointer') && typeof PointerEventCtor === 'function'
                ? PointerEventCtor
                : MouseEventCtor;
        if (typeof EventCtor !== 'function') return false;

        if (preventDefault) event.preventDefault?.();
        event.stopImmediatePropagation?.();
        event.stopPropagation?.();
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
            isPrimary: event.isPrimary !== false,
            movementX: Number(event.movementX) || 0,
            movementY: Number(event.movementY) || 0,
            deltaX: Number(event.deltaX) || 0,
            deltaY: Number(event.deltaY) || 0,
            deltaZ: Number(event.deltaZ) || 0,
            deltaMode: Number(event.deltaMode) || 0
        };
        this.forwardingPlacedWindowEvent = true;
        try {
            const forwardedEvent = new EventCtor(event.type, init);
            // Chromium versions differ on whether MouseEventInit accepts the
            // movement fields. Shadow the prototype getters when necessary so
            // routed right-drag camera look receives the physical deltas.
            for (const property of ['movementX', 'movementY']) {
                if (forwardedEvent[property] === init[property]) continue;
                try {
                    Object.defineProperty(forwardedEvent, property, {
                        configurable: true,
                        enumerable: true,
                        value: init[property]
                    });
                } catch { /* zero-delta fallback remains safe */ }
            }
            target.dispatchEvent(forwardedEvent);
        } finally {
            this.forwardingPlacedWindowEvent = false;
        }
        return true;
    }

    _bindPlacedWindowFallbackCanvas(canvas) {
        if (canvas === this.fallbackCanvas) return;
        this._setPlacedWindowOccludedHover(null);
        this._clearPlacedWindowHoverDecision();
        if (this.fallbackCanvas && this.fallbackCanvasListeners) {
            for (const [type, listener] of this.fallbackCanvasListeners) {
                this.fallbackCanvas.removeEventListener?.(type, listener, true);
            }
        }
        this.fallbackCanvas = canvas || null;
        this.fallbackCanvasListeners = null;
        this.activeFallbackTarget = null;
        if (!this.fallbackCanvas?.addEventListener) return;

        const eventTypes = [
            'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
            'mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'contextmenu'
        ];
        this.fallbackCanvasListeners = eventTypes.map((type) => {
            const listener = (event) => this._forwardPlacedWindowCanvasEvent(event);
            this.fallbackCanvas.addEventListener(type, listener, true);
            return [type, listener];
        });
    }

    _forwardPlacedWindowCanvasEvent(event) {
        if (this.forwardingPlacedWindowEvent || !event) return false;
        const isMove = event.type === 'pointermove' || event.type === 'mousemove';
        const active = this.activeFallbackTarget;

        const hit = this._hitTestPlacedWindowAtScreen(event.clientX, event.clientY)
            || (active ? { ...active, localX: active.localX, localY: active.localY } : null);
        if (!hit?.win) {
            if (!active && isMove) {
                this._setPlacedWindowOccludedHover(null);
                this._clearPlacedWindowHoverDecision();
            }
            return false;
        }
        if (!active) {
            const covered = isMove
                ? this._isPlacedWindowHoverOccludedAtScreen(
                    hit.win,
                    event.clientX,
                    event.clientY,
                    hit
                )
                : this._isPlacedWindowOccludedAtScreen(
                    hit.win,
                    event.clientX,
                    event.clientY,
                    hit
                );
            if (covered) {
                if (isMove) this._setPlacedWindowOccludedHover(hit.win);
                return false;
            }
            this._setPlacedWindowOccludedHover(null);
        }
        const target = active?.target && isMove
            ? active.target
            : this._elementAtPlacedWindowPoint(
                hit.win,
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
                win: hit.win,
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

    _hitTestPlacedWindowAtScreen(clientX, clientY, onlyWin = null) {
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?.api?.getRenderCamera?.() || scene?.renderCamera || scene?.camera;
        if (!camera) return null;
        const canvas = scene?.api?.getInputElement?.()
            || scene?.renderer?.domElement
            || this.fallbackCanvas;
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
        for (const win of this.windows) {
            if (onlyWin && win !== onlyWin) continue;
            if (!win.cssObj || !win.entityId || win.placedWindowBaseVisible === false) continue;
            const entity = entities?.api?.get?.(win.entityId);
            if (!entity) continue;
            win.cssObj.updateMatrixWorld?.(true);
            const matrix = win.cssObj.matrixWorld;
            if (!matrix || Math.abs(matrix.determinant?.() ?? 0) < 1e-12) continue;
            this.placedWindowInverseMatrix.copy(matrix).invert();
            this.placedWindowLocalOrigin.copy(this.placedWindowRaycaster.ray.origin)
                .applyMatrix4(this.placedWindowInverseMatrix);
            this.placedWindowLocalDirection.copy(this.placedWindowRaycaster.ray.direction)
                .transformDirection(this.placedWindowInverseMatrix);
            const denominator = this.placedWindowLocalDirection.z;
            if (Math.abs(denominator) < 1e-9) continue;
            const distanceAlongLocalRay = -this.placedWindowLocalOrigin.z / denominator;
            if (distanceAlongLocalRay < 0) continue;
            this.placedWindowLocalPoint.copy(this.placedWindowLocalDirection)
                .multiplyScalar(distanceAlongLocalRay)
                .add(this.placedWindowLocalOrigin);
            const size = placedWindowPixelSize(win, entity);
            const localX = this.placedWindowLocalPoint.x + size.width / 2;
            const localY = size.height / 2 - this.placedWindowLocalPoint.y;
            if (localX < 0 || localX > size.width || localY < 0 || localY > size.height) continue;
            this.placedWindowWorldPoint.copy(this.placedWindowLocalPoint).applyMatrix4(matrix);
            const distance = this.placedWindowRaycaster.ray.origin
                .distanceTo(this.placedWindowWorldPoint);
            if (!nearest || distance < nearest.distance) {
                nearest = { win, entity, localX, localY, distance };
            }
        }
        return nearest;
    }

    _elementAtPlacedWindowPoint(win, localX, localY, clientX, clientY) {
        const element = win?.el;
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
        setStyle(viewElement, 'transform', 'none');
        setStyle(cameraElement, 'transform', 'none');
        setStyle(element, 'transform', `translate(${clientX - localX}px,${clientY - localY}px)`);
        setStyle(element, 'left', '0px');
        setStyle(element, 'top', '0px');
        setStyle(element, 'zIndex', '2147483647');
        setStyle(element, 'visibility', 'visible');
        setStyle(element, 'pointerEvents', 'auto');
        setStyle(element, 'clipPath', 'none');
        setStyle(element, 'webkitClipPath', 'none');
        setStyle(element, 'maskImage', 'none');
        setStyle(element, 'webkitMaskImage', 'none');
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
     * Add a DOM element to the shared CSS3D layer and make it follow a
     * Three.js Object3D.  The caller owns the anchor and must dispose the
     * returned handle with its runtime.  Keeping this in WindowManager gives
     * UI hot reload one authoritative place to tear down every DOM surface.
     */
    createWorldSurface({ element, anchor, interactive = true, doubleSided = false } = {}) {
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
                if (!surface.interactive && element.contains?.(document.activeElement)) {
                    document.activeElement?.blur?.();
                }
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
                element.style.backfaceVisibility = enabled ? 'visible' : 'hidden';
                return true;
            },
            destroy: () => {
                if (surface.destroyed) return false;
                surface.destroyed = true;
                surface._syncInteraction();
                if (element.contains?.(document.activeElement)) document.activeElement?.blur?.();
                this.worldSurfaces.delete(surface);
                cssObj.removeFromParent?.();
                element.remove?.();
                return true;
            }
        };
        this.worldSurfaces.add(surface);
        this.cssScene.add(cssObj);
        this._syncWorldSurface(surface);
        return surface;
    }

    _syncWorldSurface(surface) {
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
    }

    _isObjectHierarchyVisible(object) {
        for (let current = object; current; current = current.parent) {
            if (current.visible === false) return false;
        }
        return true;
    }

    _syncPlacedWindowVisibility(win, entity, activeEntityIds = null) {
        if (!win?.cssObj || !entity) return false;
        const layerVisible = !(activeEntityIds instanceof Set) || activeEntityIds.has(entity.id);
        const visible = layerVisible && entity.data?.visible !== false;
        win.placedWindowBaseVisible = visible;
        win.cssObj.visible = visible;
        if (!visible && this.occludedHoverWindow === win) {
            this._setPlacedWindowOccludedHover(null);
        } else {
            this._syncPlacedWindowPointerEvents(win);
        }
        if (!visible) this._clearPlacedWindowHoverDecision(win);

        // A live CSS view replaces the core:window placeholder. Keep that
        // placeholder suppressed independently of authored/layer visibility;
        // the CSS object above is the visible representation while attached.
        if (entity.mesh) entity.mesh.visible = false;
        return visible;
    }

    create({
        title = 'Window', content = null, x = 120, y = 120, width = 260,
        height = null, resizable = true, minWidth = 180, minHeight = 80,
        kind = null, params = null, privatePlacement = false,
        onDispose = null, onPlacementChange = null, refresh = null, setTab = null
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
            'background:rgba(20,20,30,0.95);border:1px solid #444;border-radius:6px;' +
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
        header.style.cssText =
            'display:flex;flex:0 0 auto;justify-content:space-between;align-items:center;gap:6px;' +
            'padding:8px 10px;border-bottom:1px solid #444;cursor:move;user-select:none;';
        const titleEl = document.createElement('span');
        titleEl.textContent = title;
        titleEl.style.cssText = 'font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';

        const chromeBtn = (label) => {
            const btn = document.createElement('button');
            btn.type = 'button';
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

        const isPrivatePlacement = privatePlacement === true;
        const toggle3dBtn = chromeBtn('Place in world (visible to others)');
        toggle3dBtn.innerHTML =
            '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">' +
            '<path d="M12 2 L21 7 V17 L12 22 L3 17 V7 Z"/><path d="M12 12 L21 7 M12 12 L3 7 M12 12 V22"/></svg>';
        const privacyBtn = chromeBtn('Make world placement private');
        privacyBtn.className = 'grid-window-privacy-toggle';
        privacyBtn.hidden = false;
        privacyBtn.disabled = false;
        const privateBadge = document.createElement('span');
        privateBadge.className = 'grid-window-private-badge';
        privateBadge.hidden = true;
        privateBadge.title = 'Private window — contents are visible only to you';
        privateBadge.setAttribute('aria-label', privateBadge.title);
        privateBadge.innerHTML =
            '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11 V7 A4 4 0 0 1 16 7 V11"/></svg>' +
            '<span>Private</span>';
        const move3dBtn = chromeBtn('Move window in 3D — drag');
        move3dBtn.className = 'grid-window-move-3d';
        move3dBtn.hidden = true;
        move3dBtn.disabled = true;
        move3dBtn.innerHTML =
            '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 V22 M2 12 H22"/><path d="M9 5 L12 2 L15 5 M9 19 L12 22 L15 19 M5 9 L2 12 L5 15 M19 9 L22 12 L19 15"/></svg>';
        const minimizeBtn = chromeBtn('Minimize');
        minimizeBtn.textContent = '−';
        const closeBtn = chromeBtn('Close');
        closeBtn.textContent = '✕';

        header.append(
            titleEl,
            privateBadge,
            move3dBtn,
            toggle3dBtn,
            privacyBtn,
            minimizeBtn,
            closeBtn
        );
        el.appendChild(header);

        // Body: caller content goes here. flex + min-height:0 lets it shrink
        // below its content size, at which point overflow:auto kicks in.
        const body = document.createElement('div');
        body.className = 'grid-window-body';
        body.style.cssText = 'padding:10px 12px;overflow:auto;flex:1 1 auto;min-height:0;';
        if (content) body.appendChild(content);
        el.appendChild(body);

        if (resizable) {
            el.style.resize = 'both';
            el.style.overflow = 'hidden';
            el.style.minWidth = `${minWidth}px`;
            el.style.minHeight = `${minHeight}px`;
        }

        const win = {
            el, body, header, titleEl, title, resizable, kind, params,
            desktopWidth: width,
            desktopHeight: height || 200,
            privatePlacement: isPrivatePlacement,
            entityId: null,
            ownsEntity: false,
            cssObj: null,
            portalHandle: null,
            placedWindowBaseVisible: null,
            prev2D: null,
            minimized: false,
            minimizedEl: null,
            onDispose: typeof onDispose === 'function' ? onDispose : null,
            onPlacementChange: typeof onPlacementChange === 'function'
                ? onPlacementChange
                : null,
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
            setPrivatePlacement: (value) => {
                if (!this.windows.has(win) || win.entityId) return false;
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
            privacyBtn.innerHTML = isPrivate
                ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11 V7 A4 4 0 0 1 16 7 V11"/></svg>'
                : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11 V7 A4 4 0 0 1 16 7"/></svg>';
            if (!win.entityId) {
                toggle3dBtn.title = isPrivate
                    ? 'Place private window in world (contents visible only to you)'
                    : 'Place in world (visible to others)';
                toggle3dBtn.setAttribute('aria-label', toggle3dBtn.title);
            }
        };

        closeBtn.addEventListener('click', () => win.close());
        minimizeBtn.addEventListener('click', () => win.minimize());
        toggle3dBtn.addEventListener('click', () => win.toggle3D());
        privacyBtn.addEventListener('click', () => {
            win.setPrivatePlacement(!win.privatePlacement);
        });
        win.toggle3dBtn = toggle3dBtn;
        win.privacyBtn = privacyBtn;
        win.privateBadge = privateBadge;
        win.move3dBtn = move3dBtn;
        // Keep the original handle while exposing the distinct placed-state
        // badge above. Existing callers may still inspect the desktop toggle.
        win.privateIndicator = privacyBtn;
        win.minimizeBtn = minimizeBtn;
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

        header.addEventListener('mousedown', (e) => {
            const chromeButtons = [
                closeBtn, minimizeBtn, toggle3dBtn, privacyBtn, move3dBtn
            ];
            if (e.button !== 0 || chromeButtons.some((btn) => btn.contains(e.target))) return;
            if (beginPlacedDrag(e)) return;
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
            const chromeButtons = [
                closeBtn, minimizeBtn, toggle3dBtn, privacyBtn, move3dBtn
            ];
            if (!win.entityId || chromeButtons.some((btn) => btn.contains(e.target))) return;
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
        this._clampDesktopWindow(win);
        return win;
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
            .grid-window { display: flex; flex-direction: column; }
            .grid-window[hidden] { display: none; }
            .grid-window--world-portal {
                background: rgb(20, 20, 30) !important;
                box-shadow: none !important;
            }
            .grid-window--world-portal.grid-window--occluded-hover,
            .grid-window--world-portal.grid-window--occluded-hover * {
                cursor: default !important;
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
                left: 12px;
                right: 12px;
                bottom: 12px;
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
                flex: 0 1 220px;
                min-width: 140px;
                max-width: 220px;
                height: 36px;
                overflow: hidden;
                pointer-events: auto;
                color: #eee;
                background: rgba(20, 20, 30, 0.96);
                border: 1px solid #555;
                border-radius: 6px;
                box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
                font: 13px system-ui, sans-serif;
            }
            .grid-window-minimized:hover,
            .grid-window-minimized:focus-within {
                border-color: #777;
                background: rgba(30, 30, 43, 0.98);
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
            this._clampDesktopWindow(win);
            win.el.style.zIndex = `${++this.zCounter}`;
        }
        return true;
    }

    _minimize(win) {
        // World windows are shared spatial objects rather than desktop
        // windows. Their minimize control is hidden while placed, and this
        // guard also protects callers using the handle programmatically.
        if (!this.windows.has(win) || win.minimized || win.entityId) return;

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
        closeBtn.textContent = '✕';
        closeBtn.title = `Close ${win.title}`;
        closeBtn.setAttribute('aria-label', `Close ${win.title}`);

        restoreBtn.addEventListener('click', () => this._restoreMinimized(win));
        closeBtn.addEventListener('click', () => this._close(win));
        item.append(restoreBtn, closeBtn);
        this._ensureMinimizedDock().appendChild(item);

        win.minimized = true;
        win.minimizedEl = item;
        win.el.hidden = true;
        restoreBtn.focus();
    }

    _restoreMinimized(win, { focus = true } = {}) {
        if (!this.windows.has(win) || !win.minimized) return;

        this._removeMinimizedEntry(win);
        win.el.hidden = false;
        this._clampDesktopWindow(win);
        win.el.style.zIndex = `${++this.zCounter}`;
        if (focus) win.minimizeBtn?.focus();
    }

    _removeMinimizedEntry(win) {
        win.minimizedEl?.remove();
        win.minimizedEl = null;
        win.minimized = false;

        if (this.minimizedDock && !this.minimizedDock.children.length) {
            this.minimizedDock.remove();
            this.minimizedDock = null;
        }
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
        if (this.occludedHoverWindow === win) this._setPlacedWindowOccludedHover(null);
        this._clearPlacedWindowHoverDecision(win);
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
        win.portalHandle?.destroy?.();
        win.portalHandle = null;
        win.placedWindowBaseVisible = null;
        win.entityId = null;
        win.el.classList?.remove?.('grid-window--world-portal');
        win.el.remove();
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

    _ensureCss3d({ portals = false } = {}) {
        if (portals) {
            if (this.portalCssRenderer) return;
            this.portalCssRenderer = new CSS3DRenderer();
            this.portalCssRenderer.setSize(window.innerWidth, window.innerHeight);
            const dom = this.portalCssRenderer.domElement;
            dom.style.cssText =
                'position:fixed;top:0;left:0;z-index:5;pointer-events:none;';
            document.body.appendChild(dom);
            this.portalCssScene = new THREE.Scene();
            return;
        }
        if (this.cssRenderer) return;
        this.cssRenderer = new CSS3DRenderer();
        this.cssRenderer.setSize(window.innerWidth, window.innerHeight);
        const dom = this.cssRenderer.domElement;
        // Generic iframe/world surfaces have not yet migrated to GPU portals,
        // so they retain their existing layer above the visual canvas.
        dom.style.cssText =
            'position:fixed;top:0;left:0;z-index:7;pointer-events:none;';
        document.body.appendChild(dom);
        this.cssScene = new THREE.Scene();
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
            // clipping the new panel's resize handle.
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
        // A minimized window has no useful client rect. Restore it before a
        // programmatic place-in-world request (the visible button itself is
        // inaccessible while minimized).
        if (win.minimized) this._restoreMinimized(win, { focus: false });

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
        if (!scene?.camera || !entities?.api?.spawn) return;

        const rect = win.el.getBoundingClientRect();

        // Spawn the anchor entity facing the user. Tall windows (notably the
        // Objects hierarchy) need more than the old fixed 3.5 m distance or
        // their title bar starts outside the viewport and the window appears
        // stuck immediately after placement.
        const camera = scene.camera;
        const dir = new THREE.Vector3();
        camera.getWorldDirection(dir);
        const distance = placedWindowDistance(rect, camera);
        const pos = camera.position.clone().addScaledVector(dir, distance);
        this._cascadePlacedWindowPosition(pos, rect, camera);

        this._placing = true;
        let entity;
        try {
            entity = await entities.api.spawn('core:window', {
                position: { x: pos.x, y: Math.max(pos.y, 0.5), z: pos.z },
                rotation: { x: 0, y: Math.atan2(camera.position.x - pos.x, camera.position.z - pos.z), z: 0 },
                // A private anchor is still a shared spatial object, so use a
                // generic title in its serialized data. The owner keeps the
                // real title solely in the live DOM view.
                title: win.privatePlacement ? 'Private window' : win.title,
                width: Math.round(rect.width),
                height: Math.round(rect.height),
                kind: win.privatePlacement ? PRIVATE_WINDOW_ANCHOR_KIND : win.kind,
                ...(win.privatePlacement ? {} : { params: win.params }),
                private: win.privatePlacement === true
            });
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

        // The user with the live window sees it instead of the placeholder.
        if (entity.mesh) entity.mesh.visible = false;

        this._ensureCss3d({ portals: true });
        win.entityId = entity.id;
        win.prev2D = { left: win.el.style.left, top: win.el.style.top };
        // Screen-position offsets would displace the element inside the 3D
        // transform space; CSS3DObject positions it via transform alone.
        // The native resize handle keeps working under the 3D transform
        // (hit-testing is transform-aware), so resizable windows stay
        // resizable in the world — dragging it changes the element's pixel
        // size, which is the window's shape in space.
        win.el.style.left = '';
        win.el.style.top = '';
        win.el.style.pointerEvents = 'auto';
        win.el.dataset.gridWindowPlacement = 'world';
        win.el.classList?.add?.('grid-window--world-portal');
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

        win.cssObj = new CSS3DObject(win.el);
        win.portalHandle?.destroy?.();
        win.portalHandle = null;
        win.placedWindowBaseVisible = true;
        win.cssObj.position.copy(entity.position);
        win.cssObj.rotation.copy(entity.rotation);
        win.cssObj.scale.setScalar(WINDOW_WORLD_SCALE * entity.scale.x);
        this.portalCssScene.add(win.cssObj);
        this._syncPlacedWindowVisibility(
            win,
            entity,
            this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.()
        );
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
            if (this._isPlacedWindowOccludedAtScreen(win, e.clientX, e.clientY)) {
                this._forwardPlacedWindowEventToWorld(e);
                return;
            }
            this._consumePlacedWindowWheel(e, win, hit, false);
            return;
        }

        // elementFromPoint is the Chromium path that becomes unreliable near
        // the CSS perspective plane and at grazing angles. Fall back to the
        // same world-plane intersection used by pointer forwarding.
        const fallbackHit = this._hitTestPlacedWindowAtScreen(e.clientX, e.clientY);
        if (fallbackHit?.win) {
            if (this._isPlacedWindowOccludedAtScreen(
                fallbackHit.win,
                e.clientX,
                e.clientY,
                fallbackHit
            )) return;
            const target = this._elementAtPlacedWindowPoint(
                fallbackHit.win,
                fallbackHit.localX,
                fallbackHit.localY,
                e.clientX,
                e.clientY
            );
            this._consumePlacedWindowWheel(e, fallbackHit.win, target, true);
            return;
        }

        for (const surface of this.worldSurfaces) {
            if (surface.destroyed || !surface.interactive || surface.cssObj?.visible === false
                || !surface.element?.contains?.(hit)) continue;
            // A world surface owns input only while explicitly interactive.
            // Consume the Chromium-misdirected wheel event so it cannot reach
            // the WebGL camera or an in-progress entity drag underneath.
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
            return;
        }
        let node = target;
        const boundary = win?.el?.parentElement || win?.el?.parentNode;
        while (node && node !== boundary) {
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

    _restoreTo2D(win) {
        if (!win.entityId) return;

        if (this.occludedHoverWindow === win) this._setPlacedWindowOccludedHover(null);
        this._clearPlacedWindowHoverDecision(win);

        if (win.cssObj) {
            win.cssObj.removeFromParent?.();
            win.cssObj = null;
        }
        win.portalHandle?.destroy?.();
        win.portalHandle = null;
        win.placedWindowBaseVisible = null;
        win.entityId = null;

        document.body.appendChild(win.el);
        win.el.style.position = 'fixed';
        win.el.style.transform = '';
        win.el.style.left = win.prev2D?.left || '120px';
        win.el.style.top = win.prev2D?.top || '120px';
        win.el.style.resize = win.resizable ? 'both' : 'none';
        win.el.style.zIndex = `${++this.zCounter}`;
        delete win.el.dataset.gridWindowPlacement;
        win.el.classList?.remove?.('grid-window--world-portal');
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
        this._clampDesktopWindow(win);
        win.onPlacementChange?.('desktop', win);
    }
}
