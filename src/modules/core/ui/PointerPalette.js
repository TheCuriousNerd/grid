// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { DEFAULT_FLATLAND_MODEL_VIEW } from '../../../core/FlatlandPresentation.js';
import { DEFAULT_TOOLBAR_WIDTH, toolbarWidth, drawers, sortedTools, moveTool } from './PointerLayout.js';
import { inkButton } from './InkPicker.js';
import { createGridIcon, hasGridIcon } from './icons/GridIcon.js';

export const SPATIAL_TOOLS = 'core.ui:spatial-tools';
export const CANVAS_TOOLS = 'core.ui:canvas-tools';
export const inkModes = ['brush', 'erase', 'line', 'rectangle', 'ellipse', 'text', 'fill', 'eyedropper'];
export const drawingTools = [
    ['draw', 'Draw', 'edit'],
    ['erase', 'Erase', 'eraser'], ['line', 'Line', 'drawLine'], ['rectangle', 'Rectangle', 'drawRectangle'],
    ['ellipse', 'Ellipse', 'drawEllipse'], ['text', 'Text', 'drawText'],
    ['fill', 'Fill', 'drawFill'], ['eyedropper', 'Eyedropper', 'eyedropper']
];

export const transformModes = ['scale', 'rotate'];
const builtins = [
    ['default', 'Select', 'pointer'], ['pan', 'Pan', 'move'],
    ['scale', 'Scale', 'scale'], ['rotate', 'Rotate', 'rotate'], ...drawingTools
];

export function pointerToolbarMenu(manager, flatland) {
    const kind = flatland ? CANVAS_TOOLS : SPATIAL_TOOLS;
    const label = flatland ? 'Flatland toolbar' : 'pointer toolbar';
    const toolbar = manager?.get(kind);
    if (!toolbar) return [];
    const show = !toolbar.visible;
    return [{
        label: (show ? 'Show ' : 'Hide ') + label,
        icon: show ? 'grid:visibility' : 'grid:visibilityOff',
        action: () => manager.setVisible(kind, show)
    }];
}

export function node(tag, text = '', className = '') {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    return el;
}

export function action(label, icon, handler, className = '') {
    const button = node('button', '', className);
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.append(createGridIcon(icon, { size:16 }), node('span', label));
    button.addEventListener('click', handler);
    return button;
}

// Keep the managed window and all its controls alive when folding the palette.
// A placed or maximized window owns its own dimensions.
export function foldButton(root) {
    let expanded;
    const button = action('Compact', 'chevronUp', () => {
        const frame = root.closest('.grid-window');
        const compact = root.dataset.compact !== 'true';
        root.dataset.compact = String(compact);
        button.title = compact ? 'Expand' : 'Compact';
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-expanded', String(!compact));
        if (frame && frame.dataset.gridWindowMaximized !== 'true' && frame.style.position === 'fixed') {
            if (compact) expanded = frame.style.height;
            frame.style.height = compact ? '' : expanded;
        }
    }, 'palette-fold');
    button.setAttribute('aria-expanded', 'true');
    return button;
}

export function choices(tools, key, canvas) {
    const options = builtins.map(([id,label,icon]) => ({ id,label,icon }));
    if (key === 'right') options[0] = { id:'default', label:'Menu', icon:'menu' };
    if (!tools.isFlatland()) options[1].label = 'Camera';
    if (key === 'right') options.splice(1,1);
    for (const entry of tools.registry.entries.values()) {
        if ((canvas ? entry.canvas : !entry.onActivate) && tools.available(entry)) options.push(entry);
    }
    return options;
}

const modelViews = [
    ['front','Front','camera'], ['top','Top Down','viewTop'], ['isometric','Isometric','cube']
];
const shapes = drawingTools.filter(([id])=>id === 'rectangle' || id === 'ellipse');

