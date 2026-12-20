// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import WebXRModule, {
    WEBXR_WIDGET_ID,
    WEBXR_WIDGET_KIND
} from '../src/modules/core/webxr/index.js';
import { XRInteractionManager } from '../src/modules/core/webxr/XRInteractionManager.js';

test('panel-owned selects and squeezes never reach world edits, even when the panel hides', () => {
    const source = { targetRayMode: 'tracked-pointer', handedness: 'left' };
    let activated = 0;
    const panel = {
        handleSelectStart: () => true,
        handleSelect: () => { activated++; return true; },
        handleSelectEnd: () => true,
        hitTest: () => ({})
    };
    const manager = new XRInteractionManager({ grid: {}, session: { visibilityState: 'visible' },
        referenceSpace: {}, transformGestures: {}, panel });
    manager._beginGrab = () => assert.fail('UI grip reached world edit');
    manager._activateFromRay = () => assert.fail('UI select reached world activation');
    const event = { inputSource: source, frame: {} };
    assert.equal(manager.handleSelectStart(event), true);
    assert.equal(manager.handleSelect(event), true);
    manager.panel = null; // completed action hid or destroyed the panel
    assert.equal(manager.handleSelectEnd(event), true);
    assert.equal(activated, 1);
    manager.panel = panel;
    assert.equal(manager.handleSqueezeStart(event), true);
    manager.panel = null;
    assert.equal(manager.handleSqueeze(event), true);
    assert.equal(manager.handleSqueezeEnd(event), true);
    manager.destroy();
});

test('system UI cancels an object grab synchronously even if no more XR frames arrive', () => {
    const listeners = new Map();
    const session = { visibilityState: 'visible',
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: type => listeners.delete(type) };
    const manager = new XRInteractionManager({ grid: {}, session,
        referenceSpace: {}, transformGestures: {} }).start();
    const source = {};
    manager.activeGrabs.set(source, {});
    manager._endGrab = (input, options) => {
        assert.equal(input, source);
        assert.equal(options.cancel, true);
        manager.activeGrabs.delete(input);
    };
    session.visibilityState = 'visible-blurred';
    listeners.get('visibilitychange')();
    assert.equal(manager.activeGrabs.size, 0);
    manager.destroy();
    assert.equal(listeners.size, 0);
});

class FakeButton {
    constructor() {
        this.tagName = 'BUTTON';
        this.attributes = new Map();
        this.listeners = new Map();
        this.dataset = {};
        this.className = '';
        this.disabled = false;
        this.title = '';
        this.innerHTML = '';
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    addEventListener(name, handler) {
        this.listeners.set(name, handler);
    }
}

test('the WebXR module action uses a registered Grid icon token', () => {
    let action = null;
    let owner = null;
    let toggleCalls = 0;
    let disposeCalls = 0;
    const disposers = [];
    const instance = {
        ...WebXRModule,
        api: {
            toggle: async () => { toggleCalls++; return true; }
        },
        _moduleActionRegistered: false
    };
    const grid = {
        moduleId: 'core.webxr',
        modules: {
            get: (id) => id === 'core.ui' ? {
                api: {
                    listModuleActions: () => [],
                    registerModuleAction(definition, options) {
                        action = definition;
                        owner = options.owner;
                        return () => { disposeCalls++; };
                    }
                }
            } : null
        }
    };
    const ctx = { use: (disposer) => disposers.push(disposer) };

    assert.equal(WebXRModule._registerModuleAction.call(instance, grid, ctx), true);
    assert.equal(action.icon, 'grid:gamepad');
    assert.equal(owner, 'core.webxr');
    assert.equal(action.run(), true);
    assert.equal(toggleCalls, 1);
    assert.equal(disposers.length, 1);
    disposers[0]();
    assert.equal(instance._moduleActionRegistered, false);
    assert.equal(disposeCalls, 1);
});

test('the managed WebXR widget directly toggles immersion and reflects session state', (t) => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        createElement(tag) {
            assert.equal(tag, 'button');
            return new FakeButton();
        }
    };
    t.after(() => { globalThis.document = previousDocument; });

    let registration = null;
    let created = null;
    let toggleCalls = 0;
    let hidden = 0;
    const disposers = [];
    const ui = {
        registerWidgetKind(kind, builder, options) {
            registration = { kind, builder, options };
            return () => {};
        },
        createWidget(options) {
            created = options;
            const definition = registration.builder();
            const widget = { ...options, hide() { hidden++; } };
            definition.onCreate(widget);
            widget.definition = definition;
            return widget;
        },
        getWidget() { return null; }
    };
    const status = {
        available: true,
        enabled: true,
        secureContext: true,
        supported: true,
        checkingSupport: false,
        presenting: false
    };
    const instance = {
        ...WebXRModule,
        api: {
            getStatus: () => ({ ...status }),
            toggle: async () => { toggleCalls++; return true; }
        },
        _launcherKindRegistered: false,
        _launcherWidget: null,
        _launcherButton: null,
        _launcherDrag: null,
        _launcherDragListeners: null,
        _suppressLauncherClick: false
    };
    const grid = {
        moduleId: 'core.webxr',
        modules: { get: (id) => id === 'core.ui' ? { api: ui } : null }
    };
    const ctx = { use: (disposer) => disposers.push(disposer) };

