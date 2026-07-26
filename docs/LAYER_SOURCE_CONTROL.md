# Layer & Prefab Source Control — Design Proposal

Status: **proposal / not implemented**. This document records the design
investigation for giving layers (worlds) and Prefabs real history: fork,
branch, diff, merge, review, selective apply, author attribution, revision
packaging, and per-object revert. Entry point: right-click a world (or a
Prefab card) to view and manage its history.

## Why Grid can do this unusually well

Three properties most engines lack are already load-bearing in Grid:

1. **Authored state is stable, diffable JSON.** A layer serializes as
   `{ layerInfo, components[], entities: [{id, type, data}] }`
   (`SpaceManager._persistStateNow`, `space_state.json`). Entity IDs are
   UUIDs stable across save/load; component instance IDs are stable by
   contract (`docs/OBJECT_COMPONENTS.md`). Presentation state (spin/bob,
   attachment poses) never reaches the serialized transform.
2. **Assets are content-addressed.** Every asset reference is a sha256 in a
   `hash` field; bytes live once in `blobs/<hash>`; GC harvests hashes from
   documents; the P2P file-transfer layer moves blobs between peers with
   signed share capabilities. A world revision that references assets by
   hash is automatically deduplicated and transferable.
3. **Authority and replication already have the right primitives.** Each
   personal layer has a monotonic signed `worldRevisions` counter, signed
   per-entity deltas, an owner-only whole-world replacement message
   (`world-snapshot-replaced`), and a rollback-safe
   `_replaceLayerTransaction`. Visitor edits are *requests* the owner
   validates and rebroadcasts — meaning the owner node already observes the
   author of every remote edit at the moment it is applied.

Prefabs are even further along: each definition already carries `revision`,
`authorPublicKey`, a `revisionHistory` ring of the last 20 snapshots
(`PrefabLinks.js` / `ObjectTemplateManager.js`), variants pin a
`baseDefinitionId` + `baseRevision` (a branch, in all but name), and linked
instances persist `sourceRevisions` and reconcile against them (a pull).
What is missing is the surface: browsable history, diffs, merge, and any
way to share a definition between users.

## What is missing today

- No durable edit history for layers. `UndoHistory` is a 100-entry
  in-memory command stack; `worldRevisions` is an ordering counter, not a
  log; named world saves are manual full snapshots with no lineage.
- No per-edit attribution. `data.owner` records who owns an object, not
  who changed it last or when.
- Prefab history is capped at 20 inline snapshots, is not content-
  addressed, has no diff/revert UI, and definitions never leave the
  owning profile.
- Serialized entity/component array order follows Set iteration order and
  every save rewrites `savedAt`, so naive file diffs are noisy.

## Core model: a content-addressed commit DAG over the existing blob store

Reuse `blobs/<sha256>` as the object store. Three object kinds, all
canonical JSON (sorted keys, sorted arrays, volatile fields stripped):

```
entity blob   = canonical({ id, type, data })            # one per entity
tree blob     = canonical({
                   layerInfo: { name, spaceId },          # owner tracked in commit
                   components: [componentRecord...],      # sorted by component id
                   entities: { "<entityId>": "<blobHash>", ... }  # sorted by id
                 })
commit blob   = canonical({
                   parents: ["<commitHash>", ...],        # 0 = root, 2 = merge
                   tree: "<treeHash>",
                   authorPublicKey, committedAt, message,
                   worldRevision,                          # correlate with replication
                   authors: { "<publicKey>": ["<entityId>", ...] }  # per-edit attribution
                 })
```

Per-layer refs live in a small document,
`layer_history_<key16>.json`:

```
{ version: 1,
  layers: { "<layerId>": {
    head: "<commitHash>",
    branches: { "main": "<commitHash>", "<name>": ... },
    upstream?: { ownerPublicKey, layerId, commit }   # set on fork
  } } }
```

Why per-entity blobs rather than whole-snapshot blobs:

- **Dedupe.** A 500-object world where one object moved stores one new
  entity blob + one tree + one commit. Unchanged entities share hashes
  across every commit, every branch, and every layer.
- **Diff is tree comparison.** Added/removed/changed = key-set and
  hash-inequality on two trees. No JSON diffing needed to find *what*
  changed; deep diff runs only on the changed entities for display.
- **Per-object revert is native.** Any historical entity blob can be
  re-applied as an ordinary spawn/modify delta through the existing
  authoritative broadcast path — no whole-world replace needed.

### Canonicalization rules (the part that must be exact)

- Sort object keys recursively; sort `entities` by id; sort `components`
  by component id.
