/**
 * drive2git copies supported chat and paste files from Drive to GitHub (Google Apps Script, V8 runtime).
 *
 * On a time-based trigger, the script copies new, modified, or renamed
 * `application/vnd.google-makersuite.prompt` chat records and `text/plain` pastes
 * to a non-default branch of a GitHub repository:
 *   <OUTPUT_PREFIX>chats/<title>--<drive-id>.json  raw Drive file (the record)
 *   <OUTPUT_PREFIX>chats/<title>--<drive-id>.md    turns as Markdown without thoughts, with record SHA-256
 *   <OUTPUT_PREFIX>pastes/<title>--<drive-id>.txt  raw pasted text
 *
 * Existing blob SHAs are loaded from the Git Trees API so unchanged files are
 * skipped without redundant commits and files over 1 MiB never hit the Contents
 * API GET limit. Files over 1 MiB and renamed Drive files are committed via the
 * Git Blobs/Trees/Commits API. Errors are isolated per file and failed file IDs
 * are recorded in a scoped retry queue before the scan checkpoint advances.
 *
 * Script properties (Project Settings > Script properties):
 *   GITHUB_TOKEN   fine-grained PAT limited to one repository (Contents: read/write)
 *   REPO           target repository in owner/name form
 *   BRANCH         target branch name (must not be the repository's default branch)
 *   FOLDER_ID      Google Drive folder ID containing chat and paste files
 *   OUTPUT_PREFIX  optional directory prefix inside the branch (default: "aistudio/")
 *   ALLOW_PUBLIC_DESTINATION  set to "true" to allow copies to a public repository
 *
 * Managed automatically by the script:
 *   SYNC_STATE_<digest>_*    Cursor, retry IDs, discovery checkpoint and ID sweep
 *   SYNC_PREFIX_<digest>     Last OUTPUT_PREFIX used for this folder, repository and branch
 *   BRANCH_CHECK             When the branch was last found, so that quiet runs do not ask again
 *   GITHUB_PAUSE_UNTIL       Time before which runs wait after a GitHub rate limit
 *
 * Run previewExport() first to see what would be copied, then setup() to start.
 */

var LOG_PREFIX = 'drive2git';
var API = 'https://api.github.com';
var RUN_LIMIT_MS = 5 * 60 * 1000; // Apps Script stops runs at 6 minutes; stop at 5 minutes and resume next run
var PROMPT_TYPE = 'application/vnd.google-makersuite.prompt';
var DEFAULT_OUTPUT_PREFIX = 'aistudio/';
var CONTENTS_API_LIMIT_BYTES = 1024 * 1024; // 1 MiB GitHub Contents API ceiling
var RETRY_BUDGET_MS = 60 * 1000;
var COPY_RESERVE_MS = 60 * 1000;
var GITHUB_TIMEOUT_SEC = 30;
var PUBLISH_RESERVE_MS = 10 * 1000;
var CHECKPOINT_RESERVE_MS = 5 * 1000;
var MAX_DISCOVERY_BATCH_BYTES = 128000; // Two checkpoints can coexist during a durable update
var MAX_DISCOVERY_PROPERTY_BYTES = 8000;
var MAX_RETRY_PROPERTY_BYTES = 8000; // Stay safely under Apps Script's 9 KiB per-property limit
var MAX_DEAD_LETTER_PROPERTY_BYTES = 8000;
var MAX_FILE_ATTEMPTS = 5; // Failed tries before a file can leave the retry queue
var DEAD_LETTER_AFTER_MS = 24 * 60 * 60 * 1000; // ...and only once it has failed for this long
var GITHUB_PAUSE_KEY = 'GITHUB_PAUSE_UNTIL';
var BRANCH_CHECK_KEY = 'BRANCH_CHECK';
var BRANCH_CHECK_FOR_MS = 60 * 60 * 1000; // How long a run without a file to copy relies on the last branch check
var DEFAULT_RATE_LIMIT_PAUSE_MS = 60 * 1000;
var MAX_RATE_LIMIT_PAUSE_MS = 60 * 60 * 1000;
var EPOCH_CURSOR = ['1970-01-01T00:00:00.000Z', ''];
// Drive search may return an edit later than a newer one. Files modified up to RECHECK_WINDOW_MS
// before the cursor are offered again until the cursor is RECHECK_FOR_MS old.
var RECHECK_WINDOW_MS = 60 * 60 * 1000;
var RECHECK_FOR_MS = 2 * 60 * 60 * 1000;
var MAX_RECHECKS = 50; // for the cursor's own millisecond and for the time before it, each
var SUPPORTED_FILES_QUERY = "trashed = false and (mimeType = '" + PROMPT_TYPE + "' or mimeType = 'text/plain')";

/**
 * Log what a run would copy and where, without writing to Drive, GitHub or the script properties.
 * Problems that would stop a run are listed instead of thrown, except for missing or invalid settings.
 *
 * @returns {{ready: boolean, problems: string[], repository: string, visibility: string|null, branch: string,
 *   branchExists: boolean|null, outputPrefix: string, chats: number, pastes: number, unreadable: number,
 *   notOnBranch: number|null, countComplete: boolean, freshBackfill: boolean|null}}
 *   What was found; `null` means it could not be read.
 */
function previewExport() {
  var raw = PropertiesService.getScriptProperties().getProperties();
  var token = typeof raw.GITHUB_TOKEN === 'string' ? raw.GITHUB_TOKEN.trim() : '';
  try {
    var c = cfg_(raw);
    // gh_ refuses every request but GET, and keeps no rate-limit pause, while this is set.
    c.readOnly = true;
    c.deadline = Date.now() + RUN_LIMIT_MS;
    return previewExport_(c, raw);
  } catch (err) {
    throw safeError_(err, token);
  }
}

function previewExport_(c, raw) {
  var report = {
    ready: false, problems: [], repository: c.REPO, visibility: null, branch: c.BRANCH, branchExists: null,
    outputPrefix: c.OUTPUT_PREFIX, chats: 0, pastes: 0, unreadable: 0, notOnBranch: null, countComplete: false,
    freshBackfill: null
  };
  function say(text) {
    console.log(LOG_PREFIX + ' preview: ' + visibleText_(c, text));
  }
  function addProblem(text) {
    report.problems.push(visibleText_(c, text));
  }

  var copied = previewDestination_(c, raw, report, addProblem);
  countFolder_(c, copied, report, addProblem);

  var cursor = null;
  try {
    cursor = validCursor_(JSON.parse(raw[syncStateKey_(c) + '_CURSOR'] || 'null'));
  } catch (ignored) {
    // A run treats a position that it cannot read as empty, too.
  }
  if (!cursor || report.branchExists === false) report.freshBackfill = true;
  else if (report.branchExists) report.freshBackfill = false;
  report.ready = !report.problems.length;

  say('repository ' + c.REPO + ': ' + ({
    private: 'private',
    internal: 'internal, so everyone in its enterprise can read the copies',
    public: 'public, so anyone can read the copies'
  }[report.visibility] || 'visibility unknown'));
  say('branch ' + c.BRANCH + ': ' + (report.branchExists === null ? 'not checked'
    : report.branchExists ? 'exists'
      : branchCheckIsRecent_(c, raw[BRANCH_CHECK_KEY])
        ? 'does not exist any more. It was there less than an hour ago, so a timer run may notice this only after ' +
          'that hour; setup() creates it at once'
        : 'does not exist yet; the next run creates it'));
  say('chats go to ' + c.OUTPUT_PREFIX + 'chats/ (.json with model thoughts, .md without), pastes to ' +
    c.OUTPUT_PREFIX + 'pastes/ (.txt)');
  say('in the Drive folder' + (report.countComplete ? '' : ', as far as it could be read') + ': chats ' + report.chats +
    ', pastes ' + report.pastes +
    (report.notOnBranch === null ? '' : '; not on the branch yet: ' + report.notOnBranch));
  if (report.unreadable) say('files that could not be read and are not counted: ' + report.unreadable);
  if (report.countComplete && !report.chats && !report.pastes && !report.unreadable) {
    say('no chats or pastes directly in this folder; check FOLDER_ID if you expected some');
  }
  if (report.freshBackfill !== null) {
    say(report.freshBackfill
      ? 'the next run starts a fresh backfill: it reads every file and writes those that are missing or differ'
      : 'the next run continues after ' + cursor[0] + ': it copies files that are new or changed since then');
  }
  var previousPrefix = raw[prefixStateKey_(c)];
  if (previousPrefix !== undefined && previousPrefix !== c.OUTPUT_PREFIX) say(prefixChangeText_(c, previousPrefix));
  report.problems.forEach(function (text) { say('PROBLEM: ' + text); });
  say(report.ready ? 'ready. Nothing was written. Run setup() to start copying.'
    : 'not ready. Nothing was written. Fix the problems above and run previewExport() again.');
  return report;
}

// Read the repository and the branch with the checks of a real run. Returns the paths on the
// branch by Drive ID, or null when they could not be read.
function previewDestination_(c, raw, report, addProblem) {
  var pausedUntil = Number(raw[GITHUB_PAUSE_KEY]);
  if (isPaused_(pausedUntil)) {
    addProblem('GitHub asked to wait until ' + new Date(pausedUntil).toISOString() + '; it was not asked again');
    return null;
  }
  var readingRepository = true;
  try {
    var repository = gh_(c, 'get', API + '/repos/' + c.REPO, null, [200]).json;
    if (repository && typeof repository.private === 'boolean') {
      report.visibility = !repository.private ? 'public' : repository.visibility === 'internal' ? 'internal' : 'private';
    }
    destinationProblems_(c, repository).forEach(function (text) { addProblem(text); });
    if (!repository || !repository.default_branch || repository.default_branch === c.BRANCH) return null;
    readingRepository = false;
    var branch = findBranch_(c, repository.default_branch);
    report.branchExists = branch.exists;
    return loadBranchState_(c, branch.headCommitSha).byDriveId;
  } catch (err) {
    addProblem(githubProblem_(c, err, readingRepository));
    return null;
  }
}

function githubProblem_(c, err, readingRepository) {
  var status = err && err.statusCode;
  if (err && err.rateLimited) {
    return 'GitHub limits the requests of this token; try again in ' + Math.ceil(err.retryAfterMs / 60000) + ' min';
  }
  if (status === 401) return 'GitHub refused GITHUB_TOKEN (HTTP 401); it is wrong, expired or revoked';
  if (readingRepository && (status === 403 || status === 404)) {
    return 'GITHUB_TOKEN cannot see ' + c.REPO + ' (HTTP ' + status + '); check the spelling of REPO and that ' +
      'the token has access to this repository';
  }
  if (readingRepository && status === 301) return c.REPO + ' was renamed or moved; set REPO to its new owner/name';
  if (status === 403) {
    return 'GITHUB_TOKEN cannot read the files of ' + c.REPO + ' (HTTP 403); it needs the repository permission ' +
      'Contents: Read and write';
  }
  return redactError_(err, c.GITHUB_TOKEN);
}

function countFolder_(c, copied, report, addProblem) {
  if (copied) report.notOnBranch = 0;
  try {
    var files = DriveApp.getFolderById(c.FOLDER_ID).searchFiles(SUPPORTED_FILES_QUERY);
    while (!outOfTime_(c)) {
      if (!files.hasNext()) {
        report.countComplete = true;
        return;
      }
      countFile_(files.next(), copied, report);
    }
  } catch (err) {
    addProblem('Drive could not read the folder in FOLDER_ID: ' + redactError_(err, c.GITHUB_TOKEN));
  }
}

