// Self-update: two channels.
//
// The SOURCE channel fast-forwards a local git checkout to its upstream,
// reinstalls dependencies when the lockfile changed, and rebuilds the
// renderer bundle when renderer sources changed. That is only meaningful when
// Grid is running out of a git working tree — a packaged Electron app ships
// dist/ and server/ inside its bundle with no .git, so the source channel
// reports itself unsupported there instead of guessing.
//
// The RELEASE channel compares this install's package.json version against
// the newest GitHub Release of the repository named in package.json's
// `repository` field. This service only CHECKS releases — downloading and
// installing a packaged build is the Electron main process's job
// (electron/release-updater.js), because only it holds app-replacement
// authority. In a plain browser the renderer falls back to opening the
// release page.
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
const RELEASE_CHECK_TIMEOUT_MS = 30_000;
const MAX_RELEASE_ASSETS = 20;
const MAX_RELEASE_NOTES_CHARS = 4000;

export const UPDATE_CHANNELS = Object.freeze(['auto', 'source', 'release']);

// package.json `repository` in any of its documented spellings, reduced to a
// GitHub owner/repo pair; null for anything that is not clearly GitHub.
export function parseRepositorySlug(repository) {
    const raw = typeof repository === 'string' ? repository : repository?.url;
    if (typeof raw !== 'string' || !raw) return null;
    let candidate = raw.trim()
        .replace(/^git\+/, '')
        .replace(/\.git$/, '');
    let match = candidate.match(/^github:([^/]+)\/([^/]+)$/);
    if (!match) match = candidate.match(/^(?:https?|git|ssh):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+)/);
    if (!match) match = candidate.match(/^git@github\.com:([^/]+)\/([^/]+)$/);
    if (!match) match = candidate.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
    if (!match) return null;
    return { owner: match[1], repo: match[2] };
}

// Source updates may use local paths or SSH directly. HTTPS fetches need an
// independent attestation through this process's patched Node TLS stack before
// Grid can trust the commit returned by the external git executable.
export function classifySourceRemote(remoteUrl) {
    const raw = typeof remoteUrl === 'string' ? remoteUrl.trim() : '';
    if (!raw) return { allowed: false, reason: 'unverifiable-source-remote' };

    // Git treats a relative name as local when a path separator appears before
    // its first colon; only the inverse can be SCP-like syntax.
    const firstColon = raw.indexOf(':');
    const firstSeparator = raw.search(/[\\/]/);
    if (/^(?:\.{0,2}[\\/]|[A-Za-z]:[\\/]|\\\\)/.test(raw) ||
        (firstColon > 0 && firstSeparator >= 0 && firstSeparator < firstColon) ||
        (!raw.includes(':') && !raw.startsWith('//'))) {
        return { allowed: true, transport: 'local', verification: null };
    }
    // URL userinfo plus an explicit port also has an `@host:...` substring.
    // Recognize explicit URL syntax before falling back to Git's SCP-like
    // `[user@]host:path` form, whose user/host prefix cannot contain a slash.
    // Keep the userless form separate so `transport::address` remains a
    // rejected remote-helper URL rather than being mistaken for SSH.
    const hasUrlSyntax = /^(?:file:|[A-Za-z][A-Za-z0-9+.-]*:\/\/)/i.test(raw);
    if (!hasUrlSyntax) {
        // Fail closed for malformed HTTP(S)-looking values instead of treating
        // a missing `//` as an SSH host alias.
        if (/^https?:/i.test(raw)) {
            return { allowed: false, reason: 'unverifiable-source-remote' };
        }
        const scpWithUser = /^[^@:/\\\s]+@[^/\\\s]+:.+$/;
        const scpWithoutUser = /^(?:\[[^\]\\\s]+\]|[^@:/\\\s]+):(?!:).+$/;
        if (scpWithUser.test(raw) || scpWithoutUser.test(raw)) {
            return { allowed: true, transport: 'ssh', verification: null };
        }
        return { allowed: false, reason: 'unverifiable-source-remote' };
    }

    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        return { allowed: false, reason: 'unverifiable-source-remote' };
    }
    if (parsed.protocol === 'file:') {
        return { allowed: true, transport: 'local', verification: null };
    }
    if (parsed.protocol === 'ssh:') {
        return { allowed: true, transport: 'ssh', verification: null };
    }
    if (parsed.protocol !== 'https:') {
        return { allowed: false, reason: 'untrusted-source-remote' };
    }
    if (parsed.hostname.toLowerCase() !== 'github.com') {
        return { allowed: false, reason: 'unverifiable-source-remote' };
    }
    const slug = parseRepositorySlug(parsed.href);
    if (!slug) return { allowed: false, reason: 'unverifiable-source-remote' };
    return {
        allowed: true,
        transport: 'https',
        verification: 'github-api',
        slug
    };
}

