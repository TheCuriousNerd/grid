// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, validate, digest, verifyScope } from '../scripts/licensing.mjs';

test('separate runtime, add-ons, teaching code, artwork and upstream files', () => {
    for (const [path, group] of Object.entries({
        'licensing/TERMS.md': 'policy', 'licensing/DISTRIBUTION.md': 'prose',
        'licensing/INTERFACES.md': 'prose', 'licensing/PERMISSIONS.md': 'policy',
        'packages/lazy-val/index.cjs': 'runtime', 'src/modules/core/ui/SpaceMap.js': 'runtime',
        'public/modules/ai-dev/index.js': 'runtime', 'public/modules/ai-dev/addon.json': 'runtime',
        'public/modules/ai-dev/server/CodexAppServerAdapter.js': 'runtime',
        'public/modules/ai-dev/server/workspace-default-hashes.json': 'runtime',
        'public/modules/ai-dev/mcp/index.mjs': 'runtime',
        'public/modules/ai-dev/workspace/module.js': 'templates',
        'public/modules/ai-dev/workspace/references/hello-grid.js': 'templates',
        'public/modules/ai-dev/test/agent.test.mjs': 'support',
        'public/modules/ai-dev/test/fixtures/workspace-v2/hello-grid.js': 'support',
        'public/modules/ai-dev/test/fixtures/workspace-v2/module.js': 'support',
        'public/modules/player-stats/index.js': 'playerStats',
        'public/modules/hello-grid.js': 'templates', 'public/modules/sandbox-hello.js': 'templates',
        'public/modules/sandbox-content-demo.js': 'templates',
        'public/modules/ai-dev/README.md': 'prose', 'public/modules/sandbox-workbench.js': 'templates',
        'logo.png': 'brand', 'output/visual-qa/icon-gallery.jpg': 'screenshots',
        'output/visual-qa/objects-icons.jpg': 'screenshots',
        'packages/spz/decoder.js': 'upstream', 'src/modules/core/ui/icons/icons.generated.js': 'upstream'
    })) assert.equal(classify(path), group);
    assert.throws(() => classify('unknown.bin'));
    assert.throws(() => classify('public/modules/unreviewed/hello-grid.js'));
    assert.throws(() => classify('public/logo.png'));
    assert.throws(() => classify('output/visual-qa/unreviewed.jpg'));
    assert.throws(() => classify('x', { a: { paths: ['x'] }, b: { paths: ['x'] } }));
});

test('a root license belongs to policy only when explicitly mapped', () => {
    const { groups } = JSON.parse(read('licensing/map.json'));
    assert.ok(groups.policy.paths.includes('LICENSE.md'));
    assert.equal(classify('LICENSE.md', groups), 'policy');
    assert.equal(classify('README.md', groups), 'prose');
    groups.prose.paths.push('LICENSE.md');
    assert.throws(() => classify('LICENSE.md', groups), /got 2/);
    groups.prose.paths.pop();
    groups.support.paths.push('LICENSE.md');
    assert.throws(() => classify('LICENSE.md', groups), /got 2/);
});

test('require exact author and coauthor certifications and one matching terms digest', () => {
    const author = 'Example <author@example.org>';
    const trailer = 'Signed-off-by: ' + author + '\nGrid-Terms: ' + digest;
    const pair = trailer + '\nCo-authored-by: Second <other@example.org>';
    validate(author, trailer, digest);
    validate(author, pair + '\nSigned-off-by: Second <other@example.org>', digest);
    for (const bad of ['', pair, trailer.replace('Example', 'Other'), trailer + '0',
        trailer + '\nGrid-Terms: ' + digest, 'text ' + trailer])
        assert.throws(() => validate(author, bad, digest));
});

