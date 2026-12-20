# Smoke Tests

Run the automated smoke suite:

```bash
npm run smoke:test
```

Current checks:
- Server boot and websocket connectivity
- Peer discovery (`welcome` + `peer-joined`)
- Chat broadcast routing
- Direct-message routing (permission update payload)
- Voice signaling routing (`voice-offer`)

Notes:
- The smoke script sets `GRID_DISABLE_P2P=true` to keep the run deterministic.
- This is a fast confidence check, not a full end-to-end UI test.

## Focused Node suites

The repository also has targeted test scripts. These are separate from the
network smoke suite; there is intentionally no single catch-all `npm test`
command.

| Script | Main surface |
|---|---|
| `npm run test:console` | Console manager and command lifecycle |
| `npm run test:minimap` | Minimap and space-map behavior |
| `npm run test:widgets` | Widget manager, buttons, panels and layout |
| `npm run test:feedback` | GitHub Issues launcher and feedback service tests |
| `npm run test:player-stats` | Player Stats, shared panels and real transport |
| `npm run test:standalone` | Browser storage and server detection |
| `npm run test:windows` | Managed desktop/placed windows |
| `npm run test:objects` | Objects menu and world-object workflows |
| `npm run test:files` | File manager and transfer behavior |
| `npm run test:storage` | Large files, Electron file references, blob GC |
| `npm run test:spaces` | Named world saves, space persistence, and layer access policies |
| `npm run test:components` | Component runtime, logic, visual/VFX, models |
| `npm run test:input` | Bindings and input controller |
| `npm run test:webxr` | WebXR input-source mapping and continuous transform gestures |
| `npm run test:profiles` | Profile vaults, migration, signed chat |
| `npm run test:prefabs` | Reusable Prefabs and legacy Object Template compatibility |

`npm run test:templates` remains a compatibility alias for existing automation.

Use `npm run` for the full list, including `test:camera`, `test:navigation`,
`test:users` and `test:network`. For tests outside these scripts, check
`test/*.test.mjs` and each add-on’s `test/` directory. Run
`node --test test/licensing.test.mjs` and `node scripts/licensing.mjs check`
for changes to the license inventory.

Renderer changes still need live UI verification. A passing Node suite does not
exercise Vite/Electron rendering, drag/drop, WebGL, WebXR device behavior, or
multi-profile interaction.