    assert.equal(WebXRModule._registerLauncherWidget.call(instance, grid, ctx), true);
    assert.equal(registration.kind, WEBXR_WIDGET_KIND);
    assert.equal(registration.options.owner, 'core.webxr');
    assert.equal(registration.options.configurable, true);
    assert.equal(registration.options.defaultVisible, !!globalThis.navigator?.xr);
    assert.deepEqual(created, {
        id: WEBXR_WIDGET_ID,
        kind: WEBXR_WIDGET_KIND,
        params: {}
    });
    assert.equal(disposers.length, 1);

    const { definition } = instance._launcherWidget;
    assert.equal(definition.chrome, 'bare');
    assert.equal(definition.width, 48);
    // No slot of its own: it ships stacked behind the Flatland button.
    assert.equal(definition.cornerSlot, undefined);
    assert.equal(definition.groupLeadId, 'core.ui:flatland-toggle');
    assert.equal(definition.content.attributes.get('aria-label'), 'Enter WebXR');
    assert.equal(definition.content.attributes.get('aria-disabled'), 'false');
    assert.equal(definition.content.attributes.get('aria-pressed'), 'false');
    definition.content.listeners.get('click')({});
    assert.equal(toggleCalls, 1);

    status.presenting = true;
    WebXRModule._syncLauncher.call(instance);
    assert.equal(definition.content.dataset.state, 'presenting');
    assert.equal(definition.content.attributes.get('aria-label'), 'Exit WebXR');
    assert.equal(definition.content.attributes.get('aria-pressed'), 'true');
    assert.equal(definition.content.disabled, false);
    assert.equal(definition.content.attributes.get('aria-disabled'), 'false');

    status.presenting = false;
    status.supported = false;
    WebXRModule._syncLauncher.call(instance);
    assert.equal(definition.content.dataset.state, 'unavailable');
    assert.equal(
        definition.content.attributes.get('aria-label'),
        'Immersive WebXR is unavailable on this device'
    );
    assert.equal(definition.content.disabled, false,
        'native disabled must stay off so the unavailable launcher still receives drag events');
    assert.equal(definition.content.attributes.get('aria-disabled'), 'true');
    let prevented = 0;
    definition.content.listeners.get('click')({
        preventDefault() { prevented++; },
        stopPropagation() {}
    });
    assert.equal(prevented, 1);
    assert.equal(toggleCalls, 1, 'an unavailable launcher remains non-actionable when clicked');

    definition.contextMenuItems(instance._launcherWidget)[0].action();
    assert.equal(hidden, 1);
});

test('a restored WebXR widget survives a core UI reload without duplicate registration', () => {
    let syncs = 0;
    const restored = { id: WEBXR_WIDGET_ID };
    const grid = {
        modules: {
            get(id) {
                if (id !== 'core.ui') return null;
                return {
                    api: {
                        getWidget: () => restored,
                        registerWidgetKind() { assert.fail('restored kind must be reused'); },
                        createWidget() { assert.fail('restored widget must be reused'); }
                    }
                };
            }
        }
    };
    const instance = {
        _launcherKindRegistered: false,
        _launcherWidget: null,
        _syncLauncher() { syncs++; }
    };

    assert.equal(WebXRModule._registerLauncherWidget.call(instance, grid, {}), true);
    assert.equal(instance._launcherKindRegistered, true);
    assert.equal(instance._launcherWidget, restored);
    assert.equal(syncs, 1);
});

test('concurrent WebXR exits share one browser end and teardown', async () => {
    let resolveEnd;
    let endCalls = 0;
    let teardownCalls = 0;
    const session = {
        end() {
            endCalls++;
            return new Promise((resolve) => { resolveEnd = resolve; });
        }
    };
    const instance = {
        session,
        exitPromise: null,
        async _teardownSession(value) {
            assert.equal(value, session);
            teardownCalls++;
            this.session = null;
            return true;
        }
    };

    const first = WebXRModule.api.exit.call(instance);
    const second = WebXRModule.api.exit.call(instance);
    assert.equal(first, second);
    assert.equal(endCalls, 1);

    resolveEnd();
    assert.equal(await first, true);
    assert.equal(teardownCalls, 1);
    assert.equal(instance.exitPromise, null);
});