function countFile_(file, copied, report) {
  var type;
  var id;
  try {
    type = file.getMimeType();
    id = file.getId();
  } catch (err) {
    report.unreadable++;
    return;
  }
  if (type === PROMPT_TYPE) report.chats++;
  else if (type === 'text/plain') report.pastes++;
  else return;
  if (copied && !copied[id]) report.notOnBranch++;
}

// The reader has to check these names, and redactError_ would hide long ones. Remove only tokens.
function visibleText_(c, text) {
  return text.split(c.GITHUB_TOKEN).join('[redacted]')
    .replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/gi, '[redacted]');
}

/**
 * Validate settings, run an initial sync, and replace this account's sync trigger under one lock.
 * @returns {Object|null} The initial summary, or null when the sync lock is busy.
 */
function setup() {
  return withScriptLock_(function (c) {
    // Someone who runs setup() wants to see that the branch can be read now.
    forgetBranchCheck_(PropertiesService.getScriptProperties());
    var summary = syncChatsLocked_(c);
    var oldTriggers = syncTriggers_();
    var replacement = ScriptApp.newTrigger('syncChats').timeBased().everyMinutes(15).create();
    try {
      oldTriggers.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
    } catch (err) {
      ScriptApp.deleteTrigger(replacement);
      throw err;
    }
    return summary;
  });
}

/**
 * Remove this account's sync triggers under the script lock.
 * @returns {number} Number of removed triggers, or zero when the lock is busy.
 */
function teardown() {
  return withScriptLock_(function () {
    var triggers = syncTriggers_();
    triggers.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
    return triggers.length;
  }, false) || 0;
}

function syncTriggers_() {
  return ScriptApp.getProjectTriggers().filter(function (trigger) {
    return trigger.getHandlerFunction() === 'syncChats';
  });
}

/**
 * Sync changed Drive files and pending retries under the script lock.
 * @returns {Object|null} The sync summary, or null when another run holds the lock.
 */
function syncChats() {
  return withScriptLock_(syncChatsLocked_);
}

function withScriptLock_(action, loadConfig) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return null;
  var token = '';
  try {
    var c = null;
    if (loadConfig !== false) {
      var raw = PropertiesService.getScriptProperties().getProperties();
      token = typeof raw.GITHUB_TOKEN === 'string' ? raw.GITHUB_TOKEN.trim() : '';
      c = cfg_(raw);
    }
    if (c) c.deadline = Date.now() + RUN_LIMIT_MS;
    return action(c);
  } catch (err) {
    throw safeError_(err, token);
  } finally {
    lock.releaseLock();
  }
}

function safeError_(err, token) {
  var safe = new Error(redactError_(err, token));
  if (err && typeof err === 'object') {
    // Preserve diagnostics without copying raw responses or the unsanitized message.
    if (typeof err.stack === 'string') {
      var frames = err.stack.split('\n').filter(function (line) {
        return /^\s*at\s/.test(line);
      }).map(function (line) { return redactError_(line, token); });
      if (frames.length) safe.stack = safe.toString() + '\n' + frames.join('\n');
    }
    ['statusCode', 'retryAfterMs'].forEach(function (key) {
      if (typeof err[key] === 'number') safe[key] = err[key];
    });
    ['budgetExceeded', 'rateLimited', 'branchMissing', 'githubRequest'].forEach(function (key) {
      if (typeof err[key] === 'boolean') safe[key] = err[key];
    });
  }
  return safe;
}

function syncStateKey_(c) {
  var scope = JSON.stringify([c.FOLDER_ID, c.REPO.toLowerCase(), c.BRANCH, c.OUTPUT_PREFIX]);
  return 'SYNC_STATE_' + hex_(Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, Utilities.newBlob(scope).getBytes()
  ));
}

// A missing property is empty state. A property that does not parse is reported
// and kept aside under <key>_CORRUPT, then treated as empty so the sync can go on.
function readState_(props, key) {
  var raw = props.getProperty(key);
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    reportCorruptState_(props, key, raw);
    return null;
  }
}

function reportCorruptState_(props, key, raw) {
  var copy = key + '_CORRUPT';
  try {
    if (props.getProperty(copy) === null) props.setProperty(copy, String(raw));
  } catch (ignored) {
    // The warning below still names the unreadable property.
  }
  console.error(LOG_PREFIX + ': WARNING saved state ' + key + ' could not be read and is treated as empty; ' +
    'its old value is kept in ' + copy);
}

