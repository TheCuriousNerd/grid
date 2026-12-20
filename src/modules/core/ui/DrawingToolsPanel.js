// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { inkButton, updateInkButton } from './InkPicker.js';
import { createGridIcon } from './icons/GridIcon.js';
import { action, drawingTools, foldButton } from './PointerPalette.js';
const BRUSH_DEFAULTS = Object.freeze({ width:0.04, opacity:1, thickness:0.01, distance:3, color:'#ffcc00' });
const SVG_NS = 'http://www.w3.org/2000/svg';

function element(tag, text = '', className = '') {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
}

export function buildDrawingTools(tools) {
    const root = element('div', '', 'grid-drawing-tools');
    root.dataset.drawingTools = '';
    const style = element('style');
    style.textContent = `
        .grid-drawing-tools { display:grid;gap:10px;color:#e2e8f0;font:13px/1.5 system-ui; }
        .grid-drawing-tools p { margin:0;color:#94a3b8;font-size:11px; }
        .grid-drawing-tools button,.grid-drawing-tools input { font:inherit;box-sizing:border-box; }
        .grid-drawing-tools input:focus-visible,.grid-drawing-tools button:focus-visible { outline:2px solid #a5b4fc;outline-offset:3px; }
        .grid-drawing-tools input:not([type="range"],[type="checkbox"]) { min-width:0;width:100%;height:29px;background:#202331;color:#e2e8f0;border:1px solid #343849;border-radius:6px;padding:5px 8px; }
        .grid-drawing-tools input[type="range"] { min-width:0;width:100%;accent-color:#818cf8;cursor:pointer; }
        .grid-drawing-tools .drawing-field { display:grid;grid-template-columns:88px minmax(45px,1fr) 66px;align-items:center;gap:8px; }
        .grid-drawing-tools .drawing-preview { display:block;width:100%;height:44px;border:1px solid #343849;border-radius:8px;background:#202331; }
        .grid-drawing-tools .drawing-toolbar { display:flex;align-items:center;flex-wrap:wrap;gap:4px;border-bottom:1px solid #343849;padding-bottom:8px; }
        .grid-drawing-tools .drawing-tool { min-height:30px;padding:4px 10px;border:1px solid #343849;border-radius:6px;background:#202331;color:#94a3b8;cursor:pointer; }
        .grid-drawing-tools .drawing-tool[aria-pressed="true"] { border-color:#818cf8;background:rgba(99,102,241,.22);color:#e0e7ff; }
        .grid-drawing-tools .drawing-flatland { display:flex;align-items:center;gap:8px;cursor:pointer;min-height:26px;color:#cbd5e1; }
        .grid-drawing-tools .drawing-flatland:hover { color:#fff; }
        .grid-drawing-tools .drawing-flatland:has(:checked) { color:#c7d2fe; }
        .grid-drawing-tools input[type="checkbox"] { width:16px;height:16px;accent-color:#818cf8;margin:0 2px 0 auto;cursor:pointer; }
        .grid-drawing-tools .drawing-brush-controls { display:grid;gap:10px; }
        .grid-drawing-tools .drawing-erase-controls { display:grid;gap:10px; }
        .grid-drawing-tools[data-drawing-mode="erase"] .drawing-brush-controls,
        .grid-drawing-tools:not([data-drawing-mode="erase"]) .drawing-erase-controls,
        .grid-drawing-tools:is([data-drawing-mode="fill"],[data-drawing-mode="eyedropper"]) :is(.drawing-flatland,details,.drawing-reset),
        .grid-drawing-tools:is([data-drawing-mode="text"],[data-drawing-mode="fill"],[data-drawing-mode="eyedropper"]) :is(.drawing-preview,.drawing-field:not(.ink-color),.opacity-row),
        .grid-drawing-tools[data-drawing-mode="erase"] :is(.drawing-flatland,.drawing-reset),
        .grid-drawing-tools[data-compact="true"] :is(details,.drawing-preview,.drawing-reset,.drawing-hint,.opacity-row,.drawing-erase-controls p),
        .grid-drawing-tools[data-flatland="true"] .drawing-flatland { display:none; }
        .grid-drawing-tools[data-drawing-surface="floor"] [data-drawing-distance] { display:none; }
        .grid-drawing-tools .drawing-erase-modes { display:flex;gap:8px; }
        .grid-drawing-tools .drawing-reset { display:flex;align-items:center;justify-content:center;gap:7px;min-height:28px;border:1px solid #343849;border-radius:6px;background:transparent;color:#94a3b8;cursor:pointer; }
        .grid-drawing-tools .palette-fold { margin-left:auto;cursor:pointer;display:flex;align-items:center;background:transparent;border:0;color:#c7d2fe;padding:5px }
        .grid-drawing-tools .palette-fold span { display:none }
        .grid-drawing-tools .palette-fold[aria-expanded=false] svg { transform:rotate(180deg) }
        .grid-drawing-tools details { display:grid;gap:8px }
        .grid-drawing-tools details > * { margin-top:7px }
        .grid-drawing-tools summary { cursor:pointer;color:#b8c0dc }
        .grid-drawing-tools .swatches { display:flex;gap:5px;align-items:center;grid-column:2/-1;flex-wrap:wrap }
        .grid-drawing-tools .swatches button { padding:0;flex:none;width:21px;height:21px;border-radius:50%;cursor:pointer;border:1px solid #ffffff40 }
        .grid-drawing-tools .swatches button[aria-pressed=true] { outline:2px solid #b4bcff;outline-offset:1px }
        .grid-drawing-tools .swatches [data-ink-button] { flex:1;min-width:30px;height:27px;border-radius:6px;box-shadow:inset 0 0 0 3px #202331 }
        .grid-drawing-tools .drawing-hint { display:flex;align-items:center;gap:8px }
        .grid-drawing-tools .drawing-hint button { margin-left:auto }
        .grid-drawing-tools .drawing-toolbar .drawing-tool { display:grid;place-items:center;padding:0;flex:1 0 28px }
        .grid-drawing-tools .drawing-toolbar .drawing-tool span { display:none }
        .grid-drawing-tools .drawing-toolbar .palette-fold { margin-left:5px }
        .grid-drawing-tools :is(.drawing-tool,.drawing-reset)[hidden] { display:none }
        .grid-drawing-tools .drawing-hint { min-height:26px }
        .grid-drawing-tools .drawing-field input[type=range] { padding:0 }
        @media(max-width:520px) { .grid-drawing-tools .drawing-field { grid-template-columns:80px minmax(40px,1fr) 65px;gap:6px; } }
    `;
    root.append(style);
    const toolbar=element('div', '', 'drawing-toolbar');
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', 'Drawing tools');
    for (const [id,label,icon] of drawingTools) {
        const tool = id === 'draw' ? 'brush' : id;
        const button = action(tool === 'brush' ? 'Brush' : label, icon, () => {
            const key = tools.editingKey();
            if (key) tools.choose(key, tool, true);
            else tools.setPreferences({ drawingTool:tool });
        }, 'drawing-tool');
        button.dataset.drawingTool = tool;
        toolbar.append(button);
    }
    const flatlandRow=element('label', '', 'drawing-flatland');
    const flatland=element('input');
    flatland.type='checkbox';
    flatland.dataset.flatDrawing='';
    flatland.setAttribute('aria-label', 'Draw on the grid floor');
    flatland.title='Draw new strokes flat on the grid floor instead of on a plane facing the camera. Your view does not change. Flatland always draws on the floor.';
    flatland.addEventListener('change',()=>tools.setPreferences({flatDrawing:flatland.checked}));
    flatlandRow.append(createGridIcon('grid', { size:16 }), element('span','Draw on floor'), flatland);
    toolbar.append(foldButton(root));
    root.append(toolbar, flatlandRow);
    const controls=element('div', '', 'drawing-brush-controls');
    root.append(controls);
    root.addEventListener('keydown', event => event.stopPropagation());
    root.addEventListener('keyup', event => event.stopPropagation());

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.classList.add('drawing-preview');
    svg.setAttribute('viewBox', '0 0 360 74');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Brush width and ink color preview');
    const path = document.createElementNS(SVG_NS, 'path');
    path.dataset.brushPreview = '';
    path.setAttribute('d', 'M24 45 C100 -5 150 70 220 36 S300 25 336 30');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke-linecap', 'round');
    svg.append(path);
    controls.append(svg);
    const guide = element('p');
    guide.dataset.inkGuide = '';
    controls.append(guide);

    addField(tools, controls, 'width', 'Width', 0.005, 2, 0.005);
    const advanced = element('details');
    advanced.append(element('summary','3D settings'));
    addField(tools, advanced, 'thickness', '3D thickness', 0, 2, 'any');
    advanced.append(element('p', 'Thickness adds depth to new strokes. Set it to 0 for flat ink.'));
    addField(tools, advanced, 'distance', 'Distance', 0.2, 100, 0.1).dataset.drawingDistance = '';
    const colorRow = element('div', '', 'drawing-field');
    const color = inkButton(tools);
    color.dataset.brushPreference = 'color';
    colorRow.className += ' ink-color';
    const swatches = element('div','','swatches');
    for (const [name,hex] of Object.entries({White:'#ffffff',Black:'#131722',Red:'#ff5266',Yellow:'#ffcc00',Green:'#34d399',Blue:'#38bdf8',Purple:'#a78bfa'})) {
        const button = element('button');
        button.type = 'button';
        button.title = name;
        button.setAttribute('aria-label',name+' ink');
        button.style.backgroundColor = hex;
        button.dataset.swatch = hex;
        button.addEventListener('click', () => tools.setPreferences({color:hex}));
        swatches.append(button);
    }
    swatches.append(color);
    colorRow.append(element('span','Ink'), swatches);
    controls.append(colorRow,opacityField(tools),advanced);
    const eraseControls = element('div', '', 'drawing-erase-controls');
    eraseControls.append(element('strong', 'Erase Settings'));
    const modes = element('div', '', 'drawing-erase-modes');
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', 'Eraser mode');
    for (const [mode, label] of [['sections', 'Sections'], ['whole', 'Whole stroke']]) {
        const button = element('button', label, 'drawing-tool');
        button.type = 'button';
        button.dataset.eraserMode = mode;
        button.title = mode === 'sections' ? 'Cut away only the ink under the eraser.' : 'Remove every drawing stroke touched by the eraser.';
        button.addEventListener('click', () => tools.setPreferences({eraserMode: mode}));
        modes.append(button);
    }
    eraseControls.append(modes);
    addField(tools, eraseControls, 'eraserSize', 'Eraser size', 0.01, 2, 0.01);
    eraseControls.append(element('p', 'Hold and drag over ink to erase. Size is the eraser diameter in world units.'));
    root.append(eraseControls);
    const hint = element('div','','drawing-hint');
    const status = element('p');
    status.dataset.drawingAssignmentStatus = '';
    const assign = element('button','Use left mouse','drawing-tool');
    assign.type = 'button';
    assign.dataset.assignInk = '';
    assign.addEventListener('click', () => tools.choose('left',tools.preferences.drawingTool,true));
    hint.append(status, assign);
    root.append(hint);
    const reset = element('button', '', 'drawing-reset');
    reset.type = 'button';
    reset.dataset.resetBrush = '';
    reset.setAttribute('aria-label', 'Reset brush settings');
    reset.append(element('span', 'Reset brush'));
    reset.addEventListener('click', () => tools.setPreferences(BRUSH_DEFAULTS));
    hint.append(reset);
    refreshDrawingTools(root, tools.preferences, tools.isFlatland(), tools);
    return { title:'Drawing Tools', content:root, width:376, height:null, resizable:true };
}

