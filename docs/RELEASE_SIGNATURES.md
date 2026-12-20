# Verify a Grid Zero download

Download the package, `SHA256SUMS`, `SHA256SUMS.sig` and
`SHA256SUMS.ml-dsa-65.sig` from the **same release**.
Leave the filenames and bytes unchanged. Use the expected version from a
trusted announcement. A valid signature can also belong to an older release.

## Official signing keys

The key ID is `grid-zero-release-2026-01`. The Ed25519 SHA-256 fingerprint of its
DER-encoded SubjectPublicKeyInfo is

```text
cd659df7deaf269f989002b1cfb6d4df12b26c6236ab72425016eb55e25f9960
```

```text
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAYoK9HUWjztqK0Nr9YaFPPAy13xkgktgyjxVmqtvQwB4=
-----END PUBLIC KEY-----
```

The release ML-DSA-65 public key has this SHA-256 fingerprint (SPKI DER).

```text
4e83ab6fac2253212c3b18f42f822797cef6534eb765a2f9f833e1b511527165
```

The [release key file](../electron/release-keys.js) contains both public keys.
The [core image keys](../server/core-image-trusted-keys.json) have a separate
ID, `grid-zero-core-2026-01`. Their SHA-256 fingerprints (SPKI DER) are

| Core algorithm | Fingerprint |
| --- | --- |
| Ed25519 | `45a43c44b2323a7a4554dd9887cbc7e23bc8b0cf9fc9420f2ea2a568a42ae471` |
| ML-DSA-65 | `29288e5dee1ecfea677743adf7af731d6483068306f3592b41207c2806e5262b` |

Run `node scripts/check-signing-pins.mjs` in a trusted checkout to display
all four fingerprints. Compare each one with its role and algorithm.

Check both release keys against a copy you already trust or the independent
[project website](https://gridzero.dev/). A replacement key served with a
tampered download could validate the replacement too. Stop if the keys
disagree or verification fails.

## Using Node.js on any desktop

From a trusted Grid checkout with a supported Node.js 24 or 26, run the following.
The last argument is the exact filename inside the download directory.
The verifier uses only Node built-ins. Substitute the version and filename
for your platform.

```sh
node scripts/verify-download.mjs 0.0.42 /path/to/downloads Grid-Zero-Setup-0.0.42.exe
```

On Windows, for example, in PowerShell:

```powershell
node scripts/verify-download.mjs 0.0.42 "$HOME\Downloads" Grid-Zero-0.0.42.exe
```

A successful check prints the signer, version, source commit and checked
filename. Omit filenames to verify all 17 assets. To export the current
public keys, run `node scripts/verify-download.mjs --public-key`.

## What the signatures cover

The two detached files contain raw Ed25519 (64 bytes) and ML-DSA-65
(3309 bytes) signatures over the same complete UTF-8 checksum
document, including the three comment lines, sorted filenames and final LF.
Together they authenticate the maintainer's approved bytes. They cannot guarantee the
software is safe, the build is reproducible or the release is the newest.
Windows may still warn about unsigned programs. macOS signing and notarization
and the separate core-image signature remain independent checks.

Older Ed25519-only updaters can still authenticate the transition release
using their existing policy. To check both signatures on that first upgrade,
use the manual verifier from a trusted upgraded checkout.

The packaged desktop updater checks the signed document and platform feed
before downloading, then hashes the cached installer twice, including just
before installation. It rejects versions at or below the running version,
versions below the highest authenticated candidate on that installation,
and changed manifests for the same remembered version. Removing the local
app data discards that record. The check cannot detect a server withholding
a newer release. A routine check for availability is informational.

Use the manual steps for a first installation, portable builds, saved HTML
or other downloads outside that updater. Source checkouts follow Git.
The core installer independently verifies its own image signature.

## Rotation and recovery

Maintain the release keys in [the shell trust list](../electron/release-keys.js).
The updater never imports a key from a release. For planned rotation, ship
a transition shell trusting both sets while the current set still signs
releases. Verify adoption, switch the active signer and update the independent
fingerprints, then remove the retired key in a later shell. Clients that miss
the transition may require a manually verified upgrade. Never replace files
under a signed version. Issue a higher version for fixes or rollbacks.

If either release secret is lost, restore a protected backup offline and match
the public fingerprint before use. If compromise is possible, stop signing,
announce the incident independently, and distribute a manually verified
replacement shell with the compromised key removed. Installed shells that
still trust a compromised key cannot rely on an update signed by it alone.
Forks should replace the keys, publisher identity and feed together.
