# macOS builds

For routine local macOS packaging, use `npm run build:mac:unsigned`. It creates
an unpacked `.app` under the architecture-specific `dist-electron/mac*`
directory without requiring signing or notarization credentials. It is a local
development artifact, not a distributable release or updater asset, and macOS
may warn about or block it when it has been downloaded or moved between
machines.

Use `npm run build:mac:local` only when testing signing, entitlements, or other
behavior that needs a suitable local signing identity. It verifies the bundle's
signature but deliberately skips notarization.

`build:mac` refuses to silently emit an unnotarized release. Supply one complete
electron-builder notarization credential set in the environment: App Store
Connect API key variables, Apple ID/app-specific password/team variables, or an
`APPLE_KEYCHAIN_PROFILE` previously created with `xcrun notarytool
store-credentials`. The build then verifies the bundle signature, Gatekeeper
acceptance, and stapled ticket before it succeeds.
