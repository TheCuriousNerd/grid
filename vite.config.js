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

// DEV_LOCAL_DATA intentionally puts identities, spaces, blobs, and the
// private absolute-path reference catalog under this checkout. Vite's root is
// also the checkout, so deny both normal and /@fs/ requests before any static
// middleware can expose grid_data during browser/Electron development.
const denyPrivateGridData = () => ({
    name: 'deny-private-grid-data',
    configureServer(server) {
        server.middlewares.use((req, res, next) => {
            let pathname = '';
            try {
                pathname = new URL(req.url || '/', 'http://localhost').pathname;
                // Vite and its downstream static middleware may decode URL
                // components again. Normalize nested encodings here too so a
                // double-encoded "grid_data" cannot fall through to them.
                for (let pass = 0; pass < 8; pass++) {
                    const decoded = decodeURIComponent(pathname);
                    if (decoded === pathname) break;
                    pathname = decoded;
                }
            } catch {
                res.statusCode = 400;
                res.end('Bad request');
                return;
            }
            const normalized = pathname.replaceAll('\\', '/');
            if (/(^|\/)grid_data(?:\/|$)/i.test(normalized)) {
                res.statusCode = 404;
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.end('Not found');
                return;
            }
            next();
        });
    }
});

export default defineConfig({
    root: '.',
    base: './',
    publicDir: 'public',
    plugins: [denyPrivateGridData(), copyPdfjsAssets()],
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
