// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

process.env.GRID_DISABLE_P2P = 'true';

import {
    classifySourceRemote,
    compareVersions,
    createUpdateService,
    parseRepositorySlug,
    verifyFetchedGitHubHead
} from '../server/update.js';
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
        version: '0.0.1',
        repository: 'github:example/grid-update-fixture',
        // The build outcome is driven by the test process's environment so a
        // failure can be simulated (and later cleared) without new commits.
        scripts: { build: 'node -e "process.exit(process.env.GRID_TEST_BUILD_FAIL ? 1 : 0)"' }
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

test('a failed build is retried on the next apply instead of reporting up to date', async (t) => {
    const { workDir, installDir } = await makeRepos(t);
    await pushCommit(workDir, 'src/app.js', 'export const version = 2;\n', 'renderer change');

    process.env.GRID_TEST_BUILD_FAIL = '1';
    t.after(() => { delete process.env.GRID_TEST_BUILD_FAIL; });

    const update = service(installDir);
    const failed = await update.apply({ wait: true });
    assert.equal(failed.result.ok, false);
    assert.equal(failed.result.reason, 'build-failed');
    assert.equal(await headOf(installDir), await headOf(workDir),
        'the fast-forward landed even though the build failed');

    // Git now reports up to date, but the install is not consistent with the
    // checked-out code; the next apply must redo the build, not declare
    // success.
    delete process.env.GRID_TEST_BUILD_FAIL;
    const retried = await update.apply({ wait: true });
    assert.equal(retried.result.ok, true);
    assert.equal(retried.result.reason, 'updated');
    assert.equal(retried.result.reloadNeeded, true);
    assert.equal(stepById(retried.job, 'build').status, 'ok');

    // Once the setup completed, a further apply really is up to date.
    const clean = await update.apply({ wait: true });
    assert.equal(clean.result.reason, 'up-to-date');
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

test('source remote policy only permits authenticated transports', () => {
    assert.deepEqual(classifySourceRemote('/tmp/grid-origin.git'), {
        allowed: true, transport: 'local', verification: null
    });
    assert.deepEqual(classifySourceRemote('file:///tmp/grid-origin.git'), {
        allowed: true, transport: 'local', verification: null
    });
    assert.deepEqual(classifySourceRemote('dir/user@host:repo.git'), {
        allowed: true, transport: 'local', verification: null
    });
    assert.deepEqual(classifySourceRemote('git@github.com:TheCuriousNerd/grid.git'), {
        allowed: true, transport: 'ssh', verification: null
    });
    assert.deepEqual(classifySourceRemote('github-work:TheCuriousNerd/grid.git'), {
        allowed: true, transport: 'ssh', verification: null
    });
    assert.deepEqual(classifySourceRemote('[::1]:TheCuriousNerd/grid.git'), {
        allowed: true, transport: 'ssh', verification: null
    });
    assert.deepEqual(classifySourceRemote('ssh://git@github.com/TheCuriousNerd/grid.git'), {
        allowed: true, transport: 'ssh', verification: null
    });
    assert.deepEqual(classifySourceRemote('ssh://git@github.com:22/TheCuriousNerd/grid.git'), {
        allowed: true, transport: 'ssh', verification: null
    });
    assert.deepEqual(classifySourceRemote('https://github.com/TheCuriousNerd/grid.git'), {
        allowed: true,
        transport: 'https',
        verification: 'github-api',
        slug: { owner: 'TheCuriousNerd', repo: 'grid' }
    });
    assert.deepEqual(classifySourceRemote('https://user@github.com:443/owner/repo.git'), {
        allowed: true,
        transport: 'https',
        verification: 'github-api',
        slug: { owner: 'owner', repo: 'repo' }
    });
    assert.equal(classifySourceRemote('http://github.com/a/b.git').allowed, false);
    assert.deepEqual(classifySourceRemote('http://user@host:80/repo.git'), {
        allowed: false, reason: 'untrusted-source-remote'
    });
    assert.equal(classifySourceRemote('git://github.com/a/b.git').allowed, false);
    assert.equal(classifySourceRemote('git://user@github.com:9418/a/b.git').allowed, false);
    assert.equal(classifySourceRemote('https://gitlab.com/a/b.git').allowed, false);
    assert.deepEqual(classifySourceRemote('https://user@gitlab.com:443/a/b.git'), {
        allowed: false, reason: 'unverifiable-source-remote'
    });
    assert.deepEqual(classifySourceRemote('//user@github.com:443/owner/repo.git'), {
        allowed: true, transport: 'local', verification: null
    });
    assert.deepEqual(classifySourceRemote('https:/user@github.com:443/owner/repo.git'), {
        allowed: false, reason: 'unverifiable-source-remote'
    });
    assert.deepEqual(classifySourceRemote('HTTP:github.com/owner/repo.git'), {
        allowed: false, reason: 'unverifiable-source-remote'
    });
    assert.deepEqual(classifySourceRemote('ext::sh -c true'), {
        allowed: false, reason: 'unverifiable-source-remote'
    });
});

test('GitHub API attests the exact fetched source branch head', async () => {
    const fetchedHead = 'a'.repeat(40);
    let request = null;
    const verified = await verifyFetchedGitHubHead({
        slug: { owner: 'TheCuriousNerd', repo: 'grid' },
        ref: 'feature/security-fix',
        fetchedHead,
        token: 'test-token',
        fetchImpl: async (url, options) => {
            request = { url, options };
            return { ok: true, status: 200, json: async () => ({ sha: fetchedHead }) };
        }
    });
    assert.equal(verified.ok, true);
    assert.match(request.url, /\/commits\/feature%2Fsecurity-fix$/);
    assert.equal(request.options.headers.Authorization, 'Bearer test-token');

    const mismatch = await verifyFetchedGitHubHead({
        slug: { owner: 'TheCuriousNerd', repo: 'grid' },
        ref: 'main',
        fetchedHead,
        fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ sha: 'b'.repeat(40) })
        })
    });
    assert.deepEqual(mismatch, {
        ok: false,
        reason: 'source-head-mismatch',
        detail: 'the fetched branch head does not match GitHub API'
    });
});

