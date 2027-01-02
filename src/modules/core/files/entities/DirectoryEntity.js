// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    Entity,
    PRESENTATION_EPOCH_FIELD,
    getEntityPresentationSpin,
    normalizeObjectRotationSpeed,
    normalizePresentationEpoch,
    parentAttachmentOwnsMeshTransform
} from '../../entities/Entity.js';
import { NameTag } from '../../entities/NameTag.js';
import { getDefaultModelUpAxis, resolveMimeType } from '../FileTypeSupport.js';

// The open-folder shelf, in the folder's own space: it starts behind the
// folder, so it never covers it, and rises above it. Nested folders repeat the
// same rise and step back, producing a shallow leaning stack that clears the
// items on the shelf below.
const SHELF_Y = 0.35;
const SHELF_FRONT_Z = -0.25;
const SHELF_CELL = 1;
const SHELF_MARGIN = 0.15;
const SHELF_ITEM_CLEARANCE = 0.6;
// How far outside the shelf a drop still counts as being on it.
const SHELF_CAPTURE_MARGIN = 0.4;

/**
 * Where each child of an open folder sits, in the folder's own space. Folders
 * take the back rows: a subfolder opened there raises its own shelf behind
 * everything instead of over its siblings.
 */
export function layoutFolderShelf(children = []) {
    const count = Math.max(children.length, 1);
    const columns = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / columns);
    const width = columns * SHELF_CELL + SHELF_MARGIN * 2;
    const depth = rows * SHELF_CELL + SHELF_MARGIN * 2;
    const centerZ = SHELF_FRONT_Z - depth / 2;
    const order = children.map((_, index) => index).sort((a, b) =>
        Number(!!children[b]?.isDirectory) - Number(!!children[a]?.isDirectory) || a - b);
    const spots = new Array(children.length);
    order.forEach((childIndex, slot) => {
        spots[childIndex] = {
            x: (slot % columns - (columns - 1) / 2) * SHELF_CELL,
            y: SHELF_Y + SHELF_ITEM_CLEARANCE,
            z: centerZ + (Math.floor(slot / columns) - (rows - 1) / 2) * SHELF_CELL
        };
    });
    return { columns, rows, width, depth, centerZ, spots };
}

// Lines around every cell, so each item stands in the middle of a square.
function createShelfGrid({ columns, rows }) {
    const points = [];
    const halfWidth = columns * SHELF_CELL / 2;
    const halfDepth = rows * SHELF_CELL / 2;
    for (let column = 0; column <= columns; column++) {
        const x = column * SHELF_CELL - halfWidth;
        points.push(x, 0, -halfDepth, x, 0, halfDepth);
    }
    for (let row = 0; row <= rows; row++) {
        const z = row * SHELF_CELL - halfDepth;
        points.push(-halfWidth, 0, z, halfWidth, 0, z);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    return new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0x3a3a4e }));
}

function sameTransform(entity, applied) {
    return entity.position.equals(applied.position)
        && entity.rotation.equals(applied.rotation)
        && entity.scale.equals(applied.scale);
}

/**
 * DirectoryEntity - Visual representation of a folder in 3D space
 *
 * Visual design:
 * - Folder icon shape when collapsed
 * - Expands to show children in a grid on a shelf behind it
 * - The shelf's items share the folder's turn and scale and stay on it while
 *   the folder moves
 * - Imported (OS-dropped) folders are amber; folders created inside Grid
 *   (origin 'grid') are indigo, since their contents exist only in the
 *   space's blob store rather than on disk somewhere.
 *
 * Contents live in data.children (persisted with the entity): an array of
 * { cid, name, isDirectory, size, mimeType, modelUpAxis, animate, rotate,
 *   rotateX, rotateZ, rotationSpeed, bob,
 *   showNameTag, showModel, loopAnimation, autoplay, animationSpeed, playbackRate,
 *   presentationEpoch, volume, showBezel,
 *   movementLocked, selectionSurface, visible, color, opacity, hash, lastModified, children }.
 * Expanding spawns transient child entities from that metadata; they are
 * never tracked as layer content themselves.
 *
 * States:
 * - collapsed: Folder icon, compact
 * - expanded: Platform with children arranged on it
 */
