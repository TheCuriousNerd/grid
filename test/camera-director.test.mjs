// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    CameraDirector,
    setLayerAwareRaycasterFromCamera
} from '../src/modules/core/scene/CameraDirector.js';
import {
    CameraComponentRuntime,
    createCameraComponentDefinition
} from '../src/modules/core/components/builtins/CameraComponent.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { consumeTrustedComponentEditorAction } from '../src/modules/core/ui/ComponentEditor.js';

function camera(x = 0) {
    const result = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    result.position.x = x;
    result.updateMatrixWorld(true);
    return result;
}

test('camera director enforces local consent and falls back when the active camera disappears', () => {
    const navigation = camera(0);
    const changes = [];
    const director = new CameraDirector({
        navigationCamera: navigation,
        onCameraChange: (active, state) => changes.push({ active, state })
    });
    const cinematic = camera(10);
    const registration = director.register(Symbol('camera'), {
        id: 'cinematic',
        camera: cinematic,
        activationPolicy: 'timeline',
        priority: 10,
        clear: { mode: 'color', color: '#123456', alpha: 0.5 }
    });

    assert.equal(director.requestActivation('cinematic', { reason: 'timeline' }), false);
    assert.equal(director.getActiveCamera(), navigation);
    assert.match(director.getState().lastRejection.message, /consent/i);

    director.setAutomaticConsent(true);
    assert.equal(director.requestActivation('cinematic', { reason: 'timeline' }), true);
    assert.equal(director.getActiveCamera(), cinematic);
    assert.deepEqual(director.getClearSettings(), {
        mode: 'color', color: '#123456', alpha: 0.5
    });
    assert.equal(director.isNavigationSuspended(), true);

    registration.dispose();
    assert.equal(director.getActiveCamera(), navigation);
    assert.equal(director.getState().activeId, null);
    assert.equal(director.isNavigationSuspended(), false);
    assert.ok(changes.some((entry) => entry.state.reason === 'active-removed'));
});

test('camera director blends compatible projections and cuts safely between projection kinds', () => {
    const navigation = camera(0);
    const director = new CameraDirector({ navigationCamera: navigation });
    director.setAutomaticConsent(true);
    const perspective = camera(10);
    perspective.fov = 90;
    director.register(Symbol('perspective'), {
        id: 'perspective', camera: perspective, activationPolicy: 'timeline'
    });

    assert.equal(director.requestActivation('perspective', {
        reason: 'timeline', blendSeconds: 2
    }), true);
    const blend = director.getActiveCamera();
    assert.equal(blend.isPerspectiveCamera, true);
    assert.notEqual(blend, perspective);
    director.update(1);
    assert.ok(Math.abs(director.getActiveCamera().position.x - 5) < 1e-9);
    assert.ok(Math.abs(director.getActiveCamera().fov - 75) < 1e-9);
    director.update(1);
    assert.equal(director.getActiveCamera(), perspective);

    const orthographic = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 1000);
    orthographic.position.x = 20;
    orthographic.updateMatrixWorld(true);
    director.register(Symbol('ortho'), {
        id: 'ortho', camera: orthographic, activationPolicy: 'timeline'
    });
    director.requestActivation('ortho', { reason: 'timeline', blendSeconds: 1 });
    assert.equal(director.getActiveCamera(), perspective,
        'cross-projection transition begins on a real typed source camera');
    director.update(0.6);
    assert.equal(director.getActiveCamera(), orthographic,
        'cross-projection transition cuts to a real typed target camera');
    director.update(0.4);
    assert.equal(director.getState().blending, false);
});

test('camera director swaps the navigation projection without stealing authored authority', () => {
    const perspective = camera(0);
    const director = new CameraDirector({ navigationCamera: perspective });
    const orthographic = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 1000);
    orthographic.updateMatrixWorld(true);

    assert.equal(director.setNavigationCamera(orthographic), true);
    assert.equal(director.getNavigationCamera(), orthographic);
    assert.equal(director.getActiveCamera(), orthographic);

    const authored = camera(10);
    director.register(Symbol('authored'), {
        id: 'authored', camera: authored, activationPolicy: 'manual'
    });
    assert.equal(director.requestActivation('authored', {
        reason: 'manual', explicit: true
    }), true);
    assert.equal(director.setNavigationCamera(perspective), true);
    assert.equal(director.getActiveCamera(), authored,
        'the viewer-local navigation change remains behind the authored camera');

    assert.equal(director.release({ blendSeconds: 1 }), true);
    director.setNavigationCamera(orthographic);
    director.update(1);
    assert.equal(director.getActiveCamera(), orthographic,
        'an in-flight release lands on the latest navigation projection');
});

test('camera raycasts inherit the active authored camera layer mask', () => {
    const authored = camera(0);
    authored.layers.mask = 0b1010;
    const raycaster = new THREE.Raycaster();
    assert.equal(raycaster.layers.mask, 1);
    assert.equal(setLayerAwareRaycasterFromCamera(
        raycaster,
        new THREE.Vector2(0, 0),
        authored
    ), true);
    assert.equal(raycaster.layers.mask, authored.layers.mask);
    assert.equal(raycaster.camera, authored);
});

