// The repository's committed private-alpha token.
//
// Deliberately checked in for the pre-public phase: the repository is private
// and about to go public, and until then fresh installs need release checks
// and downloads to work without per-machine setup. It is a fine-grained token
// limited to this repository, with read access for private release checks and
// Issues write access for the temporary in-app alpha feedback surface. A token
// stored from Cyberdeck → System or a GH_TOKEN / GITHUB_TOKEN environment
// variable takes precedence for updates; GRID_FEEDBACK_GITHUB_TOKEN takes
// precedence for feedback.
//
// When the repository (and its releases) go public: REVOKE this token on
// GitHub and set this constant to null. Deleting the line alone is not
// enough — the value stays in git history forever (see AGENTS.md on
// private-repo updates).
export const DEFAULT_GITHUB_TOKEN =
    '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';
