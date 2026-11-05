import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('built SPZ worker resolves inside the pinned core image', { timeout: 120000 }, async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-core-build-'));
    try {
        const output = path.join(temporary, 'image');
        await promisify(execFile)(process.execPath, [
            'scripts/build-core-image.mjs', '--out-dir', output
        ], { cwd: root, maxBuffer: 4 * 1024 * 1024 });
        const manifest = JSON.parse(await fs.readFile(path.join(output, 'manifest.json'), 'utf8'));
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
