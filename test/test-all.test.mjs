// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { findTestFiles, groupTestFiles } from '../scripts/test-all.mjs';

test('the full run holds every test file once, with the peer tests in their own group', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const files = findTestFiles();
    const [ordinary, peer] = groupTestFiles(files, scripts);
    assert.deepEqual([...ordinary.files, ...peer.files].sort(), files);
    assert.ok(files.includes('test/test-all.test.mjs'));
    assert.ok(files.some((file) => file.startsWith('public/modules/player-stats/test/')));
    assert.ok(peer.files.includes('test/p2p-mesh-recovery.test.mjs'));
    assert.ok(ordinary.files.includes('test/remote-access.test.mjs'));
    // A renamed file must not linger in a script that then fails or skips it.
    const named = Object.values(scripts).flatMap((command) => command.match(/\S+\.test\.mjs/g) || [])
        .filter((file) => !file.includes('*'));
    assert.deepEqual(named.filter((file) => !files.includes(file)), []);
});
