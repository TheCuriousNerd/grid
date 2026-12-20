// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(resolve(root, path), 'utf8').replaceAll('\r\n', '\n');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const map = JSON.parse(read('licensing/map.json'));
const sha = data => createHash('sha256').update(data).digest('hex');
const terms = [
    'CONTRIBUTING.md', 'licensing/map.json', 'licensing/TERMS.md',
    'licensing/PERMISSIONS.md', 'licensing/BRANDING.md',
    ...['GPL-3.0-only', 'MIT', 'CC-BY-4.0', 'DCO-1.1'].map(id => 'licensing/texts/' + id + '.txt')
];
// Only a reviewed change to this source and the policy map can select a date.
// No CLI argument, environment variable or release tag can adopt the terms.
export const effectiveDate = '2026-12-19';

export function rootNotice(date) {
    if (date !== null && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date))
        throw Error('Invalid effective date');
    return `# Grid Zero license

Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

Effective ${date ?? '[DATE PENDING APPROVAL]'}, this distribution adopts the [Grid Zero terms](licensing/TERMS.md)
and [file map](licensing/map.json). The covered runtime uses the
[GNU GPL version 3 only](licensing/texts/GPL-3.0-only.txt) with the
[additional permissions](licensing/PERMISSIONS.md) granted for each part.

Alexander Strupinski (TheCuriousNerd) expressly adopts the
[historical notice](licensing/README.md#earlier-versions-in-git) for his
original work in the [identified source history](docs/HISTORICAL_SOURCES.md)
subject to the scope and effective date stated in that notice.

Other contributors’ grants and third-party terms remain separate.

See the [licensing guide](licensing/README.md) for Player Stats, starter files,
documentation and artwork, the [third-party notices](THIRD-PARTY-NOTICES.md)
for dependencies and the [brand policy](licensing/BRANDING.md) for the name
and logo. See [Contributing](CONTRIBUTING.md) for new submissions.
`;
}

export function checkRoot(record, load, names, date) {
    const roots = names.filter(name => /^(?:licen[cs]e|copying)(?:[.-]|$)/i.test(name));
    const mapped = record.groups?.policy?.paths.includes('LICENSE.md');
    if (date === null) {
        if (roots.length || mapped) throw Error('Unexpected root licence in reference mode');
        return;
    }
    if (!mapped || roots.length !== 1 || roots[0] !== 'LICENSE.md' ||
        load('LICENSE.md') !== rootNotice(date)) throw Error('Unexpected root licence or change to approved notice');
}

if (effectiveDate !== null) terms.push('LICENSE.md');
export const digest = sha(JSON.stringify(terms.map(path => [path, read(path)])));

export function classify(path, groups = map.groups) {
    // An explicit root license in the policy group takes precedence over the
    // generic prose glob. Other ambiguous assignments must still fail.
    const rootPolicy = path === 'LICENSE.md' && groups.policy?.paths.includes(path);
    const matches = pattern => posix.matchesGlob(path, pattern);
    const hits = Object.keys(groups).filter(key =>
        groups[key].paths.some(pattern => matches(pattern) &&
            !(rootPolicy && key === 'prose' && pattern === '*.md')) && !groups[key].except?.some(matches));
    if (hits.length !== 1) throw Error('Expected one licensing group for ' + path + ', got ' + hits.length);
    return hits[0];
}

export function validate(author, trailers, expected) {
    const values = key => trailers.split('\n')
        .filter(line => line.toLowerCase().startsWith(key + ':'))
        .map(line => line.slice(key.length + 1).trim());
    const signed = values('signed-off-by');
    for (const identity of [author, ...values('co-authored-by')]) {
        if (!/^[^<>\r\n]+ <[^<>\s@\\]+@[^<>\s@\\]+>$/.test(identity) || !signed.includes(identity))
            throw Error('Missing matching DCO sign-off');
    }
    const digests = values('grid-terms');
    if (digests.length !== 1 || digests[0] !== expected) throw Error('Missing or incorrect Grid-Terms digest');
}

function checkRange(base, head) {
    if (![base, head].every(value => /^[0-9a-f]{40}$/.test(value))) throw Error('Use full commit IDs');
    if (git('rev-parse', 'HEAD').trim() !== base || git('status', '--porcelain').trim())
        throw Error('Run from a clean checkout of the trusted base');
    const commits = git('rev-list', base + '..' + head).trim().split('\n').filter(Boolean);
    if (!commits.length) throw Error('No new commits');
    for (const id of commits) {
        const [author, trailers] = git('show', '-s', '--format=%an <%ae>%x00%(trailers:only)', id).split('\0');
        try { validate(author, trailers, digest); }
        catch (error) { throw Error(id + ' ' + error.message); }
    }
    console.log('Checked commit trailers for', commits.length, 'commits. Verify authority separately.');
}

