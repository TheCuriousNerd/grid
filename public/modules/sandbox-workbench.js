// grid-runtime: {"mode":"sandbox-v1","id":"ext.sandbox-workbench","permissions":["ui.controls","ui.widgets","storage","network","world.read","world.edit"],"networkOrigins":["https://example.com"]}
// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// An opt-in walkthrough: every world mutation requires a button click.
let api, panel, widget = null, clicks = 0, entityId = null, note = '', status = 'Ready. Create a cube to try world editing.';
const controls = () => [
    { type: 'text', text: status },
    { type: 'textInput', id: 'note', label: 'Private module note', value: note, maxLength: 500 },
    { type: 'button', id: 'save', label: 'Save note' },
    { type: 'button', id: 'create', label: 'Create a cube' },
    { type: 'button', id: 'move', label: 'Move cube', disabled: !entityId },
    { type: 'button', id: 'surface', label: 'Apply hologram surface', disabled: !entityId },
    { type: 'button', id: 'remove', label: 'Delete demo cube', disabled: !entityId },
    { type: 'button', id: 'widget-create', label: 'Create counter widget', disabled: !!widget },
    { type: 'button', id: 'widget-remove', label: 'Remove counter widget', disabled: !widget },
    { type: 'button', id: 'list', label: 'Read active world' },
    { type: 'button', id: 'network', label: 'Request example.com over HTTPS' },
];
const render = () => api.ui.form.update(panel, controls());
export default {
    async onLoad(host, { previousState }) {
        api = host;
        note = await api.storage.get('note') || '';
        entityId = previousState?.entityId || null;
        clicks = previousState?.clicks || 0;
        panel = await api.ui.form.open({ title: 'Sandbox workbench', controls: controls() });
        api.events.on('widget.action', async event => {
            if (event.handle !== widget || event.id !== 'count') return;
            clicks++;
            await api.widgets.update(widget, {text:`${clicks} clicks`});
        });
        api.events.on('ui.action', async event => {
            if (event.handle !== panel) return;
            if (event.id === 'note') { note = event.value; return; }
            try {
                if (event.id === 'save') { await api.storage.set('note', note); status = 'Note saved in this module’s profile-local storage.'; }
                else if (event.id === 'create') {
                    const cube = await api.world.create({ type:'core:cube', name:'Sandbox workbench cube', position:{x:0,y:1,z:-3}, color:'#54d6b0' });
                    entityId = cube.id; status = 'Created an ordinary authored cube. Grid undo is available.';
                } else if (event.id === 'move') { await api.world.transform({ entityId, transform:{ position:{x:2,y:1,z:-3} } }); status = 'Moved the demo cube.'; }
                else if (event.id === 'surface') { await api.world.configureComponent({ entityId, type:'material-surface', properties:{mode:'surface-shader',shaderPreset:'hologram'} }); status = 'Applied a built-in hologram surface.'; }
                else if (event.id === 'remove') { await api.world.remove({entityId}); entityId = null; status = 'Deleted the demo cube. Grid undo is available.'; }
                else if (event.id === 'widget-create') { widget = await api.widgets.create({id:'counter',title:'Sandbox counter',text:`${clicks} clicks`,actions:[{id:'count',label:'Count'}],placement:'top-right'}); status = 'Counter widget created. Use Grid’s widget controls to dock, move or hide it.'; }
                else if (event.id === 'widget-remove') { await api.widgets.remove(widget); widget = null; status = 'Counter widget removed.'; }
                else if (event.id === 'list') { const result = await api.world.list({limit:10}); status = `${result.total} active objects. First page: ${result.entities.map(e=>e.name||e.type).join(', ')}`; }
                else if (event.id === 'network') { const result = await api.network.request({url:'https://example.com/'}); status = `HTTPS ${result.status}: ${result.text.slice(0,200)}`; }
            } catch (error) { status = error.message; }
            await render();
        });
    },
    onUnload() { return {entityId,clicks}; },
};
