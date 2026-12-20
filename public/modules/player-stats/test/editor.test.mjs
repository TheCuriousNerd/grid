// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import definition, { normalizePanel, panelTitle, mutate } from '../index.js';

// Small DOM fixture exercises the real form and live-editor callbacks, not source strings.
class Node {
    constructor(tag, doc) { this.tagName=tag.toUpperCase(); this.doc=doc; this.children=[]; this.listeners={}; this.dataset={}; this.attrs={}; this.style={setProperty(){}}; this.value=''; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children=[...nodes]; }
    get childNodes(){return this.children;}
    setAttribute(key,value){this.attrs[key]=value;}
    addEventListener(key,fn){this.listeners[key]=fn;}
    contains(node){return this===node || this.children.some(child=>child.contains?.(node));}
    focus(){this.doc.activeElement=this;}
    get selectedOptions(){return this.children.filter(child=>child.value===this.value);}
    get firstChild(){return this.children[0];}
}
function fixture() {
    const doc={activeElement:null,createElement(tag){return new Node(tag,this);}};
    const previous=globalThis.document; globalThis.document=doc;
    const key='04'+'a'.repeat(128);
    const ledger={revision:1,definitions:{health:{label:'Health',min:0,max:100,default:100,enabled:true},energy:{label:'Energy',min:0,max:100,default:100,enabled:false}},players:{[key]:{name:'Alex',values:{health:100,energy:100}}}};
    const module={...definition,alive:true,ledger,views:new Set(),hudViews:new Map(),editors:new Set(),panels:[normalizePanel({id:'vitals'})],message:'',scopeId:'owner:8',grid:{modules:{get(){}}},me:()=>key,scope:()=>({owner:key,layer:8}),level:()=>4,renderPanels(){}};
    module.snapshot=()=>({available:true,canManage:true,...ledger});
    module.api={define:async(id,def)=>{mutate(ledger,{type:'define',stat:id,definition:def});}};
    return {module,doc,ledger,key,restore:()=>{globalThis.document=previous;}};
}
function all(root){return [root,...root.children.flatMap(child=>typeof child==='object'?all(child):[])];}
function labeled(root,name){return all(root).find(node=>node.attrs?.['aria-label']===name);}

test('new custom stat starts enabled, generates an id from its label, and submits a new definition',async()=>{
    const f=fixture(); try {
        const root=f.doc.createElement('div'),view={root,signature:null};f.module.views.add(view);f.module.render();view.newDefinition();
        const label=labeled(root,'Stat label'),id=labeled(root,'Stat id');
        label.value='Focus Power';label.listeners.input();assert.equal(id.value,'focus-power');
        const form=all(root).find(node=>node.tagName==='FORM');
        const submit=all(form).find(node=>node.type==='submit');assert.equal(submit.textContent,'Create stat');
        f.doc.activeElement=submit;form.listeners.submit({preventDefault(){}});await Promise.resolve();await Promise.resolve();
        assert.equal(f.ledger.definitions['focus-power'].enabled,true);
        assert.equal(f.ledger.players[f.key].values['focus-power'],100);
    }finally{f.restore();}
});

test('open editor refreshes definition names and new stat choices without replacing appearance inputs',()=>{
    const f=fixture();try{
        const editor={root:f.doc.createElement('div')};f.module.buildPanelEditor(editor);
        const title=labeled(editor.root,'Panel title');
        assert.ok(labeled(editor.root,'Show Energy'));
        assert.equal(all(editor.root).some(node=>String(node.textContent).includes('(disabled)')),false);
        f.ledger.definitions.energy.label='Mana';
        f.ledger.definitions.focus={label:'Focus',min:0,max:10,default:5,enabled:true};
        editor.preview(f.module.snapshot());
        assert.ok(labeled(editor.root,'Show Mana'));assert.ok(labeled(editor.root,'Show Focus'));
        assert.equal(labeled(editor.root,'Show Energy'),undefined);
        assert.equal(labeled(editor.root,'Panel title'),title);
    }finally{f.restore();}
});

