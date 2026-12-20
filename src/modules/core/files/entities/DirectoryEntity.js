// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    Entity,
    PRESENTATION_EPOCH_FIELD,
    normalizeObjectRotationSpeed,
    normalizePresentationEpoch
} from '../../entities/Entity.js';
import { NameTag } from '../../entities/NameTag.js';
import { getDefaultModelUpAxis, resolveMimeType } from '../FileTypeSupport.js';

// Keep the open-folder shelf clear of the folder that owns it. Nested
// folders repeat this rise/backstep, producing a shallow leaning stack
// instead of laying every expanded platform over the folder below it.
const EXPANDED_PLATFORM_Y = 0.35;
const EXPANDED_PLATFORM_Z = -0.55;
const EXPANDED_CHILD_CLEARANCE = 0.6;

/**
 * DirectoryEntity - Visual representation of a folder in 3D space
 *
 * Visual design:
 * - Folder icon shape when collapsed
 * - Expands to show children in a grid layout
 * - Platform/container style when expanded
 * - Imported (OS-dropped) folders are amber; folders created inside Grid
 *   (origin 'grid') are indigo, since their contents exist only in the
 *   space's blob store rather than on disk somewhere.
 *
 * Contents live in data.children (persisted with the entity): an array of
 * { cid, name, isDirectory, size, mimeType, modelUpAxis, animate, rotate,
 *   rotateX, rotateZ, rotationSpeed, bob,
 *   showNameTag, showModel, loopAnimation, autoplay, animationSpeed, playbackRate,
 *   presentationEpoch, volume, showBezel,
 *   movementLocked, visible, color, opacity, hash, lastModified, children }.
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

    // How close (in world units) a dropped object must be to land inside
    // this folder: the whole platform while expanded, arm's reach collapsed.
    captureRadius() {
        const scaleFactor = Math.max(this.scale.x, this.scale.y, this.scale.z, 0.01);
        if (this.expanded) {
            return (this._platformSize() / 2 + 0.4) * scaleFactor;
        }
        return 1.2 * scaleFactor;
    }

    _platformSize() {
        return Math.ceil(Math.sqrt(Math.max(this.children.length, 1))) * 1.2 + 0.5;
    }

    async expand() {
        if (this._destroyed) return;

        // Show child container
        this.childContainer.visible = true;

        // Create platform base (rebuilt on every expand — the child count
        // may have changed since last time)
        if (!this.platform) {
            const platformSize = this._platformSize();
            const platformGeometry = new THREE.BoxGeometry(platformSize, 0.05, platformSize);
            const platformMaterial = new THREE.MeshStandardMaterial({
                color: 0x2a2a3e,
                roughness: 0.7,
                transparent: true,
                opacity: 0.8
            });
            this.platform = new THREE.Mesh(platformGeometry, platformMaterial);
            this.platform.position.set(0, EXPANDED_PLATFORM_Y, EXPANDED_PLATFORM_Z);
            this.childContainer.add(this.platform);

            // Grid lines on platform
            this.platformGrid = new THREE.GridHelper(platformSize - 0.2, Math.ceil(platformSize), 0x3a3a4e, 0x3a3a4e);
            this.platformGrid.position.set(0, EXPANDED_PLATFORM_Y + 0.03, EXPANDED_PLATFORM_Z);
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

        const cols = Math.ceil(Math.sqrt(Math.max(this.children.length, 1)));

        for (let i = 0; i < this.children.length; i++) {
            if (!this._isExpansionCurrent(generation)) return false;

            const child = this.children[i];
            if (!child.cid) child.cid = crypto.randomUUID();
            const col = i % cols;
            const row = Math.floor(i / cols);

            const position = {
                x: this.position.x + (col - (cols - 1) / 2) * 1.0,
                y: this.position.y + EXPANDED_PLATFORM_Y + EXPANDED_CHILD_CLEARANCE,
                z: this.position.z + EXPANDED_PLATFORM_Z
                    + (row - (Math.ceil(this.children.length / cols) - 1) / 2) * 1.0
            };

            // Children are transient views of this folder's metadata: not
            // tracked as layer content, tagged so drag-out can find their
            // way back to the folder record.
            const common = {
                position,
                name: child.name,
                ...(typeof child.displayLabel === 'string' && child.displayLabel.trim()
                    ? { displayLabel: child.displayLabel.trim().slice(0, 128) }
                    : {}),
                transient: true,
                parentDir: this.id,
                childId: child.cid,
                ...(child.color !== undefined ? { color: child.color } : {}),
                ...(child.opacity !== undefined ? { opacity: child.opacity } : {}),
                ...(child.flatlandOrder === 1 || child.flatlandOrder === -1 ? { flatlandOrder:child.flatlandOrder } : {}),
                ...this._childBooleanProperties(child, [
                    'visible',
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
    }

    _emit(event, data) {
        this.grid?.modules?.emit(`directory:${event}`, data);
    }

    onUpdate(deltaTime) {
        super.onUpdate(deltaTime); // handles the bob (data.bob)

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
