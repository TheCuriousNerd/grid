# Layer & Prefab Source Control

The history window, backup dialog and Help label this feature **Preview**. The stored format
already follows the compatibility rules below. Personal layers have a durable, browsable
commit history with semantic diffs, selective apply, per-object/per-component
revert, branches, ID-preserving forks, signed Git backups, and three-way
merge with explicit conflicts. Prefab definitions have commit-backed history on
the same object store, with the twenty-snapshot ring kept as the
rollback-compatible projection, variant merge-from-base, linked-instance pull
diffs, and signed backups that can be shared.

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

Three object kinds, all canonical JSON (`history/History.js`), each stored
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
  numbers are reused. A version made in Git names none and belongs to the one it
  continues. A backup opened on another computer keeps the id, so both go on as one
  history; a fork gets a new one, and so does a backup opened beside a layer that
  still uses it.
- **Optional additions need nothing.** Unknown fields are kept wherever they
  appear, in objects and in the index, and written back unchanged.
- **Additions an older build would misread are named** in that object's
  `needs: ["feature"]`. A build that adds one lists the name in
  `SUPPORTED_HISTORY_FEATURES` and never removes it. This holds for a commit, a
  tree, a group, and a single object. An object must name anything that refers to
  stored bytes in another way than a `hash` field, because cleanup finds files by
  those fields; an older build then keeps everything rather than guess.

`spaces.api.inspectLayerCommitAccess(hash)` says what this build can do with a
version:

| Level | Meaning | Allowed |
|---|---|---|
| `full` | Everything is understood | Everything |
| `view` | Some components are newer than the installed ones | Compare, open as a new layer (newer parts are kept as they are), bring back objects that have none. Not replacing the world |
| `view` with `unreadable` | The listed objects are absent, damaged, or need a newer Grid (`missing` says what for) | Compare and bring back the other objects. Not replacing the world or opening as a new layer |
| `timeline` | The version's layout is newer | Listing: message, author, time |
| `missing` | Bytes are absent or damaged | Nothing |

An unreadable version is never presented as an empty world, and an unreadable
object is never taken for a deleted one: `readEntityAt()` returns null only when
the version did not contain the object, and throws otherwise. An index written by
a newer build makes the whole store view-only here: nothing is written over it,
and blob GC is vetoed.

### Provider and compatibility rules

The internal history service registers the world and Prefab providers by
explicit `kind`. Each has a separate index prefix, key validator, component
reader and dependency reader. Each module owns its live store, drains its
write queue on reload, and contributes its retention set to file cleanup.
An in-flight write, unreadable index or newer index vetoes cleanup. The core
image boot list and public module permissions stay unchanged.

Providers map authored state to stable object IDs and JSON data. The store
handles canonical bytes, signatures, trees, branches, diffs, retention and
Git. The owner still controls how a merge is interpreted, which actions are
permitted and how a result enters the live world. The shared compatibility tests in
`test/history-git.test.mjs` exercise layers, Prefabs and the opt-in file provider.
They check stable IDs through a rename and edit, signature verification,
native Git ancestry, reload, retention, tag preservation, a fast-forward push
to a checked local remote and a separate current-only copy. Add an example
for each new provider before enabling it.

The application release, history layout, provider schema and live revision
are independent. Keep the stored commit and tree immutable. Materialization
returns a detached working copy so migrations can run on that copy. Record
the result as a new version if the user accepts it. Never migrate a signed
object in place. Put compatible additions in the provider's authored `data`.
An incompatible layout must declare `needs` on its containing history object.
A reader that does not recognize the kind can show timeline metadata only.
A Git import must match the destination provider and the declared commit kind.

### Dependencies, groups and attribution

A recorded layer collects its linked Prefabs, including source revisions.
A Prefab records its base and nested mounts. Each optional `dependencies`
entry identifies `kind` and `id`, plus the recorded `revision` when known.
A matching local history lookup also records the immutable `commit` hash.
A revision can be reused after undo. Only the hash selects an exact version.
An absent hash leaves a hint. A link does not keep the target alive, grant
access, bundle its history, install code or change live reconciliation rules.

Callers can supply optional context when recording a layer.

```js
await spaces.api.commitLayer(layerId, {
    message: 'Adjust the lamp and its placement',
    source: { type: 'agent' },
    changeSet: {
        id: changeId,
        members: [{ kind: 'prefab', history: prefabHistoryId, commit: prefabCommit }]
    }
});
```

A change set labels related work across histories. Record members first,
then link to them from a coordinating version. This avoids cyclic hashes.
The store validates the shape of up to 256 links. It does not promise atomic
multi-history writes, fetch members or restore them as a group. Use opaque
IDs safe to disclose. The source marker records assistance even if the
caller supplies extra source fields. It excludes prompts, logs and credentials.
The signing profile remains responsible. A checkpoint retains attribution
for the next recorded version, because checkpoints are omitted from backups.

