// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    buildPageText, canvasRatio, findMatches, layoutPages, matchSegments, nextZoom,
    normalizeQuery, pageIndexAt, pagesToDraw, pagesToRelease
} from '../src/modules/core/ui/PdfViewModel.js';

const letter = { width: 612, height: 792 };

test('a long document is laid out in full, not cut at a page or pixel budget', () => {
    const { pages, height } = layoutPages(Array(300).fill(letter), { width: 560 });
    assert.equal(pages.length, 300);
    for (let index = 1; index < 300; index++) {
        assert.equal(pages[index].top, pages[index - 1].top + pages[index - 1].height + 10);
    }
    assert.equal(height, pages[299].top + pages[299].height + 8);
    assert.deepEqual(pagesToDraw(pages, pages[299].top, 600), [299, 298]);
});

test('fit fills the width for every page; a fixed zoom keeps relative sizes', () => {
    const sizes = [letter, { width: 792, height: 612 }];
    const fit = layoutPages(sizes, { width: 560 }).pages;
    assert.deepEqual(fit.map((page) => page.width), [544, 544]);
    const fixed = layoutPages(sizes, { zoom: 1, width: 560 });
    assert.deepEqual(fixed.pages.map((page) => page.width), [816, 1056]);
    assert.equal(fixed.width, 1056 + 16);
    assert.equal(fixed.pages[0].left, 8 + 120, 'narrower pages are centred');
});

test('the visible pages are drawn first, then one neighbour on each side', () => {
    const { pages } = layoutPages(Array(10).fill(letter), { width: 560 });
    assert.equal(pageIndexAt(pages, 0), 0);
    assert.equal(pageIndexAt(pages, pages[4].top - 1), 3);
    assert.equal(pageIndexAt(pages, pages[4].top), 4);
    assert.equal(pageIndexAt(pages, 1e9), 9);
    assert.deepEqual(pagesToDraw(pages, pages[4].top + pages[4].height - 50, 200), [4, 5, 6, 3]);
    assert.deepEqual(pagesToDraw(pages, 0, 100), [0, 1]);
    assert.deepEqual(pagesToDraw([], 0, 100), []);
});

test('drawn pages are released farthest first, and never one still wanted', () => {
    const drawn = [0, 1, 2, 8, 9, 10].map((index) => ({ index, pixels: 10 }));
    assert.deepEqual(pagesToRelease(drawn, [9, 10, 8], 60), []);
    assert.deepEqual(pagesToRelease(drawn, [9, 10, 8], 40), [0, 1]);
    assert.deepEqual(pagesToRelease(drawn, [9, 10, 8], 0), [0, 1, 2]);
});

test('canvases stay inside the per-page limits at any zoom', () => {
    assert.equal(canvasRatio(544, 704, 1), 1.5);
    assert.equal(canvasRatio(544, 704, 3), 2);
    for (const [width, height] of [[3264, 4224], [200, 40000], [20000, 20000]]) {
        const ratio = canvasRatio(width, height, 2);
        assert.ok(Math.max(width, height) * ratio <= 4096.001);
        assert.ok(width * height * ratio * ratio <= 8_000_001);
    }
    assert.throws(() => canvasRatio(NaN, 10), /invalid/);
});

test('zoom steps from whatever the fitted size happens to be', () => {
    assert.equal(nextZoom(0.67, 1), 0.75);
    assert.equal(nextZoom(0.67, -1), 0.5);
    assert.equal(nextZoom(1, 1), 1.25);
    assert.equal(nextZoom(4, 1), 4);
    assert.equal(nextZoom(0.25, -1), 0.25);
});

const line = (str, hasEOL = false) => ({ str, hasEOL });

test('search ignores case and spacing, and crosses items and lines', () => {
    const items = [line('The  Quick '), line('Bro'), line('wn', true), line('Fox jumps. quick')];
    const page = buildPageText(items);
    assert.equal(page.text, 'the quick brown fox jumps. quick');
    assert.equal(page.items.length, page.text.length);
    const query = normalizeQuery('  BROWN\n fox ');
    assert.equal(query, 'brown fox');
    const segments = matchSegments(page, findMatches(page.text, query), query.length);
    assert.deepEqual([...segments], [
        [1, [{ from: 0, to: 3, match: 0 }]],
        [2, [{ from: 0, to: 2, match: 0 }]],
        [3, [{ from: 0, to: 3, match: 0 }]]
    ]);
});

test('several matches in one item stay separate, and odd characters keep their place', () => {
    const page = buildPageText([line('İa ab  AB')]);
    const starts = findMatches(page.text, 'ab');
    const segments = matchSegments(page, starts, 2);
    assert.deepEqual(segments.get(0), [{ from: 3, to: 5, match: 0 }, { from: 7, to: 9, match: 1 }]);
    assert.deepEqual(findMatches('aaaa', 'aa'), [0, 2]);
    assert.deepEqual(findMatches('anything', ''), []);
    assert.equal(normalizeQuery('   '), '');
});
