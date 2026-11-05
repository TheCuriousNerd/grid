# Optional module sandbox

Unrestricted execution remains the default for **everyone**. Existing installs,
Hello Grid, Stats and AI Dev are not migrated. Source risk scans remain advisory;
no finding selects a runtime or blocks installation. The optional sandbox has a
bounded capability API; it is not a replacement for every unrestricted module API
or a security certification.

## Explicit opt-in and permission review

A sandbox module declares data on its **first line**, before any JavaScript runs:

```js
// grid-runtime: {"mode":"sandbox-v1","id":"ext.my-demo","permissions":["ui.text"]}
export default {
    async onLoad(api, { previousState }) {
        const panel = await api.ui.open('Hello', 'Host-rendered text');
        await api.ui.update(panel, 'Updated text');
        // await api.ui.close(panel);
    }
};
```

Supported permissions are `ui.text`, `ui.controls`, `ui.widgets`, `storage`, `network`,
`world.read`, `world.edit`, `files.read` and `media.playback`. A module-exported `manifest.runtime` alone does
**not** select isolation: evaluating that manifest would already execute its
top-level code. The first-line JSON supplies the external module ID, permissions,
and optional `networkOrigins`; exported JavaScript metadata is never evaluated in
the host.

The original text-only sandbox remains compatible without a new permission
dialog. An expanded declaration opens one host review window with a checkbox for
each requested permission **before source evaluation**. Only checked permissions
are granted. Approval applies to the exact source SHA-256, requested list and
normalized HTTPS origins, stored separately from module data in the current
profile. Unchanged source reuses the chosen subset. Changed source requires fresh
review; previously denied and newly requested scopes start unchecked. Cancel,
unavailable confirmation, failed persistence, or a changed lifecycle/profile
aborts the load. The Worker can inspect its effective choices with
`api.permissions.has(name)` and `api.permissions.list()`; denied operations fail
with the required permission name.

`mod list`, Cyberdeck's module row and panel titles show the actual execution
mode; module lists also show `starting`, `running` or `stopped`. In the module's
Cyberdeck menu, **Sandbox permissions…** shows each requested permission as a checkbox, the HTTPS
destinations, status and a stop reason. Saving a changed selection stops the
runtime; explicitly reload to apply it. **Revoke access** removes the entire
saved grant and immediately stops the runtime. Reload requests review again.
File and media item selection is separate from this module-level grant.

Management APIs accept `{ runtime: 'sandbox-v1' }` on `install`, `loadFromURL`,
`loadFromCode`, `installFromCode`, and source reload operations. This selection
requires the same declaration and refuses a missing or unsupported declaration.
The declaration itself opts in even if an unrestricted option is supplied.
URL and pinned-source installs persist the selection; reload and boot cannot
silently downgrade changed source to unrestricted. A failed URL refetch may
retain/restart previously sandboxed source under the existing reload policy.
An unsupported or failing sandbox never falls back to host execution. To return
deliberately to unrestricted execution, remove the declaration and explicitly
reinstall with the unrestricted selection.

## Execution boundary

In Electron, main opens one hidden `BrowserWindow` per sandbox module. Its top-level
`data:` page has an opaque origin and a restrictive CSP. The window uses an
ephemeral session, `sandbox: true`, `contextIsolation: true` and
`nodeIntegration: false`, with no Grid preload, webview or plugins. Main denies
navigation, popups, permission requests, downloads and external network
requests. Before sending module source, it verifies that the runner has an OS
process ID distinct from every other app WebContents and that process metrics
are available. A missing or shared process aborts the load; Electron never
falls back to execution in Grid's renderer.

A separate minimal preload starts a classic Blob Worker but exposes no API to
the page and never evaluates module source. Browser and standalone builds keep
the hidden iframe with only `sandbox="allow-scripts"`: its trusted bootstrap
starts the same Worker. That iframe has an opaque origin and CSP but no
per-module OS-process separation. In both paths, only the Worker imports the
module as one UTF-8 data module, exactly once. This preserves Unicode at the
1 MiB source limit and avoids opaque-origin module-Worker startup failures.
Module code never executes in a page or frame with navigation APIs.

The Worker inherits `default-src 'none'`, the nonce/Blob/data script allowances
needed by its carrier, Blob workers, `connect-src 'none'`, and no frames, forms,
objects or base URLs. Before importing source, bootstrap checks the opaque
origin, IndexedDB denial, rejection of CacheStorage/OPFS access when those APIs
exist, and rejection of a local data-URL fetch by CSP. Bootstrap failure or a
startup timeout rejects the load. CSP and opaque origin provide the
network/storage boundary; the API facade alone is not that boundary.