### What a backup preserves

`spaces.api.inspectLayerPreservation(hash)` and
`inventory.api.inspectPrefabPreservation(hash)` return asset states and
dependency references. Passive inspection reports `preserved` for a managed
copy, `referenced` for an external file, `missing` for unavailable content,
and `unknown` when status cannot be obtained. It does not read external
files. If a reference changes, retaining its hash cannot recover the old bytes.

Export verifies the bytes against their hashes. The summary reports
`allAssetBytesIncluded` separately from external dependencies, checkpoints
and omitted ancestors. Even with all file contents present, linked histories
and installed modules remain separate. Save each required Prefab separately
and import bases and nested definitions first. An unresolved variant or a
failed library write leaves the library unchanged. No executable dependency
is installed by a restore. Existing module review rules still apply.

### Room for files of any type

`fileHistoryProvider` in `HistoryService.js` defines a private, opt-in `files`
kind with the index prefix `file_versions_`. Only tests open this provider.
There is no automatic tracking or file-history UI. A future owner chooses
the store key for an independent file or collection, supplies the bytes to
storage, checks authority and coordinates cleanup and reloads.

A file snapshot has an `entities` array of records shaped like
`{ id, type: "file", data: { path, hash } }`. The store checks snapshots
when recording, merging, importing and materializing. Paths are relative
metadata. They never authorize filesystem access. IDs must be unique and
stable across renames. Case, Unicode and file/folder collisions are rejected.
This provider uses the existing generic Git layout with `info.json`, object
records and hash-named assets.

- **Content is opaque.** A version refers to a file by the SHA-256 of its bytes and
  never looks inside, so every type works the same. An edited file on a layer is
  the same object with another `hash`, and history keeps both hashes. Recovery also requires the bytes.
- **How bytes are stored is not part of the format.** Storing large files in
  shared pieces can happen inside `core.storage` under the same hash.
- **Files on their own are another `kind`,** with their own index. A native
  folder layout would require a separate layout version. In a tree, a file is an ordinary object: an id that stays the same when it
  is renamed, and `data` with its path and `hash`. Older builds refuse to import a
  kind they do not know, and cleanup keeps what its index lists.
- **Provenance** uses `source`. An unsigned Git edit has type `git`. An
  agent-assisted version has type `agent` and keeps the signing person's key.
  Neither grants additional authority.
- **Showing and merging a type is code, not format.** A better comparison for a
  type can be added at any time and works on versions already recorded.

### Long object lists

A tree with more than 32 objects names `groups` instead of `entities`: a list of
hashes of `{ version, entities }` objects. Cuts fall after ids whose hash ends in
zeros, so they depend only on which ids are present. Equal worlds still hash
equally, and one edit rewrites one group. Read trees through
`HistoryStore.readTree()`, which puts them back together and returns null if
any part is missing.

### Index

Per identity, in `layer_versions_<key16>.json` (Prefabs: their own prefix):

