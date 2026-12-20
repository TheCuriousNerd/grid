// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import fs from 'fs';
import path from 'path';

const REQUEST_TIMEOUT_MS = 20_000;
const GITHUB_API_VERSION = '2026-03-10';
export const FEEDBACK_REQUEST_LIMIT_BYTES = 128 * 1024;
const DEFAULT_LIMITS = Object.freeze({
    title: 160,
    description: 12_000,
    steps: 6_000,
    expected: 6_000
});
const FEEDBACK_TYPES = new Set(['bug', 'idea', 'feedback']);

export class FeedbackError extends Error {
    constructor(message, { status = 500, code = 'feedback-failed' } = {}) {
        super(message);
        this.name = 'FeedbackError';
        this.status = status;
        this.code = code;
    }
}

function parseRepositorySlug(repository) {
    const raw = typeof repository === 'string' ? repository : repository?.url;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const candidate = raw.trim().replace(/^git\+/, '').replace(/\.git$/, '');
    let match = candidate.match(/^github:([^/]+)\/([^/]+)$/);
    if (!match) {
        match = candidate.match(
            /^(?:https?|git|ssh):\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+)/
        );
    }
    if (!match) match = candidate.match(/^git@github\.com:([^/]+)\/([^/]+)$/);
    if (!match) match = candidate.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
    return match ? { owner: match[1], repo: match[2] } : null;
}

function readPackageInfo(repoRoot) {
    try {
        const parsed = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
        );
        return {
            version: typeof parsed?.version === 'string' ? parsed.version : null,
            repository: parsed?.repository || null
        };
    } catch {
        return { version: null, repository: null };
    }
}

function resolveConfigValue(value) {
    try {
        return typeof value === 'function' ? value() : value;
    } catch {
        return null;
    }
}

function normalizeRelayUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const url = new URL(value.trim());
        const localDevelopment = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localDevelopment)) {
            return null;
        }
        return url.href;
    } catch {
        return null;
    }
}

function cleanText(value, field, {
    max,
    required = false
} = {}) {
    if (typeof value !== 'string') {
        if (!required && (value === undefined || value === null)) return '';
        throw new FeedbackError(`${field} must be text`, {
            status: 400,
            code: 'invalid-feedback'
        });
    }
    const text = value.replace(/\r\n?/g, '\n').trim();
    if (required && !text) {
        throw new FeedbackError(`${field} is required`, {
            status: 400,
            code: 'invalid-feedback'
        });
    }
    if (text.length > max) {
        throw new FeedbackError(`${field} is too long (maximum ${max} characters)`, {
            status: 400,
            code: 'invalid-feedback'
        });
    }
    return text;
}

function normalizeEnvironment(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const allowed = [
        ['runtime', 40],
        ['platform', 120],
        ['userAgent', 500],
        ['language', 40],
        ['viewport', 40]
    ];
    const result = {};
    for (const [key, max] of allowed) {
        if (typeof value[key] !== 'string') continue;
        const text = value[key].replace(/[\r\n]+/g, ' ').trim().slice(0, max);
        if (text) result[key] = text;
    }
    return Object.keys(result).length ? result : null;
}

export function normalizeFeedback(input, limits = DEFAULT_LIMITS) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new FeedbackError('Feedback must be an object', {
            status: 400,
            code: 'invalid-feedback'
        });
    }
    const type = FEEDBACK_TYPES.has(input.type) ? input.type : 'feedback';
    return {
        type,
        title: cleanText(input.title, 'Title', {
            max: limits.title,
            required: true
        }),
        description: cleanText(input.description, 'Description', {
            max: limits.description,
            required: true
        }),
        steps: cleanText(input.steps, 'Steps to reproduce', {
            max: limits.steps
        }),
        expected: cleanText(input.expected, 'Expected behavior', {
            max: limits.expected
        }),
        environment: input.includeSystemInfo === false
            ? null
            : normalizeEnvironment(input.environment)
    };
}

function section(title, value) {
    return value ? `## ${title}\n\n${value}` : null;
}

export function formatGithubIssue(feedback, {
    appVersion = null
} = {}) {
    const prefixes = {
        bug: '[Bug]',
        idea: '[Idea]',
        feedback: '[Feedback]'
    };
    const environment = [];
    if (feedback.environment && appVersion) {
        environment.push(`- Grid version: ${appVersion}`);
    }
    if (feedback.environment?.runtime) {
        environment.push(`- Runtime: ${feedback.environment.runtime}`);
    }
    if (feedback.environment?.platform) {
        environment.push(`- Platform: ${feedback.environment.platform}`);
    }
    if (feedback.environment?.language) {
        environment.push(`- Language: ${feedback.environment.language}`);
    }
    if (feedback.environment?.viewport) {
        environment.push(`- Viewport: ${feedback.environment.viewport}`);
    }
    if (feedback.environment?.userAgent) {
        environment.push(`- User agent: ${feedback.environment.userAgent}`);
    }

    const body = [
        section('What happened?', feedback.description),
        feedback.steps ? section('Steps to reproduce', feedback.steps) : null,
        feedback.expected ? section('Expected behavior', feedback.expected) : null,
        environment.length ? section('Environment', environment.join('\n')) : null,
        '---\nSubmitted through Grid’s feedback API.'
    ].filter(Boolean).join('\n\n');

    return {
        title: `${prefixes[feedback.type]} ${feedback.title}`,
        body
    };
}

async function readJsonResponse(response) {
    try {
        return await response.json();
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        return null;
    }
}

