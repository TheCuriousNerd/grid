// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    buildPageText, canvasRatio, findMatches, layoutPages, matchSegments, nextZoom,
    MAX_DRAWN_PIXELS, normalizeQuery, pageIndexAt, pagesToDraw, pagesToRelease
} from '../src/modules/core/ui/PdfViewModel.js';
import { mountPdfView } from '../src/modules/core/ui/PdfView.js';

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

test('a neighbour that would break the pixel budget waits until it is visible', () => {
    const { pages } = layoutPages(Array(10).fill(letter), { zoom: 4, width: 560 });
    const boundary = pages[4].top + pages[4].height - 50;
    assert.deepEqual(pagesToDraw(pages, boundary, 200), [4, 5, 6]);
    assert.deepEqual(pagesToDraw(pages, pages[4].top, 200), [4, 5, 3]);
    assert.deepEqual(pagesToDraw(pages, boundary, 200, { budget: 1 }), [4, 5], 'visible pages always count');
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

// Just enough of a page for the reader to mount, scroll and draw in.
function installFakeDom(t, canvases) {
    class Element extends EventTarget {
        constructor(tag) {
            super();
            Object.assign(this, { tag, children: [], parent: null, dataset: {}, attributes: new Map(),
                scrollTop: 0, scrollLeft: 0, clientWidth: 560, clientHeight: 700, width: 0, height: 0 });
            this.style = { setProperty() {} };
            this.classList = { add() {}, remove() {} };
        }
        get scrollHeight() { return Number.parseFloat(this.children[0]?.style.height) || 0; }
        setAttribute(name, value) { this.attributes.set(name, value); }
        getContext() { return {}; }
        remove() {
            if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
            this.parent = null;
        }
        insertBefore(node, before) {
            node.remove();
            const at = before ? this.children.indexOf(before) : this.children.length;
            this.children.splice(at, 0, node);
            node.parent = this;
        }
        append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
        appendChild(node) { this.append(node); }
        prepend(node) { this.insertBefore(node, this.children[0]); }
        replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    }
    class Observer { observe() {} disconnect() {} }
    const createElement = (tag) => {
        const element = new Element(tag);
        if (tag === 'canvas') canvases.push(element);
        return element;
    };
    const globals = {
        document: { body: new Element('body'), createElement, createElementNS: (_, tag) => createElement(tag) },
        window: Object.assign(new EventTarget(), { devicePixelRatio: 1 }),
        ResizeObserver: Observer, MutationObserver: Observer,
        requestAnimationFrame: (run) => setTimeout(run, 0), cancelAnimationFrame: clearTimeout
    };
    for (const [name, value] of Object.entries(globals)) {
        const before = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
        t.after(() => (before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]));
    }
    return new Element('div');
}

test('jumping around at high zoom never holds more canvas than the budget', async (t) => {
    const canvases = [];
    const container = installFakeDom(t, canvases);
    const held = () => canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0);
    let most = 0;
    const page = {
        getViewport: ({ scale }) => ({ width: letter.width * scale, height: letter.height * scale }),
        render() { most = Math.max(most, held()); return { promise: Promise.resolve(), cancel() {} }; },
        getTextContent: async () => ({ items: [] }),
        cleanup() {}
    };
    class TextLayer { async render() {} update() {} cancel() {} }
    const view = await mountPdfView(container, null, {
        state: { zoom: 4, anchor: { page: 0, fraction: 0 } },
        loadDocument: async () => ({
            pdfjs: { TextLayer }, destroy: async () => {},
            doc: { numPages: 100, getPage: async () => page }
        })
    });
    const settled = async () => {
        for (let turn = 0; turn < 50 && (turn < 2 || view.drawing); turn++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    };
    await settled();
    // Rounding to whole canvas pixels may add a sliver per page.
    const limit = MAX_DRAWN_PIXELS * 1.001;
    for (const target of [40, 80, 10, 60]) {
        view.goToPage(target);
        await settled();
        assert.ok(view.views.get(target).canvas, `page ${target + 1} is drawn`);
        assert.ok(held() <= limit, `${held()} pixels held after the jump`);
    }
    assert.ok(most > 0 && most <= limit, `${most} pixels held at the worst moment`);
    view.destroy();
    assert.equal(held(), 0, 'closing the reader frees every canvas');
});
