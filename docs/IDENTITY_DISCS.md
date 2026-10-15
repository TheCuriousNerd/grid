# Identity Discs

**Status: current runtime.** This describes what is implemented. The identity
disc is the default avatar: a hovering disc that stands for a user wherever
their presence is shown — in the world, and as a small likeness in the
Cyberdeck and rosters.

A disc comes in one of two formats. They are not versions of each other in the
sense of one replacing the other: both are supported indefinitely.

New full and guest profiles start with a composed design generated from their
public key (the builder's first **From your key** design, with its generated
motion speed). The design is saved in the profile at creation and stays editable
in the builder. Existing profiles, imported backups, and guest upgrades retain
their saved disc; an existing profile without one keeps the classic Relay
fallback. This default lives in the profile gate, so updating it in a packaged
app requires an application rebuild rather than only a core-image update.

Cyberdeck's Identity Disk tab keeps the builder entry visible and puts the older
pattern gallery, effects, materials, saved-disc controls, animation, and identity
glow controls inside a collapsed **Legacy disc settings** disclosure. The builder
provides the corresponding editing controls for composed designs.

The Cyberdeck's main disc preview shares the builder's `DiscPreview3D` renderer
and real `AvatarEntity`, so materials, depth, and motion agree. It allocates a
renderer only while the Identity Disk tab is selected and disposes it on tab
changes or window teardown. SVG remains the fallback without WebGL and the
lightweight renderer for gallery thumbnails and rosters.

| | Classic (legacy) | Composed |
| --- | --- | --- |
| What it is | One of sixteen catalog patterns plus a few dials | A stack of layers the user authored |
| Stored as | Thirteen scalars | The same thirteen scalars plus `v: 2` and a `design` |
| Drawn by | Every build of Grid that has drawn discs | Builds from this format onward |
| Edited in | Cyberdeck → Avatar → Identity Disk, or the builder | The Identity Disk Builder |

## Classic discs are frozen

A classic disc is exactly these fields, and normalizes to exactly these keys:

```text
style  body  accent  marker  detail  motion  motionStyle
reverse  bob  markerAlpha  effect  glow  variant
```

`normalizeAvatarDisc()` returns nothing else for a classic disc, the catalog in
`src/core/avatarDisc.js` builds its layers the way it always has, and the world
and preview renderers take the paths that have always drawn them. A test
(`classic discs are byte-for-byte what they were before composed discs
existed`) hashes the normalized disc, the layer descriptors, and the animated
preview markup for every pattern × effect × motion style × three detail levels
and compares the result with a digest recorded from the implementation that
predates composed discs. If that test fails, a classic disc changed.

The `signature` pattern is still derived from the owner's public key and is
still never transmitted; see the avatar-disc notes in `AGENTS.md`.

## Composed discs

A composed disc carries a `design`:

```js
{
  // ...the thirteen classic fields...
  v: 2,
  design: {
    layers:  [ { kind, ...shape, role, opacity, ...look, ...motion, ...space } ],
    palette: [ '#rrggbb' | null, ... ],   // up to 4 slots, optional
    shell:   { sides, rotation, thickness, rim, hole, face, faceOpacity, finish, edge },
    marker:  { shape, size, radius, lift },
    effects: [ { id, glow, role? } ]      // up to 3
  }
}
```

The schema, every limit, and the per-kind parameter specs live in
`src/core/avatarDiscDesign.js`. One spec per parameter drives three things: how
an untrusted value is normalized, what is read when it is absent, and which
control the builder draws — so the editor cannot offer a value the format would
clamp away.

**Layers** (up to 16) come in these kinds:

| Group | Kinds |
| --- | --- |
| Bands | `ring`, `segments`, `arcset` (arcs placed one by one) |
| Marks | `dots`, `dotset` (dots placed one by one), `spokes`, `chevrons`, `lattice` |
| Shapes | `core`, `polygon`, `star`, `wave`, `spiral` |
| Text | `glyphs` — characters around a circle, typed or a fingerprint of the owner's key |

Every layer also has:

- **Look** — a color `role`, `opacity`, `blend` (normal or additive), and a
  soft `glow` aura.
- **Motion** — `spin` relative to the disc speed, an optional `manner` of its
  own (the five classic motion styles), and a `pulse` with a `tempo`.
- **Space** — `lift` off the face, `float` (bobbing), `tilt` with a `heading`,
  `orbit` (precession about the disc axis), and a center offset.

**Color roles.** `primary` is the profile's identity color and `accent` the
disc's secondary glow — the two the classic patterns use — and `c1`..`c4` are
the design's palette. An unset palette slot is derived from the identity color,
so recoloring an identity carries its disc with it.
`resolveAvatarDiscColors()` is the one place roles become colors.

**Shell, marker, effects.** Every shell and marker default reproduces the
classic body and dot exactly, which is why a design that never touches them
keeps them. A composed disc stacks up to three effects, each optionally in a
color of its own; `motes`, `underglow`, and `crown` exist only for composed
discs.

**Bounds.** A design is plain JSON in which every number is clamped and
rounded, every choice comes from a closed list, text is stripped of control and
format characters, and the serialized size is capped at
`MAX_DISC_DESIGN_CHARS` (topmost layers are dropped first). Normalizing is a
fixed point. A field that does nothing in its configuration is not written, so
two designs that look the same serialize the same.

## Compatibility with older builds

