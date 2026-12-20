// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pdf = 'node_modules/pdfjs-dist/';
export const pdfFamilies = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];
// Vite serves .gz as Content-Encoding: gzip, changing the bytes seen by fetch.
export const fontArchive = 'liberation-fonts-1.07.4.tgz';
export const fontSource = 'third-party/' + fontArchive;
export const fontDownload = 'pdfjs/standard_fonts/' + fontArchive;

// PDF.js indexes its XFA width and scaling tables by glyph ID. Review the
// complete set together, even when regenerating the general notice inventory.
const fonts = pdf + 'standard_fonts/';
const pins = {
    [fonts + 'LiberationSans-Bold.ttf']: '361c61b82d575c5c35fd9157fda8b0194bcfcd0d88ea8521a4fb5dd53d33dddc',
    [fonts + 'LiberationSans-BoldItalic.ttf']: 'a224075ac17495ad0a3af3bc0a419ac0704a8b3fd1095456201fb9b095fc281d',
    [fonts + 'LiberationSans-Italic.ttf']: '832b4406dbef23628800d3aaad21048534ac84d7e3ad955be83b8172ed8ef512',
    [fonts + 'LiberationSans-Regular.ttf']: 'f8ace1f892b2bd9dc1792ba7f097fa7588f84fed48321480e04de5390828221f',
    [fonts + 'LICENSE_LIBERATION']: 'd2c4d5b3e115a519cb58eb691aa64538397e2611f9ebe801392cf9667997e7dc',
    [fontSource]: 'ad98b7498dc2992f7f0868f79b65ce4a720a3acdb63ab3f1f1cb6881117a5406'
};

export function reviewedFontInputs(base = root) {
    const actual = fs.readdirSync(path.join(base, fonts))
        .filter(name => /liberation|\.(ttf|otf|woff2?)$/i.test(name))
        .map(name => fonts + name).sort();
    assert.deepEqual(actual, Object.keys(pins).filter(key => key.startsWith(fonts)).sort(),
        'Review changed PDF.js fonts and corresponding source');
    for (const [file, expected] of Object.entries(pins)) {
        const sha = createHash('sha256').update(fs.readFileSync(path.join(base, file))).digest('hex');
        assert.equal(sha, expected, 'Review PDF font input ' + file);
    }
    return { ...pins };
}

// Both static hosts and Electron must ship the complete asset set, including
// the editable source. Paths here are relative to the renderer root.
export function verifyPdfAssets(files, read) {
    const expected = new Map([[fontDownload, fontSource]]);
    for (const family of pdfFamilies) {
        const dir = pdf + family + '/';
        for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
            if (entry.isFile()) expected.set('pdfjs/' + family + '/' + entry.name, dir + entry.name);
        }
    }
    assert.deepEqual([...files].sort(), [...expected.keys()].sort(), 'Unexpected or missing PDF assets');
    for (const [file, source] of expected) {
        assert.ok(read(file).equals(fs.readFileSync(path.join(root, source))), 'PDF asset differs: ' + file);
    }
}