test('DCO emails allow the letter s but reject whitespace and extra separators', () => {
    const author = 'Sam <123+sam@users.noreply.github.com>';
    const coauthor = 'Second <dev@sample.org>';
    const trailer = (who, peer) => [
        'Co-authored-by: ' + peer,
        'Signed-off-by: ' + who,
        'Signed-off-by: ' + peer,
        'Grid-Terms: ' + digest
    ].join('\n');
    validate(author, trailer(author, coauthor), digest);
    for (const email of [
        'a b@example.org', 'a@ex ample.org', 'a\tb@example.org', 'a@@example.org',
        'a@b@example.org', 'a\\b@example.org', 'a@example.org> <b@example.org'
    ]) {
        const invalid = 'Fixture <' + email + '>';
        assert.throws(() => validate(invalid, trailer(invalid, coauthor), digest), /DCO/);
        assert.throws(() => validate(author, trailer(author, invalid), digest), /DCO/);
    }
});

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

test('require consistent permission labels and explicit license and submission scope', () => {
    const map = JSON.parse(read('licensing/map.json'));
    verifyScope();
    assert.deepEqual(Object.keys(map), ['groups']);
    assert.throws(() => verifyScope({ ...map, status: 'active' }), /runtime map/);
    const changed = structuredClone(map);
    changed.groups.runtime.terms = 'GPL-3.0-only';
    assert.throws(() => verifyScope(changed), /runtime map/);
    for (const file of ['licensing/TERMS.md', 'licensing/PERMISSIONS.md', 'licensing/BRANDING.md']) {
        const change = (from, to) => path => path === file ? read(path).replace(from, to) : read(path);
        assert.throws(() => verifyScope(map, change('# Grid Zero', '# Other')), /unexpected title/);
        assert.throws(() => verifyScope(map, change('Reproducing this text alone grants no rights.', '')), /scope/);
    }
    assert.throws(() => verifyScope(map, path => read(path).replace('Submit code only to those branches.', '')),
        /contribution scope/);
    assert.throws(() => verifyScope(map, path => read(path).replace('Reference copies of license texts alone grant no rights.', '')),
        /scope/);
    const mismatch = (digest[0] === '0' ? '1' : '0') + digest.slice(1);
    const author = 'Example <author@example.org>';
    assert.throws(() => validate(author, 'Signed-off-by: ' + author + '\nGrid-Terms: ' + mismatch, digest), /Grid-Terms/);
});

