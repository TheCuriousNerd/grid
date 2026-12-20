// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
    BROADCAST_DEFAULTS,
    BroadcastRenderer,
    copyBroadcastCamera,
    normalizeBroadcastOptions
} from '../src/modules/core/scene/BroadcastRenderer.js';
import { CameraDirector } from '../src/modules/core/scene/CameraDirector.js';
import CoreScene from '../src/modules/core/scene/index.js';

function fixture(options = {}) {
    const navigation = new THREE.PerspectiveCamera(75, 4 / 3, 0.1, 1000);
    const director = new CameraDirector({ navigationCamera: navigation });
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#234567');
    const canvasListeners = new Map();
    const canvas = {
        isConnected: true,
        getContext() {},
        ownerDocument: { defaultView: { closed: false } },
        addEventListener(name, handler) { canvasListeners.set(name, handler); },
        removeEventListener(name, handler) {
            if (canvasListeners.get(name) === handler) canvasListeners.delete(name);
        }
    };
    const renderers = [];
    const notifications = [];
    const module = {
        scene, camera: navigation, navigationCamera: navigation,
        cameraDirector: director,
        renderer: {
            xr: { isPresenting: false }, toneMapping: THREE.ACESFilmicToneMapping,
            toneMappingExposure: 1.5, outputColorSpace: THREE.SRGBColorSpace,
            shadowMap: { enabled: true, type: THREE.PCFSoftShadowMap },
            getClearColor(color) { return color.set('#234567'); }
        },
        grid: { modules: { get() { return null; } } }
    };
    const broadcast = new BroadcastRenderer({
        resolveScene: () => module,
        createRenderer: () => {
            const renderer = {
                shadowMap: {}, renderCalls: [], clearCalls: 0,
                setPixelRatio(value) { this.pixelRatio = value; },
                setSize(width, height) { this.size = [width, height]; },
                setClearColor(color, alpha) { this.clearSettings = { color, alpha }; },
                clear() { this.clearCalls++; },
                render(scene, camera) { this.renderCalls.push({ scene, camera }); },
                dispose() { this.disposed = true; },
                forceContextLoss() { this.contextLost = true; }
            };
            renderers.push(renderer);
            return renderer;
        },
        onStateChange: (state) => notifications.push(state),
        ...options
    });
    return { broadcast, module, director, navigation, scene, canvas, canvasListeners,
        renderers, notifications };
}

test('broadcast configuration enforces bounded fixed-resolution output', () => {
    assert.deepEqual(normalizeBroadcastOptions(), BROADCAST_DEFAULTS);
    assert.deepEqual(normalizeBroadcastOptions({ width: 1080, height: 1920, fps: 60 }), {
        width: 1080, height: 1920, fps: 60, transparent: false
    });
    for (const options of [{ width: 3841 }, { height: 0 }, { fps: NaN }, { fps: 61 }, { width: '1920' }]) {
        assert.throws(() => normalizeBroadcastOptions(options), RangeError);
    }
    const f = fixture();
    f.broadcast.start(f.canvas);
    f.broadcast.configure({ width: 1920, height: 1080 });
    assert.deepEqual(f.renderers[0].size, [1920, 1080]);
    assert.equal(f.renderers[0].pixelRatio, 1);
    assert.throws(() => f.broadcast.configure({ width: 4000 }), RangeError);
    assert.equal(f.broadcast.getState().width, 1920, 'failed changes leave last configuration intact');
    assert.throws(() => f.broadcast.configure({ transparent: 'yes' }), TypeError);
});

test('alpha output removes only scene backgrounds, preserving geometry, lighting and the editor presentation', () => {
    const f = fixture();
    const liveSky = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial());
    const flatlandSky = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial());
    const content = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    f.scene.add(liveSky, flatlandSky, content);
    f.module.liveEquirectangularBackground = liveSky;
    f.module.flatlandBackgroundSurface = flatlandSky;
    const background = f.scene.background;
    const environment = f.scene.environment = new THREE.Texture();
    f.broadcast.start(f.canvas, { transparent: true });
    const renderer = f.renderers[0];
    renderer.render = () => {
        assert.equal(f.scene.background, null);
        assert.equal(f.scene.environment, environment, 'reflections/lighting remain shared');
        assert.equal(liveSky.visible, false); assert.equal(flatlandSky.visible, false);
        assert.equal(content.visible, true);
        assert.deepEqual(renderer.clearSettings, { color: '#000000', alpha: 0 });
    };
    assert.equal(f.broadcast.renderFrame(0), true);
    assert.equal(f.scene.background, background);
    assert.equal(liveSky.visible, true); assert.equal(flatlandSky.visible, true);
    assert.equal(f.broadcast.getRetainedState().transparent, true);
    renderer.render = () => { throw new Error('GPU failure'); };
    assert.equal(f.broadcast.renderFrame(40), false);
    assert.equal(f.scene.background, background);
    assert.equal(liveSky.visible, true); assert.equal(flatlandSky.visible, true);
    assert.equal(renderer.clearSettings.alpha, 0);
});

