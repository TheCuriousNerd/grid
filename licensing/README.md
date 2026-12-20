# Grid Zero licensing guide

The [Grid Zero license](TERMS.md) describes the terms for the runtime, tools,
examples and artwork. The [file map](map.json) identifies the group for each path. Read the
[root license](../LICENSE.md) of the distribution you received to determine which terms
apply. Reference copies of license texts alone grant no rights.

## Find the terms for your work

| Material | Terms |
| --- | --- |
| Runtime, core modules, embedded server, AI Dev implementation and runtime build files | [GPL-3.0-only](texts/GPL-3.0-only.txt) with the [additional permissions](PERMISSIONS.md) granted for that material |
| Tests, fixtures and tools in the support group | GPL-3.0-only without the runtime permissions |
| Entire [Player Stats folder](../public/modules/player-stats/README.md), including its example, tests, development config and docs | [MIT](texts/MIT.txt) |
| Six starter files and original teaching snippets identified for reuse | [MIT](texts/MIT.txt) |
| Original documentation outside Player Stats and original portions of the [screenshots](../design-qa.md) | [CC BY 4.0](texts/CC-BY-4.0.txt). Credit the creators, link to the source and license where practicable, and identify changes. |
| Original `logo.png` artwork | GPL-3.0-only without the runtime permissions. The [brand policy](BRANDING.md) covers the name and official identity. |
| Dependencies, copied code and embedded assets | Keep the applicable upstream terms and [notices](../THIRD-PARTY-NOTICES.md), including the [Tabler icon notice](../public/icons/grid/LICENSE.txt). |

Quoted implementation code keeps its source terms. A code block alone
does not identify a reusable teaching snippet. For a file with material
from several sources, check the rights in each part.

## Start a module

You can adapt these six examples for your own modules, including commercial
ones. Include the MIT notice with copies or substantial portions.

| Example | Files |
| --- | --- |
| External module | [Hello Grid](../public/modules/hello-grid.js) |
| Sandbox | [Hello](../public/modules/sandbox-hello.js), [content demo](../public/modules/sandbox-content-demo.js) and [workbench](../public/modules/sandbox-workbench.js) |
| AI Dev workspace | [Module starter](../public/modules/ai-dev/workspace/module.js) and [Hello Grid reference](../public/modules/ai-dev/workspace/references/hello-grid.js) |

AI Dev’s client, server, MCP companion and workspace manager follow the
runtime terms. The two starter files are the only MIT exceptions in its
workspace. AI Dev tests and fixtures remain in the support group.

You can also adapt [Player Stats](../public/modules/player-stats/index.js)
or its [Stat Training example](../public/modules/player-stats/example.js).
Include the [MIT notice](texts/MIT.txt) with copies or substantial portions.
Tests in this folder use MIT even when they import Grid services. Those
services keep their own terms.

## Use Grid as an engine