```
{ format: "grid-history-index", version: 1, needs?: [...],
  layers: { "<layerId>": { id, head, branch, detached, branches: { main: hash },
                           checkpoints: [{ commit, createdAt, automatic }],
                           upstream: { ownerPublicKey, commit } | null } },
  incoming: [{ head, label, importedAt, importId, branch }],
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
missing field. `upstream` is fork lineage; `incoming` is the
imported-proposal review queue, which is also a retention root; `shallow` names
ancestors a shortened backup deliberately left out, so the retention walk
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
history recomputes the closure into one new segment. Because they are rebuilt, a
segment with another `version`, an unknown name in `needs`, or any other unknown
field makes the whole history view-only, as a newer index does.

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

A checkpoint is a version recorded automatically: when a world save is made or
saved over, and before a restore, a branch switch or loading a saved world replaces
unrecorded work. It hangs off the head it was taken from without moving it, so the
branch holds only what a person recorded. Past 30 automatic ones the oldest are
dropped back to 20; `keepLayerCheckpoint` exempts one.

Saving over a world save first puts the old one in the history of the layer it was
made from, unless it is already the latest state there. A save without such a layer
(made while visiting, imported, or from a layer since deleted) goes to Trash instead.

### Git repositories

`spaces.api.exportLayerHistoryRepository(layerId)` (window: **Back up…**) and
`inventory.api.exportPrefabRepository(prefabId)` (Prefab menu: **Back Up…**)
return `{ bytes, filename, summary, remember }`: a zip holding an ordinary Git
repository with every branch, ready to commit to or push. Call `remember()` once
the file is really saved, as the windows do, so that the next one continues it. `HistoryGit.js` does the
conversion and `GitFormat.js` reads and writes Git's files; neither needs Git
installed.

```
grid.json, README.md, .gitattributes     initial files in a Grid repository
world.json or prefab.json                name, space, world-level components
objects/<xx>/<id>.json                   one readable file per object
assets/<sha256>.<ext>                    attached files
```

A file has the ending its object's `name` has, whatever the type. The short list
of types recognized from their bytes, for names without one, is part of the frozen
layout and must not grow.

What Git has no place for travels in commit-message trailers (`Grid-Version`,
`Grid-Meta`, `Grid-Signature`), not in a file, because a file that every version
changes would conflict on every Git merge. Other tools add lines there too, such as
a sign-off or a change id. Those are ignored: a version is recognized by its hash,
not by how its message looks. The text Grid writes is already tidied the way Git
tidies a message it amends, with the original kept in `Grid-Meta` when they differ.

An object's file is named after its id, including the `~` of a copy
(`<original>~<8 hex>.json`). An id a file system could trip over gets a hashed name.

#### Working back and forth with Git

1. Choose **All recorded versions and branches**. Unzip into a fresh folder.
   Push to an empty repository with the same Git object format.
2. Commit edits in a full or shallow clone. Zip the whole folder, including the hidden
   `.git` directory. Uncommitted changes and local settings stay behind.
3. Choose **Import…**. For an existing layer, record pending changes and
   **Merge** the incoming branch. On another installation, **Open as new
   layer** to restore its branches. For an existing Prefab, **Replace Prefab**
   records a new revision with the incoming parent. A fork that needs new
   object IDs or a new owner still starts a separate history.
4. Record changes, back up all versions again and unzip into a fresh folder.
   The original Git commits are ancestors of the new tip. From the exported
   folder, run `git fetch <remote-url> main`, then
   `git merge-base --is-ancestor FETCH_HEAD HEAD` (expect exit code 0) and
   `git push <remote-url> HEAD:main`. Substitute your branch for `main`.
   If another contributor pushed meanwhile, fetch and merge their work first.
   Never force-push to continue a backup.

**Privacy.** A full backup includes original Git author and committer
addresses, messages, signature headers and tracked files, including deleted
files and commits that cannot be shown on the Grid timeline. Review them
before sharing. Full backups also include tags, notes and remote-tracking
refs, including history reachable only through them. Grid excludes remote
configuration, hooks, reflogs, stashes, staged and unstaged changes and
untracked files. Commit any edits you want to keep before making the ZIP.
A snapshot ZIP from a hosting site, a shallow clone or a current-only
export cannot provide full ancestry. To resume a
history imported by an older build that discarded Git objects, import the
original full clone again.

#### Shallow clones, links and submodules

- **Shallow clones.** You can start with `git clone --depth=1 <remote-url>`.
  Grid keeps the original commits and the reachable boundaries in
  `.git/shallow`. Record changes and push to the original repository as above.
  An empty server may refuse a shallow push because it lacks earlier objects.
  For a comparison or merge that needs missing history, run
  `git fetch --deepen=50 origin` or `git fetch --unshallow origin` in your
  original clone, zip it again with `.git`, and import it. An exported ZIP
  has no configured remote, so use the repository URL in place of `origin`
  there. Matching Git commits extend the saved history in place, even if
  you've recorded more versions since. The working layer and branch tips
  stay put. Importing a shorter clone cannot truncate an existing history.
- **Symbolic links.** Git retains mode `120000` and the exact target bytes.
  The exported checkout uses `core.symlinks=false` and writes targets as
  ordinary files. A subsequent clone with native links enabled may create
  real links. Grid never follows them. Grid records, hash-named assets and
  Git control files such as `.gitmodules` must be regular files.
- **Submodules.** Git retains the `160000` entries, pinned commit IDs and
  tracked `.gitmodules`. Import compares the pin with a standard checkout's
  HEAD in the ZIP when present. A different revision can be ahead, behind
  or on another branch. This check says nothing about remote availability.
  Grid never fetches, initializes or bundles nested repositories. The
  exported folders start empty. Review the URLs before initializing them
  with Git. Keep independent backups of any unpublished child commits.

#### Git refs and file contents

- **Checkouts.** Full backups preserve detached HEAD, even when a branch
  points at that same commit. Recording in this state leaves every branch
  in place. Create a branch at the new tip before pushing. Grid keeps
  supported branch names verbatim, including `feature/lighting+fog`.
  It refuses names that cannot be restored safely or collide on disk.
- **Remote-tracking refs.** Each remote retains its own namespace.
  A local `main` can be behind `origin/main` and differ from `team/main`.
  Remote-only refs stay remote-only, including after a local branch is
  deleted. Configure URLs and credentials separately after extraction.
- **Tags and notes.** Lightweight and annotated tags for commits, trees and blobs
  retain their object IDs, including nested tags and embedded signature
  bytes. Verify signatures separately in Git. Notes keep their own history. Notes and
  tracking refs can fast-forward. Resolve divergent refs and moved tags in
  Git before combining histories. Current-only copies
  omit these refs and remote-tracking refs.
- **Changed assets.** If a Git edit overwrites a hash-named asset, Grid
  reads the content for that commit, uses its actual SHA-256 in the unsigned
  snapshot and reports the change. The original Git tree remains intact.
  A later Grid edit writes the corrected name and references. A files-only
  ZIP reports mismatched contents as unavailable.

#### Git LFS

Grid recognizes v1 SHA-256 pointers across the entire retained Git history,
including files outside `assets/` and commits reachable only through a tag,
note or remote-tracking ref. It verifies the size and digest of each supplied
payload in `.git/lfs/objects/` before saving anything. A corrupt payload stops
import. An absent payload leaves a pointer and a visible missing-file count.
Import a complete copy of the same commits to fill gaps in place. Grid keeps
verified bytes available offline while those versions are retained. It never
runs LFS extensions or custom Git filters.

- To continue an existing repository, commit the tracking rules in Git, for
  example with `git lfs track "assets/**"` and a commit of `.gitattributes`.
  Import that commit. Future matching Grid assets get standard pointers.
  Grid evaluates filter assignments in the root and `assets/.gitattributes`
  in order, including common wildcards and overrides. Keep the JSON records
  outside LFS. Simplify unsupported filter patterns or macros in Git first.
- To start a separate repository, choose **Current version in a new Git LFS
  repository** or pass `{ currentOnly: true, lfs: true }`. This copy starts
  at its own root. Prior commits keep their original IDs in the source.
- To back up an existing LFS clone, run `git lfs fetch --all` first if
  necessary. Include the hidden `.git` directory. Check the verified count
  before sharing. LFS contents count toward the ZIP limits below. Large
  transfers need enough memory for the archive and its expanded contents.
- To use a portable backup, extract it into a new folder. Install Git LFS,
  run `git lfs install --local` followed by `git lfs checkout`, and review
  the files. Configure a trusted LFS-capable origin. Use
  `git lfs push --all origin` before a normal Git push. Review every ref
  first because this can upload historical files as well.

#### Desktop checkouts

With Git installed, use **Open Git…** for layers or **Open Git Checkout…**
for Prefabs. Only the native picker can select a checkout. The desktop app
copies Git metadata and objects to temporary storage. It ignores the index,
working files, hooks, local filters, config includes and alternate object
stores. It checks refs and HEAD again before returning and removes the copy
on completion or cancellation. Grid never writes to the selected checkout.
A change to Git refs during import requires a retry.

- **Linked worktrees** require separate approval for the shared repository.
  Grid checks the links in both directions, reads the selected worktree's
  HEAD and lists branches checked out elsewhere. A ZIP cannot grant access
  to the shared directory. Use the desktop picker or a self-contained clone.
- **Partial clones** can be opened offline when all required objects are
  present. Otherwise Grid asks before retrieving missing objects from
  `origin` into the private copy. LFS retrieval requires a separate decision
  and the Git LFS executable. Declining it leaves the missing payloads listed.
  Declining required Git objects stops the import. After a successful import,
  the saved history can be reopened and exported offline.
- Only ordinary HTTPS origins without embedded credentials or explicit
  nonstandard ports, and local `file://` origins support this retrieval.
  Windows requires an explicit fixed-drive URL such as `file:///D:/Projects/Garden.git`.
  After consent, Windows PowerShell checks the drive and each directory. If
  verification is unavailable, or the path uses a share, mapped network drive,
  junction or alias, fetch in Git first. Git may use saved credentials.
  Approve trusted sources only.
  For SSH, custom LFS endpoints, alternate stores or other configurations,
  prepare a self-contained clone with Git. ZIP imports always stay offline.
