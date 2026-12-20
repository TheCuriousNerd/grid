# macOS builds

For routine local macOS packaging, use `npm run build:mac:unsigned`. It creates
a universal Intel and Apple Silicon `.app` under the `dist-electron/mac-universal`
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

All three Mac builds target Apple Silicon and Intel together. The signed build
checks both the launcher and Electron Framework with `lipo -archs`. Keep the
universal DMG, universal Mac ZIP, their blockmaps and `latest-mac.yml` together.
Rosetta can exercise the Intel slice on Apple Silicon. Record native Intel
startup, graphics and updates separately when a tester has hardware.