test('HUD has no customization button or automatic player line and provides customization in its menu',()=>{
    const f=fixture();try{
        let opened=null;f.module.openPanels=id=>{opened=id;};
        const widget=f.module.hudDefinition('vitals');assert.equal(widget.actions,undefined);
        const menu=widget.contextMenuItems();assert.equal(menu[0].label,'Customize panel');menu[0].action();assert.equal(opened,'vitals');
        f.module.drawPanel(widget.content,f.module.panels[0],f.module.snapshot());
        assert.equal(all(widget.content).some(node=>node.className==='ps-hud__eyebrow'),false);
        const panel=normalizePanel({title:'{player}',subtitle:'Pilot: {player}'});
        f.module.drawPanel(widget.content,panel,f.module.snapshot());
        assert.equal(panelTitle(panel,f.module.snapshot(),f.key),'Alex');
        assert.equal(widget.content.firstChild.textContent,'Pilot: Alex');
    }finally{f.restore();}
});

test('definition deletion requires choosing a stat and confirming its label',async()=>{
    const f=fixture();try{
        f.module.api.remove=async stat=>mutate(f.ledger,{type:'remove',stat});
        const root=f.doc.createElement('div'),view={root,signature:null};f.module.views.add(view);f.module.render();
        assert.equal(all(root).some(node=>node.textContent==='Delete stat'),false);
        const chooser=labeled(root,'Existing definition');chooser.value='energy';chooser.listeners.change();
        const remove=all(root).find(node=>node.textContent==='Delete stat');assert.ok(remove);
        remove.listeners.click();assert.ok(f.ledger.definitions.energy);
        const confirm=all(root).find(node=>node.textContent==='Delete Energy');assert.ok(confirm);
        f.doc.activeElement=confirm;confirm.listeners.click();await Promise.resolve();await Promise.resolve();
        assert.equal(Object.hasOwn(f.ledger.definitions,'energy'),false);
        assert.equal(Object.hasOwn(f.ledger.players[f.key].values,'energy'),false);
    }finally{f.restore();}
});

test('ordinary visitors have no definition or panel settings controls',()=>{
    const f=fixture();try{
        f.module.level=()=>1;f.module.snapshot=()=>({available:true,canManage:false,...f.ledger});
        const root=f.doc.createElement('div');f.module.views.add({root,signature:null});f.module.render();
        const labels=all(root).map(node=>node.textContent);
        assert.equal(labels.includes('Add custom stat'),false);assert.equal(labels.includes('Customize stat panels'),false);
        assert.ok(labels.includes('Show my panels'));assert.equal(all(root).some(node=>node.tagName==='FORM'),false);
        const hud=f.module.hudDefinition('vitals');assert.deepEqual(hud.contextMenuItems().map(item=>item.label),['View my / party stats']);
        const editor={root:f.doc.createElement('div')};f.module.buildPanelEditor(editor);
        assert.equal(labeled(editor.root,'Panel title'),undefined);
    }finally{f.restore();}
});


test('visitor defaults publication preserves the latest auto-open setting after a focused checkbox edit',async()=>{
    const f=fixture();try{
        const root=f.doc.createElement('div');f.ledger.policy={autoOpen:false,panels:[]};
        f.module.api.configure=async policy=>{f.ledger.policy=policy;};
        const run=async action=>action();f.module.policyControls(root,f.module.snapshot(),run);
        const toggle=labeled(root,'Show visitor panels automatically');toggle.checked=true;toggle.listeners.change();
        await Promise.resolve();assert.equal(f.ledger.policy.autoOpen,true);
        const publish=all(root).find(node=>node.textContent==='Use my panels as visitor defaults');publish.listeners.click();
        await Promise.resolve();assert.equal(f.ledger.policy.autoOpen,true);assert.equal(f.ledger.policy.panels[0].id,'vitals');
    }finally{f.restore();}
});
