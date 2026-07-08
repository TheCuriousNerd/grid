/**
 * ObjectsMenu - a window (O key) listing every object in the current space.
 *
 * Each row shows the entity's icon, name and position. Right-clicking a row
 * opens the same entity context menu as right-clicking the object in the
 * world (WorldInteractions listens for 'entity:rightclicked'), so all
 * actions and permission gating are shared. The list refreshes live as
 * entities spawn and despawn.
 *
 * Registered as window kind 'objects-menu' so a placed-in-world copy can be
 * rebuilt after reload or adopted by peers.
 */
const TYPE_ICONS = {
    'core:cube': '⬛',
    'core:sphere': '⚪',
    'core:pyramid': '🔺',
    'core:file': '📄',
    'core:directory': '📁',
    'core:window': '🪟'
};

export class ObjectsMenu {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
    }

    init() {
        this._injectStyles();

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyO', 'toggleObjectsMenu');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleObjectsMenu', this._toggleHandler);
        }

        this.windowManager?.registerKind?.('objects-menu', () => this._buildOptions());

        // Refresh every objects-menu list on screen — the desktop copy and
        // any placed-in-world copies all update together.
        const refresh = () => {
            for (const listEl of document.querySelectorAll('.objects-menu-list')) {
                this._renderList(listEl);
            }
        };
        this.grid.modules.on('entity:spawned', refresh);
        this.grid.modules.on('entity:removed', refresh);
        this.grid.modules.on('space:loaded', refresh);
    }

    // Thin, theme-matched scrollbar for the object list. Firefox uses the
    // scrollbar-* properties; WebKit/Chromium uses the ::-webkit-scrollbar
    // pseudo-elements, which can't be set inline — hence a stylesheet.
    _injectStyles() {
        if (document.getElementById('objects-menu-styles')) return;
        const style = document.createElement('style');
        style.id = 'objects-menu-styles';
        style.textContent =
            '.objects-menu-list{scrollbar-width:thin;scrollbar-color:#555 transparent;}' +
            '.objects-menu-list::-webkit-scrollbar{width:8px;}' +
            '.objects-menu-list::-webkit-scrollbar-track{background:transparent;}' +
            '.objects-menu-list::-webkit-scrollbar-thumb{background:#4a4a58;border-radius:4px;' +
            'border:2px solid transparent;background-clip:padding-box;}' +
            '.objects-menu-list::-webkit-scrollbar-thumb:hover{background:#66667a;background-clip:padding-box;}';
        document.head.appendChild(style);
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleObjectsMenu', this._toggleHandler);
            this._toggleHandler = null;
        }
        document.getElementById('objects-menu-styles')?.remove();
    }

    toggle() {
        // O toggles the desktop copy only. A copy placed into 3D space has
        // an entityId; those are left untouched, so pressing O never
        // retracts a window someone parked in the world — it just opens a
        // fresh desktop one alongside it.
        const desktopWin = [...this.windowManager.windows].find(
            (w) => w.kind === 'objects-menu' && !w.entityId
        );
        if (desktopWin) {
            desktopWin.close();
            return;
        }

        this.windowManager.create({
            ...this._buildOptions(),
            x: window.innerWidth - 320,
            y: 90,
            kind: 'objects-menu',
            params: {}
        });
    }

    // Window-kind builder: returns create() options with a live list.
    _buildOptions() {
        const content = document.createElement('div');
        content.className = 'objects-menu-list';
        content.style.cssText = 'max-height:320px;overflow-y:auto;margin:-4px -6px;padding-right:2px;';
        this._renderList(content);

        return {
            title: 'Objects',
            content,
            width: 280
        };
    }

    _entityLabel(entity) {
        const typeName = entity.type.split(':')[1] || entity.type;
        return entity.data?.name
            || entity.data?.title
            || typeName.charAt(0).toUpperCase() + typeName.slice(1);
    }

    _renderList(listEl) {
        // Called both at build time (element still detached — fine) and on
        // live refresh with an on-screen element.
        if (!listEl) return;
        listEl.innerHTML = '';

        const entities = this.grid.modules.get('core.entities');
        const all = (entities?.api?.getAll?.() || [])
            .filter((entity) => entity.type !== 'core:avatar')
            .sort((a, b) => this._entityLabel(a).localeCompare(this._entityLabel(b)));

        if (all.length === 0) {
            const empty = document.createElement('div');
            empty.textContent = 'No objects in this space';
            empty.style.cssText = 'color:#888;padding:8px 6px;text-align:center;';
            listEl.appendChild(empty);
            return;
        }

        for (const entity of all) {
            const row = document.createElement('div');
            row.style.cssText =
                'display:flex;align-items:center;gap:8px;padding:5px 6px;border-radius:4px;cursor:context-menu;';
            row.addEventListener('mouseenter', () => { row.style.background = 'rgba(68,170,255,0.15)'; });
            row.addEventListener('mouseleave', () => { row.style.background = 'none'; });

            const icon = document.createElement('span');
            icon.textContent = TYPE_ICONS[entity.type] || '📦';
            icon.style.cssText = 'font-size:12px;flex-shrink:0;';

            const name = document.createElement('span');
            name.textContent = this._entityLabel(entity);
            name.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';

            const pos = document.createElement('span');
            const { x, y, z } = entity.position;
            pos.textContent = `${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)}`;
            pos.style.cssText = 'color:#777;font-size:11px;flex-shrink:0;';

            row.append(icon, name, pos);

            // Same entity menu as right-clicking the object in the world.
            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.grid.modules.emit('entity:rightclicked', {
                    entityId: entity.id,
                    screenX: e.clientX,
                    screenY: e.clientY
                });
            });

            listEl.appendChild(row);
        }
    }
}
