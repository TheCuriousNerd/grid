# Module lifecycle checklist

1. Initialize all per-load fields in `onLoad(grid, ctx)`. The same definition may be reused. Restore only deliberate live state from `ctx.previousState`; durable profile data belongs in `grid.storage`.
2. Track bus listeners with `grid.modules.on` or `ctx.on`. Track timers/RAF/DOM listeners with ctx. Windows own their view handlers and release them on `onDispose` as well as module teardown. Foreign emitter listeners need explicit `off` calls in a ctx disposer.
3. Track every registration's returned disposer. Use `{ owner: grid.moduleId }` for commands, widgets, Help, settings, and module actions. Window-kind registration specifically requires its disposer; it is not owner-purged.
4. Resolve dependencies live instead of retaining a module, API, manager, or scene reference across reloads. A module's own managed handles can also die when core.ui rebuilds; resolve current handles when opening or closing.
5. Before awaiting, capture `const ctx = this.ctx`. Afterward require that it still matches, its signal is not aborted, and the instance remains enabled. Re-resolve dependencies. Release temporary assets in `finally`; stale work must not affect a replacement instance.
6. Disabling does not unload the context or automatically stop every timer/socket/view. Implement `onDisable` and `onEnable` for the resources your module uses. Avoid background loops when events will do.
7. For a reload, return only needed state from `onUnload(grid, { reloading })`; real unload releases runtime resources. Do not delete profile storage on unload/uninstall. Use Grid's explicit related-data reset for that.
8. Keep shared entity data and placed-window params JSON-serializable and free of private data. Use permission-aware active-world actions and owner checks. Space leave, profile changes, cancellation, and pending asynchronous spawns need cleanup too.
9. Dispose owned geometry, material, texture and model leases exactly once. Do not dispose resources borrowed from another module or mutate a shared cached asset in place.
10. Verify: reload your module twice; reload core.ui, core.network, core.scene, and core.entities when those dependencies matter; disable/enable; then real unload. Check counts for duplicates and ensure old callbacks cannot run. Parse success is only one check, not a runtime test.

The counter starter demonstrates registration, view disposal, saved data, and reload restoration without a render loop or world mutation. More complex modules need tests for their own asynchronous and space lifecycle behavior.