The API exchanges data through a private MessagePort. In Electron, the minimal
preload relays bounded messages through authenticated main-process IPC to
Grid's existing broker; the runner receives no Grid preload or desktop API.
No host DOM, engine, profile, identity, Three.js object, filesystem path or
general module facade is supplied. Named host handlers validate arguments and
return sanitized data. Main binds the runner to the calling Grid window;
the broker checks permission and generation/profile identity again, so a
forged operation name or caller ID cannot add authority.

## Host-rendered UI

`ui.text` retains the original methods:

| Method | Input | Result |
| --- | --- | --- |
| `api.ui.open(title, text)` | Title ≤80 characters; text ≤8,192 | Opaque panel handle |
| `api.ui.update(handle, text)` | Current owned handle and bounded text | `null` |
| `api.ui.close(handle)` | Current owned handle | `null` |

`ui.controls` adds schema-based forms:

```js
const handle = await api.ui.form.open({
    title: 'Example form',
    controls: [
        { type: 'text', text: 'This text is rendered by Grid.' },
        { type: 'textInput', id: 'note', label: 'Note', value: '', maxLength: 500 },
        { type: 'button', id: 'save', label: 'Save' }
    ]
});
const off = api.events.on('ui.action', ({ handle: source, id, value }) => {
    if (source !== handle) return;
    // id and value describe a declared control, never a DOM event or element.
});
// await api.ui.form.update(handle, replacementControls);
// await api.ui.form.close(handle);
// off();
```

| Control `type` | Required fields besides `type` | Optional fields |
| --- | --- | --- |
| `text` | `text` | None |
| `button` | `id`, `label` | `disabled` |
| `textInput` | `id`, `label`, string `value` | `disabled`, `maxLength` (1–2,048; default 1,024) |
| `number` | `id`, `label`, finite numeric `value` | `disabled`, `min`, `max`, positive `step` |
| `checkbox` | `id`, `label`, boolean `value` | `disabled` |
| `select` | `id`, `label`, `value`, `options: [{ value, label }]` | `disabled` |

Forms allow up to 24 controls and 16,000 serialized characters of normalized
content. Titles are at most 80 characters, labels 120, and static text 8,192.
Control IDs are unique per form, at most 64 ASCII letters/digits/`_`/`-`, starting
with a letter. Selects have 1–30 unique choices with values up to 120 characters.
Numeric bounds and values must be within ±1,000,000,000; the default step is 1.
Unknown fields, malformed values and oversized schemas are rejected. Labels and
single-line values reject control/format characters; text paragraphs allow
newlines and tabs. The host chooses all DOM and styling, including accessible
labels; modules cannot supply HTML, CSS, URLs, markup handlers or DOM nodes.

`ui.action` carries only `{ handle, id, value }`: `null` for buttons, a sanitized
string for text/select fields, a finite in-range number or a boolean. It requires
a trusted native interaction with a current enabled control; programmatic DOM
clicks and detached/replaced controls cannot emit actions. Inputs report on native
`change`, rather than on each keystroke. Form replacement validates first,
releases old listeners and restores focus by declared ID when possible.
`ui.closed` carries `{ handle }` when the host actually closes a form; explicit
API close and runtime teardown do not emit it. `api.events.on()` returns an
unsubscribe function; a runtime can register at most 16 handlers per event name.

All panels are managed, non-placeable windows with visible module identity and
execution mode. Text and form panels share **two total panel slots per runtime**.
Random handles never work in another runtime, after close, reload or revocation.
Actual user close releases its slot. Host window handles stay on the host.

## Managed widgets

`ui.widgets` adds small host-rendered text panels with optional action buttons:

```js
const widget = await api.widgets.create({
    id: 'status',
    title: 'Module status',
    text: 'Ready',
    placement: 'top-right',
    actions: [{ id: 'refresh', label: 'Refresh' }]
});
api.events.on('widget.action', async ({ handle, id }) => {
    if (handle === widget && id === 'refresh') {
        await api.widgets.update(widget, { text: 'Refreshed' });
    }
});
// await api.widgets.remove(widget);
```

