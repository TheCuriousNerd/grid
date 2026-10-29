// Reusable authored content: ordinary entities/components, no tutorial runtime.
// Keep stations independent so another starter experience can select a subset.
// Content revision only: existing authored playgrounds are never rewritten.
export const STARTER_WORLD_VERSION = 2;
export const STARTER_GUIDE_KIND = 'grid-playground-guide';
export const STARTER_BROWSER_URL = 'https://start.duckduckgo.com/';
export const STARTER_WORLD_NAME = 'Grid Playground';

function component(id, type, properties) {
    return { id, type, version: 1, enabled: true, properties };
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
        entity('Try moving this cube', 'core:cube', { x: -4.4, y: 0.65, z: 3.1 }, { color: '#f1ae5b' }),
        entity('Try moving this sphere', 'core:sphere', { x: -3, y: 0.65, z: 3.5 }, { color: '#be96ff' }),
        entity('Together bench', 'core:cube', { x: 0, y: 0.4, z: -4.5 }, {
            color: '#317f98', scale: { x: 2.4, y: 0.8, z: 0.7 }
        }),
        entity('Return home', 'core:torus', { x: 6.5, y: 1.2, z: -4 }, {
            color: '#c4a2ff', scale: { x: 1.3, y: 1.3, z: 1.3 },
            components: [
                component(id('home-portal'), 'portal-spawn', {
                    targetMode: 'layer', targetOwner: owner, targetLayer: homeLayerId,
                    x: 0, y: 2, z: 5, activateOnInteract: true, prompt: 'Return to your home layer'
                }),
                component(id('home-sign'), 'text-sign', {
                    text: 'HOME', fontSize: 46,
                    width: 1.5, height: 0.45, offsetY: 1.7, billboard: false
                })
            ]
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
