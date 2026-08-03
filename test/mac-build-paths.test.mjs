import assert from 'node:assert/strict';
import test from 'node:test';

import { electronBuilderMacOutputDirectory } from '../scripts/mac-build-paths.mjs';

test('the macOS build verifier follows electron-builder architecture directories', () => {
    assert.equal(electronBuilderMacOutputDirectory('x64'), 'mac');
    assert.equal(electronBuilderMacOutputDirectory('arm64'), 'mac-arm64');
    assert.equal(electronBuilderMacOutputDirectory('universal'), 'mac-universal');
});
