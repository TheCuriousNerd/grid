# Module registry v1

The Cyberdeck Modules tab offers Browse and Installed & runtime views. Browse
includes the three client modules shipped with Grid, the default registry, and
up to ten profile-local additional registries. Searches cover name, id,
description, and source. Removing a registry does not uninstall modules.

The build defaults to the [Grid module registry repository](https://github.com/TheCuriousNerd/grid-module-registry).
Set `VITE_GRID_MODULE_REGISTRY_URL` to override it with an HTTPS `index.json`
address or GitHub repository/blob URL. If a registry is inaccessible or rate
limited, Browse reports the error and still shows the bundled modules.

The `index.json` in this directory is a sample catalog. A public catalog must
point to sources that Grid clients can read.

## Official registry verification

In Grid 0.0.43, open **Cyberdeck → Modules → Browse → Registries and GitHub**.
The official registry shows **Verified** and a revision number after both
signatures pass. An empty registry still leaves the bundled modules available.
Independent registries remain usable with their own distribution policies.
Grid labels them separately and does not apply the official keys to them.

Grid asks GitHub for the commit SHA alone using `application/vnd.github.sha`.
This keeps the response size independent of the commit patch. At that single
commit, Grid downloads the index (512 KiB), history (8 MiB), publisher records
(1 MiB) and signature envelope (8 KiB). It checks the exact signed bytes with
the bundled Ed25519 and ML-DSA-65 keys for `grid-zero-registry-2026-01`.
See the [signing format and key fingerprints](https://github.com/TheCuriousNerd/grid-module-registry/blob/main/SIGNING.md).
Official entries must also supply a client integrity pin. A registry signature
authenticates the catalog. Review the module source and permissions separately.

Grid stores the last verified public snapshot in IndexedDB, shared by profiles
on the same browser origin. It rejects earlier revisions and different content
at the same revision. A fresh origin or clearing site data resets that local
history. Signatures alone cannot establish that a first download is the latest.
If verification or a network request fails, Grid rechecks the saved snapshot
before showing it with a timestamp and warning. Cached entries are read-only.
Refresh successfully to install or update. Without a usable cache or access to
the database, the official registry stays unavailable.

## Index format

The top level is `{ "format": "grid-module-registry", "version": 1,
"modules": [...] }`. Entries have:

- `id`: external module id, never `core.*`; unique within one catalog.
- `name` and optional `description`: plain display text.
- Either `repository`: a GitHub repository URL, with optional `path` to a
  directory containing addon.json or a single JavaScript file; or `url`: an
  HTTPS single-file JavaScript source address.
- Optional `integrity`: `sha256-` followed by 64 lowercase hex digits. A mismatch
  blocks review. Without a supplied pin the fetched review snapshot is hashed.

The index is limited to 512 KiB / 200 entries. Responses omit credentials. GitHub
repository addresses resolve HEAD (or an explicit tree/blob ref) to a commit SHA.
Module repositories resolve to their current commit when reviewed; installed
source stays pinned until explicitly replaced through Grid's existing controls.

## Direct GitHub modules

Paste a repository URL, a tree URL selecting a directory, an addon.json blob URL,
or a JavaScript blob URL in Registries and GitHub. The resolver reads a bounded
Git tree and addon.json manifests at a fixed commit; it never evaluates source
to discover modules. It lists up to 20 manifests. A repository without manifests
can expose one unambiguous root module.js/module.mjs/index.js/index.mjs. Ambiguous
or truncated trees require a specific file/folder URL. Branch names containing
slashes should be replaced with a commit SHA in the URL to avoid URL ambiguity.

Review & install fetches at most 1 MiB of source, uses the existing lexical scan
and review window, and installs the exact reviewed bytes with their integrity
pin only after the user clicks Install. Catalog descriptions are data, not trust
endorsements. Existing module loading, permission, safe-mode, and lifecycle
checks apply. This is a client-entry installer: addon.json server files are not
downloaded or provisioned, and source dependencies must already be bundled.
