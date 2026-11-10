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

**Remove from Cyberdeck** removes a VRM from this profile's avatar and fallback
pickers. Removing the equipped avatar switches to the Identity Disk; removing
the selected fallback clears that fallback. Inventory files, world placements
and their stored bytes are kept. The list remembers removals across reloads.
To add an avatar back, right-click its file in Inventory, Local Files or a world
and choose **Import VRM avatar**, or drop it onto the Cyberdeck avatar area.
An existing Inventory file is reused.

**Avatar scale** multiplies the base height, including the fallback VRM, name
label height, stride sizing and foot planting. The camera's saved orbit origin
and vertical offset follow the same multiplier, including first-person eye
height. Origins and Y offsets retain their calibration at 1×; changing scale
back restores that framing without accumulating changes. The origin-height
field shows the current scaled height in metres; camera Y offsets use metres
at 1×. Camera distance, movement speed and the collision capsule stay unchanged.
**Reset to 1.0×** restores the original size. The scale is profile metadata and
travels with avatar appearance to peers; Identity Disk size is unchanged.
**Reset to 1.7 m** restores base height independently of scale. **Reset orbit
origin** removes the selected VRM's saved origin while preserving the camera's
current height as a Y offset; camera offsets have their own Reset in General.
Tracking strength and each smoothing slider have individual resets, as do the
hair stiffness, damping and gravity multipliers. **Reset mix & smoothing**
restores upper-body tracking, foot planting, strength and smoothing defaults,
preserving tracking enablement, sender bone format and sharing. **Reset port**
restores 39539 only while the receiver is stopped and does not start capture.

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
leg reach at Grid's travel speeds. Imported animations play as emotes, described
below; horizontal root motion does not drive the player. Grounded crouching
uses the separate crouch controller and animation states.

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
Wave bends the elbow below the shoulder and faces the palm forwards. The same
canonical Wave, Nod, Shake head, Bow and Cheer poses, plus the fitted Thinking
pose, are baked into Model Animation clips for AI Dev and ordinary VRM models.
Thinking includes the finger joints and fits the fingertip in front of the chin;
Bow holds the arms alongside the torso. Player-specific edits remain separate
from these default clips. There is no separate
winking clip. Takeoff and landing play once; falling off an edge skips takeoff,
and free flight has its own floating pose. Remote avatars derive pace and
vertical phase from their received positions; the existing compact motion
labels and intentional model/AI Dev playback replication are unchanged.
Flatland currently shows player avatars from above; camera-facing file models use
the separate Flatland presentation system.

## Emotes and animation imports

Open **Avatar Emotes** from Cyberdeck → Avatar → VRM, the Chat **Emotes**
button, or `/emotes`. Default built-in gestures are `/wave`, `/nod`, `/shake`, `/bow`,
`/cheer`, `/think`, `/ragdoll` and `/sit` (`/thinking` also works). Thinking reuses Grid's
hand-to-chin solver, fitted to the selected avatar's arm lengths and index
finger reach so the fingertip rests in front of the chin instead of entering
the mouth. Rigs without index bones retain the wrist-based fallback.
`/emote name` also finds an imported animation by its name.
Submitting these in the current space chat plays once and posts an italic
action such as “Alex waves”. `/me action` is text-only and works in any chat.
`/stopemote` or `/emote stop` stops playback. Opening history never replays it.

**Ragdoll** runs a private gravity-driven simulation with 15 capsule bodies,
14 limited ball/hinge joints and self-collision. Shoulders, hips, spine, neck,
wrists and ankles have separate bend and twist bounds in the humanoid's neutral
frame; elbows and knees bend along one hinge. These stops allow loose motion
within their range, without a spring pulling limbs back to a standing pose.
Impact stabilization prevents the stops from generating extra bounce.
It collides with the active
layer's visible, enabled Physics Colliders and the actual finite grid floor,
including rotated/scaled furniture, convex shapes and triangle-mesh terrain.
There is no extra floor when the scene floor is disabled or outside its bounds.
World models need authored collision geometry, as they do for walking.

The fall inherits the avatar's current walking/running/flying velocity, vertical
jump/fall velocity, turning momentum and bounded limb motion. It starts from
the visible body pose, including crouching or sitting. Collision friction, restitution and
joint limits govern the resulting motion. Moving physics surfaces impart their
linear and angular contact velocity. Scene objects remain unchanged: ragdoll
physics is local presentation and does not push or edit shared furniture.
**Override locomotion** defaults on for Ragdoll, so starting it in motion keeps
that momentum. Held ragdolls keep simulating and fall again if support moves or
is removed. Stop, avatar/layer changes, physics reload/disable and presence
teardown release the private simulation. Player movement and camera controls
keep their normal authority.

