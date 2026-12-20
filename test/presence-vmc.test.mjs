// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import definition from '../src/modules/core/presence/index.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';

test('presence VMC wiring survives two reloads and disable/enable without retaining receivers or frame subscriptions', async () => {
    const previousWindow = globalThis.window, init = PresenceManager.prototype.init;
    const listeners = new Set(), commands = new Map(), received = [], messages = [];
    let starts = 0, stops = 0;
    const saved = new Map();
    globalThis.window = { gridDesktop: { vmc: {
        onFrame(callback) { listeners.add(callback); return () => listeners.delete(callback); },
        async start(port) { starts++; return { running: true, port }; },
        async stop() { stops++; return { running: false }; },
        async status() { return { running: false }; }
    } } };
    PresenceManager.prototype.init = async function() {};
    const grid = { moduleId: 'core.presence', storage: { get: key => saved.get(key), set: (key, value) => saved.set(key, value) }, hooks: { register() {} }, modules: {
        get(id) { return id === 'core.console' ? { api: {
            log(message) { messages.push(message); },
            registerCommand(name, callback) { assert.equal(commands.has(name), false); commands.set(name, callback); return () => commands.delete(name); }
        } } : null; }, on() {}
    } };
    try {
        for (let cycle = 0; cycle < 3; cycle++) {
            const cleanup = [];
            await definition.onLoad(grid, { use(dispose) { cleanup.push(dispose); } });
            let lastSource;
            definition.manager.selfAvatar = { setPresence() {}, _avatarLease: { setTrackingFrame(frame, options, source) { lastSource = source; received.push(frame); } } };
            if (cycle === 0) definition.api.setTrackingSettings({ arms: false, legs: true, smoothing: 0.1, boneSpace: 'normalized' });
            assert.equal(definition.api.getTrackingSettings().arms, false);
            assert.equal(definition.api.getTrackingSettings().legs, true);
            assert.equal(definition.api.getTrackingSettings().smoothing, 0.1);
            assert.equal(definition.api.getTrackingSettings().boneSpace, 'normalized');
            assert.equal(listeners.size, 1);
            await commands.get('vmc')(['start', '39540']); assert.equal(starts, cycle + 1);
            const frame = { bones: [['hips', [0, 0, 0, 1]]], expressions: [] };
            for (const listener of listeners) listener(frame);
            assert.equal(received.at(-1), frame);
            assert.equal(lastSource, 'vmc');
            definition.api.setTrackingFrame(frame); assert.equal(lastSource, 'model');
            await commands.get('vmc')(['start', '39540', 'extra']); assert.equal(starts, cycle + 1);
            await commands.get('vmc')(['stop']); assert.deepEqual(received.at(-1), { bones: [], expressions: [] });
            definition.onDisable(); definition.onEnable();
            assert.equal(starts, cycle + 1, 'enabling must not restart external capture');
            definition.manager.selfAvatar = null;
            definition.onUnload(grid);
            for (const dispose of cleanup.reverse()) dispose();
            assert.equal(listeners.size, 0); assert.equal(commands.size, 0);
        }
        assert.equal(stops, 9, 'stop command, disable and unload all release capture');
        assert.ok(messages.some(message => message.includes('127.0.0.1:39540')));
    } finally { PresenceManager.prototype.init = init; globalThis.window = previousWindow; }
});

test('browser and older Electron shells report VMC unavailable without starting a connection', async () => {
    const previousWindow = globalThis.window, messages = [], commands = new Map();
    globalThis.window = {};
    try {
        definition._registerConsoleCommands({ moduleId: 'core.presence', modules: { get: () => ({ api: {
            registerCommand(name, callback) { commands.set(name, callback); }, log(message) { messages.push(message); }
        } }) } });
        await commands.get('vmc')(['start']);
        assert.match(messages.at(-1), /requires the Grid desktop app/);
    } finally { globalThis.window = previousWindow; }
});
