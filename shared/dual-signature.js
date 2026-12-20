// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

// One trusted ID selects both keys. Neither the payload nor its transport
// chooses algorithms or permits a fallback to a single signature.
export const ED_BYTES = 64;
export const ML_BYTES = 3309;

function signingKey(input, algorithm) {
    const key = input?.type === 'private' ? input : createPrivateKey(input);
    if (key.asymmetricKeyType !== algorithm) throw new Error('Expected a ' + algorithm + ' signing key');
    return key;
}

export function signBoth(bytes, keys) {
    const ed = signingKey(keys.ed25519, 'ed25519');
    const ml = signingKey(keys.mlDsa65, 'ml-dsa-65');
    return { ed25519: sign(null, bytes, ed), mlDsa65: sign(null, bytes, ml) };
}

function verifyOne(bytes, signature, input, algorithm, length) {
    if (!Buffer.isBuffer(signature) || signature.length !== length) return false;
    const key = input?.type === 'public' ? input : createPublicKey(input);
    return key.asymmetricKeyType === algorithm && verify(null, bytes, key, signature);
}

export function verifyBoth(bytes, signatures, keys) {
    try {
        return verifyOne(bytes, signatures.ed25519, keys.ed25519, 'ed25519', ED_BYTES)
            && verifyOne(bytes, signatures.mlDsa65, keys.mlDsa65, 'ml-dsa-65', ML_BYTES);
    } catch {
        // Unsupported crypto providers and malformed pins must fail closed.
        return false;
    }
}
