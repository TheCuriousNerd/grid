import * as THREE from 'three';

/**
 * WorldInteractions - click/right-click behavior for the 3D world.
 *
 * - Right-click on empty ground: spawn menu (cube / sphere / pyramid)
 * - Right-click on an entity: entity actions (move / clone / delete, open/download for files)
 * - Double-click on an entity: default interaction (e.g. open file)
 * - Move mode: two-stage — object follows the ground-plane cursor, a click
 *   locks x/z, the mouse then sets height, a second click places it.
 *   Escape cancels.
 * - Drag mode: left-click-hold on an entity carries it at a fixed distance
 *   along the mouse ray; the wheel adjusts that distance. Release places it,
 *   Escape cancels.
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
        this.moveState = null; // { entity, originalPosition, stage: 'horizontal' | 'vertical' }
        this.dragState = null; // { entity, originalPosition, distance, active, lastX, lastY }

        this._onMoveMouseMove = this._onMoveMouseMove.bind(this);
        this._onMoveClick = this._onMoveClick.bind(this);
        this._onMoveKeyDown = this._onMoveKeyDown.bind(this);

        this._onDragMouseMove = this._onDragMouseMove.bind(this);
        this._onDragMouseUp = this._onDragMouseUp.bind(this);
        this._onDragWheel = this._onDragWheel.bind(this);
        this._onDragKeyDown = this._onDragKeyDown.bind(this);
    }

    init() {
        this.grid.modules.on('world:rightclicked', (data) => this._onWorldRightClick(data));
        this.grid.modules.on('entity:rightclicked', (data) => this._onEntityRightClick(data));
        this.grid.modules.on('entity:dblclicked', (data) => this._onEntityDoubleClick(data));
        this.grid.modules.on('entity:mousedown', (data) => this._onEntityMouseDown(data));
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
        if (this.moveState || this.dragState) return;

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
            })),
            { separator: true },
            {
                label: 'Paste From Clipboard',
                icon: '📋',
                disabled: !canSpawn,
                action: () => this._pasteFromClipboard(point)
            }
        ];

        ui.api.showContextMenu(screenX, screenY, items, { point });
    }

    // Paste clipboard content into the world: images become image file
    // entities, text becomes a .txt file entity.
    async _pasteFromClipboard(point) {
        const files = this.grid.modules.get('core.files');
        const ui = this.grid.modules.get('core.ui');
        if (!files?.api?.spawnFileEntity) return;

        const basePosition = { x: point.x, y: 1, z: point.z };
        let spawned = 0;

        const spawnText = async (text) => {
            if (!text?.trim()) return;
            const file = new File([text], `pasted-${Date.now()}.txt`, { type: 'text/plain' });
            await files.api.spawnFileEntity(file, {
                ...basePosition,
                x: basePosition.x + spawned * 1.2
            });
            spawned++;
        };

        try {
            const items = await navigator.clipboard.read();
            for (const item of items) {
                const imageType = item.types.find(t => t.startsWith('image/'));
                if (imageType) {
                    const blob = await item.getType(imageType);
                    const ext = imageType.split('/')[1].split('+')[0];
                    const file = new File([blob], `pasted-${Date.now()}.${ext}`, { type: imageType });
                    await files.api.spawnFileEntity(file, {
                        ...basePosition,
                        x: basePosition.x + spawned * 1.2
                    });
                    spawned++;
                } else if (item.types.includes('text/plain')) {
                    const blob = await item.getType('text/plain');
                    await spawnText(await blob.text());
                }
            }
        } catch (e) {
            // clipboard.read() needs permission and rich types; plain text
            // read is more widely available as a fallback.
            try {
                await spawnText(await navigator.clipboard.readText());
            } catch (e2) {
                ui?.api?.showNotification?.('Clipboard access denied', 2500);
                return;
            }
        }

        if (!spawned) {
            ui?.api?.showNotification?.('Clipboard is empty or unsupported', 2500);
        }
    }

    _onEntityRightClick({ entityId, screenX, screenY }) {
        if (this.dragState) return;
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
            // data.state is upgraded asynchronously when bytes exist in the
            // persistent store, so it survives restarts (memory blobs don't).
            const isLocal = entity.data?.state === 'local';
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
        if (this.moveState || this.dragState) return;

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

    // --- Move mode (context menu): click sets x/z, then mouse sets height ---
    _beginMove(entity) {
        this._cancelMove();

        this.moveState = {
            entity,
            originalPosition: entity.position.clone(),
            stage: 'horizontal'
        };

        window.addEventListener('mousemove', this._onMoveMouseMove);
        window.addEventListener('click', this._onMoveClick, true);
        window.addEventListener('keydown', this._onMoveKeyDown, true);

        this.grid.modules.get('core.ui')?.api?.showNotification?.('Click to set position, Esc to cancel', 2500);
    }

    _onMoveMouseMove(event) {
        if (!this.moveState) return;
        const { entity, stage } = this.moveState;

        if (stage === 'horizontal') {
            const point = this._raycastGround(event.clientX, event.clientY);
            if (!point) return;
            entity.position.x = point.x;
            entity.position.z = point.z;
        } else {
            const point = this._raycastHeightPlane(event.clientX, event.clientY, entity.position);
            if (!point) return;
            entity.position.y = Math.max(0, point.y);
        }
    }

    _onMoveClick(event) {
        if (!this.moveState) return;
        event.stopPropagation();
        event.preventDefault();

        if (this.moveState.stage === 'horizontal') {
            this.moveState.stage = 'vertical';
            this.grid.modules.get('core.ui')?.api?.showNotification?.('Move mouse to set height, click to place', 2500);
            return;
        }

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

    // --- Drag mode: left-click-hold carries the entity at a fixed distance ---
    _onEntityMouseDown({ entityId, screenX, screenY }) {
        if (this.moveState || this.dragState) return;

        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity || entity.type === 'core:avatar') return;
        if (!this._canLocally('entity:modify', entity.data?.owner)) return;

        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera) return;

        this.dragState = {
            entity,
            originalPosition: entity.position.clone(),
            distance: scene.camera.position.distanceTo(entity.position),
            startX: screenX,
            startY: screenY,
            lastX: screenX,
            lastY: screenY,
            // The drag only engages after a small movement (or a wheel tick)
            // so plain clicks and double-clicks keep working.
            active: false
        };

        window.addEventListener('mousemove', this._onDragMouseMove);
        window.addEventListener('mouseup', this._onDragMouseUp, true);
        window.addEventListener('wheel', this._onDragWheel, { passive: false });
        window.addEventListener('keydown', this._onDragKeyDown, true);
    }

    _onDragMouseMove(event) {
        const drag = this.dragState;
        if (!drag) return;

        drag.lastX = event.clientX;
        drag.lastY = event.clientY;

        if (!drag.active) {
            if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
            drag.active = true;
        }

        this._updateDragPosition();
    }

    _onDragWheel(event) {
        const drag = this.dragState;
        if (!drag) return;
        event.preventDefault();

        drag.active = true;
        // Scroll up pushes the object away, scroll down pulls it closer.
        drag.distance = Math.min(60, Math.max(1, drag.distance * Math.exp(-event.deltaY * 0.001)));
        this._updateDragPosition();
    }

    _updateDragPosition() {
        const drag = this.dragState;
        const ray = this._mouseRay(drag.lastX, drag.lastY);
        if (!ray) return;

        drag.entity.position.copy(ray.origin).addScaledVector(ray.direction, drag.distance);
        if (drag.entity.position.y < 0) drag.entity.position.y = 0;
    }

    _onDragMouseUp(event) {
        if (event.button !== 0 || !this.dragState) return;

        const { entity, active } = this.dragState;
        this._endDragMode();

        if (!active) return; // plain click, let it through untouched

        // Swallow the click that follows this mouseup so it isn't treated
        // as an entity click.
        const suppress = (e) => { e.stopPropagation(); e.preventDefault(); };
        window.addEventListener('click', suppress, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', suppress, true), 0);

        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
    }

    _onDragKeyDown(event) {
        if (!this.dragState || event.key !== 'Escape') return;
        event.stopPropagation();

        const { entity, originalPosition } = this.dragState;
        entity.position.copy(originalPosition);
        this._endDragMode();
    }

    _endDragMode() {
        this.dragState = null;
        window.removeEventListener('mousemove', this._onDragMouseMove);
        window.removeEventListener('mouseup', this._onDragMouseUp, true);
        window.removeEventListener('wheel', this._onDragWheel, { passive: false });
        window.removeEventListener('keydown', this._onDragKeyDown, true);
    }

    // --- Raycast helpers ---
    _mouseRay(clientX, clientY) {
        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera) return null;

        const ndc = new THREE.Vector2(
            (clientX / window.innerWidth) * 2 - 1,
            -(clientY / window.innerHeight) * 2 + 1
        );

        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(ndc, scene.camera);
        return raycaster.ray;
    }

    _raycastGround(clientX, clientY) {
        const ray = this._mouseRay(clientX, clientY);
        if (!ray) return null;

        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        const point = new THREE.Vector3();
        return ray.intersectPlane(groundPlane, point) ? point : null;
    }

    // Intersect the mouse ray with a camera-facing vertical plane through
    // `anchor`, so vertical mouse motion maps directly to height.
    _raycastHeightPlane(clientX, clientY, anchor) {
        const scene = this.grid.modules.get('core.scene');
        const ray = this._mouseRay(clientX, clientY);
        if (!ray || !scene?.camera) return null;

        const normal = new THREE.Vector3();
        scene.camera.getWorldDirection(normal);
        normal.y = 0;
        if (normal.lengthSq() === 0) return null;
        normal.normalize();

        const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, anchor);
        const point = new THREE.Vector3();
        return ray.intersectPlane(plane, point) ? point : null;
    }
}
