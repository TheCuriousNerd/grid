// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

export const NAVIGATION_DATA_VERSION = 1;

export const NAVIGATION_BUILD_LIMITS = Object.freeze({
    maxSources: 2048,
    maxLinks: 1024,
    maxAreas: 64,
    maxCells: 65536,
    maxSourceVertices: 32768,
    maxSourceTriangles: 65536,
    maxErosionCells: 32,
    buildYieldInterval: 256
});

const EPSILON = 1e-7;
const SHA256_CONSTANTS = Object.freeze([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

export class NavigationBuildError extends Error {
    constructor(message, code = 'NAVIGATION_BUILD_ERROR') {
        super(String(message || 'Navigation build failed'));
        this.name = 'NavigationBuildError';
        this.code = code;
    }
}

export class NavigationBuildCancelledError extends NavigationBuildError {
    constructor(message = 'Navigation build was cancelled') {
        super(message, 'NAVIGATION_BUILD_CANCELLED');
        this.name = 'NavigationBuildCancelledError';
    }
}

function finite(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    const numeric = Number(value);
    return Number.isFinite(numeric)
        ? Math.min(maximum, Math.max(minimum, numeric))
        : fallback;
}

function integer(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    return Math.trunc(finite(value, fallback, minimum, maximum));
}

function stableId(value, label) {
    const id = String(value || '').trim();
    if (!id || id.length > 512) throw new NavigationBuildError(`${label} requires a stable id`);
    return id;
}

function plainClone(value, fallback = null) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(value);
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function vector(value, fallback = { x: 0, y: 0, z: 0 }) {
    if (value?.isVector3) return value.clone();
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
        return new THREE.Vector3(
            finite(value[0], fallback.x),
            finite(value[1], fallback.y),
            finite(value[2], fallback.z)
        );
    }
    return new THREE.Vector3(
        finite(value?.x, fallback.x),
        finite(value?.y, fallback.y),
        finite(value?.z, fallback.z)
    );
}

function quaternion(value) {
    if (value?.isQuaternion) return value.clone().normalize();
    if (value?.isEuler) return new THREE.Quaternion().setFromEuler(value);
    if (Number.isFinite(Number(value?.w))) {
        const result = new THREE.Quaternion(
            finite(value.x), finite(value.y), finite(value.z), finite(value.w, 1));
        return result.lengthSq() > EPSILON ? result.normalize() : new THREE.Quaternion();
    }
    const isDegrees = value?.degrees === true || value?.unit === 'degrees';
    const scale = isDegrees ? Math.PI / 180 : 1;
    return new THREE.Quaternion().setFromEuler(new THREE.Euler(
        finite(value?.x) * scale,
        finite(value?.y) * scale,
        finite(value?.z) * scale,
        value?.order || 'XYZ'
    ));
}

function vectorRecord(value) {
    return { x: value.x, y: value.y, z: value.z };
}

function quaternionRecord(value) {
    return { x: value.x, y: value.y, z: value.z, w: value.w };
}

function codeUnitCompare(left, right) {
    const a = String(left);
    const b = String(right);
    return a === b ? 0 : a < b ? -1 : 1;
}

/** Stable JSON used for content identity and cache keys. */
export function canonicalNavigationJSON(value) {
    const active = new WeakSet();
    const encode = (entry) => {
        if (entry === null) return 'null';
        if (ArrayBuffer.isView(entry)) return encode(Array.from(entry));
        if (entry instanceof ArrayBuffer) return encode(Array.from(new Uint8Array(entry)));
        if (entry instanceof Date) return JSON.stringify(entry.toISOString());
        if (typeof entry === 'object') {
            if (active.has(entry)) throw new TypeError('Canonical navigation data cannot contain cycles');
            active.add(entry);
            let result;
            if (Array.isArray(entry)) {
                result = `[${entry.map(encode).join(',')}]`;
            } else if (entry instanceof Map) {
                const values = [...entry.entries()].map(([key, mapValue]) => [encode(key), encode(mapValue)])
                    .sort((left, right) => codeUnitCompare(left[0], right[0]));
                result = `{"$map":[${values.map(([key, mapValue]) => `[${key},${mapValue}]`).join(',')}]}`;
            } else if (entry instanceof Set) {
                const values = [...entry].map(encode).sort(codeUnitCompare);
                result = `{"$set":[${values.join(',')}]}`;
            } else {
                result = `{${Object.keys(entry).sort(codeUnitCompare).map((key) =>
                    `${JSON.stringify(key)}:${encode(entry[key])}`).join(',')}}`;
            }
            active.delete(entry);
            return result;
        }
        if (typeof entry === 'number' && !Number.isFinite(entry)) return 'null';
        const encoded = JSON.stringify(entry);
        return encoded === undefined ? 'null' : encoded;
    };
    return encode(value);
}

function rotateRight(value, amount) {
    return (value >>> amount) | (value << (32 - amount));
}

/** Browser-safe synchronous SHA-256, used only for bounded canonical build inputs. */
export function navigationSHA256(value) {
    const text = String(value ?? '');
    const bytes = typeof TextEncoder === 'function'
        ? Array.from(new TextEncoder().encode(text))
        : Array.from(unescape(encodeURIComponent(text)), (character) => character.charCodeAt(0));
    const bitLength = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    const high = Math.floor(bitLength / 0x100000000);
    const low = bitLength >>> 0;
    for (let shift = 24; shift >= 0; shift -= 8) bytes.push((high >>> shift) & 0xff);
    for (let shift = 24; shift >= 0; shift -= 8) bytes.push((low >>> shift) & 0xff);

    const hash = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ];
    const words = new Uint32Array(64);
    for (let offset = 0; offset < bytes.length; offset += 64) {
        for (let index = 0; index < 16; index++) {
            const base = offset + index * 4;
            words[index] = ((bytes[base] << 24) | (bytes[base + 1] << 16)
                | (bytes[base + 2] << 8) | bytes[base + 3]) >>> 0;
        }
        for (let index = 16; index < 64; index++) {
            const a = words[index - 15];
            const b = words[index - 2];
            const sigma0 = rotateRight(a, 7) ^ rotateRight(a, 18) ^ (a >>> 3);
            const sigma1 = rotateRight(b, 17) ^ rotateRight(b, 19) ^ (b >>> 10);
            words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
        }
        let [a, b, c, d, e, f, g, h] = hash;
        for (let index = 0; index < 64; index++) {
            const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
            const choice = (e & f) ^ (~e & g);
            const temp1 = (h + sum1 + choice + SHA256_CONSTANTS[index] + words[index]) >>> 0;
            const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
            const majority = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (sum0 + majority) >>> 0;
            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }
        hash[0] = (hash[0] + a) >>> 0;
        hash[1] = (hash[1] + b) >>> 0;
        hash[2] = (hash[2] + c) >>> 0;
        hash[3] = (hash[3] + d) >>> 0;
        hash[4] = (hash[4] + e) >>> 0;
        hash[5] = (hash[5] + f) >>> 0;
        hash[6] = (hash[6] + g) >>> 0;
        hash[7] = (hash[7] + h) >>> 0;
    }
    return hash.map((entry) => entry.toString(16).padStart(8, '0')).join('');
}

