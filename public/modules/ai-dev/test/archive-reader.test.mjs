// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import aiDev from '../index.js';
import { projectTranscriptEvents } from '../index.js';

// Small DOM double for the shared renderer: verify the actual archived-chat
// navigation, paged messages and safe historical interaction cards.
class Node {
    constructor(tag='div') { this.tagName=tag;this.children=[];this.style={};this.dataset={};this.value='';this.scrollTop=0;this.scrollHeight=800;this.clientHeight=400; }
    set textContent(value) { this.text=String(value);this.children=[]; }
    get textContent() { return (this.text||'')+this.children.map(n=>n.textContent).join(''); }
    append(...nodes) { for(const node of nodes){node.remove?.();node.parent=this;this.children.push(node);} }
    replaceChildren(...nodes) { for(const n of this.children)n.parent=null;this.children=[];this.text='';this.append(...nodes); }
    setAttribute(name,value) { this[name]=String(value); }
    insertBefore(node,before) { node.remove?.();node.parent=this;const i=this.children.indexOf(before);this.children.splice(i<0?this.children.length:i,0,node); }
    remove() { if(this.parent){const i=this.parent.children.indexOf(this);if(i>=0)this.parent.children.splice(i,1);this.parent=null;} }
    get lastElementChild() { return this.children.at(-1); }
}
const descendants=node=>[node,...node.children.flatMap(descendants)];

function reader(t) {
    const previous={document:globalThis.document,Option:globalThis.Option};
    globalThis.document={createElement:tag=>new Node(tag),createTextNode:text=>{const n=new Node('#text');n.textContent=text;return n;}};
    globalThis.Option=class extends Node {constructor(text,value){super('option');this.textContent=text;this.value=value;}};
    t.after(()=>Object.assign(globalThis,previous));
    const view={activeTab:'archive',selectedSubagents:new Map(),transcriptStates:new Map(),transcriptRows:new Map()};
    for(const key of ['archiveList','archiveSearch','archivePanel','archiveReader','archiveTitle','archiveAgents','archiveRestore','archiveCopy',
        'conversation','workspace','composer','threadBar','subagentBar','chatTab','workspaceTab','archiveTab','transcript','jumpBottom'])view[key]=new Node();
    const instance=Object.assign({},aiDev,{status:{connected:true,authenticated:true},currentThreadId:'active',ctx:{},
        threads:new Map([['active',{threadId:'active'}],['old',{threadId:'old',archived:true,title:'Saved chat',agentName:'Saved agent'}]]),
        events:new Map([['active',[{kind:'user-message',text:'Active private draft chat',sequence:1}]],['old',[
            {kind:'user-message',text:'Old question',sequence:1},
            {kind:'assistant-delta',delta:'**Formatted** reply\n\n- A list\n\n```js\nconst cube = 1;\n```',itemId:'reply',sequence:2}]]]),
        chatHistories:new Map(),_agentDisplayName:()=> 'Bot'});
    return {instance,view};
}

test('Read messages opens the shared formatted transcript without changing the active chat',t=>{
    const {instance,view}=reader(t);instance._renderArchive(view);
    const read=descendants(view.archiveList).find(n=>n.tagName==='button'&&n.textContent==='Read messages');
    read.onclick();
    assert.equal(instance.currentThreadId,'active');assert.equal(instance._displayThreadId(view),'old');
    assert.equal(view.conversation.style.display,'flex');assert.equal(view.composer.style.display,'none');
    assert.equal(view.threadBar.style.display,'none');assert.equal(view.archiveList.style.display,'none');
    assert.match(view.archiveTitle.textContent,/read only/);
    const nodes=descendants(view.transcript);
    assert.ok(nodes.some(n=>n.tagName==='strong'&&n.textContent==='Formatted'));
    assert.ok(nodes.some(n=>n.tagName==='ul'));assert.ok(nodes.some(n=>n.tagName==='code'&&n.textContent==='const cube = 1;'));
    assert.match(view.transcript.textContent,/Saved agent/);assert.doesNotMatch(view.transcript.textContent,/Active private/);
    instance._setViewTab(view,'chat');instance._renderTranscript(view);
    assert.equal(view.composer.style.display,'');assert.equal(instance._displayThreadId(view),'active');
    assert.match(view.transcript.textContent,/Active private/);
});

