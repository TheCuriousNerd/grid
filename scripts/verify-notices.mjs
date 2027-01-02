// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Verify real artifacts after building. Never sign, launch or upload anything.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fontArchive, fontDownload, verifyPdfAssets } from './pdf-assets.mjs';
import { basisNoticeTitle, checkInventory, collectNotices, verifyDecoderAssets } from './third-party-notices.mjs';

const { text, inventory, sections } = collectNotices();
const basis = sections.find(entry => entry.title === basisNoticeTitle);
assert.ok(basis?.body && text.includes(basis.body), 'Missing Basis Zstandard notice');
const decoders = Object.fromEntries(Object.entries(inventory).filter(([key]) => key.startsWith('public/decoders/')));
function verifyDecoders(files, readFile) {
    assert.deepEqual(verifyDecoderAssets(files, readFile), decoders, 'Packaged decoder inputs differ');
}
checkInventory(inventory, JSON.parse(fs.readFileSync(new URL('../third-party/inventory.json', import.meta.url), 'utf8')));
const name = 'THIRD-PARTY-NOTICES.txt';
const args = process.argv.slice(2);
if (!args.length) throw new Error('Pass --web, a .gridcore path, or a packaged app.asar path');
for (const target of args) {
    if (target === '--web') {
        assert.ok(fs.readFileSync(path.join('dist', name), 'utf8') === text, 'Hosted notices differ');
        const decoderFiles = fs.readdirSync('dist/decoders', { recursive: true })
            .filter(file => fs.statSync(path.join('dist/decoders', file)).isFile())
            .map(file => file.replaceAll('\\', '/'));
        verifyDecoders(decoderFiles, file => fs.readFileSync(path.join('dist/decoders', file)));
        const files = fs.readdirSync('dist/pdfjs', { recursive: true })
            .map(file => 'pdfjs/' + file.replaceAll('\\', '/'))
            .filter(file => fs.statSync(path.join('dist', file)).isFile());
        verifyPdfAssets(files, file => fs.readFileSync(path.join('dist', file)));
        const html = fs.readFileSync('dist/grid.html', 'utf8');
        // Depending on the bundler, multiline strings may be literals or JSON escapes.
        assert.ok(html.includes(basis.body) || html.includes(JSON.stringify(basis.body).slice(1, -1)),
            'Missing or incomplete offline Basis Zstandard notice');
        for (const section of sections.filter(s => s.title.startsWith('Grid Zero · ') || s.title === 'Grid Zero license')) {
            // esbuild can encode multiline text as a template literal.
            const literal = section.body.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${');
            assert.ok(html.includes(section.body) || html.includes(literal) ||
                html.includes(JSON.stringify(section.body).slice(1, -1)),
                'Missing offline terms: ' + section.title);
        }
        assert.ok(!html.includes('GaussianSpzWorker-'), 'Standalone SPZ worker must be embedded');
        for (const marker of ['Alexander Strupinski (TheCuriousNerd)', 'Filter third-party notices', 'SPZ decoder built from source',
            fontDownload, 'pdfjs-dist/wasm/LICENSE_JBIG2', 'Permission is hereby granted', 'Draco authors']) {
            assert.ok(html.includes(marker), 'Missing offline notice marker: ' + marker);
        }
    } else if (target.endsWith('.gridcore')) {
        const { files, manifest } = JSON.parse(fs.readFileSync(target, 'utf8'));
        assert.ok(!Object.keys(files).some(file => /LiberationSans.*\.ttf$/i.test(file) || file.endsWith(fontArchive)),
            'Core images rely on host PDF assets');
        assert.ok(Buffer.from(files[name], 'base64').toString() === text, 'Core notice payload differs');
        assert.equal(manifest.files[name].sha256, 'sha256-' + inventory.outputSha256);
        assert.equal(manifest.files[name].size, Buffer.byteLength(text));
    } else if (target.endsWith('.asar')) {
        const { extractFile, listPackage } = await import('@electron/asar');
        for (const file of ['LICENSE.md', 'licensing/TERMS.md', 'licensing/PERMISSIONS.md',
            'licensing/BRANDING.md', 'licensing/README.md', 'licensing/map.json',
            'docs/HISTORICAL_SOURCES.md', 'THIRD-PARTY-NOTICES.md', 'CONTRIBUTING.md',
            ...['GPL-3.0-only', 'MIT', 'CC-BY-4.0', 'DCO-1.1'].map(id => 'licensing/texts/' + id + '.txt')]) {
            const expected = fs.readFileSync(new URL('../' + file, import.meta.url));
            assert.ok(extractFile(target, file).equals(expected), 'Desktop license differs: ' + file);
        }
        const adapter = 'node_modules/lazy-val/';
        const paths = listPackage(target).map(file => file.replaceAll('\\', '/').replace(/^\//, ''));
        // Electron loads the history importer before opening the first window.
        // Three's examples are excluded from desktop archives by electron-builder.
        const history = extractFile(target, 'electron/history-repository.js').toString();
        assert.doesNotMatch(history, /from ['"]three\/examples\//, 'History imports an excluded Three.js example');
        const zipPackage = JSON.parse(extractFile(target, 'node_modules/fflate/package.json'));
        const zipEntry = 'node_modules/fflate/esm/index.mjs';
        assert.equal(zipPackage.version, inventory['node_modules/fflate'].version);
        assert.ok(extractFile(target, zipEntry).equals(fs.readFileSync(new URL('../' + zipEntry, import.meta.url))),
            'Packaged history ZIP dependency differs');
        assert.ok(!paths.some(file => file.includes('node_modules/@adobe/spz/')), 'Prebuilt SPZ in ASAR');
        const nodePdf = /(?:^|\/)node_modules\/(?:@napi-rs\/canvas(?:-[^/]+)?|pdfjs-dist)(?:\/|$)/;
        assert.deepEqual(paths.filter(file => nodePdf.test(file) || /(?:^|\/)skia\.[^/]+\.node$/.test(file)), [],
            'Desktop must use the renderer PDF bundle only');
        assert.ok(paths.some(file => /^dist\/assets\/pdf\.worker-.*\.mjs$/.test(file)), 'Missing PDF worker');
        const decoderFiles = paths.filter(file => /^dist\/decoders\/.+\.[^/]+$/.test(file))
            .map(file => file.slice('dist/decoders/'.length));
        verifyDecoders(decoderFiles, file => extractFile(target, 'dist/decoders/' + file));
        const files = paths.filter(file => /^dist\/pdfjs\/[^/]+\/.+/.test(file))
            .map(file => file.slice('dist/'.length));
        verifyPdfAssets(files, file => extractFile(target, 'dist/' + file));
        assert.deepEqual(paths.filter(file => file.includes(adapter)).sort(),
            [adapter + 'index.cjs', adapter + 'package.json'], 'Unexpected packaged lazy-val files');
        for (const file of ['index.cjs', 'package.json']) {
            const expected = fs.readFileSync(new URL('../packages/lazy-val/' + file, import.meta.url));
            assert.ok(extractFile(target, adapter + file).equals(expected), 'Packaged lazy-val differs: ' + file);
        }
        assert.ok(extractFile(target, 'dist/' + name).toString() === text, 'Desktop notices differ');
        for (const file of ['LICENSE.electron.txt', 'LICENSES.chromium.html']) {
            const dir = path.dirname(target);
            assert.ok([dir, path.dirname(dir)].some(base => fs.existsSync(path.join(base, file))),
                'Missing ' + file);
        }
    } else throw new Error('Unsupported notice target: ' + target);
    console.log('Notices verified:', target);
}
