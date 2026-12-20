// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { GRID_ICON_NODES } from './icons.generated.js';

export const GRID_ICON_TOKEN_PREFIX = 'grid:';
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_NAME_RE = /^[a-z][A-Za-z0-9]*$/;
const TONES = new Set(['default', 'accent', 'info', 'success', 'warning', 'danger', 'muted']);
const createSvgElement = (targetDocument, tag) => targetDocument.createElementNS
    ? targetDocument.createElementNS(SVG_NS, tag)
    : targetDocument.createElement(tag);
const createText = (targetDocument, value) => {
    if (targetDocument.createTextNode) return targetDocument.createTextNode(String(value));
    const span = targetDocument.createElement('span');
    span.textContent = String(value);
    return span;
};
const clearTarget = (target) => {
    if (typeof target.replaceChildren === 'function') {
        target.replaceChildren();
        return;
    }
    if ('innerHTML' in target) target.innerHTML = '';
    if (Array.isArray(target.children)) target.children.length = 0;
    target.textContent = '';
};
const setTargetHasGridIcon = (target, hasIcon) => {
    if (target.classList?.toggle) {
        target.classList.toggle('has-grid-icon', hasIcon);
        return;
    }
    const classes = new Set(String(target.className || '').split(/\s+/).filter(Boolean));
    if (hasIcon) classes.add('has-grid-icon');
    else classes.delete('has-grid-icon');
    target.className = [...classes].join(' ');
};

export function ensureGridIconStyles(targetDocument = globalThis.document) {
    if (!targetDocument?.head || targetDocument.getElementById?.('grid-icon-styles')) return;
    const style = targetDocument.createElement('style');
    style.id = 'grid-icon-styles';
    style.textContent = `
        .grid-icon { vertical-align: middle; }
        .grid-icon-label { display: inline-flex; align-items: center; gap: 0.5em; }
        button.has-grid-icon { display: inline-flex; align-items: center; justify-content: center; }
        .grid-icon-label[hidden], button.has-grid-icon[hidden] { display: none; }
    `;
    targetDocument.head.appendChild(style);
}

export function iconToken(name) {
    if (!hasGridIcon(name)) throw new TypeError(`Unknown Grid icon '${name}'`);
    return `${GRID_ICON_TOKEN_PREFIX}${name}`;
}

export function gridIconName(value) {
    if (typeof value !== 'string' || !value.startsWith(GRID_ICON_TOKEN_PREFIX)) return null;
    const name = value.slice(GRID_ICON_TOKEN_PREFIX.length);
    return hasGridIcon(name) ? name : null;
}

export function hasGridIcon(name) {
    return typeof name === 'string' && ICON_NAME_RE.test(name) && Object.hasOwn(GRID_ICON_NODES, name);
}

export function isGridIconToken(value) {
    return gridIconName(value) !== null;
}

export function createGridIcon(name, {
    document: targetDocument = globalThis.document,
    size = 20,
    strokeWidth = 2,
    className = '',
    tone = 'default',
    label = '',
    title = ''
} = {}) {
    if (!targetDocument?.createElement) {
        throw new TypeError('Creating a Grid icon requires a DOM document');
    }
    if (!hasGridIcon(name)) throw new TypeError(`Unknown Grid icon '${name}'`);
    ensureGridIconStyles(targetDocument);

    const resolvedSize = Number.isFinite(Number(size)) ? Math.max(8, Math.min(128, Number(size))) : 20;
    const resolvedStroke = Number.isFinite(Number(strokeWidth))
        ? Math.max(1, Math.min(3, Number(strokeWidth)))
        : 2;
    const resolvedTone = TONES.has(tone) ? tone : 'default';
    const svg = createSvgElement(targetDocument, 'svg');
    svg.setAttribute('xmlns', SVG_NS);
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(resolvedSize));
    svg.setAttribute('height', String(resolvedSize));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', String(resolvedStroke));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('focusable', 'false');
    if (svg.classList?.add) svg.classList.add('grid-icon');
    else svg.className = 'grid-icon';
    if (className) {
        for (const value of String(className).split(/\s+/).filter(Boolean)) {
            if (svg.classList?.add) svg.classList.add(value);
            else svg.className += ` ${value}`;
        }
    }
    svg.setAttribute('data-icon', name);
    svg.setAttribute('data-tone', resolvedTone);
    if (svg.dataset) {
        svg.dataset.icon = name;
        svg.dataset.tone = resolvedTone;
    }
    if (svg.style) {
        svg.style.display = 'block';
        svg.style.flex = '0 0 auto';
    }
    if (resolvedTone !== 'default') {
        const fallback = {
            accent: '#818cf8',
            info: '#38bdf8',
            success: '#4ade80',
            warning: '#fbbf24',
            danger: '#f87171',
            muted: '#94a3b8'
        }[resolvedTone];
        if (svg.style) svg.style.color = `var(--grid-icon-${resolvedTone}, ${fallback})`;
    }

    if (label) {
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', String(label));
    } else {
        svg.setAttribute('aria-hidden', 'true');
    }
    if (title) {
        const titleNode = createSvgElement(targetDocument, 'title');
        titleNode.textContent = String(title);
        svg.appendChild(titleNode);
    }

    for (const [tag, attributes] of GRID_ICON_NODES[name]) {
        const node = createSvgElement(targetDocument, tag);
        for (const [attribute, value] of Object.entries(attributes)) {
            node.setAttribute(attribute, String(value));
        }
        svg.appendChild(node);
    }
    return svg;
}

export function renderIconValue(target, value, options = {}) {
    if (!target) return target;
    clearTarget(target);
    const name = gridIconName(value);
    setTargetHasGridIcon(target, !!name);
    if (name) {
        target.appendChild(createGridIcon(name, {
            document: target.ownerDocument || globalThis.document,
            ...options
        }));
    } else {
        target.textContent = String(value ?? '');
    }
    return target;
}

export function setGridIcon(target, name, options = {}) {
    return renderIconValue(target, iconToken(name), options);
}

export function appendIconLabel(target, name, label, options = {}) {
    if (!target) return target;
    clearTarget(target);
    setTargetHasGridIcon(target, false);
    if (target.classList?.add) target.classList.add('grid-icon-label');
    else {
        const classes = new Set(String(target.className || '').split(/\s+/).filter(Boolean));
        classes.add('grid-icon-label');
        target.className = [...classes].join(' ');
    }
    const resolvedName = gridIconName(name) || name;
    const targetDocument = target.ownerDocument || globalThis.document;
    target.append(
        createGridIcon(resolvedName, { document: targetDocument, ...options }),
        createText(targetDocument, label ?? '')
    );
    return target;
}
