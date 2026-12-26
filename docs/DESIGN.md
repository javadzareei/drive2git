# Design Notes

drive2git synchronizes chat records and pasted text from Google Drive to a GitHub branch using only built-in Google Apps Script services.

## 1. Execution model

Google Apps Script executes `syncChats()` on a 15-minute time-based trigger inside the user's Google account.

1. **Concurrency guard**: `LockService.getScriptLock().tryLock(1000)` prevents overlapping runs when a large backfill approaches the execution window. The lock is always released in `finally`. Errors crossing this boundary keep their HTTP status, retry delay and failure flags. The message and stack frames are redacted before rethrowing.
2. **Configuration validation**: `cfg_()` reads `GITHUB_TOKEN`, `REPO`, `BRANCH`, `FOLDER_ID`, and optional `OUTPUT_PREFIX` (default `aistudio/`), trims whitespace, rejects whitespace/control characters in `GITHUB_TOKEN`, validates `REPO` against GitHub `owner/name` syntax (rejecting `.`/`..` segments), validates `BRANCH` against `git check-ref-format --branch` rules (statically rejecting `main` and `master`), and validates `OUTPUT_PREFIX` (rejecting leading `/`, `\`, control characters, `.`/`..`, `.git`, and whitespace-only segments). `setup()` runs the initial `syncChats()` before installing the 15-minute trigger so a failed setup never leaves a broken trigger running.
3. **Default-branch refusal and branch creation**: `ensureBranch_()` always fetches `GET /repos/{owner}/{repo}` to check visibility and the default branch before any write. A public repository requires `ALLOW_PUBLIC_DESTINATION=true`; the error names the property. A missing visibility field or a target branch that matches the default also stops the run. It handles HTTP `409` from empty GitHub repositories with a clear initialization error, and creates `refs/heads/{BRANCH}` from `default_branch` when missing.
   A run that found the branch and read its tree saves the time in the `BRANCH_CHECK` property. For one hour (`BRANCH_CHECK_FOR_MS`) later runs then make only the repository request (`checkDestination_()`) and leave the branch alone until a file has to be compared. Only the time is saved, not the commit: `openBranch()` reads the current head and tree before the first file, so nothing is skipped or written on the basis of an old head. A commit built on a remembered head could bring back commits that someone removed with a force push. The full check runs at once with other settings or another token (the property holds a digest of both), when the missing-ID sweep is due, after any failed GitHub request in the copy step, and in `setup()`.
4. **Tree snapshot**: `loadBranchState_()` fetches `GET /repos/{owner}/{repo}/git/trees/{headCommitSha}?recursive=1` once per run that needs the branch, validates the JSON response, and builds two null-prototype (`Object.create(null)`) in-memory indexes so `Object.prototype` names (`toString`, `constructor`, `__proto__`) can never collide:
   - `byPath`: `repoRelativePath -> gitBlobSha`
   - `byDriveId`: `driveFileId -> string[]` (paths currently on the branch under `<OUTPUT_PREFIX>chats/` and `<OUTPUT_PREFIX>pastes/`)
   If GitHub reports `truncated: true` on a very large repository, `loadSubtreeEntries_()` walks non-recursively down the `OUTPUT_PREFIX` directory segments into `chats/` and `pastes/` and throws explicitly if any walked subtree itself reports `truncated: true`.
5. **Drive scan**: an inclusive Drive search feeds bounded batches ordered by modification time and then Drive ID. Full discovery establishes the earliest remaining pairs within a byte cap. Script Properties hold candidate pages and a header. Discovery writes the new pages before switching the header from the old continuation to the completed batch. Later runs skip pairs at or below the durable copy cursor, so they can drain the batch without re-enumerating its shared timestamps.
6. **Missing IDs**: moving a file into the folder need not update its modification time. After backfill, runs without a pending discovery batch also check folder membership by ID when due. The sweep skips IDs in the initial branch index, queued retries, dead-lettered IDs and files handled during the run. An unreadable ID is logged and skipped so later files can still be archived. Missing IDs use the same folder check, copy and retry path without advancing the copy cursor. A separate scoped `_RECONCILE` property holds a Drive continuation token across runs or the next check time (24 hours after completion). An expired or oversized token restarts the sweep.
7. **Time budget and summary**: discovery stops starting Drive reads with 60 seconds left in the five-minute run budget. GitHub requests have a 30-second timeout cap and leave at least five seconds for local state updates. Preparatory requests also leave ten seconds for the final Contents write or branch ref update. If less than one whole second is available after these reserves, no request starts. These are soft deadlines, not a guarantee that publishing will finish. Results distinguish the number of changed Drive files from added, updated, and removed GitHub paths.

8. **Preview**: `previewExport()` answers what the next run would do, with the same checks as a run (`destinationProblems_()`, `findBranch_()`, `loadBranchState_()`), so the two cannot disagree about the destination. It never writes: it works on one snapshot of the Script Properties, `c.readOnly` makes `gh_()` refuse every method but GET and skip the rate-limit pause, and a missing branch is read from the default branch instead of being created. It does not take the script lock, so it cannot delay a timer run. It lists all problems instead of stopping at the first. It always reads the branch, so it can see that the branch is gone before a run does, and says so. `notOnBranch` counts Drive IDs without a file on the branch. Whether a file that is on the branch has changed is not known without reading it, so the preview does not claim it.

## 2. Idempotent SHA-1 comparison without `GET /contents/`

GitHub's Contents API (`GET /repos/{owner}/{repo}/contents/{path}`) returns HTTP 403 (`too_large`) for blobs above 1 MiB. Calling it per file also costs extra requests.

Instead, `src/Code.gs` never calls `GET /contents/`:
- Existing blob SHAs come directly from the Git Trees snapshot (`state.byPath`).
- Local blob SHAs are computed identically to `git hash-object`:
  `SHA-1("blob " + bytes.length + "\0" + bytes)`.
- When the computed SHA matches `state.byPath[path]` and there are no stale rename paths for that Drive ID, the file is skipped with zero GitHub writes.

## 3. Atomic multi-file commits, large files (> 1 MiB), and renames via the Git Data API

Each synced file follows a deterministic filename contract:
- Chats: `<OUTPUT_PREFIX>chats/<slug>--<drive-id>.json` and `.md`
- Pastes: `<OUTPUT_PREFIX>pastes/<slug>--<drive-id>.txt`

`slug_()` strips non-ASCII characters and punctuation (`[^a-z0-9]+`), collapses hyphens to a single `-`, slices to 60 characters, and trims any trailing `-` (returning `"untitled"` for empty, `null`, `undefined`, or purely non-ASCII titles; filenames remain unique because of `--<drive-id>`). Because slugs never contain `--` and never end with `-`, the first `--` in the filename stem unambiguously separates `<slug>` from `<drive-id>` (even when a Drive ID itself contains `--`). Before path interpolation, `validateDriveId_()` rejects IDs containing `/`, `\`, `..`, `.`, whitespace, or control characters.

When processing a Drive file in `copyFile_()`:
- **Single-file updates (`<= 1 MiB`, 1 changed path, no stale paths)**: written via `PUT /repos/{owner}/{repo}/contents/{path}`, passing `sha: state.byPath[path]` when updating an existing path.
- **Multi-file commits (chat `.json` + `.md`), large files (`> 1 MiB`), or renamed files (one or more stale paths in `state.byDriveId[id]`)**: all updates and deletions for that Drive file are committed atomically in a single Git commit through the Git Data API:
  1. `POST /git/blobs` (base64-encoded) for any desired blob whose SHA is not already present on the branch under an existing path for that Drive ID (so a title-only rename reuses the existing `.json` blob without re-uploading it).
  2. `POST /git/trees` with `base_tree: state.headTreeSha`, new/updated entries (`mode: '100644'`), and `sha: null` entries to remove stale old paths.
  3. `POST /git/commits` pointing to the new tree with `parents: [state.headCommitSha]`.
  4. `PATCH /git/refs/heads/{BRANCH}` with `force: false`.
- **Mid-run conflict recovery**: if an external commit updates `BRANCH` mid-run and triggers an HTTP `409` (SHA mismatch on `PUT /contents/`) or HTTP `422` (non-fast-forward on `PATCH /git/refs/heads/`), `copyFile_()` refreshes the branch HEAD and tree snapshot in place (`refreshBranchState_()`) and retries the file once.

In-memory `state.byPath` and `state.byDriveId` are mutated only after GitHub accepts the commit.

## 4. Per-file error isolation and retry queue

Every file in both the Drive scan/sync loop and the retry loop runs inside per-file `try / catch` blocks (including Drive metadata getters such as `getMimeType()`, `isTrashed()`, `getParents()`, and `getLastUpdated()`):
- Each source and destination combination has a digest-keyed cursor, retry queue, and discovery checkpoint in Script Properties. The cursor advances through a sorted batch only after success, a deliberate skip, or a durable retry.
- A failed write invalidates the entire branch snapshot. The next write decision reloads its head, tree, paths, and Drive ID index together. A successful Contents write updates the snapshot only if the response includes commit, tree and blob SHAs and the cached head is the sole parent. Otherwise the next file reloads the snapshot to include any concurrent changes.
- Queue admission measures UTF-8 bytes before adding an ID. A full queue keeps every old ID and stops the cursor before the unqueued failure.
- Each queued ID has a `_ATTEMPT_<id>` record of `[failures, firstFailureMs]`. Once a file has failed `MAX_FILE_ATTEMPTS` (5) times and `DEAD_LETTER_AFTER_MS` (24 hours) have passed since the first failure, it moves to `_DEAD_LETTER` and leaves the queue. The time floor keeps a short GitHub or Drive outage from retiring healthy files. A failed GitHub request is queued at once but counted only at the end of a run in which another GitHub write succeeded, so a fault that blocks every write (lost write access, a ruleset, a long outage) never retires files. Discovery still offers a dead-lettered file when it changes; a success removes it from the list, and a failure does not queue it again. The list is bounded by bytes and drops its oldest entries when full.
- Errors carry the fields `budgetExceeded` (time budget), `rateLimited`, `branchMissing` (ref lookup returned 404) and `githubRequest` (any failed GitHub call). The first three stop the run without counting against the file. The loaded branch tree is dropped only for a failed GitHub call other than a rate limit or a 400, 401 or 403 answer.
- `gh_` classifies rate limits by status and headers with one exception. When a `403` has neither `Retry-After` nor a zero remaining count, GitHub may identify a [secondary rate limit](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit) only in the top-level JSON `message`. That case uses the default one-minute pause. Other such responses remain per-file failures.
- Discovery re-offers files that share the cursor's millisecond but sort before its ID, so a file written later in the same millisecond is not skipped. It also re-offers files modified up to `RECHECK_WINDOW_MS` (one hour) before the cursor until the cursor is `RECHECK_FOR_MS` (two hours) old, because Drive search may return an edit only after a newer one has moved the cursor past it. Each group is limited to `MAX_RECHECKS` (50) files per scan, outside the byte-limited batch. When more files were modified in that hour, those that the search returns last are not checked. Copies are idempotent, so the re-check writes nothing when the file is unchanged, and the cursor does not move for it.
- When `ensureBranch_` has to create the branch while a cursor or discovery checkpoint exists, the branch was deleted; the cursor and checkpoint are cleared so every file is copied again.
- Old retries run in a bounded first pass. Unresolved attempts rotate behind the unattempted IDs. Scanning can then use the remainder of the run.
- Remove an ID after a successful copy or when Drive reports the file missing, trashed, out of the configured folder, or of an unsupported MIME type. A lookup error keeps the ID queued.

## 5. Deterministic Markdown rendering

`render_()` converts a `.prompt` JSON file into Markdown:
- Includes single-line sanitized title (`[\r\n]+` collapsed to spaces), Drive ID, Drive last-modified timestamp, record path, raw byte count, raw SHA-256 hex digest, and non-null model run settings (`thinkingBudget`, `temperature`).
- Deliberately omits wall-clock sync time so repeated runs produce byte-identical Markdown and identical Git blob SHAs.
- Excludes model thoughts (`chunk.isThought` and `part.thought`), preserves system instructions, merges consecutive chunks with the same role into a single turn while summing numeric `tokenCount` values (including `0`), ignores non-string `text` fields instead of stringifying objects, and annotates attached `driveDocument` and `driveImage` IDs.
- Escapes image syntax (`![`) and every `<` in the whole file, including the title and system instruction, so that opening it loads nothing from outside. Fenced code is copied as written, so it stays readable. Code in a fence indented by four or more spaces is escaped, because that is a fence only inside a list. A fence that is not clear (never closed, closed at another indentation, or opened on the same line as a list or quote marker) is escaped too. Inline code is escaped like other text.
- Falls back gracefully if a `.prompt` file is not valid JSON, is valid non-object JSON (`null`, primitives, arrays), has malformed `chunks`/`parts`, or contains only thought chunks (emitting `"No turns found in this record; see the .json file."`).

## 6. Offline testing strategy

Apps Script cannot be unit-tested locally without stand-ins. `test/helpers.mjs` loads `src/Code.gs` directly into a `node:vm` context using Node's built-in `node:test`, `node:assert/strict`, and `node:crypto` modules (zero npm dependencies), paired with an in-memory Google Drive simulator and an in-memory GitHub REST + Git Data API simulator.
