import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

process.env.GRID_DISABLE_P2P = 'true';

import { createUpdateService } from '../server/update.js';
import { startServer } from '../server/server.js';
import { resolveServerApiBase } from '../src/core/serverEndpoint.js';

const execFileAsync = promisify(execFile);

// Commit identity is supplied per invocation so the suite does not depend on
// (or touch) the machine's git configuration.
function git(cwd, ...args) {
    return execFileAsync('git', [
        '-c', 'user.email=test@grid.invalid',
        '-c', 'user.name=Grid Test',
        '-c', 'commit.gpgsign=false',
        ...args
    ], { cwd });
}

async function writeFileDeep(root, relative, content) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
}

// An "origin" bare repo, an authoring clone to push upstream commits from,
// and an "install" clone that plays the running Grid checkout.
async function makeRepos(t) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-update-test-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));

    const originDir = path.join(base, 'origin.git');
    const workDir = path.join(base, 'work');
    const installDir = path.join(base, 'install');

    await fs.mkdir(originDir);
    await git(originDir, 'init', '--bare', '-b', 'main');
    await git(base, 'clone', originDir, workDir);

    await writeFileDeep(workDir, 'package.json', JSON.stringify({
        name: 'grid-update-fixture',
        private: true,
        scripts: { build: 'node -e "process.exit(0)"' }
    }, null, 2));
    await writeFileDeep(workDir, 'README.md', 'fixture\n');
    await writeFileDeep(workDir, 'src/app.js', 'export const version = 1;\n');
    await writeFileDeep(workDir, 'server/server.js', 'export const server = 1;\n');
    await git(workDir, 'add', '.');
    await git(workDir, 'commit', '-m', 'initial');
    await git(workDir, 'push', '-u', 'origin', 'main');

    await git(base, 'clone', originDir, installDir);
    return { base, originDir, workDir, installDir };
}

async function pushCommit(workDir, relative, content, message) {
    await writeFileDeep(workDir, relative, content);
    await git(workDir, 'add', '.');
    await git(workDir, 'commit', '-m', message);
    await git(workDir, 'push', 'origin', 'main');
}

async function headOf(repoDir) {
    const { stdout } = await git(repoDir, 'rev-parse', 'HEAD');
    return stdout.trim();
}

const quietLogger = { log() {}, warn() {}, error() {} };

function service(repoRoot) {
    return createUpdateService({ repoRoot, logger: quietLogger });
}

function stepById(job, id) {
    return job.steps.find((step) => step.id === id) || null;
}

test('reports unsupported outside a git checkout', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-update-plain-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const update = service(dir);
    const status = await update.getStatus();
    assert.equal(status.supported, false);
    assert.equal(status.reason, 'not-a-git-checkout');

    const applied = await update.apply({ wait: true });
    assert.equal(applied.started, false);
    assert.equal(applied.supported, false);
});

test('check reports how far behind upstream the checkout is', async (t) => {
    const { workDir, installDir } = await makeRepos(t);
    await pushCommit(workDir, 'README.md', 'fixture 2\n', 'first update');
    await pushCommit(workDir, 'README.md', 'fixture 3\n', 'second update');

    const update = service(installDir);
    const result = await update.check();
    assert.equal(result.supported, true);
    assert.equal(result.branch, 'main');
    assert.equal(result.upstream, 'origin/main');
    assert.equal(result.behind, 2);
    assert.equal(result.ahead, 0);
    assert.equal(result.commits.length, 2);
    assert.equal(result.commits[0].subject, 'second update');
});

test('apply fast-forwards and skips install/build when nothing relevant changed', async (t) => {
    const { workDir, installDir } = await makeRepos(t);
    await pushCommit(workDir, 'README.md', 'fixture 2\n', 'docs only');

    const update = service(installDir);
    const applied = await update.apply({ wait: true });
    assert.equal(applied.started, true);
    assert.equal(applied.result.ok, true);
    assert.equal(applied.result.reason, 'updated');
    assert.equal(applied.result.restartNeeded, false);
    assert.equal(applied.result.reloadNeeded, false);
    assert.equal(stepById(applied.job, 'install').status, 'skipped');
    assert.equal(stepById(applied.job, 'build').status, 'skipped');
    assert.equal(await headOf(installDir), await headOf(workDir));
});

test('apply rebuilds when renderer sources changed', async (t) => {
    const { workDir, installDir } = await makeRepos(t);
    await pushCommit(workDir, 'src/app.js', 'export const version = 2;\n', 'renderer change');

    const update = service(installDir);
    const applied = await update.apply({ wait: true });
    assert.equal(applied.result.ok, true);
    assert.equal(applied.result.reloadNeeded, true);
    assert.equal(applied.result.restartNeeded, false);
    assert.equal(stepById(applied.job, 'build').status, 'ok');
    assert.equal(stepById(applied.job, 'install').status, 'skipped');
});

