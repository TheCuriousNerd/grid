// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const SELECTION_DRAG_COLOR_SETTING = 'selectionDragColor';
export const SELECTION_HIGHLIGHT_COLOR_SETTING = 'selectionHighlightColor';

export const DEFAULT_SELECTION_DRAG_COLOR = '#44aaff';
export const DEFAULT_SELECTION_HIGHLIGHT_COLOR = '#44aaff';

export function normalizeSelectionColor(value, fallback = DEFAULT_SELECTION_HIGHLIGHT_COLOR) {
    const normalizedFallback = /^#[0-9a-f]{6}$/i.test(String(fallback || ''))
        ? String(fallback).toLowerCase()
        : DEFAULT_SELECTION_HIGHLIGHT_COLOR;
    const candidate = String(value || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(candidate)) return candidate.toLowerCase();
    if (/^#[0-9a-f]{3}$/i.test(candidate)) {
        return `#${candidate.slice(1).split('').map((digit) => digit + digit).join('')}`.toLowerCase();
    }
    return normalizedFallback;
}

export function selectionColorNumber(value, fallback = DEFAULT_SELECTION_HIGHLIGHT_COLOR) {
    return Number.parseInt(normalizeSelectionColor(value, fallback).slice(1), 16);
}

export function selectionColorRgba(value, alpha, fallback = DEFAULT_SELECTION_HIGHLIGHT_COLOR) {
    const color = normalizeSelectionColor(value, fallback);
    const opacity = Math.min(1, Math.max(0, Number(alpha) || 0));
    return `rgba(${Number.parseInt(color.slice(1, 3), 16)},${Number.parseInt(color.slice(3, 5), 16)},${Number.parseInt(color.slice(5, 7), 16)},${opacity})`;
}

export function applySelectionAppearanceCss(root, {
    dragColor = DEFAULT_SELECTION_DRAG_COLOR,
    highlightColor = DEFAULT_SELECTION_HIGHLIGHT_COLOR
} = {}) {
    const style = root?.style;
    if (!style?.setProperty) return;

    const drag = normalizeSelectionColor(dragColor, DEFAULT_SELECTION_DRAG_COLOR);
    const highlight = normalizeSelectionColor(
        highlightColor,
        DEFAULT_SELECTION_HIGHLIGHT_COLOR
    );
    style.setProperty('--grid-selection-drag-color', drag);
    style.setProperty('--grid-selection-drag-color-16', selectionColorRgba(drag, 0.16));
    style.setProperty('--grid-selection-highlight-color', highlight);
    style.setProperty('--grid-selection-highlight-color-18', selectionColorRgba(highlight, 0.18));
    style.setProperty('--grid-selection-highlight-color-58', selectionColorRgba(highlight, 0.58));
}
