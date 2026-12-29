// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Import this file in Cyberdeck → Modules → File… and choose Open Building.
// Grid loads the reviewed file from a blob URL. All assets are procedural.
export const manifest = {
    id: 'ext.building',
    name: 'Building',
    icon: 'grid:cube',
    version: '1.0.0',
    description: 'Build, replace and paint structures and landscapes with 28 customizable pieces.',
    dependencies: ['core.ui', 'core.scene', 'core.entities', 'core.spaces', 'core.components', 'core.console']
};

const TYPE = 'ext.building:piece';
const LEGACY_TYPE = 'core:building';
const KIND = 'ext.building:library';
const LAUNCHER = 'ext.building:launcher';
const POINTER = 'ext.building:place';
const THREE = globalThis.window?.THREE;

// Geometry in this kit is non-indexed, with matching float attributes.
// Concatenate buffers locally so the file needs no Three.js add-on imports.
function mergeGeometries(parts) {
    if (parts.length === 1) return parts[0];
    const merged = new THREE.BufferGeometry();
    for (const [name, { itemSize }] of Object.entries(parts[0].attributes)) {
        const buffer = new Float32Array(parts.reduce((n, part) => n + part.attributes[name].array.length, 0));
        let offset = 0;
        for (const part of parts) {
            const { array } = part.attributes[name];
            buffer.set(array, offset);
            offset += array.length;
        }
        merged.setAttribute(name, new THREE.BufferAttribute(buffer, itemSize));
    }
    return merged;
}

function splitSerializedColor(color, fallback) {
    const hex = typeof color === 'string' && /^#[a-f0-9]{6}([a-f0-9]{2})?$/i.test(color) ? color : fallback;
    return { rgb: hex.slice(0, 7), alpha: hex.length === 9 ? parseInt(hex.slice(-2), 16) / 255 : 1 };
}

// Follow the rendered footprint, including the polygonal edge of circular floors.
function gridFloorContains(floor, x, z) {
    if (!floor || floor.floorEnabled === false || !Number.isFinite(x) || !Number.isFinite(z)) return false;
    if (floor.infinite) return true;
    const radius = floor.size / 2;
    if (!floor.circular) return Math.abs(x) <= radius && Math.abs(z) <= radius;
    const step = 2 * Math.PI / Math.max(48, Math.min(256, floor.tileCount * 2));
    const angle = ((Math.atan2(-z, x) % step) + step) % step;
    return Math.hypot(x, z) <= radius * Math.cos(step / 2) / Math.cos(angle - step / 2) + 1e-7;
}

export const CELL = 3;
export const HALF = CELL / 2;
export const TURN = Math.PI / 2;
const ROOF_DEPTH = 0.16;
const LINING_DEPTH = 0.14;
// Walk's 0.30 m radius reaches two treads ahead. Keep both within 0.45 m.
export const STEPS = 16;

export const DESIGNS = {
    stone: { label: 'Stone Age', finish: 'stone', trim: '#634434' },
    modern: { label: 'Modern', finish: 'plaster', trim: '#344556' },
    space: { label: 'Space Age', finish: 'metal', trim: '#202839' }
};
export const FINISHES = {
    plaster: { label: 'Plaster', color: '#eee7d7', roughness: 0.91 },
    stone: { label: 'Stone', color: '#b8a58c', roughness: 1 },
    wood: { label: 'Wood', color: '#c58650', roughness: 0.73 },
    metal: { label: 'Metal', color: '#a4b4c8', roughness: 0.36, metalness: 0.64 },
    carbon: { label: 'Carbon fibre', color: '#505566', roughness: 0.43, metalness: 0.35 }
};

// Height is the rise from the bottom anchor. Decks hang below their anchor
// so a second storey and the stair landing share a single finished level.
export const PIECES = {
    foundation: { label: 'Foundation', slot: 'base', height: 0.75 },
    floor: { label: 'Floor', slot: 'deck', height: 0, bottom: -0.14 },
    halfFloor: { label: 'Half floor', slot: 'deck', height: 0, bottom: -0.14, triangle: true },
    pillar: { label: 'Pillar', slot: 'post', height: CELL },
    pier: { label: 'Short pier', slot: 'post', height: 0.75 },
    block: { label: 'Block', slot: 'solid', height: CELL },
    stairs: { label: 'Solid stairs', slot: 'solid', height: CELL, flight: true },
    floating: { label: 'Floating stairs', slot: 'solid', height: CELL, flight: true, tread: 0.075 },
    folded: { label: 'Folded stairs', slot: 'solid', height: CELL, flight: true, width: HALF, depth: CELL, tread: CELL / STEPS + 0.055 },
    porch: { label: 'Porch steps', slot: 'solid', height: 0.75, flight: true },
    wall: { label: 'Wall', slot: 'edge', height: CELL },
    halfWall: { label: 'Half wall', slot: 'edge', height: CELL, triangle: true },
    upperWall: { label: 'Upper half', slot: 'edge', height: CELL, triangle: true },
    window: { label: 'Window', slot: 'edge', height: CELL },
    door: { label: 'Swing door', slot: 'edge', height: CELL },
    railing: { label: 'Railing', slot: 'edge', height: 1 },
    ceiling: { label: 'Ceiling', slot: 'deck', height: 0, bottom: -0.22 },
    slope: { label: 'Sloped ceiling', slot: 'lining', height: HALF },
    roof: { label: 'Pitched roof', slot: 'roof', height: HALF },
    flat: { label: 'Flat roof', slot: 'roof', height: ROOF_DEPTH },
    gable: { label: 'Half gable', slot: 'edge', height: HALF },
    infill: { label: 'Gable infill', slot: 'edge', height: HALF },
    grass: { label: 'Grass', slot: 'ground', height: 0.05, color: '#78a04b' },
    gravel: { label: 'Gravel', slot: 'ground', height: 0.05, color: '#afa498' },
    road: { label: 'Road', slot: 'ground', height: 0.05, color: '#464f59' },
    bush: { label: 'Bush', slot: 'plant', height: 1, color: '#69a545' },
    tree: { label: 'Tree', slot: 'plant', height: 4.5, color: '#488656' },
    pine: { label: 'Pine', slot: 'plant', height: 5, color: '#347763' }
};

export function kitOptions(data = {}) {
    const known = (table, value) => typeof value === 'string' && Object.hasOwn(table, value);
    const piece = known(PIECES, data?.piece) ? data.piece : 'wall';
    const design = known(DESIGNS, data?.design) ? data.design : 'modern';
    const finish = known(FINISHES, data?.finish) ? data.finish : DESIGNS[design].finish;
    const color = PIECES[piece].color || FINISHES[finish].color;
    return { piece, design, finish, color };
}

// Sizes, positions and hinge offsets are local to the same origin as the mesh.
export function steps(piece) {
    const { height, width = CELL, tread } = PIECES[piece];
    const count = piece === 'porch' ? 4 : STEPS;
    const depth = piece === 'porch' ? 0.42 : CELL / count;
    return Array.from({ length: count }, (_, i) => {
        // Keep the same walking surface on every flight. Open flights only
        // occupy the tread itself, both visually and in Walk Mode.
        const top = height * (i + 1) / count;
        const thickness = Math.min(tread ?? top, top);
        return [width, thickness, depth, 0, top - thickness / 2, -HALF + depth * (count - i - 0.5)];
    });
}

function collisionBoxes(piece) {
    const { slot, height } = PIECES[piece];
    if (PIECES[piece].flight) return steps(piece);
    // Grid's Walk colliders are boxes. Sample the diagonal at the midpoint
    // of each strip so complementary halves share a single boundary.
    if (PIECES[piece].triangle) {
        const width = CELL / STEPS;
        return Array.from({ length: STEPS }, (_, i) => {
            const x = -HALF + (i + 0.5) * width, span = HALF - x;
            if (piece === 'halfFloor') return [width, 0.14, span, x, -0.07, HALF - span / 2];
            if (piece === 'upperWall') return [width, CELL - span, 0.2, x, (CELL + span) / 2, 0];
            return [width, span, 0.2, x, span / 2, 0];
        });
    }
    if (piece === 'door') return [[CELL, CELL, 0.16, HALF, HALF, 0]];
    if (piece === 'gable' || piece === 'roof' || piece === 'slope' || slot === 'plant') return [];
    if (slot === 'post') return [[0.42, height, 0.42, 0, height / 2, 0]];
    if (slot === 'edge') return [[CELL, height, 0.2, 0, height / 2, 0]];
    if (slot === 'deck') return [[CELL, 0.14, CELL, 0, -0.07, 0]];
    return [[CELL, height, CELL, 0, height / 2, 0]];
}

export function buildingData(options, pose) {
    const kit = kitOptions(options);
    const { piece } = kit;
    const { position, rotation } = pose;
    const component = (type, properties) => ({ id: crypto.randomUUID?.() ?? 'piece-' + crypto.getRandomValues(new Uint32Array(4)).join('-'), type, version: 1, enabled: true, properties });
    const components = collisionBoxes(piece).map(([sizeX, sizeY, sizeZ, offsetX, offsetY, offsetZ]) =>
        component('collider-walkable', {
            shape: 'box', solid: true, walkable: true, showGizmo: false,
            sizeX, sizeY, sizeZ, offsetX, offsetY, offsetZ
        }));
    if (piece === 'door') {
        const swing = component('transform-animator', {
            transformMode: 'relative', rotationY: -90, duration: 0.55,
            easing: 'ease-in-out', syncPlayback: true, autoplay: false
        });
        components.push(swing, component('trigger', {
            event: 'interact', audience: 'everyone', activation: 'single-click',
            prompt: 'Open / close door',
            actions: [{
                type: 'invoke-component-action',
                target: { kind: 'component', objectId: 'self', componentId: swing.id },
                actionName: 'toggle', args: {}
            }]
        }));
    }
    return {
        building: { piece, finish: kit.finish, design: kit.design },
        name: PIECES[piece].label, color: options.color || kit.color,
        position: { x: position.x, y: position.y, z: position.z },
        rotation: { x: 0, y: rotation, z: 0 }, components
    };
}

