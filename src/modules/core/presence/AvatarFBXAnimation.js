// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { EMOTE_FBX_LIBRARY_LIMIT } from '../../../../shared/avatar-emotes.js';
import { inflateBounded, validateFBX } from './AvatarFBXValidation.js';
import { retargetHumanoidMotion } from './AvatarHumanoidMotion.js';

const decoder = new TextDecoder('utf-8', { fatal: true });
const magic = 'Kaydara FBX Binary  \0\x1a\0';
const objectTypes = new Set(['Model', 'AnimationStack', 'AnimationLayer', 'AnimationCurveNode', 'AnimationCurve']);
const transforms = new Set(['Lcl Translation', 'Lcl Rotation', 'Lcl Scaling', 'PreRotation', 'PostRotation',
    'RotationOrder', 'InheritType', 'RotationOffset', 'RotationPivot', 'ScalingOffset', 'ScalingPivot']);
const unsafe = new Set(['__proto__', 'prototype', 'constructor']);
const cleanName = value => String(value || '').split('\0')[0].replace(/^\w+::/, '');
const node = (name, props = [], children = []) => ({ name, props, children });

// Only retain skeletal transforms, take metadata, curves and their connections.
// In particular, binary mesh/image arrays are skipped by offset, never inflated.
function readTree(bytes) {
    const raw = new Uint8Array(bytes), roots = [];
    let nodes = 0, values = 0;
    const keep = (name, parent) => !parent ? ['Objects', 'Connections', 'GlobalSettings'].includes(name)
        : parent === 'Objects' ? objectTypes.has(name)
            : parent === 'Connections' ? name === 'C'
                : parent === 'AnimationCurve' ? ['KeyTime', 'KeyValueFloat'].includes(name)
                    : ['Model', 'AnimationStack', 'GlobalSettings'].includes(parent) ? name === 'Properties70'
                        : parent === 'Properties70' ? name === 'P' : false;
    const budget = (length, name) => {
        if (!Number.isSafeInteger(length) || length < 0 || length > 14401 || (values += length) > 16_000_000) {
            throw new Error(`FBX exceeds the animation keyframe budget (${name}).`);
        }
    };
    const check = name => {
        if (++nodes > 500_000 || unsafe.has(name)) throw new Error('Invalid or oversized FBX hierarchy.');
    };
    if (raw.length >= 27 && raw.subarray(0, 23).every((v, i) => v === magic.charCodeAt(i))) {
        const view = new DataView(bytes), version = view.getUint32(23, true), wide = version >= 7500, header = wide ? 25 : 13;
        if (version < 6400 || version > 7700) throw new Error('Unsupported binary FBX version.');
        const sizeAt = at => {
            const n = wide ? Number(view.getBigUint64(at, true)) : view.getUint32(at, true);
            if (!Number.isSafeInteger(n)) throw new Error('Invalid FBX offset.');
            return n;
        };
        const read = (at, bound, parent, output, depth = 0) => {
            if (at + header > bound || depth > 64) throw new Error('Invalid FBX hierarchy.');
            const end = sizeAt(at), count = sizeAt(at + (wide ? 8 : 4)), size = sizeAt(at + (wide ? 16 : 8));
            if (!end) {
                if (count || size || raw[at + header - 1]) throw new Error('Invalid FBX terminator.');
                return at + header;
            }
            const nameLength = raw[at + header - 1];
            let cursor = at + header + nameLength;
            if (end > bound || end < cursor || count > 1024 || cursor + size > end) throw new Error('Invalid FBX node bounds.');
            const name = decoder.decode(raw.subarray(at + header, cursor)); check(name);
            if (!keep(name, parent)) return end;
            const item = node(name), propertyEnd = cursor + size; output.push(item);
            const requireBytes = n => { if (cursor + n > propertyEnd) throw new Error('Truncated FBX property.'); };
            for (let i = 0; i < count; i++) {
                requireBytes(1); const type = String.fromCharCode(raw[cursor++]);
                const width = { C: 1, Y: 2, I: 4, F: 4, D: 8, L: 8 }[type];
                if (width) {
                    requireBytes(width);
                    const value = type === 'L' ? Number(view.getBigInt64(cursor, true)) : type === 'D' ? view.getFloat64(cursor, true)
                        : type === 'F' ? view.getFloat32(cursor, true) : type === 'I' ? view.getInt32(cursor, true)
                            : type === 'Y' ? view.getInt16(cursor, true) : view.getUint8(cursor);
                    item.props.push(value); cursor += width;
                } else if (type === 'S') {
                    requireBytes(4); const length = view.getUint32(cursor, true); cursor += 4; requireBytes(length);
                    if (length > 4096) throw new Error('FBX animation metadata is too long.');
                    item.props.push(decoder.decode(raw.subarray(cursor, cursor + length))); cursor += length;
                } else if ('bcdfil'.includes(type)) {
                    requireBytes(12);
                    const length = view.getUint32(cursor, true), encoding = view.getUint32(cursor + 4, true), packed = view.getUint32(cursor + 8, true);
                    cursor += 12; budget(length, name);
                    const width = { b: 1, c: 1, d: 8, f: 4, i: 4, l: 8 }[type];
                    if (encoding > 1 || (!encoding && packed !== length * width)) throw new Error('Invalid FBX array encoding.');
                    requireBytes(packed); item.array = { data: raw.subarray(cursor, cursor + packed), type, length, width, encoding }; cursor += packed;
                } else throw new Error('Unsupported FBX animation property type.');
            }
            if (cursor !== propertyEnd) throw new Error('Invalid FBX property length.');
            while (cursor < end) cursor = read(cursor, end, name, item.children, depth + 1);
            if (cursor !== end) throw new Error('Invalid FBX node length.');
            return end;
        };
        let cursor = 27;
        while (cursor + header <= raw.length && sizeAt(cursor)) cursor = read(cursor, raw.length, null, roots);
    } else {
        const source = decoder.decode(raw);
        if (!/^\s*FBXVersion:\s*7\d{3}\s*$/m.test(source)) throw new Error('Choose an ASCII FBX 7.x or binary FBX animation.');
        const stack = [];
        for (const original of source.split(/\r?\n/)) {
            const line = original.trim(); if (!line || line.startsWith(';')) continue;
            if (line === '}') {
                const item = stack.pop(); if (!item) throw new Error('Invalid FBX hierarchy.');
                if (item.array && item.array.values.length !== item.array.length) throw new Error('Truncated FBX array.');
                continue;
            }
            const parent = stack.at(-1), match = /^(\w+):\s*(.*?)\s*(\{)?$/.exec(line);
            if (parent?.array) {
                const data = match?.[1] === 'a' ? match[2] : line;
                const numbers = data.split(',').filter(v => v.trim()).map(Number);
                parent.array.values.push(...numbers);
                if (parent.array.values.length > parent.array.length) throw new Error('Invalid FBX array length.');
                continue;
            }
            if (!match) { if (!parent || parent.kept) throw new Error('Unsupported FBX text syntax.'); continue; }
            const [, name, body, opening] = match; check(name);
            const kept = (!parent || parent.kept) && keep(name, parent?.name);
            const item = { ...node(name), kept };
            if (kept) {
                const count = /^\*(\d+)$/.exec(body);
                if (count) { budget(Number(count[1]), name); item.array = { length: Number(count[1]), values: [] }; }
                else item.props = [...body.matchAll(/"[^"]*"|[^,]+/g)].map(([v]) => v.trim()).filter(Boolean)
                    .map(v => v.startsWith('"') ? v.slice(1, -1) : Number(v));
                (parent?.children || roots).push(item);
            }
            if (opening) stack.push(item);
            if (stack.length > 64) throw new Error('FBX hierarchy is too deep.');
        }
        if (stack.length) throw new Error('Truncated FBX hierarchy.');
    }
    return roots;
}

async function arrayValues(item) {
    const array = item?.array;
    if (!array) throw new Error('FBX animation curve is missing its keys.');
    if (array.values) return array.values;
    const bytes = array.encoding ? await inflateBounded(array.data, array.length * array.width) : array.data;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Array.from({ length: array.length }, (_, i) => array.type === 'l' ? Number(view.getBigInt64(i * 8, true))
        : array.type === 'd' ? view.getFloat64(i * 8, true) : array.type === 'f' ? view.getFloat32(i * 4, true)
            : array.type === 'i' ? view.getInt32(i * 4, true) : view.getUint8(i));
}

function printNode(item, depth = 0) {
    const indent = '\t'.repeat(depth);
    // FBX's ASCII loader splits attributes at commas. These names only bind
    // skeletal channels; user-visible take labels retain their original text.
    const props = item.props.map(v => typeof v === 'string' ? JSON.stringify(cleanName(v).replace(/[",{}\r\n\\]/g, '_')) : String(v)).join(',');
    if (item.values) return `${indent}${item.name}: *${item.values.length} {\n${indent}\ta: ${item.values.join(',')}\n${indent}}`;
    const open = item.children.length || ['Objects', 'Connections', ...objectTypes].includes(item.name);
    return open ? `${indent}${item.name}: ${props} {\n${item.children.map(child => printNode(child, depth + 1)).join('\n')}\n${indent}}`
        : `${indent}${item.name}: ${props}`;
}

/** Read a library once, then inflate/parse only the selected take. No model or
 * resource bytes ever reach FBXLoader; each extracted take gets the strict
 * single-animation validator before Three builds its skeletal tracks. */
export async function readFBXAnimationLibrary(file) {
    if (!file || file.size < 28 || file.size > EMOTE_FBX_LIBRARY_LIMIT) throw new Error('Choose an FBX animation library up to 64 MiB.');
    const tree = readTree(await file.arrayBuffer());
    const objects = tree.find(n => n.name === 'Objects')?.children || [], byId = new Map();
    for (const item of objects) {
        const id = item.props[0];
        if (!Number.isSafeInteger(id) || id <= 0 || byId.has(id)) throw new Error('Invalid or duplicate FBX object IDs.');
        byId.set(id, item);
    }
    const models = objects.filter(n => n.name === 'Model'), stacks = objects.filter(n => n.name === 'AnimationStack');
    if (!models.length || models.length > 256 || !stacks.length || stacks.length > 64) throw new Error('FBX libraries support one humanoid skeleton (256 joints) and up to 64 takes.');
    const connections = (tree.find(n => n.name === 'Connections')?.children || []).map(n => n.props)
        .filter(([kind, from, to]) => ['OO', 'OP'].includes(kind) && byId.has(from) && (to === 0 || byId.has(to)));
    if (connections.length > 100000) throw new Error('FBX exceeds the animation connection budget.');
    const children = new Map(), parents = new Map();
    for (const c of connections) {
        if (!children.has(c[2])) children.set(c[2], []); children.get(c[2]).push(c);
        if (!parents.has(c[1])) parents.set(c[1], []); parents.get(c[1]).push(c);
    }
    const linked = (id, type) => (children.get(id) || []).map(c => byId.get(c[1])).filter(n => n?.name === type);
    const properties = item => item.children.find(n => n.name === 'Properties70')?.children || [];
    const settings = new Map(properties(tree.find(n => n.name === 'GlobalSettings') || node('GlobalSettings')).map(n => [n.props[0], n.props.at(-1)]));
    const up = settings.get('UpAxis') ?? 1, sign = settings.get('UpAxisSign') ?? 1;
    if (![1, 2].includes(up) || sign !== 1) throw new Error('Export the FBX with positive Y or Z as its up axis.');
    // Leave empty exporter default takes out of the picker.
    const takes = stacks.filter(stack => linked(stack.props[0], 'AnimationLayer').some(layer => linked(layer.props[0], 'AnimationCurveNode')
        .some(curve => linked(curve.props[0], 'AnimationCurve').length)));
    if (!takes.length) throw new Error('No skeletal animations were found in this FBX.');
    const choices = takes.map((take, index) => ({ index, label: cleanName(take.props[1]).split('|').at(-1).trim().slice(0, 64) || `Animation ${index + 1}` }));
    return { choices, async load(index) {
        if (!Number.isInteger(index) || !takes[index]) throw new Error('Choose an animation from this FBX library.');
        const take = takes[index], layers = linked(take.props[0], 'AnimationLayer');
        if (layers.length !== 1) throw new Error('Bake this FBX take to one animation layer before importing it.');
        const layer = layers[0], curves = linked(layer.props[0], 'AnimationCurveNode').filter(n => ['R', 'T', 'S'].includes(cleanName(n.props[1])));
        const bindings = new Set();
        for (const curve of curves) {
            const targets = (parents.get(curve.props[0]) || []).filter(([kind, , to]) => kind === 'OP' && byId.get(to)?.name === 'Model');
            if (targets.length !== 1) throw new Error('Each FBX transform curve must target one joint.');
            const key = `${targets[0][2]}:${cleanName(curve.props[1])}`;
            if (bindings.has(key)) throw new Error('This FBX take has duplicate joint tracks. Bake it to one layer.');
            bindings.add(key);
            const axisLinks = (children.get(curve.props[0]) || []).filter(c => byId.get(c[1])?.name === 'AnimationCurve');
            if (axisLinks.some(c => c[0] !== 'OP' || !/^d\|[XYZ]$/.test(c[3]))
                || new Set(axisLinks.map(c => c[3])).size !== axisLinks.length) throw new Error('Invalid or duplicate FBX animation axes.');
            if (cleanName(curve.props[1]) === 'R' && axisLinks.length !== 3) throw new Error('Export baked XYZ rotation channels for every animated FBX joint.');
            if (axisLinks.some(c => parents.get(c[1])?.length !== 1)) throw new Error('An FBX animation axis cannot have multiple targets.');
        }
        const selected = new Map([...models, take, layer, ...curves].map(n => [n.props[0], n]));
        for (const curve of curves) for (const axis of linked(curve.props[0], 'AnimationCurve')) selected.set(axis.props[0], axis);
        const axes = [...selected.values()].filter(n => n.name === 'AnimationCurve');
        if (axes.length > 768 || !axes.length) throw new Error('This take exceeds the skeletal curve budget or has no skeletal motion.');
        let elements = 0;
        for (const axis of axes) for (const item of axis.children) {
            if ((elements += item.array?.length || 0) > 4_000_000) throw new Error('This take exceeds the animation keyframe budget.');
        }
        const decoded = await Promise.all(axes.map(async axis => ({ ...axis, children: await Promise.all(axis.children.map(async item => ({ ...item, values: await arrayValues(item) }))) })));
        let first = Infinity;
        for (const axis of decoded) {
            const times = axis.children.find(n => n.name === 'KeyTime')?.values, values = axis.children.find(n => n.name === 'KeyValueFloat')?.values;
            if (!times?.length || times.length !== values?.length || times.some((n, i) => !Number.isSafeInteger(n) || (i > 0 && n <= times[i - 1]))
                || values.some(n => !Number.isFinite(n) || Math.abs(n) > 10000)) throw new Error('FBX contains invalid animation keys.');
            first = Math.min(first, times[0]);
        }
        // Shift before Three converts timestamps to Float32, retaining precision
        // for takes authored later on a shared timeline.
        for (const axis of decoded) { axis.children.find(n => n.name === 'KeyTime').values = axis.children.find(n => n.name === 'KeyTime').values.map(n => n - first); selected.set(axis.props[0], axis); }
        const modelNodes = models.map(model => node('Model', [model.props[0], model.props[1], ['LimbNode', 'Root'].includes(model.props[2]) ? 'LimbNode' : 'Null'],
            [node('Properties70', [], properties(model).filter(p => transforms.has(p.props[0])))]));
        const safeObjects = [...modelNodes, ...[...selected.values()].filter(n => n.name !== 'Model').map(n => n.name === 'AnimationCurve' ? n : node(n.name, n.props))];
        const safeConnections = connections.filter(([, from, to]) => selected.has(from) && (to === 0 || selected.has(to))).map(c => node('C', c));
        // FBXLoader expects an entry in its connection map even for root models.
        for (const model of models) if (!safeConnections.some(c => c.props[1] === model.props[0])) safeConnections.push(node('C', ['OO', model.props[0], 0]));
        const text = '; FBX 7.4.0 project file\n' + [node('FBXHeaderExtension', [], [node('FBXVersion', [7400])]),
            node('Objects', [], safeObjects), node('Connections', [], safeConnections)].map(n => printNode(n)).join('\n');
        const checked = await validateFBX(new TextEncoder().encode(text).buffer);
        const manager = new THREE.LoadingManager(); manager.setURLModifier(() => { throw new Error('Animation imports cannot load external resources.'); });
        const root = new FBXLoader(manager).parse(checked, ''), clip = root.animations[0];
        if (!clip?.tracks.length) throw new Error('No skeletal motion was found in this take.');
        const range = new Map(properties(take).map(p => [p.props[0], p.props.at(-1)]));
        if (range.has('LocalStart') || range.has('LocalStop')) {
            // Exporters commonly omit LocalStart when it is the FBX default 0.
            const from = range.get('LocalStart') ?? 0, to = range.get('LocalStop') ?? 0;
            if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from) throw new Error('Invalid FBX take time range.');
            if (to > from) {
                const start = (from - first) / 46186158000, end = (to - first) / 46186158000;
                if (end - start > 60) throw new Error('Choose a humanoid animation lasting up to 60 seconds.');
                clip.tracks = clip.tracks.map(track => {
                    // FBX KTime and Three's Float32 seconds can put a key just
                    // inside the endpoint but round both to the same time.
                    const duration = Math.fround(end - start);
                    const times = [start, ...track.times.filter(t => Math.fround(t - start) > 0 && Math.fround(t - start) < duration), end];
                    const interpolant = track.createInterpolant();
                    return new track.constructor(track.name, times.map(t => t - start), times.flatMap(t => Array.from(interpolant.evaluate(t))), track.getInterpolation());
                });
            }
        }
        for (const track of clip.tracks) if (track.name.endsWith('.scale')) {
            const target = root.getObjectByName(THREE.PropertyBinding.parseTrackName(track.name).nodeName), rest = target?.scale.toArray();
            if (!rest || track.values.some((v, i) => !Number.isFinite(v) || Math.abs(v - rest[i % 3]) > 0.0001)) {
                throw new Error('Animated joint scaling is not supported. Export rotation and position motion.');
            }
        }
        const basis = new THREE.Group(); if (up === 2) basis.rotation.x = -Math.PI / 2; basis.add(root);
        return retargetHumanoidMotion(basis, clip);
    } };
}
