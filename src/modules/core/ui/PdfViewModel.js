// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// The DOM-free half of the PDF viewer: page geometry, zoom, which pages stay
// drawn, and text matching.

export const PAGE_GAP = 10;
export const PAGE_MARGIN = 8;
// CSS pixels per PDF point, so 100% is the page's printed size.
export const PIXELS_PER_POINT = 96 / 72;
export const ZOOM_STEPS = Object.freeze([0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4]);
const MAX_FIT_SCALE = 8;

const MAX_CANVAS_DIMENSION = 4096;
const MAX_PAGE_PIXELS = 8_000_000;
export const MAX_DRAWN_PIXELS = 24_000_000;

// Every page's box inside the scroller. `zoom` is 'fit' (each page fills the
// width) or a number where 1 is printed size.
export function layoutPages(sizes, { zoom = 'fit', width = 0 } = {}) {
    const available = Math.max(40, width - PAGE_MARGIN * 2);
    let top = PAGE_MARGIN;
    let content = available;
    const pages = sizes.map((size) => {
        const scale = zoom === 'fit'
            ? Math.min(MAX_FIT_SCALE, available / size.width)
            : zoom * PIXELS_PER_POINT;
        const page = {
            top, scale,
            width: Math.max(1, Math.floor(size.width * scale)),
            height: Math.max(1, Math.floor(size.height * scale))
        };
        top += page.height + PAGE_GAP;
        content = Math.max(content, page.width);
        return page;
    });
    for (const page of pages) page.left = PAGE_MARGIN + Math.floor((content - page.width) / 2);
    return {
        pages,
        width: content + PAGE_MARGIN * 2,
        height: Math.max(PAGE_MARGIN, top - PAGE_GAP) + PAGE_MARGIN
    };
}

// Index of the page at a scroll position. A gap counts as the page above it.
export function pageIndexAt(pages, y) {
    let low = 0;
    let high = pages.length - 1;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (pages[middle].top <= y) low = middle;
        else high = middle - 1;
    }
    return low;
}

// Pages to draw, most useful first: the visible ones, then a neighbour on
// each side so ordinary scrolling does not meet a blank page. A neighbour that
// would not fit the pixel budget waits until it is visible.
export function pagesToDraw(pages, top, height, { devicePixelRatio = 1, budget = MAX_DRAWN_PIXELS } = {}) {
    if (!pages.length) return [];
    const first = pageIndexAt(pages, top);
    const last = pageIndexAt(pages, top + Math.max(0, height));
    const wanted = [];
    for (let index = first; index <= last; index++) wanted.push(index);
    const cost = (index) => canvasPixels(pages[index], devicePixelRatio);
    let total = wanted.reduce((sum, index) => sum + cost(index), 0);
    for (const index of [last + 1, first - 1]) {
        if (!pages[index] || total + cost(index) > budget) continue;
        total += cost(index);
        wanted.push(index);
    }
    return wanted;
}

// Which already-drawn pages to let go of: farthest from view first, only as
// many as the pixel budget needs, and never one that is wanted now.
export function pagesToRelease(drawn, wanted, budget = MAX_DRAWN_PIXELS) {
    const keep = new Set(wanted);
    let total = drawn.reduce((sum, page) => sum + page.pixels, 0);
    const center = wanted[0] ?? 0;
    const released = [];
    const spare = drawn.filter((page) => !keep.has(page.index))
        .sort((a, b) => Math.abs(b.index - center) - Math.abs(a.index - center));
    for (const page of spare) {
        if (total <= budget) break;
        total -= page.pixels;
        released.push(page.index);
    }
    return released;
}

// Canvas pixels per CSS pixel. Pages are oversampled a little even on ordinary
// displays because a window placed in the world is viewed from up close.
export function canvasRatio(width, height, devicePixelRatio = 1) {
    const ratio = Math.min(
        Math.min(2, Math.max(1.5, devicePixelRatio || 1)),
        MAX_CANVAS_DIMENSION / Math.max(1, width),
        MAX_CANVAS_DIMENSION / Math.max(1, height),
        Math.sqrt(MAX_PAGE_PIXELS / Math.max(1, width * height))
    );
    if (!Number.isFinite(ratio) || ratio <= 0) throw new Error('PDF page dimensions are invalid');
    return ratio;
}

function canvasPixels({ width, height }, devicePixelRatio) {
    const ratio = canvasRatio(width, height, devicePixelRatio);
    return Math.floor(width * ratio) * Math.floor(height * ratio);
}

export function nextZoom(current, direction) {
    if (direction > 0) return ZOOM_STEPS.find((step) => step > current + 0.005) ?? ZOOM_STEPS.at(-1);
    return ZOOM_STEPS.findLast((step) => step < current - 0.005) ?? ZOOM_STEPS[0];
}

// Flatten pdf.js text items into one searchable string: lower case, any run of
// whitespace or a line break as one space. `items[i]`/`offsets[i]` say which
// item and character each position came from; -1 marks a line break.
export function buildPageText(textItems) {
    let text = '';
    const items = [];
    const offsets = [];
    const push = (character, item, offset) => {
        if (character === ' ' && (text === '' || text.endsWith(' '))) return;
        text += character;
        items.push(item);
        offsets.push(offset);
    };
    textItems.forEach((item, index) => {
        const source = item.str || '';
        for (let offset = 0; offset < source.length; offset++) {
            const character = source[offset];
            if (/\s/.test(character)) { push(' ', index, offset); continue; }
            const lower = character.toLowerCase();
            // One character must stay one character or the map would drift.
            push(lower.length === 1 ? lower : character, index, offset);
        }
        if (item.hasEOL) push(' ', -1, 0);
    });
    return { text, items, offsets };
}

export function normalizeQuery(query) {
    return buildPageText([{ str: String(query ?? '') }]).text.trim();
}

export function findMatches(text, query) {
    const starts = [];
    if (!query) return starts;
    for (let at = text.indexOf(query); at !== -1; at = text.indexOf(query, at + query.length)) {
        starts.push(at);
    }
    return starts;
}

// Split each match into the pieces of the text items it crosses:
// Map(item index -> [{ from, to, match }]) with `to` exclusive.
export function matchSegments(pageText, starts, length) {
    const segments = new Map();
    starts.forEach((start, match) => {
        for (let at = start; at < start + length; at++) {
            const item = pageText.items[at];
            if (item === -1 || item === undefined) continue;
            const offset = pageText.offsets[at];
            const list = segments.get(item) || [];
            segments.set(item, list);
            const open = list.at(-1);
            if (open?.match === match) open.to = offset + 1;
            else list.push({ from: offset, to: offset + 1, match });
        }
    });
    return segments;
}
