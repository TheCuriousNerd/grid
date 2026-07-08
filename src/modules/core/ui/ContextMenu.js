/**
 * ContextMenu - A reusable context menu component
 * 
 * Displays a dropdown menu at cursor position with customizable items.
 * Dismisses on click-away or Escape key.
 */
export class ContextMenu {
    constructor(grid) {
        this.grid = grid;
        this.container = null;
        this.visible = false;
        this.onDismiss = null;
    }

    init() {
        this._createContainer();
        this._setupEventListeners();
        console.log('[ContextMenu] Initialized');
    }

    _createContainer() {
        this.container = document.createElement('div');
        this.container.id = 'context-menu';
        this.container.className = 'context-menu';

        Object.assign(this.container.style, {
            position: 'fixed',
            display: 'none',
            minWidth: '160px',
            maxWidth: '280px',
            backgroundColor: 'rgba(20, 20, 30, 0.95)',
            backdropFilter: 'blur(12px)',
            borderRadius: '8px',
            border: '1px solid rgba(255, 255, 255, 0.1)',
            boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)',
            padding: '6px 0',
            zIndex: '100000',
            fontFamily: "'Inter', sans-serif",
            fontSize: '13px',
            overflow: 'hidden'
        });

        document.body.appendChild(this.container);
        this._injectStyles();
    }

    _injectStyles() {
        if (document.getElementById('context-menu-styles')) return;

        const style = document.createElement('style');
        style.id = 'context-menu-styles';
        style.textContent = `
            .context-menu-item {
                display: flex;
                align-items: center;
                padding: 8px 14px;
                color: rgba(255, 255, 255, 0.9);
                cursor: pointer;
                transition: background-color 0.15s ease;
                user-select: none;
            }

            .context-menu-item:hover {
                background-color: rgba(99, 102, 241, 0.3);
            }

            .context-menu-item.disabled {
                color: rgba(255, 255, 255, 0.3);
                cursor: not-allowed;
            }

            .context-menu-item.disabled:hover {
                background-color: transparent;
            }

            .context-menu-item-icon {
                width: 20px;
                margin-right: 10px;
                text-align: center;
                font-size: 14px;
            }

            .context-menu-item-label {
                flex: 1;
            }

            .context-menu-separator {
                height: 1px;
                background: rgba(255, 255, 255, 0.1);
                margin: 6px 0;
            }

            .context-menu-header {
                padding: 8px 14px;
                color: rgba(255, 255, 255, 0.5);
                font-size: 11px;
                font-weight: 600;
                text-transform: uppercase;
                letter-spacing: 0.5px;
            }

            .context-menu-item-arrow {
                margin-left: auto;
                padding-left: 12px;
                opacity: 0.5;
            }

            .context-submenu {
                position: fixed;
                display: none;
                min-width: 160px;
                max-width: 280px;
                background-color: rgba(20, 20, 30, 0.95);
                backdrop-filter: blur(12px);
                border-radius: 8px;
                border: 1px solid rgba(255, 255, 255, 0.1);
                box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
                padding: 6px 0;
                z-index: 100001;
                font-family: 'Inter', sans-serif;
                font-size: 13px;
                overflow: hidden;
            }

            .context-submenu.visible {
                display: block;
            }
        `;
        document.head.appendChild(style);
    }

    _setupEventListeners() {
        // Handlers are kept so destroy() can remove them.
        this._onDocMouseDown = (e) => {
            // Check if clicking on main menu or any submenu
            const clickedInMenu = this.container.contains(e.target);
            const clickedInSubmenu = this.activeSubmenus?.some(submenu => submenu.contains(e.target));

            if (this.visible && !clickedInMenu && !clickedInSubmenu) {
                this.hide();
            }
        };
        document.addEventListener('mousedown', this._onDocMouseDown);

        this._onDocKeyDown = (e) => {
            if (this.visible && e.key === 'Escape') {
                this.hide();
            }
        };
        document.addEventListener('keydown', this._onDocKeyDown);
    }

    destroy() {
        this.hide();
        if (this._onDocMouseDown) document.removeEventListener('mousedown', this._onDocMouseDown);
        if (this._onDocKeyDown) document.removeEventListener('keydown', this._onDocKeyDown);
        this._onDocMouseDown = null;
        this._onDocKeyDown = null;
        this.container?.remove();
        this.container = null;
        document.getElementById('context-menu-styles')?.remove();
    }

    /**
     * Show the context menu at a position
     * @param {number} x - X position (screen coordinates)
     * @param {number} y - Y position (screen coordinates)
     * @param {Array} items - Menu items: { label, icon?, action?, disabled?, separator?, header?, submenu? }
     * @param {Object} context - Optional context data passed to actions
     */
    show(x, y, items, context = {}) {
        // Build menu content
        this.container.innerHTML = '';
        this.activeSubmenus = [];

        for (const item of items) {
            if (item.separator) {
                const sep = document.createElement('div');
                sep.className = 'context-menu-separator';
                this.container.appendChild(sep);
                continue;
            }

            if (item.header) {
                const header = document.createElement('div');
                header.className = 'context-menu-header';
                header.textContent = item.header;
                this.container.appendChild(header);
                continue;
            }

            const menuItem = document.createElement('div');
            menuItem.className = 'context-menu-item';
            if (item.disabled) {
                menuItem.classList.add('disabled');
            }

            if (item.icon) {
                const icon = document.createElement('span');
                icon.className = 'context-menu-item-icon';
                icon.textContent = item.icon;
                menuItem.appendChild(icon);
            }

            const label = document.createElement('span');
            label.className = 'context-menu-item-label';
            label.textContent = item.label;
            menuItem.appendChild(label);

            // Add submenu support
            if (item.submenu && item.submenu.length > 0) {
                const arrow = document.createElement('span');
                arrow.className = 'context-menu-item-arrow';
                arrow.textContent = '▶';
                menuItem.appendChild(arrow);

                if (!item.disabled) {
                    menuItem.addEventListener('mouseenter', () => {
                        this._showSubmenu(menuItem, item.submenu, context, 0);
                    });
                }
            } else {
                // Hovering a plain item closes any open submenu chain
                menuItem.addEventListener('mouseenter', () => this._hideSubmenus(0));
                if (!item.disabled && item.action) {
                    menuItem.addEventListener('click', (e) => {
                        e.stopPropagation();
                        this.hide();
                        item.action(context);
                    });
                }
            }

            this.container.appendChild(menuItem);
        }

        // Position the menu
        this.container.style.display = 'block';

        // Adjust position to stay within viewport
        const rect = this.container.getBoundingClientRect();
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;

        let adjustedX = x;
        let adjustedY = y;

        if (x + rect.width > viewportWidth) {
            adjustedX = viewportWidth - rect.width - 10;
        }
        if (y + rect.height > viewportHeight) {
            adjustedY = viewportHeight - rect.height - 10;
        }

        this.container.style.left = `${Math.max(10, adjustedX)}px`;
        this.container.style.top = `${Math.max(10, adjustedY)}px`;

        this.visible = true;
    }

    _showSubmenu(parentItem, items, context, depth = 0) {
        // Close submenus at this depth and deeper; ancestors stay open
        this._hideSubmenus(depth);

        const submenu = document.createElement('div');
        submenu.className = 'context-submenu visible';
        submenu._depth = depth;

        for (const item of items) {
            if (item.separator) {
                const sep = document.createElement('div');
                sep.className = 'context-menu-separator';
                submenu.appendChild(sep);
                continue;
            }

            if (item.header) {
                const header = document.createElement('div');
                header.className = 'context-menu-header';
                header.textContent = item.header;
                submenu.appendChild(header);
                continue;
            }

            const menuItem = document.createElement('div');
            menuItem.className = 'context-menu-item';
            if (item.disabled) {
                menuItem.classList.add('disabled');
            }

            if (item.icon) {
                const icon = document.createElement('span');
                icon.className = 'context-menu-item-icon';
                icon.textContent = item.icon;
                menuItem.appendChild(icon);
            }

            const label = document.createElement('span');
            label.className = 'context-menu-item-label';
            label.textContent = item.label;
            menuItem.appendChild(label);

            if (item.submenu && item.submenu.length > 0) {
                const arrow = document.createElement('span');
                arrow.className = 'context-menu-item-arrow';
                arrow.textContent = '▶';
                menuItem.appendChild(arrow);

                if (!item.disabled) {
                    menuItem.addEventListener('mouseenter', () => {
                        this._showSubmenu(menuItem, item.submenu, context, depth + 1);
                    });
                }
            } else {
                menuItem.addEventListener('mouseenter', () => this._hideSubmenus(depth + 1));
                if (!item.disabled && item.action) {
                    menuItem.addEventListener('click', (e) => {
                        e.stopPropagation();
                        this.hide();
                        item.action(context);
                    });
                }
            }

            submenu.appendChild(menuItem);
        }

        document.body.appendChild(submenu);
        this.activeSubmenus.push(submenu);

        // Position submenu next to parent item
        const parentRect = parentItem.getBoundingClientRect();
        const submenuRect = submenu.getBoundingClientRect();

        let submenuX = parentRect.right + 2;
        let submenuY = parentRect.top;

        // Adjust if submenu goes off screen
        if (submenuX + submenuRect.width > window.innerWidth) {
            submenuX = parentRect.left - submenuRect.width - 2;
        }
        if (submenuY + submenuRect.height > window.innerHeight) {
            submenuY = window.innerHeight - submenuRect.height - 10;
        }

        submenu.style.left = `${submenuX}px`;
        submenu.style.top = `${submenuY}px`;
    }

    _hideSubmenus(fromDepth = 0) {
        if (!this.activeSubmenus) return;
        this.activeSubmenus = this.activeSubmenus.filter(submenu => {
            if ((submenu._depth ?? 0) >= fromDepth) {
                submenu.remove();
                return false;
            }
            return true;
        });
    }

    hide() {
        this._hideSubmenus();
        this.container.style.display = 'none';
        this.visible = false;

        if (this.onDismiss) {
            this.onDismiss();
            this.onDismiss = null;
        }
    }

    isVisible() {
        return this.visible;
    }
}
