// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// FBXLoader is a model loader. Check its input before it can inflate arrays,
// follow a model hierarchy or resolve textures. Emotes only need a skeleton.
const MAX_VALUES = 4_000_000;
const MAX_NODES = 8192;
const decoder = new TextDecoder('utf-8', { fatal: true });
const binaryMagic = 'Kaydara FBX Binary  \0\x1a\0';
const unsupported = new Set(['Geometry', 'Video', 'Texture', 'LayeredTexture']);
const unsafe = new Set(['__proto__', 'prototype', 'constructor']);

function validationState() {
    const models = new Set(), connections = [], counts = new Map(), layers = new Set(), stacks = new Set();
    let nodes = 0, values = 0;
    return {
        array(count, name) {
            if (!Number.isSafeInteger(count) || count < 0 || (values += count) > MAX_VALUES
                || (name === 'KeyTime' && count > 14401)) throw new Error('FBX exceeds the animation keyframe budget.');
        },
        node(name, properties, parent) {
            if (++nodes > MAX_NODES || unsafe.has(name)) throw new Error('Invalid or oversized FBX hierarchy.');
            if (name === 'P' && unsafe.has(properties[0])) throw new Error('Invalid FBX property name.');
            if (parent === 'Objects') {
                if (unsupported.has(name)) throw new Error('Export an animation-only FBX (Mixamo: Without Skin), without meshes or textures.');
                counts.set(name, (counts.get(name) || 0) + 1);
                if (name === 'AnimationLayer') layers.add(properties[0]);
                if (name === 'AnimationStack') stacks.add(properties[0]);
                if (name === 'Model') {
                    if (!Number.isSafeInteger(properties[0]) || models.has(properties[0])) throw new Error('Invalid FBX skeleton IDs.');
                    models.add(properties[0]);
                }
            }
            if (name === 'C' && properties[0] === 'OO') connections.push(properties.slice(1, 3));
            if (name === 'P' && ['UpAxis', 'UpAxisSign'].includes(properties[0]) && properties.at(-1) !== 1) {
                throw new Error('Export the FBX with positive Y as its up axis.');
            }
            if (name === 'P' && /^(Lcl Rotation|PreRotation|PostRotation)$/.test(properties[0])) {
                if (properties.slice(-3).some(n => !Number.isFinite(n) || Math.abs(n) > 3600)) throw new Error('Invalid FBX rest rotation.');
            }
        },
        finish() {
            if (!models.size || models.size > 256 || !stacks.size || stacks.size > 16
                || !layers.size || layers.size > 16 || (counts.get('AnimationCurve') || 0) > 768) {
                throw new Error('Choose an FBX animation with a humanoid skeleton (up to 256 joints).');
            }
            for (const stack of stacks) if (connections.filter(([child, parent]) => parent === stack && layers.has(child)).length !== 1) {
                throw new Error('Export each FBX take with one baked animation layer.');
            }
            const parents = new Map();
            for (const [child, parent] of connections) if (models.has(child) && models.has(parent)) {
                if (parents.has(child)) throw new Error('FBX joints cannot have multiple parents.');
                parents.set(child, parent);
            }
            for (const id of models) {
                const seen = new Set();
                for (let next = id; next !== undefined; next = parents.get(next)) {
                    if (seen.has(next) || seen.size > 64) throw new Error('Invalid FBX skeleton hierarchy.');
                    seen.add(next);
                }
            }
        }
    };
}

export async function inflateBounded(bytes, expected) {
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    const result = new Uint8Array(expected);
    let length = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (length + value.length > expected) throw new Error('Invalid compressed FBX array size.');
            result.set(value, length); length += value.length;
        }
        if (length !== expected) throw new Error('Truncated compressed FBX array.');
        return result;
    } finally { await reader.cancel().catch(() => {}); }
}

function checkFloats(bytes, type, name) {
    if (!['f', 'd'].includes(type)) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), width = type === 'f' ? 4 : 8;
    for (let i = 0; i < bytes.length; i += width) {
        const n = width === 4 ? view.getFloat32(i, true) : view.getFloat64(i, true);
        if (!Number.isFinite(n) || (name === 'KeyValueFloat' && Math.abs(n) > 10000)) throw new Error('FBX contains invalid animation values.');
    }
}

