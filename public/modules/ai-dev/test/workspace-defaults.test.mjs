// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentHost } from '../server/index.js';
import { WORKSPACE_DEFAULTS } from '../server/workspaceDefaults.js';
import starter from '../workspace/module.js';
import { parseReviewedManifestId } from '../index.js';

async function withHost(run) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-workspace-defaults-'));
    const host = new AgentHost({ dataDir, repoDir: null, enabled: true, adapterName: 'mock' });
    const session = { id: 'defaults', workspace: null };
    try { await run(host, session, host._ensureWorkspace(session)); }
    finally { await host.close(); await fs.rm(dataDir, { recursive: true, force: true }); }
}

test('both executable defaults expose reviewable literal manifests and distinct identities', () => {
    assert.equal(parseReviewedManifestId(WORKSPACE_DEFAULTS.get('module.js')), 'ext.ai-dev-workspace');
    assert.equal(parseReviewedManifestId(WORKSPACE_DEFAULTS.get('references/hello-grid.js')), 'ext.hello-workspace');
});

test('fresh packaged workspaces contain the exact readable defaults and do not rewrite unchanged files', async () => withHost(async (host, session, dir) => {
    const before = new Map();
    for (const [name, contents] of WORKSPACE_DEFAULTS) {
        assert.equal(await fs.readFile(path.join(dir, name), 'utf8'), contents);
        before.set(name, (await fs.stat(path.join(dir, name))).mtimeMs);
    }
    host._ensureWorkspace(session);
    for (const [name, time] of before) assert.equal((await fs.stat(path.join(dir, name))).mtimeMs, time);
}));

test('exact legacy defaults upgrade; modified source and reference bytes remain untouched', async () => withHost(async (host, session, dir) => {
    for (const [target, fixture] of [['module.js', 'module.js'], ['references/hello-grid.js', 'hello-grid.js']]) {
        const old = await fs.readFile(new URL(`./fixtures/workspace-v2/${fixture}`, import.meta.url), 'utf8');
        await fs.writeFile(path.join(dir, target), old);
        host._ensureWorkspace(session);
        assert.equal(await fs.readFile(path.join(dir, target), 'utf8'), WORKSPACE_DEFAULTS.get(target));
        const custom = old.replace('Starter code for the sandboxed AI Dev workspace.', 'Generated in Grid and loaded only after review.') + '\n// my changes\n';
        await fs.writeFile(path.join(dir, target), custom);
        host._ensureWorkspace(session);
        assert.equal(await fs.readFile(path.join(dir, target), 'utf8'), custom);
    }
}));

test('upgrades preserve binary, oversized, and deleted editable defaults within a host session', async () => withHost(async (host, session, dir) => {
    const binary = Buffer.from([255, 254, 128]);
    await fs.writeFile(path.join(dir, 'module.js'), binary);
    const large = Buffer.alloc(1024 * 1024 + 1, 97);
    await fs.writeFile(path.join(dir, 'references/hello-grid.js'), large);
    await fs.unlink(path.join(dir, 'references/API_QUICK_REFERENCE.md'));
    host._ensureWorkspace(session);
    assert.deepEqual(await fs.readFile(path.join(dir, 'module.js')), binary);
    assert.deepEqual(await fs.readFile(path.join(dir, 'references/hello-grid.js')), large);
    await assert.rejects(fs.stat(path.join(dir, 'references/API_QUICK_REFERENCE.md')), { code: 'ENOENT' });
    session.workspace = null;
    host._ensureWorkspace(session);
    assert.equal(await fs.readFile(path.join(dir, 'references/API_QUICK_REFERENCE.md'), 'utf8'), WORKSPACE_DEFAULTS.get('references/API_QUICK_REFERENCE.md'));
}));

test('reference upgrades refuse links without modifying their targets', async t => withHost(async (host, session, dir) => {
    if (process.platform === 'win32') return t.skip('symlink privileges vary on Windows');
    const target = path.join(dir, 'keep.txt');
    await fs.writeFile(target, 'KEEP');
    await fs.unlink(path.join(dir, 'references/hello-grid.js'));
    await fs.symlink(target, path.join(dir, 'references/hello-grid.js'));
    assert.throws(() => host._ensureWorkspace(session), /regular workspace file/);
    assert.equal(await fs.readFile(target, 'utf8'), 'KEEP');
}));

