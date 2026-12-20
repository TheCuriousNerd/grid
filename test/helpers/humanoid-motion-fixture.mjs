// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { deflateSync } from 'node:zlib';

const n = (name, props = [], children = []) => ({ name, props, children });
const array = (type, values) => ({ type, values });

export function makeFBXNodes() {
    const p = (key, type, ...values) => n('P', [key, type, '', 'A', ...values]);
    const model = (id, name, position) => n('Model', [id, name, 'LimbNode'], [n('Properties70', [], [
        p('Lcl Translation', 'Lcl Translation', ...position), p('Lcl Rotation', 'Lcl Rotation', 0, 0, 0), p('Lcl Scaling', 'Lcl Scaling', 1, 1, 1)
    ])]);
    const curve = (id, values) => n('AnimationCurve', [id, '', ''], [
        n('KeyTime', [array('l', [0, 46186158000, 92372316000])]), n('KeyValueFloat', [array('f', values)])
    ]);
    return [n('FBXHeaderExtension', [], [n('FBXVersion', [7400])]),
        n('GlobalSettings', [], [n('Properties70', [], [p('UpAxis', 'int', 1), p('UpAxisSign', 'int', 1)])]),
        n('Objects', [], [model(1, 'mixamorigHips', [0, 100, 0]), model(2, 'mixamorigSpine', [0, 30, 0]), model(3, 'mixamorigHead', [0, 30, 0]),
            n('AnimationStack', [10, 'Test Nod', '']), n('AnimationLayer', [11, 'BaseLayer', '']),
            n('AnimationCurveNode', [12, 'R', '']), n('AnimationCurveNode', [13, 'T', '']),
            curve(14, [0, 45, 0]), curve(15, [100, 70, 100]), curve(16, [0, 0, 0]), curve(17, [0, 0, 0])]),
        n('Connections', [], [[1, 0], [2, 1], [3, 2], [11, 10], [12, 11], [13, 11]].map(([from, to]) => n('C', ['OO', from, to]))
            .concat([[12, 3, 'Lcl Rotation'], [13, 1, 'Lcl Translation'], [14, 12, 'd|X'], [15, 13, 'd|Y'], [16, 12, 'd|Y'], [17, 12, 'd|Z']].map(args => n('C', ['OP', ...args]))))];
}

export function makeFBXFile({ binary = false, version = 7400, compressed = true, mutate = () => {}, name = 'Test nod.fbx' } = {}) {
    const nodes = makeFBXNodes(); mutate(nodes);
    if (!binary) {
        const print = (node, depth = 0) => {
            const indent = '\t'.repeat(depth), values = node.props.map(v => typeof v === 'string' ? JSON.stringify(v) : String(v));
            if (node.props[0]?.values) {
                const a = node.props[0];
                return `${indent}${node.name}: *${a.values.length} {\n${indent}\ta: ${a.values.join(',')}\n${indent}}`;
            }
            if (node.children.length || ['Objects', 'Connections', 'AnimationStack', 'AnimationLayer', 'AnimationCurveNode'].includes(node.name)) {
                return `${indent}${node.name}: ${values.join(',')} {\n${node.children.map(child => print(child, depth + 1)).join('\n')}\n${indent}}`;
            }
            return `${indent}${node.name}: ${values.join(',')}`;
        };
        return new File(['; FBX 7.4.0 project file\n', nodes.map(node => print(node)).join('\n')], name);
    }
    const property = value => {
        if (value?.values) {
            const width = value.type === 'l' ? 8 : 4, raw = Buffer.alloc(value.values.length * width);
            value.values.forEach((v, i) => value.type === 'l' ? raw.writeBigInt64LE(BigInt(v), i * width) : raw.writeFloatLE(v, i * width));
            const packed = compressed ? deflateSync(raw) : raw, header = Buffer.alloc(13);
            header.write(value.type, 0); header.writeUInt32LE(value.count ?? value.values.length, 1);
            header.writeUInt32LE(compressed ? 1 : 0, 5); header.writeUInt32LE(packed.length, 9);
            return Buffer.concat([header, packed]);
        }
        if (typeof value === 'string') {
            const bytes = Buffer.from(value), header = Buffer.alloc(5); header.write('S'); header.writeUInt32LE(bytes.length, 1);
            return Buffer.concat([header, bytes]);
        }
        const data = Buffer.alloc(9); data.write('D'); data.writeDoubleLE(value, 1); return data;
    };
    const wide = version >= 7500, headerSize = wide ? 25 : 13;
    const writeNode = (node, offset) => {
        const props = Buffer.concat(node.props.map(property)), name = Buffer.from(node.name);
        const header = Buffer.alloc(headerSize), pieces = [header, name, props];
        let cursor = offset + header.length + name.length + props.length;
        for (const child of node.children) { const bytes = writeNode(child, cursor); pieces.push(bytes); cursor += bytes.length; }
        if (node.children.length) { pieces.push(Buffer.alloc(headerSize)); cursor += headerSize; }
        if (wide) { header.writeBigUInt64LE(BigInt(cursor)); header.writeBigUInt64LE(BigInt(node.props.length), 8); header.writeBigUInt64LE(BigInt(props.length), 16); }
        else { header.writeUInt32LE(cursor); header.writeUInt32LE(node.props.length, 4); header.writeUInt32LE(props.length, 8); }
        header.writeUInt8(name.length, headerSize - 1);
        return Buffer.concat(pieces);
    };
    const header = Buffer.alloc(27); header.write('Kaydara FBX Binary  \0\x1a\0', 0, 'binary'); header.writeUInt32LE(version, 23);
    const pieces = [header]; let cursor = header.length;
    for (const node of nodes) { const bytes = writeNode(node, cursor); pieces.push(bytes); cursor += bytes.length; }
    pieces.push(Buffer.alloc(176));
    return new File(pieces, name);
}

