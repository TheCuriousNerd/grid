# Playwright Development and Multi-Client Testing

This repo is set up for browser-based Playwright testing against the Grid MVP networking path.

## Install

```bash
npm install
npm run playwright:install
```

## Local same-machine workflow

Start the browser/server stack:

```bash
npm run dev:full
```

Run the Playwright suite:

```bash
npm run test:e2e
```

Useful variants:

```bash
npm run test:e2e:headed
npx playwright test tests/e2e/network.spec.js
```

What the current suite verifies:

- two isolated browser clients can connect to the same Grid server on one machine
- those clients discover each other over the websocket network layer
- `serverHost`, `serverPort`, and `serverProtocol` query params can override the default endpoint

## Manual multi-client testing on one machine

Open two separate browser profiles or Playwright contexts against:

```text
http://localhost:5173/
```

Each isolated profile gets its own localStorage and therefore its own Grid identity.

For debugging from DevTools or Playwright, the app exposes the engine as:

```js
window.__grid
```

Examples:

```js
window.__grid.modules.get('core.network').api.getConnectionStatus()
window.__grid.modules.get('core.network').api.getPeers()
window.__grid.modules.get('core.users').api.getCurrentUser()
```

## Two-machine workflow

### Option A: both machines run the client locally

1. On the host machine, start the Grid backend/server.
2. On each machine, run the UI locally.
3. Point each client at the shared host with query params.

Example:

```text
http://localhost:5173/?serverHost=192.168.185.146&serverPort=312&serverProtocol=ws
```

Replace the IP with the machine that is running `npm run server` or `npm run dev:full`.

### Option B: serve the dev UI over LAN from one machine

```bash
npm run dev:full:lan
```

This binds Vite to `0.0.0.0`, so another machine on the same network can open the dev UI directly.

Example from a second machine:

```text
http://192.168.185.146:5173/?serverHost=192.168.185.146&serverPort=312&serverProtocol=ws
```

## Notes for nova-praxis

If nova-praxis is the second machine, the simplest first pass is:

1. pull the same repo there
2. run `npm install`
3. run `npm run playwright:install`
4. connect nova-praxis's browser client to the primary machine with `serverHost` query params

If you want Playwright to run on nova-praxis too, repeat the local same-machine workflow there.
