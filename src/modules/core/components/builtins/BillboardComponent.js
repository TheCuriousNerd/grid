// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const LOCAL_X = new THREE.Vector3(1, 0, 0);

function sourceOrientation(properties, object) {
    const configured = properties?.sourceOrientation || 'auto';
    if (configured === 'horizontal' || configured === 'upright') return configured;
    return object?.type === 'core:file'
        && String(object.data?.mimeType || '').toLowerCase().startsWith('image/')
        ? 'horizontal'
        : 'upright';
}

export class BillboardComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.updatePriority = 75;
        this.needsUpdate = true;
        this.destroyed = false;
        this._objectPosition = new THREE.Vector3();
        this._cameraPosition = new THREE.Vector3();
        this._parentQuaternion = new THREE.Quaternion();
        this._worldQuaternion = new THREE.Quaternion();
        this._yawQuaternion = new THREE.Quaternion();
        this._tiltQuaternion = new THREE.Quaternion();
    }

    start() {
        if (!this.object?.mesh) throw new Error('This object has no visual root to billboard');
        this.updateFrame();
        this.context.setStatus('ready', '');
    }

    update() {
        this.updateFrame();
    }

    updateFrame() {
        const mesh = this.object?.mesh;
        const camera = this.context.grid.modules.get('core.scene')?.camera;
        if (this.destroyed || !mesh || !camera) return;

        mesh.getWorldPosition(this._objectPosition);
        camera.getWorldPosition?.(this._cameraPosition);
        if (!camera.getWorldPosition) this._cameraPosition.copy(camera.position);
        const dx = this._cameraPosition.x - this._objectPosition.x;
        const dz = this._cameraPosition.z - this._objectPosition.z;
        if (Math.hypot(dx, dz) < 1e-8) return;

        const properties = this.context.getComponent()?.properties || {};
        const yawOffset = Number(properties.yawOffset);
        const yaw = Math.atan2(dx, dz) + THREE.MathUtils.degToRad(
            Number.isFinite(yawOffset) ? yawOffset : 0
        );
        this._yawQuaternion.setFromAxisAngle(WORLD_UP, yaw);
        this._worldQuaternion.copy(this._yawQuaternion);
        if (sourceOrientation(properties, this.object) === 'horizontal') {
            // Image objects author their plane flat on the XZ surface. Rotate
            // that local up-facing normal forward before applying world yaw.
            this._tiltQuaternion.setFromAxisAngle(LOCAL_X, Math.PI / 2);
            this._worldQuaternion.multiply(this._tiltQuaternion);
        }

        if (mesh.parent?.getWorldQuaternion) {
            mesh.parent.getWorldQuaternion(this._parentQuaternion).invert();
            mesh.quaternion.copy(this._parentQuaternion.multiply(this._worldQuaternion));
        } else {
            mesh.quaternion.copy(this._worldQuaternion);
        }
        mesh.updateMatrixWorld?.(true);
        // Entity updates its name tag before component frames run. Reapply the
        // tag's counter-transform against the billboard quaternion so it stays
        // directly below the object instead of orbiting with the image plane.
        this.object.nameTag?.update?.(this.object);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.needsUpdate = false;
        // The component is visual-only: restore the latest authored object
        // rotation, including edits received while billboarding was active.
        if (this.object?.mesh && this.object?.rotation) {
            this.object.mesh.rotation.copy(this.object.rotation);
            this.object.mesh.updateMatrixWorld?.(true);
            this.object.nameTag?.update?.(this.object);
        }
    }
}

export function createBillboardComponentDefinition() {
    return {
        type: 'billboard',
        version: 1,
        displayName: 'Billboard',
        description: 'Keeps the object upright and turned toward you.',
        keywords: ['face', 'look', 'label'],
        category: 'Appearance',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: false,
        defaultProperties: {
            sourceOrientation: 'auto',
            yawOffset: 0
        },
        propertySchema: {
            sourceOrientation: {
                type: 'enum',
                label: 'Source orientation',
                description: 'Auto recognizes flat image objects; use Upright for models and other vertical objects.',
                options: [
                    { value: 'auto', label: 'Auto' },
                    { value: 'horizontal', label: 'Flat image' },
                    { value: 'upright', label: 'Already upright' }
                ]
            },
            yawOffset: {
                type: 'number',
                label: 'Yaw offset degrees',
                description: 'Fine-tune which side of the object faces the user.',
                min: -180,
                max: 180,
                step: 1
            }
        },
        createRuntime: (context) => new BillboardComponentRuntime(context)
    };
}
