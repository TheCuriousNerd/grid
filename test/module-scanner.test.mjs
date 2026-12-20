// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
    inspectModuleTokens,
    scanModuleSource,
    summarizeScanFindings
} from '../src/core/ModuleScanner.js';

function rules(findings) {
    return findings.map((finding) => finding.rule);
}

function byRule(findings, rule) {
    return findings.find((finding) => finding.rule === rule);
}

test('flags dynamic code execution and reports where it is', () => {
    const findings = scanModuleSource([
        "export default {",
        "    onLoad() {",
        "        eval('1 + 1');",
        "        const f = new Function('return 2');",
        "        f();",
        "        eval('again');",
        "    }",
        "};"
    ].join('\n'));
    const finding = byRule(findings, 'dynamic-code');
    assert.ok(finding, 'eval/new Function must be flagged');
    assert.equal(finding.severity, 'high');
    assert.equal(finding.count, 3);
    assert.deepEqual(finding.lines, [3, 4, 6]);
    assert.match(finding.message, /eval/);
    assert.match(finding.message, /new Function/);
});

test('comments, strings, and member calls do not trip execution rules', () => {
    const findings = scanModuleSource([
        "// eval(new Function('x')) — a comment, not code",
        "/* fetch('https://ignored.example') */",
        "const label = 'call eval never';",
        "const result = math.eval('2 + 2');",
        "const type = x instanceof Function;",
        "export default {};"
    ].join('\n'));
    assert.equal(byRule(findings, 'dynamic-code'), undefined);
    assert.equal(byRule(findings, 'network'), undefined);
    assert.equal(byRule(findings, 'external-endpoints'), undefined);
});

test('flags runtime code loading: dynamic import and absolute-URL imports', () => {
    const dynamic = scanModuleSource(
        "export default { async onLoad() { await import('./extra.js'); } };");
    assert.equal(byRule(dynamic, 'dynamic-import')?.severity, 'high');

    const remote = scanModuleSource(
        "import helper from 'https://cdn.example.com/helper.js';\nexport default {};");
    const finding = byRule(remote, 'dynamic-import');
    assert.ok(finding, 'a static import of an absolute URL executes remote code');
    assert.match(finding.message, /cdn\.example\.com/);

    const local = scanModuleSource(
        "import helper from './helper.js';\nexport default {};");
    assert.equal(byRule(local, 'dynamic-import'), undefined,
        'relative imports are a compatibility problem, not a risk finding');

    const meta = scanModuleSource(
        'export default { onLoad() { return import.meta.url; } };');
    assert.equal(byRule(meta, 'dynamic-import'), undefined);
});

test('scans executable template interpolations, not just plain statements', () => {
    const findings = scanModuleSource([
        'export default { onLoad() {',
        '    const html = `',
        '        <p>plain template text with eval and fetch in it</p>',
        "        ${eval(payload)}",
        "        ${navigator.clipboard.readText()}",
        '    `;',
        '    return html;',
        '} };'
    ].join('\n'));
    const dynamic = byRule(findings, 'dynamic-code');
    assert.ok(dynamic, 'an eval hidden in a ${…} interpolation is still executable');
    assert.deepEqual(dynamic.lines, [4]);
    assert.equal(byRule(findings, 'clipboard-read')?.severity, 'high');
    assert.equal(dynamic.count, 1,
        'literal template text mentioning eval is data, not code');
});

test('scans nested interpolations and keeps their expression contexts separate', () => {
    const nested = scanModuleSource(
        'export default { render() { return `a${`b${localStorage.getItem(k)}c`}d`; } };');
    assert.equal(byRule(nested, 'profile-storage')?.severity, 'caution');

    // `document` belongs to the outer expression; the interpolation's own
    // `createElement` must not borrow it as a base.
    const split = scanModuleSource(
        'export default { render() { return `${document}${createElement}`; } };');
    assert.equal(byRule(split, 'script-injection'), undefined);
});

test('flags remote re-exports the same way as remote imports', () => {
    for (const statement of [
        "export * from 'https://cdn.example.com/all.js';",
        "export { helper } from 'https://cdn.example.com/one.js';",
        "export * as ns from '//cdn.example.com/proto.js';"
    ]) {
        const findings = scanModuleSource(`${statement}\nexport default {};`);
        const finding = byRule(findings, 'dynamic-import');
        assert.ok(finding, `re-export should execute remote code: ${statement}`);
        assert.equal(finding.severity, 'high');
        assert.match(finding.message, /cdn\.example\.com/);
    }

    const local = scanModuleSource(
        "export { helper } from './helper.js';\nexport default {};");
    assert.equal(byRule(local, 'dynamic-import'), undefined);

    const plain = scanModuleSource(
        "const config = { export: 'value' };\nexport default config;");
    assert.equal(byRule(plain, 'dynamic-import'), undefined);
});