- **Sparse checkouts** yield the full committed trees. For reftable, use
  the desktop picker and a Git executable with reftable support. Grid asks
  Git to resolve each worktree's HEAD against a private copy of its tables.
  An active branch in another worktree is listed for review. The exported
  repository uses ordinary file refs and keeps the same object IDs.
  The desktop adapter accepts up to 1 GiB of source Git objects and 200,000
  reachable objects before applying the ordinary import limits.

#### Object formats and integrity

Full exports continue the original SHA-1 or SHA-256 Git repository. Every
commit, tree, tag, gitlink, pack and index uses that repository's format.
Grid version hashes, Grid signatures and Git LFS payload IDs are independent
of this choice. Mixing formats in one Git graph is refused. New repositories
default to SHA-1. Choose **Current version in a new SHA-256 repository** to
start a separate root. For a new history, callers can request
`{ objectFormat: 'sha256' }` and call `remember()` upon saving to retain the
choice. Grid checks pack and index trailers, entry offsets and CRCs, and
verifies reachable object IDs before accepting the import.

#### Git bundles

Layers and Prefabs can exchange full or incremental histories through **Back
up…** and **Import…**. ZIP backups remain the default. A standard bundle is
an offline transfer. Git can clone a full bundle or fetch from one.

- **Standard Git bundle** writes v2 for SHA-1 or v3 for SHA-256. The reader
  accepts both versions, including Git-generated thin packs. A bundle carries
  Git objects and ref tips. It cannot preserve symbolic links between refs or
  the Git LFS payload cache. If multiple branches share the advertised HEAD,
  Grid opens the exact commit detached. If HEAD is absent, Grid uses the
  first advertised branch and warns that the checkout was unspecified.
