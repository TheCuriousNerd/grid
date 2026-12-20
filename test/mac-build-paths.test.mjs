// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { readFileSync } from 'node:fs';
import { electronBuilderMacOutputDirectory, verifyUniversalArchitectures } from '../scripts/mac-build-paths.mjs';

test('the macOS build verifier follows electron-builder architecture directories', () => {
    assert.equal(electronBuilderMacOutputDirectory('x64'), 'mac');
    assert.equal(electronBuilderMacOutputDirectory('arm64'), 'mac-arm64');
    assert.equal(electronBuilderMacOutputDirectory('universal'), 'mac-universal');
});

test('universal binaries must contain both Intel and Apple Silicon slices', () => {
    verifyUniversalArchitectures('x86_64 arm64\n', 'launcher');
    verifyUniversalArchitectures('arm64 x86_64', 'framework');
    assert.throws(() => verifyUniversalArchitectures('arm64', 'launcher'), /Missing x86_64 in launcher/);
    assert.throws(() => verifyUniversalArchitectures('x86_64', 'framework'), /Missing arm64 in framework/);
    assert.throws(() => verifyUniversalArchitectures('', 'launcher'), /Missing/);
});

test('desktop packaging retains all supported CPU targets', () => {
    const { scripts, build } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
    assert.match(scripts['build:mac:unsigned'], /--mac --universal --dir/);
    assert.match(readFileSync(new URL('../scripts/build-mac.mjs', import.meta.url), 'utf8'), /'--mac', '--universal'/);
    assert.match(scripts['build:linux'], /--linux --x64 --arm64/);
    for (const target of ['nsis', 'portable']) {
        assert.deepEqual(build.win.target.find(entry => entry.target === target)?.arch, ['x64', 'ia32']);
    }
});
