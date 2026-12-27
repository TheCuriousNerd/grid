// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { InputController } from './InputController.js';
import {
    InputDeviceManager,
    INPUT_DEVICE_MAPPINGS_KEY
} from './InputDeviceManager.js';
import { TouchControls, shouldEnableTouchControls } from './TouchControls.js';
import { LongPressMenus } from './LongPressMenus.js';

// Saved layouts used to be a bare { code: action } map. They now also carry the
// actions the user emptied, which a bare map cannot express — an absent action
// there is ambiguous between "cleared" and "module not loaded yet".
export function readSavedLayout(saved) {
    if (!saved || typeof saved !== 'object') return null;

    const isCurrentFormat = saved.bindings && typeof saved.bindings === 'object';
    const bindings = isCurrentFormat ? saved.bindings : saved;
    const unbound = isCurrentFormat && Array.isArray(saved.unbound) ? saved.unbound : [];
    if (Object.keys(bindings).length === 0 && unbound.length === 0) return null;

    return { bindings, unbound };
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.input loading...');
        this.controller = new InputController();
        const settings = await grid.modules.get('core.storage')?.api?.getUserSettings?.();
        const directionalMovement = settings?.directionalMovement !== false;
        this.controller.setDirectionalMovement(directionalMovement);

        // Apply a user-customized layout saved from the Cyberdeck keybind editor.
        const layout = readSavedLayout(grid.modules.get('core.storage')?.api?.get?.('keybindings', null));
        if (layout) {
            this.controller.applySavedBindings(layout.bindings, layout.unbound);
            console.log('[Input] Applied saved keybindings');
        }

        // Hot reload: other modules' bindings and action listeners were
        // registered into the previous controller — carry them over so a
        // reload doesn't silently kill every consumer hotkey.
        const previous = ctx?.previousState;
        if (previous) {
            this.controller.restoreState(previous);
        }
        this.controller.setDirectionalMovement(directionalMovement);
        grid.modules.on('settings:changed', ({ key, value }) => {
            if (key === 'directionalMovement') this.controller.setDirectionalMovement(value !== false);
        });

        // Browser gamepads and module-provided hardware adapters meet here.
        // Mappings are profile-local; live registrations and their listeners
        // are carried separately so handles owned by other modules keep
        // working across a core.input hot reload.
        this.devices = new InputDeviceManager(this.controller, {
            savedMappings: grid.modules.get('core.storage')?.api?.get?.(
                INPUT_DEVICE_MAPPINGS_KEY,
                null
            ),
            emit: (event, detail) => grid.modules.emit?.(event, detail),
            onMappingsChanged: (saved) => grid.modules.get('core.storage')?.api?.set?.(
                INPUT_DEVICE_MAPPINGS_KEY,
                saved
            )
        });
        if (previous?.deviceState) this.devices.restoreState(previous.deviceState);
        this.devices.pollGamepads();

        // 'auto' | 'on' | 'off'. Stored rather than detected-only so a phone
        // can be driven with a paired keyboard, and so a desktop can be tested
        // against the touch layer without a device.
        this.touchMode = grid.modules.get('core.storage')?.api?.get?.('touchControls', 'auto') || 'auto';
        this.touch = new TouchControls(this.controller, {
            // core.scene is not loaded yet, so this is a lookup, not a value.
            resolveCanvas: () => grid.modules.get('core.scene')?.renderer?.domElement || null,
            // Flatland is a canvas: fingers drag and pinch it instead of
            // steering a camera that cannot turn.
            resolveCanvasMode: () => grid.modules.get('core.scene')?.viewMode === 'flatland',
            // With the primary action set to Draw, an interact-mode finger
            // drag is a stroke rather than a synthetic mouse drag.
            resolveStrokeTool: () => grid.modules.get('core.ui')?.api?.getTouchStrokeTool?.() || null,
            // A carried object owns wheel depth even in Flatland. Resolve live
            // so a UI reload cannot leave touch bound to a stale drag state.
            resolveObjectDrag: () => !!grid.modules.get('core.ui')?.worldInteractions?.dragState,
            resolveHandleDrag: () => grid.modules.get('core.ui')?.worldInteractions
                ?.freeTransform?.controls?.dragging === true
        });
        // Interact mode is session state, but a hot reload is not a new
        // session: the user double-tapped into it and the swap must not
        // silently undo that.
        if (previous?.touchInteractMode === true) {
            this.touch.setInteractMode(true);
        }
        if (shouldEnableTouchControls(this.touchMode)) {
            this.touch.enable();
            console.log('[Input] Touch controls enabled');
        }

        // Long press as right click inside windows and on launchers. Not tied
        // to the touch controls setting: that one is about driving the world,
        // and a finger on a window has no other route to these menus.
        this.longPress = new LongPressMenus({
            resolveCanvas: () => grid.modules.get('core.scene')?.renderer?.domElement || null,
            onCarry: () => grid.modules.get('core.ui')?.api?.hideContextMenu?.()
        });
        this.longPress.enable();

        // Keyless actions belong to the module that declared them, so an
        // unload has to take them with it — otherwise the keybind editor keeps
        // offering a row whose listeners are gone. The user's own binding for
        // it is left alone, because re-enabling the module should not mean
        // rebinding the key they chose.
        this._onModuleUnloaded = ({ id }) => {
            this.controller?.purgeActionsByOwner(id);
            this.devices?.purgeOwner(id);
        };
        grid.modules.on?.('module:unloaded', this._onModuleUnloaded);

        // Bind API methods to maintain correct 'this' context
        this.api.getKeys = this.api.getKeys.bind(this);
        this.api.getMouseDelta = this.api.getMouseDelta.bind(this);
        this.api.getMoveAxis = this.api.getMoveAxis.bind(this);
        this.api.getKeyboardMoveAxis = this.api.getKeyboardMoveAxis.bind(this);
        this.api.isTouchLooking = this.api.isTouchLooking.bind(this);
        this.api.consumeCanvasGesture = this.api.consumeCanvasGesture.bind(this);
        this.api.setTouchControls = this.api.setTouchControls.bind(this);
        this.api.getTouchControls = this.api.getTouchControls.bind(this);
        this.api.setTouchInteractMode = this.api.setTouchInteractMode.bind(this);
        this.api.toggleTouchInteractMode = this.api.toggleTouchInteractMode.bind(this);
        this.api.bind = this.api.bind.bind(this);
        this.api.unbind = this.api.unbind.bind(this);
        this.api.rebindKey = this.api.rebindKey.bind(this);
        this.api.addBinding = this.api.addBinding.bind(this);
        this.api.removeBinding = this.api.removeBinding.bind(this);
        this.api.clearAction = this.api.clearAction.bind(this);
        this.api.registerAction = this.api.registerAction.bind(this);
        this.api.unregisterAction = this.api.unregisterAction.bind(this);
        this.api.getActions = this.api.getActions.bind(this);
        this.api.isActionUnbound = this.api.isActionUnbound.bind(this);
        this.api.resetBindings = this.api.resetBindings.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
        this.api.triggerAction = this.api.triggerAction.bind(this);
        this.api.hasActionListeners = this.api.hasActionListeners.bind(this);
        this.api.onRelease = this.api.onRelease.bind(this);
        this.api.offRelease = this.api.offRelease.bind(this);
        this.api.onSuppressedKeyDown = this.api.onSuppressedKeyDown.bind(this);
        this.api.offSuppressedKeyDown = this.api.offSuppressedKeyDown.bind(this);
        this.api.getBindings = this.api.getBindings.bind(this);
        this.api.onRightClick = this.api.onRightClick.bind(this);
        this.api.offRightClick = this.api.offRightClick.bind(this);
        this.api.getDeviceSupport = this.api.getDeviceSupport.bind(this);
        this.api.getDevices = this.api.getDevices.bind(this);
        this.api.getDeviceState = this.api.getDeviceState.bind(this);
        this.api.getDeviceMapping = this.api.getDeviceMapping.bind(this);
        this.api.setDeviceMapping = this.api.setDeviceMapping.bind(this);
        this.api.resetDeviceMapping = this.api.resetDeviceMapping.bind(this);
        this.api.onDeviceEvent = this.api.onDeviceEvent.bind(this);
        this.api.offDeviceEvent = this.api.offDeviceEvent.bind(this);
        this.api.registerDevice = this.api.registerDevice.bind(this);
    },

    onUpdate(deltaTime) {
        this.devices?.update(deltaTime);
    },

    onUnload(grid, { reloading } = {}) {
        if (this._onModuleUnloaded) {
            grid.modules.off?.('module:unloaded', this._onModuleUnloaded);
            this._onModuleUnloaded = null;
        }
        const state = reloading ? {
            ...this.controller?.captureState(),
            touchInteractMode: this.touch?.interactMode === true,
            deviceState: this.devices?.captureState()
        } : null;
        // Before the controller goes: dispose() releases any held touch state
        // through it, so a reload mid-drag cannot leave the player moving.
        this.touch?.dispose();
        this.touch = null;
        this.longPress?.dispose();
        this.longPress = null;
        this.devices?.dispose();
        this.devices = null;
        this.controller?.dispose();
        this.controller = null;
        if (state) return state;
    },

    _saveBindings() {
        const storage = this.grid.modules.get('core.storage');
        const map = {};
        for (const { key, action } of this.controller.getBindings()) {
            map[key] = action;
        }
        storage?.api?.set?.('keybindings', {
            bindings: map,
            unbound: [...this.controller.unboundActions]
        });
    },

    // Keep direct methods for backward compatibility. core.scene reads input
    // through these, not through `api`, so anything the movement loop consumes
    // has to exist here as well or it silently reads undefined.
    getKeys() {
        return this.controller.keys;
    },

    getMoveAxis() {
        return this.controller.getMoveAxis();
    },

    getFlightControls() {
        return this.controller.getFlightControls();
    },

    getKeyboardMoveAxis() {
        return this.controller.getKeyboardMoveAxis();
    },

    getMouseDelta() {
        this.touch?.consumeLook();
        return this.controller.getMouseDelta();
    },

    getDeviceLookDelta() {
        return this.controller.getDeviceLookDelta();
    },

    isTouchLooking() {
        return this.touch?.isLooking() === true;
    },

    consumeCanvasGesture() {
        return this.controller.consumeCanvasGesture();
    },

    // API object for consistent access pattern
    api: {
        getKeys() {
            return this.controller.keys;
        },

        getMouseDelta() {
            this.touch?.consumeLook();
            return this.controller.getMouseDelta();
        },

        isTouchLooking() {
            return this.touch?.isLooking() === true;
        },

        // Touch drag/pinch of a flat canvas view since the last read, or null.
        consumeCanvasGesture() {
            return this.controller.consumeCanvasGesture();
        },

        // Analog movement, zero unless a stick-like device is driving.
        getMoveAxis() {
            return this.controller.getMoveAxis();
        },

        getKeyboardMoveAxis() {
            return this.controller.getKeyboardMoveAxis();
        },

        getTouchControls() {
            return {
                mode: this.touchMode,
                active: this.touch?.enabled === true,
                interactMode: this.touch?.interactMode === true
            };
        },

        // 'auto' | 'on' | 'off'.
        setTouchControls(mode) {
            const next = ['auto', 'on', 'off'].includes(mode) ? mode : 'auto';
            this.touchMode = next;
            this.grid.modules.get('core.storage')?.api?.set?.('touchControls', next);
            if (shouldEnableTouchControls(next)) this.touch?.enable();
            else this.touch?.disable();
            const state = this.api.getTouchControls();
            // UI owned by mobile mode (including the software-keyboard
            // launcher) follows the resolved active state, not merely the
            // saved auto/on/off preference.
            this.grid.modules.emit?.('touch-controls:changed', state);
            return state;
        },

        // Interact mode: touches drive a synthetic mouse cursor instead of
        // the joystick and look zones. Session-scoped, like desktop free-look.
        setTouchInteractMode(enabled) {
            this.touch?.setInteractMode(enabled === true);
            return this.api.getTouchControls();
        },

        toggleTouchInteractMode() {
            return this.api.setTouchInteractMode(this.touch?.interactMode !== true);
        },

        bind(code, action) {
            this.controller.bind(code, action);
        },

        unbind(code) {
            this.controller.unbind(code);
        },

        // Move a binding to a different key and persist the layout.
        // Returns the action displaced from the new key, if any.
        rebindKey(oldCode, newCode) {
            const displaced = this.controller.rebindKey(oldCode, newCode);
            this._saveBindings();
            return displaced;
        },

        // Bind an extra key to an action and persist the layout.
        addBinding(code, action) {
            const displaced = this.controller.addBinding(code, action);
            this._saveBindings();
            return displaced;
        },

        // Remove one key from the layout and persist it.
        removeBinding(code) {
            this.controller.removeBinding(code);
            this._saveBindings();
        },

        // Leave an action with no keys at all, and keep it that way.
        clearAction(action) {
            this.controller.clearAction(action);
            this._saveBindings();
        },

        // Declare an action that ships without a key. It gets a row in the
        // keybind editor and stays inert until the user gives it one.
        // Returns a disposer; passing the owning module id also lets the
        // registration be purged automatically when that module unloads.
        registerAction(action, options = {}) {
            return this.controller.registerAction(action, options);
        },

        unregisterAction(action) {
            return this.controller.unregisterAction(action);
        },

        // Actions the editor should list, including ones the user emptied.
        getActions() {
            return this.controller.getActions();
        },

        isActionUnbound(action) {
            return this.controller.isActionUnbound(action);
        },

        // Restore the default layout and clear the saved one.
        resetBindings() {
            this.controller.resetToDefaults();
            this.grid.modules.get('core.storage')?.api?.set?.('keybindings', null);
        },

        on(action, callback) {
            this.controller.on(action, callback);
        },

        off(action, callback) {
            this.controller.off(action, callback);
        },

        // Run an action exactly as its key would, for on-screen controls that
        // stand in for a keybind. False means nothing was listening.
        triggerAction(action) {
            return this.controller.triggerAction(action);
        },

        // Whether anything would answer triggerAction, so a control can show
        // itself as unavailable rather than looking live and doing nothing.
        hasActionListeners(action) {
            return this.controller.hasActionListeners(action);
        },

        // The end of a press, for actions that do something while held.
        // Also fires when the window loses focus or the layout changes under
        // a held key, so a hold can always be closed out.
        onRelease(action, callback) {
            this.controller.onRelease(action, callback);
        },

        offRelease(action, callback) {
            this.controller.offRelease(action, callback);
        },

        onSuppressedKeyDown(callback) {
            this.controller.onSuppressedKeyDown(callback);
        },

        offSuppressedKeyDown(callback) {
            this.controller.offSuppressedKeyDown(callback);
        },

        getBindings() {
            return this.controller.getBindings();
        },

        // Normalized controllers and peripheral adapters. Gamepads are
        // discovered automatically; device-specific modules can register the
        // same buttons/axes shape and keep their permission prompts outside
        // core.input.
        getDeviceSupport() {
            return this.devices?.getSupport() || { gamepad: false, adapters: true };
        },

        getDevices() {
            return this.devices?.getDevices() || [];
        },

        getDeviceState(deviceId) {
            return this.devices?.getDeviceState(deviceId) || null;
        },

        getDeviceMapping(deviceId) {
            return this.devices?.getDeviceMapping(deviceId) || null;
        },

        setDeviceMapping(deviceId, mapping) {
            return this.devices?.setDeviceMapping(deviceId, mapping) || null;
        },

        resetDeviceMapping(deviceId) {
            return this.devices?.resetDeviceMapping(deviceId) || null;
        },

        onDeviceEvent(callback, options = {}) {
            const registered = this.devices?.subscribe(callback, options);
            if (!registered) return null;
            const registrationToken = registered.token;
            const registrationGrid = this.grid;
            let disposed = false;
            return () => {
                if (disposed) return false;
                const removed = registrationGrid.modules.get('core.input')
                    ?.devices?.unsubscribeToken(registrationToken) === true;
                if (removed) disposed = true;
                return removed;
            };
        },

        offDeviceEvent(callback) {
            return this.devices?.unsubscribe(callback) === true;
        },

        /**
         * Register an adapter-backed device. The returned object is safe to
         * pass to ctx.use(); its update/getState/dispose methods resolve the
         * live core.input manager after a hot reload.
         */
        registerDevice(descriptor, options = {}) {
            if (!options.owner) {
                console.warn(
                    `[Input] Device '${descriptor?.id || 'unknown'}' was registered without an owner; ` +
                    'it cannot be purged automatically when its module unloads'
                );
            }
            const registration = this.devices?.registerDevice(descriptor, options);
            if (!registration) return null;
            const registrationGrid = this.grid;
            const token = registration.token;
            let disposed = false;
            const liveManager = () =>
                registrationGrid.modules.get('core.input')?.devices || null;
            return Object.freeze({
                id: registration.id,
                update(state) {
                    if (disposed) return false;
                    return liveManager()?.updateRegisteredDevice(token, state) === true;
                },
                getState() {
                    if (disposed) return null;
                    return liveManager()?.getRegisteredDeviceState(token) || null;
                },
                dispose() {
                    if (disposed) return false;
                    const removed = liveManager()?.disconnectRegisteredDevice(token) === true;
                    if (removed) disposed = true;
                    return removed;
                }
            });
        },

        onRightClick(callback) {
            this.controller.onRightClick(callback);
        },

        offRightClick(callback) {
            this.controller.offRightClick(callback);
        }
    }
};