- **Portable Git bundle** puts the standard `history.bundle`, a
  `grid-bundle.json` record of HEAD and symbolic refs, and available verified
  LFS files in a ZIP. Open the whole ZIP in Grid. Keep it if you extract
  just the bundle for use in Git. A missing LFS payload is listed for review.
- **Incremental** asks for a full repository ZIP or full bundle. Its HEAD
  must be part of the exported Git history. Grid excludes the objects
  reachable from that commit. Keep both files. On import, supply a full
  base containing all prerequisites when prompted. Grid verifies the
  prerequisite commits, parents, trees and blobs before applying any delta.
  Missing bases, unknown capabilities and filtered bundles stop import.
  Deepen a shallow checkout before creating a bundle.
- Programmatic exports accept `{ bundle: 'raw' }` or
  `{ bundle: 'portable' }`. Include `base` as a Uint8Array to export a delta.
  Pass `{ base }` when importing it. Both paths accept an AbortSignal as
  `signal` and a version-count callback as `onProgress`. The UI verifies the
  archive and shows a review before writing. A cancelled review adds no
  refs. Browser ZIP processing and bundle compression and decoding run in
  a worker. The complete transfer still has to fit in memory.

#### Limits

Use a repository with Grid's layout and UTF-8 paths. File and folder names
must be distinct after Unicode normalization and case folding. Grid rejects
Windows device names such as `NUL.txt`, invalid Windows filename characters
and path components longer than 255 UTF-8 bytes. It never renames a tracked
path or branch to make it fit. A reserved backup label uses the outer folder
`grid-history`, which leaves commit IDs unchanged. Executable bits are
preserved. Import and full export allow up to 32 local branches plus a
detached HEAD, 512 additional refs and 5,000 reachable commits including
notes. The file limit is 512 MiB. A ZIP can unpack to 1 GiB. The committed content
budget is 50 MiB per object and 200 MiB total for unique blobs, commits
and tag bodies. If a full backup would exceed those limits, Grid stops
before saving it. Keep the original repository.

Grid owns `grid.json`, the provider info file, object JSON and hash-named
asset paths. Other files continue from the parent, including edits to
the starter README and attributes. Conflicting changes to these files
stop a merge before the live layer or Prefab changes. Resolve those
files in Git and import again.

#### Compatibility and storage

- **Exports are deterministic**, so a later one continues an earlier one. The
  layout, the constant files, and the trailers are therefore frozen;
  `test/fixtures/history/` pins the resulting Git ids for a world, copied layers,
  and a Prefab.
- **A file that turns up later does not rewrite earlier versions.** A Git id covers
  the files stored with a version, and which of those are on this computer can
  change. `HistoryBackups.js` therefore remembers, per file, which versions a saved
  backup held it in, left it out of, or replaced with a note. Those are repeated,
  and only versions no backup has held are decided afresh, so a file that arrives
  is in the next version recorded. If one that was backed up is gone, the versions
  cannot be made again: the dialog says this backup cannot continue the earlier
  one, and importing that one brings the file back. Opening a backup teaches the
  same to another computer. The record is `layer_versions_<key16>_backups.json`;
  a declined backup leaves nothing in it, and it keeps no file from cleanup.
- **Reading back rebuilds and compares hashes.** A match is the original
  version, and keeps its author only if the signature verifies. Anything edited
  or merged in Git becomes a new, unsigned version that continues from the one it
  was made on and is marked as made in Git. The original Git ID distinguishes
  externally authored steps with otherwise identical Grid data. Git signatures
  are preserved as bytes. Only a valid Grid signature verifies a Grid author.