test('source updates reject an unauthenticated HTTP remote before fetching', async (t) => {
    const { workDir, installDir } = await makeRepos(t);
    await pushCommit(workDir, 'README.md', 'fixture 2\n', 'upstream work');
    const originalHead = await headOf(installDir);
    await git(installDir, 'remote', 'set-url', 'origin', 'http://user@host:80/repo.git');

    const update = service(installDir);
    const checked = await update.check();
    assert.equal(checked.reason, 'untrusted-source-remote');

    const applied = await update.apply({ wait: true });
    assert.equal(applied.result.ok, false);
    assert.equal(applied.result.reason, 'untrusted-source-remote');
    assert.equal(stepById(applied.job, 'fetch'), null);
    assert.equal(await headOf(installDir), originalHead);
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

    // The one accepted check parameter is a closed enum; anything else is a
    // 400, never a command.
    const badChannel = await new Promise((resolve, reject) => {
        const outgoing = http.request({
            hostname: '127.0.0.1',
            port: started.port,
            path: '/api/update/check',
            method: 'POST',
            headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' }
        }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode,
                body: Buffer.concat(chunks).toString('utf8')
            }));
        });
        outgoing.once('error', reject);
        outgoing.end(JSON.stringify({ channel: 'evil; rm -rf /' }));
    });
    assert.equal(badChannel.status, 400);
    assert.match(badChannel.body, /Unknown update channel/);

    // The service is exported for direct use; the HTTP surface is the same
    // instance.
    assert.ok(started.updateService);
    assert.equal(typeof started.updateService.getStatus, 'function');
});

test('apply is host-machine only: a trusted proxied origin may read but never apply', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-update-proxied-'));
    const savedTrusted = process.env.GRID_TRUSTED_ORIGINS;
    process.env.GRID_TRUSTED_ORIGINS = 'https://mac.tailnet.ts.net';
    t.after(() => {
        if (savedTrusted !== undefined) process.env.GRID_TRUSTED_ORIGINS = savedTrusted;
        else delete process.env.GRID_TRUSTED_ORIGINS;
        return fs.rm(dataDir, { recursive: true, force: true });
    });

    const started = await startServer(31260, dataDir, null);
    t.after(() => closeStartedServer(started));

    // The proxied client passes the renderer guard: it may see update state.
    const read = await request(started.port, '/api/update/status', {
        headers: { Origin: 'https://mac.tailnet.ts.net' }
    });
    assert.equal(read.status, 200);

    // But applying runs child processes on the host; only a loopback browser
    // origin (or a genuine local tool) may do that.
    const apply = await request(started.port, '/api/update/apply', {
        method: 'POST',
        headers: { Origin: 'https://mac.tailnet.ts.net' }
    });
    assert.equal(apply.status, 403);
    assert.match(apply.body, /applied from this machine/);
});

