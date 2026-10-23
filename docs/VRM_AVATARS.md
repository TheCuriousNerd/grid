# VRM player avatars

Open Cyberdeck → Avatar. Avatar selection stays above three settings tabs:
**General** (shared name/camera/movement/FOV), **Identity Disk** (classic disc
customization and the Identity Disk Builder; see
[Identity Discs](./IDENTITY_DISCS.md)), and **VRM** (height and locomotion animation). Switching tabs
keeps the selected avatar and settings. Choose a `.vrm` file already in inventory or use
**Import VRM avatar…**. Import validates the humanoid before adding the file to
inventory or changing the selection. Height (0.8–2.4 m), locomotion animation,
and selection persist with the active profile. Choose **Identity disc** to
return to the existing disc; disc customization remains available as fallback.
The local body is visible in third person and Flatland, as with the disc.

VRM 0.x and VRM 1.0 use the existing `@pixiv/three-vrm` loader. Original
procedural clips are baked through normalized humanoid poses onto each model's
raw bones. The mixer cross-fades idle, walking, running and airborne poses from
Grid's actual scene velocity and grounded state, including keyboard, touch and
gamepad movement. Fly mode uses idle rather than a walking cycle. These are
basic in-place cycles; foot IK, bespoke animation imports/VRMA, tracking and
root-motion are outside this first implementation. Crouch is deferred because
Grid has no crouch controller, collider-height state or existing input action.

Avatar presence sends bounded hash/name/size/settings with the existing
appearance packet and a short motion state with movement packets. Peers render
that hash when its bytes are available locally. Share the VRM file in the space
using ordinary inventory placement/file sharing so peers can obtain it through
Grid's existing verified, permission-aware transfer path. Selection does not
publish private inventory bytes or add a new transfer authorization. Peers with
missing bytes use the disc and retry while visible every ten seconds; those in
other spaces remain hidden. Cross-server peers need the shared file, and a
profile backup contains selection metadata rather than the VRM itself.

Player loading intentionally accepts a narrower subset than world models:
self-contained uncompressed binary GLB; one embedded buffer; embedded PNG/JPEG
images. Cyberdeck → Settings → Graphics exposes separate avatar budgets for your
avatar and other people's avatars: source bytes, accessor elements (including
morph targets), maximum texture edge, total decoded texture pixels, and rig
complexity. Your defaults are 512 MiB, 32 million elements, 8192 px, 256 Mi
pixels, and 4× rig complexity. Peer defaults use Medium: 32 MiB, 2 million elements,
4096 px, 64 Mi pixels, and 2× rig complexity. File size 0 disables that category.
Low/Medium/High buttons apply immediately and independently for each scope;
custom numeric budgets remain under **Advanced limits**, with an explicit save.
Low uses 16 MiB, 1 million elements, 2048 px, 32 Mi pixels and 1× rig complexity;
High uses the own-avatar defaults above. These are admission limits: a model
above them uses its configured lighter fallback or identity disc, rather than
being automatically simplified. Existing custom limits remain unchanged.
Medium accommodates standard VRoid exports with up to 1024 morph targets.
User-configurable ceilings are 1 GiB, 64 million elements, 16384 px, 1024 Mi
pixels, and 16× rig complexity. GPU hardware limits still apply.

At 1× rig complexity the validator permits 512 nodes, 128 meshes/primitives,
64 materials/textures/images, 32 skins, 256 joints per skin, 512 morph targets,
2048 accessors/buffer views, 16 animations, and 2 MiB JSON. The rig multiplier
scales these bounds; hierarchy depth remains bounded at 64. External URIs, compressed extensions, sparse accessors,
cyclic/shared-parent hierarchies and unknown extensions fail before model parse.
SHA-256 and byte size are verified before loading. A missing/invalid avatar
keeps the disc. Selection replacement, disable, unload and stale async results
release mixer bindings and independent model leases. The persisted profile and
inventory retain selected asset hashes for blob GC.

