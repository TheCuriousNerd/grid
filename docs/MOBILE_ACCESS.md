# Private phone or tablet access

For touch gestures and window controls, see the [mobile controls guide](./MOBILE_CONTROLS.md).

On the Grid host, open **Cyberdeck → System → This Grid server** with a full
profile. Claim the server if it is unowned, or use a profile with server
administrator access. Turn on **Mobile access**, then open the HTTP address
on your phone or tablet (normally
`http://<lan-or-tailscale-ip>:312`), and use the warning screen to:

1. Download and explicitly trust this Grid installation's local certificate
   authority on the phone.
2. Open the secure address it shows (normally
   `https://<lan-or-tailscale-ip>:313`).

Grid keeps localhost HTTP for Electron and adds the companion HTTPS listener for
phones. The local CA is generated once inside Grid's data directory; its private
key never leaves the host, while server certificates are reissued for the
machine's current private LAN and Tailscale IP addresses. The warning page shows
the CA's SHA-256 fingerprint. Install only the certificate downloaded from your
own Grid, and restart Grid after a network-address change so a new leaf
certificate includes it.

The switch is one machine-wide setting shared by every profile, applies while
Grid runs, and can only be changed on the machine itself. Plain
`http://<lan-ip>` intentionally stops at the warning because profiles need a
secure context; the trusted HTTPS address carries the renderer, storage API, and
secure WebSocket together.

Set `GRID_HTTPS_PORT` to choose the companion port. `GRID_HTTPS_HOSTS` may list
additional exact DNS names/IPs for the generated certificate:

```bash
GRID_PORT=312 GRID_HTTPS_PORT=8443 \
GRID_HTTPS_HOSTS="my-mac.tailnet.ts.net" \
npm run serve:remote
```

Tailscale Serve remains the no-certificate-install alternative. Turn Mobile
access on, run `tailscale serve 312`, and open
`https://<machine>.<tailnet>.ts.net` on the phone.

`GRID_TRUSTED_ORIGINS` remains the explicit-allowlist alternative for origins
the switch does not cover:

```bash
# Use the exact private HTTPS origin that the remote device will open.
GRID_TRUSTED_ORIGINS="https://my-mac.tailnet.ts.net" \
GRID_PORT=312 \
npm run serve:remote

# In another terminal, keep the private proxy in the foreground.
tailscale serve 312
```

Open the `https://…tailnet.ts.net` URL on the phone or tablet. `serve:remote`
builds the renderer and serves it together with the storage API and WebSocket;
the lower-level `npm run server` command does not serve the renderer. If port
312 is occupied, stop the conflicting process or choose a different
`GRID_PORT` and give the same port to the proxy.

Keep the Serve terminal open while using Grid and press Ctrl+C when Grid stops.
Avoid `--bg` for this temporary path: background Serve configurations persist
until explicitly disabled and could later expose an unrelated process that
reuses the port. See the current
[Tailscale Serve guide](https://tailscale.com/docs/reference/tailscale-cli/serve).

The `serve:remote` command uses this checkout's `grid_data/` by default. Set
`GRID_DATA_DIR` to an explicit directory to use another data set, and do not
point two running Grid processes at the same directory.

Keep this endpoint private. The proxy must connect to Grid over loopback,
preserve `Host`, support WebSocket upgrades, and expose HTTPS. Restrict access
with the proxy or tailnet ACL; do not use Tailscale Funnel or other public
ingress. `GRID_TRUSTED_ORIGINS` is not a login, and a Grid profile password
encrypts the identity vault only—not worlds, messages, preferences, cached
metadata, or file bytes.
