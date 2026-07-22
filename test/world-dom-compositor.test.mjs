import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
    WORLD_DOM_PORTAL_RENDER_ORDER,
    WorldDomCompositor
} from '../src/modules/core/scene/WorldDomCompositor.js';
import CoreScene, {
    styleWorldRendererCanvas
} from '../src/modules/core/scene/index.js';

test('world renderer styling preserves CSS size independently from its Retina buffer', () => {
    const canvas = {
        style: {
            width: '800px',
            height: '600px'
        },
        width: 1600,
        height: 1200
    };

    assert.equal(styleWorldRendererCanvas(canvas), true);
    assert.equal(canvas.style.width, '800px');
    assert.equal(canvas.style.height, '600px');
    assert.equal(canvas.width, 1600);
    assert.equal(canvas.height, 1200);
    assert.equal(canvas.style.position, 'fixed');
    assert.equal(canvas.style.pointerEvents, 'none');
});

test('world DOM portals share a transparent depth material and preserve full matrices', () => {
    const scene = new THREE.Scene();
    const manager = new WorldDomCompositor(scene);
    const matrix = new THREE.Matrix4().set(
        0.012, 0.003, 0, 4,
        0.002, 0.009, 0, 3,
        0, 0, 0.01, -7,
        0, 0, 0, 1
    );
    const first = manager.createSurface({
        matrix,
        width: 260,
        height: 180,
        radius: 6
    });
    const second = manager.createSurface({ width: 120, height: 80, radius: 10 });

    assert.equal(manager.size, 2);
    assert.equal(first.mesh.parent, scene);
    assert.equal(first.mesh.material, second.mesh.material);
    assert.equal(first.mesh.material, manager.material);
    assert.equal(manager.material.blending, THREE.NoBlending);
    assert.equal(manager.material.transparent, false,
        'the portal stays in Three opaque render list despite writing zero alpha');
    assert.equal(manager.material.depthTest, true);
    assert.equal(manager.material.depthWrite, true);
    assert.equal(manager.material.colorWrite, true);
    assert.equal(manager.material.toneMapped, false);
    assert.match(manager.material.fragmentShader, /gl_FragColor = vec4\(0\.0\)/);

    assert.equal(first.mesh.matrixAutoUpdate, false);
    assert.deepEqual(first.mesh.matrix.elements, matrix.elements,
        'the CSS-compatible matrix is copied without TRS decomposition');
    assert.equal(first.mesh.renderOrder, WORLD_DOM_PORTAL_RENDER_ORDER);
    assert.ok(first.mesh.renderOrder < 0);
    assert.equal(first.mesh.frustumCulled, false);
    assert.equal(first.mesh.castShadow, false);
    assert.equal(first.mesh.receiveShadow, false);
    assert.equal(first.mesh.layers.mask, -1,
        'every active camera layer sees the local portal');
    const intersections = [];
    first.mesh.raycast(new THREE.Raycaster(), intersections);
    assert.deepEqual(intersections, []);

    first.mesh.geometry.computeBoundingBox();
    assert.equal(first.mesh.geometry.boundingBox.min.x, -130);
    assert.equal(first.mesh.geometry.boundingBox.max.x, 130);
    assert.equal(first.mesh.geometry.boundingBox.min.y, -90);
    assert.equal(first.mesh.geometry.boundingBox.max.y, 90);
    assert.ok(first.mesh.geometry.getAttribute('position').count > 4,
        'rounded portals use an actual curved boundary for framebuffer MSAA');

    manager.destroy();
});

