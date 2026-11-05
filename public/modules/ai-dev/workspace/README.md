# Grid AI Dev workspace

Keep your project notes outside the managed block; they survive guidance updates.

<!-- grid-ai-dev-managed-guidance:start -->
Managed guidance version: 5

## What is here

Space content uses registered Grid object/space components, assets, actions, attachments and Prefabs. Built-in and external-module components share the live catalog and editing tools. Use `grid_assets` to select/import assets and `grid_component_action` to invoke registered actions. New external modules are created only when explicitly requested. Start with `references/NATIVE_AUTHORING.md` and `grid_component_catalog`.

- `module.js` is a working, self-contained example: a small counter window with profile-local storage, a Console command, and a Cyberdeck launcher. It creates no world objects and does no per-frame work. Rename its module ID and command when turning it into a separate project.
- `AGENTS.md` gives the agent its working rules, verification steps, and recovery guidance.
- `references/API_QUICK_REFERENCE.md` is the first stop for current public APIs and their exact call shapes.
- `references/hello-grid.js` is a runnable module example. `HOT_RELOAD.md` covers lifecycle cleanup; `MODULE_SYSTEM.md` provides further context. Repository copies may be more extensive and include planned behavior.

## Use the starter for an explicitly requested external module

1. Describe the behavior you want and any constraints. Codex can inspect, edit, and check the candidate here; you can also ask it to inspect or edit the current Grid scene directly.
2. Use **Workspace -> Review -> Syntax test -> Load for session** to try the exact reviewed candidate. Review and syntax testing do not run it.
3. Click the installed/session module's launch action in **Cyberdeck -> Modules**, or run `workspace_demo` in Grid's Console. The counter is deliberately opened on demand.
4. For the starter, increment the counter, close/reopen the window, reload the module twice, and disable/enable it. Confirm the value survives and no duplicate window appears. A real unload closes its windows but keeps its saved count.
5. Choose **Load & install** after the syntax test only when you want that reviewed version to persist. Source edits require another review and check. Never claim that a module is loaded or installed before Grid confirms the user's click; never invent or refer to invisible controls.

Terminal check, if Node is available: `node --input-type=module --check < module.js`. This checks syntax without executing browser code; live behavior still needs Grid.

## Workspace lifetime

The workspace belongs to your paired profile and is shared by that profile's chats and sub-agents. It survives reconnects and restarts. Coordinate file edits across conversations. The sandbox has no network access or arbitrary repository access; repository mode is a separate, explicitly confirmed choice.

Grid refreshes the managed blocks in this README and AGENTS. Unmodified shipped starter/reference files can upgrade to newer defaults; edited files are preserved. Missing default files are recreated when the workspace opens in a new host session. Put durable personal instructions outside the managed markers.

**Delete** removes a selected non-managed file. **Reset** deletes the entire workspace, including your edits and imports, and restores defaults after confirmation; it is not needed to receive updated guidance. Neither action unloads code already running in Grid.

AI Dev's window works without a world avatar. Its gear menu offers an optional circular launcher and **Spawn avatar in space**; the capsule is the default appearance when spawning is enabled.
<!-- grid-ai-dev-managed-guidance:end -->
