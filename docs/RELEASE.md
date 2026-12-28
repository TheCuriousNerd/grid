# Verifying a Grid Zero release

## Release preparation and pull requests

**Open a pull request, including a draft PR, only when the maintainer
explicitly asks for one.** A request to prepare a release for publication
can include building and verifying packages, writing release notes, creating
an unpublished GitHub release draft and uploading the verified assets.
Publishing requires separate explicit approval.

If the intended version is already set in the package and lockfile, use it.
Do not bump it again or open a PR just to record release notes or inventory
changes. If the maintainer requests a PR, include any required release
documentation in it.

## When to change a version

The maintainer chooses when to prepare a release. Merge ordinary PRs without
changing release versions or adding files under `docs/releases/`. Collect
user-facing changes and compatibility warnings in the PR descriptions. A
batch of fixes and features can ship together under one new version.

| What ships | Version and documentation |
| --- | --- |
| Desktop shell and accompanying downloads | Choose a new version above the last published shell. Update `package.json` and both root versions in `package-lock.json` together. Record tested older shells in `verifiedCoreShells` for this version, or use `[]` for none. The accompanying core uses the same version. Write one consolidated release document. |
| Standalone core image | Use the [core build options](CORE_IMAGES.md) to set its own release version and tested shell range. Keep the shell version unchanged. Summarize routine updates in the release description. Add a document for milestones, breaking changes, migrations or significant compatibility changes. |
| Independently distributed module | Advance its version when distributing an update. Keep the client manifest and `addon.json` aligned when both exist. Built-in modules inherit the core version. |

Change data schemas and protocol versions when their compatibility changes.
Ship necessary migrations with the implementation. Registry revisions advance
when signing a changed catalog and are independent of Grid releases.

### Development builds

Use the Git commit and core image ID to identify intermediate builds. Vite
development sessions and `npm run build -- --mode development` show a label
such as `0.0.43-dev+8b7754b8f9c8` in About, the profile picker and console
`status`. The revision is captured at startup. Restart Vite after switching
commits. Without a Git checkout the label ends in `-dev`. Production builds,
update comparisons and compatibility checks use the numeric package version.
Keep track of local edits separately.

### Shell release notes

Prepare `docs/releases/<version>.md` in the release source commit.
During Alpha, start with `# Grid Zero <version> — Alpha`. Include highlights, upgrade instructions,
compatibility limits, exact installer and standalone HTML filenames, and
the matching source archive link. See the [0.0.43 example](releases/0.0.43.md).
The `build` rehearsal works without release notes. Both `assets` and
`distribution` require the matching document and check its contents.

Use a regular GitHub tag such as `v0.0.43` for the exact release commit.
Include Alpha in the title. Keep the draft private until the maintainer
approves publication. Do not reuse a published version for changed downloads.

## Review the terms

