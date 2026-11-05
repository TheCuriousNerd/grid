# Player Stats 0.3.0 validation — 2026-10-17

Rendered 0.3.0 source before packaging metadata: `index.js` SHA-256 `7c9940902f3a93856bae1b6436a2f932fe1d5b892cca1191922510103d605e04`.

- Focused module tests cover owner-filtered replies, mutual party membership,
  challenge replay/expiry, visitor write rejection, admin policy writes,
  self-only shared panel targets, automatic display off/on, no repeated reopening,
  manual display, cached party-peer removal, and existing stat/editor features.
- Real server/WebSocket/P-256/PermissionManager transport test uses three generated
  identities. Verified self-only raw responses, mutual party sharing, leave
  revocation, rejected visitor policy/stat edits, accepted admin policy/stat edits,
  owner persistence, and permission revocation. Active scopes and party API values
  are fixture-controlled; this is not a three-client rendered party walkthrough.
- `npm run build` passed. Existing bundle-size warnings remain.
- Native `/Applications/Grid Zero.app`: installed source via ModuleManager;
  owner window exposes Visitor panels; automatic display remains off; published
  current design successfully (Saved). Runtime snapshot confirmed API v2,
  Health/Energy/Cool preserved, title `{player}`, all three selected stats, and
  shared player target `self`. Current scene was not modified.
- Screenshot: `/tmp/player-stats-visitor-policy.png`.

## Rendered two-user test completed

Two actual Chrome Grid clients used separate server/data roots and generated
identities (`Stats QA Host`, `Stats QA Visitor`), connected by Grid's direct
local mesh. Source fingerprint matched the SHA above. No production lobby or
stats were modified. These were browser clients on one machine, not a
cross-machine/native-to-native test.

- Host created isolated layer 3 and granted visitor level 1 (Viewer).
- Host enabled automatic display and published an orange Health HUD, title
  `{player}`. Required Module used `forceEnable:true`, `kickOnDecline:false`.
- Initial test authoring omitted the shared artifact and correctly reported
  "No shared source". Prepared it using the same `prepareSpaceModuleSources`
  helper as Grid's installed-module picker, then retried the normal join.
- Visitor received real peer-shared source review, fingerprint, scan, purpose,
  and temporary-activation notice. Accepted Load module through the UI.
- Visitor HUD opened automatically with their name and own health. Stats window
  rendered no definition, mutation, customization, or visitor-policy controls.
  Before joining a party it displayed only the visitor.
- Live visitor `api.configure` and `api.set` both rejected with
  "Owner/admin required"; health remained 40 after attempted set to 1.
  `api.openPanels` opened the read-only main window, not the settings editor.
- Host's health was 70, visitor's 40. Host created a real Grid party and invited
  the visitor. Visitor accepted via Party window. The visitor's stats window
  then rendered both exact values. No party state was stubbed or injected.
- Visitor left via Party window confirmation. Host row disappeared; only own
  health 40 remained. An incidental browser microphone request was denied.
- Visitor hid HUD; it stayed hidden through polling. Returning Home released
  space usage, unloaded the temporary provider, and removed HUD. Re-entering
  restored usage `{count:1,keepEnabled:false}`, automatic visible HUD, read-only
  access, and self-only roster without re-prompting for the unchanged source.
- Screenshots: `/tmp/player-stats-visitor-readonly.png`,
  `/tmp/player-stats-party-sharing.png`.
- Removed temporary diagnostic properties, ended test party, returned visitor
  Home, closed task-created tabs, and stopped isolated servers. Ignored test
  data remains under `grid_data/player-stats-qa-owner` and
  `grid_data/player-stats-qa-visitor` for reproducibility.

Required-module consent code is unchanged. Cross-machine and native-to-native
multiplayer testing remains unverified.


## Draft PR packaging checks

- Added to Module Hub's bundled catalog and repository registry with a client-only
  `addon.json`; semantic activity icon is consistent across discovery surfaces.
- `npm run test:player-stats`: 26 passed.
- `npm run test:modules`: 125 passed (including package/catalog consistency).
- `npm run test:widgets`: 70 passed.
- `npm run test:windows`: 132 passed.
- `npm run test:addons`: 10 passed.
- `npm run build`: passed; existing chunk-size warnings remain.
- No package, core-image activation, release, or merge is part of this PR.
