// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import aiDev, { normalizeAgentName, projectTranscriptEvents } from '../index.js';
import { AgentHost } from '../server/index.js';
import { CodexAppServerAdapter } from '../server/CodexAppServerAdapter.js';

async function harness(t) {
    const dir = await fs.mkdtemp('/tmp/grid-subagents-test-');
    const host = new AgentHost({ dataDir: dir });
    const calls = [];
    host.adapter = {
        interruptTurn: async (...args) => calls.push(['interrupt', ...args]),
        deleteThread: async id => calls.push(['delete', id]), respond: (...args) => calls.push(['response', ...args])
    };
    host._getAdapter = async () => host.adapter;
    host._scheduleThreadStatePersist = () => {};
    const session = { id: 'owner', ownerPublicKey: '04' + 'a'.repeat(128), threads: new Set(), sockets: new Set(), limits: { maxSpaceActionsPerTurn: 1 } };
    const ws = { aiSession: session, readyState: 1, sent: [], send(raw) { this.sent.push(JSON.parse(raw)); } };
    session.sockets.add(ws);
    host.sessions.set(session.id, session);
    const root = { id: 'root', sessionId: session.id, mode: 'module', model: 'model', activeTurnId: 'parent-turn', events: [], eventBytes: 0, completedTurnIds: new Set(), controllerSocket: ws, spaceToolCallsByTurn: new Map() };
    host.threads.set(root.id, root); session.threads.add(root.id);
    t.after(async () => { clearInterval(host.sweepTimer); clearTimeout(host.threadStatePersistTimer); for (const request of host.pendingSpaceTools.values()) clearTimeout(request.timer); await fs.rm(dir, {recursive:true,force:true}); });
    return {host, root, session, ws, calls, dir};
}
const activity = (id, kind = 'started', parent = 'root') => ({ method: 'item/completed', params: {threadId:parent, item:{id:`${id}-${kind}`,type:'subAgentActivity',agentThreadId:id,agentPath:`/root/${id}`,kind}} });

test('native children are scoped to known parents and route progress to the owning session', async t => {
    const {host,session,ws,root} = await harness(t);
    host._onAdapterNotification(activity('unknown', 'started', 'foreign'));
    assert.equal(host.threads.has('unknown'),false);
    host._onAdapterNotification(activity('child'));
    host._onAdapterNotification(activity('nested', 'started', 'child'));
    assert.equal(host.threads.get('nested').rootThreadId,root.id);
    host._onAdapterNotification({method:'item/agentMessage/delta',params:{threadId:'child',turnId:'c1',itemId:'m',delta:'Progress'}});
    assert.ok(ws.sent.some(msg => msg.type === 'thread/event' && msg.payload.threadId === 'child' && msg.payload.delta === 'Progress'));
    assert.throws(()=>host._ownedThread({id:'other'},'child'),/not found/);
    assert.equal(host._trackSubagent({...root,id:'foreign',sessionId:'other'}, {id:'child'}),null);
    host._persistThreadStateNow();
    const restored = new AgentHost({dataDir:host.dataDir});
    t.after(()=>clearInterval(restored.sweepTimer));
    const saved = restored.persistedProfiles.get(session.ownerPublicKey).threads;
    assert.equal(saved.find(thread=>thread.id==='nested').parentThreadId,'child');
    assert.equal(saved.find(thread=>thread.id==='nested').rootThreadId,'root');
});

test('legacy collaboration events register children and stopping/deleting a parent includes descendants', async t => {
    const {host,root,session,calls} = await harness(t);
    host._onAdapterNotification({method:'item/completed',params:{threadId:'root',item:{type:'collabAgentToolCall',tool:'spawnAgent',id:'spawn',receiverThreadIds:['child'],agentsStates:{child:{status:'running'}},prompt:'Check a component'}}});
    const child = host.threads.get('child'); child.activeTurnId='child-turn';
    assert.equal(child.agentTask,'Check a component');
    await host._interruptTurn(session,{threadId:root.id});
    assert.deepEqual(calls.filter(call=>call[0]==='interrupt').map(call=>call[1]),['child','root']);
    await host._closeThread(session,{threadId:root.id});
    assert.deepEqual(calls.filter(call=>call[0]==='delete').map(call=>call[1]),['child','root']);
    assert.equal(session.threads.size,0);
});

