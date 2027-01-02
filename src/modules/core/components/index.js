// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    ComponentRegistry,
    cloneComponentInstances,
    cloneJSON,
    createStableId
} from './ComponentRegistry.js';
import { parseComponentClipboardPayload } from './ComponentClipboard.js';
import {
    ComponentTransactionCoordinator,
    applyComponentOperations,
    componentRevision
} from './ComponentTransaction.js';
import { collectComponentSchemaAssets } from './ComponentSchema.js';
import { ComponentProfilerWindow } from './ComponentProfilerWindow.js';
import { ComponentListWindow } from './ComponentListWindow.js';
import { VisualGraphEditorWindow } from './VisualGraphEditorWindow.js';
import { BehaviorRegistry } from './BehaviorRegistry.js';
import {
    ComponentRuntimeManager,
    resolveObjectInteraction
} from './ComponentRuntimeManager.js';
import {
    ComponentReplicationManager
} from './ComponentReplicationManager.js';
import {
    SHARED_PRESENTATION_CLOCK_COMPONENT_ID,
    SharedPresentationClock
} from './SharedPresentationClock.js';
import { RuntimeAuthorityPolicy } from './ComponentReplicationContract.js';
import { ComponentAuthorityProviderRegistry } from './ComponentAuthorityProviderRegistry.js';
import { createModelComponentDefinition } from './builtins/ModelComponent.js';
import { createModelNodeComponentDefinition } from './builtins/ModelNodeComponent.js';
import { createAudioSourceComponentDefinition } from './builtins/AudioSourceComponent.js';
import { createInteractionComponentDefinition } from './builtins/InteractionComponent.js';
import { createTriggerComponentDefinition } from './builtins/TriggerComponent.js';
import { createBehaviorComponentDefinition } from './builtins/BehaviorComponent.js';
import { createSpaceLightingComponentDefinition } from './builtins/SpaceLightingComponent.js';
import { createSpaceSkyboxComponentDefinition } from './builtins/SpaceSkyboxComponent.js';
import { createLightComponentDefinition } from './builtins/LightComponent.js';
import { createBillboardComponentDefinition } from './builtins/BillboardComponent.js';
import { createSpaceGridComponentDefinition } from './builtins/SpaceGridComponent.js';
import { createTriggerVolumeComponentDefinition } from './builtins/TriggerVolumeComponent.js';
import { createTimerSequenceComponentDefinition } from './builtins/TimerSequenceComponent.js';
import { createStateMachineComponentDefinition } from './builtins/StateMachineComponent.js';
import { createTransformAnimatorComponentDefinition } from './builtins/TransformAnimatorComponent.js';
import { createColliderWalkableComponentDefinition } from './builtins/ColliderWalkableComponent.js';
import { createPortalSpawnComponentDefinition } from './builtins/PortalSpawnComponent.js';
import { createSpaceSpawnPointComponentDefinition } from './builtins/SpaceSpawnPointComponent.js';
import { createSpaceRequiredModuleComponentDefinition, reviewRequiredSpaceModules } from './builtins/SpaceRequiredModuleComponent.js';
import { createSpaceUsersComponentDefinition } from './builtins/SpaceUsersComponent.js';
import { createSpaceCameraEffectsComponentDefinition } from './builtins/SpaceCameraEffectsComponent.js';
import { createEmptyHelperComponentDefinition } from './builtins/EmptyHelperComponent.js';
import { createParentAttachmentComponentDefinition } from './builtins/ParentAttachmentComponent.js';
import { createModelAnimationComponentDefinition } from './builtins/ModelAnimationComponent.js';
import { createTextSignComponentDefinition } from './builtins/TextSignComponent.js';
import { createMaterialSurfaceComponentDefinition } from './builtins/MaterialSurfaceComponent.js';
import { createParticleEffectsComponentDefinition } from './builtins/ParticleEffectsComponent.js';
import { createMediaScreenComponentDefinition } from './builtins/MediaScreenComponent.js';
import { createCameraComponentDefinition } from './builtins/CameraComponent.js';
import { createTimelineComponentDefinition } from './builtins/TimelineComponent.js';
import {
    createAudioMixerComponentDefinition,
    createAudioZoneComponentDefinition
} from './builtins/AudioEnvironmentComponent.js';
import {
    createDecalComponentDefinition,
    createLODGroupComponentDefinition,
    createMeshRendererComponentDefinition,
    createPostProcessStackComponentDefinition,
    createReflectionProbeComponentDefinition,
    createRenderVisibilityComponentDefinition,
    createVFXGraphComponentDefinition
} from './builtins/RenderingFamilyComponents.js';
import { createWorldUIComponentDefinition } from './builtins/WorldUIComponent.js';
import { createShaderAssetComponentDefinition } from './builtins/ShaderAssetComponent.js';
import { createRenderLightComponentDefinition } from './builtins/RenderLightComponent.js';
import {
    createResizableComponentDefinition,
    resolveObjectResizePolicy
} from './builtins/ResizableComponent.js';
import { STARTER_BEHAVIORS } from './builtins/StarterBehaviors.js';
import {
    getEntityPersistenceTransform,
    normalizeObjectRotationSpeed
} from '../entities/Entity.js';
import { normalizeAnimationSpeed } from '../files/FileTypeSupport.js';
import {
    ObjectMutationMode,
    normalizeObjectMutationAccess
} from '../permissions/PermissionManager.js';
import { consumeTrustedComponentEditorAction } from '../ui/ComponentEditor.js';

const BUILTIN_DEFINITIONS = [
    createModelComponentDefinition,
    createModelNodeComponentDefinition,
    createAudioSourceComponentDefinition,
    createInteractionComponentDefinition,
    createTriggerComponentDefinition,
    createBehaviorComponentDefinition,
    createSpaceLightingComponentDefinition,
    createSpaceSkyboxComponentDefinition,
    createLightComponentDefinition,
    createBillboardComponentDefinition,
    createSpaceGridComponentDefinition,
    createTriggerVolumeComponentDefinition,
    createTimerSequenceComponentDefinition,
    createStateMachineComponentDefinition,
    createTransformAnimatorComponentDefinition,
    createColliderWalkableComponentDefinition,
    createPortalSpawnComponentDefinition,
    createSpaceSpawnPointComponentDefinition,
    createSpaceRequiredModuleComponentDefinition,
    createSpaceUsersComponentDefinition,
    createSpaceCameraEffectsComponentDefinition,
    createParentAttachmentComponentDefinition,
    createEmptyHelperComponentDefinition,
    createModelAnimationComponentDefinition,
    createTextSignComponentDefinition,
    createMaterialSurfaceComponentDefinition,
    createParticleEffectsComponentDefinition,
    createMediaScreenComponentDefinition,
    createCameraComponentDefinition,
    createTimelineComponentDefinition,
    createAudioMixerComponentDefinition,
    createAudioZoneComponentDefinition,
    createMeshRendererComponentDefinition,
    createLODGroupComponentDefinition,
    createDecalComponentDefinition,
    createReflectionProbeComponentDefinition,
    createRenderVisibilityComponentDefinition,
    createPostProcessStackComponentDefinition,
    createVFXGraphComponentDefinition,
    createWorldUIComponentDefinition,
    createShaderAssetComponentDefinition,
    createRenderLightComponentDefinition,
    createResizableComponentDefinition
];

const TRANSACTION_OBJECT_PROPERTIES = new Set([
    'name', 'animate', 'rotate', 'rotateX', 'rotateZ', 'rotationSpeed',
    'movementLocked', 'mutationAccess', 'visible', 'bob', 'showNameTag',
    'wireframe', 'directoryChildren', 'modelUpAxis', 'loopAnimation', 'autoplay',
    'animationSpeed', 'volume', 'showBezel', 'showModel'
]);
const TRANSACTION_BOOLEAN_PROPERTIES = new Set([
    'animate', 'rotate', 'rotateX', 'rotateZ', 'movementLocked', 'visible',
    'bob', 'showNameTag', 'wireframe', 'loopAnimation', 'autoplay', 'showBezel',
    'showModel'
]);
const FILE_TRANSACTION_PROPERTIES = new Set([
    'modelUpAxis', 'loopAnimation', 'autoplay', 'animationSpeed', 'volume',
    'showBezel', 'showModel'
]);
const MODEL_UP_AXIS_VALUES = new Set(['auto', 'y-up', 'z-up']);
const OBJECT_MUTATION_MODES = new Set(Object.values(ObjectMutationMode));

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Model components are gated by both preview budgets, so a change to either
// one has to restart them.
function modelPreviewSignature(files) {
    const limits = files?.api?.getPreviewLimits?.();
    return `${files?.api?.getModelPreviewLimitBytes?.()}:${limits?.modelMaxVertices}`;
}

function finiteVector(value, fallback, label) {
    if (!isPlainObject(value)) throw new Error(`${label} must be an object`);
    const next = {};
    for (const axis of ['x', 'y', 'z']) {
        const numeric = value[axis] === undefined ? Number(fallback?.[axis]) : Number(value[axis]);
        if (!Number.isFinite(numeric)) throw new Error(`${label}.${axis} must be finite`);
        next[axis] = numeric;
    }
    return next;
}

function normalizeTransactionObjectProperty(object, key, value) {
    if (value === undefined) throw new Error(`Related object property '${key}' cannot be undefined`);
    if (key === 'name') {
        if (typeof value !== 'string') throw new Error('Related object name must be text');
        return value.trim().slice(0, 1024);
    }
    if (TRANSACTION_BOOLEAN_PROPERTIES.has(key)) {
        if (typeof value !== 'boolean') {
            throw new Error(`Related object property '${key}' must be boolean`);
        }
        if (FILE_TRANSACTION_PROPERTIES.has(key) && object?.type !== 'core:file') {
            throw new Error(`Related object property '${key}' requires a file entity`);
        }
        return value;
    }
    if (key === 'rotationSpeed') {
        if (!Number.isFinite(Number(value))) throw new Error('rotationSpeed must be finite');
        return normalizeObjectRotationSpeed(value);
    }
    if (key === 'mutationAccess') {
        if (!isPlainObject(value) || !OBJECT_MUTATION_MODES.has(value.mode)) {
            throw new Error('mutationAccess must contain a supported mode');
        }
        if (value.users !== undefined && !Array.isArray(value.users)) {
            throw new Error('mutationAccess.users must be a list');
        }
        return normalizeObjectMutationAccess(value);
    }
    if (key === 'directoryChildren') {
        if (object?.type !== 'core:directory') {
            throw new Error('directoryChildren requires a directory entity');
        }
        if (!Array.isArray(value)) throw new Error('directoryChildren must be a list');
        const cloned = cloneJSON(value, null);
        if (!Array.isArray(cloned)) throw new Error('directoryChildren must be serializable');
        return cloned;
    }
    if (FILE_TRANSACTION_PROPERTIES.has(key)) {
        if (object?.type !== 'core:file') {
            throw new Error(`Related object property '${key}' requires a file entity`);
        }
        if (key === 'modelUpAxis') {
            if (value !== null && !MODEL_UP_AXIS_VALUES.has(value)) {
                throw new Error('modelUpAxis must be auto, y-up, z-up, or null');
            }
            return value;
        }
        if (key === 'animationSpeed') {
            if (!Number.isFinite(Number(value))) throw new Error('animationSpeed must be finite');
            return normalizeAnimationSpeed(value);
        }
        if (key === 'volume') {
            if (!Number.isFinite(Number(value))) throw new Error('volume must be finite');
            return Math.max(0, Number(value));
        }
    }
    throw new Error(`Unsupported related object property '${key}'`);
}

function transactionPropertyDefault(key) {
    if (['visible', 'showNameTag', 'showBezel', 'showModel'].includes(key)) return true;
    if (TRANSACTION_BOOLEAN_PROPERTIES.has(key)) return false;
    if (key === 'name') return '';
    if (key === 'rotationSpeed') return normalizeObjectRotationSpeed(undefined);
    if (key === 'mutationAccess') return normalizeObjectMutationAccess(null);
    if (key === 'directoryChildren') return [];
    if (key === 'modelUpAxis') return null;
    if (key === 'animationSpeed') return normalizeAnimationSpeed(undefined);
    if (key === 'volume') return 1;
    return null;
}