function starterHarness() {
    const saved = new Map();
    const commands = new Map(), actions = new Map(), kinds = new Map();
    let uiModule;
    let failSave = false;
    function ui() {
        const windows = new Set();
        return { windowManager: { windows }, api: {
            registerWindowKind(kind, build) {
                kinds.set(kind, build);
                return () => {
                    if (kinds.get(kind) !== build) return;
                    kinds.delete(kind);
                    for (const win of [...uiModule.windowManager.windows]) if (win.kind === kind) win.close();
                };
            },
            registerModuleAction(action, { owner }) {
                assert.equal(owner, 'ext.ai-dev-workspace');
                actions.set(action.id, action);
                return () => actions.delete(action.id);
            },
            createWindow(options) {
                const win = { ...options, activated: false, activate() { this.activated = true; },
                    close() { windows.delete(win); options.onDispose?.(); } };
                windows.add(win);
                return win;
            }
        } };
    }
    uiModule = ui();
    const grid = { moduleId: 'ext.ai-dev-workspace',
        storage: { get: (key, fallback) => saved.get(key) ?? fallback,
            set(key, value) { if (failSave) throw Error('Disk unavailable'); saved.set(key, value); } },
        modules: { get(id) {
            if (id === 'core.ui') return uiModule;
            if (id === 'core.console') return { api: { registerCommand(name, run, help, { owner }) {
                assert.equal(owner, grid.moduleId); commands.set(name, run); return () => commands.delete(name);
            } } };
        } }
    };
    const context = previousState => {
        const controller = new AbortController(), disposers = [];
        return { previousState, signal: controller.signal, use: fn => disposers.push(fn),
            dispose() { controller.abort(); for (const fn of disposers.reverse()) fn(); } };
    };
    const instance = Object.assign({}, starter);
    return { instance, grid, saved, commands, actions, kinds, context,
        windows: () => uiModule.windowManager.windows,
        failSave: () => { failSave = true; },
        reloadUI() {
            const descriptors = [...uiModule.windowManager.windows].map(win => ({ kind: win.kind, params: win.params }));
            for (const win of [...uiModule.windowManager.windows]) win.close();
            uiModule = ui();
            for (const record of descriptors) uiModule.api.createWindow({ ...record, ...kinds.get(record.kind)() });
        }
    };
}

async function withDOM(run) {
    const previous = globalThis.document;
    globalThis.document = { createElement: tag => ({ tag, style: {}, children: [], textContent: '',
        append(...nodes) { this.children.push(...nodes); }, setAttribute() {} }) };
    try { await run(); } finally { globalThis.document = previous; }
}

test('starter opens once on demand, persists after save, and reports failed writes honestly', async () => withDOM(async () => {
    const h = starterHarness(), ctx = h.context();
    h.instance.onLoad(h.grid, ctx);
    assert.equal(h.windows().size, 0);
    const win = h.commands.get('workspace_demo')();
    const view = [...h.instance.views][0];
    view.increment.onclick();
    assert.equal(h.saved.get('count'), 1);
    assert.equal(view.value.textContent, 'Count: 1');
    assert.equal(h.instance.open(), win);
    assert.equal(h.windows().size, 1);
    h.failSave();
    view.increment.onclick();
    assert.equal(h.instance.count, 1);
    assert.match(view.status.textContent, /Could not save: Disk unavailable/);
    win.close();
    assert.equal(view.increment.onclick, null);
    assert.equal(h.instance.views.size, 0);
    ctx.dispose();
}));

test('starter survives own and UI reloads, cancels old callbacks, and cleans up without erasing saved state', async () => withDOM(async () => {
    const h = starterHarness();
    let ctx = h.context();
    h.instance.onLoad(h.grid, ctx);
    h.instance.open();
    const oldClick = [...h.instance.views][0].increment.onclick;
    oldClick();
    h.reloadUI();
    h.instance.open();
    assert.equal(h.windows().size, 1);
    assert.equal(h.instance.views.size, 1);
    for (let i = 0; i < 2; i++) {
        const state = h.instance.onUnload(h.grid, { reloading: true });
        ctx.dispose();
        assert.equal(h.windows().size, 0);
        ctx = h.context(state);
        h.instance.onLoad(h.grid, ctx);
        assert.equal(h.windows().size, 1);
        assert.equal(h.commands.size, 1);
        assert.equal(h.actions.size, 1);
        assert.equal(h.kinds.size, 1);
    }
    oldClick();
    assert.equal(h.saved.get('count'), 1);
    h.instance.onDisable();
    assert.equal(h.windows().size, 0);
    assert.equal(h.instance.open(), null);
    h.instance.onEnable();
    h.instance.open();
    assert.equal([...h.instance.views][0].value.textContent, 'Count: 1');
    h.instance.onUnload(h.grid, { reloading: false }); ctx.dispose();
    assert.equal(h.windows().size, 0);
    assert.equal(h.commands.size + h.actions.size + h.kinds.size, 0);
    assert.equal(h.saved.get('count'), 1);
}));