The dependency's contracts are documented in the
[three-vrm API](https://pixiv.github.io/three-vrm/docs/),
[normalized humanoid API](https://pixiv.github.io/three-vrm/docs/classes/three-vrm.VRMHumanoid.html)
and [VRMUtils](https://pixiv.github.io/three-vrm/docs/classes/three-vrm.VRMUtils.html).
No third-party avatar or animation assets are shipped.

VRM 0 locomotion rotations account for its opposite normalized X/Z bone basis.
Flatland currently shows player avatars from above; camera-facing file models use
the separate Flatland presentation system.

Camera orbit changes the view without turning a stationary avatar. Avatar facing
follows actual horizontal travel. Pointer Tools has independent left/right camera
drag toggles. **Left-drag moves camera** defaults off: off preserves marquee
selection, on uses drag for camera look while plain clicks still select. Selecting
Draw turns that side’s camera drag off; manually rechecking it pauses drawing.
The existing Select/Menu/Draw tool names are unchanged. Flatland keeps its
north-up camera and does not apply spatial orbit input.

Camera Position Y is saved separately for Identity Disk and each VRM asset hash.
Raise the orbit center toward the model’s head (Position Y or Ctrl + scroll),
then scroll inward: VRM first person keeps that height as its eye location.
Switching avatars and reloading restores each saved height. This changes the
camera offset only; the player body, world position and collision capsule stay
fixed. Renaming the same VRM does not create a new camera-height preference.

Avatar file-size policy is checked before peer download and all resource budgets
are checked before model parsing. Saving avatar limits refreshes live avatars.
The profile/recovery shell also normalizes avatar metadata: installations that
still have the original 32 MiB metadata ceiling require an application rebuild
for larger avatar selections, even when a new core image is running.


## User objects and attachments

Double-click a user in Objects, or choose **Properties** in its actions menu.
**Properties** exposes the live player XYZ; **Apply position** moves your own
player and avatar together, preserves the camera offset, and records one undo
step. Other users' coordinates are read-only. Existing layer edit and teleport
rules still apply. **Profile** opens the user's profile or your avatar settings.

Drag a child object onto a user in Objects, or choose the user in a child's
**Parent / Attachment → Parent object** picker. The child remains an ordinary
saved, permission-checked object in this layer. Its parent uses the user's
stable public identity, so it follows that person on different clients and
reconnects when their avatar returns. A hidden first-person self avatar retains
this attachment target. A user outside the active space is not a live target.
Identity discs expose one root: builder layers and cutouts are baked visual
parts, not independent child objects.

For a VRM user, **Avatar → Bones** controls viewer-local skeleton display.
**Create bone anchors** creates saved empties for attaching props to loaded
joints. Anchors and controls nest under their nearest imported parent bone;
only skeleton roots parent directly to the user. The default/manual Objects
view preserves imported sibling order unless you arrange those rows yourself.
Creating anchors also reparents props bound directly to those bones beneath
the matching anchors in Objects, preserving position, rotation, scale, and
prop descendants. Existing anchors are reused. This works after removing a
set or when clicking Create again with anchors already present; one Undo
restores both creation and the previous prop parenting. Explicitly parented
prop subtrees and skeletal pose controls keep their authored hierarchy.
**Create joint controls** is available for your own avatar and creates
FK controls that work with the ordinary transform gizmos and Parent / Attachment
IK settings. Controls add offsets over locomotion animation; the parsed rig,
constraints, and spring simulation still belong to the single live avatar lease.
Only controls owned by the avatar's user can drive that skeleton. The controls
are authored in the current space, not written into the user's profile.

**Remove bone anchors** and **Remove joint controls** remove the respective
generated set in one undo step. Undo restores the same helper IDs and settings.
Attached props are rebound directly to the same bones, preserving their bone
offsets and world transforms; children of those props keep their existing
parents. The same Undo also restores the original prop parenting. Removal
checks edit permission for every affected prop before changing anything. Removing the final helper
set also hides the avatar skeleton in your view.

The Objects window's **Users** view includes objects attached below each user,
including bone anchors, nested joint controls, and props even when Objects or
Files are switched off. Searching a user name keeps that user's subtree;
searching a child keeps its user and parent context. **Bone objects** remains
an independent visibility filter.

Bone display and Objects-list filters do not remove API access. Modules can use
`core.ui.api.inspectActiveWorld`, `transformEntity` for their own player's
position, `core.assets.api.listModelBones`, and `createModelBoneAnchors` without
requiring visible list rows. Avatars remain presence-owned and cannot be
renamed, deleted, duplicated, or given arbitrary world components through these
world editing actions.
