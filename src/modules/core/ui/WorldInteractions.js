import * as THREE from 'three';

/**
 * WorldInteractions - click/right-click behavior for the 3D world.
 *
 * - Right-click on empty ground: spawn menu (cube / sphere / pyramid)
 * - Right-click on an entity: entity actions (move / clone / delete, open/download for files)
 * - Double-click on an entity: default interaction (e.g. open file)
 * - Move mode: object follows the ground-plane cursor, click places it, Escape cancels
 *
 * Menu items are permission-gated for local contexts; while visiting another
 * user's layer the owner is authoritative and denials roll the change back.
 * Avatar entities are handled by core.presence and are skipped here.
 */
const SPAWNABLE = [
    { label: 'Cube', icon: '⬛', type: 'core:cube' },
    { label: 'Sphere', icon: '⚪', type: 'core:sphere' },
    { label: 'Pyramid', icon: '🔺', type: 'core:pyramid' }
];

export class WorldInteractions {
    constructor(grid) {
        this.grid = grid;
        this.moveState = null; // { entity, originalPosition }

        this._onMoveMouseMove = this._onMoveMouseMove.bind(this);
        this._onMoveClick = this._onMoveClick.bind(this);
        this._onMoveKeyDown = this._onMoveKeyDown.bind(this);
    }

    init() {
        this.grid.modules.on('world:rightclicked', (data) => this._onWorldRightClick(data));
        this.grid.modules.on('entity:rightclicked', (data) => this._onEntityRightClick(data));
        this.grid.modules.on('entity:dblclicked', (data) => this._onEntityDoubleClick(data));
    }

    // --- Permission helpers ---
    _isVisiting() {
        return this.grid.modules.get('core.spaces')?.api?.getContext?.()?.type === 'visiting';
    }

    _canLocally(action, targetOwnerId) {
        // While visiting, the layer owner enforces permissions authoritatively.
        if (this._isVisiting()) return true;

        const permissions = this.grid.modules.get('core.permissions');
        if (!permissions?.api?.can) return true;

        const layerId = this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.() ?? 0;
        return permissions.api.can(action, { layerId, targetOwnerId });
    }

    // --- Menus ---
    _onWorldRightClick({ point, screenX, screenY }) {
        if (this.moveState) return;

        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;

        const canSpawn = this._canLocally('entity:spawn');
        const items = [
            { header: 'Spawn Object' },
            ...SPAWNABLE.map(({ label, icon, type }) => ({
                label,
                icon,
                disabled: !canSpawn,
                action: () => this._spawn(type, point)
            }))
        ];

        ui.api.showContextMenu(screenX, screenY, items, { point });
    }

    _onEntityRightClick({ entityId, screenX, screenY }) {
        if (this.moveState) {
            this._cancelMove();
            return;
        }

        const entities = this.grid.modules.get('core.entities');
        const entity = entities?.api?.get?.(entityId);
        if (!entity || entity.type === 'core:avatar') return;

        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;

        const owner = entity.data?.owner;
        const canModify = this._canLocally('entity:modify', owner);
        const canDelete = this._canLocally('entity:delete', owner);
        const canSpawn = this._canLocally('entity:spawn');

        const typeName = entity.type.split(':')[1] || entity.type;
        const items = [
            { header: typeName.charAt(0).toUpperCase() + typeName.slice(1) }
        ];

        if (entity.type === 'core:file') {
            const isLocal = !!this.grid.modules.get('core.files')?.api?.getFileBlob?.(entity.id);
            items.push({
                label: isLocal ? 'Open' : 'Download',
                icon: isLocal ? '📄' : '⬇️',
                action: () => entity.onInteract?.({ type: 'dblclick' })
            });
        }

        items.push(
            {
                label: 'Move',
                icon: '✥',
                disabled: !canModify,
                action: () => this._beginMove(entity)
            },
            {
                label: 'Clone',
                icon: '⧉',
                disabled: !canSpawn,
                action: () => this._clone(entity)
            },
            { separator: true },
            {
                label: 'Delete',
                icon: '🗑',
                disabled: !canDelete,
                action: () => entities.api.remove(entity.id)
            }
        );

        ui.api.showContextMenu(screenX, screenY, items, { entityId });
    }

    _onEntityDoubleClick({ entityId }) {
        if (this.moveState) return;

        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity || entity.type === 'core:avatar') return;
        entity.onInteract?.({ type: 'dblclick' });
    }

    // --- Actions ---
    async _spawn(type, point) {
        const entities = this.grid.modules.get('core.entities');
        if (!entities?.api?.spawn) return;

        const entity = await entities.api.spawn(type, {
            position: { x: point.x, y: point.y + 0.5, z: point.z }
        });

        if (!entity) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(`Could not spawn ${type}`, 2500);
        }
    }

    async _clone(entity) {
        const entities = this.grid.modules.get('core.entities');
        const data = JSON.parse(JSON.stringify(entity.data || {}));
        delete data.id;
        delete data.owner; // clone belongs to whoever cloned it
        data.position = {
            x: entity.position.x + 1.5,
            y: entity.position.y,
            z: entity.position.z
        };
        await entities.api.spawn(entity.type, data);
    }

    // --- Move mode ---
    _beginMove(entity) {
        this._cancelMove();

        this.moveState = {
            entity,
            originalPosition: entity.position.clone()
        };

        window.addEventListener('mousemove', this._onMoveMouseMove);
        window.addEventListener('click', this._onMoveClick, true);
        window.addEventListener('keydown', this._onMoveKeyDown, true);

        this.grid.modules.get('core.ui')?.api?.showNotification?.('Click to place, Esc to cancel', 2500);
    }

    _onMoveMouseMove(event) {
        if (!this.moveState) return;

        const point = this._raycastGround(event.clientX, event.clientY);
        if (!point) return;

        const { entity } = this.moveState;
        entity.position.x = point.x;
        entity.position.z = point.z;
    }

    _onMoveClick(event) {
        if (!this.moveState) return;
        event.stopPropagation();
        event.preventDefault();

        const { entity } = this.moveState;
        this._endMoveMode();

        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
    }

    _onMoveKeyDown(event) {
        if (!this.moveState || event.key !== 'Escape') return;
        event.stopPropagation();
        this._cancelMove();
    }

    _cancelMove() {
        if (!this.moveState) return;
        const { entity, originalPosition } = this.moveState;
        entity.position.copy(originalPosition);
        this._endMoveMode();
    }

    _endMoveMode() {
        this.moveState = null;
        window.removeEventListener('mousemove', this._onMoveMouseMove);
        window.removeEventListener('click', this._onMoveClick, true);
        window.removeEventListener('keydown', this._onMoveKeyDown, true);
    }

    _raycastGround(clientX, clientY) {
        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera) return null;

        const ndc = new THREE.Vector2(
            (clientX / window.innerWidth) * 2 - 1,
            -(clientY / window.innerHeight) * 2 + 1
        );

        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(ndc, scene.camera);

        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        const point = new THREE.Vector3();
        return raycaster.ray.intersectPlane(groundPlane, point) ? point : null;
    }
}
