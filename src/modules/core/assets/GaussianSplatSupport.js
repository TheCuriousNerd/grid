// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import createSpzWorker from './createSpzWorker.js';
import * as THREE from 'three';
import {
    gaussianSplatRenderLimit,
    reduceGaussianSplatCloud,
    resolveGaussianSplatDevicePolicy
} from './GaussianSplatPolicy.js';

export const GAUSSIAN_SPLAT_FORMATS = Object.freeze([
    'ply', 'spz', 'splat', 'ksplat', 'sog', 'rad'
]);

export const CURRENT_SPZ_VERSION = 4;
export const MAX_GAUSSIAN_SPLAT_SH_DEGREE = 4;
// Spark draws every Gaussian asset through one transparent renderer at the
// scene root. Its object-space center therefore cannot participate in Three's
// ordinary transparent-object distance sort. Draw the internally sorted
// splats before authorable transparent surfaces (whose renderOrder bottoms
// out at -10,000), then let the shared depth buffer order media, particles,
// DOM punches, and other scene fragments per pixel.
export const GAUSSIAN_SPLAT_RENDER_ORDER = -10_001;

const GAUSSIAN_SPLAT_FORMAT_SET = new Set(GAUSSIAN_SPLAT_FORMATS);
const EXPLICIT_SPLAT_FORMAT_SET = new Set(['spz', 'splat', 'ksplat', 'sog', 'rad']);
const PLY_HEADER_MAX_BYTES = 256 * 1024;
const SPZ_HEADER_BYTES = 32;
const SPZ_MAGIC = 0x5053474e; // file bytes spell NGSP
const SH_C0 = 0.28209479177387814;
const SPLAT_BUILD_BATCH = 32768;
const SPZ_MIME_FORMATS = new Map([
    ['model/vnd.spz', 'spz'],
    ['model/spz', 'spz'],
    ['application/vnd.spz', 'spz'],
    ['application/x-spz', 'spz'],
    ['model/vnd.gaussian-splat', 'splat'],
    ['model/splat', 'splat'],
    ['application/x-splat', 'splat'],
    ['model/vnd.ksplat', 'ksplat'],
    ['application/x-ksplat', 'ksplat'],
    ['model/vnd.sog', 'sog'],
    ['application/x-sog', 'sog'],
    ['model/vnd.rad', 'rad'],
    ['application/x-rad', 'rad']
]);

let sparkModulePromise = null;
let spzModulePromise = null;

function loadSpark() {
    if (!sparkModulePromise) sparkModulePromise = import('@sparkjsdev/spark');
    return sparkModulePromise;
}

function loadSpz() {
    if (!spzModulePromise) {
        spzModulePromise = import('../../../../packages/spz/decoder.js').then(({ default: createSpzModule }) =>
            createSpzModule());
    }
    return spzModulePromise;
}

function cleanMimeType(value = '') {
    return String(value || '').split(';', 1)[0].trim().toLowerCase();
}

