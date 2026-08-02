# Alpha Feedback

`core.feedback` is an intentionally isolated, non-essential core module for the
early tester period. It owns:

- the configurable circular bug launcher;
- the handoff to the hosted feedback site's access link through `core.browser`.

The launcher no longer creates its own feedback window. It resolves the browser
module live on every click and opens the hosted form in a normal Grid browser
panel. The access link carries the alpha code so launches from Grid skip the
manual gate and go directly to the report form.

The hosted form posts to its own same-origin `/api/feedback` service. That
service owns access control, validation, rate limiting, and repository
credentials; the browser never receives those credentials. It does not call
back into the user's local Grid server, whose `/api/feedback` routes remain
available only for compatibility with direct API callers. The feedback module
does not read profile identity, spaces, messages, files, or other user data.

The launcher uses the shared corner-slot widget system. It begins in
`bottom-right:vertical:2`, after chat and push-to-talk, can be dragged or
movement-locked, and can be hidden and restored under Cyberdeck → Settings →
Widgets. Disabling or removing `core.feedback` removes its live widget and Help
registration without changing `core.ui` or an already-open browser panel.

## Legacy local submission service

The settings and routes below describe the compatibility service hosted by the
local Grid server. They do not change the launcher's hosted destination.

During the private alpha, Grid's built-in fine-grained repository token is the
final direct-GitHub fallback. It has Issues write access so fresh installs can
submit without setup. This is temporary: a token packaged with a client can be
extracted by the client owner, even though Grid never exposes it through the
renderer API. Revoke it and remove the fallback when the repository opens or
the alpha feedback surface is retired.

### Hosted relay (recommended for alpha builds)

Set:

```text
GRID_FEEDBACK_RELAY_URL=https://feedback.example.com/grid
GRID_FEEDBACK_RELAY_TOKEN=optional-server-side-bearer-value
```

The local Grid server sends:

```json
{
  "type": "bug",
  "title": "[Bug] Short summary",
  "body": "GitHub-flavored issue body"
}
```

The relay should rate-limit and validate requests, hold the GitHub credential,
create the issue in the fixed repository, and return:

```json
{
  "number": 123,
  "url": "https://github.com/OWNER/REPO/issues/123"
}
```

The relay URL must use HTTPS. Plain HTTP is accepted only for loopback
development.

### Direct server-side GitHub mode

For a trusted development host, set:

```text
GRID_FEEDBACK_GITHUB_TOKEN=github_pat_...
GRID_FEEDBACK_REPOSITORY=TheCuriousNerd/grid
```

The token must be a dedicated fine-grained token with **Issues: write** access
to only the feedback repository. An explicit token overrides the built-in alpha
token.

Precedence is hosted relay, explicit `GRID_FEEDBACK_GITHUB_TOKEN`, then the
built-in alpha token.

## API

- `GET /api/feedback/status` reports availability, mode, repository URL, and
  accepted field limits. It never returns credentials.
- `POST /api/feedback` validates bounded text fields, adds the bundled Grid
  version, rate-limits local submissions, and submits through the configured
  mode.

Both routes use Grid's renderer Origin/Host/address guard. Feedback JSON is
parsed under a 128 KiB request cap; the form's individual fields are bounded
more tightly.