// A single repeatable swatch per finish, shared by live objects and previews.
const swatches = new Map();
function acquireMap(kind) {
    if (!swatches.has(kind)) {
        const size = 128, pixels = new Uint8Array(size * size * 4);
        let seed = 718;
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                const noise = seed / 4294967296;
                let light = 1;
                switch (kind) {
                    case 'wood': {
                        const grain = y + 1.8 * Math.sin(x * Math.PI / 64 + y / 10);
                        light = y % 16 === 0 ? 0.3 : 0.82 + 0.1 * Math.sin(grain * 2) + 0.08 * noise;
                        break;
                    }
                    case 'carbon':
                        light = ((x >> 2) + (y >> 2)) % 4 < 2 ? 0.48 + (x % 4) * 0.12 : 0.76 + (y % 4) * 0.08;
                        break;
                    case 'metal': light = 0.89 + 0.06 * Math.sin(y * 79) + noise * 0.05; break;
                    case 'stone':
                        light = y % 24 < 2 || (x + 16 * (Math.floor(y / 24) % 2)) % 32 < 2
                            ? 0.46 : 0.73 + noise * 0.27;
                        break;
                    default: light = 0.55 + noise * 0.45;
                }
                const shade = Math.round(light * 255);
                pixels.set([shade, shade, shade, 255], (y * size + x) * 4);
            }
        }
        const map = new THREE.DataTexture(pixels, size, size);
        map.generateMipmaps = true;
        map.minFilter = THREE.LinearMipmapLinearFilter;
        map.magFilter = THREE.LinearFilter;
        map.needsUpdate = true;
        swatches.set(kind, { map, users: 0 });
    }
    const entry = swatches.get(kind);
    entry.users++;
    return entry.map;
}

export function disposeBuilding(root) {
    root?.removeFromParent();
    for (const mesh of root?.children || []) {
        if (!mesh.userData.buildingSurface) continue;
        mesh.geometry.dispose();
        const kind = mesh.material.userData.swatch;
        const entry = swatches.get(kind);
        if (entry && --entry.users === 0) {
            entry.map.dispose();
            swatches.delete(kind);
        }
        mesh.material.dispose();
    }
}

// Bake repeated detail into one draw per surface, including per-facet shading.
export function buildingMesh(options) {
    const { piece, design, finish, color } = kitOptions(options);
    const { slot, height } = PIECES[piece];
    const stone = design === 'stone', space = design === 'space';
    const natural = slot === 'ground' || slot === 'plant';
    const swatch = slot === 'ground' ? 'grain' : natural || finish === 'plaster' ? null : finish;
    const surfaces = {
        body: { color: options.color || color, roughness: natural ? 1 : FINISHES[finish].roughness,
            metalness: natural ? 0 : FINISHES[finish].metalness || 0 },
        trim: { color: natural ? '#694931' : DESIGNS[design].trim, roughness: 0.65 },
        accent: space && !natural ? { color: '#94f7ff', emissive: '#21b8ee' }
            : { color: natural ? '#ffe6a5' : stone ? '#e1bc76' : '#ca9045' },
        glass: { color: '#8acde6', transparent: true, opacity: 0.33, depthWrite: false, roughness: 0.14 }
    };
    const parts = new Map();
    function add(geometry, role, x, y, z, shade = 1) {
        const geo = geometry.index ? geometry.toNonIndexed() : geometry;
        geo.translate(x + (piece === 'door' ? 1.5 : 0), y, z);
        const values = new Float32Array(geo.attributes.position.count * 3).fill(shade);
        geo.setAttribute('color', new THREE.BufferAttribute(values, 3));
        if (!parts.has(role)) parts.set(role, []);
        parts.get(role).push(geo);
    }
    function box(w, h, d, x, y, z, role = 'body', angle = 0, shade = 1) {
        add(new THREE.BoxGeometry(w, h, d).rotateZ(angle), role, x, y, z, shade);
    }
    function crown(x, y, z, radius, shade) {
        add(new THREE.DodecahedronGeometry(radius).scale(1, 0.88, 1).rotateY(y), 'body', x, y, z, shade);
    }

    if (slot === 'ground') {
        box(3, height, 3, 0, height / 2, 0);
        if (piece === 'road') {
            for (const sign of [-1, 1]) {
                box(0.06, 0.006, 3, sign * 1.34, height, 0, 'accent');
                box(0.075, 0.007, 0.85, 0, height, sign * 0.75, 'accent');
            }
        } else {
            for (let i = 1; i <= 54; i++) {
                const x = Math.sin(i * 334) * 1.39, z = Math.cos(i * 25) * 1.39;
                const grass = piece === 'grass';
                const detail = grass ? new THREE.ConeGeometry(0.036, 0.16, 4)
                    : new THREE.OctahedronGeometry(0.065).scale(1.25, 0.5, 1);
                add(detail.rotateY(i), 'body', x, grass ? 0.09 : 0.05, z, 0.5 + (i % 6) * 0.16);
            }
        }
    } else if (slot === 'plant') {
        if (piece !== 'bush') add(new THREE.CylinderGeometry(0.12, 0.25, 2.8, 8), 'trim', 0, 1.4, 0);
        if (piece === 'pine') {
            for (let i = 0; i < 3; i++) {
                add(new THREE.ConeGeometry(1.35 - i * 0.23, 2, 9).rotateY(i),
                    'body', 0, 2 + i, 0, 0.68 + i * 0.2);
            }
        } else {
            const r = piece === 'bush' ? 0.55 : 1.18, y = piece === 'bush' ? 0.38 : 2.85;
            crown(-r * 0.56, y, 0, r, 0.72);
            crown(r * 0.64, y + 0.05, 0.19, r * 0.86, 0.93);
            crown(0.16, y + r * 0.6, -0.14, r * 0.86, 1.15);
        }
    } else if (slot === 'post') {
        if (stone) add(new THREE.CylinderGeometry(0.19, 0.24, height, 8), 'body', 0, height / 2, 0);
        else box(0.38, height, 0.38, 0, height / 2, 0);
        for (const y of [0.075, height - 0.075]) box(0.52, 0.15, 0.52, 0, y, 0, 'trim');
        if (space) box(0.08, height - 0.3, 0.41, 0, height / 2, 0, 'accent');
    } else if (PIECES[piece].flight) {
        for (const step of steps(piece)) {
            box(...step);
            const [width, h, depth, , y, z] = step;
            const top = y + h / 2;
            box(width, 0.042, 0.04, 0, top - 0.021, z + depth / 2 - 0.01, space ? 'accent' : 'trim');
            if (piece === 'folded') {
                box(width, 0.035, 0.035, 0, top - h + 0.0175, z - depth / 2 + 0.008, 'trim');
            }
        }
    } else if (PIECES[piece].triangle) {
        const floor = piece === 'halfFloor', upper = piece === 'upperWall';
        const shape = new THREE.Shape();
        shape.moveTo(-HALF, HALF);
        shape.lineTo(-HALF, -HALF);
        shape.lineTo(HALF, -HALF);
        shape.closePath();
        const slab = new THREE.ExtrudeGeometry(shape, { depth: floor ? 0.14 : 0.2, bevelEnabled: false });
        if (upper) slab.rotateZ(Math.PI);
        if (floor) slab.rotateX(-TURN);
        add(slab, 'body', 0, floor ? -0.14 : HALF, floor ? 0 : -0.1);
        // Keep the band entirely on this side of the cut, including the tips.
        const inset = 0.04 * Math.SQRT2 * (upper ? 1 : -1);
        const band = new THREE.BoxGeometry(CELL * Math.SQRT2 - 0.18, 0.08, floor ? 0.144 : 0.204)
            .rotateZ(-TURN / 2).translate(inset, inset, 0);
        if (floor) band.rotateX(-TURN);
        add(band, space ? 'accent' : 'trim', 0, floor ? -0.07 : HALF, 0);
    } else if (piece === 'slope' || piece === 'roof' || piece === 'gable') {
        // Shear a slab instead of rotating it: vertical cuts meet flush at
        // the ridge, and the matching triangular infill fits either end.
        const gable = piece === 'gable', roof = piece === 'roof';
        function pitch(width, thickness, x, bottom, role) {
            const geo = new THREE.BoxGeometry(width, thickness, gable ? 0.2 : CELL);
            const p = geo.attributes.position;
            for (let i = 0; i < p.count; i++) {
                const rise = (HALF + (gable ? p.getX(i) : -p.getZ(i))) * height / CELL;
                p.setY(i, bottom + (gable ? (p.getY(i) > 0 ? rise : 0) : rise + p.getY(i) + thickness / 2));
            }
            geo.computeVertexNormals();
            add(geo, role, x, 0, 0);
        }
        // Both roof profiles meet on the same upper and lower planes.
        pitch(CELL, roof ? ROOF_DEPTH : LINING_DEPTH, 0, roof || gable ? 0 : -LINING_DEPTH, 'body');
        if (roof) for (let i = -3; i <= 3; i++) pitch(0.055, 0.035, i * 0.47, ROOF_DEPTH, 'trim');
    } else if (piece === 'infill') {
        box(CELL, height, 0.2, 0, height / 2, 0);
    } else if (slot === 'edge') {
        if (piece === 'window') {
            box(3, 0.8, 0.2, 0, 0.4, 0);
            box(3, 0.4, 0.2, 0, 2.8, 0);
            for (const side of [-1, 1]) box(0.34, 1.8, 0.2, side * 1.33, 1.7, 0);
            box(2.32, 1.8, 0.035, 0, 1.7, 0, 'glass');
            for (const y of [0.8, 2.6]) box(2.45, 0.09, 0.28, 0, y, 0, 'trim');
            for (const x of [-1.16, 0, 1.16]) box(0.067, 1.8, 0.23, x, 1.7, 0, 'trim');
            if (stone) box(2.32, 0.065, 0.12, 0, 1.7, 0, 'trim');
        } else if (piece === 'railing') {
            for (let i = -4; i <= 4; i++) box(0.08, 1, 0.08, i * 0.36, 0.5, 0);
        } else {
            box(3, 3, piece === 'door' ? 0.16 : 0.2, 0, 1.5, 0);
            if (stone) {
                box(3.8, 0.12, 0.217, 0, 1.5, 0, 'trim', Math.PI / 4);
            } else {
                for (const x of [-0.97, 0.97]) box(0.032, 2.76, 0.21, x, 1.5, 0, 'trim');
            }
            if (piece === 'door') {
                box(0.22, 0.62, 0.24, 1.14, 1.22, 0, 'trim');
                box(0.09, 0.44, 0.4, 1.14, 1.22, 0, 'accent');
                for (const y of [0.46, 2.54]) box(0.46, 0.15, 0.26, -1.26, y, 0, 'trim');
            }
        }
        for (const x of [-1.43, 1.43]) box(0.13, height, 0.23, x, height / 2, 0, 'trim');
        for (const y of [0.06, height - 0.06]) box(3, 0.12, 0.24, 0, y, 0, 'trim');
        if (space) box(2.72, 0.039, 0.25, 0, height - 0.06, 0, 'accent');
    } else {
        const depth = slot === 'deck' ? LINING_DEPTH : height;
        const y = slot === 'deck' ? -depth / 2 : depth / 2;
        box(3, depth, 3, 0, y, 0);
        box(3.01, 0.055, 3.01, 0, y, 0, space ? 'accent' : 'trim');
        if (piece === 'ceiling') {
            for (const x of [-1.25, 0, 1.25]) box(0.11, 0.08, 3, x, -0.18, 0, 'trim');
        }
    }

    const root = new THREE.Group();
    for (const [role, geometries] of parts) {
        const material = new THREE.MeshStandardMaterial({ ...surfaces[role], vertexColors: true });
        if (role === 'body' && swatch) {
            material.map = acquireMap(swatch);
            material.userData.swatch = swatch;
        }
        const mesh = new THREE.Mesh(mergeGeometries(geometries), material);
        mesh.userData.buildingSurface = true;
        mesh.name = role;
        mesh.castShadow = role !== 'glass';
        mesh.receiveShadow = true;
        root.add(mesh);
    }
    return root;
}