// Both controls keep their normal primary action. Right-click, the corner
// indicator and ArrowDown open the alternatives without hiding the toolbar.
function groupedButton(tools, name, options, current, choose, cycle = false, extraActions = () => []) {
    const button = node('button','','palette-tool palette-group');
    button.type = 'button';
    button.dataset.group = name;
    button.setAttribute('aria-haspopup','menu');
    const corner = node('i');
    const update = () => {
        const [id,label,icon] = options.find(([id])=>id === current()) || options[0];
        if (button.dataset.choice === id) return;
        button.dataset.choice = id;
        if (!cycle) {
            button.dataset.toolButton = 'left';
            button.dataset.tool = id;
        }
        button.replaceChildren(createGridIcon(icon,{size:16}),corner);
        button.setAttribute('aria-label',name+' · '+label);
        button.title = name+' · '+label+(cycle ? ' · Click to cycle' : '')+' · Right-click for choices';
    };
    const open = event => {
        event.preventDefault();
        event.stopPropagation();
        const rect = button.getBoundingClientRect();
        tools.grid.modules.get('core.ui')?.api?.showContextMenu?.(rect.left,rect.bottom+3,
            options.map(([id,label,icon])=>({
                label, icon: id === current() ? 'grid:check' : 'grid:'+icon,
                role:'menuitemradio', checked:id === current(), action:()=>choose(id)
            })).concat(extraActions()));
    };
    button.addEventListener('contextmenu',open);
    button.addEventListener('keydown',event=>{ if (event.key === 'ArrowDown') open(event); });
    button.addEventListener('click', event => {
        if (event.target === corner) return open(event);
        if (!cycle) return choose(current());
        const index = options.findIndex(([id])=>id === current());
        choose(options[(index+1)%options.length][0]);
    });
    button.refreshChoice = update;
    update();
    return button;
}

function modelViewButton(tools) {
    const scene = () => tools.grid.modules.get('core.scene')?.api;
    const current = () => scene()?.getFlatlandModelView?.() || DEFAULT_FLATLAND_MODEL_VIEW;
    const choose = id => scene()?.setFlatlandModelView?.(id);
    return groupedButton(tools,'Model view',modelViews,current,choose,true, () =>
        current() === 'isometric' ? [
            { label:'Turn view left 90°', icon:'grid:rotate', action:()=>scene()?.rotateFlatlandIsometric?.(1) },
            { label:'Turn view right 90°', icon:'grid:rotate', action:()=>scene()?.rotateFlatlandIsometric?.(-1) }
        ] : []);
}

function floorButton(tools) {
    const button = action('Draw on floor', 'grid', () => {
        tools.setPreferences({ flatDrawing: !tools.preferences.flatDrawing });
    }, 'palette-tool');
    button.dataset.floorToggle = '';
    return button;
}

function shapeButton(tools) {
    const current = () => tools.preferences.lastShape || 'rectangle';
    const choose = id => tools.choose('left',id,true);
    return groupedButton(tools,'Shape',shapes,current,choose);
}

function drawerButton(tools) {
    const button = node('button', '', 'palette-group palette-drawer');
    button.type = 'button';
    button.setAttribute('aria-haspopup','menu');
    const corner = node('i');
    const open = event => {
        event.preventDefault();
        event.stopPropagation();
        const rect = button.getBoundingClientRect();
        const { list, current } = button.drawers;
        tools.grid.modules.get('core.ui').api.showContextMenu(rect.left, rect.bottom + 3, [
            ...list.map(d => ({
                label:d.name, icon:d === current ? 'grid:check' : 'grid:layers',
                role:'menuitemradio', checked:d === current, action:() => select(d)
            })),
            { label:'Manage drawers…', icon:'grid:settings', action:() => openEditor(tools) },
            { label:'Reset toolbar layout', icon:'grid:reset', action:() => tools.resetLayout() }
        ]);
    };
    function select(drawer) {
        tools.layout.active = drawer.id;
        tools.saveLayout();
        button.focus();
    }
    button.addEventListener('contextmenu', open);
    button.addEventListener('keydown', event => { if (event.key === 'ArrowDown') open(event); });
    button.addEventListener('click', event => {
        if (event.target === corner) return open(event);
        const { list, current } = button.drawers;
        select(list[(list.indexOf(current) + 1) % list.length]);
    });
    button.update = (list, current) => {
        button.drawers = { list, current };
        button.dataset.drawerName = current.name;
        button.title = current.name + ' · Click to cycle · Right-click for drawers';
        button.setAttribute('aria-label','Tool drawer · ' + current.name);
        button.replaceChildren(createGridIcon(current.id === 'drawing' ? 'palette'
            : current.custom ? 'folder' : current.id === 'all' ? 'layers' : 'puzzle', {size:17}), corner);
    };
    return button;
}

function openEditor(tools) {
    const root = tools.open()?.el?.querySelector('[data-pointer-tools]');
    const editor = root?.querySelector?.('[data-drawer-editor]');
    if (!editor) return;
    if (root.dataset.compact === 'true') root.querySelector('.palette-fold').click();
    editor.open = true;
    editor.querySelector('input').focus();
}