export function makeBVHFile({ name = 'Motion nod.bvh', rootOffset = 100, mutate = text => text } = {}) {
    return new File([mutate(`HIERARCHY
ROOT Hips
{
 OFFSET 0 ${rootOffset} 0
 CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation
 JOINT Spine
 {
  OFFSET 0 30 0
  CHANNELS 3 Zrotation Xrotation Yrotation
  JOINT Head
  {
   OFFSET 0 30 0
   CHANNELS 3 Zrotation Xrotation Yrotation
   End Site { OFFSET 0 10 0 }
  }
 }
 JOINT LeftUpLeg
 {
  OFFSET 10 0 0
  CHANNELS 3 Zrotation Xrotation Yrotation
  JOINT LeftLeg
  {
   OFFSET 0 -50 0
   CHANNELS 3 Zrotation Xrotation Yrotation
   JOINT LeftFoot
   {
    OFFSET 0 -50 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    End Site { OFFSET 0 0 10 }
   }
  }
 }
}
MOTION
Frames: 3
Frame Time: 1
0 ${100 - rootOffset} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
50 ${70 - rootOffset} 60 0 0 0 0 0 0 0 45 0 0 20 0 0 0 0 0 0 0
0 ${100 - rootOffset} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
`)], name);
}

// Independent takes share one reference skeleton, with distinct keys and labels.
export function makeFBXLibraryFile({ binary = true, zUp = false, mutate = () => {}, ...options } = {}) {
    return makeFBXFile({ binary, ...options, mutate(nodes) {
        const objects = nodes.find(n => n.name === 'Objects').children;
        const connections = nodes.find(n => n.name === 'Connections').children;
        const copies = objects.filter(n => n.name.startsWith('Animation')).map(n => structuredClone(n));
        for (const item of copies) {
            item.props[0] += 100;
            if (item.name === 'AnimationStack') item.props[1] = 'Second nod';
            if (item.name === 'AnimationCurve') {
                const times = item.children.find(n => n.name === 'KeyTime').props[0].values;
                for (let i = 0; i < times.length; i++) times[i] += 46186158000 * 1000;
                if (item.props[0] === 114) item.children.find(n => n.name === 'KeyValueFloat').props[0].values[1] = -30;
            }
        }
        objects.push(...copies);
        connections.push(...connections.filter(c => c.props[1] >= 10).map(c => n('C', c.props.map((v, i) => (i === 1 || i === 2) && typeof v === 'number' && v >= 10 ? v + 100 : v))));
        if (zUp) {
            nodes.find(n => n.name === 'GlobalSettings').children[0].children.find(n => n.props[0] === 'UpAxis').props[4] = 2;
            const hips = objects.find(n => n.name === 'Model' && n.props[0] === 1).children[0].children;
            hips.find(n => n.props[0] === 'Lcl Translation').props.splice(4, 3, 0, 0, 100);
            hips.find(n => n.props[0] === 'Lcl Rotation').props[4] = 90;
            for (const c of connections) if ([15, 115].includes(c.props[1])) c.props[3] = 'd|Z';
        }
        mutate(nodes);
    } });
}
