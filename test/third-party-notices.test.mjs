// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fontDownload, fontSource, reviewedFontInputs, verifyPdfAssets } from '../scripts/pdf-assets.mjs';
import path from 'node:path';
import test from 'node:test';
import { basisNoticeTitle, checkInventory, collectNotices, noticesPlugin, verifyDecoderAssets } from '../scripts/third-party-notices.mjs';
import { getHelpPage } from '../src/modules/core/ui/HelpContent.js';

const { inventory, sections, text } = collectNotices();
const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8').replaceAll('\r\n', '\n').trim();

test('reviewed inputs match, including nested packages, decoder files and generated notices', () => {
    const expected = JSON.parse(read('third-party/inventory.json'));
    checkInventory(inventory, expected);
    for (const key of ['node_modules/three', 'public/decoders/basis/basis_transcoder.wasm', 'packages/spz/decoder.js', 'outputSha256']) {
        assert.throws(() => checkInventory({ ...inventory, [key]: 'changed' }, expected), /review needed/);
    }
    assert.throws(() => checkInventory(inventory, { ...expected, removed: true }), /removed/);
    assert.equal(collectNotices().text, text);
});

test('project attribution reaches Help, distributions and the example licence', () => {
    const credit = JSON.parse(read('package.json')).build.copyright;
    assert.equal(credit, 'Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.');
    assert.ok(getHelpPage('about').html.includes(credit));
    assert.ok(text.includes(credit));
    for (const file of ['README.md', 'licensing/texts/MIT.txt']) assert.ok(read(file).includes(credit));
});

test('notices preserve upstream terms, attribution and source information', () => {
    for (const file of ['public/decoders/LICENSE.txt', 'public/decoders/basis/NOTICE.txt',
        'public/decoders/draco/AUTHORS.txt', 'public/icons/grid/LICENSE.txt',
        'third-party/clipper-lib.txt', 'node_modules/three/LICENSE', 'packages/spz/LICENSES.txt',
        'node_modules/pdfjs-dist/standard_fonts/LICENSE_FOXIT', 'node_modules/pdfjs-dist/wasm/LICENSE_JBIG2',
        'node_modules/pdfjs-dist/standard_fonts/LICENSE_LIBERATION',
        'node_modules/pdfjs-dist/LICENSE', 'third-party/MPL-2.0.txt']) {
        assert.ok(text.includes(read(file)), file);
    }
    for (const marker of ['2025 Adobe Inc.', '2026 Adobe Inc.', '2025 Niantic Labs',
        'zlib 1.3.2', 'Zstandard 1.5.7', 'Emscripten 4.0.23']) assert.ok(text.includes(marker), marker);
    const clipper = sections.find(section => section.title.startsWith('clipper-lib '));
    assert.match(clipper.body, /Boost Software License - Version 1.0/);
    assert.match(clipper.body, /Copyright \(c\) 2005-2009  Tom Wu/);
    assert.match(clipper.body, /All redistributions must retain/);
    assert.ok(inventory['node_modules/pdfjs-dist']);
    assert.ok(!Object.keys(inventory).some(key => key.includes('@napi-rs/canvas')));
    const lock = JSON.parse(read('package-lock.json')).packages;
    assert.ok(lock['node_modules/pdfjs-dist'].dev);
    for (const [name, entry] of Object.entries(lock)) {
        if (name.includes('@napi-rs/canvas')) assert.ok(entry.dev, name);
    }
    assert.ok(!text.includes(process.cwd()));
    assert.ok(getHelpPage('about').related.includes('third-party-notices'));
    assert.equal(typeof getHelpPage('third-party-notices').build, 'function');
});

test('Basis carries its own full Zstandard terms and xxHash credits, independently of SPZ', () => {
    const credits = read('public/decoders/basis/Zstandard-and-xxHash-credits.txt');
    const license = read('public/decoders/basis/Zstandard-LICENSE.txt');
    const matches = sections.filter(section => section.title === basisNoticeTitle);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].body, credits + '\n\n' + license);
    assert.match(credits, /2012-2021, Yann Collet, Facebook, Inc\./);
    assert.match(license, /2016-present, Facebook, Inc\./);
    assert.ok(text.includes(matches[0].body));
    assert.ok(sections.find(s => s.title === 'SPZ decoder built from source').body.includes('Zstandard 1.5.7'));
    const offline = noticesPlugin().load(path.resolve('src/modules/core/ui/noticeData.js'));
    assert.ok(offline.includes(JSON.stringify(matches[0].body)));
});

test('decoder inputs stay paired on refresh and in packaged files', () => {
    const prefix = 'public/decoders/';
    const names = Object.keys(inventory).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
    const load = file => readFileSync(new URL('../' + prefix + file, import.meta.url));
    assert.equal(names.length, 11);
    const reviewed = verifyDecoderAssets(names, load);
    for (const key of Object.keys(reviewed)) assert.equal(reviewed[key], inventory[key]);
    for (const name of names) {
        assert.throws(() => verifyDecoderAssets(names.filter(n => n !== name), load), /Missing decoder/);
        if (name !== 'README.txt') {
            assert.throws(() => verifyDecoderAssets(names, n => n === name ? Buffer.from('changed') : load(n)),
                /Review changed decoder/);
        }
    }
    assert.throws(() => verifyDecoderAssets([...names, 'basis/extra.wasm'], load), /Unexpected decoder/);
});