// --- Release channel ---------------------------------------------------------

test('compareVersions orders dotted versions with pre-release rules', () => {
    assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
    assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
    assert.equal(compareVersions('1.2.10', '1.2.9'), 1);
    assert.equal(compareVersions('0.1.0', '0.0.9'), 1);
    assert.equal(compareVersions('1.0.0', '1.0'), 0);
    assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
    assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.1'), 1);
    assert.equal(compareVersions('v0.0.1', '0.0.0'), 1);
});

test('parseRepositorySlug reads the documented repository spellings', () => {
    assert.deepEqual(parseRepositorySlug('github:TheCuriousNerd/grid'),
        { owner: 'TheCuriousNerd', repo: 'grid' });
    assert.deepEqual(parseRepositorySlug('TheCuriousNerd/grid'),
        { owner: 'TheCuriousNerd', repo: 'grid' });
    assert.deepEqual(parseRepositorySlug({ type: 'git', url: 'https://github.com/TheCuriousNerd/grid.git' }),
        { owner: 'TheCuriousNerd', repo: 'grid' });
    assert.deepEqual(parseRepositorySlug('git+https://github.com/a/b.git'),
        { owner: 'a', repo: 'b' });
    assert.deepEqual(parseRepositorySlug('git@github.com:a/b.git'),
        { owner: 'a', repo: 'b' });
    assert.equal(parseRepositorySlug('https://gitlab.com/a/b'), null);
    assert.equal(parseRepositorySlug(undefined), null);
});

// A packaged-install stand-in: a directory with a package.json but no .git.
async function makePackagedRoot(t, { version = '0.1.0', repository = 'github:TheCuriousNerd/grid' } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-update-packaged-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const pkg = { name: 'grid', version };
    if (repository) pkg.repository = repository;
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg));
    return dir;
}

function releaseResponse(release, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => release
    };
}

test('a packaged install defaults to the release channel and detects a newer release', async (t) => {
    const root = await makePackagedRoot(t, { version: '0.1.0' });
    const requested = [];
    const update = createUpdateService({
        repoRoot: root,
        logger: quietLogger,
        fetchImpl: async (url) => {
            requested.push(url);
            return releaseResponse({
                tag_name: 'v0.2.0',
                name: 'Grid 0.2.0',
                published_at: '2026-07-01T00:00:00Z',
                html_url: 'https://github.com/TheCuriousNerd/grid/releases/tag/v0.2.0',
                body: 'notes',
                assets: [{
                    name: 'Grid-0.2.0.dmg',
                    size: 123,
                    url: 'https://api.github.com/repos/TheCuriousNerd/grid/releases/assets/1',
                    browser_download_url: 'https://example.com/grid.dmg'
                }]
            });
        }
    });

    const status = await update.getStatus();
    assert.equal(status.supported, false, 'the source channel is unsupported without .git');
    assert.equal(status.defaultChannel, 'release');
    assert.equal(status.appVersion, '0.1.0');
    assert.equal(status.repository, 'TheCuriousNerd/grid');
    assert.equal(status.channels.release.configured, true);

    const checked = await update.check({ channel: 'auto' });
    assert.equal(checked.channel, 'release');
    assert.equal(checked.newer, true);
    assert.equal(checked.latest.tag, 'v0.2.0');
    assert.equal(checked.latest.assets.length, 1);
    assert.equal(
        checked.latest.assets[0].apiUrl,
        'https://api.github.com/repos/TheCuriousNerd/grid/releases/assets/1'
    );
    assert.match(requested[0], /repos\/TheCuriousNerd\/grid\/releases\/latest/);

    const after = await update.getStatus();
    assert.equal(after.lastReleaseCheck.latest.tag, 'v0.2.0');
});