`create({ id, title, text, actions?, placement? })` returns a random runtime-owned
handle. `update(handle, { title?, text?, actions? })` replaces the chosen fields;
`remove(handle)` removes its instance. IDs and action IDs are 1–48 ASCII
letters/digits/`_`/`-`, beginning with a letter. Titles and button labels are at
most 80 characters; widget text is at most 2,048. Up to four unique actions are
accepted, each `{ id, label, disabled? }`. Two widgets may be active, and at most
four distinct local widget IDs may be used in one runtime. These widget slots
are separate from the shared two-window panel budget. HTML, CSS, URLs, callbacks,
arbitrary positioning and unknown schema fields are rejected.

The host registers an owner-aware kind and stable instance ID
`<module-id>:sandbox-widget:<local-id>`. Grid's WidgetManager manages drag,
six-region docking, free coordinates, visibility, collapse and movement lock,
preserving the user's choices by stable ID through module reloads. `placement`
is an initial default only; updates cannot force a hidden widget visible or
overwrite its position. Hidden widgets remain discoverable in **Cyberdeck →
Settings → UI → Panels**. Removing/unloading a widget retains its saved layout;
creating the same local ID restores it. Content and callbacks are freshly built,
and opaque API handles are never reused.

`widget.action` contains only `{ handle, id }` and requires a trusted click on an
enabled, current button in a visible, expanded widget. Programmatic clicks and
stale/replaced controls do not emit. Lifecycle disposal removes only this
module's instances and token-owned registrations; stale callbacks cannot revive
a stopped runtime or remove a replacement owned by another registration.

## Module-scoped storage

With `storage`, modules can call `api.storage.get(key)`, `set(key, value)`,
`remove(key)` and `keys()`. Missing reads return `null`; set returns `null`,
remove returns whether a value existed, and keys returns sorted names.

Data uses the existing profile-local module storage namespace, with a separate
`sandbox.data.v1` record inside it. It survives reload, disable, uninstall and
reinstall until explicitly cleared through related-data management. It cannot
read host preferences, grants, another module's namespace or the identity vault.
This storage API does not add encryption or turn profile documents into secrets.

There are at most 64 keys, 64 KiB of serialized UTF-8 JSON in total and 8 KiB per
value. Keys are 1–64 ASCII letters/digits/`.`/`_`/`-`, starting with a letter or
digit; `constructor`, `prototype` and `__proto__` are reserved. Values are bounded
JSON data with finite numbers, at most 16 nesting levels and 4,096 visited nodes;
arrays allow 256 items and objects 128 fields. Accessors, unsupported objects,
prototype keys and oversized structures fail validation.

## User-selected Grid text files

`files.read` allows `api.files.pick()` to open a trusted Grid picker. The module
sees no file catalog, paths, hashes or bytes until the person selects one entry.
Eligible entries are the current user's visible active-world text files and
Inventory text files with local bytes. The picker is bounded to 100 visible
choices from bounded scans; it never opens the macOS file picker or triggers a
remote download. A selection returns `{ handle, name, mimeType, size, source }`.
`api.files.readText(handle)` returns `{ text }` for strict UTF-8 text-like content
up to 64 KiB; `api.files.release(handle)` discards the opaque runtime handle.
Reads recheck the selected item, profile, world, ownership and local availability.
At most four handles and two reads can be active, with at most eight picker
attempts per runtime. A module granted both `files.read` and `network` can send
selected text to one of its approved HTTPS origins, so review those two scopes
together. File reading never exposes arbitrary device paths or a raw file API.

## User-selected Grid media playback

`media.playback` exposes `api.media.select()`, `status(handle)`,
`toggle(handle)` and `seek(handle, seconds)`. Select exactly one Grid audio or
video entity in the active world, then confirm that named item in a trusted host
window. The module receives an opaque handle and bounded playback status, not
media bytes, URLs or paths. Playback commands use Grid's existing media
transport and require the selected entity to remain visible and permitted in the
same world, with bytes already available locally. The selection expires when
the module stops or the world/item authority changes. At most two media handles
are active per runtime. Local-only commands do not start a file transfer.

## Active-world editing and rendering

`world.read` exposes sanitized active-world summaries through
`api.world.list({ query?, entityId?, after?, limit? })` and allowlisted component
summaries through `api.world.components({ entityId })`. A page contains at most
25 entities. Summaries contain bounded names/types, transforms, approved
appearance/component data, visibility and ownership/editability flags, rather
than Entity instances, arbitrary authored data or other users' identity objects.

`world.edit` exposes these bounded mutations:

