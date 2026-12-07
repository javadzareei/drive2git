# Security Policy

## Threat model and boundaries

drive2git runs entirely inside your own Google account (Google Apps Script) and communicates directly with `https://api.github.com`. There is no intermediary server, proxy, or browser extension.

### Least-privilege design

- **Google Drive access is read-only**: `src/appsscript.json` requests `https://www.googleapis.com/auth/drive.readonly`. This scope covers every file the trigger account can read. The folder is a scan filter. The script never modifies, renames, or deletes Drive files.
- **Scoped GitHub token**: follow the setup instructions in `README.md` to create a fine-grained Personal Access Token scoped to **one repository** with **Contents: Read and write** only and an explicit expiration date. Never use a classic PAT with full `repo` scope across all repositories.
- **Non-default branch enforcement**: `cfg_()` refuses `main` and `master`, and `ensureBranch_()` fetches `default_branch` from GitHub on every run and refuses to write if `BRANCH` matches the repository's default branch.
- **Credentials and diagnostics**: authenticated requests target `https://api.github.com` with redirects disabled. Error diagnostics redact configured and token-like credentials and cap provider excerpts. Keep the Apps Script project private and restrict editors who can access Script Properties.
- **Input and path validation**: `cfg_()` validates `REPO` against GitHub `owner/name` syntax (rejecting `.` and `..` segments), validates `BRANCH` against `git check-ref-format --branch` rules, rejects whitespace or control characters in `GITHUB_TOKEN`, and validates `OUTPUT_PREFIX` to disallow leading slashes, backslashes, control characters, `.` / `..`, `.git`, and whitespace-only segments. Drive file IDs are validated before path interpolation to reject `/`, `\`, `..`, whitespace, and control characters.

### Privacy reminder

The script checks destination visibility at the beginning of every run. A public repository
requires `ALLOW_PUBLIC_DESTINATION=true`. Making the repository public later can expose all
previous copies and their Git history. Archive only material you are authorized to transfer
to the destination. The script is intended for self-managed use in your own account.

Chat records often contain sensitive prompts, code, or pasted documents. Sync them to a **private** GitHub repository unless you specifically intend for every chat in the configured Drive folder to be public. Raw JSON includes model thoughts and prompt metadata. Repository visibility and collaborator access apply on every branch. Removing a Drive file leaves existing GitHub copies and history in place. Treat source-derived Markdown as untrusted in other renderers or automation.

### Token rotation and revocation

- Rotate `GITHUB_TOKEN` before it expires by generating a new fine-grained PAT, updating the `GITHUB_TOKEN` script property, running `syncChats()` once to verify, and revoking the old token.
- To immediately cut off access, revoke the token in GitHub and run `teardown()` (or delete the Apps Script project).

## Reporting a vulnerability

If you discover a security vulnerability (such as secret leakage, path traversal, or default-branch bypass):

1. Do **not** post real tokens, Drive IDs, or private chat payloads in a public issue.
2. Report the issue privately to the repository maintainer via GitHub Security Advisories (if available) or direct maintainer contact, including minimal synthetic reproduction steps.
