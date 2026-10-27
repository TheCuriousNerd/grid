# VRM player avatars

Open Cyberdeck → Avatar. Avatar selection stays above three settings tabs:
**General** (shared name/camera/movement/FOV), **Identity Disk** (classic disc
customization and the Identity Disk Builder; see
[Identity Discs](./IDENTITY_DISCS.md)), and **VRM** (height, scale, locomotion animation, and tracking controls). Switching tabs
keeps the selected avatar and settings. Choose a `.vrm` file already in inventory or use
**Import VRM avatar…**. Import validates the humanoid before adding the file to
inventory or changing the selection. Base height (0.8–2.4 m), scale (0.25–4×, default 1×), locomotion animation,
and selection persist with the active profile. Choose **Identity disc** to
return to the existing disc; disc customization remains available as fallback.
The local body is visible in third person and Flatland, as with the disc.

**Avatar scale** multiplies the base height, including the fallback VRM, name
label height, stride sizing and foot planting. The camera's saved orbit origin
and vertical offset follow the same multiplier, including first-person eye
height. Origins and Y offsets retain their calibration at 1×; changing scale
back restores that framing without accumulating changes. The origin-height
field shows the current scaled height in metres; camera Y offsets use metres
at 1×. Camera distance, movement speed and the collision capsule stay unchanged.
**Reset to 1.0×** restores the original size. The scale is profile metadata and
travels with avatar appearance to peers; Identity Disk size is unchanged.

VRM 0.x and VRM 1.0 use the existing `@pixiv/three-vrm` loader. Original
procedural clips are baked through normalized humanoid poses onto each model's
raw bones. The mixer cross-fades idle, walking, running, takeoff, ascent,
falling, landing and flight poses from Grid's actual scene velocity and grounded
state, including keyboard, touch and gamepad movement. Walk/run cadence follows
horizontal velocity, smooths changes, accounts for selected avatar height, and
preserves stride phase when switching gaits. Without foot planting, reference
speeds are Grid's default 6 m/s walk and 15 m/s sprint at 1.7 m height; playback
is bounded to 0.15–2.5×. Local foot planting instead chooses a height-scaled
cadence (0.7–1.8 walk / 1.3–2.4 run cycles/s) and bounded support duration to keep contacts within
leg reach at Grid's travel speeds. Bespoke animation imports/VRMA and root
motion are outside this pass. Crouch is deferred because
Grid has no crouch controller, collider-height state or existing input action.

Walking and running use separate support and swing phases, knee lift, heel/toe
roll, counter-rotation through the hips and spine, and a small visual hip bob.
These tracks are bound to the raw rig for both VRM generations; they do not
move the player root or change collision ownership.

Avatar presence sends bounded hash/name/size/settings with the existing
appearance packet and a short motion state with movement packets. Equipping a
VRM automatically makes that file and its selected fallback available to peers
in the same space. No inventory placement or extra Share step is needed.
Viewers request missing bytes from the avatar's owner through Grid's signed,
bounded, hash-verified file transport, subject to their avatar and download
limits. The provider checks the current selection and strict same-space
presence before each chunk, including after reading storage; changing avatars,
leaving the space, disabling presence, or blocking the peer ends that access.
This grants no access to other inventory files and creates no reusable share
capability. Avatars are cached as remote data, not authored space content.
Missing bytes keep the fallback/disc visible, retry at most every ten seconds,
and refresh as soon as a transfer completes. Cross-server peers use the same
transport. A profile backup contains selection metadata rather than the VRM.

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
The optional relaxed pose uses the same conversion. Thinking solves the right
arm toward the chin in the avatar's facing frame, independent of placement;
Wave holds the arm up and moves the forearm as well as the wrist. Both gestures
remain available to model animation tools and AI Dev. There is no separate
winking clip. Takeoff and landing play once; falling off an edge skips takeoff,
and free flight has its own floating pose. Remote avatars derive pace and
vertical phase from their received positions; the existing compact motion
labels and intentional model/AI Dev playback replication are unchanged.
Flatland currently shows player avatars from above; camera-facing file models use
the separate Flatland presentation system.

