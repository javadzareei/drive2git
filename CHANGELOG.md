# drive2git changelog

## Unreleased

- GitHub requests now have a 30-second cap and leave time for the final branch and state writes.

## 0.2.0 (2026-12-18)

First tagged release. 0.1.0 was described here but never tagged, so this is the first version with a GitHub release. drive2git is a Google Apps Script and is not published to a package index: copy `src/Code.gs` and `src/appsscript.json` from this release into your Apps Script project, as the README describes.

- Errors leaving the script lock keep their redacted stack frames, HTTP status and sync failure flags.
- The folder check now treats a file whose parents cannot be read as outside the folder.
- Log messages remove more credential shapes (URL-encoded token, URL user info, `key=value` secrets and long opaque strings) before they are written.
- A file that synced is no longer counted as failed when its retry entry cannot be cleared; the entry stays and the next run retries it.
- A failed save of the reordered retry list is logged as a warning instead of stopping the run.
- A file that fails 5 times over at least a day moves from the retry queue to a dead-letter list, so one bad file can no longer hold the sync. It is tried again when it changes in Drive.
- A retry now recognizes a wrapped Drive “File not found” message while preserving existing GitHub copies and their history.
- A file whose Drive ID cannot be read is logged and skipped instead of stopping the scan at that file.
- A GitHub rate limit (`429`, or `403` with `Retry-After` or `x-ratelimit-remaining: 0`) stops the run without counting against the file, and later runs wait until the time GitHub gave.
- A deleted sync branch stops the run that notices it; the next run creates the branch again and copies every file again.
- A `422` when creating the branch is accepted when the branch now exists.
- The branch tree is loaded again only after a GitHub error that can mean the branch changed, not after Drive errors.
- A file written later in the cursor's millisecond with a lower Drive ID is no longer skipped.
- Unreadable saved state is logged and kept under `<key>_CORRUPT` instead of being dropped silently. An oversized stored retry list is trimmed with a warning.
- Changing `OUTPUT_PREFIX` logs a warning that files under the old prefix stay on the branch.
- README and SECURITY.md say what is published (titles, raw chat text, outside image links) and who can read the token in Script Properties.
- Single-file Contents writes now reuse the loaded tree when the returned commit directly follows the cached head.
- A chat moved into the configured folder is copied even when its modification time is older than the sync cursor. After the backfill, the script compares the folder's Drive IDs with the branch about once a day and copies any that are missing, without moving the cursor.
- Discovery batches count their JSON size exactly, including both brackets and separators, so a batch no longer goes one byte over its limit.
- Project files: issue forms, a pull request template, a governance document, a private vulnerability reporting link in SECURITY.md, a current status section in the roadmap, a weekly Dependabot check for GitHub Actions and a CONTRIBUTORS.md file.

## 0.1.0 (2026-12-06)

- Export raw chat records, Markdown without model thoughts, and plain-text pastes on a timer.
- Sync to a dedicated GitHub branch with content hashing, atomic renames, and large-file support.
- Resume interrupted Drive scans with destination-specific checkpoints and per-file retries.
- Verify the sync locally with a dependency-free demo and synthetic test fixtures.