export function createBuildingEntity(Entity) {
    return class BuildingEntity extends Entity {
        async onCreate() {
            this.mesh = buildingMesh(kitOptions(this.data.building));
            this.mesh.position.copy(this.position);
            this.mesh.rotation.copy(this.rotation);
            this.mesh.scale.copy(this.scale);
            // A second placement can raycast these children before Grid's
            // first render of the newly placed piece.
            this.mesh.updateMatrixWorld();
        }

        applyStoredAppearance({ opacityMultiplier = 1 } = {}) {
            if (!this.mesh) return false;
            const fallback = kitOptions(this.data.building).color;
            const color = this.data.color;
            const { rgb, alpha } = splitSerializedColor(Number.isInteger(color)
                ? '#' + (color >>> 0).toString(16).padStart(6, '0').slice(-6) : color, fallback);
            const opacity = THREE.MathUtils.clamp((this.data.opacity ?? alpha) * opacityMultiplier, 0, 1);
            for (const mesh of this.mesh.children) {
                if (!mesh.userData.buildingSurface) continue;
                const m = mesh.material;
                if (mesh.name === 'body') m.color.set(rgb);
                m.opacity = mesh.name === 'glass' ? 0.33 * opacity : opacity;
                if (m.transparent !== (m.opacity < 1)) {
                    m.transparent = m.opacity < 1;
                    m.needsUpdate = true;
                }
                mesh.castShadow = mesh.name !== 'glass' && opacity >= 0.15;
            }
            return true;
        }

        onDestroy() {
            disposeBuilding(this.mesh);
            super.onDestroy();
        }
    };
}

const up = { x: 0, y: 1, z: 0 };
const sign = n => n < 0 ? -1 : 1;
const along = (angle, distance) => new THREE.Vector3(distance, 0, 0).applyAxisAngle(up, angle);
const grid = n => Math.round(n / CELL) * CELL;
const corner = n => grid(n - HALF) + HALF;
const close = (a, b) => Math.abs(a - b) < 0.001;

export function buildingAnchor(entity) {
    const cube = entity?.type === 'core:cube';
    if ((!cube && entity?.type !== TYPE && entity?.type !== LEGACY_TYPE)
        || !entity.mesh?.visible || entity.isUnavailableType) return null;
    // Grid's animator preserves the authored pose under this shared symbol.
    // An open door must still occupy the original closed edge.
    const { position, rotation, scale } = entity[Symbol.for('grid.entity.persistenceTransformOverride')]?.transform || entity;
    if (!close(rotation.x, 0) || !close(rotation.z, 0) || !Number.isFinite(rotation.y)) return null;
    const center = new THREE.Vector3().copy(position);
    if (cube) {
        // Grid cubes have a central pivot, unlike the kit's bottom anchors.
        if (![scale.x, scale.y, scale.z].every(v => Number.isFinite(v) && v > 0)) return null;
        center.y -= scale.y / 2;
        return { piece: 'cube', slot: 'solid', center, angle: rotation.y,
            width: scale.x, depth: scale.z, height: scale.y };
    }
    if (![scale.x, scale.y, scale.z].every(v => close(v, 1))) return null;
    const { piece } = kitOptions(entity.data.building);
    if (piece === 'door') center.add(along(rotation.y, HALF));
    return { ...PIECES[piece], piece, center, angle: rotation.y };
}

// Face nearest the cursor, in world axes. Positive angles turn +Z toward +X.
function side(delta) {
    return Math.abs(delta.x) > Math.abs(delta.z)
        ? sign(delta.x) * TURN : delta.z < 0 ? Math.PI : 0;
}

function face(angle, distance) {
    return new THREE.Vector3(0, 0, distance).applyAxisAngle(up, angle);
}

const ALIGNMENTS = {
    pointer: 'Follow pointer', top: 'Match top', bottom: 'Match bottom',
    above: 'Stack above', below: 'Attach below'
};
const ROOF_ALIGNMENTS = {
    pointer: 'Follow pointer', uphill: 'Extend uphill', downhill: 'Extend downhill', ridge: 'Meet at ridge'
};

const GABLE_ALIGNMENTS = {
    pointer: 'Follow pointer', left: 'Left from eave', right: 'Right from eave'
};

const pitched = piece => piece === 'roof' || piece === 'slope';
const levelTile = piece => piece === 'flat' || piece === 'ceiling';
const endPanel = piece => piece === 'gable' || piece === 'infill';
const roofing = piece => pitched(piece) || levelTile(piece) || endPanel(piece);
const alignmentChoices = piece => pitched(piece) ? ROOF_ALIGNMENTS : piece === 'gable' ? GABLE_ALIGNMENTS : ALIGNMENTS;
const signAt = n => n < -1e-6 ? -1 : 1;

// All roofing anchors use the plane between the roof skin and the ceiling.
// A pitch runs uphill along local -Z. A gable rises along local +X.
// Describe the actual join for the preview, independent of the camera and trim.
function roofGuide(label, center, angle, rise = 0, outline = false) {
    const run = Math.hypot(CELL, rise);
    return {
        label, center, plane: center.y, angle, pitch: Math.atan2(rise, CELL),
        size: { x: outline || !rise ? CELL : 0, z: outline || rise ? run : 0 }
    };
}

function verticalGuide(label, center) {
    return { label, center, plane: center.y, angle: 0, pitch: TURN, size: { x: 0, z: PIECES.gable.height } };
}

// A rectangular panel is one pitch rise tall. Its top fits under a level
// edge, or under the base of a half gable on a longer run of roofing.
function infillFit(target, delta, at) {
    const { angle, piece } = target;
    const height = PIECES.infill.height;
    if (piece === 'gable' && delta.x > 0) {
        return poseAt('infill', at(CELL, 0, 0), angle,
            verticalGuide('Extend from gable', at(HALF, height / 2, 0)));
    }
    const edge = piece === 'gable' ? 0 : side(delta);
    const direction = angle + edge;
    const seam = piece === 'gable' ? target.center.clone() : target.center.clone().add(face(direction, HALF));
    if (pitched(piece) && edge === Math.PI) seam.y += target.height;
    const center = seam.clone();
    center.y -= height;
    return poseAt('infill', center, direction, roofGuide('Fill below edge', seam, direction));
}