function resizeHandle(tools) {
    const handle = node('button', '', 'palette-resize');
    handle.type = 'button';
    handle.title = 'Resize toolbar · Arrow keys to adjust · Double-click to reset';
    handle.setAttribute('aria-label', 'Resize toolbar');
    handle.dataset.noWidgetDrag = '';
    handle.addEventListener('dblclick', () => tools.resizeToolbar(DEFAULT_TOOLBAR_WIDTH));
    handle.addEventListener('keydown', e => {
        if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        tools.resizeToolbar(toolbarWidth(tools.layout.width + (e.key === 'ArrowLeft' ? -24 : 24)));
    });
    handle.addEventListener('pointerdown', e => {
        if (e.button !== 0 || !e.isPrimary) return;
        e.preventDefault();
        const widget = handle.closest('.grid-widget');
        const initial = widget.getBoundingClientRect();
        const centered = widget.dataset.placement.endsWith('center');
        const fromRight = widget.dataset.placement.endsWith('right');
        const factor = centered ? 2 : fromRight ? -1 : 1;
        const max = widget.dataset.placement === 'free' ? innerWidth - initial.left : innerWidth;
        let width = tools.layout.width;
        handle.setPointerCapture(e.pointerId);
        handle.onpointermove = move => {
            if (move.pointerId !== e.pointerId) return;
            width = toolbarWidth(Math.min(max, initial.width + (move.clientX - e.clientX) * factor));
            widget.style.width = width + 'px';
        };
        handle.onpointerup = handle.onlostpointercapture = end => {
            if (end.pointerId !== e.pointerId) return;
            handle.onpointermove = handle.onpointerup = handle.onlostpointercapture = null;
            if (end.type === 'pointerup') tools.resizeToolbar(width);
            else widget.style.width = tools.layout.width + 'px';
        };
    });
    return handle;
}