test('archived transcripts page earlier messages and never cut a long message at 24,000 characters',t=>{
    const {instance,view}=reader(t);
    const long='z'.repeat(26000)+' intact ending';
    instance.events.set('old',[{kind:'user-message',text:long,sequence:1},...Array.from({length:100},(_,i)=>({kind:'user-message',text:`Message ${i}`,sequence:i+2}))]);
    view.archiveReadingThreadId='old';instance._setViewTab(view,'archive');instance._renderArchive(view);instance._renderTranscript(view);
    const older=descendants(view.transcript).find(n=>n.tagName==='button'&&n.textContent.startsWith('Load earlier'));
    assert.ok(older);older.onclick();assert.ok(view.transcript.textContent.includes(long));
    assert.match(view.transcript.textContent,/Message 99/);
});

test('saved agents use the same archive reader and historical approvals/questions are inert',t=>{
    const {instance,view}=reader(t);
    instance.threads.set('child',{threadId:'child',parentThreadId:'old',rootThreadId:'old',agentName:'Helper'});
    instance.events.set('child',[
        {kind:'assistant-delta',delta:'Saved helper reply',itemId:'child-reply',sequence:1},
        {kind:'approval-requested',requestId:'approval',text:'Old approval',sequence:2},
        {kind:'user-input-requested',requestId:'question',questions:[{id:'q',question:'Old question?'}],sequence:3}
    ]);
    view.archiveReadingThreadId='old';view.archiveSelectedThreadId='child';
    instance._setViewTab(view,'archive');instance._renderArchive(view);instance._renderTranscript(view);
    assert.equal(view.archiveAgents.hidden,false);assert.equal(instance._displayThreadId(view),'child');
    assert.match(view.transcript.textContent,/Saved helper reply/);
    assert.equal(descendants(view.transcript).filter(n=>['button','input','select'].includes(n.tagName)&&!n['aria-label']?.startsWith('Copy')).length,0);
    // A stale or unrelated selection cannot show another chat in this reader.
    view.archiveSelectedThreadId='active';instance._renderArchive(view);assert.equal(instance._displayThreadId(view),'old');
});

test('archive menu copies/exports the displayed saved chat and keeps restore separate',t=>{
    const {instance,view}=reader(t);view.archiveReadingThreadId='old';
    let items;const copied=[];
    instance.grid={modules:{get:()=>({api:{showContextMenu(_x,_y,menu){items=menu;}}})}};
    instance.supportsConversations=true;
    instance._exportConversation=(...args)=>copied.push(args);
    instance._showThreadMenu(view,'old',0,0);
    items.find(i=>i.label==='Copy conversation').action();items.find(i=>i.label==='Download Markdown').action();
    assert.deepEqual(copied,[['old','markdown',true],['old','markdown',false]]);
    assert.ok(items.some(i=>i.label==='Restore conversation'));
    assert.ok(!items.some(i=>i.label==='Archive conversation'||i.label==='Upgrade tools'));
    view.disposed=true;items.find(i=>i.label==='Copy conversation').action();assert.equal(copied.length,2);
});

test('Archive exposes Delete for its own chat and ignores stale restored or disposed rows',t=>{
    const {instance,view}=reader(t),deleted=[];instance._closeCurrentThread=id=>deleted.push(id);
    instance._renderArchive(view);
    const remove=descendants(view.archiveList).find(n=>n.tagName==='button'&&n.textContent==='Delete…');
    assert.ok(remove);remove.onclick();assert.deepEqual(deleted,['old']);
    instance.threads.get('old').archived=false;remove.onclick();assert.equal(deleted.length,1);
    instance.threads.get('old').archived=true;view.disposed=true;remove.onclick();assert.equal(deleted.length,1);
});

