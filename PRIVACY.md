# Where Grid Zero keeps and shares data

This guide covers the reference application. Review the policies of any
server operator, module, website or service you choose to use.

## Choose where your work lives

| Mode | Storage and access |
| --- | --- |
| Electron | The embedded server stores profiles, spaces, preferences and file blobs under the app’s data directory in `grid_data/`. Some preferences also live in the renderer. Set `GRID_USER_DATA_DIR` to a separate absolute directory for an isolated test. |
| Browser connected to a Grid server | The selected server holds profile documents, vaults, spaces and file bytes. Browser preferences remain on that device. A phone connecting to your desktop uses the desktop’s backend. Trust the operator and the code it serves. |
| Standalone browser or saved HTML | IndexedDB and browser storage hold a separate local dataset. Clearing site data or changing browser profiles can make that work unavailable. A static host can see requests for the application. |

A full profile password protects the signing identity vault. Guests reopen
without a password. Optional timed desktop unlock stores an OS-protected
derived key. Space contents, chat history, cached files and editor drafts can
remain readable to someone with access to the device or backend. Keep
`grid_data/` private, including its machine identity, connection settings,
local certificates and any saved update token.

Use the full 0.0.42 application and server for these controls. Installing
a core image alone leaves the previous server and profile picker in place.

## Choose your privacy settings

Open **Cyberdeck → Privacy**. New profiles start with **Balanced** settings
and local discovery off. The profile picker offers a choice before you connect.
Existing discovery and update preferences are retained. Changing individual
preset controls can show **Custom**. Choosing a preset replaces those controls.
Your website address, trusted origins, upload limit, custom STUN address and
automatic update preference stay separate.

| Setting | Private | Balanced | Social |
| --- | --- | --- | --- |
| Local discovery | Off | Off | On |
| Display name and avatar | Hidden | Public | Public |
| Biography | Hidden | Friends | Public |
| Website | Hidden | Hidden | Public |
| Movement in the same space | Off | On | On |
| Gaze in the same space | Off | Off | On |
| Direct messages | Friends | Requests | Everyone |
| Friend requests | Off | On | On |
| Party invitations | Friends | Everyone | Everyone |
| Incoming voice | Friends | Ask | Ask |
| External content in spaces | Block | Ask first | Ask first |
| Redistribute cached files | Off | On | On |
| STUN | Local only | Automatic | Automatic |

These choices apply to this profile in this browser or desktop installation.
Discovery follows the profile on its Grid server. Check settings again on a new
device. The host's mesh trust records are machine-wide.

### What others can see

Public means visible to connected peers. A hidden field uses a placeholder or
an empty value. Friends-only details go to verified peers on your friends
list through targeted presence updates. Your public key still identifies you.
People can keep earlier copies, signed messages and their own labels for you.
A link in your biography follows the biography setting.

New clients exchange a hashed space hint to compare rooms. Detailed position,
rotation and gaze go to matching participants, subject to your settings.
Speaking indicators go to voice participants. Matching is advisory. Someone
who knows likely rooms can guess a hint, and servers can observe routing and
activity. Turning off gaze still allows inferences from head and body motion.
Other actions, including shared edits, party travel, waypoints and layer
requests, can reveal activity or location. Older clients can behave differently.
Review [layer permissions](docs/PERMISSIONS.md) before granting access.

### Connections and server trust

- **Local discovery** announces the profile to nearby peers on your server
  and its private mesh. A private network can include VPN or manually linked
  hosts. This creates no internet directory listing. Hidden sessions still
  contact their host. Servers may still announce themselves on the LAN.
  Set `GRID_DISABLE_P2P=true` to disable the server mesh.
- **Direct connections** work independently. In Network (**N**), connect the
  servers and use **Join** to participate while hidden or on a public TLS link.
  Use **Leave** to withdraw. Local discovery alone never joins a public TLS
  link. Verify unfamiliar fingerprints with the operator. A matching key
  identifies a server but cannot establish its privacy practices. A bound
  pairing invite counts as explicit trust. See [public peers](docs/PUBLIC_PEERS.md).
- **Remote profile hosts** store your data. Grid asks before opening profiles
  on an unfamiliar non-loopback host and warns about changed identities.
  The host reports its own fingerprint. Use trusted software and HTTPS.
  The host can see initial requests before the prompt and may control the page
  itself. Forget a profile host in Privacy or forget a mesh server in Network.
  A missing operator statement does not block access.

### Messages, calls and sharing

Requests and Ask prompt before accepting unfamiliar messages or calls for a
session. Choose Friends or Nobody to limit them further. Do Not Disturb
silences notifications and declines new requests, calls and invitations.
It leaves connections and existing conversations open. Block a user from
Network to drop their communications and presence locally. Review blocked
keys in Privacy. A block does not remove someone from another person's space
or prevent them from seeing shared content.

Screen sharing is view-only. Check the source before sharing. Shared browser
panels begin view-only. The owner can grant input to selected viewers or
everyone, including future viewers, and revoke it from the panel or Privacy.
Anyone watching can record what they see or hear.

Grid can download files from other users and cache them. The redistribution
switch allows peers in the same space to fetch eligible cached bytes from you.
Turning it off leaves your own shares and authorized owner transfers available.
Set a file upload limit of at least 128 KiB/s, or use 0 for unlimited. This controls file
payloads. Voice, live streams and protocol overhead are separate.

## External services

- **Web content.** Ask first groups known origins for a space. Unlisted
  origins stay blocked until you trust one or clear session decisions in
  Privacy. Block overrides saved origins. Review embedded sites, linked model
  assets and Markdown images before loading. Websites and redirects can
  contact other services and expose your address. Normal browser tabs and
  links you deliberately open are separate.
- **Voice and live sharing.** Automatic uses Google STUN to find WebRTC
  routes. STUN providers receive your IP address. Local only skips STUN.
  Custom uses the server you enter. Changes apply to new connections.
- **Updates and modules.** Automatic checks start enabled. Disable them in
  Privacy or with `update auto off`. GitHub, configured remotes and module
  publishers can observe requests for releases, catalogs and downloads.
  [Unrestricted modules](docs/MODULE_SANDBOX.md) and server add-ons can
  access data and make their own connections.
- **Diagnostics and feedback.** Grid sends no automatic usage analytics or
  crash reports. Copy report and Export JSON use redacted network measurements.
  Full report includes names, keys, addresses, block lists and event details.
  Review files before sharing. The feedback button opens GitHub Issues without
  attachments. Anything posted there may be public. Send
  [security reports](SECURITY.md) privately.

## Back up or delete a profile

An encrypted identity backup restores your identity and public profile.
Back up worlds and files separately. Grid cannot recover a lost password.
Review [profile recovery and deletion](docs/PROFILES.md) before clearing storage.

**Escape → Delete Profile** removes the local vault, profile documents and
associated browser preferences. Shared blobs and machine-wide Plaza data
can remain. Deletion cannot recall messages, exports, files or backups held
by other people. Contact the operator of any other server you used about
copies on that server. For project questions, email
[grid@thecuriousnerd.com](mailto:grid@thecuriousnerd.com).
