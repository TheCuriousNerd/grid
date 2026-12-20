// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { verifyManifest, verifyAsset, requireValid } from '../electron/release-manifest.js';
import { releaseKeys, activeReleaseKey } from '../electron/release-keys.js';

const [version, directory, ...files] = process.argv.slice(2);
if (version === '--public-key') {
    const keys = releaseKeys[activeReleaseKey];
    requireValid(keys.ed25519 && keys.mlDsa65, 'both release keys must be configured');
    process.stdout.write(keys.ed25519 + keys.mlDsa65);
} else {
    requireValid(version && directory, 'pass VERSION DIRECTORY [FILENAME ...]');
    const [bytes, ed25519, mlDsa65] = await Promise.all(['SHA256SUMS', 'SHA256SUMS.sig', 'SHA256SUMS.ml-dsa-65.sig']
        .map(name => readFile(path.resolve(directory, name))));
    const manifest = verifyManifest(bytes, { ed25519, mlDsa65 }, version);
    const selected = files.length ? files : [...manifest.hashes.keys()];
    for (const name of selected) {
        requireValid(manifest.hashes.has(name), 'unknown file');
        await verifyAsset(manifest, path.resolve(directory, name), name);
    }
    console.log('Verified', manifest.keyId, manifest.version, manifest.commit, selected.join(', '));
}