| Method | Argument object |
| --- | --- |
| `api.world.create()` | `{ type, position, rotation?, scale?, name?, color?, opacity?, wireframe? }` |
| `api.world.transform()` | `{ entityId, transform: { position?, rotation?, scale? } }` |
| `api.world.presentation()` | `{ entityId, properties }` |
| `api.world.rename()` | `{ entityId, name }` |
| `api.world.remove()` | `{ entityId }` |
| `api.world.configureComponent()` | `{ entityId, type, componentId?, properties, enabled? }` |
| `api.world.removeComponent()` | `{ entityId, componentId }` |

The supported primitives are `core:cube`, `core:sphere`, `core:pyramid`,
`core:cylinder`, `core:plane`, `core:capsule` and `core:torus`. Editing existing
objects requires a primitive owned by the current user in the active world,
including the current layer and object mutation permissions. A grant can edit
existing owned primitives; it is not restricted to the module's own creations.
Creation is limited to 64 objects per runtime. Positions stay within ±10,000,
rotations within ±1,000 radians and scales within 0.05–50.

Presentation allows color, opacity, wireframe and the built-in rotate/bob motion
settings. Components are limited to bounded `light` and `material-surface`
settings: built-in lighting, standard materials and approved surface presets
such as hologram, stone, water, wood and floorboards. Arbitrary scripts, custom
GLSL, texture/model URLs and asset references are not accepted. Component graphs
are bounded to 16 entries and use revision-checked transactions with lifecycle,
active-world, ownership and permission rechecks before asynchronous commits.

Mutations use the normal host authoring/persistence paths and Grid undo history.
Component undo/redo also rechecks live ownership, permissions and revisions.
Authored objects and edits remain when the module stops; teardown does not undo
them. `world.changed` reports this runtime's successful broker mutations as
`{ kind, entityId }`; it is not unrestricted access to Grid's global event bus.

## Explicit HTTPS requests

`network` requires exact declared HTTPS origins, for example:

```js
// grid-runtime: {"mode":"sandbox-v1","id":"ext.network-demo","permissions":["network"],"networkOrigins":["https://example.com"]}
export default {
    async onLoad(api) {
        const result = await api.network.request({ url: 'https://example.com/' });
        // result: { status, headers, text }
    }
};
```

The Electron host forwards validated requests through a main-process anonymous
HTTPS transport. Every DNS answer must be public; the validated address is pinned
to the connection while TLS still verifies the declared hostname. IP literals,
local/private/reserved destinations, credentials in URLs and undeclared origins
are rejected. Up to eight exact origins may be declared; there are no wildcards.

Supported methods are `GET`, `HEAD` and `POST`. Only `accept` and `content-type`
request headers are accepted; content types are JSON, plain text or URL-encoded
form data. POST bodies are strings up to 8 KiB. Responses are text up to 64 KiB,
with an allowlist of non-sensitive response headers. No cookies, authentication
headers, host credentials, redirects or browser session state are attached or
exposed. Each runtime and Electron window permit at most two concurrent requests;
requests time out after 10 seconds and are cancelled on revocation/navigation.

Direct Worker `fetch`, WebSocket, XHR and external imports remain blocked by CSP.
**Browser and standalone builds have no production network transport**: this
capability returns an explicit unavailable error there. It never falls back to
renderer fetch or changes the Worker's network policy.

## Lifecycle, revocation and resource limits

Sandbox modules may implement `onLoad(api, { previousState })`, `onReady()`,
`onUpdate(delta)`, `onSpaceEnter({ id })`, `onSpaceLeave({ id })`,
`onUnload({ reloading })`, `onDisable()` and `onEnable()`. Space hooks and
`space.enter`/`space.leave` event subscriptions require `world.read` and receive
only a bounded space ID. Updates coalesce elapsed simulation time at a
nominal 10 Hz, with deltas capped at 0.5 seconds and one update in flight.

Unload/disable first revoke broker access, then allow up to 500 ms for the Worker
hook to return JSON state before terminating it. Save storage changes while
running; teardown callbacks cannot perform new host operations. Returned state is
limited to 8,192 serialized characters and is passed to the replacement's
`previousState`; panel handles and event subscriptions are never restored.
Ready/update/space calls have a one-second reply deadline. An update error or
deadline stops the runtime. Enable starts a fresh runtime through module reload
and then invokes its enable hook. Starting/running/stopped transitions emit a
bounded host status event so management UI can reflect watchdog or grant stops.

