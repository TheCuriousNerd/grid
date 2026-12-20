// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import crypto from 'node:crypto';
import { createChatHistory } from '../index.js';

export const MESSAGE_VERSION_LIMIT = 32;
export const MESSAGE_VERSION_BYTES = 32 * 1024 * 1024;
const id = value => typeof value === 'string' && /^[\w-]{1,160}$/.test(value);
const sequence = value => Number.isSafeInteger(value) && value > 0;

// Only the active branch is streamed. Inactive histories stay server-side;
// summaries expose just the controls for the messages on the selected path.
export function normalizeMessageBranches(value) {
    if (!value || !id(value.activeId) || !Array.isArray(value.branches) || !Array.isArray(value.groups) ||
        value.branches.length > MESSAGE_VERSION_LIMIT || value.groups.length > MESSAGE_VERSION_LIMIT) return null;
    const groups = value.groups.filter(g => id(g?.id) && Array.isArray(g.variants) && g.variants.length <= MESSAGE_VERSION_LIMIT)
        .map(g => ({ id:g.id, variants:g.variants.filter(v => id(v?.id) && id(v.branchId)).map(v => ({id:v.id,branchId:v.branchId})) }));
    const branches = value.branches.filter(b => id(b?.id) && Array.isArray(b.path)).map(b => ({
        id:b.id, providerThreadId:id(b.providerThreadId) ? b.providerThreadId : null,
        editedFrom:id(b.editedFrom) ? b.editedFrom : null,
        editContextSequence:sequence(b.editContextSequence) ? b.editContextSequence : 0,
        path:b.path.filter(p => id(p?.groupId) && id(p.versionId) && (p.sequence === null || sequence(p.sequence)))
            .map(p => ({groupId:p.groupId,versionId:p.versionId,sequence:p.sequence})),
        history:b.id === value.activeId ? null : createChatHistory(b.history?.events || [],b.history?.truncated === true)
    }));
    if (!branches.some(b => b.id === value.activeId)) return null;
    return { activeId:value.activeId,groups,branches };
}

export function versionSummary(thread) {
    const state=thread.messageBranches;
    if (!state) return null;
    return { activeId:state.activeId,controls:(state.branches.find(b=>b.id===state.activeId)?.path || []).flatMap(p=>{
        const group=state.groups.find(g=>g.id===p.groupId),index=group?.variants.findIndex(v=>v.id===p.versionId) ?? -1;
        return index<0 ? [] : [{...p,index:index+1,total:group.variants.length,
            previousId:group.variants[index-1]?.id || null,nextId:group.variants[index+1]?.id || null}];
    }) };
}

export function savedVersions(thread) {
    const state=thread.messageBranches ? {
        activeId:thread.messageBranches.activeId,
        groups:thread.messageBranches.groups.map(g=>({...g,variants:g.variants.map(v=>({...v}))})),
        branches:thread.messageBranches.branches.map(b=>({...b,path:b.path.map(p=>({...p}))}))
    } : {activeId:crypto.randomUUID(),groups:[],branches:[]};
    let active=state.branches.find(b=>b.id===state.activeId);
    if(!active){active={id:state.activeId,path:[]};state.branches.push(active);}
    Object.assign(active,{history:thread.chatHistory || createChatHistory(thread.events || []),
        providerThreadId:thread.providerThreadId || thread.id,editedFrom:thread.editedFrom || null,
        editContextSequence:thread.editContextSequence || 0});
    for(const choice of active.path){
        const variant=state.groups.find(g=>g.id===choice.groupId)?.variants.find(v=>v.id===choice.versionId);
        if(variant)variant.branchId=active.id;
    }
    return state;
}

export function checkVersionCapacity(state) {
    if(state.branches.length>MESSAGE_VERSION_LIMIT || Buffer.byteLength(JSON.stringify(state),'utf8')>MESSAGE_VERSION_BYTES) {
        throw new Error('This chat has reached its saved-version limit (32 versions or 32 MiB). Export it or start another chat before editing again.');
    }
}

export function forkMessageVersion(thread, selectedSequence) {
    const state=savedVersions(thread),active=state.branches.find(b=>b.id===state.activeId);
    let choice=active.path.find(p=>p.sequence===selectedSequence);
    let group=choice && state.groups.find(g=>g.id===choice.groupId);
    if(!group){
        group={id:crypto.randomUUID(),variants:[{id:crypto.randomUUID(),branchId:active.id}]};state.groups.push(group);
        // An edit earlier than an existing fork belongs to every path that
        // shares that exact original message, including its later variants.
        for(const branch of state.branches){
            if(branch.history?.events.some(e=>e.kind==='user-message'&&e.sequence===selectedSequence)){
                branch.path.push({groupId:group.id,versionId:group.variants[0].id,sequence:selectedSequence});
                branch.path.sort((a,b)=>(a.sequence??Infinity)-(b.sequence??Infinity));
            }
        }
    }
    const branchId=crypto.randomUUID(),versionId=crypto.randomUUID();
    group.variants.push({id:versionId,branchId});
    state.branches.push({id:branchId,path:[...active.path.filter(p=>p.sequence!==null&&p.sequence<selectedSequence),
        {groupId:group.id,versionId,sequence:null}],history:null});
    state.activeId=branchId;
    for(const p of state.branches.at(-1).path){
        state.groups.find(g=>g.id===p.groupId).variants.find(v=>v.id===p.versionId).branchId=branchId;
    }
    checkVersionCapacity(state);
    return state;
}
