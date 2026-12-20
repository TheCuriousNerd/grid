// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { checkOfficialPins } from './check-signing-pins.mjs';
import { execFileSync } from 'node:child_process';
import { signBoth } from '../shared/dual-signature.js';
import { readSigningKeys } from './signing-keys.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyManifest, verifyAsset, requireValid } from '../electron/release-manifest.js';
import { activeReleaseKey, releaseKeys } from '../electron/release-keys.js';

export function signVerifiedDocument(bytes, version, pem, keys = releaseKeys) {
    const signature = signBoth(bytes, pem);
    const manifest = verifyManifest(bytes, signature, version, keys);
    return { signature, manifest };
}

async function main([commit, assets, output, ...extra]) {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const keyFile = process.env.GRID_RELEASE_SIGNING_KEY_PATH;
    const mlFile = process.env.GRID_RELEASE_ML_DSA_65_KEY_PATH;
    requireValid(commit && assets && output && !extra.length && path.isAbsolute(keyFile || '') && path.isAbsolute(mlFile || ''),
        'set GRID_RELEASE_SIGNING_KEY_PATH and GRID_RELEASE_ML_DSA_65_KEY_PATH and pass FULL_COMMIT ASSETS NEW_OUTPUT_DIRECTORY');
    requireValid(!fs.existsSync(output), 'use a fresh output directory');
    checkOfficialPins();
    // No partial verifier output can reach the signer if a distribution gate fails.
    const bytes = execFileSync(process.execPath, ['scripts/verify-release.mjs', 'distribution', commit,
        path.resolve(assets)], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
    const keys = readSigningKeys(keyFile, mlFile, releaseKeys[activeReleaseKey]);
    const { signature, manifest } = signVerifiedDocument(bytes, version, keys);
    requireValid(manifest.commit === commit, 'source mismatch');
    for (const name of manifest.hashes.keys()) await verifyAsset(manifest, path.resolve(assets, name));
    fs.mkdirSync(output);
    fs.writeFileSync(path.join(output, 'SHA256SUMS'), bytes, { flag: 'wx' });
    fs.writeFileSync(path.join(output, 'SHA256SUMS.sig'), signature.ed25519, { flag: 'wx' });
    fs.writeFileSync(path.join(output, 'SHA256SUMS.ml-dsa-65.sig'), signature.mlDsa65, { flag: 'wx' });
    console.log('Signed', version, commit, manifest.keyId);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
