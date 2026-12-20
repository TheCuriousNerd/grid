// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Build the static-host web artifact: the normal dist/ bundle plus
// dist/grid.html, a single self-contained file that keeps working when a
// visitor saves it and opens it from file://.
//
// file:// pages cannot fetch sibling files (CORS) or load external module
// scripts, but inline module scripts, blob imports/workers, crypto.subtle and
// IndexedDB all work — so the offline variant must carry its entire bundle
// inline. Dynamic imports (pdf.js) are folded into the single chunk for the
// same reason. Runtime-fetched assets (Draco/Basis decoders, pdf.js
// cmaps/fonts/wasm) stay external: from file:// those fetches fail and the
// affected features degrade, which docs/STANDALONE_WEB_BUILD.md documents.
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

import { build } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const singleDir = path.join(root, 'dist-single');

console.log('[build:web] Building dist/ ...');
await build({ root });

console.log('[build:web] Building single-chunk bundle ...');
await build({
    root,
    // A saved file has no sibling worker URL. Embed only in this variant.
    resolve: {
        alias: {
            './createSpzWorker.js': path.join(root, 'src/modules/core/assets/GaussianSpzWorker.js?worker&inline')
        }
    },
    build: {
        outDir: 'dist-single',
        emptyOutDir: true,
        rollupOptions: { output: { inlineDynamicImports: true } }
    }
});

const html = await fs.readFile(path.join(singleDir, 'index.html'), 'utf8');
const scriptTag = /<script type="module"[^>]*src="\.\/(assets\/[^"]+\.js)"[^>]*><\/script>/;
const match = scriptTag.exec(html);
if (!match) {
    throw new Error('dist-single/index.html has no module script to inline');
}
const bundle = await fs.readFile(path.join(singleDir, match[1]), 'utf8');
// "</script>" inside the bundle would end the inline tag early. In valid JS
// it can only appear inside string/regex literals, where the escaped slash
// parses identically.
const inline = `<script type="module">\n${bundle.replace(/<\/script/gi, '<\\/script')}\n</script>`;
// A function replacement: the bundle is full of "$&"-style sequences that a
// string replacement would expand as substitution patterns.
const single = html.replace(match[0], () => inline);

const target = path.join(root, 'dist', 'grid.html');
await fs.writeFile(target, single);
await fs.rm(singleDir, { recursive: true, force: true });

const size = (await fs.stat(target)).size;
console.log(`[build:web] Wrote dist/grid.html (${(size / 1024 / 1024).toFixed(1)} MB)`);
console.log('[build:web] Host dist/ on any static server; grid.html also runs saved locally.');