export async function validateFBX(bytes) {
    const raw = new Uint8Array(bytes), state = validationState();
    if (!raw.subarray(0, 23).every((v, i) => v === binaryMagic.charCodeAt(i))) {
        const source = decoder.decode(raw);
        if (!/^\s*FBXVersion:\s*7\d{3}\s*$/m.test(source)) throw new Error('Choose an ASCII FBX 7.x or binary FBX animation.');
        // Normalize indentation for Three's ASCII parser, preserving quoted data.
        const lines = [], stack = [], arrays = new Map();
        const countValues = count => {
            const array = arrays.get(stack.length);
            if (!array || (array.actual += count) > array.expected) throw new Error('Invalid FBX array length.');
        };
        for (const original of source.split(/\r?\n/)) {
            const line = original.trim();
            if (!line || line.startsWith(';')) { lines.push(line); continue; }
            const match = /^(\w+):\s*(.*?)\s*(\{)?$/.exec(line);
            if (line === '}') {
                if (!stack.length) throw new Error('Invalid FBX hierarchy.');
                const array = arrays.get(stack.length);
                if (array && array.actual !== array.expected) throw new Error('Truncated FBX array.');
                arrays.delete(stack.length);
                stack.pop(); lines.push('\t'.repeat(stack.length) + line); continue;
            }
            if (match) {
                const [, name, body, opening] = match;
                const props = [...body.matchAll(/"[^"]*"|[^,]+/g)].map(([p]) => p.trim()).map(p => p.startsWith('"') ? p.slice(1, -1) : Number(p));
                state.node(name, props, stack.at(-1));
                const count = /^\*(\d+)$/.exec(body);
                if (count) state.array(Number(count[1]), name);
                if (name === 'a' || (!opening && stack.at(-1) === 'KeyValueFloat')) {
                    countValues(props.length);
                    for (const n of props) if (typeof n !== 'number' || !Number.isFinite(n)
                        || (stack.at(-1) === 'KeyValueFloat' && Math.abs(n) > 10000)) throw new Error('Invalid FBX animation values.');
                }
                lines.push('\t'.repeat(stack.length) + line);
                if (opening) {
                    stack.push(name);
                    if (count) arrays.set(stack.length, { expected: Number(count[1]), actual: 0 });
                }
                if (stack.length > 64) throw new Error('FBX hierarchy is too deep.');
            } else {
                // FBX permits continued array lines without a property label.
                if (!/^[\d+\-.,eE\s]+$/.test(line)) throw new Error('Unsupported FBX text syntax.');
                const values = line.split(',').filter(Boolean); countValues(values.length);
                for (const value of values) {
                    const n = Number(value);
                    if (!Number.isFinite(n) || (stack.at(-1) === 'KeyValueFloat' && Math.abs(n) > 10000)) throw new Error('Invalid FBX animation values.');
                }
                lines.push(line);
            }
        }
        if (stack.length) throw new Error('Truncated FBX hierarchy.');
        state.finish();
        return new TextEncoder().encode(lines.join('\n')).buffer;
    }
    const view = new DataView(bytes), version = view.getUint32(23, true), wide = version >= 7500, header = wide ? 25 : 13;
    if (version < 6400 || version > 7700) throw new Error('Unsupported binary FBX version.');
    const readSize = offset => {
        const n = wide ? Number(view.getBigUint64(offset, true)) : view.getUint32(offset, true);
        if (!Number.isSafeInteger(n)) throw new Error('Invalid FBX offset.');
        return n;
    };
    const compressed = [];
    const node = (offset, bound, parent, depth = 0) => {
        if (offset + header > bound || depth > 64) throw new Error('Invalid FBX hierarchy.');
        const end = readSize(offset), count = readSize(offset + (wide ? 8 : 4)), size = readSize(offset + (wide ? 16 : 8));
        if (end === 0) return offset + header;
        const nameLength = view.getUint8(offset + header - 1);
        let cursor = offset + header + nameLength;
        if (end > bound || end < cursor || count > 1024 || cursor + size > end) throw new Error('Invalid FBX node bounds.');
        const name = decoder.decode(raw.subarray(offset + header, cursor)), properties = [], propertyEnd = cursor + size;
        const requireBytes = length => { if (cursor + length > propertyEnd) throw new Error('Truncated FBX property.'); };
        for (let i = 0; i < count; i++) {
            requireBytes(1);
            const type = String.fromCharCode(raw[cursor++]), scalarSize = { C: 1, Y: 2, I: 4, F: 4, D: 8, L: 8 }[type];
            if (scalarSize) {
                requireBytes(scalarSize);
                const value = type === 'L' ? Number(view.getBigInt64(cursor, true)) : type === 'D' ? view.getFloat64(cursor, true)
                    : type === 'F' ? view.getFloat32(cursor, true) : type === 'I' ? view.getInt32(cursor, true)
                        : type === 'Y' ? view.getInt16(cursor, true) : view.getUint8(cursor);
                if (!Number.isFinite(value)) throw new Error('Invalid FBX numeric property.');
                properties.push(value); cursor += scalarSize;
            } else if (type === 'S' || type === 'R') {
                requireBytes(4); const length = view.getUint32(cursor, true); cursor += 4; requireBytes(length);
                properties.push(type === 'S' ? decoder.decode(raw.subarray(cursor, cursor + length)) : null); cursor += length;
            } else if ('bcdfil'.includes(type)) {
                requireBytes(12);
                const length = view.getUint32(cursor, true), encoding = view.getUint32(cursor + 4, true), packed = view.getUint32(cursor + 8, true);
                cursor += 12; state.array(length, name);
                const expected = length * ({ b: 1, c: 1, d: 8, f: 4, i: 4, l: 8 }[type]);
                if (encoding > 1 || (encoding === 0 && packed !== expected)) throw new Error('Invalid FBX array encoding.');
                requireBytes(packed);
                const data = raw.subarray(cursor, cursor + packed);
                if (encoding) compressed.push({ data, expected, type, name }); else checkFloats(data, type, name);
                cursor += packed; properties.push(null);
            } else throw new Error('Unsupported FBX property type.');
        }
        if (cursor !== propertyEnd) throw new Error('Invalid FBX property length.');
        state.node(name, properties, parent);
        while (cursor < end) cursor = node(cursor, end, name, depth + 1);
        if (cursor !== end) throw new Error('Invalid FBX node length.');
        return end;
    };
    let cursor = 27;
    while (cursor + header <= bytes.byteLength && readSize(cursor) !== 0) cursor = node(cursor, bytes.byteLength, null);
    state.finish();
    for (const { data, expected, type, name } of compressed) checkFloats(await inflateBounded(data, expected), type, name);
    return bytes;
}
