// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

function privateDirectory(directory) {
    try { fs.mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('AI Dev runtime must be a regular private directory');
    }
}

export function localNodeLauncher(execPath, { platform = process.platform, electron = !!process.versions.electron } = {}) {
    if (platform === 'win32') {
        return '@echo off\r\nsetlocal DisableDelayedExpansion\r\n' +
            (electron ? 'set ELECTRON_RUN_AS_NODE=1\r\n' : '') +
            `"${execPath.replaceAll('%', '%%')}" %*\r\n`;
    }
    return '#!/bin/sh\n' + (electron ? 'export ELECTRON_RUN_AS_NODE=1\n' : '') +
        `exec ${shellQuote(execPath)} "$@"\n`;
}

export function ensureLocalNodeRuntime(stateRoot, {
    execPath = process.execPath,
    platform = process.platform,
    electron = !!process.versions.electron,
    sharedObjects = process.report?.getReport?.().sharedObjects || []
} = {}) {
    const executable = fs.realpathSync(execPath);
    const root = path.join(fs.realpathSync(stateRoot), 'runtime');
    privateDirectory(root);
    const identity = crypto.createHash('sha256').update(JSON.stringify([execPath, executable, electron])).digest('hex').slice(0, 20);
    const installation = path.join(root, identity);
    privateDirectory(installation);
    const bin = path.join(installation, 'bin');
    privateDirectory(bin);
    const node = path.join(bin, platform === 'win32' ? 'node.cmd' : 'node');
    const source = localNodeLauncher(execPath, { platform, electron });
    let current = null;
    try {
        const stat = fs.lstatSync(node);
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('AI Dev Node launcher must be a regular file');
        current = fs.readFileSync(node, 'utf8');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (current !== source) {
        const temporary = `${node}.${crypto.randomUUID()}.tmp`;
        try {
            fs.writeFileSync(temporary, source, { mode: 0o500, flag: 'wx' });
            fs.renameSync(temporary, node);
        } finally { fs.rmSync(temporary, { force: true }); }
    }
    // Read only the hosting runtime and its already-loaded libraries. This
    // makes Node usable without giving commands access to the user's home,
    // tool installation prefixes, credentials, or another profile's files.
    const readPaths = new Set([bin, execPath, executable]);
    // Standalone Node loads the platform OpenSSL configuration during startup.
    // A denied lookup is fatal even before the script runs.
    const configs = platform === 'darwin'
        ? ['/System/Library/OpenSSL/openssl.cnf', '/etc/ssl/openssl.cnf']
        : platform === 'win32'
            ? [path.join(process.env.CommonProgramFiles || 'C:\\Program Files\\Common Files', 'SSL', 'openssl.cnf')]
            : ['/etc/ssl/openssl.cnf', '/etc/pki/tls/openssl.cnf', '/usr/local/ssl/openssl.cnf'];
    for (const file of configs) {
        readPaths.add(file);
        try { readPaths.add(fs.realpathSync(file)); } catch { /* Allow an ordinary missing-config result. */ }
    }
    if (electron && platform === 'darwin') {
        const contents = path.dirname(path.dirname(executable));
        if (path.basename(contents) !== 'Contents') throw new Error('Unexpected Electron runtime layout');
        readPaths.add(contents);
    }
    for (const file of sharedObjects) {
        if (!path.isAbsolute(file)) continue;
        try {
            if (fs.statSync(file).isFile()) {
                readPaths.add(file);
                readPaths.add(fs.realpathSync(file));
            }
        } catch { /* OS shared-cache entries need no extra file grant. */ }
    }
    return { bin, node, readPaths: [...readPaths] };
}