test('children share their parent world-action budget and current delegation revocation', async t => {
    const {host,root,calls} = await harness(t);
    host._onAdapterNotification(activity('child'));
    const request = id => ({id, method:'item/tool/call',params:{threadId:'child',turnId:'child-turn',tool:'grid_spawn_primitive',arguments:{primitive:'cube'}}});
    host._queueSpaceToolRequest(request('first'));
    host._queueSpaceToolRequest(request('second'));
    assert.equal(host.pendingSpaceTools.size,1);
    assert.match(JSON.stringify(calls.at(-1)),/stopped this turn after 1/);
    root.delegation={closed:true};
    host._queueSpaceToolRequest(request('revoked'));
    assert.match(JSON.stringify(calls.at(-1)),/owning DEV window/);
});

test('child subscription preserves inherited configuration and late completion replaces partial text', async () => {
    const adapter = new CodexAppServerAdapter();
    const requests=[];
    adapter.request=async (method,params)=>{requests.push({method,params});return method==='thread/resume'?{thread:{id:'child'}}:{data:[]};};
    await adapter.watchSubagent('child');
    assert.deepEqual(requests[0],{method:'thread/resume',params:{threadId:'child',excludeTurns:true}});
    assert.equal(requests[1].params.limit,5);
    const items=projectTranscriptEvents([
        {kind:'assistant-delta',threadId:'child',turnId:'turn',itemId:'m',delta:'Part'},
        {kind:'item-completed',threadId:'child',turnId:'turn',item:{id:'m',type:'agentMessage',text:'Complete result'}}
    ]);
    assert.equal(items.length,1); assert.equal(items[0].text,'Complete result');
});

test('sub-agent view appears per parent, preserves child selection, and leaves ordinary threads in Chat', () => {
    const node=()=>({style:{},setAttribute(){}});
    const a={threadId:'a'},b={threadId:'b'},child={threadId:'c',parentThreadId:'a',rootThreadId:'a',agentStatus:'running'};
    const instance=Object.assign({},aiDev,{threads:new Map([['a',a],['b',b],['c',child]]),currentThreadId:'a',_renderSubagents(){}});
    const view={conversation:node(),workspace:node(),chatTab:node(),workspaceTab:node(),subagentsTab:node(),composer:node(),subagentBar:node(),selectedSubagents:new Map([['a','c']])};
    instance._setViewTab(view,'subagents');
    assert.equal(view.subagentsTab.hidden,false);assert.equal(instance._displayThreadId(view),'c');assert.equal(view.composer.style.display,'none');
    instance.currentThreadId='b';instance._setViewTab(view,view.activeTab);
    assert.equal(view.subagentsTab.hidden,true);assert.equal(view.activeTab,'chat');assert.equal(instance._displayThreadId(view),'b');
    instance.currentThreadId='a';instance._setViewTab(view,'subagents');assert.equal(instance._displayThreadId(view),'c');
});

test('bot naming has a bounded default and updates only AI Dev window titles', () => {
    assert.equal(normalizeAgentName('  Aster\n '),'Aster'); assert.equal(normalizeAgentName('x'.repeat(70)).length,48);
    const own={kind:'ai-dev-agent',title:'Old',setTitle(value){this.title=value;}};
    const other={kind:'other',title:'Other',setTitle(){throw new Error('unrelated window');}};
    const instance=Object.assign({},aiDev,{views:new Set(),grid:{modules:{get:()=>({windowManager:{windows:new Set([own,other])}})}}});
    assert.equal(instance._agentDisplayName(),'AI Dev');
    instance.agentName='Aster';instance._syncAgentName();
    assert.equal(own.title,'Aster');assert.equal(other.title,'Other');
});

test('a transient parent restore failure retains its saved children for retry', async t => {
    const {host,root,session} = await harness(t);
    host._onAdapterNotification(activity('child'));
    host._persistThreadStateNow();
    host.threads.clear(); session.threads.clear();
    host.adapter.resumeThread = async () => { throw new Error('temporarily unavailable'); };
    await host._restoreSessionThreads(session);
    assert.deepEqual(session.deferredThreads.map(thread=>thread.id).sort(),['child',root.id]);
    assert.equal(session.threads.size,0);
});