The [root license](../LICENSE.md) applies to this distribution from
December 19, 2026. The historical grant takes effect only upon the first
authorized public distribution of Grid Zero under these terms.
`node scripts/licensing.mjs preview` prints the approved root notice without
writing files. The inventory check rejects missing, untracked or altered
root notices and inconsistent package metadata.
Review [the terms](../licensing/TERMS.md), [three permissions](../licensing/PERMISSIONS.md),
[earlier source coverage](../licensing/README.md#earlier-versions-in-git),
[branding](../licensing/BRANDING.md) and [contribution terms](../CONTRIBUTING.md).

Recheck the signed contributor grant and the historical index against the
final source. Never put private grants or tester records in a release.

On incoming PRs, the contribution job runs the base validator over the new
commits when the base has adopted the terms. Check that the workflow itself
has not been weakened. Require contribution, inventory and notices in branch
protection before accepting submissions. Confirm the owner bypass and check
coauthor authority separately. Do not backfill historic sign-offs.

## Public key preflight

Before tagging or packaging a release, run `node scripts/check-signing-pins.mjs`
on a supported Node 24 or 26. Compare all four SHA-256 SPKI fingerprints with
independent records. Stop if a pin is missing or differs. The official signer
also runs this check for key types and separation before reading secrets.

The [verification guide](RELEASE_SIGNATURES.md#official-signing-keys) lists
the four fingerprints. Keep the release and core signing pairs separate.
Verify encrypted backups by restoring each key and checking its public
fingerprint. Keep private keys and recovery material outside source control.
Distribute the release fingerprints through an independent channel.

## Build checks

Use a clean checkout and locked dependencies. Set `SOURCE` to the independently
confirmed full Git commit ID. Keep signing credentials out of test environments.

```sh
npm ci
node scripts/licensing.mjs check
npm run notices:check
npm run build:web
npm run build:core-image
node scripts/verify-release.mjs build "$SOURCE" dist-core-image
```

Preserve the web build before packaging desktop apps, which replace `dist/`.
The verifier installs only into disposable storage. For an unsigned image
it first requires rejection, then enables Developer Mode only there. It
checks every declared earlier shell version against the current verifier.
Run actual boot and rollback tests on the earlier shells as well.

## Desktop and download checks

Use the [Mac build guide](MACOS_BUILDS.md), [Windows workflow](WINDOWS_RELEASE.md)
and `npm run build:linux` with publishing disabled. Verify each unpacked
`resources/app.asar` with `npm run notices:verify -- PATH`. Verify the
universal Mac signatures, notarization, stapling and archive integrity
separately. Check clean installation, updates and rollback on available
hardware. Record the limits of emulated tests.

Stage only the following 17 files in an empty directory outside the checkout.

- Universal Mac ZIP, DMG, their two blockmaps and `latest-mac.yml`.
- Windows installer, portable executable, installer blockmap, `latest.yml`,
  `windows-build.json` and `SHA256SUMS-windows`.
- Both Linux AppImages, `latest-linux.yml` and `latest-linux-arm64.yml`.
- The exact standalone `grid.html` and matching `.gridcore`.

Run `node scripts/verify-release.mjs assets "$SOURCE" "$DIRECTORY"` from
the web checkout. This checks the allowlist, feed filenames and hashes,
blockmap coverage, Windows provenance, Linux architectures, web bytes and core image. It does
not authenticate Apple signatures or prove the origins of desktop builds.

## Sign the downloads

Use the tagged source checkout on a trusted signing machine. Verify the
official key fingerprints against your independent record and review the
signing scripts before granting access to the key. Keep both private keys
outside the checkout, staging directory and CI. Sign after packaging,
notarization, stapling and all final byte changes.

```sh
GRID_RELEASE_ML_DSA_65_KEY_PATH=/secure/path/release-ml-dsa-65.pem \
GRID_RELEASE_SIGNING_KEY_PATH="$HOME/.grid-release-signing/grid-zero-release-2026-01.pem" \
  node scripts/sign-release.mjs "$SOURCE" "$DIRECTORY" "$NEW_SIGNATURE_DIRECTORY"
```

Use a new output directory outside the checkout and the 17-file directory.
The command runs the distribution verifier, requires a signed core image,
checks the release signer against the shell pin and rechecks every asset.
Only use output from a successful run. Add `SHA256SUMS`, `SHA256SUMS.sig` and
`SHA256SUMS.ml-dsa-65.sig` to the GitHub draft alongside the 17 assets. Download
all 20 into a clean directory and check them again before publication.

```sh
node scripts/verify-download.mjs 0.0.42 "$DOWNLOADED_DIRECTORY"
```

The [verification guide](RELEASE_SIGNATURES.md) covers individual files,
key rotation and recovery. The lower-level distribution verifier alone
produces an unsigned checksum document.

Review the full source archive and build inputs against the binaries.
Verify the immutable draft target, the tag and every uploaded size and hash.
Verify signed-out access to the matching source, notices and actual downloads
at launch. The verification commands cannot upload files or publish a release.
