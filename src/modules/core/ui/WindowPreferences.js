export const MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING = 'maximizeWindowsEdgeToEdge';
export const DEFAULT_MAXIMIZE_WINDOWS_EDGE_TO_EDGE = false;

export function normalizeMaximizeWindowsEdgeToEdge(value) {
    return value === true;
}
