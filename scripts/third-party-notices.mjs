// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// One offline inventory for the shell, browser and independently shipped core.
// Intentionally a superset so an offline export never depends on a sibling file.
import { fontArchive, fontDownload, fontSource, pdfFamilies, reviewedFontInputs } from './pdf-assets.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const reviewFile = path.join(root, 'third-party/inventory.json');
const read = file => fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n').trim();
const hash = data => createHash('sha256').update(data).digest('hex');
const licenseFiles = dir => fs.readdirSync(path.join(root, dir), { withFileTypes: true })
    .filter(entry => entry.isFile() && /^(licen[cs]e|notice|copying|copyright|thirdpartynotices)/i.test(entry.name))
    .map(entry => dir + '/' + entry.name).sort();
// Monaco and PDF.js are compiled into lazy chunks. Their inputs need notices
// even though Electron must not copy their full development trees into ASAR.
const tooling = new Set([
    'node_modules/pdfjs-dist', 'node_modules/electron', 'node_modules/@tabler/icons', 'node_modules/monaco-editor',
    'node_modules/monaco-editor/node_modules/marked', 'node_modules/dompurify',
    'node_modules/@vscode/diff', 'node_modules/@types/trusted-types'
]);

// Keep these upstream builds, the Zstandard BSD option and the extracted
// credits together, including when regenerating the general inventory.
const decoderPins = {
    'LICENSE.txt': 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
    'basis/NOTICE.txt': '6ca45ad1bcf5da7f0e11cca722670868e2298f4f0862319e1d1b5cd82b55acc1',
    'basis/Zstandard-LICENSE.txt': '2c1a7fa704df8f3a606f6fc010b8b5aaebf403f3aeec339a12048f1ba7331a0b',
    'basis/Zstandard-and-xxHash-credits.txt': 'c16657995fa32d634e34c013ec44401bf688788e46d73bc01a7c4033e288a13b',
    'basis/basis_transcoder.js': '48a0ef319a28bf0224ee88ded34f74eaf97c175bba9eb18b47fb9720510ad6c4',
    'basis/basis_transcoder.wasm': '79ae97d781e10a566659c689b7bb1de91726453f55f9f5e3bcc07a4e3904070f',
    'draco/AUTHORS.txt': '7399754545fa82fbf402e3e91d50de0b63772870fd807c48dd9af25c042efb10',
    'draco/draco_decoder.js': '8625489da79a805f4f2a7d511c3e52d8b4085608a9d2a4d5f4f9de5db0aea04f',
    'draco/draco_decoder.wasm': 'a680d927bed9cb864ddbd63521868891af2bfbe755092761b4837487618df8ac',
    'draco/draco_wasm_wrapper.js': '8bb2952d2ba7d67e1414f8df819410cb0434a666be53f671fff75f68843d76f6',
};
const basisCredits = 'public/decoders/basis/Zstandard-and-xxHash-credits.txt';
const basisLicense = 'public/decoders/basis/Zstandard-LICENSE.txt';
export const basisNoticeTitle = 'Basis Universal • Zstandard 1.4.9 and xxHash';

export function verifyDecoderAssets(files, readFile) {
    const inventory = {};
    const expected = new Set(['README.txt', ...Object.keys(decoderPins)]);
    for (const file of files) {
        if (!expected.delete(file)) throw new Error('Unexpected decoder file: ' + file);
        const actual = hash(readFile(file));
        inventory['public/decoders/' + file] = actual;
        if (decoderPins[file] && actual !== decoderPins[file])
            throw new Error('Review changed decoder file: ' + file);
    }
    if (expected.size) throw new Error('Missing decoder files: ' + [...expected].join(', '));
    return inventory;
}

