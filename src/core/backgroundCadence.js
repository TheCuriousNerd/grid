// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Ordinary hidden windows keep presence/sync alive at 10 Hz. A live broadcast
// needs simulation and render updates at its requested cadence even when the
// editor is minimized. An immersive frame driver still owns its own timing.
export function backgroundTickInterval({ hidden = false, externalDriver = false, broadcast = null } = {}) {
    if (!hidden || externalDriver || broadcast?.running !== true) return 100;
    const fps = Number(broadcast.fps);
    return 1000 / Math.min(60, Math.max(10, Number.isFinite(fps) ? fps : 30));
}
