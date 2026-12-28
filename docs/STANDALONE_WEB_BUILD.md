# Run Grid in a browser without a server

Build Grid from the [repository checkout](../README.md#first-session).

```sh
npm run build:web
```

Serve the complete `dist/` directory from a static host over HTTPS or
use localhost for testing. To try a local build, run the following from
the repository root.

```sh
python3 -m http.server 8080 --bind 127.0.0.1 --directory dist
```

Open [Grid in standalone mode](http://127.0.0.1:8080/?standalone=1).
The server only serves files. Your profiles, spaces and imported files stay
in the browser’s IndexedDB storage for this site. Use space export before
clearing site data or moving to another browser, device or origin.

## Choosing where to store data

Grid chooses a storage backend before opening the profile picker.
[Server detection](../src/core/serverEndpoint.js) follows this order.

1. `?standalone=1` forces local storage. `?standalone=0` selects server mode.
2. An explicit `serverHost`, `serverPort` or `serverProtocol` selects server mode.
3. A saved `file://` page defaults to local storage.
4. An ordinary web page checks for a Grid server at the resolved
   `/api/app-settings` endpoint. A static site without a Grid response
   starts in standalone mode.

On this computer, a page served from a port other than 312 asks its own address
first. If a Grid answers there, the page uses it and adds `serverPort` to its
address. Otherwise it looks for Grid on port 312.

Open **Cyberdeck → System → Storage mode** to choose **Go standalone** or
**Look for a Grid server**. Switching reloads Grid. Each mode has its own
profiles and data. Export and import a space to move it between modes.
A saved page has no server address to check.

Standalone sessions are solo. Peer connections, server updates and
server-backed add-ons require a Grid server. The [feedback button](FEEDBACK.md)
opens GitHub Issues in a new tab and needs an internet connection.

## Saving a single HTML file

Open `dist/grid.html` directly for an offline session. The page includes
the app bundle. Browser storage rules for local files vary, so keep an
export of important spaces and check that they reopen in your browser.

- Compressed models that require external Draco or Basis decoders may fail.
- PDFs may render incompletely without external character maps,
  [fonts](PDF_FONTS.md) or image decoders.
- URL-installed modules need a host that accepts requests from a `null` origin.

Serve the entire `dist/` directory to make the bundled asset files available.

## Implementation and tests

[LocalGridStore](../src/core/LocalGridStore.js) provides document and blob
storage. [LocalProfileTransport](../src/profiles/LocalProfileTransport.js)
handles profiles without machine-wide server settings. Run
`npm run test:standalone` to check storage and server detection.
