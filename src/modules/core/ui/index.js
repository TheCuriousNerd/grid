import { UIManager } from './UIManager.js';
import { MainMenu } from './MainMenu.js';
import { SpaceMap } from './SpaceMap.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.ui loading...');

        this.manager = new UIManager();
        this.manager.init();

        this.mainMenu = new MainMenu(grid);
        this.mainMenu.init();

        this.spaceMap = new SpaceMap(grid);
        this.spaceMap.init();

        // Bind API
        this.api.showNotification = this.api.showNotification.bind(this);
        this.api.addElement = this.api.addElement.bind(this);
        this.api.removeElement = this.api.removeElement.bind(this);

        // Listen to events
        if (grid.modules.on) {
            grid.modules.on('space:loaded', (data) => {
                this.api.showNotification(`Entered Space: ${data.name}`);
            });
        }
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
        }
    }
};
