// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createCoreImageService } from '../server/core-images.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { defaultCoreImageShellRange } from '../shared/core-image-contract.js';

test('built SPZ worker resolves inside the pinned core image', { timeout: 120000 }, async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-core-build-'));
    try {
        const output = path.join(temporary, 'image');
        const env = { ...process.env, GRID_CORE_IMAGE_SIGNING_KEY_ID: 'fixture' };
        const pins = {};
        for (const [name, algorithm, variable] of [
            ['ed25519', 'ed25519', 'GRID_CORE_IMAGE_SIGNING_KEY_PATH'],
            ['mlDsa65', 'ml-dsa-65', 'GRID_CORE_IMAGE_ML_DSA_65_KEY_PATH']
        ]) {
            const pair = generateKeyPairSync(algorithm);
            pins[name] = pair.publicKey.export({ type: 'spki', format: 'pem' });
            env[variable] = path.join(temporary, algorithm + '.pem');
            await fs.writeFile(env[variable], pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
        }
        const build = promisify(execFile);
        const args = ['scripts/build-core-image.mjs', '--out-dir', output];
        await assert.rejects(build(process.execPath, args, {
            cwd: root, env: { ...env, GRID_CORE_IMAGE_ML_DSA_65_KEY_PATH: '' }
        }), /Core signing requires/);
        await build(process.execPath, args, { cwd: root, env, maxBuffer: 4 * 1024 * 1024 });
        const manifest = JSON.parse(await fs.readFile(path.join(output, 'manifest.json'), 'utf8'));
        const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
        assert.equal(manifest.requiresShell, defaultCoreImageShellRange(
            pkg.version, pkg.verifiedCoreShells?.[pkg.version]
        ));
        const fileName = (await fs.readdir(temporary)).find(name => name.endsWith('.gridcore'));
        const service = createCoreImageService({
            dataDir: path.join(temporary, 'data'), shellVersion: pkg.version,
            trustedKeys: { fixture: pins }, logger: null
        });
        const artifact = JSON.parse(await fs.readFile(path.join(temporary, fileName), 'utf8'));
        assert.equal(service.installArtifact(artifact).image.signed, true);
        assert.equal(service.verifyInstalled(manifest.imageId).imageId, manifest.imageId);
        const mount = `http://localhost:312/api/core-images/active/${manifest.imageId}/`;
        let workers = 0;
        for (const file of Object.keys(manifest.files).filter(file => file.endsWith('.js'))) {
            const source = await fs.readFile(path.join(output, file), 'utf8');
            for (const match of source.matchAll(/(["'])([^"'\r\n]*GaussianSpzWorker[^"'\r\n]*\.js)\1/g)) {
                const url = new URL(match[2], new URL(file, mount));
                assert.ok(url.href.startsWith(mount), `Worker escaped image: ${url}`);
                const relative = url.href.slice(mount.length);
                assert.ok(manifest.files[relative], `Worker missing from manifest: ${relative}`);
                assert.ok((await fs.stat(path.join(output, relative))).size > 0);
                workers++;
            }
        }
        assert.ok(workers > 0, 'No SPZ worker reference found in the built image');
    } finally {
        await fs.rm(temporary, { recursive: true, force: true });
    }
});
