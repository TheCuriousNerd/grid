// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING = 'maximizeWindowsEdgeToEdge';
export const DEFAULT_MAXIMIZE_WINDOWS_EDGE_TO_EDGE = false;

export function normalizeMaximizeWindowsEdgeToEdge(value) {
    return value === true;
}
