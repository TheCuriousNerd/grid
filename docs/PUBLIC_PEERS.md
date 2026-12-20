# Public Peer Connections

Status: **current runtime**, except for the "Not in this version" section,
which is explicitly out of scope.

Grid can connect to an explicitly exposed Grid server over the public Internet,
by raw IPv4/IPv6 address or DNS hostname. This document is the protocol ADR and
threat model for that path, and the operator guide for exposing a server.

The LAN/Tailscale direct connection added in PR #296 is unchanged and is still
the path a private address takes. This feature is deliberately **not** "remove
the private-address restriction": an Internet-facing listener needs a different
trust model, and that model is what most of this document describes.

## The one-paragraph version

A Grid server has a stable ECDSA P-256 identity key, separate from its opaque
machine ID and from any TLS key. Exactly one local profile can sign a durable
claim that it owns that server; the server countersigns the claim. When you
connect to `grid.example.com:4312`, the two servers exchange nonces and sign a
transcript that binds both nonces, both identity keys, the negotiated protocol
version, and the TLS certificate — then Grid checks whether the claim's owner
key is in *your* friends list. A verified server is a server you can reach. It
does not gain content permissions from that trust decision: space permissions
and signed, space-bound file capabilities still protect private layers, inventory,
and files. Local server ownership separately authorizes host-local profile and
mobile-access administration; it does not grant those powers over a remote server.

## Trust model

### Two directions, two questions

Outbound and inbound are separate decisions, and only one of them has a user
in the loop.

**Outbound** — you typed an address. The trust states below decide whether
Grid connects, asks you, or refuses.

**Inbound** — someone else's server called yours. There is nobody to ask, so
completing the handshake is deliberately *not* sufficient: the handshake
proves who is calling, not that you want to talk to them. Your server admits
an inbound connection only when the caller redeems a pairing invite you
issued, or when its key is one your server already trusted outbound. Everyone
else is refused with "does not accept unsolicited connections". Without that
gate, opening the port would mean anyone on the Internet joins your mesh.

### What the connecting user is asking

"Is the machine at this address the one my friend said it would be?" Nothing
more. The answer is one of six states, computed in
`src/modules/core/network/PublicServerTrust.js`:

| State | Meaning | Behavior |
|---|---|---|
| `verified-friend` | Valid claim, owner key is a current friend | Confirm on first connection unless using a fingerprint-bound invite |
| `previously-trusted` | Server identity is pinned by this Grid installation from an earlier accepted connection | Connects without a prompt |
| `unclaimed` | No claim, an expired claim, or a claim by a non-friend | Requires explicit fingerprint confirmation, or a pairing invite |
| `ownership-changed` | A pinned server changed owner, dropped its owner, or presented an older generation | Hard stop; forget the saved server first |
| `invalid-claim` | A claim whose signatures do not verify | Refused |
| `blocked` | The owner is on this profile's block list | Refused |

A hard stop closes the authenticated socket immediately rather than parking it,
so no amount of clicking reaches a server the policy refused.

### Attacker model

The design assumes an attacker who can do all of the following, and must still
fail:

- **Control DNS.** They point `grid.example.com` at their own machine. They
  cannot produce the server identity key's signature over the transcript, so
  the handshake fails before any mesh traffic.
- **Control the network path (TLS interception).** For a DNS endpoint, WebPKI
  validation fails. For a raw-IP endpoint — where a self-signed certificate is
  allowed — the transcript binds the certificate the dialer actually saw, and
  the real server's signature covers the certificate it actually presented. A
  substituted certificate produces a mismatch and the dial aborts.
- **Replay a captured handshake.** Both nonces are fresh per attempt and are
  inside the signed transcript, so a signature from one session does not
  verify in another.
- **Forge the mesh header.** `x-grid-p2p` grants nothing on the public
  listener. A socket is a pending, unauthenticated socket until the mutual
  signed handshake completes, and it never reaches roster or message handling
  before then.
- **Replay an old ownership claim.** Claims carry a generation and a validity
  window. A pinned server presenting a *lower* generation than the one you
  trusted is treated as a rollback and hard-stops.
- **Run a server and claim to be your friend.** Producing a claim naming your
  friend's public key requires your friend's profile private key, which lives
  in their encrypted vault. Countersigning it requires the server's identity
  private key. Neither is obtainable from any public surface.
- **Connect to your server uninvited.** Inbound admission requires an invite
  or a prior outbound trust decision, so completing the handshake is not by
  itself a way in.