function compareCursor_(a, b) {
  return (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) ||
    (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
}

function validCursor_(pair) {
  if (!Array.isArray(pair) || typeof pair[1] !== 'string' || !pair[1]) return null;
  var timestamp = parseLastSync_(pair[0]);
  return timestamp ? [timestamp, pair[1]] : null;
}

function readCursor_(props, key) {
  var pair = readState_(props, key);
  var cursor = validCursor_(pair);
  if (cursor) return cursor;
  if (pair !== null) {
    console.error(LOG_PREFIX + ': WARNING saved cursor ' + key + ' has an unexpected shape; scanning the folder from the start');
  }
  return EPOCH_CURSOR.slice();
}

function outOfTime_(c) {
  return Date.now() >= c.deadline;
}

function queueRetry_(props, key, retryIds, id) {
  if (retryIds.has(id)) return true;
  var candidate = Array.from(retryIds).concat([id]);
  if (utf8ByteLength_(JSON.stringify(candidate)) > MAX_RETRY_PROPERTY_BYTES) {
    console.error(LOG_PREFIX + ': WARNING RETRY_IDS is full; holding the scan cursor before an unqueued file');
    return false;
  }
  saveRetryIds_(props, key, candidate);
  retryIds.add(id);
  return true;
}

// The header points to one complete set of pages. Write the inactive pages first so
// interruption before the header write leaves the previous checkpoint readable.
function saveDiscovery_(props, key, previous, cursor, items, more, token) {
  var slot = previous && previous.slot === 0 ? 1 : 0;
  var pages = {};
  var page = [];
  var pageBytes = 2; // JSON array brackets, plus one comma per additional item.
  var count = 0;
  items.forEach(function (entry) {
    var entryBytes = entry.bytes + (page.length ? 1 : 0);
    if (pageBytes + entryBytes > MAX_DISCOVERY_PROPERTY_BYTES) {
      pages[key + '_' + slot + '_' + count++] = '[' + page.join(',') + ']';
      page = [];
      pageBytes = 2;
      entryBytes = entry.bytes;
    }
    page.push(entry.json);
    pageBytes += entryBytes;
  });
  if (page.length) pages[key + '_' + slot + '_' + count++] = '[' + page.join(',') + ']';
  var header = JSON.stringify({cursor: cursor, slot: slot, count: count, more: more, token: token});
  if (utf8ByteLength_(header) > MAX_DISCOVERY_PROPERTY_BYTES) return false;
  if (count) props.setProperties(pages);
  props.setProperty(key, header);
  return true;
}

function clearDiscovery_(props, key) {
  props.getKeys().forEach(function (name) {
    if (name.indexOf(key + '_') === 0) props.deleteProperty(name);
  });
  props.deleteProperty(key);
}

function discoveryEntry_(pair) {
  var json = JSON.stringify(pair);
  return {pair: pair, json: json, bytes: utf8ByteLength_(json)};
}

function loadDiscovery_(props, key, cursor) {
  var saved = readState_(props, key);
  if (!saved) return null;
  var valid = Array.isArray(saved.cursor) && (saved.slot === 0 || saved.slot === 1) &&
    Number.isInteger(saved.count) && saved.count >= 0 &&
    (saved.token === null || (typeof saved.token === 'string' && saved.token)) &&
    (saved.token ? compareCursor_(saved.cursor, cursor) === 0 : compareCursor_(saved.cursor, cursor) <= 0);
  if (valid) {
    saved.items = [];
    for (var i = 0; i < saved.count; i++) {
      var page = readState_(props, key + '_' + saved.slot + '_' + i);
      if (!Array.isArray(page) || !page.every(function (pair) {
        return Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string';
      })) {
        valid = false;
        break;
      }
      page.forEach(function (pair) {
        if (compareCursor_(pair, cursor) > 0) saved.items.push(discoveryEntry_(pair));
      });
    }
    if (valid) return saved;
  }
  // Older or incomplete checkpoints can be rebuilt from the last durable copy cursor.
  clearDiscovery_(props, key);
  return null;
}

function discoveryIndex_(items, pair) {
  var left = 0;
  var right = items.length;
  while (left < right) {
    var middle = Math.floor((left + right) / 2);
    if (compareCursor_(items[middle].pair, pair) < 0) left = middle + 1;
    else right = middle;
  }
  return left;
}

// The oldest modification time that discovery offers again, in the cursor's format.
function recheckFrom_(cursor) {
  var cursorMs = Date.parse(cursor[0]);
  if (Date.now() - cursorMs >= RECHECK_FOR_MS) return cursor[0];
  return new Date(cursorMs - RECHECK_WINDOW_MS).toISOString();
}

/**
 * Retain the earliest candidates from an unordered Drive iterator. Resume an unfinished
 * scan by token, or drain the persisted ordered batch from the last durable copy cursor.
 */
function discoverBatch_(c, props, key, cursor, onFailure) {
  var saved = loadDiscovery_(props, key, cursor);
  if (saved && !saved.token) return saved;

  var until = c.deadline - COPY_RESERVE_MS;
  if (Date.now() >= until) return {interrupted: true};
  var iteration;
  if (saved) {
    try {
      iteration = DriveApp.continueFileIterator(saved.token);
    } catch (err) {
      clearDiscovery_(props, key);
      saved = null;
    }
  }
  var recheckFrom = recheckFrom_(cursor);
  if (!iteration && Date.now() < until) {
    iteration = DriveApp.getFolderById(c.FOLDER_ID).searchFiles(
      "modifiedDate >= '" + recheckFrom + "' and trashed = false"
    );
  }
  if (!iteration) return {interrupted: true};

  var items = saved ? saved.items : [];
  var more = !!(saved && saved.more);
  // Measure the batch as one JSON array: brackets and n - 1 separators.
  var bytes = items.reduce(function (sum, entry, index) {
    return sum + entry.bytes + (index ? 1 : 0);
  }, 2);
  var finished = false;
  var sameTime = [];
  var recent = [];
  while (Date.now() < until) {
    if (!iteration.hasNext()) {
      finished = true;
      break;
    }
    if (Date.now() >= until) break;
    var file = iteration.next();
    var id = null;
    try {
      id = file.getId();
      var type = file.getMimeType();
      if (type !== PROMPT_TYPE && type !== 'text/plain') continue;
      var pair = [file.getLastUpdated().toISOString(), id];
      if (compareCursor_(pair, cursor) <= 0) {
        // An edit that the search returned late sorts before the cursor, and so can a file written
        // later in the cursor's millisecond. Offer them again, outside the byte-limited batch.
        var again = pair[0] === cursor[0] ? sameTime : recent;
        if (id !== cursor[1] && again.length < MAX_RECHECKS) again.push(id);
        continue;
      }
      var index = discoveryIndex_(items, pair);
      // After dropping an item, keep a contiguous prefix even if a later,
      // smaller record would fit in the remaining bytes.
      if (more && index === items.length) continue;
      if (index < items.length && compareCursor_(items[index].pair, pair) === 0) continue;
      var entry = discoveryEntry_(pair);
      if (entry.bytes + 2 > MAX_DISCOVERY_PROPERTY_BYTES) throw new Error('Drive file ID exceeds discovery capacity');
      bytes += entry.bytes + (items.length ? 1 : 0);
      items.splice(index, 0, entry);
      while (items.length && bytes > MAX_DISCOVERY_BATCH_BYTES) {
        bytes -= items.pop().bytes + (items.length ? 1 : 0);
        more = true;
      }
    } catch (err) {
      if (!onFailure(id, file, err)) return {blocked: true};
    }
  }

  var rechecks = sameTime.concat(recent);
  if (finished && !items.length) {
    if (saved) clearDiscovery_(props, key);
    return {items: items, more: false, rechecks: rechecks};
  }
  var token = finished ? null : iteration.getContinuationToken();
  if (!saveDiscovery_(props, key, saved, cursor, items, more, token)) {
    clearDiscovery_(props, key);
    console.error(LOG_PREFIX + ': discovery continuation exceeded the property limit; resuming from cursor');
    return {interrupted: true};
  }
  return finished ? {items: items, more: more, rechecks: rechecks} : {interrupted: true};
}

// A move into the folder need not change modifiedDate. Sweep IDs independently
// of the ordered copy cursor, after normal discovery and retries have run.
function reconcileMissing_(c, props, key, token, visit) {
  var until = c.deadline - COPY_RESERVE_MS;
  if (Date.now() >= until) return false;
  var files;
  if (token) {
    try {
      files = DriveApp.continueFileIterator(token);
    } catch (err) {
      // An expired token is safe to restart: the branch already indexes copied IDs.
      props.deleteProperty(key);
    }
  }
  if (!files) {
    if (Date.now() >= until) return false;
    files = DriveApp.getFolderById(c.FOLDER_ID).searchFiles(SUPPORTED_FILES_QUERY);
  }
  while (Date.now() < until) {
    if (!files.hasNext()) {
      props.setProperty(key, JSON.stringify({nextAt: Date.now() + 24 * 60 * 60 * 1000}));
      return true;
    }
    if (Date.now() >= until) break;
    // Do not checkpoint beyond a file that could not be copied or queued.
    if (!visit(files.next())) return false;
  }
  var checkpoint = JSON.stringify({token: files.getContinuationToken()});
  if (utf8ByteLength_(checkpoint) <= MAX_DISCOVERY_PROPERTY_BYTES) props.setProperty(key, checkpoint);
  else props.deleteProperty(key);
  return false;
}

function getFolderFile_(folderId, id) {
  var file;
  try {
    file = DriveApp.getFileById(id);
  } catch (err) {
    if (isNotFoundError_(err)) return null;
    throw err;
  }
  if ((typeof file.isTrashed === 'function' && file.isTrashed()) || !isInFolder_(file, folderId)) return null;
  return file;
}

function syncChatsLocked_(c) {
  var props = PropertiesService.getScriptProperties();
  var scope = syncStateKey_(c);
  var cursorKey = scope + '_CURSOR';
  var retryKey = scope + '_RETRY_IDS';
  var discoveryKey = scope + '_DISCOVERY';
  var deadLetterKey = scope + '_DEAD_LETTER';
  var attemptPrefix = scope + '_ATTEMPT_';
  var summary = {
    scanned: 0, written: 0, added: 0, updated: 0, removed: 0, skipped: 0,
    failed: 0, retried: 0, remainingRetries: 0, deadLettered: 0, stoppedEarly: false, branch: c.BRANCH,
    stateKey: scope
  };

  var pausedUntil = Number(props.getProperty(GITHUB_PAUSE_KEY));
  if (isPaused_(pausedUntil)) {
    summary.stoppedEarly = true;
    console.log(LOG_PREFIX + ': GitHub asked to wait; skipping this run until ' + new Date(pausedUntil).toISOString());
    return summary;
  }
  if (props.getProperty(GITHUB_PAUSE_KEY) !== null) props.deleteProperty(GITHUB_PAUSE_KEY);

  var cursor = readCursor_(props, cursorKey);
  var retryIds = new Set(loadRetryIds_(props, retryKey));
  var deadLetters = loadDeadLetters_(props, deadLetterKey);
  var attemptedRetries = new Set();
  // Files queued after a failed GitHub request whose failure is not counted yet.
  var unconfirmed = new Set();
  warnOnPrefixChange_(c, props);

  // Do not re-enumerate the folder while draining a saved discovery batch.
  var reconcileKey = scope + '_RECONCILE';
  var sweep = readState_(props, reconcileKey) || {};
  var sweepDue = cursor[1] && (!sweep.nextAt || Date.now() >= sweep.nextAt) && !props.getProperty(discoveryKey);

  // Null while this run relies on an earlier branch check; openBranch() loads it for the first file.
  var state = null;
  if (!sweepDue && branchCheckIsRecent_(c, props.getProperty(BRANCH_CHECK_KEY))) {
    checkDestination_(c);
  } else {
    var branchInfo = ensureBranch_(c);
    if (branchInfo.created && (cursor[1] || props.getProperty(discoveryKey) !== null)) {
      // A recreated branch starts from the default branch, so copy every file again.
      console.error(LOG_PREFIX + ': WARNING branch ' + redactError_(c.BRANCH, c.GITHUB_TOKEN) +
        ' was missing and has been created again; copying every file in the folder again');
      cursor = EPOCH_CURSOR.slice();
      props.deleteProperty(cursorKey);
      clearDiscovery_(props, discoveryKey);
    }
    state = loadBranchState_(c, branchInfo.headCommitSha);
    saveBranchCheck_(c, props);
  }

  // Retain only the IDs across writes that invalidate the Git tree snapshot.
  var coveredIds = sweepDue && cursor[1] ? new Set(Object.keys(state.byDriveId)) : null;

  function attemptKey(id) {
    return attemptPrefix + id;
  }

  function clearAttempts(id) {
    if (props.getProperty(attemptKey(id)) !== null) props.deleteProperty(attemptKey(id));
  }

  // Count failures per file. A file leaves the retry queue for the dead-letter
  // list once it has failed MAX_FILE_ATTEMPTS times over at least
  // DEAD_LETTER_AFTER_MS, so one bad file cannot hold the queue or the cursor.
  function recordFailure(id) {
    if (deadLetters.has(id)) return true;
    var previous = readState_(props, attemptKey(id));
    var now = Date.now();
    var record = Array.isArray(previous) && typeof previous[0] === 'number' && typeof previous[1] === 'number'
      ? [previous[0] + 1, previous[1]] : [1, now];
    if (record[0] >= MAX_FILE_ATTEMPTS && now - record[1] >= DEAD_LETTER_AFTER_MS) {
      moveToDeadLetter(id, record[0]);
      return true;
    }
    if (!queueRetry_(props, retryKey, retryIds, id)) return false;
    try {
      props.setProperty(attemptKey(id), JSON.stringify(record));
    } catch (err) {
      console.error(LOG_PREFIX + ': WARNING could not save a failure count: ' + redactError_(err, c.GITHUB_TOKEN));
    }
    return true;
  }

  function moveToDeadLetter(id, attempts) {
    deadLetters.delete(id);
    deadLetters.add(id);
    saveDeadLetters_(props, deadLetterKey, deadLetters);
    if (retryIds.delete(id)) {
      try {
        saveRetryIds_(props, retryKey, Array.from(retryIds));
      } catch (err) {
        console.error(LOG_PREFIX + ': WARNING could not save the retry list: ' + redactError_(err, c.GITHUB_TOKEN));
      }
    }
    clearAttempts(id);
    summary.deadLettered++;
    console.error(LOG_PREFIX + ': WARNING gave up retrying ' + redactError_(id, c.GITHUB_TOKEN) + ' after ' + attempts +
      ' failed attempts; it is listed in ' + deadLetterKey + ' and is tried again when it changes in Drive');
  }

  // A GitHub fault that blocks every write (lost write access, a ruleset, an
  // outage) says nothing about this file. Queue it now, and count the failure
  // at the end of the run only if another GitHub write went through.
  function deferFailure(id) {
    if (deadLetters.has(id)) return true;
    if (!queueRetry_(props, retryKey, retryIds, id)) return false;
    unconfirmed.add(id);
    return true;
  }

  function forgetFailures(id) {
    unconfirmed.delete(id);
    clearAttempts(id);
    if (deadLetters.delete(id)) saveDeadLetters_(props, deadLetterKey, deadLetters);
  }

  // A file that was copied stays copied even if its retry entry cannot be
  // cleared: keep the ID queued so the next run retries it harmlessly.
  function removeRetry(id) {
    forgetFailures(id);
    if (!retryIds.delete(id)) return;
    try {
      saveRetryIds_(props, retryKey, Array.from(retryIds));
    } catch (err) {
      retryIds.add(id);
      console.error(LOG_PREFIX + ': WARNING could not clear a retry entry; it will be retried next run: ' + redactError_(err, c.GITHUB_TOKEN));
    }
  }

  // Some failures stop the run without counting against a file.
  function stopsRun(err) {
    if (!err || !(err.budgetExceeded || err.rateLimited || err.branchMissing)) return false;
    if (!err.budgetExceeded) console.error(LOG_PREFIX + ': stopping this run: ' + redactError_(err, c.GITHUB_TOKEN));
    summary.stoppedEarly = true;
    return true;
  }

  // Nothing is compared with or written to a branch that was only remembered: read its head and tree
  // first. As at the start of a run, a failure here is not the fault of one file.
  function openBranch() {
    var fresh = {};
    try {
      refreshBranchState_(c, fresh);
    } catch (err) {
      forgetBranchCheck_(props);
      if (stopsRun(err)) return false;
      throw err;
    }
    state = fresh;
    return true;
  }

  function copy(id, retry) {
    if (coveredIds) coveredIds.add(id);
    if (!state && !openBranch()) return false;
    var file = null;
    try {
      assertTimeRemaining_(c);
      file = getFolderFile_(c.FOLDER_ID, id);
      var mime = file && file.getMimeType();
      if (mime !== PROMPT_TYPE && mime !== 'text/plain') {
        removeRetry(id);
        return true;
      }
      assertTimeRemaining_(c);
      var paths = copyFile_(c, file, state);
      summary.added += paths.added;
      summary.updated += paths.updated;
      summary.removed += paths.removed;
      if (paths.added + paths.updated + paths.removed > 0) summary.written++;
      else summary.skipped++;
      if (retry) summary.retried++;
      removeRetry(id);
      return true;
    } catch (err) {
      if (branchMayHaveChanged_(err)) invalidateBranchState_(state);
      // A failed write can mean that the branch is gone, so the next run checks it in full.
      if (err && (err.githubRequest || err.branchMissing)) forgetBranchCheck_(props);
      if (stopsRun(err)) return false;
      summary.failed++;
      logFileError_(id, file, err, c.GITHUB_TOKEN);
      return err && err.githubRequest ? deferFailure(id) : recordFailure(id);
    }
  }

  // Rotate attempted IDs so a long backlog cannot monopolize the first retry slots.
  var retryUntil = Math.min(c.deadline, Date.now() + RETRY_BUDGET_MS);
  var oldRetries = Array.from(retryIds);
  var attempted = [];
  for (var j = 0; j < oldRetries.length && Date.now() < retryUntil; j++) {
    var retryId = oldRetries[j];
    if (!copy(retryId, true)) break;
    if (retryIds.has(retryId)) {
      attempted.push(retryId);
      attemptedRetries.add(retryId);
    }
  }
  if (attempted.length) {
    attempted.forEach(function (id) { retryIds.delete(id); retryIds.add(id); });
    try {
      saveRetryIds_(props, retryKey, Array.from(retryIds));
    } catch (err) {
      // Rotation only changes the order; the stored list is still valid.
      console.error(LOG_PREFIX + ': WARNING could not save the rotated retry order: ' + redactError_(err, c.GITHUB_TOKEN));
    }
  }

  var handled = new Set();
  while (!summary.stoppedEarly && !outOfTime_(c)) {
    var batch = discoverBatch_(c, props, discoveryKey, cursor, function (id, file, err) {
      summary.scanned++;
      summary.failed++;
      logFileError_(id || 'unknown', file, err, c.GITHUB_TOKEN);
      // A file whose ID cannot be read cannot be queued; skip it rather than
      // holding the scan at this file for good.
      return id ? recordFailure(id) : true;
    });
    if (batch.blocked || batch.interrupted) {
      summary.stoppedEarly = true;
      break;
    }
    var rechecks = batch.rechecks || [];
    for (var k = 0; k < rechecks.length && !summary.stoppedEarly; k++) {
      var recheckId = rechecks[k];
      if (handled.has(recheckId) || attemptedRetries.has(recheckId)) continue;
      if (outOfTime_(c)) {
        summary.stoppedEarly = true;
        break;
      }
      summary.scanned++;
      handled.add(recheckId);
      if (!copy(recheckId, retryIds.has(recheckId))) summary.stoppedEarly = true;
    }
    if (summary.stoppedEarly) break;
    var advanced = false;
    for (var i = 0; i < batch.items.length; i++) {
      var pair = batch.items[i].pair;
      if (outOfTime_(c)) {
        summary.stoppedEarly = true;
        break;
      }
      if (handled.has(pair[1]) && compareCursor_(pair, cursor) <= 0) continue;
      summary.scanned++;
      if (!attemptedRetries.has(pair[1]) && !copy(pair[1], retryIds.has(pair[1]))) {
        summary.stoppedEarly = true;
        break;
      }
      handled.add(pair[1]);
      if (compareCursor_(pair, cursor) > 0) {
        cursor = pair;
        advanced = true;
        props.setProperty(cursorKey, JSON.stringify(cursor));
      }
    }
    if (summary.stoppedEarly) break;
    if (batch.items.length || batch.slot !== undefined) clearDiscovery_(props, discoveryKey);
    if (!batch.more || !advanced) break;
  }

  if (coveredIds && !summary.stoppedEarly) {
    summary.stoppedEarly = !reconcileMissing_(c, props, reconcileKey, sweep.token, function (file) {
      var id;
      try {
        id = file.getId();
      } catch (err) {
        summary.scanned++;
        summary.failed++;
        logFileError_('unknown', file, err, c.GITHUB_TOKEN);
        // As in normal discovery, skip an unreadable ID without starving later files.
        return true;
      }
      if (coveredIds.has(id) || retryIds.has(id) || deadLetters.has(id)) return true;
      summary.scanned++;
      return copy(id, false);
    });
  }

  if (unconfirmed.size && summary.written) {
    unconfirmed.forEach(function (id) {
      if (retryIds.has(id)) recordFailure(id);
    });
  } else if (unconfirmed.size) {
    console.error(LOG_PREFIX + ': WARNING no GitHub write succeeded in this run; ' + unconfirmed.size +
      ' failed files stay queued without counting against them. Check the token, rulesets and GitHub status');
  }

  if (outOfTime_(c)) summary.stoppedEarly = true;
  summary.remainingRetries = retryIds.size;
  console.log(LOG_PREFIX + ': ' + summary.written + ' Drive files written to ' + redactError_(c.BRANCH, c.GITHUB_TOKEN) +
    ', ' + summary.failed + ' failed (' + summary.remainingRetries + ' queued for retry' +
    (deadLetters.size ? ', ' + deadLetters.size + ' given up' : '') + ')' +
    (summary.stoppedEarly ? ' (incomplete; will resume)' : '') + '; state: ' + scope);
  return summary;
}

/**
 * Load and validate script configuration from `PropertiesService`.
 *
 * @returns {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, FOLDER_ID: string, OUTPUT_PREFIX: string, ALLOW_PUBLIC_DESTINATION: boolean}}
 *   Validated configuration object.
 */
function cfg_(raw) {
  raw = raw || PropertiesService.getScriptProperties().getProperties();
  var p = {};
  ['GITHUB_TOKEN', 'REPO', 'BRANCH', 'FOLDER_ID'].forEach(function (k) {
    var v = typeof raw[k] === 'string' ? raw[k].trim() : '';
    if (!v) throw new Error('Script property ' + k + ' is not set');
    p[k] = v;
  });
  if (/[\s\x00-\x1f\x7f]/.test(p.GITHUB_TOKEN)) {
    throw new Error('GITHUB_TOKEN must not contain whitespace or control characters');
  }
  validateBranch_(p.BRANCH);
  validateRepo_(p.REPO);
  p.OUTPUT_PREFIX = normalizePrefix_(raw.OUTPUT_PREFIX);
  p.ALLOW_PUBLIC_DESTINATION = raw.ALLOW_PUBLIC_DESTINATION === 'true';
  return p;
}

/**
 * Validate a GitHub `owner/name` repository slug, rejecting path-traversal
 * segments and invalid GitHub owner/repository syntax.
 *
 * @param {string} repo Repository slug from `REPO`.
 * @returns {void}
 */
function validateRepo_(repo) {
  var parts = String(repo).split('/');
  if (parts.length !== 2) {
    throw new Error('REPO must be owner/name');
  }
  var owner = parts[0];
  var name = parts[1];
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner) || owner.indexOf('--') >= 0) {
    throw new Error('REPO must be owner/name with a valid GitHub owner');
  }
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name) || name === '.' || name === '..') {
    throw new Error('REPO must be owner/name with a valid GitHub repository name');
  }
}