Signed emote frames carry a bounded initial position/facing and momentum record.
When custom animation is blocked, viewers reconstruct the permitted built-in
against their own visible collision scene instead of accepting supplied joints.
Late arrivals and newly loaded VRMs catch up to the received playback time in
bounded batches before exposing the reconstructed pose, then continue live
simulation, including held poses.
Only a valid scene Ragdoll frame can exceed the ordinary two-hip-height pose
offset limit; imported animations and tracking retain their existing bounds.

**Sit** defaults to a held, cross-legged
pose. In **Edit → Sit pose**, choose **Cross-legged**, **Kneeling**, **Deep squat**
or **Legs straight out**. The choice saves per profile and updates active playback.
Cross-legged thighs turn out and rise slightly from a lowered, supported pelvis;
the rig-fitted seat height keeps the lap near the crossed feet. Straight legs
leave the toes resting upwards.
Both emotes default to full body and use the avatar's limb proportions.
Stop returns to normal locomotion; **Hold last frame** is on by default
for both. Existing speed, body-part, preview,
loop, hold and space-policy controls apply to both.

A space's **Users** component can independently enable **Block custom
animations** (imports) and **Block built-in emotes**. Both default off and apply
to everyone in that space, including admins and the owner. Blocked Play/Preview
buttons explain the restriction; chat shortcuts use the same checks. Enabling a
block stops matching playback and cancels pending loads. Library imports, edits,
saved preferences, tracking, locomotion and text-only `/me` remain available.
Leaving the space restores normal access without automatically resuming playback.

Viewers also suppress blocked emote frames. When custom motion is blocked,
permitted built-ins are sampled from Grid's own gestures using bounded playback
parameters, rather than trusting supplied bone poses. Older sender frames without
an animation category are suppressed while either block is active. Unrestricted
spaces retain compatibility with older senders. These are avatar-emote rules;
ordinary world-model/AI Dev animations keep their existing permissions. A space
module forcing an animation on a player requires a separate future capability.

Every built-in or imported emote has an editable **Slash command** in **Edit**.
Commands are profile-local, case-insensitive and use 1–32 letters, numbers,
hyphens or underscores, starting with a letter. The leading slash is optional
when editing. Blank removes the shortcut; `/emote name` keeps working.
**Save command** refuses duplicates and the reserved `/me`, `/emote`, `/emotes`
and `/stopemote` controls. To give `/wave` to an imported clip, first change or
clear Wave's command, then assign `/wave` to that clip. `/thinking` remains an
alias only while Thinking uses its default `/think` command.
**Reset command** restores that built-in's shortcut or clears an imported
shortcut; a conflicting assignment must be freed first. **Reset all slash
commands** restores the built-ins and clears imported shortcuts together.
These resets keep names, files and playback settings. Renaming an imported
emote keeps its shortcut. Search also matches assigned slash commands.

Each emote has an **Edit** button with saved speed (0.25–2×), loop, **Hold last frame** and
upper/full-body settings, plus Play, local Preview and Reset parameters.
Upper-body playback leaves hips and legs to locomotion; only keyed
joints and expressions override tracking. Full-body playback is in place and,
by default, ends when you walk, run, jump or crouch. Stop and missing peer frames blend back
to the underlying pose. Buttons play without posting chat messages. Changing
one emote's parameters does not change the others; edits apply to its current
playback. Imported emotes also have a name field and **Save name**; built-in
names remain fixed.

Clicking an emote, Play, Preview or Stop returns keyboard focus to the world,
so movement keys work without an extra canvas click. Keyboard activation keeps
the button focused for accessible navigation; edit fields retain normal focus.

**Playback speed** is at the top of each emote's editor. Drag the slider or enter
an exact multiplier from 0.25× to 2×; 1× is the original speed. Adjustments keep
the current playback position. **Reset to 1×** restores only that emote's speed,
preserving its other parameters.