test('a failed browser session end still performs local teardown', async () => {
    const expected = new Error('session already lost');
    let teardownCalls = 0;
    const session = {
        async end() { throw expected; }
    };
    const instance = {
        session,
        exitPromise: null,
        async _teardownSession(value) {
            assert.equal(value, session);
            teardownCalls++;
            this.session = null;
            return true;
        }
    };

    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        assert.equal(await WebXRModule.api.exit.call(instance), true);
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(teardownCalls, 1);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][1], expected);
});

test('an authored camera must release presentation before WebXR entry', () => {
    const scene = {
        api: {
            getCameraDirector: () => ({ isNavigationSuspended: () => true })
        }
    };
    assert.throws(
        () => WebXRModule._captureEntryCamera.call({}, scene),
        /Exit the active authored camera/
    );
});

test('WebXR entry refuses a paused runtime dependency before requesting a session', async () => {
    let emitted = 0;
    const instance = {
        enabled: true,
        destroyed: false,
        session: null,
        enterPromise: null,
        lastError: null,
        grid: {
            modules: {
                getState(id) {
                    return id === 'core.ui' ? 'disabled' : 'active';
                }
            }
        },
        _inactiveSessionDependency: WebXRModule._inactiveSessionDependency,
        _sessionDependencyError: WebXRModule._sessionDependencyError,
        _emitStatus() { emitted++; }
    };

    await assert.rejects(
        WebXRModule.api.enter.call(instance),
        /WebXR requires 'core\.ui' to be active; it is disabled/
    );
    assert.equal(instance.lastError, "WebXR requires 'core.ui' to be active; it is disabled");
    assert.equal(emitted, 1);
});

test('pausing a runtime dependency begins synchronous WebXR teardown', async () => {
    const listeners = new Map();
    const grid = {
        moduleId: 'core.webxr',
        modules: {
            get() { return null; },
            on(event, handler) { listeners.set(event, handler); },
            emit() {}
        }
    };
    const instance = {
        ...WebXRModule,
        api: { ...WebXRModule.api },
        preparedFor: null,
        _prepareForDependencyUnload(id) {
            this.preparedFor = id;
        }
    };

    await WebXRModule.onLoad.call(instance, grid, {});
    instance.session = {};
    listeners.get('module:disabled')?.({ id: 'core.scene' });

    assert.equal(instance.preparedFor, 'core.scene');
});

test('camera and movement modes are temporary and restored after XR', () => {
    let viewMode = 'flatland';
    let mode = 'third';
    let walkMode = true;
    let resetCalls = 0;
    const modeChanges = [];
    const viewChanges = [];
    const walkChanges = [];
    const position = {
        x: 4, y: 5, z: 6,
        clone() { return { x: this.x, y: this.y, z: this.z }; },
        copy(value) { this.x = value.x; this.y = value.y; this.z = value.z; return this; }
    };
    const quaternion = {
        x: 0, y: 0, z: 0, w: 1,
        clone() { return { x: this.x, y: this.y, z: this.z, w: this.w }; },
        copy(value) { this.x = value.x; this.y = value.y; this.z = value.z; this.w = value.w; return this; }
    };
    const scale = {
        x: 1, y: 1, z: 1,
        clone() { return { x: this.x, y: this.y, z: this.z }; },
        copy(value) { this.x = value.x; this.y = value.y; this.z = value.z; return this; }
    };
    const camera = {
        isCamera: true,
        position,
        quaternion,
        scale,
        updateMatrixWorld() {},
        getWorldPosition(target) { return target.set(position.x, position.y, position.z); },
        getWorldQuaternion(target) {
            return target.set(quaternion.x, quaternion.y, quaternion.z, quaternion.w);
        }
    };
    const scene = {
        camera,
        renderCamera: camera,
        api: {
            getCameraDirector: () => ({ isNavigationSuspended: () => false }),
            getViewMode: () => viewMode,
            setViewMode(next) { viewChanges.push(next); viewMode = next; return next; },
            getCameraMode: () => mode,
            setCameraMode(next) { modeChanges.push(next); mode = next; return next; },
            getWalkMode: () => walkMode,
            setWalkMode(next) { walkChanges.push(next); walkMode = next; return next; },
            resetMovement() { resetCalls++; return true; }
        }
    };
    const instance = {
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } },
        entryCameraState: null
    };

    const state = WebXRModule._captureEntryCamera.call(instance, scene);
    assert.equal(state.previousViewMode, 'flatland');
    assert.equal(state.previousCameraMode, 'third');
    assert.equal(state.previousWalkMode, true);
    assert.equal(mode, 'first');
    assert.equal(viewMode, 'spatial');
    assert.equal(walkMode, false);
    instance.entryCameraState = state;
    assert.equal(WebXRModule._restoreEntryCamera.call(instance), true);
    assert.equal(mode, 'third');
    assert.equal(viewMode, 'flatland');
    assert.equal(walkMode, true);
    assert.deepEqual(modeChanges, ['first', 'third']);
    assert.deepEqual(viewChanges, ['spatial', 'flatland']);
    assert.deepEqual(walkChanges, [false, true]);
    assert.equal(resetCalls, 1);
});

