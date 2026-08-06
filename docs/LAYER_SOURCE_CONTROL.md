# Layer & Prefab Source Control

Status: **Phases 1-2 implemented; phases 3-5 are design**. Personal layers have
a durable, browsable commit history with semantic diffs, selective apply, and
per-object/per-component revert. Fork, branch, merge, packaging, and Prefab
parity remain designed but unbuilt, and are marked as such below.

Tracking issue: [#251](https://github.com/TheCuriousNerd/grid/issues/251). The
original investigation lives in the closed draft PR #200.

## Why Grid can do this

Three properties most engines lack are already load-bearing here:

1. **Authored state is stable, diffable JSON.** A layer serializes as
   `{ layerInfo, components[], entities: [{id, type, data}] }`
   (`SpaceManager._persistStateNow`, `space_state.json`). Entity IDs are UUIDs
   stable across save/load, and component instance IDs are stable by contract
   (`docs/OBJECT_COMPONENTS.md`). Presentation state (spin/bob, attachment
   poses) never reaches the serialized transform.
2. **Assets are content-addressed.** Every asset reference is a sha256 in a
   `hash` field, bytes live once in `blobs/<hash>`, GC harvests hashes from
   documents, and the P2P file-transfer layer moves blobs between peers.
3. **Authority and replication already have the right primitives.** Each
   personal layer has a monotonic signed `worldRevisions` counter, signed
   per-entity deltas, an owner-only whole-world replacement
   (`world-snapshot-replaced`), and a rollback-safe `_replaceLayerTransaction`.
   The owner node validates every visitor edit before rebroadcasting it, so it
   already observes the author of every remote change at the moment it applies.

## What is implemented (Phase 1)

A content-addressed commit DAG over the existing blob store, plus the UI to
browse it.

### Object model

Three object kinds, all canonical JSON (`spaces/LayerHistory.js`), each stored
in `blobs/<sha256-of-its-own-canonical-bytes>`:

```
entity blob = canonical({ id, type, data })              # one per entity
tree blob   = canonical({ version, layerInfo: { name, spaceId },
                          components: [...],             # space-level, authored order
                          entities: { "<entityId>": "<blobHash>" } })
commit blob = canonical({ version, parents: ["<commitHash>", ...],
                          tree, authorPublicKey, committedAt, message,
                          worldRevision,
                          authors: { "<publicKey>": ["<entityId>", ...] },
                          checkpoint?: true })
```

Per-entity blobs are what make this cheap: an unchanged object keeps its hash
across every commit, so a commit writes only what changed (verified in
`test/layer-history.test.mjs`), and finding what changed is a tree comparison
rather than a JSON diff.

### Canonicalization rules

These decide the bytes that are hashed, so they are exact and tested:

- The **complete persisted authored payload** is canonicalized. The wire-level
  replication allow-list (`_entityPropertyPatch`) is not the persistence schema
  and is deliberately not used as a filter — it would drop authored fields from
  history and resurrect them as changes on the next commit.
- Only `VOLATILE_FIELDS` are stripped, and that list is explicit rather than
  inferred. It currently holds one entry: `shareCapability`, a signed,
  space-bound, expiring grant to fetch blob bytes from this node. Prefab
  capture strips it for the same reason.
- **Object keys are sorted; array order is preserved.** Component, action, and
  waypoint order can change behavior, so an array is authored data. The entity
  map is an object keyed by entity id precisely so it can be sorted.
- Unknown authored fields survive a commit/checkout round trip unchanged, which
  matches the component normalizer's forward-compatibility contract.
- Entity *order* in a materialized snapshot is normalized to id order. It is
  not authored data: the live snapshot's order comes from Set iteration.

### Refs

Per identity, in `layer_history_<key16>.json`:

```
{ version: 1, historyVersion: 1,
  layers: { "<layerId>": { head, branch, detached, branches: { main: hash } } },
  retain: [{ hash }, ...] }
```

The symbolic current branch is persisted, and a detached head is represented
explicitly (`detached: true`, `branch: null`) rather than inferred from a
missing field.

`retain` is the retention root, and it is why history survives blob GC. Blob GC
harvests sha256-shaped `hash` fields from persisted documents — on this client
and on the server, which unions every stored document before deleting anything
— and nothing else on the machine references a history object. So the document
carries the full reachable closure: commits, trees, entity blobs, and the
assets those entities reference. `core.spaces` also registers a
`files:gc-keep` contributor that adds the same set from live state, covering
the window between a commit's blob writes and its ref write, and **vetoes the
whole GC pass** if the refs document could not be read — unread history must
not read as absent. Dropping a layer's history recomputes the closure with a
full walk, which is what lets unreachable objects become collectible again.

### Operations

| Operation | Where |
|---|---|
| Commit | `spaces.api.commitLayer(layerId, { message })`, `layer commit`, the history window |
| Checkpoint | Automatic on world-save creation; an ordinary commit flagged `checkpoint` |
| History | `spaces.api.listLayerCommits(layerId)`, `layer history`, the history window |
| Change summary | `spaces.api.summarizeLayerCommit(hash)` — added/removed/changed objects plus space-component and layer-metadata flags |
| Semantic diff | `spaces.api.diffLayerCommit(hash, base?)` and `diffLayerAgainstCommit(layerId, hash)`, `layer diff`, the window's Show changes |
| Apply selected | `spaces.api.applyLayerCommitObjects(layerId, hash, ids)`, `layer apply`, the window's checkboxes |
| Revert one component | `spaces.api.restoreLayerObjectComponent(layerId, hash, entityId, componentId)`, the window's Revert component |
| Revert whole world | `spaces.api.revertLayerToCommit(layerId, hash)`, `layer revert <id> <commit> --yes` |

Committing is owner-only and identity scoped: only the owner of a personal
layer records its history. The Plaza, visited layers, and network layers are
out of scope. Reverting, applying, and per-component revert are restricted
exactly as restoring a world save is — the active layer's owner, holding
`space:restore`.

### Diff and selective apply (Phase 2)

`spaces/LayerHistoryDiff.js` turns a hash difference into words a reviewer can
act on. It is pure and unit tested; loading the blobs behind a changed hash is
the store's job and rendering is the window's.

- A changed transform is **one** change ("Moved"), not nine scalar rows.
- Components are matched by their stable component id rather than by array
  position, so a pure reorder is reported as its own change instead of as every
  component having moved.
- Property trees diff to dotted leaf paths (`color.r`), bounded in depth and
  count — a diff is read, not replayed.
- Arrays compare whole, because authored order is content.

A live diff is computed in the direction the reader acts in: `added` are
objects applying would bring back, `removed` are ones it would delete,
`changed` are ones it would overwrite. That is what makes a checkbox next to a
row mean what it says. Building the live tree hashes the world but writes
nothing.

**Applying is per-object, not per-world.** Each selected object is applied as an
ordinary signed `layer-entity` delta through the same path an owner's own edit
takes — visitors do not receive a whole-world replacement because one object
changed. A restored object is *replaced* (remove + spawn with the stored
record) rather than property-patched, because `_applyEntityPropertyPatch` is
the replication allow-list and a historical object must come back with the
complete authored payload it was stored with. Reverting one component merges
that single record into the live object and replaces it the same way,
reinserting at the position it held in the commit when it is missing locally.

Selective apply and component revert each record their own forward commit, and
refuse an object that is currently loaded in another layer rather than
duplicating an ID.

### Correctness properties this implementation holds to

- **One atomic capture.** The snapshot, world revision, and attribution set are
  read synchronously before any hashing or storage await, so a world that keeps
  being edited during the write cannot contribute half of one state and half of
  another.
- **Objects before refs.** Every blob is written before any ref moves, so a
  crash leaves unreferenced (collectible) blobs rather than a ref into nothing.
- **Attribution clears only after refs are durable.** An edit that lands while
  a commit is being written stays pending for the next commit rather than being
  folded into one that predates it.
- **Reverts use the complete authoritative sequence.** `_applyAuthoritativeSnapshot`
  is the single path for whole-world replacement: rollback-safe replace, world
  revision advance, signed `world-snapshot-replaced` broadcast, deferred-delta
  flush, then `world:replaced`. World-save restore and history revert both go
  through it; `_replaceLayerTransaction` alone would leave visitors on a stale
  world.
- **History moves forward.** A revert records the reverted state as a new commit
  whose parent is the head it replaced (git-revert semantics). Nothing recorded
  is rewritten or dropped.
- **ID collisions are refused, not remapped.** Entity IDs are global across
  loaded layers. If an object in the target commit is currently live in a
  different layer, the revert is refused rather than silently rewriting IDs —
  blind remapping is what would destroy lineage for the fork/merge work below.

### Attribution

The owner node validates every visitor edit before rebroadcasting it, so it
knows the requester's public key at apply time. `SpaceManager` accumulates a
per-layer `entityId -> publicKey` map (last writer wins) from two funnels:
`_broadcastEntityDelta` for the owner's own edits, and the layer-entity request
handler for visitors'. It is folded into the next commit's `authors` map and
cleared once that commit's refs are durable. Space-level component edits use
the reserved id `space:components`, which cannot collide with an entity UUID.
No wire-format change: attribution is exactly as trustworthy as the existing
signature checks.

### UI

`core.ui` registers the managed `layer-history` window kind. Space Map →
Layers has a clock button per row; `core.ui.api.openLayerHistory(layerId)` is
the programmatic entry point. The window shows the branch and head, a commit
box, and the commit list with author, relative time, checkpoint badge,
non-committer contributors, a change summary, and a two-click Revert. The
layer id lives in the window's serializable params, so a copy placed in 3D and
a reload both come back pointing at the same layer.

## Not implemented yet

The phases below are unchanged design from #251. They are listed here so the
gap between this document and the runtime stays explicit.

**Phase 3 — fork, branches, packaging.** Named branch creation/checkout on the
existing refs schema. ID-preserving forks that remap only live collisions and
persist the remap table (merge-base computation must run in original-ID space,
so blind remapping is not an option). Portable signed history envelopes:
offline packages must cryptographically authenticate authorship, since a
content hash alone does not prove who authored it, and packaged component or
module assets need embedded bytes or a signed package-specific transfer
capability the upload path accepts — existing source-space-bound share
capabilities are insufficient once stripped from canonical history.

**Phase 4 — merge and review.** Merge-base, three-way merge across entities,
space-level components, and mutable tree metadata (not only entity hashes),
explicit conflict handling, and packaged-proposal review where only the layer
owner applies to the live layer.

**Phase 5 — Prefab parity.** Prefabs already have revisions, author keys, a
20-snapshot history ring, variant base revisions, and linked-instance source
revisions. Parity means commit-backed definition history with a
rollback-compatible projection of the ring, variants as branches with
merge-from-base, linked-instance reconcile presented as a pull diff, and signed
publish/pull between users.

**Auto-checkpoint retention.** Checkpoints currently piggyback only on
world-save creation, which the user initiates, so growth is bounded by explicit
action. Broader triggers (layer switch, debounced edit windows) need a pruning
and retention policy first.

## Where the code lives

| File | Role |
|---|---|
| `src/modules/core/spaces/LayerHistory.js` | Canonical form, hashing, object shapes, tree comparison |
| `src/modules/core/spaces/LayerHistoryDiff.js` | Semantic object/component/property diffs (pure) |
| `src/modules/core/spaces/LayerHistoryStore.js` | Blob-backed object store, refs document, commit writer, diffs, materialize, retention |
| `src/modules/core/spaces/SpaceManager.js` | Attribution, commit/revert operations, the authoritative snapshot path |
| `src/modules/core/spaces/index.js` | `core.spaces` API, `layer` console subcommands, `files:gc-keep` contributor |
| `src/modules/core/ui/LayerHistoryWindow.js` | The managed `layer-history` window |
| `test/layer-history.test.mjs` | `npm run test:spaces` |