function roofFit(piece, target, point, align, turns) {
    const { piece: base, angle, height } = target;
    const delta = point.clone().sub(target.center).applyAxisAngle(up, -angle);
    const at = (x, y, z) => new THREE.Vector3(x, y, z).applyAxisAngle(up, angle).add(target.center);
    const auto = align === 'pointer';
    const skin = PIECES[piece].slot === 'roof' && target.slot === 'roof' ? ROOF_DEPTH : 0;
    const end = align === 'left' ? -1 : align === 'right' ? 1 : signAt(delta.x);
    const radius = Math.max(Math.abs(delta.x), Math.abs(delta.z));

    if (base === 'infill') {
        if (endPanel(piece)) {
            // The middle offers the top and bottom. The ends continue the
            // row or put the tall end of the next triangle against the panel.
            if (Math.abs(delta.x) > HALF / 2) {
                return poseAt(piece, at(end * CELL, 0, 0), angle + (piece === 'gable' && end > 0 ? Math.PI : 0),
                    verticalGuide('Extend panel', at(end * HALF, height / 2, 0)));
            }
            const above = piece === 'gable' || delta.y >= height / 2;
            return poseAt(piece, at(0, above ? height : -height, 0),
                angle + (piece === 'gable' && end < 0 ? Math.PI : 0),
                roofGuide(above ? 'Fit panel top' : 'Fit panel base', at(0, above ? height : 0, 0), angle));
        }
        const front = signAt(delta.z);
        const down = pitched(piece) && align !== 'uphill';
        return poseAt(piece, at(0, down ? 0 : height, front * HALF),
            angle + ((front > 0) === down ? 0 : Math.PI),
            roofGuide('Fit panel top', at(0, height, 0), angle));
    }
    if (piece === 'infill') return infillFit(target, delta, at);

    if (pitched(base)) {
        if (piece === 'gable') {
            // Both triangles point uphill, including the one on the far side.
            const center = at(end * HALF, 0, 0);
            const label = end < 0 ? 'Fit left gable' : 'Fit right gable';
            return poseAt(piece, center, angle + TURN,
                roofGuide(label, at(end * HALF, height / 2, 0), angle, height));
        }
        if (pitched(piece) && piece !== base && auto && radius < HALF * 0.65) {
            const label = piece === 'slope' ? 'Line underside' : 'Cover sloped ceiling';
            return poseAt(piece, target.center.clone(), angle,
                roofGuide(label, at(0, height / 2, 0), angle, height, true));
        }
        // Only the two level cuts can accept a flat tile. Picking near a
        // corner must never send one to the middle of a sloping side.
        if (levelTile(piece)) {
            if (piece === 'ceiling' && auto && radius < HALF / 3) {
                return poseAt(piece, target.center.clone(), angle,
                    roofGuide('Ceiling at eaves', target.center, angle, 0, true));
            }
            const high = auto ? delta.z < -1e-6 : align === 'top' || align === 'above';
            const y = high ? height : 0, z = high ? -HALF : HALF;
            return poseAt(piece, at(0, y, 2 * z), angle,
                roofGuide(high ? 'Join high edge' : 'Join low edge', at(0, y + skin, z), angle));
        }
        if (auto && Math.abs(delta.x) > Math.abs(delta.z) + 1e-6) {
            return poseAt(piece, at(end * CELL, 0, 0), angle,
                roofGuide('Extend sideways', at(end * HALF, height / 2 + skin, 0), angle, height));
        }
        const high = auto ? delta.z <= 1e-6 : align !== 'downhill';
        const z = high ? -HALF : HALF;
        // A half turn is a valid reversed cut. Other headings would leave
        // an open wedge, so inherit the target's pitch direction.
        const reversed = align === 'ridge' || (auto && turns !== 0 && close(Math.cos(turns * TURN - angle), -1));
        const label = reversed ? (high ? 'Meet at ridge' : 'Meet at valley')
            : high ? ROOF_ALIGNMENTS.uphill : ROOF_ALIGNMENTS.downhill;
        return poseAt(piece, at(0, reversed ? 0 : high ? height : -height, 2 * z),
            angle + (reversed ? Math.PI : 0),
            roofGuide(label, at(0, (high ? height : 0) + skin, z), angle));
    }

    if (base === 'gable') {
        // The face under the pointer determines which side the tile covers.
        const z = signAt(delta.z) * HALF;
        const heading = angle - TURN;
        if (pitched(piece)) {
            return poseAt(piece, at(0, 0, z), heading,
                roofGuide('Fit gable slope', at(0, height / 2, 0), heading, height));
        }
        if (piece === 'gable') {
            const high = end > 0;
            const join = at(end * HALF, high ? height / 2 : 0, 0);
            const guide = high ? verticalGuide('Complete gable', join) : roofGuide('Join at valley', join, heading);
            if (!high) guide.size.x = 0.2;
            return poseAt(piece, at(end * CELL, 0, 0), angle + Math.PI, guide);
        }
        if (piece === 'ceiling' && auto) {
            return poseAt(piece, at(0, 0, z), heading,
                roofGuide('Ceiling at gable base', target.center, angle));
        }
        const high = auto ? end > 0 : align === 'top' || align === 'above';
        const x = high ? HALF : -HALF, y = high ? height : 0;
        return poseAt(piece, at(2 * x, y, z), heading,
            roofGuide(high ? 'Join high end' : 'Join low end', at(x, y, z), heading));
    }

    // Level tiles have four equal edges. Keep explicit box alignment available.
    if (levelTile(piece) && !auto) return null;
    const edge = angle + side(delta);
    const seam = target.center.clone().add(face(edge, HALF));
    const adjacent = target.center.clone().add(face(edge, CELL));
    if (piece === 'gable') {
        const toward = point.clone().sub(seam).dot(along(edge, 1));
        const reversed = auto ? (signAt(toward) < 0) !== (turns === 2) : end < 0;
        seam.y += height;
        return poseAt(piece, seam, edge + (reversed ? Math.PI : 0),
            roofGuide('Gable along edge', seam, edge));
    }
    if (pitched(piece)) {
        if (base === 'ceiling' && piece === 'roof' && auto && radius < HALF / 3) {
            return poseAt(piece, target.center.clone(), angle + turns * TURN,
                roofGuide('Roof over ceiling', target.center, angle, 0, true));
        }
        const down = auto ? radius > HALF * 0.7 : align !== 'uphill';
        if (down) adjacent.y -= PIECES[piece].height;
        seam.y += skin;
        return poseAt(piece, adjacent, edge + (down ? 0 : Math.PI),
            roofGuide(down ? 'Slope down from edge' : 'Slope up from edge', seam, edge));
    }
    if (base !== piece && radius < HALF * 0.65) {
        const label = piece === 'flat' ? 'Cover ceiling' : 'Line underside';
        return poseAt(piece, target.center.clone(), angle, roofGuide(label, target.center, angle, 0, true));
    }
    seam.y += skin;
    return poseAt(piece, adjacent, angle, roofGuide('Extend level', seam, edge));
}

function isBox(piece) {
    if (piece === 'cube' || piece === 'flat') return true;
    return !endPanel(piece) && ['base', 'solid', 'ground', 'deck', 'post', 'edge'].includes(PIECES[piece]?.slot);
}

function footprint(piece, angle) {
    const width = piece.width ?? (piece.slot === 'post' ? 0.52 : CELL);
    const depth = piece.depth ?? (piece.slot === 'edge' ? 0.2 : width);
    const c = Math.abs(Math.cos(angle)), s = Math.abs(Math.sin(angle));
    return { x: width * c + depth * s, z: width * s + depth * c };
}

// Side hits align like edges. Horizontal faces stack, with an outer band
// for continuing a row when viewed from above. Forced modes also work when
// the desired face is hidden behind another piece.
function boxFit(piece, target, delta, normal, align, angle) {
    const item = PIECES[piece];
    if (!isBox(piece) || !isBox(target.piece)) return null;
    const auto = align === 'pointer';
    const size = footprint(target, target.angle);
    const x = delta.x / size.x, z = delta.z / size.z;
    const bottom = target.center.y + (target.bottom ?? 0);
    const top = target.center.y + target.height;
    const midpoint = (top + bottom) / 2;
    const height = delta.y + target.center.y;
    const sideHit = normal ? Math.abs(normal.y) < 0.5 : height > bottom + 0.001 && height < top - 0.001;
    let edge = sideHit && normal && target.piece === 'cube' ? side(normal) : side({ x, z });
    if (auto) {
        // A roof or ceiling rests on the wall centreline. Using box sides
        // would displace it by half the wall thickness.
        if (levelTile(piece) && target.slot === 'edge') return null;
        // Floor surfaces meet the walking surface at either end of a flight.
        // Porch steps are shorter and have their own foundation joint.
        if (isFloor(piece) && target.flight && target.piece !== 'porch') {
            const low = delta.dot(face(target.angle, 1)) > 0;
            const center = target.center.clone().add(face(target.angle, low ? CELL : -CELL));
            center.y = low ? bottom : top;
            return { center, angle, guide: { align: low ? 'bottom' : 'top', plane: center.y, size, center: target.center } };
        }
        // Preserve purpose-built joints such as a landing, a pillar on a
        // corner, a ceiling over a floor, and a run of level terrain.
        if (item.slot === 'ground' || target.slot === 'ground' || target.slot === 'post'
            || (['edge', 'post'].includes(item.slot) && (!sideHit || target.slot === 'edge'))
            || (item.slot === 'deck' && target.flight)
            || (piece === 'porch' && ['base', 'edge'].includes(target.slot))
            || (['ceiling', 'flat'].includes(piece) && ['deck', 'base'].includes(target.slot))) return null;
        const nearRim = Math.max(Math.abs(x), Math.abs(z)) > 0.39;
        if (target.slot === 'edge') {
            if (!sideHit) return null;
            const front = face(target.angle, 1);
            edge = target.angle + (delta.dot(front) < 0 ? Math.PI : 0);
        }
        if (sideHit || nearRim) {
            align = height >= midpoint ? 'top' : 'bottom';
        } else if (normal?.y < -0.5 || (!normal && close(height, bottom))) {
            align = 'below';
        } else if (item.slot === target.slot && ['deck', 'roof'].includes(item.slot)) {
            return null;
        } else {
            align = 'above';
        }
    }
    const center = target.center.clone();
    if (item.slot === 'edge') angle += target.slot === 'edge' ? target.angle : edge;
    const upper = align === 'top' || align === 'above';
    const plane = upper ? top : bottom;
    center.y = plane - (align === 'top' || align === 'below' ? item.height : item.bottom ?? 0);
    if (align === 'top' || align === 'bottom') {
        // A flight's high end meets the upper landing. Its low end meets
        // a lower landing. User rotation is relative to that heading.
        if (item.flight) angle += edge + (upper ? 0 : Math.PI);
        if (item.slot === 'edge' && target.slot === 'edge') {
            edge = target.angle + sign(delta.dot(along(target.angle, 1))) * TURN;
        }
        const self = footprint(item, angle);
        const axis = Math.round(edge / TURN) % 2 ? 'x' : 'z';
        center.add(face(edge, (size[axis] + self[axis]) / 2));
    }
    return { center, angle, guide: { align, plane, size, center: target.center } };
}

const isFloor = piece => piece === 'floor' || piece === 'halfFloor';
const isWallPair = (a, b) => (a === 'halfWall' && b === 'upperWall') || (b === 'halfWall' && a === 'upperWall');

function poseAt(piece, center, angle, guide) {
    const rotation = THREE.MathUtils.euclideanModulo(angle, Math.PI * 2);
    const position = center.clone();
    if (piece === 'door') position.sub(along(rotation, HALF));
    return { piece, center, position, rotation, slot: PIECES[piece].slot, guide };
}

