import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');

test('mobile viewport preserves user zoom', () => {
    const viewport = indexHtml.match(/<meta\s+name="viewport"\s+content="([^"]+)"/s)?.[1] || '';

    assert.match(viewport, /\bwidth=device-width\b/);
    assert.doesNotMatch(viewport, /\bmaximum-scale\s*=/);
    assert.doesNotMatch(viewport, /\buser-scalable\s*=\s*no\b/);
});

test('iOS editable controls cannot trigger focus magnification', () => {
    const start = indexHtml.indexOf('@supports (-webkit-touch-callout: none)');
    const end = indexHtml.indexOf('</style>', start);

    assert.notEqual(start, -1);
    assert.notEqual(end, -1);

    const rule = indexHtml.slice(start, end);
    assert.match(rule, /font-size:\s*16px\s*!important/);
    assert.match(rule, /textarea/);
    assert.match(rule, /select/);
    assert.match(rule, /\[contenteditable="true"\]/);

    for (const excludedType of [
        'button',
        'submit',
        'reset',
        'checkbox',
        'radio',
        'range',
        'file',
        'color',
        'hidden',
        'image'
    ]) {
        assert.ok(rule.includes(`:not([type="${excludedType}"])`));
    }
});
