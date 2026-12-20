#!/usr/bin/env node
// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Headless Physics Lab scorecard. Runs every scenario in
// src/modules/core/physics/PhysicsScenarios.js against PhysicsWorld and prints
// each measured check against its expectation.
//
//   node scripts/physics-lab.mjs                 # all scenarios
//   node scripts/physics-lab.mjs chain cradle    # selected scenarios
//   node scripts/physics-lab.mjs --json          # machine-readable results

import { PhysicsWorld } from '../src/modules/core/physics/PhysicsWorld.js';
import { PHYSICS_SCENARIOS, runPhysicsScenario } from '../src/modules/core/physics/PhysicsScenarios.js';

const args = process.argv.slice(2);
const json = args.includes('--json');
const selected = args.filter((entry) => !entry.startsWith('--'));
const scenarios = selected.length
    ? PHYSICS_SCENARIOS.filter((scenario) => selected.includes(scenario.id))
    : PHYSICS_SCENARIOS;
if (selected.length && scenarios.length !== selected.length) {
    const known = new Set(PHYSICS_SCENARIOS.map((scenario) => scenario.id));
    console.error(`Unknown scenario: ${selected.filter((id) => !known.has(id)).join(', ')}`);
    console.error(`Known: ${[...known].join(', ')}`);
    process.exit(2);
}

const format = (value) => {
    if (!Number.isFinite(value)) return String(value);
    const magnitude = Math.abs(value);
    return magnitude >= 100 ? value.toFixed(1) : magnitude >= 1 ? value.toFixed(3) : value.toFixed(4);
};

const results = [];
for (const scenario of scenarios) {
    const result = runPhysicsScenario(scenario, { World: PhysicsWorld });
    results.push(result);
    if (json) continue;
    const mark = result.pass ? 'PASS' : 'FAIL';
    console.log(`\n${mark}  ${scenario.id} — ${scenario.title}  (${result.timing.meanMs.toFixed(2)} ms/step mean, ${result.timing.p95Ms.toFixed(2)} p95)`);
    for (const check of result.checks) {
        const unit = check.unit ? ` ${check.unit}` : '';
        console.log(`   ${check.pass ? '✓' : '✗'} ${check.label}: ${format(check.value)}${unit}  (expected ${check.expected})`);
    }
    for (const error of result.errors) console.log(`   ! ${error}`);
    if (result.nan) console.log('   ! NaN reached in body state');
}

const passed = results.filter((result) => result.pass).length;
const checks = results.flatMap((result) => result.checks);
if (json) {
    console.log(JSON.stringify(results.map(({ trace, ...rest }) => rest), null, 2));
} else {
    console.log(`\n${passed}/${results.length} scenarios pass · ${checks.filter((entry) => entry.pass).length}/${checks.length} checks pass`);
}
process.exitCode = passed === results.length ? 0 : 1;