function normalizeProfile(value = {}) {
    const input = value && typeof value === 'object' ? value : {};
    const cellSize = finite(input.cellSize, 0.5, 0.05, 100);
    const cellHeight = finite(input.cellHeight, 0.2, 0.01, 100);
    return {
        cellSize,
        cellHeight,
        agentRadius: finite(input.agentRadius, 0.35, 0, 1000),
        agentHeight: finite(input.agentHeight, 1.7, 0.05, 1000),
        maxSlope: finite(input.maxSlope, 45, 0, 89.9),
        stepHeight: finite(input.stepHeight, 0.4, 0, 1000),
        allowDiagonal: input.allowDiagonal !== false,
        maxCells: integer(
            input.maxCells,
            NAVIGATION_BUILD_LIMITS.maxCells,
            1,
            NAVIGATION_BUILD_LIMITS.maxCells
        )
    };
}

function normalizeTransform(value = {}) {
    const transform = value?.transform && typeof value.transform === 'object'
        ? value.transform : value;
    const scale = vector(transform?.scale, { x: 1, y: 1, z: 1 });
    scale.set(Math.abs(scale.x) || 1, Math.abs(scale.y) || 1, Math.abs(scale.z) || 1);
    return {
        position: vector(transform?.position || transform?.center),
        rotation: quaternion(transform?.rotation || transform?.quaternion),
        scale
    };
}

