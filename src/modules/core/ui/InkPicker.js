// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createGridIcon } from './icons/GridIcon.js';

const modes = ['Spectrum', 'Wheel', 'Swatches'];
const key = 'inkPickerMode';
const clamp = n => Math.min(1, Math.max(0,n));

export function hexToInk(hex) {
    const [r,g,b] = hex.slice(1).match(/../g).map(pair=>parseInt(pair,16)/255);
    const v = Math.max(r,g,b), d = v-Math.min(r,g,b);
    const sector = !d ? 0 : v===r ? (g-b)/d : v===g ? 2+(b-r)/d : 4+(r-g)/d;
    return {h:(sector*60+360)%360, s:v ? d/v : 0, v};
}

export function inkToHex({h,s,v}) {
    return '#' + [5,3,1].map(n=>{
        const k = (n+h/60)%6;
        const channel = v*(1-s*clamp(Math.min(k,4-k)));
        return Math.round(channel*255).toString(16).padStart(2,'0');
    }).join('');
}

export function inkButton(tools) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.inkButton = '';
    button.setAttribute('aria-haspopup','dialog');
    button.setAttribute('aria-expanded','false');
    button.setAttribute('aria-label','Ink color');
    button.addEventListener('click', () => {
        if (button.getAttribute('aria-expanded') === 'true') tools.closeInk?.();
        else openPicker(tools,button);
    });
    updateInkButton(button,tools.preferences.color);
    return button;
}

export function updateInkButton(button,color) {
    button.style.backgroundColor = color;
    button.title = 'Ink color · '+color.toUpperCase();
    button.value = color;
}

const styles = `
.grid-ink-picker {
 position:fixed;inset:auto;margin:0;width:min(284px, calc(100vw - 16px));max-height:calc(100vh - 16px);
 padding:12px;box-sizing:border-box;background:#161722;color:#e2e8f0;border:1px solid #41465b;
 border-radius:14px;box-shadow:0 12px 38px #0008;font:12px/1.4 system-ui;user-select:none;pointer-events:auto;
}
.grid-ink-picker * {box-sizing:border-box}
.grid-ink-picker header,.grid-ink-picker footer,.grid-ink-picker nav {display:flex;align-items:center;gap:6px}
.grid-ink-picker header {font-weight:600;font-size:13px;margin-bottom:8px}
.grid-ink-picker button {cursor:pointer;color:#acb6cc;font:inherit;border:1px solid transparent;border-radius:6px;background:transparent;padding:0;height:28px}
.grid-ink-picker header button {margin-left:auto;display:grid;place-items:center;width:28px}
.grid-ink-picker button:hover {background:#303448;color:white}
.grid-ink-picker :focus-visible {outline:2px solid #a5b4fc;outline-offset:1px}
.grid-ink-picker nav {padding:3px;gap:2px;background:#222535;border-radius:8px;margin-bottom:12px}
.grid-ink-picker nav button {flex:1}
.grid-ink-picker nav button[aria-pressed=true] {color:#eef2ff;background:#393c71;border-color:#818cf8}
.grid-ink-picker .ink-plane {height:172px;border-radius:8px;position:relative;cursor:crosshair;touch-action:none;margin:auto}
.grid-ink-picker .ink-plane i {position:absolute;transform:translate(-50%,-50%);width:14px;height:14px;border-radius:50%;box-shadow:0 0 0 1px #0007,0 2px 5px #0006;border:2px solid white;pointer-events:none}
.grid-ink-picker input[type=range] {appearance:none;width:100%;height:12px;margin:16px 0 4px;border:0;border-radius:8px;cursor:pointer}
.grid-ink-picker input[type=range]::-webkit-slider-thumb {appearance:none;background:transparent;border:3px solid white;box-shadow:0 0 0 1px #0007;border-radius:50%;width:17px;height:17px}
.grid-ink-picker .ink-chips {display:grid;gap:5px;grid-template-columns:repeat(8,1fr)}
.grid-ink-picker .ink-chips button {border-color:#ffffff20}
.grid-ink-picker .ink-chips button:is(:hover,[aria-pressed=true]) {outline:2px solid #b4bcff;outline-offset:1px}
.grid-ink-picker footer {margin-top:12px;border-top:1px solid #343849;padding-top:10px}
.grid-ink-picker footer button {width:32px;border:1px solid #ffffff30}
.grid-ink-picker footer label {margin-left:auto;color:#acb6cc}
.grid-ink-picker footer input {width:90px;border:1px solid #41465b;background:#222535;border-radius:6px;color:#eef2ff;padding:6px 8px;font:13px monospace}
.grid-ink-picker footer input[aria-invalid=true] {border-color:#ff5266}
`;