export function planBuilding(options, point, target = null, normal = null) {
    const { piece, turns = 0, snap = true, align = 'pointer' } = options;
    if (!snap) {
        const center = point.clone();
        center.y -= PIECES[piece].bottom ?? 0;
        return poseAt(piece, center, turns * TURN);
    }
    if (roofing(piece) && roofing(target?.piece)) {
        const fit = roofFit(piece, target, point, align, turns);
        if (fit) return fit;
    }
    // Evaluate all joints in the target's grid, then rotate back about its
    // centre. Keep the original world axes for cardinal placements.
    if (target && !close(Math.sin(target.angle * 2), 0)) {
        const local = v => v.clone().applyAxisAngle(up, -target.angle);
        const offset = local(point.clone().sub(target.center));
        const pose = planBuilding(options, offset.add(target.center), { ...target, angle: 0 }, normal && local(normal));
        const center = pose.center.sub(target.center).applyAxisAngle(up, target.angle).add(target.center);
        if (pose.guide) pose.guide.angle = target.angle;
        return poseAt(piece, center, pose.rotation + target.angle, pose.guide);
    }
    if (target && align === 'pointer' && !turns) {
        if (piece === 'halfFloor' && target.piece === piece) {
            return poseAt(piece, target.center.clone(), target.angle + Math.PI);
        }
        if (isWallPair(piece, target.piece)) return poseAt(piece, target.center.clone(), target.angle);
    }
    const { slot } = PIECES[piece];
    const overhead = roofing(piece);
    const center = point.clone();
    let angle = turns * TURN;
    let guide;
    if (!target) {
        center.x = grid(point.x);
        center.z = grid(point.z);
        if (slot === 'post') {
            center.x = corner(point.x);
            center.z = corner(point.z);
        } else if (slot === 'edge') {
            const edge = side(point.clone().sub(center));
            angle += edge;
            center.add(face(edge, HALF));
        }
        if (overhead) center.y += CELL;
        if (isFloor(piece)) center.y += 0.14;
    } else {
        const delta = point.clone().sub(target.center);
        const top = target.center.y + target.height;
        center.copy(target.center);
        center.y = top;
        const fit = boxFit(piece, target, delta, normal, align, angle);
        if (fit) {
            center.copy(fit.center);
            angle = fit.angle;
            guide = fit.guide;
        } else if (piece === 'porch' && target.slot === 'base') {
            const edge = side(delta);
            angle += edge;
            center.add(face(edge, CELL));
            center.y = target.center.y;
        } else if (piece === 'porch' && target.slot === 'edge') {
            const outward = sign(delta.dot(face(target.angle, 1)));
            center.add(face(target.angle, outward * HALF));
            center.y = target.center.y - PIECES.porch.height;
            angle += target.angle + (outward < 0 ? Math.PI : 0);
        } else if (isFloor(piece) && target.flight) {
            center.add(face(target.angle, -CELL));
        } else if (target.slot === 'edge') {
            const end = sign(delta.dot(along(target.angle, 1)));
            if (endPanel(piece)) {
                // The high tip sits over the end of the wall being pointed at.
                angle += target.angle + (piece === 'gable' && end < 0 ? Math.PI : 0);
                guide = roofGuide('Fit wall top', center, target.angle);
            } else if (slot === 'edge') {
                angle = target.angle + turns * TURN;
                // Aim at the top course for stacking. At either end the new
                // panel rotates about the shared corner, including returns.
                const extend = delta.y < target.height - 0.32;
                if (extend) center.y = target.center.y;
                if (extend || turns % 2) {
                    center.add(along(target.angle, end * HALF))
                        .add(along(turns % 2 ? angle : target.angle, end * HALF));
                }
            } else if (slot === 'post') {
                center.y = target.center.y;
                center.add(along(target.angle, end * HALF));
            } else {
                const normal = face(target.angle, 1);
                const outward = sign(delta.dot(normal));
                if (overhead) {
                    guide = roofGuide('Fit wall top', center.clone(), target.angle);
                    angle += target.angle + (outward > 0 ? Math.PI : 0);
                }
                center.addScaledVector(normal, outward * HALF);
                if (slot !== 'deck' && !overhead) center.y = target.center.y;
            }
        } else if (target.slot === 'post') {
            if (slot === 'edge') {
                center.y = overhead ? top : target.center.y;
                center.add(along(angle, HALF));
            } else if (slot !== 'post') {
                center.x += sign(delta.x) * HALF;
                center.z += sign(delta.z) * HALF;
            }
        } else if (slot === 'edge') {
            const size = footprint(target, target.angle);
            const edge = side({ x: delta.x / size.x, z: delta.z / size.z });
            angle += edge;
            const span = Math.round(edge / TURN) % 2 ? size.x : size.z;
            center.add(face(edge, span / 2));
            if (overhead && target.slot !== 'solid') center.y += CELL;
        } else if (slot === 'post') {
            const size = footprint(target, target.angle);
            center.x += sign(delta.x) * size.x / 2;
            center.z += sign(delta.z) * size.z / 2;
        } else if (piece === 'ceiling' && isFloor(target.piece)) {
            center.y = top + CELL;
        } else if (slot === target.slot && !['solid', 'plant'].includes(slot)) {
            center.add(face(side(delta), CELL));
            center.y = target.center.y;
        } else if (slot === 'ground') {
            center.add(face(side(delta), CELL));
            center.y = target.center.y;
        } else if (target.slot === 'lining' || target.slot === 'roof') {
            center.y = target.center.y;
            angle += target.angle;
        } else if (overhead && target.slot !== 'solid') center.y += CELL;
        else if (isFloor(piece) && ['ground', 'base'].includes(target.slot)) center.y += 0.14;
    }
    return poseAt(piece, center, angle, guide);
}

export function slotTaken(pose, anchors) {
    return anchors.some(a => {
        if (a.slot !== pose.slot || a.center.distanceToSquared(pose.center) >= 1e-6) return false;
        const delta = a.angle - pose.rotation;
        if (a.piece === 'halfFloor' && pose.piece === a.piece && close(Math.cos(delta), -1)) return false;
        if (isWallPair(a.piece, pose.piece) && close(Math.cos(delta), 1)) return false;
        return a.slot !== 'edge' || close(Math.sin(delta), 0);
    });
}

const swapGroups = [
    ['wall', 'window', 'door'], ['grass', 'gravel', 'road'],
    ['stairs', 'floating', 'folded'], ['tree', 'pine', 'bush']
];

export function replacementPose(piece, target) {
    if (!target || (target.piece !== piece
        && !swapGroups.some(group => group.includes(piece) && group.includes(target.piece)))) return null;
    return poseAt(piece, target.center.clone(), target.angle);
}

export function replacementRecord(entity, options, pose) {
    const previous = entity.data, oldPiece = previous.building.piece;
    const data = buildingData(options, pose);
    if (previous.name && previous.name !== PIECES[oldPiece].label) data.name = previous.name;
    // Retain user components and references to the original collider IDs.
    // A door also owns a linked swing and trigger, which leave with the door.
    const old = previous.components || [];
    if (oldPiece === options.piece) data.components = old;
    else {
        const count = collisionBoxes(oldPiece).length;
        const generated = old.slice(0, count);
        if (generated.length !== count || generated.some(c => c.type !== 'collider-walkable')) {
            throw new Error('This piece has custom collision settings. Replace an unmodified piece instead.');
        }
        generated.forEach((c, i) => { data.components[i].id = c.id; });
        let next = count;
        if (oldPiece === 'door') {
            if (old[count]?.type !== 'transform-animator' || old[count + 1]?.type !== 'trigger'
                || old[count + 1].properties?.actions?.[0]?.target?.componentId !== old[count].id) {
                throw new Error('This door has custom controls. Close or edit it in Properties.');
            }
            next += 2;
        }
        data.components.push(...old.slice(next));
    }
    return { type: entity.type, data: { ...previous, ...data, id: entity.id } };
}

const shelves = {
    Structure: ['foundation', 'floor', 'halfFloor', 'block', 'wall', 'halfWall', 'upperWall',
        'window', 'door', 'pillar', 'pier', 'railing'],
    Stairs: ['stairs', 'floating', 'folded', 'porch'],
    Roofing: ['ceiling', 'slope', 'roof', 'flat', 'gable', 'infill'],
    Outdoors: ['grass', 'gravel', 'road', 'bush', 'tree', 'pine']
};

// Paint the actual geometry from a fixed angle without allocating additional
// WebGL contexts for the thumbnails. Back-to-front triangles suffice at icon size.
function thumbnail(options) {
    const canvas = document.createElement('canvas');
    canvas.width = 192;
    canvas.height = 110;
    const context = canvas.getContext('2d');
    if (!context) return canvas;
    const root = buildingMesh(options);
    const view = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0.47, -0.58, 0));
    const bounds = new THREE.Box3();
    const triangles = [];
    for (const mesh of root.children) {
        const { position, normal, color } = mesh.geometry.attributes;
        for (let i = 0; i < position.count; i += 3) {
            const n = new THREE.Vector3().fromBufferAttribute(normal, i).transformDirection(view);
            if (n.z <= 0) continue;
            const points = [i, i + 1, i + 2].map(index => {
                const p = new THREE.Vector3().fromBufferAttribute(position, index).applyMatrix4(view);
                bounds.expandByPoint(p);
                return p;
            });
            const light = (0.68 + n.y * 0.46 - n.x * 0.38) * color.getX(i);
            triangles.push({ points, depth: points.reduce((sum, p) => sum + p.z, 0),
                fill: mesh.material.color.clone().multiplyScalar(light).getStyle() });
        }
    }
    disposeBuilding(root);
    const size = bounds.getSize(new THREE.Vector3());
    const mid = bounds.getCenter(new THREE.Vector3());
    const scale = Math.min(169 / size.x, 100 / size.y);
    context.translate(96, 55);
    context.scale(scale, -scale);
    context.translate(-mid.x, -mid.y);
    context.lineWidth = 0.95 / scale;
    for (const { points, fill } of triangles.sort((a, b) => a.depth - b.depth)) {
        context.beginPath();
        for (const p of points) context.lineTo(p.x, p.y);
        context.closePath();
        context.fillStyle = context.strokeStyle = fill;
        context.fill();
        context.stroke();
    }
    return canvas;
}

const css = `
.grid-builder {display:flex;flex-direction:column;height:100%;min-height:325px;background:#151922;color:#e7edf7;font:12px system-ui;color-scheme:dark}
.grid-builder * {box-sizing:border-box}
.grid-builder button,.grid-builder select,.grid-builder input {font:inherit;color:inherit;border:1px solid #394253;background:#222937;border-radius:6px;padding:6px;min-width:0}
.grid-builder button,.grid-builder select,.grid-builder input[type=color] {cursor:pointer}
.grid-builder button:hover {border-color:#95a4bd;background:#303b4d}
.grid-builder button[aria-pressed=true] {color:#d1fff3;border-color:#63e2c4;background:#1d3b3b}
.grid-builder button:disabled {opacity:.5;cursor:default}
.grid-builder label {display:flex;align-items:center;gap:4px}
.grid-builder input[type=checkbox] {accent-color:#63e2c4}
.grid-builder .settings,.grid-builder footer {padding:12px;display:grid;gap:9px}
.grid-builder .finishes {display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) 42px auto;gap:6px}
.grid-builder .finishes button {align-self:end;height:32px;font-size:11px}
.grid-builder .finishes label {display:grid;grid-template-rows:auto 32px;font-size:11px;color:#bfcadd}
.grid-builder .finishes input {width:100%;height:100%;padding:2px}
.grid-builder nav,.grid-builder .row {display:flex;gap:6px;align-items:center}
.grid-builder nav button,.grid-builder .row button {flex:1}
.grid-builder nav button {padding:6px 2px}
.grid-builder .align select {flex:1}
.grid-builder .palette {padding:4px 12px;flex:1;overflow:auto}
.grid-builder .palette div {display:grid;grid-template-columns:repeat(5,1fr);gap:8px}
.grid-builder .palette button {height:40px}
.grid-builder .palette button[aria-pressed=true] {outline:2px solid white;outline-offset:1px}
.grid-builder .finishes.painting {grid-template-columns:1fr auto}
.grid-builder .pieces {display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));align-content:start;gap:6px;padding:0 12px 12px;overflow:auto;min-height:80px;flex:1}
.grid-builder .pieces button {display:grid;justify-items:center;gap:3px;font-size:11px;padding:5px 2px 7px}
.grid-builder canvas {height:54px;width:100%;object-fit:contain}
.grid-builder footer {border-top:1px solid #343d4e;background:#1b202c}
.grid-builder .status {color:#93f0d7;font-weight:600}
.grid-builder .hint {color:#a8b7cb;line-height:1.4;font-size:11px}
.grid-builder input[type=number] {width:60px}
.grid-builder [hidden],.grid-builder .finishes label[hidden] {display:none}
`;

