// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Receive-only OSC/VMC subset. No wildcard dispatch, remote paths, input,
// camera, configuration or avatar-loading messages are acted on.
export const VMC_MAX_PACKET_BYTES = 32768;
export const VMC_STALE_MS = 500;
export const VMC_MAX_EXPRESSIONS = 128;
const decoder = new TextDecoder('utf-8', { fatal: true });
const bones = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head', 'leftEye', 'rightEye', 'jaw'];
for (const side of ['left', 'right']) {
    for (const part of ['Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot', 'Toes']) bones.push(side + part);
    for (const finger of ['Thumb', 'Index', 'Middle', 'Ring', 'Little']) {
        for (const joint of ['Proximal', 'Intermediate', 'Distal']) bones.push(side + finger + joint);
    }
}
export const VMC_BONES = new Set(bones);
const thumbNames = { leftThumbProximal: 'leftThumbMetacarpal', leftThumbIntermediate: 'leftThumbProximal',
    rightThumbProximal: 'rightThumbMetacarpal', rightThumbIntermediate: 'rightThumbProximal' };
const targetBones = new Set(bones.map(name => thumbNames[name] || name));
const EXPRESSIONS = Object.freeze({ Neutral: 'neutral', Joy: 'happy', Angry: 'angry', Sorrow: 'sad', Fun: 'relaxed',
    A: 'aa', I: 'ih', U: 'ou', E: 'ee', O: 'oh', Blink: 'blink', Blink_L: 'blinkLeft', Blink_R: 'blinkRight',
    LookUp: 'lookUp', LookDown: 'lookDown', LookLeft: 'lookLeft', LookRight: 'lookRight', Surprised: 'surprised' });

// Custom VRM expressions include the ARKit/Perfect Sync facial channels.
// Keep names as data; the renderer resolves only expressions on its own VRM.
export function validVMCExpressionName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 128
        && !/[\u0000-\u001f\u007f]/u.test(name) && !['__proto__', 'prototype', 'constructor'].includes(name);
}

/** Strict framing, finite values, bounded nesting/work, OSC big-endian i/f/s.
 * Live capture ignores future-dated bundles rather than allocating a queue. */
export function decodeOSCPacket(bytes, now = Date.now()) {
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > VMC_MAX_PACKET_BYTES
        || bytes.byteLength % 4) throw new Error('Invalid OSC packet size');
    const messages = [];
    let count = 0;
    function parse(start, end, depth) {
        if (depth > 4 || ++count > 256) throw new Error('OSC work limit');
        let offset = start;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const string = () => {
            const begin = offset;
            while (offset < end && bytes[offset] !== 0 && offset - begin <= 256) offset++;
            if (offset >= end || offset - begin > 256) throw new Error('Invalid OSC string');
            const value = decoder.decode(bytes.subarray(begin, offset));
            const padded = start + Math.ceil((offset + 1 - start) / 4) * 4;
            if (padded > end) throw new Error('Truncated OSC padding');
            while (offset < padded) if (bytes[offset++] !== 0) throw new Error('Invalid OSC padding');
            return value;
        };
        const numeric = type => {
            if (offset + 4 > end) throw new Error('Truncated OSC argument');
            const value = type === 'f' ? view.getFloat32(offset) : view.getInt32(offset);
            offset += 4;
            if (!Number.isFinite(value)) throw new Error('Nonfinite OSC argument');
            return value;
        };
        const address = string();
        if (address === '#bundle') {
            if (offset + 8 > end) throw new Error('Truncated OSC timetag');
            const seconds = view.getUint32(offset), fraction = view.getUint32(offset + 4);
            offset += 8;
            const immediate = seconds === 0 && fraction === 1;
            if (!immediate && (seconds - 2208988800 + fraction / 2 ** 32) * 1000 > now) return;
            while (offset < end) {
                const size = numeric('i');
                if (size <= 0 || size % 4 || offset + size > end) throw new Error('Invalid OSC element');
                parse(offset, offset + size, depth + 1); offset += size;
            }
            return;
        }
        if (!address.startsWith('/')) throw new Error('Invalid OSC address');
        const tags = string();
        if (!tags.startsWith(',') || tags.length > 32) throw new Error('Invalid OSC type tags');
        // Unsupported types discard the message, as OSC specifies. Sibling
        // messages in the bundle can still contain useful VMC data.
        if (/[^ifs]/.test(tags.slice(1))) return;
        const args = [...tags.slice(1)].map(type => type === 's' ? string() : numeric(type));
        if (offset !== end) throw new Error('Trailing OSC data');
        if (messages.length >= 128) throw new Error('OSC message limit');
        messages.push({ address, types: tags.slice(1), args });
    }
    parse(0, bytes.byteLength, 0);
    return messages;
}

export function vmcMessage(message) {
    const { address, types, args } = message;
    if (address === '/VMC/Ext/Bone/Pos' && types === 'sfffffff') {
        const name = args[0].slice(0, 1).toLowerCase() + args[0].slice(1);
        if (!VMC_BONES.has(name) || args.slice(1).some(n => !Number.isFinite(n) || Math.abs(n) > 10000)) return null;
        const rotation = args.slice(4), length = Math.hypot(...rotation);
        if (length < 0.5 || length > 1.5) return null;
        // Stable bridge basis: Unity → VRM0 right-handed (reflect Z).
        // The renderer knows the selected rig and converts this to VRM1's
        // X-reflected basis when needed; do not bake an avatar into the host.
        const [x, y, z, w] = rotation.map(n => n / length);
        return { bone: thumbNames[name] || name, rotation: [-x, -y, z, w] };
    }
    if (address === '/VMC/Ext/Blend/Val' && types === 'sf' && validVMCExpressionName(args[0])
        && Number.isFinite(args[1]) && args[1] >= 0 && args[1] <= 1) {
        return { expression: Object.hasOwn(EXPRESSIONS, args[0]) ? EXPRESSIONS[args[0]] : args[0], value: args[1] };
    }
    if (address === '/VMC/Ext/Blend/Apply' && types === '') return { apply: true };
    return null;
}

// Validate the contextBridge boundary too. Never accept arbitrary object keys
// as bones, unbounded expression names, or timestamps from the sender.
export function normalizeVMCFrame(frame) {
    if (!frame || !Array.isArray(frame.bones) || !Array.isArray(frame.expressions)
        || frame.bones.length > VMC_BONES.size || frame.expressions.length > VMC_MAX_EXPRESSIONS) return null;
    const result = { bones: [], expressions: [] };
    for (const entry of frame.bones) {
        if (!Array.isArray(entry) || entry.length !== 2 || !targetBones.has(entry[0]) || !Array.isArray(entry[1])
            || entry[1].length !== 4 || entry[1].some(n => !Number.isFinite(n))) return null;
        const length = Math.hypot(...entry[1]);
        if (length < 0.99 || length > 1.01) return null;
        result.bones.push([entry[0], [...entry[1]]]);
    }
    for (const entry of frame.expressions) {
        if (!Array.isArray(entry) || entry.length !== 2 || !validVMCExpressionName(entry[0])
            || !Number.isFinite(entry[1]) || entry[1] < 0 || entry[1] > 1) return null;
        result.expressions.push([...entry]);
    }
    return result;
}