function normalizeVertices(value, limit, label) {
    if (!Array.isArray(value) && !ArrayBuffer.isView(value)) {
        throw new NavigationBuildError(`${label} vertices must be a list`);
    }
    const result = [];
    if (value.length && typeof value[0] === 'number') {
        if (value.length % 3 !== 0) {
            throw new NavigationBuildError(`${label} vertices must contain XYZ triples`);
        }
        for (let index = 0; index < value.length; index += 3) {
            result.push({
                x: finite(value[index]), y: finite(value[index + 1]), z: finite(value[index + 2])
            });
        }
    } else {
        for (const entry of value) result.push(vectorRecord(vector(entry)));
    }
    if (result.length < 3 || result.length > limit) {
        throw new NavigationBuildError(`${label} requires 3-${limit} vertices`);
    }
    return result;
}

function normalizeIndices(value, vertexCount) {
    const source = Array.isArray(value) || ArrayBuffer.isView(value)
        ? Array.from(value) : [...Array(vertexCount).keys()];
    if (source.length % 3 !== 0
        || source.length / 3 > NAVIGATION_BUILD_LIMITS.maxSourceTriangles) {
        throw new NavigationBuildError('Navigation source indices must contain bounded triangles');
    }
    return source.map((entry) => {
        const index = integer(entry, -1);
        if (index < 0 || index >= vertexCount) {
            throw new NavigationBuildError('Navigation source triangle index is out of range');
        }
        return index;
    });
}

function normalizeShape(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    const type = String(source.type || source.shape || 'box').toLowerCase();
    if (type === 'box' || type === 'cuboid') {
        const half = vector(source.halfExtents || source.halfSize,
            source.size ? vector(source.size).multiplyScalar(0.5) : { x: 0.5, y: 0.5, z: 0.5 });
        half.set(Math.abs(half.x) || 0.001, Math.abs(half.y) || 0.001, Math.abs(half.z) || 0.001);
        return { type: 'box', halfExtents: vectorRecord(half) };
    }
    if (type === 'sphere' || type === 'ball') {
        return { type: 'sphere', radius: finite(source.radius, 0.5, 0.001, 100000) };
    }
    if (type === 'capsule') {
        return {
            type: 'capsule',
            radius: finite(source.radius, 0.35, 0.001, 100000),
            halfHeight: finite(source.halfHeight, 0.5, 0, 100000)
        };
    }
    if (['mesh', 'static-mesh', 'trimesh', 'convex'].includes(type)) {
        const vertices = normalizeVertices(
            source.vertices,
            NAVIGATION_BUILD_LIMITS.maxSourceVertices,
            type === 'convex' ? 'Convex navigation source' : 'Mesh navigation source'
        );
        return {
            type: type === 'convex' ? 'convex' : 'mesh',
            vertices,
            indices: normalizeIndices(source.indices, vertices.length)
        };
    }
    throw new NavigationBuildError(`Unsupported navigation source shape '${type}'`);
}