test('the font licence, four original TTFs and editable source stay paired across inventory updates', t => {
    const temp = mkdtempSync(path.join(tmpdir(), 'grid-pdf-fonts-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const inputs = reviewedFontInputs();
    const files = Object.keys(inputs);
    assert.equal(files.filter(file => file.endsWith('.ttf')).length, 4);
    assert.equal(inventory[fontSource], 'ad98b7498dc2992f7f0868f79b65ce4a720a3acdb63ab3f1f1cb6881117a5406');
    const source = sections.find(section => section.source);
    // Avoid Vite's automatic .gz Content-Encoding on the dev and preview servers.
    for (const file of [fontDownload, fontSource]) assert.ok(file.endsWith('.tgz'));
    assert.equal(source.source.path, fontDownload);
    assert.equal(source.source.devPath, fontSource);
    assert.equal(source.source.sha256, inventory[fontSource]);
    for (const marker of [fontDownload, fontSource, inventory[fontSource], 'FontForge']) {
        assert.ok(source.body.includes(marker), marker);
    }
    const copy = file => copyFileSync(new URL('../' + file, import.meta.url), path.join(temp, file));
    for (const file of files) {
        assert.equal(inventory[file], inputs[file]);
        mkdirSync(path.dirname(path.join(temp, file)), { recursive: true });
        copy(file);
    }
    assert.deepEqual(reviewedFontInputs(temp), inputs);
    for (const file of files) {
        writeFileSync(path.join(temp, file), 'wrong version');
        assert.throws(() => reviewedFontInputs(temp), /Review PDF font input/);
        copy(file);
    }
    const missing = files.find(file => file.endsWith('.ttf'));
    rmSync(path.join(temp, missing));
    assert.throws(() => reviewedFontInputs(temp), /changed PDF.js fonts/);
    copy(missing);
    const extra = path.join(temp, path.dirname(missing), 'LiberationSans-Extra.ttf');
    writeFileSync(extra, 'unreviewed');
    assert.throws(() => reviewedFontInputs(temp), /changed PDF.js fonts/);
    rmSync(extra);
    rmSync(path.join(temp, fontSource));
    assert.throws(() => reviewedFontInputs(temp), /ENOENT/);
});

test('web and desktop verifiers reject missing, extra and altered PDF assets', () => {
    const files = [fontDownload];
    for (const family of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
        const dir = new URL('../node_modules/pdfjs-dist/' + family + '/', import.meta.url);
        for (const entry of readdirSync(dir)) files.push('pdfjs/' + family + '/' + entry);
    }
    const readAsset = file => readFileSync(new URL('../' + (file === fontDownload
        ? fontSource : file.replace('pdfjs/', 'node_modules/pdfjs-dist/')), import.meta.url));
    verifyPdfAssets(files, readAsset);
    assert.throws(() => verifyPdfAssets(files.filter(file => file !== fontDownload), readAsset), /missing PDF/);
    assert.throws(() => verifyPdfAssets([...files, 'pdfjs/standard_fonts/extra.ttf'], readAsset), /Unexpected/);
    for (const changed of [fontDownload, 'pdfjs/standard_fonts/LiberationSans-Regular.ttf',
        'pdfjs/standard_fonts/LICENSE_LIBERATION']) {
        assert.throws(() => verifyPdfAssets(files, file => file === changed ? Buffer.alloc(0) : readAsset(file)),
            /PDF asset differs/);
    }
});

test('the Vite plugin emits the plain text, supplies offline Help and rejects unreviewed imports', () => {
    const plugin = noticesPlugin();
    const offline = plugin.load(path.resolve('src/modules/core/ui/noticeData.js'));
    assert.deepEqual(JSON.parse(offline.slice('export default '.length)), sections);
    const emitted = [];
    const context = { emitFile: file => emitted.push(file) };
    const bundle = id => ({ main: { type: 'chunk', modules: { [path.resolve(id)]: {} } } });
    plugin.generateBundle.call(context, {}, bundle('node_modules/three/build/three.module.js'));
    assert.deepEqual(emitted, [{ type: 'asset', fileName: 'THIRD-PARTY-NOTICES.txt', source: text }]);
    assert.throws(() => plugin.generateBundle.call(context, {}, bundle('node_modules/unlisted/index.js')),
        /Unreviewed bundled dependency/);
});

test('offline distributions include the complete first-party terms alongside dependency notices', () => {
    assert.equal(sections.find(section => section.title === 'Grid Zero license')?.body,
        read('LICENSE.md').replaceAll('\r\n', '\n').trim());
    for (const file of ['TERMS.md', 'PERMISSIONS.md', 'texts/GPL-3.0-only.txt', 'texts/MIT.txt',
        'texts/CC-BY-4.0.txt', 'BRANDING.md', 'map.json']) {
        const body = read('licensing/' + file).replaceAll('\r\n', '\n').trim();
        assert.equal(sections.find(entry => entry.title === 'Grid Zero · ' + file)?.body, body);
        assert.ok(text.includes(body));
    }
});