Unload, disable, context disposal, permission revocation and profile ID/unlock
epoch changes revoke access, remove panels and ports, and destroy the Electron
runner or browser iframe. Idle identity or grant changes are checked roughly
every 100 ms. Electron also stops runners when their owning Grid window
navigates, closes or crashes, or when the runner navigates, crashes, becomes
unresponsive or loses process isolation or metrics. Reloading `core.ui`,
`core.storage`, `core.users`, `core.crypto`, `core.files`, `core.inventory` or
`core.entities` stops sandbox runtimes rather than retaining stale authority.
Reload the sandbox explicitly after its host dependencies are ready. Other
dependency reloads do not expose host instances to the Worker.

The host limits source to 1 MiB, requests to 20,000 serialized UTF-16
characters, requests to 60 per second, pending calls to 32 in both Worker and
host broker, host events to 60 per second and lifecycle controls to four in
flight. The Worker serializes and checks an API request before sending its
bounded copy across the process boundary; the broker checks again. Bootstrap
installs immutable `Worker` and `SharedWorker` properties with `undefined`
values before module evaluation, suppressing child-worker creation. Trusted
bootstrap emits a heartbeat every 250 ms. The host stops a Worker after a
two-second missed-heartbeat deadline; Electron main also monitors the separate
runner process. There are at most eight runners per Grid window.

Electron main samples each runner's process metrics every second. It stops a
runner if its sampled working set exceeds **512 MiB**, or if CPU use exceeds
**80% of one logical core** in three consecutive samples after a three-second
startup grace period. CPU use prefers cumulative process CPU time over elapsed
time; the percentage fallback is approximate. The runner also has a five-second
process bootstrap deadline. A stop revokes broker access and surfaces the reason
in module status. Missing metrics or a renderer process shared with another
WebContents stops the runner. The working-set measurement includes Chromium
runner overhead; it is not an allocation budget for module objects alone.

These CPU and memory thresholds are **sampled circuit breakers, not hard
quotas**. A module can consume CPU between samples or allocate enough memory
to exhaust resources before the next sample. Host broker work and shared
GPU/network services are outside the runner's accounting. Electron does not
provide a hard per-module CPU rate or heap/process memory limit here. Browser
and standalone builds retain the iframe Worker, heartbeat and API quotas but
have **no per-module process, CPU or memory quota**. Neither path is a full
security certification or a denial-of-service guarantee.

Unrestricted modules retain renderer authority and can alter other renderer code.
The sandbox does not defend against an unrestricted peer, compromised Grid host,
Electron, Chromium or OS. Backend add-ons are outside this execution boundary.
BroadcastChannel construction remains available, but the tested opaque Worker
cannot exchange messages with a host-origin channel. Unsupported browsers or
stricter ancestor policies can prevent bootstrap; that is an explicit load error,
never an automatic switch to unrestricted execution.

## Try the included examples

Install the text-only example with `mod install /modules/sandbox-hello.js`.
For the expanded API, use `mod install /modules/sandbox-workbench.js`, review its
declared capabilities and `https://example.com` destination, and choose
**Allow selected**.
The workbench opens a host-rendered form. Enter and save a private module note,
reload to check persistence, then use its buttons to create/move a cube, apply a
built-in hologram surface, inspect the active world or delete the demo cube.
World actions require the normal active-world permissions and affect authored
state; use Grid undo as needed. The HTTPS button requires the Electron transport.
The Cyberdeck **Sandbox permissions…** action lets you change individual scopes
or revoke the whole grant. For files and media, install
`/modules/sandbox-content-demo.js`, allow its form and whichever content scopes
you want, then use its buttons to choose a Grid text file or control a selected
Grid audio/video entity. A capability grant alone never chooses a content item.

## Verification and reproduction

```sh
npm run test:modules
npm run test:windows
npm run test:inventory
npm run test:widgets
npm run test:files
npm run test:storage
npm run test:console
npm run test:build-mac
npm run test:live-movement
npm run smoke:test
npm run build
node --test test/sandbox-resource-supervisor.test.mjs
node_modules/.bin/electron scripts/probe-sandbox-process-resources.cjs
node scripts/build-module-sandbox-probe.mjs
node_modules/.bin/electron scripts/probe-module-sandbox.cjs
node scripts/probe-browser-module-sandbox.mjs
node scripts/probe-grid-module-sandbox.mjs
npm run build:mac:unsigned -- --config.directories.output=output/playwright/sandbox-selective-app
```

The focused suites on this checkout passed: modules **267**, windows **134**,
inventory **270**, widgets **70**, files **142**, storage **25**, console **38**,
macOS package guards **4**, and live movement **3**. Server smoke and the Vite
build passed. The storage suite needs loopback access for its local HTTP server.

