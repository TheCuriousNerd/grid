# Local Profiles and Data

Grid profiles are local machine identities, not hosted accounts. The profile
picker opens before the engine, world, networking, or installed modules. A
profile password must unlock the signing identity before Grid connects. A guest
profile is the explicit exception: it reopens without a password for fast local
access and can later be upgraded in place without changing its identity or data.

## Where profile data lives

Production Electron uses:

```text
<Electron app.getPath('userData')>/grid_data/
```

On macOS this is normally `~/Library/Application Support/grid/grid_data/`.
`npm run mvp` sets `DEV_LOCAL_DATA=true`, so its data is written to the
repository's `grid_data/` directory instead. Browser development uses the data
directory of the separately started Grid server.

The important entries are:

| Entry | Contents | Encrypted by the profile password? |
|---|---|---|
| `profiles_index.json` | Picker metadata: local profile id, display name, color, public key, and last-used time | No; the picker needs it before unlock |
| `profile_vault_<id>.json` | Private signing key and authoritative profile record | Yes; Argon2id-derived AES-256-GCM key |
| `profile_<id>_<file>` | Profile-scoped spaces, settings, inventory manifests, signed message history, and other server documents | No |
| `blobs/` | Content-addressed file bytes shared for machine-wide deduplication | No |
| `plaza_state.json` | Machine-wide public Plaza state | No |

Guest profiles use the same profile-scoped files and signed identity as full
profiles, but their vault has no secret. Anyone who can access the local Grid
data can open that guest. Use **Cyberdeck → Profile → Security & recovery → Turn
Guest into Full Profile** to add a password while preserving the profile ID,
public identity, worlds, messages, inventory, and preferences.

Browser-only preferences and small caches use localStorage keys under
`grid-profile-<id>:`. They are isolated by profile but are not encrypted.

The password protects the private identity key at rest; it is not full-disk
encryption. Someone who can read the operating-system account can still inspect
unencrypted worlds, cached metadata, and file bytes. Use macOS FileVault (or the
platform equivalent) when the whole data directory needs protection.

## Passwords and backups

- Passwords are never stored. Grid derives a vault key with Argon2id and uses
  AES-GCM authentication so an incorrect password or modified vault fails to
  open.
- The decrypted private key is imported into Web Crypto as a non-extractable
  signing key for the active session.
- **Cyberdeck → Profile → Security & recovery** changes the password or exports
  an encrypted identity backup.
- The profile picker imports that backup. A backup restores the identity and
  public profile; it does not include worlds, messages, inventory, or blob
  bytes.
- Grid cannot reset a forgotten local password. Keep the encrypted backup and
  its password separately.
- Guest profiles cannot be exported as encrypted identity backups until they
  are upgraded with a password.

## Switching, locking, and migration

The Escape menu owns session actions and nothing else: **Switch Profile**,
**Make New Profile**, and **Lock Profile**. Settings, keybinds, widgets, and
module settings live in the Cyberdeck (`C`). Leaving a profile unloads modules
in reverse order so spaces and message history flush before the in-memory
signing identity is dropped, then reloads the profile picker.

An installation with the older plaintext localStorage identity gets a one-time
**Secure existing legacy profile** path. Grid writes and verifies the encrypted
vault before deleting the legacy plaintext identity. On the first secured
startup, existing profile documents are copied and verified in the new namespace;
only then are the unprefixed legacy copies removed so they cannot appear twice or
be mistaken for a second live profile.

## Signed chat

Direct messages and room-chat deltas travel in the existing signed network
envelope. Incoming chat is accepted only after its ECDSA P-256 signature is
verified and the signer matches the message author. Stored direct-message
history retains the signed envelope and is reverified when loaded. Room messages
show a `SIGNED` badge only when their authentication record is valid.
