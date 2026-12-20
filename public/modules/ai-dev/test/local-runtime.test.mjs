// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { ensureLocalNodeRuntime, localNodeLauncher } from '../server/LocalRuntime.js';
import { minimalChildEnvironment, permissionConfig, codexAppServerArgs } from '../server/CodexAppServerAdapter.js';
import { AgentHost } from '../server/index.js';
import { conversationExport, projectTranscriptEvents } from '../index.js';

async function directory(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-local-runtime-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

test('server-owned Node launcher runs self-contained local assets without inheriting secrets', async t => {
    const root = await directory(t), state = path.join(root, 'host'), work = path.join(root, 'workspace');
    await fs.mkdir(state); await fs.mkdir(work);
    const runtime = ensureLocalNodeRuntime(state, { sharedObjects: [] });
    assert.equal(runtime.bin.startsWith(work + path.sep), false);
    const env = minimalChildEnvironment({ PATH: process.env.PATH, OPENAI_API_KEY: 'private',
        NODE_OPTIONS: '--require=untrusted.js', GRID_NODE: 'untrusted', ELECTRON_RUN_AS_NODE: '1' }, runtime);
    assert.equal(env.GRID_NODE, runtime.node);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined, 'Node mode belongs only to the launcher');
    assert.ok(env.PATH.startsWith(runtime.bin + path.delimiter));
    await fs.writeFile(path.join(work, 'generator.cjs'), `
        const fs=require('node:fs'),zlib=require('node:zlib');
        fs.mkdirSync('generated',{recursive:true});
        fs.writeFileSync('generated/asset.bin',zlib.deflateSync(Buffer.from('local-generator-ok')));
        console.log('generated');
    `);
    const result = process.platform === 'win32'
        ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'node generator.cjs'], { cwd: work, env, encoding: 'utf8' })
        : spawnSync(runtime.node, ['generator.cjs'], { cwd: work, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /generated/);
    assert.ok((await fs.stat(path.join(work, 'generated/asset.bin'))).size > 0);
    const stat = await fs.stat(runtime.node);
    const again = ensureLocalNodeRuntime(state, { sharedObjects: [] });
    assert.deepEqual(again, runtime);
    assert.equal((await fs.stat(runtime.node)).mtimeMs, stat.mtimeMs, 'unchanged runtime does not churn on reconnect');
    const config = permissionConfig(runtime.readPaths);
    assert.match(config, /network=\{enabled=false\}/);
    assert.match(config, /":workspace_roots"=\{"\."="write"\}/);
    for (const file of runtime.readPaths) assert.ok(config.includes(`${JSON.stringify(file)}="read"`));
    assert.doesNotMatch(config, /":root"/);
    assert.ok(codexAppServerArgs({ runtimeReadPaths: runtime.readPaths }).includes(config));
    assert.throws(() => permissionConfig([path.parse(root).root]), /Invalid/);
    assert.throws(() => permissionConfig(['relative']), /Invalid/);
});

test('Electron launcher enables Node mode only for its own execution and quotes runtime paths', () => {
    const posix = localNodeLauncher("/Applications/Grid 'test'.app/Contents/MacOS/Grid Zero", { platform: 'darwin', electron: true });
    assert.match(posix, /export ELECTRON_RUN_AS_NODE=1/);
    assert.ok(posix.includes("'\\''"));
    assert.ok(posix.endsWith(' "$@"\n'));
    const windows = localNodeLauncher('C:\\Test%value\\Grid Zero.exe', { platform: 'win32', electron: true });
    assert.match(windows, /DisableDelayedExpansion/);
    assert.match(windows, /ELECTRON_RUN_AS_NODE=1/);
    assert.ok(windows.includes('"C:\\Test%%value\\Grid Zero.exe" %*'));
});

test('runtime setup refuses writable-workspace symlink substitutions', { skip: process.platform === 'win32' }, async t => {
    const root = await directory(t), state = path.join(root, 'host'), outside = path.join(root, 'workspace');
    await fs.mkdir(state); await fs.mkdir(outside);
    await fs.symlink(outside, path.join(state, 'runtime'));
    assert.throws(() => ensureLocalNodeRuntime(state, { sharedObjects: [] }), /regular private directory/);
    assert.deepEqual(await fs.readdir(outside), []);
    await fs.unlink(path.join(state, 'runtime'));
    const runtime = ensureLocalNodeRuntime(state, { sharedObjects: [] });
    await fs.unlink(runtime.node);
    await fs.symlink(path.join(outside, 'node'), runtime.node);
    assert.throws(() => ensureLocalNodeRuntime(state, { sharedObjects: [] }), /regular file/);
    assert.deepEqual(await fs.readdir(outside), []);
});

