// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { DEFAULT_FLATLAND_MODEL_VIEW } from '../../../core/FlatlandPresentation.js';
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
        if ((!canvas || entry.canvas) && tools.available(entry)) options.push(entry);
    }
    return options;
}

const modelViews = [
    ['front','Front','camera'], ['top','Top Down','viewTop'], ['isometric','Isometric','cube']
];
const shapes = drawingTools.filter(([id])=>id === 'rectangle' || id === 'ellipse');

// Both controls keep their normal primary action. Right-click, the corner
// indicator and ArrowDown open the alternatives without hiding the toolbar.
function groupedButton(tools, name, options, current, choose, cycle = false) {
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
            })));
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
    return groupedButton(tools,'Model view',modelViews,current,choose,true);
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

export function populate(root, tools) {
    for (const strip of root.querySelectorAll('[data-tool-strip]')) {
        const key = strip.dataset.toolStrip;
        const canvas = root.dataset.canvasTools === 'true';
        const drawing = strip.dataset.row === 'drawing';
        const options = choices(tools, key, canvas).filter(({id}) =>
            !canvas || (id !== 'ellipse' && drawingTools.some(([tool]) => tool === id) === drawing));
        const viewControl = tools.isFlatland() ? modelViewButton : floorButton;
        if (canvas && !drawing) options.splice(4, 0, viewControl);
        const buttons = options.map(option => {
            if (option === viewControl) return viewControl(tools);
            const { id, label, icon, shortcut } = option;
            if (canvas && id === 'rectangle') return shapeButton(tools);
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
.grid-pointer-tools[data-canvas-tools=true] { display:grid;grid-template-columns:26px minmax(0,1fr) 30px 32px 32px;gap:4px;padding:5px;background:#14141ef5;border:1px solid #41465b;border-radius:12px;box-shadow:0 4px 14px #0005;align-items:center }
.grid-pointer-tools[data-canvas-tools=true] .palette-strip { flex:1;flex-wrap:nowrap;overflow-y:hidden;gap:2px }
.grid-pointer-tools[data-canvas-tools=true] .palette-tool { flex:1 1 30px;min-width:26px }
.grid-pointer-tools .palette-group { position:relative }
.grid-pointer-tools .palette-group i { position:absolute;right:0;bottom:0;width:11px;height:11px }
.grid-pointer-tools .palette-group i::after { content:'';position:absolute;right:3px;bottom:3px;border:2.5px solid transparent;border-right-color:currentColor;border-bottom-color:currentColor }
.grid-pointer-tools .palette-group i:hover { color:white }
.grid-pointer-tools [data-row=drawing] { grid-column:1/-1;grid-row:2 }
.grid-pointer-tools button[data-canvas-color] { width:28px;height:28px;padding:0;border-radius:7px;border:1px solid #525974;box-shadow:inset 0 0 0 3px #202331 }
.grid-pointer-tools button[data-canvas-color]:is(:hover,[aria-expanded=true]) {border-color:#a5b4fc}
.grid-pointer-tools[data-canvas-tools=true] > button span { display:none }
.grid-pointer-tools button svg { flex:none }
.grid-pointer-tools .palette-grip { display:grid;place-items:center;color:#94a3b8;cursor:grab;touch-action:none;user-select:none;flex:0 0 24px;height:34px }
.grid-pointer-tools .palette-grip:hover { color:#fff }
.grid-widget--dragging .palette-grip { cursor:grabbing }
@media (max-width:420px) {
    .grid-pointer-tools[data-canvas-tools=true] { gap:2px;padding:3px }
    .grid-pointer-tools[data-canvas-tools=true] > button { padding:0 3px }
    .grid-pointer-tools[data-canvas-tools=true] .palette-grip { flex-basis:20px }
    .grid-pointer-tools[data-canvas-tools=true] .palette-tool { min-width:24px }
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
        const grip = node('span', '', 'palette-grip');
        grip.title = 'Drag toolbar';
        grip.dataset.widgetDragGrip = '';
        grip.append(createGridIcon('move', { size:16 }));
        root.append(grip);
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
        const footer = node('footer');
        const reset = action('Reset', 'reset', () => tools.reset(buttonKey));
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

    register(definition, { owner } = {}) {
        const { id, label, icon, shortcut, onStart } = definition;
        if (typeof owner !== 'string' || !owner || owner !== owner.trim() || owner.length > 128
            || typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)
            || typeof label !== 'string' || !label.trim() || typeof onStart !== 'function') {
            throw new TypeError('Pointer tools require an owner, id, label and onStart');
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