- **Reach Grid's other APIs through the exposed port.** The public listener is
  a separate HTTP(S) server with three routes. The renderer bundle, storage
  API, profile documents, app settings, update routes, feedback routes, and
  server-identity routes do not exist on it.

What the design does **not** defend against, stated plainly:

- An attacker who has your friend's unlocked profile private key can mint
  claims naming them. Profile vault security is the boundary there.
- An attacker who has root on the exposed machine has the server identity key
  and is that server.
- Traffic analysis. Connecting to a public server reveals your IP address to
  its operator, exactly as any network connection does.
- Availability. Exposing a port exposes it to scanning and connection floods;
  the rate limits below bound the damage, they do not eliminate it.

### What verified ownership does not authorize

This is the load-bearing product boundary and it must not erode:

- It does **not** grant access to private layers. `core.permissions` and
  `core.spaces` decide that, unchanged.
- It does **not** grant access to files. File bytes still require the owner's
  signed, space-bound capability, or the re-seeding rule, both unchanged.
- It does **not** grant inventory, profile, storage, update, feedback, or
  administrative access. Those APIs are not on the public listener at all.
- It does **not** make the owner a friend, a party member, or colocated.

A verified public connection establishes **reachability**: two servers can now
relay mesh messages for the clients attached to them, subject to every
authorization check that already existed.

## Protocol

### Server identity

`server/server-identity.js`. An ECDSA P-256 keypair in
`<data-dir>/server_identity/identity.json`, written with mode `0600` inside a
`0700` directory. The private key is imported non-extractable and sign-only, so
nothing downstream can re-export it. A corrupt or malformed key file raises at
boot rather than silently minting a new identity, because a new identity is
invisible to every peer that pinned the old one.

The existing `.machine_id` remains, and remains a routing label only. It
appears in peer IDs and mesh message IDs; it proves nothing.

### Ownership claim

```json
{
  "type": "grid-server-ownership-v1",
  "serverPublicKey": "<130-hex uncompressed P-256 point>",
  "ownerPublicKey": "<the profile's identity key>",
  "generation": 1,
  "issuedAt": 1785859200000,
  "validUntil": 1793635200000
}
```

The profile signs the canonical JSON of exactly those fields, in that order;
the server countersigns `{ type, claim, ownerSignature }`. Both signatures use
the same wire formats as every other Grid signature — 130-hex public keys,
128-hex IEEE-P1363 signatures, SHA-256 over `JSON.stringify` — so the same
verification code shape works on both sides.

Ownership is **not** bound to an address or hostname. A server that moves,
changes DNS name, or moves behind a proxy keeps its identity; an address that
changes hands does not inherit trust.

### Claim workflow

Every mutation is machine-local *and* challenge-bound *and* signature-verified.
The renderer never sends a private key; it sends signed artifacts.

1. The renderer requests a single-use challenge
   (`POST /api/server-identity/challenge`).
2. It signs a request proof over
   `{ type: 'grid-server-ownership-request-v1', action, challenge, at, body }`,
   where `body` carries a hash of the durable record being submitted.
3. It submits the durable record plus the request proof.
4. The backend consumes the challenge (single use), checks freshness, checks
   that the proof signer is the profile the record names, checks that the
   proof's body hash covers the submitted record, then verifies both.
5. The server countersigns and persists.

Durable records are signed **without** the challenge, because remote peers must
verify them without ever seeing it. The challenge binds the *request*; the
signatures bind the *record*.

### Handshake

`server/public-mesh.js`. Over TLS, at `/grid-public-mesh`:

1. Dialer → `hello` with its supported versions, a fresh 32-byte nonce, its
   server public key, machine ID, and port.
2. Listener → `hello` with the negotiated version, its own fresh nonce, its
   server public key, its TLS certificate fingerprint, its public identity
   document, and its signature over the transcript. The fingerprint is always
   present; a listener that cannot attest one is refused rather than trusted.
3. Dialer verifies the channel binding, then the signature, then the ownership
   claim, then signs the same transcript and sends `join` with its own identity
   (and a pairing token, if redeeming one).
4. Listener verifies the dialer's signature, applies its block lists and any
   invite, and replies `welcome`.
5. Only then does either side call `P2PManager.adoptAuthenticatedPeer`.

The transcript is:

```json
{
  "type": "grid-public-mesh-transcript-v1",
  "v": 1, "clientNonce": "...", "serverNonce": "...",
  "clientKey": "...", "serverKey": "...", "tlsBinding": "..."
}
```

`tlsBinding` is the SHA-256 of the listener's leaf certificate, always. A
listener that cannot attest one is refused rather than trusted, because a
transcript with no channel binding can be relayed verbatim by a man in the
middle (see "Reverse proxies" below).

