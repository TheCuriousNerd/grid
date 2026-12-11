# Standalone Web Build

Status: implemented. This document describes the serverless build of Grid:
`dist/` hosted by any static HTTP server, with the client running fully on
the visitor's machine, and a single-file variant that keeps working when
saved locally and opened from `file://`. Build both with `npm run build:web`;
run the backend/detection tests with `npm run test:standalone`.

## Goal

A server operator hosts the built `dist/` folder (GitHub Pages, nginx, any
dumb static host). A visitor loads the page and gets a fully working solo
Grid: profiles, spaces, files, media, modules — all persisted in their own
browser. No Grid Node server, no API, no WebSocket. Optionally the visitor
saves a single `grid.html` and runs it offline from disk.

## Implemented runtime

1. **Local storage backend (IndexedDB)** — implemented. `LocalGridStore`
   (`src/core/LocalGridStore.js`) mirrors the `/api/storage` response shapes
   over IndexedDB: documents, content-addressed blobs (SHA-256 verified with
   `hash-wasm`), partial transfers, GC/cleanup/stats, and synchronous
   `getBlobUrl()` object URLs minted from a warmed blob-handle cache.
   `LocalProfileTransport` (`src/profiles/LocalProfileTransport.js`) is the
   matching `ProfileTransport`; it deliberately omits the app-settings methods
   so the gate hides machine-wide switches that belong to a Node server.
   Selection happens in `main.js` before the engine exists: `?standalone=1`
   forces local, explicit `?serverHost/Port/Protocol` force a server, a
   non-http(s) page is local, and otherwise `detectGridServer()`
   (`src/core/serverEndpoint.js`) probes `/api/app-settings` for a Grid JSON
   answer. `npm run test:standalone` covers the backends and detection;
   the flow was verified end to end against `python3 -m http.server` serving
   `dist/`: gate → profile vault → engine ready → save/blob → reload →
   unlock → data intact.
2. **Standalone surface stand-down** — implemented. `isStandaloneRuntime()`
   (`src/core/serverEndpoint.js`) reads the boot flag `main.js` sets.
   NetworkManager neither dials nor reconnects; it reports a `standalone`
   status that the Network panel and status widget explain, and manual
   retry/direct-peer answers name the reason. UpdateManager answers
   status/check/apply locally as an unsupported channel (`reason:
   'standalone'`) so the console command and Cyberdeck System section degrade
   like an unsupported install. The legacy local feedback API requires a Grid
   backend. The alpha feedback launcher opens the hosted form. Same-origin API bases
   now resolve against the page's directory, so a subpath static or proxied
   host addresses `/grid/api/...` instead of the origin root.
3. **`build:web` target** — implemented. `npm run build:web`
   (`scripts/build-web.mjs`) produces the normal `dist/` for static hosting
   plus `dist/grid.html`: a second Vite pass with `inlineDynamicImports`
   folds the dynamic pdf.js chunk into one bundle, which is then inlined into
   a single self-contained page. Save it (or download it from the host) and
   it runs from `file://` with full persistence. Space import/export files
   are the portability path between hosted instances and saved copies.

## Switching modes from inside Grid

Cyberdeck → System → Storage mode shows which mode this boot chose and
offers the switch: **Go standalone** on a server-backed page, **Look for a
Grid server** on a standalone one (hidden on a saved `file://` page, which
has no address a server could answer on). The mode is chosen before the
engine exists, so switching reloads Grid with the `?standalone` flag pinned
or cleared and opens the other mode's profile picker — each mode keeps its
own profiles and data, and space export/import moves worlds across.

## Known degradations in the saved single file

`file://` cannot fetch sibling or remote files, so inside a saved
`grid.html`:

- Draco/Basis-compressed models cannot load their wasm decoders
  (uncompressed glTF/GLB and all blob-stored media work).
- pdf.js falls back to its main-thread path and cannot fetch cmaps, standard
  fonts, or wasm image decoders; exotic PDFs may render incompletely.
- Installing external modules by URL needs the module host to allow
  cross-origin fetches from a `null` origin.

None of these apply to the hosted `dist/` form, where the same assets are
served alongside the bundle.

## Historical investigation (2026-08-05)

These notes record the state before the standalone storage backend landed.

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