The Electron resource supervisor's Node tests passed **9/9**. An isolated native
probe passed **12/12** on macOS arm64, Electron 43.2.0 / Chromium 150. It
verified distinct real runner PIDs, the opaque CSP Worker boundary, rejection
of a tampered JSON serializer and oversized request before a host clone,
sampled CPU and memory stops, offender-process disappearance, and survival of
the benign peer and Grid host. Its latest CPU stop followed about 4.9 CPU seconds;
the sampled memory peak was about 550 MiB, illustrating that 512 MiB is a
trigger threshold rather than a hard cap.

The production-minified fixture uses isolated Electron user data and a loopback
canary. Its current run passed **85/85 checks with zero canary requests or
WebSocket upgrades** on macOS arm64, Electron 43.2.0 / Chromium 150.0.7871.129.
It covers the Worker global/DOM/storage/network boundary, opt-in persistence,
selective effective grants, owned UI/widgets, storage isolation, lifecycle and
teardown, revocation, profile changes, and an idle runaway Worker. Results are in
`output/playwright/sandbox-runtime-results.json`.

The full Grid probe exercises the actual renderer, preload and backend in a new
guest data directory. Set `GRID_SANDBOX_APP` to the executable in the separately
built unsigned app to probe its packaged code. The latest unsigned build passed **38/38**
automated checks with no canary traffic, covering the boundary, widgets, world
edits and cleanup. Results are in `output/playwright/sandbox-grid-results.json`.
The probe grants its fixture permissions programmatically; it does not test the
new file/media picker or native mouse interaction.

The packaged app's isolated local server was also exercised through a browser UI
with real pointer and keyboard actions. The disposable Guest profile showed a
four-checkbox review. Media was denied on install, then enabled in Cyberdeck;
saving stopped the Worker, and explicit reload showed the new effective scope.
A synthetic Grid Inventory text item was chosen in the broker picker, read, and
released. A synthetic one-second Grid world audio object required both exactly
one object selection and a separate item-specific confirmation; play, status,
and seek-to-start were observed. Removing the file and media scopes stopped the
Worker; after reload both controls were disabled. The two harmless fixture items
were seeded through Grid's own APIs in that disposable profile. These are
packaged-renderer **browser** UI observations. macOS native-window automation
could not target the new build unambiguously while several Grid bundles shared
the same app name, so native file/media interaction remains unverified.

Earlier native macOS workbench testing passed **18 observed checks** in a
separate disposable profile: widget actions and layout, Panels updates, module
reload/restart, authored primitive editing with undo/redo, approved HTTPS to
example.com, revocation and fresh review. Its evidence is in
`output/playwright/sandbox-native-results.json`; those checks predate the
file/media scopes.

The optional browser probe needs an existing Playwright installation via
`GRID_SANDBOX_PLAYWRIGHT_MODULE` when it is not installed locally and never
downloads browsers. `GRID_SANDBOX_CHROMIUM_EXECUTABLE` and
`GRID_SANDBOX_WEBKIT_EXECUTABLE` select existing executables;
`GRID_SANDBOX_ENGINES=chromium` checks the supported engine. Chromium
145.0.7632.6 passed **85/85** with zero observed egress; results are in
`output/playwright/sandbox-browser-results.json`. WebKit 26.5 remains
**unsupported**: its opaque Worker can access CacheStorage, so bootstrap rejects
it before any module source executes, with
`Opaque Worker CacheStorage isolation unavailable`. There is no fallback.

Native file/media UI, live video playback, standalone/file/single-file builds,
Windows/Linux packages and older Electron versions remain separately unverified.
The production network transport is Electron-only regardless of browser probe
results. The browser UI test uses the packaged app's local HTTP server; it does
not establish native macOS input behavior.

References: [MDN Worker CSP inheritance](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers#content_security_policy),
[Electron process sandbox](https://www.electronjs.org/docs/latest/tutorial/sandbox),
[Electron process metrics](https://www.electronjs.org/docs/latest/api/app#appgetappmetrics),
[Electron CPU usage](https://www.electronjs.org/docs/latest/api/structures/cpu-usage),
[Electron memory information](https://www.electronjs.org/docs/latest/api/structures/memory-info),
[Chromium dedicated Worker process model](https://chromium.googlesource.com/chromium/src/+/master/third_party/blink/renderer/core/workers/README.md).