export function buildingPanel(tool) {
    const content = document.createElement('div');
    content.className = 'grid-builder';
    content.innerHTML = `<style>${css}</style>
        <div class="settings">
            <div class="row modes" role="group" aria-label="Building tool">
                <button data-mode="place">Place</button><button data-mode="replace">Replace</button>
                <button data-mode="paint">Paint</button>
            </div>
            <div class="finishes">
                <label>Design<select name="design"></select></label>
                <label>Material<select name="finish"></select></label>
                <label>Tint<input name="color" type="color"></label>
                <button name="resetTint" title="Use each piece’s default color">Reset tint</button>
            </div>
            <nav aria-label="Building categories"></nav>
        </div>
        <div class="pieces"></div>
        <div class="palette" hidden>Pick a color or use Tint for a custom shade.
            <p>Click a piece to paint its main surface. Glass, trim and material stay the same.</p>
            <div></div>
        </div>
        <footer>
            <div class="row">
                <label><input type="checkbox" name="snap" checked>Snap</label>
                <label title="Use the height and edges of the piece under the pointer"><input type="checkbox" name="auto" checked>Auto fit</label>
                <label title="Base elevation in metres">Base Y<input name="level" type="number" min="-500" max="500" step="0.25" value="0"></label>
            </div>
            <label class="align">Align<select name="align"></select></label>
            <div class="row"><button name="turn">Rotate · R</button>
                <select name="step" aria-label="Rotation step" title="Wheel or R rotation step">
                    <option value="45">45°</option><option value="15">15°</option>
                    <option value="5">5°</option><option value="90">90°</option>
                </select><button name="stop">Done · Esc</button></div>
            <div class="status" role="status"></div>
            <div class="hint"></div>
        </footer>`;
    const field = name => content.querySelector('[name="' + name + '"]');
    const controls = ['design', 'finish', 'color', 'snap', 'auto', 'level', 'align', 'turn', 'step', 'stop'];
    const { design, finish, color, snap, auto, level, align, turn, step, stop } =
        Object.fromEntries(controls.map(name => [name, field(name)]));
    for (const [key, item] of Object.entries(DESIGNS)) design.add(new Option(item.label, key));
    for (const [key, item] of Object.entries(FINISHES)) finish.add(new Option(item.label, key));
    const resetTint = field('resetTint');
    design.value = 'modern';
    finish.value = DESIGNS.modern.finish;
    let shelf = 'Structure', selected, mode = 'place';
    const modes = content.querySelector('.modes');
    const palette = content.querySelector('.palette');
    const gallery = content.querySelector('.pieces');
    const nav = content.querySelector('nav');
    const status = content.querySelector('.status');
    const hint = content.querySelector('.hint');

    function selectPiece(piece) {
        const choices = alignmentChoices(piece);
        if (!selected || choices !== alignmentChoices(selected)) {
            align.replaceChildren(...Object.entries(choices).map(([key, label]) => new Option(label, key)));
        }
        if (piece !== selected && roofing(piece)) align.value = 'pointer';
        selected = piece;
    }
    selectPiece('floor');
    function options(piece) {
        const config = kitOptions({ design: design.value, finish: finish.value, piece });
        return { ...config, mode, step: Number(step.value), color: tool.tint ?? config.color, auto: auto.checked && snap.checked,
            align: isBox(piece) || roofing(piece) ? align.value : 'pointer',
            snap: snap.checked, level: THREE.MathUtils.clamp(level.valueAsNumber || 0, -500, 500) };
    }
    function refresh() {
        const active = tool.view === view;
        const paint = mode === 'paint';
        for (const b of modes.children) b.setAttribute('aria-pressed', b.dataset.mode === mode);
        for (const b of palette.querySelectorAll('button')) b.setAttribute('aria-pressed', b.title === color.value);
        gallery.hidden = nav.hidden = paint;
        palette.hidden = !paint;
        design.parentElement.hidden = finish.parentElement.hidden = paint;
        color.closest('.finishes').classList.toggle('painting', paint);
        resetTint.disabled = !tool.tint;
        design.disabled = finish.disabled = paint || shelf === 'Outdoors';
        snap.closest('.row').hidden = align.parentElement.hidden = turn.hidden = step.hidden = mode !== 'place';
        align.disabled = !snap.checked || !auto.checked || selected === 'infill' || !(isBox(selected) || roofing(selected));
        turn.disabled = stop.disabled = !active;
        for (const button of gallery.children) {
            button.setAttribute('aria-pressed', active && button.dataset.piece === selected);
        }
        status.textContent = !active ? 'Choose a tool or piece to start' : paint ? 'Paint · ' + color.value
            : mode === 'replace' ? 'Replace with ' + PIECES[selected].label
            : PIECES[selected].label + ' · ' + Math.round(tool.turns * 90) + '°';
        if (!active) hint.textContent = 'Click a piece or tool to begin. Ctrl+Z undoes the last edit.';
        else if (paint) hint.textContent = 'Click to paint. Ctrl+Z undoes one stroke.';
        else if (mode === 'replace') hint.textContent = 'Choose the new piece, then click a matching piece in the world. Position and rotation stay fixed.';
        else if (!snap.checked) hint.textContent = 'Point at a surface to build on it, or empty space to use Base Y. Scroll to rotate.';
        else if (roofing(selected) && !auto.checked) hint.textContent = 'Enable Auto fit to join roofing pieces.';
        else if (selected === 'gable') hint.textContent = 'Aim at either side of a pitch to fill that end. The tall tip follows the slope.';
        else if (selected === 'infill') hint.textContent = 'Aim at a flat roof edge to close the gap beneath it, or at the tall end of a half gable to continue the wall.';
        else if (pitched(selected)) hint.textContent = align.value === 'pointer'
            ? 'On a pitch, aim high, low or sideways. On a flat tile, aim near the rim to slope down or farther in to slope up.'
            : 'Aim anywhere on a matching tile. Align locks the join and the direction of the slope.';
        else if (levelTile(selected)) hint.textContent = align.value === 'pointer'
            ? 'Aim at the high or low half of a pitch, or the nearest edge of a flat tile. The line marks the join.'
            : 'On a pitch, Match top joins the high edge and Match bottom joins the low edge.';
        else if (selected === 'halfFloor') hint.textContent = 'Click a half floor to complete the square. Scroll to rotate.';
        else if (['halfWall', 'upperWall'].includes(selected)) hint.textContent = 'Fit a Half wall and an Upper half together. Scroll to rotate.';
        else if (!align.disabled) hint.textContent = align.value === 'pointer'
            ? 'Scroll to rotate. Aim high or low to match edges, or at the top or underside to stack.'
            : 'Aim at a piece to use the selected alignment. The outline marks the joining height.';
        else hint.textContent = 'Click to place. Aim at the end of a wall to extend it or at the top to stack. Ctrl+Z undoes a placement.';
    }
    const view = { refresh, report(message) { if (status.textContent !== message) status.textContent = message; } };
    function update() {
        color.value = options(selected).color;
        level.value = options(selected).level;
        auto.disabled = !snap.checked;
        if (tool.view === view) tool.start(view, options(selected), tool.turns);
        refresh();
    }
    function render() {
        for (const tab of nav.children) tab.setAttribute('aria-pressed', tab.textContent === shelf);
        gallery.replaceChildren();
        for (const piece of shelves[shelf]) {
            const button = document.createElement('button');
            button.dataset.piece = piece;
            button.append(thumbnail(options(piece)), PIECES[piece].label);
            button.onclick = () => {
                selectPiece(piece);
                color.value = options(piece).color;
                tool.start(view, options(piece));
                button.blur();
            };
            gallery.append(button);
        }
        update();
    }
    for (const name of Object.keys(shelves)) {
        const tab = document.createElement('button');
        tab.textContent = name;
        tab.onclick = () => {
            if (shelf === name) return;
            tool.stop();
            shelf = name;
            selectPiece(shelves[name][0]);
            render();
            gallery.scrollTop = 0;
        };
        nav.append(tab);
    }
    for (const b of modes.children) b.onclick = () => {
        const leavingPaint = mode === 'paint' && b.dataset.mode !== mode;
        mode = b.dataset.mode;
        if (leavingPaint) {
            tool.stop();
            render();
        }
        tool.start(view, options(selected));
        refresh();
        b.blur();
    };
    for (const shade of ['#f6f3ec','#d1d9df','#87939e','#424b59','#20232c',
        '#e66359','#ed9551','#f2cc65','#a17758','#5e4038',
        '#9cbd5b','#47865d','#46c5aa','#60bfde','#4263b1',
        '#ca7c97','#b497db','#8161ad','#46627c','#194d52']) {
        const b = document.createElement('button');
        b.style.background = b.title = shade;
        b.setAttribute('aria-label', 'Paint ' + shade);
        b.onclick = () => {
            tool.tint = color.value = shade;
            tool.start(view, options(selected));
            b.blur();
        };
        palette.querySelector('div').append(b);
    }
    design.onchange = () => { finish.value = DESIGNS[design.value].finish; render(); };
    finish.onchange = render;
    color.onchange = () => { tool.tint = color.value; render(); };
    resetTint.onclick = () => { tool.tint = null; render(); };
    snap.onchange = auto.onchange = level.onchange = align.onchange = step.onchange = update;
    turn.onclick = () => { tool.rotate(); turn.blur(); };
    stop.onclick = () => tool.stop();
    render();
    const cancel = () => { if (tool.view === view) tool.stop(); };
    return { title: 'Building', content, width: 364, height: 684, minWidth: 320, minHeight: 440,
        contentPadding: false, placeable: false, x: 24, y: 80, onDispose: cancel,
        onVisibilityChange: visible => { if (!visible) cancel(); } };
}