The classic fields travel with every composed disc, and that is the whole
story: a build that predates composed discs reads the fields it knows, ignores
`v`, `design`, and `dh`, and draws the classic pattern in the user's colors.
`syncClassicFallback()` keeps that fallback sensible — `style` is whatever the
author left it as, and `effect`/`glow` follow the first of the design's effects
that the classic catalog also has. The builder's Library tab shows what older
builds will draw and lets the author pick the pattern.

Running an older core against a profile that holds a composed disc does not
destroy the design: the session profile is read from the vault payload, and
older code rewrites the disc there only when the user edits their disc in that
build.

## On the wire

A design is a kilobyte or two — fine to send when it changes, wasteful to
repeat on every appearance heartbeat. `PresenceManager` therefore sends a
composed disc in two forms:

- **Complete** — on a change, when a peer joins, and after a reconnect: the
  disc with its `design` plus `dh`, a short digest of the design.
- **Reference** — on a bare heartbeat: the classic fields, `v`, and `dh`.

A receiver that already holds the design for that digest reattaches it. One
that does not broadcasts `presence-design-request` naming the owner's short key
and the digest, and the owner answers with a complete broadcast, rate limited
on both sides. Until the body arrives a receiver keeps whatever composed disc
that peer already had, or the classic fallback if it had none.

Things that hold this together:

- `dh` is a wire detail. It is attached on send and stripped on receive, and is
  never part of a stored or rendered disc.
- The receiver keys its cache by the **sender's** digest. Recomputing it would
  disagree whenever two builds normalize differently, and the mismatch would
  have it asking for that design forever.
- A classic disc is never wrapped: no digest, no `v`, nothing a peer has not
  always received.
- The whole disc fits the server's 8192-character cap for a roster entry.

## Rendering

Composed layers lower into **shapes** — strips, fans, polygons, and glyph runs
in disc-plane coordinates (`lowerAvatarDiscDesign()`). Both renderers consume
those shapes, so a new kind is one lowering function, not a drawing routine per
renderer.

- **World** (`AvatarEntity`). Shapes that share a color and an opacity are
  merged into one geometry, so a sixty-tick gauge ring is one draw call. The
  budget is therefore counted in triangles (`MAX_AVATAR_DISC_TRIANGLES` per
  face, trimmed deterministically) rather than in the classic per-mark
  primitives. Layers on the face are mirrored onto the underside with it;
  layers that are lifted, tilted, or floating are objects in the room and are
  not. Glyph rings are drawn once into a texture.
- **Preview** (`src/core/avatarDiscSvg.js`). A layer is drawn flat and placed
  with one affine matrix, so spin is animated inside the projection. Orbit
  cannot be a nested rotation — a tilted plane changes shape as it swings — so
  the animated preview samples the layer's matrix round one cycle into CSS
  keyframes. A design
  that reaches past the frame is shrunk to fit rather than cropped.

`setAvatarDisc()` still classifies a change before acting: motion fields are
read live, colors and a palette-only design change retint, and anything else
rebuilds while carrying layer phases across.

## The Identity Disk Builder

`core.ui.api.openDiscBuilder(tab?)`, or the button on Cyberdeck → Avatar →
Identity Disk. It is a managed window (`disc-builder`) with private placement.

- **A draft, then Apply.** The builder edits a draft and publishes nothing
  until Apply, so peers do not watch a disc flicker through every slider
  position. Apply waits for the profile vault and index to finish saving;
  a failed save reports the error and keeps the draft available to retry.
  The draft has its own undo history (a whole drag is one step),
  survives closing the window and reloading, and follows profile edits made
  elsewhere while it is clean.
- **The stage is a real disc.** The preview holds an actual `AvatarEntity` in a
  private scene, so what turns in the stage is mesh for mesh what the room
  sees. Without WebGL it falls back to the SVG likeness.
- **Start** offers designs generated from the user's key, authored templates,
  and the classic patterns. **Layers**, **Body**, **Colors**, **Effects**, and
  **Motion** edit the design; the first edit that needs one opens a classic
  disc as layers in a single undo step. **Library** holds saved discs (shared
  with the Cyberdeck), disc codes for sharing, and the older-builds fallback.
- **Opening a classic disc as layers** (`discDesignFromClassic()`) keeps every
  mark where it was. Evenly spaced layers become parametric ones; only
  irregular placement falls back to free arcs and dots.
- **Generated designs** (`generateSignatureDesign()`) run once on the owner's
  machine and produce ordinary authored data, so — unlike the classic
  `signature` pattern — the generator may change without changing anyone's
  existing disc.

Picking a classic pattern in the Cyberdeck while a custom design is worn
replaces the design, and keeps it under Saved discs as "Last custom design".

## Files and tests

| File | Owns |
| --- | --- |
| `src/core/avatarDisc.js` | Classic catalog, disc normalization, layer building |
| `src/core/avatarDiscDesign.js` | Design schema, normalization, shapes, digest |
| `src/core/avatarDiscTemplates.js` | Classic → layers, templates, the key-seeded generator |
| `src/core/avatarDiscSvg.js` | Preview markup for both formats |
| `src/modules/core/presence/entities/AvatarEntity.js` | World rendering |
| `src/modules/core/presence/PresenceManager.js` | Digest, reference heartbeat, body request |
| `src/modules/core/ui/DiscBuilder*.js`, `DiscPreview3D.js`, `DiscPresets.js` | The builder |

`npm run test:avatars` runs `test/avatar-disc-design.test.mjs` and
`test/disc-builder.test.mjs`; the Cyberdeck's disc tab is covered by
`npm run test:inventory`.
