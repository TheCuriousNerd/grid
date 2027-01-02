// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { fitCanvasTextSign } from '../components/builtins/TextSignComponent.js';

export const canvasTextName = text => text.slice(0, 48);

// Sizes measured before a web font loads differ a little from later ones.
const SIZE_TOLERANCE = 0.15;

/**
 * New properties for a sign whose words changed. Canvas text keeps its letter
 * size and grows or shrinks around them; a sign sized by hand keeps its size.
 */
export function rewrittenTextProperties(properties, text) {
    const context = document.createElement('canvas').getContext('2d');
    const old = fitCanvasTextSign(context, String(properties.text ?? ''), 1);
    const em = properties.height / old.height;
    const fitted = properties.autoSize !== true && em > 0
        && Math.abs(em * old.width / properties.width - 1) <= SIZE_TOLERANCE;
    return fitted ? { text, ...fitCanvasTextSign(context, text, em) } : { text };
}

// Match the centered Text Sign raster and keep the apparent type size
// independent of the zoom at which the user placed it.
export function canvasTextData(session, text) {
    const {camera, canvas, points, orientation, preferences} = session;
    const position = points[0];
    const {x,y,z} = new THREE.Euler().setFromQuaternion(orientation);
    const projected = position.clone().project(camera);
    projected.y += 40 / canvas.getBoundingClientRect().height;
    const em = projected.unproject(camera).distanceTo(position);
    const context = document.createElement('canvas').getContext('2d');
    return {
        name:canvasTextName(text), position:{...position}, rotation:{x,y,z},
        components:[{id:crypto.randomUUID(), type:'text-sign', version:1, enabled:true,
            properties:{text, color:preferences.color, offsetY:0, backgroundOpacity:0,
                ...fitCanvasTextSign(context, text, em)}}]
    };
}

export function openCanvasText(session, done, initial = '') {
    const editor = document.createElement('textarea');
    editor.setAttribute('aria-label', 'Canvas text');
    editor.placeholder = 'Type here';
    editor.maxLength = Math.max(240, initial.length);
    editor.value = initial;
    editor.wrap = 'off';
    editor.style.cssText = `
        position:fixed;z-index:10000;left:${session.x}px;top:${session.y}px;transform:translate(-50%,-50%);
        field-sizing:content;min-width:112px;max-width:90vw;max-height:70vh;resize:none;padding:5px 9px;
        font:600 20px/1.18 Inter,system-ui,sans-serif;text-align:center;color:${session.preferences.color};
        border:1px solid #a5b4fc;outline:none;border-radius:5px;background:#14141ed9;pointer-events:auto`;
    let finished = false;
    const finish = save => {
        if (finished) return;
        finished = true;
        editor.remove();
        done(save ? editor.value.trim() : '');
    };
    editor.addEventListener('keydown', event => {
        event.stopPropagation();
        if (event.isComposing) return;
        if (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey)) {
            event.preventDefault();
            finish(event.key === 'Enter');
        }
    });
    editor.addEventListener('keyup', event => event.stopPropagation());
    editor.addEventListener('blur', () => finish(true));
    document.body.append(editor);
    const keepOnScreen = () => {
        const {width,height} = editor.getBoundingClientRect();
        editor.style.left = THREE.MathUtils.clamp(session.x, width/2, window.innerWidth-width/2) + 'px';
        editor.style.top = THREE.MathUtils.clamp(session.y, height/2, window.innerHeight-height/2) + 'px';
    };
    editor.addEventListener('input', keepOnScreen);
    keepOnScreen();
    editor.focus();
    if (initial) editor.select();
    return finish;
}
