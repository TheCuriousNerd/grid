# Getting Started and the Grid Playground

New full and guest profiles open **Getting Started** after their normal startup space loads. One **Enter playground** action creates a separate personal layer. The welcome window then minimizes and the client arrives at a readable, eye-level spatial workspace.

The playground contains a real placed **Web Browser**, a placed **Playground guide**, a desk, editable colored shapes, the animated mint ring and its world button, and a portal home. The browser opens `https://start.duckduckgo.com/`; this needs internet. It uses the ordinary `core.browser:browser` kind, sandboxed Electron guest, title-bar movement, resizing, desktop retraction, tabs and persistence. The plain web client retains the browser module's iframe limitations. No guest security boundaries are changed.

The guide has three short chapters:

- **Browse:** use the web panel, focus it with the existing Go To action, or open another normal browser.
- **Make:** drop the sphere, move the ring through the real interaction, and find the animated home portal. The guide points to Properties → Components for editing their behavior.
- **Connect:** open the actual Avatar, Pointer Tools, Layer Access and Friends controls. The guide explains that layer access is required before inviting and a browser's live view is shared only through its explicit Share control.

The ring's button uses World UI → named message → Trigger / Actions → Transform Animator. It does not simulate a tutorial animation. The guide has no fabricated completion counter. All world objects can be moved, inspected, saved and edited normally.

The sphere starts above a landing pad with ordinary **Physics Collider** and **Rigid Body** components. Gravity, restitution and friction produce the fall and bounce. The guide's **Try gravity** invokes the sphere's own Trigger / Actions → Rigid Body **Reset** interaction. Reset clears momentum and restores the authored drop pose, including a pose the user has subsequently edited. Simulation motion does not overwrite that saved pose. The physics station has no floating sign or separate reset panel.

The home portal combines a rotating **Transform Animator**, three **Parent / Attachment** markers, emissive/pulsing and holographic **Material / Surface** presets, one shadow-free point **Light**, and a **Particle Effects** ring capped at 48 particles. Its world button invokes the existing **Portal / Spawn** action and keeps the original home-layer destination. No custom shader source, script, new permission or special tutorial runtime is involved.

## Sky, floor and Walk mode

New playgrounds receive four ordinary, editable space components through a revision-checked component transaction:

- **Grid & Floor:** a finite 20-by-20-unit floor, with a solid background and grid lines.
- **Space Lighting:** a full-sphere procedural afternoon sky with slow-moving clouds and sky reflections. The sun stays at 17:00 so onboarding lighting remains stable. No image assets or extra sky runtime are needed; all settings remain editable in Space Map → Components.
- **Spawn Point:** X=-1.6, Y=2.65, Z=5.5, facing the workspace, safely inside the floor.
- **Users:** **Reset after falling** enabled, **Fall reset distance** 12. The space starts in Fly mode and does not enforce a movement mode.

The existing Users runtime returns a descending Walk-mode player below Y=-12 to the current space spawn and clears movement momentum. It leaves Fly, Flatland, grounded/rising players and inactive layers alone. The guide's Return action uses the saved spawn, so editing that component changes the destination. Onboarding does not add a parallel movement or recovery loop.

## Returning, skipping and upgrading

**Skip for now** remembers that the introduction was opened and cancels unfinished placement. **Help → Playground** reopens the hub. Returning keeps authored changes, including browser placement and owner-local tabs; deleted content is not automatically regenerated. A deleted or replaced layer slot cannot be adopted as the playground.

Content revision 2 added the spatial workspace and recovery settings. Revision 3 adds the physics station and animated portal, together with the procedural sky. Earlier playgrounds are never rewritten. **Create the new playground** explicitly creates another layer while retaining the old one in Space Map and preserving the original home destination. An interrupted setup retries missing space components without overwriting components that already exist. Unavailable components, lost permissions, module replacement or navigation cancel creation instead of marking an empty world installed.

## Profile and data boundaries

`ProfileManager` adds optional `firstRunExperienceVersion: 1` metadata only when creating a new identity. Unlocking an existing profile, reopening an old guest, upgrading a guest, migrating a legacy identity and importing a backup do not add enrollment. Exports omit the marker and imports strip it.

Missing `lastRun` preferences do not establish a new profile. Older profiles keep the existing first-login slideshow behavior and can choose Playground through Help. Safe boot does not automatically open the interactive experience.

Progress lives in `core.ui`'s profile-local `grid.storage`, with an opt-in durable copy in the profile settings document. That copy loads before guide windows restore, so a changed Electron port does not lose the layer pointer or enroll the same profile again. Existing local progress migrates when no durable copy exists; unavailable storage blocks setup rather than overwriting saved progress. The layer pointer is durably saved before content placement, and installation is acknowledged only after its final progress write. The pointer binds its owner and creation timestamp. Creation uses `core.spaces`, permission-aware `spawnEntityGraphFromData` for objects, and `applyComponentTransaction` for space rules, with lifecycle, active-world, profile and revision checks. The entity placement is one undo group; space rules remain editable through their normal component controls. No existing world, startup preference, avatar, VMC setting, discoverability or permission grant is replaced.

The placed guide registers a stable managed-window kind and only binds the enrolled owner's matching anchor. UI reload rebuilds fresh DOM and disposes old handlers. Browser tabs and cookies remain in the browser's existing owner-local stores; the authored anchor contains only the fixed public starter URL. Ordinary browser panels show a placeholder to other users; sharing a live browser still requires explicit consent through the existing sharing flow.

Trigger / Actions accepts an optional **Message name** for message events. Blank preserves the earlier handle-all behavior. The ring filters for `lift`, preventing focus or blur from toggling it. This compatible optional property keeps component version 1.

## Verification

- `npm run test:help`: eligibility, skip/cancellation, independent layers, earlier-revision preservation, explicit upgrade, panel records and owner gating, guarded component creation, current spawn navigation, deleted stations, arrival framing, attached portal animation and actual ring/fall-recovery runtimes.
- `npm run test:browser`, `npm run test:windows`, `npm run test:spaces`: existing guest, managed window and persistence contracts.
- `npm run test:components`, `npm run test:rendering`, `npm run test:physics`, and focused Users/Spawn Point/scene-environment suites: the reused world controls, floor and movement behavior, including a real authored sphere drop, collision, bounce and momentum-clearing reset.
- `npm run test:console`: consumes Enter before a reload can focus another control, preserving the minimized hub.
- `npm run build:mac:unsigned`: production renderer and isolated unsigned native macOS client.

Native QA covers fresh enrollment, the placed browser, chapter controls, the ring interaction, a real Walk-mode fall beyond the finite floor, repeated module reload, a full application restart, minimized-hub retention and saved-content return. The component showcase also verifies the sphere drop, portal motion and readable placement, portal travel home, and healthy component counts after repeated UI/components reloads and a physics reload. Older profile/import safeguards retain the earlier profile-suite coverage. Multiplayer invitation delivery, long browsing sessions and immersive hardware behavior remain separate verification work; onboarding does not claim those were exercised by the single-client walkthrough.
