# Subversion in Grid Desktop

Grid Desktop can open a Grid project from a clean working copy or read its visible history at an HTTPS URL. Opening a project and merging are read-only on the server. Publishing is a separate action that requires native approval. Web-only Grid cannot start a host client.

## Opening a project

1. Install the Subversion command-line tools. On macOS and Linux Grid searches /opt/homebrew/bin, /usr/local/bin and /usr/bin. On Windows it looks in the bin directories under TortoiseSVN, VisualSVN or Subversion in Program Files. Include the CLI component. Tests that create repositories also need svnadmin.
2. For a world, open Layer History → Branches & sharing → Open SVN as the active layer owner with restore permission. For a Prefab, use Open SVN in the Prefab menu. Import base and nested Prefabs first, then the linked world.
3. Select a clean working directory for one offline snapshot. For history, enter the HTTPS project directory URL and approve the connection in the native prompt. The system client uses its configured certificate trust and existing credentials. Sign in separately with SVN first if necessary. Never paste credentials into a project URL.
4. Check the repository-relative path, revision numbers, object preview and unavailable attachments. World versions appear in Imported history. Use Review to compare with the live layer before opening a separate layer or applying any changes. A Prefab asks for a separate confirmation before adding it or replacing its existing definition. Replacement can affect linked instances.
5. Choose **HTTPS project or branch** for an editable path or **HTTPS tag** to mark that exact repository UUID and directory read-only in this profile. Open a tag as a project or branch again to change the designation. Grid follows visible copies. It does not infer a tag from its directory name. Server authorization remains authoritative.
6. Reopen the same URL to pull changes. Grid reads log pages of 64 revisions, revalidates visible metadata and fetches changed or uncached file content. Reads of the same URL in the same window can reuse up to 96 MiB of completed file reads after cancellation. Close or reload the window to drop that cache. A cold read still examines the complete visible history. Unchanged versions share their existing content and commit IDs. A pull never updates a layer automatically.

## Review and merge

Start from an imported version. After editing in Grid, open the same project URL again. Grid compares the last accepted SVN version, local work and the incoming version. A fetched revision alone does not advance the accepted base. A clean working copy snapshot has no earlier history to use as a merge base.

For a layer, review the incoming version and choose Merge. For an existing Prefab, opening the project starts a merge review. Independent fields can combine even on the same object. When edits overlap, compare the three values and choose local, incoming or a manual JSON value. For example, enter `"Oak"` for a string. Competing moves, changed attachments and edits to a deleted object require review. An array whose identities or order changed may need a whole-array decision. Cancel to leave local work in place. Reopen the URL to review a cancelled Prefab import again.

Grid checks the local version and permissions again and saves a checkpoint before applying the merge. If the review is stale, start it again. A merge has no server side effects.

## Manage a project

Choose **Manage SVN** in the owner’s layer history tools or a single Prefab’s menu. The panel shows the accepted revision, recorded changes and incoming reviews. **Check server revision** checks the latest visible change to that path. Unrecorded edits are outside that comparison.

- **Create branch** makes a server-side copy at the accepted revision. Install `svnmucc` alongside `svn`. Enter a repository-relative path such as `branches/workshop` with an existing parent. The destination must be new. Open its URL separately to work on it. A branch copy does not include unpublished edits.
- **Reserve a file** and **Release a file lock** take a project-relative path such as `objects/1a/lamp.json`. These use SVN URL locks. A lock token stays outside Grid history. Grid cannot publish through a reservation from its private checkout, so release the reservation first. Grid never forces an unlock. A tag offers only inspection and recovery.
- **Review publication** checks the local journal against the server. For a verified submission, resume the original publication to record its receipt or pull to review it. If the server still shows the old base, **Archive attempt** permits a new manual submission. Only archive after independently confirming the original transaction ended without committing. A network timeout alone cannot establish that. Archived journals remain in the local application data directory and can contain paths and log messages.

## Publish queued changes

1. Record Grid versions after accepting an SVN base. A reviewed merge can also supply the new base. Use **Publish to SVN** in the layer history tools or the Prefab menu. Enter the original HTTPS project URL and a single-line log message. The default publishes only the oldest pending version. Repeat to approve the next revision. To publish the combined result, explicitly group all pending versions. Review the included IDs in the native prompt. The local graph stays intact.
2. Approve reading the destination. Grid checks the repository UUID, directory, revision and base contents, then prepares a private sparse checkout. Your working copy is never used for submission. Changes elsewhere in the repository can advance its revision without invalidating this directory.
3. Review the field changes in the bounded summary. Inspect the full version in History for long or truncated values. Check the exact destination, paths, additions, modifications, deletions, attachment sizes, new properties and log message. **Publish revision** authorizes one permanent SVN commit. The server enforces write permissions. To undo an accepted commit, publish a compensating change.
4. Grid rechecks staging, journals a unique operation ID locally and includes it in the log. It verifies the preceding project revision, all tracked Grid files and visible properties before saving the new base. If another writer changes the same project during submission, SVN can accept both commits. Grid leaves the existing base in place and requires a pull for review. If the connection or local save failed, retry the same version and URL. **Verify only** checks the journal against SVN without sending another commit. If the outcome remains uncertain, inspect the server log for the operation ID. Do not delete the journal to force a retry.