function normalizeSource(value, index) {
    const source = value && typeof value === 'object' ? value : {};
    const transform = normalizeTransform(source);
    return {
        id: stableId(source.id || `source-${index}`, 'Navigation source'),
        enabled: source.enabled !== false,
        walkable: source.walkable === true,
        solid: source.solid !== false && source.trigger !== true,
        area: String(source.area || 'default').trim().slice(0, 128) || 'default',
        cost: finite(source.cost, 1, 0.001, 100000),
        shape: normalizeShape(source.shape || source),
        transform: {
            position: vectorRecord(transform.position),
            rotation: quaternionRecord(transform.rotation),
            scale: vectorRecord(transform.scale)
        },
        metadata: plainClone(source.metadata, {}) || {}
    };
}

function normalizeLink(value, index) {
    const link = value && typeof value === 'object' ? value : {};
    return {
        id: stableId(link.id || `link-${index}`, 'Off-mesh link'),
        enabled: link.enabled !== false,
        start: vectorRecord(vector(link.start)),
        end: vectorRecord(vector(link.end)),
        bidirectional: link.bidirectional !== false,
        area: String(link.area || 'default').trim().slice(0, 128) || 'default',
        cost: finite(link.cost, 1, 0.001, 100000),
        snapDistance: finite(link.snapDistance, 2, 0.01, 10000),
        metadata: plainClone(link.metadata, {}) || {}
    };
}

function normalizeBounds(value) {
    if (!value || typeof value !== 'object') return null;
    const min = vector(value.min);
    const max = vector(value.max);
    if (max.x <= min.x || max.z <= min.z || max.y < min.y) {
        throw new NavigationBuildError('Navigation bounds must have a positive X/Z span');
    }
    return { min: vectorRecord(min), max: vectorRecord(max) };
}

export function normalizeNavigationBuildInput(value = {}) {
    const input = value && typeof value === 'object' ? value : {};
    const rawSources = Array.isArray(input.sources) ? input.sources : [];
    const rawLinks = Array.isArray(input.links) ? input.links : [];
    if (!rawSources.length) throw new NavigationBuildError('Navigation build requires explicit sources');
    if (rawSources.length > NAVIGATION_BUILD_LIMITS.maxSources) {
        throw new NavigationBuildError(
            `Navigation source budget exceeded (${NAVIGATION_BUILD_LIMITS.maxSources})`,
            'NAVIGATION_SOURCE_BUDGET'
        );
    }
    if (rawLinks.length > NAVIGATION_BUILD_LIMITS.maxLinks) {
        throw new NavigationBuildError(
            `Off-mesh link budget exceeded (${NAVIGATION_BUILD_LIMITS.maxLinks})`,
            'NAVIGATION_LINK_BUDGET'
        );
    }
    const sources = rawSources.map(normalizeSource)
        .sort((a, b) => codeUnitCompare(a.id, b.id));
    const links = rawLinks.map(normalizeLink)
        .sort((a, b) => codeUnitCompare(a.id, b.id));
    if (new Set(sources.map(({ id }) => id)).size !== sources.length) {
        throw new NavigationBuildError('Navigation source ids must be unique');
    }
    if (new Set(links.map(({ id }) => id)).size !== links.length) {
        throw new NavigationBuildError('Off-mesh link ids must be unique');
    }
    const areas = new Set(['default']);
    for (const entry of [...sources, ...links]) areas.add(entry.area);
    if (areas.size > NAVIGATION_BUILD_LIMITS.maxAreas) {
        throw new NavigationBuildError(
            `Navigation area budget exceeded (${NAVIGATION_BUILD_LIMITS.maxAreas})`,
            'NAVIGATION_AREA_BUDGET'
        );
    }
    return {
        version: NAVIGATION_DATA_VERSION,
        profile: normalizeProfile(input.profile),
        bounds: normalizeBounds(input.bounds),
        sources,
        links
    };
}

function boxTriangles(shape) {
    const { x, y, z } = shape.halfExtents;
    const vertices = [
        [-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z],
        [-x, y, -z], [x, y, -z], [x, y, z], [-x, y, z]
    ].map((entry) => new THREE.Vector3(...entry));
    // Winding keeps the top face normal pointed upward.
    const indices = [
        4, 6, 5, 4, 7, 6,
        0, 1, 2, 0, 2, 3,
        0, 4, 5, 0, 5, 1,
        1, 5, 6, 1, 6, 2,
        2, 6, 7, 2, 7, 3,
        3, 7, 4, 3, 4, 0
    ];
    return { vertices, indices };
}