function clipboard(t, writeText) {
    const descriptor=Object.getOwnPropertyDescriptor(globalThis.navigator,'clipboard');
    Object.defineProperty(globalThis.navigator,'clipboard',{configurable:true,value:{writeText}});
    t.after(()=>{if(descriptor)Object.defineProperty(globalThis.navigator,'clipboard',descriptor);else delete globalThis.navigator.clipboard;});
}

for(const archived of [false,true])test(`individual message and code copy preserve exact text in ${archived?'Archive':'Chat'}`,async t=>{
    const {instance,view}=reader(t),copies=[],timers=[];
    clipboard(t,async text=>copies.push(text));
    instance.ctx.setTimeout=fn=>timers.push(fn);
    const code='  const cube = "🧪";\n\tconsole.log(cube);';
    const message='**Formatted** reply\n\n```js\n'+code+'\n```\n\nEnd.';
    const threadId=archived?'old':'active';
    instance.events.set(threadId,[{kind:'user-message',text:'Question **exact**',sequence:1},
        {kind:'assistant-delta',delta:message,itemId:'reply',sequence:2}]);
    if(archived)view.archiveReadingThreadId=threadId;
    instance._setViewTab(view,archived?'archive':'chat');instance._renderTranscript(view);
    const nodes=descendants(view.transcript);
    const messages=nodes.filter(n=>n['aria-label']==='Copy message');
    assert.equal(messages.length,2);
    for(const messageCopy of messages){
        assert.equal(messageCopy.className,'ai-dev-copy-icon ai-dev-message-copy');
        assert.ok(messageCopy.children.some(n=>n.tagName==='svg'));
        assert.equal(messageCopy.textContent,'');
    }
    await messages[0].onclick();await messages[1].onclick();
    const copyCode=nodes.find(n=>n['aria-label']==='Copy code');assert.ok(copyCode);
    assert.equal(copyCode.className,'ai-dev-copy-icon ai-dev-code-copy');
    assert.ok(copyCode.children.some(n=>n.tagName==='svg'));
    assert.equal(copyCode.textContent,'');
    await copyCode.onclick();
    assert.deepEqual(copies,['Question **exact**',message,code]);
    assert.equal(copyCode['aria-label'],'Copy code: Copied');assert.equal(copyCode.disabled,true);
    for(const reset of timers)reset();
    assert.equal(copyCode['aria-label'],'Copy code');assert.equal(copyCode.disabled,false);
});

test('copy reports clipboard failure and ignores stale views or module instances',async t=>{
    const {instance,view}=reader(t),notices=[],timers=[];
    instance._notify=text=>notices.push(text);instance.ctx.setTimeout=fn=>timers.push(fn);
    clipboard(t,async()=>{throw new Error('Clipboard denied');});
    const copy=instance._createCopyButton(view,'text','Copy message');
    await copy.onclick();assert.equal(copy.textContent,'Copy failed');assert.match(notices[0],/Clipboard denied/);
    timers[0]();assert.equal(copy.disabled,false);
    let writes=0;globalThis.navigator.clipboard.writeText=async()=>{writes++;};
    view.disposed=true;await copy.onclick();assert.equal(writes,0);
    view.disposed=false;instance.ctx={};await copy.onclick();assert.equal(writes,0);
});

test('copy completion after disposal does not update UI, notify or schedule timers',async t=>{
    const {instance,view}=reader(t);let complete;
    instance._notify=()=>assert.fail('Stale copy notification');
    instance.ctx.setTimeout=()=>assert.fail('Stale copy timer');
    clipboard(t,()=>new Promise(resolve=>{complete=resolve;}));
    const copy=instance._createCopyButton(view,'text','Copy message'),pending=copy.onclick();
    view.disposed=true;complete();await pending;assert.equal(copy.textContent,'Copy');
});