[Permission 1](PERMISSIONS.md#1-independent-modules-and-replacements) covers
independently written modules, including replacements for core modules.
An independent implementation can use undocumented interfaces. Changes
to Grid’s own implementation stay covered. See the [integration examples](INTERFACES.md).

[Permission 2](PERMISSIONS.md#2-standalone-applications) works with permission 1
for standalone applications. You can ship a commercial offline application
with a fixed runtime. There is no general requirement to support modding,
runtime replacement, networking or a connection to Grid Zero.

[Permission 3](PERMISSIONS.md#3-distribution-through-application-stores) covers
specific mandatory store restrictions. It preserves both credits where
applicable and keeps the ordinary GPL source delivery obligations.

Check each rights holder’s grant. A GPL-only contribution can affect which
permissions are available for a combination. Independent clients, services
and separately obtained software have their own terms.

## When to credit Grid Zero

A module can be independently written and still need Grid for everything
it does. A distributor relying on [permission 1](PERMISSIONS.md#credit-for-separately-distributed-modules)
to supply such a module separately must give recipients a readable text
credit, even when they already own Grid. For example, a brush tool can
say “This module requires the Grid Zero runtime.” Put the credit in Credits,
About, Legal Notices or an equivalent location. A module without a user
interface can use a README or legal notices delivered with the module.

An integrated Standalone Application using the combination rights needs
both 1 and [2](PERMISSIONS.md#2-standalone-applications). Give the application
credit under 2. Bundling a module solely inside that product needs no
second credit under 1. If you also distribute the module separately, check
that distribution in its own right. Permission 3 waives neither credit.

A badge is optional. Ordinary licensing and source obligations still apply.
Each credit is conditional on relying on the corresponding permission.

See the [distribution examples](DISTRIBUTION.md) for modules, mixed builds and stores.

## Source delivery through stores

Permission 3 adds no source-hosting condition. Use an applicable method
under [GPLv3 section 6](texts/GPL-3.0-only.txt). The following examples
illustrate why access depends on the distribution method.

- **Paid download under §6(d).** Offer equivalent access to matching source
  through the same place and in the same way at no further charge. If the
  binary is on a network server, another server may provide equivalent
  copying facilities with clear directions next to the binary. The distributor
  remains responsible for source availability. Check that the store actually
  supports the chosen method. A receipt or an email address alone is no
  substitute for equivalent access.
- **Family sharing.** Under §6(d), check that a family member who receives
  the build through a shared purchase has equivalent source access too.
  A portal open only to the payer can leave that recipient without access.
  Test any other eligible recipients and re-downloads of older versions.
- **Restricted distribution.** Where the GPL allows it, a developer may
  provide source alongside a restricted download for the same recipients.
  A customer portal cannot exclude anyone entitled to access under the
  chosen method or prohibit recipients from sharing the covered source.
- **Other methods.** A qualifying physical-product written offer under
  §6(b) extends to anyone possessing the object code. Peer-to-peer delivery
  under §6(e) requires directing peers to free public access to both object
  code and source under §6(d).

We recommend a public archive for each build, with a stable link, build ID,
applicable notices and build materials. A public archive alone does not
satisfy every delivery method. Check any continuing obligations after
delisting. If the channel prevents compliant source delivery, permission 3
does not resolve that conflict.

## Earlier versions in Git

The grant below begins when Alexander Strupinski or someone acting with his
authorization first distributes Grid Zero publicly under these terms.

Alexander Strupinski (TheCuriousNerd) licenses his original material in
the [listed Grid source snapshots and their ancestors](../docs/HISTORICAL_SOURCES.md)
under the [Grid Zero terms](TERMS.md) and [file map](map.json) accompanying
that first public distribution, as supplemented below. Use the path in the
snapshot you received, including for files later removed. For his runtime contributions
he grants [permissions 1–3](PERMISSIONS.md). The grant is prospective.
It leaves earlier grants and the status of earlier distributions unchanged.

Other contributors retain their rights. Their own grants control their
contributions. This notice does not relicense third-party material, grant
trademark rights or cover earlier installers, release assets, review
discussions or other material outside the identified source trees.

### Earlier files and artwork

| Material | Treatment of the author's original work |
| --- | --- |
| Code IDE client, server and manifest under `public/modules/code-ide/` and the former `public/modules/web-browser.js` | Runtime terms. Third-party editors, server software and services retain their own terms. |
| Code IDE test, `playwright.config.js` and tests under `tests/e2e/` | Support terms, GPL-3.0-only without the runtime permissions. |
| Code IDE README | [CC BY 4.0](texts/CC-BY-4.0.txt) for original prose and [MIT](texts/MIT.txt) for original teaching snippets. Quoted code keeps its source terms. |
| Encoded `pr319_hardening` script parts and the associated Python cache under `scripts/` | Runtime terms for the original script material in these forms. Applicable source obligations still apply. |
| Retired artwork in `logo.png` and `public/logo.png` | GPL-3.0-only without additional permissions applies only to rights the author holds and can license. See the [brand policy](BRANDING.md). |
| Historical interface captures in `output/visual-qa/` and `tmp/network-panel-current.png` | CC BY 4.0 for original portions only. Preserve embedded material's own notices, including the [Tabler MIT terms](../public/icons/grid/LICENSE.txt). |
| `grid_data/` test records and `pr239-workflow.log` | No general software license is granted for these records, identifiers or third-party tool output. |

The [complete Player Stats folder](../public/modules/player-stats/README.md)
and the [six starters](#start-a-module) retain their MIT treatment.
The AI Dev implementation remains in the runtime group. Material outside
the map and these specific entries requires its own authorization.

### Notices for older copies

When redistributing older files, include the applicable license texts and
credits. A download of a single commit may omit accompanying material.
The [decoder guide](../public/decoders/README.txt) identifies the Basis
Universal and Draco builds. Keep the [Apache 2.0 license](../public/decoders/LICENSE.txt),
[Basis attribution](../public/decoders/basis/NOTICE.txt),
[Draco authors](../public/decoders/draco/AUTHORS.txt),
[Zstandard BSD license](../public/decoders/basis/Zstandard-LICENSE.txt)
and [Zstandard and xxHash credits](../public/decoders/basis/Zstandard-and-xxHash-credits.txt)
with those components. Keep the [Tabler license](../public/icons/grid/LICENSE.txt)
with the earlier Tabler icons and generated icon data.
Check the [distribution guide](DISTRIBUTION.md) for source delivery.

## Check file assignments

For contributions, follow the [submission instructions](../CONTRIBUTING.md).
Run these checks from the repository root using a supported version of Node.js.

```sh
node scripts/licensing.mjs list
node scripts/licensing.mjs check
node --test test/licensing.test.mjs
```

Stage new files first. Check the group for each new path and the original
notices on imported work. For intentional changes, compare
`node scripts/licensing.mjs snapshot` with [the recorded checksums](checksums.json)
before updating them. The inventory checksum covers path assignments.
The terms checksum covers the root license, runtime terms, map, additional permissions,
brand policy, contribution guide and four reference texts with LF line endings.

For a branch accepting contributions, use a clean checkout of the trusted
base with both commits fetched. Run `node scripts/licensing.mjs dco BASE_SHA HEAD_SHA`
with the full commit IDs. Check coauthor agreement, authority and merge-only
edits separately.

## Text sources

Reference copies from SPDX [GPL-3.0-only](https://spdx.org/licenses/GPL-3.0-only.html),
[MIT text with project attribution added](https://spdx.org/licenses/MIT.html) and
[CC-BY-4.0](https://spdx.org/licenses/CC-BY-4.0.html) via
[license-list-data](https://github.com/spdx/license-list-data/tree/main/text).
The [DCO](https://developercertificate.org/) is reproduced verbatim.
See [GPLv3 §7](https://opensource.org/license/gpl-3.0) and
[CC BY 4.0 legal code](https://creativecommons.org/licenses/by/4.0/legalcode.en).