test('surface updates replace only changed geometry and retain requested visibility', () => {
    const scene = new THREE.Scene();
    const manager = new WorldDomCompositor(scene);
    const handle = manager.createSurface({ width: 100, height: 60, radius: 8 });
    const initialGeometry = handle.mesh.geometry;
    let initialGeometryDisposals = 0;
    initialGeometry.addEventListener('dispose', () => initialGeometryDisposals++);
    const matrix = new THREE.Matrix4().makeShear(0.2, 0.1, 0, 0, 0, 0)
        .setPosition(3, 4, 5);

    assert.equal(handle.update({ matrix, visible: false }), true);
    assert.equal(handle.mesh.geometry, initialGeometry,
        'transform-only updates do not churn GPU geometry');
    assert.deepEqual(handle.mesh.matrix.elements, matrix.elements);
    assert.equal(handle.visible, false);
    assert.equal(handle.mesh.visible, false);

    assert.equal(handle.update({ width: 160, height: 40, radius: 99, visible: true }), true);
    assert.notEqual(handle.mesh.geometry, initialGeometry);
    assert.equal(initialGeometryDisposals, 1);
    assert.equal(handle.width, 160);
    assert.equal(handle.height, 40);
    assert.equal(handle.radius, 20, 'corner radius is clamped to the shortest half-axis');
    assert.equal(handle.mesh.visible, true);

    manager.destroy();
});

test('manual and scoped suspensions compose without losing surface visibility', () => {
    const scene = new THREE.Scene();
    const manager = new WorldDomCompositor(scene);
    const visible = manager.createSurface({ visible: true });
    const hidden = manager.createSurface({ visible: false });

    const releaseFirst = manager.suspend();
    const releaseSecond = manager.suspend();
    assert.equal(manager.suspended, true);
    assert.equal(visible.mesh.visible, false);
    assert.equal(hidden.mesh.visible, false);
    assert.equal(releaseFirst(), true);
    assert.equal(releaseFirst(), false, 'a scoped release is idempotent');
    assert.equal(manager.suspended, true);
    assert.equal(releaseSecond(), true);
    assert.equal(manager.suspended, false);
    assert.equal(visible.mesh.visible, true);
    assert.equal(hidden.mesh.visible, false);

    assert.equal(manager.setSuspended(true), true);
    visible.update({ visible: false });
    hidden.update({ visible: true });
    assert.equal(hidden.mesh.visible, false,
        'updates retain requested visibility while XR suspension is active');
    assert.equal(manager.setSuspended(false), false);
    assert.equal(visible.mesh.visible, false);
    assert.equal(hidden.mesh.visible, true);

    manager.destroy();
});

test('surface and manager destruction are idempotent and dispose owned resources', () => {
    const scene = new THREE.Scene();
    const manager = new WorldDomCompositor(scene);
    const first = manager.createSurface({ width: 40, height: 30, radius: 4 });
    const second = manager.createSurface();
    let firstGeometryDisposals = 0;
    let secondGeometryDisposals = 0;
    let materialDisposals = 0;
    first.mesh.geometry.addEventListener('dispose', () => firstGeometryDisposals++);
    second.mesh.geometry.addEventListener('dispose', () => secondGeometryDisposals++);
    manager.material.addEventListener('dispose', () => materialDisposals++);

    assert.equal(first.destroy(), true);
    assert.equal(first.destroy(), false);
    assert.equal(first.destroyed, true);
    assert.equal(first.mesh.parent, null);
    assert.equal(firstGeometryDisposals, 1);
    assert.equal(manager.size, 1);

    assert.equal(manager.destroy(), true);
    assert.equal(manager.destroy(), false);
    assert.equal(second.destroyed, true);
    assert.equal(second.mesh.parent, null);
    assert.equal(secondGeometryDisposals, 1);
    assert.equal(materialDisposals, 1);
    assert.equal(manager.createSurface(), null);
});

