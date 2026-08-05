# Standalone Web Build

Status: design + in progress. This document describes the serverless build of
Grid: `dist/` hosted by any static HTTP server, with the client running fully
on the visitor's machine, and a single-file variant that keeps working when
saved locally and opened from `file://`.

## Goal

A server operator hosts the built `dist/` folder (GitHub Pages, nginx, any
dumb static host). A visitor loads the page and gets a fully working solo
Grid: profiles, spaces, files, media, modules — all persisted in their own
browser. No Grid Node server, no API, no WebSocket. Optionally the visitor
saves a single `grid.html` and runs it offline from disk.

## What the investigation established (2026-08-05)

### Already static-host-clean

- `vite.config.js` uses `base: './'`; every bundle/asset URL is relative.
- Draco/Basis decoders and pdf.js runtime assets ship inside `dist/` and are
  resolved relative to `BASE_URL`/`document.baseURI`.
- No CDN fetches, no webfonts, no COOP/COEP or SharedArrayBuffer
  requirements, no service worker, no special response headers.
- Preferences, keybinds, and the installed-module registry already live in
  `localStorage`.
- Module install-by-URL (`src/core/ModuleLoader.js`) fetches text and
  imports a blob URL — works from any same-origin static file.

### Server coupling (the actual work)

All server traffic funnels through `src/core/serverEndpoint.js` plus two
transports:

1. **Profiles** — `HttpProfileTransport` in `src/profiles/ProfileManager.js`
   (`/api/storage/*`, `/api/app-settings`). Reads degrade to `null` on 404 so
   boot survives a static host, but the first vault write throws: profile
   creation is impossible without a fallback.
2. **Documents and blobs** — `src/modules/core/storage/StorageManager.js`
   (~30 `/api/storage` call sites). `getBlobUrl()` hands server URLs straight
   to `<img>/<video>/<audio>` and range fetches, so every user asset is an
   HTTP request to the Grid server.

Multiplayer (roster/chat/DM/voice signalling) rides the single WebSocket in
`NetworkManager`; the mesh itself is server-to-server (`server/p2p.js`).
Absence is non-fatal (reconnect loop), so the standalone build is inherently
solo. Update, feedback, direct-peer connect, and the `code-ide`/`ai-dev`
add-ons (which pin `localhost:312`) are server-only surfaces to hide.

Known same-origin bugs that also bite subpath static hosts:

- `resolveServerApiBase()` returns root-relative `/api/...` while the bundle
  is `./`-relative — wrong under `https://host/grid/`.
- `NetworkManager` builds `host:port` WebSocket URLs even when
  `sameOrigin: true`.

### Verified `file://` capabilities (headless Chrome, 2026-08)

Measured, not assumed — several contradict common wisdom:

| Works on `file://` | Blocked on `file://` |
| --- | --- |
| `isSecureContext === true` (profile gate passes) | fetch of sibling files (CORS) |
| `crypto.subtle` (vault argon2id/AES-GCM) | external `<script type="module" src>` |
| IndexedDB, including Blob values | OPFS (`SecurityError`) |
| inline module scripts, `import(blobURL)`, blob Workers, `localStorage` | — |

Consequences: the offline variant must be a **single self-contained HTML
file** (everything inlined; wasm/pdfjs assets embedded and handed to their
loaders via blob URLs), and browser-side storage must be **IndexedDB, never
OPFS**.

## Plan

1. **Local storage backend (IndexedDB)** — implement the `ProfileTransport`
   interface and a StorageManager document/blob backend on IndexedDB;
   `getBlobUrl()` returns `URL.createObjectURL` object URLs. Backend selected
   by runtime probe (server reachable → HTTP, otherwise local) with an
   explicit `?standalone=1` override.
2. **Standalone capability flag** — suppress Network/Update/Feedback/add-on
   surfaces when no server is present; fix the API-base and WS-URL
   same-origin bugs.
3. **`build:web` target** — the normal `dist/` for static hosting plus a
   single-file `grid.html` for the save-and-carry story. Space import/export
   files are the portability path between hosted instances and saved copies.
