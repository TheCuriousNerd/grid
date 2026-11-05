# Grid external module guide

Start with `API_QUICK_REFERENCE.md` for implemented APIs and `HOT_RELOAD.md` for lifecycle obligations. `hello-grid.js` is executable, self-contained reference code.

An external module exports a manifest and lifecycle definition from one native ES module. IDs belong in the `ext.*` namespace. Declare dependencies, choose a unique ID for a new feature, and retain the ID while revising that feature. Bump its version when publishing a revision. Avoid collisions in console command names and registration IDs too.

Grid passes a module-scoped facade to `onLoad(grid, ctx)`. Resolve current modules with `grid.modules.get(id)`; the `.api` object is their public surface. The facade owns bus listeners, hooks, and a profile-local storage namespace. It does not expose a generic `grid.scene` or a direct Node/filesystem bridge.

The source review flow freezes exact bytes. Syntax checking parses those bytes without loading them; loading evaluates them in the renderer. Generated module code is trusted JavaScript once loaded, so keep it self-contained and use scoped public boundaries. Never embed credentials, fetch runtime scripts, or put private data into shared world records.

Managed windows keep DOM lifecycle separate from serializable window identity. Register a stable kind and track its disposer. Set `placeable: false` for private/local examples unless world placement is part of the requested feature. More complex placed windows must gate ownership and choose public/private content deliberately.

Core dependency reload and external module reload are different operations. A foreign registry may survive its core owner being replaced, but cached module instances, DOM, scene objects, and handles can become stale. Resolve dependencies live and guard pending work.

For authoring, use permission-aware world actions or the bounded `grid_*` tools available to the agent. Inspect first, retain returned IDs, and verify changes. Scene ownership, file asset retention, component transactions, and replicated animation are separate contracts; consult their implemented APIs before adding them.

A repository checkout may supply a longer version of this document. Some sections describe planned behavior. Prefer the compact quick reference, current runtime capabilities, and actual implementation when they disagree.
