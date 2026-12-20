// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { assertPatchedRuntime } from '../shared/runtime-security.js';

try {
    assertPatchedRuntime({
        nodeVersion: process.versions.node,
        electronVersion: null
    });
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
