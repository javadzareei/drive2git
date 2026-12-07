import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

export const CODE_GS_URL = new URL("../src/Code.gs", import.meta.url);
export const APPSSCRIPT_JSON_URL = new URL("../src/appsscript.json", import.meta.url);
export const PROMPT_MIME = "application/vnd.google-makersuite.prompt";

/**
 * Convert a Buffer to Apps Script's signed byte array (-128..127).
 *
 * @param {Buffer|Uint8Array} buf Input byte buffer.
 * @returns {number[]} Signed byte array.
 */
export function toSignedBytes(buf) {
  return Array.from(buf, (b) => (b > 127 ? b - 256 : b));
}

/**
 * Convert Apps Script's signed byte array back into a Node Buffer.
 *
 * @param {number[]} arr Signed byte array.
 * @returns {Buffer} Node Buffer.
 */
export function fromSignedBytes(arr) {
  return Buffer.from(arr.map((b) => b & 0xff));
}

/**
 * Compute Git's exact blob SHA-1 digest for a Buffer or UTF-8 string.
 *
 * @param {Buffer|string} input Content buffer or UTF-8 string.
 * @returns {string} 40-char hex Git blob SHA-1.
 */
export function gitBlobSha(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf]))
    .digest("hex");
}

function sha1Hex(text) {
  return createHash("sha1").update(text).digest("hex");
}

/**
 * Create a mutable fake Google Drive file object for tests.
 *
 * @param {object} opts File options.
 * @param {string} opts.id Drive file ID.
 * @param {string} opts.name File display name.
 * @param {string|Buffer} opts.content File body.
 * @param {string} [opts.mimeType] Drive MIME type (defaults to the chat record type).
 * @param {string|Date} [opts.lastUpdated] Last-updated timestamp.
 * @param {boolean} [opts.trashed] Whether the file is trashed.
 * @param {string[]} [opts.parents] Parent folder IDs.
 * @param {function(): number[]} [opts.getBytesOverride] Optional override (e.g. to throw on read).
 */
export function createMockDriveFile({
  id,
  name,
  content,
  mimeType = PROMPT_MIME,
  lastUpdated = "2026-12-01T12:00:00.000Z",
  trashed = false,
  parents = ["FOLDER_PLACEHOLDER"],
  getBytesOverride = null,
}) {
  const state = {
    id,
    name,
    content: Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"),
    mimeType,
    lastUpdated: lastUpdated instanceof Date ? lastUpdated : new Date(lastUpdated),
    trashed,
    parents: [...parents],
  };

  return {
    _state: state,
    getId: () => state.id,
    getName: () => state.name,
    getMimeType: () => state.mimeType,
    getLastUpdated: () => new Date(state.lastUpdated.getTime()),
    isTrashed: () => state.trashed,
    getParents: () => {
      let i = 0;
      const list = state.parents.map((pid) => ({ getId: () => pid }));
      return { hasNext: () => i < list.length, next: () => list[i++] };
    },
    getBlob: () => ({
      getBytes: () => (getBytesOverride ? getBytesOverride() : toSignedBytes(state.content)),
    }),
  };
}

/**
 * Create an in-memory Google Drive stand-in supporting `getFolderById`,
 * `searchFiles` (`modifiedDate >= '...' and trashed = false`), and `getFileById`.
 *
 * @param {string} folderId Folder ID.
 * @param {Array<object>} initialFiles Initial fake Drive file objects.
 */
export function createMockDrive(folderId, initialFiles = []) {
  const files = [...initialFiles];
  const queries = [];
  const continuations = new Map();
  function iterator(matched, start = 0) {
    let i = start;
    return {
      hasNext: () => i < matched.length,
      next: () => matched[i++],
      getContinuationToken() {
        const token = "continuation-" + continuations.size;
        continuations.set(token, [matched, i]);
        return token;
      },
    };
  }

  return {
    files,
    queries,
    addFile(file) {
      files.push(file);
    },
    removeFileById(id) {
      const idx = files.findIndex((f) => f.getId() === id);
      if (idx >= 0) files.splice(idx, 1);
    },
    DriveApp: {
      getFolderById(id) {
        if (id !== folderId) {
          throw new Error(`No folder with ID ${id}`);
        }
        return {
          searchFiles(query) {
            queries.push(query);
            const match = query.match(/modifiedDate\s*>=\s*'([^']+)'/);
            const sinceMs = match ? Date.parse(match[1]) : 0;
            const requireUntrashed = /trashed\s*=\s*false/.test(query);
            const matched = files.filter((f) => {
              if (requireUntrashed && f.isTrashed()) return false;
              const parents = f._state ? f._state.parents : [folderId];
              if (!parents.includes(folderId)) return false;
              return f.getLastUpdated().getTime() >= sinceMs;
            });
            return iterator(matched);
          },
        };
      },
      continueFileIterator(token) {
        if (!continuations.has(token)) throw new Error("Invalid continuation token");
        return iterator(...continuations.get(token));
      },
      getFileById(id) {
        const found = files.find((f) => f.getId() === id);
        if (!found) {
          throw new Error(`No item with the given ID could be found: ${id}`);
        }
        return found;
      },
    },
  };
}