test('message copy icon exposes accessible feedback and returns to its original icon',async t=>{
    const {instance,view}=reader(t),timers=[];
    instance.ctx.setTimeout=fn=>timers.push(fn);clipboard(t,async()=>{});
    const copy=instance._createCopyButton(view,'text','Copy message',{iconOnly:true});
    assert.equal(copy.title,'Copy message');
    await copy.onclick();
    assert.equal(copy.title,'Copied');assert.equal(copy['aria-label'],'Copy message: Copied');
    assert.equal(copy.dataset.copyFeedback,'Copied');assert.equal(copy.textContent,'');
    timers[0]();assert.equal(copy['aria-label'],'Copy message');assert.equal(copy.dataset.copyFeedback,undefined);
});

function editingReader(t){
    const f=reader(t),{instance,view}=f;
    instance.supportsMessageEditing=true;instance.views=new Set([view]);instance.viewDisposals=new Set();
    instance._notify=message=>{throw Error(message);};
    instance._renderView=function(v){if(v.isMessageEditor)return this._renderMessageEditor(v);this._setViewTab(v,v.activeTab);this._renderTranscript(v);};
    instance._renderAll=function(){for(const v of this.views)this._renderView(v);};
    view.prompt={value:'Existing unsent draft'};view.attachments=[];view.fileTasks=new Set();
    return f;
}

for(const archived of [false,true])test(`own messages have inline edit and cancel preserves drafts in ${archived?'Archive':'Chat'}`,async t=>{
    const {instance,view}=editingReader(t),threadId=archived?'old':'active';
    if(archived)view.archiveReadingThreadId=threadId;
    instance._setViewTab(view,archived?'archive':'chat');instance._renderTranscript(view);
    const edit=descendants(view.transcript).filter(n=>n['aria-label']==='Edit message');
    assert.equal(edit.length,1);edit[0].onclick();
    assert.equal(view.messageEdit.prompt.value,archived?'Old question':'Active private draft chat');
    assert.equal(view.prompt.value,'Existing unsent draft');assert.equal(view.composer.style.display,'none');
    assert.match(view.messageEdit.note.textContent,/world and file changes remain/);
    view.messageEdit.prompt.value='Changed draft';
    await instance._cancelMessageEdit(view);
    assert.equal(view.messageEdit,null);assert.equal(view.prompt.value,'Existing unsent draft');
    assert.match(view.transcript.textContent,archived?/Old question/:/Active private draft chat/);
});

test('edit is unavailable for assistant/delegated messages and busy chats',t=>{
    const {instance,view}=editingReader(t),item=projectTranscriptEvents(instance.events.get('active'))[0];
    assert.equal(!!instance._canEditMessage(view,{...item,role:'assistant'},'active'),false);
    const thread=instance.threads.get('active');thread.activeTurnId='working';
    assert.equal(!!instance._canEditMessage(view,item,'active'),false);thread.activeTurnId=null;
    thread.delegated=true;assert.equal(!!instance._canEditMessage(view,item,'active'),false);
});

test('edit resend retries in the same chat and preserves files and draft on failure',async t=>{
    const {instance,view}=editingReader(t);view.archiveReadingThreadId='old';
    const item=projectTranscriptEvents(instance.events.get('old'))[0];
    instance._openMessageEditor(view,item,'old');
    const edit=view.messageEdit;edit.prompt.value='Revised question';edit.attachments=[{attachmentId:'file',name:'context.txt'}];
    const requests=[];let fail=true;
    instance._request=async(type,payload)=>{
        requests.push({type,payload});
        if(type==='thread/edit')return {source:{threadId:'old',archived:false},thread:{threadId:'old',archived:false}};
        if(type==='message/send'){if(fail)throw Error('Temporary disconnect');return {delivery:'sent'};}
    };
    await instance._resendMessageEdit(edit);
    assert.equal(view.messageEdit,edit);assert.equal(edit.preparedThreadId,'old');assert.match(edit.error.textContent,/Temporary disconnect/);
    assert.equal(edit.attachments.length,1);const receipt=edit.lastSubmission.messageId;
    fail=false;await instance._resendMessageEdit(edit);
    assert.equal(requests.filter(r=>r.type==='thread/edit').length,1);
    assert.equal(requests.filter(r=>r.type==='message/send').at(-1).payload.messageId,receipt);
    assert.deepEqual(requests.filter(r=>r.type==='message/send')[0].payload.attachmentIds,['file']);
    assert.equal(view.messageEdit,null);assert.equal(instance.currentThreadId,'old');assert.equal(view.prompt.value,'Existing unsent draft');
    assert.equal(edit.disposed,true);assert.equal(edit.attachments.length,0);
});