export class DirectoryEntity extends Entity {
    static type = 'core:directory';
    static name = 'Directory';

    async onCreate() {
        // Directories hover-bob by default (toggleable in Properties).
        if (this.data.bob === undefined) this.data.bob = true;
        // Folders that predate the origin flag all came from OS drops.
        if (!this.data.origin) this.data.origin = 'imported';
        if (!Array.isArray(this.data.children)) this.data.children = [];

        this.expanded = false;
        this.children = this.data.children;
        this.childEntities = []; // Spawned entity IDs
        this._destroyed = false;
        // Bumped by every despawn (collapse, refresh, destroy). A spawn loop
        // that was awaiting an entity when its generation was superseded
        // cleans up instead of pushing into an array nobody owns any more.
        this._expandGeneration = 0;
        this._expandChain = Promise.resolve();

        // Create folder mesh
        this.mesh = this.createFolderMesh();
        this.mesh.position.copy(this.position);

        // Floating name tag (kept below the folder independent of rotation
        // and scale; expands on hover; toggleable via data.showNameTag)
        this.nameTag = new NameTag(this.data.name || 'Folder', { bold: true, fontSize: 22 });
        this.nameTag.attach(this.mesh, this.id);

        // Child container (for expanded state)
        this.childContainer = new THREE.Group();
        this.childContainer.visible = false;
        this.mesh.add(this.childContainer);

        // Animation state
        this.hoverOffset = Math.random() * Math.PI * 2;
        this.expandProgress = 0;

        // Folders persisted while expanded reopen expanded (fire and
        // forget — children spawn as their own entities; the expansion
        // generation retires this run if the folder closes or is removed
        // before it finishes).
        if (this.data.expanded) {
            this.expanded = true;
            this.expand().catch(
                (e) => console.warn('[DirectoryEntity] Re-expand failed:', e));
        }
    }

    createFolderMesh() {
        const group = new THREE.Group();
        const color = new THREE.Color(
            this.data.color || (this.data.origin === 'grid' ? 0x6366f1 : 0xffc107));

        // Folder back
        const backGeometry = new THREE.BoxGeometry(0.6, 0.4, 0.05);
        const backMaterial = new THREE.MeshStandardMaterial({
            color: color,
            roughness: 0.5
        });
        const back = new THREE.Mesh(backGeometry, backMaterial);
        back.position.z = -0.03;
        group.add(back);

        // Folder tab
        const tabShape = new THREE.Shape();
        tabShape.moveTo(-0.3, 0.2);
        tabShape.lineTo(-0.3, 0.28);
        tabShape.lineTo(-0.1, 0.28);
        tabShape.lineTo(-0.05, 0.2);
        tabShape.lineTo(-0.3, 0.2);

        const tabGeometry = new THREE.ShapeGeometry(tabShape);
        const tabMaterial = new THREE.MeshStandardMaterial({
            color: color,
            side: THREE.DoubleSide
        });
        const tab = new THREE.Mesh(tabGeometry, tabMaterial);
        tab.position.z = -0.03;
        group.add(tab);

        // Folder front (slightly in front)
        const frontGeometry = new THREE.BoxGeometry(0.6, 0.35, 0.03);
        const frontMaterial = new THREE.MeshStandardMaterial({
            color: color.clone().multiplyScalar(1.1),
            roughness: 0.4
        });
        const front = new THREE.Mesh(frontGeometry, frontMaterial);
        front.position.set(0, -0.025, 0.02);
        group.add(front);

        // Item count indicator
        this.countLabel = this.createCountLabel(this.children.length);
        this.countLabel.position.set(0.2, -0.1, 0.04);
        group.add(this.countLabel);

        group.position.y = 0.5;

        // Store references for animation
        this.folderGroup = group;
        this.folderBack = back;
        this.folderFront = front;

        return group;
    }

