import * as THREE from 'three';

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
    context.font = '600 100px Inter, system-ui, sans-serif';
    const lines = text.split('\n');
    const w = Math.max(4, ...lines.map(line => context.measureText(line).width / 100 + 1.4));
    const h = lines.length * 1.18 + 1.4;
    const fontSize = Math.floor(1024 / Math.max(w,h));
    const padding = Math.max(0, 40 / fontSize - 1.1);
    return {
        name:text.slice(0,48), position:{...position}, rotation:{x,y,z},
        components:[{id:crypto.randomUUID(), type:'text-sign', version:1, enabled:true,
            properties:{text, color:preferences.color, offsetY:0, backgroundOpacity:0,
                width:(w+padding)*em, height:(h+padding)*em, fontSize}}]
    };
}

export function openCanvasText(session, done) {
    const editor = document.createElement('textarea');
    editor.setAttribute('aria-label', 'Canvas text');
    editor.placeholder = 'Type here';
    editor.maxLength = 240;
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
    return finish;
}