### TLS rules

- Public connections are `wss://` only. There is no fallback to `ws://`, at any
  point, for any reason.
- TLS terminates at Grid's own listener. There is no mode in which a proxy
  decrypts and re-encrypts, because the certificate attestation is the
  handshake's channel binding.
- DNS endpoints use ordinary WebPKI validation, against the **hostname**, while
  the TCP connection goes to the **pinned resolved address**.
- Raw-IP endpoints accept a self-signed certificate at the TLS layer and then
  require the Grid identity proof plus certificate binding. That is the trade:
  no CA can vouch for an IP you typed, so Grid's own identity layer does it.
- The listener enforces TLS 1.2 or later.

### DNS handling

`server/peer-endpoints.js` resolves every A/AAAA answer server-side and
classifies each one. For the public path **every** answer must be public:

- An all-private answer set gets a pointed error telling you to use the private
  IP path instead (this is where Tailscale MagicDNS names land).
- A *mixed* public/private answer set is refused outright — that is the DNS
  rebinding shape.
- Loopback, unspecified, link-local (including the cloud metadata address),
  multicast, broadcast, documentation (TEST-NET-1/2/3, `2001:db8::/32`),
  benchmarking, 6to4, NAT64, and reserved ranges are never dialable.

The dial then uses the single pinned address, so a name cannot resolve
differently between the check and the connection. Retries re-resolve and
re-validate rather than reusing a stale pin.

The parser rejects URL schemes, userinfo, paths, queries, fragments,
whitespace, IPv6 zone identifiers, IPv4 obfuscation (`0x7f.1`), and
unbracketed IPv6-with-port — the last because `2001:db8::20:4312` is itself a
valid address and guessing would connect to the wrong machine.

### Admission controls

- 10-second handshake timeout for the whole exchange, shared across its
  stages rather than reset at each one, so a peer cannot hold a socket open
  by answering each step just before its own deadline.
- 64 KiB cap on handshake messages; 8 MiB on mesh payloads, matching the LAN
  mesh.
- Explicit close codes: `4400` protocol error, `4401` authentication failed,
  `4403` refused, `4408` timeout, `4409` duplicate, `4413` too large, `4429`
  rate limited. The close reason is surfaced to the connecting user, because
  otherwise every refusal reads as an indistinguishable dropped connection.
- Per-IP: 12 connection attempts per minute, 4 concurrent pending handshakes.
- Per-process: 64 authenticated public peers, 16 pending admissions.
- One live link per server identity key; a duplicate is refused rather than
  replacing a working link. An admitted public peer is keyed in the peer
  table by its *proven* identity key, never by the machine id it claims, so
  it cannot squat or displace another peer's entry.
- Automatic redials re-check ownership: a link that comes back with a
  different owner, or an older claim generation, is refused rather than
  silently reconnected.
- 300 messages/second per authenticated public socket after admission.
- A held connection expires after 90 seconds if the user never resolves it.

## Ownership lifecycle

| Event | Behavior |
|---|---|
| **Claim** | Only one profile owns a server. A second profile claiming an owned server is refused with 409. |
| **Guest profile** | A passwordless Guest cannot claim, transfer, revoke, or rotate a public server identity. Upgrade it to a Full Profile first so ownership rests on a secret-protected signing key. |
| **Refresh** | The owner re-signs at the same generation. Claims have a bounded validity, so Grid renews this profile's own claim automatically when the profile unlocks and the claim is within the last third of its window (at least a fortnight out). Without that, a server would silently drop from friend-verified to unrecognized on a timer. "Renew claim" in Settings forces it early. |
| **Transfer** | The current owner signs a transfer to a named profile; the recipient accepts with a fresh claim at generation + 1. A third party cannot accept. |
| **Revoke** | The owner signs a revocation. The server stops publishing the claim and advertises as revoked. |
| **Key rotation** | The old key signs the handover, forming a chain a pinned client can follow link by link (max 8 links). The pre-rotation claim named the old key, so it is withdrawn and the owner immediately signs a fresh one. |
| **Destructive recovery** | Requires typing `RESET <short fingerprint>`, replaces the identity key, discards every claim, invite, rotation, saved server, block, and callback permission, and disconnects every authenticated peer. Peers must see a brand-new, untrusted server — nothing chains old to new. |
| **Owner profile deleted** | No other local profile is promoted. The server keeps advertising the claim until it expires; recovery is the way out. |
| **Friend removed** | The claim stays cryptographically valid but loses friend-verified status. A pinned server stays connectable; an unpinned one now needs confirmation. |
| **Owner blocked** | New connections are refused and live links are dropped on both the connecting and the listening side. |

