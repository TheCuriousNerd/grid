// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { getModelAssetHumanoidBones } from './ModelAssetLoader.js';
import { modelNodePath } from './ModelGraph.js';

// Lives on the entity under a nonserialized symbol, so source hot reloads can
// resolve existing models without retaining a dead module or parsed rig.
export const BONE_POSE_DEFERRED = Symbol.for('grid.bonePose.deferredRuntime');
export const isModelPoseManaged = model => !!model?.[BONE_POSE_DEFERRED];
export const BONE_POSE_BASE = Symbol.for('grid.bonePose.base');
export const BONE_IK_FRAME = Symbol.for('grid.bonePose.ikFrame');

const SOURCE = Symbol.for('grid.entity.modelAttachmentSource');
const SOURCES = Symbol.for('grid.entity.modelAttachmentSources');
export const MODEL_ATTACHMENT_TARGET_LIMIT = 512;

function selectSource(object, sources) {
    let current = null;
    for (const source of sources) {
        if (!current || source.priority >= current.priority) current = source;
    }
    if (current) Object.defineProperty(object, SOURCE, { configurable: true, writable: true, value: current });
    else { delete object[SOURCE]; delete object[SOURCES]; }
}

export function registerModelAttachmentSource(object, owner, model, { priority = 0 } = {}) {
    if (!object || !owner || !model?.isObject3D) return () => false;
    const targets = new Map();
    const humanoid = getModelAssetHumanoidBones(model);
    const humanNodes = new Set();
    for (const { name, node } of humanoid.slice(0, MODEL_ATTACHMENT_TARGET_LIMIT)) {
        humanNodes.add(node);
        targets.set(`humanoid:${name}`, { value: `humanoid:${name}`, label: name, kind: 'humanoid', node });
    }
    // Extra skin bones (including hair/accessories) use node paths, because
    // ordinary glTF rigs can contain several bones with the same name.
    const nodeOrder = new WeakMap();
    let order = 0;
    model.traverse(node => {
        nodeOrder.set(node, order++);
        if (!node.isBone || humanNodes.has(node) || targets.size >= MODEL_ATTACHMENT_TARGET_LIMIT) return;
        const path = modelNodePath(node, model);
        if (path === null || path.length > 512) return;
        targets.set(`node:${path}`, { value: `node:${path}`, label: node.name || path, kind: 'bone', node });
    });
    const keysByNode = new Map([...targets.values()].map(target => [target.node, target.value]));
    for (const target of targets.values()) {
        target.parentValue = '';
        target.depth = 0;
        target.order = nodeOrder.get(target.node);
        for (let node = target.node.parent; node && node !== model.parent; node = node.parent) {
            target.depth++;
            if (!target.parentValue && keysByNode.has(node)) target.parentValue = keysByNode.get(node);
        }
    }
    const record = { model, targets, priority };
    const sources = object[SOURCES] || new Set();
    Object.defineProperty(object, SOURCES, { configurable: true, writable: true, value: sources });
    sources.add(record);
    selectSource(object, sources);
    return () => {
        const wasCurrent = object[SOURCE] === record;
        if (!sources.delete(record)) return false;
        selectSource(object, sources);
        return wasCurrent;
    };
}

export function modelAttachmentSourceToken(object) {
    return object?.[SOURCE] || null;
}

export function getModelAttachmentTarget(object, key) {
    return object?.[SOURCE]?.targets?.get(String(key)) || null;
}

export function listModelAttachmentTargets(object) {
    return [...(object?.[SOURCE]?.targets?.values() || [])]
        .map(({ value, label, kind, parentValue, depth, order }) => ({ value, label, kind, parentValue, depth, order }));
}

export function modelAttachmentTargetMatrix(object, key, out = new THREE.Matrix4(), options = {}) {
    const source = object?.[SOURCE];
    const target = source?.targets?.get(String(key));
    if (!target) return { matrix: null, error: source ? `Bone '${key}' is unavailable in this model` : 'Waiting for the parent model', waiting: !source };
    if (!object.mesh?.matrixWorld) return { matrix: null, error: 'The parent has no visual root' };
    target.node.updateWorldMatrix(true, false);
    object.mesh.updateWorldMatrix(true, false);
    if (Math.abs(object.mesh.matrixWorld.determinant()) < 1e-12) {
        return { matrix: null, error: 'The parent transform has zero scale' };
    }
    // Model-space IK targets follow the placed model, independently of FK or
    // animation inside its skeleton. Keep bone/source validation above.
    if (options.modelSpace) {
        out.identity();
    } else if (options.ikTarget && target.node[BONE_IK_FRAME]) {
        out.copy(target.node[BONE_IK_FRAME]);
    } else {
        out.copy(object.mesh.matrixWorld).invert();
        const base = options.base && target.node[BONE_POSE_BASE];
        if (base && target.node.parent) {
            target.node.parent.updateWorldMatrix(true, false);
            out.multiply(target.node.parent.matrixWorld).multiply(base.matrix);
        } else out.multiply(target.node.matrixWorld);
    }
    return { matrix: out, error: null };
}