test('alpha output blanks transparently for a removed camera or immersive XR and can return to opaque', () => {
    const f = fixture();
    const registration = f.director.register(Symbol(), { id: 'alpha-camera', camera: new THREE.PerspectiveCamera() });
    f.broadcast.start(f.canvas, { transparent: true, cameraId: 'alpha-camera' });
    registration.dispose();
    assert.equal(f.broadcast.renderFrame(0), false);
    assert.equal(f.renderers[0].clearSettings.alpha, 0);
    assert.equal(f.broadcast.selectCamera(null), true);
    f.module.renderer.xr.isPresenting = true;
    assert.equal(f.broadcast.renderFrame(40), false);
    assert.equal(f.renderers[0].clearSettings.alpha, 0);
    f.module.renderer.xr.isPresenting = false;
    f.broadcast.configure({ transparent: false });
    assert.equal(f.broadcast.renderFrame(80), true);
    assert.equal(f.renderers[0].clearSettings.alpha, 1);
    assert.equal(f.broadcast.getRetainedState().transparent, false);
});

test('camera selection and independent aspect/FOV never activate the editor director', () => {
    const f = fixture();
    const authored = new THREE.PerspectiveCamera(50, 4 / 3, 0.2, 600);
    authored.position.set(1, 2, 3);
    authored.layers.enable(31);
    f.director.register(Symbol(), { id: 'camera-a', camera: authored, label: 'Room A' });
    f.broadcast.start(f.canvas, { cameraId: 'camera-a', width: 1920, height: 1080 });
    assert.equal(f.broadcast.renderFrame(0), true);
    const renderer = f.renderers[0];
    const output = renderer.renderCalls[0].camera;
    assert.notEqual(output, authored);
    assert.equal(output.aspect, 16 / 9);
    assert.equal(output.fov, 50);
    assert.deepEqual(output.position.toArray(), [1, 2, 3]);
    assert.equal(output.layers.isEnabled(31), false);
    assert.equal(authored.layers.isEnabled(31), true);
    assert.equal(authored.aspect, 4 / 3);
    assert.equal(f.director.getActiveCamera(), f.navigation);
    assert.equal(f.director.isNavigationSuspended(), false);
    authored.position.x = 7;
    authored.fov = 42;
    f.broadcast.renderFrame(40);
    assert.equal(output.position.x, 7);
    assert.equal(output.fov, 42);
    assert.equal(renderer.toneMappingExposure, 1.5);
});

test('orthographic output keeps vertical framing and parented world pose without modifying source', () => {
    const source = new THREE.OrthographicCamera(-4, 8, 3, -3, 0.1, 1000);
    const parent = new THREE.Group();
    parent.position.set(10, 0, 0);
    parent.add(source);
    source.position.set(1, 2, 3);
    const output = copyBroadcastCamera(source, 2);
    assert.deepEqual(output.position.toArray(), [11, 2, 3]);
    assert.equal(output.left, -4);
    assert.equal(output.right, 8);
    const portrait = copyBroadcastCamera(source, 0.5, output);
    assert.equal(portrait, output);
    assert.equal(portrait.left, 0.5);
    assert.equal(portrait.right, 3.5);
    assert.equal(source.left, -4);
    assert.equal(source.right, 8);
    assert.equal(source.parent, parent);
    assert.equal(output.parent, null);
});

