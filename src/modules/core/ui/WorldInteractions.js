// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { pdfFallbackBlob } from '../files/pdfSource.js';
import { mountPdfView } from './PdfView.js';
import { boxSelectionVisibility } from './BoxSelectionVisibility.js';
import { drawingRegion, matchingInk } from './DrawingRegion.js';
import { canvasTextName, rewrittenTextProperties } from './CanvasText.js';
import { modelAttachmentSourceToken } from '../assets/ModelAttachmentTargets.js';
import { planBoneHelperRemoval, planBoneHelperAdoption } from '../assets/ModelBoneRemoval.js';
import { isActiveAvatar, isOwnAvatar } from '../presence/AvatarEditing.js';
import { buildAvatarProperties } from './AvatarProperties.js';
import * as THREE from 'three';
import { duplicatePlacement } from './DuplicatePlacement.js';
import { assertBonePoseEditAllowed, boneModelObjectId, drivesModelBone } from '../assets/ModelBonePose.js';
import { createRigPinControls } from './RigPinControls.js';
import { getBoneObjectBinding } from '../assets/ModelBoneDisplay.js';
import { PREFAB_MAX_OBJECTS } from '../inventory/PrefabLinks.js';
import { allowSpaceTeleport } from '../spaces/SpaceTeleportPolicy.js';
import { getSpaceUserRestriction, isSpaceInteractionHighlightDisabled } from '../spaces/SpaceUserPolicy.js';
import { PointerTools } from './PointerTools.js';
import { serializeColor, splitSerializedColor } from '../../../core/color.js';
import { flatlandOrder } from '../../../core/FlatlandDepth.js';
import { FlatlandTransformAdapter } from '../../../core/FlatlandPresentation.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { UndoHistory } from './UndoHistory.js';
import { createFileDataView } from './FileDataView.js';
import { ComponentEditor } from './ComponentEditor.js';
import { GroupTransformAdapter } from './GroupTransformAdapter.js';
import { SelectionBoxHelper } from './SelectionBoxHelper.js';
import {
    DEFAULT_SELECTION_DRAG_COLOR,
    DEFAULT_SELECTION_HIGHLIGHT_COLOR,
    SELECTION_DRAG_COLOR_SETTING,
    SELECTION_HIGHLIGHT_COLOR_SETTING,
    applySelectionAppearanceCss,
    normalizeSelectionColor,
    selectionColorNumber,
    selectionColorRgba
} from './SelectionAppearance.js';
import { shouldConfirmObjectDelete } from './DeletionPreferences.js';
import {
    collectGeometryStats,
    formatApproximateBytes,
    formatGeometryCount,
    formatWorldSize,
    hasGeometryStats
} from './GeometryStats.js';
import {
    keyboardEventOwnsNativeUndo,
    keyboardEventTargetsEditableUI,
    keyboardEventTargetsInteractiveUI
} from '../input/InputController.js';
import {
    disposeModelAsset,
    getModelAssetBounds,
    getModelAssetComplexity,
    parseModelAsset,
    updateModelAssetRuntime
} from '../assets/ModelAssetLoader.js';
import { createGaussianSplatRenderer } from '../assets/GaussianSplatSupport.js';
import { hydrateMarkdownView, isMarkdownFile, renderMarkdown } from './MarkdownRenderer.js';
import { openOutboundLink } from './OutboundLinks.js';
import { appendIconLabel, renderIconValue } from './icons/GridIcon.js';
import {
    attachmentPropertiesForWorldMatrix,
    getParentAttachmentComponent,
    resolveAttachmentWorldMatrix
} from '../components/builtins/ParentAttachmentComponent.js';
import { constrainPlanarResizeScale, proportionalFactor } from '../components/builtins/ResizableComponent.js';
import {
    DEFAULT_OBJECT_ROTATION_SPEED,
    OBJECT_ROTATION_AXIS_FLAGS,
    PRESENTATION_EPOCH_FIELD,
    normalizeObjectRotationSpeed
} from '../entities/Entity.js';
import {
    ObjectMutationMode,
    normalizeObjectMutationAccess
} from '../permissions/PermissionManager.js';
import { getFirstPersonCameraHeight, intersectEntityPickupTarget } from '../scene/index.js';
import { setLayerAwareRaycasterFromCamera } from '../scene/CameraDirector.js';
import {
    MODEL_UP_AXES,
    applyModelOrientationToEntity,
    getModelOrientationCorrection,
    getPortableModelUpAxis,
    is3DModelType,
    isGaussianSplatType,
    isGifType,
    isLoopableAnimationType,
    normalizeAnimationSpeed,
    normalizeModelUpAxis,
    resolveModelUpAxis,
    resolveMimeType
} from '../files/FileTypeSupport.js';
import {
    readClipboardPayload,
    snapshotClipboardData
} from '../files/ClipboardIngest.js';
import { canReferenceComputerFile, pickComputerFiles } from '../files/ComputerFiles.js';
import { planBatchPlacement } from '../entities/BatchPlacement.js';
import { createClipboardPasteWindow } from './ClipboardPasteWindow.js';
import { enableNumberScrub } from './NumberScrub.js';
import { emptyObjectHelperData, EMPTY_OBJECT_LIBRARY_ITEM, SHAPE_OBJECT_LIBRARY_ITEMS } from './ObjectLibrary.js';

const SNAP_POSITION = 0.5;
// Distance from each shape's center to its lowest point at scale 1.
const SHAPE_FLOOR_OFFSETS = Object.freeze({
    'core:cube': 0.5, 'core:sphere': 0.5, 'core:pyramid': 0.5, 'core:cylinder': 0.5,
    'core:plane': 0, 'core:capsule': 0.65, 'core:torus': 0.63
});
// A flat shape lies above the grid and below ink, which is drawn at 0.01, so
// neither flickers against it in 3D.
const FLAT_SHAPE_LIFT = 0.005;
const SNAP_ROTATION = 15; // degrees
const SNAP_SCALE = 0.1;
// Change per pixel when dragging a Position, Rotation, or Scale number.
const TRANSFORM_SCRUB = Object.freeze({
    position: { speed: 0.02 },
    rotation: { speed: 0.5, quantum: 1 },
    scale: { speed: 0.01, min: 0.01 }
});
const DISPLAY_LABEL_MAX_LENGTH = 128;
const DELETE_SELECTION_ACTION = 'deleteSelection';
const PRESENTATION_MOTION_KEYS = new Set([
    'animate', 'rotate', 'rotateX', 'rotateZ', 'bob', 'rotationSpeed'
]);

// Authored data properties the object properties pane writes directly, with the
// value that means "unset". Undo needs the default stated: a space patch is
// built from the keys present in entity.data, so restoring an object to never
// having had a key would otherwise leave the persisted value behind.
const AUTHORED_PROPERTY_DEFAULTS = Object.freeze({
    animate: false,
    animationSpeed: 1,
    autoplay: false,
    bob: false,
    dblClickAction: 'none',
    loopAnimation: false,
    movementLocked: false,
    selectionSurface: false,
    flatlandOrder: 0,
    flatlandPresentation: 'default',
    opacity: 1,
    playbackRate: 1,
    rotate: false,
    rotateX: false,
    rotateZ: false,
    rotationSpeed: DEFAULT_OBJECT_ROTATION_SPEED,
    showBezel: false,
    showModel: true,
    showNameTag: true,
    visible: true,
    volume: 1,
    wireframe: false
});

// Authored values are plain JSON (numbers, booleans, strings), but a snapshot
// must not alias anything live if one ever stops being.
function cloneAuthoredValue(value) {
    return value && typeof value === 'object'
        ? JSON.parse(JSON.stringify(value))
        : value;
}

const GO_TO_MIN_DISTANCE = 2.25;
const GO_TO_FRAME_PADDING = 1.15;

function interactionCamera(scene) {
    return scene?.api?.getInteractionCamera?.()
        || scene?.renderCamera
        || scene?.camera
        || null;
}

function anglesEquivalent(a, b, epsilon = 1e-5) {
    const delta = Math.atan2(Math.sin((a || 0) - (b || 0)), Math.cos((a || 0) - (b || 0)));
    return Math.abs(delta) <= epsilon;
}

/**
 * Return a camera pose that frames an entity from the player's current side.
 * Keeping the approach direction stable makes Go To predictable while the
 * bounding sphere keeps large or unusually shaped objects out of the camera.
 */
export function getGoToPose(entity, camera) {
    if (!entity || !camera?.position) return null;

    const target = new THREE.Vector3();
    let radius = 0.5;
    let hasBounds = false;

    if (entity.mesh) {
        entity.mesh.updateWorldMatrix?.(true, true);
        const bounds = new THREE.Box3().setFromObject(entity.mesh);
        if (!bounds.isEmpty()) {
            const sphere = bounds.getBoundingSphere(new THREE.Sphere());
            if (Number.isFinite(sphere.radius) && sphere.center.toArray().every(Number.isFinite)) {
                target.copy(sphere.center);
                radius = Math.max(0.25, sphere.radius);
                hasBounds = true;
            }
        }
    }

    if (!hasBounds) {
        const position = entity.position;
        if (!position) return null;
        target.set(Number(position.x), Number(position.y), Number(position.z));
        if (!target.toArray().every(Number.isFinite)) return null;
    }

    const approach = camera.position.clone().sub(target);
    if (approach.lengthSq() < 1e-6) {
        camera.getWorldDirection?.(approach);
        approach.multiplyScalar(-1);
    }
    if (approach.lengthSq() < 1e-6) approach.set(0, 0.2, 1);
    approach.normalize();

    const verticalFov = THREE.MathUtils.degToRad(Number(camera.fov) || 75);
    const aspect = Math.max(0.01, Number(camera.aspect) || 1);
    const horizontalFov = 2 * Math.atan(Math.tan(verticalFov / 2) * aspect);
    const framingFov = Math.max(THREE.MathUtils.degToRad(5), Math.min(verticalFov, horizontalFov));
    const framingDistance = radius / Math.sin(framingFov / 2);
    const distance = Math.max(GO_TO_MIN_DISTANCE, framingDistance * GO_TO_FRAME_PADDING);

    return {
        position: target.clone().addScaledVector(approach, distance),
        target,
        distance
    };
}

// Keep double-click policy independent of the live FileEntity prototype.
// Existing entities survive core.files hot reloads, so they may still carry
// methods from the previous class definition until the space is rebuilt.
export function is3DModelFileEntity(entity) {
    if (entity?.type !== 'core:file') return false;
    if (entity.is3DModelFile?.()) return true;
    return is3DModelType(entity.data?.mimeType, entity.data?.name);
}

export function getDefaultFileDoubleClickAction(entity) {
    if (is3DModelFileEntity(entity)) return 'none';
    const mime = (entity?.data?.mimeType || '').toLowerCase();
    if (mime.startsWith('image/')) return 'hide';
    if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/pdf') {
        return 'viewer';
    }
    return 'none';
}

export function getFileDoubleClickActions(entity) {
    if (is3DModelFileEntity(entity)) return ['none', 'toggle-model', 'viewer', 'external'];
    const mime = (entity?.data?.mimeType || '').toLowerCase();
    const actions = ['none'];
    if (mime.startsWith('image/')) actions.push('hide');
    if (mime.startsWith('image/') || mime.startsWith('text/') ||
        mime === 'application/json' || mime === 'application/pdf') {
        actions.push('viewer');
    }
    if (entity?.isMediaFile?.() || mime.startsWith('audio/') || mime.startsWith('video/')) {
        actions.push('play');
    }
    actions.push('external');
    return actions;
}

export function getFileDoubleClickAction(entity) {
    const actions = getFileDoubleClickActions(entity);
    const configured = entity?.data?.dblClickAction;
    return actions.includes(configured)
        ? configured
        : getDefaultFileDoubleClickAction(entity);
}

export function normalizeFileViewerTarget(target) {
    if (typeof target === 'string' && target) return { entityId: target };
    if (typeof target?.entityId === 'string' && target.entityId) {
        return { entityId: target.entityId };
    }

    const file = target?.localFile;
    const hash = typeof file?.hash === 'string' ? file.hash.toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(hash)) return null;
    const name = typeof file.name === 'string' && file.name.trim()
        ? file.name.trim().slice(0, 1024)
        : `Stored file ${hash.slice(0, 8)}`;
    const size = Number(file.size);
    return {
        localFile: {
            hash,
            name,
            size: Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0,
            mimeType: resolveMimeType(file.mimeType, name),
            // An explicit up-axis is what tells the model preview to correct
            // asset space. Absent means "legacy" — the preview then falls back
            // to the entity's own world rotation — so an unknown value must
            // stay absent rather than normalizing into an explicit 'auto'.
            ...(MODEL_UP_AXES.includes(file.modelUpAxis)
                ? { modelUpAxis: file.modelUpAxis }
                : {})
        }
    };
}

/**
 * WorldInteractions - click/right-click behavior for the 3D world.
 *
 * - Right-click on empty ground: spawn menu with a shapes submenu
 * - Right-click on an entity: entity actions (move / clone / delete, open/download for files)
 * - Double-click on an entity: default interaction (e.g. open file)
 * - Move mode: two-stage — object follows the ground-plane cursor, a click
 *   locks x/z, the mouse then sets height, a second click places it.
 *   Escape cancels.
 * - Drag mode: left-click-hold on an entity carries it at a fixed distance
 *   along the mouse ray; the wheel adjusts that distance. Release places it,
 *   Escape cancels.
 *
 * Menu items are permission-gated for local contexts; while visiting another
 * user's layer the owner is authoritative and denials roll the change back.
 * Avatar entities are handled by core.presence and are skipped here.
 */
// Boolean controls that can be mass-edited when every selected object exposes
// the same control in its ordinary Properties pane. A mixed selection gets the
// intersection of these definitions, not a lowest-common-denominator clone of
// one arbitrarily chosen entity.
const SHARED_TOGGLE_DEFINITIONS = Object.freeze([
    {
        key: 'visible',
        label: 'Visible',
        description: 'Show this object in its active space',
        defaultValue: true,
        applies: (entity) => !!entity.mesh,
        read: (entity) => entity.data?.visible !== false
    },
    {
        key: 'movementLocked',
        label: 'Lock movement',
        description: 'Prevent direct click-and-drag movement',
        defaultValue: false,
        applies: () => true,
        read: (entity) => entity.data?.movementLocked === true
    },
    {
        key: 'selectionSurface',
        label: 'Selection surface',
        description: 'Start box selection here and exclude objects hidden behind this surface',
        defaultValue: false,
        applies: entity => entity.type !== 'core:avatar',
        read: entity => entity.data?.selectionSurface === true
    },
    {
        key: 'animate',
        label: 'Spinner',
        description: 'Use the original fixed-speed X and Y tumble',
        defaultValue: false,
        applies: () => true,
        read: (entity) => entity.data?.animate === true
    },
    {
        key: 'rotateX',
        label: 'Rotate X',
        description: 'Continuously rotate around the X axis',
        defaultValue: false,
        applies: () => true,
        read: (entity) => entity.data?.rotateX === true
    },
    {
        // `rotate` predates the X and Z toggles and stays the Y-axis flag so
        // existing spaces, prefabs and property patches keep working.
        key: 'rotate',
        label: 'Rotate Y',
        description: 'Continuously rotate around the Y axis',
        defaultValue: false,
        applies: () => true,
        read: (entity) => entity.data?.rotate === true
    },
    {
        key: 'rotateZ',
        label: 'Rotate Z',
        description: 'Continuously rotate around the Z axis',
        defaultValue: false,
        applies: () => true,
        read: (entity) => entity.data?.rotateZ === true
    },
    {
        key: 'bob',
        label: 'Bobbing',
        description: 'Hover up and down',
        defaultValue: false,
        applies: () => true,
        read: (entity) => entity.data?.bob === true
    },
    {
        key: 'wireframe',
        label: 'Wireframe',
        description: 'Render the shape as a wireframe instead of a solid surface',
        defaultValue: false,
        applies: (entity) => typeof entity.applyWireframe === 'function',
        read: (entity) => entity.data?.wireframe === true
    },
    {
        key: 'showNameTag',
        label: 'Name tag',
        description: 'Show the floating object name',
        defaultValue: true,
        applies: (entity) => !!entity.nameTag,
        read: (entity) => entity.data?.showNameTag !== false
    },
    {
        key: 'showModel',
        label: 'Show model',
        description: 'Show the imported model instead of its placeholder',
        defaultValue: true,
        applies: (entity) => entity.data?.showModel !== undefined,
        read: (entity) => entity.data?.showModel !== false
    },
    {
        key: 'loopAnimation',
        label: 'Loop',
        description: 'Continuously repeat video or GIF playback',
        defaultValue: false,
        applies: (entity) => entity.type === 'core:file'
            && isLoopableAnimationType(entity.data?.mimeType, entity.data?.name),
        read: (entity) => entity.animationLoops?.() === true
            || entity.data?.loopAnimation === true
    },
    {
        key: 'autoplay',
        label: 'Autoplay',
        description: 'Attempt playback when the video appears',
        defaultValue: false,
        applies: (entity) => entity.type === 'core:file'
            && resolveMimeType(entity.data?.mimeType, entity.data?.name).startsWith('video/'),
        read: (entity) => entity.data?.autoplay === true
    },
    {
        key: 'showBezel',
        label: 'Bezel',
        description: 'Show the frame around an image or video',
        defaultValue: false,
        applies: (entity) => {
            if (entity.type !== 'core:file') return false;
            const mime = resolveMimeType(entity.data?.mimeType, entity.data?.name);
            return mime.startsWith('image/') || mime.startsWith('video/');
        },
        read: (entity) => entity.data?.showBezel === true
    }
]);

export class WorldInteractions {
    constructor(grid, windowManager = null) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.moveState = null; // { entity, originalPosition, stage: 'horizontal' | 'vertical', lastX, lastY }
        this.dragState = null; // { entity, members: [{entity, offset, original}], distance, active, lastX, lastY }
        this.boxState = null;  // { startX, startY, lastX, lastY, active, el, toggle }
        this.rotateState = null; // { entity, originalRotation }
        this.selection = new Map(); // entityId -> { entity, helper }
        this.selectionDragColor = DEFAULT_SELECTION_DRAG_COLOR;
        this.selectionHighlightColor = DEFAULT_SELECTION_HIGHLIGHT_COLOR;
        this._selectionSettingsRevision = 0;
        this.selectionBoxDragInterior = false;
        this.highlightInteractableObjects = false;
        this.showControlHints = true;
        this._interactionHoverHighlight = null;
        this._destroyed = false;
        this._deleteConfirmationPending = false;
        this._confirmationLifetime = new AbortController();
        this.transformClipboard = null; // { position, rotation, scale } plain objects
        this._clipboardPasteWindow = null;
        this._clipboardPasteGeneration = 0;
        this.freeTransform = null; // { entity, controls, hud }
        this._propertyTransformSyncs = new Map(); // entityId -> Set<sync callback>
        this.entityPick = null; // { resolve, excludeIds }
        this._renamePopup = null;
        this.history = new UndoHistory(grid);

        this._onFreeTransformKeyDown = this._onFreeTransformKeyDown.bind(this);
        this._onFreeTransformKeyUp = this._onFreeTransformKeyUp.bind(this);
        this._onGlobalKeyDown = this._onGlobalKeyDown.bind(this);
        this._onClipboardPaste = this._onClipboardPaste.bind(this);
        this._onDeleteSelection = this._onDeleteSelection.bind(this);
        this._onEntityPickKeyDown = this._onEntityPickKeyDown.bind(this);

        this._onMoveMouseMove = this._onMoveMouseMove.bind(this);
        this._onMoveClick = this._onMoveClick.bind(this);
        this._onMoveKeyDown = this._onMoveKeyDown.bind(this);

        this._onDragMouseMove = this._onDragMouseMove.bind(this);
        this._onDragMouseDown = this._onDragMouseDown.bind(this);
        this._onDragMouseUp = this._onDragMouseUp.bind(this);
        this._onDragWheel = this._onDragWheel.bind(this);
        this._onDragKeyDown = this._onDragKeyDown.bind(this);

        this._onRotateMouseMove = this._onRotateMouseMove.bind(this);
        this._onRotateMouseDown = this._onRotateMouseDown.bind(this);
        this._onRotateKeyDown = this._onRotateKeyDown.bind(this);

        this._onBoxMouseMove = this._onBoxMouseMove.bind(this);
        this._onBoxMouseUp = this._onBoxMouseUp.bind(this);
        this._onBoxKeyDown = this._onBoxKeyDown.bind(this);
    }

    init(pointerRegistry) {
        this.pointerTools = new PointerTools(this.grid, this.windowManager, this);
        this.pointerTools.init(pointerRegistry);
        this.grid.modules.on('world:rightclicked', (data) => this._onWorldRightClick(data));
        this.grid.modules.on('entity:rightclicked', (data) => this._onEntityRightClick(data));
        this.grid.modules.on('entity:dblclicked', (data) => this._onEntityDoubleClick(data));
        this.grid.modules.on('entity:clicked', (data) => this._onEntityClick(data));
        this.grid.modules.on('world:clicked', (data) => {
            if (!data.shift && !this._gizmoBusy()
                && (data.cameraSelection || this.freeTransform?.selectionDriven)) this._clearSelection();
        });
        this.grid.modules.on('entity:mousedown', (data) => this._onEntityMouseDown(data));
        this.grid.modules.on('world:mousedown', (data) => this._onWorldMouseDown(data));
        for (const event of ['space:components-changed', 'permissions:changed', 'context:changed',
            'layer:changed', 'module:loaded', 'module:enabled']) {
            this.grid.modules.on(event, () => this._enforceSelectionPolicy());
        }
        this.grid.modules.on('entity:removed', ({ id }) => {
            this._deselect(id);
            if (this.freeTransform?.entity?.id === id || this.freeTransform?.targets?.some(entity => entity.id === id)) this._endFreeTransform({ cancelActive: true });
            this._refreshPropertiesWindows(id);
            this._refreshMultiPropertiesWindows(id);
        });
        this.grid.modules.on('entity:spawned', ({ entity }) => {
            if (entity?.id) {
                this._refreshPropertiesWindows(entity.id);
                this._refreshMultiPropertiesWindows(entity.id);
            }
        });
        this.grid.modules.on('entity:implementation-replaced', ({ id, entity }) => {
            if (!id || !entity) return;
            this._selectionGroupKey = null;
            const selected = this.selection.get(id);
            if (selected) {
                selected.helper?.removeFromParent?.();
                selected.helper?.dispose?.();
                const scene = this.grid.modules.get('core.scene');
                if (entity.mesh && scene?.scene) {
                    const helper = new SelectionBoxHelper(
                        entity.mesh,
                        this._selectionHighlightNumber(),
                        { entityId: entity.id }
                    );
                    scene.scene.add(helper);
                    this.selection.set(id, { entity, helper });
                } else {
                    this.selection.delete(id);
                }
            }
            if (this.freeTransform?.entity?.id === id || this.freeTransform?.targets?.some(entity => entity.id === id)) this._endFreeTransform({ cancelActive: true });
            this._refreshPropertiesWindows(id);
            this._refreshMultiPropertiesWindows(id);
        });
        this.grid.modules.on('entity:changed', ({ id, entity, reason }) => {
            if (id) this._syncPropertiesWindowTitles(id, entity);
            // Remote commits arrive after the peer releases a transform, so
            // refreshing the ordinary Properties tab here is both useful and
            // bounded. Local property controls refresh themselves only when a
            // different surface (such as the context menu) changes their state.
            if (id && reason === 'remote-visibility') {
                this._refreshPropertiesWindows(id);
            } else if (id && reason === 'remote-object-access') {
                // A policy change can alter every editable surface, not only
                // the Access tab, so rebuild each pinned copy in place.
                this._refreshPropertiesWindows(id);
            } else if (id && reason === 'remote-transform') {
                this._refreshPropertiesWindows(id, 'Properties');
            }
            if (id && !this._applyingSharedToggle) {
                this._refreshMultiPropertiesWindows(id);
            }
            if (id) this._endResizeIfCapabilityChanged(id);
        });
        this.grid.modules.on('component:changed', ({ target } = {}) => {
            if (target?.kind === 'object' && target.id) {
                this._endResizeIfCapabilityChanged(target.id);
            }
        });
        const endDependentTransform = ({ id } = {}) => {
            if (['core.scene', 'core.entities', 'core.components', 'core.spaces'].includes(id)) {
                this._clearInteractionHoverHighlight();
            }
            if (id === 'core.components' && this.freeTransform?.resizeOnly) {
                this._endFreeTransform({ cancelActive: true });
            }
            if (this.freeTransform?.selectionDriven && [
                'core.scene', 'core.entities', 'core.components', 'core.assets', 'core.input', 'core.spaces'
            ].includes(id)) this._endFreeTransform({ cancelActive: true });
        };
        this.grid.modules.on('module:before-unload', endDependentTransform);
        this.grid.modules.on('module:disabled', endDependentTransform);
        this.grid.modules.on('camera:view-mode-changed', () => {
            // TransformControls retains the camera object it was constructed
            // with. End an active handle session when Flatland swaps between
            // perspective and orthographic navigation so the next gesture is
            // rebuilt against the visible camera.
            if (this.freeTransform) this._endFreeTransform({ cancelActive: true });
        });
        this.grid.modules.on('scene:before-render', () => {
            // Flatland presentation is applied at this final seam. Refresh
            // world-space helpers afterward so outlines and their raycasts
            // describe the same viewer-local pose as the rendered object.
            this._syncJointTransform();
            for (const { helper } of this.selection.values()) helper?.update?.();
            this._dropTarget?.helper?.update?.();
            this._updateInteractionHoverHighlight();
        });
        this.grid.modules.on('file:autoplay-state-changed', ({ entityId }) => {
            if (entityId) this._refreshPropertiesWindows(entityId);
        });
        this.grid.modules.on('world:before-replace', () => this._prepareForWorldReplacement());
        this.grid.modules.on('settings:changed', ({ key, value } = {}) => {
            if (key === SELECTION_DRAG_COLOR_SETTING ||
                key === SELECTION_HIGHLIGHT_COLOR_SETTING || key === 'selectionBoxDragInterior'
                || key === 'highlightInteractableObjects' || key === 'showControlHints') {
                this._selectionSettingsRevision++;
                this._applySelectionAppearance({ [key]: value });
            }
        });
        this._applySelectionAppearance();
        void this._loadSelectionAppearance();

        const input = this.grid.modules.get('core.input');
        input?.api?.bind?.('Delete', DELETE_SELECTION_ACTION);
        input?.api?.on?.(DELETE_SELECTION_ACTION, this._onDeleteSelection);

        // Global shortcuts: Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z / Ctrl+Y redo,
        // Ctrl/Cmd+D duplicate selection. Claim chords in capture phase so
        // preventDefault() is visible to core.input before its bubble-phase
        // listener can interpret the physical Z as the "move down" binding.
        window.addEventListener('keydown', this._onGlobalKeyDown, true);
        window.addEventListener('paste', this._onClipboardPaste);
        for (const event of ['context:changed', 'layer:changed']) {
            this.grid.modules.on(event, () => this._cancelClipboardPaste());
        }
        this.grid.modules.on('permissions:changed', () => {
            if (!this._canLocally('entity:spawn')) this._cancelClipboardPaste();
        });

        // Window kind so placed/persisted properties windows can be rebuilt
        // live from their anchor entity (on reload, or by other users).
        this.windowManager?.registerKind?.('entity-properties', (params) =>
            this._buildPropertiesOptions(params?.entityId, params?.tab, params));
        this.windowManager?.registerKind?.('multi-entity-properties', (params) =>
            this._buildMultiPropertiesOptions(params?.entityIds, params));

        // In-space file viewer (text/PDF/image content in a window; can be
        // placed into 3D like any window). Opened by double-clicking
        // viewable files (FileEntity emits file:open-viewer).
        this.windowManager?.registerKind?.('file-viewer', (params) =>
            this._buildFileViewerOptions(params));
        this.grid.modules.on('file:open-viewer', (target) => this._openFileViewer(target));
        this.grid.modules.on('file:show-data', ({ entityId }) => this._openFileDataProperties(entityId));
    }

    destroy() {
        this.pointerTools?.destroy();
        this._destroyed = true;
        this._confirmationLifetime.abort();
        this._cancelClipboardPaste();

        // End any active gesture so its capture-phase window listeners and
        // scene-graph helpers (gizmos, outlines) don't outlive the module.
        const enders = [
            () => this._endFreeTransform(),
            () => this._cancelMove(),
            () => this._cancelDrag(),
            () => this._cancelRotate(),
            () => this._endBoxSelect(),
            () => this._finishEntityPick(null),
            () => this._clearDropTargetHighlight?.(),
            () => this._clearInteractionHoverHighlight(),
            () => this._clearSelection(),
            () => this._renamePopup?.close?.(),
        ];
        for (const end of enders) {
            try { end(); } catch (e) { /* gesture wasn't active */ }
        }

        window.removeEventListener('keydown', this._onGlobalKeyDown, true);
        window.removeEventListener('paste', this._onClipboardPaste);
        this.grid.modules.get('core.input')?.api?.off?.(
            DELETE_SELECTION_ACTION,
            this._onDeleteSelection
        );
        this._modeChip?.remove();
        this._modeChip = null;
        this._propertyTransformSyncs.clear();
        ComponentEditor.removeStyles();
    }

    _prepareForWorldReplacement() {
        this._cancelClipboardPaste();
        this._clearInteractionHoverHighlight();
        // A restore is a new world boundary: finish/cancel every gesture before
        // SpaceManager snapshots the rollback state, and prevent old history
        // closures from resurrecting objects that the restore replaced.
        this._endFreeTransform();
        this._cancelMove();
        this._cancelDrag();
        this._cancelRotate();
        this._endBoxSelect();
        this._finishEntityPick(null);
        this._clearSelection();
        this.grid.modules.get('core.ui')?.api?.hideContextMenu?.();
        this._renamePopup?.close?.();

        // Desktop inspectors capture the current entity instance in their DOM
        // callbacks. Close them before those instances are destroyed. Placed
        // inspectors are world entities themselves and are discarded by the
        // WindowManager when their anchors are replaced.
        for (const win of [...(this.windowManager?.windows || [])]) {
            if (!win.entityId && (win.kind === 'entity-properties' ||
                win.kind === 'multi-entity-properties' ||
                (win.kind === 'file-viewer' && win.params?.entityId))) {
                win.close();
            }
        }
        this.history.clear();
    }

    // Re-anchor held objects every frame so they travel with the camera,
    // and keep selection outlines glued to their entities.
    onUpdate() {
        if (this.dragState?.active) this._updateDragPosition();
        if (this.moveState && this.moveState.lastX !== undefined) this._applyMovePosition();
        if (this._propertyTransformSyncs.size) {
            const transformPreviewIds = new Set();
            if (this.dragState?.active) {
                for (const member of this.dragState.members || []) {
                    if (member.entity?.id) transformPreviewIds.add(String(member.entity.id));
                }
            }
            if (this.moveState?.entity?.id) transformPreviewIds.add(String(this.moveState.entity.id));
            if (this.rotateState?.entity?.id) transformPreviewIds.add(String(this.rotateState.entity.id));
            for (const target of this.freeTransform?.targets || [this.freeTransform?.entity]) {
                if (target?.id) transformPreviewIds.add(String(target.id));
            }
            this._syncPropertiesTransformFields(transformPreviewIds);
        }
        for (const { helper } of this.selection.values()) {
            helper.dragInterior = this.selectionBoxDragInterior;
            helper.update();
        }
        this._updateSelectionGroupHelper();
    }

    _updateSelectionGroupHelper() {
        if (!this.selectionBoxDragInterior || this.selection.size < 2) {
            this._selectionGroupHelper?.removeFromParent();
            this._selectionGroupHelper?.dispose();
            this._selectionGroupHelper = null;
            return;
        }
        const entries = [...this.selection.values()];
        const key = entries.map(({ entity }) => `${entity.id}:${entity.data?.movementLocked === true}`).join('|');
        if (key !== this._selectionGroupKey) {
            this._selectionGroupKey = key;
            this._selectionGroupAnchor = entries.find(({ entity }) => entity.data?.movementLocked !== true
                && this._canLocally('entity:modify', entity.data?.owner, entity.data?.mutationAccess))?.entity;
        }
        // Permission is checked again at pickup; checking it every render frame
        // is expensive and can flood diagnostics in a populated selection.
        const anchor = this._selectionGroupAnchor;
        if (!anchor) {
            this._selectionGroupHelper?.removeFromParent();
            this._selectionGroupHelper?.dispose();
            this._selectionGroupHelper = null;
            return;
        }
        if (!this._selectionGroupHelper) {
            this._selectionGroupHelper = new SelectionBoxHelper(anchor.mesh, this._selectionHighlightNumber(), {
                entityId: anchor.id, dragInterior: true,
                getBounds: box => {
                    box.makeEmpty();
                    for (const { helper } of this.selection.values()) if (helper.visible) box.union(helper.box);
                }
            });
            this.grid.modules.get('core.scene')?.scene?.add(this._selectionGroupHelper);
        }
        this._selectionGroupHelper.userData.selectionEntityId = anchor.id;
        this._selectionGroupHelper.material.color.set(this.selectionHighlightColor);
        this._selectionGroupHelper.update();
    }

    async _loadSelectionAppearance() {
        const revision = this._selectionSettingsRevision;
        try {
            const settings = await this.grid.modules.get('core.storage')?.api?.getUserSettings?.();
            if (this._destroyed || !settings || revision !== this._selectionSettingsRevision) {
                return;
            }
            this._applySelectionAppearance(settings);
        } catch (error) {
            if (this._destroyed) return;
            console.warn('[UI] Could not load selection appearance settings:', error);
        }
    }

    _applySelectionAppearance(settings = {}) {
        if (this._destroyed) return;
        if (Object.hasOwn(settings, 'highlightInteractableObjects')) {
            this.highlightInteractableObjects = settings.highlightInteractableObjects === true;
            if (!this.highlightInteractableObjects) this._clearInteractionHoverHighlight();
        }
        if (Object.hasOwn(settings, 'showControlHints')) {
            this.showControlHints = settings.showControlHints !== false;
            this._syncModeChip();
            this.freeTransform?.hud?.sync?.();
        }
        if (Object.hasOwn(settings, 'selectionBoxDragInterior')) {
            this.selectionBoxDragInterior = settings.selectionBoxDragInterior === true;
            this._selectionGroupKey = null;
        }
        if (Object.prototype.hasOwnProperty.call(settings, SELECTION_DRAG_COLOR_SETTING)) {
            this.selectionDragColor = normalizeSelectionColor(
                settings[SELECTION_DRAG_COLOR_SETTING],
                DEFAULT_SELECTION_DRAG_COLOR
            );
        }
        if (Object.prototype.hasOwnProperty.call(settings, SELECTION_HIGHLIGHT_COLOR_SETTING)) {
            this.selectionHighlightColor = normalizeSelectionColor(
                settings[SELECTION_HIGHLIGHT_COLOR_SETTING],
                DEFAULT_SELECTION_HIGHLIGHT_COLOR
            );
        }

        applySelectionAppearanceCss(globalThis.document?.documentElement, {
            dragColor: this.selectionDragColor,
            highlightColor: this.selectionHighlightColor
        });
        if (this.boxState?.el) this._styleBoxSelectionElement(this.boxState.el);
        for (const { helper } of this.selection.values()) {
            helper.material?.color?.set?.(this.selectionHighlightColor);
            helper.dragInterior = this.selectionBoxDragInterior;
        }
        this._interactionHoverHighlight?.helper.material.color.set(this.selectionHighlightColor);
    }

    _clearInteractionHoverHighlight() {
        this._interactionHoverHighlight?.helper.removeFromParent();
        this._interactionHoverHighlight?.helper.dispose();
        this._interactionHoverHighlight = null;
    }

    _updateInteractionHoverHighlight() {
        const scene = this.grid.modules.get('core.scene');
        if (this._destroyed || !this.highlightInteractableObjects || !scene?.scene
            || ['disabled', 'unloading', 'error'].includes(this.grid.modules.getState?.('core.components'))
            || scene.renderer?.xr?.isPresenting || this.moveState || this.dragState
            || this.rotateState || this.boxState || this.freeTransform || this.entityPick
            || isSpaceInteractionHighlightDisabled(this.grid)) {
            this._clearInteractionHoverHighlight();
            return;
        }
        // Reuse the visible-world picker, including Flatland and free look.
        // Refresh even with a stationary mouse: objects and cameras can move.
        scene.updateHover?.({ force: true });
        const entity = scene.hoveredEntityId
            && this.grid.modules.get('core.entities')?.api?.get?.(scene.hoveredEntityId);
        let visible = !!entity?.mesh;
        for (let object = entity?.mesh; object; object = object.parent) {
            if (object.visible === false) visible = false;
        }
        if (!visible || this.selection.has(entity.id) || !this._getInteraction(entity.id)) {
            this._clearInteractionHoverHighlight();
            return;
        }
        if (this._interactionHoverHighlight?.entity !== entity
            || this._interactionHoverHighlight.helper.object !== entity.mesh
            || this._interactionHoverHighlight.helper.parent !== scene.scene) {
            this._clearInteractionHoverHighlight();
            // No entityId marker: the outline cannot intercept clicks or grabs.
            const helper = new SelectionBoxHelper(entity.mesh, this._selectionHighlightNumber());
            scene.scene.add(helper);
            this._interactionHoverHighlight = { entity, helper };
        }
        this._interactionHoverHighlight.helper.update();
    }

    _styleBoxSelectionElement(element) {
        if (!element?.style) return;
        element.style.border = `1px dashed ${this.selectionDragColor}`;
        element.style.background = selectionColorRgba(
            this.selectionDragColor,
            0.12,
            DEFAULT_SELECTION_DRAG_COLOR
        );
    }

    _selectionHighlightNumber() {
        return selectionColorNumber(
            this.selectionHighlightColor,
            DEFAULT_SELECTION_HIGHLIGHT_COLOR
        );
    }

    // --- Permission helpers ---
    _canLocally(action, targetOwnerId, targetAccess = null, entityType = null) {
        if (getSpaceUserRestriction(this.grid, action, { entityType })) return false;
        const permissions = this.grid.modules.get('core.permissions');
        if (!permissions?.api?.can) return true;

        const layerId = this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.() ?? 0;
        return permissions.api.can(action, { layerId, targetOwnerId, targetAccess, ...(entityType ? { entityType } : {}) });
    }

    _canSelectObjects() {
        return !getSpaceUserRestriction(this.grid, 'entity:select');
    }

    _enforceSelectionPolicy() {
        if (this._canSelectObjects()) return;
        if (this.boxState) this._endBoxSelect();
        if (this.dragState) this._cancelDrag();
        if (this.freeTransform?.selectionDriven) this._endFreeTransform({ cancelActive: true });
        this._clearSelection();
    }

    _attachmentLayerMovePlan(entityIds) {
        const ids = [...new Set((entityIds || []).filter(
            (id) => typeof id === 'string' && id
        ))];
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const entities = this.grid.modules.get('core.entities')?.api;
        if (!ids.length || !spaces?.getEntityLayerId
            || !entities?.get || !entities?.getAll) {
            return null;
        }

        const sourceLayers = new Set(ids.map((id) => spaces.getEntityLayerId(id)));
        if (sourceLayers.size !== 1) return null;
        const [sourceLayerId] = sourceLayers;
        // Runtime IDs below zero are Plaza/network contexts. Their ownership
        // protocol cannot provide an atomic transfer into another layer.
        if (!Number.isSafeInteger(sourceLayerId) || sourceLayerId < 0) return null;

        const byId = new Map(Array.from(entities.getAll() || [])
            .filter((entity) => spaces.getEntityLayerId(entity?.id) === sourceLayerId)
            .map((entity) => [String(entity.id), entity]));
        if (ids.some((id) => !byId.has(id))) return null;

        const neighbors = new Map([...byId.keys()].map((id) => [id, new Set()]));
        for (const [id, entity] of byId) {
            const attachment = getParentAttachmentComponent(entity);
            const parentId = String(
                attachment?.properties?.parentObjectId || ''
            ).trim();
            if (!parentId || parentId === id || !byId.has(parentId)) continue;
            neighbors.get(id).add(parentId);
            neighbors.get(parentId).add(id);
        }

        const expanded = new Set(ids);
        const queue = [...ids];
        while (queue.length) {
            for (const neighbor of neighbors.get(queue.shift()) || []) {
                if (expanded.has(neighbor)) continue;
                expanded.add(neighbor);
                queue.push(neighbor);
            }
        }
        return {
            sourceLayerId,
            entityIds: [...byId.keys()].filter((id) => expanded.has(id))
        };
    }

    _layerMoveGroups(entityIds) {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const plan = this._attachmentLayerMovePlan(entityIds);
        if (!plan || !spaces?.moveEntitiesToLayer) return null;
        const { sourceLayerId } = plan;
        const destinations = (spaces.listLayers?.() || [])
            .filter((layer) =>
                Number.isSafeInteger(layer?.id)
                && layer.id >= 0
                && layer.id !== sourceLayerId
                && layer.loaded === true)
            .map((layer) => ({
                id: layer.id,
                name: layer.name || `Layer ${layer.id}`,
                label: layer.name && layer.name !== `Layer ${layer.id}`
                    ? `${layer.name} · Layer ${layer.id}`
                    : `Layer ${layer.id}`,
                overlay: layer.overlay === true
            }));
        if (!destinations.length) return null;

        return {
            ...plan,
            overlays: destinations.filter((layer) => layer.overlay),
            loaded: destinations.filter((layer) => !layer.overlay)
        };
    }

    _applyEntityLayerMoves(records, reverse = false) {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (!spaces?.getEntityLayerId || !spaces?.moveEntitiesToLayer) {
            throw new Error('Layer movement is unavailable');
        }

        const moves = records.map((record) => ({
            entityId: record.entityId,
            from: reverse ? record.toLayerId : record.fromLayerId,
            to: reverse ? record.fromLayerId : record.toLayerId
        }));
        const fromLayers = new Set(moves.map(({ from }) => from));
        const toLayers = new Set(moves.map(({ to }) => to));
        if (!moves.length || fromLayers.size !== 1 || toLayers.size !== 1
            || moves.some(({ entityId, from }) =>
                spaces.getEntityLayerId(entityId) !== from)
            || spaces.moveEntitiesToLayer(
                moves.map(({ entityId }) => entityId),
                moves[0].to
            ) !== true) {
            throw new Error('A source or destination layer is no longer loaded');
        }
        return true;
    }

    _moveEntitiesToLayer(entityIds, destination) {
        const entities = this.grid.modules.get('core.entities')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (!entities?.get || !spaces?.getEntityLayerId || !destination) return false;

        const plan = this._attachmentLayerMovePlan(entityIds);
        if (!plan) return false;
        const records = [];
        for (const entityId of plan.entityIds) {
            const entity = entities.get(entityId);
            const fromLayerId = spaces.getEntityLayerId(entityId);
            if (!entity
                || !Number.isSafeInteger(fromLayerId)
                || !this._canLocally(
                    'entity:modify',
                    entity.data?.owner,
                    entity.data?.mutationAccess
                )) {
                return false;
            }
            records.push({
                entityId,
                fromLayerId,
                toLayerId: destination.id
            });
        }
        if (!records.length) return false;

        try {
            this._applyEntityLayerMoves(records);
        } catch (error) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                error?.message || 'Could not move objects to that layer',
                3000
            );
            return false;
        }

        this._clearSelection();
        const count = records.length;
        this.history.push({
            label: `move ${count === 1 ? 'object' : `${count} objects`} to ${destination.name}`,
            undo: () => this._applyEntityLayerMoves(records, true),
            redo: () => this._applyEntityLayerMoves(records)
        });
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Moved ${count === 1 ? 'object' : `${count} objects`} to ${destination.name}`,
            2400
        );
        return true;
    }

    _flatlandOrderMenuItems(targets) {
        const inFlatland = () => this.grid.modules.get('core.scene')?.api?.isFlatlandPresentationActive?.();
        if (!inFlatland() || !targets.length) return [];
        const api = this.grid.modules.get('core.entities')?.api;
        if (targets.some(entity => api?.getFlatlandPresentationPolicy?.(entity.type) === 'ground'
            && entity.data.flatlandPresentation !== 'ground')) return [];
        const editable = () => {
            const active = this._activeEntityIds();
            const entities = this.grid.modules.get('core.entities')?.api;
            return targets.every(entity => {
                const root = this._captureFolderChildReference(entity)?.rootId ?? entity.id;
                return active.has(root) && entities?.get?.(entity.id) === entity &&
                    this._canLocally('entity:modify', entity.data.owner, entity.data.mutationAccess);
            });
        };
        const setProperty = (key, value, read, label) => {
            if (!inFlatland() || this.history.busy || this.history.mutating || !editable()) return;
            const changed = targets.filter(entity => read(entity) !== value);
            if (!changed.length) return;
            const before = this._captureAuthoredProperties(changed, [key]);
            for (const entity of changed) {
                this._writeAuthoredProperties(entity, [{key, hasValue:value !== AUTHORED_PROPERTY_DEFAULTS[key], value}]);
            }
            this._pushAuthoredPropertyUndo(label, before);
        };
        const disabled = !editable();
        const menu = (label, key, read, choices) => ({
            label, icon:'grid:layers',
            submenu: choices.map(([value, title, icon]) => {
                const checked = targets.every(entity => read(entity) === value);
                return {label:title, role:'menuitemradio', checked, icon:checked ? 'grid:check' : 'grid:'+icon,
                    disabled, action:()=>setProperty(key, value, read, 'change ' + label)};
            })
        });
        return [
            menu('Flatland order', 'flatlandOrder', e => flatlandOrder(e.data.flatlandOrder),
                [[1,'Keep on Top','arrowUp'], [0,'Automatic','sort'], [-1,'Keep Below','arrowDown']]),
            menu('Flatland presentation', 'flatlandPresentation',
                e => e.data.flatlandPresentation === 'ground' ? 'ground' : 'default',
                [['default','Type default','cube'], ['ground','Ground','viewTop']])
        ];
    }

    _layerMoveMenuItem(entities) {
        const targets = (entities || []).filter(Boolean);
        const groups = this._layerMoveGroups(targets.map((entity) => entity.id));
        if (!groups) return null;

        const entityApi = this.grid.modules.get('core.entities')?.api;
        const moveTargets = groups.entityIds.map((id) => entityApi?.get?.(id));
        const canMove = moveTargets.every((entity) =>
            entity && this._canLocally(
                'entity:modify',
                entity.data?.owner,
                entity.data?.mutationAccess
            ));
        const category = (label, icon, destinations) => ({
            label,
            icon,
            submenu: destinations.map((destination) => ({
                label: destination.label,
                disabled: !canMove,
                action: () => this._moveEntitiesToLayer(
                    targets.map((entity) => entity.id),
                    destination
                )
            }))
        });
        return {
            label: targets.length === 1 ? 'Move to Layer' : `Move ${targets.length} to Layer`,
            icon: 'grid:arrowRight',
            submenu: [
                ...(groups.overlays.length
                    ? [category('Overlays', 'grid:layers', groups.overlays)]
                    : []),
                ...(groups.loaded.length
                    ? [category('Loaded Layers', 'grid:list', groups.loaded)]
                    : [])
            ]
        };
    }

    // --- Generic module-facing world actions ---
    //
    // These methods deliberately stay narrower than the raw entity registry.
    // External modules can inspect and act on the world through the same
    // active-layer, permission, history, persistence, and visitor-authority
    // boundaries as Grid's own object UI without receiving arbitrary entity
    // data or reaching into inactive layer snapshots.
    _activeEntityIds() {
        const ids = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        if (ids instanceof Set) return ids;
        return Array.isArray(ids) ? new Set(ids) : new Set();
    }

    _getActiveEntity(entityId) {
        if (typeof entityId !== 'string' || !entityId) return null;
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity || !this._activeEntityIds().has(entity.id)) return null;
        return entity;
    }

    _worldActionLabel(value, fallback) {
        if (typeof value !== 'string') return fallback;
        return value.trim().slice(0, 80) || fallback;
    }

    inspectEntityProperties(entityId) {
        const entity = this._getActiveEntity(entityId);
        if (!entity) return null;
        const boolean = { type: 'boolean' };
        const schema = Object.fromEntries(['visible', 'movementLocked', 'selectionSurface', 'animate', 'rotate', 'rotateX', 'rotateZ', 'bob']
            .map(key => [key, { ...boolean, default: AUTHORED_PROPERTY_DEFAULTS[key] }]));
        Object.assign(schema, {
            displayLabel: { type: 'string', maxLength: DISPLAY_LABEL_MAX_LENGTH, default: '', separateEdit: true },
            color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
            opacity: { type: 'number', minimum: 0, maximum: 1, default: 1 },
            rotationSpeed: { type: 'number', minimum: 0, maximum: 1440, default: DEFAULT_OBJECT_ROTATION_SPEED }
        });
        if (typeof entity.applyWireframe === 'function') schema.wireframe = { ...boolean, default: false };
        if (entity.nameTag) schema.showNameTag = { ...boolean, default: true };
        if (entity.data?.showModel !== undefined) schema.showModel = { ...boolean, default: true };
        if (entity.type === 'core:file') {
            const mime = resolveMimeType(entity.data?.mimeType, entity.data?.name);
            schema.dblClickAction = { type: 'string', enum: getFileDoubleClickActions(entity), default: getDefaultFileDoubleClickAction(entity) };
            if (entity.isMediaFile?.() || /^(audio|video)\//.test(mime)) {
                schema.volume = { type: 'number', minimum: 0, maximum: 5, default: 1 };
                schema.playbackRate = { type: 'number', minimum: 0.1, maximum: 4, default: 1 };
            }
            if (isGifType(entity.data?.mimeType, entity.data?.name)) schema.animationSpeed = { type: 'number', minimum: 0.1, maximum: 8, default: 1 };
            if (isLoopableAnimationType(entity.data?.mimeType, entity.data?.name)) schema.loopAnimation = { ...boolean, default: false };
            if (mime.startsWith('video/')) schema.autoplay = { ...boolean, default: false };
            if (/^(image|video)\//.test(mime)) schema.showBezel = { ...boolean, default: false };
            if (is3DModelFileEntity(entity) && entity.data?.transient !== true) schema.modelUpAxis = {
                type: 'string', enum: ['legacy', 'auto', 'y-up', 'z-up'], default: 'legacy', separateEdit: true
            };
        }
        const values = {};
        for (const [key, definition] of Object.entries(schema)) {
            let value = entity.data?.[key] ?? definition.default;
            if (key === 'color') {
                const serialized = this._activeEntitySummary(entity)?.appearance?.color;
                value = serialized ? splitSerializedColor(serialized).rgb : undefined;
            }
            if (key === 'opacity' && entity.data?.opacity == null && typeof entity.data?.color === 'string') {
                value = splitSerializedColor(entity.data.color).alpha;
            }
            if (key === 'dblClickAction') value = getFileDoubleClickAction(entity);
            if (key === 'loopAnimation' && entity.animationLoops) value = entity.animationLoops();
            if (typeof value !== definition.type || definition.enum && !definition.enum.includes(value)) value = definition.default;
            // Read only declared scalar values, never arbitrary entity data.
            if ((typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) ||
                typeof value === 'string' && value.length <= (definition.maxLength || 80))) values[key] = value;
        }
        return { entityId: entity.id, canModify: this._canLocally('entity:modify', entity.data?.owner, entity.data?.mutationAccess),
            schema, values };
    }

    setEntityProperties(entityId, patch) {
        const inspected = this.inspectEntityProperties(entityId);
        if (!inspected?.canModify || this.history.busy) return null;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) throw new Error('Choose object properties');
        for (const [key, value] of Object.entries(patch)) {
            const field = inspected.schema[key];
            if (!field || typeof value !== field.type || field.enum && !field.enum.includes(value) ||
                field.type === 'number' && (!Number.isFinite(value) || value < field.minimum || value > field.maximum) ||
                field.maxLength && value.length > field.maxLength ||
                field.pattern && !new RegExp(field.pattern).test(value)) throw new Error(`Invalid or unsupported object property: ${key}`);
        }
        for (const key of Object.keys(patch)) if (inspected.schema[key].separateEdit && Object.keys(patch).length !== 1) {
            throw new Error(`Edit ${key} separately from other properties`);
        }
        const entity = this._getActiveEntity(entityId);
        if ('modelUpAxis' in patch) this._setModelUpAxis(entity, patch.modelUpAxis);
        else if ('displayLabel' in patch) this._setEntityDisplayLabel(entity, patch.displayLabel);
        else {
            const keys = Object.keys(patch);
            const before = this._captureAuthoredProperties([entity], keys);
            this._writeAuthoredProperties(entity, keys.map(key => ({ key, hasValue: true, value: patch[key] })));
            this._pushAuthoredPropertyUndo('edit object properties', before);
            this._refreshAuthoredPropertyInspectors([entity.id], { allTabs: 'visible' in patch });
        }
        return this.inspectEntityProperties(entityId);
    }

    registerWorldUndo(entry, { entityIds = [], space = false, undo = 'modify', redo = 'modify' } = {}) {
        if (!entry || typeof entry.undo !== 'function' || typeof entry.redo !== 'function' ||
            !Array.isArray(entityIds) || entityIds.length > 64 || !entityIds.length && !space || typeof space !== 'boolean' ||
            entityIds.some(id => typeof id !== 'string' || !id || id.length > 160) ||
            !['modify', 'delete', 'spawn'].includes(undo) || !['modify', 'delete', 'spawn'].includes(redo)) return false;
        const modules = this.grid.modules;
        const owner = modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const world = () => JSON.stringify([modules.get('core.spaces')?.api?.getContext?.(), modules.get('core.spaces')?.api?.getActiveLayer?.()]);
        const context = world();
        const ids = [...new Set(entityIds)];
        entry.worldAction = { id: crypto.randomUUID(), entityIds: ids, space,
            allowed: direction => {
                if (this._destroyed || world() !== context || modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey !== owner) return false;
                if (space && !this._canLocally('space:modify')) return false;
                const mode = direction === 'undo' ? undo : redo;
                if (mode === 'spawn') return this._canLocally('entity:spawn') && ids.every(id => !modules.get('core.entities')?.api?.get?.(id));
                return ids.every(id => {
                    const candidate = modules.get('core.entities')?.api?.get?.(id);
                    const entity = this._getActiveEntity(id) || (mode === 'modify' && isOwnAvatar(this.grid, candidate) ? candidate : null);
                    return !!entity && this._canLocally(`entity:${mode}`, entity.data?.owner, entity.data?.mutationAccess);
                });
            } };
        this.history.push(entry);
        return true;
    }

    _pushWorldUndo(entry, options) {
        if (!this.registerWorldUndo(entry, options)) this.history.push(entry);
    }

    inspectWorldHistory() {
        const summarize = (entry, direction) => entry?.worldAction ? {
            entryId: entry.worldAction.id, label: this._worldActionLabel(entry.label, 'world edit'),
            entityIds: [...entry.worldAction.entityIds], space: entry.worldAction.space,
            available: !this.history.busy && !this.history.mutating && entry.worldAction.allowed(direction)
        } : entry ? { available: false, reason: 'This history entry is not exposed to world tools; use native undo/redo' } : null;
        return { busy: this.history.busy === true || this.history.mutating === true,
            undo: summarize(this.history.undoStack.at(-1), 'undo'), redo: summarize(this.history.redoStack.at(-1), 'redo') };
    }

    async applyWorldHistory(action, expectedEntryId, entityIds, space = false) {
        if (!['undo', 'redo'].includes(action)) throw new Error('Choose undo or redo');
        const entry = this.history[`${action}Stack`].at(-1);
        const descriptor = entry?.worldAction;
        if (!descriptor || descriptor.id !== expectedEntryId || descriptor.space !== space || this.history.busy || this.history.mutating || !descriptor.allowed(action) ||
            !Array.isArray(entityIds) || JSON.stringify([...entityIds].sort()) !== JSON.stringify([...descriptor.entityIds].sort())) {
            throw new Error('History or permissions changed; inspect history again');
        }
        if (!await this.history[action]()) throw new Error('Grid could not apply that history entry');
        return this.inspectWorldHistory();
    }

    inspectDuplication(entityIds, { includeChildren = true } = {}) {
        if (!Array.isArray(entityIds) || !entityIds.length || entityIds.length > 32 || new Set(entityIds).size !== entityIds.length ||
            entityIds.some(id => typeof id !== 'string' || !id || id.length > 160) ||
            typeof includeChildren !== 'boolean') throw new Error('Choose 1–32 active objects');
        const targets = new Map(entityIds.map(id => [id, this._getActiveEntity(id)]));
        if ([...targets.values()].some(e => !e)) throw new Error('Choose active objects to duplicate');
        const active = (this.grid.modules.get('core.entities')?.api?.getAll?.() || []).filter(e => this._activeEntityIds().has(e.id));
        {
            let changed = true;
            while (changed) {
                changed = false;
                const instances = new Set([...targets.values()].map(e => e.data?.prefabLink?.instanceId || e.data?.prefabInstance?.instanceId).filter(Boolean));
                const structural = new Set([...targets.values()].flatMap(e => e.data?.prefabInstance?.structural?.addedObjectIds || []));
                for (const entity of active) {
                    const parent = getParentAttachmentComponent(entity)?.properties?.parentObjectId;
                    const instance = entity.data?.prefabLink?.instanceId || entity.data?.prefabInstance?.instanceId;
                    if (!targets.has(entity.id) && (includeChildren && parent && targets.has(parent) ||
                        instance && instances.has(instance) || structural.has(entity.id))) {
                        targets.set(entity.id, entity); changed = true;
                        if (targets.size > 32) return { entityIds: [...targets.keys()].slice(0, 32), total: targets.size, limitExceeded: true, canDuplicate: false };
                    }
                }
            }
        }
        return { entityIds: [...targets.keys()].sort(), total: targets.size,
            canDuplicate: targets.size <= 32 && !this.history.busy && this._canLocally('entity:spawn') && [...targets.values()].every(e =>
                !e.data?.private && !e.data?.generated && !e.data?.aiDevAgent && e.type !== 'core:avatar' &&
                this._canLocally('entity:duplicate', e.data?.owner, e.data?.mutationAccess)) };
    }

    async duplicateEntities(entityIds, { offset = { x: 0.75, y: 0, z: 0.75 }, includeChildren = true, expectedEntityIds } = {}, guard = {}) {
        if (!this._plainFiniteVector(offset) || Object.values(offset).some(v => Math.abs(v) > 10000)) throw new Error('Choose a finite duplication offset');
        const plan = this.inspectDuplication(entityIds, { includeChildren });
        if (!plan.canDuplicate) throw new Error('The full assembly cannot be duplicated');
        if (expectedEntityIds && JSON.stringify([...expectedEntityIds].sort()) !== JSON.stringify(plan.entityIds)) throw new Error('The duplication plan changed; inspect again');
        const targets = new Map(plan.entityIds.map(id => [id, this._getActiveEntity(id)]));
        const copied = await this._duplicateEntities([...targets.values()], offset, { ...guard, atomic: true, maxEntities: 32 });
        this._pushGraphSpawnUndo('duplicate objects', copied);
        return copied.map(e => this._activeEntitySummary(e));
    }

    setEntityPresentation(entityId, patch) {
        if (this.history.busy) return null;
        const entity = this._getActiveEntity(entityId);
        if (!entity || !this._canLocally('entity:modify', entity.data?.owner, entity.data?.mutationAccess)) return null;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid presentation patch');
        const keys = Object.keys(patch);
        if (!keys.length) throw new Error('Choose a presentation property');
        for (const key of keys) {
            const value = patch[key];
            const valid = key === 'flatlandPresentation' ? ['ground', 'default'].includes(value)
                : key === 'color' ? typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
                : key === 'opacity' ? typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
                : key === 'rotationSpeed' ? typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 360
                : ['rotate', 'rotateX', 'rotateZ', 'bob', 'wireframe'].includes(key) && typeof value === 'boolean';
            if (!valid) throw new Error(`Invalid presentation property: ${key}`);
        }
        const before = this._captureAuthoredProperties([entity], keys);
        this._writeAuthoredProperties(entity, keys.map(key => ({
            key, hasValue: key !== 'flatlandPresentation' || patch[key] !== 'default', value: patch[key]
        })));
        this._pushAuthoredPropertyUndo('edit presentation', before);
        this._refreshAuthoredPropertyInspectors([entity.id]);
        return this._activeEntitySummary(entity);
    }

    setEntitiesMovementLocked(entityIds, locked, historyLabel = 'lock movement') {
        if (this.history.busy) return null;
        if (!Array.isArray(entityIds) || !entityIds.length || entityIds.length > 32 ||
            entityIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 160) ||
            new Set(entityIds).size !== entityIds.length || typeof locked !== 'boolean') {
            throw new Error('Choose 1–32 distinct active objects and a boolean movement lock');
        }
        // Preflight every target before writing: a denied or stale ID must not
        // silently leave only part of an assembly locked.
        const targets = entityIds.map(id => this._getActiveEntity(id));
        if (targets.some(entity => !entity?.data || !this._canLocally(
            'entity:modify', entity.data.owner, entity.data.mutationAccess))) return null;
        const changed = targets.filter(entity => (entity.data.movementLocked === true) !== locked);
        if (changed.length) {
            const before = this._captureAuthoredProperties(changed, ['movementLocked']);
            for (const entity of changed) this._writeAuthoredProperties(entity, [
                { key: 'movementLocked', hasValue: true, value: locked }
            ], { reason: 'movement-lock' });
            this._pushAuthoredPropertyUndo(this._worldActionLabel(historyLabel, 'lock movement'), before);
            this._refreshAuthoredPropertyInspectors(changed.map(entity => entity.id));
        }
        return targets.map(entity => this._activeEntitySummary(entity));
    }

    setEntitiesVisibility(entityIds, visible) {
        if (!Array.isArray(entityIds) || !entityIds.length || entityIds.length > 32 ||
            entityIds.some(id => typeof id !== 'string' || !id || id.length > 160) ||
            new Set(entityIds).size !== entityIds.length || typeof visible !== 'boolean') throw new Error('Choose 1–32 objects and boolean visibility');
        const targets = entityIds.map(id => this._getActiveEntity(id));
        if (this.history.busy || targets.some(e => !e || !this._canLocally('entity:modify', e.data?.owner, e.data?.mutationAccess))) return null;
        const changed = targets.filter(e => (e.data?.visible !== false) !== visible);
        if (changed.length) {
            const before = this._captureAuthoredProperties(changed, ['visible']);
            for (const entity of changed) this._writeAuthoredProperties(entity, [{ key: 'visible', hasValue: true, value: visible }]);
            this._pushAuthoredPropertyUndo(visible ? 'show objects' : 'hide objects', before);
            this._refreshAuthoredPropertyInspectors(changed.map(e => e.id), { allTabs: true });
        }
        return targets.map(e => ({ entityId: e.id, visible: e.data?.visible !== false }));
    }

    frameEntities(entityIds) {
        if (!Array.isArray(entityIds) || !entityIds.length || entityIds.length > 64 ||
            new Set(entityIds).size !== entityIds.length) throw new Error('Choose 1–64 distinct active objects');
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?.api?.getRenderCamera?.() || scene?.camera;
        if (scene?.renderer?.xr?.isPresenting || !camera?.isPerspectiveCamera || camera !== scene?.camera) {
            throw new Error('Framing requires the normal perspective navigation camera, outside XR or cinematic control');
        }
        const box = new THREE.Box3();
        for (const id of entityIds) {
            const entity = this._getActiveEntity(id);
            if (!entity?.mesh || entity.mesh.visible === false) throw new Error('Only visible active objects can be framed');
            entity.mesh.updateWorldMatrix?.(true, true);
            box.expandByObject(entity.mesh);
        }
        if (box.isEmpty()) throw new Error('The objects have no visible bounds');
        const center = box.getCenter(new THREE.Vector3());
        const radius = Math.max(0.5, box.getSize(new THREE.Vector3()).length() / 2);
        const vertical = THREE.MathUtils.degToRad(camera.getEffectiveFOV()) / 2;
        const angle = Math.min(vertical, Math.atan(Math.tan(vertical) * camera.aspect));
        const distance = radius / Math.sin(angle) * 1.2;
        const direction = camera.getWorldDirection(new THREE.Vector3());
        const position = center.clone().addScaledVector(direction, -distance);
        if (![...position.toArray(), distance].every(Number.isFinite) || distance > camera.far * 0.8) {
            throw new Error('These objects are too spread out to frame');
        }
        if (!this.teleportTo(position, { lookAt: center })) throw new Error('Camera framing failed');
        return { position: this._plainFiniteVector(position), target: this._plainFiniteVector(center), entityIds };
    }

    _plainFiniteVector(value) {
        const vector = {
            x: value?.x,
            y: value?.y,
            z: value?.z
        };
        return Object.values(vector).every((part) =>
            typeof part === 'number' && Number.isFinite(part)) ? vector : null;
    }

    _activeEntitySummary(entity) {
        if (!entity || (!this._activeEntityIds().has(entity.id) && !isActiveAvatar(entity))) return null;
        const interaction = this._getInteraction(entity.id);
        const interactionLabel = typeof interaction === 'string'
            ? interaction
            : interaction?.label || interaction?.prompt ||
                interaction?.properties?.label || interaction?.properties?.prompt || null;
        const owner = typeof entity.data?.owner === 'string'
            ? entity.data.owner.slice(0, 4096)
            : null;
        const targetAccess = entity.data?.mutationAccess ?? null;
        const bone = getBoneObjectBinding(entity);
        const name = entity.data?.name || entity.data?.title ||
            String(entity.type || 'entity').split(':').pop() || 'entity';
        return {
            id: String(entity.id).slice(0, 512),
            type: String(entity.type || 'unknown').slice(0, 256),
            name: String(name).slice(0, 512),
            position: this._plainFiniteVector(entity.position),
            rotation: this._plainFiniteVector(entity.rotation),
            scale: this._plainFiniteVector(entity.scale),
            bone: bone ? { modelObjectId: bone.modelObjectId.slice(0, 160),
                key: bone.key.slice(0, 512), mode: bone.mode } : null,
            components: (Array.isArray(entity.data?.components) ? entity.data.components : [])
                .filter(c => ['light', 'material-surface'].includes(c?.type)).slice(0, 16).map(c => ({
                    id: String(c.id || '').slice(0, 160), type: c.type, enabled: c.enabled !== false,
                    properties: Object.fromEntries(Object.entries(c.properties || {}).filter(([key, value]) =>
                        ['lightType', 'color', 'intensity', 'distance', 'angle', 'penumbra', 'tint', 'emissive',
                            'emissiveIntensity', 'roughness', 'metalness', 'opacity', 'wireframe',
                            'mode', 'shaderPreset', 'shaderIntensity', 'shaderScale', 'shaderSpeed', 'shaderColorA', 'shaderColorB', 'syncTime',
                            'shaderRotation', 'shaderRelief', 'shaderUsePresetPalette',
                            'overrideBaseColor', 'overrideEmissive', 'overrideRoughness', 'overrideMetalness'].includes(key) &&
                        (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) ||
                            typeof value === 'string' && value.length <= 20)))
                })),
            appearance: {
                ...(entity.data?.flatlandPresentation === 'ground' ? { flatlandPresentation: 'ground' } : {}),
                color: typeof entity.data?.color === 'string' ? entity.data.color.slice(0, 9)
                    : Number.isInteger(entity.data?.color) ? `#${(entity.data.color >>> 0).toString(16).padStart(6, '0').slice(-6)}` : null,
                opacity: typeof entity.data?.opacity === 'number' ? entity.data.opacity : 1,
                wireframe: entity.data?.wireframe === true
            },
            motion: { rotate: entity.data?.rotate === true, rotateX: entity.data?.rotateX === true,
                rotateZ: entity.data?.rotateZ === true, bob: entity.data?.bob === true,
                rotationSpeed: Number.isFinite(entity.data?.rotationSpeed) ? entity.data.rotationSpeed : DEFAULT_OBJECT_ROTATION_SPEED },
            geometry: entity.type === 'core:torus' ? {
                torusRadius: Number.isFinite(entity.data?.torusRadius) ? entity.data.torusRadius : 0.45,
                torusTube: Number.isFinite(entity.data?.torusTube) ? entity.data.torusTube : 0.18
            } : null,
            visible: entity.mesh?.visible !== false && entity.data?.visible !== false,
            movementLocked: entity.data?.movementLocked === true,
            owner,
            canModify: (entity.type !== 'core:avatar' || isOwnAvatar(this.grid, entity)) && this._canLocally('entity:modify', owner, targetAccess),
            canDelete: entity.type !== 'core:avatar' && this._canLocally('entity:delete', owner, targetAccess),
            canInteract: !!interaction,
            interaction: interaction ? {
                label: String(interactionLabel || 'Interact').slice(0, 512),
                activation: interaction.activation === 'single-click' ? 'single-click' : 'double-click'
            } : null
        };
    }

    inspectActiveWorld(options = {}) {
        const entitiesApi = this.grid.modules.get('core.entities')?.api;
        const spacesApi = this.grid.modules.get('core.spaces')?.api;
        const activeIds = this._activeEntityIds();
        const requestedLimit = Number(options?.limit);
        const limit = Number.isSafeInteger(requestedLimit)
            ? Math.max(1, Math.min(500, requestedLimit))
            : 100;
        const active = Array.from(entitiesApi?.getAll?.() || [])
            .filter((entity) => entity?.id && (activeIds.has(entity.id) || isActiveAvatar(entity)))
            .sort((left, right) => String(left.id).localeCompare(String(right.id)));
        // Search only fields already exposed by _activeEntitySummary. Never
        // search arbitrary data: even a match count could reveal private data.
        const query = typeof options?.query === 'string'
            ? options.query.slice(0, 120).trim().toLowerCase() : '';
        const entityId = typeof options?.entityId === 'string' ? options.entityId : null;
        const after = typeof options?.after === 'string' ? options.after : null;
        const matching = active.filter((entity) => {
            if (entityId !== null && entity.id !== entityId) return false;
            const name = entity.data?.name || entity.data?.title ||
                String(entity.type || 'entity').split(':').pop() || 'entity';
            const bone = getBoneObjectBinding(entity);
            return !query || [String(entity.id).slice(0, 512),
                String(entity.type || 'unknown').slice(0, 256), String(name).slice(0, 512),
                bone?.key.slice(0, 512) || '', bone?.modelObjectId.slice(0, 160) || '']
                .some((value) => value.toLowerCase().includes(query));
        });
        const remaining = after === null ? matching
            : matching.filter((entity) => String(entity.id).localeCompare(after) > 0);
        const page = remaining.slice(0, limit)
            .map((entity) => this._activeEntitySummary(entity)).filter(Boolean);
        const rawContext = spacesApi?.getContext?.() || {};
        const context = {
            type: typeof rawContext.type === 'string'
                ? rawContext.type.slice(0, 64)
                : 'unknown',
            owner: typeof rawContext.owner === 'string'
                ? rawContext.owner.slice(0, 4096)
                : null,
            targetLayer: Number.isSafeInteger(rawContext.targetLayer)
                ? rawContext.targetLayer
                : null
        };
        const activeLayer = spacesApi?.getActiveLayer?.();
        return {
            context,
            activeLayer: Number.isSafeInteger(activeLayer) ? activeLayer : null,
            total: active.length,
            matchedTotal: matching.length,
            truncated: remaining.length > limit,
            nextCursor: remaining.length > limit ? page.at(-1)?.id || null : null,
            entities: page
        };
    }

    _normalizeTransformPatch(patch) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null;
        if (Object.keys(patch).some((key) => !['position', 'rotation', 'scale'].includes(key))) {
            return null;
        }
        const normalized = {};
        for (const group of ['position', 'rotation', 'scale']) {
            if (patch[group] === undefined) continue;
            const value = patch[group];
            if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
            const axes = Object.keys(value);
            if (!axes.length || axes.some((axis) => !['x', 'y', 'z'].includes(axis))) return null;
            normalized[group] = {};
            for (const axis of axes) {
                if (typeof value[axis] !== 'number' || !Number.isFinite(value[axis])) return null;
                normalized[group][axis] = value[axis];
            }
        }
        return Object.keys(normalized).length ? normalized : null;
    }

    transformEntity(entityId, patch, historyLabel = 'transform') {
        if (this.history.busy) return null;
        const avatar = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (avatar?.type === 'core:avatar') return this._transformAvatarPosition(avatar, patch, historyLabel);
        const entity = this._getActiveEntity(entityId);
        if (!entity || !this._canLocally(
            'entity:modify', entity.data?.owner, entity.data?.mutationAccess
        )) return null;
        const normalized = this._normalizeTransformPatch(patch);
        if (!normalized) return null;

        const before = this._beginTransformEdit([entity]);
        const next = this._plainTransform(entity);
        for (const [group, axes] of Object.entries(normalized)) {
            for (const [axis, value] of Object.entries(axes)) next[group][axis] = value;
        }
        this._applyPlainTransform(entity, next);
        this._syncPreviewMesh(entity, next);
        const after = this._finishTransformEdit(before);
        this._recordTransformUndo(
            this._worldActionLabel(historyLabel, 'transform'),
            before,
            after
        );
        return this._activeEntitySummary(entity);
    }

    _transformAvatarPosition(entity, patch, label) {
        const normalized = this._normalizeTransformPatch(patch);
        const allowed = () => isOwnAvatar(this.grid, entity)
            && this.grid.modules.get('core.entities')?.api?.get?.(entity.id) === entity
            && this._canLocally('entity:modify', entity.data.owner, entity.data.mutationAccess)
            && allowSpaceTeleport(this.grid, 'general');
        if (!normalized?.position || Object.keys(normalized).length !== 1 || !allowed()
            || this.grid.modules.get('core.scene')?.renderer?.xr?.isPresenting) return null;
        const scene = this.grid.modules.get('core.scene')?.api;
        const before = scene?.getPlayerPose?.()?.position;
        if (!before) return null;
        const next = { ...before, ...normalized.position };
        if (Object.values(next).some(value => Math.abs(value) > 1e6)) return null;
        const apply = position => {
            const current = this.grid.modules.get('core.entities')?.api?.get?.(entity.id);
            if (!isOwnAvatar(this.grid, current) || !this._canLocally('entity:modify', current.data.owner, current.data.mutationAccess)
                || !allowSpaceTeleport(this.grid, 'general')
                || this.grid.modules.get('core.scene')?.renderer?.xr?.isPresenting) return false;
            const api = this.grid.modules.get('core.scene')?.api;
            if (!api?.setPlayerPosition?.(position)) return false;
            current.setPresence?.(api.getPlayerPose(), { immediate: true });
            this.grid.modules.emit('avatar:pose-updated', { entityId: current.id });
            return true;
        };
        if (!apply(next)) return null;
        const after = this.grid.modules.get('core.scene').api.getPlayerPose().position;
        if (JSON.stringify(before) !== JSON.stringify(after)) this._pushWorldUndo({
            label: this._worldActionLabel(label, 'move user'),
            undo: () => { if (!apply(before)) throw new Error('Your player cannot be moved in the current context'); },
            redo: () => { if (!apply(after)) throw new Error('Your player cannot be moved in the current context'); }
        }, { entityIds: [entity.id] });
        return this._activeEntitySummary(entity);
    }

    renameEntity(entityId, name, historyLabel = 'rename') {
        if (this.history.busy) return null;
        const entity = this._getActiveEntity(entityId);
        if (!entity || !this._canLocally(
            'entity:modify', entity.data?.owner, entity.data?.mutationAccess
        ) || typeof name !== 'string') return null;
        if (!this._renameEntity(
            entity,
            name,
            this._worldActionLabel(historyLabel, 'rename')
        )) return this._activeEntitySummary(entity);
        return this._activeEntitySummary(entity);
    }

    removeEntity(entityId, historyLabel = 'delete') {
        if (this.history.busy) return false;
        const entity = this._getActiveEntity(entityId);
        if (!entity) return false;
        return this._deleteEntities(
            [entity],
            this._worldActionLabel(historyLabel, 'delete')
        ) === true;
    }

    // Delete many active-layer objects as one undo step (no confirmation:
    // callers such as `physics lab clear` name exactly what they remove).
    removeEntities(entityIds, historyLabel = 'delete', options = {}) {
        if (this.history.busy || !Array.isArray(entityIds)) return false;
        const ids = [...new Set(entityIds)];
        const list = ids.map((id) => this._getActiveEntity(id)).filter(Boolean);
        if (!list.length) return false;
        const label = this._worldActionLabel(historyLabel, 'delete');
        if (options.preserveBoneAttachments === true) {
            if (list.length !== ids.length) return false;
            return this._removeBoneHelpers(list, label);
        }
        return this._deleteEntities(list, label) === true;
    }

    _assertBoneAttachmentChanges(changes, direction) {
        const expected = direction === 'after' ? 'before' : 'after';
        for (const change of changes) {
            const entity = this._getActiveEntity(change.entityId);
            const record = entity?.data?.components?.find(component => component.id === change.componentId);
            if (!entity || !this._canLocally('entity:modify', entity.data.owner, entity.data.mutationAccess)
                || JSON.stringify(record) !== JSON.stringify(change[expected])) {
                throw new Error('An attached object or its edit permission changed; retry the operation');
            }
            assertBonePoseEditAllowed({ grid: this.grid, component: change[direction] });
        }
    }

    _applyBoneAttachmentChanges(changes, direction) {
        this._assertBoneAttachmentChanges(changes, direction);
        const applied = [], previous = direction === 'after' ? 'before' : 'after';
        const write = (change, side) => {
            const entity = this._getActiveEntity(change.entityId);
            const index = entity?.data?.components?.findIndex(component => component.id === change.componentId);
            if (!entity || index < 0) throw new Error('An attached object is unavailable');
            entity.data.components[index] = JSON.parse(JSON.stringify(change[side]));
            this.grid.modules.get('core.components')?.api?.reconcileObject?.(entity.id);
            if (this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id, { components: true }) === false) {
                throw new Error('Grid could not save the new bone attachment');
            }
            this.grid.modules.emit?.('component:changed', { target: { kind: 'object', id: entity.id } });
        };
        try {
            for (const change of changes) {
                this._assertBoneAttachmentChanges([change], direction);
                applied.push(change);
                write(change, direction);
            }
        } catch (error) {
            for (const change of applied.reverse()) {
                try { write(change, previous); } catch (rollbackError) { console.warn('[WorldInteractions] Bone attachment rollback failed:', rollbackError); }
            }
            throw error;
        }
    }

    _removeBoneHelpers(list, label) {
        if (list.length > 2048 || list.some(entity => entity.type !== 'core:group'
            || !entity.data?.components?.some(component => component.type === 'empty-helper')
            || !entity.data.components.some(component => component.type === 'parent-attachment' && component.properties?.parentBone)
            || !this._canLocally('entity:delete', entity.data.owner, entity.data.mutationAccess))) {
            throw new Error('Choose bone helpers you have permission to remove');
        }
        for (const entity of list) for (const component of entity.data.components) {
            if (component.type === 'parent-attachment') assertBonePoseEditAllowed({ grid: this.grid, component });
        }
        const ids = list.map(entity => entity.id);
        const changes = planBoneHelperRemoval(this.grid.modules.get('core.entities').api, this._activeEntityIds(), ids);
        if (!changes.length) return this._deleteEntities(list, label) === true;
        const snapshots = list.map(entity => this._serializeEntity(entity));
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const context = () => JSON.stringify([this.grid.modules.get('core.spaces')?.api?.getContext?.(),
            this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.()]);
        const initialContext = context();
        const assertCurrent = () => {
            if (this._destroyed || context() !== initialContext
                || this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey !== owner) {
                throw new Error('The active world changed; return to this rig before using Undo');
            }
        };
        const remove = () => {
            assertCurrent();
            for (const snapshot of snapshots) {
                const entity = this._getActiveEntity(snapshot.id);
                if (!entity || !this._canLocally('entity:delete', entity.data.owner, entity.data.mutationAccess)
                    || JSON.stringify(this._serializeEntity(entity)) !== JSON.stringify(snapshot)) {
                    throw new Error('A bone helper or its permission changed; retry the operation');
                }
            }
            this._applyBoneAttachmentChanges(changes, 'after');
            this._removeByIds(ids);
        };
        remove();
        this.history.push({ label,
            undo: async () => {
                assertCurrent();
                this._assertBoneAttachmentChanges(changes, 'before');
                const spawned = await this._respawnGraphSnapshots(snapshots);
                try {
                    assertCurrent();
                    this._applyBoneAttachmentChanges(changes, 'before');
                } catch (error) {
                    for (const entity of spawned) if (this.grid.modules.get('core.entities')?.api?.get?.(entity.id) === entity) {
                        this.grid.modules.get('core.entities').api.remove(entity.id);
                    }
                    throw error;
                }
            },
            redo: remove
        });
        return true;
    }

    paintDrawing(mode, x, y, color) {
        const scene = this.grid.modules.get('core.scene');
        const camera = interactionCamera(scene);
        if (!camera || this._destroyed) return;
        const rect = scene.renderer.domElement.getBoundingClientRect();
        const ray = new THREE.Raycaster();
        setLayerAwareRaycasterFromCamera(ray, new THREE.Vector2(
            (x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2
        ), camera);
        const targets = [];
        scene.scene.traverseVisible(object => {
            if (!object.isMesh || !object.userData.entityId || object.material?.visible === false) return;
            targets.push(object);
            // Unpainted interiors are pickable only by the bucket.
            if (mode !== 'fill' || object.userData.strokeFill) return;
            const fill = object.children.find(child => child.userData.strokeFill);
            if (fill && !fill.visible) {
                fill.updateWorldMatrix(true, false);
                targets.push(fill);
            }
        });
        const hits = ray.intersectObjects(targets, false);
        const sorted = scene._sortFlatlandIntersections?.(hits) || hits;
        // Bucket-only interiors participate in the same order as visible surfaces.
        const hit = sorted[0];
        const id = hit?.object.userData.entityId;
        const entity = this._getActiveEntity(id);
        const componentId = hit?.object.userData.componentId;
        const text = componentId && entity?.data.components?.find(c=>c.id===componentId && c.type==='text-sign');
        if (text) {
            const before = text.properties?.color ?? '#ffffff';
            const {rgb,alpha} = splitSerializedColor(before);
            if (mode === 'eyedropper') return rgb;
            if (mode === 'fill' && rgb !== color && !this.history.busy && !this.history.mutating) {
                this._paintText(id,componentId,before,serializeColor(color,alpha));
            }
            return;
        }
        if (mode === 'eyedropper') {
            if (entity?.type === 'core:stroke') return hit.object.userData.strokeFill
                ? entity.data.strokeFill : entity.data.color ?? '#ffcc00';
            return;
        }
        if (mode !== 'fill' || this.history.busy || this.history.mutating) return;
        if (hit && entity?.type !== 'core:stroke') return;
        const active = this._activeEntityIds();
        const api = this.grid.modules.get('core.entities')?.api;
        const strokes = new Set(targets.filter(mesh => !mesh.userData.strokeFill && mesh.layers.test(ray.layers))
            .map(mesh => api?.get(mesh.userData.entityId))
            .filter(item => item?.type === 'core:stroke' && !item.data.parentDir && active.has(item.id)));
        if ((!hit || !hit.object.visible) && this.pointerTools) {
            const tolerance = camera.isOrthographicCamera
                ? Math.min(0.05, 2*(camera.top-camera.bottom)/(camera.zoom*rect.height)) : 0;
            const region = drawingRegion(strokes, ray.ray, color, entity, tolerance);
            if (region) {
                this.pointerTools.commitDrawing('core:stroke', region, 'fill drawing');
                return;
            }
        }
        if (entity?.type !== 'core:stroke') return;
        const field = hit.object.userData.strokeFill ? 'strokeFill' : 'color';
        const canPaint = item => item?.type === 'core:stroke' && !item.data.parentDir &&
            this._canLocally('entity:modify', item.data.owner, item.data.mutationAccess);
        if (!canPaint(entity) || String(entity.data[field]).toLowerCase() === color.toLowerCase()) return;
        const edits = matchingInk([...strokes].filter(canPaint),entity,field,hit.point);
        const apply = undo => {
            const patches = new Map();
            for (const edit of edits) {
                if (!patches.has(edit.id)) patches.set(edit.id,{});
                patches.get(edit.id)[edit.field] = undo ? edit.before : color;
            }
            const objects = [...patches].map(([key,patch])=>[this._getActiveEntity(key),patch]);
            if (!objects.every(([item])=>canPaint(item))) throw new Error('A drawing is no longer editable');
            for (const [live,patch] of objects) {
                for (const [key,value] of Object.entries(patch)) live.setInkColor(key,value);
                this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(live.id, {propertyOverrides:patch});
            }
        };
        apply(false);
        this.history.push({label:'recolor drawing', undo:()=>apply(true), redo:()=>apply(false)});
    }

    /** The Text / Sign under a screen point, if it is the frontmost surface. */
    textAt(x, y) {
        const scene = this.grid.modules.get('core.scene');
        const camera = interactionCamera(scene);
        if (!camera || this._destroyed) return null;
        const rect = scene.renderer.domElement.getBoundingClientRect();
        const ray = new THREE.Raycaster();
        setLayerAwareRaycasterFromCamera(ray, new THREE.Vector2(
            (x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2
        ), camera);
        const targets = [];
        scene.scene.traverseVisible(object => {
            if (object.isMesh && object.userData.entityId && object.material?.visible !== false) targets.push(object);
        });
        const hits = ray.intersectObjects(targets, false);
        return this._textTarget((scene._sortFlatlandIntersections?.(hits) || hits)[0]?.object);
    }

    _textTarget(object) {
        const entity = this._getActiveEntity(object?.userData?.entityId);
        const component = object?.userData?.componentId && entity?.data.components?.find(item =>
            item.id === object.userData.componentId && item.type === 'text-sign');
        return component ? { entity, component, object } : null;
    }

    /** Open the canvas text editor on existing words. */
    editText({ entity, component, object }) {
        if (!this.pointerTools || this.history.busy || this.history.mutating) return false;
        if (!this._canLocally('entity:modify', entity.data.owner, entity.data.mutationAccess)) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.('You cannot edit this text', 2500);
            return false;
        }
        const text = String(component.properties?.text ?? '');
        return this.pointerTools.openText(object, component.properties, next =>
            this._rewriteText(entity.id, component.id, text, next));
    }

    _rewriteText(id, componentId, previous, text) {
        const target = { kind: 'object', id };
        const components = () => this.grid.modules.get('core.components')?.api;
        const notify = message => this.grid.modules.get('core.ui')?.api?.showNotification?.(message, 2500);
        const entity = this._getActiveEntity(id);
        const properties = entity?.data.components?.find(item => item.id === componentId)?.properties;
        if (!properties || String(properties.text ?? '') !== previous) {
            notify('This text changed while you were editing it');
            return;
        }
        const after = rewrittenTextProperties(properties, text);
        const before = Object.fromEntries(Object.keys(after).map(key => [key, properties[key]]));
        // Canvas text is named after its words; a name chosen by hand stays.
        const renames = entity.data.name === canvasTextName(previous);
        let expectedRevision = components()?.getComponentRevision(target);
        if (!expectedRevision) return;
        const apply = async updates => {
            const live = this._getActiveEntity(id);
            if (!live || !this._canLocally('entity:modify', live.data.owner, live.data.mutationAccess)
                || !await components()?.setComponentProperties(target, componentId, updates, { expectedRevision })) {
                throw new Error('Text is no longer editable');
            }
            expectedRevision = components()?.getComponentRevision(target);
            if (renames) this._applyRename(live, canvasTextName(updates.text));
        };
        this.history.runMutation(async () => {
            await apply(after);
            if (!this._destroyed && this._getActiveEntity(id)) this.history.push({
                label: 'edit text', undo: () => apply(before), redo: () => apply(after)
            });
        }).catch(error => notify(error.message));
    }

    _paintText(id, componentId, before, after) {
        const target = {kind:'object', id};
        const components = () => this.grid.modules.get('core.components')?.api;
        let expectedRevision = components()?.getComponentRevision(target);
        if (!expectedRevision) return;
        const apply = async value => {
            const live = this._getActiveEntity(id);
            if (!live || !this._canLocally('entity:modify',live.data.owner,live.data.mutationAccess) ||
                !await components()?.setComponentProperty(target,componentId,'color',value,{expectedRevision})) {
                throw new Error('Text is no longer editable');
            }
            expectedRevision = components()?.getComponentRevision(target);
        };
        this.history.runMutation(async () => {
            await apply(after);
            if (!this._destroyed && this._getActiveEntity(id)) this.history.push({
                label:'recolor text', undo:()=>apply(before), redo:()=>apply(after)
            });
        }).catch(error=>this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message,2500));
    }

    _applyStrokeShape(id, shape) {
        const entity=this.grid.modules.get('core.entities')?.api?.get?.(id);
        if(entity?.type !== 'core:stroke' || typeof entity.setStrokeData !== 'function') return false;
        const patch=JSON.parse(JSON.stringify({strokePoints:shape.strokePoints,strokeBreaks:shape.strokeBreaks || []}));
        entity.setStrokeData(patch);
        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(id, {propertyOverrides:patch});
        return true;
    }

    applyDrawingEraseEdits(edits) {
        if(this._destroyed || !Array.isArray(edits))return false;
        const removed=[],before=[],after=[];
        for(const edit of edits.slice(0,128)) {
            const entity=this._getActiveEntity(edit.id);
            if(entity?.type !== 'core:stroke' || entity.data?.parentDir)continue;
            const shape={strokePoints:entity.data.strokePoints,strokeBreaks:entity.data.strokeBreaks || []};
            if(JSON.stringify(shape)!==JSON.stringify(edit.before))continue;
            if(!this._canLocally(edit.after ? 'entity:modify' : 'entity:delete',entity.data.owner,entity.data.mutationAccess))continue;
            if(!edit.after)removed.push(this._serializeEntity(entity));
            else if(this._applyStrokeShape(entity.id,edit.after)) {
                before.push({id:entity.id,shape:JSON.parse(JSON.stringify(shape))});
                after.push({id:entity.id,shape:{strokePoints:edit.after.strokePoints,strokeBreaks:edit.after.strokeBreaks || []}});
            }
        }
        if(!removed.length && !before.length)return false;
        const ids=removed.map(record=>record.id);
        this._removeByIds(ids);
        this.history.push({label:'erase drawings',
            undo:async()=>{await this._respawnSnapshots(removed);for(const edit of before)this._applyStrokeShape(edit.id,edit.shape);},
            redo:()=>{this._removeByIds(ids);for(const edit of after)this._applyStrokeShape(edit.id,edit.shape);}
        });
        return true;
    }

    removeFileReferences(hashes, historyLabel = 'forget missing file') {
        const wanted = new Set((Array.isArray(hashes) ? hashes : [])
            .filter((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)));
        if (!wanted.size) return 0;

        const entities = this.grid.modules.get('core.entities');
        const spaces = this.grid.modules.get('core.spaces');
        const active = [...this._activeEntityIds()]
            .map((id) => entities?.api?.get?.(id))
            .filter(Boolean);
        const label = this._worldActionLabel(historyLabel, 'forget missing file');

        const standalone = active.filter((entity) =>
            entity.type === 'core:file'
            && wanted.has(entity.data?.hash)
            && this._canLocally('entity:delete', entity.data?.owner, entity.data?.mutationAccess));
        let removed = standalone.length && this._deleteEntities(standalone, label)
            ? standalone.length
            : 0;

        const pruneChildren = (children) => {
            let count = 0;
            for (let index = children.length - 1; index >= 0; index--) {
                const child = children[index];
                if (child?.isDirectory === true && Array.isArray(child.children)) {
                    count += pruneChildren(child.children);
                } else if (wanted.has(child?.hash)) {
                    children.splice(index, 1);
                    count++;
                }
            }
            return count;
        };
        const before = new Map();
        const after = new Map();
        for (const entity of active) {
            if (entity.type !== 'core:directory' || typeof entity.setChildren !== 'function'
                || !this._canLocally(
                    'entity:modify', entity.data?.owner, entity.data?.mutationAccess
                )) continue;
            const source = Array.isArray(entity.children)
                ? entity.children
                : (Array.isArray(entity.data?.children) ? entity.data.children : []);
            const previous = JSON.parse(JSON.stringify(source));
            const next = JSON.parse(JSON.stringify(source));
            const count = pruneChildren(next);
            if (!count) continue;
            before.set(entity.id, previous);
            after.set(entity.id, next);
            removed += count;
        }
        const applyDirectories = (states) => {
            for (const [id, children] of states) {
                const entity = this._getActiveEntity(id);
                if (!entity || typeof entity.setChildren !== 'function') continue;
                entity.setChildren(JSON.parse(JSON.stringify(children)));
                entity._commitRoot?.();
                spaces?.api?.commitEntityTransform?.(entity.id);
            }
        };
        if (after.size) {
            applyDirectories(after);
            this.history.push({
                label,
                undo: () => applyDirectories(before),
                redo: () => applyDirectories(after)
            });
        }
        return removed;
    }

    interactEntity(entityId, source = 'module', { waitForCompletion = false } = {}) {
        if (this.history.busy) return false;
        const entity = this._getActiveEntity(entityId);
        if (!entity || !this._getInteraction(entity.id)) return false;
        const safeSource = typeof source === 'string'
            ? source.trim().slice(0, 80) || 'module'
            : 'module';
        return this._dispatchObjectInteraction(entity.id, safeSource, { waitForCompletion });
    }

    _editGestureActive() {
        return !!(this.moveState || this.dragState || this.rotateState || this.boxState || this._gizmoUndoBefore);
    }

    // Undo and redo for on-screen buttons, which a second finger can press
    // while the first still holds an edit that owns its own undo entry.
    _stepHistory(direction) {
        if (this._editGestureActive()) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Finish the current edit before you ${direction}.`, 3000);
            return false;
        }
        return this.history[direction]();
    }

    // --- Global shortcuts ---
    _onDeleteSelection(event) {
        if (this._editGestureActive()) return;
        const targets = [...this.selection.values()].map(({ entity }) => entity);
        if (!targets.length) return;

        event?.preventDefault?.();
        void this._confirmAndDeleteEntities(targets);
    }

    _onGlobalKeyDown(event) {
        // Selection owns the first Escape. Gesture handlers keep their own
        // cancellation path, and focused controls keep their native Escape.
        if (event.key === 'Escape' && !keyboardEventTargetsInteractiveUI(event)
            && !this.moveState && !this.dragState && !this.rotateState
            && !this.boxState && !this.freeTransform && !this.entityPick
            && (this.selection.size > 0 || event.repeat)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            this._clearSelection();
            return;
        }
        if (!(event.ctrlKey || event.metaKey)) return;
        // Not while mid-gesture — the gesture owns its own undo entry.
        if (this._editGestureActive()) return;

        const key = event.key.toLowerCase();
        // Undo and redo are the history's wherever the user is in Grid: the
        // Component Editor, the properties pane and every other panel push onto
        // this same stack, so requiring a click back to the canvas first would
        // make those entries unreachable. Only a text caret or a browser guest
        // keeps the chord, because both answer it with an undo of their own.
        if (key === 'z' || key === 'y') {
            if (keyboardEventOwnsNativeUndo(event)) return;
            event.preventDefault();
            if (key === 'z' && !event.shiftKey) this.history.undo();
            else this.history.redo();
            return;
        }

        if (keyboardEventTargetsInteractiveUI(event)) return;
        if (key === 'd') {
            event.preventDefault();
            this._duplicateSelection();
        }
    }

    // --- Undo helpers ---
    _plainTransform(entity) {
        return {
            position: { x: entity.position.x, y: entity.position.y, z: entity.position.z },
            rotation: { x: entity.rotation.x, y: entity.rotation.y, z: entity.rotation.z },
            scale: { x: entity.scale.x, y: entity.scale.y, z: entity.scale.z }
        };
    }

    _transformFromMatrix(matrix) {
        const position = new THREE.Vector3();
        const quaternion = new THREE.Quaternion();
        const scale = new THREE.Vector3();
        matrix.decompose(position, quaternion, scale);
        const rotation = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ');
        return {
            position: { x: position.x, y: position.y, z: position.z },
            rotation: { x: rotation.x, y: rotation.y, z: rotation.z },
            scale: { x: scale.x, y: scale.y, z: scale.z }
        };
    }

    _matrixFromTransform(transform) {
        return new THREE.Matrix4().compose(
            new THREE.Vector3(
                transform.position.x,
                transform.position.y,
                transform.position.z
            ),
            new THREE.Quaternion().setFromEuler(new THREE.Euler(
                transform.rotation.x,
                transform.rotation.y,
                transform.rotation.z,
                'XYZ'
            )),
            new THREE.Vector3(
                transform.scale.x,
                transform.scale.y,
                transform.scale.z
            )
        );
    }

    _applyPlainTransform(entity, transform) {
        entity.position.set(transform.position.x, transform.position.y, transform.position.z);
        entity.rotation.set(transform.rotation.x, transform.rotation.y, transform.rotation.z);
        entity.scale.set(transform.scale.x, transform.scale.y, transform.scale.z);
        this._syncPropertiesTransformFields([entity.id]);
    }

    _transformsMatch(first, second, epsilon = 1e-9) {
        return ['position', 'rotation', 'scale'].every((group) =>
            ['x', 'y', 'z'].every((axis) =>
                Math.abs(Number(first?.[group]?.[axis]) - Number(second?.[group]?.[axis])) <= epsilon));
    }

    _visibleTransform(entity) {
        if (entity?._suspendParentAttachment === true) return this._plainTransform(entity);
        const attachment = getParentAttachmentComponent(entity);
        if (!attachment) return this._plainTransform(entity);
        const entitiesApi = this.grid.modules.get('core.entities')?.api;
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const resolved = resolveAttachmentWorldMatrix(entity, entitiesApi, { activeIds });
        return resolved.error ? this._plainTransform(entity) : this._transformFromMatrix(resolved.matrix);
    }

    _snapshotTransforms(targets) {
        return targets.map((entity) => {
            const visible = this._visibleTransform(entity);
            let attachment = getParentAttachmentComponent(entity);
            if (attachment && entity._suspendParentAttachment !== true) {
                const entitiesApi = this.grid.modules.get('core.entities')?.api;
                const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
                if (resolveAttachmentWorldMatrix(entity, entitiesApi, { activeIds }).error) {
                    // A broken attachment already renders its authored
                    // fallback. Keep that fallback editable so a missing
                    // parent does not disable every ordinary transform tool.
                    attachment = null;
                }
            }
            const editState = entity._parentAttachmentTransformEdit;
            const authored = editState?.authored || this._plainTransform(entity);
            return {
                id: entity.id,
                ...visible,
                authored: JSON.parse(JSON.stringify(authored)),
                attachment: attachment ? {
                    id: attachment.id,
                    properties: JSON.parse(JSON.stringify(attachment.properties || {}))
                } : null
            };
        });
    }

    _syncPreviewMesh(entity, transform) {
        if (!entity?.mesh) return;
        // Parent / Attachment can leave the mesh on a manually written matrix to
        // render shear. An editor preview owns the pose as ordinary TRS again.
        if (typeof entity.mesh.matrixAutoUpdate === 'boolean') {
            entity.mesh.matrixAutoUpdate = true;
        }
        entity.mesh.position?.set?.(
            transform.position.x,
            transform.position.y,
            transform.position.z
        );
        entity.mesh.rotation?.set?.(
            transform.rotation.x,
            transform.rotation.y,
            transform.rotation.z
        );
        entity.mesh.scale?.set?.(
            transform.scale.x,
            transform.scale.y,
            transform.scale.z
        );
        entity.mesh.updateMatrix?.();
        entity.mesh.updateMatrixWorld?.(true);
        entity.nameTag?.update?.(entity);
    }

    _beginTransformEdit(targets, { live = false } = {}) {
        for (const object of targets) {
            const component = getParentAttachmentComponent(object);
            if (drivesModelBone(component?.properties)) assertBonePoseEditAllowed({ grid: this.grid, component });
        }
        const before = this._snapshotTransforms(targets);
        const entities = this.grid.modules.get('core.entities');
        for (const snapshot of before) {
            const entity = entities?.api?.get?.(snapshot.id)
                || targets.find((candidate) => candidate.id === snapshot.id);
            if (!entity) continue;
            entity._userTransformEdit = true;
            if (!snapshot.attachment) continue;
            if (!entity._parentAttachmentTransformEdit) {
                entity._parentAttachmentTransformEdit = {
                    authored: JSON.parse(JSON.stringify(snapshot.authored))
                };
            }
            entity._suspendParentAttachment = true;
            this._applyPlainTransform(entity, snapshot);
            this._syncPreviewMesh(entity, snapshot);
        }
        const preview = live && this.grid.modules.get('core.spaces')?.api?.beginTransformPreview?.(before.map(record=>record.id));
        if (preview) {
            this._transformPreviews ??= new WeakMap();
            this._transformPreviews.set(before,preview);
        }
        return before;
    }

    _previewTransformEdit(before) {
        const token=this._transformPreviews?.get(before);
        if (token) this.grid.modules.get('core.spaces')?.api?.updateTransformPreview?.(token);
    }

    _endTransformPreview(before) {
        const token=this._transformPreviews?.get(before);
        if (token) this.grid.modules.get('core.spaces')?.api?.endTransformPreview?.(token);
        this._transformPreviews?.delete(before);
    }

    _releaseTransformEdit(entity) {
        if (entity) delete entity._userTransformEdit;
        const state = entity?._parentAttachmentTransformEdit;
        if (!state) return;
        this._applyPlainTransform(entity, state.authored);
        delete entity._parentAttachmentTransformEdit;
        delete entity._suspendParentAttachment;

        const visible = this._visibleTransform(entity);
        this._syncPreviewMesh(entity, visible);
        this._syncPropertiesTransformFields([entity.id]);
    }

    _commitTransformSnapshots(snapshots) {
        const entities = this.grid.modules.get('core.entities');
        const spaces = this.grid.modules.get('core.spaces');
        for (const snapshot of snapshots) {
            if (!entities?.api?.get?.(snapshot.id)) continue;
            spaces?.api?.commitEntityTransform?.(
                snapshot.id,
                snapshot.attachment ? { components: true } : undefined
            );
        }
    }

    _finishTransformEdit(before, { keepSuspended = false, commit = true } = {}) {
        const entities = this.grid.modules.get('core.entities');
        const components = this.grid.modules.get('core.components')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const activeIds = spaces?.getActiveEntityIds?.();
        const live = before.map((snapshot) => ({
            before: snapshot,
            entity: entities?.api?.get?.(snapshot.id)
        })).filter((entry) => entry.entity);

        const desiredById = new Map(live.map(({ entity }) => [
            String(entity.id),
            this._matrixFromTransform(this._plainTransform(entity))
        ]));
        const changedWorldIds = new Set(live
            .filter(({ before: snapshot, entity }) =>
                !this._transformsMatch(this._plainTransform(entity), snapshot))
            .map(({ entity }) => String(entity.id)));

        for (const { before: snapshot, entity } of live) {
            const attachment = getParentAttachmentComponent(entity);
            if (!snapshot.attachment || !attachment || attachment.id !== snapshot.attachment.id) continue;
            try {
                if (drivesModelBone(attachment.properties)) assertBonePoseEditAllowed({ grid: this.grid, component: attachment });
            } catch (error) {
                this._cancelTransformEdit(before);
                this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message, 3000);
                return before;
            }
            if (!changedWorldIds.has(String(entity.id))) continue;
            const result = attachmentPropertiesForWorldMatrix(
                entity,
                desiredById.get(String(entity.id)),
                entities?.api,
                { activeIds, worldMatrixOverrides: desiredById }
            );
            if (result.error) {
                this._cancelTransformEdit(before);
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    result.error,
                    2400
                );
                return before;
            }
            attachment.properties = result.properties;
        }

        const after = live.map(({ before: snapshot, entity }) => {
            const desired = changedWorldIds.has(String(entity.id))
                ? this._transformFromMatrix(desiredById.get(String(entity.id)))
                : {
                    position: { ...snapshot.position },
                    rotation: { ...snapshot.rotation },
                    scale: { ...snapshot.scale }
                };
            const attachment = getParentAttachmentComponent(entity);
            return {
                id: entity.id,
                ...desired,
                authored: snapshot.attachment
                    ? JSON.parse(JSON.stringify(snapshot.authored))
                    : JSON.parse(JSON.stringify(desired)),
                attachment: snapshot.attachment && attachment
                    ? {
                        id: attachment.id,
                        properties: JSON.parse(JSON.stringify(attachment.properties || {}))
                    }
                    : null
            };
        });

        const changed = after.filter((snapshot, index) =>
            JSON.stringify(snapshot) !== JSON.stringify(live[index].before));

        for (const { before: snapshot, entity } of live) {
            if (snapshot.attachment) {
                components?.reconcileObject?.(entity.id);
            }
            if (!keepSuspended) this._releaseTransformEdit(entity);
        }
        this._syncPropertiesTransformFields(live.map(({ entity }) => entity.id));
        if (commit) {
            this._commitTransformSnapshots(changed);
            if (!keepSuspended) this._endTransformPreview(before);
        }
        return after;
    }

    _applyTransformSnapshots(snapshots, { commit = true } = {}) {
        const entities = this.grid.modules.get('core.entities');
        const components = this.grid.modules.get('core.components')?.api;
        // History must recheck the model as well as the control. Cancellation
        // still restores its local preview even if permission was revoked.
        if (commit) for (const snap of snapshots) {
            if (drivesModelBone(snap.attachment?.properties)) {
                assertBonePoseEditAllowed({ grid: this.grid, component: { properties: snap.attachment.properties } });
            }
        }
        for (const snap of snapshots) {
            const entity = entities?.api?.get?.(snap.id);
            if (!entity) continue;
            const attachment = getParentAttachmentComponent(entity);
            if (snap.attachment && attachment?.id === snap.attachment.id) {
                attachment.properties = JSON.parse(JSON.stringify(snap.attachment.properties || {}));
                this._applyPlainTransform(entity, snap.authored || snap);
                components?.reconcileObject?.(entity.id);
            } else {
                this._applyPlainTransform(entity, snap);
            }
            delete entity._userTransformEdit;
            delete entity._parentAttachmentTransformEdit;
            delete entity._suspendParentAttachment;
            this._syncPreviewMesh(entity, snap);
            this._syncPropertiesTransformFields([entity.id]);
        }
        if (commit) this._commitTransformSnapshots(snapshots);
    }

    _cancelTransformEdit(before) {
        this._applyTransformSnapshots(before, { commit: false });
        this._endTransformPreview(before);
    }

    _recordTransformUndo(label, before, after) {
        if (JSON.stringify(before) === JSON.stringify(after)) return false;
        this._pushWorldUndo({
            label,
            undo: () => this._applyTransformSnapshots(before),
            redo: () => this._applyTransformSnapshots(after)
        }, { entityIds: before.map(s => s.id) });
        return true;
    }

    // Push a transform undo entry: `before` from _snapshotTransforms taken
    // ahead of the edit; `after` is read from the entities now. No-ops
    // (nothing actually changed) are dropped.
    _pushTransformUndo(label, before, options = {}) {
        const after = this._finishTransformEdit(before, options);
        return this._recordTransformUndo(label, before, after);
    }

    // Serialize an entity so it can be respawned by undo (mirrors the
    // layer persistence format: transform folded into data).
    _serializeEntity(entity) {
        const data = JSON.parse(JSON.stringify(entity.data || {}));
        data.id = entity.id;
        data.position = { x: entity.position.x, y: entity.position.y, z: entity.position.z };
        data.rotation = { x: entity.rotation.x, y: entity.rotation.y, z: entity.rotation.z };
        data.scale = { x: entity.scale.x, y: entity.scale.y, z: entity.scale.z };

        const snapshot = { id: entity.id, type: entity.type, data };
        // Directory children metadata lives on the instance, not in data —
        // carry it so a respawned folder can still be expanded.
        if (Array.isArray(entity.children) && entity.children.length) {
            snapshot.children = JSON.parse(JSON.stringify(entity.children));
        }
        return snapshot;
    }

    async _respawnSnapshots(snapshots) {
        const entities = this.grid.modules.get('core.entities');
        const spaces = this.grid.modules.get('core.spaces');
        for (const snap of snapshots) {
            // The entity may already be back — e.g. an optimistic delete the
            // layer owner rejected and rolled back. Spawning over the same
            // id would overwrite the registry entry and orphan the existing
            // mesh in the scene.
            if (entities?.api?.get?.(snap.id)) continue;

            const entity = await entities?.api?.spawn?.(
                snap.type,
                JSON.parse(JSON.stringify(snap.data)),
                {
                    allowUnavailableType: true,
                    preserveSerializedData: true,
                    requiredId: snap.id
                }
            );
            if (!entity) continue;
            if (snap.children && typeof entity.setChildren === 'function') {
                entity.setChildren(JSON.parse(JSON.stringify(snap.children)));
            }
            spaces?.api?.commitEntityTransform?.(entity.id);
        }
    }

    async _respawnGraphSnapshots(snapshots) {
        const entities = this.grid.modules.get('core.entities');
        const components = this.grid.modules.get('core.components');
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const context = () => JSON.stringify([this.grid.modules.get('core.spaces')?.api?.getContext?.(),
            this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.()]);
        const initialContext = context();
        const assertCurrent = () => {
            if (this._destroyed || context() !== initialContext || !this._canLocally('entity:spawn') ||
                this.grid.modules.get('core.entities') !== entities || this.grid.modules.get('core.components') !== components ||
                this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey !== owner) {
                throw new Error('World or permissions changed during history restoration');
            }
        };
        assertCurrent();
        if (snapshots.some((snapshot) => entities?.api?.get?.(snapshot.id))) {
            throw new Error('Cannot restore the Prefab because one of its object IDs is already in use');
        }
        const spawned = [];
        try {
            for (const snapshot of snapshots) {
                assertCurrent();
                const entity = await entities?.api?.spawn?.(
                    snapshot.type,
                    JSON.parse(JSON.stringify(snapshot.data)),
                    {
                        allowUnavailableType: true,
                        preserveSerializedData: true,
                        requiredId: snapshot.id,
                        deferComponentRuntime: true,
                        userInitiated: true
                    }
                );
                if (!entity) throw new Error(`Could not restore '${snapshot.type}'`);
                spawned.push(entity);
                assertCurrent();
                if (snapshot.children && typeof entity.setChildren === 'function') {
                    entity.setChildren(JSON.parse(JSON.stringify(snapshot.children)));
                }
            }
            for (const entity of spawned) {
                if (entity.isUnavailableType) continue;
                delete entity._deferComponentRuntime;
                components?.api?.attachObject?.(entity);
            }
        } catch (error) {
            for (const entity of [...spawned].reverse()) {
                delete entity._deferComponentRuntime;
                entities?.api?.remove?.(entity.id, { reason: 'prefab-redo-rollback' });
            }
            throw error;
        }
        return spawned;
    }

    _removeByIds(ids) {
        const entities = this.grid.modules.get('core.entities');
        for (const id of ids) entities?.api?.remove?.(id);
    }

    // Record a "these entities were created" entry (clone, duplicate, paste).
    _pushSpawnUndo(label, spawned) {
        const snapshots = spawned.map((e) => this._serializeEntity(e));
        const ids = snapshots.map((s) => s.id);
        this._pushWorldUndo({
            label,
            undo: () => this._removeByIds(ids),
            redo: () => this._respawnGraphSnapshots(snapshots)
        }, { entityIds: ids, undo: 'delete', redo: 'spawn' });
    }

    _pushGraphSpawnUndo(label, spawned) {
        const snapshots = spawned.map((entity) => this._serializeEntity(entity));
        const ids = snapshots.map((snapshot) => snapshot.id);
        this._pushWorldUndo({
            label,
            undo: () => this._removeByIds(ids),
            redo: () => this._respawnGraphSnapshots(snapshots)
        }, { entityIds: ids, undo: 'delete', redo: 'spawn' });
    }

    // Delete entities (permission-checked) with an undo entry.
    async _confirmAndDeleteEntities(list, label = 'delete') {
        if (this._deleteConfirmationPending) return false;
        const allowed = list.filter((entity) => entity && this._canLocally(
            'entity:delete',
            entity.data?.owner,
            entity.data?.mutationAccess
        ));
        if (!allowed.length) return false;
        const activeLayer = this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.();

        try {
            this._deleteConfirmationPending = true;
            let settings = {};
            try {
                settings = await this.grid.modules.get('core.storage')?.api?.getUserSettings?.() || {};
            } catch (error) {
                console.warn('[UI] Could not load object deletion preferences:', error);
            }

            if (this._destroyed) return false;

            if (shouldConfirmObjectDelete(settings, allowed.length)) {
                const description = allowed.length === 1
                    ? 'this object'
                    : `these ${allowed.length} objects`;
                const objects = allowed.map((entity) => {
                    const name = entity.data?.name || entity.data?.title || entity.type || 'Object';
                    return `• ${name} (${entity.type || 'object'} · ${entity.id})`;
                });
                const skipped = list.length - allowed.length;
                const confirmed = await this.grid.modules.get('core.ui')?.api?.confirm?.({
                    title: allowed.length === 1 ? 'Delete object?' : `Delete ${allowed.length} objects?`,
                    message: [`Are you sure you want to delete ${description}?`, '', ...objects, '',
                        'This removes these objects from the world. You can undo this action.',
                        'Original files outside Grid are not deleted.',
                        ...(skipped ? [`${skipped} selected object(s) cannot be deleted with your current permissions and will stay.`] : [])
                    ].join('\n'),
                    blocks: [
                        { type: 'paragraph', text: `Are you sure you want to delete ${description}?` },
                        ...allowed.map((entity) => ({
                            type: 'code',
                            label: entity.data?.name || entity.data?.title || entity.type || 'Object',
                            text: entity.data?.name || entity.data?.title
                                ? `${entity.type || 'object'}\n${entity.id}` : String(entity.id)
                        })),
                        { type: 'paragraph', text: 'This removes these objects from the world. You can undo this action.\nOriginal files outside Grid are not deleted.' },
                        ...(skipped ? [{ type: 'paragraph', text: `${skipped} selected object(s) cannot be deleted with your current permissions and will stay.` }] : [])
                    ],
                    confirmLabel: allowed.length === 1 ? 'Delete object' : `Delete ${allowed.length} objects`,
                    signal: this._confirmationLifetime?.signal
                });
                if (!confirmed) return false;
            }

            if (this._destroyed) return false;
            const entities = this.grid.modules.get('core.entities')?.api;
            if (activeLayer !== this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.() ||
                allowed.some((entity) => entities?.get?.(entity.id) !== entity ||
                    !this._canLocally('entity:delete', entity.data?.owner, entity.data?.mutationAccess))) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    'The objects or permissions changed. Review the deletion again.', 4000);
                return false;
            }
            const deleted = this._deleteEntities(allowed, label);
            if (deleted) this._offerDeleteUndo(allowed.length);
            return deleted;
        } finally {
            this._deleteConfirmationPending = false;
        }
    }

    // A keyboard has Ctrl/Cmd+Z; touch gets the same undo on the notice.
    _offerDeleteUndo(count) {
        if (!this._usesTouch()) return;
        const entry = this.history.undoStack.at(-1);
        const ui = () => this.grid.modules.get('core.ui')?.api;
        ui()?.showNotification?.(count === 1 ? 'Deleted object' : `Deleted ${count} objects`, 8000, {
            label: 'Undo',
            onClick: () => {
                if (this._destroyed) return;
                // The notice can outlive its place at the top of the history,
                // and undoing something else would be a surprise.
                if (this.history.undoStack.at(-1) === entry) void this._stepHistory('undo');
                else ui()?.showNotification?.(
                    'Something else changed since. Long-press empty ground to undo step by step.', 4000);
            }
        });
    }

    _usesTouch() {
        return this.grid.modules.get('core.input')?.api?.getTouchControls?.()?.active === true;
    }

    _deleteEntities(list, label = 'delete') {
        const allowed = list.filter((e) => this._canLocally(
            'entity:delete', e.data?.owner, e.data?.mutationAccess));
        if (!allowed.length) return false;

        // Expanded folders cascade-despawn their transient child entities
        // on destroy, which the undo snapshot wouldn't cover. Collapse them
        // first so the delete (and its undo) handles the folder alone, in a
        // consistent collapsed state.
        const entities = this.grid.modules.get('core.entities');
        for (const entity of allowed) {
            if (entity.expanded && typeof entity.toggleExpanded === 'function') {
                entity.toggleExpanded();
            }
        }

        // Collapsing may have despawned entities that were also selected
        // (a folder's children) — snapshot only what still exists.
        const remaining = allowed.filter((e) => entities?.api?.get?.(e.id));
        if (!remaining.length) return false;

        // Deleting an expanded folder's child means removing it from the
        // folder's metadata; the entity itself is just a transient view.
        const inFolder = remaining.filter((e) => e.data?.parentDir);
        const standalone = remaining.filter((e) => !e.data?.parentDir);

        const folderRemovals = [];
        for (const child of inFolder) {
            const parent = entities?.api?.get?.(child.data.parentDir);
            const removed = parent?.removeChild?.(child.data.childId);
            // removeChild refreshes the expanded view, despawning the
            // entity; guard in case it's still around (orphaned parent).
            if (entities?.api?.get?.(child.id)) entities.api.remove(child.id);
            if (removed && parent) {
                folderRemovals.push({ parentId: parent.id, meta: removed.meta, index: removed.index });
                parent._commitRoot?.();
            }
        }

        const snapshots = standalone.map((e) => this._serializeEntity(e));
        const ids = snapshots.map((s) => s.id);
        this._removeByIds(ids);

        if (!snapshots.length && !folderRemovals.length) return false;
        const applyFolderRemovals = (restore) => {
            for (const { parentId, meta, index } of folderRemovals) {
                const parent = entities?.api?.get?.(parentId);
                if (!parent) continue;
                if (restore) parent.addChild?.(meta, index);
                else parent.removeChild?.(meta.cid);
                parent._commitRoot?.();
            }
        };
        const deletionEntry = {
            label,
            undo: async () => {
                if (folderRemovals.length) await this._respawnSnapshots(snapshots);
                else await this._respawnGraphSnapshots(snapshots);
                applyFolderRemovals(true);
            },
            redo: () => {
                this._removeByIds(ids);
                applyFolderRemovals(false);
            }
        };
        if (folderRemovals.length) this.history.push(deletionEntry);
        else this._pushWorldUndo(deletionEntry, { entityIds: ids, undo: 'spawn', redo: 'delete' });
        return true;
    }

    // --- Duplicate (Ctrl+D on the selection, or via Alt+drag) ---
    _remapDirectComponentObjectIds(components, entityIdMap) {
        if (!Array.isArray(components) || !(entityIdMap instanceof Map)) return false;
        let changed = false;
        for (const component of components) {
            if (!component?.properties) continue;
            const keys = component.type === 'parent-attachment'
                ? ['parentObjectId', 'boneModelObjectId', 'ikPoleObjectId']
                : component.type === 'portal-spawn' ? ['targetObjectId'] : [];
            for (const key of keys) {
                const objectId = String(component.properties[key] || '').trim();
                if (!objectId || objectId === 'self' || !entityIdMap.has(objectId)) continue;
                component.properties[key] = entityIdMap.get(objectId);
                changed = true;
            }
        }
        return changed;
    }

    _cloneData(entity, offset = { x: 0, y: 0, z: 0 }, entityIdMap = null) {
        const data = JSON.parse(JSON.stringify(entity.data || {}));
        delete data.id;
        delete data.owner; // duplicate belongs to whoever made it
        // Copies of expanded-folder children are standalone objects, not
        // views of the folder's contents.
        delete data.transient;
        delete data.parentDir;
        delete data.childId;
        if (Array.isArray(data.components)) {
            // A duplicate is a new object: component IDs and trigger action
            // IDs must be new as well, while references between components in
            // the copied collection must continue to point at one another.
            data.components = this.grid.modules.get('core.components')?.api
                ?.cloneComponents?.(data.components) || data.components;
            this._remapDirectComponentObjectIds(data.components, entityIdMap);
        }
        if (entity.type === 'core:window' && data.private !== true) {
            const duplicatedParams = this.windowManager?.duplicateWindowParams?.(
                data.kind,
                data.params,
                { entity }
            );
            // A kind may refuse duplication when it cannot safely mint an
            // independent resource. Never fall back to the source params in
            // that case: aliasing a live session is the unsafe outcome.
            if (duplicatedParams === null) return null;
            if (duplicatedParams !== undefined) data.params = duplicatedParams;
        }
        data.position = {
            x: entity.position.x + offset.x,
            y: entity.position.y + offset.y,
            z: entity.position.z + offset.z
        };
        data.rotation = { x: entity.rotation.x, y: entity.rotation.y, z: entity.rotation.z };
        data.scale = { x: entity.scale.x, y: entity.scale.y, z: entity.scale.z };
        return data;
    }

    async _duplicateEntities(targets, offset, { autoPlace = false, onCopy = null, atomic = false, maxEntities = Infinity, isCurrent = () => true, signal = null } = {}) {
        const entities = this.grid.modules.get('core.entities');
        const spaces = this.grid.modules.get('core.spaces');
        const components = this.grid.modules.get('core.components');
        // A linked Prefab is one source-mapped graph. Duplicating any member
        // duplicates the complete active instance (plus recorded structural
        // additions) so the copy can receive a fresh instance ID and a
        // self-contained node map instead of pointing back into the source.
        const activeIds = spaces?.api?.getActiveEntityIds?.();
        const expandedTargets = new Map(targets.map((target) => [target.id, target]));
        const instanceIds = new Set(targets.map((target) =>
            target.data?.prefabLink?.instanceId || target.data?.prefabInstance?.instanceId
        ).filter(Boolean));
        if (instanceIds.size) {
            const allEntities = entities?.api?.getAll?.() || [];
            const structuralAdditionIds = new Set();
            for (const candidate of allEntities) {
                if (!instanceIds.has(candidate.data?.prefabInstance?.instanceId)) continue;
                for (const id of candidate.data.prefabInstance.structural?.addedObjectIds || []) {
                    structuralAdditionIds.add(id);
                }
            }
            for (const candidate of allEntities) {
                const instanceId = candidate.data?.prefabLink?.instanceId
                    || candidate.data?.prefabInstance?.instanceId;
                if ((instanceId && instanceIds.has(instanceId))
                    || structuralAdditionIds.has(candidate.id)) {
                    if (!(activeIds instanceof Set) || activeIds.has(candidate.id)) {
                        expandedTargets.set(candidate.id, candidate);
                    }
                }
            }
        }
        targets = [...expandedTargets.values()];
        if (atomic && (targets.length > maxEntities || targets.some(t => t.data?.generated || t.data?.private ||
            t.type === 'core:avatar' || t.data?.aiDevAgent || !this._canLocally('entity:duplicate', t.data?.owner, t.data?.mutationAccess)))) {
            throw new Error('The complete duplicate exceeds its limit or includes an object that cannot be copied');
        }
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const context = JSON.stringify([spaces?.api?.getContext?.(), spaces?.api?.getActiveLayer?.()]);
        const snapshots = new Map(targets.map(t => [t.id, JSON.stringify(t.data)]));
        const assertCurrent = () => {
            if (!atomic) return;
            if (this._destroyed || signal?.aborted || !isCurrent() || !this._canLocally('entity:spawn') ||
                this.grid.modules.get('core.components') !== components ||
                owner !== this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey ||
                context !== JSON.stringify([spaces?.api?.getContext?.(), spaces?.api?.getActiveLayer?.()]) ||
                targets.some(t => this._getActiveEntity(t.id) !== t || JSON.stringify(t.data) !== snapshots.get(t.id) ||
                    !this._canLocally('entity:duplicate', t.data?.owner, t.data?.mutationAccess))) throw new Error('Duplication context or permissions changed');
        };
        assertCurrent();
        // Generated views (module-chip info files) have memory-only bytes;
        // a copy would be a permanently unopenable husk.
        targets = targets.filter((t) => !t.data?.generated && this._canLocally(
            'entity:duplicate', t.data?.owner, t.data?.mutationAccess));
        if (autoPlace) {
            offset = duplicatePlacement(targets, entities?.api?.getAll?.() || [], activeIds, offset);
        }
        const plannedIdBySource = new Map();
        const reservedIds = new Set();
        for (const target of targets) {
            let plannedId;
            do {
                plannedId = crypto.randomUUID();
            } while (reservedIds.has(plannedId) || entities?.api?.get?.(plannedId));
            reservedIds.add(plannedId);
            plannedIdBySource.set(target.id, plannedId);
        }

        const plannedRecords = targets.map((target) => ({
            source: target,
            data: this._cloneData(target, offset, plannedIdBySource)
        })).filter(({ data }) => data !== null);
        if (atomic && plannedRecords.length !== targets.length) throw new Error('An object refused duplication');
        if (atomic && targets.some(t => t.data?.components?.length)) {
            if (!components?.api?.cloneComponents || !components.api.mapComponentReferences || !components.api.listDefinitions || !components.api.getSchemaDiagnostics) throw new Error('Component graph duplication is unavailable');
            const registered = new Set(components.api.listDefinitions('object').map(definition => definition.type));
            if (targets.some(t => t.data?.components?.some(component => !registered.has(component.type)))) {
                throw new Error('Register missing component definitions before duplicating their links');
            }
            const cloned = components.api.cloneComponents(targets.flatMap(t => t.data?.components || []));
            let index = 0;
            for (const record of plannedRecords) {
                const count = record.source.data?.components?.length || 0;
                record.data.components = cloned.slice(index, index + count); index += count;
                this._remapDirectComponentObjectIds(record.data.components, plannedIdBySource);
            }
        }
        const componentIdBySourceId = new Map();
        for (const { source, data } of plannedRecords) {
            const sourceComponents = source.data?.components || [];
            const copiedComponents = data.components || [];
            for (let index = 0; index < sourceComponents.length; index++) {
                const oldId = sourceComponents[index]?.id;
                const nextId = copiedComponents[index]?.id;
                if (typeof oldId === 'string' && typeof nextId === 'string') {
                    componentIdBySourceId.set(oldId, nextId);
                }
            }
        }
        const copiedInstanceId = new Map();
        for (const { source, data } of plannedRecords) {
            // Folder expansion spawns transient views asynchronously. Start a
            // tool-created folder collapsed so placement owns only its planned
            // authored objects and rollback cannot race an expansion loop.
            if (atomic && source.type === 'core:directory') data.expanded = false;
            if (atomic) data.components = (data.components || []).map(component => components?.api?.mapComponentReferences?.(component,
                (reference, event) => {
                    if (!reference.objectId || !plannedIdBySource.has(reference.objectId) || reference.scope === 'external' || reference.kind === 'space') return undefined;
                    const objectId = plannedIdBySource.get(reference.objectId);
                    if (typeof event.value === 'string') return objectId;
                    return { ...event.value, objectId,
                        ...(reference.componentId && componentIdBySourceId.has(reference.componentId)
                            ? { componentId: componentIdBySourceId.get(reference.componentId) } : {}) };
                }) || component);
            if (atomic) for (const component of data.components || []) {
                // Native action lists use their own target contract rather than
                // reference fields. Walk only schema-declared action lists so
                // unrelated user JSON with an objectId is never rewritten.
                const diagnostics = components.api.getSchemaDiagnostics(component, { clone: false });
                for (const { actions } of diagnostics.actionLists || []) for (const action of actions) {
                    const target = action?.target;
                    if (!target || target.scope === 'external' || !plannedIdBySource.has(target.objectId)) continue;
                    target.objectId = plannedIdBySource.get(target.objectId);
                    if (componentIdBySourceId.has(target.componentId)) target.componentId = componentIdBySourceId.get(target.componentId);
                }
            }
            const attachment = (atomic || autoPlace) && getParentAttachmentComponent(source);
            if (attachment) {
                const options = autoPlace ? { activeIds } : {};
                const resolved = resolveAttachmentWorldMatrix(source, entities.api, options);
                // Broken links already render the authored fallback moved by
                // _cloneData. Keep them editable, as for manual transforms.
                if (resolved.error && atomic) throw new Error(resolved.error);
                if (!resolved.error) {
                    const world = resolved.matrix.clone().premultiply(new THREE.Matrix4().makeTranslation(offset.x, offset.y, offset.z));
                    Object.assign(data, this._transformFromMatrix(world));
                    const props = attachment.properties;
                    const frameId = String(props.parentBone || '').trim()
                        ? boneModelObjectId(props) : String(props.parentObjectId || '').trim();
                    // A copied parent already supplies the translation. Only
                    // children staying in an existing frame need new locals.
                    if (!plannedIdBySource.has(frameId)) {
                        const adjusted = attachmentPropertiesForWorldMatrix(source, world, entities.api, options);
                        if (adjusted.error) {
                            if (atomic) throw new Error(adjusted.error);
                            this.grid.modules.get('core.ui')?.api?.showNotification?.(adjusted.error, 3000);
                            return [];
                        }
                        const copiedAttachment = getParentAttachmentComponent({ data });
                        copiedAttachment.properties = adjusted.properties;
                        this._remapDirectComponentObjectIds([copiedAttachment], plannedIdBySource);
                    }
                }
            }
            const sourceInstanceId = source.data?.prefabLink?.instanceId
                || source.data?.prefabInstance?.instanceId;
            if (!sourceInstanceId) continue;
            if (!copiedInstanceId.has(sourceInstanceId)) {
                copiedInstanceId.set(sourceInstanceId, crypto.randomUUID());
            }
            const nextInstanceId = copiedInstanceId.get(sourceInstanceId);
            if (data.prefabLink) {
                data.prefabLink.instanceId = nextInstanceId;
                data.prefabLink.rootObjectId = plannedIdBySource.get(
                    data.prefabLink.rootObjectId
                ) || data.prefabLink.rootObjectId;
            }
            if (data.prefabInstance) {
                data.prefabInstance.instanceId = nextInstanceId;
                data.prefabInstance.rootObjectId = plannedIdBySource.get(
                    data.prefabInstance.rootObjectId
                ) || data.prefabInstance.rootObjectId;
                data.prefabInstance.nodeMap = Object.fromEntries(Object.entries(
                    data.prefabInstance.nodeMap || {}
                ).map(([key, id]) => [key, plannedIdBySource.get(id) || id]));
                data.prefabInstance.componentMap = Object.fromEntries(Object.entries(
                    data.prefabInstance.componentMap || {}
                ).map(([key, id]) => [key, componentIdBySourceId.get(id) || id]));
                if (data.prefabInstance.structural) {
                    data.prefabInstance.structural.addedObjectIds = (
                        data.prefabInstance.structural.addedObjectIds || []
                    ).map((id) => plannedIdBySource.get(id)).filter(Boolean);
                }
            }
        }

        const records = [];
        try {
        for (const { source, data } of plannedRecords) {
            assertCurrent();
            data.id = plannedIdBySource.get(source.id);
            const copy = await entities?.api?.spawn?.(source.type, data, {
                allowUnavailableType: source.isUnavailableType === true,
                userInitiated: true,
                ...(atomic ? { requiredId: data.id, deferComponentRuntime: true } : {})
            });
            if (copy) {
                records.push({ sourceId: source.id, copy });
            }
            if (atomic && !copy) throw new Error('An object could not be copied');
            assertCurrent();
        }

        // Spawn hooks are allowed to rewrite data.id, and an individual spawn
        // may fail. Repair planned attachment targets against the IDs that
        // actually landed; a missing copied parent falls back to the original
        // rather than leaving the child attached to a nonexistent UUID.
        const actualIdBySource = new Map(records.map(({ sourceId, copy }) => [sourceId, copy.id]));
        const finalIdByPlanned = new Map();
        for (const [sourceId, plannedId] of plannedIdBySource) {
            finalIdByPlanned.set(plannedId, actualIdBySource.get(sourceId) || sourceId);
        }
        for (const { copy } of records) {
            const remapped = this._remapDirectComponentObjectIds(
                copy.data?.components,
                finalIdByPlanned
            );
            if (remapped) components?.api?.reconcileObject?.(copy);
            const link = copy.data?.prefabLink;
            if (link) {
                link.rootObjectId = finalIdByPlanned.get(link.rootObjectId)
                    || link.rootObjectId;
            }
            const instance = copy.data?.prefabInstance;
            if (instance) {
                instance.rootObjectId = finalIdByPlanned.get(instance.rootObjectId)
                    || instance.rootObjectId;
                instance.nodeMap = Object.fromEntries(Object.entries(instance.nodeMap || {})
                    .map(([key, id]) => [key, finalIdByPlanned.get(id) || id]));
                if (instance.structural) {
                    instance.structural.addedObjectIds = (
                        instance.structural.addedObjectIds || []
                    ).map((id) => finalIdByPlanned.get(id) || id);
                }
            }
            spaces?.api?.commitEntityTransform?.(copy.id);
        }
        for (const { sourceId, copy } of records) onCopy?.(sourceId, copy);
        assertCurrent();
        if (atomic) for (const { copy } of records) {
            delete copy._deferComponentRuntime;
            components?.api?.attachObject?.(copy);
        }
        return records.map(({ copy }) => copy);
        } catch (error) {
            if (atomic) for (const { copy } of [...records].reverse()) {
                delete copy._deferComponentRuntime;
                entities?.api?.remove?.(copy.id, { reason: 'duplicate-rollback' });
            }
            throw error;
        }
    }

    async _duplicateSelection() {
        if (!this._canLocally('entity:spawn')) return;
        const targets = [...this.selection.values()].map((s) => s.entity);
        if (!targets.length) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.('Nothing selected to duplicate', 2000);
            return;
        }

        return this._duplicateGroup(targets, 'duplicate');
    }

    async _duplicateGroup(targets, label) {
        const spawned = await this._duplicateEntities(targets, { x: 0.75, y: 0, z: 0.75 }, { autoPlace: true });
        if (!spawned.length || this._destroyed) return;
        this._pushSpawnUndo(label, spawned);

        // Clone All and Ctrl+D both leave the new batch ready to move.
        this._clearSelection();
        const scene = this.grid.modules.get('core.scene');
        for (const copy of spawned) {
            if (!this._canSelectObjects()) break;
            if (!copy.mesh || !scene?.scene) continue;
            const helper = new SelectionBoxHelper(copy.mesh, this._selectionHighlightNumber(), {
                entityId: copy.id
            });
            scene.scene.add(helper);
            this.selection.set(copy.id, { entity: copy, helper });
        }
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Duplicated ${spawned.length} object${spawned.length === 1 ? '' : 's'}`, 2000);
    }

    // --- Menus ---
    _onWorldRightClick({ point, screenX, screenY }) {
        if (this.moveState || this.dragState || this.boxState || this.rotateState) return;

        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;

        const canSpawn = this._canLocally('entity:spawn');
        const items = [
            {
                label: 'Go To',
                icon: 'grid:arrowRight',
                action: () => this.goToPoint(point)
            },
            { separator: true },
            { header: 'Spawn Object' },
            {
                label: 'Shapes',
                icon: 'grid:cube',
                disabled: !canSpawn,
                submenu: SHAPE_OBJECT_LIBRARY_ITEMS.map(({ label, icon, type }) => ({
                    label,
                    icon,
                    disabled: !canSpawn,
                    action: () => this._spawn(type, point)
                }))
            },
            {
                label: EMPTY_OBJECT_LIBRARY_ITEM.label,
                icon: EMPTY_OBJECT_LIBRARY_ITEM.icon,
                disabled: !canSpawn,
                action: () => this._spawn(EMPTY_OBJECT_LIBRARY_ITEM.type, point)
            },
            { separator: true },
            {
                label: 'New Folder',
                icon: 'grid:folder',
                disabled: !canSpawn,
                action: () => this._spawnFolder(point, screenX, screenY)
            },
            {
                label: 'Add Files…',
                icon: 'grid:plus',
                disabled: !canSpawn,
                action: () => this._addComputerFiles(point)
            },
            {
                label: 'Paste From Clipboard',
                icon: 'grid:clipboard',
                disabled: !canSpawn,
                action: () => this._pasteFromClipboard(point)
            },
            { separator: true },
            {
                label: 'Prefabs…',
                icon: 'grid:package',
                action: () => {
                    const inventoryApi = this.grid.modules.get('core.inventory')?.api;
                    if (inventoryApi?.openPrefabs) inventoryApi.openPrefabs();
                    else inventoryApi?.openTemplates?.();
                }
            }
        ];

        // Undo is otherwise a keyboard chord, which a phone cannot type.
        const historyItem = (verb, stack, run) => ({
            label: stack.length ? `${verb} ${stack.at(-1).label}` : verb,
            icon: verb === 'Undo' ? 'grid:chevronLeft' : 'grid:chevronRight',
            disabled: !stack.length,
            action: run
        });
        items.push(
            { separator: true },
            historyItem('Undo', this.history.undoStack, () => this._stepHistory('undo')),
            historyItem('Redo', this.history.redoStack, () => this._stepHistory('redo'))
        );

        ui.api.showContextMenu(screenX, screenY, items, { point });
    }

    _clipboardHotkeyPosition() {
        const scene = this.grid.modules.get('core.scene');
        const placement = scene?.api?.getPlacementPose?.({ distance: 3, minY: 0.5 });
        if (placement?.position) return { ...placement.position };
        const camera = interactionCamera(scene);
        if (!camera?.position || typeof camera.getWorldDirection !== 'function') {
            return { x: 0, y: 1, z: -3 };
        }
        const position = new THREE.Vector3(
            Number(camera.position.x) || 0,
            Number(camera.position.y) || 0,
            Number(camera.position.z) || 0
        );
        const direction = camera.getWorldDirection(new THREE.Vector3());
        position.addScaledVector(direction, 3);
        return {
            x: position.x,
            y: Math.max(position.y, 0.5),
            z: position.z
        };
    }

    _onClipboardPaste(event) {
        if (keyboardEventTargetsEditableUI(event)) return false;

        const payload = snapshotClipboardData(event?.clipboardData);
        if (!payload.files.length && !payload.text.trim()) return false;

        event.preventDefault?.();
        if (!this._canLocally('entity:spawn')) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                'You do not have permission to paste files here', 2500);
            return false;
        }

        return this._pasteClipboardPayload(payload, this._clipboardHotkeyPosition());
    }

    async _pasteClipboardPayload(payload, point, {
        signal,
        canContinue = null,
        failureText = 'Could not paste clipboard content'
    } = {}) {
        const active = () => !this._destroyed && !signal?.aborted
            && (typeof canContinue !== 'function' || canContinue());
        const guarded = !!signal || typeof canContinue === 'function';
        if (!active()) return 0;
        const ui = this.grid.modules.get('core.ui');
        const basePosition = {
            x: Number(point?.x) || 0,
            y: Number.isFinite(Number(point?.y)) ? Number(point.y) : 1,
            z: Number(point?.z) || 0
        };
        const positions = planBatchPlacement(
            this.grid, basePosition, payload.files.length || 1);
        let spawned = 0;
        let failed = 0;

        const spawnFile = async (file, index) => {
            const files = this.grid.modules.get('core.files');
            if (!files?.api?.spawnFileEntity || !active() ||
                !this._canLocally('entity:spawn')) return null;
            return await files.api.spawnFileEntity(file, positions[index], {
                referenceEligible: canReferenceComputerFile(file),
                ...(guarded ? { canCommit: () => active() && this._canLocally('entity:spawn') } : {})
            });
        };

        // A rich/file representation always wins. Clipboard providers commonly
        // include a filename or source URL as text beside the actual media.
        if (payload.files.length) {
            for (const [index, file] of payload.files.entries()) {
                if (!active()) break;
                try {
                    if (await spawnFile(file, index)) spawned++;
                    else failed++;
                } catch (error) {
                    failed++;
                    console.warn('[WorldInteractions] Clipboard file paste failed:', error);
                }
            }
        } else if (payload.text?.trim()) {
            const now = Date.now();
            const file = new File(
                [payload.text],
                `pasted-${now}.txt`,
                { type: 'text/plain', lastModified: now }
            );
            try {
                if (await spawnFile(file, 0)) spawned++;
                else failed++;
            } catch (error) {
                failed++;
                console.warn('[WorldInteractions] Clipboard text paste failed:', error);
            }
        }

        if (!active()) return spawned;
        if (!spawned && failed) {
            ui?.api?.showNotification?.(failureText, 3000);
        } else if (!spawned) {
            ui?.api?.showNotification?.('Clipboard is empty or unsupported', 2500);
        }
        return spawned;
    }

    // Paste clipboard content into the world. Any binary/file representation
    // uses Grid's normal file pipeline; plain text is only the fallback when
    // the clipboard truly has no file payload.
    async _pasteFromClipboard(point, clipboard = globalThis.navigator?.clipboard) {
        if (!this._canLocally('entity:spawn')) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                'You do not have permission to paste files here', 2500);
            return 0;
        }
        this._cancelClipboardPaste();
        const request = {
            generation: this._clipboardPasteGeneration,
            context: this._clipboardPasteContext(),
            point: { x: Number(point?.x) || 0, y: 1, z: Number(point?.z) || 0 }
        };
        let payload;
        try {
            payload = await readClipboardPayload(clipboard);
        } catch (error) {
            if (error?.name === 'AbortError') return 0;
            // A denied WebKit read does not mean the clipboard is empty.
            // The system Paste menu can still deliver a trusted paste event.
        }
        if (!this._clipboardPasteRequestActive(request)) return 0;
        if (!payload?.files?.length && !payload?.text?.trim()) {
            this._openClipboardPasteWindow(request);
            return 0;
        }
        return await this._pasteClipboardPayload(payload, request.point, {
            canContinue: () => this._clipboardPasteRequestActive(request)
        });
    }

    // Pick files from this device and place them where the menu was opened.
    // The picker can stay open for minutes, so the world, layer and permission
    // it was opened with are checked again before anything is placed.
    async _addComputerFiles(point) {
        const context = this._clipboardPasteContext();
        const active = () => !this._destroyed && context === this._clipboardPasteContext()
            && this._canLocally('entity:spawn');
        const files = await pickComputerFiles();
        if (!files.length) return 0;
        const notify = (text) => this.grid.modules.get('core.ui')?.api
            ?.showNotification?.(text, 3000);
        if (!active()) {
            if (!this._destroyed) notify('The space changed, so no files were added');
            return 0;
        }
        return await this._pasteClipboardPayload(
            { files, text: '' },
            { x: Number(point?.x) || 0, y: 1, z: Number(point?.z) || 0 },
            { canContinue: active, failureText: 'Could not add those files' });
    }

    _clipboardPasteContext() {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        return JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.(),
            this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey]);
    }

    _clipboardPasteRequestActive(request) {
        return !this._destroyed && request.generation === this._clipboardPasteGeneration
            && request.context === this._clipboardPasteContext()
            && this._canLocally('entity:spawn');
    }

    _cancelClipboardPaste() {
        this._clipboardPasteGeneration++;
        const win = this._clipboardPasteWindow;
        this._clipboardPasteWindow = null;
        win?.close?.();
    }

    _openClipboardPasteWindow(request) {
        if (!this._clipboardPasteRequestActive(request)) return;
        let win;
        win = createClipboardPasteWindow({
            windowManager: this.windowManager,
            onPaste: (payload, { signal } = {}) => {
                if (!this._clipboardPasteRequestActive(request)) return 0;
                return this._pasteClipboardPayload(payload, request.point, {
                    signal, canContinue: () => this._clipboardPasteRequestActive(request)
                });
            },
            onClose: () => {
                if (this._clipboardPasteWindow === win) {
                    this._clipboardPasteWindow = null;
                    this._clipboardPasteGeneration++;
                }
            }
        });
        this._clipboardPasteWindow = win;
        if (!win) this.grid.modules.get('core.ui')?.api?.showNotification?.(
            'Use the system Paste menu, or import the file from Files.', 3500);
    }

    _onEntityRightClick({ entityId, screenX, screenY, source }) {
        if (this.dragState || this.boxState || this.rotateState) return;
        if (this.moveState) {
            this._cancelMove();
            return;
        }

        const entities = this.grid.modules.get('core.entities');
        const entity = entities?.api?.get?.(entityId);
        if (!entity || entity.type === 'core:avatar') return;

        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;

        // Right-clicking one of several selected objects targets them all.
        // The minimap is exempt: it draws one dot per object and shows no
        // selection state, so a marker can only be asking about that object,
        // and bulk actions like Delete would arrive unannounced.
        if (source !== 'minimap' && this.selection.has(entity.id) && this.selection.size > 1) {
            this._showSelectionMenu(entity, screenX, screenY);
            return;
        }

        const owner = entity.data?.owner;
        const targetAccess = entity.data?.mutationAccess;
        const canModify = this._canLocally('entity:modify', owner, targetAccess);
        const canDelete = this._canLocally('entity:delete', owner, targetAccess);
        const canSpawn = this._canLocally('entity:spawn');
        const canDuplicate = canSpawn
            && this._canLocally('entity:duplicate', owner, targetAccess);
        const resizePolicy = this._getResizePolicy(entity.id);

        const typeName = entity.type.split(':')[1] || entity.type;
        const items = [
            { header: entity.data?.aiDevAgent === true ? 'AI Dev avatar' : typeName.charAt(0).toUpperCase() + typeName.slice(1) }
        ];
        // This information belongs to the shared object UI, so visitors can
        // identify a bot even without installing its owner's AI Dev add-on.
        if (entity.data?.aiDevAgent === true) items.push(
            { label: `Owner: ${this._describeOwner(owner)}`, disabled: true },
            { label: 'About this avatar', icon: 'grid:info',
                action: () => this._showProperties(entity, screenX, screenY, 'Info') }
        );

        // Surfaces that name an object away from the pointer (the Objects menu
        // list, the minimap) need a way to reach it; a world right-click is
        // already looking at it.
        if (source === 'objects-menu' || source === 'minimap') {
            items.push({
                label: 'Go To',
                icon: 'grid:arrowRight',
                action: () => this.goToEntity(entity.id)
            });
        }

        const interaction = this._getInteraction(entity.id);
        if (interaction) {
            const label = (typeof interaction === 'string' ? interaction : null) ||
                interaction.label || interaction.prompt ||
                interaction.properties?.label || interaction.properties?.prompt || 'Interact';
            items.push({
                label,
                icon: 'grid:sparkles',
                action: () => this._dispatchObjectInteraction(entity.id, 'context-menu')
            });
        }

        if (entity.type === 'core:file') {
            // data.state is upgraded asynchronously when bytes exist in the
            // persistent store, so it survives restarts (memory blobs don't).
            if (/\.vrm$/i.test(entity.data?.name || '')) items.push({
                label: 'Import VRM avatar', icon: 'grid:model',
                action: () => this.grid.modules.get('core.ui')?.api?.importVrmAvatar?.({ kind: 'world', entityId: entity.id })
            });
            const isLocal = entity.data?.state === 'local';
            if (isLocal && this.grid.modules.get('core.ui')?.api?.openGridEditor) items.push({
                label: 'Open in Grid Editor', icon: 'grid:code',
                action: () => this.grid.modules.get('core.ui')?.api?.openGridEditor?.({ entityId: entity.id })
            });
            const canPreview = getFileDoubleClickActions(entity).includes('viewer');
            if (isLocal && entity.isMediaFile?.()) {
                const playing = entity.isMediaPlaying?.();
                items.push({
                    label: playing ? 'Pause' : 'Play',
                    icon: playing ? 'grid:pause' : 'grid:play',
                    action: () => entity.togglePlayback?.()
                });
            }
            if (canPreview) {
                items.push({
                    label: 'Open',
                    icon: is3DModelFileEntity(entity) ? 'grid:model' : 'grid:image',
                    // Keep this explicit action independent of the object's
                    // configured/default double-click behavior. Open in the
                    // managed desktop viewer first; its standard cube control
                    // can place the preview into 3D afterward.
                    action: () => this.grid.modules.emit?.('file:open-viewer', {
                        entityId: entity.id
                    })
                });
                // Inline previews can still refuse oversized or malformed
                // content. Keep the OS path available under an explicit label
                // without overloading the in-space Open action.
                items.push({
                    label: isLocal ? 'Open Externally' : 'Download & Open Externally',
                    icon: isLocal ? 'grid:worldWeb' : 'grid:download',
                    action: () => entity.open?.()
                });
            } else {
                // Formats without an in-app preview keep their existing OS
                // fallback, but label it explicitly so "Open" never silently
                // leaves Grid.
                items.push({
                    label: isLocal ? 'Open Externally' : 'Download & Open Externally',
                    icon: isLocal ? 'grid:worldWeb' : 'grid:download',
                    action: () => entity.open?.()
                });
            }
        }

        if (this.grid.modules.get('core.assets')?.api?.listModelBones?.(entity.id)?.length) {
            for (const [label, pose] of [['Create Bone Anchors', false], ['Create Pose Rig', true]]) {
                items.push({
                    label, icon: 'grid:move', disabled: !canModify || !canSpawn,
                    action: async () => {
                        try {
                            const result = await this.grid.modules.get('core.assets')?.api?.createModelBoneAnchors?.(entity.id, { pose });
                            if (!result) throw new Error('Rig creation is unavailable');
                            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                                result.objectCount ? `Created ${result.objectCount} ${pose ? 'joint controls' : 'bone anchors'}` : 'These bone objects already exist', 3000);
                        } catch (error) {
                            this.grid.modules.get('core.ui')?.api?.showNotification?.(error?.message || 'Could not create rig objects', 3000);
                        }
                    }
                });
            }
        }

        if (entity.type === 'core:directory') {
            items.push({
                label: entity.expanded ? 'Collapse' : 'Expand',
                icon: entity.expanded ? 'grid:folder' : 'grid:folderOpen',
                action: () => entity.toggleExpanded?.()
            });
        }

        if (entity.type === 'core:module') {
            const moduleId = entity.data?.moduleId;
            const state = this.grid.modules.getState?.(moduleId);
            items.push(
                {
                    label: entity.expanded ? 'Close It Up' : 'Look Inside',
                    icon: entity.expanded ? 'grid:book' : 'grid:book',
                    action: () => entity.toggleExpanded?.()
                },
                {
                    label: 'Open in Cyberdeck',
                    icon: 'grid:desktop',
                    action: () => this.grid.modules.get('core.ui')?.api?.openCyberdeck?.('modules')
                }
            );
            // A module artifact is an inert, content-addressed source handle.
            // Reviewers are supplied by external tooling through the module
            // bus; this generic action never evaluates or installs the bytes.
            if (entity.data?.artifact?.hash && entity.data?.integrity) {
                items.push({
                    label: 'Review Module Artifact',
                    icon: 'grid:search',
                    action: () => this.grid.modules.emit?.('module-artifact:review-requested', {
                        entityId: entity.id
                    })
                });
            }
            if (state === 'active' || state === 'disabled') {
                items.push(
                    {
                        // Runtime-only pause — the Cyberdeck's Modules tab is
                        // the surface for persistent disables.
                        label: state === 'active' ? 'Pause Module (until restart)' : 'Resume Module',
                        icon: state === 'active' ? 'grid:pause' : 'grid:play',
                        action: () => this.grid.modules.setEnabled?.(moduleId, state !== 'active')
                    },
                    {
                        label: 'Reload Module',
                        icon: 'grid:refresh',
                        action: () => this.grid.modules.reloadModule?.(moduleId).catch((e) =>
                            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                                `Reload failed: ${e.message}`, 4000))
                    }
                );
            }
        }

        const inventoryApi = this.grid.modules.get('core.inventory')?.api;
        if (this._isInventoryDroppable(entity) && inventoryApi?.captureEntities) {
            const canCapture = typeof inventoryApi.canCaptureEntity === 'function'
                ? inventoryApi.canCaptureEntity(entity, { keep: true })
                : canDuplicate;
            items.push({
                label: 'Copy to Inventory',
                icon: 'grid:backpack',
                // Foreign entities can't be stored while visiting — the
                // owner's later denial couldn't claw the copy back.
                disabled: !canCapture,
                action: () => this._copyToInventory([entity])
            });
        }

        if (inventoryApi?.createPrefab || inventoryApi?.createObjectTemplate) {
            items.push({
                label: 'Save as Prefab',
                icon: 'grid:package',
                disabled: !(inventoryApi.canCreatePrefab?.(entity) ??
                    inventoryApi.canCreateObjectTemplate?.(entity) ?? false),
                action: () => this._savePrefab(entity)
            });
        }

        if (entity.data?.prefabLink?.instanceId || entity.data?.prefabInstance?.instanceId) {
            const runPrefabAction = async (method, success) => {
                try {
                    const api = this.grid.modules.get('core.inventory')?.api;
                    if (typeof api?.[method] !== 'function') {
                        throw new Error('Linked Prefab tools are unavailable');
                    }
                    const result = await api[method](entity.id);
                    if (result === false || result === null) return;
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(success, 2800);
                } catch (error) {
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        error?.message || 'Could not update linked Prefab', 4000
                    );
                }
            };
            items.push(
                { separator: true },
                {
                    label: 'Inspect Prefab Overrides',
                    icon: 'grid:tune',
                    action: () => {
                        try {
                            const status = this.grid.modules.get('core.inventory')?.api
                                ?.inspectPrefabInstance?.(entity.id);
                            if (!status) throw new Error('Linked Prefab tools are unavailable');
                            const structural = status.structural.removedNodeKeys.length
                                + status.structural.addedObjectIds.length;
                            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                                `${status.overrides.length} property override${status.overrides.length === 1 ? '' : 's'}` +
                                ` · ${structural} structural change${structural === 1 ? '' : 's'}`,
                                4000
                            );
                        } catch (error) {
                            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                                error?.message || 'Could not inspect linked Prefab', 4000
                            );
                        }
                    }
                },
                {
                    label: 'Apply Overrides to Prefab',
                    icon: 'grid:arrowUp',
                    disabled: !canModify,
                    action: () => runPrefabAction(
                        'applyPrefabOverrides', 'Applied overrides as a new Prefab revision'
                    )
                },
                {
                    label: 'Revert Prefab Overrides',
                    icon: 'grid:arrowLeft',
                    disabled: !canModify,
                    action: () => runPrefabAction(
                        'revertPrefabOverrides', 'Reverted linked Prefab overrides'
                    )
                },
                {
                    label: 'Unpack Prefab',
                    icon: 'grid:upload',
                    disabled: !canModify,
                    action: () => runPrefabAction(
                        'unpackPrefabInstance', 'Unpacked Prefab into ordinary objects'
                    )
                }
            );
        }

        const editItems = [
            {
                label: 'Move',
                icon: 'grid:move',
                disabled: !canModify,
                action: () => this._beginMove(entity)
            },
            {
                label: 'Rotate',
                icon: 'grid:rotate',
                disabled: !canModify,
                action: () => this._beginRotate(entity)
            },
            ...(resizePolicy ? [{
                label: 'Resize',
                icon: 'grid:scale',
                disabled: !canModify,
                action: () => this._beginResize(entity, resizePolicy.componentId)
            }] : []),
            {
                label: 'Free Transform',
                icon: 'grid:tune',
                disabled: !canModify,
                action: () => this._beginFreeTransform(entity)
            },
            {
                label: 'Transform',
                icon: 'grid:ruler',
                submenu: this._transformMenuItems(entity, canModify)
            },
            {
                label: entity.data?.movementLocked
                    ? 'Unlock Drag Movement'
                    : 'Lock Drag Movement',
                icon: entity.data?.movementLocked ? 'grid:lockOpen' : 'grid:lock',
                disabled: !canModify,
                action: () => this._setEntityMovementLocked(
                    entity, entity.data?.movementLocked !== true)
            },
            {
                label: 'Clone',
                icon: 'grid:copy',
                disabled: !canDuplicate,
                action: () => this._clone(entity)
            }
        ];

        editItems.push({
            label: 'Rename',
            icon: 'grid:rename',
            disabled: !canModify,
            // Files, folders and the few other entities with a NameTag have
            // a real authored name to rename. Primitives deliberately have no
            // floating NameTag, so their visible Objects-window name is the
            // custom Label from Properties instead.
            action: () => entity.nameTag
                ? this._beginRename(entity, screenX, screenY)
                : this._beginDisplayLabelEdit(entity, screenX, screenY)
        });

        items.push({
            label: 'Edit',
            icon: 'grid:edit',
            submenu: editItems
        });

        items.push(...this._flatlandOrderMenuItems([entity]));
        items.push(...(ui.objectsMenu?.hierarchyMenuItems?.(entity) || []));
        const moveToLayer = this._layerMoveMenuItem([entity]);
        if (moveToLayer) items.push(moveToLayer);

        items.push(
            {
                label: 'Properties',
                icon: 'grid:settings',
                action: () => this._showProperties(entity, screenX, screenY)
            },
            { separator: true },
            {
                label: 'Delete',
                icon: 'grid:delete',
                disabled: !canDelete,
                action: () => this._confirmAndDeleteEntities([entity])
            }
        );

        ui.api.showContextMenu(screenX, screenY, items, { entityId });
    }

    _getInteraction(objectId) {
        try {
            return this.grid.modules.get('core.components')?.api?.getInteraction?.(objectId) || null;
        } catch (error) {
            console.warn('[WorldInteractions] Could not resolve object interaction:', error);
            return null;
        }
    }

    _getResizePolicy(objectId, componentId = null) {
        try {
            return this.grid.modules.get('core.components')?.api
                ?.getResizePolicy?.(objectId, componentId) || null;
        } catch (error) {
            console.warn('[WorldInteractions] Could not resolve object resize policy:', error);
            return null;
        }
    }

    _endResizeIfCapabilityChanged(objectId) {
        const session = this.freeTransform;
        if (!session?.resizeOnly || String(session.entity?.id) !== String(objectId)) return;
        const live = this._getResizePolicy(objectId, session.resizePolicy?.componentId);
        if (live && JSON.stringify(live) === JSON.stringify(session.resizePolicy)) return;
        this._endFreeTransform({ cancelActive: true });
    }

    _dispatchObjectInteraction(objectId, source = 'world', { waitForCompletion = false } = {}) {
        const api = this.grid.modules.get('core.components')?.api;
        if (!api?.dispatchObjectEvent) return false;
        try {
            const result = waitForCompletion
                ? api.dispatchObjectEvent(objectId, 'interact', { source }, { waitForCompletion: true })
                : api.dispatchObjectEvent(objectId, 'interact', { source });
            const failed = (error) => {
                console.error('[WorldInteractions] Object interaction failed:', error);
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    error?.message || 'Interaction failed', 3000);
                return false;
            };
            if (waitForCompletion) return Promise.resolve(result).then(value => value !== false, failed);
            Promise.resolve(result).catch(failed);
            return true;
        } catch (error) {
            console.error('[WorldInteractions] Object interaction failed:', error);
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                error?.message || 'Interaction failed', 3000);
            return false;
        }
    }

    _onEntityDoubleClick(data) {
        const { entityId, object } = data;
        if (this.moveState || this.dragState || this.rotateState) {
            data.handled = true;
            return;
        }
        // Double-clicking a media control is two button presses, already
        // handled at mousedown — don't also fire the default interaction.
        if (object?.userData?.mediaAction) {
            data.handled = true;
            return;
        }

        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity || entity.type === 'core:avatar') return;
        // An enabled Interaction Settings component or interact Trigger owns
        // double-click before any legacy object/file default, so no-code
        // actions behave consistently without a separate input layer.
        const interaction = this._getInteraction(entity.id);
        if (interaction) {
            data.handled = true;
            // The first click already activated a single-click object. Claim
            // the double-click so it cannot also open a file or toggle free look.
            if (interaction.activation !== 'single-click') this._dispatchObjectInteraction(entity.id, 'double-click');
            return;
        }
        if (this._isJointTransformTarget(entity)) {
            data.handled = true;
            return;
        }
        // Resolve file behavior here instead of through FileEntity.onInteract:
        // live file instances survive core.files reloads and may retain the old
        // defaults that played media or opened generic files automatically.
        if (entity.type === 'core:file') {
            if (getFileDoubleClickAction(entity) !== 'none') data.handled = true;
            this._onFileDoubleClick(entity);
            return;
        }
        // An object without a shape of its own has an invisible pick box, which
        // can be hit in front of its words.
        const text = entity.type === 'core:group'
            ? this._textTarget(object) || this.textAt(data.screenX, data.screenY) : null;
        if (text?.entity === entity && this._canLocally('entity:modify', entity.data.owner, entity.data.mutationAccess)) {
            data.handled = true;
            this.editText(text);
            return;
        }
        if (typeof entity.onInteract === 'function') {
            data.handled = true;
            entity.onInteract({ type: 'dblclick' });
        }
    }

    _onFileDoubleClick(entity) {
        const action = getFileDoubleClickAction(entity);
        if (action === 'toggle-model') {
            entity.data.showModel = entity.data.showModel === false;
            entity.applyModelVisibility?.();
            this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
            return;
        }
        if (action === 'hide') {
            if (entity.imagePlane) entity.toggleImageHidden?.();
            return;
        }
        if (action === 'viewer') {
            this.grid.modules.emit?.('file:open-viewer', { entityId: entity.id });
            return;
        }
        if (action === 'play') {
            entity.togglePlayback?.();
            return;
        }
        if (action === 'external') entity.open?.();
    }

    // --- Actions ---
    goToPoint(point) {
        const scene = this.grid.modules.get('core.scene');
        const cameraPosition = scene?.camera?.position;
        const isFlatland = scene?.api?.getViewMode?.() === 'flatland';
        const isThirdPerson = scene?.api?.getCameraMode?.() === 'third';
        const playerPosition = isFlatland || isThirdPerson
            ? scene.api.getPlayerPose?.()?.position
            : null;
        const playerCameraHeight = !isFlatland && isThirdPerson
            && (scene.api.getWalkMode?.() ?? scene.walkMode) === true
            ? getFirstPersonCameraHeight(true)
            : 0;
        const x = Number(point?.x);
        const y = playerPosition
            ? Number(playerPosition.y) + playerCameraHeight
            : Number(cameraPosition?.y);
        const z = Number(point?.z);
        if (![x, y, z].every(Number.isFinite)) return false;

        // Empty-world clicks are projected onto the y=0 ground plane. Keep
        // the player's current height so Go To cannot place the camera inside
        // that plane. Third-person Walk Mode reconciles direct camera writes
        // back to the player anchor by subtracting its camera-origin height,
        // so include that height here. Coordinate teleports preserve facing.
        return this.teleportTo({ x, y, z });
    }

    goToEntity(entityId) {
        // Resolve at activation time: entities (especially avatars) can move
        // while their context menu is open.
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        const scene = this.grid.modules.get('core.scene');
        const pose = getGoToPose(entity, scene?.camera);
        if (!pose) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                'That object is no longer available', 2000);
            return false;
        }

        return this.teleportTo(pose.position, { lookAt: pose.target });
    }

    // Move the local camera to an exact finite position. Coordinate
    // teleports preserve the current view direction unless an explicit,
    // distinct lookAt target is supplied (Go To supplies the entity center).
    teleportTo(position, { lookAt = null, kind = 'general' } = {}) {
        if (!allowSpaceTeleport(this.grid, kind)) return false;
        const scene = this.grid.modules.get('core.scene');
        const camera = scene?.camera;
        const coordinates = [position?.x, position?.y, position?.z];
        if (!camera?.position || !coordinates.every(
            (value) => typeof value === 'number' && Number.isFinite(value)
        )) return false;
        const [x, y, z] = coordinates;

        camera.position.set(x, y, z);

        let viewReplaced = false;
        const target = lookAt && {
            x: Number(lookAt.x),
            y: Number(lookAt.y),
            z: Number(lookAt.z)
        };
        if (target && [target.x, target.y, target.z].every(Number.isFinite)) {
            const distanceSquared = (target.x - x) ** 2
                + (target.y - y) ** 2
                + (target.z - z) ** 2;
            if (distanceSquared > 1e-10) {
                camera.lookAt(target.x, target.y, target.z);
                viewReplaced = true;
            }
        }
        camera.updateMatrixWorld?.(true);

        // Movement is smoothed, so discard pre-teleport momentum rather than
        // letting it immediately slide the player away from the destination.
        if (scene.api?.resetMovement) scene.api.resetMovement({ viewReplaced });
        else scene.velocity?.set?.(0, 0, 0);
        if (scene.freeLookDelta) {
            scene.freeLookDelta.x = 0;
            scene.freeLookDelta.y = 0;
        }
        return true;
    }

    async _spawn(type, point) {
        const position = { x: point.x, y: point.y + 0.5, z: point.z };
        const data = type === 'core:group' ? { ...emptyObjectHelperData(), position } : { position };
        const scene = this.grid.modules.get('core.scene')?.api;
        if (scene?.isFlatlandPresentationActive?.() === true) {
            // Facing the viewer reads as a crooked angle from overhead, and the
            // larger canvas size would push a fixed height into the floor.
            data.rotation = { x: 0, y: 0, z: 0 };
            const rest = SHAPE_FLOOR_OFFSETS[type];
            if (rest !== undefined) {
                position.y = point.y + Math.max(FLAT_SHAPE_LIFT, rest * (scene.getPlacementScaleMultiplier?.() ?? 1));
            }
        }
        return await this.spawnEntityFromData(type, data, 'spawn');
    }

    async spawnEntity(type, position) {
        return await this.spawnEntityFromData(type, { position }, 'spawn');
    }

    async spawnEntityFromData(type, data, historyLabel = 'spawn', options = {}) {
        if (this.history.busy) return null;
        if (options.signal?.aborted || options.isCurrent?.() === false) return null;
        if (!this._canLocally('entity:spawn', null, null, type)) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                'You do not have permission to spawn entities here', 2500);
            return null;
        }

        const position = data?.position;
        const coordinates = [position?.x, position?.y, position?.z];
        if (typeof type !== 'string' || !type.trim()
            || !coordinates.every((value) => typeof value === 'number' && Number.isFinite(value))) {
            return null;
        }

        const entities = this.grid.modules.get('core.entities');
        if (!entities?.api?.spawn) return null;

        const entity = await entities.api.spawn(type, data, {
            placement: options.placement !== false, userInitiated: true
        });

        if (!entity) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(`Could not spawn ${type}`, 2500);
            return null;
        }
        if (options.signal?.aborted || options.isCurrent?.() === false || !this._canLocally('entity:spawn', null, null, type)) {
            entities.api.remove(entity.id, { reason: 'placement-cancelled' });
            return null;
        }
        this._pushSpawnUndo(historyLabel, [entity]);
        return entity;
    }

    async spawnEntityGraphFromData(records, historyLabel = 'spawn graph', options = {}) {
        if (this.history.busy) throw new Error('A history operation is in progress');
        if (!this._canLocally('entity:spawn')) {
            throw new Error('You do not have permission to spawn entities here');
        }
        this._validateGraphRecords(records);
        const spawned = await this._spawnGraphRecords(records, options);
        this._pushGraphSpawnUndo(historyLabel, spawned);
        return spawned;
    }

    // Bone creation and prop parenting share one history entry. Preparation
    // uses draft helpers, then recomputes against the current pose after the
    // asynchronous spawn so animation cannot be baked into a prop's offsets.
    async spawnBoneAnchorGraph(records, modelId, helperIds, options = {}) {
        const historyLabel = options.pose === true ? 'create joint controls' : 'create bone anchors';
        if (this.history.busy) throw new Error('A history operation is in progress');
        if (!Array.isArray(records)) throw new Error('Choose a bone helper graph');
        if (records.length) this._validateGraphRecords(records);
        const entities = this.grid.modules.get('core.entities')?.api;
        const source = entities?.get?.(modelId), token = modelAttachmentSourceToken(source);
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const context = () => JSON.stringify([this.grid.modules.get('core.spaces')?.api?.getContext?.(),
            this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.()]);
        const initialContext = context();
        const assertWorld = () => {
            const current = this.grid.modules.get('core.entities')?.api?.get?.(modelId);
            if (this._destroyed || context() !== initialContext
                || this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey !== owner
                || !current || (!this._activeEntityIds().has(modelId) && !isActiveAvatar(current))
                || !this._canLocally('entity:modify', current.data.owner, current.data.mutationAccess)) {
                throw new Error('The active rig or edit permission changed');
            }
        };
        const assertPlacement = () => {
            assertWorld();
            if (!token || options.signal?.aborted || options.isCurrent?.() === false
                || this.grid.modules.get('core.entities')?.api !== entities
                || modelAttachmentSourceToken(entities.get(modelId)) !== token
                || !this._canLocally('entity:spawn')) throw new Error('Bone helper creation was cancelled');
        };
        assertPlacement();
        const draft = new Map(records.map(record => [record.data.id, { id: record.data.id,
            type: record.type, data: record.data, position: record.data.position,
            rotation: record.data.rotation, scale: record.data.scale }]));
        if (!Array.isArray(helperIds) || records.some(record => !helperIds.includes(record.data.id))) {
            throw new Error('The graph contains an unrelated object');
        }
        const preview = { get: id => draft.get(id) || entities.get(id), getAll: () => [...entities.getAll(), ...draft.values()] };
        this._assertBoneAttachmentChanges(planBoneHelperAdoption(preview,
            new Set([...this._activeEntityIds(), ...draft.keys()]), modelId, helperIds, options), 'after');
        const rollback = spawned => {
            for (const entity of [...spawned].reverse()) if (this.grid.modules.get('core.entities')?.api?.get?.(entity.id) === entity) {
                this.grid.modules.get('core.entities').api.remove(entity.id, { reason: 'bone-helper-rollback' });
            }
        };
        let spawned = [], changes = [], applied = false;
        try {
            spawned = await this._spawnGraphRecords(records, { ...options,
                isCurrent: () => { try { assertPlacement(); return true; } catch { return false; } } });
            assertPlacement();
            changes = planBoneHelperAdoption(entities, this._activeEntityIds(), modelId, helperIds, options);
            this._applyBoneAttachmentChanges(changes, 'after');
            applied = true;
            if (!changes.length) {
                if (spawned.length) this._pushGraphSpawnUndo(historyLabel, spawned);
                return { spawned, reattachedCount: 0 };
            }
            const snapshots = spawned.map(entity => this._serializeEntity(entity)), ids = snapshots.map(snapshot => snapshot.id);
            const created = new Set(ids), changedIds = new Set(changes.map(change => change.entityId));
            // Undo also depends on the helpers props came from when switching
            // sets. Do not restore an attachment onto a changed/deleted helper.
            const dependencies = new Set([...helperIds, ...changes.map(change => change.before.properties.parentObjectId)]);
            dependencies.delete(modelId);
            const existing = [...dependencies].filter(id => !created.has(id)).map(id => ({ id,
                attachment: JSON.stringify(entities.get(id).data.components.find(c => c.type === 'parent-attachment')) }));
            const assertExisting = () => {
                assertWorld();
                for (const saved of existing) {
                    const helper = this._getActiveEntity(saved.id);
                    if (!helper || JSON.stringify(helper.data.components.find(c => c.type === 'parent-attachment')) !== saved.attachment) {
                        throw new Error('An existing bone helper changed; retry the operation');
                    }
                }
            };
            this.history.push({ label: historyLabel,
                undo: () => {
                    assertExisting();
                    for (const snapshot of snapshots) {
                        const entity = this._getActiveEntity(snapshot.id);
                        if (!entity || !this._canLocally('entity:delete', entity.data.owner, entity.data.mutationAccess)
                            || JSON.stringify(this._serializeEntity(entity)) !== JSON.stringify(snapshot)) {
                            throw new Error('A bone helper or its delete permission changed');
                        }
                    }
                    const activeIds = this._activeEntityIds();
                    for (const entity of this.grid.modules.get('core.entities').api.getAll()) {
                        if (!activeIds.has(entity.id) || created.has(entity.id) || changedIds.has(entity.id)) continue;
                        if (entity.data?.components?.some(c => c.type === 'parent-attachment'
                            && ['parentObjectId', 'boneModelObjectId', 'ikPoleObjectId'].some(key => created.has(c.properties?.[key])))) {
                            throw new Error('Another object now uses these bone helpers; undo its attachment first');
                        }
                    }
                    this._applyBoneAttachmentChanges(changes, 'before');
                    this._removeByIds(ids);
                },
                redo: async () => {
                    assertExisting();
                    this._assertBoneAttachmentChanges(changes, 'after');
                    const restored = snapshots.length ? await this._respawnGraphSnapshots(snapshots) : [];
                    try { assertExisting(); this._applyBoneAttachmentChanges(changes, 'after'); }
                    catch (error) { rollback(restored); throw error; }
                }
            });
            return { spawned, reattachedCount: changes.length };
        } catch (error) {
            if (applied) this._applyBoneAttachmentChanges(changes, 'before');
            rollback(spawned);
            throw error;
        }
    }

    /**
     * The placement contract every graph must satisfy before anything is
     * created. `ignoreExistingId` lets a caller that is about to remove an
     * object reuse its ID in the replacement graph.
     */
    _validateGraphRecords(records, { ignoreExistingId = null } = {}) {
        if (!Array.isArray(records) || !records.length || records.length > PREFAB_MAX_OBJECTS) {
            throw new Error(`Prefab graphs must contain between 1 and ${PREFAB_MAX_OBJECTS} objects`);
        }
        const entities = this.grid.modules.get('core.entities');
        const types = new Set(entities?.api?.getTypes?.() || []);
        const ids = new Set();
        for (const record of records) {
            const id = record?.data?.id;
            const position = record?.data?.position;
            if (typeof record?.type !== 'string' || !types.has(record.type)) {
                throw new Error(`The object type '${record?.type || 'unknown'}' is not installed`);
            }
            const taken = id !== ignoreExistingId && entities?.api?.get?.(id);
            if (typeof id !== 'string' || !id || ids.has(id) || taken) {
                throw new Error('Prefab graph contains a duplicate or unavailable object ID');
            }
            if (![position?.x, position?.y, position?.z]
                .every((value) => typeof value === 'number' && Number.isFinite(value))) {
                throw new Error('Prefab graph contains an invalid object position');
            }
            ids.add(id);
        }
    }

    /**
     * Spawn a validated graph parent-first with component runtimes deferred
     * until every object exists, removing everything already created if any
     * child fails.
     */
    async _spawnGraphRecords(records, options = {}) {
        const entities = this.grid.modules.get('core.entities');
        const scene = this.grid.modules.get('core.scene');
        // Flatland enlarges placements so they read from overhead. Graphs
        // calibrated in world meters (joint anchors, rest lengths) opt out.
        if (options.exactScale !== true) {
            records = scene?.api?.preparePlacementGraph?.(records) || records;
        }
        const spawned = [];
        try {
            for (const record of records) {
                if (options.signal?.aborted || options.isCurrent?.() === false || !this._canLocally('entity:spawn')) throw new Error('Placement was cancelled');
                const entity = await entities.api.spawn(record.type, record.data, {
                    requiredId: record.data.id,
                    deferComponentRuntime: true,
                    userInitiated: true
                });
                if (!entity) throw new Error(`Could not create '${record.type}'`);
                spawned.push(entity);
                if (options.signal?.aborted || options.isCurrent?.() === false || !this._canLocally('entity:spawn')) throw new Error('Placement was cancelled');
            }
        } catch (error) {
            for (const entity of [...spawned].reverse()) {
                delete entity._deferComponentRuntime;
                entities?.api?.remove?.(entity.id, { reason: 'prefab-placement-rollback' });
            }
            throw new Error(`Could not place Prefab atomically: ${error?.message || error}`);
        }

        const components = this.grid.modules.get('core.components')?.api;
        for (const entity of spawned) {
            delete entity._deferComponentRuntime;
            components?.attachObject?.(entity);
        }
        return spawned;
    }

    /**
     * Replace one object with a whole graph, atomically and as a single undo
     * entry. Unpacking a model into objects is the first caller: the object
     * holding the `model` component goes away and the graph describing that
     * model's structure takes its place.
     *
     * The source is removed only once the graph has been validated, and a
     * failure mid-spawn restores it, so a failed unpack cannot leave the world
     * holding neither the original object nor a complete graph.
     */
    async replaceEntityWithGraph(sourceEntityId, records, historyLabel = 'unpack') {
        if (this.history.busy) throw new Error('A history operation is in progress');
        const entities = this.grid.modules.get('core.entities');
        const source = entities?.api?.get?.(sourceEntityId);
        if (!source) throw new Error('That object is no longer in this space');
        if (!this._canLocally('entity:delete', source.data?.owner, source.data?.mutationAccess)) {
            throw new Error('You do not have permission to replace that object here');
        }
        if (!this._canLocally('entity:spawn')) {
            throw new Error('You do not have permission to spawn objects here');
        }

        const sourceSnapshot = this._serializeEntity(source);
        this._validateGraphRecords(records, { ignoreExistingId: sourceEntityId });

        entities.api.remove(sourceEntityId, { reason: 'model-unpack' });

        let spawned = [];
        try {
            spawned = await this._spawnGraphRecords(records);
        } catch (error) {
            // Put the original object back before surfacing the failure.
            await this._respawnSnapshots([sourceSnapshot]);
            throw error;
        }

        const graphSnapshots = spawned.map((entity) => this._serializeEntity(entity));
        const graphIds = graphSnapshots.map((snapshot) => snapshot.id);
        this.history.push({
            label: historyLabel,
            undo: async () => {
                await this._removeByIds(graphIds);
                await this._respawnSnapshots([sourceSnapshot]);
            },
            redo: async () => {
                await this._removeByIds([sourceEntityId]);
                await this._respawnGraphSnapshots(graphSnapshots);
            }
        });
        return spawned;
    }

    async _clone(entity) {
        const spawned = await this._duplicateEntities([entity], { x: 1.5, y: 0, z: 0 }, { autoPlace: true });
        if (spawned.length) this._pushSpawnUndo('clone', spawned);
    }

    // Grid-native folder: contents exist only in the space (blob store),
    // unlike imported OS folders. Spawns empty and immediately renamable.
    async _spawnFolder(point, screenX, screenY) {
        if (!this._canLocally('entity:spawn', null, null, 'core:directory')) return;
        const entities = this.grid.modules.get('core.entities');
        if (!entities?.api?.spawn) return;

        const entity = await entities.api.spawn('core:directory', {
            position: { x: point.x, y: point.y + 0.5, z: point.z },
            name: 'New Folder',
            origin: 'grid',
            children: [],
            expanded: false
        }, { userInitiated: true });
        if (!entity) return;

        this._pushSpawnUndo('new folder', [entity]);
        this._beginRename(entity, screenX, screenY);
    }

    // --- Rename (context menu popup; the Info tab shares _renameEntity) ---
    _applyRename(entity, name) {
        entity.data.name = name;
        entity.nameTag?.setName(name);
        if (entity.type === 'core:file') {
            this.grid.modules.get('core.files')?.api?.renameFile?.(entity.id, name);
        }
        // Expanded-folder children live in the folder's metadata — rename
        // the record there too, or the new name is lost on collapse.
        const parent = entity.data.parentDir
            ? this.grid.modules.get('core.entities')?.api?.get?.(entity.data.parentDir)
            : null;
        if (parent) {
            const meta = parent.children?.find?.((c) => c.cid === entity.data.childId);
            if (meta) meta.name = name;
            parent._commitRoot?.();
        }
        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id, {
            propertyOverrides: { name }
        });
    }

    _renameEntity(entity, name, historyLabel = 'rename') {
        if (typeof name !== 'string') return false;
        name = name.trim();
        const before = entity.data.name || '';
        if (!name || name === before) return false;

        this._applyRename(entity, name);

        const entities = this.grid.modules.get('core.entities');
        const id = entity.id;
        this._pushWorldUndo({
            label: historyLabel,
            undo: () => {
                const e = entities?.api?.get?.(id);
                if (e) this._applyRename(e, before);
            },
            redo: () => {
                const e = entities?.api?.get?.(id);
                if (e) this._applyRename(e, name);
            }
        }, { entityIds: [id] });
        return true;
    }

    _normalizeDisplayLabel(value) {
        return typeof value === 'string'
            ? value.trim().slice(0, DISPLAY_LABEL_MAX_LENGTH)
            : '';
    }

    _applyDisplayLabel(entity, value) {
        if (!entity?.data) return false;
        const displayLabel = this._normalizeDisplayLabel(value);
        if (displayLabel) entity.data.displayLabel = displayLabel;
        else delete entity.data.displayLabel;

        // Expanded-folder children are transient projections of their durable
        // metadata. Store the label on that record just like their other
        // editable properties so collapse/re-expand does not discard it.
        const entities = this.grid.modules.get('core.entities');
        const parent = entity.data.parentDir
            ? entities?.api?.get?.(entity.data.parentDir)
            : null;
        const meta = parent?.children?.find?.((child) => child.cid === entity.data.childId);
        if (meta) {
            if (displayLabel) meta.displayLabel = displayLabel;
            else delete meta.displayLabel;
            parent._commitRoot?.();
            this.grid.modules.emit?.('entity:changed', {
                id: entity.id,
                entity,
                reason: 'display-label'
            });
        } else {
            const committed = this.grid.modules.get('core.spaces')?.api
                ?.commitEntityTransform?.(entity.id, {
                    // An empty value explicitly removes a label on peers.
                    propertyOverrides: { displayLabel }
                });
            if (committed !== true) {
                this.grid.modules.emit?.('entity:changed', {
                    id: entity.id,
                    entity,
                    reason: 'display-label'
                });
            }
        }

        this._syncPropertiesWindowTitles(entity.id, entity);
        this._syncPropertiesLabels(entity);
        return true;
    }

    _setEntityDisplayLabel(entity, value, historyLabel = 'label object') {
        if (!entity?.data || !this._canLocally(
            'entity:modify', entity.data.owner, entity.data.mutationAccess
        )) return false;
        const before = this._normalizeDisplayLabel(entity.data.displayLabel);
        const after = this._normalizeDisplayLabel(value);
        if (before === after) return false;
        if (!this._applyDisplayLabel(entity, after)) return false;

        const entities = this.grid.modules.get('core.entities');
        const id = entity.id;
        this._pushWorldUndo({
            label: historyLabel,
            undo: () => {
                const current = entities?.api?.get?.(id);
                if (current) this._applyDisplayLabel(current, before);
            },
            redo: () => {
                const current = entities?.api?.get?.(id);
                if (current) this._applyDisplayLabel(current, after);
            }
        }, { entityIds: [id] });
        return true;
    }

    _beginRename(entity, x, y) {
        this._beginTextEditPopup(x, y, {
            value: entity.data.name || '',
            commit: (name) => this._renameEntity(entity, name)
        });
    }

    _beginDisplayLabelEdit(entity, x, y) {
        const typeName = entity.type?.split(':').pop() || 'object';
        this._beginTextEditPopup(x, y, {
            value: this._normalizeDisplayLabel(entity.data?.displayLabel),
            placeholder: entity.data?.name
                || entity.data?.title
                || `${typeName.charAt(0).toUpperCase()}${typeName.slice(1)}`,
            maxLength: DISPLAY_LABEL_MAX_LENGTH,
            commit: (label) => this._setEntityDisplayLabel(entity, label)
        });
    }

    _beginTextEditPopup(x, y, {
        value = '',
        placeholder = '',
        maxLength = null,
        commit
    } = {}) {
        this._renamePopup?.close?.();

        const wrap = document.createElement('div');
        wrap.style.cssText =
            `position:fixed;left:${Math.min(x, window.innerWidth - 240)}px;` +
            `top:${Math.min(y, window.innerHeight - 60)}px;` +
            'background:rgba(20,20,30,0.95);border:1px solid rgba(255,255,255,0.15);border-radius:8px;' +
            'padding:8px;z-index:100000;box-shadow:0 8px 32px rgba(0,0,0,0.4);';

        const input = document.createElement('input');
        input.type = 'text';
        input.value = value;
        input.placeholder = placeholder;
        if (Number.isInteger(maxLength) && maxLength > 0) {
            input.maxLength = maxLength;
        }
        input.style.cssText =
            'width:200px;box-sizing:border-box;background:#222;color:#eee;border:1px solid #555;' +
            'border-radius:4px;padding:4px 8px;font:13px Inter,sans-serif;';
        wrap.appendChild(input);
        document.body.appendChild(wrap);

        // Removing the popup blurs the input, which calls close again
        // mid-removal — guard so the second call is a no-op.
        let closed = false;
        const popup = {};
        const close = () => {
            if (closed) return;
            closed = true;
            wrap.remove();
            if (this._renamePopup === popup) this._renamePopup = null;
        };
        popup.close = close;
        this._renamePopup = popup;
        input.addEventListener('keydown', (e) => {
            e.stopPropagation(); // keep typing away from world hotkeys
            if (e.key === 'Enter') {
                commit?.(input.value);
                close();
            } else if (e.key === 'Escape') {
                close();
            }
        });
        input.addEventListener('blur', close);
        input.focus();
        input.select();
    }

    // --- Selection context menu: bulk actions on the box selection ---
    async _savePrefab(entity, selection = null) {
        try {
            // Resolve again because a menu can outlive an inventory reload.
            const api = this.grid.modules.get('core.inventory')?.api;
            const create = selection ? api?.createPrefabFromSelection : api?.createPrefab || api?.createObjectTemplate;
            if (!create) throw new Error('Prefabs are not available');
            const prefab = await create.call(api, selection || entity.id);
            if (!prefab) throw new Error('Could not save Prefab');
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Saved “${prefab.name || entity.data?.name || 'Object'}” to Prefabs`, 2800);
        } catch (error) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                error?.message || 'Could not save Prefab', 3500);
        }
    }

    _showSelectionMenu(entity, screenX, screenY) {
        const ui = this.grid.modules.get('core.ui');
        const targets = [...this.selection.values()].map((s) => s.entity);
        const n = targets.length;
        const canModify = this._canLocally(
            'entity:modify', entity.data?.owner, entity.data?.mutationAccess);
        const canSpawn = this._canLocally('entity:spawn');
        const canDuplicate = canSpawn && targets.some((target) => this._canLocally(
            'entity:duplicate', target.data?.owner, target.data?.mutationAccess));

        const align = (axis) => ({
            label: `Align ${axis.toUpperCase()} (to this)`,
            disabled: !canModify,
            action: () => this._alignSelection(entity, axis)
        });
        const distribute = (axis) => ({
            label: `Distribute ${axis.toUpperCase()}`,
            disabled: !canModify || n < 3,
            action: () => this._distributeSelection(axis)
        });
        const moveToLayer = this._layerMoveMenuItem(targets);

        const items = [
            { header: `${n} objects selected` },
            ...[['Move All', 'translate', 'grid:move'], ['Rotate All', 'rotate', 'grid:rotate'],
                ['Transform All', 'scale', 'grid:ruler']].map(([label, mode, icon]) => ({
                label, icon,
                disabled: !targets.some(target => this._canLocally(
                    'entity:modify', target.data?.owner, target.data?.mutationAccess)),
                action: () => this._beginGroupTransform(targets, mode)
            })),
            ...this._flatlandOrderMenuItems(targets),
            ...(ui.objectsMenu?.hierarchyMenuItems?.(entity, targets) || []),
            {
                label: 'Clone All',
                icon: 'grid:copy',
                disabled: !canDuplicate,
                action: () => this._duplicateGroup(targets, 'clone')
            },
            {
                label: 'Transform',
                icon: 'grid:ruler',
                submenu: this._transformMenuItems(entity, canModify)
            },
            {
                label: 'Arrange',
                icon: 'grid:layers',
                submenu: [
                    align('x'), align('y'), align('z'),
                    { separator: true },
                    distribute('x'), distribute('y'), distribute('z')
                ]
            },
            ...(moveToLayer ? [moveToLayer] : []),
            {
                label: 'Multi-Properties',
                icon: 'grid:settings',
                action: () => this._showMultiProperties(targets, screenX, screenY)
            },
            { separator: true },
            {
                label: `Delete ${n} Objects`,
                icon: 'grid:delete',
                action: () => this._confirmAndDeleteEntities(targets)
            }
        ];

        const invApi = this.grid.modules.get('core.inventory')?.api;
        if (invApi?.createPrefabFromSelection) {
            const ids = [entity.id, ...targets.map(target => target.id).filter(id => id !== entity.id)];
            items.splice(items.length - 2, 0, {
                label: 'Save as Prefab',
                icon: 'grid:package',
                disabled: !targets.every(target => invApi.canCreatePrefab?.(target) && this._canLocally(
                    'entity:duplicate', target.data?.owner, target.data?.mutationAccess)),
                action: () => this._savePrefab(entity, ids)
            });
        }
        const hasCaptureCheck = typeof invApi?.canCaptureEntity === 'function';
        const storable = targets.filter((t) => this._isInventoryDroppable(t) &&
            (!hasCaptureCheck || invApi.canCaptureEntity(t, { keep: true })));
        if (storable.length && invApi?.captureEntities) {
            items.splice(items.length - 2, 0, {
                label: `Copy ${storable.length} to Inventory`,
                icon: 'grid:backpack',
                disabled: hasCaptureCheck ? false : !canDuplicate,
                action: () => this._copyToInventory(storable)
            });
        }

        ui.api.showContextMenu(screenX, screenY, items, { entityId: entity.id });
    }

    // Copy supported entities into the inventory, leaving the world objects
    // where they are. A menu click carries no Alt modifier to invert with, so
    // this action is always the non-destructive one; moving an object in is
    // the drag gesture's job (and the Inventory "Copy items in and out"
    // setting decides which way a plain drag goes).
    async _copyToInventory(entityList) {
        const inventory = this.grid.modules.get('core.inventory');
        const ids = entityList.filter((e) => this._isInventoryDroppable(e)).map((e) => e.id);
        if (!ids.length || !inventory?.api?.captureEntities) return;

        const result = await inventory.api.captureEntities(ids, [], { keep: true });
        if (result?.undo) {
            this.history.push({
                label: 'copy to inventory',
                undo: result.undo,
                redo: result.redo
            });
        }
        // The sources survive, so the selection they were acted on through
        // still describes something and is left alone.
    }

    // Set every selected object's axis value to the right-clicked one's.
    _alignSelection(anchor, axis) {
        const targets = [...this.selection.values()].map((s) => s.entity)
            .filter((t) => this._canLocally(
                'entity:modify', t.data?.owner, t.data?.mutationAccess));
        const anchorValue = this._visibleTransform(anchor).position[axis];
        const before = this._beginTransformEdit(targets);
        for (const target of targets) {
            target.position[axis] = anchorValue;
        }
        this._pushTransformUndo('align', before);
    }

    // Space the selection evenly between its two outermost objects.
    _distributeSelection(axis) {
        const targets = [...this.selection.values()].map((s) => s.entity)
            .filter((t) => this._canLocally(
                'entity:modify', t.data?.owner, t.data?.mutationAccess))
            .sort((a, b) => this._visibleTransform(a).position[axis]
                - this._visibleTransform(b).position[axis]);
        if (targets.length < 3) return;

        const before = this._beginTransformEdit(targets);
        const min = targets[0].position[axis];
        const max = targets[targets.length - 1].position[axis];
        const step = (max - min) / (targets.length - 1);
        targets.forEach((target, i) => {
            target.position[axis] = min + step * i;
        });
        this._pushTransformUndo('distribute', before);
    }

    // --- Transform clipboard: copy/paste position, rotation and scale ---
    _transformMenuItems(entity, canModify) {
        const canPaste = !!this.transformClipboard && canModify;
        const paste = (parts) => ({ disabled: !canPaste, action: () => this._pasteTransform(entity, parts) });
        return [
            {
                label: 'Copy Transform',
                icon: 'grid:clipboard',
                action: () => this._copyTransform(entity)
            },
            { separator: true },
            { label: 'Paste All', icon: 'grid:paste', ...paste(['position', 'rotation', 'scale']) },
            { label: 'Paste Position', icon: 'grid:move', ...paste(['position']) },
            { label: 'Paste Rotation', icon: 'grid:rotate', ...paste(['rotation']) },
            { label: 'Paste Scale', icon: 'grid:scale', ...paste(['scale']) },
            { separator: true },
            {
                label: 'Reset Transform',
                icon: 'grid:reset',
                disabled: !canModify,
                action: () => this._resetTransform(entity)
            }
        ];
    }

    // Targets for a transform action from the context menu: the whole
    // selection when the clicked entity is part of it, else just the entity.
    _transformTargets(entity) {
        return (this.selection.has(entity.id) && this.selection.size > 1)
            ? [...this.selection.values()].map((s) => s.entity)
            : [entity];
    }

    // Clear rotation and scale back to defaults (position stays).
    _resetTransform(entity) {
        const targets = this._transformTargets(entity)
            .filter((t) => this._canLocally(
                'entity:modify', t.data?.owner, t.data?.mutationAccess));
        if (!targets.length) return;

        const before = this._beginTransformEdit(targets);
        for (const target of targets) {
            target.rotation.set(0, 0, 0);
            target.scale.set(1, 1, 1);
        }
        this._pushTransformUndo('transform reset', before);
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            targets.length > 1 ? `Reset transform on ${targets.length} objects` : 'Transform reset', 2000);
    }

    _copyTransform(entity) {
        const { position, rotation, scale } = this._visibleTransform(entity);
        this.transformClipboard = {
            position: { x: position.x, y: position.y, z: position.z },
            rotation: { x: rotation.x, y: rotation.y, z: rotation.z },
            scale: { x: scale.x, y: scale.y, z: scale.z }
        };
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Copied transform of ${entity.data?.name || entity.type.split(':')[1] || 'object'}`, 2000);
    }

    // Paste onto the clicked entity — or the whole selection when the
    // clicked entity is part of it, so one paste can align many objects.
    _pasteTransform(entity, parts) {
        const clip = this.transformClipboard;
        if (!clip) return;

        const targets = this._transformTargets(entity)
            .filter((t) => this._canLocally(
                'entity:modify', t.data?.owner, t.data?.mutationAccess));
        const before = this._beginTransformEdit(targets);

        let applied = 0;
        for (const target of targets) {
            if (parts.includes('position')) {
                target.position.set(clip.position.x, clip.position.y, clip.position.z);
            }
            if (parts.includes('rotation')) {
                target.rotation.set(clip.rotation.x, clip.rotation.y, clip.rotation.z);
            }
            if (parts.includes('scale')) {
                target.scale.set(clip.scale.x, clip.scale.y, clip.scale.z);
            }
            applied++;
        }
        this._pushTransformUndo('paste', before);

        const what = parts.length === 3 ? 'transform' : parts.join('+');
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            applied > 1 ? `Pasted ${what} onto ${applied} objects` : `Pasted ${what}`, 2000);
    }

    // A Resizable component grants this deliberately narrow scale-only tool.
    // Ordinary authoring keeps Free Transform as a recovery path; this is the
    // simpler interaction that can be enabled per object.
    _beginResize(entity, componentId = null) {
        const liveEntity = this.grid.modules.get('core.entities')?.api?.get?.(entity?.id) || entity;
        const policy = liveEntity?.id
            ? this._getResizePolicy(liveEntity.id, componentId)
            : null;
        if (!policy || !liveEntity?.mesh) return false;
        if (!this._canLocally(
            'entity:modify', liveEntity.data?.owner, liveEntity.data?.mutationAccess)) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                'You do not have permission to resize this object', 2500);
            return false;
        }
        return this._beginFreeTransform(liveEntity, {
            resizeOnly: true,
            resizePolicy: policy
        });
    }

    // --- Free transform: drag gizmos for move / rotate / per-axis scale ---
    _isJointTransformTarget(entity) {
        return entity?.type === 'core:group' && !!entity.mesh
            && (entity.data?.components?.some(component => component.enabled !== false
                && component.type === 'empty-helper')
                || !!getParentAttachmentComponent(entity)?.properties?.parentBone);
    }

    _onEntityClick(data) {
        if (this.entityPick || this.moveState || this.dragState || this.rotateState
            || this.boxState || this._gizmoBusy() || data.alt) return;
        const entity = this._getActiveEntity(data.entityId);
        if (entity && !data.shift && !data.object?.userData?.mediaAction
            && this._getInteraction(entity.id)?.activation === 'single-click') {
            if (this.freeTransform?.selectionDriven) this._endFreeTransform();
            // Native dblclick includes click(detail=1), click(detail=2), then
            // dblclick. Run a single-click interaction only on the first one.
            if ((data.clickCount || 1) === 1) this._dispatchObjectInteraction(entity.id, 'single-click');
            return;
        }
        if (!this._isJointTransformTarget(entity)) {
            if (this.freeTransform?.selectionDriven) this._endFreeTransform();
            if (data.cameraSelection) this._onCameraSelectionClick(data);
            return;
        }
        if (!this._canLocally('entity:modify', entity.data?.owner, entity.data?.mutationAccess)) return;
        if (!data.shift && this.freeTransform?.selectionDriven
            && this.freeTransform.entity.id === entity.id) return;
        this._onCameraSelectionClick(data);
        if (data.shift) {
            if (this.freeTransform?.selectionDriven) this._endFreeTransform();
            return;
        }
        try {
            this._beginJointTransform(entity);
        } catch (error) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message, 3000);
        }
    }

    _syncJointTransform() {
        const session = this.freeTransform;
        if (!session?.selectionDriven) return;
        const { entity, controls, jointProxy } = session;
        const scene = this.grid.modules.get('core.scene');
        if (this._getActiveEntity(entity.id) !== entity || !this._isJointTransformTarget(entity)
            || !entity.mesh.visible || controls.camera !== interactionCamera(scene)
            || !this._canLocally('entity:modify', entity.data?.owner, entity.data?.mutationAccess)) {
            this._endFreeTransform({ cancelActive: true });
            return;
        }
        try { assertBonePoseEditAllowed({ grid: this.grid, component: getParentAttachmentComponent(entity) }); }
        catch { this._endFreeTransform({ cancelActive: true }); return; }
        if (controls.dragging || this._gizmoUndoBefore) return;
        entity.mesh.updateWorldMatrix(true, false);
        entity.mesh.matrixWorld.decompose(jointProxy.position, jointProxy.quaternion, jointProxy.scale);
        jointProxy.updateMatrixWorld(true);
    }

    _prioritizeJointControlPicking(controls) {
        const world = this, pointerHover = controls.pointerHover;
        const raycaster = new THREE.Raycaster();
        // A visible control wins where it overlaps another control's gizmo.
        // Clearing the hovered axis lets the normal world click/pick route
        // select it, without beginning or committing a transform on the old one.
        controls.pointerHover = function(pointer) {
            pointerHover.call(this, pointer);
            const session = world.freeTransform;
            if (!pointer || this.dragging || !this.axis || !session?.selectionDriven
                || session.controls !== this) return;
            const scene = world.grid.modules.get('core.scene');
            setLayerAwareRaycasterFromCamera(raycaster, pointer, this.camera);
            const hit = intersectEntityPickupTarget(raycaster, scene?.scene,
                hits => scene?._sortFlatlandIntersections?.(hits) || hits, { selection: false });
            const target = world._getActiveEntity(hit?.object.userData.entityId);
            if (!target || target.id === session.entity.id || !world._isJointTransformTarget(target)
                || !world._canLocally('entity:modify', target.data?.owner, target.data?.mutationAccess)) return;
            try { assertBonePoseEditAllowed({ grid: world.grid, component: getParentAttachmentComponent(target) }); }
            catch { return; }
            this.axis = null;
        };
        return () => { controls.pointerHover = pointerHover; };
    }

    _beginJointTransform(entity) {
        this._endFreeTransform();
        assertBonePoseEditAllowed({ grid: this.grid, component: getParentAttachmentComponent(entity) });
        const scene = this.grid.modules.get('core.scene');
        const camera = interactionCamera(scene);
        if (!camera || !scene?.renderer || !scene.scene || scene.renderer.xr?.isPresenting) return false;
        // An idle selection follows the rendered bone without taking ownership
        // of its pose. Only a handle drag materializes and edits the world TRS.
        const jointProxy = new THREE.Object3D();
        scene.scene.add(jointProxy);
        const flatland = scene.api?.isFlatlandPresentationActive?.() === true;
        const controls = new TransformControls(camera, scene.renderer.domElement);
        if (flatland) this._configureFlatlandRotationMath(controls);
        controls.setSize(0.8);
        const pose = getParentAttachmentComponent(entity)?.properties?.boneMode === 'pose';
        controls.setMode(pose ? 'rotate' : 'translate');
        controls.setSpace(pose ? 'local' : 'world');
        const releaseControlPicking = this._prioritizeJointControlPicking(controls);
        const configure = () => this._configureFreeTransformControls(controls, { flatland });
        configure();
        controls.attach(jointProxy);
        const scaleLock = this._bindScaleLock(controls);
        const helper = controls.getHelper();
        helper.traverse(node => { node.renderOrder = 1_000_000; });
        scene.scene.add(helper);
        const session = this.freeTransform = {
            entity, controls, scaleLock, transformObject: jointProxy, jointProxy, selectionDriven: true, flatland, releaseControlPicking,
            flatlandAdapter: null,
            hud: this._buildGizmoHud(controls, {
                flatland, jointName: entity.data?.name || 'Joint', onModeChange: configure,
                rigModelId: boneModelObjectId(getParentAttachmentComponent(entity)?.properties)
            })
        };
        controls.addEventListener('dragging-changed', event => {
            if (event.value) {
                try {
                    if (!this._canLocally('entity:modify', entity.data?.owner, entity.data?.mutationAccess)) {
                        throw new Error('You do not have permission to edit this joint');
                    }
                    this._gizmoUndoBefore = this._beginTransformEdit([entity], { live: true });
                    entity._suspendAmbientMotion = true;
                    if (flatland) {
                        jointProxy.updateMatrixWorld(true);
                        session.flatlandAdapter = new FlatlandTransformAdapter(entity, jointProxy.matrixWorld);
                        session.flatlandAdapter.proxy = jointProxy;
                    }
                } catch (error) {
                    this._endFreeTransform({ cancelActive: true });
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message, 3000);
                }
            } else if (this._gizmoUndoBefore) {
                const before = this._gizmoUndoBefore;
                this._gizmoUndoBefore = null;
                try { this._pushTransformUndo('joint transform', before); }
                finally {
                    session.flatlandAdapter = null;
                    entity._suspendAmbientMotion = false;
                }
                // The handle release also generates a canvas click. It must
                // not select whichever bone is now underneath that handle.
                const suppress = event => { event.stopPropagation(); event.preventDefault(); };
                window.addEventListener('click', suppress, { capture: true, once: true });
                setTimeout(() => window.removeEventListener('click', suppress, true), 0);
            }
        });
        controls.addEventListener('objectChange', () => {
            if (!this._gizmoUndoBefore || this.freeTransform !== session) return;
            if (session.flatlandAdapter) session.flatlandAdapter.apply({ minY: -Infinity });
            else {
                entity.position.copy(jointProxy.position);
                entity.rotation.copy(jointProxy.rotation);
                entity.scale.copy(jointProxy.scale);
            }
            this._syncPreviewMesh(entity, this._plainTransform(entity));
            scene.api?.refreshFlatlandPresentation?.(entity);
            this._previewTransformEdit(this._gizmoUndoBefore);
        });
        this._syncJointTransform();
        window.addEventListener('keydown', this._onFreeTransformKeyDown, true);
        window.addEventListener('keyup', this._onFreeTransformKeyUp, true);
        return true;
    }

    _configureFlatlandRotationMath(controls) {
        const pointerMove = controls.pointerMove;
        controls.pointerMove = function(pointer) {
            // Three selects its planar-ring math only for an EXACTLY
            // parallel eye/axis. The overhead camera quaternion leaves a
            // ~2e-16 Z component, which otherwise selects perspective
            // rotation speed tied to the 250-unit camera altitude.
            if (this.mode === 'rotate' && this.axis === 'Y') this.eye.set(0, 1, 0);
            return pointerMove.call(this, pointer);
        };
    }

    _configureFreeTransformControls(controls, {
        flatland = false,
        resizeOnly = false
    } = {}) {
        if (!controls) return;
        if (!flatland) {
            if (resizeOnly) {
                controls.setSpace('local');
                controls.showZ = false;
            }
            return;
        }

        // Flatland exposes only axes that have an unambiguous canvas meaning.
        // Translation uses world X/Z, rotation uses world Y, and scale uses
        // the presented object's local width/height axes.
        if (controls.mode === 'translate') {
            controls.setSpace('world');
            controls.showX = true;
            controls.showY = false;
            controls.showZ = true;
        } else if (controls.mode === 'rotate') {
            controls.setSpace('world');
            controls.showX = false;
            controls.showY = true;
            controls.showZ = false;
        } else {
            controls.setSpace('local');
            controls.showX = true;
            controls.showY = true;
            controls.showZ = false;
        }
    }

    _beginGroupTransform(targets, mode = 'translate') {
        this._endFreeTransform();
        this._cancelMove();
        this._cancelRotate();
        targets = targets.filter(entity => entity?.mesh && this._canLocally(
            'entity:modify', entity.data?.owner, entity.data?.mutationAccess));
        const scene = this.grid.modules.get('core.scene');
        const camera = interactionCamera(scene);
        if (!targets.length || !camera || !scene?.renderer || !scene.scene) return false;
        this._beginTransformEdit(targets);
        const flatland = scene.api?.isFlatlandPresentationActive?.() === true;
        for (const entity of targets) {
            entity._suspendAmbientMotion = true;
            this._syncPreviewMesh(entity, this._plainTransform(entity));
            scene.api?.refreshFlatlandPresentation?.(entity);
        }
        let adapter;
        const rebase = () => {
            adapter = new GroupTransformAdapter(targets, entity => flatland
                ? scene.api?.getFlatlandPresentationMatrix?.(entity,
                    this._matrixFromTransform(this._plainTransform(entity)), new THREE.Matrix4())
                : null);
            if (this.freeTransform?.transformObject) {
                adapter.proxy = this.freeTransform.transformObject;
                adapter.proxy.position.copy(adapter.center);
                adapter.proxy.quaternion.identity();
                adapter.proxy.scale.setScalar(1);
            }
        };
        rebase();
        const proxy = adapter.proxy;
        scene.scene.add(proxy);
        const controls = new TransformControls(camera, scene.renderer.domElement);
        if (flatland) this._configureFlatlandRotationMath(controls);
        controls.setMode(mode);
        const configure = () => this._configureFreeTransformControls(controls, { flatland });
        configure();
        controls.attach(proxy);
        const scaleLock = this._bindScaleLock(controls);
        const helper = controls.getHelper();
        helper.traverse(node => { node.renderOrder = 1_000_000; });
        scene.scene.add(helper);
        controls.addEventListener('dragging-changed', event => {
            if (event.value) {
                this._gizmoUndoBefore = this._beginTransformEdit(targets, { live: true });
            } else if (this._gizmoUndoBefore) {
                this._pushTransformUndo('group transform', this._gizmoUndoBefore, { keepSuspended: true });
                this._gizmoUndoBefore = null;
                rebase();
            }
        });
        controls.addEventListener('objectChange', () => {
            adapter.apply();
            for (const entity of targets) {
                this._syncPreviewMesh(entity, this._plainTransform(entity));
                scene.api?.refreshFlatlandPresentation?.(entity);
            }
            this._previewTransformEdit(this._gizmoUndoBefore);
        });
        this.freeTransform = { entity: targets[0], targets, controls, scaleLock, transformObject: proxy,
            groupProxy: proxy, flatlandAdapter: flatland ? adapter : null,
            hud: this._buildGizmoHud(controls, { flatland, onModeChange: configure }) };
        window.addEventListener('keydown', this._onFreeTransformKeyDown, true);
        window.addEventListener('keyup', this._onFreeTransformKeyUp, true);
        return true;
    }

    _pickTransformTarget(mode, x, y) {
        const scene = this.grid.modules.get('core.scene');
        const camera = interactionCamera(scene);
        if (!camera || this._gizmoBusy() || this.moveState || this.rotateState || this.dragState
            || this.boxState || this.entityPick || scene.freeLookActive || scene.cameraDirector?.activeId != null
            || this.grid.modules.get('core.webxr')?.api?.isPresenting?.()) return;
        const rect = scene.renderer.domElement.getBoundingClientRect();
        const ray = new THREE.Raycaster();
        setLayerAwareRaycasterFromCamera(ray, new THREE.Vector2(
            (x - rect.left) / rect.width * 2 - 1,
            1 - (y - rect.top) / rect.height * 2
        ), camera);
        const hit = intersectEntityPickupTarget(ray, scene.scene,
            hits => scene._sortFlatlandIntersections?.(hits) || hits, { selection:false });
        const entity = this._getActiveEntity(hit?.object.userData.entityId);
        if (!entity || entity.type === 'core:avatar') {
            if (this.freeTransform?.pointerTool) this._endFreeTransform();
            return;
        }
        if (!this._canLocally('entity:modify', entity.data?.owner, entity.data?.mutationAccess)) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.('You cannot edit this object', 2500);
            return;
        }
        try {
            const joint = this._isJointTransformTarget(entity);
            if (!(joint ? this._beginJointTransform(entity) : this._beginFreeTransform(entity))) return;
            const session = this.freeTransform;
            session.pointerTool = mode;
            session.controls.setMode(mode);
            this._configureFreeTransformControls(session.controls, {
                flatland: session.flatland === true || !!session.flatlandAdapter
            });
            session.hud?.sync();
        } catch (error) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message, 2500);
        }
    }

    _beginFreeTransform(entity, { resizeOnly = false, resizePolicy = null, mode = 'scale' } = {}) {
        this._endFreeTransform();

        const scene = this.grid.modules.get('core.scene');
        const activeCamera = interactionCamera(scene);
        if (!activeCamera || !scene.renderer || !scene.scene || !entity.mesh) return false;

        // Parent attachments store a local transform while every ordinary
        // editing tool operates in world space. Materialize that visible pose
        // for the duration of the gizmo session and let each handle release
        // fold it back into the component-local fields.
        this._beginTransformEdit([entity]);
        entity._suspendAmbientMotion = true;

        let flatlandAdapter = null;
        if (scene.api?.isFlatlandPresentationActive?.() === true) {
            // _beginTransformEdit may have materialized an attachment's world
            // pose. Rebase the presentation immediately so neither that case
            // nor an ambient visual offset creates a one-frame orientation
            // flash while the proxy is being installed.
            this._syncPreviewMesh(entity, this._plainTransform(entity));
            scene.api?.refreshFlatlandPresentation?.(entity);
            const canonicalMatrix = this._matrixFromTransform(this._plainTransform(entity));
            const presentationMatrix = scene.api?.getFlatlandPresentationMatrix?.(
                entity,
                canonicalMatrix,
                new THREE.Matrix4()
            );
            if (presentationMatrix) {
                flatlandAdapter = new FlatlandTransformAdapter(entity, presentationMatrix);
                scene.scene.add(flatlandAdapter.proxy);
            }
        }
        const transformObject = flatlandAdapter?.proxy || entity.mesh;

        const controls = new TransformControls(activeCamera, scene.renderer.domElement);
        if (flatlandAdapter) this._configureFlatlandRotationMath(controls);
        controls.setMode(resizeOnly ? 'scale' : mode);
        this._configureFreeTransformControls(controls, {
            flatland: !!flatlandAdapter,
            resizeOnly
        });
        controls.attach(transformObject);
        const scaleLock = resizeOnly ? null : this._bindScaleLock(controls);
        const helper = controls.getHelper();
        helper.traverse(node => { node.renderOrder = 1_000_000; });
        scene.scene.add(helper);

        // Spatial mode drives the mesh directly. Flatland drives a presented
        // proxy and maps its canvas-aligned deltas back to canonical state.
        controls.addEventListener('objectChange', () => {
            if (resizeOnly) {
                const start = this._gizmoResizeStart || transformObject.scale;
                const constrained = constrainPlanarResizeScale(
                    transformObject.scale,
                    start,
                    resizePolicy,
                    controls.axis || ''
                );
                transformObject.scale.set(constrained.x, constrained.y, constrained.z);
            }
            if (flatlandAdapter) {
                flatlandAdapter.apply({ minY: -Infinity });
                this._syncPreviewMesh(entity, this._plainTransform(entity));
                scene.api?.refreshFlatlandPresentation?.(entity);
            } else {
                entity.position.copy(entity.mesh.position);
                entity.rotation.copy(entity.mesh.rotation);
                entity.scale.copy(entity.mesh.scale);
            }
        });
        // Persist + notify peers when a handle is released; bracket each
        // handle drag with an undo entry.
        controls.addEventListener('dragging-changed', (e) => {
            if (e.value) {
                this._gizmoUndoBefore = this._snapshotTransforms([entity]);
                this._gizmoResizeStart = resizeOnly ? transformObject.scale.clone() : null;
            } else {
                if (this._gizmoUndoBefore) {
                    this._pushTransformUndo(resizeOnly ? 'resize' : 'transform', this._gizmoUndoBefore, {
                        keepSuspended: true
                    });
                    this._gizmoUndoBefore = null;
                }
                this._gizmoResizeStart = null;
            }
        });

        // Bobbing and ambient spin are visual offsets. Pause both while the
        // gizmo owns the mesh so its write-back cannot absorb them into the
        // real transform.
        if (!flatlandAdapter && entity.mesh) entity.mesh.position.copy(entity.position);
        this.freeTransform = {
            entity,
            controls,
            scaleLock,
            transformObject,
            flatlandAdapter,
            resizeOnly,
            resizePolicy,
            hud: this._buildGizmoHud(controls, {
                resizeOnly,
                resizePolicy,
                flatland: !!flatlandAdapter,
                onModeChange: () => this._configureFreeTransformControls(controls, {
                    flatland: !!flatlandAdapter,
                    resizeOnly
                })
            })
        };

        window.addEventListener('keydown', this._onFreeTransformKeyDown, true);
        window.addEventListener('keyup', this._onFreeTransformKeyUp, true);
        return true;
    }

    // Run before the adapter/write-back listener. Three computes every drag
    // sample from its initial pose, so switching Shift never compounds scale.
    _bindScaleLock(controls) {
        const start = new THREE.Vector3();
        const raw = new THREE.Vector3();
        let held = false;
        let scaling = false;
        let sampled = false;
        controls.addEventListener('dragging-changed', ({ value }) => {
            scaling = value && controls.mode === 'scale';
            sampled = false;
            if (scaling) start.copy(controls.object.scale);
        });
        controls.addEventListener('objectChange', () => {
            if (!scaling || controls.mode !== 'scale') return;
            raw.copy(controls.object.scale);
            sampled = true;
            if (!held) return;
            const factor = proportionalFactor(raw, start, controls.axis, ['x', 'y', 'z']);
            controls.object.scale.copy(start).multiplyScalar(Math.max(1e-6, factor));
        });
        // Shift can already be down when the gizmo opens or a toolbar button
        // can still own keyboard focus. Read the modifier on the actual press.
        const press = event => { held = event.shiftKey === true; };
        const canvas = controls.domElement;
        canvas.addEventListener('pointerdown', press, true);
        return {
            set(on) {
                if (held === on) return;
                held = on;
                if (!scaling || !sampled || controls.mode !== 'scale') return;
                controls.object.scale.copy(raw);
                controls.dispatchEvent({ type:'objectChange' });
            },
            dispose() { canvas.removeEventListener('pointerdown', press, true); }
        };
    }

    _onFreeTransformKeyDown(event) {
        if (!this.freeTransform) return;
        if (keyboardEventTargetsInteractiveUI(event)
            && !(event.key === 'Shift' && this.freeTransform.controls.dragging)) return;

        if (event.key === 'Shift') {
            this._setGizmoSnap(true);
            return;
        }

        const mode = { 1: 'translate', 2: 'rotate', 3: 'scale' }[event.key];
        if (mode && !this.freeTransform.resizeOnly) {
            this.freeTransform.controls.setMode(mode);
            this._configureFreeTransformControls(this.freeTransform.controls, {
                flatland: this.freeTransform.flatland === true || !!this.freeTransform.flatlandAdapter,
                resizeOnly: false
            });
            this.freeTransform.hud?.sync();
            event.stopPropagation();
            return;
        }
        if (event.key === 'Escape' || event.key === 'Enter') {
            event.preventDefault?.();
            event.stopPropagation();
            this._endFreeTransform({ cancelActive: event.key === 'Escape' && this.freeTransform.selectionDriven });
        }
    }

    _onFreeTransformKeyUp(event) {
        if (event.key === 'Shift') this._setGizmoSnap(false);
    }

    _setGizmoSnap(on) {
        const controls = this.freeTransform?.controls;
        if (!controls) return;
        controls.setTranslationSnap(on ? SNAP_POSITION : null);
        controls.setRotationSnap(on ? THREE.MathUtils.degToRad(SNAP_ROTATION) : null);
        if (this.freeTransform.resizeOnly) controls.setScaleSnap(on ? SNAP_SCALE : null);
        else this.freeTransform.scaleLock?.set(on);
    }

    // Floating toolbar shown while the gizmo is active: mode buttons, a
    // world/local space toggle, and Done. Doubles as the mode indicator.
    _buildGizmoHud(controls, {
        resizeOnly = false,
        resizePolicy = null,
        flatland = false,
        onModeChange = null,
        jointName = null,
        rigModelId = null
    } = {}) {
        const hud = document.createElement('div');
        hud.setAttribute('role', 'toolbar');
        hud.setAttribute('aria-label', jointName ? 'Joint transform controls' : 'Transform controls');
        hud.style.cssText =
            'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);display:flex;gap:6px;' +
            'align-items:center;background:rgba(20,20,30,0.95);border:1px solid rgba(255,255,255,0.15);' +
            'border-radius:22px;padding:6px 10px;z-index:10001;font-family:Inter,sans-serif;font-size:12px;' +
            'box-shadow:0 8px 32px rgba(0,0,0,0.4);';

        // Finger-sized buttons, spaced to fit a 360px phone.
        const touch = this._usesTouch();
        if (touch) {
            hud.style.gap = '2px';
            hud.style.padding = '3px 6px';
        }

        const makeButton = (label, title, onClick) => {
            const btn = document.createElement('button');
            btn.textContent = label;
            btn.title = title;
            btn.style.cssText =
                `background:none;border:1px solid transparent;color:#bbb;padding:${touch ? '12px 8px' : '4px 10px'};` +
                `border-radius:${touch ? 20 : 14}px;cursor:pointer;font:inherit;`;
            btn.addEventListener('click', onClick);
            hud.appendChild(btn);
            return btn;
        };

        if (jointName) {
            const label = document.createElement('span');
            label.textContent = String(jointName).slice(0, 128);
            label.style.cssText = 'color:#eee;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 6px;';
            hud.appendChild(label);
        }

        const modeButtons = (resizeOnly ? [
            ['Resize', 'scale', 'Drag the local width and height handles']
        ] : [
            ['Move', 'translate', 'Move mode (1)'],
            ['Rotate', 'rotate', 'Rotate mode (2)'],
            ['Scale', 'scale', 'Scale mode (3)']
        ]).map(([label, mode, title]) =>
            [mode, makeButton(label, title, () => {
                controls.setMode(mode);
                onModeChange?.(mode);
                sync();
            })]);

        let spaceBtn = null;
        if (!resizeOnly && !flatland) {
            const divider = document.createElement('span');
            divider.style.cssText = 'width:1px;height:16px;background:rgba(255,255,255,0.15);';
            hud.appendChild(divider);

            spaceBtn = makeButton('World', 'Toggle gizmo axes between world and local space', () => {
                controls.setSpace(controls.space === 'world' ? 'local' : 'world');
                sync();
            });
        }

        const hint = document.createElement('span');
        hint.style.cssText = 'color:#777;padding:0 4px;';
        hud.appendChild(hint);
        // Shift is out of a finger's reach, and so is the undo chord.
        if (touch) makeButton('Undo', 'Undo the last change', () => void this._stepHistory('undo'));

        const doneBtn = makeButton(
            'Done',
            resizeOnly ? 'Finish resizing (Esc)' : 'Finish free transform (Esc)',
            () => this._endFreeTransform()
        );
        doneBtn.style.color = '#fff';
        doneBtn.style.background = 'rgba(99,102,241,0.5)';

        const pins = rigModelId ? createRigPinControls(this, rigModelId, controls) : null;
        if (pins) {
            const actions = document.createElement('div');
            actions.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;';
            while (hud.firstChild) actions.appendChild(hud.firstChild);
            hud.style.flexDirection = 'column';
            hud.style.borderRadius = '16px';
            hud.style.maxWidth = 'calc(100vw - 32px)';
            hud.appendChild(pins.el);
            hud.appendChild(actions);
        }

        const sync = () => {
            const lock = controls.mode === 'scale' && !resizeOnly;
            hint.textContent = resizeOnly
                ? `${resizePolicy?.resizeMode === 'free' ? 'Free X/Y' : 'Proportional'}${flatland ? ' · Flatland' : ''} · ⇧ snap`
                : `${flatland ? 'Flatland axes · ' : ''}⇧ ${lock ? 'keep ratio' : 'snap'}`;
            hint.hidden = touch || this.showControlHints === false;
            hint.title = lock ? 'Hold Shift to scale proportionally' : 'Hold Shift while dragging to snap';
            for (const [mode, btn] of modeButtons) {
                const active = controls.mode === mode;
                btn.setAttribute('aria-pressed', String(active));
                btn.style.color = active ? '#fff' : '#bbb';
                btn.style.background = active ? 'rgba(99,102,241,0.5)' : 'none';
            }
            if (spaceBtn) spaceBtn.textContent = controls.space === 'world' ? 'World' : 'Local';
            pins?.sync();
        };
        sync();

        document.body.appendChild(hud);
        return { el: hud, sync, destroy: () => pins?.destroy() };
    }

    _endFreeTransform({ cancelActive = false } = {}) {
        if (!this.freeTransform) return;
        const {
            entity,
            controls,
            hud,
            resizeOnly,
            flatlandAdapter,
            targets = [entity],
            groupProxy,
            jointProxy,
            selectionDriven,
            releaseControlPicking,
            scaleLock
        } = this.freeTransform;
        this.freeTransform = null;

        if (this._gizmoUndoBefore) {
            if (cancelActive) {
                this._cancelTransformEdit(this._gizmoUndoBefore);
            } else {
                this._pushTransformUndo(selectionDriven ? 'joint transform' : resizeOnly ? 'resize' : 'transform', this._gizmoUndoBefore, {
                    keepSuspended: !selectionDriven
                });
            }
            this._gizmoUndoBefore = null;
        }
        this._gizmoResizeStart = null;
        for (const target of targets) {
            this._releaseTransformEdit(target);
            target._suspendAmbientMotion = false;
        }
        hud?.destroy?.();
        hud?.el?.remove();
        releaseControlPicking?.();
        scaleLock?.dispose();
        controls.detach();
        controls.getHelper().removeFromParent();
        controls.dispose();
        flatlandAdapter?.proxy?.removeFromParent?.();
        groupProxy?.removeFromParent();
        jointProxy?.removeFromParent();
        const scene = this.grid.modules.get('core.scene');
        if (flatlandAdapter && !groupProxy) {
            this._syncPreviewMesh(entity, this._visibleTransform(entity));
            scene?.api?.refreshFlatlandPresentation?.(entity);
        }
        window.removeEventListener('keydown', this._onFreeTransformKeyDown, true);
        window.removeEventListener('keyup', this._onFreeTransformKeyUp, true);
    }

    // --- Mode chip: persistent indicator for click-driven modes ---
    _showModeChip(text) {
        this._modeChipText = text;
        this._syncModeChip();
    }

    _syncModeChip() {
        const text = this.showControlHints === false ? null : this._modeChipText;
        if (!text) {
            if (this._modeChip) this._modeChip.style.display = 'none';
            return;
        }
        if (!this._modeChip) {
            this._modeChip = document.createElement('div');
            this._modeChip.style.cssText =
                'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);' +
                'background:rgba(20,20,30,0.95);border:1px solid rgba(255,255,255,0.15);color:#eee;' +
                'border-radius:22px;padding:8px 16px;z-index:10001;font-family:Inter,sans-serif;' +
                'font-size:12px;box-shadow:0 8px 32px rgba(0,0,0,0.4);pointer-events:none;';
            document.body.appendChild(this._modeChip);
        }
        this._modeChip.textContent = text;
        this._modeChip.style.display = 'block';
    }

    _hideModeChip() {
        this._modeChipText = null;
        this._syncModeChip();
    }

    // True while the pointer is on (or dragging) a gizmo handle — world
    // click/drag/box-select handlers must stand down.
    _gizmoBusy() {
        const controls = this.freeTransform?.controls;
        return !!controls && (controls.dragging || !!controls.axis);
    }

    // --- Multi-Properties window: shared boolean controls for a selection ---
    _normalizeMultiEntityIds(entityIds) {
        return [...new Set((Array.isArray(entityIds) ? entityIds : [])
            .map((id) => String(id || ''))
            .filter(Boolean))]
            .sort((a, b) => a.localeCompare(b));
    }

    _showMultiProperties(targets, x, y) {
        if (!this.windowManager) return null;
        const entityIds = this._normalizeMultiEntityIds(
            (Array.isArray(targets) ? targets : []).map((entity) => entity?.id)
        );
        if (entityIds.length < 2) return null;

        const selectionKey = entityIds.join('\u0000');
        const existing = [...this.windowManager.windows].find((win) =>
            win.kind === 'multi-entity-properties'
            && this._normalizeMultiEntityIds(win.params?.entityIds).join('\u0000') === selectionKey);
        if (existing) {
            existing.activate?.();
            return existing;
        }

        const params = { entityIds };
        const options = this._buildMultiPropertiesOptions(entityIds, params);
        return this.windowManager.create({
            ...options,
            x, y,
            kind: 'multi-entity-properties',
            params
        });
    }

    _multiPropertiesTitle(count) {
        if (!count) return 'Multi-Properties — Unavailable objects';
        return `Multi-Properties — ${count} Object${count === 1 ? '' : 's'}`;
    }

    _refreshMultiPropertiesWindows(entityId = null) {
        for (const win of [...(this.windowManager?.windows || [])]) {
            if (win.kind !== 'multi-entity-properties') continue;
            const ids = this._normalizeMultiEntityIds(win.params?.entityIds);
            if (entityId !== null && !ids.includes(String(entityId))) continue;
            win.refresh?.();
        }
    }

    _getMultiPropertyTargets(entityIds) {
        const entities = this.grid.modules.get('core.entities');
        return this._normalizeMultiEntityIds(entityIds)
            .map((id) => entities?.api?.get?.(id))
            .filter((entity) => entity
                && entity.type !== 'core:avatar'
                && !entity.isUnavailableType);
    }

    _buildMultiPropertiesOptions(entityIds, paramsRef = null) {
        const params = paramsRef || { entityIds: this._normalizeMultiEntityIds(entityIds) };
        params.entityIds = this._normalizeMultiEntityIds(params.entityIds || entityIds);
        const content = document.createElement('div');
        content.style.cssText = 'display:flex;flex-direction:column;gap:10px;min-height:0;';

        const render = (win = null) => {
            const targets = this._getMultiPropertyTargets(params.entityIds);
            win?.setTitle?.(this._multiPropertiesTitle(targets.length));
            content.replaceChildren();

            if (!targets.length) {
                const unavailable = document.createElement('div');
                unavailable.style.cssText =
                    'padding:28px 16px;text-align:center;color:#cbd5e1;border:1px dashed #475569;' +
                    'border-radius:8px;background:rgba(15,23,42,.55);';
                const title = document.createElement('strong');
                title.textContent = 'The selected objects are no longer available';
                title.style.cssText = 'display:block;color:#f8fafc;margin-bottom:7px;';
                const detail = document.createElement('span');
                detail.textContent = 'This window will reconnect if any of them return.';
                detail.style.cssText = 'font-size:11px;color:#94a3b8;';
                unavailable.append(title, detail);
                content.appendChild(unavailable);
                return;
            }

            const editable = targets.filter((entity) => this._canLocally(
                'entity:modify', entity.data?.owner, entity.data?.mutationAccess));
            const shared = SHARED_TOGGLE_DEFINITIONS.filter((definition) =>
                targets.every((entity) => definition.applies(entity)));

            const intro = document.createElement('div');
            intro.style.cssText =
                'padding:9px 10px;border-radius:6px;background:rgba(99,102,241,.12);' +
                'border:1px solid rgba(129,140,248,.2);color:#cbd5e1;font-size:11px;line-height:1.45;';
            const missing = params.entityIds.length - targets.length;
            intro.textContent = editable.length === targets.length
                ? `Editing ${targets.length} selected objects. Mixed values are shown until you choose a setting.`
                : `${editable.length} of ${targets.length} available objects can be edited. Mixed values are shown until you choose a setting.`;
            if (missing > 0) {
                intro.textContent += ` ${missing} selected object${missing === 1 ? ' is' : 's are'} unavailable.`;
            }
            content.appendChild(intro);

            // Combined geometry cost of the selection. Rendered here rather
            // than per object because that is the number a user checks before
            // duplicating or importing a group.
            const totals = targets.reduce((sum, target) => {
                const stats = collectGeometryStats(target.mesh);
                sum.triangles += stats.triangles;
                sum.vertices += stats.vertices;
                sum.splats += stats.splats;
                sum.meshes += stats.meshes;
                sum.objects += stats.objects;
                sum.truncated ||= stats.truncated;
                return sum;
            }, { triangles: 0, vertices: 0, splats: 0, meshes: 0, objects: 0, truncated: false });
            if (totals.objects > 0) {
                const geometry = document.createElement('div');
                geometry.textContent =
                    `${totals.truncated ? '≈ ' : ''}${formatGeometryCount(totals.triangles)} triangles · ` +
                    `${formatGeometryCount(totals.vertices)} vertices · ` +
                    `${formatGeometryCount(totals.meshes)} mesh${totals.meshes === 1 ? '' : 'es'}` +
                    (totals.splats > 0
                        ? ` · ${formatGeometryCount(totals.splats)} splats`
                        : '');
                if (totals.truncated) {
                    geometry.title = 'Approximate partial count: at least one object exceeded the geometry scan limit';
                }
                geometry.style.cssText =
                    'padding:8px 10px;border-radius:6px;background:rgba(255,255,255,.035);' +
                    'border:1px solid rgba(255,255,255,.09);color:#cbd5e1;font-size:11px;';
                content.appendChild(geometry);
            }

            if (!shared.length) {
                const empty = document.createElement('div');
                empty.textContent = 'These objects do not share any editable toggles.';
                empty.style.cssText = 'padding:18px 8px;text-align:center;color:#94a3b8;';
                content.appendChild(empty);
                return;
            }

            for (const definition of shared) {
                const values = targets.map((entity) => definition.read(entity));
                const first = values[0];
                const mixed = values.some((value) => value !== first);

                const row = document.createElement('label');
                row.style.cssText =
                    'display:flex;align-items:center;gap:10px;padding:8px 9px;border-radius:6px;' +
                    'border:1px solid rgba(255,255,255,.09);background:rgba(255,255,255,.035);';

                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.checked = mixed ? false : first;
                checkbox.indeterminate = mixed;
                checkbox.disabled = editable.length === 0;
                checkbox.title = definition.description;
                checkbox.setAttribute('aria-label', `${definition.label} for ${targets.length} selected objects`);
                checkbox.setAttribute('aria-checked', mixed ? 'mixed' : String(first));
                checkbox.addEventListener('change', () => {
                    this._setSharedToggleForEntities(
                        params.entityIds,
                        definition.key,
                        checkbox.checked
                    );
                });

                const copy = document.createElement('span');
                copy.style.cssText = 'display:flex;flex:1;min-width:0;flex-direction:column;gap:2px;';
                const label = document.createElement('strong');
                label.textContent = definition.label;
                label.style.cssText = 'color:#f1f5f9;font-size:12px;font-weight:600;';
                const detail = document.createElement('span');
                detail.textContent = mixed ? `${definition.description} · Mixed` : definition.description;
                detail.style.cssText = `font-size:10px;color:${mixed ? '#fbbf24' : '#94a3b8'};`;
                copy.append(label, detail);
                row.append(checkbox, copy);
                content.appendChild(row);
            }
        };
        render();

        return {
            title: this._multiPropertiesTitle(this._getMultiPropertyTargets(params.entityIds).length),
            content,
            width: 370,
            height: 430,
            resizable: true,
            minWidth: 300,
            minHeight: 220,
            refresh: (win) => render(win)
        };
    }

    // --- Authored data properties ---
    // The properties pane writes straight onto entity.data. History records the
    // keys an edit touched, so undo can put them back the same way the pane
    // wrote them: live value, folder-child metadata, runtime hook, commit.
    _captureFolderChildReference(entity) {
        const entities = this.grid.modules.get('core.entities');
        const path = [];
        const seen = new Set();
        let current = entity;
        while (current.data?.parentDir) {
            if (seen.has(current.id)) return null;
            seen.add(current.id);
            const parent = entities?.api?.get?.(current.data.parentDir);
            if (!parent?.children?.some?.((child) => child.cid === current.data.childId)) return null;
            path.unshift(current.data.childId);
            current = parent;
        }
        return path.length ? { rootId: current.id, path } : null;
    }

    _resolveFolderChildReference(reference) {
        if (!reference) return null;
        const entities = this.grid.modules.get('core.entities');
        const root = entities?.api?.get?.(reference.rootId);
        let children = root?.children;
        let entity = root;
        let meta;
        for (const cid of reference.path) {
            meta = children?.find?.((child) => child.cid === cid);
            if (!meta) return null;
            const parentId = entity?.id;
            entity = entity?.childEntities?.map((id) => entities.api.get(id)).find((child) =>
                child?.data?.parentDir === parentId && child.data.childId === cid);
            children = meta.children;
        }
        return { root, meta, entity };
    }

    _captureAuthoredProperties(entities, keys) {
        return entities.map((entity) => ({
            id: entity.id,
            folderChild: this._captureFolderChildReference(entity),
            values: keys.map((key) => ({
                key,
                hasValue: Object.prototype.hasOwnProperty.call(entity.data || {}, key),
                value: cloneAuthoredValue(entity.data?.[key])
            }))
        }));
    }

    _applyAuthoredProperties(snapshots) {
        const entities = this.grid.modules.get('core.entities');
        const refreshIds = new Set(snapshots.map(({ id }) => id));
        this._applyingSharedToggle = (this._applyingSharedToggle || 0) + 1;
        try {
            for (const snapshot of snapshots) {
                let entity = entities?.api?.get?.(snapshot.id);
                if (!entity) {
                    // Collapse destroys transient IDs, including nested folders.
                    // Resolve the durable CID path from the tracked root, then
                    // update its current view if the folder has reopened.
                    const target = this._resolveFolderChildReference(snapshot.folderChild);
                    if (!target) continue;
                    entity = target.entity;
                    if (!entity) {
                        for (const { key, hasValue, value } of snapshot.values) {
                            if (hasValue) target.meta[key] = cloneAuthoredValue(value);
                            else delete target.meta[key];
                        }
                        if (snapshot.values.some(({ key }) => PRESENTATION_MOTION_KEYS.has(key))) {
                            target.meta[PRESENTATION_EPOCH_FIELD] = this._presentationEpochNow();
                        }
                        target.root._commitRoot?.();
                        refreshIds.add(target.root.id);
                        continue;
                    }
                }
                this._writeAuthoredProperties(entity, snapshot.values);
                refreshIds.add(entity.id);
            }
        } finally {
            this._applyingSharedToggle--;
        }
        this._refreshAuthoredPropertyInspectors(
            [...refreshIds],
            {
                allTabs: snapshots.some(({ values }) =>
                    values.some(({ key }) => key === 'visible'))
            }
        );
    }

    // Push one history entry for an authored-property edit. `before` comes from
    // _captureAuthoredProperties ahead of the edit; the after state is read back
    // from the entities now, and an edit that changed nothing is dropped.
    _pushAuthoredPropertyUndo(label, before) {
        const entities = this.grid.modules.get('core.entities');
        const live = before
            .map((snapshot) => entities?.api?.get?.(snapshot.id))
            .filter(Boolean);
        if (live.length !== before.length) return false;
        const after = this._captureAuthoredProperties(
            live, before[0]?.values.map(({ key }) => key) || []);
        if (JSON.stringify(before) === JSON.stringify(after)) return false;
        this._pushWorldUndo({
            label,
            undo: () => this._applyAuthoredProperties(before),
            redo: () => this._applyAuthoredProperties(after)
        }, { entityIds: before.map(s => s.id) });
        return true;
    }

    // Write a batch of authored keys onto one entity. Batched rather than
    // per-key because a single edit can touch several (colour and alpha), and
    // each key committed on its own would be a separate persist and broadcast.
    _writeAuthoredProperties(entity, values, { reason = 'properties' } = {}) {
        if (!entity?.data || !values.length) return;
        let restartsPresentation = false;
        for (const { key, hasValue, value } of values) {
            if (hasValue) entity.data[key] = cloneAuthoredValue(value);
            else delete entity.data[key];
            if (PRESENTATION_MOTION_KEYS.has(key)) restartsPresentation = true;
        }
        if (restartsPresentation) {
            entity.data[PRESENTATION_EPOCH_FIELD] = this._presentationEpochNow();
        }

        for (const { key } of values) this._applyAuthoredPropertyRuntime(entity, key);

        // Expanded-folder children are transient. Store their authored value
        // on the durable child metadata and commit the containing folder.
        const entities = this.grid.modules.get('core.entities');
        const parent = entity.data.parentDir
            ? entities?.api?.get?.(entity.data.parentDir)
            : null;
        const meta = parent?.children?.find?.((child) => child.cid === entity.data.childId);
        if (meta) {
            for (const { key, hasValue, value } of values) {
                if (hasValue) meta[key] = cloneAuthoredValue(value);
                else delete meta[key];
            }
            if (restartsPresentation) {
                meta[PRESENTATION_EPOCH_FIELD] = entity.data[PRESENTATION_EPOCH_FIELD];
            }
            parent._commitRoot?.();
            this.grid.modules.emit?.('entity:changed', { id: entity.id, entity, reason });
            return;
        }

        // A patch is built from the keys present in entity.data, so restoring
        // "this object never had the key" needs the default stated explicitly
        // or the persisted value outlives the undo.
        let propertyOverrides;
        for (const { key, hasValue, defaultValue } of values) {
            if (hasValue) continue;
            const fallback = defaultValue !== undefined
                ? defaultValue
                : AUTHORED_PROPERTY_DEFAULTS[key];
            if (fallback === undefined) continue;
            propertyOverrides ||= {};
            propertyOverrides[key] = fallback;
        }
        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id, {
            propertyOverrides
        });
    }

    _captureSharedToggleSnapshots(targets, key) {
        return targets.map((entity) => ({
            id: entity.id,
            key,
            hasValue: Object.prototype.hasOwnProperty.call(entity.data || {}, key),
            value: entity.data?.[key]
        }));
    }

    _setSharedToggleForEntities(entityIds, key, value) {
        const definition = SHARED_TOGGLE_DEFINITIONS.find((candidate) => candidate.key === key);
        if (!definition) return false;
        const targets = this._getMultiPropertyTargets(entityIds).filter((entity) =>
            definition.applies(entity)
            && this._canLocally(
                'entity:modify', entity.data?.owner, entity.data?.mutationAccess));
        if (!targets.length) return false;

        const before = this._captureSharedToggleSnapshots(targets, key);
        this._applyingSharedToggle = (this._applyingSharedToggle || 0) + 1;
        try {
            for (const entity of targets) {
                this._writeSharedToggle(entity, definition, {
                    hasValue: true,
                    value: value === true
                });
            }
        } finally {
            this._applyingSharedToggle--;
        }

        const after = this._captureSharedToggleSnapshots(targets, key);
        if (JSON.stringify(before) === JSON.stringify(after)) return false;
        this.history.push({
            label: `mass edit ${definition.label.toLowerCase()}`,
            undo: () => this._applySharedToggleSnapshots(before),
            redo: () => this._applySharedToggleSnapshots(after)
        });
        this._refreshAuthoredPropertyInspectors(
            targets.map((entity) => entity.id),
            { allTabs: definition.key === 'visible' }
        );
        return true;
    }

    _applySharedToggleSnapshots(snapshots) {
        const entities = this.grid.modules.get('core.entities');
        this._applyingSharedToggle = (this._applyingSharedToggle || 0) + 1;
        try {
            for (const snapshot of snapshots) {
                const entity = entities?.api?.get?.(snapshot.id);
                const definition = SHARED_TOGGLE_DEFINITIONS.find(
                    (candidate) => candidate.key === snapshot.key);
                if (!entity || !definition) continue;
                this._writeSharedToggle(entity, definition, snapshot);
            }
        } finally {
            this._applyingSharedToggle--;
        }
        this._refreshAuthoredPropertyInspectors(
            snapshots.map(({ id }) => id),
            { allTabs: snapshots.some(({ key }) => key === 'visible') }
        );
    }

    _refreshAuthoredPropertyInspectors(entityIds, { allTabs = false } = {}) {
        const unique = [...new Set(entityIds.map(String))];
        for (const id of unique) {
            this._refreshPropertiesWindows(id, allTabs ? null : 'Properties');
        }
        this._refreshMultiPropertiesWindows();
    }

    _writeSharedToggle(entity, definition, snapshot) {
        this._writeAuthoredProperties(
            entity,
            [{
                key: definition.key,
                hasValue: snapshot.hasValue,
                value: snapshot.value === true,
                // Shared toggles carry their own default: the multi-select
                // window offers keys the general table need not know about.
                defaultValue: definition.defaultValue
            }],
            { reason: 'shared-properties' }
        );
    }

    _presentationEpochNow() {
        const shared = this.grid.modules.get('core.components')?.api
            ?.getSharedPresentationTime?.();
        if (shared?.synchronized === true
            && Number.isFinite(Number(shared.time))) {
            return Math.min(
                Number.MAX_SAFE_INTEGER,
                Math.max(0, Math.floor(Number(shared.time) * 1000))
            );
        }
        const network = this.grid.modules.get('core.network')?.api;
        const now = Number(network?.getNetworkTime?.(Date.now()));
        return Number.isFinite(now) && now >= 0
            ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(now))
            : Date.now();
    }

    _applyAuthoredPropertyRuntime(entity, key) {
        const files = this.grid.modules.get('core.files');
        if (key === 'visible') {
            const applied = this.grid.modules.get('core.spaces')?.api
                ?.refreshEntityVisibility?.(entity.id);
            if (!applied && entity.mesh) {
                entity.mesh.visible = entity.data.visible !== false;
            }
        } else if (key === 'bob' && entity.data.bob !== true) {
            entity.mesh?.position?.copy?.(entity.position);
        } else if (key === 'wireframe') {
            entity.applyWireframe?.();
        } else if (key === 'showNameTag') {
            entity.nameTag?.update?.(entity);
        } else if (key === 'showModel') {
            entity.applyModelVisibility?.();
        } else if (key === 'loopAnimation') {
            const applied = files?.api?.applyAnimationLoop?.(entity.id);
            if (!applied) entity.applyAnimationLoop?.();
        } else if (key === 'autoplay') {
            const applied = files?.api?.applyAutoplay?.(entity.id);
            if (!applied) entity.applyAutoplay?.();
        } else if (key === 'showBezel') {
            const applied = files?.api?.applyBezelVisibility?.(entity.id);
            if (!applied) entity.applyBezelVisibility?.();
        } else if (key === 'color' || key === 'opacity') {
            this._applyEntityAppearance(entity);
        } else if (key === 'volume') {
            entity.applyVolume?.();
        } else if (key === 'playbackRate') {
            const applied = files?.api?.applyPlaybackRate?.(entity.id);
            if (!applied) entity.applyPlaybackRate?.();
        } else if (key === 'animationSpeed') {
            files?.api?.applyAnimationSpeed?.(entity.id);
        }
        // Motion flags, rotation speed and the double-click action are read
        // where they are used, so writing the data is all they need.
    }

    // Appearance is authored as data.color with an optional data.opacity.
    // Entity.applyStoredAppearance owns the material traversal: it resolves
    // alpha out of an #RRGGBBAA colour when no separate opacity was authored,
    // and remembers each material's original `transparent` in userData so a
    // restore back to fully opaque does not strand it in transparent mode.
    // forceOpacity, because an undo that removed data.opacity still has to
    // reset the materials rather than leave the edited alpha in place.
    _applyEntityAppearance(entity) {
        return entity?.applyStoredAppearance?.({ forceOpacity: true }) === true;
    }

    // --- Properties window: transform, color, animation flag ---
    _showProperties(entity, x, y, tab = null) {
        if (!this.windowManager) return;

        // One pinned inspector per object. Other objects get independent
        // windows; asking for the same object focuses its existing inspector.
        const existing = [...this.windowManager.windows]
            .filter((win) => win.kind === 'entity-properties' &&
                String(win.params?.entityId) === String(entity.id))
            .sort((a, b) => Number(!!a.entityId) - Number(!!b.entityId))[0];
        if (existing) {
            if (tab) existing.setTab?.(tab);
            existing.activate?.();
            return existing;
        }

        const params = { entityId: entity.id, tab: tab || 'Properties' };
        const options = this._buildPropertiesOptions(entity.id, params.tab, params);
        if (!options) return;

        return this.windowManager.create({
            ...options,
            x, y,
            kind: 'entity-properties',
            params
        });
    }

    _openFileDataProperties(entityId) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (entity?.type !== 'core:file') return;
        this._showProperties(
            entity,
            Math.max(20, Math.round(window.innerWidth / 2 - 170)),
            Math.max(40, Math.round(window.innerHeight / 2 - 240)),
            'Data'
        );
    }

    _propertiesWindowTitle(entity) {
        if (!entity) return 'Properties — Unavailable object';
        const rawType = String(entity.type || 'object');
        if (entity.isUnavailableType) {
            return `Properties — Unavailable ${rawType.slice(0, 96)}`;
        }
        const typeName = rawType.split(':')[1] || rawType;
        const fallback = typeName.charAt(0).toUpperCase() + typeName.slice(1);
        const name = this._normalizeDisplayLabel(entity.data?.displayLabel)
            || String(entity.data?.name || entity.data?.title || '').trim();
        return `Properties — ${name || fallback}`;
    }

    _registerPropertiesTransformSync(entityId, sync) {
        if (!entityId || typeof sync !== 'function') return () => {};
        if (!this._propertyTransformSyncs) this._propertyTransformSyncs = new Map();
        const id = String(entityId);
        let syncs = this._propertyTransformSyncs.get(id);
        if (!syncs) {
            syncs = new Set();
            this._propertyTransformSyncs.set(id, syncs);
        }
        syncs.add(sync);
        return () => {
            syncs.delete(sync);
            if (!syncs.size) this._propertyTransformSyncs.delete(id);
        };
    }

    _syncPropertiesTransformFields(entityIds) {
        if (!this._propertyTransformSyncs?.size || entityIds === null || entityIds === undefined) {
            return;
        }
        const ids = typeof entityIds === 'string' || typeof entityIds === 'number'
            ? [entityIds]
            : entityIds;
        for (const rawId of ids || []) {
            const syncs = this._propertyTransformSyncs.get(String(rawId));
            if (!syncs) continue;
            for (const sync of [...syncs]) sync();
        }
    }

    _refreshPropertiesWindows(entityId, tab = null) {
        for (const win of [...(this.windowManager?.windows || [])]) {
            if (win.kind !== 'entity-properties') continue;
            if (String(win.params?.entityId) !== String(entityId)) continue;
            if (tab && win.params?.tab !== tab) continue;
            win.refresh?.();
        }
    }

    // Leaving the Label field commits it in the middle of the click that left
    // it. Rebuilding the pane then would remove whatever was being clicked, so
    // every open copy is updated in place instead.
    _syncPropertiesLabels(entity) {
        const label = this._normalizeDisplayLabel(entity.data?.displayLabel);
        const name = this._propertiesWindowTitle(entity).replace('Properties — ', '');
        for (const win of [...(this.windowManager?.windows || [])]) {
            if (win.kind !== 'entity-properties') continue;
            if (String(win.params?.entityId) !== String(entity.id)) continue;
            const find = (selector) => win.body?.querySelector?.(selector);
            const input = find('.entity-properties-display-label');
            // Leave a label someone is typing in another copy alone.
            if (input && input !== document.activeElement && input.value !== label) input.value = label;
            const visible = entity.data?.visible !== false;
            find('.entity-properties-visibility-toggle')
                ?.setAttribute('aria-label', `${visible ? 'Hide' : 'Show'} ${name}`);
            const locked = entity.data?.movementLocked === true;
            find('.entity-properties-movement-lock-toggle')
                ?.setAttribute('aria-label', `${locked ? 'Unlock' : 'Lock'} movement for ${name}`);
        }
    }

    _syncPropertiesWindowTitles(entityId, entity = null) {
        const live = entity || this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        for (const win of [...(this.windowManager?.windows || [])]) {
            if (win.kind !== 'entity-properties') continue;
            if (String(win.params?.entityId) !== String(entityId)) continue;
            win.setTitle?.(this._propertiesWindowTitle(live));
        }
    }

    // Window-kind builder for a pinned object inspector. Missing targets keep
    // an understandable placeholder and reconnect if the same stable ID is
    // spawned again (undo, restore, or load-order differences).
    _buildPropertiesOptions(entityId, initialTab = null, paramsRef = null) {
        const params = paramsRef || { entityId, tab: initialTab || 'Properties' };
        const content = document.createElement('div');
        let disposeCurrentPane = () => {};
        let selectCurrentTab = null;
        let componentViewState = null;

        const render = (win = null) => {
            disposeCurrentPane();
            disposeCurrentPane = () => {};
            selectCurrentTab = null;
            content.replaceChildren();

            const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
            win?.setTitle?.(this._propertiesWindowTitle(entity));
            if (!entity) {
                const unavailable = document.createElement('div');
                unavailable.style.cssText =
                    'padding:28px 16px;text-align:center;color:#cbd5e1;border:1px dashed #475569;' +
                    'border-radius:8px;background:rgba(15,23,42,.55);';
                const title = document.createElement('strong');
                title.textContent = 'This object is no longer available';
                title.style.cssText = 'display:block;color:#f8fafc;margin-bottom:7px;';
                const detail = document.createElement('span');
                detail.textContent = 'This pinned window will reconnect if the object returns.';
                detail.style.cssText = 'font-size:11px;color:#94a3b8;';
                unavailable.append(title, detail);
                content.appendChild(unavailable);
                return;
            }

            // Tabs: the ordinary object is always the first/default surface;
            // attached capabilities remain independently organized below it.
            const tools = document.createElement('div');
            tools.style.cssText =
                'display:flex;justify-content:flex-end;align-items:center;gap:6px;flex-wrap:wrap;' +
                'margin-bottom:6px;';
            const visibilityButton = document.createElement('button');
            const isVisible = entity.data?.visible !== false;
            const canModify = this._canLocally(
                'entity:modify', entity.data?.owner, entity.data?.mutationAccess);
            visibilityButton.className = 'entity-properties-visibility-toggle';
            visibilityButton.type = 'button';
            visibilityButton.dataset.visible = String(isVisible);
            appendIconLabel(
                visibilityButton,
                isVisible ? 'visibilityOff' : 'visibility',
                isVisible ? 'Hide object' : 'Show object',
                { size: 16 }
            );
            visibilityButton.disabled = !canModify;
            visibilityButton.setAttribute(
                'aria-label',
                `${isVisible ? 'Hide' : 'Show'} ${this._propertiesWindowTitle(entity).replace('Properties — ', '')}`
            );
            visibilityButton.title = canModify
                ? `${isVisible ? 'Hide' : 'Show'} this object without removing it from the space`
                : 'You do not have permission to change this object';
            visibilityButton.style.cssText =
                'min-width:90px;padding:4px 9px;border-radius:5px;cursor:pointer;font:inherit;' +
                `border:1px solid ${isVisible ? '#4b5563' : '#3b82f6'};` +
                `background:${isVisible ? 'rgba(255,255,255,.04)' : 'rgba(59,130,246,.18)'};` +
                `color:${isVisible ? '#cbd5e1' : '#bfdbfe'};`;
            visibilityButton.addEventListener('click', () => {
                this._setSharedToggleForEntities([entity.id], 'visible', !isVisible);
            });

            const movementLocked = entity.data?.movementLocked === true;
            const movementLockControl = document.createElement('label');
            movementLockControl.className = 'entity-properties-movement-lock-control';
            movementLockControl.dataset.locked = String(movementLocked);
            movementLockControl.style.cssText =
                'display:inline-flex;align-items:center;gap:5px;min-height:27px;padding:3px 9px;' +
                'box-sizing:border-box;border-radius:5px;font:inherit;' +
                `border:1px solid ${movementLocked ? '#818cf8' : '#4b5563'};` +
                `background:${movementLocked ? 'rgba(99,102,241,.2)' : 'rgba(255,255,255,.04)'};` +
                `color:${movementLocked ? '#c7d2fe' : '#cbd5e1'};` +
                `cursor:${canModify ? 'pointer' : 'not-allowed'};` +
                `opacity:${canModify ? '1' : '.5'};`;
            const movementLockBox = document.createElement('input');
            movementLockBox.className = 'entity-properties-movement-lock-toggle';
            movementLockBox.type = 'checkbox';
            movementLockBox.checked = movementLocked;
            movementLockBox.disabled = !canModify;
            movementLockBox.style.cssText = 'margin:0;accent-color:#818cf8;cursor:inherit;';
            movementLockBox.setAttribute(
                'aria-label',
                `${movementLocked ? 'Unlock' : 'Lock'} movement for ${this._propertiesWindowTitle(entity).replace('Properties — ', '')}`
            );
            movementLockBox.title = canModify
                ? 'Prevent direct click-and-drag movement; Move and Transform tools remain available'
                : 'You do not have permission to change this object';
            movementLockBox.addEventListener('change', () => {
                this._setEntityMovementLocked(entity, movementLockBox.checked);
            });
            const movementLockLabel = document.createElement('span');
            movementLockLabel.textContent = 'Lock movement';
            movementLockControl.append(movementLockBox, movementLockLabel);
            if (entity.type !== 'core:avatar') {
                const surface = document.createElement('label');
                surface.style.cssText = 'display:inline-flex;align-items:center;gap:5px;min-height:27px;padding:0 9px;';
                surface.title = 'Drag here to box-select. Skip this object and anything hidden behind its opaque surface.';
                const checkbox = document.createElement('input');
                checkbox.className = 'entity-properties-selection-surface-toggle';
                checkbox.type = 'checkbox';
                checkbox.checked = entity.data?.selectionSurface === true;
                checkbox.disabled = !canModify;
                checkbox.style.cssText = 'margin:0;accent-color:#818cf8;';
                checkbox.addEventListener('change', () => {
                    this._setSharedToggleForEntities([entity.id], 'selectionSurface', checkbox.checked);
                });
                const surfaceLabel = document.createElement('span');
                surfaceLabel.textContent = 'Selection surface';
                surface.append(checkbox, surfaceLabel);
                tools.append(visibilityButton, movementLockControl, surface);
            }

            const tabBar = document.createElement('div');
            tabBar.style.cssText = 'display:flex;gap:2px;margin-bottom:10px;border-bottom:1px solid #444;';
            const pane = document.createElement('div');
            content.append(tools, tabBar, pane);
            const avatar = entity.type === 'core:avatar';
            const panes = avatar ? {
                Properties: () => buildAvatarProperties(this, entity, 'Properties'),
                Avatar: () => buildAvatarProperties(this, entity, 'Avatar'),
                Profile: () => buildAvatarProperties(this, entity, 'Profile')
            } : entity.isUnavailableType
                ? { Info: () => this._buildInfoPane(entity) }
                : { Properties: () => this._buildPropertiesPane(entity) };
            if (!avatar && !entity.data?.transient) {
                panes.Access = () => this._buildObjectAccessPane(entity);
            }
            if (!avatar && !entity.isUnavailableType) {
                panes.Components = () => this._buildComponentsPane(entity, componentViewState);
                panes.Info = () => this._buildInfoPane(entity);
                if (entity.type === 'core:file') {
                    panes.Data = () => createFileDataView(this.grid, entity.id);
                }
            }

            disposeCurrentPane = () => {
                const current = pane.firstElementChild;
                componentViewState = current?._captureComponentEditorState?.()
                    || componentViewState;
                current?._disposeFileDataView?.();
                current?._disposeComponentEditor?.();
                current?._disposePropertyEdits?.();
            };
            const tabs = new Map();
            const persistSelectedTab = () => {
                const win = [...(this.windowManager?.windows || [])].find((candidate) =>
                    candidate.kind === 'entity-properties' && candidate.params === params);
                if (!win?.entityId || !win.ownsEntity) return;
                const anchor = this.grid.modules.get('core.entities')?.api?.get?.(win.entityId);
                if (!anchor?.data) return;
                if (!anchor.data.params || typeof anchor.data.params !== 'object') {
                    anchor.data.params = {};
                }
                anchor.data.params.tab = params.tab;
                this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(anchor.id);
            };
            const defaultPane = entity.isUnavailableType ? 'Info' : 'Properties';
            const select = (name, { persist = false } = {}) => {
                const selected = panes[name] ? name : defaultPane;
                for (const [tabName, btn] of tabs) {
                    const active = tabName === selected;
                    btn.style.color = active ? '#fff' : '#999';
                    btn.style.borderBottomColor = active ? '#6366f1' : 'transparent';
                }
                disposeCurrentPane();
                pane.replaceChildren(panes[selected]());
                params.tab = selected;
                if (persist) persistSelectedTab();
            };
            selectCurrentTab = select;
            for (const name of Object.keys(panes)) {
                const btn = document.createElement('button');
                btn.textContent = name;
                btn.style.cssText =
                    'flex:1;background:none;border:none;color:#999;padding:4px 8px;cursor:pointer;' +
                    'font:inherit;border-bottom:2px solid transparent;margin-bottom:-1px;';
                btn.addEventListener('click', () => select(name, { persist: true }));
                tabs.set(name, btn);
                tabBar.appendChild(btn);
            }
            select(panes[params.tab] ? params.tab : (panes[initialTab] ? initialTab : defaultPane));
        };
        render();

        const setTab = (name) => {
            params.tab = name;
            selectCurrentTab?.(name, { persist: true });
        };
        const initialEntity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);

        // Spawn tall (viewport-capped in create()) so future rows scroll
        // inside the body instead of growing the window; resizable down to
        // a floor that keeps the tab bar and a few rows usable.
        return {
            title: this._propertiesWindowTitle(initialEntity),
            content,
            width: 390,
            height: 480,
            resizable: true,
            minWidth: 300,
            minHeight: 240,
            onDispose: () => disposeCurrentPane(),
            refresh: (win) => render(win),
            setTab
        };
    }

    _collectObjectAccessIdentities(objectOwner) {
        const users = this.grid.modules.get('core.users');
        const presence = this.grid.modules.get('core.presence');
        const identities = new Map();
        const add = (record = {}, fallbackName = '') => {
            const publicKey = record.publicKey;
            if (!publicKey || publicKey === objectOwner) return;
            const known = identities.get(publicKey) || {};
            identities.set(publicKey, {
                ...known,
                ...record,
                name: record.alias || record.name || record.presence?.name
                    || known.name || fallbackName || `${publicKey.slice(0, 12)}…`
            });
        };
        // Last-known names first; live sources are added after and win.
        for (const peer of users?.api?.getKnownPeers?.() || []) {
            if (peer?.name) add(peer);
        }
        for (const friend of users?.api?.getFriends?.() || []) add(friend, 'Friend');
        for (const user of users?.api?.getRemoteUsers?.() || []) add(user, 'Connected user');
        for (const remote of presence?.api?.getRemotePresences?.() || []) add(remote);
        return identities;
    }

    _buildObjectAccessPane(entity) {
        const pane = document.createElement('div');
        pane.className = 'entity-object-access-pane';
        const access = normalizeObjectMutationAccess(entity.data?.mutationAccess);
        const canManage = this._canLocally(
            'entity:permissions', entity.data?.owner, access);
        const identities = this._collectObjectAccessIdentities(entity.data?.owner);

        const notice = document.createElement('div');
        notice.style.cssText =
            'padding:9px 10px;margin-bottom:12px;border-radius:7px;' +
            'background:rgba(99,102,241,.12);border:1px solid rgba(129,140,248,.22);' +
            'color:#cbd5e1;font-size:11px;line-height:1.45;';
        notice.textContent =
            'Controls who can edit or delete this object. It does not hide object data or file bytes already synchronized to a peer.';
        pane.appendChild(notice);

        const commit = (raw) => {
            entity.data.mutationAccess = normalizeObjectMutationAccess(raw);
            this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
            this._refreshPropertiesWindows(entity.id);
        };

        const label = document.createElement('label');
        label.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-bottom:10px;';
        const labelText = document.createElement('span');
        labelText.textContent = 'Who can change this object';
        labelText.style.cssText = 'color:#cbd5e1;font-size:11px;font-weight:600;';
        const mode = document.createElement('select');
        mode.className = 'entity-object-access-mode';
        mode.disabled = !canManage;
        mode.style.cssText =
            'width:100%;box-sizing:border-box;background:#222;color:#eee;border:1px solid #555;' +
            'border-radius:5px;padding:6px 8px;font:inherit;';
        for (const [value, text] of [
            [ObjectMutationMode.INHERIT, 'Inherit layer rules'],
            [ObjectMutationMode.OWNER, 'Only the object owner'],
            [ObjectMutationMode.LAYER_EDITORS, 'Layer editors'],
            [ObjectMutationMode.SPECIFIC, 'Specific people']
        ]) {
            mode.appendChild(new Option(text, value));
        }
        mode.value = access.mode;
        mode.addEventListener('change', () => commit({
            mode: mode.value,
            users: access.users
        }));
        label.append(labelText, mode);
        pane.appendChild(label);

        const descriptions = {
            [ObjectMutationMode.INHERIT]:
                'Uses the layer role: Editors can change any object, while Viewers can change objects they own.',
            [ObjectMutationMode.OWNER]:
                'Only the object owner and the layer owner can change it.',
            [ObjectMutationMode.LAYER_EDITORS]:
                'The object owner, layer Editors/Admins, and the layer owner can change it.',
            [ObjectMutationMode.SPECIFIC]:
                'The object owner, selected people, and the layer owner can change it.'
        };
        const description = document.createElement('div');
        description.className = 'entity-object-access-description';
        description.textContent = descriptions[access.mode];
        description.style.cssText =
            'margin-bottom:12px;color:#94a3b8;font-size:10px;line-height:1.4;';
        pane.appendChild(description);

        if (access.mode === ObjectMutationMode.SPECIFIC) {
            const list = document.createElement('div');
            list.className = 'entity-object-access-users';
            list.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-bottom:10px;';
            if (!access.users.length) {
                const empty = document.createElement('div');
                empty.textContent = 'No collaborators yet.';
                empty.style.cssText =
                    'padding:9px;border:1px dashed #475569;border-radius:6px;color:#94a3b8;font-size:11px;';
                list.appendChild(empty);
            }
            for (const publicKey of access.users) {
                const identity = identities.get(publicKey);
                const row = document.createElement('div');
                row.style.cssText =
                    'display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:6px;' +
                    'background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.08);';
                const info = document.createElement('span');
                info.style.cssText = 'display:flex;flex:1;min-width:0;flex-direction:column;gap:2px;';
                const name = document.createElement('strong');
                name.textContent = identity?.name || `${publicKey.slice(0, 12)}…`;
                name.style.cssText = 'color:#f1f5f9;font-size:11px;';
                const key = document.createElement('span');
                key.textContent = publicKey;
                key.title = publicKey;
                key.style.cssText =
                    'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#64748b;' +
                    'font:9px ui-monospace,SFMono-Regular,Menlo,monospace;';
                info.append(name, key);
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.textContent = 'Remove';
                remove.disabled = !canManage;
                remove.style.cssText =
                    'padding:4px 7px;border-radius:4px;border:1px solid #7f1d1d;' +
                    'background:rgba(127,29,29,.18);color:#fecaca;font:inherit;cursor:pointer;';
                remove.addEventListener('click', () => commit({
                    mode: ObjectMutationMode.SPECIFIC,
                    users: access.users.filter((candidate) => candidate !== publicKey)
                }));
                row.append(info, remove);
                list.appendChild(row);
            }
            pane.appendChild(list);

            const known = document.createElement('select');
            known.className = 'entity-object-access-known';
            known.disabled = !canManage;
            known.style.cssText = mode.style.cssText + 'margin-bottom:6px;';
            known.appendChild(new Option('Choose a friend or connected user…', ''));
            for (const [publicKey, identity] of identities) {
                if (access.users.includes(publicKey)) continue;
                known.appendChild(new Option(
                    `${identity.name || publicKey.slice(0, 12)} · ${publicKey.slice(0, 10)}…`,
                    publicKey
                ));
            }

            const addRow = document.createElement('div');
            addRow.style.cssText = 'display:flex;gap:6px;';
            const input = document.createElement('input');
            input.className = 'entity-object-access-key';
            input.setAttribute('aria-label', 'Collaborator public key');
            input.placeholder = 'Or paste a public key';
            input.disabled = !canManage;
            input.style.cssText =
                'flex:1;min-width:0;box-sizing:border-box;background:#222;color:#eee;' +
                'border:1px solid #555;border-radius:5px;padding:6px 8px;font:inherit;';
            known.addEventListener('change', () => {
                if (known.value) input.value = known.value;
            });
            const add = document.createElement('button');
            add.type = 'button';
            add.textContent = 'Add';
            add.disabled = !canManage;
            add.style.cssText =
                'padding:6px 10px;border-radius:5px;border:1px solid #4f46e5;' +
                'background:rgba(79,70,229,.25);color:#e0e7ff;font:inherit;cursor:pointer;';
            add.addEventListener('click', () => {
                const publicKey = input.value?.trim();
                const next = normalizeObjectMutationAccess({
                    mode: ObjectMutationMode.SPECIFIC,
                    users: [...access.users, publicKey]
                });
                if (!publicKey || !next.users.includes(publicKey)) {
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        'Choose a person or enter a valid public key', 2500);
                    return;
                }
                commit(next);
            });
            addRow.append(input, add);
            pane.append(known, addRow);
        }

        if (!canManage) {
            const readOnly = document.createElement('div');
            readOnly.textContent = 'Only the object owner or layer owner can change this policy.';
            readOnly.style.cssText = 'margin-top:12px;color:#fbbf24;font-size:10px;line-height:1.4;';
            pane.appendChild(readOnly);
        }

        return pane;
    }

    _buildComponentsPane(entity, viewState = null) {
        const editor = new ComponentEditor(this.grid, {
            target: { kind: 'object', id: entity.id },
            targetKind: 'object',
            readOnly: !this._canLocally(
                'entity:modify', entity.data?.owner, entity.data?.mutationAccess),
            viewState
        });
        const pane = editor.build();
        pane._captureComponentEditorState = () => editor.getViewState();
        pane._disposeComponentEditor = () => editor.destroy();
        return pane;
    }

    // Properties tab: editable transform, color and behavior flags.
    _captureModelOrientationState(entity) {
        return {
            hasModelUpAxis: Object.prototype.hasOwnProperty.call(entity.data || {}, 'modelUpAxis'),
            modelUpAxis: entity.data?.modelUpAxis,
            rotation: {
                x: entity.rotation.x,
                y: entity.rotation.y,
                z: entity.rotation.z
            }
        };
    }

    _applyModelOrientationState(entityId, state) {
        const entities = this.grid.modules.get('core.entities');
        const entity = entities?.api?.get?.(entityId);
        if (!entity || entity.type !== 'core:file') return;

        if (state.hasModelUpAxis) {
            entity.data.modelUpAxis = normalizeModelUpAxis(state.modelUpAxis);
        } else {
            delete entity.data.modelUpAxis;
        }
        entity.rotation.set(state.rotation.x, state.rotation.y, state.rotation.z);
        entity.mesh?.rotation?.copy?.(entity.rotation);
        applyModelOrientationToEntity(entity);

        // Expanded-folder children are transient views. Mirror the setting to
        // their persisted metadata before committing the outer folder.
        const parent = entity.data.parentDir
            ? entities?.api?.get?.(entity.data.parentDir)
            : null;
        const meta = parent?.children?.find?.((child) => child.cid === entity.data.childId);
        if (meta) {
            if (state.hasModelUpAxis) meta.modelUpAxis = entity.data.modelUpAxis;
            else delete meta.modelUpAxis;
            parent._commitRoot?.();
        }
        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
    }

    _setModelUpAxis(entity, requested) {
        const before = this._captureModelOrientationState(entity);
        const next = {
            hasModelUpAxis: requested !== 'legacy',
            modelUpAxis: requested === 'legacy' ? undefined : normalizeModelUpAxis(requested),
            rotation: { ...before.rotation }
        };

        // Explicitly converting a legacy model absorbs the familiar pure
        // -90°/270° X correction when it exactly matches the new local axis.
        // More complex legacy transforms are left untouched rather than
        // guessing at user intent.
        if (!before.hasModelUpAxis && next.hasModelUpAxis) {
            const correction = getModelOrientationCorrection(
                entity.data?.mimeType,
                entity.data?.name,
                next.modelUpAxis
            );
            if (correction
                && anglesEquivalent(before.rotation.x, correction.x)
                && anglesEquivalent(before.rotation.y, 0)
                && anglesEquivalent(before.rotation.z, 0)) {
                next.rotation = { x: 0, y: 0, z: 0 };
            }
        }

        this._applyModelOrientationState(entity.id, next);
        const after = this._captureModelOrientationState(
            this.grid.modules.get('core.entities')?.api?.get?.(entity.id) || entity);
        if (JSON.stringify(before) === JSON.stringify(after)) return;
        this._pushWorldUndo({
            label: 'model orientation',
            undo: () => this._applyModelOrientationState(entity.id, before),
            redo: () => this._applyModelOrientationState(entity.id, after)
        }, { entityIds: [entity.id] });
    }

    _setEntityMovementLocked(entity, locked, { refresh = true } = {}) {
        if (!entity?.data || !this._canLocally(
            'entity:modify', entity.data.owner, entity.data.mutationAccess)) {
            return false;
        }

        const next = locked === true;
        if ((entity.data.movementLocked === true) === next) return true;
        const before = this._captureAuthoredProperties([entity], ['movementLocked']);
        entity.data.movementLocked = next;

        // Expanded-folder children are transient views. Mirror the lock into
        // their durable child record and commit the outer folder. An inspector
        // pinned to the child still needs its own refresh event.
        const entities = this.grid.modules.get('core.entities');
        const parent = entity.data.parentDir
            ? entities?.api?.get?.(entity.data.parentDir)
            : null;
        const meta = parent?.children?.find?.((child) => child.cid === entity.data.childId);
        if (meta) {
            if (next) meta.movementLocked = true;
            else delete meta.movementLocked;
            parent._commitRoot?.();
            this.grid.modules.emit?.('entity:changed', {
                id: entity.id,
                entity,
                reason: 'movement-lock'
            });
            this._pushAuthoredPropertyUndo(next ? 'lock movement' : 'unlock movement', before);
            if (refresh) this._refreshPropertiesWindows(entity.id);
            return true;
        }

        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
        this._pushAuthoredPropertyUndo(next ? 'lock movement' : 'unlock movement', before);
        if (refresh) this._refreshPropertiesWindows(entity.id);
        return true;
    }

    _buildPropertiesPane(entity) {
        const canModify = this._canLocally(
            'entity:modify', entity.data?.owner, entity.data?.mutationAccess);
        // Persists the layer (entity data included) and nudges peers with
        // the current transform.
        const commit = () => this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);

        // Expanded-folder children are transient views, so committing the entity
        // would drop the edit. Persist the authored value in the durable child
        // metadata and commit the outer folder; standalone objects use the normal
        // entity commit boundary.
        const commitChildAwareProperty = (key, value, defaultValue) => {
            entity.data[key] = value;
            const restartsPresentation = PRESENTATION_MOTION_KEYS.has(key);
            if (restartsPresentation) {
                entity.data[PRESENTATION_EPOCH_FIELD] = this._presentationEpochNow();
            }
            const entities = this.grid.modules.get('core.entities');
            const parent = entity.data.parentDir
                ? entities?.api?.get?.(entity.data.parentDir)
                : null;
            const meta = parent?.children?.find?.((child) => child.cid === entity.data.childId);
            if (!meta) {
                commit();
                return;
            }
            if (Object.is(value, defaultValue)) delete meta[key];
            else meta[key] = value;
            if (restartsPresentation) {
                meta[PRESENTATION_EPOCH_FIELD] = entity.data[PRESENTATION_EPOCH_FIELD];
            }
            parent._commitRoot?.();
        };

        const commitAppearance = () => {
            const entities = this.grid.modules.get('core.entities');
            const parent = entity.data.parentDir
                ? entities?.api?.get?.(entity.data.parentDir)
                : null;
            const meta = parent?.children?.find?.((child) => child.cid === entity.data.childId);
            if (!meta) {
                commit();
                return;
            }
            if (entity.data.color === undefined) delete meta.color;
            else meta.color = entity.data.color;
            if (entity.data.opacity === undefined || entity.data.opacity === null) {
                delete meta.opacity;
            } else {
                meta.opacity = entity.data.opacity;
            }
            parent._commitRoot?.();
        };

        const content = document.createElement('div');
        const displayedTransform = this._visibleTransform(entity);

        // Transform fields preview before they commit, so an edit can still be
        // open when the pane goes away. Removing a focused input fires no blur
        // or change, which would strand the edit — and with it the attachment
        // suspend it holds — so settlement is also registered with the pane's
        // disposal path (tab switch, window refresh, close, core.ui reload).
        const pendingFieldEdits = new Set();
        let disposeTransformSync = () => {};
        content._disposePropertyEdits = () => {
            disposeTransformSync();
            disposeTransformSync = () => {};
            for (const settle of [...pendingFieldEdits]) settle();
        };

        // Every authored-property edit made here is one history entry, so the
        // colour, motion and media settings undo like a move or a delete does.
        // A control that commits in one step wraps its handler; sliders and the
        // colour swatch preview continuously, so they open the snapshot at the
        // first preview and close it when the control settles — a whole drag
        // stays a single undo step. Settlement is registered with the pane's
        // disposal path for the same reason the transform fields are: a pane
        // removed mid-edit fires neither change nor blur.
        const undoableProperty = (label, keys, apply) => {
            const before = this._captureAuthoredProperties([entity], keys);
            apply();
            this._pushAuthoredPropertyUndo(label, before);
        };
        // `commit` is the control's own persist step. Settlement owns it rather
        // than the change handler, because the pane's disposal path settles
        // directly: a window refreshed, switched, closed, or unloaded mid-drag
        // fires neither change nor blur, and a preview that recorded history
        // without persisting would look edited but never reach the layer.
        // `resolveAbsent` supplies the effective value for a key the object does
        // not author yet, for settings that fall back to something visible (a
        // material's own colour) rather than to nothing.
        const livePropertyEdit = (label, keys, { commit: persist = null, resolveAbsent = null } = {}) => {
            let before = null;
            const settle = () => {
                if (!before) return;
                const snapshot = before;
                before = null;
                // Drop the registration first: persisting or pushing can refresh
                // this window, which disposes the pane re-entrantly.
                pendingFieldEdits.delete(settle);
                persist?.();
                this._pushAuthoredPropertyUndo(label, snapshot);
            };
            const open = () => {
                if (before) return;
                before = this._captureAuthoredProperties([entity], keys);
                if (resolveAbsent) {
                    for (const value of before[0].values) {
                        if (value.hasValue) continue;
                        value.hasValue = true;
                        value.value = resolveAbsent(value.key);
                    }
                }
                pendingFieldEdits.add(settle);
            };
            return { open, settle };
        };

        const addRow = (labelText, ...controls) => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;gap:4px;margin-bottom:8px;';
            const label = document.createElement('span');
            label.textContent = labelText;
            label.style.cssText = 'width:62px;flex-shrink:0;color:#bbb;';
            row.append(label, ...controls);
            content.appendChild(row);
            return row;
        };

        const transformFields = [];
        const formatTransformField = (group, value) => {
            if (group !== 'rotation') return String(+Number(value).toFixed(2));
            const degrees = Math.round(THREE.MathUtils.radToDeg(value));
            return String(((degrees % 360) + 360) % 360);
        };
        const numberInput = (value, step, title, onChange, transformField = null) => {
            const input = document.createElement('input');
            input.type = 'number';
            input.step = step;
            input.value = value;
            input.disabled = !canModify;
            input.title = title;
            input.style.cssText =
                'width:48px;box-sizing:border-box;background:#222;color:#eee;border:1px solid #555;' +
                'border-radius:3px;padding:2px 4px;';
            // Preview while the value is typed or stepped rather than making
            // the user commit before seeing anything. The undo snapshot is
            // taken at the first preview and released when the field commits,
            // so a run of arrow-key steps stays one undo entry.
            let pendingBefore = null;
            let previewing = false;
            const settle = () => {
                if (!pendingBefore) return;
                const before = pendingBefore;
                pendingBefore = null;
                // Drop the registration before committing: the commit can
                // refresh this window, which disposes the pane re-entrantly.
                pendingFieldEdits.delete(settle);
                this._pushTransformUndo('edit', before);
            };
            const preview = () => {
                const v = parseFloat(input.value);
                if (Number.isNaN(v)) return;
                previewing = true;
                try {
                    if (!pendingBefore) {
                        pendingBefore = this._beginTransformEdit([entity]);
                        pendingFieldEdits.add(settle);
                    }
                    onChange(v);
                } finally {
                    previewing = false;
                }
            };
            input.addEventListener('input', preview);
            input.addEventListener('change', () => {
                preview();
                settle();
            });
            // Losing focus without a change event (the value was typed back to
            // what it was) must still release the edit the preview opened.
            input.addEventListener('blur', settle);
            if (transformField) {
                input.className = 'entity-properties-transform-input';
                input.dataset.transformGroup = transformField.group;
                input.dataset.transformAxis = transformField.axis;
                transformFields.push({
                    input,
                    ...transformField,
                    isEditing: () => previewing || !!pendingBefore
                });
            }
            return enableNumberScrub(input, TRANSFORM_SCRUB[transformField?.group]);
        };

        const displayLabel = document.createElement('input');
        displayLabel.className = 'entity-properties-display-label';
        displayLabel.type = 'text';
        displayLabel.value = this._normalizeDisplayLabel(entity.data?.displayLabel);
        displayLabel.maxLength = DISPLAY_LABEL_MAX_LENGTH;
        displayLabel.placeholder = 'Optional object label';
        displayLabel.disabled = !canModify;
        displayLabel.title = canModify
            ? 'Custom label used by the Objects window and creator scripts'
            : 'You do not have permission to label this object';
        displayLabel.setAttribute('aria-label', 'Custom object label');
        displayLabel.style.cssText =
            'flex:1;min-width:0;box-sizing:border-box;background:#222;color:#eee;' +
            'border:1px solid #555;border-radius:3px;padding:2px 6px;font:inherit;';
        displayLabel.addEventListener('change', () => {
            const next = this._normalizeDisplayLabel(displayLabel.value);
            if (!this._setEntityDisplayLabel(entity, next)) {
                displayLabel.value = this._normalizeDisplayLabel(entity.data?.displayLabel);
                return;
            }
            displayLabel.value = next;
        });
        displayLabel.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') displayLabel.blur();
            event.stopPropagation();
        });
        addRow('Label', displayLabel);

        // Position
        addRow('Position', ...['x', 'y', 'z'].map((axis) =>
            numberInput(+displayedTransform.position[axis].toFixed(2), 0.5, axis.toUpperCase(), (v) => {
                entity.position[axis] = v;
            }, { group: 'position', axis })
        ));

        // Rotation (degrees, shown normalized to 0-360)
        addRow('Rotation °', ...['x', 'y', 'z'].map((axis) => {
            const deg = Math.round(THREE.MathUtils.radToDeg(displayedTransform.rotation[axis]));
            return numberInput(((deg % 360) + 360) % 360, 15, axis.toUpperCase(), (v) => {
                entity.rotation[axis] = THREE.MathUtils.degToRad(v);
            }, { group: 'rotation', axis });
        }));

        // Scale (per-axis; gizmo scaling can make it non-uniform)
        addRow('Scale', ...['x', 'y', 'z'].map((axis) =>
            numberInput(+displayedTransform.scale[axis].toFixed(2), 0.1, axis.toUpperCase(), (v) => {
                if (v > 0) entity.scale[axis] = v;
            }, { group: 'scale', axis })
        ));

        const syncTransformFields = () => {
            const transform = this._visibleTransform(entity);
            for (const { input, group, axis, isEditing } of transformFields) {
                if (isEditing() || document.activeElement === input) continue;
                const value = formatTransformField(group, transform[group][axis]);
                if (input.value !== value) input.value = value;
            }
        };
        disposeTransformSync = this._registerPropertiesTransformSync(
            entity.id,
            syncTransformFields
        );

        // Color (entities with a color in data or on their material)
        let meshColor = null;
        let meshOpacity = null;
        entity.mesh?.traverse?.((o) => {
            const materials = Array.isArray(o.material) ? o.material : [o.material];
            for (const material of materials) {
                if (meshColor === null && o.isMesh && material?.color) {
                    meshColor = material.color.getHex();
                    meshOpacity = Number.isFinite(Number(material.opacity))
                        ? Number(material.opacity)
                        : 1;
                }
            }
        });
        if (entity.data.color !== undefined || meshColor !== null) {
            const fallbackRgb = `#${((meshColor ?? 0) >>> 0).toString(16).padStart(6, '0')}`;
            const storedColor = typeof entity.data.color === 'string'
                ? splitSerializedColor(entity.data.color, fallbackRgb)
                : splitSerializedColor(
                    `#${((entity.data.color ?? meshColor) >>> 0).toString(16).padStart(6, '0')}`,
                    fallbackRgb
                );
            const rawOpacity = entity.data.opacity;
            const storedOpacity = Number(rawOpacity);
            const initialOpacity = rawOpacity !== null && rawOpacity !== undefined
                && Number.isFinite(storedOpacity)
                ? Math.min(1, Math.max(0, storedOpacity))
                : (typeof entity.data.color === 'string' && storedColor.alphaByte !== 255)
                    ? storedColor.alpha
                    : Math.min(1, Math.max(0, meshOpacity ?? 1));

            const color = document.createElement('input');
            color.type = 'color';
            color.value = storedColor.rgb;
            color.disabled = !canModify;
            color.setAttribute('aria-label', 'Object color');
            color.style.cssText = 'width:48px;height:24px;padding:0;border:1px solid #555;border-radius:3px;background:#222;cursor:pointer;';

            const alpha = document.createElement('input');
            alpha.type = 'range';
            alpha.min = '0';
            alpha.max = '100';
            alpha.step = '1';
            alpha.disabled = !canModify;
            alpha.setAttribute('aria-label', 'Object color alpha percent');
            alpha.title = 'Object color transparency';
            alpha.style.cssText = 'flex:1;min-width:72px;cursor:pointer;';

            const alphaNumber = document.createElement('input');
            alphaNumber.type = 'number';
            alphaNumber.min = '0';
            alphaNumber.max = '100';
            alphaNumber.step = '1';
            alphaNumber.disabled = !canModify;
            alphaNumber.setAttribute('aria-label', 'Object color alpha percent');
            alphaNumber.title = 'Object color alpha percentage';
            alphaNumber.style.cssText =
                'width:48px;flex-shrink:0;box-sizing:border-box;text-align:right;background:#222;' +
                'color:#eee;border:1px solid #555;border-radius:3px;padding:2px 4px;';

            const alphaUnit = document.createElement('span');
            alphaUnit.textContent = '%';
            alphaUnit.style.color = '#999';

            const syncAlpha = (value) => {
                const percent = Math.round(value * 100);
                // Never rewrite the control the edit is coming from: clamping a
                // half-typed number back into the field fights the keystroke.
                if (document.activeElement !== alpha) alpha.value = String(percent);
                if (document.activeElement !== alphaNumber) alphaNumber.value = String(percent);
            };
            // Appearance is an optional override: an object that never had one
            // still shows its material's colour. The history snapshot records
            // those effective values rather than an absent key, so undoing back
            // past the first colour edit restores what was on screen.
            const appearanceEdit = livePropertyEdit('object color', ['color', 'opacity'], {
                commit: () => commitAppearance(),
                resolveAbsent: (key) => (key === 'color'
                    ? (typeof entity.data.color === 'string' ? storedColor.rgb : (meshColor ?? 0))
                    : initialOpacity)
            });

            const applyAppearance = (rgb, opacity) => {
                appearanceEdit.open();
                const resolved = splitSerializedColor(serializeColor(rgb, opacity));
                // Existing primitive snapshots use a numeric RGB value. Keep
                // that shape (and preserve string-shaped custom entities) while
                // storing alpha separately for backwards-compatible reloads.
                entity.data.color = typeof entity.data.color === 'string'
                    ? resolved.rgb
                    : parseInt(resolved.rgb.slice(1), 16);
                entity.data.opacity = resolved.alpha;
                this._applyEntityAppearance(entity);
                syncAlpha(resolved.alpha);
            };

            syncAlpha(initialOpacity);

            // The colour swatch opens a native OS picker, which does not
            // reliably deliver `input` while the user is still moving around
            // inside it — the object would only take the colour finally chosen,
            // after clicking away. Poll the value for as long as the swatch is
            // active so the pick previews continuously; the loop ends on blur,
            // and self-terminates if the panel is rebuilt underneath it.
            let lastColorValue = color.value;
            let colorPoll = null;
            const applyPickedColor = () => {
                lastColorValue = color.value;
                applyAppearance(color.value, Number(alpha.value) / 100);
            };
            const pollColor = () => {
                if (!color.isConnected) {
                    colorPoll = null;
                    return;
                }
                if (color.value !== lastColorValue) applyPickedColor();
                colorPoll = requestAnimationFrame(pollColor);
            };
            const stopColorPoll = () => {
                if (colorPoll === null) return;
                cancelAnimationFrame(colorPoll);
                colorPoll = null;
            };
            // Settlement persists and closes the history entry the preview
            // opened, so a whole swatch session or alpha drag is one undo step.
            const settleAppearance = appearanceEdit.settle;
            color.addEventListener('focus', () => {
                lastColorValue = color.value;
                if (colorPoll === null) pollColor();
            });
            color.addEventListener('blur', () => {
                stopColorPoll();
                settleAppearance();
            });

            color.addEventListener('input', applyPickedColor);
            color.addEventListener('change', () => {
                applyPickedColor();
                stopColorPoll();
                settleAppearance();
            });
            alpha.addEventListener('input', () =>
                applyAppearance(color.value, Number(alpha.value) / 100));
            alpha.addEventListener('change', settleAppearance);
            alpha.addEventListener('blur', settleAppearance);
            alphaNumber.addEventListener('input', () => {
                const value = Number(alphaNumber.value);
                if (!Number.isFinite(value)) return;
                applyAppearance(color.value, Math.min(100, Math.max(0, value)) / 100);
            });
            alphaNumber.addEventListener('change', () => {
                const value = Number(alphaNumber.value);
                if (!Number.isFinite(value)) {
                    syncAlpha(entity.data.opacity ?? initialOpacity);
                    return;
                }
                applyAppearance(color.value, Math.min(100, Math.max(0, value)) / 100);
                settleAppearance();
            });
            alphaNumber.addEventListener('blur', settleAppearance);
            alphaNumber.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') alphaNumber.blur();
                event.stopPropagation();
            });
            addRow('Color', color, alpha, alphaNumber, alphaUnit);
        }

        // Volume: base level for media files (distance falloff applies on
        // top — this scales the whole proximity curve). 100 is normal; the
        // range extends to 500 for boosting quiet media (Web Audio gain).
        if (entity.type === 'core:file' && entity.isMediaFile?.()) {
            const volume = document.createElement('input');
            volume.type = 'range';
            volume.min = '0';
            volume.max = '500';
            volume.step = '5';
            volume.value = String(Math.round((entity.data.volume ?? 1) * 100));
            volume.disabled = !canModify;
            volume.style.cssText = 'flex:1;min-width:0;cursor:pointer;';
            volume.title = 'Playback volume — 100 is normal, above boosts up to 500 (before distance falloff)';

            // Tick at the normal level so the boost region reads as such.
            const ticksId = `volume-ticks-${entity.id}`;
            const ticks = document.createElement('datalist');
            ticks.id = ticksId;
            ticks.appendChild(new Option('', '100'));
            volume.setAttribute('list', ticksId);

            // Editable readout: the slider covers 0–500, but any value can
            // be typed in directly (no upper cap).
            const readout = document.createElement('input');
            readout.type = 'number';
            readout.min = '0';
            readout.step = '5';
            readout.disabled = !canModify;
            readout.title = 'Playback volume — 100 is normal, above boosts; type any value';
            readout.style.cssText =
                'width:52px;flex-shrink:0;box-sizing:border-box;text-align:right;background:#222;' +
                'border:1px solid #555;border-radius:3px;padding:2px 4px;font-variant-numeric:tabular-nums;';

            const currentPct = () => Math.max(0, Math.round((entity.data.volume ?? 1) * 100));
            const syncReadout = () => {
                const pct = currentPct();
                if (document.activeElement !== readout) readout.value = String(pct);
                readout.style.color = pct > 100 ? '#ffb300' : '#eee';
                if (document.activeElement !== volume) volume.value = String(Math.min(500, pct));
            };
            syncReadout();

            const volumeEdit = livePropertyEdit('volume', ['volume'], { commit });
            const setVolume = (pct) => {
                volumeEdit.open();
                entity.data.volume = Math.max(0, pct) / 100;
                entity.applyVolume?.();
                syncReadout();
            };
            volume.addEventListener('input', () => setVolume(parseFloat(volume.value)));
            volume.addEventListener('change', volumeEdit.settle);
            volume.addEventListener('blur', volumeEdit.settle);
            readout.addEventListener('input', () => {
                const pct = parseFloat(readout.value);
                if (Number.isFinite(pct)) setVolume(pct);
            });
            readout.addEventListener('change', () => {
                const pct = parseFloat(readout.value);
                if (Number.isFinite(pct)) setVolume(pct);
                else syncReadout();
                volumeEdit.settle();
            });
            readout.addEventListener('blur', volumeEdit.settle);
            readout.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') readout.blur();
                e.stopPropagation(); // keep typing away from world hotkeys
            });
            addRow('Volume', volume, readout, ticks);
        }

        // Media transport rate is authored like loop/volume, while the active
        // playback runtime re-anchors it on the shared network clock.
        if (entity.type === 'core:file' && entity.isMediaFile?.()) {
            const speed = document.createElement('input');
            speed.type = 'range';
            speed.min = '25';
            speed.max = '400';
            speed.step = '5';
            speed.disabled = !canModify;
            speed.style.cssText = 'flex:1;min-width:0;cursor:pointer;';
            speed.title = 'Playback speed — 100% is normal';

            const readout = document.createElement('input');
            readout.type = 'number';
            readout.min = '10';
            readout.max = '400';
            readout.step = '5';
            readout.disabled = !canModify;
            readout.style.cssText =
                'width:52px;flex-shrink:0;box-sizing:border-box;text-align:right;background:#222;' +
                'color:#eee;border:1px solid #555;border-radius:3px;padding:2px 4px;' +
                'font-variant-numeric:tabular-nums;';

            const currentPct = () => Math.round(
                (entity.playbackRate?.() ?? entity.data.playbackRate ?? 1) * 100);
            const syncSpeed = () => {
                const pct = currentPct();
                if (document.activeElement !== readout) readout.value = String(pct);
                if (document.activeElement !== speed) {
                    speed.value = String(Math.min(400, Math.max(25, pct)));
                }
            };
            const speedEdit = livePropertyEdit('playback speed', ['playbackRate'], {
                commit: () => commitChildAwareProperty(
                    'playbackRate', entity.data.playbackRate, 1)
            });
            const applySpeed = (pct) => {
                speedEdit.open();
                entity.data.playbackRate = Math.min(4, Math.max(0.1, pct / 100));
                const applied = this.grid.modules.get('core.files')
                    ?.api?.applyPlaybackRate?.(entity.id);
                if (!applied) entity.applyPlaybackRate?.();
                syncSpeed();
            };
            const commitSpeed = speedEdit.settle;
            syncSpeed();
            speed.addEventListener('input', () => applySpeed(Number(speed.value)));
            speed.addEventListener('change', commitSpeed);
            speed.addEventListener('blur', speedEdit.settle);
            readout.addEventListener('input', () => {
                const pct = Number(readout.value);
                if (Number.isFinite(pct)) applySpeed(pct);
            });
            readout.addEventListener('change', () => {
                const pct = Number(readout.value);
                if (!Number.isFinite(pct)) {
                    syncSpeed();
                    return;
                }
                applySpeed(pct);
                commitSpeed();
            });
            readout.addEventListener('blur', speedEdit.settle);
            readout.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') readout.blur();
                event.stopPropagation();
            });
            const unit = document.createElement('span');
            unit.textContent = '%';
            unit.style.color = '#999';
            addRow('Playback speed', speed, readout, unit);
        }

        // GIFs use Grid's explicit frame scheduler in the world, so their
        // authored frame durations can be scaled without rewriting the file.
        if (entity.type === 'core:file'
            && isGifType(entity.data?.mimeType, entity.data?.name)) {
            const speed = document.createElement('input');
            speed.type = 'range';
            speed.min = '25';
            speed.max = '400';
            speed.step = '5';
            speed.disabled = !canModify;
            speed.style.cssText = 'flex:1;min-width:0;cursor:pointer;';
            speed.title = 'GIF playback speed — 100% is the authored speed';

            const readout = document.createElement('input');
            readout.type = 'number';
            readout.min = '10';
            readout.max = '800';
            readout.step = '5';
            readout.disabled = !canModify;
            readout.title = 'GIF playback speed percentage (10–800)';
            readout.style.cssText =
                'width:52px;flex-shrink:0;box-sizing:border-box;text-align:right;background:#222;' +
                'color:#eee;border:1px solid #555;border-radius:3px;padding:2px 4px;' +
                'font-variant-numeric:tabular-nums;';

            const currentPct = () => Math.round(normalizeAnimationSpeed(
                entity.data.animationSpeed) * 100);
            const syncSpeed = () => {
                const pct = currentPct();
                if (document.activeElement !== readout) readout.value = String(pct);
                if (document.activeElement !== speed) {
                    speed.value = String(Math.min(400, Math.max(25, pct)));
                }
            };
            const speedEdit = livePropertyEdit('GIF speed', ['animationSpeed'], {
                commit: () => commitChildAwareProperty(
                    'animationSpeed', entity.data.animationSpeed, 1)
            });
            const applySpeed = (pct) => {
                speedEdit.open();
                entity.data.animationSpeed = normalizeAnimationSpeed(pct / 100);
                this.grid.modules.get('core.files')
                    ?.api?.applyAnimationSpeed?.(entity.id);
                syncSpeed();
            };
            const commitSpeed = speedEdit.settle;
            syncSpeed();

            speed.addEventListener('input', () => applySpeed(parseFloat(speed.value)));
            speed.addEventListener('change', commitSpeed);
            speed.addEventListener('blur', speedEdit.settle);
            readout.addEventListener('input', () => {
                const pct = parseFloat(readout.value);
                if (Number.isFinite(pct)) applySpeed(pct);
            });
            readout.addEventListener('change', () => {
                const pct = parseFloat(readout.value);
                if (!Number.isFinite(pct)) {
                    syncSpeed();
                    return;
                }
                applySpeed(pct);
                commitSpeed();
            });
            readout.addEventListener('blur', speedEdit.settle);
            readout.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') readout.blur();
                e.stopPropagation();
            });
            const unit = document.createElement('span');
            unit.textContent = '%';
            unit.style.color = '#999';
            addRow('GIF speed', speed, readout, unit);
        }

        // Videos and GIFs can opt into continuous replay. GIF looping is
        // applied by rewriting its decoder loop extension before previewing.
        if (entity.type === 'core:file'
            && isLoopableAnimationType(entity.data?.mimeType, entity.data?.name)) {
            const loopBox = document.createElement('input');
            loopBox.type = 'checkbox';
            loopBox.checked = entity.animationLoops?.() === true;
            loopBox.disabled = !canModify;
            loopBox.style.cursor = 'pointer';
            loopBox.title = 'Continuously repeat this video or GIF animation';
            loopBox.addEventListener('change', () => {
                undoableProperty('loop', ['loopAnimation'], () => {
                    entity.data.loopAnimation = loopBox.checked;
                    const applied = this.grid.modules.get('core.files')
                        ?.api?.applyAnimationLoop?.(entity.id);
                    if (!applied) entity.applyAnimationLoop?.();
                    commitChildAwareProperty('loopAnimation', loopBox.checked, false);
                });
            });
            addRow('Loop', loopBox);
        }

        const fileMimeType = entity.type === 'core:file'
            ? resolveMimeType(entity.data?.mimeType, entity.data?.name)
            : '';
        if (fileMimeType.startsWith('video/')) {
            const autoplayBox = document.createElement('input');
            autoplayBox.type = 'checkbox';
            autoplayBox.checked = entity.data.autoplay === true;
            autoplayBox.disabled = !canModify;
            autoplayBox.style.cursor = 'pointer';
            autoplayBox.title = 'Attempt to play this video once when it appears in the space';

            const state = document.createElement('span');
            state.style.cssText = 'font-size:10px;line-height:1.2;color:#94a3b8;';
            const autoplayState = entity.autoplayState || 'idle';
            if (autoplayState === 'blocked') {
                state.textContent = 'Blocked — press Play';
                state.style.color = '#ffb347';
                state.title = entity.autoplayStatusMessage || 'Browser blocked unmuted autoplay';
            } else if (autoplayState === 'waiting') {
                state.textContent = 'Waiting for download';
            } else if (autoplayState === 'failed') {
                state.textContent = 'Could not autoplay';
                state.style.color = '#fca5a5';
                state.title = entity.autoplayStatusMessage || 'Autoplay failed';
            }

            autoplayBox.addEventListener('change', () => {
                undoableProperty('autoplay', ['autoplay'], () => {
                    entity.data.autoplay = autoplayBox.checked;
                    const applied = this.grid.modules.get('core.files')
                        ?.api?.applyAutoplay?.(entity.id);
                    if (!applied) entity.applyAutoplay?.();
                    commitChildAwareProperty('autoplay', autoplayBox.checked, false);
                });
            });
            addRow('Autoplay', autoplayBox, state);
        }

        // Image/video surfaces are already double-sided. Hiding their frame
        // leaves the front texture visible from behind as a flipped view.
        if (fileMimeType.startsWith('image/') || fileMimeType.startsWith('video/')) {
            const bezelBox = document.createElement('input');
            bezelBox.type = 'checkbox';
            bezelBox.checked = entity.data.showBezel === true;
            bezelBox.disabled = !canModify;
            bezelBox.style.cursor = 'pointer';
            bezelBox.title = 'Show the frame around this image or video';
            bezelBox.addEventListener('change', () => {
                undoableProperty('bezel', ['showBezel'], () => {
                    entity.data.showBezel = bezelBox.checked;
                    const applied = this.grid.modules.get('core.files')
                        ?.api?.applyBezelVisibility?.(entity.id);
                    if (!applied) entity.applyBezelVisibility?.();
                    commitChildAwareProperty('showBezel', bezelBox.checked, false);
                });
            });
            addRow('Bezel', bezelBox);
        }

        // Double-click behavior for files: which action a double left click
        // performs, per object. Options depend on what the file can do.
        if (entity.type === 'core:file') {
            const labels = {
                none: 'Do nothing',
                hide: 'Hide / show image',
                'toggle-model': 'Show model / placeholder',
                viewer: 'Open in space',
                play: 'Play / pause',
                external: 'Open externally'
            };
            const actions = getFileDoubleClickActions(entity);
            const fallback = getDefaultFileDoubleClickAction(entity);
            const select = document.createElement('select');
            for (const action of actions) {
                const option = new Option(
                    action === fallback ? `${labels[action]} (default)` : labels[action], action);
                select.appendChild(option);
            }
            select.value = getFileDoubleClickAction(entity);
            select.disabled = !canModify;
            select.style.cssText =
                'flex:1;min-width:0;background:#222;color:#eee;border:1px solid #555;' +
                'border-radius:3px;padding:2px 4px;font:inherit;cursor:pointer;';
            select.addEventListener('change', () => {
                undoableProperty('double-click action', ['dblClickAction'], () => {
                    entity.data.dblClickAction = select.value;
                    commit();
                });
            });
            addRow('Dbl-click', select);
        }

        // Imported models and Gaussian splats can swap between the actual
        // asset and the placeholder icon (FileEntity sets data.showModel).
        if (entity.data.showModel !== undefined) {
            const modelBox = document.createElement('input');
            modelBox.type = 'checkbox';
            modelBox.checked = entity.data.showModel !== false;
            modelBox.disabled = !canModify;
            modelBox.style.cursor = 'pointer';
            modelBox.title = 'Show the imported 3D asset instead of the placeholder icon';
            modelBox.addEventListener('change', () => {
                undoableProperty('show model', ['showModel'], () => {
                    entity.data.showModel = modelBox.checked;
                    entity.applyModelVisibility?.();
                    commit();
                });
            });
            addRow('Show model', modelBox);
        }

        if (entity.type === 'core:file'
            && is3DModelType(entity.data.mimeType, entity.data.name)) {
            const upAxis = document.createElement('select');
            const legacy = entity.data.modelUpAxis === undefined;
            if (legacy) {
                upAxis.appendChild(new Option('Current (legacy)', 'legacy'));
            }
            const autoAxis = resolveModelUpAxis(
                entity.data.mimeType,
                entity.data.name,
                'auto'
            );
            upAxis.appendChild(new Option(
                `Auto (${autoAxis === 'z-up' ? 'Z-up' : 'Y-up'})`, 'auto'));
            upAxis.appendChild(new Option('Y-up', 'y-up'));
            upAxis.appendChild(new Option('Z-up', 'z-up'));
            upAxis.value = legacy ? 'legacy' : normalizeModelUpAxis(entity.data.modelUpAxis);
            upAxis.disabled = !canModify || entity.data.transient === true;
            upAxis.title = entity.data.transient
                ? 'Move this model out of its folder before changing its source up axis.'
                : 'Source model up axis. The correction stays inside the model so object rotation can remain zero.';
            upAxis.style.cssText =
                'flex:1;min-width:0;background:#222;color:#eee;border:1px solid #555;' +
                'border-radius:3px;padding:2px 4px;font:inherit;cursor:pointer;';
            upAxis.addEventListener('change', () => this._setModelUpAxis(entity, upAxis.value));
            addRow('Model up', upAxis);
        }

        // Primitive shapes render solid by default; wireframe is a per-object
        // opt-in applied straight to the live material.
        if (typeof entity.applyWireframe === 'function') {
            const wireBox = document.createElement('input');
            wireBox.type = 'checkbox';
            wireBox.checked = entity.data.wireframe === true;
            wireBox.disabled = !canModify;
            wireBox.style.cursor = 'pointer';
            wireBox.title = 'Render the shape as a wireframe instead of a solid surface';
            wireBox.addEventListener('change', () => {
                undoableProperty('wireframe', ['wireframe'], () => {
                    entity.data.wireframe = wireBox.checked;
                    entity.applyWireframe();
                    commit();
                });
            });
            addRow('Wireframe', wireBox);
        }

        // Name tag: objects with a floating name label (files, directories)
        // can hide it. NameTag.update applies data.showNameTag every frame.
        if (entity.nameTag) {
            const tagBox = document.createElement('input');
            tagBox.type = 'checkbox';
            tagBox.checked = entity.data.showNameTag !== false;
            tagBox.disabled = !canModify;
            tagBox.style.cursor = 'pointer';
            tagBox.title = 'Show the floating name label under this object';
            tagBox.addEventListener('change', () => {
                undoableProperty('name tag', ['showNameTag'], () => {
                    entity.data.showNameTag = tagBox.checked;
                    commit();
                });
            });
            addRow('Name tag', tagBox);
        }

        // Original fixed-speed X+Y tumble, preserved for existing objects.
        const spinnerBox = document.createElement('input');
        spinnerBox.type = 'checkbox';
        spinnerBox.checked = !!entity.data.animate;
        spinnerBox.disabled = !canModify;
        spinnerBox.style.cursor = 'pointer';
        spinnerBox.title = 'Original fixed-speed X and Y tumble';
        spinnerBox.addEventListener('change', () => {
            // The presentation epoch is deliberately not snapshotted: restoring a
            // motion flag restarts the motion, exactly as setting it does.
            undoableProperty('spinner', ['animate'], () => {
                commitChildAwareProperty('animate', spinnerBox.checked, false);
            });
        });
        addRow('Spinner', spinnerBox);

        // Authored per-axis rotation, available on every object. All enabled axes
        // share one speed, matching the single Properties speed control.
        for (const axis of ['x', 'y', 'z']) {
            const flag = OBJECT_ROTATION_AXIS_FLAGS[axis];
            const label = axis.toUpperCase();
            const rotateBox = document.createElement('input');
            rotateBox.type = 'checkbox';
            rotateBox.checked = entity.data[flag] === true;
            rotateBox.disabled = !canModify;
            rotateBox.style.cursor = 'pointer';
            rotateBox.title = `Continuously rotate this object around its ${label} axis`;
            rotateBox.addEventListener('change', () => {
                undoableProperty(`rotate ${label}`, [flag], () => {
                    commitChildAwareProperty(flag, rotateBox.checked, false);
                });
            });
            addRow(`Rotate ${label}`, rotateBox);
        }

        const rotateSpeed = document.createElement('input');
        rotateSpeed.type = 'range';
        rotateSpeed.min = '0';
        rotateSpeed.max = '360';
        rotateSpeed.step = '5';
        rotateSpeed.disabled = !canModify;
        rotateSpeed.style.cssText = 'flex:1;min-width:0;cursor:pointer;';
        rotateSpeed.title = 'Rotation speed in degrees per second, shared by every enabled axis';

        const rotateSpeedNumber = document.createElement('input');
        rotateSpeedNumber.type = 'number';
        rotateSpeedNumber.min = '0';
        rotateSpeedNumber.max = '1440';
        rotateSpeedNumber.step = '5';
        rotateSpeedNumber.disabled = !canModify;
        rotateSpeedNumber.title = 'Rotation speed in degrees per second (0–1440)';
        rotateSpeedNumber.style.cssText =
            'width:52px;flex-shrink:0;box-sizing:border-box;text-align:right;background:#222;' +
            'color:#eee;border:1px solid #555;border-radius:3px;padding:2px 4px;' +
            'font-variant-numeric:tabular-nums;';

        const syncRotateSpeed = () => {
            const value = normalizeObjectRotationSpeed(entity.data.rotationSpeed);
            if (document.activeElement !== rotateSpeed) {
                rotateSpeed.value = String(Math.min(360, value));
            }
            if (document.activeElement !== rotateSpeedNumber) {
                rotateSpeedNumber.value = String(Math.round(value * 100) / 100);
            }
        };
        const rotateSpeedEdit = livePropertyEdit('rotate speed', ['rotationSpeed'], {
            commit: () => commitChildAwareProperty(
                'rotationSpeed',
                normalizeObjectRotationSpeed(entity.data.rotationSpeed),
                DEFAULT_OBJECT_ROTATION_SPEED
            )
        });
        const applyRotateSpeed = (value) => {
            rotateSpeedEdit.open();
            entity.data.rotationSpeed = normalizeObjectRotationSpeed(value);
            syncRotateSpeed();
        };
        const commitRotateSpeed = rotateSpeedEdit.settle;
        rotateSpeed.addEventListener('input', () => applyRotateSpeed(rotateSpeed.value));
        rotateSpeed.addEventListener('change', commitRotateSpeed);
        rotateSpeed.addEventListener('blur', rotateSpeedEdit.settle);
        rotateSpeedNumber.addEventListener('input', () => {
            if (rotateSpeedNumber.value === '') return;
            applyRotateSpeed(rotateSpeedNumber.value);
        });
        rotateSpeedNumber.addEventListener('change', () => {
            applyRotateSpeed(rotateSpeedNumber.value || DEFAULT_OBJECT_ROTATION_SPEED);
            commitRotateSpeed();
        });
        rotateSpeedNumber.addEventListener('blur', rotateSpeedEdit.settle);
        rotateSpeedNumber.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') rotateSpeedNumber.blur();
            event.stopPropagation();
        });
        syncRotateSpeed();
        const speedUnit = document.createElement('span');
        speedUnit.textContent = '°/s';
        speedUnit.style.cssText = 'color:#999;white-space:nowrap;';
        addRow('Rotate speed', rotateSpeed, rotateSpeedNumber, speedUnit);

        // Bobbing: subtle vertical hover (files/directories default on)
        const bobBox = document.createElement('input');
        bobBox.type = 'checkbox';
        bobBox.checked = !!entity.data.bob;
        bobBox.disabled = !canModify;
        bobBox.style.cursor = 'pointer';
        bobBox.title = 'Hover this object up and down';
        bobBox.addEventListener('change', () => {
            undoableProperty('bobbing', ['bob'], () => {
                entity.data.bob = bobBox.checked;
                // Settle back onto the exact position when turned off.
                if (!bobBox.checked && entity.mesh) entity.mesh.position.copy(entity.position);
                // Not routed through the child-aware commit: directories default bob
                // on, so an explicit false is not the same as an absent value.
                commit();
            });
        });
        const bobRow = addRow('Bobbing', bobBox);
        bobRow.style.marginBottom = '0';

        return content;
    }

    // Info tab: details about the object (size, kind, dates…) in the
    // spirit of macOS "Get Info" / Windows file properties, plus a rename
    // field, a preview, click-to-copy values and the primary file action.
    // Dynamic rows re-read their values while the pane is on screen.
    _buildInfoPane(entity) {
        const pane = document.createElement('div');
        const data = entity.data || {};
        const isFile = entity.type === 'core:file';
        const isDirectory = entity.type === 'core:directory';
        const canModify = this._canLocally(
            'entity:modify', data.owner, data.mutationAccess);
        const commit = () => this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
        const updaters = [];

        if (entity.isUnavailableType) {
            const notice = document.createElement('div');
            notice.setAttribute('role', 'status');
            notice.style.cssText =
                'margin-bottom:10px;padding:9px 10px;border:1px solid #b45309;border-radius:6px;' +
                'background:rgba(180,83,9,.14);color:#fde68a;line-height:1.4;';
            const title = document.createElement('strong');
            title.textContent = 'Object provider unavailable';
            title.style.cssText = 'display:block;margin-bottom:3px;color:#fef3c7;';
            const detail = document.createElement('span');
            detail.textContent =
                'Grid is preserving this object as a safe placeholder. Its custom rendering, ' +
                'behavior, interactions, and components are paused until its module is available.';
            notice.append(title, detail);
            pane.appendChild(notice);
        }

        this._buildInfoPreview(entity, pane);

        // Values passed as functions are re-read every refresh tick.
        const row = (label, value, { mono = false, copy = false, target = pane } = {}) => {
            const read = typeof value === 'function' ? value : () => value;
            const current = read();
            if (current === null || current === undefined || current === '') return;

            const r = document.createElement('div');
            r.style.cssText = 'display:flex;gap:8px;margin-bottom:6px;align-items:baseline;';
            const l = document.createElement('span');
            l.textContent = label;
            l.style.cssText = 'width:62px;flex-shrink:0;color:#999;';
            const v = document.createElement('span');
            v.textContent = current;
            v.style.cssText =
                'color:#eee;min-width:0;word-break:break-all;' +
                (mono ? 'font-family:monospace;font-size:11px;' : '');
            if (typeof value === 'function') {
                updaters.push(() => { v.textContent = read() ?? ''; });
            }
            if (copy) this._makeCopyable(v, read);
            r.append(l, v);
            target.appendChild(r);
        };

        // Name: editable in place (like Get Info) for named objects.
        if (entity.isUnavailableType) {
            row('Label', entity.presentation?.label);
        } else if (entity.nameTag) {
            this._buildRenameRow(entity, pane, canModify, commit);
        } else {
            row('Name', data.name);
        }

        row('Kind', () => this._describeKind(entity));
        if (data.aiDevAgent === true) {
            row('Origin', 'AI Dev module');
            row('Role', 'AI assistant avatar placed in this space by its owner.');
            row('Privacy', 'The owner’s conversations and workspace are private. This avatar does not grant access to them.');
        }
        if (isFile) {
            row('Size', () => Number.isFinite(data.size) ? this._formatSize(data.size) : null);
        }
        if (isDirectory) {
            row('Contains', () => {
                const count = entity.children?.length ?? 0;
                return `${count} item${count === 1 ? '' : 's'}`;
            });
            row('Origin', data.origin === 'grid'
                ? 'Created in Grid (contents live in this space)'
                : 'Imported from disk');
        }
        if (isFile) {
            row('Status', () => ({
                local: 'Available locally',
                remote: 'Stored remotely',
                transferring: 'Transferring…',
                unavailable: 'Unavailable'
            }[data.state] || data.state));
        }
        if (data.lastModified) {
            row('Modified', new Date(data.lastModified).toLocaleString());
        }
        row('Location', () =>
            ['x', 'y', 'z'].map((axis) => entity.position[axis].toFixed(1)).join(', '));
        row('Owner', this._describeOwner(data.owner));
        if (isFile && data.hash) {
            row('SHA-256', data.hash, { mono: true, copy: true });
        }

        this._buildGeometryInfo(entity, pane, row, updaters);

        // Primary actions. Files get a type-appropriate in-space action
        // (play media, view documents/images in a window) plus an explicit
        // external open — both download from the provider first when the
        // bytes are remote. Folders expand/collapse.
        if (isFile || isDirectory) {
            const makeAction = (iconName, label, onClick) => {
                const action = document.createElement('button');
                action.style.cssText =
                    'width:100%;margin-top:8px;background:#333;color:#eee;border:1px solid #555;' +
                    'border-radius:4px;padding:5px 10px;cursor:pointer;font:inherit;';
                const read = typeof label === 'function' ? label : () => label;
                const update = () => {
                    const currentIcon = typeof iconName === 'function' ? iconName() : iconName;
                    appendIconLabel(action, currentIcon, read(), { size: 16 });
                };
                update();
                if (typeof label === 'function') {
                    updaters.push(update);
                }
                action.addEventListener('click', onClick);
                pane.appendChild(action);
            };

            if (isFile) {
                const mime = (data.mimeType || '').toLowerCase();
                if (entity.isMediaFile?.()) {
                    makeAction(
                        () => (entity.isMediaPlaying?.() ? 'pause' : 'play'),
                        () => (entity.isMediaPlaying?.() ? 'Pause' : 'Play'),
                        () => entity.togglePlayback?.());
                } else if (is3DModelFileEntity(entity)) {
                    makeAction('model', 'Open', () =>
                        this.grid.modules.emit('file:open-viewer', { entityId: entity.id }));
                } else if (mime.startsWith('image/') || mime.startsWith('text/') ||
                    mime === 'application/json' || mime === 'application/pdf') {
                    makeAction('image', 'Open', () =>
                        this.grid.modules.emit('file:open-viewer', { entityId: entity.id }));
                }
                makeAction(
                    () => (data.state === 'local' ? 'externalLink' : 'download'),
                    () => (data.state === 'local' ? 'Open External' : 'Download & Open External'),
                    () => entity.open?.());
            } else {
                makeAction(
                    () => (entity.expanded ? 'folder' : 'folderOpen'),
                    () => (entity.expanded ? 'Collapse' : 'Expand'),
                    () => entity.toggleExpanded?.());
            }
        }

        const footer = document.createElement('div');
        footer.textContent = `${entity.type} · ${entity.id}`;
        footer.style.cssText = 'margin-top:10px;color:#666;font-size:10px;word-break:break-all;';
        this._makeCopyable(footer, () => entity.id);
        pane.appendChild(footer);

        // Refresh dynamic rows while the pane is on screen; tab switches
        // and window close disconnect it, which stops the timer.
        const timer = setInterval(() => {
            if (!pane.isConnected) {
                clearInterval(timer);
                return;
            }
            for (const update of updaters) update();
        }, 500);

        return pane;
    }

    /**
     * Geometry summary for the Info tab: what the object is actually made of,
     * read from its live Three.js graph rather than from anything the author
     * declared. A model preview parses asynchronously and components add and
     * remove meshes at runtime, so the section re-renders itself whenever one
     * of the displayed values changes.
     */
    _buildGeometryInfo(entity, pane, row, updaters) {
        if (!entity?.mesh) return;

        const section = document.createElement('div');
        pane.appendChild(section);

        const describe = () => {
            const stats = collectGeometryStats(entity.mesh);
            if (!hasGeometryStats(stats)) return { stats, rows: [] };
            // A walk that hit its node budget has counted part of the object.
            const partial = stats.truncated ? '≈' : '';
            const textureBytes = formatApproximateBytes(stats.textureBytes);
            const rows = [
                ['Triangles', `${partial}${formatGeometryCount(stats.triangles)}`],
                ['Vertices', `${partial}${formatGeometryCount(stats.vertices)}`],
                ['Meshes', stats.instancedCopies > 0
                    ? `${formatGeometryCount(stats.meshes)}` +
                      ` (+${formatGeometryCount(stats.instancedCopies)} instanced)`
                    : formatGeometryCount(stats.meshes)],
                ['Materials', formatGeometryCount(stats.materials)]
            ];
            if (stats.splats > 0) {
                rows.splice(2, 0, ['Splats', `${partial}${formatGeometryCount(stats.splats)}`]);
            }
            if (stats.textures > 0) {
                rows.push(['Textures', textureBytes
                    ? `${formatGeometryCount(stats.textures)} (~${textureBytes})`
                    : formatGeometryCount(stats.textures)]);
            }
            if (stats.bones > 0) rows.push(['Bones', formatGeometryCount(stats.bones)]);
            if (stats.morphTargets > 0) {
                rows.push(['Morphs', formatGeometryCount(stats.morphTargets)]);
            }
            rows.push(['Bounds', formatWorldSize(stats.size)]);
            return { stats, rows };
        };

        // Rendering is keyed on the displayed text, so an object whose graph
        // is rebuilt into the same numbers does not churn the DOM.
        let shown = null;
        const render = () => {
            const { stats, rows } = describe();
            const signature = JSON.stringify(rows);
            if (signature === shown) return;
            shown = signature;
            section.replaceChildren();
            if (!rows.length) return;

            const heading = document.createElement('div');
            heading.textContent = 'Geometry';
            heading.style.cssText =
                'margin:12px 0 6px;padding-top:9px;border-top:1px solid #333;color:#888;' +
                'font-size:10px;letter-spacing:.08em;text-transform:uppercase;';
            section.appendChild(heading);
            for (const [label, value] of rows) row(label, value, { target: section });

            if (!stats.truncated) return;
            const note = document.createElement('div');
            note.textContent = 'Partial count — this object is too large to measure in full.';
            note.style.cssText = 'color:#fbbf24;font-size:10px;line-height:1.4;';
            section.appendChild(note);
        };
        render();

        // The Info tick is 500 ms and meant for cheap reads; walking the graph
        // runs at half that rate, which is still prompt for a model that
        // finishes loading while the tab is open.
        let tick = 0;
        updaters.push(() => {
            if (++tick % 2) return;
            render();
        });
    }

    // Preview at the top of the Info tab: the actual image for image files
    // (loaded from the local blob when available), an icon otherwise.
    _buildInfoPreview(entity, pane) {
        const preview = document.createElement('div');
        preview.style.cssText =
            'display:flex;justify-content:center;align-items:center;min-height:48px;' +
            'margin-bottom:10px;';

        const icon = document.createElement('span');
        renderIconValue(icon, this._kindIcon(entity), { size: 28 });
        icon.style.cssText = 'font-size:40px;line-height:1;';
        preview.appendChild(icon);
        pane.appendChild(preview);

        const mime = entity.data?.mimeType || '';
        if (entity.type !== 'core:file' || !mime.startsWith('image/')) return;

        const hash = entity.data?.hash;
        const getFiles = () => this.grid.modules.get('core.files');
        // A thumbnail should never materialize a giant image in renderer
        // memory. Use storage's real byte count rather than peer-controlled
        // manifest metadata when it is available.
        Promise.resolve(getFiles()?.api?.getAuthoritativeFileSize?.(entity.id, entity.data))
            .then((size) => {
                if (Number(size ?? entity.data?.size) > 16 * 1024 * 1024) return false;
                return getFiles()?.api?.hasBlobFor?.(hash);
            })
            .then((available) => {
                if (!available || !preview.isConnected) return;
                const files = getFiles();
                const img = document.createElement('img');
                const localBlob = files?.api?.getFileBlob?.(entity.id);
                const url = files?.api?.getBlobUrl?.(hash, {
                    mimeType: entity.data?.mimeType,
                    name: entity.data?.name
                }) ||
                    (localBlob ? URL.createObjectURL(localBlob) : null);
                if (!url) return;
                img.src = url;
                img.style.cssText = 'max-width:100%;max-height:120px;border-radius:4px;';
                if (url.startsWith('blob:')) {
                    img.addEventListener('load', () => URL.revokeObjectURL(url));
                    img.addEventListener('error', () => URL.revokeObjectURL(url));
                }
                preview.replaceChildren(img);
            })
            .catch(() => {});
    }

    // Editable name field: renames the entity, its name tag and the file
    // record, then persists/syncs like any other property edit.
    _buildRenameRow(entity, pane, canModify, commit) {
        const r = document.createElement('div');
        r.style.cssText = 'display:flex;gap:8px;margin-bottom:6px;align-items:center;';
        const l = document.createElement('span');
        l.textContent = 'Name';
        l.style.cssText = 'width:62px;flex-shrink:0;color:#999;';

        const input = document.createElement('input');
        input.type = 'text';
        input.value = entity.data.name || '';
        input.disabled = !canModify;
        input.title = canModify ? 'Rename this object' : 'You cannot rename this object';
        input.style.cssText =
            'flex:1;min-width:0;box-sizing:border-box;background:#222;color:#eee;' +
            'border:1px solid #555;border-radius:3px;padding:2px 6px;font:inherit;';
        input.addEventListener('change', () => {
            const name = input.value.trim();
            if (!name || name === entity.data.name) {
                input.value = entity.data.name || '';
                return;
            }
            this._renameEntity(entity, name);
        });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') input.blur();
            e.stopPropagation(); // don't trigger world hotkeys while typing
        });

        r.append(l, input);
        pane.appendChild(r);
    }

    // Click-to-copy: used for the hash and entity id.
    _makeCopyable(el, read) {
        el.title = 'Click to copy';
        el.style.cursor = 'pointer';
        el.addEventListener('click', () => {
            navigator.clipboard?.writeText(String(read())).then(
                () => this.grid.modules.get('core.ui')?.api?.showNotification?.('Copied to clipboard', 1500),
                () => {}
            );
        });
    }

    _kindIcon(entity) {
        if (entity.type === 'core:directory') return 'grid:folder';
        if (entity.type !== 'core:file') {
            return {
                'core:cube': 'grid:cube',
                'core:sphere': 'grid:sphere',
                'core:pyramid': 'grid:cone',
                'core:cylinder': 'grid:cylinder',
                'core:plane': 'grid:plane',
                'core:capsule': 'grid:capsule',
                'core:torus': 'grid:torus'
            }[entity.type] || 'grid:package';
        }
        const mime = (entity.data.mimeType || '').toLowerCase();
        if (mime.startsWith('image/')) return 'grid:image';
        if (mime.startsWith('video/')) return 'grid:video';
        if (mime.startsWith('audio/')) return 'grid:music';
        if (mime === 'application/pdf') return 'grid:filePdf';
        if (mime.includes('zip') || mime.includes('tar') || mime.includes('rar')) return 'grid:fileZip';
        if (is3DModelType(mime, entity.data.name || '')) return 'grid:model';
        if (mime.startsWith('text/') || mime === 'application/json') return 'grid:document';
        return 'grid:file';
    }

    _describeKind(entity) {
        if (entity.isUnavailableType) {
            return `Unavailable ${String(entity.type || 'unknown').slice(0, 96)} object`;
        }
        if (entity.type === 'core:directory') return 'Folder';
        if (entity.type !== 'core:file') {
            const typeName = entity.type.split(':')[1] || entity.type;
            return `${typeName.charAt(0).toUpperCase()}${typeName.slice(1)} object`;
        }

        const mime = (entity.data.mimeType || '').toLowerCase();
        const name = entity.data.name || '';
        const ext = name.includes('.') ? name.split('.').pop().toUpperCase() : '';
        const extLabel = ext && ext.length <= 5 ? `${ext} ` : '';

        if (isGaussianSplatType(mime, name)) {
            return `Gaussian splat${ext ? ` (${ext})` : ''}`;
        }
        if (is3DModelType(mime, name)) {
            return `3D model${ext ? ` (${ext})` : ''}`;
        }
        if (mime.startsWith('image/')) return `${extLabel}image`;
        if (mime.startsWith('video/')) return `${extLabel}video`;
        if (mime.startsWith('audio/')) return `${extLabel}audio`;
        if (mime === 'application/pdf') return 'PDF document';
        if (mime.includes('zip') || mime.includes('tar') || mime.includes('rar')) return `${extLabel}archive`;
        if (mime.includes('word') || mime.includes('document')) return 'Word document';
        if (mime.includes('sheet') || mime.includes('excel')) return 'Spreadsheet';
        if (mime.includes('presentation') || mime.includes('powerpoint')) return 'Presentation';
        if (mime === 'application/json') return 'JSON document';
        if (mime.startsWith('text/')) return `${extLabel}text document`;
        return extLabel ? `${extLabel}file` : (mime || 'File');
    }

    _formatSize(bytes) {
        if (bytes < 1024) return `${bytes} bytes`;
        const units = ['KB', 'MB', 'GB', 'TB'];
        let value = bytes;
        let unit = -1;
        do {
            value /= 1024;
            unit++;
        } while (value >= 1024 && unit < units.length - 1);
        const rounded = value >= 100 ? Math.round(value) : +value.toFixed(1);
        return `${rounded} ${units[unit]} (${bytes.toLocaleString()} bytes)`;
    }

    _describeOwner(owner) {
        if (!owner) return 'Unknown';
        const users = this.grid.modules.get('core.users');
        const me = users?.api?.getCurrentUser?.();
        if (me?.publicKey === owner) return me.name ? `You (${me.name})` : 'You';
        const remote = users?.api?.getRemoteUser?.(owner);
        if (remote?.name) return remote.name;
        return `${owner.slice(0, 12)}…`;
    }

    // A link inside a previewed Markdown file. The file may have come from
    // another profile or peer, so it goes through the shared outbound-link
    // policy (OutboundLinks.js) rather than being allowed to navigate Grid's
    // own window — the same path Help pages registered by external modules use.
    _openMarkdownLink(url) {
        return openOutboundLink(this.grid, url, {
            nonWebNotice: (target) => `This file links to ${target}`
        });
    }

    // --- Managed file viewer window ---
    _openFileViewer(target) {
        if (!this.windowManager) return;
        const params = normalizeFileViewerTarget(target);
        if (!params) return;

        const matchesTarget = (w) =>
            (params.entityId && w.params?.entityId === params.entityId) ||
            (params.localFile && w.params?.localFile?.hash === params.localFile.hash);

        // One desktop viewer per file: re-invoking focuses it.
        const existing = [...this.windowManager.windows].find(
            (w) => w.kind === 'file-viewer' && !w.entityId && matchesTarget(w));
        if (existing) {
            existing.activate();
            return existing;
        }

        const options = this._buildFileViewerOptions(params);
        if (!options) return;
        const win = this.windowManager.create({
            ...options,
            x: Math.max(24, Math.round(window.innerWidth / 2 - (options.width || 480) / 2)),
            y: 60,
            kind: 'file-viewer',
            params
        });
        return win;
    }

    _buildFileViewerOptions(target) {
        const params = normalizeFileViewerTarget(target);
        if (!params) return null;
        const entityId = params.entityId || null;
        const localFile = params.localFile || null;
        const getEntity = () => entityId
            ? this.grid.modules.get('core.entities')?.api?.get?.(entityId)
            : null;
        const getFiles = () => this.grid.modules.get('core.files');
        const entity = getEntity();
        if (entityId && (!entity || entity.type !== 'core:file')) return null;

        const data = entity?.data || localFile;
        // Module chips expand into transient documentation files whose bytes
        // live only in core.files' in-memory map. Those generated files have
        // no durable content hash by design, but they are still safe local
        // viewer targets. Detached catalog records remain hash-gated because
        // there is no entity id through which to resolve private memory bytes.
        const initialLocalBlob = entityId
            ? getFiles()?.api?.getFileBlob?.(entityId) || null
            : null;
        if (!data?.hash && !initialLocalBlob) return null;
        const mime = (data.mimeType || '').toLowerCase();
        const isModel = entity
            ? is3DModelFileEntity(entity)
            : is3DModelType(data.mimeType, data.name);

        const content = document.createElement('div');
        content.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;height:100%;';

        const status = document.createElement('div');
        status.textContent = 'Loading…';
        status.style.cssText = 'color:#999;padding:20px;text-align:center;';
        content.appendChild(status);
        const showViewerError = (error) => {
            status.textContent = `Could not load file: ${error?.message || error}`;
            if (!content.contains(status)) content.replaceChildren(status);
        };

        const transferListeners = [];
        const clearTransferListeners = () => {
            for (const { api, event, listener } of transferListeners.splice(0)) {
                api?.off?.(event, listener);
            }
        };
        let moduleReloadHandler = null;
        // Ends with the window, not with the DOM: a placed window leaves the
        // document for a moment whenever it changes compositing layer.
        let pdfLifetime = null;
        let pdfView = null;
        let closed = false;
        const clearViewerBindings = () => {
            clearTransferListeners();
            if (moduleReloadHandler) {
                this.grid.modules.off('module:reloaded', moduleReloadHandler);
                moduleReloadHandler = null;
            }
        };
        const matchesTransfer = (info) => info?.fileId === entityId ||
            info?.fileIds?.includes?.(entityId) ||
            (!!data.hash && info?.hash === data.hash);
        const detachObserver = typeof MutationObserver === 'function'
            ? new MutationObserver(() => {
                if (!content.isConnected) {
                    clearViewerBindings();
                    detachObserver.disconnect();
                }
            })
            : null;
        if (detachObserver && document.body) {
            detachObserver.observe(document.body, { childList: true, subtree: true });
        }

        const fill = async () => {
            const currentEntity = getEntity();
            if (entityId && (!currentEntity || currentEntity.type !== 'core:file')) {
                throw new Error('file entity is no longer available');
            }
            const currentData = currentEntity?.data || data;
            const files = getFiles();
            const currentIsModel = currentEntity
                ? is3DModelFileEntity(currentEntity)
                : is3DModelType(currentData.mimeType, currentData.name);
            let localBlob = entityId ? files?.api?.getFileBlob?.(entityId) || null : null;
            if (currentIsModel && !localBlob) {
                localBlob = await files?.api?.ensureBlob?.(entityId, {
                    hash: currentData.hash,
                    mimeType: currentData.mimeType
                }) || null;
            }
            const available = !!localBlob || (
                !!currentData.hash && await files?.api?.hasBlobFor?.(currentData.hash)
            );

            if (!available) {
                if (!currentEntity) {
                    throw new Error('file is no longer available in local storage');
                }
                if (!currentData.hash) {
                    throw new Error('generated file bytes are no longer available');
                }
                // Bytes live on a peer: start the download and refresh this
                // window when it lands.
                status.textContent = 'Downloading from provider…';
                clearTransferListeners();
                const onComplete = (info) => {
                    if (!matchesTransfer(info)) return;
                    clearTransferListeners();
                    if (content.isConnected) void fill().catch(showViewerError);
                };
                const onTerminal = (info) => {
                    if (!matchesTransfer(info)) return;
                    clearTransferListeners();
                    if (!content.isConnected) return;
                    const reason = info?.error || info?.reason || 'download did not complete';
                    status.textContent = `Could not download file: ${reason}`;
                };
                const api = getFiles()?.api;
                transferListeners.push({ api, event: 'transfer-complete', listener: onComplete });
                for (const event of [
                    'transfer-failed', 'transfer-cancelled', 'transfer-blocked',
                    'transfer-unavailable'
                ]) transferListeners.push({ api, event, listener: onTerminal });
                for (const binding of transferListeners) binding.api?.on?.(binding.event, binding.listener);
                Promise.resolve(currentEntity.requestTransfer?.())
                    .then((result) => {
                        if (result?.cached) {
                            clearTransferListeners();
                            if (content.isConnected) void fill().catch(showViewerError);
                            return;
                        }
                        if (result === false || result == null || result?.ok === false) {
                            onTerminal({
                                fileId: entityId,
                                hash: currentData.hash,
                                reason: result?.reason || 'download could not be started'
                            });
                        }
                    })
                    .catch((error) => onTerminal({
                        fileId: entityId,
                        hash: currentData.hash,
                        error: error?.message || String(error)
                    }));
                return;
            }

            clearTransferListeners();
            const directUrl = files?.api?.getBlobUrl?.(currentData.hash, {
                mimeType: currentData.mimeType,
                name: currentData.name
            }) || null;
            const authoritativeSize = await files?.api?.getAuthoritativeFileSize?.(entityId, currentData);
            const displaySize = authoritativeSize ?? currentData.size;
            const currentMime = (currentData.mimeType || mime).toLowerCase();
            if (currentIsModel) {
                content.replaceChildren(status);
                status.textContent = 'Preparing 3D preview…';
                const viewerEntity = currentEntity || this._makeLocalModelViewerEntity(currentData);
                await this._mountModelViewer(content, viewerEntity, localBlob);
            } else if (currentMime === 'application/pdf') {
                if (closed) return;
                const state = pdfView?.getState() || null;
                pdfLifetime?.abort();
                pdfLifetime = new AbortController();
                const lifetime = pdfLifetime;
                pdfView = null;
                try {
                    pdfView = await this._mountPdfViewer(content, directUrl || localBlob, {
                        signal: lifetime.signal,
                        state,
                        onOpenExternal: () => void (currentEntity
                            ? currentEntity.open?.()
                            : getFiles()?.api?.openLocalFile?.(currentData))
                    });
                } catch (error) {
                    if (lifetime.signal.aborted) return;
                    status.textContent = `Could not render PDF: ${error?.message || error}`;
                    content.replaceChildren(status);
                }
            } else if (currentMime.startsWith('image/')) {
                content.replaceChildren();
                if (Number(displaySize) > 64 * 1024 * 1024) {
                    const note = document.createElement('div');
                    note.textContent =
                        `This ${this._formatSize(displaySize)} image is too large for a safe inline preview. Use Open External.`;
                    note.style.cssText = 'color:#bbb;padding:20px;text-align:center;';
                    content.appendChild(note);
                    return;
                }
                const img = document.createElement('img');
                const url = directUrl || (localBlob ? URL.createObjectURL(localBlob) : null);
                if (!url) throw new Error('local image URL is unavailable');
                img.src = url;
                if (url.startsWith('blob:')) {
                    img.addEventListener('load', () => URL.revokeObjectURL(url));
                    img.addEventListener('error', () => URL.revokeObjectURL(url));
                }
                img.style.cssText = 'max-width:100%;max-height:100%;margin:auto;object-fit:contain;border-radius:4px;';
                content.appendChild(img);
            } else {
                content.replaceChildren();
                // Text-ish: show up to 256 KB so a giant log can't lock the UI.
                const CAP = 256 * 1024;
                let source;
                if (localBlob) {
                    source = await localBlob.slice(0, CAP).text();
                } else if (directUrl) {
                    const response = await fetch(directUrl, {
                        headers: { Range: `bytes=0-${CAP - 1}` }
                    });
                    if (!response.ok) throw new Error(`preview request failed (${response.status})`);
                    if (Number(displaySize) > CAP && response.status !== 206) {
                        await response.body?.cancel?.();
                        throw new Error('server did not honor the bounded preview range');
                    }
                    source = await response.text();
                } else {
                    throw new Error('local file URL is unavailable');
                }

                if (isMarkdownFile(currentData)) {
                    const style = document.createElement('style');
                    style.textContent = `
                        .file-markdown-viewer {
                            flex: 1; min-height: 0; overflow: auto; padding: 22px 26px;
                            color: #ddd; font: 14px/1.65 system-ui, sans-serif;
                            overflow-wrap: anywhere;
                        }
                        .file-markdown-viewer > :first-child { margin-top: 0; }
                        .file-markdown-viewer > :last-child { margin-bottom: 0; }
                        .file-markdown-viewer h1, .file-markdown-viewer h2,
                        .file-markdown-viewer h3, .file-markdown-viewer h4,
                        .file-markdown-viewer h5, .file-markdown-viewer h6 {
                            color: #f4f4f7; line-height: 1.25; margin: 1.4em 0 0.55em;
                        }
                        .file-markdown-viewer h1 { font-size: 1.8em; border-bottom: 1px solid #3a3b46; padding-bottom: 0.3em; }
                        .file-markdown-viewer h2 { font-size: 1.45em; border-bottom: 1px solid #30313a; padding-bottom: 0.25em; }
                        .file-markdown-viewer h3 { font-size: 1.2em; }
                        .file-markdown-viewer p, .file-markdown-viewer ul,
                        .file-markdown-viewer ol, .file-markdown-viewer blockquote,
                        .file-markdown-viewer pre, .file-markdown-viewer table {
                            margin: 0 0 1em;
                        }
                        .file-markdown-viewer ul, .file-markdown-viewer ol { padding-left: 1.7em; }
                        .file-markdown-viewer li + li { margin-top: 0.25em; }
                        .file-markdown-viewer a.file-markdown-link {
                            color: #75b7ff; cursor: pointer; text-decoration: underline;
                        }
                        .file-markdown-viewer blockquote {
                            border-left: 3px solid #666b78; color: #b9bbc4;
                            padding: 0.15em 0 0.15em 1em;
                        }
                        .file-markdown-viewer code {
                            background: #20212a; border-radius: 4px; padding: 0.15em 0.35em;
                            font: 0.9em/1.5 Monaco, Consolas, monospace;
                        }
                        .file-markdown-viewer pre {
                            background: #171820; border: 1px solid #333540; border-radius: 6px;
                            overflow: auto; padding: 12px 14px;
                        }
                        .file-markdown-viewer pre code { background: none; padding: 0; }
                        .file-markdown-viewer table { border-collapse: collapse; width: 100%; }
                        .file-markdown-viewer th, .file-markdown-viewer td {
                            border: 1px solid #3b3d48; padding: 6px 9px; text-align: left;
                        }
                        .file-markdown-viewer th { background: #242630; }
                        .file-markdown-viewer img { display: block; max-width: 100%; height: auto; border-radius: 4px; }
                        .file-markdown-viewer hr { border: 0; border-top: 1px solid #3a3b46; margin: 1.5em 0; }
                        .file-markdown-image-alt { color: #999; font-style: italic; }
                        .file-markdown-remote-image {
                            display: block; margin: 0.2em 0; padding: 7px 11px; cursor: pointer;
                            border: 1px dashed #4a4c58; border-radius: 6px; background: #1c1d25;
                            color: #b9bbc4; font: italic 12px/1.4 system-ui, sans-serif;
                            text-align: left; max-width: 100%; overflow-wrap: anywhere;
                        }
                        .file-markdown-remote-image:hover { border-color: #6c7086; color: #dcdde4; }
                    `;
                    const rendered = document.createElement('article');
                    rendered.className = 'file-markdown-viewer';
                    rendered.innerHTML = renderMarkdown(source);
                    // Rendered Markdown is inert until this runs: links carry no
                    // href and remote images have not been fetched.
                    hydrateMarkdownView(rendered, {
                        grid: this.grid,
                        openUrl: (url) => void this._openMarkdownLink(url)
                    });
                    content.append(style, rendered);
                } else {
                    const pre = document.createElement('pre');
                    pre.textContent = source;
                    pre.style.cssText =
                        'flex:1;min-height:0;margin:0;overflow:auto;white-space:pre-wrap;word-break:break-word;' +
                        'font:12px/1.5 Monaco,monospace;color:#ddd;';
                    content.appendChild(pre);
                }
                if (Number(displaySize) > CAP) {
                    const note = document.createElement('div');
                    note.textContent = `Showing first 256 KB of ${this._formatSize(displaySize)} — use Open External for the full file`;
                    note.style.cssText = 'color:#999;font-size:11px;padding-top:6px;flex:0 0 auto;';
                    content.appendChild(note);
                }
            }
        };
        moduleReloadHandler = ({ id }) => {
            if (id !== 'core.files' || !content.isConnected) return;
            clearTransferListeners();
            void fill().catch((error) => {
                showViewerError(error);
            });
        };
        this.grid.modules.on('module:reloaded', moduleReloadHandler);
        fill().catch(showViewerError);

        const isDoc = mime === 'application/pdf';
        return {
            title: data.name || 'File',
            content,
            width: isDoc || isModel ? 560 : 480,
            height: isDoc ? 680 : isModel ? 560 : 520,
            resizable: true,
            minWidth: 280,
            minHeight: 220,
            onDispose: () => {
                closed = true;
                pdfLifetime?.abort();
                clearViewerBindings();
                detachObserver?.disconnect();
            }
        };
    }

    _makeLocalModelViewerEntity(data) {
        return {
            type: 'core:file',
            data,
            rotation: { x: 0, y: 0, z: 0 },
            _parseModelBlob: (blob) => this._parseLocalModelBlob(data, blob)
        };
    }

    async _parseLocalModelBlob(data, blob) {
        return parseModelAsset(blob, {
            name: data?.name,
            mimeType: data?.mimeType
        }, this.grid);
    }

    async mountEditorPreview(content, file, signal) {
        if (file.kind === 'pdf') {
            await mountPdfView(content, file.blob, { signal });
            return;
        }
        const cleanup = await this._mountModelViewer(content, this._makeLocalModelViewerEntity(file), file.blob);
        if (signal.aborted) cleanup();
        else signal.addEventListener('abort', cleanup, { once: true });
    }

    async _mountModelViewer(content, entity, blob) {
        let model = null;
        let ownsModel = false;
        let modelGroupClone = false;
        if (typeof entity._parseModelBlob === 'function') {
            model = await entity._parseModelBlob(blob);
            ownsModel = true;
        } else if (entity.modelGroup) {
            // A hot-reload-surviving entity may lack the current parser but
            // still have its already-loaded scene graph. Clone it without
            // taking ownership of the shared geometry/material resources.
            model = entity.modelGroup.clone(true);
            modelGroupClone = true;
        }
        if (!model) throw new Error('This model could not be parsed');
        model.visible = true;
        // Center raw parses before the axis wrapper. The center then remains
        // stable when an already-open viewer switches between Y-up and Z-up.
        // modelGroup clones were centered during FileEntity preview loading.
        if (!modelGroupClone) {
            const rawBounds = getModelAssetBounds(model);
            if (!rawBounds.isEmpty()) {
                model.position.sub(rawBounds.getCenter(new THREE.Vector3()));
            }
        }
        content.replaceChildren();

        const shell = document.createElement('div');
        shell.style.cssText =
            'position:relative;flex:1;min-height:0;overflow:hidden;border-radius:4px;' +
            'background:radial-gradient(circle at 50% 35%,#25283a 0%,#0b0c12 70%);';
        const canvas = document.createElement('canvas');
        canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;cursor:grab;';
        canvas.setAttribute('aria-label', `Interactive 3D preview of ${entity.data?.name || 'model'}`);
        canvas.setAttribute('data-grid-window-wheel-control', 'true');
        shell.appendChild(canvas);

        let autoSpin = true;
        const spinButton = document.createElement('button');
        spinButton.type = 'button';
        spinButton.style.cssText =
            'position:absolute;right:10px;top:10px;padding:5px 9px;border-radius:4px;' +
            'border:1px solid rgba(255,255,255,0.24);background:rgba(0,0,0,0.6);' +
            'color:#ddd;font:11px/1.3 Inter,sans-serif;cursor:pointer;';
        const syncSpinButton = () => {
            spinButton.textContent = `Auto-spin: ${autoSpin ? 'On' : 'Off'}`;
            spinButton.setAttribute('aria-pressed', String(autoSpin));
        };
        spinButton.addEventListener('click', (event) => {
            event.stopPropagation();
            autoSpin = !autoSpin;
            syncSpinButton();
        });
        syncSpinButton();
        shell.appendChild(spinButton);

        const hint = document.createElement('div');
        hint.textContent = 'Drag to rotate · Scroll to zoom';
        hint.style.cssText =
            'position:absolute;left:50%;bottom:10px;transform:translateX(-50%);' +
            'padding:4px 8px;border-radius:12px;background:rgba(0,0,0,0.55);' +
            'color:#bbb;font:11px/1.3 Inter,sans-serif;pointer-events:none;white-space:nowrap;';
        shell.appendChild(hint);
        content.appendChild(shell);

        let renderer;
        try {
            renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
        } catch (error) {
            if (ownsModel) this._disposeModelViewerObject(model);
            throw error;
        }
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.outputColorSpace = THREE.SRGBColorSpace;

        const scene = new THREE.Scene();
        let gaussianRenderer = null;
        if (getModelAssetComplexity(model).splats > 0) {
            try {
                gaussianRenderer = await createGaussianSplatRenderer(renderer);
                scene.add(gaussianRenderer);
            } catch (error) {
                renderer.dispose();
                if (ownsModel) this._disposeModelViewerObject(model);
                throw error;
            }
        }
        const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);
        camera.position.set(0, 0, 3.2);
        scene.add(new THREE.HemisphereLight(0xffffff, 0x24263a, 0.7));
        const key = new THREE.DirectionalLight(0xffffff, 1.5);
        key.position.set(3, 4, 5);
        scene.add(key);
        const rim = new THREE.DirectionalLight(0x8aa4ff, 0.6);
        rim.position.set(-4, 1, -3);
        scene.add(rim);

        // Fresh parses are raw and need an asset-space wrapper. A hot-reload
        // fallback clone of modelGroup already owns that local transform, so
        // the clone itself is the target and must not be corrected twice.
        const assetOrientation = modelGroupClone ? model : new THREE.Group();
        if (!modelGroupClone) assetOrientation.add(model);

        // Explicitly normalized models show the upright asset independent of
        // world placement. Legacy models keep the former viewer behavior and
        // use their saved world rotation, which may hold the manual -90° fix.
        const orientation = new THREE.Group();
        orientation.add(assetOrientation);
        const syncViewerOrientation = () => {
            const legacy = entity.data?.modelUpAxis === undefined;
            const correction = getModelOrientationCorrection(
                entity.data?.mimeType,
                entity.data?.name,
                entity.data?.modelUpAxis
            );
            assetOrientation.rotation.set(
                correction?.x || 0,
                correction?.y || 0,
                correction?.z || 0
            );
            orientation.rotation.set(
                legacy ? (Number(entity.rotation?.x) || 0) : 0,
                legacy ? (Number(entity.rotation?.y) || 0) : 0,
                legacy ? (Number(entity.rotation?.z) || 0) : 0
            );
        };
        syncViewerOrientation();
        const pivot = new THREE.Group();
        pivot.add(orientation);
        scene.add(pivot);
        const bounds = getModelAssetBounds(orientation);
        let cameraDistance = 3.2;
        if (!bounds.isEmpty()) {
            const size = bounds.getSize(new THREE.Vector3());
            const radius = bounds.getBoundingSphere(new THREE.Sphere()).radius;
            const maxDimension = Math.max(size.x, size.y, size.z);
            if (maxDimension > 0) {
                const scale = 2 / maxDimension;
                pivot.scale.setScalar(scale);
                const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
                cameraDistance = Math.max(1.5, (radius * scale) / Math.sin(halfFov) * 1.15);
            }
        }
        camera.position.z = cameraDistance;
        const minimumDistance = Math.max(1.2, cameraDistance * 0.45);
        const maximumDistance = cameraDistance * 3;

        let dragging = false;
        let previousX = 0;
        let previousY = 0;
        const onPointerDown = (event) => {
            dragging = true;
            previousX = event.clientX;
            previousY = event.clientY;
            canvas.style.cursor = 'grabbing';
            canvas.setPointerCapture?.(event.pointerId);
        };
        const onPointerMove = (event) => {
            if (!dragging) return;
            pivot.rotation.y += (event.clientX - previousX) * 0.01;
            pivot.rotation.x = THREE.MathUtils.clamp(
                pivot.rotation.x + (event.clientY - previousY) * 0.01,
                -Math.PI / 2,
                Math.PI / 2
            );
            previousX = event.clientX;
            previousY = event.clientY;
        };
        const onPointerUp = (event) => {
            dragging = false;
            canvas.style.cursor = 'grab';
            canvas.releasePointerCapture?.(event.pointerId);
        };
        const onWheel = (event) => {
            event.preventDefault();
            event.stopPropagation();
            camera.position.z = THREE.MathUtils.clamp(
                camera.position.z + event.deltaY * 0.004,
                minimumDistance,
                maximumDistance
            );
        };
        canvas.addEventListener('pointerdown', onPointerDown);
        canvas.addEventListener('pointermove', onPointerMove);
        canvas.addEventListener('pointerup', onPointerUp);
        canvas.addEventListener('pointercancel', onPointerUp);
        canvas.addEventListener('wheel', onWheel, { passive: false });

        const resize = () => {
            const width = Math.max(1, shell.clientWidth);
            const height = Math.max(1, shell.clientHeight);
            renderer.setSize(width, height, false);
            camera.aspect = width / height;
            camera.updateProjectionMatrix();
        };
        const observer = new ResizeObserver(resize);
        observer.observe(shell);
        resize();

        let frame = 0;
        let cleaned = false;
        let previousFrameTime = null;
        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            cancelAnimationFrame(frame);
            observer.disconnect();
            gaussianRenderer?.removeFromParent?.();
            gaussianRenderer?.dispose?.();
            renderer.dispose();
            if (ownsModel) this._disposeModelViewerObject(model);
        };
        const animate = (frameTime) => {
            if (!shell.isConnected) {
                cleanup();
                return;
            }
            const currentFrameTime = Number(frameTime);
            const deltaTime = previousFrameTime === null || !Number.isFinite(currentFrameTime)
                ? 0
                : Math.max(0, (currentFrameTime - previousFrameTime) / 1000);
            previousFrameTime = Number.isFinite(currentFrameTime)
                ? currentFrameTime
                : previousFrameTime;
            updateModelAssetRuntime(model, deltaTime);
            syncViewerOrientation();
            if (autoSpin && !dragging) pivot.rotation.y += 0.003;
            renderer.render(scene, camera);
            frame = requestAnimationFrame(animate);
        };
        frame = requestAnimationFrame(animate);
        return cleanup;
    }

    _disposeModelViewerObject(model) {
        disposeModelAsset(model);
    }

    async _mountPdfViewer(content, source, options) {
        let view;
        try {
            view = await mountPdfView(content, source, options);
        } catch (error) {
            if (options.signal.aborted) return null;
            // pdf.js unavailable (a dev server started before the dependency
            // was installed, a blocked worker) or refused the file: use the
            // browser's built-in viewer. It works on the desktop; it only
            // blanks out when the window is placed into 3D.
            console.warn('[Viewer] Inline PDF renderer unavailable, using iframe fallback:', error);
            const blob = await pdfFallbackBlob(source, options.signal);
            if (!options.signal.aborted) this._renderPdfFallback(blob, content, options.signal);
            return null;
        }
        this._shrinkViewerToContent(view);
        return view;
    }

    // Trim the dead space below short documents: the viewer spawns tall, which
    // leaves a dark void under a one-page PDF. Only shrinks, only on the
    // desktop (a placed window's size is its 3D shape).
    _shrinkViewerToContent(view) {
        const el = view.root.closest('.grid-window');
        if (!el || el.style.transform) return;
        const excess = view.scroller.clientHeight - view.layout.height;
        if (excess > 16) el.style.height = `${Math.max(240, el.offsetHeight - excess)}px`;
    }

    // Browser-plugin PDF viewer, used only when pdf.js can't run. Fully
    // functional on the desktop; the plugin can't draw inside CSS 3D
    // transforms, so it blanks out if the window is placed into the world.
    _renderPdfFallback(blob, scroller, signal) {
        scroller.replaceChildren();
        scroller.style.overflow = 'hidden'; // the plugin scrolls itself

        const frame = document.createElement('iframe');
        const url = URL.createObjectURL(blob);
        signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
        frame.src = url;
        frame.title = 'Basic PDF view';
        frame.style.cssText =
            'flex:1;width:100%;min-height:0;border:none;background:#fff;border-radius:4px;';
        scroller.appendChild(frame);

        const note = document.createElement('div');
        note.textContent = 'Basic PDF view — restart the app to enable the in-space renderer';
        note.style.cssText = 'color:#999;font-size:11px;padding-top:6px;flex:0 0 auto;text-align:center;';
        scroller.appendChild(note);
    }

    // --- Move mode (context menu): click sets x/z, then mouse sets height ---
    pickEntity({ excludeIds = [] } = {}) {
        this._finishEntityPick(null);
        return new Promise((resolve) => {
            this.entityPick = {
                resolve,
                excludeIds: new Set((excludeIds || []).map(String))
            };
            window.addEventListener('keydown', this._onEntityPickKeyDown, true);
            this._showModeChip(this._usesTouch()
                ? 'Tap an object in the world · tap empty space to cancel'
                : 'Pick an object in the world · Esc to cancel');
        });
    }

    _finishEntityPick(entityId = null) {
        const picker = this.entityPick;
        if (!picker) return false;
        this.entityPick = null;
        window.removeEventListener('keydown', this._onEntityPickKeyDown, true);
        this._hideModeChip();
        picker.resolve(entityId);
        return true;
    }

    _onEntityPickKeyDown(event) {
        if (!this.entityPick || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        this._finishEntityPick(null);
    }

    _beginMove(entity) {
        this._cancelMove();
        // The click-driven gesture follows a hovering mouse and cancels with
        // Esc. Touch has neither, so it gets the draggable handles instead.
        if (this._usesTouch()) return this._beginFreeTransform(entity, { mode: 'translate' });

        const undoBefore = this._beginTransformEdit([entity], { live: true });

        this.moveState = {
            entity,
            originalPosition: entity.position.clone(),
            undoBefore,
            stage: 'horizontal'
        };

        window.addEventListener('mousemove', this._onMoveMouseMove);
        window.addEventListener('click', this._onMoveClick, true);
        window.addEventListener('keydown', this._onMoveKeyDown, true);

        this._showModeChip('Moving — click to set position · hold Shift to snap · Esc to cancel');
    }

    _onMoveMouseMove(event) {
        if (!this.moveState) return;
        this.moveState.lastX = event.clientX;
        this.moveState.lastY = event.clientY;
        this.moveState.snap = event.shiftKey;
        this._applyMovePosition();
    }

    _applyMovePosition() {
        const { entity, stage, lastX, lastY, snap } = this.moveState;
        const grid = (v) => snap ? Math.round(v / SNAP_POSITION) * SNAP_POSITION : v;

        if (stage === 'horizontal') {
            const point = this._raycastGround(lastX, lastY);
            if (!point) return;
            entity.position.x = grid(point.x);
            entity.position.z = grid(point.z);
        } else {
            const point = this._raycastHeightPlane(lastX, lastY, entity.position);
            if (!point) return;
            entity.position.y = grid(point.y);
        }
        this._previewTransformEdit(this.moveState.undoBefore);
    }

    _onMoveClick(event) {
        if (!this.moveState) return;
        event.stopPropagation();
        event.preventDefault();

        if (this.moveState.stage === 'horizontal') {
            this.moveState.stage = 'vertical';
            this._showModeChip('Moving — move mouse to set height, click to place · hold Shift to snap');
            return;
        }

        const { entity, undoBefore } = this.moveState;
        this._endMoveMode();

        this._pushTransformUndo('move', undoBefore);
    }

    _onMoveKeyDown(event) {
        if (!this.moveState || event.key !== 'Escape') return;
        event.stopPropagation();
        this._cancelMove();
    }

    _cancelMove() {
        if (!this.moveState) return;
        const { undoBefore } = this.moveState;
        this._cancelTransformEdit(undoBefore);
        this._endMoveMode();
    }

    _endMoveMode() {
        this.moveState = null;
        this._hideModeChip();
        window.removeEventListener('mousemove', this._onMoveMouseMove);
        window.removeEventListener('click', this._onMoveClick, true);
        window.removeEventListener('keydown', this._onMoveKeyDown, true);
    }

    // --- Drag mode: left-click-hold carries the entity at a fixed distance ---
    async _onEntityMouseDown({ entityId, object, point, screenX, screenY, alt, shift = false, clickSelection = false }) {
        if (this.entityPick) {
            if (!this.entityPick.excludeIds.has(String(entityId))) {
                this._finishEntityPick(String(entityId));
            }
            return;
        }
        if (this.moveState || this.dragState || this.rotateState || this._gizmoBusy()) return;

        let entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity || entity.type === 'core:avatar') return;
        if (shift && this._isJointTransformTarget(entity)) return;

        // Presses on media control meshes operate transport instead of grabbing
        // the object. Shared transport is a Viewer-level runtime permission;
        // authored volume still requires entity modification. Shared commands
        // are checked again by the authority.
        const mediaAction = object?.userData?.mediaAction;
        if (mediaAction) {
            // Selection clicks dispatch media actions on release. Do not also
            // activate them on press or let a control turn into an object drag.
            if (clickSelection) return;
            const changesAuthoredVolume = mediaAction.startsWith('volume');
            const changesSharedTransport = entity.mediaPlaybackRuntime?.()
                ?.usesSharedPlayback?.() === true;
            const requiredAction = changesAuthoredVolume
                ? 'entity:modify'
                : changesSharedTransport
                    ? 'entity:media-control'
                    : null;
            if (requiredAction && !this._canLocally(
                requiredAction, entity.data?.owner, entity.data?.mutationAccess)) return;
            if (entity.mediaControls?.handleMouseDown(object, point)) return;
        }

        // A designated canvas surface can start a marquee even when its owner
        // forbids edits. Leave placed-window headers and media clicks alone.
        if (entity.data?.selectionSurface === true && object && !mediaAction
            && !this.grid.modules.get('core.scene')?.freeLookActive) {
            this._onWorldMouseDown({ screenX, screenY, shift, clickSelection: true });
            if (this.boxState) {
                if (!clickSelection && entity.type === 'core:file' && entity.isMediaFile?.()) {
                    this._watchMediaToggleClick(entity, screenX, screenY);
                }
                return;
            }
        }

        if (!this._canSelectObjects() || !this._canLocally(
            'entity:modify', entity.data?.owner, entity.data?.mutationAccess)) {
            // No drag rights, but the control bar is view state — like
            // play/scrub above, a plain click still toggles it.
            if (!clickSelection && entity.type === 'core:file' && entity.isMediaFile?.()) {
                this._watchMediaToggleClick(entity, screenX, screenY);
            }
            return;
        }

        // Grabbing a selected entity drags the whole selection along,
        // keeping relative offsets; grabbing anything else drops the
        // selection and drags just that entity.
        let group = [entity];
        if (this.selection.has(entity.id) && this.selection.size > 1) {
            group = [...this.selection.values()].map(s => s.entity);
        } else if (!clickSelection && !(this.freeTransform?.selectionDriven && this.freeTransform.entity.id === entity.id)) {
            this._clearSelection();
        }

        // The lock is deliberately narrow: it blocks pickup/carry dragging,
        // but not explicit Move/Transform tools. In a mixed selection, locked
        // members stay anchored while the unlocked members can still move.
        if (entity.data?.movementLocked === true) {
            if (!clickSelection && entity.type === 'core:file' && entity.isMediaFile?.()) {
                this._watchMediaToggleClick(entity, screenX, screenY);
            }
            return;
        }
        group = group.filter((member) =>
            member.data?.movementLocked !== true
            && this._canLocally(
                'entity:modify', member.data?.owner, member.data?.mutationAccess));
        if (!group.length) return;

        const scene = this.grid.modules.get('core.scene');
        const activeCamera = interactionCamera(scene);
        if (!activeCamera) return;

        // Alt+drag drags off copies: the originals stay put and the drag
        // carries freshly spawned duplicates. A plain Alt+click (drag never
        // activates) removes them again on release.
        let duplicated = false;
        const duplicateSourceByCopyId = new Map();
        if (alt && this._canLocally('entity:spawn')) {
            const grabbedIndex = group.indexOf(entity);
            const copies = await this._duplicateEntities(
                group,
                { x: 0, y: 0, z: 0 },
                {
                    onCopy: (sourceId, copy) => {
                        duplicateSourceByCopyId.set(copy.id, sourceId);
                    }
                }
            );
            if (copies.length) {
                this._clearSelection();
                group = copies;
                entity = copies[grabbedIndex] || copies[0];
                duplicated = true;
            }
        }

        // A policy may have changed while Alt-drag awaited duplicate creation.
        if (!this._canSelectObjects()) {
            if (duplicated) this._removeByIds(group.map(member => member.id));
            return;
        }

        // Anchor the drag to the point actually grabbed (raycast hit), not
        // the object's center, so the object doesn't jump under the cursor.
        // Without a hit point (e.g. a window title-bar drag, where the DOM
        // element isn't raycastable) anchor to the point on the cursor ray
        // at the entity's depth, which keeps the entity where the cursor
        // picked it up instead of centering it under the mouse.
        let grabPoint;
        if (point) {
            grabPoint = new THREE.Vector3(point.x, point.y, point.z);
        } else {
            const ray = this._mouseRay(screenX, screenY);
            const position = this._visibleTransform(entity).position;
            const worldPosition = new THREE.Vector3(position.x, position.y, position.z);
            const depth = ray ? worldPosition.clone().sub(ray.origin).dot(ray.direction) : 0;
            grabPoint = (ray && depth > 0)
                ? ray.origin.clone().addScaledVector(ray.direction, depth)
                : worldPosition;
        }

        this.dragState = {
            entity,
            members: group.map(member => ({
                entity: member,
                sourceEntityId: duplicateSourceByCopyId.get(member.id) || member.id
            })),
            duplicated,
            clickSelection,
            clearSelection: clickSelection && !this.selection.has(entity.id),
            grabPoint,
            undoBefore: null,
            rotating: false,
            distance: this._carryDistance(activeCamera, grabPoint),
            camYaw: this._cameraYaw(activeCamera),
            startX: screenX,
            startY: screenY,
            lastX: screenX,
            lastY: screenY,
            // The drag only engages after a small movement (or a wheel tick)
            // so plain clicks and double-clicks keep working.
            active: false
        };

        window.addEventListener('mousemove', this._onDragMouseMove);
        window.addEventListener('mousedown', this._onDragMouseDown, true);
        window.addEventListener('mouseup', this._onDragMouseUp, true);
        window.addEventListener('wheel', this._onDragWheel, { passive: false });
        window.addEventListener('keydown', this._onDragKeyDown, true);
    }

    // Perspective rays fan out from the camera; orthographic rays all run
    // along the view direction, so only the depth along it is the distance.
    _carryDistance(camera, point) {
        if (!camera.isOrthographicCamera) return camera.position.distanceTo(point);
        const direction = camera.getWorldDirection(new THREE.Vector3());
        return point.clone().sub(camera.position).dot(direction);
    }

    _isFlatlandCarry() {
        return this.grid.modules.get('core.scene')?.api?.isFlatlandPresentationActive?.() === true;
    }

    _activateDrag() {
        const drag = this.dragState;
        if (!drag || drag.active) return;
        // A selection press may still be a Shift-click toggle. Retain the
        // highlights until movement starts dragging a different object.
        if (drag.clearSelection) this._clearSelection();
        if (this.freeTransform?.selectionDriven) this._endFreeTransform();
        // A pending pickup is still just a click. Materializing attachment
        // transforms or restoring a snapshot on release would flash an open
        // door back to its authored pose and interrupt ongoing animation.
        // Start the edit and its network preview only once a drag is intended.
        drag.undoBefore = this._beginTransformEdit(
            drag.members.map(({ entity }) => entity), { live: true }
        );
        for (const member of drag.members) {
            member.offset = member.entity.position.clone().sub(drag.grabPoint);
            member.original = member.entity.position.clone();
            member.originalRotation = member.entity.rotation.clone();
        }
        drag.active = true;
        // Keep release events in this document when crossing an editor iframe.
        if (drag.members.some(member => member.entity.type === 'core:file')) {
            globalThis.document?.body?.classList?.add('grid-carrying-file');
        }
    }

    // Fires the media-controls toggle on mouseup if the press stayed put
    // (a click, not a drag). Used when no dragState exists to detect the
    // plain click for us (e.g. entities the user can't modify).
    _watchMediaToggleClick(entity, startX, startY) {
        const moved = (e) => Math.hypot(e.clientX - startX, e.clientY - startY) >= 4;
        const cleanup = () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp, true);
        };
        const onMove = (e) => {
            if (moved(e)) cleanup();
        };
        const onUp = (e) => {
            cleanup();
            if (e.button === 0 && !moved(e)) entity.toggleMediaControls?.();
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp, true);
    }

    _onDragMouseDown(event) {
        // Middle button while dragging: mouse movement rotates instead of moves.
        if (event.button !== 1 || !this.dragState) return;
        event.preventDefault(); // no middle-click autoscroll
        event.stopPropagation();
        this._activateDrag(); // rotation alone still counts as a drag
        this.dragState.rotating = true;

        // Lock the pointer so the cursor doesn't travel during rotation —
        // otherwise the object would jump to the new cursor ray on release.
        const canvas = this.grid.modules.get('core.scene')?.renderer?.domElement;
        try {
            canvas?.requestPointerLock?.()?.catch?.(() => {});
        } catch (e) { /* rotation still works unlocked */ }
    }

    _onDragMouseMove(event) {
        const drag = this.dragState;
        if (!drag) return;

        if (drag.rotating) {
            // Rotate while the cursor stays put (lastX/lastY frozen).
            this._rotateEntities(drag.members.map(m => m.entity), event.movementX, event.movementY, event.altKey);
            this._previewTransformEdit(drag.undoBefore);
            return;
        }

        if (this.grid.modules.get('core.scene')?.freeLookActive) {
            // Locked cursor mode: the object rides the center crosshair and
            // is steered by the camera, not by the (frozen) cursor coords.
            // Event coords never change under pointer lock, so use movement
            // deltas for the activation threshold.
            if (!drag.active) {
                drag.travel = (drag.travel || 0) + Math.hypot(event.movementX || 0, event.movementY || 0);
                if (drag.travel < 4) return;
                this._activateDrag();
            }
            drag.lastX = window.innerWidth / 2;
            drag.lastY = window.innerHeight / 2;
            this._updateDragPosition();
            return;
        }

        drag.lastX = event.clientX;
        drag.lastY = event.clientY;
        drag.snap = event.shiftKey;

        if (!drag.active) {
            if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
            this._activateDrag();
        }

        this._updateDragPosition();
    }

    _onDragWheel(event) {
        const drag = this.dragState;
        if (!drag) return;
        event.preventDefault();

        if (this._isFlatlandCarry()) {
            this.grid.modules.get('core.scene').zoomCanvasDuringCarry?.(event);
            if (drag.active) this._updateDragPosition();
            return;
        }

        this._activateDrag();
        // Scroll up pushes the object away, scroll down pulls it closer.
        drag.distance = Math.min(60, Math.max(1, drag.distance * Math.exp(-event.deltaY * 0.001)));
        this._updateDragPosition();
    }

    _updateDragPosition() {
        const drag = this.dragState;
        const scene = this.grid.modules.get('core.scene');
        const ray = this._mouseRay(drag.lastX, drag.lastY);
        const activeCamera = interactionCamera(scene);
        if (!ray || !activeCamera) return;

        // Carried objects turn with the player: camera yaw changes rotate
        // the members and their formation, so the same face keeps pointing
        // at you while you look around.
        const yaw = this._cameraYaw(activeCamera);
        let deltaYaw = yaw - drag.camYaw;
        if (deltaYaw > Math.PI) deltaYaw -= 2 * Math.PI;
        if (deltaYaw < -Math.PI) deltaYaw += 2 * Math.PI;
        drag.camYaw = yaw;

        const anchor = ray.origin.clone().addScaledVector(ray.direction, drag.distance);
        const yAxis = new THREE.Vector3(0, 1, 0);
        const yawRotation = new THREE.Quaternion().setFromAxisAngle(yAxis, deltaYaw);
        const flatland = this._isFlatlandCarry();
        for (const member of drag.members) {
            if (deltaYaw !== 0) {
                // Apply camera-follow yaw in world space. Incrementing the
                // Euler Y component only matches a world-up turn for objects
                // that have no starting X/Z tilt; angled objects (especially
                // formerly-flat images stood up with a 90-degree X rotation)
                // could roll or tumble as the camera turned.
                const orientation = new THREE.Quaternion()
                    .setFromEuler(member.entity.rotation)
                    .premultiply(yawRotation);
                member.entity.rotation.setFromQuaternion(
                    orientation,
                    member.entity.rotation.order
                );
                member.offset.applyAxisAngle(yAxis, deltaYaw);
            }
            member.entity.position.copy(anchor).add(member.offset);
            if (drag.snap) {
                member.entity.position.set(
                    Math.round(member.entity.position.x / SNAP_POSITION) * SNAP_POSITION,
                    Math.round(member.entity.position.y / SNAP_POSITION) * SNAP_POSITION,
                    Math.round(member.entity.position.z / SNAP_POSITION) * SNAP_POSITION
                );
            }
            // Height is invisible from overhead, so a canvas drag keeps it
            // exactly, through snapping and uneven ground under the viewer.
            if (flatland && member.original) member.entity.position.y = member.original.y;
        }

        this._previewTransformEdit(drag.undoBefore);
        this._updateDropTargetHighlight();
        this._updateDomDropHover();
    }

    _cameraYaw(camera) {
        const dir = new THREE.Vector3();
        camera.getWorldDirection(dir);
        return Math.atan2(dir.x, dir.z);
    }

    async _onDragMouseUp(event) {
        if (!this.dragState) return;

        if (event.button === 1) {
            this.dragState.rotating = false;
            this._exitPointerLock();
            return;
        }

        if (event.button !== 0) return;
        this._exitPointerLock();

        const { entity: grabbed, members, active, duplicated, undoBefore, clickSelection } = this.dragState;
        this._endDragMode();

        if (!active) {
            // Plain click. If Alt+click spawned copies that never got
            // dragged anywhere, take them back.
            if (duplicated) {
                this._removeByIds(members.map(m => m.entity.id));
                return;
            }
            // Clicking a media object's body (control presses never reach
            // here — they're consumed at mousedown) toggles its control bar.
            if (!clickSelection && grabbed.type === 'core:file' && grabbed.isMediaFile?.()) {
                grabbed.toggleMediaControls?.();
            }
            return;
        }

        // Swallow the click that follows this mouseup so it isn't treated
        // as an entity click.
        const suppress = (e) => { e.stopPropagation(); e.preventDefault(); };
        window.addEventListener('click', suppress, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', suppress, true), 0);

        try {
            // Fold attached objects' desired world poses into component-local
            // fields before any DOM/folder drop serializes or removes them.
            const after = this._finishTransformEdit(undoBefore, { commit: false });

            // Released over a DOM drop target (e.g. an inventory window)?
            // A listener that consumes the event takes the dragged entities.
            if (await this._handleDomDrop(event, members, duplicated, undoBefore)) return;

            // Files/folders released over a folder move into it; folder
            // children released elsewhere move out. Members consumed by a
            // folder are gone afterwards — commit only the survivors.
            await this._handleFolderDrop(grabbed, members);

            const entities = this.grid.modules.get('core.entities');
            const survivors = members.filter((m) => entities?.api?.get?.(m.entity.id));
            const survivorIds = new Set(survivors.map((member) => member.entity.id));
            const survivorBefore = undoBefore.filter((snapshot) => survivorIds.has(snapshot.id));
            const survivorAfter = after.filter((snapshot) => survivorIds.has(snapshot.id));
            this._commitTransformSnapshots(survivorAfter.filter((snapshot, index) =>
                JSON.stringify(snapshot) !== JSON.stringify(survivorBefore[index])));

            if (duplicated) {
                if (survivors.length) this._pushSpawnUndo('duplicate', survivors.map(m => m.entity));
            } else {
                this._recordTransformUndo('move', survivorBefore, survivorAfter);
            }
        } finally {
            this._endTransformPreview(undoBefore);
        }
    }

    _onDragKeyDown(event) {
        if (!this.dragState || event.key !== 'Escape') return;
        event.stopPropagation();

        this._cancelDrag();
    }

    _cancelDrag() {
        if (!this.dragState) return;
        if (this.dragState.undoBefore) {
            this._cancelTransformEdit(this.dragState.undoBefore);
        }
        if (this.dragState.duplicated) {
            // Cancelling an Alt+drag removes the copies entirely.
            this._removeByIds(this.dragState.members.map(m => m.entity.id));
        }
        this._exitPointerLock();
        this._endDragMode();
    }

    _endDragMode() {
        globalThis.document?.body?.classList?.remove('grid-carrying-file');
        this.dragState = null;
        this._clearDropTargetHighlight();
        this._domDropHover?.classList.remove('grid-entity-drop-hover');
        this._domDropHover = null;
        window.removeEventListener('mousemove', this._onDragMouseMove);
        window.removeEventListener('mousedown', this._onDragMouseDown, true);
        window.removeEventListener('mouseup', this._onDragMouseUp, true);
        window.removeEventListener('wheel', this._onDragWheel, { passive: false });
        window.removeEventListener('keydown', this._onDragKeyDown, true);
    }

    // --- DOM drop targets (windows that accept carried entities) ---
    // Elements marked data-grid-entity-drop (e.g. the inventory window's
    // list) receive a cancelable 'grid:entity-drop' CustomEvent when a
    // dragged entity is released over them. detail includes entityIds,
    // Alt/duplication state, the original id behind each temporary Alt copy,
    // registerUndo(entry), respondWith(promise), and preserveEntities(ids).
    // preserveEntities supports copy-style targets (such as importing a save
    // file) by returning surviving source entities to their pre-drag poses.
    // Consuming the event
    // (preventDefault) claims the entities; respondWith lets the handler's
    // async work finish before survivors are committed.
    async _handleDomDrop(event, members, duplicated, undoBefore = []) {
        if (!members.some((m) => this._isDomDroppable(m.entity))) return false;
        const dropEl = document.elementFromPoint(event.clientX, event.clientY)
            ?.closest?.('[data-grid-entity-drop]');
        if (!dropEl || !this._domDropAccepts(dropEl, members)) return false;

        const memberIds = new Set(members.map((member) => member.entity.id));
        const preserveIds = new Set();
        const detail = {
            entityIds: members.map((m) => m.entity.id),
            sourceEntityIdByDraggedId: new Map(members.map((m) => [
                m.entity.id,
                m.sourceEntityId || m.entity.id
            ])),
            duplicated,
            altKey: event.altKey === true,
            registerUndo: (entry) => this.history.push(entry),
            respondWith: (promise) => { detail._response = promise; },
            preserveEntities: (ids = detail.entityIds) => {
                for (const id of ids || []) {
                    if (memberIds.has(id)) preserveIds.add(id);
                }
            }
        };
        const consumed = !dropEl.dispatchEvent(
            new CustomEvent('grid:entity-drop', { cancelable: true, detail }));
        if (!consumed) return false;

        try {
            await detail._response;
        } catch (e) {
            console.warn('[WorldInteractions] Entity drop handler failed:', e);
        }

        const entities = this.grid.modules.get('core.entities');
        const livePreserved = new Set([...preserveIds].filter((id) => entities?.api?.get?.(id)));
        if (duplicated && livePreserved.size) {
            // Alt-drag created temporary copies. A copy-style DOM target reads
            // them and then discards those ghosts, leaving the originals as
            // the source of truth.
            this._removeByIds([...livePreserved]);
            livePreserved.clear();
        } else if (livePreserved.size) {
            this._applyTransformSnapshots(
                undoBefore.filter((snapshot) => livePreserved.has(snapshot.id)),
                { commit: false }
            );
        }

        // Anything the handler neither took nor preserved (mixed selections)
        // stays where it was released — commit those transforms as a normal move.
        const spaces = this.grid.modules.get('core.spaces');
        const survivors = members.filter((m) =>
            entities?.api?.get?.(m.entity.id) && !livePreserved.has(m.entity.id));
        for (const member of survivors) {
            spaces?.api?.commitEntityTransform?.(
                member.entity.id,
                getParentAttachmentComponent(member.entity) ? { components: true } : undefined
            );
        }
        if (duplicated && survivors.length) {
            this._pushSpawnUndo('duplicate', survivors.map((m) => m.entity));
        }
        return true;
    }

    // Highlight the DOM drop target under a carried entity, mirroring the
    // folder drop-target outline.
    _updateDomDropHover() {
        const drag = this.dragState;
        const droppable = drag?.active && drag.members.some((m) => this._isDomDroppable(m.entity));
        let el = droppable
            ? document.elementFromPoint(drag.lastX, drag.lastY)?.closest?.('[data-grid-entity-drop]')
            : null;
        // Only promise the drop when the target actually takes these types.
        if (el && !this._domDropAccepts(el, drag.members)) el = null;
        if (el === this._domDropHover) return;
        this._domDropHover?.classList.remove('grid-entity-drop-hover');
        this._domDropHover = el || null;
        this._domDropHover?.classList.add('grid-entity-drop-hover');
    }

    // --- Folder drag-in / drag-out ---
    _isFolderDroppable(entity) {
        // Generated views (module-chip info files) are byteless projections
        // — storing or re-parenting them would create unopenable husks.
        if (entity.data?.generated) return false;
        return entity.type === 'core:file' || entity.type === 'core:directory';
    }

    _isInventoryDroppable(entity) {
        return this._isFolderDroppable(entity) ||
            (entity.type === 'core:module' && !!entity.data?.moduleId);
    }

    // Entities that DOM drop targets ([data-grid-entity-drop]) may accept:
    // files/folders (inventory) and module chips (the Cyberdeck).
    _isDomDroppable(entity) {
        return this._isFolderDroppable(entity) || entity.type === 'core:module';
    }

    // A drop target's dataset value may declare the entity types it accepts
    // ('core:module', 'core:file core:directory'); '1' means the legacy
    // accept-files-and-folders behavior.
    _domDropAccepts(el, members) {
        const spec = el?.dataset?.gridEntityDrop;
        if (!spec) return false;
        if (spec === '1') return members.some((m) => this._isFolderDroppable(m.entity));
        const types = new Set(spec.split(/\s+/));
        return members.some((m) => types.has(m.entity.type));
    }

    // Folders that cannot accept this drag: the dragged entities themselves
    // and any folder displayed as a (transitive) child of a dragged folder.
    _folderDropExclusions(members) {
        const memberIds = new Set(members.map((m) => m.entity.id));
        const excluded = new Set(memberIds);
        const entities = this.grid.modules.get('core.entities');

        for (const entity of entities?.api?.getAll?.() || []) {
            if (entity.type !== 'core:directory') continue;
            let current = entity;
            let guard = 0;
            while (current?.data?.parentDir && guard++ < 32) {
                if (memberIds.has(current.data.parentDir)) {
                    excluded.add(entity.id);
                    break;
                }
                current = entities?.api?.get?.(current.data.parentDir);
            }
        }
        return excluded;
    }

    _folderCaptures(folder, position) {
        return folder.capturesPoint?.(position) ?? position.distanceTo(folder.position) <= 1.2;
    }

    // Nearest folder that would take something dropped at `position`, or null.
    _findCaptureFolder(position, excluded) {
        const entities = this.grid.modules.get('core.entities');
        let best = null;
        let bestDistance = Infinity;

        for (const entity of entities?.api?.getAll?.() || []) {
            if (entity.type !== 'core:directory' || excluded.has(entity.id)) continue;
            const distance = position.distanceTo(entity.position);
            if (distance < bestDistance && this._folderCaptures(entity, position)) {
                best = entity;
                bestDistance = distance;
            }
        }
        return best;
    }

    // Child metadata for a folder record, from a live entity.
    _folderMetaFromEntity(entity) {
        const data = entity.data || {};
        const meta = {
            cid: data.childId || crypto.randomUUID(),
            name: data.name || (entity.type === 'core:directory' ? 'Folder' : 'File'),
            isDirectory: entity.type === 'core:directory'
        };
        if (data.visible === false) meta.visible = false;
        if (data.movementLocked === true) meta.movementLocked = true;
        if (data.selectionSurface === true) meta.selectionSurface = true;
        if (data.flatlandPresentation === 'ground') meta.flatlandPresentation = 'ground';
        if (flatlandOrder(data.flatlandOrder)) meta.flatlandOrder = data.flatlandOrder;
        // Ambient motion is an authored object property, so dropping a spinning
        // object into a folder must not quietly stop it.
        for (const flag of ['animate', 'rotate', 'rotateX', 'rotateZ']) {
            if (data[flag] === true) meta[flag] = true;
        }
        if (Number.isFinite(Number(data[PRESENTATION_EPOCH_FIELD]))) {
            meta[PRESENTATION_EPOCH_FIELD] = Math.max(
                0,
                Math.floor(Number(data[PRESENTATION_EPOCH_FIELD]))
            );
        }
        if (normalizeObjectRotationSpeed(data.rotationSpeed) !== DEFAULT_OBJECT_ROTATION_SPEED) {
            meta.rotationSpeed = normalizeObjectRotationSpeed(data.rotationSpeed);
        }
        if (meta.isDirectory) {
            meta.origin = data.origin || 'imported';
            meta.children = JSON.parse(JSON.stringify(data.children || []));
        } else {
            meta.size = data.size;
            meta.mimeType = data.mimeType;
            const modelUpAxis = getPortableModelUpAxis(
                data.mimeType,
                meta.name,
                data.modelUpAxis,
                entity.rotation
            );
            if (modelUpAxis) meta.modelUpAxis = modelUpAxis;
            if (data.loopAnimation === true) meta.loopAnimation = true;
            if (resolveMimeType(data.mimeType, meta.name).startsWith('video/')
                && data.autoplay === true) {
                meta.autoplay = true;
            }
            if (isGifType(data.mimeType, meta.name)
                && normalizeAnimationSpeed(data.animationSpeed) !== 1) {
                meta.animationSpeed = normalizeAnimationSpeed(data.animationSpeed);
            }
            if ((resolveMimeType(data.mimeType, meta.name).startsWith('video/')
                || resolveMimeType(data.mimeType, meta.name).startsWith('audio/'))
                && Number.isFinite(Number(data.playbackRate))
                && Number(data.playbackRate) !== 1) {
                meta.playbackRate = Math.min(4, Math.max(0.1, Number(data.playbackRate)));
            }
            if (Number.isFinite(Number(data.volume)) && Number(data.volume) !== 1) {
                meta.volume = Math.max(0, Number(data.volume));
            }
            if (data.showBezel === true) meta.showBezel = true;
            meta.hash = data.hash || null;
            meta.lastModified = data.lastModified;
        }
        return meta;
    }

    // Where the dragged group would land: the folder capturing the grabbed
    // entity, unless nothing in the group can live in a folder.
    _currentDropTarget(grabbed, members) {
        if (!members.some((m) => this._isFolderDroppable(m.entity))) return null;
        const target = this._findCaptureFolder(grabbed.position, this._folderDropExclusions(members));
        if (!target) return null;
        // All droppables already inside this folder → releasing is just a
        // rearrange, not a move.
        const moving = members.filter((m) =>
            this._isFolderDroppable(m.entity) && m.entity.data?.parentDir !== target.id);
        return moving.length ? target : null;
    }

    async _handleFolderDrop(grabbed, members) {
        const entities = this.grid.modules.get('core.entities');
        const ui = this.grid.modules.get('core.ui');
        const target = this._currentDropTarget(grabbed, members);

        if (target) {
            if (!this._canLocally(
                'entity:modify', target.data?.owner, target.data?.mutationAccess)) {
                ui?.api?.showNotification?.('You cannot modify that folder', 2500);
                return false;
            }
            const moving = members
                .map((m) => m.entity)
                .filter((e) => this._isFolderDroppable(e) && e.data?.parentDir !== target.id);
            await this._moveIntoFolder(target, moving);
            return true;
        }

        // No folder under the drop — children dragged clear of their own
        // folder become standalone objects again.
        const outbound = members
            .map((m) => m.entity)
            .filter((e) => {
                if (!this._isFolderDroppable(e) || !e.data?.parentDir) return false;
                const parent = entities?.api?.get?.(e.data.parentDir);
                if (!parent) return true; // orphaned view — promote it
                return !this._folderCaptures(parent, e.position);
            });
        if (!outbound.length) return false;

        await this._moveOutOfFolders(outbound);
        return true;
    }

    async _moveIntoFolder(target, moving) {
        const entities = this.grid.modules.get('core.entities');
        const spaces = this.grid.modules.get('core.spaces');
        const cloneChildren = (folder) => JSON.parse(JSON.stringify(folder.children || []));

        // Before-state for undo: the target's and every source folder's
        // children, plus full snapshots of consumed standalone entities.
        const affected = new Map([[target.id, cloneChildren(target)]]);
        const respawnSnapshots = [];

        for (const entity of moving) {
            const sourceId = entity.data?.parentDir;
            if (sourceId && !affected.has(sourceId)) {
                const source = entities?.api?.get?.(sourceId);
                if (source) affected.set(sourceId, cloneChildren(source));
            }
            if (!sourceId) respawnSnapshots.push(this._serializeEntity(entity));
        }

        let moved = 0;
        for (const entity of moving) {
            // A folder dragged in while expanded folds up first so its
            // transient children don't linger in the world.
            if (entity.expanded && typeof entity.toggleExpanded === 'function') {
                entity.toggleExpanded();
            }

            const meta = this._folderMetaFromEntity(entity);
            const source = entity.data?.parentDir
                ? entities?.api?.get?.(entity.data.parentDir)
                : null;

            if (source) {
                // Removing the record refreshes the source folder's view,
                // which despawns this entity.
                source.removeChild?.(entity.data.childId);
                source._commitRoot?.();
            }
            if (entities?.api?.get?.(entity.id)) entities.api.remove(entity.id);

            target.addChild(meta);
            moved++;
        }
        target._commitRoot?.();

        // After-state for redo.
        const affectedAfter = new Map(
            [...affected.keys()].map((id) => [id, cloneChildren(entities?.api?.get?.(id) || { children: [] })]));
        const respawnIds = respawnSnapshots.map((s) => s.id);

        const applyChildren = (states) => {
            for (const [id, children] of states) {
                const folder = entities?.api?.get?.(id);
                folder?.setChildren?.(JSON.parse(JSON.stringify(children)));
                folder?._commitRoot?.();
            }
        };
        this.history.push({
            label: 'move to folder',
            undo: async () => {
                applyChildren(affected);
                await this._respawnSnapshots(respawnSnapshots);
            },
            redo: () => {
                this._removeByIds(respawnIds);
                applyChildren(affectedAfter);
            }
        });

        spaces?.api?.commitEntityTransform?.(target.id);
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Moved ${moved} item${moved === 1 ? '' : 's'} into ${target.data?.name || 'folder'}`, 2500);
    }

    async _moveOutOfFolders(outbound) {
        const entities = this.grid.modules.get('core.entities');
        const spaces = this.grid.modules.get('core.spaces');
        const operations = [];

        for (const entity of outbound) {
            if (!this._canLocally('entity:spawn', null, null, entity.type)) continue;
            const parent = entities?.api?.get?.(entity.data.parentDir);
            if (parent && !this._canLocally(
                'entity:modify', parent.data?.owner, parent.data?.mutationAccess)) continue;

            // Capture everything needed before removeChild refreshes the
            // folder view and despawns this entity.
            const data = JSON.parse(JSON.stringify(entity.data || {}));
            delete data.transient;
            delete data.parentDir;
            delete data.childId;
            data.position = { x: entity.position.x, y: entity.position.y, z: entity.position.z };
            data.rotation = { x: entity.rotation.x, y: entity.rotation.y, z: entity.rotation.z };
            data.scale = { x: entity.scale.x, y: entity.scale.y, z: entity.scale.z };

            const removed = parent?.removeChild?.(entity.data.childId) || null;
            parent?._commitRoot?.();
            if (entities?.api?.get?.(entity.id)) entities.api.remove(entity.id);

            const spawned = await entities?.api?.spawn?.(entity.type, data, { userInitiated: true });
            if (!spawned) {
                if (removed) { parent?.addChild?.(removed); parent?._commitRoot?.(); }
                continue;
            }
            spaces?.api?.commitEntityTransform?.(spawned.id);

            operations.push({
                parentId: parent?.id || null,
                meta: removed?.meta || null,
                index: removed?.index ?? null,
                snapshot: this._serializeEntity(spawned)
            });
        }
        if (!operations.length) return;

        this.history.push({
            label: 'move out of folder',
            undo: () => {
                for (const op of operations) {
                    this._removeByIds([op.snapshot.id]);
                    const parent = op.parentId ? entities?.api?.get?.(op.parentId) : null;
                    if (parent && op.meta) {
                        parent.addChild(JSON.parse(JSON.stringify(op.meta)), op.index);
                        parent._commitRoot?.();
                    }
                }
            },
            redo: async () => {
                for (const op of operations) {
                    const parent = op.parentId ? entities?.api?.get?.(op.parentId) : null;
                    if (parent && op.meta) {
                        parent.removeChild(op.meta.cid);
                        parent._commitRoot?.();
                    }
                    await this._respawnSnapshots([op.snapshot]);
                }
            }
        });

        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Moved ${operations.length} item${operations.length === 1 ? '' : 's'} out of folder`, 2500);
    }

    // Green outline on the folder that would capture the drag if released.
    _updateDropTargetHighlight() {
        const drag = this.dragState;
        const target = drag?.active
            ? this._currentDropTarget(drag.entity, drag.members)
            : null;

        if (target?.id === this._dropTarget?.id) {
            this._dropTarget?.helper?.update();
            return;
        }

        this._clearDropTargetHighlight();
        if (!target?.mesh) return;

        const scene = this.grid.modules.get('core.scene');
        if (!scene?.scene) return;
        const helper = new SelectionBoxHelper(target.mesh, 0x00e676);
        scene.scene.add(helper);
        this._dropTarget = { id: target.id, helper };
    }

    _clearDropTargetHighlight() {
        if (!this._dropTarget) return;
        this._dropTarget.helper.removeFromParent();
        this._dropTarget.helper.dispose?.();
        this._dropTarget = null;
    }

    _exitPointerLock() {
        const scene = this.grid.modules.get('core.scene');
        // Free look owns the lock; releasing a drag shouldn't end it.
        if (scene?.freeLookActive) return;
        const canvas = scene?.renderer?.domElement;
        if (canvas && document.pointerLockElement === canvas) {
            document.exitPointerLock?.();
        }
    }

    // Yaw from horizontal mouse movement, pitch from vertical; holding Alt
    // remaps horizontal movement to roll (the otherwise unreachable axis).
    _rotateEntities(entityList, movementX, movementY, alt = false) {
        const speed = 0.01; // rad/px
        const flatland = this.grid.modules.get('core.scene')?.api?.isFlatlandPresentationActive?.() === true;
        for (const entity of entityList) {
            if (flatland) {
                this._rotateFlatlandEntity(entity, (movementX || 0) * speed);
                continue;
            }
            if (alt) {
                entity.rotation.z += (movementX || 0) * speed;
            } else {
                entity.rotation.y += (movementX || 0) * speed;
            }
            entity.rotation.x += (movementY || 0) * speed;
        }
    }

    _rotateFlatlandEntity(entity, angle, start = entity.rotation) {
        const quaternion = new THREE.Quaternion().setFromEuler(start);
        quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(
            new THREE.Vector3(0, 1, 0), angle));
        entity.rotation.setFromQuaternion(quaternion, entity.rotation.order);
    }

    // --- Rotate mode (context menu): mouse rotates, click locks in ---
    _beginRotate(entity) {
        this._cancelRotate();
        if (this._usesTouch()) return this._beginFreeTransform(entity, { mode: 'rotate' });

        const undoBefore = this._beginTransformEdit([entity]);

        this.rotateState = {
            entity,
            originalRotation: entity.rotation.clone(),
            // Unsnapped accumulator: Shift quantizes the displayed rotation
            // to 15° steps without freezing the mouse input.
            raw: entity.rotation.clone(),
            flatland: this.grid.modules.get('core.scene')?.api?.isFlatlandPresentationActive?.() === true,
            planarAngle: 0,
            undoBefore
        };

        window.addEventListener('mousemove', this._onRotateMouseMove);
        window.addEventListener('mousedown', this._onRotateMouseDown, true);
        window.addEventListener('keydown', this._onRotateKeyDown, true);

        this._showModeChip(this.rotateState.flatland
            ? 'Rotating in Flatland — move horizontally, Shift to snap · click to lock in · Esc to cancel'
            : 'Rotating — hold Alt for roll, Shift to snap · click to lock in · Esc to cancel');
    }

    _onRotateMouseMove(event) {
        if (!this.rotateState) return;
        const { entity, raw } = this.rotateState;
        const speed = 0.01; // rad/px

        if (this.rotateState.flatland) {
            this.rotateState.planarAngle += (event.movementX || 0) * speed;
            const step = THREE.MathUtils.degToRad(SNAP_ROTATION);
            const angle = event.shiftKey
                ? Math.round(this.rotateState.planarAngle / step) * step
                : this.rotateState.planarAngle;
            this._rotateFlatlandEntity(entity, angle, this.rotateState.originalRotation);
            return;
        }

        if (event.altKey) {
            raw.z += (event.movementX || 0) * speed;
        } else {
            raw.y += (event.movementX || 0) * speed;
        }
        raw.x += (event.movementY || 0) * speed;

        if (event.shiftKey) {
            const step = THREE.MathUtils.degToRad(SNAP_ROTATION);
            entity.rotation.set(
                Math.round(raw.x / step) * step,
                Math.round(raw.y / step) * step,
                Math.round(raw.z / step) * step
            );
        } else {
            entity.rotation.copy(raw);
        }
    }

    _onRotateMouseDown(event) {
        // Left or right click locks the rotation in.
        if (!this.rotateState || (event.button !== 0 && event.button !== 2)) return;
        event.stopPropagation();
        event.preventDefault();

        // Swallow the click that follows so it doesn't hit the world
        // (entity click, box select, free-look toggle).
        const suppress = (e) => { e.stopPropagation(); e.preventDefault(); };
        window.addEventListener('click', suppress, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', suppress, true), 0);

        const { entity, undoBefore } = this.rotateState;
        this._endRotateMode();

        this._pushTransformUndo('rotation', undoBefore);
    }

    _onRotateKeyDown(event) {
        if (!this.rotateState || event.key !== 'Escape') return;
        event.stopPropagation();
        this._cancelRotate();
    }

    _cancelRotate() {
        if (!this.rotateState) return;
        const { undoBefore } = this.rotateState;
        this._cancelTransformEdit(undoBefore);
        this._endRotateMode();
    }

    _endRotateMode() {
        this.rotateState = null;
        this._hideModeChip();
        window.removeEventListener('mousemove', this._onRotateMouseMove);
        window.removeEventListener('mousedown', this._onRotateMouseDown, true);
        window.removeEventListener('keydown', this._onRotateKeyDown, true);
    }

    // --- Box selection: configured mouse drag selects entities ---
    _onWorldMouseDown({ screenX, screenY, shift = false, button = 0, clickSelection = false }) {
        if (button !== 0) return;
        if (!this._canSelectObjects()) return;
        if (this.entityPick) {
            this._finishEntityPick(null);
            return;
        }
        if (this.moveState || this.dragState || this.boxState || this.rotateState || this._gizmoBusy()) return;
        if (this.pointerTools?.isDragSelectionEnabled(button) === false) return;

        this.boxState = {
            startX: screenX,
            startY: screenY,
            lastX: screenX,
            lastY: screenY,
            active: false,
            el: null,
            toggle: shift,
            clickSelection,
            button
        };

        window.addEventListener('mousemove', this._onBoxMouseMove);
        window.addEventListener('mouseup', this._onBoxMouseUp, true);
        window.addEventListener('keydown', this._onBoxKeyDown, true);
    }

    _onBoxMouseMove(event) {
        const box = this.boxState;
        if (!box) return;

        box.lastX = event.clientX;
        box.lastY = event.clientY;

        if (!box.active) {
            if (Math.hypot(box.lastX - box.startX, box.lastY - box.startY) < 4) return;
            box.active = true;
            box.el = document.createElement('div');
            box.el.style.cssText = 'position:fixed;pointer-events:none;z-index:10000;';
            this._styleBoxSelectionElement(box.el);
            document.body.appendChild(box.el);
        }

        const x = Math.min(box.startX, box.lastX);
        const y = Math.min(box.startY, box.lastY);
        box.el.style.left = `${x}px`;
        box.el.style.top = `${y}px`;
        box.el.style.width = `${Math.abs(box.lastX - box.startX)}px`;
        box.el.style.height = `${Math.abs(box.lastY - box.startY)}px`;
    }

    _onBoxMouseUp(event) {
        if (!this.boxState || event.button !== (this.boxState.button ?? 0)) return;

        const box = this.boxState;
        this._endBoxSelect();
        const toggle = box.toggle || event.shiftKey === true;

        if (!box.active) {
            // Plain click on empty space drops the current selection; a
            // Shift-click preserves it when a marquee never activates.
            // Combined mode lets the canvas click resolve the hit first.
            if (event.button === 0 && !toggle && !box.clickSelection) this._clearSelection();
            return;
        }

        const suppress = (e) => { e.stopPropagation(); e.preventDefault(); };
        window.addEventListener('click', suppress, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', suppress, true), 0);

        this._selectInRect(
            Math.min(box.startX, box.lastX),
            Math.min(box.startY, box.lastY),
            Math.max(box.startX, box.lastX),
            Math.max(box.startY, box.lastY),
            { toggle }
        );
    }

    _onBoxKeyDown(event) {
        if (!this.boxState || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        this._endBoxSelect();
        this._clearSelection();
    }

    _endBoxSelect() {
        this.boxState?.el?.remove();
        this.boxState = null;
        window.removeEventListener('mousemove', this._onBoxMouseMove);
        window.removeEventListener('mouseup', this._onBoxMouseUp, true);
        window.removeEventListener('keydown', this._onBoxKeyDown, true);
    }

    _selectInRect(minX, minY, maxX, maxY, { toggle = false } = {}) {
        if (!this._canSelectObjects()) { this._clearSelection(); return; }
        if (!toggle) this._clearSelection();

        const scene = this.grid.modules.get('core.scene');
        const entities = this.grid.modules.get('core.entities');
        const activeCamera = interactionCamera(scene);
        if (!activeCamera || !entities?.api?.getAll) return;

        // Components such as Parent / Attachment can own the rendered pose
        // without rewriting the entity's authored position. Test the live
        // visual root instead so a marquee neither catches the old anchor nor
        // misses the object where it is currently drawn. Deliberately avoid
        // setFromObject(): particle emitters and other component visuals may
        // extend far beyond the object and should not enlarge its selection
        // target.
        const selectionPoint = new THREE.Vector3();
        const all = entities.api.getAll();
        const visible = boxSelectionVisibility(all, activeCamera);
        for (const entity of all) {
            if (entity.type === 'core:avatar' || !entity.mesh?.visible) continue;
            if (!this._canLocally(
                'entity:modify', entity.data?.owner, entity.data?.mutationAccess)) continue;

            entity.mesh.updateWorldMatrix?.(true, false);
            entity.mesh.getWorldPosition(selectionPoint);
            const v = selectionPoint.project(activeCamera);
            if (![v.x, v.y, v.z].every(Number.isFinite)) continue;
            if (v.z < -1 || v.z > 1) continue; // behind the camera / out of range

            const sx = (v.x + 1) / 2 * window.innerWidth;
            const sy = (-v.y + 1) / 2 * window.innerHeight;
            if (sx < minX || sx > maxX || sy < minY || sy > maxY) continue;
            if (entity.data?.selectionSurface === true && !(toggle && this.selection.has(entity.id))) continue;
            if (!visible(entity, v)) continue;

            if (toggle && this.selection.has(entity.id)) {
                this._deselect(entity.id);
                continue;
            }

            const helper = new SelectionBoxHelper(entity.mesh, this._selectionHighlightNumber(), {
                entityId: entity.id
            });
            scene.scene.add(helper);
            this.selection.set(entity.id, { entity, helper });
        }

        if (this.selection.size > 0) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `${this.selection.size} selected — drag one to move all`, 2500);
        }
    }

    _onCameraSelectionClick({ entityId, object, point, shift = false }) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity || entity.type === 'core:avatar') return;
        const mediaAction = object?.userData?.mediaAction;
        if (mediaAction) {
            const requiredAction = mediaAction.startsWith('volume') ? 'entity:modify'
                : entity.mediaPlaybackRuntime?.()?.usesSharedPlayback?.() ? 'entity:media-control' : null;
            if (requiredAction && !this._canLocally(requiredAction, entity.data?.owner, entity.data?.mutationAccess)) return;
            if (entity.mediaControls?.handleMouseDown?.(object, point)) return;
        }
        if (entity.type === 'core:file' && entity.isMediaFile?.()) entity.toggleMediaControls?.();
        if (!this._canSelectObjects()) return;
        if (!this._canLocally('entity:modify', entity.data?.owner, entity.data?.mutationAccess)) return;
        if (shift && this.selection.has(entityId)) { this._deselect(entityId); return; }
        if (!shift) this._clearSelection();
        if (this.selection.has(entityId) || !entity.mesh) return;
        const helper = new SelectionBoxHelper(entity.mesh, this._selectionHighlightNumber(), { entityId });
        this.grid.modules.get('core.scene')?.scene?.add(helper);
        this.selection.set(entityId, { entity, helper });
    }

    _deselect(id) {
        if (this.freeTransform?.selectionDriven && this.freeTransform.entity.id === id) this._endFreeTransform();
        const entry = this.selection.get(id);
        if (!entry) return;
        entry.helper.removeFromParent();
        entry.helper.dispose?.();
        this.selection.delete(id);
    }

    _clearSelection() {
        this._selectionGroupKey = null;
        this._selectionGroupHelper?.removeFromParent();
        this._selectionGroupHelper?.dispose();
        this._selectionGroupHelper = null;
        for (const id of [...this.selection.keys()]) this._deselect(id);
    }

    // --- Raycast helpers ---
    _mouseRay(clientX, clientY) {
        const scene = this.grid.modules.get('core.scene');
        const activeCamera = interactionCamera(scene);
        if (!activeCamera) return null;

        const ndc = new THREE.Vector2(
            (clientX / window.innerWidth) * 2 - 1,
            -(clientY / window.innerHeight) * 2 + 1
        );

        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(ndc, activeCamera);
        return raycaster.ray;
    }

    _raycastGround(clientX, clientY) {
        const ray = this._mouseRay(clientX, clientY);
        if (!ray) return null;

        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        const point = new THREE.Vector3();
        return ray.intersectPlane(groundPlane, point) ? point : null;
    }

    // Intersect the mouse ray with a camera-facing vertical plane through
    // `anchor`, so vertical mouse motion maps directly to height.
    _raycastHeightPlane(clientX, clientY, anchor) {
        const scene = this.grid.modules.get('core.scene');
        const ray = this._mouseRay(clientX, clientY);
        const activeCamera = interactionCamera(scene);
        if (!ray || !activeCamera) return null;

        const normal = new THREE.Vector3();
        activeCamera.getWorldDirection(normal);
        normal.y = 0;
        if (normal.lengthSq() === 0) return null;
        normal.normalize();

        const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, anchor);
        const point = new THREE.Vector3();
        return ray.intersectPlane(plane, point) ? point : null;
    }
}
