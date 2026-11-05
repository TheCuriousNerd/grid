# Local Profiles and Data

Grid profiles are local machine identities, not hosted accounts. The profile
picker opens before the engine, world, networking, or installed modules. A
profile password must unlock the signing identity before Grid connects. A guest
profile is the explicit exception: it reopens without a password for fast local
access and can later be upgraded in place without changing its identity or data.

## Launch flags

The desktop app accepts two flags that decide how a window starts. Electron
forwards them to the renderer as boot parameters (`?guest=1&discoverable=0`), so
a browser launch can use the same query string:

| Flag | Boot parameter | Effect |
|---|---|---|
| `--guest` | `guest=1` | Opens the guest profile immediately, creating it on first run, without showing the picker |
| `--discoverable` / `--discoverable=off`, `--hidden` | `discoverable=1` / `discoverable=0` | Starts the session announced to the local network, or hidden, whichever the flag says |

```bash
npm run build
DEV_LOCAL_DATA=true node_modules/.bin/electron electron/main.js --guest --discoverable=off
```

A value that is neither an on- nor an off-spelling is ignored rather than
guessed, so a typo cannot announce a session that asked to stay hidden.

The flags describe the launch, not every window. They open the first window; a
window opened later — which on macOS happens when the app is reactivated after
its last one closed — starts at the picker, as does the window that Switch
Profile, Make New Profile, Lock Profile, or Delete Profile reloads.

Within that first window the two parameters differ. `guest` stays in the URL,
because it names the profile the window opens and a reload should open it again.
`discoverable` is spent as soon as the session is entered, because by then it
lives on the profile: leaving it in the URL would let an in-session reload
re-apply it over a change made from the Network panel.

## Discoverability before unlock

Discoverability is stored per profile in `profile_<id>_user_settings.json`, and
`core.network` reads it before it opens its socket, so a session enters in the
state it last left. Two places set it:

- The **Discoverable** switch in the corner of the profile picker. Untouched, it
  shows what the profile the current view would open saved last time. Touched,
  it stages that choice for whichever profile is actually entered — the picker
  never writes to a profile that is not opened. With the launch flags above, it
  is the only way to start a session hidden.
- **Network panel → Discoverable** (`N`), or `net discoverable on|off`, once a
  session is running.

A launch flag overrides the stored value for the profile it opens and is saved
there, so the next launch without flags keeps that state.

**Mobile access** lives in **Cyberdeck → System → This Grid server → Server administration**.
It is machine-wide rather than per profile: it lets phones and other devices on
this machine's network or tailnet connect as Grid renderers. The server owner
and appointed administrators can change it from the host machine, using a
challenge-bound signed request. The profile picker and General settings do not
expose this switch. An unclaimed server must be claimed before it can be changed.
Existing saved access state is preserved.

**Allow guest profiles**, in the same Server administration section, defaults
to on for existing and new installations. The owner or an appointed administrator
can turn it off through a host-local, challenge-bound signed request. Turning it
off immediately disconnects local guest sessions, hides guest entry in the picker,
and blocks guest creation, guest launch flags, and existing guest vault/scoped
document access. Full profiles still work. Guest vaults, documents, and referenced
blobs are retained; turning the setting back on restores guest access, subject to
any separate per-profile disable. The policy persists across server restarts.

Packaged/static launches provide direct HTTPS on a companion port. The phone's
plain-HTTP warning screen downloads the installation's local CA and links to the
secure address. Trusting that CA is a one-time action for this data directory;
Tailscale Serve remains an alternative. The setting persists in `app_settings.json`
and applies without restarting. Remote renderers cannot change it.

The owner can grant or revoke **Admin** for other full local profiles. Admins can
manage Mobile access and enable, disable, or delete regular local profiles. Only
the owner can change admin roles or manage another admin; neither role can disable
or delete its own active admin profile or the owner. Admin grants are bound to the
current server identity, owner, and ownership generation, so an ownership transfer
or identity reset does not silently carry them forward.

Disabling a profile disconnects its sessions, denies profile entry, and blocks
its vault and scoped documents. Re-enabling restores access. Deletion requires
typing the profile name and removes the picker entry, encrypted vault, scoped
documents, and identifiable legacy inventory/template/save records. A server-owned
tombstone blocks stale clients from recreating deleted documents. Shared blobs,
shared legacy documents, and browser preferences on other devices are retained;
this operation does not remotely erase copies someone already downloaded. The
owner must transfer ownership before that profile can be managed as a regular user.
This is local server administration, separate from remote-server trust and space permissions.

Hidden fails closed at every step. When the hidden setting cannot be written,
Grid refuses to enter the profile rather than connecting more visibly than
asked, and when the settings document cannot be read back at connect time,
`core.network` identifies as hidden instead of falling back to the discoverable
default. The opposite direction only warns, because the Network panel can
restore discoverability from inside the session.

