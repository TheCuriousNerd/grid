// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import definition, { normalizePanel, panelRows } from '../index.js';

const self = '04' + 'a'.repeat(128);
const remote = '04' + 'b'.repeat(128);
const snapshot = {
    available: true, definitions: {
        health: { label: 'Health', min: 20, max: 120, enabled: true },
        mana: { label: 'Mana', min: 0, max: 50, enabled: true },
        energy: { label: 'Energy', min: 0, max: 100, enabled: false }
    },
    players: { [self]: { values: { health: 70, mana: 10, energy: 80 } }, [remote]: { values: { health: 120, mana: 0 } } }
};

test('saved presentation config has bounded sizes and safe CSS values', () => {
    const panel = normalizePanel({ id: '../bad', width: 10000, barHeight: -2, opacity: 9, radius: -8,
        background: 'url(https://bad.test)', accent: '#ff00aa', text: 'red',
        theme: 'bad', style: 'bad', stats: ['mana','health','mana','__proto__'],
        colors: { health: 'url(x)', mana: '#123456', __proto__: {} } });
    assert.match(panel.id, /^[a-f0-9-]+$/);
    assert.deepEqual([panel.width, panel.barHeight, panel.opacity, panel.radius], [600,4,1,0]);
    assert.equal(panel.background, '#101827'); assert.equal(panel.text, '#edf5ff');
    assert.equal(panel.accent, '#ff00aa'); assert.equal(panel.colors.health, '#34d399');
    assert.equal(panel.colors.mana, '#123456');
    assert.deepEqual(panel.stats, ['mana','health']);
    assert.equal(panel.style, 'bars'); assert.equal(panel.theme, 'glass');
});

test('HUD rows preserve custom order, range minimums, and explicit player selection', () => {
    const panel = normalizePanel({ stats: ['mana','energy','health','removed'] });
    const rows = panelRows(panel, snapshot, self);
    assert.deepEqual(rows.map(row=>[row.id,row.fraction]), [['mana',.2],['health',.5]]);
    panel.player = remote;
    assert.deepEqual(panelRows(panel,snapshot,self).map(row=>row.fraction), [0,1]);
    assert.deepEqual(panelRows(panel,{...snapshot,available:false},self), []);
    assert.deepEqual(panelRows(panel,snapshot,'missing'), panelRows(panel,snapshot,self));
    panel.player='self'; assert.deepEqual(panelRows(panel,snapshot,'missing'), []);
});

test('panel synchronization keeps the mounted widget rather than replacing its binding', () => {
    const widgets = new Map(); let creations = 0, paints = 0;
    const ui = { getWidget: id=>widgets.get(id), createWidget: options=>{ creations++; widgets.set(options.id,options); } };
    const module = { ...definition, alive: true, scope:()=>({owner:self,layer:7}), canManageHere:()=>true, panels: [normalizePanel({id:'vitals'})], apiOf:()=>ui, renderPanels:()=>paints++ };
    module.syncPanels(); module.syncPanels();
    assert.equal(creations,1); assert.equal(paints,2);
    widgets.clear(); module.syncPanels(); assert.equal(creations,2);
});

test('failed persistence leaves panel configuration and widget instances untouched', () => {
    const panel = normalizePanel({ id:'vitals' }); let removed = false;
    const module = { ...definition, canManageHere:()=>true, panels:[panel], grid:{storage:{set:()=>{throw Error('quota');}}}, apiOf:()=>({removeWidget:()=>{removed=true;}}) };
    assert.throws(()=>module.savePanels([]),/quota/);
    assert.equal(module.panels[0],panel); assert.equal(removed,false);
});

test('invalid saved records recover defaults and absent or nonfinite values never produce bars', () => {
    assert.equal(normalizePanel(null).title, 'Vitals');
    const panel = normalizePanel({ stats: ['health','mana'] });
    const damaged = structuredClone(snapshot); damaged.players[self].values.health = NaN;
    assert.deepEqual(panelRows(panel,damaged,self).map(row=>row.id), ['mana']);
    damaged.players[self].values.mana = Infinity;
    assert.deepEqual(panelRows(panel,damaged,self), []);
});