// Validate scope independently of the checksums, including on snapshot refresh.
export function verifyScope(record = map, load = read, names = readdirSync(root)) {
    checkRoot(record, load, names, effectiveDate);
    const pkg = JSON.parse(load('package.json'));
    const adapter = JSON.parse(load('packages/lazy-val/package.json'));
    const lock = JSON.parse(load('package-lock.json')).packages;
    if (pkg.private !== true || adapter.private !== true ||
        [pkg, lock['']].some(entry => entry.license !== 'SEE LICENSE IN LICENSE.md' || 'licenses' in entry) ||
        [adapter, lock['node_modules/lazy-val']].some(entry =>
            entry.license !== 'SEE LICENSE IN ../../LICENSE.md' || 'licenses' in entry))
        throw Error('Unexpected package licensing');
    if (Object.keys(record).length !== 1 ||
        record.groups?.runtime?.terms !== 'GPL-3.0-only plus permissions 1–3')
        throw Error('Unexpected runtime map or permissions');
    const scope = '> These terms apply only to distributions that adopt them in a root `LICENSE.md`.\n' +
        '> Reproducing this text alone grants no rights.';
    const submissions = '> The contribution terms and sign-off instructions apply only to branches that\n' +
        '> adopt these terms in a root `LICENSE.md`. Submit code only to those branches.';
    const references = {
        'licensing/TERMS.md': 'Grid Zero license',
        'licensing/PERMISSIONS.md': 'Grid Zero runtime additional permissions',
        'licensing/BRANDING.md': 'Grid Zero name and logo'
    };
    for (const [file, title] of Object.entries(references)) {
        const heading = '# ' + title;
        if (!load(file).startsWith(heading + '\n\n' + scope + '\n\n'))
            throw Error('Missing scope or unexpected title in ' + file);
    }
    if (!load('CONTRIBUTING.md').startsWith('# Contributing to Grid Zero\n\n' + submissions + '\n\n'))
        throw Error('Missing contribution scope');
    verifyHistoricalScope(load);
    if (!load('README.md').includes('](licensing/README.md)') ||
        !load('licensing/README.md').includes('Reference copies of license texts alone grant no rights.'))
        throw Error('Missing license reference or scope');
}

// This founder-specific scope is separate from the contribution terms.
// Ref names can move. Never expand coverage by regenerating the file inventory.
function verifyHistoricalScope(load) {
    const scope = `## Earlier versions in Git

The grant below begins when Alexander Strupinski or someone acting with his
authorization first distributes Grid Zero publicly under these terms.

`;
    const guide = load('licensing/README.md');
    if (!guide.includes(scope) || !guide.includes('](../docs/HISTORICAL_SOURCES.md)') ||
        !load('README.md').includes('](licensing/README.md#earlier-versions-in-git)'))
        throw Error('Missing historical notice scope or link');
    const index = load('docs/HISTORICAL_SOURCES.md');
    const rows = [...index.matchAll(/^\| (?:PR )?(main|[0-9]+) \| `([0-9a-f]{40})` \|$/gm)];
    const boundary = sha(rows.map(([, name, id]) => name + ' ' + id + '\n').join(''));
    if (!index.includes('It grants no rights by itself.') || rows.length !== 33 ||
        index.split('\n').filter(line => line.startsWith('|')).length !== rows.length + 2 ||
        boundary !== '5bdc30c64b71f8bfc7fc081d18f2eb95d0e0904e92bad2badfb04171b636c962')
        throw Error('Review the historical source boundary');
}

function main([mode = 'check', ...args]) {
    verifyScope();
    if (mode === 'preview') {
        if (args.length) throw Error('Preview accepts no arguments');
        return process.stdout.write(rootNotice(effectiveDate));
    }
    if (mode === 'digest') return console.log(digest);
    if (mode === 'dco') return checkRange(...args);
    if (!['check', 'list', 'snapshot'].includes(mode)) throw Error('Unknown licensing command');
    const paths = git('ls-files', '-z').split('\0').filter(Boolean).sort();
    if (paths.includes('LICENSE.md') !== (effectiveDate !== null))
        throw Error('Tracked license does not match adoption state');
    const entries = paths.map(path => [path, classify(path)]);
    if (mode === 'list') return entries.forEach(([path, key]) => console.log(key, path));
    const checksums = { terms: digest, inventory: sha(JSON.stringify(entries)) };
    if (mode === 'snapshot') return console.log(JSON.stringify(checksums, null, 2));
    const pinned = JSON.parse(read('licensing/checksums.json'));
    if (Object.keys(pinned).length !== 2 ||
        checksums.terms !== pinned.terms || checksums.inventory !== pinned.inventory)
        throw Error('Review changed terms or paths before updating licensing/checksums.json');
    console.log('Mapped', paths.length, 'tracked paths.');
    for (const key of Object.keys(map.groups)) console.log(key, entries.filter(([, group]) => key === group).length);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
