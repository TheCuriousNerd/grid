// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { scanModuleSource } from '../src/core/ModuleScanner.js';

const byRule = (findings, rule) => findings.find((finding) => finding.rule === rule);

test('normalizes literal bracket member access for sensitive APIs', () => {
  const findings = scanModuleSource([
    "window['eval']('payload')",
    "navigator['clipboard']['readText']()",
    "document['createElement']('script')",
    "window['gridDesktop'].openBrowserWindow('https://example.com')"
  ].join('\n'));
  assert.equal(byRule(findings, 'dynamic-code')?.severity, 'high');
  assert.equal(byRule(findings, 'clipboard-read')?.severity, 'high');
  assert.equal(byRule(findings, 'script-injection')?.severity, 'high');
  assert.equal(byRule(findings, 'desktop-bridge')?.severity, 'caution');
});

test('template literal data contributes endpoint and internal-key context', () => {
  const findings = scanModuleSource([
    'fetch(`https://api.example.com/v1/${id}`);',
    'localStorage.getItem(`grid-profile-${profile}:prefs`);'
  ].join('\n'));
  assert.equal(byRule(findings, 'network')?.severity, 'caution');
  assert.match(byRule(findings, 'external-endpoints')?.message ?? '', /api\.example\.com/);
  assert.equal(byRule(findings, 'grid-internals')?.severity, 'high');
  assert.deepEqual(byRule(findings, 'grid-internals')?.lines, [2]);
});

test('flags executable string timers while ordinary callback timers stay clean', () => {
  const findings = scanModuleSource([
    "setTimeout('eval(payload)', 0);",
    'window.setInterval(`fetch(${url})`, 1000);',
    'setTimeout(() => console.log(\'safe callback\'), 0);'
  ].join('\n'));
  const dynamic = byRule(findings, 'dynamic-code');
  assert.equal(dynamic?.count, 2);
  assert.deepEqual(dynamic?.lines, [1, 2]);
});

test('regex literal after a control head stays data rather than fake code', () => {
  const findings = scanModuleSource('if (ready) /eval|fetch|localStorage/.test(text);');
  assert.equal(byRule(findings, 'dynamic-code'), undefined);
  assert.equal(byRule(findings, 'network'), undefined);
  assert.equal(byRule(findings, 'profile-storage'), undefined);
});

test('tightens navigator-only capabilities to avoid arbitrary member false positives', () => {
  const fake = scanModuleSource([
    'app.clipboard.readText();',
    'app.geolocation.getCurrentPosition(cb);',
    'app.serviceWorker.register(url);',
    'app.sendBeacon(url, data);'
  ].join('\n'));
  assert.equal(byRule(fake, 'clipboard-read'), undefined);
  assert.equal(byRule(fake, 'geolocation'), undefined);
  assert.equal(byRule(fake, 'service-worker'), undefined);
  assert.equal(byRule(fake, 'network'), undefined);

  const real = scanModuleSource([
    'navigator.clipboard.readText();',
    'navigator.geolocation.getCurrentPosition(cb);',
    'navigator.serviceWorker.register(url);',
    'navigator.sendBeacon(url, data);'
  ].join('\n'));
  assert.equal(byRule(real, 'clipboard-read')?.severity, 'high');
  assert.equal(byRule(real, 'geolocation')?.severity, 'high');
  assert.equal(byRule(real, 'service-worker')?.severity, 'high');
  assert.equal(byRule(real, 'network')?.severity, 'caution');
});

test('flags data and blob static module specifiers', () => {
  for (const source of [
    "import 'data:text/javascript,export default 1';",
    "export * from 'blob:https://example.com/deadbeef';"
  ]) {
    assert.equal(byRule(scanModuleSource(source), 'dynamic-import')?.severity, 'high');
  }
});

test('publishes immutable findings so event listeners cannot rewrite stored results', () => {
  const findings = scanModuleSource("eval('x')");
  assert.ok(Object.isFrozen(findings));
  assert.ok(Object.isFrozen(findings[0]));
  assert.ok(Object.isFrozen(findings[0].lines));
  assert.throws(() => { findings[0].severity = 'info'; }, TypeError);
  assert.throws(() => { findings[0].lines.push(99); }, TypeError);
});
