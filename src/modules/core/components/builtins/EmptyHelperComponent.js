import * as THREE from 'three';
import { createComponentGizmoController, createWireBoxGizmo, createWireSphereGizmo } from '../ComponentGizmos.js';

export class EmptyHelperComponentRuntime {
    constructor(context) {
        this.context = context;
        this.updatePriority = 140;
        this.needsUpdate = true;
        this.scheduleTasks = [{ id: 'helper', phase: 'pre-render', method: 'updateFrame', continuous: true }];
        this.position = new THREE.Vector3();
        this.quaternion = new THREE.Quaternion();
        this._pickToken = Symbol('empty-helper-pick');
        this._pickProxy = null;
        this.gizmos = createComponentGizmoController(context, {
            build: ({ properties, componentId }) => {
                const size = Math.min(100, Math.max(0.01, Number(properties.size) || 0.2));
                if (properties.style === 'box') return createWireBoxGizmo({ width: size, height: size, depth: size, color: properties.color, componentId });
                if (properties.style === 'sphere') return createWireSphereGizmo({ radius: size / 2, color: properties.color, componentId });
                // AxesHelper owns its geometry and material; the controller
                // releases both and keeps it out of picking and object bounds.
                const axes = new THREE.AxesHelper(size);
                axes.material.depthTest = false;
                axes.material.depthWrite = false;
                axes.material.toneMapped = false;
                return axes;
            },
            resolve: () => {
                const mesh = context.object?.mesh;
                if (!mesh) return null;
                mesh.updateWorldMatrix(true, false);
                mesh.getWorldPosition(this.position);
                mesh.getWorldQuaternion(this.quaternion);
                return { position: this.position, quaternion: this.quaternion };
            }
        });
    }
    _releasePickPriority() {
        if (this._pickProxy?.userData.emptyHelperPick === this._pickToken) {
            delete this._pickProxy.userData.emptyHelperPick;
        }
        this._pickProxy = null;
    }
    _syncPickPriority() {
        // The visual is deliberately drawn through model geometry. Its empty's
        // existing pick proxy must likewise win over the model's broad bounds,
        // but only while the helper is visible. Keep ordinary empties and all
        // other component gizmos on their normal picking paths.
        const proxy = this.gizmos.current?.visible !== false && this.gizmos.current
            ? this.context.object?.pickProxy : null;
        if (this._pickProxy !== proxy) this._releasePickPriority();
        if (proxy) {
            proxy.userData.emptyHelperPick = this._pickToken;
            this._pickProxy = proxy;
        }
    }
    start() { this.gizmos.refresh(); this._syncPickPriority(); }
    update() { this.gizmos.refresh(); this._syncPickPriority(); }
    setEditorFocused() { this.gizmos.refresh(); this._syncPickPriority(); }
    updateFrame() { this.gizmos.sync(); this._syncPickPriority(); }
    destroy() { this._releasePickPriority(); this.gizmos.destroy(); }
}

export function createEmptyHelperComponentDefinition() {
    return {
        type: 'empty-helper', version: 1, displayName: 'Empty Helper', category: 'Structure',
        description: 'A selectable empty can mark a pivot, attachment, light, effect or trigger without adding visible model geometry.',
        targets: ['object'], runtimeScope: 'visible', allowMultiple: false,
        defaultProperties: { style: 'axes', size: 0.2, color: '#67d8ef', showGizmo: true },
        propertySchema: {
            style: { type: 'enum', label: 'Helper shape', options: [
                { value: 'axes', label: 'Local axes' }, { value: 'box', label: 'Box' }, { value: 'sphere', label: 'Sphere' }
            ] },
            size: { type: 'number', label: 'Helper size', min: 0.01, max: 100, step: 0.01, description: 'World units; stays readable when its parent is scaled.' },
            color: { type: 'color', label: 'Shape color', description: 'Box and sphere color. Axes use red X, green Y and blue Z.' },
            showGizmo: { type: 'boolean', label: 'Show helper', description: 'Also appears while this component card is open. Does not add a collider.' }
        },
        createRuntime: context => new EmptyHelperComponentRuntime(context)
    };
}