export async function verifyFetchedGitHubHead({
    slug,
    ref,
    fetchedHead,
    fetchImpl,
    token = null
} = {}) {
    if (!slug?.owner || !slug?.repo || !ref || typeof fetchImpl !== 'function') {
        return { ok: false, reason: 'source-verification-failed', detail: 'verification is unavailable' };
    }
    const normalizedFetchedHead = String(fetchedHead || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(normalizedFetchedHead)) {
        return { ok: false, reason: 'source-verification-failed', detail: 'git returned an invalid commit ID' };
    }

    const headers = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'grid-self-update'
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    let response;
    try {
        response = await fetchImpl(
            `https://api.github.com/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/commits/${encodeURIComponent(ref)}`,
            {
                headers,
                signal: AbortSignal.timeout(RELEASE_CHECK_TIMEOUT_MS)
            }
        );
    } catch (error) {
        return {
            ok: false,
            reason: 'source-verification-failed',
            detail: String(error?.message || error).slice(0, 500)
        };
    }
    if (!response.ok) {
        return {
            ok: false,
            reason: 'source-verification-failed',
            detail: `GitHub returned ${response.status}`
        };
    }

    let payload;
    try {
        payload = await response.json();
    } catch {
        return { ok: false, reason: 'source-verification-failed', detail: 'GitHub returned invalid JSON' };
    }
    const authenticatedHead = String(payload?.sha || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(authenticatedHead)) {
        return { ok: false, reason: 'source-verification-failed', detail: 'GitHub returned an invalid commit ID' };
    }
    if (authenticatedHead !== normalizedFetchedHead) {
        return {
            ok: false,
            reason: 'source-head-mismatch',
            detail: 'the fetched branch head does not match GitHub API'
        };
    }
    return { ok: true, sha: authenticatedHead };
}

// Dotted-numeric version compare with a basic pre-release rule: 1.2.3 beats
// 1.2.3-beta, and pre-release tags compare lexically. Returns -1/0/1.
export function compareVersions(a, b) {
    const parse = (value) => {
        const text = String(value ?? '').trim().replace(/^v/i, '');
        const [core, ...pre] = text.split('-');
        return {
            parts: core.split('.').map((part) => {
                const numeric = Number.parseInt(part, 10);
                return Number.isFinite(numeric) ? numeric : 0;
            }),
            pre: pre.join('-')
        };
    };
    const left = parse(a);
    const right = parse(b);
    const length = Math.max(left.parts.length, right.parts.length);
    for (let i = 0; i < length; i++) {
        const l = left.parts[i] ?? 0;
        const r = right.parts[i] ?? 0;
        if (l !== r) return l < r ? -1 : 1;
    }
    if (left.pre === right.pre) return 0;
    if (!left.pre) return 1;
    if (!right.pre) return -1;
    return left.pre < right.pre ? -1 : 1;
}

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

