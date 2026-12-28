// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');

function cssBlock(source, header) {
    const headerStart = source.indexOf(header);
    assert.notEqual(headerStart, -1, `missing CSS rule: ${header}`);

    const openBrace = source.indexOf('{', headerStart + header.length);
    assert.notEqual(openBrace, -1, `missing opening brace: ${header}`);

    let depth = 1;
    for (let index = openBrace + 1; index < source.length; index += 1) {
        if (source[index] === '{') depth += 1;
        if (source[index] !== '}') continue;

        depth -= 1;
        if (depth === 0) return source.slice(openBrace + 1, index);
    }

    assert.fail(`missing closing brace: ${header}`);
}

test('mobile viewport preserves user zoom', () => {
    const viewport = indexHtml.match(/<meta\s+name="viewport"\s+content="([^"]+)"/s)?.[1] || '';

    assert.match(viewport, /\bwidth=device-width\b/);
    // Stops the browser fitting the old landscape canvas after a rotation.
    assert.match(viewport, /\bminimum-scale=1(\.0)?\b/);
    assert.doesNotMatch(viewport, /\bmaximum-scale\s*=/);
    assert.doesNotMatch(viewport, /\buser-scalable\s*=\s*no\b/);
});

test('iOS editable controls cannot trigger focus magnification', () => {
    const coarsePointerRule = cssBlock(indexHtml, '@media (any-pointer: coarse)');
    const rule = cssBlock(coarsePointerRule, '@supports (-webkit-touch-callout: none)');
    assert.match(rule, /font-size:\s*16px\s*!important/);
    assert.match(rule, /textarea/);
    assert.match(rule, /select/);
    assert.match(rule, /\[contenteditable\]:not\(\[contenteditable="false" i\]\)/);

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
