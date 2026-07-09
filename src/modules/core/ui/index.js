import { UIManager } from './UIManager.js';
import { MainMenu } from './MainMenu.js';
import { SpaceMap } from './SpaceMap.js';
import { ContextMenu } from './ContextMenu.js';
import { ChatPanel } from './ChatPanel.js';
import { WorldInteractions } from './WorldInteractions.js';
import { WindowManager } from './WindowManager.js';
import { ObjectsMenu } from './ObjectsMenu.js';
import { HelpMenu } from './HelpMenu.js';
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

        this.friendsList = new FriendsList(grid);
        this.friendsList.init(this.manager);

        this.partyHUD = new PartyHUD(grid);
        this.partyHUD.init(this.manager, this.api);

        // Bind API
        this.api.showNotification = this.api.showNotification.bind(this);
        this.api.addElement = this.api.addElement.bind(this);
        this.api.removeElement = this.api.removeElement.bind(this);
        this.api.showContextMenu = this.api.showContextMenu.bind(this);
        this.api.hideContextMenu = this.api.hideContextMenu.bind(this);
        this.api.createWindow = this.api.createWindow.bind(this);
        this.api.registerWindowKind = this.api.registerWindowKind.bind(this);

        // Listen to events
        if (grid.modules.on) {
            grid.modules.on('space:loaded', (data) => {
                this.api.showNotification(`Entered Space: ${data.name}`);
            });
        }
    },

    onUpdate(deltaTime) {
        // Keeps dragged/held objects anchored to the camera while moving.
        this.worldInteractions?.onUpdate?.(deltaTime);
        // Renders windows placed into 3D space.
        this.windowManager?.onUpdate?.(deltaTime);
    },

    onUnload(grid, { reloading } = {}) {
        // Copy before WindowManager.destroy clears the registry.
        const windowKinds = reloading && this.windowManager
            ? new Map(this.windowManager.kinds)
            : null;

        // Reverse creation order; each destroy is isolated so one broken
        // component can't leave the rest of the UI half-alive.
        const components = [
            this.partyHUD, this.friendsList, this.helpMenu, this.objectsMenu,
            this.worldInteractions, this.chatPanel, this.contextMenu,
            this.spaceMap, this.windowManager, this.mainMenu, this.manager,
        ];
        for (const component of components) {
            try {
                component?.destroy?.();
            } catch (e) {
                console.error('[UI] Error destroying component:', e);
            }
        }
        this.partyHUD = this.friendsList = this.helpMenu = this.objectsMenu = null;
        this.worldInteractions = this.chatPanel = this.contextMenu = null;
        this.spaceMap = this.windowManager = this.mainMenu = this.manager = null;

        if (windowKinds) return { windowKinds };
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

        // Create a managed floating window; see WindowManager.create.
        createWindow(options) {
            return this.windowManager.create(options);
        },

        // Register a window-kind builder so placed/persisted windows of
        // that kind can be rebuilt (see WindowManager.registerKind).
        // Returns a disposer the registering module should call on unload.
        registerWindowKind(kind, builder) {
            return this.windowManager.registerKind(kind, builder);
        }
    }
};