export function collectNotices() {
    const lock = JSON.parse(read('package-lock.json')).packages;
    const inventory = {};
    const sections = [];
    const add = (title, body) => {
        if (!body?.trim()) throw new Error('Empty third-party notice for ' + title);
        sections.push({ title, body });
    };
    const texts = files => files.map(file => {
        const text = read(file);
        if (!text || text.includes('\uFFFD')) throw new Error('Invalid notice ' + file);
        return text;
    }).join('\n\n');

    add('Grid Zero', JSON.parse(read('package.json')).build.copyright);
    add('Grid Zero license', read('LICENSE.md'));
    for (const file of ['TERMS.md', 'PERMISSIONS.md', 'texts/GPL-3.0-only.txt', 'texts/MIT.txt',
        'texts/CC-BY-4.0.txt', 'BRANDING.md', 'map.json']) {
        add('Grid Zero · ' + file, read('licensing/' + file));
    }
    add('Grid Zero third-party notices',
        'This collection covers multiple distribution formats. Some components are optional or platform specific. ' +
        'Desktop packages also include Electron and Chromium licence files. Original terms apply to each component.');
    const decoderDir = path.join(root, 'public/decoders');
    const files = fs.readdirSync(decoderDir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => path.relative(decoderDir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
        .sort();
    Object.assign(inventory, verifyDecoderAssets(files, file => fs.readFileSync(path.join(decoderDir, file))));
    add('Basis Universal and Draco', texts(['public/decoders/README.txt', 'public/decoders/basis/NOTICE.txt',
        'public/decoders/draco/AUTHORS.txt', 'public/decoders/LICENSE.txt']));
    add(basisNoticeTitle, texts([basisCredits, basisLicense]));
    add('SPZ decoder built from source', texts(['packages/spz/LICENSES.txt']));
    for (const file of ['packages/spz/decoder.js', 'packages/spz/LICENSES.txt', 'scripts/build-spz.py']) {
        inventory[file] = hash(fs.readFileSync(path.join(root, file)));
    }
    for (const key of Object.keys(lock).sort()) {
        if (key.endsWith('node_modules/@adobe/spz')) throw new Error('Unexpected prebuilt SPZ dependency');
        const pkg = lock[key];
        // The updater and builder must all resolve the single Grid-owned adapter.
        if (key.endsWith('node_modules/lazy-val')) {
            if (key !== 'node_modules/lazy-val' || pkg.resolved !== 'file:packages/lazy-val') {
                throw new Error('Unexpected lazy-val dependency: ' + key);
            }
            for (const file of ['package.json', 'index.cjs']) {
                if (read(key + '/' + file) !== read('packages/lazy-val/' + file)) {
                    throw new Error('Stale local lazy-val adapter. Run npm ci.');
                }
            }
            continue;
        }
        if (!key || (pkg.dev && !tooling.has(key))) continue;
        const name = key.split('node_modules/').at(-1);
        if (!pkg.license || !pkg.integrity) throw new Error('Unclassified dependency ' + key);
        inventory[key] = { version: pkg.version, license: pkg.license, integrity: pkg.integrity };
        const installed = JSON.parse(read(key + '/package.json'));
        if (installed.version !== pkg.version || installed.license !== pkg.license) {
            throw new Error('Installed metadata differs from lockfile for ' + key);
        }
        const title = name + ' ' + pkg.version;
        const files = licenseFiles(key);
        let note = 'Declared licence: ' + pkg.license;
        // The npm tarball links to the terms but ships neither licence file.
        if (name === 'clipper-lib') {
            files.push('third-party/clipper-lib.txt');
            note += '\nBoost Software License 1.0 and bundled JSBN terms';
        }
        if (!files.length) throw new Error('Missing licence text for ' + key);
        if (name === 'node-forge') note += '\nGrid uses the BSD option.';
        if (name === '@tabler/icons' && read(files[0]) !== read('public/icons/grid/LICENSE.txt')) {
            throw new Error('Regenerate the Tabler icon notice');
        }
        const body = texts(files);
        inventory[key].notice = hash(body);
        add(title, note + '\n\n' + body);
        if (name === 'pdfjs-dist') {
            Object.assign(inventory, reviewedFontInputs());
            sections.push({
                title: 'Liberation Sans 1.07.4 font source',
                body: [
                    'Copyright © 2007–2011 Red Hat, Inc. See LICENSE_LIBERATION below for GPL version 2 and the font-specific terms.',
                    'Distributions with the four Liberation Sans fonts include the complete original source archive beside the fonts.',
                    'Web and desktop renderer path: ' + fontDownload,
                    'Repository path: ' + fontSource,
                    'SHA-256: ' + inventory[fontSource],
                    'Extract the archive, enter liberation-fonts-1.07.4 and run make ttf-dir with GNU Make and FontForge.',
                    'The standalone HTML and core image alone contain notices only for these fonts.'
                ].join('\n'),
                source: { name: fontArchive, path: fontDownload, devPath: fontSource, sha256: inventory[fontSource] }
            });
            for (const dir of pdfFamilies) {
                const notices = licenseFiles(key + '/' + dir);
                if (!notices.length) throw new Error('Missing PDF.js asset notices for ' + dir);
                for (const file of notices) add(file.slice('node_modules/'.length), texts([file]));
            }
        }
    }
    add('Mozilla Public License 2.0', read('third-party/MPL-2.0.txt'));
    const text = sections.map(({ title, body }) => '=== ' + title + ' ===\n\n' + body).join('\n\n') + '\n';
    inventory.outputSha256 = hash(text);
    return { inventory, sections, text };
}

export function checkInventory(actual, expected) {
    const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
    const drift = [...keys].filter(key => JSON.stringify(actual[key]) !== JSON.stringify(expected[key]));
    if (drift.length) throw new Error('Third-party notice review needed for ' + drift.join(', ') +
        '. See THIRD-PARTY-NOTICES.md before running npm run notices:update.');
}

export function noticesPlugin() {
    const { inventory, sections, text } = collectNotices();
    checkInventory(inventory, JSON.parse(read('third-party/inventory.json')));
    const modulePath = path.join(root, 'src/modules/core/ui/noticeData.js');
    return {
        name: 'grid-third-party-notices',
        enforce: 'pre',
        load(id) {
            if (path.normalize(id) === modulePath) return 'export default ' + JSON.stringify(sections);
        },
        generateBundle(_, bundle) {
            // Catch development-only packages that become renderer dependencies.
            for (const chunk of Object.values(bundle)) {
                if (chunk.type !== 'chunk') continue;
                for (const id of Object.keys(chunk.modules)) {
                    const rel = path.relative(root, id.replace(/^\0/, '')).replaceAll('\\', '/');
                    const key = rel.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/?]+)/)?.[1];
                    if (key && !inventory[key]) throw new Error('Unreviewed bundled dependency ' + key);
                }
            }
            this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-NOTICES.txt', source: text });
        }
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { inventory, text } = collectNotices();
    if (process.argv.includes('--update')) {
        fs.writeFileSync(reviewFile, JSON.stringify(inventory, null, 2) + '\n');
    } else {
        checkInventory(inventory, JSON.parse(read('third-party/inventory.json')));
    }
    console.log('Third-party notices SHA-256', hash(text));
}