export function createUpdateService({ repoRoot, logger = console, fetchImpl = null, githubToken = null } = {}) {
    const root = path.resolve(repoRoot || process.cwd());
    // .git is a directory in a normal clone and a file in a worktree; both are
    // a usable checkout.
    const isCheckout = fs.existsSync(path.join(root, '.git'));
    const fetchFn = fetchImpl || globalThis.fetch;
    // A private repository's releases are invisible to unauthenticated API
    // calls. The read-only token stored in this machine's app settings (set
    // from Cyberdeck → System) comes through as a getter so a token saved or
    // cleared mid-session applies to the next check without a restart; the
    // environment and the committed pre-public default are the caller's
    // fallbacks (see AGENTS.md on private-repo updates).
    const resolveToken = () => {
        let configured = null;
        try {
            configured = typeof githubToken === 'function' ? githubToken() : githubToken;
        } catch (error) {
            // A getter that reads settings from disk can fail; an
            // unauthenticated check beats no check at all.
            logger?.warn?.('[Update] GitHub token getter failed; checking unauthenticated:',
                error?.message || error);
        }
        return configured || process.env.GH_TOKEN || process.env.GITHUB_TOKEN || null;
    };

    // This install's own identity for the release channel: the version and
    // repository slug of the package.json it runs from (in a packaged app
    // that is the bundled app's package.json).
    function readPackageInfo() {
        try {
            const parsed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
            return {
                version: typeof parsed?.version === 'string' ? parsed.version : null,
                slug: parseRepositorySlug(parsed?.repository)
            };
        } catch {
            return { version: null, slug: null };
        }
    }

    // npm is invoked through its own executable name and resolved from PATH.
    // Windows ships npm as a .cmd shim that execFile cannot start directly.
    const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';

    let gitAvailable = null; // resolved lazily; null = not probed yet
    let gitProbe = null; // one shared probe; concurrent callers must not race independent ones

    const state = {
        phase: 'idle', // idle | checking | updating
        lastCheck: null,
        lastReleaseCheck: null,
        job: null,
        lastJob: null,
        // Set when a fast-forward landed but its install/build failed: git
        // then reports "up to date" while the install is inconsistent with
        // the checked-out code, so the next apply must redo these steps.
        pendingSetup: null // { head, dependencies, renderer, server, changedFiles }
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
        if (!gitProbe) {
            gitProbe = git(['--version']).then((probe) => {
                gitAvailable = probe.ok;
                return gitAvailable;
            });
        }
        return await gitProbe;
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
            const upstreamName = upstream.stdout.trim();
            const separator = upstreamName.indexOf('/');
            if (separator > 0 && separator < upstreamName.length - 1) {
                return {
                    branch: branchName,
                    upstream: upstreamName,
                    remote: upstreamName.slice(0, separator),
                    remoteBranch: upstreamName.slice(separator + 1)
                };
            }
            return { branch: branchName, upstream: null, reason: 'no-upstream' };
        }
        const fallback = `origin/${branchName}`;
        const exists = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/${fallback}`]);
        if (exists.ok) {
            return {
                branch: branchName,
                upstream: fallback,
                remote: 'origin',
                remoteBranch: branchName
            };
        }
        return { branch: branchName, upstream: null, reason: 'no-upstream' };
    }

    async function inspectSourceRemote(target) {
        const remoteUrl = await git(['remote', 'get-url', target.remote]);
        if (!remoteUrl.ok) {
            return {
                ok: false,
                reason: 'remote-url-failed',
                detail: 'could not resolve the source remote URL'
            };
        }
        const policy = classifySourceRemote(remoteUrl.stdout.trim());
        if (!policy.allowed) {
            return {
                ok: false,
                reason: policy.reason,
                detail: 'source updates require a local, SSH, or verifiable GitHub HTTPS remote'
            };
        }
        return { ok: true, ...policy };
    }

    async function verifyFetchedUpstream(target, policy) {
        if (policy.verification !== 'github-api') return { ok: true, skipped: true };
        const fetched = await git(['rev-parse', target.upstream]);
        if (!fetched.ok) {
            return {
                ok: false,
                reason: 'source-verification-failed',
                detail: 'could not resolve the fetched branch head'
            };
        }
        return await verifyFetchedGitHubHead({
            slug: policy.slug,
            ref: target.remoteBranch,
            fetchedHead: fetched.stdout,
            fetchImpl: fetchFn,
            token: resolveToken()
        });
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

    // The release channel is a read-only HTTPS lookup against the GitHub
    // Releases API; nothing here downloads or installs. Release downloads
    // need the repository's releases to be publicly reachable (or the
    // Electron updater configured with credentials).
    async function checkReleases() {
        const checkedAt = new Date().toISOString();
        const info = readPackageInfo();
        if (!info.slug) {
            return {
                channel: 'release', supported: false,
                reason: 'no-repository-config',
                detail: "package.json has no GitHub `repository` entry",
                checkedAt
            };
        }
        if (typeof fetchFn !== 'function') {
            return { channel: 'release', supported: false, reason: 'fetch-unavailable', checkedAt };
        }
        const token = resolveToken();
        const headers = {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'grid-self-update'
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        let response;
        try {
            response = await fetchFn(
                `https://api.github.com/repos/${info.slug.owner}/${info.slug.repo}/releases/latest`,
                {
                    headers,
                    signal: AbortSignal.timeout(RELEASE_CHECK_TIMEOUT_MS)
                }
            );
        } catch (error) {
            const result = {
                channel: 'release', supported: true,
                appVersion: info.version,
                reason: 'release-check-failed',
                detail: String(error?.message || error).slice(0, 500),
                checkedAt
            };
            state.lastReleaseCheck = result;
            return result;
        }
        if (response.status === 404) {
            const result = {
                channel: 'release', supported: true,
                appVersion: info.version,
                reason: 'no-releases',
                detail: `${info.slug.owner}/${info.slug.repo} has no published releases` +
                    (token
                        ? ' visible to the configured token'
                        : ' (a private repository needs a read-only GitHub token — set one in Cyberdeck → System or export GH_TOKEN)'),
                checkedAt
            };
            state.lastReleaseCheck = result;
            return result;
        }
        if (!response.ok) {
            const result = {
                channel: 'release', supported: true,
                appVersion: info.version,
                reason: 'release-check-failed',
                detail: `GitHub returned ${response.status}`,
                checkedAt
            };
            state.lastReleaseCheck = result;
            return result;
        }
        const release = await response.json();
        const latest = {
            tag: String(release?.tag_name || '').slice(0, 100),
            name: String(release?.name || release?.tag_name || '').slice(0, 200),
            publishedAt: typeof release?.published_at === 'string' ? release.published_at : null,
            url: typeof release?.html_url === 'string' ? release.html_url.slice(0, 500) : null,
            notes: String(release?.body || '').slice(0, MAX_RELEASE_NOTES_CHARS),
            assets: (Array.isArray(release?.assets) ? release.assets : [])
                .slice(0, MAX_RELEASE_ASSETS)
                .map((asset) => ({
                    name: String(asset?.name || '').slice(0, 200),
                    size: Number.isFinite(asset?.size) ? asset.size : null,
                    apiUrl: typeof asset?.url === 'string'
                        ? asset.url.slice(0, 500)
                        : null,
                    url: typeof asset?.browser_download_url === 'string'
                        ? asset.browser_download_url.slice(0, 500)
                        : null
                }))
        };
        const result = {
            channel: 'release',
            supported: true,
            appVersion: info.version,
            latest,
            newer: info.version !== null && !!latest.tag &&
                compareVersions(latest.tag, info.version) > 0,
            checkedAt
        };
        state.lastReleaseCheck = result;
        return result;
    }

    function resolveChannel(channel) {
        if (channel === 'source' || channel === 'release') return channel;
        return isCheckout ? 'source' : 'release';
    }

    async function check({ channel = 'auto' } = {}) {
        if (resolveChannel(channel) === 'release') return await checkReleases();
        // Same synchronous claim as apply(): the phase is taken before the
        // first await so concurrent callers cannot share the slot.
        if (state.phase !== 'idle') {
            return { channel: 'source', supported: true, busy: state.phase, checkedAt: new Date().toISOString() };
        }
        state.phase = 'checking';
        const support = await supported();
        if (!support.supported) {
            state.phase = 'idle';
            return { channel: 'source', ...support, checkedAt: new Date().toISOString() };
        }
        try {
            const target = await resolveUpstream();
            if (!target.upstream) {
                const result = {
                    channel: 'source',
                    supported: true,
                    branch: target.branch,
                    upstream: null,
                    reason: target.reason,
                    checkedAt: new Date().toISOString()
                };
                state.lastCheck = result;
                return result;
            }
            const remotePolicy = await inspectSourceRemote(target);
            if (!remotePolicy.ok) {
                const result = {
                    channel: 'source',
                    supported: true,
                    branch: target.branch,
                    upstream: target.upstream,
                    reason: remotePolicy.reason,
                    detail: remotePolicy.detail,
                    checkedAt: new Date().toISOString()
                };
                state.lastCheck = result;
                return result;
            }
            const fetch = await git(['fetch', '--quiet', target.remote]);
            if (!fetch.ok) {
                const result = {
                    channel: 'source',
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
            const verification = await verifyFetchedUpstream(target, remotePolicy);
            if (!verification.ok) {
                const result = {
                    channel: 'source',
                    supported: true,
                    branch: target.branch,
                    upstream: target.upstream,
                    reason: verification.reason,
                    detail: verification.detail,
                    checkedAt: new Date().toISOString()
                };
                state.lastCheck = result;
                return result;
            }
            const comparison = await compareWithUpstream(target.upstream);
            const result = {
                channel: 'source',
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

        const remoteStep = jobStep(job, 'remote', 'Validate source remote');
        const remotePolicy = await inspectSourceRemote(target);
        if (!remotePolicy.ok) {
            remoteStep.fail(remotePolicy.detail);
            return { ok: false, reason: remotePolicy.reason };
        }
        remoteStep.ok(remotePolicy.transport);

        const fetchStep = jobStep(job, 'fetch', `Fetch ${target.remote}`);
        const fetch = await git(['fetch', '--quiet', target.remote]);
        if (!fetch.ok) {
            fetchStep.fail(failureDetail(fetch));
            return { ok: false, reason: 'fetch-failed' };
        }
        fetchStep.ok();

        const verifyStep = jobStep(job, 'verify', 'Authenticate fetched branch head');
        const verification = await verifyFetchedUpstream(target, remotePolicy);
        if (!verification.ok) {
            verifyStep.fail(verification.detail);
            return { ok: false, reason: verification.reason };
        }
        if (verification.skipped) {
            verifyStep.skip(`${remotePolicy.transport} remote does not use WebPKI`);
        } else {
            verifyStep.ok(verification.sha.slice(0, 7));
        }

        const before = await git(['rev-parse', 'HEAD']);
        const oldHead = before.ok ? before.stdout.trim() : null;

        const comparison = await compareWithUpstream(target.upstream);
        let newHead = oldHead;
        let changes;
        if (comparison.behind === 0) {
            const pending = state.pendingSetup;
            if (!pending || pending.head !== oldHead) {
                jobStep(job, 'merge', `Fast-forward to ${target.upstream}`).skip('already up to date');
                return { ok: true, reason: 'up-to-date', oldHead, newHead: oldHead };
            }
            // A previous apply moved HEAD here but its install/build failed.
            // "Up to date" in git terms does not make the install consistent
            // with the checked-out code, so redo the unfinished steps instead
            // of declaring success.
            jobStep(job, 'merge', `Fast-forward to ${target.upstream}`)
                .skip('already up to date; retrying the unfinished install/build');
            changes = pending;
            job.changedFiles = pending.changedFiles;
        } else {
            const mergeStep = jobStep(job, 'merge', `Fast-forward to ${target.upstream}`);
            const merge = await git(['merge', '--ff-only', target.upstream]);
            if (!merge.ok) {
                mergeStep.fail(failureDetail(merge));
                return { ok: false, reason: 'not-fast-forward' };
            }
            const after = await git(['rev-parse', 'HEAD']);
            newHead = after.ok ? after.stdout.trim() : null;
            mergeStep.ok(`${oldHead?.slice(0, 7)} → ${newHead?.slice(0, 7)}`);

            const diff = await git(['diff', '--name-only', `${oldHead}..${newHead}`]);
            const changedFiles = diff.ok
                ? diff.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
                : [];
            changes = classifyChangedFiles(changedFiles);
            job.changedFiles = changedFiles.length;
        }

        const rememberPendingSetup = () => {
            state.pendingSetup = {
                head: newHead,
                dependencies: changes.dependencies,
                renderer: changes.renderer,
                server: changes.server,
                changedFiles: job.changedFiles
            };
        };

        const installStep = jobStep(job, 'install', 'Install dependencies');
        if (changes.dependencies) {
            const install = await run(npmCommand, ['install', '--no-audit', '--no-fund'], {
                timeout: INSTALL_TIMEOUT_MS,
                step: 'install'
            });
            if (!install.ok) {
                installStep.fail(failureDetail(install));
                rememberPendingSetup();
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
                rememberPendingSetup();
                return {
                    ok: false, reason: 'build-failed', oldHead, newHead,
                    restartNeeded: changes.server, reloadNeeded: changes.renderer
                };
            }
            buildStep.ok();
        } else {
            buildStep.skip('no renderer changes');
        }

        state.pendingSetup = null;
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
        // Claim the single job slot synchronously, before ANY await: two
        // concurrent applies must never both find the phase idle while an
        // async support probe is still in flight.
        if (state.phase !== 'idle') {
            return { started: false, supported: true, busy: state.phase };
        }
        state.phase = 'updating';
        const support = await supported();
        if (!support.supported) {
            state.phase = 'idle';
            return { started: false, ...support };
        }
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
        const info = readPackageInfo();
        const support = await supported();
        const shared = {
            appVersion: info.version,
            repository: info.slug ? `${info.slug.owner}/${info.slug.repo}` : null,
            defaultChannel: resolveChannel('auto'),
            channels: {
                source: support.supported
                    ? { supported: true }
                    : { supported: false, reason: support.reason },
                // tokenConfigured says only that release checks will
                // authenticate — the token itself never leaves this process.
                release: { configured: !!info.slug, tokenConfigured: !!resolveToken() }
            },
            lastReleaseCheck: state.lastReleaseCheck
        };
        if (!support.supported) {
            return { ...support, ...shared, phase: state.phase };
        }
        const [head, target] = await Promise.all([headInfo(), resolveUpstream()]);
        return {
            supported: true,
            ...shared,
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
