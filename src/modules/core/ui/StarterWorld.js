// Reusable authored content: ordinary entities/components, no tutorial runtime.
// Keep stations independent so another starter experience can select a subset.
export const STARTER_WORLD_VERSION = 1;
export const STARTER_WORLD_NAME = 'Grid Playground';
export const STARTER_STATIONS = Object.freeze([
    { id: 'welcome', title: 'Make a place your own', text: 'Welcome to Grid\nTry the button in front of you.' },
    { id: 'move', title: 'Move & explore', text: 'Move with W A S D\nRight-drag to look around.' },
    { id: 'create', title: 'Make something', text: 'Select and drag these shapes.\nRight-click for more tools.' },
    { id: 'express', title: 'Be yourself', text: 'Your avatar, your expression\nTry Avatar & Emotes in Getting Started.' },
    { id: 'together', title: 'Build together', text: 'First set Space Map → Access.\nThen use Friends → Invite / Join.' }
].map(Object.freeze));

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
        animate: false, ...extra
    } });
    const sign = (station, x, z) => entity(station.title, 'core:group', { x, y: 2.2, z }, {
        components: [component(id(`sign-${station.id}`), 'text-sign', {
            text: station.text, fontSize: 54, width: 3.6, height: 1.2,
            color: '#e2e8f0', backgroundColor: '#14213d', backgroundOpacity: 0.92,
            offsetY: 0, billboard: true
        })]
    });
    const sculptureId = id('Sculpture');
    const animatorId = id('sculpture-motion');
    const action = {
        type: 'invoke-component-action', target: { kind: 'component', objectId: sculptureId, componentId: animatorId },
        actionName: 'toggle', args: {}
    };
    const records = [
        entity('Sculpture plinth', 'core:cylinder', { x: 0, y: 0.15, z: 0 }, {
            color: '#18263b', scale: { x: 2.2, y: 0.3, z: 2.2 }
        }),
        entity('Sculpture', 'core:torus', { x: 0, y: 1.35, z: 0 }, {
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
        entity('Control panel backing', 'core:cube', { x: 0, y: 1.2, z: 1.93 }, {
            color: '#14213d', scale: { x: 2.6, y: 1.15, z: 0.08 }
        }),
        entity('Lift / lower sculpture', 'core:group', { x: 0, y: 1.2, z: 2 }, {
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
        sign(STARTER_STATIONS[0], 0, -2.5),
        sign(STARTER_STATIONS[1], -4.5, -2),
        sign(STARTER_STATIONS[2], -4.5, 2.5),
        sign(STARTER_STATIONS[3], 4.5, 2.5),
        sign(STARTER_STATIONS[4], 4.5, -2),
        entity('Try moving this cube', 'core:cube', { x: -4.4, y: 0.65, z: 1.4 }, { color: '#f1ae5b' }),
        entity('Try moving this sphere', 'core:sphere', { x: -3.2, y: 0.65, z: 2.5 }, { color: '#be96ff' }),
        entity('Together bench', 'core:cube', { x: 4.5, y: 0.4, z: -0.8 }, {
            color: '#317f98', scale: { x: 2.4, y: 0.8, z: 0.7 }
        }),
        entity('Return home', 'core:torus', { x: 0, y: 1.2, z: -5 }, {
            color: '#c4a2ff', scale: { x: 1.3, y: 1.3, z: 1.3 },
            components: [
                component(id('home-portal'), 'portal-spawn', {
                    targetMode: 'layer', targetOwner: owner, targetLayer: homeLayerId,
                    x: 0, y: 2, z: 5, activateOnInteract: true, prompt: 'Return to your home layer'
                }),
                component(id('home-sign'), 'text-sign', {
                    text: 'Your home is still here\nDouble-click to return', fontSize: 46,
                    width: 3.2, height: 0.9, offsetY: 1.7, billboard: true
                })
            ]
        })
    ];
    return records;
}
