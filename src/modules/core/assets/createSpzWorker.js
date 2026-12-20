// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Single-file web exports alias this factory to Vite's inline worker.
// Hosted and core builds keep a separately hashed, lazy worker asset.
export default function createSpzWorker() {
    return new Worker(new URL('./GaussianSpzWorker.js', import.meta.url), {
        type: 'module',
        name: 'grid-spz-decoder'
    });
}
