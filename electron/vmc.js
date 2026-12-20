// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import dgram from 'node:dgram';
import { decodeOSCPacket, vmcMessage, VMC_STALE_MS, VMC_MAX_EXPRESSIONS } from '../shared/vmc.js';

// VMC permits one UDP packet per joint. Allow a complete 60 Hz skeleton and
// presets without requiring bundles, while bounding both decode work and bytes.
export const VMC_PACKET_RATE = 8192;
export const VMC_MESSAGE_RATE = 8192;
export const VMC_BYTE_RATE = 2 * 1024 * 1024;

export class VMCReceiver {
    constructor({ createSocket = () => dgram.createSocket('udp4'), now = () => performance.now(), wallNow = Date.now,
        onFrame = () => {}, onError = () => {} } = {}) {
        this.createSocket = createSocket; this.now = now; this.wallNow = wallNow; this.onFrame = onFrame; this.onError = onError;
        this.socket = null; this.timer = null; this.bones = new Map(); this.expressions = new Map(); this.pending = new Map();
        this.framesDelivered = 0;
    }
    async start(port = 39539) {
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('VMC port must be 1024–65535');
        if (this.socket) throw new Error('VMC receiver already running');
        const socket = this.createSocket(); this.socket = socket;
        this.framesDelivered = 0;
        this.tokens = VMC_PACKET_RATE; this.byteTokens = VMC_BYTE_RATE; this.messageTokens = VMC_MESSAGE_RATE;
        this.refill = this.now(); this.dirty = false;
        socket.on('message', (bytes, remote) => {
            if (this.socket !== socket || remote.address !== '127.0.0.1') return;
            const now = this.now();
            const elapsed = Math.max(0, now - this.refill) / 1000; this.refill = now;
            this.tokens = Math.min(VMC_PACKET_RATE, this.tokens + elapsed * VMC_PACKET_RATE);
            this.byteTokens = Math.min(VMC_BYTE_RATE, this.byteTokens + elapsed * VMC_BYTE_RATE);
            this.messageTokens = Math.min(VMC_MESSAGE_RATE, this.messageTokens + elapsed * VMC_MESSAGE_RATE);
            if (this.tokens < 1 || this.byteTokens < bytes.byteLength) return;
            this.tokens--; this.byteTokens -= bytes.byteLength;
            let messages;
            try { messages = decodeOSCPacket(bytes, this.wallNow()); } catch { return; }
            if (messages.length > this.messageTokens) return;
            this.messageTokens -= messages.length;
            for (const message of messages) {
                const value = vmcMessage(message);
                if (value?.bone) { this.bones.set(value.bone, { value: value.rotation, at: now }); this.dirty = true; }
                if (value?.expression && (this.pending.has(value.expression) || this.pending.size < VMC_MAX_EXPRESSIONS)) {
                    this.pending.set(value.expression, { value: value.value, at: now });
                }
                if (value?.apply) {
                    for (const [name, entry] of this.pending) {
                        if (now - entry.at <= VMC_STALE_MS && (this.expressions.has(name) || this.expressions.size < VMC_MAX_EXPRESSIONS)) {
                            this.expressions.set(name, entry);
                        }
                    }
                    this.pending.clear(); this.dirty = true;
                }
            }
        });
        try {
            await new Promise((resolve, reject) => {
                const cleanup = () => { socket.off('listening', ready); socket.off('error', fail); socket.off('close', cancelled); this.cancelStart = null; };
                const fail = error => { cleanup(); reject(error); };
                const cancelled = () => fail(new Error('VMC start cancelled'));
                const ready = () => { cleanup(); resolve(); };
                this.cancelStart = cancelled;
                socket.once('error', fail); socket.once('listening', ready); socket.once('close', cancelled);
                socket.bind(port, '127.0.0.1');
            });
            if (this.socket !== socket) { try { socket.close(); } catch {} throw new Error('VMC start cancelled'); }
            socket.on('error', error => { if (this.socket === socket) { this.stop(); this.onError(error); } });
            this.timer = setInterval(() => this.flush(), 1000 / 30); this.timer.unref?.();
            this.port = port;
            return { supported: true, running: true, address: '127.0.0.1', port };
        } catch (error) { if (this.socket === socket) this.stop(); throw error; }
    }
    flush() {
        const now = this.now();
        for (const map of [this.bones, this.expressions, this.pending]) {
            for (const [key, entry] of map) if (now - entry.at > VMC_STALE_MS) { map.delete(key); this.dirty = true; }
        }
        if (!this.dirty) return;
        this.dirty = false;
        this.framesDelivered++;
        this.onFrame({ bones: [...this.bones].map(([name, entry]) => [name, entry.value]),
            expressions: [...this.expressions].map(([name, entry]) => [name, entry.value]) });
    }
    getStatus() {
        return {
            supported: true, running: !!this.socket, port: this.port,
            boneCount: this.bones.size, expressionCount: this.expressions.size,
            framesDelivered: this.framesDelivered
        };
    }
    stop() {
        clearInterval(this.timer); this.timer = null;
        this.cancelStart?.();
        const socket = this.socket; this.socket = null;
        if (socket) { try { socket.close(); } catch { /* Bind may have failed. */ } }
        this.bones.clear(); this.expressions.clear(); this.pending.clear(); this.dirty = false;
    }
}

/** One session per top-level renderer, never inherited across navigation. */
export function registerVMCIpc({ ipcMain, auth, Receiver = VMCReceiver }) {
    const sessions = new Map();
    const stopForOwner = win => {
        const receiver = sessions.get(win); sessions.delete(win); receiver?.stop();
    };
    ipcMain.handle('grid:vmc', async (event, payload = {}) => {
        const win = auth(event);
        if (!win) throw new Error('VMC requires a top-level Grid window');
        if (payload.action === 'stop') { stopForOwner(win); return { supported: true, running: false }; }
        if (payload.action === 'status') {
            const receiver = sessions.get(win);
            return receiver?.getStatus?.() || { supported: true, running: sessions.has(win), port: receiver?.port };
        }
        if (payload.action !== 'start') throw new Error('Unknown VMC operation');
        if (sessions.has(win)) throw new Error('VMC receiver already running');
        const send = frame => {
            if (sessions.get(win) === receiver && !win.webContents.isDestroyed()) win.webContents.send('grid:vmc-frame', frame);
        };
        const receiver = new Receiver({ onFrame: send, onError: () => { send({ bones: [], expressions: [] }); stopForOwner(win); } });
        sessions.set(win, receiver);
        try { return await receiver.start(payload.port ?? 39539); }
        catch (error) { if (sessions.get(win) === receiver) stopForOwner(win); throw error; }
    });
    return { stopForOwner, close() { for (const win of sessions.keys()) stopForOwner(win); } };
}