function buildingLauncher(tool) {
    let button, dragged = false;
    return {
        chrome: 'bare', content: 'grid:cube', width: 48, ariaLabel: 'Building',
        className: 'grid-window-launcher-widget',
        cornerSnapping: { size: 48, gap: 10, edge: 20, snapDistance: 80 },
        cornerSlot: { corner: 'bottom-right', axis: 'vertical', index: 5 },
        contextMenuItems: widget => [
            { label: 'Hide Building button', icon: 'grid:close', action: () => widget.hide() }
        ],
        onCreate({ body }) {
            // The widget renderer resolves the semantic icon even in offline builds.
            button = document.createElement('button');
            button.type = 'button';
            button.className = 'grid-window-launcher';
            button.style.color = '#75ffe1';
            button.title = 'Toggle Building';
            button.setAttribute('aria-label', button.title);
            button.append(...body.childNodes);
            body.append(button);
            // Grid already handles touch and pen on circular controls. A native
            // button opts out of mouse dragging, so give it the same threshold.
            button.onmousedown = event => {
                if (event.button !== 0) return;
                dragged = false;
                const manager = tool.grid.modules.get('core.ui')?.widgetManager;
                const widget = manager?.get(LAUNCHER);
                if (!widget || widget.movementLocked || !manager._startDrag) return;
                event.preventDefault();
                manager._startDrag(widget, event, { threshold: 5, onStart: () => { dragged = true; } });
            };
            button.onclick = event => {
                if (dragged && event.detail && (!event.pointerType || event.pointerType === 'mouse')) return;
                const win = tool.windows[0];
                if (win && !win.minimized) win.close();
                else tool.open();
            };
        },
        onDestroy() {
            if (button) button.onmousedown = button.onclick = null;
        }
    };
}

export class BuildingTool {
    constructor(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.enabled = true;
        this.tint = ctx.previousState?.tint ?? null;
        ctx.use(this.ui.registerWindowKind(KIND, () => buildingPanel(this)));
        ctx.addDOMListener(window, 'keydown', event => {
            if (!this.view || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey
                || event.target?.closest?.('input,textarea,select,[contenteditable=true],webview')) return;
            if (event.key === 'Escape') this.stop();
            else if (event.key.toLowerCase() === 'r' && this.placing) {
                if (!event.repeat) this.rotate(event.shiftKey ? -1 : 1);
            } else return;
            event.preventDefault();
            event.stopImmediatePropagation();
        }, true);
        ctx.addDOMListener(window, 'wheel', event => {
            if (!this.placing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey
                || !event.deltaY || event.target !== this.scene?.renderer?.domElement
                || this.wi?.pointerTools?.assigned.left !== POINTER || !this.canBuild()) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            // Accumulate fine trackpad deltas without letting one large wheel
            // notch produce several steps. Leave panel scrolling to the UI.
            const delta = event.deltaY;
            if (event.timeStamp - this.wheelTime > 200 || delta * this.wheelDelta < 0) this.wheelDelta = 0;
            this.wheelTime = event.timeStamp;
            this.wheelDelta += delta;
            if (event.deltaMode || Math.abs(this.wheelDelta) >= 30) {
                this.rotate(Math.sign(delta), event.shiftKey ? 5 : undefined);
                this.wheelDelta = 0;
            }
        }, { capture: true, passive: false });
        for (const event of ['layer:changed', 'context:changed', 'world:before-replace', 'space:leave',
            'camera:view-mode-changed', 'camera:active-changed', 'webxr:session-started']) {
            this.grid.modules.on(event, () => this.stop());
        }
        for (const event of ['module:before-unload', 'module:disabled']) {
            this.grid.modules.on(event, ({ id }) => {
                if (['core.ui', 'core.scene', 'core.entities', 'core.spaces', 'core.input', 'core.components'].includes(id)) this.stop();
            });
        }
    }

    // The UI and pointer manager can be replaced independently of this module.
    get ui() { return this.grid.modules.get('core.ui')?.api; }
    get wi() { return this.grid.modules.get('core.ui')?.worldInteractions; }
    get windows() {
        return [...(this.grid.modules.get('core.ui')?.windowManager?.windows || [])].filter(win => win.kind === KIND);
    }

    open() {
        if (!this.enabled || this.ctx.signal.aborted) return;
        const existing = this.windows[0];
        if (existing) {
            existing.restore?.();
            existing.activate?.();
            return existing;
        }
        return this.ui.createWindow({ kind: KIND, ...buildingPanel(this) });
    }

    get scene() { return this.grid.modules.get('core.scene'); }

    get placing() { return !!this.view && (this.options.mode ?? 'place') === 'place'; }

    canBuild(mode = this.options?.mode) {
        const scene = this.scene, wi = this.wi;
        return this.enabled && !this.ctx.signal.aborted && scene?.scene && wi && !wi._destroyed
            && !wi._editGestureActive() && !wi.entityPick && !wi.freeTransform
            && !scene.freeLookActive && !scene.renderer?.xr?.isPresenting && scene.cameraDirector?.activeId == null
            && (mode === 'paint' || wi._canLocally('entity:spawn', null, null, TYPE));
    }

    start(view, options, turns = 0) {
        this.stop();
        const pointer = this.wi?.pointerTools;
        if (!this.canBuild(options.mode ?? 'place') || !pointer?.choose || pointer.session) {
            view.report('Exit other edits or free look and check build access.');
            return;
        }
        // Use the host's gesture arbitration and release/cancel handling. The
        // temporary assignment never changes the user's saved mouse bindings.
        this.previousTool = pointer.assigned.left;
        this.pointerView = pointer.view;
        this.releasePointer = this.ui.registerPointerTool({
            id: 'place', label: options.mode === 'paint' ? 'Paint piece'
                : options.mode === 'replace' ? 'Replace piece' : 'Place building piece', icon: 'cube', canvas: false,
            onStart: () => {},
            onEnd: ({ button, clientX, clientY }) => {
                if (button === 0) return this.place(clientX, clientY);
            },
            openSettings: () => this.open()
        }, { owner: this.grid.moduleId });
        pointer.choose('left', POINTER);
        if (pointer.assigned.left !== POINTER) {
            this.releasePointer();
            this.releasePointer = null;
            view.report('Building is unavailable in this view.');
            return;
        }
        this.view = view;
        this.options = options;
        this.turns = turns;
        this.wheelDelta = 0;
        this.preview = options.mode === 'paint' ? new THREE.BoxHelper(undefined, options.color) : buildingMesh(options);
        this.preview.raycast = () => {};
        this.preview.visible = false;
        for (const child of this.preview.children) {
            child.raycast = () => {};
            child.castShadow = false;
            child.material.transparent = true;
            child.material.opacity *= 0.57;
            child.material.depthWrite = false;
            if (options.mode === 'replace') {
                child.material.polygonOffset = true;
                child.material.polygonOffsetFactor = child.material.polygonOffsetUnits = -2;
            }
            child.material.emissive.setHex(0x10534c);
        }
        this.scene.scene.add(this.preview);
        const corners = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
        this.guide = new THREE.LineLoop(
            new THREE.BufferGeometry().setFromPoints(corners.map(([x, z]) => new THREE.Vector3(x, 0, z))),
            new THREE.LineBasicMaterial({ color: 0x75ffe1, transparent: true, depthTest: false, depthWrite: false })
        );
        this.guide.raycast = () => {};
        this.guide.renderOrder = 1000;
        this.guide.visible = false;
        this.scene.scene.add(this.guide);
        view.refresh();
    }

    rotate(direction = 1, degrees = this.options?.step ?? 45) {
        if (!this.placing) return;
        this.turns = THREE.MathUtils.euclideanModulo(Math.round(this.turns * 90) + direction * degrees, 360) / 90;
        this.view.refresh();
    }

    stop() {
        if (!this.view) return;
        const view = this.view;
        this.view = null;
        const pointer = this.wi?.pointerTools;
        const restore = pointer?.view === this.pointerView && pointer?.assigned.left === POINTER;
        this.releasePointer?.();
        this.releasePointer = null;
        if (restore && this.previousTool) pointer.choose('left', this.previousTool);
        disposeBuilding(this.preview);
        this.preview.dispose?.();
        this.preview = null;
        this.guide.removeFromParent();
        this.guide.geometry.dispose();
        this.guide.material.dispose();
        this.guide = null;
        view.refresh();
    }

    destroy() {
        this.stop();
        this.enabled = false;
        for (const win of this.windows) win.close?.();
    }

    update() {
        if (!this.view) return;
        const scene = this.scene;
        if (!this.canBuild() || this.wi.pointerTools?.assigned.left !== POINTER) {
            this.stop();
            return;
        }
        if (!scene._hoverOnCanvas) {
            this.preview.visible = this.guide.visible = false;
            return;
        }
        this.aim(scene._hoverX, scene._hoverY);
    }

    aimEdit(entity, target) {
        const { mode, color, piece } = this.options;
        const reject = message => { this.view.report(message); return null; };
        if (!entity) return reject('Point at a piece in your active layer');
        const label = PIECES[entity.data.building?.piece]?.label || 'Cube';
        const { owner, mutationAccess } = entity.data;
        if (mode === 'paint') {
            if (!this.wi._canLocally('entity:modify', owner, mutationAccess)) return reject('No permission to paint this piece');
            this.preview.setFromObject(entity.mesh);
            this.preview.visible = true;
            this.view.report('Paint ' + label + ' · ' + color);
            return { entity };
        }
        const pose = replacementPose(piece, target);
        if (!pose) return reject('Aim at a compatible piece for ' + PIECES[piece].label);
        if (!this.wi._canLocally('entity:delete', owner, mutationAccess)) return reject('No permission to replace this piece');
        if ((this.scene.api.getPlacementScaleMultiplier?.() ?? 1) !== 1) return reject('Switch to 3D to replace at the original scale');
        this.preview.position.copy(pose.position);
        this.preview.rotation.y = pose.rotation;
        this.preview.visible = true;
        this.view.report(label + ' → ' + PIECES[piece].label);
        return { ...pose, entity };
    }

