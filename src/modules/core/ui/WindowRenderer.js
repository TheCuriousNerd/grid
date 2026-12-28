// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { Matrix4 } from 'three';
import { CSS3DRenderer } from 'three/addons/renderers/CSS3DRenderer.js';

// iOS browser shells also use WebKit. Desktop Chromium and Electron
// advertise AppleWebKit for compatibility.
export function isWebKitBrowser() {
    const ua = window.navigator?.userAgent || '';
    return /AppleWebKit/.test(ua) && !/(Chrome|Chromium)\//.test(ua);
}

export function createWindowRenderer() {
    return isWebKitBrowser() ? new PlaneRenderer() : new CSS3DRenderer();
}

// WebKit can paint blank descendants under nested perspective transforms
// at Grid's world scale. Project the z=0 plane in one CSS transform instead.
// CSS y points down in both local and viewport coordinates. Normalize by
// center depth, preserving the perspective divide across tilted windows.
function planeTransform(matrix, width, height) {
    const m = matrix.elements;
    const depth = Math.max(Math.abs(m[15]), 1e-8);
    const x = width / (2 * depth);
    const y = height / (2 * depth);
    return `translate(-50%,-50%) matrix3d(${[
        m[0] * x, -m[1] * y, 0, m[3] / depth,
        -m[4] * x, m[5] * y, 0, -m[7] / depth,
        0, 0, 1, 0,
        m[12] * x, -m[13] * y, 0, m[15] / depth
    ].join(',')})`;
}

// WindowManager owns two flat scenes of CSS3DObjects and updates their
// world matrices before rendering. CSS3DObject handles removal from the DOM.
class PlaneRenderer {
    domElement = document.createElement('div');
    layer = document.createElement('div');
    modelView = new Matrix4();
    cameraToPlane = new Matrix4();
    clip = new Matrix4();
    transforms = new WeakMap();

    constructor() {
        this.layer.style.position = 'absolute';
        this.domElement.appendChild(this.layer);
    }

    setSize(width, height) {
        this.width = width;
        this.height = height;
        this.layer.style.width = width + 'px';
        this.layer.style.height = height + 'px';
    }

    render(scene, camera) {
        const planes = [];
        for (const object of scene.children) {
            const el = object.element;
            let visible = object.visible && object.layers.test(camera.layers);
            if (visible) {
                this.modelView.multiplyMatrices(camera.matrixWorldInverse, object.matrixWorld);
                if (el.style.backfaceVisibility === 'hidden') {
                    // Flattening loses CSS back faces. In plane space, test the
                    // eye for perspective or the direction toward the eye for
                    // parallel rays. The inverse also handles sheared anchors.
                    const local = this.cameraToPlane.copy(this.modelView).invert().elements;
                    visible = (camera.isOrthographicCamera ? local[10] : local[14]) > 0;
                }
            }
            const display = visible ? '' : 'none';
            if (el.style.display !== display) el.style.display = display;
            if (!visible) continue;
            planes.push({ el, z: this.modelView.elements[14] });
            this.clip.multiplyMatrices(camera.projectionMatrix, this.modelView);
            const transform = planeTransform(this.clip, this.width, this.height);
            if (this.transforms.get(object) !== transform || el.parentNode !== this.layer) {
                el.style.left = el.style.top = '50%';
                el.style.transform = transform;
                this.transforms.set(object, transform);
            }
            if (el.parentNode !== this.layer) this.layer.appendChild(el);
        }
        // Camera-space Z increases toward the viewer in both camera modes.
        // Keep Flatland's presentation depth and never move mounted guests.
        planes.sort((a, b) => a.z - b.z);
        for (let i = 0; i < planes.length; i++) {
            const style = planes[i].el.style;
            const rank = String(i + 1);
            if (style.zIndex !== rank) style.zIndex = rank;
        }
    }
}