Publishing supports up to 512 pending versions and 100 changed files including the manifest and 128 MiB of changed content within the import limits. All referenced attachments must be available. Unreferenced assets are not garbage-collected on the server. Grid keeps existing paths after repository renames and leaves unrelated files, empty directories and links alone. It preserves custom properties, executable flags and merge tracking, writes the configured line endings, and reads unexpanded SVN keywords. Expanded keyword values, deletion of files with properties, active locks and files marked `svn:needs-lock` require separate review in SVN. Publishing never steals or releases a lock. Manual conflict resolution applies to Grid fields, not arbitrary SVN properties.

## What travels with a revision

Each publication includes a version 1 `.grid-svn.json` with format `grid-svn`, the preceding operative SVN revision (`base`) and the ordered Grid commit IDs (`commits`). A fresh import recovers those unverified IDs as source metadata. They describe the last Grid publication. Other SVN clients may leave that file unchanged across later edits or copies. Use the path history and operation log to identify the publication itself.

The manifest supplies attribution only. Keep a full Grid or Git backup for original objects, signatures and arbitrary branch history. A checkout alone cannot reconstruct them. An unsupported or damaged manifest stops import and publication. Preserve the original before repairing it in SVN. Older projects without a manifest remain readable.

## Project layout

Choose the directory holding the visible files from a Grid Git export. Do not track .git, .svn, credentials or Grid profile data. A world needs grid.json with {"format":"grid-history","version":1,"kind":"world"}, world.json with its components and layerInfo, and objects/**/*.json for its entities. Prefabs use kind "prefab", prefab.json and one prefab:definition record with a matching definition ID. Assets use their SHA-256 names under assets/. A missing file, omission note, pointer or mismatched payload cannot supply trusted attachment bytes. Ordinary source directories do not become worlds.

## Scope and limits

- Offline reads require a clean, full, single-revision checkout with stored pristine files. Untracked files and external projects are excluded. Resolve changes, conflicts, switches and sparse checkouts outside Grid. A symlink cannot provide a Grid record or asset. Case and Unicode collisions and unsafe path segments block import.
- The desktop client pins the repository revision before reading. It follows visible copies, preserves property metadata, and records the revision that changed the selected directory separately from the last revision examined. A deleted and recreated path starts a new lineage. A snapshot has no inferred parents. The optional source cursor is a cache, not a retention root.
- Only server-visible paths can be inspected. Missing log data or a changed previously imported ancestor can stop an import. The server may silently omit restricted paths. Confirm completeness independently before replacing local content. Each visible version must have a readable Grid layout.
- Treat SVN authors as unverified. A subsequent Grid backup can include repository UUIDs, relative paths, author names, messages, copy paths, properties and past content. Externals definitions are redacted and never followed.
- One read supports up to 2,048 relevant versions, 150,000 file entries across all versions, 5,000 project files per version, 50 MiB per file, 8 MiB per metadata response and 192 MiB of total client output. Individual commands time out after 30 seconds and the read after three minutes. Use an offline snapshot for larger histories.
- Perform renames, branch deletion, SVN merges and property editing with a separate SVN client. Grid reads copy history and preserves mergeinfo without turning it into additional Grid parents. Open external projects separately. Grid never traverses externals or automatically submits changes across repositories.

## Compatibility matrix

| Environment | Transport and client | Qualification |
| --- | --- | --- |
| macOS 26.6.2 ARM64 | SVN 1.15.0, Git 2.98.0 | Local checkout, disposable repository round trips, grouped publication, stock merge and linked Git ancestry verified |
| macOS loopback | Authenticated svnserve | Reader, anonymous denial and restricted paths verified with a disposable account. This transport is test-only. |
| Linux ARM64, Debian 12 | SVN 1.14.2, Git 2.39.5 | Local repositories and authenticated Apache HTTPS with a test CA, including publication, locking and a fresh checkout. Git reftable unavailable in this Git version. |
| Linux ARM64, Debian 13 | SVN 1.14.5, Git 2.47.3 | Local SVN, Git including reftable, layer and Prefab compatibility suites passed |
| Windows x64, GitHub Actions | Apache Subversion 1.15.0 from VisualSVN | All 245 SVN, layer and Prefab tests passed without skips. Includes native CLI publication, authentication and recovery. Interactive Windows desktop testing remains pending. |
| Electron on macOS | HTTPS prompts | Native cancellation verified. The desktop reader separately rejected an untrusted certificate. |
| Browser and standalone | None | No host SVN access |

The desktop URL picker accepts HTTPS only. Local repository URLs in automated tests do not enable file URLs in the renderer. The tested version is not a minimum-version guarantee. Qualification requires `svn`, `svnadmin`, `svnserve`, `svnmucc`, Git, Git LFS and OpenSSL on the test machine. Check skipped counts before reporting coverage.

Run `npm run test:svn` for disposable repositories and adapter tests. Run `npm run test:prefabs` and `npm run test:spaces` for linked Prefabs and the layer and Git compatibility suites.
