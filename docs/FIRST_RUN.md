# Getting Started and the Grid Playground

New full and guest profiles open the managed **Getting Started** window after their normal startup space loads. **Enter playground** creates a separate personal layer named **Grid Playground**. **Try the sculpture** enters that layer and invokes its ordinary interaction. The small world panel has a **Lift / lower sculpture** button that runs the same real animation through World UI → named message → Trigger / Actions → Transform Animator.

After successful entry, Getting Started minimizes and the camera frames the sculpture and its control panel together. The first useful interaction takes two clicks. Everything in the playground is ordinary saved Grid content: signs, primitives, an authored World UI panel, component actions, animation, and a portal back to the original home layer. Users can edit these objects, inspect their components, undo the placement as one group, or remove the layer through the existing Space Map controls.

**Skip for now** closes Getting Started and remembers that it has been opened. It cancels any unfinished launch before further placement. **Help → Playground** reopens the window for any profile; the existing **Tour** button still opens the visual slideshow. The playground is created only when explicitly requested. Returning to it keeps user edits and never resets its content. If the user deletes the playground layer, a later explicit visit creates a new one.

## Profile and data boundaries

`ProfileManager` adds optional `firstRunExperienceVersion: 1` metadata only when creating a new identity, and carries it into that identity's unlocked session. Unlocking an existing full profile, reopening an old guest, upgrading a guest, migrating a legacy identity, and importing a backup do not add enrollment. Exports omit the marker, and imports strip it even if supplied.

A missing `lastRun` preference is not evidence that a profile is new. Older profiles retain the existing first-login slideshow behavior and can choose Playground through Help. Safe boot does not automatically open the interactive experience.

Getting Started keeps progress and its layer pointer in `core.ui`'s profile-local `grid.storage` namespace. It creates a new personal layer through `core.spaces`, places content through the permission-aware `core.ui.spawnEntityGraphFromData` path, and uses a stable seed for its saved entity/component IDs. Its saved layer pointer also binds the owner and creation timestamp: numeric layer slots reused after deletion can never be adopted or seeded as a playground. Unbound or mismatched pointers require a fresh layer. The original home layer is retained; no existing world, startup preference, avatar, VMC setting, or layer permission is replaced. Module reload cancels unfinished operations and restores the hub's open/minimized presentation. Recorded installed content is never regenerated over later user edits.

## Reusable content and actions

`StarterWorld.js` defines five independent content stations: welcome, movement, creation, expression, and collaboration. `createStarterWorldRecords(seed, { homeLayerId, owner })` produces serializable records whose component configurations are validated by the existing registry. The scene requires no dedicated simulation or new module.

Trigger / Actions now accepts an optional **Message name** for message events. A blank value retains the previous behavior of handling every message. The playground filters for `lift`, so World UI focus and blur events cannot accidentally toggle its sculpture. This is a compatible optional property; the component version remains 1.

Getting Started opens the existing Objects, Pointer Tools, Space Map, Cyberdeck Avatar/Modules, Emotes, Friends, Network, and visual tour surfaces. It does not grant permissions, import an avatar, enable discoverability, or send invitations on the user's behalf.

## Collaboration discovery

New playgrounds start **Private**. The hub links directly to **Space Map → Access** for the active layer and explains choosing Friends visibility or an explicit Viewer grant before inviting. Viewer allows interaction; Editor permission is needed to arrange objects together. The hub and in-world signage then guide users to the actual Friends **Invite** and **Join** controls for reachable peers. Sending an invitation does not grant layer access. Network remains responsible for connections/discoverability; Space Map retains its existing personal and network layer navigation. The sculpture's Transform Animator uses Grid's existing shared playback support. No networking or invitation protocol changes are included.

Richer guided invitations, cross-session shared-space bookmarks, task completion detection, multiplayer-specific tutorial stations, drawing challenges, and automated new-profile world entry remain proposed follow-ups. The current release does not simulate those capabilities or claim that an unreachable peer can join.

## Verification

- `npm run test:help` includes first-run eligibility, skip/cancellation (including delayed layer switches), concurrent launch, independent layer creation, reused-slot identity checks, edit-preserving revisit, interrupted-placement recovery, spatial control framing, generated component validation, and the real runtime World UI → Trigger → Transform Animator path.
- `npm run test:profiles` covers creation, legacy/import/unlock protection, identity and guest lifecycle, discoverability, and profile data isolation.
- `npm run test:minimap` covers the existing Space Map surfaces, including the direct Access entry point.
- `npm run test:spaces` covers personal layers, persistence, permissions, world saves, and unavailable entities.
- `npm run test:components` protects the existing action/runtime behavior.
- `npm run build` validates the renderer bundle.

For manual QA, use a fresh isolated data root (or a new standalone origin), create a guest/full profile, skip and revisit, enter the playground, click its world button, move/rename a shape, return home, and revisit after restart. Repeat `core.ui` reload twice with the hub open, then reload `core.spaces` and `core.components` and verify that the ordinary saved content remains interactive. Returning profiles should keep their normal startup location and never receive automatic starter content.
