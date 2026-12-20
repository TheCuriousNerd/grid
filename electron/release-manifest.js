// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { verifyBoth } from '../shared/dual-signature.js';
import { releaseKeys } from './release-keys.js';

export function requireValid(condition, message) {
    if (!condition) throw new Error('Release verification failed: ' + message);
}

export function versionParts(version) {
    requireValid(typeof version === 'string' && /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version),
        'invalid release version');
    return version.split('.').map(Number);
}

export function compareVersions(a, b) {
    const x = versionParts(a), y = versionParts(b);
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

export function feeds(version) {
    const prefix = 'Grid-Zero-' + version;
    return {
        'latest-mac.yml': [prefix + '-universal-mac.zip', prefix + '-universal.dmg'],
        'latest-linux.yml': [prefix + '-x86_64-linux.AppImage'],
        'latest-linux-arm64.yml': [prefix + '-arm64-linux.AppImage']
    };
}

export function releaseFiles(version, commit) {
    versionParts(version);
    requireValid(typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit), 'invalid source commit');
    const entries = feeds(version);
    const installer = 'Grid-Zero-Setup-' + version + '.exe';
    return [installer, 'Grid-Zero-' + version + '.exe', installer + '.blockmap', 'latest.yml',
        'windows-build.json', 'SHA256SUMS-windows', ...Object.keys(entries), ...Object.values(entries).flat(),
        ...entries['latest-mac.yml'].map(file => file + '.blockmap'),
        'grid.html', 'Grid-Core-' + version + '-' + commit.slice(0, 12) + '.gridcore'].sort();
}

// The exact UTF-8 bytes, including metadata comments and final LF, are signed.
export function checksumDocument(version, commit, keyId, digest) {
    requireValid(/^[a-z0-9-]{1,64}$/.test(keyId), 'invalid release key ID');
    const lines = ['# Grid Zero release v' + version, '# Source ' + commit, '# Key ' + keyId];
    for (const name of releaseFiles(version, commit)) {
        const hash = digest(name);
        requireValid(typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash), 'missing or invalid hash for ' + name);
        lines.push(hash + '  ' + name);
    }
    return Buffer.from(lines.join('\n') + '\n');
}

export function verifyManifest(bytes, signature, version, keys = releaseKeys) {
    requireValid(Buffer.isBuffer(bytes) && bytes.length <= 8192, 'missing or invalid signature files');
    const lines = bytes.toString('utf8').split('\n');
    const keyId = lines[2]?.slice(6);
    requireValid(Object.hasOwn(keys, keyId), 'unknown release signer');
    requireValid(verifyBoth(bytes, signature, keys[keyId]), 'both Ed25519 and ML-DSA-65 release signatures are required');
    const commit = lines[1].slice(9);
    const hashes = new Map(lines.slice(3, -1).map(line => [line.slice(66), line.slice(0, 64)]));
    requireValid(checksumDocument(version, commit, keyId, name => hashes.get(name)).equals(bytes),
        'unexpected release version, metadata or asset list');
    return { version, commit, keyId, hashes, digest: sha256(bytes) };
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function verifyAsset(manifest, file, expectedName = path.basename(file)) {
    requireValid(path.isAbsolute(file) && path.basename(file) === expectedName && manifest.hashes.has(expectedName),
        'unexpected download filename');
    const stat = await lstat(file);
    requireValid(stat.isFile() && stat.size > 0, 'expected a regular download');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    requireValid(hash.digest('hex') === manifest.hashes.get(expectedName), 'file digest mismatch for ' + expectedName);
}