// Use pointer capture rather than HTML drag data so a tool cannot become a world drop.
function sortable(button, tools, row, visible) {
    const id = button.dataset.layoutTool;
    button.title += ' · Drag to reorder';
    button.addEventListener('keydown', event => {
        if (!event.altKey || !['ArrowLeft','ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const i = visible.indexOf(id);
        const left = event.key === 'ArrowLeft';
        if (left ? i === 0 : i === visible.length - 1) return;
        moveTool(tools.layout, row, visible, id, visible[left ? i - 1 : i + 2]);
        tools.saveLayout();
    });
    button.addEventListener('pointerdown', start => {
        if (start.target.matches?.('.palette-group > i') || start.button !== 0 || !start.isPrimary) return;
        const strip = button.parentElement;
        const editor = button.closest('[data-pointer-tools]').querySelector('[data-drawer-editor]');
        let target, moved = false;
        button.setPointerCapture(start.pointerId);
        button.onpointermove = e => {
            if (e.pointerId !== start.pointerId) return;
            if (!moved && Math.hypot(e.clientX-start.clientX, e.clientY-start.clientY) < 6) return;
            moved = true;
            button.classList.add('palette-moving');
            target?.element.classList.remove('palette-drop');
            target = null;
            const hit = document.elementFromPoint(e.clientX, e.clientY);
            const dest = hit?.closest('[data-layout-row]');
            if (!dest || (dest !== strip && !(editor?.contains(dest) && dest.dataset.layoutRow.startsWith('custom:')))) return;
            if (dest !== strip && !choices(tools, 'left', true).some(tool => tool.id === id)) return;
            const icons = [...dest.querySelectorAll('[data-layout-tool]')];
            const before = icons.find(icon => {
                const r = icon.getBoundingClientRect();
                return e.clientY < r.top || (e.clientY <= r.bottom && e.clientX < r.left + r.width / 2);
            });
            target = { element:before || dest, row:dest.dataset.layoutRow, before:before?.dataset.layoutTool };
            target.element.classList.add('palette-drop');
        };
        button.onpointerup = button.onlostpointercapture = end => {
            if (end.pointerId !== start.pointerId) return;
            button.onpointermove = button.onpointerup = button.onlostpointercapture = null;
            button.classList.remove('palette-moving');
            target?.element.classList.remove('palette-drop');
            if (!moved || end.type !== 'pointerup') return;
            // Replace the dragged button before the compatibility click can select it.
            if (target) {
                moveTool(tools.layout, target.row, target.row === row ? visible : [], id, target.before);
                tools.saveLayout();
            } else {
                // A cancelled drop must not turn into an assignment or a removal.
                const root = strip.closest('[data-pointer-tools]');
                populate(root, tools);
                tools.refreshPanel(root);
            }
        };
    });
}

function drawerEditor(tools) {
    const editor = node('details', '', 'palette-editor');
    editor.dataset.drawerEditor = '';
    const select = node('select');
    select.setAttribute('aria-label','Active drawer');
    select.addEventListener('change', () => { tools.layout.active = select.value; tools.saveLayout(); });
    const insert = node('select');
    insert.setAttribute('aria-label', 'Add tool to drawer');
    insert.addEventListener('change', () => {
        if (!insert.value) return;
        moveTool(tools.layout, select.value, [], insert.value);
        tools.saveLayout();
    });
    const name = node('input');
    name.placeholder = 'New drawer name';
    name.maxLength = 32;
    name.setAttribute('aria-label', name.placeholder);
    const create = action('Add', 'folderAdd', () => {
        const label = name.value.trim();
        if (!label || editor.list.some(d => d.name.toLowerCase() === label.toLowerCase())) {
            name.setCustomValidity('Enter a unique drawer name.');
            name.reportValidity();
            return;
        }
        const id = 'custom:' + crypto.randomUUID();
        tools.layout.custom.push({ id, name:label, tools:[] });
        name.value = '';
        tools.layout.active = id;
        tools.saveLayout();
    });
    name.addEventListener('input', () => name.setCustomValidity(''));
    name.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) create.click(); });
    const remove = action('Delete','delete', () => {
        tools.layout.custom = tools.layout.custom.filter(d => d.id !== select.value);
        tools.layout.active = 'drawing';
        tools.saveLayout();
    });
    const pick = node('div'), add = node('div'), strip = node('div','','palette-strip');
    const hint = node('small');
    pick.append(select,remove);
    add.append(name,create);
    editor.append(node('summary','Tool drawers'), pick, strip, insert, hint, add);
    editor.update = (list, current) => {
        editor.list = list;
        select.replaceChildren(...list.map(d => {
            const option = node('option', d.name);
            option.value = d.id;
            return option;
        }));
        select.value = current.id;
        create.disabled = tools.layout.custom.length >= 32;
        remove.hidden = insert.hidden = !current.custom;
        if (current.custom) {
            const first = node('option', 'Add a tool…');
            first.value = '';
            insert.replaceChildren(first, ...choices(tools, 'left', true).map(tool => {
                const option = node('option', tool.label);
                option.value = tool.id;
                option.disabled = current.tools.some(t => t.id === tool.id);
                return option;
            }));
        }
        hint.textContent = current.custom ? 'Drag tools here from either row above. Click an icon here to remove it.'
            : 'Drag icons to reorder. Add a drawer to mix tools from different rows.';
        strip.dataset.layoutRow = current.id;
        const focused = strip.contains?.(document.activeElement) && document.activeElement.dataset.layoutTool;
        const visible = current.tools.map(tool => tool.id);
        strip.replaceChildren(...current.tools.map(tool => {
            const button = action(current.custom ? 'Remove ' + tool.label : tool.label, tool.icon, () => {
                if (!current.custom) return;
                const drawer = tools.layout.custom.find(d => d.id === current.id);
                drawer.tools = drawer.tools.filter(id => id !== tool.id);
                tools.saveLayout();
            }, 'palette-tool');
            button.dataset.layoutTool = tool.id;
            sortable(button, tools, current.id, visible);
            return button;
        }));
        if (focused) [...strip.children].find(b => b.dataset.layoutTool === focused)?.focus();
    };
    return editor;
}