function normalizeTarget(target, grid) {
    if (typeof target === 'string') return { kind: 'object', id: target };
    if (!target || typeof target !== 'object') return null;
    if (target.kind === 'object' && typeof target.id === 'string' && target.id) {
        return { kind: 'object', id: target.id };
    }
    if (target.kind === 'space') {
        const spaces = grid.modules.get('core.spaces')?.api;
        const activeLayer = spaces?.getActiveLayer?.();
        const id = target.id === undefined || target.id === null
            ? activeLayer
            : Number(target.id);
        if (!Number.isFinite(id)) return null;
        const loadedLayers = spaces?.getLoadedLayerIds?.() || [activeLayer];
        const isLoaded = id === activeLayer
            || (id >= 0 && Array.from(loadedLayers).some((layerId) => Number(layerId) === id));
        if (!isLoaded) return null;
        return { kind: 'space', id: String(id) };
    }
    return null;
}

function externalReplicationIdentityKey(identity = {}) {
    return [
        identity.version,
        identity.layerOwner,
        identity.layerId,
        identity.targetKind,
        identity.targetId,
        identity.componentId
    ].map((value) => String(value ?? '')).join('\u0000');
}

const DIRECTORY_CHILD_COMPONENT_ID_PREFIX = 'directory-child:v1:';
const MAX_REPLICATION_IDENTITY_LENGTH = 512;
const MAX_DIRECTORY_CHILD_ANCESTRY = 64;

/**
 * Expanded directory children are transient render-time entities. Their local
 * entity ids are regenerated on every expansion (and independently on every
 * peer), so they cannot be used as a simulation identity. Anchor them to the
 * outermost tracked directory and put the stable root-to-leaf `childId` path
 * in the component portion of the identity instead.
 *
 * The length-prefixed path is unambiguous even when a legacy child id contains
 * punctuation. Reject an incomplete, cyclic, or overlong ancestry rather than
 * falling back to the transient local id and creating one private timeline per
 * peer.
 */
function resolveCoreEntityReplicationTarget(grid, object, componentId) {
    const baseComponentId = typeof componentId === 'string'
        ? componentId.trim()
        : '';
    if (!object?.id || !baseComponentId) return null;

    const isTransient = object.data?.transient === true;
    if (!isTransient) {
        if (object.data?.parentDir) return null;
        return { root: object, componentId: baseComponentId, derived: false };
    }

    const entities = grid.modules.get('core.entities')?.api;
    if (!entities?.get) return null;
    const ancestry = [];
    const seen = new Set();
    let root = object;

    while (root?.data?.transient === true) {
        const localId = typeof root.id === 'string' ? root.id : '';
        const parentId = typeof root.data?.parentDir === 'string'
            ? root.data.parentDir
            : '';
        const childId = typeof root.data?.childId === 'string'
            ? root.data.childId
            : '';
        if (!localId || !parentId || !childId
            || seen.has(localId)
            || ancestry.length >= MAX_DIRECTORY_CHILD_ANCESTRY) return null;

        seen.add(localId);
        ancestry.push(childId);
        const parent = entities.get(parentId);
        if (!parent?.id || seen.has(String(parent.id))) return null;
        root = parent;
    }

    // A directory-child chain must terminate at a tracked entity. A stale
    // parentDir on that root is malformed and cannot safely inherit a layer.
    if (!root?.id || root.data?.parentDir) return null;
    const path = ancestry.reverse()
        .map((id) => `${id.length}:${id}`)
        .join('');
    const derivedComponentId =
        `${baseComponentId}:${DIRECTORY_CHILD_COMPONENT_ID_PREFIX}${path}`;
    if (derivedComponentId.length > MAX_REPLICATION_IDENTITY_LENGTH) return null;
    return { root, componentId: derivedComponentId, derived: true };
}

/**
 * Resolve the same stable wire identity used by authored component runtimes
 * for a core-owned, non-component entity runtime. Visiting entities may have a
 * collision-remapped local id, so their owner's wire id remains mandatory.
 * Expanded directory children use their tracked root directory plus stable
 * childId ancestry. Plaza deliberately returns no identity because it has no
 * signer authority.
 */
export function resolveCoreEntityReplicationIdentity(grid, object, componentId) {
    const target = resolveCoreEntityReplicationTarget(grid, object, componentId);
    if (!target) return null;
    const root = target.root;
    const spaces = grid.modules.get('core.spaces');
    const api = spaces?.api;
    const context = api?.getContext?.() || { type: 'personal' };
    const entityLayerId = api?.getEntityLayerId?.(root.id);
    let layerId = entityLayerId === null || entityLayerId === undefined
        || entityLayerId === ''
        ? NaN
        : Number(entityLayerId);
    // A derived child is only stable when its outermost directory is actually
    // tracked. Do not guess from the active layer while that root is missing.
    if (target.derived && !Number.isSafeInteger(layerId)) return null;
    if (!Number.isSafeInteger(layerId)) layerId = Number(api?.getActiveLayer?.());
    const layerContext = api?.getLayerContext?.(layerId) || context;
    if (layerContext.type === 'plaza') return null;

    let layerOwner = api?.getLayerInfo?.(layerId)?.owner
        || layerContext?.owner
        || context?.owner
        || null;
    let targetId = String(root.id);
    if (layerContext.type === 'visiting' && layerId < 0) {
        const runtimeLayerId = layerId;
        layerId = Number(layerContext.targetLayer);
        layerOwner = layerContext.owner || null;
        const wireId = api?.getRemoteWireEntityId?.(runtimeLayerId, root.id)
            ?? (() => {
                const idMap = spaces?.manager?.remoteEntityIdMap;
                if (!(idMap instanceof Map)) return null;
                return [...idMap].find(([, localId]) =>
                    String(localId) === String(root.id))?.[0] || null;
            })();
        if (!wireId) return null;
        targetId = String(wireId);
    }
    if (!Number.isSafeInteger(layerId) || layerId < 0
        || typeof layerOwner !== 'string' || !layerOwner || !targetId) return null;
    return {
        version: 1,
        layerOwner,
        layerId,
        targetKind: 'object',
        targetId,
        componentId: target.componentId
    };
}

/**
 * Adapt the existing signed direct-message route without granting runtime
 * replication any unsigned fallback. Fixed layer/object owners come from
 * authored world identity, while designated handoff remains provider-owned.
 * Built-in commands use authored mutation permissions except media transport,
 * which has a separate Viewer-level runtime permission.
 */
