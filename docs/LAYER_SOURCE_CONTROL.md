# Layer & Prefab Source Control

Status: **Implemented**, phases 1-5, and labelled **Preview** in the history
window, the backup dialog, and Help. The label is for people; the stored format
already follows the compatibility rules below. Personal layers have a durable, browsable
commit history with semantic diffs, selective apply, per-object/per-component
revert, branches, ID-preserving forks, portable signed packages, and three-way
merge with explicit conflicts. Prefab definitions have commit-backed history on
the same object store, with the twenty-snapshot ring kept as the
rollback-compatible projection, variant merge-from-base, linked-instance pull
diffs, and signed publish/pull.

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
                                                         # or groups, see below
commit blob = canonical({ version, kind, history, parents: ["<commitHash>", ...],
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

### Compatibility

History has to outlive the build that wrote it, in both directions.

- **The commit envelope is fixed.** `parents`, `tree`, `authorPublicKey`,
  `committedAt`, `message`, `kind`, and `history` may never move or change type,
  so any build can list versions it cannot open. `kind` is `world` or `prefab`;
  `history` is the id of the history a version was recorded in, because layer
  numbers are reused.
- **Optional additions need nothing.** Unknown fields are kept wherever they
  appear, in objects and in the index, and written back unchanged.
- **Additions an older build would misread are named** in that object's
  `needs: ["feature"]`. A build that adds one lists the name in
  `SUPPORTED_HISTORY_FEATURES` and never removes it.

`spaces.api.inspectLayerCommitAccess(hash)` says what this build can do with a
version:

| Level | Meaning | Allowed |
|---|---|---|
| `full` | Everything is understood | Everything |
| `view` | Some components are newer than the installed ones | Compare, open as a new layer (newer parts are kept as they are), bring back objects that have none. Not replacing the world |
| `view` with `unreadable` | The stored bytes of the listed objects are absent or damaged | Compare and bring back the other objects. Not replacing the world or opening as a new layer |
| `timeline` | The version's layout is newer | Listing: message, author, time |
| `missing` | Bytes are absent or damaged | Nothing |

An unreadable version is never presented as an empty world, and an unreadable
object is never taken for a deleted one: `readEntityAt()` returns null only when
the version did not contain the object, and throws otherwise. An index written by
a newer build makes the whole store view-only here: nothing is written over it,
and blob GC is vetoed.

### Long object lists

A tree with more than 32 objects names `groups` instead of `entities`: a list of
hashes of `{ version, entities }` objects. Cuts fall after ids whose hash ends in
zeros, so they depend only on which ids are present. Equal worlds still hash
equally, and one edit rewrites one group. Read trees through
`LayerHistoryStore.readTree()`, which puts them back together and returns null if
any part is missing.

### Index

Per identity, in `layer_versions_<key16>.json` (Prefabs: their own prefix):

```
{ format: "grid-history-index", version: 1, needs?: [...],
  layers: { "<layerId>": { id, head, branch, detached, branches: { main: hash },
                           checkpoints: [{ commit, createdAt, automatic }],
                           upstream: { ownerPublicKey, layerId, commit } | null,
                           remap: { "<originalId>": "<localId>" } | null } },
  incoming: [{ head, label, importedAt, sourceOwnerPublicKey, sourceLayerId,
               importId?, branch? }],
  shallow: ["<commitHash>", ...],
  segments: [0, 3] }
```

and beside it, one `layer_versions_<key16>_s<n>.json` per named segment:

```
{ format: "grid-history-segment", version: 1,
  retain: [{ hash }, ...],
  signatures: { "<commitHash>": "<authorSignatureHex>" } }
```

The symbolic current branch is persisted, and a detached head is represented
explicitly (`detached: true`, `branch: null`) rather than inferred from a
missing field. `upstream` and `remap` are fork lineage; `incoming` is the
imported-proposal review queue, which is also a retention root; `shallow` names
ancestors an incremental package deliberately left out, so the retention walk
stops there instead of reading their absence as corruption — plain strings, not
`{ hash }` records, precisely so blob GC does not try to keep them alive.

`retain` is why history survives blob GC. Blob GC harvests sha256-shaped `hash`
fields from persisted documents — on this client and on the server, which unions
every stored document before deleting anything — and nothing else on the machine
references a history object. So the segments together carry the full reachable
closure: commits, trees, groups, entity blobs, and the assets those entities
reference. `core.spaces` also registers a `files:gc-keep` contributor that adds
the same set from live state, and **vetoes the whole GC pass** if the index or
any segment could not be read, or is newer than this build.

Segments exist so that recording a version does not rewrite the whole list. New
entries go to the last one until it holds 256; eight of one size merge into one
of the next. Segments are written before the index that names them, and a
replaced one is blanked afterwards, so a crash can only list too much. Dropping
history recomputes the closure into one new segment.

Deleting a layer or Prefab moves its history to Trash with it. The Trash payload
holds `{ entry, retain, signatures }`: the refs, every object they reach, and the
authors' signatures, so the objects survive blob GC while only Trash names them.
Restoring puts all of it back under the same history id; deleting the Trash item,
or its 30 days ending, lets the objects go. The delete is saved before the refs
are dropped, and a restore saves the refs before the layer, so a crash can only
leave history listed twice. Damaged history does not block a delete. History
written by a newer build is left in its own document throughout.

Files named `layer_history_*` and `prefab_history_*` come from an unreleased
draft of this format. They are not read or changed.

### Checkpoints

A checkpoint is a version recorded automatically: when a world save is made, and
before a restore or branch switch replaces unrecorded work. It hangs off the head
it was taken from without moving it, so the branch holds only what a person
recorded. Past 30 automatic ones the oldest are dropped back to 20;
`keepLayerCheckpoint` exempts one.

### Git repositories

`spaces.api.exportLayerHistoryRepository(layerId)` (window: **Back up…**) and
`inventory.api.exportPrefabRepository(prefabId)` (Prefab menu: **Back Up…**)
return `{ bytes, filename, summary }`: a zip holding an ordinary Git repository
with every branch, ready to commit to or push. `HistoryGit.js` does the
conversion and `GitFormat.js` reads and writes Git's files; neither needs Git
installed.

```
grid.json, README.md, .gitattributes     the same in every version
world.json or prefab.json                name, space, world-level components
objects/<xx>/<id>.json                   one readable file per object
assets/<sha256>.<ext>                    attached files
```

What Git has no place for travels in commit-message trailers (`Grid-Version`,
`Grid-Meta`, `Grid-Signature`), not in a file, because a file that every version
changes would conflict on every Git merge.

- **Exports are deterministic**, so a later one continues an earlier one. The
  layout, the constant files, and the trailers are therefore frozen;
  `test/fixtures/history/` pins the resulting Git ids. The exception is an
  attached file that was missing during one export and present in the next.
- **Reading back rebuilds and compares hashes.** A match is the original
  version, and keeps its author only if the signature verifies. Anything edited
  or merged in Git becomes a new, unsigned version that continues from the one it
  was made on and is marked as made in Git. A step that cannot be read is left
  out and counted. Exporting such a version again gives it a new Git id.
- **Grid stops at the file.** Uploading it is deliberately out of scope: no
  sign-in or push belongs in core. People use Git or GitHub Desktop, and
  an unrestricted module that wants to upload backups can build on the two export
  calls above (sandboxed modules cannot reach them).
- **Any Git service works** (GitHub, Gitea, Forgejo, GitLab, a bare folder): the
  zip is an ordinary SHA-1 repository that passes the checks servers run on
  arrival. A server repository created with SHA-256 ids cannot take it, and Grid
  says it cannot read a clone of one. A repository created with a README refuses
  the first push, as with any existing project. Checked against Gitea 28.5 and
  GitHub.
- **Current version only** (`{ currentOnly: true }`) leaves out earlier versions,
  other branches, and deleted objects. It is the same layout and the same Grid
  version, id and signature included, so changes made to it elsewhere can be
  merged back. Its Git commit has no parents, so it cannot be pushed over a full
  backup or an earlier current-only one; the dialog says to use a new repository,
  and the folder is named `<name>-current` so the two do not unzip into each
  other. The version's message, author keys, and the ids of the versions before
  it do remain.
- **Import accepts** a zipped clone (loose or packed, any branches) and a site's
  "Download ZIP", which has only the latest files. It lands in the review queue
  like a package. **Open as new layer** brings all its branches, unless the
  original objects are still loaded: their ids then have to change, so the copy
  starts a history of its own.
- **A file that is too large leaves a plain-text note**, never a Git LFS pointer.
  A pointer promises a file the server was never sent, and a server that checks
  for that can refuse the whole push.
- **Left out, and listed before saving:** files whose bytes are not on this
  computer, files over 50 MiB (GitHub refuses 100) or past 200 MiB in total, and
  checkpoints.
- **A shortened history never shortens one that is here.** Versions an import
  stops at are listed in `shallow` only while this computer does not have them.
  They leave the list when they arrive or return from Trash; otherwise cleanup
  would stop protecting everything before them.
- **A full backup reveals the past.** The dialog says so before saving: deleted
  objects, messages, and authors' public keys are in it.

### Operations

| Operation | Where |
|---|---|
| Commit | `spaces.api.commitLayer(layerId, { message })`, `layer commit`, the history window |
| Checkpoint | Automatic; `spaces.api.listLayerCheckpoints/keepLayerCheckpoint/deleteLayerCheckpoint`, the window's Keep and Delete |
| What can be opened | `spaces.api.inspectLayerCommitAccess(hash)` |
| Git backup | `spaces.api.exportLayerHistoryRepository(layerId)` and `importLayerHistoryPackageFile(file)`, the window's Back up…/Import… |
| History | `spaces.api.listLayerCommits(layerId)`, `layer history`, the history window |
| Change summary | `spaces.api.summarizeLayerCommit(hash)` — added/removed/changed objects plus space-component and layer-metadata flags |
| Semantic diff | `spaces.api.diffLayerCommit(hash, base?)` and `diffLayerAgainstCommit(layerId, hash)`, `layer diff`, the window's Show changes |
| Apply selected | `spaces.api.applyLayerCommitObjects(layerId, hash, ids)`, `layer apply`, the window's checkboxes |
| Revert one component | `spaces.api.restoreLayerObjectComponent(layerId, hash, entityId, componentId)`, the window's Revert component |
| Revert whole world | `spaces.api.revertLayerToCommit(layerId, hash, { force })`, `layer revert <id> <commit> --yes [--force]` |
| Branches | `spaces.api.listLayerBranches/createLayerBranch/deleteLayerBranch`, `layer branch`, the window's picker |
| Checkout | `spaces.api.checkoutLayerHistory(layerId, branchOrCommit, { force })`, `layer checkout` |
| Fork | `spaces.api.forkLayer(sourceLayerId, { commit, name })`, `layer fork`, the window's Fork |
| Package | `spaces.api.exportLayerHistoryPackage/importLayerHistoryPackage(File)`, `layer package`, the window's Package…/Import… |
| Merge | `spaces.api.prepareLayerMerge(layerId, hash)` then `mergeLayerCommit(layerId, hash, { resolutions })`, `layer merge`, the window's Merge |
| Review queue | `spaces.api.listIncomingHistory/discardIncomingHistory`, `layer incoming`, the window's Imported history section |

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

Reverting the whole world refuses over uncommitted changes unless forced, for
the same reason checkout does: the forward commit a revert records captures the
*reverted* state, so work that was never recorded has nothing to come back
from.

### Branches, forks, and packages (Phase 3)

**Branches** are named refs on the same DAG. Checkout *moves head* rather than
recording a commit — checking out `main` and committing has to extend `main`,
not a chain that merely contains it — and a bare commit produces an explicitly
detached head so the next commit does not silently land on whatever branch was
last current. Checkout refuses when the live world differs from head, because
replacing objects would discard unrecorded work with no way back; `--force`
(or the window's confirm) is the deliberate override. Deleting a branch
recomputes the retention closure, which is what lets the commits only it
reached become collectible.

**Forks** preserve entity IDs. IDs are what lineage is made of — merge matches
objects by ID — so a fork that rewrote them all could never be merged back.
Only IDs that actually collide with something already reserved are remapped
(checking loaded layers *and* persisted-but-unloaded ones, since those reserve
IDs the moment they load). A remapped object is called `<original>~<copy>`, where
`<copy>` is eight hex digits; a copy of a copy still names the first original. That
is what a merge matches by, so it works in any backup, on any computer, without a
table having to travel along. The fork's own ref entry also keeps its table.
When nothing had to change, the fork adopts the source commit itself as its
head — the most exact lineage there is. Otherwise its first version says
`forkedFrom: { ownerPublicKey, layerId, commit }`. A layer being visited is a read-only
fork source: what gets forked is the signed snapshot its owner already sent.

**Packages** are portable `.grid-history` files carrying a commit range: the
commit, tree, and entity objects, per-commit signatures, and optionally the
asset bytes those objects reference. Two signatures do two different jobs, and
conflating them is the mistake the format is shaped to avoid:

- **Per-commit signatures prove authorship.** Each is the commit author's
  signature over that commit's own content hash and a label saying it is a
  history version, so it cannot pass for a signature on something else. It is kept beside the objects
  because a signature over bytes cannot live inside those bytes. Import
  verifies every one against the key the commit itself names and refuses the
  whole package if any fails. A content hash alone proves only that bytes are
  intact — anyone can assemble bytes claiming someone else's authorship. An
  unsigned commit cannot be exported at all.
- **The envelope signature proves delivery** — who assembled and sent this
  file, over the exact commit set it carries. It says nothing about authorship.

Import verifies, in order and fail-closed: every object's bytes hash to the key
it is filed under; every commit the manifest names is signed by the author that
commit names; and **nothing else rides along** — an object outside the closure
those commits reach is refused. That last check is what makes the authorship
proof real. Only manifest commits are signature-checked, so an unlisted commit
object stored alongside them would be believed without one, and because
`_ancestorDistances` follows `parents`, it would also be eligible as a merge
base — a base with chosen content makes your own edits look unchanged, so the
attacker's values win with no conflict raised.

A package also cannot replace a signature the importer already holds. Signatures
are taken only for the commits just verified, and never over one already
recorded: overwriting your own commit's signature with a forged one would make
every later export of yours unimportable by anyone, permanently, with no path to
re-sign.

Nothing is written until every check passes, and importing never touches a world
— it makes the commits *readable* so the owner can diff and apply what they
want, with authority unchanged.

A range stops at the ancestors it deliberately leaves out, and the manifest
names them. Without that, a receiver's retention walk — which fails closed on a
missing object, exactly as it should — cannot tell an incremental package from a
corrupt one, and the two most natural sharing flows (`layer package <id> <base>`
and a package whose head is a merge commit) both failed *after* their objects
were written. Those boundaries are recorded with the import, so the walk stops
there instead. A range also follows **every** parent, not just the first: a merge
commit's second side is real history, and shipping only the first-parent spine
would name trees whose entity blobs never travelled.

Assets are embedded as bytes rather than as a capability: Grid's blob upload
path already verifies bytes against the hash they claim, so an embedded asset
cannot lie about what it is, and a source-space-bound share capability would
not survive being stripped from canonical history anyway. Assets past the byte
budget are named but not embedded, and import reports them as missing rather
than pretending they arrived.

### Merge and review (Phase 4)

A tree already reduces a world to `{ layerInfo, components, entities: { id:
hash } }`, so a three-way merge is hash comparison per entity rather than JSON
reconciliation. The rules are the ordinary ones; the cases worth naming are the
ones that go wrong quietly:

- Same on both sides → take it. **Both sides deleting is agreement**, not a
  conflict.
- Changed on one side only → take that side. Deleting counts as changing, so a
  delete versus an untouched object removes it.
- Changed differently on both → conflict. **Delete-versus-modify is a
  conflict**, not a silent deletion — one side's work would vanish.

Space-level components and layer metadata get the same treatment as their own
conflicts. Merging only entity hashes would quietly drop a lighting change or a
rename. Between two different layers the name and space are left out: a copy called
"Home (fork)" is not asking to rename the original.

Merge and checkout put the resulting name and space on the live layer along with
its objects, so the layer equals its new head. A restore keeps the current name
and records it in the forward commit.

Histories that share neither a version nor an object are `unrelated`. Merging one
only adds its objects, so `mergeLayerCommit` refuses until it is passed
`allowUnrelated`, and the window asks first.

The **merge base** is the commit both sides descend from, chosen by smallest
combined distance with the hash as a tie-break so a criss-cross history picks
the same base every time. When the histories are disjoint — exactly what
happens when colliding IDs forced a fork to write its own root commit — the
`upstream.commit` the fork recorded stands in, provided it really is an
ancestor of the incoming side. Failing that, the fork's first version does,
whichever side is the fork: someone who forked your layer while visiting has no
version of yours, but their first one is what your layer held at that moment. It
counts only when its `forkedFrom` names this layer and the two share objects.

Copies are then renamed to the names this layer uses, in the base and the incoming
tree, including `id` fields and references between objects. When one side holds
two copies of the same object, neither is matched. An incoming object that is new
here but loaded in another layer gets a copy name instead of stopping the merge; the rewritten
objects are cached during a preview and only written when a merge commits, so
previewing leaves nothing behind.

A base that was chosen but cannot be read is refused rather than treated as no
base at all: merging against nothing makes anything either side deleted look
untouched on the other, so the deletion loses and the object silently comes back
— the exact inverse of the rule above.

Merging is owner-authoritative like every other whole-world change: the merged
world goes out through the signed replacement path, and the merge commit keeps
**both parents**. It refuses over uncommitted work rather than absorbing it, and
**unresolved conflicts stop the merge** — a merge that silently picked a side
would be the one mistake nobody can see in the result. Resolutions are per
conflict (`ours` / `theirs`), and taking only part of a proposal through the
phase 2 checkboxes is an equally valid answer.

An imported package is recorded as an **incoming ref**. That does two things:
it keeps blob GC from collecting a proposal before anyone reviews it, and it is
the list the review UI reads. Discarding a proposal drops the ref and lets its
objects become collectible.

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

`core.ui` registers the managed `layer-history` window kind. Open **Space Map
→ Layers → History** beside a layer; `core.ui.api.openLayerHistory(layerId)`
is the programmatic entry point. The compact, resizable Version history window
shows the layer, branch and current commit above a scrollable timeline. Each
version includes its message, author, time, change summary and Current or
checkpoint badge. **Show changes** expands the semantic diff; recording a version
works with the button or Enter in the message field.

**Branches & sharing** holds the branch picker, inline branch creation, fork,
and package import/export controls. Older commits load in pages of 40, up to
400 per window. Refreshes preserve the message draft and timeline scroll.
Restore, selective apply, branch checkout and merge use Grid's managed
confirmation dialog and recheck the layer state after approval. Merge conflicts
have inline choices instead of browser prompts. Closing the window or unloading
UI cancels pending confirmations; history ref writes drain before spaces reload.

The layer id lives in the window's serializable params, so a copy placed in 3D
and a reload both come back pointing at the same layer. Closing a window cancels its pending review state; unloading UI also releases
the registered window builder.

### Prefab history (Phase 5)

A Prefab commit *is* a layer commit. The same object store, refs, retention,
per-commit author signatures, packaging, and merge machinery, keyed by
definition id instead of layer id (`LayerHistoryStore`'s only difference is
`keyKind`), with a tree that holds exactly one record:

```
record = { id: <definitionId>, type: 'prefab:definition', data: <snapshot> }
```

The snapshot deliberately excludes `revisionHistory` — otherwise every commit
would contain every earlier one — and the thumbnail, which is presentation and
would multiply an encoded image across every revision. Both are exactly what
`snapshotPrefabRevision` already strips for the ring.

**The twenty-snapshot ring keeps being written.** It is the
rollback-compatible projection: a build that predates this history still finds
the history it knows how to read, exactly like the dual `templates`/`prefabs`
payload. This history is the durable one, and a revision stays readable long
after the ring has dropped it. Linked copies, variants and mounts resolve the
revision they name from the ring, so restoring or replacing a Prefab puts the
outgoing revision there first.

Recording hooks `_changed(definition, message)`, which runs once per mutation
after the definition reaches its final state, so the ring and the commit log
stay in step. Deleting a Prefab moves its history to Trash with it.

**Variants merge from their base.** A variant does not hold its own nodes — its
content is a list of overrides against a base pinned at `baseRevision`, which
is precisely a merge base. So the three sides are the base at that revision,
the base now, and the overrides, and the question per override is whether it
still means what it meant: its node gone from the base is a conflict, and so is
the base changing that exact path, because keeping the override would silently
discard the base's new value — the very thing "update from base" was pressed
for. Resolving `theirs` drops the override; `ours` keeps it.

**Linked-instance reconcile reads as a pull.** `diffPrefabInstancePull` answers
what reconciling would bring an instance pinned at an older revision, resolved
through history so the answer survives past the ring.

**Publish and pull are the package flow.** Publishing a Prefab exports the same
signed envelope a layer does, so authorship is verifiable offline; importing
puts it in the review queue. Adopting keeps upstream lineage and stays
read-only against the author, and "editable copy" is a fork — a new id and this
profile's key — that still records where it came from so later upstream
revisions can be merged in. Publishing requires a version-2 definition: the
version-1 legacy shape has no author field, so a receiver could not tell an
imported Prefab from one of their own, and the authority check would treat it
as theirs. Revising a Prefab promotes it.

A Git backup may hold either shape, because it is mainly for getting your own
Prefabs back. Yours return under their own id with their history. Someone else's
arrives as an editable copy when it is unsigned or has the version-1 shape.

## Not implemented yet

**Other things worth versioning**, such as modules and general files. `kind` and
`needs` leave room for them.

**A Prefab commit list in the UI.** The Prefab menu backs up and imports; the
rest of the operations are on `core.inventory.api`.

## Where the code lives

| File | Role |
|---|---|
| `src/modules/core/spaces/LayerHistory.js` | Canonical form, hashing, object shapes, tree comparison |
| `src/modules/core/spaces/LayerHistoryDiff.js` | Semantic object/component/property diffs (pure) |
| `src/modules/core/spaces/LayerHistoryMerge.js` | Three-way merge and conflict resolution (pure) |
| `src/modules/core/spaces/LayerHistoryPackage.js` | Portable package format, manifest, and structural validation |
| `src/modules/core/spaces/LayerHistoryIndex.js` | The index and its segments on disk |
| `src/modules/core/spaces/HistoryGit.js` | Grid history to a Git repository and back |
| `src/modules/core/spaces/GitFormat.js` | Git objects, packs, and zips |
| `src/modules/core/spaces/LayerHistoryStore.js` | Blob-backed object store, commit writer, diffs, materialize, retention |
| `src/modules/core/spaces/SpaceManager.js` | Attribution, commit/revert operations, the authoritative snapshot path |
| `src/modules/core/spaces/index.js` | `core.spaces` API, `layer` console subcommands, `files:gc-keep` contributor |
| `src/modules/core/ui/LayerHistoryWindow.js` | The managed `layer-history` window |
| `src/modules/core/ui/HistoryBackup.js` | Shared save, choose, and summary dialogs for backups |
| `src/modules/core/inventory/PrefabHistory.js` | Prefab record shape, definition diff, variant override merge (pure) |
| `src/modules/core/inventory/PrefabHistoryManager.js` | Prefab commit recording, revert, variant merge, publish/pull |
| `test/layer-history.test.mjs` | `npm run test:spaces` |
| `test/history-git.test.mjs` | `npm run test:spaces`; the stored format, real Git round trips, and the frozen samples in `test/fixtures/history/` |
| `test/prefab-history.test.mjs` | `npm run test:prefabs` |
