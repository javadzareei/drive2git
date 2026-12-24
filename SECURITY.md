# Security Policy

## Threat model and boundaries

drive2git runs entirely inside your own Google account (Google Apps Script) and communicates directly with `https://api.github.com`. There is no intermediary server, proxy, or browser extension.

### Least-privilege design

- **Google Drive access is read-only**: `src/appsscript.json` requests `https://www.googleapis.com/auth/drive.readonly`. This scope covers every file the trigger account can read. The folder is a scan filter. The script never modifies, renames, or deletes Drive files.
- **Scoped GitHub token**: follow the setup instructions in `README.md` to create a fine-grained Personal Access Token scoped to **one repository** with **Contents: Read and write** only and an explicit expiration date. Never use a classic PAT with full `repo` scope across all repositories.
- **Non-default branch enforcement**: `cfg_()` refuses `main` and `master`, and `checkDestination_()` fetches `default_branch` from GitHub on every run and refuses to write if `BRANCH` matches the repository's default branch.
- **Credentials and diagnostics**: authenticated requests target `https://api.github.com` with redirects disabled. Error diagnostics redact configured and token-like credentials and cap provider excerpts.
- **Where the token lives**: `GITHUB_TOKEN` is stored in the project's Script Properties. Every editor of the Apps Script project can read Script Properties, and any code added to the project runs with access to them. The `BRANCH_CHECK` property next to it holds a SHA-256 digest of the settings and the token, never the token itself. Keep the project private and share edit access only with people you would give the token to. A fine-grained token limited to one repository with Contents access keeps the damage of a leak to that repository.
- **Input and path validation**: `cfg_()` validates `REPO` against GitHub `owner/name` syntax (rejecting `.` and `..` segments), validates `BRANCH` against `git check-ref-format --branch` rules, rejects whitespace or control characters in `GITHUB_TOKEN`, and validates `OUTPUT_PREFIX` to disallow leading slashes, backslashes, control characters, `.` / `..`, `.git`, and whitespace-only segments. Drive file IDs are validated before path interpolation to reject `/`, `\`, `..`, whitespace, and control characters.

### Privacy reminder

The script checks destination visibility at the beginning of every run. A public repository
requires `ALLOW_PUBLIC_DESTINATION=true`. Making the repository public later can expose all
previous copies and their Git history. `previewExport()` shows the visibility and what would be
copied without writing anything. Archive only material you are authorized to transfer
to the destination. The script is intended for self-managed use in your own account.

Files moved or restored into the configured folder can be archived by the periodic ID check even if their modification times are old. The script rechecks folder membership before copying them.

What reaches GitHub: chat titles (in file names and Markdown headings), the raw chat text with your prompts, pasted documents, model answers and model thoughts, and any outside image links written in the chat text. Drive images become placeholders. In the Markdown, outside images and raw HTML are escaped outside fenced code, so viewing the file does not contact those servers; the `.json` keeps the text as written. A `.md` file copied by an earlier version keeps its live image links until that chat is copied again.

Chat records often contain sensitive prompts, code, or pasted documents. Sync them to a **private** GitHub repository unless you specifically intend for every chat in the configured Drive folder to be public. Raw JSON includes model thoughts and prompt metadata. Repository visibility and collaborator access apply on every branch. Removing a Drive file leaves existing GitHub copies and history in place. Treat source-derived Markdown as untrusted in other renderers or automation.

### Token rotation and revocation

- Rotate `GITHUB_TOKEN` before it expires by generating a new fine-grained PAT, updating the `GITHUB_TOKEN` script property, running `syncChats()` once to verify, and revoking the old token.
- To immediately cut off access, revoke the token in GitHub and run `teardown()` (or delete the Apps Script project).

## Reporting a vulnerability

If you discover a security vulnerability (such as secret leakage, path traversal, or default-branch bypass):

1. Do **not** post real tokens, Drive IDs, or private chat payloads in a public issue.
2. Report it privately through the repository's
   [private vulnerability reporting form](https://github.com/javadzareei/drive2git/security/advisories/new),
   including minimal synthetic reproduction steps.