## Local OSC / VMC receiver (desktop)

The desktop app can receive a bounded subset of
[OSC 1.0](https://opensoundcontrol.stanford.edu/spec-1_0.html) and the
[official VMC protocol](https://protocol.vmc.info/english.html). Open
**Cyberdeck → Avatar → VRM → OSC / VMC tracking** to set the UDP port (default
39539), start or stop the receiver, and see its current status. Status refreshes
while the VRM tab is open, including changes made from the console. Stop receiving
before editing the port. Valid port edits are remembered per profile across
closing Cyberdeck, module reloads, and app restarts; this never starts receiving
automatically. Closing Cyberdeck leaves the receiver running.
Configure your local motion sender to send to `127.0.0.1` and that port.
The console commands `vmc start [port]`, `vmc status`, and `vmc stop` remain
available. Ports must be 1024–65535. A port already in use reports
an error. No software installation, firewall changes or LAN listener is needed.

Receiving is off at startup, is never persisted, and stops on presence disable,
unload/reload, renderer navigation/crash, window close and app quit. It requires
an application rebuild with the matching main/preload bridge; a core image
alone cannot add UDP support. Browser-only clients and older desktop shells
report that VMC is unavailable. Receiving does not depend on other software
being installed until you want to connect an actual motion sender.

### Tracking and locomotion mix

The VRM tab's **Tracking & locomotion mix** section saves viewer-local choices
in Presence's profile-scoped module data. **Upper body + locomotion** is the
default: Grid animates hips, legs and feet while tracking drives the other
regions. **Full body**, **Face only**, and custom combinations are available.
Head/neck, chest/spine, hips, legs/feet, arms/shoulders, wrists, fingers, and
face/eye bones can each be enabled independently. Disabling a region fades its
tracking influence back to the current generated animation. Strength blends
received poses over animation, and smoothing filters changing rotations and
expression values (0–300 ms). **Apply incoming tracking** pauses all tracking
without closing the UDP receiver. None of these settings or tracked poses is
broadcast to other players. The existing locomotion-animation checkbox still
controls generated clips.

**Foot planting IK** is on by default and saves independently of the tracking
preset. With hip and leg tracking off (or all tracking paused), the local
grounded avatar holds each supporting ankle against a walkable physics surface
in world space and lifts the other foot into the next step. The existing
two-bone solver bends the knee. Walking targets follow a continuous stride
relative to the moving body, with a bounded knee-folding swing arc and toe-off
and landing roll. Touchdown accounts for the distance already travelled in the
current frame. Targets stay within leg reach, and a released contact continues
through IK instead of snapping back to the animation clip. Pelvis correction
anticipates the stride and eases in while moving; standing preserves its
authored height and the controller's floor clearance. Stopping closes the stride one
foot at a time instead of retaining the last walking anchors. None of this
moves the player/collision root. Contact frames follow moving and
rotating supports, and feet align to their slope. Queries use the active
layer's permission-filtered, finite ground/colliders; missing or steep support
does not create a fallback floor. Foot planting releases for jumps, flight,
landing transitions, Flatland, teleports, layer/physics changes, missing support
and unreachable targets. It also yields when hip or leg tracking is enabled.
Remote avatars retain their ordinary gait; contacts are not network state.

`core.presence.api.getTrackingSettings()` and `setTrackingSettings(patch)` read
and persist these choices. `setTrackingFrame({ bones, expressions })` accepts
the same bounded local frame used by the desktop bridge, so a future tracking
module can feed this mixer without implementing OSC. Bones use Grid's raw-bone
names and right-handed local unit quaternions; expressions use registered VRM
names and 0–1 weights. The method returns false without an active local VRM or
while Presence is disabled. It grants no camera access or remote authority.

Supported messages:

| OSC address | Arguments | Behavior |
|---|---|---|
| `/VMC/Ext/Bone/Pos` | `sfffffff`: Unity bone name, XYZ position, XYZW quaternion | Replaces received raw local bone rotations; position is validated but ignored to preserve body proportions and player/collision ownership |
| `/VMC/Ext/Blend/Val` | `sf`: expression name, value in 0–1 | Stages a preset or model-authored custom expression, including ARKit / Perfect Sync facial channels |
| `/VMC/Ext/Blend/Apply` | No arguments | Applies staged expressions |

Use original/non-normalized bone output, as recommended by VMC, and the same
avatar in sender and receiver. Raw rotations depend on bind axes; this is not a
general animation retargeter. Unity's handedness is converted on receipt,
Unity thumb names are mapped to three-vrm's metacarpal/proximal names, and VRM0
facial preset names (Joy, Sorrow, A, Blink_L, etc.) map to three-vrm expressions
for both VRM generations. Only expressions the avatar provides are applied.
Custom names match exactly first, with an unambiguous case-insensitive fallback
for senders that change casing (for example `eyeBlinkLeft` → `EyeBlinkLeft`).
Frames support up to 128 facial expressions, so a complete 52-channel iPhone
face plus presets is accepted. Pending and active expression tables are bounded
separately; expression names are limited to 128 characters.

Pose order is locomotion mixer → received tracking → local foot planting →
owner-authored manual FK/IK → VRM constraints and spring bones → attachment followers. Tracking
affects only the local VRM lease, including its hidden first-person body;
tracking packets and expressions are never broadcast or saved in a space or
profile. The locomotion toggle controls generated clips; enabled tracking can
still pose the local body. Unreceived joints retain their animation. Tracking
rotations are blended in; the receiver expires data after 500 ms, and each
removed joint or expression retains its last target only while fading back to
animation. Partial snapshots and empty expiry/stop frames fade out omitted
targets independently; continuing updates to other targets cannot keep them
active. Loss of the bridge stream also fades back to animation after its
freshness timeout. Finished fade targets are discarded. Manual controls continue to layer over
the tracked pose without accumulating their offsets each frame.

The receiver accepts only IPv4 loopback senders, limits packets to 32 KiB,
coalesces updates to 30 Hz, and uses separate token buckets for 8192 packets,
8192 decoded messages and 2 MiB per second (with one second of burst capacity).
This accommodates unbundled 60 Hz skeletons. Nesting, strings, per-packet message
count and tracked names are also bounded. Expiry and rate limits use monotonic
time so a system-clock correction cannot revive stale joints. Malformed,
nonfinite, invalid-quaternion, wrong-type or
wrong-arity messages are discarded. Unknown commands, root movement, bone
translations, direct access to unregistered mesh morph targets, camera/input commands, remote model loads,
OSCQuery, OSC sending and future-timetag scheduling are unsupported. Nested
immediate/past OSC bundles are supported; future bundles are ignored. Local
UDP is unauthenticated: any process on this Mac can send while receiving is
enabled, so keep the receiver off when it is not needed.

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

### Grounded crouching

Hold Z (or the configured down action) while grounded in Walk Mode to crouch.
Cyberdeck → Settings → General → **Toggle crouch** changes this to press once to
crouch and again to stand. Jumping clears the toggle when there is headroom;
flight and Flatland clear crouch. Crouching slows movement and reduces the
collision capsule from 1.7 m to 1.1 m. Standing waits until the space above is clear.
The camera eases lower without moving the feet or changing saved orbit calibration.

Identity discs ease to 82% size and 8 cm lower. VRMs blend to a bent-knee crouch
and a slower crouching gait, preserving tracking region choices and foot planting.
Peers receive the crouch motion through normal presence updates.

The VRM tab uses expandable Avatar size & fallback, Camera orbit origin,
OSC / VMC tracking, and Tracking & locomotion mix sections. Open/closed choices
are saved to the local profile; collapsing a section does not stop tracking.
