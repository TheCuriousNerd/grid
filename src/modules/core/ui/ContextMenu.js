// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { focusWithoutScrolling } from './ScrollPreservation.js';
import { renderIconValue, setGridIcon } from './icons/GridIcon.js';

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
        this.container.setAttribute('role', 'menu');
        this.container.setAttribute('aria-hidden', 'true');

        Object.assign(this.container.style, {
            position: 'fixed',
            display: 'none',
            minWidth: '160px',
            maxWidth: '280px',
            backgroundColor: '#14141e',
            borderRadius: '8px',
            border: '1px solid rgba(255, 255, 255, 0.1)',
            boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)',
            padding: '6px 0',
            zIndex: '100000',
            fontFamily: "'Inter', sans-serif",
            fontSize: '13px',
            maxHeight: 'calc(100vh - 20px)',
            boxSizing: 'border-box',
            overflowX: 'hidden',
            overflowY: 'auto'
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
                height: 20px;
                margin-right: 10px;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                font-size: 14px;
            }

            .context-menu-item-icon .grid-icon { width: 18px; height: 18px; }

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
                background-color: #14141e;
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
            if (!this.visible) return;
            const menu = e.target?.closest?.('.context-menu, .context-submenu');
            if (!menu) return;

            // The menu owns keyboard input while focused; prevent global O,
            // WASD, and other Grid bindings from firing behind it.
            e.stopPropagation();
            if (e.key === 'Escape') {
                e.preventDefault();
                this.hide();
            } else if (e.key === 'Tab') {
                this.hide();
            } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
                e.preventDefault();
                this._moveFocus(menu, e.target, e.key);
            } else if (e.key === 'ArrowLeft' && menu.classList.contains('context-submenu')) {
                e.preventDefault();
                const parent = menu._parentItem;
                this._hideSubmenus(menu._depth ?? 0);
                parent?.focus?.();
            }
        };
        document.addEventListener('keydown', this._onDocKeyDown);

        this._onDocKeyUp = (e) => {
            if (!this.visible) return;
            if (e.target?.closest?.('.context-menu, .context-submenu')) e.stopPropagation();
        };
        document.addEventListener('keyup', this._onDocKeyUp);
    }

    destroy() {
        this.hide();
        if (this._onDocMouseDown) document.removeEventListener('mousedown', this._onDocMouseDown);
        if (this._onDocKeyDown) document.removeEventListener('keydown', this._onDocKeyDown);
        if (this._onDocKeyUp) document.removeEventListener('keyup', this._onDocKeyUp);
        this._onDocMouseDown = null;
        this._onDocKeyDown = null;
        this._onDocKeyUp = null;
        this.container?.remove();
        this.container = null;
        document.getElementById('context-menu-styles')?.remove();
    }

    /**
     * Show the context menu at a position
     * @param {number} x - X position (screen coordinates)
     * @param {number} y - Y position (screen coordinates)
     * @param {Array} items - Menu items: { label, icon?, action?, disabled?, checked?, role?, separator?, header?, submenu? }
     * @param {Object} context - Optional context data passed to actions
     */
    show(x, y, items, context = {}) {
        // A second context-menu invocation can arrive while a submenu chain is
        // still open (for example, right-clicking another object). Remove that
        // separately-mounted DOM before replacing the main menu so stale
        // actions cannot remain visible or escape the next hide(). Preserve
        // the original return target rather than adopting a submenu item that
        // is about to be detached.
        const previousReturnFocus = this.visible ? this.returnFocus : null;
        this._hideSubmenus();
        this.returnFocus = previousReturnFocus?.isConnected
            ? previousReturnFocus
            : document.activeElement;
        // Build menu content
        this.container.innerHTML = '';
        this.activeSubmenus = [];

        for (const item of items) {
            if (item.separator) {
                const sep = document.createElement('div');
                sep.className = 'context-menu-separator';
                sep.setAttribute('role', 'separator');
                this.container.appendChild(sep);
                continue;
            }

            if (item.header) {
                const header = document.createElement('div');
                header.className = 'context-menu-header';
                header.textContent = item.header;
                header.setAttribute('role', 'presentation');
                this.container.appendChild(header);
                continue;
            }

            const menuItem = document.createElement('div');
            menuItem.className = 'context-menu-item';
            menuItem.setAttribute('role', item.role || 'menuitem');
            if (typeof item.checked === 'boolean') {
                menuItem.setAttribute('aria-checked', String(item.checked));
            }
            if (item.disabled) {
                menuItem.classList.add('disabled');
                menuItem.setAttribute('aria-disabled', 'true');
                menuItem.tabIndex = -1;
            } else {
                menuItem.tabIndex = -1;
            }

            if (item.icon) {
                const icon = document.createElement('span');
                icon.className = 'context-menu-item-icon';
                renderIconValue(icon, item.icon, { size: 18 });
                menuItem.appendChild(icon);
            }

            const label = document.createElement('span');
            label.className = 'context-menu-item-label';
            label.textContent = item.label;
            menuItem.appendChild(label);

            // Add submenu support
            if (item.submenu && item.submenu.length > 0) {
                menuItem.setAttribute('aria-haspopup', 'menu');
                menuItem.setAttribute('aria-expanded', 'false');
                const arrow = document.createElement('span');
                arrow.className = 'context-menu-item-arrow';
                setGridIcon(arrow, 'chevronRight', { size: 14 });
                menuItem.appendChild(arrow);

                if (!item.disabled) {
                    menuItem.addEventListener('mouseenter', () => {
                        this._showSubmenu(menuItem, item.submenu, context, 0);
                    });
                    menuItem.addEventListener('keydown', (e) => {
                        if (!['Enter', ' ', 'ArrowRight'].includes(e.key)) return;
                        e.preventDefault();
                        this._showSubmenu(menuItem, item.submenu, context, 0);
                        this._focusFirst(this.activeSubmenus.at(-1));
                    });
                }
            } else {
                // Hovering a plain item closes any open submenu chain
                menuItem.addEventListener('mouseenter', () => this._hideSubmenus(0));
                if (!item.disabled && item.action) {
                    const activate = (e) => {
                        e.stopPropagation();
                        e.preventDefault?.();
                        this.hide();
                        item.action(context);
                    };
                    menuItem.addEventListener('click', activate);
                    menuItem.addEventListener('keydown', (e) => {
                        if (e.key === 'Enter' || e.key === ' ') activate(e);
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
        this.container.setAttribute('aria-hidden', 'false');
        this._focusFirst(this.container);
    }

    _showSubmenu(parentItem, items, context, depth = 0) {
        // Close submenus at this depth and deeper; ancestors stay open
        this._hideSubmenus(depth);

        const submenu = document.createElement('div');
        submenu.className = 'context-submenu visible';
        submenu.setAttribute('role', 'menu');
        submenu._depth = depth;
        submenu._parentItem = parentItem;
        parentItem.setAttribute('aria-expanded', 'true');

        for (const item of items) {
            if (item.separator) {
                const sep = document.createElement('div');
                sep.className = 'context-menu-separator';
                sep.setAttribute('role', 'separator');
                submenu.appendChild(sep);
                continue;
            }

            if (item.header) {
                const header = document.createElement('div');
                header.className = 'context-menu-header';
                header.textContent = item.header;
                header.setAttribute('role', 'presentation');
                submenu.appendChild(header);
                continue;
            }

            const menuItem = document.createElement('div');
            menuItem.className = 'context-menu-item';
            menuItem.setAttribute('role', item.role || 'menuitem');
            if (typeof item.checked === 'boolean') {
                menuItem.setAttribute('aria-checked', String(item.checked));
            }
            if (item.disabled) {
                menuItem.classList.add('disabled');
                menuItem.setAttribute('aria-disabled', 'true');
                menuItem.tabIndex = -1;
            } else {
                menuItem.tabIndex = -1;
            }

            if (item.icon) {
                const icon = document.createElement('span');
                icon.className = 'context-menu-item-icon';
                renderIconValue(icon, item.icon, { size: 18 });
                menuItem.appendChild(icon);
            }

            const label = document.createElement('span');
            label.className = 'context-menu-item-label';
            label.textContent = item.label;
            menuItem.appendChild(label);

            if (item.submenu && item.submenu.length > 0) {
                menuItem.setAttribute('aria-haspopup', 'menu');
                menuItem.setAttribute('aria-expanded', 'false');
                const arrow = document.createElement('span');
                arrow.className = 'context-menu-item-arrow';
                setGridIcon(arrow, 'chevronRight', { size: 14 });
                menuItem.appendChild(arrow);

                if (!item.disabled) {
                    menuItem.addEventListener('mouseenter', () => {
                        this._showSubmenu(menuItem, item.submenu, context, depth + 1);
                    });
                    menuItem.addEventListener('keydown', (e) => {
                        if (!['Enter', ' ', 'ArrowRight'].includes(e.key)) return;
                        e.preventDefault();
                        this._showSubmenu(menuItem, item.submenu, context, depth + 1);
                        this._focusFirst(this.activeSubmenus.at(-1));
                    });
                }
            } else {
                menuItem.addEventListener('mouseenter', () => this._hideSubmenus(depth + 1));
                if (!item.disabled && item.action) {
                    const activate = (e) => {
                        e.stopPropagation();
                        e.preventDefault?.();
                        this.hide();
                        item.action(context);
                    };
                    menuItem.addEventListener('click', activate);
                    menuItem.addEventListener('keydown', (e) => {
                        if (e.key === 'Enter' || e.key === ' ') activate(e);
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
                submenu._parentItem?.setAttribute?.('aria-expanded', 'false');
                submenu.remove();
                return false;
            }
            return true;
        });
    }

    _moveFocus(menu, current, key) {
        const items = [...menu.querySelectorAll('.context-menu-item:not(.disabled)')];
        if (!items.length) return;
        let index = items.indexOf(current);
        if (key === 'Home') index = 0;
        else if (key === 'End') index = items.length - 1;
        else if (key === 'ArrowUp') index = index <= 0 ? items.length - 1 : index - 1;
        else index = index < 0 || index === items.length - 1 ? 0 : index + 1;
        for (const item of items) item.tabIndex = -1;
        items[index].tabIndex = 0;
        items[index].focus?.();
    }

    _focusFirst(menu) {
        const first = menu?.querySelector?.('.context-menu-item:not(.disabled)');
        if (!first) return;
        first.tabIndex = 0;
        first.focus?.();
    }

    hide() {
        this._hideSubmenus();
        this.container.style.display = 'none';
        this.container.setAttribute('aria-hidden', 'true');
        this.visible = false;

        const returnFocus = this.returnFocus;
        this.returnFocus = null;
        // A menu is often dismissed long after it opened, and the list behind
        // it may have been scrolled in the meantime. Handing focus back must
        // not drag that list back to the row the menu was opened from.
        if (returnFocus?.isConnected) focusWithoutScrolling(returnFocus);

        if (this.onDismiss) {
            this.onDismiss();
            this.onDismiss = null;
        }
    }

    isVisible() {
        return this.visible;
    }
}