- Strip volatile / machine-local fields before hashing: `savedAt`,
  `shareCapability` (prefab capture already strips this —
  `stripStaleCapabilities`), transient runtime fields excluded by
  `_shouldTrackEntity`, and anything `_entityPropertyPatch` does not
  treat as authored.
- Keep unknown fields (forward compatibility, matching the component
  normalizer's contract) — unknown-but-authored data must survive a
  commit/checkout round trip byte-identically.

### Commit triggers

- **Explicit commit** with a message (the primary flow, from the history
  UI or console `layer commit <msg>`).
- **Auto-checkpoints** (optional, default on, pruned aggressively):
  piggyback on moments the code already treats as significant — world-save
  creation, layer switch away, restore, and a debounced "N minutes of
  edits since last checkpoint". Checkpoints are ordinary commits marked
  `checkpoint: true` so the UI can collapse them.

Committing is cheap by construction: hash each live entity's canonical
form (cache hash on entity, invalidate on the same paths that call
`_schedulePersist` — the ~32 existing call sites), write only new blobs.

## Attribution

The owner node validates every visitor edit before rebroadcasting it
(`SpaceManager` layer-entity request handler), so it knows the requester's
public key at apply time. Accumulate a `pendingAuthors: Map<publicKey,
Set<entityId>>` alongside the existing dirty tracking; fold it into the
next commit's `authors` map and clear. Local edits attribute to the owner.
No wire-format change; attribution is exactly as trustworthy as the
existing signature checks.

Display resolves keys through the existing identity/friends naming.

## The operations

| Operation | Mechanism |
|---|---|
| **Fork** | Create a new layer whose head commit is the source commit; record `upstream` in refs. **Preserve entity IDs** — see ID-remap note below. Works on your own layers and on visited/network layers (fork-from-snapshot: the signed snapshot you already received when visiting). |
| **Branch** | A named ref on the same layer's DAG. Checkout = owner-only `_replaceLayerTransaction` to that commit's materialized snapshot, gated by the existing `canRestoreWorldSave` (owner + `space:restore`). |
| **Diff** | Tree compare → per-entity deep JSON diff, rendered as human-readable per-object changes (moved, component added, property changed), grouped by object with names/thumbnails, not raw JSON. |
| **Merge** | Three-way at entity granularity: `base = merge-base(ours, theirs)`. Entity changed on one side only → take it. Changed on both → conflict, resolved per-entity (pick ours/theirs) with an optional per-field view. Deleted vs modified → conflict. Result is a new tree + merge commit; applying it to the live world is one owner-only replace transaction. |
| **Review / apply selected changes** | A diff where each changed entity has a checkbox; "apply selected" materializes a partial tree and applies only those entities as ordinary deltas. This is also the *proposal* flow: a visitor or friend packages a branch (below), the owner opens it against their head, reviews, and applies all or part. Authority never moves — only the owner commits to the live layer. |
| **Revert one object / component** | From any commit: restore that entity blob (or just one component record within it) as a modify/spawn delta. |
| **Revert world to commit** | Existing restore path (`_replaceLayerTransaction` + `world-snapshot-replaced` broadcast), then a new commit whose parent is head (git-revert semantics — history moves forward, never rewrites). |
| **Package a revision** | Extend the portable world-save format: `.grid-save` gains optional `history` (commit chain) and `baseCommit`. Assets stay hash references; the receiver fetches missing blobs over the existing P2P transfer with share capabilities. A packaged *branch* (commits since `baseCommit`) is the review-request artifact. |

### The ID-remap trap

`_remapWorldSnapshotIds` gives restored snapshots fresh UUIDs because
entity IDs are global across loaded layers. Blind remapping destroys
lineage — a fork whose IDs were rewritten can never be merged back,
because entity matching is by ID. Rules:

- Fork/checkout must keep original IDs, remapping **only on live
  collision**, and must persist the remap table in the fork's ref entry so
  merge can translate back.
- Merge-base computation always runs in original-ID space.

This is the single most important deviation from the current restore path.

## Prefab source control

Same object store, same commit shape, smaller trees (a prefab definition
is already one canonical-izable JSON document; its assets are already
hash references; capture already strips capabilities and verifies blobs
are held locally).

1. **Replace the 20-snapshot ring with commits.** `revisionHistory`
   becomes a commit chain in the blob store; `revision` maps 1:1 to a
   commit. Unlimited history, deduplicated, diffable. Keep writing the
   ring for one release as the rollback-compatibility projection, exactly
   like the existing dual `templates`/`prefabs` payload.
2. **Variants become branches.** `variant.baseDefinitionId + baseRevision`
   already pins a merge base. "Update variant from base" is a three-way
   merge of (base@baseRevision, base@head, variant) over the definition's
   node/override structure — today this is manual re-creation; with a
   base commit it is a real merge with per-node conflict resolution.
3. **Linked-instance reconcile becomes pull.** Instances already persist
   `sourceRevisions`; showing "what changed between the revision you have
   and head" before Apply is just a definition diff.
4. **Sharing and publish/pull** (the new capability): a definition
   packaged at a pinned commit — `{ definition, commit, authorPublicKey,
   signature }`, signed over the content hash like share capabilities are
   today. The importer stores it with `upstream = { authorPublicKey,
   definitionId, commit }`. Receiving a newer publish (or fetching one
   from a peer) enables diff-and-pull. Imported definitions remain
   read-only against upstream (authority stays with
   `_assertDefinitionAuthority`); "make editable copy" forks with lineage
   preserved, so later upstream updates can still be merged in.

## UI

- **Right-click a world**: add `contextmenu` listeners on `.sm-layer-item`
  rows in SpaceMap (`_renderLocalMapTab`, `_renderLayersTab`,
  `_renderNetworkMapTab`) and on world-save cards, building items through
  the shared `ui.api.showContextMenu`. Menu: `History…`, `Commit…`,
  `Branches ▸` (switch/create), `Fork`, `Package revision…`,
  `Revert ▸` (recent commits). Network rows get `Fork` + `History…`
  (read-only, from the visited snapshot lineage the owner advertises).
- **History window**: `windowManager.registerKind('layer-history', …)`
  following SpaceMap's own registration pattern. Left: commit list
  (branch picker, checkpoint collapsing, author avatars from `authors`).
  Right: diff of selected commit(s) with per-object rows, checkboxes for
  selective apply, and per-object revert buttons. Same window hosts merge
  conflict resolution and review of a received package.
- **Prefabs pane**: per-card `History…` and, on variants,
  `Update from base…`; linked-instance context menu's existing
  inspect/Apply/Revert gains "show diff" backed by definition commits.
- Events: emit a `layer:history-changed` family; SpaceMap's `_refreshAll`
  subscription pattern picks it up.
- Permission surface: history *viewing* for visitors follows layer access
  (Viewer+); commit/branch/checkout/merge-apply are owner-only; selective
  apply of a proposal is owner-only. Blocked users see nothing new.

## Storage, GC, and scope guards

- **GC keep-set**: history refs and commit/tree/entity blobs must be
  reachable-or-kept. Server-side GC scans all of `DATA_DIR` documents;
  renderer-side `FileManager` scans an explicit file list — add
  `layer_history_*.json` there, and make the keep-set walk refs →
  commits → trees → entity blobs → asset hashes (`_collectHashesDeep`
  already harvests any 64-hex `hash` field, so trees/commits stored with
  `hash`-named fields are half-covered; the walk just needs to load the
  referenced blobs). Unreferenced commit objects (deleted branches,
  pruned checkpoints) become collectible.
- **Growth control**: collapse/prune auto-checkpoints (keep last N +
  daily), and entity-blob dedupe does the heavy lifting. No pack format
  needed initially; blobs are small JSON.
- **Out of scope for v1**: Plaza (`-1`) — unsigned, machine-scoped,
  multi-writer; and visiting layers (`-2`) except as fork *sources*.
  History is a personal-layer (id ≥ 0) and prefab feature first.
- **Identity scoping**: `layer_history_<key16>.json` follows the existing
  `IDENTITY_SCOPED_DOCUMENT` convention and profile prefixing.

## Phasing

1. **Commits + history browsing.** Canonicalizer (with round-trip test),
   commit/tree/entity blob writer, refs doc, explicit commit +
   auto-checkpoints, right-click → History window (list + snapshot
   restore via existing transaction). Attribution accumulation lands here
   (it is cheap and retrofitting it later loses data forever).
2. **Diff + selective/per-object revert.** Tree diff, per-object diff
   rendering, apply-selected, revert-one-object/component.
3. **Fork + branches + packaging.** ID-preserving fork with remap table,
   branch refs + checkout, `.grid-save` history extension, fork from
   network layers.
4. **Merge + review.** Merge-base, three-way entity merge, conflict UI,
   packaged-branch proposal flow (visitor proposes → owner reviews →
   selective apply).
5. **Prefab parity.** Commit-backed revision history (with legacy ring
   projection), variant merge-from-base, instance pull diffs, signed
   publish/pull between peers.

Each phase is independently shippable and independently useful; phase 1
alone already beats named world saves (automatic, deduplicated, attributed,
per-object recoverable).