function extensionOf(filename = '') {
    const clean = String(filename || '').split(/[?#]/, 1)[0];
    const dot = clean.lastIndexOf('.');
    return dot >= 0 ? clean.slice(dot + 1).toLowerCase() : '';
}

function assetName(blob, meta = {}) {
    return String(meta.name || meta.filename || blob?.name || '');
}

function metadataFormat(blob, meta = {}) {
    const explicit = String(meta.format || '').trim().toLowerCase().replace(/^\./, '');
    if (GAUSSIAN_SPLAT_FORMAT_SET.has(explicit)) return explicit;
    if (SPZ_MIME_FORMATS.has(explicit)) return SPZ_MIME_FORMATS.get(explicit);
    const extension = extensionOf(assetName(blob, meta));
    if (GAUSSIAN_SPLAT_FORMAT_SET.has(extension)) return extension;
    return SPZ_MIME_FORMATS.get(cleanMimeType(meta.mimeType || meta.type || blob?.type)) || null;
}

function finiteCount(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function parsePlyHeader(header) {
    const end = header.search(/(?:^|\r?\n)end_header(?:\r?\n|$)/i);
    if (!/^ply(?:\r?\n)/i.test(header) || end < 0) return null;

    const elements = new Map();
    let current = null;
    for (const rawLine of header.slice(0, end).split(/\r?\n/)) {
        const line = rawLine.trim();
        let match = /^element\s+(\S+)\s+(\d+)$/i.exec(line);
        if (match) {
            current = {
                name: match[1].toLowerCase(),
                count: finiteCount(Number(match[2])),
                properties: new Set()
            };
            elements.set(current.name, current);
            continue;
        }
        match = /^property\s+(?:list\s+\S+\s+\S+|\S+)\s+(\S+)$/i.exec(line);
        if (match && current) current.properties.add(match[1].toLowerCase());
    }

    const vertex = elements.get('vertex');
    if (!vertex) return { gaussian: false, splatCount: null, shDegree: 0 };
    const properties = vertex.properties;
    const has = (...names) => names.every((name) => properties.has(name));
    const standard = has('x', 'y', 'z', 'scale_0', 'scale_1', 'scale_2',
        'rot_0', 'rot_1', 'rot_2', 'rot_3', 'f_dc_0', 'f_dc_1', 'f_dc_2');
    const compressed = elements.has('chunk')
        && has('packed_position', 'packed_rotation', 'packed_scale', 'packed_color');
    if (!standard && !compressed) {
        return { gaussian: false, splatCount: vertex.count, shDegree: 0 };
    }

    const shProperties = elements.get('sh')?.properties || properties;
    let rest = 0;
    while (shProperties.has(`f_rest_${rest}`)) rest++;
    const shDegree = new Map([[0, 0], [9, 1], [24, 2], [45, 3], [72, 4]]).get(rest) ?? null;
    return {
        gaussian: true,
        splatCount: vertex.count,
        shDegree,
        compressed
    };
}

async function inspectPly(blob) {
    if (!blob?.slice) return null;
    const header = await blob.slice(0, PLY_HEADER_MAX_BYTES).text();
    return parsePlyHeader(header);
}

export function inspectSpzHeader(bytes) {
    const viewBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    if (viewBytes.length >= 2 && viewBytes[0] === 0x1f && viewBytes[1] === 0x8b) {
        return { validSignature: true, legacy: true, version: null, splatCount: null, shDegree: null };
    }
    if (viewBytes.byteLength < 16) {
        return { validSignature: false, legacy: false, version: null, splatCount: null, shDegree: null };
    }
    const view = new DataView(viewBytes.buffer, viewBytes.byteOffset, viewBytes.byteLength);
    if (view.getUint32(0, true) !== SPZ_MAGIC) {
        return { validSignature: false, legacy: false, version: null, splatCount: null, shDegree: null };
    }
    return {
        validSignature: true,
        legacy: false,
        version: view.getUint32(4, true),
        splatCount: finiteCount(view.getUint32(8, true)),
        shDegree: view.getUint8(12),
        fractionalBits: view.getUint8(13),
        flags: view.getUint8(14),
        numStreams: viewBytes.byteLength >= SPZ_HEADER_BYTES ? view.getUint8(15) : null,
        tocByteOffset: viewBytes.byteLength >= SPZ_HEADER_BYTES ? view.getUint32(16, true) : null
    };
}

export async function inspectGaussianSplatAsset(blob, meta = {}) {
    const format = metadataFormat(blob, meta);
    if (!format) return { isGaussianSplat: false, format: null, splatCount: null };

    if (format === 'ply') {
        const ply = await inspectPly(blob);
        return {
            isGaussianSplat: ply?.gaussian === true,
            format,
            splatCount: ply?.splatCount ?? null,
            shDegree: ply?.shDegree ?? null,
            compressed: ply?.compressed === true
        };
    }

    if (format === 'spz') {
        const bytes = new Uint8Array(await blob.slice(0, SPZ_HEADER_BYTES).arrayBuffer());
        const header = inspectSpzHeader(bytes);
        return {
            isGaussianSplat: true,
            format,
            splatCount: header.splatCount,
            shDegree: header.shDegree,
            spzVersion: header.version,
            legacySpz: header.legacy,
            validSignature: header.validSignature
        };
    }

    const size = finiteCount(blob?.size);
    return {
        isGaussianSplat: EXPLICIT_SPLAT_FORMAT_SET.has(format),
        format,
        // The canonical .splat record is exactly 32 bytes. Other containers
        // carry their count in format-specific metadata decoded by Spark.
        splatCount: format === 'splat' && size !== null && size % 32 === 0
            ? size / 32
            : null,
        shDegree: format === 'splat' ? 0 : null
    };
}

export async function isGaussianSplatModelAsset(blob, meta = {}) {
    return (await inspectGaussianSplatAsset(blob, meta)).isGaussianSplat;
}

function budgetError(name, count, limit) {
    return new Error(
        `${name || 'This Gaussian splat'} has ${count.toLocaleString()} splats; `
        + `the in-space limit is ${limit.toLocaleString()}`
    );
}

function enforceSplatBudget(name, count, configuredLimit) {
    const limit = Number(configuredLimit);
    if (Number.isFinite(limit) && limit >= 0 && count > Math.floor(limit)) {
        throw budgetError(name, count, Math.floor(limit));
    }
}

function splatDevicePolicy(meta = {}) {
    const configured = meta.gaussianSplatDevicePolicy || {};
    return resolveGaussianSplatDevicePolicy({
        ...configured,
        navigatorRef: configured.navigatorRef ?? meta.navigatorRef
    });
}

function deviceBudgetError(name, count, limit) {
    const error = new Error(
        `${name || 'This Gaussian splat'} has ${count.toLocaleString()} splats, `
        + `which is too large for a safe preview on this device without LOD; `
        + `use a precomputed-LOD asset or reduce it below ${limit.toLocaleString()} splats`
    );
    error.code = 'GAUSSIAN_SPLAT_DEVICE_BUDGET';
    error.splatCount = count;
    error.renderLimit = limit;
    return error;
}

function abortError() {
    if (typeof DOMException === 'function') return new DOMException('Gaussian splat loading was cancelled', 'AbortError');
    const error = new Error('Gaussian splat loading was cancelled');
    error.name = 'AbortError';
    return error;
}

async function decodeSpzOnMain(bytes, devicePolicy) {
    const spz = await loadSpz();
    if (Number(spz.LATEST_SPZ_HEADER_VERSION) < CURRENT_SPZ_VERSION) {
        throw new Error('The installed SPZ decoder does not support current SPZ files');
    }
    let cloud = spz.loadSpzFromBuffer(bytes, { to: spz.CoordinateSystem.RUB });
    const renderLimit = gaussianSplatRenderLimit(cloud?.shDegree, devicePolicy);
    if (Number.isFinite(renderLimit) && Number(cloud?.numPoints) > renderLimit) {
        cloud = reduceGaussianSplatCloud(cloud, renderLimit);
    }
    return cloud;
}

function decodeSpzInWorker(buffer, signal, devicePolicy) {
    return new Promise((resolve, reject) => {
        const worker = createSpzWorker();
        let settled = false;
        const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener?.('abort', onAbort);
            worker.terminate();
            callback(value);
        };
        const onAbort = () => finish(reject, abortError());
        signal?.addEventListener?.('abort', onAbort, { once: true });
        worker.addEventListener('message', (event) => {
            if (event.data?.error) {
                const error = new Error(event.data.error.message || 'SPZ decoding failed');
                error.name = event.data.error.name || 'Error';
                error.stack = event.data.error.stack || error.stack;
                finish(reject, error);
            } else {
                finish(resolve, event.data?.cloud);
            }
        });
        worker.addEventListener('error', (event) => {
            finish(reject, event.error || new Error(event.message || 'SPZ decoding worker failed'));
        });
        if (signal?.aborted) {
            onAbort();
            return;
        }
        worker.postMessage({
            bytes: buffer,
            devicePolicy: {
                constrained: devicePolicy.constrained,
                maxWorkingSetBytes: devicePolicy.maxWorkingSetBytes
            }
        }, [buffer]);
    });
}

async function decodeSpz(bytes, signal, devicePolicy) {
    if (signal?.aborted) throw abortError();
    if (typeof Worker === 'function') {
        const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? bytes.buffer
            : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        return await decodeSpzInWorker(buffer, signal, devicePolicy);
    }
    return await decodeSpzOnMain(bytes, devicePolicy);
}

function validateSpzCloud(cloud) {
    const count = finiteCount(cloud?.numPoints);
    const shDegree = finiteCount(cloud?.shDegree);
    if (count === null || !count) throw new Error('The SPZ file contains no Gaussian splats');
    if (shDegree === null || shDegree > MAX_GAUSSIAN_SPLAT_SH_DEGREE) {
        throw new Error(`Unsupported SPZ spherical-harmonics degree: ${cloud?.shDegree}`);
    }
    const requireLength = (value, length, label) => {
        if (!(value instanceof Float32Array) || value.length !== length) {
            throw new Error(`The SPZ file has invalid ${label} data`);
        }
    };
    requireLength(cloud.positions, count * 3, 'position');
    requireLength(cloud.scales, count * 3, 'scale');
    requireLength(cloud.rotations, count * 4, 'rotation');
    requireLength(cloud.alphas, count, 'opacity');
    requireLength(cloud.colors, count * 3, 'color');
    const shStride = (((shDegree + 1) ** 2) - 1) * 3;
    requireLength(cloud.sh, count * shStride, 'spherical-harmonics');
    return { count, shDegree, shStride };
}

function sigmoid(value) {
    if (value >= 0) return 1 / (1 + Math.exp(-value));
    const exponential = Math.exp(value);
    return exponential / (1 + exponential);
}

function yieldForSplatBuild() {
    return typeof document === 'object'
        ? new Promise((resolve) => setTimeout(resolve, 0))
        : Promise.resolve();
}

const GRID_DEFINE_EXT_SH4 = `
vec3 gridEvaluateExtSH4(uvec4 packedA, uvec4 packedB, uvec4 packedC, vec3 viewDir) {
    vec3 sh4_0 = decodeExtRgb(packedA.x);
    vec3 sh4_1 = decodeExtRgb(packedA.y);
    vec3 sh4_2 = decodeExtRgb(packedA.z);
    vec3 sh4_3 = decodeExtRgb(packedA.w);
    vec3 sh4_4 = decodeExtRgb(packedB.x);
    vec3 sh4_5 = decodeExtRgb(packedB.y);
    vec3 sh4_6 = decodeExtRgb(packedB.z);
    vec3 sh4_7 = decodeExtRgb(packedB.w);
    vec3 sh4_8 = decodeExtRgb(packedC.x);

    float x = viewDir.x;
    float y = viewDir.y;
    float z = viewDir.z;
    float z2 = z * z;
    float fC1 = x * x - y * y;
    float fS1 = 2.0 * x * y;
    float fC2 = x * fC1 - y * fS1;
    float fS2 = x * fS1 + y * fC1;
    float fC3 = x * fC2 - y * fS2;
    float fS3 = x * fS2 + y * fC2;
    float pSH6 = 0.9461746957575601 * z2 - 0.3153915652525201;
    float pSH12 = z * (1.865881662950577 * z2 - 1.119528997770346);
    float fTmp0D = z * (-4.683325804901025 * z2 + 2.007139630671868);
    float fTmp1C = 3.31161143515146 * z2 - 0.47308734787878;
    float fTmp2B = -1.770130769779931 * z;

    return sh4_0 * (0.6258357354491763 * fS3)
        + sh4_1 * (fTmp2B * fS2)
        + sh4_2 * (fTmp1C * fS1)
        + sh4_3 * (fTmp0D * y)
        + sh4_4 * (1.984313483298443 * z * pSH12 - 1.006230589874905 * pSH6)
        + sh4_5 * (fTmp0D * x)
        + sh4_6 * (fTmp1C * fC1)
        + sh4_7 * (fTmp2B * fC2)
        + sh4_8 * (0.6258357354491763 * fC3);
}
`;

function applySafariSafeExtSplatRead(dyno, gsplat) {
    const pending = [gsplat];
    const visited = new Set();
    while (pending.length) {
        const value = pending.pop();
        const node = value?.dyno || value;
        if (!node || typeof node !== 'object' || visited.has(node)) continue;
        visited.add(node);
        if (node instanceof dyno.ReadExtSplat) {
            node.globals = () => [dyno.defineGsplat, dyno.defineExtSplats];
            node.statements = ({ inputs, outputs }) => [
                `${outputs.gsplat}.flags = 0u;`,
                `if ((${inputs.index} >= 0) && (${inputs.index} < ${inputs.extSplats}.numSplats)) {`,
                `    ivec3 coord = splatTexCoord(${inputs.index});`,
                `    uvec4 packed1 = texelFetch(${inputs.extSplats}.textureArray1, coord, 0);`,
                `    uvec4 packed2 = texelFetch(${inputs.extSplats}.textureArray2, coord, 0);`,
                '    vec3 center;',
                '    vec3 scales;',
                '    vec4 quaternion;',
                '    vec4 rgba;',
                '    unpackSplatExt(packed1, packed2, center, scales, quaternion, rgba);',
                `    ${outputs.gsplat}.center = center;`,
                `    ${outputs.gsplat}.scales = scales;`,
                `    ${outputs.gsplat}.quaternion = quaternion;`,
                `    ${outputs.gsplat}.rgba = rgba;`,
                `    ${outputs.gsplat}.flags = all(equal(scales, vec3(0.0))) ? 0u : GSPLAT_FLAG_ACTIVE;`,
                `    ${outputs.gsplat}.index = ${inputs.index};`,
                '}'
            ];
            return true;
        }
        for (const input of Object.values(node.inputs || {})) {
            if (input && typeof input === 'object') pending.push(input);
        }
    }
    return false;
}

function createSpzExtSplatsClass(spark) {
    const { ExtSplats, dyno, utils } = spark;
    return class GridSpzExtSplats extends ExtSplats {
        getNumSh() {
            return this.extra.gridSh4A && this.extra.gridSh4B && this.extra.gridSh4C
                ? 4
                : super.getNumSh();
        }

        _ensureGridSh4Textures() {
            const create = (array, key) => {
                const { width, height, depth } = utils.getTextureSize(array.length / 4);
                const texture = new THREE.DataArrayTexture(array, width, height, depth);
                texture.format = THREE.RGBAIntegerFormat;
                texture.type = THREE.UnsignedIntType;
                texture.internalFormat = 'RGBA32UI';
                texture.needsUpdate = true;
                return new dyno.DynoUsampler2DArray({ value: texture, key });
            };
            this.extra.gridSh4TextureA ||= create(this.extra.gridSh4A, 'gridSh4A');
            this.extra.gridSh4TextureB ||= create(this.extra.gridSh4B, 'gridSh4B');
            this.extra.gridSh4TextureC ||= create(this.extra.gridSh4C, 'gridSh4C');
            return {
                a: this.extra.gridSh4TextureA,
                b: this.extra.gridSh4TextureB,
                c: this.extra.gridSh4TextureC
            };
        }

        fetchSplat({ index, viewOrigin }) {
            let gsplat = super.fetchSplat({ index, viewOrigin });
            // Safari 27 beta's ANGLE/Metal translator rejects multiple out
            // parameters aimed directly at members of a struct. Decode into
            // locals first, then assign the fields until WebKit 319298 reaches
            // every supported Safari build.
            applySafariSafeExtSplatRead(dyno, gsplat);
            if (!viewOrigin || this.maxSh < 4 || this.getNumSh() < 4) return gsplat;
            const center = dyno.splitGsplat(gsplat).outputs.center;
            const viewDir = dyno.normalize(dyno.sub(center, viewOrigin));
            const coord = dyno.splatTexCoord(index);
            const textures = this._ensureGridSh4Textures();
            const sh4 = new dyno.Dyno({
                inTypes: {
                    coord: 'ivec3',
                    viewDir: 'vec3',
                    textureA: 'usampler2DArray',
                    textureB: 'usampler2DArray',
                    textureC: 'usampler2DArray'
                },
                outTypes: { rgb: 'vec3' },
                inputs: {
                    coord,
                    viewDir,
                    textureA: textures.a,
                    textureB: textures.b,
                    textureC: textures.c
                },
                globals: () => [GRID_DEFINE_EXT_SH4],
                statements: ({ inputs, outputs }) => [
                    `${outputs.rgb} = gridEvaluateExtSH4(`
                    + `texelFetch(${inputs.textureA}, ${inputs.coord}, 0), `
                    + `texelFetch(${inputs.textureB}, ${inputs.coord}, 0), `
                    + `texelFetch(${inputs.textureC}, ${inputs.coord}, 0), `
                    + `${inputs.viewDir});`
                ]
            }).outputs.rgb;
            const rgb = dyno.add(dyno.splitGsplat(gsplat).outputs.rgb, sh4);
            gsplat = dyno.combineGsplat({ gsplat, rgb });
            return gsplat;
        }
    };
}

async function createSpzSplatMesh(cloud, info, meta) {
    const spark = await loadSpark();
    const { count, shDegree, shStride } = validateSpzCloud(cloud);
    const sourceCount = finiteCount(cloud.sourceNumPoints) || count;
    enforceSplatBudget(assetName(null, meta), sourceCount, meta.maxSplats);

    const { maxSplats } = spark.utils.getTextureSize(count);
    const extArrays = [
        new Uint32Array(maxSplats * 4),
        new Uint32Array(maxSplats * 4)
    ];
    const extra = {};
    if (shDegree >= 1) extra.sh1 = new Uint32Array(maxSplats * 4);
    if (shDegree >= 2) extra.sh2 = new Uint32Array(maxSplats * 4);
    if (shDegree >= 3) {
        extra.sh3a = new Uint32Array(maxSplats * 4);
        extra.sh3b = new Uint32Array(maxSplats * 4);
    }
    if (shDegree >= 4) {
        extra.gridSh4A = new Uint32Array(maxSplats * 4);
        extra.gridSh4B = new Uint32Array(maxSplats * 4);
        extra.gridSh4C = new Uint32Array(maxSplats * 4);
    }

    const sh1 = new Float32Array(9);
    const sh2 = new Float32Array(15);
    const sh3 = new Float32Array(21);
    for (let index = 0; index < count; index++) {
        const i3 = index * 3;
        const i4 = index * 4;
        spark.utils.encodeExtSplat(
            extArrays,
            index,
            cloud.positions[i3], cloud.positions[i3 + 1], cloud.positions[i3 + 2],
            Math.exp(cloud.scales[i3]),
            Math.exp(cloud.scales[i3 + 1]),
            Math.exp(cloud.scales[i3 + 2]),
            cloud.rotations[i4], cloud.rotations[i4 + 1],
            cloud.rotations[i4 + 2], cloud.rotations[i4 + 3],
            sigmoid(cloud.alphas[index]),
            0.5 + SH_C0 * cloud.colors[i3],
            0.5 + SH_C0 * cloud.colors[i3 + 1],
            0.5 + SH_C0 * cloud.colors[i3 + 2]
        );

        const shBase = index * shStride;
        if (shDegree >= 1) sh1.set(cloud.sh.subarray(shBase, shBase + 9));
        if (shDegree >= 2) sh2.set(cloud.sh.subarray(shBase + 9, shBase + 24));
        if (shDegree === 1) {
            spark.utils.encodeExtSh1Rgb(extra.sh1, index, sh1);
        } else if (shDegree >= 2) {
            spark.utils.encodeExtSh12Rgb(extra.sh1, extra.sh2, index, sh1, sh2);
        }
        if (shDegree >= 3) {
            sh3.set(cloud.sh.subarray(shBase + 24, shBase + 45));
            spark.utils.encodeExt3Rgb(extra.sh3a, extra.sh3b, index, sh3);
        }
        if (shDegree >= 4) {
            for (let coefficient = 0; coefficient < 9; coefficient++) {
                const source = shBase + 45 + coefficient * 3;
                const encoded = spark.utils.encodeExtRgb(
                    cloud.sh[source], cloud.sh[source + 1], cloud.sh[source + 2]);
                if (coefficient < 4) extra.gridSh4A[index * 4 + coefficient] = encoded;
                else if (coefficient < 8) extra.gridSh4B[index * 4 + coefficient - 4] = encoded;
                else extra.gridSh4C[index * 4] = encoded;
            }
        }
        if (index > 0 && index % SPLAT_BUILD_BATCH === 0) {
            if (meta.signal?.aborted) throw abortError();
            await yieldForSplatBuild();
        }
    }

    const SpzExtSplats = createSpzExtSplatsClass(spark);
    const source = new SpzExtSplats({ extArrays, numSplats: count, extra });
    const mesh = new spark.SplatMesh({
        extSplats: source,
        editable: false,
        raycastable: true
    });
    try {
        await mesh.initialized;
        mesh.maxSh = shDegree;
        mesh.updateGenerator();
        return markGaussianSplatModel(mesh, {
            format: 'spz',
            splatCount: sourceCount,
            renderedSplatCount: count,
            mobileOptimized: count < sourceCount,
            shDegree,
            antialiased: cloud.antialiased === true,
            spzVersion: info.spzVersion,
            coordinateSystem: 'RUB'
        }, meta);
    } catch (error) {
        mesh.dispose?.();
        throw error;
    }
}

function markGaussianSplatModel(model, details, meta = {}) {
    if (!model.userData || typeof model.userData !== 'object') model.userData = {};
    model.userData.gridGaussianSplat = {
        format: details.format,
        splatCount: finiteCount(details.splatCount) || 0,
        renderedSplatCount: finiteCount(details.renderedSplatCount)
            ?? finiteCount(details.splatCount)
            ?? 0,
        mobileOptimized: details.mobileOptimized === true,
        lod: details.lod === true,
        shDegree: finiteCount(details.shDegree) || 0,
        antialiased: details.antialiased === true,
        spzVersion: finiteCount(details.spzVersion),
        coordinateSystem: details.coordinateSystem || null
    };
    model.name = String(meta.name || meta.filename || model.name || `Gaussian splat (${details.format})`);
    return model;
}

export function resolveDecodedNativeSplatState(
    mesh,
    info = {},
    devicePolicy = {},
    { requestedMobileLod = false } = {}
) {
    const sourceCountFromHeader = finiteCount(info.splatCount);
    const lodSplats = mesh?.splats?.lodSplats;
    const baseCount = finiteCount(mesh?.splats?.getNumSplats?.() ?? mesh?.numSplats) || 0;
    // LOD-only formats intentionally leave their non-LOD source empty. The
    // LOD source is the actual decoded/renderable data in that case.
    const decodedCount = baseCount
        || finiteCount(lodSplats?.getNumSplats?.())
        || 0;
    const sourceCount = sourceCountFromHeader ?? decodedCount;
    const shDegree = finiteCount(info.shDegree)
        ?? finiteCount(lodSplats?.getNumSh?.())
        ?? finiteCount(mesh?.splats?.getNumSh?.())
        ?? 0;
    const renderLimit = gaussianSplatRenderLimit(shDegree, devicePolicy);
    const hasDecodedLod = !!lodSplats;
    return {
        sourceCountFromHeader,
        sourceCount,
        decodedCount,
        shDegree,
        renderLimit,
        hasDecodedLod,
        exceedsDeviceBudget: devicePolicy.constrained
            && sourceCountFromHeader === null
            && !hasDecodedLod
            && sourceCount > renderLimit,
        mobileOptimized: devicePolicy.constrained
            && (requestedMobileLod || hasDecodedLod)
    };
}

async function createNativeSplatMesh(blob, info, meta) {
    const spark = await loadSpark();
    const devicePolicy = splatDevicePolicy(meta);
    const sourceCountFromHeader = finiteCount(info.splatCount);
    const renderLimit = gaussianSplatRenderLimit(info.shDegree ?? 4, devicePolicy);
    const useMobileLod = devicePolicy.constrained
        && sourceCountFromHeader !== null
        && sourceCountFromHeader > renderLimit;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (meta.signal?.aborted) throw abortError();
    const mesh = new spark.SplatMesh({
        fileBytes: bytes,
        fileName: assetName(blob, meta) || `model.${info.format}`,
        editable: false,
        raycastable: true,
        // Build compact LOD in Spark's decoder worker for known oversized
        // mobile sources. Keeping nonLod false avoids retaining a second full
        // source beside the LOD tree on the main thread.
        lod: useMobileLod ? true : undefined,
        nonLod: useMobileLod ? false : undefined,
        lodAbove: useMobileLod ? renderLimit : undefined,
        enableLod: useMobileLod ? true : undefined
    });
    try {
        await mesh.initialized;
        const decoded = resolveDecodedNativeSplatState(
            mesh,
            info,
            devicePolicy,
            { requestedMobileLod: useMobileLod }
        );
        const { sourceCount, decodedCount, shDegree } = decoded;
        if (!sourceCount) throw new Error('The file contains no Gaussian splats');
        enforceSplatBudget(assetName(blob, meta), sourceCount, meta.maxSplats);
        if (decoded.exceedsDeviceBudget) {
            throw deviceBudgetError(
                assetName(blob, meta), sourceCount, decoded.renderLimit);
        }
        return markGaussianSplatModel(mesh, {
            format: info.format,
            splatCount: sourceCount,
            renderedSplatCount: decodedCount,
            mobileOptimized: decoded.mobileOptimized,
            lod: decoded.hasDecodedLod,
            shDegree,
            antialiased: false,
            coordinateSystem: info.format === 'ply' ? 'RDF' : null
        }, meta);
    } catch (error) {
        mesh.dispose?.();
        throw error;
    }
}

export async function parseGaussianSplatAsset(blob, meta = {}, inspection = null) {
    if (!blob || typeof blob.arrayBuffer !== 'function') {
        throw new TypeError('A Gaussian splat Blob is required');
    }
    const info = inspection || await inspectGaussianSplatAsset(blob, meta);
    if (!info.isGaussianSplat) throw new Error('This file is not a Gaussian splat');
    enforceSplatBudget(assetName(blob, meta), info.splatCount, meta.maxSplats);

    if (info.format === 'spz') {
        const devicePolicy = splatDevicePolicy(meta);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const cloud = await decodeSpz(bytes, meta.signal, devicePolicy);
        return await createSpzSplatMesh(cloud, info, meta);
    }
    return await createNativeSplatMesh(blob, info, meta);
}

export function isGaussianSplatModel(model) {
    return !!model?.userData?.gridGaussianSplat;
}

export function gaussianSplatCount(model) {
    const marked = finiteCount(model?.userData?.gridGaussianSplat?.splatCount);
    if (marked !== null) return marked;
    return finiteCount(model?.splats?.getNumSplats?.() ?? model?.numSplats) || 0;
}

export function setGaussianSplatOpacity(root, opacity) {
    const value = THREE.MathUtils.clamp(Number(opacity) || 0, 0, 1);
    let changed = 0;
    root?.traverse?.((object) => {
        if (!isGaussianSplatModel(object)) return;
        object.opacity = value;
        changed++;
    });
    return changed;
}

// Grid loads non-editable sources. Spark walks every splat to compute
// extents, so keep the local box for the lifetime of that source only.
const localSplatBounds = new WeakMap();

// Callers own traversal and matrix updates. A splat's renderer geometry
// never represents its footprint, even when its bounds are still empty.
export function expandGaussianSplatNodeBounds(object, target, scratch) {
    if (!isGaussianSplatModel(object)) return false;
    let local = localSplatBounds.get(object);
    if (!local) {
        local = object.getBoundingBox?.(false)?.clone?.();
        if (!local || local.isEmpty()) return true;
        localSplatBounds.set(object, local);
    }
    target.union(scratch.copy(local).applyMatrix4(object.matrixWorld));
    return true;
}

export function expandGaussianSplatBounds(root, target = new THREE.Box3()) {
    root?.updateWorldMatrix?.(true, true);
    const scratch = new THREE.Box3();
    root?.traverse?.(object => expandGaussianSplatNodeBounds(object, target, scratch));
    return target;
}

export function disposeGaussianSplatModels(root) {
    const disposed = new Set();
    root?.traverse?.((object) => {
        if (!isGaussianSplatModel(object) || disposed.has(object)) return;
        disposed.add(object);
        object.dispose?.();
    });
    return disposed.size;
}

export async function createGaussianSplatRenderer(renderer, options = {}) {
    if (!renderer) throw new TypeError('A Three.js renderer is required');
    const { SparkRenderer } = await loadSpark();
    const {
        renderOrder = GAUSSIAN_SPLAT_RENDER_ORDER,
        devicePolicy: configuredDevicePolicy = {},
        navigatorRef,
        ...sparkOptions
    } = options;
    const devicePolicy = resolveGaussianSplatDevicePolicy({
        ...configuredDevicePolicy,
        navigatorRef: configuredDevicePolicy.navigatorRef ?? navigatorRef
    });
    // SH3 is the common high-quality case and gives the shared mobile LOD
    // target enough headroom for decoder/source memory around the accumulator.
    const mobileLodSplatCount = gaussianSplatRenderLimit(3, devicePolicy);
    const splatRenderer = new SparkRenderer({
        // Preserve large-coordinate and HDR splats through the shared
        // accumulator on desktop. iOS uses Spark's compact accumulator to
        // avoid retaining the considerably larger extended render target.
        accumExtSplats: devicePolicy.accumExtSplats,
        enable2DGS: true,
        enableLod: true,
        lodSplatCount: devicePolicy.constrained ? mobileLodSplatCount : undefined,
        ...sparkOptions,
        // Spark defaults to depth testing without writing. That leaves every
        // later transparent draw (particles, alpha media, labels) unable to
        // tell whether it is in front of or behind the radiance field. The
        // shared pass is rendered first and writes its surviving fragments so
        // those later draws use the same per-pixel Z contract as opaque scene
        // geometry and placed-window punches. Keep this contract after caller
        // options so an incidental Spark tuning change cannot disable it.
        renderer,
        transparent: true,
        depthTest: true,
        depthWrite: true
    });
    splatRenderer.renderOrder = Number.isFinite(Number(renderOrder))
        ? Number(renderOrder)
        : GAUSSIAN_SPLAT_RENDER_ORDER;
    splatRenderer.userData.gridGaussianSplatDevicePolicy = {
        constrained: devicePolicy.constrained,
        accumExtSplats: splatRenderer.accumExtSplats,
        lodSplatCount: devicePolicy.constrained
            ? splatRenderer.lodSplatCount
            : null
    };
    return splatRenderer;
}