export function populate(root, tools) {
    const list = drawers(tools, choices(tools,'left',true), drawingTools.map(([id]) => id));
    const current = list.find(d => d.id === tools.layout.active) || list[0];
    root.querySelector('[data-drawer-switch]')?.update(list, current);
    root.querySelector('[data-drawer-editor]')?.update(list, current);
    for (const strip of root.querySelectorAll('[data-tool-strip]')) {
        const key = strip.dataset.toolStrip;
        const canvas = root.dataset.canvasTools === 'true';
        const drawing = strip.dataset.row === 'drawing';
        const row = canvas ? drawing ? current.id : 'main' : key;
        if (strip.dataset.layoutRow !== row) strip.scrollLeft = strip.scrollTop = 0;
        strip.dataset.layoutRow = row;
        if (drawing) {
            strip.dataset.drawerName = current.name;
            strip.setAttribute('aria-label', current.name);
        }
        // The stock drawing row shares one shape switch. Custom rows can pin
        // either shape independently, even when the other was used last.
        const grouped = drawing && current.id === 'drawing';
        const options = drawing ? current.tools.filter(tool => !grouped || tool.id !== 'ellipse')
            : sortedTools(choices(tools, key, canvas).filter(tool =>
                !canvas || ['default','pan','scale','rotate'].includes(tool.id)), tools.layout.order[row]);
        const buttons = options.map(option => {
            const { id, label, icon, shortcut } = option;
            if (grouped && id === 'rectangle') return shapeButton(tools);
            if (option.onActivate) {
                const activate = event => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (tools.registry.entries.get(id) === option && tools.available(option)) {
                        tools.invoke(option, 'onActivate', { anchor:button });
                    }
                };
                const button = action(label, icon, activate, 'palette-tool');
                button.dataset.tool = id;
                if (option.dropdown) {
                    button.classList.add('palette-group');
                    button.append(node('i'));
                    button.setAttribute('aria-haspopup', 'dialog');
                    button.addEventListener('contextmenu', activate);
                    button.addEventListener('keydown', e => {
                        if (e.key === 'ArrowDown') activate(e);
                    });
                }
                return button;
            }
            const button = action(label, icon, () => tools.choose(key, id, canvas), 'palette-tool');
            button.dataset.toolButton = key;
            button.dataset.tool = id;
            button.setAttribute('aria-label', (canvas ? '' : key === 'left' ? 'Left mouse: ' : 'Right mouse: ') + label);
            if (canvas && id === 'draw') {
                button.title += ' · Right-click for brush size and opacity';
                button.setAttribute('aria-haspopup', 'dialog');
                button.setAttribute('aria-expanded', 'false');
                const open = event => {
                    event.stopPropagation();
                    event.preventDefault();
                    tools.openBrushSettings(button);
                };
                button.addEventListener('contextmenu', open);
                button.addEventListener('keydown', event => { if (event.key === 'ArrowDown') open(event); });
            }
            if (shortcut) {
                button.title += ' (' + shortcut + ')';
                button.setAttribute('aria-keyshortcuts', shortcut);
            }
            return button;
        });
        const visible = options.map(option => option.id);
        buttons.forEach((button, index) => {
            button.dataset.layoutTool = visible[index];
            sortable(button, tools, row, visible);
        });
        if (canvas && !drawing) buttons.push((tools.isFlatland() ? modelViewButton : floorButton)(tools));
        if (drawing && !buttons.length) {
            buttons.push(action('Add tools…','folderAdd', () => openEditor(tools)));
        }
        const focus = document.activeElement;
        const previous = strip.scrollLeft;
        const hadFocus = strip.contains?.(focus);
        if (strip.replaceChildren) strip.replaceChildren(...buttons);
        else strip.append(...buttons);
        strip.scrollLeft = previous;
        if (hadFocus && focus?.dataset?.group) {
            buttons.find(button => button.dataset.group === focus.dataset.group)?.focus();
        } else if (hadFocus && focus?.dataset?.toolButton === key) {
            buttons.find(button => button.dataset.tool === focus.dataset.tool)?.focus();
        }
        strip.onkeydown = event => {
            if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
            const index = options.findIndex(item => item.shortcut === event.key.toLowerCase());
            if (index < 0) return;
            event.preventDefault();
            if (!event.repeat) buttons[index].click();
        };
    }
}

