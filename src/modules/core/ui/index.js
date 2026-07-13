import { UIManager } from './UIManager.js';
import { MainMenu } from './MainMenu.js';
import { SpaceMap } from './SpaceMap.js';
import { ContextMenu } from './ContextMenu.js';
import { ChatPanel } from './ChatPanel.js';
import { WorldInteractions } from './WorldInteractions.js';
import { WindowManager } from './WindowManager.js';
import { WidgetManager } from './WidgetManager.js';
import { Minimap } from './Minimap.js';
import { ObjectsMenu } from './ObjectsMenu.js';
import { HelpMenu } from './HelpMenu.js';
import { CyberdeckWindow } from './CyberdeckWindow.js';
import { FriendsList } from './FriendsList.js';
import { PartyHUD } from './PartyHUD.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.ui loading...');

        this.manager = new UIManager();
        this.manager.init();

        this.mainMenu = new MainMenu(grid);
        this.mainMenu.init();

        this.windowManager = new WindowManager(grid);
        // Hot reload: window kinds other modules registered survive the swap.
        this.windowManager.init(ctx?.previousState?.windowKinds);

        this.widgetManager = new WidgetManager(grid, this.manager);
        // Hot reload: foreign widget builders and live instance descriptors
        // survive, but their DOM is always rebuilt under the fresh ui root.
        this.widgetManager.init(ctx?.previousState?.widgetState);

        this.minimap = new Minimap(grid, this.widgetManager);
        this.minimap.init();

        this.spaceMap = new SpaceMap(grid, this.windowManager);
        this.spaceMap.init();

        this.contextMenu = new ContextMenu(grid);
        this.contextMenu.init();

        this.chatPanel = new ChatPanel(grid);
        this.chatPanel.init(); // Don't await - let it initialize async

        this.worldInteractions = new WorldInteractions(grid, this.windowManager);
        this.worldInteractions.init();

        this.objectsMenu = new ObjectsMenu(grid, this.windowManager);
        this.objectsMenu.init();

        this.helpMenu = new HelpMenu(grid, this.windowManager);
        this.helpMenu.init();

        this.cyberdeck = new CyberdeckWindow(grid, this.windowManager);
        this.cyberdeck.init();

        this.friendsList = new FriendsList(grid);
        this.friendsList.init(this.widgetManager);

        this.partyHUD = new PartyHUD(grid);
        this.partyHUD.init(this.widgetManager, this.api);

        // Internal producers have now replaced builders captured from the
        // previous core.ui instance. Restore placed windows and foreign
        // widgets only after that handoff, so no stale UI closure is used.
        this.windowManager.restore();
        this.widgetManager.restore();

        // Bind API
        this.api.showNotification = this.api.showNotification.bind(this);
        this.api.addElement = this.api.addElement.bind(this);
        this.api.removeElement = this.api.removeElement.bind(this);
        this.api.showContextMenu = this.api.showContextMenu.bind(this);
        this.api.hideContextMenu = this.api.hideContextMenu.bind(this);
        this.api.showUserProfile = this.api.showUserProfile.bind(this);
        this.api.openCyberdeck = this.api.openCyberdeck.bind(this);
        this.api.goToEntity = this.api.goToEntity.bind(this);
        this.api.createWindow = this.api.createWindow.bind(this);
        this.api.registerWindowKind = this.api.registerWindowKind.bind(this);
        this.api.registerWidgetKind = this.api.registerWidgetKind.bind(this);
        this.api.unregisterWidgetKind = this.api.unregisterWidgetKind.bind(this);
        this.api.createWidget = this.api.createWidget.bind(this);
        this.api.getWidget = this.api.getWidget.bind(this);
        this.api.listWidgets = this.api.listWidgets.bind(this);
        this.api.removeWidget = this.api.removeWidget.bind(this);
        this.api.setWidgetVisible = this.api.setWidgetVisible.bind(this);
        this.api.toggleWidget = this.api.toggleWidget.bind(this);
        this.api.setWidgetPlacement = this.api.setWidgetPlacement.bind(this);
        this.api.setWidgetPosition = this.api.setWidgetPosition.bind(this);
        this.api.setWidgetMovementLocked = this.api.setWidgetMovementLocked.bind(this);

        // Listen to events
        if (grid.modules.on) {
            grid.modules.on('space:loaded', (data) => {
                this.api.showNotification(`Entered Space: ${data.name}`);
            });
        }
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
        // Renders windows placed into 3D space.
        this.windowManager?.onUpdate?.(deltaTime);
        // Lightweight Canvas2D redraw, throttled internally and skipped while hidden.
        this.minimap?.update?.(deltaTime);
    },

    onUnload(grid, { reloading } = {}) {
        // Copy before WindowManager.destroy clears the registry.
        const windowKinds = reloading && this.windowManager
            ? new Map(this.windowManager.kinds)
            : null;
        const widgetState = reloading && this.widgetManager
            ? this.widgetManager.captureState()
            : null;

        // Reverse creation order; each destroy is isolated so one broken
        // component can't leave the rest of the UI half-alive.
        const components = [
            this.partyHUD, this.friendsList, this.cyberdeck, this.helpMenu,
            this.objectsMenu,
            this.worldInteractions, this.chatPanel, this.contextMenu,
            this.spaceMap, this.minimap, this.widgetManager, this.windowManager,
            this.mainMenu, this.manager,
        ];
        for (const component of components) {
            try {
                component?.destroy?.();
            } catch (e) {
                console.error('[UI] Error destroying component:', e);
            }
        }
        this.partyHUD = this.friendsList = this.cyberdeck = this.helpMenu = this.objectsMenu = null;
        this.worldInteractions = this.chatPanel = this.contextMenu = null;
        this.spaceMap = this.minimap = this.widgetManager = this.windowManager = null;
        this.mainMenu = this.manager = null;

        if (windowKinds || widgetState) return { windowKinds, widgetState };
    },

    api: {
        showNotification(text, duration) {
            this.manager.showNotification(text, duration);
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

        // Open your own deck on a specific tab ('profile'|'avatar'|'modules').
        openCyberdeck(tab = null) {
            return this.cyberdeck?.open?.(null, tab) || null;
        },

        // Teleport near an entity and face it. Entity lookup happens inside
        // WorldInteractions so callers remain safe across movement/reloads.
        goToEntity(entityId) {
            return this.worldInteractions.goToEntity(entityId);
        },

        // Create a managed floating window; see WindowManager.create.
        createWindow(options) {
            return this.windowManager.create(options);
        },

        // Register a window-kind builder so placed/persisted windows of
        // that kind can be rebuilt (see WindowManager.registerKind).
        // Returns a disposer the registering module should call on unload.
        registerWindowKind(kind, builder) {
            return this.windowManager.registerKind(kind, builder);
        },

        // Register a reloadable widget kind. External callers should pass
        // { owner: grid.moduleId } so it is purged on a real module unload.
        registerWidgetKind(kind, builder, options) {
            return this.widgetManager.registerKind(kind, builder, options);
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

        removeWidget(id) {
            return this.widgetManager.remove(id);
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

        setWidgetPosition(id, x, y) {
            return this.widgetManager.setPosition(id, x, y);
        },

        setWidgetMovementLocked(id, locked) {
            return this.widgetManager.setMovementLocked(id, locked);
        }
    }
};