function publicIssueResult(payload) {
    const url = typeof payload?.html_url === 'string'
        ? payload.html_url
        : (typeof payload?.url === 'string' ? payload.url : null);
    const number = Number.isSafeInteger(payload?.number) ? payload.number : null;
    return { submitted: true, url, number };
}

export function createFeedbackService({
    repoRoot = process.cwd(),
    repository = null,
    githubToken = null,
    relayUrl = null,
    relayToken = null,
    fetchImpl = globalThis.fetch,
    logger = console,
    requestTimeoutMs = REQUEST_TIMEOUT_MS
} = {}) {
    const packageInfo = readPackageInfo(repoRoot);
    const repositorySlug = parseRepositorySlug(
        repository || process.env.GRID_FEEDBACK_REPOSITORY || packageInfo.repository
    );
    const repositoryUrl = repositorySlug
        ? `https://github.com/${repositorySlug.owner}/${repositorySlug.repo}`
        : null;
    const limits = { ...DEFAULT_LIMITS };

    const configuration = () => {
        const configuredRelay = normalizeRelayUrl(
            resolveConfigValue(relayUrl) || process.env.GRID_FEEDBACK_RELAY_URL
        );
        const configuredGithubToken = resolveConfigValue(githubToken)
            || process.env.GRID_FEEDBACK_GITHUB_TOKEN
            || null;
        return {
            relayUrl: configuredRelay,
            relayToken: resolveConfigValue(relayToken)
                || process.env.GRID_FEEDBACK_RELAY_TOKEN
                || null,
            githubToken: configuredGithubToken,
            mode: configuredRelay
                ? 'relay'
                : (configuredGithubToken && repositorySlug ? 'github' : null)
        };
    };

    const status = () => {
        const config = configuration();
        return {
            enabled: config.mode !== null,
            mode: config.mode,
            repositoryUrl,
            repositoryPrivate: null,
            limits
        };
    };

    const postJson = async (url, { headers = {}, body } = {}) => {
        if (typeof fetchImpl !== 'function') {
            throw new FeedbackError('Feedback transport is unavailable', {
                status: 503,
                code: 'feedback-unavailable'
            });
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
        timer.unref?.();
        try {
            const response = await fetchImpl(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...headers
                },
                body: JSON.stringify(body),
                signal: controller.signal
            });
            const payload = await readJsonResponse(response);
            return { response, payload };
        } catch (error) {
            if (error?.name === 'AbortError') {
                throw new FeedbackError('Feedback submission timed out', {
                    status: 504,
                    code: 'feedback-timeout'
                });
            }
            throw new FeedbackError('Could not reach the feedback service', {
                status: 502,
                code: 'feedback-unreachable'
            });
        } finally {
            clearTimeout(timer);
        }
    };

    const submit = async (input) => {
        const config = configuration();
        if (!config.mode) {
            throw new FeedbackError('Feedback submission is not configured', {
                status: 503,
                code: 'feedback-unavailable'
            });
        }
        const feedback = normalizeFeedback(input, limits);
        const issue = formatGithubIssue(feedback, {
            appVersion: packageInfo.version
        });

        if (config.mode === 'relay') {
            const headers = config.relayToken
                ? { Authorization: `Bearer ${config.relayToken}` }
                : {};
            const { response, payload } = await postJson(config.relayUrl, {
                headers,
                body: {
                    type: feedback.type,
                    title: issue.title,
                    body: issue.body
                }
            });
            if (!response.ok) {
                logger?.warn?.(
                    `[Feedback] Relay refused submission (${response.status})`
                );
                throw new FeedbackError(
                    payload?.error || 'The feedback service could not accept this report',
                    {
                        status: response.status >= 400 && response.status < 500
                            ? response.status
                            : 502,
                        code: 'relay-rejected'
                    }
                );
            }
            return publicIssueResult(payload);
        }

        const endpoint = `https://api.github.com/repos/` +
            `${encodeURIComponent(repositorySlug.owner)}/` +
            `${encodeURIComponent(repositorySlug.repo)}/issues`;
        const { response, payload } = await postJson(endpoint, {
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${config.githubToken}`,
                'X-GitHub-Api-Version': GITHUB_API_VERSION,
                'User-Agent': 'Grid-Feedback'
            },
            body: issue
        });
        if (!response.ok) {
            logger?.warn?.(
                `[Feedback] GitHub issue creation failed (${response.status})`
            );
            const message = response.status === 401 || response.status === 403
                ? 'The feedback service is not authorized to create issues'
                : response.status === 404
                    ? 'The feedback repository is unavailable'
                    : response.status === 422
                        ? 'GitHub rejected this issue'
                        : 'GitHub could not create the issue';
            throw new FeedbackError(message, {
                status: response.status >= 400 && response.status < 500
                    ? response.status
                    : 502,
                code: 'github-rejected'
            });
        }
        return publicIssueResult(payload);
    };

    return { status, submit };
}

export function createFeedbackRateLimiter({
    limit = 5,
    windowMs = 10 * 60_000,
    now = () => Date.now()
} = {}) {
    const attempts = new Map();
    return {
        check(key = 'local') {
            const cutoff = now() - windowMs;
            const recent = (attempts.get(key) || []).filter((stamp) => stamp > cutoff);
            if (recent.length >= limit) {
                attempts.set(key, recent);
                return false;
            }
            recent.push(now());
            attempts.set(key, recent);
            return true;
        }
    };
}