/**
 * Validate a target branch name against static default-branch names and
 * `git check-ref-format --branch` rules.
 *
 * @param {string} branch Branch name configured in `BRANCH`.
 * @returns {void}
 */
function validateBranch_(branch) {
  if (typeof branch !== 'string' || !branch) {
    throw new Error('BRANCH is not a valid Git branch name: ' + branch);
  }
  if (branch === 'main' || branch === 'master') {
    throw new Error('BRANCH must not be the default branch');
  }
  if (branch === 'HEAD' ||
      branch.charAt(0) === '-' ||
      branch.charAt(0) === '/' || branch.charAt(branch.length - 1) === '/' ||
      branch.charAt(branch.length - 1) === '.' ||
      branch.indexOf('..') >= 0 || branch.indexOf('//') >= 0 ||
      branch.indexOf('@{') >= 0 || /[\s~^:?*[\\\x00-\x1f\x7f]/.test(branch)) {
    throw new Error('BRANCH is not a valid Git branch name: ' + branch);
  }
  var segments = branch.split('/');
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    if (!seg || seg.charAt(0) === '.' || /\.lock$/.test(seg)) {
      throw new Error('BRANCH is not a valid Git branch name: ' + branch);
    }
  }
}

/**
 * Normalize and validate `OUTPUT_PREFIX`, defaulting to `aistudio/`.
 *
 * @param {string|undefined|null} rawPrefix Optional raw prefix value.
 * @returns {string} Validated relative directory prefix ending with `/`.
 */
function normalizePrefix_(rawPrefix) {
  if (rawPrefix === undefined || rawPrefix === null) return DEFAULT_OUTPUT_PREFIX;
  var s = String(rawPrefix).trim();
  if (!s) return DEFAULT_OUTPUT_PREFIX;
  if (s.charAt(0) === '/' || s.indexOf('\\') >= 0 || /[\x00-\x1f\x7f]/.test(s)) {
    throw new Error('OUTPUT_PREFIX must be a relative path without leading slash or backslashes');
  }
  var trimmed = s.replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('OUTPUT_PREFIX must be a non-empty relative path');
  }
  var segments = trimmed.split('/');
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    if (!seg || !seg.trim() || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw new Error('OUTPUT_PREFIX contains an invalid path segment: ' + rawPrefix);
    }
  }
  return trimmed + '/';
}

/**
 * List what forbids copying to this repository, from the GitHub repository response.
 * The preview shows every entry; a run stops at the first.
 *
 * @param {{REPO: string, BRANCH: string, ALLOW_PUBLIC_DESTINATION: boolean}} c Script config.
 * @param {Object|null} repository Parsed `GET /repos/{owner}/{repo}` response.
 * @returns {string[]} One message per problem.
 */
function destinationProblems_(c, repository) {
  var defaultBranch = repository && repository.default_branch;
  if (!defaultBranch) return ['Could not determine default branch for ' + c.REPO];
  var problems = [];
  if (c.BRANCH === defaultBranch) {
    problems.push('BRANCH (' + c.BRANCH + ') must not be the default branch (' + defaultBranch + ')');
  }
  if (typeof repository.private !== 'boolean') {
    problems.push('Could not determine repository visibility for ' + c.REPO);
  } else if (!repository.private && !c.ALLOW_PUBLIC_DESTINATION) {
    problems.push('Public repository requires the script property ALLOW_PUBLIC_DESTINATION=true: ' + c.REPO);
  }
  return problems;
}

function branchRefUrl_(c, branch) {
  return API + '/repos/' + c.REPO + '/git/ref/heads/' + encodePath_(branch);
}

/**
 * Find the commit a run starts from: the head of `c.BRANCH`, or of the default branch when
 * `c.BRANCH` does not exist yet. Only reads.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string}} c Script config.
 * @param {string} defaultBranch Name of the repository's default branch.
 * @returns {{exists: boolean, headCommitSha: string}} Whether `c.BRANCH` exists, and the commit SHA.
 */
function findBranch_(c, defaultBranch) {
  var existing = gh_(c, 'get', branchRefUrl_(c, c.BRANCH), null, [200, 404, 409]);
  if (existing.code === 200) return {exists: true, headCommitSha: refSha_(c, existing)};
  var baseRef = existing.code === 409 ? existing
    : gh_(c, 'get', branchRefUrl_(c, defaultBranch), null, [200, 404, 409]);
  if (baseRef.code !== 200 || !baseRef.json || !baseRef.json.object || !baseRef.json.object.sha) {
    throw new Error('Default branch ' + defaultBranch + ' has no commits yet; initialize the repository first');
  }
  return {exists: false, headCommitSha: baseRef.json.object.sha};
}

function refSha_(c, res) {
  var sha = res.json && res.json.object && res.json.object.sha;
  if (!sha) throw new Error('Branch ref response missing commit SHA for ' + c.BRANCH);
  return sha;
}

/**
 * Verify destination visibility and that `c.BRANCH` is not the default branch. Every run does this
 * before anything else, whatever it remembers about the branch.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, ALLOW_PUBLIC_DESTINATION: boolean}} c Script config.
 * @returns {string} Name of the repository's default branch.
 */
