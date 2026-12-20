// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { conversationText } from '../server/Conversations.js';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentHost, normalizeNotification } from '../server/index.js';
import { GRID_TOOLSET_VERSION, CodexAppServerAdapter, GRID_SPACE_DYNAMIC_TOOLS } from '../server/CodexAppServerAdapter.js';
import aiDev, { createChatHistory, projectTranscriptEvents, inputLimitMessage, MAX_PROMPT_CHARACTERS } from '../index.js';

async function fixture(t) {
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'grid-conversations-'));
    const host=new AgentHost({dataDir:dir,enabled:true,adapterName:'mock'});
    const socket={readyState:1,send(){},close(){this.readyState=3;}};
    const session={id:'s',ownerPublicKey:'04'+'a'.repeat(128),workspaceKey:'a'.repeat(40),profileId:'profile',
        threads:new Set(),sockets:new Set([socket]),attachments:new Map()};socket.aiSession=session;host.sessions.set(session.id,session);
    const make=(id,extra={})=>{
        const events=[{kind:'user-message',text:`Build ${id}`,threadId:id,sequence:1},
            {kind:'assistant-delta',delta:`Completed ${id}`,threadId:id,turnId:'old-turn',itemId:'reply',sequence:2}];
        const thread={id,sessionId:'s',cwd:dir,mode:'module',model:'mock-codex',effort:'high',serviceTier:'priority',
            toolsetVersion:1,createdAt:1,activeTurnId:null,turnStarting:false,controllerSocket:socket,
            events,chatHistory:createChatHistory(events),eventBytes:100,spaceToolCallsByTurn:new Map(),completedTurnIds:new Set(),...extra};
        host.threads.set(id,thread);session.threads.add(id);return thread;
    };
    t.after(async()=>{await host.close();await fs.rm(dir,{recursive:true,force:true});});
    return {host,dir,session,socket,make};
}

test('archive/restore preserve transcript and survive host restart with the profile opt-in', async t=>{
    const f=await fixture(t),source=f.make('old');
    const history=structuredClone(source.chatHistory.events);
    f.host.conversations.setAccess(f.session,true);
    f.host.conversations.archive(f.session,'old',true);
    assert.deepEqual(source.chatHistory.events,history);
    const restored=new AgentHost({dataDir:f.dir,enabled:true,adapterName:'mock'});
    t.after(()=>restored.close());
    const session={...f.session,id:'restored',threads:new Set()};restored.sessions.set(session.id,session);
    await restored._restoreSessionThreads(session,f.socket);
    assert.equal(session.chatAccess,true);assert.equal(restored.threads.get('old').archived,true);
    assert.deepEqual(restored.threads.get('old').chatHistory.events,history);
    f.host.conversations.archive(f.session,'old',false);assert.equal(source.archived,false);
});

test('chat-access preference survives with no saved conversations and rolls back failed writes',async t=>{
    const f=await fixture(t);f.host.conversations.setAccess(f.session,true);
    const restored=new AgentHost({dataDir:f.dir,enabled:true});t.after(()=>restored.close());
    assert.equal(restored.persistedProfiles.get(f.session.ownerPublicKey).chatAccess,true);
    const persist=f.host._persistThreadStateNow;
    f.host._persistThreadStateNow=()=>{throw new Error('disk full');};
    assert.throws(()=>f.host.conversations.setAccess(f.session,false),/disk full/);assert.equal(f.session.chatAccess,true);
    f.host._persistThreadStateNow=persist;
});

test('agent search/read/archive require opt-in, reject foreign profiles and delegated roots',async t=>{
    const f=await fixture(t),caller=f.make('caller'),old=f.make('old');
    old.archived=true;
    f.make('foreign',{sessionId:'other'});
    const tool=args=>f.host.conversations.tool(f.session,caller,args);
    assert.throws(()=>tool({action:'search',query:'Completed'}),/Enable agent access/);
    assert.throws(()=>tool({action:'read',threadId:'old'}),/Enable agent access/);
    f.host.conversations.setAccess(f.session,true);
    const found=tool({action:'search',query:'Completed old',archived:true});
    assert.equal(found.conversations.length,1);assert.equal(found.conversations[0].threadId,'old');
    assert.equal(tool({action:'read',threadId:'old'}).text,'User: Build old\n\nAssistant: Completed old');
    assert.throws(()=>tool({action:'read',threadId:'foreign'}),/not found/);
    caller.delegated=true;assert.throws(()=>tool({action:'list'}),/delegated/);caller.delegated=false;
    old.activeTurnId='busy';assert.throws(()=>tool({action:'restore',threadId:'old'}),/Stop the conversation/);old.activeTurnId=null;
    assert.equal(tool({action:'restore',threadId:'old'}).archived,false);
    assert.equal(tool({action:'archive',threadId:'old'}).archived,true);
    f.host.conversations.setAccess(f.session,false);assert.throws(()=>tool({action:'list'}),/Enable agent access/);
});

test('native children and grandchildren cannot access personal chats or inherit continuation reads',async t=>{
    const f=await fixture(t),root=f.make('root',{continuationOf:'predecessor'}),old=f.make('predecessor',{archived:true});
    const unrelated=f.make('unrelated'),child=f.host._trackSubagent(root,{id:'child'}),grandchild=f.host._trackSubagent(child,{id:'grandchild'});
    const original=structuredClone(old.chatHistory.events);
    f.host.adapter={logicalThreadId:id=>id==='provider-predecessor'?'predecessor':id};
    for(const caller of [child,grandchild]){
        assert.ok(caller.parentThreadId);assert.equal(caller.delegated,undefined);assert.equal(caller.delegation,undefined);
        f.session.chatAccess=true;
        for(const args of [{action:'list'},{action:'search',query:'Completed'},
            {action:'read',threadId:old.id},{action:'read',threadId:'provider-predecessor'},
            {action:'archive',threadId:unrelated.id},{action:'restore',threadId:old.id}]){
            assert.throws(()=>f.host.conversations.tool(f.session,caller,args),/subagents/);
        }
        f.session.chatAccess=false;
        for(const target of [root.id,old.id,unrelated.id,'provider-predecessor']){
            assert.throws(()=>f.host.conversations.tool(f.session,caller,{action:'read',threadId:target}),/subagents/);
        }
    }
    assert.equal(old.archived,true);assert.equal(unrelated.archived,undefined);assert.deepEqual(old.chatHistory.events,original);
    assert.match(f.host.conversations.tool(f.session,root,{action:'read',threadId:root.id}).text,/Completed root/);
    assert.match(f.host.conversations.tool(f.session,root,{action:'read',threadId:'provider-predecessor'}).text,/Completed predecessor/);
    f.session.chatAccess=true;
    assert.match(f.host.conversations.tool(f.session,root,{action:'read',threadId:unrelated.id}).text,/Completed unrelated/);
});

