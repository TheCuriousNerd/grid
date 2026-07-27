// Self-update for source checkouts.
//
// "Update" here means: fast-forward the local git checkout to its upstream,
// reinstall dependencies when the lockfile changed, and rebuild the renderer
// bundle when renderer sources changed. That is only meaningful when Grid is
// running out of a git working tree — a packaged Electron app ships dist/ and
// server/ inside its bundle with no .git, so the service reports itself
// unsupported there instead of guessing.
//
// Security posture, in order of importance:
//   * These functions run child processes on the host machine. The HTTP routes
//     that call them sit behind the same loopback-address + trusted-origin
//     guard as /api/storage, so only this machine's own Grid renderer can
//     reach them.
//   * No caller input ever reaches a command line. Every git/npm invocation is
//     execFile (no shell) with a fixed argv built here; the HTTP layer accepts
//     no parameters for these routes at all.
//   * Updates never rewrite local work: a dirty working tree refuses to
//     update, and the merge is --ff-only, so a checkout with local commits
//     fails cleanly rather than merging or rebasing.
//   * One update at a time. A second apply while one runs is refused, and
//     check() is skipped while an apply is in flight.

import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

const GIT_TIMEOUT_MS = 2 * 60_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const BUILD_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_LOG_LINES = 500;
const MAX_CHANGELOG_ENTRIES = 50;

// Paths whose changes the running server/Electron process cannot pick up
// without a restart.
const SERVER_PATH_PREFIXES = ['server/', 'electron/', 'scripts/'];
// Paths that feed the built renderer bundle.
const RENDERER_PATH_PREFIXES = ['src/', 'public/'];
const RENDERER_FILES = new Set(['index.html', 'vite.config.js']);
const DEPENDENCY_FILES = new Set(['package.json', 'package-lock.json']);

function classifyChangedFiles(files) {
    const result = { server: false, renderer: false, dependencies: false };
    for (const file of files) {
        if (DEPENDENCY_FILES.has(file)) {
            result.dependencies = true;
            // package.json also feeds the build (e.g. dependency versions).
            result.renderer = true;
            result.server = true;
            continue;
        }
        if (SERVER_PATH_PREFIXES.some((prefix) => file.startsWith(prefix))) {
            result.server = true;
        }
        if (RENDERER_FILES.has(file) ||
            RENDERER_PATH_PREFIXES.some((prefix) => file.startsWith(prefix))) {
            result.renderer = true;
        }
    }
    return result;
}