test('release check reports current, missing releases, and missing config honestly', async (t) => {
    const current = createUpdateService({
        repoRoot: await makePackagedRoot(t, { version: '0.2.0' }),
        logger: quietLogger,
        fetchImpl: async () => releaseResponse({ tag_name: 'v0.2.0', html_url: 'https://x', assets: [] })
    });
    const same = await current.check({ channel: 'release' });
    assert.equal(same.newer, false);

    const noReleases = createUpdateService({
        repoRoot: await makePackagedRoot(t),
        logger: quietLogger,
        fetchImpl: async () => releaseResponse(null, 404)
    });
    const missing = await noReleases.check({ channel: 'release' });
    assert.equal(missing.reason, 'no-releases');

    const noConfig = createUpdateService({
        repoRoot: await makePackagedRoot(t, { repository: null }),
        logger: quietLogger,
        fetchImpl: async () => { throw new Error('must not be called'); }
    });
    const unconfigured = await noConfig.check({ channel: 'release' });
    assert.equal(unconfigured.supported, false);
    assert.equal(unconfigured.reason, 'no-repository-config');

    const offline = createUpdateService({
        repoRoot: await makePackagedRoot(t),
        logger: quietLogger,
        fetchImpl: async () => { throw new Error('network unreachable'); }
    });
    const failed = await offline.check({ channel: 'release' });
    assert.equal(failed.reason, 'release-check-failed');
    assert.match(failed.detail, /network unreachable/);
});

test('a release check authenticates with a token when one is configured, and not otherwise', async (t) => {
    const savedGh = process.env.GH_TOKEN;
    const savedGithub = process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    t.after(() => {
        if (savedGh !== undefined) process.env.GH_TOKEN = savedGh;
        if (savedGithub !== undefined) process.env.GITHUB_TOKEN = savedGithub;
    });

    const root = await makePackagedRoot(t);
    const seen = [];
    const fetchImpl = async (_url, init) => {
        seen.push(init.headers.Authorization || null);
        return releaseResponse({ tag_name: 'v0.2.0', html_url: 'https://x', assets: [] });
    };

    const withToken = createUpdateService({
        repoRoot: root, logger: quietLogger, fetchImpl, githubToken: 'test-token'
    });
    await withToken.check({ channel: 'release' });
    assert.equal(seen[0], 'Bearer test-token');

    const withoutToken = createUpdateService({ repoRoot: root, logger: quietLogger, fetchImpl });
    await withoutToken.check({ channel: 'release' });
    assert.equal(seen[1], null, 'no token means no Authorization header');

    // A getter is consulted per check, so a token stored or cleared
    // mid-session applies without recreating the service.
    let liveToken = null;
    const withGetter = createUpdateService({
        repoRoot: root, logger: quietLogger, fetchImpl, githubToken: () => liveToken
    });
    await withGetter.check({ channel: 'release' });
    assert.equal(seen[2], null, 'an empty getter adds no header');
    liveToken = 'stored-token';
    await withGetter.check({ channel: 'release' });
    assert.equal(seen[3], 'Bearer stored-token', 'the same service picks up a newly stored token');
    const status = await withGetter.getStatus();
    assert.equal(status.channels.release.tokenConfigured, true,
        'status reports token presence without exposing the value');
    assert.ok(!JSON.stringify(status).includes('stored-token'),
        'the token value never appears in status output');

    const throwingGetter = createUpdateService({
        repoRoot: root, logger: quietLogger, fetchImpl,
        githubToken: () => { throw new Error('settings unreadable'); }
    });
    const degraded = await throwingGetter.check({ channel: 'release' });
    assert.equal(seen[4], null, 'a throwing getter degrades to unauthenticated');
    assert.equal(degraded.supported, true, 'the check itself still runs');
});

test('a git checkout keeps the source channel as default but can check releases explicitly', async (t) => {
    const { installDir } = await makeRepos(t);
    const update = createUpdateService({
        repoRoot: installDir,
        logger: quietLogger,
        fetchImpl: async () => releaseResponse({ tag_name: 'v9.9.9', html_url: 'https://x', assets: [] })
    });
    const status = await update.getStatus();
    assert.equal(status.defaultChannel, 'source');

    const sourceCheck = await update.check();
    assert.equal(sourceCheck.channel, 'source');

    const releaseCheck = await update.check({ channel: 'release' });
    assert.equal(releaseCheck.channel, 'release');
    assert.equal(releaseCheck.newer, true, 'v9.9.9 beats the fixture version 0.0.1');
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
