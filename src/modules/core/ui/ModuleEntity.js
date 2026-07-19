import * as THREE from 'three';
import { Entity } from '../entities/Entity.js';
import { NameTag } from '../entities/NameTag.js';

/**
 * ModuleEntity - a runtime module as a world object (a "chip").
 *
 * Dragged out of the Cyberdeck's Modules tab (C key) into the space, it
 * behaves like any other entity: move, rotate, clone, delete, right-click
 * menu. Its status LED tracks the module's live state on THIS client
 * (active / disabled / error / not loaded), so a chip synced from a peer
 * shows whether you have that module too.
 *
 * Like a folder, double-click "goes into it": the chip expands over a
 * platform of generated info files (info.md, manifest.json, api.md) that
 * open in the regular file viewer. The files are transient and their
 * bytes live only in core.files' memory map — regenerated fresh on every
 * expand, never persisted, cleaned up on collapse via FileEntity's own
 * destroy path.
 *
 * data: { moduleId, name, moduleType: 'core'|'user', source?, version? }
 */

const STATE_COLORS = {
    active: 0x22c55e,
    disabled: 0xf59e0b,
    loading: 0x60a5fa,
    unloading: 0x60a5fa,
    error: 0xef4444,
    missing: 0x555566 // not loaded on this client
};

export class ModuleEntity extends Entity {
    static type = 'core:module';
    static name = 'Module Chip';

