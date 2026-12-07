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
 *   SYNC_STATE_<digest>_*    Cursor, retry IDs, and optional Drive discovery checkpoint
 */

var LOG_PREFIX = 'drive2git';
var API = 'https://api.github.com';
var RUN_LIMIT_MS = 5 * 60 * 1000; // Apps Script stops runs at 6 minutes; stop at 5 minutes and resume next run
var PROMPT_TYPE = 'application/vnd.google-makersuite.prompt';
var DEFAULT_OUTPUT_PREFIX = 'aistudio/';
var CONTENTS_API_LIMIT_BYTES = 1024 * 1024; // 1 MiB GitHub Contents API ceiling
var RETRY_BUDGET_MS = 60 * 1000;
var COPY_RESERVE_MS = 60 * 1000;
var MAX_DISCOVERY_BATCH_BYTES = 128000; // Two checkpoints can coexist during a durable update
var MAX_DISCOVERY_PROPERTY_BYTES = 8000;
var MAX_RETRY_PROPERTY_BYTES = 8000; // Stay safely under Apps Script's 9 KiB per-property limit

/**
 * Validate settings, run an initial sync, and replace this account's sync trigger under one lock.
 * @returns {Object|null} The initial summary, or null when the sync lock is busy.
 */
function setup() {
  return withScriptLock_(function (c) {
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
    throw new Error(redactError_(err, token));
  } finally {
    lock.releaseLock();
  }
}

function syncStateKey_(c) {
  var scope = JSON.stringify([c.FOLDER_ID, c.REPO.toLowerCase(), c.BRANCH, c.OUTPUT_PREFIX]);
  return 'SYNC_STATE_' + hex_(Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, Utilities.newBlob(scope).getBytes()
  ));
}

function readState_(props, key) {
  try {
    return JSON.parse(props.getProperty(key));
  } catch (err) {
    return null;
  }
}