const styles = `
.grid-pointer-tools { display:grid;gap:10px;color:#e2e8f0;font:12px/1.4 system-ui;min-width:0; }
.grid-pointer-tools * { box-sizing:border-box }
.grid-pointer-tools :is(section, .palette-strip) { min-width:0 }
.grid-pointer-tools button { display:inline-flex;align-items:center;justify-content:center;gap:5px;cursor:pointer;font:inherit;border-radius:6px;height:30px;border:1px solid transparent;color:#acb6cc;background:transparent;padding:0 7px; }
.grid-pointer-tools button:hover { color:white;background:#303448 }
.grid-pointer-tools button:focus-visible { outline:2px solid #a5b4fc;outline-offset:-2px }
.grid-pointer-tools button[aria-pressed=true] { color:#eef2ff;background:#393c71;border-color:#818cf8 }
.grid-pointer-tools .palette-head,.grid-pointer-tools footer,.grid-pointer-tools .palette-strip { display:flex;align-items:center;gap:4px; }
.grid-pointer-tools .palette-head { margin-bottom:4px;gap:8px }
.grid-pointer-tools .palette-head strong { flex:none }
.grid-pointer-tools .palette-head small { color:#a5b4fc;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:11px }
.grid-pointer-tools .palette-head button { margin-left:auto;height:24px; }
.grid-pointer-tools .palette-head button:not([hidden]) + button { margin-left:0 }
.grid-pointer-tools .palette-strip { overflow-x:auto;scrollbar-width:thin;padding:3px;background:#202331;border-radius:8px }
.grid-pointer-tools .palette-tool { flex:1 0 28px;padding:0 }
.grid-pointer-tools:not([data-compact=true],[data-canvas-tools]) .palette-strip { flex-wrap:wrap }
.grid-pointer-tools .palette-strip:has(> :nth-child(11)) .palette-tool { flex-grow:0 }
.grid-pointer-tools .palette-tool span,.grid-pointer-tools .palette-fold span { display:none }
.grid-pointer-tools .palette-fold[aria-expanded=false] svg { transform:rotate(180deg) }
.grid-pointer-tools footer { border-top:1px solid #343849;padding-top:7px }
.grid-pointer-tools footer button:first-child { color:#c7d2fe;margin-right:auto }
.grid-pointer-tools .palette-options { display:flex;flex-wrap:wrap;gap:10px;padding:8px 2px 0;color:#cbd5e1;font-size:11px }
.grid-pointer-tools .palette-options[hidden],.grid-pointer-tools [hidden] { display:none }
.grid-pointer-tools label { display:flex;gap:4px;align-items:center;cursor:pointer }
.grid-pointer-tools input { margin:0;accent-color:#818cf8 }
.grid-pointer-tools[data-compact=true] { gap:4px;grid-template-columns:minmax(0,1fr) auto }
.grid-pointer-tools[data-compact=true] section { display:flex;align-items:center;gap:6px }
.grid-pointer-tools[data-compact=true] .palette-head { margin:0 }
.grid-pointer-tools[data-compact=true] .palette-strip { flex:1;gap:2px }
.grid-pointer-tools[data-compact=true] .palette-tool { flex-basis:26px }
.grid-pointer-tools[data-compact=true] :is(.palette-head span,small,.palette-head button,.palette-options,footer button:not(.palette-fold)) { display:none }
.grid-pointer-tools[data-compact=true] footer { grid-column:2;grid-row:1/3;border:0;padding:0 }
.grid-pointer-tools[data-canvas-tools=true] { display:grid;container-type:inline-size;position:relative;cursor:grab;user-select:none;grid-template-columns:32px minmax(0,1fr) 30px 32px 32px;gap:4px;padding:6px 15px 6px 6px;background:#14141ef5;border:1px solid #41465b;border-radius:12px;box-shadow:0 4px 14px #0005;align-items:center }
.grid-pointer-tools[data-canvas-tools=true] .palette-strip { flex:1;flex-wrap:wrap;overflow-y:hidden;gap:2px }
.grid-pointer-tools[data-canvas-tools=true] .palette-tool { flex:1 0 32px;max-width:54px;min-width:30px }
.grid-pointer-tools .palette-group { position:relative }
.grid-pointer-tools .palette-group i { position:absolute;right:0;bottom:0;width:11px;height:11px }
.grid-pointer-tools .palette-group i::after { content:'';position:absolute;right:3px;bottom:3px;border:2.5px solid transparent;border-right-color:currentColor;border-bottom-color:currentColor }
.grid-pointer-tools .palette-group i:hover { color:white }
.grid-pointer-tools[data-canvas-tools] [data-row=drawing] { grid-column:1/-1;grid-row:2;flex-wrap:wrap;max-height:30vh;overflow-y:auto }
.grid-pointer-tools [data-row=drawing]::after { content:attr(data-drawer-name);flex:0 1 auto;max-width:36%;min-width:0;margin-left:auto;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:#abb6d1;font-size:11px }
.grid-pointer-tools [data-row=drawing]:has(> :nth-child(7))::after { display:none }
.grid-pointer-tools button[data-canvas-color] { width:28px;height:28px;padding:0;border-radius:7px;border:1px solid #525974;box-shadow:inset 0 0 0 3px #202331 }
.grid-pointer-tools button[data-canvas-color]:is(:hover,[aria-expanded=true]) {border-color:#a5b4fc}
.grid-pointer-tools[data-canvas-tools=true] > button span { display:none }
.grid-pointer-tools button svg { flex:none }
.grid-pointer-tools [data-layout-tool] { touch-action:none }
.grid-pointer-tools .palette-moving { opacity:.45;cursor:grabbing }
.grid-pointer-tools .palette-drop { box-shadow:inset 3px 0 #a5b4fc }
.grid-pointer-tools .palette-strip.palette-drop { box-shadow:inset -3px 0 #a5b4fc }
.grid-pointer-tools .palette-drawer { color:#ccd3ff;background:#333756;padding:0; }
.grid-pointer-tools .palette-resize { position:absolute;top:4px;right:0;height:calc(100% - 8px);width:14px;cursor:ew-resize;touch-action:none;padding:0 }
.grid-pointer-tools .palette-resize::after { content:'';height:26px;width:3px;background:#8791ad;border-radius:4px }
.grid-widget[data-placement$="-right"] .palette-resize { left:0;right:auto }
.grid-widget[data-placement$="-right"] .grid-pointer-tools[data-canvas-tools] { padding-left:15px;padding-right:6px }
.grid-pointer-tools .palette-editor { min-width:0;display:block;color:#bdc8e0 }
.grid-pointer-tools[data-compact=true] .palette-editor { display:none }
.grid-pointer-tools .palette-editor summary { cursor:pointer;color:#c7d2fe;font-weight:600 }
.grid-pointer-tools .palette-editor > div { display:flex;gap:4px;margin-top:6px }
.grid-pointer-tools .palette-editor input,.grid-pointer-tools .palette-editor select { flex:1;min-width:0;border-radius:6px;border:1px solid #41465b;padding:4px 8px;background:#202331;color:inherit;font:inherit }
.grid-pointer-tools .palette-editor > select { margin-top:6px;width:100% }
.grid-pointer-tools .palette-editor button:not(.palette-tool) { background:#333756;color:#e2e8f0 }
.grid-pointer-tools .palette-editor .palette-strip { min-height:38px;flex-wrap:wrap;border:1px dashed #62698a }
.grid-pointer-tools .palette-editor .palette-tool { flex-grow:0 }
.grid-pointer-tools .palette-editor .palette-strip:empty::after { content:'Drop tools here';margin:auto }
.grid-pointer-tools .palette-editor small { display:block;margin:5px 0;font-size:11px }
@media (pointer:coarse) { .grid-pointer-tools .palette-editor input { font-size:16px } }
@media (max-width:420px) {
    .grid-pointer-tools[data-canvas-tools=true] { gap:2px;padding:4px 14px 4px 4px }
    .grid-pointer-tools[data-canvas-tools=true] > button { padding:0 3px }
}
@container (max-width:330px) {
    .grid-pointer-tools[data-canvas-tools] .palette-drawer { grid-column:1/3;min-width:0;justify-content:flex-start;padding:0 9px }
    .grid-pointer-tools[data-canvas-tools] .palette-drawer::after { content:attr(data-drawer-name);white-space:nowrap;overflow:hidden;text-overflow:ellipsis }
    .grid-pointer-tools[data-canvas-tools] [data-layout-row=main] { grid-column:1/-1;grid-row:2 }
    .grid-pointer-tools[data-canvas-tools] [data-row=drawing] { grid-row:3 }
    .grid-pointer-tools[data-canvas-tools] [data-row=drawing]::after { display:none }
    .grid-pointer-tools[data-canvas-tools=true] .palette-tool { min-width:24px;flex-basis:26px }
}
`;

