// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { gridEditorPlugin } from './scripts/grid-editor-bundle.mjs';
import { noticesPlugin } from './scripts/third-party-notices.mjs';
import { fontDownload, fontSource, pdfFamilies } from './scripts/pdf-assets.mjs';
import { defineConfig } from 'vite';
import { execFileSync } from 'node:child_process';
import path from 'path';
import fs from 'fs';

// pdf.js resolves character maps, standard fonts and its wasm image
// decoders (JPEG2000/JBIG2 — common in scanned/print PDFs) at runtime via
// URL. Ship them with the build under dist/pdfjs/ so the packaged app can
// serve them; dev reads them straight from node_modules.
const copyPdfjsAssets = () => ({
    name: 'copy-pdfjs-assets',
    writeBundle({ dir }) {
        const src = path.resolve(__dirname, 'node_modules/pdfjs-dist');
        for (const family of pdfFamilies) {
            fs.cpSync(path.join(src, family), path.join(dir, 'pdfjs', family), { recursive: true });
        }
        fs.copyFileSync(path.join(__dirname, fontSource), path.join(dir, fontDownload));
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

// Keep Git optional for source archives. Only expose a commit ID to the UI.
const developmentLabel = {
    name: 'grid-development-label',
    config(_, { mode }) {
        if (mode !== 'development') return;
        let suffix = '-dev';
        try {
            const head = fs.existsSync(path.join(__dirname, '.git')) && execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
                cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
            }).trim();
            if (/^[a-f0-9]{40}$/.test(head)) suffix += '+' + head.slice(0, 12);
        } catch { /* Source archives can still run in development mode. */ }
        return { define: { __GRID_DEV_SUFFIX__: JSON.stringify(suffix) } };
    }
};

export default defineConfig({
    root: '.',
    base: './',
    publicDir: 'public',
    plugins: [developmentLabel, gridEditorPlugin(), noticesPlugin(), denyPrivateGridData(), copyPdfjsAssets()],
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