test('routed conversation requests reject native descendants before returning private data or changing archives',async t=>{
    const f=await fixture(t),root=f.make('root',{continuationOf:'predecessor'}),old=f.make('predecessor',{archived:true}),unrelated=f.make('unrelated');
    const child=f.host._trackSubagent(root,{id:'child'}),grandchild=f.host._trackSubagent(child,{id:'grandchild'}),responses=[];
    f.host.adapter={respond:(id,value)=>responses.push({id,value}),logicalThreadId:id=>id==='provider-predecessor'?old.id:id};
    let requestId=0;
    for(const caller of [child,grandchild])for(const chatAccess of [true,false]){
        f.session.chatAccess=chatAccess;
        for(const args of [{action:'list'},{action:'search',query:'Completed'},
            {action:'read',threadId:root.id},{action:'read',threadId:'provider-predecessor'},
            {action:'archive',threadId:unrelated.id},{action:'restore',threadId:old.id}]){
            for(const names of [{tool:'grid_conversations'},{namespace:'grid',tool:'conversations'}]){
                f.host._queueSpaceToolRequest({id:++requestId,method:'item/tool/call',params:{threadId:caller.id,turnId:'turn',...names,arguments:args}});
                const result=responses.at(-1);assert.equal(result.id,requestId);assert.equal(result.value.success,false);
                assert.match(JSON.stringify(result.value),/subagents/);assert.doesNotMatch(JSON.stringify(result.value),/Completed|Build predecessor/);
            }
        }
    }
    assert.equal(old.archived,true);assert.equal(unrelated.archived,undefined);assert.equal(f.host.pendingSpaceTools.size,0);
});

test('archive refuses active descendants and queued input; archived roots free an active-chat slot',async t=>{
    const f=await fixture(t);for(let i=0;i<6;i++)f.make('root'+i);
    const child=f.make('child',{parentThreadId:'root0',rootThreadId:'root0',activeTurnId:'running'});
    assert.throws(()=>f.host.conversations.archive(f.session,'root0',true),/Stop/);
    child.activeTurnId=null;f.host.threads.get('root0').followupQueue=[{}];
    assert.throws(()=>f.host.conversations.archive(f.session,'root0',true),/Stop/);
    f.host.threads.get('root0').followupQueue=[];f.host.conversations.archive(f.session,'root0',true);
    const result=await f.host._startThread(f.session,{mode:'module'},f.socket);assert.ok(result.threadId);
    assert.throws(()=>f.host.conversations.archive(f.session,'root0',false),/at most 6/);
});

test('archive rollback and source ownership checks leave no unintended mutation',async t=>{
    const f=await fixture(t),source=f.make('old');
    const persist=f.host._persistThreadStateNow;f.host._persistThreadStateNow=()=>{throw new Error('disk full');};
    assert.throws(()=>f.host.conversations.archive(f.session,'old',true),/disk full/);assert.equal(source.archived,false);
    f.host._persistThreadStateNow=persist;
    assert.throws(()=>f.host.conversations.archive({...f.session,id:'other'},'old',true),/not found/);
});

test('tool upgrade creates a current continuation, copies saved history, and archives the intact source',async t=>{
    const f=await fixture(t),source=f.make('old');const original=structuredClone(source.chatHistory.events);
    const result=await f.host.conversations.upgrade(f.session,'old',f.socket);
    assert.notEqual(result.thread.threadId,'old');assert.equal(result.thread.toolsetVersion,GRID_TOOLSET_VERSION);
    const next=f.host.threads.get(result.thread.threadId);
    assert.equal(next.continuationOf,'old');assert.equal(source.continuedAs,next.id);assert.equal(source.archived,true);
    assert.deepEqual(source.chatHistory.events,original);assert.equal(next.chatHistory.events.length,original.length);
    assert.equal(next.model,source.model);assert.equal(next.effort,'high');assert.equal(next.serviceTier,'priority');
    assert.equal(next.cwd,source.cwd);assert.equal(next.activeTurnId,null);
    assert.match(f.host.conversations.tool(f.session,next,{action:'read',threadId:'old'}).text,/Completed old/);
    f.make('unrelated');assert.throws(()=>f.host.conversations.tool(f.session,next,{action:'read',threadId:'unrelated'}),/Enable agent access/);
    assert.equal((await f.host.conversations.upgrade(f.session,next.id,f.socket)).unchanged,true);
});

test('upgrading preserves all saved messages but passes only bounded recent context to the provider',async t=>{
    const f=await fixture(t),source=f.make('old');source.chatHistory=createChatHistory([{kind:'user-message',text:'x'.repeat(100000)}]);
    let args;f.host._getAdapter=async()=>({startThread:async a=>{args=a;return {threadId:'new'};},deleteThread:async()=>{}});
    await f.host.conversations.upgrade(f.session,'old',f.socket);
    assert.ok(args.conversationContext.length<26000);assert.match(args.conversationContext,/grid_conversations/);
    assert.equal(f.host.threads.get('new').chatHistory.events[0].text.length,100000);
    const adapter=new CodexAppServerAdapter();adapter.permissionProfileId='restricted';let request;
    adapter.request=async(method,params)=>{request={method,params};return {thread:{id:'provider'}};};
    await adapter.startThread({...args,conversationContext:'Recent saved context'});
    assert.equal(request.method,'thread/start');assert.equal(request.params.dynamicTools,GRID_SPACE_DYNAMIC_TOOLS);
    assert.match(request.params.developerInstructions,/Recent saved context/);assert.equal(request.params.permissions,'restricted');
});