export function buildPalette(tools, buttonKey = null, canvas = false) {
    const root = node('div', '', 'grid-pointer-tools');
    root.dataset.pointerTools = '';
    if (canvas) root.dataset.canvasTools = 'true';
    if (buttonKey) root.dataset.pointerButton = buttonKey;
    if (!canvas && !buttonKey) root.addEventListener('contextmenu', event => {
        const ui = tools.grid.modules.get('core.ui');
        const items = pointerToolbarMenu(ui?.widgetManager, tools.isFlatland());
        if (!items.length) return;
        event.preventDefault();
        event.stopPropagation();
        ui.api.showContextMenu(event.clientX, event.clientY, items);
    });
    root.append(node('style', styles));
    if (canvas) {
        const toggle = drawerButton(tools);
        toggle.dataset.drawerSwitch = '';
        root.dataset.widgetDragGrip = '';
        root.append(toggle, resizeHandle(tools));
    }
    for (const event of ['keydown','keyup']) root.addEventListener(event, e => e.stopPropagation());
    for (const key of buttonKey ? [buttonKey] : ['left','right']) {
        const strip = node('div', '', 'palette-strip');
        strip.dataset.toolStrip = key;
        strip.setAttribute('role', 'group');
        strip.setAttribute('aria-label', canvas ? 'Canvas tools' : key + ' mouse tools');
        if (canvas) {
            const drawing = node('div', '', 'palette-strip');
            drawing.dataset.toolStrip = key;
            drawing.dataset.row = 'drawing';
            drawing.setAttribute('role', 'group');
            drawing.setAttribute('aria-label', 'Drawing tools');
            root.append(strip, drawing);
            break;
        }
        const section = node('section');
        const head = node('div', '', 'palette-head');
        const status = node('small');
        status.dataset.pointerStatus = key;
        const options = node('div', '', 'palette-options');
        options.hidden = true;
        const toggle = action('Options', 'tune', () => {
            options.hidden = !options.hidden;
            toggle.setAttribute('aria-expanded', String(!options.hidden));
        });
        toggle.setAttribute('aria-expanded', 'false');
        toggle.setAttribute('aria-label', key + ' mouse options');
        const title = node('strong', key === 'left' ? 'L' : 'R');
        title.append(node('span', key === 'left' ? 'eft mouse' : 'ight mouse'));
        const settings = action('Settings', 'settings', () => tools.openSettings(key));
        settings.dataset.rowSettings = key;
        head.append(title, status, settings, toggle);
        const chip = (preference, label) => {
            const row = node('label');
            const input = node('input');
            input.type = 'checkbox';
            input.dataset.preference = preference;
            input.addEventListener('change', () => tools.setPreferences({ [preference]:input.checked }));
            row.append(input,node('span',label));
            options.append(row);
        };
        if (key === 'left') {
            chip('leftClickSelection','Click select');
            chip('leftDragSelection','Drag select');
        }
        chip(key+'DragCamera','Camera drag');
        section.append(head, strip, options);
        root.append(section);
    }
    if (canvas) {
        const settings = action('Tool settings', 'settings', () => tools.openSettings('left'));
        settings.dataset.toolSettings = '';
        const color = inkButton(tools);
        color.dataset.canvasColor = '';
        root.append(color, settings, action('Pointer Tools','more', () => tools.open()));
    } else {
        if (!buttonKey) root.append(drawerEditor(tools));
        const footer = node('footer');
        const reset = action('Reset', 'reset', () => tools.reset(buttonKey));
        reset.title = buttonKey ? 'Reset assignment and icon order' : 'Reset assignments, icon order and toolbar width. Keep custom drawers.';
        reset.setAttribute('aria-label', buttonKey ? 'Reset '+buttonKey+' mouse action' : 'Reset mouse actions');
        footer.append(action('Drawing Tools','palette', () => tools.openDrawingTools()), reset);
        if (!buttonKey) footer.append(foldButton(root));
        root.append(footer);
    }
    populate(root, tools);
    tools.refreshPanel(root);
    return { title:'Pointer Tools', content:root, width:buttonKey ? 324 : 376, height:buttonKey ? 182 : null, resizable:true };
}

