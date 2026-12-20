// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { ED_BYTES, ML_BYTES } from '../shared/dual-signature.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { load } from 'js-yaml';
import { compareVersions, feeds, requireValid, sha256, verifyAsset, verifyManifest } from './release-manifest.js';

async function readBounded(url, headers, limit, request) {
    const signal = AbortSignal.timeout(20000);
    for (let n = 0; n < 4; n++) {
        const response = await request(url, { headers, redirect: 'manual', signal });
        if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel();
            const location = response.headers.get('location');
            requireValid(location, 'missing redirect destination');
            const next = new URL(location, url);
            requireValid(next.protocol === 'https:' && !next.port && !next.username && !next.password &&
                ['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']
                    .includes(next.hostname), 'unexpected release host');
            url = next.href;
            headers = {}; // Never forward the initial request's token to storage.
            continue;
        }
        requireValid(response.status === 200 && response.body, 'release metadata unavailable (' + response.status + ')');
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
            size += chunk.length;
            requireValid(size <= limit, 'oversized metadata');
            chunks.push(chunk);
        }
        return Buffer.concat(chunks);
    }
    throw new Error('Too many release redirects');
}

async function releaseReader(feed, token, version, request) {
    requireValid(feed?.provider === 'github' && [feed.owner, feed.repo].every(s =>
        typeof s === 'string' && /^[\w-][\w.-]*$/.test(s)), 'invalid release repository');
    const repo = feed.owner + '/' + feed.repo;
    const tag = 'v' + version;
    if (!token) return (name, limit) => readBounded(
        'https://github.com/' + repo + '/releases/download/' + tag + '/' + name, {}, limit, request);
    const api = 'https://api.github.com/repos/' + repo + '/releases';
    const auth = { Authorization: 'Bearer ' + token };
    const release = JSON.parse(await readBounded(api + '/tags/' + tag, auth, 1024 * 1024, request));
    requireValid(release.tag_name === tag && !release.draft && !release.prerelease, 'unexpected GitHub release');
    return (name, limit) => {
        const matches = release.assets.filter(asset => asset.name === name);
        requireValid(matches.length === 1 && Number.isSafeInteger(matches[0].id), 'missing or duplicate release asset');
        return readBounded(api + '/assets/' + matches[0].id, { ...auth, Accept: 'application/octet-stream' }, limit, request);
    };
}

export function platformFiles(version, platform, arch) {
    if (platform === 'win32' && ['ia32', 'x64'].includes(arch))
        return ['latest.yml', ['Grid-Zero-Setup-' + version + '.exe']];
    requireValid(['darwin', 'linux'].includes(platform) && ['x64','arm64'].includes(arch), 'unsupported platform');
    const name = platform === 'darwin' ? 'latest-mac.yml' :
        arch === 'arm64' ? 'latest-linux-arm64.yml' : 'latest-linux.yml';
    return [name, feeds(version)[name]];
}

function remember(file, manifest) {
    const { version, digest } = manifest;
    let previous;
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (previous !== undefined) {
        const order = compareVersions(version, previous.version);
        requireValid(order > 0 || (order === 0 && previous.digest === digest),
            'rollback or changed release at an existing version');
        if (order === 0) return;
    }
    const tmp = file + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify({ version, digest }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
}

export function createReleaseVerifier({ currentVersion, userData, platform = process.platform,
    arch = process.arch, request = globalThis.fetch, keys }) {
    const record = path.join(userData, 'verified-release.json');
    return async (info, feed, token) => {
        const version = info?.version;
        requireValid(compareVersions(version, currentVersion) > 0, 'expected a newer release');
        const [channel, files] = platformFiles(version, platform, arch);
        const read = await releaseReader(feed, token, version, request);
        const [bytes, ed25519, mlDsa65, yaml] = await Promise.all([
            read('SHA256SUMS', 8192), read('SHA256SUMS.sig', ED_BYTES),
            read('SHA256SUMS.ml-dsa-65.sig', ML_BYTES), read(channel, 32768)
        ]);
        const manifest = verifyManifest(bytes, { ed25519, mlDsa65 }, version, keys);
        requireValid(sha256(yaml) === manifest.hashes.get(channel), 'unsigned update feed');
        const trusted = load(yaml.toString('utf8'));
        requireValid(trusted.version === version && trusted.path === files[0] &&
            isDeepStrictEqual(trusted.files.map(f => f.url), files) &&
            trusted.files.every(f => Number.isSafeInteger(f.size) && f.size > 0 && /^[A-Za-z0-9+/]{86}==$/.test(f.sha512)) &&
            trusted.sha512 === trusted.files[0].sha512, 'invalid platform feed');
        // GitHub's provider adds metadata (tag, release notes, assets). Only
        // the signed platform selection may drive the actual installer.
        requireValid(!info.packages && (!info.tag || info.tag === 'v' + version) &&
            info.path === trusted.path && info.sha512 === trusted.sha512 &&
            isDeepStrictEqual(info.files, trusted.files), 'updater selected a different package');
        remember(record, manifest);
        return {
            keyId: manifest.keyId, commit: manifest.commit, version,
            async verify(file) {
                await verifyAsset(manifest, file, files[0]);
                remember(record, manifest);
            }
        };
    };
}
