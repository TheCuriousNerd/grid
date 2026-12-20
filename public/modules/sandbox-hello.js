// grid-runtime: {"mode":"sandbox-v1","id":"ext.sandbox-hello","permissions":["ui.text"]}
// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Install: mod install /modules/sandbox-hello.js
// This source never runs in Grid's renderer. The first-line JSON is the
// pre-execution declaration; legacy exported manifests remain unrestricted.
export default {
    async onLoad(api) {
        const handle = await api.ui.open('Hello', 'Hello from an opaque-origin Worker.');
        await api.ui.update(handle, 'Sandbox module running.\n\nThis text is rendered by the trusted host.\nNo engine, DOM, profile, storage or desktop bridge is passed to this module.');
    }
};
