// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { GridEditor } from './editor/GridEditor.js';
import { isActiveAvatar } from '../presence/AvatarEditing.js';
import { ConfirmationDialog } from './ConfirmationDialog.js';
import { UIManager } from './UIManager.js';
import { MainMenu } from './MainMenu.js';
import { SpaceMap } from './SpaceMap.js';
import { LayerHistoryWindow } from './LayerHistoryWindow.js';
import { ContextMenu } from './ContextMenu.js';
import { ChatPanel } from './ChatPanel.js';
import { TrashWindow } from './TrashWindow.js';
import { AvatarEmotesWindow } from './AvatarEmotesWindow.js';
import { BroadcastPanel } from './BroadcastPanel.js';
import { removeAvatarFromCyberdeck } from './AvatarPickerState.js';
import { WorldInteractions } from './WorldInteractions.js';
import { getSpaceTeleportRestriction } from '../spaces/SpaceTeleportPolicy.js';
import { WindowManager } from './WindowManager.js';
import { WidgetManager } from './WidgetManager.js';
import { Minimap } from './Minimap.js';
import { FPSCounter } from './FPSCounter.js';
import { PushToTalkWidget } from './PushToTalkWidget.js';
import { FlatlandWidget } from './FlatlandWidget.js';
import { MobileKeyboardWidget } from './MobileKeyboardWidget.js';
import { WindowLauncherWidgets } from './WindowLauncherWidgets.js';
import { ObjectsMenu } from './ObjectsMenu.js';
import { HelpMenu } from './HelpMenu.js';
import { WelcomeTour } from './WelcomeTour.js';
import { HelpRegistry } from './HelpRegistry.js';
import { SettingsRegistry } from './SettingsRegistry.js';
import { ModuleActionsRegistry } from './ModuleActionsRegistry.js';
import { CyberdeckWindow } from './CyberdeckWindow.js';
import { DiscBuilderWindow } from './DiscBuilderWindow.js';
import { FriendsWindow } from './FriendsWindow.js';
import { PartyHUD } from './PartyHUD.js';
import {
    getEntityDisplayName,
    resolveEntityTarget,
    resolveUserTarget
} from '../console/CommandUtils.js';

export function bindUiApi(module) {
    for (const name of CORE_UI_API_METHODS) {
        const method = module?.api?.[name];
        if (typeof method === 'function') module.api[name] = method.bind(module);
    }
}

export function registerWindowConsoleCommand(module, ctx = null) {
    const grid = module?.grid;
    const consoleApi = grid?.modules?.get?.('core.console')?.api;
    if (!consoleApi?.registerCommand) return false;
    const owner = grid.moduleId || 'core.ui';
    const say = (message, color = '#cbd5e1', level = 'log') =>
        grid.modules.get('core.console')?.api?.log?.(message, color, level);
    const dispose = consoleApi.registerCommand('windows', (args = []) => {
        const sub = String(args[0] || 'list').toLowerCase();
        if (!['list', 'summary', 'info'].includes(sub)
            || (sub !== 'info' && args.length > 1)
            || (sub === 'info' && args.length < 2)) {
            say('Usage: windows [list|summary|info <id|title>]', '#ff7272', 'error');
            return;
        }
        const diagnostics = grid.modules.get('core.ui')?.api?.getWindowDiagnostics?.()
            || module.api?.getWindowDiagnostics?.();
        if (!diagnostics) {
            say('Window diagnostics are unavailable.', '#ff7272', 'error');
            return;
        }
        const windows = diagnostics.windows || [];
        const counts = (state) => windows.filter((entry) => entry.state === state).length;
        if (sub === 'summary') {
            say(
                `Windows: ${windows.length} total · ${counts('desktop')} desktop · `
                + `${counts('placed')} placed · ${counts('minimized')} minimized · `
                + `${counts('maximized')} maximized`,
                '#67d8ef',
                'info'
            );
            say(
                `  ${diagnostics.registeredKinds ?? 0} registered kinds · `
                + `${diagnostics.worldSurfaces ?? 0} world surfaces · `
                + `layer ${diagnostics.layerMode || 'unknown'}`
            );
            return;
        }
        if (sub === 'info') {
            const target = args.slice(1).join(' ').trim().toLocaleLowerCase();
            const matches = windows.filter((entry) =>
                String(entry.id).toLocaleLowerCase() === target
                || String(entry.title).toLocaleLowerCase() === target);
            if (!matches.length) {
                say(`No open window matches '${args.slice(1).join(' ')}'.`, '#ff7272', 'error');
                return;
            }
            if (matches.length > 1) {
                say(`Multiple open windows match '${args.slice(1).join(' ')}'; use an id from 'windows list'.`, '#ffbd66', 'warn');
                return;
            }
            const entry = matches[0];
            say(`${entry.title} (${entry.id})`, '#67d8ef', 'info');
            say(
                `  kind ${entry.kind} · ${entry.state} · ${entry.visible ? 'visible' : 'hidden'}`
                + ` · ${entry.privatePlacement ? 'private placement' : 'ordinary placement'}`
            );
            say(
                `  ${entry.placeable ? 'placeable' : 'desktop only'} · `
                + `${entry.resizable ? 'resizable' : 'fixed size'}`
            );
            return;
        }

        say(`Open windows (${windows.length}):`, '#67d8ef', 'info');
        if (!windows.length) say('  none', '#91a0b5', 'info');
        for (const entry of windows) {
            say(
                `  ${entry.id} · ${entry.title} · ${entry.kind} · ${entry.state}`
                + `${entry.privatePlacement ? ' · private' : ''}`
            );
        }
    }, 'List open windows and inspect their lifecycle state', {
        owner,
        usage: 'windows [list|summary|info <id|title>]',
        examples: ['windows', 'windows summary', 'windows info desktop-1'],
        category: 'Windows'
    });
    if (dispose) ctx?.use?.(dispose);
    return !!dispose;
}

