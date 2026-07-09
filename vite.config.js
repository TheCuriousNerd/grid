import { defineConfig } from 'vite';
import path from 'path';
import fs from 'fs';

// pdf.js resolves character maps, standard fonts and its wasm image
// decoders (JPEG2000/JBIG2 — common in scanned/print PDFs) at runtime via
// URL. Ship them with the build under dist/pdfjs/ so the packaged app can
// serve them; dev reads them straight from node_modules.
const copyPdfjsAssets = () => ({
    name: 'copy-pdfjs-assets',
    closeBundle() {
        const src = path.resolve(__dirname, 'node_modules/pdfjs-dist');
        const out = path.resolve(__dirname, 'dist/pdfjs');
        for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
            fs.cpSync(path.join(src, dir), path.join(out, dir), { recursive: true });
        }
    },
});

export default defineConfig({
    root: '.',
    base: './',
    publicDir: 'public',
    plugins: [copyPdfjsAssets()],
    build: {
        outDir: 'dist',
        emptyOutDir: true,
    },
    resolve: {
        alias: {
            '@': path.resolve(__dirname, './src'),
        },
    },
    optimizeDeps: {
        // Pre-bundle at server start: pdfjs-dist is only ever loaded via a
        // runtime dynamic import (the PDF viewer), so without this Vite
        // discovers it mid-session and re-optimizes, breaking the import
        // for already-open tabs. Legacy build — see WorldInteractions.
        include: ['pdfjs-dist/legacy/build/pdf.mjs'],
    },
});
