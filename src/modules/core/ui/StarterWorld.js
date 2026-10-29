// Reusable authored content: ordinary entities/components, no tutorial runtime.
// Keep stations independent so another starter experience can select a subset.
// Content revision only: existing authored playgrounds are never rewritten.
export const STARTER_WORLD_VERSION = 3;
export const STARTER_GUIDE_KIND = 'grid-playground-guide';
export const STARTER_BROWSER_URL = 'https://start.duckduckgo.com/';
export const STARTER_WORLD_NAME = 'Grid Playground';

function component(id, type, properties, version = 1) {
    return { id, type, version, enabled: true, properties };
}

export function createStarterWorldRecords(seed, { homeLayerId = 0, owner = '' } = {}) {
    if (typeof seed !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(seed)) {
        throw new TypeError('Starter world requires a stable seed');
    }
    const id = name => `${seed}-${name}`;
    const entity = (name, type, position, extra = {}) => ({ type, data: {
        id: id(name), name, position, rotation: { x: 0, y: 0, z: 0 },
        animate: false, owner, ...extra
    } });
    const sculptureId = id('Sculpture');
    const animatorId = id('sculpture-motion');
    const action = {
        type: 'invoke-component-action', target: { kind: 'component', objectId: sculptureId, componentId: animatorId },
        actionName: 'toggle', args: {}
    };
    const dropAction = {
        type: 'invoke-component-action', target: {
            kind: 'component', objectId: id('Try moving this sphere'), componentId: id('gravity-body')
        }, actionName: 'reset', args: {}
    };
    const homeAction = {
        type: 'invoke-component-action', target: {
            kind: 'component', objectId: id('Return home'), componentId: id('home-portal')
        }, actionName: 'activate', args: {}
    };
    const home = { x: 7.2, y: 2.05, z: -2.8 };
    const controls = (name, position, title, label, message, targetAction, color) => entity(name, 'core:group', position, {
        components: [
            component(id(`${message}-panel`), 'world-ui', {
                document: { version: 1, id: id(`${message}-document`), initialFocus: message, width: 390, height: 150, pixelsPerUnit: 150,
                    root: { id: 'root', type: 'canvas', style: {
                        display: 'flex', direction: 'column', padding: 18, gap: 12,
                        radius: 14, background: '#14213df5', color: '#f8fafc'
                    }, children: [
                        { id: 'title', type: 'text', text: title, style: { fontSize: 22 } },
                        { id: message, type: 'button', text: label, event: message,
                            style: { padding: 14, radius: 8, background: color, color: '#ffffff' } }
                    ] }
                }, interactive: true, doubleSided: true
            }),
            component(id(`${message}-button`), 'trigger', { event: 'message', message, actions: [targetAction] }),
            component(id(`${message}-interact`), 'trigger', { event: 'interact', prompt: label, actions: [targetAction] })
        ]
    });
    const records = [
        // These are ordinary saved windows. Browser tabs/cookies remain in the
        // browser's owner-local store; only this public starter URL is authored.
        entity('Spatial browser', 'core:window', { x: 0, y: 2.7, z: -0.8 }, {
            title: 'Spatial browser', kind: 'core.browser:browser',
            params: { url: STARTER_BROWSER_URL }, width: 840, height: 570,
            scale: { x: 0.65, y: 0.65, z: 0.65 }, private: false
        }),
        entity('Playground guide', 'core:window', { x: -4.4, y: 2.65, z: 0.2 }, {
            title: 'Start here', kind: STARTER_GUIDE_KIND, params: {},
            width: 400, height: 560, scale: { x: 0.8, y: 0.8, z: 0.8 }, private: false,
            rotation: { x: 0, y: 0.16, z: 0 }
        }),
        entity('Studio floor', 'core:cube', { x: 0, y: -0.13, z: 0 }, {
            color: '#192a3b', scale: { x: 13, y: 0.2, z: 8 }
        }),
        entity('Browser desk', 'core:cube', { x: 0, y: 0.62, z: -0.6 }, {
            color: '#263b50', scale: { x: 6, y: 0.22, z: 1.6 }
        }),
        entity('Desk foot left', 'core:cube', { x: -2.6, y: 0.26, z: -0.6 }, {
            color: '#39757d', scale: { x: 0.16, y: 0.52, z: 1.1 }
        }),
        entity('Desk foot right', 'core:cube', { x: 2.6, y: 0.26, z: -0.6 }, {
            color: '#39757d', scale: { x: 0.16, y: 0.52, z: 1.1 }
        }),
        entity('Desk light strip', 'core:cube', { x: 0, y: 0.66, z: 0.23 }, {
            color: '#72e1cf', scale: { x: 5.7, y: 0.04, z: 0.035 }
        }),
        entity('Sculpture plinth', 'core:cylinder', { x: 4.4, y: 0.15, z: 0 }, {
            color: '#18263b', scale: { x: 2.2, y: 0.3, z: 2.2 }
        }),
        entity('Sculpture', 'core:torus', { x: 4.4, y: 1.35, z: 0 }, {
            color: '#55d9d0', components: [
                component(animatorId, 'transform-animator', {
                    transformMode: 'relative', positionY: 1.8, rotationY: 180,
                    scaleX: 1, scaleY: 1, scaleZ: 1, duration: 1.3,
                    easing: 'ease-in-out', autoplay: false, syncPlayback: true
                }),
                component(id('sculpture-interact'), 'trigger', {
                    event: 'interact', prompt: 'Lift / lower sculpture', actions: [action]
                })
            ]
        }),
        entity('Control panel backing', 'core:cube', { x: 4.4, y: 1.2, z: 1.93 }, {
            color: '#14213d', scale: { x: 2.6, y: 1.15, z: 0.08 }
        }),
        entity('Lift / lower sculpture', 'core:group', { x: 4.4, y: 1.2, z: 2 }, {
            components: [
                component(id('sculpture-controls'), 'world-ui', {
                    document: { version: 1, id: id('controls'), initialFocus: 'lift', width: 360, height: 150, pixelsPerUnit: 150,
                        root: { id: 'root', type: 'canvas', style: {
                            display: 'flex', direction: 'column', padding: 18, gap: 12,
                            radius: 14, background: '#14213df5', color: '#f8fafc'
                        }, children: [
                            { id: 'title', type: 'text', text: 'Your first interaction', style: { fontSize: 22 } },
                            { id: 'lift', type: 'button', text: 'Lift / lower sculpture', event: 'lift',
                                style: { padding: 14, radius: 8, background: '#087f8cff', color: '#ffffff' } }
                        ] }
                    }, interactive: true, doubleSided: true
                }),
                component(id('control-action'), 'trigger', { event: 'message', message: 'lift', actions: [action] })
            ]
        }),
        entity('Studio title', 'core:group', { x: 0, y: 5.3, z: -1 }, {
            components: [component(id('studio-title'), 'text-sign', {
                text: 'GRID PLAYGROUND', fontSize: 82, width: 7, height: 0.85,
                color: '#91e8da', backgroundOpacity: 0, offsetY: 0, billboard: false
            })]
        }),
        entity('Try moving this cube', 'core:cube', { x: -5, y: 0.65, z: 3.1 }, { color: '#f1ae5b' }),
        entity('Gravity landing pad', 'core:cube', { x: -3, y: 0.12, z: 3.1 }, {
            color: '#423460', scale: { x: 2.6, y: 0.24, z: 2.6 }, components: [
                component(id('gravity-pad-collider'), 'physics-collider', { shape: 'box' }),
                component(id('gravity-pad-body'), 'rigid-body', { bodyType: 'static', friction: 0.6, restitution: 0.7 })
            ]
        }),
        entity('Try moving this sphere', 'core:sphere', { x: -3, y: 3.2, z: 3.1 }, {
            color: '#c4a2ff', scale: { x: 0.8, y: 0.8, z: 0.8 }, components: [
                component(id('gravity-collider'), 'physics-collider', { shape: 'sphere', radius: 0.5 }),
                component(id('gravity-body'), 'rigid-body', {
                    bodyType: 'dynamic', mass: 1, gravityScale: 1, restitution: 0.72,
                    friction: 0.6, linearDamping: 0.04, angularDamping: 0.1, canSleep: true
                }),
                component(id('gravity-surface'), 'material-surface', {
                    overrideRoughness: true, roughness: 0.25, overrideMetalness: true, metalness: 0.35
                }, 3),
                component(id('gravity-interact'), 'trigger', {
                    event: 'interact', prompt: 'Try gravity', actions: [dropAction]
                })
            ]
        }),
        entity('Together bench', 'core:cube', { x: 0, y: 0.4, z: -4.5 }, {
            color: '#317f98', scale: { x: 2.4, y: 0.8, z: 0.7 }
        }),
        entity('Home landing', 'core:cylinder', { x: home.x, y: 0.11, z: home.z }, {
            color: '#242c48', scale: { x: 3.6, y: 0.22, z: 3.6 }
        }),
        entity('Home outer frame', 'core:torus', { ...home, z: home.z - 0.06 }, {
            color: '#665981', torusRadius: 1.55, torusTube: 0.045
        }),
        entity('Home veil', 'core:cylinder', { ...home, z: home.z - 0.05 }, {
            color: '#4c3582', rotation: { x: Math.PI / 2, y: 0, z: 0 }, scale: { x: 2.5, y: 0.025, z: 2.5 },
            components: [component(id('home-veil-surface'), 'material-surface', {
                mode: 'surface-shader', shaderPreset: 'hologram', shaderIntensity: 0.7,
                opacity: 0.48, transparencyMode: 'fade', doubleSided: true,
                overrideEmissive: true, emissive: '#462879', emissiveIntensity: 0.55
            }, 3)]
        }),
        entity('Return home', 'core:torus', { ...home }, {
            color: '#c4a2ff', torusRadius: 1.35, torusTube: 0.075,
            components: [
                component(id('home-portal'), 'portal-spawn', {
                    targetMode: 'layer', targetOwner: owner, targetLayer: homeLayerId,
                    x: 0, y: 2, z: 5, activateOnInteract: true, prompt: 'Return to your home layer'
                }),
                component(id('home-motion'), 'transform-animator', {
                    transformMode: 'relative', rotationZ: 360, duration: 18, easing: 'linear',
                    loop: true, autoplay: true, syncPlayback: true
                }),
                component(id('home-surface'), 'material-surface', {
                    overrideEmissive: true, emissive: '#b196ff', emissiveIntensity: 1.1,
                    mode: 'surface-shader', shaderPreset: 'pulse', shaderIntensity: 0.45
                }, 3),
                component(id('home-light'), 'light', {
                    lightType: 'point', color: '#b5a0ff', intensity: 4, distance: 5, castShadow: false, offsetZ: 0.4
                }),
                component(id('home-particles'), 'particle-effects', {
                    shape: 'circle', shapeRadius: 1.23, radiusThickness: 0,
                    directionX: 0, directionY: 0, directionZ: 1, spread: 0,
                    rate: 16, maxParticles: 48, speed: 0.12, speedVariance: 0.2, lifetime: 1.8,
                    gravity: { x: 0, y: 0, z: 0 }, blending: 'additive',
                    colorOverLife: [{ t: 0, color: '#d6c5ff' }, { t: 0.5, color: '#7bf5e4' }, { t: 1, color: '#7bf5e400' }],
                    sizeOverLife: [{ t: 0, v: 0.045 }, { t: 1, v: 0.01 }]
                }, 4)
            ]
        }),
        entity('Home title', 'core:group', { ...home, y: 4.05 }, {
            components: [component(id('home-sign'), 'text-sign', {
                text: 'HOME', fontSize: 256, width: 3, height: 0.8,
                color: '#e0d4ff', backgroundOpacity: 0, offsetY: 0, billboard: false
            })]
        }),
        controls('Home controls', { x: home.x, y: 0.85, z: home.z + 1.7 }, 'A way back to your space', 'Return home', 'home', homeAction, '#645095'),
        // Asymmetric attached markers make the ring's rotation visible. They
        // follow the authored parent through the normal Attachment component.
        ...[0, 2.1, 4.2].map((angle, index) => {
            const x = Math.sin(angle) * 1.35, y = Math.cos(angle) * 1.35;
            return entity(`Home orbit marker ${index + 1}`, 'core:cube', { x: home.x + x, y: home.y + y, z: home.z + 0.1 }, {
                color: index === 0 ? '#8cf4df' : '#e1d4ff', scale: { x: 0.14, y: 0.3, z: 0.14 },
                components: [component(id(`home-attachment-${index}`), 'parent-attachment', {
                    parentObjectId: id('Return home'), localX: x, localY: y, localZ: 0.1,
                    localRotationZ: angle ? -angle * 180 / Math.PI : 0, localScaleX: 0.14, localScaleY: 0.3, localScaleZ: 0.14
                })]
            });
        })
    ];
    return records;
}