test('failed or disconnected upgrades keep the source active and remove the new provider thread',async t=>{
    const f=await fixture(t),source=f.make('old');const deleted=[];
    f.host._getAdapter=async()=>({startThread:async()=>({threadId:'new'}),deleteThread:async id=>deleted.push(id)});
    const persist=f.host._persistThreadStateNow;f.host._persistThreadStateNow=()=>{throw new Error('disk full');};
    await assert.rejects(f.host.conversations.upgrade(f.session,'old',f.socket),/disk full/);
    f.host._persistThreadStateNow=persist;
    assert.equal(source.archived,false);assert.equal(f.host.threads.has('new'),false);assert.deepEqual(deleted,['new']);
    let finish;
    f.host._getAdapter=async()=>({startThread:()=>new Promise(resolve=>{finish=resolve;}),deleteThread:async id=>deleted.push(id)});
    const upgrading=f.host.conversations.upgrade(f.session,'old',f.socket);await new Promise(resolve=>setImmediate(resolve));
    assert.throws(()=>f.host.conversations.archive(f.session,'old',true),/Stop/);
    await assert.rejects(f.host.followups.send(f.session,{threadId:'old'},f.socket),/upgrade/);
    f.socket.readyState=3;finish({threadId:'new'});await assert.rejects(upgrading,/cancelled/);
    assert.equal(source.archived,false);assert.equal(source.maintenance,undefined);assert.equal(f.session.pendingThreadStarts,0);
});

test('history read/search are bounded and exclude tool output, raw paths and queued messages',async t=>{
    const f=await fixture(t),source=f.make('caller');f.session.chatAccess=true;
    source.chatHistory=createChatHistory([{kind:'user-message',text:'😀'.repeat(20000)},
        {kind:'command-output',delta:'PRIVATE_COMMAND_OUTPUT'}, {kind:'user-message',text:'NOT_SENT',delivery:'queued'}]);
    const first=f.host.conversations.tool(f.session,source,{action:'read',threadId:'caller'});
    assert.ok(first.text.length<=16000);assert.equal(first.nextOffset,16000);
    const next=f.host.conversations.tool(f.session,source,{action:'read',threadId:'caller',after:first.nextOffset});
    assert.ok(next.text.length>0);assert.ok(!first.text.includes('PRIVATE_COMMAND_OUTPUT'));
    assert.throws(()=>f.host.conversations.tool(f.session,source,{action:'list',limit:31}),/Invalid/);
    assert.throws(()=>f.host.conversations.tool(f.session,source,{action:'read',threadId:'caller',after:-1}),/Invalid/);
});

test('conversation tools execute on the server under the owning socket and shared read budget',async t=>{
    const f=await fixture(t),source=f.make('caller');f.session.chatAccess=true;
    const responses=[];f.host.adapter={respond:(id,value)=>responses.push({id,value}),close:async()=>{}};
    f.host._queueSpaceToolRequest({id:1,params:{threadId:'caller',turnId:'turn',tool:'grid_conversations',arguments:{action:'list'}}});
    assert.equal(responses[0].value.success,true);assert.equal(f.host.pendingSpaceTools.size,0);
    assert.equal(source.spaceReadCallsByTurn.get('turn'),1);
    f.socket.readyState=3;
    f.host._queueSpaceToolRequest({id:2,params:{threadId:'caller',tool:'grid_conversations',arguments:{action:'list'}}});
    assert.equal(responses[1].value.success,false);
});

function pasteFixture() {
    const notices=[],files=[];
    const view={prompt:{value:'Intro: ',selectionStart:7,selectionEnd:7,oninput(){}},attachments:[],uploadingFiles:0,disposed:false};
    const instance=Object.assign({},aiDev,{ctx:{},_notify:message=>notices.push(message),_renderView(){},
        _queueFiles:async(_view,list)=>{files.push(...list);return [{attachmentId:'pasted'}];}});
    return {instance,view,notices,files};
}

test('large paste attaches exact UTF-8 text while retaining the surrounding draft',async()=>{
    const f=pasteFixture(),text='🧪'.repeat(5000);let prevented=false;
    f.instance._handleLargePaste(f.view,{clipboardData:{getData:()=>text},preventDefault(){prevented=true;}});
    await new Promise(resolve=>setImmediate(resolve));assert.equal(prevented,true);
    assert.equal(await f.files[0].text(),text);assert.equal(f.view.prompt.value,'Intro: ');
    assert.ok(f.notices[0].includes('10,000'));assert.match(f.files[0].name,/Pasted text/);
});

test('failed paste uploads retain every pasted character and edits made during upload',async()=>{
    const f=pasteFixture(),text='a'.repeat(9000);f.instance._queueFiles=async()=>[];
    f.instance._handleLargePaste(f.view,{clipboardData:{getData:()=>text},preventDefault(){}});
    await new Promise(resolve=>setImmediate(resolve));assert.equal(f.view.prompt.value,'Intro: '+text);
    let finish;f.instance._queueFiles=()=>new Promise(resolve=>{finish=resolve;});
    const pending=f.instance._attachPastedText(f.view,text,'');f.view.prompt.value='User changed the draft';finish([{}]);await pending;
    assert.equal(f.view.prompt.value,'User changed the draft');
});

test('small paste uses normal input and limit notices report exact overage',()=>{
    const f=pasteFixture();let prevented=false;
    f.instance._handleLargePaste(f.view,{clipboardData:{getData:()=> 'small'},preventDefault(){prevented=true;}});
    assert.equal(prevented,false);
    assert.equal(inputLimitMessage(65546,65536),'Message: 65,546 characters; limit 65,536; 10 characters over the limit.');
    assert.match(inputLimitMessage(1048580,1048576,'bytes','Attachment'),/4 bytes over/);
});

test('server prompt and queued-message errors include exact input overage',async t=>{
    const f=await fixture(t);f.make('old');const prompt='x'.repeat(MAX_PROMPT_CHARACTERS+12);
    await assert.rejects(f.host._startTurn(f.session,{threadId:'old',prompt},f.socket),/12 characters over/);
    await assert.rejects(f.host.followups.send(f.session,{threadId:'old',prompt,delivery:'queue',messageId:'m'},f.socket),/12 characters over/);
});

test('activity starts immediately and provider reasoning summaries stream into one expandable item',()=>{
    const start={kind:'turn-started',threadId:'t',turnId:'turn'};
    const first=projectTranscriptEvents([start]);assert.equal(first[0].type,'activity');assert.equal(first[0].working,true);
    const a=normalizeNotification('item/reasoning/summaryTextDelta',{threadId:'t',turnId:'turn',itemId:'r',summaryIndex:0,delta:'Checking '});
    const b={...a,delta:'the saved state.'};
    const history=createChatHistory([start,a,b]);assert.equal(history.events.length,2);
    const done=normalizeNotification('item/completed',{threadId:'t',turnId:'turn',item:{id:'r',type:'reasoning',summary:['Checking the saved state.'],content:['PRIVATE_RAW_CONTENT']}});
    assert.equal(done.item.content,undefined);
    const items=projectTranscriptEvents([...history.events,done,{kind:'turn-completed',threadId:'t',turnId:'turn',status:'completed'}]);
    assert.equal(items.filter(i=>i.type==='reasoning').length,1);
    assert.equal(items.find(i=>i.type==='reasoning').text,'Checking the saved state.');assert.equal(items[0].working,false);
    assert.equal(normalizeNotification('item/reasoning/textDelta',{delta:'raw'}),null);
});

