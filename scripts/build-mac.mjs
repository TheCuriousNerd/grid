// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { electronBuilderMacOutputDirectory, verifyUniversalArchitectures } from './mac-build-paths.mjs';

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
const localOnly = process.argv.includes('--local');
const publish = process.argv.includes('--publish');

function credentialState(names) {
    const set = names.filter((name) => typeof process.env[name] === 'string'
        && process.env[name].length > 0);
    return { names, set, complete: set.length === names.length };
}

function notarizationCredentials() {
    const options = [
        credentialState(['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']),
        credentialState(['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']),
        credentialState(['APPLE_KEYCHAIN_PROFILE'])
    ];
    return options.find((option) => option.complete) || null;
}

function run(command, args) {
    const result = spawnSync(command, args, {
        cwd: repoDir,
        env: process.env,
        stdio: 'inherit'
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status || 1);
}

if (!localOnly && !notarizationCredentials()) {
    console.error([
        'Refusing to create an unnotarized macOS release build.',
        'Provide one complete electron-builder credential set:',
        '  APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER',
        '  APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID',
        '  APPLE_KEYCHAIN_PROFILE (created with xcrun notarytool store-credentials)',
        'For a signed local test artifact that is not distributable, use npm run build:mac:local.'
    ].join('\n'));
    process.exit(1);
}

run(path.join(repoDir, 'node_modules', '.bin', 'vite'), ['build']);
const builderArgs = ['--mac', '--universal'];
if (localOnly) builderArgs.push('-c.mac.notarize=false');
if (publish) builderArgs.push('--publish', 'always');
run(path.join(repoDir, 'node_modules', '.bin', 'electron-builder'), builderArgs);

const appPath = path.join(
    repoDir,
    packageJson.build?.directories?.output || 'dist-electron',
    electronBuilderMacOutputDirectory('universal'),
    `${packageJson.build?.productName || packageJson.productName || packageJson.name}.app`
);
if (!fs.existsSync(appPath)) {
    console.error(`Packaged app was not found at ${appPath}`);
    process.exit(1);
}

// Both the launcher and Electron must run on each supported CPU.
const executable = packageJson.build.productName;
for (const binary of [
    path.join(appPath, 'Contents', 'MacOS', executable),
    path.join(appPath, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework')
]) {
    verifyUniversalArchitectures(execFileSync('lipo', ['-archs', binary], { encoding: 'utf8' }), binary);
}
run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]);
if (!localOnly) {
    run('spctl', ['-a', '-vv', '-t', 'exec', appPath]);
    run('xcrun', ['stapler', 'validate', appPath]);
}

console.log(localOnly
    ? `Signed local macOS test build verified: ${appPath}`
    : `Signed and notarized macOS build verified: ${appPath}`);