## Pairing invites

Connecting servers and sharing a profile are separate decisions. After you
connect, select **Join** in Network → Server connections to share your profile
on that link for this session. On public TLS links, each participant must join
even if local discovery is enabled. **Leave** withdraws that session’s
announcement. Disconnecting the server link affects other local users too.

Operators can set `GRID_SERVER_PRIVACY` before starting the server. Supply
up to 1,500 characters of plain text describing the server, operator and
contact, privacy and terms URLs, logs, analytics, retention and how to
request deletion. The server sends this text to prospective peers before
admission and to profile clients. Treat it as public. Grid labels it as
self-reported. A missing statement does not prevent connection.

For an unfamiliar server:

```text
grid://connect?host=203.0.113.20&port=4312&key=<fingerprint>&token=<one-time-token>
```

The receiver stores only `sha256(token)`; the plaintext token exists in exactly
one HTTP response and is never persisted. Invites are single-use, expire after
15 minutes, and are capped at 32 outstanding. The dialer checks the `key`
parameter against the authenticated server identity **before the token is sent**,
so a wrong or hijacked host never learns the bearer secret. A valid invite is
already an explicit trust decision: Grid completes and saves the connection
without showing a second, misleading Cancel step after the token was redeemed.

Trusted public servers and their address history are machine-wide because the
server-to-server mesh link and inbound callback permission are machine-wide.
Every local profile sees the same saved-server list. A profile's friends and
blocks still affect its outbound trust decision, but loading another profile
never overwrites the listener's machine policy. Revoking a saved server removes
both its automatic outbound trust and its standing permission to call back.

## Exposing a server (operator guide)

### Enable the listener

Cyberdeck → System → **This Grid server** → *Accept public Grid connections*,
or for a headless install:

```text
GRID_PUBLIC_P2P=true
GRID_PUBLIC_P2P_PORT=4312
GRID_PUBLIC_P2P_CERT=/path/to/fullchain.pem
GRID_PUBLIC_P2P_KEY=/path/to/privkey.pem
```

Environment variables force the listener on for that session without
persisting; the app setting is machine-wide and survives restart. Without an
explicit certificate, Grid generates a self-signed one — usable only for
raw-IP connections, because the identity handshake carries the authentication
there.

Claim the server from the same Settings section so friends see
*"Verified server owned by …"* rather than an unrecognized fingerprint prompt.

### Reachability

There is **no NAT traversal in this version**. One of these has to be true:

- **Global IPv6** on the machine, with the firewall allowing inbound TCP on
  your chosen port. Peers connect to `[2001:db8::20]:4312`.
- **Router port forwarding** of a public IPv4 port to the machine's port.
- **A TLS pass-through proxy** on a host that is already reachable — one
  that forwards the connection at the TCP/SNI layer without decrypting it.

DNS is optional but recommended: an `A` record for IPv4 and an `AAAA` record
for IPv6, both pointing at the exposed address. A DNS endpoint gets ordinary
WebPKI validation, which is strictly better than a fingerprint you have to
compare by hand.

### Reverse proxies: pass TLS through, do not terminate it

**Grid must hold the TLS certificate itself.** The handshake's only channel
binding is the leaf certificate the listener attests and the dialer
independently observed; that is what makes a relayed signature useless. A
proxy that terminates TLS leaves the listener with no certificate to attest,
and an attacker who controls DNS for the name could then obtain a valid
certificate for it, accept your connection, relay your nonce and key to the
real server, and forward back the real server's signature over the identical
transcript. Both sides would complete the handshake around the attacker.
Binding the hostname would not help either — the attacker uses the same
hostname. So there is no proxy-terminated mode, and a dialer refuses a
listener that presents no certificate fingerprint.

A proxy is still fine as long as it forwards the TLS connection unopened.

#### nginx (stream, SNI routing)

```nginx
stream {
    map $ssl_preread_server_name $grid_upstream {
        grid.example.com 127.0.0.1:4312;
    }

    server {
        listen 4312;
        listen [::]:4312;
        ssl_preread on;
        proxy_pass $grid_upstream;
    }
}
```

`ssl_preread` reads only the SNI name from the ClientHello and forwards the
untouched connection, so Grid still completes TLS and still holds the
certificate.

#### HAProxy (TCP mode)

```text
frontend grid_tls
    bind :4312
    mode tcp
    option tcplog
    default_backend grid_mesh

backend grid_mesh
    mode tcp
    server grid 127.0.0.1:4312
```