## Multiple desktop windows

Use **File → New Window**, **Ctrl+N** (**Cmd+N** on macOS), or
**Escape → New Window** to open another Grid Zero window. Each new window
opens the profile picker so you can use a different account while the existing
windows stay connected. All windows share the same running local server.
Startup guest/discoverability flags and remembered unlock do not select an
account for a window opened with New Window.
Profile-list writes merge each window's edits and use a shared browser lock
within the app, preserving accounts created or renamed in other windows and
preventing stale lists from restoring deleted entries.

On Windows, **Cyberdeck → Settings → UI → General → Hide menu bar** hides
File, Edit, and View in all Grid windows. The preference persists on this
computer across restarts. The Escape menu and Ctrl+N remain available; turn
the setting off in the Cyberdeck to restore the menu. macOS keeps its system
menu bar.

## Avatar name labels

**Cyberdeck → Avatar** includes name placement (above, below, hidden)
and the gap from the disc (0–2 meters). Above with a 0.15 m gap is the default,
including existing profiles without a saved preference. Changes update the
local third-person/Flatland avatar immediately and travel in appearance
presence messages to other users. Motion-only packets preserve the last saved
appearance. The small normalized `avatarNameLabel` record is part of the
public profile descriptor and included in profile backups, independently of
the disc design.

AI Dev has separate bot-label controls in its gear settings; changing those
does not change the player's label.

## Where profile data lives

Production Electron uses:

```text
<Electron app.getPath('appData')>/grid/grid_data/
```

The `grid` user-data directory is intentionally pinned to its original name,
independently of the displayed product name, so a Grid Zero upgrade reuses
existing profiles, identities, spaces, settings, and blobs. On macOS this is
normally `~/Library/Application Support/grid/grid_data/`.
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
| `profile_administration.json` | Server-owned admin roles, disabled profiles, and deletion tombstones | No |
| `app_settings.json` | Machine-wide app settings (the Mobile access switch) | No |
| `.grid-local-https/` | Host-only local CA/server keys and generated certificates for direct mobile HTTPS | No; private keys are protected by filesystem permissions |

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

### Reloading an unlocked desktop window

An ordinary renderer or core-image reload resumes the profile already unlocked
in that same desktop window, even with **Every launch** selected. Electron keeps
the derived vault key only in process memory. A same-address reload makes it
available once, for up to 60 seconds; the new renderer still decrypts and
validates the vault before starting Grid. No password or reload credential is
written to browser storage or disk.

Locking, switching profiles, deleting the profile, closing the window, a failed
navigation, a redirect, or a renderer crash cancels the handoff. A full app
restart still follows the separate reopen-window setting below. Older desktop
shells, browser clients, and standalone pages continue to use the password gate.

### Password-free reopen window

The Electron desktop app can remember a full profile for a bounded window after
Grid fully quits. Configure it under **Cyberdeck → Profile → Security &
recovery → Password-free reopen window**. The choices range from five minutes
to a maximum of 24 hours; **Every launch** disables it.

The timer begins at a clean application quit, not when the setting is changed.
Reopening within the window consumes the remembered credential before it
unlocks the vault, then prepares a fresh window only after the profile opens
successfully and Grid later quits cleanly again. An expired window, a backwards
clock jump, a damaged credential, or a renderer crash fails closed and requires
the password. **Lock Profile** and deleting the profile revoke its pending
credential immediately. Switching profiles keeps the OS-sealed key available
to that desktop process, so selecting the profile again does not ask for its
password unless it was explicitly locked. On macOS, closing the last red window
does not start the timer while the application remains running.

Grid stores an operating-system-encrypted copy of the derived vault key, never
the profile password. macOS uses Keychain, Windows uses DPAPI, and Linux uses an
available secure keyring. Grid refuses the feature when Electron reports
Linux's unprotected `basic_text` fallback. During a valid window, anyone who can
use the signed-in operating-system account can reopen the profile without its
password. This remains identity-vault protection only; it does not encrypt the
other data listed above. Browser and standalone launches do not offer the
feature.

## Switching, locking, and migration

The Escape menu owns session actions and nothing else: **Switch Profile**,
**Make New Profile**, **Lock Profile**, and **Delete Profile**. Deletion requires
typing the active display name exactly and then choosing **Yes, delete profile**.
It removes the local identity vault, profile-scoped documents, and that
profile's browser preferences; machine-wide Plaza state and shared
content-addressed blobs are not directly deleted. All four actions strip the
launch parameters described above. Settings, keybinds, widgets, and module
settings live in the Cyberdeck (`C`). Leaving or deleting a profile unloads
modules in reverse order so spaces and message history flush before the
in-memory signing identity is dropped, then reloads the profile picker.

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