test('switching cameras keeps one output context; a missing selected camera blanks rather than exposes navigation', () => {
    const f = fixture();
    const first = f.director.register(Symbol(), {
        id: 'camera-a', camera: new THREE.PerspectiveCamera(), label: 'A'
    });
    const second = f.director.register(Symbol(), {
        id: 'camera-b', camera: new THREE.PerspectiveCamera(), label: 'B'
    });
    f.broadcast.start(f.canvas, { cameraId: 'camera-a' });
    f.broadcast.renderFrame(0);
    assert.equal(f.broadcast.selectCamera('camera-b'), true);
    f.broadcast.renderFrame(1);
    assert.equal(f.renderers.length, 1);
    assert.equal(f.renderers[0].renderCalls.length, 2);
    second.dispose();
    assert.equal(f.broadcast.renderFrame(40), false);
    assert.equal(f.renderers[0].clearCalls, 1);
    assert.equal(f.broadcast.getState().cameraId, 'camera-b');
    assert.equal(f.broadcast.getState().cameraAvailable, false);
    assert.equal(f.broadcast.selectCamera('missing'), false);
    assert.equal(f.broadcast.getState().cameraId, 'camera-b');
    first.dispose();
});

test('scene reload can reopen a retained camera before registration, blanking until the same ID returns', () => {
    const f = fixture({ previousState: { ...BROADCAST_DEFAULTS, cameraId: 'late-camera' } });
    const started = f.broadcast.start(f.canvas, { ...BROADCAST_DEFAULTS, cameraId: 'late-camera' });
    assert.equal(started.running, true);
    assert.equal(started.cameraId, 'late-camera');
    assert.equal(started.cameraAvailable, false);
    assert.equal(f.broadcast.renderFrame(0), false);
    assert.equal(f.renderers[0].clearCalls, 1);
    assert.equal(f.renderers[0].renderCalls.length, 0, 'navigation must not leak while waiting');
    assert.throws(() => f.broadcast.start(f.canvas, { cameraId: 'unrelated-missing-camera' }), /unavailable/);
    assert.equal(f.broadcast.getState().cameraId, 'late-camera');
    assert.equal(f.broadcast.getState().running, true, 'an invalid new target leaves the waiting output alive');
    const restored = new THREE.PerspectiveCamera(44, 4 / 3, 0.1, 1000);
    restored.position.set(7, 8, 9);
    f.director.register(Symbol(), { id: 'late-camera', camera: restored });
    assert.equal(f.broadcast.renderFrame(40), true);
    assert.equal(f.broadcast.getState().cameraId, 'late-camera');
    assert.equal(f.broadcast.getState().error, null);
    assert.equal(f.renderers.length, 1, 'late registration reuses the output graphics context');
    assert.deepEqual(f.renderers[0].renderCalls[0].camera.position.toArray(), [7, 8, 9]);
    assert.equal(f.director.getActiveCamera(), f.navigation);
});

test('in-space camera switching requires running output and explicit session consent', () => {
    const f = fixture();
    f.director.register(Symbol(), { id: 'camera-a', camera: new THREE.PerspectiveCamera() });
    assert.equal(f.broadcast.setActionConsent(true), false);
    assert.equal(f.broadcast.selectCamera('camera-a', { source: 'authored' }), false);
    f.broadcast.start(f.canvas);
    assert.equal(f.broadcast.selectCamera('camera-a', { source: 'authored' }), false);
    assert.equal(f.broadcast.setActionConsent(true), true);
    assert.equal(f.broadcast.selectCamera('camera-a', { source: 'authored' }), true);
    f.broadcast.stop();
    assert.equal(f.broadcast.getState().allowAuthoredSwitches, false);
    f.broadcast.start(f.canvas);
    assert.equal(f.broadcast.selectCamera('camera-a', { source: 'authored' }), false);
});