`mode tcp` is load bearing. `mode http` terminates TLS and is not supported.

#### Certificates without a terminating proxy

Point your ACME client at Grid's certificate files and give it the paths:

```text
GRID_PUBLIC_P2P_CERT=/etc/letsencrypt/live/grid.example.com/fullchain.pem
GRID_PUBLIC_P2P_KEY=/etc/letsencrypt/live/grid.example.com/privkey.pem
```

A DNS-01 challenge works without exposing port 80. An HTTP-01 challenge needs
port 80 served by something else; that is fine, since only the mesh port
matters here.

### Certificate renewal

Grid reads the certificate when the listener starts. After a renewal, re-apply
the setting (toggle it off and on in Settings, or restart Grid) so the new
certificate is loaded. A renewal hook that toggles the setting through the
local API is the automated version of that.

### Diagnostics

| Symptom | Likely cause |
|---|---|
| "Timed out connecting to …" | Port not forwarded, or a firewall dropping inbound |
| "… refused the connection" | Nothing listening on that port |
| "The TLS certificate does not match …" | Certificate is for a different name than the one you dialed |
| "TLS interception detected …" | Something between you and the server substituted its certificate |
| "… does not resolve to a public address" | Mixed or private DNS answers (rebinding defense) |
| "… did not attest its TLS certificate" | The far server is behind a TLS-terminating proxy; it must pass TLS through instead |
| "… does not accept unsolicited connections" | That server has not invited you and has never trusted yours; ask its operator for an invite |
| "This server is already owned by another profile" | Transfer or reset ownership first |

## Not in this version

Stated so nothing here implies otherwise:

- No UPnP, NAT-PMP, hole punching, or any other automatic NAT traversal.
- No relay service. If neither side is reachable, they do not connect.
- No multi-owner servers, and no organization or group ownership.
- No certificate hot-reload on renewal.
- No public discovery or directory. Every public connection is one a user
  typed or pasted.

## Where the code lives

| Concern | File |
|---|---|
| Endpoint parsing, DNS resolution/validation, address classification | `server/peer-endpoints.js` |
| Server identity key, ownership claims, transfers, revocation, rotation, recovery, invites | `server/server-identity.js` |
| Public TLS listener, handshake, admission, redial | `server/public-mesh.js` |
| Routes and app-settings wiring | `server/server.js` |
| Peer table adoption of authenticated sockets | `server/p2p.js` |
| Trust policy, pins, invite parsing | `src/modules/core/network/PublicServerTrust.js` |
| Client flow, ownership signing helpers | `src/modules/core/network/NetworkManager.js` |
| Connections tab, confirmation, saved servers | `src/modules/core/ui/NetworkPanel.js` |
| Cyberdeck → System → This Grid server | `src/modules/core/ui/ServerIdentitySettings.js` |

Tests: `npm run test:public-peers` covers parsing/DNS, the claim lifecycle, the
handshake and its rejections, listener isolation, and the HTTP routes.
`npm run test:network` and `npm run test:remote` cover the LAN and origin-guard
regressions this feature must not break.

## Connection controls and saved addresses

Network → Connections lists current LAN, direct and authenticated public server
links, including reconnecting and deliberately disconnected links. **Disconnect**
pauses that server link for this server process: discovery, automatic retries and
incoming reconnects cannot undo it. **Connect** explicitly resumes it, subject to
the usual public identity checks. Restarting the server clears these pauses.
The server link is shared by all profiles on that machine; disconnecting does not
revoke a public server's trust pin. **Forget** under Trusted public servers remains
the separate machine-wide trust revocation action.

**Saved servers → Add saved server** stores a name and bare address (optional
port, bracketed IPv6) in the active profile's `core.network` module storage.
Bookmarks survive reloads and restarts, can be connected to or removed, and never
auto-connect or grant trust. Invite tokens and URLs are not stored. **Save** on a
connection adds its reachable address. The host-only GET
`/api/network/connections` and POST `/api/network/connections/disconnect` expose
link state and session pause controls; older hosts show an unavailable message.

The person-level **Disconnect** in a peer's menu only removes that person's local
presence. DMs still use the shared server link; **Block User** is the separate
message-blocking action. Recent connections retains a **Reconnect** button and
its More menu offers the same action. Reconnect queries the connected server's
current verified local/mesh roster, without changing anyone's Discoverable state.
A verified message from a locally disconnected person requests the same presence
refresh. Offline, hidden and blocked users are not restored from cached records.