test('script injection is limited to DOM factories, not any createElement', () => {
    const dom = scanModuleSource([
        'export default { onLoad() {',
        "    document.createElement('script');",
        "    frame.contentDocument.createElement('iframe');",
        "    ownerDocument.createElement('webview');",
        '} };'
    ].join('\n'));
    assert.equal(byRule(dom, 'script-injection')?.count, 3);

    const notDom = scanModuleSource([
        'export default { onLoad() {',
        "    React.createElement('script', props);",
        "    widgetFactory.createElement('iframe');",
        '} };'
    ].join('\n'));
    assert.equal(byRule(notDom, 'script-injection'), undefined,
        'a non-DOM factory must not earn a high-risk badge');
});

test('flags network APIs and pairs them with the endpoints they mention', () => {
    const findings = scanModuleSource([
        "const ws = new WebSocket('wss://relay.example.net/socket');",
        "export default { async onLoad() {",
        "    await fetch('https://api.example.com/v1/collect');",
        "} };"
    ].join('\n'));
    const network = byRule(findings, 'network');
    assert.equal(network?.severity, 'caution');
    assert.match(network.message, /fetch/);
    assert.match(network.message, /WebSocket/);
    const endpoints = byRule(findings, 'external-endpoints');
    assert.equal(endpoints?.severity, 'caution');
    assert.match(endpoints.message, /api\.example\.com/);
    assert.match(endpoints.message, /relay\.example\.net/);
});

test('bare endpoint strings without network APIs downgrade to info', () => {
    const findings = scanModuleSource(
        "const docs = 'https://github.com/TheCuriousNerd/grid';\nexport default {};");
    const endpoints = byRule(findings, 'external-endpoints');
    assert.equal(endpoints?.severity, 'info',
        'a docs link with no way to call it is context, not a warning');
});

test('flags direct browser storage but not the scoped module facade', () => {
    const findings = scanModuleSource([
        "export default { onLoad(grid) {",
        "    localStorage.setItem('x', '1');",
        "    window.sessionStorage.clear();",
        "    const jar = document.cookie;",
        "    grid.storage.set('mine', 1);",
        "} };"
    ].join('\n'));
    const storage = byRule(findings, 'profile-storage');
    assert.equal(storage?.severity, 'caution');
    assert.equal(storage.count, 3);
    assert.match(storage.message, /localStorage/);
    assert.match(storage.message, /document\.cookie/);

    const scoped = scanModuleSource(
        "export default { onLoad(grid) { grid.storage.set('k', 1); } };");
    assert.equal(scoped.length, 0);
});

test('flags Grid-internal persistence keys as high risk', () => {
    const findings = scanModuleSource([
        "export default { onLoad(grid) {",
        "    const storage = grid.modules.get('core.storage');",
        "    storage.api.set('installedModules', []);",
        "    storage.api.get('moduleData:v1:ext.other', {});",
        "} };"
    ].join('\n'));
    const internals = byRule(findings, 'grid-internals');
    assert.equal(internals?.severity, 'high');
    assert.match(internals.message, /installedModules/);
    assert.match(internals.message, /moduleData:v1:ext\.other/);
});

test('flags global keyboard capture but not element-scoped listeners', () => {
    const global = scanModuleSource(
        "export default { onLoad() { document.addEventListener('keydown', () => {}); } };");
    assert.equal(byRule(global, 'input-capture')?.severity, 'caution');

    const scoped = scanModuleSource(
        "export default { onLoad() { button.addEventListener('keydown', () => {}); } };");
    assert.equal(byRule(scoped, 'input-capture'), undefined);
});

test('flags capture, persistence, and location APIs at high severity', () => {
    const findings = scanModuleSource([
        "export default { async onLoad() {",
        "    await navigator.mediaDevices.getUserMedia({ audio: true });",
        "    await navigator.serviceWorker.register('/sw.js');",
        "    navigator.geolocation.getCurrentPosition(() => {});",
        "    const text = await navigator.clipboard.readText();",
        "} };"
    ].join('\n'));
    assert.equal(byRule(findings, 'media-capture')?.severity, 'high');
    assert.equal(byRule(findings, 'service-worker')?.severity, 'high');
    assert.equal(byRule(findings, 'geolocation')?.severity, 'high');
    assert.equal(byRule(findings, 'clipboard-read')?.severity, 'high');
    assert.equal(byRule(findings, 'clipboard-write'), undefined);
});

