# Grid Zero roadmap

[Planned work](#planned-work) · [What works today](docs/README.md)

## Planned work

These are priorities for Grid Zero and its companion services. Individual
features don’t have release dates yet.

### Networking and federation

If local discovery misses a friend’s server, you can already
[connect by address](docs/PUBLIC_PEERS.md). The next step is to make
it clear when a direct connection fails and how to reach the same
space through a relay.

- **Direct connections** · Show which route is in use and help people
  reconnect after switching networks.
- **Relays** · Make it easy to run your own relay or choose a provider
  to carry traffic when peers can’t reach each other directly.
- **Directories** · Let hosts choose where to list their spaces and relays.
  Keep private spaces reachable by invitation without a public listing.
- **Federation** · Let independently operated directories exchange listings
  that hosts choose to share. Test connections across relay providers
  without requiring a central Grid Zero account.

The relay and directory services will live in separate repositories.

### Live network activity monitor

Extend Network Diagnostics so you can see which services Grid contacts
as you work and how much data each connection sends and receives.

- Show outgoing connections and destination domains in real time.
- Identify the module or feature responsible when Grid can determine it.
  Label unknown sources and explain which connections the monitor can see.
- Keep the view local and show traffic volumes without displaying message
  contents or credentials.

### Improve the components

- **Connect** · Make it easier to follow events between components and
  spot missing references while editing.
- **Reuse** · Show which links stay inside a prefab and which point to
  objects elsewhere in the space. Help creators repair broken links.
- **Debug together** · Show which client controls a shared behavior and
  whether other participants received its latest state.

[Object components](docs/OBJECT_COMPONENTS.md) · [Component roadmap](docs/COMPONENT_ROADMAP.md) · [Shared runtime state](docs/RUNTIME_REPLICATION.md)

### Contextual identities

Let people choose how they appear in different spaces, communities and
servers while using one Grid profile. For example, someone could use a
stage name and avatar at a public event and a different name with friends.

- Choose which display name, avatar, biography and links to share in each
  context. Preview what other participants will see before joining.
- Explain when a shared identity key or other identifier can still connect
  those appearances across spaces.

### Friends list visibility

Keep friends lists private by default. In a future release, let people
choose whether to show mutual connections, share their list with friends
or make it public.

- Show a connection only when both people agree to share it with that
  audience. Let either person withdraw that permission.
- Keep block lists and pending friend requests private in every mode.

### Trust-based file downloads

- Download files automatically in your own spaces. Let you choose which
  other spaces or users you trust for automatic downloads.
- For unfamiliar sources, offer a choice between downloading small files
  automatically and asking before each download.
- Keep manual downloads available and respect your cache limits and
  cleanup settings.

### Comprehensive encryption of all data

The long-term goal is to encrypt all user data at rest and in transit,
including spaces, messages, files, cached assets, editor drafts, settings
and backups. Plan for key recovery, shared spaces and moving between devices.

During Alpha, a full profile’s password protects its identity vault.
See [Privacy](PRIVACY.md) for what can still be read on disk.

### Optional chat history sync

Let people opt in to automatically sync conversations between devices
they authorize for the same Grid identity. Support direct transfers and
explore encrypted storage on a server of their choice.

- Merge messages without duplicates and preserve timestamps and signatures.
- Let people revoke a device’s access to future messages.
- Make it clear how deletion and retention settings affect each device,
  including devices that reconnect after being offline.

### Moving spaces between devices

- Show which files an export includes, which are missing and which still
  point to files on the original device. Test restoring on a second machine.
- Identify missing or incompatible modules when a space opens. Preserve
  the creator’s data through module reloads and recovery.
- Document which versions of clients and self-hosted services work
  together and test them against independent implementations.

### Portable installations

The long-term goal is to run Grid Zero directly from a portable drive.
Keep your identity, spaces, files, modules and preferences alongside the
app so you can move between compatible computers without restoring a backup
each time.

- Show which data stays on the drive and what the host computer may retain.
- Keep machine-specific credentials and permissions separate. Check module
  compatibility and access before running code on a different computer.

### Improve the Browser and Editor

- Expand capabilities of the built in browser and editor

### Getting started and recovering

- Simplify the first launch from a fresh checkout in a browser or on desktop.
- Guide people through [profile recovery](docs/PROFILES.md), space backups
  and updates.
- Help people report bugs without exposing private profile or space data.


## Share an example

[Open a feature request](https://github.com/TheCuriousNerd/grid/issues/new?template=feature.yml)
with the task you’re trying to finish, what gets in the way and one example
of what success would look like.
