// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { buildAvatarProperties } from '../src/modules/core/ui/AvatarProperties.js';
import { ACTIVE_AVATAR } from '../src/modules/core/presence/AvatarEditing.js';
import { registerModelAttachmentSource, listModelAttachmentTargets } from '../src/modules/core/assets/ModelAttachmentTargets.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { XRInteractionManager } from '../src/modules/core/webxr/XRInteractionManager.js';
import * as THREE from 'three';

import {
    DEFAULT_OBJECTS_MENU_VIEW,
    OBJECTS_MENU_ENTITY_DRAG_MIME,
    ObjectsMenu,
    arrangeObjectMenuHierarchy,
    filterObjectMenuHierarchy,
    describeEntityIssues,
    describeEntityMedia,
    formatFileSize,
    getEntityCategory,
    getEntityFileSize,
    getEntityLabel,
    getEntityTags,
    matchesEntityQuery,
    mediaActivityLabel,
    sortObjectLibraryItems,
    sortObjectMenuEntities
} from '../src/modules/core/ui/ObjectsMenu.js';
import { BASIC_OBJECT_LIBRARY_ITEMS } from '../src/modules/core/ui/ObjectLibrary.js';
import { ContextMenu } from '../src/modules/core/ui/ContextMenu.js';
import {
    WorldInteractions,
    getDefaultFileDoubleClickAction,
    getFileDoubleClickAction,
    getFileDoubleClickActions,
    getGoToPose,
    normalizeFileViewerTarget
} from '../src/modules/core/ui/WorldInteractions.js';
import { InputController } from '../src/modules/core/input/InputController.js';
import {
    hydrateMarkdownView,
    isMarkdownFile,
    renderMarkdown
} from '../src/modules/core/ui/MarkdownRenderer.js';
import CoreLegacy from '../src/modules/core/legacy/index.js';
import CoreUI, { bindUiApi } from '../src/modules/core/ui/index.js';
import CoreScene, {
    intersectEntityPickupTarget
} from '../src/modules/core/scene/index.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { Entity, setEntityPersistenceTransform } from '../src/modules/core/entities/Entity.js';
import { FileEntity } from '../src/modules/core/files/entities/FileEntity.js';
import { DirectoryEntity } from '../src/modules/core/files/entities/DirectoryEntity.js';
import {
    COMPONENT_DRAG_MIME,
    COMPONENT_TEMPLATE_DRAG_MIME,
    COMPONENT_TARGET_DRAG_MIME,
    ComponentEditor,
    consumeTrustedComponentEditorAction,
    directionFromYawPitch,
    formatMediaTime,
    yawPitchFromDirection
} from '../src/modules/core/ui/ComponentEditor.js';
import { createTriggerComponentDefinition } from '../src/modules/core/components/builtins/TriggerComponent.js';
import { createInteractionComponentDefinition } from '../src/modules/core/components/builtins/InteractionComponent.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { resolveObjectInteraction } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { createSpaceSpawnPointComponentDefinition } from '../src/modules/core/components/builtins/SpaceSpawnPointComponent.js';
import { createStateMachineComponentDefinition } from '../src/modules/core/components/builtins/StateMachineComponent.js';
import { createBehaviorComponentDefinition } from '../src/modules/core/components/builtins/BehaviorComponent.js';
import { resolveAttachmentWorldMatrix, createParentAttachmentComponentDefinition, ParentAttachmentComponentRuntime } from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import { ModelBonePoseManager } from '../src/modules/core/assets/ModelBonePose.js';
import {
    SELECTION_BOX_LINE_WIDTH,
    SelectionBoxHelper
} from '../src/modules/core/ui/SelectionBoxHelper.js';
import {
    normalizeSelectionColor,
    selectionColorNumber,
    selectionColorRgba
} from '../src/modules/core/ui/SelectionAppearance.js';
import {
    shouldConfirmObjectDelete
} from '../src/modules/core/ui/DeletionPreferences.js';
import {
    clipboardAdvertisesFiles,
    clipboardExtensionForMimeType,
    readClipboardPayload,
    snapshotClipboardData
} from '../src/modules/core/files/ClipboardIngest.js';

test('clipboard MIME names preserve supported media and document extensions', () => {
    assert.equal(clipboardExtensionForMimeType('image/gif'), 'gif');
    assert.equal(clipboardExtensionForMimeType('image/svg+xml'), 'svg');
    assert.equal(clipboardExtensionForMimeType('video/quicktime'), 'mov');
    assert.equal(clipboardExtensionForMimeType('model/gltf-binary'), 'glb');
    assert.equal(clipboardExtensionForMimeType('model/vrm'), 'vrm');
    assert.equal(clipboardExtensionForMimeType('application/vrm'), 'vrm');
    assert.equal(clipboardExtensionForMimeType('application/pdf'), 'pdf');
    assert.equal(clipboardExtensionForMimeType('application/octet-stream'), 'bin');
});

test('paste-event files take precedence over filename and source text', () => {
    const gif = new File(['GIF89a'], 'dancing-cat.gif', { type: 'image/gif' });
    const payload = snapshotClipboardData({
        files: [gif],
        types: ['Files', 'text/plain'],
        items: [{
            kind: 'file',
            getAsFile: () => gif
        }, {
            kind: 'string'
        }],
        getData: () => 'dancing-cat.gif'
    });

    assert.deepEqual(payload.files, [gif]);
    assert.equal(payload.files[0], gif,
        'the genuine File identity remains available to the Electron reference bridge');
    assert.equal(payload.text, '');
});

test('paste snapshots reject companion text when a file is advertised without readable bytes', () => {
    for (const shape of ['type only', 'protected items', 'protected types', 'DOMStringList']) {
        let textReads = 0;
        const clipboardData = {
            files: [], items: [], types: ['Files', 'text/plain'],
            getData() { textReads++; return 'copied-video.mp4'; }
        };
        if (shape === 'protected items') Object.defineProperty(clipboardData, 'items', {
            get() { throw new Error('protected'); }
        });
        if (shape === 'protected types') {
            clipboardData.items = [{ kind: 'file', getAsFile: () => null }];
            Object.defineProperty(clipboardData, 'types', { get() { throw new Error('protected'); } });
        }
        if (shape === 'DOMStringList') clipboardData.types = { contains: type => type === 'Files' };
        assert.equal(clipboardAdvertisesFiles(clipboardData), true, shape);
        assert.deepEqual(snapshotClipboardData(clipboardData), { files: [], text: '' }, shape);
        assert.equal(textReads, 0, shape);
    }
    const text = { files: [], items: [], types: ['text/plain', 'text/uri-list'], getData: () => 'https://example.test/file.mp4' };
    assert.equal(clipboardAdvertisesFiles(text), false);
    assert.deepEqual(snapshotClipboardData(text), { files: [], text: 'https://example.test/file.mp4' });
});

test('rich clipboard reads keep GIF and video bytes instead of companion text', async () => {
    const payload = await readClipboardPayload({
        async read() {
            return [{
                types: ['text/plain', 'image/gif'],
                async getType(type) {
                    if (type === 'image/gif') {
                        return new Blob(['GIF89a'], { type });
                    }
                    return new Blob(['animation.gif'], { type: 'text/plain' });
                }
            }, {
                types: ['video/quicktime'],
                async getType(type) {
                    return new Blob(['movie'], { type });
                }
            }];
        }
    }, { now: 1234 });

    assert.equal(payload.text, '');
    assert.equal(payload.files.length, 2);
    assert.deepEqual(
        payload.files.map(({ name, type }) => ({ name, type })),
        [
            { name: 'pasted-1234.gif', type: 'image/gif' },
            { name: 'pasted-1234-2.mov', type: 'video/quicktime' }
        ]
    );
});

test('a denied rich clipboard read does not degrade a copied file into filename text', async () => {
    let textReads = 0;
    await assert.rejects(readClipboardPayload({
        async read() {
            throw new DOMException('denied', 'NotAllowedError');
        },
        async readText() {
            textReads++;
            return 'copied-video.mp4';
        }
    }), /denied/);
    assert.equal(textReads, 0);
});

test('selection appearance colors normalize for storage, Three, and marquee CSS', () => {
    assert.equal(normalizeSelectionColor('#AbC'), '#aabbcc');
    assert.equal(normalizeSelectionColor('not-a-color', '#123456'), '#123456');
    assert.equal(selectionColorNumber('#12abef'), 0x12abef);
    assert.equal(selectionColorRgba('#12abef', 0.16), 'rgba(18,171,239,0.16)');
});

test('world left presses prevent native text selection before starting a marquee', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = { innerWidth: 100, innerHeight: 100 };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const canvas = {};
    const emitted = [];
    const focusEvents = [];
    globalThis.document = {
        activeElement: {
            blur() {
                focusEvents.push('blur');
            }
        }
    };
    const sceneModule = Object.create(CoreScene);
    sceneModule.renderer = { domElement: canvas };
    sceneModule.scene = new THREE.Scene();
    sceneModule.camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
    sceneModule.navigationCamera = sceneModule.camera;
    sceneModule.renderCamera = sceneModule.camera;
    sceneModule.raycaster = new THREE.Raycaster();
    sceneModule.mouse = new THREE.Vector2();
    sceneModule.freeLookActive = false;
    sceneModule.grid = {
        modules: {
            emit(type, detail) {
                emitted.push([type, detail]);
            }
        }
    };

    let prevented = 0;
    sceneModule.onCanvasMouseDown({
        target: canvas,
        button: 0,
        clientX: 25,
        clientY: 40,
        shiftKey: false,
        preventDefault() {
            focusEvents.push('preventDefault');
            prevented += 1;
        }
    });

    assert.equal(prevented, 1);
    assert.deepEqual(focusEvents, ['blur', 'preventDefault'],
        'focus leaves the active window control before the browser default is canceled');
    assert.equal(emitted[0]?.[0], 'world:mousedown');

    sceneModule.onCanvasMouseDown({
        target: {},
        button: 0,
        preventDefault() {
            prevented += 1;
        }
    });
    assert.equal(prevented, 1, 'presses outside the world canvas keep browser defaults');
    assert.deepEqual(focusEvents, ['blur', 'preventDefault'],
        'presses outside the world canvas do not blur the active control');
});

test('object deletion confirmation defaults protect groups but not single objects', () => {
    assert.equal(shouldConfirmObjectDelete({}, 1), false);
    assert.equal(shouldConfirmObjectDelete({}, 2), true);
    assert.equal(shouldConfirmObjectDelete({ confirmSingleObjectDelete: true }, 1), true);
    assert.equal(shouldConfirmObjectDelete({ confirmGroupObjectDelete: false }, 2), false);
});

test('Delete action targets the current selection and prevents the browser default', () => {
    const interactions = Object.create(WorldInteractions.prototype);
    const first = { id: 'first' };
    const second = { id: 'second' };
    interactions.selection = new Map([
        [first.id, { entity: first }],
        [second.id, { entity: second }]
    ]);
    interactions.moveState = null;
    interactions.dragState = null;
    interactions.rotateState = null;
    interactions.boxState = null;
    let requested = null;
    interactions._confirmAndDeleteEntities = (targets) => {
        requested = targets;
        return Promise.resolve(true);
    };
    let prevented = false;

    interactions._onDeleteSelection({
        preventDefault() { prevented = true; }
    });

    assert.equal(prevented, true);
    assert.deepEqual(requested, [first, second]);
});

test('object delete warnings cancel or allow deletion according to single and group settings', async (t) => {
    const previousConfirm = globalThis.confirm;
    t.after(() => {
        if (previousConfirm === undefined) delete globalThis.confirm;
        else globalThis.confirm = previousConfirm;
    });

    const settings = {};
    const interactions = Object.create(WorldInteractions.prototype);
    interactions._deleteConfirmationPending = false;
    interactions.grid = {
        modules: {
            get(id) {
                if (id === 'core.storage') return {
                    api: { getUserSettings: async () => ({ ...settings }) }
                };
                if (id === 'core.ui') return { api: { confirm: async ({ message }) => globalThis.confirm(message) } };
                if (id === 'core.entities') return { api: { get: (id) => [first, second].find((entity) => entity.id === id) } };
                return null;
            }
        }
    };
    interactions._canLocally = () => true;
    const deleted = [];
    interactions._deleteEntities = (targets) => {
        deleted.push(targets.map(({ id }) => id));
        return true;
    };
    const first = { id: 'first', data: {} };
    const second = { id: 'second', data: {} };
    const prompts = [];
    globalThis.confirm = (message) => {
        prompts.push(message);
        return false;
    };

    assert.equal(await interactions._confirmAndDeleteEntities([first]), true);
    assert.deepEqual(deleted, [['first']]);
    assert.deepEqual(prompts, []);

    assert.equal(await interactions._confirmAndDeleteEntities([first, second]), false);
    assert.deepEqual(deleted, [['first']]);
    assert.match(prompts.at(-1), /delete these 2 objects/i);

    settings.confirmGroupObjectDelete = false;
    assert.equal(await interactions._confirmAndDeleteEntities([first, second]), true);
    assert.deepEqual(deleted.at(-1), ['first', 'second']);

    settings.confirmSingleObjectDelete = true;
    globalThis.confirm = (message) => {
        prompts.push(message);
        return true;
    };
    assert.equal(await interactions._confirmAndDeleteEntities([second]), true);
    assert.match(prompts.at(-1), /delete this object/i);
});

test('pending object deletion is cancelled after UI teardown', async (t) => {
    const previousConfirm = globalThis.confirm;
    t.after(() => {
        if (previousConfirm === undefined) delete globalThis.confirm;
        else globalThis.confirm = previousConfirm;
    });

    const harness = createHarness(t);
    let resolveSettings;
    harness.modulesById.get('core.storage').api.getUserSettings = () =>
        new Promise((resolve) => { resolveSettings = resolve; });

    const interactions = new WorldInteractions(harness.grid);
    interactions._canLocally = () => true;
    let prompts = 0;
    let deletions = 0;
    globalThis.confirm = () => {
        prompts++;
        return true;
    };
    interactions._deleteEntities = () => {
        deletions++;
        return true;
    };

    const deletion = interactions._confirmAndDeleteEntities([
        { id: 'first', data: {} }
    ]);
    interactions.destroy();
    resolveSettings({ confirmSingleObjectDelete: true });

    assert.equal(await deletion, false);
    assert.equal(prompts, 0);
    assert.equal(deletions, 0);
    assert.equal(interactions._deleteConfirmationPending, false);
});

test('selection appearance ignores a settings load that finishes after UI teardown', async (t) => {
    const harness = createHarness(t);
    let resolveSettings;
    harness.modulesById.get('core.storage').api.getUserSettings = () =>
        new Promise((resolve) => { resolveSettings = resolve; });

    const interactions = new WorldInteractions(harness.grid);
    let applied = 0;
    interactions._applySelectionAppearance = () => { applied++; };
    const loading = interactions._loadSelectionAppearance();

    interactions.destroy();
    resolveSettings({ selectionHighlightColor: '#ff00aa' });
    await loading;

    assert.equal(applied, 0);
});

test('world interaction hover follows visible picking, live settings, moving targets and component eligibility', (t) => {
    const h = createHarness(t);
    const canvas = {};
    const scene = Object.assign(Object.create(CoreScene), {
        scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(75, 1.6, 0.1, 1000),
        renderer: { domElement: canvas }, raycaster: new THREE.Raycaster(), mouse: new THREE.Vector2(),
        grid: h.grid, _hoverOnCanvas: true, _hoverX: 640, _hoverY: 400, _hoverDirty: false
    });
    h.document.elementFromPoint = () => canvas;
    const registry = new ComponentRegistry();
    registry.register(createInteractionComponentDefinition());
    registry.register(createTriggerComponentDefinition());
    const entity = { id: 'interactive', data: { components: [{ id: 'interaction', type: 'interaction', version: 1 }] },
        mesh: new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()) };
    entity.mesh.position.z = -5;
    entity.mesh.userData.entityId = entity.id;
    scene.scene.add(entity.mesh);
    scene.scene.updateMatrixWorld(true);
    h.modulesById.set('core.scene', scene);
    h.modulesById.get('core.entities').api.get = id => id === entity.id ? entity : null;
    h.modulesById.set('core.components', { api: { getInteraction: () =>
        resolveObjectInteraction(entity.data.components, registry) } });
    const world = new WorldInteractions(h.grid, h.windowManager);
    world.init();
    const render = () => h.grid.modules.emit('scene:before-render');
    render();
    assert.equal(world._interactionHoverHighlight, null, 'opt in by default');
    h.grid.modules.emit('settings:changed', { key: 'highlightInteractableObjects', value: true });
    render();
    assert.equal(scene.hoveredEntityId, entity.id);
    assert.ok(world._getInteraction(entity.id));
    let helper = world._interactionHoverHighlight.helper;
    assert.equal(helper.parent, scene.scene);
    assert.equal(helper.userData.selectionEntityId, undefined);
    assert.deepEqual(scene.raycaster.intersectObject(helper), [], 'hover chrome never steals input');
    const foreground = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    foreground.position.z = -2; foreground.userData.entityId = 'noninteractive';
    scene.scene.add(foreground); foreground.updateMatrixWorld(true); render();
    assert.equal(world._interactionHoverHighlight, null, 'foreground objects occlude interactions behind them');
    foreground.removeFromParent(); foreground.geometry.dispose(); foreground.material.dispose();
    render();
    helper = world._interactionHoverHighlight.helper;
    h.grid.modules.emit('settings:changed', { key: 'selectionHighlightColor', value: '#ff00aa' });
    assert.equal(helper.material.color.getHex(), 0xff00aa);
    let disposed = 0;
    helper.geometry.addEventListener('dispose', () => disposed++);
    entity.mesh.position.x = 20; entity.mesh.updateMatrixWorld(true); render();
    assert.equal(world._interactionHoverHighlight, null, 'moving away clears without mouse movement');
    assert.equal(disposed, 1);
    entity.mesh.position.x = 0; entity.mesh.updateMatrixWorld(true); render();
    assert.ok(world._interactionHoverHighlight);
    h.document.elementFromPoint = () => ({}); render();
    assert.equal(world._interactionHoverHighlight, null, 'windows block hover through the canvas');
    h.document.elementFromPoint = () => canvas;
    entity.data.components[0].enabled = false; render();
    assert.equal(world._interactionHoverHighlight, null);
    entity.data.components = [{ id: 'trigger', type: 'trigger', version: 1, properties: { event: 'interact' } }];
    render(); assert.ok(world._interactionHoverHighlight, 'interact triggers need no Interaction component');
    entity.data.components[0].properties.event = 'space-enter'; render();
    assert.equal(world._interactionHoverHighlight, null, 'unrelated triggers are not interactable');
    entity.data.components[0].properties.event = 'interact';
    const parent = new THREE.Group(); scene.scene.add(parent); parent.add(entity.mesh);
    parent.visible = false; render();
    assert.equal(world._interactionHoverHighlight, null, 'hidden roots stay hidden');
    parent.visible = true;
    scene.freeLookActive = true; scene._hoverOnCanvas = false;
    scene._hoverX = 0; scene._hoverY = 0;
    render(); assert.ok(world._interactionHoverHighlight, 'mouse look targets the center');
    h.grid.modules.emit('settings:changed', { key: 'highlightInteractableObjects', value: false });
    assert.equal(world._interactionHoverHighlight, null, 'turning off clears immediately');
    h.grid.modules.emit('settings:changed', { key: 'highlightInteractableObjects', value: true });
    render(); assert.ok(world._interactionHoverHighlight);
    h.grid.modules.emit('module:before-unload', { id: 'core.components' });
    assert.equal(world._interactionHoverHighlight, null, 'dependency unload clears synchronously');
    h.grid.modules.getState = () => 'disabled'; render();
    assert.equal(world._interactionHoverHighlight, null, 'disabled components provide no hover affordance');
    world.destroy();
    entity.mesh.geometry.dispose(); entity.mesh.material.dispose();
});

test('active-space highlight override applies to everyone and survives policy edits, leaving, reloads and teardown', (t) => {
    const h = createHarness(t);
    const scene = { scene: new THREE.Scene(), hoveredEntityId: 'interactive' };
    const entity = { id: 'interactive', mesh: new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()) };
    scene.scene.add(entity.mesh);
    h.modulesById.set('core.scene', scene);
    h.modulesById.get('core.entities').api.get = () => entity;
    h.modulesById.set('core.components', { api: { getInteraction: () => ({ label: 'Interact' }) } });
    const rule = { type: 'space-users', properties: { disableInteractionHighlight: true, exemptInteractionAdmins: true } };
    let layer = 2;
    h.modulesById.set('core.spaces', { api: {
        getActiveLayer: () => layer, getSpaceComponents: id => id === 2 ? [rule] : []
    } });
    for (let reload = 0; reload < 3; reload++) {
        const world = new WorldInteractions(h.grid);
        world._applySelectionAppearance({ highlightInteractableObjects: true });
        world._updateInteractionHoverHighlight();
        assert.equal(world._interactionHoverHighlight, null);
        assert.equal(world.highlightInteractableObjects, true, 'space policy preserves the personal preference');
        layer = 3; world._updateInteractionHoverHighlight();
        assert.ok(world._interactionHoverHighlight, 'leaving restores personal highlighting');
        layer = 2; world._updateInteractionHoverHighlight();
        assert.equal(world._interactionHoverHighlight, null);
        rule.enabled = false; world._updateInteractionHoverHighlight();
        assert.ok(world._interactionHoverHighlight, 'disabled Users component has no override');
        rule.enabled = true; rule.properties.disableInteractionHighlight = false;
        world._updateInteractionHoverHighlight(); assert.ok(world._interactionHoverHighlight);
        scene.renderer = { xr: { isPresenting: true } }; world._updateInteractionHoverHighlight();
        assert.equal(world._interactionHoverHighlight, null, 'desktop hover does not leak into XR');
        scene.renderer.xr.isPresenting = false; world._updateInteractionHoverHighlight();
        const helper = world._interactionHoverHighlight.helper;
        world.destroy();
        assert.equal(helper.parent, null);
        assert.equal(world._interactionHoverHighlight, null);
        rule.properties.disableInteractionHighlight = true;
    }
    entity.mesh.geometry.dispose(); entity.mesh.material.dispose();
});

test('module chips with stable ids are eligible for inventory storage', () => {
    const interactions = Object.create(WorldInteractions.prototype);
    assert.equal(interactions._isInventoryDroppable({
        type: 'core:module', data: { moduleId: 'ext.generated' }
    }), true);
    assert.equal(interactions._isInventoryDroppable({
        type: 'core:module', data: {}
    }), false);
    assert.equal(interactions._isInventoryDroppable({
        type: 'core:file', data: { generated: true }
    }), false);
});

test('module artifact context action emits a provider-neutral review request', () => {
    const entity = {
        id: 'review-chip',
        type: 'core:module',
        data: {
            moduleId: 'ext.generated',
            integrity: `sha256-${'a'.repeat(64)}`,
            artifact: { hash: 'b'.repeat(64) }
        }
    };
    let menuItems = null;
    const emitted = [];
    const modules = new Map([
        ['core.entities', { api: { get: (id) => id === entity.id ? entity : null } }],
        ['core.ui', { api: { showContextMenu: (_x, _y, items) => { menuItems = items; } } }]
    ]);
    const interactions = new WorldInteractions({
        modules: {
            get: (id) => modules.get(id) || null,
            getState: () => null,
            emit: (event, payload) => emitted.push({ event, payload })
        }
    });

    interactions._onEntityRightClick({
        entityId: entity.id,
        screenX: 10,
        screenY: 20
    });
    const review = menuItems.find((item) => item.label === 'Review Module Artifact');
    assert.ok(review);
    review.action();

    assert.deepEqual(emitted, [{
        event: 'module-artifact:review-requested',
        payload: { entityId: entity.id }
    }]);
});

test('selection outlines use thick screen-space lines and follow object bounds', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 4, 6));
    mesh.position.set(5, 7, 11);

    const helper = new SelectionBoxHelper(mesh);
    assert.equal(helper.material.linewidth, SELECTION_BOX_LINE_WIDTH);
    assert.equal(helper.material.depthTest, false);
    assert.equal(helper.frustumCulled, false);
    assert.equal(helper.geometry.instanceCount, 12);

    const endpoints = () => helper.geometry.attributes.instanceStart.data.array;
    const uniqueAxisValues = (axis) => [...new Set(
        Array.from(endpoints()).filter((_, index) => index % 3 === axis)
    )].sort((a, b) => a - b);

    assert.deepEqual(uniqueAxisValues(0), [4, 6]);
    assert.deepEqual(uniqueAxisValues(1), [5, 9]);
    assert.deepEqual(uniqueAxisValues(2), [8, 14]);

    mesh.position.x = 9;
    helper.update();
    assert.deepEqual(uniqueAxisValues(0), [8, 10]);

    helper.onBeforeRender({
        getSize(target) { target.set(1600, 900); }
    });
    assert.deepEqual(helper.material.resolution.toArray(), [1600, 900]);
    helper.dispose();

    const interactiveMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    const interactive = new SelectionBoxHelper(interactiveMesh, 0x44aaff, {
        entityId: 'cube'
    });
    interactive.material.resolution.set(1000, 1000);
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    const edge = new THREE.Vector3(1, 1, 1).project(camera);
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(edge.x, edge.y), camera);
    assert.equal(interactive.userData.selectionEntityId, 'cube');
    assert.ok(raycaster.intersectObject(interactive, false).length > 0,
        'interactive selection chrome can be picked along a visible edge');
    interactive.dispose();
    interactiveMesh.geometry.dispose();
});

test('entity pickup falls back to an interactive selection outline', () => {
    const entityMesh = { isMesh: true, userData: { entityId: 'cube' } };
    const passiveOutline = { isMesh: true, userData: {} };
    const selectionOutline = {
        isMesh: true,
        userData: { selectionEntityId: 'cube' }
    };
    const scene = {
        traverseVisible(visitor) {
            visitor(entityMesh);
            visitor(passiveOutline);
            visitor(selectionOutline);
        }
    };
    const selectionHit = { object: selectionOutline, point: new THREE.Vector3() };
    const calls = [];
    const raycaster = {
        intersectObjects(objects) {
            calls.push(objects);
            return objects.includes(selectionOutline) ? [selectionHit] : [];
        }
    };

    assert.equal(intersectEntityPickupTarget(raycaster, scene), selectionHit);
    assert.deepEqual(calls, [[entityMesh], [selectionOutline]],
        'passive chrome is ignored and the outline is only tested after entity surfaces miss');

    const entityHit = { object: entityMesh, point: new THREE.Vector3() };
    calls.length = 0;
    raycaster.intersectObjects = (objects) => {
        calls.push(objects);
        return objects.includes(entityMesh) ? [entityHit] : [selectionHit];
    };
    assert.equal(intersectEntityPickupTarget(raycaster, scene), entityHit);
    assert.deepEqual(calls, [[entityMesh]], 'the outline never steals a direct entity hit');
});

class FakeClassList {
    constructor(element) {
        this.element = element;
    }

    _tokens() {
        return new Set(this.element.className.split(/\s+/).filter(Boolean));
    }

    _write(tokens) {
        this.element.className = [...tokens].join(' ');
    }

    contains(name) {
        return this._tokens().has(name);
    }

    add(...names) {
        const tokens = this._tokens();
        for (const name of names) tokens.add(name);
        this._write(tokens);
    }

    remove(...names) {
        const tokens = this._tokens();
        for (const name of names) tokens.delete(name);
        this._write(tokens);
    }

    toggle(name, force) {
        const tokens = this._tokens();
        const enabled = force === undefined ? !tokens.has(name) : !!force;
        if (enabled) tokens.add(name);
        else tokens.delete(name);
        this._write(tokens);
        return enabled;
    }
}

class FakeElement {
    constructor(tagName, document) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = document;
        this.parentNode = null;
        this.children = [];
        this.style = { setProperty(name, value) { this[name] = value; } };
        this.dataset = {};
        this.attributes = new Map();
        this.listeners = new Map();
        this.className = '';
        this.classList = new FakeClassList(this);
        this.id = '';
        this.textContent = '';
        this.value = '';
        this.type = '';
        this.title = '';
        this.tabIndex = -1;
        this._innerHTML = '';
        // Scroll model: emptying a node drops the offset of every scroll
        // container it sits in (the browser clamps against content it can
        // measure), and focus() drags the offset to the focused element unless
        // the caller opts out. Both are what make a rebuilt list jump.
        this.scrollTop = 0;
        this.scrollLeft = 0;
    }

    _dropAncestorScroll() {
        for (let node = this; node; node = node.parentNode) {
            node.scrollTop = 0;
            node.scrollLeft = 0;
        }
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
    }

    appendChild(node) {
        if (node.parentNode) node.parentNode.removeChild(node);
        this.children.push(node);
        node.parentNode = this;
        return node;
    }

    removeChild(node) {
        const index = this.children.indexOf(node);
        if (index >= 0) this.children.splice(index, 1);
        node.parentNode = null;
        return node;
    }

    replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this._dropAncestorScroll();
        this.append(...nodes);
    }

    remove() {
        this.parentNode?.removeChild(this);
    }

    replaceWith(node) {
        const parent = this.parentNode;
        if (!parent) return;
        const index = parent.children.indexOf(this);
        if (node.parentNode) node.parentNode.removeChild(node);
        parent.children.splice(index, 1, node);
        node.parentNode = parent;
        this.parentNode = null;
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains(node));
    }

    get isConnected() {
        let node = this;
        while (node.parentNode) node = node.parentNode;
        return node === this.ownerDocument.body || node === this.ownerDocument.head;
    }

    get firstElementChild() {
        return this.children[0] || null;
    }

    set innerHTML(value) {
        this._innerHTML = String(value);
        this.replaceChildren();
    }

    get innerHTML() {
        return this._innerHTML;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    removeAttribute(name) {
        this.attributes.delete(name);
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }

    removeEventListener(type, listener) {
        const handlers = this.listeners.get(type);
        if (!handlers) return;
        const index = handlers.indexOf(listener);
        if (index >= 0) handlers.splice(index, 1);
    }

    dispatch(type, overrides = {}) {
        const target = overrides.target || this;
        const event = {
            key: '',
            clientX: 0,
            clientY: 0,
            preventDefault() {},
            stopPropagation() {},
            ...overrides,
            target,
            currentTarget: this
        };
        for (const listener of this.listeners.get(type) || []) listener(event);
        return event;
    }

    matches(selector) {
        if (selector === '.context-menu-item:not(.disabled)') {
            return this.classList.contains('context-menu-item') && !this.classList.contains('disabled');
        }
        const attribute = selector.match(/^\[([^=]+)="([^"]+)"\]$/);
        if (attribute) return this.getAttribute(attribute[1]) === attribute[2];
        if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
        if (selector.startsWith('#')) return this.id === selector.slice(1);
        return this.tagName === selector.toUpperCase();
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
        const matches = [];
        const visit = (node) => {
            for (const child of node.children) {
                if (child.matches(selector)) matches.push(child);
                visit(child);
            }
        };
        visit(this);
        return matches;
    }

    closest(selector) {
        const selectors = selector.split(',').map((part) => part.trim());
        let node = this;
        while (node) {
            if (selectors.some((candidate) => node.matches(candidate))) return node;
            node = node.parentNode;
        }
        return null;
    }

    getBoundingClientRect() {
        return { left: 10, top: 20, right: 210, bottom: 52, width: 200, height: 32 };
    }

    focus(options = null) {
        this.ownerDocument.activeElement = this;
        if (options?.preventScroll !== true) this._dropAncestorScroll();
    }

    select() {
        this.selectionStart = 0;
        this.selectionEnd = String(this.value || '').length;
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head', this);
        this.body = new FakeElement('body', this);
        this.activeElement = null;
        this.listeners = new Map();
    }

    createElement(tagName) {
        return new FakeElement(tagName, this);
    }

    getElementById(id) {
        return this.head.querySelector(`#${id}`) || this.body.querySelector(`#${id}`);
    }

    querySelectorAll(selector) {
        return [
            ...this.head.querySelectorAll(selector),
            ...this.body.querySelectorAll(selector)
        ];
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }

    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }
}

function makeEntity(id, type, {
    name = null,
    displayLabel = null,
    title = null,
    tags = null,
    tag = null,
    owner = null,
    size = undefined,
    visible = true,
    transient = false,
    position = { x: 0, y: 0, z: 0 }
} = {}) {
    return {
        id,
        type,
        data: { name, displayLabel, title, tags, tag, owner, size, transient },
        position,
        mesh: { visible }
    };
}

function createHarness(t, { entities = [], activeIds = [], currentUser = null, localPresence = null } = {}) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const previousOption = globalThis.Option;
    const document = new FakeDocument();
    globalThis.document = document;
    // Select-based panes construct options with the DOM's `Option` constructor.
    globalThis.Option = function Option(text, value) {
        const option = document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    const windowListeners = new Map();
    const fakeWindow = {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener(type, listener, options = false) {
            const capture = options === true || options?.capture === true;
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push({ listener, capture });
        },
        removeEventListener(type, listener, options = false) {
            const capture = options === true || options?.capture === true;
            const entries = windowListeners.get(type);
            if (!entries) return;
            const index = entries.findIndex((entry) =>
                entry.listener === listener && entry.capture === capture);
            if (index >= 0) entries.splice(index, 1);
        },
        dispatch(type, overrides = {}) {
            const originalPreventDefault = overrides.preventDefault;
            const event = {
                defaultPrevented: false,
                ...overrides
            };
            event.preventDefault = () => {
                event.defaultPrevented = true;
                originalPreventDefault?.();
            };
            const entries = [...(windowListeners.get(type) || [])];
            for (const { listener, capture } of entries) {
                if (capture) listener(event);
            }
            for (const { listener, capture } of entries) {
                if (!capture) listener(event);
            }
            return event;
        }
    };
    globalThis.window = fakeWindow;

    const storage = new Map();
    const storageWrites = [];
    const contextMenus = [];
    const emitted = [];
    const listeners = new Map();
    const state = { entities, activeIds: new Set(activeIds) };

    const inputApi = {
        bind() {},
        on() {},
        off() {}
    };
    const storageApi = {
        get(key, fallback) {
            return storage.has(key) ? structuredClone(storage.get(key)) : structuredClone(fallback);
        },
        set(key, value) {
            storage.set(key, structuredClone(value));
            storageWrites.push({ key, value: structuredClone(value) });
        }
    };
    const uiApi = {
        showContextMenu(x, y, items, context) {
            contextMenus.push({ x, y, items, context });
        }
    };
    const modulesById = new Map([
        ['core.input', { api: inputApi }],
        ['core.storage', { api: storageApi }],
        ['core.entities', { api: { getAll: () => state.entities } }],
        ['core.spaces', { api: { getActiveEntityIds: () => new Set(state.activeIds) } }],
        ['core.ui', { api: uiApi }]
    ]);
    if (currentUser) {
        modulesById.set('core.users', { api: { getCurrentUser: () => currentUser } });
    }
    if (localPresence) {
        modulesById.set('core.presence', {
            api: {
                getLocalPresence: () => localPresence,
                on() {},
                off() {}
            }
        });
    }
    const grid = {
        modules: {
            get(id) {
                return modulesById.get(id) || null;
            },
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(listener);
            },
            off(event, listener) {
                listeners.get(event)?.delete(listener);
            },
            emit(event, payload) {
                emitted.push({ event, payload });
                for (const listener of listeners.get(event) || []) listener(payload);
            }
        }
    };
    const windowManager = {
        windows: new Set(),
        registerKind(kind, builder) {
            this.kind = kind;
            this.builder = builder;
        },
        create(options) {
            let closed = false;
            const win = {
                ...options,
                entityId: null,
                activateCount: 0,
                toggle3DCount: 0,
                activate() { this.activateCount++; },
                toggle3D() { this.toggle3DCount++; },
                setTitle(title) { this.title = title; },
                refresh: null,
                setTab: null,
                close: () => {
                    if (closed) return;
                    closed = true;
                    options.onDispose?.();
                    this.windows.delete(win);
                }
            };
            win.refresh = typeof options.refresh === 'function'
                ? () => options.refresh(win)
                : null;
            win.setTab = typeof options.setTab === 'function'
                ? (name) => options.setTab(name, win)
                : null;
            this.windows.add(win);
            this.created = win;
            return win;
        }
    };
    const menu = new ObjectsMenu(grid, windowManager);
    menu.init();

    t.after(() => {
        menu.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    return {
        document,
        grid,
        menu,
        state,
        storage,
        storageWrites,
        contextMenus,
        emitted,
        listeners,
        window: fakeWindow,
        windowListeners,
        windowManager,
        modulesById
    };
}

test('undo and redo chords are claimed before Z can move the player down', (t) => {
    let controller = null;
    let interactions = null;
    t.after(() => {
        interactions?.destroy();
        controller?.dispose();
    });

    const harness = createHarness(t);
    controller = new InputController();
    interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.init();

    let undos = 0;
    let redos = 0;
    interactions.history.undo = () => { undos++; };
    interactions.history.redo = () => { redos++; };

    const commandUndo = harness.window.dispatch('keydown', {
        code: 'KeyZ',
        key: 'z',
        metaKey: true,
        target: harness.document.body
    });
    assert.equal(commandUndo.defaultPrevented, true);
    assert.equal(undos, 1);
    assert.equal(controller.keys.down, false,
        'Command+Z must not also activate the default KeyZ movement binding');

    const commandRedo = harness.window.dispatch('keydown', {
        code: 'KeyZ',
        key: 'z',
        metaKey: true,
        shiftKey: true,
        target: harness.document.body
    });
    assert.equal(commandRedo.defaultPrevented, true);
    assert.equal(redos, 1);
    assert.equal(controller.keys.down, false,
        'Command+Shift+Z must not also activate the default KeyZ movement binding');

    const controlUndo = harness.window.dispatch('keydown', {
        code: 'KeyZ',
        key: 'z',
        ctrlKey: true,
        target: harness.document.body
    });
    assert.equal(controlUndo.defaultPrevented, true);
    assert.equal(undos, 2, 'Control+Z follows the same protected path on Windows/Linux');
    assert.equal(controller.keys.down, false);

    const tree = harness.document.createElement('div');
    tree.setAttribute('role', 'tree');
    const treeItem = harness.document.createElement('div');
    treeItem.setAttribute('role', 'treeitem');
    tree.append(treeItem);
    harness.document.body.append(tree);

    // The tree has no undo of its own, and its own edits go on this same
    // history, so swallowing the chord would only make them unreachable.
    const treeUndo = harness.window.dispatch('keydown', {
        code: 'KeyZ',
        key: 'z',
        metaKey: true,
        target: treeItem
    });
    assert.equal(treeUndo.defaultPrevented, true,
        'a focused Objects tree still reaches the world history with Command+Z');
    assert.equal(undos, 3, 'world undo runs from inside Grid UI that has no undo of its own');
    assert.equal(controller.keys.down, false);

    let duplicates = 0;
    interactions._duplicateSelection = () => { duplicates++; };
    const treeDuplicate = harness.window.dispatch('keydown', {
        code: 'KeyD',
        key: 'd',
        metaKey: true,
        target: treeItem
    });
    assert.equal(treeDuplicate.defaultPrevented, false,
        'a focused Objects tree keeps ownership of Command+D');
    assert.equal(duplicates, 0, 'world duplication does not run behind a focused Objects tree');
    assert.equal(controller.keys.right, false);

    // Clicking a panel button — adding a component, toggling one off — leaves
    // that button focused. The edit it just made is on this history, so the
    // chord has to reach it from there.
    const panelButton = harness.document.createElement('button');
    harness.document.body.append(panelButton);
    const buttonUndo = harness.window.dispatch('keydown', {
        code: 'KeyZ',
        key: 'z',
        metaKey: true,
        target: panelButton
    });
    assert.equal(buttonUndo.defaultPrevented, true);
    assert.equal(undos, 4, 'an edit made from a panel button stays undoable');

    // A text caret is the exception: the field answers with its own text undo.
    const textField = harness.document.createElement('input');
    textField.type = 'text';
    harness.document.body.append(textField);
    const fieldUndo = harness.window.dispatch('keydown', {
        code: 'KeyZ',
        key: 'z',
        metaKey: true,
        target: textField
    });
    assert.equal(fieldUndo.defaultPrevented, false,
        'a focused text field keeps Command+Z for its own text undo');
    assert.equal(undos, 4);

    harness.window.dispatch('keydown', {
        code: 'KeyZ',
        key: 'z',
        target: harness.document.body
    });
    assert.equal(controller.keys.down, true, 'unmodified Z remains the move-down binding');
    harness.window.dispatch('keyup', {
        code: 'KeyZ',
        key: 'z',
        target: harness.document.body
    });
    assert.equal(controller.keys.down, false);
});

test('disposing object Properties releases the active component editor', (t) => {
    const object = makeEntity('component-host', 'core:cube', {
        name: 'Component Host',
        owner: 'local-user'
    });
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const beforeComponent = harness.listeners.get('component:changed')?.size || 0;
    const beforeEntity = harness.listeners.get('entity:changed')?.size || 0;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    const options = interactions._buildPropertiesOptions(
        object.id,
        'Components',
        { entityId: object.id, tab: 'Components' }
    );
    assert.equal(harness.listeners.get('component:changed')?.size, beforeComponent + 1);
    assert.equal(harness.listeners.get('entity:changed')?.size, beforeEntity + 1);

    options.onDispose();
    options.onDispose();
    assert.equal(harness.listeners.get('component:changed')?.size || 0, beforeComponent);
    assert.equal(harness.listeners.get('entity:changed')?.size || 0, beforeEntity);
});

test('unavailable objects expose a safe Info inspector without provider editors', (t) => {
    const object = {
        id: 'missing-provider-object',
        type: 'ext.missing:artifact',
        data: {
            owner: 'remote-user',
            components: [{ id: 'opaque', type: 'ext.missing:behavior' }],
            providerState: { color: '<not interpreted>' }
        },
        position: new THREE.Vector3(1, 2, 3),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group(),
        isUnavailableType: true,
        unavailableReason: 'unregistered',
        presentation: { label: 'Preserved artifact' }
    };
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    const options = interactions._buildPropertiesOptions(
        object.id,
        'Components',
        { entityId: object.id, tab: 'Components' }
    );
    harness.document.body.appendChild(options.content);
    const tabLabels = options.content.querySelectorAll('button')
        .map((button) => button.textContent)
        .filter((label) => ['Properties', 'Access', 'Components', 'Info', 'Data'].includes(label));

    assert.equal(options.title, 'Properties — Unavailable ext.missing:artifact');
    assert.deepEqual(tabLabels, ['Info', 'Access']);
    assert.equal(options.content.querySelector('strong')?.textContent,
        'Object provider unavailable');
    assert.ok(options.content.querySelectorAll('span').some((span) =>
        span.textContent.includes('custom rendering, behavior, interactions, and components are paused')));
    assert.equal(options.content.querySelector('.component-editor'), null);
    assert.deepEqual(interactions._getMultiPropertyTargets([object.id]), [],
        'bulk property editors do not expose opaque provider fields either');
    options.content.remove();
    options.onDispose();
});

test('same-ID implementation replacement retargets an existing selection', (t) => {
    const original = makeEntity('selected-provider-object', 'ext.provider:artifact');
    original.mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial()
    );
    const replacement = makeEntity(original.id, original.type);
    replacement.isUnavailableType = true;
    replacement.mesh = new THREE.Group();
    replacement.mesh.add(new THREE.Mesh(
        new THREE.BoxGeometry(0.5, 0.5, 0.5),
        new THREE.MeshBasicMaterial()
    ));
    const harness = createHarness(t, {
        entities: [original],
        activeIds: [original.id]
    });
    const scene = new THREE.Scene();
    harness.modulesById.set('core.scene', { scene });
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.init();
    const oldHelper = new SelectionBoxHelper(original.mesh, 0x44aaff, {
        entityId: original.id
    });
    scene.add(oldHelper);
    interactions.selection.set(original.id, { entity: original, helper: oldHelper });
    interactions.freeTransform = { entity: null };

    harness.state.entities = [replacement];
    assert.doesNotThrow(() => {
        harness.grid.modules.emit('entity:implementation-replaced', {
            id: replacement.id,
            type: replacement.type,
            entity: replacement,
            previousEntity: original,
            unavailable: true
        });
    }, 'a cleared free-transform target does not crash implementation replacement');

    const selected = interactions.selection.get(original.id);
    assert.equal(selected?.entity, replacement);
    assert.notEqual(selected?.helper, oldHelper);
    assert.equal(oldHelper.parent, null);
    assert.equal(selected?.helper?.parent, scene);

    interactions.destroy();
    original.mesh.geometry.dispose();
    original.mesh.material.dispose();
    replacement.mesh.children[0].geometry.dispose();
    replacement.mesh.children[0].material.dispose();
});

test('Properties refreshes preserve expanded component editor sections', (t) => {
    const object = makeEntity('refreshing-component-host', 'core:cube', {
        name: 'Refreshing Component Host',
        owner: 'local-user'
    });
    object.data.components = [{
        id: 'persistent-trigger',
        type: 'trigger',
        version: 1,
        enabled: true,
        properties: { event: 'interact', actions: [] }
    }];
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.document.createDocumentFragment = () => harness.document.createElement('fragment');
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const definition = createTriggerComponentDefinition();
    harness.modulesById.set('core.components', { api: {
        listDefinitions: () => [definition],
        getComponents: () => structuredClone(object.data.components),
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready', message: '' })
    } });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const options = interactions._buildPropertiesOptions(
        object.id,
        'Components',
        { entityId: object.id, tab: 'Components' }
    );
    harness.document.body.appendChild(options.content);

    const firstEditor = options.content.querySelector('.component-editor');
    firstEditor.querySelector('.ce-expand').dispatch('click');
    assert.equal(firstEditor.querySelectorAll('.ce-card-body').length, 1);

    options.refresh({ setTitle() {} });

    const refreshedEditor = options.content.querySelector('.component-editor');
    assert.notEqual(refreshedEditor, firstEditor);
    assert.equal(refreshedEditor.querySelectorAll('.ce-card-body').length, 1);
    assert.equal(
        refreshedEditor.querySelector('.ce-expand').getAttribute('aria-label'),
        'Collapse component'
    );
    options.onDispose();
});

test('the empty-world menu can teleport to its point and groups primitive shapes', (t) => {
    const harness = createHarness(t);
    let prefabLibraryOpens = 0;
    harness.modulesById.set('core.inventory', {
        api: { openPrefabs: () => { prefabLibraryOpens++; } }
    });
    harness.modulesById.set('core.scene', {
        camera: { position: { x: 8, y: 4.5, z: 9 } },
        api: {
            getCameraMode: () => 'third',
            getWalkMode: () => true,
            getPlayerPose: () => ({ position: { x: 8, y: 1.25, z: 5 } })
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const point = { x: 1, y: 2, z: 3 };
    const spawnCalls = [];
    const teleportCalls = [];
    interactions._spawn = (type, target) => spawnCalls.push({ type, target });
    interactions.teleportTo = (position) => {
        teleportCalls.push(position);
        return true;
    };

    interactions._onWorldRightClick({ point, screenX: 40, screenY: 60 });

    assert.equal(harness.contextMenus.length, 1);
    const [{ x, y, items, context }] = harness.contextMenus;
    assert.equal(x, 40);
    assert.equal(y, 60);
    assert.equal(context.point, point);
    assert.deepEqual(
        items.filter((item) => item.label).map((item) => item.label),
        ['Go To', 'Shapes', 'Empty Object', 'New Folder', 'Add Files…', 'Paste From Clipboard', 'Prefabs…',
            'Undo', 'Redo']
    );
    items.find((item) => item.label === 'Go To').action();
    assert.deepEqual(teleportCalls, [{ x: 1, y: 1.55, z: 3 }]);
    items.find((item) => item.label === 'Prefabs…').action();
    assert.equal(prefabLibraryOpens, 1);

    const shapes = items.find((item) => item.label === 'Shapes');
    assert.deepEqual(
        shapes.submenu.map((item) => item.label),
        ['Cube', 'Sphere', 'Pyramid', 'Cylinder', 'Plane', 'Capsule', 'Torus']
    );
    shapes.submenu.at(-1).action();
    assert.deepEqual(spawnCalls, [{ type: 'core:torus', target: point }]);
    items.find((item) => item.label === 'Empty Object').action();
    assert.deepEqual(spawnCalls.at(-1), { type: 'core:group', target: point });

    harness.modulesById.set('core.permissions', { api: { can: () => false } });
    interactions._onWorldRightClick({ point, screenX: 80, screenY: 100 });
    const deniedShapes = harness.contextMenus.at(-1).items
        .find((item) => item.label === 'Shapes');
    assert.equal(deniedShapes.disabled, true);
    assert.ok(deniedShapes.submenu.every((item) => item.disabled));
    assert.equal(harness.contextMenus.at(-1).items
        .find((item) => item.label === 'Empty Object').disabled, true);
});

test('the paste hotkey places copied files in front of the camera and ignores companion text', async (t) => {
    const harness = createHarness(t);
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(2, 4, 7);
    camera.lookAt(-1, 1, -5);
    camera.updateMatrixWorld(true);
    harness.modulesById.set('core.scene', { camera });

    const spawned = [];
    harness.modulesById.set('core.files', {
        api: {
            async spawnFileEntity(file, position, options) {
                spawned.push({ file, position, options });
                return { id: `pasted-${spawned.length}` };
            }
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const gif = new File(['GIF89a'], 'party.gif', { type: 'image/gif' });
    let prevented = 0;

    const result = await interactions._onClipboardPaste({
        target: harness.document.body,
        clipboardData: {
            files: [gif],
            items: [{ kind: 'file', getAsFile: () => gif }],
            getData: () => 'party.gif'
        },
        preventDefault() {
            prevented++;
        }
    });

    const expected = camera.position.clone().addScaledVector(
        camera.getWorldDirection(new THREE.Vector3()),
        3
    );
    assert.equal(result, 1);
    assert.equal(prevented, 1);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].file, gif);
    assert.deepEqual(spawned[0].position, {
        x: expected.x,
        y: Math.max(expected.y, 0.5),
        z: expected.z
    });
    assert.deepEqual(spawned[0].options, { referenceEligible: false });
});

test('the paste hotkey never creates filename text from unavailable file bytes', async (t) => {
    const harness = createHarness(t);
    let spawns = 0;
    harness.modulesById.set('core.files', { api: { async spawnFileEntity() { spawns++; } } });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    let prevented = 0;
    const result = await interactions._onClipboardPaste({
        target: harness.document.body,
        clipboardData: { files: [], items: [], types: ['Files', 'text/plain'], getData: () => 'movie.mov' },
        preventDefault() { prevented++; }
    });
    assert.equal(result, false);
    assert.equal(spawns, 0);
    assert.equal(prevented, 0, 'unsupported payload remains available to its native recipient');
});

test('the paste hotkey leaves editable fields and browser surfaces in control', async (t) => {
    const harness = createHarness(t);
    let spawns = 0;
    harness.modulesById.set('core.files', {
        api: {
            async spawnFileEntity() {
                spawns++;
                return {};
            }
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const file = new File(['image'], 'photo.png', { type: 'image/png' });
    const input = harness.document.createElement('input');
    let prevented = 0;

    const result = await interactions._onClipboardPaste({
        target: input,
        clipboardData: { files: [file] },
        preventDefault() {
            prevented++;
        }
    });

    assert.equal(result, false);
    assert.equal(prevented, 0);
    assert.equal(spawns, 0);

    const browser = harness.document.createElement('webview');
    const browserResult = await interactions._onClipboardPaste({
        target: browser,
        clipboardData: { files: [file] },
        preventDefault() {
            prevented++;
        }
    });
    assert.equal(browserResult, false);
    assert.equal(prevented, 0);
    assert.equal(spawns, 0);
});

test('supported objects expose the preferred Save as Prefab action', async (t) => {
    const object = makeEntity('prefab-source', 'core:cube', { name: 'Radio' });
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const staleCalls = [];
    const liveCalls = [];
    harness.modulesById.set('core.inventory', {
        api: {
            canCreatePrefab: (candidate) => candidate === object,
            createPrefab: async (id) => {
                staleCalls.push(id);
                return { id: 'prefab-1', name: 'Radio' };
            }
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 20,
        screenY: 30,
        source: 'world'
    });
    const save = harness.contextMenus.at(-1).items.find((item) =>
        item.label === 'Save as Prefab');
    assert.ok(save);
    assert.equal(save.disabled, false);

    // An open menu can span a module reload. The action must resolve the live
    // API instead of invoking the definition that supplied its disabled state.
    harness.modulesById.set('core.inventory', {
        api: {
            createPrefab: async (id) => {
                liveCalls.push(id);
                return { id: 'prefab-2', name: 'Radio' };
            }
        }
    });
    await save.action();
    assert.deepEqual(staleCalls, []);
    assert.deepEqual(liveCalls, [object.id]);
});

test('the right-click inventory action copies and leaves the world object in place', async (t) => {
    const file = makeEntity('note-file', 'core:file', { name: 'notes.txt' });
    const harness = createHarness(t, { entities: [file], activeIds: [file.id] });
    harness.modulesById.get('core.entities').api.get = (id) => id === file.id ? file : null;
    const captures = [];
    harness.modulesById.set('core.inventory', {
        api: {
            canCaptureEntity: () => true,
            captureEntities: async (ids, path, opts) => {
                captures.push({ ids, path, opts });
                return { captured: ids.length, undo: async () => {}, redo: async () => {} };
            }
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.selection.set(file.id, { entity: file, helper: null });
    let cleared = 0;
    interactions._clearSelection = () => { cleared++; };

    interactions._onEntityRightClick({
        entityId: file.id,
        screenX: 20,
        screenY: 30,
        source: 'world'
    });
    const menu = harness.contextMenus.at(-1).items;
    assert.equal(menu.find((item) => item.label === 'Store in Inventory'), undefined,
        'the menu no longer offers the move that emptied the spot');
    const copy = menu.find((item) => item.label === 'Copy to Inventory');
    assert.ok(copy);
    assert.equal(copy.disabled, false);

    await copy.action();
    assert.deepEqual(captures, [{ ids: [file.id], path: [], opts: { keep: true } }]);
    assert.equal(interactions.history.undoStack.at(-1).label, 'copy to inventory');
    assert.equal(cleared, 0,
        'the source object survives a copy, so its selection still means something');
});

test('the Inventory capture check owns copy authority when available', (t) => {
    const file = makeEntity('shared-file', 'core:file', { name: 'shared.txt' });
    const harness = createHarness(t, { entities: [file], activeIds: [file.id] });
    harness.modulesById.get('core.entities').api.get = (id) => id === file.id ? file : null;
    const capturable = [];
    let allowCapture = true;
    harness.modulesById.set('core.inventory', {
        api: {
            canCaptureEntity: (entity, opts) => {
                capturable.push(opts);
                return allowCapture;
            },
            captureEntities: async () => null
        }
    });
    // A viewer who owns the object may modify it but may not duplicate it.
    let allowDuplicate = false;
    harness.modulesById.set('core.permissions', {
        api: { can: (action) => action !== 'entity:duplicate' || allowDuplicate }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const openCopyItem = () => {
        interactions._onEntityRightClick({
            entityId: file.id,
            screenX: 20,
            screenY: 30,
            source: 'world'
        });
        return harness.contextMenus.at(-1).items
            .find((item) => item.label === 'Copy to Inventory');
    };

    assert.equal(openCopyItem().disabled, false,
        'the inventory may allow an owned item while visiting without layer spawn authority');

    allowCapture = false;
    allowDuplicate = true;
    assert.equal(openCopyItem().disabled, true,
        'the inventory may reject a foreign item despite generic duplicate authority');
    assert.deepEqual(capturable.at(-1), { keep: true },
        'the inventory is asked about copy authority, not move authority');
});

test('the Inventory copy action falls back to duplicate authority without a capture check', (t) => {
    const file = makeEntity('legacy-file', 'core:file', { name: 'legacy.txt' });
    const harness = createHarness(t, { entities: [file], activeIds: [file.id] });
    harness.modulesById.get('core.entities').api.get = (id) => id === file.id ? file : null;
    harness.modulesById.set('core.inventory', {
        api: { captureEntities: async () => null }
    });
    let allowDuplicate = false;
    harness.modulesById.set('core.permissions', {
        api: { can: (action) => action !== 'entity:duplicate' || allowDuplicate }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const openCopyItem = () => {
        interactions._onEntityRightClick({
            entityId: file.id,
            screenX: 20,
            screenY: 30,
            source: 'world'
        });
        return harness.contextMenus.at(-1).items
            .find((item) => item.label === 'Copy to Inventory');
    };

    assert.equal(openCopyItem().disabled, true);
    allowDuplicate = true;
    assert.equal(openCopyItem().disabled, false);
});

test('a multi-selection copies every storable object into Inventory at once', async (t) => {
    const first = makeEntity('first-file', 'core:file', { name: 'a.txt' });
    const second = makeEntity('second-file', 'core:file', { name: 'b.txt' });
    const cube = makeEntity('plain-cube', 'core:cube', { name: 'Cube' });
    const harness = createHarness(t, {
        entities: [first, second, cube],
        activeIds: [first.id, second.id, cube.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    const captures = [];
    harness.modulesById.set('core.inventory', {
        api: {
            canCaptureEntity: () => true,
            captureEntities: async (ids, path, opts) => {
                captures.push({ ids, path, opts });
                return { captured: ids.length, undo: async () => {}, redo: async () => {} };
            }
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    for (const entity of [first, second, cube]) {
        interactions.selection.set(entity.id, { entity, helper: null });
    }

    interactions._onEntityRightClick({
        entityId: first.id,
        screenX: 20,
        screenY: 30,
        source: 'world'
    });
    const copy = harness.contextMenus.at(-1).items
        .find((item) => item.label === 'Copy 2 to Inventory');
    assert.ok(copy, 'the count names only the objects the inventory can hold');
    await copy.action();
    assert.deepEqual(captures, [{
        ids: [first.id, second.id],
        path: [],
        opts: { keep: true }
    }]);
});

test('Properties windows stay pinned per object and reuse only the same object', (t) => {
    const first = makeEntity('radio', 'core:cube', { name: 'Old Radio' });
    const second = makeEntity('lamp', 'core:sphere', { name: 'Desk Lamp' });
    const harness = createHarness(t, {
        entities: [first, second],
        activeIds: [first.id, second.id]
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions._buildPropertiesOptions = (entityId, initialTab, params) => ({
        title: interactions._propertiesWindowTitle(
            entityId === first.id ? first : second),
        content: harness.document.createElement('div'),
        setTab(name) { params.tab = name; },
        onDispose() {}
    });

    const firstWindow = interactions._showProperties(first, 20, 30);
    const secondWindow = interactions._showProperties(second, 50, 60);
    assert.equal(harness.windowManager.windows.size, 2);
    assert.equal(firstWindow.title, 'Properties — Old Radio');
    assert.equal(secondWindow.title, 'Properties — Desk Lamp');

    assert.equal(interactions._showProperties(first, 80, 90), firstWindow);
    assert.equal(firstWindow.activateCount, 1);
    assert.equal(harness.windowManager.windows.size, 2);
    interactions._showProperties(first, 80, 90, 'Info');
    assert.equal(firstWindow.params.tab, 'Info');
    assert.equal(firstWindow.activateCount, 2);

    firstWindow.close();
    assert.equal(harness.windowManager.windows.size, 1);
    assert.equal(harness.windowManager.windows.has(secondWindow), true);
});

test('open Properties windows refresh movement lock changes from menus, history, and peers', async (t) => {
    const object = makeEntity('lockable-object', 'core:cube', { name: 'Lockable' });
    object.position = new THREE.Vector3();
    object.rotation = new THREE.Euler();
    object.scale = new THREE.Vector3(1, 1, 1);
    object.mesh = new THREE.Group();
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = () => object;
    let commits = 0;
    harness.modulesById.get('core.spaces').api.commitEntityTransform = () => { commits++; };
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.init();
    const win = interactions._showProperties(object, 20, 30);
    const lockInput = () => win.content.querySelector('.entity-properties-movement-lock-toggle');
    assert.equal(win.content.children[0].contains(lockInput()), true,
        'movement lock stays in the top tools beside object visibility');
    assert.equal(win.content.children[2].querySelector('.entity-properties-movement-lock-toggle'), null,
        'movement lock is no longer buried in the Properties tab fields');
    assert.equal(lockInput()?.checked, false);

    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 44,
        screenY: 55,
        source: 'world'
    });
    const edit = harness.contextMenus.at(-1).items.find((item) => item.label === 'Edit');
    edit.submenu.find((item) => item.label === 'Lock Drag Movement').action();
    assert.equal(lockInput()?.checked, true);
    assert.equal(commits, 1);
    assert.equal(interactions.history.undoStack.length, 1);

    await interactions.history.undo();
    assert.equal(Object.hasOwn(object.data, 'movementLocked'), false);
    assert.equal(lockInput()?.checked, false);
    assert.equal(commits, 2);

    await interactions.history.redo();
    assert.equal(object.data.movementLocked, true);
    assert.equal(lockInput()?.checked, true);
    assert.equal(commits, 3);

    lockInput().checked = false;
    lockInput().dispatch('change');
    assert.equal(object.data.movementLocked, false);
    assert.equal(interactions.history.undoStack.length, 2,
        'unlocking from Properties is a separate history entry');
    await interactions.history.undo();
    assert.equal(object.data.movementLocked, true);
    assert.equal(lockInput()?.checked, true);
    await interactions.history.redo();
    assert.equal(object.data.movementLocked, false);
    assert.equal(lockInput()?.checked, false);

    object.data.movementLocked = false;
    harness.grid.modules.emit('entity:changed', {
        id: object.id,
        entity: object,
        reason: 'remote-transform'
    });
    assert.equal(lockInput()?.checked, false);
    const surface = () => win.content.querySelector('.entity-properties-selection-surface-toggle');
    assert.equal(surface().checked, false);
    surface().checked = true;
    surface().dispatch('change');
    assert.equal(object.data.selectionSurface, true);
    assert.equal(lockInput().checked, false);
    await interactions.history.undo();
    assert.equal(surface().checked, false);
    assert.equal(Object.hasOwn(object.data, 'selectionSurface'), false);
    await interactions.history.redo();
    assert.equal(surface().checked, true);
    assert.equal(object.data.movementLocked, false);
    interactions.destroy();
});

test('Properties top controls stay available across tabs and synchronize every copy', async (t) => {
    const object = makeEntity('visibility-object', 'core:cube', {
        name: 'Visibility Object',
        owner: 'local-user'
    });
    object.position = new THREE.Vector3();
    object.rotation = new THREE.Euler();
    object.scale = new THREE.Vector3(1, 1, 1);
    object.mesh = new THREE.Group();
    object.applyVisibility = function applyVisibility(layerVisible = true) {
        this.mesh.visible = layerVisible === true && this.data.visible !== false;
        return true;
    };
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    const commits = [];
    const spacesApi = harness.modulesById.get('core.spaces').api;
    spacesApi.refreshEntityVisibility = (id) => {
        if (id !== object.id) return false;
        return object.applyVisibility(true);
    };
    spacesApi.commitEntityTransform = (id, options) => commits.push({ id, options });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.init();
    const createInspector = (tab) => {
        const params = { entityId: object.id, tab };
        return harness.windowManager.create({
            ...interactions._buildPropertiesOptions(object.id, tab, params),
            kind: 'entity-properties',
            params
        });
    };
    const primary = createInspector('Properties');
    const duplicate = createInspector('Info');
    const button = (win) => win.content.querySelector('.entity-properties-visibility-toggle');
    const buttonLabel = (win) => button(win).children.at(-1)?.textContent;
    const movementLock = (win) =>
        win.content.querySelector('.entity-properties-movement-lock-toggle');

    assert.equal(buttonLabel(primary), 'Hide object');
    assert.equal(button(primary).dataset.visible, 'true');
    assert.equal(buttonLabel(duplicate), 'Hide object',
        'Info entry points retain the visibility control');
    duplicate.setTab('Components');
    assert.equal(buttonLabel(duplicate), 'Hide object',
        'the visibility control stays outside the active tab pane');
    assert.equal(movementLock(duplicate).checked, false,
        'the movement lock stays outside the active tab pane');
    duplicate.setTab('Info');

    movementLock(primary).checked = true;
    movementLock(primary).dispatch('change');
    assert.equal(object.data.movementLocked, true);
    assert.equal(movementLock(primary).checked, true);
    assert.equal(movementLock(duplicate).checked, true,
        'movement lock changes synchronize every open inspector');
    commits.length = 0;

    button(primary).dispatch('click');
    assert.equal(object.data.visible, false);
    assert.equal(object.mesh.visible, false);
    assert.equal(buttonLabel(primary), 'Show object');
    assert.equal(buttonLabel(duplicate), 'Show object');
    assert.deepEqual(commits, [{
        id: object.id,
        options: { propertyOverrides: undefined }
    }]);
    assert.equal(interactions.history.undoStack.at(-1).label, 'mass edit visible');

    await interactions.history.undo();
    assert.equal(Object.prototype.hasOwnProperty.call(object.data, 'visible'), false,
        'undo restores the implicit visible default');
    assert.equal(object.mesh.visible, true);
    assert.equal(buttonLabel(primary), 'Hide object');
    assert.equal(buttonLabel(duplicate), 'Hide object');
    assert.deepEqual(commits.at(-1), {
        id: object.id,
        options: { propertyOverrides: { visible: true } }
    });

    object.data.visible = false;
    object.applyVisibility(true);
    harness.grid.modules.emit('entity:changed', {
        id: object.id,
        entity: object,
        reason: 'remote-visibility'
    });
    assert.equal(buttonLabel(primary), 'Show object');
    assert.equal(buttonLabel(duplicate), 'Show object',
        'peer visibility updates refresh non-Properties tabs too');

    harness.modulesById.set('core.permissions', { api: { can: () => false } });
    const readOnly = createInspector('Info');
    assert.equal(buttonLabel(readOnly), 'Show object');
    assert.equal(button(readOnly).disabled, true);
    assert.match(button(readOnly).title, /do not have permission/);
    button(readOnly).dispatch('click');
    assert.equal(object.data.visible, false,
        'the mutation path still defends against direct disabled-button invocation');

    primary.close();
    duplicate.close();
    readOnly.close();
    interactions.destroy();
});

test('object Access controls persist named collaborators and remain owner-managed', (t) => {
    const object = makeEntity('shared-cube', 'core:cube', {
        name: 'Shared Cube',
        owner: 'local-owner'
    });
    object.position = new THREE.Vector3();
    object.rotation = new THREE.Euler();
    object.scale = new THREE.Vector3(1, 1, 1);
    object.mesh = new THREE.Group();
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id],
        currentUser: { publicKey: 'local-owner' }
    });
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    harness.modulesById.set('core.users', { api: {
        getCurrentUser: () => ({ publicKey: 'local-owner' }),
        getFriends: () => [{ publicKey: 'friend-key', alias: 'Taylor' }],
        getRemoteUsers: () => []
    } });
    harness.modulesById.set('core.presence', { api: { getRemotePresences: () => [] } });
    const permissionChecks = [];
    let canManage = true;
    harness.modulesById.set('core.permissions', { api: {
        can(action, options) {
            permissionChecks.push({ action, options: structuredClone(options) });
            return action === 'entity:permissions' ? canManage : true;
        }
    } });
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => commits.push(id);

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    let pane = interactions._buildObjectAccessPane(object);
    const mode = pane.querySelector('.entity-object-access-mode');
    assert.equal(mode.value, 'inherit');
    assert.equal(mode.disabled, false);
    assert.match(pane.children[0].textContent, /does not hide object data or file bytes/);

    mode.value = 'specific';
    mode.dispatch('change');
    assert.deepEqual(object.data.mutationAccess, { mode: 'specific', users: [] });
    assert.deepEqual(commits, [object.id]);

    pane = interactions._buildObjectAccessPane(object);
    const known = pane.querySelector('.entity-object-access-known');
    const key = pane.querySelector('.entity-object-access-key');
    known.value = 'friend-key';
    known.dispatch('change');
    assert.equal(key.value, 'friend-key');
    pane.querySelectorAll('button').find((button) => button.textContent === 'Add').dispatch('click');
    assert.deepEqual(object.data.mutationAccess, {
        mode: 'specific',
        users: ['friend-key']
    });
    assert.deepEqual(commits, [object.id, object.id]);
    assert.deepEqual(permissionChecks[0], {
        action: 'entity:permissions',
        options: {
            layerId: 0,
            targetOwnerId: 'local-owner',
            targetAccess: { mode: 'inherit', users: [] }
        }
    });

    const clone = interactions._cloneData(object, { x: 1, y: 0, z: 0 });
    assert.deepEqual(clone.mutationAccess, object.data.mutationAccess,
        'duplicates preserve the source mutation policy');
    assert.notEqual(clone.mutationAccess, object.data.mutationAccess,
        'the duplicate receives an independent serializable copy');

    canManage = false;
    pane = interactions._buildObjectAccessPane(object);
    assert.equal(pane.querySelector('.entity-object-access-mode').disabled, true);
    assert.equal(pane.querySelectorAll('button')
        .find((button) => button.textContent === 'Remove').disabled, true);
    assert.match(pane.children.at(-1).textContent, /Only the object owner or layer owner/);
});

test('a pinned Properties window shows unavailable state and reconnects on same-ID respawn', (t) => {
    const object = makeEntity('returning-object', 'core:cube', { name: 'Returning Object' });
    object.position = new THREE.Vector3();
    object.rotation = new THREE.Euler();
    object.scale = new THREE.Vector3(1, 1, 1);
    object.mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial({ color: 0xabcdef })
    );
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.init();
    const win = interactions._showProperties(object, 20, 30);

    harness.state.entities = [];
    harness.grid.modules.emit('entity:removed', { id: object.id, reason: 'delete' });
    assert.equal(win.title, 'Properties — Unavailable object');
    assert.equal(win.content.querySelector('strong')?.textContent,
        'This object is no longer available');

    harness.state.entities = [object];
    harness.grid.modules.emit('entity:spawned', { entity: object });
    assert.equal(win.title, 'Properties — Returning Object');
    assert.equal(win.content.querySelectorAll('button')
        .find((button) => button.textContent === 'Properties')?.textContent, 'Properties');

    object.data.name = 'Renamed Object';
    harness.grid.modules.emit('entity:changed', { id: object.id, entity: object });
    assert.equal(win.title, 'Properties — Renamed Object');
    interactions.destroy();
    object.mesh.geometry.dispose();
    object.mesh.material.dispose();
});

test('placed-window duplication applies a kind-specific params transform before spawn', (t) => {
    const harness = createHarness(t);
    const source = {
        id: 'shared-browser-anchor',
        type: 'core:window',
        data: {
            owner: 'browser-owner',
            kind: 'core.browser:shared',
            params: {
                version: 1,
                shareId: 'source_share_1234567890',
                generation: 'source_generation_123456'
            }
        },
        position: new THREE.Vector3(1, 2, 3),
        rotation: new THREE.Euler(0.1, 0.2, 0.3),
        scale: new THREE.Vector3(1, 1, 1)
    };
    const fresh = {
        version: 1,
        shareId: 'fresh_share_12345678901',
        generation: 'fresh_generation_1234567'
    };
    let received = null;
    harness.windowManager.duplicateWindowParams = (kind, params, context) => {
        received = { kind, params, context };
        return structuredClone(fresh);
    };
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const copy = interactions._cloneData(source, { x: 1, y: 0, z: -1 });

    assert.deepEqual(copy.params, fresh);
    assert.notEqual(copy.params, fresh, 'the duplication boundary keeps serializable ownership');
    assert.deepEqual(source.data.params, {
        version: 1,
        shareId: 'source_share_1234567890',
        generation: 'source_generation_123456'
    });
    assert.equal(received.kind, 'core.browser:shared');
    assert.equal(received.context.entity, source);
    assert.equal(copy.owner, undefined);
    assert.deepEqual(copy.position, { x: 2, y: 2, z: 2 });

    harness.windowManager.duplicateWindowParams = () => null;
    assert.equal(interactions._cloneData(source), null,
        'a kind can fail closed instead of aliasing unsafe source params');
});

test('an owned placed Properties window persists its selected tab on the anchor', (t) => {
    const object = makeEntity('placed-target', 'core:cube', { name: 'Placed Target' });
    object.position = new THREE.Vector3();
    object.rotation = new THREE.Euler();
    object.scale = new THREE.Vector3(1, 1, 1);
    object.mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial()
    );
    const anchor = makeEntity('properties-anchor', 'core:window');
    anchor.data.params = { entityId: object.id, tab: 'Properties' };
    const harness = createHarness(t, {
        entities: [object, anchor],
        activeIds: [object.id, anchor.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => commits.push(id);
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const win = interactions._showProperties(object, 20, 30);
    win.entityId = anchor.id;
    win.ownsEntity = true;

    win.content.querySelectorAll('button')
        .find((button) => button.textContent === 'Components')
        .dispatch('click');

    assert.equal(win.params.tab, 'Components');
    assert.equal(anchor.data.params.tab, 'Components');
    assert.deepEqual(commits, [anchor.id]);
    win.close();
    object.mesh.geometry.dispose();
    object.mesh.material.dispose();
});

test('visitors can identify an AI Dev avatar without the add-on or private-window access', (t) => {
    const bot = makeEntity('shared-bot', 'core:capsule', { owner: 'alice-public-key', displayLabel: 'Aster' });
    bot.data.aiDevAgent = true;
    bot.mesh = new THREE.Group();
    const harness = createHarness(t, { entities: [bot], activeIds: [bot.id], currentUser: { publicKey: 'visitor' } });
    harness.modulesById.get('core.entities').api.get = id => id === bot.id ? bot : null;
    harness.modulesById.get('core.users').api.getRemoteUser = key => key === bot.data.owner ? { name: 'Alice' } : null;
    assert.equal(harness.modulesById.has('ext.ai-dev'), false);
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    let opened;
    interactions._showProperties = (entity, x, y, tab) => { opened = { entity, tab }; };
    interactions._onEntityRightClick({ entityId: bot.id, screenX: 20, screenY: 30, source: 'world' });
    const menu = harness.contextMenus.at(-1).items;
    assert.equal(menu[0].header, 'AI Dev avatar');
    assert.ok(menu.some(item => item.label === 'Owner: Alice' && item.disabled));
    assert.equal(menu.some(item => item.label === 'Open DEV window'), false);
    menu.find(item => item.label === 'About this avatar').action();
    assert.deepEqual(opened, { entity: bot, tab: 'Info' });
    const pane = interactions._buildInfoPane(bot);
    const rows = new Map(pane.children.filter(child => child.children.length === 2)
        .map(child => child.children.map(node => node.textContent)));
    assert.equal(rows.get('Origin'), 'AI Dev module');
    assert.match(rows.get('Role'), /placed in this space by its owner/);
    assert.match(rows.get('Privacy'), /conversations and workspace are private/);
    assert.equal(rows.get('Owner'), 'Alice');
});

test('multi-selection context menu opens an undoable shared-toggle inspector', async (t) => {
    const first = makeEntity('first-object', 'core:cube', { name: 'First' });
    const second = makeEntity('second-object', 'core:sphere', { name: 'Second' });
    for (const entity of [first, second]) {
        entity.position = new THREE.Vector3();
        entity.rotation = new THREE.Euler();
        entity.scale = new THREE.Vector3(1, 1, 1);
        entity.mesh = new THREE.Group();
        Object.assign(entity.data, { animate: false, rotate: false, bob: false });
    }
    first.data.movementLocked = true;
    second.data.movementLocked = false;
    first.nameTag = { update() {} };

    const harness = createHarness(t, {
        entities: [first, second],
        activeIds: [first.id, second.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => commits.push(id);

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.selection.set(first.id, { entity: first, helper: { update() {} } });
    interactions.selection.set(second.id, { entity: second, helper: { update() {} } });
    interactions._onEntityRightClick({
        entityId: first.id,
        screenX: 44,
        screenY: 55,
        source: 'world'
    });

    const menu = harness.contextMenus.at(-1).items;
    const multiProperties = menu.find((item) => item.label === 'Multi-Properties');
    assert.ok(multiProperties);
    multiProperties.action();

    const win = harness.windowManager.created;
    assert.equal(win.kind, 'multi-entity-properties');
    assert.equal(win.title, 'Multi-Properties — 2 Objects');
    const row = (label) => win.content.children.find((candidate) =>
        candidate.children[1]?.children[0]?.textContent === label);
    assert.deepEqual(
        win.content.children
            .map((candidate) => candidate.children[1]?.children[0]?.textContent)
            .filter(Boolean),
        ['Visible', 'Lock movement', 'Selection surface', 'Spinner', 'Rotate X', 'Rotate Y', 'Rotate Z', 'Bobbing'],
        'only toggles exposed by every selected object are shown'
    );

    let lock = row('Lock movement').children[0];
    assert.equal(lock.indeterminate, true);
    lock.checked = true;
    lock.dispatch('change');

    assert.equal(first.data.movementLocked, true);
    assert.equal(second.data.movementLocked, true);
    assert.deepEqual(commits, [first.id, second.id]);
    lock = row('Lock movement').children[0];
    assert.equal(lock.indeterminate, false);
    assert.equal(lock.checked, true);
    assert.equal(interactions.history.undoStack.length, 1);

    await interactions.history.undo();
    assert.equal(first.data.movementLocked, true);
    assert.equal(second.data.movementLocked, false);
    assert.equal(row('Lock movement').children[0].indeterminate, true);

    assert.equal(
        interactions._showMultiProperties([second, first], 80, 90),
        win,
        'the same selection reuses its pinned inspector'
    );
    assert.equal(win.activateCount, 1);
});

test('multi-selection geometry includes point-only objects and marks partial totals', (t) => {
    const object = makeEntity('large-points', 'core:cube', { name: 'Large Points' });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3));
    const points = new THREE.Points(geometry, new THREE.PointsMaterial());
    object.mesh = {
        children: [points, ...Array.from({ length: 20000 }, () => ({ children: [] }))]
    };
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    const options = interactions._buildMultiPropertiesOptions([object.id]);
    const summary = options.content.children[1];
    assert.match(summary.textContent, /^≈ 0 triangles · 4 vertices · 0 meshes$/);
    assert.match(summary.title, /partial count/);
});

test('multi-selection undo syncs defaults for originally implicit toggles', async (t) => {
    const first = makeEntity('implicit-first', 'core:cube');
    const second = makeEntity('implicit-second', 'core:sphere');
    const harness = createHarness(t, {
        entities: [first, second],
        activeIds: [first.id, second.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id, options) => {
        commits.push({ id, options });
    };
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    assert.equal(
        interactions._setSharedToggleForEntities([first.id, second.id], 'animate', true),
        true
    );
    assert.equal(first.data.animate, true);
    assert.equal(second.data.animate, true);

    await interactions.history.undo();
    assert.equal(Object.prototype.hasOwnProperty.call(first.data, 'animate'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(second.data, 'animate'), false);
    assert.deepEqual(commits.slice(-2), [
        { id: first.id, options: { propertyOverrides: { animate: false } } },
        { id: second.id, options: { propertyOverrides: { animate: false } } }
    ]);
});

test('trigger-only interactions supply the context label and own double-click', (t) => {
    const object = makeEntity('trigger-object', 'core:cube', { name: 'Radio' });
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const dispatched = [];
    harness.modulesById.set('core.components', { api: {
        getInteraction: () => ({ componentId: 'radio-trigger', label: 'Turn radio on/off' }),
        dispatchObjectEvent: (...args) => dispatched.push(args)
    } });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    interactions._onEntityRightClick({
        entityId: object.id, screenX: 10, screenY: 20, source: 'world'
    });
    const item = harness.contextMenus.at(-1).items.find((candidate) =>
        candidate.label === 'Turn radio on/off');
    assert.ok(item);
    item.action();
    interactions._onEntityDoubleClick({ entityId: object.id });

    assert.deepEqual(dispatched, [
        [object.id, 'interact', { source: 'context-menu' }],
        [object.id, 'interact', { source: 'double-click' }]
    ]);
});

test('single-click interactions activate once for a native double-click and preserve editing gestures', t => {
    let wi; t.after(() => wi?.destroy());
    const object = makeEntity('click-button', 'core:cube', { name: 'Button' });
    const h = createHarness(t, { entities: [object], activeIds: [object.id] });
    h.modulesById.get('core.entities').api.get = id => id === object.id ? object : null;
    const calls = [];
    let activation = 'single-click';
    h.modulesById.set('core.components', { api: {
        getInteraction: () => ({ label: 'Press', activation }),
        dispatchObjectEvent: (...args) => calls.push(args)
    } });
    wi = new WorldInteractions(h.grid, h.windowManager);
    const scene = Object.assign(Object.create(CoreScene), { grid: h.grid,
        renderer: { domElement: {} }, mouse: new THREE.Vector2(), raycaster: new THREE.Raycaster(),
        scene: new THREE.Scene(), _getInteractionCamera: () => camera, _sortFlatlandIntersections: hits => hits });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    mesh.userData.entityId = object.id; scene.scene.add(mesh);
    const camera = new THREE.PerspectiveCamera(); camera.position.z = 5; camera.updateMatrixWorld(true);
    scene.scene.updateMatrixWorld(true);
    h.grid.modules.on('entity:clicked', data => wi._onEntityClick(data));
    const event = { target: scene.renderer.domElement, button: 0,
        clientX: window.innerWidth / 2, clientY: window.innerHeight / 2 };
    scene.onCanvasClick({ ...event, detail: 1 });
    scene.onCanvasClick({ ...event, detail: 2 });
    const double = { entityId: object.id };
    wi._onEntityDoubleClick(double);
    assert.equal(double.handled, true);
    assert.deepEqual(calls, [[object.id, 'interact', { source: 'single-click' }]]);
    scene.onCanvasClick({ ...event, detail: 1, shiftKey: true });
    scene.onCanvasClick({ ...event, detail: 1, altKey: true });
    wi.dragState = { active: true };
    scene.onCanvasClick({ ...event, detail: 1 });
    wi.dragState = null;
    wi._onEntityClick({ entityId: object.id, object: { userData: { mediaAction: 'play' } } });
    assert.equal(calls.length, 1, 'selection modifiers, active drags and transport buttons do not activate actions');
    activation = 'double-click';
    scene.onCanvasClick({ ...event, detail: 1 });
    assert.equal(calls.length, 1, 'ordinary interactions keep the old single-click behavior');
    wi._onEntityDoubleClick({ entityId: object.id });
    assert.equal(calls.at(-1)[2].source, 'double-click');
    wi.interactEntity(object.id, 'external-module');
    assert.equal(calls.at(-1)[2].source, 'external-module');
    mesh.geometry.dispose(); mesh.material.dispose();
});

test('object editing actions live in a keyboard-navigable Edit submenu', (t) => {
    const object = makeEntity('editable-cube', 'core:cube', { name: 'Editable Cube' });
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const invoked = [];
    interactions._beginMove = (entity) => invoked.push(['Move', entity.id]);
    interactions._beginRotate = (entity) => invoked.push(['Rotate', entity.id]);
    interactions._beginFreeTransform = (entity) => invoked.push(['Free Transform', entity.id]);
    interactions._clone = (entity) => invoked.push(['Clone', entity.id]);
    interactions._beginDisplayLabelEdit = (entity, x, y) =>
        invoked.push(['Rename', entity.id, x, y]);

    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 44,
        screenY: 55,
        source: 'world'
    });

    const items = harness.contextMenus.at(-1).items;
    const edit = items.find((item) => item.label === 'Edit');
    assert.ok(edit);
    assert.deepEqual(
        edit.submenu.map((item) => item.label),
        [
            'Move',
            'Rotate',
            'Free Transform',
            'Transform',
            'Lock Drag Movement',
            'Clone',
            'Rename'
        ]
    );
    assert.deepEqual(
        items.filter((item) => item.label).map((item) => item.label),
        ['Edit', 'Properties', 'Delete'],
        'editing actions no longer lengthen the top-level object menu'
    );
    const transform = edit.submenu.find((item) => item.label === 'Transform');
    assert.deepEqual(
        transform.submenu.filter((item) => item.label).map((item) => item.label),
        ['Copy Transform', 'Paste All', 'Paste Position', 'Paste Rotation', 'Paste Scale', 'Reset Transform']
    );

    // Exercise the same nested data through the shared menu renderer: Right
    // opens each level, Left returns to its parent, and Enter activates a leaf.
    const trigger = harness.document.createElement('button');
    harness.document.body.appendChild(trigger);
    trigger.focus();
    const contextMenu = new ContextMenu(harness.grid);
    contextMenu.init();
    contextMenu.show(44, 55, items);
    const labelOf = (element) => element?.querySelector('.context-menu-item-label')?.textContent;
    const topEdit = contextMenu.container.querySelectorAll('.context-menu-item')
        .find((element) => labelOf(element) === 'Edit');
    assert.equal(harness.document.activeElement, topEdit);

    topEdit.dispatch('keydown', { key: 'ArrowRight' });
    assert.equal(contextMenu.activeSubmenus.length, 1);
    const editMenu = contextMenu.activeSubmenus[0];
    assert.equal(labelOf(harness.document.activeElement), 'Move');
    const transformItem = editMenu.querySelectorAll('.context-menu-item')
        .find((element) => labelOf(element) === 'Transform');
    transformItem.focus();
    transformItem.dispatch('keydown', { key: 'ArrowRight' });
    assert.equal(contextMenu.activeSubmenus.length, 2);
    assert.equal(labelOf(harness.document.activeElement), 'Copy Transform');

    contextMenu._onDocKeyDown({
        key: 'ArrowLeft',
        target: harness.document.activeElement,
        preventDefault() {},
        stopPropagation() {}
    });
    assert.equal(contextMenu.activeSubmenus.length, 1);
    assert.equal(harness.document.activeElement, transformItem);

    const moveItem = editMenu.querySelectorAll('.context-menu-item')
        .find((element) => labelOf(element) === 'Move');
    moveItem.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(invoked, [['Move', object.id]]);
    assert.equal(contextMenu.visible, false);
    assert.equal(harness.document.activeElement, trigger);
    contextMenu.destroy();

    const lockItem = edit.submenu.find((item) => item.label === 'Lock Drag Movement');
    lockItem.action();
    assert.equal(object.data.movementLocked, true);
    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 44,
        screenY: 55,
        source: 'world'
    });
    const lockedEdit = harness.contextMenus.at(-1).items.find((item) => item.label === 'Edit');
    const unlockItem = lockedEdit.submenu.find((item) => item.label === 'Unlock Drag Movement');
    assert.ok(unlockItem);
    unlockItem.action();
    assert.equal(object.data.movementLocked, false);

    for (const label of ['Rotate', 'Free Transform', 'Clone', 'Rename']) {
        edit.submenu.find((item) => item.label === label).action();
    }
    assert.deepEqual(invoked.slice(1), [
        ['Rotate', object.id],
        ['Free Transform', object.id],
        ['Clone', object.id],
        ['Rename', object.id, 44, 55]
    ]);
});

test('object layer moves group overlays and loaded layers, omit unavailable targets, and undo', async (t) => {
    const object = makeEntity('layered-cube', 'core:cube', { name: 'Layered Cube' });
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get =
        (id) => id === object.id ? object : null;

    let currentLayer = 2;
    const moves = [];
    const spacesApi = harness.modulesById.get('core.spaces').api;
    spacesApi.getEntityLayerId = () => currentLayer;
    spacesApi.moveEntitiesToLayer = (entityIds, targetLayerId) => {
        for (const entityId of entityIds) {
            moves.push([entityId, currentLayer, targetLayerId]);
        }
        currentLayer = targetLayerId;
        return true;
    };
    spacesApi.listLayers = () => [
        { id: 2, name: 'Workshop', loaded: true, active: currentLayer === 2 },
        { id: 3, name: 'Reference', loaded: true, overlay: true },
        { id: 4, name: 'Automation', loaded: true, overlay: false },
        { id: 5, name: 'Cold Storage', loaded: false, overlay: false }
    ];

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 44,
        screenY: 55,
        source: 'world'
    });

    const move = harness.contextMenus.at(-1).items.find(
        (item) => item.label === 'Move to Layer'
    );
    assert.ok(move);
    assert.deepEqual(move.submenu.map(({ label }) => label), [
        'Overlays',
        'Loaded Layers'
    ]);
    assert.deepEqual(
        move.submenu[0].submenu.map(({ label }) => label),
        ['Reference · Layer 3']
    );
    assert.deepEqual(
        move.submenu[1].submenu.map(({ label }) => label),
        ['Automation · Layer 4']
    );

    assert.equal(move.submenu[0].submenu[0].action(), true);
    assert.deepEqual(moves, [[object.id, 2, 3]]);
    assert.equal(interactions.history.undoStack.length, 1);
    assert.equal(await interactions.history.undo(), true);
    assert.equal(await interactions.history.redo(), true);
    assert.deepEqual(moves, [
        [object.id, 2, 3],
        [object.id, 3, 2],
        [object.id, 2, 3]
    ]);

    spacesApi.listLayers = () => [
        { id: 3, name: 'Reference', loaded: true, active: true },
        { id: 5, name: 'Cold Storage', loaded: false }
    ];
    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 44,
        screenY: 55,
        source: 'world'
    });
    assert.equal(
        harness.contextMenus.at(-1).items.some((item) => item.label === 'Move to Layer'),
        false,
        'one loaded current layer does not add a dead-end move menu'
    );
});

test('layer moves keep complete parent-attachment graphs together', async (t) => {
    const parent = makeEntity('attachment-parent', 'core:cube', { name: 'Parent' });
    const child = makeEntity('attachment-child', 'core:sphere', { name: 'Child' });
    const grandchild = makeEntity('attachment-grandchild', 'core:torus', {
        name: 'Grandchild'
    });
    const unrelated = makeEntity('unrelated', 'core:pyramid', { name: 'Unrelated' });
    child.data.components = [{
        id: 'child-attachment',
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: { parentObjectId: parent.id }
    }];
    grandchild.data.components = [{
        id: 'grandchild-attachment',
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: { parentObjectId: child.id }
    }];

    const all = [parent, child, grandchild, unrelated];
    const harness = createHarness(t, {
        entities: all,
        activeIds: all.map(({ id }) => id)
    });
    const byId = new Map(all.map((entity) => [entity.id, entity]));
    harness.modulesById.get('core.entities').api.get = (id) => byId.get(id) || null;

    const layerById = new Map(all.map(({ id }) => [id, 2]));
    const batches = [];
    const spacesApi = harness.modulesById.get('core.spaces').api;
    spacesApi.getEntityLayerId = (id) => layerById.get(id) ?? null;
    spacesApi.moveEntitiesToLayer = (entityIds, targetLayerId) => {
        const fromLayers = new Set(entityIds.map((id) => layerById.get(id)));
        if (fromLayers.size !== 1) return false;
        const [fromLayerId] = fromLayers;
        batches.push({ entityIds: [...entityIds], fromLayerId, targetLayerId });
        for (const id of entityIds) layerById.set(id, targetLayerId);
        return true;
    };

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const destination = { id: 3, name: 'Reference' };
    assert.equal(interactions._moveEntitiesToLayer([child.id], destination), true);
    assert.deepEqual(batches.at(-1), {
        entityIds: [parent.id, child.id, grandchild.id],
        fromLayerId: 2,
        targetLayerId: 3
    }, 'starting from a child includes its ancestors and descendants');
    assert.equal(layerById.get(unrelated.id), 2);

    assert.equal(await interactions.history.undo(), true);
    assert.deepEqual(batches.at(-1), {
        entityIds: [parent.id, child.id, grandchild.id],
        fromLayerId: 3,
        targetLayerId: 2
    });

    assert.equal(interactions._moveEntitiesToLayer([parent.id], destination), true);
    assert.deepEqual(batches.at(-1), {
        entityIds: [parent.id, child.id, grandchild.id],
        fromLayerId: 2,
        targetLayerId: 3
    }, 'starting from a parent includes every attached descendant');
});

test('primitive Rename edits the same custom label exposed by Properties', (t) => {
    const object = makeEntity('labelled-primitive', 'core:sphere', {
        name: 'Sphere 12',
        owner: 'local-user'
    });
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id, options) => {
        commits.push({ id, options });
        return true;
    };
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 44,
        screenY: 55,
        source: 'objects-menu'
    });
    const edit = harness.contextMenus.at(-1).items.find((item) => item.label === 'Edit');
    edit.submenu.find((item) => item.label === 'Rename').action();

    const input = harness.document.body.querySelector('input');
    assert.ok(input);
    assert.equal(input.value, '');
    assert.equal(input.placeholder, 'Sphere 12');
    input.value = 'Lobby Orb';
    input.dispatch('keydown', { key: 'Enter' });

    assert.equal(object.data.displayLabel, 'Lobby Orb');
    assert.equal(getEntityLabel(object), 'Lobby Orb');
    assert.deepEqual(commits, [{
        id: object.id,
        options: { propertyOverrides: { displayLabel: 'Lobby Orb' } }
    }]);
    assert.equal(interactions.history.undoStack.at(-1).label, 'label object');
    assert.equal(harness.document.body.querySelector('input'), null);
});

test('an enabled Resizable component adds a permission-gated Resize action', (t) => {
    const object = makeEntity('resizable-screen', 'core:cube', {
        name: 'Resizable Screen'
    });
    object.data.components = [{
        id: 'resize-component',
        type: 'resizable',
        version: 1,
        enabled: true,
        properties: { resizeMode: 'proportional', minScale: 0.05, maxScale: 1000 }
    }];
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const policy = {
        componentId: 'resize-component',
        resizeMode: 'proportional',
        minScale: 0.05,
        maxScale: 1000
    };
    harness.modulesById.set('core.components', { api: {
        getResizePolicy: () => policy
    } });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const invoked = [];
    interactions._beginResize = (entity, componentId) => {
        invoked.push([entity.id, componentId]);
        return true;
    };

    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 10,
        screenY: 20,
        source: 'world'
    });
    const edit = harness.contextMenus.at(-1).items.find((item) => item.label === 'Edit');
    assert.deepEqual(edit.submenu.slice(0, 4).map((item) => item.label), [
        'Move', 'Rotate', 'Resize', 'Free Transform'
    ]);
    const resize = edit.submenu.find((item) => item.label === 'Resize');
    assert.equal(resize.disabled, false);
    resize.action();
    assert.deepEqual(invoked, [[object.id, 'resize-component']]);

    harness.modulesById.set('core.permissions', { api: { can: () => false } });
    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 10,
        screenY: 20,
        source: 'world'
    });
    const deniedEdit = harness.contextMenus.at(-1).items.find((item) => item.label === 'Edit');
    assert.equal(deniedEdit.submenu.find((item) => item.label === 'Resize').disabled, true);
});

test('Resize rechecks capability and permission and cancels an active drag when it changes', (t) => {
    const object = makeEntity('resize-guard', 'core:cube', { name: 'Resize Guard' });
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const policy = {
        componentId: 'resize-guard-component',
        resizeMode: 'proportional',
        minScale: 0.05,
        maxScale: 1000
    };
    let livePolicy = policy;
    harness.modulesById.set('core.components', { api: {
        getResizePolicy: () => livePolicy
    } });
    harness.modulesById.set('core.permissions', { api: { can: () => false } });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    assert.equal(interactions._beginResize(object, policy.componentId), false,
        'direct invocation cannot bypass object-modify permission');
    harness.modulesById.set('core.permissions', { api: { can: () => true } });
    livePolicy = null;
    assert.equal(interactions._beginResize(object, policy.componentId), false,
        'a stale menu cannot use a disabled or removed component');

    const ended = [];
    interactions.freeTransform = {
        entity: object,
        resizeOnly: true,
        resizePolicy: policy
    };
    interactions._endFreeTransform = (options) => ended.push(options);
    livePolicy = { ...policy };
    interactions._endResizeIfCapabilityChanged(object.id);
    assert.deepEqual(ended, []);
    livePolicy = { ...policy, resizeMode: 'free' };
    interactions._endResizeIfCapabilityChanged(object.id);
    assert.deepEqual(ended, [{ cancelActive: true }]);
});

test('Flatland transform controls expose only planar movement, rotation, and scale axes', () => {
    const interactions = Object.create(WorldInteractions.prototype);
    const controls = {
        mode: 'translate',
        space: null,
        showX: true,
        showY: true,
        showZ: true,
        setSpace(value) {
            this.space = value;
        }
    };

    interactions._configureFreeTransformControls(controls, { flatland: true });
    assert.deepEqual(
        { space: controls.space, x: controls.showX, y: controls.showY, z: controls.showZ },
        { space: 'world', x: true, y: false, z: true }
    );

    controls.mode = 'rotate';
    interactions._configureFreeTransformControls(controls, { flatland: true });
    assert.deepEqual(
        { space: controls.space, x: controls.showX, y: controls.showY, z: controls.showZ },
        { space: 'world', x: false, y: true, z: false }
    );

    controls.mode = 'scale';
    interactions._configureFreeTransformControls(controls, { flatland: true });
    assert.deepEqual(
        { space: controls.space, x: controls.showX, y: controls.showY, z: controls.showZ },
        { space: 'local', x: true, y: true, z: false }
    );
});

test('Edit submenu preserves per-action permission disabled states', (t) => {
    const object = makeEntity('read-only-cube', 'core:cube', { name: 'Read-only Cube' });
    object.nameTag = {};
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    harness.modulesById.set('core.permissions', {
        api: { can: (action) => action === 'entity:spawn' || action === 'entity:duplicate' }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    interactions._onEntityRightClick({
        entityId: object.id,
        screenX: 10,
        screenY: 20,
        source: 'world'
    });

    const edit = harness.contextMenus.at(-1).items.find((item) => item.label === 'Edit');
    const byLabel = (label) => edit.submenu.find((item) => item.label === label);
    assert.equal(edit.disabled, undefined);
    assert.equal(byLabel('Move').disabled, true);
    assert.equal(byLabel('Rotate').disabled, true);
    assert.equal(byLabel('Free Transform').disabled, true);
    assert.equal(byLabel('Lock Drag Movement').disabled, true);
    byLabel('Lock Drag Movement').action();
    assert.equal(object.data.movementLocked, undefined,
        'the action still defends against direct invocation without permission');
    assert.equal(byLabel('Clone').disabled, false);
    assert.equal(byLabel('Rename').disabled, true);
    assert.equal(byLabel('Transform').disabled, undefined);
    assert.equal(byLabel('Transform').submenu.find((item) => item.label === 'Copy Transform').disabled, undefined);
    assert.equal(byLabel('Transform').submenu.find((item) => item.label === 'Paste All').disabled, true);
    assert.equal(byLabel('Transform').submenu.find((item) => item.label === 'Reset Transform').disabled, true);
});

test('right-click Open starts previewable files in a managed desktop window', (t) => {
    const file = makeEntity('preview-image', 'core:file', { name: 'Preview image' });
    Object.assign(file.data, {
        name: 'preview.png',
        mimeType: 'image/png',
        hash: 'a'.repeat(64),
        state: 'local'
    });
    let externalOpens = 0;
    file.open = () => { externalOpens++; };

    const harness = createHarness(t, {
        entities: [file],
        activeIds: [file.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === file.id ? file : null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions._buildFileViewerOptions = () => ({
        title: 'preview.png',
        content: harness.document.createElement('div'),
        width: 480,
        height: 520
    });
    harness.grid.modules.on('file:open-viewer', (target) => interactions._openFileViewer(target));

    interactions._onEntityRightClick({
        entityId: file.id,
        screenX: 10,
        screenY: 20,
        source: 'world'
    });
    const items = harness.contextMenus.at(-1).items;
    const open = items.find((item) => item.label === 'Open');
    assert.ok(open);
    const external = items.find((item) => item.label === 'Open Externally');
    assert.ok(external, 'previewable files retain an explicitly external fallback');

    open.action();
    open.action();

    assert.deepEqual(harness.emitted.at(-1), {
        event: 'file:open-viewer',
        payload: { entityId: file.id }
    });
    assert.equal(harness.windowManager.created.kind, 'file-viewer');
    assert.deepEqual(harness.windowManager.created.params, { entityId: file.id });
    assert.equal(harness.windowManager.created.toggle3DCount, 0);
    assert.equal(harness.windowManager.windows.size, 1,
        'repeated Open reuses one desktop viewer');
    assert.equal(harness.windowManager.created.activateCount, 1,
        'repeated Open focuses the existing desktop preview');
    assert.equal(externalOpens, 0);
    external.action();
    assert.equal(externalOpens, 1);
});

test('right-click keeps an explicit external fallback for files without previews', (t) => {
    const file = makeEntity('archive', 'core:file', { name: 'Archive' });
    Object.assign(file.data, {
        name: 'archive.zip',
        mimeType: 'application/zip',
        hash: 'b'.repeat(64),
        state: 'local'
    });
    let externalOpens = 0;
    file.open = () => { externalOpens++; };

    const harness = createHarness(t, {
        entities: [file],
        activeIds: [file.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === file.id ? file : null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    interactions._onEntityRightClick({
        entityId: file.id,
        screenX: 10,
        screenY: 20,
        source: 'world'
    });
    const items = harness.contextMenus.at(-1).items;
    assert.equal(items.some((item) => item.label === 'Open'), false);
    const external = items.find((item) => item.label === 'Open Externally');
    assert.ok(external);

    external.action();

    assert.equal(externalOpens, 1);
    assert.equal(harness.emitted.some((entry) => entry.event === 'file:open-viewer'), false);
});

test('component editors start every window appearance with all sections collapsed', (t) => {
    const harness = createHarness(t);
    harness.document.createDocumentFragment = () => harness.document.createElement('fragment');
    const definition = createTriggerComponentDefinition();
    const components = [
        {
            id: 'first-trigger', type: 'trigger', version: 1, enabled: true,
            properties: { event: 'interact', actions: [] }
        },
        {
            id: 'second-trigger', type: 'trigger', version: 1, enabled: true,
            properties: { event: 'message', actions: [] }
        }
    ];
    harness.modulesById.set('core.components', { api: {
        listDefinitions: () => [definition],
        getComponents: () => components,
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready', message: '' })
    } });

    const openEditor = () => {
        const editor = new ComponentEditor(harness.grid, {
            target: { kind: 'object', id: 'component-host' },
            targetKind: 'object'
        });
        harness.document.body.appendChild(editor.build());
        return editor;
    };

    const firstAppearance = openEditor();
    assert.deepEqual([...firstAppearance.expanded], []);
    assert.equal(firstAppearance.root.querySelectorAll('.ce-card-body').length, 0);
    const expandButtons = firstAppearance.root.querySelectorAll('.ce-expand');
    assert.deepEqual(expandButtons.map((button) => button.getAttribute('aria-label')), [
        'Expand component', 'Expand component'
    ]);

    expandButtons[0].focus();
    expandButtons[0].dispatch('click');
    assert.deepEqual([...firstAppearance.expanded], ['first-trigger']);
    assert.deepEqual(harness.emitted.at(-1), {
        event: 'component:editor-focus',
        payload: {
            target: { kind: 'object', id: 'component-host' },
            componentId: 'first-trigger'
        }
    });
    assert.equal(firstAppearance.root.querySelectorAll('.ce-card-body').length, 1);
    const expandedButton = firstAppearance.root.querySelectorAll('.ce-expand')[0];
    assert.equal(harness.document.activeElement, expandedButton);
    assert.equal(expandedButton.getAttribute('aria-label'), 'Collapse component');
    firstAppearance.destroy();
    assert.equal(harness.emitted.at(-1).payload.componentId, null,
        'closing the inspector clears focus-driven component gizmos');

    const nextAppearance = openEditor();
    assert.deepEqual([...nextAppearance.expanded], []);
    assert.equal(nextAppearance.root.querySelectorAll('.ce-card-body').length, 0);
    nextAppearance.destroy();
});

test('component commits coalesce synchronous change events into one stable render', async (t) => {
    const harness = createHarness(t);
    harness.document.createDocumentFragment = () => harness.document.createElement('fragment');
    const component = {
        id: 'stable-component',
        type: 'trigger',
        version: 1,
        enabled: true,
        properties: { event: 'interact', actions: [] }
    };
    harness.modulesById.set('core.components', { api: {
        listDefinitions: () => [createTriggerComponentDefinition()],
        getComponents: () => [structuredClone(component)],
        getComponentRevision: () => 'revision-1',
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready', message: '' })
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'stable-host' },
        targetKind: 'object'
    });
    harness.document.body.appendChild(editor.build());
    editor.expanded.add(component.id);
    let renders = 0;
    editor.render = () => { renders++; };

    await editor._mutate(async () => {
        component.properties.event = 'message';
        harness.grid.modules.emit('component:changed', {
            target: { kind: 'object', id: 'stable-host' }
        });
        return true;
    });

    assert.equal(renders, 1);
    assert.deepEqual([...editor.expanded], [component.id]);
    editor.destroy();
});

test('component reorder controls require stable IDs and retain keyboard focus', async (t) => {
    const harness = createHarness(t);
    const definition = createTriggerComponentDefinition();
    const components = [
        {
            id: 'first-trigger', type: 'trigger', version: 1, enabled: true,
            properties: { actions: [] }
        },
        {
            id: 'second-trigger', type: 'trigger', version: 1, enabled: true,
            properties: { event: 'interact', actions: [] }
        },
        {
            id: 'duplicate', type: 'trigger', version: 1, enabled: true,
            properties: { event: 'interact', actions: [] }
        },
        {
            id: 'duplicate', type: 'trigger', version: 1, enabled: true,
            properties: { event: 'interact', actions: [] }
        },
        {
            type: 'future:opaque', version: 7, enabled: true, properties: { keep: true }
        }
    ];
    const api = {
        moveComponent(target, id, placement) {
            const from = components.findIndex((component) => component.id === id);
            const anchorId = placement.beforeId || placement.afterId;
            const anchor = components.findIndex((component) => component.id === anchorId);
            const [moved] = components.splice(from, 1);
            let destination = anchor + (placement.afterId ? 1 : 0);
            if (from < destination) destination--;
            components.splice(destination, 0, moved);
            return true;
        },
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready' })
    };
    harness.modulesById.set('core.components', { api });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'component-host' },
        targetKind: 'object'
    });
    editor.root = harness.document.createElement('div');
    harness.document.body.appendChild(editor.root);
    editor.expanded.add('first-trigger');
    editor.render = () => editor.root.replaceChildren(...components.map((component) =>
        editor._buildCard(
            component,
            component.type === 'trigger' ? definition : null,
            components
        )));
    editor.render();

    const firstCard = editor.root.children.find((card) =>
        card.dataset.componentId === 'first-trigger');
    assert.ok(firstCard.querySelectorAll('.ce-field-label')
        .some((label) => label.textContent === 'Interaction label'),
    'conditional fields use component defaults when legacy data omits event');

    const handles = editor.root.querySelectorAll('.ce-drag-handle');
    assert.equal(handles[0].disabled, false);
    assert.equal(handles[1].disabled, false);
    assert.equal(handles[2].disabled, true);
    assert.equal(handles[3].disabled, true);
    assert.equal(handles[4].disabled, true);

    const dragData = new Map();
    handles[0].dispatch('dragstart', { dataTransfer: {
        effectAllowed: 'none',
        setData: (type, value) => dragData.set(type, value)
    } });
    assert.equal(dragData.get(COMPONENT_DRAG_MIME), 'first-trigger');
    assert.deepEqual(JSON.parse(dragData.get(COMPONENT_TARGET_DRAG_MIME)), {
        componentId: 'first-trigger',
        target: { kind: 'object', id: 'component-host' }
    });
    assert.deepEqual(
        JSON.parse(dragData.get(COMPONENT_TEMPLATE_DRAG_MIME)).component,
        components[0]
    );
    handles[0].dispatch('dragend');

    handles[1].dispatch('keydown', { key: 'ArrowUp' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(components.slice(0, 2).map((component) => component.id), [
        'second-trigger', 'first-trigger'
    ]);
    assert.equal(
        harness.document.activeElement.parentNode.parentNode.dataset.componentId,
        'second-trigger'
    );
    editor.destroy();
});

test('trigger action editing starts valid and accepts dropped component targets', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = String(value);
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    const definition = createTriggerComponentDefinition();
    harness.modulesById.set('core.components', { api: {
        listDefinitions: () => [definition]
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'trigger-host' },
        targetKind: 'object'
    });
    const owner = {
        id: 'trigger-owner', type: 'trigger', version: 1, enabled: true,
        properties: { event: 'interact', actions: [] }
    };
    const target = {
        id: 'trigger-target', type: 'trigger', version: 1, enabled: true,
        properties: { event: 'message', actions: [] }
    };
    const components = [owner, target];
    let actions = [];
    const update = (next) => { actions = next; };

    let control = editor._buildActionsControl(owner, 'actions', actions, components, update);
    control.children.at(-1).dispatch('click');
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'wait');
    assert.deepEqual(definition.validate({ properties: { actions } }), [],
        'adding an action must not save a component target with an empty ID');

    control = editor._buildActionsControl(owner, 'actions', actions, components, update);
    const type = control.querySelector('.ce-action-head').children[0];
    type.value = 'toggle-component';
    type.dispatch('change');
    assert.equal(actions[0].target.componentId, target.id,
        'choosing a component operation seeds a valid target');
    assert.deepEqual(definition.validate({ properties: { actions } }), []);

    control = editor._buildActionsControl(owner, 'actions', actions, components, update);
    const componentTarget = control.querySelector('.ce-component-target');
    componentTarget.dispatch('drop', { dataTransfer: {
        getData: (mime) => mime === COMPONENT_DRAG_MIME ? owner.id : ''
    } });
    assert.equal(actions[0].target.componentId, owner.id,
        'dropping a component into the target control stores its stable ID');
    editor.destroy();
});

test('external trigger targets accept cross-object component drops without local candidates', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = String(value);
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    const definition = createTriggerComponentDefinition();
    harness.modulesById.set('core.components', { api: {
        listDefinitions: () => [definition]
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'trigger-host' },
        targetKind: 'object'
    });
    const owner = {
        id: 'trigger-owner', type: 'trigger', version: 1, enabled: true,
        properties: { event: 'interact', actions: [] }
    };
    const components = [owner];
    let actions = [{ id: 'external-action', type: 'wait', seconds: 1 }];
    const update = (next) => { actions = next; };

    let control = editor._buildActionsControl(owner, 'actions', actions, components, update);
    let type = control.querySelector('.ce-action-head').children[0];
    const playAudio = type.children.find((option) => option.value === 'play-audio');
    assert.equal(playAudio.disabled, undefined,
        'an external audio target remains selectable without a local Audio Source');
    type.value = 'play-audio';
    type.dispatch('change');
    assert.equal(actions[0].type, 'wait',
        'the incomplete external operation stays editor-local until it has stable IDs');

    control = editor._buildActionsControl(owner, 'actions', actions, components, update);
    type = control.querySelector('.ce-action-head').children[0];
    assert.equal(type.value, 'play-audio');
    let scope = control.querySelector('.ce-action-grid').querySelectorAll('select')[0];
    scope.value = 'object';
    scope.dispatch('change');

    control = editor._buildActionsControl(owner, 'actions', actions, components, update);
    const inputs = control.querySelector('.ce-action-grid').querySelectorAll('input');
    assert.equal(actions[0].type, 'wait');
    control.querySelector('.ce-component-target').dispatch('drop', { dataTransfer: {
        getData(mime) {
            if (mime !== COMPONENT_TARGET_DRAG_MIME) return '';
            return JSON.stringify({
                componentId: 'remote-audio',
                target: { kind: 'object', id: 'remote-object' }
            });
        }
    } });
    assert.deepEqual(actions[0], {
        id: 'external-action',
        type: 'play-audio',
        seconds: 1,
        target: {
            kind: 'component',
            objectId: 'remote-object',
            componentId: 'remote-audio'
        }
    });
    assert.deepEqual(definition.validate({ properties: { actions } }), []);
    editor.destroy();
});

test('component color fields pair native color controls with persisted alpha', async (t) => {
    const harness = createHarness(t);
    const changes = [];
    harness.modulesById.set('core.components', { api: {
        async setComponentProperty(target, componentId, key, value) {
            changes.push({ target, componentId, key, value });
            return true;
        }
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'space', id: '4' },
        targetKind: 'space'
    });
    const component = {
        id: 'lighting-1',
        type: 'space-lighting',
        version: 1,
        enabled: true,
        properties: { skyColor: '#12345680' }
    };
    const definition = {
        type: 'space-lighting',
        version: 1,
        defaultProperties: { skyColor: '#111111' },
        propertySchema: { skyColor: { type: 'color', label: 'Sky color' } }
    };

    const field = editor._buildField(
        component,
        definition,
        'skyColor',
        definition.propertySchema.skyColor,
        [component]
    );
    const propertyControl = field.children[1];
    assert.equal(propertyControl.className, 'ce-color-control');
    const propertyPicker = propertyControl.children[0];
    const propertyAlpha = propertyControl.children[3];
    assert.equal(propertyPicker.type, 'color');
    assert.equal(propertyPicker.value, '#123456');
    assert.equal(propertyAlpha.value, '50');
    propertyPicker.value = '#abcdef';
    propertyPicker.dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(changes, [{
        target: { kind: 'space', id: '4' },
        componentId: 'lighting-1',
        key: 'skyColor',
        value: '#abcdef80'
    }]);

    propertyAlpha.value = '25';
    propertyAlpha.dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(changes.at(-1).value, '#abcdef40');

    propertyPicker.value = '#fedcba';
    propertyPicker.dispatch('input');
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(changes.at(-1).value, '#fedcba40',
        'native color-picker input debounces a live world preview');
    propertyPicker.dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));

    let actionValue = null;
    const actionControl = editor._buildActionValueControl(
        '#01020380',
        definition.propertySchema.skyColor,
        (value) => { actionValue = value; }
    );
    assert.equal(actionControl.className, 'ce-color-control');
    const actionPicker = actionControl.children[0];
    assert.equal(actionPicker.type, 'color');
    actionPicker.value = '#fedcba';
    actionPicker.dispatch('change');
    assert.equal(actionValue, '#fedcba80');

    const opaqueControl = editor._buildColorControl(
        '#11223380',
        (value) => { actionValue = value; },
        null,
        { alpha: false }
    );
    assert.equal(opaqueControl.className, 'ce-color-control no-alpha');
    assert.equal(opaqueControl.children.length, 1,
        'opaque world-light colors do not show a misleading alpha control');
    opaqueControl.children[0].value = '#aabbcc';
    opaqueControl.children[0].dispatch('change');
    assert.equal(actionValue, '#aabbcc');
    editor.destroy();
});

test('component range-number and direction controls keep linked authored values', async (t) => {
    const harness = createHarness(t);
    const changes = [];
    harness.modulesById.set('core.components', { api: {
        async setComponentProperty(_target, _componentId, key, value) {
            changes.push({ key, value });
            return true;
        }
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'direction-host' },
        targetKind: 'object'
    });
    const component = {
        id: 'direction-component',
        properties: { size: 100, directionX: 0, directionY: 0, directionZ: 1 }
    };
    const sizeSchema = {
        type: 'number', editor: 'range-number', label: 'Size', min: 1, max: 200, step: 1
    };
    const sizeField = editor._buildField(
        component,
        { defaultProperties: {}, propertySchema: { size: sizeSchema } },
        'size',
        sizeSchema,
        [component]
    );
    assert.equal(sizeField.tagName, 'DIV',
        'property-row whitespace is not a label that activates the first control');
    assert.equal(sizeField.getAttribute('role'), 'group');
    assert.equal(sizeField.getAttribute('aria-label'), 'Size');
    const rangeControl = sizeField.children[1];
    assert.equal(rangeControl.className, 'ce-range-number');
    assert.equal(rangeControl.children[0].getAttribute('aria-labelledby'), null,
        'compound controls retain their more specific accessible names');
    rangeControl.children[0].value = '125';
    rangeControl.children[0].dispatch('input');
    assert.equal(rangeControl.children[1].value, '125');
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.deepEqual(changes.at(-1), { key: 'size', value: 125 },
        'range input debounces a live component preview before pointer release');
    rangeControl.children[0].dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(changes.at(-1), { key: 'size', value: 125 });

    const extendedRangeSchema = {
        type: 'number', editor: 'range-number', label: 'Intensity',
        min: 0, max: 100, sliderMax: 10, step: 0.1
    };
    const extendedRangeComponent = {
        id: 'extended-range', properties: { intensity: 50 }
    };
    const extendedRangeField = editor._buildField(
        extendedRangeComponent,
        { defaultProperties: {}, propertySchema: { intensity: extendedRangeSchema } },
        'intensity',
        extendedRangeSchema,
        [extendedRangeComponent]
    );
    const extendedRange = extendedRangeField.children[1];
    assert.equal(extendedRange.children[0].max, '10');
    assert.equal(extendedRange.children[0].value, '10');
    assert.equal(extendedRange.children[1].max, '100');
    assert.equal(extendedRange.children[1].value, '50');
    extendedRange.children[1].value = '75';
    extendedRange.children[1].dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(changes.at(-1), { key: 'intensity', value: 75 },
        'the number input preserves legacy values beyond the ergonomic slider range');

    const countSchema = { type: 'number', label: 'Count', min: 0, max: 100 };
    const countField = editor._buildField(
        { id: 'plain-number', properties: { count: 7 } },
        { defaultProperties: {}, propertySchema: { count: countSchema } },
        'count',
        countSchema,
        []
    );
    const countLabel = countField.children[0].children[0];
    const countInput = countField.children[1];
    assert.ok(countLabel.id, 'an inert row gives its visible label a unique id');
    assert.equal(countInput.getAttribute('aria-labelledby'), countLabel.id,
        'a leaf control remains named after removing the wrapping label');

    assert.ok(Math.abs(directionFromYawPitch(90, 0).x - 1) < 1e-9);
    assert.ok(Math.abs(yawPitchFromDirection(1, 0, 0).yaw - 90) < 1e-9);
    const directionSchema = {
        type: 'number', editor: 'direction3d', label: 'Direction',
        keys: ['directionX', 'directionY', 'directionZ']
    };
    const directionField = editor._buildField(
        component,
        { defaultProperties: {}, propertySchema: { directionX: directionSchema } },
        'directionX',
        directionSchema,
        [component]
    );
    const sliderGrid = directionField.children[1].children[1];
    const yaw = sliderGrid.children[1];
    const pitch = sliderGrid.children[4];
    yaw.value = '90';
    pitch.value = '0';
    yaw.dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));
    const directionChanges = changes.slice(-3);
    assert.deepEqual(directionChanges.map((change) => change.key), [
        'directionX', 'directionY', 'directionZ'
    ]);
    assert.ok(Math.abs(directionChanges[0].value - 1) < 1e-9);
    assert.ok(Math.abs(directionChanges[1].value) < 1e-9);
    assert.ok(Math.abs(directionChanges[2].value) < 1e-9);

    const fallbackComponent = {
        id: 'fallback-direction',
        properties: { directionX: 0, directionY: 0, directionZ: 0 }
    };
    const fallbackSchema = {
        ...directionSchema,
        defaultDirection: { x: 0, y: -1, z: 0 }
    };
    const fallbackField = editor._buildField(
        fallbackComponent,
        { defaultProperties: {}, propertySchema: { directionX: fallbackSchema } },
        'directionX',
        fallbackSchema,
        [fallbackComponent]
    );
    const fallbackControl = fallbackField.children[1];
    const fallbackInputs = fallbackControl.children[2].querySelectorAll('input');
    assert.deepEqual(fallbackInputs.map((input) => input.value), ['0', '-1', '0']);

    const fallbackSliders = fallbackControl.children[1];
    const fallbackPitch = fallbackSliders.children[4];
    const previewArrow = fallbackControl.children[0].children[4];
    fallbackPitch.value = '45';
    fallbackPitch.dispatch('input');
    const upwardProjection = previewArrow.style.transform;
    fallbackPitch.value = '-45';
    fallbackPitch.dispatch('input');
    assert.notEqual(previewArrow.style.transform, upwardProjection,
        'the isometric preview distinguishes positive and negative elevation');
    editor.destroy();
});

test('direction controls reset every owned axis through one component mutation', async (t) => {
    const harness = createHarness(t);
    const updates = [];
    harness.modulesById.set('core.components', { api: {
        async setComponentProperties(_target, _componentId, values) {
            updates.push(structuredClone(values));
            return true;
        }
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'space', id: '4' },
        targetKind: 'space'
    });
    const component = {
        id: 'space-lighting-reset',
        properties: {
            keyX: -0.4,
            keyY: 0.25,
            keyZ: 0.8
        }
    };
    const definition = {
        defaultProperties: {
            keyX: -0.4,
            keyY: -0.8,
            keyZ: -0.3
        }
    };
    const schema = {
        type: 'number',
        editor: 'direction3d',
        label: 'Sun direction',
        keys: ['keyX', 'keyY', 'keyZ']
    };

    const field = editor._buildField(component, definition, 'keyX', schema, [component]);
    const reset = field.querySelector('.ce-field-reset');
    assert.ok(reset,
        'reset remains available when the visible anchor already matches but another axis differs');
    reset.dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(updates, [{
        keyX: -0.4,
        keyY: -0.8,
        keyZ: -0.3
    }]);
    editor.destroy();
});

test('State Machine uses form controls instead of raw JSON authoring', async (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = String(value);
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
    harness.document.createDocumentFragment = () => harness.document.createElement('fragment');
    const definition = createStateMachineComponentDefinition();
    const component = {
        id: 'machine-ui',
        type: 'state-machine',
        version: 1,
        enabled: true,
        properties: structuredClone(definition.defaultProperties)
    };
    const api = {
        listDefinitions: () => [definition],
        getComponents: () => [structuredClone(component)],
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready' }),
        async setComponentProperties(_target, _componentId, updates) {
            Object.assign(component.properties, structuredClone(updates));
            return true;
        }
    };
    harness.modulesById.set('core.components', { api });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'machine-host' },
        targetKind: 'object'
    });
    harness.document.body.appendChild(editor.build());
    editor.root.querySelector('.ce-expand').dispatch('click');

    const form = editor.root.querySelector('.ce-state-machine');
    assert.ok(form);
    assert.equal(form.querySelectorAll('.ce-textarea').length, 0,
        'state, variable, and transition structure is no longer edited as JSON textareas');
    const buttons = form.querySelectorAll('button');
    assert.ok(buttons.some((button) => button.textContent === '+ Add State'));
    assert.ok(buttons.some((button) => button.textContent === '+ Add Variable'));
    assert.ok(buttons.some((button) => button.textContent === '+ Add Transition'));

    buttons.find((button) => button.textContent === '+ Add State').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(component.properties.states.map((state) => state.name), ['off', 'on', 'state-3']);
    editor.destroy();
});

test('Behavior component schema keeps its property named properties editable', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = String(value);
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
    harness.document.createDocumentFragment = () => harness.document.createElement('fragment');
    const definition = createBehaviorComponentDefinition();
    const component = {
        id: 'behavior-ui',
        type: 'behavior',
        version: definition.version,
        enabled: true,
        properties: structuredClone(definition.defaultProperties)
    };
    harness.modulesById.set('core.components', { api: {
        listDefinitions: () => [definition],
        listBehaviors: () => [{
            type: 'spin',
            displayName: 'Spin',
            propertySchema: { speed: { type: 'number', label: 'Speed' } },
            defaultProperties: { speed: 45 }
        }],
        getComponents: () => [structuredClone(component)],
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready' })
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'behavior-host' },
        targetKind: 'object'
    });
    harness.document.body.appendChild(editor.build());
    editor.root.querySelector('.ce-expand').dispatch('click');

    const fields = editor.root.querySelectorAll('.ce-field');
    assert.ok(fields.length >= 7);
    assert.ok(editor.root.querySelectorAll('.ce-select').length >= 1);
    editor.destroy();
});

test('component fields reset defaults, accept asset drops, pick world objects, and register undo', async (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = String(value);
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
    const changes = [];
    const undoEntries = [];
    const component = {
        id: 'tier-six-editor',
        type: 'tier-six-probe',
        version: 1,
        enabled: true,
        properties: { amount: 8, asset: null, target: null }
    };
    const definition = {
        type: 'tier-six-probe',
        version: 1,
        displayName: 'Tier Six Probe',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: { amount: 5, asset: null, target: null },
        propertySchema: {
            amount: { type: 'number', label: 'Amount' },
            asset: { type: 'asset', assetKind: 'image', label: 'Image' },
            target: { type: 'objectRef', label: 'Target' }
        }
    };
    const componentApi = {
        listDefinitions: () => [definition],
        getComponents: () => [structuredClone(component)],
        async setComponentProperty(_target, _componentId, key, value) {
            changes.push({ key, value: structuredClone(value) });
            component.properties[key] = structuredClone(value);
            return true;
        },
        restoreComponentsSnapshot(_target, snapshot) {
            Object.assign(component, structuredClone(snapshot[0]));
            return true;
        }
    };
    harness.modulesById.set('core.components', { api: componentApi });
    harness.modulesById.set('core.ui', { api: {
        pickEntity: async () => 'picked-object',
        registerUndo(entry) {
            undoEntries.push(entry);
            return true;
        },
        showNotification() {}
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'tier-six-host' },
        targetKind: 'object'
    });

    const amountField = editor._buildField(
        component, definition, 'amount', definition.propertySchema.amount, [component]);
    amountField.querySelector('.ce-field-reset').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(changes.at(-1), { key: 'amount', value: 5 });
    assert.equal(undoEntries.length, 1);
    await undoEntries[0].undo();
    assert.equal(component.properties.amount, 8);

    const asset = editor._buildAssetControl(
        component, 'asset', definition.propertySchema.asset, null);
    const file = {
        hash: 'a'.repeat(64),
        name: 'poster.png',
        mimeType: 'image/png',
        size: 42
    };
    asset.dispatch('drop', { dataTransfer: {
        types: ['application/x-grid-local-file'],
        getData(type) {
            return type === 'application/x-grid-local-file' ? JSON.stringify({ file }) : '';
        }
    } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(changes.at(-1).value.hash, file.hash);

    const objectRef = editor._buildObjectRefControl(null, (value) => changes.push({ key: 'target', value }));
    objectRef.querySelectorAll('button').find((button) => button.textContent === 'Pick').dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(changes.at(-1), { key: 'target', value: 'picked-object' });
    editor.destroy();
});

test('runtime control visibility can depend on persistent component properties', (t) => {
    const harness = createHarness(t);
    harness.modulesById.set('core.components', { api: {
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready' }),
        getComponentRuntimeState: () => ({ playback: null })
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'screen-host' },
        targetKind: 'object'
    });
    const definition = {
        type: 'media-screen', version: 1, displayName: 'Media Screen',
        defaultProperties: { sourceMode: 'asset', asset: null },
        propertySchema: {},
        runtimeControls: [{
            type: 'time-progress', stateKey: 'playback', action: 'seek', label: 'Playback',
            visibleWhen: (properties) => properties.asset?.mimeType === 'video/mp4'
        }]
    };
    const component = {
        id: 'screen-visibility', type: 'media-screen', version: 1, enabled: true,
        properties: { sourceMode: 'asset', asset: { name: 'still.png', mimeType: 'image/png' } }
    };
    editor.expanded.add(component.id);
    let card = editor._buildCard(component, definition, [component]);
    assert.equal(card.querySelector('.ce-time-progress'), null);
    component.properties.asset = { name: 'movie.mp4', mimeType: 'video/mp4' };
    card = editor._buildCard(component, definition, [component]);
    assert.ok(card.querySelector('.ce-time-progress'));
    editor.destroy();
});

test('a card shows its main settings and keeps Copy, details and Remove in one menu', async (t) => {
    const harness = createHarness(t);
    const definition = {
        type: 'lamp', version: 1, displayName: 'Lamp',
        essentials: ['power', 'color'],
        defaultProperties: { color: '#fff', bias: 0, layer: 1, power: 5 },
        propertySchema: {
            color: { type: 'string' }, bias: { type: 'number' },
            layer: { type: 'number', group: 'Advanced' }, power: { type: 'number' }
        }
    };
    const component = {
        id: 'lamp-0123456789', type: 'lamp', version: 1, enabled: true, properties: { bias: 3 }
    };
    let valid = true;
    let menu = null;
    let profile = { status: 'ready', phases: ['update'], timing: {}, updateCount: 7 };
    const removed = [];
    harness.modulesById.set('core.components', { api: {
        validateComponent: () => ({ valid, errors: valid ? [] : ['Bias is too large'] }),
        getComponentStatus: () => ({ state: 'ready' }),
        getComponentProfile: () => profile,
        getComponents: () => [structuredClone(component)],
        async removeComponent(_target, id) { removed.push(id); return true; }
    } });
    harness.modulesById.get('core.ui').api.showContextMenu = (_x, _y, items) => { menu = items; };
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'lamp-host' },
        targetKind: 'object'
    });
    editor.expanded.add(component.id);
    editor.render = () => {};
    const build = () => editor._buildCard(component, definition, [component]);
    const keys = (root) => root.querySelectorAll('.ce-field').map((field) => field.dataset.propertyKey);

    let card = build();
    const more = card.querySelector('.ce-more-settings');
    assert.deepEqual(keys(card).slice(0, 2), ['power', 'color'], 'main settings lead, in their own order');
    assert.deepEqual(keys(more), ['bias', 'layer']);
    assert.equal(more.open, false);
    assert.ok(more.querySelector('.ce-group-modified'), 'a changed setting inside is marked');
    assert.equal(card.querySelector('.ce-details'), null);
    assert.ok(!card.querySelectorAll('.ce-message').length, 'timings stay out of a healthy card');
    assert.ok(card.querySelector('.ce-drag-handle'));

    card.querySelector('.ce-more').dispatch('click');
    assert.deepEqual(menu.filter((item) => item.label).map((item) => item.label),
        ['Copy', 'Show details', 'Remove']);
    menu[1].action();
    card = build();
    const details = card.querySelector('.ce-details').children.map((child) => child.textContent);
    assert.ok(details.includes('lamp-0123456789'));
    assert.ok(details.some((text) => text.includes('7 runs')));
    card.querySelector('.ce-more').dispatch('click');
    menu.find((item) => item.label === 'Hide details').action();

    valid = false;
    profile = { ...profile, status: 'disabled' };
    card = build();
    assert.equal(card.querySelector('.ce-more-settings').open, true, 'an error never hides behind the fold');
    assert.ok(card.querySelectorAll('.ce-message').some((message) => message.textContent.includes('disabled')));

    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    let answer = false;
    let question = null;
    harness.modulesById.get('core.ui').api.confirm = async (options) => { question = options; return answer; };
    menu.at(-1).action();
    await settle();
    assert.equal(question.title, 'Remove Lamp?');
    assert.deepEqual(removed, [], 'Remove asks first');
    answer = true;
    harness.modulesById.get('core.ui').api.confirm = async () => { component.properties.bias = 4; return true; };
    menu.at(-1).action();
    await settle();
    assert.deepEqual(removed, [], 'a change made while the question was open is not thrown away');
    const components = harness.modulesById.get('core.components');
    harness.modulesById.get('core.ui').api.confirm = async () => {
        harness.modulesById.set('core.components', { api: { ...components.api } });
        return true;
    };
    menu.at(-1).action();
    await settle();
    assert.deepEqual(removed, [], 'an answer given before a reload does not carry over to the new module');
    harness.modulesById.get('core.ui').api.confirm = async () => true;
    menu.at(-1).action();
    await settle();
    assert.deepEqual(removed, [component.id]);

    editor.readOnly = true;
    card = build();
    card.querySelector('.ce-more').dispatch('click');
    assert.equal(menu.at(-1).disabled, true);
    assert.equal(menu[0].disabled, false, 'a read-only card can still be copied');
    editor.destroy();
});

test('mutating runtime buttons invoke component actions and respect read-only space inspectors', async (t) => {
    const harness = createHarness(t);
    const definition = createSpaceSpawnPointComponentDefinition();
    const component = {
        id: 'space-spawn-ui',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { ...definition.defaultProperties }
    };
    const invocations = [];
    harness.modulesById.set('core.components', { api: {
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready' }),
        async invokeEditorComponentAction(componentId, action, args, ticket) {
            assert.deepEqual(consumeTrustedComponentEditorAction(ticket, {
                componentId,
                actionName: action
            }), {
                componentId,
                actionName: action,
                targetKey: 'space:4',
                eventType: 'click'
            });
            invocations.push({ componentId, action, args });
            return true;
        }
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'space', id: '4' },
        targetKind: 'space'
    });
    editor.expanded.add(component.id);
    const card = editor._buildCard(component, definition, [component]);
    const editorRoot = harness.document.createElement('div');
    editorRoot.className = 'component-editor';
    editorRoot.appendChild(card);
    harness.document.body.appendChild(editorRoot);
    const actions = card.querySelectorAll('.ce-runtime-action');
    assert.equal(actions.length, 2);
    assert.match(actions[0].querySelector('.ce-runtime-action-description').textContent,
        /current position and facing direction/i);
    const button = actions[0].querySelector('button');
    assert.equal(button.textContent, 'Set to current location');
    assert.equal(button.disabled, false);
    button.dispatch('click', { type: 'click', isTrusted: true });
    const goToSpawnButton = actions[1].querySelector('button');
    assert.equal(goToSpawnButton.textContent, 'Go to spawn');
    assert.equal(goToSpawnButton.disabled, false);
    goToSpawnButton.dispatch('click', { type: 'click', isTrusted: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(invocations, [
        {
            componentId: component.id,
            action: 'set-current-location',
            args: {}
        },
        {
            componentId: component.id,
            action: 'go-to-spawn',
            args: {}
        }
    ]);
    editor.destroy();

    const readOnly = new ComponentEditor(harness.grid, {
        target: { kind: 'space', id: '4' },
        targetKind: 'space',
        readOnly: true
    });
    readOnly.expanded.add(component.id);
    const readOnlyCard = readOnly._buildCard(component, definition, [component]);
    const readOnlyActions = readOnlyCard.querySelectorAll('.ce-runtime-action');
    assert.equal(readOnlyActions[0].querySelector('button').disabled, true);
    assert.equal(readOnlyActions[1].querySelector('button').disabled, false);
    readOnly.destroy();
});

test('component runtime playback controls show seconds, poll transient state, and seek locally', async (t) => {
    const harness = createHarness(t);
    const playback = {
        available: true,
        currentTime: 62.4,
        duration: 3723.9,
        paused: true,
        ended: false
    };
    const invocations = [];
    harness.modulesById.set('core.components', { api: {
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready' }),
        getComponentRuntimeState: () => ({ playback: { ...playback } }),
        async invokeEditorComponentAction(componentId, action, args, ticket) {
            assert.deepEqual(consumeTrustedComponentEditorAction(ticket, {
                componentId,
                actionName: action
            }), {
                componentId,
                actionName: action,
                targetKey: 'object:screen-host',
                eventType: 'change'
            });
            invocations.push({ componentId, action, args });
            playback.currentTime = args.seconds;
            playback.paused = false;
            return true;
        }
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'screen-host' },
        targetKind: 'object',
        readOnly: true
    });
    const component = {
        id: 'screen-1', type: 'media-screen', version: 1, enabled: true, properties: {}
    };
    const definition = {
        type: 'media-screen', version: 1, displayName: 'Media Screen',
        defaultProperties: {}, propertySchema: {},
        runtimeControls: [{
            type: 'time-progress', stateKey: 'playback', action: 'seek', label: 'Playback'
        }]
    };
    editor.expanded.add(component.id);
    const card = editor._buildCard(component, definition, [component]);
    const editorRoot = harness.document.createElement('div');
    editorRoot.className = 'component-editor';
    editorRoot.appendChild(card);
    harness.document.body.appendChild(editorRoot);

    assert.equal(formatMediaTime(0), '0:00');
    assert.equal(formatMediaTime(65.9), '1:05');
    assert.equal(formatMediaTime(3723.9), '1:02:03');
    assert.equal(formatMediaTime(null), '--:--');
    const runtime = card.querySelector('.ce-time-progress');
    assert.ok(runtime, 'definition runtimeControls are rendered in the expanded card');
    const readout = runtime.querySelector('.ce-time-progress-time');
    const progress = runtime.querySelector('input');
    const state = runtime.querySelector('.ce-time-progress-state');
    assert.equal(readout.textContent, '1:02 / 1:02:03');
    assert.equal(progress.min, '0');
    assert.equal(progress.max, '3723.9');
    assert.equal(progress.value, '62.4');
    assert.equal(progress.disabled, false, 'runtime-only seeking stays available in a read-only inspector');
    assert.equal(state.textContent, 'Paused');

    progress.value = '125.5';
    progress.dispatch('input');
    assert.equal(readout.textContent, '2:05 / 1:02:03');
    progress.dispatch('change', { type: 'change', isTrusted: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(invocations, [{
        componentId: 'screen-1', action: 'seek', args: { seconds: 125.5 }
    }]);
    assert.equal(readout.textContent, '2:05 / 1:02:03');
    assert.equal(state.textContent, 'Playing');

    playback.duration = null;
    const unavailable = editor._buildTimeProgressControl(component, definition.runtimeControls[0]);
    harness.document.body.appendChild(unavailable);
    assert.equal(unavailable.querySelector('input').disabled, true);
    assert.equal(unavailable.querySelector('.ce-time-progress-time').textContent, '2:05 / --:--');
    assert.equal(unavailable.querySelector('.ce-time-progress-state').textContent, 'Waiting for media duration');
    editor.destroy();
});

test('skybox asset picker offers images and video but excludes PDF and audio', (t) => {
    const harness = createHarness(t);
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'space', id: '4' },
        targetKind: 'space'
    });
    assert.equal(editor._assetMatchesKind(
        { name: 'panorama.gif', mimeType: 'image/gif' }, 'skybox-media'), true);
    assert.equal(editor._assetMatchesKind(
        { name: 'panorama.webm', mimeType: 'video/webm' }, 'skybox-media'), true);
    assert.equal(editor._assetMatchesKind(
        { name: 'document.pdf', mimeType: 'application/pdf' }, 'skybox-media'), false);
    assert.equal(editor._assetMatchesKind(
        { name: 'ambience.mp3', mimeType: 'audio/mpeg' }, 'skybox-media'), false);
    editor.destroy();
});

test('entity metadata supports core, player, extension, and normalized tags', () => {
    const titled = makeEntity('note-1', 'ext.notes:sticky-note', {
        title: 'Sprint plan',
        tags: [' Planning ', 'favorite', 'FAVORITE'],
        tag: 'yellow, planning'
    });

    assert.equal(getEntityLabel(titled), 'Sprint plan');
    assert.equal(getEntityCategory(titled), 'other');
    assert.equal(getEntityCategory(makeEntity('cube', 'core:cube')), 'object');
    assert.equal(getEntityCategory(makeEntity('empty', 'core:group')), 'object');
    assert.equal(getEntityLabel(makeEntity('empty', 'core:group')), 'Empty Object');
    assert.equal(getEntityLabel(makeEntity('named-group', 'core:group', { name: 'Rig' })), 'Rig');
    assert.equal(getEntityCategory(makeEntity('file', 'core:file')), 'file');
    assert.equal(getEntityCategory(makeEntity('folder', 'core:directory')), 'file');
    assert.equal(getEntityCategory(makeEntity('avatar', 'core:avatar')), 'player');
    assert.deepEqual(getEntityTags(titled), ['Planning', 'favorite', 'yellow']);

    const labelled = makeEntity('door', 'core:cube', {
        name: 'Cube 14',
        displayLabel: 'Main Airlock'
    });
    assert.equal(getEntityLabel(labelled), 'Main Airlock');
});

test('entity issue descriptions cover missing rendering, file content, parents, and components',
    () => {
        const entity = makeEntity('broken', 'core:file', { name: 'Broken model' });
        delete entity.mesh;
        entity.data.state = 'UNAVAILABLE';
        entity.data.components = [{
            id: 'missing-renderer',
            type: 'ext.example:model-renderer',
            properties: {}
        }, {
            id: 'disabled',
            type: 'ext.example:disabled',
            enabled: false,
            properties: {}
        }, {
            id: 'parent',
            type: 'parent-attachment',
            properties: { parentObjectId: 'gone-parent' }
        }];

        assert.deepEqual(describeEntityIssues(entity, {
            getEntity: () => null,
            getComponentStatus(component) {
                return component.id === 'missing-renderer'
                    ? { state: 'unknown', message: 'Renderer module is not installed' }
                    : { state: 'ready' };
            }
        }), [
            'Object is not rendering',
            "Parent object 'gone-parent' is missing",
            'File content is unavailable',
            'Renderer module is not installed'
        ]);
});

test('search matches names, types, ids, owners, tags, and scoped tokens', () => {
    const entity = makeEntity('entity-ABC-123', 'ext.notes:sticky-note', {
        name: 'Launch Checklist',
        displayLabel: 'Primary Airlock',
        owner: 'owner-public-key',
        tags: ['Level Design', 'Interactive']
    });

    for (const query of [
        'launch',
        'airlock',
        'label:primary',
        'label:"primary airlock"',
        'sticky',
        'abc-123',
        'public-key',
        'interactive',
        '#inter',
        'tag:"level design"',
        'type:notes',
        'id:abc',
        'owner:public'
    ]) {
        assert.equal(matchesEntityQuery(entity, query), true, query);
    }
    assert.equal(matchesEntityQuery(entity, 'launch #interactive type:sticky'), true);
    assert.equal(matchesEntityQuery(entity, 'label:missing'), false);
    assert.equal(matchesEntityQuery(entity, 'launch #missing'), false);
    assert.equal(matchesEntityQuery(entity, 'type:file'), false);

    const file = makeEntity('manual-pdf', 'core:file', { name: 'Release Notes.PDF' });
    file.data.mimeType = 'application/pdf';
    assert.equal(matchesEntityQuery(file, 'file:release'), true);
    assert.equal(matchesEntityQuery(file, 'mime:pdf'), true);
    assert.equal(matchesEntityQuery(file, 'ext:pdf'), true);
    assert.equal(matchesEntityQuery(entity, 'file:release'), false);
});

test('sorting is stable and deterministic by name or type in both directions', () => {
    const entities = [
        makeEntity('b', 'core:sphere', { name: 'Item 10' }),
        makeEntity('c', 'core:cube', { name: 'Alpha' }),
        makeEntity('a', 'core:sphere', { name: 'Item 2' })
    ];

    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'name', sortDirection: 'asc' }).map((e) => e.id),
        ['c', 'a', 'b']
    );
    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'name', sortDirection: 'desc' }).map((e) => e.id),
        ['b', 'a', 'c']
    );
    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'type', sortDirection: 'asc' }).map((e) => e.id),
        ['c', 'a', 'b']
    );
    assert.deepEqual(
        sortObjectMenuEntities(entities, {
            sortBy: 'manual',
            manualOrder: ['b', 'c', 'a']
        }).map((e) => e.id),
        ['b', 'c', 'a']
    );

    entities[0].data.displayLabel = 'Aardvark';
    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'name', sortDirection: 'asc' })
            .map((entity) => entity.id),
        ['b', 'c', 'a'],
        'custom labels are the primary name-sort key'
    );
});

test('Library sorting preserves catalog order by default and supports name direction', () => {
    assert.deepEqual(
        sortObjectLibraryItems(BASIC_OBJECT_LIBRARY_ITEMS).map((item) => item.label),
        ['Cube', 'Sphere', 'Pyramid', 'Cylinder', 'Plane', 'Capsule', 'Torus', 'Empty Object']
    );
    assert.deepEqual(
        sortObjectLibraryItems(BASIC_OBJECT_LIBRARY_ITEMS, {
            sortBy: 'name',
            sortDirection: 'desc'
        }).map((item) => item.label),
        ['Torus', 'Sphere', 'Pyramid', 'Plane', 'Empty Object', 'Cylinder', 'Cube', 'Capsule']
    );
});

test('sort direction is directly toggleable from the Objects toolbar', (t) => {
    const entities = [
        makeEntity('alpha', 'core:cube', { name: 'Alpha' }),
        makeEntity('beta', 'core:cube', { name: 'Beta' })
    ];
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const direction = root.querySelector('.objects-menu-sort-direction-button');

    assert.equal(direction.children[0].dataset.icon, 'arrowUp');
    assert.equal(direction.dataset.direction, 'asc');
    assert.equal(direction.getAttribute('aria-label'), 'Sort direction: ascending');
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['alpha', 'beta']
    );

    direction.dispatch('click');
    assert.equal(harness.menu.preferences.sortDirection, 'desc');
    assert.equal(direction.children[0].dataset.icon, 'arrowDown');
    assert.equal(direction.dataset.direction, 'desc');
    assert.equal(direction.getAttribute('aria-label'), 'Sort direction: descending');
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['beta', 'alpha']
    );
    assert.equal(harness.storageWrites.at(-1).value.sortDirection, 'desc');

    root.querySelector('.objects-menu-view-button').dispatch('click');
    harness.contextMenus.at(-1).items.find((item) => item.label === 'Manual order').action();
    assert.equal(direction.disabled, true);
    assert.equal(direction.getAttribute('aria-label'),
        'Sort direction unavailable for manual order');
});

test('Objects tab strip scrolls overflowing tabs with the wheel and marks placed-window routing', (t) => {
    const harness = createHarness(t);
    const root = harness.menu._buildOptions().content;
    const strip = root.querySelector('.objects-menu-tabs');
    assert.equal(strip.getAttribute('data-grid-tab-strip'), 'true');
    strip.clientWidth = 100;
    strip.scrollWidth = 240;
    strip.scrollLeft = 0;
    let consumed = 0;
    const wheel = {
        deltaY: 60,
        preventDefault() { consumed++; },
        stopPropagation() {}
    };
    strip.dispatch('wheel', wheel);
    assert.equal(strip.scrollLeft, 60);
    assert.equal(consumed, 1);

    strip.scrollLeft = 140;
    strip.dispatch('wheel', wheel);
    assert.equal(consumed, 1, 'wheel falls through at the end of the strip');
    strip.scrollWidth = 100;
    strip.scrollLeft = 0;
    strip.dispatch('wheel', wheel);
    assert.equal(consumed, 1, 'fitting tabs do not consume the wheel');
});

test('Objects window separates the hierarchy and spawn library into accessible tabs', (t) => {
    const harness = createHarness(t);
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const tabs = root.querySelectorAll('.objects-menu-tab');
    const panels = root.querySelectorAll('.objects-menu-panel');
    assert.deepEqual(tabs.map((tab) => tab.textContent), ['Objects', 'Library', 'Annotations']);
    assert.equal(tabs[0].getAttribute('role'), 'tab');
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
    assert.equal(tabs[1].getAttribute('aria-selected'), 'false');
    assert.equal(panels[0].hidden, false);
    assert.equal(panels[1].hidden, true);

    tabs[1].dispatch('click');
    assert.equal(root._objectsMenuState.activeTab, 'library');
    assert.equal(tabs[0].getAttribute('aria-selected'), 'false');
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
    assert.equal(panels[0].hidden, true);
    assert.equal(panels[1].hidden, false);
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-library-name').map((item) => item.textContent),
        ['Cube', 'Sphere', 'Pyramid', 'Cylinder', 'Plane', 'Capsule', 'Torus', 'Empty Object']
    );
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-library-item')
            .map((item) => item.dataset.objectType),
        [
            'core:cube',
            'core:sphere',
            'core:pyramid',
            'core:cylinder',
            'core:plane',
            'core:capsule',
            'core:torus',
            'core:group'
        ]
    );

    tabs[1].dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(root._objectsMenuState.activeTab, 'objects');
    assert.equal(harness.document.activeElement, tabs[0]);
});

test('double-clicking an Objects hierarchy row opens that object Properties', (t) => {
    const object = makeEntity('lamp', 'core:cube', { name: 'Lamp' });
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    const opened = [];
    harness.modulesById.get('core.ui').worldInteractions = {
        selection: new Map(),
        _showProperties(entity, x, y) {
            opened.push({ entity, x, y });
            return {};
        }
    };
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const row = root.querySelector('.objects-menu-row');

    row.dispatch('dblclick');

    assert.deepEqual(opened, [{ entity: object, x: 210, y: 28 }]);
});

test('Objects View can isolate missing or errored items and labels their issues', (t) => {
    const healthy = makeEntity('healthy', 'core:cube', { name: 'Healthy' });
    const unavailable = makeEntity('unavailable', 'core:file', { name: 'Lost texture' });
    unavailable.data.state = 'unavailable';
    const harness = createHarness(t, {
        entities: [healthy, unavailable],
        activeIds: [healthy.id, unavailable.id]
    });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const issueRow = root.querySelectorAll('.objects-menu-row')
        .find((row) => row.dataset.entityId === unavailable.id);
    assert.equal(issueRow.classList.contains('has-issues'), true);
    assert.equal(issueRow.querySelector('.objects-menu-issue-badge').textContent, '!');
    assert.match(issueRow.querySelector('.objects-menu-issue-badge').title, /unavailable/i);

    root.querySelector('.objects-menu-view-button').dispatch('click');
    const onlyIssues = harness.contextMenus.at(-1).items
        .find((item) => item.label?.startsWith('Problem Items'));
    assert.equal(onlyIssues.checked, false);
    assert.equal(onlyIssues.disabled, false);
    onlyIssues.action();

    assert.equal(harness.menu.preferences.issuesOnly, true);
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        [unavailable.id]
    );
    assert.match(root.querySelector('.objects-menu-summary-scope').textContent, /problem items/);
    assert.equal(harness.storageWrites.at(-1).value.issuesOnly, true);
});

test('Problem Items refreshes on component definitions and bounded runtime status polling',
    async (t) => {
        const object = makeEntity('runtime-object', 'core:cube', { name: 'Runtime Object' });
        object.data.components = [{
            id: 'runtime-component',
            type: 'ext.example:runtime',
            properties: {}
        }];
        let status = { state: 'ready', message: '' };
        const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
        harness.modulesById.set('core.components', {
            api: {
                getComponentStatus() {
                    return status;
                }
            }
        });
        const root = harness.menu._buildOptions().content;
        harness.document.body.appendChild(root);
        harness.menu._updatePreferences({ issuesOnly: true });
        assert.equal(root.querySelector('.objects-menu-row'), null);

        status = { state: 'ERROR', message: 'Runtime failed to start' };
        harness.grid.modules.emit('component:definitions-changed', {});
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(root.querySelector('.objects-menu-row')?.dataset.entityId, object.id);
        assert.match(
            root.querySelector('.objects-menu-issue-badge')?.title || '',
            /failed to start/
        );

        status = { state: 'ready', message: '' };
        harness.menu.update(0.5);
        assert.equal(root.querySelector('.objects-menu-row'), null);
    });

test('Library has persistent sort and grid/list controls', (t) => {
    const harness = createHarness(t);
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    root.querySelectorAll('.objects-menu-tab')[1].dispatch('click');

    const sort = root.querySelector('.objects-menu-library-sort-button');
    const view = root.querySelector('.objects-menu-library-view-button');
    const grid = root.querySelector('.objects-menu-library-grid');
    assert.equal(sort.getAttribute('aria-label'), 'Library sort: default order');
    assert.equal(view.getAttribute('aria-label'), 'Switch to list view');
    assert.equal(grid.dataset.view, 'grid');

    sort.dispatch('click');
    harness.contextMenus.at(-1).items.find((item) => item.label === 'Name').action();
    sort.dispatch('click');
    harness.contextMenus.at(-1).items.find((item) => item.label === 'Descending').action();
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-library-name').map((item) => item.textContent),
        ['Torus', 'Sphere', 'Pyramid', 'Plane', 'Empty Object', 'Cylinder', 'Cube', 'Capsule']
    );

    view.dispatch('click');
    assert.equal(grid.dataset.view, 'list');
    assert.equal(view.getAttribute('aria-label'), 'Switch to grid view');
    assert.equal(harness.menu.preferences.libraryView, 'list');
    assert.equal(harness.storageWrites.at(-1).value.libraryView, 'list');
});

test('Objects toolbar opens the Component List through the live components module', (t) => {
    const harness = createHarness(t);
    let opens = 0;
    harness.modulesById.set('core.components', {
        api: {
            openComponentList() {
                opens++;
                return {};
            }
        }
    });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const button = root.querySelector('.objects-menu-components-button');

    assert.equal(button.getAttribute('aria-label'), 'Open Component List');
    assert.equal(button.disabled, false);
    button.dispatch('click');
    assert.equal(opens, 1);
});

test('Objects library places empty objects three metres in front through the undoable UI API',
    async (t) => {
        const harness = createHarness(t);
        const spawnCalls = [];
        harness.modulesById.set('core.scene', {
            camera: {
                position: new THREE.Vector3(1, 2, 3),
                getWorldDirection(target) {
                    return target.set(0, 0, -1);
                }
            }
        });
        harness.modulesById.get('core.ui').api.spawnEntityFromData =
            async (type, data, historyLabel) => {
                spawnCalls.push({ type, data, historyLabel });
                return { id: 'spawned-empty', type };
            };
        const root = harness.menu._buildOptions().content;
        harness.document.body.appendChild(root);
        const emptyItem = BASIC_OBJECT_LIBRARY_ITEMS.find((item) => item.type === 'core:group');
        const emptyButton = root.querySelectorAll('.objects-menu-library-item')
            .find((item) => item.dataset.objectType === 'core:group');

        const entity = await harness.menu._spawnLibraryItem(
            emptyItem,
            emptyButton,
            root
        );

        assert.equal(entity.id, 'spawned-empty');
        assert.equal(spawnCalls.length, 1);
        assert.equal(spawnCalls[0].type, 'core:group');
        assert.deepEqual(spawnCalls[0].data.position, { x: 1, y: 2, z: 0 });
        assert.equal(spawnCalls[0].historyLabel, 'add empty object');
        const helper = spawnCalls[0].data.components[0];
        assert.ok(helper.id);
        assert.equal(helper.type, 'empty-helper');
        assert.equal(helper.properties.showGizmo, true);
        assert.equal(emptyButton.disabled, false);
        assert.equal(emptyButton.classList.contains('busy'), false);
    });

test('Objects library spawn position preserves the full three-metre camera ray', (t) => {
    const harness = createHarness(t);
    harness.modulesById.set('core.scene', {
        camera: {
            position: new THREE.Vector3(1, 1.6, 3),
            getWorldDirection(target) {
                return target.set(1, -2, -2);
            }
        }
    });

    const position = harness.menu._librarySpawnPosition();
    const offset = new THREE.Vector3(
        position.x - 1,
        position.y - 1.6,
        position.z - 3
    );

    assert.ok(Math.abs(offset.length() - 3) < 1e-12);
    assert.ok(offset.clone().normalize().distanceTo(
        new THREE.Vector3(1, -2, -2).normalize()
    ) < 1e-12);
    assert.ok(position.y < 0.5,
        'downward camera rays are not moved off-axis by a floor clamp');
});

test('file-size sorting is numeric, preserves zero, and keeps unknown sizes last', () => {
    const entities = [
        makeEntity('unknown-file', 'core:file', { name: 'Alpha unknown' }),
        makeEntity('large', 'core:file', { name: 'Large', size: 10 * 1024 * 1024 }),
        makeEntity('non-file', 'core:cube', { name: 'Beta object', size: 1 }),
        makeEntity('zero', 'core:file', { name: 'Zero', size: 0 }),
        makeEntity('small-b', 'core:file', { name: 'Small B', size: 1024 }),
        makeEntity('small-a', 'core:file', { name: 'Small A', size: 1024 }),
        makeEntity('invalid', 'core:file', { name: 'Gamma invalid', size: -1 })
    ];

    assert.equal(getEntityFileSize(entities[3]), 0);
    assert.equal(getEntityFileSize(entities[0]), null);
    assert.equal(getEntityFileSize(entities[2]), null);
    assert.equal(formatFileSize(0), '0 B');
    assert.equal(formatFileSize(1024), '1 KB');
    assert.equal(formatFileSize(10 * 1024 * 1024), '10 MB');

    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'size', sortDirection: 'asc' }).map((e) => e.id),
        ['zero', 'small-a', 'small-b', 'large', 'unknown-file', 'non-file', 'invalid']
    );
    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'size', sortDirection: 'desc' }).map((e) => e.id),
        ['large', 'small-b', 'small-a', 'zero', 'invalid', 'non-file', 'unknown-file']
    );
});

test('hierarchy filters to active entities, keeps queries per window, and includes users on demand', (t) => {
    const cube = makeEntity('cube-1', 'core:cube', { name: 'Stage', tags: ['environment'] });
    const extension = makeEntity('light-1', 'ext.lights:spot', { name: 'Key Light', tags: ['lighting'] });
    const inactive = makeEntity('old-1', 'core:file', { name: 'Other layer' });
    const colocatedPlayer = makeEntity('avatar-alex', 'core:avatar', { name: 'Alex' });
    const remotePlayer = makeEntity('avatar-away', 'core:avatar', { name: 'Away', visible: false });
    const harness = createHarness(t, {
        entities: [cube, extension, inactive, colocatedPlayer, remotePlayer],
        activeIds: ['cube-1', 'light-1']
    });

    const first = harness.menu._buildOptions().content;
    const second = harness.menu._buildOptions().content;
    harness.document.body.append(first, second);

    assert.deepEqual(
        first.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['light-1', 'cube-1']
    );
    assert.equal(first.querySelector('.objects-menu-summary-count').textContent, '2 of 3');

    const firstSearch = first.querySelector('.objects-menu-search');
    firstSearch.value = 'tag:lighting';
    firstSearch.dispatch('input');
    assert.deepEqual(
        first.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['light-1']
    );
    assert.equal(second.querySelectorAll('.objects-menu-row').length, 2);

    first.querySelector('.objects-menu-view-button').dispatch('click');
    const usersItem = harness.contextMenus.at(-1).items.find((item) => item.label?.startsWith('Users'));
    assert.equal(usersItem.label, 'Users (1)');
    assert.equal(usersItem.role, 'menuitemcheckbox');
    assert.equal(usersItem.checked, false);
    usersItem.action();

    assert.equal(harness.menu.preferences.includePlayers, true);
    assert.equal(harness.storageWrites.at(-1).key, 'objectsMenuView:v1');
    assert.equal(second.querySelectorAll('.objects-menu-row').length, 3);
    assert.equal(firstSearch.value, 'tag:lighting');
    assert.equal(first.querySelectorAll('.objects-menu-row').length, 1);
});

test('Files have a dedicated persisted hierarchy filter', (t) => {
    const cube = makeEntity('cube', 'core:cube', { name: 'Cube' });
    const file = makeEntity('file', 'core:file', { name: 'Release Notes.pdf' });
    const folder = makeEntity('folder', 'core:directory', { name: 'References' });
    const harness = createHarness(t, {
        entities: [cube, file, folder],
        activeIds: [cube.id, file.id, folder.id]
    });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    root.querySelector('.objects-menu-view-button').dispatch('click');
    const filesItem = harness.contextMenus.at(-1).items.find(
        (item) => item.label === 'Files (2)');
    assert.ok(filesItem);
    assert.equal(filesItem.checked, true);
    filesItem.action();

    assert.equal(harness.menu.preferences.includeFiles, false);
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['cube']
    );
    assert.equal(harness.storageWrites.at(-1).value.includeFiles, false);
});

test('manual hierarchy reordering persists and becomes the active sort', (t) => {
    const entities = [
        makeEntity('a', 'core:cube', { name: 'Alpha' }),
        makeEntity('b', 'core:cube', { name: 'Beta' }),
        makeEntity('c', 'core:cube', { name: 'Gamma' })
    ];
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        entities.find((entity) => entity.id === id) || null;
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    assert.equal(harness.menu._reorderEntityIds(['c'], 'a', false), true);

    assert.deepEqual(
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['c', 'a', 'b']
    );
    assert.equal(harness.menu.preferences.sortBy, 'manual');
    assert.equal(root.querySelector('.objects-menu-summary-scope').textContent,
        'objects + files + other · manual order');
    assert.deepEqual(harness.storage.get('objectsMenuOrder:v1'), ['c', 'a', 'b']);
});

test('hover highlighting is persisted and uses the shared thick selection outline', (t) => {
    const entity = makeEntity('hover-cube', 'core:cube', { name: 'Hover Cube' });
    entity.position = new THREE.Vector3(1, 2, 3);
    entity.rotation = new THREE.Euler();
    entity.scale = new THREE.Vector3(1, 1, 1);
    entity.mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    entity.mesh.position.copy(entity.position);
    const harness = createHarness(t, {
        entities: [entity],
        activeIds: [entity.id]
    });
    const scene = new THREE.Scene();
    harness.modulesById.set('core.scene', { scene });
    harness.modulesById.get('core.ui').worldInteractions = {
        selection: new Map(),
        _canLocally: () => true
    };
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const row = root.querySelector('.objects-menu-row');

    row.dispatch('pointerenter');
    assert.equal(scene.children.length, 1);
    assert.equal(scene.children[0] instanceof SelectionBoxHelper, true);
    assert.equal(scene.children[0].material.linewidth, SELECTION_BOX_LINE_WIDTH);
    assert.equal(scene.children[0].material.color.getHex(), 0x44aaff);

    root.querySelector('.objects-menu-view-button').dispatch('click');
    const highlight = harness.contextMenus.at(-1).items.find(
        (item) => item.label === 'Highlight hovered objects');
    assert.equal(highlight.checked, true);
    highlight.action();

    assert.equal(harness.menu.preferences.highlightOnHover, false);
    assert.equal(harness.storageWrites.at(-1).value.highlightOnHover, false);
    assert.equal(scene.children.length, 0);
});

test('object rows synchronize click, modifier, shift-range, marquee, and drag selection', (t) => {
    const entities = ['a', 'b', 'c'].map((id) => {
        const entity = makeEntity(id, 'core:cube', { name: id.toUpperCase() });
        entity.position = new THREE.Vector3();
        entity.rotation = new THREE.Euler();
        entity.scale = new THREE.Vector3(1, 1, 1);
        entity.mesh = new THREE.Group();
        return entity;
    });
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    harness.modulesById.set('core.scene', { scene: new THREE.Scene() });
    const selection = new Map();
    const deleteRequests = [];
    const interactions = {
        selection,
        _canLocally: () => true,
        _onDeleteSelection(event) {
            deleteRequests.push([...selection.keys()]);
            event.preventDefault?.();
        },
        _deselect(id) {
            const entry = selection.get(id);
            entry?.helper?.removeFromParent?.();
            entry?.helper?.dispose?.();
            selection.delete(id);
        }
    };
    harness.modulesById.get('core.ui').worldInteractions = interactions;
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const rows = root.querySelectorAll('.objects-menu-row');

    rows[0].dispatch('click');
    rows[2].dispatch('click', { shiftKey: true });
    assert.deepEqual([...selection.keys()].sort(), ['a', 'b', 'c']);
    assert.equal(rows.every((row) => row.classList.contains('selected')), true);

    rows[1].dispatch('click', { ctrlKey: true });
    assert.deepEqual([...selection.keys()], ['a', 'c']);
    assert.equal(rows[1].classList.contains('selected'), false);

    const transferred = new Map();
    rows[0].dispatch('dragstart', {
        dataTransfer: {
            setData(type, value) { transferred.set(type, value); },
            getData(type) { return transferred.get(type) || ''; }
        }
    });
    assert.deepEqual(
        JSON.parse(transferred.get(OBJECTS_MENU_ENTITY_DRAG_MIME)),
        ['a', 'c']
    );
    rows[0].dispatch('dragend');

    const list = root.querySelector('.objects-menu-list');
    harness.menu._startMarquee({
        button: 0,
        clientY: 10,
        preventDefault() {}
    }, list);
    harness.menu._updateMarquee({ clientY: 40, preventDefault() {} });
    harness.menu._finishMarquee({ preventDefault() {} });
    assert.deepEqual([...selection.keys()].sort(), ['a', 'b', 'c']);

    // Starting on a populated row must box-select without handing the
    // gesture to native hierarchy dragging or collapsing on the final click.
    harness.menu._setSelectedEntityIds([]);
    list.dispatch('pointerdown', { button: 0, target: rows[0], clientY: 10 });
    assert.equal(harness.menu._listMarquee.active, true);
    let blockedDrag = false;
    rows[0].dispatch('dragstart', { preventDefault() { blockedDrag = true; } });
    assert.equal(blockedDrag, true);
    harness.menu._updateMarquee({ clientY: 40 });
    harness.menu._finishMarquee({});
    rows[0].dispatch('click');
    assert.deepEqual([...selection.keys()].sort(), ['a', 'b', 'c']);

    // A fresh press on a selected row retains the hierarchy drag path.
    list.dispatch('pointerdown', { button: 0, target: rows[0], clientY: 10 });
    assert.equal(harness.menu._listMarquee.active, false);
    // A stationary press on an unselected row leaves selection to click.
    harness.menu._setSelectedEntityIds(['c']);
    let stationaryPrevented = 0;
    list.dispatch('pointerdown', {
        button: 0, target: rows[0], clientY: 10,
        preventDefault() { stationaryPrevented++; }
    });
    harness.menu._finishMarquee({ preventDefault() { stationaryPrevented++; } });
    assert.equal(stationaryPrevented, 0,
        'stationary row presses must leave browser click synthesis intact');
    assert.deepEqual([...selection.keys()], ['c']);
    rows[0].dispatch('click');
    assert.deepEqual([...selection.keys()], ['a']);

    // Native touch scrolling must not start a marquee or change selection,
    // whether the pan starts on an unselected row or below the rows.
    for (const target of [rows[1], list]) {
        let touchPrevented = false;
        const moveListeners = harness.windowListeners.get('pointermove')?.length ?? 0;
        list.dispatch('pointerdown', {
            button: 0, pointerType: 'touch', target, clientY: 10,
            preventDefault() { touchPrevented = true; }
        });
        assert.equal(harness.menu._listMarquee.active, false);
        assert.equal(touchPrevented, false);
        assert.equal(harness.windowListeners.get('pointermove')?.length ?? 0, moveListeners);
        harness.window.dispatch('pointermove', { pointerType: 'touch', clientY: 40 });
        harness.window.dispatch('pointercancel', { pointerType: 'touch' });
        assert.deepEqual([...selection.keys()], ['a']);
    }

    // Select All / Deselect All, both by keyboard and from the list menu.
    harness.menu._setSelectedEntityIds([]);
    let prevented = 0;
    root.dispatch('keydown', {
        key: 'a', ctrlKey: true, target: list, preventDefault() { prevented++; }
    });
    assert.deepEqual([...selection.keys()].sort(), ['a', 'b', 'c']);
    assert.equal(prevented, 1,
        'the shortcut is consumed so KeyA cannot also strafe the avatar');
    assert.equal(root._objectsMenuState.selectionAnchorId, 'a');
    assert.match(root.querySelector('.objects-menu-summary-count').textContent,
        /3 selected$/);

    root.dispatch('keydown', {
        key: 'Delete', code: 'Delete', target: rows[0], preventDefault() { prevented++; }
    });
    assert.deepEqual(deleteRequests, [['a', 'b', 'c']],
        'the Objects window routes Delete before stopping world shortcuts');
    assert.equal(prevented, 3,
        'the list and the shared delete handler both consume the destructive key');

    // Library controls still block world input, but never run hierarchy actions.
    root.querySelectorAll('.objects-menu-tab')[1].dispatch('click');
    const libraryItem = root.querySelector('.objects-menu-library-item');
    root.dispatch('keydown', {
        key: 'Delete', code: 'Delete', target: libraryItem, preventDefault() { prevented++; }
    });
    assert.deepEqual(deleteRequests, [['a', 'b', 'c']],
        'Delete from the Library does not remove the hierarchy selection');
    harness.menu._setSelectedEntityIds([]);
    root.dispatch('keydown', {
        key: 'a', ctrlKey: true, target: libraryItem, preventDefault() { prevented++; }
    });
    assert.deepEqual([...selection.keys()], [],
        'Ctrl/Cmd+A from the Library does not select hidden hierarchy rows');

    root.querySelectorAll('.objects-menu-tab')[0].dispatch('click');
    root.dispatch('keydown', {
        key: 'a', ctrlKey: true, target: list, preventDefault() { prevented++; }
    });
    root.dispatch('keydown', { key: 'a', ctrlKey: true, shiftKey: true, target: list });
    assert.deepEqual([...selection.keys()], []);
    assert.equal(root._objectsMenuState.selectionAnchorId, null);
    assert.equal(
        root.querySelector('.objects-menu-summary-count').textContent.includes('selected'),
        false);

    // A focused search field keeps its own text select-all.
    root.dispatch('keydown', {
        key: 'a', ctrlKey: true, target: root.querySelector('.objects-menu-search')
    });
    assert.deepEqual([...selection.keys()], []);

    list.dispatch('contextmenu', { clientX: 4, clientY: 5, target: list });
    const listMenu = harness.contextMenus.at(-1).items;
    assert.equal(listMenu[0].header, 'Object list');
    assert.equal(listMenu.find((item) => item.label === 'Deselect All').disabled, true);
    listMenu.find((item) => item.label === 'Select All (3)').action();
    assert.deepEqual([...selection.keys()].sort(), ['a', 'b', 'c']);

    list.dispatch('contextmenu', { clientX: 4, clientY: 5, target: list });
    const selectedMenu = harness.contextMenus.at(-1).items;
    assert.equal(selectedMenu[0].header, '3 selected');
    selectedMenu.find((item) => item.label === 'Deselect All').action();
    assert.deepEqual([...selection.keys()], []);
});

test('a Shift range in the objects list skips rows the user may not modify', (t) => {
    const entities = ['a', 'b', 'c'].map((id) => {
        const entity = makeEntity(id, 'core:cube', { name: id.toUpperCase() });
        entity.position = new THREE.Vector3();
        entity.mesh = new THREE.Group();
        return entity;
    });
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    harness.modulesById.set('core.scene', { scene: new THREE.Scene() });
    const selection = new Map();
    harness.modulesById.get('core.ui').worldInteractions = {
        selection,
        _canLocally: (_action, owner) => owner !== 'someone-else',
        _deselect(id) { selection.delete(id); }
    };
    entities[1].data.owner = 'someone-else';

    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const rows = root.querySelectorAll('.objects-menu-row');
    rows[0].dispatch('click');
    rows[2].dispatch('click', { shiftKey: true });
    assert.deepEqual([...selection.keys()].sort(), ['a', 'c'],
        'an object owned by someone else stays out of the range');

    harness.menu._setSelectedEntityIds([]);
    root.dispatch('keydown', {
        key: 'a', ctrlKey: true, target: root.querySelector('.objects-menu-list')
    });
    assert.deepEqual([...selection.keys()].sort(), ['a', 'c'],
        'Select All is bounded by the same rule');
});

test('hierarchy ordering nests active attachments and breaks malformed cycles safely', () => {
    const attachment = (parentObjectId) => [{
        id: `attachment-${parentObjectId}`,
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: { parentObjectId }
    }];
    const parent = makeEntity('parent', 'core:cube', { name: 'Parent' });
    const child = makeEntity('child', 'core:cube', { name: 'Child' });
    const grandchild = makeEntity('grandchild', 'core:cube', { name: 'Grandchild' });
    const greatGrandchild = makeEntity('great-grandchild', 'core:cube', { name: 'Great Grandchild' });
    child.data.components = attachment(parent.id);
    grandchild.data.components = attachment(child.id);
    greatGrandchild.data.components = attachment(grandchild.id);
    assert.deepEqual(
        arrangeObjectMenuHierarchy([greatGrandchild, child, parent, grandchild])
            .map(({ entity, depth }) => [entity.id, depth]),
        [['parent', 0], ['child', 1], ['grandchild', 2], ['great-grandchild', 3]]
    );

    const a = makeEntity('cycle-a', 'core:cube');
    const b = makeEntity('cycle-b', 'core:cube');
    a.data.components = attachment(b.id);
    b.data.components = attachment(a.id);
    assert.deepEqual(
        arrangeObjectMenuHierarchy([a, b]).map(({ entity, depth }) => [entity.id, depth]),
        [['cycle-a', 0], ['cycle-b', 0]]
    );
});

test('parent rows collapse and restore their full descendant subtree per Objects window', (t) => {
    const attachment = (parentObjectId) => [{
        id: `attachment-${parentObjectId}`,
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: { parentObjectId }
    }];
    const parent = makeEntity('parent', 'core:cube', { name: 'Parent' });
    const child = makeEntity('child', 'core:cube', { name: 'Child' });
    const grandchild = makeEntity('grandchild', 'core:cube', { name: 'Grandchild' });
    const sibling = makeEntity('sibling', 'core:cube', { name: 'Sibling' });
    child.data.components = attachment(parent.id);
    grandchild.data.components = attachment(child.id);
    const entities = [parent, child, grandchild, sibling];
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    const first = harness.menu._buildOptions().content;
    const second = harness.menu._buildOptions().content;
    harness.document.body.append(first, second);

    const rowIds = (root) =>
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId);
    const firstParent = first.querySelectorAll('.objects-menu-row')
        .find((row) => row.dataset.entityId === parent.id);
    const parentExpander = firstParent.querySelector('.objects-menu-row-expander');
    assert.ok(parentExpander, 'a row with children gets a disclosure triangle');
    assert.equal(firstParent.children[0], parentExpander, 'disclosure leads the row beside the nesting guide');
    const nestedRows = first.querySelectorAll('.objects-menu-row').slice(0, 3);
    assert.deepEqual(nestedRows.map(row => row.style.paddingLeft), ['7px', '19px', '31px'],
        'each hierarchy level uses a compact 12px inset');
    assert.equal(firstParent.getAttribute('aria-expanded'), 'true');
    assert.equal(parentExpander.getAttribute('aria-expanded'), 'true');
    assert.equal(
        first.querySelectorAll('.objects-menu-row-expander').length,
        2,
        'only the parent and child rows with visible children are expandable'
    );

    harness.menu._localSelection.set(child.id, { entity: child });
    harness.menu._syncSelectionRows();
    parentExpander.focus();
    parentExpander.dispatch('click');
    assert.deepEqual(rowIds(first), ['parent', 'sibling']);
    assert.match(first.querySelector('.objects-menu-summary-count').textContent, /1 selected/,
        'a selected hidden child stays represented in the hierarchy summary');
    const list = first.querySelector('.objects-menu-list');
    list.dispatch('contextmenu', { clientX: 4, clientY: 5, target: list });
    const collapsedMenu = harness.contextMenus.at(-1).items;
    assert.equal(collapsedMenu[0].header, '1 selected');
    assert.equal(collapsedMenu.find((item) => item.label === 'Deselect All').disabled, false,
        'the empty-list menu can clear a selection hidden by a collapsed parent');
    collapsedMenu.find((item) => item.label === 'Deselect All').action();
    assert.deepEqual([...harness.menu._localSelection.keys()], []);
    assert.deepEqual(rowIds(second), ['parent', 'child', 'grandchild', 'sibling'],
        'another Objects window keeps its own expansion state');
    const collapsedParent = first.querySelectorAll('.objects-menu-row')
        .find((row) => row.dataset.entityId === parent.id);
    const collapsedExpander = collapsedParent.querySelector('.objects-menu-row-expander');
    assert.equal(collapsedParent.getAttribute('aria-expanded'), 'false');
    assert.equal(collapsedExpander.getAttribute('aria-expanded'), 'false');
    assert.equal(harness.document.activeElement, collapsedExpander,
        'rebuilding the subtree preserves focus on the disclosure control');

    harness.menu._renderRoot(first);
    assert.deepEqual(rowIds(first), ['parent', 'sibling'],
        'ordinary hierarchy refreshes retain the collapsed subtree');
    first.querySelector('.objects-menu-row-expander').dispatch('click');
    assert.deepEqual(rowIds(first), ['parent', 'child', 'grandchild', 'sibling']);
});

test('deriving a reparent snapshot leaves the undo attachment immutable', (t) => {
    const makeObject = (id, x) => {
        const entity = makeEntity(id, 'core:cube', { name: id });
        entity.position = new THREE.Vector3(x, 0, 0);
        entity.rotation = new THREE.Euler();
        entity.scale = new THREE.Vector3(1, 1, 1);
        entity.mesh = new THREE.Group();
        entity.data.components = [];
        return entity;
    };
    const oldParent = makeObject('old-parent', 10);
    const nextParent = makeObject('next-parent', 20);
    const child = makeObject('child', 99);
    child.data.components.push({
        id: 'attachment-child',
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: {
            parentObjectId: oldParent.id,
            localX: 2,
            localY: 0,
            localZ: 0,
            localRotationX: 0,
            localRotationY: 0,
            localRotationZ: 0,
            localScaleX: 1,
            localScaleY: 1,
            localScaleZ: 1
        }
    });
    const entities = [oldParent, nextParent, child];
    const byId = new Map(entities.map((entity) => [entity.id, entity]));
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    harness.modulesById.get('core.entities').api.get = (id) => byId.get(String(id)) || null;

    const before = harness.menu._captureParentingSnapshot(child);
    const after = harness.menu._snapshotWithParent(child, nextParent, before);

    assert.equal(before.attachment.properties.parentObjectId, oldParent.id);
    assert.equal(before.attachment.properties.localX, 2);
    assert.equal(after.attachment.properties.parentObjectId, nextParent.id);
    assert.notEqual(after.attachment, before.attachment);
});

test('reparent snapshots preserve world pose under a sheared nested parent', (t) => {
    const makeObject = (id, position = [0, 0, 0]) => {
        const entity = makeEntity(id, 'core:cube', { name: id });
        entity.position = new THREE.Vector3(...position);
        entity.rotation = new THREE.Euler();
        entity.scale = new THREE.Vector3(1, 1, 1);
        entity.mesh = new THREE.Group();
        entity.data.components = [];
        return entity;
    };
    const root = makeObject('scaled-root');
    root.scale.set(2, 1, 0.5);
    const branch = makeObject('rotated-branch');
    branch.data.components.push({
        id: 'attachment-branch',
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: {
            parentObjectId: root.id,
            localX: 2,
            localY: 0,
            localZ: 0,
            localRotationX: 0,
            localRotationY: 45,
            localRotationZ: 0,
            localScaleX: 1,
            localScaleY: 1,
            localScaleZ: 1
        }
    });
    const child = makeObject('new-leaf', [8, 0.5, -4]);
    child.rotation.y = 0.35;
    const entities = [root, branch, child];
    const byId = new Map(entities.map((entity) => [entity.id, entity]));
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    harness.modulesById.get('core.entities').api.get = (id) => byId.get(String(id)) || null;

    const childWorldBefore = resolveAttachmentWorldMatrix(
        child,
        harness.modulesById.get('core.entities').api
    ).matrix;
    const snapshot = harness.menu._snapshotWithParent(
        child,
        branch,
        harness.menu._captureParentingSnapshot(child)
    );
    assert.ok(snapshot.attachment.properties.localMatrix,
        'the hierarchy stores an exact local matrix instead of rejecting a deeper drop');

    child.data.components = [structuredClone(snapshot.attachment)];
    const childWorldAfter = resolveAttachmentWorldMatrix(
        child,
        harness.modulesById.get('core.entities').api
    ).matrix;
    assert.ok(childWorldAfter.elements.every(
        (value, index) => Math.abs(value - childWorldBefore.elements[index]) < 1e-9
    ));
});

test('batch hierarchy drops and cross-parent insertions preserve world transforms and undo order with parenting', async (t) => {
    const makeObject = (id, name, x) => {
        const entity = makeEntity(id, 'core:cube', { name });
        entity.position = new THREE.Vector3(x, 0, 0);
        entity.rotation = new THREE.Euler();
        entity.scale = new THREE.Vector3(1, 1, 1);
        entity.mesh = new THREE.Group();
        entity.mesh.position.copy(entity.position);
        entity.data.components = [];
        return entity;
    };
    const parent = makeObject('parent', 'Parent', 10);
    const first = makeObject('first', 'Child A', 12);
    const second = makeObject('second', 'Child B', 14);
    const entities = [parent, first, second];
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    const byId = new Map(entities.map((entity) => [entity.id, entity]));
    harness.modulesById.get('core.entities').api.get = (id) => byId.get(String(id)) || null;
    const commits = [];
    harness.modulesById.set('core.spaces', { api: {
        getActiveEntityIds: () => new Set(byId.keys()),
        commitEntityTransform: (id, options) => commits.push({ id, options })
    } });
    let nextComponentId = 1;
    harness.modulesById.set('core.components', { api: {
        async addComponent(target, type, properties) {
            const entity = byId.get(String(target.id));
            const component = {
                id: `attachment-${nextComponentId++}`,
                type,
                version: 1,
                enabled: true,
                properties: structuredClone(properties)
            };
            entity.data.components.push(component);
            commits.push({ id: entity.id, options: { components: true } });
            return structuredClone(component);
        },
        removeComponent(target, componentId) {
            const entity = byId.get(String(target.id));
            const index = entity.data.components.findIndex((item) => item.id === componentId);
            if (index < 0) return false;
            entity.data.components.splice(index, 1);
            commits.push({ id: entity.id, options: { components: true } });
            return true;
        },
        async setComponentProperty(target, componentId, key, value) {
            const entity = byId.get(String(target.id));
            const component = entity.data.components.find((item) => item.id === componentId);
            if (!component) return false;
            component.properties[key] = value;
            commits.push({ id: entity.id, options: { components: true } });
            return true;
        },
        setComponentEnabled(target, componentId, enabled) {
            const entity = byId.get(String(target.id));
            const component = entity.data.components.find((item) => item.id === componentId);
            if (!component) return false;
            component.enabled = enabled;
            commits.push({ id: entity.id, options: { components: true } });
            return true;
        },
        reconcileObject() {}
    } });
    const history = [];
    const selection = new Map([
        [first.id, { entity: first, helper: { update() {} } }],
        [second.id, { entity: second, helper: { update() {} } }]
    ]);
    harness.modulesById.get('core.ui').worldInteractions = {
        selection,
        history: { push: (entry) => history.push(entry) },
        _canLocally: () => true
    };
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    assert.equal(await harness.menu._handleHierarchyDrop(
        [first.id, second.id], parent.id
    ), true);
    const firstAttachment = first.data.components[0];
    const secondAttachment = second.data.components[0];
    assert.equal(firstAttachment.properties.parentObjectId, parent.id);
    assert.equal(secondAttachment.properties.parentObjectId, parent.id);
    assert.ok(Math.abs(firstAttachment.properties.localX - 2) < 1e-9);
    assert.ok(Math.abs(secondAttachment.properties.localX - 4) < 1e-9);
    assert.equal(history.length, 1);

    const nestedRows = root.querySelectorAll('.objects-menu-row');
    assert.deepEqual(
        nestedRows.map((row) => [row.dataset.entityId, row.dataset.depth]),
        [['parent', '0'], ['first', '1'], ['second', '1']]
    );

    await history[0].undo();
    assert.equal(first.data.components.length, 0);
    assert.equal(second.data.components.length, 0);
    await history[0].redo();
    assert.equal(first.data.components[0].properties.parentObjectId, parent.id);
    assert.equal(first.data.components[0].id, firstAttachment.id,
        'redo restores the same component identity for trigger references');

    parent.position.x = 20;
    const attachmentIds = [
        first.data.components[0].id,
        second.data.components[0].id
    ];
    assert.equal(await harness.menu._handleHierarchyDrop(
        [first.id, second.id], null
    ), true);
    assert.equal(first.data.components.length, 0);
    assert.equal(second.data.components.length, 0);
    assert.ok(Math.abs(first.position.x - 22) < 1e-9);
    assert.ok(Math.abs(second.position.x - 24) < 1e-9);
    await history[1].undo();
    assert.deepEqual([
        first.data.components[0].id,
        second.data.components[0].id
    ], attachmentIds);
    await history[1].redo();
    assert.ok(commits.length >= 6, 'component changes commit persistence/sync boundaries');

    await harness.menu._handleHierarchyDrop([first.id, second.id], parent.id);
    const previousOrder = [...harness.menu.manualOrder];
    const previousSort = harness.menu.preferences.sortBy;
    const rowIds = () => root.querySelectorAll('.objects-menu-row').map(row => row.dataset.entityId);
    assert.equal(harness.menu._canReorderEntityIds([first.id], parent.id), false);
    assert.equal(harness.menu._canInsertEntityIds([first.id], parent.id), true);
    assert.equal(await harness.menu._handleHierarchyDrop([first.id], null,
        { targetId: parent.id, after: false }), true);
    assert.deepEqual(rowIds(), ['first', 'parent', 'second']);
    assert.equal(first.data.components.length, 0, 'inserting beside a root detaches the child');
    assert.ok(Math.abs(first.position.x - 22) < 1e-9, 'detaching keeps the world pose');
    assert.equal(history.length, 4, 'insertion adds one undo entry');
    await history[3].undo();
    assert.equal(first.data.components[0].properties.parentObjectId, parent.id);
    assert.deepEqual(harness.menu.manualOrder, previousOrder);
    assert.equal(harness.menu.preferences.sortBy, previousSort);
    await history[3].redo();
    assert.deepEqual(rowIds(), ['first', 'parent', 'second']);

    assert.equal(await harness.menu._handleHierarchyDrop([first.id], parent.id,
        { targetId: second.id, after: true }), true);
    assert.deepEqual(rowIds(), ['parent', 'second', 'first']);
    assert.equal(first.data.components[0].properties.parentObjectId, parent.id,
        'inserting beside a child adopts that child’s parent');
    await history[4].undo();
    assert.deepEqual(rowIds(), ['first', 'parent', 'second']);
    assert.equal(first.data.components.length, 0);
    await history[4].redo();
    const componentId = first.data.components[0].id;
    await harness.menu._handleHierarchyDrop([first.id], parent.id, { targetId: second.id, after: false });
    assert.deepEqual(rowIds(), ['parent', 'first', 'second']);
    assert.equal(first.data.components[0].id, componentId, 'same-parent insertion retains its attachment');
    await history[5].undo();
    assert.deepEqual(rowIds(), ['parent', 'second', 'first']);

    const orderBeforeFailure = [...harness.menu.manualOrder];
    harness.modulesById.get('core.components').api.removeComponent = () => false;
    assert.equal(await harness.menu._handleHierarchyDrop([first.id], null,
        { targetId: parent.id, after: true }), false);
    assert.deepEqual(harness.menu.manualOrder, orderBeforeFailure, 'a failed detach cannot reorder the list');
    assert.equal(first.data.components[0].properties.parentObjectId, parent.id);
    assert.equal(history.length, 6);

    harness.modulesById.get('core.components').api.removeComponent = (target, componentId) => {
        const object = byId.get(target.id);
        object.data.components = object.data.components.filter(item => item.id !== componentId);
        return true;
    };
    await harness.menu._handleHierarchyDrop([first.id], null);
    assert.equal(await harness.menu._handleHierarchyDrop([first.id, second.id], null,
        { targetId: parent.id, after: false }), true);
    assert.deepEqual(rowIds(), ['second', 'first', 'parent'], 'a mixed-parent selection inserts as one ordered group');
    assert.equal(first.data.components.length, 0);
    assert.equal(second.data.components.length, 0);
    await history.at(-1).undo();
    assert.equal(first.data.components.length, 0);
    assert.equal(second.data.components[0].properties.parentObjectId, parent.id);
});

test('row edges and inter-row gaps insert across parents while the center still parents', (t) => {
    const parent = makeEntity('parent', 'core:cube', { name: 'Parent' });
    const child = makeEntity('child', 'core:cube', { name: 'Child' });
    child.data.components = [{
        id: 'attachment', type: 'parent-attachment', enabled: true, properties: { parentObjectId: parent.id }
    }];
    const target = makeEntity('target', 'core:cube', { name: 'Target' });
    const entities = [parent, child, target];
    const h = createHarness(t, { entities, activeIds: entities.map(entity => entity.id) });
    const root = h.menu._buildOptions().content; h.document.body.append(root);
    const row = root.querySelectorAll('.objects-menu-row').find(row => row.dataset.entityId === target.id);
    const list = root.querySelector('.objects-menu-list');
    const drops = [];
    h.menu._queueHierarchyDrop = (...args) => drops.push(args);
    h.menu._draggedEntityIds = [child.id];
    row.dispatch('dragover', { clientY: 21 });
    assert.equal(row.classList.contains('drag-target-before'), true);
    assert.equal(row.classList.contains('drag-target'), false, 'edge drops cannot silently become parenting');
    row.dispatch('drop', { clientY: 21 });
    assert.deepEqual(drops.pop(), [[child.id], null, { targetId: target.id, after: false }]);
    row.dispatch('dragover', { clientY: 51 });
    assert.equal(row.classList.contains('drag-target-after'), true);
    row.dispatch('drop', { clientY: 51 });
    assert.deepEqual(drops.pop(), [[child.id], null, { targetId: target.id, after: true }]);
    row.dispatch('dragover', { clientY: 36 });
    assert.equal(row.classList.contains('drag-target'), true);
    row.dispatch('drop', { clientY: 36 });
    assert.deepEqual(drops.pop(), [[child.id], target.id]);
    row.getBoundingClientRect = () => ({ top: 70, bottom: 102, height: 32 });
    list.dispatch('dragover', { clientY: 69 });
    assert.equal(row.classList.contains('drag-target-before'), true);
    list.dispatch('drop', { clientY: 69 });
    const [ids, parentId, insertion] = drops.pop();
    assert.deepEqual(ids, [child.id]); assert.equal(parentId, null);
    assert.equal(insertion.targetId, target.id); assert.equal(insertion.after, false);
    h.menu._draggedEntityIds = [parent.id];
    const childRow = root.querySelectorAll('.objects-menu-row').find(row => row.dataset.entityId === child.id);
    childRow.dispatch('dragover', { clientY: 21 });
    assert.equal(childRow.classList.contains('drag-target-before'), false, 'insertion cannot create a parent cycle');
    assert.equal(childRow.classList.contains('drag-target'), false);
    h.modulesById.get('core.ui').worldInteractions = { _canLocally: () => false };
    assert.equal(h.menu._canInsertEntityIds([child.id], target.id), false, 'insertion checks modification permission');
    assert.equal(h.menu._canInsertEntityIds([child.id], 'removed'), false, 'removed targets cannot accept insertions');
});

test('group parenting preserves selected subtrees and rejects descendant cycles', async (t) => {
    const makeObject = (id, x, parentObjectId = null) => {
        const entity = makeEntity(id, 'core:cube', { name: id });
        entity.position = new THREE.Vector3(x, 0, 0);
        entity.rotation = new THREE.Euler();
        entity.scale = new THREE.Vector3(1, 1, 1);
        entity.mesh = new THREE.Group();
        entity.data.components = parentObjectId ? [{
            id: `attachment-${id}`,
            type: 'parent-attachment',
            version: 1,
            enabled: true,
            properties: {
                parentObjectId,
                localX: 1,
                localY: 0,
                localZ: 0,
                localRotationX: 0,
                localRotationY: 0,
                localRotationZ: 0,
                localScaleX: 1,
                localScaleY: 1,
                localScaleZ: 1
            }
        }] : [];
        return entity;
    };
    const target = makeObject('target', 10);
    const parent = makeObject('branch', 1);
    const child = makeObject('leaf', 2, parent.id);
    const entities = [target, parent, child];
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    const byId = new Map(entities.map((entity) => [entity.id, entity]));
    harness.modulesById.get('core.entities').api.get = (id) => byId.get(String(id)) || null;
    harness.modulesById.set('core.spaces', { api: {
        getActiveEntityIds: () => new Set(byId.keys()),
        commitEntityTransform() {}
    } });
    harness.modulesById.set('core.components', { api: {
        async addComponent(targetInfo, type, properties) {
            const entity = byId.get(String(targetInfo.id));
            const component = {
                id: `added-${entity.id}`,
                type,
                version: 1,
                enabled: true,
                properties: structuredClone(properties)
            };
            entity.data.components.push(component);
            return component;
        },
        removeComponent() { return false; },
        async setComponentProperty(targetInfo, componentId, key, value) {
            const component = byId.get(String(targetInfo.id)).data.components
                .find((item) => item.id === componentId);
            component.properties[key] = value;
            return true;
        },
        setComponentEnabled() { return true; },
        reconcileObject() {}
    } });
    const notifications = [];
    const ui = harness.modulesById.get('core.ui');
    ui.api.showNotification = (message) => notifications.push(message);
    ui.worldInteractions = {
        selection: new Map(),
        history: { push() {} },
        _canLocally: () => true
    };

    assert.equal(await harness.menu._handleHierarchyDrop(
        [parent.id, child.id], target.id
    ), true);
    assert.equal(parent.data.components[0].properties.parentObjectId, target.id);
    assert.equal(child.data.components[0].properties.parentObjectId, parent.id,
        'selected descendants stay nested under a selected ancestor');

    assert.equal(await harness.menu._handleHierarchyDrop([target.id], child.id), false);
    assert.equal(target.data.components.length, 0);
    assert.match(notifications.at(-1), /cycle/i);

    target.data.components.push({
        id: 'malformed-cycle',
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: { parentObjectId: child.id }
    });
    assert.deepEqual(
        harness.menu._selectedHierarchyRoots([target.id, parent.id, child.id]).sort(),
        [child.id, parent.id, target.id].sort(),
        'all members of a malformed selected cycle remain repairable roots'
    );
});

test('world transform edits update attachment locals and undo across selected parent-child moves', async (t) => {
    const makeObject = (id, x, attachment = null) => {
        const entity = makeEntity(id, 'core:cube', { name: id });
        entity.position = new THREE.Vector3(x, 0, 0);
        entity.rotation = new THREE.Euler();
        entity.scale = new THREE.Vector3(1, 1, 1);
        entity.mesh = new THREE.Group();
        entity.mesh.position.copy(entity.position);
        entity.data.components = attachment ? [{
            id: `attachment-${id}`,
            type: 'parent-attachment',
            version: 1,
            enabled: true,
            properties: attachment
        }] : [];
        return entity;
    };
    const parent = makeObject('transform-parent', 10);
    const child = makeObject('transform-child', 99, {
        parentObjectId: parent.id,
        localX: 2,
        localY: 0,
        localZ: 0,
        localRotationX: 0,
        localRotationY: 0,
        localRotationZ: 0,
        localScaleX: 1,
        localScaleY: 1,
        localScaleZ: 1
    });
    const entities = [parent, child];
    const byId = new Map(entities.map((entity) => [entity.id, entity]));
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    harness.modulesById.get('core.entities').api.get = (id) => byId.get(String(id)) || null;
    const commits = [];
    harness.modulesById.set('core.spaces', { api: {
        getActiveEntityIds: () => new Set(byId.keys()),
        commitEntityTransform: (id, options) => commits.push({ id, options })
    } });
    const reconciled = [];
    harness.modulesById.set('core.components', { api: {
        reconcileObject: (id) => reconciled.push(id)
    } });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const before = interactions._beginTransformEdit([parent, child]);
    assert.equal(child.position.x, 12, 'the attached world pose is materialized for the tool');
    assert.equal(child._suspendParentAttachment, true);

    parent.position.x += 3;
    child.position.x += 3;
    child.rotation.y = 0.4;
    child.scale.set(2, 3, 4);
    interactions._pushTransformUndo('transform', before);

    const attachment = child.data.components[0];
    assert.ok(Math.abs(attachment.properties.localX - 2) < 1e-9,
        'moving a selected parent and child preserves their local offset');
    assert.ok(Math.abs(attachment.properties.localRotationY
        - THREE.MathUtils.radToDeg(0.4)) < 1e-9);
    assert.deepEqual([
        attachment.properties.localScaleX,
        attachment.properties.localScaleY,
        attachment.properties.localScaleZ
    ], [2, 3, 4]);
    assert.equal(child.position.x, 99, 'the serialized fallback transform is not overwritten');
    assert.equal(child._suspendParentAttachment, undefined);
    let resolved = resolveAttachmentWorldMatrix(child, harness.modulesById.get('core.entities').api);
    let world = interactions._transformFromMatrix(resolved.matrix);
    assert.ok(Math.abs(world.position.x - 15) < 1e-9);
    assert.ok(Math.abs(world.rotation.y - 0.4) < 1e-9);
    assert.deepEqual(commits.at(-1), { id: child.id, options: { components: true } });
    assert.ok(reconciled.includes(child.id));

    await interactions.history.undo();
    assert.equal(parent.position.x, 10);
    assert.equal(attachment.properties.localX, 2);
    assert.equal(attachment.properties.localRotationY, 0);
    assert.deepEqual([
        attachment.properties.localScaleX,
        attachment.properties.localScaleY,
        attachment.properties.localScaleZ
    ], [1, 1, 1]);
    resolved = resolveAttachmentWorldMatrix(child, harness.modulesById.get('core.entities').api);
    world = interactions._transformFromMatrix(resolved.matrix);
    assert.ok(Math.abs(world.position.x - 12) < 1e-9);

    await interactions.history.redo();
    resolved = resolveAttachmentWorldMatrix(child, harness.modulesById.get('core.entities').api);
    world = interactions._transformFromMatrix(resolved.matrix);
    assert.ok(Math.abs(world.position.x - 15) < 1e-9);
    assert.ok(Math.abs(world.rotation.y - 0.4) < 1e-9);

    const localBeforeNoop = structuredClone(attachment.properties);
    const noopBefore = interactions._beginTransformEdit([child]);
    interactions._pushTransformUndo('transform', noopBefore);
    assert.deepEqual(attachment.properties, localBeforeNoop,
        'opening and closing a transform tool does not normalize authored locals');
    assert.equal(interactions.history.undoStack.length, 1,
        'an unchanged attachment transform does not add history');
});

test('users view makes the local user actionable through a self-safe menu', (t) => {
    const remoteUser = makeEntity('avatar-remote', 'core:avatar', { name: 'Remote User' });
    const harness = createHarness(t, {
        entities: [remoteUser],
        currentUser: {
            id: 'local-id',
            publicKey: 'local-public-key',
            name: 'Local User',
            color: '#123456'
        },
        localPresence: {
            name: 'Local User',
            publicKey: 'local-public-key',
            position: { x: 1, y: 2, z: 3 }
        }
    });
    harness.menu._updatePreferences({ includePlayers: true });
    const profileCalls = [];
    harness.modulesById.get('core.ui').api.showUserProfile = (...args) => profileCalls.push(args);
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const rows = root.querySelectorAll('.objects-menu-row');
    assert.deepEqual(rows.map((row) => row.dataset.entityId), [
        'objects-menu-local-user-local-public-key',
        'avatar-remote'
    ]);
    assert.equal(root.querySelector('.objects-menu-summary-count').textContent, '2 of 2');
    assert.equal(root.querySelector('.objects-menu-summary-scope').textContent,
        'objects + files + users + other · name ascending');
    assert.equal(rows[0].querySelector('.objects-menu-row-name').textContent, 'Local User');
    assert.deepEqual(
        rows[0].querySelectorAll('.objects-menu-player-badge').map((badge) => badge.textContent),
        ['USER', 'YOU']
    );
    assert.equal(rows[0].querySelector('.objects-menu-position').textContent, '1.0  2.0  3.0');
    const localAction = rows[0].querySelector('.objects-menu-row-action');
    assert.equal(localAction.tagName, 'BUTTON');

    localAction.dispatch('click');
    let selfMenu = harness.contextMenus.at(-1);
    assert.deepEqual(
        selfMenu.items.filter((item) => item.label).map((item) => item.label),
        ['View Profile', 'Customize Avatar']
    );
    assert.equal(selfMenu.items.some((item) => item.label === 'Ping'), false);
    assert.equal(selfMenu.items.some((item) => item.label?.startsWith('Block')), false);
    assert.equal(selfMenu.context.localUser, true);
    assert.equal(harness.emitted.length, 0);

    selfMenu.items.find((item) => item.label === 'View Profile').action();
    selfMenu.items.find((item) => item.label === 'Customize Avatar').action();
    assert.deepEqual(profileCalls, [
        ['local-public-key', undefined],
        ['local-public-key', 'avatar']
    ]);

    rows[0].dispatch('contextmenu', { clientX: 44, clientY: 55 });
    selfMenu = harness.contextMenus.at(-1);
    assert.equal(selfMenu.x, 44);
    assert.equal(selfMenu.y, 55);
    assert.equal(harness.emitted.length, 0);

    rows[0].dispatch('keydown', { key: 'Enter', target: rows[0] });
    assert.equal(harness.contextMenus.at(-1).context.localUser, true);
    assert.equal(harness.emitted.length, 0);

    rows[1].dispatch('contextmenu', { clientX: 66, clientY: 77 });
    assert.deepEqual(harness.emitted.at(-1), {
        event: 'entity:rightclicked',
        payload: {
            entityId: 'avatar-remote',
            screenX: 66,
            screenY: 77,
            source: 'objects-menu'
        }
    });
});

test('file rows display their known size and expose file-size sorting in View', (t) => {
    const known = makeEntity('known', 'core:file', { name: 'Known', size: 1536 });
    const unknown = makeEntity('unknown', 'core:file', { name: 'Unknown' });
    const harness = createHarness(t, {
        entities: [known, unknown],
        activeIds: ['known', 'unknown']
    });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const rows = root.querySelectorAll('.objects-menu-row');
    assert.equal(rows[0].querySelector('.objects-menu-file-size').textContent, '1.5 KB');
    assert.equal(rows[1].querySelector('.objects-menu-file-size'), null);

    root.querySelector('.objects-menu-view-button').dispatch('click');
    const fileSizeItem = harness.contextMenus.at(-1).items.find((item) => item.label === 'File size');
    assert.equal(fileSizeItem.role, 'menuitemradio');
    assert.equal(fileSizeItem.checked, false);
    fileSizeItem.action();

    assert.equal(harness.menu.preferences.sortBy, 'size');
    assert.equal(harness.storageWrites.at(-1).value.sortBy, 'size');
    assert.equal(root.querySelector('.objects-menu-summary-scope').textContent,
        'objects + files + other · file size ascending');
});

test('media playback state combines file elements with component runtimes', () => {
    const idle = { id: 'idle', type: 'core:file', data: { mimeType: 'audio/mpeg' } };
    assert.deepEqual(describeEntityMedia(idle), { media: true, playing: false, kind: 'audio' });

    const clip = {
        id: 'clip',
        type: 'core:file',
        data: { mimeType: 'video/mp4' },
        isMediaPlaying: () => true
    };
    assert.deepEqual(describeEntityMedia(clip), { media: true, playing: true, kind: 'video' });
    assert.deepEqual(
        describeEntityMedia({ id: 'doc', type: 'core:file', data: { mimeType: 'application/pdf' } }),
        { media: false, playing: false, kind: null },
        'files without a media mime type never claim a meter');

    const screen = {
        id: 'screen',
        type: 'core:cube',
        data: {
            components: [
                { id: 'video-1', type: 'media-screen' },
                { id: 'audio-1', type: 'audio-source', enabled: false },
                { id: 'spin-1', type: 'transform-animator' }
            ]
        }
    };
    const playback = new Map();
    const resolve = (componentId) => playback.get(componentId) || null;

    assert.deepEqual(describeEntityMedia(screen, resolve),
        { media: true, playing: false, kind: 'video' },
        'a component with no live element is capable but idle');

    playback.set('video-1', { available: true, paused: false, ended: false });
    assert.equal(describeEntityMedia(screen, resolve).playing, true);

    playback.set('video-1', { available: true, paused: false, ended: true });
    assert.equal(describeEntityMedia(screen, resolve).playing, false, 'ended media is not playing');

    playback.set('audio-1', { available: true, paused: false, ended: false });
    assert.deepEqual(describeEntityMedia(screen, resolve),
        { media: true, playing: false, kind: 'video' },
        'a disabled component is ignored even while its runtime lingers');

    screen.data.components[1].enabled = true;
    assert.deepEqual(describeEntityMedia(screen, resolve),
        { media: true, playing: true, kind: 'audio' },
        'the kind follows whatever is actually playing');

    playback.set('video-1', { available: true, paused: false, ended: false });
    assert.equal(describeEntityMedia(screen, resolve).kind, 'media');

    assert.equal(mediaActivityLabel({ playing: true, kind: 'video' }), 'Video is playing');
    assert.equal(mediaActivityLabel({ playing: false, kind: 'audio' }), 'Audio is not playing');
    assert.equal(mediaActivityLabel({ playing: true, kind: 'media' }), 'Media is playing');
});

test('hierarchy rows carry a live media meter that is polled a few times a second', (t) => {
    let playing = false;
    const clip = makeEntity('clip', 'core:file', { name: 'Loop.mp4' });
    clip.data.mimeType = 'video/mp4';
    clip.isMediaPlaying = () => playing;
    const cube = makeEntity('cube', 'core:cube', { name: 'Cube' });
    const harness = createHarness(t, {
        entities: [clip, cube],
        activeIds: ['clip', 'cube']
    });

    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const rowFor = (id) => root.querySelectorAll('.objects-menu-row')
        .find((row) => row.dataset.entityId === id);

    const meter = rowFor('clip').querySelector('.objects-menu-media');
    assert.equal(meter.children.length, 3, 'the meter draws three bars');
    assert.equal(meter.dataset.playing, 'false');
    assert.equal(meter.title, 'Video is not playing');
    assert.equal(meter.getAttribute('role'), 'img');
    assert.equal(rowFor('cube').querySelector('.objects-menu-media'), null,
        'objects without media stay unadorned');

    playing = true;
    harness.menu.update(0.1);
    assert.equal(meter.dataset.playing, 'false', 'playback is sampled, not read every frame');

    harness.menu.update(0.2);
    assert.equal(meter.dataset.playing, 'true');
    assert.equal(meter.getAttribute('aria-label'), 'Video is playing');
    assert.equal(rowFor('clip').classList.contains('media-playing'), true);

    playing = false;
    harness.menu.update(0.3);
    assert.equal(meter.dataset.playing, 'false');
    assert.equal(rowFor('clip').classList.contains('media-playing'), false);

    playing = true;
    harness.menu.update(0.3);
    root.querySelector('.objects-menu-view-button').dispatch('click');
    const toggle = harness.contextMenus.at(-1).items.find(
        (item) => item.label === 'Show media playback');
    assert.equal(toggle.checked, true);
    toggle.action();

    assert.equal(harness.menu.preferences.showMediaActivity, false);
    assert.equal(harness.storageWrites.at(-1).value.showMediaActivity, false);
    assert.equal(root.querySelector('.objects-menu-media'), null);
    assert.equal(rowFor('clip').classList.contains('media-playing'), false,
        'hiding the meters also drops the row accent');
});

test('component media rows poll their own runtime and survive its failures', (t) => {
    const screen = makeEntity('screen', 'core:cube', { name: 'Screen' });
    screen.data.components = [{ id: 'media-1', type: 'media-screen' }];
    const harness = createHarness(t, {
        entities: [screen],
        activeIds: ['screen']
    });
    const lookups = [];
    let state = { playback: { available: true, paused: false, ended: false } };
    harness.modulesById.set('core.components', {
        api: {
            getComponentRuntimeState(target, componentId) {
                lookups.push({ target, componentId });
                if (state instanceof Error) throw state;
                return state;
            }
        }
    });

    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const row = root.querySelector('.objects-menu-row');

    assert.deepEqual(lookups.at(-1),
        { target: { kind: 'object', id: 'screen' }, componentId: 'media-1' });
    assert.equal(row.querySelector('.objects-menu-media').dataset.playing, 'true');
    assert.equal(row.classList.contains('media-playing'), true);

    state = new Error('component runtime is between reloads');
    harness.menu.update(0.3);
    assert.equal(row.querySelector('.objects-menu-media').dataset.playing, 'false');
    assert.equal(row.classList.contains('media-playing'), false);
});

test('object rows expose a leading movement padlock that uses the shared commit path', async (t) => {
    const object = makeEntity('lock-from-list', 'core:cube', {
        name: 'Lock from list',
        owner: 'local-user'
    });
    object.data.movementLocked = false;
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => {
        commits.push(id);
    };
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    harness.modulesById.get('core.ui').worldInteractions = interactions;

    const first = harness.menu._buildOptions().content;
    const second = harness.menu._buildOptions().content;
    harness.document.body.append(first, second);
    const firstRow = first.querySelector('.objects-menu-row');
    const firstLock = firstRow.querySelector('.objects-menu-row-lock');
    const secondLock = second.querySelector('.objects-menu-row-lock');

    assert.equal(
        firstRow.children[1].classList.contains('objects-menu-row-visibility'), true,
        'the eye sits left of the padlock');
    assert.equal(firstRow.children[2], firstLock,
        'the padlock follows the eye');
    assert.equal(firstRow.children[0].className, 'objects-menu-row-expander-spacer',
        'a leading disclosure slot keeps leaf rows aligned with parents');
    assert.equal(firstRow.children[3].classList.contains('objects-menu-row-icon'), true,
        'the type icon follows the visibility and lock controls');
    assert.equal(firstLock.dataset.locked, 'false');
    assert.equal(firstLock.getAttribute('aria-pressed'), 'false');
    assert.equal(firstLock.getAttribute('aria-label'),
        'Lock drag movement for Lock from list');

    firstLock.dispatch('click');
    assert.equal(object.data.movementLocked, true);
    assert.deepEqual(commits, [object.id]);
    assert.equal(firstLock.dataset.locked, 'true');
    assert.equal(secondLock.dataset.locked, 'true',
        'desktop and placed copies update together');
    assert.equal(firstLock.getAttribute('aria-label'),
        'Unlock drag movement for Lock from list');

    firstLock.focus();
    object.data.movementLocked = false;
    harness.grid.modules.emit('entity:changed', {
        id: object.id,
        entity: object,
        reason: 'remote-transform'
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const refreshedLock = first.querySelector('.objects-menu-row-lock');
    assert.notEqual(refreshedLock, firstLock);
    assert.equal(refreshedLock.dataset.locked, 'false');
    assert.equal(harness.document.activeElement, refreshedLock,
        'a peer-driven refresh preserves focus on the padlock');
});

test('movement padlocks expose state without bypassing modify permissions', (t) => {
    const object = makeEntity('read-only-lock', 'core:cube', {
        name: 'Read-only lock',
        owner: 'remote-user'
    });
    object.data.movementLocked = true;
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    let commits = 0;
    harness.modulesById.get('core.spaces').api.commitEntityTransform = () => { commits++; };
    harness.modulesById.set('core.permissions', {
        api: { can: () => false }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    harness.modulesById.get('core.ui').worldInteractions = interactions;

    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const lock = root.querySelector('.objects-menu-row-lock');
    assert.equal(lock.dataset.locked, 'true');
    assert.equal(lock.disabled, true);
    assert.match(lock.title, /do not have permission/);

    lock.dispatch('click');
    assert.equal(object.data.movementLocked, true);
    assert.equal(commits, 0);
});

test('object rows hide and show through an eye left of the padlock', async (t) => {
    const object = makeEntity('hide-from-list', 'core:cube', {
        name: 'Hide from list',
        owner: 'local-user'
    });
    const meshless = makeEntity('meshless-row', 'core:cube', { name: 'Meshless' });
    delete meshless.mesh;
    const harness = createHarness(t, {
        entities: [object, meshless],
        activeIds: [object.id, meshless.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => {
        commits.push(id);
    };
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    harness.modulesById.get('core.ui').worldInteractions = interactions;

    const first = harness.menu._buildOptions().content;
    const second = harness.menu._buildOptions().content;
    harness.document.body.append(first, second);
    const rowFor = (root, id) => root.querySelectorAll('.objects-menu-row')
        .find((row) => row.dataset.entityId === id);
    const objectRow = rowFor(first, object.id);
    const firstEye = objectRow.querySelector('.objects-menu-row-visibility');
    const secondEye = rowFor(second, object.id)
        .querySelector('.objects-menu-row-visibility');

    assert.match(
        harness.document.getElementById('objects-menu-styles').textContent,
        /grid-template-columns:\s*16px 20px 20px 22px minmax\(0, 1fr\) auto 22px/,
        'disclosure, eye and lock each have their own leading grid track'
    );
    assert.equal(objectRow.children[1], firstEye,
        'the eye follows the disclosure slot');
    assert.equal(objectRow.children[2].classList.contains('objects-menu-row-lock'), true,
        'the padlock sits immediately right of the eye');
    assert.equal(
        rowFor(first, meshless.id).children[1].className,
        'objects-menu-row-visibility-spacer',
        'rows with nothing in the scene keep the slot without a control'
    );
    assert.equal(firstEye.dataset.hidden, 'false');
    assert.equal(firstEye.getAttribute('aria-pressed'), 'false');
    assert.equal(firstEye.getAttribute('aria-label'), 'Hide Hide from list');

    firstEye.dispatch('click');
    assert.equal(object.data.visible, false);
    assert.equal(object.mesh.visible, false, 'the mesh follows the authored flag');
    assert.deepEqual(commits, [object.id]);
    assert.equal(firstEye.dataset.hidden, 'true');
    assert.equal(secondEye.dataset.hidden, 'true',
        'desktop and placed copies update together');
    assert.equal(firstEye.getAttribute('aria-label'), 'Show Hide from list');
    assert.equal(interactions.history.undoStack.length, 1,
        'hiding from the list is undoable like every other shared toggle');

    await interactions.history.undo();
    assert.equal(object.data.visible, undefined,
        'undo restores the implicit default rather than writing it out');
    assert.equal(object.mesh.visible, true);

    firstEye.focus();
    harness.grid.modules.emit('entity:changed', {
        id: object.id,
        entity: object,
        reason: 'remote-transform'
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const refreshedEye = rowFor(first, object.id)
        .querySelector('.objects-menu-row-visibility');
    assert.notEqual(refreshedEye, firstEye);
    assert.equal(refreshedEye.dataset.hidden, 'false');
    assert.equal(harness.document.activeElement, refreshedEye,
        'a peer-driven refresh preserves focus on the eye');
});

test('visibility eyes expose state without bypassing modify permissions', (t) => {
    const object = makeEntity('read-only-visibility', 'core:cube', {
        name: 'Read-only visibility',
        owner: 'remote-user',
        visible: false
    });
    object.data.visible = false;
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    let commits = 0;
    harness.modulesById.get('core.spaces').api.commitEntityTransform = () => { commits++; };
    harness.modulesById.set('core.permissions', {
        api: { can: () => false }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    harness.modulesById.get('core.ui').worldInteractions = interactions;

    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const eye = root.querySelector('.objects-menu-row-visibility');
    assert.equal(eye.dataset.hidden, 'true');
    assert.equal(eye.disabled, true);
    assert.match(eye.title, /do not have permission/);

    eye.dispatch('click');
    assert.equal(object.data.visible, false);
    assert.equal(commits, 0);
});

test('tag chips filter their own hierarchy and row actions reuse the entity context event', (t) => {
    const entity = makeEntity('note-1', 'ext.notes:sticky', {
        name: 'Review notes',
        tags: ['needs review'],
        position: { x: 1, y: 2, z: 3 }
    });
    const harness = createHarness(t, { entities: [entity], activeIds: ['note-1'] });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const chip = root.querySelector('.objects-menu-tag');
    chip.dispatch('click');
    const search = root.querySelector('.objects-menu-search');
    assert.equal(search.value, 'tag:"needs review"');
    assert.equal(harness.document.activeElement, search);
    assert.equal(root.querySelectorAll('.objects-menu-row').length, 1);

    const row = root.querySelector('.objects-menu-row');
    row.dispatch('contextmenu', { clientX: 55, clientY: 66 });
    assert.deepEqual(harness.emitted.at(-1), {
        event: 'entity:rightclicked',
        payload: {
            entityId: 'note-1',
            screenX: 55,
            screenY: 66,
            source: 'objects-menu'
        }
    });

    row.querySelector('.objects-menu-row-action').dispatch('click');
    assert.equal(harness.emitted.at(-1).event, 'entity:rightclicked');
    assert.equal(harness.emitted.at(-1).payload.entityId, 'note-1');
    assert.equal(harness.emitted.at(-1).payload.source, 'objects-menu');

    const beforeNestedKey = harness.emitted.length;
    row.dispatch('keydown', {
        key: 'Enter',
        target: row.querySelector('.objects-menu-row-action')
    });
    assert.equal(harness.emitted.length, beforeNestedKey);
});

test('Objects menu XYZ readouts update in place every frame', (t) => {
    const entity = makeEntity('moving-object', 'core:cube', {
        name: 'Moving Object',
        position: { x: 1, y: 2, z: 3 }
    });
    const harness = createHarness(t, {
        entities: [entity],
        activeIds: [entity.id]
    });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const row = root.querySelector('.objects-menu-row');
    const position = row.querySelector('.objects-menu-position');
    assert.equal(position.textContent, '1.0  2.0  3.0');

    entity.position.x = -4.25;
    entity.position.y = 8.75;
    entity.position.z = 0.04;
    harness.menu.update();

    assert.equal(root.querySelector('.objects-menu-row'), row,
        'live values do not rebuild the focused hierarchy row');
    assert.equal(position.textContent, '-4.3  8.8  0.0');
    assert.equal(position.title, 'Position: -4.3, 8.8, 0.0');
});

test('object hierarchy and player context menus expose Go To', () => {
    const entity = {
        id: 'cube-1',
        type: 'core:cube',
        data: {},
        position: new THREE.Vector3(4, 1, -2),
        mesh: new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1))
    };
    entity.mesh.position.copy(entity.position);

    const shown = [];
    const navigated = [];
    const modules = new Map([
        ['core.entities', { api: { get: (id) => id === entity.id ? entity : null } }],
        ['core.ui', { api: {
            showContextMenu: (x, y, items) => shown.push(items),
            goToEntity: (id) => navigated.push(id)
        } }],
        ['core.network', { api: {
            buildPeerContextMenu: () => ({
                menuItems: [{ header: 'Alex' }, { separator: true }, { label: 'View Profile' }]
            })
        } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };

    const interactions = new WorldInteractions(grid);
    interactions.goToEntity = (id) => navigated.push(id);
    interactions._onEntityRightClick({
        entityId: entity.id,
        screenX: 10,
        screenY: 20,
        source: 'objects-menu'
    });
    const objectGoTo = shown.at(-1).find((item) => item.label === 'Go To');
    assert.ok(objectGoTo);
    objectGoTo.action();

    const presence = new PresenceManager(grid);
    presence._showAvatarContextMenu(10, 20, {
        publicKey: 'alex-key',
        presence: { name: 'Alex' },
        entity: { id: 'avatar-alex' }
    });
    const playerGoTo = shown.at(-1).find((item) => item.label === 'Go To');
    assert.ok(playerGoTo);
    playerGoTo.action();

    assert.deepEqual(navigated, ['cube-1', 'avatar-alex']);
});

test('a minimap marker menu targets that marker, not the hidden multi-selection', () => {
    const entity = {
        id: 'cube-1',
        type: 'core:cube',
        data: {},
        position: new THREE.Vector3(4, 1, -2)
    };
    const other = { id: 'cube-2', type: 'core:cube', data: {}, position: new THREE.Vector3(0, 1, 0) };

    const shown = [];
    const modules = new Map([
        ['core.entities', { api: { get: (id) => [entity, other].find((e) => e.id === id) || null } }],
        ['core.ui', { api: { showContextMenu: (x, y, items) => shown.push(items) } }]
    ]);
    const interactions = new WorldInteractions({
        modules: { get: (id) => modules.get(id) || null, getState: () => null }
    });
    interactions.selection.set(entity.id, { entity, helper: null });
    interactions.selection.set(other.id, { entity: other, helper: null });

    interactions._onEntityRightClick({
        entityId: entity.id, screenX: 10, screenY: 20, source: 'minimap'
    });
    // The minimap shows no selection state, so bulk actions would be a surprise.
    assert.equal(shown.at(-1)[0].header, 'Cube');
    assert.ok(shown.at(-1).some((item) => item.label === 'Go To'));
    assert.ok(shown.at(-1).some((item) => item.label === 'Properties'));
    assert.ok(!shown.at(-1).some((item) => String(item.label).startsWith('Delete 2')));

    interactions._onEntityRightClick({
        entityId: entity.id, screenX: 10, screenY: 20, source: 'objects-menu'
    });
    assert.equal(shown.at(-1)[0].header, '2 objects selected',
        'surfaces that show the selection keep targeting all of it');
});

test('Go To frames the entity from the current side and looks at its center', () => {
    const entity = {
        position: new THREE.Vector3(5, 2, -4),
        mesh: new THREE.Mesh(new THREE.BoxGeometry(2, 4, 2))
    };
    entity.mesh.position.copy(entity.position);
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
    camera.position.set(-8, 7, 12);
    camera.lookAt(entity.position);
    camera.updateMatrixWorld(true);

    const beforeSide = camera.position.clone().sub(entity.position).normalize();
    const pose = getGoToPose(entity, camera);
    assert.ok(pose);
    assert.ok(pose.distance > 2.25);
    assert.ok(pose.position.clone().sub(pose.target).normalize().distanceTo(beforeSide) < 1e-9);

    const scene = { camera, velocity: new THREE.Vector3(1, 2, 3), freeLookDelta: { x: 4, y: 5 } };
    const grid = { modules: { get: (id) => {
        if (id === 'core.entities') return { api: { get: () => entity } };
        if (id === 'core.scene') return scene;
        return null;
    } } };
    const interactions = new WorldInteractions(grid);
    assert.equal(interactions.goToEntity('target'), true);

    const forward = camera.getWorldDirection(new THREE.Vector3());
    const towardTarget = pose.target.clone().sub(camera.position).normalize();
    assert.ok(forward.distanceTo(towardTarget) < 1e-9);
    assert.deepEqual(scene.velocity.toArray(), [0, 0, 0]);
    assert.deepEqual(scene.freeLookDelta, { x: 0, y: 0 });
});

test('shift box selection toggles selected objects while adding unselected objects', async (t) => {
    const harness = createHarness(t);
    globalThis.window.innerWidth = 100;
    globalThis.window.innerHeight = 100;
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();

    const scene = new THREE.Scene();
    const makeSelectable = (id, x, movementLocked = false) => {
        const position = new THREE.Vector3(x, 0, 0);
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
        mesh.position.copy(position);
        scene.add(mesh);
        return { id, type: 'core:cube', data: { movementLocked }, position, mesh };
    };
    const left = makeSelectable('left', -2);
    const middle = makeSelectable('middle', 0);
    const locked = makeSelectable('locked', 1, true);
    const right = makeSelectable('right', 2);
    harness.state.entities.push(left, middle, locked, right);
    harness.modulesById.set('core.scene', { camera, scene });

    const screenX = (entity) => (entity.position.clone().project(camera).x + 1) * 50;
    const interactions = new WorldInteractions(harness.grid);
    interactions._applySelectionAppearance({
        selectionDragColor: '#123456',
        selectionHighlightColor: '#ff00aa'
    });
    globalThis.window.addEventListener = () => {};
    globalThis.window.removeEventListener = () => {};

    interactions._selectInRect(screenX(left) - 2, 0, screenX(middle) + 2, 100);
    assert.deepEqual([...interactions.selection.keys()], ['left', 'middle']);
    assert.equal(
        interactions.selection.get('left').helper.userData.selectionEntityId,
        'left',
        'a box-selected outline is an interactive pickup target'
    );
    assert.equal(interactions.selection.get('left').helper.material.color.getHex(), 0xff00aa);

    // The gesture remembers Shift from mouse-down, so releasing the key just
    // before mouse-up still applies toggle semantics to the completed box.
    interactions._onWorldMouseDown({
        screenX: screenX(middle) - 2,
        screenY: 0,
        shift: true
    });
    interactions._onBoxMouseMove({ clientX: screenX(right) + 2, clientY: 100 });
    assert.equal(interactions.boxState.el.style.border, '1px dashed #123456');
    assert.equal(interactions.boxState.el.style.background, 'rgba(18,52,86,0.12)');
    interactions._onBoxMouseUp({ button: 0, shiftKey: false });
    assert.deepEqual([...interactions.selection.keys()], ['left', 'locked', 'right'],
        'movement lock only prevents pickup');
    interactions._selectInRect(
        screenX(locked) - 2, 0, screenX(locked) + 2, 100, { toggle: true });
    assert.deepEqual([...interactions.selection.keys()], ['left', 'right'],
        'a Shift marquee can deselect an already-selected locked object');

    interactions._clearSelection();
    for (const entity of [left, middle, locked, right]) entity.mesh.geometry.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
});

test('a designated wall starts a marquee but shields hidden objects, including during Shift toggles', async t => {
    const harness = createHarness(t);
    window.innerWidth = window.innerHeight = 100;
    const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
    const scene = new THREE.Scene();
    harness.modulesById.set('core.scene', { camera, scene });
    const add = (id, x, z, width = 1) => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, 3, 0.2));
        mesh.position.set(x, 0, z);
        scene.add(mesh);
        const entity = { id, mesh, type: 'core:cube', data: {} };
        harness.state.entities.push(entity);
        t.after(() => { mesh.geometry.dispose(); mesh.material.dispose(); });
        return entity;
    };
    const wall = add('wall', 0, -5, 4);
    wall.data.selectionSurface = true;
    add('inside', -0.8, -3);
    add('behind', 0, -10);
    add('peeking', 3.9, -10, 2);
    const api = harness.modulesById.get('core.entities').api;
    api.get = id => api.getAll().find(e => e.id === id);
    const wi = new WorldInteractions(harness.grid);
    wi._canLocally = () => true;
    const press = { entityId: wall.id, object: wall.mesh, screenX: 31, screenY: 36 };
    await wi._onEntityMouseDown(press);
    assert.ok(wi.boxState);
    assert.equal(wi.dragState, null);
    wi._onBoxMouseMove({ clientX: 80, clientY: 70 });
    wi._onBoxMouseUp({ button: 0 });
    assert.deepEqual([...wi.selection.keys()], ['inside', 'peeking']);

    wall.mesh.visible = false;
    wi._selectInRect(0, 0, 100, 100);
    assert.ok(wi.selection.has('behind'));
    wall.mesh.visible = true;
    await wi._onEntityMouseDown({ ...press, shift: true });
    assert.equal(wi.selection.size, 3);
    wi._onBoxMouseMove({ clientX: 80, clientY: 70 });
    wi._onBoxMouseUp({ button: 0 });
    assert.deepEqual([...wi.selection.keys()], ['behind']);
    wi._clearSelection();

    wall.data.selectionSurface = false;
    wi._selectInRect(0, 0, 100, 100);
    assert.ok(wi.selection.has('wall'));
    assert.ok(wi.selection.has('behind'), 'ordinary surfaces allow selection through them');
    wall.data.selectionSurface = true;

    wall.mesh.layers.set(1);
    wi._selectInRect(0, 0, 100, 100);
    assert.ok(!wi.selection.has('wall'));
    assert.ok(wi.selection.has('behind'), 'a camera-excluded wall cannot block the view');
    wall.mesh.layers.set(0);
    wall.mesh.material.transparent = true;
    wall.mesh.material.opacity = 0.3;
    wi._selectInRect(0, 0, 100, 100);
    assert.ok(wi.selection.has('behind'), 'objects remain visible through translucent glass');
    assert.ok(!wi.selection.has('wall'));
    wi._clearSelection();
    await new Promise(resolve => setTimeout(resolve, 0));
});

test('overlapping attached parts select together unless the front part is a selection surface', t => {
    const { parent, child, harness } = makeAttachedPair(t, 'back-part');
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
    camera.position.z = 6;
    const scene = new THREE.Scene();
    scene.add(parent.mesh, child.mesh);
    harness.modulesById.set('core.scene', { camera, scene });
    const api = harness.modulesById.get('core.entities').api;
    const wi = new WorldInteractions(harness.grid);
    const attachment = child.data.components[0].properties;
    Object.assign(attachment, { localX: 0, localZ: -2 });
    const before = structuredClone(child.data.components);
    const select = () => {
        resolveAttachmentWorldMatrix(child, api).matrix.decompose(
            child.mesh.position, child.mesh.quaternion, child.mesh.scale);
        wi._selectInRect(0, 0, window.innerWidth, window.innerHeight);
        return [...wi.selection.keys()];
    };
    assert.deepEqual(select(), [parent.id, child.id]);
    assert.equal(child.mesh.position.z, -2);
    parent.data.movementLocked = true;
    assert.deepEqual(select(), [parent.id, child.id], 'movement lock has no effect on selection');
    parent.data.selectionSurface = true;
    assert.deepEqual(select(), [], 'the designated parent shields its attached child');
    parent.rotation.y = Math.PI;
    parent.mesh.rotation.copy(parent.rotation);
    assert.deepEqual(select(), [child.id], 'the same child is selectable in front of the designated parent');
    assert.deepEqual(child.data.components, before);
    wi._clearSelection();
    for (const { mesh } of [parent, child]) {
        mesh.geometry.dispose();
        mesh.material.dispose();
    }
});

test('world box selection follows the rendered object pose without using component bounds', async (t) => {
    const harness = createHarness(t);
    globalThis.window.innerWidth = 100;
    globalThis.window.innerHeight = 100;
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();

    const scene = new THREE.Scene();
    const renderedOutside = {
        id: 'rendered-outside',
        type: 'core:cube',
        data: {},
        position: new THREE.Vector3(0, 0, 0),
        mesh: new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1))
    };
    renderedOutside.mesh.position.set(5, 0, 0);
    const componentVisualInsideMarquee = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    componentVisualInsideMarquee.position.set(-5, 0, 0);
    renderedOutside.mesh.add(componentVisualInsideMarquee);
    scene.add(renderedOutside.mesh);

    const renderedInside = {
        id: 'rendered-inside',
        type: 'core:cube',
        data: {},
        position: new THREE.Vector3(5, 0, 0),
        mesh: new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1))
    };
    const distantComponentVisual = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    distantComponentVisual.position.set(-8, 0, 0);
    renderedInside.mesh.add(distantComponentVisual);
    scene.add(renderedInside.mesh);

    harness.state.entities.push(renderedOutside, renderedInside);
    harness.modulesById.set('core.scene', { camera, scene });
    const interactions = new WorldInteractions(harness.grid);

    interactions._selectInRect(45, 45, 55, 55);

    assert.deepEqual([...interactions.selection.keys()], ['rendered-inside'],
        'the live visual root decides selection, not a stale authored position or child effect bounds');

    interactions._clearSelection();
    renderedOutside.mesh.geometry.dispose();
    componentVisualInsideMarquee.geometry.dispose();
    renderedInside.mesh.geometry.dispose();
    distantComponentVisual.geometry.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
});

test('model double-click policy exposes deliberate actions and bypasses stale methods', () => {
    const calls = { stale: 0, visibility: 0, commits: 0, viewer: 0, open: 0 };
    const model = {
        id: 'legacy-model',
        type: 'core:file',
        data: {
            name: 'legacy.glb',
            mimeType: 'model/gltf-binary',
            showModel: true
        },
        applyModelVisibility: () => { calls.visibility += 1; },
        open: () => { calls.open += 1; }
    };

    assert.deepEqual(
        getFileDoubleClickActions(model),
        ['none', 'toggle-model', 'viewer', 'external']
    );
    assert.equal(getDefaultFileDoubleClickAction(model), 'none');
    assert.equal(getFileDoubleClickAction(model), 'none');

    model.onInteract = () => { calls.stale += 1; };
    const folder = {
        id: 'folder',
        type: 'core:directory',
        data: {},
        onInteract: () => { folder.interactions += 1; },
        interactions: 0
    };
    let current = model;
    const interactions = new WorldInteractions({
        modules: {
            get: (id) => {
                if (id === 'core.entities') return { api: { get: () => current } };
                if (id === 'core.spaces') {
                    return { api: { commitEntityTransform: () => { calls.commits += 1; } } };
                }
                return null;
            },
            emit: () => { calls.viewer += 1; }
        }
    });

    interactions._onEntityDoubleClick({ entityId: model.id });
    model.data.dblClickAction = 'toggle-model';
    interactions._onEntityDoubleClick({ entityId: model.id });
    model.data.dblClickAction = 'viewer';
    interactions._onEntityDoubleClick({ entityId: model.id });
    model.data.dblClickAction = 'external';
    interactions._onEntityDoubleClick({ entityId: model.id });
    assert.deepEqual(calls, { stale: 0, visibility: 1, commits: 1, viewer: 1, open: 1 });
    assert.equal(model.data.showModel, false);

    current = folder;
    interactions._onEntityDoubleClick({ entityId: folder.id });
    assert.equal(folder.interactions, 1);
});

test('model up-axis property absorbs a legacy correction and undo restores both layers', async (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    const model = {
        id: 'legacy-model',
        type: 'core:file',
        data: {
            name: 'legacy.obj',
            mimeType: 'model/obj'
        },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(-Math.PI / 2, 0, 0),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group(),
        modelGroup: new THREE.Group(),
        applyModelVisibility() {}
    };
    model.mesh.add(model.modelGroup);
    let commits = 0;
    harness.modulesById.get('core.entities').api.get = () => model;
    harness.modulesById.set('core.spaces', {
        api: {
            commitEntityTransform() { commits++; }
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(model);
    const axisRow = pane.children.find((row) => row.children[0]?.textContent === 'Model up');
    assert.ok(axisRow);
    const select = axisRow.children[1];
    assert.deepEqual(select.children.map((option) => option.textContent), [
        'Current (legacy)', 'Auto (Z-up)', 'Y-up', 'Z-up'
    ]);

    select.value = 'auto';
    select.dispatch('change');
    assert.equal(model.data.modelUpAxis, 'auto');
    assert.ok(Math.abs(model.rotation.x) < 1e-9);
    assert.equal(model.modelGroup.rotation.x, -Math.PI / 2);
    assert.equal(commits, 1);

    await interactions.history.undo();
    assert.equal(Object.prototype.hasOwnProperty.call(model.data, 'modelUpAxis'), false);
    assert.equal(model.rotation.x, -Math.PI / 2);
    assert.ok(Math.abs(model.modelGroup.rotation.x) < 1e-9);

    await interactions.history.redo();
    assert.equal(model.data.modelUpAxis, 'auto');
    assert.ok(Math.abs(model.rotation.x) < 1e-9);
    assert.equal(model.modelGroup.rotation.x, -Math.PI / 2);
});

test('Properties keeps legacy Spinner separate from per-axis authored rotation', (t) => {
    const harness = createHarness(t);
    const entity = {
        id: 'rotating-cube',
        type: 'core:cube',
        data: { animate: true, rotate: false, rotationSpeed: 45 },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    };
    let commits = 0;
    harness.modulesById.set('core.spaces', {
        api: { commitEntityTransform() { commits++; } }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(entity);
    const row = (label) => pane.children.find(
        (candidate) => candidate.children[0]?.textContent === label);
    const spinnerRow = row('Spinner');
    const rotateXRow = row('Rotate X');
    const rotateRow = row('Rotate Y');
    const rotateZRow = row('Rotate Z');
    const speedRow = row('Rotate speed');
    assert.ok(spinnerRow);
    assert.equal(row('Lock movement'), undefined,
        'movement lock is rendered in the Properties window header tools');
    assert.ok(rotateXRow);
    assert.ok(rotateRow);
    assert.ok(rotateZRow);
    assert.ok(speedRow);
    assert.equal(spinnerRow.children[1].checked, true);
    assert.equal(rotateXRow.children[1].checked, false);
    assert.equal(rotateRow.children[1].checked, false);
    assert.equal(rotateZRow.children[1].checked, false);
    assert.equal(speedRow.children[1].value, '45');
    assert.equal(speedRow.children[2].value, '45');

    spinnerRow.children[1].checked = false;
    spinnerRow.children[1].dispatch('change');
    rotateRow.children[1].checked = true;
    rotateRow.children[1].dispatch('change');
    rotateXRow.children[1].checked = true;
    rotateXRow.children[1].dispatch('change');
    rotateZRow.children[1].checked = true;
    rotateZRow.children[1].dispatch('change');
    speedRow.children[2].value = '120';
    speedRow.children[2].dispatch('change');

    assert.equal(entity.data.animate, false);
    assert.equal(entity.data.movementLocked, undefined);
    assert.equal(entity.data.rotate, true, 'the legacy flag remains the Y axis');
    assert.equal(entity.data.rotateX, true);
    assert.equal(entity.data.rotateZ, true);
    assert.equal(entity.data.rotationSpeed, 120);
    assert.equal(commits, 5);
});

test('movement lock persists and undoes through transient folder metadata', async (t) => {
    const childMeta = { cid: 'child-file', name: 'notes.txt' };
    let rootCommits = 0;
    const parent = {
        id: 'parent-folder',
        children: [childMeta],
        _commitRoot() { rootCommits++; }
    };
    const child = {
        id: 'child-view',
        type: 'core:file',
        data: {
            parentDir: parent.id,
            childId: childMeta.cid,
            owner: 'owner'
        }
    };
    const harness = createHarness(t, {
        entities: [parent, child],
        activeIds: [parent.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === parent.id ? parent : id === child.id ? child : null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    assert.equal(interactions._setEntityMovementLocked(child, true), true);
    assert.equal(child.data.movementLocked, true);
    assert.equal(childMeta.movementLocked, true);
    assert.equal(rootCommits, 1);

    assert.equal(interactions._setEntityMovementLocked(child, false), true);
    assert.equal(child.data.movementLocked, false);
    assert.equal(Object.prototype.hasOwnProperty.call(childMeta, 'movementLocked'), false);
    assert.equal(rootCommits, 2);
    assert.equal(
        harness.emitted.filter(({ event }) => event === 'entity:changed').length,
        2
    );

    await interactions.history.undo();
    assert.equal(child.data.movementLocked, true);
    assert.equal(childMeta.movementLocked, true);
    await interactions.history.undo();
    assert.equal(Object.hasOwn(child.data, 'movementLocked'), false);
    assert.equal(Object.hasOwn(childMeta, 'movementLocked'), false);
    await interactions.history.redo();
    assert.equal(child.data.movementLocked, true);
    assert.equal(childMeta.movementLocked, true);
    await interactions.history.redo();
    assert.equal(child.data.movementLocked, false);
    assert.equal(childMeta.movementLocked, false);
    assert.equal(rootCommits, 6, 'each undo and redo commits the durable folder once');
});

test('folder-child lock history survives collapse and new child IDs on re-expansion', async (t) => {
    for (const nested of [false, true]) {
        for (const initiallyLocked of [false, true]) {
            await t.test(`${nested ? 'nested' : 'direct'} child, ${initiallyLocked ? 'unlock' : 'lock'}`, async (t) => {
                const meta = {
                    cid: 'file-record', name: 'notes.txt',
                    ...(initiallyLocked ? { movementLocked: true } : {})
                };
                const children = nested
                    ? [{ cid: 'folder-record', name: 'Nested', isDirectory: true, children: [meta] }]
                    : [meta];
                const harness = createHarness(t);
                const live = new Map();
                const commits = [];
                let nextId = 0;
                const makeDirectory = (id, data) => Object.assign(Object.create(DirectoryEntity.prototype), {
                    id, type: 'core:directory', grid: harness.grid, data,
                    position: new THREE.Vector3(), rotation: new THREE.Euler(),
                    scale: new THREE.Vector3(1, 1, 1), mesh: new THREE.Group(),
                    children: data.children, childEntities: [], childContainer: new THREE.Group(),
                    _expandGeneration: 0, _destroyed: false
                });
                const entities = harness.modulesById.get('core.entities').api;
                entities.get = (id) => live.get(id);
                entities.getAll = () => [...live.values()];
                entities.spawn = async (type, data) => {
                    const id = `folder-view-${++nextId}`;
                    const entity = type === 'core:directory'
                        ? makeDirectory(id, data)
                        : makePropertyEditObject(id, data);
                    live.set(id, entity);
                    return entity;
                };
                entities.remove = (id) => {
                    live.get(id)?.despawnChildren?.();
                    live.delete(id);
                };
                harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => {
                    commits.push({ id, children: structuredClone(live.get(id).children) });
                };
                const root = makeDirectory('tracked-folder', { children, owner: 'local-user' });
                live.set(root.id, root);
                const expand = async () => {
                    await root.expand();
                    let parent = root;
                    if (nested) {
                        parent = live.get(root.childEntities[0]);
                        await parent.expand();
                    }
                    return live.get(parent.childEntities[0]);
                };
                const child = await expand();
                const interactions = new WorldInteractions(harness.grid, harness.windowManager);
                interactions._setEntityMovementLocked(child, !initiallyLocked);
                meta.volume = 0.25;
                root.collapse();
                assert.equal(live.has(child.id), false, 'collapse removes the original transient view');

                await interactions.history.undo();
                assert.equal(meta.movementLocked === true, initiallyLocked);
                if (!initiallyLocked) assert.equal(Object.hasOwn(meta, 'movementLocked'), false);
                assert.equal(commits.length, 2);
                await interactions.history.redo();
                assert.equal(meta.movementLocked, !initiallyLocked);
                assert.equal(commits.length, 3);

                const replacement = await expand();
                assert.notEqual(replacement.id, child.id);
                assert.equal(replacement.data.movementLocked, !initiallyLocked);
                const win = interactions._showProperties(replacement, 20, 30);
                await interactions.history.undo();
                assert.equal(replacement.data.movementLocked === true, initiallyLocked);
                assert.equal(win.content.querySelector('.entity-properties-movement-lock-toggle').checked,
                    initiallyLocked, 'the inspector for the new child ID follows history');
                await interactions.history.redo();
                assert.equal(replacement.data.movementLocked, !initiallyLocked);
                assert.equal(meta.movementLocked, !initiallyLocked);
                assert.equal(meta.volume, 0.25, 'undo only changes the edited property');
                assert.equal(commits.length, 5);
                assert.ok(commits.every(({ id }) => id === root.id), 'only the tracked root is committed');
            });
        }
    }
});

test('per-axis rotation round-trips through transient folder metadata', async (t) => {
    const childMeta = { cid: 'child-file', name: 'notes.txt' };
    let rootCommits = 0;
    const parent = {
        id: 'parent-folder',
        children: [childMeta],
        _commitRoot() { rootCommits++; }
    };
    const child = {
        id: 'child-view',
        type: 'core:file',
        data: {
            parentDir: parent.id,
            childId: childMeta.cid,
            owner: 'owner',
            name: 'notes.txt'
        },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    };
    const harness = createHarness(t, {
        entities: [parent, child],
        activeIds: [parent.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === parent.id ? parent : id === child.id ? child : null;
    let entityCommits = 0;
    harness.modulesById.get('core.spaces').api.commitEntityTransform = () => { entityCommits++; };
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    // A transient folder child is not layer content, so an entity commit would
    // drop the edit; the durable child metadata has to carry it.
    const pane = interactions._buildPropertiesPane(child);
    const row = (label) => pane.children.find(
        (candidate) => candidate.children[0]?.textContent === label);
    for (const label of ['Rotate X', 'Rotate Y', 'Rotate Z', 'Spinner']) {
        const box = row(label).children[1];
        box.checked = true;
        box.dispatch('change');
    }
    const speed = row('Rotate speed').children[2];
    speed.value = '210';
    speed.dispatch('change');

    assert.deepEqual(
        {
            animate: childMeta.animate,
            rotate: childMeta.rotate,
            rotateX: childMeta.rotateX,
            rotateZ: childMeta.rotateZ,
            rotationSpeed: childMeta.rotationSpeed
        },
        { animate: true, rotate: true, rotateX: true, rotateZ: true, rotationSpeed: 210 }
    );
    assert.equal(entityCommits, 0, 'the outer folder is the commit boundary');
    assert.equal(rootCommits, 5);

    // Reopening the folder must respawn the child with every axis intact.
    const directory = new DirectoryEntity(parent.id, 'core:directory', {
        children: [childMeta]
    }, harness.grid);
    const spawned = directory._childBooleanProperties(childMeta, [
        'animate', 'rotate', 'rotateX', 'rotateZ'
    ]);
    assert.deepEqual(spawned, {
        animate: true, rotate: true, rotateX: true, rotateZ: true
    });

    // Dropping a spinning object into a folder keeps it spinning.
    const captured = interactions._folderMetaFromEntity({
        type: 'core:file',
        data: {
            name: 'spinner.txt',
            childId: 'captured',
            rotate: true,
            rotateZ: true,
            rotationSpeed: 300
        },
        rotation: new THREE.Euler()
    });
    assert.equal(captured.rotate, true);
    assert.equal(captured.rotateZ, true);
    assert.equal(captured.rotateX, undefined);
    assert.equal(captured.rotationSpeed, 300);
});

test('multi-properties retains explicit folder-child toggle values', (t) => {
    const childMeta = { cid: 'child-file', name: 'notes.txt', bob: true };
    let rootCommits = 0;
    const parent = {
        id: 'parent-folder',
        children: [childMeta],
        _commitRoot() { rootCommits++; }
    };
    const child = {
        id: 'child-view',
        type: 'core:file',
        data: {
            parentDir: parent.id,
            childId: childMeta.cid,
            owner: 'owner',
            bob: true
        }
    };
    const harness = createHarness(t, {
        entities: [parent, child],
        activeIds: [parent.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === parent.id ? parent : id === child.id ? child : null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    assert.equal(interactions._setSharedToggleForEntities([child.id], 'bob', false), true);
    assert.equal(child.data.bob, false);
    assert.equal(childMeta.bob, false,
        'the authored false survives file entities whose implicit bob default is true');
    assert.equal(rootCommits, 1);
});

test('movement lock and permissions keep ineligible selection members out of direct drags', async (t) => {
    const harness = createHarness(t);
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
    camera.position.set(0, 2, 8);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);

    const makeDraggable = (id, x, movementLocked, owner = 'local') => ({
        id,
        type: 'core:cube',
        data: { movementLocked, owner },
        position: new THREE.Vector3(x, 0, 0),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    });
    const locked = makeDraggable('locked', -1, true);
    const unlocked = makeDraggable('unlocked', 1, false);
    const readOnly = makeDraggable('read-only', 2, false, 'foreign');
    harness.state.entities.push(locked, unlocked, readOnly);
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    harness.modulesById.set('core.permissions', {
        api: {
            can: (action, { targetOwnerId } = {}) =>
                action !== 'entity:modify' || targetOwnerId !== 'foreign'
        }
    });
    harness.modulesById.set('core.scene', { camera, scene: new THREE.Scene() });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    // Placed-window title-bar grabs also arrive without a raycast object or
    // hit point, so this exercises that shared funnel as well.
    await interactions._onEntityMouseDown({
        entityId: locked.id,
        screenX: 50,
        screenY: 50,
        alt: false
    });
    assert.equal(interactions.dragState, null);

    const helper = () => ({ removeFromParent() {}, dispose() {} });
    interactions.selection.set(locked.id, { entity: locked, helper: helper() });
    interactions.selection.set(unlocked.id, { entity: unlocked, helper: helper() });
    interactions.selection.set(readOnly.id, { entity: readOnly, helper: helper() });
    await interactions._onEntityMouseDown({
        entityId: unlocked.id,
        point: new THREE.Vector3(1, 0, 0),
        screenX: 50,
        screenY: 50,
        alt: false
    });
    assert.ok(interactions.dragState);
    assert.deepEqual(
        interactions.dragState.members.map(({ entity }) => entity.id),
        [unlocked.id]
    );
    interactions._cancelDrag();
    interactions._clearSelection();
});

test('clicking an animated attached shutter leaves its visible pose untouched until double-click dispatch', async (t) => {
    const { parent, child, harness } = makeAttachedPair(t, 'animated-shutter');
    const root = makePropertyEditObject('temple-root');
    parent.data.components = [{
        id: 'hinge-attachment', type: 'parent-attachment', enabled: true,
        properties: { parentObjectId: root.id }
    }];
    harness.state.entities.push(root);
    harness.state.activeIds.add(root.id);
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id);
    harness.modulesById.get('core.spaces').api.getActiveEntityIds = () =>
        new Set(harness.state.activeIds);
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
    camera.position.set(0, 2, 8);
    camera.updateMatrixWorld(true);
    harness.modulesById.set('core.scene', { camera, scene: new THREE.Scene() });
    const previews = [];
    harness.modulesById.get('core.spaces').api.beginTransformPreview = (ids) => {
        previews.push(ids);
        return {};
    };
    let reconciles = 0;
    harness.modulesById.set('core.components', { api: {
        reconcileObject: () => reconciles++
    } });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    setEntityPersistenceTransform(parent, {}, interactions._plainTransform(parent));
    parent.rotation.y = Math.PI / 2;
    const openPose = resolveAttachmentWorldMatrix(
        child, harness.modulesById.get('core.entities').api, { presentation: true }
    ).matrix;
    openPose.decompose(child.mesh.position, child.mesh.quaternion, child.mesh.scale);
    child.mesh.updateMatrixWorld(true);
    const before = child.mesh.matrixWorld.clone();
    const fallback = interactions._plainTransform(child);
    const attachment = structuredClone(child.data.components);
    let interactionsDispatched = 0;
    interactions._getInteraction = () => ({});
    interactions._dispatchObjectInteraction = () => interactionsDispatched++;

    for (let click = 0; click < 2; click++) {
        await interactions._onEntityMouseDown({
            entityId: child.id, point: child.mesh.position.clone(),
            screenX: 50, screenY: 50, alt: false
        });
        assert.deepEqual(child.mesh.matrixWorld, before,
            'mouse-down must not replace the open pose with the authored closed pose');
        assert.equal(child._suspendParentAttachment, undefined);
        assert.equal(child._parentAttachmentTransformEdit, undefined);
        interactions._onDragMouseMove({ clientX: 51, clientY: 51 });
        await interactions._onDragMouseUp({ button: 0 });
        assert.deepEqual(child.mesh.matrixWorld, before);
        assert.deepEqual(interactions._plainTransform(child), fallback);
        assert.deepEqual(child.data.components, attachment);
        assert.equal(interactionsDispatched, 0);
    }
    interactions._onEntityDoubleClick({ entityId: child.id });
    assert.equal(interactionsDispatched, 1, 'only the completed double-click runs the action');
    assert.deepEqual(previews, [], 'plain clicks never start a network transform preview');
    assert.equal(reconciles, 0, 'plain clicks never reconcile the animation or attachment');
    assert.equal(interactions.history.undoStack.length, 0);
});

test('a click released during animation does not restore its earlier mouse-down pose', async (t) => {
    const entity = makePropertyEditObject('moving-click-target');
    const harness = createHarness(t, { entities: [entity], activeIds: [entity.id] });
    harness.modulesById.get('core.entities').api.get = () => entity;
    const camera = new THREE.PerspectiveCamera();
    camera.position.z = 8;
    camera.updateMatrixWorld(true);
    harness.modulesById.set('core.scene', { camera });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    await interactions._onEntityMouseDown({
        entityId: entity.id, point: new THREE.Vector3(),
        screenX: 50, screenY: 50, alt: false
    });
    entity.position.x = 0.5;
    await interactions._onDragMouseUp({ button: 0 });
    assert.equal(entity.position.x, 0.5,
        'animation can advance between mouse-down and mouse-up without being rolled back');
    assert.equal(interactions.history.undoStack.length, 0);
});

test('pickup activates one transform preview only after a drag, wheel, or rotation gesture and still cancels cleanly', async (t) => {
    for (const gesture of ['move', 'free-look', 'wheel', 'rotate']) {
        await t.test(gesture, async (t) => {
            const { child, harness } = makeAttachedPair(t, `pickup-${gesture}`);
            const camera = new THREE.PerspectiveCamera();
            camera.position.z = 8;
            camera.updateMatrixWorld(true);
            harness.modulesById.set('core.scene', {
                camera, freeLookActive: gesture === 'free-look'
            });
            const previewEvents = [];
            harness.modulesById.get('core.spaces').api.beginTransformPreview = () => {
                previewEvents.push('begin');
                return {};
            };
            harness.modulesById.get('core.spaces').api.endTransformPreview = () => previewEvents.push('end');
            const interactions = new WorldInteractions(harness.grid, harness.windowManager);
            interactions._mouseRay = () => new THREE.Ray(camera.position.clone(), new THREE.Vector3(0, 0, -1));
            interactions._updateDropTargetHighlight = () => {};
            interactions._updateDomDropHover = () => {};
            const original = interactions._plainTransform(child);
            await interactions._onEntityMouseDown({
                entityId: child.id, point: new THREE.Vector3(1, 0, 0),
                screenX: 50, screenY: 50, alt: false
            });
            assert.deepEqual(previewEvents, []);
            assert.equal(child._suspendParentAttachment, undefined);
            if (gesture === 'wheel') {
                interactions._onDragWheel({ deltaY: 30, preventDefault() {} });
            } else if (gesture === 'rotate') {
                interactions._onDragMouseDown({ button: 1, preventDefault() {}, stopPropagation() {} });
            } else {
                const move = (distance) => interactions._onDragMouseMove({
                    clientX: 50 + distance, clientY: 50,
                    movementX: distance, movementY: 0
                });
                move(1);
                assert.deepEqual(previewEvents, [], 'sub-threshold movement remains a click');
                move(5);
                move(6);
            }
            assert.equal(interactions.dragState.active, true);
            assert.equal(child._suspendParentAttachment, true);
            assert.deepEqual(previewEvents, ['begin'], `${gesture} starts exactly one preview`);
            interactions._cancelDrag();
            assert.deepEqual(previewEvents, ['begin', 'end']);
            assert.equal(interactions.dragState, null);
            assert.equal(child._suspendParentAttachment, undefined);
            assert.deepEqual(interactions._plainTransform(child), original);
            assert.equal(interactions.history.undoStack.length, 0);
        });
    }
});

test('an activated attached-object pickup still commits once and remains undoable', async (t) => {
    const { child, harness } = makeAttachedPair(t, 'committed-pickup');
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(1, 0, 8);
    camera.updateMatrixWorld(true);
    harness.modulesById.set('core.scene', { camera });
    const commits = [];
    const previews = [];
    Object.assign(harness.modulesById.get('core.spaces').api, {
        beginTransformPreview() { previews.push('begin'); return {}; },
        endTransformPreview() { previews.push('end'); },
        commitEntityTransform: (id) => commits.push(id)
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions._mouseRay = () => new THREE.Ray(
        new THREE.Vector3(2, 0, 8), new THREE.Vector3(0, 0, -1)
    );
    interactions._updateDropTargetHighlight = () => {};
    interactions._updateDomDropHover = () => {};
    interactions._handleDomDrop = async () => false;
    interactions._handleFolderDrop = async () => {};
    await interactions._onEntityMouseDown({
        entityId: child.id, point: new THREE.Vector3(1, 0, 0),
        screenX: 50, screenY: 50, alt: false
    });
    interactions._onDragMouseMove({ clientX: 55, clientY: 50 });
    await interactions._onDragMouseUp({ button: 0 });
    assert.deepEqual(commits, [child.id]);
    assert.deepEqual(previews, ['begin', 'end']);
    assert.equal(child.data.components[0].properties.localX, 2);
    assert.equal(child._suspendParentAttachment, undefined);
    assert.equal(interactions.history.undoStack.length, 1);
    await interactions.history.undo();
    assert.equal(child.data.components[0].properties.localX, 1);
    await interactions.history.redo();
    assert.equal(child.data.components[0].properties.localX, 2);
    // Let the gesture's one-click suppression remove its temporary listener
    // before the harness releases the fake window.
    await new Promise((resolve) => setTimeout(resolve, 0));
});

test('camera-follow drag yaw stays on world Y for tilted objects', (t) => {
    const harness = createHarness(t);
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
    const cameraYaw = 0.45;
    camera.lookAt(Math.sin(cameraYaw), 0, Math.cos(cameraYaw));
    camera.updateMatrixWorld(true);
    harness.modulesById.set('core.scene', { camera, scene: new THREE.Scene() });

    const entity = {
        id: 'tilted-object',
        type: 'core:cube',
        data: {},
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(Math.PI / 2, 0.25, -0.4),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    };
    const before = new THREE.Quaternion().setFromEuler(entity.rotation);
    const offset = new THREE.Vector3(1, 0, 0);
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.dragState = {
        entity,
        members: [{ entity, offset }],
        active: true,
        distance: 4,
        camYaw: 0,
        lastX: 100,
        lastY: 100,
        snap: false
    };
    interactions._mouseRay = () => ({
        origin: new THREE.Vector3(),
        direction: new THREE.Vector3(0, 0, 1)
    });
    interactions._updateDropTargetHighlight = () => {};
    interactions._updateDomDropHover = () => {};

    interactions._updateDragPosition();

    const expectedYaw = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0), cameraYaw);
    const expectedOrientation = before.clone().premultiply(expectedYaw);
    const actualOrientation = new THREE.Quaternion().setFromEuler(entity.rotation);
    assert.ok(1 - Math.abs(expectedOrientation.dot(actualOrientation)) < 1e-12,
        'camera motion applies an explicit world-up turn regardless of the starting tilt');

    const expectedOffset = new THREE.Vector3(1, 0, 0)
        .applyAxisAngle(new THREE.Vector3(0, 1, 0), cameraYaw);
    assert.ok(offset.distanceTo(expectedOffset) < 1e-12);
});

test('locked media still routes plain body clicks to its local controls', async (t) => {
    const media = {
        id: 'locked-video',
        type: 'core:file',
        data: { movementLocked: true },
        isMediaFile: () => true
    };
    const harness = createHarness(t, {
        entities: [media],
        activeIds: [media.id]
    });
    harness.modulesById.get('core.entities').api.get = () => media;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const watched = [];
    interactions._watchMediaToggleClick = (...args) => watched.push(args);

    await interactions._onEntityMouseDown({
        entityId: media.id,
        screenX: 12,
        screenY: 34,
        alt: false
    });
    assert.deepEqual(watched, [[media, 12, 34]]);
    assert.equal(interactions.dragState, null);
});

test('shared video transport and volume controls require object-modify permission', async (t) => {
    const actions = [];
    const media = {
        id: 'foreign-video',
        type: 'core:file',
        data: { owner: 'foreign' },
        mediaPlaybackRuntime: () => ({
            usesSharedPlayback: () => true
        }),
        mediaControls: {
            handleMouseDown(object) {
                actions.push(object.userData.mediaAction);
                return true;
            }
        }
    };
    const harness = createHarness(t, {
        entities: [media],
        activeIds: [media.id]
    });
    harness.modulesById.get('core.entities').api.get = () => media;
    harness.modulesById.set('core.permissions', {
        api: { can: (_action, { targetOwnerId } = {}) => targetOwnerId !== 'foreign' }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    await interactions._onEntityMouseDown({
        entityId: media.id,
        object: { userData: { mediaAction: 'volume' } },
        point: new THREE.Vector3(),
        screenX: 12,
        screenY: 34,
        alt: false
    });
    assert.deepEqual(actions, []);

    await interactions._onEntityMouseDown({
        entityId: media.id,
        object: { userData: { mediaAction: 'toggle' } },
        point: new THREE.Vector3(),
        screenX: 12,
        screenY: 34,
        alt: false
    });
    assert.deepEqual(actions, [],
        'a denied viewer cannot mutate the synchronized transport');

    media.mediaPlaybackRuntime = () => ({
        usesSharedPlayback: () => false
    });
    await interactions._onEntityMouseDown({
        entityId: media.id,
        object: { userData: { mediaAction: 'toggle' } },
        point: new THREE.Vector3(),
        screenX: 12,
        screenY: 34,
        alt: false
    });
    assert.deepEqual(actions, ['toggle'],
        'Plaza/local-only play remains a device-local action for a viewer');

    await interactions._onEntityMouseDown({
        entityId: media.id,
        object: { userData: { mediaAction: 'volume-up' } },
        point: new THREE.Vector3(),
        screenX: 12,
        screenY: 34,
        alt: false
    });
    assert.deepEqual(actions, ['toggle'],
        'authored volume still requires permission in local-only playback');

    media.mediaPlaybackRuntime = () => ({
        usesSharedPlayback: () => true
    });
    media.data.owner = 'local';
    await interactions._onEntityMouseDown({
        entityId: media.id,
        object: { userData: { mediaAction: 'toggle' } },
        point: new THREE.Vector3(),
        screenX: 12,
        screenY: 34,
        alt: false
    });
    assert.deepEqual(actions, ['toggle', 'toggle'],
        'a permitted collaborator can send an authority-validated transport command');
});

test('GIF properties expose a persisted loop toggle', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    let loopUpdates = 0;
    const commits = [];
    const gifEntity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'animation-gif',
        type: 'core:file',
        data: {
            name: 'animation.gif',
            mimeType: 'image/gif',
            loopAnimation: false
        },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group(),
        applyAnimationLoop() { loopUpdates++; }
    });
    harness.modulesById.set('core.spaces', {
        api: {
            commitEntityTransform(entityId, properties) {
                commits.push({ entityId, properties });
            }
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(gifEntity);
    const loopRow = pane.children.find((row) => row.children[0]?.textContent === 'Loop');
    assert.ok(loopRow);
    const checkbox = loopRow.children[1];
    assert.equal(checkbox.checked, false);

    checkbox.checked = true;
    checkbox.dispatch('change');
    assert.equal(gifEntity.data.loopAnimation, true);
    assert.equal(loopUpdates, 1);
    assert.equal(commits.length, 1);
    assert.equal(commits[0].entityId, gifEntity.id);

    const childMeta = { cid: 'child-gif', name: 'animation.gif', loopAnimation: true };
    const parent = {
        id: 'folder',
        data: {},
        children: [childMeta],
        _commitRoot() {
            harness.modulesById.get('core.spaces').api.commitEntityTransform(this.id);
        }
    };
    gifEntity.data.parentDir = parent.id;
    gifEntity.data.childId = childMeta.cid;
    harness.modulesById.get('core.entities').api.get = (id) => id === parent.id ? parent : null;

    checkbox.checked = false;
    checkbox.dispatch('change');
    assert.equal(Object.prototype.hasOwnProperty.call(childMeta, 'loopAnimation'), false);
    assert.equal(commits.length, 2);
    assert.equal(commits[1].entityId, parent.id);
});

test('Video properties expose autoplay state and duplication preserves the setting', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    const commits = [];
    let autoplayUpdates = 0;
    const video = Object.assign(Object.create(FileEntity.prototype), {
        id: 'autoplay-video',
        type: 'core:file',
        data: {
            name: 'trailer.mp4',
            mimeType: 'video/mp4',
            autoplay: false,
            loopAnimation: false,
            showBezel: true
        },
        autoplayState: 'blocked',
        autoplayStatusMessage: 'Browser blocked unmuted autoplay; press Play',
        position: new THREE.Vector3(1, 2, 3),
        rotation: new THREE.Euler(0.1, 0.2, 0.3),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    });
    harness.modulesById.set('core.files', {
        api: {
            applyAutoplay(entityId) {
                assert.equal(entityId, video.id);
                autoplayUpdates++;
                return true;
            }
        }
    });
    harness.modulesById.set('core.spaces', {
        api: {
            commitEntityTransform(entityId) {
                commits.push(entityId);
            }
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(video);
    const autoplayRow = pane.children.find((row) => row.children[0]?.textContent === 'Autoplay');
    assert.ok(autoplayRow);
    const checkbox = autoplayRow.children[1];
    const status = autoplayRow.children[2];
    assert.equal(checkbox.checked, false);
    assert.equal(status.textContent, 'Blocked — press Play');

    checkbox.checked = true;
    checkbox.dispatch('change');
    assert.equal(video.data.autoplay, true);
    assert.equal(autoplayUpdates, 1);
    assert.deepEqual(commits, [video.id]);

    const duplicate = interactions._cloneData(video, { x: 2, y: 0, z: -1 });
    assert.equal(duplicate.autoplay, true);
    assert.deepEqual(duplicate.position, { x: 3, y: 2, z: 2 });
    assert.equal(duplicate.id, undefined);

    const folderMeta = interactions._folderMetaFromEntity(video);
    assert.equal(folderMeta.autoplay, true);
});

test('media playback speed applies immediately and persists through folder metadata', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    const commits = [];
    const applied = [];
    const media = Object.assign(Object.create(FileEntity.prototype), {
        id: 'playback-rate-audio',
        type: 'core:file',
        data: {
            name: 'song.mp3',
            mimeType: 'audio/mpeg',
            playbackRate: 1
        },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    });
    harness.modulesById.set('core.files', {
        api: {
            applyPlaybackRate(entityId) {
                applied.push(entityId);
                return true;
            }
        }
    });
    harness.modulesById.set('core.spaces', {
        api: {
            commitEntityTransform(entityId) {
                commits.push(entityId);
            }
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(media);
    const row = pane.children.find((entry) =>
        entry.children[0]?.textContent === 'Playback speed');
    assert.ok(row);
    const slider = row.children[1];
    const readout = row.children[2];
    assert.equal(slider.value, '100');
    assert.equal(readout.value, '100');

    slider.value = '150';
    slider.dispatch('input');
    slider.dispatch('change');
    assert.equal(media.data.playbackRate, 1.5);
    assert.equal(readout.value, '150');
    assert.deepEqual(applied, [media.id]);
    assert.deepEqual(commits, [media.id]);

    const childMeta = {
        cid: 'child-audio',
        name: 'song.mp3',
        mimeType: 'audio/mpeg',
        playbackRate: 1.5
    };
    const parent = {
        id: 'folder',
        children: [childMeta],
        _commitRoot() { commits.push(this.id); }
    };
    media.data.parentDir = parent.id;
    media.data.childId = childMeta.cid;
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === parent.id ? parent : null;

    readout.value = '100';
    readout.dispatch('input');
    readout.dispatch('change');
    assert.equal(media.data.playbackRate, 1);
    assert.equal(Object.hasOwn(childMeta, 'playbackRate'), false);
    assert.deepEqual(applied, [media.id, media.id, media.id]);
    assert.deepEqual(commits, [media.id, parent.id]);
});

function duplicateHarness(t) {
    const h = createHarness(t);
    const world = new WorldInteractions(h.grid, h.windowManager);
    h.modulesById.set('core.scene', { scene: new THREE.Scene() });
    const api = h.modulesById.get('core.entities').api;
    api.get = id => h.state.entities.find(entity => entity.id === id);
    api.spawn = (type, data) => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        mesh.position.copy(data.position);
        mesh.scale.copy(data.scale);
        mesh.rotation.set(data.rotation.x, data.rotation.y, data.rotation.z);
        const entity = { type, data, id: data.id, mesh, position: mesh.position, scale: mesh.scale, rotation: mesh.rotation };
        h.state.entities.push(entity);
        h.state.activeIds.add(entity.id);
        return entity;
    };
    const cube = (x, z, width = 1) => api.spawn('core:cube', {
        id: crypto.randomUUID(), position: { x, y: 0, z }, rotation: { x: 0, y: 0, z: 0 },
        scale: { x: width, y: 1, z: 1 }
    });
    const batches = [];
    world._pushSpawnUndo = (label, copies) => batches.push(copies);
    return { ...h, world, cube, batches };
}

test('Clone clears a wide source and previous copies, while explicit placement allows overlap', async t => {
    const { world, cube, batches } = duplicateHarness(t);
    const table = cube(0, 0, 2.6);
    await world._clone(table);
    await world._clone(table);
    const first = batches[0][0], second = batches[1][0];
    assert.ok(first.position.x > 2.6);
    assert.ok(second.position.x - first.position.x > 2.6);
    assert.equal(second.position.z, 0);
    const [manual] = await world._duplicateEntities([table], { x: 0, y: 0, z: 0 });
    assert.deepEqual(manual.position, table.position);
});

test('Clone uses rotated world bounds and skips hidden, inactive and supporting objects', async t => {
    const { world, cube, batches, state } = duplicateHarness(t);
    const seat = cube(0, 0, 3);
    seat.rotation.y = Math.PI / 2;
    cube(1.5, 0).mesh.visible = false;
    state.activeIds.delete(cube(1.5, 0).id);
    cube(0, 0, 100).position.y = -1;
    cube(1.5, 3);
    await world._clone(seat);
    assert.equal(batches[0][0].position.x, 1.5);
    cube(1.5, 0);
    await world._clone(seat);
    assert.ok(batches[1][0].position.x > 2.5);
});

function splatFile(cube, x) {
    const file = cube(x, 0);
    file.type = 'core:file';
    const root = new THREE.Group();
    root.position.copy(file.position);
    root.scale.setScalar(2);
    file.mesh = root;
    file.scale = root.scale;
    const proxy = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20));
    proxy.material.visible = false;
    const splat = new THREE.Object3D();
    splat.userData.gridGaussianSplat = { format: 'spz', splatCount: 100 };
    const local = new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    splat.getBoundingBox = centersOnly => {
        assert.equal(centersOnly, false);
        return local;
    };
    const hidden = new THREE.Group();
    hidden.visible = false;
    const other = new THREE.Object3D();
    other.userData.gridGaussianSplat = { format: 'spz' };
    other.getBoundingBox = () => assert.fail('hidden splat should not be measured');
    hidden.add(other);
    root.add(proxy, splat, hidden);
    return { file, splat, local };
}

test('Clone and Ctrl+D use visible splat extents and refresh the world transform', async t => {
    const { world, cube, batches } = duplicateHarness(t);
    const { file, splat, local } = splatFile(cube, 10);
    await world._clone(file);
    assert.ok(Math.abs(batches[0][0].position.x - 14.1) < 1e-6);
    splat.getBoundingBox = () => assert.fail('rescaling must reuse local splat bounds');
    file.scale.setScalar(3);
    world._onCameraSelectionClick({ entityId: file.id });
    await world._duplicateSelection();
    assert.ok(Math.abs(batches[1][0].position.z - 6.1) < 1e-6);
    assert.deepEqual(local.min.toArray(), [-1, -1, -1]);
});

test('Clone clears a nearby splat even when its renderer has dummy geometry', async t => {
    const { world, cube, batches } = duplicateHarness(t);
    const { splat } = splatFile(cube, 3);
    splat.geometry = new THREE.BoxGeometry(0.1, 0.1, 0.1);
    await world._clone(cube(0, 0));
    assert.ok(Math.abs(batches[0][0].position.x - 5.6) < 1e-6);
});

test('Clone ignores file labels, hidden subtrees and invisible pick geometry on a tabletop', async t => {
    const { world, cube, batches } = duplicateHarness(t);
    cube(0, 0, 30).position.y = -1;
    const file = cube(0, 0);
    file.type = 'core:file';
    const tag = new THREE.Sprite();
    tag.position.y = -1;
    file.nameTag = { sprite: tag };
    file.mesh.add(tag);
    await world._clone(file);
    assert.equal(batches[0][0].position.x, 1.5);

    tag.visible = false;
    const hidden = new THREE.Group();
    hidden.visible = false;
    hidden.add(new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20)));
    const proxy = new THREE.Mesh(new THREE.BoxGeometry(15, 15, 15));
    proxy.material.visible = false;
    file.mesh.add(hidden, proxy);
    world._onCameraSelectionClick({ entityId: file.id });
    await world._duplicateSelection();
    assert.ok(Math.abs(batches[1][0].position.z - 1.1) < 1e-6);
});

test('automatic copies stay on the support during the low point of a hover animation', async t => {
    const { world, cube, batches } = duplicateHarness(t);
    cube(0, 0, 30).position.y = -1;
    const folder = cube(0, 0);
    folder.type = 'core:directory';
    folder.position = folder.position.clone();
    folder._ambientBob = -0.05;
    folder.mesh.position.y += folder._ambientBob;
    await world._clone(folder);
    assert.deepEqual(batches[0][0].position.toArray(), [1.5, 0, 0]);
});

test('auto-placement translates an attachment in world space exactly once with or without its parent', async t => {
    const { world, cube, batches, modulesById } = duplicateHarness(t);
    const api = modulesById.get('core.entities').api;
    const parent = cube(10, 0);
    parent.rotation.y = Math.PI / 2;
    parent.scale.setScalar(2);
    const child = cube(99, 0);
    child.data.components = [{
        id: 'attachment', type: 'parent-attachment',
        properties: { parentObjectId: parent.id, localZ: 2 }
    }];
    // Attachment rendering moves the mesh independently of the authored fallback.
    child.position = child.position.clone();
    const resolved = entity => new THREE.Vector3().setFromMatrixPosition(
        resolveAttachmentWorldMatrix(entity, api).matrix);
    child.mesh.position.copy(resolved(child));
    child.mesh.scale.setScalar(2);
    const before = resolved(child);
    await world._clone(child);
    const copy = batches[0][0];
    assert.ok(resolved(copy).x > before.x + 2);
    assert.ok(resolved(copy).distanceTo(copy.position) < 1e-6);
    assert.equal(copy.data.components[0].properties.parentObjectId, parent.id);
    assert.equal(child.data.components[0].properties.localZ, 2);

    for (const entity of [child, parent]) world._onCameraSelectionClick({ entityId: entity.id, shift: true });
    await world._duplicateSelection();
    const [newChild, newParent] = batches[1];
    const delta = newParent.position.clone().sub(parent.position);
    assert.deepEqual(newChild.data.components[0].properties, { parentObjectId: newParent.id, localZ: 2 });
    assert.ok(resolved(newChild).distanceTo(before.add(delta)) < 1e-6);
    assert.ok(resolved(newChild).distanceTo(newChild.position) < 1e-6);
});

test('Clone All and Ctrl+D advance the selection as a unit and record one undo batch each', async t => {
    const { world, cube, batches, contextMenus } = duplicateHarness(t);
    const seats = [cube(-1, 0), cube(1, 0)];
    for (const seat of seats) world._onCameraSelectionClick({ entityId: seat.id, shift: true });
    cube(0.1, 1.1); // Blocks the first otherwise clear diagonal step.
    let previous = seats;
    for (const command of ['Clone All', 'Clone All', 'Ctrl+D']) {
        if (command === 'Ctrl+D') await world._duplicateSelection();
        else {
            world._showSelectionMenu(previous[0], 20, 20);
            await contextMenus.at(-1).items.find(item => item.label === command).action();
        }
        const copies = batches.at(-1);
        assert.deepEqual([...world.selection.keys()], copies.map(copy => copy.id));
        assert.equal(copies.length, 2);
        assert.ok(Math.abs(copies[1].position.x - copies[0].position.x - 2) < 1e-6);
        assert.equal(copies[0].position.z, copies[1].position.z);
        assert.ok(copies[0].position.z - previous[0].position.z > 1);
        previous = copies;
    }
    assert.equal(batches.length, 3);
    assert.ok(batches[0][0].position.z > 2.1);
    assert.deepEqual(seats.map(s => s.position.z), [0, 0]);
});

test('batch duplication remaps copied attachments to the copied parent', async (t) => {
    const harness = createHarness(t);
    const makeObject = (id, name, components = []) => ({
        id,
        type: 'core:cube',
        data: { name, components },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    });
    const parent = makeObject('parent-original', 'Parent');
    const child = makeObject('child-original', 'Child', [{
        id: 'attachment-original',
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: { parentObjectId: parent.id }
    }, {
        id: 'portal-original',
        type: 'portal-spawn',
        version: 1,
        enabled: true,
        properties: { targetMode: 'object', targetObjectId: parent.id }
    }]);
    const live = new Map([[parent.id, parent], [child.id, child]]);
    const spawnInputs = [];
    const commits = [];
    const reconciled = [];
    harness.modulesById.set('core.entities', {
        api: {
            getAll: () => [...live.values()],
            get: (id) => live.get(id) || null,
            async spawn(type, data) {
                spawnInputs.push(structuredClone(data));
                // Simulate an entity:spawn hook replacing both planned IDs.
                const id = data.name === 'Parent' ? 'parent-copy' : 'child-copy';
                data.id = id;
                const copy = makeObject(id, data.name, data.components || []);
                copy.type = type;
                copy.data = data;
                copy.position.set(data.position.x, data.position.y, data.position.z);
                live.set(id, copy);
                return copy;
            }
        }
    });
    harness.modulesById.set('core.spaces', {
        api: {
            getActiveEntityIds: () => new Set(live.keys()),
            commitEntityTransform: (id) => commits.push(id)
        }
    });
    harness.modulesById.set('core.components', {
        api: {
            cloneComponents: (components) => structuredClone(components),
            reconcileObject: (object) => reconciled.push(object.id)
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const copiedSources = [];
    const copies = await interactions._duplicateEntities(
        [child, parent],
        { x: 1, y: 0, z: 1 },
        { onCopy: (sourceId, copy) => copiedSources.push([sourceId, copy.id]) }
    );

    assert.deepEqual(copies.map((copy) => copy.id), ['child-copy', 'parent-copy']);
    assert.deepEqual(copiedSources, [
        ['child-original', 'child-copy'],
        ['parent-original', 'parent-copy']
    ], 'Alt-drag can trace carried copies back to their stationary sources');
    const copiedAttachment = copies[0].data.components[0];
    assert.equal(copiedAttachment.properties.parentObjectId, 'parent-copy');
    assert.equal(copies[0].data.components[1].properties.targetObjectId, 'parent-copy',
        'direct Portal object destinations follow the duplicated target too');
    assert.equal(child.data.components[0].properties.parentObjectId, 'parent-original',
        'the source hierarchy remains untouched');
    assert.notEqual(spawnInputs[0].components[0].properties.parentObjectId, 'parent-copy',
        'the post-spawn repair handles hooks that rewrite planned IDs');
    assert.deepEqual(reconciled, ['child-copy']);
    assert.deepEqual(commits, ['child-copy', 'parent-copy']);
});

test('duplicating one linked Prefab member copies the full graph with fresh provenance', async (t) => {
    const harness = createHarness(t);
    const makeObject = (id, name, data = {}) => ({
        id,
        type: 'core:cube',
        data: { name, components: [], ...data },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    });
    const rootKey = 'root::prefab::root';
    const childKey = 'mount::child::root';
    const root = makeObject('linked-root', 'Linked Root', {
        components: [{ id: 'root-component', type: 'audio-source', properties: {} }],
        prefabLink: {
            version: 1,
            instanceId: 'instance-original',
            rootObjectId: 'linked-root',
            nodeKey: rootKey
        },
        prefabInstance: {
            version: 1,
            instanceId: 'instance-original',
            rootObjectId: 'linked-root',
            definitionId: 'prefab',
            definitionRevision: 1,
            sourceRevisions: { prefab: 1, child: 1 },
            nodeMap: { [rootKey]: 'linked-root', [childKey]: 'linked-child' },
            componentMap: { [`${rootKey}:root-component`]: 'root-component' },
            overrides: [],
            structural: { removedNodeKeys: [], addedObjectIds: [] }
        }
    });
    const child = makeObject('linked-child', 'Linked Child', {
        components: [{
            id: 'child-attachment',
            type: 'parent-attachment',
            properties: { parentObjectId: root.id }
        }],
        prefabLink: {
            version: 1,
            instanceId: 'instance-original',
            rootObjectId: 'linked-root',
            nodeKey: childKey
        }
    });
    const live = new Map([[root.id, root], [child.id, child]]);
    harness.modulesById.set('core.entities', {
        api: {
            getAll: () => [...live.values()],
            get: (id) => live.get(id) || null,
            async spawn(type, data) {
                const copy = makeObject(data.id, data.name, data);
                copy.type = type;
                live.set(copy.id, copy);
                return copy;
            }
        }
    });
    harness.modulesById.set('core.spaces', {
        api: {
            getActiveEntityIds: () => new Set(live.keys()),
            commitEntityTransform() {}
        }
    });
    harness.modulesById.set('core.components', {
        api: {
            cloneComponents: (components) => components.map((component) => ({
                ...structuredClone(component),
                id: `copy-${component.id}`
            })),
            reconcileObject() {}
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const copies = await interactions._duplicateEntities([child], { x: 1, y: 0, z: 1 });
    assert.equal(copies.length, 2, 'selecting a child expands duplication to the linked root');
    const rootCopy = copies.find((copy) => copy.data.name === 'Linked Root');
    const childCopy = copies.find((copy) => copy.data.name === 'Linked Child');
    assert.ok(rootCopy && childCopy);
    assert.notEqual(rootCopy.data.prefabInstance.instanceId, 'instance-original');
    assert.equal(childCopy.data.prefabLink.instanceId, rootCopy.data.prefabInstance.instanceId);
    assert.equal(rootCopy.data.prefabInstance.rootObjectId, rootCopy.id);
    assert.equal(childCopy.data.prefabLink.rootObjectId, rootCopy.id);
    assert.equal(rootCopy.data.prefabInstance.nodeMap[rootKey], rootCopy.id);
    assert.equal(rootCopy.data.prefabInstance.nodeMap[childKey], childCopy.id);
    assert.equal(
        rootCopy.data.prefabInstance.componentMap[`${rootKey}:root-component`],
        'copy-root-component'
    );
    assert.equal(
        childCopy.data.components[0].properties.parentObjectId,
        rootCopy.id
    );
});

test('Prefab graph placement rolls back failed children and uses one undo entry', async () => {
    const live = new Map();
    const attached = [];
    const removed = [];
    const spawnOptions = [];
    let failSphere = true;
    const makeEntity = (type, data) => ({
        id: data.id,
        type,
        data,
        position: new THREE.Vector3(data.position.x, data.position.y, data.position.z),
        rotation: new THREE.Euler(
            data.rotation?.x || 0,
            data.rotation?.y || 0,
            data.rotation?.z || 0
        ),
        scale: new THREE.Vector3(
            data.scale?.x ?? 1,
            data.scale?.y ?? 1,
            data.scale?.z ?? 1
        )
    });
    const entities = {
        getTypes: () => ['core:cube', 'core:sphere'],
        get: (id) => live.get(id) || null,
        async spawn(type, data, options) {
            spawnOptions.push({ type, options: { ...options } });
            if (type === 'core:sphere' && failSphere) return null;
            const entity = makeEntity(type, structuredClone(data));
            if (options?.deferComponentRuntime) entity._deferComponentRuntime = true;
            live.set(entity.id, entity);
            return entity;
        },
        remove(id) {
            if (live.delete(id)) removed.push(id);
        }
    };
    const modules = new Map([
        ['core.entities', { api: entities }],
        ['core.components', { api: { attachObject: (entity) => attached.push(entity.id) } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const interactions = new WorldInteractions({
        modules: {
            get: (id) => modules.get(id) || null,
            emit() {}
        }
    });
    const records = [{
        type: 'core:cube',
        data: { id: 'prefab-root', position: { x: 1, y: 2, z: 3 }, components: [] }
    }, {
        type: 'core:sphere',
        data: { id: 'prefab-child', position: { x: 2, y: 2, z: 3 }, components: [] }
    }];

    await assert.rejects(
        interactions.spawnEntityGraphFromData(records, 'place prefab'),
        /Could not place Prefab atomically/
    );
    assert.deepEqual([...live.keys()], []);
    assert.deepEqual(removed, ['prefab-root']);
    assert.deepEqual(attached, []);
    assert.equal(interactions.history.undoStack.length, 0);
    assert.ok(spawnOptions.every(({ options }) =>
        options.deferComponentRuntime === true && typeof options.requiredId === 'string'));

    modules.set('core.permissions', { api: { can: () => false } });
    await assert.rejects(
        interactions.spawnEntityGraphFromData(records, 'place prefab'),
        /do not have permission/
    );
    assert.deepEqual([...live.keys()], []);
    modules.delete('core.permissions');

    failSphere = false;
    const spawned = await interactions.spawnEntityGraphFromData(records, 'place prefab');
    assert.deepEqual(spawned.map((entity) => entity.id), ['prefab-root', 'prefab-child']);
    assert.deepEqual(attached, ['prefab-root', 'prefab-child']);
    assert.equal(interactions.history.undoStack.length, 1);

    await interactions.history.undo();
    assert.deepEqual([...live.keys()], []);
    await interactions.history.redo();
    assert.deepEqual([...live.keys()], ['prefab-root', 'prefab-child']);
    assert.deepEqual(attached, [
        'prefab-root', 'prefab-child', 'prefab-root', 'prefab-child'
    ]);
});

test('GIF speed and image bezel properties persist standalone and in folders', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
    let bezelUpdates = 0;
    const commits = [];
    const gifEntity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'styled-gif',
        type: 'core:file',
        data: {
            name: 'animation.gif',
            mimeType: 'image/gif',
            animationSpeed: 1,
            showBezel: true
        },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group(),
        applyBezelVisibility() { bezelUpdates++; }
    });
    harness.modulesById.set('core.spaces', {
        api: {
            commitEntityTransform(entityId) {
                commits.push(entityId);
            }
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(gifEntity);
    const speedRow = pane.children.find((row) => row.children[0]?.textContent === 'GIF speed');
    const bezelRow = pane.children.find((row) => row.children[0]?.textContent === 'Bezel');
    assert.ok(speedRow);
    assert.ok(bezelRow);

    const speedSlider = speedRow.children[1];
    speedSlider.value = '200';
    speedSlider.dispatch('input');
    speedSlider.dispatch('change');
    assert.equal(gifEntity.data.animationSpeed, 2);
    assert.deepEqual(commits, [gifEntity.id]);

    const bezelBox = bezelRow.children[1];
    bezelBox.checked = false;
    bezelBox.dispatch('change');
    assert.equal(gifEntity.data.showBezel, false);
    assert.equal(bezelUpdates, 1);
    assert.deepEqual(commits, [gifEntity.id, gifEntity.id]);

    const childMeta = {
        cid: 'child-gif',
        name: 'animation.gif',
        animationSpeed: 2,
        showBezel: false
    };
    const parent = {
        id: 'folder',
        children: [childMeta],
        _commitRoot() {
            harness.modulesById.get('core.spaces').api.commitEntityTransform(this.id);
        }
    };
    gifEntity.data.parentDir = parent.id;
    gifEntity.data.childId = childMeta.cid;
    harness.modulesById.get('core.entities').api.get = (id) => id === parent.id ? parent : null;

    speedSlider.value = '100';
    speedSlider.dispatch('input');
    speedSlider.dispatch('change');
    bezelBox.checked = true;
    bezelBox.dispatch('change');
    assert.equal(Object.prototype.hasOwnProperty.call(childMeta, 'animationSpeed'), false);
    assert.equal(childMeta.showBezel, true);
    assert.deepEqual(commits.slice(-2), [parent.id, parent.id]);
});

test('runtime double-click policy bypasses stale file defaults', () => {
    const calls = [];
    const makeFile = (data, methods = {}) => ({
        id: data.name,
        type: 'core:file',
        data,
        // Simulate the pre-change instance method that survived core.files HMR.
        onInteract: () => calls.push(`stale:${data.name}`),
        ...methods
    });
    const media = makeFile({ name: 'song.mp3', mimeType: 'audio/mpeg' }, {
        togglePlayback: () => calls.push('play')
    });
    const generic = makeFile({ name: 'archive.zip', mimeType: 'application/zip' }, {
        open: () => calls.push('open')
    });
    const external = makeFile({
        name: 'explicit.zip',
        mimeType: 'application/zip',
        dblClickAction: 'external'
    }, { open: () => calls.push('external') });
    let current = media;
    const interactions = new WorldInteractions({
        modules: {
            get: () => ({ api: { get: () => current } }),
            emit: () => calls.push('viewer')
        }
    });

    interactions._onEntityDoubleClick({ entityId: media.id });
    current = generic;
    interactions._onEntityDoubleClick({ entityId: generic.id });
    current = external;
    interactions._onEntityDoubleClick({ entityId: external.id });

    assert.deepEqual(calls, ['external']);
});

test('stale file objects still receive type-appropriate double-click choices', () => {
    const media = {
        type: 'core:file',
        data: { name: 'clip.mp4', mimeType: 'video/mp4' }
    };
    const generic = {
        type: 'core:file',
        data: { name: 'archive.zip', mimeType: 'application/zip' }
    };

    assert.deepEqual(getFileDoubleClickActions(media), ['none', 'play', 'external']);
    assert.equal(getFileDoubleClickAction(media), 'none');
    assert.deepEqual(getFileDoubleClickActions(generic), ['none', 'external']);
    assert.equal(getFileDoubleClickAction(generic), 'none');
});

test('local storage files open through serializable managed viewer targets', (t) => {
    const harness = createHarness(t);
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions._buildFileViewerOptions = () => ({
        title: 'Local notes',
        content: harness.document.createElement('div'),
        width: 480,
        height: 520
    });
    const source = {
        localFile: {
            hash: 'A'.repeat(64),
            name: '  notes.txt  ',
            size: 12.8,
            mimeType: 'application/octet-stream',
            sourcePath: '/private/notes.txt'
        }
    };

    assert.deepEqual(normalizeFileViewerTarget(source), {
        localFile: {
            hash: 'a'.repeat(64),
            name: 'notes.txt',
            size: 12,
            mimeType: 'text/plain'
        }
    });
    interactions._openFileViewer(source);
    assert.deepEqual(harness.windowManager.created.params, {
        localFile: {
            hash: 'a'.repeat(64),
            name: 'notes.txt',
            size: 12,
            mimeType: 'text/plain'
        }
    });
    assert.equal('sourcePath' in harness.windowManager.created.params.localFile, false);

    // An explicit up-axis decides the model preview's asset-space correction,
    // so it has to survive normalization…
    assert.equal(normalizeFileViewerTarget({
        localFile: { hash: 'b'.repeat(64), name: 'part.stl', modelUpAxis: 'z-up' }
    }).localFile.modelUpAxis, 'z-up');
    // …while an absent or unrecognized one stays absent, which is what keeps a
    // legacy model on its saved world rotation instead of inventing 'auto'.
    assert.equal('modelUpAxis' in normalizeFileViewerTarget({
        localFile: { hash: 'b'.repeat(64), name: 'part.stl', modelUpAxis: 'sideways' }
    }).localFile, false);
});

test('Markdown rendering recognizes extensions and blocks active embedded content', () => {
    assert.equal(isMarkdownFile({ name: 'README.md', mimeType: 'text/plain' }), true);
    assert.equal(isMarkdownFile({ name: 'guide.bin', mimeType: 'text/markdown; charset=utf-8' }), true);
    assert.equal(isMarkdownFile({ name: 'notes.txt', mimeType: 'text/plain' }), false);

    const html = renderMarkdown(
        '# Heading\n\n**Strong** and [safe](https://example.com).' +
        '\n\n<script>alert("no")</script>\n\n[bad](javascript:alert(1))'
    );
    assert.match(html, /<h1>Heading<\/h1>/);
    assert.match(html, /<strong>Strong<\/strong>/);
    assert.match(html, /data-markdown-href="https:\/\/example\.com\/"/);
    assert.doesNotMatch(html, /<script>/);
    assert.doesNotMatch(html, /javascript:/);
    // A previewed file never navigates Grid's own window, and never reaches
    // Electron's default popup path, which would spawn an unmanaged window.
    assert.doesNotMatch(html, /\shref="/);
    assert.doesNotMatch(html, /target="_blank"/);
});

test('previewed Markdown loads no remote image until the reader asks for it', () => {
    const html = renderMarkdown(
        '![tracker](https://cdn.example.com/beacon.png)\n\n' +
        '![lan](http://192.168.1.1/status.png "Router")\n\n' +
        '![inline](data:image/png;base64,AAAA)\n\n' +
        '![relative](./diagram.png)'
    );
    // Nothing in the document may issue a request on render.
    assert.doesNotMatch(html, /<img[^>]+src="https?:/);
    assert.match(html, /data-markdown-image="https:\/\/cdn\.example\.com\/beacon\.png"/);
    assert.match(html, /data-markdown-image="http:\/\/192\.168\.1\.1\/status\.png"/);
    // Bytes Grid already holds still render immediately.
    assert.match(html, /<img src="data:image\/png;base64,AAAA" alt="inline">/);
    assert.match(html, /<span class="file-markdown-image-alt">relative<\/span>/);
});

test('hydrated Markdown routes link clicks out and loads a remote image on demand', () => {
    const document = new FakeDocument();
    const root = document.createElement('article');
    document.body.appendChild(root);

    const link = document.createElement('a');
    link.classList.add('file-markdown-link');
    link.setAttribute('data-markdown-href', 'https://example.com/docs');
    const placeholder = document.createElement('button');
    placeholder.classList.add('file-markdown-remote-image');
    placeholder.setAttribute('data-markdown-image', 'https://cdn.example.com/beacon.png');
    placeholder.setAttribute('data-markdown-alt', 'beacon');
    root.append(link, placeholder);

    const opened = [];
    hydrateMarkdownView(root, { openUrl: (url) => opened.push(url) });

    let defaultPrevented = false;
    link.dispatch('click', { preventDefault() { defaultPrevented = true; } });
    assert.deepEqual(opened, ['https://example.com/docs']);
    assert.equal(defaultPrevented, true);

    placeholder.dispatch('click');
    const image = root.querySelector('IMG');
    assert.ok(image);
    assert.equal(image.src, 'https://cdn.example.com/beacon.png');
    assert.equal(image.alt, 'beacon');
    assert.equal(root.children.includes(placeholder), false);
});

test('hashless generated module docs render Markdown from their in-memory file bytes', async (t) => {
    const source = '# ext.generated\n\nReadable **module** documentation.';
    const blob = new Blob([source], { type: 'text/markdown' });
    const file = {
        id: 'module-info-file',
        type: 'core:file',
        data: {
            name: 'info.md',
            size: blob.size,
            mimeType: 'text/markdown',
            state: 'local',
            transient: true,
            generated: true,
            moduleDoc: 'module-chip-1'
        }
    };
    const harness = createHarness(t, {
        entities: [file],
        activeIds: [file.id]
    });
    harness.modulesById.get('core.entities').api.get =
        (id) => id === file.id ? file : null;
    harness.modulesById.set('core.files', {
        api: {
            getFileBlob: (id) => id === file.id ? blob : null,
            getAuthoritativeFileSize: async () => blob.size,
            hasBlobFor: async () => {
                throw new Error('hashless generated docs must not query blob storage');
            },
            getBlobUrl: () => null
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    const options = interactions._buildFileViewerOptions({ entityId: file.id });
    assert.ok(options);
    assert.equal(options.title, 'info.md');
    harness.document.body.appendChild(options.content);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const rendered = options.content.querySelector('.file-markdown-viewer');
    assert.ok(rendered);
    assert.match(rendered.innerHTML, /<h1>ext\.generated<\/h1>/);
    assert.match(rendered.innerHTML, /Readable <strong>module<\/strong> documentation\./);
});

test('a vanished hashless module doc fails locally without requesting a peer transfer', async (t) => {
    const blob = new Blob(['temporary'], { type: 'text/plain' });
    const file = {
        id: 'vanished-module-doc',
        type: 'core:file',
        data: {
            name: 'api.md',
            size: blob.size,
            mimeType: 'text/plain',
            state: 'local',
            transient: true,
            generated: true,
            moduleDoc: 'module-chip-2'
        },
        requestTransfer() {
            throw new Error('hashless generated docs must not request peers');
        }
    };
    const harness = createHarness(t, {
        entities: [file],
        activeIds: [file.id]
    });
    harness.modulesById.get('core.entities').api.get =
        (id) => id === file.id ? file : null;
    let reads = 0;
    harness.modulesById.set('core.files', {
        api: {
            getFileBlob() {
                reads++;
                return reads === 1 ? blob : null;
            },
            hasBlobFor: async () => {
                throw new Error('hashless generated docs must not query blob storage');
            }
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    const options = interactions._buildFileViewerOptions({ entityId: file.id });
    assert.ok(options);
    harness.document.body.appendChild(options.content);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.match(
        options.content.querySelector('div')?.textContent || '',
        /generated file bytes are no longer available/
    );
});

test('model file viewers route local bytes through the interactive 3D preview', async (t) => {
    const model = {
        id: 'model-file',
        type: 'core:file',
        data: {
            name: 'preview.obj',
            mimeType: 'model/obj',
            hash: 'abc123'
        }
    };
    const harness = createHarness(t, { entities: [model], activeIds: [model.id] });
    harness.modulesById.get('core.entities').api.get = () => model;
    const blob = new Blob(['o Preview\nv 0 0 0\n'], { type: 'model/obj' });
    harness.modulesById.set('core.files', {
        api: { ensureBlob: async () => blob }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    let mounted = null;
    interactions._mountModelViewer = async (content, entity, receivedBlob) => {
        mounted = { content, entity, blob: receivedBlob };
    };

    const options = interactions._buildFileViewerOptions(model.id);
    harness.document.body.appendChild(options.content);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(options.width, 560);
    assert.equal(options.height, 560);
    assert.equal(mounted?.entity, model);
    assert.equal(mounted?.blob, blob);
});

test('local catalog models open in the managed 3D viewer without a world entity', async (t) => {
    const hash = 'c'.repeat(64);
    const blob = new Blob(['o Stored\nv 0 0 0\n'], { type: 'model/obj' });
    const harness = createHarness(t);
    harness.modulesById.set('core.files', {
        api: {
            ensureBlob: async (fileId, meta) => {
                assert.equal(fileId, null);
                assert.equal(meta.hash, hash);
                return blob;
            },
            hasBlobFor: async () => true,
            getAuthoritativeFileSize: async () => blob.size,
            getBlobUrl: () => `/api/storage/blob/${hash}`
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    let mounted = null;
    interactions._mountModelViewer = async (content, entity, receivedBlob) => {
        mounted = { content, entity, blob: receivedBlob };
    };

    const options = interactions._buildFileViewerOptions({
        localFile: {
            hash,
            name: 'stored.obj',
            size: blob.size,
            mimeType: 'model/obj'
        }
    });
    harness.document.body.appendChild(options.content);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(options.title, 'stored.obj');
    assert.equal(options.width, 560);
    assert.equal(mounted?.entity?.type, 'core:file');
    assert.equal(mounted?.entity?.data?.hash, hash);
    assert.equal(mounted?.blob, blob);
});

test('spawn refresh waits for spaces to record layer membership', async (t) => {
    const harness = createHarness(t);
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const spawned = makeEntity('spawned-1', 'core:cube', { name: 'New Cube' });
    harness.state.entities.push(spawned);
    // core.ui registers first in the real load order; core.spaces tracks the
    // entity later in the same event dispatch.
    harness.grid.modules.on('entity:spawned', () => {
        harness.state.activeIds.add(spawned.id);
    });
    harness.grid.modules.emit('entity:spawned', { entity: spawned });

    assert.equal(root.querySelectorAll('.objects-menu-row').length, 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['spawned-1']
    );
});

test('presence events refresh colocated user visibility after module load', async (t) => {
    const player = makeEntity('avatar-1', 'core:avatar', { name: 'Nearby', visible: false });
    const harness = createHarness(t, { entities: [player] });
    harness.menu._updatePreferences({ includePlayers: true });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    assert.equal(root.querySelectorAll('.objects-menu-row').length, 0);

    const presenceListeners = new Map();
    harness.modulesById.set('core.presence', {
        api: {
            on(event, listener) {
                if (!presenceListeners.has(event)) presenceListeners.set(event, new Set());
                presenceListeners.get(event).add(listener);
            },
            off(event, listener) {
                presenceListeners.get(event)?.delete(listener);
            }
        }
    });
    harness.grid.modules.emit('module:loaded', { id: 'core.presence' });

    player.mesh.visible = true;
    for (const listener of presenceListeners.get('status-change') || []) listener({});
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['avatar-1']
    );
});

test('live refresh preserves row-action and context-menu return focus', async (t) => {
    const entity = makeEntity('cube-1', 'core:cube', { name: 'Focusable Cube' });
    const harness = createHarness(t, { entities: [entity], activeIds: ['cube-1'] });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const oldAction = root.querySelector('.objects-menu-row-action');
    oldAction.focus();
    const ui = harness.modulesById.get('core.ui');
    ui.contextMenu = { returnFocus: oldAction };

    entity.data.name = 'Updated Cube';
    harness.grid.modules.emit('entity:changed', { id: entity.id, entity });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const newAction = root.querySelector('.objects-menu-row-action');
    assert.notEqual(newAction, oldAction);
    assert.equal(harness.document.activeElement, newAction);
    assert.equal(ui.contextMenu.returnFocus, newAction);
    assert.equal(newAction.isConnected, true);
});

test('a live refresh leaves the objects list where the user scrolled it', async (t) => {
    const entities = Array.from({ length: 12 }, (_, index) =>
        makeEntity(`cube-${index}`, 'core:cube', { name: `Cube ${index}` }));
    const harness = createHarness(t, {
        entities,
        activeIds: entities.map((entity) => entity.id)
    });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const list = root.querySelector('.objects-menu-list');

    // The user right-clicked the first row, then scrolled away from it.
    root.querySelector('.objects-menu-row-action').focus();
    list.scrollTop = 240;

    entities[0].data.name = 'Renamed Cube';
    harness.grid.modules.emit('entity:changed', { id: entities[0].id, entity: entities[0] });
    await new Promise((resolve) => setTimeout(resolve, 5));

    assert.equal(list.scrollTop, 240,
        'rebuilding the rows must not scroll the list back to the focused row');
    assert.equal(harness.document.activeElement?.getAttribute('aria-label'),
        'Actions for Renamed Cube',
        'focus still moves to the rebuilt control');
});

test('dismissing a context menu returns focus without scrolling the list back', (t) => {
    const harness = createHarness(t);
    const list = harness.document.createElement('div');
    const trigger = harness.document.createElement('button');
    list.appendChild(trigger);
    harness.document.body.appendChild(list);
    trigger.focus();

    const contextMenu = new ContextMenu(harness.grid);
    contextMenu.init();
    contextMenu.show(20, 30, [{ label: 'Rename', action() {} }]);
    // Opening the menu does not stop the user scrolling the list behind it.
    list.scrollTop = 180;

    contextMenu.hide();

    assert.equal(harness.document.activeElement, trigger);
    assert.equal(list.scrollTop, 180,
        'returning focus must not pull the list back to the row the menu came from');
    contextMenu.destroy();
});

test('active entity ids are returned as a defensive snapshot', () => {
    const manager = new SpaceManager({});
    manager.activeLayer = 2;
    manager.layerEntities.set(2, new Set(['one', 'two']));

    const result = manager.getActiveEntityIds();
    result.delete('one');

    assert.deepEqual([...manager.getActiveEntityIds()], ['one', 'two']);
});

test('shared context-menu actions are keyboard focusable and return focus', (t) => {
    const harness = createHarness(t);
    const trigger = harness.document.createElement('button');
    harness.document.body.appendChild(trigger);
    trigger.focus();

    const contextMenu = new ContextMenu(harness.grid);
    contextMenu.init();

    let activated = 0;
    contextMenu.show(20, 30, [
        { header: 'Sort by' },
        { label: 'Name', action: () => { activated++; } },
        { label: 'Disabled', disabled: true }
    ]);

    const items = contextMenu.container.querySelectorAll('.context-menu-item');
    assert.equal(contextMenu.container.getAttribute('role'), 'menu');
    assert.equal(items[0].getAttribute('role'), 'menuitem');
    assert.equal(items[0].tabIndex, 0);
    assert.equal(items[1].tabIndex, -1);
    assert.equal(harness.document.activeElement, items[0]);

    items[0].dispatch('keydown', { key: 'Enter' });
    assert.equal(activated, 1);
    assert.equal(contextMenu.visible, false);
    assert.equal(harness.document.activeElement, trigger);
    contextMenu.destroy();
});

test('showing a new context menu removes the previous nested submenu chain', (t) => {
    const harness = createHarness(t);
    const trigger = harness.document.createElement('button');
    harness.document.body.appendChild(trigger);
    trigger.focus();

    const contextMenu = new ContextMenu(harness.grid);
    contextMenu.init();
    contextMenu.show(20, 30, [{
        label: 'Edit',
        submenu: [{
            label: 'Transform',
            submenu: [{ label: 'Old action', action() {} }]
        }]
    }]);

    const edit = contextMenu.container.querySelector('.context-menu-item');
    edit.dispatch('keydown', { key: 'ArrowRight' });
    const transform = contextMenu.activeSubmenus[0].querySelector('.context-menu-item');
    transform.dispatch('keydown', { key: 'ArrowRight' });
    const previousSubmenus = [...contextMenu.activeSubmenus];
    assert.equal(previousSubmenus.length, 2);
    assert.equal(harness.document.body.querySelectorAll('.context-submenu').length, 2);

    contextMenu.show(40, 50, [{ label: 'Fresh action', action() {} }]);

    assert.equal(contextMenu.activeSubmenus.length, 0);
    assert.equal(harness.document.body.querySelectorAll('.context-submenu').length, 0);
    assert.equal(previousSubmenus.every((submenu) => !submenu.isConnected), true);
    assert.equal(
        contextMenu.container.querySelector('.context-menu-item-label').textContent,
        'Fresh action'
    );

    contextMenu.hide();
    assert.equal(harness.document.activeElement, trigger);
    contextMenu.destroy();
});

test('default hierarchy view preserves the prior objects-and-extensions listing', () => {
    assert.deepEqual(DEFAULT_OBJECTS_MENU_VIEW, {
        includeObjects: true,
        includeFiles: true,
        includePlayers: false,
        includeOtherEntities: true,
        includeBones: true,
        issuesOnly: false,
        showTags: true,
        showMediaActivity: true,
        highlightOnHover: true,
        sortBy: 'name',
        sortDirection: 'asc',
        librarySortBy: 'catalog',
        librarySortDirection: 'asc',
        libraryView: 'grid'
    });
});

// Built on Entity.prototype rather than as a bare object: appearance is applied
// through Entity.applyStoredAppearance, so a fixture without it would report a
// material that never follows the edit.
function makePropertyEditObject(id, data = {}) {
    return Object.assign(Object.create(Entity.prototype), {
        id,
        type: 'core:cube',
        data: { name: id, owner: 'local-user', color: 0x00ff00, ...data },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Mesh(
            new THREE.BoxGeometry(1, 1, 1),
            new THREE.MeshBasicMaterial({ color: 0x00ff00 })
        )
    });
}

function propertyRow(pane, label) {
    return pane.children.find((row) => row.children[0]?.textContent === label);
}

test('transform fields preview while they are edited and commit once', async (t) => {
    const object = makePropertyEditObject('preview-cube');
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => {
        commits.push(id);
        return true;
    };

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(object);
    const posX = propertyRow(pane, 'Position').children[1];

    // Stepping the value moves the object straight away rather than waiting
    // for the field to lose focus.
    for (const value of ['2', '3', '4']) {
        posX.value = value;
        posX.dispatch('input');
    }
    assert.equal(object.position.x, 4,
        'each keystroke previews instead of requiring a commit first');
    assert.equal(commits.length, 0, 'previewing does not persist');
    assert.equal(interactions.history.undoStack.length, 0);

    posX.dispatch('change');
    assert.equal(object.position.x, 4);
    assert.equal(commits.length, 1, 'the whole edit commits once');
    assert.equal(interactions.history.undoStack.length, 1,
        'a run of previews collapses into a single undo entry');

    await interactions.history.undo();
    assert.equal(object.position.x, 0);
    assert.equal(posX.value, '0');
    await interactions.history.redo();
    assert.equal(object.position.x, 4);
    assert.equal(posX.value, '4');
    assert.equal(commits.length, 3);
});

test('locking and Properties transforms share Control-Z history in edit order', async (t) => {
    let interactions;
    t.after(() => interactions?.destroy());
    const object = makePropertyEditObject('history-cube');
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.init();
    const pane = interactions._buildPropertiesPane(object);
    const rotationY = propertyRow(pane, 'Rotation °').children[2];
    rotationY.value = '90';
    rotationY.dispatch('change');
    interactions._setEntityMovementLocked(object, true);
    const scaleZ = propertyRow(pane, 'Scale').children[3];
    scaleZ.value = '2';
    scaleZ.dispatch('change');
    assert.equal(interactions.history.undoStack.length, 3);

    const chord = async (shiftKey = false) => {
        const event = harness.window.dispatch('keydown', {
            code: 'KeyZ', key: 'z', ctrlKey: true, shiftKey,
            target: harness.document.body
        });
        assert.equal(event.defaultPrevented, true);
        await Promise.resolve();
    };
    await chord();
    assert.equal(object.scale.z, 1);
    assert.equal(object.data.movementLocked, true);
    await chord();
    assert.equal(Object.hasOwn(object.data, 'movementLocked'), false);
    assert.equal(object.rotation.y, Math.PI / 2);
    await chord();
    assert.equal(object.rotation.y, 0);
    await chord(true);
    assert.equal(object.rotation.y, Math.PI / 2);
    await chord(true);
    assert.equal(object.data.movementLocked, true);
    await chord(true);
    assert.equal(object.scale.z, 2);
});

test('movement lock history restores the live object by ID and persists the implicit default', async (t) => {
    const original = makePropertyEditObject('respawned-lock');
    const harness = createHarness(t, { entities: [original], activeIds: [original.id] });
    let live = original;
    harness.modulesById.get('core.entities').api.get = (id) => id === live.id ? live : null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id, options) => {
        commits.push({ id, options });
    };
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions._setEntityMovementLocked(original, true);
    interactions._setEntityMovementLocked(original, true);
    assert.equal(interactions.history.undoStack.length, 1, 'setting the same lock is a no-op');
    live = makePropertyEditObject(original.id, { movementLocked: true });

    await interactions.history.undo();
    assert.equal(Object.hasOwn(live.data, 'movementLocked'), false);
    assert.equal(original.data.movementLocked, true, 'history does not mutate a stale instance');
    assert.deepEqual(commits.at(-1), {
        id: live.id, options: { propertyOverrides: { movementLocked: false } }
    });
    await interactions.history.redo();
    assert.equal(live.data.movementLocked, true);

    interactions._canLocally = () => false;
    assert.equal(interactions._setEntityMovementLocked(live, false), false);
    assert.equal(live.data.movementLocked, true);
    assert.equal(interactions.history.undoStack.length, 1);
    assert.equal(commits.length, 3, 'denied and unchanged locks do not persist');
});

test('open Properties transform fields follow live drag and free-transform previews', (t) => {
    const object = makePropertyEditObject('live-transform-cube');
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(object);
    const fields = (label) => propertyRow(pane, label).children.slice(1);
    const position = fields('Position');
    const rotation = fields('Rotation °');
    const scale = fields('Scale');

    interactions.freeTransform = { entity: object };
    object.position.set(1.25, -2.5, 3.75);
    object.rotation.set(Math.PI / 2, -Math.PI / 2, Math.PI * 2);
    object.scale.set(1.5, 0.75, 2.25);
    interactions.onUpdate();

    assert.deepEqual(position.map((input) => input.value), ['1.25', '-2.5', '3.75']);
    assert.deepEqual(rotation.map((input) => input.value), ['90', '270', '0']);
    assert.deepEqual(scale.map((input) => input.value), ['1.5', '0.75', '2.25']);

    interactions.freeTransform = null;
    interactions.dragState = { active: true, members: [{ entity: object }] };
    interactions._updateDragPosition = () => {
        object.position.set(4, 5, 6);
        object.rotation.set(Math.PI, Math.PI / 4, -Math.PI / 4);
    };
    interactions.onUpdate();

    assert.deepEqual(position.map((input) => input.value), ['4', '5', '6']);
    assert.deepEqual(rotation.map((input) => input.value), ['180', '45', '315']);

    // A live preview must not overwrite an incomplete value in the field the
    // user is editing; sibling axes should keep following the world.
    interactions._updateDragPosition = () => {};
    position[0].focus();
    position[0].value = '';
    object.position.set(7, 8, 9);
    interactions.onUpdate();
    assert.equal(position[0].value, '');
    assert.deepEqual(position.slice(1).map((input) => input.value), ['8', '9']);

    pane._disposePropertyEdits();
    assert.equal(interactions._propertyTransformSyncs.has(object.id), false,
        'closing or switching the pane releases its live transform subscription');
});

test('appearance edits collapse into one undo entry and restore the effective colour', async (t) => {
    const object = makePropertyEditObject('appearance-cube');
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id, options) => {
        commits.push({ id, options });
        return true;
    };

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(object);
    const [, , alpha] = propertyRow(pane, 'Color').children;

    for (const value of ['80', '60', '40']) {
        alpha.value = value;
        alpha.dispatch('input');
    }
    assert.equal(object.data.opacity, 0.4, 'each step previews on the object');
    assert.equal(interactions.history.undoStack.length, 0, 'previewing records nothing');

    alpha.dispatch('change');
    assert.equal(interactions.history.undoStack.length, 1,
        'a whole alpha drag is one undo entry');
    assert.equal(interactions.history.undoStack.at(-1).label, 'object color');

    // The object never authored an opacity, so the entry restores the value
    // that was on screen — read off the material — rather than an absent key
    // the space patch has no way to express.
    await interactions.history.undo();
    assert.equal(object.data.opacity, 1);
    assert.equal(object.data.color, 0x00ff00);
    assert.equal(object.mesh.material.opacity, 1, 'the material follows the restore');

    await interactions.history.redo();
    assert.equal(object.data.opacity, 0.4);
    assert.equal(object.mesh.material.opacity, 0.4);
});

test('a pane disposed mid-drag persists the preview it was holding', (t) => {
    const object = makePropertyEditObject('disposed-cube');
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => {
        commits.push(id);
        return true;
    };

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(object);
    const [, , alpha] = propertyRow(pane, 'Color').children;

    alpha.value = '30';
    alpha.dispatch('input');
    // Alpha round-trips through the 8-bit byte the serialized colour stores.
    const previewed = Math.round(0.3 * 255) / 255;
    assert.equal(object.data.opacity, previewed, 'the preview is live on the object');
    assert.equal(commits.length, 0, 'but not yet persisted');

    // A window refreshed, switched, closed, or unloaded mid-drag fires neither
    // change nor blur. Settling the preview has to persist it, or the value is
    // edited and undoable but never reaches the layer.
    pane._disposePropertyEdits();
    assert.equal(commits.length, 1, 'disposal commits the open preview');
    assert.equal(object.data.opacity, previewed);
    assert.equal(interactions.history.undoStack.length, 1,
        'and still records it as one entry');
});

test('appearance restores alpha carried in a string colour and releases transparency', async (t) => {
    // An eight-digit colour carries its own alpha, with no separate
    // data.opacity. Undoing back past the first edit has to return the object
    // to that translucency rather than forcing it opaque.
    const object = makePropertyEditObject('translucent-cube', { color: '#3366ff80' });
    delete object.data.opacity;
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    harness.modulesById.get('core.spaces').api.commitEntityTransform = () => true;

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(object);
    const [, , alpha] = propertyRow(pane, 'Color').children;

    alpha.value = '100';
    alpha.dispatch('input');
    alpha.dispatch('change');
    assert.equal(object.mesh.material.opacity, 1);
    assert.equal(object.mesh.material.transparent, false,
        'returning to fully opaque releases transparency rather than stranding it');

    await interactions.history.undo();
    assert.equal(object.mesh.material.opacity, 0x80 / 255,
        'undo returns the object to the alpha its colour string carried');
    assert.equal(object.mesh.material.transparent, true);
    assert.equal(object.data.opacity, 0x80 / 255,
        'recorded as the effective value, since a space patch cannot express an absent key');
});

test('motion and media toggles are undoable, and undo drops a key the object never had', async (t) => {
    const object = makePropertyEditObject('motion-cube');
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id, options) => {
        commits.push({ id, options });
        return true;
    };

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(object);
    const bobBox = propertyRow(pane, 'Bobbing').children[1];

    assert.equal(Object.hasOwn(object.data, 'bob'), false);
    bobBox.checked = true;
    bobBox.dispatch('change');
    assert.equal(object.data.bob, true);
    assert.equal(interactions.history.undoStack.length, 1);
    assert.equal(interactions.history.undoStack.at(-1).label, 'bobbing');

    await interactions.history.undo();
    assert.equal(Object.hasOwn(object.data, 'bob'), false,
        'undo restores the object to never having authored the key');
    assert.deepEqual(commits.at(-1).options?.propertyOverrides, { bob: false },
        'and states the default so the persisted value does not outlive the undo');

    await interactions.history.redo();
    assert.equal(object.data.bob, true);

    // A toggle that lands back on the value it started at is not an edit.
    const entriesBefore = interactions.history.undoStack.length;
    bobBox.checked = true;
    bobBox.dispatch('change');
    assert.equal(interactions.history.undoStack.length, entriesBefore,
        'a change that alters nothing adds no history');
});

// A child whose parent actually resolves, so editing it really does suspend
// the attachment — a broken parent is deliberately left directly editable.
function makeAttachedPair(t, childId) {
    const parent = makePropertyEditObject(`${childId}-parent`);
    const child = makePropertyEditObject(childId, {
        components: [{
            id: `attachment-${childId}`,
            type: 'parent-attachment',
            enabled: true,
            properties: { parentObjectId: `${childId}-parent`, localX: 1 }
        }]
    });
    const harness = createHarness(t, {
        entities: [parent, child],
        activeIds: [parent.id, child.id]
    });
    const byId = new Map([[parent.id, parent], [child.id, child]]);
    harness.modulesById.get('core.entities').api.get = (id) => byId.get(id) || null;
    harness.modulesById.get('core.spaces').api.getActiveEntityIds = () => new Set(byId.keys());
    return { parent, child, harness };
}

test('releasing an attached transform keeps Properties on the visible world pose', (t) => {
    const { child, harness } = makeAttachedPair(t, 'released-transform-cube');
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(child);
    const posX = propertyRow(pane, 'Position').children[1];
    assert.equal(posX.value, 1, 'the attached child starts at its resolved world position');

    interactions._beginTransformEdit([child]);
    interactions._releaseTransformEdit(child);

    assert.equal(child.position.x, 0, 'the authored fallback remains attachment-local');
    assert.equal(posX.value, '1',
        'the inspector resyncs after suspension clears and shows the visible world position');
});

test('a transform field that loses focus without changing releases its edit', (t) => {
    const { child, harness } = makeAttachedPair(t, 'reverted-cube');

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(child);
    const posX = propertyRow(pane, 'Position').children[1];

    posX.value = '5';
    posX.dispatch('input');
    assert.equal(child._suspendParentAttachment, true,
        'previewing a parented object suspends its attachment');
    posX.value = String(child.position.x);
    posX.dispatch('input');
    // No change event: the value ended where it started.
    posX.dispatch('blur');
    assert.equal(child._suspendParentAttachment, undefined,
        'blur releases the attachment suspend the first preview opened');
    assert.equal(child._parentAttachmentTransformEdit, undefined);
});

test('disposing the pane settles a preview the removed field never blurred', (t) => {
    // Removing a focused input emits no blur or change, so a Properties
    // refresh, tab switch, window close or core.ui reload has to settle the
    // edit itself — otherwise the attachment suspend it holds is stranded.
    const { child, harness } = makeAttachedPair(t, 'disposed-edit-cube');
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => {
        commits.push(id);
        return true;
    };

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const options = interactions._buildPropertiesOptions(
        child.id,
        'Properties',
        { entityId: child.id, tab: 'Properties' }
    );
    const pane = options.content.querySelector('.entity-properties-display-label').parentNode.parentNode;
    const posX = propertyRow(pane, 'Position').children[1];

    posX.value = '6';
    posX.dispatch('input');
    assert.equal(child.position.x, 6, 'the edit is previewed and still open');
    assert.equal(child._suspendParentAttachment, true);
    assert.equal(commits.length, 0);

    // The window closes with the field still focused and never blurred.
    options.onDispose();
    assert.equal(child._suspendParentAttachment, undefined,
        'disposal releases the attachment suspend the preview opened');
    assert.equal(child._parentAttachmentTransformEdit, undefined);
    // Settling a parented object folds the edited world pose back into the
    // attachment's local transform and restores its authored position.
    assert.equal(
        child.data.components[0].properties.localX, 6,
        'the previewed value is kept, not reverted'
    );
    assert.ok(commits.length >= 1, 'the stranded edit is persisted');
    assert.equal(interactions.history.undoStack.length, 1,
        'and is undoable rather than being lost from history');
    const committedCount = commits.length;

    // A second disposal must not re-settle an already-settled edit.
    options.onDispose();
    assert.equal(commits.length, committedCount);
    assert.equal(interactions.history.undoStack.length, 1);
});

test('the colour swatch previews a native pick that fires no input event', (t) => {
    const object = makePropertyEditObject('colour-cube');
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;

    // The colour poll runs on animation frames; drive them by hand.
    const frames = new Map();
    let nextFrame = 1;
    const previousRaf = globalThis.requestAnimationFrame;
    const previousCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (fn) => {
        const id = nextFrame++;
        frames.set(id, fn);
        return id;
    };
    globalThis.cancelAnimationFrame = (id) => frames.delete(id);
    const runFrame = () => {
        const pending = [...frames.entries()];
        frames.clear();
        for (const [, fn] of pending) fn();
    };
    t.after(() => {
        globalThis.requestAnimationFrame = previousRaf;
        globalThis.cancelAnimationFrame = previousCancel;
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(object);
    harness.document.body.appendChild(pane);
    const swatch = propertyRow(pane, 'Color').children[1];
    const materialHex = () => object.mesh.material.color.getHexString();
    assert.equal(materialHex(), '00ff00');

    swatch.dispatch('focus');
    // The OS colour panel writes the value without dispatching `input`.
    swatch.value = '#ff0000';
    runFrame();
    assert.equal(materialHex(), 'ff0000',
        'the pick previews while the picker is still open');
    assert.equal(object.data.color, 0xff0000);

    swatch.dispatch('blur');
    swatch.value = '#0000ff';
    runFrame();
    assert.equal(materialHex(), 'ff0000',
        'the poll stops once the swatch is no longer active');

    // A detached pane must not keep an animation-frame loop alive.
    swatch.dispatch('focus');
    pane.remove();
    runFrame();
    assert.equal(frames.size, 0, 'the poll self-terminates when the pane goes away');
});

test('object Properties edits, clears, and undoes custom display labels', async (t) => {
    const object = {
        id: 'labelled-cube',
        type: 'core:cube',
        data: { name: 'Cube 14', owner: 'local-user' },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    };
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === object.id ? object : null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id, options) => {
        commits.push({ id, options });
        return true;
    };

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(object);
    const input = pane.querySelector('.entity-properties-display-label');
    assert.ok(input);
    assert.equal(input.value, '');

    input.value = '  Main Door  ';
    input.dispatch('change');
    assert.equal(object.data.displayLabel, 'Main Door');
    assert.equal(interactions._propertiesWindowTitle(object), 'Properties — Main Door');
    assert.deepEqual(commits.at(-1), {
        id: object.id,
        options: { propertyOverrides: { displayLabel: 'Main Door' } }
    });
    assert.equal(interactions.history.undoStack.at(-1).label, 'label object');

    await interactions.history.undo();
    assert.equal(Object.prototype.hasOwnProperty.call(object.data, 'displayLabel'), false);
    assert.equal(commits.at(-1).options.propertyOverrides.displayLabel, '');
    await interactions.history.redo();
    assert.equal(object.data.displayLabel, 'Main Door');

    input.value = '';
    input.dispatch('change');
    assert.equal(Object.prototype.hasOwnProperty.call(object.data, 'displayLabel'), false);

    harness.modulesById.set('core.permissions', { api: { can: () => false } });
    const readOnly = interactions._buildPropertiesPane(object)
        .querySelector('.entity-properties-display-label');
    assert.equal(readOnly.disabled, true);
    readOnly.value = 'Forbidden';
    readOnly.dispatch('change');
    assert.equal(Object.prototype.hasOwnProperty.call(object.data, 'displayLabel'), false,
        'the mutation path rechecks permissions even if a disabled input is dispatched');
});

test('committing a label updates every open Properties window without rebuilding it', async (t) => {
    const object = {
        id: 'labelled-cube', type: 'core:cube', data: { name: 'Cube 14', owner: 'local-user' },
        position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    };
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    harness.modulesById.get('core.spaces').api.commitEntityTransform = () => true;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const open = () => {
        const params = { entityId: object.id, tab: 'Properties' };
        const win = harness.windowManager.create({
            ...interactions._buildPropertiesOptions(object.id, 'Properties', params),
            kind: 'entity-properties', params
        });
        win.body = win.content;
        return win;
    };
    const [first, second] = [open(), open()];
    const find = (win, name) => win.content.querySelector(`.entity-properties-${name}`);
    // The control being clicked when the label field loses focus must survive.
    const clicked = find(first, 'transform-input');
    const input = find(first, 'display-label');

    input.value = ' Main Door ';
    input.dispatch('change');
    assert.equal(find(first, 'transform-input'), clicked, 'the pane is not rebuilt mid-click');
    assert.equal(input.value, 'Main Door');
    assert.equal(find(second, 'display-label').value, 'Main Door');
    assert.equal(find(second, 'visibility-toggle').getAttribute('aria-label'), 'Hide Main Door');
    assert.equal(find(second, 'movement-lock-toggle').getAttribute('aria-label'), 'Lock movement for Main Door');

    await interactions.history.undo();
    assert.equal(input.value, '');
    assert.equal(find(second, 'display-label').value, '');
});

test('transient folder-child labels update durable metadata and undo cleanly', async (t) => {
    const childMeta = { cid: 'child-file', name: 'door.glb' };
    let rootCommits = 0;
    const parent = {
        id: 'folder',
        children: [childMeta],
        _commitRoot() { rootCommits++; }
    };
    const child = {
        id: 'expanded-child',
        type: 'core:file',
        data: {
            name: childMeta.name,
            parentDir: parent.id,
            childId: childMeta.cid
        }
    };
    const harness = createHarness(t, {
        entities: [parent, child],
        activeIds: [parent.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === parent.id ? parent : id === child.id ? child : null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    assert.equal(interactions._setEntityDisplayLabel(child, 'Entry Door'), true);
    assert.equal(child.data.displayLabel, 'Entry Door');
    assert.equal(childMeta.displayLabel, 'Entry Door');
    assert.equal(rootCommits, 1);

    await interactions.history.undo();
    assert.equal(Object.prototype.hasOwnProperty.call(child.data, 'displayLabel'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(childMeta, 'displayLabel'), false);
    assert.equal(rootCommits, 2);
});

test('object Properties previews color alpha and commits once per completed gesture', (t) => {
    const harness = createHarness(t);
    const material = new THREE.MeshBasicMaterial({
        color: 0x336699,
        transparent: false,
        opacity: 0.75
    });
    const entity = Object.assign(Object.create(Entity.prototype), {
        id: 'alpha-cube',
        type: 'core:cube',
        data: { color: 0x336699, opacity: 0.25 },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material)
    });
    let commits = 0;
    harness.modulesById.set('core.spaces', {
        api: { commitEntityTransform() { commits++; } }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(entity);
    const row = pane.children.find((candidate) =>
        candidate.children[0]?.textContent === 'Color');
    assert.ok(row);
    const [, picker, alpha, alphaNumber] = row.children;
    assert.equal(picker.type, 'color');
    assert.equal(picker.value, '#336699');
    assert.equal(picker.getAttribute('aria-label'), 'Object color');
    assert.equal(alpha.type, 'range');
    assert.equal(alpha.value, '25');
    assert.equal(alphaNumber.value, '25');
    assert.equal(alpha.getAttribute('aria-label'), 'Object color alpha percent');

    alpha.value = '40';
    alpha.dispatch('input');
    assert.equal(commits, 0, 'range input is a live preview only');
    assert.equal(entity.data.color, 0x336699, 'legacy numeric RGB shape is preserved');
    assert.equal(entity.data.opacity, 0.4);
    assert.equal(material.opacity, 0.4);
    assert.equal(material.transparent, true);
    alpha.dispatch('change');
    assert.equal(commits, 1);

    picker.value = '#ff0000';
    picker.dispatch('input');
    assert.equal(commits, 1, 'native color input does not persist per preview tick');
    assert.equal(entity.data.color, 0xff0000);
    picker.dispatch('change');
    assert.equal(commits, 2);

    alphaNumber.value = '33';
    alphaNumber.dispatch('change');
    assert.equal(commits, 3);
    assert.equal(entity.data.opacity, 84 / 255);
    assert.equal(material.opacity, 84 / 255);
});

test('object color alpha persists through transient folder metadata', (t) => {
    const childMeta = { cid: 'child-cube', name: 'cube' };
    let rootCommits = 0;
    const parent = {
        id: 'parent-folder',
        children: [childMeta],
        _commitRoot() { rootCommits++; }
    };
    const material = new THREE.MeshBasicMaterial({ color: 0x336699 });
    const child = {
        id: 'child-view',
        type: 'core:cube',
        data: {
            color: 0x336699,
            parentDir: parent.id,
            childId: childMeta.cid
        },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material)
    };
    const harness = createHarness(t, {
        entities: [parent, child],
        activeIds: [parent.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        id === parent.id ? parent : id === child.id ? child : null;

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(child);
    const row = pane.children.find((candidate) =>
        candidate.children[0]?.textContent === 'Color');
    const [, picker, alpha] = row.children;

    picker.value = '#ff0000';
    picker.dispatch('input');
    alpha.value = '40';
    alpha.dispatch('input');
    alpha.dispatch('change');

    assert.equal(childMeta.color, 0xff0000);
    assert.equal(childMeta.opacity, 102 / 255);
    assert.equal(rootCommits, 1);
});

test('default primitive entities restore separately persisted and inline color alpha', async () => {
    const [{ CubeEntity }, { PrimitiveEntity }] = await Promise.all([
        import('../src/modules/core/entities/default/CubeEntity.js'),
        import('../src/modules/core/entities/default/PrimitiveEntity.js')
    ]);
    const grid = { modules: { get: () => null } };

    const cube = new CubeEntity('transparent-cube', 'core:cube', {
        color: 0,
        opacity: 0.2
    }, grid);
    await cube.onCreate();
    assert.equal(cube.mesh.material.color.getHex(), 0);
    assert.equal(cube.mesh.material.opacity, 0.2);
    assert.equal(cube.mesh.material.transparent, true);

    const sphere = new PrimitiveEntity('transparent-sphere', 'core:sphere', {
        color: '#12345680'
    }, grid);
    await sphere.onCreate();
    assert.equal(sphere.mesh.material.color.getHex(), 0x123456);
    assert.equal(sphere.mesh.material.opacity, 128 / 255);
    assert.equal(sphere.mesh.material.transparent, true);

    cube.mesh.geometry.dispose();
    cube.mesh.material.dispose();
    sphere.mesh.geometry.dispose();
    sphere.mesh.material.dispose();
});

test('default primitives render solid lit materials with opt-in wireframe', async () => {
    const [{ CubeEntity }, { PrimitiveEntity }] = await Promise.all([
        import('../src/modules/core/entities/default/CubeEntity.js'),
        import('../src/modules/core/entities/default/PrimitiveEntity.js')
    ]);
    const grid = { modules: { get: () => null } };
    const spawned = [];
    const spawn = async (Class, id, type, data = {}) => {
        const entity = new Class(id, type, { color: 0x123456, ...data }, grid);
        await entity.onCreate();
        spawned.push(entity);
        return entity;
    };

    // Legacy saves left data.wireframe undefined; they now render solid.
    const cube = await spawn(CubeEntity, 'solid-cube', 'core:cube');
    assert.equal(cube.mesh.material.type, 'MeshStandardMaterial');
    assert.equal(cube.mesh.material.wireframe, false);
    assert.equal(cube.mesh.material.roughness, 0.55);
    assert.equal(cube.mesh.material.metalness, 0);
    assert.equal(cube.mesh.castShadow, true);
    assert.equal(cube.mesh.receiveShadow, true);

    const sphere = await spawn(PrimitiveEntity, 'solid-sphere', 'core:sphere');
    assert.equal(sphere.mesh.material.type, 'MeshStandardMaterial');
    assert.equal(sphere.mesh.material.wireframe, false);
    assert.equal(sphere.mesh.castShadow, true);
    assert.equal(sphere.mesh.receiveShadow, true);

    const wired = await spawn(PrimitiveEntity, 'wired-pyramid', 'core:pyramid', { wireframe: true });
    assert.equal(wired.mesh.material.wireframe, true);
    wired.data.wireframe = false;
    wired.applyWireframe();
    assert.equal(wired.mesh.material.wireframe, false);
    cube.data.wireframe = true;
    cube.applyWireframe();
    assert.equal(cube.mesh.material.wireframe, true);

    const cylinder = await spawn(PrimitiveEntity, 'new-cylinder', 'core:cylinder');
    assert.equal(cylinder.mesh.geometry.type, 'CylinderGeometry');
    const capsule = await spawn(PrimitiveEntity, 'new-capsule', 'core:capsule');
    assert.equal(capsule.mesh.geometry.type, 'CapsuleGeometry');
    const torus = await spawn(PrimitiveEntity, 'new-torus', 'core:torus');
    assert.equal(torus.mesh.geometry.type, 'TorusGeometry');

    const plane = await spawn(PrimitiveEntity, 'new-plane', 'core:plane');
    assert.equal(plane.mesh.geometry.type, 'PlaneGeometry');
    assert.equal(plane.mesh.material.side, THREE.DoubleSide);
    assert.equal(plane.mesh.receiveShadow, true);
    // The face-up orientation is baked into the geometry: its normals point
    // along +Y while the entity rotation itself stays zero.
    plane.mesh.geometry.computeBoundingBox();
    const bounds = plane.mesh.geometry.boundingBox;
    assert.ok(Math.abs(bounds.max.y - bounds.min.y) < 1e-8);
    assert.ok(Math.abs(bounds.max.x - bounds.min.x - 1) < 1e-8);
    assert.ok(Math.abs(bounds.max.z - bounds.min.z - 1) < 1e-8);

    for (const entity of spawned) {
        entity.mesh.geometry.dispose();
        entity.mesh.material.dispose();
    }
});

function makeWorldActionEntity(id, data = {}) {
    const entity = {
        id,
        type: data.type || 'core:cube',
        data: {
            name: data.name || id,
            owner: data.owner || 'owner-key',
            ...(data.entityData || {})
        },
        position: new THREE.Vector3(...(data.position || [1, 2, 3])),
        rotation: new THREE.Euler(...(data.rotation || [0, 0, 0])),
        scale: new THREE.Vector3(...(data.scale || [1, 1, 1])),
        mesh: new THREE.Group(),
        nameTag: { setName(name) { entity.nameTag.value = name; }, update() {} }
    };
    entity.mesh.position.copy(entity.position);
    entity.mesh.rotation.copy(entity.rotation);
    entity.mesh.scale.copy(entity.scale);
    return entity;
}

test('generic world inspection is active-only, bounded, and omits arbitrary entity data', () => {
    const first = makeWorldActionEntity('active-a', {
        name: 'Private control surface',
        entityData: {
            private: true,
            params: { capabilityToken: 'must-not-leak' },
            components: [{ id: 'interaction', type: 'interaction' }],
            mutationAccess: { mode: 'owner', users: [] }
        }
    });
    const second = makeWorldActionEntity('active-b', { name: 'Second object' });
    const inactive = makeWorldActionEntity('inactive-z', {
        entityData: { secret: 'inactive-secret' }
    });
    const permissionCalls = [];
    const modules = new Map([
        ['core.entities', { api: {
            get: (id) => [first, second, inactive].find((entity) => entity.id === id) || null,
            getAll: () => [inactive, second, first]
        } }],
        ['core.spaces', { api: {
            getActiveEntityIds: () => new Set([first.id, second.id]),
            getActiveLayer: () => 7,
            getContext: () => ({ type: 'visiting', owner: 'remote-owner', targetLayer: 7 })
        } }],
        ['core.permissions', { api: {
            can: (action, options) => {
                permissionCalls.push({ action, options });
                return action === 'entity:modify';
            }
        } }],
        ['core.components', { api: {
            getInteraction: (id) => id === first.id
                ? { properties: { prompt: 'Activate' } }
                : null
        } }]
    ]);
    const interactions = new WorldInteractions({
        modules: { get: (id) => modules.get(id) || null }
    });

    const snapshot = interactions.inspectActiveWorld({ limit: 1 });

    assert.deepEqual(snapshot.context, {
        type: 'visiting', owner: 'remote-owner', targetLayer: 7
    });
    assert.equal(snapshot.activeLayer, 7);
    assert.equal(snapshot.total, 2);
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.entities.length, 1);
    assert.deepEqual(snapshot.entities[0], {
        id: 'active-a',
        type: 'core:cube',
        name: 'Private control surface',
        bone: null,
        components: [],
        appearance: { color: null, opacity: 1, wireframe: false },
        motion: { rotate: false, rotateX: false, rotateZ: false, bob: false, rotationSpeed: 60 },
        geometry: null,
        position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 },
        visible: true,
        movementLocked: false,
        owner: 'owner-key',
        canModify: true,
        canDelete: false,
        canInteract: true,
        interaction: { label: 'Activate', activation: 'double-click' }
    });
    assert.equal(Object.hasOwn(snapshot.entities[0], 'data'), false);
    assert.doesNotMatch(JSON.stringify(snapshot), /must-not-leak|inactive-secret/);
    assert.equal(snapshot.matchedTotal, 2);
    assert.equal(snapshot.nextCursor, first.id);
    const nextPage = interactions.inspectActiveWorld({ limit: 1, after: snapshot.nextCursor });
    assert.deepEqual(nextPage.entities.map((entity) => entity.id), [second.id]);
    assert.equal(nextPage.truncated, false);
    assert.equal(nextPage.nextCursor, null);
    const found = interactions.inspectActiveWorld({ query: 'SECOND' });
    assert.equal(found.total, 2);
    assert.equal(found.matchedTotal, 1);
    assert.deepEqual(found.entities.map((entity) => entity.id), [second.id]);
    assert.deepEqual(interactions.inspectActiveWorld({ entityId: second.id }).entities, nextPage.entities);
    assert.equal(interactions.inspectActiveWorld({ entityId: inactive.id }).matchedTotal, 0);
    assert.equal(interactions.inspectActiveWorld({ query: 'must-not-leak' }).matchedTotal, 0);
    assert.equal(interactions.inspectActiveWorld({ query: 'inactive-secret' }).matchedTotal, 0);
    assert.equal(interactions.inspectActiveWorld({ query: 'core:cube', after: second.id }).entities.length, 0);
    assert.ok(permissionCalls.some(({ action, options }) =>
        action === 'entity:modify' && options.layerId === 7 &&
        options.targetOwnerId === 'owner-key' &&
        options.targetAccess?.mode === 'owner'));
});

test('bone hierarchy filtering leaves hidden joints discoverable and editable through world APIs', t => {
    const bone = makeWorldActionEntity('hidden-joint', { type: 'core:group', entityData: {
        visible: false, components: [{ id: 'joint-binding', type: 'parent-attachment', enabled: true,
            properties: { parentObjectId: 'rig', boneModelObjectId: 'rig', parentBone: 'humanoid:leftHand', boneMode: 'pose' } }] } });
    bone.mesh.visible = false;
    const rig = makeWorldActionEntity('rig', { name: 'Rig' });
    const h = createHarness(t, { entities: [bone, rig], activeIds: [bone.id, rig.id] });
    h.modulesById.get('core.entities').api.get = id => [bone, rig].find(e => e.id === id);
    const menu = h.menu;
    menu.preferences.includeBones = false;
    const root = menu._buildOptions().content;
    const ids = root._objectsMenuState.listedEntityIds;
    assert.equal(ids.has(bone.id), false);
    assert.equal(ids.has(rig.id), true);
    const wi = new WorldInteractions(h.grid, h.windowManager);
    const result = wi.inspectActiveWorld({ query: 'humanoid:leftHand' });
    assert.deepEqual(result.entities.map(e => e.id), [bone.id]);
    assert.deepEqual(result.entities[0].bone, { modelObjectId: rig.id, key: 'humanoid:leftHand', mode: 'pose' });
    assert.equal(result.entities[0].visible, false);
    assert.equal(result.entities[0].canModify, true);
    assert.equal(wi.inspectActiveWorld({ entityId: bone.id }).matchedTotal, 1);
    assert.equal(wi.inspectActiveWorld({ query: 'rig' }).matchedTotal, 2);
    menu._updatePreferences({ includeBones: true }); menu._renderRoot(root);
    assert.equal(root._objectsMenuState.listedEntityIds.has(bone.id), true);
});

test('generic transform is permission-aware, active-only, committed, and undoable', async () => {
    const entity = makeWorldActionEntity('transform-target');
    const activeIds = new Set([entity.id]);
    const commits = [];
    const permissionCalls = [];
    let allowed = true;
    const modules = new Map([
        ['core.entities', { api: { get: (id) => id === entity.id ? entity : null } }],
        ['core.spaces', { api: {
            getActiveEntityIds: () => new Set(activeIds),
            getActiveLayer: () => 11,
            commitEntityTransform: (id, options) => commits.push({ id, options })
        } }],
        ['core.permissions', { api: {
            can: (action, options) => {
                permissionCalls.push({ action, options });
                return allowed;
            }
        } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const interactions = new WorldInteractions({
        modules: { get: (id) => modules.get(id) || null }
    });

    const summary = interactions.transformEntity(entity.id, {
        position: { x: 4 },
        rotation: { y: 1.25 },
        scale: { z: 2 }
    }, 'module transform');

    assert.deepEqual(summary.position, { x: 4, y: 2, z: 3 });
    assert.deepEqual(summary.rotation, { x: 0, y: 1.25, z: 0 });
    assert.deepEqual(summary.scale, { x: 1, y: 1, z: 2 });
    assert.deepEqual(entity.mesh.position.toArray(), [4, 2, 3]);
    assert.equal(commits.length, 1);
    assert.equal(interactions.history.undoStack.at(-1).label, 'module transform');
    assert.ok(permissionCalls.some(({ action, options }) =>
        action === 'entity:modify' && options.layerId === 11 &&
        options.targetOwnerId === 'owner-key'));

    await interactions.history.undo();
    assert.deepEqual(entity.position.toArray(), [1, 2, 3]);
    await interactions.history.redo();
    assert.deepEqual(entity.position.toArray(), [4, 2, 3]);
    assert.equal(commits.length, 3);

    assert.equal(interactions.transformEntity(entity.id, { position: { x: Infinity } }), null);
    assert.equal(interactions.transformEntity(entity.id, { position: { x: 8 }, extra: true }), null);
    assert.equal(commits.length, 3, 'invalid patches never commit');

    allowed = false;
    assert.equal(interactions.transformEntity(entity.id, { position: { x: 8 } }), null);
    assert.equal(entity.position.x, 4);
    allowed = true;
    activeIds.clear();
    assert.equal(interactions.transformEntity(entity.id, { position: { x: 8 } }), null);
    assert.equal(entity.position.x, 4);
});

test('generic rename and remove reuse permission, persistence, and undo history', async () => {
    let entity = makeWorldActionEntity('mutable-target', {
        name: 'Original',
        entityData: { mutationAccess: { mode: 'specific', users: ['editor-key'] } }
    });
    const activeIds = new Set([entity.id]);
    const commits = [];
    const removals = [];
    const permissionCalls = [];
    let deleteAllowed = false;
    const entitiesApi = {
        get: (id) => entity?.id === id ? entity : null,
        getAll: () => entity ? [entity] : [],
        remove: (id) => {
            if (entity?.id !== id) return;
            removals.push(id);
            entity = null;
        },
        spawn: async (type, data) => {
            entity = makeWorldActionEntity(data.id, {
                type,
                name: data.name,
                owner: data.owner,
                position: [data.position.x, data.position.y, data.position.z],
                rotation: [data.rotation.x, data.rotation.y, data.rotation.z],
                scale: [data.scale.x, data.scale.y, data.scale.z],
                entityData: data
            });
            return entity;
        }
    };
    const modules = new Map([
        ['core.entities', { api: entitiesApi }],
        ['core.spaces', { api: {
            getActiveEntityIds: () => new Set(activeIds),
            getActiveLayer: () => 5,
            commitEntityTransform: (id) => commits.push(id)
        } }],
        ['core.permissions', { api: {
            can: (action, options) => {
                permissionCalls.push({ action, options });
                return action === 'entity:modify' || deleteAllowed;
            }
        } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const interactions = new WorldInteractions({
        modules: { get: (id) => modules.get(id) || null }
    });

    const renamed = interactions.renameEntity(entity.id, 'Renamed', 'module rename');
    assert.equal(renamed.name, 'Renamed');
    assert.equal(entity.data.name, 'Renamed');
    assert.equal(entity.nameTag.value, 'Renamed');
    assert.equal(commits.length, 1);
    assert.equal(interactions.history.undoStack.at(-1).label, 'module rename');
    await interactions.history.undo();
    assert.equal(entity.data.name, 'Original');
    await interactions.history.redo();
    assert.equal(entity.data.name, 'Renamed');

    assert.equal(interactions.removeEntity(entity.id, 'module delete'), false);
    assert.ok(entity, 'denied removal leaves the entity live');
    deleteAllowed = true;
    assert.equal(interactions.removeEntity(entity.id, 'module delete'), true);
    assert.equal(entity, null);
    assert.equal(removals.length, 1);
    assert.equal(interactions.history.undoStack.at(-1).label, 'module delete');
    assert.ok(permissionCalls.some(({ action, options }) =>
        action === 'entity:delete' && options.layerId === 5 &&
        options.targetOwnerId === 'owner-key' &&
        options.targetAccess?.mode === 'specific'));

    await interactions.history.undo();
    assert.ok(entity, 'undo respawns the removed entity through the entity registry');
    assert.equal(entity.data.name, 'Renamed');
    await interactions.history.redo();
    assert.equal(entity, null);
});

test('batch remove deletes active objects as one undoable step', async () => {
    const live = new Map(['lab-a', 'lab-b', 'other-layer'].map((id) =>
        [id, makeWorldActionEntity(id, { entityData: { physicsLab: { scenario: 'chain' } } })]));
    const activeIds = new Set(['lab-a', 'lab-b']);
    const entitiesApi = {
        get: (id) => live.get(id) || null,
        getAll: () => [...live.values()],
        remove: (id) => { live.delete(id); },
        spawn: async (type, data) => {
            const entity = makeWorldActionEntity(data.id, { type, entityData: data });
            live.set(data.id, entity);
            return entity;
        }
    };
    const modules = new Map([
        ['core.entities', { api: entitiesApi }],
        ['core.spaces', { api: {
            getActiveEntityIds: () => new Set(activeIds),
            getActiveLayer: () => 5,
            commitEntityTransform() {}
        } }],
        ['core.permissions', { api: { can: () => true } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const interactions = new WorldInteractions({
        modules: { get: (id) => modules.get(id) || null }
    });

    assert.equal(interactions.removeEntities('lab-a'), false, 'requires an id list');
    assert.equal(interactions.removeEntities(['missing']), false);
    assert.equal(interactions.removeEntities(['lab-a', 'lab-b', 'lab-a', 'other-layer'], 'Clear lab'), true);
    assert.deepEqual([...live.keys()], ['other-layer'], 'only active-layer objects are removed');
    assert.equal(interactions.history.undoStack.length, 1);
    assert.equal(interactions.history.undoStack.at(-1).label, 'Clear lab');

    await interactions.history.undo();
    assert.ok(live.has('lab-a') && live.has('lab-b'), 'one undo restores the whole batch');
    await interactions.history.redo();
    assert.deepEqual([...live.keys()], ['other-layer']);
});

test('missing-file removal is active-only, permission-aware, committed, and undoable', async () => {
    const file = makeWorldActionEntity('missing-file', {
        type: 'core:file',
        entityData: { hash: 'a'.repeat(64) }
    });
    const denied = makeWorldActionEntity('denied-file', {
        type: 'core:file',
        entityData: { hash: 'a'.repeat(64), owner: 'denied-owner' }
    });
    const inactive = makeWorldActionEntity('inactive-file', {
        type: 'core:file',
        entityData: { hash: 'a'.repeat(64) }
    });
    const directory = makeWorldActionEntity('active-directory', {
        type: 'core:directory'
    });
    directory.children = [{
        cid: 'nested',
        name: 'nested',
        isDirectory: true,
        children: [
            { cid: 'missing-child', name: '.DS_Store', hash: 'a'.repeat(64), isDirectory: false },
            { cid: 'kept-child', name: 'photo.png', hash: 'b'.repeat(64), isDirectory: false }
        ]
    }];
    directory.setChildren = (children) => {
        directory.children.splice(0, directory.children.length, ...children);
    };
    const entities = new Map([file, denied, inactive, directory].map((entity) => [entity.id, entity]));
    const commits = [];
    const permissions = [];
    const modules = new Map([
        ['core.entities', { api: {
            get: (id) => entities.get(id) || null,
            getAll: () => [...entities.values()],
            remove: (id) => entities.delete(id),
            async spawn(type, data) {
                const restored = makeWorldActionEntity(data.id, {
                    type,
                    owner: data.owner,
                    entityData: data,
                    position: [data.position.x, data.position.y, data.position.z],
                    rotation: [data.rotation.x, data.rotation.y, data.rotation.z],
                    scale: [data.scale.x, data.scale.y, data.scale.z]
                });
                entities.set(restored.id, restored);
                return restored;
            }
        } }],
        ['core.spaces', { api: {
            getActiveEntityIds: () => new Set([file.id, denied.id, directory.id]),
            getActiveLayer: () => 3,
            commitEntityTransform: (id) => commits.push(id)
        } }],
        ['core.permissions', { api: {
            can: (action, options) => {
                permissions.push({ action, options });
                return options.targetOwnerId !== 'denied-owner';
            }
        } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const interactions = new WorldInteractions({
        modules: { get: (id) => modules.get(id) || null }
    });

    assert.equal(interactions.removeFileReferences(['a'.repeat(64)], 'forget stale file'), 2);
    assert.equal(entities.has(file.id), false);
    assert.equal(entities.has(denied.id), true);
    assert.equal(entities.has(inactive.id), true);
    assert.deepEqual(directory.children[0].children.map((child) => child.cid), ['kept-child']);
    assert.deepEqual(commits, [directory.id]);
    assert.equal(interactions.history.undoStack.length, 2);
    assert.ok(permissions.some(({ action, options }) =>
        action === 'entity:delete' && options.targetOwnerId === 'denied-owner'));

    await interactions.history.undo();
    assert.deepEqual(directory.children[0].children.map((child) => child.cid), [
        'missing-child', 'kept-child'
    ]);
    await interactions.history.undo();
    assert.equal(entities.has(file.id), true);
    assert.equal(entities.has(denied.id), true);
    assert.equal(entities.has(inactive.id), true);
});

test('generic interaction dispatches only an existing interaction on an active entity', async () => {
    const entity = makeWorldActionEntity('interactive-target');
    const activeIds = new Set([entity.id]);
    const calls = [];
    let interaction = { properties: { prompt: 'Ring bell' } };
    const modules = new Map([
        ['core.entities', { api: { get: (id) => id === entity.id ? entity : null } }],
        ['core.spaces', { api: { getActiveEntityIds: () => new Set(activeIds) } }],
        ['core.components', { api: {
            getInteraction: () => interaction,
            dispatchObjectEvent: (...args) => {
                calls.push(args);
                return true;
            }
        } }]
    ]);
    const interactions = new WorldInteractions({
        modules: { get: (id) => modules.get(id) || null }
    });

    assert.equal(interactions.interactEntity(entity.id, 'external-module'), true);
    assert.deepEqual(calls, [[entity.id, 'interact', { source: 'external-module' }]]);

    const emitted = [];
    const xr = {
        _activeEntity: () => entity,
        grid: { modules: {
            get: () => ({ api: { interactEntity: (...args) =>
                CoreUI.api.interactEntity.call({ worldInteractions: interactions }, ...args) } }),
            emit: name => emitted.push(name)
        } }
    };
    assert.equal(XRInteractionManager.prototype._activateEntity.call(xr, entity.id), true);
    assert.equal(calls.length, 2, 'XR dispatches exactly one additional interaction');
    assert.equal(emitted.includes('entity:dblclicked'), false, 'XR must not activate the fallback too');
    calls.pop();

    activeIds.clear();
    assert.equal(interactions.interactEntity(entity.id, 'external-module'), false);
    activeIds.add(entity.id);
    interaction = null;
    assert.equal(interactions.interactEntity(entity.id, 'external-module'), false);
    assert.equal(calls.length, 1);
});

test('core.ui exposes the generic world-action delegates', () => {
    const calls = [];
    const receiver = { worldInteractions: {
        history: { push: (...args) => { calls.push(['history', ...args]); } },
        pickEntity: (...args) => { calls.push(['pick', ...args]); return 'picked'; },
        inspectActiveWorld: (...args) => { calls.push(['inspect', ...args]); return 'snapshot'; },
        transformEntity: (...args) => { calls.push(['transform', ...args]); return 'transformed'; },
        setEntitiesMovementLocked: (...args) => { calls.push(['lock', ...args]); return 'locked'; },
        renameEntity: (...args) => { calls.push(['rename', ...args]); return 'renamed'; },
        removeEntity: (...args) => { calls.push(['remove', ...args]); return true; },
        removeFileReferences: (...args) => { calls.push(['remove-files', ...args]); return 2; },
        interactEntity: (...args) => { calls.push(['interact', ...args]); return true; }
    } };

    const undo = { label: 'edit', undo() {}, redo() {} };
    assert.equal(CoreUI.api.registerUndo.call(receiver, undo), true);
    assert.equal(CoreUI.api.pickEntity.call(receiver, { excludeIds: ['self'] }), 'picked');

    assert.equal(CoreUI.api.inspectActiveWorld.call(receiver, { limit: 4 }), 'snapshot');
    assert.equal(CoreUI.api.transformEntity.call(
        receiver, 'entity-1', { position: { x: 1 } }, 'move'
    ), 'transformed');
    assert.equal(CoreUI.api.renameEntity.call(receiver, 'entity-1', 'Name', 'rename'), 'renamed');
    assert.equal(CoreUI.api.setEntitiesMovementLocked.call(receiver, ['entity-1'], true, 'lock'), 'locked');
    assert.equal(CoreUI.api.removeEntity.call(receiver, 'entity-1', 'delete'), true);
    assert.equal(CoreUI.api.removeFileReferences.call(
        receiver, ['a'.repeat(64)], 'forget missing file'
    ), 2);
    assert.equal(CoreUI.api.interactEntity.call(receiver, 'entity-1', 'module'), true);
    assert.deepEqual(calls, [
        ['history', undo],
        ['pick', { excludeIds: ['self'] }],
        ['inspect', { limit: 4 }],
        ['transform', 'entity-1', { position: { x: 1 } }, 'move'],
        ['rename', 'entity-1', 'Name', 'rename'],
        ['lock', ['entity-1'], true, 'lock'],
        ['remove', 'entity-1', 'delete'],
        ['remove-files', ['a'.repeat(64)], 'forget missing file'],
        ['interact', 'entity-1', 'module']
    ]);
});

test('core.ui binds static API delegates without replacing runtime-installed delegates', () => {
    const calls = [];
    const openChat = () => 'chat';
    const module = {
        worldInteractions: {
            removeFileReferences: (...args) => {
                calls.push(args);
                return 2;
            }
        },
        api: {
            removeFileReferences: CoreUI.api.removeFileReferences,
            openChat
        }
    };

    bindUiApi(module);
    bindUiApi(module);
    assert.equal(module.api.openChat, openChat,
        'dynamic delegates retain the identity their owner uses for cleanup');
    const removeFileReferences = module.api.removeFileReferences;
    assert.equal(removeFileReferences(['a'.repeat(64)], 'forget missing file'), 2);
    assert.deepEqual(calls, [[['a'.repeat(64)], 'forget missing file']]);
});

test('world deletion lists targets and rejects changed objects while the Grid dialog is open', async () => {
    let approve;
    let dialog;
    let deleted = false;
    const first = { id: 'cube-one', type: 'core:cube', data: { name: 'Red cube' } };
    const second = { id: 'cube-two', type: 'core:cube', data: { name: 'Blue cube' } };
    const registry = new Map([[first.id, first], [second.id, second]]);
    const interactions = Object.assign(Object.create(WorldInteractions.prototype), {
        _confirmationLifetime: new AbortController(),
        _canLocally: () => true,
        _deleteEntities: () => { deleted = true; return true; },
        grid: { modules: { get: (id) => ({
            'core.storage': { api: { getUserSettings: async () => ({}) } },
            'core.entities': { api: { get: (id) => registry.get(id) } },
            'core.ui': { api: { confirm: (options) => {
                dialog = options;
                return new Promise((resolve) => { approve = resolve; });
            }, showNotification() {} } }
        })[id] } }
    });
    const result = interactions._confirmAndDeleteEntities([first, second]);
    await Promise.resolve();
    assert.match(dialog.title, /2 objects/);
    assert.match(dialog.message, /Red cube/);
    assert.match(dialog.message, /Blue cube/);
    assert.match(dialog.message, /undo/);
    assert.equal(deleted, false);
    registry.delete(second.id);
    approve(true);
    assert.equal(await result, false);
    assert.equal(deleted, false);
});


test('Properties API resolves the current entity and opens the existing Properties tab', (t) => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    globalThis.window = { innerWidth: 1000, innerHeight: 800 };
    t.after(() => {
        if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
        else delete globalThis.window;
    });
    let entity = { id: 'model' };
    const calls = [];
    let activeIds = new Set(['model']);
    const module = {
        grid: { modules: { get: (id) => id === 'core.spaces'
            ? { api: { getActiveEntityIds: () => activeIds } }
            : { api: { get: () => entity } } } },
        worldInteractions: { _showProperties: (...args) => { calls.push(args); return {}; } },
        api: { showEntityProperties: CoreUI.api.showEntityProperties }
    };
    bindUiApi(module);
    assert.equal(module.api.showEntityProperties('model'), true);
    assert.deepEqual(calls[0], [entity, 330, 160, 'Properties']);
    entity = { id: 'model', replacement: true };
    assert.equal(module.api.showEntityProperties('model'), true);
    assert.equal(calls[1][0], entity);
    activeIds = new Set();
    assert.equal(module.api.showEntityProperties('model'), false, 'hidden background entity cannot open');
    activeIds = undefined;
    assert.equal(module.api.showEntityProperties('model'), false, 'missing spaces API fails closed');
    activeIds = ['model'];
    delete globalThis.window;
    assert.equal(module.api.showEntityProperties('model'), false, 'no browser window fails closed');
    globalThis.window = { innerWidth: 1000, innerHeight: 800 };
    entity = null;
    assert.equal(module.api.showEntityProperties('model'), false);
    assert.equal(calls.length, 2);
});


test('Legacy Data serializes review scans and migrations in both directions', async (t) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
    globalThis.document = new FakeDocument();
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'document', previous);
        else delete globalThis.document;
    });
    const container = document.createElement('div');
    let finishScan;
    let finishMigration;
    let scans = 0;
    let migrations = 0;
    const manager = {
        list: () => [
            { id: 'core.legacy:model-up-axis', title: 'Models', lastResult: { present: true } },
            { id: 'test:auto', title: 'Automatic', actionable: true, lastResult: { present: true } }
        ],
        scan: () => {
            scans++;
            return scans === 2 ? new Promise(resolve => { finishScan = resolve; }) : Promise.resolve();
        },
        migrateAll: () => {
            migrations++;
            return new Promise(resolve => { finishMigration = resolve; });
        }
    };
    const dispose = CoreLegacy._renderSettings.call({ manager, grid: { modules: { get: () => null } } }, container);
    t.after(dispose);
    await Promise.resolve();
    const buttons = () => container.querySelectorAll('button');
    const review = () => buttons().find(button => /^(Review|Refresh) Models$/.test(button.textContent));
    const migrateButton = buttons().find(button => button.textContent.startsWith('Migrate All'));
    const migrate = () => migrateButton;
    const click = button => button.listeners.get('click')[0]();
    const scanning = click(review());
    assert.equal(review().disabled, true);
    await click(migrate());
    assert.equal(migrations, 0);
    finishScan();
    await scanning;
    const migrating = click(migrate());
    assert.equal(review().disabled, true);
    await click(review());
    assert.equal(scans, 2, 'review cannot scan during migration');
    finishMigration([]);
    await migrating;
    assert.equal(scans, 3, 'migration performs its own final scan');
    assert.equal(review().disabled, false);
});

test('presentation edits enforce active-object permissions and restore authored values through undo', async () => {
    const entity = { id: 'styled', type: 'core:cube', data: { owner: 'owner', color: '#112233' },
        position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1,1,1),
        mesh: new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()), applyStoredAppearance() { return true; } };
    let allowed = true;
    const modules = new Map([
        ['core.entities', { api: { get: id => id === entity.id ? entity : null } }],
        ['core.permissions', { api: { can: () => allowed } }],
        ['core.spaces', { api: { getActiveEntityIds: () => new Set([entity.id]), commitEntityTransform() {} } }]
    ]);
    const interactions = new WorldInteractions({ modules: { get: id => modules.get(id), emit() {} } });
    assert.throws(() => interactions.setEntityPresentation(entity.id, { owner: 'other' }), /Invalid presentation/);
    assert.throws(() => interactions.setEntityPresentation(entity.id, { color: '#ffffff', rotationSpeed: Infinity }), /Invalid presentation/);
    assert.equal(entity.data.color, '#112233');
    const result = interactions.setEntityPresentation(entity.id, { color: '#abcdef', rotate: true, rotationSpeed: 20 });
    assert.equal(result.appearance.color, '#abcdef');
    assert.equal(result.motion.rotationSpeed, 20);
    await interactions.history.undo();
    assert.equal(entity.data.color, '#112233');
    assert.equal(entity.data.rotate, undefined);
    await interactions.history.redo();
    assert.equal(entity.data.rotate, true);
    allowed = false;
    assert.equal(interactions.setEntityPresentation(entity.id, { color: '#000000' }), null);
    assert.equal(interactions.setEntityPresentation('inactive', { color: '#000000' }), null);
});

test('camera framing contains active bounds and refuses XR and inactive targets', () => {
    const camera = new THREE.PerspectiveCamera(55, 0.7, .1, 1000);
    camera.zoom = 2;
    camera.updateProjectionMatrix();
    camera.position.set(0, 5, 10); camera.lookAt(0,0,0);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(6, 3, 2));
    mesh.position.set(2,2,0); mesh.updateMatrixWorld(true);
    const entity = { id: 'visible', mesh };
    const scene = { camera, renderer: { xr: { isPresenting: false } }, api: { getRenderCamera: () => camera, resetMovement() {} } };
    const modules = new Map([
        ['core.scene', scene], ['core.entities', { api: { get: id => id === entity.id ? entity : null } }],
        ['core.spaces', { api: { getActiveEntityIds: () => new Set([entity.id]) } }]
    ]);
    const interactions = new WorldInteractions({ modules: { get: id => modules.get(id) } });
    const pose = interactions.frameEntities([entity.id]);
    assert.equal(pose.target.x, 2);
    camera.updateMatrixWorld(true);
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const bounds = new THREE.Box3().setFromObject(mesh);
    for (const x of [bounds.min.x,bounds.max.x]) for (const y of [bounds.min.y,bounds.max.y]) for (const z of [bounds.min.z,bounds.max.z]) assert.ok(frustum.containsPoint(new THREE.Vector3(x,y,z)));
    assert.throws(() => interactions.frameEntities(['inactive']), /active objects/);
    scene.renderer.xr.isPresenting = true;
    assert.throws(() => interactions.frameEntities([entity.id]), /outside XR/);
});

test('batch cancellation after an awaited spawn rolls back all created objects before attaching runtimes', async () => {
    const live = new Map(); let current = true, attached = 0;
    const interactions = new WorldInteractions({ modules: { get: id => id === 'core.entities' ? { api: {
        getTypes: () => ['core:cube'], get: key => live.get(key),
        async spawn(type,data) { const e = { id: data.id }; live.set(e.id,e); current = false; return e; },
        remove: id => live.delete(id)
    } } : id === 'core.components' ? { api: { attachObject: () => attached++ } } : null } });
    await assert.rejects(interactions.spawnEntityGraphFromData([{ type: 'core:cube', data: { id: 'new', position: { x: 0, y: 0, z: 0 } } }], 'batch', { isCurrent: () => current }), /cancelled/);
    assert.equal(live.size, 0); assert.equal(attached, 0); assert.equal(interactions.history.undoStack.length, 0);
});

test('torus authored dimensions produce thin geometry', async () => {
    const { PrimitiveEntity } = await import('../src/modules/core/entities/default/PrimitiveEntity.js');
    const entity = new PrimitiveEntity('thin-ring', 'core:torus', { torusRadius: 1.5, torusTube: .025 });
    await entity.onCreate();
    assert.equal(entity.mesh.geometry.parameters.radius, 1.5);
    assert.equal(entity.mesh.geometry.parameters.tube, .025);
    assert.equal(entity.data.torusRadius, 1.5);
    entity.mesh.geometry.dispose(); entity.mesh.material.dispose();
});

test('Annotations tab lists saved drawings and opens Pointer Tools inside existing Objects flow', (t) => {
    const entities = [makeEntity('cube', 'core:cube', { name: 'Cube' }), makeEntity('ink', 'core:stroke', { name: 'Drawing' })];
    const harness = createHarness(t, { entities, activeIds: entities.map((entity) => entity.id) });
    let opened = 0;
    harness.menu.grid.modules.get('core.ui').api.openPointerTools = () => opened++;
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    const tabs = root.querySelectorAll('.objects-menu-tab');
    tabs[2].dispatch('click');
    assert.equal(root._objectsMenuState.activeTab, 'annotations');
    assert.equal(root.querySelector('.objects-menu-objects-panel').hidden, false);
    assert.deepEqual(root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId), ['ink']);
    const button = root.querySelectorAll('button').find((button) => button.textContent === 'Pointer Tools');
    button.dispatch('click');
    assert.equal(opened, 1);
    tabs[0].dispatch('click');
    assert.deepEqual(root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId), ['cube', 'ink']);
    tabs[0].dispatch('keydown', { key: 'ArrowLeft' });
    assert.equal(root._objectsMenuState.activeTab, 'annotations');
    assert.equal(harness.document.activeElement, tabs[2]);
});

test('Flatland rotate mode changes only the canvas angle and snaps the delta', () => {
    const interactions = Object.create(WorldInteractions.prototype);
    const entity = {rotation:new THREE.Euler(.2,.3,-.4)};
    const initial=entity.rotation.clone();
    interactions.rotateState={entity,raw:initial.clone(),originalRotation:initial,flatland:true,planarAngle:0};
    interactions._onRotateMouseMove({movementX:20,movementY:70,altKey:true,shiftKey:false});
    const expected=new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,1,0),.2)
        .multiply(new THREE.Quaternion().setFromEuler(initial));
    assert.ok(1-Math.abs(new THREE.Quaternion().setFromEuler(entity.rotation).dot(expected))<1e-12);
    interactions._onRotateMouseMove({movementX:0,movementY:70,altKey:false,shiftKey:true});
    expected.setFromAxisAngle(new THREE.Vector3(0,1,0),Math.PI/12)
        .multiply(new THREE.Quaternion().setFromEuler(initial));
    assert.ok(1-Math.abs(new THREE.Quaternion().setFromEuler(entity.rotation).dot(expected))<1e-12);
    assert.deepEqual(initial.toArray(),[.2,.3,-.4,'XYZ']);
});

test('Flatland rotation ring follows the dragged angle despite near-parallel camera roundoff', async () => {
    const {TransformControls} = await import('three/examples/jsm/controls/TransformControls.js');
    const camera = new THREE.OrthographicCamera(-5,5,5,-5,.1,25000);
    camera.position.set(0,250,0);camera.up.set(0,0,-1);camera.lookAt(0,0,0);camera.updateMatrixWorld(true);
    const world = new THREE.Scene(), proxy=new THREE.Object3D();world.add(proxy);
    const controls=new TransformControls(camera);
    controls.attach(proxy);controls.setMode('rotate');controls.setSpace('world');world.add(controls.getHelper());
    const interactions=Object.create(WorldInteractions.prototype);
    interactions._configureFlatlandRotationMath(controls);
    world.updateMatrixWorld(true);
    assert.ok(Math.abs(controls.eye.z)>0 && Math.abs(controls.eye.z)<1e-12, 'fixture exposes actual quaternion roundoff');
    const pointer=(x,z,button)=>{const p=new THREE.Vector3(x,0,z).project(camera);return{x:p.x,y:p.y,button}};
    controls.axis='Y';controls.pointerDown(pointer(0,1.5,0));
    controls.pointerMove(pointer(1.5*Math.sin(.6),1.5*Math.cos(.6),-1));
    assert.ok(Math.abs(controls.rotationAngle-.6)<1e-10);
    assert.ok(1-Math.abs(proxy.quaternion.dot(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,1,0),.6)))<1e-12);
    controls.pointerUp({button:0});
    controls.getHelper().removeFromParent();
});

test('a world VRM context menu imports to Cyberdeck through the current UI module', async t => {
    const file = makeEntity('avatar-file', 'core:file', { name: 'Avatar.vrm' });
    Object.assign(file.data, { name: 'Avatar.vrm', mimeType: 'model/vrm', hash: 'a'.repeat(64), state: 'local' });
    const h = createHarness(t, { entities: [file], activeIds: [file.id] });
    h.modulesById.get('core.entities').api.get = id => id === file.id ? file : null;
    const interactions = new WorldInteractions(h.grid, h.windowManager);
    interactions._onEntityRightClick({ entityId: file.id, screenX: 1, screenY: 2, source: 'world' });
    const action = h.contextMenus.at(-1).items.find(item => item.label === 'Import VRM avatar');
    assert.ok(action);
    const calls = [];
    h.modulesById.get('core.ui').api.importVrmAvatar = source => calls.push(source);
    await action.action();
    assert.deepEqual(calls, [{ kind: 'world', entityId: file.id }]);
    file.data.name = 'model.glb';
    interactions._onEntityRightClick({ entityId: file.id, screenX: 1, screenY: 2, source: 'world' });
    assert.equal(h.contextMenus.at(-1).items.some(item => item.label === 'Import VRM avatar'), false);
});

function jointTransformHarness(t, { flatland = false } = {}) {
    let wi, poses;
    const runtimes = [];
    t.after(async () => {
        wi?.destroy();
        for (const runtime of runtimes) runtime.destroy();
        poses?.destroy();
        await new Promise(resolve => setTimeout(resolve, 0));
    });
    const h = createHarness(t);
    const make = (id, properties = null) => ({ id, type: 'core:group', data: { name: id,
        components: properties ? [{ id: `${id}-attachment`, type: 'parent-attachment', version: 1, enabled: true,
            properties: { ...createParentAttachmentComponentDefinition().defaultProperties, ...properties } }] : [] },
        position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1), mesh: new THREE.Group() });
    const model = make('rig');
    model.position.set(2, 1, -4); model.mesh.position.copy(model.position);
    model.rotation.y = 0.4; model.mesh.rotation.copy(model.rotation);
    const root = new THREE.Bone(); root.name = 'UpperArm'; root.position.y = 1;
    const elbow = new THREE.Bone(); elbow.name = 'Forearm'; elbow.position.x = 1;
    const hand = new THREE.Bone(); hand.name = 'Hand'; hand.position.x = 1;
    root.add(elbow); elbow.add(hand); model.mesh.add(root);
    registerModelAttachmentSource(model, model, model.mesh);
    const key = name => listModelAttachmentTargets(model).find(target => target.label === name).value;
    const fk = make('FK joint', { parentObjectId: model.id, parentBone: key('UpperArm'), boneMode: 'pose' });
    const ik = make('IK hand', { parentObjectId: model.id, parentBone: key('Hand'), boneMode: 'ik', poseWeight: 0 });
    h.state.entities.push(model, fk, ik);
    for (const entity of h.state.entities) h.state.activeIds.add(entity.id);
    h.modulesById.get('core.entities').api.get = id => h.state.entities.find(entity => entity.id === id);
    const canvas = { style: {}, addEventListener() {}, removeEventListener() {},
        ownerDocument: { addEventListener() {}, removeEventListener() {} } };
    const scene = { camera: new THREE.PerspectiveCamera(), scene: new THREE.Scene(), renderer: { domElement: canvas },
        api: { isFlatlandPresentationActive: () => flatland, refreshFlatlandPresentation() {} } };
    scene.scene.add(model.mesh, fk.mesh, ik.mesh);
    h.modulesById.set('core.scene', scene);
    let allowed = true, previews = 0, ended = 0;
    h.modulesById.set('core.permissions', { api: { can: () => allowed } });
    const commits = [];
    Object.assign(h.modulesById.get('core.spaces').api, {
        getActiveLayer: () => 0, getEntityLayerId: () => 0,
        commitEntityTransform: (...args) => commits.push(args),
        beginTransformPreview: () => ({}), updateTransformPreview: () => previews++, endTransformPreview: () => ended++
    });
    poses = new ModelBonePoseManager(h.grid);
    h.modulesById.set('core.assets', { api: { getBonePoseGeneration: () => poses.generation,
        registerBonePoseControl: (owner, context) => poses.register(owner, context) } });
    runtimes.push(...[fk, ik].map(object => new ParentAttachmentComponentRuntime({ object, grid: h.grid,
        host: { layerId: 0 }, getComponent: () => object.data.components[0], setStatus() {} })));
    for (const runtime of runtimes) runtime.start();
    h.modulesById.set('core.components', { api: { reconcileObject(id) {
        runtimes.find(runtime => runtime.object.id === id)?.updateFrame();
    } } });
    wi = new WorldInteractions(h.grid, h.windowManager);
    wi.init();
    const frame = () => {
        poses.beginFrame();
        poses.applyFrame();
        for (const runtime of runtimes) runtime.updateFrame();
        h.grid.modules.emit('scene:before-render', {});
    };
    frame();
    return { ...h, model, root, hand, fk, ik, scene, wi, frame, commits,
        set allowed(value) { allowed = value; }, get previews() { return previews; }, get ended() { return ended; } };
}

test('clicking FK and IK joints opens in-scene controls without freezing or authoring the idle pose', t => {
    const h = jointTransformHarness(t);
    const { wi, fk, ik } = h;
    const authored = JSON.stringify(fk.data);
    h.grid.modules.emit('entity:clicked', { entityId: fk.id });
    const first = wi.freeTransform;
    assert.equal(first.controls.mode, 'rotate');
    assert.equal(first.controls.space, 'local');
    assert.ok(first.hud.el.children.some(child => child.textContent === 'Move'));
    assert.ok(first.hud.el.children.some(child => child.textContent === 'Rotate'));
    assert.equal(fk._suspendParentAttachment, undefined);
    assert.equal(h.commits.length, 0);
    h.root.position.y += 0.4;
    h.frame();
    const live = h.root.getWorldPosition(new THREE.Vector3());
    assert.ok(first.jointProxy.position.distanceTo(live) < 1e-8, 'idle handles follow the final rendered joint');
    assert.equal(JSON.stringify(fk.data), authored);

    h.grid.modules.emit('entity:clicked', { entityId: ik.id, cameraSelection: true });
    assert.equal(first.jointProxy.parent, null);
    assert.equal(first.controls.object, undefined);
    assert.equal(wi.freeTransform.controls.mode, 'translate');
    assert.equal(wi.freeTransform.controls.space, 'world');
    h.grid.modules.emit('world:clicked', { cameraSelection: false });
    assert.equal(wi.freeTransform, null);
    assert.equal(wi.selection.size, 0);
    assert.equal(wi.history.undoStack.length, 0);
});

function overlappingRigControls(t, options) {
    const h = jointTransformHarness(t, options);
    const geometry = new THREE.BoxGeometry(0.12, 0.12, 0.12);
    const material = new THREE.MeshBasicMaterial();
    t.after(() => { geometry.dispose(); material.dispose(); });
    const addPole = (id, x) => {
        const mesh = new THREE.Group(); mesh.position.x = x;
        const proxy = new THREE.Mesh(geometry, material);
        proxy.userData = { entityId: id, emptyHelperPick: true };
        mesh.add(proxy); h.scene.scene.add(mesh);
        const object = { id, type: 'core:group', mesh, pickProxy: proxy,
            position: mesh.position.clone(), rotation: mesh.rotation.clone(), scale: mesh.scale.clone(),
            data: { name: id, components: [{ id: `${id}-helper`, type: 'empty-helper', enabled: true }] } };
        h.state.entities.push(object); h.state.activeIds.add(id);
        return object;
    };
    const elbow = addPole('elbow pole', 0), knee = addPole('knee pole', 0.45);
    const camera = h.scene.camera;
    camera.position.set(0, 0, 5); camera.lookAt(0, 0, 0); camera.updateMatrixWorld(true);
    const pointer = x => {
        const ndc = new THREE.Vector3(x, 0, 0).project(camera);
        return { x: ndc.x, y: ndc.y, button: 0 };
    };
    h.grid.modules.emit('entity:clicked', { entityId: elbow.id });
    const controls = h.wi.freeTransform.controls;
    h.scene.scene.updateMatrixWorld(true);
    return Object.assign(h, { elbow, knee, controls, pointer });
}

for (const flatland of [false, true]) {
    test(`overlapping rig controls switch on click without starting the old gizmo (${flatland ? 'Flatland' : '3D'})`, t => {
        const h = overlappingRigControls(t, { flatland });
        const { controls, knee, pointer, wi } = h;
        const before = JSON.stringify(h.state.entities.map(e => e.data));
        controls.pointerHover(pointer(0.45));
        assert.equal(controls.axis, null, 'the knee cube takes priority over the elbow X handle');
        controls.pointerDown(pointer(0.45));
        assert.equal(controls.dragging, false, 'a selection click never opens a transform preview');
        controls.pointerUp(pointer(0.45));
        Object.assign(h.scene, { grid: h.grid, mouse: new THREE.Vector2(), raycaster: new THREE.Raycaster(),
            _getInteractionCamera: () => h.scene.camera, _sortFlatlandIntersections: hits => hits });
        const p = pointer(0.45);
        CoreScene.onCanvasClick.call(h.scene, { target: h.scene.renderer.domElement, button: 0,
            clientX: (p.x + 1) * window.innerWidth / 2, clientY: (1 - p.y) * window.innerHeight / 2 });
        assert.equal(wi.freeTransform.entity.id, knee.id);
        assert.equal(wi.freeTransform.controls.mode, 'translate');
        assert.equal(controls.object, undefined, 'the old gizmo was detached');
        assert.equal(wi.history.undoStack.length, 0);
        assert.equal(h.commits.length, 0);
        assert.equal(JSON.stringify(h.state.entities.map(e => e.data)), before);
    });
}

test('rig gizmos keep ordinary handles and held drags while ignoring unavailable control targets', async t => {
    const h = overlappingRigControls(t);
    const { controls, knee, elbow, pointer, wi } = h;
    knee.mesh.visible = false;
    controls.pointerHover(pointer(0.45));
    assert.equal(controls.axis, 'X', 'hidden controls do not take pointer priority');
    knee.mesh.visible = true;
    h.state.activeIds.delete(knee.id);
    controls.pointerHover(pointer(0.45));
    assert.equal(controls.axis, 'X', 'other layers do not take pointer priority');
    h.state.activeIds.add(knee.id);
    h.allowed = false;
    controls.pointerHover(pointer(0.45));
    assert.equal(controls.axis, 'X', 'uneditable controls do not block the current handle');
    h.allowed = true;
    knee.type = 'core:cube';
    controls.pointerHover(pointer(0.45));
    assert.equal(controls.axis, 'X', 'ordinary world geometry does not block the handle');
    knee.type = 'core:group';
    controls.pointerHover(pointer(-0.45));
    assert.equal(controls.axis, 'X', 'the uncovered part of the handle still works');
    controls.pointerDown(pointer(-0.45));
    assert.equal(controls.dragging, true);
    controls.pointerHover(pointer(0.45));
    assert.equal(controls.axis, 'X', 'crossing a control during a held drag keeps the original axis');
    controls.pointerMove({ ...pointer(-0.35), button: -1 });
    controls.pointerUp(pointer(-0.35));
    assert.equal(wi.freeTransform.entity.id, elbow.id);
    assert.ok(elbow.position.x > 0.09, 'the actual TransformControls drag moved the elbow');
    assert.equal(wi.history.undoStack.length, 1);
    assert.equal(h.commits.length, 1);
    await wi.history.undo();
    assert.ok(Math.abs(elbow.position.x) < 1e-8);
});

test('joint rotation and movement preview live, commit once per handle release, and undo and redo', async t => {
    const h = jointTransformHarness(t);
    const { wi, fk } = h;
    h.grid.modules.emit('entity:clicked', { entityId: fk.id });
    const { controls, jointProxy } = wi.freeTransform;
    const start = h.root.quaternion.clone();
    controls.dragging = true;
    let undoWhileHeld = 0;
    const undo = wi.history.undo;
    wi.history.undo = () => { undoWhileHeld++; };
    wi._onGlobalKeyDown({ ctrlKey: true, key: 'z' });
    wi.history.undo = undo;
    assert.equal(undoWhileHeld, 0, 'held handles own their transaction until release or cancellation');
    jointProxy.rotateZ(Math.PI / 4);
    controls.dispatchEvent({ type: 'objectChange' });
    h.frame();
    assert.ok(h.root.quaternion.angleTo(start) > 0.7, 'the skeleton follows the held rotation handle');
    assert.equal(h.commits.length, 0, 'a preview is not a durable write');
    assert.equal(h.previews, 1);
    controls.dragging = false;
    h.frame();
    assert.equal(h.commits.length, 1);
    assert.equal(wi.history.undoStack.length, 1);
    assert.equal(h.ended, 1);
    assert.equal(fk._suspendParentAttachment, undefined);
    assert.ok(Math.abs(fk.data.components[0].properties.localRotationZ - 45) < 1e-7);
    await wi.history.undo(); h.frame();
    assert.ok(h.root.quaternion.angleTo(start) < 1e-7);
    await wi.history.redo(); h.frame();
    assert.ok(h.root.quaternion.angleTo(start) > 0.7);
    const beforeMove = h.root.getWorldPosition(new THREE.Vector3());
    wi._onFreeTransformKeyDown({ key: '1', stopPropagation() {} });
    assert.equal(controls.mode, 'translate');
    controls.dragging = true;
    jointProxy.position.y += 0.25;
    controls.dispatchEvent({ type: 'objectChange' });
    controls.dragging = false;
    h.frame();
    assert.ok(Math.abs(h.root.getWorldPosition(new THREE.Vector3()).y - beforeMove.y - 0.25) < 1e-7);
    assert.equal(wi.history.undoStack.length, 2);
});

test('joint selection respects permissions and modifiers and cancels previews on Escape or dependency unload', t => {
    const h = jointTransformHarness(t);
    const { wi, fk, ik } = h;
    h.allowed = false;
    h.grid.modules.emit('entity:clicked', { entityId: fk.id });
    assert.equal(wi.freeTransform, null);
    h.allowed = true;
    h.grid.modules.emit('entity:clicked', { entityId: fk.id });
    h.grid.modules.emit('entity:clicked', { entityId: ik.id, shift: true });
    assert.equal(wi.selection.size, 2);
    assert.equal(wi.freeTransform, null, 'Shift extends the selection without starting a single-joint edit');
    h.grid.modules.emit('entity:clicked', { entityId: fk.id });
    const session = wi.freeTransform;
    session.controls.dragging = true;
    session.jointProxy.position.y += 0.5;
    session.controls.dispatchEvent({ type: 'objectChange' });
    wi._onFreeTransformKeyDown({ key: 'Escape', stopPropagation() {} });
    h.frame();
    assert.equal(wi.freeTransform, null);
    assert.equal(fk.data.components[0].properties.localY, 0);
    assert.equal(h.commits.length, 0);
    h.grid.modules.emit('entity:clicked', { entityId: fk.id });
    const proxy = wi.freeTransform.jointProxy;
    h.grid.modules.emit('module:before-unload', { id: 'core.assets' });
    assert.equal(wi.freeTransform, null);
    assert.equal(proxy.parent, null);
    assert.equal(fk._userTransformEdit, undefined);
});

test('joint handles retain Flatland axes and cancel an active preview when editing authority is revoked', t => {
    const h = jointTransformHarness(t, { flatland: true });
    const { wi, fk } = h;
    h.grid.modules.emit('entity:clicked', { entityId: fk.id });
    const session = wi.freeTransform;
    assert.equal(session.controls.mode, 'rotate');
    assert.equal(session.controls.showX, false);
    assert.equal(session.controls.showY, true);
    wi._onFreeTransformKeyDown({ key: '1', stopPropagation() {} });
    assert.equal(session.controls.showX, true);
    assert.equal(session.controls.showY, false);
    assert.equal(session.controls.showZ, true);
    session.controls.dragging = true;
    session.jointProxy.position.x += 0.2;
    session.controls.dispatchEvent({ type: 'objectChange' });
    assert.equal(h.commits.length, 0);
    h.allowed = false;
    h.frame();
    assert.equal(wi.freeTransform, null);
    assert.equal(fk.data.components[0].properties.localX, 0);
    assert.equal(wi.history.undoStack.length, 0);
    assert.equal(h.ended, 1);
});

test('Free Transform and Move preserve negative object heights through release and snap', t => {
    createHarness(t);
    const camera = new THREE.PerspectiveCamera();
    const scene = { camera, scene: new THREE.Scene(), renderer: { domElement: {
        style: {}, addEventListener() {}, removeEventListener() {},
        ownerDocument: { addEventListener() {}, removeEventListener() {} }
    } }, api: {} };
    const entity = { id: 'below-grid', mesh: new THREE.Object3D(),
        position: new THREE.Vector3(1, 2, 3), rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1), data: {} };
    const interactions = Object.create(WorldInteractions.prototype);
    interactions.grid = { modules: { get: id => id === 'core.scene' ? scene : null } };
    interactions._endFreeTransform = () => {};
    interactions._beginTransformEdit = () => [];
    interactions._buildGizmoHud = () => null;
    interactions._snapshotTransforms = () => [{ position: entity.position.clone() }];
    let committed = null;
    interactions._pushTransformUndo = (_label, before) => { committed = before; };
    assert.equal(interactions._beginFreeTransform(entity), true);
    const controls = interactions.freeTransform.controls;
    controls.dispatchEvent({ type: 'dragging-changed', value: true });
    entity.mesh.position.y = -2.25;
    controls.dispatchEvent({ type: 'objectChange' });
    assert.equal(entity.position.y, -2.25);
    controls.dispatchEvent({ type: 'dragging-changed', value: false });
    assert.equal(committed[0].position.y, 2, 'the undo snapshot retains the starting height');
    controls.dispose();
    controls.getHelper().removeFromParent();

    scene.api.isFlatlandPresentationActive = () => true;
    scene.api.getFlatlandPresentationMatrix = (_entity, matrix) => matrix;
    interactions._syncPreviewMesh = () => {};
    assert.equal(interactions._beginFreeTransform(entity), true);
    const flatland = interactions.freeTransform;
    flatland.transformObject.position.y -= 1;
    flatland.controls.dispatchEvent({ type: 'objectChange' });
    assert.equal(entity.position.y, -3.25, 'Flatland edits preserve an authored negative height');
    flatland.controls.dispose();
    flatland.controls.getHelper().removeFromParent();
    flatland.flatlandAdapter.proxy.removeFromParent();

    interactions._previewTransformEdit = () => {};
    interactions._raycastHeightPlane = () => new THREE.Vector3(1, -2.26, 3);
    interactions.moveState = { entity, stage: 'vertical', snap: false, undoBefore: [] };
    interactions._applyMovePosition();
    assert.equal(entity.position.y, -2.26);
    interactions.moveState.snap = true;
    interactions._applyMovePosition();
    assert.equal(entity.position.y, -2.5);
});


test('movement-lock batches preflight all targets, persist, undo together and preserve components', async () => {
    const make = (id, data = {}) => ({ id, type: 'core:cube',
        data: { owner: id === 'denied' ? 'other' : 'owner', ...data },
        position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1) });
    const support = make('support');
    const control = make('control', { movementLocked: false, bob: true,
        components: [{ id: 'button', type: 'trigger', properties: { event: 'interact' } }] });
    const denied = make('denied');
    const childMeta = { cid: 'child-file' };
    const child = make('child', { parentDir: 'folder', childId: childMeta.cid });
    let rootCommits = 0;
    const folder = { id: 'folder', children: [childMeta], _commitRoot() { rootCommits++; } };
    const entities = new Map([support, control, denied, child, folder].map(e => [e.id, e]));
    const active = new Set(entities.keys());
    const commits = [];
    const modules = new Map([
        ['core.entities', { api: { get: id => entities.get(id), getAll: () => [...entities.values()] } }],
        ['core.permissions', { api: { can: (action, options) => options.targetOwnerId !== 'other' } }],
        ['core.spaces', { api: { getActiveEntityIds: () => active,
            commitEntityTransform: (...args) => commits.push(args) } }],
        ['core.components', { api: { getInteraction: id => id === control.id ? { label: 'Kick' } : null } }]
    ]);
    const interactions = new WorldInteractions({ modules: { get: id => modules.get(id), emit() {} } });
    const beforeControl = structuredClone(control.data);
    for (const ids of [['support', 'denied'], ['support', 'missing']]) {
        assert.equal(interactions.setEntitiesMovementLocked(ids, true), null);
        assert.equal(support.data.movementLocked, undefined);
    }
    active.delete(control.id);
    assert.equal(interactions.setEntitiesMovementLocked(['support', 'control'], true), null);
    active.add(control.id);
    for (const [ids, locked] of [[[], true], [['support', 'support'], true], [['support'], 'true'],
        [Array.from({ length: 33 }, (_, i) => String(i)), true], [[' '], true]]) {
        assert.throws(() => interactions.setEntitiesMovementLocked(ids, locked));
    }
    assert.equal(commits.length, 0);
    const ids = ['support', 'control', 'child'];
    const result = interactions.setEntitiesMovementLocked(ids, true, 'lock demo');
    assert.ok(result.every(e => e.movementLocked));
    assert.equal(result[1].canInteract, true);
    assert.equal(control.data.bob, true);
    assert.deepEqual(control.data.components, beforeControl.components);
    assert.equal(childMeta.movementLocked, true);
    assert.equal(rootCommits, 1);
    assert.equal(interactions.history.undoStack.length, 1);
    interactions.setEntitiesMovementLocked(ids, true);
    assert.equal(interactions.history.undoStack.length, 1, 'idempotent calls have no history or commits');
    assert.equal(commits.length, 2);
    await interactions.history.undo();
    assert.equal(Object.hasOwn(support.data, 'movementLocked'), false);
    assert.equal(control.data.movementLocked, false);
    assert.equal(Object.hasOwn(childMeta, 'movementLocked'), false);
    assert.deepEqual(commits.at(-2), ['support', { propertyOverrides: { movementLocked: false } }]);
    await interactions.history.redo();
    assert.equal(childMeta.movementLocked, true);
    assert.ok(interactions.inspectActiveWorld({ entityId: support.id }).entities[0].movementLocked);
    assert.ok(interactions.setEntitiesMovementLocked(ids, false).every(e => !e.movementLocked));
});

function objectToolsHarness() {
    const live = new Map(), commits = [], attached = [];
    const state = { owner: 'me', layer: 'personal', allowed: true, spawnCount: 0, failAt: 0, afterSpawn: null };
    const make = (id, data = {}, type = 'core:cube') => {
        const e = { id, type, data: { id, owner: 'me', name: id, ...structuredClone(data) },
            position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1,1,1), mesh: new THREE.Group() };
        if (data.position) e.position.copy(data.position);
        if (data.rotation) e.rotation.set(data.rotation.x, data.rotation.y, data.rotation.z);
        if (data.scale) e.scale.copy(data.scale);
        live.set(id, e); return e;
    };
    const modules = new Map([
        ['core.entities', { api: { get: id => live.get(id), getAll: () => [...live.values()],
            remove: id => live.delete(id), async spawn(type, data, options) {
                state.spawnCount++;
                if (state.spawnCount === state.failAt) return null;
                const e = make(options?.requiredId || data.id, data, type);
                e._deferComponentRuntime = options?.deferComponentRuntime;
                state.afterSpawn?.(e); return e;
            } } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: state.owner }) } }],
        ['core.permissions', { api: { can: (_action, options) => state.allowed && options.targetOwnerId !== 'denied' } }],
        ['core.spaces', { api: { getActiveEntityIds: () => new Set(live.keys()), getActiveLayer: () => state.layer,
            getContext: () => 'personal', commitEntityTransform: (...args) => commits.push(args) } }]
    ]);
    const grid = { modules: { get: id => modules.get(id), emit() {} } };
    const ui = new WorldInteractions(grid);
    return { live, commits, attached, state, make, modules, grid, ui };
}

test('visibility batches preflight, update meshes, persist, and undo/redo one guarded entry', async () => {
    const h = objectToolsHarness(), a = h.make('a'), b = h.make('b');
    h.make('denied', { owner: 'denied' });
    assert.equal(h.ui.setEntitiesVisibility(['a','denied'], false), null);
    assert.equal(a.mesh.visible, true);
    assert.equal(h.commits.length, 0);
    h.ui.setEntitiesVisibility(['a','b'], false);
    assert.equal(a.mesh.visible, false); assert.equal(b.mesh.visible, false);
    assert.equal(h.commits.length, 2);
    h.ui.setEntitiesVisibility(['a','b'], false);
    assert.equal(h.ui.history.undoStack.length, 1);
    const undo = h.ui.inspectWorldHistory().undo;
    await h.ui.applyWorldHistory('undo', undo.entryId, undo.entityIds);
    assert.equal(a.mesh.visible, true); assert.equal(Object.hasOwn(a.data, 'visible'), false);
    assert.equal(h.commits.at(-1)[1].propertyOverrides.visible, true);
    const redo = h.ui.inspectWorldHistory().redo;
    await h.ui.applyWorldHistory('redo', redo.entryId, redo.entityIds);
    assert.equal(b.mesh.visible, false);
});

test('Properties expose only applicable scalars and validate the complete patch before writing', async () => {
    const h = objectToolsHarness(), a = h.make('a', { secretPath: '/private/file', owner: 'me', color: '#123456' });
    a.applyWireframe = () => {}; a.nameTag = { update() {} };
    const inspected = h.ui.inspectEntityProperties('a');
    assert.equal(inspected.schema.showNameTag.type, 'boolean');
    assert.equal(inspected.values.color, '#123456');
    assert.equal(inspected.schema.volume, undefined);
    assert.ok(!JSON.stringify(inspected).includes('secretPath'));
    for (const patch of [{ color: '#ffffff', owner: 'other' }, { opacity: NaN }, { visible: 'false' }, { opacity: 2 }, { color: '#abc' }]) {
        assert.throws(() => h.ui.setEntityProperties('a', patch), /unsupported/);
    }
    assert.equal(h.commits.length, 0); assert.equal(a.data.color, '#123456');
    h.ui.setEntityProperties('a', { color: '#abcdef', visible: false, showNameTag: false, movementLocked: true });
    assert.equal(a.mesh.visible, false); assert.equal(a.data.movementLocked, true);
    await h.ui.history.undo();
    assert.equal(a.data.color, '#123456'); assert.equal(a.data.showNameTag, undefined);
    assert.equal(a.mesh.visible, true);
    const video = h.make('video', { name: 'clip.mp4', mimeType: 'video/mp4' }, 'core:file');
    const schema = h.ui.inspectEntityProperties(video.id).schema;
    assert.equal(schema.volume.maximum, 5); assert.equal(schema.playbackRate.minimum, .1);
    assert.equal(schema.autoplay.type, 'boolean'); assert.equal(schema.showBezel.type, 'boolean');
    h.ui.setEntityProperties(video.id, { volume: 2, autoplay: true, playbackRate: .5 });
    assert.equal(video.data.volume, 2);
    h.state.allowed = false;
    assert.equal(h.ui.setEntityProperties('a', { visible: false }), null);
});

test('guarded history rejects stale entries, mismatched scope, opaque entries, changed permission and layer', async () => {
    const h = objectToolsHarness(); h.make('a');
    h.ui.setEntitiesVisibility(['a'], false);
    const old = h.ui.inspectWorldHistory().undo;
    h.ui.setEntityProperties('a', { opacity: .5 });
    await assert.rejects(h.ui.applyWorldHistory('undo', old.entryId, old.entityIds), /inspect history/);
    const current = h.ui.inspectWorldHistory().undo;
    await assert.rejects(h.ui.applyWorldHistory('undo', current.entryId, [], false), /inspect history/);
    await assert.rejects(h.ui.applyWorldHistory('undo', current.entryId, current.entityIds, true), /inspect history/);
    h.state.allowed = false;
    assert.equal(h.ui.inspectWorldHistory().undo.available, false);
    await assert.rejects(h.ui.applyWorldHistory('undo', current.entryId, current.entityIds), /permissions/);
    h.state.allowed = true; h.state.layer = 'other';
    await assert.rejects(h.ui.applyWorldHistory('undo', current.entryId, current.entityIds), /permissions/);
    h.state.layer = 'personal'; h.state.owner = 'other-profile';
    await assert.rejects(h.ui.applyWorldHistory('undo', current.entryId, current.entityIds), /permissions/);
    h.ui.history.push({ label: 'private module action', undo() {}, redo() {} });
    assert.equal(h.ui.inspectWorldHistory().undo.available, false);
    assert.equal(h.ui.inspectWorldHistory().undo.entryId, undefined);
});

test('history serializes asynchronous callbacks and exposes space targets for budget accounting', async () => {
    const h = objectToolsHarness(); h.make('a');
    let finish, count = 0;
    h.ui.registerWorldUndo({ label: 'components', undo: () => new Promise(resolve => { finish = resolve; count++; }), redo() {} }, { entityIds: ['a'], space: true });
    const entry = h.ui.inspectWorldHistory().undo;
    assert.equal(entry.space, true);
    const pending = h.ui.applyWorldHistory('undo', entry.entryId, entry.entityIds, true);
    assert.equal(h.ui.inspectWorldHistory().busy, true);
    assert.equal(await h.ui.history.undo(), false);
    assert.equal(await h.ui.history.redo(), false);
    assert.equal(h.ui.setEntitiesVisibility(['a'], false), null);
    finish(); await pending; assert.equal(count, 1);
    assert.equal(h.ui.inspectWorldHistory().busy, false);
});

test('assembly inspection includes descendants and complete linked Prefabs, refuses oversized or denied graphs', async () => {
    const h = objectToolsHarness();
    h.make('root', { prefabInstance: { instanceId: 'p', structural: { addedObjectIds: ['added'] } } });
    h.make('member', { prefabLink: { instanceId: 'p' } }); h.make('added');
    h.make('child', { components: [{ id: 'attach', type: 'parent-attachment', properties: { parentObjectId: 'added' } }] });
    assert.deepEqual(h.ui.inspectDuplication(['member']).entityIds, ['added','child','member','root']);
    assert.deepEqual(h.ui.inspectDuplication(['member'], { includeChildren: false }).entityIds, ['added','member','root']);
    h.live.get('child').data.owner = 'denied';
    assert.equal(h.ui.inspectDuplication(['member']).canDuplicate, false);
    await assert.rejects(h.ui.duplicateEntities(['member'], { expectedEntityIds: ['member'] }), /cannot be duplicated/);
    h.live.delete('child');
    await assert.rejects(h.ui.duplicateEntities(['member'], { expectedEntityIds: ['member'] }), /plan changed/);
    for (let i = 0; i < 33; i++) h.make(`child-${i}`, { prefabLink: { instanceId: 'p' } });
    const plan = h.ui.inspectDuplication(['root']);
    assert.equal(plan.canDuplicate, false); assert.equal(plan.limitExceeded, true); assert.ok(plan.entityIds.length <= 32);
});

test('atomic copies remap typed object/component links and preserve external links, then undo/redo the graph', async () => {
    const { ComponentRegistry, cloneComponentInstances } = await import('../src/modules/core/components/ComponentRegistry.js');
    const registry = new ComponentRegistry();
    registry.register({ type: 'linked', version: 1, targets: ['object'], propertySchema: {
        target: { type: 'componentRef', required: false }, external: { type: 'componentRef', required: false }
    } });
    const h = objectToolsHarness();
    h.modules.set('core.components', { api: { listDefinitions: () => registry.list(),
        cloneComponents: list => cloneComponentInstances(list, undefined, registry),
        mapComponentReferences: (c, mapper) => registry.mapReferences(c, mapper),
        getSchemaDiagnostics: (c, options) => registry.diagnostics(c, options),
        attachObject: e => { assert.ok(h.live.size >= 4); h.attached.push(e.id); } } });
    const target = { kind: 'component', scope: 'space', objectId: 'b', componentId: 'b-c', state: 'resolved' };
    h.make('a', { components: [{ id: 'a-c', type: 'linked', properties: { target, external: { ...target, scope: 'external' } } }] });
    h.make('b', { components: [{ id: 'b-c', type: 'linked', properties: {} }] });
    const expectedEntityIds = h.ui.inspectDuplication(['a','b']).entityIds;
    const copies = await h.ui.duplicateEntities(['a','b'], { expectedEntityIds, offset: { x: 2, y: 0, z: 0 } });
    const a = h.live.get(copies.find(e => e.name === 'a').id), b = h.live.get(copies.find(e => e.name === 'b').id);
    assert.notEqual(a.data.components[0].id, 'a-c');
    assert.equal(a.data.components[0].properties.target.objectId, b.id);
    assert.equal(a.data.components[0].properties.target.componentId, b.data.components[0].id);
    assert.equal(a.data.components[0].properties.external.objectId, 'b');
    assert.equal(a.data.components[0].properties.external.componentId, 'b-c');
    assert.equal(a.position.x, 2); assert.equal(h.attached.length, 2);
    const original = structuredClone(a.data);
    const undo = h.ui.inspectWorldHistory().undo;
    await h.ui.applyWorldHistory('undo', undo.entryId, undo.entityIds); assert.equal(h.live.size, 2);
    const redo = h.ui.inspectWorldHistory().redo;
    await h.ui.applyWorldHistory('redo', redo.entryId, redo.entityIds); assert.equal(h.live.size, 4);
    assert.deepEqual(h.live.get(a.id).data, original);
});

for (const scenario of ['spawn failure', 'permission change', 'cancelled']) test(`duplication rolls back all copies on ${scenario}`, async () => {
    const h = objectToolsHarness(); h.make('a'); h.make('b');
    const controller = new AbortController();
    if (scenario === 'spawn failure') h.state.failAt = 2;
    else h.state.afterSpawn = () => { if (scenario === 'cancelled') controller.abort(); else h.state.allowed = false; };
    await assert.rejects(h.ui.duplicateEntities(['a','b'], { expectedEntityIds: ['a','b'] }, { signal: controller.signal }), /copied|changed/);
    assert.deepEqual([...h.live.keys()], ['a','b']); assert.equal(h.ui.history.undoStack.length, 0);
});

test('duplicating attached objects preserves local poses and remaps built-in trigger targets', async () => {
    const { ComponentRegistry, cloneComponentInstances } = await import('../src/modules/core/components/ComponentRegistry.js');
    const { createParentAttachmentComponentDefinition } = await import('../src/modules/core/components/builtins/ParentAttachmentComponent.js');
    const registry = new ComponentRegistry();
    registry.register(createParentAttachmentComponentDefinition()); registry.register(createTriggerComponentDefinition());
    const h = objectToolsHarness();
    h.modules.set('core.components', { api: { listDefinitions: () => registry.list(), cloneComponents: c => cloneComponentInstances(c, undefined, registry),
        mapComponentReferences: (c, mapper) => registry.mapReferences(c, mapper),
        getSchemaDiagnostics: (c, options) => registry.diagnostics(c, options), attachObject() {} } });
    h.make('parent', { position: { x: 5, y: 0, z: 0 }, components: [registry.create('trigger', { actions: [{
        id: 'action', type: 'toggle-component', target: { kind: 'component', scope: 'space', objectId: 'child', componentId: 'child-trigger' }
    }] }, { id: 'parent-trigger' })] });
    h.make('child', { components: [registry.create('parent-attachment', { parentObjectId: 'parent', localY: 2 }, { id: 'attachment' }),
        registry.create('trigger', {}, { id: 'child-trigger' })] });
    const plan = h.ui.inspectDuplication(['parent']);
    const results = await h.ui.duplicateEntities(['parent'], { expectedEntityIds: plan.entityIds, offset: { x: 2, y: 0, z: 0 } });
    const p = h.live.get(results.find(e => e.name === 'parent').id), c = h.live.get(results.find(e => e.name === 'child').id);
    assert.equal(c.data.components[0].properties.parentObjectId, p.id);
    assert.equal(c.data.components[0].properties.localY, 2);
    assert.equal(c.position.x, 7); assert.equal(c.position.y, 2);
    const target = p.data.components[0].properties.actions[0].target;
    assert.equal(target.objectId, c.id); assert.equal(target.componentId, c.data.components[1].id);
    assert.notEqual(p.data.components[0].properties.actions[0].id, 'action');
    // A child copied alone retains its external parent, with a local offset that
    // keeps the requested world translation after the attachment runtime starts.
    const alone = await h.ui.duplicateEntities(['child'], { includeChildren: false, expectedEntityIds: ['child'], offset: { x: 3, y: 0, z: 0 } });
    const child = h.live.get(alone[0].id);
    assert.equal(child.data.components[0].properties.parentObjectId, 'parent');
    assert.equal(child.data.components[0].properties.localX, 3);
});

test('model orientation Properties use the native conversion and guarded undo', async () => {
    const h = objectToolsHarness();
    const model = h.make('model', { name: 'legacy.stl', mimeType: 'model/stl' }, 'core:file');
    model.rotation.x = -Math.PI / 2;
    assert.ok(h.ui.inspectEntityProperties('model').schema.modelUpAxis.separateEdit);
    assert.throws(() => h.ui.setEntityProperties('model', { modelUpAxis: 'z-up', visible: false }), /separately/);
    h.ui.setEntityProperties('model', { modelUpAxis: 'z-up' });
    assert.equal(model.data.modelUpAxis, 'z-up'); assert.equal(model.rotation.x, 0);
    const undo = h.ui.inspectWorldHistory().undo;
    await h.ui.applyWorldHistory('undo', undo.entryId, undo.entityIds);
    assert.equal(model.data.modelUpAxis, undefined); assert.equal(model.rotation.x, -Math.PI / 2);
});

test('Properties labels normalize through native label persistence and guarded history', async () => {
    const h = objectToolsHarness(); const a = h.make('a');
    const schema = h.ui.inspectEntityProperties('a').schema;
    assert.equal(schema.displayLabel.maxLength, 128); assert.equal(schema.rotationSpeed.maximum, 1440);
    assert.throws(() => h.ui.setEntityProperties('a', { displayLabel: 'x'.repeat(129) }), /unsupported/);
    assert.throws(() => h.ui.setEntityProperties('a', { displayLabel: 'A', opacity: .5 }), /separately/);
    h.ui.setEntityProperties('a', { displayLabel: '  Label  ' }); assert.equal(a.data.displayLabel, 'Label');
    const undo = h.ui.inspectWorldHistory().undo;
    assert.equal(undo.available, true);
    await h.ui.applyWorldHistory('undo', undo.entryId, undo.entityIds); assert.equal(a.data.displayLabel, undefined);
});

test('graph redo rolls back when the active layer changes during asynchronous restoration', async () => {
    const h = objectToolsHarness(); h.make('a');
    const [copy] = await h.ui.duplicateEntities(['a'], { expectedEntityIds: ['a'] });
    const undo = h.ui.inspectWorldHistory().undo;
    await h.ui.applyWorldHistory('undo', undo.entryId, undo.entityIds);
    h.state.afterSpawn = () => { h.state.layer = 'other'; };
    const redo = h.ui.inspectWorldHistory().redo;
    await assert.rejects(h.ui.applyWorldHistory('redo', redo.entryId, redo.entityIds), /could not apply/);
    assert.equal(h.live.has(copy.id), false);
    assert.equal(h.ui.history.redoStack.length, 1);
    assert.equal(h.ui.history.busy, false);
});

test('directory copies preserve content metadata and start collapsed', async () => {
    const h = objectToolsHarness();
    const folder = h.make('folder', { expanded: true, children: [{ cid: 'file', name: 'file.txt', hash: 'stored' }] }, 'core:directory');
    const [copied] = await h.ui.duplicateEntities(['folder'], { expectedEntityIds: ['folder'] });
    const data = h.live.get(copied.id).data;
    assert.equal(data.expanded, false); assert.deepEqual(data.children, folder.data.children);
    assert.notEqual(data.children, folder.data.children);
});

test('Properties inspection separates serialized color alpha into schema-compatible scalars', () => {
    const h = objectToolsHarness(); h.make('a', { color: '#11223380' });
    const result = h.ui.inspectEntityProperties('a');
    assert.equal(result.values.color, '#112233'); assert.equal(result.values.opacity, 128/255);
    h.live.get('a').data.opacity = .25;
    assert.equal(h.ui.inspectEntityProperties('a').values.opacity, .25);
});

test('graph history restoration removes partial objects when runtime attachment fails', async () => {
    const h = objectToolsHarness();
    h.modules.set('core.components', { api: { attachObject() { throw new Error('Attachment failed'); } } });
    const snapshots = ['a','b'].map(id => ({ id, type:'core:cube', data:{ id, position:{x:0,y:0,z:0} } }));
    await assert.rejects(h.ui._respawnGraphSnapshots(snapshots), /Attachment failed/);
    assert.equal(h.live.size, 0);
});

for (const direction of ['undo', 'redo']) test(`world mutations refuse overlapping async ${direction} before changing state`, async () => {
    const h = objectToolsHarness(), a = h.make('a');
    let finish;
    const entry = { label: 'async edit', undo() {}, redo() {} };
    entry[direction] = () => new Promise(resolve => { finish = resolve; });
    h.ui.registerWorldUndo(entry, { entityIds: ['a'] });
    if (direction === 'redo') { h.ui.history.undoStack.pop(); h.ui.history.redoStack.push(entry); }
    const pending = h.ui.applyWorldHistory(direction, entry.worldAction.id, ['a']);
    try {
        assert.equal(h.ui.setEntityPresentation('a', { opacity: .5 }), null);
        assert.equal(h.ui.transformEntity('a', { position: { x: 3 } }), null);
        assert.equal(h.ui.renameEntity('a', 'changed'), null);
        assert.equal(h.ui.setEntitiesMovementLocked(['a'], true), null);
        assert.equal(h.ui.removeEntity('a'), false);
        assert.equal(await h.ui.spawnEntityFromData('core:cube', { position: { x: 0, y: 0, z: 0 } }), null);
        await assert.rejects(h.ui.spawnEntityGraphFromData([]), /progress/);
        await assert.rejects(h.ui.history.runMutation(() => h.ui.setEntityPresentation('a', { opacity: .5 })), /progress/);
        assert.equal(a.data.name, 'a');
        assert.equal(a.data.opacity, undefined);
        assert.equal(a.position.x, 0);
        assert.equal(h.commits.length, 0);
    } finally { finish(); await pending; }
    assert.equal(h.ui.history[direction === 'undo' ? 'redoStack' : 'undoStack'].at(-1), entry);
    h.ui.setEntityPresentation('a', { opacity: .25 });
    assert.equal(a.data.opacity, .25);
    assert.equal(h.ui.history.redoStack.length, 0);
});

test('async world tool transaction excludes history and concurrent tools, releases after rejection', async () => {
    const { default: aiDev } = await import('../public/modules/ai-dev/index.js');
    const h = objectToolsHarness(); h.make('a');
    h.ui.setEntitiesVisibility(['a'], false);
    h.modules.set('core.ui', { api: {
        runWorldMutation: work => h.ui.history.runMutation(work),
        inspectWorldHistory: () => h.ui.inspectWorldHistory(),
        applyWorldHistory: (...args) => h.ui.applyWorldHistory(...args)
    } });
    const instance = Object.assign({}, aiDev, { grid: h.grid, sessionOwnerKey: 'me' });
    let finish, entered = 0;
    instance._nativeComponentAction = async () => { entered++; await new Promise(resolve => { finish = resolve; }); throw Error('fixture failure'); };
    const pending = instance._executeSpaceTool('grid_component_action', {});
    const rejected = assert.rejects(pending, /fixture failure/);
    try {
        const entry = h.ui.inspectWorldHistory().undo;
        await assert.rejects(instance._executeSpaceTool('grid_history', { action: 'undo', expectedEntryId: entry.entryId, entityIds: ['a'] }), /history|History|progress/);
        assert.equal(await h.ui.history.undo(), false, 'native undo also waits for tool completion');
        const otherInstance = Object.assign({}, instance);
        await assert.rejects(otherInstance._executeSpaceTool('grid_component_action', {}), /progress/);
        assert.equal(entered, 1);
    } finally { finish(); await rejected; }
    assert.equal(await h.ui.history.undo(), true, 'rejected operation releases its lease');
});

test('successful async mutation commits once before history can undo it', async () => {
    const h = objectToolsHarness(), a = h.make('a');
    h.ui.setEntityPresentation('a', { opacity: .8 });
    let finish;
    const pending = h.ui.history.runMutation(async () => {
        await new Promise(resolve => { finish = resolve; });
        return h.ui.setEntityPresentation('a', { opacity: .4 });
    });
    const before = h.ui.inspectWorldHistory().undo;
    assert.equal(before.available, false);
    await assert.rejects(h.ui.applyWorldHistory('undo', before.entryId, before.entityIds), /inspect history/);
    finish(); await pending;
    assert.equal(a.data.opacity, .4);
    assert.equal(h.ui.history.undoStack.length, 2);
    assert.equal(h.ui.history.redoStack.length, 0);
    await h.ui.history.undo(); assert.equal(a.data.opacity, .8);
    await h.ui.history.undo(); assert.equal(a.data.opacity, undefined);
    await h.ui.history.redo(); assert.equal(a.data.opacity, .8);
    await h.ui.history.redo(); assert.equal(a.data.opacity, .4);
});

for (const fails of [false, true]) test(`interaction tool holds history lease until asynchronous completion (fails=${fails})`, async () => {
    const { default: aiDev } = await import('../public/modules/ai-dev/index.js');
    const h = objectToolsHarness(); h.make('a');
    let finish;
    h.modules.set('core.components', { api: { getInteraction: () => ({ label: 'Interact' }),
        dispatchObjectEvent: () => new Promise((resolve, reject) => { finish = () => {
            h.ui.setEntityPresentation('a', { opacity: .4 });
            if (fails) { h.ui.setEntityPresentation('a', { opacity: 1 }); reject(Error('action rolled back')); }
            else resolve(true);
        }; }) } });
    h.modules.set('core.ui', { api: { runWorldMutation: work => h.ui.history.runMutation(work),
        interactEntity: (...args) => h.ui.interactEntity(...args), inspectActiveWorld: () => ({ entities: [{ id: 'a', canModify: true }] }) } });
    const instance = Object.assign({}, aiDev, { grid: h.grid, sessionOwnerKey: 'me' });
    const pending = instance._executeSpaceTool('grid_interact_entity', { entityId: 'a' });
    const outcome = pending.then(() => 'ok', () => 'failed');
    await new Promise(resolve => setImmediate(resolve));
    try {
        assert.equal(h.ui.history.mutating, true);
        assert.equal(await h.ui.history.undo(), false);
        await assert.rejects(h.ui.history.runMutation(() => {}), /progress/);
    } finally { finish(); await outcome; }
    assert.equal(await outcome, fails ? 'failed' : 'ok');
    assert.equal(h.ui.history.mutating, false);
    assert.equal(h.live.get('a').data.opacity, fails ? 1 : .4);
});


test('user transform edit state is released on finish, cancel, and tool teardown', (t) => {
    const object = makePropertyEditObject('physics-drag-lifetime');
    const harness = createHarness(t, { entities: [object], activeIds: [object.id] });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const original = object.position.clone();
    const before = interactions._beginTransformEdit([object]);
    assert.equal(object._userTransformEdit, true);
    object.position.x += 2;
    interactions._cancelTransformEdit(before);
    assert.equal(object._userTransformEdit, undefined);
    assert.ok(object.position.equals(original), 'cancel restores the starting pose');

    const next = interactions._beginTransformEdit([object]);
    object.position.x += 3;
    interactions._finishTransformEdit(next, { commit: false });
    assert.equal(object._userTransformEdit, undefined);
    assert.equal(object.position.x, original.x + 3, 'finish preserves the edited pose');

    interactions._beginTransformEdit([object]);
    interactions._releaseTransformEdit(object);
    assert.equal(object._userTransformEdit, undefined, 'detaching a tool unpins a plain entity too');
});


test('hierarchy reparenting detaches a bone binding and preserves its world position', t => {
    const host = makeEntity('model', 'core:group'), child = makeEntity('anchor', 'core:group'), next = makeEntity('next', 'core:group');
    for (const entity of [host, child, next]) {
        entity.position = new THREE.Vector3(); entity.rotation = new THREE.Euler(); entity.scale = new THREE.Vector3(1, 1, 1); entity.mesh = new THREE.Group();
    }
    const model = new THREE.Group(), hand = new THREE.Bone(); hand.name = 'Hand'; hand.position.set(2, 3, 4); model.add(hand); host.mesh.add(model);
    registerModelAttachmentSource(host, model, model);
    child.data.components = [{ id: 'binding', type: 'parent-attachment', version: 1, enabled: true,
        properties: { parentObjectId: host.id, parentBone: listModelAttachmentTargets(host)[0].value, localX: 0.5,
            localY: 0, localZ: 0, localRotationX: 0, localRotationY: 0, localRotationZ: 0, localScaleX: 1, localScaleY: 1, localScaleZ: 1 } }];
    const entities = [host, child, next], byId = new Map(entities.map(entity => [entity.id, entity]));
    const harness = createHarness(t, { entities, activeIds: entities.map(entity => entity.id) });
    harness.modulesById.get('core.entities').api.get = id => byId.get(id);
    const after = harness.menu._snapshotWithParent(child, next, harness.menu._captureParentingSnapshot(child));
    assert.equal(after.attachment.properties.parentBone, '');
    assert.equal(after.attachment.properties.localX, 2.5);
    assert.equal(after.attachment.properties.localY, 3);
    assert.notEqual(child.data.components[0].properties.parentBone, '', 'undo snapshot retains the original binding');
});


test('avatar coordinate drafts survive focus changes and live player updates until Apply', t => {
    const entity = makeWorldActionEntity('avatar-self', { type: 'core:avatar', owner: 'self', entityData: { localUser: true, publicKey: 'self' } });
    entity[ACTIVE_AVATAR] = true;
    const h = createHarness(t, { entities: [entity], currentUser: { publicKey: 'self' } });
    h.modulesById.get('core.entities').api.get = () => entity;
    let applied;
    const pane = buildAvatarProperties({ grid: h.grid, _canLocally: () => true,
        transformEntity(id, patch) { applied = patch; entity.position.copy(patch.position); return {}; } }, entity, 'Properties');
    const fields = pane.querySelectorAll('input'), apply = pane.querySelectorAll('button')[0];
    fields[0].value = '9'; fields[0].dispatch('input');
    fields[1].value = '8'; fields[1].dispatch('input');
    entity.position.set(3, 4, 5);
    h.grid.modules.emit('avatar:pose-updated', { entityId: entity.id });
    assert.equal(fields[0].value, '9'); assert.equal(fields[1].value, '8'); assert.equal(fields[2].value, '5');
    apply.dispatch('click'); assert.deepEqual(applied, { position: { x: 9, y: 8, z: 5 } });
    entity.position.x = 6; h.grid.modules.emit('avatar:pose-updated', { entityId: entity.id });
    assert.equal(fields[0].value, '6');
    pane._disposePropertyEdits(); entity.position.x = 7;
    h.grid.modules.emit('avatar:pose-updated', { entityId: entity.id }); assert.equal(fields[0].value, '6');
});


test('Users view retains child objects and bone hierarchy across categories and user-name searches', t => {
    const user = makeEntity('avatar-self', 'core:avatar', { name: 'Alex' });
    const makeChild = (id, type, parent, bone = '') => {
        const child = makeEntity(id, type, { name: id });
        child.data.components = [{ type: 'parent-attachment', properties: { parentObjectId: parent,
            ...(bone ? { parentBone: bone, boneModelObjectId: user.id, boneMode: 'pose' } : {}) } }];
        return child;
    };
    const hips = makeChild('hips', 'core:group', user.id, 'humanoid:hips');
    const finger = makeChild('Index joint', 'core:group', hips.id, 'humanoid:leftIndexProximal');
    const prop = makeChild('Watch.glb', 'core:file', finger.id);
    const unrelated = makeEntity('unrelated', 'core:cube');
    const inactive = makeChild('inactive', 'core:group', user.id);
    const h = createHarness(t, { entities: [prop, finger, hips, user, unrelated, inactive], activeIds: [prop.id, finger.id, hips.id, unrelated.id] });
    h.modulesById.get('core.entities').api.get = id => h.state.entities.find(e => e.id === id);
    h.menu._updatePreferences({ includePlayers: true, includeObjects: false, includeFiles: false, includeOtherEntities: false, includeBones: true });
    const root = h.menu._buildOptions().content; h.document.body.appendChild(root);
    const rows = () => root.querySelectorAll('.objects-menu-row');
    assert.deepEqual(rows().map(row => [row.dataset.entityId, row.dataset.depth]), [[user.id, '0'], [hips.id, '1'], [finger.id, '2'], [prop.id, '3']]);
    const search = root.querySelector('.objects-menu-search'); search.value = 'Alex'; search.dispatch('input');
    assert.equal(rows().length, 4, 'a user-name search keeps descendants with different names');
    search.value = 'Index'; search.dispatch('input');
    assert.deepEqual(rows().map(row => row.dataset.entityId), [user.id, hips.id, finger.id], 'a matching joint retains its user and parent context');
    search.value = ''; search.dispatch('input');
    rows()[0].querySelector('.objects-menu-row-expander').dispatch('click');
    assert.deepEqual(rows().map(row => row.dataset.entityId), [user.id]);
    rows()[0].querySelector('.objects-menu-row-expander').dispatch('click'); assert.equal(rows().length, 4);
    h.menu._updatePreferences({ includeBones: false });
    assert.deepEqual(new Set(rows().map(row => row.dataset.entityId)), new Set([user.id, prop.id]));
    assert.equal(h.state.entities.includes(finger), true, 'display filtering never removes API targets');
});

test('user descendant filtering is cycle-safe and excludes annotations and disabled categories outside user trees', () => {
    const user = makeEntity('user', 'core:avatar', { name: 'User' }), child = makeEntity('child', 'core:group');
    user.data.components = [{ type: 'parent-attachment', properties: { parentObjectId: child.id } }];
    child.data.components = [{ type: 'parent-attachment', properties: { parentObjectId: user.id } }];
    const prefs = { includePlayers: true, includeBones: true };
    assert.equal(filterObjectMenuHierarchy([user, child], prefs).length, 2);
    assert.equal(filterObjectMenuHierarchy([user, child], prefs, { annotations: true }).length, 0);
});


test('manual hierarchy uses source bone sibling order while preserving explicit order and unrelated prop slots', () => {
    const user = makeEntity('rig-user', 'core:avatar');
    const helper = (id, order) => {
        const entity = makeEntity(id, 'core:group');
        entity.data.components = [{ type: 'parent-attachment', properties: { parentObjectId: user.id,
            boneModelObjectId: user.id, parentBone: id } }];
        entity.data.boneAnchorOrigin = { kind: 'anchor', order };
        return entity;
    };
    const arm = helper('Arm', 3), spine = helper('Spine', 1), leg = helper('Leg', 5);
    const prop = makeEntity('prop', 'core:cube');
    prop.data.components = [{ type: 'parent-attachment', properties: { parentObjectId: user.id } }];
    const entities = [user, arm, prop, leg, spine];
    const ids = options => arrangeObjectMenuHierarchy(entities, options).map(row => row.entity.id);
    assert.deepEqual(ids({ boneOrder: true }), [user.id, spine.id, prop.id, arm.id, leg.id]);
    assert.deepEqual(ids({ boneOrder: false }), entities.map(entity => entity.id));
    assert.deepEqual(ids({ boneOrder: true, manualOrder: [arm.id] }), [user.id, arm.id, prop.id, spine.id, leg.id]);
});


function clipboardFallbackHarness(t) {
    let interactions;
    t.after(() => interactions?.destroy());
    const harness = createHarness(t);
    const current = { context: { type: 'home', owner: 'clipboard-user' }, layer: 0, user: 'clipboard-user', allowed: true };
    const notifications = [];
    const spawned = [];
    Object.assign(harness.modulesById.get('core.spaces').api, {
        getContext: () => current.context,
        getActiveLayer: () => current.layer
    });
    harness.modulesById.set('core.users', { api: { getCurrentUser: () => ({ publicKey: current.user }) } });
    harness.modulesById.set('core.permissions', { api: { can: action => action !== 'entity:spawn' || current.allowed } });
    harness.modulesById.get('core.ui').api.showNotification = message => notifications.push(message);
    harness.modulesById.set('core.files', { api: { async spawnFileEntity(file, position, options) {
        spawned.push({ file, position, options });
        return { id: `clipboard-spawn-${spawned.length}` };
    } } });
    interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.init();
    return { ...harness, interactions, current, notifications, spawned };
}

function clipboardNativePaste(win, { files = [], text = '' } = {}) {
    const target = win.content.querySelector('.grid-clipboard-paste-target');
    assert.ok(target, 'the recovery window provides a real editable paste target');
    const handler = target.listeners.get('paste')?.[0];
    assert.equal(typeof handler, 'function');
    return {
        target,
        run: () => handler({
            target,
            clipboardData: {
                files,
                items: files.map(file => ({ kind: 'file', getAsFile: () => file })),
                getData: () => text
            },
            preventDefault() {},
            stopPropagation() {}
        })
    };
}

function deferredClipboardRead() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

test('unavailable, denied and empty clipboard reads open native paste recovery without false failure notifications', async t => {
    for (const [label, clipboard] of [
        ['unavailable', {}],
        ['denied', { async read() { throw new DOMException('denied', 'NotAllowedError'); } }],
        ['empty', { async read() { return []; }, async readText() { return ''; } }]
    ]) {
        await t.test(label, async t => {
            const h = clipboardFallbackHarness(t);
            assert.equal(await h.interactions._pasteFromClipboard({ x: 4, y: 0, z: 9 }, clipboard), 0);
            assert.equal(h.windowManager.windows.size, 1);
            assert.equal(h.windowManager.created.title, 'Paste into Grid');
            assert.ok(h.windowManager.created.content.querySelector('.grid-clipboard-paste-target'));
            assert.deepEqual(h.notifications, [], 'failed access does not claim that clipboard content is empty or unsupported');
            assert.equal(h.spawned.length, 0);
        });
    }
});

test('native recovery pastes files and text through live core.files at the captured world point', async t => {
    const h = clipboardFallbackHarness(t);
    const point = { x: 12, y: 0, z: -7 };
    const pending = deferredClipboardRead();
    const opening = h.interactions._pasteFromClipboard(point, { read: () => pending.promise });
    point.x = 90;
    point.z = 91;
    pending.resolve([]);
    await opening;
    let staleCalls = 0;
    h.modulesById.set('core.files', { api: { spawnFileEntity() { staleCalls++; } } });
    const win = h.windowManager.created;
    const first = new File(['GIF89a'], 'mobile-animation.gif', { type: 'image/gif' });
    const second = new File(['movie'], 'mobile-clip.mov', { type: 'video/quicktime' });
    const calls = [];
    const replacement = { api: { async spawnFileEntity(file, position, options) {
        assert.equal(typeof options.canCommit, 'function');
        assert.equal(options.canCommit(), true, 'the second live service receives current commit authority');
        calls.push({ module: 'second-live', file, position, options });
        return { id: 'second-result' };
    } } };
    h.modulesById.set('core.files', { api: { async spawnFileEntity(file, position, options) {
        assert.equal(typeof options.canCommit, 'function');
        assert.equal(options.canCommit(), true, 'ingest remains authorized before the recovery window closes');
        calls.push({ module: 'first-live', file, position, options });
        h.modulesById.set('core.files', replacement);
        return { id: 'first-result' };
    } } });
    const native = clipboardNativePaste(win, { files: [first, second], text: 'mobile-animation.gif' });
    assert.equal(await native.run(), true);
    assert.equal(staleCalls, 0);
    assert.deepEqual(calls.map(({ module, file, position, options }) => ({ module, file, position, options: { referenceEligible: options.referenceEligible } })), [
        { module: 'first-live', file: first, position: { x: 12, y: 1, z: -7 }, options: { referenceEligible: false } },
        { module: 'second-live', file: second, position: { x: 13.2, y: 1, z: -7 }, options: { referenceEligible: false } }
    ]);
    assert.equal(h.windowManager.windows.size, 0, 'successful ingest closes recovery');
    assert.ok(calls.every(call => call.options.canCommit() === false), 'closed recovery retires commit guards after accepted ingest');
    assert.deepEqual(h.notifications, []);
    await h.interactions._pasteFromClipboard({ x: 2, z: 3 }, {});
    const textPaste = clipboardNativePaste(h.windowManager.created, { text: 'Text from the system Paste menu' });
    assert.equal(await textPaste.run(), true);
    const textCall = calls.at(-1);
    assert.equal(textCall.file.type, 'text/plain');
    assert.equal(await textCall.file.text(), 'Text from the system Paste menu');
    assert.deepEqual(textCall.position, { x: 2, y: 1, z: 3 });
});

test('clipboard recovery ignores late reads and native events across context, layer, profile, world and teardown boundaries', async t => {
    for (const boundary of ['context', 'layer', 'profile', 'world', 'destroy']) {
        await t.test(boundary, async t => {
            const h = clipboardFallbackHarness(t);
            await h.interactions._pasteFromClipboard({ x: 1, z: 2 }, {});
            const win = h.windowManager.created;
            const delayedNativePaste = clipboardNativePaste(win, { text: 'old world content' });
            if (boundary === 'context') {
                h.current.context = { type: 'visiting', owner: 'other-user' };
                h.grid.modules.emit('context:changed', {});
            } else if (boundary === 'layer') {
                h.current.layer = 1;
                h.grid.modules.emit('layer:changed', {});
            } else if (boundary === 'profile') {
                h.current.user = 'replacement-profile';
            } else if (boundary === 'world') h.grid.modules.emit('world:before-replace', {});
            else h.interactions.destroy();
            assert.equal(await delayedNativePaste.run(), false);
            assert.equal(h.spawned.length, 0);
            assert.deepEqual(h.notifications, []);
            if (boundary !== 'profile') assert.equal(h.windowManager.windows.size, 0, 'lifecycle cancellation closes its managed window');
        });
    }
    await t.test('an in-flight programmatic read cannot open or place into a replacement context', async t => {
        const h = clipboardFallbackHarness(t);
        const pending = deferredClipboardRead();
        const result = h.interactions._pasteFromClipboard({ x: 1, z: 2 }, { read: () => pending.promise });
        h.current.context = { type: 'visiting', owner: 'new-world' };
        pending.resolve([{ types: ['text/plain'], async getType() { return new Blob(['stale read'], { type: 'text/plain' }); } }]);
        assert.equal(await result, 0);
        assert.equal(h.windowManager.windows.size, 0);
        assert.equal(h.spawned.length, 0);
    });
});

test('a repeated clipboard request closes the older recovery and invalidates its pending read and callbacks', async t => {
    const h = clipboardFallbackHarness(t);
    const pending = deferredClipboardRead();
    const olderRead = h.interactions._pasteFromClipboard({ x: 50, z: 50 }, { read: () => pending.promise });
    await h.interactions._pasteFromClipboard({ x: 3, z: 4 }, {});
    const first = h.windowManager.created;
    const oldNativePaste = clipboardNativePaste(first, { text: 'obsolete content' });
    await h.interactions._pasteFromClipboard({ x: 5, z: 6 }, {});
    const newest = h.windowManager.created;
    assert.notEqual(newest, first);
    assert.equal(h.windowManager.windows.has(first), false);
    assert.equal(h.windowManager.windows.size, 1);
    pending.resolve([{ types: ['text/plain'], async getType() { return new Blob(['old API result'], { type: 'text/plain' }); } }]);
    assert.equal(await olderRead, 0);
    assert.equal(await oldNativePaste.run(), false);
    assert.equal(h.spawned.length, 0);
    assert.equal(await clipboardNativePaste(newest, { text: 'current content' }).run(), true);
    assert.equal(await h.spawned[0].file.text(), 'current content');
    assert.deepEqual(h.spawned[0].position, { x: 5, y: 1, z: 6 });
    assert.deepEqual(h.notifications, []);
});

test('clipboard recovery rechecks permission and file-service availability before placement and between files', async t => {
    const h = clipboardFallbackHarness(t);
    await h.interactions._pasteFromClipboard({ x: 1, z: 2 }, {});
    const file = new File(['GIF89a'], 'restricted.gif', { type: 'image/gif' });
    const win = h.windowManager.created;
    h.current.allowed = false;
    assert.equal(await clipboardNativePaste(win, { files: [file] }).run(), false);
    assert.equal(h.spawned.length, 0, 'permission changes are rechecked even before the change event arrives');
    h.grid.modules.emit('permissions:changed', {});
    assert.equal(h.windowManager.windows.size, 0);
    h.current.allowed = true;
    await h.interactions._pasteFromClipboard({ x: 1, z: 2 }, {});
    h.modulesById.delete('core.files');
    assert.equal(await clipboardNativePaste(h.windowManager.created, { files: [file] }).run(), false);
    assert.equal(h.spawned.length, 0, 'unloaded file service is not retained by recovery');
    await h.interactions._pasteFromClipboard({ x: 1, z: 2 }, {});
    const firstSpawn = deferredClipboardRead();
    let calls = 0;
    h.modulesById.set('core.files', { api: { spawnFileEntity() { calls++; return firstSpawn.promise; } } });
    const ingest = clipboardNativePaste(h.windowManager.created, { files: [file, file] }).run();
    await Promise.resolve();
    assert.equal(calls, 1);
    h.current.allowed = false;
    h.grid.modules.emit('permissions:changed', {});
    firstSpawn.resolve({ id: 'already-authorized-first-file' });
    await ingest;
    assert.equal(calls, 1, 'revocation stops the batch before the next file is spawned');
});


test('closing clipboard recovery invalidates the commit guard of a deferred file ingest', async t => {
    const h = clipboardFallbackHarness(t);
    await h.interactions._pasteFromClipboard({ x: 9, z: 10 }, {});
    const win = h.windowManager.created;
    const deferred = deferredClipboardRead();
    let canCommit;
    let accepted = 0;
    h.modulesById.set('core.files', { api: { async spawnFileEntity(file, position, options) {
        canCommit = options.canCommit;
        assert.equal(canCommit(), true);
        await deferred.promise;
        if (!canCommit()) return null;
        accepted++;
        return { id: 'late-file' };
    } } });
    const file = new File(['GIF89a'], 'deferred.gif', { type: 'image/gif' });
    const ingest = clipboardNativePaste(win, { files: [file] }).run();
    await Promise.resolve();
    assert.equal(typeof canCommit, 'function');
    win.close();
    assert.equal(canCommit(), false, 'closing the visible paste request withdraws deferred commit authority');
    deferred.resolve();
    assert.equal(await ingest, false);
    assert.equal(accepted, 0);
    assert.deepEqual(h.notifications, []);
});

test('an explicitly cancelled clipboard read does not reopen recovery or report an empty clipboard', async t => {
    const h = clipboardFallbackHarness(t);
    let textReads = 0;
    const result = await h.interactions._pasteFromClipboard({ x: 4, z: 5 }, {
        async read() { throw new DOMException('Paste cancelled', 'AbortError'); },
        async readText() { textReads++; return 'unintended fallback text'; }
    });
    assert.equal(result, 0);
    assert.equal(textReads, 0);
    assert.equal(h.windowManager.windows.size, 0, 'cancelling the compatibility paste dialog does not open another dialog');
    assert.equal(h.spawned.length, 0);
    assert.deepEqual(h.notifications, []);
});

test('Free Transform Shift constrains the current drag from its starting proportions in both views', t => {
    createHarness(t);
    for (const flatland of [false, true]) {
        const canvas = {
            style: {}, addEventListener() {}, removeEventListener() {},
            ownerDocument: { addEventListener() {}, removeEventListener() {} }
        };
        const scene = {
            camera:new THREE.PerspectiveCamera(), scene:new THREE.Scene(), renderer:{ domElement:canvas },
            api:{ isFlatlandPresentationActive:() => flatland, getFlatlandPresentationMatrix:(_, matrix) => matrix }
        };
        const entity = { id:'wide', mesh:new THREE.Object3D(), data:{},
            position:new THREE.Vector3(), rotation:new THREE.Euler(), scale:new THREE.Vector3(4,2,1) };
        entity.mesh.scale.copy(entity.scale);
        const wi = Object.create(WorldInteractions.prototype);
        let commits = 0;
        Object.assign(wi, {
            grid:{ modules:{ get:id => id === 'core.scene' ? scene : null } },
            _beginTransformEdit() {}, _releaseTransformEdit() {}, _syncPreviewMesh() {},
            _buildGizmoHud() {}, _snapshotTransforms:() => [{}], _pushTransformUndo() { commits++; }
        });
        wi._beginFreeTransform(entity);
        const { controls, transformObject } = wi.freeTransform;
        controls.axis = 'X';
        controls.dragging = true;
        transformObject.scale.x = 6;
        controls.dispatchEvent({ type:'objectChange' });
        assert.deepEqual(entity.scale.toArray(), [6,2,1]);
        wi._onFreeTransformKeyDown({ key:'Shift' });
        assert.deepEqual(entity.scale.toArray(), [6,3,1.5]);
        assert.equal(controls.scaleSnap, null);
        assert.ok(controls.rotationSnap && controls.translationSnap);
        wi._onFreeTransformKeyUp({ key:'Shift' });
        assert.deepEqual(entity.scale.toArray(), [6,2,1]);
        wi._onFreeTransformKeyDown({ key:'Shift' });
        controls.dragging = false;
        wi._onFreeTransformKeyUp({ key:'Shift' });
        assert.deepEqual(entity.scale.toArray(), [6,3,1.5]);
        assert.equal(commits,1);
        wi._endFreeTransform();
    }
});

test('right-click parenting uses the clicked anchor, preserves branches, and detaches one child with undo', async t => {
    const objects = ['first','anchor','second','leaf'].map((id,i) => {
        const object = makeEntity(id, 'core:cube', { name:id });
        object.data.components = [];
        object.position = new THREE.Vector3(i * 3, 1, 0);
        object.rotation = new THREE.Euler();
        object.scale = new THREE.Vector3(1,1,1);
        object.mesh = new THREE.Group();
        object.mesh.position.copy(object.position);
        return object;
    });
    const [first,anchor,second,leaf] = objects;
    const h = createHarness(t,{ entities:objects, activeIds:objects.map(e => e.id) });
    const get = id => objects.find(e => e.id === id);
    h.modulesById.get('core.entities').api.get = get;
    const components = {
        addComponent({ id },type,properties) {
            const component = { id:'component-'+id, type, version:1, enabled:true, properties };
            get(id).data.components.push(component);
            return component;
        },
        removeComponent({ id },componentId) {
            const object = get(id);
            object.data.components = object.data.components.filter(c => c.id !== componentId);
            return true;
        }
    };
    h.modulesById.set('core.components', { api:components });
    components.addComponent(leaf,'parent-attachment',{parentObjectId:first.id,localX:9});
    const ui = h.modulesById.get('core.ui');
    const wi = new WorldInteractions(h.grid,h.windowManager);
    ui.worldInteractions = wi;
    ui.objectsMenu = h.menu;
    let denied = false;
    wi._canLocally = () => !denied;
    const select = objects => { wi.selection = new Map(objects.map(entity => [entity.id,{entity}])); };
    const menu = (entity,source='world') => {
        wi._onEntityRightClick({ entityId:entity.id, screenX:20,screenY:30,source });
        return h.contextMenus.at(-1).items;
    };
    const parentItem = entity => menu(entity).find(item => item.label === 'Parent selection to this object');
    select(objects);
    assert.equal(parentItem(leaf).disabled,true, 'cannot move a branch under its own descendant');
    const stale = parentItem(anchor);
    select([first,anchor]);
    assert.equal(await stale.action(),false);
    select(objects);
    const item = parentItem(anchor);
    denied = true;
    assert.equal(await item.action(),false);
    assert.equal(first.data.components.length,0);
    denied = false;
    assert.equal(await parentItem(anchor).action(),true);
    const parentOf = entity => entity.data.components[0]?.properties.parentObjectId;
    assert.deepEqual(objects.map(parentOf),['anchor',undefined,'anchor','first']);
    assert.equal(first.data.components[0].properties.localX,-3);
    assert.equal(second.data.components[0].properties.localX,3);
    assert.equal(wi.history.undoStack.length,1);
    await wi.history.undo();
    assert.deepEqual(objects.map(parentOf),[undefined,undefined,undefined,'first']);
    await wi.history.redo();
    assert.equal(parentOf(first),anchor.id);
    assert.equal(menu(first).some(i => i.label === 'Unparent this object'),true);
    select([first]);
    anchor.position.x += 10;
    const detach = menu(first,'objects-menu').find(i => i.label === 'Unparent');
    assert.equal(await detach.action(),true);
    assert.equal(first.position.x,10);
    assert.deepEqual(objects.map(parentOf),[undefined,undefined,'anchor','first']);
    assert.equal(menu(first).some(i => i.label === 'Unparent'),false);
    await wi.history.undo();
    assert.equal(parentOf(first),anchor.id);
});

test('Flatland order menu supports mixed selections, reset, undo and stale targets', async t => {
    const a = makeEntity('above','core:cube');
    a.data.flatlandOrder = 1;
    const b = makeEntity('normal','core:cube',{});
    const harness = createHarness(t,{entities:[a,b],activeIds:[a.id,b.id]});
    const objects = new Map([[a.id,a],[b.id,b]]);
    harness.modulesById.get('core.entities').api.get = id=>objects.get(id);
    let active = false;
    harness.modulesById.set('core.scene',{api:{isFlatlandPresentationActive:()=>active}});
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id,opts)=>commits.push([id,opts]);
    const wi = new WorldInteractions(harness.grid,harness.windowManager);
    assert.deepEqual(wi._flatlandOrderMenuItems([a]),[]);
    active = true;
    const choices = targets => wi._flatlandOrderMenuItems(targets)[0].submenu;
    assert.deepEqual(choices([a,b]).map(c=>c.checked),[false,false,false]);
    choices([a,b]).find(c=>c.label==='Keep Below').action();
    assert.deepEqual([a.data.flatlandOrder,b.data.flatlandOrder],[-1,-1]);
    await wi.history.undo();
    assert.deepEqual([a.data.flatlandOrder,b.data.flatlandOrder],[1,undefined]);
    assert.equal(commits.at(-1)[1].propertyOverrides.flatlandOrder,0);
    await wi.history.redo();
    assert.deepEqual([a.data.flatlandOrder,b.data.flatlandOrder],[-1,-1]);
    choices([a,b]).find(c=>c.label==='Automatic').action();
    assert.deepEqual([a.data.flatlandOrder,b.data.flatlandOrder],[undefined,undefined]);
    const presentation = () => wi._flatlandOrderMenuItems([a,b])[1].submenu;
    presentation().find(c=>c.label==='Ground').action();
    assert.equal(presentation()[1].checked,true);
    choices([a,b])[0].action();
    choices([a,b])[1].action();
    assert.equal(presentation()[1].checked,true);
    presentation()[0].action();
    assert.equal(commits.at(-1)[1].propertyOverrides.flatlandPresentation,'default');
    await wi.history.undo();
    assert.equal(presentation()[1].checked,true);
    assert.throws(()=>wi.setEntityPresentation(a.id,{flatlandPresentation:'canonical'}),/Invalid presentation/);
    wi.setEntityPresentation(a.id,{flatlandPresentation:'default'});
    assert.deepEqual(presentation().map(c=>c.checked),[false,false]);
    const stale = choices([a,b]).find(c=>c.label==='Keep on Top');
    objects.delete(b.id);
    stale.action();
    assert.equal(a.data.flatlandOrder,undefined);
});

function touchWorld(t, active) {
    const harness = createHarness(t);
    const world = new WorldInteractions(harness.grid, harness.windowManager);
    const notices = [];
    harness.modulesById.set('core.input', { api: {
        bind() {}, on() {}, off() {}, getTouchControls: () => ({ active })
    } });
    const ui = harness.modulesById.get('core.ui');
    ui.api.showNotification = (text, duration, action) => notices.push({ text, duration, action });
    return { harness, world, notices };
}

test('the ground menu undoes and redoes without a keyboard', async (t) => {
    const { harness, world } = touchWorld(t, true);
    const calls = [];
    const open = () => {
        world._onWorldRightClick({ point: { x: 0, y: 0, z: 0 }, screenX: 1, screenY: 1 });
        const { items } = harness.contextMenus.at(-1);
        return ['Undo', 'Redo'].map((verb) => items.find(({ label }) => label?.startsWith(verb)));
    };
    assert.deepEqual(open().map(({ label, disabled }) => [label, disabled]), [['Undo', true], ['Redo', true]]);

    world.history.push({ label: 'move', undo: () => calls.push('undo'), redo: () => calls.push('redo') });
    let [undo, redo] = open();
    assert.deepEqual([undo.label, undo.disabled, redo.disabled], ['Undo move', false, true]);
    await undo.action();
    [undo, redo] = open();
    assert.deepEqual([undo.disabled, redo.label, redo.disabled], [true, 'Redo move', false]);
    await redo.action();
    assert.deepEqual(calls, ['undo', 'redo']);
});

test('deleting by touch offers an undo that never reverses a later edit', async (t) => {
    const { world, notices } = touchWorld(t, true);
    const undone = [];
    const entry = (label) => ({ label, undo: () => undone.push(label), redo() {} });
    world._canLocally = () => true;
    world._deleteEntities = () => { world.history.push(entry('delete')); return true; };
    const target = { id: 'a', type: 'core:cube', data: {} };
    const entities = world.grid.modules.get('core.entities');
    entities.api.get = () => target;

    assert.equal(await world._confirmAndDeleteEntities([target]), true);
    assert.equal(notices[0].text, 'Deleted object');
    assert.equal(notices[0].action.label, 'Undo');
    world.history.push(entry('later edit'));
    notices[0].action.onClick();
    assert.deepEqual(undone, [], 'the later edit stays');
    assert.match(notices.at(-1).text, /changed since/);

    await world.history.undo();
    notices[0].action.onClick();
    await Promise.resolve();
    assert.deepEqual(undone, ['later edit', 'delete']);
});

test('on-screen undo and redo wait while an edit is still held', async (t) => {
    const { harness, world, notices } = touchWorld(t, true);
    const calls = [];
    const entry = (label) => ({ label, undo: () => calls.push(`undo ${label}`), redo: () => calls.push(`redo ${label}`) });
    world.history.push(entry('first'));
    world.history.push(entry('second'));
    await world.history.undo();
    calls.length = 0;

    const button = world._buildGizmoHud({ mode: 'translate', space: 'world' }).el.children
        .find(({ textContent }) => textContent === 'Undo');
    world._offerDeleteUndo(1);
    const notice = notices.at(-1).action;
    world._onWorldRightClick({ point: { x: 0, y: 0, z: 0 }, screenX: 1, screenY: 1 });
    const { items } = harness.contextMenus.at(-1);
    const item = (verb) => items.find(({ label }) => label?.startsWith(verb));
    const presses = [() => button.dispatch('click'), () => notice.onClick(),
        () => item('Undo').action(), () => item('Redo').action()];

    for (const gesture of ['moveState', 'dragState', 'rotateState', 'boxState', '_gizmoUndoBefore']) {
        world[gesture] = {};
        for (const press of presses) {
            await press();
            assert.match(notices.at(-1).text, /Finish the current edit/);
        }
        world[gesture] = null;
    }
    assert.deepEqual(calls, []);
    assert.deepEqual([world.history.undoStack.length, world.history.redoStack.length], [1, 1]);

    await button.dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ['undo first'], 'undo works again once the edit is finished');
});

test('deleting without touch controls shows no undo notice', async (t) => {
    const { world, notices } = touchWorld(t, false);
    world._canLocally = () => true;
    world._deleteEntities = () => true;
    const target = { id: 'a', type: 'core:cube', data: {} };
    world.grid.modules.get('core.entities').api.get = () => target;
    assert.equal(await world._confirmAndDeleteEntities([target]), true);
    assert.deepEqual(notices, []);
});

for (const active of [true, false]) {
    test(`Move and Rotate ${active ? 'open the matching handles on touch' : 'keep the mouse gestures elsewhere'}`, (t) => {
        const { world } = touchWorld(t, active);
        const modes = [];
        const target = {
            id: 'a', data: {}, position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1)
        };
        world._beginFreeTransform = (entity, { mode }) => modes.push(mode);
        world._beginTransformEdit = () => ({});
        world._cancelTransformEdit = () => {};
        world._beginMove(target);
        assert.equal(!!world.moveState, !active);
        world._cancelMove();
        world._beginRotate(target);
        assert.equal(!!world.rotateState, !active);
        world._cancelRotate();
        assert.deepEqual(modes, active ? ['translate', 'rotate'] : []);
    });
}

test('control hints hide and return live, and touch leaves out the Shift tip', (t) => {
    const { harness, world } = touchWorld(t, false);
    world._showModeChip('Moving');
    assert.equal(world._modeChip.style.display, 'block');
    world._applySelectionAppearance({ showControlHints: false });
    assert.equal(world._modeChip.style.display, 'none');
    world._showModeChip('Still moving');
    assert.equal(world._modeChip.style.display, 'none');
    world._applySelectionAppearance({ showControlHints: true });
    assert.equal(world._modeChip.textContent, 'Still moving');
    assert.equal(world._modeChip.style.display, 'block');
    world._hideModeChip();
    world._applySelectionAppearance({ showControlHints: true });
    assert.equal(world._modeChip.style.display, 'none', 'a finished gesture does not bring its tip back');

    const hint = (hud) => hud.el.children.find(({ tagName, textContent }) => tagName === 'SPAN' && textContent.includes('⇧'));
    const controls = { mode: 'rotate', space: 'world' };
    assert.equal(hint(world._buildGizmoHud(controls)).hidden, false);
    world.showControlHints = false;
    assert.equal(hint(world._buildGizmoHud(controls)).hidden, true);
    world.showControlHints = true;
    harness.modulesById.get('core.input').api.getTouchControls = () => ({ active: true });
    const touchHud = world._buildGizmoHud(controls);
    assert.equal(hint(touchHud).hidden, true);
    assert.ok(touchHud.el.children.some(({ textContent }) => textContent === 'Undo'));
});

test('right-clicking a multi-selection saves the whole group through the current inventory', async t => {
    const entities = ['first', 'second'].map(id => makeEntity(id, 'core:cube', { name: id }));
    const harness = createHarness(t, { entities, activeIds: entities.map(e => e.id) });
    harness.modulesById.get('core.entities').api.get = id => entities.find(e => e.id === id);
    harness.modulesById.set('core.inventory', { api: { canCreatePrefab: () => true, createPrefabFromSelection() {} } });
    const world = new WorldInteractions(harness.grid, harness.windowManager);
    for (const entity of entities) world.selection.set(entity.id, { entity });
    world._onEntityRightClick({ entityId: 'second', screenX: 20, screenY: 30, source: 'world' });
    const save = harness.contextMenus.at(-1).items.find(item => item.label === 'Save as Prefab');
    assert.equal(save.disabled, false);
    const calls = [];
    harness.modulesById.set('core.inventory', { api: {
        createPrefabFromSelection: ids => { calls.push(ids); return { name: 'Group' }; }
    } });
    await save.action();
    assert.deepEqual(calls, [['second', 'first']]);
});