function openPicker(tools,anchor) {
    tools.closeInk?.();
    const start = tools.preferences.color;
    const saved = tools.grid.storage?.get?.(key);
    let mode = modes.includes(saved) ? saved : modes[0];
    let ink = hexToInk(start);
    const pane = document.createElement('div');
    pane.className = 'grid-ink-picker';
    pane.popover = 'manual';
    pane.setAttribute('role','dialog');
    pane.setAttribute('aria-label','Ink color');
    function add(parent,tag,text='') {
        const el = document.createElement(tag);
        el.textContent = text;
        parent.append(el);
        return el;
    }
    add(pane,'style',styles);
    const header = add(pane,'header','Ink color');
    const close = add(header,'button');
    close.setAttribute('aria-label','Close picker');
    close.append(createGridIcon('close',{size:16}));
    const tabs = add(pane,'nav');
    const buttons = modes.map(name=>{
        const button = add(tabs,'button',name);
        button.onclick = () => {
            mode = name;
            tools.grid.storage?.set?.(key,mode);
            render();
        };
        return button;
    });
    const body = add(pane,'div');
    const footer = add(pane,'footer');
    const previous = add(footer,'button');
    previous.title = 'Restore original color';
    previous.style.backgroundColor = start;
    previous.onclick = () => select(start);
    const current = add(footer,'button');
    current.title = 'Use current color and close';
    const label = add(footer,'label','Hex');
    const hex = add(footer,'input');
    hex.setAttribute('aria-label','Hex color');
    hex.spellcheck = false;
    hex.maxLength = 7;
    label.onclick = () => hex.focus();
    const controller = new AbortController();
    const finish = (focus=true) => {
        controller.abort();
        pane.remove();
        anchor.setAttribute('aria-expanded','false');
        tools.closeInk = null;
        if (focus) anchor.focus({preventScroll:true});
    };
    tools.closeInk = finish;
    close.onclick = current.onclick = () => finish();
    const position = () => {
        const r = (anchor.closest("[data-canvas-tools]") || anchor).getBoundingClientRect();
        const {offsetWidth:w,offsetHeight:h} = pane;
        const top = r.bottom+10+h <= window.innerHeight-8 ? r.bottom+10 : r.top-h-10;
        pane.style.left = Math.max(8,Math.min(r.left+(r.width-w)/2,window.innerWidth-w-8))+'px';
        pane.style.top = Math.max(8,Math.min(top,window.innerHeight-h-8))+'px';
    };
    let refresh;
    function preview() {
        const color = inkToHex(ink);
        current.style.backgroundColor = color;
        hex.value = color.toUpperCase();
        hex.removeAttribute('aria-invalid');
        refresh(color);
    }
    function apply() {
        const color = inkToHex(ink);
        if (tools.preferences.color !== color) tools.setPreferences({color});
    }
    function select(color) {
        ink = hexToInk(color);
        preview();
        apply();
    }
    function render() {
        buttons.forEach(button=>button.setAttribute('aria-pressed',String(button.textContent===mode)));
        body.replaceChildren();
        if (mode==='Swatches') {
            const chips = add(body,'div');
            chips.className = 'ink-chips';
            for (const [s,v] of [[0,1],[0.26,1],[0.55,1],[0.86,1],[0.9,0.72],[0.85,0.45]]) {
                [350,26,48,144,176,206,256,308].forEach((h,i)=>{
                    const color = inkToHex({h,s,v:s?v:1-i/7});
                    const button = add(chips,'button');
                    button.title = color;
                    button.style.backgroundColor = color;
                    button.onclick = () => select(color);
                });
            }
            refresh = color => {
                for (const button of chips.children) button.setAttribute('aria-pressed',String(button.title===color));
            };
        } else {
            const wheel = mode==='Wheel';
            const plane = add(body,'div');
            plane.className = 'ink-plane';
            plane.tabIndex = 0;
            plane.setAttribute('aria-label',wheel?'Hue and saturation':'Saturation and brightness');
            if (wheel) Object.assign(plane.style,{width:'172px',borderRadius:'50%'});
            const mark = add(plane,'i');
            const slider = add(body,'input');
            slider.type = 'range';
            slider.setAttribute('aria-label',wheel?'Brightness':'Hue');
            slider.max = wheel ? 100 : 360;
            const spectrum = 'red,yellow,lime,cyan,blue,magenta,red';
            refresh = color => {
                const {h,s,v} = ink, angle = h*Math.PI/180;
                mark.style.left = (wheel ? 50+50*s*Math.sin(angle) : 100*s)+'%';
                mark.style.top = (wheel ? 50-50*s*Math.cos(angle) : 100*(1-v))+'%';
                mark.style.backgroundColor = color;
                plane.style.background = wheel
                    ? `radial-gradient(white, transparent 70.71%),conic-gradient(${spectrum})`
                    : `linear-gradient(transparent,black),linear-gradient(90deg,white,hsl(${h} 100% 50%))`;
                slider.value = wheel ? Math.round(v*100) : Math.round(h);
                slider.style.background = wheel ? `linear-gradient(90deg,black,${inkToHex({h,s,v:1})})` : `linear-gradient(90deg,${spectrum})`;
            };
            slider.oninput = () => {
                if (wheel) ink.v = slider.valueAsNumber/100;
                else ink.h = slider.valueAsNumber;
                preview();
            };
            slider.onchange = apply;
            const move = event => {
                const rect = plane.getBoundingClientRect();
                const x = clamp((event.clientX-rect.left)/rect.width);
                const y = clamp((event.clientY-rect.top)/rect.height);
                if (wheel) {
                    ink.h = (Math.atan2(x-.5,.5-y)*180/Math.PI+360)%360;
                    ink.s = clamp(2*Math.hypot(x-.5,y-.5));
                } else { ink.s = x; ink.v = 1-y; }
                preview();
            };
            plane.onpointerdown = event => {
                if (event.button !== 0) return;
                plane.setPointerCapture(event.pointerId);
                move(event);
            };
            plane.onpointermove = event => { if (plane.hasPointerCapture(event.pointerId)) move(event); };
            plane.onpointerup = event => { if (plane.hasPointerCapture(event.pointerId)) { move(event); apply(); } };
            plane.onpointercancel = () => select(tools.preferences.color);
            plane.onkeydown = event => {
                if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) return;
                event.preventDefault();
                const dx = Number(event.key==='ArrowRight')-Number(event.key==='ArrowLeft');
                const dy = Number(event.key==='ArrowUp')-Number(event.key==='ArrowDown');
                if (wheel) { ink.h = (ink.h+dx+360)%360; ink.s = clamp(ink.s+dy/100); }
                else { ink.s = clamp(ink.s+dx/100); ink.v = clamp(ink.v+dy/100); }
                preview();
                apply();
            };
        }
        preview();
        position();
    }
    const commitHex = () => {
        const value = hex.value.trim().replace(/^#/,'');
        if (!/^[0-9a-f]{6}$/i.test(value)) { hex.setAttribute('aria-invalid','true'); return false; }
        select('#'+value);
        return true;
    };
    hex.onchange = commitHex;
    pane.onkeydown = event => {
        event.stopPropagation();
        if (event.key==='Escape') { event.preventDefault(); select(start); finish(); }
        else if (event.key==='Enter' && event.target===hex) {
            event.preventDefault();
            if (commitHex()) finish();
        }
    };
    pane.onkeyup = event => event.stopPropagation();
    document.addEventListener('pointerdown',event=>{
        if (!pane.contains(event.target) && !anchor.contains(event.target)) {
            if (document.activeElement === hex) commitHex();
            finish(false);
        }
    },{capture:true,signal:controller.signal});
    window.addEventListener('resize',position,{signal:controller.signal});
    document.body.append(pane);
    anchor.setAttribute('aria-expanded','true');
    pane.showPopover();
    render();
    buttons[modes.indexOf(mode)].focus({preventScroll:true});
}
