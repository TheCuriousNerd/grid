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
images; at most 32 MiB source and 2 MiB JSON; 512 nodes, 128 meshes/primitives,
64 materials/textures/images, 32 skins, 256 joints per skin, 512 morph targets,
2 million accessor elements, and 64 Mi decoded texture pixels (256 MiB RGBA
before mipmaps). Images are at most 4096×4096. External URIs, compressed extensions, sparse accessors,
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
