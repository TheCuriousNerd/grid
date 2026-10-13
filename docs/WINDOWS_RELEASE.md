# Windows draft-release builds

The **Windows draft release** workflow builds unsigned Windows packages on a
Windows 2022 runner. It preserves the current Electron pin and the existing
combined x64/32-bit NSIS installer and portable executable configuration.

After this workflow is merged into the default branch, open Actions → Windows
draft release → Run workflow. Supply the existing draft tag (for example
`v0.0.9`) and its full 40-character source commit. The draft must target that
exact commit; branch names are refused. Leave **Upload verified unsigned Windows
assets to the existing draft** enabled to stage the files, or disable it to
retain them only as an Actions artifact. No release is created or published.

The workflow installs locked dependencies, runs its verification/guard tests,
and invokes `npm run build:win -- --publish never "-c.win.signExecutable=false"
"-c.win.forceCodeSigning=false"` through `cmd` to preserve the configuration flags. No signing certificate or personal GitHub token
is needed. Only the upload job receives `contents: write`; build jobs have read
access and checkout does not persist credentials.

Verification checks both unpacked application architectures and embedded
versions, empty PE certificate directories, installer blockmap coverage, and
updater filename/version/byte size/SHA-512 parity. The retained artifact contains
only the installer, portable executable, installer blockmap, `latest.yml`,
`windows-build.json` (source commit and run provenance), and `SHA256SUMS-windows`.
The Windows checksum manifest supplements other platform checksum manifests.
GUI launch, installation, and update execution are not exercised by this job.

Immediately before upload, the job checks that the release is still a draft,
its version matches, and its target is the exact build commit. Existing assets
are preserved. A rerun accepts already-uploaded identical bytes, but refuses a
same-name asset with a different size or digest. A fresh remote audit checks the
new assets and that pre-existing assets remain unchanged. Build artifacts are
retained for 14 days even when upload fails, so completed builds can be recovered.

Pull requests changing this workflow or its helper run the same Windows build
and verification with the PR's base application commit. PR runs never upload to
a release. This lets packaging be validated before the manual workflow is merged.
