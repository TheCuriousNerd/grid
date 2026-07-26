# Shared Browser

## Scope

The shared browser is an opt-in, owner-authoritative browser surface. One
Electron client runs the real page. Other colocated clients receive that
guest's active tab as a WebRTC video-and-audio stream; they do not load their
own copy of the site. When the owner enables control, viewers can send bounded
mouse, wheel, and keyboard input back to that guest.

This is a separate window kind, `core.browser:shared`. Ordinary browser panels
remain private and keep their existing placement and session behavior.

## User flow

The owner can start a share in either of these ways:

- Click **◉** in a private browser panel. This opens the current address in a
  new shared browser; it does not convert or expose the private panel.
- Run `browse shared <url>`.

Hosting requires the Grid desktop app. The shared window starts in **LIVE**,
view-only mode and must be placed in the world before another user is eligible
to view it.

The owner controls two independent states:

- **LIVE / Paused** starts or stops capture and peer connections. Pausing also
  turns remote control off.
- **View / Control** keeps the stream visible but globally allows or rejects
  input from eligible viewers.

A viewer sees a `SHARED` media surface in the replicated window. The stream is
the web guest only, not Grid's address bar or tab strip. Input is consequently
sent to the page, not to the owner's Grid chrome. `Escape` is reserved for
returning keyboard focus to Grid and is never forwarded.

Control is deliberately a strong grant: an allowed viewer can click links,
type into forms, and trigger page-side actions in the owner's temporary
session. It is not a per-viewer grant. Do not enable it while showing a
sensitive or authenticated page unless every eligible colocated viewer is
trusted.

## Architecture and data flow

`core.browser` registers the public window kind and owns
`SharedBrowserManager`. The owner and viewer follow different build paths for
the same anchor:

1. `openShared()` creates two independent opaque IDs and a managed window whose
   public `params` are the versioned descriptor described below.
2. On the owner, the kind builder creates a real Electron browser guest in a
   new shared partition and registers it as a host.
3. On another client, the kind builder creates only a `<video>`-based viewer
   and an input collector. It never creates a guest or receives a surface ID.
4. Once the anchor is placed, a viewer sends a signed, targeted view request
   to the anchor owner.
5. The owner checks placement, active colocation, and layer access, then arms
   capture for the exact active guest.
6. WebRTC offer, answer, ICE, state, input, and leave messages use signed,
   targeted Grid transport. Audio and video tracks then travel over the
   peer-to-peer WebRTC connection.
7. If control is enabled, normalized viewer input travels in signed targeted
   messages. The owner validates it before the Electron main process validates
   the surface and envelope again and dispatches it to the guest through CDP.

The WebRTC configuration currently has public STUN servers and no TURN relay.
Two otherwise authorized users may therefore fail to connect across restrictive
NAT or firewall combinations.

## Public and private state boundary

The complete shared-browser descriptor that may enter a replicated or persisted
window anchor is:

```js
{
  version: 1,
  shareId: "<opaque id>",
  generation: "<opaque id>"
}
```

The anchor also has Grid's ordinary window/entity metadata, such as its kind,
owner, layer, and transform. `sharedBrowserParams()` constructs the descriptor
from an allowlist, so extra input fields are discarded.

| State | Location and lifetime |
|---|---|
| Descriptor, window owner, layer, transform | Public anchor; replicated and potentially persisted with the space |
| URL, query string, fragment, history, cookies, tab state, Electron partition, surface ID | Owner-local only; never descriptor fields |
| SDP, ICE, share/control state, and input | Targeted transient signed messages; not anchor or saved-space state |
| Visible page pixels and guest audio | Sent only to accepted viewers while live |
| Shared cookies and storage | Fresh non-persistent Electron partition for that one shared browser |

The narrow anchor prevents passive world or save inspection from discovering
the browsed address. It does not hide information visibly rendered or played by
the page from an accepted viewer. Remote input also necessarily reveals the
forwarded key and pointer actions to the owner.

Shared sessions never reuse a private panel's cookies or a pop-out window's
cookie jar. Tabs inside one shared browser share its temporary jar, as normal
browser tabs do. Shared tab/session state is not written to the private panel
session store, and the shared panel offers neither **Stay signed in** nor
**Pop out**.

## Authorization and hardening

### Viewer and signaling checks

The host accepts a viewer only while all of these remain true:

- the shared anchor is placed in the world;
- presence reports the viewer as actively colocated;
- the viewer can visit the anchor's layer, when it is a permissioned layer;
- the message is cryptographically verified, fresh, and signed by the claimed
  public key; and
- its share ID and generation match the host.

Offers and state accepted by a viewer must be signed by the public key recorded
as the anchor owner. Same-clock-domain messages use signed network time for
freshness. Cross-server messages use the receiving server/client's stamped
receipt time instead of comparing unrelated server clocks.

Signaling is bounded before it reaches WebRTC: SDP is limited to 128 KiB, one
ICE candidate to 8 KiB, and a not-yet-ready route retains at most 32
candidates. Per-signer ten-second windows accept at most 8 offers, 8 answers,
and 128 ICE messages, with at most 1,024 tracked actors.

The host rechecks authorization every second. Losing colocation or layer access
closes that viewer's peer connection, removes its input generation, and stops
accepting its input.

### Capture boundary

`prepareCapture()` is a narrow preload call. Electron resolves the request to
an authorized Grid window, renderer generation, opaque surface, and matching
share descriptor. It then creates a one-shot capture grant:

