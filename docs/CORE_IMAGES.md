# Core Images

Grid can update its JavaScript core without replacing the Electron application.
The installed application remains the recovery runtime; a core image is a
complete, verified module graph selected before `Engine` initializes any
`core.*` module.

This is a boot overlay, not an in-place patch of an already-running world:

```text
signed Grid application / server runtime
  ├─ Electron main + preload and native integrations
  ├─ profile gate and transport selection
  ├─ Engine + ModuleManager
  ├─ core-image verifier, selector, and rollback state
  ├─ bundled core (always available)
  └─ selected core image (optional, all core modules as one ESM graph)
```

The [core image contract](../shared/core-image-contract.js) lists the required
modules in boot order. An image may replace first-party JavaScript module
definitions such as `core.ui`, `core.network`, or `core.entities`. It cannot
replace Electron main/preload, host filesystem authority, server access guards,
the verifier, the boot selector, crash recovery, or the packaged-app updater.
Changes to those layers still require a full application build.

## Boot and rollback

Installed images live under `grid_data/.core-images/`; this directory is
machine-wide and is not exposed through the general storage API. Activation is
an atomic state change:

1. Grid verifies the manifest, compatibility range, signature policy, exact
   file catalog, sizes, and SHA-256 hashes.
2. The selected image is recorded as **pending**. The currently confirmed image
   remains active and last-known-good.
3. On reload, the renderer imports the pending image and validates that it
   exports the complete ordered core module set.
4. Only after module readiness and startup-space restore finish does the
   renderer confirm the boot. The host then promotes the image to active and
   last-known-good.
5. An import/contract failure clears the pending choice and starts the bundled
   recovery core immediately. An initialization failure clears it and reloads
   a pristine page with the previous active image, or the bundled core when no
   prior image exists. If the whole process exits during startup, the surviving
   boot-attempt record causes the same rollback on the next launch.

Every boot re-hashes the selected image before it is served. A missing or
modified file therefore falls back before its JavaScript is evaluated.
Other devices receive the image gzipped, compressed from the bytes that passed
that check; the installed files and the `.gridcore` format are unchanged.

Core image v1 requires data schema `1`. Images must keep their durable data
backward-compatible with the bundled core; irreversible schema migrations do
not belong in this mechanism.

## Building a local or branch image

Install dependencies in the checkout, then run:

```bash
npm run build:core-image
```

The build emits an unpacked image plus a portable `.gridcore` artifact under
`dist-core-image/` (ignored by Git). It bundles all core definitions, shared
classes, workers, and dynamically imported chunks into one coherent ESM graph.

An image supports its build shell and later patches in the same minor series.
It also supports the older patches listed for that exact release under
`verifiedCoreShells` in `package.json`. The dual-signed 0.0.42 Alpha image requires the new 0.0.42 shell
and supports later patches
through the end of the 0.0.x series. Beta starts a separate series at 0.1.0.
Install the Beta shell before selecting a Beta image.

For each new release, test the candidate on each earlier shell you want to
support. Check installation, boot, startup confirmation and rollback with
isolated data. Review changes to the backend, preload, API and storage. Leave
out versions that need a host update or a security fix. Record passing shell
versions under the new release number and rebuild before signing. For example,
a 0.0.45 build listing only 0.0.41 and 0.0.44 allows 0.0.41 and 0.0.44 onward
within Alpha. It skips 0.0.42 and 0.0.43.

A new version without a list or a separately labeled branch image starts at
the build shell. Older images retain their signed compatibility ranges.

`--version` labels the image independently of the shell. Use `--requires-shell`
to override the default after testing the intended hosts. The core API,
data schema and signature checks still apply.

```bash
npm run build:core-image -- --channel branch
npm run build:core-image -- --version 0.0.7-alpha.1 --commit <git-commit>
npm run build:core-image -- --requires-shell ">=0.0.6 <0.1.0"
```

For a running local Grid server, Cyberdeck → System → Updates → Core runtime can
install the file. A source checkout can also build, upload, and select it in one
command after Developer Mode has been enabled:

```bash
npm run build:core-image -- \
  --channel branch \
  --install http://localhost:312 \
  --activate
```

`--activate` schedules the image for the next reload; it does not hot-swap a
partially initialized core into the current world.

For branch testing, build from an isolated worktree checked out at that branch
or commit. The manifest records the commit supplied by `--commit` (the current
`HEAD` by default), so the running status remains attributable even when the
shell version is unchanged.

## GitHub images

Attach the `.gridcore` file to a GitHub Release. A local Grid owner can then:

- click **Install latest GitHub core** to select the first `.gridcore` asset on
  the latest release;
- paste a specific GitHub asset/API URL into **Install URL**; or
- run `update core latest` / `update core install <github-url>`.

Public downloads need no credentials. Private feeds can use a read-only GitHub token. The
host downloader accepts HTTPS URLs only from GitHub and GitHub-controlled
content hosts, bounds redirects and total bytes, and never sends the token to a
redirected content host.