const CoreUI = {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.ui loading...');

        this.manager = new UIManager();
        this.manager.init();

        this.mainMenu = new MainMenu(grid);
        this.mainMenu.init();

        this.windowManager = new WindowManager(grid);
        this.confirmationDialog = new ConfirmationDialog(this.windowManager);
        const confirmationDialog = this.confirmationDialog;
        ctx.use(() => confirmationDialog.destroy());
        // Hot reload: window kinds other modules registered survive the swap.
        this.windowManager.init(
            ctx?.previousState?.windowKinds,
            ctx?.previousState?.windowKindDuplicateParams
        );

        this.widgetManager = new WidgetManager(grid, this.manager);
        // Hot reload: foreign widget builders and live instance descriptors
        // survive, but their DOM is always rebuilt under the fresh ui root.
        this.widgetManager.init(ctx?.previousState?.widgetState);

        this.helpRegistry = new HelpRegistry(grid);
        // Foreign module pages survive a core.ui swap; built-ins are always
        // recreated so no stale core builder closes over the old module.
        this.helpRegistry.init(ctx?.previousState?.helpPages);

        this.settingsRegistry = new SettingsRegistry(grid);
        // Every settings section is foreign — a module that did not itself
        // reload never re-registers, so all of them cross the swap.
        this.settingsRegistry.init(ctx?.previousState?.settingsSections);

        this.moduleActionsRegistry = new ModuleActionsRegistry(grid);
        // Same contract: every launcher action is foreign and crosses the swap.
        this.moduleActionsRegistry.init(ctx?.previousState?.moduleActions);

        this.minimap = new Minimap(grid, this.widgetManager);
        this.minimap.init();

        this.fpsCounter = new FPSCounter(grid, this.widgetManager, ctx);
        this.fpsCounter.init();

        this.pushToTalkWidget = new PushToTalkWidget(grid, this.widgetManager, ctx);
        this.pushToTalkWidget.init();

        this.flatlandWidget = new FlatlandWidget(grid, this.widgetManager);
        this.flatlandWidget.init();

        this.mobileKeyboardWidget = new MobileKeyboardWidget(grid, this.widgetManager);
        this.mobileKeyboardWidget.init();

        // Registers its kinds before the windows they open exist; the buttons
        // resolve their targets live and read as unavailable until then.
        this.windowLaunchers = new WindowLauncherWidgets(grid, this.widgetManager);
        this.windowLaunchers.init();

        this.spaceMap = new SpaceMap(grid, this.windowManager);
        this.spaceMap.init();

        // Registered before the Space Map rows that open it are clicked; the
        // window resolves its layer from serializable params, so a placed copy
        // survives a reload.
        this.layerHistoryWindow = new LayerHistoryWindow(grid, this.windowManager);
        this.layerHistoryWindow.init();

        this.contextMenu = new ContextMenu(grid);
        this.contextMenu.init();

        this.chatPanel = new ChatPanel(grid);
        this.chatPanel.init(); // Don't await - let it initialize async

        this.worldInteractions = new WorldInteractions(grid, this.windowManager);
        this.worldInteractions.init(ctx?.previousState?.pointerRegistry);

        this.objectsMenu = new ObjectsMenu(grid, this.windowManager);
        this.objectsMenu.init();

        this.welcomeTour = new WelcomeTour(grid, this.windowManager);
        this.welcomeTour.init();

        this.helpMenu = new HelpMenu(grid, this.windowManager, this.helpRegistry);
        this.helpMenu.init();

        this.cyberdeck = new CyberdeckWindow(grid, this.windowManager);
        this.cyberdeck.init();

        this.discBuilder = new DiscBuilderWindow(grid, this.windowManager);
        this.discBuilder.init();
        this.avatarEmotes = new AvatarEmotesWindow(grid, this.windowManager);
        this.avatarEmotes.init(ctx);
        this.trashWindow = new TrashWindow(grid, this.windowManager);
        this.trashWindow.init();
        this.gridEditor = new GridEditor(grid, this.windowManager, this.worldInteractions);
        this.gridEditor.restore(ctx?.previousState?.editorState);
        this.broadcastPanel = new BroadcastPanel(grid, this.windowManager);
        this.broadcastPanel.init(ctx, ctx?.previousState?.broadcastPanelState);

        this.friendsWindow = new FriendsWindow(grid);
        this.friendsWindow.init(this.windowManager);

        this.partyHUD = new PartyHUD(grid);
        this.partyHUD.init(this.windowManager, this.api, this.widgetManager);

        // Internal producers have now replaced builders captured from the
        // previous core.ui instance. Restore placed windows and foreign
        // widgets only after that handoff, so no stale UI closure is used.
        this.windowManager.restore();
        this.widgetManager.restore();
        this.welcomeTour.restore(ctx?.previousState?.welcomeTourState);

        // Static API methods are safe to pass as callbacks and always retain
        // the current module instance. Runtime-installed delegates such as
        // ChatPanel.openChat keep their owning component's function identity.
        bindUiApi(this);

        // Listen to events
        if (grid.modules.on) {
            grid.modules.on('space:loaded', (data) => {
                const network = grid.modules.get('core.network')?.api;
                const hidden = data.id === 'plaza'
                    && network?.getDiscoverable?.() === false
                    && network.getConnectionStatus?.() !== 'standalone';
                this.api.showNotification(hidden
                    ? `Entered Space: ${data.name} · You’re hidden. Open Space Map to become visible.`
                    : `Entered Space: ${data.name}`, hidden ? 6000 : undefined);
            });
        }

        this._registerConsoleCommands(grid, ctx);
    },

    _registerConsoleCommands(grid, ctx) {
        const consoleApi = grid.modules.get('core.console')?.api;
        if (!consoleApi?.registerCommand) return;

        registerWindowConsoleCommand(this, ctx);

        const register = (name, callback, help, metadata) => {
            const dispose = consoleApi.registerCommand(name, callback, help, {
                owner: grid.moduleId,
                ...metadata
            });
            if (dispose) ctx?.use?.(dispose);
        };
        const say = (message, color = '#cbd5e1', level = 'log') =>
            grid.modules.get('core.console')?.api?.log?.(message, color, level);
        register('editor', () => grid.modules.get('core.ui')?.api?.openGridEditor?.(),
            'Open Grid Editor for local code drafts', {
                usage: 'editor', examples: ['editor'], category: 'Windows'
            });
        register('trash', () => grid.modules.get('core.ui')?.api?.openTrash?.(),
            'Open Trash to restore deleted items', {
                usage: 'trash', examples: ['trash'], category: 'Windows'
            });
        register('broadcast', () => grid.modules.get('core.ui')?.api?.openBroadcast?.(),
            'Open saved cameras and display-capture output', {
                usage: 'broadcast', examples: ['broadcast'], category: 'Cameras'
            });
        const finiteCoordinates = (values) => values.length === 3
            && values.every((value) => cleanCoordinate(value) !== null);
        const teleportCoordinates = (values) => {
            const restriction = getSpaceTeleportRestriction(grid);
            if (restriction) {
                say(restriction, '#ff7272', 'error');
                return;
            }
            const [x, y, z] = values.map(cleanCoordinate);
            const ui = grid.modules.get('core.ui')?.api;
            if (!ui?.teleportTo?.({ x, y, z })) {
                say('Teleport failed because the scene camera is unavailable.', '#ff7272', 'error');
                return;
            }
            say(`Moved your local camera to ${formatCoordinate(x)}, ${formatCoordinate(y)}, ${formatCoordinate(z)}.`, '#5ee6a8');
        };

        register('goto', (args) => {
            const restriction = getSpaceTeleportRestriction(grid);
            if (restriction) {
                say(restriction, '#ff7272', 'error');
                return;
            }
            if (finiteCoordinates(args)) {
                teleportCoordinates(args);
                return;
            }

            try {
                if (String(args[0] || '').toLocaleLowerCase() === 'user') {
                    const target = resolveUserTarget(grid, args.slice(1).join(' '));
                    if (target.local) {
                        say('That is you; your local camera is already at your position.', '#ffbd66', 'warn');
                        return;
                    }
                    if (!target.colocated || !target.avatar?.id) {
                        say(
                            `${target.name} is not visible in this space. Use 'space visit <user>' to enter their layer.`,
                            '#ffbd66',
                            'warn'
                        );
                        return;
                    }
                    const moved = grid.modules.get('core.ui')?.api?.goToEntity?.(target.avatar.id);
                    if (moved) {
                        say(`Moved your local camera near ${target.name}; the remote user was not moved.`, '#5ee6a8');
                    }
                    return;
                }

                const entity = resolveEntityTarget(grid, args.join(' '), { navigableOnly: true });
                const moved = grid.modules.get('core.ui')?.api?.goToEntity?.(entity.id);
                if (moved) {
                    say(`Moved your local camera near ${getEntityDisplayName(entity)} (${entity.id}).`, '#5ee6a8');
                }
            } catch (error) {
                say(error.message, '#ff7272', 'error');
            }
        }, 'Move your local camera near an active entity or colocated user', {
            usage: 'goto <entity-id|name> | goto user <name|public-key> | goto <x> <y> <z>',
            examples: ['goto Project Board', 'goto user Alex', 'goto 0 2 -5'],
            category: 'Navigation',
            aliases: ['go', 'teleport']
        });

        register('tp', (args) => {
            if (!finiteCoordinates(args)) {
                say('Usage: tp <x> <y> <z> (all coordinates must be finite numbers)', '#67d8ef', 'info');
                return;
            }
            teleportCoordinates(args);
        }, 'Move your local camera to exact world coordinates', {
            usage: 'tp <x> <y> <z>',
            examples: ['tp 0 2 -5'],
            category: 'Navigation'
        });

        register('where', () => {
            const scene = grid.modules.get('core.scene');
            const camera = scene?.camera;
            if (!camera?.position) {
                say('The scene camera is unavailable.', '#ff7272', 'error');
                return;
            }

            say(
                `Camera: ${formatCoordinate(camera.position.x)}, ${formatCoordinate(camera.position.y)}, ${formatCoordinate(camera.position.z)}`,
                '#67d8ef',
                'info'
            );

            const spaces = grid.modules.get('core.spaces')?.api;
            const context = spaces?.getContext?.();
            const layerId = context?.targetLayer ?? spaces?.getActiveLayer?.();
            const layer = Number.isFinite(layerId) && layerId >= 0
                ? spaces?.getLayerInfo?.(layerId)
                : null;
            const layerText = Number.isFinite(layerId) && layerId >= 0
                ? ` | Layer ${layerId}${layer?.name ? ` (${layer.name})` : ''}`
                : '';
            const ownerText = context?.type === 'visiting' && context.owner
                ? ` | Owner ${context.owner}`
                : '';
            say(`Context: ${context?.type || 'unknown'}${layerText}${ownerText}`, '#cbd5e1');
        }, 'Show your local camera coordinates and current space/layer context', {
            usage: 'where',
            examples: ['where'],
            category: 'Navigation'
        });
    },

    onReady(grid) {
        // core.entities loads after core.ui, so entity types owned by UI
        // components register here — before the startup space (which may
        // hold persisted core:module chips) loads.
        this.cyberdeck?.registerEntityType?.();
    },

    onUpdate(deltaTime) {
        // Keeps dragged/held objects anchored to the camera while moving.
        this.worldInteractions?.onUpdate?.(deltaTime);
        // Keep the Objects hierarchy XYZ readouts live without rebuilding its
        // focused/searchable DOM every frame.
        this.objectsMenu?.update?.(deltaTime);
        this.worldInteractions?.pointerTools?.update();
        // Renders windows placed into 3D space.
        this.windowManager?.onUpdate?.(deltaTime);
        // Lightweight Canvas2D redraw, throttled internally and skipped while hidden.
        this.minimap?.update?.(deltaTime);
    },

    onUnload(grid, { reloading } = {}) {
        const pointerRegistry = reloading ? this.worldInteractions?.pointerTools?.registry : null;
        // Copy before WindowManager.destroy clears the registry.
        const windowKinds = reloading && this.windowManager
            ? new Map(this.windowManager.kinds)
            : null;
        const windowKindDuplicateParams = reloading && this.windowManager
            ? new Map(this.windowManager.kindDuplicateParams)
            : null;
        const widgetState = reloading && this.widgetManager
            ? this.widgetManager.captureState()
            : null;
        const helpPages = reloading && this.helpRegistry
            ? this.helpRegistry.captureState()
            : null;
        const settingsSections = reloading && this.settingsRegistry
            ? this.settingsRegistry.captureState()
            : null;
        const moduleActions = reloading && this.moduleActionsRegistry
            ? this.moduleActionsRegistry.captureState()
            : null;
        const welcomeTourState = reloading && this.welcomeTour
            ? this.welcomeTour.captureState()
            : null;
        const editorState = reloading ? this.gridEditor?.captureState() : null;
        const broadcastPanelState = reloading && this.broadcastPanel
            ? this.broadcastPanel.captureState()
            : null;

        // Reverse creation order; each destroy is isolated so one broken
        // component can't leave the rest of the UI half-alive.
        const components = [
            this.partyHUD, this.friendsWindow, this.gridEditor, this.trashWindow, this.broadcastPanel, this.avatarEmotes, this.discBuilder, this.cyberdeck, this.helpMenu,
            this.welcomeTour,
            this.moduleActionsRegistry,
            this.settingsRegistry, this.helpRegistry, this.objectsMenu,
            this.worldInteractions, this.chatPanel, this.contextMenu,
            this.layerHistoryWindow,
            this.spaceMap, this.windowLaunchers, this.mobileKeyboardWidget,
            this.flatlandWidget,
            this.pushToTalkWidget,
            this.fpsCounter, this.minimap,
            this.widgetManager, this.windowManager,
            this.mainMenu, this.manager,
        ];
        for (const component of components) {
            try {
                component?.destroy?.();
            } catch (e) {
                console.error('[UI] Error destroying component:', e);
            }
        }
        this.partyHUD = this.friendsWindow = this.cyberdeck = this.helpMenu = this.welcomeTour = null;
        this.discBuilder = null;
        this.avatarEmotes = null;
        this.broadcastPanel = null;
        this.helpRegistry = this.objectsMenu = null;
        this.settingsRegistry = this.moduleActionsRegistry = null;
        this.worldInteractions = this.chatPanel = this.contextMenu = null;
        this.spaceMap = this.mobileKeyboardWidget = this.flatlandWidget = null;
        this.layerHistoryWindow = null;
        this.gridEditor = null;
        this.trashWindow = null;
        this.windowLaunchers = null;
        this.pushToTalkWidget = null;
        this.fpsCounter = null;
        this.minimap = this.widgetManager = this.windowManager = null;
        this.mainMenu = this.manager = null;

        if (windowKinds || widgetState || helpPages || settingsSections
            || moduleActions || welcomeTourState || broadcastPanelState) {
            return {
                pointerRegistry,
                windowKinds,
                windowKindDuplicateParams,
                widgetState,
                helpPages,
                settingsSections,
                moduleActions,
                welcomeTourState,
                broadcastPanelState,
                editorState
            };
        }
    },

    api: {
        openAvatarEmotes() { return this.avatarEmotes?.open(); },
        openGridEditor(target) { return this.gridEditor?.open(target); },
        openBroadcast() { return this.broadcastPanel?.open(); },
        confirm(options) {
            return this.confirmationDialog?.open(options) ?? Promise.resolve(false);
        },
        openTrash() { return this.trashWindow?.open(); },
        // Trash hands back what Grid Editor put there.
        restoreTrashItem(item, payload) { return this.gridEditor?.restoreTrashItem(item, payload) ?? null; },
        // `action` is an optional { label, onClick } button, such as Undo.
        showNotification(text, duration, action) {
            if (!this.grid?.modules?.get?.('core.users')?.privacy?.settings.dnd) this.manager.showNotification(text, duration, action);
        },

        addElement(element) {
            this.manager.addElement(element);
        },

        removeElement(element) {
            this.manager.removeElement(element);
        },

        showContextMenu(x, y, items, context = {}) {
            this.contextMenu.show(x, y, items, context);
        },

        hideContextMenu() {
            this.contextMenu.hide();
        },

        // Open the Cyberdeck (C key) for a user: own editable deck when
        // key is omitted or matches, read-only profile view otherwise.
        showUserProfile(userKey = null, tab = null) {
            return this.cyberdeck?.open?.(userKey, tab) || null;
        },

        // Open your own deck on a specific tab
        // ('profile'|'avatar'|'settings'|'modules'|'data').
        openCyberdeck(tab = null) {
            return this.cyberdeck?.open?.(null, tab) || null;
        },

        async importVrmAvatar(source) {
            return this.cyberdeck?.importVrmAvatar?.(source) ?? null;
        },

        removeAvatarFromCyberdeck(hash) {
            return removeAvatarFromCyberdeck(this.grid, hash);
        },

        // Open the Identity Disk Builder, optionally on a section
        // ('start'|'layers'|'body'|'colors'|'effects'|'motion'|'library').
        openDiscBuilder(tab = null) {
            return this.discBuilder?.open?.({ tab }) || null;
        },

        // Teleport near an entity and face it. Entity lookup happens inside
        // WorldInteractions so callers remain safe across movement/reloads.
        goToEntity(entityId) {
            return this.worldInteractions.goToEntity(entityId);
        },

        // Opens the existing permission-aware inspector without changing the object.
        showEntityProperties(entityId) {
            if (typeof window === 'undefined' || !window) return false;
            const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
            const isActive = activeIds instanceof Set ? activeIds.has(entityId)
                : Array.isArray(activeIds) && activeIds.includes(entityId);
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
            if (!entity || (!isActive && !isActiveAvatar(entity)) || !this.worldInteractions) return false;
            return !!this.worldInteractions._showProperties(
                entity,
                Math.max(20, Math.round(window.innerWidth / 2 - 170)),
                Math.max(40, Math.round(window.innerHeight / 2 - 240)),
                'Properties'
            );
        },

        // Teleport to exact coordinates while preserving camera orientation.
        // Movement smoothing is reset by WorldInteractions just like Go To.
        teleportTo(position, options) {
            return this.worldInteractions.teleportTo(position, options);
        },

        // Permission-aware, undoable spawn path shared by UI and console.
        registerUndo(entry) {
            if (!entry || typeof entry.undo !== 'function' || typeof entry.redo !== 'function') {
                return false;
            }
            if (typeof this.worldInteractions?.history?.push !== 'function') return false;
            this.worldInteractions.history.push(entry);
            return true;
        },

        pickEntity(options = {}) {
            return this.worldInteractions.pickEntity(options);
        },

        spawnEntity(type, position) {
            return this.worldInteractions.spawnEntity(type, position);
        },

        registerPointerTool(definition, options) {
            return this.worldInteractions.pointerTools.registry.register(definition, options);
        },

        registerToolbarAction(definition, options) {
            return this.worldInteractions.pointerTools.registry.registerAction(definition, options);
        },

        openWidgetSettings(id) {
            const deck = this.cyberdeck?.open(null, 'settings', 'ui:circles');
            const toggle = [...(deck?.el.querySelectorAll('.cyb-widget-visibility-toggle') || [])]
                .find(box => box.dataset.widgetId === id);
            toggle?.focus({ preventScroll:true });
            toggle?.scrollIntoView({ block:'center' });
            return deck;
        },

        openDrawingTools() {
            return this.worldInteractions?.pointerTools?.openDrawingTools();
        },

        openPointerTools() {
            return this.worldInteractions?.pointerTools?.open();
        },

        isPointerToolAssigned(button) {
            return this.worldInteractions?.pointerTools?.isAssigned(button) === true;
        },

        isLeftDragCameraEnabled() {
            return this.worldInteractions?.pointerTools?.isLeftDragCameraEnabled() === true;
        },

        canBeginPointerCamera() {
            const wi = this.worldInteractions;
            return !!wi && !wi.moveState && !wi.dragState && !wi.rotateState
                && !wi.boxState && !wi.entityPick && !wi._gizmoBusy();
        },

        isRightDragCameraEnabled() {
            return this.worldInteractions?.pointerTools?.isRightDragCameraEnabled() !== false;
        },

        isPointerDragSelectionEnabled(button) {
            return this.worldInteractions?.pointerTools?.isDragSelectionEnabled(button) ?? button === 0;
        },

        isPointerClickSelectionEnabled(button) {
            return this.worldInteractions?.pointerTools?.isClickSelectionEnabled(button) === true;
        },

        beginPointerTool(event) {
            return this.worldInteractions?.pointerTools?.begin(event) === true;
        },

        // A finger drawing with the primary Draw assignment. `begin` answers
        // false when the drag is not a stroke and should stay a cursor drag.
        getTouchStrokeTool() {
            const tools = this.worldInteractions?.pointerTools;
            if (!tools) return null;
            return {
                begin: (x, y) => tools.beginTouch(x, y),
                move: (x, y) => tools.moveTouch(x, y),
                end: (x, y, options) => tools.endTouch(x, y, options)
            };
        },

        // Permission-aware, undoable spawn with authored serializable data.
        // Used by local object templates so components and appearance travel
        // through the same history path as ordinary world creation.
        spawnEntityFromData(type, data, historyLabel = 'spawn', options = {}) {
            return this.worldInteractions.spawnEntityFromData(type, data, historyLabel, options);
        },

        // Atomic, permission-aware graph placement used by multi-object
        // Prefabs. Component runtimes start only after every object exists.
        spawnEntityGraphFromData(records, historyLabel = 'spawn graph', options = {}) {
            return this.worldInteractions.spawnEntityGraphFromData(records, historyLabel, options);
        },

        spawnBoneAnchorGraph(records, modelId, helperIds, options = {}) {
            return this.worldInteractions.spawnBoneAnchorGraph(records, modelId, helperIds, options);
        },

        // Swap one object for a whole graph as a single undo entry, restoring
        // the original if the graph cannot be placed. Unpacking a model into
        // objects is the first caller.
        replaceEntityWithGraph(sourceEntityId, records, historyLabel = 'unpack') {
            return this.worldInteractions.replaceEntityWithGraph(
                sourceEntityId, records, historyLabel);
        },

        // The IDs of the objects the user currently has selected, in selection
        // order. IDs only: the live entities and their selection helpers stay
        // inside WorldInteractions.
        getSelectedObjectIds() {
            return [...(this.worldInteractions?.selection?.keys?.() || [])];
        },

        // A sanitized snapshot of persistent entities in the active world.
        // No arbitrary entity data, window params, file manifests, or inactive
        // layer records cross this generic module-facing boundary.
        inspectActiveWorld(options = {}) {
            return this.worldInteractions.inspectActiveWorld(options);
        },

        // Permission-aware, undoable actions shared by external modules and
        // Grid's own object UI. Visitor edits retain the existing optimistic
        // request followed by owner-authoritative validation and rebroadcast.
        transformEntity(entityId, patch, historyLabel = 'transform') {
            return this.worldInteractions.transformEntity(entityId, patch, historyLabel);
        },

        setEntityPresentation(entityId, patch) {
            return this.worldInteractions.setEntityPresentation(entityId, patch);
        },

        setEntitiesMovementLocked(entityIds, locked, historyLabel = 'lock movement') {
            return this.worldInteractions.setEntitiesMovementLocked(entityIds, locked, historyLabel);
        },

        inspectEntityProperties(entityId) { return this.worldInteractions.inspectEntityProperties(entityId); },
        setEntitiesVisibility(entityIds, visible) { return this.worldInteractions.setEntitiesVisibility(entityIds, visible); },
        setEntityProperties(entityId, properties) { return this.worldInteractions.setEntityProperties(entityId, properties); },
        runWorldMutation(work) { return this.worldInteractions.history.runMutation(work); },
        inspectWorldHistory() { return this.worldInteractions.inspectWorldHistory(); },
        applyWorldHistory(action, expectedEntryId, entityIds, space) { return this.worldInteractions.applyWorldHistory(action, expectedEntryId, entityIds, space); },
        registerWorldUndo(entry, options) { return this.worldInteractions.registerWorldUndo(entry, options); },
        duplicateEntities(entityIds, options, guard) { return this.worldInteractions.duplicateEntities(entityIds, options, guard); },
        inspectDuplication(entityIds, options) { return this.worldInteractions.inspectDuplication(entityIds, options); },

        frameEntities(entityIds) {
            return this.worldInteractions.frameEntities(entityIds);
        },

        renameEntity(entityId, name, historyLabel = 'rename') {
            return this.worldInteractions.renameEntity(entityId, name, historyLabel);
        },

        removeEntity(entityId, historyLabel = 'delete') {
            return this.worldInteractions.removeEntity(entityId, historyLabel);
        },

        removeEntities(entityIds, historyLabel = 'delete', options = {}) {
            return this.worldInteractions.removeEntities(entityIds, historyLabel, options);
        },

        removeFileReferences(hashes, historyLabel = 'forget missing file') {
            return this.worldInteractions.removeFileReferences(hashes, historyLabel);
        },

        // Dispatch only an interaction already authored for an active entity;
        // this does not create a new event/action capability.
        interactEntity(entityId, source = 'module', ...options) {
            return this.worldInteractions.interactEntity(entityId, source, ...options);
        },

        // Create a managed floating window; see WindowManager.create.
        createWindow(options) {
            return this.windowManager.create(options);
        },

        // Attach a DOM surface to a Three.js anchor in the shared CSS3D
        // overlay. The returned handle owns teardown and remains deliberately
        // smaller than the managed-window lifecycle.
        createWorldSurface(options) {
            return this.windowManager.createWorldSurface(options);
        },

        // Register a window-kind builder so placed/persisted windows of
        // that kind can be rebuilt (see WindowManager.registerKind).
        // Returns a disposer the registering module should call on unload.
        registerWindowKind(kind, builder, options) {
            return this.windowManager.registerKind(kind, builder, options);
        },

        // Register a reloadable widget kind. External callers should pass
        // { owner: grid.moduleId } so it is purged on a real module unload.
        registerWidgetKind(kind, builder, options) {
            return this.widgetManager.registerKind(kind, builder, options);
        },

        // Register a searchable manual page. External callers must provide
        // { owner: grid.moduleId } and track the returned disposer with ctx.use.
        registerHelpPage(page, options) {
            return this.helpRegistry.registerPage(page, options);
        },

        listHelpPages() {
            return this.helpRegistry.listSummaries();
        },

        openHelpPage(pageId, options) {
            return this.helpMenu.openPage(pageId, options);
        },

        // Reopen the non-placeable first-login slideshow. Help keeps a
        // permanent toolbar button for this same entry point.
        openTutorial(options) {
            return this.welcomeTour?.open?.(options) || null;
        },

        // Open the commit history of one personal layer (defaults to the
        // active one). Read-only for anyone but that layer's owner.
        openLayerHistory(layerId) {
            return this.layerHistoryWindow?.open?.(layerId) || null;
        },

        // Contribute a settings section to the Cyberdeck's
        // Settings → Module Settings sub-tab. Callers must pass
        // { owner: grid.moduleId } and track the returned disposer with
        // ctx.use, exactly like registerHelpPage. render(container, context)
        // owns its own DOM and its own persistence — this registry stores no
        // values, never writes to the core user settings blob, and never hands
        // a section core.ui's scoped grid.
        registerSettingsSection(section, options) {
            return this.settingsRegistry.registerSection(section, options);
        },

        listSettingsSections() {
            return this.settingsRegistry.listSummaries();
        },

        // Contribute launcher actions to the module's own Cyberdeck → Modules
        // row: the top action becomes the row's launch button and every action
        // is offered in the row's right-click menu. Callers must pass
        // { owner: grid.moduleId } and track the returned disposer with
        // ctx.use, exactly like registerHelpPage. run() receives nothing and
        // must close over the module's own scoped grid; it is only invoked
        // while the owner is ACTIVE.
        registerModuleAction(action, options) {
            return this.moduleActionsRegistry.registerAction(action, options);
        },

        listModuleActions() {
            return this.moduleActionsRegistry.listSummaries();
        },

        runModuleAction(id) {
            return this.moduleActionsRegistry.runAction(id);
        },

        unregisterWidgetKind(kind) {
            return this.widgetManager.unregisterKind(kind);
        },

        createWidget(options) {
            return this.widgetManager.create(options);
        },

        getWidget(id) {
            return this.widgetManager.get(id);
        },

        listWidgets() {
            return this.widgetManager.listSummaries();
        },

        // Pass { preserveGroups: true } when replacing an instance against a
        // fresh builder, so the rebuild cannot dissolve a group it leads.
        removeWidget(id, options) {
            return this.widgetManager.remove(id, options);
        },

        setWidgetVisible(id, visible) {
            return this.widgetManager.setVisible(id, visible);
        },

        toggleWidget(id) {
            return this.widgetManager.toggle(id);
        },

        setWidgetPlacement(id, placement, order) {
            return this.widgetManager.setPlacement(id, placement, order);
        },

        // Discards every saved widget choice and rebuilds on the shipped
        // defaults. Returns three id lists: { restored, skipped, failed } —
        // rebuilt, left in place with no kind to rebuild from, and queued
        // because a builder declined on the way back up.
        resetWidgetLayout() {
            return this.widgetManager.resetLayout();
        },

        setWidgetPosition(id, x, y) {
            return this.widgetManager.setPosition(id, x, y);
        },

        setWidgetMovementLocked(id, locked) {
            return this.widgetManager.setMovementLocked(id, locked);
        },

        groupWidgets(sourceId, targetId) {
            return this.widgetManager.groupWidgets(sourceId, targetId);
        },

        setWidgetGroupPopoutDirection(id, direction) {
            return this.widgetManager.setGroupPopoutDirection(id, direction);
        },

        getWindowDiagnostics() {
            return this.windowManager?.getDiagnostics?.() || null;
        },

        ungroupWidget(id) {
            return this.widgetManager.ungroupWidget(id);
        }
    }
};

const CORE_UI_API_METHODS = Object.freeze(Object.keys(CoreUI.api));

export default CoreUI;

function cleanCoordinate(value) {
    if (typeof value === 'string' && !value.trim()) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function formatCoordinate(value) {
    return Number(value).toFixed(2);
}