function checkDestination_(c) {
  var repository = gh_(c, 'get', API + '/repos/' + c.REPO, null, [200]).json;
  var problems = destinationProblems_(c, repository);
  if (problems.length) throw new Error(problems[0]);
  return repository.default_branch;
}

// Identifies what a branch check was made for. With other settings or another token the old answer is
// not used: a new token may see the repository without being allowed to read its files.
function branchCheckId_(c) {
  return hex_(Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, Utilities.newBlob(JSON.stringify([syncStateKey_(c), c.GITHUB_TOKEN])).getBytes()
  ));
}

/**
 * Tell whether the branch was found so recently, with the same settings, that a run without a file
 * to copy need not ask GitHub for it.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, FOLDER_ID: string, OUTPUT_PREFIX: string}} c Script config.
 * @param {string|null|undefined} saved Value of the script property `BRANCH_CHECK`.
 * @returns {boolean} Whether the last check still counts.
 */
function branchCheckIsRecent_(c, saved) {
  var check;
  try {
    check = JSON.parse(saved || 'null');
  } catch (ignored) {
    // An unreadable note only costs the two requests that it was meant to save.
    return false;
  }
  if (!check || typeof check.at !== 'number' || check.id !== branchCheckId_(c)) return false;
  var age = Date.now() - check.at;
  return age >= 0 && age < BRANCH_CHECK_FOR_MS;
}

function saveBranchCheck_(c, props) {
  try {
    props.setProperty(BRANCH_CHECK_KEY, JSON.stringify({id: branchCheckId_(c), at: Date.now()}));
  } catch (ignored) {
    // Without the note the next run checks the branch again.
  }
}

function forgetBranchCheck_(props) {
  try {
    if (props.getProperty(BRANCH_CHECK_KEY) !== null) props.deleteProperty(BRANCH_CHECK_KEY);
  } catch (ignored) {
    // The GitHub error that led here matters more. The note runs out by itself within the hour.
  }
}

/**
 * Verify destination visibility and that `c.BRANCH` is not the default branch,
 * create the branch from the default branch if missing, and return its HEAD SHA.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, ALLOW_PUBLIC_DESTINATION: boolean}} c Script config.
 * @returns {{defaultBranch: string, headCommitSha: string, created: boolean}} Branch metadata.
 */
function ensureBranch_(c) {
  var defaultBranch = checkDestination_(c);
  var found = findBranch_(c, defaultBranch);
  if (found.exists) return {defaultBranch: defaultBranch, headCommitSha: found.headCommitSha, created: false};

  var createdRef = gh_(c, 'post', API + '/repos/' + c.REPO + '/git/refs', {
    ref: 'refs/heads/' + c.BRANCH,
    sha: found.headCommitSha
  }, [201, 422]);
  if (createdRef.code === 422) {
    // Someone else may have created the branch since the lookup above; use it.
    var raced = gh_(c, 'get', branchRefUrl_(c, c.BRANCH), null, [200, 404]);
    if (raced.code === 200) return {defaultBranch: defaultBranch, headCommitSha: refSha_(c, raced), created: false};
    throw new Error('GitHub refused to create branch ' + c.BRANCH + ' (HTTP 422)');
  }
  return {defaultBranch: defaultBranch, headCommitSha: found.headCommitSha, created: true};
}

/**
 * Load the current branch tree and build an in-memory index of blob SHAs by path
 * and by Google Drive file ID. Uses the Git Trees API so files over 1 MiB can be
 * checked without calling the Contents API.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, OUTPUT_PREFIX: string}} c Script config.
 * @param {string} headCommitSha Current commit SHA at the tip of `c.BRANCH`.
 * @returns {{headCommitSha: string|null, headTreeSha: string|null, byPath: Object<string, string>, byDriveId: Object<string, string[]>}}
 *   Mutable branch state used across files within one sync run.
 */
function loadBranchState_(c, headCommitSha) {
  var state = {
    headCommitSha: headCommitSha,
    headTreeSha: null,
    byPath: Object.create(null),
    byDriveId: Object.create(null)
  };
  var treeRes = gh_(
    c,
    'get',
    API + '/repos/' + c.REPO + '/git/trees/' + encodeURIComponent(headCommitSha) + '?recursive=1',
    null,
    [200]
  );
  if (!treeRes.json || typeof treeRes.json !== 'object' || Array.isArray(treeRes.json)) {
    throw new Error('GitHub GET /git/trees response is not a valid JSON object');
  }
  var body = treeRes.json;
  state.headTreeSha = body.sha || null;

  var entries;
  if (body.truncated) {
    if (!state.headTreeSha) {
      throw new Error('GitHub GET /git/trees response is truncated and missing root tree sha');
    }
    entries = loadSubtreeEntries_(c, state.headTreeSha, c.OUTPUT_PREFIX);
  } else {
    if (!Array.isArray(body.tree)) {
      throw new Error('GitHub GET /git/trees response missing tree array');
    }
    entries = body.tree;
  }
  indexTreeEntries_(state, entries, c.OUTPUT_PREFIX);
  return state;
}

/**
 * Fetch a non-recursive Git tree and validate that the response is complete.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string}} c Script config.
 * @param {string} treeSha Git tree SHA to fetch.
 * @param {string} label Human-readable path label for error messages.
 * @returns {Array<{path: string, type: string, sha: string}>} Tree entries.
 */
function fetchTreeEntries_(c, treeSha, label) {
  var res = gh_(c, 'get', API + '/repos/' + c.REPO + '/git/trees/' + encodeURIComponent(treeSha), null, [200]);
  if (!res.json || typeof res.json !== 'object' || Array.isArray(res.json) || !Array.isArray(res.json.tree)) {
    throw new Error('GitHub GET /git/trees (' + label + ') response missing tree array');
  }
  if (res.json.truncated) {
    throw new Error('GitHub Git tree for ' + label + ' is truncated; cannot build a complete file index');
  }
  return res.json.tree;
}

/**
 * Walk the non-recursive Git tree down to `<prefix>chats/` and `<prefix>pastes/`
 * when a repository is large enough that `recursive=1` truncates.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string}} c Script config.
 * @param {string} rootTreeSha Root tree SHA of the branch HEAD.
 * @param {string} prefix Normalized output prefix ending with `/`.
 * @returns {Array<{path: string, type: string, sha: string}>} Tree entries under `<prefix>chats/` and `<prefix>pastes/`.
 */
function loadSubtreeEntries_(c, rootTreeSha, prefix) {
  var segments = prefix.replace(/\/+$/, '').split('/');
  var curSha = rootTreeSha;
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    var dirEntries = fetchTreeEntries_(c, curSha, segments.slice(0, i).join('/') || '/');
    var found = null;
    for (var k = 0; k < dirEntries.length; k++) {
      if (dirEntries[k].path === seg && dirEntries[k].type === 'tree') {
        found = dirEntries[k].sha;
        break;
      }
    }
    if (!found) return [];
    curSha = found;
  }

  var prefixEntries = fetchTreeEntries_(c, curSha, prefix);
  var out = [];
  ['chats', 'pastes'].forEach(function (sub) {
    var subSha = null;
    for (var m = 0; m < prefixEntries.length; m++) {
      if (prefixEntries[m].path === sub && prefixEntries[m].type === 'tree') {
        subSha = prefixEntries[m].sha;
        break;
      }
    }
    if (!subSha) return;
    var subEntries = fetchTreeEntries_(c, subSha, prefix + sub + '/');
    subEntries.forEach(function (entry) {
      if (entry.type === 'blob') {
        out.push({
          path: prefix + sub + '/' + entry.path,
          type: 'blob',
          sha: entry.sha
        });
      }
    });
  });
  return out;
}

/**
 * Populate `state.byPath` and `state.byDriveId` from Git tree entries.
 *
 * @param {{byPath: Object<string, string>, byDriveId: Object<string, string[]>}} state Mutable branch state.
 * @param {Array<{path: string, type: string, sha: string}>} entries Git tree entries.
 * @param {string} prefix Normalized output prefix ending with `/`.
 * @returns {void}
 */
function indexTreeEntries_(state, entries, prefix) {
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i];
    if (!entry || entry.type !== 'blob' || !entry.path || !entry.sha) continue;
    state.byPath[entry.path] = entry.sha;
    var driveId = parseDriveIdFromPath_(entry.path, prefix);
    if (driveId) {
      if (!state.byDriveId[driveId]) state.byDriveId[driveId] = [];
      if (state.byDriveId[driveId].indexOf(entry.path) < 0) {
        state.byDriveId[driveId].push(entry.path);
      }
    }
  }
}

/**
 * Extract the Google Drive file ID from a managed output path, or `null` if the
 * path is not managed by this script.
 *
 * @param {string} path Repository-relative path.
 * @param {string} prefix Normalized output prefix ending with `/`.
 * @returns {string|null} Drive file ID, or `null` when the path does not match.
 */
function parseDriveIdFromPath_(path, prefix) {
  var chatsDir = prefix + 'chats/';
  var pastesDir = prefix + 'pastes/';
  var fileName;
  if (path.indexOf(chatsDir) === 0) {
    fileName = path.slice(chatsDir.length);
    if (fileName.indexOf('/') >= 0) return null;
    if (/\.json$/.test(fileName)) {
      fileName = fileName.slice(0, -5);
    } else if (/\.md$/.test(fileName)) {
      fileName = fileName.slice(0, -3);
    } else {
      return null;
    }
  } else if (path.indexOf(pastesDir) === 0) {
    fileName = path.slice(pastesDir.length);
    if (fileName.indexOf('/') >= 0) return null;
    if (/\.txt$/.test(fileName)) {
      fileName = fileName.slice(0, -4);
    } else {
      return null;
    }
  } else {
    return null;
  }

  var sep = fileName.indexOf('--');
  if (sep <= 0) return null;
  var id = fileName.slice(sep + 2);
  return id || null;
}

/**
 * Validate a Google Drive file ID before interpolating it into repository paths.
 *
 * @param {string} id Drive file ID.
 * @returns {void}
 */
function validateDriveId_(id) {
  if (typeof id !== 'string' || !id || id === '.' ||
      id.indexOf('..') >= 0 || id.indexOf('/') >= 0 || id.indexOf('\\') >= 0 ||
      /[\s\x00-\x1f\x7f]/.test(id)) {
    throw new Error('Invalid Drive file ID: ' + String(id));
  }
}

/**
 * Normalize a Drive file title for single-line Markdown headings and Git commit messages.
 *
 * @param {string|null|undefined} title Raw Drive file title.
 * @returns {string} Single-line title, or `"untitled"` when empty.
 */
function sanitizeTitle_(title) {
  if (title === null || title === undefined) return 'untitled';
  var clean = String(title).replace(/[\r\n]+/g, ' ').trim();
  return clean || 'untitled';
}

/**
 * Reload the branch HEAD SHA and tree index in place on `state` after a mid-run
 * external commit causes an HTTP 409 or 422 conflict.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, OUTPUT_PREFIX: string}} c Script config.
 * @param {{headCommitSha: string|null, headTreeSha: string|null, byPath: Object<string, string>, byDriveId: Object<string, string[]>}} state
 *   Mutable branch state to refresh.
 * @returns {void}
 */
