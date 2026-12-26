// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    createWireBoxGizmo,
    createWireSphereGizmo,
    disposeComponentGizmo
} from '../ComponentGizmos.js';

const MOVEMENT_MODES = new Set(['any', 'walk', 'fly']);

function finite(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

export class TriggerVolumeComponentRuntime {
    constructor(context) {
        this.context = context;
        this.updatePriority = 100;
        this.needsUpdate = true;
        this.destroyed = false;
        this.elapsed = 0;
        this.inside = false;
        this.activeInside = false;
        this.lastEnterAt = -Infinity;
        this.lastStayAt = -Infinity;
        this.localPlayerPoint = new THREE.Vector3();
        this.inverseRotation = new THREE.Quaternion();
        this.volumeGizmo = null;
    }

    start() {
        if (!this.context.object) throw new Error('Trigger Volumes require an object');
        this._updateVolumeGizmo();
        this.context.setStatus('ready', 'Waiting for the local player');
    }

    update() {
        // Treat edited bounds as a fresh volume. Runtime occupancy is local
        // state and is deliberately never written into the component record.
        this.inside = false;
        this.activeInside = false;
        this.lastEnterAt = -Infinity;
        this.lastStayAt = -Infinity;
        this._updateVolumeGizmo();
        this.context.setStatus('ready', 'Waiting for the local player');
    }

    _updateVolumeGizmo() {
        disposeComponentGizmo(this.volumeGizmo);
        this.volumeGizmo = null;
        const component = this.context.getComponent();
        const properties = component?.properties || {};
        const root = this.context.object?.mesh;
        if (this.destroyed || (properties.showVolume !== true
            && this.context.isEditorFocused?.() !== true) || !root?.add) return;
        this.volumeGizmo = properties.shape === 'sphere'
            ? createWireSphereGizmo({
                radius: Math.max(0.01, finite(properties.radius, 2)),
                color: 0x22d3ee,
                componentId: component?.id
            })
            : createWireBoxGizmo({
                width: Math.max(0.01, finite(properties.width, 2)),
                height: Math.max(0.01, finite(properties.height, 2)),
                depth: Math.max(0.01, finite(properties.depth, 2)),
                color: 0x22d3ee,
                componentId: component?.id
            });
        this.volumeGizmo.position.set(
            finite(properties.offsetX, 0),
            finite(properties.offsetY, 1),
            finite(properties.offsetZ, 0)
        );
        root.add(this.volumeGizmo);
    }

    _movementModeMatches(properties, scene) {
        const filter = MOVEMENT_MODES.has(properties.movementMode)
            ? properties.movementMode
            : 'any';
        if (filter === 'any') return true;
        const walking = scene?.api?.getWalkMode?.() === true;
        return filter === 'walk' ? walking : !walking;
    }

    _toLocalPoint(position) {
        const object = this.context.object;
        const point = this.localPlayerPoint.set(
            finite(position?.x, 0),
            finite(position?.y, 0),
            finite(position?.z, 0)
        );
        if (object?.mesh?.worldToLocal) {
            object.mesh.updateMatrixWorld?.(true);
            return object.mesh.worldToLocal(point);
        }

        point.sub(object?.position || new THREE.Vector3());
        if (object?.rotation) {
            this.inverseRotation.setFromEuler(object.rotation).invert();
            point.applyQuaternion(this.inverseRotation);
        }
        const scale = object?.scale;
        if (scale) {
            point.x /= Math.abs(scale.x) > 1e-9 ? scale.x : 1;
            point.y /= Math.abs(scale.y) > 1e-9 ? scale.y : 1;
            point.z /= Math.abs(scale.z) > 1e-9 ? scale.z : 1;
        }
        return point;
    }

    _contains(point, properties) {
        const x = point.x - finite(properties.offsetX, 0);
        const y = point.y - finite(properties.offsetY, 1);
        const z = point.z - finite(properties.offsetZ, 0);
        if (properties.shape === 'sphere') {
            const radius = Math.max(0.01, finite(properties.radius, 2));
            return x * x + y * y + z * z <= radius * radius;
        }
        const halfX = Math.max(0.01, finite(properties.width, 2)) / 2;
        const halfY = Math.max(0.01, finite(properties.height, 2)) / 2;
        const halfZ = Math.max(0.01, finite(properties.depth, 2)) / 2;
        return Math.abs(x) <= halfX && Math.abs(y) <= halfY && Math.abs(z) <= halfZ;
    }

    _dispatch(eventName, properties, extra = {}) {
        return this.context.manager._dispatchTargetEvent(this.context.target, eventName, {
            triggerVolumeComponentId: this.context.getComponent().id,
            shape: properties.shape === 'sphere' ? 'sphere' : 'box',
            ...extra
        });
    }

    updateFrame(deltaTime) {
        if (this.destroyed) return;
        this.elapsed += Math.max(0, finite(deltaTime, 0));
        const scene = this.context.grid.modules.get('core.scene');
        const pose = scene?.api?.getPlayerPose?.();
        const properties = this.context.getComponent()?.properties || {};
        const eligible = !!pose?.position && this._movementModeMatches(properties, scene);
        const geometricallyInside = eligible && this._contains(
            this._toLocalPoint(pose.position),
            properties
        );

        if (geometricallyInside && !this.inside) {
            this.inside = true;
            const cooldown = Math.max(0, finite(properties.cooldown, 0));
            if (this.elapsed - this.lastEnterAt >= cooldown) {
                this.activeInside = true;
                this.lastEnterAt = this.elapsed;
                this.lastStayAt = this.elapsed;
                this._dispatch('enter', properties);
                this.context.setStatus('ready', 'Local player is inside');
            }
        } else if (geometricallyInside && this.activeInside) {
            const interval = Math.max(0.05, finite(properties.stayInterval, 1));
            if (this.elapsed - this.lastStayAt >= interval) {
                const elapsedInside = this.elapsed - this.lastEnterAt;
                this.lastStayAt = this.elapsed;
                this._dispatch('stay', properties, { elapsedInside });
            }
        } else if (!geometricallyInside && this.inside) {
            this.inside = false;
            if (this.activeInside) {
                this.activeInside = false;
                this._dispatch('exit', properties, { reason: eligible ? 'left' : 'filter' });
            }
            this.context.setStatus('ready', 'Waiting for the local player');
        }
    }

    setEditorFocused() {
        this._updateVolumeGizmo();
    }

    destroy() {
        this.destroyed = true;
        this.inside = false;
        this.activeInside = false;
        disposeComponentGizmo(this.volumeGizmo);
        this.volumeGizmo = null;
    }
}

export function createTriggerVolumeComponentDefinition() {
    return {
        type: 'trigger-volume',
        version: 1,
        displayName: 'Trigger Volume',
        description: 'Notices when you walk into or out of an area.',
        keywords: ['enter', 'leave', 'area', 'near', 'zone'],
        essentials: ['shape', 'width', 'height', 'depth', 'radius', 'showVolume'],
        category: 'Interaction',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {
            shape: 'box',
            offsetX: 0,
            offsetY: 1,
            offsetZ: 0,
            width: 2,
            height: 2,
            depth: 2,
            radius: 2,
            showVolume: false,
            movementMode: 'any',
            cooldown: 0,
            stayInterval: 1
        },
        propertySchema: {
            shape: {
                type: 'enum', label: 'Shape', options: [
                    { value: 'box', label: 'Box' },
                    { value: 'sphere', label: 'Sphere' }
                ]
            },
            showVolume: {
                type: 'boolean', label: 'Show trigger volume',
                description: 'Shows the invisible trigger bounds while editing.'
            },
            offsetX: { type: 'number', label: 'Center X', min: -10000, max: 10000, step: 0.1 },
            offsetY: { type: 'number', label: 'Center Y', min: -10000, max: 10000, step: 0.1 },
            offsetZ: { type: 'number', label: 'Center Z', min: -10000, max: 10000, step: 0.1 },
            width: {
                type: 'number', label: 'Width', min: 0.01, max: 10000, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'box' }
            },
            height: {
                type: 'number', label: 'Height', min: 0.01, max: 10000, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'box' }
            },
            depth: {
                type: 'number', label: 'Depth', min: 0.01, max: 10000, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'box' }
            },
            radius: {
                type: 'number', label: 'Radius', min: 0.01, max: 10000, step: 0.1,
                visibleWhen: { property: 'shape', equals: 'sphere' }
            },
            movementMode: {
                type: 'enum', label: 'Player filter', options: [
                    { value: 'any', label: 'Walk or Fly' },
                    { value: 'walk', label: 'Walk Mode only' },
                    { value: 'fly', label: 'Fly Mode only' }
                ]
            },
            cooldown: {
                type: 'number', label: 'Re-entry cooldown (seconds)', min: 0, max: 86400, step: 0.1,
                description: 'After an entry, suppresses another entry until this time has elapsed.'
            },
            stayInterval: {
                type: 'number', label: 'Stay repeat interval (seconds)', min: 0.05, max: 86400, step: 0.05,
                description: 'While the local player remains inside, emits a stay event at this interval.'
            }
        },
        createRuntime: (context) => new TriggerVolumeComponentRuntime(context)
    };
}
