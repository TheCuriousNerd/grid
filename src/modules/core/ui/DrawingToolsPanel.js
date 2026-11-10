const BRUSH_DEFAULTS = Object.freeze({ width:0.04, thickness:0.01, distance:3, color:'#ffcc00' });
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
        .grid-drawing-tools { display:grid;gap:16px;color:#e2e8f0;font:13px/1.5 system-ui; }
        .grid-drawing-tools p { margin:0;color:#94a3b8;font-size:11px; }
        .grid-drawing-tools button,.grid-drawing-tools input { font:inherit;box-sizing:border-box; }
        .grid-drawing-tools input:focus-visible,.grid-drawing-tools button:focus-visible { outline:2px solid #a5b4fc;outline-offset:3px; }
        .grid-drawing-tools input:not([type="range"]) { min-width:0;width:100%;height:34px;background:#202331;color:#e2e8f0;border:1px solid #343849;border-radius:6px;padding:5px 8px; }
        .grid-drawing-tools input[type="range"] { min-width:0;width:100%;accent-color:#818cf8;cursor:pointer; }
        .grid-drawing-tools .drawing-field { display:grid;grid-template-columns:100px minmax(60px,1fr) 76px;align-items:center;gap:10px; }
        .grid-drawing-tools .drawing-preview { display:block;width:100%;height:74px;border:1px solid #343849;border-radius:8px;background:#202331; }
        .grid-drawing-tools .drawing-toolbar { display:flex;align-items:center;gap:8px;border-bottom:1px solid #343849;padding-bottom:12px; }
        .grid-drawing-tools .drawing-tool { min-height:36px;padding:6px 16px;border:1px solid #343849;border-radius:6px;background:#202331;color:#94a3b8;cursor:pointer; }
        .grid-drawing-tools .drawing-tool[aria-pressed="true"] { border-color:#818cf8;background:rgba(99,102,241,.22);color:#e0e7ff; }
        .grid-drawing-tools .drawing-flatland { margin-left:auto;display:flex;align-items:center;gap:8px;cursor:pointer; }
        .grid-drawing-tools input[type="checkbox"] { width:16px;height:16px;accent-color:#818cf8; }
        .grid-drawing-tools .drawing-brush-controls { display:grid;gap:16px; }
        .grid-drawing-tools .drawing-erase-controls { display:grid;gap:16px; }
        .grid-drawing-tools[data-drawing-mode="erase"] .drawing-brush-controls,
        .grid-drawing-tools[data-drawing-mode="brush"] .drawing-erase-controls { display:none; }
        .grid-drawing-tools[data-drawing-surface="floor"] [data-drawing-distance] { display:none; }
        .grid-drawing-tools .drawing-erase-modes { display:flex;gap:8px; }
        .grid-drawing-tools input[type="color"] { cursor:pointer;padding:3px; }
        .grid-drawing-tools .drawing-reset { display:flex;align-items:center;justify-content:center;gap:7px;min-height:34px;border:1px solid #343849;border-radius:6px;background:transparent;color:#94a3b8;cursor:pointer; }
        @media(max-width:520px) { .grid-drawing-tools .drawing-field { grid-template-columns:80px minmax(40px,1fr) 65px;gap:6px; } }
    `;
    root.append(style);
    const toolbar=element('div', '', 'drawing-toolbar');
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', 'Drawing tools');
    for (const [tool, label] of [['brush','Brush'],['erase','Erase']]) {
        const button=element('button', label, 'drawing-tool');
        button.type='button';
        button.dataset.drawingTool=tool;
        button.title=tool === 'erase' ? 'Erase sections or whole strokes while dragging. Release to commit; undo restores them.' : 'Paint drawing strokes in the scene.';
        button.addEventListener('click',()=>tools.setPreferences({drawingTool:tool}));
        toolbar.append(button);
    }
    const flatlandRow=element('label', '', 'drawing-flatland');
    const flatland=element('input');
    flatland.type='checkbox';
    flatland.dataset.flatDrawing='';
    flatland.setAttribute('aria-label', 'Draw on the grid floor');
    flatland.title='Draw new strokes flat on the grid floor instead of on a plane facing the camera. Your view does not change. Flatland always draws on the floor.';
    flatland.addEventListener('change',()=>tools.setPreferences({flatDrawing:flatland.checked}));
    flatlandRow.append(flatland, element('span','Draw on floor'));
    toolbar.append(flatlandRow);
    root.append(toolbar);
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
    controls.append(element('strong', 'Brush Settings'));

    const addField = (container, key, label, min, max, step) => {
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
            if (!number.checkValidity()) { number.value = tools.preferences[key]; refreshDrawingTools(root, tools.preferences, tools.isFlatland()); return; }
            tools.setPreferences({ [key]: number.valueAsNumber });
        });
        row.append(element('span', label), slider, number);
        container.append(row);
        return row;
    };
    addField(controls, 'width', 'Width', 0.005, 2, 0.005);
    addField(controls, 'thickness', '3D thickness', 0, 2, 'any');
    controls.append(element('p', 'Thickness adds depth to new strokes. Set it to 0 for flat ink.'));
    addField(controls, 'distance', 'Camera distance', 0.2, 100, 0.1).dataset.drawingDistance = '';
    const colorRow = element('div', '', 'drawing-field');
    const color = element('input');
    color.type = 'color';
    color.dataset.brushPreference = 'color';
    color.setAttribute('aria-label', 'Ink color');
    color.style.gridColumn = '2 / -1';
    color.addEventListener('input', () => tools.setPreferences({ color:color.value }));
    colorRow.append(element('span', 'Ink / Color'), color);
    controls.append(colorRow);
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
    addField(eraseControls, 'eraserSize', 'Eraser size', 0.01, 2, 0.01);
    eraseControls.append(element('p', 'Hold and drag over ink to erase. Size is the eraser diameter in world units.'));
    root.append(eraseControls);
    const hint = element('div');
    hint.style.cssText = 'border-top:1px solid #343849;padding-top:12px;display:grid;gap:6px;';
    const status = element('p');
    status.dataset.drawingAssignmentStatus = '';
    hint.append(status, element('p', '3D: draw on a camera-facing plane, or on the grid floor with Draw on floor. Flatland always draws on the floor. Distances use world units.'),
        element('p', 'Brush saves on release. Erasing appears while you drag; release saves one undo action. Esc restores the preview.'));
    root.append(hint);
    const reset = element('button', '', 'drawing-reset');
    reset.type = 'button';
    reset.setAttribute('aria-label', 'Reset brush settings');
    reset.append(element('span', 'Reset brush'));
    reset.addEventListener('click', () => tools.setPreferences(BRUSH_DEFAULTS));
    root.append(reset);
    refreshDrawingTools(root, tools.preferences, tools.isFlatland());
    return { title:'Drawing Tools', content:root, width:460, height:520, resizable:true };
}

export function refreshDrawingTools(root, preferences, flatland = false) {
    root.dataset.drawingMode=preferences.drawingTool;
    for(const button of root.querySelectorAll('[data-eraser-mode]')) button.setAttribute('aria-pressed', String(button.dataset.eraserMode === preferences.eraserMode));
    for(const button of root.querySelectorAll('[data-drawing-tool]')) button.setAttribute('aria-pressed',String(button.dataset.drawingTool===preferences.drawingTool));
    // Flatland has no camera-facing plane, so the toggle reads as on and
    // locked there while the saved 3D choice is kept for the way back.
    const floor=root.querySelector('[data-flat-drawing]');
    floor.checked=flatland || preferences.flatDrawing === true;
    floor.disabled=flatland;
    root.dataset.drawingSurface=floor.checked ? 'floor' : 'camera';
    for (const input of root.querySelectorAll('[data-brush-preference]')) {
        if (input !== document.activeElement) input.value = typeof preferences[input.dataset.brushPreference] === 'number'
            ? Number(preferences[input.dataset.brushPreference].toPrecision(4)) : preferences[input.dataset.brushPreference];
    }
    for (const slider of root.querySelectorAll('[data-brush-range]')) {
        const key = slider.dataset.brushRange;
        const [min, max] = key === 'width' ? [0.005, 2] : key === 'thickness' ? [0, 2] : key === 'eraserSize' ? [0.01, 2] : [0.2, 100];
        if (slider !== document.activeElement) slider.value = Math.round((min === 0 ? Math.sqrt(preferences[key] / max) : Math.log(preferences[key] / min) / Math.log(max / min)) * 1000);
        slider.setAttribute('aria-valuetext', `${Number(preferences[key].toPrecision(4))} world units`);
    }
    const preview = root.querySelector('[data-brush-preview]');
    preview.setAttribute('stroke', preferences.color);
    preview.setAttribute('stroke-width', Math.min(26, Math.max(2, 6 * Math.sqrt(preferences.width / 0.04))));
    const active = [preferences.left === 'draw' && !preferences.leftDragCamera ? 'Left' : '', preferences.right === 'draw' && !preferences.rightDragCamera ? 'Right' : ''].filter(Boolean);
    root.querySelector('[data-drawing-assignment-status]').textContent = active.length
        ? `${preferences.drawingTool === 'erase' ? 'Erasing' : 'Drawing'} with: ${active.join(' + ')} mouse` : 'No drawing button active. Select Draw in Pointer Tools.';
}