// Check each condition in the permission that imposes it.
const [scope, modules, app, store, common] = read('licensing/PERMISSIONS.md')
    .split(/^## (?:[123]\. |Common limits$)/m)
    .map(section => section.replace(/\s+/g, ' '));

test('MIT covers the complete Player Stats folder and stops at its boundary', () => {
    const { groups } = JSON.parse(read('licensing/map.json'));
    assert.deepEqual(groups.playerStats, { terms: 'MIT', paths: ['public/modules/player-stats/**'] });
    for (const name of ['index.js', 'example.js', 'addon.json', 'dev.vite.config.mjs',
        'README.md', 'validation/RESULTS.md', 'test/access.test.mjs', 'test/editor.test.mjs',
        'test/panels.test.mjs', 'test/stats.test.mjs', 'test/transport.test.mjs']) {
        assert.equal(classify('public/modules/player-stats/' + name), 'playerStats', name);
    }
    assert.throws(() => classify('public/modules/player-stats-extra/index.js'));
    assert.equal(classify('public/modules/ai-dev/test/agent.test.mjs'), 'support');
    assert.equal(classify('public/modules/ai-dev/README.md'), 'prose');
    assert.equal(classify('server/server.js'), 'runtime');
    for (const path of ['licensing/TERMS.md', 'licensing/README.md', 'licensing/DISTRIBUTION.md',
        'README.md', 'public/modules/player-stats/README.md', 'CONTRIBUTING.md']) {
        const text = read(path);
        assert.match(text, /Player Stats/, path);
        assert.match(text, /texts\/MIT\.txt/, path);
    }
});

test('earlier Grid sources have a fixed, conditional scope independent of the contribution terms', () => {
    verifyScope();
    const guide = read('licensing/README.md');
    const history = guide.split('## Earlier versions in Git')[1].split('## Check file assignments')[0];
    const root = read('LICENSE.md');
    assert.match(root, /Effective 2026-12-19, this distribution adopts/);
    assert.match(root, /scope and effective date stated in that notice/);
    assert.match(history, /first distributes Grid Zero publicly under these terms/);
    assert.match(history, /someone acting with his\s+authorization/);
    assert.match(history, /Alexander Strupinski \(TheCuriousNerd\) licenses his original material/);
    assert.match(history, /permissions 1–3/);
    assert.match(history, /Their own grants control/);
    assert.match(history, /No general software license is granted for these records/);
    for (const label of ['code-ide/', 'web-browser.js', 'playwright.config.js', 'tests/e2e/',
        'pr319_hardening', 'public/logo.png', 'output/visual-qa/', 'network-panel-current.png',
        'grid_data/', 'pr239-workflow.log', 'Player Stats', 'AI Dev', 'six starters']) {
        assert.ok(history.includes(label), label);
    }
    assert.equal(classify('docs/HISTORICAL_SOURCES.md'), 'prose');
    for (const key of ['Zstandard-LICENSE.txt', 'Zstandard-and-xxHash-credits.txt']) {
        assert.equal(classify('public/decoders/basis/' + key), 'upstream');
    }
    for (const [, link] of history.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
        assert.ok(readFileSync(new URL('../licensing/' + link, import.meta.url)).length, link);
    }
    for (const [file, remove] of [
        ['licensing/README.md', 'first distributes Grid Zero publicly'],
        ['licensing/README.md', 'someone acting with his'],
        ['README.md', '#earlier-versions-in-git'],
        ['docs/HISTORICAL_SOURCES.md', 'It grants no rights by itself.'],
        ['docs/HISTORICAL_SOURCES.md', '9d940cde'],
        ['docs/HISTORICAL_SOURCES.md', 'PR 274']
    ]) {
        const changed = path => path === file ? read(path).replace(remove, '') : read(path);
        assert.throws(() => verifyScope(undefined, changed), /historical/);
    }
});

test('the templates group contains exactly six MIT starter files', () => {
    const { groups } = JSON.parse(read('licensing/map.json'));
    const starters = ['public/modules/ai-dev/workspace/module.js',
        'public/modules/ai-dev/workspace/references/hello-grid.js'];
    assert.deepEqual([...groups.templates.paths].sort(), [
        'public/modules/hello-grid.js', 'public/modules/sandbox-hello.js',
        'public/modules/sandbox-content-demo.js', 'public/modules/sandbox-workbench.js',
        ...starters
    ].sort());
    for (const path of starters) {
        assert.equal(classify(path), 'templates');
        assert.ok(read(path).includes('export const manifest'));
        for (const file of ['licensing/TERMS.md', 'CONTRIBUTING.md']) {
            assert.ok(read(file).includes(path), file + ' must identify ' + path);
        }
    }
    for (const other of ['workspace/helper.js', 'workspace/references/module.js',
        'server/workspaceDefaults.js', 'server/hello-grid.js']) {
        assert.equal(classify('public/modules/ai-dev/' + other), 'runtime');
    }
    assert.equal(classify('public/modules/ai-dev/workspace/README.md'), 'prose');
});

test('MIT examples are separate from AI Dev and its tests', () => {
    const { groups } = JSON.parse(read('licensing/map.json'));
    assert.equal(groups.templates.terms, 'MIT');
    assert.equal(groups.support.terms, 'GPL-3.0-only');
    assert.equal(groups.runtime.terms, 'GPL-3.0-only plus permissions 1–3');
    assert.match(read('public/modules/hello-grid.js'), /['"]ext\.hello-grid['"]/);
    assert.match(scope, /Covered Runtime includes the original implementation of the optional AI Dev add-on/);
    for (const file of ['licensing/TERMS.md', 'CONTRIBUTING.md']) {
        const text = read(file);
        assert.match(text, /AI Dev/);
        assert.match(text, /public\/modules\/hello-grid\.js/);
        assert.match(text, /MIT/);
    }
});

test('GPL coverage and permission availability are independent', () => {
    assert.match(scope, /covered modifications of it, whether or not any additional permission applies/);
    assert.match(scope, /relevant rights holders have granted it/);
    assert.match(scope, /Permission to combine the parts cannot itself supply that authorization/);
    assert.match(common, /remove additional permissions as provided in GPL section 7/);
    assert.match(common, /Removal does not expand any remaining grant/);
});

test('independent replacements and interface reuse preserve covered source', () => {
    assert.match(modules, /including core modules, individually or together/);
    assert.match(modules, /documented or undocumented interfaces/);
    assert.match(modules, /Independent Module alone or convey the resulting combination/);
    assert.match(modules, /section 5\(c\), including as applied by section 6/);
    assert.match(modules, /excludes the independent implementation and materials used solely to build the independent parts/);
    assert.match(modules, /required module or a module linked into a single binary/);
    assert.match(modules, /associated interface definitions.*generate, install, run and modify/);
    assert.match(modules, /file or build script serves both parts/);
    assert.match(modules, /compatible client or development kit without the Covered Runtime/);
    assert.match(modules, /excludes implementation bodies.*executable logic.*generated bindings/);
});

test('standalone combinations require both permissions even when one is removed', () => {
    assert.match(scope, /“Standalone Application” means an integrated product/);
    assert.match(scope, /Coordinated installation steps, including a required download/);
    assert.match(scope, /general-purpose runtime distribution or fork.*selection of separately obtained modules/);
    // These first three limits must still be present when permission 2 is removed.
    assert.match(modules, /Permission 1 alone does not authorize conveying the combination as a Standalone Application/);
    assert.match(modules, /both permissions 1 and 2 must be available.*text credit in permission 2/);
    assert.match(modules, /Removing permission 2 does not enlarge permission 1/);
    assert.match(modules, /on its own does not trigger permission 2/);
    assert.match(app, /must qualify as an Independent Module and permission 1 must apply/);
    assert.match(app, /Permission 2 alone does not authorize that combination/);
});

test('a separately conveyed Grid-dependent module has its own conditional credit under 1', () => {
    assert.match(scope, /It may depend entirely on the Covered Runtime/);
    const credit = modules.split('### Credit for separately distributed modules ')[1]?.split('### Covered source')[0];
    assert.match(credit, /rely on any part of permission 1 to convey an Independent Module separately/);
    assert.match(credit, /depends entirely on the Covered Runtime.*must include a readable text credit identifying the Grid Zero runtime/);
    assert.match(credit, /free or paid.*already has the runtime or obtains it elsewhere/);
    assert.match(credit, /cannot perform its intended function.*modified version.*optional Grid compatibility is insufficient/);
    assert.match(credit, /without a user interface.*README or legal notices delivered with the module/);
    assert.match(credit, /badge or store listing alone does not satisfy this condition/);
    assert.match(credit, /no duty for private use or for conveyance already authorized without permission 1/);
    assert.match(credit, /does not require disclosure of the independent module's source/);
    assert.match(modules, /module credit below applies independently of permission 2/);
    for (const file of ['licensing/TERMS.md', 'CONTRIBUTING.md']) {
        assert.match(read(file).replace(/\s+/g, ' '), /module separately must include a text credit.*depends entirely on the Covered Runtime/);
    }
});

test('standalone credit is conditional and fixed-engine applications remain possible', () => {
    assert.match(app, /condition of relying on permission 2.*fully permitted by the GPL alone/);
    assert.match(app, /readable text credit.*no user interface.*legal notices delivered/);
    assert.match(app, /translations are welcome/);
    assert.match(app, /visual badge alone does not replace the text credit/);
    assert.match(app, /complete matching Corresponding Source/);
    assert.match(app, /no independent requirement to make the whole application rebuildable/);
    assert.match(app, /need not offer modding.*interoperability with Grid Zero.*runtime replacement interface/);
    assert.match(app, /limits concerning network access/);
    assert.doesNotMatch(app, /connect compatible substitutes|must support modding/i);
});

test('permission 3 permits store-only relief without restoring removed rights or optional controls', () => {
    assert.match(store, /distributor or store operator.*only for its own acts/);
    assert.match(store, /imposed independently.*cannot disable or decline it/);
    assert.match(store, /through an affiliate or by acting in another role/);
    assert.match(store, /does not authorize broader sublicensing/);
    assert.match(store, /Nothing here waives GPL section 2 or section 3/);
    assert.match(store, /supplies neither permission 1 nor permission 2 and does not waive either the module credit or the standalone credit/);
    assert.match(store, /Permission 3 may be used on its own/);
    assert.match(store, /whether GPL section 6 requires Installation Information for the transaction/);
    assert.match(store, /excuses only the provision of private signing credentials or equivalent authorization/);
    assert.match(store, /Provide all other required Installation Information.*workable alternative/);
});

test('store distribution preserves GPL source access without adding a public archive mandate', () => {
    assert.match(store, /For each build conveyed in reliance on permission 3/);
    assert.match(store, /complete matching Corresponding Source.*including covered modifications.*GPL section 6/);
    assert.match(store, /rights to use, modify and redistribute that source/);
    assert.match(store, /encourage public hosting/);
    assert.match(store, /imposes no additional public hosting requirement/);
    assert.match(store, /requires public access, that requirement still applies/);
    assert.doesNotMatch(store, /public network location|without requiring a store account|only to (paying )?customers/i);
    assert.match(read('licensing/README.md'), /Family sharing.*§6\(d\)/);
});

test('adoption requires one exact notice and matching package metadata', () => {
    assert.throws(() => verifyScope(undefined, read, []), /root licence/);
    assert.throws(() => verifyScope(undefined, path => path === 'LICENSE.md'
        ? read(path).replace('scope and effective date', 'scope') : read(path)), /root licence/);
    for (const name of ['LICENSE', 'LICENCE.md', 'COPYING.txt'])
        assert.throws(() => verifyScope(undefined, read, [name]), /root licence/);
    for (const file of ['package.json', 'packages/lazy-val/package.json', 'package-lock.json']) {
        const data = JSON.parse(read(file));
        (data.packages?.[''] ?? data).license = 'GPL-3.0-only';
        assert.throws(() => verifyScope(undefined, path => path === file ? JSON.stringify(data) : read(path)),
            /package licensing/);
    }
    const lock = JSON.parse(read('package-lock.json'));
    lock.packages['node_modules/lazy-val'].license = 'UNLICENSED';
    assert.throws(() => verifyScope(undefined, path => path === 'package-lock.json'
        ? JSON.stringify(lock) : read(path)), /package licensing/);
    const checksums = JSON.parse(read('licensing/checksums.json'));
    assert.deepEqual(Object.keys(checksums).sort(), ['inventory', 'terms']);
    assert.equal(digest, checksums.terms);
});

test('root notice requires a valid date, explicit policy mapping and exact approved text', async () => {
    const { checkRoot, rootNotice } = await import('../scripts/licensing.mjs');
    const map = JSON.parse(read('licensing/map.json'));
    const date = '2032-02-29';
    const text = rootNotice(date);
    const names = ['LICENSE.md'];
    assert.match(rootNotice(null), /DATE PENDING APPROVAL/);
    assert.throws(() => rootNotice('2031-02-29'), /Invalid effective/);
    assert.throws(() => rootNotice('2032-01-01\nextra'), /Invalid effective/);
    for (const [, link] of text.matchAll(/\]\(([^)#]+)/g)) assert.ok(read(link).length);
    map.groups.policy.paths = map.groups.policy.paths.filter(name => name !== 'LICENSE.md');
    assert.throws(() => checkRoot(map, () => text, names, date));
    map.groups.policy.paths.push('LICENSE.md');
    checkRoot(map, () => text, names, date);
    assert.throws(() => checkRoot(map, () => text, names, null));
    assert.throws(() => checkRoot(map, () => text, [...names, 'COPYING'], date));
    assert.throws(() => checkRoot(map, () => text.replace('expressly adopts', 'excludes'), names, date));
});