// The registry object survives a UI reload. Disposers held by foreign contexts
// therefore remove exactly their original entry, even after a UI replacement.
export class PointerRegistry {
    entries = new Map();
    assigned = {};
    flatlandAssigned = {};

    registerAction(definition, options) {
        if (typeof definition.onActivate !== 'function' || definition.onStart !== undefined
            || definition.shortcut != null || definition.canvas === false) {
            throw new TypeError('Toolbar actions require onActivate and cannot take pointer assignments');
        }
        return this._register(definition, options);
    }

    register(definition, options) {
        if (typeof definition.onStart !== 'function' || definition.onActivate !== undefined) {
            throw new TypeError('Pointer tools require onStart');
        }
        return this._register(definition, options);
    }

    _register(definition, { owner } = {}) {
        const { id, label, icon, shortcut } = definition;
        if (typeof owner !== 'string' || !owner || owner !== owner.trim() || owner.length > 128
            || typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)
            || typeof label !== 'string' || !label.trim()) {
            throw new TypeError('Pointer tools require an owner, id and label');
        }
        const key = owner + ':' + id;
        if (this.entries.has(key)) throw new Error('Duplicate pointer tool ' + key);
        if (shortcut != null && (typeof shortcut !== 'string' || !/^[a-z0-9]$/.test(shortcut)
            || [...this.entries.values()].some(entry => entry.shortcut === shortcut))) {
            throw new Error('Pointer tool shortcuts must be unique lowercase letters or digits');
        }
        const entry = Object.freeze({ ...definition, owner, id:key, label:label.trim().slice(0,64),
            icon:hasGridIcon(icon) ? icon : 'puzzle', canvas:definition.canvas !== false });
        this.entries.set(key, entry);
        this.changed?.();
        return () => {
            if (this.entries.get(key) !== entry) return;
            this.entries.delete(key);
            this.changed?.();
        };
    }
}