export function refreshDrawingTools(root, preferences, flatland = false, tools) {
    const key = tools.editingKey();
    const mode = key ? tools.mode(key) : preferences.drawingTool;
    root.dataset.drawingMode = mode;
    const guide = root.querySelector('[data-ink-guide]');
    guide.textContent = ({
        text: 'Click to type. Enter saves, Shift+Enter adds a line, Esc cancels.',
        fill: 'Click inside a shape to fill it. Click matching connected ink or text to recolor it.',
        eyedropper: 'Click anywhere in the scene to pick a color.'
    })[mode] || '';
    guide.hidden = !guide.textContent;
    root.dataset.flatland = String(flatland);
    for (const button of root.querySelectorAll('[data-swatch]')) {
        button.setAttribute('aria-pressed', String(button.dataset.swatch === preferences.color));
    }
    for(const button of root.querySelectorAll('[data-eraser-mode]')) button.setAttribute('aria-pressed', String(button.dataset.eraserMode === preferences.eraserMode));
    for(const button of root.querySelectorAll('[data-drawing-tool]')) button.setAttribute('aria-pressed',String(button.dataset.drawingTool===mode));
    // Flatland has no camera-facing plane, so the toggle reads as on and
    // locked there while the saved 3D choice is kept for the way back.
    const floor=root.querySelector('[data-flat-drawing]');
    floor.checked=flatland || preferences.flatDrawing === true;
    floor.disabled=flatland;
    root.dataset.drawingSurface=floor.checked ? 'floor' : 'camera';
    refreshBrushFields(root, preferences);
    const preview = root.querySelector('[data-brush-preview]');
    preview.setAttribute('opacity', preferences.opacity);
    preview.setAttribute('stroke', preferences.color);
    preview.setAttribute('stroke-width', Math.min(26, Math.max(2, 6 * Math.sqrt(preferences.width / 0.04))));
    root.querySelector('[data-assign-ink]').hidden = !!key;
    root.querySelector('[data-reset-brush]').hidden = !key;
    root.querySelector('[data-drawing-assignment-status]').textContent = key
        ? (key === 'left' ? 'Left' : 'Right') + ' mouse · ' + mode
        : 'No drawing button active';
}

