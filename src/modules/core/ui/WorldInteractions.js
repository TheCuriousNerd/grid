import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';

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
    constructor(grid, windowManager = null) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.moveState = null; // { entity, originalPosition, stage: 'horizontal' | 'vertical', lastX, lastY }
        this.dragState = null; // { entity, members: [{entity, offset, original}], distance, active, lastX, lastY }
        this.boxState = null;  // { startX, startY, lastX, lastY, active, el }
        this.rotateState = null; // { entity, originalRotation }
        this.selection = new Map(); // entityId -> { entity, helper }
        this.transformClipboard = null; // { position, rotation, scale } plain objects
        this.freeTransform = null; // { entity, controls }

        this._onFreeTransformKeyDown = this._onFreeTransformKeyDown.bind(this);

        this._onMoveMouseMove = this._onMoveMouseMove.bind(this);
        this._onMoveClick = this._onMoveClick.bind(this);
        this._onMoveKeyDown = this._onMoveKeyDown.bind(this);

        this._onDragMouseMove = this._onDragMouseMove.bind(this);
        this._onDragMouseDown = this._onDragMouseDown.bind(this);
        this._onDragMouseUp = this._onDragMouseUp.bind(this);
        this._onDragWheel = this._onDragWheel.bind(this);
        this._onDragKeyDown = this._onDragKeyDown.bind(this);

        this._onRotateMouseMove = this._onRotateMouseMove.bind(this);
        this._onRotateMouseDown = this._onRotateMouseDown.bind(this);
        this._onRotateKeyDown = this._onRotateKeyDown.bind(this);

        this._onBoxMouseMove = this._onBoxMouseMove.bind(this);
        this._onBoxMouseUp = this._onBoxMouseUp.bind(this);
        this._onBoxKeyDown = this._onBoxKeyDown.bind(this);
    }

    init() {
        this.grid.modules.on('world:rightclicked', (data) => this._onWorldRightClick(data));
        this.grid.modules.on('entity:rightclicked', (data) => this._onEntityRightClick(data));
        this.grid.modules.on('entity:dblclicked', (data) => this._onEntityDoubleClick(data));
        this.grid.modules.on('entity:mousedown', (data) => this._onEntityMouseDown(data));
        this.grid.modules.on('world:mousedown', (data) => this._onWorldMouseDown(data));
        this.grid.modules.on('entity:removed', ({ id }) => {
            this._deselect(id);
            if (this.freeTransform?.entity.id === id) this._endFreeTransform();
        });

        // Window kind so placed/persisted properties windows can be rebuilt
        // live from their anchor entity (on reload, or by other users).
        this.windowManager?.registerKind?.('entity-properties', (params) =>
            this._buildPropertiesOptions(params?.entityId, params?.tab));
    }

    // Re-anchor held objects every frame so they travel with the camera,
    // and keep selection outlines glued to their entities.
    onUpdate() {
        if (this.dragState?.active) this._updateDragPosition();
        if (this.moveState && this.moveState.lastX !== undefined) this._applyMovePosition();
        for (const { helper } of this.selection.values()) helper.update();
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
        if (this.moveState || this.dragState || this.boxState || this.rotateState) return;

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
        if (this.dragState || this.boxState || this.rotateState) return;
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
                label: 'Rotate',
                icon: '↻',
                disabled: !canModify,
                action: () => this._beginRotate(entity)
            },
            {
                label: 'Free Transform',
                icon: '🎛️',
                disabled: !canModify,
                action: () => this._beginFreeTransform(entity)
            },
            {
                label: 'Transform',
                icon: '📐',
                submenu: this._transformMenuItems(entity, canModify)
            },
            {
                label: 'Clone',
                icon: '⧉',
                disabled: !canSpawn,
                action: () => this._clone(entity)
            },
            {
                label: 'Properties',
                icon: '⚙',
                action: () => this._showProperties(entity, screenX, screenY)
            },
            {
                label: 'Get Info',
                icon: 'ℹ️',
                action: () => this._showProperties(entity, screenX, screenY, 'Info')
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
        if (this.moveState || this.dragState || this.rotateState) return;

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

    // --- Transform clipboard: copy/paste position, rotation and scale ---
    _transformMenuItems(entity, canModify) {
        const canPaste = !!this.transformClipboard && canModify;
        const paste = (parts) => ({ disabled: !canPaste, action: () => this._pasteTransform(entity, parts) });
        return [
            {
                label: 'Copy Transform',
                icon: '📋',
                action: () => this._copyTransform(entity)
            },
            { separator: true },
            { label: 'Paste All', icon: '📥', ...paste(['position', 'rotation', 'scale']) },
            { label: 'Paste Position', icon: '✥', ...paste(['position']) },
            { label: 'Paste Rotation', icon: '↻', ...paste(['rotation']) },
            { label: 'Paste Scale', icon: '⤢', ...paste(['scale']) }
        ];
    }

    _copyTransform(entity) {
        const { position, rotation, scale } = entity;
        this.transformClipboard = {
            position: { x: position.x, y: position.y, z: position.z },
            rotation: { x: rotation.x, y: rotation.y, z: rotation.z },
            scale: { x: scale.x, y: scale.y, z: scale.z }
        };
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Copied transform of ${entity.data?.name || entity.type.split(':')[1] || 'object'}`, 2000);
    }

    // Paste onto the clicked entity — or the whole selection when the
    // clicked entity is part of it, so one paste can align many objects.
    _pasteTransform(entity, parts) {
        const clip = this.transformClipboard;
        if (!clip) return;

        const targets = (this.selection.has(entity.id) && this.selection.size > 1)
            ? [...this.selection.values()].map((s) => s.entity)
            : [entity];

        const spaces = this.grid.modules.get('core.spaces');
        let applied = 0;
        for (const target of targets) {
            if (!this._canLocally('entity:modify', target.data?.owner)) continue;
            if (parts.includes('position')) {
                target.position.set(clip.position.x, clip.position.y, clip.position.z);
            }
            if (parts.includes('rotation')) {
                target.rotation.set(clip.rotation.x, clip.rotation.y, clip.rotation.z);
            }
            if (parts.includes('scale')) {
                target.scale.set(clip.scale.x, clip.scale.y, clip.scale.z);
            }
            spaces?.api?.commitEntityTransform?.(target.id);
            applied++;
        }

        const what = parts.length === 3 ? 'transform' : parts.join('+');
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            applied > 1 ? `Pasted ${what} onto ${applied} objects` : `Pasted ${what}`, 2000);
    }

    // --- Free transform: drag gizmos for move / rotate / per-axis scale ---
    _beginFreeTransform(entity) {
        this._endFreeTransform();

        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera || !scene.renderer || !scene.scene || !entity.mesh) return;

        const controls = new TransformControls(scene.camera, scene.renderer.domElement);
        controls.setMode('scale');
        controls.attach(entity.mesh);
        scene.scene.add(controls);

        // The gizmo drives the mesh directly; mirror every change back into
        // the entity so the per-frame entity→mesh sync agrees with it.
        controls.addEventListener('objectChange', () => {
            if (entity.mesh.position.y < 0) entity.mesh.position.y = 0;
            entity.position.copy(entity.mesh.position);
            entity.rotation.copy(entity.mesh.rotation);
            entity.scale.copy(entity.mesh.scale);
        });
        // Persist + notify peers when a handle is released.
        controls.addEventListener('dragging-changed', (e) => {
            if (!e.value) this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
        });

        entity._suspendBob = true;
        if (entity.mesh) entity.mesh.position.copy(entity.position);
        this.freeTransform = { entity, controls };

        window.addEventListener('keydown', this._onFreeTransformKeyDown, true);

        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            'Free transform — drag the handles · 1 move · 2 rotate · 3 scale · Esc to finish', 4000);
    }

    _onFreeTransformKeyDown(event) {
        if (!this.freeTransform) return;
        if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName || '')) return;

        const mode = { 1: 'translate', 2: 'rotate', 3: 'scale' }[event.key];
        if (mode) {
            this.freeTransform.controls.setMode(mode);
            event.stopPropagation();
            return;
        }
        if (event.key === 'Escape' || event.key === 'Enter') {
            event.stopPropagation();
            this._endFreeTransform();
        }
    }

    _endFreeTransform() {
        if (!this.freeTransform) return;
        const { entity, controls } = this.freeTransform;
        this.freeTransform = null;

        entity._suspendBob = false;
        controls.detach();
        controls.removeFromParent();
        controls.dispose();
        window.removeEventListener('keydown', this._onFreeTransformKeyDown, true);
    }

    // True while the pointer is on (or dragging) a gizmo handle — world
    // click/drag/box-select handlers must stand down.
    _gizmoBusy() {
        const controls = this.freeTransform?.controls;
        return !!controls && (controls.dragging || !!controls.axis);
    }

    // --- Properties window: transform, color, animation flag ---
    _showProperties(entity, x, y, tab = null) {
        this._closeProperties();
        if (!this.windowManager) return;

        const options = this._buildPropertiesOptions(entity.id, tab);
        if (!options) return;

        this.propertiesWindow = this.windowManager.create({
            ...options,
            x, y,
            kind: 'entity-properties',
            params: { entityId: entity.id, tab }
        });
    }

    // Window-kind builder: returns create() options for an entity's
    // properties window, or null when the entity doesn't exist (yet).
    _buildPropertiesOptions(entityId, initialTab = null) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity) return null;

        const typeName = entity.type.split(':')[1] || entity.type;
        const content = document.createElement('div');

        // Tabs: Properties (editable transform/flags) and Info (read-only
        // details, macOS Get Info style). Panes are rebuilt on every switch
        // so Info always reflects current values.
        const tabBar = document.createElement('div');
        tabBar.style.cssText = 'display:flex;gap:2px;margin-bottom:10px;border-bottom:1px solid #444;';
        const pane = document.createElement('div');
        content.append(tabBar, pane);

        const panes = {
            Properties: () => this._buildPropertiesPane(entity),
            Info: () => this._buildInfoPane(entity)
        };
        const tabs = new Map();
        const select = (name) => {
            for (const [tabName, btn] of tabs) {
                const active = tabName === name;
                btn.style.color = active ? '#fff' : '#999';
                btn.style.borderBottomColor = active ? '#6366f1' : 'transparent';
            }
            pane.replaceChildren(panes[name]());
        };
        for (const name of Object.keys(panes)) {
            const btn = document.createElement('button');
            btn.textContent = name;
            btn.style.cssText =
                'flex:1;background:none;border:none;color:#999;padding:4px 8px;cursor:pointer;' +
                'font:inherit;border-bottom:2px solid transparent;margin-bottom:-1px;';
            btn.addEventListener('click', () => select(name));
            tabs.set(name, btn);
            tabBar.appendChild(btn);
        }
        select(panes[initialTab] ? initialTab : 'Properties');

        return {
            title: `${typeName.charAt(0).toUpperCase() + typeName.slice(1)} Properties`,
            content,
            width: 270,
            resizable: false
        };
    }

    // Properties tab: editable transform, color and behavior flags.
    _buildPropertiesPane(entity) {
        const canModify = this._canLocally('entity:modify', entity.data?.owner);
        // Persists the layer (entity data included) and nudges peers with
        // the current transform.
        const commit = () => this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);

        const content = document.createElement('div');

        const addRow = (labelText, ...controls) => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;gap:4px;margin-bottom:8px;';
            const label = document.createElement('span');
            label.textContent = labelText;
            label.style.cssText = 'width:62px;flex-shrink:0;color:#bbb;';
            row.append(label, ...controls);
            content.appendChild(row);
            return row;
        };

        const numberInput = (value, step, title, onChange) => {
            const input = document.createElement('input');
            input.type = 'number';
            input.step = step;
            input.value = value;
            input.disabled = !canModify;
            input.title = title;
            input.style.cssText =
                'width:48px;box-sizing:border-box;background:#222;color:#eee;border:1px solid #555;' +
                'border-radius:3px;padding:2px 4px;';
            input.addEventListener('change', () => {
                const v = parseFloat(input.value);
                if (Number.isNaN(v)) return;
                onChange(v);
                commit();
            });
            return input;
        };

        // Position
        addRow('Position', ...['x', 'y', 'z'].map((axis) =>
            numberInput(+entity.position[axis].toFixed(2), 0.5, axis.toUpperCase(), (v) => {
                entity.position[axis] = v;
            })
        ));

        // Rotation (degrees, shown normalized to 0-360)
        addRow('Rotation °', ...['x', 'y', 'z'].map((axis) => {
            const deg = Math.round(THREE.MathUtils.radToDeg(entity.rotation[axis]));
            return numberInput(((deg % 360) + 360) % 360, 15, axis.toUpperCase(), (v) => {
                entity.rotation[axis] = THREE.MathUtils.degToRad(v);
            });
        }));

        // Scale (per-axis; gizmo scaling can make it non-uniform)
        addRow('Scale', ...['x', 'y', 'z'].map((axis) =>
            numberInput(+entity.scale[axis].toFixed(2), 0.1, axis.toUpperCase(), (v) => {
                if (v > 0) entity.scale[axis] = v;
            })
        ));

        // Color (entities with a color in data or on their material)
        let meshColor = null;
        entity.mesh?.traverse?.((o) => {
            if (meshColor === null && o.isMesh && o.material?.color) {
                meshColor = o.material.color.getHex();
            }
        });
        if (entity.data.color !== undefined || meshColor !== null) {
            const color = document.createElement('input');
            color.type = 'color';
            color.value = `#${((entity.data.color ?? meshColor) >>> 0).toString(16).padStart(6, '0')}`;
            color.disabled = !canModify;
            color.style.cssText = 'width:48px;height:24px;padding:0;border:1px solid #555;border-radius:3px;background:#222;cursor:pointer;';
            color.addEventListener('input', () => {
                const hex = parseInt(color.value.slice(1), 16);
                entity.data.color = hex;
                entity.mesh?.traverse?.((o) => {
                    if (o.isMesh && o.material?.color) o.material.color.set(hex);
                });
            });
            color.addEventListener('change', () => commit());
            addRow('Color', color);
        }

        // Show model: imported 3D model files can swap between the actual
        // model and the placeholder icon (FileEntity sets data.showModel).
        if (entity.data.showModel !== undefined) {
            const modelBox = document.createElement('input');
            modelBox.type = 'checkbox';
            modelBox.checked = entity.data.showModel !== false;
            modelBox.disabled = !canModify;
            modelBox.style.cursor = 'pointer';
            modelBox.title = 'Show the imported 3D model instead of the placeholder icon';
            modelBox.addEventListener('change', () => {
                entity.data.showModel = modelBox.checked;
                entity.applyModelVisibility?.();
                commit();
            });
            addRow('Show model', modelBox);
        }

        // Name tag: objects with a floating name label (files, directories)
        // can hide it. NameTag.update applies data.showNameTag every frame.
        if (entity.nameTag) {
            const tagBox = document.createElement('input');
            tagBox.type = 'checkbox';
            tagBox.checked = entity.data.showNameTag !== false;
            tagBox.disabled = !canModify;
            tagBox.style.cursor = 'pointer';
            tagBox.title = 'Show the floating name label under this object';
            tagBox.addEventListener('change', () => {
                entity.data.showNameTag = tagBox.checked;
                commit();
            });
            addRow('Name tag', tagBox);
        }

        // Spinner: generic rotation animation, available on every object
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = !!entity.data.animate;
        checkbox.disabled = !canModify;
        checkbox.style.cursor = 'pointer';
        checkbox.title = 'Continuously rotate this object';
        checkbox.addEventListener('change', () => {
            entity.data.animate = checkbox.checked;
            commit();
        });
        addRow('Spinner', checkbox);

        // Bobbing: subtle vertical hover (files/directories default on)
        const bobBox = document.createElement('input');
        bobBox.type = 'checkbox';
        bobBox.checked = !!entity.data.bob;
        bobBox.disabled = !canModify;
        bobBox.style.cursor = 'pointer';
        bobBox.title = 'Hover this object up and down';
        bobBox.addEventListener('change', () => {
            entity.data.bob = bobBox.checked;
            // Settle back onto the exact position when turned off.
            if (!bobBox.checked && entity.mesh) entity.mesh.position.copy(entity.position);
            commit();
        });
        const bobRow = addRow('Bobbing', bobBox);
        bobRow.style.marginBottom = '0';

        return content;
    }

    // Info tab: details about the object (size, kind, dates…) in the
    // spirit of macOS "Get Info" / Windows file properties, plus a rename
    // field, a preview, click-to-copy values and the primary file action.
    // Dynamic rows re-read their values while the pane is on screen.
    _buildInfoPane(entity) {
        const pane = document.createElement('div');
        const data = entity.data || {};
        const isFile = entity.type === 'core:file';
        const isDirectory = entity.type === 'core:directory';
        const canModify = this._canLocally('entity:modify', data.owner);
        const commit = () => this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
        const updaters = [];

        this._buildInfoPreview(entity, pane);

        // Values passed as functions are re-read every refresh tick.
        const row = (label, value, { mono = false, copy = false } = {}) => {
            const read = typeof value === 'function' ? value : () => value;
            const current = read();
            if (current === null || current === undefined || current === '') return;

            const r = document.createElement('div');
            r.style.cssText = 'display:flex;gap:8px;margin-bottom:6px;align-items:baseline;';
            const l = document.createElement('span');
            l.textContent = label;
            l.style.cssText = 'width:62px;flex-shrink:0;color:#999;';
            const v = document.createElement('span');
            v.textContent = current;
            v.style.cssText =
                'color:#eee;min-width:0;word-break:break-all;' +
                (mono ? 'font-family:monospace;font-size:11px;' : '');
            if (typeof value === 'function') {
                updaters.push(() => { v.textContent = read() ?? ''; });
            }
            if (copy) this._makeCopyable(v, read);
            r.append(l, v);
            pane.appendChild(r);
        };

        // Name: editable in place (like Get Info) for named objects.
        if (entity.nameTag) {
            this._buildRenameRow(entity, pane, canModify, commit);
        } else {
            row('Name', data.name);
        }

        row('Kind', () => this._describeKind(entity));
        if (isFile) {
            row('Size', () => Number.isFinite(data.size) ? this._formatSize(data.size) : null);
        }
        if (isDirectory) {
            row('Contains', () => {
                const count = entity.children?.length ?? 0;
                return `${count} item${count === 1 ? '' : 's'}`;
            });
        }
        if (isFile) {
            row('Status', () => ({
                local: 'Available locally',
                remote: 'Stored remotely',
                transferring: 'Transferring…',
                unavailable: 'Unavailable'
            }[data.state] || data.state));
        }
        if (data.lastModified) {
            row('Modified', new Date(data.lastModified).toLocaleString());
        }
        row('Location', () =>
            ['x', 'y', 'z'].map((axis) => entity.position[axis].toFixed(1)).join(', '));
        row('Owner', this._describeOwner(data.owner));
        if (isFile && data.hash) {
            row('SHA-256', data.hash, { mono: true, copy: true });
        }

        // Primary action: open/download files, expand/collapse folders.
        if (isFile || isDirectory) {
            const action = document.createElement('button');
            action.style.cssText =
                'width:100%;margin-top:8px;background:#333;color:#eee;border:1px solid #555;' +
                'border-radius:4px;padding:5px 10px;cursor:pointer;font:inherit;';
            const label = isFile
                ? () => (data.state === 'local' ? '📄 Open' : '⬇️ Download')
                : () => (entity.expanded ? '📁 Collapse' : '📂 Expand');
            action.textContent = label();
            updaters.push(() => { action.textContent = label(); });
            action.addEventListener('click', () => {
                if (isFile) entity.onInteract?.({ type: 'dblclick' });
                else entity.toggleExpanded?.();
            });
            pane.appendChild(action);
        }

        const footer = document.createElement('div');
        footer.textContent = `${entity.type} · ${entity.id}`;
        footer.style.cssText = 'margin-top:10px;color:#666;font-size:10px;word-break:break-all;';
        this._makeCopyable(footer, () => entity.id);
        pane.appendChild(footer);

        // Refresh dynamic rows while the pane is on screen; tab switches
        // and window close disconnect it, which stops the timer.
        const timer = setInterval(() => {
            if (!pane.isConnected) {
                clearInterval(timer);
                return;
            }
            for (const update of updaters) update();
        }, 500);

        return pane;
    }

    // Preview at the top of the Info tab: the actual image for image files
    // (loaded from the local blob when available), an icon otherwise.
    _buildInfoPreview(entity, pane) {
        const preview = document.createElement('div');
        preview.style.cssText =
            'display:flex;justify-content:center;align-items:center;min-height:48px;' +
            'margin-bottom:10px;';

        const icon = document.createElement('span');
        icon.textContent = this._kindIcon(entity);
        icon.style.cssText = 'font-size:40px;line-height:1;';
        preview.appendChild(icon);
        pane.appendChild(preview);

        const mime = entity.data?.mimeType || '';
        if (entity.type !== 'core:file' || !mime.startsWith('image/')) return;

        const files = this.grid.modules.get('core.files');
        files?.api?.ensureBlob?.(entity.id, { hash: entity.data.hash, mimeType: mime })
            .then((blob) => {
                if (!blob || !preview.isConnected) return;
                const img = document.createElement('img');
                const url = URL.createObjectURL(blob);
                img.src = url;
                img.style.cssText = 'max-width:100%;max-height:120px;border-radius:4px;';
                img.addEventListener('load', () => URL.revokeObjectURL(url));
                img.addEventListener('error', () => URL.revokeObjectURL(url));
                preview.replaceChildren(img);
            })
            .catch(() => {});
    }

    // Editable name field: renames the entity, its name tag and the file
    // record, then persists/syncs like any other property edit.
    _buildRenameRow(entity, pane, canModify, commit) {
        const r = document.createElement('div');
        r.style.cssText = 'display:flex;gap:8px;margin-bottom:6px;align-items:center;';
        const l = document.createElement('span');
        l.textContent = 'Name';
        l.style.cssText = 'width:62px;flex-shrink:0;color:#999;';

        const input = document.createElement('input');
        input.type = 'text';
        input.value = entity.data.name || '';
        input.disabled = !canModify;
        input.title = canModify ? 'Rename this object' : 'You cannot rename this object';
        input.style.cssText =
            'flex:1;min-width:0;box-sizing:border-box;background:#222;color:#eee;' +
            'border:1px solid #555;border-radius:3px;padding:2px 6px;font:inherit;';
        input.addEventListener('change', () => {
            const name = input.value.trim();
            if (!name || name === entity.data.name) {
                input.value = entity.data.name || '';
                return;
            }
            entity.data.name = name;
            entity.nameTag?.setName(name);
            if (entity.type === 'core:file') {
                this.grid.modules.get('core.files')?.api?.renameFile?.(entity.id, name);
            }
            commit();
        });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') input.blur();
            e.stopPropagation(); // don't trigger world hotkeys while typing
        });

        r.append(l, input);
        pane.appendChild(r);
    }

    // Click-to-copy: used for the hash and entity id.
    _makeCopyable(el, read) {
        el.title = 'Click to copy';
        el.style.cursor = 'pointer';
        el.addEventListener('click', () => {
            navigator.clipboard?.writeText(String(read())).then(
                () => this.grid.modules.get('core.ui')?.api?.showNotification?.('Copied to clipboard', 1500),
                () => {}
            );
        });
    }

    _kindIcon(entity) {
        if (entity.type === 'core:directory') return '📁';
        if (entity.type !== 'core:file') {
            return { 'core:cube': '⬛', 'core:sphere': '⚪', 'core:pyramid': '🔺' }[entity.type] || '🔷';
        }
        const mime = (entity.data.mimeType || '').toLowerCase();
        if (mime.startsWith('image/')) return '🖼️';
        if (mime.startsWith('video/')) return '🎬';
        if (mime.startsWith('audio/')) return '🎵';
        if (mime === 'application/pdf') return '📕';
        if (mime.includes('zip') || mime.includes('tar') || mime.includes('rar')) return '🗜️';
        if (this._describeKind(entity).startsWith('3D model')) return '🧊';
        if (mime.startsWith('text/') || mime === 'application/json') return '📝';
        return '📄';
    }

    _describeKind(entity) {
        if (entity.type === 'core:directory') return 'Folder';
        if (entity.type !== 'core:file') {
            const typeName = entity.type.split(':')[1] || entity.type;
            return `${typeName.charAt(0).toUpperCase()}${typeName.slice(1)} object`;
        }

        const mime = (entity.data.mimeType || '').toLowerCase();
        const name = entity.data.name || '';
        const ext = name.includes('.') ? name.split('.').pop().toUpperCase() : '';
        const extLabel = ext && ext.length <= 5 ? `${ext} ` : '';

        if (mime.includes('gltf') || ['GLB', 'GLTF', 'OBJ', 'STL', 'PLY', 'FBX'].includes(ext)) {
            return `3D model${ext ? ` (${ext})` : ''}`;
        }
        if (mime.startsWith('image/')) return `${extLabel}image`;
        if (mime.startsWith('video/')) return `${extLabel}video`;
        if (mime.startsWith('audio/')) return `${extLabel}audio`;
        if (mime === 'application/pdf') return 'PDF document';
        if (mime.includes('zip') || mime.includes('tar') || mime.includes('rar')) return `${extLabel}archive`;
        if (mime.includes('word') || mime.includes('document')) return 'Word document';
        if (mime.includes('sheet') || mime.includes('excel')) return 'Spreadsheet';
        if (mime.includes('presentation') || mime.includes('powerpoint')) return 'Presentation';
        if (mime === 'application/json') return 'JSON document';
        if (mime.startsWith('text/')) return `${extLabel}text document`;
        return extLabel ? `${extLabel}file` : (mime || 'File');
    }

    _formatSize(bytes) {
        if (bytes < 1024) return `${bytes} bytes`;
        const units = ['KB', 'MB', 'GB', 'TB'];
        let value = bytes;
        let unit = -1;
        do {
            value /= 1024;
            unit++;
        } while (value >= 1024 && unit < units.length - 1);
        const rounded = value >= 100 ? Math.round(value) : +value.toFixed(1);
        return `${rounded} ${units[unit]} (${bytes.toLocaleString()} bytes)`;
    }

    _describeOwner(owner) {
        if (!owner) return 'Unknown';
        const users = this.grid.modules.get('core.users');
        const me = users?.api?.getCurrentUser?.();
        if (me?.publicKey === owner) return me.name ? `You (${me.name})` : 'You';
        const remote = users?.api?.getRemoteUser?.(owner);
        if (remote?.name) return remote.name;
        return `${owner.slice(0, 12)}…`;
    }

    _closeProperties() {
        this.propertiesWindow?.close();
        this.propertiesWindow = null;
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
        this.moveState.lastX = event.clientX;
        this.moveState.lastY = event.clientY;
        this._applyMovePosition();
    }

    _applyMovePosition() {
        const { entity, stage, lastX, lastY } = this.moveState;

        if (stage === 'horizontal') {
            const point = this._raycastGround(lastX, lastY);
            if (!point) return;
            entity.position.x = point.x;
            entity.position.z = point.z;
        } else {
            const point = this._raycastHeightPlane(lastX, lastY, entity.position);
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
    _onEntityMouseDown({ entityId, point, screenX, screenY }) {
        if (this.moveState || this.dragState || this.rotateState || this._gizmoBusy()) return;

        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity || entity.type === 'core:avatar') return;
        if (!this._canLocally('entity:modify', entity.data?.owner)) return;

        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera) return;

        // Grabbing a selected entity drags the whole selection along,
        // keeping relative offsets; grabbing anything else drops the
        // selection and drags just that entity.
        let group = [entity];
        if (this.selection.has(entity.id) && this.selection.size > 1) {
            group = [...this.selection.values()].map(s => s.entity);
        } else {
            this._clearSelection();
        }

        // Anchor the drag to the point actually grabbed (raycast hit), not
        // the object's center, so the object doesn't jump under the cursor.
        // Without a hit point (e.g. a window title-bar drag, where the DOM
        // element isn't raycastable) anchor to the point on the cursor ray
        // at the entity's depth, which keeps the entity where the cursor
        // picked it up instead of centering it under the mouse.
        let grabPoint;
        if (point) {
            grabPoint = new THREE.Vector3(point.x, point.y, point.z);
        } else {
            const ray = this._mouseRay(screenX, screenY);
            const depth = ray ? entity.position.clone().sub(ray.origin).dot(ray.direction) : 0;
            grabPoint = (ray && depth > 0)
                ? ray.origin.clone().addScaledVector(ray.direction, depth)
                : entity.position.clone();
        }

        this.dragState = {
            entity,
            members: group.map(member => ({
                entity: member,
                offset: member.position.clone().sub(grabPoint),
                original: member.position.clone(),
                originalRotation: member.rotation.clone()
            })),
            rotating: false,
            distance: scene.camera.position.distanceTo(grabPoint),
            camYaw: this._cameraYaw(scene.camera),
            startX: screenX,
            startY: screenY,
            lastX: screenX,
            lastY: screenY,
            // The drag only engages after a small movement (or a wheel tick)
            // so plain clicks and double-clicks keep working.
            active: false
        };

        window.addEventListener('mousemove', this._onDragMouseMove);
        window.addEventListener('mousedown', this._onDragMouseDown, true);
        window.addEventListener('mouseup', this._onDragMouseUp, true);
        window.addEventListener('wheel', this._onDragWheel, { passive: false });
        window.addEventListener('keydown', this._onDragKeyDown, true);
    }

    _onDragMouseDown(event) {
        // Middle button while dragging: mouse movement rotates instead of moves.
        if (event.button !== 1 || !this.dragState) return;
        event.preventDefault(); // no middle-click autoscroll
        event.stopPropagation();
        this.dragState.rotating = true;
        this.dragState.active = true; // rotation alone still counts as a drag

        // Lock the pointer so the cursor doesn't travel during rotation —
        // otherwise the object would jump to the new cursor ray on release.
        const canvas = this.grid.modules.get('core.scene')?.renderer?.domElement;
        try {
            canvas?.requestPointerLock?.()?.catch?.(() => {});
        } catch (e) { /* rotation still works unlocked */ }
    }

    _onDragMouseMove(event) {
        const drag = this.dragState;
        if (!drag) return;

        if (drag.rotating) {
            // Rotate while the cursor stays put (lastX/lastY frozen).
            this._rotateEntities(drag.members.map(m => m.entity), event.movementX, event.movementY, event.altKey);
            return;
        }

        if (this.grid.modules.get('core.scene')?.freeLookActive) {
            // Locked cursor mode: the object rides the center crosshair and
            // is steered by the camera, not by the (frozen) cursor coords.
            // Event coords never change under pointer lock, so use movement
            // deltas for the activation threshold.
            if (!drag.active) {
                drag.travel = (drag.travel || 0) + Math.hypot(event.movementX || 0, event.movementY || 0);
                if (drag.travel < 4) return;
                drag.active = true;
            }
            drag.lastX = window.innerWidth / 2;
            drag.lastY = window.innerHeight / 2;
            this._updateDragPosition();
            return;
        }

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
        const scene = this.grid.modules.get('core.scene');
        const ray = this._mouseRay(drag.lastX, drag.lastY);
        if (!ray || !scene?.camera) return;

        // Carried objects turn with the player: camera yaw changes rotate
        // the members and their formation, so the same face keeps pointing
        // at you while you look around.
        const yaw = this._cameraYaw(scene.camera);
        let deltaYaw = yaw - drag.camYaw;
        if (deltaYaw > Math.PI) deltaYaw -= 2 * Math.PI;
        if (deltaYaw < -Math.PI) deltaYaw += 2 * Math.PI;
        drag.camYaw = yaw;

        const anchor = ray.origin.clone().addScaledVector(ray.direction, drag.distance);
        const yAxis = new THREE.Vector3(0, 1, 0);
        for (const member of drag.members) {
            if (deltaYaw !== 0) {
                member.entity.rotation.y += deltaYaw;
                member.offset.applyAxisAngle(yAxis, deltaYaw);
            }
            member.entity.position.copy(anchor).add(member.offset);
            if (member.entity.position.y < 0) member.entity.position.y = 0;
        }
    }

    _cameraYaw(camera) {
        const dir = new THREE.Vector3();
        camera.getWorldDirection(dir);
        return Math.atan2(dir.x, dir.z);
    }

    _onDragMouseUp(event) {
        if (!this.dragState) return;

        if (event.button === 1) {
            this.dragState.rotating = false;
            this._exitPointerLock();
            return;
        }

        if (event.button !== 0) return;
        this._exitPointerLock();

        const { members, active } = this.dragState;
        this._endDragMode();

        if (!active) return; // plain click, let it through untouched

        // Swallow the click that follows this mouseup so it isn't treated
        // as an entity click.
        const suppress = (e) => { e.stopPropagation(); e.preventDefault(); };
        window.addEventListener('click', suppress, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', suppress, true), 0);

        const spaces = this.grid.modules.get('core.spaces');
        for (const member of members) {
            spaces?.api?.commitEntityTransform?.(member.entity.id);
        }
    }

    _onDragKeyDown(event) {
        if (!this.dragState || event.key !== 'Escape') return;
        event.stopPropagation();

        for (const member of this.dragState.members) {
            member.entity.position.copy(member.original);
            member.entity.rotation.copy(member.originalRotation);
        }
        this._exitPointerLock();
        this._endDragMode();
    }

    _endDragMode() {
        this.dragState = null;
        window.removeEventListener('mousemove', this._onDragMouseMove);
        window.removeEventListener('mousedown', this._onDragMouseDown, true);
        window.removeEventListener('mouseup', this._onDragMouseUp, true);
        window.removeEventListener('wheel', this._onDragWheel, { passive: false });
        window.removeEventListener('keydown', this._onDragKeyDown, true);
    }

    _exitPointerLock() {
        const scene = this.grid.modules.get('core.scene');
        // Free look owns the lock; releasing a drag shouldn't end it.
        if (scene?.freeLookActive) return;
        const canvas = scene?.renderer?.domElement;
        if (canvas && document.pointerLockElement === canvas) {
            document.exitPointerLock?.();
        }
    }

    // Yaw from horizontal mouse movement, pitch from vertical; holding Alt
    // remaps horizontal movement to roll (the otherwise unreachable axis).
    _rotateEntities(entityList, movementX, movementY, alt = false) {
        const speed = 0.01; // rad/px
        for (const entity of entityList) {
            if (alt) {
                entity.rotation.z += (movementX || 0) * speed;
            } else {
                entity.rotation.y += (movementX || 0) * speed;
            }
            entity.rotation.x += (movementY || 0) * speed;
        }
    }

    // --- Rotate mode (context menu): mouse rotates, right-click locks in ---
    _beginRotate(entity) {
        this._cancelRotate();

        this.rotateState = {
            entity,
            originalRotation: entity.rotation.clone()
        };

        window.addEventListener('mousemove', this._onRotateMouseMove);
        window.addEventListener('mousedown', this._onRotateMouseDown, true);
        window.addEventListener('keydown', this._onRotateKeyDown, true);

        this.grid.modules.get('core.ui')?.api?.showNotification?.('Move mouse to rotate (hold Alt for roll), click to lock in, Esc to cancel', 3000);
    }

    _onRotateMouseMove(event) {
        if (!this.rotateState) return;
        this._rotateEntities([this.rotateState.entity], event.movementX, event.movementY, event.altKey);
    }

    _onRotateMouseDown(event) {
        // Left or right click locks the rotation in.
        if (!this.rotateState || (event.button !== 0 && event.button !== 2)) return;
        event.stopPropagation();
        event.preventDefault();

        // Swallow the click that follows so it doesn't hit the world
        // (entity click, box select, free-look toggle).
        const suppress = (e) => { e.stopPropagation(); e.preventDefault(); };
        window.addEventListener('click', suppress, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', suppress, true), 0);

        const { entity } = this.rotateState;
        this._endRotateMode();

        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
    }

    _onRotateKeyDown(event) {
        if (!this.rotateState || event.key !== 'Escape') return;
        event.stopPropagation();
        this._cancelRotate();
    }

    _cancelRotate() {
        if (!this.rotateState) return;
        const { entity, originalRotation } = this.rotateState;
        entity.rotation.copy(originalRotation);
        this._endRotateMode();
    }

    _endRotateMode() {
        this.rotateState = null;
        window.removeEventListener('mousemove', this._onRotateMouseMove);
        window.removeEventListener('mousedown', this._onRotateMouseDown, true);
        window.removeEventListener('keydown', this._onRotateKeyDown, true);
    }

    // --- Box selection: left-drag on empty space selects entities ---
    _onWorldMouseDown({ screenX, screenY }) {
        if (this.moveState || this.dragState || this.boxState || this.rotateState || this._gizmoBusy()) return;

        this.boxState = {
            startX: screenX,
            startY: screenY,
            lastX: screenX,
            lastY: screenY,
            active: false,
            el: null
        };

        window.addEventListener('mousemove', this._onBoxMouseMove);
        window.addEventListener('mouseup', this._onBoxMouseUp, true);
        window.addEventListener('keydown', this._onBoxKeyDown, true);
    }

    _onBoxMouseMove(event) {
        const box = this.boxState;
        if (!box) return;

        box.lastX = event.clientX;
        box.lastY = event.clientY;

        if (!box.active) {
            if (Math.hypot(box.lastX - box.startX, box.lastY - box.startY) < 4) return;
            box.active = true;
            box.el = document.createElement('div');
            box.el.style.cssText =
                'position:fixed;border:1px dashed #4af;background:rgba(68,170,255,0.12);' +
                'pointer-events:none;z-index:10000;';
            document.body.appendChild(box.el);
        }

        const x = Math.min(box.startX, box.lastX);
        const y = Math.min(box.startY, box.lastY);
        box.el.style.left = `${x}px`;
        box.el.style.top = `${y}px`;
        box.el.style.width = `${Math.abs(box.lastX - box.startX)}px`;
        box.el.style.height = `${Math.abs(box.lastY - box.startY)}px`;
    }

    _onBoxMouseUp(event) {
        if (event.button !== 0 || !this.boxState) return;

        const box = this.boxState;
        this._endBoxSelect();

        if (!box.active) {
            // Plain click on empty space drops the current selection.
            this._clearSelection();
            return;
        }

        const suppress = (e) => { e.stopPropagation(); e.preventDefault(); };
        window.addEventListener('click', suppress, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', suppress, true), 0);

        this._selectInRect(
            Math.min(box.startX, box.lastX),
            Math.min(box.startY, box.lastY),
            Math.max(box.startX, box.lastX),
            Math.max(box.startY, box.lastY)
        );
    }

    _onBoxKeyDown(event) {
        if (!this.boxState || event.key !== 'Escape') return;
        event.stopPropagation();
        this._endBoxSelect();
    }

    _endBoxSelect() {
        this.boxState?.el?.remove();
        this.boxState = null;
        window.removeEventListener('mousemove', this._onBoxMouseMove);
        window.removeEventListener('mouseup', this._onBoxMouseUp, true);
        window.removeEventListener('keydown', this._onBoxKeyDown, true);
    }

    _selectInRect(minX, minY, maxX, maxY) {
        this._clearSelection();

        const scene = this.grid.modules.get('core.scene');
        const entities = this.grid.modules.get('core.entities');
        if (!scene?.camera || !entities?.api?.getAll) return;

        for (const entity of entities.api.getAll()) {
            if (entity.type === 'core:avatar' || !entity.mesh?.visible) continue;
            if (!this._canLocally('entity:modify', entity.data?.owner)) continue;

            const v = entity.position.clone().project(scene.camera);
            if (v.z < -1 || v.z > 1) continue; // behind the camera / out of range

            const sx = (v.x + 1) / 2 * window.innerWidth;
            const sy = (-v.y + 1) / 2 * window.innerHeight;
            if (sx < minX || sx > maxX || sy < minY || sy > maxY) continue;

            const helper = new THREE.BoxHelper(entity.mesh, 0x44aaff);
            scene.scene.add(helper);
            this.selection.set(entity.id, { entity, helper });
        }

        if (this.selection.size > 0) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `${this.selection.size} selected — drag one to move all`, 2500);
        }
    }

    _deselect(id) {
        const entry = this.selection.get(id);
        if (!entry) return;
        entry.helper.removeFromParent();
        entry.helper.dispose?.();
        this.selection.delete(id);
    }

    _clearSelection() {
        for (const id of [...this.selection.keys()]) this._deselect(id);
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
