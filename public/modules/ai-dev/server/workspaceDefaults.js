// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import fs from 'node:fs';

// Shipped text files are included under dist/modules by Vite in browser and
// packaged builds. Load once; workspace requests do not reread the templates.
export const WORKSPACE_DEFAULTS = new Map([
    'AGENTS.md', 'README.md', 'module.js',
    'references/API_QUICK_REFERENCE.md', 'references/NATIVE_AUTHORING.md', 'references/hello-grid.js',
    'references/MODULE_SYSTEM.md', 'references/HOT_RELOAD.md'
].map(name => [name, fs.readFileSync(new URL(`../workspace/${name}`, import.meta.url), 'utf8')]));

// Only exact prior shipped bytes can be replaced outside managed blocks.
// Keep prior hashes when shipping another template revision; user edits win.
export const LEGACY_DEFAULT_HASHES = JSON.parse(fs.readFileSync(
    new URL('./workspace-default-hashes.json', import.meta.url), 'utf8'
));
export const WORKSPACE_GUIDANCE_START = '<!-- grid-ai-dev-managed-guidance:start -->';
export const WORKSPACE_GUIDANCE_END = '<!-- grid-ai-dev-managed-guidance:end -->';

export function managedGuidance(contents) {
    const start = contents.indexOf(WORKSPACE_GUIDANCE_START);
    const end = contents.indexOf(WORKSPACE_GUIDANCE_END, start);
    if (start < 0 || end < start) throw new Error('Shipped AI Dev guidance markers are missing');
    return contents.slice(start, end + WORKSPACE_GUIDANCE_END.length);
}
