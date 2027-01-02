// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { TEXT_DEPTH } from '../../../../core/surfaceDepth.js';
import { splitSerializedColor } from '../../../../core/color.js';

const CANVAS_WIDTH = 1024;
const CANVAS_HEIGHT = 512;
const CANVAS_MAX_DIMENSION = Math.max(CANVAS_WIDTH, CANVAS_HEIGHT);
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 256;
const MIN_PADDING = 20;
const LINE_HEIGHT = 1.18;
// A fitted sign draws the default text size at the height a default sign has.
const FITTED_EM_PER_FONT_SIZE = 1.5 / 1024;
const FITTED_LINE_EMS = 22;
const WORLD_UP = new THREE.Vector3(0, 1, 0);

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function createCanvas() {
    if (typeof OffscreenCanvas === 'function') {
        return new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    }
    if (typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = CANVAS_WIDTH;
        canvas.height = CANVAS_HEIGHT;
        return canvas;
    }
    throw new Error('Text signs require a renderer canvas');
}

function measuredWidth(context, text, fontSize) {
    const width = context.measureText?.(text)?.width;
    return Number.isFinite(width) ? width : String(text).length * fontSize * 0.58;
}

export function resolveTextSignCanvasSize(worldWidth, worldHeight) {
    const width = finiteNumber(worldWidth, 1.5, 0.05, 1000);
    const height = finiteNumber(worldHeight, 0.5, 0.05, 1000);
    const aspect = width / height;
    if (aspect >= 1) {
        return {
            width: CANVAS_MAX_DIMENSION,
            height: Math.max(1, Math.round(CANVAS_MAX_DIMENSION / aspect))
        };
    }
    return {
        width: Math.max(1, Math.round(CANVAS_MAX_DIMENSION * aspect)),
        height: CANVAS_MAX_DIMENSION
    };
}

export function wrapTextLines(context, text, maxWidth, fontSize) {
    const lines = [];
    for (const paragraph of String(text ?? '').split(/\r?\n/)) {
        if (!paragraph) {
            lines.push('');
            continue;
        }
        const words = paragraph.trim().split(/\s+/);
        let current = '';
        for (const word of words) {
            if (measuredWidth(context, word, fontSize) > maxWidth) {
                if (current) {
                    lines.push(current);
                    current = '';
                }
                let remaining = word;
                while (measuredWidth(context, remaining, fontSize) > maxWidth && remaining.length > 1) {
                    let split = remaining.length - 1;
                    while (split > 1 && measuredWidth(context, remaining.slice(0, split), fontSize) > maxWidth) {
                        split--;
                    }
                    lines.push(remaining.slice(0, split));
                    remaining = remaining.slice(split);
                }
                current = remaining;
                continue;
            }
            const candidate = current ? `${current} ${word}` : word;
            if (!current || measuredWidth(context, candidate, fontSize) <= maxWidth) {
                current = candidate;
                continue;
            }
            lines.push(current);
            current = word;
        }
        lines.push(current);
    }
    return lines.length ? lines : [''];
}

function textLayout(context, text, width, fontSize) {
    const padding = Math.max(MIN_PADDING, Math.round(fontSize * 0.55));
    const lineHeight = fontSize * LINE_HEIGHT;
    context.font = `600 ${fontSize}px Inter, system-ui, sans-serif`;
    const lines = wrapTextLines(context, text, width - padding * 2, fontSize);
    return { padding, lineHeight, lines };
}

