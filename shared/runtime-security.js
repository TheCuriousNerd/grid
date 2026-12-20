// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const PATCHED_NODE_RANGE =
    '>=22.23.4 <23 || >=24.22.1 <25 || >=26.12.1 <27';
export const MINIMUM_PATCHED_ELECTRON = '43.8.3';

const MINIMUM_NODE_RELEASES = new Map([
    [22, [22, 23, 4]],
    [24, [24, 22, 1]],
    [26, [26, 12, 1]]
]);
const MINIMUM_ELECTRON_RELEASE = [43, 8, 3];

function parseRelease(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version || '').trim());
    if (!match) return null;
    const release = match.slice(1).map(Number);
    return release.every(Number.isSafeInteger) ? release : null;
}

function atLeast(release, minimum) {
    for (let index = 0; index < minimum.length; index++) {
        if (release[index] !== minimum[index]) {
            return release[index] > minimum[index];
        }
    }
    return true;
}

export function isPatchedNodeVersion(version) {
    const release = parseRelease(version);
    const minimum = release && MINIMUM_NODE_RELEASES.get(release[0]);
    return Boolean(minimum && atLeast(release, minimum));
}

export function isPatchedElectronVersion(version) {
    const release = parseRelease(version);
    return Boolean(release
        && release[0] === MINIMUM_ELECTRON_RELEASE[0]
        && atLeast(release, MINIMUM_ELECTRON_RELEASE));
}

export function assertPatchedRuntime({
    nodeVersion = process.versions.node,
    electronVersion = process.versions.electron
} = {}) {
    if (electronVersion) {
        if (isPatchedElectronVersion(electronVersion)) return;
        throw new Error(
            `Grid requires Electron ${MINIMUM_PATCHED_ELECTRON} or newer ` +
            `within major 43; received ${electronVersion}.`
        );
    }

    if (isPatchedNodeVersion(nodeVersion)) return;
    throw new Error(
        `Grid requires a patched Node.js runtime (${PATCHED_NODE_RANGE}); ` +
        `received ${nodeVersion || 'unknown'}.`
    );
}