// Normal authored space components: the active layer owns its environment and
// recovery policy; existing runtimes provide the sky and Walk-only reset.
export function createStarterSpaceOperations(seed) {
    if (typeof seed !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(seed)) throw new TypeError('Starter world requires a stable seed');
    return [
        { op: 'add', id: `${seed}-floor`, type: 'space-grid', properties: {
            floorEnabled: true, size: 20, tileCount: 20, circular: false,
            showGrid: true, gridLineColor: '#253e56', centerLineColor: '#486878',
            showBackground: true, backgroundColor: '#122435'
        } },
        { op: 'add', id: `${seed}-sky`, type: 'space-lighting', properties: {
            skyMode: 'procedural', skySunControl: 'time', skyTimeOfDay: 17,
            skyCycle: false, skyNorth: 100, skyFullSphere: true,
            skyBrightness: 0.9, skyClouds: 0.3, skyCloudAnimate: true,
            skyCloudSpeed: 0.01, skyCloudEvolutionSpeed: 0.005,
            skyEnvironment: true
        } },
        { op: 'add', id: `${seed}-spawn`, type: 'space-spawn-point', properties: {
            x: -1.6, y: 2.65, z: 5.5, yaw: 0, showGizmo: false
        } },
        { op: 'add', id: `${seed}-users`, type: 'space-users', properties: {
            startingMode: 'fly', enforceMode: 'none', fallResetEnabled: true, fallResetDistance: 12
        } }
    ];
}