test('each immersive frame drains desktop input before scene movement runs', () => {
    let releases = 0;
    const scene = {
        velocity: { set(x, y, z) { this.value = [x, y, z]; } },
        freeLookDelta: { x: 4, y: -3 }
    };
    const input = {
        controller: { _releaseAllInputState() { releases++; } }
    };
    const instance = {
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.input') return input;
                    if (id === 'core.scene') return scene;
                    return null;
                }
            }
        }
    };

    WebXRModule._prepareXRFrameInput.call(instance);
    assert.equal(releases, 1);
    assert.deepEqual(scene.velocity.value, [0, 0, 0]);
    assert.deepEqual(scene.freeLookDelta, { x: 0, y: 0 });
});


test('the renderer animation loop is installed before Three starts the XR session', async () => {
    const order = [];
    const referenceSpace = {};
    let animationLoop = null;
    let activeSession = null;
    const renderer = {
        xr: {
            enabled: false,
            setReferenceSpaceType() {},
            async setSession(session) {
                order.push('setSession');
                assert.equal(typeof animationLoop, 'function');
                activeSession = session;
            },
            getSession: () => activeSession,
            getReferenceSpace: () => referenceSpace
        },
        setAnimationLoop(callback) {
            order.push(callback ? 'setAnimationLoop' : 'clearAnimationLoop');
            animationLoop = callback;
        }
    };
    const listeners = new Map();
    const session = {
        inputSources: [],
        enabledFeatures: [],
        addEventListener(type, handler) { listeners.set(type, handler); },
        removeEventListener(type) { listeners.delete(type); }
    };
    const scene = { renderer };
    const grid = {
        engine: {
            acquireFrameDriver(_token, install) {
                const cleanup = install(() => true);
                return () => cleanup?.();
            }
        },
        modules: {
            getState() { return 'active'; },
            get(id) { return id === 'core.scene' ? scene : null; },
            emit() {}
        }
    };
    const instance = {
        grid,
        destroyed: false,
        enabled: true,
        session: null,
        renderer: null,
        interactions: null,
        transformGestures: {},
        currentFrame: null,
        sessionAnnounced: false,
        entryCameraState: null,
        _captureEntryCamera: () => ({ camera: {}, desiredWorldPosition: {}, desiredWorldYaw: {} }),
        _attachTransformGestures: () => true,
        _inactiveSessionDependency: WebXRModule._inactiveSessionDependency,
        _sessionDependencyError: WebXRModule._sessionDependencyError,
        _calibrateReferenceSpace() {},
        _emitStatus: () => ({}),
        _notify() {}
    };

    assert.equal(await WebXRModule._configureSession.call(instance, session), true);
    assert.ok(order.indexOf('setAnimationLoop') < order.indexOf('setSession'));
    instance.interactions?.destroy?.();
});

test('successful select and squeeze events sample their final tracked pose', () => {
    const selectSource = {};
    const squeezeSource = {};
    const selectState = { trigger: 'select', selectCompleted: false };
    const squeezeState = { trigger: 'squeeze', squeezeCompleted: false };
    const sampled = [];
    const instance = {
        activeGrabs: new Map([
            [selectSource, selectState],
            [squeezeSource, squeezeState]
        ]),
        suppressedSelects: new Set(),
        _updateGrab(source, state, frame) {
            sampled.push({ source, state, frame });
            return true;
        },
        _cancelUnavailableGrab() {
            assert.fail('a valid final sample must not cancel the gesture');
        },
        _activateFromRay() {
            assert.fail('an active select gesture must not fall through to ray activation');
        }
    };
    const selectFrame = { id: 'select-final' };
    const squeezeFrame = { id: 'squeeze-final' };

    assert.equal(XRInteractionManager.prototype.handleSelect.call(instance, {
        inputSource: selectSource,
        frame: selectFrame
    }), true);
    assert.equal(XRInteractionManager.prototype.handleSqueeze.call(instance, {
        inputSource: squeezeSource,
        frame: squeezeFrame
    }), true);
    assert.equal(selectState.selectCompleted, true);
    assert.equal(squeezeState.squeezeCompleted, true);
    assert.deepEqual(sampled.map(({ frame }) => frame), [selectFrame, squeezeFrame]);
});