function refreshBranchState_(c, state) {
  var refRes = gh_(c, 'get', API + '/repos/' + c.REPO + '/git/ref/heads/' + encodePath_(c.BRANCH), null, [200, 404]);
  if (refRes.code === 404) {
    var missing = new Error('Branch ' + c.BRANCH + ' no longer exists; the next run creates it again');
    missing.branchMissing = true;
    throw missing;
  }
  var headSha = refRes.json && refRes.json.object && refRes.json.object.sha;
  if (!headSha) {
    throw new Error('Could not resolve HEAD commit SHA for branch ' + c.BRANCH);
  }
  var fresh = loadBranchState_(c, headSha);
  state.headCommitSha = fresh.headCommitSha;
  state.headTreeSha = fresh.headTreeSha;
  state.byPath = fresh.byPath;
  state.byDriveId = fresh.byDriveId;
}

/**
 * Copy, update, or rename one Google Drive file on the target GitHub branch,
 * refreshing branch state and retrying once if an external commit caused an
 * HTTP 409 or 422 conflict mid-run.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, OUTPUT_PREFIX: string}} c Script config.
 * @param {{getId: function(): string, getName: function(): string, getMimeType: function(): string, getLastUpdated: function(): Date, getBlob: function(): {getBytes: function(): number[]}}} f
 *   Drive file object.
 * @param {{headCommitSha: string|null, headTreeSha: string|null, byPath: Object<string, string>, byDriveId: Object<string, string[]>}} state
 *   Mutable branch state.
 * @returns {{added: number, updated: number, removed: number}} Committed path counts.
 */
function copyFile_(c, f, state) {
  try {
    refreshHead_(c, state);
    return copyFileOnce_(c, f, state);
  } catch (err) {
    if (err && (err.statusCode === 409 || err.statusCode === 422)) {
      refreshBranchState_(c, state);
      return copyFileOnce_(c, f, state);
    }
    throw err;
  }
}

/**
 * Single attempt to copy, update, or rename one Google Drive file on `c.BRANCH`.
 * Uses the Git Data API atomically for multi-file commits (such as chat `.json` + `.md`),
 * files exceeding the 1 MiB Contents API ceiling, and renames with stale paths;
 * uses `PUT /contents/` for single-file updates up to 1 MiB.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, OUTPUT_PREFIX: string}} c Script config.
 * @param {{getId: function(): string, getName: function(): string, getMimeType: function(): string, getLastUpdated: function(): Date, getBlob: function(): {getBytes: function(): number[]}}} f
 *   Drive file object.
 * @param {{headCommitSha: string|null, headTreeSha: string|null, byPath: Object<string, string>, byDriveId: Object<string, string[]>}} state
 *   Mutable branch state.
 * @returns {{added: number, updated: number, removed: number}} Committed path counts.
 */
function copyFileOnce_(c, f, state) {
  var id = f.getId();
  validateDriveId_(id);
  var title = f.getName();
  var safeTitle = sanitizeTitle_(title);
  var name = slug_(title) + '--' + id;
  var bytes = f.getBlob().getBytes();
  var modified = f.getLastUpdated().toISOString();
  var note = ' (Drive ' + id + ', modified ' + modified + ')';
  var isChat = f.getMimeType() === PROMPT_TYPE;

  var desired;
  if (!isChat) {
    desired = [{
      path: c.OUTPUT_PREFIX + 'pastes/' + name + '.txt',
      bytes: bytes,
      message: LOG_PREFIX + ': paste ' + safeTitle + note
    }];
  } else {
    var md = render_(f, bytes, name, modified, c.OUTPUT_PREFIX);
    desired = [
      {
        path: c.OUTPUT_PREFIX + 'chats/' + name + '.json',
        bytes: bytes,
        message: LOG_PREFIX + ': chat ' + safeTitle + note
      },
      {
        path: c.OUTPUT_PREFIX + 'chats/' + name + '.md',
        bytes: Utilities.newBlob(md).getBytes(),
        message: LOG_PREFIX + ': text of ' + safeTitle + note
      }
    ];
  }

  var desiredMap = Object.create(null);
  desired.forEach(function (item) {
    item.sha = blobSha_(item.bytes);
    desiredMap[item.path] = true;
  });

  var existingPaths = (state.byDriveId[id] || []).slice();
  var stalePaths = existingPaths.filter(function (p) { return !desiredMap[p]; });

  var changedItems = desired.filter(function (item) {
    return state.byPath[item.path] !== item.sha;
  });

  var counts = {
    added: changedItems.filter(function (item) { return !state.byPath[item.path]; }).length,
    updated: changedItems.filter(function (item) { return !!state.byPath[item.path]; }).length,
    removed: stalePaths.length
  };
  if (stalePaths.length === 0 && changedItems.length === 0) return counts;

  var needsGitDataApi = stalePaths.length > 0 ||
    changedItems.length > 1 ||
    changedItems.some(function (item) {
      return item.bytes.length > CONTENTS_API_LIMIT_BYTES;
    });

  if (needsGitDataApi) {
    var existingShaPool = Object.create(null);
    existingPaths.forEach(function (p) {
      if (state.byPath[p]) existingShaPool[state.byPath[p]] = true;
    });

    var treeItems = [];
    stalePaths.forEach(function (oldPath) {
      treeItems.push({path: oldPath, mode: '100644', type: 'blob', sha: null});
    });

    var updatedPaths = [];
    changedItems.forEach(function (item) {
      var targetSha = existingShaPool[item.sha] ? item.sha : createBlob_(c, item.bytes);
      treeItems.push({path: item.path, mode: '100644', type: 'blob', sha: targetSha});
      updatedPaths.push({path: item.path, sha: targetSha});
    });

    var action = stalePaths.length > 0
      ? (isChat ? 'rename chat ' : 'rename paste ')
      : (isChat ? 'chat ' : 'paste ');
    commitTreeChanges_(c, state, treeItems, LOG_PREFIX + ': ' + action + safeTitle + note);

    stalePaths.forEach(function (oldPath) {
      delete state.byPath[oldPath];
    });
    updatedPaths.forEach(function (u) {
      state.byPath[u.path] = u.sha;
    });
    state.byDriveId[id] = desired.map(function (item) { return item.path; });

    return counts;
  }

  var item = changedItems[0];
  put_(c, item.path, item.bytes, item.message, state);
  if (state.byDriveId) {
    state.byDriveId[id] = desired.map(function (entry) { return entry.path; });
  }
  return counts;
}

/**
 * Render a Drive `.prompt` record as deterministic Markdown.
 * Thoughts are excluded; the record path and SHA-256 hash are included.
 * Images and raw HTML are escaped, so opening the file loads nothing from outside.
 * Unknown or non-JSON shapes fall back to a short note.
 *
 * @param {{getId: function(): string, getName: function(): string}} f Drive file object.
 * @param {number[]} bytes Signed byte array of the raw `.prompt` file.
 * @param {string} name File stem `<slug>--<drive-id>`.
 * @param {string} modified ISO-8601 UTC last-modified timestamp from Drive.
 * @param {string} [prefix] Optional output prefix ending with `/` (defaults to `aistudio/`).
 * @returns {string} Rendered Markdown text ending with a newline.
 */
function render_(f, bytes, name, modified, prefix) {
  var outPrefix = prefix || DEFAULT_OUTPUT_PREFIX;
  var out = [
    '# Drive chat: ' + sanitizeTitle_(f.getName()),
    '',
    // No wall-clock copy time here: output must be deterministic so unchanged chats are not re-committed.
    '- Drive file ' + f.getId() + ', modified ' + modified + ', copied by ' + LOG_PREFIX,
    '- Record: ' + outPrefix + 'chats/' + name + '.json, SHA-256 ' + hex_(Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256, bytes
    )) + ', ' + bytes.length + ' bytes'
  ];
  var doc;
  try {
    doc = JSON.parse(Utilities.newBlob(bytes).getDataAsString('UTF-8'));
  } catch (e) {
    return escapeMarkdown_(out.concat(['', 'The record is not JSON; see the .json file.']).join('\n')) + '\n';
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return escapeMarkdown_(out.concat(['', 'No turns found in this record; see the .json file.']).join('\n')) + '\n';
  }
  var rs = (doc.runSettings && typeof doc.runSettings === 'object' && !Array.isArray(doc.runSettings))
    ? doc.runSettings
    : {};
  if (rs.model) {
    out.push(
      '- Model ' + rs.model +
      (rs.thinkingBudget != null ? ', thinking budget ' + rs.thinkingBudget : '') +
      (rs.temperature != null ? ', temperature ' + rs.temperature : '')
    );
  }
  var siObj = (doc.systemInstruction && typeof doc.systemInstruction === 'object') ? doc.systemInstruction : null;
  var si = siObj && ((typeof siObj.text === 'string' && siObj.text) || partsText_(siObj.parts));
  if (si) out.push('', '## System instruction', '', si);

  var chunks = (doc.chunkedPrompt && typeof doc.chunkedPrompt === 'object' && Array.isArray(doc.chunkedPrompt.chunks))
    ? doc.chunkedPrompt.chunks
    : [];
  var turns = [];
  chunks.forEach(function (ch) {
    if (!ch || typeof ch !== 'object' || ch.isThought) return;
    var text = (typeof ch.text === 'string' && ch.text) || partsText_(ch.parts) || '';
    if (ch.driveDocument && typeof ch.driveDocument === 'object' && ch.driveDocument.id) {
      text = (text ? text + '\n\n' : '') + '[attached Drive file ' + ch.driveDocument.id + ']';
    }
    if (ch.driveImage && typeof ch.driveImage === 'object' && ch.driveImage.id) {
      text = (text ? text + '\n\n' : '') + '[attached Drive image ' + ch.driveImage.id + ']';
    }
    if (!text) return;
    var role = (typeof ch.role === 'string' && ch.role) ? ch.role : 'unknown';
    var hasTokens = typeof ch.tokenCount === 'number' && isFinite(ch.tokenCount);
    var last = turns.length > 0 ? turns[turns.length - 1] : null;
    if (!last || last.role !== role) {
      turns.push({
        role: role,
        texts: [text],
        hasTokens: hasTokens,
        tokens: hasTokens ? ch.tokenCount : 0
      });
    } else {
      last.texts.push(text);
      if (hasTokens) {
        last.hasTokens = true;
        last.tokens += ch.tokenCount;
      }
    }
  });
  if (!turns.length) {
    out.push('', 'No turns found in this record; see the .json file.');
  } else {
    for (var t = 0; t < turns.length; t++) {
      var tr = turns[t];
      var tokenNote = tr.hasTokens ? ' (' + tr.tokens + ' tokens)' : '';
      out.push('', '## Turn ' + (t + 1) + ', ' + tr.role + tokenNote, '');
      for (var p = 0; p < tr.texts.length; p++) {
        if (p > 0) out.push('');
        out.push(tr.texts[p]);
      }
    }
  }
  return escapeMarkdown_(out.join('\n')) + '\n';
}

/**
 * Make images and raw HTML in rendered Markdown inert, so that opening the file
 * does not request anything from an outside server.
 *
 * Works on the whole file, because a code fence left open in one turn runs into
 * the next one. Fenced code is copied as written. A fence that is not certain to
 * be one is escaped as well, so it cannot hide a live image.
 *
 * @param {string} text Markdown text.
 * @returns {string} The text with images and raw HTML escaped outside fenced code.
 */