- **Repository imports keep the Git graph.** Local `gitRoot` references on incoming
  proposals and `gitOrigins` on adopted histories retain the original commit
  bodies, parent order, tree entries, file modes and bytes in the blob store.
  These references come from the local import, never from commit trailers.
  Unreadable intermediate Grid steps are counted and skipped on the timeline
  but stay in Git. Export checks the reconstructed IDs and stops if the
  original bytes are unavailable. Current-only exports omit this graph.
  The index declares `git-origins-v1` while it owns Git roots so older builds
  cannot discard the graph during cleanup. The additional `git-refs-v1`
  requirement protects extended branch names and retained `gitRefs` roots
  for tags, notes and remote-tracking history. Native unsigned versions include
  the original Git commit and parent IDs in `source`. Their Grid parents
  are resolved from the verified graph by `readCommit()`, keeping their
  identity stable at any depth. Deepening updates only local graph references
  after the new objects are saved. Signed Grid objects stay byte-identical.
- **Review queue.** Pending branches survive restarts. A new import that
  would exceed 264 pending entries is refused as a unit. Review or discard
  earlier proposals first. The import ID distinguishes pending copies sharing
  a tip. The `git-imports-v2` index requirement protects extended queues
  and Git histories containing local LFS data from older readers.
  The `git-object-formats-v1` requirement protects SHA-256 format selections
  and graphs with the extended tag target types.
- **Publishing** stays with Git or GitHub Desktop. Grid never pushes refs.
- **Remote compatibility.** Check that the service accepts the selected
  object format and supports Git LFS where required. Start with an empty
  remote. If a remote already contains commits, fetch and merge before pushing.
- **Current version only** (`{ currentOnly: true }`) leaves out earlier versions,
  other branches, and deleted objects. It is the same layout and the same Grid
  version, id and signature included, so changes made to it elsewhere can be
  merged back. Its Git commit has no parents, so it cannot be pushed over a full
  backup or an earlier current-only one; the dialog says to use a new repository,
  and the folder is named `<name>-current` so the two do not unzip into each
  other. The version's message, author keys, and the ids of the versions before
  it do remain.
- **Import accepts** a zipped clone (loose or packed, any branches) and a site's
  "Download ZIP", which has only the latest files. It lands in the review queue. **Open as new layer** brings all its branches, unless the
  original objects are still loaded: their ids then have to change, so the copy
  starts a history of its own.
- **Oversized ordinary assets** leave a plain-text note. Explicit LFS tracking
  uses a pointer and includes the verified payload in the portable cache.
- **Left out, and listed before saving:** files whose bytes are not on this
  computer, ordinary assets over 50 MiB or past 200 MiB in total, and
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
| Git backup | `spaces.api.exportLayerHistoryRepository(layerId)` and `importLayerHistoryFile(file)`, the window's Back up…/Import… |
| History | `spaces.api.listLayerCommits(layerId)`, `layer history`, the history window |
| Find a version | `spaces.api.findLayerCommits(layerId, hashPrefix)`, on any branch or checkpoint and however far back; every `layer` command that takes a commit |
| Change summary | `spaces.api.summarizeLayerCommit(hash)` — added/removed/changed objects plus space-component and layer-metadata flags |
| Semantic diff | `spaces.api.diffLayerCommit(hash, base?)` and `diffLayerAgainstCommit(layerId, hash)`, `layer diff`, the window's Show changes |
| Apply selected | `spaces.api.applyLayerCommitObjects(layerId, hash, ids)`, `layer apply`, the window's checkboxes |
| Revert one component | `spaces.api.restoreLayerObjectComponent(layerId, hash, entityId, componentId)`, the window's Revert component |
| Revert whole world | `spaces.api.revertLayerToCommit(layerId, hash, { force })`, `layer revert <id> <commit> --yes [--force]` |
| Branches | `spaces.api.listLayerBranches/createLayerBranch/deleteLayerBranch`, `layer branch`, the window's picker |
| Checkout | `spaces.api.checkoutLayerHistory(layerId, branchOrCommit, { force })`, `layer checkout` |
| Fork | `spaces.api.forkLayer(sourceLayerId, { commit, name })`, `layer fork`, the window's Fork |
| Merge | `spaces.api.prepareLayerMerge(layerId, hash)` then `mergeLayerCommit(layerId, hash, { resolutions })`, `layer merge`, the window's Merge |
| Review queue | `spaces.api.listIncomingHistory/discardIncomingHistory`, `layer incoming`, the window's Imported history section |