function sphereTriangles(radius, halfHeight = 0) {
    const longitude = 12;
    const latitude = 6;
    const vertices = [];
    for (let row = 0; row <= latitude; row++) {
        const theta = Math.PI * row / latitude;
        const y = Math.cos(theta) * radius
            + (Math.cos(theta) >= 0 ? halfHeight : -halfHeight);
        const ring = Math.sin(theta) * radius;
        for (let column = 0; column <= longitude; column++) {
            const phi = Math.PI * 2 * column / longitude;
            vertices.push(new THREE.Vector3(Math.cos(phi) * ring, y, Math.sin(phi) * ring));
        }
    }
    const indices = [];
    const stride = longitude + 1;
    for (let row = 0; row < latitude; row++) {
        for (let column = 0; column < longitude; column++) {
            const a = row * stride + column;
            const b = a + stride;
            indices.push(a, a + 1, b + 1, a, b + 1, b);
        }
    }
    return { vertices, indices };
}

function sourceGeometry(source) {
    const shape = source.shape;
    let geometry;
    if (shape.type === 'box') geometry = boxTriangles(shape);
    else if (shape.type === 'sphere') geometry = sphereTriangles(shape.radius);
    else if (shape.type === 'capsule') geometry = sphereTriangles(shape.radius, shape.halfHeight);
    else {
        geometry = {
            vertices: shape.vertices.map((entry) => vector(entry)),
            indices: [...shape.indices]
        };
    }
    const transform = source.transform;
    const matrix = new THREE.Matrix4().compose(
        vector(transform.position), quaternion(transform.rotation), vector(transform.scale, { x: 1, y: 1, z: 1 }));
    const vertices = geometry.vertices.map((entry) => entry.clone().applyMatrix4(matrix));
    const triangles = [];
    const bounds = new THREE.Box3().setFromPoints(vertices);
    for (let index = 0; index < geometry.indices.length; index += 3) {
        const a = vertices[geometry.indices[index]];
        const b = vertices[geometry.indices[index + 1]];
        const c = vertices[geometry.indices[index + 2]];
        if (!a || !b || !c) continue;
        const normal = new THREE.Triangle(a, b, c).getNormal(new THREE.Vector3());
        if (normal.lengthSq() <= EPSILON) continue;
        const triangleBounds = new THREE.Box3().setFromPoints([a, b, c]);
        triangles.push({ a, b, c, normal, bounds: triangleBounds });
    }
    return { ...source, vertices, triangles, bounds };
}

function sampleTriangleHeight(triangle, x, z) {
    if (x < triangle.bounds.min.x - EPSILON || x > triangle.bounds.max.x + EPSILON
        || z < triangle.bounds.min.z - EPSILON || z > triangle.bounds.max.z + EPSILON) return null;
    const { a, b, c } = triangle;
    const denominator = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z);
    if (Math.abs(denominator) <= EPSILON) return null;
    const wa = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / denominator;
    const wb = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / denominator;
    const wc = 1 - wa - wb;
    if (wa < -EPSILON || wb < -EPSILON || wc < -EPSILON) return null;
    return wa * a.y + wb * b.y + wc * c.y;
}

function deriveBounds(normalized, geometries) {
    if (normalized.bounds) return {
        min: vector(normalized.bounds.min),
        max: vector(normalized.bounds.max)
    };
    const bounds = new THREE.Box3();
    bounds.makeEmpty();
    for (const source of geometries) {
        if (source.enabled && source.walkable) bounds.union(source.bounds);
    }
    if (bounds.isEmpty()) {
        throw new NavigationBuildError('Navigation build has no enabled walkable source');
    }
    return bounds;
}