**Override locomotion** lets a full-body emote keep playing while walking,
running, jumping or crouching, for gestures such as Roll. The emote controls
its selected keyed joints and suspends foot planting while its full-body pose
is active. Unchecked parts keep their tracking or base animation. Movement
input, collisions and player position remain controlled by Grid; this option
does not add locomotion root motion. The setting saves per emote, applies to
buttons and slash commands, and updates current playback. Reset parameters
restores off for ordinary emotes and on for Ragdoll. Stop, clip completion, space/avatar changes and space policy
still end playback; Loop and Hold last frame keep their existing behavior.

With Loop off, **Hold last frame** plays once and keeps the final pose at full
influence until Stop, another emote, or a space/avatar change. It is useful for
death, sitting and lying-down clips. Full-body movement cancellation still
applies unless **Override locomotion** is on. Loop takes precedence; its checkbox temporarily disables the hold
control without clearing the saved choice. Held poses continue streaming to
peers, and Reset parameters turns holding off.

**Parts controlled by this emote** has independent toggles for head/neck,
chest/spine, hips, legs/feet, arms/shoulders, wrists, fingers and face/eyes.
Unchecked channels keep their underlying tracking or locomotion. These choices
save per emote, update current playback, and filter the pose sent to peers.
Enabling either hips or legs selects full-body playback; **Override locomotion**
controls whether movement cancels it. The upper/full-body selector switches those two regions together
while preserving the other toggles. **Face & eyes** can disable facial channels
for one emote without changing global Facial influence.

**Facial influence** is a global 0–100% blend for every emote. At 0%, the
tracked/base face is preserved; at 100%, the emote fully controls its keyed
expressions, eyes and jaw. Intermediate values blend those channels with the
current tracked/base face. Head and body gestures are unaffected. This value
and the **Preview locally** checkbox are saved separately from per-emote
parameters; the editor's Preview button affects only that playback.
**Reset facial influence** restores 100% without changing Preview locally.

**Bow depth** ranges from 0° (upright) to 90° (folded forward at the waist),
with a default of 25°. It lives in **Bow → Edit**, changes the current bow
immediately and is saved only for Bow. Existing playback preferences carry
over to the individual emotes, including the previously selected bow depth.
The torso bends while hips and legs keep their
base pose, so bowing also works with upper-body tracking and foot planting.
Arms follow the torso with neutral shoulders and wrists, keeping the hands at
the sides throughout the bow instead of letting them hang toward the floor.

**Import animations…** supports these formats:

- **VRMA**: self-contained VRM Animation 1.0 with LINEAR/STEP keyframes,
  humanoid rotations, vertical hip motion and facial expressions.
- **FBX**: binary (including compressed arrays) or ASCII 7.x, with one or
  multiple animation takes and a positive Y-up or Z-up humanoid reference
  skeleton. Select a take or **Import all animations**. Each take needs one baked
  layer and all XYZ rotation channels. Meshes, materials, textures and their
  external references are skipped, so libraries with a character model do not
  need a separate mesh-free export. Mixamo namespaces, VRM/Unity humanoid names,
  Unreal mannequin names and common BVH names map to normalized bones, including
  fingers. Extracted takes become portable VRMA clips; old single-FBX library
  records remain playable.
- **BVH**: a single Y-up humanoid root with standard named joints, ordered
  rotation channels and complete motion frames. Root-offset-zero files use
  the reference leg lengths to retain standing height and vertical crouches.
- **GLB library**: a self-contained glTF 2.0 file with named animations.
  Grid reads skeletal transforms and baked LINEAR/STEP tracks, skips
  meshes/materials/textures, and saves each selected motion as a standalone VRMA.

**Import animations…** accepts multiple files at once, including mixed FBX,
GLB, BVH and VRMA selections. A single FBX/GLB offers a take picker and
**Import all animations**; multiple files show the selected filenames before
importing every take in the queue. Quaternius Universal Animation Library's
`Unity/UAL1_Standard.fbx` and `Unreal-Godot/UAL1_Standard.glb` both work directly,
without installing either engine.

The queue reads one file at a time and parses each FBX/GLB library once.
Progress names the current file and clip. Results count imported, existing and
failed clips and retain file/take-specific failure reasons; a bad file or take
never prevents the remaining files from importing. Identical extracted files
are skipped by content hash, preserving existing names and settings. Equivalent
motion exported differently may have different bytes and appear separately.
**Stop import** or closing the window stops further imports and keeps completed
clips. Retry safely skips those completed clips. Original library files and
extracted clips remain in Inventory and are available to both your avatar and
Aster.