for(const archived of [false,true])test(`version arrows show the matching message path in ${archived?'Archive':'Chat'} and leave composer drafts intact`,async t=>{
    const {instance,view}=reader(t),threadId=archived?'old':'active';
    instance.supportsMessageVersions=true;instance.views=new Set([view]);
    if(archived)view.archiveReadingThreadId=threadId;
    const control={groupId:'g',versionId:'edit',sequence:1,index:2,total:2,previousId:'original',nextId:null};
    Object.assign(instance.threads.get(threadId),{messageVersions:{activeId:'edited-path',controls:[control]}});
    view.prompt={value:'Keep my unsent draft'};
    instance._renderAll=()=>{instance._setViewTab(view,archived?'archive':'chat');instance._renderTranscript(view);};
    instance._renderAll();
    const nav=descendants(view.transcript).find(n=>n['aria-label']==='Message version 2 of 2');assert.ok(nav);
    assert.ok(!nav.parent.className?.includes('ai-dev-message-actions'));
    const previous=descendants(nav).find(n=>n['aria-label']==='Previous message version'),next=descendants(nav).find(n=>n['aria-label']==='Next message version');
    assert.equal(previous.disabled,false);assert.equal(next.disabled,true);assert.match(nav.textContent,/2 \/ 2/);
    const requests=[];instance._request=async(type,payload)=>{
        requests.push({type,payload});
        instance.events.set(threadId,[{kind:'user-message',text:'Original variant',sequence:1},{kind:'assistant-delta',itemId:'original',sequence:2,delta:'Original reply'}]);
        return {thread:{threadId,archived,messageVersions:{activeId:'original-path',controls:[{...control,versionId:'original',index:1,previousId:null,nextId:'edit'}]}}};
    };
    await instance._switchMessageVersion(view,threadId,control,'original');
    assert.equal(requests[0].type,'thread/version');assert.equal(requests[0].payload.activeVersionId,'edited-path');
    assert.match(view.transcript.textContent,/Original variant/);assert.match(view.transcript.textContent,/Original reply/);
    assert.equal(view.prompt.value,'Keep my unsent draft');assert.equal(instance.threads.get(threadId).archived,archived);
    assert.ok(descendants(view.transcript).some(n=>n['aria-label']==='Message version 1 of 2'));
    instance.threads.get(threadId).activeTurnId='working';instance._renderAll();
    assert.ok(descendants(view.transcript).filter(n=>['Previous message version','Next message version'].includes(n['aria-label'])).every(n=>n.disabled));
});

test('an unsent edited version still offers arrows back to the original and failed switches preserve it',async t=>{
    const {instance,view}=reader(t);instance.supportsMessageVersions=true;instance.views=new Set([view]);
    const control={groupId:'g',versionId:'unsent',sequence:null,index:2,total:2,previousId:'original',nextId:null};
    instance.threads.get('active').messageVersions={activeId:'unsent-path',controls:[control]};instance.events.set('active',[]);
    instance._renderAll=()=>{instance._setViewTab(view,'chat');instance._renderTranscript(view);};instance._renderAll();
    assert.match(view.transcript.textContent,/has not been sent/);assert.match(view.transcript.textContent,/2 \/ 2/);
    const errors=[];instance._notify=text=>errors.push(text);instance._request=async()=>{throw Error('Connection interrupted');};
    await instance._switchMessageVersion(view,'active',control,'original');
    assert.match(errors[0],/Connection interrupted/);assert.equal(instance.versionSwitches.size,0);
    assert.equal(instance.threads.get('active').messageVersions.activeId,'unsent-path');
});