function sourceBlocksClearance(source, x, z, surfaceY, profile) {
    if (!source.enabled || !source.solid) return false;
    const radius = profile.agentRadius;
    if (x + radius < source.bounds.min.x || x - radius > source.bounds.max.x
        || z + radius < source.bounds.min.z || z - radius > source.bounds.max.z) return false;
    const feet = surfaceY + profile.cellHeight * 0.25;
    const head = surfaceY + profile.agentHeight;
    return source.bounds.max.y > feet + EPSILON && source.bounds.min.y < head - EPSILON;
}

function cellKey(column, row) {
    return `${column}:${row}`;
}

function nearestCell(cells, cellLookup, bounds, profile, point, maximumDistance) {
    const center = vector(point);
    const radius = Math.max(1, Math.ceil(maximumDistance / profile.cellSize));
    const baseColumn = Math.floor((center.x - bounds.min.x) / profile.cellSize);
    const baseRow = Math.floor((center.z - bounds.min.z) / profile.cellSize);
    let best = null;
    let bestDistance = maximumDistance * maximumDistance;
    for (let dz = -radius; dz <= radius; dz++) {
        for (let dx = -radius; dx <= radius; dx++) {
            const index = cellLookup.get(cellKey(baseColumn + dx, baseRow + dz));
            const cell = index === undefined ? null : cells[index];
            if (!cell) continue;
            const distance = (cell.position.x - center.x) ** 2
                + (cell.position.y - center.y) ** 2
                + (cell.position.z - center.z) ** 2;
            if (distance < bestDistance - EPSILON
                || Math.abs(distance - bestDistance) <= EPSILON && cell.id < (best?.id || Infinity)) {
                best = cell;
                bestDistance = distance;
            }
        }
    }
    return best;
}

function assertNotAborted(signal) {
    if (signal?.aborted) throw new NavigationBuildCancelledError();
}

function yieldBuild(signal) {
    assertNotAborted(signal);
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(new NavigationBuildCancelledError());
        signal?.addEventListener?.('abort', onAbort, { once: true });
        setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            try {
                assertNotAborted(signal);
                resolve();
            } catch (error) {
                reject(error);
            }
        }, 0);
    });
}

/**
 * Build bounded, cloneable navigation data from explicit collider/walkable inputs.
 * Live renderer/physics objects never enter the result.
 */
