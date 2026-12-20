// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import dgram from 'node:dgram';
import { EventEmitter, once } from 'node:events';
import { decodeOSCPacket, vmcMessage, normalizeVMCFrame, VMC_BONES, VMC_MAX_EXPRESSIONS } from '../shared/vmc.js';
import { VMCReceiver, registerVMCIpc, VMC_PACKET_RATE, VMC_BYTE_RATE, VMC_MESSAGE_RATE } from '../electron/vmc.js';

const str = value => { const b = Buffer.from(value); const out = Buffer.alloc(Math.ceil((b.length + 1) / 4) * 4); b.copy(out); return out; };
function message(address, types = '', args = []) {
    return Buffer.concat([str(address), str(',' + types), ...[...types].map((type, i) => {
        if (type === 's') return str(args[i]);
        const b = Buffer.alloc(4); type === 'f' ? b.writeFloatBE(args[i]) : b.writeInt32BE(args[i]); return b;
    })]);
}
const bundle = (...packets) => Buffer.concat([str('#bundle'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
    ...packets.flatMap(packet => { const size = Buffer.alloc(4); size.writeInt32BE(packet.length); return [size, packet]; })]);
const bone = (name = 'RightUpperArm', values = [0, 0, 0, 0, 0, 0, 1]) => message('/VMC/Ext/Bone/Pos', 'sfffffff', [name, ...values]);

test('OSC framing decodes big-endian numeric/string arguments and nested bundles, rejects malformed packets', () => {
    const packet = bundle(bone(), bundle(message('/VMC/Ext/Blend/Val', 'sf', ['Joy', 0.7]), message('/VMC/Ext/Blend/Apply')));
    const decoded = decodeOSCPacket(packet);
    assert.equal(decoded.length, 3); assert.equal(decoded[0].types, 'sfffffff');
    assert.deepEqual(vmcMessage(decoded[0]), { bone: 'rightUpperArm', rotation: [-0, -0, 0, 1] });
    assert.ok(Math.abs(vmcMessage(decoded[1]).value - 0.7) < 1e-6);
    assert.deepEqual(vmcMessage(decoded[2]), { apply: true });
    const invalid = [Buffer.alloc(0), Buffer.alloc(32772), Buffer.alloc(3), bone().subarray(0, -4),
        message('/x', 'f', [NaN]), message('/x', 'f', [Infinity]), Buffer.concat([bone(), Buffer.alloc(4)]),
        bundle(bundle(bundle(bundle(bundle(bundle(bone()))))))];
    const badSize = bundle(bone()); badSize.writeInt32BE(-1, 16); invalid.push(badSize);
    const badPadding = message('/x'); badPadding[3] = 1; invalid.push(badPadding);
    const utf8 = message('/x', 's', ['abc']); utf8[8] = 0xff; invalid.push(utf8);
    invalid.push(bundle(...Array.from({ length: 129 }, () => bone())));
    for (const bytes of invalid) assert.throws(() => decodeOSCPacket(bytes));
    const future = bundle(bone()); future.writeUInt32BE(0xffffffff, 8);
    assert.deepEqual(decodeOSCPacket(future), []);
    assert.deepEqual(decodeOSCPacket(Buffer.concat([str('/unsupported'), str(',b'), Buffer.alloc(4)])), []);
});
test('VMC exact-address/type/arity/finite/quaternion validation and Unity handedness conversion', () => {
    const parse = packet => vmcMessage(decodeOSCPacket(packet)[0]);
    const result = parse(bone('Hips', [10, 20, 30, 0, Math.SQRT1_2, 0, Math.SQRT1_2]));
    assert.ok(Math.abs(result.rotation[1] + Math.SQRT1_2) < 1e-6);
    assert.equal(parse(bone('LeftThumbProximal')).bone, 'leftThumbMetacarpal');
    assert.equal(parse(bone('RightThumbIntermediate')).bone, 'rightThumbProximal');
    for (const packet of [bone('UnknownBone'), bone('Hips', [0, 0, 0, 0, 0, 0, 0]),
        bone('Hips', [1e6, 0, 0, 0, 0, 0, 1]), message('/VMC/Ext/Bone/Pos', 'siiiiiii', ['Hips', 0, 0, 0, 0, 0, 0, 1]),
        message('/VMC/Ext/Blend/Val', 'sf', ['Joy', 1.1]), message('/VMC/Ext/Blend/Val', 'sf', ['__proto__', 0.2]),
        message('/VMC/Ext/Blend/Apply', 'i', [1]), message('/VMC/Ext/Bone/*', 's', ['Hips']),
        message('/VMC/Ext/Config', 's', ['/secret']), message('/VMC/Ext/Bone/Pos', 's', ['Hips'])]) assert.equal(parse(packet), null);
    assert.equal(normalizeVMCFrame({ bones: [['hips', [0, 0, 0, 1e100]]], expressions: [] }), null);
    assert.equal(normalizeVMCFrame({ bones: [], expressions: [['happy', NaN]] }), null);
    assert.deepEqual(normalizeVMCFrame({ bones: [['leftThumbMetacarpal', [0, 0, 0, 1]]], expressions: [['happy', 0.5]] }),
        { bones: [['leftThumbMetacarpal', [0, 0, 0, 1]]], expressions: [['happy', 0.5]] });
});

test('custom facial channels survive OSC and IPC validation with bounded names and frame sizes', () => {
    for (const name of ['JawOpen', 'EyeBlinkLeft', 'mouthSmileLeft', 'Surprised', 'surprised', 'toString']) {
        const parsed = vmcMessage(decodeOSCPacket(message('/VMC/Ext/Blend/Val', 'sf', [name, 0.8]))[0]);
        assert.equal(parsed.expression, name === 'Surprised' ? 'surprised' : name);
        assert.ok(normalizeVMCFrame({ bones: [], expressions: [[parsed.expression, parsed.value]] }));
    }
    const expressions = Array.from({ length: 69 }, (_, i) => [`FacialChannel${i}`, 0.5]);
    assert.deepEqual(normalizeVMCFrame({ bones: [], expressions }), { bones: [], expressions });
    assert.equal(normalizeVMCFrame({ bones: [], expressions: Array.from({ length: VMC_MAX_EXPRESSIONS + 1 }, () => ['JawOpen', 0.5]) }), null);
    for (const name of ['', '__proto__', 'constructor', 'prototype', 'x'.repeat(129), 'Jaw\nOpen']) {
        assert.equal(vmcMessage(decodeOSCPacket(message('/VMC/Ext/Blend/Val', 'sf', [name, 0.8]))[0]), null);
        assert.equal(normalizeVMCFrame({ bones: [], expressions: [[name, 0.8]] }), null);
    }
});

test('receiver forwards custom facial channels only on Apply and bounds pending and active expression maps', async () => {
    const socket = new EventEmitter();
    socket.bind = () => queueMicrotask(() => socket.emit('listening')); socket.close = () => {};
    const frames = [], receiver = new VMCReceiver({ createSocket: () => socket, onFrame: frame => frames.push(frame) });
    await receiver.start();
    const send = packet => socket.emit('message', packet, { address: '127.0.0.1' });
    try {
        send(message('/VMC/Ext/Blend/Val', 'sf', ['JawOpen', 0.8])); receiver.flush();
        assert.equal(frames.length, 0);
        send(message('/VMC/Ext/Blend/Apply')); receiver.flush();
        assert.equal(frames[0].expressions[0][0], 'JawOpen');
        assert.ok(frames[0].expressions[0][1] > 0.79);
        for (let i = 0; i < VMC_MAX_EXPRESSIONS * 2; i++) send(message('/VMC/Ext/Blend/Val', 'sf', [`Channel${i}`, 0.5]));
        assert.equal(receiver.pending.size, VMC_MAX_EXPRESSIONS);
        send(message('/VMC/Ext/Blend/Apply')); receiver.flush();
        assert.equal(receiver.expressions.size, VMC_MAX_EXPRESSIONS);
        assert.ok(normalizeVMCFrame(frames.at(-1)));
        send(message('/VMC/Ext/Blend/Val', 'sf', ['JawOpen', 0])); send(message('/VMC/Ext/Blend/Apply')); receiver.flush();
        assert.equal(frames.at(-1).expressions.find(([name]) => name === 'JawOpen')[1], 0);
    } finally { receiver.stop(); }
});

test('receiver binds only loopback, batches frames, honors Blend/Apply, expires joints and limits packet rate', async () => {
    const socket = new EventEmitter(); let bindArgs, closes = 0, now = 0;
    socket.bind = (...args) => { bindArgs = args; queueMicrotask(() => socket.emit('listening')); };
    socket.close = () => closes++;
    const frames = [], receiver = new VMCReceiver({ createSocket: () => socket, now: () => now, onFrame: frame => frames.push(frame) });
    await assert.rejects(receiver.start(80), /port/); await assert.rejects(receiver.start(NaN), /port/);
    await receiver.start(39539); assert.deepEqual(bindArgs, [39539, '127.0.0.1']);
    const send = (packet, address = '127.0.0.1') => socket.emit('message', packet, { address });
    send(bone(), '192.168.1.12'); receiver.flush(); assert.equal(frames.length, 0);
    assert.equal(receiver.getStatus().framesDelivered, 0, 'an open socket alone is not tracking evidence');
    send(bundle(bone(), message('/VMC/Ext/Blend/Val', 'sf', ['Joy', 0.7]))); receiver.flush();
    assert.equal(frames.length, 1); assert.equal(frames[0].bones.length, 1); assert.equal(frames[0].expressions.length, 0);
    send(message('/VMC/Ext/Blend/Apply')); receiver.flush(); assert.equal(frames[1].expressions[0][0], 'happy');
    assert.deepEqual(receiver.getStatus(), {
        supported: true, running: true, port: 39539, boneCount: 1, expressionCount: 1, framesDelivered: 2
    });
    const packet = bone();
    for (let i = 0; i < VMC_PACKET_RATE + 10; i++) send(packet);
    assert.ok(receiver.tokens < 1 && receiver.tokens >= 0);
    now = 501; receiver.flush(); assert.deepEqual(frames.at(-1), { bones: [], expressions: [] });
    assert.equal(receiver.getStatus().boneCount, 0, 'stale joints are not reported as active tracking');
    receiver.stop(); receiver.stop(); assert.equal(closes, 1); assert.equal(receiver.timer, null);
    await receiver.start(39539); receiver.stop(); assert.equal(closes, 2);
});

test('a complete unbundled 60 Hz VMC skeleton remains tracked with byte and message budgets enforced', async () => {
    const socket = new EventEmitter(); let now = 0;
    socket.bind = () => queueMicrotask(() => socket.emit('listening')); socket.close = () => {};
    const receiver = new VMCReceiver({ createSocket: () => socket, now: () => now });
    await receiver.start();
    try {
        const packets = [...VMC_BONES].map(name => bone(name[0].toUpperCase() + name.slice(1)));
        for (let frame = 0; frame < 120; frame++) {
            now = frame * 1000 / 60;
            for (const packet of packets) socket.emit('message', packet, { address: '127.0.0.1' });
            receiver.flush();
        }
        assert.equal(receiver.bones.size, VMC_BONES.size, 'all joints survive beyond the initial rate burst');
        const many = bundle(...Array.from({ length: 128 }, () => bone()));
        receiver.messageTokens = 127;
        const count = receiver.bones.size; socket.emit('message', many, { address: '127.0.0.1' });
        assert.equal(receiver.messageTokens, 127, 'oversized work batches are dropped as a whole');
        assert.equal(receiver.bones.size, count);
        receiver.byteTokens = 0;
        const tokens = receiver.tokens; socket.emit('message', bone(), { address: '127.0.0.1' });
        assert.equal(receiver.tokens, tokens, 'byte exhaustion drops before decoding');
        assert.ok(receiver.byteTokens <= VMC_BYTE_RATE && receiver.messageTokens <= VMC_MESSAGE_RATE);
    } finally { receiver.stop(); }
});

test('wall-clock rollback cannot revive old joints while OSC timetags still use absolute time', async () => {
    const socket = new EventEmitter(); let now = 0, wall = 1700000000000;
    socket.bind = () => queueMicrotask(() => socket.emit('listening')); socket.close = () => {};
    const frames = [], receiver = new VMCReceiver({ createSocket: () => socket, now: () => now,
        wallNow: () => wall, onFrame: frame => frames.push(frame) });
    await receiver.start();
    try {
        const dated = bundle(bone('Head'));
        dated.writeUInt32BE(wall / 1000 - 1 + 2208988800, 8); dated.writeUInt32BE(0, 12);
        socket.emit('message', dated, { address: '127.0.0.1' }); receiver.flush();
        assert.equal(frames.at(-1).bones[0][0], 'head', 'past absolute timetags are accepted');
        now = 600; wall -= 3600000;
        socket.emit('message', bone('Hips'), { address: '127.0.0.1' }); receiver.flush();
        assert.deepEqual(frames.at(-1).bones.map(([name]) => name), ['hips'], 'unrelated updates cannot refresh expired joints');
    } finally { receiver.stop(); }
});
test('bind failure and stop during bind release the socket without leaving a listener', async () => {
    let closes = 0;
    const socket = new EventEmitter(); socket.bind = () => {}; socket.close = () => { closes++; };
    const receiver = new VMCReceiver({ createSocket: () => socket });
    const failed = receiver.start(); socket.emit('error', new Error('address in use'));
    await assert.rejects(failed, /address in use/); assert.equal(receiver.socket, null);
    const pending = receiver.start(); receiver.stop(); socket.emit('listening');
    await assert.rejects(pending, /cancelled/); assert.ok(closes >= 2); assert.equal(receiver.timer, null);
});
test('IPC refuses guests, validates operations and tears down owner sessions', async () => {
    const handlers = new Map(), stopped = [];
    const owner = { webContents: { isDestroyed: () => false, send() {} } };
    class Receiver { async start(port) { this.port = port; return { running: true, port }; } stop() { stopped.push(this); } }
    const api = registerVMCIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, auth: event => event.owner, Receiver });
    const invoke = handlers.get('grid:vmc');
    await assert.rejects(invoke({}, { action: 'start' }), /top-level/);
    await assert.rejects(invoke({ owner }, { action: 'connect' }), /Unknown/);
    assert.equal((await invoke({ owner }, { action: 'status' })).running, false);
    await invoke({ owner }, { action: 'start', port: 39540 });
    await assert.rejects(invoke({ owner }, { action: 'start' }), /already/);
    api.stopForOwner(owner); assert.equal(stopped.length, 1);
    await invoke({ owner }, { action: 'start' }); api.close();
    assert.equal(stopped.length, 2);
});

test('real UDP loopback VMC reaches a validated frame and closes cleanly', async () => {
    // Reserve an ephemeral port first, without relying on the common VMC port.
    const probe = dgram.createSocket('udp4'); probe.bind(0, '127.0.0.1'); await once(probe, 'listening');
    const port = probe.address().port; probe.close(); await once(probe, 'close');
    const frames = new EventEmitter(), receiver = new VMCReceiver({ onFrame: frame => frames.emit('frame', frame) });
    const sender = dgram.createSocket('udp4');
    try {
        await receiver.start(port);
        const received = once(frames, 'frame', { signal: AbortSignal.timeout(2000) });
        await new Promise((resolve, reject) => sender.send(bone(), port, '127.0.0.1', error => error ? reject(error) : resolve()));
        const [frame] = await received;
        assert.equal(frame.bones[0][0], 'rightUpperArm'); assert.ok(normalizeVMCFrame(frame));
    } finally { receiver.stop(); sender.close(); }
});