Installation and activation are separate. A downloaded image never starts
merely because it was fetched.

## Signing and Developer Mode

Starting with 0.0.42, install the new shell first. It rejects older single-signed
images even if their shell ranges overlap. Older shells reject the new signature
format. Use the bundled core until a compatible dual-signed image is available.
Node 22 hosts without native ML-DSA support must upgrade to supported Node 24
or 26 to use signed images.

The runtime requires Ed25519 and ML-DSA-65 over the same canonical manifest.
Each trusted ID selects two SPKI PEM strings (`ed25519` and `mlDsa65`) in
`server/core-image-trusted-keys.json`. The application bundles both public keys.
Check the [core fingerprints](RELEASE_SIGNATURES.md#official-signing-keys)
before signing. Keep private keys in owner-only files outside the repository.

```bash
GRID_CORE_IMAGE_SIGNING_KEY_PATH=/secure/path/core-image-ed25519.pem \
GRID_CORE_IMAGE_ML_DSA_65_KEY_PATH=/secure/path/core-image-ml-dsa-65.pem \
GRID_CORE_IMAGE_SIGNING_KEY_ID=grid-zero-core-2026-01 \
npm run build:core-image
```

The signed payload covers the manifest, including every file hash and the derived
image id. Adding or rotating a trusted public key is a recovery-runtime change
and therefore ships in a full signed application release.

Unsigned images are rejected unless the local machine owner explicitly enables
**Developer Mode**. That switch is intended for images built from a local
worktree or reviewed branch. It is host-machine guarded: a LAN/mobile renderer
cannot enable it, install an image, or change the active selection. Turning it
off deactivates any unsigned configured image and schedules a return to bundled
core on reload.

## Controls and diagnostics

Cyberdeck → System → Updates shows the shell and running core separately, the
configured pending/active image, trust state, installed images, file/URL install
controls, and the bundled recovery choice.

The **Installed images** list has a **Delete** button for each image, with build
identity and running/configured state beside it. Deletion asks for confirmation
of that exact image. Protected images show why deletion is disabled: active,
pending, served in this server session, or needed for rollback. To remove the
running image, select **Use bundled core**, then restart Grid before deleting
it. A renderer reload alone does not release an image served by the backend.
Deletion requires a supporting full app/server; installing a newer core image
cannot add deletion support to an older backend.

The console equivalents are:

```text
update core status
update core list
update core latest
update core install <github-url>
update core activate <image-id>
update core bundled
update core dev on
update core dev off
update core reload
```

**Reload into selection**, `update core reload`, and AI Dev's core reload action
reload the renderer in the existing desktop window. Ordinary `update restart`
still relaunches the app when a shell/server update requires it.

The recovery shell shows a short loading curtain and hands supported desktop
windows to the new core after startup. Their registered kind, params, geometry,
stacking order, minimized/maximized state, and body scroll position are retained.
Browser panels also retain each window's ordinary tabs and active tab; incognito
and sign-in-flow tabs are excluded. Placed windows use their existing world
restoration path, so they are not duplicated. A kind can supply
`captureReloadState()` in its window options and read that serializable value as
`context.reloadState` in its builder (`context.restoring` is true).

The handoff is one-shot sessionStorage data, bound to the current profile and URL
and expiring after two minutes. It contains no authentication grant and does not
bypass the profile gate. Safe boot skips it, missing kinds are skipped, and a
failed image can still roll back. Both the recovery shell and selected core need
this support; older versions still reload but may not restore desktop windows.
Arbitrary DOM state, unsaved forms, running media, and live browser guests cannot
survive a clean core boot. Module authors must explicitly capture additional
presentation state they want to carry; it must not include credentials or grants.

Immediately before navigation, `core:before-reload` runs as an awaited,
owner-scoped hook. AI Dev uses it for a separate, two-minute, one-use connection
handoff authenticated by its server; this is not part of the window presentation
record and never bypasses profile unlock. It retains an already enabled testing
connection across a deliberate core reload, not across app/server shutdown.

For developer edits that truly need to update while Grid remains open, the Vite
development runtime still uses the existing module-aware HMR path. Core images
v1 intentionally switch only at a clean boot. A future live image transaction
would need whole-set staging and rollback across every loaded module; loading a
few arbitrary newer files would break shared class identity and lifecycle
ordering.

## Verification

Run the focused suite and both builds after changing this system:

```bash
npm run test:core-images
npm run test:modules
npm run test:update
npm run build:core-image
npm run build
```

The focused suite covers signature policy, compatibility, hashing, activation,
confirmation, explicit failure rollback, process-crash rollback, host-route
authorization, and renderer fallback. A browser smoke test should additionally
confirm `window.gridCoreRuntime.source === "overlay"` and all core modules are
loaded from a served image.