// Size new canvas signs for the same raster and line breaks used by _redraw.
export function fitCanvasTextSign(context, text, em) {
    context.font = '600 100px Inter, system-ui, sans-serif';
    const lines = text.split('\n');
    const w = Math.max(4, ...lines.map(line => measuredWidth(context, line, 100) / 100 + 1.4));
    const h = lines.length * LINE_HEIGHT + 1.4;
    const largest = THREE.MathUtils.clamp(Math.floor(CANVAS_MAX_DIMENSION / Math.max(w, h)), MIN_FONT_SIZE, MAX_FONT_SIZE);
    // Padding has a minimum in pixels, so many lines can still need more than
    // the canvas has. Smaller letters then make room for all of them.
    for (let fontSize = largest; ; fontSize--) {
        const size = canvasTextSignSize(context, text, w, h, fontSize);
        if (fontSize <= MIN_FONT_SIZE || size.height * fontSize <= CANVAS_MAX_DIMENSION) {
            return { width: size.width * em, height: size.height * em, fontSize };
        }
    }
}

function canvasTextSignSize(context, text, w, h, fontSize) {
    const extra = Math.max(0, 2 * MIN_PADDING / fontSize - 1.1);
    const width = Math.min(w + extra, CANVAS_MAX_DIMENSION / fontSize);
    const { padding, lineHeight, lines: wrapped } = textLayout(context, text, Math.floor(width * fontSize), fontSize);
    const height = Math.max(h + extra, Math.ceil(2 * padding + wrapped.length * lineHeight) / fontSize);
    return { width, height };
}

/** Wrap long lines, then size the sign around the text. */
function fitWrappedTextSign(context, text, em) {
    context.font = '600 100px Inter, system-ui, sans-serif';
    return fitCanvasTextSign(context, wrapTextLines(context, text, FITTED_LINE_EMS * 100, 100).join('\n'), em);
}