test('Clear related data resets the cross-chat opt-in and removes archived conversations',async t=>{
    const f=await fixture(t);f.make('old',{archived:true});f.host.conversations.setAccess(f.session,true);
    await f.host._clearProfileData(f.session);
    assert.equal(f.session.chatAccess,false);assert.equal(f.session.threads.size,0);
    assert.equal(f.host.persistedProfiles.has(f.session.ownerPublicKey),false);
});

test('oversized drafts report overage and do not send if text-file conversion fails',async()=>{
    const f=pasteFixture();f.view.prompt.value='x'.repeat(MAX_PROMPT_CHARACTERS+17);
    f.instance._attachPastedText=async()=>false;
    await f.instance._sendPrompt(f.view);
    assert.match(f.notices[0],/17 characters over/);assert.equal(f.view.prompt.value.length,MAX_PROMPT_CHARACTERS+17);
});

test('archive preview refreshes when retained messages arrive after thread metadata',async t=>{
    const previous=globalThis.document;
    class Node {
        constructor(){this.style={};this.children=[];this.value='';this.valueText='';}
        set textContent(value){this.valueText=value;}
        get textContent(){return this.valueText+this.children.map(n=>n.textContent).join('');}
        append(...nodes){this.children.push(...nodes);}
        replaceChildren(...nodes){this.children=[...nodes];}
    }
    globalThis.document={createElement:()=>new Node()};t.after(()=>{globalThis.document=previous;});
    const view={archiveList:new Node(),archiveSearch:new Node()};
    view.archiveSearch.value='Late saved content';
    const instance=Object.assign({},aiDev,{threads:new Map([['a',{threadId:'a',title:'Stable title',archived:true}]]),events:new Map(),chatHistories:new Map(),
        status:{connected:true},_agentDisplayName:()=> 'Bot',_renderAll(){this._renderArchive(view);}});
    instance._renderArchive(view);assert.match(view.archiveList.textContent,/No archived chats match/);
    await instance._onSocketMessage(JSON.stringify({type:'thread/snapshot',payload:{threadId:'a',events:[{kind:'user-message',text:'Late saved content',sequence:1}]}}));
    assert.match(view.archiveList.textContent,/1 saved messages/);
});

test('oversized send uses the converted attachment and never sends a draft edited during upload',async()=>{
    const sent=[];
    const view={prompt:{value:'x'.repeat(MAX_PROMPT_CHARACTERS+1),style:{}},attachments:[],mode:{value:'module'},model:{value:''},effort:{value:'high'},deliveryMode:{value:'queue'}};
    const instance=Object.assign({},aiDev,{ctx:{},supportsFollowups:true,currentThreadId:'t',threads:new Map([['t',{threadId:'t',mode:'module'}]]),
        _renderAll(){},_syncThreadBusy(){},_request:async(type,payload)=>{sent.push({type,payload});return {delivery:'sent'};},
        _attachPastedText:async(v,text)=>{assert.ok(text.length>MAX_PROMPT_CHARACTERS);v.prompt.value='';v.attachments.push({attachmentId:'converted'});return true;}});
    await instance._sendPrompt(view);
    assert.equal(sent[0].type,'message/send');assert.deepEqual(sent[0].payload.attachmentIds,['converted']);assert.ok(sent[0].payload.prompt.length<100);
    view.prompt.value='x'.repeat(MAX_PROMPT_CHARACTERS+1);
    instance._attachPastedText=async v=>{v.prompt.value='Edited during upload';return true;};
    await instance._sendPrompt(view);assert.equal(sent.length,1);assert.equal(view.prompt.value,'Edited during upload');
});

test('message edit replaces history in the same chat, preserves title and ID, and survives restart',async t=>{
    const f=await fixture(t),source=f.make('source',{title:'My existing chat'});
    source.chatHistory=createChatHistory([...source.events,{kind:'user-message',text:'Original second question',sequence:3},
        {kind:'assistant-delta',delta:'LATER ANSWER MUST NOT LEAK',itemId:'later',sequence:4}]);
    const calls=[],bindings=[],deleted=[];
    f.host._getAdapter=async()=>({startThread:async args=>{calls.push(args);return {threadId:'provider-edit'};},
        bindThread:(...args)=>bindings.push(args),deleteReplacedThread:async id=>deleted.push(id)});
    const payload={threadId:'source',sequence:3,expectedText:'Original second question',editId:'edit-1'};
    const result=await f.host.conversations.edit(f.session,payload,f.socket);
    assert.equal(result.thread.threadId,'source');assert.equal(f.host.threads.size,1);assert.equal(f.session.threads.size,1);
    assert.equal(source.archived,false);assert.equal(source.title,'My existing chat');assert.equal(source.createdAt,1);
    assert.equal(source.providerThreadId,'provider-edit');assert.deepEqual(bindings,[['source','provider-edit']]);assert.deepEqual(deleted,[]);
    assert.equal(source.chatHistory.events.length,2);assert.equal(source.effort,'high');assert.equal(source.serviceTier,'priority');
    assert.equal(source.chatHistory.events[0].sequence,1);assert.equal(source.chatHistory.events[0].threadId,'source');
    assert.match(calls[0].conversationContext,/Completed source/);assert.doesNotMatch(calls[0].conversationContext,/LATER ANSWER|Original second/);
    const retry=await f.host.conversations.edit(f.session,payload,f.socket);assert.equal(retry.thread.threadId,'source');assert.equal(calls.length,1);
    const restored=new AgentHost({dataDir:f.dir,enabled:true,adapterName:'mock'});t.after(()=>restored.close());
    const saved=restored.persistedProfiles.get(f.session.ownerPublicKey).threads.find(t=>t.id==='source');
    assert.equal(saved.providerThreadId,'provider-edit');assert.ok(restored.nextSequence>saved.editContextSequence);
    const session={...f.session,id:'restored',threads:new Set()};restored.sessions.set(session.id,session);
    const resumes=[];restored._getAdapter=async()=>({resumeThread:async args=>{resumes.push(args);return {threadId:args.threadId};}});
    await restored._restoreSessionThreads(session,f.socket);
    assert.deepEqual([...session.threads],['source']);assert.equal(resumes[0].providerThreadId,'provider-edit');
    assert.match(resumes[0].conversationContext,/Completed source/);assert.doesNotMatch(resumes[0].conversationContext,/LATER ANSWER|Original second/);
});