    createCountLabel(count) {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        canvas.width = 64;
        canvas.height = 64;

        context.fillStyle = 'rgba(0, 0, 0, 0)';
        context.fillRect(0, 0, canvas.width, canvas.height);

        context.font = 'bold 24px Inter, sans-serif';
        context.fillStyle = 'rgba(255, 255, 255, 0.8)';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(count.toString(), canvas.width / 2, canvas.height / 2);

        const texture = new THREE.CanvasTexture(canvas);
        // Depth-tested so the badge can't bleed through objects in front of
        // the folder; depthWrite off so its transparent quad never clips
        // geometry behind it.
        const material = new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
            depthTest: true,
            depthWrite: false
        });

        const sprite = new THREE.Sprite(material);
        sprite.scale.set(0.15, 0.15, 1);
        return sprite;
    }

    updateCountLabel() {
        if (this.countLabel) {
            this.mesh.remove(this.countLabel);
            this.countLabel.material.map.dispose();
            this.countLabel.material.dispose();
        }
        this.countLabel = this.createCountLabel(this.children.length);
        this.countLabel.position.set(0.2, -0.1, 0.04);
        this.folderGroup.add(this.countLabel);
    }

    setChildren(children) {
        // Mutate the existing array in place: nested transient folders share
        // their children array with the parent folder's metadata, and that
        // link must survive (replacing the array would orphan the record).
        if (Array.isArray(children) && children !== this.children) {
            this.children.splice(0, this.children.length, ...children);
        }
        this.updateCountLabel();
        if (this.expanded) this._refreshExpanded();
    }

    // Add child metadata (optionally at a specific index). The caller is
    // responsible for committing the root folder so the change persists.
    addChild(meta, index = null) {
        // Backfill a cid for metadata coming from older folders.
        if (!meta.cid) meta.cid = crypto.randomUUID();
        if (index === null || index < 0 || index > this.children.length) {
            this.children.push(meta);
        } else {
            this.children.splice(index, 0, meta);
        }
        this.setChildren(this.children);
    }

    // Remove child metadata by cid; returns { meta, index } or null.
    removeChild(cid) {
        const index = this.children.findIndex((c) => c.cid === cid);
        if (index === -1) return null;
        const [meta] = this.children.splice(index, 1);
        this.setChildren(this.children);
        return { meta, index };
    }

    onInteract(event) {
        if (event.type === 'dblclick') {
            this.toggleExpanded();
        }
    }

    toggleExpanded() {
        this.expanded = !this.expanded;
        this.data.expanded = this.expanded;

        if (this.expanded) {
            this.expand().catch(
                (e) => console.warn('[DirectoryEntity] Expand failed:', e));
        } else {
            this.collapse();
        }
        this._commitRoot();
    }

    // Whether an object dropped at this world position goes into the folder:
    // arm's reach of the folder itself, or anywhere over its open shelf.
    capturesPoint(position) {
        const scaleFactor = Math.max(this.scale.x, this.scale.y, this.scale.z, 0.01);
        // A subfolder on a shelf has neighbours one cell away; reaching past
        // its own cell would swallow anything rearranged beside it.
        const reach = (this.data?.parentDir ? SHELF_CELL / 2 : 1.2) * scaleFactor;
        if (position.distanceTo(this.position) <= reach) return true;
        if (!this.expanded) return false;
        const { width, depth, centerZ } = layoutFolderShelf(this.children);
        const local = new THREE.Vector3(position.x, position.y, position.z)
            .applyMatrix4(this._shelfMatrix().invert());
        return Math.abs(local.x) <= width / 2 + SHELF_CAPTURE_MARGIN
            && Math.abs(local.z - centerZ) <= depth / 2 + SHELF_CAPTURE_MARGIN
            && Math.abs(local.y - SHELF_Y - SHELF_ITEM_CLEARANCE) <= 1.2;
    }

    // The folder's live world pose without its bob: what the shelf is drawn
    // in, and therefore what its items have to be placed in.
    _shelfMatrix() {
        if (this.mesh && parentAttachmentOwnsMeshTransform(this)) {
            if (this.mesh.matrixAutoUpdate !== false) this.mesh.updateMatrix();
            return this.mesh.matrix.clone();
        }
        const quaternion = new THREE.Quaternion().setFromEuler(this.rotation);
        const spin = getEntityPresentationSpin(this);
        if (spin) quaternion.multiply(new THREE.Quaternion().setFromEuler(spin));
        return new THREE.Matrix4().compose(this.position, quaternion, this.scale);
    }

    _shelfTransform(local, shelf = this._shelfMatrix()) {
        const position = new THREE.Vector3();
        const quaternion = new THREE.Quaternion();
        const scale = new THREE.Vector3();
        shelf.clone().multiply(local).decompose(position, quaternion, scale);
        return { position, rotation: new THREE.Euler().setFromQuaternion(quaternion), scale };
    }

    // Keep the shelf's items on it while the folder moves, turns or scales.
    // An item somebody moved by hand keeps its new spot on the shelf.
    _carryChildren() {
        if (!this._childPoses?.size) return;
        const shelf = this._shelfMatrix();
        const moved = !this._carriedShelf?.equals(shelf);
        const entities = this.grid?.modules?.get('core.entities');
        for (const [id, pose] of this._childPoses) {
            const child = entities?.api?.get?.(id);
            if (!child) continue;
            if (!sameTransform(child, pose.applied)) {
                pose.local.compose(
                    child.position,
                    new THREE.Quaternion().setFromEuler(child.rotation),
                    child.scale
                ).premultiply(shelf.clone().invert());
            } else if (moved) {
                const next = this._shelfTransform(pose.local, shelf);
                child.position.copy(next.position);
                child.rotation.copy(next.rotation);
                child.scale.copy(next.scale);
            } else continue;
            pose.applied = {
                position: child.position.clone(),
                rotation: child.rotation.clone(),
                scale: child.scale.clone()
            };
        }
        this._carriedShelf = shelf;
    }

    async expand() {
        if (this._destroyed) return;

        // Show child container
        this.childContainer.visible = true;

        // Create platform base (rebuilt on every expand — the child count
        // may have changed since last time)
        if (!this.platform) {
            const shelf = layoutFolderShelf(this.children);
            this.platform = new THREE.Mesh(
                new THREE.BoxGeometry(shelf.width, 0.05, shelf.depth),
                new THREE.MeshStandardMaterial({
                    color: 0x2a2a3e,
                    roughness: 0.7,
                    transparent: true,
                    opacity: 0.8
                })
            );
            this.platform.position.set(0, SHELF_Y, shelf.centerZ);
            this.childContainer.add(this.platform);

            this.platformGrid = createShelfGrid(shelf);
            this.platformGrid.position.set(0, SHELF_Y + 0.03, shelf.centerZ);
            this.childContainer.add(this.platformGrid);
        }

        // Spawn child entities. Starting an expansion supersedes any spawn
        // loop still running (despawnChildren bumps the generation), so the
        // same metadata can never be spawned twice.
        this.despawnChildren();
        const generation = this._expandGeneration;
        if (!await this.spawnChildren(generation)) return;

        this._emit('expanded', { id: this.id, name: this.data.name });
    }

    collapse() {
        // Hide child container
        this.childContainer.visible = false;

        // Remove spawned child entities
        this.despawnChildren();
        this._disposePlatform();

        this._emit('collapsed', { id: this.id, name: this.data.name });
    }

    // Re-derive the expanded view after the children changed (platform
    // size and layout depend on the child count). Refreshes queue behind
    // each other: overlapping runs would both walk the same metadata and
    // leave duplicate children on the platform.
    _refreshExpanded() {
        this._expandChain = (this._expandChain || Promise.resolve())
            .catch(() => {})
            .then(() => {
                // A collapse or a destroy while this refresh was queued
                // retires it — the folder is not showing children any more.
                if (this._destroyed || !this.expanded) return;
                this.despawnChildren();
                this._disposePlatform();
                return this.expand();
            });
        return this._expandChain;
    }

    // Expansion generation: a spawn loop only owns the world while its
    // generation is current and the folder is alive.
    _cancelExpansion() {
        this._expandGeneration = (this._expandGeneration || 0) + 1;
    }

    _isExpansionCurrent(generation) {
        return this._destroyed !== true && this._expandGeneration === generation;
    }

    _disposePlatform() {
        if (this.platform) {
            this.childContainer.remove(this.platform);
            this.platform.geometry.dispose();
            this.platform.material.dispose();
            this.platform = null;
        }
        if (this.platformGrid) {
            this.childContainer.remove(this.platformGrid);
            this.platformGrid.geometry.dispose();
            this.platformGrid.material.dispose();
            this.platformGrid = null;
        }
    }

    // Returns true when the whole loop ran as the current expansion; false
    // when it was superseded (collapse, refresh, destroy) part-way through.
    async spawnChildren(generation = this._expandGeneration) {
        const entities = this.grid?.modules?.get('core.entities');
        if (!entities) return false;

        for (let i = 0; i < this.children.length; i++) {
            if (!this._isExpansionCurrent(generation)) return false;

            const child = this.children[i];
            if (!child.cid) child.cid = crypto.randomUUID();
            // Read the spot and pose per child: items may be added, and the
            // folder may be moving, while earlier children load.
            const spot = layoutFolderShelf(this.children).spots[i];
            const local = new THREE.Matrix4().makeTranslation(spot.x, spot.y, spot.z);
            const { position, rotation, scale } = this._shelfTransform(local);
            const plain = ({ x, y, z }) => ({ x, y, z });

            // Children are transient views of this folder's metadata: not
            // tracked as layer content, tagged so drag-out can find their
            // way back to the folder record.
            const common = {
                position: plain(position),
                rotation: plain(rotation),
                scale: plain(scale),
                name: child.name,
                ...(typeof child.displayLabel === 'string' && child.displayLabel.trim()
                    ? { displayLabel: child.displayLabel.trim().slice(0, 128) }
                    : {}),
                transient: true,
                parentDir: this.id,
                childId: child.cid,
                ...(child.color !== undefined ? { color: child.color } : {}),
                ...(child.opacity !== undefined ? { opacity: child.opacity } : {}),
                ...(child.flatlandPresentation === 'ground' ? { flatlandPresentation: 'ground' } : {}),
                ...(child.flatlandOrder === 1 || child.flatlandOrder === -1 ? { flatlandOrder:child.flatlandOrder } : {}),
                ...this._childBooleanProperties(child, [
                    'visible',
                    'selectionSurface',
                    'movementLocked',
                    'animate',
                    // `rotate` is the Y axis; X and Z are separate flags.
                    'rotate',
                    'rotateX',
                    'rotateZ',
                    'bob',
                    'showNameTag'
                ]),
                ...(Number.isFinite(Number(child.rotationSpeed))
                    ? { rotationSpeed: normalizeObjectRotationSpeed(child.rotationSpeed) }
                    : {}),
                ...(normalizePresentationEpoch(child[PRESENTATION_EPOCH_FIELD]) !== null
                    ? {
                        [PRESENTATION_EPOCH_FIELD]:
                            normalizePresentationEpoch(child[PRESENTATION_EPOCH_FIELD])
                    }
                    : {}),
                owner: this.data.owner || null
            };

            try {
                let entity;
                if (child.isDirectory) {
                    entity = await entities.api.spawn('core:directory', {
                        ...common,
                        origin: child.origin || this.data.origin,
                        // Shared reference on purpose: edits inside the
                        // nested folder update this folder's metadata.
                        children: child.children || (child.children = []),
                        expanded: false
                    });
                } else {
                    const mimeType = resolveMimeType(child.mimeType, child.name);
                    // Folder metadata never stored a child world rotation, so
                    // missing axis data cannot use standalone legacy semantics.
                    // Backfill Auto when an older folder is first expanded.
                    if (child.modelUpAxis === undefined) {
                        const modelUpAxis = getDefaultModelUpAxis(mimeType, child.name);
                        if (modelUpAxis) child.modelUpAxis = modelUpAxis;
                    }
                    entity = await entities.api.spawn('core:file', {
                        ...common,
                        size: child.size,
                        mimeType,
                        ...(child.modelUpAxis !== undefined
                            ? { modelUpAxis: child.modelUpAxis }
                            : {}),
                        ...this._childBooleanProperties(child, [
                            'showModel',
                            'loopAnimation',
                            'autoplay',
                            'showBezel'
                        ]),
                        ...(child.animationSpeed !== undefined
                            ? { animationSpeed: child.animationSpeed }
                            : {}),
                        ...(Number.isFinite(Number(child.playbackRate))
                            ? {
                                playbackRate: Math.min(
                                    4,
                                    Math.max(0.1, Number(child.playbackRate))
                                )
                            }
                            : {}),
                        ...(Number.isFinite(Number(child.volume))
                            ? { volume: Math.max(0, Number(child.volume)) }
                            : {}),
                        hash: child.hash || null,
                        lastModified: child.lastModified
                    });
                }

                // The folder may have collapsed, refreshed or been destroyed
                // while this child was spawning. Its id never reached
                // childEntities, so nothing else would ever despawn it —
                // remove it here instead of leaving it in the scene.
                if (!this._isExpansionCurrent(generation)) {
                    if (entity) entities.api.remove(entity.id);
                    return false;
                }

                if (entity) {
                    this.childEntities.push(entity.id);
                    (this._childPoses ??= new Map()).set(entity.id, {
                        local,
                        applied: { position, rotation, scale }
                    });
                    // The folder may have moved while this child loaded.
                    this._carriedShelf = null;
                }
            } catch (e) {
                if (this._isExpansionCurrent(generation)) {
                    console.warn('[DirectoryEntity] Failed to spawn child:', e);
                }
            }
        }
        return this._isExpansionCurrent(generation);
    }

    _childBooleanProperties(child, keys) {
        const properties = {};
        for (const key of keys) {
            if (typeof child?.[key] === 'boolean') properties[key] = child[key];
        }
        return properties;
    }

    // Persist a metadata change: transient nested folders aren't layer
    // content themselves, so walk up to the outermost (tracked) folder and
    // commit that.
    _commitRoot() {
        const entities = this.grid?.modules?.get('core.entities');
        let root = this;
        const seen = new Set();
        while (root.data?.parentDir && !seen.has(root.id)) {
            seen.add(root.id);
            const parent = entities?.api?.get?.(root.data.parentDir);
            if (!parent) break;
            root = parent;
        }
        this.grid?.modules?.get('core.spaces')?.api?.commitEntityTransform?.(root.id);
    }

    despawnChildren() {
        // Retire any spawn loop still running: it would otherwise push
        // children onto the array this call replaces, stranding entities on
        // a folder that no longer tracks (or even exists in) the world.
        this._cancelExpansion();

        const entities = this.grid?.modules?.get('core.entities');
        for (const entityId of this.childEntities) {
            entities?.api?.remove?.(entityId);
        }
        this.childEntities = [];
        this._childPoses?.clear();
    }

    _emit(event, data) {
        this.grid?.modules?.emit(`directory:${event}`, data);
    }

    onUpdate(deltaTime) {
        super.onUpdate(deltaTime); // handles the bob (data.bob)
        this._carryChildren();

        // Expand/collapse animation
        if (this.expanded && this.expandProgress < 1) {
            this.expandProgress = Math.min(1, this.expandProgress + deltaTime * 3);
            this._updateExpandAnimation();
        } else if (!this.expanded && this.expandProgress > 0) {
            this.expandProgress = Math.max(0, this.expandProgress - deltaTime * 3);
            this._updateExpandAnimation();
        }
    }

    _updateExpandAnimation() {
        // Folder opens up when expanded
        if (this.folderFront) {
            this.folderFront.rotation.x = -this.expandProgress * Math.PI * 0.3;
            this.folderFront.position.y = -0.025 + this.expandProgress * 0.1;
        }

        // Scale platform
        if (this.platform) {
            this.platform.scale.setScalar(this.expandProgress);
        }
    }

    onDestroy() {
        this._destroyed = true;

        // Preparing directory imports run in FileManager's bounded ingest
        // queue. Removing the placeholder must abort that background walk
        // instead of continuing to read and store the entire directory.
        this.grid?.modules?.get('core.files')?.api?.removeFile?.(this.id);

        // Despawn all children
        this.despawnChildren();
        this._disposePlatform();

        super.onDestroy();
    }
}
