import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createFeedbackRateLimiter,
    createFeedbackService,
    FeedbackError,
    formatGithubIssue,
    normalizeFeedback
} from '../server/feedback.js';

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
        repositoryPrivate: true,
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
    assert.match(body.body, /Grid version: 0\.0\.0/);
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
