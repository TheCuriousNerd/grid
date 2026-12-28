// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createAvatarLimitSettings } from '../src/modules/core/ui/AvatarLimitSettings.js';
import { AvatarEmotesWindow } from '../src/modules/core/ui/AvatarEmotesWindow.js';
import { AvatarEmotes } from '../src/modules/core/presence/AvatarEmotes.js';
import { InputController } from '../src/modules/core/input/InputController.js';
import { renderAvatarPhysicsSettings } from '../src/modules/core/ui/AvatarPhysicsSettings.js';
import { BUILTIN_EMOTES, EMOTE_LIBRARY_LIMIT, normalizeAvatarPhysics, normalizeEmoteParameters } from '../shared/avatar-emotes.js';
import { normalizeAvatarTracking } from '../shared/avatar-tracking.js';
import { AVATAR_QUALITY_PRESETS, AVATAR_LIMITS_SETTING } from '../shared/avatar-limits.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import InventoryModule from '../src/modules/core/inventory/index.js';
import { hiddenAvatarHashes, removeAvatarFromCyberdeck, setAvatarListed } from '../src/modules/core/ui/AvatarPickerState.js';
import UpdateModule from '../src/modules/core/update/index.js';
import { UpdateManager } from '../src/modules/core/update/UpdateManager.js';

import {
    GRID_AUTHOR,
    GRID_PRODUCT_NAME,
    GRID_VERSION
} from '../src/core/appInfo.js';
import {
    AVATAR_DISC_CENTER_HEIGHT,
    AVATAR_DISC_EFFECTS,
    AVATAR_DISC_MOTION_STYLES,
    AVATAR_DISC_STYLES,
    applyAvatarDiscMotionStyle,
    avatarDiscMotionRate,
    sampleAvatarDiscMotionCurve,
    MAX_AVATAR_DISC_PRIMITIVES,
    SIGNATURE_ARCHETYPE_IDS,
    avatarDiscSignatureArchetype,
    avatarDiscSignatureArchetypeLabel,
    buildAvatarDiscLayers,
    countAvatarDiscPrimitives,
    isComposedAvatarDisc,
    normalizeAvatarDisc
} from '../src/core/avatarDisc.js';
import { DISC_DESIGN_TEMPLATES } from '../src/core/avatarDiscTemplates.js';
import {
    CyberdeckWindow,
    INVENTORY_FILE_MIME,
    LOCAL_FILE_MIME,
    MODULE_MIME,
    createGridModuleDescriptor,
    extractExternalManifestId,
    findUnsupportedModuleImport,
    parseGridModuleDescriptor,
    snapshotGridModuleDrop,
    snapshotNativeModuleDrop
} from '../src/modules/core/ui/CyberdeckWindow.js';
import { ModuleEntity } from '../src/modules/core/ui/ModuleEntity.js';
import { computeCodeIntegrity } from '../src/core/ModuleManager.js';
import { MainMenu } from '../src/modules/core/ui/MainMenu.js';
import { createPermissionsPane } from '../src/modules/core/ui/PermissionsSettings.js';
import {
    createGeneralPane,
    createGraphicsPane,
    createKeybindSection,
    createKeybindsPane,
    createModuleSettingsPane,
    createSettingsView,
    createSystemPane,
    createWidgetsPane,
    wouldStrandProtectedAction
} from '../src/modules/core/ui/SettingsView.js';
import {
    CAMERA_INPUT_DEVICE_SETTING,
    createSoundPane,
    describeDevices,
    volumeToPercent,
    createHardwarePane
} from '../src/modules/core/ui/SoundSettings.js';
import {
    mediaOutputLevel,
    readSoundPreferences,
    voiceOutputLevel
} from '../src/core/soundPreferences.js';
import {
    applyMediaElementVolume,
    setMediaVolume
} from '../src/core/mediaVolume.js';
import { WidgetManager } from '../src/modules/core/ui/WidgetManager.js';
import { SettingsRegistry } from '../src/modules/core/ui/SettingsRegistry.js';
import {
    MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING
} from '../src/modules/core/ui/WindowPreferences.js';
import {
    RENDER_QUALITY_SETTING,
    SHADOW_QUALITY_SETTING
} from '../src/modules/core/scene/RenderQualityManager.js';
import {
    MAX_ACTIONS_PER_OWNER,
    ModuleActionsRegistry
} from '../src/modules/core/ui/ModuleActionsRegistry.js';
import { AvatarEntity } from '../src/modules/core/presence/entities/AvatarEntity.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';

test('installed module updates open an inert review and install the exact checked bytes on approval', async t => {
    const harness = createHarness(t);
    const { cyberdeck, grid } = harness;
    const previous = { id: 'ext.demo', version: '1.0.0', url: '/modules/demo.js' };
    grid.modules.getInstalled = () => [previous];
    const source = `export const manifest={id:'ext.demo',version:'2.0.0'};export default {};`;
    const integrity = await computeCodeIntegrity(source);
    const update = { entry: { id: previous.id, name: 'Demo', url: previous.url },
        resolved: { id: previous.id, name: 'Demo', url: previous.url, source, integrity },
        version: '2.0.0', currentVersion: previous.version,
        expectedInstall: JSON.stringify(previous), updateSource: { url: previous.url } };
    cyberdeck._moduleHub.updates.set(previous.id, update);
    const row = cyberdeck._buildModuleRow({ id: previous.id, installed: true, state: 'active',
        manifest: { version: '1.0.0' }, isCore: false });
    const button = row.querySelector('.cyb-mod-update');
    assert.equal(button.textContent, 'Update to v2.0.0');
    let calls = 0, installed;
    grid.modules.installFromCode = async (code, options) => { calls++; installed = { code, options }; return {}; };
    cyberdeck._storeImportedModuleArtifact = async () => ({ hash: integrity.slice(7) });
    cyberdeck._notify = () => {};
    await cyberdeck._moduleHub.reviewUpdate(previous.id);
    assert.equal(calls, 0);
    const review = harness.windowManager.lastCreated.content;
    assert.equal(review.querySelector('.cyb-mod-review-heading').textContent, 'Review module update');
    assert.ok(review.querySelector('.cyb-mod-review-meta').querySelectorAll('dd')
        .some(item => item.textContent === 'v1.0.0 → v2.0.0'));
    assert.equal(review.querySelector('.cyb-mod-review-source').textContent, source);
    const approve = review.querySelector('.cyb-mod-review-install');
    assert.equal(approve.textContent, 'Update ext.demo to v2.0.0');
    await approve.onclick();
    assert.equal(calls, 1);
    assert.equal(installed.code, source);
    assert.equal(installed.options.integrity, integrity);
    assert.equal(installed.options.update, true);
    assert.equal(installed.options.expectedInstall, JSON.stringify(previous));
    assert.deepEqual(installed.options.updateSource, { url: previous.url });
});

test('module chip drag-outs spawn three metres in front of the camera', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(3, 2, 7);
    camera.lookAt(-2, 1, -1);
    camera.updateMatrixWorld(true);
    const cyberdeck = Object.create(CyberdeckWindow.prototype);
    cyberdeck.grid = {
        modules: { get: (id) => id === 'core.scene' ? { camera } : null }
    };
    const expected = camera.position.clone().addScaledVector(
        camera.getWorldDirection(new THREE.Vector3()),
        3
    );

    assert.deepEqual(cyberdeck._dropPosition(0, 0), {
        x: expected.x,
        y: Math.max(expected.y, 0.6),
        z: expected.z
    });
    assert.deepEqual(cyberdeck._dropPosition(9999, -9999), cyberdeck._dropPosition(0, 0));
});

test('module chip drag-outs prefer the viewer-local scene placement pose', () => {
    const cyberdeck = Object.create(CyberdeckWindow.prototype);
    cyberdeck.grid = { modules: { get: () => ({
        camera: { position: { x: -40, y: 80, z: 90 } },
        api: { getPlacementPose: () => ({ position: { x: 11, y: 1, z: -2 } }) }
    }) } };

    assert.deepEqual(cyberdeck._dropPosition(0, 0), { x: 11, y: 1, z: -2 });
});

test('Cyberdeck rebinds a module artifact before world placement', async () => {
    const hash = 'f'.repeat(64);
    const integrity = `sha256-${hash}`;
    const oldCapability = {
        version: 1,
        data: {
            type: 'grid-file-share-v1',
            hash,
            owner: 'local-key',
            space: { type: 'personal', ownerPublicKey: 'old-owner', layerId: 4 }
        },
        signature: 'old-space-signature',
        signer: 'local-key'
    };
    const destinationCapability = {
        version: 1,
        data: {
            type: 'grid-file-share-v1',
            hash,
            owner: 'local-key',
            space: { type: 'personal', ownerPublicKey: 'local-key', layerId: 0 }
        },
        signature: 'destination-signature',
        signer: 'local-key'
    };
    const artifact = {
        name: 'ext.rebound.js',
        size: 80,
        mimeType: 'text/javascript',
        hash,
        integrity,
        owner: 'local-key',
        shareCapability: oldCapability
    };
    const payload = {
        moduleId: 'ext.rebound',
        moduleType: 'user',
        integrity,
        artifact
    };
    let preparedInput = null;
    let spawnedData = null;
    let commits = 0;
    const modules = new Map([
        ['core.files', { api: {
            hasBlobFor: async (candidate) => candidate === hash,
            async prepareManifestForCurrentSpace(candidate) {
                preparedInput = structuredClone(candidate);
                return {
                    ...candidate,
                    shareCapability: structuredClone(destinationCapability)
                };
            }
        } }],
        ['core.spaces', { api: {
            getContext: () => ({ type: 'personal', owner: 'local-key', targetLayer: 0 }),
            getActiveLayer: () => 0,
            commitEntityTransform() { commits++; }
        } }],
        ['core.entities', { api: {
            async spawn(type, data) {
                assert.equal(type, 'core:module');
                spawnedData = structuredClone(data);
                return { id: 'placed-chip' };
            }
        } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const cyberdeck = Object.assign(Object.create(CyberdeckWindow.prototype), {
        grid: { modules: { get: (id) => modules.get(id) || null } },
        _moduleRows: () => [{
            id: payload.moduleId,
            installKind: null,
            integrity,
            artifact
        }],
        _dropPosition: () => ({ x: 1, y: 2, z: 3 })
    });

    await cyberdeck._dropModuleIntoWorld({
        clientX: 10,
        clientY: 20,
        dataTransfer: {
            getData(type) {
                return type === MODULE_MIME ? JSON.stringify(payload) : '';
            }
        }
    });

    assert.deepEqual(preparedInput.shareCapability, oldCapability);
    assert.deepEqual(spawnedData.artifact.shareCapability, destinationCapability);
    assert.notDeepEqual(spawnedData.artifact.shareCapability, oldCapability);
    assert.deepEqual(artifact.shareCapability, oldCapability,
        'placement does not mutate the source row or its previous grant');
    assert.equal(commits, 1);
});

test('Cyberdeck cancels artifact placement when file sharing is unavailable', async () => {
    const hash = 'e'.repeat(64);
    const integrity = `sha256-${hash}`;
    const cyberdeck = Object.assign(Object.create(CyberdeckWindow.prototype), {
        grid: {
            modules: {
                get: (id) => id === 'core.files' ? { api: {
                    hasBlobFor: async () => true
                } } : null
            }
        },
        _moduleRows: () => [{
            id: 'ext.no-files',
            installKind: null,
            integrity
        }]
    });

    await assert.rejects(cyberdeck._prepareModuleArtifactForCurrentSpace({
        moduleId: 'ext.no-files',
        integrity,
        artifact: { hash, integrity }
    }), /File sharing is unavailable/);
});

test('Cyberdeck restores missing pinned artifacts before rebinding them', async () => {
    const source =
        `export const manifest = { id: 'ext.restored-artifact' }; export default {};`;
    const integrity = await computeCodeIntegrity(source);
    const hash = integrity.slice('sha256-'.length);
    let stored = null;
    let prepared = null;
    const cyberdeck = Object.assign(Object.create(CyberdeckWindow.prototype), {
        grid: {
            modules: {
                get: (id) => id === 'core.files' ? { api: {
                    hasBlobFor: async () => false,
                    async prepareManifestForCurrentSpace(candidate) {
                        prepared = structuredClone(candidate);
                        return { ...candidate, shareCapability: { version: 1 } };
                    }
                } } : null
            }
        },
        _moduleRows: () => [{
            id: 'ext.restored-artifact',
            installKind: 'code',
            code: source,
            integrity
        }],
        async _storeImportedModuleArtifact(input) {
            stored = structuredClone(input);
            return {
                name: 'ext.restored-artifact.js',
                size: source.length,
                mimeType: 'text/javascript',
                hash,
                integrity
            };
        }
    });

    const result = await cyberdeck._prepareModuleArtifactForCurrentSpace({
        moduleId: 'ext.restored-artifact',
        integrity,
        artifact: {
            name: 'ext.restored-artifact.js',
            hash,
            integrity,
            shareCapability: { version: 1, signature: 'stale' }
        }
    });

    assert.deepEqual(stored, {
        moduleId: 'ext.restored-artifact',
        source,
        integrity,
        origin: 'installed'
    });
    assert.equal(prepared.hash, hash);
    assert.equal(prepared.shareCapability, undefined,
        'the stale grant is discarded when exact bytes are restored');
    assert.deepEqual(result.shareCapability, { version: 1 });
});

test('module chips expose exact pinned source without substituting a different local pin', () => {
    const source = `export const manifest = { id: 'ext.inside' };`;
    const matching = Object.assign(Object.create(ModuleEntity.prototype), {
        data: {
            moduleId: 'ext.inside',
            integrity: 'sha256-matching'
        },
        grid: {
            modules: {
                getInstalled: () => [{
                    id: 'ext.inside',
                    kind: 'code',
                    code: source,
                    integrity: 'sha256-matching'
                }]
            }
        }
    });
    assert.deepEqual(matching._buildSourceDoc(), {
        name: 'ext.inside.js',
        mime: 'text/javascript',
        text: source
    });

    matching.data.integrity = 'sha256-other-client-version';
    assert.equal(matching._buildSourceDoc(), null);

    matching.grid.modules.getInstalled = () => [{
        id: 'ext.inside',
        kind: 'code',
        code: source
    }];
    assert.equal(matching._buildSourceDoc(), null);
});

test('module chips expose portable source artifacts through normal file metadata', async () => {
    const hash = 'a'.repeat(64);
    const artifact = {
        name: '../portable.js',
        size: 42,
        mimeType: 'text/javascript',
        hash,
        owner: 'owner-key',
        storageKind: 'copy',
        shareCapability: { version: 1 }
    };
    const spawned = [];
    const records = new Map();
    const entity = Object.assign(Object.create(ModuleEntity.prototype), {
        id: 'module-chip',
        data: {
            moduleId: 'ext.portable',
            artifact,
            owner: 'chip-owner'
        },
        position: { x: 1, y: 2, z: 3 },
        childEntities: [],
        _buildDocs: () => [{
            name: 'info.md',
            mime: 'text/markdown',
            text: '# Portable'
        }],
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.files') {
                        return {
                            manager: { files: records },
                            api: { hasBlobFor: async (candidate) => candidate === hash }
                        };
                    }
                    if (id === 'core.entities') {
                        return {
                            api: {
                                remove() {},
                                async spawn(type, data) {
                                    spawned.push({ type, data });
                                    return { id: data.id };
                                }
                            }
                        };
                    }
                    return null;
                },
                getInstalled: () => []
            }
        }
    });

    await entity._spawnInfoChildren();

    assert.equal(spawned.length, 2);
    assert.equal(spawned[0].data.name, 'info.md');
    assert.equal(spawned[0].data.hash, null);
    assert.equal(spawned[0].data.state, 'local');
    assert.equal(records.get(spawned[0].data.id).blob instanceof Blob, true);
    assert.deepEqual(spawned[1].data, {
        id: spawned[1].data.id,
        position: { x: 1.55, y: 2.25, z: 3.9 },
        name: 'portable.js',
        size: 42,
        mimeType: 'text/javascript',
        hash,
        lastModified: spawned[1].data.lastModified,
        state: 'local',
        storageKind: 'copy',
        shareCapability: { version: 1 },
        transient: true,
        generated: true,
        moduleDoc: 'module-chip',
        owner: 'owner-key'
    });
});

test('module chips fall back to matching pinned source when artifact bytes are missing', async () => {
    const hash = 'd'.repeat(64);
    const integrity = `sha256-${hash}`;
    const source =
        `export const manifest = { id: 'ext.local-fallback' }; export default {};`;
    const spawned = [];
    const records = new Map();
    const entity = Object.assign(Object.create(ModuleEntity.prototype), {
        id: 'fallback-chip',
        data: {
            moduleId: 'ext.local-fallback',
            integrity,
            artifact: {
                name: 'ext.local-fallback.js',
                size: source.length,
                mimeType: 'text/javascript',
                hash,
                integrity
            }
        },
        position: { x: 0, y: 0, z: 0 },
        childEntities: [],
        _buildDocs: () => [],
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.files') {
                        return {
                            manager: { files: records },
                            api: { hasBlobFor: async () => false }
                        };
                    }
                    if (id === 'core.entities') {
                        return {
                            api: {
                                remove() {},
                                async spawn(type, data) {
                                    spawned.push({ type, data });
                                    return { id: data.id };
                                }
                            }
                        };
                    }
                    return null;
                },
                getInstalled: () => [{
                    id: 'ext.local-fallback',
                    kind: 'code',
                    code: source,
                    integrity
                }]
            }
        }
    });

    await entity._spawnInfoChildren();

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].data.name, 'ext.local-fallback.js');
    assert.equal(spawned[0].data.hash, null);
    assert.equal(spawned[0].data.state, 'local');
    assert.equal(
        await records.get(spawned[0].data.id).blob.text(),
        source
    );
});

test('module chip collapse cancels expansion while source availability is pending', async () => {
    const hash = 'c'.repeat(64);
    let resolveAvailability;
    const availability = new Promise((resolve) => {
        resolveAvailability = resolve;
    });
    let availabilityChecks = 0;
    let spawnCalls = 0;
    const records = new Map();
    const entity = Object.assign(Object.create(ModuleEntity.prototype), {
        id: 'pending-availability-chip',
        data: {
            moduleId: 'ext.pending-availability',
            artifact: {
                name: 'ext.pending-availability.js',
                size: 12,
                mimeType: 'text/javascript',
                hash
            }
        },
        position: { x: 0, y: 0, z: 0 },
        childContainer: { visible: true, remove() {} },
        childEntities: [],
        platform: null,
        platformGrid: null,
        _buildDocs: () => [],
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.files') {
                        return {
                            manager: { files: records },
                            api: {
                                hasBlobFor() {
                                    availabilityChecks++;
                                    return availability;
                                }
                            }
                        };
                    }
                    if (id === 'core.entities') {
                        return {
                            api: {
                                remove() {},
                                async spawn() {
                                    spawnCalls++;
                                    return { id: 'should-not-spawn' };
                                }
                            }
                        };
                    }
                    return null;
                },
                getInstalled: () => [],
                emit() {}
            }
        }
    });

    const expansion = entity._spawnInfoChildren();
    assert.equal(availabilityChecks, 1);

    entity.collapse();
    resolveAvailability(true);

    assert.equal(await expansion, false);
    assert.equal(spawnCalls, 0);
    assert.equal(records.size, 0);
    assert.deepEqual(entity.childEntities, []);
});

test('module chip collapse removes a generated file that finishes spawning late', async () => {
    let resolveSpawn;
    const spawnResult = new Promise((resolve) => {
        resolveSpawn = resolve;
    });
    const records = new Map();
    const removed = [];
    let spawnedFileId = null;
    const entity = Object.assign(Object.create(ModuleEntity.prototype), {
        id: 'pending-spawn-chip',
        data: { moduleId: 'ext.pending-spawn' },
        position: { x: 0, y: 0, z: 0 },
        childContainer: { visible: true, remove() {} },
        childEntities: [],
        platform: null,
        platformGrid: null,
        _buildDocs: () => [{
            name: 'info.md',
            mime: 'text/markdown',
            text: '# Pending'
        }],
        _buildSourceDoc: () => null,
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.files') {
                        return { manager: { files: records }, api: {} };
                    }
                    if (id === 'core.entities') {
                        return {
                            api: {
                                remove(entityId) {
                                    removed.push(entityId);
                                },
                                async spawn(type, data) {
                                    assert.equal(type, 'core:file');
                                    spawnedFileId = data.id;
                                    return await spawnResult;
                                }
                            }
                        };
                    }
                    return null;
                },
                emit() {}
            }
        }
    });

    const expansion = entity._spawnInfoChildren();
    assert.ok(spawnedFileId);
    assert.equal(records.has(spawnedFileId), true);

    entity.collapse();
    assert.equal(records.size, 0,
        'collapse immediately discards bytes seeded for a pending spawn');

    resolveSpawn({ id: spawnedFileId });

    assert.equal(await expansion, false);
    assert.deepEqual(removed, [spawnedFileId],
        'the entity created after collapse is removed as soon as its await settles');
    assert.equal(records.size, 0);
    assert.deepEqual(entity.childEntities, []);
});

class FakeClassList {
    constructor(element) {
        this.element = element;
    }

    _classes() {
        return this.element.className.split(/\s+/).filter(Boolean);
    }

    add(...names) {
        const classes = this._classes();
        for (const name of names) {
            if (!classes.includes(name)) classes.push(name);
        }
        this.element.className = classes.join(' ');
    }

    remove(...names) {
        this.element.className = this._classes()
            .filter((name) => !names.includes(name)).join(' ');
    }

    contains(name) {
        return this._classes().includes(name);
    }

    toggle(name, force) {
        const enabled = force ?? !this.contains(name);
        if (enabled) this.add(name); else this.remove(name);
        return enabled;
    }
}

class FakeElement {
    constructor(tagName, document) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = document;
        this.parentNode = null;
        this.children = [];
        this.listeners = new Map();
        this.attributes = new Map();
        this.style = {};
        this.dataset = {};
        this.className = '';
        this.classList = new FakeClassList(this);
        this.id = '';
        this.textContent = '';
        this.value = '';
        this.type = '';
        this.title = '';
        this.disabled = false;
        this.hidden = false;
        this.scrollTop = 0;
        this._innerHTML = '';
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
    }

    replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
    }

    get options() { return this.children.filter((child) => child.tagName === 'OPTION'); }
    get parentElement() { return this.parentNode; }

    appendChild(node) {
        if (node.parentNode) node.parentNode.removeChild(node);
        this.children.push(node);
        node.parentNode = this;
        return node;
    }

    removeChild(node) {
        const index = this.children.indexOf(node);
        if (index >= 0) this.children.splice(index, 1);
        node.parentNode = null;
        return node;
    }

    remove() {
        this.parentNode?.removeChild(this);
    }

    get isConnected() { return this.ownerDocument?.body?.contains(this) || false; }

    contains(node) {
        return this === node || this.children.some((child) => child.contains(node));
    }

    matches(selector) {
        return selector.split(',').some((part) => this._matchesOne(part.trim()));
    }

    _matchesOne(selector) {
        if (selector.startsWith('.')) {
            return this.className.split(/\s+/).includes(selector.slice(1));
        }
        if (selector.startsWith('#')) return this.id === selector.slice(1);
        // Attribute selectors, including the data-* form the deck uses to name
        // the scrollers whose offsets survive a rebuild.
        const attribute = selector.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
        if (attribute) {
            const [, name, value] = attribute;
            const key = name.startsWith('data-')
                ? name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
                : null;
            const actual = key !== null && key in this.dataset
                ? this.dataset[key]
                : this.attributes.get(name);
            if (actual === undefined) return false;
            return value === undefined || String(actual) === value;
        }
        return this.tagName === selector.toUpperCase();
    }

    closest(selector) {
        let node = this;
        while (node instanceof FakeElement) {
            if (node.matches(selector)) return node;
            node = node.parentNode;
        }
        return null;
    }

    getBoundingClientRect() {
        return this._rect
            || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
        const matches = [];
        const visit = (node) => {
            for (const child of node.children) {
                if (child.matches(selector)) matches.push(child);
                visit(child);
            }
        };
        visit(this);
        return matches;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    removeAttribute(name) {
        this.attributes.delete(name);
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }

    dispatch(type, overrides = {}) {
        const event = {
            code: '',
            key: '',
            defaultPrevented: false,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() {},
            target: this,
            currentTarget: this,
            ...overrides
        };
        for (const listener of this.listeners.get(type) || []) listener(event);
        return event;
    }

    set innerHTML(value) {
        this._innerHTML = String(value);
        for (const child of this.children) child.parentNode = null;
        this.children = [];
    }

    get innerHTML() {
        return this._innerHTML;
    }

    getContext() {
        return {
            clearRect() {},
            fillText() {},
            font: '',
            fillStyle: '',
            textAlign: '',
            textBaseline: ''
        };
    }

    focus() {}

    click() {
        const event = this.dispatch('click');
        this.onclick?.(event);
    }

    blur() {
        this.dispatch('blur');
    }

    reset() {
        for (const child of this.querySelectorAll('input')) child.value = '';
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head', this);
        this.body = new FakeElement('body', this);
        this.activeElement = null;
        this.listeners = new Map();
    }

    createElement(tagName) {
        return new FakeElement(tagName, this);
    }

    createTextNode(value) {
        const node = new FakeElement('#text', this);
        node.textContent = value;
        return node;
    }

    getElementById(id) {
        return this.head.querySelector(`#${id}`) || this.body.querySelector(`#${id}`);
    }

    querySelectorAll(selector) {
        return [
            ...this.head.querySelectorAll(selector),
            ...this.body.querySelectorAll(selector)
        ];
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }

    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }
}

function createHarness(t) {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;

    const listeners = new Map();
    let walkMode = false;
    let cameraMode = 'first';
    let viewMode = 'spatial';
    let originalToggleCalls = 0;
    let replacementToggleCalls = 0;
    const cameraSelectionCalls = [];
    let thirdPersonOffsets = {
        position: { x: 0, y: 1.7, z: 4 },
        rotation: { x: 0, y: 0, z: 0 }
    };
    const thirdPersonOffsetCalls = [];

    const grid = {
        modules: {
            get(id) {
                if (id === 'core.scene') return { api: activeSceneApi };
                if (id === 'core.users') {
                    return { api: { on() {}, off() {} } };
                }
                return null;
            },
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(listener);
            },
            emit(event, payload) {
                for (const listener of listeners.get(event) || []) listener(payload);
            },
            list() {
                return [];
            },
            getInstalled() {
                return [];
            },
            getDisabledIds() {
                return [];
            }
        }
    };

    // _refreshAll debounces through grid.ctx.setTimeout. Capture callbacks so
    // tests run refreshes deterministically (or not at all) instead of leaking
    // real 50ms timers past the fake document's lifetime.
    const scheduledRefreshes = [];
    grid.ctx = {
        setTimeout(fn) {
            scheduledRefreshes.push(fn);
            return scheduledRefreshes.length;
        }
    };

    const makeSceneApi = (onToggle) => ({
        getCameraMode: () => cameraMode,
        setCameraMode(next) {
            cameraMode = next;
            viewMode = 'spatial';
            cameraSelectionCalls.push(next);
            grid.modules.emit('camera:mode-changed', { mode: next });
            return next;
        },
        getViewMode: () => viewMode,
        setViewMode(next) {
            viewMode = next === 'flatland' ? 'flatland' : 'spatial';
            cameraSelectionCalls.push(viewMode);
            grid.modules.emit('camera:view-mode-changed', { mode: viewMode });
            return viewMode;
        },
        getCameraFov: () => 75,
        setCameraFov: (value) => Number(value),
        getThirdPersonOffsets: () => structuredClone(thirdPersonOffsets),
        setThirdPersonPositionOffset(value, options = {}) {
            thirdPersonOffsets.position = { ...thirdPersonOffsets.position, ...value };
            thirdPersonOffsetCalls.push({
                group: 'position',
                value: { ...thirdPersonOffsets.position },
                options
            });
            grid.modules.emit('camera:third-person-offsets-changed',
                structuredClone(thirdPersonOffsets));
            return { ...thirdPersonOffsets.position };
        },
        setThirdPersonRotationOffset(value, options = {}) {
            thirdPersonOffsets.rotation = { ...thirdPersonOffsets.rotation, ...value };
            thirdPersonOffsetCalls.push({
                group: 'rotation',
                value: { ...thirdPersonOffsets.rotation },
                options
            });
            grid.modules.emit('camera:third-person-offsets-changed',
                structuredClone(thirdPersonOffsets));
            return { ...thirdPersonOffsets.rotation };
        },
        resetThirdPersonOffsets() {
            thirdPersonOffsets = {
                position: { x: 0, y: 1.7, z: 4 },
                rotation: { x: 0, y: 0, z: 0 }
            };
            thirdPersonOffsetCalls.push({ group: 'reset' });
            grid.modules.emit('camera:third-person-offsets-changed',
                structuredClone(thirdPersonOffsets));
            return structuredClone(thirdPersonOffsets);
        },
        getWalkMode: () => walkMode,
        setWalkMode(enabled) {
            walkMode = enabled === true;
            grid.modules.emit('camera:walk-mode-changed', { enabled: walkMode });
            return walkMode;
        },
        toggleWalkMode() {
            onToggle();
            return this.setWalkMode(!walkMode);
        }
    });
    let activeSceneApi = makeSceneApi(() => { originalToggleCalls++; });

    const windowManager = {
        windows: new Set(),
        registerKind(kind, builder) {
            this.kind = kind;
            this.builder = builder;
        },
        create(options) {
            const win = {
                ...options,
                el: document.createElement('div'),
                body: document.createElement('div'),
                closed: false,
                close: () => {
                    if (win.closed) return;
                    win.closed = true;
                    this.windows.delete(win);
                    win.el.remove();
                    options.onDispose?.();
                },
                activate() {}
            };
            win.body.appendChild(options.content);
            win.el.appendChild(win.body);
            document.body.appendChild(win.el);
            this.windows.add(win);
            this.lastCreated = win;
            return win;
        }
    };
    const cyberdeck = new CyberdeckWindow(grid, windowManager);
    cyberdeck.init();

    t.after(() => {
        cyberdeck.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    return {
        cyberdeck,
        document,
        grid,
        windowManager,
        scheduledRefreshes,
        replaceSceneApi() {
            activeSceneApi = makeSceneApi(() => { replacementToggleCalls++; });
        },
        counts() {
            return { originalToggleCalls, replacementToggleCalls };
        },
        getThirdPersonOffsetCalls() {
            return structuredClone(thirdPersonOffsetCalls);
        },
        getCameraSelectionCalls() {
            return [...cameraSelectionCalls];
        }
    };
}

test('Cyberdeck represents persisted source installs as pinned code rows', () => {
    const cyberdeck = Object.create(CyberdeckWindow.prototype);
    const integrity = `sha256-${'a'.repeat(64)}`;
    const code = 'export default {};';
    cyberdeck.grid = {
        modules: {
            list: () => [{
                id: 'ext.pinned',
                state: 'active',
                manifest: { id: 'ext.pinned', type: 'user', source: 'inline' }
            }],
            getInstalled: () => [{
                id: 'ext.pinned', kind: 'code', code, integrity,
                artifact: { hash: 'b'.repeat(64) }
            }],
            getDisabledIds: () => []
        }
    };

    assert.deepEqual(cyberdeck._moduleRows(), [{
        id: 'ext.pinned',
        state: 'active',
        manifest: { id: 'ext.pinned', type: 'user', source: 'inline' },
        isCore: false,
        installKind: 'code',
        code,
        integrity,
        artifact: { hash: 'b'.repeat(64) },
        source: `pinned:${integrity}`,
        installed: true,
        orderIndex: 0,
        disabledPersistent: false
    }]);
});

test('Cyberdeck reloads pinned source through the integrity-aware code path', async (t) => {
    const { cyberdeck, grid } = createHarness(t);
    const integrity = `sha256-${'c'.repeat(64)}`;
    const code = 'export default {};';
    let resolveCall;
    const called = new Promise((resolve) => { resolveCall = resolve; });
    grid.modules.reloadFromCode = (source, options) => {
        resolveCall({ source, options });
        return Promise.resolve();
    };
    cyberdeck._moduleOp = async (fn) => fn();
    const row = cyberdeck._buildModuleRow({
        id: 'ext.pinned',
        state: 'active',
        manifest: { type: 'user' },
        isCore: false,
        installKind: 'code',
        code,
        integrity,
        artifact: null,
        source: `pinned:${integrity}`,
        installed: true
    });
    let menu;
    const originalGet = grid.modules.get.bind(grid.modules);
    grid.modules.get = (id) => id === 'core.ui'
        ? { api: { showContextMenu(_x, _y, items) { menu = items; } } } : originalGet(id);
    row.dispatch('contextmenu', { clientX: 1, clientY: 2 });
    menu.find((item) => item.label === 'Reload (hot swap)').action();

    assert.deepEqual(await called, {
        source: code,
        options: { id: 'ext.pinned', integrity, externalOnly: true }
    });
});

test('right-clicking an external module exposes a confirmed related-data reset', async (t) => {
    const { cyberdeck, grid } = createHarness(t);
    const previousConfirm = globalThis.confirm;
    t.after(() => {
        if (previousConfirm === undefined) delete globalThis.confirm;
        else globalThis.confirm = previousConfirm;
    });
    globalThis.confirm = () => true;

    let menu = null;
    let clearedId = null;
    const notifications = [];
    const originalGet = grid.modules.get.bind(grid.modules);
    grid.modules.get = (id) => {
        if (id === 'core.ui') {
            return {
                api: {
                    confirm: async () => true,
                    showContextMenu(_x, _y, items) { menu = items; },
                    showNotification(text) { notifications.push(text); }
                }
            };
        }
        return originalGet(id);
    };
    grid.modules.clearRelatedData = async (id) => {
        clearedId = id;
        return { id, localDataCleared: true, custom: { cleared: true } };
    };

    const row = cyberdeck._buildModuleRow({
        id: 'ext.durable',
        state: 'active',
        manifest: { type: 'user', dataLifecycle: true },
        isCore: false,
        installKind: 'url',
        source: '/modules/durable.js',
        installed: true
    });
    const event = row.dispatch('contextmenu', { clientX: 12, clientY: 34 });
    assert.equal(event.defaultPrevented, true);
    assert.equal(menu?.[0]?.header, 'ext.durable');
    const clearItem = menu.find((item) =>
        /Clear related data for ext\.durable/.test(item.label || ''));
    assert.ok(clearItem);

    clearItem.action();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(clearedId, 'ext.durable');
    assert.ok(notifications.some((text) => /related data cleared/.test(text)));
});

test('module rows expose registered actions through one menu button and the same right-click menu', (t) => {
    const { cyberdeck, grid } = createHarness(t);
    let menu = null;
    const ran = [];
    const notifications = [];
    const originalGet = grid.modules.get.bind(grid.modules);
    grid.modules.get = (id) => {
        if (id === 'core.ui') {
            return {
                api: {
                    confirm: async () => true,
                    showContextMenu(_x, _y, items) { menu = items; },
                    showNotification(text) { notifications.push(text); },
                    // The deck resolves the run through the live registry;
                    // 'ext.tool:gone' plays a stale entry that vanished.
                    runModuleAction(actionId) {
                        ran.push(actionId);
                        return actionId !== 'ext.tool:gone';
                    }
                }
            };
        }
        return originalGet(id);
    };

    const moduleActions = [
        {
            id: 'ext.tool:open', label: 'Open Tool', icon: '🚀',
            description: 'The main window', primary: true, order: 1000, owner: 'ext.tool'
        },
        {
            id: 'ext.tool:gone', label: 'Old Action', icon: '⚙',
            description: '', primary: false, order: 1000, owner: 'ext.tool'
        }
    ];
    const rowData = {
        id: 'ext.tool',
        state: 'active',
        manifest: { type: 'user' },
        isCore: false,
        installKind: 'url',
        source: '/modules/tool.js',
        installed: true
    };
    const row = cyberdeck._buildModuleRow(rowData, { moduleActions });

    const more = row.children[2].children[0];
    assert.equal(row.children[2].children.length, 1);
    assert.equal(more.children[0].dataset.icon, 'more');
    assert.equal(more.getAttribute('aria-label'), 'Module actions for ext.tool');
    assert.equal(more.getAttribute('aria-haspopup'), 'menu');
    assert.match(row.dataset.searchText, /open tool/);
    more.onclick({ stopPropagation() {} });
    const buttonMenu = menu;
    const event = row.dispatch('contextmenu', { clientX: 5, clientY: 6 });
    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(menu, buttonMenu, 'both entry points share every menu item and callback');
    assert.equal(menu[0].header, 'ext.tool');
    assert.equal(menu[1].label, 'Open Tool');
    assert.equal(menu[2].label, 'Old Action');
    assert.ok(menu.some((item) => item.label === 'Rescan source'));
    assert.ok(menu.some((item) => item.label === 'Stop now (keep installed)'));
    assert.ok(menu.some((item) => /Clear related data for ext\.tool/.test(item.label || '')));
    menu[1].action();
    assert.deepEqual(ran, ['ext.tool:open']);

    // A stale entry reports instead of silently doing nothing.
    menu[2].action();
    assert.deepEqual(ran, ['ext.tool:open', 'ext.tool:gone']);
    assert.ok(notifications.some((text) => /no longer available/.test(text)));

    // The race: a menu opened moments before the owner was disabled
    // elsewhere says "paused" — it does not claim the action is gone and
    // does not reach the registry.
    grid.modules.getState = (id) => id === 'ext.tool' ? 'disabled' : 'active';
    menu[1].action();
    assert.deepEqual(ran, ['ext.tool:open', 'ext.tool:gone'],
        'a paused owner is caught before the registry is asked to run');
    assert.ok(notifications.some((text) =>
        /ext\.tool is paused — enable it to use “Open Tool”/.test(text)));
    delete grid.modules.getState;

    // A paused module keeps its registrations, but its row stops offering
    // them: no launch button, and the menu falls back to maintenance only.
    const paused = cyberdeck._buildModuleRow(
        { ...rowData, state: 'disabled' }, { moduleActions });
    assert.equal(paused.children[2].children[0].children[0].dataset.icon, 'more');
    paused.dispatch('contextmenu', { clientX: 5, clientY: 6 });
    assert.equal(menu[0].header, 'ext.tool');
    assert.ok(menu.some((item) => item.label === 'Enable'));
    assert.ok(menu.some((item) => item.label === 'Rescan source'));
    assert.ok(menu.some((item) => item.label === 'Stop now (keep installed)'));
    assert.equal(menu.some((item) => item.label === 'Open Tool'), false);

    const bare = cyberdeck._buildModuleRow({
        id: 'core.scene', state: 'active', manifest: {}, isCore: true, installed: false
    }, {});
    const bareEvent = bare.dispatch('contextmenu', { clientX: 5, clientY: 6 });
    assert.equal(bareEvent.defaultPrevented, true);
    assert.ok(menu.some((item) => /Pause until restart/.test(item.label || '')));
    assert.ok(menu.some((item) => item.label === 'Reload (hot swap)'));

});

test('installed external rows can rescan source and stop without uninstalling', async (t) => {
    const { cyberdeck, grid, windowManager } = createHarness(t);
    let menu = null;
    const rescanned = [];
    const unloaded = [];
    const notifications = [];
    const originalGet = grid.modules.get.bind(grid.modules);
    grid.modules.get = (id) => {
        if (id === 'core.ui') {
            return {
                api: {
                    confirm: async () => true,
                    showContextMenu(_x, _y, items) { menu = items; },
                    showNotification(text) { notifications.push(text); }
                }
            };
        }
        return originalGet(id);
    };
    grid.modules.rescanInstalled = async (id) => {
        rescanned.push(id);
        return {
            origin: 'rescan',
            source: [
                'export default {',
                '    onLoad() { fetch("https://example.test"); }',
                '};'
            ].join('\n'),
            findings: [{
                rule: 'network', severity: 'caution',
                message: 'Talks to the network.', count: 1, lines: [2]
            }]
        };
    };
    grid.modules.unloadModule = async (id) => {
        unloaded.push(id);
    };
    cyberdeck._moduleOp = async (fn) => fn();

    const row = cyberdeck._buildModuleRow({
        id: 'ext.utility',
        state: 'active',
        manifest: { type: 'user' },
        isCore: false,
        installKind: 'url',
        source: '/modules/utility.js',
        installed: true
    });
    row.dispatch('contextmenu', { clientX: 4, clientY: 8 });

    const rescan = menu.find((item) => item.label === 'Rescan source');
    const stop = menu.find((item) => item.label === 'Stop now (keep installed)');
    assert.ok(rescan, 'right-click exposes a scan-only source refresh');
    assert.ok(stop, 'right-click also exposes the runtime stop');

    rescan.action();
    // The rescan chain crosses a real crypto digest, whose completion can
    // land after any single tick; wait for the notification instead of
    // racing it.
    const rescanDeadline = Date.now() + 2000;
    while (!notifications.length && Date.now() < rescanDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(rescanned, ['ext.utility']);
    assert.ok(notifications.some((text) =>
        /ext\.utility installed URL rescan complete — 1 caution; running-module scan unchanged/
            .test(text)));
    const scanWindow = windowManager.lastCreated;
    assert.equal(scanWindow.title, 'Source scan — ext.utility');
    assert.equal(scanWindow.placeable, false);
    const scanReview = scanWindow.content;
    assert.equal(scanReview.getAttribute('role'), 'document');
    assert.match(scanReview.querySelector('.cyb-mod-review-note').textContent,
        /may differ from the JavaScript currently in memory/i);
    assert.match(scanReview.querySelector('.cyb-mod-review-source').textContent,
        /fetch\("https:\/\/example\.test"\)/);
    assert.equal(scanReview.querySelector('.cyb-mod-source-gutter').textContent,
        '1\n2\n3');
    const scanLine = scanReview.querySelector('.cyb-mod-scan-line');
    assert.equal(scanLine.textContent, '2');
    scanLine.click();
    const sourceViewer = scanReview.querySelector('.cyb-mod-review-source-viewer');
    assert.equal(sourceViewer.dataset.activeLine, '2');
    assert.ok(sourceViewer.scrollTop > 0);

    assert.equal(row.querySelectorAll('.cyb-mod-menu').length, 1);
    stop.action();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unloaded, ['ext.utility']);
});

test('module source line jumps use rendered metrics and accessible line grammar', (t) => {
    const { cyberdeck } = createHarness(t);
    const previousGetComputedStyle = globalThis.getComputedStyle;
    t.after(() => {
        if (previousGetComputedStyle === undefined) delete globalThis.getComputedStyle;
        else globalThis.getComputedStyle = previousGetComputedStyle;
    });
    globalThis.getComputedStyle = (element) => {
        assert.equal(element.className, 'cyb-mod-review-source');
        return { lineHeight: '20px', paddingTop: '11px' };
    };

    const source = cyberdeck._buildModuleSourceViewer('one\ntwo\nthree\nfour');
    assert.equal(source.viewer.getAttribute('aria-label'), 'Module source, 4 lines');
    source.jumpToLine(4);
    assert.equal(source.viewer.dataset.activeLine, '4');
    assert.equal(source.viewer.scrollTop, 71);
    const activeLine = source.viewer.querySelector('.cyb-mod-source-active-line');
    assert.equal(activeLine.style.top, '71px');
    assert.equal(activeLine.style.height, '20px');

    const singleLine = cyberdeck._buildModuleSourceViewer('export default {};');
    assert.equal(singleLine.viewer.getAttribute('aria-label'), 'Module source, 1 line');
});

test('a completed rescan cannot open a popup after Cyberdeck teardown', async (t) => {
    const { cyberdeck, grid, windowManager } = createHarness(t);
    let finishRescan;
    grid.modules.rescanInstalled = () => new Promise((resolve) => {
        finishRescan = resolve;
    });

    const pending = cyberdeck._rescanModule({
        id: 'ext.slow-scan',
        state: 'active',
        installKind: 'url',
        source: '/modules/slow-scan.js'
    });
    await Promise.resolve();
    cyberdeck.destroy();
    finishRescan({
        origin: 'rescan',
        source: 'export default {};',
        findings: []
    });
    await pending;

    assert.equal(windowManager.windows.size, 0);
    assert.equal(windowManager.lastCreated, undefined);
    assert.equal(cyberdeck._openModuleScanPopup({
        moduleId: 'ext.slow-scan',
        source: 'export default {};',
        findings: []
    }), null);
});

function makeTextFile(name, source, webkitRelativePath = '') {
    return {
        name,
        size: Buffer.byteLength(source),
        webkitRelativePath,
        async text() {
            return source;
        }
    };
}

function makeFileEntry(file) {
    return {
        name: file.name,
        isFile: true,
        isDirectory: false,
        file(resolve) {
            resolve(file);
        }
    };
}

function makeDirectoryEntry(name, children) {
    return {
        name,
        isFile: false,
        isDirectory: true,
        createReader() {
            let delivered = false;
            return {
                readEntries(resolve) {
                    if (delivered) resolve([]);
                    else {
                        delivered = true;
                        resolve(children);
                    }
                }
            };
        }
    };
}

test('module import inspection extracts only a literal external manifest id and rejects imports', () => {
    const source = `
        // export const manifest = { id: 'core.fake' };
        export const manifest = {
            description: "id: 'ext.not-this'",
            nested: { id: 'ext.nested' },
            id: 'ext.literal'
        };
        export default {};
    `;
    assert.equal(extractExternalManifestId(source), 'ext.literal');
    assert.throws(
        () => extractExternalManifestId(
            `export const manifest = { id: 'core.scene' }; export default {};`
        ),
        /cannot target a core module/
    );
    assert.deepEqual(
        findUnsupportedModuleImport(
            `import thing from './thing.js'; export default thing;`
        ),
        { kind: 'import', specifier: './thing.js' }
    );
    assert.deepEqual(
        findUnsupportedModuleImport(
            `export const manifest = { id: 'ext.ok' }; export default { onLoad() { return import("./late.js"); } };`
        ),
        { kind: 'dynamic-import', specifier: './late.js' }
    );
    assert.equal(
        findUnsupportedModuleImport(
            `export const manifest = { id: 'ext.meta' }; export default { url: import.meta.url };`
        ),
        null
    );
    assert.equal(
        findUnsupportedModuleImport(
            `const looksLikeCode = /import\\(['"]remote['"]\\)/; export const manifest = { id: 'ext.regex' }; export default {};`
        ),
        null
    );
});

test('portable module descriptors round-trip reviewed source and integrity', async () => {
    const source =
        `export const manifest = { id: 'ext.portable' }; export default {};`;
    const integrity = await computeCodeIntegrity(source);
    const descriptor = createGridModuleDescriptor({
        id: 'ext.portable',
        name: 'Portable',
        source,
        integrity,
        sourceUrl: 'https://example.test/portable.js'
    });
    assert.deepEqual(parseGridModuleDescriptor(JSON.stringify(descriptor)), descriptor);
    assert.throws(
        () => parseGridModuleDescriptor(JSON.stringify({
            ...descriptor,
            integrity: `sha256-${'Z'.repeat(64)}`
        })),
        /invalid SHA-256/
    );
});

test('native module drops snapshot protected entries synchronously', () => {
    const file = makeTextFile('module.js', 'export default {};');
    const entry = makeFileEntry(file);
    let eventActive = true;
    const snapshot = snapshotNativeModuleDrop({
        items: [{
            kind: 'file',
            webkitGetAsEntry() {
                assert.equal(eventActive, true);
                return entry;
            },
            getAsFile() {
                assert.equal(eventActive, true);
                return file;
            }
        }]
    });
    eventActive = false;

    assert.equal(snapshot.kind, 'entries');
    assert.equal(snapshot.items[0].entry, entry);
    assert.equal(snapshot.items[0].file, file);
});

test('dropping source only stages exact bytes; explicit review Install evaluates them', async (t) => {
    const harness = createHarness(t);
    const source =
        `export const manifest = { id: 'ext.dropped' }; export default {};`;
    const file = makeTextFile('dropped.js', source);
    const calls = [];
    const storedFiles = [];
    const originalGet = harness.grid.modules.get.bind(harness.grid.modules);
    harness.grid.modules.get = (id) => id === 'core.files'
        ? {
            api: {
                async storeFile(storedFile) {
                    storedFiles.push(storedFile);
                    return {
                        name: storedFile.name,
                        size: storedFile.size,
                        mimeType: storedFile.type,
                        hash: (await computeCodeIntegrity(await storedFile.text()))
                            .slice('sha256-'.length),
                        owner: 'owner-key',
                        lastModified: storedFile.lastModified,
                        storageKind: 'copy',
                        shareCapability: { version: 1 }
                    };
                }
            }
        }
        : originalGet(id);
    harness.grid.modules.installFromCode = async (code, options) => {
        calls.push({ code, options });
        return {};
    };
    harness.cyberdeck._notify = () => {};

    const candidate = await harness.cyberdeck._stageNativeModuleImport({
        kind: 'files',
        files: [file]
    });
    assert.equal(calls.length, 0, 'staging must never evaluate dropped source');
    assert.equal(candidate.moduleId, 'ext.dropped');
    assert.equal(candidate.source, source);
    assert.equal(candidate.integrity, await computeCodeIntegrity(source));

    const pane = renderModulesPane(harness);
    assert.equal(
        pane.querySelector('.cyb-mod-import-zone').querySelector('strong').textContent,
        'Drop a module anywhere in this tab'
    );
    assert.deepEqual(
        pane.querySelector('.cyb-mod-import-buttons').querySelectorAll('.cyb-btn')
            .map((button) => button.textContent),
        ['File…', 'Folder…', 'URL…']
    );
    assert.equal(pane.dataset.gridEntityDrop, 'core:file',
        'the whole Modules pane accepts world file drops');
    assert.equal(pane.querySelector('.cyb-mod-urlbar').hidden, true,
        'URL install stays out of the default working area');
    assert.equal(pane.querySelector('.cyb-mod-review'), null,
        'review no longer competes with the scrollable Modules pane');
    const reviewWindow = harness.windowManager.lastCreated;
    assert.equal(reviewWindow.title, 'Review module — ext.dropped');
    assert.equal(reviewWindow.placeable, false);
    const review = reviewWindow.content;
    assert.equal(review.getAttribute('role'), 'alertdialog');
    assert.match(review.querySelector('.cyb-mod-review-warning').textContent,
        /renderer\/module authority/);
    assert.equal(review.querySelector('.cyb-mod-review-source').textContent, source);

    // A clean module still shows the scan block, and the block says plainly
    // that an empty result is not a guarantee.
    assert.deepEqual(candidate.scan, []);
    const scanSection = review.querySelector('.cyb-mod-scan');
    assert.match(scanSection.querySelector('.cyb-mod-scan-heading').textContent,
        /no risky patterns detected/);
    assert.equal(scanSection.querySelectorAll('.cyb-mod-scan-finding').length, 0);
    assert.match(scanSection.querySelector('.cyb-mod-scan-disclaimer').textContent,
        /not a safety guarantee/);

    const install = review.querySelector('.cyb-mod-review-install');
    await install.onclick();
    const integrity = await computeCodeIntegrity(source);
    const artifactHash = integrity.slice('sha256-'.length);
    assert.deepEqual(calls, [{
        code: source,
        options: {
            id: 'ext.dropped',
            integrity,
            artifact: {
                name: 'ext.dropped.js',
                size: storedFiles[0].size,
                mimeType: 'text/javascript',
                hash: artifactHash,
                owner: 'owner-key',
                lastModified: storedFiles[0].lastModified,
                storageKind: 'copy',
                shareCapability: { version: 1 },
                fileId: `module-artifact-${artifactHash}`,
                integrity,
                origin: 'dropped.js'
            }
        }
    }]);
    assert.equal(storedFiles.length, 1);
    assert.equal(await storedFiles[0].text(), source);
    assert.equal(harness.cyberdeck._moduleReview, null);
    assert.equal(reviewWindow.closed, true);
});

test('review popup surfaces risk-scan findings for the exact staged bytes', async (t) => {
    const harness = createHarness(t);
    harness.cyberdeck._notify = () => {};
    const source = [
        "export const manifest = { id: 'ext.sketchy' };",
        'export default {',
        '    onLoad() {',
        "        eval('1 + 1');",
        "        fetch('https://collector.example/beacon');",
        '    }',
        '};'
    ].join('\n');

    const candidate = await harness.cyberdeck._stageNativeModuleImport({
        kind: 'files',
        files: [makeTextFile('sketchy.js', source)]
    });
    assert.equal(candidate.moduleId, 'ext.sketchy');
    assert.ok(candidate.scan.some((finding) => finding.severity === 'high'),
        'staging scans without evaluating the module');

    const review = harness.windowManager.lastCreated.content;
    const section = review.querySelector('.cyb-mod-scan');
    assert.match(section.querySelector('.cyb-mod-scan-heading').textContent,
        /1 high-risk/);

    const rows = section.querySelectorAll('.cyb-mod-scan-finding');
    assert.ok(rows.length >= 3, 'dynamic code, network, and endpoints all render');
    assert.equal(rows[0].dataset.severity, 'high',
        'most severe findings render first');
    assert.equal(rows[0].querySelector('.cyb-mod-scan-severity').textContent,
        'high risk');
    const firstMessage = rows[0].querySelector('.cyb-mod-scan-message').textContent;
    assert.match(firstMessage, /eval/);
    const firstLineLink = rows[0].querySelector('.cyb-mod-scan-line');
    assert.equal(firstLineLink.textContent, '4');
    assert.equal(firstLineLink.getAttribute('aria-label'), 'Show source line 4');
    const viewer = review.querySelector('.cyb-mod-review-source-viewer');
    firstLineLink.click();
    assert.equal(viewer.dataset.activeLine, '4');
    assert.ok(viewer.scrollTop > 0,
        'clicking a finding line scrolls the numbered source preview');
    assert.equal(review.querySelector('.cyb-mod-source-gutter').textContent,
        '1\n2\n3\n4\n5\n6\n7');
    const messages = rows.map((row) =>
        row.querySelector('.cyb-mod-scan-message').textContent).join('\n');
    assert.match(messages, /collector\.example/);
    assert.match(section.querySelector('.cyb-mod-scan-disclaimer').textContent,
        /read the source before installing/i);
});

test('Cyberdeck stages Inventory and local stored files through the review popup', async (t) => {
    const harness = createHarness(t);
    harness.cyberdeck._notify = () => {};
    const inventorySource =
        `export const manifest = { id: 'ext.inventory-drop' }; export default {};`;
    const localSource =
        `export const manifest = { id: 'ext.local-drop' }; export default {};`;
    const originalGet = harness.grid.modules.get.bind(harness.grid.modules);
    harness.grid.modules.get = (id) => {
        if (id === 'core.inventory') {
            return {
                api: {
                    async readFiles(records) {
                        assert.deepEqual(records, [{ cid: 'inventory-file', path: [] }]);
                        return [{
                            meta: {
                                name: 'inventory-drop.js',
                                mimeType: 'text/javascript',
                                lastModified: 10
                            },
                            blob: new Blob([inventorySource], { type: 'text/javascript' })
                        }];
                    }
                }
            };
        }
        if (id === 'core.files') {
            return {
                api: {
                    async ensureBlob(fileId, meta) {
                        assert.equal(fileId, null);
                        assert.equal(meta.hash, 'a'.repeat(64));
                        return new Blob([localSource], { type: 'text/javascript' });
                    }
                }
            };
        }
        return originalGet(id);
    };

    const inventorySnapshot = snapshotGridModuleDrop({
        types: [INVENTORY_FILE_MIME],
        getData: () => JSON.stringify({
            records: [{ cid: 'inventory-file', path: [] }]
        })
    });
    const inventoryCandidate = await harness.cyberdeck._stageGridModuleImport(
        inventorySnapshot
    );
    assert.equal(inventoryCandidate.moduleId, 'ext.inventory-drop');
    assert.equal(
        harness.windowManager.lastCreated.content
            .querySelector('.cyb-mod-review-source').textContent,
        inventorySource
    );

    const localSnapshot = snapshotGridModuleDrop({
        types: [LOCAL_FILE_MIME],
        getData: () => JSON.stringify({
            file: {
                hash: 'a'.repeat(64),
                name: 'local-drop.js',
                mimeType: 'text/javascript',
                lastModified: 20
            }
        })
    });
    const localCandidate = await harness.cyberdeck._stageGridModuleImport(localSnapshot);
    assert.equal(localCandidate.moduleId, 'ext.local-drop');
    assert.equal(
        harness.windowManager.lastCreated.content
            .querySelector('.cyb-mod-review-source').textContent,
        localSource
    );
});

test('Cyberdeck space file drops preserve the source entity and open review', async (t) => {
    const harness = createHarness(t);
    harness.cyberdeck._notify = () => {};
    const source =
        `export const manifest = { id: 'ext.space-drop' }; export default {};`;
    const entity = {
        id: 'space-file',
        type: 'core:file',
        data: {
            hash: 'b'.repeat(64),
            name: 'space-drop.js',
            mimeType: 'text/javascript'
        }
    };
    const originalGet = harness.grid.modules.get.bind(harness.grid.modules);
    harness.grid.modules.get = (id) => {
        if (id === 'core.entities') {
            return { api: { get: (entityId) => entityId === entity.id ? entity : null } };
        }
        if (id === 'core.files') {
            return {
                api: {
                    async ensureBlob(entityId, meta) {
                        assert.equal(entityId, entity.id);
                        assert.equal(meta, entity.data);
                        return new Blob([source], { type: 'text/javascript' });
                    }
                }
            };
        }
        return originalGet(id);
    };

    const pane = renderModulesPane(harness);
    assert.equal(pane.dataset.gridEntityDrop, 'core:file');
    assert.equal(pane.querySelector('.cyb-mod-list').dataset.gridEntityDrop,
        'core:module core:file',
        'the nested list does not intercept world file drops from the pane');
    let preserved = null;
    let response = null;
    const event = pane.querySelector('.cyb-mod-list').dispatch('grid:entity-drop', {
        detail: {
            entityIds: [entity.id],
            preserveEntities(ids) { preserved = [...ids]; },
            respondWith(promise) { response = promise; }
        }
    });
    await response;

    assert.deepEqual(preserved, [entity.id]);
    assert.equal(harness.cyberdeck._moduleReview.moduleId, 'ext.space-drop');
    assert.equal(event.defaultPrevented, true);
    assert.equal(
        harness.windowManager.lastCreated.content
            .querySelector('.cyb-mod-review-source').textContent,
        source
    );
});

test('folder import follows addon.json client.entry and discloses ignored server files', async (t) => {
    const harness = createHarness(t);
    harness.cyberdeck._notify = () => {};
    const source =
        `export const manifest = { id: 'ext.folder' }; export default {};`;
    const root = makeDirectoryEntry('folder-module', [
        makeFileEntry(makeTextFile('addon.json', JSON.stringify({
            id: 'ext.folder',
            name: 'Folder Module',
            client: { entry: 'client/index.js' },
            server: { entry: 'server/index.js' }
        }))),
        makeDirectoryEntry('client', [
            makeFileEntry(makeTextFile('index.js', source))
        ]),
        makeDirectoryEntry('server', [
            makeFileEntry(makeTextFile('index.js', 'export default {};'))
        ])
    ]);

    const candidate = await harness.cyberdeck._stageNativeModuleImport({
        kind: 'entries',
        items: [{ entry: root, file: null }]
    });

    assert.equal(candidate.moduleId, 'ext.folder');
    assert.equal(candidate.source, source);
    assert.equal(candidate.origin, 'folder-module/client/index.js');
    assert.match(candidate.note, /Server-side addon files are not installed/);
});

test('folder import rejects ambiguous entries and warns about unbundled imports without evaluation', async (t) => {
    const harness = createHarness(t);
    const notifications = [];
    let installs = 0;
    harness.cyberdeck._notify = (message) => notifications.push(message);
    harness.grid.modules.installFromCode = async () => { installs++; };
    const source =
        `export const manifest = { id: 'ext.ambiguous' }; export default {};`;

    const ambiguous = makeDirectoryEntry('ambiguous', [
        makeFileEntry(makeTextFile('module.js', source)),
        makeFileEntry(makeTextFile('index.js', source))
    ]);
    assert.equal(await harness.cyberdeck._stageNativeModuleImport({
        kind: 'entries',
        items: [{ entry: ambiguous, file: null }]
    }), null);
    assert.match(notifications.pop(), /ambiguous.*multiple entry files/i);

    const importing = makeDirectoryEntry('importing', [
        makeFileEntry(makeTextFile(
            'module.js',
            `import './dependency.js'; ${source}`
        ))
    ]);
    const candidate = await harness.cyberdeck._stageNativeModuleImport({
        kind: 'entries',
        items: [{ entry: importing, file: null }]
    });
    assert.equal(candidate.moduleId, 'ext.ambiguous');
    assert.equal(candidate.importWarning, true);
    assert.match(candidate.note, /appears to use relative imports '.\/dependency\.js'/);
    assert.equal(installs, 0);
});

test('module row exports exact pinned bytes and a portable descriptor', async (t) => {
    const harness = createHarness(t);
    const source =
        `export const manifest = { id: 'ext.exported' }; export default {};`;
    const integrity = await computeCodeIntegrity(source);
    const downloads = [];
    harness.cyberdeck._downloadText = (text, filename, type) => {
        downloads.push({ text, filename, type });
    };
    const row = {
        id: 'ext.exported',
        installKind: 'code',
        code: source,
        integrity,
        manifest: { name: 'Exported' }
    };
    assert.equal(harness.cyberdeck._canExportModuleRow(row), true);
    assert.equal(harness.cyberdeck._canExportModuleRow({
        id: 'ext.session-only',
        source: null,
        installKind: null
    }), false);

    await harness.cyberdeck._exportModuleRow(row);
    await harness.cyberdeck._exportModuleRow(row, { descriptor: true });

    assert.deepEqual(downloads[0], {
        text: source,
        filename: 'ext.exported.js',
        type: 'text/javascript'
    });
    assert.equal(downloads[1].filename, 'ext.exported.grid-module.json');
    assert.deepEqual(parseGridModuleDescriptor(downloads[1].text), {
        format: 'grid-module',
        version: 1,
        id: 'ext.exported',
        name: 'Exported',
        source,
        integrity
    });
});

test('session module rows export exact portable artifact bytes without executing them', async (t) => {
    const harness = createHarness(t);
    const source =
        `export const manifest = { id: 'ext.session-portable' }; export default {};`;
    const integrity = await computeCodeIntegrity(source);
    const hash = integrity.slice('sha256-'.length);
    const artifact = {
        name: 'ext.session-portable.js',
        size: new TextEncoder().encode(source).byteLength,
        mimeType: 'text/javascript',
        hash,
        integrity
    };
    const originalGet = harness.grid.modules.get.bind(harness.grid.modules);
    harness.grid.modules.get = (id) => id === 'core.files'
        ? { api: { ensureBlob: async (_id, received) => {
            assert.equal(received, artifact);
            return new Blob([source], { type: 'text/javascript' });
        } } }
        : originalGet(id);
    let downloaded = null;
    harness.cyberdeck._downloadText = (text, filename, type) => {
        downloaded = { text, filename, type };
    };
    const row = {
        id: 'ext.session-portable',
        installKind: null,
        code: null,
        integrity,
        artifact,
        source: `pinned:${integrity}`,
        manifest: { name: 'Session Portable' }
    };

    assert.equal(harness.cyberdeck._canExportModuleRow(row), true);
    await harness.cyberdeck._exportModuleRow(row);

    assert.deepEqual(downloaded, {
        text: source,
        filename: 'ext.session-portable.js',
        type: 'text/javascript'
    });
});

test('URL-backed module export fetches current source and reports HTTP failures', async (t) => {
    const harness = createHarness(t);
    const previousFetch = globalThis.fetch;
    const source =
        `export const manifest = { id: 'ext.remote' }; export default {};`;
    const requests = [];
    globalThis.fetch = async (url, options) => {
        requests.push({ url, options });
        return new Response(source, {
            status: 200,
            headers: { 'content-length': String(new TextEncoder().encode(source).byteLength) }
        });
    };
    t.after(() => {
        if (previousFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = previousFetch;
    });
    let downloaded;
    harness.cyberdeck._downloadText = (text, filename, type) => {
        downloaded = { text, filename, type };
    };
    const row = {
        id: 'ext.remote',
        installKind: 'url',
        source: 'https://example.test/remote.js',
        manifest: { name: 'Remote' }
    };

    await harness.cyberdeck._exportModuleRow(row);
    assert.deepEqual(requests, [{
        url: 'https://example.test/remote.js',
        options: { cache: 'no-store' }
    }]);
    assert.deepEqual(downloaded, {
        text: source,
        filename: 'ext.remote.js',
        type: 'text/javascript'
    });

    globalThis.fetch = async () => ({ ok: false, status: 503 });
    await assert.rejects(
        harness.cyberdeck._exportModuleRow(row),
        /Could not fetch current source for ext\.remote: HTTP 503/
    );
});

test('portable URL descriptor round-trips source whose id was derived from its filename', async (t) => {
    const harness = createHarness(t);
    const previousFetch = globalThis.fetch;
    const source = `export const manifest = { name: 'Derived' }; export default {};`;
    globalThis.fetch = async () => new Response(source, {
        status: 200,
        headers: { 'content-length': String(new TextEncoder().encode(source).byteLength) }
    });
    t.after(() => {
        if (previousFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = previousFetch;
    });

    let descriptorText = '';
    harness.cyberdeck._downloadText = (text) => {
        descriptorText = text;
    };
    harness.cyberdeck._notify = () => {};
    await harness.cyberdeck._exportModuleRow({
        id: 'ext.derived',
        installKind: 'url',
        source: 'https://example.test/ext.derived.js',
        manifest: {}
    }, { descriptor: true });

    const candidate = await harness.cyberdeck._stageNativeModuleImport({
        kind: 'files',
        files: [makeTextFile('ext.derived.grid-module.json', descriptorText)]
    });
    assert.equal(candidate.moduleId, 'ext.derived');
    assert.equal(candidate.source, source);
});

test('URL-backed module export rejects a declared oversized response before reading it', async (t) => {
    const harness = createHarness(t);
    const previousFetch = globalThis.fetch;
    let reads = 0;
    let cancelled = 0;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: {
            get(name) {
                return name.toLowerCase() === 'content-length'
                    ? String((1024 * 1024) + 1)
                    : null;
            }
        },
        body: {
            async cancel() { cancelled++; },
            getReader() {
                return {
                    async read() {
                        reads++;
                        return { done: true };
                    },
                    releaseLock() {}
                };
            }
        }
    });
    t.after(() => {
        if (previousFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = previousFetch;
    });

    await assert.rejects(
        harness.cyberdeck._resolveModuleExport({
            id: 'ext.declared-large',
            installKind: 'url',
            source: 'https://example.test/declared-large.js'
        }),
        /too large to export \(maximum 1 MiB\)/
    );
    assert.equal(reads, 0);
    assert.equal(cancelled, 1);
});

test('URL-backed module export cancels a stream when actual bytes exceed the limit', async (t) => {
    const harness = createHarness(t);
    const previousFetch = globalThis.fetch;
    const first = new TextEncoder().encode(
        `export const manifest = { id: 'ext.streaming-large' };`
    );
    const chunks = [first, new Uint8Array(1024 * 1024)];
    let reads = 0;
    let cancelled = 0;
    let released = 0;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
            getReader() {
                return {
                    async read() {
                        const value = chunks[reads++];
                        return value ? { done: false, value } : { done: true };
                    },
                    async cancel() { cancelled++; },
                    releaseLock() { released++; }
                };
            }
        }
    });
    t.after(() => {
        if (previousFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = previousFetch;
    });

    await assert.rejects(
        harness.cyberdeck._resolveModuleExport({
            id: 'ext.streaming-large',
            installKind: 'url',
            source: 'https://example.test/streaming-large.js'
        }),
        /too large to export \(maximum 1 MiB\)/
    );
    assert.equal(reads, 2);
    assert.equal(cancelled, 1);
    assert.equal(released, 1);
});

// --- Modules pane: sections, drag lifecycle, reorder, safe mode ---

function makeModuleDataTransfer() {
    return {
        types: [MODULE_MIME],
        effectAllowed: '',
        dropEffect: '',
        payloads: new Map(),
        setData(type, value) {
            this.payloads.set(type, value);
        }
    };
}

function renderModulesPane(harness) {
    const pane = harness.document.createElement('div');
    harness.document.body.appendChild(pane);
    harness.cyberdeck._renderModulesPane(pane);
    return pane;
}

function moduleRowByName(pane, id) {
    return pane.querySelectorAll('.cyb-mod-row')
        .find((row) => row.querySelector('.cyb-mod-name').textContent === id) || null;
}

test('Cyberdeck modules pane splits rows into Core, External load-order, and Disabled sections', (t) => {
    const harness = createHarness(t);
    harness.grid.modules.list = () => [
        { id: 'core.scene', state: 'active', manifest: { id: 'core.scene', type: 'core' } },
        { id: 'core.chat', state: 'disabled', manifest: { id: 'core.chat', type: 'core' } },
        { id: 'ext.active', state: 'active', manifest: { id: 'ext.active', type: 'user' } },
        { id: 'ext.flagged', state: 'active', manifest: { id: 'ext.flagged', type: 'user' } },
        { id: 'ext.parked', state: 'disabled', manifest: { id: 'ext.parked', type: 'user' } }
    ];
    harness.grid.modules.getInstalled = () => [
        { id: 'ext.active', url: '/modules/active.js' },
        { id: 'ext.flagged', url: '/modules/flagged.js' },
        { id: 'ext.skipped', url: '/modules/skipped.js' },
        { id: 'ext.dormant', url: '/modules/dormant.js' },
        { id: 'ext.parked', url: '/modules/parked.js' }
    ];
    harness.grid.modules.getDisabledIds = () => ['ext.flagged', 'ext.skipped', 'ext.parked'];

    const pane = renderModulesPane(harness);

    const idsIn = (selector) => pane.querySelector(selector)
        .querySelectorAll('.cyb-mod-row')
        .map((row) => row.querySelector('.cyb-mod-name').textContent);
    assert.deepEqual(idsIn('.cyb-mod-core'), ['core.scene'],
        'active core modules land in the Core section');
    assert.deepEqual(idsIn('.cyb-mod-externals'), ['ext.active', 'ext.flagged', 'ext.dormant'],
        'enabled externals follow the installed order; a running persist-disabled module stays here');
    assert.deepEqual(idsIn('.cyb-mod-disabled'), ['core.chat', 'ext.parked', 'ext.skipped'],
        'paused, persist-disabled, and disabled-not-loaded rows land under Disabled');

    const coreGroup = pane.querySelector('.cyb-mod-core-group');
    assert.equal(coreGroup.open, false,
        'the long built-in list starts collapsed in the default window');
    assert.ok(
        pane.querySelector('.cyb-mod-list').children.indexOf(
            pane.querySelector('.cyb-mod-external-group')
        ) < pane.querySelector('.cyb-mod-list').children.indexOf(coreGroup),
        'installed modules come before built-in reference rows'
    );

    const subFor = (id) => moduleRowByName(pane, id).querySelector('.cyb-mod-sub').textContent;
    assert.equal(subFor('core.chat'), 'paused (this session only)');
    assert.equal(subFor('ext.parked'), 'disabled — skipped at next launch');
    assert.equal(subFor('ext.skipped'), 'disabled — not loaded');
    assert.equal(subFor('ext.flagged'), 'active');

    // An ACTIVE module flagged for launch-time disable is marked in place
    // instead of appearing as a running module under Disabled.
    const flaggedBadges = moduleRowByName(pane, 'ext.flagged')
        .querySelectorAll('.cyb-mod-badge-warn')
        .map((badge) => badge.textContent);
    assert.deepEqual(flaggedBadges, ['off at launch']);
    assert.deepEqual(
        moduleRowByName(pane, 'ext.active').querySelectorAll('.cyb-mod-badge-warn'), [],
        'a plain active external carries no off-at-launch badge');

    assert.equal(pane.querySelectorAll('.cyb-mod-warnbar').length, 0,
        'no warn bar without load-order violations');
    assert.ok(pane.querySelector('.cyb-mod-disabled').listeners.has('drop'),
        'the Disabled section is wired as a drop target');
    assert.ok(pane.querySelector('.cyb-mod-externals').listeners.has('drop'),
        'the enabled-externals section is wired as a drop target');
});

test('module rows mark current space requirements without replacing their runtime status', (t) => {
    const harness = createHarness(t);
    harness.grid.modules.list = () => [
        { id: 'ext.game', state: 'active', manifest: { id: 'ext.game', type: 'user' } }
    ];
    harness.grid.modules.getInstalled = () => [{ id: 'ext.game', url: '/game.js' }];
    let required = true;
    harness.grid.modules.getSpaceModuleUsage = () => required ? { count: 1, keepEnabled: true } : null;
    let row = moduleRowByName(renderModulesPane(harness), 'ext.game');
    const dot = row.querySelector('.cyb-mod-dot');
    assert.ok(dot.classList.contains('cyb-mod-dot-space-required'));
    assert.match(dot.title, /required by the current space/);
    assert.equal(row.querySelector('.cyb-mod-badge-space-required').textContent, 'space required');
    const activeColor = dot.style.background;
    required = false;
    row = moduleRowByName(renderModulesPane(harness), 'ext.game');
    assert.equal(row.querySelector('.cyb-mod-dot').style.background, activeColor);
    assert.equal(row.querySelector('.cyb-mod-badge-space-required'), null);
    assert.equal(row.querySelector('.cyb-mod-dot').classList.contains('cyb-mod-dot-space-required'), false);
});

test('module rows badge risky scan results but stay quiet for info-only scans', (t) => {
    const harness = createHarness(t);
    harness.grid.modules.list = () => [
        { id: 'ext.risky', state: 'active', manifest: { id: 'ext.risky', type: 'user' } },
        { id: 'ext.linked', state: 'active', manifest: { id: 'ext.linked', type: 'user' } },
        { id: 'ext.changed', state: 'active', manifest: { id: 'ext.changed', type: 'user' } }
    ];
    harness.grid.modules.getInstalled = () => [
        { id: 'ext.risky', url: '/modules/risky.js' },
        { id: 'ext.linked', url: '/modules/linked.js' },
        { id: 'ext.changed', url: '/modules/changed.js' }
    ];
    const scans = new Map([
        ['ext.risky', {
            origin: 'boot',
            findings: [
                {
                    rule: 'dynamic-code', severity: 'high',
                    message: 'Builds and runs code at runtime (eval).',
                    count: 2, lines: [3, 9]
                },
                {
                    rule: 'network', severity: 'caution',
                    message: 'Talks to the network (fetch).',
                    count: 1, lines: [4]
                }
            ]
        }],
        ['ext.linked', {
            origin: 'boot',
            findings: [{
                rule: 'external-endpoints', severity: 'info',
                message: 'References external endpoints: example.org.',
                count: 1, lines: [1]
            }]
        }]
    ]);
    harness.grid.modules.getScanResult = (id) => scans.get(id) || null;
    harness.grid.modules.getInstalledSourceScanResult = (id) =>
        id === 'ext.changed'
            ? {
                origin: 'rescan',
                findings: [{
                    rule: 'network', severity: 'caution',
                    message: 'Talks to the network (fetch).',
                    count: 1, lines: [5]
                }]
            }
            : null;

    const pane = renderModulesPane(harness);

    const badges = moduleRowByName(pane, 'ext.risky')
        .querySelectorAll('.cyb-mod-badge-scan');
    assert.equal(badges.length, 1);
    assert.equal(badges[0].textContent, '⚠ 1 high-risk');
    assert.match(badges[0].title, /\[high\] Builds and runs code/);
    assert.match(badges[0].title, /\[caution\] Talks to the network/);

    assert.deepEqual(moduleRowByName(pane, 'ext.linked')
        .querySelectorAll('.cyb-mod-badge-scan'), [],
        'info-only findings (a docs link) do not badge the row');

    const sourceBadge = moduleRowByName(pane, 'ext.changed')
        .querySelector('.cyb-mod-badge-source-scan');
    assert.equal(sourceBadge.textContent, '⚠ source scan');
    assert.match(sourceBadge.title, /installed URL source rescan/i);
    assert.match(sourceBadge.title, /may differ from the module running now/i);
});

test('Cyberdeck module filter reveals matching core rows without permanently expanding Core', (t) => {
    const harness = createHarness(t);
    harness.grid.modules.list = () => [
        { id: 'core.scene', state: 'active', manifest: { id: 'core.scene', type: 'core' } },
        { id: 'ext.weather', state: 'active', manifest: { id: 'ext.weather', type: 'user' } }
    ];
    harness.grid.modules.getInstalled = () => [
        { id: 'ext.weather', url: '/modules/weather.js' }
    ];

    const pane = renderModulesPane(harness);
    const filter = pane.querySelector('.cyb-mod-filter');
    const coreGroup = pane.querySelector('.cyb-mod-core-group');
    const externalGroup = pane.querySelector('.cyb-mod-external-group');

    filter.value = 'scene';
    filter.dispatch('input');
    assert.equal(coreGroup.open, true, 'a matching built-in module is revealed');
    assert.equal(coreGroup.hidden, false);
    assert.equal(externalGroup.hidden, true);
    assert.equal(moduleRowByName(pane, 'core.scene').hidden, false);

    filter.value = '';
    filter.dispatch('input');
    assert.equal(coreGroup.open, false,
        'clearing search restores the user-controlled collapsed state');
    assert.equal(externalGroup.hidden, false);
});

test('the whole Modules pane snapshots native file drops and shows one pane-wide target', (t) => {
    const harness = createHarness(t);
    let staged = null;
    harness.cyberdeck._stageNativeModuleImport = (snapshot) => {
        staged = snapshot;
        return Promise.resolve(snapshot);
    };
    const pane = renderModulesPane(harness);
    const file = makeTextFile(
        'pane-drop.js',
        `export const manifest = { id: 'ext.pane-drop' }; export default {};`
    );
    const dataTransfer = {
        types: ['Files'],
        items: [],
        files: [file],
        dropEffect: 'none'
    };

    const drag = pane.dispatch('dragover', { dataTransfer });
    assert.equal(drag.defaultPrevented, true);
    assert.equal(dataTransfer.dropEffect, 'copy');
    assert.equal(pane.classList.contains('cyb-mod-import-hover'), true);

    const drop = pane.dispatch('drop', { dataTransfer });
    assert.equal(drop.defaultPrevented, true);
    assert.equal(pane.classList.contains('cyb-mod-import-hover'), false);
    assert.deepEqual(staged, { kind: 'files', files: [file] });
    assert.equal(pane.querySelectorAll('.cyb-mod-drop-notice').length, 1,
        'one overlay communicates the pane-wide drop target');

    const invalidTransfer = {
        types: [INVENTORY_FILE_MIME],
        getData() { return '{not-json'; },
        dropEffect: 'none'
    };
    pane.dispatch('dragover', { dataTransfer: invalidTransfer });
    assert.equal(pane.classList.contains('cyb-mod-import-hover'), true);
    const invalidDrop = pane.dispatch('drop', { dataTransfer: invalidTransfer });
    assert.equal(invalidDrop.defaultPrevented, true);
    assert.equal(pane.classList.contains('cyb-mod-import-hover'), false,
        'a rejected protected payload still clears the pane-wide overlay');
});

test('filtered module keyboard reorder uses the adjacent visible result', (t) => {
    const harness = createHarness(t);
    const installed = [
        { id: 'ext.keep-first', url: '/modules/keep-first.js' },
        { id: 'ext.hidden', url: '/modules/hidden.js' },
        { id: 'ext.keep-last', url: '/modules/keep-last.js' }
    ];
    const orderCalls = [];
    harness.grid.modules.list = () => installed.map((entry) => ({
        id: entry.id,
        state: 'active',
        manifest: { id: entry.id, type: 'user' }
    }));
    harness.grid.modules.getInstalled = () => installed;
    harness.grid.modules.setInstalledOrder = (ids) => {
        orderCalls.push(ids);
    };

    const pane = renderModulesPane(harness);
    const filter = pane.querySelector('.cyb-mod-filter');
    filter.value = 'keep';
    filter.dispatch('input');

    assert.equal(moduleRowByName(pane, 'ext.hidden').hidden, true);
    moduleRowByName(pane, 'ext.keep-last').querySelector('.cyb-mod-handle')
        .dispatch('keydown', {
            key: 'ArrowUp',
            preventDefault() {},
            stopPropagation() {}
        });
    assert.deepEqual(orderCalls.at(-1), [
        'ext.keep-last',
        'ext.keep-first',
        'ext.hidden'
    ], 'ArrowUp moves before the adjacent visible result, skipping the hidden row');
});

test('Cyberdeck module rows drag-to-disable through the Disabled section, essentials excepted', (t) => {
    const harness = createHarness(t);
    const setEnabledCalls = [];
    harness.grid.modules.setEnabled = async (...args) => {
        setEnabledCalls.push(args);
    };
    harness.grid.modules.getInstalled = () => [{ id: 'ext.plugin', url: '/modules/plugin.js' }];

    const row = harness.cyberdeck._buildModuleRow({
        id: 'ext.plugin', state: 'active', manifest: { type: 'user', version: '1.0.0' },
        isCore: false, installKind: 'url', code: null, integrity: null, artifact: null,
        source: '/modules/plugin.js', installed: true,
        orderIndex: 0, disabledPersistent: false
    }, { section: 'external', orderable: true });

    const dataTransfer = makeModuleDataTransfer();
    row.dispatch('dragstart', { dataTransfer });

    assert.deepEqual(harness.cyberdeck._modDrag, {
        id: 'ext.plugin',
        isCore: false,
        isEssential: false,
        fromDisabled: false,
        orderable: true,
        installed: true,
        // The source element rides along so a refresh can detect a drag
        // whose source was destroyed (dragend never fires for those).
        sourceEl: row
    });
    assert.equal(dataTransfer.effectAllowed, 'copyMove');
    assert.deepEqual(JSON.parse(dataTransfer.payloads.get(MODULE_MIME)), {
        moduleId: 'ext.plugin',
        moduleType: 'user',
        source: '/modules/plugin.js',
        version: '1.0.0',
        integrity: null,
        artifact: null
    });
    assert.ok(row.classList.contains('cyb-mod-drag-source'));

    const section = harness.document.createElement('div');
    harness.cyberdeck._makeDisabledDropTarget(section);
    let prevented = 0;
    section.dispatch('drop', {
        dataTransfer,
        preventDefault: () => { prevented++; },
        stopPropagation() {}
    });
    assert.equal(prevented, 1);
    assert.deepEqual(setEnabledCalls, [['ext.plugin', false, { persist: true }]],
        'the drop persists the disable so the module is skipped at the next launch');

    // An essential module never disables persistently: the Disabled section
    // refuses the drop entirely (no preventDefault, no setEnabled).
    const essentialRow = harness.cyberdeck._buildModuleRow({
        id: 'core.storage', state: 'active', manifest: { type: 'core' },
        isCore: true, installKind: null, code: null, integrity: null, artifact: null,
        source: null, installed: false, orderIndex: null, disabledPersistent: false
    }, { section: 'core' });
    const essentialTransfer = makeModuleDataTransfer();
    essentialRow.dispatch('dragstart', { dataTransfer: essentialTransfer });
    assert.equal(harness.cyberdeck._modDrag.isEssential, true);

    let essentialPrevented = 0;
    section.dispatch('drop', {
        dataTransfer: essentialTransfer,
        preventDefault: () => { essentialPrevented++; },
        stopPropagation() {}
    });
    assert.equal(essentialPrevented, 0, 'the essential drop is not accepted');
    assert.equal(setEnabledCalls.length, 1, 'no disable was issued for the essential module');
});

test('Cyberdeck reorders the installed load order by drop midpoint and keyboard handle', (t) => {
    const harness = createHarness(t);
    const orderCalls = [];
    harness.grid.modules.getInstalled = () => [
        { id: 'ext.a', url: '/modules/a.js' },
        { id: 'ext.b', url: '/modules/b.js' },
        { id: 'ext.c', url: '/modules/c.js' }
    ];
    harness.grid.modules.setInstalledOrder = (ids) => {
        orderCalls.push(ids);
    };

    harness.cyberdeck._moveInstalledNextTo('ext.c', 'ext.a', false);
    assert.deepEqual(orderCalls, [['ext.c', 'ext.a', 'ext.b']],
        'dropping above the target inserts before it');
    harness.cyberdeck._moveInstalledNextTo('ext.a', 'ext.c', true);
    assert.deepEqual(orderCalls.at(-1), ['ext.b', 'ext.c', 'ext.a'],
        'dropping below the target inserts after it');

    // The keyboard path moves against the VISIBLE orderable sequence
    // (options.orderableIds), not raw installed indices — the installed
    // array may contain hidden disabled entries between visible rows.
    const orderableIds = ['ext.a', 'ext.b', 'ext.c'];
    const row = harness.cyberdeck._buildModuleRow({
        id: 'ext.b', state: 'active', manifest: { type: 'user' },
        isCore: false, installKind: 'url', code: null, integrity: null, artifact: null,
        source: '/modules/b.js', installed: true,
        orderIndex: 1, disabledPersistent: false
    }, { section: 'external', orderable: true, orderableIds });
    const handle = row.querySelector('.cyb-mod-handle');
    assert.equal(handle.children[0].dataset.icon, 'menu');

    handle.dispatch('keydown', { key: 'ArrowUp', preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(orderCalls.at(-1), ['ext.b', 'ext.a', 'ext.c'],
        'ArrowUp on the handle moves the row before its visible predecessor');
    assert.deepEqual(harness.cyberdeck._focusHandle, { id: 'ext.b', root: null },
        'the re-render is told to restore keyboard focus to this handle');

    const callsBefore = orderCalls.length;
    const firstRow = harness.cyberdeck._buildModuleRow({
        id: 'ext.a', state: 'active', manifest: { type: 'user' },
        isCore: false, installKind: 'url', code: null, integrity: null, artifact: null,
        source: '/modules/a.js', installed: true,
        orderIndex: 0, disabledPersistent: false
    }, { section: 'external', orderable: true, orderableIds });
    firstRow.querySelector('.cyb-mod-handle')
        .dispatch('keydown', { key: 'ArrowUp', preventDefault() {}, stopPropagation() {} });
    assert.equal(orderCalls.length, callsBefore, 'ArrowUp on the first row is a no-op');
});

test('open Panels settings follow widgets created and removed after module load without rebuilding for visibility changes', (t) => {
    const h = createHarness(t);
    const baseline = { id: 'core.example:status', label: 'Baseline status', configurable: true, circular: false, visible: true, placement: 'top-right' };
    const added = { id: 'ext.sandbox-workbench:sandbox-widget:counter', label: 'Sandbox counter', configurable: true, circular: false, visible: true, placement: 'bottom-left' };
    let widgets = [baseline];
    const get = h.grid.modules.get;
    h.grid.modules.get = id => id === 'core.ui' ? { api: { listWidgets: () => widgets } } : get(id);
    const root = h.document.createElement('div');
    root.className = 'cyb-root';
    root._cyb = { user: 'me', tab: 'settings', settingsTab: 'ui:panels', privateTabs: true };
    h.document.body.appendChild(root);
    h.cyberdeck._resolveUser = () => ({ isSelf: true, key: 'me', name: 'Me', profile: {}, presence: null, online: true });
    h.cyberdeck._renderSettingsPane = pane => pane.appendChild(createWidgetsPane(h.grid, { category: 'panels' }));
    h.cyberdeck._render(root);
    const rows = () => root.querySelectorAll('.cyb-widget-visibility-toggle').map(box => box.dataset.widgetId);
    assert.deepEqual(rows(), [baseline.id]);
    root.querySelector('.cyb-pane').scrollTop = 128;

    // The module is already loaded: only its subsequent widget creation tells
    // the open pane that a new configurable instance exists.
    widgets = [baseline, added];
    h.grid.modules.emit('widget:created', { id: added.id, kind: added.id });
    assert.equal(h.scheduledRefreshes.length, 1);
    h.scheduledRefreshes.shift()();
    assert.deepEqual(rows(), [baseline.id, added.id]);
    assert.equal(root.querySelector('.cyb-pane').scrollTop, 128);

    const checkbox = root.querySelectorAll('.cyb-widget-visibility-toggle').find(box => box.dataset.widgetId === added.id);
    const pane = root.querySelector('.cyb-pane');
    h.grid.modules.emit('widget:visibility-changed', { id: added.id, visible: false });
    assert.equal(checkbox.checked, false);
    assert.equal(root.querySelector('.cyb-pane'), pane);
    assert.equal(h.scheduledRefreshes.length, 0, 'visibility remains an in-place update');

    widgets = [baseline];
    h.grid.modules.emit('widget:removed', { id: added.id, kind: added.id });
    h.scheduledRefreshes.shift()();
    assert.deepEqual(rows(), [baseline.id]);
    assert.equal(root.querySelector('.cyb-pane').scrollTop, 128);
});

test('widget lifecycle refreshes preserve an active text edit and refresh unfocused deck copies', (t) => {
    const h = createHarness(t);
    const editing = h.document.createElement('div'); editing.className = 'cyb-root';
    const draft = h.document.createElement('input'); draft.value = 'An unfinished settings draft'; editing.appendChild(draft);
    const other = h.document.createElement('div'); other.className = 'cyb-root';
    h.document.body.append(editing, other);
    h.document.activeElement = draft;
    const rendered = [];
    h.cyberdeck._render = root => rendered.push(root);
    h.grid.modules.emit('widget:created', { id: 'ext.demo:status' });
    h.scheduledRefreshes.shift()();
    assert.deepEqual(rendered, [other]);
    assert.equal(draft.value, 'An unfinished settings draft');
    assert.equal(h.document.activeElement, draft);
    assert.equal(draft.parentNode, editing);
    h.document.activeElement = h.document.body;
    h.grid.modules.emit('widget:removed', { id: 'ext.demo:status' });
    h.scheduledRefreshes.shift()();
    assert.deepEqual(rendered, [other, editing, other]);
});

test('Cyberdeck defers refreshes while a module drag is in flight and flushes on dragend', (t) => {
    const harness = createHarness(t);
    let renders = 0;
    harness.cyberdeck._render = () => { renders++; };
    const root = harness.document.createElement('div');
    root.className = 'cyb-root';
    harness.document.body.appendChild(root);

    harness.cyberdeck._modDrag = { id: 'ext.plugin', orderable: true };
    harness.cyberdeck._refreshAll();
    assert.equal(harness.scheduledRefreshes.length, 1);

    harness.scheduledRefreshes[0]();
    assert.equal(renders, 0, 'no re-render mid-drag — it would destroy the drag source');
    assert.equal(harness.cyberdeck._refreshDeferred, true);

    for (const listener of harness.document.listeners.get('dragend')) listener({});
    assert.equal(harness.cyberdeck._modDrag, null);
    assert.equal(harness.cyberdeck._refreshDeferred, false);
    assert.equal(harness.scheduledRefreshes.length, 2, 'dragend queues the deferred refresh');

    harness.scheduledRefreshes[1]();
    assert.equal(renders, 1, 'the deferred refresh re-renders once the drag is over');
});

test('Cyberdeck preserves pane scroll across same-tab live refreshes', (t) => {
    const harness = createHarness(t);
    const root = harness.document.createElement('div');
    root.className = 'cyb-root';
    root._cyb = { user: 'peer', tab: 'profile', privateTabs: false };
    root._cybRenderedTab = 'profile';
    const oldPane = harness.document.createElement('div');
    oldPane.className = 'cyb-pane';
    oldPane.scrollTop = 173;
    root.appendChild(oldPane);

    harness.cyberdeck._resolveUser = () => ({
        isSelf: false,
        key: 'peer',
        name: 'Peer',
        profile: null,
        presence: null,
        online: false
    });
    harness.cyberdeck._renderProfilePane = (pane) => {
        pane.appendChild(harness.document.createElement('div'));
    };
    harness.cyberdeck._render(root);

    const refreshedPane = root.querySelector('.cyb-pane');
    assert.notEqual(refreshedPane, oldPane);
    assert.equal(refreshedPane.scrollTop, 173,
        'profile/presence commits keep the user at the same place in the active tab');

    refreshedPane.scrollTop = 91;
    root._cybRenderedTab = 'avatar';
    harness.cyberdeck._render(root);
    assert.equal(root.querySelector('.cyb-pane').scrollTop, 0,
        'switching to a different tab starts that tab at the top');
});

test('Cyberdeck preserves scrollers nested inside a pane, not just the pane', (t) => {
    const harness = createHarness(t);
    const root = harness.document.createElement('div');
    root.className = 'cyb-root';
    root._cyb = { user: 'peer', tab: 'profile', privateTabs: false };
    root._cybRenderedTab = 'profile';
    const oldPane = harness.document.createElement('div');
    oldPane.className = 'cyb-pane';
    oldPane.scrollTop = 40;
    const oldInner = harness.document.createElement('div');
    oldInner.dataset.cybScroll = 'disc-patterns';
    oldInner.scrollTop = 150;
    oldPane.appendChild(oldInner);
    root.appendChild(oldPane);

    harness.cyberdeck._resolveUser = () => ({
        isSelf: false, key: 'peer', name: 'Peer',
        profile: null, presence: null, online: false
    });
    // The pattern gallery is a 268px box holding sixteen tiles; restoring only
    // the pane left it pinned to the top, so picking anything below the fold
    // threw the user back to the first group.
    harness.cyberdeck._renderProfilePane = (pane) => {
        const inner = harness.document.createElement('div');
        inner.dataset.cybScroll = 'disc-patterns';
        pane.appendChild(inner);
    };
    harness.cyberdeck._render(root);

    const pane = root.querySelector('.cyb-pane');
    assert.equal(pane.scrollTop, 40);
    assert.equal(pane.querySelector('[data-cyb-scroll]').scrollTop, 150,
        'a named nested scroller keeps its offset across the rebuild');

    // A scroller that disappears from the new markup must not throw, and an
    // unrelated one must not inherit someone else's offset.
    harness.cyberdeck._renderProfilePane = (paneEl) => {
        const other = harness.document.createElement('div');
        other.dataset.cybScroll = 'something-else';
        paneEl.appendChild(other);
    };
    harness.cyberdeck._render(root);
    assert.equal(root.querySelector('[data-cyb-scroll]').scrollTop, 0);
});

test('Cyberdeck safe mode requires an explicit confirm before entering', async (t) => {
    const harness = createHarness(t);
    const menus = [];
    const notifications = [];
    const baseGet = harness.grid.modules.get;
    harness.grid.modules.get = (id) => id === 'core.ui'
        ? {
            api: {
                showContextMenu: (x, y, items) => { menus.push({ x, y, items }); },
                showNotification: (text, duration) => { notifications.push({ text, duration }); }
            }
        }
        : baseGet(id);
    let safeModeCalls = 0;
    harness.grid.modules.enterSafeMode = async () => {
        safeModeCalls++;
        return { unloaded: [], disabledPersisted: [], reenabled: [], failures: [] };
    };
    harness.grid.modules.list = () => [
        { id: 'core.scene', state: 'active', manifest: { type: 'core' } },
        { id: 'ext.plugin', state: 'active', manifest: { type: 'user' } }
    ];
    harness.grid.modules.getInstalled = () => [{ id: 'ext.plugin', url: '/modules/plugin.js' }];

    const pane = renderModulesPane(harness);
    const safeBtn = pane.querySelector('.cyb-mod-safe');
    assert.equal(safeBtn.children[0].dataset.icon, 'shieldCheck');
    assert.equal(safeBtn.children.at(-1).textContent, 'Safe mode');

    safeBtn.onclick();
    assert.equal(safeModeCalls, 0, 'clicking the toolbar button only opens the confirm menu');
    assert.equal(menus.length, 1);
    assert.equal(menus[0].items.length, 1);
    assert.equal(menus[0].items[0].icon, 'grid:warning');
    assert.equal(menus[0].items[0].label,
        'Safe mode: disable all 1 external module, run core only');

    await menus[0].items[0].action();
    assert.equal(safeModeCalls, 1);
    assert.deepEqual(notifications.at(-1), {
        text: 'Safe mode: 0 unloaded, 0 skipped at next launch, 0 core re-enabled',
        duration: 5000
    });
});

test('Cyberdeck surfaces load-order violations as row badges and a pane warn bar', (t) => {
    const harness = createHarness(t);
    const message = 'ext.consumer loads before its dependency ext.provider';
    harness.grid.modules.list = () => [
        { id: 'ext.consumer', state: 'active', manifest: { type: 'user' } },
        { id: 'ext.provider', state: 'active', manifest: { type: 'user' } }
    ];
    harness.grid.modules.getInstalled = () => [
        { id: 'ext.consumer', url: '/modules/consumer.js' },
        { id: 'ext.provider', url: '/modules/provider.js' }
    ];
    harness.grid.modules.checkInstalledOrder = () => [
        { id: 'ext.consumer', kind: 'dependency', message }
    ];

    const pane = renderModulesPane(harness);

    const warnbar = pane.querySelector('.cyb-mod-warnbar');
    assert.ok(warnbar, 'the pane renders a warn bar');
    assert.equal(warnbar.textContent,
        '⚠ 1 load-order issue — Auto-sort fixes ordering problems');
    assert.equal(warnbar.title, message);

    const sortBtn = pane.querySelector('.cyb-mod-sort');
    assert.match(sortBtn.className, /\bcyb-btn-warn\b/,
        'a fixable violation highlights the Auto-sort button');

    const badge = moduleRowByName(pane, 'ext.consumer')
        .querySelectorAll('.cyb-mod-badge')
        .find((el) => el.textContent === '⚠ order');
    assert.ok(badge, 'the violating row carries an order badge');
    assert.match(badge.className, /\bcyb-mod-badge-warn\b/,
        'an ordering violation warns; only a missing dependency escalates to error');
    assert.equal(badge.title, message);
    assert.equal(moduleRowByName(pane, 'ext.provider')
        .querySelectorAll('.cyb-mod-badge')
        .filter((el) => el.textContent === '⚠ order').length, 0,
    'clean rows carry no order badge');
});

test('Cyberdeck module rows open the manual pages their module registered', (t) => {
    const harness = createHarness(t);
    const opened = [];
    const menus = [];
    const notifications = [];
    harness.cyberdeck._notify = (message) => notifications.push(message);
    const baseGet = harness.grid.modules.get;
    harness.grid.modules.get = (id) => {
        if (id !== 'core.ui') return baseGet(id);
        return {
            api: {
                listHelpPages: () => [
                    { id: 'ext.solo:manual', title: 'Solo', icon: '📘', owner: 'ext.solo', listed: true },
                    { id: 'ext.multi:manual', title: 'Multi', icon: '📗', owner: 'ext.multi', listed: true },
                    { id: 'ext.multi:tuning', title: 'Tuning', icon: '📗', owner: 'ext.multi', listed: true },
                    { id: 'ext.multi:internal', title: 'Internal', owner: 'ext.multi', listed: false },
                    { id: 'objects', title: 'World Objects', owner: 'core.ui', listed: true }
                ],
                openHelpPage: (pageId) => {
                    opened.push(pageId);
                    return pageId !== 'ext.multi:tuning';
                },
                showContextMenu: (x, y, items) => menus.push({ x, y, items })
            }
        };
    };
    harness.grid.modules.list = () => [
        { id: 'core.ui', state: 'active', manifest: { type: 'core' } },
        { id: 'ext.solo', state: 'active', manifest: { type: 'user' } },
        { id: 'ext.multi', state: 'active', manifest: { type: 'user' } },
        { id: 'ext.quiet', state: 'active', manifest: { type: 'user' } }
    ];

    const pane = renderModulesPane(harness);
    const manualItems = (id) => {
        moduleRowByName(pane, id).dispatch('contextmenu', { clientX: 1, clientY: 2 });
        return menus.at(-1).items.filter((item) => item.label?.startsWith('Help page:'));
    };
    assert.deepEqual(manualItems('ext.quiet'), []);
    assert.deepEqual(manualItems('core.ui'), [], 'the built-in manual is the whole Help window');
    const solo = manualItems('ext.solo');
    assert.equal(solo[0].label, 'Help page: Solo');
    solo[0].action();
    assert.deepEqual(opened, ['ext.solo:manual']);
    const multi = manualItems('ext.multi');
    assert.deepEqual(multi.map((item) => item.label), ['Help page: Multi', 'Help page: Tuning']);
    multi[1].action();
    assert.deepEqual(opened, ['ext.solo:manual', 'ext.multi:tuning']);
    assert.ok(notifications.some((text) => /“Tuning” is no longer registered/.test(text)));

    moduleRowByName(pane, 'ext.solo')
        .dispatch('contextmenu', { clientX: 9, clientY: 10 });
    assert.ok(menus.at(-1).items.some((item) => item.label === 'Help page: Solo'),
        'right-click identifies a module manual destination as a Help page');
});

test('Cyberdeck Walk Mode uses the live scene API and synchronizes every open copy', (t) => {
    const harness = createHarness(t);
    const info = {
        isSelf: true,
        key: 'local-user',
        name: 'Local User',
        profile: {
            publicKey: 'local-user',
            name: 'Local User',
            color: '#6366f1'
        }
    };
    const panes = [harness.document.createElement('div'), harness.document.createElement('div')];
    for (const pane of panes) {
        harness.document.body.appendChild(pane);
        harness.cyberdeck._renderAvatarPane(pane, info);
    }

    const buttons = panes.map((pane) => pane.querySelector('.cyb-walk-mode-btn'));
    assert.ok(buttons.every(Boolean));
    for (const button of buttons) {
        assert.equal(button.type, 'button');
        assert.equal(button.getAttribute('aria-pressed'), 'false');
        assert.equal(button.children[0].dataset.icon, 'move');
        assert.match(button.children.at(-1).textContent, /Walk Mode: Off/);
        assert.equal(button.disabled, false);
    }

    const hint = panes[0].querySelectorAll('.cyb-hint')
        .find((node) => /Walk Mode adds gravity/i.test(node.textContent));
    assert.ok(panes[0].querySelectorAll('.cyb-label')
        .some((label) => label.textContent === 'Camera & movement'));
    assert.match(hint.textContent, /Walk Mode adds gravity/i);
    assert.match(hint.textContent, /Jump\/Fly Up key once to jump/i);
    assert.match(hint.textContent, /double-press.*Walk and Fly.*Space by default/i);

    let stopped = 0;
    let prevented = 0;
    buttons[0].dispatch('keydown', {
        code: 'Space',
        key: ' ',
        stopPropagation: () => { stopped++; },
        preventDefault: () => { prevented++; }
    });
    buttons[0].dispatch('keyup', {
        code: 'Space',
        key: ' ',
        stopPropagation: () => { stopped++; },
        preventDefault: () => { prevented++; }
    });
    assert.equal(stopped, 1, 'keydown activation does not reach world Space handlers');
    assert.equal(prevented, 0, 'native keyboard click activation remains available');

    harness.replaceSceneApi();
    buttons[0].onclick();
    assert.deepEqual(harness.counts(), {
        originalToggleCalls: 0,
        replacementToggleCalls: 1
    }, 'the click resolves a hot-swapped core.scene API');
    for (const button of buttons) {
        assert.equal(button.getAttribute('aria-pressed'), 'true');
        assert.match(button.children.at(-1).textContent, /Walk Mode: On/);
        assert.match(button.className, /\bactive\b/);
    }

    harness.grid.modules.emit('camera:walk-mode-changed', { enabled: false });
    for (const button of buttons) {
        assert.equal(button.getAttribute('aria-pressed'), 'false');
        assert.match(button.children.at(-1).textContent, /Walk Mode: Off/);
        assert.doesNotMatch(button.className, /\bactive\b/);
    }
});

test('Cyberdeck exposes Flatland beside the spatial camera choices', (t) => {
    const harness = createHarness(t);
    const pane = harness.document.createElement('div');
    harness.document.body.appendChild(pane);
    harness.cyberdeck._renderAvatarPane(pane, {
        isSelf: true,
        key: 'local-user',
        name: 'Local User',
        profile: {
            publicKey: 'local-user',
            name: 'Local User',
            color: '#6366f1'
        }
    });

    const cameraChoiceRow = pane.querySelectorAll('.cyb-cam-buttons')[0];
    const buttons = cameraChoiceRow.querySelectorAll('.cyb-cam-btn');
    assert.equal(buttons.length, 3);
    const labels = buttons.map((button) => button.children.at(-1)?.textContent);
    assert.deepEqual(labels, ['First Person', 'Third Person', 'Flatland']);
    const flatland = buttons[2];
    assert.equal(flatland.disabled, false);
    assert.ok(pane.querySelectorAll('.cyb-hint').some((node) =>
        /Flatland is a north-up orthographic canvas/.test(node.textContent)));
    flatland.click();
    assert.deepEqual(harness.getCameraSelectionCalls(), ['flatland']);
});

test('Cyberdeck exposes live XYZ third-person position and rotation offsets', (t) => {
    const harness = createHarness(t);
    const info = {
        isSelf: true,
        key: 'local-user',
        name: 'Local User',
        profile: {
            publicKey: 'local-user',
            name: 'Local User',
            color: '#6366f1'
        }
    };
    const pane = harness.document.createElement('div');
    harness.document.body.appendChild(pane);
    harness.cyberdeck._renderAvatarPane(pane, info);

    const inputs = pane.querySelectorAll('.cyb-third-person-offset-input');
    assert.equal(inputs.length, 6);
    const positionX = inputs.find((input) =>
        input.dataset.offsetGroup === 'position' && input.dataset.offsetAxis === 'x');
    const positionZ = inputs.find((input) =>
        input.dataset.offsetGroup === 'position' && input.dataset.offsetAxis === 'z');
    const rotationX = inputs.find((input) =>
        input.dataset.offsetGroup === 'rotation' && input.dataset.offsetAxis === 'x');
    const rotationY = inputs.find((input) =>
        input.dataset.offsetGroup === 'rotation' && input.dataset.offsetAxis === 'y');
    assert.equal(positionX.value, '0');
    assert.equal(positionZ.value, '4');
    assert.equal(rotationY.value, '0');
    assert.equal(positionZ.min, '0');
    assert.equal(positionX.getAttribute('aria-label'), 'Third person position X offset');
    assert.equal(rotationY.getAttribute('aria-label'), 'Third person rotation Y offset');
    const cameraHint = pane.querySelectorAll('.cyb-hint').find((element) =>
        element.textContent.includes('Position X and Y are measured'));
    assert.match(cameraHint?.textContent || '',
        /for VRMs, Y is relative to the saved orbit origin. Their reset value is 0/);

    positionX.value = '2.5';
    positionX.dispatch('input');
    positionX.dispatch('change');
    rotationY.value = '-15';
    rotationY.dispatch('change');
    rotationX.value = '18';
    rotationX.dispatch('input');
    rotationX.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(harness.getThirdPersonOffsetCalls().slice(0, 3), [
        {
            group: 'position',
            value: { x: 2.5, y: 1.7, z: 4 },
            options: { persist: false }
        },
        {
            group: 'position',
            value: { x: 2.5, y: 1.7, z: 4 },
            options: { persist: true }
        },
        {
            group: 'rotation',
            value: { x: 0, y: -15, z: 0 },
            options: { persist: true }
        }
    ]);
    assert.deepEqual(harness.getThirdPersonOffsetCalls().slice(3, 5), [
        {
            group: 'rotation',
            value: { x: 18, y: -15, z: 0 },
            options: { persist: false }
        },
        {
            group: 'rotation',
            value: { x: 18, y: -15, z: 0 },
            options: { persist: true }
        }
    ], 'Enter persists a previewed offset through the input blur boundary');

    harness.grid.modules.emit('camera:third-person-offsets-changed', {
        position: { x: 8, y: 9, z: 10 },
        rotation: { x: 11, y: 12, z: 13 }
    });
    assert.equal(positionX.value, '8');
    assert.equal(positionZ.value, '10');
    assert.equal(rotationY.value, '12');

    pane.querySelector('.cyb-third-person-offset-header').querySelector('button').onclick();
    assert.equal(harness.getThirdPersonOffsetCalls().at(-1).group, 'reset');
    assert.equal(positionZ.value, '4');
    assert.equal(rotationY.value, '0');
});

test('Cyberdeck avatar picker previews alpha live and persists only at gesture boundaries', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (fields) => commits.push(fields);
    const info = {
        isSelf: true,
        key: 'local-user',
        name: 'Local User',
        profile: {
            publicKey: 'local-user',
            name: 'Local User',
            color: '#33669980'
        }
    };
    const pane = harness.document.createElement('div');
    harness.document.body.appendChild(pane);
    harness.cyberdeck._renderAvatarPane(pane, info);

    const picker = pane.querySelector('.cyb-color-picker');
    const alpha = pane.querySelector('.cyb-color-alpha');
    const alphaNumber = pane.querySelector('.cyb-color-alpha-number');
    assert.equal(picker.value, '#336699');
    assert.equal(picker.getAttribute('aria-label'), 'Avatar identity glow color');
    assert.equal(alpha.value, '50');
    assert.equal(alphaNumber.value, '50');
    assert.equal(alpha.getAttribute('aria-label'), 'Avatar color alpha percent');
    assert.match(pane.querySelector('.cyb-avatar').innerHTML, /#33669980/);

    alpha.value = '25';
    alpha.dispatch('input');
    assert.equal(alphaNumber.value, '25');
    assert.deepEqual(commits, [], 'slider previews do not persist on every input tick');
    alpha.dispatch('change');
    assert.deepEqual(commits, [{ color: '#33669940' }]);

    picker.value = '#ff0000';
    picker.dispatch('input');
    assert.equal(commits.length, 1, 'native picker previews without persistence churn');
    picker.dispatch('change');
    assert.deepEqual(commits.at(-1), { color: '#ff000040' });

    alphaNumber.value = '200';
    alphaNumber.dispatch('change');
    assert.equal(alphaNumber.value, '100');
    assert.deepEqual(commits.at(-1), { color: '#ff0000' });
});

test('avatar disc controls compose shell, glow, marker, detail, and motion at commit boundaries', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (value) => commits.push(value);
    const pane = harness.document.createElement('div');
    harness.cyberdeck._renderAvatarPane(pane, {
        isSelf: true,
        name: 'Local User',
        profile: {
            name: 'Local User',
            publicKey: '04abc123',
            color: '#336699',
            avatarDisc: {
                style: 'data',
                body: '#112233',
                accent: '#00ffaa',
                marker: '#ff00ff',
                detail: 44,
                motion: 12
            }
        }
    });

    // The gallery offers every catalog pattern, so a new one is a data change.
    assert.deepEqual(
        pane.querySelectorAll('.cyb-disc-pattern').map((button) => button.dataset.discStyle),
        AVATAR_DISC_STYLES.map((style) => style.id)
    );
    assert.equal(pane.querySelector('.cyb-avatar').dataset.discStyle, 'data');
    const activePatterns = () => pane.querySelectorAll('.cyb-disc-pattern')
        .filter((button) => button.className.includes('active'))
        .map((button) => button.dataset.discStyle);
    assert.deepEqual(activePatterns(), ['data']);
    // Every tile draws its own pattern rather than a shared placeholder.
    const thumbs = pane.querySelectorAll('.cyb-disc-thumb').map((thumb) => thumb.innerHTML);
    assert.equal(thumbs.length, AVATAR_DISC_STYLES.length);
    assert.equal(new Set(thumbs).size, thumbs.length, 'no two tiles render the same shape');

    const orbit = pane.querySelectorAll('.cyb-disc-pattern')
        .find((button) => button.dataset.discStyle === 'orbit');
    orbit.onclick();
    assert.deepEqual(commits.at(-1), {
        avatarDisc: {
            style: 'orbit',
            body: '#112233',
            accent: '#00ffaa',
            marker: '#ff00ff',
            detail: 62,
            motion: 58,
            motionStyle: 'steady',
            reverse: false,
            bob: 100,
            markerAlpha: 100,
            effect: 'none',
            glow: 0,
            variant: 0
        }
    });
    assert.equal(pane.querySelector('.cyb-avatar').dataset.discStyle, 'orbit');
    assert.deepEqual(activePatterns(), ['orbit'],
        'the gallery follows the committed pattern');
    // A pattern pick rewrites detail and motion, so the sliders have to move.
    assert.equal(pane.querySelector('.cyb-disc-detail').querySelector('input').value, '62');
    assert.equal(pane.querySelector('.cyb-disc-motion').querySelector('input').value, '58');

    const body = pane.querySelector('.cyb-disc-body');
    assert.equal(body.value, '#112233');
    assert.equal(body.getAttribute('aria-label'), 'Avatar disc shell color');
    assert.equal(body.parentNode.querySelector('output').textContent, '#112233');
    body.value = '#445566';
    body.dispatch('input');
    assert.equal(body.parentNode.querySelector('output').textContent, '#445566');
    assert.equal(commits.length, 1, 'body drags only repaint the preview');
    body.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.body, '#445566');

    const accent = pane.querySelector('.cyb-disc-accent');
    assert.equal(accent.getAttribute('aria-label'), 'Avatar disc secondary glow color');
    accent.value = '#ff8800';
    accent.dispatch('input');
    assert.equal(commits.length, 2, 'accent drags only repaint the preview');
    accent.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.accent, '#ff8800');

    const marker = pane.querySelector('.cyb-disc-marker');
    assert.equal(marker.getAttribute('aria-label'), 'Avatar disc forward marker color');
    marker.value = '#abcdef';
    marker.dispatch('input');
    assert.equal(commits.length, 3, 'marker drags only repaint the preview');
    assert.match(pane.querySelector('.cyb-avatar').innerHTML, /#abcdef/);
    marker.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.marker, '#abcdef');

    const detail = pane.querySelector('.cyb-disc-detail').querySelector('input');
    detail.value = '91';
    detail.dispatch('input');
    assert.equal(commits.length, 4, 'detail drags only repaint the preview');
    detail.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.detail, 91);

    const motion = pane.querySelector('.cyb-disc-motion').querySelector('input');
    motion.value = '0';
    motion.dispatch('input');
    motion.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.motion, 0);

    assert.match(pane.querySelector('.cyb-disc-default-copy').textContent,
        /Default: Relay .* graphite shell #252936 .* secondary derived from Identity glow .* forward marker matches Identity glow/);
    const reset = pane.querySelector('.cyb-disc-reset');
    assert.equal(reset.children[0].dataset.icon, 'reset');
    assert.equal(reset.children.at(-1).textContent, 'Reset disc signature');
    assert.match(reset.title, /76% detail, and 34% motion/);

    // A reset rewrites fields nothing else touched, so the pickers must follow
    // it rather than keep displaying the values the user just replaced.
    reset.onclick();
    assert.deepEqual(commits.at(-1).avatarDisc, normalizeAvatarDisc(null, '#336699'));
    assert.equal(pane.querySelector('.cyb-disc-body').value, '#252936');
    assert.equal(pane.querySelector('.cyb-disc-marker').value, '#336699');
    assert.equal(pane.querySelector('.cyb-disc-detail').querySelector('input').value, '76');
});

test('avatar effects commit with their own intensity and gate the glow slider', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (value) => commits.push(value);
    const pane = harness.document.createElement('div');
    harness.cyberdeck._renderAvatarPane(pane, {
        isSelf: true,
        name: 'Local User',
        key: '04abc123',
        profile: { name: 'Local User', publicKey: '04abc123', color: '#336699' }
    });

    assert.deepEqual(
        pane.querySelectorAll('.cyb-disc-effect').map((chip) => chip.dataset.discEffect),
        AVATAR_DISC_EFFECTS.map((effect) => effect.id));
    const glow = pane.querySelector('.cyb-disc-glow').querySelector('input');
    assert.equal(glow.disabled, true, 'intensity is meaningless with no effect selected');

    const bloom = pane.querySelectorAll('.cyb-disc-effect')
        .find((chip) => chip.dataset.discEffect === 'bloom');
    bloom.onclick();
    assert.equal(commits.at(-1).avatarDisc.effect, 'bloom');
    assert.equal(commits.at(-1).avatarDisc.glow, 55, 'the effect brings its own default');
    assert.equal(glow.value, '55');
    assert.equal(glow.disabled, false);
    assert.equal(pane.querySelector('.cyb-avatar').dataset.discEffect, 'bloom');
    assert.deepEqual(
        pane.querySelectorAll('.cyb-disc-effect')
            .filter((chip) => chip.className.includes('active'))
            .map((chip) => chip.dataset.discEffect),
        ['bloom']);

    glow.value = '80';
    glow.dispatch('input');
    assert.equal(commits.length, 1, 'intensity drags only repaint the preview');
    glow.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.glow, 80);
});

test('a motion-only change keeps its phase instead of rebuilding the disc', async (t) => {
    const previousDocument = globalThis.document;
    globalThis.document = new FakeDocument();
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const avatar = new AvatarEntity('avatar-phase', 'core:avatar', {
        name: 'Phase', color: '#336699', publicKey: '04phase',
        avatarDisc: { style: 'relay', motion: 50, motionStyle: 'steady' }
    }, { modules: { get: () => null } });
    await avatar.onCreate();

    const spinners = () => {
        const found = [];
        avatar._discVisuals.traverse((child) => {
            if (child.userData?.avatarDiscRotation) found.push(child);
        });
        return found;
    };
    for (let i = 0; i < 90; i++) avatar.onUpdate(1 / 60);
    const before = spinners().map((g) => g.userData.avatarDiscAngle);
    const identity = spinners()[0];
    assert.ok(before[0] > 0, 'the disc actually accumulated some angle');

    // Changing manner or direction must not touch geometry — a rebuild would
    // drop the accumulated angles and snap every track back to its start.
    avatar.setAvatarDisc({ ...avatar.data.avatarDisc, motionStyle: 'tick' });
    assert.equal(spinners()[0], identity, 'the rotating groups were not rebuilt');
    assert.deepEqual(spinners().map((g) => g.userData.avatarDiscAngle), before);
    avatar.setAvatarDisc({ ...avatar.data.avatarDisc, reverse: true });
    assert.deepEqual(spinners().map((g) => g.userData.avatarDiscAngle), before);
    avatar.setAvatarDisc({ ...avatar.data.avatarDisc, bob: 0 });
    assert.deepEqual(spinners().map((g) => g.userData.avatarDiscAngle), before);

    // A colour change only retints, so it keeps the phase too.
    avatar.setAvatarDisc({ ...avatar.data.avatarDisc, accent: '#ff8800' });
    assert.equal(spinners()[0], identity);

    // A change that genuinely alters geometry does rebuild — and still carries
    // the phase across rather than restarting the animation.
    avatar.setAvatarDisc({ ...avatar.data.avatarDisc, effect: 'bloom', glow: 50 });
    assert.notEqual(spinners()[0], identity, 'effect geometry was rebuilt');
    assert.deepEqual(spinners().map((g) => g.userData.avatarDiscAngle), before,
        'and the rebuild carried the accumulated angles across');

    avatar.onDestroy();
});

test('an eccentric layer turns about its own centre, not the disc origin', async (t) => {
    const previousDocument = globalThis.document;
    globalThis.document = new FakeDocument();
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    // The offset group has to sit ABOVE the spin group. Nested the other way a
    // spinning eccentric layer orbits the disc centre in 3D while the SVG
    // preview — which pivots at the layer centre — shows it spinning in place.
    const avatar = new AvatarEntity('avatar-ecc', 'core:avatar', {
        name: 'Ecc', color: '#336699', publicKey: '04ecc'
    }, { modules: { get: () => null } });
    await avatar.onCreate();

    const offsetGroup = new THREE.Group();
    offsetGroup.position.set(0.05, 0, 0.02);
    const spinner = new THREE.Group();
    spinner.userData.avatarDiscRotation = 0.5;
    offsetGroup.add(spinner);
    avatar._discFaceVisuals.add(offsetGroup);

    let checked = 0;
    avatar._discVisuals.traverse((child) => {
        if (!child.userData?.avatarDiscRotation) return;
        checked++;
        const parent = child.parent;
        const offset = Math.abs(parent.position.x) + Math.abs(parent.position.z);
        if (offset > 0) {
            assert.equal(child.position.x, 0,
                'the spin group itself carries no offset');
            assert.equal(child.position.z, 0);
        }
    });
    assert.ok(checked > 0);
    avatar.onDestroy();
});

test('the preview paces drift and surge from the same rate function as the world', () => {
    for (const style of ['steady', 'sway', 'tick']) {
        assert.equal(sampleAvatarDiscMotionCurve(style), null,
            `${style} advances at a constant rate and needs no curve`);
    }
    for (const style of ['drift', 'surge']) {
        const curve = sampleAvatarDiscMotionCurve(style);
        assert.ok(curve, `${style} has a sampled curve`);
        assert.equal(curve.values.length, curve.keyTimes.length);
        assert.equal(curve.values[0], 0);
        assert.equal(curve.values.at(-1), 1, 'travel is normalized to one turn');
        // Monotonic: cumulative travel can never go backwards.
        for (let i = 1; i < curve.values.length; i++) {
            assert.ok(curve.values[i] >= curve.values[i - 1],
                `${style} travel never reverses`);
        }
        assert.ok(curve.meanRate > 0);
    }
    // Drift genuinely averages slower than steady, which is the mismatch the
    // hand-authored keyframes hid: the preview has to stretch to match.
    assert.ok(Math.abs(sampleAvatarDiscMotionCurve('drift').meanRate - 0.55) < 0.02,
        'drift averages the 0.55 multiplier the entity applies');
});

test('seeded identity opacities come off a ladder so materials stay shared', () => {
    const appearance = normalizeAvatarDisc({ style: 'signature', detail: 100 }, '#336699');
    for (let i = 0; i < 120; i++) {
        const layers = buildAvatarDiscLayers(appearance, { seed: `04ladder${i}` });
        const opacities = new Set();
        for (const layer of layers) {
            for (const mark of layer.marks || [{ opacity: layer.opacity }]) {
                opacities.add(mark.opacity);
            }
        }
        // Eight rungs per role, and a handful of authored literals the
        // archetypes still use directly.
        assert.ok(opacities.size <= 12,
            `an identity disc uses few distinct opacities (got ${opacities.size})`);
    }
});

const PRESENCE_TEST_KEY = '04' + 'abcd0123'.repeat(16);

function makePresenceSender(sent, statusRef = { value: 'connected' }) {
    const manager = new PresenceManager({
        modules: {
            get: (id) => id === 'core.network' ? {
                api: {
                    getConnectionStatus: () => statusRef.value,
                    broadcast: (message) => sent.push(structuredClone(message.payload))
                }
            } : null
        }
    });
    manager.localPresence = {
        publicKey: PRESENCE_TEST_KEY, userId: 'sender', name: 'Sender', color: '#aa2244',
        avatarDisc: normalizeAvatarDisc({ style: 'orbit' }, '#aa2244'),
        bio: 'hello', availability: 'online', status: 'online',
        activity: { context: 'plaza' },
        position: { x: 1.23456789, y: 0.3, z: 2 }, rotation: { y: 0.123456789 },
        gaze: { pitch: 0.98765432, target: null, entityId: null },
        speaking: false, audioLevel: 0.5555
    };
    manager._updateLocalPositionFromCamera = () => {};
    return manager;
}

test('presence sends appearance on change, not on every tick', () => {
    const sent = [];
    const manager = makePresenceSender(sent);

    // The first broadcast has to be complete — a peer cannot interpolate
    // someone it has never been introduced to.
    manager._broadcastPresence();
    assert.equal(sent[0].name, 'Sender');
    assert.ok(sent[0].avatarDisc, 'first broadcast carries appearance');
    assert.equal(sent[0].publicKey, PRESENCE_TEST_KEY,
        'and the full key, which is what introduces the short one');

    // Subsequent ticks carry motion only, identified by the short key alone.
    manager._broadcastPresence();
    const tick = sent[1];
    assert.equal(tick.name, undefined, 'a motion tick carries no appearance');
    assert.equal(tick.avatarDisc, undefined);
    assert.equal(tick.bio, undefined);
    assert.equal(tick.activity, undefined);
    assert.equal(tick.publicKey, undefined,
        'the 132-character key does not ride ten times a second');
    assert.equal(tick.userId, undefined);
    assert.equal(tick.timestamp, undefined, 'nothing reads a tick timestamp');
    assert.equal(tick.k, PRESENCE_TEST_KEY.slice(0, 18));

    // Coordinates are rounded on the wire — an unrounded double is ~19
    // characters of invisible precision — and unset gaze target/entityId are
    // omitted rather than serialized as nulls.
    assert.equal(tick.position.x, 1.235);
    assert.equal(tick.rotation.y, 0.1235);
    assert.equal(tick.gaze.pitch, 0.9877);
    assert.ok(!('target' in tick.gaze) && !('entityId' in tick.gaze));
    assert.equal(tick.speaking, false, 'speaking stays explicit — merge cannot clear it');
    assert.ok(!('audioLevel' in tick), 'audioLevel only matters while speaking');

    // An appearance edit puts the whole presence on the very next tick.
    sent.length = 0;
    manager._onProfileUpdated({ name: 'Renamed' });
    manager._broadcastPresence();
    assert.equal(sent[0].name, 'Renamed');

    // So does a peer arriving, who has never heard any of it.
    sent.length = 0;
    manager._appearanceDirty = true;
    manager._broadcastPresence();
    assert.equal(sent[0].name, 'Renamed');
});

test('an unmoving avatar sends no motion ticks at all', () => {
    const sent = [];
    const manager = makePresenceSender(sent);

    manager._broadcastPresence(); // introduction
    manager._broadcastPresence(); // first motion tick sets the signature
    assert.equal(sent.length, 2);

    // Ten seconds of standing still is a hundred identical payloads. Liveness
    // rides the appearance heartbeat, so none of them need to exist.
    for (let i = 0; i < 100; i++) manager._broadcastPresence();
    assert.equal(sent.length, 2, 'unchanged pose broadcasts nothing');

    // Any rendered change restarts the stream: pose...
    manager.localPresence.position = { x: 5, y: 0.3, z: 2 };
    manager._broadcastPresence();
    assert.equal(sent.length, 3);
    assert.equal(sent[2].position.x, 5);

    // ...sub-rounding camera jitter does not (the signature is the wire form)...
    manager.localPresence.position = { x: 5.0001, y: 0.3, z: 2 };
    manager._broadcastPresence();
    assert.equal(sent.length, 3, 'jitter below the rounding step stays suppressed');

    // ...speaking does, in both directions, carrying audioLevel only while on...
    manager.localPresence.speaking = true;
    manager.localPresence.audioLevel = 0.42;
    manager._broadcastPresence();
    assert.equal(sent.length, 4);
    assert.equal(sent[3].audioLevel, 0.42);
    manager.localPresence.speaking = false;
    manager._broadcastPresence();
    assert.equal(sent[4].speaking, false);

    // ...and a gaze target does, disappearing from the wire when dropped so
    // the receiver's wholesale gaze replace clears it.
    manager.localPresence.gaze.target = 'entity-9';
    manager._broadcastPresence();
    assert.equal(sent[5].gaze.target, 'entity-9');
    manager.localPresence.gaze.target = null;
    manager._broadcastPresence();
    assert.ok(!('target' in sent[6].gaze));
});

test('presence re-introduces itself after a reconnect and on a slow heartbeat', (t) => {
    const sent = [];
    const status = { value: 'connected' };
    const manager = makePresenceSender(sent, status);

    manager._broadcastPresence();
    manager._broadcastPresence();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].name, undefined);

    // A reconnect hands us a fresh set of listeners who know nothing about us,
    // and the room may have turned over while we were gone.
    sent.length = 0;
    status.value = 'disconnected';
    manager._broadcastPresence();
    assert.equal(sent.length, 0, 'nothing goes out while disconnected');
    status.value = 'connected';
    manager._broadcastPresence();
    assert.equal(sent[0].name, 'Sender', 'the first tick back is a full introduction');

    // And the heartbeat catches anyone who missed both the change and the join.
    sent.length = 0;
    manager._lastAppearanceAt = Date.now() - PresenceManager.APPEARANCE_HEARTBEAT_MS - 1;
    manager._broadcastPresence();
    assert.equal(sent[0].name, 'Sender');
    manager._broadcastPresence();
    assert.equal(sent.length, 1,
        'after the heartbeat the unchanged pose goes back to silence');
});

test('a motion tick merges onto stored appearance instead of replacing it', () => {
    const PEER_KEY = '04' + 'fe98'.repeat(32);
    const manager = new PresenceManager({
        modules: {
            get: (id) => id === 'core.users'
                ? { api: { getCurrentUser: () => ({ publicKey: '04me' }), rememberPeer: () => {} } }
                : null
        }
    });
    manager._spawnAvatar = () => {};
    manager._updateAvatar = () => {};

    // A motion tick for a prefix we have never been introduced to says
    // nothing we can use — no name, no disc, no idea who it is. It must be
    // dropped, not turned into a ghost record keyed by a prefix.
    manager._handlePresenceUpdate({
        k: PEER_KEY.slice(0, 18),
        position: { x: 1, y: 0.3, z: 0 }
    }, 'peer-1');
    assert.equal(manager.remotePresences.size, 0,
        'an unintroduced motion tick is dropped');

    manager._handlePresenceUpdate({
        publicKey: PEER_KEY, userId: 'peer', name: 'Peer', color: '#336699',
        avatarDisc: { style: 'signature', markerAlpha: 40 },
        avatarNameLabel: { placement: 'below', distance: 0.35 },
        bio: 'about me', activity: { context: 'plaza' },
        position: { x: 0, y: 0.3, z: 0 }
    }, 'peer-1');

    // Nine ticks in ten carry motion only, keyed by the short prefix.
    // Replacing rather than merging would blank the peer's name, colour, disc
    // and activity — and activity is what decides whether they are visible
    // and whether they may re-seed bytes.
    for (let i = 1; i <= 20; i++) {
        manager._handlePresenceUpdate({
            k: PEER_KEY.slice(0, 18),
            position: { x: i, y: 0.3, z: 0 }, rotation: { y: 0.1 },
            speaking: false
        }, 'peer-1');
    }

    const stored = manager.remotePresences.get(PEER_KEY);
    assert.ok(stored, 'motion ticks resolve to the full key, never the prefix');
    assert.equal(stored.k, undefined, 'the wire key does not leak into the record');
    assert.equal(stored.name, 'Peer');
    assert.equal(stored.color, '#336699');
    assert.equal(stored.avatarDisc.style, 'signature');
    assert.equal(stored.avatarDisc.markerAlpha, 40);
    assert.deepEqual(stored.avatarNameLabel, { placement: 'below', distance: 0.35 });
    assert.equal(stored.bio, 'about me');
    assert.deepEqual(stored.activity, { context: 'plaza' });
    assert.equal(stored.position.x, 20, 'while motion still advances');

    // And a later appearance broadcast still overrides what it carries.
    manager._handlePresenceUpdate({
        publicKey: PEER_KEY, userId: 'peer', name: 'Renamed', color: '#ff8800',
        avatarDisc: { style: 'relay' }, bio: '', activity: { context: 'personal' },
        position: { x: 21, y: 0.3, z: 0 }
    }, 'peer-1');
    const updated = manager.remotePresences.get(PEER_KEY);
    assert.equal(updated.name, 'Renamed');
    assert.equal(updated.avatarDisc.style, 'relay');
    assert.equal(updated.bio, '', 'including clearing a field back to empty');

    // A silent tick omits audioLevel, so the merge alone would carry the last
    // spoken level forever — and the party HUD meters that level without
    // consulting `speaking`. The boundary enforces: not speaking IS level 0.
    manager._handlePresenceUpdate({
        k: PEER_KEY.slice(0, 18),
        position: { x: 20, y: 0.3, z: 0 },
        speaking: true, audioLevel: 0.8
    }, 'peer-1');
    assert.equal(manager.remotePresences.get(PEER_KEY).audioLevel, 0.8);
    manager._handlePresenceUpdate({
        k: PEER_KEY.slice(0, 18),
        position: { x: 20, y: 0.3, z: 0 },
        speaking: false
    }, 'peer-1');
    assert.equal(manager.remotePresences.get(PEER_KEY).speaking, false);
    assert.equal(manager.remotePresences.get(PEER_KEY).audioLevel, 0,
        'a peer that stopped speaking does not hold a frozen voice meter');

    // Departure forgets the introduction: a returning peer re-introduces
    // itself (reconnect marks its appearance dirty), and a map that only
    // grows would hold a room's worth of departed identities.
    manager._removeRemotePresence(PEER_KEY);
    manager._handlePresenceUpdate({
        k: PEER_KEY.slice(0, 18),
        position: { x: 99, y: 0.3, z: 0 }
    }, 'peer-1');
    assert.equal(manager.remotePresences.size, 0,
        'after peer-left, its prefix no longer resolves');
});

test('motion styles map an accumulated angle onto a displayed rotation', () => {
    // Both renderers read these two functions, so a style cannot come to mean
    // two different things in the world and in the preview.
    for (const style of ['steady', 'drift', 'surge']) {
        assert.equal(applyAvatarDiscMotionStyle(style, 1.234), 1.234,
            `${style} shapes the rate, not the position`);
    }
    assert.equal(applyAvatarDiscMotionStyle('sway', 0), 0);
    assert.ok(applyAvatarDiscMotionStyle('sway', Math.PI / 2) > 0);
    assert.ok(applyAvatarDiscMotionStyle('sway', Math.PI * 1.5) < 0,
        'sway comes back the other way rather than running on');

    // Tick is a staircase: it must never move backwards, and it must actually
    // hold still between steps.
    const step = applyAvatarDiscMotionStyle('tick', 0.9);
    assert.equal(applyAvatarDiscMotionStyle('tick', 0.95), step, 'tick holds');
    let previous = -Infinity;
    for (let angle = 0; angle < Math.PI * 4; angle += 0.05) {
        const value = applyAvatarDiscMotionStyle('tick', angle);
        assert.ok(value >= previous, 'tick never runs backwards');
        previous = value;
    }
    // ...and the staircase is symmetric, so a reversed disc holds at zero for
    // the same first step a forward one does instead of jumping immediately.
    assert.equal(applyAvatarDiscMotionStyle('tick', -0.05), 0,
        'a reversed tick holds at zero for its first step too');
    for (const angle of [0.9, 1.6, 3.4]) {
        assert.equal(applyAvatarDiscMotionStyle('tick', -angle),
            -applyAvatarDiscMotionStyle('tick', angle));
    }
    previous = Infinity;
    for (let angle = 0; angle > -Math.PI * 4; angle -= 0.05) {
        const value = applyAvatarDiscMotionStyle('tick', angle);
        assert.ok(value <= previous, 'a reversed tick never runs forwards');
        previous = value;
    }

    // Rates stay positive, or a layer would reverse without being asked.
    for (const style of ['steady', 'sway', 'tick', 'drift', 'surge']) {
        for (let phase = 0; phase < 40; phase += 0.13) {
            assert.ok(avatarDiscMotionRate(style, phase) >= 0,
                `${style} never drives a layer backwards`);
        }
    }
});

test('animation controls set the manner of motion and gate on the speed', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (value) => commits.push(value);
    const pane = harness.document.createElement('div');
    harness.cyberdeck._renderAvatarPane(pane, {
        isSelf: true,
        name: 'Local User',
        key: '04abc123',
        profile: {
            name: 'Local User', publicKey: '04abc123', color: '#336699',
            avatarDisc: { style: 'relay', motion: 40 }
        }
    });

    assert.deepEqual(
        pane.querySelectorAll('.cyb-disc-motion-style').map((chip) => chip.dataset.motionStyle),
        AVATAR_DISC_MOTION_STYLES.map((entry) => entry.id));
    const activeStyles = () => pane.querySelectorAll('.cyb-disc-motion-style')
        .filter((chip) => chip.className.includes('active'))
        .map((chip) => chip.dataset.motionStyle);
    assert.deepEqual(activeStyles(), ['steady']);

    const tick = pane.querySelectorAll('.cyb-disc-motion-style')
        .find((chip) => chip.dataset.motionStyle === 'tick');
    tick.onclick();
    assert.equal(commits.at(-1).avatarDisc.motionStyle, 'tick');
    assert.deepEqual(activeStyles(), ['tick']);

    // Direction is a single flip that reads back in the button's own label.
    const reverse = pane.querySelector('.cyb-disc-reverse');
    assert.equal(reverse.textContent, '↻ Forward');
    reverse.onclick();
    assert.equal(commits.at(-1).avatarDisc.reverse, true);
    assert.equal(reverse.textContent, '↺ Reversed');
    reverse.onclick();
    assert.equal(commits.at(-1).avatarDisc.reverse, false);

    const bob = pane.querySelector('.cyb-disc-bob').querySelector('input');
    assert.equal(bob.value, '100');
    bob.value = '0';
    bob.dispatch('input');
    const beforeCommit = commits.length;
    bob.dispatch('change');
    assert.equal(commits.length, beforeCommit + 1, 'hover drags only repaint');
    assert.equal(commits.at(-1).avatarDisc.bob, 0);

    // A frozen disc has no manner of motion to choose, so the controls that
    // only shape rotation switch off with it.
    const motion = pane.querySelector('.cyb-disc-motion').querySelector('input');
    motion.value = '0';
    motion.dispatch('input');
    motion.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.motion, 0);
    assert.ok(pane.querySelectorAll('.cyb-disc-motion-style').every((chip) => chip.disabled),
        'motion styles are disabled while the disc is frozen');
    assert.equal(pane.querySelector('.cyb-disc-reverse').disabled, true);
});

test('saved discs round-trip through profile-local storage', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (value) => commits.push(value);
    const store = new Map();
    harness.cyberdeck.grid.storage = {
        get: (key, fallback) => store.has(key) ? store.get(key) : fallback,
        set: (key, value) => store.set(key, value),
        remove: (key) => store.delete(key)
    };

    const render = () => {
        const pane = harness.document.createElement('div');
        harness.cyberdeck._renderAvatarPane(pane, {
            isSelf: true, name: 'Local User', key: '04abc123',
            profile: {
                name: 'Local User', publicKey: '04abc123', color: '#336699',
                avatarDisc: { style: 'orbit', effect: 'scan', glow: 70, variant: 3 }
            }
        });
        return pane;
    };

    let pane = render();
    assert.ok(pane.querySelector('.cyb-disc-presets-empty'), 'starts with nothing saved');

    pane.querySelector('.cyb-disc-preset-name').value = '  Night Watch  ';
    pane.querySelector('.cyb-disc-preset-add').onclick();
    assert.equal(pane.querySelector('.cyb-disc-preset-name').value, '',
        'the name field clears after a save');

    const saved = store.get('discPresets');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, 'Night Watch', 'the name is trimmed');
    assert.equal(saved[0].disc.style, 'orbit');
    assert.equal(saved[0].disc.variant, 3, 'a saved Signature keeps its variant');

    // A blank name is not a save.
    pane.querySelector('.cyb-disc-preset-name').value = '   ';
    pane.querySelector('.cyb-disc-preset-add').onclick();
    assert.equal(store.get('discPresets').length, 1);

    // Applying publishes the whole configuration in one commit.
    pane = render();
    assert.equal(pane.querySelectorAll('.cyb-disc-preset').length, 1);
    pane.querySelector('.cyb-disc-preset-apply').onclick();
    assert.equal(commits.at(-1).avatarDisc.style, 'orbit');
    assert.equal(commits.at(-1).avatarDisc.effect, 'scan');
    assert.equal(commits.at(-1).avatarDisc.variant, 3);

    // Saving the same name replaces rather than duplicating.
    pane = render();
    pane.querySelector('.cyb-disc-preset-name').value = 'night watch';
    pane.querySelector('.cyb-disc-preset-add').onclick();
    assert.equal(store.get('discPresets').length, 1, 'a repeat name overwrites');

    pane.querySelector('.cyb-disc-preset-remove').onclick();
    assert.equal(store.has('discPresets'), false,
        'the last preset removed clears the key rather than leaving an empty list');
    assert.ok(pane.querySelector('.cyb-disc-presets-empty'));
});

test('a preset saved before a schema field existed comes back complete', (t) => {
    const harness = createHarness(t);
    const store = new Map([['discPresets', [
        { name: 'Legacy', disc: { style: 'data', detail: 44, motion: 12 } },
        { name: 'Broken' },
        { disc: { style: 'relay' } }
    ]]]);
    harness.cyberdeck.grid.storage = {
        get: (key, fallback) => store.has(key) ? store.get(key) : fallback,
        set: (key, value) => store.set(key, value),
        remove: (key) => store.delete(key)
    };

    const presets = harness.cyberdeck._discPresets();
    assert.equal(presets.length, 1, 'malformed entries are dropped rather than thrown');
    assert.equal(presets[0].name, 'Legacy');
    // Storage is durable, so a preset written before effects or animation
    // existed has to normalize forward instead of applying an incomplete disc.
    assert.equal(presets[0].disc.effect, 'none');
    assert.equal(presets[0].disc.motionStyle, 'steady');
    assert.equal(presets[0].disc.markerAlpha, 100);
    assert.equal(presets[0].disc.detail, 44, 'while keeping what it did record');
});

test('the signature variant control only appears for the identity pattern', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (value) => commits.push(value);
    const pane = harness.document.createElement('div');
    harness.cyberdeck._renderAvatarPane(pane, {
        isSelf: true,
        name: 'Local User',
        key: '04abc123',
        profile: { name: 'Local User', publicKey: '04abc123', color: '#336699' }
    });

    const variantRow = pane.querySelector('.cyb-disc-signature').parentNode;
    assert.equal(variantRow.hidden, true, 'an authored pattern has no variant to reroll');

    pane.querySelectorAll('.cyb-disc-pattern')
        .find((button) => button.dataset.discStyle === 'signature').onclick();
    assert.equal(variantRow.hidden, false);
    // The readout names the structure the key landed on, so a reroll reports
    // what it produced instead of silently redrawing.
    assert.equal(pane.querySelector('.cyb-disc-variant').textContent,
        `Variant 0 · ${avatarDiscSignatureArchetypeLabel(
            avatarDiscSignatureArchetype('04abc123', 0))}`);
    assert.equal(pane.querySelector('.cyb-disc-variant-reset').disabled, true);

    const before = pane.querySelector('.cyb-avatar').innerHTML;
    pane.querySelector('.cyb-disc-reroll').onclick();
    assert.equal(commits.at(-1).avatarDisc.variant, 1);
    assert.match(pane.querySelector('.cyb-disc-variant').textContent, /^Variant 1 · \w+$/);
    assert.notEqual(pane.querySelector('.cyb-avatar').innerHTML, before,
        'a reroll actually redraws the disc');

    pane.querySelector('.cyb-disc-variant-reset').onclick();
    assert.equal(commits.at(-1).avatarDisc.variant, 0);
    assert.equal(pane.querySelector('.cyb-avatar').innerHTML, before,
        'returning to variant 0 restores the arrangement the key produces alone');
});

test('the Cyberdeck disc stage uses the builder renderer and releases hidden or stale previews', async (t) => {
    const harness = createHarness(t);
    const stages = [];
    harness.cyberdeck._commit = () => {};
    harness.cyberdeck._createAvatarDiscStage = host => {
        let ready;
        const stage = {
            host, colors: [], discs: [], disposed: false,
            start(profile) { this.profile = profile; return new Promise(resolve => { ready = resolve; }); },
            setColor(color) { this.colors.push(color); },
            setDisc(disc) { this.discs.push(disc); },
            setLabelVisible(value) { this.labelVisible = value; },
            setFloorVisible(value) { this.floorVisible = value; },
            dispose() { this.disposed = true; },
            finish(started = true) { ready(started); }
        };
        stages.push(stage);
        return stage;
    };
    const root = harness.document.createElement('div');
    root.className = 'cyb-root';
    root._cyb = { avatarTab: 'general' };
    const pane = harness.document.createElement('div');
    root.appendChild(pane);
    const disc = normalizeAvatarDisc({ design: DISC_DESIGN_TEMPLATES[0].design }, '#33669980');
    harness.cyberdeck._renderAvatarPane(pane, {
        isSelf: true, name: 'Local User', key: '04abc123',
        profile: { publicKey: '04abc123', color: '#33669980', avatarDisc: disc }
    });
    const tabs = pane.querySelectorAll('.cyb-subtab');
    const fallback = pane.querySelector('.cyb-avatar');
    assert.equal(stages.length, 0, 'General does not allocate a renderer');
    tabs[1].dispatch('click');
    assert.equal(stages.length, 1);
    assert.equal(stages[0].profile.publicKey, '04abc123');
    assert.equal(stages[0].profile.color, '#33669980');
    assert.deepEqual(stages[0].profile.disc, disc, 'the full authored design reaches the real renderer');
    stages[0].finish();
    await flush();
    assert.equal(fallback.hidden, true);
    assert.equal(stages[0].labelVisible, false, 'the deck already labels the preview');
    assert.equal(stages[0].floorVisible, false);
    const accent = pane.querySelector('.cyb-disc-accent');
    accent.value = '#ff8800'; accent.dispatch('change');
    assert.equal(stages[0].discs.at(-1).accent, '#ff8800');
    assert.equal(stages[0].colors.at(-1), '#33669980');
    tabs[0].dispatch('click');
    assert.equal(stages[0].disposed, true, 'leaving the disc tab releases its WebGL context');
    tabs[1].dispatch('click');
    stages[1].finish(false);
    await flush();
    assert.equal(stages[1].disposed, true, 'a failed WebGL startup releases its resources');
    assert.equal(fallback.hidden, false);
    tabs[0].dispatch('click');
    tabs[1].dispatch('click');
    pane._disposeAvatarView();
    stages[2].finish();
    await flush();
    assert.equal(stages[2].disposed, true, 'closing during startup releases the pending renderer');
    assert.equal(fallback.hidden, false, 'a stale startup cannot hide the fallback');
});

test('a custom design keeps the classic tab honest and one click from the builder', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (value) => commits.push(value);
    const store = new Map();
    harness.cyberdeck.grid.storage = {
        get: (key, fallback) => store.has(key) ? store.get(key) : fallback,
        set: (key, value) => store.set(key, value),
        remove: (key) => store.delete(key)
    };
    let opened = 0;
    const lookup = harness.grid.modules.get;
    harness.grid.modules.get = function get(id) {
        return id === 'core.ui'
            ? { api: { openDiscBuilder: () => { opened++; } } }
            : lookup.call(this, id);
    };

    const custom = normalizeAvatarDisc({
        style: 'orbit', body: '#112233', design: DISC_DESIGN_TEMPLATES[0].design
    }, '#336699');
    const pane = harness.document.createElement('div');
    harness.cyberdeck._renderAvatarPane(pane, {
        isSelf: true, name: 'Local User', key: '04abc123',
        profile: { name: 'Local User', publicKey: '04abc123', color: '#336699', avatarDisc: custom }
    });

    assert.equal(pane.querySelector('.cyb-avatar').dataset.discFormat, 'composed');
    assert.match(pane.querySelector('.cyb-avatar-stage-meta').textContent,
        /^Custom design · \d+ layers$/);
    pane.querySelector('.cyb-disc-open-builder').onclick();
    assert.equal(opened, 1, 'the builder is one click away');
    assert.equal(pane.querySelector('.cyb-disc-builder-copy'), null, 'builder guidance lives in Help');
    const legacy = pane.querySelector('.cyb-disc-legacy');
    assert.equal(legacy.querySelector('summary').textContent, 'Legacy disc settings');
    for (const selector of ['.cyb-disc-patterns', '.cyb-disc-effect', '.cyb-disc-accent',
        '.cyb-disc-presets', '.cyb-disc-variant-reset', '.cyb-disc-reset', '.cyb-color-alpha']) {
        let parent = pane.querySelector(selector);
        while (parent && parent !== legacy) parent = parent.parentNode;
        assert.equal(parent, legacy, `${selector} belongs inside the legacy disclosure`);
    }

    // No classic pattern is "the current one" while a design is worn: its
    // style is only what an older build falls back to.
    assert.deepEqual(pane.querySelectorAll('.cyb-disc-pattern')
        .filter((button) => button.className.includes('active')), []);
    // The gallery still shows sixteen different patterns. Spreading the
    // current disc into each tile would have drawn the design sixteen times.
    const thumbs = new Set(pane.querySelectorAll('.cyb-disc-thumb').map((thumb) => thumb.innerHTML));
    assert.equal(thumbs.size, AVATAR_DISC_STYLES.length);
    // Controls that only shape a classic pattern say so instead of pretending.
    assert.ok(pane.querySelectorAll('.cyb-disc-effect').every((chip) => chip.disabled));
    assert.equal(pane.querySelector('.cyb-disc-glow').querySelector('input').disabled, true);
    assert.equal(pane.querySelector('.cyb-disc-detail').querySelector('input').disabled, true);
    assert.equal(pane.querySelector('.cyb-disc-signature').parentNode.hidden, true);
    assert.equal(pane.querySelector('.cyb-disc-classic-note').hidden, false);

    // Colours and motion are shared, and editing them keeps the design.
    const accent = pane.querySelector('.cyb-disc-accent');
    accent.value = '#ff8800';
    accent.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.accent, '#ff8800');
    assert.deepEqual(commits.at(-1).avatarDisc.design, custom.design);
    assert.equal(store.has('discPresets'), false, 'nothing is stashed by an edit that keeps it');

    // Picking a classic pattern replaces the design — into the library.
    pane.querySelectorAll('.cyb-disc-pattern')
        .find((button) => button.dataset.discStyle === 'halo').onclick();
    const classic = commits.at(-1).avatarDisc;
    assert.equal(isComposedAvatarDisc(classic), false);
    assert.equal(Object.keys(classic).length, 13, 'a classic disc is its scalars and nothing else');
    assert.equal(classic.style, 'halo');
    assert.equal(classic.accent, '#ff8800', 'the colours came along');
    const [stash] = store.get('discPresets');
    assert.equal(stash.name, CyberdeckWindow.CUSTOM_DISC_STASH);
    assert.deepEqual(stash.disc.design, custom.design, 'the design is kept, not lost');
    assert.equal(pane.querySelector('.cyb-avatar').dataset.discFormat, 'classic');
    assert.equal(pane.querySelector('.cyb-disc-classic-note').hidden, true);
    assert.ok(pane.querySelectorAll('.cyb-disc-effect').every((chip) => !chip.disabled));
    assert.equal(pane.querySelector('.cyb-disc-detail').querySelector('input').disabled, false);

    // The stash is an ordinary saved disc: one click wears the design again.
    pane.querySelector('.cyb-disc-preset-apply').onclick();
    assert.deepEqual(commits.at(-1).avatarDisc.design, custom.design);
    // ...and a reset stashes too, replacing the previous stash by name.
    pane.querySelector('.cyb-disc-reset').onclick();
    assert.equal(isComposedAvatarDisc(commits.at(-1).avatarDisc), false);
    assert.equal(store.get('discPresets').length, 1);
});

test('no Cyberdeck control replaces a custom design it could not keep', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (value) => commits.push(value);
    const notices = [];
    harness.cyberdeck._notify = (text) => notices.push(text);
    const store = new Map();
    let failing = false;
    harness.cyberdeck.grid.storage = {
        get: (key, fallback) => store.has(key) ? store.get(key) : fallback,
        set: (key, value) => {
            if (failing) throw new Error('quota exceeded');
            store.set(key, value);
        },
        remove: (key) => store.delete(key)
    };
    const classicPreset = normalizeAvatarDisc({ style: 'halo' }, '#336699');
    const otherDesign = normalizeAvatarDisc({ design: DISC_DESIGN_TEMPLATES[1].design }, '#336699');
    harness.cyberdeck._saveDiscPreset('Plain', classicPreset);
    harness.cyberdeck._saveDiscPreset('Other', otherDesign);
    const custom = normalizeAvatarDisc({ design: DISC_DESIGN_TEMPLATES[0].design }, '#336699');
    const render = () => {
        const pane = harness.document.createElement('div');
        harness.cyberdeck._renderAvatarPane(pane, {
            isSelf: true, name: 'Local User', key: '04abc123',
            profile: { name: 'Local User', publicKey: '04abc123', color: '#336699', avatarDisc: custom }
        });
        return pane;
    };
    const preset = (pane, name) => pane.querySelectorAll('.cyb-disc-preset-apply')
        .find((button) => button.title.includes(name));
    const stashed = () => store.get('discPresets')
        .find((entry) => entry.name === CyberdeckWindow.CUSTOM_DISC_STASH);

    // The write fails: every path that would drop the design refuses, says
    // so, and leaves the worn disc alone.
    failing = true;
    let pane = render();
    preset(pane, 'Plain').onclick();
    preset(pane, 'Other').onclick();
    pane.querySelectorAll('.cyb-disc-pattern')
        .find((button) => button.dataset.discStyle === 'halo').onclick();
    pane.querySelector('.cyb-disc-reset').onclick();
    assert.deepEqual(commits, [], 'nothing was replaced');
    assert.equal(notices.length, 4);
    assert.match(notices[0], /not\s+replaced/);
    assert.equal(pane.querySelector('.cyb-avatar').dataset.discFormat, 'composed');
    // No storage at all is the same failure, not a silent success.
    harness.cyberdeck.grid.storage = null;
    assert.equal(harness.cyberdeck._stashCustomDisc(custom), false);
    assert.equal(harness.cyberdeck._preserveCustomDisc(custom), false);
    harness.cyberdeck.grid.storage = {
        get: (key, fallback) => store.has(key) ? store.get(key) : fallback,
        set: (key, value) => store.set(key, value),
        remove: (key) => store.delete(key)
    };

    // Applying a saved disc stashes an unsaved design first, whether the
    // saved disc is classic or another design.
    failing = false;
    pane = render();
    preset(pane, 'Other').onclick();
    assert.deepEqual(commits.at(-1).avatarDisc.design, otherDesign.design);
    assert.deepEqual(stashed().disc.design, custom.design);

    // A design the library already holds is not stashed again: re-applying
    // "Other" over itself, or over a disc saved under its own name, writes
    // nothing — and so cannot fail.
    failing = true;
    notices.length = 0;
    const before = commits.length;
    preset(pane, 'Plain').onclick();
    assert.equal(commits.length, before + 1, 'the worn design is in the library as "Other"');
    assert.deepEqual(notices, []);
});

test('a classic disc is never stashed and never marked composed', (t) => {
    const harness = createHarness(t);
    const store = new Map();
    harness.cyberdeck.grid.storage = {
        get: (key, fallback) => store.has(key) ? store.get(key) : fallback,
        set: (key, value) => store.set(key, value),
        remove: (key) => store.delete(key)
    };
    harness.cyberdeck._commit = () => {};
    const pane = harness.document.createElement('div');
    harness.cyberdeck._renderAvatarPane(pane, {
        isSelf: true, name: 'Local User', key: '04abc123',
        profile: { name: 'Local User', publicKey: '04abc123', color: '#336699' }
    });
    assert.equal(pane.querySelector('.cyb-avatar').dataset.discFormat, 'classic');
    assert.equal(pane.querySelector('.cyb-disc-builder-copy'), null, 'builder guidance lives in Help');
    assert.equal(pane.querySelector('.cyb-disc-classic-note').hidden, true);
    pane.querySelectorAll('.cyb-disc-pattern')
        .find((button) => button.dataset.discStyle === 'orbit').onclick();
    pane.querySelector('.cyb-disc-reset').onclick();
    assert.equal(store.has('discPresets'), false);
    assert.equal(harness.cyberdeck._stashCustomDisc(normalizeAvatarDisc(null, '#336699')), false);
});

test('avatar disc schema normalizes untrusted profile and presence values', () => {
    assert.deepEqual(normalizeAvatarDisc({
        style: 'unknown',
        body: 'not-a-color',
        accent: 'javascript:bad',
        marker: 'transparent',
        detail: 999,
        motion: -12,
        motionStyle: 'wobble',
        reverse: 'yes',
        bob: 'high',
        markerAlpha: -5,
        effect: 'rm -rf',
        glow: 'bright',
        variant: 1e9
    }, '#336699'), {
        style: 'relay',
        body: '#252936',
        accent: '#a6c489',
        marker: '#336699',
        detail: 100,
        motion: 0,
        motionStyle: 'steady',
        reverse: false,
        bob: 100,
        markerAlpha: 0,
        effect: 'none',
        glow: 0,
        variant: 999
    });

    // A profile written before effects existed must keep looking the way it
    // did: an unknown effect and a missing one both resolve to no effect.
    const legacy = normalizeAvatarDisc({
        style: 'data', body: '#112233', accent: '#00ffaa',
        marker: '#ff00ff', detail: 44, motion: 12
    }, '#336699');
    assert.equal(legacy.effect, 'none');
    assert.equal(legacy.glow, 0);
    assert.equal(legacy.variant, 0);
    assert.equal(legacy.motionStyle, 'steady', 'and keeps moving the way it did');
    assert.equal(legacy.reverse, false);
    assert.equal(legacy.bob, 100);
    assert.equal(legacy.markerAlpha, 100, 'and its marker stays fully opaque');

    // Picking an effect adopts that effect's own default intensity.
    assert.equal(normalizeAvatarDisc({ effect: 'bloom' }, '#336699').glow, 55);
    assert.equal(normalizeAvatarDisc({ effect: 'bloom', glow: 12 }, '#336699').glow, 12);
});

test('the pattern catalog keeps each group contiguous', () => {
    // The gallery emits a heading whenever the group changes as it walks the
    // catalog, so a style filed out of order strands its own heading with one
    // tile under it. Catalog order is the gallery's layout.
    const runs = [];
    for (const style of AVATAR_DISC_STYLES) {
        assert.ok(style.group, `${style.id} declares a group`);
        if (runs.at(-1) !== style.group) runs.push(style.group);
    }
    assert.equal(new Set(runs).size, runs.length,
        `each group appears once: ${runs.join(' > ')}`);
});

test('avatar disc patterns compose from one shared layer catalog within a fixed budget', () => {
    for (const style of AVATAR_DISC_STYLES) {
        for (const detail of [0, 50, 100]) {
            const appearance = normalizeAvatarDisc({ style: style.id, detail }, '#336699');
            const layers = buildAvatarDiscLayers(appearance, { seed: '04abc' });
            assert.ok(layers.length > 0, `${style.id} produces layers`);
            assert.ok(countAvatarDiscPrimitives(layers) <= MAX_AVATAR_DISC_PRIMITIVES,
                `${style.id} at ${detail}% detail stays inside the primitive budget`);
            for (const layer of layers) {
                assert.ok(['arcs', 'dots', 'disc', 'polygon'].includes(layer.kind),
                    `${style.id} emits a known kind, got ${layer.kind}`);
                assert.ok(['primary', 'accent'].includes(layer.role));
                assert.ok(layer.opacity > 0 && layer.opacity <= 1);
                assert.ok(Math.abs(layer.cx) <= 0.6 && Math.abs(layer.cz) <= 0.6,
                    `${style.id} keeps an eccentric layer on the disc`);
                if (layer.kind === 'polygon') {
                    assert.ok(layer.sides >= 3 && layer.sides <= 12);
                    assert.ok(layer.outer > layer.inner);
                }
                for (const mark of layer.marks || []) {
                    assert.ok(['primary', 'accent'].includes(mark.role));
                    assert.ok(mark.opacity > 0 && mark.opacity <= 1);
                    if (layer.kind === 'arcs') {
                        // A gap wider than the step must not invert the arc.
                        assert.ok(mark.sweep > 0 && mark.sweep <= Math.PI * 2,
                            `${style.id} arc sweep stays positive`);
                        assert.ok(mark.outer > mark.inner,
                            `${style.id} arc mark is an annulus`);
                        assert.ok(mark.outer <= 1,
                            `${style.id} arc mark stays inside the rim`);
                    }
                }
            }
        }
    }
});

test('identity discs vary in structure, not only in degree', () => {
    const appearance = normalizeAvatarDisc({ style: 'signature' }, '#336699');
    const keys = Array.from({ length: 400 }, (_, i) => `04sample${i}`);

    // Every archetype must be reachable, or the catalog is carrying dead code.
    const seen = new Set(keys.map((key) => avatarDiscSignatureArchetype(key, 0)));
    assert.deepEqual([...seen].sort(), [...SIGNATURE_ARCHETYPE_IDS].sort(),
        'every archetype is reachable from ordinary keys');

    // The reported archetype has to be the one actually built, or the label
    // beside the reroll lies about what the user is looking at. `nested` is
    // the only archetype that emits polygons, which makes it a clean probe:
    // the label and the geometry have to agree in both directions.
    for (const key of keys) {
        const id = avatarDiscSignatureArchetype(key, 0);
        const hasPolygon = buildAvatarDiscLayers(appearance, { seed: key })
            .some((layer) => layer.kind === 'polygon');
        assert.equal(hasPolygon, id === 'nested',
            `${key} reports ${id}; polygons present: ${hasPolygon}`);
    }

    // Structures must actually differ across keys — the failure this replaced
    // was 24 discs that were all concentric bands with a centre dot.
    const shapes = new Set(keys.map((key) =>
        buildAvatarDiscLayers(appearance, { seed: key })
            .map((layer) => `${layer.kind}:${layer.marks?.length ?? 1}`).join('|')));
    assert.ok(shapes.size > keys.length / 5,
        `identity discs span many structures (got ${shapes.size} over ${keys.length} keys)`);

    // Density floor: a disc that renders three marks reads as unfinished, and
    // an unseeded-looking avatar was the whole complaint the archetypes fix.
    const counts = keys.map((key) =>
        countAvatarDiscPrimitives(buildAvatarDiscLayers(appearance, { seed: key })));
    const sparse = counts.filter((count) => count <= 5).length;
    assert.ok(sparse / counts.length < 0.1,
        `fewer than 10% of identity discs read as empty (got ${sparse}/${counts.length})`);
    assert.ok(counts.every((count) => count <= MAX_AVATAR_DISC_PRIMITIVES),
        'and none of them exceed the primitive budget');
});

test('the identity pattern is derived from the public key and nothing else', () => {
    const appearance = normalizeAvatarDisc({ style: 'signature' }, '#336699');
    const forKey = (seed, variant = 0) => JSON.stringify(
        buildAvatarDiscLayers({ ...appearance, variant }, { seed }));

    assert.equal(forKey('04aabb'), forKey('04aabb'),
        'the same key rebuilds the same disc for every peer that renders it');
    assert.notEqual(forKey('04aabb'), forKey('04ccdd'),
        'a different identity produces a different disc');
    assert.notEqual(forKey('04aabb', 0), forKey('04aabb', 1),
        'a reroll walks to a different arrangement of the same identity');
    assert.equal(forKey('04aabb', 7), forKey('04aabb', 7),
        'a rerolled variant is just as reproducible');

    // Non-identity patterns must ignore the seed entirely, or two peers would
    // disagree about a disc that is supposed to be authored.
    const authored = normalizeAvatarDisc({ style: 'relay' }, '#336699');
    assert.equal(
        JSON.stringify(buildAvatarDiscLayers(authored, { seed: '04aabb' })),
        JSON.stringify(buildAvatarDiscLayers(authored, { seed: '04ccdd' })));
});

test('first-person removal preserves the authored disc body on third-person respawn', async () => {
    const spawned = [];
    const removed = [];
    const entities = {
        api: {
            async spawn(type, data) {
                spawned.push({ type, data: structuredClone(data) });
                return { id: data.id, mesh: new THREE.Group() };
            },
            remove(id) {
                removed.push(id);
            }
        }
    };
    const scene = {
        api: {
            getCameraMode: () => 'third',
            getPlayerPose: () => ({
                position: { x: 1, y: 2, z: 3 },
                rotation: { y: 0.4 }
            })
        }
    };
    const manager = new PresenceManager({
        modules: {
            get: (id) => id === 'core.entities' ? entities
                : id === 'core.scene' ? scene : null
        }
    });
    manager.localPresence = {
        userId: 'local',
        publicKey: '04local',
        name: 'Local',
        color: '#336699',
        avatarDisc: normalizeAvatarDisc({
            style: 'data',
            body: '#123456',
            accent: '#00ffaa',
            detail: 44,
            motion: 12
        }, '#336699')
    };

    await manager._ensureSelfAvatar();
    manager._removeSelfAvatar();
    await manager._ensureSelfAvatar();

    assert.equal(removed.length, 1);
    assert.equal(spawned.length, 2);
    assert.equal(spawned[0].data.avatarDisc.body, '#123456');
    assert.deepEqual(spawned[1].data.avatarDisc, spawned[0].data.avatarDisc);
});

test('presence broadcasts and remote avatars keep one normalized disc palette', async (t) => {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    let broadcast = null;
    const authoredDisc = normalizeAvatarDisc({
        style: 'relay',
        body: '#123456',
        accent: '#00ffaa',
        marker: '#ff00ff',
        detail: 76,
        motion: 34
    }, '#aa2244');
    const sender = new PresenceManager({
        modules: {
            get: (id) => id === 'core.network' ? {
                api: {
                    getConnectionStatus: () => 'connected',
                    broadcast: (message) => { broadcast = structuredClone(message); }
                }
            } : null
        }
    });
    sender.localPresence = {
        publicKey: '04sender',
        userId: 'sender',
        name: 'Sender',
        color: '#aa2244',
        avatarDisc: authoredDisc,
        availability: 'online',
        position: { x: 1, y: 0.3, z: 2 },
        rotation: { y: 0 },
        gaze: {},
        speaking: false,
        audioLevel: 0
    };
    sender._updateLocalPositionFromCamera = () => {};
    sender._broadcastPresence();
    assert.deepEqual(broadcast.payload.avatarDisc, authoredDisc);

    const receiverGrid = {
        modules: {
            get: (id) => id === 'core.entities' ? {
                api: {
                    async spawn(type, data) {
                        const avatar = new AvatarEntity(data.id, type, data, receiverGrid);
                        await avatar.onCreate();
                        avatar.applyStoredAppearance();
                        return avatar;
                    }
                }
            } : id === 'core.users' ? {
                api: {
                    getCurrentUser: () => ({ publicKey: '04receiver' }),
                    getRemoteUser: () => null,
                    getRemoteUsers: () => []
                }
            } : id === 'core.network' ? {
                manager: { blockedPeers: new Set() }
            } : null
        }
    };
    const receiver = new PresenceManager(receiverGrid);
    await receiver._spawnAvatar(broadcast.payload);
    const remoteAvatar = receiver.avatarEntities.get('04sender');
    assert.equal(remoteAvatar.discBody.material.color.getHex(), 0x123456);
    const remoteAccent = [];
    remoteAvatar._discVisuals.traverse((object) => {
        if (object.material?.userData?.avatarDiscRole === 'accent') {
            remoteAccent.push(object.material.color.getHex());
        }
    });
    assert.ok(remoteAccent.length > 0);
    assert.ok(remoteAccent.every((hex) => hex === 0x00ffaa));
    assert.equal(remoteAvatar.notch.material.color.getHex(), 0xff00ff);

    const updatedPresence = {
        ...broadcast.payload,
        avatarDisc: {
            ...authoredDisc,
            style: 'orbit',
            body: '#654321',
            accent: '#ff8800',
            marker: '#abcdef'
        }
    };
    receiver.remotePresences.set('04sender', updatedPresence);
    receiver._updateAvatar('04sender', updatedPresence);
    assert.equal(remoteAvatar.data.avatarDisc.style, 'orbit');
    assert.equal(remoteAvatar.discBody.material.color.getHex(), 0x654321);
    const updatedAccent = [];
    remoteAvatar._discVisuals.traverse((object) => {
        if (object.material?.userData?.avatarDiscRole === 'accent') {
            updatedAccent.push(object.material.color.getHex());
        }
    });
    assert.ok(updatedAccent.every((hex) => hex === 0xff8800));
    assert.equal(remoteAvatar.notch.material.color.getHex(), 0xabcdef);

    receiver._handlePresenceUpdate({
        ...updatedPresence,
        avatarDisc: {
            style: 'data',
            body: 'invalid',
            accent: '#3366ff',
            marker: 'invalid',
            detail: 52,
            motion: 18
        }
    }, 'peer-sender');
    assert.equal(receiver.remotePresences.get('04sender').avatarDisc.body, '#252936',
        'the receiver stores the same normalized fallback that it renders');
    assert.equal(receiver.remotePresences.get('04sender').avatarDisc.marker, '#aa2244');
    assert.equal(remoteAvatar.discBody.material.color.getHex(), 0x252936);
});

test('Cyberdeck renders the local Profile pane with editable name and bio', (t) => {
    const harness = createHarness(t);
    const pane = harness.document.createElement('div');
    harness.cyberdeck._buildHeader = () => harness.document.createElement('div');
    harness.cyberdeck._renderProfilePane(pane, {
        isSelf: true,
        key: 'local-user',
        name: 'Local User',
        profile: { name: 'Local User', bio: 'Hello Grid', publicKey: 'local-user' }
    });

    const form = pane.querySelector('.cyb-fields');
    assert.ok(form);
    assert.equal(form.querySelector('input').value, 'Local User');
    assert.equal(form.querySelector('textarea').value, 'Hello Grid');
});

test('Cyberdeck profile security section exposes password, backup, and timed reopen controls', async (t) => {
    const harness = createHarness(t);
    const timedChanges = [];
    harness.grid.profileManager = {
        changePassword: async () => true,
        getTimedUnlockStatus: async () => ({
            available: true,
            durationMs: 60 * 60 * 1000,
            expiresAt: null
        }),
        setTimedUnlockDuration: async (...args) => { timedChanges.push(args); },
        exportCurrentProfile: async () => ({
            profile: { name: 'Local User' },
            vault: { ciphertext: 'encrypted' }
        })
    };

    const section = harness.cyberdeck._buildSecuritySection();
    await Promise.resolve();
    const buttons = section.querySelectorAll('button').map((button) => button.textContent);
    assert.deepEqual(buttons, [
        'Change password',
        'Export encrypted backup',
        'Update password',
        'Save reopen window'
    ]);
    assert.match(section.querySelector('.cyb-security-copy').textContent, /private identity key/i);
    assert.match(section.querySelector('.cyb-security-copy').textContent, /not worlds, messages, or files/i);
    assert.equal(section.querySelector('.cyb-password-form').hidden, true);
    const timed = section.querySelector('.cyb-timed-unlock');
    assert.match(timed.textContent + timed.querySelector('.cyb-timed-unlock-warning').textContent,
        /timer starts when Grid fully quits/i);
    const select = timed.querySelector('select');
    assert.equal(select.value, String(60 * 60 * 1000));
    assert.equal(select.disabled, false);
    assert.deepEqual(
        select.querySelectorAll('option').map((option) => option.textContent),
        ['Every launch', '5 minutes', '15 minutes', '30 minutes', '1 hour',
            '4 hours', '8 hours', '24 hours (maximum)']
    );

    select.value = String(4 * 60 * 60 * 1000);
    const current = timed.querySelector('input');
    current.value = 'current profile password';
    timed.dispatch('submit');
    await Promise.resolve();
    assert.deepEqual(timedChanges, [[4 * 60 * 60 * 1000, 'current profile password']]);
});

test('Cyberdeck can disable timed reopen while secure storage is unavailable', async (t) => {
    const harness = createHarness(t);
    const timedChanges = [];
    harness.grid.profileManager = {
        getTimedUnlockStatus: async () => ({
            available: false,
            reason: 'Operating-system secure storage is unavailable.',
            durationMs: 60 * 60 * 1000,
            expiresAt: null
        }),
        setTimedUnlockDuration: async (...args) => { timedChanges.push(args); }
    };

    const section = harness.cyberdeck._buildSecuritySection();
    await Promise.resolve();
    const timed = section.querySelector('.cyb-timed-unlock');
    const select = timed.querySelector('select');
    const current = timed.querySelector('input');
    const submit = timed.querySelector('button');
    assert.equal(select.value, String(60 * 60 * 1000));
    assert.equal(select.disabled, false);
    assert.equal(current.disabled, true);
    assert.equal(submit.disabled, true);
    assert.match(timed.querySelector('.cyb-timed-unlock-warning').textContent, /choose Every launch/i);

    select.value = '0';
    select.dispatch('change');
    assert.equal(submit.disabled, false);
    timed.dispatch('submit');
    await Promise.resolve();
    assert.deepEqual(timedChanges, [[0, '']]);
});

test('Cyberdeck guest security section offers an in-place profile upgrade', (t) => {
    const harness = createHarness(t);
    harness.grid.profileManager = {
        getSession: () => ({ isGuest: true }),
        upgradeGuestProfile: async () => true
    };

    const section = harness.cyberdeck._buildSecuritySection();
    assert.deepEqual(
        section.querySelectorAll('button').map((button) => button.textContent),
        ['Turn Guest into Full Profile', 'Upgrade Profile']
    );
    assert.match(section.querySelector('.cyb-security-copy').textContent, /same identity/i);
    assert.match(section.querySelector('.cyb-security-copy').textContent, /worlds, messages, and inventory/i);
    assert.equal(section.querySelector('.cyb-password-form').hidden, true);
});

// --- Settings tab (moved here from the Escape menu) ---

function settingsHarness(t, {
    settings = {},
    widgets = [],
    widgetLayoutReset = { restored: [], skipped: [], failed: [] },
    bindings = [],
    actions = null,
    startupPreference = 'layer0',
    // Sound: null leaves the module absent, which is what the pane has to
    // survive on a build without voice or audio.
    audioDevices = null,
    canSelectOutputDevice = true,
    microphoneEnabled = false,
    microphoneError = null,
    cameraAvailable = false,
    cameraError = null,
    cameraDeferred = false,
    voiceLoaded = true,
    touchControlsMode = 'auto',
    inputDevices = [],
    deviceMappings = {},
    gamepadSupported = true,
    mobileAccess = null,
    mobileAccessPort = null,
    mobileAccessError = null
} = {}) {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    // Node exposes navigator through an accessor, so it can only be swapped by
    // redefining the property.
    const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const cameraCalls = [];
    const cameraTracks = [];
    const cameraResolvers = [];
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: audioDevices
            ? { mediaDevices: {
                enumerateDevices: async () => audioDevices.map((d) => ({ ...d })),
                ...(cameraAvailable ? {
                    async getUserMedia(constraints) {
                        cameraCalls.push(constraints);
                        if (cameraError) throw new Error(cameraError);
                        if (cameraDeferred) {
                            await new Promise((resolve) => cameraResolvers.push(resolve));
                        }
                        const track = {
                            stopped: false,
                            stop() { this.stopped = true; }
                        };
                        cameraTracks.push(track);
                        return { getTracks: () => [track] };
                    }
                } : {})
            } }
            : {}
    });
    t.after(() => {
        if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
        else delete globalThis.navigator;
    });

    const writes = [];
    const events = [];
    const moduleListeners = new Map();
    const widgetCalls = [];
    const bindingCalls = [];
    const notifications = [];
    const stored = { ...settings };
    const moduleCache = new Map();
    const confirmations = [];
    const voiceCalls = [];
    const mobileAccessCalls = [];
    const voiceListeners = new Map();
    let startup = startupPreference;
    let micOn = microphoneEnabled;
    let voiceUp = voiceLoaded;
    let uiUp = true;
    let currentTouchMode = touchControlsMode;
    const currentDeviceMappings = new Map(Object.entries(deviceMappings)
        .map(([id, profile]) => [id, structuredClone(profile)]));
    const emitVoice = (event) => {
        for (const cb of [...(voiceListeners.get(event) || [])]) cb({});
    };

    // Untagged by default so assertions stay literal; a test that cares which
    // instance was written to swaps in a tagged one.
    const makeInputApi = (tag = null) => {
        const record = (entry) => bindingCalls.push(tag ? { ...entry, tag } : entry);
        return {
            getBindings: () => bindings.map((binding) => ({ ...binding })),
            getActions: () => actions ?? [...new Set(bindings.map(({ action }) => action))],
            getTouchControls: () => ({ mode: currentTouchMode, active: currentTouchMode === 'on' }),
            getDeviceSupport: () => ({ gamepad: gamepadSupported, adapters: true }),
            getDevices: () => structuredClone(inputDevices),
            getDeviceMapping: (deviceId) => {
                const profile = currentDeviceMappings.get(deviceId);
                return profile ? structuredClone(profile) : null;
            },
            setDeviceMapping(deviceId, mapping) {
                const previous = currentDeviceMappings.get(deviceId);
                if (!previous) return null;
                const next = { ...previous, customized: true, mapping: structuredClone(mapping) };
                currentDeviceMappings.set(deviceId, next);
                record({ op: 'set-device-mapping', deviceId, mapping: structuredClone(mapping) });
                return structuredClone(next);
            },
            resetDeviceMapping(deviceId) {
                const previous = currentDeviceMappings.get(deviceId);
                if (!previous) return null;
                const next = { ...previous, customized: false };
                currentDeviceMappings.set(deviceId, next);
                record({ op: 'reset-device-mapping', deviceId });
                return structuredClone(next);
            },
            setTouchControls(mode) {
                currentTouchMode = ['auto', 'on', 'off'].includes(mode) ? mode : 'auto';
                record({ op: 'touch', mode: currentTouchMode });
                return { mode: currentTouchMode, active: currentTouchMode === 'on' };
            },
            removeBinding(key) { record({ op: 'remove', key }); },
            addBinding(key, action) { record({ op: 'add', key, action }); return null; },
            rebindKey(from, to) { record({ op: 'rebind', from, to }); return null; },
            resetBindings() { record({ op: 'reset' }); }
        };
    };
    let inputApi = makeInputApi();

    const grid = {
        profileManager: mobileAccess === null ? null : {
            readMobileAccess: async () => mobileAccess,
            readMobileAccessInfo: async () => ({
                mobileAccess,
                localHttps: Number.isInteger(mobileAccessPort)
                    ? { port: mobileAccessPort }
                    : null
            }),
            setMobileAccess: async (enabled) => {
                mobileAccessCalls.push(enabled === true);
                if (mobileAccessError) throw new Error(mobileAccessError);
                mobileAccess = enabled === true;
                return mobileAccess;
            }
        },
        modules: {
            get(id) {
                if (id === 'core.ui' && !uiUp) return null;
                if (moduleCache.has(id)) return moduleCache.get(id);
                if (id === 'core.storage') {
                    const module = { api: {
                        getUserSettings: async () => ({ ...stored }),
                        setUserSetting: async (key, value) => {
                            writes.push({ key, value });
                            stored[key] = value;
                            return true;
                        }
                    } };
                    moduleCache.set(id, module);
                    return module;
                }
                if (id === 'core.ui') {
                    if (!uiUp) return null;
                    const module = {
                        get settingsRegistry() { return grid._settingsRegistry || null; },
                        api: {
                            confirm: async (options) => { confirmations.push(options); return true; },
                            listWidgets: () => widgets.map((widget) => ({ ...widget })),
                            setWidgetVisible: (widgetId, visible) =>
                                widgetCalls.push({ op: 'visible', widgetId, visible }),
                            setWidgetPlacement: (widgetId, placement) =>
                                widgetCalls.push({ op: 'placement', widgetId, placement }),
                            resetWidgetLayout: () => {
                                widgetCalls.push({ op: 'reset' });
                                return widgetLayoutReset;
                            },
                            showNotification: (message) => notifications.push(message)
                        }
                    };
                    moduleCache.set(id, module);
                    return module;
                }
                if (id === 'core.input') return { api: inputApi };
                if (id === 'core.audio') {
                    return { api: { canSelectOutputDevice: () => canSelectOutputDevice } };
                }
                if (id === 'core.voice') {
                    if (!voiceUp) return null;
                    return { api: {
                        on: (event, cb) => {
                            if (!voiceListeners.has(event)) voiceListeners.set(event, new Set());
                            voiceListeners.get(event).add(cb);
                        },
                        off: (event, cb) => voiceListeners.get(event)?.delete(cb),
                        isEnabled: () => micOn,
                        async enableMicrophone() {
                            voiceCalls.push({ op: 'enable' });
                            if (microphoneError) throw new Error(microphoneError);
                            micOn = true;
                            return {};
                        },
                        disableMicrophone() {
                            voiceCalls.push({ op: 'disable' });
                            micOn = false;
                        }
                    } };
                }
                if (id === 'core.spaces') {
                    return { api: {
                        getStartupPreference: async () => startup,
                        setStartupPreference: async (value) => { startup = value; return true; }
                    } };
                }
                return null;
            },
            on(event, listener) {
                if (!moduleListeners.has(event)) moduleListeners.set(event, new Set());
                moduleListeners.get(event).add(listener);
            },
            off(event, listener) { moduleListeners.get(event)?.delete(listener); },
            emit(event, payload) {
                events.push({ event, payload });
                for (const listener of [...(moduleListeners.get(event) || [])]) listener(payload);
            }
        }
    };

    return {
        grid, document, writes, events, widgetCalls, bindingCalls, notifications, confirmations,
        voiceCalls, mobileAccessCalls, inputApi, cameraCalls, cameraTracks,
        releaseCamera: () => cameraResolvers.shift()?.(),
        loadVoice: () => {
            voiceUp = true;
            grid.modules.emit('module:loaded', { id: 'core.voice' });
        },
        setMicrophoneEnabled: (on) => {
            micOn = on === true;
            emitVoice(micOn ? 'microphone-enabled' : 'microphone-disabled');
        },
        // Stand in for a core.input hot reload: modules.get returns the new
        // instance from here on, exactly as it would after a swap.
        swapInput: (tag) => { inputApi = makeInputApi(tag); },
        setUIAvailable: (available) => { uiUp = available === true; },
        getStartup: () => startup
    };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('Cyberdeck Settings persists custom shader consent and flat image/PDF placement', async (t) => {
    const harness = settingsHarness(t, {
        settings: {
            doubleClickMouseLook: true,
            showTargetingReticle: true,
            showThirdPersonTargetingReticle: false,
            allowSpaceCameraEffects: true,
            allowAuthoredCameras: false,
            allowCustomShaders: false,
            inventoryCopyOnDragOut: false,
            spawnImagesAndPdfsFlat: false,
            confirmSingleObjectDelete: false,
            confirmGroupObjectDelete: true
        }
    });

    const pane = createGeneralPane(harness.grid);
    await pane._ready;

    harness.grid.ctx = { setTimeout: () => 0 };
    const graphics = createGraphicsPane(harness.grid);
    t.after(() => graphics._dispose());
    await graphics._ready;
    const inputs = [...pane.querySelectorAll('input'), ...graphics.querySelectorAll('input')];
    const toggles = inputs.filter((input) => input.type === 'checkbox');
    const settingText = [...pane.querySelectorAll('div'), ...graphics.querySelectorAll('div')].map((element) => element.textContent);
    const toggleFor = (key) => toggles.find((input) => input.dataset.settingKey === key);
    assert.equal(inputs.filter((input) => input.type === 'color').length, 0);
    assert.ok(settingText.includes('First-person targeting reticle'));
    assert.ok(settingText.includes('Offset third-person targeting reticle'));
    assert.equal(toggleFor('showTargetingReticle').checked, true);
    assert.equal(toggleFor('showThirdPersonTargetingReticle').checked, false);
    assert.ok(settingText.includes('Authored cameras'));
    assert.ok(settingText.includes('Custom shaders'));
    assert.ok(settingText.some((value) => value.includes('authored material and camera GLSL')));
    assert.equal(toggleFor('allowSpaceCameraEffects').checked, true,
        'space camera effects are locally allowed');
    assert.equal(toggleFor('allowAuthoredCameras').checked, false,
        'authored cameras require explicit consent');
    assert.equal(toggleFor('allowCustomShaders').checked, false,
        'custom shaders require explicit consent');
    assert.equal(toggleFor('spawnImagesAndPdfsFlat').checked, false);
    assert.equal(toggleFor('bobImportedFiles').checked, true);
    assert.equal(toggleFor('confirmSingleObjectDelete').checked, false,
        'single-object delete confirmation defaults off');
    assert.equal(toggleFor('confirmGroupObjectDelete').checked, true,
        'group delete confirmation defaults on');
    assert.ok(settingText.includes('Confirm deleting one object'));
    assert.ok(settingText.includes('Confirm deleting multiple objects'));

    toggleFor('allowAuthoredCameras').checked = true;
    toggleFor('allowAuthoredCameras').dispatch('change');
    await flush();

    toggleFor('spawnImagesAndPdfsFlat').checked = true;
    toggleFor('spawnImagesAndPdfsFlat').dispatch('change');
    await flush();
    toggleFor('bobImportedFiles').checked = false;
    toggleFor('bobImportedFiles').dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [
        { key: 'allowAuthoredCameras', value: true },
        { key: 'spawnImagesAndPdfsFlat', value: true },
        { key: 'bobImportedFiles', value: false }
    ]);
    assert.deepEqual(harness.events, [
        {
            event: 'settings:changed',
            payload: { key: 'allowAuthoredCameras', value: true }
        },
        {
            event: 'settings:changed',
            payload: { key: 'spawnImagesAndPdfsFlat', value: true }
        },
        {
            event: 'settings:changed',
            payload: { key: 'bobImportedFiles', value: false }
        }
    ]);
});

test('Cyberdeck Graphics persists renderer and shadow quality independently', async (t) => {
    const harness = settingsHarness(t, {
        settings: {
            [RENDER_QUALITY_SETTING]: 'balanced',
            [SHADOW_QUALITY_SETTING]: 'low'
        }
    });
    harness.grid.ctx = { setTimeout: () => 0 };
    const pane = createGraphicsPane(harness.grid);
    t.after(() => pane._dispose());
    await pane._ready;

    const selects = pane.querySelectorAll('select');
    const renderQuality = selects.find(
        (select) => select.dataset.settingKey === RENDER_QUALITY_SETTING
    );
    const shadowQuality = selects.find(
        (select) => select.dataset.settingKey === SHADOW_QUALITY_SETTING
    );
    assert.equal(renderQuality.value, 'balanced');
    assert.equal(shadowQuality.value, 'low');
    assert.deepEqual(renderQuality.querySelectorAll('option').map(({ textContent }) => textContent),
        ['Auto', 'Quality', 'Balanced', 'Performance']);
    assert.deepEqual(shadowQuality.querySelectorAll('option').map(({ textContent }) => textContent),
        ['Auto', 'High', 'Medium', 'Low', 'Off']);

    renderQuality.value = 'performance';
    renderQuality.dispatch('change');
    await flush();
    shadowQuality.value = 'high';
    shadowQuality.dispatch('change');
    await flush();

    assert.deepEqual(harness.writes, [
        { key: RENDER_QUALITY_SETTING, value: 'performance' },
        { key: SHADOW_QUALITY_SETTING, value: 'high' }
    ]);
    assert.deepEqual(harness.events, [
        {
            event: 'settings:changed',
            payload: { key: RENDER_QUALITY_SETTING, value: 'performance' }
        },
        {
            event: 'settings:changed',
            payload: { key: SHADOW_QUALITY_SETTING, value: 'high' }
        }
    ]);
});

test('Cyberdeck UI General persists edge-to-edge maximized windows', async (t) => {
    const harness = settingsHarness(t, {
        settings: { [MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING]: true }
    });
    const pane = createGeneralPane(harness.grid, { uiOnly: true });
    await pane._ready;

    const toggle = pane.querySelectorAll('input').find(
        (input) => input.dataset.settingKey === MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING
    );
    const text = pane.querySelectorAll('div').map((element) => element.textContent);
    assert.ok(text.includes('Windows'));
    assert.ok(text.includes('Edge-to-edge maximized windows'));
    assert.equal(toggle.checked, true);

    toggle.checked = false;
    toggle.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{
        key: MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING,
        value: false
    }]);
    assert.deepEqual(harness.events, [{
        event: 'settings:changed',
        payload: {
            key: MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING,
            value: false
        }
    }]);
});

test('Cyberdeck General exposes the persisted touch-control mode', async (t) => {
    const harness = settingsHarness(t, { touchControlsMode: 'off' });
    const pane = createGeneralPane(harness.grid, {
        notify: (message) => harness.notifications.push(message)
    });
    await pane._ready;

    const select = pane.querySelector('.cyb-touch-controls-select');
    assert.ok(select);
    assert.equal(select.value, 'off');
    assert.deepEqual(select.querySelectorAll('option').map((option) => option.textContent),
        ['Auto', 'On', 'Off']);

    select.value = 'on';
    select.dispatch('change');
    assert.deepEqual(harness.bindingCalls, [{ op: 'touch', mode: 'on' }]);
    assert.equal(harness.notifications.at(-1), 'Touch controls: on');
});

test('Mobile access is absent from General settings', async (t) => {
    const harness = settingsHarness(t, { mobileAccess: true });
    const pane = createGeneralPane(harness.grid);
    await pane._ready;
    assert.equal(pane.querySelector('.cyb-mobile-access-toggle'), null);
    assert.deepEqual(harness.mobileAccessCalls, []);
});

test('Cyberdeck Settings owns the startup space that used to live in Spaces & Layers', async (t) => {
    const harness = settingsHarness(t, { startupPreference: 'plaza' });

    const pane = createGeneralPane(harness.grid);
    await pane._ready;
    await flush();

    const box = pane.querySelector('.cyb-startup-plaza-toggle');
    assert.ok(box, 'the startup space setting is rendered');
    assert.equal(box.checked, true, 'the stored plaza preference is reflected');
    assert.equal(box.disabled, false, 'the control unlocks once the preference is known');

    box.checked = false;
    box.dispatch('change');
    await flush();
    assert.equal(harness.getStartup(), 'layer0',
        'unchecking stores the home-layer value the engine boot path reads');
});

test('Cyberdeck Settings keybinds refuse to strand either door back in', async (t) => {
    // toggleCyberdeck is the only way back to this editor, and toggleMainMenu
    // is the only way to switch, create, lock, or delete a profile.
    const harness = settingsHarness(t, {
        bindings: [
            { key: 'KeyC', action: 'toggleCyberdeck' },
            { key: 'Escape', action: 'toggleMainMenu' },
            { key: 'KeyH', action: 'toggleHelp' }
        ]
    });

    const section = createKeybindSection(harness.grid, {
        notify: (message) => harness.notifications.push(message)
    });

    const clearButtons = section.querySelectorAll('.cyb-keybind-clear');
    assert.equal(clearButtons.length, 3, 'one clear control per bound key');

    clearButtons[0].click(); // the deck's only key
    assert.deepEqual(harness.bindingCalls, [],
        'the last key for toggleCyberdeck is never removed');
    assert.match(harness.notifications.at(-1), /reopen the Cyberdeck/);

    section.querySelectorAll('.cyb-keybind-clear')[1].click(); // the menu's only key
    assert.deepEqual(harness.bindingCalls, [],
        'the last key for toggleMainMenu is never removed either');
    assert.match(harness.notifications.at(-1), /switch, create, lock, or delete a profile/);

    section.querySelectorAll('.cyb-keybind-clear')[2].click(); // toggleHelp
    assert.deepEqual(harness.bindingCalls, [{ op: 'remove', key: 'KeyH' }],
        'an ordinary action still clears');
    assert.match(harness.notifications.at(-1), /"Help window" is now unbound/);
});

test('Rebinding cannot steal a protected action\'s last key', (t) => {
    const harness = settingsHarness(t, {
        bindings: [
            { key: 'KeyC', action: 'toggleCyberdeck' },
            { key: 'Escape', action: 'toggleMainMenu' },
            { key: 'KeyG', action: 'toggleHelp' },
            { key: 'KeyJ', action: 'toggleHelp' }
        ]
    });
    const api = { api: harness.inputApi };

    assert.equal(wouldStrandProtectedAction(api, 'KeyC', 'toggleHelp'), 'toggleCyberdeck');
    assert.equal(wouldStrandProtectedAction(api, 'Escape', 'toggleHelp'), 'toggleMainMenu');
    assert.equal(wouldStrandProtectedAction(api, 'KeyG', 'toggleCyberdeck'), null,
        'stealing from an action with keys to spare is fine');
    assert.equal(wouldStrandProtectedAction(api, 'KeyC', 'toggleCyberdeck'), null,
        'a protected action may still move its own key');
    assert.equal(wouldStrandProtectedAction(api, 'KeyZ', 'toggleHelp'), null,
        'an unbound key strands nothing');
});

test('Only one keybind slot is armed at a time across every open deck', (t) => {
    const harness = settingsHarness(t, {
        bindings: [
            { key: 'KeyC', action: 'toggleCyberdeck' },
            { key: 'KeyH', action: 'toggleHelp' }
        ]
    });
    const listeners = [];
    const previousWindow = globalThis.window;
    globalThis.window = {
        addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }),
        removeEventListener: (type, fn) => {
            const index = listeners.findIndex((entry) => entry.fn === fn);
            if (index >= 0) listeners.splice(index, 1);
        }
    };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    // Two decks, each showing the keybind editor.
    const deckA = createKeybindSection(harness.grid);
    const deckB = createKeybindSection(harness.grid);
    const armFirstSlot = (section) => {
        const row = section.querySelectorAll('.cyb-keybind-item')[0];
        row.querySelectorAll('.cyb-keybind-key')[0].onclick();
        return row;
    };

    const rowA = armFirstSlot(deckA);
    assert.equal(listeners.length, 1);
    assert.match(rowA.querySelector('.cyb-keybind-label').textContent, /Press a key/);

    const rowB = armFirstSlot(deckB);
    assert.equal(listeners.length, 1,
        'arming a slot in the second deck disarms the first');
    assert.equal(rowA.className.includes('cyb-keybind-listening'), false,
        'the disarmed slot stops looking armed');
    assert.equal(rowA.querySelector('.cyb-keybind-label').textContent, 'C',
        'and gets its original key label back');
    assert.ok(rowB.className.includes('cyb-keybind-listening'));

    // One keystroke reaches exactly one editor, so only one action rebinds.
    listeners[0].fn({
        code: 'KeyJ', preventDefault() {}, stopPropagation() {}
    });
    assert.deepEqual(harness.bindingCalls, [{ op: 'rebind', from: 'KeyC', to: 'KeyJ' }]);
});

test('An armed keybind slot writes to core.input as it is when the key lands', (t) => {
    const harness = settingsHarness(t, {
        bindings: [
            { key: 'KeyC', action: 'toggleCyberdeck' },
            { key: 'KeyH', action: 'toggleHelp' }
        ]
    });
    const listeners = [];
    const previousWindow = globalThis.window;
    globalThis.window = {
        addEventListener: (type, fn) => listeners.push({ type, fn }),
        removeEventListener: (type, fn) => {
            const index = listeners.findIndex((entry) => entry.fn === fn);
            if (index >= 0) listeners.splice(index, 1);
        }
    };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const section = createKeybindSection(harness.grid);
    // Arm the toggleHelp slot, then hot-swap core.input underneath it. The
    // deck deliberately defers its refresh while a capture is live, so the
    // armed closure outlives the module it was opened against.
    section.querySelectorAll('.cyb-keybind-item')[1]
        .querySelectorAll('.cyb-keybind-key')[0].onclick();
    harness.swapInput('reloaded');

    listeners[0].fn({ code: 'KeyN', preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(harness.bindingCalls,
        [{ op: 'rebind', from: 'KeyH', to: 'KeyN', tag: 'reloaded' }],
        'the rebind lands on the live module, not the disposed one');
});

test('An armed keybind slot gives up quietly if core.input goes away', (t) => {
    const harness = settingsHarness(t, {
        bindings: [{ key: 'KeyH', action: 'toggleHelp' }]
    });
    const listeners = [];
    const previousWindow = globalThis.window;
    globalThis.window = {
        addEventListener: (type, fn) => listeners.push({ type, fn }),
        removeEventListener: (type, fn) => {
            const index = listeners.findIndex((entry) => entry.fn === fn);
            if (index >= 0) listeners.splice(index, 1);
        }
    };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    const section = createKeybindSection(harness.grid);
    section.querySelectorAll('.cyb-keybind-key')[0].onclick();
    harness.grid.modules.get = () => null; // core.input unloaded mid-capture

    assert.doesNotThrow(() =>
        listeners[0].fn({ code: 'KeyN', preventDefault() {}, stopPropagation() {} }));
    assert.deepEqual(harness.bindingCalls, []);
    assert.equal(listeners.length, 0, 'and the capture releases its listener');
});

test('Cyberdeck Settings keybinds list actions the user cleared completely', (t) => {
    const harness = settingsHarness(t, {
        bindings: [{ key: 'KeyC', action: 'toggleCyberdeck' }],
        actions: ['toggleCyberdeck', 'toggleHelp']
    });

    const section = createKeybindSection(harness.grid);
    const rows = section.querySelectorAll('.cyb-keybind-item');
    assert.equal(rows.length, 2, 'an unbound action keeps its row');
    assert.ok(section.querySelector('.cyb-keybind-note'),
        'the cleared action is marked unbound so it can be rebound');
    // Two slots per row, and the unbound row's are both empty placeholders.
    assert.equal(rows[1].querySelectorAll('.cyb-keybind-empty').length, 2);
});

test('Cyberdeck Settings widget rows drive visibility and placement', (t) => {
    const harness = settingsHarness(t, {
        widgets: [
            {
                id: 'core.ui:minimap', label: 'Minimap', description: 'Overhead map',
                configurable: true, visible: false, placement: 'bottom-right'
            },
            {
                id: 'core.ui:fps', label: 'FPS', configurable: true,
                visible: true, placement: 'top-right'
            },
            { id: 'hidden', label: 'Not configurable', configurable: false, visible: true }
        ]
    });

    const pane = createWidgetsPane(harness.grid);
    const boxes = pane.querySelectorAll('.cyb-widget-visibility-toggle');
    assert.equal(boxes.length, 2, 'only configurable widgets are listed');
    assert.deepEqual(boxes.map((box) => box.dataset.widgetId),
        ['core.ui:fps', 'core.ui:minimap'], 'rows are sorted by label');

    boxes[1].checked = true;
    boxes[1].dispatch('change');
    const select = pane.querySelectorAll('select')[1];
    select.value = 'top-left';
    select.dispatch('change');

    assert.deepEqual(harness.widgetCalls, [
        { op: 'visible', widgetId: 'core.ui:minimap', visible: true },
        { op: 'placement', widgetId: 'core.ui:minimap', placement: 'top-left' }
    ]);
});

test('Cyberdeck Settings lists circle buttons as their groups, above the panels', (t) => {
    const harness = settingsHarness(t, {
        widgets: [
            {
                id: 'core.ui:minimap', label: 'Minimap', configurable: true,
                visible: false, placement: 'bottom-right'
            },
            {
                id: 'launcher:browser', label: 'Web Browser button', configurable: true,
                circular: true, visible: true, placement: 'top-left',
                groupLeadId: 'launcher:cyberdeck'
            },
            {
                id: 'launcher:cyberdeck', label: 'Cyberdeck button', configurable: true,
                circular: true, visible: true, placement: 'top-left', groupLeadId: null
            },
            {
                id: 'launcher:network', label: 'Network button', configurable: true,
                circular: true, visible: true, placement: 'top-left',
                groupLeadId: 'launcher:cyberdeck'
            },
            {
                id: 'launcher:help', label: 'Help button', configurable: true,
                circular: true, visible: true, placement: 'top-left', groupLeadId: null
            },
            // A member whose lead is not configurable has nothing to indent
            // under, so it has to stand on its own rather than vanish.
            {
                id: 'launcher:orphan', label: 'Orphan button', configurable: true,
                circular: true, visible: true, placement: 'top-left',
                groupLeadId: 'launcher:unlisted'
            }
        ]
    });

    const pane = createWidgetsPane(harness.grid);
    assert.deepEqual(
        pane.querySelectorAll('.cyb-settings-heading').map((el) => el.textContent),
        ['Buttons', 'Panels']
    );
    assert.deepEqual(
        pane.querySelectorAll('.cyb-widget-visibility-toggle').map((box) => box.dataset.widgetId),
        [
            'launcher:cyberdeck', 'launcher:network', 'launcher:browser',
            'launcher:help', 'launcher:orphan',
            'core.ui:minimap'
        ],
        'each lead is followed by the buttons stacked behind it, then the panels'
    );
    assert.deepEqual(
        pane.querySelectorAll('.cyb-settings-row--grouped')
            .map((row) => row.querySelector('.cyb-widget-visibility-toggle').dataset.widgetId),
        ['launcher:network', 'launcher:browser'],
        'only the members are indented'
    );
    assert.match(
        pane.querySelectorAll('.cyb-settings-row--grouped')[0]
            .querySelector('.cyb-settings-description').textContent,
        /^Stacked behind Cyberdeck button\./
    );
});

test('button settings use only visibility toggles and retain legacy layouts through reopen and UI reload', (t) => {
    const harness = settingsHarness(t);
    const clone = (value) => JSON.parse(JSON.stringify(value));
    const placements = ['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right'];
    let saved = Object.fromEntries(placements.map((placement, index) => [`button-${index}`, {
        visible: index % 2 === 0, placement, order: index,
        ...(index === 1 ? { movementLocked: true } : {}),
        ...(index === 0 ? { cornerSlot: { corner: 'top-left', axis: 'horizontal', index: 2 } } : {}),
        ...(index === 1 ? { x: 260, y: 180 } : {}),
        ...(index === 2 ? { groupLeadId: 'button-0' } : {})
    }]));
    const baseline = clone(saved);
    const storage = harness.grid.modules.get('core.storage').api;
    storage.get = () => clone(saved);
    storage.set = (key, value) => { assert.equal(key, 'widgetLayout:v1'); saved = clone(value); };
    const ui = harness.grid.modules.get('core.ui').api;
    let manager;
    const start = (state = null) => {
        manager = new WidgetManager(harness.grid, {});
        manager.init(state);
        manager.layer._rect = { left: 0, top: 0, width: 1024, height: 768 };
        manager.registerKind('test:button', () => ({ chrome: 'bare', cornerSnapping: true, width: 48 }),
            { owner: 'ext.test' });
        if (state) manager.restore();
        else placements.forEach((_, index) => manager.create({ id: `button-${index}`, kind: 'test:button', title: `Button ${index}` }));
        ui.listWidgets = () => manager.listSummaries();
        ui.setWidgetVisible = (id, visible) => manager.setVisible(id, visible);
        ui.setWidgetPlacement = () => assert.fail('button settings must never rewrite placement');
    };
    start();
    t.after(() => {
        const currentDocument = globalThis.document;
        globalThis.document = harness.document;
        try { manager.destroy(); } finally { globalThis.document = currentDocument; }
    });
    const pane = () => createWidgetsPane(harness.grid, { category: 'circles' });
    const toggle = (view, index) => view.querySelector(`[data-widget-id="button-${index}"]`);
    let view = pane();
    assert.equal(view.querySelectorAll('select').length, 0, 'the Buttons pane has no corner dropdowns');
    assert.equal(view.querySelectorAll('input').length, 6);
    for (let index = 0; index < 6; index++) {
        const box = toggle(view, index);
        assert.equal(box.getAttribute('aria-label'), `Show Button ${index}`);
        assert.equal(box.checked, baseline[`button-${index}`].visible);
        for (const checked of [false, true]) {
            box.checked = checked;
            box.dispatch('change');
            assert.equal(manager.get(`button-${index}`).visible, checked);
            assert.equal(toggle(pane(), index).checked, checked, 'reopening reads the persisted visibility');
        }
        box.checked = index % 2 === 0;
        box.dispatch('change');
    }
    for (const [id, layout] of Object.entries(baseline)) {
        for (const [key, value] of Object.entries(layout)) {
            if (key !== 'visible') assert.deepEqual(saved[id][key], value, `${id}: ${key}`);
        }
    }
    // Both hot replacement (twice) and a clean restart use the actual manager
    // and saved layout, not a settings-only fake of the visibility setter.
    for (const hot of [true, true, false]) {
        const state = hot ? manager.captureState() : null;
        manager.destroy();
        start(state);
        view = pane();
        assert.equal(view.querySelectorAll('select').length, 0);
        for (let index = 0; index < 6; index++) assert.equal(toggle(view, index).checked, index % 2 === 0);
        assert.equal(manager.get('button-1').x, 260);
        assert.equal(manager.get('button-1').movementLocked, true);
        assert.equal(manager.get('button-2').groupLeadId, 'button-0');
        assert.deepEqual(manager.get('button-0').cornerSlot, baseline['button-0'].cornerSlot);
    }
});

test('UI Reset All confirms and restores only UI preferences, with partial widget reporting', async (t) => {
    const harness = settingsHarness(t, {
        settings: { desktopFolderButtonGroups: true, autoHideButtons: true, showControlHints: false, maximizeWindowsEdgeToEdge: true, selectionDragColor: '#ff0000',
            selectionHighlightColor: '#00ff00', highlightInteractableObjects: true, selectionBoxDragInterior: true,
            inventoryCopyOnDragOut: false, allowCustomShaders: true },
        widgetLayoutReset: { restored: ['button', 'panel'], skipped: ['inline'], failed: ['camera'] }
    });
    const pane = createGeneralPane(harness.grid, { uiOnly: true });
    await pane._ready;
    const reset = pane.querySelector('.cyb-ui-reset');
    assert.equal(reset.textContent, 'Reset All');
    reset.dispatch('click');
    reset.dispatch('click');
    assert.equal(harness.widgetCalls.length, 0, 'nothing resets before asynchronous approval');
    await flush();
    assert.equal(harness.confirmations.length, 1, 'double clicks cannot duplicate approval');
    assert.match(harness.confirmations[0].message, /panel visibility/);
    assert.deepEqual(harness.writes, [
        { key: 'desktopFolderButtonGroups', value: false },
        { key: 'autoHideButtons', value: false },
        { key: 'showControlHints', value: true },
        { key: 'maximizeWindowsEdgeToEdge', value: false },
        { key: 'highlightInteractableObjects', value: false },
        { key: 'selectionBoxDragInterior', value: false },
        { key: 'selectionDragColor', value: '#44aaff' },
        { key: 'selectionHighlightColor', value: '#44aaff' }
    ]);
    assert.deepEqual(harness.widgetCalls, [{ op: 'reset' }]);
    assert.deepEqual(harness.notifications, ['UI preferences reset; widgets: 2 restored, 1 left in place, 1 unavailable']);
    const settings = await harness.grid.modules.get('core.storage').api.getUserSettings();
    assert.equal(settings.desktopFolderButtonGroups, false);
    assert.equal(pane.querySelector('[data-setting-key="desktopFolderButtonGroups"]').checked, false);
    assert.equal(settings.autoHideButtons, false);
    assert.equal(settings.highlightInteractableObjects, false);
    assert.equal(pane.querySelector('[data-setting-key="autoHideButtons"]').checked, false);
    assert.equal(settings.showControlHints, true);
    assert.equal(pane.querySelector('[data-setting-key="showControlHints"]').checked, true);
    assert.equal(settings.inventoryCopyOnDragOut, false);
    assert.equal(settings.allowCustomShaders, true);
    assert.equal(pane.querySelector('[data-setting-key="maximizeWindowsEdgeToEdge"]').checked, false);
    assert.equal(pane.querySelector('[data-setting-key="selectionDragColor"]').value, '#44aaff');
    const reopened = createGeneralPane(harness.grid, { uiOnly: true });
    await reopened._ready;
    assert.equal(reopened.querySelector('[data-setting-key="selectionHighlightColor"]').value, '#44aaff');
    assert.equal(reopened.querySelector('[data-setting-key="highlightInteractableObjects"]').checked, false);
    reset.dispatch('click');
    await flush();
    assert.equal(harness.widgetCalls.length, 2, 'repeat resets work');
    assert.equal(reset.disabled, false);
    pane._dispose(); reopened._dispose();
    assert.equal(createWidgetsPane(harness.grid).querySelector('.cyb-ui-reset'), null);
});

test('UI Reset All reports success when every widget is restored', async (t) => {
    const harness = settingsHarness(t, { widgetLayoutReset: { restored: ['button'], skipped: [], failed: [] } });
    const pane = createGeneralPane(harness.grid, { uiOnly: true });
    await pane._ready;
    pane.querySelector('.cyb-ui-reset').dispatch('click');
    await flush();
    assert.deepEqual(harness.notifications, ['UI reset to defaults']);
    pane._dispose();
});

test('UI Reset All fails closed on cancellation, disposal, missing or replaced modules', async (t) => {
    for (const mode of ['cancel', 'dispose', 'missing', 'replace', 'replace-storage', 'missing-confirm']) {
        const harness = settingsHarness(t);
        const api = harness.grid.modules.get('core.ui').api;
        let approve;
        api.confirm = () => new Promise((resolve) => { approve = resolve; });
        const pane = createGeneralPane(harness.grid, { uiOnly: true });
        await pane._ready;
        if (mode === 'missing-confirm') delete api.confirm;
        pane.querySelector('.cyb-ui-reset').dispatch('click');
        if (mode === 'dispose') pane._dispose();
        if (mode === 'missing') harness.setUIAvailable(false);
        if (mode === 'replace-storage') {
            const get = harness.grid.modules.get.bind(harness.grid.modules);
            harness.grid.modules.get = (id) => id === 'core.storage' ? { api: { ...get(id).api } } : get(id);
        }
        if (mode === 'replace') {
            const get = harness.grid.modules.get.bind(harness.grid.modules);
            harness.grid.modules.get = (id) => id === 'core.ui' ? { api: { ...api } } : get(id);
        }
        approve?.(mode !== 'cancel');
        await flush();
        assert.deepEqual(harness.widgetCalls, [], mode);
        assert.deepEqual(harness.writes, [], mode);
        pane._dispose();
    }
});

test('UI Reset All reports failed persistence without resetting widgets', async (t) => {
    const harness = settingsHarness(t);
    harness.grid.modules.get('core.storage').api.setUserSetting = async () => false;
    const pane = createGeneralPane(harness.grid, { uiOnly: true });
    await pane._ready;
    const reset = pane.querySelector('.cyb-ui-reset');
    reset.dispatch('click');
    await flush();
    assert.equal(reset.disabled, false);
    assert.deepEqual(harness.widgetCalls, []);
    assert.match(harness.notifications[0], /could not finish/);
    pane._dispose();
});

test('Toggling a minimized deck restores it instead of closing it', () => {
    // A minimized deck is still in windowManager.windows and still matches the
    // desktop lookup, so a toggle that only closes throws away a window the
    // user merely parked in the dock.
    const events = [];
    const deck = {
        kind: 'cyberdeck',
        entityId: null,
        params: { user: 'me-key' },
        minimized: true,
        activate() {
            events.push('activate');
            this.minimized = false;
        },
        close() {
            events.push('close');
            windows.delete(this);
        }
    };
    const windows = new Set([deck]);
    let opens = 0;
    const cyberdeck = Object.assign(Object.create(CyberdeckWindow.prototype), {
        grid: {
            modules: {
                get: (id) => (id === 'core.users'
                    ? { api: { getCurrentUser: () => ({ publicKey: 'me-key' }) } }
                    : null)
            }
        },
        windowManager: { windows },
        open() { opens++; }
    });

    cyberdeck.toggle();
    assert.deepEqual(events, ['activate'], 'the dock entry is restored and focused');
    assert.equal(deck.minimized, false, 'so the deck comes back out of the dock');
    assert.equal(windows.has(deck), true, 'rather than being closed outright');
    assert.equal(opens, 0, 'and the live window is reused, not reopened');

    // The same key on the now-visible deck still dismisses it, and with no
    // desktop copy left it opens a fresh one.
    cyberdeck.toggle();
    assert.deepEqual(events, ['activate', 'close']);
    cyberdeck.toggle();
    assert.equal(opens, 1);
});

test('Closing a deck tears down its panes so a pending capture cannot outlive it', (t) => {
    const harness = createHarness(t);
    // The panes themselves are covered elsewhere; this is about the teardown
    // the window contract runs when its element goes away for good.
    harness.cyberdeck._render = () => {};
    const options = harness.cyberdeck._buildOptions({ user: 'me', tab: 'profile' });
    const root = options.content;

    // A real settings view, so the close path exercises its actual teardown.
    const settings = createSettingsView(harness.grid);
    assert.equal(typeof settings._disposeSettingsView, 'function');
    let disposedSettings = 0;
    const realDispose = settings._disposeSettingsView;
    settings._disposeSettingsView = () => { disposedSettings++; realDispose(); };

    let disposedData = 0;
    const data = harness.document.createElement('div');
    data.className = 'file-data-manager';
    data._disposeFileDataView = () => { disposedData++; };
    let disposedSystem = 0;
    const system = harness.document.createElement('div');
    system.className = 'cyb-system';
    system._disposeSystemView = () => { disposedSystem++; };
    root.append(settings, data, system);

    harness.windowManager.create(options).close();
    assert.equal(disposedSettings, 1, 'the settings view releases its key capture');
    assert.equal(disposedData, 1, 'the data view stops polling');
    assert.equal(disposedSystem, 1, 'the system pane stops its update-status poller');
});

test('Cyberdeck defaults to a useful content workspace while keeping compact minimums', (t) => {
    const harness = createHarness(t);
    harness.cyberdeck._render = () => {};

    const options = harness.cyberdeck._buildOptions({ user: 'me', tab: 'modules' });

    assert.equal(options.width, 640);
    assert.equal(options.height, 560);
    assert.equal(options.minWidth, 340);
    assert.equal(options.minHeight, 360);
    assert.equal(options.content._cyb.systemTab, 'core.update:updates',
        'new decks remember the Updates maintenance sub-tab by default');
});

test('Module Hub uses themed tabs with Installed / Runtime first and selected by default', (t) => {
    const harness = createHarness(t);
    harness.cyberdeck._render = () => {};
    const root = harness.cyberdeck._buildOptions({ user: 'me', tab: 'modules' }).content;
    assert.equal(root._cyb.moduleView, 'installed');
    let browsed = 0;
    harness.cyberdeck._moduleHub.render = (pane) => {
        browsed++;
        const catalog = harness.document.createElement('div');
        catalog.textContent = 'catalog content';
        pane.appendChild(catalog);
    };
    harness.cyberdeck._render = () => {
        root.innerHTML = '';
        const pane = harness.document.createElement('div');
        root.appendChild(pane);
        harness.cyberdeck._renderModulesPane(pane);
    };
    harness.cyberdeck._render(root);
    let tabs = root.querySelectorAll('.cyb-subtab');
    assert.deepEqual(tabs.map((tab) => tab.textContent), ['Installed / Runtime', 'Browse']);
    assert.equal(root.querySelector('.cyb-subtabs').getAttribute('role'), 'tablist');
    assert.equal(tabs[0].getAttribute('role'), 'tab');
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
    assert.equal(tabs[0].classList.contains('active'), true);
    assert.equal(browsed, 0, 'opening Modules does not switch to the catalog');
    assert.ok(root.querySelector('.cyb-mod-toolbar'), 'installed import controls remain');
    tabs[1].dispatch('click');
    tabs = root.querySelectorAll('.cyb-subtab');
    assert.equal(root._cyb.moduleView, 'browse');
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
    assert.equal(browsed, 1);
    tabs[0].dispatch('click');
    assert.equal(root._cyb.moduleView, 'installed');
    assert.ok(root.querySelector('.cyb-mod-toolbar'), 'installed controls return');
    root.querySelectorAll('.cyb-subtab')[0].dispatch('keydown', { key: 'End' });
    assert.equal(root._cyb.moduleView, 'browse', 'keyboard navigation reaches the second tab');
    root.querySelectorAll('.cyb-subtab')[1].dispatch('keydown', { key: 'Home' });
    assert.equal(root._cyb.moduleView, 'installed');
});

test('Reopening the deck restores it when it sits minimized in the dock', (t) => {
    const previousMouseEvent = globalThis.MouseEvent;
    if (previousMouseEvent === undefined) {
        globalThis.MouseEvent = class { constructor(type) { this.type = type; } };
    }
    t.after(() => {
        if (previousMouseEvent === undefined) delete globalThis.MouseEvent;
        else globalThis.MouseEvent = previousMouseEvent;
    });

    // A minimized window is still live and still found by the reuse lookup,
    // so raising its z-index alone leaves a hidden element and hands the
    // caller a window that never appeared.
    const dispatched = [];
    const existing = {
        kind: 'cyberdeck',
        entityId: null,
        params: { user: 'me-key' },
        minimized: true,
        restore() { this.minimized = false; },
        el: {
            dispatchEvent: (event) => dispatched.push(event.type),
            querySelector: () => null
        }
    };
    const cyberdeck = Object.assign(Object.create(CyberdeckWindow.prototype), {
        grid: {
            modules: {
                get: (id) => (id === 'core.users'
                    ? { api: { getCurrentUser: () => ({ publicKey: 'me-key' }) } }
                    : null)
            }
        },
        windowManager: { windows: new Set([existing]) }
    });

    const opened = cyberdeck.open(null, 'settings');

    assert.equal(opened, existing, 'the desktop deck is reused, not duplicated');
    assert.equal(existing.minimized, false, 'and comes back out of the dock');
    assert.deepEqual(dispatched, ['mousedown'], 'still raised to the front');
});

test('Cyberdeck syncs widget checkboxes in place instead of re-rendering', (t) => {
    // Both start visible, and only 'a' is synced off: a sync that ignored the
    // id would drag 'b' off with it.
    const harness = settingsHarness(t, {
        widgets: [
            { id: 'a', label: 'A', configurable: true, visible: true, placement: 'top-left' },
            { id: 'b', label: 'B', configurable: true, visible: true, placement: 'top-left' }
        ]
    });
    harness.document.body.appendChild(createWidgetsPane(harness.grid));

    const cyberdeck = Object.create(CyberdeckWindow.prototype);
    cyberdeck._syncWidgetVisibility('a', false);

    const boxes = harness.document.body.querySelectorAll('.cyb-widget-visibility-toggle');
    assert.equal(boxes.find((box) => box.dataset.widgetId === 'a').checked, false);
    assert.equal(boxes.find((box) => box.dataset.widgetId === 'b').checked, true,
        'other widgets keep their own state');
    assert.deepEqual(harness.widgetCalls, [],
        'syncing reflects a change that already happened; it does not re-issue it');
});

test('Cyberdeck Settings sub-tabs report the selection so a placed deck can restore it', (t) => {
    const harness = settingsHarness(t);
    const seen = [];

    const view = createSettingsView(harness.grid, {
        onTabChange: (tab) => seen.push(tab)
    });
    const tabs = view.querySelectorAll('.cyb-subtab');
    assert.deepEqual(tabs.map((tab) => tab.textContent),
        ['General', 'Keybinds', 'Hardware', 'Permissions', 'UI', 'Module Settings', 'Graphics']);
    assert.deepEqual(seen, ['general'], 'the default selection is reported once');
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true');

    tabs[4].dispatch('click');
    assert.deepEqual(seen, ['general', 'ui:general']);
    assert.equal(view.querySelectorAll('.cyb-subtab')[4].getAttribute('aria-selected'), 'true');

    // An unknown stored sub-tab falls back rather than rendering nothing.
    const restored = createSettingsView(harness.grid, { initialTab: 'nope' });
    assert.equal(restored.querySelectorAll('.cyb-subtab')[0].getAttribute('aria-selected'), 'true');

    const migrated = [];
    const oldSound = createSettingsView(harness.grid, {
        initialTab: 'sound',
        onTabChange: (tab) => migrated.push(tab)
    });
    assert.equal(oldSound.querySelectorAll('.cyb-subtab')[2].getAttribute('aria-selected'), 'true');
    assert.deepEqual(migrated, ['hardware']);
});

test('Permissions reflects denied access, opens the selected pane, and cleans up focus refresh', async (t) => {
    settingsHarness(t);
    const listeners = new Map();
    const opened = [];
    let camera = 'denied';
    const host = {
        gridDesktop: { systemPermissions: {
            status: async () => ({ supported: true, permissions: { camera } }),
            open: async (id) => opened.push(id)
        } },
        addEventListener: (event, handler) => listeners.set(event, handler),
        removeEventListener: (event, handler) => {
            if (listeners.get(event) === handler) listeners.delete(event);
        }
    };
    const pane = createPermissionsPane({ host });
    await pane._ready;
    const sections = pane.querySelectorAll('section');
    assert.equal(sections[0].children[2].textContent, 'Check in System Settings');
    assert.equal(sections[2].children[2].textContent, 'Not allowed');
    await sections[2].children[3].dispatch('click');
    assert.deepEqual(opened, ['camera']);
    camera = 'granted';
    await listeners.get('focus')();
    assert.equal(sections[2].children[2].textContent, 'Allowed');
    pane._dispose();
    assert.equal(listeners.size, 0);
});

test('Permissions does not update a disposed pane after an asynchronous check', async (t) => {
    settingsHarness(t);
    let resolve;
    const pane = createPermissionsPane({ host: { gridDesktop: { systemPermissions: {
        status: () => new Promise((done) => { resolve = done; })
    } } } });
    pane._dispose();
    resolve({ supported: true, permissions: { camera: 'granted' } });
    await pane._ready;
    assert.equal(pane.querySelectorAll('section')[2].children[2].textContent, 'Checking…');
});

test('Permissions explains browser limitations without enabling native shortcuts', async (t) => {
    settingsHarness(t);
    const pane = createPermissionsPane({ host: {} });
    await pane._ready;
    for (const section of pane.querySelectorAll('section')) {
        assert.equal(section.children[3].disabled, true);
        assert.equal(section.children[2].textContent, 'Unavailable in this environment');
    }
    pane._dispose();
});

// --- Settings → Keybinds and Settings → Sound ---

test('Keybinds is its own sub-tab, and General no longer carries the editor', async (t) => {
    const harness = settingsHarness(t, {
        bindings: [{ key: 'KeyC', action: 'toggleCyberdeck' }]
    });

    const general = createGeneralPane(harness.grid);
    await general._ready;
    assert.equal(general.querySelector('.cyb-keybinds'), null,
        'the key layout no longer sits behind every other preference');

    const keybinds = createKeybindsPane(harness.grid, {
        notify: (message) => harness.notifications.push(message)
    });
    assert.ok(keybinds.querySelector('.cyb-keybinds'), 'the editor moved here intact');
    assert.ok(keybinds.querySelector('.cyb-keybind-item'));
    // The sub-tab shell disposes the pane, so a pending capture has to be
    // reachable from it or the window listener outlives the tab.
    assert.equal(typeof keybinds._dispose, 'function');
});

test('Sound levels preview on drag and only commit on release', async (t) => {
    const harness = settingsHarness(t, {
        settings: { masterVolume: 1, mediaVolume: 0.5, voiceVolume: 1 }
    });

    const pane = createSoundPane(harness.grid);
    await pane._ready;
    await flush();

    const sliders = pane.querySelectorAll('.cyb-sound-slider');
    assert.deepEqual(sliders.map((slider) => slider.dataset.settingKey),
        ['masterVolume', 'mediaVolume', 'voiceVolume']);
    assert.equal(sliders[1].value, '50', 'a stored level is shown as a percentage');

    // Dragging is audible immediately but must not write on every frame.
    sliders[0].value = '30';
    sliders[0].dispatch('input');
    assert.deepEqual(harness.writes, [], 'a drag writes nothing');
    assert.deepEqual(harness.events.at(-1),
        { event: 'settings:changed', payload: { key: 'masterVolume', value: 0.3 } });

    sliders[0].dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'masterVolume', value: 0.3 }]);
    assert.deepEqual(harness.events.at(-1),
        { event: 'settings:changed', payload: { key: 'masterVolume', value: 0.3 } });
});

test('Sound offers the audio devices it can see and keeps one it cannot', async (t) => {
    const harness = settingsHarness(t, {
        settings: { audioInputDeviceId: 'unplugged-mic', audioOutputDeviceId: 'speakers-b' },
        audioDevices: [
            { deviceId: 'mic-a', kind: 'audioinput', label: 'Headset' },
            { deviceId: 'speakers-a', kind: 'audiooutput', label: 'Display' },
            { deviceId: 'speakers-b', kind: 'audiooutput', label: 'Desk speakers' },
            { deviceId: 'cam-a', kind: 'videoinput', label: 'Webcam' }
        ]
    });

    const pane = createSoundPane(harness.grid);
    await pane._ready;
    await flush();

    const [input, output] = pane.querySelectorAll('.cyb-sound-device');
    assert.deepEqual(input.children.map((option) => option.textContent),
        ['System default', 'Headset', 'Previously chosen device (not connected)'],
        'a microphone that is gone is named rather than silently dropped');
    assert.equal(input.value, 'unplugged-mic');
    assert.deepEqual(output.children.map((option) => option.textContent),
        ['System default', 'Display', 'Desk speakers'],
        'cameras are not speakers');
    assert.equal(output.value, 'speakers-b');
    assert.equal(output.disabled, false);

    output.value = 'speakers-a';
    output.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'audioOutputDeviceId', value: 'speakers-a' }]);
});

test('Hardware offers cameras and stops its local preview when the pane closes', async (t) => {
    const harness = settingsHarness(t, {
        settings: { [CAMERA_INPUT_DEVICE_SETTING]: 'cam-b' },
        cameraAvailable: true,
        audioDevices: [
            { deviceId: 'cam-a', kind: 'videoinput', label: 'Built-in camera' },
            { deviceId: 'cam-b', kind: 'videoinput', label: 'Desk camera' }
        ]
    });
    const pane = createSoundPane(harness.grid);
    await pane._ready;
    await flush();

    assert.deepEqual(
        pane.querySelectorAll('.cyb-hardware-group-heading').map((heading) => heading.textContent),
        ['Controllers & Input Devices', 'Sound', 'Camera']
    );
    const camera = pane.querySelectorAll('.cyb-sound-device')
        .find((select) => select.dataset.settingKey === CAMERA_INPUT_DEVICE_SETTING);
    assert.equal(camera.value, 'cam-b');
    assert.deepEqual(camera.children.map((option) => option.textContent),
        ['System default', 'Built-in camera', 'Desk camera']);

    const testButton = pane.querySelector('.cyb-hardware-camera-test');
    assert.equal(testButton.disabled, false);
    testButton.dispatch('click');
    await flush();
    assert.deepEqual(harness.cameraCalls, [{
        audio: false,
        video: { deviceId: { exact: 'cam-b' } }
    }]);
    assert.equal(testButton.textContent, 'Stop camera test');
    assert.equal(harness.cameraTracks[0].stopped, false);

    pane._dispose();
    assert.equal(harness.cameraTracks[0].stopped, true);
    assert.equal(pane.querySelector('.cyb-hardware-camera-preview').hidden, true);
});

test('Hardware lists every controller and edits its axes and action buttons', async (t) => {
    const device = {
        id: 'gamepad:0',
        hardwareId: 'Desk Controller',
        name: 'Desk Controller',
        type: 'gamepad',
        mapping: 'standard',
        mappingKey: 'gamepad:desk',
        connected: true,
        builtIn: true,
        owner: null,
        axes: [
            { id: 'axis:0', label: 'Left stick horizontal' },
            { id: 'axis:1', label: 'Left stick vertical' }
        ],
        buttons: [
            { id: 'button:0', label: 'Bottom face button' },
            { id: 'button:1', label: 'Right face button' }
        ]
    };
    const profile = {
        key: 'gamepad:desk',
        customized: false,
        mapping: {
            version: 1,
            axes: [
                { target: 'move-x', invert: false, deadzone: 0.15 },
                { target: 'move-y', invert: true, deadzone: 0.15 }
            ],
            buttons: ['up', 'down']
        }
    };
    const harness = settingsHarness(t, {
        inputDevices: [device],
        deviceMappings: { 'gamepad:0': profile },
        actions: ['up', 'down', 'toggleHelp']
    });
    const pane = createSoundPane(harness.grid, {
        notify: (message) => harness.notifications.push(message)
    });
    await pane._ready;
    await flush();

    const card = pane.querySelector('.cyb-input-device-card');
    assert.equal(card.dataset.deviceId, 'gamepad:0');
    assert.equal(card.querySelector('.cyb-input-device-name').textContent, 'Desk Controller');
    assert.match(card.querySelector('.cyb-input-device-meta').textContent, /standard layout/);
    const axes = card.querySelectorAll('.cyb-input-device-axis');
    assert.deepEqual(axes.map((select) => select.value), ['move-x:0', 'move-y:1']);
    const buttons = card.querySelectorAll('.cyb-input-device-button');
    assert.deepEqual(buttons.map((select) => select.value), ['up', 'down']);

    harness.grid.modules.emit('module:loaded', { id: 'core.voice' });
    assert.equal(pane.querySelector('.cyb-input-device-card'), card,
        'unrelated module lifecycle events do not rebuild the mapping UI');
    harness.grid.modules.emit('module:reloaded', { id: 'core.input' });
    assert.notEqual(pane.querySelector('.cyb-input-device-card'), card,
        'a core.input replacement refreshes the mapping UI');

    const reloadedAxes = pane.querySelectorAll('.cyb-input-device-axis');
    reloadedAxes[0].value = 'look-x:1';
    reloadedAxes[0].dispatch('change');
    assert.deepEqual(harness.bindingCalls.at(-1), {
        op: 'set-device-mapping',
        deviceId: 'gamepad:0',
        mapping: {
            version: 1,
            axes: [
                { target: 'look-x', invert: true, deadzone: 0.15 },
                { target: 'move-y', invert: true, deadzone: 0.15 }
            ],
            buttons: ['up', 'down']
        }
    });

    const remappedButton = pane.querySelectorAll('.cyb-input-device-button')[0];
    remappedButton.value = 'toggleHelp';
    remappedButton.dispatch('change');
    assert.equal(harness.bindingCalls.at(-1).mapping.buttons[0], 'toggleHelp');

    const reset = pane.querySelector('.cyb-input-device-reset');
    assert.equal(reset.disabled, false);
    reset.dispatch('click');
    assert.deepEqual(harness.bindingCalls.at(-1), {
        op: 'reset-device-mapping',
        deviceId: 'gamepad:0'
    });
    assert.match(harness.notifications.at(-1), /mapping reset/);
});

test('Hardware explains gamepad availability before any device is exposed', async (t) => {
    const unsupported = settingsHarness(t, { gamepadSupported: false });
    const pane = createSoundPane(unsupported.grid);
    await pane._ready;
    await flush();
    assert.match(pane.querySelector('.cyb-input-device-empty').textContent,
        /cannot read browser gamepads/);
});

test('Hardware stops a camera stream that resolves after its pane closes', async (t) => {
    const harness = settingsHarness(t, {
        cameraAvailable: true,
        cameraDeferred: true,
        audioDevices: [{ deviceId: 'cam-a', kind: 'videoinput', label: 'Camera' }]
    });
    const pane = createSoundPane(harness.grid);
    await pane._ready;
    await flush();

    pane.querySelector('.cyb-hardware-camera-test').dispatch('click');
    await flush();
    assert.equal(harness.cameraCalls.length, 1);
    assert.equal(harness.cameraTracks.length, 0);

    pane._dispose();
    harness.releaseCamera();
    await flush();

    assert.equal(harness.cameraTracks.length, 1);
    assert.equal(harness.cameraTracks[0].stopped, true);
    assert.equal(pane.querySelector('.cyb-hardware-camera-preview').srcObject, null);
});

test('Sound says so when this build cannot pick an output device', async (t) => {
    const harness = settingsHarness(t, {
        audioDevices: [{ deviceId: 'speakers-a', kind: 'audiooutput', label: 'Display' }],
        canSelectOutputDevice: false
    });

    const pane = createSoundPane(harness.grid);
    await pane._ready;
    await flush();

    const [, output] = pane.querySelectorAll('.cyb-sound-device');
    assert.equal(output.disabled, true, 'a control that cannot work is not offered as if it could');
    assert.match(pane.querySelector('.cyb-sound-devices-note').textContent,
        /cannot choose an output device/);
});

test('Push to talk names its key, or says there is none', async (t) => {
    const unbound = settingsHarness(t, {
        settings: { voiceTransmitMode: 'push-to-talk' },
        bindings: [{ key: 'KeyC', action: 'toggleCyberdeck' }]
    });

    const pane = createSoundPane(unbound.grid);
    await pane._ready;
    await flush();

    assert.equal(pane.querySelector('.cyb-sound-transmit-mode').value, 'push-to-talk');
    assert.match(pane.querySelector('.cyb-sound-ptt-key').textContent,
        /No push-to-talk key is set yet/,
        'a mode with no key has to say where talking is still possible from');
    assert.match(pane.querySelector('.cyb-sound-ptt-key').textContent,
        /round microphone button/);

    const bound = settingsHarness(t, {
        settings: { voiceTransmitMode: 'push-to-talk' },
        bindings: [{ key: 'KeyV', action: 'pushToTalk' }]
    });
    const boundPane = createSoundPane(bound.grid);
    await boundPane._ready;
    await flush();
    assert.match(boundPane.querySelector('.cyb-sound-ptt-key').textContent, /Hold V/);
});

test('Switching to push to talk with no key bound warns instead of going quiet', async (t) => {
    const harness = settingsHarness(t, {
        bindings: [{ key: 'KeyC', action: 'toggleCyberdeck' }]
    });

    const pane = createSoundPane(harness.grid, {
        notify: (message) => harness.notifications.push(message)
    });
    await pane._ready;
    await flush();

    const mode = pane.querySelector('.cyb-sound-transmit-mode');
    assert.equal(mode.value, 'voice-activity', 'voice activation is the default');
    assert.equal(pane.querySelector('.cyb-sound-ptt-key').hidden, true,
        'the key line is only relevant in push-to-talk');

    mode.value = 'push-to-talk';
    mode.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'voiceTransmitMode', value: 'push-to-talk' }]);
    assert.match(harness.notifications.at(-1), /bind a key in Settings/);
    assert.equal(pane.querySelector('.cyb-sound-ptt-key').hidden, false);
});

test('The Sound microphone toggle turns the microphone on and reports a refusal', async (t) => {
    const harness = settingsHarness(t);
    const pane = createSoundPane(harness.grid, {
        notify: (message) => harness.notifications.push(message)
    });
    await pane._ready;
    await flush();

    const box = pane.querySelector('.cyb-sound-mic-toggle');
    assert.equal(box.checked, false);
    box.checked = true;
    box.dispatch('change');
    await flush();
    assert.deepEqual(harness.voiceCalls, [{ op: 'enable' }]);

    box.checked = false;
    box.dispatch('change');
    await flush();
    assert.deepEqual(harness.voiceCalls.at(-1), { op: 'disable' });

    const refused = settingsHarness(t, { microphoneError: 'Permission denied' });
    const refusedPane = createSoundPane(refused.grid, {
        notify: (message) => refused.notifications.push(message)
    });
    await refusedPane._ready;
    await flush();
    const refusedBox = refusedPane.querySelector('.cyb-sound-mic-toggle');
    refusedBox.checked = true;
    refusedBox.dispatch('change');
    await flush();
    assert.equal(refusedBox.checked, false, 'the toggle does not claim a microphone it never got');
    assert.match(refused.notifications.at(-1), /Permission denied/);
});

test('The Sound microphone toggle waits for core.voice instead of giving up', async (t) => {
    // core.ui loads before core.voice, so a pane built early finds no module
    // at all; a one-time lookup would leave the control dead for its lifetime.
    const harness = settingsHarness(t, { voiceLoaded: false });
    const pane = createSoundPane(harness.grid);
    await pane._ready;
    await flush();

    const box = pane.querySelector('.cyb-sound-mic-toggle');
    assert.equal(box.disabled, true);
    assert.match(box.title, /unavailable/);

    harness.loadVoice();
    assert.equal(box.disabled, false, 'the control comes alive when the module does');
    assert.equal(box.title, '');

    // And it follows the microphone however it was turned on — the round
    // push-to-talk button drives the same state.
    harness.setMicrophoneEnabled(true);
    assert.equal(box.checked, true);
    harness.setMicrophoneEnabled(false);
    assert.equal(box.checked, false);

    // Disposing the pane releases what it subscribed to.
    pane._dispose();
    harness.setMicrophoneEnabled(true);
    assert.equal(box.checked, false, 'a disposed pane stops listening');
});

test('Sound settings normalize into the two levels anything is actually played at', () => {
    const preferences = readSoundPreferences({
        masterVolume: 0.5,
        mediaVolume: 4,          // out of range
        voiceVolume: 'loud',     // not a number
        audioInputDeviceId: '  mic-a  ',
        audioOutputDeviceId: 42,
        voiceTransmitMode: 'shout'
    });
    assert.equal(preferences.mediaVolume, 1, 'levels clamp rather than boost');
    assert.equal(preferences.voiceVolume, 1);
    assert.equal(preferences.audioInputDeviceId, 'mic-a');
    assert.equal(preferences.audioOutputDeviceId, '', 'a nonsense device id means system default');
    assert.equal(preferences.voiceTransmitMode, 'voice-activity');
    assert.equal(mediaOutputLevel(preferences), 0.5, 'master multiplies the category');
    assert.equal(voiceOutputLevel(preferences), 0.5);
    assert.equal(volumeToPercent(0.375), 38);
    assert.deepEqual(describeDevices([{ deviceId: 'a', kind: 'audioinput', label: '' }], 'audioinput'),
        [{ deviceId: 'a', label: 'Microphone 1' }],
        'a device with no label yet is still selectable');
});

test('A device level re-scales live media without erasing the authored level', () => {
    const video = { volume: 1 };
    applyMediaElementVolume(video, 0.5);
    assert.equal(video.volume, 0.5);

    setMediaVolume(0.5);
    assert.equal(video.volume, 0.25, 'the space keeps its mix; the device scales it');

    // A level the owner writes while the device is turned down still lands
    // scaled, rather than jumping back to full.
    applyMediaElementVolume(video, 1);
    assert.equal(video.volume, 0.5);

    setMediaVolume(1);
    assert.equal(video.volume, 1);
});

test('Module Settings renders registered sections and says so when there are none', (t) => {
    const harness = settingsHarness(t);
    const empty = createModuleSettingsPane(harness.grid);
    assert.match(empty.querySelector('.cyb-mod-empty').textContent,
        /No installed module has added settings/);

    const registry = new SettingsRegistry(harness.grid);
    registry.init();
    harness.grid._settingsRegistry = registry;

    const dispose = registry.registerSection({
        id: 'ext.demo:options',
        label: 'Demo Options',
        description: 'Anything the module wants',
        render: (container) => {
            const row = harness.document.createElement('div');
            row.className = 'demo-row';
            row.textContent = 'demo control';
            container.appendChild(row);
        }
    }, { owner: 'ext.demo' });

    const pane = createModuleSettingsPane(harness.grid);
    const heading = pane.querySelector('.cyb-settings-heading');
    assert.equal(heading.children[0].dataset.icon, 'settings');
    assert.match(heading.children.at(-1).textContent, /Demo Options/);
    assert.equal(pane.querySelector('.demo-row').textContent, 'demo control');
    assert.equal(pane.querySelector('.cyb-settings-module-body').dataset.settingsSection,
        'ext.demo:options');

    dispose();
    assert.match(createModuleSettingsPane(harness.grid).querySelector('.cyb-mod-empty').textContent,
        /No installed module has added settings/);
});

test('A settings section that throws is contained to its own block', (t) => {
    const harness = settingsHarness(t);
    const registry = new SettingsRegistry(harness.grid);
    registry.init();
    harness.grid._settingsRegistry = registry;

    registry.registerSection({
        id: 'ext.broken:options',
        label: 'Broken',
        render: () => { throw new Error('bad builder'); }
    }, { owner: 'ext.broken' });
    registry.registerSection({
        id: 'ext.fine:options',
        label: 'Fine',
        render: (container) => { container.textContent = 'still here'; }
    }, { owner: 'ext.fine' });

    const pane = createModuleSettingsPane(harness.grid);
    const bodies = pane.querySelectorAll('.cyb-settings-module-body');
    assert.match(bodies[0].textContent, /Broken could not be displayed: bad builder/);
    assert.equal(bodies[1].textContent, 'still here');
});

test('System sections render in the System pane and stay out of Module Settings', (t) => {
    const harness = settingsHarness(t);
    const registry = new SettingsRegistry(harness.grid);
    registry.init();
    harness.grid._settingsRegistry = registry;

    registry.registerSection({
        id: 'core.update:updates',
        label: 'Updates',
        icon: '⬆️',
        order: 400,
        system: true,
        render: (container) => { container.textContent = 'update controls'; }
    }, { owner: 'core.update' });
    registry.registerSection({
        id: 'ext.demo:options',
        label: 'Demo Options',
        render: (container) => { container.textContent = 'demo control'; }
    }, { owner: 'ext.demo' });
    registry.registerSection({
        id: 'core.legacy:migrations',
        label: 'Legacy Data',
        data: true,
        render: (container) => { container.textContent = 'legacy controls'; }
    }, { owner: 'core.legacy' });

    const systemPane = createSystemPane(harness.grid);
    const systemBodies = systemPane.querySelectorAll('.cyb-settings-module-body');
    assert.equal(systemBodies.length, 1, 'only system sections belong to the System tab');
    assert.equal(systemBodies[0].dataset.settingsSection, 'core.update:updates');
    assert.equal(systemBodies[0].textContent, 'update controls');

    const modulesPane = createModuleSettingsPane(harness.grid);
    const moduleBodies = modulesPane.querySelectorAll('.cyb-settings-module-body');
    assert.equal(moduleBodies.length, 1, 'system sections leave Module Settings');
    assert.equal(moduleBodies[0].dataset.settingsSection, 'ext.demo:options');

    registry.unregisterSection('core.update:updates');
    const aboutOnly = createSystemPane(harness.grid);
    assert.deepEqual(
        aboutOnly.querySelector('.cyb-system-subtabs')
            .querySelectorAll('.cyb-subtab')
            .map((tab) => tab.textContent),
        ['About']
    );
    assert.equal(aboutOnly.querySelector('.cyb-about-version').textContent, `Version ${GRID_VERSION}`);
    assert.equal(aboutOnly.querySelector('.cyb-about-maker').textContent, 'Made by The Curious Nerd');
    assert.equal(aboutOnly.querySelector('.cyb-about-brand').textContent, GRID_PRODUCT_NAME);
});

test('Cyberdeck About opens the live Help page and releases its button on disposal', (t) => {
    const { grid } = settingsHarness(t);
    const messages = [];
    const pane = createSystemPane(grid, { notify: message => messages.push(message) });
    const button = pane.querySelector('.cyb-about-help');
    assert.equal(button.type, 'button');
    assert.equal(button.textContent, 'Open About in Help');
    const opened = [];
    const api = grid.modules.get('core.ui').api;
    api.openHelpPage = page => { opened.push(page); return true; };
    button.click();
    assert.deepEqual(opened, ['about']);
    assert.deepEqual(messages, []);
    delete api.openHelpPage;
    button.click();
    assert.equal(messages.length, 1);
    pane._dispose();
    button.click();
    assert.equal(messages.length, 1);
});

test('System maintenance sections are keyboard-ready sub-tabs with one active task', (t) => {
    const harness = settingsHarness(t);
    const registry = new SettingsRegistry(harness.grid);
    registry.init();
    harness.grid._settingsRegistry = registry;

    let disposedUpdates = 0;
    let disposedLegacy = 0;
    registry.registerSection({
        id: 'core.update:updates',
        label: 'Updates',
        description: 'Keep Grid current',
        icon: '⬆️',
        order: 400,
        system: true,
        render: (container) => {
            container.textContent = 'update controls';
            return () => { disposedUpdates++; };
        }
    }, { owner: 'core.update' });
    registry.registerSection({
        id: 'core.legacy:migrations',
        label: 'Legacy Data',
        description: 'Move old data forward',
        icon: '🧳',
        order: 410,
        system: true,
        render: (container) => {
            container.textContent = 'legacy controls';
            return () => { disposedLegacy++; };
        }
    }, { owner: 'core.legacy' });

    const selected = [];
    const pane = createSystemPane(harness.grid, {
        initialTab: 'core.legacy:migrations',
        onTabChange: (id) => selected.push(id)
    });
    const tabs = pane.querySelector('.cyb-system-subtabs').querySelectorAll('.cyb-subtab');
    assert.deepEqual(tabs.map((tab) => tab.textContent), ['Updates', 'Legacy Data', 'About']);
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
    assert.deepEqual(selected, ['core.legacy:migrations']);
    assert.equal(pane.querySelectorAll('.cyb-settings-module-body').length, 1,
        'inactive maintenance tasks do not remain stacked below the active one');
    assert.equal(pane.querySelector('.cyb-settings-module-body').dataset.settingsSection,
        'core.legacy:migrations');
    assert.equal(pane.querySelector('.cyb-settings-owner'), null,
        'Grid-owned maintenance does not repeat generic module attribution');

    tabs[2].dispatch('click');
    assert.equal(disposedLegacy, 1, 'opening About tears down the active maintenance task');
    assert.equal(pane.querySelector('.cyb-about-version').textContent, `Version ${GRID_VERSION}`);
    assert.equal(pane.querySelector('.cyb-about-maker').textContent, `Made by ${GRID_AUTHOR}`);

    tabs[0].dispatch('click');
    assert.equal(pane.querySelector('.cyb-settings-module-body').dataset.settingsSection,
        'core.update:updates');
    assert.deepEqual(selected, [
        'core.legacy:migrations',
        'core.ui:about',
        'core.update:updates'
    ]);

    const event = tabs[0].dispatch('keydown', { key: 'ArrowRight' });
    assert.equal(event.defaultPrevented, true);
    assert.equal(pane.querySelector('.cyb-settings-module-body').dataset.settingsSection,
        'core.legacy:migrations');
    assert.equal(disposedUpdates, 1);

    pane._dispose();
    assert.equal(disposedLegacy, 2, 'closing the pane releases the active task');

    const fallback = createSystemPane(harness.grid, { initialTab: 'missing' });
    assert.equal(fallback.querySelector('.cyb-settings-module-body').dataset.settingsSection,
        'core.update:updates', 'unknown saved selections fall back to the first task');
    fallback._dispose();
});

test('The Cyberdeck System tab lists in the strip, renders system sections, and disposes them', (t) => {
    const harness = createHarness(t);
    const registry = new SettingsRegistry(harness.grid);
    registry.init();
    const baseGet = harness.grid.modules.get;
    harness.grid.modules.get = (id) => id === 'core.ui'
        ? { settingsRegistry: registry, api: {} }
        : baseGet(id);

    let disposed = 0;
    registry.registerSection({
        id: 'core.update:updates',
        label: 'Updates',
        system: true,
        render: (container) => {
            container.textContent = 'update controls';
            return () => { disposed++; };
        }
    }, { owner: 'core.update' });

    const root = harness.document.createElement('div');
    root.className = 'cyb-root';
    root._cyb = { user: 'me', tab: 'system', privateTabs: true };
    harness.cyberdeck._resolveUser = () => ({
        isSelf: true, key: 'me', name: 'Me', profile: {}, presence: null, online: true
    });
    harness.cyberdeck._render(root);

    const tabs = root.querySelectorAll('.cyb-tab');
    assert.ok(tabs.some((tab) => tab.children.at(-1)?.textContent === 'System'),
        'the private deck offers a System tab');
    const body = root.querySelector('.cyb-settings-module-body');
    assert.equal(body.dataset.settingsSection, 'core.update:updates');
    assert.equal(body.textContent, 'update controls');
    assert.equal(typeof root.querySelector('.cyb-system')._disposeSystemView, 'function',
        'the pane hands its teardown to every deck dispose path');

    harness.cyberdeck._render(root);
    assert.equal(disposed, 1, 'a re-render releases the previous pane\'s section teardown');
});

test('the deck tab strip scrolls under the wheel once the window is too narrow', (t) => {
    const harness = createHarness(t);
    const root = harness.document.createElement('div');
    root.className = 'cyb-root';
    root._cyb = { user: 'me', tab: 'profile', privateTabs: true };
    harness.cyberdeck._resolveUser = () => ({
        isSelf: true, key: 'me', name: 'Me', profile: {}, presence: null, online: true
    });
    harness.cyberdeck._renderProfilePane = () => {};
    harness.cyberdeck._render(root);

    const strip = root.querySelector('.cyb-tabs');
    strip.scrollWidth = 520;
    strip.clientWidth = 260;
    strip.scrollLeft = 0;

    const event = strip.dispatch('wheel', { deltaX: 0, deltaY: 120, deltaMode: 0 });

    assert.equal(strip.scrollLeft, 120,
        'a resized deck reaches its clipped tabs without dragging the scrollbar');
    assert.equal(event.defaultPrevented, true,
        'the pane below does not scroll at the same time');

    harness.cyberdeck._render(root);

    assert.equal(root.querySelector('.cyb-tabs').scrollLeft, 120,
        'a re-render rebuilds the strip without dropping the offset');
});

test('Settings sections survive a core.ui reload and leave with their module', (t) => {
    const unloadListeners = new Set();
    const emitted = [];
    const grid = {
        modules: {
            get: () => null,
            on: (event, listener) => {
                if (event === 'module:unloaded') unloadListeners.add(listener);
            },
            off: (event, listener) => unloadListeners.delete(listener),
            emit: (event, payload) => emitted.push({ event, payload })
        }
    };

    const registry = new SettingsRegistry(grid);
    registry.init();
    const section = {
        id: 'ext.demo:options',
        label: 'Demo',
        data: true,
        render: () => {}
    };
    registry.registerSection(section, { owner: 'ext.demo' });
    assert.deepEqual(emitted.at(-1), {
        event: 'settings:sections-changed',
        payload: { type: 'registered', id: 'ext.demo:options', owner: 'ext.demo' }
    });

    // core.ui hot reload: the module never re-registers, so the entry must ride
    // across on captured state.
    const carried = registry.captureState();
    registry.destroy();
    const reloaded = new SettingsRegistry(grid);
    reloaded.init(carried);
    assert.deepEqual(reloaded.listSummaries().map((entry) => entry.id), ['ext.demo:options']);
    assert.equal(reloaded.listSummaries()[0].data, true,
        'public summaries preserve the Data-page classification');

    // The owning module unloading takes its section with it.
    for (const listener of unloadListeners) listener({ id: 'ext.demo' });
    assert.deepEqual(reloaded.listSections(), []);
});

test('Settings sections require an owner and a usable definition', (t) => {
    const harness = settingsHarness(t);
    const registry = new SettingsRegistry(harness.grid);
    registry.init();

    assert.throws(() => registry.registerSection(
        { id: 'ext.demo:options', label: 'Demo', render: () => {} }),
    /require an exact owner module id/);
    assert.throws(() => registry.registerSection(
        { id: 'ext.demo:options', label: 'Demo' }, { owner: 'ext.demo' }),
    /requires a render/);
    assert.throws(() => registry.registerSection(
        { id: 'Ext.Demo', label: 'Demo', render: () => {} }, { owner: 'ext.demo' }),
    /section ids must be lowercase/);
    assert.throws(() => registry.registerSection(
        { id: 'ext.demo:options', label: 'Demo', render: () => {} }, { owner: 'core.ui' }),
    /reserved/);

    registry.registerSection(
        { id: 'ext.demo:options', label: 'First', render: () => {} }, { owner: 'ext.demo' });
    assert.equal(registry.registerSection(
        { id: 'ext.demo:options', label: 'Second', render: () => {} }, { owner: 'ext.other' }),
    null, 'a second owner cannot silently take over a section id');
    assert.equal(registry.getSection('ext.demo:options').label, 'First');
    registry.registerSection({
        id: 'ext.demo:unknown-icon',
        label: 'Unknown icon',
        icon: 'grid:not-an-icon',
        render: () => {}
    }, { owner: 'ext.demo' });
    assert.equal(registry.getSection('ext.demo:unknown-icon').icon, 'grid:settings');
});

function moduleActionsGrid() {
    const unloadListeners = new Set();
    const emitted = [];
    const notifications = [];
    const states = new Map();
    const grid = {
        modules: {
            get: (id) => id === 'core.ui'
                ? { api: { showNotification: (text) => notifications.push(text) } }
                : null,
            getState: (id) => states.get(id),
            on: (event, listener) => {
                if (event === 'module:unloaded') unloadListeners.add(listener);
            },
            off: (event, listener) => unloadListeners.delete(listener),
            emit: (event, payload) => emitted.push({ event, payload })
        }
    };
    return { grid, unloadListeners, emitted, notifications, states };
}

test('Module actions survive a core.ui reload, gate on an active owner, and leave with their module', (t) => {
    const { grid, unloadListeners, emitted, states } = moduleActionsGrid(t);
    states.set('ext.demo', 'active');

    const registry = new ModuleActionsRegistry(grid);
    registry.init();
    let runs = 0;
    registry.registerAction({
        id: 'ext.demo:open',
        label: 'Open Demo',
        primary: true,
        run: () => { runs++; }
    }, { owner: 'ext.demo' });
    assert.deepEqual(emitted.at(-1), {
        event: 'module-actions:changed',
        payload: { type: 'registered', id: 'ext.demo:open', owner: 'ext.demo' }
    });

    assert.equal(registry.runAction('ext.demo:open'), true);
    assert.equal(runs, 1);

    // Disable keeps the registration but must refuse to run it.
    states.set('ext.demo', 'disabled');
    assert.equal(registry.runAction('ext.demo:open'), false);
    assert.equal(runs, 1);
    states.set('ext.demo', 'active');

    // core.ui hot reload: the module never re-registers, so the entry must
    // ride across on captured state and stay runnable.
    const carried = registry.captureState();
    registry.destroy();
    const reloaded = new ModuleActionsRegistry(grid);
    reloaded.init(carried);
    assert.deepEqual(reloaded.listSummaries().map((action) => action.id), ['ext.demo:open']);
    assert.equal(reloaded.runAction('ext.demo:open'), true);
    assert.equal(runs, 2);

    // The owning module unloading takes its actions with it.
    for (const listener of unloadListeners) listener({ id: 'ext.demo' });
    assert.deepEqual(reloaded.listActions(), []);
    assert.equal(reloaded.runAction('ext.demo:open'), false);
});

test('Module actions require an owner and a usable definition, and sort primary first', (t) => {
    const { grid } = moduleActionsGrid(t);
    const registry = new ModuleActionsRegistry(grid);
    registry.init();

    assert.throws(() => registry.registerAction(
        { id: 'ext.demo:open', label: 'Open', run: () => {} }),
    /require an exact owner module id/);
    assert.throws(() => registry.registerAction(
        { id: 'ext.demo:open', label: 'Open' }, { owner: 'ext.demo' }),
    /requires a run/);
    assert.throws(() => registry.registerAction(
        { id: 'ext.demo:open', run: () => {} }, { owner: 'ext.demo' }),
    /requires a label/);
    assert.throws(() => registry.registerAction(
        { id: 'Ext.Demo', label: 'Open', run: () => {} }, { owner: 'ext.demo' }),
    /action ids must be lowercase/);
    assert.throws(() => registry.registerAction(
        { id: 'ext.demo:open', label: 'Open', run: () => {} }, { owner: 'core.ui' }),
    /reserved/);

    registry.registerAction(
        { id: 'ext.demo:open', label: 'First', run: () => {} }, { owner: 'ext.demo' });
    assert.equal(registry.registerAction(
        { id: 'ext.demo:open', label: 'Second', run: () => {} }, { owner: 'ext.other' }),
    null, 'a second owner cannot silently take over an action id');
    assert.equal(registry.getAction('ext.demo:open').label, 'First');

    // The primary action leads regardless of order, so the deck's launch
    // button is always the module's headline entry.
    registry.registerAction(
        { id: 'ext.demo:early', label: 'Early', order: 1, run: () => {} },
        { owner: 'ext.demo' });
    registry.registerAction(
        { id: 'ext.demo:main', label: 'Main', primary: true, run: () => {} },
        { owner: 'ext.demo' });
    assert.deepEqual(registry.listActions().map((action) => action.id),
        ['ext.demo:main', 'ext.demo:early', 'ext.demo:open']);
    registry.registerAction({
        id: 'ext.demo:unknown-icon',
        label: 'Unknown icon',
        icon: 'grid:not-an-icon',
        run: () => {}
    }, { owner: 'ext.demo' });
    assert.equal(registry.getAction('ext.demo:unknown-icon').icon, 'grid:sparkles');
});

test('Module actions are bounded per owner at registration and carry-over, never trimmed at render', (t) => {
    const { grid } = moduleActionsGrid(t);
    const registry = new ModuleActionsRegistry(grid);
    registry.init();

    for (let i = 0; i < MAX_ACTIONS_PER_OWNER; i++) {
        assert.equal(typeof registry.registerAction(
            { id: `ext.demo:a${i}`, label: `A${i}`, run: () => {} },
            { owner: 'ext.demo' }), 'function');
    }
    assert.equal(registry.registerAction(
        { id: 'ext.demo:overflow', label: 'Too many', run: () => {} },
        { owner: 'ext.demo' }),
    null, 'the registration past the bound is refused, not trimmed later');
    // Replacing an already-registered id does not grow the count and stays
    // allowed at the bound; another owner has its own budget.
    assert.equal(typeof registry.registerAction(
        { id: 'ext.demo:a0', label: 'A0 again', run: () => {} },
        { owner: 'ext.demo' }), 'function');
    assert.equal(typeof registry.registerAction(
        { id: 'ext.other:open', label: 'Other', run: () => {} },
        { owner: 'ext.other' }), 'function');

    // A carried state written before the bound existed is re-checked on init.
    const carried = registry.captureState();
    carried.set('ext.demo:smuggled', {
        action: Object.freeze({
            id: 'ext.demo:smuggled', label: 'Smuggled', description: '',
            icon: '⚡', order: 1000, primary: false, run: () => {}, owner: 'ext.demo'
        }),
        owner: 'ext.demo'
    });
    const reloaded = new ModuleActionsRegistry(grid);
    reloaded.init(carried);
    assert.equal(reloaded.listActions()
        .filter((action) => action.owner === 'ext.demo').length, MAX_ACTIONS_PER_OWNER);
    assert.equal(reloaded.getAction('ext.demo:smuggled'), null);
    assert.equal(reloaded.getAction('ext.other:open')?.label, 'Other');
});

test('A module action that throws or rejects is contained and reported', async (t) => {
    const { grid, notifications, states } = moduleActionsGrid(t);
    states.set('ext.demo', 'active');
    const registry = new ModuleActionsRegistry(grid);
    registry.init();

    registry.registerAction({
        id: 'ext.demo:sync',
        label: 'Sync Boom',
        run: () => { throw new Error('sync failure'); }
    }, { owner: 'ext.demo' });
    registry.registerAction({
        id: 'ext.demo:async',
        label: 'Async Boom',
        run: async () => { throw new Error('async failure'); }
    }, { owner: 'ext.demo' });

    assert.equal(registry.runAction('ext.demo:sync'), true,
        'the action existed and was invoked; the failure is contained');
    assert.ok(notifications.some((text) => /Sync Boom failed: sync failure/.test(text)));

    assert.equal(registry.runAction('ext.demo:async'), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(notifications.some((text) => /Async Boom failed: async failure/.test(text)));
});

test('Escape menu exposes session actions and gates profile deletion on the exact display name', async (t) => {
    const harness = createHarness(t);
    const exits = [];
    const deletions = [];
    harness.grid.profileManager = {
        getSession: () => ({ profile: { name: 'Local User' } }),
        exitSession: async (action) => exits.push(action),
        deleteCurrentProfile: async (name) => deletions.push(name)
    };
    const menu = new MainMenu(harness.grid);
    const section = menu._createProfileSessionPanel();
    menu.container = harness.document.createElement('div');
    menu.container.appendChild(section);

    assert.equal(section.querySelector('.mm-profile-name').textContent, 'Local User');
    assert.deepEqual(
        section.querySelectorAll('.mm-profile-action').map((button) => button.textContent),
        ['Switch Profile', 'Make New Profile', 'Lock Profile', 'Delete Profile']
    );
    await menu._handleProfileAction('create');
    assert.deepEqual(exits, ['create']);

    section.querySelectorAll('.mm-profile-action')[3].click();
    const confirmation = section.querySelector('.mm-delete-confirmation');
    const input = confirmation.querySelector('.mm-delete-input');
    const yes = confirmation.querySelector('.mm-delete-yes');
    assert.equal(confirmation.hidden, false);
    assert.equal(confirmation.querySelector('.mm-delete-profile-name').textContent, 'Local User');
    assert.equal(yes.disabled, true);

    input.value = 'local user';
    input.oninput();
    assert.equal(yes.disabled, true, 'display-name matching is case sensitive');
    input.value = 'Local User';
    input.oninput();
    assert.equal(yes.disabled, false);
    await yes.onclick();
    assert.deepEqual(deletions, ['Local User']);
});

test('Escape menu keeps the profile session and shortcuts', (t) => {
    const harness = createHarness(t);
    harness.grid.profileManager = { getSession: () => ({ profile: { name: 'Local User' } }) };
    const menu = new MainMenu(harness.grid);
    menu.injectStyles = () => {};
    menu.createInterface();

    assert.equal(menu.container.querySelector('.mm-logo').textContent, 'GRID ZERO');
    assert.equal(menu.container.querySelectorAll('.mm-nav-item').length, 0,
        'the Spaces, Keybinds, and Settings tabs are gone');
    assert.equal(menu.container.querySelectorAll('.mm-profile-action').length, 4);
    for (const moved of [
        'renderSettingsContent', 'renderKeybindsContent', 'renderSpacesContent', 'switchTab'
    ]) {
        assert.equal(menu[moved], undefined, `${moved} moved to the Cyberdeck`);
    }
    assert.match(menu.container.querySelector('.mm-hint').textContent, /Cyberdeck/,
        'the menu says where the moved surfaces went');
});

test('Escape → New Window opens independently and keeps the menu open on failure', async t => {
    const harness = createHarness(t);
    const previousWindow = globalThis.window;
    t.after(() => { globalThis.window = previousWindow; });
    let creates = 0, fail = false;
    globalThis.window = { gridDesktop: { windows: { create: async () => {
        creates++;
        if (fail) throw new Error('unavailable');
        return { ok: true };
    } } } };
    const menu = new MainMenu(harness.grid);
    menu.createInterface();
    menu.toggle();
    const button = menu.container.querySelector('[data-menu-action="new-window"]');
    assert.equal(button.textContent, 'New Window');
    await button.onclick();
    assert.equal(creates, 1);
    assert.equal(menu.visible, false);
    menu.toggle();
    fail = true;
    await button.onclick();
    assert.equal(menu.visible, true);
    assert.equal(button.disabled, false);
    globalThis.window = {};
    const browserMenu = new MainMenu(harness.grid);
    browserMenu.createInterface();
    assert.equal(browserMenu.container.querySelector('[data-menu-action="new-window"]'), null);
});

test('Windows menu preference synchronizes Cyberdeck copies and disposes its listeners', async t => {
    const h = settingsHarness(t);
    const previousWindow = globalThis.window;
    t.after(() => { globalThis.window = previousWindow; });
    const listeners = new Set(), writes = [];
    let hidden = false, fail = false;
    const state = () => ({ canHideMenuBar: true, menuBarHidden: hidden });
    globalThis.window = { gridDesktop: { windows: {
        canHideMenuBar: true,
        status: async () => state(),
        setMenuBarHidden: async value => {
            if (fail) throw new Error('disk full');
            writes.push(value); hidden = value;
            for (const listener of listeners) listener(state());
            return state();
        },
        onPreferencesChanged: callback => {
            listeners.add(callback);
            return () => listeners.delete(callback);
        }
    } } };
    const first = createGeneralPane(h.grid, { uiOnly: true });
    const second = createGeneralPane(h.grid, { uiOnly: true });
    await Promise.all([first._ready, second._ready]);
    const box = first.querySelector('[data-window-preference="menuBarHidden"]');
    const other = second.querySelector('[data-window-preference="menuBarHidden"]');
    assert.equal(box.checked, false);
    assert.equal(box.disabled, false);
    box.checked = true;
    await box.listeners.get('change')[0]();
    assert.deepEqual(writes, [true]);
    assert.equal(other.checked, true);
    fail = true;
    box.checked = false;
    await box.listeners.get('change')[0]();
    assert.equal(box.checked, true, 'failed saves restore the applied value');
    first._dispose(); second._dispose();
    assert.equal(listeners.size, 0);
    globalThis.window.gridDesktop.windows.canHideMenuBar = false;
    const unsupported = createGeneralPane(h.grid, { uiOnly: true });
    await unsupported._ready;
    assert.equal(unsupported.querySelector('[data-window-preference="menuBarHidden"]'), null);
    unsupported._dispose();
});

test('closing UI preferences during its native status read releases the listener and ignores the result', async t => {
    const h = settingsHarness(t), previousWindow = globalThis.window;
    t.after(() => { globalThis.window = previousWindow; });
    let resolveStatus, disposals = 0;
    globalThis.window = { gridDesktop: { windows: {
        canHideMenuBar: true,
        status: () => new Promise(resolve => { resolveStatus = resolve; }),
        onPreferencesChanged: () => () => { disposals++; }
    } } };
    const pane = createGeneralPane(h.grid, { uiOnly: true });
    await new Promise(resolve => setImmediate(resolve));
    const box = pane.querySelector('[data-window-preference="menuBarHidden"]');
    pane._dispose();
    resolveStatus({ canHideMenuBar: true, menuBarHidden: true });
    await pane._ready;
    assert.equal(disposals, 1);
    assert.equal(box.disabled, true);
    assert.equal(box.checked, undefined);
});

test('Escape menu refreshes its guest protection label after profile upgrade', (t) => {
    const harness = createHarness(t);
    let session = { isGuest: true, profile: { name: 'Guest' } };
    harness.grid.profileManager = { getSession: () => session };
    const menu = new MainMenu(harness.grid);
    menu.container = harness.document.createElement('div');
    menu.container.appendChild(menu._createProfileSessionPanel());

    assert.equal(menu.container.querySelector('.mm-profile-label').textContent, 'Active guest · no password');
    session = { isGuest: false, profile: { name: 'Guest' } };
    menu._syncProfileName();
    assert.equal(menu.container.querySelector('.mm-profile-label').textContent, 'Active profile');
});

test('AvatarEntity multiplies authored alpha through live, away, speaking, and border states', async (t) => {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const avatar = new AvatarEntity('avatar-alpha', 'core:avatar', {
        name: 'Alpha',
        color: '#33669980'
    }, { modules: { get: () => null } });
    await avatar.onCreate();

    const initialAlpha = 128 / 255;
    assert.equal(avatar.discGroup.position.y, AVATAR_DISC_CENTER_HEIGHT,
        'the disc starts at the shared stable camera-orbit target');
    assert.equal(avatar.data.color, '#33669980');
    assert.equal(avatar.data.avatarDisc.style, 'relay');
    assert.equal(avatar.data.avatarDisc.body, '#252936');
    assert.equal(avatar.discBody.geometry.type, 'CylinderGeometry');
    assert.equal(avatar.discBody.geometry.parameters.openEnded, true,
        'the physical shell has no solid cap that can hide the signature from below');
    assert.equal(avatar.discBody.castShadow, true,
        'the physical shell casts onto the world');
    assert.equal(avatar.disc.castShadow, true,
        'the open shell face completes the overhead shadow silhouette');
    assert.equal(avatar.discRim.castShadow, false);
    assert.equal(avatar.ring.castShadow, false,
        'decorative identity tracks do not multiply the avatar shadow');
    assert.equal(avatar.notch.castShadow, false);
    assert.ok(avatar._discBackFace,
        'the complete signature is mirrored onto the underside');
    assert.equal(avatar._discBackFace.rotation.y, Math.PI,
        'the complete underside signature receives the requested half-turn');
    const undersideRoles = new Set();
    let undersideMarker = null;
    avatar._discBackFace.traverse((object) => {
        const role = object.material?.userData?.avatarDiscRole;
        if (role) undersideRoles.add(role);
        if (role === 'direction') undersideMarker = object;
    });
    assert.deepEqual([...undersideRoles].sort(),
        ['accent', 'body', 'direction', 'glass', 'primary']);
    avatar._discVisuals.updateMatrixWorld(true);
    const frontMarkerPosition = avatar.notch.getWorldPosition(new THREE.Vector3());
    const undersideMarkerPosition = undersideMarker.getWorldPosition(new THREE.Vector3());
    assert.ok(Math.abs(frontMarkerPosition.z - undersideMarkerPosition.z) < 1e-9,
        'the underside half-turn keeps its dot on the same physical forward edge');
    assert.ok(Math.abs(frontMarkerPosition.x - undersideMarkerPosition.x) < 1e-9);
    assert.equal(avatar.discBody.material.color.getHex(), 0x252936);
    assert.equal(avatar.discBody.material.type, 'MeshStandardMaterial');
    assert.equal(avatar.discBody.material.metalness, 0.18);
    assert.equal(avatar.discBody.material.roughness, 0.72);
    assert.equal(avatar.discBody.material.envMapIntensity, 0.25,
        'the shell keeps scene lighting with a restrained reflection');
    assert.equal(avatar.ring.material.color.getHex(), 0x336699);
    assert.equal(avatar.notch.material.color.getHex(), 0x336699);
    avatar.applyStoredAppearance();
    assert.equal(avatar.discBody.material.color.getHex(), 0x252936,
        'the generic post-spawn appearance pass must not tint the body');
    assert.equal(avatar.ring.material.color.getHex(), 0x336699,
        'the post-spawn appearance pass keeps the primary identity track');
    assert.ok(Math.abs(avatar.ring.material.opacity - 0.9 * initialAlpha) < 1e-9);
    assert.ok(Math.abs(avatar.notch.material.opacity - initialAlpha) < 1e-9);
    assert.ok(Math.abs(avatar.gazeRay.material.opacity - 0.6 * initialAlpha) < 1e-9);

    avatar.setAwayState(true);
    assert.ok(Math.abs(avatar.ring.material.opacity - 0.4 * initialAlpha) < 1e-9);

    avatar.videoBorder = new THREE.Mesh(
        new THREE.RingGeometry(0.12, 0.14, 8),
        new THREE.MeshBasicMaterial({ color: '#ffffff' })
    );
    avatar.setColor('#ff000040');
    const nextAlpha = 64 / 255;
    assert.equal(avatar.data.color, '#ff000040');
    assert.equal(avatar.data.avatarDisc.accent, '#6b6bff',
        'legacy profiles keep an identity-derived accent when their primary color changes');
    assert.equal(avatar.ring.material.color.getHex(), 0xff0000);
    assert.equal(avatar.notch.material.color.getHex(), 0xff0000,
        'an unauthored marker continues to follow the Identity glow');
    assert.ok(Math.abs(avatar.ring.material.opacity - 0.4 * nextAlpha) < 1e-9);
    assert.ok(Math.abs(avatar.notch.material.opacity - nextAlpha) < 1e-9);
    assert.ok(Math.abs(avatar.videoBorder.material.opacity - nextAlpha) < 1e-9);
    assert.equal(avatar.videoBorder.material.transparent, true);

    avatar.speakingAnimTime = 0;
    avatar.animateSpeakingRings();
    assert.ok(Math.abs(
        avatar.speakingRings.children[0].material.opacity - 0.6 * nextAlpha
    ) < 1e-9);

    avatar.setAwayState(false);
    assert.ok(Math.abs(avatar.ring.material.opacity - 0.9 * nextAlpha) < 1e-9);

    avatar.setPresence({
        position: { x: 4, y: 2, z: -3 },
        rotation: { y: Math.PI / 3 },
        avatarDisc: {
            style: 'orbit',
            body: '#123456',
            accent: '#00ffaa',
            marker: '#ff00ff',
            detail: 68,
            motion: 100
        }
    }, { immediate: true });
    assert.deepEqual(avatar.position.toArray(), [4, 2, -3]);
    assert.deepEqual(avatar.targetPosition.toArray(), [4, 2, -3]);
    assert.deepEqual(avatar.mesh.position.toArray(), [4, 2, -3]);
    const discFacing = new THREE.Euler().setFromQuaternion(
        avatar.discGroup.getWorldQuaternion(new THREE.Quaternion()), 'YXZ').y;
    assert.ok(Math.abs(discFacing - Math.PI / 3) < 1e-9,
        'the disc retains the presence heading when the avatar root owns rotation');
    assert.equal(avatar.data.avatarDisc.style, 'orbit');
    assert.equal(avatar.data.avatarDisc.body, '#123456');
    assert.equal(avatar.discBody.material.color.getHex(), 0x123456);
    assert.equal(avatar.notch.material.color.getHex(), 0xff00ff);
    avatar.applyStoredAppearance();
    assert.equal(avatar.discBody.material.color.getHex(), 0x123456,
        'camera-mode respawns preserve the independently authored body');
    const authoredAccentMaterial = [];
    avatar._discVisuals.traverse((object) => {
        if (object.material?.userData?.avatarDiscRole === 'accent') {
            authoredAccentMaterial.push(object.material);
        }
    });
    assert.equal(authoredAccentMaterial[0].color.getHex(), 0x00ffaa,
        'camera-mode respawns preserve the independently authored accent');
    avatar.setColor('#00ff00');
    assert.equal(avatar.data.avatarDisc.accent, '#00ffaa',
        'an explicitly authored accent stays independent from the primary color');
    assert.equal(avatar.notch.material.color.getHex(), 0xff00ff,
        'an explicitly authored forward marker stays independent from Identity glow');
    let animatedLayer = null;
    avatar._discFaceVisuals.traverse((child) => {
        if (!animatedLayer && child.userData.avatarDiscRotation) animatedLayer = child;
    });
    const beforeRotation = animatedLayer.rotation.y;
    avatar.onUpdate(0.5);
    assert.notEqual(avatar.discGroup.position.y, AVATAR_DISC_CENTER_HEIGHT,
        'hover animation remains a visual child offset, not the camera anchor');
    assert.ok(Math.abs(
        avatar.discGroup.position.y - AVATAR_DISC_CENTER_HEIGHT
    ) <= 0.02);
    assert.notEqual(animatedLayer.rotation.y, beforeRotation,
        'authored motion rotates only the patterned data layer');

    avatar.setAvatarDisc({
        style: 'orbit',
        body: '#123456',
        accent: '#00ffaa',
        marker: '#ff00ff',
        detail: 68,
        motion: 0
    });
    assert.equal(avatar.discBody.castShadow, true,
        'live appearance rebuilds preserve physical shadow casting');
    assert.equal(avatar.disc.castShadow, true);
    assert.equal(avatar.ring.castShadow, false);
    assert.equal(avatar.notch.castShadow, false);
    let frozenLayer = null;
    avatar._discFaceVisuals.traverse((child) => {
        if (!frozenLayer && child.userData.avatarDiscRotation) frozenLayer = child;
    });
    const frozenRotation = frozenLayer.rotation.y;
    avatar.onUpdate(0.5);
    assert.equal(frozenLayer.rotation.y, frozenRotation,
        'motion zero leaves the authored disc completely still');
});

test('local self avatar stays non-pickable after a live disc rebuild', async (t) => {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const avatar = new AvatarEntity('avatar-local-self', 'core:avatar', {
        name: 'Local',
        color: '#336699',
        localUser: true
    }, { modules: { get: () => null } });
    await avatar.onCreate();

    // EntityManager applies its generic tags after onCreate; PresenceManager
    // then disables picking for the local camera-rig avatar.
    avatar.mesh.traverse((object) => {
        if (object.isMesh) object.userData.entityId = avatar.id;
    });
    avatar.setRaycastEnabled(false);
    const findTaggedObject = () => {
        let taggedObject = null;
        avatar.mesh.traverse((object) => {
            if (object.userData?.entityId) taggedObject = object;
        });
        return taggedObject;
    };
    assert.equal(findTaggedObject(), null);

    avatar.setPresence({
        avatarDisc: {
            style: 'orbit',
            body: '#123456',
            accent: '#00ffaa',
            marker: '#ff00ff',
            detail: 68,
            motion: 20
        }
    });

    assert.equal(findTaggedObject(), null,
        'pattern changes do not make the local avatar intercept world raycasts');
});


test('UI subtabs separate preferences, circle buttons, and panels and restore the selected category', async (t) => {
    const harness = settingsHarness(t, { widgets: [
        { id: 'circle', label: 'Circle sample', configurable: true, circular: true, visible: true, placement: 'top-left' },
        { id: 'panel', label: 'Panel sample', configurable: true, circular: false, visible: true, placement: 'top-right' }
    ] });
    const seen = [];
    const view = createSettingsView(harness.grid, { initialTab: 'widgets', onTabChange: (id) => seen.push(id) });
    assert.equal(seen.at(-1), 'ui:general');
    const legacy = createSettingsView(harness.grid, { initialTab: 'ui:all', onTabChange: (id) => seen.push(id) });
    assert.equal(seen.at(-1), 'ui:general');
    legacy._disposeSettingsView();
    assert.deepEqual(
        view.querySelectorAll('.cyb-widget-visibility-toggle').map((box) => box.dataset.widgetId).sort(),
        []
    );
    assert.equal(view.querySelectorAll('button').some((button) => button.textContent === 'All Widgets'), false);
    view.querySelectorAll('button').find((button) => button.textContent === 'Buttons').dispatch('click');
    assert.equal(seen.at(-1), 'ui:circles');
    assert.deepEqual(view.querySelectorAll('.cyb-widget-visibility-toggle').map((box) => box.dataset.widgetId), ['circle']);
    view.querySelectorAll('button').find((button) => button.textContent === 'Panels').dispatch('click');
    assert.equal(seen.at(-1), 'ui:panels');
    assert.deepEqual(view.querySelectorAll('.cyb-widget-visibility-toggle').map((box) => box.dataset.widgetId), ['panel']);
    const restored = createSettingsView(harness.grid, { initialTab: seen.at(-1) });
    assert.deepEqual(restored.querySelectorAll('.cyb-widget-visibility-toggle').map((box) => box.dataset.widgetId), ['panel']);
    const general = createGeneralPane(harness.grid);
    const ui = createGeneralPane(harness.grid, { uiOnly: true });
    await Promise.all([general._ready, ui._ready]);
    assert.equal(general.querySelectorAll('input').filter((input) => input.type === 'color').length, 0);
    assert.equal(ui.querySelectorAll('input').filter((input) => input.type === 'color').length, 2);
    view._disposeSettingsView();
    restored._disposeSettingsView();
    general._dispose();
    ui._dispose();
});

test('presence broadcasts omit layer catalogs, including state restored by hot reload', () => {
    const sent = [];
    const manager = makePresenceSender(sent);
    manager.localPresence.layers = [{ id: 5, name: 'Private Lab' }];
    manager._broadcastPresence();
    manager._markAppearanceChanged();
    manager._broadcastPresence();
    assert.equal(sent.length, 2);
    for (const payload of sent) assert.equal(Object.hasOwn(payload, 'layers'), false);
    assert.equal(Object.hasOwn(manager.localPresence, 'layers'), false);
});


test('name placement defaults above and updates without rebuilding the avatar', async (t) => {
    const harness = createHarness(t);
    const avatar = new AvatarEntity('name-test', 'core:avatar', { name: 'Alex' }, { modules: { get: () => null } });
    await avatar.onCreate();
    const original = avatar.nameLabel;
    assert.equal(original.visible, true);
    assert.ok(original.position.y > avatar.discGroup.position.y);
    avatar.setPresence({ avatarNameLabel: { placement: 'below', distance: 0.4 } });
    assert.equal(avatar.nameLabel, original);
    assert.ok(original.position.y < avatar.discGroup.position.y - 0.4);
    avatar.setPresence({ avatarNameLabel: { placement: 'hidden', distance: 0.4 } });
    assert.equal(original.visible, false);
    avatar.setPresence({ avatarNameLabel: { placement: 'above', distance: Infinity } });
    assert.equal(original.visible, true);
    assert.deepEqual(avatar.data.avatarNameLabel, { placement: 'above', distance: 0.15 });
    avatar.onDestroy?.();
});

test('player name controls save placement and bounded gap and preview hidden labels', t => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = value => commits.push(value);
    const pane = harness.document.createElement('div');
    harness.cyberdeck._renderAvatarPane(pane, { isSelf: true, name: 'Alex', profile: { name: 'Alex' } });
    const placement = pane.querySelector('[aria-label="Player name placement"]');
    const gap = pane.querySelector('[aria-label="Player name gap in meters"]');
    assert.equal(placement.value, 'above');
    placement.value = 'below';
    gap.value = '0.45';
    placement.onchange();
    assert.deepEqual(commits.at(-1), { avatarNameLabel: { placement: 'below', distance: 0.45 } });
    placement.value = 'hidden';
    placement.onchange();
    assert.equal(gap.disabled, true);
    assert.equal(pane.querySelector('.cyb-avatar-stage-name').hidden, true);
    placement.value = 'above';
    gap.value = '99';
    placement.onchange();
    assert.equal(gap.value, '2');
    assert.equal(pane.querySelector('.cyb-avatar-stage-name').style.order, '-1');
});


test('General settings default to directional movement and persist opting out', async (t) => {
    const harness = settingsHarness(t);
    const pane = createGeneralPane(harness.grid);
    await pane._ready;
    const toggle = pane.querySelector('[data-setting-key="directionalMovement"]');
    assert.equal(toggle.checked, true, 'directional movement is the default');
    toggle.checked = false;
    toggle.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'directionalMovement', value: false }]);
    const reopened = createGeneralPane(harness.grid);
    await reopened._ready;
    assert.equal(reopened.querySelector('[data-setting-key="directionalMovement"]').checked, false);
    pane._dispose(); reopened._dispose();
});

test('General settings keep third-person camera collision on by default and persist opting out', async (t) => {
    const harness = settingsHarness(t);
    const pane = createGeneralPane(harness.grid);
    await pane._ready;
    const toggle = pane.querySelector('[data-setting-key="thirdPersonCameraCollision"]');
    assert.ok(toggle, 'the Controls section offers the setting');
    assert.equal(toggle.checked, true);
    toggle.checked = false;
    toggle.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'thirdPersonCameraCollision', value: false }]);
    const reopened = createGeneralPane(harness.grid);
    await reopened._ready;
    assert.equal(reopened.querySelector('[data-setting-key="thirdPersonCameraCollision"]').checked, false);
    pane._dispose(); reopened._dispose();
});

test('General settings keep camera-directed Fly Mode off by default and persist opting in', async (t) => {
    const harness = settingsHarness(t);
    const pane = createGeneralPane(harness.grid);
    await pane._ready;
    const toggle = pane.querySelector('[data-setting-key="cameraDirectedFlight"]');
    assert.ok(toggle, 'the Controls section offers the setting');
    assert.equal(toggle.checked, false, 'level Fly Mode movement is the default');
    toggle.checked = true;
    toggle.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'cameraDirectedFlight', value: true }]);
    const reopened = createGeneralPane(harness.grid);
    await reopened._ready;
    assert.equal(reopened.querySelector('[data-setting-key="cameraDirectedFlight"]').checked, true);
    pane._dispose(); reopened._dispose();
});

test('General settings keep independent right-drag turning preferences with avatar-specific defaults', async (t) => {
    const harness = settingsHarness(t);
    const pane = createGeneralPane(harness.grid);
    await pane._ready;
    const vrm = pane.querySelector('[data-setting-key="disableRightDragVrmTurning"]');
    const disk = pane.querySelector('[data-setting-key="disableRightDragDiscTurning"]');
    assert.equal(vrm.checked, true);
    assert.equal(disk.checked, false);
    vrm.checked = false; vrm.dispatch('change');
    await flush();
    disk.checked = true; disk.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [
        { key: 'disableRightDragVrmTurning', value: false },
        { key: 'disableRightDragDiscTurning', value: true }
    ]);
    const reopened = createGeneralPane(harness.grid);
    await reopened._ready;
    assert.equal(reopened.querySelector('[data-setting-key="disableRightDragVrmTurning"]').checked, false);
    assert.equal(reopened.querySelector('[data-setting-key="disableRightDragDiscTurning"]').checked, true);
    pane._dispose(); reopened._dispose();
});

test('UI General desktop folder button groups defaults off and persists when toggled', async (t) => {
    const harness = settingsHarness(t);
    const pane = createGeneralPane(harness.grid, { uiOnly: true });
    await pane._ready;
    const toggle = pane.querySelector('[data-setting-key="desktopFolderButtonGroups"]');
    assert.equal(toggle.checked, false);
    assert.equal(toggle.getAttribute('aria-label'), 'Folder button groups on desktop');
    toggle.checked = true;
    toggle.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'desktopFolderButtonGroups', value: true }]);
    const reopened = createGeneralPane(harness.grid, { uiOnly: true });
    await reopened._ready;
    assert.equal(reopened.querySelector('[data-setting-key="desktopFolderButtonGroups"]').checked, true);
    pane._dispose(); reopened._dispose();
});

test('UI interaction highlighting defaults off and persists when toggled', async (t) => {
    const harness = settingsHarness(t);
    const pane = createGeneralPane(harness.grid, { uiOnly: true });
    await pane._ready;
    const toggle = pane.querySelector('[data-setting-key="highlightInteractableObjects"]');
    assert.equal(toggle.checked, false);
    assert.equal(toggle.getAttribute('aria-label'), 'Highlight interactable objects');
    toggle.checked = true;
    toggle.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'highlightInteractableObjects', value: true }]);
    const reopened = createGeneralPane(harness.grid, { uiOnly: true });
    await reopened._ready;
    assert.equal(reopened.querySelector('[data-setting-key="highlightInteractableObjects"]').checked, true);
    pane._dispose(); reopened._dispose();
});

test('UI General auto-hide buttons defaults off and persists when toggled', async (t) => {
    const harness = settingsHarness(t);
    const pane = createGeneralPane(harness.grid, { uiOnly: true });
    await pane._ready;
    const toggle = pane.querySelector('[data-setting-key="autoHideButtons"]');
    assert.equal(toggle.checked, false);
    assert.equal(toggle.getAttribute('aria-label'), 'Auto-hide buttons');
    toggle.checked = true;
    toggle.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'autoHideButtons', value: true }]);
    const reopened = createGeneralPane(harness.grid, { uiOnly: true });
    await reopened._ready;
    assert.equal(reopened.querySelector('[data-setting-key="autoHideButtons"]').checked, true);
    pane._dispose(); reopened._dispose();
});

test('Avatar keeps selection above General, Identity Disk and VRM tabs and switches without changing settings', (t) => {
    const h = createHarness(t);
    const root = h.document.createElement('div'); root.className = 'cyb-root';
    root._cyb = { avatarTab: 'general' }; root._paramsRef = { avatarTab: 'general' };
    const pane = h.document.createElement('div'); root.append(pane); h.document.body.append(root);
    const profile = { name: 'Alex', avatarModel: { kind: 'vrm', name: 'Chosen.vrm', hash: 'a'.repeat(64), size: 100, height: 1.8, animate: false }, avatarDisc: { style: 'relay' } };
    h.cyberdeck._renderAvatarPane(pane, { isSelf: true, name: 'Alex', profile });
    const tabs = pane.querySelectorAll('button').filter(button => button.getAttribute('role') === 'tab');
    assert.deepEqual(tabs.map(tab => tab.textContent), ['General', 'Identity Disk', 'VRM']);
    assert.ok(pane.children[0].querySelector('[aria-label="Avatar from inventory"]'), 'avatar selection stays before the tabs');
    const panels = pane.querySelectorAll('.cyb-avatar-tab-pane');
    const [general, disk, vrm] = panels;
    assert.equal(general.hidden, false); assert.equal(disk.hidden, true); assert.equal(vrm.hidden, true);
    assert.ok(general.querySelector('.cyb-cam-buttons')); assert.equal(disk.querySelector('.cyb-cam-buttons'), null);
    assert.ok(disk.querySelector('.cyb-avatar-stage')); assert.equal(general.querySelector('.cyb-avatar-stage'), null);
    assert.equal(vrm.querySelectorAll('input').find(input => input.type === 'number').value, '1.8');
    assert.equal(vrm.querySelectorAll('input').find(input => input.type === 'checkbox').checked, false);
    tabs[2].click(); assert.equal(vrm.hidden, false); assert.equal(general.hidden, true);
    assert.equal(root._paramsRef.avatarTab, 'vrm');
    tabs[1].click(); assert.equal(disk.hidden, false); assert.equal(vrm.hidden, true);
    tabs[1].dispatch('keydown', { key: 'Home', preventDefault() {} });
    assert.equal(general.hidden, false); assert.equal(root._paramsRef.avatarTab, 'general');
    assert.equal(profile.avatarModel.height, 1.8); assert.equal(profile.avatarModel.animate, false);
});


test('VRM receiver controls validate ports, start and stop, and follow console changes while visible', async t => {
    const h = createHarness(t);
    const saved = new Map(); h.grid.storage = { get: key => saved.get(key), set: (key, value) => saved.set(key, value) };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const previousWindow = globalThis.window;
    let state = { supported: true, running: false }, reads = 0;
    const starts = [];
    globalThis.window = { gridDesktop: { vmc: {
        async status() { reads++; return state; },
        async start(port) { starts.push(port); return state = { supported: true, running: true, port }; },
        async stop() { return state = { supported: true, running: false }; }
    } } };
    t.after(() => { globalThis.window = previousWindow; });
    const pane = h.document.createElement('div'); h.document.body.append(pane);
    h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: {} });
    const tabs = pane.querySelectorAll('[role="tab"]');
    const controls = pane.querySelector('.cyb-vmc-settings');
    const port = controls.querySelector('input');
    const [start, stop] = controls.querySelectorAll('button');
    const reset = controls.querySelectorAll('button').find(button => button.textContent === 'Reset port');
    const status = controls.querySelector('[role="status"]'), error = controls.querySelector('[role="alert"]');
    assert.equal(reads, 0, 'hidden VRM tab does not poll');
    tabs[2].click(); await Promise.resolve();
    assert.equal(status.textContent, 'Receiver stopped.');
    assert.equal(port.value, '39539'); assert.equal(start.disabled, false); assert.equal(stop.disabled, true);
    for (const invalid of ['', '1023', '65536', '39539.5']) {
        port.value = invalid; start.click(); await Promise.resolve();
        assert.match(error.textContent, /whole-number port/);
    }
    assert.deepEqual(starts, []);
    port.value = '39540'; start.click();
    assert.equal(start.disabled, true, 'pending start cannot be double-clicked');
    await Promise.resolve();
    assert.deepEqual(starts, [39540]); assert.match(status.textContent, /127\.0\.0\.1:39540/);
    assert.equal(reset.disabled, true, 'reset cannot change a running receiver');
    assert.equal(port.disabled, true); assert.equal(stop.disabled, false);
    stop.click(); await Promise.resolve();
    assert.equal(port.disabled, false); assert.equal(start.disabled, false);
    reset.click(); assert.equal(port.value, '39539'); assert.equal(saved.get('vmcPort'), 39539);
    assert.equal(state.running, false); assert.equal(starts.length, 1, 'reset never starts capture');
    port.value = '39541';
    t.mock.timers.tick(1000); await Promise.resolve();
    assert.equal(port.value, '39541', 'status polling preserves the edited port while stopped');
    state = { supported: true, running: true, port: 39542 };
    t.mock.timers.tick(1000); await Promise.resolve();
    assert.match(status.textContent, /:39542/); assert.equal(port.value, '39542');
    tabs[0].click(); const pausedReads = reads;
    t.mock.timers.tick(2000); await Promise.resolve();
    assert.equal(reads, pausedReads);
    tabs[2].click(); await Promise.resolve();
    pane._disposeAvatarView(); const disposedReads = reads;
    t.mock.timers.tick(2000); await Promise.resolve();
    assert.equal(reads, disposedReads);
    assert.equal(state.running, true, 'closing the view never stops the desktop receiver');
});

test('manual VMC port edits survive view recreation without starting capture or saving invalid ports', t => {
    const h = createHarness(t), saved = new Map();
    let starts = 0;
    const previousWindow = globalThis.window;
    globalThis.window = { gridDesktop: { vmc: {
        async status() { return { supported: true, running: false }; },
        async start() { starts++; }, async stop() {}
    } } };
    t.after(() => { globalThis.window = previousWindow; });
    h.grid.storage = { get: key => saved.get(key), set: (key, value) => saved.set(key, value) };
    const create = () => {
        const pane = h.document.createElement('div'); h.document.body.append(pane);
        h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: {} });
        return pane;
    };
    const first = create(), port = first.querySelector('[aria-label="OSC / VMC UDP port"]');
    port.value = '39530'; port.dispatch('change');
    assert.equal(saved.get('vmcPort'), 39530, 'editing alone persists the selected port');
    first._disposeAvatarView(); first.remove();
    const reopened = create(), restored = reopened.querySelector('[aria-label="OSC / VMC UDP port"]');
    assert.equal(restored.value, '39530'); assert.equal(starts, 0);
    for (const value of ['', '1023', '65536', '39530.5']) { restored.value = value; restored.dispatch('change'); }
    assert.equal(saved.get('vmcPort'), 39530);
    h.grid.storage.set = () => false;
    restored.value = '39531'; restored.dispatch('change');
    assert.match(reopened.querySelector('.cyb-vmc-settings').querySelector('[role="alert"]').textContent, /Could not remember/);
    reopened._disposeAvatarView();
    h.grid.storage = { get: () => undefined };
    assert.equal(create().querySelector('[aria-label="OSC / VMC UDP port"]').value, '39539', 'a different profile keeps its own default');
});

test('tracking mix controls apply presets and independent regions through the live presence API and restore saved choices', t => {
    const h = createHarness(t), get = h.grid.modules.get;
    let settings = normalizeAvatarTracking(), owner = 'original';
    const calls = [];
    h.grid.modules.get = id => id === 'core.presence' ? { api: {
        getTrackingSettings: () => settings,
        setTrackingSettings(patch) { calls.push(owner); return settings = normalizeAvatarTracking({ ...settings, ...patch }); }
    } } : get(id);
    const create = () => {
        const pane = h.document.createElement('div'); h.document.body.append(pane);
        h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: {} }); return pane;
    };
    const pane = create(), legs = pane.querySelector('[aria-label="Track legs & feet"]');
    const share = pane.querySelector('[aria-label="Share tracking with people in this space"]');
    assert.equal(share.checked, true);
    share.checked = false; share.dispatch('change'); assert.equal(settings.share, false);
    const boneSpace = pane.querySelector('[aria-label="Sender bone poses"]');
    assert.equal(boneSpace.value, 'raw');
    boneSpace.value = 'normalized'; boneSpace.dispatch('change');
    assert.equal(settings.boneSpace, 'normalized');
    assert.equal(legs.checked, false);
    const planting = pane.querySelector('[aria-label="Foot planting IK"]');
    assert.equal(planting.checked, true);
    planting.checked = false; planting.dispatch('change'); assert.equal(settings.footPlanting, false);
    legs.checked = true; legs.dispatch('change'); assert.equal(settings.legs, true);
    assert.equal(pane.querySelector('[aria-label="Tracking preset"]').value, 'custom');
    const preset = pane.querySelector('[aria-label="Tracking preset"]');
    preset.value = 'faceOnly'; preset.dispatch('change');
    assert.equal(settings.footPlanting, false, 'changing tracking presets preserves the independent foot planting choice');
    assert.equal(settings.arms, false); assert.equal(settings.fingers, false); assert.equal(settings.face, true);
    const strength = pane.querySelector('[aria-label="Tracking strength"]'); strength.value = '45'; strength.dispatch('input');
    const smoothing = pane.querySelector('[aria-label="Body tracking smoothing"]'); smoothing.value = '40'; smoothing.dispatch('input');
    const face = pane.querySelector('[aria-label="Face smoothing"]'); face.value = '0'; face.dispatch('input');
    const locomotion = pane.querySelector('[aria-label="Locomotion smoothing"]'); locomotion.value = '75'; locomotion.dispatch('input');
    assert.equal(settings.strength, 0.45); assert.equal(settings.smoothing, 0.12);
    assert.equal(settings.faceSmoothing, 0); assert.equal(settings.locomotionSmoothing, 0.75);
    preset.value = 'fullBody'; preset.dispatch('change');
    assert.equal(settings.faceSmoothing, 0); assert.equal(settings.locomotionSmoothing, 0.75);
    assert.equal(settings.smoothing, 0.12, 'presets leave all smoothing choices alone');
    preset.value = 'faceOnly'; preset.dispatch('change');
    pane._disposeAvatarView(); owner = 'replacement';
    const restored = create();
    assert.equal(restored.querySelector('[aria-label="Share tracking with people in this space"]').checked, false);
    assert.equal(restored.querySelector('[aria-label="Sender bone poses"]').value, 'normalized');
    assert.equal(restored.querySelector('[aria-label="Tracking preset"]').value, 'faceOnly');
    assert.equal(restored.querySelector('[aria-label="Tracking strength"]').value, '45');
    assert.equal(restored.querySelector('[aria-label="Foot planting IK"]').checked, false);
    assert.equal(restored.querySelector('[aria-label="Body tracking smoothing"]').value, '40');
    assert.equal(restored.querySelector('[aria-label="Face smoothing"]').value, '0');
    assert.equal(restored.querySelector('[aria-label="Locomotion smoothing"]').value, '75');
    const arms = restored.querySelector('[aria-label="Track arms & shoulders"]'); arms.checked = true; arms.dispatch('change');
    assert.equal(calls.at(-1), 'replacement'); assert.equal(settings.arms, true);
    restored.querySelectorAll('button').find(button => button.textContent === 'Turn off smoothing').click();
    assert.equal(settings.faceSmoothing, 0); assert.equal(settings.smoothing, 0); assert.equal(settings.locomotionSmoothing, 0);
    restored.querySelector('[aria-label="Reset body tracking smoothing"]').click();
    assert.equal(settings.smoothing, 0.05); assert.equal(settings.faceSmoothing, 0); assert.equal(settings.locomotionSmoothing, 0);
    restored.querySelector('[aria-label="Reset tracking strength"]').click(); assert.equal(settings.strength, 1);
    const enabled = restored.querySelector('[aria-label="Apply incoming tracking"]'); enabled.checked = false; enabled.dispatch('change');
    restored.querySelectorAll('button').find(button => button.textContent === 'Reset mix & smoothing').click();
    assert.deepEqual(settings, { ...normalizeAvatarTracking(), enabled: false, share: false, boneSpace: 'normalized' });
    assert.equal(restored.querySelector('[aria-label="Face smoothing"]').value, '17');
    assert.equal(restored.querySelector('[aria-label="Tracking preset"]').value, 'upperBody');
});

test('physics multiplier resets affect only that multiplier and use the current Presence module', t => {
    const h = createHarness(t), get = h.grid.modules.get;
    let settings = normalizeAvatarPhysics({ enabled: false, collisions: false, stiffness: 2, gravity: 0, damping: 0.5 }), resets = 0, calls = [];
    const api = { getAvatarPhysicsSettings: () => settings, getAvatarPhysicsStatus: () => ({ joints: 3, colliders: 2 }),
        setAvatarPhysicsSettings(patch) { calls.push(patch); settings = normalizeAvatarPhysics({ ...settings, ...patch }); },
        resetAvatarPhysics() { resets++; } };
    h.grid.modules.get = id => id === 'core.presence' ? { api } : get(id);
    const pane = h.document.createElement('div'); h.document.body.append(pane); renderAvatarPhysicsSettings(pane, h.grid);
    pane.querySelector('[aria-label="Reset stiffness multiplier"]').click();
    assert.deepEqual(calls.at(-1), { stiffness: 1 });
    assert.deepEqual(settings, { enabled: false, collisions: false, stiffness: 1, gravity: 0, damping: 0.5 });
    const replacement = { ...api, setAvatarPhysicsSettings: patch => { calls.push({ replacement: true, ...patch }); settings = normalizeAvatarPhysics({ ...settings, ...patch }); } };
    h.grid.modules.get = id => id === 'core.presence' ? { api: replacement } : get(id);
    pane.querySelector('[aria-label="Reset gravity multiplier"]').click(); assert.deepEqual(calls.at(-1), { replacement: true, gravity: 1 });
    pane.querySelectorAll('button').find(button => button.textContent === 'Reset to avatar defaults').click();
    assert.deepEqual(settings, normalizeAvatarPhysics()); assert.equal(resets, 1);
});

test('pointer emote playback releases button focus without breaking held movement or keyboard navigation', t => {
    const h = createHarness(t), get = h.grid.modules.get;
    const oldWindow = globalThis.window;
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    const input = new InputController();
    const api = {
        listEmotes: () => [{ id: 'wave', label: 'Wave', builtin: true }, { id: 'custom-roll', label: 'Roll' }],
        getEmoteParameters: normalizeEmoteParameters,
        getEmoteStatus: () => ({ playing: 'Wave' }),
        playEmote() {}, stopEmote() {}
    };
    h.grid.modules.get = id => id === 'core.presence' ? { api } : get(id);
    const emotesWindow = new AvatarEmotesWindow(h.grid, h.windowManager); emotesWindow.init();
    const built = emotesWindow.build(), root = built.content; h.document.body.append(root);
    t.after(() => {
        built.onDispose(); emotesWindow.destroy(); input.dispose();
        if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
    });
    const button = label => root.querySelectorAll('button').find(node => node.textContent === label);
    const focus = node => {
        h.document.activeElement = node;
        node.blur = () => { if (h.document.activeElement === node) h.document.activeElement = h.document.body; };
    };
    const key = code => ({ code, target: h.document.activeElement });
    const checkPlayback = node => {
        focus(h.document.body); input.onKeyDown(key('KeyW'));
        focus(node); node.dispatch('click', { detail: 1 });
        assert.equal(h.document.activeElement, h.document.body, node.textContent + ' returns pointer focus to the world');
        assert.equal(input.keys.forward, true, 'a key held across the click keeps moving');
        input.onKeyUp(key('KeyW')); assert.equal(input.keys.forward, false, 'release still stops movement');
        input.onKeyDown(key('KeyW')); assert.equal(input.keys.forward, true, 'a new press works without clicking the canvas');
        input.onKeyUp(key('KeyW'));
        focus(node); node.dispatch('click', { detail: 0 });
        assert.equal(h.document.activeElement, node, 'keyboard and assistive activation preserve focus');
        input.onKeyDown(key('Space')); assert.equal(input.keys.up, false, 'keyboard button activation does not jump');
        input.onKeyDown(key('KeyW')); assert.equal(input.keys.forward, false, 'keyboard navigation retains UI ownership');
    };
    for (const label of ['Wave', 'Roll', 'Stop emote']) checkPlayback(button(label));
    const edit = root.querySelector('[aria-label="Edit Wave"]'); focus(edit); edit.dispatch('click', { detail: 1 });
    assert.equal(h.document.activeElement, edit, 'editing does not opt into playback focus behavior');
    checkPlayback(root.querySelector('[aria-label="Play edited emote"]'));
    checkPlayback(root.querySelector('[aria-label="Preview edited emote locally"]'));
    focus(root.querySelector('[aria-label="Playback speed"]'));
    input.onKeyDown(key('KeyW')); assert.equal(input.keys.forward, false, 'editing an input still suppresses world movement');
});

test('emote Edit keeps Bow parameters separate, preserves active inputs, and renames only imports', t => {
    const h = createHarness(t), hash = 'a'.repeat(64), id = 'custom-' + hash.slice(0, 16);
    const records = new Map([['emoteLibrary', [{ id, hash, label: 'Imported greeting', duration: 2 }]]]);
    h.grid.storage = { get: key => records.get(key), set: (key, value) => records.set(key, structuredClone(value)) };
    const service = new AvatarEmotes(h.grid), played = [], get = h.grid.modules.get;
    const api = Object.fromEntries([['listEmotes', 'list'], ['getEmoteStatus', 'status'], ['setEmoteOptions', 'setOptions'],
        ['getEmoteParameters', 'getParameters'], ['setEmoteParameters', 'setParameters'], ['resetEmoteParameters', 'resetParameters'],
        ['setEmoteCommand', 'setCommand'], ['resetEmoteCommand', 'resetCommand'], ['resetEmoteCommands', 'resetCommands'],
        ['renameEmote', 'rename'], ['removeEmote', 'remove']].map(([name, method]) => [name, service[method].bind(service)]));
    api.playEmote = (...args) => { played.push(args); };
    h.grid.modules.get = name => name === 'core.presence' ? { api } : get(name);
    const window = new AvatarEmotesWindow(h.grid, h.windowManager); window.init();
    const built = window.build(), root = built.content; h.document.body.append(root);
    const button = label => root.querySelectorAll('button').find(node => node.textContent === label);
    assert.equal(root.querySelectorAll('input').find(input => input.getAttribute('aria-label') === 'Import VRMA, FBX, BVH or GLB animation').accept, '.vrma,.fbx,.bvh,.glb');
    assert.ok(button('Import animations…'));
    assert.ok(button('Ragdoll')); assert.ok(button('Sit'));
    root.querySelector('[aria-label="Edit Sit"]').click();
    const sitPose = root.querySelector('[aria-label="Sit pose"]');
    assert.equal(sitPose.children.length, 4);
    assert.equal(sitPose.value, 'cross-legged');
    for (const value of ['kneel', 'squat', 'legs-forward', 'cross-legged']) {
        sitPose.value = value; sitPose.dispatch('change');
        assert.equal(service.getParameters('sit').sitPose, value);
        assert.equal(root.querySelector('[aria-label="Sit pose"]'), sitPose, 'pose edits preserve the control');
    }
    assert.equal(root.querySelector('[aria-label="Hold last frame"]').checked, true);
    assert.equal(root.querySelector('[aria-label="Emote body"]').value, 'full');
    button('Back to emotes').click();
    assert.equal(root.querySelector('[aria-label="Bow depth"]'), null, 'Bow depth is absent from global controls');
    root.querySelector('[aria-label="Edit Bow"]').click();
    assert.equal(root.querySelector('[aria-label="Emote name"]'), null, 'built-in names cannot be edited');
    const bow = root.querySelector('[aria-label="Bow depth"]'); h.document.activeElement = bow;
    bow.value = '70'; bow.dispatch('input');
    assert.equal(service.getParameters('bow').bowDepth, 70);
    assert.equal(root.querySelector('[aria-label="Bow depth"]'), bow, 'live refresh preserves the slider being dragged');
    button('Back to emotes').click(); h.document.activeElement = null;
    root.querySelector('[aria-label="Edit Wave"]').click();
    assert.equal(root.querySelector('[aria-label="Bow depth"]'), null);
    const speed = root.querySelector('[aria-label="Playback speed"]'); speed.value = '1.5'; speed.dispatch('change');
    assert.equal(service.getParameters('wave').speed, 1.5); assert.equal(service.getParameters('bow').speed, 1);
    const speedSlider = root.querySelector('[aria-label="Playback speed slider"]');
    assert.equal(speedSlider.value, '1.5');
    h.document.activeElement = speedSlider; speedSlider.value = '0.65'; speedSlider.dispatch('input');
    assert.equal(service.getParameters('wave').speed, 0.65); assert.equal(speed.value, '0.65');
    assert.equal(speedSlider.getAttribute('aria-valuetext'), '0.65 times normal speed');
    assert.equal(root.querySelector('[aria-label="Playback speed slider"]'), speedSlider, 'live speed edits preserve the dragged slider');
    h.document.activeElement = null;
    const hold = root.querySelector('[aria-label="Hold last frame"]'); hold.checked = true; hold.dispatch('change');
    assert.equal(service.getParameters('wave').holdLastFrame, true);
    assert.equal(service.getParameters('bow').holdLastFrame, false);
    const loop = root.querySelector('[aria-label="Loop emote"]'); loop.checked = true; loop.dispatch('change');
    assert.equal(hold.disabled, true); assert.equal(hold.checked, true, 'loop preserves the saved hold choice');
    loop.checked = false; loop.dispatch('change'); assert.equal(hold.disabled, false);
    const locomotion = root.querySelector('[aria-label="Override locomotion"]'); locomotion.checked = true; locomotion.dispatch('change');
    assert.equal(service.getParameters('wave').overrideLocomotion, true);
    assert.equal(service.getParameters('bow').overrideLocomotion, false);
    root.querySelector('[aria-label="Reset playback speed"]').click();
    assert.equal(service.getParameters('wave').speed, 1); assert.equal(speed.value, '1'); assert.equal(speedSlider.value, '1');
    assert.equal(service.getParameters('wave').holdLastFrame, true); assert.equal(service.getParameters('wave').overrideLocomotion, true);
    speed.value = '1.5'; speed.dispatch('change');
    const shortcut = root.querySelector('[aria-label="Slash command"]'); assert.equal(shortcut.value, '/wave');
    shortcut.value = '/hello'; button('Save command').click(); assert.equal(service.getCommand('wave'), 'hello');
    shortcut.value = '/me'; button('Save command').click(); assert.match(root.querySelector('[role="alert"]').textContent, /reserved/);
    assert.equal(service.getCommand('wave'), 'hello');
    button('Reset command').click(); assert.equal(shortcut.value, '/wave'); assert.equal(service.getParameters('wave').speed, 1.5);
    assert.equal(root.querySelectorAll('input').filter(input => input.getAttribute('aria-label')?.startsWith('Emote controls ')).length, 8);
    const head = root.querySelector('[aria-label="Emote controls Head & neck"]'); head.checked = false; head.dispatch('change');
    const legs = root.querySelector('[aria-label="Emote controls Legs & feet"]'); legs.checked = true; legs.dispatch('change');
    assert.equal(service.getParameters('wave').parts.head, false); assert.equal(service.getParameters('bow').parts.head, true);
    assert.equal(service.getParameters('wave').body, 'full'); assert.equal(root.querySelector('[aria-label="Emote body"]').value, 'full');
    assert.equal(root.querySelector('[aria-label="Emote controls Head & neck"]'), head, 'part edits keep the active editor intact');
    const face = root.querySelector('[aria-label="Facial influence"]'); face.value = '25'; face.dispatch('input');
    assert.equal(service.options.faceBlend, 0.25);
    button('Back to emotes').click(); root.querySelector('[aria-label="Edit Imported greeting"]').click();
    const name = root.querySelector('[aria-label="Emote name"]'); name.value = 'My greeting'; button('Save name').click();
    assert.equal(service.list().at(-1).label, 'My greeting');
    const importedCommand = root.querySelector('[aria-label="Slash command"]'); importedCommand.value = '/greet'; button('Save command').click();
    assert.equal(service.getCommand(id), 'greet');
    const importedLocomotion = root.querySelector('[aria-label="Override locomotion"]');
    importedLocomotion.checked = true; importedLocomotion.dispatch('change');
    assert.equal(service.getParameters(id).overrideLocomotion, true);
    root.querySelector('[aria-label="Preview edited emote locally"]').click();
    assert.deepEqual(played.at(-1), [id, { preview: true }]);
    assert.equal(service.options.preview, false, 'Preview does not change the global playback preference');
    button('Reset parameters').click(); assert.equal(service.list().at(-1).label, 'My greeting');
    assert.equal(service.getParameters(id).overrideLocomotion, false); assert.equal(importedLocomotion.checked, false);
    assert.equal(service.getCommand(id), 'greet', 'parameter resets keep the shortcut');
    assert.equal(service.options.faceBlend, 0.25);
    button('Back to emotes').click(); button('Reset all slash commands').click();
    assert.equal(service.getCommand(id), ''); assert.equal(service.list().at(-1).label, 'My greeting');
    service.setOptions({ preview: true }); root.querySelector('[aria-label="Reset facial influence"]').click();
    assert.equal(service.options.faceBlend, 1); assert.equal(service.options.preview, true);
    built.onDispose(); window.destroy(); service.destroy(); assert.equal(window.views.size, 0);
});

test('space emote restrictions disable only the affected playback and previews while preserving library editing', t => {
    const h = createHarness(t), get = h.grid.modules.get, hash = 'b'.repeat(64), id = 'custom-' + hash.slice(0, 16);
    const properties = {};
    const records = new Map([['emoteLibrary', [{ id, hash, label: 'Imported dance', duration: 2 }]]]);
    h.grid.storage = { get: key => records.get(key), set: (key, value) => records.set(key, structuredClone(value)) };
    const service = new AvatarEmotes(h.grid);
    const api = Object.fromEntries([['listEmotes', 'list'], ['getEmoteStatus', 'status'], ['getEmoteParameters', 'getParameters'],
        ['setEmoteParameters', 'setParameters'], ['setEmoteCommand', 'setCommand'], ['resetEmoteCommands', 'resetCommands']]
        .map(([name, method]) => [name, service[method].bind(service)]));
    h.grid.modules.get = name => name === 'core.presence' ? { api } : name === 'core.spaces' ? { api: {
        getActiveLayer: () => 2, getSpaceComponents: () => [{ type: 'space-users', properties }]
    } } : get(name);
    const window = new AvatarEmotesWindow(h.grid, h.windowManager); window.init();
    const built = window.build(), root = built.content; h.document.body.append(root);
    const button = label => root.querySelectorAll('button').find(node => node.textContent === label);
    const refresh = () => { for (const view of window.views) view.refresh(); };
    const policy = root.querySelector('[aria-label="Space emote restrictions"]');
    assert.equal(policy.hidden, true);
    properties.blockCustomAnimations = true; refresh();
    assert.match(policy.textContent, /Custom animations are blocked/);
    assert.equal(button('Imported dance').disabled, true); assert.equal(button('Wave').disabled, false);
    assert.equal(button('Import animations…').disabled, false);
    root.querySelector('[aria-label="Edit Imported dance"]').click();
    assert.equal(root.querySelector('[aria-label="Play edited emote"]').disabled, true);
    assert.equal(root.querySelector('[aria-label="Preview edited emote locally"]').disabled, true);
    const input = root.querySelector('[aria-label="Slash command"]'); input.value = '/dance'; button('Save command').click();
    assert.equal(service.getCommand(id), 'dance', 'editing stays available while playback is restricted');
    properties.blockCustomAnimations = false; properties.blockBuiltinEmotes = true; refresh();
    assert.equal(root.querySelector('[aria-label="Preview edited emote locally"]').disabled, false);
    assert.equal(root.querySelector('[aria-label="Slash command"]'), input, 'policy updates preserve the editor');
    button('Back to emotes').click(); assert.equal(button('Imported dance').disabled, false); assert.equal(button('Wave').disabled, true);
    root.querySelector('[aria-label="Edit Wave"]').click();
    assert.equal(root.querySelector('[aria-label="Play edited emote"]').disabled, true);
    assert.equal(root.querySelector('[aria-label="Preview edited emote locally"]').disabled, true);
    properties.blockBuiltinEmotes = false; refresh();
    assert.equal(policy.hidden, true); assert.equal(root.querySelector('[aria-label="Play edited emote"]').disabled, false);
    built.onDispose(); window.destroy(); service.destroy();
});

test('large emote libraries page and search every import while keeping built-ins and editor actions available', t => {
    const h = createHarness(t), get = h.grid.modules.get, played = [];
    let imports = Array.from({ length: EMOTE_LIBRARY_LIMIT }, (_, i) => ({ id: `import-${i}`, label: `Animation ${i + 1}` }));
    const api = { listEmotes: () => [...BUILTIN_EMOTES.map(entry => ({ ...entry, builtin: true })), ...imports],
        getEmoteParameters: normalizeEmoteParameters, playEmote: id => played.push(id) };
    h.grid.modules.get = id => id === 'core.presence' ? { api } : get(id);
    const window = new AvatarEmotesWindow(h.grid, h.windowManager); window.init();
    const built = window.build(), root = built.content; h.document.body.append(root);
    const library = root.querySelector('[aria-label="Imported animations"]');
    const search = root.querySelector('[aria-label="Search imported animations"]');
    const next = root.querySelector('[aria-label="Next animations page"]');
    const previous = root.querySelector('[aria-label="Previous animations page"]');
    const buttons = () => library.querySelectorAll('button');
    assert.equal(buttons().length, 100, 'only 50 Play/Edit rows are mounted');
    assert.equal(buttons()[0].textContent, 'Animation 1'); assert.equal(previous.disabled, true);
    next.click(); assert.equal(buttons()[0].textContent, 'Animation 51'); assert.equal(previous.disabled, false);
    const firstRow = buttons()[0]; window.views.values().next().value.refresh();
    assert.equal(buttons()[0], firstRow, 'playback refresh does not rebuild an unchanged page');
    search.value = `  ANIMATION ${EMOTE_LIBRARY_LIMIT}  `; search.dispatch('input');
    assert.equal(buttons().length, 2, 'search finds the last entry beyond the current page');
    buttons()[0].click(); assert.deepEqual(played, [`import-${EMOTE_LIBRARY_LIMIT - 1}`]);
    assert.ok(root.querySelector('[aria-label="Edit Wave"]'), 'built-ins stay available during search');
    buttons()[1].click(); assert.equal(root.querySelector('[aria-label="Emote name"]').value, `Animation ${EMOTE_LIBRARY_LIMIT}`);
    root.querySelectorAll('button').find(button => button.textContent === 'Back to emotes').click();
    assert.equal(search.value.trim(), `ANIMATION ${EMOTE_LIBRARY_LIMIT}`, 'editing preserves the search');
    search.value = 'No such animation'; search.dispatch('input');
    assert.equal(buttons().length, 0); assert.match(library.children[0].textContent, /No imported animations match/);
    search.value = ''; search.dispatch('input'); next.click();
    imports = imports.slice(0, 1); window.views.values().next().value.refresh();
    assert.equal(buttons()[0].textContent, 'Animation 1', 'removal clamps an empty page back into range');
    assert.equal(previous.disabled, true); assert.equal(next.disabled, true);
    built.onDispose(); window.destroy();
});

test('animation import failures remain visible across refreshes and a retry can succeed', async t => {
    const h = createHarness(t), get = h.grid.modules.get;
    const api = { getEmoteParameters: () => ({}), listEmotes: () => [],
        importEmote: async () => { throw new Error('Export a single Y-up animation without a mesh.'); } };
    h.grid.modules.get = id => id === 'core.presence' ? { api } : get(id);
    const window = new AvatarEmotesWindow(h.grid, h.windowManager); window.init();
    const built = window.build(), root = built.content; h.document.body.append(root);
    t.after(() => { built.onDispose(); window.destroy(); });
    const input = root.querySelectorAll('input').find(input => input.type === 'file');
    const error = root.querySelector('[role="alert"]');
    input.files = [{ name: 'My motion.bvh' }]; input.dispatch('change'); await flush();
    assert.equal(error.hidden, false); assert.match(error.textContent, /My motion.bvh.*single Y-up/);
    h.grid.modules.emit('avatar:emotes-changed'); h.grid.modules.emit('module:loaded', { id: 'core.presence' });
    assert.equal(error.hidden, false); assert.match(error.textContent, /single Y-up/);
    assert.equal(root.querySelectorAll('button').find(b => b.textContent === 'Import animations…').disabled, false);
    api.importEmote = async () => ({ label: 'My motion' });
    input.dispatch('change'); await flush();
    assert.equal(error.hidden, true); assert.match(root.querySelector('[role="status"]').textContent, /Imported My motion/);
});

for (const format of ['glb', 'fbx']) test(`${format} import asks for a clip before saving and ignores a late picker after disposal`, async t => {
    const h = createHarness(t), get = h.grid.modules.get, saved = [];
    const api = { getEmoteParameters: () => ({}), listEmotes: () => [],
        inspectEmoteImport: async () => [{ index: 0, label: 'Nod' }, { index: 1, label: 'Dance' }],
        importEmote: async (...args) => { saved.push(args); return { label: 'Dance' }; } };
    h.grid.modules.get = id => id === 'core.presence' ? { api } : get(id);
    const window = new AvatarEmotesWindow(h.grid, h.windowManager); window.init();
    const built = window.build(), root = built.content; h.document.body.append(root);
    t.after(() => { built.onDispose(); window.destroy(); });
    const input = root.querySelectorAll('input').find(input => input.type === 'file');
    const select = root.querySelector('[aria-label="Animation in library"]'), picker = select.parentElement.parentElement;
    const button = label => root.querySelectorAll('button').find(b => b.textContent === label);
    assert.equal(picker.hidden, true);
    const file = { name: `Library.${format}` }; input.files = [file]; input.dispatch('change'); await flush();
    assert.equal(saved.length, 0); assert.equal(picker.hidden, false);
    assert.deepEqual(select.children.map(option => option.textContent), ['Nod', 'Dance']);
    button('Cancel import').click(); assert.equal(picker.hidden, true); assert.equal(saved.length, 0);
    input.dispatch('change'); await flush(); select.value = '1'; button('Import selected animation').click(); await flush();
    assert.deepEqual(saved, [[file, { clipIndex: 1 }]]); assert.equal(picker.hidden, true);
    delete api.inspectEmoteImport; input.dispatch('change'); await flush();
    assert.match(root.querySelector('[role="alert"]').textContent, /updated Presence module/);
    let finish; api.inspectEmoteImport = () => new Promise(resolve => { finish = resolve; });
    input.dispatch('change'); built.onDispose(); finish([{ index: 0, label: 'Late clip' }]); await flush();
    assert.equal(picker.hidden, true); assert.equal(saved.length, 1);
});

test('bulk import UI reports progress and partial results, supports stop, and aborts on close', async t => {
    const h = createHarness(t), get = h.grid.modules.get; let operation;
    const api = { getEmoteParameters: () => ({}), listEmotes: () => [],
        inspectEmoteImport: async () => [{ index: 0, label: 'Dance' }, { index: 1, label: 'Walk' }],
        importEmoteLibrary: (file, options) => new Promise(resolve => { operation = { file, ...options, resolve }; }) };
    h.grid.modules.get = id => id === 'core.presence' ? { api } : get(id);
    const window = new AvatarEmotesWindow(h.grid, h.windowManager); window.init();
    const built = window.build(), root = built.content; h.document.body.append(root);
    t.after(() => { built.onDispose(); window.destroy(); });
    const input = root.querySelectorAll('input').find(input => input.type === 'file');
    const button = label => root.querySelectorAll('button').find(b => b.textContent === label);
    const status = root.querySelector('[role="status"]'), error = root.querySelector('[role="alert"]');
    input.files = [{ name: 'All.glb' }]; input.dispatch('change'); await flush();
    button('Import all animations').click();
    assert.equal(button('Import selected animation').disabled, true); assert.equal(button('Import animations…').disabled, true);
    operation.onProgress({ completed: 1, total: 2, label: 'Walk' }); h.grid.modules.emit('avatar:emotes-changed');
    assert.match(status.textContent, /2 of 2: Walk/);
    operation.resolve({ imported: [{}], skipped: [], errors: [{ label: 'Walk', message: 'Invalid keyframes.' }], cancelled: false }); await flush();
    assert.match(status.textContent, /1 imported.*1 failed/); assert.match(error.textContent, /Walk: Invalid keyframes/);
    h.grid.modules.emit('avatar:emotes-changed'); assert.equal(error.hidden, false);
    button('Import all animations').click(); button('Stop import').click(); assert.equal(operation.signal.aborted, true);
    operation.resolve({ imported: [], skipped: [{}], errors: [], cancelled: true }); await flush();
    assert.match(status.textContent, /Import stopped.*1 already/); assert.equal(button('Import all animations').disabled, false);
    button('Import all animations').click(); built.onDispose(); const text = status.textContent;
    assert.equal(operation.signal.aborted, true); operation.onProgress({ completed: 0, total: 2, label: 'Late' });
    operation.resolve({ imported: [], skipped: [], errors: [], cancelled: true }); await flush();
    assert.equal(status.textContent, text); assert.equal(window.views.size, 0);
});

test('VRM receiver controls handle unavailable desktops, bind errors and stale status replies', async t => {
    const h = createHarness(t);
    const previousWindow = globalThis.window;
    t.after(() => { globalThis.window = previousWindow; });
    globalThis.window = {};
    const pane = h.document.createElement('div'); h.document.body.append(pane);
    h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: {} });
    const controls = pane.querySelector('.cyb-vmc-settings');
    assert.ok(controls.querySelectorAll('button').every(button => button.disabled));
    assert.match(controls.querySelector('[role="status"]').textContent, /requires the desktop app/);
    pane._disposeAvatarView();

    let resolveStatus, pending = false;
    globalThis.window = { gridDesktop: { vmc: {
        status: () => pending ? new Promise(resolve => { resolveStatus = resolve; }) : Promise.resolve({ supported: true, running: false }),
        async start() { throw new Error('Port already in use'); },
        async stop() { return { supported: true, running: false }; }
    } } };
    const second = h.document.createElement('div'); h.document.body.append(second);
    h.cyberdeck._renderAvatarPane(second, { isSelf: true, profile: {} });
    const tabs = second.querySelectorAll('[role="tab"]');
    tabs[2].click(); await Promise.resolve();
    const view = second.querySelector('.cyb-vmc-settings');
    const start = view.querySelectorAll('button')[0];
    start.click(); await Promise.resolve();
    assert.match(view.querySelector('[role="alert"]').textContent, /Port already in use/);
    assert.equal(start.disabled, false, 'bind failure allows retry');
    tabs[0].click(); pending = true; tabs[2].click();
    second._disposeAvatarView();
    resolveStatus({ supported: true, running: true, port: 39539 }); await Promise.resolve();
    assert.equal(view.querySelector('input').disabled, false, 'disposed view ignores late status responses');
});

test('VRM scale defaults to 1, persists with the avatar, restores on reopen and resets independently of base height', t => {
    const h = createHarness(t);
    const commits = [];
    h.cyberdeck._commit = fields => commits.push(fields);
    let model = { kind: 'vrm', hash: 'a'.repeat(64), name: 'A.vrm', size: 100, height: 1.8 };
    const open = () => {
        const pane = h.document.createElement('div'); h.document.body.append(pane);
        h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: { avatarModel: model } });
        return pane;
    };
    const pane = open();
    const scale = pane.querySelector('[aria-label="Avatar scale"]');
    assert.equal(scale.value, '1'); assert.equal(scale.disabled, false);
    for (const [typed, expected] of [['2', 2], ['0.1', 0.25], ['100', 4], ['1.5', 1.5]]) {
        scale.value = typed; scale.dispatch('change');
        assert.equal(commits.at(-1).avatarModel.scale, expected);
        assert.equal(commits.at(-1).avatarModel.height, 1.8);
        assert.equal(scale.value, String(expected));
    }
    const count = commits.length;
    scale.value = ''; scale.dispatch('change');
    assert.equal(commits.length, count); assert.equal(scale.value, '1.5');
    model = commits.at(-1).avatarModel;
    const reopened = open();
    assert.equal(reopened.querySelector('[aria-label="Avatar scale"]').value, '1.5');
    reopened.querySelectorAll('button').find(b => b.textContent === 'Reset to 1.0×').click();
    assert.equal(commits.at(-1).avatarModel.scale, 1); assert.equal(commits.at(-1).avatarModel.height, 1.8);
    const newScale = reopened.querySelector('[aria-label="Avatar scale"]'); newScale.value = '2'; newScale.dispatch('change');
    reopened.querySelector('[aria-label="Reset base avatar height"]').click();
    assert.equal(commits.at(-1).avatarModel.height, 1.7); assert.equal(commits.at(-1).avatarModel.scale, 2);
    assert.equal(commits.at(-1).avatarModel.hash, model.hash);
    pane._dispose?.(); reopened._dispose?.();
});

test('VRM orbit origin supports manual height and current-height capture using the live scene API', (t) => {
    const h = createHarness(t);
    const model = { kind: 'vrm', hash: 'a'.repeat(64), name: 'A.vrm', size: 100, height: 1.7 };
    const get = h.grid.modules.get;
    const calls = [];
    let state = { avatarKey: `vrm:${model.hash}`, height: 0.3, currentHeight: 1.6, custom: false };
    let owner = 'original';
    h.grid.modules.get = id => id === 'core.scene' ? { api: {
        ...get(id).api,
        getAvatarOrbitOrigin: () => state,
        captureAvatarOrbitOrigin(options) { return this.setAvatarOrbitOriginHeight(state.currentHeight, options); },
        setAvatarOrbitOriginHeight(value, options) { calls.push({ value, options, owner }); state = { ...state, height: value, currentHeight: value, custom: true }; return state; }
    } } : get(id);
    const pane = h.document.createElement('div'); h.document.body.append(pane);
    h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: { avatarModel: model } });
    const input = pane.querySelector('[aria-label="VRM orbit origin height"]');
    assert.equal(input.disabled, false);
    const capture = pane.querySelectorAll('button').find(button => button.textContent === 'Use current camera height');
    capture.click();
    assert.equal(calls[0].value, 1.6);
    assert.equal(input.value, '1.6');
    owner = 'replacement';
    input.value = '1.75'; input.dispatch('change');
    assert.deepEqual(calls[1], { value: 1.75, options: { avatarKey: `vrm:${model.hash}` }, owner: 'replacement' });
    input.value = ''; input.dispatch('change');
    assert.equal(calls.length, 2, 'blank input cannot reset the origin');
    const disk = h.document.createElement('div'); h.document.body.append(disk);
    h.cyberdeck._renderAvatarPane(disk, { isSelf: true, profile: {} });
    assert.equal(disk.querySelector('[aria-label="VRM orbit origin height"]').disabled, true);
});


test('avatar dropdown shows a disc icon in its selection and menu', (t) => {
    const h = createHarness(t);
    const pane = h.document.createElement('div'); h.document.body.append(pane);
    h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: {} });
    const trigger = pane.querySelector('[aria-label="Avatar from inventory"]');
    const menu = pane.querySelector('[role="menu"]');
    const disc = menu.querySelector('[role="menuitemradio"]');
    assert.equal(trigger.children[0].children[0].dataset.icon, 'identityDisc');
    assert.equal(trigger.children[0].children[1].textContent, 'Identity Disk');
    assert.equal(disc.children[0].dataset.icon, 'identityDisc');
    assert.equal(disc.children[1].textContent, 'Identity Disk');
    let focused = false;
    disc.focus = () => { focused = true; };
    trigger.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
    assert.equal(focused, true, 'keyboard navigation focuses the disc entry');
    disc.click();
    assert.equal(menu.hidden, true);
    assert.equal(trigger.children[0].children[0].dataset.icon, 'identityDisc');
});

test('avatar dropdown removes only Cyberdeck entries through the live UI API and remembers removal', async (t) => {
    const h = createHarness(t);
    const a = { cid: 'a', name: 'A.vrm', hash: 'a'.repeat(64), size: 100 };
    const b = { cid: 'b', name: 'B.vrm', hash: 'b'.repeat(64), size: 100 };
    const get = h.grid.modules.get;
    const calls = [];
    let owner = 'original'; let available = false;
    let current = { ...a, kind: 'vrm', height: 1.7, fallback: { ...b, kind: 'vrm' } };
    const saved = new Map();
    h.grid.storage = { get: (key, fallback) => saved.get(key) ?? fallback, set: (key, value) => saved.set(key, value) };
    h.grid.modules.get = id => id === 'core.inventory' ? { api: {
        getItems: () => [a, { cid: 'folder', isDirectory: true, children: [b] }],
        deleteAvatar() { assert.fail('Cyberdeck must not delete files'); }
    } } : id === 'core.ui' ? { api: { removeAvatarFromCyberdeck(hash) {
        calls.push({ hash, owner }); return available && removeAvatarFromCyberdeck(h.grid, hash);
    } } } : id === 'core.users' ? { api: { getCurrentUser: () => ({ avatarModel: current }),
        updateProfile: fields => { current = fields.avatarModel; } } } : get(id);
    const pane = h.document.createElement('div'); h.document.body.append(pane);
    h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: { avatarModel: current } });
    const menu = pane.querySelector('[role="menu"]');
    assert.equal(menu.hidden, true);
    assert.equal(menu.children[0].querySelectorAll('button').length, 1, 'Identity Disk has no remove action');
    const trigger = pane.querySelector('[aria-label="Avatar from inventory"]');
    assert.equal(trigger.querySelector('[data-icon="identityDisc"]'), null, 'a VRM selection keeps its own label');
    trigger.click(); assert.equal(menu.hidden, false);
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    let remove = pane.querySelector('[aria-label="Remove B.vrm from Cyberdeck"]');
    assert.match(remove.style.cssText, /color:#f87171/);
    h.document.activeElement = h.document.body;
    menu.parentNode.dispatch('focusout', { relatedTarget: remove });
    await flush();
    assert.equal(menu.hidden, false, 'moving focus from the trigger to a menu action must not close it before the click');
    owner = 'replacement'; remove.click(); await flush();
    assert.deepEqual(calls[0], { hash: b.hash, owner: 'replacement' });
    assert.ok(pane.querySelector('[aria-label="Remove B.vrm from Cyberdeck"]'), 'failed removal keeps the entry');
    available = true; remove.click(); await flush();
    assert.equal(pane.querySelector('[aria-label="Remove B.vrm from Cyberdeck"]'), null);
    assert.equal(trigger.children[0].textContent, 'A.vrm', 'removing another avatar preserves the selection');
    assert.equal(current.fallback, undefined, 'removing the fallback clears only that choice');
    pane.querySelector('[aria-label="Remove A.vrm from Cyberdeck"]').click(); await flush();
    assert.equal(trigger.children[0].children[1].textContent, 'Identity Disk');
    assert.equal(trigger.children[0].children[0].dataset.icon, 'identityDisc', 'returning to the disc restores its icon');
    assert.equal(pane.querySelectorAll('.cyb-avatar-delete').length, 0);
    trigger.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
    assert.equal(menu.hidden, false);
    menu.dispatch('keydown', { key: 'Escape', preventDefault() {} });
    assert.equal(menu.hidden, true);
    pane.remove();
    const reopened = h.document.createElement('div'); h.document.body.append(reopened);
    h.cyberdeck._renderAvatarPane(reopened, { isSelf: true, profile: { avatarModel: current } });
    assert.equal(reopened.querySelectorAll('.cyb-avatar-delete').length, 0, 'kept inventory files do not reappear after reopening');
    assert.equal(h.grid.modules.get('core.inventory').api.getItems()[0], a, 'source records remain intact');
    assert.deepEqual([...hiddenAvatarHashes(h.grid)], [b.hash, a.hash]);
});

test('the legacy avatar removal API cannot delete inventory, world files or blobs', async () => {
    const record = { cid: 'avatar', name: 'A.vrm', hash: 'a'.repeat(64), size: 100 };
    const other = { cid: 'text', name: 'notes.txt', hash: 'b'.repeat(64) };
    const folder = { children: [record, other] };
    const world = [{ id: 'world-vrm', data: { ...record } }], before = structuredClone({ folder, world });
    let current = { kind: 'vrm', hash: record.hash, size: 100, height: 1.9, scale: 1.2 };
    const saved = new Map();
    const module = { manager: { removeItems() { assert.fail('must keep Inventory records'); } }, grid: {
        storage: { get: (key, fallback) => saved.get(key) ?? fallback, set: (key, value) => saved.set(key, value) },
        modules: { get(id) {
            if (id === 'core.ui') return { api: { removeAvatarFromCyberdeck: hash => removeAvatarFromCyberdeck(module.grid, hash) } };
            if (id === 'core.users') return { api: { getCurrentUser: () => ({ avatarModel: current }), updateProfile: fields => { current = fields.avatarModel; } } };
            assert.fail(`removal must not access ${id}`);
        } }
    } };
    const remove = args => InventoryModule.api.deleteAvatar.call(module, args);
    const target = { cid: record.cid, path: ['nested'], hash: record.hash };
    assert.equal(await remove(target), true);
    assert.equal(current.kind, 'disc'); assert.equal(current.height, 1.9); assert.equal(current.scale, 1.2);
    assert.equal(await remove(target), true, 'repeated removal is harmless');
    assert.equal(await remove({ hash: 'disc' }), false);
    assert.deepEqual({ folder, world }, before);
});


test('Cyberdeck removal preserves selection on failed persistence and rolls back a failed profile change', () => {
    const model = { kind: 'vrm', hash: 'a'.repeat(64), size: 100 };
    let hidden = [], failStorage = true, updates = 0;
    const grid = { storage: { get: () => hidden, set: (key, value) => { if (failStorage) return false; hidden = value; } },
        modules: { get: () => ({ api: { getCurrentUser: () => ({ avatarModel: model }), updateProfile() { updates++; throw new Error('profile failed'); } } }) } };
    assert.throws(() => removeAvatarFromCyberdeck(grid, model.hash), /Could not save/);
    assert.equal(updates, 0); assert.deepEqual(hidden, []);
    failStorage = false;
    assert.throws(() => removeAvatarFromCyberdeck(grid, model.hash), /profile failed/);
    assert.deepEqual(hidden, []); assert.equal(model.kind, 'vrm');
    grid.ctx = { signal: AbortSignal.abort() };
    assert.equal(removeAvatarFromCyberdeck(grid, model.hash), false);
    assert.deepEqual(hidden, []);
});

test('VRM fallback picker lists inventory alternates, clears independently, and cancels stale reads', async (t) => {
    const h = createHarness(t);
    const primary = { kind: 'vrm', hash: 'a'.repeat(64), size: 100, name: 'Primary.vrm' };
    const light = { kind: 'vrm', cid: 'light', hash: 'b'.repeat(64), size: 80, name: 'Light.vrm' };
    const get = h.grid.modules.get;
    const commits = []; const reads = [];
    let completeRead;
    h.cyberdeck._commit = fields => commits.push(fields);
    h.grid.modules.get = id => id === 'core.inventory' ? { api: {
        getItems: () => [primary, { cid: 'folder', isDirectory: true, children: [light] }],
        readFiles(records) { reads.push(records); return new Promise(resolve => { completeRead = resolve; }); }
    } } : get(id);
    const pane = h.document.createElement('div'); h.document.body.append(pane);
    h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: { avatarModel: { ...primary, fallback: light } } });
    const picker = pane.querySelector('[aria-label="Fallback VRM avatar"]');
    assert.ok(picker, 'fallback control is in VRM settings');
    assert.equal(picker.children.length, 2, 'primary is excluded and fallback is deduplicated');
    assert.equal(picker.value, light.hash);
    picker.value = ''; picker.dispatch('change');
    assert.equal(commits.at(-1).avatarModel.hash, primary.hash);
    assert.equal(commits.at(-1).avatarModel.fallback, undefined);
    picker.value = light.hash; picker.dispatch('change');
    assert.deepEqual(reads, [[{ cid: 'light', path: ['folder'] }]]);
    picker.value = ''; picker.dispatch('change');
    const count = commits.length;
    completeRead([{ meta: light, blob: new Blob(['bad']) }]); await flush();
    assert.equal(commits.length, count, 'late work cannot restore an alternate that was cleared');
    picker.value = light.hash; picker.dispatch('change');
    completeRead([{ meta: light, blob: new Blob(['bad']) }]); await flush();
    assert.equal(commits.length, count, 'invalid VRMs cannot become the fallback');
});

test('removing a fallback VRM from Cyberdeck clears only the alternate and keeps its inventory file', () => {
    const light = { cid: 'light', name: 'Light.vrm', hash: 'b'.repeat(64), size: 80 };
    let current = { kind: 'vrm', hash: 'a'.repeat(64), size: 100, fallback: light };
    const saved = new Map();
    const grid = { storage: { get: (key, fallback) => saved.get(key) ?? fallback, set: (key, value) => saved.set(key, value) }, modules: { get(id) {
        if (id === 'core.users') return { api: { getCurrentUser: () => ({ avatarModel: current }), updateProfile: fields => { current = fields.avatarModel; } } };
        assert.fail(`must not access ${id}`);
    } } };
    assert.equal(removeAvatarFromCyberdeck(grid, light.hash), true);
    assert.equal(current.hash, 'a'.repeat(64));
    assert.equal(current.fallback, undefined);
    assert.equal(hiddenAvatarHashes(grid).has(light.hash), true);
    assert.equal(light.cid, 'light');
});

test('VRM world drop copies and validates one avatar without changing the world source', async t => {
    const h = createHarness(t);
    const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Node test' } });
    t.after(() => Object.defineProperty(globalThis, 'navigator', previousNavigator));
    const { makeMinimalVRMBlob } = await import('./helpers/vrm-fixture.mjs');
    const { AssetManager } = await import('../src/modules/core/assets/AssetManager.js');
    globalThis.ProgressEvent ||= class { constructor(type, options) { this.type = type; Object.assign(this, options); } };
    const assets = new AssetManager({ modules: { get: () => null } }); t.after(() => assets.destroy());
    const blob = makeMinimalVRMBlob();
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex');
    const entity = { id: 'world-avatar', type: 'core:file', data: { hash, name: 'Drop.vrm', size: blob.size } };
    const get = h.grid.modules.get; const preserved = [], writes = [], commits = [];
    h.cyberdeck._commit = fields => commits.push(fields);
    h.grid.modules.get = id => id === 'core.entities' ? { api: { get: key => key === entity.id ? entity : null } }
        : id === 'core.files' ? { api: { ensureBlob: async key => { assert.equal(key, entity.id); return blob; } } }
        : id === 'core.assets' ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }
        : id === 'core.inventory' ? { api: { getItems: () => [], addFile: async file => { writes.push(file); return { ...entity.data, cid: 'copied' }; } } } : get(id);
    const pane = h.document.createElement('div'); h.document.body.append(pane);
    h.cyberdeck._renderAvatarPane(pane, { isSelf: true, profile: {} });
    const target = pane.querySelector('.cyb-avatar-drop');
    assert.equal(target.dataset.gridEntityDrop, 'core:file');
    let response, consumed = false;
    target.dispatch('grid:entity-drop', { detail: { entityIds: [entity.id],
        preserveEntities: ids => preserved.push(...ids), respondWith: promise => { response = promise; } },
        preventDefault() { consumed = true; }, stopPropagation() {} });
    await response;
    assert.equal(consumed, true); assert.deepEqual(preserved, [entity.id]);
    assert.equal(writes.length, 1, pane.querySelector('[role="status"]').textContent);
    assert.equal(writes[0].name, 'Drop.vrm', 'a world Blob must keep its VRM filename in inventory');
    assert.deepEqual(await writes[0].arrayBuffer(), await blob.arrayBuffer());
    assert.equal(commits.at(-1).avatarModel.hash, hash);
    assert.deepEqual(entity.data, { hash, name: 'Drop.vrm', size: blob.size }, 'source metadata stays unchanged');
    response = null;
    target.dispatch('grid:entity-drop', { detail: { entityIds: ['not-a-file'] }, preventDefault() { throw new Error('must stay in world'); } });
    assert.equal(response, null);
});

test('server settings show administrative controls only for the owner or appointed admins', async t => {
    const h = createHarness(t);
    const { ServerIdentitySettings } = await import('../src/modules/core/ui/ServerIdentitySettings.js');
    let myKey = 'regular'; let reads = 0;
    const state = { claim: { claim: { ownerPublicKey: 'owner', generation: 1 } }, administration: { mobileAccess: false, guestProfilesAllowed: true, admins: ['admin'], canManage: true } };
    const guestChanges = [];
    const grid = { modules: { get: id => id === 'core.crypto' ? { api: { getPublicKey: () => myKey } } : id === 'core.network' ? { api: {
        getServerIdentity: async () => state,
        setServerGuestProfilesAllowed: async allowed => { guestChanges.push(allowed); state.administration.guestProfilesAllowed = allowed; },
        listServerProfiles: async () => { reads++; return { profiles: [
            { id: 'owner-profile', name: 'Owner', publicKey: 'owner', role: 'owner', status: 'enabled' },
            { id: 'user-profile', name: 'User', publicKey: 'user', role: 'user', status: 'enabled' }
        ] }; }
    } } : null } };
    const pane = h.document.createElement('div'); h.document.body.append(pane);
    const view = new ServerIdentitySettings(grid); view.render(pane); await flush();
    assert.equal(pane.querySelector('[aria-label="Allow mobile access"]').disabled, true);
    assert.equal(pane.querySelector('[aria-label="Allow guest profiles"]').disabled, true);
    assert.equal(reads, 0);
    myKey = 'admin'; await view.refresh(); await flush();
    assert.equal(pane.querySelector('[aria-label="Allow mobile access"]').disabled, false);
    const guests = pane.querySelector('[aria-label="Allow guest profiles"]');
    assert.equal(guests.disabled, false); assert.equal(guests.checked, true);
    guests.checked = false; await guests.onchange();
    assert.deepEqual(guestChanges, [false]);
    assert.equal(pane.querySelector('[aria-label="Allow guest profiles"]').checked, false);
    assert.equal(pane.querySelectorAll('button').some(b => b.textContent === 'Make administrator'), false);
    myKey = 'owner'; await view.refresh(); await flush();
    assert.equal(pane.querySelectorAll('button').some(b => b.textContent === 'Make administrator'), true);
    assert.equal(pane.querySelectorAll('button').filter(b => b.textContent === 'Delete profile and data…').length, 1, 'owner has no delete action');
    state.administration.canManage = false; await view.refresh(); await flush();
    assert.equal(pane.querySelector('[aria-label="Allow guest profiles"]').disabled, true, 'remote renderers cannot change guest policy');
    state.administration.canManage = true; delete state.administration.guestProfilesAllowed;
    await view.refresh(); await flush();
    assert.equal(pane.querySelector('[aria-label="Allow guest profiles"]').disabled, true, 'older backends cannot gain policy support from a core image');
});

test('compact module menus retain all lifecycle, export, help, and removal options', async (t) => {
    const { cyberdeck, grid } = createHarness(t);
    let menu;
    const calls = [];
    const originalGet = grid.modules.get.bind(grid.modules);
    grid.modules.get = (id) => id === 'core.ui'
        ? { api: { showContextMenu(_x, _y, items) { menu = items; } } } : originalGet(id);
    grid.modules.getSpaceModuleUsage = () => ({ count: 1 });
    grid.modules.setEnabled = async (...args) => calls.push(['enabled', ...args]);
    grid.modules.reloadFromCode = async (...args) => calls.push(['reload', ...args]);
    grid.modules.enableInstalled = async (id) => calls.push(['load', id]);
    grid.modules.uninstall = async (id) => calls.push(['uninstall', id]);
    cyberdeck._moduleOp = async (fn) => fn();
    const data = { id: 'ext.game', state: 'active', isCore: false, installed: true,
        installKind: 'code', code: 'export default {};', integrity: 'sha256-' + 'a'.repeat(64),
        disabledPersistent: true, manifest: { type: 'user' } };
    const helpPages = Array.from({ length: 14 }, (_, index) => ({ id: `ext.game:p${index}`, title: `Page ${index}` }));
    const row = cyberdeck._buildModuleRow(data, { helpPages });
    row.querySelector('.cyb-mod-menu').onclick({ stopPropagation() {} });
    const labels = menu.filter((item) => item.label).map((item) => item.label);
    for (const label of ['Keep enabled outside this space', 'Disable (skipped at the next launch)',
        'Reload (hot swap)', 'Stop now (keep installed)', 'Rescan source',
        'Download exact pinned JavaScript', 'Download portable pinned descriptor',
        'Clear related data for ext.game…', 'Uninstall ext.game…', 'Help page: Page 13']) {
        assert.ok(labels.includes(label), `${label} stays reachable`);
    }
    assert.equal(row.querySelector('.cyb-mod-actions').children.length, 1);
    await menu.find((item) => item.label === 'Reload (hot swap)').action();
    assert.deepEqual(calls.map(([name]) => name), ['reload'], 'reloading does not personally enable a space module');
    await menu.find((item) => item.label === 'Keep enabled outside this space').action();
    assert.deepEqual(calls.at(-1), ['enabled', 'ext.game', true, { persist: true }]);
    menu.find((item) => item.label === 'Uninstall ext.game…').action();
    assert.equal(calls.some(([name]) => name === 'uninstall'), false);
    await menu.find((item) => item.label === 'Uninstall ext.game').action();
    assert.deepEqual(calls.at(-1), ['uninstall', 'ext.game']);

    const unloaded = cyberdeck._buildModuleRow({ ...data, state: undefined });
    unloaded.dispatch('contextmenu', { clientX: 1, clientY: 2 });
    assert.ok(menu.some((item) => item.label === 'Enable and load now'));
    assert.equal(menu.some((item) => item.label === 'Stop now (keep installed)'), false);
    await menu.find((item) => item.label === 'Enable and load now').action();
    assert.deepEqual(calls.at(-1), ['load', 'ext.game']);
});

async function coreImagesPane(t, snapshot) {
    const priorDocument = globalThis.document;
    globalThis.document = new FakeDocument();
    t.after(() => { globalThis.document = priorDocument; });
    const deleted = [];
    let answer;
    let confirmation;
    const manager = {
        getChannel: () => 'auto',
        isAutoCheckEnabled: () => false,
        getStatus: async () => ({}),
        describeStatus: () => 'Ready',
        isGithubTokenStored: async () => false,
        getCoreImageStatus: async () => snapshot,
        describeCoreImageStatus: () => 'Bundled core',
        coreImageDeletionUnavailableReason: UpdateManager.prototype.coreImageDeletionUnavailableReason,
        deleteCoreImage: async (id) => {
            deleted.push(id);
            snapshot.installed = snapshot.installed.filter((image) => image.imageId !== id);
        }
    };
    const module = { manager, grid: { modules: { get: () => ({ api: {
        confirm: (options) => {
            confirmation = options;
            return new Promise((resolve) => {
                answer = resolve;
                options.signal.addEventListener('abort', () => resolve(false), { once: true });
            });
        },
        showNotification() {}
    } }) } } };
    const pane = document.createElement('div');
    const dispose = UpdateModule._renderSettings.call(module, pane);
    t.after(dispose);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await settle();
    return { pane, module, deleted, dispose, settle,
        get confirmation() { return confirmation; },
        answer: (value) => answer(value) };
}

const installedCoreFixture = () => ({
    capabilities: { deleteInstalledImage: true },
    activeImageId: 'active',
    installed: [
        { imageId: 'active', version: '1', channel: 'stable', active: true, deletionReason: 'Active image is protected.' },
        { imageId: 'old', version: '1', channel: 'branch', deletionReason: null },
        { imageId: 'unreadable', invalid: true, deletionReason: null }
    ]
});

test('bulk core image deletion confirms exact targets and preserves protected and newly installed images', async (t) => {
    const snapshot = installedCoreFixture();
    const harness = await coreImagesPane(t, snapshot);
    const button = harness.pane.querySelector('.cyb-core-images-delete-all');
    button.click();
    assert.deepEqual(harness.deleted, []);
    assert.equal(button.disabled, true);
    assert.match(harness.confirmation.message, /Image ID: old/);
    assert.match(harness.confirmation.message, /Image ID: unreadable/);
    assert.doesNotMatch(harness.confirmation.message, /Image ID: active/);
    snapshot.installed.push({ imageId: 'new', deletionReason: null });
    snapshot.installed.find((image) => image.imageId === 'old').deletionReason = 'Now pending';
    harness.answer(true);
    await harness.settle();
    assert.deepEqual(harness.deleted, ['unreadable']);
    assert.deepEqual(snapshot.installed.map((image) => image.imageId), ['active', 'old', 'new']);
});

test('bulk core image deletion handles cancellation, unload, and partial failures', async (t) => {
    const harness = await coreImagesPane(t, installedCoreFixture());
    const button = harness.pane.querySelector('.cyb-core-images-delete-all');
    button.click();
    harness.answer(false);
    await harness.settle();
    assert.deepEqual(harness.deleted, []);
    const originalDelete = harness.module.manager.deleteCoreImage;
    harness.module.manager.deleteCoreImage = async (id) => {
        if (id === 'old') throw new Error('Now needed for rollback');
        return originalDelete(id);
    };
    button.click();
    harness.answer(true);
    await harness.settle();
    assert.deepEqual(harness.deleted, ['unreadable']);
    assert.ok(harness.pane.querySelectorAll('.cyb-settings-description')
        .some((element) => /Now needed for rollback/.test(element.textContent)));
    button.click();
    harness.dispose();
    harness.answer(true);
    await harness.settle();
    assert.deepEqual(harness.deleted, ['unreadable']);
});

test('bulk core image deletion removes every unused image and disables when only protected images remain', async (t) => {
    const harness = await coreImagesPane(t, installedCoreFixture());
    const button = harness.pane.querySelector('.cyb-core-images-delete-all');
    button.click();
    harness.answer(true);
    await harness.settle();
    assert.deepEqual(harness.deleted, ['old', 'unreadable']);
    assert.equal(button.disabled, true);
    assert.equal(harness.pane.querySelectorAll('.cyb-core-image-row').length, 1);
});

test('bulk core image deletion is disabled when the host is too old', async (t) => {
    const snapshot = installedCoreFixture();
    snapshot.capabilities.deleteInstalledImage = false;
    const harness = await coreImagesPane(t, snapshot);
    assert.equal(harness.pane.querySelector('.cyb-core-images-delete-all').disabled, true);
});

test('Core runtime lists every image with its own delete control and protection reason', async (t) => {
    const { pane } = await coreImagesPane(t, installedCoreFixture());
    const rows = pane.querySelectorAll('.cyb-core-image-row');
    assert.equal(rows.length, 3);
    assert.equal(rows[0].querySelector('button').disabled, true);
    assert.equal(rows[0].querySelector('.cyb-core-image-protection').textContent, 'Active image is protected.');
    assert.equal(rows[1].querySelector('button').disabled, false);
    assert.equal(rows[2].querySelector('button').disabled, false);
    assert.match(rows[2].querySelector('.cyb-core-image-name').textContent, /Unreadable/);
    assert.match(rows[2].querySelector('button').getAttribute('aria-label'), /unreadable/);
});

test('Core image deletion waits for confirmation and keeps the clicked identity when selection changes', async (t) => {
    const harness = await coreImagesPane(t, installedCoreFixture());
    harness.pane.querySelectorAll('.cyb-core-image-delete')[1].click();
    assert.deepEqual(harness.deleted, []);
    assert.match(harness.confirmation.message, /Image ID: old\n/);
    harness.pane.querySelector('select').value = 'unreadable';
    harness.answer(true);
    await harness.settle();
    assert.deepEqual(harness.deleted, ['old']);
    assert.equal(harness.pane.querySelectorAll('.cyb-core-image-row').length, 2);
});

test('cancelled or disposed Core runtime confirmations never delete an image', async (t) => {
    const harness = await coreImagesPane(t, installedCoreFixture());
    harness.pane.querySelectorAll('.cyb-core-image-delete')[1].click();
    harness.answer(false);
    await harness.settle();
    assert.deepEqual(harness.deleted, []);
    harness.pane.querySelectorAll('.cyb-core-image-delete')[1].click();
    harness.dispose();
    harness.answer(true);
    await harness.settle();
    assert.deepEqual(harness.deleted, []);
});

test('Core runtime disables row deletion on older hosts', async (t) => {
    const snapshot = installedCoreFixture();
    snapshot.capabilities.deleteInstalledImage = false;
    const harness = await coreImagesPane(t, snapshot);
    for (const button of harness.pane.querySelectorAll('.cyb-core-image-delete')) assert.equal(button.disabled, true);
    assert.match(harness.pane.querySelector('.cyb-core-image-protection').textContent, /full Grid app\/server/);
});

test('Core runtime retains a server refusal without removing the image row', async (t) => {
    const supported = await coreImagesPane(t, installedCoreFixture());
    supported.module.manager.deleteCoreImage = async () => { throw new Error('Image is now needed for rollback.'); };
    supported.pane.querySelectorAll('.cyb-core-image-delete')[1].click();
    supported.answer(true);
    await supported.settle();
    assert.ok(supported.pane.querySelectorAll('div').some((element) => /Could not delete core image: Image is now needed for rollback/.test(element.textContent)));
    assert.equal(supported.pane.querySelectorAll('.cyb-core-image-row').length, 3);
});


test('avatar presets apply independently to both scopes, preserve custom values, and report write failures', async (t) => {
    const custom = { ...AVATAR_QUALITY_PRESETS.medium, bytes: 27 * 1024 * 1024 };
    const harness = settingsHarness(t, { settings: {
        [AVATAR_LIMITS_SETTING]: { own: custom, remote: AVATAR_QUALITY_PRESETS.low }
    } });
    const pane = createAvatarLimitSettings(harness.grid);
    await pane._ready;
    const buttons = pane.querySelectorAll('button');
    const preset = (scope, quality) => buttons.find(button =>
        button.getAttribute('aria-label') === `${scope}: ${quality}`);
    assert.equal(buttons.filter(button => ['Low', 'Medium', 'High'].includes(button.textContent)).length, 6);
    assert.equal(preset('Your avatar', 'Medium').getAttribute('aria-pressed'), 'false', 'custom budget is retained');
    assert.equal(preset('Other people’s avatars', 'Low').getAttribute('aria-pressed'), 'true');
    preset('Other people’s avatars', 'Medium').dispatch('click');
    await flush();
    assert.deepEqual(harness.writes.at(-1).value, { own: custom, remote: AVATAR_QUALITY_PRESETS.medium });
    assert.equal(preset('Other people’s avatars', 'Medium').getAttribute('aria-pressed'), 'true');
    preset('Your avatar', 'High').dispatch('click');
    await flush();
    assert.deepEqual(harness.writes.at(-1).value, { own: AVATAR_QUALITY_PRESETS.high, remote: AVATAR_QUALITY_PRESETS.medium });
    assert.equal(harness.events.at(-1).event, 'settings:changed');
    const storage = harness.grid.modules.get('core.storage').api;
    storage.setUserSetting = async () => false;
    preset('Other people’s avatars', 'Low').dispatch('click');
    await flush();
    assert.equal(preset('Other people’s avatars', 'Medium').getAttribute('aria-pressed'), 'true', 'failed save retains current selection');
    assert.equal(pane.querySelectorAll('p').at(-1).textContent, 'Avatar limits could not be saved');
    pane._dispose();
    assert.ok(buttons.every(button => button.disabled), 'disposed controls cannot write settings');
});


test('saved Data Previews Cyberdecks reopen under Settings Graphics', (t) => {
    const { grid } = settingsHarness(t);
    const deck = Object.create(CyberdeckWindow.prototype);
    deck.grid = grid;
    deck._render = root => { deck._syncParams(root); };
    deck._resolveUser = () => ({ isSelf: true });
    const params = { user: 'me', tab: 'data', dataTab: 'previews' };
    const { content } = deck._buildOptions(params);
    assert.equal(content._cyb.tab, 'settings');
    assert.equal(content._cyb.settingsTab, 'graphics');
    assert.equal(params.tab, 'settings');
    assert.equal(params.settingsTab, 'graphics');
    assert.equal(params.dataTab, 'overview');
});


test('crouch toggle preference survives reopening General settings', async t => {
    const h = settingsHarness(t), pane = createGeneralPane(h.grid); await pane._ready;
    const toggle = pane.querySelector('[data-setting-key="crouchToggle"]');
    assert.equal(toggle.checked, false);
    toggle.checked = true; toggle.dispatch('change'); await flush();
    const reopened = createGeneralPane(h.grid); await reopened._ready;
    assert.equal(reopened.querySelector('[data-setting-key="crouchToggle"]').checked, true);
    pane._dispose(); reopened._dispose();
});

test('VRM disclosures preserve open state across view recreation without changing tracking', async t => {
    const { createSettingsDisclosure } = await import('../src/modules/core/ui/SettingsDisclosure.js');
    const h = createHarness(t), saved = new Map();
    h.grid.storage = { get: key => saved.get(key), set: (key, value) => saved.set(key, value) };
    const first = createSettingsDisclosure(h.grid, 'origin', 'Camera orbit origin');
    h.document.body.append(first.section); assert.equal(first.section.open, false);
    first.section.open = true; first.section.dispatch('toggle');
    const reopened = createSettingsDisclosure(h.grid, 'origin', 'Camera orbit origin');
    assert.equal(reopened.section.open, true);
    assert.equal(createSettingsDisclosure(h.grid, 'vmc', 'OSC / VMC tracking').section.open, false);
});


test('emote file picker accepts mixed multi-selection and queues every file with visible file progress/errors', async t => {
    const h = createHarness(t), get = h.grid.modules.get; let operation;
    const api = { getEmoteParameters: () => ({}), listEmotes: () => [],
        importEmoteFiles: (files, options) => new Promise(resolve => { operation = { files, ...options, resolve }; }) };
    h.grid.modules.get = id => id === 'core.presence' ? { api } : get(id);
    const window = new AvatarEmotesWindow(h.grid, h.windowManager); window.init();
    const built = window.build(), root = built.content; h.document.body.append(root);
    t.after(() => { built.onDispose(); window.destroy(); });
    const input = root.querySelectorAll('input').find(input => input.type === 'file'); assert.equal(input.multiple, true);
    const files = [{ name: 'First.fbx' }, { name: 'Other.bvh' }, { name: 'Face.vrma' }];
    const button = label => root.querySelectorAll('button').find(b => b.textContent === label);
    const status = root.querySelector('[role="status"]');
    input.files = files; input.dispatch('change'); await flush();
    assert.equal(button('Import selected animation').hidden, true);
    assert.deepEqual(root.querySelector('[aria-label="Selected animation files"]').children.map(n => n.textContent), files.map(f => f.name));
    assert.equal(operation, undefined); button('Import all animations').click(); assert.deepEqual(operation.files, files);
    operation.onProgress({ fileIndex: 1, fileTotal: 3, file: 'Other.bvh', stage: 'reading', label: 'Other.bvh' });
    assert.match(status.textContent, /File 2 of 3.*Reading Other.bvh/);
    operation.resolve({ imported: [{}, {}], skipped: [{}], errors: [{ file: 'First.fbx', label: 'Bad take', message: 'Bake to one layer.' }], cancelled: false }); await flush();
    assert.match(status.textContent, /2 imported.*1 already.*1 failed/);
    assert.match(root.querySelector('[role="alert"]').textContent, /First.fbx \/ Bad take: Bake to one layer/);
    button('Cancel import').click(); input.files = Array(65).fill(files[0]); input.dispatch('change'); await flush();
    assert.match(root.querySelector('[role="alert"]').textContent, /64/);
});


test('Advanced avatar limits save on leaving a field, merge quick edits, and refuse unusable numbers', async (t) => {
    const harness = settingsHarness(t);
    const pane = createAvatarLimitSettings(harness.grid);
    await pane._ready;
    const field = (name) => pane.querySelectorAll('input').find((input) => input.getAttribute('aria-label') === name);
    const enter = (input, value) => { input.value = value; input.dispatch('input'); input.dispatch('change'); };
    const stored = async () => (await harness.grid.modules.get('core.storage').api.getUserSettings())[AVATAR_LIMITS_SETTING];
    assert.equal(pane.querySelectorAll('button').some((button) => /^Save/.test(button.textContent)), false);

    const size = field('Other people’s avatars: File size (MiB)');
    const edge = field('Other people’s avatars: Maximum texture edge (px)');
    enter(size, '20');
    enter(edge, '1024');
    await flush();
    assert.equal((await stored()).remote.bytes, 20 * 1024 * 1024, 'the second edit keeps the first');
    assert.equal((await stored()).remote.textureDimension, 1024);

    for (const bad of ['', '-1', '99999']) {
        const writes = harness.writes.length;
        enter(size, bad);
        await flush();
        assert.equal(size.value, '20', bad);
        assert.equal(harness.writes.length, writes);
    }

    edge.value = '512';
    edge.dispatch('input');
    pane._dispose();
    await flush();
    assert.equal((await stored()).remote.textureDimension, 512, 'leaving the tab mid-edit still saves');
});

test('Keybinds shows readable names and asks before resetting the layout', async (t) => {
    const harness = settingsHarness(t, {
        bindings: [{ key: 'KeyQ', action: 'rotateLeft' }, { key: 'KeyJ', action: 'ext.demo:jump' }]
    });
    const api = harness.grid.modules.get('core.ui').api;
    let answer, asked = 0;
    api.confirm = ({ signal }) => { asked++; return new Promise((resolve) => {
        answer = resolve;
        signal.addEventListener('abort', () => resolve(false));
    }); };
    const pane = createKeybindsPane(harness.grid);
    const names = pane.querySelectorAll('.cyb-keybind-action');
    assert.deepEqual(names.map((name) => name.textContent), ['Rotate camera left', 'ext.demo:jump']);
    assert.equal(names[0].title, 'rotateLeft', 'the id stays available for module authors');

    const click = () => pane.querySelector('.cyb-keybind-reset').onclick();
    let done = click();
    click();
    assert.equal(asked, 1, 'a double click asks once');
    answer(false);
    await done;
    assert.deepEqual(harness.bindingCalls, []);

    done = click();
    answer(true);
    await done;
    assert.deepEqual(harness.bindingCalls, [{ op: 'reset' }]);

    done = click();
    harness.inputApi.getBindings = () => [{ key: 'KeyX', action: 'rotateLeft' }];
    answer(true);
    await done;
    assert.equal(harness.bindingCalls.length, 1, 'a layout changed meanwhile is kept');
    assert.match(harness.notifications.at(-1), /were not reset/);

    done = click();
    harness.swapInput('reloaded');
    answer(true);
    await done;
    assert.equal(harness.bindingCalls.length, 1, 'the answer does not carry over to a reloaded module');

    done = click();
    pane._dispose();
    await done;
    assert.equal(harness.bindingCalls.length, 1, 'closing the pane cancels the question');
});

test('Look speed previews while dragging, saves on release, and can be reset', async (t) => {
    const harness = settingsHarness(t, { settings: { lookSensitivity: 2 } });
    const pane = createGeneralPane(harness.grid);
    await pane._ready;
    const slider = pane.querySelector('[data-setting-key="lookSensitivity"]');
    const reset = pane.querySelector('.cyb-look-speed').querySelector('button');
    assert.equal(slider.value, '2');
    slider.value = '0.5';
    slider.dispatch('input');
    assert.deepEqual(harness.writes, []);
    assert.deepEqual(harness.events.at(-1), { event: 'settings:changed', payload: { key: 'lookSensitivity', value: 0.5 } });
    slider.dispatch('change');
    await flush();
    assert.deepEqual(harness.writes, [{ key: 'lookSensitivity', value: 0.5 }]);
    reset.dispatch('click');
    await flush();
    assert.deepEqual(harness.writes.at(-1), { key: 'lookSensitivity', value: 1 });
    assert.equal(reset.disabled, true);
    const invert = pane.querySelector('[data-setting-key="invertLookY"]');
    assert.equal(invert.checked, false);
    // A slow save must not pull back a drag that started after it.
    const storage = harness.grid.modules.get('core.storage').api;
    const save = storage.setUserSetting;
    let finish;
    storage.setUserSetting = (...args) => new Promise((resolve) => { finish = () => resolve(save(...args)); });
    slider.value = '2.5';
    slider.dispatch('input');
    slider.dispatch('change');
    slider.value = '0.7';
    slider.dispatch('input');
    finish();
    await flush();
    assert.equal(slider.value, '0.7');
    assert.equal(harness.events.at(-1).payload.value, 0.7, 'the camera keeps the newer speed too');
    storage.setUserSetting = save;

    const writes = harness.writes.length;
    slider.value = '1.5';
    slider.dispatch('input');
    pane._dispose();
    await flush();
    assert.deepEqual(harness.writes.slice(writes), [{ key: 'lookSensitivity', value: 1.5 }],
        'closing the pane mid-drag keeps the previewed speed');
});

test('Escape menu names the keys the current layout uses', (t) => {
    const harness = settingsHarness(t, { bindings: [
        { key: 'KeyK', action: 'toggleCyberdeck' }, { key: 'KeyM', action: 'toggleSpaceMap' }
    ] });
    const menu = new MainMenu(harness.grid);
    menu.injectStyles = () => {};
    menu.createInterface();
    const where = menu.container.querySelector('.mm-shortcut-where');
    assert.equal(where.textContent, 'Cyberdeck · K');
    assert.match(menu.container.querySelector('.mm-hint').textContent, /Cyberdeck \(K\).*Space Map \(M\)/);

    harness.inputApi.getBindings = () => [];
    menu.toggle();
    assert.equal(where.textContent, 'Cyberdeck', 'an unbound key is left out');
    assert.doesNotMatch(menu.container.querySelector('.mm-hint').textContent, /[()]/);
});


test('Settings search names every built-in control the panes render', async (t) => {
    const { listSettings } = await import('../src/modules/core/ui/SettingsSearch.js');
    const harness = settingsHarness(t);
    const known = listSettings(harness.grid);
    const panes = {
        general: createGeneralPane(harness.grid),
        'ui:general': createGeneralPane(harness.grid, { uiOnly: true }),
        hardware: createHardwarePane(harness.grid),
        graphics: createGraphicsPane(harness.grid)
    };
    for (const [view, pane] of Object.entries(panes)) {
        await pane._ready;
        await flush();
        const shown = [
            ...pane.querySelectorAll('.cyb-settings-row-text').map((row) => row.children[0].textContent),
            ...pane.querySelectorAll('.file-data-policy-label').map((label) => label.textContent)
        ];
        assert.ok(shown.length > 3, `${view} rendered its controls`);
        const indexed = known.filter((entry) => entry.tab === 'settings' && entry.view === view);
        for (const label of shown) {
            assert.ok(indexed.some((entry) => entry.label === label), `${view}: "${label}" is missing from SettingsSearch.js`);
        }
        pane._dispose?.();
    }
});

test('Settings search understands everyday words and opens the exact setting', async (t) => {
    const { findSettingRow, searchSettings } = await import('../src/modules/core/ui/SettingsSearch.js');
    const harness = settingsHarness(t, { bindings: [{ key: 'KeyI', action: 'toggleInventory' }] });
    const top = (query) => { const [entry] = searchSettings(harness.grid, query); return entry && `${entry.where}: ${entry.title}`; };
    assert.equal(top('mouse sensitivity'), 'Settings › General: Look speed');
    assert.equal(top('invert'), 'Settings › General: Invert vertical look');
    assert.equal(top('fov'), 'Avatar: Field of view');
    assert.equal(top('master volume'), 'Settings › Hardware: Master volume');
    assert.equal(top('cache cap'), 'Data › Storage Rules: Remote cache cap (GiB)');
    assert.equal(top('inventory key'), 'Settings › Keybinds: Inventory window');
    assert.equal(top('zzzz'), undefined);
    assert.ok(searchSettings(harness.grid, 'volume').length >= 3);

    // The same label twice in one pane: the heading above decides.
    const pane = createHardwarePane(harness.grid);
    await pane._ready;
    const device = findSettingRow(pane, { label: 'Microphone', section: 'Devices' });
    const toggle = findSettingRow(pane, { label: 'Microphone', section: 'Voice Chat' });
    assert.ok(device.querySelector('select'));
    assert.notEqual(device, toggle);
    pane._dispose();
});

test('Settings search covers the open pane, opens results, and hands other tabs to the deck', async (t) => {
    const harness = settingsHarness(t);
    const elsewhere = [];
    let query = '';
    const view = createSettingsView(harness.grid, {
        onQueryChange: (next) => { query = next; }, onOpenElsewhere: (entry) => elsewhere.push(entry)
    });
    harness.document.body.appendChild(view);
    const field = view.querySelector('.cyb-settings-search');
    const body = view.querySelector('.cyb-subtab-body');
    const type = (text) => { field.value = text; field.dispatch('input'); };
    assert.equal(view.querySelector('.cyb-settings-results').hidden, true);

    type('shadow');
    assert.equal(body.hidden, true);
    assert.equal(query, 'shadow', 'the deck can restore the search after a refresh');
    assert.equal(view.querySelector('.cyb-settings-result').children[0].textContent, 'Shadow quality');
    field.dispatch('keydown', { key: 'Enter' });
    await flush();
    assert.equal(body.hidden, false);
    assert.equal(query, '');
    assert.equal(view.querySelectorAll('.cyb-subtab').find((tab) => tab.getAttribute('aria-selected') === 'true').textContent, 'Graphics');

    type('fov');
    view.querySelector('.cyb-settings-result').dispatch('click');
    assert.deepEqual(elsewhere.map(({ tab, label }) => [tab, label]), [['avatar', 'Field of view']]);

    const selected = () => view.querySelectorAll('.cyb-subtab').find((tab) => tab.getAttribute('aria-selected') === 'true');
    for (const choose of [
        () => selected().dispatch('keydown', { key: 'Home' }),
        () => view.querySelectorAll('.cyb-subtab')[1].dispatch('click')
    ]) {
        type('shadow');
        choose();
        assert.equal(body.hidden, false, 'choosing a tab shows it');
        assert.equal(field.value, '');
    }
    assert.equal(selected().textContent, 'Keybinds');

    type('nothing matches');
    assert.match(view.querySelector('.cyb-settings-results').children[0].textContent, /No settings match/);
    field.dispatch('keydown', { key: 'Escape' });
    assert.equal(body.hidden, false, 'Escape returns to the open tab');
    view._disposeSettingsView();
});


test('A settings search result on another deck tab opens that tab and marks the setting', async (t) => {
    const harness = settingsHarness(t, { bindings: [], actions: ['pushToTalk'] });
    const { findSettingRow, listSettings } = await import('../src/modules/core/ui/SettingsSearch.js');
    const deck = Object.create(CyberdeckWindow.prototype);
    deck.grid = harness.grid;
    const root = harness.document.createElement('div');
    root._cyb = { tab: 'settings', settingsTab: 'general' };
    harness.document.body.appendChild(root);
    const control = harness.document.createElement('label');
    deck._render = () => {
        root.innerHTML = '';
        const pane = harness.document.createElement('div');
        pane.className = 'cyb-pane';
        const name = harness.document.createElement('span');
        name.textContent = 'Field of view';
        control.appendChild(name);
        pane.appendChild(control);
        root.appendChild(pane);
    };
    const pane = harness.document.createElement('div');
    root.appendChild(pane);
    deck._renderSettingsPane(pane, root);
    const field = pane.querySelector('.cyb-settings-search');
    field.value = 'fov';
    field.dispatch('input');
    assert.equal(root._cyb.settingsQuery, 'fov');
    pane.querySelector('.cyb-settings-result').dispatch('click');
    await flush();
    assert.equal(root._cyb.tab, 'avatar');
    assert.equal(root._cyb.avatarTab, 'general');
    assert.equal(root._cyb.settingsQuery, '');
    assert.ok(control.classList.contains('cyb-setting-found'));

    const keys = createKeybindsPane(harness.grid);
    const entry = listSettings(harness.grid).find(({ action }) => action === 'pushToTalk');
    assert.ok(findSettingRow(keys, entry), 'an action with no key is still found');
});


test('Keybinds are listed by kind, with module actions last', (t) => {
    const harness = settingsHarness(t, { bindings: [
        { key: 'KeyJ', action: 'ext.demo:jump' }, { key: 'KeyC', action: 'toggleCyberdeck' },
        { key: 'KeyQ', action: 'rotateLeft' }, { key: 'KeyW', action: 'forward' }, { key: 'KeyS', action: 'backward' }
    ] });
    const section = createKeybindSection(harness.grid);
    assert.deepEqual(section.querySelector('.cyb-keybind-list').children.map((node) =>
        node.className.includes('cyb-keybind-group') ? `# ${node.textContent}` : node.querySelector('.cyb-keybind-action').textContent),
    ['# Movement', 'Move forward', 'Move backward', '# Camera', 'Rotate camera left',
        '# Windows', 'Cyberdeck', '# Other', 'ext.demo:jump']);
});

test('UI Reset All covers every preference the page shows', async (t) => {
    const harness = settingsHarness(t);
    const pane = createGeneralPane(harness.grid, { uiOnly: true });
    await pane._ready;
    const shown = pane.querySelectorAll('[data-setting-key]').map((control) => control.dataset.settingKey);
    assert.ok(shown.length >= 7);
    pane.querySelector('.cyb-ui-reset').dispatch('click');
    await flush();
    assert.deepEqual(harness.writes.map(({ key }) => key).sort(), shown.sort());
    pane._dispose();
});


test('Settings search finds a module section behind its icon and heading', async (t) => {
    const { findSettingRow, listSettings } = await import('../src/modules/core/ui/SettingsSearch.js');
    const harness = settingsHarness(t);
    const registry = new SettingsRegistry(harness.grid);
    harness.grid._settingsRegistry = registry;
    for (const [id, icon] of [['ext.demo:first', '👋'], ['ext.demo:second', 'grid:settings']]) {
        registry.registerSection({ id, label: 'Demo options', icon, render: () => {} }, { owner: 'ext.demo' });
    }
    const pane = createModuleSettingsPane(harness.grid);
    const entries = listSettings(harness.grid).filter(({ sectionId }) => sectionId?.startsWith('ext.demo:'));
    assert.equal(entries.length, 2);
    for (const entry of entries) {
        const row = findSettingRow(pane, entry);
        assert.ok(row, entry.sectionId);
        assert.equal(row.querySelector('[data-settings-section]').dataset.settingsSection, entry.sectionId);
    }
    pane._dispose?.();
});


test('Focusing settings search disarms a key slot, so typing cannot rebind it', (t) => {
    const harness = settingsHarness(t, { bindings: [{ key: 'KeyH', action: 'toggleHelp' }] });
    const listeners = [];
    const previousWindow = globalThis.window;
    globalThis.window = {
        addEventListener: (type, fn) => listeners.push(fn),
        removeEventListener: (type, fn) => {
            const index = listeners.indexOf(fn);
            if (index >= 0) listeners.splice(index, 1);
        }
    };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    const view = createSettingsView(harness.grid, { initialTab: 'keybinds' });
    view.querySelector('.cyb-keybind-key').onclick();
    assert.equal(listeners.length, 1);
    view.querySelector('.cyb-settings-search').dispatch('focus');
    assert.equal(listeners.length, 0);
    assert.equal(view.querySelector('.cyb-keybind-label').textContent, 'H');
    assert.deepEqual(harness.bindingCalls, []);
    view._disposeSettingsView();
});


test('Settings search names every control on the Privacy and Storage Rules pages', async (t) => {
    const { listSettings, searchSettings } = await import('../src/modules/core/ui/SettingsSearch.js');
    const { renderPrivacy } = await import('../src/modules/core/ui/PrivacyPane.js');
    const { createDataManagerView } = await import('../src/modules/core/ui/FileDataView.js');
    const { normalizePrivacy } = await import('../src/modules/core/users/Privacy.js');
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(label, value) {
        const option = globalThis.document.createElement('option');
        option.textContent = label;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
    const harness = settingsHarness(t);
    const get = harness.grid.modules.get.bind(harness.grid.modules);
    harness.grid.modules.get = (id) => id === 'core.users'
        ? { ...get(id), privacy: { settings: normalizePrivacy(), accepted: new Set() } }
        : id === 'core.update' ? { api: { isAutoCheckEnabled: () => true } } : get(id);
    const known = listSettings(harness.grid);
    const missing = (tab, labels) => labels.filter((label) =>
        !known.some((entry) => entry.tab === tab && entry.label === label));

    const privacyPane = harness.document.createElement('div');
    renderPrivacy(harness.grid, privacyPane);
    const privacyLabels = privacyPane.querySelectorAll('[data-privacy]').map((input) => input.parentNode.children[0].textContent);
    assert.ok(privacyLabels.length >= 20);
    assert.deepEqual(missing('privacy', privacyLabels), []);

    const data = createDataManagerView(harness.grid, { initialTab: 'storage-rules' });
    const dataLabels = data.querySelectorAll('.file-data-policy-label').map((label) => label.textContent);
    assert.equal(dataLabels.length, 6);
    assert.deepEqual(missing('data', dataLabels), []);
    data._disposeFileDataView();

    assert.equal(searchSettings(harness.grid, 'stun')[0].label, 'STUN');
    assert.equal(searchSettings(harness.grid, 'automatic update checks')[0].label, 'Automatic update checks');
});


test('A reopened avatar limits pane keeps what the closing one is still saving', async (t) => {
    const harness = settingsHarness(t);
    const storage = harness.grid.modules.get('core.storage').api;
    const save = storage.setUserSetting;
    const field = (pane, name) => pane.querySelectorAll('input').find((input) => input.getAttribute('aria-label') === name);
    const first = createAvatarLimitSettings(harness.grid);
    await first._ready;
    let finish;
    storage.setUserSetting = (...args) => new Promise((resolve) => { finish = () => resolve(save(...args)); });
    const size = field(first, 'Other people’s avatars: File size (MiB)');
    size.value = '20';
    size.dispatch('input');
    first._dispose();
    await flush();

    const second = createAvatarLimitSettings(harness.grid);
    await second._ready;
    assert.equal(field(second, 'Other people’s avatars: File size (MiB)').value, '32', 'opened before the save landed');
    const edge = field(second, 'Other people’s avatars: Maximum texture edge (px)');
    edge.value = '1024';
    edge.dispatch('input');
    edge.dispatch('change');
    storage.setUserSetting = save;
    finish();
    await flush();
    const { remote } = (await storage.getUserSettings())[AVATAR_LIMITS_SETTING];
    assert.equal(remote.bytes, 20 * 1024 * 1024);
    assert.equal(remote.textureDimension, 1024);
    assert.equal(field(second, 'Other people’s avatars: File size (MiB)').value, '20', 'and the open pane catches up');
    second._dispose();
});


test('Settings search lists desktop-only controls only where they exist', async (t) => {
    const { listSettings } = await import('../src/modules/core/ui/SettingsSearch.js');
    const harness = settingsHarness(t);
    const previousWindow = globalThis.window;
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    const names = ['Hide menu bar', 'Ask before opening folders', 'Screen Recording'];
    const found = () => names.filter((name) => listSettings(harness.grid).some(({ label }) => label === name));
    globalThis.window = {};
    assert.deepEqual(found(), []);
    globalThis.window = { gridDesktop: {
        windows: { canHideMenuBar: true, getMenuBarHidden: async () => false },
        folders: { status: async () => ({ ask: true }) }, systemPermissions: {}
    } };
    assert.deepEqual(found(), names);
});
