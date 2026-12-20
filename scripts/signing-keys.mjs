// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function readSecret(file) {
    if (!file || !path.isAbsolute(file)) throw new Error('Expected absolute paths to both signing keys');
    const info = fs.lstatSync(file);
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077))) {
        throw new Error('Use owner-only regular files for signing keys');
    }
    return fs.readFileSync(file);
}

export function readSigningKeys(edPath, mlPath, pins) {
    const keys = {
        ed25519: createPrivateKey(readSecret(edPath)),
        mlDsa65: createPrivateKey(readSecret(mlPath))
    };
    if (pins !== undefined) {
        for (const [field, key] of Object.entries(keys)) {
            const pem = createPublicKey(key).export({ type: 'spki', format: 'pem' });
            if (pem !== pins?.[field]) throw new Error('Signing key does not match the ' + field + ' pin');
        }
    }
    return keys;
}
