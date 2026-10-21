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