test('stopping a parent cancels child approval requests as well as child turns', async t => {
    const {host,root,session,calls} = await harness(t);
    host._onAdapterNotification(activity('child'));
    host.threads.get('child').activeTurnId='child-turn';
    host._onAdapterRequest({id:'approval',method:'item/commandExecution/requestApproval',params:{threadId:'child',turnId:'child-turn',command:['node','--check','module.js']}});
    assert.equal(host.pendingApprovals.size,1);
    await host._interruptTurn(session,{threadId:root.id});
    assert.equal(host.pendingApprovals.size,0);
    assert.ok(calls.some(call=>call[0]==='response'&&call[1]==='approval'));
});

for (const failure of ['no rollout found for thread id', 'provider offline']) {
    test(`archived descendants stay local while an active root initializes the adapter: ${failure}`, async t => {
        const { host, root, session } = await harness(t);
        root.activeTurnId = null;
        host._onAdapterNotification(activity('child'));
        host._onAdapterNotification(activity('nested', 'started', 'child'));
        for (const id of ['child', 'nested']) host._appendEvent(host.threads.get(id), {
            kind: 'assistant-delta', turnId: 'saved-turn', itemId: 'saved-reply', delta: `Saved ${id}`
        });
        host.conversations.archive(session, root.id, true);
        const active = { ...root, id: 'active', archived: false, events: [], chatHistory: undefined };
        host.threads.set(active.id, active); session.threads.add(active.id);
        host._trackSubagent(active, { id: 'active-child' });
        host._persistThreadStateNow();
        const before = new Map(['child', 'nested'].map(id => [id, structuredClone(host.threads.get(id).chatHistory)]));
        host.threads.clear(); session.threads.clear();
        const resumed = [], watched = [];
        host.adapter.resumeThread = async ({ threadId }) => { resumed.push(threadId); return { threadId }; };
        host.adapter.watchSubagent = async id => {
            watched.push(id);
            if (id !== 'active-child') throw Error(failure);
            return { thread: { status: { type: 'idle' } }, turns: [] };
        };
        await host._restoreSessionThreads(session);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(resumed, ['active']);
        assert.deepEqual(watched, ['active-child']);
        for (const id of ['child', 'nested']) assert.deepEqual(host.threads.get(id).chatHistory, before.get(id));
        host._persistThreadStateNow();
        const disk = JSON.parse(await fs.readFile(host.threadStateFile, 'utf8'));
        for (const id of ['child', 'nested']) assert.deepEqual(disk.profiles[0].threads.find(t => t.id === id).chatHistory, before.get(id));
        host.conversations.archive(session, root.id, false);
        await host._watchSubagent(host.threads.get('child'));
        assert.deepEqual(watched, ['active-child'], 'restore alone must not restart provider watches');
        host.threads.get(root.id).providerResumePending = false;
        host.adapter.watchSubagent = async id => { watched.push(id); return { thread: {}, turns: [] }; };
        await host._watchSubagent(host.threads.get('child'));
        assert.deepEqual(watched, ['active-child', 'child'], 'watching is allowed once explicit-send recovery completes');
    });
}

for (const fails of [false, true]) test(`archiving during a provider watch ignores its late result (fails=${fails})`, async t => {
    const { host, root, session } = await harness(t);
    root.activeTurnId = null;
    const child = host._trackSubagent(root, { id: 'child' });
    const history = structuredClone(child.chatHistory);
    let finish;
    host.adapter.watchSubagent = () => new Promise((resolve, reject) => {
        finish = () => fails ? reject(Error('provider offline')) : resolve({ thread: { status: { type: 'idle' } },
            turns: [{ id: 'late', items: [{ id: 'reply', type: 'agentMessage', text: 'Late update' }] }] });
    });
    const pending = host._watchSubagent(child);
    host.conversations.archive(session, root.id, true);
    finish(); await pending;
    assert.deepEqual(child.chatHistory, history);
    assert.equal(child.agentStatus, 'pendingInit');
    assert.equal(child.watching, false);
});