function escapeMarkdown_(text) {
  var lines = text.split(/\r\n?|\n/);
  var out = [];
  var i = 0;
  while (i < lines.length) {
    var block = fenceBlock_(lines, i);
    // Four or more spaces are a fence only inside a list, so that code is escaped too.
    var asWritten = block.isFence && !/^ {4}/.test(lines[i]);
    for (; i < block.end; i++) {
      var line = lines[i];
      if (!asWritten) line = line.replace(/!\[/g, '\\!\\[').replace(/</g, '&lt;');
      if (!block.isFence) line = line.replace(/`{3,}|~{3,}/g, escapeEachCharacter_);
      out.push(line);
    }
  }
  return out.join('\n');
}

/**
 * Put a backslash before every character of a run of backticks or tildes.
 *
 * @param {string} run Backticks or tildes.
 * @returns {string} Escaped run.
 */
function escapeEachCharacter_(run) {
  return run.replace(/./g, '\\$&');
}

/**
 * Read the code fence that opens at `start`. Only a clear fence counts: the
 * closing line has the same indentation, and no line in between has less.
 *
 * @param {string[]} lines Markdown lines.
 * @param {number} start Index of the possible opening line.
 * @returns {{end: number, isFence: boolean}} Index after the last line read, and
 *   whether those lines are a clear fence.
 */
function fenceBlock_(lines, start) {
  var open = /^( *)(`{3,}(?=[^`]*$)|~{3,})/.exec(lines[start]);
  if (!open) return { end: start + 1, isFence: false };
  for (var i = start + 1; i < lines.length; i++) {
    var close = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
    if (close && close[2].charAt(0) === open[2].charAt(0) && close[2].length >= open[2].length) {
      return close[1] === open[1] ? { end: i + 1, isFence: true } : { end: i, isFence: false };
    }
    if (/[^ \t]/.test(lines[i]) && lines[i].indexOf(open[1]) !== 0) return { end: i, isFence: false };
  }
  return { end: i, isFence: false };
}

/**
 * Join non-thought text segments from a `parts` array.
 *
 * @param {Array<{text?: string, thought?: boolean}>|undefined} parts Chunk or instruction parts.
 * @returns {string} Concatenated non-thought text.
 */
function partsText_(parts) {
  if (!Array.isArray(parts) || !parts.length) return '';
  return parts
    .filter(function (p) { return p && typeof p === 'object' && !p.thought && typeof p.text === 'string'; })
    .map(function (p) { return p.text; })
    .join('');
}

/**
 * Write one file to the target branch unless the identical Git blob is already
 * present. Existing blob SHAs are resolved from `state` (loaded via the Git Trees
 * API) rather than `GET /contents/`, and files larger than 1 MiB are written
 * through the Git Blobs/Trees/Commits API.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, OUTPUT_PREFIX?: string}} c Script config.
 * @param {string} path Repository-relative path.
 * @param {number[]} bytes Signed byte array to write.
 * @param {string} message Git commit message.
 * @param {{headCommitSha: string|null, headTreeSha: string|null, byPath: Object<string, string>, byDriveId: Object<string, string[]>}} [state]
 *   Optional branch state; loaded on demand when omitted.
 * @returns {number} `1` if a commit was created, `0` if skipped because content matched.
 */
function put_(c, path, bytes, message, state) {
  var st = state;
  if (!st) {
    var branchInfo = ensureBranch_(c);
    st = loadBranchState_(c, branchInfo.headCommitSha);
  }
  refreshHead_(c, st);
  var existingSha = st.byPath[path] || null;
  var newSha = blobSha_(bytes);
  if (existingSha && existingSha === newSha) return 0;

  if (bytes.length > CONTENTS_API_LIMIT_BYTES) {
    var blobSha = createBlob_(c, bytes);
    commitTreeChanges_(c, st, [{path: path, mode: '100644', type: 'blob', sha: blobSha}], message);
    invalidateBranchState_(st);
    return 1;
  }

  var url = API + '/repos/' + c.REPO + '/contents/' + encodePath_(path);
  var body = {message: message, content: Utilities.base64Encode(bytes), branch: c.BRANCH};
  if (existingSha) body.sha = existingSha;
  var result = gh_(c, 'put', url, body, [200, 201], true).json;
  var commit = result && result.commit;
  // Contents may commit on top of another writer's changes to unrelated paths.
  if (commit && commit.sha && commit.tree && commit.tree.sha &&
      Array.isArray(commit.parents) && commit.parents.length === 1 &&
      commit.parents[0] && commit.parents[0].sha === st.headCommitSha &&
      result.content && result.content.sha) {
    st.headCommitSha = commit.sha;
    st.headTreeSha = commit.tree.sha;
    st.byPath[path] = result.content.sha;
  } else {
    invalidateBranchState_(st);
  }
  return 1;
}

/**
 * Create a Git blob on GitHub via the Git Blobs API.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string}} c Script config.
 * @param {number[]} bytes Signed byte array.
 * @returns {string} Created Git blob SHA.
 */
function createBlob_(c, bytes) {
  var res = gh_(c, 'post', API + '/repos/' + c.REPO + '/git/blobs', {
    content: Utilities.base64Encode(bytes),
    encoding: 'base64'
  }, [201]);
  if (!res.json || !res.json.sha) {
    throw new Error('GitHub POST /git/blobs response missing sha');
  }
  return res.json.sha;
}

// Only a failed GitHub request can mean that the branch moved under this run.
// Drive errors, local errors, time-budget stops, rate limits and auth or
// validation answers (400, 401, 403) leave the loaded tree accurate.
function branchMayHaveChanged_(err) {
  if (!err || !err.githubRequest || err.rateLimited) return false;
  return [400, 401, 403].indexOf(err.statusCode) < 0;
}

function invalidateBranchState_(state) {
  state.headCommitSha = null;
  state.headTreeSha = null;
  state.byPath = null;
  state.byDriveId = null;
}

function refreshHead_(c, state) {
  if (!state.headCommitSha || !state.headTreeSha) refreshBranchState_(c, state);
  if (!state.headTreeSha) throw new Error('GitHub tree response missing root SHA');
}

/**
 * Apply one or more blob additions, updates, or deletions (`sha: null`) as a single
 * commit on `c.BRANCH` using the Git Trees, Commits, and Refs APIs.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string}} c Script config.
 * @param {{headCommitSha: string|null, headTreeSha: string|null}} state Mutable branch state.
 * @param {Array<{path: string, mode: string, type: string, sha: string|null}>} treeItems Git tree updates.
 * @param {string} message Commit message.
 * @returns {string} New commit SHA.
 */
function commitTreeChanges_(c, state, treeItems, message) {
  if (!state.headCommitSha || !state.headTreeSha) throw new Error('Git tree plan has no known base revision');
  var treeRes = gh_(c, 'post', API + '/repos/' + c.REPO + '/git/trees', {
    base_tree: state.headTreeSha,
    tree: treeItems
  }, [201]);
  var newTreeSha = treeRes.json && treeRes.json.sha;
  if (!newTreeSha) throw new Error('GitHub POST /git/trees response missing sha');

  var commitRes = gh_(c, 'post', API + '/repos/' + c.REPO + '/git/commits', {
    message: message,
    tree: newTreeSha,
    parents: [state.headCommitSha]
  }, [201]);
  var newCommitSha = commitRes.json && commitRes.json.sha;
  if (!newCommitSha) throw new Error('GitHub POST /git/commits response missing sha');

  gh_(c, 'patch', API + '/repos/' + c.REPO + '/git/refs/heads/' + encodePath_(c.BRANCH), {
    sha: newCommitSha,
    force: false
  }, [200], true);

  state.headCommitSha = newCommitSha;
  state.headTreeSha = newTreeSha;
  return newCommitSha;
}

/**
 * Make an error or value safe to log: remove the configured token (plain and
 * URL-encoded), common credential shapes, URL user info and long opaque strings
 * (Git SHAs are kept), replace control characters and cut to 200 characters.
 *
 * @param {*} value Error or value to describe.
 * @param {string=} token Configured GitHub token.
 * @returns {string} Redacted one-line text.
 */
function redactError_(value, token) {
  var message = value && value.message ? String(value.message) : String(value);
  if (token) {
    var forms = [String(token)];
    try {
      forms.push(encodeURIComponent(String(token)));
    } catch (ignored) {
      // A lone surrogate cannot be encoded; the plain form is still removed.
    }
    forms.forEach(function (form) {
      if (form) message = message.split(form).join('[redacted]');
    });
  }
  return message
    .replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/gi, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s'",;]+/gi, '[redacted]')
    .replace(/\btoken\s+[A-Za-z0-9_.-]{20,}/gi, '[redacted]')
    .replace(/\b(authorization|x-access-token|access_token|token|password|secret)(["']?\s*[:=]\s*["']?)[^\s'",;&]+/gi,
      '$1$2[redacted]')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[redacted]@')
    .replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, function (match) {
      return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(match) ? match : '[redacted]';
    })
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .slice(0, 200);
}

function assertTimeRemaining_(c) {
  if (outOfTime_(c)) throw timeBudgetError_();
}

function timeBudgetError_() {
  var err = new Error('Sync time budget reached');
  err.budgetExceeded = true;
  return err;
}

/**
 * Perform an authenticated GitHub REST API request and validate the HTTP status.
 *
 * @param {{GITHUB_TOKEN: string, readOnly: boolean=}} c Script config; `readOnly` allows only `get`.
 * @param {string} method HTTP method in lowercase (`get`, `post`, `put`, `patch`).
 * @param {string} url Full GitHub API URL.
 * @param {Object|null} body Optional JSON request body.
 * @param {number[]} ok Accepted HTTP status codes.
 * @param {boolean=} publishesCommit Whether this call publishes the changes on the branch.
 * @returns {{code: number, json: Object|null}} Parsed response status and JSON body.
 */
function gh_(c, method, url, body, ok, publishesCommit) {
  assertTimeRemaining_(c);
  if (!url.startsWith(API + '/')) throw new Error('Refusing GitHub credentials outside the API origin');
  if (c.readOnly && method !== 'get') throw new Error('Refusing a GitHub write during a preview');
  var opt = {
    followRedirects: false,
    method: method,
    muteHttpExceptions: true,
    headers: {
      Authorization: 'Bearer ' + c.GITHUB_TOKEN,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }
  };
  if (body) {
    opt.contentType = 'application/json';
    opt.payload = JSON.stringify(body);
  }
  opt.timeoutSeconds = GITHUB_TIMEOUT_SEC;
  if (c.deadline !== undefined) {
    var reserveMs = CHECKPOINT_RESERVE_MS + (publishesCommit ? 0 : PUBLISH_RESERVE_MS);
    var seconds = Math.floor((c.deadline - Date.now() - reserveMs) / 1000);
    if (seconds < 1) throw timeBudgetError_();
    opt.timeoutSeconds = Math.min(seconds, GITHUB_TIMEOUT_SEC);
  }
  var r;
  try {
    r = UrlFetchApp.fetch(url, opt);
  } catch (fetchErr) {
    if (fetchErr && typeof fetchErr === 'object') fetchErr.githubRequest = true;
    throw fetchErr;
  }
  var code = r.getResponseCode();
  if (ok.indexOf(code) < 0) {
    var errorBody = r.getContentText();
    var err = new Error(
      'GitHub ' + method.toUpperCase() + ' ' + url.split('?')[0] +
      ': HTTP ' + code + ' ' + redactError_(errorBody, c.GITHUB_TOKEN)
    );
    err.statusCode = code;
    err.githubRequest = true;
    var wait = rateLimitWaitMs_(code, r, errorBody);
    if (wait !== null) {
      err.rateLimited = true;
      err.retryAfterMs = wait;
      if (!c.readOnly) pauseGitHub_(wait);
    }
    throw err;
  }
  var json;
  try {
    json = JSON.parse(r.getContentText());
  } catch (e) {
    json = null;
  }
  return {code: code, json: json};
}

/**
 * Decide whether a failed GitHub response is a rate limit and how long to wait.
 * A 429 always counts. For a 403, prefer the rate-limit headers. GitHub can
 * also report a secondary rate limit through the response message alone.
 *
 * @param {number} code HTTP status code.
 * @param {{getAllHeaders?: function(): Object}} r UrlFetchApp response.
 * @param {string} errorBody Response text from GitHub.
 * @returns {number|null} Milliseconds to wait, or null when this is not a rate limit.
 */
function rateLimitWaitMs_(code, r, errorBody) {
  if (code !== 429 && code !== 403) return null;
  var headers = {};
  try {
    headers = (typeof r.getAllHeaders === 'function' && r.getAllHeaders()) || {};
  } catch (ignored) {
    headers = {};
  }
  function header(name) {
    for (var key in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, key) && key.toLowerCase() === name) {
        var value = headers[key];
        return String(Array.isArray(value) ? value[0] : value).trim();
      }
    }
    return null;
  }
  var retryAfter = header('retry-after');
  var remaining = header('x-ratelimit-remaining');
  var reset = header('x-ratelimit-reset');
  if (code === 403 && retryAfter === null && remaining !== '0') {
    try {
      var message = JSON.parse(errorBody).message;
      if (typeof message !== 'string' || !/\bsecondary rate limit\b/i.test(message)) return null;
    } catch (ignored) {
      return null;
    }
  }
  var wait = DEFAULT_RATE_LIMIT_PAUSE_MS;
  if (retryAfter !== null && /^\d+$/.test(retryAfter)) {
    wait = Number(retryAfter) * 1000;
  } else if (remaining === '0' && reset !== null && /^\d+$/.test(reset)) {
    wait = Number(reset) * 1000 - Date.now();
  }
  return Math.min(MAX_RATE_LIMIT_PAUSE_MS, Math.max(1000, wait));
}

// A time too far ahead is not one that pauseGitHub_ saved, so it is ignored.
function isPaused_(until) {
  return until > Date.now() && until <= Date.now() + MAX_RATE_LIMIT_PAUSE_MS;
}

function pauseGitHub_(waitMs) {
  try {
    PropertiesService.getScriptProperties().setProperty(GITHUB_PAUSE_KEY, String(Date.now() + waitMs));
  } catch (ignored) {
    // The current run still stops; the next run asks GitHub again.
  }
}

/**
 * URL-encode each `/`-delimited segment of a repository path or branch name.
 *
 * @param {string} path Path or branch name.
 * @returns {string} Segment-encoded path.
 */
function encodePath_(path) {
  return String(path).split('/').map(encodeURIComponent).join('/');
}

/**
 * Compute Git's blob object ID: SHA-1 of `"blob <byte-length>\0"` followed by the bytes.
 *
 * @param {number[]} bytes Signed byte array.
 * @returns {string} 40-character lowercase hexadecimal SHA-1 digest.
 */
function blobSha_(bytes) {
  var head = Utilities.newBlob('blob ' + bytes.length + '\u0000').getBytes();
  return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, head.concat(bytes)));
}

/**
 * Convert a signed byte digest array into lowercase hexadecimal.
 *
 * @param {number[]} digest Signed byte array.
 * @returns {string} Lowercase hexadecimal string.
 */
function hex_(digest) {
  return digest.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

/**
 * Measure the UTF-8 byte length of a string using Apps Script's `Utilities.newBlob`.
 *
 * @param {string} s Input string.
 * @returns {number} UTF-8 byte count.
 */
function utf8ByteLength_(s) {
  return Utilities.newBlob(String(s)).getBytes().length;
}

/**
 * Turn an arbitrary Drive title into a URL- and filename-safe slug that never
 * starts or ends with `-` and never contains `--`.
 *
 * @param {string|null|undefined} s Input title.
 * @returns {string} Lowercase slug, or `"untitled"` if empty after cleaning.
 */
function slug_(s) {
  if (s === null || s === undefined) return 'untitled';
  var t = String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return t || 'untitled';
}

/**
 * Parse a cursor time into a normalized 4-digit-year ISO-8601
 * UTC timestamp, returning `null` if unset or not a strict ISO-8601 timestamp
 * with explicit `Z` or `±HH:MM` offset.
 *
 * @param {string|null|undefined} raw Raw property value.
 * @returns {string|null} Normalized ISO-8601 UTC string or `null`.
 */
function parseLastSync_(raw) {
  if (!raw || typeof raw !== 'string') return null;
  var trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return null;
  }
  var ms = Date.parse(trimmed);
  if (isNaN(ms)) return null;
  var iso = new Date(ms).toISOString();
  if (!/^\d{4}-/.test(iso)) return null;
  return iso;
}

function loadRetryIds_(props, key) {
  var raw = readState_(props, key);
  var ids = Array.isArray(raw)
    ? Array.from(new Set(raw.filter(function (id) { return typeof id === 'string' && id; })))
    : [];
  return fitIds_(ids, MAX_RETRY_PROPERTY_BYTES, key);
}

// Keep the longest prefix of `ids` that fits the property limit, so a list saved
// by an older version (or edited by hand) cannot make every later save fail.
function fitIds_(ids, limit, key) {
  if (utf8ByteLength_(JSON.stringify(ids)) <= limit) return ids;
  var kept = [];
  var bytes = 2;
  for (var i = 0; i < ids.length; i++) {
    var extra = utf8ByteLength_(JSON.stringify(ids[i])) + (kept.length ? 1 : 0);
    if (bytes + extra > limit) break;
    kept.push(ids[i]);
    bytes += extra;
  }
  console.error(LOG_PREFIX + ': WARNING ' + key + ' was over its size limit; kept ' + kept.length + ' of ' +
    ids.length + ' entries (the others are copied again when they change in Drive)');
  return kept;
}

function loadDeadLetters_(props, key) {
  var raw = readState_(props, key);
  var ids = Array.isArray(raw) ? raw.filter(function (id) { return typeof id === 'string' && id; }) : [];
  return new Set(fitIds_(ids, MAX_DEAD_LETTER_PROPERTY_BYTES, key));
}

// The dead-letter list is a record, not a queue: when it is full the oldest
// entries are dropped (and logged) so the newest give-ups are always saved.
function saveDeadLetters_(props, key, deadLetters) {
  var ids = Array.from(deadLetters);
  var dropped = 0;
  while (ids.length && utf8ByteLength_(JSON.stringify(ids)) > MAX_DEAD_LETTER_PROPERTY_BYTES) {
    deadLetters.delete(ids.shift());
    dropped++;
  }
  if (dropped) console.error(LOG_PREFIX + ': WARNING ' + key + ' is full; dropped the ' + dropped + ' oldest entries');
  try {
    if (ids.length) props.setProperty(key, JSON.stringify(ids));
    else props.deleteProperty(key);
  } catch (err) {
    console.error(LOG_PREFIX + ': WARNING could not save ' + key + ': ' + redactError_(err));
  }
}

function prefixStateKey_(c) {
  var scope = JSON.stringify([c.FOLDER_ID, c.REPO.toLowerCase(), c.BRANCH]);
  return 'SYNC_PREFIX_' + hex_(Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, Utilities.newBlob(scope).getBytes()
  ));
}

function prefixChangeText_(c, previous) {
  return 'OUTPUT_PREFIX changed from "' + redactError_(previous, c.GITHUB_TOKEN) +
    '" to "' + redactError_(c.OUTPUT_PREFIX, c.GITHUB_TOKEN) + '"; files under the old prefix stay on ' +
    redactError_(c.BRANCH, c.GITHUB_TOKEN) + ' and are no longer updated or removed. ' +
    'Delete them on GitHub, or set OUTPUT_PREFIX back.';
}

// Changing OUTPUT_PREFIX starts new sync state. Files under the old prefix stay
// on the branch and are no longer updated, so say so once when it happens.
function warnOnPrefixChange_(c, props) {
  var key = prefixStateKey_(c);
  var previous = props.getProperty(key);
  if (previous === c.OUTPUT_PREFIX) return;
  if (previous !== null) console.error(LOG_PREFIX + ': WARNING ' + prefixChangeText_(c, previous));
  props.setProperty(key, c.OUTPUT_PREFIX);
}

function saveRetryIds_(props, key, ids) {
  var encoded = JSON.stringify(ids);
  if (utf8ByteLength_(encoded) > MAX_RETRY_PROPERTY_BYTES) {
    throw new Error('RETRY_IDS exceeds its property byte limit; existing retries are preserved');
  }
  if (ids.length) props.setProperty(key, encoded);
  else props.deleteProperty(key);
}

/**
 * Check whether a Drive file still belongs to `folderId`. A file whose parents
 * cannot be inspected is treated as outside the folder.
 *
 * @param {{getParents?: function(): {hasNext: function(): boolean, next: function(): {getId: function(): string}}}} file Drive file object.
 * @param {string} folderId Configured folder ID.
 * @returns {boolean} `true` only if one of the file's parents is the folder.
 */
function isInFolder_(file, folderId) {
  if (!file || typeof file.getParents !== 'function') return false;
  var parents = file.getParents();
  while (parents.hasNext()) {
    if (parents.next().getId() === folderId) return true;
  }
  return false;
}

/**
 * Detect whether a Drive lookup error indicates that the file no longer exists.
 * Apps Script words Drive errors in the account's language, so this only
 * recognises English messages. It is a shortcut: a missing file reported in
 * another language fails like any other error and leaves the retry queue under
 * the attempt limit, so correctness does not depend on the message text.
 *
 * @param {*} err Caught error value.
 * @returns {boolean} `true` when the error message indicates a missing file.
 */
function isNotFoundError_(err) {
  var msg = err && err.message ? String(err.message) : String(err);
  var status = err && Number(err.statusCode || err.code);
  if (status === 403 || status === 429 || /permission|access denied|not authorized|forbidden|too many requests/i.test(msg)) {
    return false;
  }
  return /no item with the given id could be found|\bfile not found\b/i.test(msg);
}

/**
 * Log a per-file sync failure without exposing secrets.
 *
 * @param {string} id Drive file ID.
 * @param {{getName?: function(): string}|null} file Optional Drive file object.
 * @param {*} err Caught error value.
 * @returns {void}
 */
function logFileError_(id, file, err, token) {
  var name = 'unknown';
  if (file && typeof file.getName === 'function') {
    try {
      name = file.getName();
    } catch (ignored) {
      // The original failure is the useful diagnostic.
    }
  }
  console.error(LOG_PREFIX + ': failed to sync ' + redactError_(id, token) +
    ' (' + redactError_(name, token) + '): ' + redactError_(err, token));
}
