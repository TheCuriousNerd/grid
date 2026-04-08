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
