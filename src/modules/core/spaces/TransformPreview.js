// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    getEntityPersistenceTransform, setEntityPersistenceTransform, clearEntityPersistenceTransform
} from '../entities/Entity.js';

export const TRANSFORM_PREVIEW_TTL = 2000;
const MAX_TARGETS = 128;
const copyPose = pose => Object.fromEntries(['position','rotation','scale'].map(key => [key,
    Object.fromEntries(['x','y','z'].map(axis => [axis, pose[key][axis]]))]));

export function normalizeTransformPreview(data) {
    if (!data || typeof data.gestureId !== 'string' || !/^[\w-]{1,128}$/.test(data.gestureId)
        || !Number.isSafeInteger(data.sequence) || data.sequence < 1
        || typeof data.ended !== 'boolean' || !Array.isArray(data.transforms)
        || !data.transforms.length || data.transforms.length > MAX_TARGETS) return null;
    const ids = new Set(), transforms = [];
    for (const record of data.transforms) {
        if (typeof record?.entityId !== 'string' || !record.entityId || record.entityId.length > 4096 || ids.has(record.entityId)) return null;
        ids.add(record.entityId);
        if (!data.ended) {
            for (const key of ['position','rotation','scale']) for (const axis of ['x','y','z']) {
                const value = record[key]?.[axis];
                if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 100000
                    || key === 'scale' && Math.abs(value) < 0.000001) return null;
            }
        }
        transforms.push(data.ended ? {entityId:record.entityId} : {entityId:record.entityId,...copyPose(record)});
    }
    return {gestureId:data.gestureId, sequence:data.sequence, ended:data.ended, transforms};
}

// Display-only poses share the normal layer transport and permission boundary.
// The persistence override keeps autosaves/snapshots on the authored pose until
// the ordinary final transform commit reconciles it. No preview enters undo.
export class TransformPreview {
    constructor(manager) {
        this.manager = manager;
        this.local = new Set();
        this.remote = new Map();
        this.sequences = new Map();
        this.timer = null;
    }

    begin(ids) {
        if (this.local.size >= 64) return null;
        const manager = this.manager, api = manager.grid.modules.get('core.entities')?.api;
        const token = {gestureId:crypto.randomUUID(), sequence:0, lastSent:0, lastPose:null,
            layerId:manager.activeLayer, context:{...manager.context}, entities:new Map(), originals:new Map()};
        for (const id of [...new Set(ids)].slice(0,MAX_TARGETS)) {
            const entity = api?.get?.(id);
            if (!entity || !manager.layerEntities.get(token.layerId)?.has(id)) continue;
            const permission = manager.grid.modules.get('core.permissions')?.api;
            if (permission?.can?.('entity:modify',{layerId:token.layerId,targetOwnerId:entity.data.owner,targetAccess:entity.data.mutationAccess}) !== true) continue;
            this.clear(id);
            setEntityPersistenceTransform(entity, token, copyPose(entity._parentAttachmentTransformEdit?.authored || getEntityPersistenceTransform(entity)));
            entity._localTransformPreviewOwners ??= new Set();
            entity._localTransformPreviewOwners.add(token);
            token.entities.set(id,entity);
            token.originals.set(id,copyPose(entity));
        }
        if (!token.entities.size) return null;
        token.reconcilePersistenceTransform = () => {this.releaseLocal(token);return true;};
        this.local.add(token);
        return token;
    }

    releaseLocal(token) {
        for (const entity of token.entities.values()) {
            clearEntityPersistenceTransform(entity, token);
            entity._localTransformPreviewOwners?.delete(token);
        }
    }

    send(token, ended = false) {
        if (!token || !this.local.has(token)) return;
        if (!ended && Date.now()-token.lastSent < 50) return;
        const manager = this.manager, permissions = manager.grid.modules.get('core.permissions')?.api;
        const transforms = [];
        for (const [entityId,entity] of token.entities) {
            if (ended) transforms.push({entityId});
            else if (manager.grid.modules.get('core.entities')?.api?.get?.(entityId) === entity
                && manager.layerEntities.get(token.layerId)?.has(entityId)
                && permissions?.can?.('entity:modify',{layerId:token.layerId,targetOwnerId:entity.data.owner,targetAccess:entity.data.mutationAccess}) === true) {
                transforms.push({entityId,...copyPose(entity)});
            }
        }
        if (ended) {this.releaseLocal(token);this.local.delete(token);}
        if (!transforms.length || ended && !token.sequence) return;
        const now = Date.now(), pose = JSON.stringify(transforms);
        if (!ended && (now-token.lastSent < 50 || pose === token.lastPose && now-token.lastSent < 500)) return;
        token.lastSent=now;token.lastPose=pose;
        const preview = normalizeTransformPreview({gestureId:token.gestureId,sequence:++token.sequence,ended,transforms});
        if (!preview) return;
        if (token.context.type === 'visiting') manager._sendEntityRequest('preview',{preview},token.context);
        else manager._broadcastEntityDelta('preview',{preview},token.context.type === 'plaza'
            ? {context:'plaza'} : {context:'layer',ownerPublicKey:manager.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey,layerId:token.layerId});
    }

