// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const AXES = new Set(['x', 'y', 'z']);

function finite(value, fallback = 0) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function axisOf(properties) {
    return AXES.has(properties?.axis) ? properties.axis : 'y';
}

function vector(value, fallback = { x: 0, y: 0, z: 0 }) {
    return {
        x: finite(value?.x, fallback.x),
        y: finite(value?.y, fallback.y),
        z: finite(value?.z, fallback.z)
    };
}

const axisField = (label = 'Axis') => ({
    type: 'enum',
    label,
    options: [
        { value: 'x', label: 'X' },
        { value: 'y', label: 'Y' },
        { value: 'z', label: 'Z' }
    ]
});

export const STARTER_BEHAVIORS = [
    {
        type: 'spin',
        displayName: 'Spin',
        description: 'Continuously rotates the object around one local axis.',
        targets: ['object'],
        needsUpdate: true,
        defaultProperties: { axis: 'y', degreesPerSecond: 60 },
        propertySchema: {
            axis: axisField(),
            degreesPerSecond: {
                type: 'number', label: 'Speed (degrees/second)', min: -36000, max: 36000, step: 5
            }
        },
        onCreate(api) {
            api.runtimeState.base = vector(api.getObject()?.rotation);
            api.runtimeState.elapsed = 0;
        },
        onUpdate(api, deltaTime) {
            const properties = api.properties;
            const axis = axisOf(properties);
            const sharedTime = api.getSharedTimeSeconds?.();
            if (!Number.isFinite(sharedTime)) {
                api.runtimeState.elapsed += Math.max(0, finite(deltaTime, 0));
            }
            const phaseTime = Number.isFinite(sharedTime)
                ? sharedTime
                : api.runtimeState.elapsed;
            const rotation = vector(api.runtimeState.base);
            rotation[axis] += finite(properties.degreesPerSecond, 60) * Math.PI / 180
                * phaseTime;
            rotation[axis] %= Math.PI * 2;
            api.setObjectTransform({ rotation });
        }
    },
    {
        type: 'hover-bob',
        displayName: 'Hover / Bob',
        description: 'Moves the object smoothly around its authored position.',
        targets: ['object'],
        needsUpdate: true,
        defaultProperties: { axis: 'y', amplitude: 0.25, cyclesPerSecond: 0.5, phaseDegrees: 0 },
        propertySchema: {
            axis: axisField(),
            amplitude: { type: 'number', label: 'Amplitude', min: 0, max: 10000, step: 0.05 },
            cyclesPerSecond: {
                type: 'number', label: 'Cycles per second', min: 0, max: 1000, step: 0.05
            },
            phaseDegrees: { type: 'number', label: 'Starting phase (degrees)', min: -36000, max: 36000, step: 5 }
        },
        onCreate(api) {
            api.runtimeState.base = vector(api.getObject()?.position);
            api.runtimeState.elapsed = 0;
        },
        onUpdate(api, deltaTime) {
            const properties = api.properties;
            const sharedTime = api.getSharedTimeSeconds?.();
            if (!Number.isFinite(sharedTime)) {
                api.runtimeState.elapsed += Math.max(0, finite(deltaTime, 0));
            }
            const phaseTime = Number.isFinite(sharedTime)
                ? sharedTime
                : api.runtimeState.elapsed;
            const phase = finite(properties.phaseDegrees, 0) * Math.PI / 180
                + phaseTime * finite(properties.cyclesPerSecond, 0.5) * Math.PI * 2;
            const position = vector(api.runtimeState.base);
            position[axisOf(properties)] += Math.sin(phase) * Math.max(0, finite(properties.amplitude, 0.25));
            api.setObjectTransform({ position });
        }
    },
    {
        type: 'look-at',
        displayName: 'Look At',
        description: 'Turns the object toward the local player or another object.',
        targets: ['object'],
        needsUpdate: true,
        defaultProperties: { target: 'player', objectId: null, yawOnly: true, turnSpeed: 360 },
        propertySchema: {
            target: {
                type: 'enum', label: 'Target', options: [
                    { value: 'player', label: 'Local player' },
                    { value: 'object', label: 'Object' }
                ]
            },
            objectId: {
                type: 'objectRef', label: 'Target object',
                visibleWhen: { property: 'target', equals: 'object' }
            },
            yawOnly: { type: 'boolean', label: 'Keep upright' },
            turnSpeed: {
                type: 'number', label: 'Turn speed (degrees/second)', min: 0, max: 36000, step: 10,
                description: '0 snaps to the target.'
            }
        },
        onUpdate(api, deltaTime) {
            const object = api.getObject();
            const properties = api.properties;
            const target = properties.target === 'object'
                ? api.getObject(properties.objectId)?.position
                : api.getPlayerPose()?.position;
            if (!object?.position || !target) return;
            const dx = finite(target.x) - finite(object.position.x);
            const dy = finite(target.y) - finite(object.position.y);
            const dz = finite(target.z) - finite(object.position.z);
            const horizontal = Math.hypot(dx, dz);
            if (horizontal < 1e-8 && Math.abs(dy) < 1e-8) return;
            const desired = {
                x: properties.yawOnly === false ? -Math.atan2(dy, Math.max(1e-8, horizontal)) : finite(object.rotation?.x),
                y: Math.atan2(dx, dz),
                z: properties.yawOnly === false ? 0 : finite(object.rotation?.z)
            };
            const rotation = vector(object.rotation);
            const speed = Math.max(0, finite(properties.turnSpeed, 360)) * Math.PI / 180;
            const amount = speed === 0 ? 1 : Math.min(1, speed * Math.max(0, finite(deltaTime, 0)));
            for (const axis of ['x', 'y', 'z']) {
                let difference = desired[axis] - rotation[axis];
                difference = Math.atan2(Math.sin(difference), Math.cos(difference));
                rotation[axis] += difference * amount;
            }
            api.setObjectTransform({ rotation });
        }
    },
    {
        type: 'patrol',
        displayName: 'Patrol',
        description: 'Moves between two offsets from the authored position.',
        targets: ['object'],
        needsUpdate: true,
        defaultProperties: {
            pointA: { x: 0, y: 0, z: 0 },
            pointB: { x: 5, y: 0, z: 0 },
            speed: 1,
            pingPong: true
        },
        propertySchema: {
            pointA: { type: 'vector3', label: 'Start offset', min: -100000, max: 100000, step: 0.1 },
            pointB: { type: 'vector3', label: 'End offset', min: -100000, max: 100000, step: 0.1 },
            speed: { type: 'number', label: 'Speed (units/second)', min: 0, max: 100000, step: 0.1 },
            pingPong: { type: 'boolean', label: 'Return to start' }
        },
        onCreate(api) {
            api.runtimeState.base = vector(api.getObject()?.position);
            api.runtimeState.phaseDistance = 0;
        },
        onUpdate(api, deltaTime) {
            const properties = api.properties;
            const start = vector(properties.pointA);
            const end = vector(properties.pointB, { x: 5, y: 0, z: 0 });
            const length = Math.hypot(end.x - start.x, end.y - start.y, end.z - start.z);
            if (length < 1e-8) return;
            const sharedTime = api.getSharedTimeSeconds?.();
            const speed = Math.max(0, finite(properties.speed, 1));
            if (Number.isFinite(sharedTime)) {
                api.runtimeState.phaseDistance = sharedTime * speed;
            } else {
                const step = speed * Math.max(0, finite(deltaTime, 0));
                api.runtimeState.phaseDistance += step;
            }
            let distance;
            if (properties.pingPong === false) {
                distance = ((api.runtimeState.phaseDistance % length) + length) % length;
            } else {
                const phase = ((api.runtimeState.phaseDistance % (length * 2)) + length * 2)
                    % (length * 2);
                distance = phase <= length ? phase : length * 2 - phase;
            }
            const t = distance / length;
            const base = vector(api.runtimeState.base);
            api.setObjectTransform({
                position: {
                    x: base.x + start.x + (end.x - start.x) * t,
                    y: base.y + start.y + (end.y - start.y) * t,
                    z: base.z + start.z + (end.z - start.z) * t
                }
            });
        }
    },
    {
        type: 'follow-player',
        displayName: 'Follow Player',
        description: 'Moves toward the local player while maintaining a stopping distance.',
        targets: ['object'],
        needsUpdate: true,
        defaultProperties: { speed: 2, stoppingDistance: 1.5, followHeight: false },
        propertySchema: {
            speed: { type: 'number', label: 'Speed (units/second)', min: 0, max: 100000, step: 0.1 },
            stoppingDistance: { type: 'number', label: 'Stopping distance', min: 0, max: 100000, step: 0.1 },
            followHeight: { type: 'boolean', label: 'Follow vertical movement' }
        },
        onUpdate(api, deltaTime) {
            const object = api.getObject();
            const target = api.getPlayerPose()?.position;
            if (!object?.position || !target) return;
            const properties = api.properties;
            const position = vector(object.position);
            const delta = {
                x: finite(target.x) - position.x,
                y: properties.followHeight === true ? finite(target.y) - position.y : 0,
                z: finite(target.z) - position.z
            };
            const distance = Math.hypot(delta.x, delta.y, delta.z);
            const stop = Math.max(0, finite(properties.stoppingDistance, 1.5));
            if (distance <= stop || distance < 1e-8) return;
            const move = Math.min(distance - stop,
                Math.max(0, finite(properties.speed, 2)) * Math.max(0, finite(deltaTime, 0)));
            position.x += delta.x / distance * move;
            position.y += delta.y / distance * move;
            position.z += delta.z / distance * move;
            api.setObjectTransform({ position });
        }
    }
];