test('message editing validates ownership, text, delivery, busy descendants and archived restore capacity',async t=>{
    const f=await fixture(t),source=f.make('source');
    const payload={threadId:'source',sequence:1,expectedText:'Build source',editId:'edit-1'};
    await assert.rejects(f.host.conversations.edit({...f.session,id:'other'},payload,f.socket),/not found/);
    await assert.rejects(f.host.conversations.edit(f.session,{...payload,expectedText:'Stale'},f.socket),/changed/);
    source.parentThreadId='foreign';await assert.rejects(f.host.conversations.edit(f.session,payload,f.socket),/personal/);delete source.parentThreadId;
    source.delegated=true;await assert.rejects(f.host.conversations.edit(f.session,payload,f.socket),/personal/);source.delegated=false;
    const child=f.make('child',{parentThreadId:'source',rootThreadId:'source',activeTurnId:'busy'});
    await assert.rejects(f.host.conversations.edit(f.session,payload,f.socket),/Stop/);child.activeTurnId=null;
    source.followupQueue=[{}];await assert.rejects(f.host.conversations.edit(f.session,payload,f.socket),/Stop/);source.followupQueue=[];
    source.chatHistory=createChatHistory([{...source.events[0],messageId:'pending',delivery:'queued'}]);
    await assert.rejects(f.host.conversations.edit(f.session,payload,f.socket),/unavailable/);
    source.chatHistory=createChatHistory(source.events);source.archived=true;
    for(let i=0;i<6;i++)f.make('active'+i);
    await assert.rejects(f.host.conversations.edit(f.session,payload,f.socket),/at most 6/);
});

test('failed and disconnected edits preserve original history, provider, and archive state',async t=>{
    const f=await fixture(t),source=f.make('source',{archived:true,providerThreadId:'previous-provider'}),deleted=[],bindings=[];
    const history=structuredClone(source.chatHistory.events),payload={threadId:'source',sequence:1,expectedText:'Build source',editId:'edit-1'};
    f.host._getAdapter=async()=>({startThread:async()=>({threadId:'new-provider'}),bindThread:(...args)=>bindings.push(args),deleteThread:async id=>deleted.push(id)});
    const persist=f.host._persistThreadStateNow;f.host._persistThreadStateNow=()=>{throw Error('Disk full');};
    await assert.rejects(f.host.conversations.edit(f.session,payload,f.socket),/Disk full/);f.host._persistThreadStateNow=persist;
    assert.equal(source.archived,true);assert.equal(source.providerThreadId,'previous-provider');assert.deepEqual(source.chatHistory.events,history);
    assert.deepEqual(deleted,['new-provider']);assert.equal(bindings.length,0);assert.equal(f.host.threads.size,1);
    let finish;f.host._getAdapter=async()=>({startThread:()=>new Promise(resolve=>{finish=resolve;}),bindThread(){},deleteThread:async id=>deleted.push(id)});
    const pending=f.host.conversations.edit(f.session,payload,f.socket);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(source.maintenance,true);f.socket.readyState=3;finish({threadId:'late'});
    await assert.rejects(pending,/cancelled/);assert.equal(source.archived,true);assert.equal(source.maintenance,undefined);
    assert.deepEqual(source.chatHistory.events,history);assert.ok(deleted.includes('late'));
});

test('editing a steering message keeps its earlier same-turn messages and restores the same archived chat',async t=>{
    const f=await fixture(t),source=f.make('source',{archived:true});
    source.chatHistory=createChatHistory([...source.events,{kind:'user-message',sequence:3,text:'Steer differently',messageId:'steer',delivery:'queued'},
        {kind:'message-delivery',sequence:4,messageId:'steer',delivery:'sent'},
        {kind:'assistant-delta',sequence:5,turnId:'old-turn',itemId:'later',delta:'Discard this answer'}]);
    f.host._getAdapter=async()=>({startThread:async()=>({threadId:'new-provider'}),bindThread(){}});
    await f.host.conversations.edit(f.session,{threadId:'source',sequence:3,expectedText:'Steer differently',editId:'steer-edit'},f.socket);
    assert.equal(source.archived,false);assert.equal(f.host.threads.size,1);assert.match(source.title,/Build source/);
    assert.equal(source.chatHistory.events.length,2);assert.match(f.host.conversations.editContext(source),/Completed source/);
});

test('provider bindings route turn requests, tools, lifecycle events and deletion to the stable Grid chat',async()=>{
    const adapter=new CodexAppServerAdapter(),writes=[],events=[],requests=[];
    adapter.child={stdin:{writable:true,write(line){const request=JSON.parse(line);writes.push(request);queueMicrotask(()=>adapter._onMessage({id:request.id,result:{}}));}}};
    adapter.bindThread('grid-chat','provider-1');adapter.bindThread('grid-chat','provider-2');
    await adapter.request('turn/start',{threadId:'grid-chat',input:[]},1000,{skipStart:true});
    assert.equal(writes[0].params.threadId,'provider-2');
    adapter.on('notification',e=>events.push(e));adapter.on('server-request',e=>requests.push(e));
    adapter._onMessage({method:'turn/started',params:{threadId:'provider-2',turn:{id:'turn'}}});
    adapter._onMessage({method:'item/tool/call',id:12,params:{threadId:'provider-2',tool:'grid_observe_space'}});
    adapter._onMessage({method:'turn/completed',params:{threadId:'provider-1'}});
    adapter._onMessage({method:'turn/completed',params:{threadId:'grid-chat'}});
    assert.equal(events.length,1);assert.equal(events[0].params.threadId,'grid-chat');assert.equal(requests[0].params.threadId,'grid-chat');
    adapter.ready=Promise.resolve();await adapter.deleteReplacedThread('provider-1');
    assert.equal(writes.at(-1).params.threadId,'provider-1');assert.equal(adapter.logicalThreadId('provider-2'),'grid-chat');
});