export function createUpdateService({ repoRoot, logger = console } = {}) {
    const root = path.resolve(repoRoot || process.cwd());
    // .git is a directory in a normal clone and a file in a worktree; both are
    // a usable checkout.
    const isCheckout = fs.existsSync(path.join(root, '.git'));

    // npm is invoked through its own executable name and resolved from PATH.
    // Windows ships npm as a .cmd shim that execFile cannot start directly.
    const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';

    let gitAvailable = null; // resolved lazily; null = not probed yet

    const state = {
        phase: 'idle', // idle | checking | updating
        lastCheck: null,
        job: null,
        lastJob: null
    };

    function run(command, args, { timeout, step } = {}) {
        return new Promise((resolve) => {
            execFile(command, args, {
                cwd: root,
                timeout: timeout || GIT_TIMEOUT_MS,
                maxBuffer: MAX_OUTPUT_BYTES,
                windowsHide: true
            }, (error, stdout, stderr) => {
                resolve({
                    ok: !error,
                    code: error ? (error.code ?? 1) : 0,
                    timedOut: error?.killed === true,
                    stdout: String(stdout || ''),
                    stderr: String(stderr || ''),
                    step
                });
            });
        });
    }

    const git = (args, options = {}) => run('git', args, options);

    async function probeGit() {
        if (gitAvailable !== null) return gitAvailable;
        const probe = await git(['--version']);
        gitAvailable = probe.ok;
        return gitAvailable;
    }

    async function supported() {
        if (!isCheckout) return { supported: false, reason: 'not-a-git-checkout' };
        if (!(await probeGit())) return { supported: false, reason: 'git-unavailable' };
        return { supported: true };
    }

    // The branch's configured upstream, or origin/<branch> when tracking was
    // never set up. Detached HEAD has no answer and reports as such.
    async function resolveUpstream() {
        const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
        const branchName = branch.stdout.trim();
        if (!branch.ok || !branchName || branchName === 'HEAD') {
            return { branch: null, upstream: null, reason: 'detached-head' };
        }
        const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
        if (upstream.ok && upstream.stdout.trim()) {
            return { branch: branchName, upstream: upstream.stdout.trim() };
        }
        const fallback = `origin/${branchName}`;
        const exists = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/${fallback}`]);
        if (exists.ok) return { branch: branchName, upstream: fallback };
        return { branch: branchName, upstream: null, reason: 'no-upstream' };
    }

    async function headInfo() {
        const [commit, commitTime, status] = await Promise.all([
            git(['rev-parse', '--short', 'HEAD']),
            git(['log', '-1', '--format=%cI', 'HEAD']),
            git(['status', '--porcelain'])
        ]);
        return {
            commit: commit.ok ? commit.stdout.trim() : null,
            commitTime: commitTime.ok ? commitTime.stdout.trim() : null,
            dirty: status.ok ? status.stdout.trim().length > 0 : null
        };
    }

    async function compareWithUpstream(upstream) {
        const counts = await git(['rev-list', '--left-right', '--count', `HEAD...${upstream}`]);
        if (!counts.ok) return { ahead: null, behind: null };
        const [ahead, behind] = counts.stdout.trim().split(/\s+/).map((value) => Number(value));
        return {
            ahead: Number.isInteger(ahead) ? ahead : null,
            behind: Number.isInteger(behind) ? behind : null
        };
    }

    async function changelog(upstream) {
        const log = await git([
            'log', '--pretty=format:%h%x09%cI%x09%s',
            `HEAD..${upstream}`, `-n`, String(MAX_CHANGELOG_ENTRIES)
        ]);
        if (!log.ok || !log.stdout.trim()) return [];
        return log.stdout.trim().split('\n').map((line) => {
            const [commit, time, ...subject] = line.split('\t');
            return { commit, time, subject: subject.join('\t') };
        });
    }

    async function check() {
        const support = await supported();
        if (!support.supported) return { ...support, checkedAt: new Date().toISOString() };
        if (state.phase !== 'idle') {
            return { supported: true, busy: state.phase, checkedAt: new Date().toISOString() };
        }
        state.phase = 'checking';
        try {
            const target = await resolveUpstream();
            if (!target.upstream) {
                const result = {
                    supported: true,
                    branch: target.branch,
                    upstream: null,
                    reason: target.reason,
                    checkedAt: new Date().toISOString()
                };
                state.lastCheck = result;
                return result;
            }
            const [remote] = target.upstream.split('/');
            const fetch = await git(['fetch', '--quiet', remote]);
            if (!fetch.ok) {
                const result = {
                    supported: true,
                    branch: target.branch,
                    upstream: target.upstream,
                    reason: 'fetch-failed',
                    detail: (fetch.stderr || fetch.stdout).trim().slice(0, 2000),
                    checkedAt: new Date().toISOString()
                };
                state.lastCheck = result;
                return result;
            }
            const comparison = await compareWithUpstream(target.upstream);
            const result = {
                supported: true,
                branch: target.branch,
                upstream: target.upstream,
                ahead: comparison.ahead,
                behind: comparison.behind,
                commits: comparison.behind > 0 ? await changelog(target.upstream) : [],
                checkedAt: new Date().toISOString()
            };
            state.lastCheck = result;
            return result;
        } finally {
            if (state.phase === 'checking') state.phase = 'idle';
        }
    }

    function jobLog(job, line) {
        if (job.log.length >= MAX_LOG_LINES) return;
        const entry = `[${new Date().toISOString()}] ${line}`;
        job.log.push(entry);
        logger?.log?.(`[Update] ${line}`);
    }

    function jobStep(job, id, label) {
        const step = { id, label, status: 'running', detail: null };
        job.steps.push(step);
        jobLog(job, label);
        return {
            ok(detail = null) {
                step.status = 'ok';
                step.detail = detail;
                if (detail) jobLog(job, `${label}: ${detail}`);
            },
            skip(detail = null) {
                step.status = 'skipped';
                step.detail = detail;
                jobLog(job, `${label}: skipped${detail ? ` (${detail})` : ''}`);
            },
            fail(detail = null) {
                step.status = 'failed';
                step.detail = detail;
                jobLog(job, `${label}: FAILED${detail ? ` — ${detail}` : ''}`);
            }
        };
    }

    function failureDetail(result) {
        if (result.timedOut) return 'timed out';
        const output = `${result.stderr || ''}\n${result.stdout || ''}`.trim();
        return output.slice(0, 2000) || `exit code ${result.code}`;
    }

    async function runApply(job) {
        const target = await resolveUpstream();
        if (!target.upstream) {
            jobStep(job, 'resolve', 'Resolve upstream').fail(target.reason || 'no upstream');
            return { ok: false, reason: target.reason || 'no-upstream' };
        }
        job.branch = target.branch;
        job.upstream = target.upstream;

        const cleanStep = jobStep(job, 'clean', 'Verify working tree is clean');
        const status = await git(['status', '--porcelain']);
        if (!status.ok) {
            cleanStep.fail(failureDetail(status));
            return { ok: false, reason: 'status-failed' };
        }
        if (status.stdout.trim().length > 0) {
            cleanStep.fail('working tree has local changes; update refuses to touch them');
            return { ok: false, reason: 'dirty-working-tree' };
        }
        cleanStep.ok();

        const fetchStep = jobStep(job, 'fetch', `Fetch ${target.upstream.split('/')[0]}`);
        const fetch = await git(['fetch', '--quiet', target.upstream.split('/')[0]]);
        if (!fetch.ok) {
            fetchStep.fail(failureDetail(fetch));
            return { ok: false, reason: 'fetch-failed' };
        }
        fetchStep.ok();

        const before = await git(['rev-parse', 'HEAD']);
        const oldHead = before.ok ? before.stdout.trim() : null;

        const comparison = await compareWithUpstream(target.upstream);
        if (comparison.behind === 0) {
            jobStep(job, 'merge', `Fast-forward to ${target.upstream}`).skip('already up to date');
            return { ok: true, reason: 'up-to-date', oldHead, newHead: oldHead };
        }

        const mergeStep = jobStep(job, 'merge', `Fast-forward to ${target.upstream}`);
        const merge = await git(['merge', '--ff-only', target.upstream]);
        if (!merge.ok) {
            mergeStep.fail(failureDetail(merge));
            return { ok: false, reason: 'not-fast-forward' };
        }
        const after = await git(['rev-parse', 'HEAD']);
        const newHead = after.ok ? after.stdout.trim() : null;
        mergeStep.ok(`${oldHead?.slice(0, 7)} → ${newHead?.slice(0, 7)}`);

        const diff = await git(['diff', '--name-only', `${oldHead}..${newHead}`]);
        const changedFiles = diff.ok
            ? diff.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
            : [];
        const changes = classifyChangedFiles(changedFiles);
        job.changedFiles = changedFiles.length;

        const installStep = jobStep(job, 'install', 'Install dependencies');
        if (changes.dependencies) {
            const install = await run(npmCommand, ['install', '--no-audit', '--no-fund'], {
                timeout: INSTALL_TIMEOUT_MS,
                step: 'install'
            });
            if (!install.ok) {
                installStep.fail(failureDetail(install));
                return {
                    ok: false, reason: 'install-failed', oldHead, newHead,
                    restartNeeded: changes.server, reloadNeeded: changes.renderer
                };
            }
            installStep.ok();
        } else {
            installStep.skip('no dependency changes');
        }

        const buildStep = jobStep(job, 'build', 'Rebuild renderer bundle');
        if (changes.renderer) {
            const build = await run(npmCommand, ['run', 'build'], {
                timeout: BUILD_TIMEOUT_MS,
                step: 'build'
            });
            if (!build.ok) {
                buildStep.fail(failureDetail(build));
                return {
                    ok: false, reason: 'build-failed', oldHead, newHead,
                    restartNeeded: changes.server, reloadNeeded: changes.renderer
                };
            }
            buildStep.ok();
        } else {
            buildStep.skip('no renderer changes');
        }

        return {
            ok: true,
            reason: 'updated',
            oldHead,
            newHead,
            restartNeeded: changes.server,
            reloadNeeded: changes.renderer
        };
    }

    // Starts an update job and returns immediately; the caller polls
    // getStatus() for progress. An npm install or build can outlast every HTTP
    // timeout, so the route must never wait for the job. `wait: true` exists
    // for direct callers (tests) that want the final result.
    async function apply({ wait = false } = {}) {
        const support = await supported();
        if (!support.supported) return { started: false, ...support };
        // Checked and claimed in one synchronous block: a second apply that
        // raced past supported() sees the phase this one just set.
        if (state.phase !== 'idle') {
            return { started: false, supported: true, busy: state.phase };
        }
        state.phase = 'updating';
        const job = {
            startedAt: new Date().toISOString(),
            finishedAt: null,
            branch: null,
            upstream: null,
            changedFiles: 0,
            steps: [],
            log: [],
            result: null
        };
        state.job = job;
        const done = (async () => {
            try {
                job.result = await runApply(job);
            } catch (error) {
                jobLog(job, `Unexpected failure: ${error?.message || error}`);
                job.result = { ok: false, reason: 'unexpected-error' };
            } finally {
                job.finishedAt = new Date().toISOString();
                state.lastJob = job;
                state.job = null;
                state.phase = 'idle';
                // A completed update invalidates the previous check result.
                if (job.result?.ok && job.result.reason === 'updated') state.lastCheck = null;
            }
            return job.result;
        })();
        if (wait) {
            const result = await done;
            return { started: true, supported: true, result, job: describeJob(job) };
        }
        return { started: true, supported: true };
    }

    function describeJob(job) {
        if (!job) return null;
        return {
            startedAt: job.startedAt,
            finishedAt: job.finishedAt,
            branch: job.branch,
            upstream: job.upstream,
            changedFiles: job.changedFiles,
            steps: job.steps.map((step) => ({ ...step })),
            log: [...job.log],
            result: job.result ? { ...job.result } : null
        };
    }

    async function getStatus() {
        const support = await supported();
        if (!support.supported) {
            return { ...support, phase: 'idle' };
        }
        const [head, target] = await Promise.all([headInfo(), resolveUpstream()]);
        return {
            supported: true,
            phase: state.phase,
            branch: target.branch,
            upstream: target.upstream,
            ...head,
            lastCheck: state.lastCheck,
            job: describeJob(state.job || state.lastJob)
        };
    }

    return { getStatus, check, apply, repoRoot: root };
}
