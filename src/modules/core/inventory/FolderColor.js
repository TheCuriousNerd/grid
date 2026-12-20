// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isSerializedColor, splitSerializedColor } from '../../../core/color.js';

/**
 * Folder tint shared by the Inventory tile and the placed DirectoryEntity.
 *
 * DirectoryEntity paints itself from data.color and falls back to indigo for
 * folders created inside Grid (origin 'grid') and amber for folders imported
 * from the OS. Stored folders follow the same rule, so a custom color set in
 * Inventory Properties looks the same on the tile and on the world folder.
 *
 * Colors are kept as plain #RRGGBB: THREE.Color cannot read an 8-digit
 * #RRGGBBAA string, and a folder has no opacity of its own to spend the alpha
 * on. World entities store their color as a numeric hex, so values coming back
 * from a captured entity are normalized here rather than at each call site.
 */
export const GRID_FOLDER_COLOR = '#6366f1';
export const IMPORTED_FOLDER_COLOR = '#ffc107';

export const FOLDER_COLOR_PRESETS = [
    { name: 'Indigo', color: GRID_FOLDER_COLOR },
    { name: 'Blue', color: '#3b82f6' },
    { name: 'Teal', color: '#14b8a6' },
    { name: 'Green', color: '#22c55e' },
    { name: 'Amber', color: IMPORTED_FOLDER_COLOR },
    { name: 'Orange', color: '#f97316' },
    { name: 'Red', color: '#ef4444' },
    { name: 'Pink', color: '#ec4899' },
    { name: 'Purple', color: '#a855f7' },
    { name: 'Slate', color: '#64748b' }
];

export function normalizeFolderColor(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return `#${(Math.trunc(value) >>> 0).toString(16).padStart(6, '0').slice(-6)}`;
    }
    return isSerializedColor(value) ? splitSerializedColor(value).rgb : null;
}

export function defaultFolderColor(meta) {
    return meta?.origin === 'grid' ? GRID_FOLDER_COLOR : IMPORTED_FOLDER_COLOR;
}

// The color a folder actually shows: its custom tint, or its origin default.
export function folderColor(meta) {
    return normalizeFolderColor(meta?.color) || defaultFolderColor(meta);
}

export function folderColorName(color) {
    const normalized = normalizeFolderColor(color);
    return FOLDER_COLOR_PRESETS.find((preset) => preset.color === normalized)?.name || null;
}