async function versionFixture(t) {
    const f=await fixture(t);f.host.nextSequence=100;
    f.thread=f.make('versions',{title:'Same conversation'});
    f.thread.chatHistory=createChatHistory([
        {kind:'user-message',sequence:1,text:'First original'},
        {kind:'assistant-delta',sequence:2,itemId:'first',delta:'First reply'},
        {kind:'user-message',sequence:3,text:'Second original'},
        {kind:'assistant-delta',sequence:4,itemId:'second',delta:'Original second reply'},
        {kind:'user-message',sequence:5,text:'Original follow-up'},
        {kind:'assistant-delta',sequence:6,itemId:'third',delta:'Original follow-up reply'}]);
    f.adapter=await f.host._getAdapter();await f.adapter.resumeThread({threadId:f.thread.id});
    f.edit=async(sequence,text)=>f.host.conversations.edit(f.session,{threadId:f.thread.id,sequence,expectedText:text,
        editId:crypto.randomUUID(),activeVersionId:f.thread.messageBranches?.activeId||null},f.socket);
    f.add=(text,reply)=>{
        f.host._appendEvent(f.thread,{kind:'user-message',text});
        f.host._appendEvent(f.thread,{kind:'assistant-delta',delta:reply,itemId:crypto.randomUUID()});
    };
    f.choose=async(groupId,versionId)=>f.host.conversations.selectVersion(f.session,{threadId:f.thread.id,groupId,versionId,
        activeVersionId:f.thread.messageBranches.activeId},f.socket);
    f.text=()=>projectTranscriptEvents(f.thread.chatHistory.events).filter(i=>i.type==='message').map(i=>i.text).join('\n');
    return f;
}

test('message arrows restore each version with its replies and follow-ups without creating or archiving a chat',async t=>{
    const f=await versionFixture(t);await f.edit(3,'Second original');f.add('Second edited','Edited reply');f.add('Edited follow-up','Edited follow-up reply');
    const group=f.thread.messageBranches.groups[0],original=group.variants[0].id,edited=group.variants[1].id;
    await f.choose(group.id,original);
    assert.match(f.text(),/Second original\nOriginal second reply\nOriginal follow-up/);assert.doesNotMatch(f.text(),/Edited reply/);
    await f.choose(group.id,edited);assert.match(f.text(),/Second edited\nEdited reply\nEdited follow-up/);assert.doesNotMatch(f.text(),/Original second reply/);
    f.add('Later on edited path','Later reply');
    await f.choose(group.id,original);await f.choose(group.id,edited);assert.match(f.text(),/Later on edited path\nLater reply/);
    const sequence=f.thread.chatHistory.events.find(e=>e.text==='Second edited').sequence;
    await f.edit(sequence,'Second edited');f.add('Third version','Third reply');
    assert.equal(f.thread.messageBranches.groups[0].variants.length,3);
    await f.choose(group.id,original);assert.match(f.text(),/Original follow-up reply/);assert.doesNotMatch(f.text(),/Third reply/);
    await f.choose(group.id,edited);assert.match(f.text(),/Later reply/);
    assert.equal(f.host.threads.size,1);assert.equal(f.session.threads.size,1);assert.equal(f.thread.archived,false);assert.equal(f.thread.title,'Same conversation');
    assert.equal(f.thread.messageBranches.branches.length,3);
});

test('nested message versions remember their last selected continuation and earlier forks contain all later paths',async t=>{
    const f=await versionFixture(t);await f.edit(3,'Second original');f.add('Second edited','Edited reply');
    const group=f.thread.messageBranches.groups[0],original=group.variants[0].id,edited=group.variants[1].id;
    await f.choose(group.id,original);await f.edit(5,'Original follow-up');f.add('Nested follow-up','Nested reply');
    const nested=f.thread.messageBranches.groups.find(g=>g.id!==group.id);
    await f.choose(group.id,edited);assert.match(f.text(),/Edited reply/);assert.doesNotMatch(f.text(),/Nested reply/);
    await f.choose(group.id,original);assert.match(f.text(),/Nested reply/);
    await f.choose(nested.id,nested.variants[0].id);assert.match(f.text(),/Original follow-up reply/);
    await f.edit(1,'First original');f.add('First edited','First edited reply');
    const first=f.thread.messageBranches.groups.find(g=>![group.id,nested.id].includes(g.id));
    await f.choose(first.id,first.variants[0].id);assert.match(f.text(),/Original follow-up reply/);
    await f.choose(group.id,edited);assert.match(f.text(),/Edited reply/);
    assert.ok(f.thread.messageBranches.branches.find(b=>b.id===f.thread.messageBranches.activeId).path.some(p=>p.groupId===first.id));
    await f.choose(first.id,first.variants[1].id);assert.equal(f.text(),'First edited\nFirst edited reply');
});

test('versions persist across restart, archived switching stays archived, and missing unsent rollouts retain history',async t=>{
    const f=await versionFixture(t);await f.edit(3,'Second original');f.add('Edited saved','Edited saved reply');
    f.host._persistThreadStateNow();
    const restored=new AgentHost({dataDir:f.dir,enabled:true,adapterName:'mock'});t.after(()=>restored.close());
    const session={...f.session,id:'restored',threads:new Set()};restored.sessions.set(session.id,session);
    await restored._restoreSessionThreads(session,f.socket);
    const thread=restored.threads.get('versions');assert.equal(thread.messageBranches.branches.length,2);
    assert.ok(restored.nextSequence>101);
    restored.conversations.archive(session,thread.id,true);
    const group=thread.messageBranches.groups[0];
    await restored.conversations.selectVersion(session,{threadId:thread.id,groupId:group.id,versionId:group.variants[0].id,activeVersionId:thread.messageBranches.activeId},f.socket);
    assert.equal(thread.archived,true);assert.match(conversationText(thread),/Original second reply/);
    const saved=restored._serializeThread(thread),adapter=await restored._getAdapter();
    const resume=adapter.resumeThread;adapter.resumeThread=async()=>{throw Error('no rollout found for thread id');};
    const result=await restored.conversations.resumeSaved(saved,{threadId:thread.id,cwd:f.dir},adapter);adapter.resumeThread=resume;
    assert.equal(result.threadId,thread.id);assert.match(conversationText(saved),/Original second reply/);
    assert.ok(saved.providerThreadId);assert.equal(saved.editContextSequence,6);
});