test('broadcast shows the live local avatar while hiding editor helpers, and restores them even after GPU failure', () => {
    const f = fixture();
    const root = new THREE.Group();
    root.visible = false;
    f.scene.add(root);
    const avatar = {
        data: { localUser: true }, mesh: root, _localAvatarOpacity: 0,
        setLocalAvatarOpacity(value) { this._localAvatarOpacity = value; this.mesh.visible = value > 0; }
    };
    f.module.grid.modules.get = (id) => id === 'core.presence' ? { manager: { selfAvatar: avatar } } : null;
    const helper = new THREE.Group(); helper.userData.componentGizmo = true;
    const selection = new THREE.Group(); selection.type = 'SelectionBoxHelper';
    const splat = new THREE.Group(); splat.userData.gridGaussianSplatRenderer = true;
    const normal = new THREE.Group(); normal.visible = false;
    f.scene.add(helper, selection, splat, normal);
    const background = f.scene.background;
    f.broadcast.start(f.canvas);
    f.renderers[0].render = () => {
        assert.equal(avatar.mesh.visible, true);
        assert.equal(avatar._localAvatarOpacity, 1);
        assert.equal(helper.visible, false);
        assert.equal(selection.visible, false);
        assert.equal(splat.visible, false);
        assert.equal(normal.visible, false);
        throw new Error('GPU failure');
    };
    assert.equal(f.broadcast.renderFrame(0), false);
    assert.equal(root.visible, false);
    assert.equal(avatar._localAvatarOpacity, 0);
    assert.equal(helper.visible, true);
    assert.equal(selection.visible, true);
    assert.equal(splat.visible, true);
    assert.equal(normal.visible, false);
    assert.equal(f.scene.background, background);
    assert.match(f.broadcast.getState().error, /rendering failed/);
});

test('frame preparation/restoration runs once per delivered output frame and does not tick simulation', () => {
    let prepare = 0; let restore = 0;
    const f = fixture({ prepareFrame() { prepare++; }, restoreFrame() { restore++; } });
    f.broadcast.start(f.canvas, { fps: 30 });
    assert.equal(f.broadcast.renderFrame(0), true);
    assert.equal(f.broadcast.renderFrame(10), false);
    assert.equal(f.broadcast.renderFrame(33.333), true);
    assert.equal(prepare, 2);
    assert.equal(restore, 2);
    assert.equal(f.broadcast.getState().renderedFrames, 2);
});

test('integer background timer cadence does not halve the requested 60 FPS output', () => {
    const f = fixture();
    f.broadcast.start(f.canvas, { fps: 60 });
    for (let timestamp = 0; timestamp <= 1000; timestamp += 16) f.broadcast.renderFrame(timestamp);
    assert.ok(f.broadcast.getState().renderedFrames >= 58);
    assert.ok(f.broadcast.getState().renderedFrames <= 61);
});

test('XR suspension blanks output and recovers; a closed child stops and releases its context', () => {
    const f = fixture();
    f.module.renderer.xr.isPresenting = true;
    assert.throws(() => f.broadcast.start(f.canvas), /immersive XR/);
    f.module.renderer.xr.isPresenting = false;
    f.broadcast.start(f.canvas);
    f.module.renderer.xr.isPresenting = true;
    assert.equal(f.broadcast.renderFrame(0), false);
    assert.equal(f.renderers[0].clearCalls, 1);
    f.module.renderer.xr.isPresenting = false;
    assert.equal(f.broadcast.renderFrame(40), true);
    assert.equal(f.broadcast.getState().error, null);
    f.canvas.ownerDocument.defaultView.closed = true;
    assert.equal(f.broadcast.renderFrame(80), false);
    assert.equal(f.broadcast.getState().running, false);
    assert.equal(f.renderers[0].disposed, true);
    assert.equal(f.renderers[0].contextLost, true);
    assert.equal(f.canvasListeners.size, 0);
});

test('context loss and destroy revoke output and authored consent; retained state is configuration only', () => {
    const f = fixture();
    f.director.register(Symbol(), { id: 'camera-a', camera: new THREE.PerspectiveCamera() });
    f.broadcast.start(f.canvas, { cameraId: 'camera-a' });
    f.broadcast.setActionConsent(true);
    const retained = f.broadcast.getRetainedState();
    assert.deepEqual(retained, { ...BROADCAST_DEFAULTS, cameraId: 'camera-a' });
    const lost = f.canvasListeners.get('webglcontextlost');
    lost({ preventDefault() {} });
    assert.equal(f.broadcast.getState().running, false);
    assert.equal(f.broadcast.getState().allowAuthoredSwitches, false);
    assert.match(f.broadcast.getState().error, /context was lost/);
    const replacement = fixture({ previousState: retained });
    assert.equal(replacement.broadcast.getState().cameraId, 'camera-a');
    assert.equal(replacement.broadcast.getState().running, false);
    assert.equal(replacement.broadcast.getState().allowAuthoredSwitches, false);
    f.broadcast.destroy();
    assert.throws(() => f.broadcast.start(f.canvas), /destroyed/);
});

