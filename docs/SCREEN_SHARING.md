# Screen Sharing and RustDesk

## Current scope

`core.desktops` provides an opt-in, owner-authoritative **Screen Share** managed
window. In the Electron app, the owner explicitly chooses an application window
or display. The owner gets a local video preview that can stay as a 2D Grid
window or be placed into the 3D world. Authorized colocated users see the same
live pixels through WebRTC.

The console entry points are:

```text
share
share window
share screen
share rustdesk
```

`screen-share` and `window-share` are dedicated shortcuts for display-only and
window-only selection. The RustDesk form opens the Screen Share panel and
launches an installed, allowlisted RustDesk application; once its native window
is visible, the owner clicks **Choose source**. Grid does not inspect RustDesk
credentials, connection IDs, address books, configuration, or traffic.

Remote viewers are always view-only; Windows, macOS 13+, and Linux hosts can optionally share computer audio. The
owner operates the original native application window. Electron desktop capture
provides pixels, not a supported way to inject input into an arbitrary external
OS window.

## Public and private state

The placed public anchor contains only:

```js
{
  version: 1,
  shareId: "<opaque id>",
  generation: "<opaque id>"
}
```

The source ID, source type, application/window title, thumbnail, RustDesk
process state, and raw `MediaStream` object remain owner-local. They are not
persisted in a space, replicated in an entity, or serialized into signaling
messages; only the encoded media tracks cross authorized peer connections. This
metadata boundary does not redact the video: credentials, connection IDs,
notifications, or any other content visibly rendered inside the selected
source are part of the shared pixels.

The Electron main process owns the source selection. The renderer receives only
an opaque selection capability and a display label for its local chrome. The
capability is bound to the exact Grid window, renderer generation, and share
descriptor. A full renderer restart, app restart, terminal close, or explicit
release invalidates it. A restored anchor therefore returns with **Choose
source** rather than silently recapturing the desktop.

Duplicating an anchor creates a fresh descriptor and no source selection.

## Capture boundary

Shared browsers and Screen Share use one display-capture broker across
Electron sessions. Electron exposes only one `setDisplayMediaRequestHandler`
per session, so the broker is the sole owner: an exact short-lived Grid grant
wins when one exists, an authorized browsed session may use its site picker as
a fallback, and every other request is denied.

Each capture follows this path:

1. A user gesture opens Grid's sandboxed thumbnail source picker.
   One Grid window may have only one picker open at a time, even across
   different Screen Share panels and browsed-page requests.
2. Electron enumerates the requested `window`, `screen`, or combined source
   class and excludes Grid's own application windows from window capture.
   Persistent Screen Share displays without a stable, bounded Electron
   `display_id` fail closed. A site's one-shot choice is instead revalidated
   immediately and never becomes a reusable selection.
3. The chosen raw `DesktopCapturerSource.id` stays in the main process.
4. Immediately before `getDisplayMedia()`, the preload asks main to prepare the
   opaque selection.
5. Main rechecks the Grid window, renderer generation, descriptor, selection,
   and live source, then creates a five-second, one-use grant for that exact
   requesting frame.
6. The shared broker consumes the grant and returns the selected
   `DesktopCapturerSource`, plus loopback audio only when explicitly confirmed.
   Requests without a live grant are denied.
7. The resulting `MediaStream` stays in Grid's trusted renderer and is attached
   to peer connections; it never crosses `contextBridge`.

Application-window capabilities authorize one actual capture. Native window
handles can be recycled, so pausing, capture loss, or a renderer/module/UI
reload clears the window selection and requires the owner to choose it again.
A display selection may resume only while its stable main-process display
identity still matches. Neither identity is exposed in the public anchor or
renderer signaling.

Capture is bounded to an ideal 1280×720 at 20 fps, with maxima of 1920×1080 and
30 fps. System audio is requested only after explicit opt-in and
confirmation in the source picker. Loopback may include unrelated applications.
Microphone speech filters are disabled to preserve computer audio.
The audio grant is bound to the main-process source selection; a prepare request
cannot add audio to a video-only grant.

On Linux/Wayland, Grid enumerates through Electron's PipeWire portal once. Grid
confirms that single selected source and the audio choice, then passes the exact
source directly to capture without re-enumerating it. Portal grants are consumed
once, including display grants: pause, capture loss, and module/UI reload require
choosing the source again. The portal controls whether the selection is a screen
or window; the dedicated shortcuts cannot constrain every portal implementation.

## Viewer authorization