// Fit the two authored panels as rectangles, instead of a bounding sphere that
// makes the first view too distant to read. This is used only for new content;
// later navigation frames live objects and never writes their transforms.
export function starterArrivalPose({ fov = 75, aspect = 1.5 } = {}) {
    const panels = createStarterWorldRecords('framing').filter(record => record.type === 'core:window');
    const corners = panels.flatMap(({ data }) => {
        const halfWidth = data.width * 0.01 * data.scale.x / 2;
        const halfHeight = data.height * 0.01 * data.scale.y / 2;
        return [-1, 1].flatMap(x => [-1, 1].map(y => ({
            x: data.position.x + x * halfWidth * Math.cos(data.rotation.y),
            y: data.position.y + y * halfHeight,
            z: data.position.z - x * halfWidth * Math.sin(data.rotation.y)
        })));
    });
    const center = {
        x: (Math.min(...corners.map(p => p.x)) + Math.max(...corners.map(p => p.x))) / 2,
        y: (Math.min(...corners.map(p => p.y)) + Math.max(...corners.map(p => p.y))) / 2,
        z: 0
    };
    const vertical = Math.tan(Math.max(20, Math.min(120, Number(fov) || 75)) * Math.PI / 360);
    const horizontal = vertical * Math.max(0.25, Math.min(4, Number(aspect) || 1.5));
    const z = Math.max(...corners.map(p => p.z + Math.max(
        Math.abs(p.x - center.x) / horizontal, Math.abs(p.y - center.y) / vertical
    ))) * 1.15 + 0.4;
    return { position: { x: center.x, y: center.y, z }, target: center };
}