export async function buildNavigationMesh(input = {}, options = {}) {
    const signal = options.signal || null;
    assertNotAborted(signal);
    const normalized = normalizeNavigationBuildInput(input);
    const contentHash = navigationSHA256(canonicalNavigationJSON(normalized));
    const geometries = normalized.sources.map(sourceGeometry);
    const bounds = deriveBounds(normalized, geometries);
    const profile = normalized.profile;
    const width = Math.max(1, Math.ceil((bounds.max.x - bounds.min.x) / profile.cellSize));
    const depth = Math.max(1, Math.ceil((bounds.max.z - bounds.min.z) / profile.cellSize));
    const candidateCount = width * depth;
    if (candidateCount > profile.maxCells) {
        throw new NavigationBuildError(
            `Navigation cell budget exceeded (${candidateCount}/${profile.maxCells})`,
            'NAVIGATION_CELL_BUDGET'
        );
    }

    const slopeCosine = Math.cos(profile.maxSlope * Math.PI / 180);
    const candidates = new Array(candidateCount).fill(null);
    let visitedCandidates = 0;
    for (let row = 0; row < depth; row++) {
        for (let column = 0; column < width; column++) {
            assertNotAborted(signal);
            const x = bounds.min.x + (column + 0.5) * profile.cellSize;
            const z = bounds.min.z + (row + 0.5) * profile.cellSize;
            let sample = null;
            for (const source of geometries) {
                if (!source.enabled || !source.walkable) continue;
                for (const triangle of source.triangles) {
                    if (triangle.normal.y + EPSILON < slopeCosine) continue;
                    const y = sampleTriangleHeight(triangle, x, z);
                    if (y === null) continue;
                    if (!sample || y > sample.y + EPSILON
                        || Math.abs(y - sample.y) <= EPSILON
                            && codeUnitCompare(source.id, sample.sourceId) < 0) {
                        sample = {
                            y, sourceId: source.id, area: source.area, cost: source.cost,
                            normal: vectorRecord(triangle.normal)
                        };
                    }
                }
            }
            if (sample && !geometries.some((source) =>
                source.id !== sample.sourceId
                && sourceBlocksClearance(source, x, z, sample.y, profile))) {
                candidates[row * width + column] = { column, row, x, z, ...sample };
            }
            if (++visitedCandidates % NAVIGATION_BUILD_LIMITS.buildYieldInterval === 0) {
                await yieldBuild(signal);
            }
        }
    }

    const erosionCells = Math.min(
        NAVIGATION_BUILD_LIMITS.maxErosionCells,
        Math.max(0, Math.ceil(profile.agentRadius / profile.cellSize))
    );
    const accepted = new Array(candidateCount).fill(false);
    for (let index = 0; index < candidates.length; index++) {
        const candidate = candidates[index];
        if (!candidate) continue;
        let clear = true;
        for (let dz = -erosionCells; clear && dz <= erosionCells; dz++) {
            for (let dx = -erosionCells; dx <= erosionCells; dx++) {
                if (dx * dx + dz * dz > erosionCells * erosionCells) continue;
                const column = candidate.column + dx;
                const row = candidate.row + dz;
                if (column < 0 || row < 0 || column >= width || row >= depth
                    || !candidates[row * width + column]) {
                    clear = false;
                    break;
                }
            }
        }
        accepted[index] = clear;
    }

    const cells = [];
    const cellLookup = new Map();
    for (let index = 0; index < candidates.length; index++) {
        if (!accepted[index]) continue;
        const candidate = candidates[index];
        const cell = {
            id: cells.length,
            column: candidate.column,
            row: candidate.row,
            position: { x: candidate.x, y: candidate.y, z: candidate.z },
            normal: candidate.normal,
            area: candidate.area,
            cost: candidate.cost,
            sourceId: candidate.sourceId,
            neighbors: []
        };
        cellLookup.set(cellKey(cell.column, cell.row), cell.id);
        cells.push(cell);
    }
    if (!cells.length) {
        throw new NavigationBuildError(
            'Navigation build produced no traversable cells; inspect slope, clearance, and agent radius',
            'NAVIGATION_EMPTY'
        );
    }

    const neighborOffsets = profile.allowDiagonal
        ? [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]
        : [[-1, 0], [1, 0], [0, -1], [0, 1]];
    const maximumSlope = Math.tan(profile.maxSlope * Math.PI / 180);
    for (const cell of cells) {
        for (const [dx, dz] of neighborOffsets) {
            const neighborId = cellLookup.get(cellKey(cell.column + dx, cell.row + dz));
            if (neighborId === undefined) continue;
            const neighbor = cells[neighborId];
            const horizontal = profile.cellSize * Math.hypot(dx, dz);
            const vertical = Math.abs(neighbor.position.y - cell.position.y);
            if (vertical > profile.stepHeight + EPSILON
                || vertical / Math.max(horizontal, EPSILON) > maximumSlope + EPSILON) continue;
            cell.neighbors.push({
                to: neighbor.id,
                cost: horizontal * (cell.cost + neighbor.cost) / 2,
                kind: 'surface'
            });
        }
        cell.neighbors.sort((a, b) => a.to - b.to);
    }

    const installedLinks = [];
    for (const link of normalized.links) {
        if (!link.enabled) continue;
        const start = nearestCell(cells, cellLookup, bounds, profile, link.start, link.snapDistance);
        const end = nearestCell(cells, cellLookup, bounds, profile, link.end, link.snapDistance);
        if (!start || !end || start.id === end.id) {
            installedLinks.push({ id: link.id, status: 'unresolved', startCell: null, endCell: null });
            continue;
        }
        const distance = vector(start.position).distanceTo(vector(end.position));
        start.neighbors.push({
            to: end.id, cost: Math.max(EPSILON, distance * link.cost),
            kind: 'off-mesh', linkId: link.id, area: link.area
        });
        if (link.bidirectional) {
            end.neighbors.push({
                to: start.id, cost: Math.max(EPSILON, distance * link.cost),
                kind: 'off-mesh', linkId: link.id, area: link.area
            });
        }
        start.neighbors.sort((a, b) => a.to - b.to || codeUnitCompare(a.linkId || '', b.linkId || ''));
        end.neighbors.sort((a, b) => a.to - b.to || codeUnitCompare(a.linkId || '', b.linkId || ''));
        installedLinks.push({
            id: link.id,
            status: 'ready',
            startCell: start.id,
            endCell: end.id,
            bidirectional: link.bidirectional,
            area: link.area,
            cost: link.cost,
            metadata: link.metadata
        });
    }

    assertNotAborted(signal);
    return plainClone({
        version: NAVIGATION_DATA_VERSION,
        hash: contentHash,
        profile,
        bounds: { min: vectorRecord(bounds.min), max: vectorRecord(bounds.max) },
        width,
        depth,
        cells,
        links: installedLinks,
        sourceIds: normalized.sources.map(({ id }) => id),
        diagnostics: {
            candidateCells: candidateCount,
            traversableCells: cells.length,
            erodedCells: candidates.filter(Boolean).length - cells.length,
            unresolvedLinks: installedLinks.filter(({ status }) => status !== 'ready').length
        }
    }, null);
}

