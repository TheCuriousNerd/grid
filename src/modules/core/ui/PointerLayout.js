// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Only stable tool IDs cross a reload. A disabled module can return to its old slot.
export const DEFAULT_TOOLBAR_WIDTH = 384;
export const toolbarWidth = value => Number.isFinite(value)
    ? Math.max(260, Math.min(1200, Math.round(value))) : DEFAULT_TOOLBAR_WIDTH;

const ids = values => Array.isArray(values)
    ? [...new Set(values.filter(id => typeof id === 'string' && id.length <= 200))].slice(0, 256) : [];

export function pointerLayout(saved) {
    const custom = [];
    for (const item of Array.isArray(saved?.custom) ? saved.custom : []) {
        if (!/^custom:[\w-]{1,64}$/.test(item?.id) || typeof item?.name !== 'string'
            || !item.name.trim() || custom.some(d => d.id === item.id)) continue;
        custom.push({ id:item.id, name:item.name.trim().slice(0, 32), tools:ids(item.tools) });
        if (custom.length === 32) break;
    }
    const order = Object.fromEntries(Object.entries(saved?.order || {})
        .filter(([key]) => ['left','right','main','drawing','all'].includes(key) || key.startsWith('module:'))
        .map(([key, value]) => [key, ids(value)]));
    return { custom, order, width:toolbarWidth(saved?.width),
        active:typeof saved?.active === 'string' ? saved.active : 'drawing' };
}

export function sortedTools(options, order = []) {
    const remaining = new Map(options.map(tool => [tool.id, tool]));
    const result = [];
    for (const id of order) {
        if (remaining.has(id)) result.push(remaining.get(id));
        remaining.delete(id);
    }
    return result.concat([...remaining.values()]);
}

export function drawers(tools, options, drawingIds) {
    const { custom, order } = tools.layout;
    const groups = new Map();
    for (const tool of options) {
        if (!tool.owner) continue;
        const id = 'module:' + tool.owner;
        if (!groups.has(id)) groups.set(id, {
            id, name: tools.grid.modules.manifests?.get(tool.owner)?.name || tool.owner, tools:[]
        });
        groups.get(id).tools.push(tool);
    }
    const defaults = [
        { id:'drawing', name:'Drawing', tools:options.filter(tool => drawingIds.includes(tool.id)) },
        ...groups.values(), { id:'all', name:'All tools', tools:options }
    ];
    const byId = new Map(options.map(tool => [tool.id, tool]));
    return [
        ...defaults.map(d => ({ ...d, tools:sortedTools(d.tools, order[d.id]) })),
        ...custom.map(d => ({ ...d, custom:true, tools:d.tools.map(id => byId.get(id)).filter(Boolean) }))
    ];
}

export function moveTool(layout, row, visible, id, before) {
    const custom = layout.custom.find(d => d.id === row);
    if (!custom && !visible.includes(id)) return;
    const order = [...new Set([...(custom?.tools || layout.order[row] || []), ...visible])];
    if (before === id || (before && !order.includes(before))) return;
    const next = order.filter(item => item !== id);
    next.splice(before ? next.indexOf(before) : next.length, 0, id);
    if (custom) custom.tools = next;
    else layout.order[row] = next;
}