test('version switching rejects foreign, stale and busy requests, and disk errors keep the selected provider and history',async t=>{
    const f=await versionFixture(t);await f.edit(3,'Second original');f.add('Edited saved','Edited reply');
    const group=f.thread.messageBranches.groups[0],payload={threadId:f.thread.id,groupId:group.id,versionId:group.variants[0].id,activeVersionId:f.thread.messageBranches.activeId};
    await assert.rejects(f.host.conversations.selectVersion({...f.session,id:'foreign'},payload,f.socket),/not found/);
    await assert.rejects(f.host.conversations.selectVersion(f.session,{...payload,groupId:'foreign'},f.socket),/unavailable/);
    await assert.rejects(f.host.conversations.selectVersion(f.session,{...payload,activeVersionId:'stale'},f.socket),/changed/);
    f.thread.activeTurnId='working';await assert.rejects(f.host.conversations.selectVersion(f.session,payload,f.socket),/Stop/);f.thread.activeTurnId=null;
    const before=f.thread.chatHistory,provider=f.thread.providerThreadId,active=f.thread.messageBranches.activeId;
    const persist=f.host._persistThreadStateNow;f.host._persistThreadStateNow=()=>{throw Error('Disk full');};
    await assert.rejects(f.host.conversations.selectVersion(f.session,payload,f.socket),/Disk full/);f.host._persistThreadStateNow=persist;
    assert.equal(f.thread.chatHistory,before);assert.equal(f.thread.providerThreadId,provider);assert.equal(f.thread.messageBranches.activeId,active);
    assert.equal(f.adapter.threadBindings.get(f.thread.id),provider);
});

test('permanent chat deletion deletes the provider histories of every saved message version',async t=>{
    const f=await versionFixture(t);await f.edit(3,'Second original');f.add('Edited saved','Edited reply');
    const deleted=[];await f.host.conversations.deleteProviders(f.thread,{deleteReplacedThread:async id=>deleted.push(id)});
    assert.ok(deleted.includes('versions'));assert.ok(deleted.includes(f.thread.providerThreadId));assert.equal(new Set(deleted).size,deleted.length);
});

test('saved-version capacity rejects a new edit without discarding an existing path',async t=>{
    const f=await versionFixture(t);
    for(let i=0;i<31;i++){
        const message=f.thread.chatHistory.events.find(e=>e.kind==='user-message');
        await f.edit(message.sequence,message.text);f.add(`Version ${i+2}`,`Reply ${i+2}`);
    }
    const state=f.thread.messageBranches,history=f.thread.chatHistory,provider=f.thread.providerThreadId;
    const message=history.events.find(e=>e.kind==='user-message');
    await assert.rejects(f.edit(message.sequence,message.text),/saved-version limit/);
    assert.equal(f.thread.messageBranches,state);assert.equal(state.branches.length,32);assert.equal(f.thread.chatHistory,history);assert.equal(f.thread.providerThreadId,provider);
    const group=state.groups[0];await f.choose(group.id,group.variants[0].id);assert.match(f.text(),/First original/);
});

test('resuming an inactive provider stages its original ID without changing the live chat binding',async()=>{
    const adapter=new CodexAppServerAdapter();adapter.permissionProfileId='test-permission';adapter.bindThread('chat','edited-provider');
    const requests=[];adapter.request=async(...args)=>{requests.push(args);return {thread:{id:'chat'}};};
    await adapter.resumeThread({threadId:'chat',providerThreadId:'chat',deferBinding:true,cwd:'/tmp'});
    assert.equal(requests[0][0],'thread/resume');assert.equal(requests[0][1].threadId,'chat');assert.equal(requests[0][3].rawThreadId,true);
    assert.equal(adapter.threadBindings.get('chat'),'edited-provider');assert.equal(adapter.retiredThreads.has('chat'),true);
});

for (const retryPrompt of ['Retry', 'Continue']) test(`ordinary archived transcript survives missing rollout and provider outage across restart: ${retryPrompt}`, async t => {
    const f = await fixture(t), source = f.make('ordinary');
    const history = structuredClone(source.chatHistory.events);
    f.host.conversations.archive(f.session, source.id, true);
    const restored = new AgentHost({ dataDir: f.dir, enabled: true, adapterName: 'mock' });
    t.after(() => restored.close());
    const adapter = await restored._getAdapter();
    let resumes = 0;
    adapter.resumeThread = async () => { resumes++; throw Error('no rollout found for thread id'); };
    adapter.startThread = async () => { throw Error('provider offline'); };
    const session = { ...f.session, id: 'restarted', threads: new Set() };
    restored.sessions.set(session.id, session);
    await restored._restoreSessionThreads(session, f.socket);
    const thread = restored.threads.get(source.id);
    assert.ok(thread, 'local archive must remain readable without its provider');
    assert.equal(resumes, 0, 'archived startup must not require a provider');
    assert.deepEqual(thread.chatHistory.events, history);
    restored._persistThreadStateNow();
    assert.deepEqual(restored.persistedProfiles.get(session.ownerPublicKey).threads[0].chatHistory.events, history);
    restored.conversations.archive(session, thread.id, false);
    await assert.rejects(restored._startTurn(session, { threadId: thread.id, prompt: 'Continue' }, f.socket), /provider offline/);
    assert.deepEqual(thread.chatHistory.events.slice(0, history.length), history);
    assert.ok(thread.chatHistory.events.some(event => event.kind === 'message-delivery' && event.delivery === 'failed'));
    let settings, replacement;
    const start = Object.getPrototypeOf(adapter).startThread.bind(adapter);
    adapter.startThread = async value => { settings = value; const result = await start(value); replacement = result.threadId; return result; };
    const prompts = [], startTurn = adapter.startTurn.bind(adapter);
    adapter.startTurn = async value => { prompts.push(value.prompt); return startTurn(value); };
    await restored._startTurn(session, { threadId: thread.id, prompt: retryPrompt }, f.socket);
    assert.deepEqual(prompts, [retryPrompt]);
    assert.equal(thread.id, source.id);
    assert.equal(thread.providerThreadId, replacement);
    assert.match(settings.conversationContext, /Completed ordinary/);
    assert.doesNotMatch(settings.conversationContext, /Continue|Retry/);
    assert.deepEqual(thread.chatHistory.events.slice(0, history.length), history);
});

for (const failure of ['no rollout found for thread id', 'provider offline', 'model not found']) {
    test(`active ordinary transcript is retained when provider recovery fails: ${failure}`, async t => {
        const f = await fixture(t), original = f.make('ordinary-active');
        const history = structuredClone(original.chatHistory.events);
        f.host._persistThreadStateNow();
        const restored = new AgentHost({ dataDir: f.dir, enabled: true, adapterName: 'mock' });
        t.after(() => restored.close());
        const adapter = await restored._getAdapter();
        let starts = 0;
        adapter.resumeThread = async () => { throw Error(failure); };
        adapter.startThread = async () => { starts++; throw Error('recovery unavailable'); };
        const session = { ...f.session, id: 'restarted', threads: new Set() };
        restored.sessions.set(session.id, session);
        await restored._restoreSessionThreads(session, f.socket);
        assert.equal(starts, failure.startsWith('no rollout') ? 1 : 0);
        assert.equal(session.deferredThreads.length, 1);
        restored._persistThreadStateNow();
        const disk = JSON.parse(await fs.readFile(restored.threadStateFile, 'utf8'));
        assert.deepEqual(disk.profiles[0].threads[0].chatHistory.events, history);
    });
}