function addField(tools, container, key, label, min, max, step) {
    const row = element('div', '', 'drawing-field');
    const slider = element('input');
    slider.type = 'range';
    slider.min = 0; slider.max = 1000; slider.step = 1;
    slider.dataset.brushRange = key;
    slider.setAttribute('aria-label', `${label} slider (world units)`);
    const number = element('input');
    number.type = 'number';
    number.min = min; number.max = max; number.step = step;
    number.dataset.brushPreference = key;
    number.setAttribute('aria-label', `${label} (world units)`);
    // Logarithmic travel gives useful precision for small brush sizes and
    // nearby planes while retaining the complete numeric range. Thickness
    // uses quadratic travel to include zero with useful precision near it.
    slider.addEventListener('input', () => tools.setPreferences({ [key]: min === 0 ? max * (Number(slider.value) / 1000) ** 2 : min * (max / min) ** (Number(slider.value) / 1000) }));
    number.addEventListener('change', () => {
        if (!number.checkValidity()) { number.value = tools.preferences[key]; return; }
        tools.setPreferences({ [key]: number.valueAsNumber });
    });
    row.append(element('span', label), slider, number);
    container.append(row);
    return row;
}

function opacityField(tools) {
    const opacityRow = element('label','','drawing-field opacity-row');
    const opacity = element('input');
    opacity.type = 'range';
    opacity.min = 5; opacity.max = 100;
    opacity.dataset.opacity = '';
    opacity.setAttribute('aria-label','Opacity');
    opacity.addEventListener('input', () => tools.setPreferences({ opacity:Number(opacity.value)/100 }));
    const percent = element('output');
    percent.dataset.percent = '';
    opacityRow.append(element('span','Opacity'), opacity, percent);
    return opacityRow;
}