    aim(x, y) {
        const scene = this.scene;
        this.preview.visible = this.guide.visible = false;
        const ray = this.wi._mouseRay(x, y);
        if (!ray) return null;
        const { level, auto, piece, snap = true, align = 'pointer' } = this.options;
        const registry = this.grid.modules.get('core.entities')?.api;
        const anchors = new Map(), surfaces = new Map();
        for (const id of this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.() || []) {
            const entity = registry?.get(id);
            if (!entity?.mesh?.visible || entity.isUnavailableType
                || ![TYPE, LEGACY_TYPE, 'core:cube'].includes(entity.type)) continue;
            const anchor = buildingAnchor(entity);
            if (anchor) anchors.set(entity.mesh, anchor);
            // Free placement and editing use the actual rendered surface, even
            // when resizing or tilting makes a piece ineligible for auto fit.
            if (!snap || !this.placing || (auto && anchor
                && (entity.type !== 'core:cube' || isBox(piece) || roofing(piece))
                && (align !== 'pointer' || PIECES[piece].slot !== 'ground' || anchor.slot === 'ground'))) {
                surfaces.set(entity.mesh, entity);
            }
        }
        const reach = 250;
        let point, target, normal, entity;
        if (surfaces.size) {
            const caster = new THREE.Raycaster(ray.origin, ray.direction, 0, reach);
            const hit = caster.intersectObjects([...surfaces.keys()], true)
                .find(({ object }) => object.visible && (surfaces.has(object)
                    || (object.userData.buildingSurface && surfaces.has(object.parent))));
            if (hit) {
                point = hit.point;
                entity = surfaces.get(hit.object) ?? surfaces.get(hit.object.parent);
                target = anchors.get(entity.mesh);
                normal = hit.face?.normal.clone().transformDirection(hit.object.matrixWorld);
            }
        }
        if (!this.placing) return this.aimEdit(entity, target);
        if (!point) {
            point = ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -level), new THREE.Vector3());
            if (!point || point.distanceTo(ray.origin) > reach
                || !gridFloorContains(scene.api.getGridFloorBounds(), point.x, point.z)) {
                this.view.report('Aim at the grid or an existing piece');
                return null;
            }
        }
        const pose = planBuilding({ ...this.options, turns: this.turns }, point, target, normal);
        const blocked = slotTaken(pose, [...anchors.values()]);
        if (pose.guide) {
            const { center, plane, size } = pose.guide;
            this.guide.position.set(center.x, plane, center.z);
            this.guide.scale.set(size.x, 1, size.z);
            this.guide.rotation.set(pose.guide.pitch ?? 0, pose.guide.angle ?? 0, 0, 'YXZ');
            this.guide.material.color.setHex(blocked ? 0xff695c : 0x75ffe1);
            this.guide.visible = true;
        }
        this.preview.visible = true;
        this.preview.position.copy(pose.position);
        this.preview.rotation.y = pose.rotation;
        for (const child of this.preview.children) child.material.emissive.setHex(blocked ? 0xaa1010 : 0x10534c);
        this.view.report(blocked ? 'Occupied · choose another position'
            : (pose.guide?.label ?? ALIGNMENTS[pose.guide?.align] ?? PIECES[piece].label)
                + ' · Y ' + pose.position.y.toFixed(2) + ' m · ' + Math.round(pose.rotation * 180 / Math.PI) + '°');
        return blocked ? null : pose;
    }

    async place(x, y) {
        if (!this.view || this.pending || !this.canBuild()) return;
        const pose = this.aim(x, y);
        if (!pose) return;
        const preview = this.preview;
        this.pending = true;
        try {
            if (this.options.mode === 'paint') {
                const { color, opacity } = pose.entity.data;
                const patch = { color: this.options.color };
                if (opacity == null && typeof color === 'string' && color.length === 9) {
                    patch.opacity = splitSerializedColor(color, '#ffffff').alpha;
                }
                if (!this.ui.setEntityPresentation(pose.entity.id, patch)) {
                    throw new Error('Could not paint this piece. Check edit access and try again.');
                }
            } else if (this.options.mode === 'replace') {
                const record = replacementRecord(pose.entity, this.options, pose);
                await this.ui.replaceEntityWithGraph(pose.entity.id, [record], 'replace with ' + record.data.name);
            } else {
                const data = buildingData(this.options, pose);
                await this.ui.spawnEntityFromData(TYPE, data, 'build ' + data.name, {
                    placement: false, signal: this.ctx.signal, isCurrent: () => this.preview === preview
                });
            }
        } catch (error) {
            if (this.preview === preview) this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message, 3000);
        } finally {
            this.pending = false;
        }
    }
}

export default {
    onLoad(grid, ctx) {
        const ui = grid.modules.get('core.ui')?.api;
        const entities = grid.modules.get('core.entities')?.api;
        if (!THREE || !entities?.getEntityBaseClass || !ui?.registerPointerTool
            || !grid.modules.get('core.ui')?.worldInteractions?.pointerTools?.choose) {
            throw new Error('Building requires a Grid renderer with Three.js and Pointer Tools.');
        }
        const owner = { owner: grid.moduleId };
        const registration = { ...owner, flatlandPresentation: 'canonical' };
        const Piece = createBuildingEntity(entities.getEntityBaseClass());
        const unregister = entities.registerType(TYPE, Piece, registration);
        if (!unregister) throw new Error('Another module already owns the building piece type.');
        ctx.use(unregister);
        // Keep worlds from the built-in prototype usable without replacing
        // the host implementation if this is installed on that build.
        if (!entities.getTypes().includes(LEGACY_TYPE)) {
            ctx.use(entities.registerType(LEGACY_TYPE, Piece, registration));
        }

        const tool = this.tool = ctx.use(new BuildingTool(grid, ctx));
        ctx.use(ui.registerWidgetKind(LAUNCHER, () => buildingLauncher(tool), {
            ...owner, label: 'Building button', description: 'Toggle the building library.',
            defaultPlacement: 'bottom-right', defaultVisible: true, configurable: true
        }));
        ui.createWidget({ id: LAUNCHER, kind: LAUNCHER });
        ctx.use(ui.registerModuleAction({
            id: 'ext.building:open', label: 'Open Building', icon: 'grid:cube', primary: true,
            description: 'Open the building library', run: () => tool.open()
        }, owner));
        ctx.use(ui.registerToolbarAction?.({
            id: 'library', label: 'Building', icon: 'cube', onActivate: () => tool.open()
        }, owner));
        ctx.use(grid.modules.get('core.console').api.registerCommand(
            'building', () => { tool.open(); }, 'Open the building library', { ...owner, category: 'Objects' }
        ));
        ctx.use(ui.registerHelpPage({
            id: 'ext.building:guide', title: 'Building', section: 'Extensions', icon: 'grid:cube',
            blurb: 'Fit modular structures and terrain together.', related: ['objects'],
            keywords: ['wall', 'door', 'roof', 'stairs', 'terrain', 'building', 'snap', 'paint', 'replace', 'triangle'],
            html: `
            <p>Click the teal cube to open or close Building. Drag it to move it. To show a hidden button,
            use Cyberdeck → Settings → UI → Buttons. You can also choose <strong>Open Building</strong>
            in Cyberdeck → Modules or run
            <code>building</code> in the console. Choose a design, material and tint, then click a piece.
            Your tint stays selected across pieces, categories, designs and materials. Use
            <strong>Reset tint</strong> to return to each piece’s default color.
            Point at the grid and click to place copies. Red means that spot is occupied. Scroll over the
            world or press <kbd>R</kbd> to rotate. Choose a step next to Rotate, or hold Shift while
            scrolling for 5° steps. Press <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Z</kbd> to undo and <kbd>Esc</kbd> to finish.
            Click a swing door after finishing to open or close it.</p>
            <p>For a diagonal cut, use Half floor or Half wall. Aim a second Half floor at the first
            with Follow pointer and no extra rotation to complete the square. Pair Half wall with Upper half.</p>
            <p>Choose <strong>Replace</strong>, select the new piece and click a compatible piece.
            Swap walls, windows and doors, switch stair styles, change terrain or plants, or reapply
            the same piece with a different design. <strong>Paint</strong> changes only the main color.
            Choose a swatch or a custom Tint and click as many pieces as you like.</p>
            <p>Start with a floor or foundation. Aim near an edge to attach a wall, window or door.
            Aim near a wall end to extend it or rotate around the corner. Aim at the top to stack another
            wall. Pillars fit corners. Porch steps reach a foundation. Stairs rise one 3 m storey.
            Select Floor and aim at the high or low end of a staircase to add a landing there.
            Place a ceiling above a floor. Each half gable fills one sloping end.</p>
            <p>With Snap and Auto fit on, aim a pitched roof or sloped ceiling at a matching tile.
            The high edge continues uphill by 1.5 m, the low edge continues downhill and either side
            widens the row. The highlighted line marks the join. Use <strong>Align → Extend uphill</strong>
            to climb from anywhere on a tile or <strong>Meet at ridge</strong> to start the other side.</p>
            <p>With <strong>Follow pointer</strong>, move a flat roof over the upper or lower half of
            a pitch to join its high or low edge. Move a half gable over the left or right half to fill
            that side. Its tall end points uphill. The left and right locks in Align are viewed from
            the low edge. Aim a second gable at the tall tip to complete the pair. For a flat section
            between two pitches, aim <strong>Gable infill</strong> at the flat rim to close the gap below.</p>
            <p>On a flat tile, aim at the nearest edge to extend the row. A pitch slopes down from
            the outer rim or up from farther inside. Aim a ceiling at the centre of its matching
            roof to line the underside. A horizontal ceiling under a pitch spans the eaves.
            Turn off Snap for an independent angle.</p>
            <p>The <strong>Stairs</strong> tab includes full-width floating treads and a narrower folded
            flight. Walk underneath the high end of either flight. Both rise 3 m.</p>
            <p>With <strong>Follow pointer</strong>, aim high or low on a block's side to match the
            top or bottom edges. Aim at the centre of the top face or underside to stack vertically.
            The outline shows the join. Choose an alignment from <strong>Align</strong> to hold it
            while you change sides, including when the underside is out of sight. Box-shaped pieces
            can also snap to standard Grid cubes, including resized cubes.</p>
            <p>Turn off <strong>Auto fit</strong> to ignore existing pieces and use the grid at
            <strong>Base Y</strong> (metres). Roofs and ceilings start one storey above that base.
            Turn off <strong>Snap</strong> for free placement on a piece or cube under the pointer.
            Empty space uses Base Y. Auto fit works with upright, original-size pieces in your active layer.</p>`
        }, owner));
        if (ctx.previousState?.open) tool.open();
    },

    onUpdate() { this.tool?.update(); },
    onDisable() {
        this.tool?.destroy();
        this.tool?.ui?.removeWidget(LAUNCHER, { preserveGroups: true });
    },
    onEnable() {
        this.tool.enabled = true;
        this.tool.ui.createWidget({ id: LAUNCHER, kind: LAUNCHER });
    },
    onUnload(grid, { reloading } = {}) {
        const open = reloading && this.tool?.windows.some(win => !win.minimized);
        const tint = this.tool?.tint;
        this.tool?.stop();
        this.tool = null;
        return { open, tint };
    }
};
