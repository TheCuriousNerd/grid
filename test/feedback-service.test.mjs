// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
    createFeedbackRateLimiter,
    createFeedbackService,
    FEEDBACK_REQUEST_LIMIT_BYTES,
    FeedbackError,
    formatGithubIssue,
    normalizeFeedback
} from '../server/feedback.js';

const PACKAGE_VERSION = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;

test('feedback validation bounds required and optional fields', () => {
    const normalized = normalizeFeedback({
        type: 'bug',
        title: '  Cannot open inventory  ',
        description: 'It closes immediately.',
        steps: 'Press I',
        expected: 'Inventory stays open',
        environment: {
            runtime: 'Electron',
            platform: 'macOS\ninjected',
            ignored: 'private'
        }
    });
    assert.deepEqual(normalized, {
        type: 'bug',
        title: 'Cannot open inventory',
        description: 'It closes immediately.',
        steps: 'Press I',
        expected: 'Inventory stays open',
        environment: {
            runtime: 'Electron',
            platform: 'macOS injected'
        }
    });

    assert.throws(
        () => normalizeFeedback({ title: '', description: 'Details' }),
        (error) => error instanceof FeedbackError
            && error.status === 400
            && error.code === 'invalid-feedback'
    );
    assert.throws(
        () => normalizeFeedback({
            title: 'x'.repeat(161),
            description: 'Details'
        }),
        /maximum 160 characters/
    );
});

test('feedback request cap admits every advertised text limit in UTF-8', () => {
    const maximal = {
        type: 'bug',
        title: '界'.repeat(160),
        description: '界'.repeat(12_000),
        steps: '界'.repeat(6_000),
        expected: '界'.repeat(6_000),
        environment: {
            runtime: '界'.repeat(40),
            platform: '界'.repeat(120),
            userAgent: '界'.repeat(500),
            language: '界'.repeat(40),
            viewport: '界'.repeat(40)
        }
    };
    const encodedBytes = Buffer.byteLength(JSON.stringify(maximal));
    assert.ok(encodedBytes > 32 * 1024);
    assert.ok(encodedBytes < FEEDBACK_REQUEST_LIMIT_BYTES);
    assert.doesNotThrow(() => normalizeFeedback(maximal));
});

test('issue formatting is reviewable and omits optional system data when unchecked', () => {
    const feedback = normalizeFeedback({
        type: 'idea',
        title: 'Pinned tools',
        description: 'Let me pin a tool.',
        includeSystemInfo: false
    });
    const issue = formatGithubIssue(feedback, { appVersion: '1.2.3' });
    assert.equal(issue.title, '[Idea] Pinned tools');
    assert.match(issue.body, /## What happened\?/);
    assert.doesNotMatch(issue.body, /## Environment/);
    assert.doesNotMatch(issue.body, /1\.2\.3/);
});

test('unconfigured feedback service reports disabled and refuses submission', async () => {
    const service = createFeedbackService({
        repoRoot: process.cwd(),
        repository: 'example/grid',
        githubToken: null,
        relayUrl: null
    });
    assert.deepEqual(service.status(), {
        enabled: false,
        mode: null,
        repositoryUrl: 'https://github.com/example/grid',
        repositoryPrivate: null,
        limits: {
            title: 160,
            description: 12_000,
            steps: 6_000,
            expected: 6_000
        }
    });
    await assert.rejects(
        service.submit({ title: 'A bug', description: 'Details' }),
        (error) => error instanceof FeedbackError
            && error.status === 503
            && error.code === 'feedback-unavailable'
    );
});

test('direct mode creates an issue with a dedicated token and fixed repository', async () => {
    const calls = [];
    const service = createFeedbackService({
        repoRoot: process.cwd(),
        repository: 'example/grid',
        githubToken: 'issues-write-token',
        fetchImpl: async (url, init) => {
            calls.push({ url, init });
            return new Response(JSON.stringify({
                number: 42,
                html_url: 'https://github.com/example/grid/issues/42'
            }), {
                status: 201,
                headers: { 'Content-Type': 'application/json' }
            });
        }
    });

    const result = await service.submit({
        type: 'bug',
        title: 'Button is stuck',
        description: 'The alpha feedback button stays pressed.',
        environment: { runtime: 'Electron' }
    });
    assert.deepEqual(result, {
        submitted: true,
        url: 'https://github.com/example/grid/issues/42',
        number: 42
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.github.com/repos/example/grid/issues');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer issues-write-token');
    assert.equal(calls[0].init.headers['X-GitHub-Api-Version'], '2026-03-10');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.title, '[Bug] Button is stuck');
    assert.match(body.body, /## Environment/);
    assert.ok(body.body.includes(`Grid version: ${PACKAGE_VERSION}`));
});

test('relay mode takes precedence and forwards no GitHub credential', async () => {
    const calls = [];
    const service = createFeedbackService({
        repoRoot: process.cwd(),
        repository: 'example/grid',
        githubToken: 'must-not-be-forwarded',
        relayUrl: 'https://feedback.example.test/grid',
        relayToken: 'relay-secret',
        fetchImpl: async (url, init) => {
            calls.push({ url, init });
            return new Response(JSON.stringify({
                number: 8,
                url: 'https://github.com/example/grid/issues/8'
            }), {
                status: 201,
                headers: { 'Content-Type': 'application/json' }
            });
        }
    });

    assert.equal(service.status().mode, 'relay');
    await service.submit({
        type: 'feedback',
        title: 'Nice alpha',
        description: 'This is promising.'
    });
    assert.equal(calls[0].url, 'https://feedback.example.test/grid');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer relay-secret');
    assert.doesNotMatch(calls[0].init.body, /must-not-be-forwarded/);
});

test('submission timeout remains active while the response body is read', async () => {
    const service = createFeedbackService({
        repoRoot: process.cwd(),
        repository: 'example/grid',
        relayUrl: 'https://feedback.example.test/grid',
        requestTimeoutMs: 10,
        fetchImpl: async (_url, init) => ({
            ok: true,
            status: 201,
            json: () => new Promise((resolve, reject) => {
                const slowBody = setTimeout(() => resolve({ number: 1 }), 100);
                init.signal.addEventListener('abort', () => {
                    clearTimeout(slowBody);
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                }, { once: true });
            })
        })
    });

    await assert.rejects(
        service.submit({
            type: 'bug',
            title: 'Slow response',
            description: 'The response body never finishes.'
        }),
        (error) => error instanceof FeedbackError
            && error.status === 504
            && error.code === 'feedback-timeout'
    );
});

test('feedback rate limiter accepts a bounded burst and then recovers', () => {
    let time = 1_000;
    const limiter = createFeedbackRateLimiter({
        limit: 2,
        windowMs: 100,
        now: () => time
    });
    assert.equal(limiter.check('client'), true);
    assert.equal(limiter.check('client'), true);
    assert.equal(limiter.check('client'), false);
    time += 101;
    assert.equal(limiter.check('client'), true);
});