test('camera labels resolve renamed entities live without changing registered camera ownership', () => {
    const f = fixture();
    f.director.register(Symbol(), {
        id: 'camera-a', label: 'Old name', camera: new THREE.PerspectiveCamera(),
        metadata: { target: { type: 'object', id: 'object-a' } }
    });
    f.module.grid.modules.get = (id) => id === 'core.entities'
        ? { api: { get: () => ({ data: { name: 'New name' } }) } } : null;
    assert.equal(f.broadcast.listCameras()[0].label, 'New name');
    assert.equal(f.director.getCameraDescriptor('camera-a').label, 'Old name');
});

test('the scene renders broadcast after scheduled simulation and restores the editor pre-render seam', () => {
    const order = [];
    const navigation = new THREE.PerspectiveCamera();
    const scene = new THREE.Scene();
    let revision = 0;
    const module = {
        scene, camera: navigation, navigationCamera: navigation,
        renderer: { render() { order.push(`editor:${revision}`); } },
        broadcastRenderer: { renderFrame() { order.push(`broadcast:${revision}`); } },
        flatlandPresentationManager: { applyAll() { order.push('editor-presentation'); } },
        grid: {
            modules: {
                get(id) {
                    return id === 'core.components' ? { api: {
                        runScheduledRenderFrame(render) {
                            revision = 1;
                            order.push('scheduled-components');
                            render({ delta: 0.016 });
                            return true;
                        }
                    } } : null;
                },
                emit(name, data) {
                    assert.equal(name, 'scene:before-render');
                    assert.equal(data.camera, navigation);
                    order.push('editor-camera-event');
                }
            }
        }
    };
    assert.equal(CoreScene.api.renderFrame.call(module, 0.016), true);
    assert.deepEqual(order, [
        'scheduled-components', 'broadcast:1', 'editor-presentation',
        'editor-camera-event', 'editor:1'
    ]);
});

test('entity/presence chrome is excluded from output and survives the pass unchanged', () => {
    const f = fixture();
    const tag = new THREE.Sprite();
    const nameLabel = new THREE.Sprite();
    const qualityIndicator = new THREE.Group();
    const gazeRay = new THREE.Group();
    f.scene.add(tag, nameLabel, qualityIndicator, gazeRay);
    f.module.grid.modules.get = (id) => id === 'core.entities' ? { api: {
        getAll: () => [{ nameTag: { sprite: tag }, nameLabel, qualityIndicator, gazeRay }]
    } } : null;
    f.broadcast.start(f.canvas);
    f.renderers[0].render = () => {
        for (const object of [tag, nameLabel, qualityIndicator, gazeRay]) assert.equal(object.visible, false);
    };
    assert.equal(f.broadcast.renderFrame(0), true);
    for (const object of [tag, nameLabel, qualityIndicator, gazeRay]) assert.equal(object.visible, true);
});

test('a failed camera preparation still restores presentation and cannot break the editor render loop', () => {
    let restored = 0;
    const f = fixture({
        prepareFrame() { throw new Error('stale dependency'); },
        restoreFrame() { restored++; }
    });
    f.broadcast.start(f.canvas);
    assert.equal(f.broadcast.renderFrame(0), false);
    assert.equal(restored, 1);
    assert.equal(f.renderers[0].clearCalls, 1);
    assert.match(f.broadcast.getState().error, /rendering failed/);
});

test('unknown GPU environment textures fail with an actionable bounded error and preserve the alpha/editor state', () => {
    const f = fixture();
    const foreignTarget = new THREE.WebGLRenderTarget(32, 16);
    f.scene.environment = foreignTarget.texture;
    const background = f.scene.background;
    f.broadcast.start(f.canvas, { transparent: true });
    assert.equal(f.broadcast.renderFrame(0), false);
    assert.match(f.broadcast.getState().error, /renderer-owned texture has no broadcast capture source/);
    assert.equal(f.scene.environment, foreignTarget.texture);
    assert.equal(f.scene.background, background);
    assert.equal(f.renderers[0].clearSettings.alpha, 0);
    assert.equal(f.renderers[0].renderCalls.length, 0);
    f.broadcast.stop(); foreignTarget.dispose();
});