test('archived startup does not initialize an unavailable adapter and remains durable on a second restart', async t => {
    const f = await fixture(t), source = f.make('local-only');
    f.host.conversations.archive(f.session, source.id, true);
    for (let attempt = 0; attempt < 2; attempt++) {
        const restored = new AgentHost({ dataDir: f.dir, enabled: true, adapterName: 'mock' });
        t.after(() => restored.close());
        restored._getAdapter = async () => { throw Error('adapter unavailable'); };
        const session = { ...f.session, id: `restart-${attempt}`, threads: new Set() };
        restored.sessions.set(session.id, session);
        await restored._restoreSessionThreads(session, f.socket);
        assert.deepEqual(restored.threads.get(source.id).chatHistory, source.chatHistory);
        restored._persistThreadStateNow();
    }
});

test('provider recovery excludes an already logged queued message from context', async t => {
    const f = await fixture(t), thread = f.make('queued-recovery', { providerResumePending: true });
    f.host._appendEvent(thread, { kind: 'user-message', text: 'NEW QUEUED PROMPT', messageId: 'queued', delivery: 'queued' });
    const adapter = await f.host._getAdapter(), start = adapter.startThread.bind(adapter);
    let context;
    adapter.resumeThread = async () => { throw Error('no rollout found for thread id'); };
    adapter.startThread = async settings => { context = settings.conversationContext; return start(settings); };
    await f.host._startTurn(f.session, { threadId: thread.id, prompt: 'NEW QUEUED PROMPT' }, f.socket, null,
        { alreadyLogged: true, messageId: 'queued', isCurrent: () => true });
    assert.match(context, /Completed queued-recovery/);
    assert.doesNotMatch(context, /NEW QUEUED PROMPT/);
    assert.equal(thread.chatHistory.events.filter(event => event.text === 'NEW QUEUED PROMPT').length, 1);
});

for (const missing of [false, true]) test(`same-session archive restore recovers provider on send (missing=${missing})`, async t => {
    const f = await fixture(t), thread = f.make('same-session', { providerResumePending: false });
    const history = structuredClone(thread.chatHistory.events);
    const adapter = await f.host._getAdapter();
    const resume = adapter.resumeThread.bind(adapter), start = adapter.startThread.bind(adapter);
    let resumes = 0, starts = 0, context;
    adapter.resumeThread = async settings => {
        resumes++;
        if (missing) throw Error('no rollout found for thread id');
        return resume(settings);
    };
    adapter.startThread = async settings => { starts++; context = settings.conversationContext; return start(settings); };
    f.host.conversations.archive(f.session, thread.id, true);
    f.host.conversations.archive(f.session, thread.id, false);
    assert.equal(thread.providerResumePending, true);
    assert.equal(resumes, 0, 'restore must not contact the provider or start work');
    assert.equal(starts, 0);
    assert.deepEqual(thread.chatHistory.events, history);
    await f.host._startTurn(f.session, { threadId: thread.id, prompt: 'Continue now' }, f.socket);
    assert.equal(resumes, 1);
    assert.equal(starts, missing ? 1 : 0);
    if (missing) assert.match(context, /Completed same-session/);
    assert.equal(thread.providerResumePending, false);
    assert.equal(thread.id, 'same-session');
    assert.deepEqual(thread.chatHistory.events.slice(0, history.length), history);
});

test('failed archive restore preserves archive and recovery flag; successful restore arms recovery once', async t => {
    const f = await fixture(t), thread = f.make('restore-rollback', { providerResumePending: false });
    f.host.conversations.archive(f.session, thread.id, true);
    const persist = f.host._persistThreadStateNow;
    f.host._persistThreadStateNow = () => { throw Error('disk full'); };
    assert.throws(() => f.host.conversations.archive(f.session, thread.id, false), /disk full/);
    assert.equal(thread.archived, true);
    assert.equal(thread.providerResumePending, false);
    f.host._persistThreadStateNow = persist;
    f.host.conversations.archive(f.session, thread.id, false);
    assert.equal(thread.providerResumePending, true);
    thread.providerResumePending = false;
    f.host.conversations.archive(f.session, thread.id, false);
    assert.equal(thread.providerResumePending, false, 'idempotent restore does not re-arm an active chat');
});

test('restored archive keeps its recovery gate across restart until an explicit send durably clears it', async t => {
    const f = await fixture(t), original = f.make('restore-restart');
    f.host.conversations.archive(f.session, original.id, true);
    f.host.conversations.archive(f.session, original.id, false);
    const restored = new AgentHost({ dataDir: f.dir, enabled: true, adapterName: 'mock' });
    t.after(() => restored.close());
    const session = { ...f.session, id: 'restarted', threads: new Set() };
    restored.sessions.set(session.id, session);
    const getAdapter = restored._getAdapter.bind(restored);
    let adapterRequests = 0;
    restored._getAdapter = async () => { adapterRequests++; throw Error('provider offline'); };
    await restored._restoreSessionThreads(session, f.socket);
    assert.equal(adapterRequests, 0);
    const thread = restored.threads.get(original.id);
    assert.ok(thread);
    assert.equal(thread.archived, false);
    assert.equal(thread.providerResumePending, true);
    assert.deepEqual(thread.chatHistory, original.chatHistory);
    restored._getAdapter = getAdapter;
    const adapter = await getAdapter();
    adapter.resumeThread = async () => { throw Error('no rollout found for thread id'); };
    const persist = restored._persistThreadStateNow;
    restored._persistThreadStateNow = () => { throw Error('disk full'); };
    await assert.rejects(restored._startTurn(session, { threadId: thread.id, prompt: 'Continue' }, f.socket), /disk full/);
    assert.equal(thread.providerResumePending, true);
    restored._persistThreadStateNow = persist;
    adapter.resumeThread = Object.getPrototypeOf(adapter).resumeThread.bind(adapter);
    await restored._startTurn(session, { threadId: thread.id, prompt: 'Retry' }, f.socket);
    const disk = JSON.parse(await fs.readFile(restored.threadStateFile, 'utf8'));
    assert.equal(disk.profiles[0].threads[0].providerResumePending, false);
});
