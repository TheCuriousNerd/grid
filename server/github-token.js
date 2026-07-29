// The repository's committed read-only update token.
//
// Deliberately checked in for the pre-public phase: the repository is private
// and about to go public, and until then fresh installs need release checks
// and downloads to work without per-machine setup. It is a fine-grained token
// limited to read-only repository access — it can see code and releases and
// nothing else. A token stored from Cyberdeck → System or a GH_TOKEN /
// GITHUB_TOKEN environment variable always takes precedence over this
// default.
//
// When the repository (and its releases) go public: REVOKE this token on
// GitHub and set this constant to null. Deleting the line alone is not
// enough — the value stays in git history forever (see AGENTS.md on
// private-repo updates).
export const DEFAULT_GITHUB_TOKEN =
    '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';