export class TextSignComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.root = null;
        this.mesh = null;
        this.canvas = null;
        this.canvasContext = null;
        this.texture = null;
        this.geometry = null;
        this.material = null;
        this.destroyed = false;
        this.needsUpdate = true;
        // Parent composition (50) and whole-object billboard (75) must settle
        // before a sign derives its own camera-facing local quaternion.
        this.updatePriority = 80;
        this._worldPosition = new THREE.Vector3();
        this._cameraPosition = new THREE.Vector3();
        this._parentQuaternion = new THREE.Quaternion();
        this._worldQuaternion = new THREE.Quaternion();
    }

    start() {
        if (!this.object?.mesh?.add) throw new Error('This object has no visual root for a text sign');
        const component = this.context.getComponent();
        this.canvas = createCanvas();
        this.canvas.width = CANVAS_WIDTH;
        this.canvas.height = CANVAS_HEIGHT;
        this.canvasContext = this.canvas.getContext('2d');
        if (!this.canvasContext) throw new Error('A 2D canvas is unavailable');

        this.texture = new THREE.CanvasTexture(this.canvas);
        this.texture.colorSpace = THREE.SRGBColorSpace;
        this.texture.minFilter = THREE.LinearFilter;
        this.texture.magFilter = THREE.LinearFilter;
        this.texture.generateMipmaps = false;
        this.geometry = new THREE.PlaneGeometry(1, 1);
        this.material = new THREE.MeshBasicMaterial({
            map: this.texture,
            transparent: true,
            side: THREE.DoubleSide,
            toneMapped: false,
            ...TEXT_DEPTH
        });
        this.mesh = new THREE.Mesh(this.geometry, this.material);
        this.mesh.name = `grid-text-sign:${component.id}`;
        this.mesh.userData.entityId = this.object.id;
        this.mesh.userData.componentId = component.id;
        this.mesh.userData.materialSurfaceIgnore = true;

        this.root = new THREE.Group();
        this.root.name = `grid-text-sign-root:${component.id}`;
        this.root.userData.componentId = component.id;
        this.root.userData.materialSurfaceIgnore = true;
        this.root.add(this.mesh);
        this.object.mesh.add(this.root);
        this._apply(component);
        this.context.setStatus('ready', '');
    }

    update(component) {
        this._apply(component);
    }

    _apply(component = this.context.getComponent()) {
        if (!this.root || !this.canvasContext || this.destroyed) return;
        const properties = component?.properties || {};
        const fitted = properties.autoSize === true
            ? fitWrappedTextSign(
                this.canvasContext,
                properties.text || 'Text',
                finiteNumber(properties.fontSize, 96, MIN_FONT_SIZE, MAX_FONT_SIZE) * FITTED_EM_PER_FONT_SIZE
            )
            : null;
        const worldWidth = fitted?.width ?? finiteNumber(properties.width, 1.5, 0.05, 1000);
        const worldHeight = fitted?.height ?? finiteNumber(properties.height, 0.5, 0.05, 1000);
        const canvasSize = resolveTextSignCanvasSize(worldWidth, worldHeight);
        if (this.canvas.width !== canvasSize.width || this.canvas.height !== canvasSize.height) {
            this.canvas.width = canvasSize.width;
            this.canvas.height = canvasSize.height;
        }
        this.root.position.set(
            finiteNumber(properties.offsetX, 0, -10000, 10000),
            // A fitted sign keeps its lower edge still and grows upward, so
            // more text never sinks into the object below it.
            finiteNumber(properties.offsetY, 1, -10000, 10000) + (fitted ? worldHeight / 2 - 0.25 : 0),
            finiteNumber(properties.offsetZ, 0, -10000, 10000)
        );
        this.root.scale.set(
            worldWidth,
            worldHeight,
            1
        );
        if (properties.billboard !== true) this.root.quaternion.identity();
        this._redraw(fitted ? { ...properties, fontSize: fitted.fontSize } : properties);
        this.root.updateMatrixWorld?.(true);
        this.object?.nameTag?.refreshBounds?.(this.object.mesh);
    }

    _redraw(properties) {
        const context = this.canvasContext;
        const width = this.canvas.width;
        const height = this.canvas.height;
        const fontSize = finiteNumber(properties.fontSize, 96, MIN_FONT_SIZE, MAX_FONT_SIZE);
        const alignment = ['left', 'right', 'center'].includes(properties.alignment)
            ? properties.alignment
            : 'center';

        const backgroundColor = splitSerializedColor(properties.backgroundColor, '#111827');
        const textColor = splitSerializedColor(properties.color, '#ffffff');
        const backgroundAlpha = finiteNumber(
            properties.backgroundOpacity, 0.82, 0, 1
        ) * backgroundColor.alpha;

        context.clearRect(0, 0, width, height);
        context.save();
        context.globalAlpha = backgroundAlpha;
        context.fillStyle = backgroundColor.rgb;
        context.fillRect(0, 0, width, height);
        context.restore();

        const { padding, lineHeight, lines } = textLayout(context, properties.text || 'Text', width, fontSize);
        context.textAlign = alignment;
        context.textBaseline = 'middle';
        context.fillStyle = textColor.rgb;
        context.globalAlpha = textColor.alpha;
        const maxLines = Math.max(1, Math.floor((height - padding * 2) / lineHeight));
        const visible = lines.slice(0, maxLines);
        if (lines.length > maxLines) {
            const index = visible.length - 1;
            let last = visible[index];
            while (last.length > 1 && measuredWidth(context, `${last}…`, fontSize) > width - padding * 2) {
                last = last.slice(0, -1);
            }
            visible[index] = `${last}…`;
        }
        const totalHeight = visible.length * lineHeight;
        const startY = height / 2 - totalHeight / 2 + lineHeight / 2;
        const x = alignment === 'left' ? padding : alignment === 'right' ? width - padding : width / 2;
        visible.forEach((line, index) => context.fillText(line, x, startY + index * lineHeight));
        this.texture.needsUpdate = true;
        context.globalAlpha = 1;
        this.material.depthWrite = backgroundAlpha >= 1;
        this.material.needsUpdate = true;
    }

    updateFrame() {
        if (this.destroyed || !this.root) return;
        if (this.root.parent !== this.object?.mesh && this.object?.mesh?.add) {
            this.object.mesh.add(this.root);
        }
        if (this.context.getComponent()?.properties?.billboard !== true) return;
        const camera = this.context.grid.modules.get('core.scene')?.camera;
        if (!camera) return;
        this.root.getWorldPosition(this._worldPosition);
        camera.getWorldPosition?.(this._cameraPosition);
        if (!camera.getWorldPosition) this._cameraPosition.copy(camera.position);
        const dx = this._cameraPosition.x - this._worldPosition.x;
        const dz = this._cameraPosition.z - this._worldPosition.z;
        if (Math.hypot(dx, dz) < 1e-8) return;
        this._worldQuaternion.setFromAxisAngle(WORLD_UP, Math.atan2(dx, dz));
        if (this.root.parent?.getWorldQuaternion) {
            this.root.parent.getWorldQuaternion(this._parentQuaternion).invert();
            this.root.quaternion.copy(this._parentQuaternion.multiply(this._worldQuaternion));
        } else {
            this.root.quaternion.copy(this._worldQuaternion);
        }
        this.root.updateMatrixWorld?.(true);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.needsUpdate = false;
        this.root?.removeFromParent?.();
        this.geometry?.dispose?.();
        this.material?.dispose?.();
        this.texture?.dispose?.();
        this.root = null;
        this.mesh = null;
        this.geometry = null;
        this.material = null;
        this.texture = null;
        this.canvas = null;
        this.canvasContext = null;
        this.object?.nameTag?.refreshBounds?.(this.object.mesh);
    }
}