A selection can include up to 64 files. FBX sources can be up to 64 MiB; GLB,
BVH, VRMA and extracted clips remain limited to 8 MiB. FBX/GLB libraries support
up to 64 takes, each lasting up to 60 seconds. The profile library holds 4,096
imported emotes, plus the built-in emotes. Search filters the entire imported
library; the window displays 50 results per page. Clips load on demand with
only four decoded imports cached, regardless of library size. Excess clips
report a capacity error without overwriting anything. Multi-layer FBX takes need baking before import. Skeletons,
keyframe counts and decompression are bounded, and unsupported rigs or invalid
motion produce visible errors.

FBX/BVH/GLB import skeletal motion only. Their rest rotations and scale are
retargeted to the selected VRM; arbitrary custom naming, nonhumanoid rigs,
Unity `.anim` controllers and MMD `.vmd` files are not supported directly.
Use VRMA for portable expressions. All formats play in place: horizontal
root travel, animated scaling and look-at tracks do not move the player.
Upper-body playback leaves hips and legs to Grid locomotion.

Files stay in Inventory and the profile-local library keeps their content
hashes, source formats and editable names. Old VRMA library records remain
readable. Removing a button keeps the Inventory file. The loaders bound
hierarchies, keyframes and decompression and never resolve external resources and reject
invalid numeric data before playback.

AI Dev's **Settings → Appearance & animation → Animation** uses this same
imported library. Preview retargets the selected clip to the bot's VRM through
its Model Animation component; Automatic restores its idle/walk/thinking state.
The selected animation asset follows ordinary world asset retention/transfer
and synchronized component playback. Other library files remain profile-local.
AI Dev chat can discover that library and play it through `grid_avatar_animations`
(toolset 7; use **Upgrade tools** in an older conversation). Emotes play once
and return to Automatic, or loop when requested. With Stand on ground enabled,
Automatic uses the player's animation controller and foot-planting solver,
matching cadence to actual movement and avatar size. Imported emotes suspend
automatic locomotion until they finish or are stopped, while keeping grounded
feet supported by IK.
Model Animation also exposes an optional **Imported humanoid animation** asset
field for VRM objects; its derived `Grid Imported / <hash>` clip appears after
loading and is available to ordinary component playback actions.
Its independent **Automatic avatar locomotion** and **Avatar foot planting IK**
settings are available for any VRM model, including NPCs. Enable foot planting
for grounded emotes; disable it for animations that intentionally lift or move
the legs freely. Contacts use real walkable physics surfaces, release without
support or while airborne, and never move the object's collision root.

Playback sends only the current normalized pose over targeted signed messages
to authorized colocated peers, at most 10 Hz. Receivers check identity, room,
freshness, ordering and bounded pose values; a missing stream expires after
750 ms. The animation file is not transmitted. Tracking uses its own pose stream
(described below). **Preview
locally** suppresses the pose stream. A layer change, avatar replacement,
Presence disable or dependency reload ends playback; there is no offline queue.

### Shared body and facial tracking

While tracking is active, Grid sends the applied body rotations and facial
weights to authorized, unblocked people in the same space, at most 20 Hz.
The sampled pose includes the sender's region selection, strength and smoothing;
untracked regions continue using locomotion. Emotes remain a separate layer,
so a local emote preview is not leaked through tracking. The pose uses VRM1
normalized humanoid axes and is retargeted to the viewer's selected primary or
fallback VRM, including VRM0 rigs with different original bone axes. Expressions
use matching custom controls or supported standard-preset approximations.

These targeted signed `avatar-tracking` messages are bound to the current room,
sender identity and avatar hash. Receivers check colocation, permissions,
freshness, ordering, finite pose values, duplicate names and size limits.
Only rotations and expression weights are shared: no OSC packets, root
translations, camera data, tracking settings or animation files. Streams expire
within 750 ms and fade back to locomotion. Stop, sharing off, avatar changes,
leaving the space, disconnect, disable and module reload all release the pose.
Signing and socket backpressure drop stale poses rather than queueing them for
reconnect. Local foot-contact anchors are not transmitted.

## Hair and spring physics

Cyberdeck → Avatar → VRM → **Hair & spring physics** exposes enable/disable,
avatar colliders, stiffness, damping and gravity multipliers. These act on the
VRM's existing spring joints (including clothing/accessories), not a separate
world-physics rig. The panel reports spring/collider counts. It does not create
colliders or add springs to a model that has none.

