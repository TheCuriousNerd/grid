import { createGridIcon } from './icons/GridIcon.js';

const BRUSH_DEFAULTS = Object.freeze({ width:0.04, distance:3, color:'#ffcc00' });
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
        .grid-widget:has(.grid-drawing-tools) { display:flex;flex-direction:column;flex:0 0 auto;max-height:calc(100vh - 80px); }
        .grid-widget:has(.grid-drawing-tools) > .grid-widget__header { flex:0 0 auto; }
        .grid-widget:has(.grid-drawing-tools) > .grid-widget__body { flex:1 1 auto;min-height:0;max-height:calc(100vh - 150px); }
        .grid-drawing-tools { display:grid;gap:16px;color:#e2e8f0;font:13px/1.5 system-ui; }
        .grid-drawing-tools p { margin:0;color:#94a3b8;font-size:11px; }
        .grid-drawing-tools button,.grid-drawing-tools input { font:inherit;box-sizing:border-box; }
        .grid-drawing-tools input:focus-visible,.grid-drawing-tools button:focus-visible { outline:2px solid #a5b4fc;outline-offset:3px; }
        .grid-drawing-tools input:not([type="range"]) { min-width:0;width:100%;height:34px;background:#202331;color:#e2e8f0;border:1px solid #343849;border-radius:6px;padding:5px 8px; }
        .grid-drawing-tools input[type="range"] { min-width:0;width:100%;accent-color:#818cf8;cursor:pointer; }
        .grid-drawing-tools .drawing-field { display:grid;grid-template-columns:20px 100px minmax(60px,1fr) 76px;align-items:center;gap:10px; }
        .grid-drawing-tools .drawing-field > .grid-icon { color:#a5b4fc; }
        .grid-drawing-tools .drawing-preview { display:block;width:100%;height:74px;border:1px solid #343849;border-radius:8px;background:#202331; }
        .grid-drawing-tools input[type="color"] { cursor:pointer;padding:3px; }
        .grid-drawing-tools .drawing-reset { display:flex;align-items:center;justify-content:center;gap:7px;min-height:34px;border:1px solid #343849;border-radius:6px;background:transparent;color:#94a3b8;cursor:pointer; }
        @media(max-width:520px) { .grid-drawing-tools .drawing-field { grid-template-columns:18px 80px minmax(40px,1fr) 65px;gap:6px; } }
    `;
    root.append(style, element('p', 'One brush shared by both mouse buttons. Select Draw to paint in the scene.'));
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
    root.append(svg);
    root.append(element('strong', 'Brush Settings'));

    for (const [key, label, icon, min, max, step] of [
        ['width', 'Width', 'edit', 0.005, 2, 0.005],
        ['distance', 'Camera distance', 'camera', 0.2, 100, 0.1]
    ]) {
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
        // nearby planes while retaining the complete existing numeric range.
        slider.addEventListener('input', () => tools.setPreferences({ [key]: min * (max / min) ** (Number(slider.value) / 1000) }));
        number.addEventListener('change', () => {
            if (!number.checkValidity()) { number.value = tools.preferences[key]; refreshDrawingTools(root, tools.preferences); return; }
            tools.setPreferences({ [key]: number.valueAsNumber });
        });
        row.append(createGridIcon(icon, {size:18}), element('span', label), slider, number);
        root.append(row);
    }
    const colorRow = element('div', '', 'drawing-field');
    const color = element('input');
    color.type = 'color';
    color.dataset.brushPreference = 'color';
    color.setAttribute('aria-label', 'Ink color');
    color.style.gridColumn = '3 / -1';
    color.addEventListener('input', () => tools.setPreferences({ color:color.value }));
    colorRow.append(createGridIcon('edit', {size:18}), element('span', 'Ink / Color'), color);
    root.append(colorRow);
    const hint = element('div');
    hint.style.cssText = 'border-top:1px solid #343849;padding-top:12px;display:grid;gap:6px;';
    const status = element('p');
    status.dataset.drawingAssignmentStatus = '';
    hint.append(status, element('p', '3D: draw on a camera-facing plane. Flatland: draw on the ground grid. Distances use world units.'),
        element('p', 'Release to save a stroke · Esc cancels.'));
    root.append(hint);
    const reset = element('button', '', 'drawing-reset');
    reset.type = 'button';
    reset.setAttribute('aria-label', 'Reset brush settings');
    reset.append(createGridIcon('reset', {size:16}), element('span', 'Reset brush'));
    reset.addEventListener('click', () => tools.setPreferences(BRUSH_DEFAULTS));
    root.append(reset);
    refreshDrawingTools(root, tools.preferences);
    return { title:'Drawing Tools', icon:createGridIcon('edit', {size:18}), content:root, width:420 };
}

export function refreshDrawingTools(root, preferences) {
    for (const input of root.querySelectorAll('[data-brush-preference]')) {
        if (input !== document.activeElement) input.value = typeof preferences[input.dataset.brushPreference] === 'number'
            ? Number(preferences[input.dataset.brushPreference].toPrecision(4)) : preferences[input.dataset.brushPreference];
    }
    for (const slider of root.querySelectorAll('[data-brush-range]')) {
        const key = slider.dataset.brushRange;
        const min = key === 'width' ? 0.005 : 0.2;
        const max = key === 'width' ? 2 : 100;
        if (slider !== document.activeElement) slider.value = Math.round(Math.log(preferences[key] / min) / Math.log(max / min) * 1000);
        slider.setAttribute('aria-valuetext', `${Number(preferences[key].toPrecision(4))} world units`);
    }
    const preview = root.querySelector('[data-brush-preview]');
    preview.setAttribute('stroke', preferences.color);
    preview.setAttribute('stroke-width', Math.min(26, Math.max(2, 6 * Math.sqrt(preferences.width / 0.04))));
    const active = [preferences.left === 'draw' ? 'Left' : '', preferences.right === 'draw' && !preferences.rightDragCamera ? 'Right' : ''].filter(Boolean);
    root.querySelector('[data-drawing-assignment-status]').textContent = active.length
        ? `Drawing with: ${active.join(' + ')} mouse` : 'No drawing button active. Select Draw in Pointer Tools.';
}
