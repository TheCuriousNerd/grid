// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Runs every test file in the repository: `npm run test:all`.
//
// Files are found on disk, so a new test cannot be forgotten here. Peer tests
// need the mesh running without LAN discovery; all others run with it off.
// Which files are peer tests is read from the npm scripts that already say so.
//
// Options are passed on to `node --test`, e.g. `npm run test:all -- --test-shard=1/3`.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function findTestFiles(base = root) {
    const folders = ['test'];
    for (const entry of readdirSync(path.join(base, 'public/modules'), { withFileTypes: true })) {
        if (entry.isDirectory()) folders.push(`public/modules/${entry.name}/test`);
    }
    return folders.flatMap((folder) => {
        let names;
        try {
            names = readdirSync(path.join(base, folder));
        } catch (error) {
            if (error.code === 'ENOENT') return []; // a module without tests
            throw error;
        }
        return names.filter((name) => name.endsWith('.test.mjs')).map((name) => `${folder}/${name}`);
    }).sort();
}

export function groupTestFiles(files, scripts) {
    const peer = new Set(Object.values(scripts)
        .filter((command) => command.includes('GRID_P2P_NO_UDP=true'))
        .flatMap((command) => command.split(/\s+/).filter((word) => word.endsWith('.test.mjs'))));
    return [
        { env: { GRID_DISABLE_P2P: 'true' }, files: files.filter((file) => !peer.has(file)) },
        { env: { GRID_P2P_NO_UDP: 'true' }, files: files.filter((file) => peer.has(file)) }
    ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    const { GRID_DISABLE_P2P, GRID_P2P_NO_UDP, ...env } = process.env;
    let failed = false;
    for (const group of groupTestFiles(findTestFiles(), scripts)) {
        const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...group.files], {
            cwd: root, stdio: 'inherit', env: { ...env, ...group.env }
        });
        if (result.error) throw result.error;
        failed ||= result.status !== 0;
    }
    process.exitCode = failed ? 1 : 0;
}