test('editor camera authority requires a one-shot action-bound private ticket', () => {
    assert.equal(consumeTrustedComponentEditorAction(
        Object.freeze({}),
        { componentId: 'camera-component', actionName: 'activate' }
    ), null, 'caller-created objects are not editor tickets');

    const claims = new WeakMap();
    const previewTicket = Object.freeze({});
    const activateTicket = Object.freeze({});
    claims.set(previewTicket, {
        componentId: 'camera-component', actionName: 'preview', targetKey: 'object:camera-host'
    });
    claims.set(activateTicket, {
        componentId: 'camera-component', actionName: 'activate', targetKey: 'object:camera-host'
    });
    const grid = { modules: { get: () => null, emit() {} } };
    const manager = new ComponentRuntimeManager(grid, {}, {}, {}, {
        claimTrustedEditorInvocation(ticket, expected) {
            const claim = claims.get(ticket) || null;
            claims.delete(ticket);
            return claim?.componentId === expected.componentId
                && claim?.actionName === expected.actionName
                ? claim
                : null;
        }
    });
    const component = {
        id: 'camera-component', type: 'camera', version: 1, enabled: true, properties: {}
    };
    manager.componentIndex.set(component.id, {
        component,
        definition: {
            actions: {
                activate: {
                    execute(_runtime, _args, context, source) {
                        return context.isTrustedEditorInvocation(source, 'activate');
                    }
                }
            }
        },
        runtime: {},
        host: {
            key: 'object:camera-host',
            target: { kind: 'object', id: 'camera-host' },
            object: { id: 'camera-host' }
        },
        generation: 1,
        destroyed: false,
        lifecycleController: new AbortController()
    });
    manager.setEditorFocus({ kind: 'object', id: 'camera-host' }, component.id);

    assert.equal(manager.invokeComponentAction(component.id, 'activate', {}, {
        kind: 'component-editor',
        componentId: component.id,
        targetKey: 'object:camera-host'
    }), false, 'caller-shaped editor provenance is rejected');
    assert.equal(manager.invokeEditorComponentAction(
        component.id, 'activate', {}, previewTicket
    ), false, 'a preview ticket cannot authorize activate');
    assert.equal(manager.invokeEditorComponentAction(
        component.id, 'activate', {}, activateTicket
    ), true);
    assert.equal(manager.invokeEditorComponentAction(
        component.id, 'activate', {}, activateTicket
    ), false, 'the editor ticket is consumed exactly once');
});

test('camera preview leases restore the prior selection without clobbering later switches', () => {
    const navigation = camera(0);
    const director = new CameraDirector({ navigationCamera: navigation });
    const a = camera(1);
    const b = camera(2);
    director.register(Symbol('a'), { id: 'a', camera: a, activationPolicy: 'manual' });
    director.register(Symbol('b'), { id: 'b', camera: b, activationPolicy: 'manual' });

    director.requestActivation('a', { reason: 'manual', explicit: true });
    const preview = director.beginPreview('b', { explicit: true });
    assert.equal(director.getActiveCamera(), b);
    assert.equal(preview.end(), true);
    assert.equal(director.getActiveCamera(), a);

    const stale = director.beginPreview('b', { explicit: true });
    director.requestActivation('a', { reason: 'manual', explicit: true });
    assert.equal(stale.end(), true);
    assert.equal(director.getActiveCamera(), a,
        'ending a stale preview cannot replace a later local choice');

    const outer = director.beginPreview('b', { explicit: true });
    const inner = director.beginPreview('a', { explicit: true });
    assert.equal(inner.end(), true);
    assert.equal(director.getActiveCamera(), b);
    assert.equal(outer.end(), true);
    assert.equal(director.getActiveCamera(), a,
        'nested preview leases restore in LIFO order');

    const sameCameraStale = director.beginPreview('b', { explicit: true });
    director.requestActivation('a', { reason: 'manual', explicit: true });
    director.requestActivation('b', { reason: 'manual', explicit: true });
    sameCameraStale.end();
    assert.equal(director.getActiveCamera(), b,
        'switching away and back invalidates an older lease by selection revision');
});

test('automatic cameras use deterministic priority only after consent', () => {
    const navigation = camera(0);
    const director = new CameraDirector({ navigationCamera: navigation });
    director.register(Symbol('low'), {
        id: 'low', camera: camera(1), activationPolicy: 'automatic', priority: 1
    });
    director.register(Symbol('high'), {
        id: 'high', camera: camera(2), activationPolicy: 'automatic', priority: 20
    });
    assert.equal(director.getState().activeId, null);
    director.setAutomaticConsent(true);
    assert.equal(director.getState().activeId, 'high');
    director.setAutomaticConsent(false);
    assert.equal(director.getState().activeId, null);
    assert.equal(director.getActiveCamera(), navigation);
});