export function createTextSignComponentDefinition() {
    return {
        type: 'text-sign',
        version: 1,
        displayName: 'Text / Sign',
        description: 'Shows words on or above this object.',
        keywords: ['sign', 'text', 'label', 'words', 'write', 'title', 'name', 'tooltip'],
        essentials: ['text', 'fontSize', 'color', 'backgroundColor', 'backgroundOpacity', 'autoSize', 'width',
            'height', 'billboard'],
        startProperties: { autoSize: true },
        category: 'Appearance',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: true,
        defaultProperties: {
            text: 'Text',
            fontSize: 96,
            color: '#ffffff',
            backgroundColor: '#111827',
            backgroundOpacity: 0.82,
            alignment: 'center',
            billboard: false,
            autoSize: false,
            width: 1.5,
            height: 0.5,
            offsetX: 0,
            offsetY: 1,
            offsetZ: 0
        },
        propertySchema: {
            text: {
                type: 'string', label: 'Text', multiline: true, rows: 4, livePreview: true,
                placeholder: 'Welcome\nAdd another line'
            },
            fontSize: { type: 'number', label: 'Text size', min: MIN_FONT_SIZE, max: MAX_FONT_SIZE, step: 1 },
            color: { type: 'color', label: 'Text color' },
            backgroundColor: { type: 'color', label: 'Background color' },
            backgroundOpacity: { type: 'number', label: 'Background opacity', min: 0, max: 1, step: 0.05 },
            alignment: {
                type: 'enum',
                label: 'Alignment',
                options: [
                    { value: 'left', label: 'Left' },
                    { value: 'center', label: 'Center' },
                    { value: 'right', label: 'Right' }
                ]
            },
            billboard: { type: 'boolean', label: 'Face the user' },
            autoSize: {
                type: 'boolean', label: 'Fit the sign to its text',
                description: 'Turn off to choose the width and height yourself. Text that does not fit is cut off.'
            },
            width: {
                type: 'number', label: 'Width', min: 0.05, max: 1000, step: 0.05,
                visibleWhen: { property: 'autoSize', equals: false }
            },
            height: {
                type: 'number', label: 'Height', min: 0.05, max: 1000, step: 0.05,
                visibleWhen: { property: 'autoSize', equals: false }
            },
            offsetX: { type: 'number', label: 'Local offset X', min: -10000, max: 10000, step: 0.1 },
            offsetY: { type: 'number', label: 'Local offset Y', min: -10000, max: 10000, step: 0.1 },
            offsetZ: { type: 'number', label: 'Local offset Z', min: -10000, max: 10000, step: 0.1 }
        },
        createRuntime: (context) => new TextSignComponentRuntime(context)
    };
}
