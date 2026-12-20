// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { readSigningKeys } from './signing-keys.mjs';
import { gridEditorPlugin } from './grid-editor-bundle.mjs';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { noticesPlugin } from './third-party-notices.mjs';
import { build as viteBuild } from 'vite';

import {
    CORE_IMAGE_API_VERSION,
    CORE_IMAGE_DATA_SCHEMA,
    CORE_IMAGE_FORMAT,
    CORE_IMAGE_FORMAT_VERSION,
    CORE_IMAGE_MODULE_IDS,
    defaultCoreImageShellRange
} from '../shared/core-image-contract.js';
import {
    computeCoreImageId,
    signCoreImageManifest
} from '../server/core-images.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

function argument(name, fallback = null) {
    const index = process.argv.indexOf(name);
    if (index < 0) return fallback;
    const value = process.argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
    return value;
}

function hasArgument(name) {
    return process.argv.includes(name);
}

function sha256(bytes) {
    return `sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function collectFiles(root) {
    const files = {};
    const encoded = {};
    const walk = (directory, prefix = '') => {
        const entries = fs.readdirSync(directory, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            const absolute = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                walk(absolute, relative);
            } else if (entry.isFile()) {
                const bytes = fs.readFileSync(absolute);
                files[relative] = { sha256: sha256(bytes), size: bytes.length };
                encoded[relative] = bytes.toString('base64');
            } else {
                throw new Error(`Core image output contains a non-file entry: ${relative}`);
            }
        }
    };
    walk(root);
    return { files, encoded };
}

function gitCommit() {
    try {
        return execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: repoRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
    } catch {
        return 'unknown';
    }
}

function safeFilenamePart(value) {
    return String(value || 'unknown').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80);
}

async function postJson(url, pathname, body) {
    const endpoint = new URL(pathname, url.endsWith('/') ? url : `${url}/`);
    const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    let payload = null;
    try { payload = await response.json(); } catch { /* status below */ }
    if (!response.ok) {
        throw new Error(payload?.error || `${endpoint.pathname} failed (${response.status})`);
    }
    return payload;
}

async function main() {
    const packageInfo = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const version = argument('--version', packageInfo.version);
    const commit = argument('--commit', gitCommit());
    const channel = argument('--channel', 'development');
    // A separately labelled branch image cannot inherit a release's test results.
    const verified = version === packageInfo.version ? packageInfo.verifiedCoreShells?.[version] : [];
    const requiresShell = argument('--requires-shell', defaultCoreImageShellRange(packageInfo.version, verified));
    const outputRoot = path.resolve(repoRoot, argument('--out-dir', 'dist-core-image/image'));
    const artifactRoot = path.dirname(outputRoot);
    const signingKeyPath = argument(
        '--signing-key',
        process.env.GRID_CORE_IMAGE_SIGNING_KEY_PATH || null
    );
    const keyId = argument('--key-id', process.env.GRID_CORE_IMAGE_SIGNING_KEY_ID || null);

    const mlPath = argument('--ml-dsa-65-key', process.env.GRID_CORE_IMAGE_ML_DSA_65_KEY_PATH || null);
    if ((signingKeyPath || mlPath || keyId) && !(signingKeyPath && mlPath && keyId)) {
        throw new Error('Core signing requires --signing-key, --ml-dsa-65-key and --key-id together');
    }

    await viteBuild({
        root: repoRoot,
        configFile: false,
        plugins: [gridEditorPlugin(), noticesPlugin()],
        // Images are mounted below an image-specific API URL. Worker assets
        // must stay relative to their importing chunk, never the shell root.
        base: './',
        publicDir: false,
        logLevel: 'info',
        build: {
            target: 'es2022',
            outDir: outputRoot,
            emptyOutDir: true,
            copyPublicDir: false,
            sourcemap: false,
            lib: {
                entry: path.join(repoRoot, 'src/core/coreImageDefinitions.js'),
                formats: ['es'],
                fileName: () => 'entry.js'
            },
            rollupOptions: {
                output: {
                    entryFileNames: 'entry.js',
                    chunkFileNames: 'chunks/[name]-[hash].js',
                    assetFileNames: 'assets/[name]-[hash][extname]'
                }
            }
        }
    });

    const { files, encoded } = collectFiles(outputRoot);
    const manifest = {
        format: CORE_IMAGE_FORMAT,
        formatVersion: CORE_IMAGE_FORMAT_VERSION,
        version,
        commit,
        channel,
        createdAt: new Date().toISOString(),
        requiresShell,
        coreApi: CORE_IMAGE_API_VERSION,
        dataSchema: CORE_IMAGE_DATA_SCHEMA,
        entry: 'entry.js',
        modules: [...CORE_IMAGE_MODULE_IDS],
        files
    };
    manifest.imageId = computeCoreImageId(manifest);

    if (signingKeyPath) {
        // Independent signers can use their own IDs. Never label another pair
        // with an ID already trusted by this shell.
        const trust = JSON.parse(fs.readFileSync(path.join(repoRoot, 'server/core-image-trusted-keys.json'), 'utf8'));
        const pins = Object.hasOwn(trust, keyId) ? trust[keyId] : undefined;
        const privateKey = readSigningKeys(path.resolve(signingKeyPath), path.resolve(mlPath), pins);
        manifest.signature = signCoreImageManifest(manifest, privateKey, keyId);
    }

    const artifact = {
        format: CORE_IMAGE_FORMAT,
        formatVersion: CORE_IMAGE_FORMAT_VERSION,
        manifest,
        files: encoded
    };
    fs.writeFileSync(
        path.join(outputRoot, 'manifest.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { mode: 0o600 }
    );
    fs.mkdirSync(artifactRoot, { recursive: true });
    const artifactPath = path.join(
        artifactRoot,
        `Grid-Core-${safeFilenamePart(version)}-${safeFilenamePart(commit.slice(0, 12))}.gridcore`
    );
    fs.writeFileSync(artifactPath, JSON.stringify(artifact), { mode: 0o600 });

    console.log(`Core image: ${manifest.imageId}`);
    console.log(`Version: ${version} (${commit})`);
    console.log(`Trust: ${manifest.signature ? `signed by ${manifest.signature.keyId}` : 'unsigned developer image'}`);
    console.log(`Artifact: ${artifactPath}`);

    const installUrl = argument('--install', null);
    if (installUrl) {
        const installed = await postJson(installUrl, '/api/core-images/install', { artifact });
        console.log(`Installed: ${installed.image.imageId}`);
        if (hasArgument('--activate')) {
            const activated = await postJson(installUrl, '/api/core-images/activate', {
                imageId: manifest.imageId
            });
            console.log(activated.reloadRequired
                ? 'Activated for the next reload.'
                : 'Image was already active.');
        }
    } else if (hasArgument('--activate')) {
        throw new Error('--activate requires --install <Grid server URL>');
    }
}

main().catch((error) => {
    console.error(`Core image build failed: ${error?.message || error}`);
    process.exitCode = 1;
});