test('legacy policy notices remain distinct from failed turns and user decisions in UI and exports', () => {
    const events = [{ kind: 'approval-denied-policy', reason: 'Outside the allowed workspace' },
        { kind: 'turn-completed', status: 'completed' }];
    const items = projectTranscriptEvents(events);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'Blocked by Grid policy');
    assert.match(items[0].text, /No user rejection was recorded/);
    const markdown = conversationExport({ threadId: 'chat', events });
    assert.match(markdown.text, /## Blocked by Grid policy/);
    assert.doesNotMatch(markdown.text, /Codex stopped/);
    const exported = JSON.parse(conversationExport({ threadId: 'chat', events }, 'json').text);
    assert.equal(exported.transcript[0].title, 'Blocked by Grid policy');
    const [failure] = projectTranscriptEvents([{ kind: 'turn-completed', status: 'failed', error: 'A genuine provider failure' }]);
    assert.equal(failure.title, undefined, 'genuine failures keep the normal stopped notice');
});

test('sandbox command escalation prompts the owning profile and records only actual user decisions', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-local-runtime-'));
    const host = new AgentHost({ dataDir: root, adapterName: 'mock' });
    t.after(async () => { await host.close(); await fs.rm(root, { recursive: true, force: true }); });
    const session = { id: 'owner', sockets: new Set(), threads: new Set(), attachments: new Map() };
    const foreign = { id: 'foreign', sockets: new Set(), threads: new Set() };
    host.sessions.set(session.id, session);
    host.sessions.set(foreign.id, foreign);
    const started = await host._startThread(session, { mode: 'module' });
    const responses = [];
    host.adapter.respond = (...args) => responses.push(args);
    const params = { threadId: started.threadId, turnId: 'turn', itemId: 'command', command: 'node generator.cjs',
        reason: 'Use an additional local runtime', additionalPermissions: { filesystem: { read: ['/local/runtime'] } },
        proposedExecpolicyAmendment: ['node'], availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel'] };
    host._onAdapterRequest({ id: 'upstream', method: 'item/commandExecution/requestApproval', params });
    assert.equal(responses.length, 0);
    const [pending] = host.pendingApprovals.values();
    assert.deepEqual(pending.publicRequest.availableDecisions, ['accept', 'decline', 'cancel']);
    assert.equal(pending.publicRequest.command, params.command);
    assert.deepEqual(pending.publicRequest.additionalPermissions, params.additionalPermissions);
    await assert.rejects(host._respondApproval(foreign, { requestId: pending.publicId, decision: 'accept' }), /no longer available/);
    assert.equal(responses.length, 0);
    await host._respondApproval(session, { requestId: pending.publicId, decision: 'decline' });
    assert.deepEqual(responses, [['upstream', { decision: 'decline' }]]);
    assert.equal(host.threads.get(started.threadId).events.at(-1).decision, 'decline');
});

test('automatic host blocks use an explanatory RPC error instead of a fabricated user decline', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-local-runtime-'));
    const host = new AgentHost({ dataDir: root, adapterName: 'mock' });
    t.after(async () => { await host.close(); await fs.rm(root, { recursive: true, force: true }); });
    const adapter = await host._getAdapter(), responses = [];
    adapter.respond = (...args) => responses.push(args);
    host._onAdapterRequest({ id: 'gone', method: 'item/commandExecution/requestApproval', params: { threadId: 'missing' } });
    assert.equal(responses[0][0], 'gone');
    assert.equal(responses[0][1], null);
    assert.equal(responses[0][2].code, -32003);
    assert.match(responses[0][2].message, /No user approval decision was made/);
    assert.match(responses[0][2].message, /no longer available/);
    assert.equal(host.pendingApprovals.size, 0);
});

test('approval expiry reports the missing answer rather than a user rejection', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-local-runtime-'));
    const host = new AgentHost({ dataDir: root, adapterName: 'mock' });
    t.after(async () => { await host.close(); await fs.rm(root, { recursive: true, force: true }); });
    const session = { id: 'owner', sockets: new Set(), threads: new Set() };
    host.sessions.set(session.id, session);
    const started = await host._startThread(session, { mode: 'module' });
    const responses = [];
    host.adapter.respond = (...args) => responses.push(args);
    host._onAdapterRequest({ id: 'expired', method: 'item/commandExecution/requestApproval',
        params: { threadId: started.threadId, turnId: 'turn', command: 'node generator.cjs' } });
    assert.equal(responses.length, 0);
    t.mock.timers.tick(120_000);
    assert.equal(host.pendingApprovals.size, 0);
    assert.equal(responses[0][1], null);
    assert.match(responses[0][2].message, /expired before the user answered/);
    assert.match(responses[0][2].message, /No user approval decision was made/);
    assert.equal(host.threads.get(started.threadId).events.at(-1).kind, 'approval-expired');
});
