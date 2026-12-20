# Reporting a security concern

Email [grid@thecuriousnerd.com](mailto:grid@thecuriousnerd.com) with the subject
**Grid Zero security report**. If GitHub offers **Report a vulnerability** in
this repository’s Security tab, you can also use that private channel.

Keep the details out of public issues, pull requests, screenshots and chat.
The bug button opens GitHub Issues. For sensitive material, send a short
summary first and arrange a suitable transfer method with the maintainer.

Include the affected version or commit, platform, desktop or browser mode,
expected behaviour, observed impact and a minimal reproduction using synthetic
data. Mention any required modules and whether a remote connection was involved.
Use only systems and accounts you own or have permission to test. Never send
a vault, password, token, private key, real world archive or `grid_data/`.

The project is in alpha. The maintainer will assess reports against current
development builds and coordinate fixes and disclosure with the reporter.
There is no guaranteed response time, backport schedule or bounty program.
If a credential has been exposed, revoke it at the issuing service promptly.

## Before sharing a space

- Keep backups. A profile password protects the identity vault. Review
  [what stays on disk](PRIVACY.md) before sharing a machine.
- Review external code before installation. The [module sandbox](docs/MODULE_SANDBOX.md)
  is opt-in. Treat server add-ons as trusted software on the host.
- Keep development servers on trusted networks. Review [mobile access](docs/MOBILE_ACCESS.md)
  and [public peer connections](docs/PUBLIC_PEERS.md) before exposing services.
- Unsigned core images are for local development. Check the [core image guide](docs/CORE_IMAGES.md)
  before enabling Developer Mode.