function compareCursor_(a, b) {
  return (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) ||
    (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
}

function readCursor_(props, key) {
  var pair = readState_(props, key);
  if (Array.isArray(pair) && typeof pair[1] === 'string' && pair[1]) {
    var timestamp = parseLastSync_(pair[0]);
    if (timestamp) return [timestamp, pair[1]];
  }
  return ['1970-01-01T00:00:00.000Z', ''];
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
    if (pageBytes + entry.bytes > MAX_DISCOVERY_PROPERTY_BYTES) {
      pages[key + '_' + slot + '_' + count++] = '[' + page.join(',') + ']';
      page = [];
      pageBytes = 2;
    }
    page.push(entry.json);
    pageBytes += entry.bytes;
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
  return {pair: pair, json: json, bytes: utf8ByteLength_(json) + 1};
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
  if (!iteration && Date.now() < until) {
    iteration = DriveApp.getFolderById(c.FOLDER_ID).searchFiles(
      "modifiedDate >= '" + cursor[0] + "' and trashed = false"
    );
  }
  if (!iteration) return {interrupted: true};

  var items = saved ? saved.items : [];
  var more = !!(saved && saved.more);
  var bytes = items.reduce(function (sum, entry) { return sum + entry.bytes; }, 0);
  var finished = false;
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
      if (compareCursor_(pair, cursor) <= 0) continue;
      var index = discoveryIndex_(items, pair);
      // After dropping an item, keep a contiguous prefix even if a later,
      // smaller record would fit in the remaining bytes.
      if (more && index === items.length) continue;
      if (index < items.length && compareCursor_(items[index].pair, pair) === 0) continue;
      var entry = discoveryEntry_(pair);
      if (entry.bytes + 2 > MAX_DISCOVERY_PROPERTY_BYTES) throw new Error('Drive file ID exceeds discovery capacity');
      items.splice(index, 0, entry);
      bytes += entry.bytes;
      while (bytes > MAX_DISCOVERY_BATCH_BYTES) {
        bytes -= items.pop().bytes;
        more = true;
      }
    } catch (err) {
      if (!onFailure(id, file, err)) return {blocked: true};
    }
  }

  if (finished && !items.length) {
    if (saved) clearDiscovery_(props, key);
    return {items: items, more: false};
  }
  var token = finished ? null : iteration.getContinuationToken();
  if (!saveDiscovery_(props, key, saved, cursor, items, more, token)) {
    clearDiscovery_(props, key);
    console.error(LOG_PREFIX + ': discovery continuation exceeded the property limit; resuming from cursor');
    return {interrupted: true};
  }
  return finished ? {items: items, more: more} : {interrupted: true};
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
  var cursor = readCursor_(props, cursorKey);
  var retryIds = new Set(loadRetryIds_(props, retryKey));
  var attemptedRetries = new Set();
  var summary = {
    scanned: 0, written: 0, added: 0, updated: 0, removed: 0, skipped: 0,
    failed: 0, retried: 0, remainingRetries: 0, stoppedEarly: false, branch: c.BRANCH,
    stateKey: scope
  };

  var branchInfo = ensureBranch_(c);
  var state = loadBranchState_(c, branchInfo.headCommitSha);

  function removeRetry(id) {
    if (retryIds.delete(id)) saveRetryIds_(props, retryKey, Array.from(retryIds));
  }

  function copy(id, retry) {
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
      invalidateBranchState_(state);
      if (err && err.budgetExceeded) {
        summary.stoppedEarly = true;
        return false;
      }
      summary.failed++;
      logFileError_(id, file, err, c.GITHUB_TOKEN);
      return queueRetry_(props, retryKey, retryIds, id);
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
    saveRetryIds_(props, retryKey, Array.from(retryIds));
  }

  while (!summary.stoppedEarly && !outOfTime_(c)) {
    var batch = discoverBatch_(c, props, discoveryKey, cursor, function (id, file, err) {
      summary.scanned++;
      summary.failed++;
      logFileError_(id || 'unknown', file, err, c.GITHUB_TOKEN);
      return id && queueRetry_(props, retryKey, retryIds, id);
    });
    if (batch.blocked || batch.interrupted) {
      summary.stoppedEarly = true;
      break;
    }
    for (var i = 0; i < batch.items.length; i++) {
      var pair = batch.items[i].pair;
      if (outOfTime_(c)) {
        summary.stoppedEarly = true;
        break;
      }
      summary.scanned++;
      if (!attemptedRetries.has(pair[1]) && !copy(pair[1], retryIds.has(pair[1]))) {
        summary.stoppedEarly = true;
        break;
      }
      cursor = pair;
      props.setProperty(cursorKey, JSON.stringify(cursor));
    }
    if (summary.stoppedEarly) break;
    if (batch.items.length || batch.slot !== undefined) clearDiscovery_(props, discoveryKey);
    if (!batch.more) break;
  }

  if (outOfTime_(c)) summary.stoppedEarly = true;
  summary.remainingRetries = retryIds.size;
  console.log(LOG_PREFIX + ': ' + summary.written + ' Drive files written to ' + redactError_(c.BRANCH, c.GITHUB_TOKEN) +
    ', ' + summary.failed + ' failed (' + summary.remainingRetries + ' queued for retry)' +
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
  if (branch === 'main' || branch === 'master') {
    throw new Error('BRANCH must not be the default branch');
  }
  if (branch === '@' || branch.charAt(0) === '-' ||
      branch.charAt(0) === '/' || branch.charAt(branch.length - 1) === '/' ||
      branch.charAt(branch.length - 1) === '.' ||
      branch.indexOf('..') >= 0 || branch.indexOf('//') >= 0 ||
      branch.indexOf('@{') >= 0 || /[\s~^:?*\[\\\x00-\x1f\x7f]/.test(branch)) {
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
 * Verify destination visibility and that `c.BRANCH` is not the default branch,
 * create the branch from the default branch if missing, and return its HEAD SHA.
 *
 * @param {{GITHUB_TOKEN: string, REPO: string, BRANCH: string, ALLOW_PUBLIC_DESTINATION: boolean}} c Script config.
 * @returns {{defaultBranch: string, headCommitSha: string}} Branch metadata.
 */
function ensureBranch_(c) {
  var repoRes = gh_(c, 'get', API + '/repos/' + c.REPO, null, [200]);
  var defaultBranch = repoRes.json && repoRes.json.default_branch;
  if (!defaultBranch) {
    throw new Error('Could not determine default branch for ' + c.REPO);
  }
  if (c.BRANCH === defaultBranch) {
    throw new Error('BRANCH (' + c.BRANCH + ') must not be the default branch (' + defaultBranch + ')');
  }

  if (typeof repoRes.json.private !== 'boolean') {
    throw new Error('Could not determine repository visibility for ' + c.REPO);
  }
  if (!repoRes.json.private && !c.ALLOW_PUBLIC_DESTINATION) {
    throw new Error('Public repository requires ALLOW_PUBLIC_DESTINATION=true: ' + c.REPO);
  }

  var refBase = API + '/repos/' + c.REPO + '/git/ref/heads/';
  var existing = gh_(c, 'get', refBase + encodePath_(c.BRANCH), null, [200, 404, 409]);
  if (existing.code === 409) {
    throw new Error('Default branch ' + defaultBranch + ' has no commits yet; initialize the repository first');
  }
  if (existing.code === 200) {
    var existingSha = existing.json && existing.json.object && existing.json.object.sha;
    if (!existingSha) throw new Error('Branch ref response missing commit SHA for ' + c.BRANCH);
    return {defaultBranch: defaultBranch, headCommitSha: existingSha};
  }

  var baseRef = gh_(c, 'get', refBase + encodePath_(defaultBranch), null, [200, 404, 409]);
  if (baseRef.code !== 200 || !baseRef.json || !baseRef.json.object || !baseRef.json.object.sha) {
    throw new Error('Default branch ' + defaultBranch + ' has no commits yet; initialize the repository first');
  }
  var baseSha = baseRef.json.object.sha;
  gh_(c, 'post', API + '/repos/' + c.REPO + '/git/refs', {
    ref: 'refs/heads/' + c.BRANCH,
    sha: baseSha
  }, [201]);
  return {defaultBranch: defaultBranch, headCommitSha: baseSha};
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
  var fileName = null;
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
  var refRes = gh_(c, 'get', API + '/repos/' + c.REPO + '/git/ref/heads/' + encodePath_(c.BRANCH), null, [200]);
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
  return counts;
}

/**
 * Render a Drive `.prompt` record as deterministic Markdown.
 * Thoughts are excluded; the record path and SHA-256 hash are included.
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
    return out.concat(['', 'The record is not JSON; see the .json file.']).join('\n') + '\n';
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return out.concat(['', 'No turns found in this record; see the .json file.']).join('\n') + '\n';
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
  return out.join('\n') + '\n';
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
  gh_(c, 'put', url, body, [200, 201]);
  // Contents may commit on top of concurrent writes to other paths.
  invalidateBranchState_(st);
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
  }, [200]);

  state.headCommitSha = newCommitSha;
  state.headTreeSha = newTreeSha;
  return newCommitSha;
}

function redactError_(value, token) {
  var message = value && value.message ? String(value.message) : String(value);
  if (token) message = message.split(token).join('[redacted]');
  return message
    .replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/gi, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s'",;]+/gi, '[redacted]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .slice(0, 200);
}

function assertTimeRemaining_(c) {
  if (outOfTime_(c)) {
    var err = new Error('Sync time budget reached');
    err.budgetExceeded = true;
    throw err;
  }
}

/**
 * Perform an authenticated GitHub REST API request and validate the HTTP status.
 *
 * @param {{GITHUB_TOKEN: string}} c Script config.
 * @param {string} method HTTP method in lowercase (`get`, `post`, `put`, `patch`).
 * @param {string} url Full GitHub API URL.
 * @param {Object|null} body Optional JSON request body.
 * @param {number[]} ok Accepted HTTP status codes.
 * @returns {{code: number, json: Object|null}} Parsed response status and JSON body.
 */
function gh_(c, method, url, body, ok) {
  assertTimeRemaining_(c);
  if (!url.startsWith(API + '/')) throw new Error('Refusing GitHub credentials outside the API origin');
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
  if (c.deadline !== undefined) {
    opt.timeoutSeconds = Math.max(1, Math.floor((c.deadline - Date.now()) / 1000));
  }
  if (body) {
    opt.contentType = 'application/json';
    opt.payload = JSON.stringify(body);
  }
  var r = UrlFetchApp.fetch(url, opt);
  var code = r.getResponseCode();
  if (ok.indexOf(code) < 0) {
    var err = new Error(
      'GitHub ' + method.toUpperCase() + ' ' + url.split('?')[0] +
      ': HTTP ' + code + ' ' + redactError_(r.getContentText(), c.GITHUB_TOKEN)
    );
    err.statusCode = code;
    throw err;
  }
  var json = null;
  try {
    json = JSON.parse(r.getContentText());
  } catch (e) {
    json = null;
  }
  return {code: code, json: json};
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
  return Array.isArray(raw)
    ? Array.from(new Set(raw.filter(function (id) { return typeof id === 'string' && id; })))
    : [];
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
 * Check whether a Drive file still belongs to `folderId`. When a test double does
 * not implement `getParents()`, assume the file belongs to the folder.
 *
 * @param {{getParents?: function(): {hasNext: function(): boolean, next: function(): {getId: function(): string}}}} file Drive file object.
 * @param {string} folderId Configured folder ID.
 * @returns {boolean} `true` if the file is in the folder (or parents cannot be inspected).
 */
function isInFolder_(file, folderId) {
  if (!file || typeof file.getParents !== 'function') return true;
  var parents = file.getParents();
  while (parents.hasNext()) {
    if (parents.next().getId() === folderId) return true;
  }
  return false;
}

/**
 * Detect whether a Drive lookup error indicates that the file no longer exists.
 *
 * @param {*} err Caught error value.
 * @returns {boolean} `true` when the error message indicates a missing file.
 */
function isNotFoundError_(err) {
  var msg = err && err.message ? String(err.message) : String(err);
  return !/permission|access denied|not authorized/i.test(msg) &&
    (/no item with the given id could be found/i.test(msg) || /^file not found(?::|$)/i.test(msg));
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