Committing is owner-only and identity scoped: only the owner of a personal
layer records its history. The Plaza, visited layers, and network layers are
out of scope. Reverting, applying, and per-component revert are restricted
exactly as restoring a world save is — the active layer's owner, holding
`space:restore`.

### Diff and selective apply (Phase 2)

`history/HistoryDiff.js` turns a hash difference into words a reviewer can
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
complete authored payload it was stored with. The live object goes only once the
recorded one is ready, so when a module refuses it, nothing changes for anyone. Reverting one component merges
that single record into the live object and replaces it the same way,
reinserting at the position it held in the commit when it is missing locally.

Selective apply and component revert each record their own forward commit, and
refuse an object that is currently loaded in another layer rather than
duplicating an ID.

Reverting the whole world refuses over uncommitted changes unless forced, for
the same reason checkout does: the forward commit a revert records captures the
*reverted* state, so work that was never recorded has nothing to come back
from.

### Branches, forks, and sharing (Phase 3)

**Branches** are named refs on the same DAG. Checkout *moves head* rather than
recording a commit — checking out `main` and committing has to extend `main`,
not a chain that merely contains it — and a bare commit produces an explicitly
detached head so the next commit does not silently land on whatever branch was
last current. Checkout refuses when the live world differs from head, because
replacing objects would discard unrecorded work with no way back; `--force`
(or the window's confirm) is the deliberate override. Deleting a branch
recomputes the retention closure, which is what lets the commits only it
reached become collectible.

**Opening a backup** restores the selected version and its branches. If another
layer reserves one of its object IDs, use a separate profile for a full restore.
Choosing **Copy snapshot only** instead creates a new history with the selected
contents and leaves the import pending. A failed history write removes the
incomplete layer so the import can be retried.

**Forks** preserve entity IDs. IDs are what lineage is made of — merge matches
objects by ID — so a fork that rewrote them all could never be merged back.
Only IDs that actually collide with something already reserved are remapped
(checking loaded layers *and* persisted-but-unloaded ones, since those reserve
IDs the moment they load). A remapped object is called `<original>~<copy>`, where
`<copy>` is eight hex digits; a copy of a copy still names the first original. That
is what a merge matches by, so it works in any backup, on any computer, without a
table having to travel along.
When nothing had to change, the fork adopts the source commit itself as its
head — the most exact lineage there is. Otherwise its first version says
`forkedFrom: { ownerPublicKey, commit }`. There is no layer number in it: those are
reused, and differ between computers. A layer being visited is a read-only
fork source: what gets forked is the signed snapshot its owner already sent.

**Sharing** history is handing over a Git backup; there is no second file format.
What arrives is trusted only as far as it can be checked:

- **A version's signature proves its author.** It covers that version's own hash
  and a label saying it is a history version, so it cannot pass for a signature on
  something else. A hash alone proves only that bytes are intact: anyone can
  assemble bytes claiming someone else's authorship. A version without a valid
  signature still opens, and is marked.
- **Every object is hashed on arrival,** and a version keeps its identity only when
  the files rebuild exactly the version it names. Otherwise it is a new, unsigned
  version made in Git.
- **An import never replaces a signature already held here.** A forged one over your
  own version would make every later backup of yours look unsigned.
- **Attached files are stored under the hash of their bytes,** so they cannot lie
  about what they are. Ones that did not come along are reported.

Importing never touches a world. It makes the versions readable, so the owner can
compare them and take what they want, with authority unchanged.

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
"Home (fork)" is not asking to rename the original. A version is the layer's own when
it has the same history id or is on one of the layer's branches.

Merge and checkout put the resulting name and space on the live layer along with
its objects, so the layer equals its new head. A restore keeps the current name
and records it in the forward commit.

Histories that share neither a version nor an object are `unrelated`. Merging one
only adds its objects, so `mergeLayerCommit` refuses until it is passed
`allowUnrelated`, and the window asks first.

The **merge base** excludes any common ancestor that has a newer common
descendant. Among the remaining candidates Grid chooses the smallest
combined distance with the hash as a tie-break so a criss-cross history picks
the same base every time. When the histories are disjoint — exactly what
happens when colliding IDs forced a fork to write its own root commit — the
version the fork says it was made from stands in, provided the other side really
descends from it. Failing that, the fork's first version does, whichever side is
the fork: someone who forked your layer while visiting has no version of yours, but
their first one is what your layer held at that moment. It counts only when its
`forkedFrom` names the other side's owner and the two share objects.

Two things keep that stand-in honest. An object in it that the source never
recorded is left out, because its absence there is not a deletion. And a version of
the source from before the fork was made is not merged against it, because that
would quietly take the fork back to an older state; the differences are asked about
instead.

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

Each imported branch is recorded as an **incoming ref**. That does two things:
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
  is rewritten or dropped. The layer's recorded name and space come back too.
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
and backup and import controls. Older commits load in pages of 40, up to
400 per window. Refreshes preserve the message draft and timeline scroll.
Restore, selective apply, branch checkout and merge use Grid's managed
confirmation dialog and recheck the layer state after approval. Merge conflicts
have inline choices instead of browser prompts. Closing the window or unloading
UI cancels pending confirmations; history writes finish before `core.spaces` or `core.inventory` reloads, and the
old instance then refuses any more.

The layer id lives in the window's serializable params, so a copy placed in 3D
and a reload both come back pointing at the same layer. Closing a window cancels its pending review state; unloading UI also releases
the registered window builder.

### Prefab history (Phase 5)

A Prefab commit *is* a layer commit. The same object store, refs, retention,
per-commit author signatures, backups, and merge machinery, keyed by
definition id instead of layer id. The Prefab provider uses one record per tree.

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

The same is asked of what a variant changes inside a nested Prefab
(`nestedOverrides`), where the base's side is its own overrides for that mount, or
another Prefab put there. An override whose target is gone can only be dropped,
because a variant that keeps it cannot be placed. A base may itself be a variant, so
both sides are worked out in full first, each from the revision recorded for it.

**A variant's history shows what it amounts to.** The diff compares it with its base
applied, and `overrides` lists its own changes, nested ones by `mountId`. When the
base is not here, only that list can be shown.

Restoring or merging a Prefab changes its definition, so like any other edit it is
refused for someone else's read-only one. Make an editable copy first.

**Linked-instance reconcile reads as a pull.** `diffPrefabInstancePull` answers
what reconciling would bring an instance pinned at an older revision, resolved
through history so the answer survives past the ring.

**Sharing a Prefab is backing it up.** The zip carries the same signatures a
layer's does. Adopting one keeps upstream lineage. Someone else's Prefab stays
read-only against its author when a signature proves whose it is and the definition
can say so. Otherwise, or on request, it becomes an editable copy: a fork with a new
id and this profile's key, that still records where it came from. The version-1
legacy shape has no author field, so it always arrives as a copy; taken as it is, the
authority check would treat it as the receiver's own. Your own Prefabs return under
their own id with their history.

## Not implemented yet

**Automatic tracking or editing of independent files and modules.** `kind` and
`needs` leave room for them.

**A Prefab commit list in the UI.** The Prefab menu backs up and imports; the
rest of the operations are on `core.inventory.api`.

## Where the code lives

| File | Role |
|---|---|
| `src/modules/core/history/HistoryService.js` | Internal provider definitions and store creation |
| `src/modules/core/history/HistoryMetadata.js` | Dependencies, change sets and agent attribution |
| `src/modules/core/history/History.js` | Canonical form, hashing, object shapes, tree comparison |
| `src/modules/core/history/HistoryDiff.js` | Semantic object/component/property diffs (pure) |
| `src/modules/core/history/HistoryMerge.js` | Three-way merge and conflict resolution (pure) |
| `src/modules/core/history/HistoryIndex.js` | The index and its segments on disk |
| `src/modules/core/history/HistoryGit.js` | Grid history to a Git repository and back |
| `src/modules/core/history/HistoryBackups.js` | Which attached files earlier backups held |
| `src/modules/core/history/GitFormat.js` | Git objects, packs, and zips |
| `src/modules/core/history/GitOrigins.js` | Original Git commits, retention, replay and unrelated tracked files |
| `src/modules/core/history/HistoryStore.js` | Blob-backed object store, commit writer, diffs, materialize, retention |
| `src/modules/core/spaces/SpaceManager.js` | Attribution, commit/revert operations, the authoritative snapshot path |
| `src/modules/core/spaces/index.js` | `core.spaces` API, `layer` console subcommands, `files:gc-keep` contributor |
| `src/modules/core/ui/LayerHistoryWindow.js` | The managed `layer-history` window |
| `src/modules/core/ui/HistoryBackup.js` | Shared save, choose, and summary dialogs for backups |
| `src/modules/core/inventory/PrefabHistory.js` | Prefab record shape, definition diff, variant override merge (pure) |
| `src/modules/core/inventory/PrefabHistoryManager.js` | Prefab commit recording, revert, variant merge, publish/pull |
| `test/layer-history.test.mjs` | `npm run test:spaces` |
| `test/history-git.test.mjs` | `npm run test:spaces`; the stored format, real Git round trips, and the frozen samples in `test/fixtures/history/` |
| `test/prefab-history.test.mjs` | `npm run test:prefabs` |