    async onCreate() {
        if (this.data.bob === undefined) this.data.bob = true;
        const isCore = this.data.moduleType === 'core';
        const accent = new THREE.Color(isCore ? '#6366f1' : '#06b6d4');

        this.mesh = new THREE.Group();

        // Chip assembly floats like the folder mesh does.
        const chip = new THREE.Group();
        chip.position.y = 0.45;
        this.mesh.add(chip);
        this.chipGroup = chip;

        // Body: a flat dark slab.
        const body = new THREE.Mesh(
            new THREE.BoxGeometry(0.62, 0.09, 0.44),
            new THREE.MeshStandardMaterial({ color: 0x1c1c2a, metalness: 0.5, roughness: 0.45 })
        );
        chip.add(body);

        // Accent stripe across the top: indigo for core, cyan for external.
        const stripe = new THREE.Mesh(
            new THREE.BoxGeometry(0.62, 0.012, 0.09),
            new THREE.MeshStandardMaterial({
                color: accent, emissive: accent, emissiveIntensity: 0.55,
                metalness: 0.2, roughness: 0.4
            })
        );
        stripe.position.set(0, 0.052, -0.14);
        chip.add(stripe);

        // Contact pins along the front edge.
        const pinMaterial = new THREE.MeshStandardMaterial({
            color: 0x8a8aa0, metalness: 0.9, roughness: 0.3
        });
        for (let i = 0; i < 6; i++) {
            const pin = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.02, 0.07), pinMaterial);
            pin.position.set(-0.25 + i * 0.1, -0.03, 0.24);
            chip.add(pin);
        }

        // Status LED: colored by the module's live state on this client.
        this.statusLight = new THREE.Mesh(
            new THREE.CylinderGeometry(0.035, 0.035, 0.02, 16),
            new THREE.MeshStandardMaterial({
                color: 0x555566, emissive: 0x555566, emissiveIntensity: 0.8,
                metalness: 0.1, roughness: 0.4
            })
        );
        this.statusLight.position.set(0.24, 0.055, 0.14);
        chip.add(this.statusLight);

        this.nameTag = new NameTag(this.data.name || this.data.moduleId || 'module', {
            bold: true, fontSize: 20
        });
        this.nameTag.attach(this.mesh, this.id);

        // Expansion state (folder pattern): platform + transient info files.
        this.childContainer = new THREE.Group();
        this.childContainer.visible = false;
        this.mesh.add(this.childContainer);
        this.childEntities = [];
        this.platform = null;
        this.expanded = false;

        this._statusAccum = 1; // refresh the LED on the first frame
        this.mesh.position.copy(this.position);

        // Restore a persisted expanded view (content regenerates fresh).
        if (this.data.expanded) {
            this.expanded = true;
            this.expand().catch((e) => console.warn('[ModuleEntity] Re-expand failed:', e));
        }
    }

    onUpdate(deltaTime) {
        super.onUpdate(deltaTime);

        // Track the module's live state without subscribing to anything —
        // a low-rate poll survives module reloads and costs nothing.
        this._statusAccum += deltaTime;
        if (this._statusAccum >= 0.5) {
            this._statusAccum = 0;
            let state = this.grid?.modules?.getState?.(this.data.moduleId);
            // A persistently disabled install never loads, so it has no
            // live state — show it as disabled rather than missing.
            if (!state &&
                this.grid?.modules?.getDisabledIds?.().includes(this.data.moduleId)) {
                state = 'disabled';
            }
            const color = STATE_COLORS[state] ?? STATE_COLORS.missing;
            if (this._ledColor !== color) {
                this._ledColor = color;
                this.statusLight.material.color.setHex(color);
                this.statusLight.material.emissive.setHex(color);
            }
        }
    }

    onInteract(event) {
        if (event.type === 'dblclick') {
            this.toggleExpanded();
        }
    }

    async toggleExpanded() {
        this.expanded = !this.expanded;
        this.data.expanded = this.expanded;
        if (this.expanded) {
            await this.expand();
        } else {
            this.collapse();
        }
        // Chips are top-level objects; persist the expanded flag directly.
        this.grid?.modules?.get('core.spaces')?.api?.commitEntityTransform?.(this.id);
    }

    async expand() {
        this.childContainer.visible = true;

        if (!this.platform) {
            const size = 3.4;
            this.platform = new THREE.Mesh(
                new THREE.BoxGeometry(size, 0.05, 1.6),
                new THREE.MeshStandardMaterial({
                    color: 0x14141f, transparent: true, opacity: 0.75,
                    metalness: 0.3, roughness: 0.7
                })
            );
            this.platform.position.y = -0.3;
            this.childContainer.add(this.platform);

            this.platformGrid = new THREE.GridHelper(size, 6, 0x333350, 0x22223a);
            this.platformGrid.position.y = -0.27;
            this.platformGrid.scale.z = 1.6 / size;
            this.childContainer.add(this.platformGrid);
        }

        await this._spawnInfoChildren();
        this.grid?.modules?.emit?.('module-chip:expanded', {
            entityId: this.id, moduleId: this.data.moduleId
        });
    }

    collapse() {
        this.childContainer.visible = false;
        this.despawnChildren();
        this._disposePlatform();
        this.grid?.modules?.emit?.('module-chip:collapsed', {
            entityId: this.id, moduleId: this.data.moduleId
        });
    }

    despawnChildren() {
        const entities = this.grid?.modules?.get('core.entities');
        for (const id of this.childEntities) {
            entities?.api?.remove?.(id);
        }
        this.childEntities = [];
    }

    _disposePlatform() {
        for (const obj of [this.platform, this.platformGrid]) {
            if (!obj) continue;
            this.childContainer.remove(obj);
            obj.geometry?.dispose?.();
            if (obj.material) {
                (Array.isArray(obj.material) ? obj.material : [obj.material])
                    .forEach((m) => m.dispose());
            }
        }
        this.platform = null;
        this.platformGrid = null;
    }

    // Spawn the generated info files as transient core:file children.
    // Bytes are seeded straight into core.files' memory map so the
    // regular viewer opens them without any storage round-trip;
    // FileEntity.onDestroy removes the seeded record on collapse.
    async _spawnInfoChildren() {
        this.despawnChildren();

        const entities = this.grid?.modules?.get('core.entities');
        const files = this.grid?.modules?.get('core.files');
        if (!entities?.api?.spawn) return;

        const docs = this._buildDocs();
        const spacing = 1.1;
        const startX = -((docs.length - 1) / 2) * spacing;

        for (let i = 0; i < docs.length; i++) {
            const doc = docs[i];
            const blob = new File([doc.text], doc.name, { type: doc.mime });
            const fileId = crypto.randomUUID();

            files?.manager?.files?.set?.(fileId, {
                id: fileId,
                name: doc.name,
                size: blob.size,
                mimeType: doc.mime,
                hash: null,
                lastModified: Date.now(),
                blob
            });

            try {
                // No parentDir/childId: these are NOT folder children — the
                // folder move-in/move-out machinery must never promote them
                // to standalone files (their bytes are memory-only). The
                // `generated` flag additionally excludes them from folder
                // drops, inventory capture, and duplication.
                const child = await entities.api.spawn('core:file', {
                    id: fileId,
                    position: {
                        x: this.position.x + startX + i * spacing,
                        y: this.position.y + 0.25,
                        z: this.position.z + 0.9
                    },
                    name: doc.name,
                    size: blob.size,
                    mimeType: doc.mime,
                    lastModified: Date.now(),
                    transient: true,
                    generated: true,
                    moduleDoc: this.id,
                    owner: this.data.owner || null
                });
                if (child) this.childEntities.push(child.id);
            } catch (e) {
                console.warn('[ModuleEntity] Failed to spawn info file:', e);
            }
        }
    }

    // Live documentation generated from this client's module manager.
    _buildDocs() {
        const moduleId = this.data.moduleId;
        const manager = this.grid?.modules;
        const state = manager?.getState?.(moduleId);
        const manifest = manager?.manifests?.get?.(moduleId) || null;
        const instance = manager?.get?.(moduleId) || null;

        if (!state) {
            const lines = [
                `# ${moduleId}`,
                '',
                '**Not loaded on this client.**',
                '',
                this.data.moduleType === 'core'
                    ? 'This is a core module id; it should load at boot.'
                    : (this.data.source
                        ? `External module. Source: ${this.data.source}\n\nInstall it from the Cyberdeck (C) → Modules tab.`
                        : 'External module with no recorded source URL.')
            ];
            return [{ name: 'info.md', mime: 'text/markdown', text: lines.join('\n') }];
        }

        const deps = manifest?.dependencies
            ? (Array.isArray(manifest.dependencies)
                ? manifest.dependencies
                : Object.entries(manifest.dependencies).map(([d, v]) => `${d} ${v}`))
            : [];
        const dependents = [];
        for (const [otherId, otherManifest] of manager?.manifests || []) {
            if (otherId === moduleId) continue;
            const otherDeps = otherManifest?.dependencies;
            const names = Array.isArray(otherDeps) ? otherDeps : Object.keys(otherDeps || {});
            if (names.includes(moduleId)) dependents.push(otherId);
        }

        const info = [
            `# ${moduleId}`,
            '',
            `| | |`,
            `|---|---|`,
            `| State | ${state} |`,
            `| Type | ${manifest?.type || this.data.moduleType || 'user'} |`,
            manifest?.version ? `| Version | ${manifest.version} |` : null,
            manifest?.source ? `| Source | ${manifest.source} |` : null,
            '',
            manifest?.description ? `${manifest.description}\n` : null,
            deps.length ? `**Depends on:** ${deps.join(', ')}\n` : null,
            dependents.length ? `**Required by:** ${dependents.join(', ')}\n` : null,
            '',
            '_Generated by the Cyberdeck — reflects this client right now._'
        ].filter((l) => l !== null);

        const docs = [
            { name: 'info.md', mime: 'text/markdown', text: info.join('\n') },
            {
                name: 'manifest.json',
                mime: 'application/json',
                text: JSON.stringify(manifest || {}, null, 2)
            }
        ];

        const apiKeys = instance?.api ? Object.keys(instance.api) : [];
        if (apiKeys.length) {
            const api = [
                `# ${moduleId} — public API`,
                '',
                ...apiKeys.map((k) =>
                    `- \`api.${k}\` (${typeof instance.api[k]})`)
            ];
            docs.push({ name: 'api.md', mime: 'text/markdown', text: api.join('\n') });
        }

        return docs;
    }

    onDestroy() {
        this.despawnChildren();
        this._disposePlatform();
        // The chip is a Group, so the base class disposes nothing — free
        // the slab/stripe/pins/LED explicitly (Set dedupes the shared
        // pin material).
        if (this.mesh) {
            const materials = new Set();
            this.mesh.traverse((obj) => {
                if (obj.isMesh) {
                    obj.geometry?.dispose?.();
                    (Array.isArray(obj.material) ? obj.material : [obj.material])
                        .forEach((m) => m && materials.add(m));
                }
            });
            materials.forEach((m) => m.dispose());
        }
        super.onDestroy();
    }
}
