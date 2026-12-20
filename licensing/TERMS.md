# Grid Zero license

> These terms apply only to distributions that adopt them in a root `LICENSE.md`.
> Reproducing this text alone grants no rights.

Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

Each contributor retains their rights. Each rights holder licenses their
original contributions to recipients under the terms below to the extent
of their authority. Read the [file map](map.json) alongside the notices
in each file. Where material has a separate license, its own terms govern
that material, including when embedded in another file.
No license is implied for unclassified material.

## Software

- **Runtime.** You may redistribute and modify the covered Grid Zero runtime
  under the [GNU General Public License, version 3 only](texts/GPL-3.0-only.txt).
  The rights holders also grant [additional permissions 1–3](PERMISSIONS.md)
  under section 7 only for material to which each permission applies.
  A covered modification remains GPL-covered even if its author grants
  no additional permissions. Check the applicable grants for each part.
  Permission 1 covers independent software. A distributor relying on it
  to supply a module separately must include a text credit if the module
  depends entirely on the Covered Runtime. Conveying a standalone product
  using the combination rights requires both 1 and 2, including the text
  credit. Removing 2 cannot expand 1. Permission 3 addresses specified
  mandatory store conflicts independently of those combination rights.
  Runtime includes the embedded personal server, core modules, the
  AI Dev implementation and the build materials assigned to this group.
  AI Dev remains optional.
- **Support.** Tests, fixtures and tooling in the support group, including
  AI Dev tests, use GPL version 3 only without the runtime permissions.
- **Player Stats.** The entire `public/modules/player-stats/` folder uses the
  [MIT license](texts/MIT.txt), including the module, manifest, Stat Training
  example, tests, development configuration and documentation. Include the
  copyright and permission notice with copies or substantial portions.
  Grid code imported from outside this folder keeps its own terms.
- **Templates.** The Hello Grid external module (`public/modules/hello-grid.js`),
  the three sandbox templates and two AI Dev starters use the
  [MIT license](texts/MIT.txt). The two starters are
  `public/modules/ai-dev/workspace/module.js` and
  `public/modules/ai-dev/workspace/references/hello-grid.js`.
  Retain the copyright and permission notice in copies or substantial portions.
  This designation covers only the named templates, even when bundled with AI Dev.

The GPL-covered software is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY, including the implied warranties of MERCHANTABILITY
or FITNESS FOR A PARTICULAR PURPOSE. See the GNU GPL for details.

## Documentation and artwork

Original prose outside Player Stats and the original portions of the
identified screenshots use
[Creative Commons Attribution 4.0 International](texts/CC-BY-4.0.txt).
Credit the identified creators, retain the required notices, link to the
source and license where reasonably practicable, and indicate changes.
Original teaching snippets written for reuse in this documentation use
the MIT license. Quoted implementation code and third-party examples keep
their source terms. A code fence alone does not identify a teaching snippet.

The original artwork in logo.png uses GPL version 3 only, without the
runtime permissions. No trademark rights are granted by these copyright
licenses. See the separate [brand policy](BRANDING.md) for use of the name,
logo and optional badge. The policy adds no conditions to the GPL.

## Distribution and other material

When conveying covered software, retain applicable notices, supply the
required license texts and identify modifications. When conveying object
code, comply with GPL section 6 for the exact build, including applicable
Installation Information subject to the narrow credential relief in
permission 3. That permission leaves GPL source delivery requirements intact.
Preserve and identify any additional permissions on which you rely.
See [third-party notices](../THIRD-PARTY-NOTICES.md) for separately licensed
components.

Keep policy records and legal texts identifiable by their exact wording.
Their inclusion does not extend a software or documentation license to
legal instruments supplied under their own terms.
Independent implementations, external services and separately obtained
modules have their own licensing arrangements. This notice covers only
the material identified in this distribution.