test('apply reports a needed restart when server sources changed', async (t) => {
    const { workDir, installDir } = await makeRepos(t);
    await pushCommit(workDir, 'server/server.js', 'export const server = 2;\n', 'server change');

    const update = service(installDir);
    const applied = await update.apply({ wait: true });
    assert.equal(applied.result.ok, true);
    assert.equal(applied.result.restartNeeded, true);
    assert.equal(applied.result.reloadNeeded, false);
});

test('apply refuses to touch a dirty working tree', async (t) => {
    const { workDir, installDir } = await makeRepos(t);
    await pushCommit(workDir, 'README.md', 'fixture 2\n', 'update');
    await fs.writeFile(path.join(installDir, 'README.md'), 'local edit\n');

    const update = service(installDir);
    const applied = await update.apply({ wait: true });
    assert.equal(applied.result.ok, false);
    assert.equal(applied.result.reason, 'dirty-working-tree');
    // The local edit survives untouched.
    assert.equal(await fs.readFile(path.join(installDir, 'README.md'), 'utf8'), 'local edit\n');
});

test('apply refuses when histories diverged instead of merging', async (t) => {
    const { workDir, installDir } = await makeRepos(t);
    await git(installDir, 'commit', '--allow-empty', '-m', 'local work');
    await pushCommit(workDir, 'README.md', 'fixture 2\n', 'upstream work');

    const update = service(installDir);
    const applied = await update.apply({ wait: true });
    assert.equal(applied.result.ok, false);
    assert.equal(applied.result.reason, 'not-fast-forward');
});

test('apply on an up-to-date checkout is a no-op', async (t) => {
    const { installDir } = await makeRepos(t);

    const update = service(installDir);
    const applied = await update.apply({ wait: true });
    assert.equal(applied.result.ok, true);
    assert.equal(applied.result.reason, 'up-to-date');
});

test('a second apply while one runs is refused', async (t) => {
    const { workDir, installDir } = await makeRepos(t);
    await pushCommit(workDir, 'README.md', 'fixture 2\n', 'update');

    const update = service(installDir);
    const first = update.apply({ wait: true });
    const second = await update.apply();
    assert.equal(second.started, false);
    assert.equal(second.busy, 'updating');
    const finished = await first;
    assert.equal(finished.result.ok, true);
});

// --- HTTP routes -----------------------------------------------------------

function request(port, pathname, { method = 'GET', headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const outgoing = http.request({
            hostname: '127.0.0.1',
            port,
            path: pathname,
            method,
            headers
        }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode,
                body: Buffer.concat(chunks).toString('utf8')
            }));
        });
        outgoing.once('error', reject);
        outgoing.end();
    });
}

async function closeStartedServer(started) {
    for (const socket of started?.wss?.clients || []) {
        try { socket.terminate(); } catch { /* already closed */ }
    }
    if (started?.wss) {
        await new Promise((resolve) => started.wss.close(resolve));
    }
    if (started?.server) {
        await new Promise((resolve, reject) => {
            started.server.close((error) => error ? reject(error) : resolve());
        });
    }
}

test('update routes answer the local renderer and refuse foreign origins', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-update-server-'));
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }));

    const started = await startServer(31240, dataDir, null);
    t.after(() => closeStartedServer(started));

    const allowed = await request(started.port, '/api/update/status', {
        headers: { Origin: 'http://localhost:5173' }
    });
    assert.equal(allowed.status, 200);
    const status = JSON.parse(allowed.body);
    assert.equal(typeof status.supported, 'boolean');
    assert.ok('phase' in status);

    const foreignRead = await request(started.port, '/api/update/status', {
        headers: { Origin: 'https://evil.example' }
    });
    assert.equal(foreignRead.status, 403);
    assert.match(foreignRead.body, /Local Grid update access only/);

    // The mutating routes sit behind the same guard: a foreign origin cannot
    // start child processes even from a loopback connection.
    const foreignApply = await request(started.port, '/api/update/apply', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' }
    });
    assert.equal(foreignApply.status, 403);

    // DNS rebinding shape: no Origin, loopback peer address, but a Host that
    // is not this machine's own name.
    const rebound = await request(started.port, '/api/update/status', {
        headers: { Host: 'evil.example' }
    });
    assert.equal(rebound.status, 403);

    // The service is exported for direct use; the HTTP surface is the same
    // instance.
    assert.ok(started.updateService);
    assert.equal(typeof started.updateService.getStatus, 'function');
});

// --- Renderer endpoint resolution ------------------------------------------

test('resolveServerApiBase matches the storage resolution policy', () => {
    const loopback = { protocol: 'http:', hostname: 'localhost', port: '5173', search: '' };
    assert.equal(
        resolveServerApiBase('/api/update', loopback),
        'http://localhost:312/api/update'
    );

    const proxied = { protocol: 'https:', hostname: 'my-mac.tailnet.ts.net', port: '', search: '' };
    assert.equal(resolveServerApiBase('/api/update', proxied), '/api/update');
});