test('camera capture suspends portals and synchronously restores the visible frame', (t) => {
    const scene = new THREE.Scene();
    const manager = new WorldDomCompositor(scene);
    const portal = manager.createSurface({ visible: true });
    const source = { width: 1280, height: 720 };
    const draws = [];
    const outputContext = {
        fillStyle: '',
        imageSmoothingEnabled: false,
        imageSmoothingQuality: '',
        fillRect(...args) { draws.push(['fill', ...args]); },
        drawImage(...args) { draws.push(['image', ...args]); }
    };
    const previousDocument = globalThis.document;
    globalThis.document = {
        createElement(tag) {
            assert.equal(tag, 'canvas');
            return {
                width: 0,
                height: 0,
                getContext(type, options) {
                    assert.equal(type, '2d');
                    assert.deepEqual(options, { alpha: false });
                    return outputContext;
                }
            };
        }
    };
    t.after(() => {
        manager.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const portalStates = [];
    const camera = new THREE.PerspectiveCamera();
    const harness = {
        scene,
        camera,
        renderer: { domElement: source },
        worldDomCompositor: manager,
        postProcessManager: {
            setCamera(value) { assert.equal(value, camera); },
            render() { portalStates.push(portal.mesh.visible); }
        }
    };

    const output = CoreScene.api.captureCameraFrame.call(harness, {
        width: 320,
        height: 180
    });
    assert.equal(output.width, 320);
    assert.equal(output.height, 180);
    assert.deepEqual(portalStates, [false, true],
        'capture is portal-free and redraws the ordinary composite before returning');
    assert.equal(manager.suspended, false);
    assert.equal(portal.mesh.visible, true);
    assert.equal(draws.filter(([kind]) => kind === 'image').length, 1);

    source.width = 0;
    assert.equal(CoreScene.api.captureCameraFrame.call(harness), null);
    assert.deepEqual(portalStates, [false, true, false, true],
        'an early return still resumes portals and performs the visible redraw');
    assert.equal(manager.suspended, false);
    assert.equal(portal.mesh.visible, true);
});

test('camera capture resumes portals and redraws after a render failure', () => {
    const scene = new THREE.Scene();
    const manager = new WorldDomCompositor(scene);
    const portal = manager.createSurface({ visible: true });
    const camera = new THREE.PerspectiveCamera();
    const portalStates = [];
    let renders = 0;
    const harness = {
        scene,
        camera,
        renderer: { domElement: { width: 1280, height: 720 } },
        worldDomCompositor: manager,
        postProcessManager: {
            setCamera() {},
            render() {
                renders++;
                portalStates.push(portal.mesh.visible);
                if (renders === 1) throw new Error('capture render failed');
            }
        }
    };

    assert.throws(
        () => CoreScene.api.captureCameraFrame.call(harness),
        /capture render failed/
    );
    assert.deepEqual(portalStates, [false, true],
        'the failure propagates only after the ordinary portal composite is restored');
    assert.equal(manager.suspended, false);
    assert.equal(portal.mesh.visible, true);
    manager.destroy();
});

test('the scene render seam suspends portals only while XR is presenting', () => {
    const scene = new THREE.Scene();
    const manager = new WorldDomCompositor(scene);
    const portal = manager.createSurface({ visible: true });
    const camera = new THREE.PerspectiveCamera();
    const renderer = { xr: { isPresenting: true } };
    const seamStates = [];
    const renderStates = [];
    const harness = {
        scene,
        camera,
        renderer,
        worldDomCompositor: manager,
        postProcessManager: {
            setCamera(value) { assert.equal(value, camera); },
            render() { renderStates.push(portal.mesh.visible); }
        },
        grid: {
            modules: {
                get() { return null; },
                emit(event) {
                    if (event === 'scene:before-render') {
                        seamStates.push(portal.mesh.visible);
                    }
                }
            }
        }
    };

    CoreScene.api.renderFrame.call(harness, 1 / 60);
    assert.equal(manager.suspended, true);
    renderer.xr.isPresenting = false;
    CoreScene.api.renderFrame.call(harness, 1 / 60);

    assert.deepEqual(seamStates, [false, true],
        'portal visibility is settled before portal owners synchronize at the seam');
    assert.deepEqual(renderStates, [false, true]);
    assert.equal(manager.suspended, false);
    assert.equal(portal.mesh.visible, true);
    manager.destroy();
});