Settings are saved per avatar content hash in profile-local module storage and
sent with appearance so current viewers apply the same multipliers. Defaults
are enabled, collisions on and 1× values. **Reset to avatar defaults** restores
the original settings and clears spring momentum. Changes use the original
authored values rather than multiplying an already-modified value, and releasing
the model restores the authored settings.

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
received poses over animation. Three independent **0–100% smoothing** sliders
apply immediately and save with the profile: **Face smoothing** filters
expressions and eye/jaw rotations; **Body tracking smoothing** filters the
other tracked joints, including head/neck; **Locomotion smoothing** adjusts
Grid's animation cross-fades and stride-speed response. It does not delay
player movement or camera input. At **0%** that filter is off; **Turn off
smoothing** sets all three to zero. Higher values soften changes but add
delay. Tracking filters span 0–300 ms; older profiles retain their existing
filter amount for both face and body. Locomotion defaults to 50%, preserving
the existing transition timing. Changing a tracking preset leaves these
amounts unchanged. Signal loss and disabled regions still fade out safely.
**Apply incoming tracking** pauses all tracking
without closing the UDP receiver. The existing locomotion-animation checkbox
still controls generated clips. **Share tracking with people in this space**
is on by default and saves to your profile. Turn it off to keep tracking local.
Viewers need a Grid core that supports tracking sharing; older clients continue
to show ordinary locomotion.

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
module can feed this mixer without implementing OSC. By default bones use
Grid's raw-bone names and the selected model's right-handed local unit
quaternions. The desktop bridge passes `{ source: 'vmc' }` as a second argument:
its quaternions have already had Unity Z reflected and are converted for the
selected VRM generation, then optionally retargeted from normalized bones.
Expressions use VRM or supported phone channel names and 0–1 weights.
The method returns false without an active local VRM or
while Presence is disabled. It grants no camera access or remote authority.

Supported messages:

| OSC address | Arguments | Behavior |
|---|---|---|
| `/VMC/Ext/Bone/Pos` | `sfffffff`: Unity bone name, XYZ position, XYZW quaternion | Converts bone axes for VRM 0/1 and applies the selected sender pose mode; position is validated but ignored to preserve body proportions and player/collision ownership |
| `/VMC/Ext/Blend/Val` | `sf`: expression name, value in 0–1 | Stages a preset or model-authored custom expression, including ARKit / Perfect Sync facial channels |
| `/VMC/Ext/Blend/Apply` | No arguments | Applies staged expressions |

**Sender bone poses** under **Tracking & locomotion mix** is saved with the
profile. **Original avatar bones** is the VMC-compatible default: use the same
VRM in sender and receiver. For senders exporting a normalized humanoid control
rig, choose **Normalized humanoid bones**. This retargets every received joint
through the model's original parent axes and rest rotation, including the
spine, upper chest, fingers, eyes and jaw. It preserves untracked animation and
does not infer the sender's mode from a moving pose. Bind axes are captured
before model placement or animation, so switching avatars uses the new rig.

Unity's handedness is converted on receipt and adapted to the loaded model:
[UniVRM reflects Z for VRM 0 and X for VRM 1](https://vrm.dev/api/coordinate/).
Unity thumb names are mapped to three-vrm's metacarpal/proximal names, and VRM0
facial preset names (Joy, Sorrow, A, Blink_L, etc.) map to three-vrm expressions
for both VRM generations.
Custom names match exactly first, with an unambiguous case-insensitive fallback
for senders that change casing (for example `eyeBlinkLeft` → `EyeBlinkLeft`).
If a custom channel is absent, common ARKit controls approximate standard VRM
expressions: jaw opening → aa, left/right blink → blinkLeft/blinkRight (or
blink), pucker/funnel → ou, smiles → happy, frowns → sad. Contributions merge
by maximum, including when the sender also sends zeroed presets. Matching
custom expressions always take precedence over approximations. Other ARKit
details still require the avatar to provide those shapes; Grid does not create
missing morph targets.
Frames support up to 128 facial expressions, so a complete 52-channel iPhone
face plus presets is accepted. Pending and active expression tables are bounded
separately; expression names are limited to 128 characters.

Pose order is locomotion mixer → received tracking → emote layer → local foot planting →
owner-authored manual FK/IK → VRM constraints and spring bones → attachment followers. Tracking
first affects the local VRM lease, including its hidden first-person body;
the mixed tracking layer is shared separately with authorized viewers in the
same space when sharing is enabled. Tracking is never saved in a space or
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
