// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createHash, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { releaseKeys, activeReleaseKey } from '../electron/release-keys.js';

export function checkSigningPins(release, core) {
    const fingerprints = new Set();
    for (const [role, keys] of Object.entries({ release, core })) {
        for (const [field, algorithm] of [['ed25519', 'ed25519'], ['mlDsa65', 'ml-dsa-65']]) {
            const pem = keys?.[field];
            const message = 'Missing or invalid ' + role + ' ' + algorithm + ' public key';
            if (typeof pem !== 'string' || !pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error(message);
            const key = createPublicKey(pem);
            if (key.asymmetricKeyType !== algorithm || key.export({ type: 'spki', format: 'pem' }) !== pem) {
                throw new Error(message);
            }
            const digest = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
            if (fingerprints.has(digest)) throw new Error('Use separate release and core keys');
            fingerprints.add(digest);
        }
    }
    return [...fingerprints];
}

export function checkOfficialPins() {
    const core = JSON.parse(readFileSync(new URL('../server/core-image-trusted-keys.json', import.meta.url)));
    return checkSigningPins(releaseKeys[activeReleaseKey], core['grid-zero-core-2026-01']);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const labels = ['release Ed25519', 'release ML-DSA-65', 'core Ed25519', 'core ML-DSA-65'];
    checkOfficialPins().forEach((digest, index) => console.log(labels[index], digest));
}