/**
 * Create an in-memory GitHub REST + Git Data API stand-in.
 *
 * @param {object} [opts] Simulator options.
 * @param {string} [opts.repo] Repository slug (`owner/name`).
 * @param {string} [opts.defaultBranch] Repository default branch name.
 * @param {boolean} [opts.emptyRepo] When true, default branch has no commits yet.
 * @param {Object<string, string|Buffer>} [opts.initialFiles] Initial files on the default branch.
 * @param {Object<string, Object<string, string|Buffer>>} [opts.branches] Extra pre-existing branches.
 * @param {boolean} [opts.truncateRecursiveTree] Simulate `truncated: true` on `?recursive=1`.
 * @param {number} [opts.contentsApiLimit] Maximum byte size accepted by `PUT/GET /contents/`.
 * @param {function(object): [number, object]|null} [opts.onRequest] Optional request interceptor.
 */
export function createMockGitHub({
  repo = "example-org/example-notes",
  defaultBranch = "main",
  emptyRepo = false,
  initialFiles = {},
  branches = {},
  truncateRecursiveTree = false,
  contentsApiLimit = 1024 * 1024,
  onRequest = null,
} = {}) {
  const calls = [];
  const blobs = new Map(); // sha -> Buffer
  const trees = new Map(); // treeSha -> Map<path, blobSha>
  const commits = new Map(); // commitSha -> { treeSha, parents, message }
  const refs = new Map(); // branchName -> commitSha
  let seq = 0;

  function storeBlob(buf) {
    const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8");
    const sha = gitBlobSha(buffer);
    blobs.set(sha, buffer);
    return sha;
  }

  function storeTree(fileMap) {
    const entries = [...fileMap.entries()].sort(([a], [b]) => a.localeCompare(b));
    const treeSha = sha1Hex("tree:" + entries.map(([p, s]) => `${p}:${s}`).join("|") + `:${++seq}`);
    trees.set(treeSha, new Map(entries));
    return treeSha;
  }

  function createCommit(treeSha, parents, message) {
    const commitSha = sha1Hex(`commit:${treeSha}:${parents.join(",")}:${message}:${++seq}`);
    commits.set(commitSha, { treeSha, parents: [...parents], message });
    return commitSha;
  }

  function seedBranch(branchName, filesObj, parentCommit = null) {
    const map = new Map();
    for (const [p, content] of Object.entries(filesObj)) {
      map.set(p, storeBlob(content));
    }
    const treeSha = storeTree(map);
    const commitSha = createCommit(treeSha, parentCommit ? [parentCommit] : [], `seed ${branchName}`);
    refs.set(branchName, commitSha);
    return commitSha;
  }

  if (!emptyRepo) {
    const defaultCommit = seedBranch(defaultBranch, initialFiles);
    for (const [bName, bFiles] of Object.entries(branches)) {
      seedBranch(bName, { ...initialFiles, ...bFiles }, defaultCommit);
    }
  }

  // Build virtual subtree SHAs on demand for non-recursive tree traversal
  const virtualSubtrees = new Map(); // subSha -> Array<{path, type, sha}>
  function buildSubtreeList(rootFileMap, prefixParts) {
    const prefix = prefixParts.length ? prefixParts.join("/") + "/" : "";
    const directDirs = new Set();
    const directBlobs = [];
    for (const [fullPath, blobSha] of rootFileMap.entries()) {
      if (!fullPath.startsWith(prefix)) continue;
      const rest = fullPath.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash < 0) {
        directBlobs.push({ path: rest, mode: "100644", type: "blob", sha: blobSha });
      } else {
        directDirs.add(rest.slice(0, slash));
      }
    }
    const list = [...directBlobs];
    for (const dir of [...directDirs].sort()) {
      const childEntries = buildSubtreeList(rootFileMap, [...prefixParts, dir]);
      const childSha = sha1Hex(`subtree:${prefix}${dir}:${JSON.stringify(childEntries)}`);
      virtualSubtrees.set(childSha, childEntries);
      list.push({ path: dir, mode: "040000", type: "tree", sha: childSha });
    }
    return list;
  }

  const base = `https://api.github.com/repos/${repo}`;

  function respond(code, json) {
    return {
      getResponseCode: () => code,
      getContentText: () => (typeof json === "string" ? json : JSON.stringify(json)),
    };
  }

  function getBranchFiles(branchName) {
    const commitSha = refs.get(branchName);
    if (!commitSha) return null;
    const commit = commits.get(commitSha);
    const fileMap = trees.get(commit.treeSha);
    const out = {};
    for (const [p, sha] of fileMap.entries()) {
      out[p] = blobs.get(sha);
    }
    return out;
  }

  function externalUpdate(branchName, relPath, content, message = "external commit") {
    const commitSha = refs.get(branchName);
    if (!commitSha) throw new Error(`Branch not found: ${branchName}`);
    const curCommit = commits.get(commitSha);
    const fileMap = new Map(trees.get(curCommit.treeSha));
    const newBlobSha = storeBlob(content);
    fileMap.set(relPath, newBlobSha);
    const newTreeSha = storeTree(fileMap);
    const newCommitSha = createCommit(newTreeSha, [commitSha], message);
    refs.set(branchName, newCommitSha);
    return { commitSha: newCommitSha, treeSha: newTreeSha, blobSha: newBlobSha };
  }

  function fetch(url, opt = {}) {
    const method = (opt.method || "get").toLowerCase();
    const body = opt.payload ? JSON.parse(opt.payload) : null;
    const [urlNoQuery, query = ""] = url.split("?");
    const req = { method, url, urlNoQuery, query, body, headers: opt.headers || {} };
    calls.push(req);

    if (onRequest) {
      const intercepted = onRequest(req);
      if (intercepted) return respond(intercepted[0], intercepted[1]);
    }

    if (method === "get" && urlNoQuery === base) {
      return respond(200, { full_name: repo, default_branch: defaultBranch, private: true });
    }

    if (method === "get" && urlNoQuery.startsWith(`${base}/git/ref/heads/`)) {
      if (refs.size === 0) return respond(409, { message: "Git Repository is empty." });
      const branch = decodeURIComponent(urlNoQuery.slice(`${base}/git/ref/heads/`.length));
      if (!refs.has(branch)) return respond(404, { message: "Not Found" });
      return respond(200, { ref: `refs/heads/${branch}`, object: { sha: refs.get(branch) } });
    }

    if (method === "post" && urlNoQuery === `${base}/git/refs`) {
      const branch = body.ref.replace(/^refs\/heads\//, "");
      if (refs.has(branch)) return respond(422, { message: "Reference already exists" });
      if (!commits.has(body.sha)) return respond(422, { message: "Unknown commit sha" });
      refs.set(branch, body.sha);
      return respond(201, { ref: body.ref, object: { sha: body.sha } });
    }

    if (method === "patch" && urlNoQuery.startsWith(`${base}/git/refs/heads/`)) {
      const branch = decodeURIComponent(urlNoQuery.slice(`${base}/git/refs/heads/`.length));
      if (!refs.has(branch)) return respond(404, { message: "Not Found" });
      const targetCommit = commits.get(body.sha);
      if (!targetCommit) return respond(422, { message: "Unknown commit sha" });
      const currentSha = refs.get(branch);
      if (!body.force && currentSha && body.sha !== currentSha && !targetCommit.parents.includes(currentSha)) {
        return respond(422, { message: "Update is not a fast forward" });
      }
      refs.set(branch, body.sha);
      return respond(200, { ref: `refs/heads/${branch}`, object: { sha: body.sha } });
    }

    if (method === "get" && urlNoQuery.startsWith(`${base}/git/commits/`)) {
      const commitSha = decodeURIComponent(urlNoQuery.slice(`${base}/git/commits/`.length));
      const commit = commits.get(commitSha);
      if (!commit) return respond(404, { message: "Commit not found" });
      return respond(200, { sha: commitSha, tree: { sha: commit.treeSha }, message: commit.message });
    }

    if (method === "get" && urlNoQuery.startsWith(`${base}/git/trees/`)) {
      const treeOrCommitSha = decodeURIComponent(urlNoQuery.slice(`${base}/git/trees/`.length));
      const recursive = query.includes("recursive=1");

      if (virtualSubtrees.has(treeOrCommitSha)) {
        return respond(200, {
          sha: treeOrCommitSha,
          tree: virtualSubtrees.get(treeOrCommitSha),
          truncated: false,
        });
      }

      let treeSha = treeOrCommitSha;
      if (commits.has(treeOrCommitSha)) {
        treeSha = commits.get(treeOrCommitSha).treeSha;
      }
      const fileMap = trees.get(treeSha);
      if (!fileMap) return respond(404, { message: "Tree not found" });

      if (recursive) {
        if (truncateRecursiveTree) {
          // Prepare virtual subtrees so non-recursive fallback can walk the root tree
          const rootList = buildSubtreeList(fileMap, []);
          virtualSubtrees.set(treeSha, rootList);
          return respond(200, { sha: treeSha, tree: [], truncated: true });
        }
        const entries = [...fileMap.entries()].map(([p, sha]) => ({
          path: p,
          mode: "100644",
          type: "blob",
          sha,
          size: blobs.get(sha)?.length ?? 0,
        }));
        return respond(200, { sha: treeSha, tree: entries, truncated: false });
      }

      const rootList = buildSubtreeList(fileMap, []);
      return respond(200, { sha: treeSha, tree: rootList, truncated: false });
    }

    if (method === "post" && urlNoQuery === `${base}/git/blobs`) {
      const buf = body.encoding === "base64"
        ? Buffer.from(body.content, "base64")
        : Buffer.from(body.content, "utf8");
      const sha = storeBlob(buf);
      return respond(201, { sha });
    }

    if (method === "post" && urlNoQuery === `${base}/git/trees`) {
      const baseMap = body.base_tree ? new Map(trees.get(body.base_tree) || []) : new Map();
      for (const item of body.tree || []) {
        if (item.sha === null) {
          baseMap.delete(item.path);
        } else {
          if (!blobs.has(item.sha)) return respond(422, { message: `Unknown blob ${item.sha}` });
          baseMap.set(item.path, item.sha);
        }
      }
      const newTreeSha = storeTree(baseMap);
      return respond(201, { sha: newTreeSha });
    }

    if (method === "post" && urlNoQuery === `${base}/git/commits`) {
      const commitSha = createCommit(body.tree, body.parents || [], body.message || "");
      return respond(201, { sha: commitSha, tree: { sha: body.tree } });
    }

    if (urlNoQuery.startsWith(`${base}/contents/`)) {
      const relPath = urlNoQuery
        .slice(`${base}/contents/`.length)
        .split("/")
        .map(decodeURIComponent)
        .join("/");

      if (method === "get") {
        const refMatch = query.match(/ref=([^&]+)/);
        const branch = refMatch ? decodeURIComponent(refMatch[1]) : defaultBranch;
        const commitSha = refs.get(branch);
        if (!commitSha) return respond(404, { message: "Branch not found" });
        const fileMap = trees.get(commits.get(commitSha).treeSha);
        const blobSha = fileMap.get(relPath);
        if (!blobSha) return respond(404, { message: "Not Found" });
        const buf = blobs.get(blobSha);
        if (buf.length > contentsApiLimit) {
          return respond(403, { message: "too_large" });
        }
        return respond(200, { path: relPath, sha: blobSha, content: buf.toString("base64") });
      }

      if (method === "put") {
        const branch = body.branch || defaultBranch;
        const commitSha = refs.get(branch);
        if (!commitSha) return respond(404, { message: "Branch not found" });
        const curCommit = commits.get(commitSha);
        const fileMap = new Map(trees.get(curCommit.treeSha));
        const existingSha = fileMap.get(relPath) || null;
        if (existingSha && body.sha !== existingSha) {
          return respond(409, { message: `sha mismatch: expected ${existingSha}, got ${body.sha}` });
        }
        const buf = Buffer.from(body.content, "base64");
        if (buf.length > contentsApiLimit) {
          return respond(403, { message: "too_large" });
        }
        const newBlobSha = storeBlob(buf);
        fileMap.set(relPath, newBlobSha);
        const newTreeSha = storeTree(fileMap);
        const newCommitSha = createCommit(newTreeSha, [commitSha], body.message || "");
        refs.set(branch, newCommitSha);
        return respond(existingSha ? 200 : 201, {
          content: { path: relPath, sha: newBlobSha },
          commit: { sha: newCommitSha, tree: { sha: newTreeSha } },
        });
      }
    }

    return respond(404, { message: `Unhandled mock route: ${method.toUpperCase()} ${urlNoQuery}` });
  }

  return {
    calls,
    blobs,
    trees,
    commits,
    refs,
    fetch,
    getBranchFiles,
    externalUpdate,
    getCommitLog(branchName) {
      const log = [];
      let cur = refs.get(branchName);
      while (cur && commits.has(cur)) {
        const c = commits.get(cur);
        log.push({ sha: cur, message: c.message, treeSha: c.treeSha });
        cur = c.parents[0] || null;
      }
      return log;
    },
  };
}