- keyed to the exact requesting Grid frame;
- bound to the exact owner and shared surface;
- consumed by the immediately following `getDisplayMedia()` request; and
- expired after five seconds if unused.

The display-media handler returns the guest's `WebFrameMain` for both video and
audio. It does not capture the desktop or system audio, and `enableLocalEcho`
keeps the owner able to hear the guest. The requested capture rate is 20 fps
ideal and 30 fps maximum. The resulting stream remains in the trusted Grid
renderer and is attached directly to per-viewer WebRTC connections; it never
crosses `contextBridge`.

### Guest session boundary

Each shared browser uses a fresh, non-persistent partition. The main process
forces the guest to use that partition during `will-attach-webview`; the
renderer-visible partition attribute is only an unguessable surface token.
Guest preferences force sandboxing and context isolation, disable Node,
preloads, plugins, insecure content, and nested webviews, and retain normal web
security.

The shared partition:

- allows only web network schemes (`http`, `https`, `ws`, and `wss`);
- rejects literal loopback names and blackholes names that resolve to loopback;
- denies downloads;
- denies device, media, location, notification, display-capture, and similar
  permissions; and
- grants only the small common panel set needed for page behavior, including
  contained fullscreen, pointer lock, and sanitized clipboard writes.

The page itself has no Grid bridge.
Core and installed renderer modules remain trusted application code and can use
the narrow shared-browser bridge; arbitrary guest-page JavaScript cannot.

### Remote input boundary

Viewer input has a fixed vocabulary: pointer move/down/up, wheel, key down, and
key up. Pointer coordinates must be normalized to `[0, 1]`, wheel deltas are
clamped to `[-1000, 1000]`, key/code strings are bounded, and arbitrary command
or clipboard payloads are rejected.

Each viewer session has a random input generation and increasing sequence.
Inputs must match the signed actor, share generation, and input generation;
replays and stale sequences are rejected. The fixed-window limit is 120 accepted
inputs per second per actor/input generation. Pointer moves are also coalesced
to animation frames in the viewer.

The collaboration controller consumes sequence ordering before checking the
mutable control flag, so an input received while control is off cannot be
replayed after it is enabled. It then requires live sharing, owner-granted
control, current authorization, and the current active surface. Electron applies
a second descriptor, actor, generation, sequence, shape, and rate gate before
mapping normalized coordinates to the guest's current CSS viewport and
dispatching through CDP.

## Lifecycle and reconnection

- No viewer is accepted until the shared window has a world entity. Retracting
  it broadcasts an unavailable state, closes peers, and stops capture.
- Pausing keeps known viewers subscribed but closes their peer connections and
  capture. Resuming broadcasts state; disconnected viewers request a new
  stream.
- Switching the owner's active tab captures the replacement surface. If that
  fails, old tracks are stopped and peers are closed rather than leaving
  viewers on the previous tab.
- An ended capture track broadcasts an interrupted state and closes peers.
- Viewers retry failed requests with exponential backoff from 1.5 seconds up to
  15 seconds. A network reconnect or matching peer join also triggers a new
  request.
- A viewer leaving sends a targeted leave and closes its peer. When the host
  has no viewers or peers, capture stops.
- Closing the shared window, unloading `core.browser`, ending the renderer
  generation, or closing the Grid window closes peer connections, stops tracks,
  clears input gates, releases guests, and clears the temporary partition when
  its last surface is gone.

A persisted anchor can retain its opaque descriptor, but it cannot restore the
owner's URL, credentials, or live page state. Capture and WebRTC connections
are always ephemeral.

## Browser and Electron limits

- Only Electron can host: guest creation, exact-frame capture, session
  hardening, and CDP input dispatch are main-process capabilities.
- A plain-browser Grid client can be a viewer when WebRTC, media playback, Grid
  signaling, and world replication are available.
- Calling `openShared()` without the desktop capture/input bridge fails instead
  of presenting an iframe as shareable.
- Viewer audio may require one local click when browser autoplay policy blocks
  sound.
- This is a live media stream, not deterministic DOM replication. Viewers see
  the same authoritative page with ordinary, potentially different network and
  decode latency.
- There is no TURN relay, recording, shared clipboard, file transfer, per-viewer
  control grant, or recovery of the shared browsing session after teardown.

## Focused verification

Run the browser policy, panel, and sharing tests:

```bash
npm run test:browser
npm run build
git diff --check
```

For a manual two-client check, use an Electron host and a second profile joined
to the same space:

1. Open `browse shared https://example.com`, place the window, and confirm the
   viewer receives page video and guest audio.
2. Inspect the placed anchor and confirm its `params` contain only `version`,
   `shareId`, and `generation`.
3. Navigate and switch tabs on the host. Confirm the viewer follows the active
   guest and never remains on the previous tab after a failed replacement.
4. Pause and resume **LIVE**. Confirm tracks stop while paused and reconnect on
   resume.
5. Enable **Control** and verify pointer, wheel, and keyboard input. Confirm
   `Escape` returns focus locally and is not sent to the page.
6. Revoke control, leave the shared layer or end active colocation, and confirm
   input is rejected and the peer stream closes.
7. Rejoin or reconnect and confirm the viewer requests a fresh stream.
8. Close the shared window and confirm all tracks and viewers stop. Opening
   another shared browser should start signed out in a new temporary session.

When changing Electron, remeasure the `will-attach-webview` partition rewrite
and exact-frame `WebFrameMain` capture behavior in addition to the automated
tests; both are empirical Electron contracts.