test('automatic arbitration reacts to late registrations without preempting explicit selections', () => {
    const director = new CameraDirector({ navigationCamera: camera(0) });
    director.setAutomaticConsent(true);
    director.register(Symbol('low'), {
        id: 'low', camera: camera(1), activationPolicy: 'automatic', priority: 1
    });
    assert.equal(director.getState().activeId, 'low');

    director.register(Symbol('late-high'), {
        id: 'late-high', camera: camera(2), activationPolicy: 'automatic', priority: 50
    });
    assert.equal(director.getState().activeId, 'late-high',
        'a higher-priority automatic camera registered after consent wins immediately');

    director.register(Symbol('manual'), {
        id: 'manual', camera: camera(3), activationPolicy: 'manual', priority: -100
    });
    assert.equal(director.requestActivation('manual', {
        reason: 'manual', explicit: true
    }), true);
    director.register(Symbol('later-automatic'), {
        id: 'later-automatic', camera: camera(4), activationPolicy: 'automatic', priority: 100
    });
    assert.equal(director.getState().activeId, 'manual',
        'automatic arbitration cannot replace a live manual selection');

    director.register(Symbol('timeline'), {
        id: 'timeline', camera: camera(5), activationPolicy: 'timeline', priority: -100
    });
    assert.equal(director.requestActivation('timeline', { reason: 'timeline' }), true);
    director.register(Symbol('highest-automatic'), {
        id: 'highest-automatic', camera: camera(6), activationPolicy: 'automatic', priority: 200
    });
    assert.equal(director.getState().activeId, 'timeline',
        'automatic arbitration cannot replace a live timeline selection');
});

test('Camera component registers an object-owned orthographic camera and cleans up safely', () => {
    const navigation = camera(0);
    const director = new CameraDirector({ navigationCamera: navigation });
    const scene = {
        cameraDirector: director,
        renderer: { domElement: { clientWidth: 1600, clientHeight: 800 } }
    };
    const component = {
        id: 'component-camera',
        type: 'camera',
        version: 1,
        enabled: true,
        properties: {
            projection: 'orthographic',
            orthographicSize: 8,
            near: 0.1,
            far: 500,
            clearMode: 'space',
            clearColor: '#000000',
            clearAlpha: 1,
            cullingMask: 3,
            priority: 4,
            activationPolicy: 'manual',
            blendSeconds: 0
        }
    };
    const mesh = new THREE.Object3D();
    mesh.position.set(4, 5, 6);
    mesh.rotation.y = Math.PI / 2;
    mesh.updateMatrixWorld(true);
    const statuses = [];
    const host = { key: 'object:camera-object' };
    const manager = {
        editorFocus: { key: host.key, componentId: component.id }
    };
    let trustedEditorAction = 'preview';
    let trustedEditorSource = Object.freeze({ kind: 'component-editor' });
    const context = {
        component,
        object: { id: 'camera-object', mesh, data: { name: 'Shot A' } },
        target: { kind: 'object', id: 'camera-object' },
        host,
        manager,
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } },
        getComponent: () => component,
        isTrustedEditorInvocation: (source, actionName) =>
            source === trustedEditorSource && actionName === trustedEditorAction,
        setStatus: (...args) => statuses.push(args)
    };
    const runtime = new CameraComponentRuntime(context);
    runtime.start();
    assert.equal(director.list()[0].projection, 'orthographic');
    assert.equal(runtime.camera.left, -8);
    assert.equal(runtime.camera.right, 8);
    assert.deepEqual(runtime.camera.position.toArray(), [4, 5, 6]);
    const definition = createCameraComponentDefinition();
    assert.equal(definition.actions.preview.execute(
        runtime, {}, context, trustedEditorSource
    ), true);
    assert.equal(director.getState().activeId, component.id);
    runtime.setEditorFocused(false);
    assert.equal(director.getState().activeId, null);
    trustedEditorAction = 'activate';
    trustedEditorSource = Object.freeze({ kind: 'component-editor' });
    assert.equal(definition.actions.activate.execute(
        runtime, {}, context, trustedEditorSource
    ), true);
    assert.equal(director.getState().activeId, component.id);
    runtime.release();
    assert.equal(definition.actions.activate.execute(
        runtime, {}, context, { sourceHost: host }
    ), false, 'generic component actions cannot claim explicit local-user consent');
    component.properties.activationPolicy = 'timeline';
    runtime.update(component);
    assert.equal(definition.actions.activate.execute(
        runtime, {}, context, { sourceHost: host }
    ), false, 'scripted timeline-policy activation still requires local consent');
    director.setAutomaticConsent(true);
    assert.equal(definition.actions.activate.execute(
        runtime, {}, context, { sourceHost: host }
    ), true, 'a consented scripted activation may use the authored policy');
    runtime.destroy();
    assert.equal(director.getActiveCamera(), navigation);
    assert.ok(statuses.length > 0);

    assert.equal(definition.replication.runtime.mode, 'local-only');
    assert.equal(definition.targets[0], 'object');
});
