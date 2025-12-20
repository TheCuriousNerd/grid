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
        `;
        document.head.appendChild(style);
    }

    _setupEventListeners() {
        // Click outside to dismiss
        document.addEventListener('mousedown', (e) => {
            if (this.visible && !this.container.contains(e.target)) {
                this.hide();
            }
        });

        // Escape to dismiss
        document.addEventListener('keydown', (e) => {
            if (this.visible && e.key === 'Escape') {
                this.hide();
            }
        });
    }

    /**
     * Show the context menu at a position
     * @param {number} x - X position (screen coordinates)
     * @param {number} y - Y position (screen coordinates)
     * @param {Array} items - Menu items: { label, icon?, action?, disabled?, separator?, header? }
     * @param {Object} context - Optional context data passed to actions
     */
    show(x, y, items, context = {}) {
        // Build menu content
        this.container.innerHTML = '';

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

            if (!item.disabled && item.action) {
                menuItem.addEventListener('click', () => {
                    this.hide();
                    item.action(context);
                });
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

    hide() {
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
