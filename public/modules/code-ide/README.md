# Code IDE (`ext.code-ide`)

An optional, self-contained Grid add-on that embeds
[code-server](https://github.com/coder/code-server) (VS Code in the browser)
inside a private Grid window, opened on a private per-profile workspace
directory. Setup is automatic and there is no login screen. Files move between
the Grid inventory and the workspace only through explicit user actions —
**drag items from the Inventory window onto the IDE**, **Import from
inventory…**, or **Send to inventory** — nothing syncs automatically, and
inventory blobs remain the content-addressed source of truth.

The whole feature is this removable folder: a renderer module (`index.js`)
plus a server add-on (`server/index.js`) discovered through `addon.json`.
Grid core needs no changes.

## Install and use

1. In Grid, open the Console (backquote) and run:
   `mod install /modules/code-ide/index.js`
2. Run `ide` and authorize your profile once.
3. That's it. On first open the module downloads the pinned code-server
   release (~117 MB from `github.com/coder/code-server`, progress bar in the
   window), verifies it against a SHA-256 digest baked into this module,
   installs it under the Grid data directory, starts it, and shows the
   workbench. Later opens go straight to VS Code.

An existing install is used automatically instead of downloading:
`GRID_CODE_SERVER_BIN` (or `GRID_VSCODE_CLI_BIN` on Windows), then a previous
managed install, then `code-server` on PATH or the common Homebrew prefixes.

Console: `ide [open|start|status|stop]`.

## Windows

code-server publishes no Windows build, so on Windows the add-on automatically
uses its second backend flavor: Microsoft's VS Code CLI running
`code serve-web` (win32 x64/arm64). The pinned CLI (~9 MB) is downloaded and
digest-verified exactly like code-server; on its first start the CLI itself
downloads the matching VS Code server component (~100+ MB) from Microsoft's
signed update service into the Grid data directory — that second stage rides
Microsoft's delivery pipeline rather than our pin, and can take a few minutes
once. serve-web listens on a Windows named pipe (unix socket elsewhere) and is
anchored to the token path via `--server-base-path`, so the same
token-proxy/no-login model applies. It serves the Microsoft-licensed VS Code
build (`--accept-server-license-terms` is passed for headless start) with the
official marketplace.

`GRID_CODE_IDE_BACKEND=serve-web|code-server` overrides the flavor on any
platform. The serve-web flavor is fully exercised on macOS/Linux by tests and
live runs; the Windows named-pipe path is covered by unit tests and still
wants one smoke test on real Windows. Grid's 32-bit Windows build can spawn
the 64-bit CLI on a 64-bit OS; true 32-bit Windows has no VS Code server at
all.

## What runs where

- The server add-on activates on demand at `/api/addons/code-ide` (loopback +
  trusted-renderer-origin gated by the generic add-on host, re-checked here).
- A profile pairs by signing a fresh challenge with its P-256 identity and
  confirming an in-window authorization once; paired keys persist in
  `grid_data/.addons/code-ide/authorized-profiles.json`.
- The managed install lives in `grid_data/.addons/code-ide/runtime/`. The
  release version, per-platform asset names, byte sizes, and SHA-256 digests
  are pinned in `server/index.js`; a download that does not match bit-for-bit
  is deleted, never executed. Flavors: code-server on macOS/Linux, serve-web
  on Windows (see the Windows section).
- code-server runs with a minimal environment, `--auth none`, and a **unix
  socket** in a 0700 temp directory — it never listens on a TCP port. The only
  way in is the add-on's reverse proxy on `127.0.0.1:<random port>`, which
  requires a per-start 192-bit capability token in the URL path and strips
  referrer headers so the token cannot leak. The iframe receives the token
  over the authenticated add-on socket; no password, no cookies.
- code-server's settings/extensions are isolated under
  `grid_data/.addons/code-ide/code-server/` via `XDG_DATA_HOME`/
  `XDG_CONFIG_HOME` (your global `~/.config/code-server` is untouched). The
  process stops ~10 minutes after the last IDE window disconnects, on
  `ide stop`, or when Grid shuts down.
- The per-profile workspace lives at
  `grid_data/.addons/code-ide/workspaces/<profile-key-hash>/`; imports land in
  its `inventory/` subfolder. Transfers are capped at 25 MB per file, listing
  is bounded, and the bridge rejects absolute paths, `..`, dotfiles, and
  symlinks.
- Dragging from the Inventory window imports copies: the drop overlay covers
  the whole IDE window (the code-server iframe would otherwise swallow the
  drag), and both inventory records and Local Files rows are accepted. A
  dropped folder is expanded client-side and recreated under `inventory/`;
  folder segments are sanitized per level, capped at 8 levels and 64 files per
  drop, and a directory that resolves outside the workspace is refused.
  Module chips carry no file bytes and are skipped. An entry listed over the
  25 MB cap is refused before its bytes are read, so a large dropped file is
  never materialized just to be rejected.

## Security model — read this

**Authorizing a profile grants host access.** code-server ships an integrated
terminal and a full file browser running as the OS user that hosts the Grid
backend. The workspace is the default folder, not a jail. Only authorize
profiles you would trust with a local terminal.

Mitigations in place:

- The automatic install refuses any download that does not match its pinned
  SHA-256 and size; nothing downloaded is executed before verification.
- The IDE backend is a unix socket in a 0700 directory behind a token-guarded
  loopback proxy; it is never reachable from the LAN or the server mesh, and
  there is no unauthenticated TCP listener and no guessable login endpoint.
- The add-on socket requires a signed profile identity plus a one-time
  explicit authorization click (or `GRID_CODE_IDE_PAIRING_CODE` for headless
  setups; `GRID_CODE_IDE_PROFILE` pre-authorizes keys).
- The IDE window uses private placement: peers in a shared space see only a
  blank private-window anchor, never the IDE contents or its capability URL.
- Remote/LAN visitors cannot use the IDE: it runs where the backend runs.

## Limitations

- Windows uses the serve-web flavor (see above); true 32-bit Windows is
  unsupported.
- Dotfiles and `node_modules` are editable inside the IDE but are not listed
  or transferable through the inventory bridge.
- One code-server process per profile; two windows of the same profile share
  it. The capability token rotates on every start, so an "Open in browser"
  tab from a previous run stops working after a restart.

## Tests

```
npm run test:code-ide
```

Runtime tests use an injected fake runtime, stub backend binaries on unix
sockets (both flavors), and a local miniature release server for the
installer; they do not require a real code-server/VS Code install or network
access.
