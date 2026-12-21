# Contributing to Grid Zero

> The contribution terms and sign-off instructions apply only to branches that
> adopt these terms in a root `LICENSE.md`. Submit code only to those branches.

Start with the change you want someone else to experience. A small fix,
a clearer example or a regression test can go straight to a pull request.
For larger changes, open an issue first. This is especially useful for new
subsystems or changes to saved spaces, permissions and network protocols.

Read the [code of conduct](CODE_OF_CONDUCT.md). Report vulnerabilities
[privately](SECURITY.md). Never put exploit details or credentials in a
public issue or pull request.

[Prepare a change](#preparing-a-change) · [Write a PR](#writing-a-pull-request) ·
[Example](#example-pull-request) · [Inbound terms](#inbound-terms) ·
[Sign your commits](#certifying-a-submission)

## Preparing a change

1. **Start from the target branch.** Follow the [quick start](README.md#first-session).
   Read the [inbound terms](#inbound-terms) and [sign-off instructions](#certifying-a-submission)
   before your first commit. Create a topic branch and keep unrelated changes separate.
2. **Use disposable data.** Reproduce the issue in a fresh space with sample files.
   For desktop tests, set `GRID_USER_DATA_DIR` to a new absolute directory.
   A guest profile alone can still share storage with your usual installation.
3. **Test the behavior.** Add a regression test when practical. Run the relevant
   commands below and record the result. If you lack a device, describe what
   someone with that device can check.
4. **Review the diff.** Inspect `git diff --cached` before committing. Exclude
   `grid_data/`, private spaces, personal paths, tokens and private links.
   Check screenshots, recordings and logs too. Review [third-party notices](THIRD-PARTY-NOTICES.md)
   for imported material. Stage new paths before running the
   [file assignment checks](licensing/README.md#check-file-assignments).

### Choose checks for your change

| If you changed… | What to check |
| --- | --- |
| Documentation or examples | Follow the instructions from a clean checkout, check links and run any changed example. |
| Renderer or editor | Run `npm run build` and the relevant suite, such as `npm run test:editor`. Exercise the interaction in the affected desktop or browser mode. |
| Object editing or saved spaces | Run `npm run test:objects` or `npm run test:spaces` as appropriate. Check undo, redo and reopening a saved copy. |
| Server or networking | Run `npm run smoke:test` and the affected suite, such as `npm run test:network`. Check disconnect and reconnect with two peers when relevant. |
| Module lifecycle | Run `npm run test:modules`. Follow the [hot reload guide](docs/HOT_RELOAD.md) and check for duplicate controls, listeners or actions after reload. |

Use `npm run` to list available suites. [AGENTS.md](AGENTS.md) has the full test
matrix. Leave release versions and `docs/releases/` unchanged for routine
PRs. Describe user-visible changes and any upgrade or migration steps in
the PR so the maintainer can combine them at [release time](docs/RELEASE.md#when-to-change-a-version).
Include schema or protocol changes and required migrations with the code
that needs them.

## Writing a pull request

Use the [PR template](.github/pull_request_template.md). Give the title a
specific outcome. Link a related issue if one exists. A typo fix may need
only a sentence and a link check. For a bigger change, walk the reviewer
through the smallest example that shows the difference.

- **What changes and why?** Explain the old and new behavior. For a design
  change, explain why you chose this approach and what you left out.
- **How can I verify it?** Give exact steps and the expected result. Separate
  what you observed from what you want someone else to try. Name the OS,
  device and mode, such as Electron, browser with a server or standalone HTML.
  Label emulation and list failed or skipped checks.
- **What needs a closer look?** Answer each question briefly. Use **N/A** when
  it doesn’t apply. Use **Not tested** with a reason for a relevant check
  you couldn’t run. If saved data changes, explain migration, compatibility
  and recovery. If access
  changes, describe what a denied user sees. If you added a dependency or
  generated material, identify its origin and terms as described below.

Open a draft if you want feedback on an approach. Say what decision would
help you move forward. When you push a fix, update the test results and
point the reviewer to the change. Anyone can review a pull request.
[TheCuriousNerd makes the final merge decision](GOVERNANCE.md).

## Example pull request

This fictional example follows the [sample bug report](.github/ISSUE_TEMPLATE/bug.yml).

> **Keep a moved cube when undoing a drag**
>
> **What changes and why?** Undo used to delete a cube after a drag because
> the move shared the history entry for creating it. Record one move when
> the drag ends so Undo restores the previous position.
>
> **How can I verify it?** In an empty guest space, add a cube, drag it
> right and release. Press Ctrl+Z once. The cube should return to its start.
> Press Ctrl+Z again. Now the cube should disappear.
>
> I tested both steps on Windows 11 in Electron with a mouse.
> `npm run test:objects` and `npm run build` passed. I couldn’t test touch input.
>
> **What needs a closer look?**
>
> - **Spaces and sync** — The change affects local undo history only. The saved format is unchanged.
> - **Access and privacy** — N/A
> - **Modules** — Not tested. I only ran a fresh session.
> - **Offline use** — Both undo steps worked with the network disconnected.
> - **Outside or generated material** — N/A
> - **Versions** — App and core image, 0.0.42 to 0.0.43.

## Inbound terms

Read the [project license](licensing/TERMS.md) and [additional permissions](licensing/PERMISSIONS.md)
before contributing.

You retain copyright. By submitting original work for inclusion you license
it to all recipients under the terms for each destination in the
[file map](licensing/map.json). For runtime contributions, you expressly
grant all three [additional permissions](licensing/PERMISSIONS.md) to the
extent of your authority. The `Grid-Terms` digest identifies the exact terms
you grant.

For AI Dev, the implementation follows the runtime terms, including all
three permissions. AI Dev tests and fixtures use GPL-3.0-only.

Contributions throughout [Player Stats](public/modules/player-stats/README.md)
use [MIT](licensing/texts/MIT.txt), including its example, tests, development
configuration and documentation. Original documentation prose elsewhere
follows CC BY 4.0. Changes to the Hello Grid
external module (`public/modules/hello-grid.js`), the three sandbox templates
and the two AI Dev starters (`public/modules/ai-dev/workspace/module.js` and
`public/modules/ai-dev/workspace/references/hello-grid.js`) follow MIT.
Check each part of a mixed submission separately.

- Permission 1 includes independent replacements, compatible clients and
  development kits, and separately licensed modules in combined products.
  Covered modifications, interfaces and build inputs remain subject to the
  applicable source obligations. A distributor relying on 1 to convey a
  module separately must include a text credit when the module depends
  entirely on the Covered Runtime, even if the recipient already has Grid.
- To distribute a standalone application using these combination rights,
  you need both permissions 1 and 2. The application credit applies when
  you rely on permission 2.
  There is no added modding, relinking or portability obligation.
- Permission 3 addresses unavoidable store conflicts for the actor delivering
  the store copy. It preserves GPL source delivery and limits credential
  relief to the specified mandatory restrictions. Public hosting is
  encouraged wherever the GPL allows a choice.

The full permission text controls. This is no general assignment or
permission to relicense on unrelated terms. A path, prior submission or
sign-off does not grant missing rights to earlier or third-party material.
For mixed work, identify the terms for each part, including reusable
teaching snippets. Flag unclassified files before submission. Obtain
separate authorization for historical work where necessary.

Identify imported or generated material, its origin, licence, modifications
and any employer approvals in your pull request. Preserve third-party notices.
Discuss unresolved rights before submitting. Never certify for someone else.

## Certifying a submission

Read the [DCO 1.1](licensing/texts/DCO-1.1.txt) first. Your name, email and
certification become public with the commit. Configure a suitable Git identity
before committing. Use the terms from the branch you are submitting to.
The PR checklist cannot replace the trailers in the commit itself.

On a clean checkout of the target branch, run `node scripts/licensing.mjs digest`
and save the result. This value identifies the contribution terms. If your
branch has the same [digest inputs](licensing/README.md#check-file-assignments),
you can compute it directly as part of each commit you author.

```sh
git commit -s --trailer "Grid-Terms: $(node scripts/licensing.mjs digest)" -m "Describe the change"
```

If your change edits the digest inputs, including this guide, substitute the
saved target digest for `$(node scripts/licensing.mjs digest)` in the command.
If the target branch changes its terms, read them again before certifying.
Use `git log -1 --format=%B` to check for your matching `Signed-off-by` and
exactly one `Grid-Terms` line. Never add another person’s sign-off for them.

The sign-off certifies origin. The digest records which inbound terms you
accepted. Contributors must agree separately to expanded grants. Changes to
the terms themselves require explicit maintainer review under the terms
in force when the change is proposed.
For co-authored work, collect each author's certification and agreement or
split into individually authored commits. Preserve signed commits when merging.
Maintainers must review provenance and any merge-only edits manually.