    updateOutgoing() {
        for (const token of this.local) this.send(token);
    }

    receive(data, layerId) {
        const preview = normalizeTransformPreview(data);
        if (!preview) return false;
        const key = `${layerId}:${preview.gestureId}`, prior = this.sequences.get(key);
        if (prior && preview.sequence <= prior.sequence) return false;
        this.sequences.set(key,{sequence:preview.sequence,until:Date.now()+10000});
        if (this.sequences.size > 1024) this.sequences.delete(this.sequences.keys().next().value);
        const api = this.manager.grid.modules.get('core.entities')?.api;
        for (const pose of preview.transforms) {
            const entity = api?.get?.(pose.entityId);
            if (!entity || !this.manager.layerEntities.get(layerId)?.has(entity.id)) continue;
            if (preview.ended) {
                if (this.remote.get(entity.id)?.gestureId === preview.gestureId) this.clear(entity.id);
                continue;
            }
            if (entity._localTransformPreviewOwners?.size) continue;
            let record = this.remote.get(entity.id);
            if (record && record.gestureId !== preview.gestureId) {this.clear(entity.id);record=null;}
            if (!record) {
                if (this.remote.size >= 512) this.clear(this.remote.keys().next().value);
                record={entity,gestureId:preview.gestureId,original:copyPose(entity),
                    attachment:entity._suspendParentAttachment,ambient:entity._suspendAmbientMotion};
                setEntityPersistenceTransform(entity,record,copyPose(getEntityPersistenceTransform(entity)));
                this.remote.set(entity.id,record);
            }
            record.until=Date.now()+TRANSFORM_PREVIEW_TTL;
            entity._suspendParentAttachment=true;entity._suspendAmbientMotion=true;
            for (const field of ['position','rotation','scale']) entity[field].set(pose[field].x,pose[field].y,pose[field].z);
            this.syncMesh(entity);
        }
        if (!this.timer) this.timer=setInterval(()=>this.expire(),100);
        return true;
    }

    syncMesh(entity) {
        if (!entity.mesh) return;
        entity.mesh.matrixAutoUpdate=true;
        entity.mesh.position.copy(entity.position);entity.mesh.rotation.copy(entity.rotation);entity.mesh.scale.copy(entity.scale);
        entity.mesh.updateMatrixWorld?.(true);
        entity.nameTag?.update?.(entity);
    }

    clear(id) {
        const record=this.remote.get(id);
        if (!record) return;
        this.remote.delete(id);
        if (this.manager.grid.modules.get('core.entities')?.api?.get?.(id) === record.entity) {
            const entity=record.entity;
            for (const field of ['position','rotation','scale']) entity[field].set(record.original[field].x,record.original[field].y,record.original[field].z);
            if (record.attachment === undefined) delete entity._suspendParentAttachment;else entity._suspendParentAttachment=record.attachment;
            if (record.ambient === undefined) delete entity._suspendAmbientMotion;else entity._suspendAmbientMotion=record.ambient;
            this.syncMesh(entity);
        }
        clearEntityPersistenceTransform(record.entity,record);
    }

    expire(now = Date.now()) {
        for (const [id,record] of this.remote) if (record.until <= now) this.clear(id);
        for (const [key,record] of this.sequences) if (record.until <= now) this.sequences.delete(key);
        if (!this.remote.size && !this.sequences.size) {clearInterval(this.timer);this.timer=null;}
    }

    destroy() {
        // A spaces reload can precede UI cancellation. Restore unfinished local
        // edits before releasing the snapshot pins or flushing autosaves.
        const api=this.manager.grid.modules.get('core.entities')?.api;
        for (const token of [...this.local]) {
            for (const [id,entity] of token.entities) {
                if (api?.get?.(id) !== entity) continue;
                const original=token.originals.get(id);
                for (const field of ['position','rotation','scale']) entity[field].set(original[field].x,original[field].y,original[field].z);
                this.syncMesh(entity);
            }
            this.send(token,true);
        }
        for (const id of [...this.remote.keys()]) this.clear(id);
        this.sequences.clear();clearInterval(this.timer);this.timer=null;
    }
}