export function validateNavigationData(value) {
    const errors = [];
    if (!value || typeof value !== 'object') return ['Navigation data must be an object'];
    if (value.version !== NAVIGATION_DATA_VERSION) {
        errors.push(`Navigation data version must be ${NAVIGATION_DATA_VERSION}`);
    }
    if (!/^[a-f0-9]{64}$/.test(String(value.hash || ''))) {
        errors.push('Navigation data requires a SHA-256 content hash');
    }
    if (!Array.isArray(value.cells) || !value.cells.length) {
        errors.push('Navigation data requires traversable cells');
    } else if (value.cells.length > NAVIGATION_BUILD_LIMITS.maxCells) {
        errors.push(`Navigation data exceeds ${NAVIGATION_BUILD_LIMITS.maxCells} cells`);
    } else {
        const ids = new Set(value.cells.map(({ id }) => id));
        if (ids.size !== value.cells.length) errors.push('Navigation cell ids must be unique');
        for (const cell of value.cells) {
            if (!ids.has(cell.id) || !cell.position || !Array.isArray(cell.neighbors)) {
                errors.push('Navigation cells require ids, positions, and neighbor lists');
                break;
            }
            if (cell.neighbors.some(({ to }) => !ids.has(to))) {
                errors.push(`Navigation cell ${cell.id} references a missing neighbor`);
                break;
            }
        }
    }
    return errors;
}

/** Cloneable line segments for a non-pickable renderer-owned debug overlay. */
export function navigationDebugSegments(data, maximumSegments = 32768) {
    const errors = validateNavigationData(data);
    if (errors.length) throw new NavigationBuildError(errors.join('; '), 'NAVIGATION_DATA_INVALID');
    const limit = integer(maximumSegments, 32768, 0, 32768);
    const cells = new Map(data.cells.map((cell) => [cell.id, cell]));
    const segments = [];
    for (const cell of data.cells) {
        for (const edge of cell.neighbors) {
            if (segments.length >= limit) return segments;
            if (edge.kind !== 'off-mesh' && edge.to < cell.id) continue;
            const neighbor = cells.get(edge.to);
            if (!neighbor) continue;
            segments.push({
                from: { ...cell.position },
                to: { ...neighbor.position },
                kind: edge.kind || 'surface',
                area: edge.area || cell.area || 'default'
            });
        }
    }
    return segments;
}