test('flags the raw engine and navigation escapes; scoped grid stays clean', () => {
    const findings = scanModuleSource([
        "export default { onLoad(grid) {",
        "    window.grid.modules.get('core.users');",
        "    window.open('https://example.com');",
        "    location.href = 'https://example.com';",
        "    if (location.href === 'about:blank') return;",
        "    grid.modules.get('core.scene');",
        "} };"
    ].join('\n'));
    assert.equal(byRule(findings, 'raw-engine')?.severity, 'caution');
    const navigation = byRule(findings, 'navigation');
    assert.equal(navigation?.count, 2,
        'assignment and window.open count; the comparison read does not');

    const scoped = scanModuleSource(
        'export default { onLoad(grid) { this.grid = grid; this.grid.hooks.register; } };');
    assert.equal(byRule(scoped, 'raw-engine'), undefined);
});

test('flags script injection, workers, and WebAssembly', () => {
    const findings = scanModuleSource([
        "export default { onLoad() {",
        "    const s = document.createElement('script');",
        "    const w = new Worker(blobUrl);",
        "    WebAssembly.instantiate(bytes);",
        "    const div = document.createElement('div');",
        "} };"
    ].join('\n'));
    assert.equal(byRule(findings, 'script-injection')?.severity, 'high');
    assert.equal(byRule(findings, 'workers')?.severity, 'caution');
    assert.equal(byRule(findings, 'wasm')?.severity, 'caution');
    assert.equal(byRule(findings, 'script-injection').count, 1,
        'ordinary element creation is not flagged');
});

test('reports obfuscation signals instead of trying to see through them', () => {
    const payload = 'QUJD'.repeat(60); // 240 chars of base64
    const decoded = scanModuleSource(
        `const blob = '${payload}';\nexport default { onLoad() { eval(atob(blob)); } };`);
    assert.equal(byRule(decoded, 'encoded-data')?.severity, 'info');
    const obfuscation = byRule(decoded, 'obfuscation');
    assert.equal(obfuscation?.severity, 'caution');
    assert.match(obfuscation.message, /payload/);

    const escapes = scanModuleSource(
        `const hidden = "${'\\x41'.repeat(12)}";\nexport default {};`);
    assert.match(byRule(escapes, 'obfuscation')?.message, /escape sequences/);
});

test('notes minified sources and Node/Electron probes as info', () => {
    const statements = Array.from({ length: 40 }, (_, i) =>
        `const value${i} = ${i};`).join('');
    const minified = scanModuleSource(
        `${Array.from({ length: 6 }, () => statements).join('\n')}\nexport default {};`);
    assert.equal(byRule(minified, 'minified')?.severity, 'info');

    const probe = scanModuleSource([
        "if (typeof process !== 'undefined' && process.versions) { probeNode(); }",
        "const fs = typeof require === 'function' ? require('fs') : null;",
        "export default {};"
    ].join('\n'));
    assert.equal(byRule(probe, 'node-probe')?.severity, 'info');
});

test('never throws: unreadable source becomes a scan-error finding', () => {
    const findings = scanModuleSource('const broken = "unterminated');
    const failure = byRule(findings, 'scan-error');
    assert.equal(failure?.severity, 'caution');
    assert.match(failure.message, /could not fully read/i);
});

test('orders findings by severity and summarizes them for one line', () => {
    const findings = scanModuleSource([
        "const docs = 'https://example.org/manual';",
        "export default { onLoad() {",
        "    localStorage.getItem('x');",
        "    eval('1');",
        "} };"
    ].join('\n'));
    const ranks = { high: 0, caution: 1, info: 2 };
    const order = findings.map((finding) => ranks[finding.severity]);
    assert.deepEqual(order, [...order].sort((a, b) => a - b),
        'findings arrive most severe first');
    assert.equal(summarizeScanFindings(findings), '1 high-risk, 1 caution, 1 note');
    assert.equal(summarizeScanFindings([]), 'no risky patterns detected');
});

test('the stock hello-grid example scans with nothing above info', async () => {
    const source = await readFile(
        new URL('../public/modules/hello-grid.js', import.meta.url), 'utf8');
    const findings = scanModuleSource(source);
    assert.deepEqual(
        findings.filter((finding) => finding.severity !== 'info'), [],
        `expected only info-level context, got: ${JSON.stringify(findings, null, 2)}`);
});

test('the lexer still recognizes strings, comments, templates, and regexes', () => {
    const tokens = inspectModuleTokens(
        "const re = /ab\\/c/g; // trailing\nconst s = 'x'; const t = `tpl${1}`;");
    assert.deepEqual(
        tokens.filter((token) => token.type === 'regex').length, 1);
    assert.deepEqual(
        tokens.filter((token) => token.type === 'string').map((token) => token.value),
        ['x']);
    assert.ok(tokens.every((token) => token.type !== 'identifier' || token.value !== 'trailing'),
        'comments contribute no tokens');
});
