# CLAUDE.md - Grid Development Guide

The canonical repository guide is [`AGENTS.md`](./AGENTS.md). Read it completely
before changing Grid.

This compatibility file exists for tools that automatically discover
`CLAUDE.md`. It intentionally does not duplicate commands, architecture, control
bindings, module lists, or verification rules; those details changed often and
the old duplicate guide had drifted from the implementation.

Use the documentation status map in [`docs/README.md`](./docs/README.md) before relying on
a long-form document. In particular:

- [`docs/HOT_RELOAD.md`](./docs/HOT_RELOAD.md),
  [`docs/OBJECT_COMPONENTS.md`](./docs/OBJECT_COMPONENTS.md), and
  [`docs/PROFILES.md`](./docs/PROFILES.md) describe current runtime behavior.
- [`docs/MODULE_SYSTEM.md`](./docs/MODULE_SYSTEM.md),
  [`docs/PERMISSIONS.md`](./docs/PERMISSIONS.md), and
  [`docs/EXTENSION_API.md`](./docs/EXTENSION_API.md) explicitly separate current
  behavior from historical/planned API design.

When source and prose disagree, inspect the current implementation and recent
history, then update the relevant canonical document rather than adding another
parallel summary here.