export function createComponentReplicationAdapter(grid, options = {}) {
    const builtInPermissionedRuntimes = new Set([
        'state-machine',
        'transform-animator',
        'model-animation',
        'audio-source',
        'timeline',
        'media-screen',
        'space-skybox',
        'file-media-playback',
        'rigid-body',
        'particle-effects',
        'vfx-graph'
    ]);
    const viewerMediaRuntimes = new Set([
        'file-media-playback',
        'media-screen',
        'audio-source'
    ]);
    const networkApi = () => grid.modules.get('core.network')?.api || null;
    const usersApi = () => grid.modules.get('core.users')?.api || null;
    const spacesApi = () => grid.modules.get('core.spaces')?.api || null;
    const presenceApi = () => grid.modules.get('core.presence')?.api || null;
    const permissionsApi = () => grid.modules.get('core.permissions')?.api || null;
    const authorityProviders = () => typeof options.authorityProviders === 'function'
        ? options.authorityProviders()
        : options.authorityProviders || null;
    const peerForId = (peerId) => networkApi()?.getPeerById?.(String(peerId)) || null;
    const blockedKeys = () => {
        const blocked = usersApi()?.getBlockedUsers?.() || [];
        const values = blocked instanceof Set ? [...blocked] : Array.isArray(blocked) ? blocked : [];
        return new Set(values.map((entry) => typeof entry === 'string'
            ? entry
            : entry?.publicKey || entry?.key || entry?.id || null).filter(Boolean));
    };
    const peerAllowed = (peer) => {
        if (!peer?.id || typeof peer.publicKey !== 'string' || !peer.publicKey) return false;
        return !blockedKeys().has(peer.publicKey);
    };
    const verifiedPeer = (publicKey) => {
        const api = networkApi();
        const peer = api?.getPeerByPublicKey?.(String(publicKey)) || null;
        if (!peerAllowed(peer) || api?.isPeerVerified?.(peer.publicKey) !== true) return null;
        return { peerId: peer.id, publicKey: peer.publicKey };
    };
    const sameIdentity = (left, right) => !!left && !!right
        && left.version === right.version
        && left.layerOwner === right.layerOwner
        && Number(left.layerId) === Number(right.layerId)
        && left.targetKind === right.targetKind
        && String(left.targetId) === String(right.targetId)
        && String(left.componentId) === String(right.componentId);
    const validateBuiltInCommandPermission = (details = {}) => {
        const identity = details.identity;
        const components = grid.modules.get('core.components');
        const externalRecord = components?._externalReplicationRuntimes?.get(
            externalReplicationIdentityKey(identity));
        const runtimeRecord = externalRecord
            || components?.runtime?.getRecord?.(identity?.componentId);
        const liveIdentity = externalRecord?.identity
            || components?.runtime?.getReplicationIdentity?.(identity?.componentId);
        if (!builtInPermissionedRuntimes.has(runtimeRecord?.definition?.type)
            || !sameIdentity(identity, liveIdentity)) return null;
        const signer = String(details.signer || '');
        const permissions = grid.modules.get('core.permissions')?.api;
        if (!signer || !permissions?.canUser) return false;
        if (identity.targetKind === 'space') {
            return permissions.canUser(signer, 'space:modify', {
                layerId: Number(identity.layerId)
            }) === true;
        }
        const object = runtimeRecord.host?.object;
        if (!object?.data) return false;
        const action = viewerMediaRuntimes.has(runtimeRecord.definition.type)
            ? 'entity:media-control'
            : 'entity:modify';
        return permissions.canUser(signer, action, {
            layerId: Number(identity.layerId),
            targetOwnerId: object.data.owner || null,
            targetAccess: object.data.mutationAccess || null
        }) === true;
    };
    const validateBuiltInAuthorityTransition = (details = {}) => {
        const identity = details.identity;
        const components = grid.modules.get('core.components');
        if (identity?.componentId === SHARED_PRESENTATION_CLOCK_COMPONENT_ID) {
            const clock = components?.presentationClock;
            const liveIdentity = clock?.getIdentity?.(identity)
                || (sameIdentity(identity, clock?.identity) ? clock.identity : null);
            if (!sameIdentity(identity, liveIdentity)) return false;
            const fixedAuthority = liveIdentity?.layerOwner;
            const packetAuthority = details.packet?.authority;
            return !!fixedAuthority
                && details.currentAuthority === fixedAuthority
                && packetAuthority?.publicKey === fixedAuthority
                && details.provenance?.signer === fixedAuthority
                && Number(packetAuthority.epoch) > Number(details.currentEpoch);
        }
        const externalRecord = components?._externalReplicationRuntimes?.get(
            externalReplicationIdentityKey(identity));
        const runtimeRecord = externalRecord
            || components?.runtime?.getRecord?.(identity?.componentId);
        const liveIdentity = externalRecord?.identity
            || components?.runtime?.getReplicationIdentity?.(identity?.componentId);
        if (!runtimeRecord || !sameIdentity(identity, liveIdentity)) return null;
        const policy = runtimeRecord.definition?.replication?.runtime?.authority;
        if (policy === RuntimeAuthorityPolicy.DESIGNATED) return null;
        const fixedAuthority = policy === RuntimeAuthorityPolicy.OBJECT_OWNER
            ? runtimeRecord.host?.object?.data?.owner || null
            : policy === RuntimeAuthorityPolicy.LAYER_OWNER
                ? identity.layerOwner
                : null;
        const packetAuthority = details.packet?.authority;
        return !!fixedAuthority
            && details.currentAuthority === fixedAuthority
            && packetAuthority?.publicKey === fixedAuthority
            && details.provenance?.signer === fixedAuthority
            && Number(packetAuthority.epoch) > Number(details.currentEpoch);
    };

    return {
        networkNow() {
            return networkApi()?.getNetworkTime?.() ?? Date.now();
        },
        getNetworkClockId() {
            return networkApi()?.getNetworkClockId?.() || null;
        },
        getLocalPublicKey() {
            return usersApi()?.getPublicKey?.()
                || usersApi()?.getCurrentUser?.()?.publicKey
                || null;
        },
        getPeerPublicKey(peerId) {
            const peer = peerForId(peerId);
            return peerAllowed(peer) ? peer.publicKey : null;
        },
        resolvePeerForPublicKey(publicKey) {
            const peer = networkApi()?.getPeerByPublicKey?.(String(publicKey)) || null;
            return peerAllowed(peer) ? { peerId: peer.id, publicKey: peer.publicKey } : null;
        },
        listInterestedPeers(identity = {}) {
            const spaces = spacesApi();
            const identityLayerId = Number(identity.layerId);
            const remoteRuntime = (spaces?.listLayerComposition?.() || [])
                .find((layer) => layer.source === 'network'
                    && layer.ownerPublicKey === identity.layerOwner
                    && Number(layer.id) === identityLayerId);
            const context = remoteRuntime
                ? spaces?.getLayerContext?.(remoteRuntime.runtimeLayerId)
                    || spaces?.getContext?.()
                : spaces?.getContext?.();
            if (!context || context.type === 'plaza' || Number(identity.layerId) < 0) return [];
            if (!Number.isSafeInteger(identityLayerId)) return [];
            const localKey = usersApi()?.getPublicKey?.()
                || usersApi()?.getCurrentUser?.()?.publicKey
                || null;
            const presences = presenceApi()?.getRemotePresences?.() || [];

            if (context.type === 'personal') {
                if (!localKey || identity.layerOwner !== localKey || context.owner !== localKey) return [];
                const visibleLayerIds = spacesApi()?.getVisibleLayerIds?.();
                const layerIsVisible = visibleLayerIds
                    ? Array.from(visibleLayerIds)
                        .some((layerId) => Number(layerId) === identityLayerId)
                    : Number(context.targetLayer ?? spacesApi()?.getActiveLayer?.())
                        === identityLayerId;
                // A visitor can remain in an owner's loaded layer while the
                // owner switches to another one. Ordinary simulation interest
                // stays visibility-scoped, but this synthetic sparse clock is
                // the bridge that lets that visitor keep presentation aligned.
                // The live manager identity proves the layer is still loaded;
                // presence, visit permission, and verified signer checks below
                // remain mandatory.
                const loadedPresentationClock =
                    identity.componentId === SHARED_PRESENTATION_CLOCK_COMPONENT_ID
                    && grid.modules.get('core.components')?.presentationClock
                        ?.hasIdentity?.(identity) === true;
                if (!layerIsVisible && !loadedPresentationClock) return [];
                const peers = new Map();
                for (const presence of Array.isArray(presences) ? presences : []) {
                    const activity = presence?.activity;
                    if (!presence?.publicKey
                        || activity?.context !== 'visiting'
                        || activity.owner !== localKey
                        || Number(activity.layerId ?? 0) !== identityLayerId) continue;
                    if (permissionsApi()?.canUserVisitLayer?.(
                        presence.publicKey,
                        identityLayerId
                    ) !== true) continue;
                    const peer = verifiedPeer(presence.publicKey);
                    if (peer) peers.set(peer.peerId, peer);
                }
                return [...peers.values()].sort((left, right) =>
                    String(left.peerId).localeCompare(String(right.peerId)));
            }

            if (context.type === 'visiting') {
                const ownerKey = String(context.owner || '');
                const layerId = Number(context.targetLayer ?? spacesApi()?.getActiveLayer?.());
                if (!ownerKey
                    || identity.layerOwner !== ownerKey
                    || identityLayerId !== layerId) return [];
                // The owner may be actively standing in another personal layer
                // while keeping this one visible as an overlay. The visiting
                // context already proves which owner/layer runtime is relevant;
                // signed transport and verified peer identity remain the trust
                // boundary, rather than the owner's single active-layer status.
                const peer = verifiedPeer(ownerKey);
                return peer ? [peer] : [];
            }
            return [];
        },
        async sendSigned(peerId, type, payload) {
            const api = networkApi();
            const peer = peerForId(peerId);
            if (!api || api.getConnectionStatus?.() !== 'connected'
                || !peerAllowed(peer) || typeof api.sendSignedToPeer !== 'function') return false;
            const result = await api.sendSignedToPeer(peer.id, type, payload);
            return result || false;
        },
        subscribeSigned(type, handler) {
            const api = networkApi();
            if (!api?.on || typeof handler !== 'function') return null;
            let active = true;
            const listener = (message = {}) => {
                if (!active || message.verified !== true) return;
                const peer = peerForId(message.fromPeerId);
                if (!peerAllowed(peer) || peer.publicKey !== message.signer) return;
                handler(message);
            };
            api.on(type, listener);
            return () => {
                if (!active) return false;
                active = false;
                // The live module getter may already resolve the replacement.
                // Always detach from the emitter that owns this listener.
                api.off?.(type, listener);
                return true;
            };
        },
        validateProvenance({ provenance } = {}) {
            const peer = peerForId(provenance?.peerId || provenance?.fromPeerId);
            return provenance?.verified === true
                && peerAllowed(peer)
                && peer.publicKey === provenance?.signer;
        },
        validateAuthorityTransition(details = {}) {
            const builtInDecision = validateBuiltInAuthorityTransition(details);
            if (builtInDecision !== null) return builtInDecision;
            return authorityProviders()?.validate?.(
                'validateAuthorityTransition', details.identity, details
            ) || false;
        },
        async validateCommandPermission(details = {}) {
            const builtInDecision = validateBuiltInCommandPermission(details);
            if (builtInDecision !== null) return builtInDecision;
            return await authorityProviders()?.validate?.(
                'validateCommandPermission', details.identity, details
            ) || false;
        },
        onDiagnostic(event) {
            grid.modules.emit?.('component:replication-diagnostic', event);
        }
    };
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this._unloading = false;
        this._pendingReplicationReloadState = null;
        this._externalReplicationRuntimes = new Map();
        console.log('core.components loading...');
        const previous = ctx?.previousState || {};
        this.registry = new ComponentRegistry(previous.definitions);
        this.behaviors = new BehaviorRegistry(previous.behaviors);
        this.authorityProviders = new ComponentAuthorityProviderRegistry(
            previous.authorityProviders
        );
        this.replication = new ComponentReplicationManager({
            ...createComponentReplicationAdapter(grid, {
                authorityProviders: () => this.authorityProviders
            }),
            reloadState: previous.replicationState
        });
        this.replication.start();
        this.presentationClock = new SharedPresentationClock(grid, this.replication);
        this.presentationClock.sync();
        this.runtime = new ComponentRuntimeManager(grid, this.registry, this.behaviors, this, {
            scheduledTasks: previous.scheduledTasks,
            replication: this.replication,
            claimTrustedEditorInvocation: consumeTrustedComponentEditorAction
        });
        this.transactions = new ComponentTransactionCoordinator({
            registry: this.registry,
            resolve: (target) => this._resolveMutableTarget(target),
            prepareOperations: (transaction) => this._prepareTransactionOperations(transaction),
            prepareOperationsSync: ({ operations }) => operations,
            preflight: (transaction) => this._preflightComponentTransaction(transaction),
            preflightSync: (transaction) => this._preflightComponentTransactionSync(transaction),
            captureObjectState: (resolved) => this._captureTransactionObjectState(resolved),
            applyObjectPatch: (resolved, patch) => this._previewTransactionObjectPatch(resolved, patch),
            apply: (resolved, components, objectChange, options) =>
                this._applyTransactionState(resolved, components, objectChange, options),
            reconcile: (target, options) => this._reconcileTransactionRuntime(target, options),
            commit: (target, options) => this._commitTarget(target, options)
        });

        for (const createDefinition of BUILTIN_DEFINITIONS) {
            this.registry.register(createDefinition(), {
                owner: grid.moduleId,
                replace: true
            });
        }
        for (const definition of STARTER_BEHAVIORS) {
            this.behaviors.register(definition, {
                owner: grid.moduleId,
                replace: true
            });
        }

        for (const key of Object.keys(this.api)) {
            if (typeof this.api[key] === 'function') this.api[key] = this.api[key].bind(this);
        }
        this.profilerWindow = new ComponentProfilerWindow(
            grid,
            () => this.runtime?.getProfilerSnapshot?.() || null
        );
        this.profilerWindow.init();
        this.componentListWindow = new ComponentListWindow(
            grid,
            () => this.registry,
            previous.componentListState
        );
        this.componentListWindow.init();
        this.visualGraphEditor = new VisualGraphEditorWindow(grid);
        this.visualGraphEditor.restoreSessions(previous.visualGraphSessions);
        this.visualGraphEditor.init();

        grid.modules.on('entity:spawned', ({ entity, componentRuntimeDeferred }) => {
            if (componentRuntimeDeferred || entity?._deferComponentRuntime) return;
            this.runtime?.attachObject(entity);
        });
        grid.modules.on('entity:removed', ({ id }) => this.runtime?.detachObject(id));
        // Objects are constructed before SpaceManager assigns their layer.
        // A newly spawned object can therefore be (correctly) skipped by the
        // active-layer gate on entity:spawned. Reconcile once pending/final
        // membership is known so clones, imports, and remote spawns activate
        // their components without waiting for a later layer change.
        grid.modules.on('entity:changed', ({ id, entity, reason } = {}) => {
            if (reason !== 'pending-layer-membership' && reason !== 'layer-membership') return;
            const object = entity || this.grid.modules.get('core.entities')?.api?.get?.(id);
            if (object?._deferComponentRuntime) return;
            this.runtime?.reconcileObject(object || id);
        });
        this._pendingTargetSync = false;
        this._syncTargets = () => {
            this._pendingTargetSync = false;
            this.presentationClock?.sync?.();
            this.runtime?.syncActiveObjects();
            this.runtime?.syncActiveSpace();
            // Remote snapshots construct component runtimes before the visiting
            // context and stable wire-id map are committed. Rebind after each
            // context/world transition so those runtimes acquire their final
            // replication identity without needing an authored edit.
            this.runtime?.refreshReplicationRegistrations?.();
        };
        // Loading a space emits these repeatedly, one or more per layer, and
        // each full sync walks every loaded entity. Coalesce them into one
        // dirty flag drained at the next frame instead of re-running the whole
        // reconcile once per event.
        const requestTargetSync = () => { this._pendingTargetSync = true; };
        for (const event of [
            'space:components-changed', 'world:replaced', 'layer:runtime-loaded'
        ]) {
            grid.modules.on(event, requestTargetSync);
        }
        // Visibility transitions cannot be deferred. SpaceManager reasserts
        // layer-owned mesh visibility immediately after emitting these, because
        // tearing down a visible-scoped renderer runtime restores the mesh
        // state it captured while the layer was shown. Reconciling a frame
        // later would put that teardown after the reassert and leave a hidden
        // layer visible. Syncing here also drains anything already coalesced,
        // so no deferred work can outlive the reassert either.
        for (const event of [
            'context:changed', 'layer:overlay-changed',
            'layer:runtime-released', 'layer:runtime-backgrounded'
        ]) {
            grid.modules.on(event, () => this._syncTargets());
        }
        grid.modules.on('component:editor-focus', ({ target, componentId } = {}) => {
            this.runtime?.setEditorFocus(target, componentId);
        });
        const enterActiveSpace = (reason, payload = {}) => {
            // Entering a space dispatches space-enter immediately afterwards,
            // so this one path needs its hosts reconciled in the same tick.
            this._syncTargets();
            const spaces = this.grid.modules.get('core.spaces');
            const layerId = spaces?.api?.getActiveLayer?.();
            if (layerId === undefined || layerId === null) return;
            this.runtime?.dispatchSpaceEvent?.(layerId, 'space-enter', {
                ...payload,
                reason
            });
        };
        grid.modules.on('space:loaded', (payload = {}) => {
            const activeLayer = this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.();
            if (Number(payload.layer) !== Number(activeLayer)) {
                requestTargetSync();
                return;
            }
            enterActiveSpace('space-loaded', payload);
        });
        grid.modules.on('layer:changed', (payload = {}) =>
            enterActiveSpace('layer-changed', payload));
        grid.modules.on('layer:visiting', (payload = {}) =>
            enterActiveSpace('layer-visiting', payload));
        grid.modules.on('module:unloaded', ({ id }) => {
            const removedTypes = this.registry?.purgeByOwner(id) || [];
            const removedBehaviors = this.behaviors?.purgeByOwner(id) || [];
            this.authorityProviders?.purgeOwner?.(id);
            if (removedTypes.length) {
                this._reconcileAll();
                grid.modules.emit?.('component:definitions-changed', {
                    action: 'purged',
                    types: removedTypes,
                    owner: id
                });
            }
            if (removedBehaviors.length) this.runtime?.refreshBehaviorTypes(removedBehaviors);
        });
        grid.modules.on('module:before-unload', ({ id }) => {
            // This module owns every built-in component definition. Its normal
            // dependency-unload path suspends those runtimes before onUnload,
            // so capture transient authority state at the last live boundary.
            if (id === 'core.components') {
                this._pendingReplicationReloadState =
                    this.replication?.exportReloadState?.() || [];
            }
            this.runtime?.unregisterScheduledOwner?.(id);
            this.authorityProviders?.purgeOwner?.(id);
            if (id === 'core.network') this.replication?.unbindTransport?.();
            const ownedTypes = [...(this.registry?.definitions || [])]
                .filter(([, entry]) => entry?.owner === id)
                .map(([type]) => type);
            if (ownedTypes.length) {
                this.runtime?.suspendTypes(ownedTypes, `${id} is unloading`);
            }
            const ownedBehaviors = [...(this.behaviors?.definitions || [])]
                .filter(([, entry]) => entry?.owner === id)
                .map(([type]) => type);
            if (ownedBehaviors.length) {
                this.runtime?.refreshBehaviorTypes(ownedBehaviors, {
                    suspend: true,
                    message: `${id} is unloading`
                });
            }
            if (id === 'core.assets') {
                this.runtime?.suspendTypes(
                    ['model', 'model-animation'],
                    'Asset loader is reloading'
                );
            }
            if (id === 'core.audio') {
                this.runtime?.suspendTypes(
                    ['audio-source', 'audio-mixer', 'audio-zone'],
                    'Audio system is reloading'
                );
            }
            if (id === 'core.scene') {
                this.runtime?.suspendTypes(
                    [
                        'space-lighting', 'space-skybox', 'space-grid',
                        'space-users', 'space-camera-effects', 'collider-walkable',
                        'camera', 'timeline', 'mesh-renderer', 'lod-group', 'decal',
                        'reflection-probe', 'render-visibility',
                        'post-process-stack', 'vfx-graph', 'world-ui',
                        'shader-material', 'render-light'
                    ],
                    'Scene environment is reloading'
                );
            }
            if (id === 'core.files') {
                this._unbindFileEvents();
                this.runtime?.suspendTypes(
                    [
                        'model', 'model-animation', 'audio-source',
                        'media-screen', 'space-skybox', 'space-grid',
                        'particle-effects', 'material-surface', 'world-ui',
                        'shader-material'
                    ],
                    'File storage is reloading'
                );
            }
            if (id === 'core.ui') {
                this.runtime?.suspendTypes(
                    ['media-screen', 'world-ui'],
                    'UI surface manager is reloading'
                );
            }
            if (id === 'core.spaces') this.runtime?.detachSpaces();
        });
        grid.modules.on('model:local-changed', ({ prefix } = {}) => {
            if (typeof prefix !== 'string' || !prefix) return;
            this.runtime?.refreshTypes('model', component =>
                component.properties?.asset?.name?.startsWith?.(prefix));
        });
        grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.network') this.replication?.rebindTransport?.();
            if (id === 'core.assets') this.runtime?.refreshTypes(['model', 'model-animation']);
            if (id === 'core.audio') {
                this.runtime?.refreshTypes(['audio-source', 'audio-mixer', 'audio-zone']);
            }
            if (id === 'core.scene') {
                this.runtime?.refreshTypes([
                    'space-lighting', 'space-skybox', 'space-grid',
                    'space-users', 'space-camera-effects', 'collider-walkable',
                    'camera', 'timeline', 'mesh-renderer', 'lod-group', 'decal',
                    'reflection-probe', 'render-visibility',
                    'post-process-stack', 'vfx-graph', 'world-ui',
                    'shader-material', 'render-light'
                ]);
            }
            if (id === 'core.files') {
                this._bindFileEvents();
                this.runtime?.refreshTypes([
                    'model', 'model-animation', 'audio-source',
                    'media-screen', 'space-skybox', 'space-grid',
                    'particle-effects', 'material-surface', 'world-ui',
                    'shader-material'
                ]);
            }
            if (id === 'core.ui') this.runtime?.refreshTypes(['media-screen', 'world-ui']);
            if (id === 'core.ui') {
                this.profilerWindow?.init?.();
                this.componentListWindow?.init?.();
                this.visualGraphEditor?.init?.();
            }
            if (id === 'core.spaces') {
                this.presentationClock?.sync?.();
                this.runtime?.syncActiveObjects();
                this.runtime?.syncActiveSpace();
            }
        });
        grid.modules.on('settings:changed', ({ key } = {}) => {
            if (key === 'allowCustomShaders') {
                this.runtime?.refreshTypes([
                    'material-surface', 'shader-material', 'space-grid'
                ]);
            }
        });
        this._bindFileEvents();
    },

    onReady() {
        this.presentationClock?.sync?.();
        this.runtime.syncActiveObjects();
        this.runtime.syncActiveSpace();
    },

    onUpdate(deltaTime) {
        this._flushTargetSync();
        this.runtime?.update(deltaTime);
        if (!this._replicationUpdate && this.replication?.update) {
            const update = Promise.resolve(this.replication.update())
                .catch((error) => {
                    console.warn('[Components] Replication update failed:', error);
                })
                .finally(() => {
                    if (this._replicationUpdate === update) this._replicationUpdate = null;
                });
            this._replicationUpdate = update;
        }
    },

    async onUnload(grid, { reloading } = {}) {
        this._unloading = true;
        this._pendingMigrationCommits?.clear?.();
        this._unbindFileEvents();
        const componentListState = reloading
            ? this.componentListWindow?.captureState?.() || null
            : null;
        this.componentListWindow?.destroy?.();
        this.componentListWindow = null;
        const visualGraphSessions = reloading
            ? this.visualGraphEditor?.exportSessions?.() || []
            : null;
        this.visualGraphEditor?.destroy?.({ reloading: reloading === true });
        this.visualGraphEditor = null;
        this.profilerWindow?.destroy?.();
        this.profilerWindow = null;
        await this._replicationUpdate?.catch?.(() => {});
        this._replicationUpdate = null;
        // Transactions may be between isolated runtime staging and their live
        // swap. Abort and drain them while the runtime manager is still alive
        // so every applied candidate can reconcile its rollback.
        await this.transactions?.destroy?.();
        this.transactions = null;
        const replicationState = reloading
            ? this._pendingReplicationReloadState
                || this.replication?.exportReloadState?.()
                || []
            : [];
        this.presentationClock?.destroy?.({
            preserveReplication: reloading === true
        });
        this.presentationClock = null;
        for (const record of [...(this._externalReplicationRuntimes?.values() || [])]) {
            record.dispose?.();
        }
        this._externalReplicationRuntimes?.clear?.();
        this._externalReplicationRuntimes = null;
        const scheduledTasks = reloading ? this.runtime?.exportScheduledTasks?.() || [] : [];
        const authorityProviders = reloading
            ? this.authorityProviders?.exportRecords?.() || new Map()
            : null;
        this._pendingReplicationReloadState = null;
        this.runtime?.destroy();
        this.runtime = null;
        this.replication?.destroy?.();
        this.replication = null;
        this.authorityProviders?.destroy?.();
        this.authorityProviders = null;
        if (reloading) {
            return {
                definitions: this.registry?.definitions || new Map(),
                behaviors: this.behaviors?.definitions || new Map(),
                scheduledTasks,
                authorityProviders,
                replicationState,
                componentListState,
                visualGraphSessions
            };
        }
        this.registry = null;
        this.behaviors = null;
    },

    _runtimeReplicationEntry(componentId) {
        const id = String(componentId || '').trim();
        const runtimeRecord = id ? this.runtime?.getRecord?.(id) : null;
        const identity = runtimeRecord
            ? this.runtime?.getReplicationIdentity?.(id)
            : null;
        const replicationRecord = identity
            ? this.replication?.getRecord?.(identity)
            : null;
        if (!runtimeRecord || !identity || !replicationRecord?.registered) return null;
        return { runtimeRecord, replicationRecord, identity };
    },

    async _requireOwnedAuthorityProvider(
        ownerToken,
        identity,
        operation,
        method,
        details
    ) {
        const selected = this.authorityProviders?.resolveOwned?.(
            ownerToken, identity, operation, details
        );
        if (!selected) {
            throw new Error('The caller is not the active authority provider for this runtime');
        }
        const callback = selected.provider?.[method];
        if (typeof callback !== 'function') {
            throw new Error(`The active authority provider does not implement ${method}`);
        }
        let accepted = false;
        try {
            accepted = await callback.call(selected.provider, details) === true;
        } catch (error) {
            throw new Error(`Authority provider ${method} failed`, { cause: error });
        }
        if (!accepted) throw new Error(`Authority provider rejected ${operation}`);
        return selected;
    },

    _bindFileEvents() {
        if (this._onTransferComplete) return;
        const files = this.grid.modules.get('core.files');
        if (!files?.api?.on) return;
        this._onTransferComplete = (info = {}) => {
            this.runtime?.refreshAssets(info.hash || null);
        };
        files.api.on('transfer-complete', this._onTransferComplete);
        this._modelPreviewLimit = modelPreviewSignature(files);
        this._onFilePolicyChanged = () => {
            const nextLimit = modelPreviewSignature(files);
            if (Object.is(nextLimit, this._modelPreviewLimit)) return;
            this._modelPreviewLimit = nextLimit;
            this.runtime?.refreshTypes('model');
        };
        files.api.on('policy-changed', this._onFilePolicyChanged);
    },

    _unbindFileEvents() {
        if (!this._onTransferComplete) return;
        const files = this.grid.modules.get('core.files');
        files?.api?.off?.('transfer-complete', this._onTransferComplete);
        files?.api?.off?.('policy-changed', this._onFilePolicyChanged);
        this._onTransferComplete = null;
        this._onFilePolicyChanged = null;
        this._modelPreviewLimit = undefined;
    },

    _resolveMutableTarget(rawTarget) {
        const target = normalizeTarget(rawTarget, this.grid);
        if (!target) return null;
        if (target.kind === 'object') {
            const object = this.grid.modules.get('core.entities')?.api?.get?.(target.id);
            if (!object?.data) return null;
            if (!this._canModifyTarget(target, object)) return null;
            if (!Array.isArray(object.data.components)) object.data.components = [];
            return { target, host: object, components: object.data.components };
        }
        const spaces = this.grid.modules.get('core.spaces');
        const layerId = Number(target.id);
        // Plaza-wide configuration has no signed authority model yet. Static
        // Plaza components may run, but no peer may mutate that shared list.
        if (layerId === -1) return null;
        if (!this._canModifyTarget(target, spaces?.manager || null)) return null;
        const components = spaces?.api?.getSpaceComponents?.(layerId, { mutable: true });
        if (!Array.isArray(components)) return null;
        return { target, host: spaces?.manager || null, components };
    },

    _canModifyTarget(target, host) {
        const spaces = this.grid.modules.get('core.spaces');
        const permissions = this.grid.modules.get('core.permissions');
        const context = spaces?.api?.getContext?.() || { type: 'personal' };
        const activeLayer = spaces?.api?.getActiveLayer?.() ?? 0;

        if (target.kind === 'object') {
            const activeIds = spaces?.api?.getActiveEntityIds?.();
            const loadedIds = spaces?.api?.getLoadedEntityIds?.() || activeIds;
            const targetLayer = spaces?.api?.getEntityLayerId?.(target.id);
            const isActiveTarget = !(activeIds instanceof Set) || activeIds.has(target.id);
            const isLoadedBackgroundTarget = !isActiveTarget
                && loadedIds instanceof Set
                && loadedIds.has(target.id)
                && Number.isSafeInteger(Number(targetLayer))
                && Number(targetLayer) >= 0;
            if (!isActiveTarget && !isLoadedBackgroundTarget) return false;
            // Visiting-object edits follow the existing optimistic interaction
            // path. The owner validates entity:modify before accepting and
            // signing the resulting delta.
            if (isActiveTarget && context.type === 'visiting') return true;
            return permissions?.api?.can?.('entity:modify', {
                layerId: isLoadedBackgroundTarget ? Number(targetLayer) : activeLayer,
                targetOwnerId: host?.data?.owner
            }) === true;
        }

        const layerId = Number(target.id);
        if (layerId === -1) return false;
        const loadedLayers = spaces?.api?.getLoadedLayerIds?.() || [activeLayer];
        const isLoadedBackgroundTarget = layerId >= 0
            && layerId !== activeLayer
            && Array.from(loadedLayers).some((id) => Number(id) === layerId);
        if (context.type === 'visiting' && !isLoadedBackgroundTarget) {
            const currentUserKey = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey || null;
            const adminLevel = permissions?.PermissionLevel?.ADMIN ?? 3;
            return !!currentUserKey && (permissions?.api?.getLevel?.(
                currentUserKey,
                context.targetLayer ?? 0,
                { ownerPublicKey: context.owner }
            ) ?? 0) >= adminLevel;
        }
        return permissions?.api?.can?.('space:modify', { layerId }) === true;
    },

    _captureTransactionObjectState(resolved) {
        if (resolved?.target?.kind !== 'object' || !resolved.host) return null;
        const object = resolved.host;
        const authoredTransform = getEntityPersistenceTransform(object) || object;
        const spaces = this.grid.modules.get('core.spaces');
        const properties = spaces?.manager?._entityPropertyPatch?.(object, {
            includeComponents: false
        }) || {};
        if (Object.prototype.hasOwnProperty.call(object.data || {}, 'name')) {
            properties.name = String(object.data.name || '');
        }
        const propertyPresence = {};
        for (const key of TRANSACTION_OBJECT_PROPERTIES) {
            const dataKey = key === 'directoryChildren' ? 'children' : key;
            propertyPresence[key] = Object.prototype.hasOwnProperty.call(object.data || {}, dataKey);
        }
        return {
            position: {
                x: Number(authoredTransform.position?.x) || 0,
                y: Number(authoredTransform.position?.y) || 0,
                z: Number(authoredTransform.position?.z) || 0
            },
            rotation: {
                x: Number(authoredTransform.rotation?.x) || 0,
                y: Number(authoredTransform.rotation?.y) || 0,
                z: Number(authoredTransform.rotation?.z) || 0
            },
            scale: {
                x: Number.isFinite(Number(authoredTransform.scale?.x)) ? Number(authoredTransform.scale.x) : 1,
                y: Number.isFinite(Number(authoredTransform.scale?.y)) ? Number(authoredTransform.scale.y) : 1,
                z: Number.isFinite(Number(authoredTransform.scale?.z)) ? Number(authoredTransform.scale.z) : 1
            },
            properties: cloneJSON(properties, {}),
            propertyPresence
        };
    },

    _previewTransactionObjectPatch(resolved, rawPatch) {
        const before = this._captureTransactionObjectState(resolved);
        if (!rawPatch) return before;
        if (!before || !isPlainObject(rawPatch)) {
            throw new Error('Related object changes require an object target and a plain patch');
        }
        for (const key of Object.keys(rawPatch)) {
            if (!['position', 'rotation', 'scale', 'properties'].includes(key)) {
                throw new Error(`Unsupported related object change '${key}'`);
            }
        }
        const next = cloneJSON(before, null);
        if (rawPatch.position !== undefined) {
            next.position = finiteVector(rawPatch.position, before.position, 'position');
        }
        if (rawPatch.rotation !== undefined) {
            next.rotation = finiteVector(rawPatch.rotation, before.rotation, 'rotation');
        }
        if (rawPatch.scale !== undefined) {
            next.scale = finiteVector(rawPatch.scale, before.scale, 'scale');
            if (Object.values(next.scale).some((value) => Math.abs(value) < 1e-6 || Math.abs(value) > 1e6)) {
                throw new Error('scale axes must be between 0.000001 and 1000000 in magnitude');
            }
        }
        if (rawPatch.properties !== undefined) {
            if (!isPlainObject(rawPatch.properties)) {
                throw new Error('Related object properties must be a plain object');
            }
            const properties = rawPatch.properties;
            for (const key of Object.keys(properties)) {
                if (!TRANSACTION_OBJECT_PROPERTIES.has(key)) {
                    throw new Error(`Unsupported related object property '${key}'`);
                }
                next.properties[key] = normalizeTransactionObjectProperty(
                    resolved.host,
                    key,
                    properties[key]
                );
                next.propertyPresence[key] = key === 'modelUpAxis'
                    ? properties[key] !== null
                    : true;
            }
        }
        return next;
    },

    _applyTransactionState(resolved, components, objectChange, {
        rollback = false,
        objectPatch = null
    } = {}) {
        const nextComponents = cloneJSON(components, null);
        if (!Array.isArray(nextComponents)) throw new Error('Component graph is not serializable');
        resolved.components.splice(0, resolved.components.length, ...nextComponents);
        if (resolved.target.kind !== 'object' || !objectChange) return true;

        const state = rollback
            ? cloneJSON(objectChange, null)
            : this._previewTransactionObjectPatch(resolved, objectChange);
        if (!state) throw new Error('Related object state is not serializable');
        const object = resolved.host;
        object.position?.set?.(state.position.x, state.position.y, state.position.z);
        object.rotation?.set?.(state.rotation.x, state.rotation.y, state.rotation.z);
        object.scale?.set?.(state.scale.x, state.scale.y, state.scale.z);
        if (object.mesh) {
            object.mesh.position?.copy?.(object.position);
            object.mesh.rotation?.copy?.(object.rotation);
            object.mesh.scale?.copy?.(object.scale);
            object.mesh.updateMatrixWorld?.(true);
        }
        const spaces = this.grid.modules.get('core.spaces');
        let properties = state.properties;
        if (!rollback && isPlainObject(objectChange?.properties)) {
            properties = Object.fromEntries(Object.keys(objectChange.properties)
                .map((key) => [key, state.properties[key]]));
        }
        if (rollback && isPlainObject(state.propertyPresence)) {
            properties = { ...(isPlainObject(properties) ? properties : {}) };
            for (const key of Object.keys(objectPatch?.properties || {})) {
                if (state.propertyPresence[key] === false
                    && !Object.prototype.hasOwnProperty.call(state.properties || {}, key)) {
                    properties[key] = transactionPropertyDefault(key);
                }
            }
            for (const key of TRANSACTION_OBJECT_PROPERTIES) {
                if (state.propertyPresence[key] !== false) continue;
                const dataKey = key === 'directoryChildren' ? 'children' : key;
                delete object.data?.[dataKey];
            }
        }
        if (isPlainObject(properties) && Object.keys(properties).length) {
            const applied = spaces?.manager?._applyEntityPropertyPatch?.(object, properties);
            if (applied === false) throw new Error('Related object properties were rejected');
        }
        if (rollback && isPlainObject(state.propertyPresence)) {
            // Some concrete entity setters materialize a data field while
            // restoring visual state. Reassert the exact authored presence.
            for (const key of TRANSACTION_OBJECT_PROPERTIES) {
                if (state.propertyPresence[key] !== false) continue;
                const dataKey = key === 'directoryChildren' ? 'children' : key;
                delete object.data?.[dataKey];
            }
        }
        // An active presentation still owns the display pose. Adopt the
        // transaction's authored transform before its revision is checked,
        // then reapply those viewer-local contributions against the new base.
        this.runtime?.animationBindings?.reconcilePersistenceTransform({
            object, authoredTransform: state
        });
        return true;
    },

    async _prepareSchemaAssets(value, schema) {
        if (value === undefined || value === null || !schema) return value;
        const next = cloneJSON(value, value);
        const assets = collectComponentSchemaAssets(schema, next, {
            path: [],
            clone: false,
            includeUnknown: false
        }).filter((entry) => entry.typed);
        const filesApi = this.grid.modules.get('core.files')?.api;
        if (typeof filesApi?.prepareManifestForCurrentSpace !== 'function' || !assets.length) {
            return next;
        }
        for (const entry of assets) {
            const prepared = await filesApi.prepareManifestForCurrentSpace(entry.asset) || entry.asset;
            if (!entry.pathSegments.length) return prepared;
            let parent = next;
            for (const segment of entry.pathSegments.slice(0, -1)) {
                parent = parent?.[segment];
                if (parent === null || parent === undefined) break;
            }
            if (parent !== null && parent !== undefined) {
                parent[entry.pathSegments.at(-1)] = prepared;
            }
        }
        return next;
    },

    async _prepareTransactionOperations({ operations, resolved, targetKind, signal, idFactory }) {
        const prepared = cloneJSON(operations, null);
        if (!Array.isArray(prepared)) throw new Error('Component operations must be serializable');
        // First evaluate the complete sequential command graph. Asset work is
        // then derived from the accepted final candidate, so set-after-add,
        // replace-then-edit, and removed intermediate values cannot be missed
        // or prepared unnecessarily.
        const candidate = applyComponentOperations(resolved.components, prepared, {
            registry: this.registry,
            targetKind: targetKind || resolved.target.kind,
            idFactory
        });
        const before = new Map((resolved.components || [])
            .map((component) => [component?.id, JSON.stringify(component)]));
        for (const component of candidate) {
            if (signal?.aborted) throw new Error('Component asset preparation was cancelled');
            if (before.get(component?.id) === JSON.stringify(component)) continue;
            const definition = this.registry.get(component?.type);
            if (!definition || !isPlainObject(component?.properties)) continue;
            for (const [key, field] of Object.entries(definition.propertySchema || {})) {
                if (!Object.prototype.hasOwnProperty.call(component.properties, key)) continue;
                component.properties[key] = await this._prepareSchemaAssets(
                    component.properties[key],
                    field
                );
                if (signal?.aborted) throw new Error('Component asset preparation was cancelled');
            }
        }
        return [{ op: 'replace', components: candidate }];
    },

    _changedTransactionRecords(beforeComponents, nextComponents) {
        const before = new Map((beforeComponents || []).map((component) => [component?.id, component]));
        return (nextComponents || []).filter((component) => {
            const previous = before.get(component?.id);
            if (JSON.stringify(previous) === JSON.stringify(component)) return false;
            const definition = this.registry.get(component?.type);
            if (typeof definition?.requiresRuntimeRestage === 'function') {
                return definition.requiresRuntimeRestage(previous, component) !== false;
            }
            return true;
        });
    },

    _reconcileTransactionRuntime(target, options = {}) {
        const host = this.runtime?.reconcileTarget(target);
        if (!options.awaitRuntime || !host) return host;
        const previous = new Map((options.beforeComponents || [])
            .map((component) => [component?.id, JSON.stringify(component)]));
        const changedIds = new Set((options.nextComponents || [])
            .filter((component) => previous.get(component?.id) !== JSON.stringify(component))
            .map((component) => component?.id)
            .filter(Boolean));
        const pending = [...changedIds]
            .map((id) => host.records?.get?.(id)?.taskChain)
            .filter((task) => task && typeof task.then === 'function');
        const settled = pending.length ? Promise.allSettled(pending) : Promise.resolve();
        const timeout = new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error(
                'Component runtime setup did not finish within 10 seconds'
            )), 10_000);
            timer?.unref?.();
            options.signal?.addEventListener?.('abort', () => {
                clearTimeout(timer);
                reject(new Error('Component runtime setup was cancelled'));
            }, { once: true });
            settled.finally(() => clearTimeout(timer));
        });
        return Promise.race([settled, timeout]).then(() => {
            for (const id of changedIds) {
                const status = this.runtime?.getStatus(target, id);
                if (status?.state === 'error' || status?.state === 'unsupported') {
                    throw new Error(status.message || `Component '${id}' failed runtime setup`);
                }
            }
            return host;
        });
    },

    async _preflightComponentTransaction(transaction) {
        const releases = [];
        let candidate = null;
        try {
            for (const component of this._changedTransactionRecords(
                transaction.beforeComponents, transaction.nextComponents)) {
                const definition = this.registry.get(component?.type);
                if (typeof definition?.prepareTransaction !== 'function') continue;
                const release = await definition.prepareTransaction({
                    grid: this.grid,
                    target: transaction.target,
                    component: cloneJSON(component, component),
                    previous: cloneJSON(
                        transaction.beforeComponents.find((item) => item?.id === component.id),
                        null
                    ),
                    signal: transaction.signal
                });
                if (typeof release === 'function') releases.push(release);
            }
            candidate = await this.runtime?.stageCandidate?.(
                transaction.target,
                transaction.nextComponents,
                {
                    beforeComponents: transaction.beforeComponents,
                    objectState: transaction.nextObject,
                    signal: transaction.signal
                }
            );
        } catch (error) {
            await candidate?.dispose?.();
            for (const release of releases.reverse()) {
                try { await release(); } catch { /* staged cleanup only */ }
            }
            throw error;
        }
        return {
            promote: () => candidate?.promote?.() ?? true,
            async dispose() {
                await candidate?.dispose?.();
                for (const release of releases.reverse()) await release();
            }
        };
    },

    _preflightComponentTransactionSync(transaction) {
        const releases = [];
        try {
            for (const component of this._changedTransactionRecords(
                transaction.beforeComponents, transaction.nextComponents)) {
                const definition = this.registry.get(component?.type);
                if (typeof definition?.prepareTransactionSync === 'function') {
                    const release = definition.prepareTransactionSync({
                        grid: this.grid,
                        target: transaction.target,
                        component: cloneJSON(component, component)
                    });
                    if (release && typeof release.then === 'function') {
                        throw new Error('Component transaction preflight must be synchronous');
                    }
                    if (typeof release === 'function') releases.push(release);
                } else if (typeof definition?.prepareTransaction === 'function') {
                    throw new Error('This component edit requires asynchronous preparation');
                }
            }
        } catch (error) {
            for (const release of releases.reverse()) {
                try { release(); } catch { /* staged cleanup only */ }
            }
            throw error;
        }
        return () => {
            for (const release of releases.reverse()) release();
        };
    },

    _commitTarget(target, { objectPatch = null } = {}) {
        const spaces = this.grid.modules.get('core.spaces');
        let committed;
        if (target.kind === 'object') {
            if (typeof spaces?.api?.commitEntityTransform !== 'function') return false;
            committed = spaces.api.commitEntityTransform(target.id, {
                components: true,
                propertyOverrides: objectPatch?.properties || null
            });
        } else {
            if (typeof spaces?.api?.commitSpaceComponents !== 'function') return false;
            committed = spaces.api.commitSpaceComponents(Number(target.id));
        }
        if (committed === false) return false;
        this.grid.modules.emit('component:changed', { target });
        return true;
    },

    _queueMigrationCommit(target) {
        if (!target?.kind || target.id === undefined || target.id === null) return;
        if (target.kind === 'space' && Number(target.id) === -1) return;
        if (this.grid.modules.get('core.spaces')?.api?.getContext?.()?.type === 'visiting') return;
        if (!(this._pendingMigrationCommits instanceof Map)) this._pendingMigrationCommits = new Map();
        const key = `${target.kind}:${target.id}`;
        this._pendingMigrationCommits.set(key, { ...target });
        if (this._migrationCommitQueued) return;
        this._migrationCommitQueued = true;
        queueMicrotask(() => {
            this._migrationCommitQueued = false;
            if (this._unloading) return;
            const pending = this._pendingMigrationCommits || new Map();
            this._pendingMigrationCommits = new Map();
            for (const migratedTarget of pending.values()) this._commitTarget(migratedTarget);
        });
    },

    _reconcileAll() {
        this.runtime?.syncActiveObjects();
        this.runtime?.syncActiveSpace();
    },

    /**
     * Drain a target sync requested by a space/layer/context event. Callers
     * that need reconciled hosts inside the emitting tick call this directly;
     * everything else rides the next frame.
     */
    _flushTargetSync() {
        if (!this._pendingTargetSync) return false;
        this._syncTargets?.();
        return true;
    },

    api: {
        reviewSpaceRequirements(components, options) {
            return reviewRequiredSpaceModules(this.grid, components, options);
        },
        /**
         * Authority-anchored phase for stateless visual presentation. Visitors
         * on another LAN server receive the owner's phase over signed
         * replication and advance it with their own monotonic clock.
         */
        getSharedPresentationTime(selector = null) {
            return cloneJSON(this.presentationClock?.getSnapshot?.(selector) || {
                time: 0,
                synchronized: false,
                source: 'unavailable'
            }, null);
        },

        registerDefinition(definition, options = {}) {
            const dispose = this.registry.register(definition, options);
            if (!dispose) return null;
            this._reconcileAll();
            this.grid.modules.emit?.('component:definitions-changed', {
                action: 'registered',
                types: [definition.type],
                owner: options.owner ?? null
            });
            const registrationGrid = this.grid;
            let active = true;
            return () => {
                if (!active) return false;
                active = false;
                const removed = dispose();
                if (removed) {
                    const live = registrationGrid.modules.get('core.components');
                    live?._reconcileAll?.();
                    registrationGrid.modules.emit?.('component:definitions-changed', {
                        action: 'unregistered',
                        types: [definition.type],
                        owner: options.owner ?? null
                    });
                }
                return removed;
            };
        },

        /**
         * Core-only bridge for entity runtimes whose transient state must use
         * the component replication kernel without persisting a hidden
         * component. The caller owns the returned handle and must dispose it
         * when its entity or module is removed.
         */
        registerCoreEntityRuntime({
            owner,
            object,
            componentId,
            definition,
            createRuntime
        } = {}) {
            if (owner !== 'core.files') {
                throw new Error('External entity replication is restricted to core-owned runtimes');
            }
            if (!object?.data || typeof createRuntime !== 'function' || !definition) {
                throw new Error('A live entity, definition, and runtime factory are required');
            }
            const identity = resolveCoreEntityReplicationIdentity(
                this.grid, object, componentId);
            if (!identity) return null;
            const key = externalReplicationIdentityKey(identity);
            const generation = Symbol(key);
            const lifecycle = new AbortController();
            const requireLive = () => {
                const record = this._externalReplicationRuntimes?.get(key);
                if (!record || record.generation !== generation || lifecycle.signal.aborted) {
                    throw new Error('External entity runtime was replaced');
                }
                return record;
            };
            let runtime = null;
            let replicationDisposer = null;
            let disposed = false;
            const context = {
                grid: this.grid,
                target: { kind: 'object', id: object.id },
                object,
                definition,
                signal: lifecycle.signal,
                replication: Object.freeze({
                    isEnabled: () => !!this.replication,
                    getIdentity: () => cloneJSON(identity, null),
                    isShared: () => definition?.replication?.runtime?.mode !== 'local-only',
                    isAuthority: () => !disposed
                        && this.replication?.isAuthority?.(identity) === true,
                    getAuthoritySignal: () => this.replication
                        ?.getRecord?.(identity)?.authorityController?.signal
                        || AbortSignal.abort('runtime-authority-unavailable'),
                    getDiagnostics: () => cloneJSON(
                        this.replication?.getDiagnostics?.(identity), null),
                    advanceTick: (count = 1) =>
                        this.replication.advanceAuthorityTick(requireLive().identity, count),
                    publishBaseline: (state = undefined, options = {}) =>
                        this.replication.publishBaseline(
                            requireLive().identity, state, options),
                    publishDelta: (delta, options = {}) =>
                        this.replication.publishDelta(
                            requireLive().identity, delta, options),
                    publishEvent: (name, data = null, options = {}) =>
                        this.replication.publishEvent(
                            requireLive().identity, name, data, options),
                    sendCommand: (name, args = null, options = {}) =>
                        this.replication.sendCommand(
                            requireLive().identity, name, args, options)
                }),
                isHostActive: () => !disposed,
                getComponent: () => ({
                    id: identity.componentId,
                    type: definition.type,
                    enabled: true,
                    properties: {}
                }),
                setStatus: () => {}
            };
            runtime = createRuntime(context);
            if (!runtime) throw new Error('The external runtime factory returned no runtime');
            const record = {
                generation,
                identity,
                definition,
                runtime,
                host: { object, target: context.target },
                dispose: null
            };
            const existing = this._externalReplicationRuntimes.get(key);
            existing?.dispose?.();
            this._externalReplicationRuntimes.set(key, record);
            const localPublicKey = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey
                || this.grid.modules.get('core.users')?.api?.getPublicKey?.()
                || null;
            try {
                replicationDisposer = this.replication.registerRuntime({
                    identity,
                    definition,
                    runtime,
                    ownerPublicKey: object.data.owner || identity.layerOwner,
                    objectOwnerPublicKey: object.data.owner || null,
                    acquire: identity.layerOwner === localPublicKey
                });
            } catch (error) {
                this._externalReplicationRuntimes.delete(key);
                lifecycle.abort('registration-failed');
                runtime?.destroy?.();
                throw error;
            }
            const dispose = () => {
                if (disposed) return false;
                disposed = true;
                lifecycle.abort('external-runtime-disposed');
                replicationDisposer?.();
                replicationDisposer = null;
                const live = this._externalReplicationRuntimes?.get(key);
                if (live?.generation === generation) {
                    this._externalReplicationRuntimes.delete(key);
                }
                runtime?.destroy?.();
                return true;
            };
            record.dispose = dispose;
            queueMicrotask(async () => {
                if (disposed || this._externalReplicationRuntimes?.get(key) !== record) return;
                try {
                    const restored = await this.replication
                        ?.restoreRegisteredRuntime?.(identity) === true;
                    await runtime.onReplicationRegistered?.({ restored });
                } catch (error) {
                    if (!disposed) {
                        console.warn('[Components] External runtime initialization failed:', error);
                    }
                }
            });
            return Object.freeze({
                identity: cloneJSON(identity, null),
                runtime,
                dispose
            });
        },

        unregisterDefinition(type, owner = undefined) {
            const removed = this.registry.unregister(type, owner);
            if (removed) {
                this._reconcileAll();
                this.grid.modules.emit?.('component:definitions-changed', {
                    action: 'unregistered',
                    types: [type],
                    owner: owner ?? null
                });
            }
            return removed;
        },

        registerBehavior(definition, options = {}) {
            const dispose = this.behaviors.register(definition, options);
            if (!dispose) return null;
            this.runtime?.refreshBehaviorTypes(definition.type);
            const registrationGrid = this.grid;
            let active = true;
            return () => {
                if (!active) return false;
                active = false;
                const removed = dispose();
                if (removed) {
                    const live = registrationGrid.modules.get('core.components');
                    live?.runtime?.refreshBehaviorTypes?.(definition.type);
                }
                return removed;
            };
        },

        listDefinitions(targetKind = null) {
            return this.registry.list(targetKind);
        },

        getReplicationDiagnostics(identity = null) {
            return cloneJSON(this.replication?.getDiagnostics?.(identity), null);
        },

        getRuntimeReplicationIdentity(componentId) {
            return this.runtime?.getReplicationIdentity?.(String(componentId || '')) || null;
        },

        getRuntimeReplicationDiagnostics(componentId) {
            const entry = this._runtimeReplicationEntry(componentId);
            return entry
                ? cloneJSON(this.replication?.getDiagnostics?.(entry.identity), null)
                : null;
        },

        listReplicationAuthorityProviders() {
            return cloneJSON(this.authorityProviders?.getDiagnostics?.(), []);
        },

        registerReplicationAuthorityProvider(ownerToken, provider, options = {}) {
            this.authorityProviders.register(ownerToken, provider, options);
            const registrationGrid = this.grid;
            let active = true;
            return () => {
                if (!active) return false;
                active = false;
                const live = registrationGrid.modules.get('core.components');
                return live?.authorityProviders?.unregister?.(ownerToken, provider) || false;
            };
        },

        unregisterReplicationAuthorityProvider(ownerToken) {
            return this.authorityProviders?.unregister?.(ownerToken) || false;
        },

        async applyRuntimeAuthorityAssignment(ownerToken, componentId, rawAssignment = {}) {
            const entry = this._runtimeReplicationEntry(componentId);
            if (!entry) throw new Error('Component runtime replication is unavailable');
            const assignment = cloneJSON(rawAssignment, null);
            if (!assignment) throw new Error('Authority assignment must be cloneable');
            const details = Object.freeze({
                identity: cloneJSON(entry.identity, null),
                assignment,
                direction: 'inbound'
            });
            const selected = await this._requireOwnedAuthorityProvider(
                ownerToken,
                entry.identity,
                'apply-assignment',
                'validateAssignment',
                details
            );
            if (this.authorityProviders?.resolveOwned?.(
                ownerToken, entry.identity, 'apply-assignment', details
            )?.provider !== selected.provider) {
                throw new Error('The authority provider changed during assignment validation');
            }
            return this.replication.adoptAuthorityAssignment(entry.identity, assignment);
        },

        async transferRuntimeAuthority(
            ownerToken,
            componentId,
            nextPublicKey,
            options = {}
        ) {
            const entry = this._runtimeReplicationEntry(componentId);
            if (!entry) throw new Error('Component runtime replication is unavailable');
            const current = this.replication.getDiagnostics(entry.identity);
            const requestedEpoch = Number(options.epoch);
            const epoch = Number.isSafeInteger(requestedEpoch) && requestedEpoch > 0
                ? requestedEpoch
                : Number(current?.authorityEpoch || 0) + 1;
            const proposed = Object.freeze({
                version: 1,
                identity: cloneJSON(entry.identity, null),
                fromPublicKey: current?.authorityOwner || null,
                toPublicKey: String(nextPublicKey || '').trim(),
                previousEpoch: Number(current?.authorityEpoch || 0),
                epoch,
                effectiveAfterTick: Number.isSafeInteger(Number(options.effectiveAfterTick))
                    && Number(options.effectiveAfterTick) >= 0
                    ? Number(options.effectiveAfterTick)
                    : Number(current?.tick || 0) + 1,
                reason: String(options.reason || 'authored authority transfer')
            });
            const selected = await this._requireOwnedAuthorityProvider(
                ownerToken,
                entry.identity,
                'transfer-assignment',
                'validateAssignment',
                Object.freeze({
                    identity: cloneJSON(entry.identity, null),
                    assignment: proposed,
                    direction: 'outbound'
                })
            );
            if (typeof selected.provider.persistAuthorityAssignment !== 'function') {
                throw new Error(
                    'The active authority provider cannot persist authority assignments');
            }
            const stillActive = this.authorityProviders?.resolveOwned?.(
                ownerToken,
                entry.identity,
                'transfer-assignment',
                { identity: entry.identity, assignment: proposed, direction: 'outbound' }
            );
            if (stillActive?.provider !== selected.provider) {
                throw new Error('The authority provider changed during handoff validation');
            }
            const transfer = this.replication.transferAuthority(
                entry.identity,
                proposed.toPublicKey,
                {
                    ...options,
                    epoch: proposed.epoch,
                    effectiveAfterTick: proposed.effectiveAfterTick
                }
            );
            try {
                const persisted = await selected.provider.persistAuthorityAssignment({
                    identity: cloneJSON(entry.identity, null),
                    assignment: cloneJSON(transfer, null),
                    direction: 'outbound'
                });
                if (persisted !== true) {
                    throw new Error('The authored authority assignment was not persisted');
                }
            } catch (error) {
                // transferAuthority already stopped the old authority. Remain
                // fail-closed rather than attempting an unauthored rollback.
                this.replication.releaseAuthority(entry.identity, {
                    reason: 'authority assignment persistence failed'
                });
                throw new Error('Authority transfer persistence failed', { cause: error });
            }
            return cloneJSON(transfer, null);
        },

        listBehaviors(targetKind = null) {
            return this.behaviors.list().filter((definition) =>
                !targetKind || !Array.isArray(definition.targets)
                || definition.targets.includes(targetKind));
        },

        getComponents(rawTarget) {
            const target = normalizeTarget(rawTarget, this.grid);
            if (!target) return [];
            if (target.kind === 'object') {
                const data = this.grid.modules.get('core.entities')?.api?.get?.(target.id)?.data;
                return cloneJSON(Array.isArray(data?.components) ? data.components : [], []);
            }
            const components = this.grid.modules.get('core.spaces')?.api
                ?.getSpaceComponents?.(Number(target.id));
            return cloneJSON(Array.isArray(components) ? components : [], []);
        },

        getComponentRevision(rawTarget, options = {}) {
            const target = normalizeTarget(rawTarget, this.grid);
            if (!target) return null;
            const components = this.api.getComponents(target);
            let objectState = null;
            if (target.kind === 'object') {
                const object = this.grid.modules.get('core.entities')?.api?.get?.(target.id);
                if (!object) return null;
                if (options?.includeObjectState === true) {
                    objectState = this._captureTransactionObjectState({
                        target,
                        host: object,
                        components
                    });
                }
            }
            // Public component revisions back component-only editor history.
            // Object presentation state (legacy Spinner rotation, physics,
            // animation, and other runtime transforms) must not stale those
            // entries. Transactions with an explicit related objectPatch use
            // the opt-in full object-state revision mode instead.
            return componentRevision(components, objectState);
        },

        getComponentsWithRevision(rawTarget, options = {}) {
            const target = normalizeTarget(rawTarget, this.grid);
            if (!target) return null;
            const components = this.api.getComponents(target);
            const revision = this.api.getComponentRevision(target, options);
            return revision ? { target, components, revision } : null;
        },

        async applyComponentTransaction(rawTarget, operations, options = {}) {
            if (!this.transactions) throw new Error('Component transactions are unavailable');
            return await this.transactions.execute(rawTarget, operations, options);
        },

        async restoreComponentsSnapshot(rawTarget, snapshot, options = {}) {
            if (this.transactions) {
                try {
                    await this.transactions.execute(
                        rawTarget,
                        [{ op: 'replace', components: snapshot }],
                        options
                    );
                    return true;
                } catch (error) {
                    if (options.expectedRevision || error?.code === 'COMPONENT_REVISION_CONFLICT') throw error;
                    return false;
                }
            }
            const resolved = this._resolveMutableTarget(rawTarget);
            if (!resolved || !Array.isArray(snapshot)) return false;
            const next = cloneJSON(snapshot, null);
            if (!Array.isArray(next)) return false;
            const ids = new Set();
            for (const component of next) {
                if (!component || typeof component !== 'object' || Array.isArray(component)
                    || typeof component.id !== 'string' || !component.id || ids.has(component.id)) {
                    return false;
                }
                ids.add(component.id);
                const prepared = this.registry.prepare(component, resolved.target.kind);
                if (prepared.known && (prepared.unsupportedVersion || prepared.errors.length)) return false;
            }
            resolved.components.splice(0, resolved.components.length, ...next);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        async addComponent(rawTarget, type, initialProperties = {}, options = {}) {
            if (this.transactions) {
                const componentId = options.id || createStableId();
                try {
                    const result = await this.transactions.execute(rawTarget, [{
                        op: 'add',
                        type,
                        id: componentId,
                        enabled: options.enabled,
                        properties: initialProperties,
                        index: options.index
                    }], options);
                    return cloneJSON(
                        result.components.find((component) => component?.id === componentId),
                        null
                    );
                } catch (error) {
                    if (error?.code === 'COMPONENT_PERMISSION_DENIED'
                        || error?.code === 'COMPONENT_TARGET_MISSING') return null;
                    throw error;
                }
            }
            let resolved = this._resolveMutableTarget(rawTarget);
            const definition = this.registry.get(type);
            if (!resolved || !definition || !definition.targets.includes(resolved.target.kind)) return null;
            if (!definition.allowMultiple && resolved.components.some((item) => item?.type === type)) {
                throw new Error(`${definition.displayName} can only be attached once`);
            }
            let properties = cloneJSON(initialProperties, {});
            for (const [key, field] of Object.entries(definition.propertySchema || {})) {
                if (field.type === 'asset' && properties[key]) {
                    properties[key] = await this.grid.modules.get('core.files')?.api
                        ?.prepareManifestForCurrentSpace?.(properties[key]) || properties[key];
                }
            }
            // Asset preparation can outlive a permission grant, layer switch,
            // or concurrent edit. Resolve the live target again immediately
            // before mutation instead of retaining its old collection.
            resolved = this._resolveMutableTarget(resolved.target);
            if (!resolved) return null;
            if (!definition.allowMultiple && resolved.components.some((item) => item?.type === type)) {
                throw new Error(`${definition.displayName} can only be attached once`);
            }
            const component = this.registry.create(type, properties, {
                targetKind: resolved.target.kind
            });
            resolved.components.push(component);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return cloneJSON(component, null);
        },

        async pasteComponent(rawTarget, clipboardPayload, options = {}) {
            if (this.transactions) {
                const payload = parseComponentClipboardPayload(clipboardPayload);
                const target = normalizeTarget(rawTarget, this.grid);
                if (!target) return null;
                const prepared = this.registry.prepare(payload.component, target.kind);
                if (!prepared.known) {
                    throw new Error(`Component type '${payload.component.type || 'unknown'}' is not installed`);
                }
                if (prepared.unsupportedVersion || prepared.errors.length) {
                    throw new Error(prepared.errors.map((error) => error.message).join('; '));
                }
                const [component] = cloneComponentInstances(
                    [prepared.component],
                    undefined,
                    this.registry
                );
                try {
                    const result = await this.transactions.execute(rawTarget, [{
                        op: 'insert',
                        component,
                        ...(Number.isSafeInteger(options.index) ? { index: options.index } : {})
                    }], options);
                    return cloneJSON(
                        result.components.find((candidate) => candidate?.id === component.id),
                        null
                    );
                } catch (error) {
                    if (error?.code === 'COMPONENT_PERMISSION_DENIED') return null;
                    throw error;
                }
            }
            let resolved = this._resolveMutableTarget(rawTarget);
            if (!resolved) return null;

            const payload = parseComponentClipboardPayload(clipboardPayload);
            let prepared = this.registry.prepare(payload.component, resolved.target.kind);
            if (!prepared.known) {
                throw new Error(`Component type '${payload.component.type || 'unknown'}' is not installed`);
            }
            if (prepared.unsupportedVersion || prepared.errors.length) {
                throw new Error(prepared.errors.map((error) => error.message).join('; '));
            }
            let definition = prepared.definition;
            if (!definition.allowMultiple && resolved.components.some((item) =>
                item?.type === definition.type)) {
                throw new Error(`${definition.displayName} can only be attached once`);
            }

            const properties = cloneJSON(prepared.component.properties, {});
            for (const [key, field] of Object.entries(definition.propertySchema || {})) {
                if (field.type !== 'asset' || !properties[key]) continue;
                properties[key] = await this.grid.modules.get('core.files')?.api
                    ?.prepareManifestForCurrentSpace?.(properties[key]) || properties[key];
            }

            // Asset preparation may cross a permission, layer, registry, or
            // concurrent-edit boundary. Resolve and validate everything again
            // immediately before the single live mutation.
            resolved = this._resolveMutableTarget(resolved.target);
            if (!resolved) return null;
            prepared = this.registry.prepare({
                ...prepared.component,
                properties
            }, resolved.target.kind);
            if (!prepared.known) {
                throw new Error(`Component type '${payload.component.type || 'unknown'}' is not installed`);
            }
            if (prepared.unsupportedVersion || prepared.errors.length) {
                throw new Error(prepared.errors.map((error) => error.message).join('; '));
            }
            definition = prepared.definition;
            if (!definition.allowMultiple && resolved.components.some((item) =>
                item?.type === definition.type)) {
                throw new Error(`${definition.displayName} can only be attached once`);
            }

            const [component] = cloneComponentInstances(
                [prepared.component],
                undefined,
                this.registry
            );
            const finalPrepared = this.registry.prepare(component, resolved.target.kind);
            if (!finalPrepared.known || finalPrepared.unsupportedVersion || finalPrepared.errors.length) {
                throw new Error(finalPrepared.errors.map((error) => error.message).join('; ')
                    || 'The copied component is not compatible with this target');
            }
            const index = Number.isSafeInteger(options.index)
                ? Math.max(0, Math.min(resolved.components.length, options.index))
                : resolved.components.length;
            resolved.components.splice(index, 0, finalPrepared.component);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return cloneJSON(finalPrepared.component, null);
        },

        removeComponent(rawTarget, componentId, options = {}) {
            if (this.transactions) {
                try {
                    this.transactions.executeSync(rawTarget, [{ op: 'remove', componentId }], options);
                    return true;
                } catch (error) {
                    if (options.expectedRevision || error?.code === 'COMPONENT_REVISION_CONFLICT'
                        || error?.code === 'COMPONENT_TRANSACTION_BUSY') throw error;
                    return false;
                }
            }
            const resolved = this._resolveMutableTarget(rawTarget);
            if (!resolved) return false;
            const index = resolved.components.findIndex((item) => item?.id === componentId);
            if (index < 0) return false;
            resolved.components.splice(index, 1);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        moveComponent(rawTarget, componentId, placement = {}, options = {}) {
            if (this.transactions) {
                try {
                    this.transactions.executeSync(rawTarget, [{
                        op: 'move',
                        componentId,
                        ...placement
                    }], options);
                    return true;
                } catch (error) {
                    if (options.expectedRevision || error?.code === 'COMPONENT_REVISION_CONFLICT'
                        || error?.code === 'COMPONENT_TRANSACTION_BUSY') throw error;
                    return false;
                }
            }
            const resolved = this._resolveMutableTarget(rawTarget);
            if (!resolved || typeof componentId !== 'string' || !componentId) return false;
            const sourceIndex = resolved.components.findIndex((item) => item?.id === componentId);
            if (sourceIndex < 0) return false;

            const beforeId = typeof placement?.beforeId === 'string' ? placement.beforeId : null;
            const afterId = typeof placement?.afterId === 'string' ? placement.afterId : null;
            if ((!beforeId && !afterId) || (beforeId && afterId)) return false;
            const anchorId = beforeId || afterId;
            if (anchorId === componentId) return true;
            const anchorIndex = resolved.components.findIndex((item) => item?.id === anchorId);
            if (anchorIndex < 0) return false;

            let destinationIndex = anchorIndex + (afterId ? 1 : 0);
            if (sourceIndex < destinationIndex) destinationIndex--;
            if (destinationIndex === sourceIndex) return true;
            const [component] = resolved.components.splice(sourceIndex, 1);
            resolved.components.splice(destinationIndex, 0, component);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        setComponentEnabled(rawTarget, componentId, enabled, options = {}) {
            if (this.transactions) {
                return this.transactions.execute(rawTarget, [{
                        op: 'enable', componentId, enabled
                    }], options)
                    .then(() => true)
                    .catch((error) => {
                        if (error?.code === 'COMPONENT_PERMISSION_DENIED'
                            || error?.code === 'COMPONENT_TARGET_MISSING') return false;
                        throw error;
                    });
            }
            const resolved = this._resolveMutableTarget(rawTarget);
            const component = resolved?.components.find((item) => item?.id === componentId);
            if (!component) return false;
            const definition = this.registry.get(component.type);
            if (!definition || component.version !== definition.version) return false;
            component.enabled = enabled !== false;
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        /**
         * Compatibility-only synchronous toggle for callers that cannot yet
         * await setComponentEnabled(). It rejects definitions that require
         * async transaction preparation and should not be used by new UI.
         */
        setComponentEnabledSync(rawTarget, componentId, enabled, options = {}) {
            if (this.transactions) {
                try {
                    this.transactions.executeSync(rawTarget, [{
                        op: 'enable', componentId, enabled
                    }], options);
                    return true;
                } catch (error) {
                    if (options.expectedRevision || error?.code === 'COMPONENT_REVISION_CONFLICT'
                        || error?.code === 'COMPONENT_TRANSACTION_BUSY'
                        || error?.code === 'COMPONENT_TRANSACTION_ASYNC_REQUIRED') throw error;
                    return false;
                }
            }
            const resolved = this._resolveMutableTarget(rawTarget);
            const component = resolved?.components.find((item) => item?.id === componentId);
            if (!component) return false;
            const definition = this.registry.get(component.type);
            if (!definition || component.version !== definition.version) return false;
            component.enabled = enabled !== false;
            this.runtime.reconcileTarget(resolved.target);
            return this._commitTarget(resolved.target) !== false;
        },

        async setComponentProperty(rawTarget, componentId, property, value, options = {}) {
            return await this.api.setComponentProperties(
                rawTarget,
                componentId,
                { [property]: value },
                options
            );
        },

        async setComponentProperties(rawTarget, componentId, updates = {}, options = {}) {
            if (this.transactions) {
                if (!updates || typeof updates !== 'object' || Array.isArray(updates)
                    || !Object.keys(updates).length) return false;
                try {
                    await this.transactions.execute(rawTarget, [{
                        op: 'set-properties', componentId, updates
                    }], options);
                    return true;
                } catch (error) {
                    if (error?.code === 'COMPONENT_PERMISSION_DENIED'
                        || error?.code === 'COMPONENT_TARGET_MISSING') return false;
                    throw error;
                }
            }
            let resolved = this._resolveMutableTarget(rawTarget);
            let component = resolved?.components.find((item) => item?.id === componentId);
            if (!component || !updates || typeof updates !== 'object' || Array.isArray(updates)) {
                return false;
            }
            const entries = Object.entries(updates);
            if (!entries.length || entries.some(([property]) =>
                typeof property !== 'string' || !property)) return false;
            const definition = this.registry.get(component.type);
            if (!definition || component.version !== definition.version) return false;
            const preparedUpdates = {};
            for (const [property, value] of entries) {
                const field = definition?.propertySchema?.[property];
                if (!field) return false;
                // Preserve scalar values exactly until validation. JSON
                // cloning would silently turn NaN/Infinity into null, making
                // an invalid numeric batch look like an intentional clear.
                let preparedValue = value && typeof value === 'object'
                    ? cloneJSON(value, value)
                    : value;
                if (field.type === 'asset' && preparedValue) {
                    preparedValue = await this.grid.modules.get('core.files')?.api
                        ?.prepareManifestForCurrentSpace?.(preparedValue) || preparedValue;
                }
                const errors = this.registry.validateProperty(
                    component.type,
                    property,
                    preparedValue
                );
                if (errors.length) {
                    throw new Error(errors.map((error) => error.message).join('; '));
                }
                preparedUpdates[property] = preparedValue;
            }
            resolved = this._resolveMutableTarget(resolved.target);
            component = resolved?.components.find((item) => item?.id === componentId);
            if (!component || component.type !== definition.type
                || component.version !== definition.version) return false;
            const currentProperties = component.properties
                && typeof component.properties === 'object'
                && !Array.isArray(component.properties)
                ? component.properties
                : {};
            // Property schemas validate each edited value in isolation. Run
            // the definition-level validator against the complete candidate
            // before touching the live record as well, because component
            // invariants may depend on multiple fields (for example, a shader
            // body only becomes executable when its preset switches to
            // Custom). This also keeps rejected batches atomic.
            const candidate = {
                ...component,
                properties: {
                    ...currentProperties,
                    ...preparedUpdates
                }
            };
            const componentErrors = this.registry.validate(
                candidate,
                resolved.target.kind
            );
            if (componentErrors.length) {
                throw new Error(componentErrors
                    .map((error) => error.message)
                    .join('; '));
            }
            if (component.properties !== currentProperties) {
                component.properties = currentProperties;
            }
            Object.assign(component.properties, preparedUpdates);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        validateComponent(component, targetKind = null) {
            return this.registry.validate(component, targetKind);
        },

        getSchemaDiagnostics(component, options = {}) {
            return this.registry.diagnostics(component, options);
        },

        mapComponentReferences(component, mapper, options = {}) {
            return this.registry.mapReferences(component, mapper, options);
        },

        getComponentStatus(rawTarget, componentId) {
            const target = normalizeTarget(rawTarget, this.grid);
            return target
                ? this.runtime.getStatus(target, componentId)
                : { state: 'missing', message: 'Target is unavailable' };
        },

        // Alias used by the editor contract and plugin code written against
        // the shorter status name during the initial component rollout.
        getStatus(rawTarget, componentId) {
            return this.api.getComponentStatus(rawTarget, componentId);
        },

        getComponentRuntimeState(rawTarget, componentId) {
            const target = normalizeTarget(rawTarget, this.grid);
            return target ? this.runtime.getEditorState(target, componentId) : null;
        },

        getComponentProfile(componentId) {
            return this.runtime?.getProfile(componentId) || null;
        },

        getComponentProfilerSnapshot() {
            return this.runtime?.getProfilerSnapshot() || null;
        },

        openComponentProfiler() {
            return this.profilerWindow?.open?.() || null;
        },

        openComponentList() {
            return this.componentListWindow?.open?.() || null;
        },

        // Open the node-based editor for a Behavior component's visual graph.
        openVisualGraphEditor(rawTarget, componentId) {
            const target = normalizeTarget(rawTarget, this.grid);
            if (!target || !componentId) return null;
            return this.visualGraphEditor?.open?.(target, componentId) || null;
        },

        getComponentScheduleStatus(componentId) {
            return this.runtime?.scheduler?.getTaskStatus?.(componentId) || null;
        },

        registerScheduledTask(options = {}) {
            return this.runtime.registerScheduledTask(options);
        },

        setSchedulerPaused(paused, reason = 'manual') {
            return this.runtime?.setSchedulerPaused(paused, reason) ?? false;
        },

        setSchedulerTimeScale(value) {
            return this.runtime?.setSchedulerTimeScale(value) ?? false;
        },

        markComponentDirty(componentId, reason = 'api') {
            return this.runtime?.scheduler?.markDirty?.(componentId, reason) || 0;
        },

        wakeComponent(componentId, reason = 'api') {
            return this.runtime?.scheduler?.wake?.(componentId, reason) || 0;
        },

        sleepComponent(componentId, reason = 'api') {
            return this.runtime?.scheduler?.sleep?.(componentId, reason) || 0;
        },

        runScheduledFrame(deltaTime, render = null) {
            return this.runtime?.runScheduledFrame(deltaTime, render) === true;
        },

        runScheduledRenderFrame(render = null) {
            return this.runtime?.runScheduledRenderFrame(render) === true;
        },

        attachObject(object) {
            return this.runtime.attachObject(object);
        },

        detachObject(objectId) {
            return this.runtime.detachObject(objectId);
        },

        reconcileObject(objectOrId) {
            return this.runtime.reconcileObject(objectOrId);
        },

        dispatchObjectEvent(objectId, eventName, payload = {}, options = {}) {
            return this.runtime.dispatchObjectEvent(objectId, eventName, payload, options);
        },

        invokeComponentAction(componentId, actionName, args = {}) {
            return this.runtime.invokeComponentAction(componentId, actionName, args);
        },

        invokeEditorComponentAction(componentId, actionName, args = {}, ticket = null) {
            return this.runtime?.invokeEditorComponentAction(
                componentId,
                actionName,
                args,
                ticket
            ) ?? false;
        },

        getInteraction(objectId) {
            const object = this.grid.modules.get('core.entities')?.api?.get?.(objectId);
            const currentUserId = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey || null;
            return resolveObjectInteraction(object?.data?.components, this.registry, {
                ownerId: object?.data?.owner || null,
                currentUserId
            });
        },

        getResizePolicy(objectId, componentId = null) {
            const object = this.grid.modules.get('core.entities')?.api?.get?.(objectId);
            return resolveObjectResizePolicy(object?.data?.components, this.registry, componentId);
        },

        collectAssetReferences(options = {}) {
            return this.runtime.collectAssetReferences(options);
        },

        cloneComponents(components) {
            return cloneComponentInstances(components, undefined, this.registry);
        },

        /**
         * Validate and prepare component edits for a detached authored graph
         * such as an Inventory item or Prefab. The returned list is isolated;
         * no runtime target is resolved, reconciled, or committed here.
         */
        async prepareDetachedComponents(currentComponents, operations, options = {}) {
            const targetKind = options.targetKind === 'space' ? 'space' : 'object';
            const current = cloneJSON(currentComponents, null);
            if (!Array.isArray(current)) {
                throw new Error('Detached components must be an array');
            }
            const prepared = await this._prepareTransactionOperations({
                operations,
                resolved: {
                    target: { kind: targetKind, id: 'detached' },
                    components: current
                },
                targetKind,
                signal: options.signal,
                idFactory: options.idFactory || createStableId
            });
            return applyComponentOperations(current, prepared, {
                registry: this.registry,
                targetKind,
                idFactory: options.idFactory || createStableId
            });
        }
    }
};