function refreshBrushFields(root, preferences) {
    root.querySelector('[data-opacity]').value = Math.round(preferences.opacity * 100);
    root.querySelector('[data-percent]').textContent = Math.round(preferences.opacity * 100) + '%';
    for (const input of root.querySelectorAll('[data-brush-preference]')) {
        if (input.dataset.brushPreference === 'color') updateInkButton(input,preferences.color);
        else if (input !== document.activeElement) input.value = typeof preferences[input.dataset.brushPreference] === 'number'
            ? Number(preferences[input.dataset.brushPreference].toPrecision(4)) : preferences[input.dataset.brushPreference];
    }
    for (const slider of root.querySelectorAll('[data-brush-range]')) {
        const key = slider.dataset.brushRange;
        const [min, max] = key === 'width' ? [0.005, 2] : key === 'thickness' ? [0, 2] : key === 'eraserSize' ? [0.01, 2] : [0.2, 100];
        if (slider !== document.activeElement) slider.value = Math.round((min === 0 ? Math.sqrt(preferences[key] / max) : Math.log(preferences[key] / min) / Math.log(max / min)) * 1000);
        slider.setAttribute('aria-valuetext', `${Number(preferences[key].toPrecision(4))} world units`);
    }
}

export function openBrushSettings(tools, anchor) {
    tools.closeInk?.(false);
    tools.brushPopup?.close();
    const pane = element('div', '', 'grid-brush-popup');
    // macOS sends contextmenu before pointerup. Automatic light dismissal
    // would close the new popover on that same pointer release.
    pane.popover = 'manual';
    pane.setAttribute('role', 'dialog');
    pane.setAttribute('aria-label', 'Brush settings');
    const style = element('style');
    style.textContent = `
        .grid-brush-popup { position:fixed;inset:auto;margin:0;box-sizing:border-box;width:min(290px,100vw - 16px);
            background:#171923;color:#e2e8f0;border:1px solid #414761;border-radius:12px;padding:14px;
            box-shadow:0 8px 30px #0006;font:12px/1.4 system-ui; }
        .grid-brush-popup .drawing-field { display:grid;grid-template-columns:64px minmax(0,1fr) 60px;
            align-items:center;gap:10px;margin-top:10px; }
        .grid-brush-popup input { min-width:0;margin:0;accent-color:#9299ff;cursor:pointer; }
        .grid-brush-popup input[type=number],.grid-brush-popup output { font:inherit;font-variant-numeric:tabular-nums;
            text-align:center;background:#222638;color:inherit;padding:5px 2px;border:1px solid #393e55;border-radius:6px; }
        .grid-brush-popup input[type=number] { cursor:text;appearance:textfield; }
        .grid-brush-popup input::-webkit-inner-spin-button { appearance:none; }
    `;
    pane.append(style, element('strong','Brush settings'));
    addField(tools, pane, 'width', 'Brush size', 0.005, 2, 0.005);
    pane.append(opacityField(tools));
    const refresh = () => refreshBrushFields(pane, tools.preferences);
    const close = () => {
        if (tools.brushPopup?.pane !== pane) return;
        tools.brushPopup = null;
        anchor.setAttribute('aria-expanded', 'false');
        window.removeEventListener('resize', close);
        document.removeEventListener('pointerdown', outside, true);
        pane.remove();
    };
    const outside = event => { if (!pane.contains(event.target)) close(); };
    document.addEventListener('pointerdown', outside, true);
    tools.brushPopup = { pane, refresh, close };
    pane.addEventListener('keydown', event => {
        event.stopPropagation();
        if (event.key === 'Escape' || event.key === 'Enter') {
            event.preventDefault();
            if (event.key === 'Enter') event.target.blur();
            close();
            anchor.focus();
        }
    });
    pane.addEventListener('keyup', event => event.stopPropagation());
    window.addEventListener('resize', close);
    document.body.append(pane);
    refresh();
    pane.showPopover();
    anchor.setAttribute('aria-expanded', 'true');
    const rect = anchor.closest('[data-canvas-tools]').getBoundingClientRect();
    const { offsetWidth:w, offsetHeight:h } = pane;
    pane.style.left = Math.max(8, Math.min(rect.left + (rect.width-w)/2, window.innerWidth-w-8)) + 'px';
    pane.style.top = Math.max(8, rect.bottom+h+16 <= window.innerHeight ? rect.bottom+8 : rect.top-h-8) + 'px';
    pane.querySelector('[data-brush-range]').focus({preventScroll:true});
}
