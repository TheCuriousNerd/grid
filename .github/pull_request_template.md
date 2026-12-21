> Short answers are fine. Write **N/A** if a question doesn’t apply.
> If something applies but you couldn’t test it, write **Not tested** and say why.
> Report vulnerabilities privately to grid@thecuriousnerd.com.

## What changes and why?

**What problem does this solve, and what changes for users?** Link any related issue.

## How can I verify it?

**What steps should I follow, and what should I see?**

**What did you test, where, and what were the results?** Include any failed or skipped checks.

## What needs a closer look?

- **Spaces and sync** — Can older clients still open, edit and save affected spaces?
- **Access and privacy** — Who can now see, change or send data?
- **Modules** — What happens after reloads or disabling and re-enabling the module?
- **Offline use** — What happens without a server or network connection?
- **Outside or generated material** — What did you add, where did it come from and what license applies?
- **Release impact** — What should users know when upgrading? Flag breaking changes and migrations. Only release PRs need to list version changes.

## Before submitting

- [ ] I checked the diff, logs and attachments for private information.
- [ ] Each new commit has the required author sign-offs and one Grid-Terms trailer from the target branch.