Screen Share uses the shared-surface transport already exercised by the shared
browser, but has separate `desktop-share-*` signaling types. A viewer is
accepted only while:

- the public anchor is placed in the world;
- presence reports the viewer as actively colocated;
- the viewer may visit the anchor's layer; and
- signed, targeted signaling matches the current share, generation, lifecycle,
  and negotiation.

Losing colocation or layer access closes the peer connection. Retracting the
anchor closes viewers but may keep the owner's local 2D preview alive. Pausing,
closing, source-track termination, renderer loss, or module teardown stops the
capture and connections. After an application-window capture stops, the owner
must explicitly choose that window again. A manually paused or module-reloaded
display may resume without another picker while its display identity still
matches; an OS-ended display track or renderer loss requires a fresh choice.

The viewer UI does not enable or send pointer, wheel, or keyboard input, and the
host transport independently refuses to grant control for a desktop share.

Electron does not provide a way to abort an in-flight `getDisplayMedia()` call.
If the platform call itself never settles, reload that Grid window before
starting another capture. Grid deliberately keeps the shared capture queue
closed in that case so the late request cannot consume another share's grant.

## RustDesk boundary

The stock installed RustDesk client has no supported public API for embedding
its decoded framebuffer and input channel inside Grid. The current adapter
therefore does two narrow things:

- detects a fixed allowlist of standard RustDesk installation locations; and
- launches that detected executable with an empty argument list.

Renderer code cannot provide a path, remote ID, password, URL, or command-line
argument. Installation paths and launch errors are redacted at IPC.

After launch, the owner waits for the native RustDesk window and explicitly
chooses it like any other application window. RustDesk remains responsible for
its own remote-session security; Grid creates a second, explicit presentation
boundary for the selected pixels. The child process receives an allowlisted
launch environment rather than Grid's complete environment, and no
renderer-provided argument or working directory is accepted.

Direct owner input inside the Grid preview is future work. Plausible supported
paths are a separately configured RustDesk web client or a deliberately
permissioned, platform-specific accessibility/input service. Either requires
its own consent, focus, coordinate, keyboard, rate, lifecycle, and audit design;
it must not be approximated by silently granting remote viewers control.

## Computer audio

Enable **Share computer audio** before choosing a source. The native
confirmation explains that this captures system audio, including other apps, even
when the selected picture is one window. Audio defaults to off and is bound to
the confirmed source selection; changing it requires choosing a source again.
The owner preview stays muted. Viewers with an audio stream have local Mute and
volume controls; browser autoplay rules may require a click before playback.

Audio uses Electron's native backends: CoreAudio Tap on macOS 14.2+,
ScreenCaptureKit on macOS 13–14.1, and PulseAudio loopback on Linux (including
PipeWire installations running pipewire-pulse). At startup Grid automatically
selects ScreenCaptureKit on macOS 13–14.1 by disabling the CoreAudio Tap feature,
and retains the default CoreAudio Tap path on macOS 14.2+. No user backend
selection or version-specific setup is needed. Grid enables Chromium's
`PulseaudioLoopbackForScreenShare` feature before app readiness. macOS 12 keeps
video sharing but disables computer audio. No microphone fallback is used.

The macOS package includes `NSAudioCaptureUsageDescription`; the OS may ask for
recording permission. A denied request or a missing/already-ended audio track
stops the acquired media and reports a recoverable error. Silence alone does not
indicate failure: a live stream can legitimately be silent. Microphone voice
remains separate from shared computer audio.

### Platform verification

On each supported platform, play audio, enable the checkbox, choose a screen and
then a window, and confirm a second local peer receives both picture and sound.
Check viewer mute/volume, pause, source replacement, OS stop-sharing, and module
reload. Repeat with audio off and with recording permission denied. On Wayland,
check portal prompts (some backends may ask again when restoring the OS grant) and that a paused/reloaded source
requires a new choice. On Linux test PulseAudio and pipewire-pulse separately.

On this macOS 26.6.2 host, Electron 43.2.0 / Chromium 150.0.7871.129 provided live
video and audio through the implemented grant/capture path. A separate renderer
received 402 audio packets through a local WebRTC connection and measured a
non-zero decoded peak (0.0631) after media-element playback started.
A second run using the automatic macOS 13 backend configuration selected
ScreenCaptureKit on the same host: the separate renderer received 401 audio
packets and a decoded peak of 0.0297. This exercises the older capture backend,
not an actual macOS 13 installation.
Linux and older macOS require device verification; mocked IPC tests verify their
grant, cancellation, and lifecycle policy but cannot prove native audio output.