/**
 * Load `src/Code.gs` into an isolated `node:vm` context with Apps Script service stand-ins.
 *
 * @param {object} [opts] Loader options.
 * @param {Object<string, string>} [opts.props] Script properties overrides.
 * @param {function(string, object): object|Object<string, [number, object]>} [opts.github]
 *   Either a fetch handler function (such as `mockGh.fetch`) or a static route map.
 * @param {object} [opts.driveApp] DriveApp stand-in.
 * @param {boolean} [opts.lockAvailable] Whether `LockService.getScriptLock().tryLock()` returns true.
 * @param {Array<object>} [opts.initialTriggers] Existing triggers for `ScriptApp`.
 * @param {function(): number} [opts.nowFn] Optional clock override for `Date.now()`.
 */
export function loadScript({
  props = {},
  github = {},
  driveApp = null,
  lockAvailable = true,
  initialTriggers = [],
  nowFn = null,
} = {}) {
  const calls = [];
  const logs = [];
  const errors = [];
  const triggers = [...initialTriggers];
  let lockReleased = false;

  const store = {
    GITHUB_TOKEN: "ghp_placeholder_token",
    REPO: "example-org/example-notes",
    BRANCH: "drive2git-sync",
    FOLDER_ID: "FOLDER_PLACEHOLDER",
    ...props,
  };

  const fetchImpl = typeof github === "function"
    ? github
    : (url, opt) => {
        const method = (opt.method || "get").toLowerCase();
        calls.push({ url, method, body: opt.payload ? JSON.parse(opt.payload) : null });
        const key = `${method} ${url.split("?")[0]}`;
        const [code, json] = github[key] ?? [404, { message: "Not Found" }];
        return { getResponseCode: () => code, getContentText: () => JSON.stringify(json) };
      };

  const DateCtor = nowFn
    ? class MockDate extends Date {
        static now() {
          return nowFn();
        }
      }
    : Date;

  const ctx = {
    Date: DateCtor,
    console: {
      log: (...args) => logs.push(args.join(" ")),
      error: (...args) => errors.push(args.join(" ")),
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => lockAvailable,
        releaseLock: () => {
          lockReleased = true;
        },
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperties: () => ({ ...store }),
        getKeys: () => Object.keys(store),
        setProperties: (values) => Object.assign(store, values),
        getProperty: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
        setProperty: (k, v) => {
          store[k] = String(v);
        },
        deleteProperty: (k) => {
          delete store[k];
        },
      }),
    },
    ScriptApp: {
      getProjectTriggers: () => [...triggers],
      deleteTrigger: (t) => {
        const idx = triggers.indexOf(t);
        if (idx >= 0) triggers.splice(idx, 1);
      },
      newTrigger: (fnName) => ({
        timeBased: () => ({
          everyMinutes: (mins) => ({
            create: () => {
              const trig = { getHandlerFunction: () => fnName, everyMinutes: mins };
              triggers.push(trig);
              return trig;
            },
          }),
        }),
      }),
    },
    DriveApp: driveApp || {
      getFolderById: () => ({ searchFiles: () => ({ hasNext: () => false, next: () => null }) }),
      getFileById: (id) => {
        throw new Error(`No item with the given ID could be found: ${id}`);
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_1: "sha1", SHA_256: "sha256" },
      computeDigest: (alg, bytes) => toSignedBytes(createHash(alg).update(fromSignedBytes(bytes)).digest()),
      newBlob: (x) => {
        const buf = typeof x === "string" ? Buffer.from(x, "utf8") : fromSignedBytes(x);
        return {
          getBytes: () => toSignedBytes(buf),
          getDataAsString: () => buf.toString("utf8"),
        };
      },
      base64Encode: (bytes) => fromSignedBytes(bytes).toString("base64"),
    },
    UrlFetchApp: {
      fetch: fetchImpl,
    },
  };

  vm.createContext(ctx);
  vm.runInContext(readFileSync(CODE_GS_URL, "utf8"), ctx, { filename: "src/Code.gs" });

  return {
    ctx,
    calls,
    store,
    logs,
    errors,
    triggers,
    isLockReleased: () => lockReleased,
  };
}
