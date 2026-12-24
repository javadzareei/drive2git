// A quiet run relies on a recent branch check. These tests count the GitHub requests and make sure that
// nothing is compared with, or written to, a branch that was only remembered.
import assert from "node:assert/strict";
import test from "node:test";
import {
  PROMPT_MIME, createMockDrive, createMockDriveFile, createMockGitHub, loadScript,
} from "./helpers.mjs";

const FOLDER = "FOLDER_PLACEHOLDER";
const BRANCH = "drive2git-sync";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-03T00:00:00.000Z");
const QUIET = ["get repository"];
const FULL_CHECK = ["get repository", "get ref", "get tree"];

function paste(id, lastUpdated = "2026-12-01T12:00:00.000Z") {
  return createMockDriveFile({ id, name: "Sample " + id, content: id + "\n", mimeType: "text/plain", lastUpdated });
}

function chat(id, lastUpdated) {
  const content = JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: id }] } });
  return createMockDriveFile({ id, name: "Sample " + id, content, mimeType: PROMPT_MIME, lastUpdated });
}

function requestName(req) {
  const path = req.urlNoQuery.replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, "");
  const names = [
    [/^$/, "repository"], [/^\/git\/refs?(\/|$)/, "ref"], [/^\/git\/trees/, "tree"], [/^\/git\/blobs/, "blob"],
    [/^\/git\/commits/, "commit"], [/^\/contents\//, "contents"],
  ];
  return req.method + " " + names.find(([pattern]) => pattern.test(path))[1];
}

// Copy ONE and TWO and let the first daily sweep run, so that the runs after it have nothing to do.
function settled({ files = [paste("ONE"), chat("TWO", "2026-12-01T10:00:00.000Z")], onRequest = () => null } = {}) {
  const clock = { now: START };
  const hook = { onRequest: null };
  const github = createMockGitHub({ onRequest: (req) => (hook.onRequest || onRequest)(req) });
  const drive = createMockDrive(FOLDER, files);
  const x = loadScript({ github: github.fetch, driveApp: drive.DriveApp, nowFn: () => clock.now });
  const run = (action = "syncChats") => {
    const before = github.calls.length;
    let summary = null;
    let error = null;
    try {
      summary = x.ctx[action]();
    } catch (err) {
      error = err;
    }
    return { summary, error, requests: github.calls.slice(before).map(requestName) };
  };
  assert.equal(run().summary.written, files.length);
  clock.now += 15 * MINUTE;
  assert.deepEqual(run().requests, FULL_CHECK, "the daily look at the whole folder reads the branch");
  clock.now += 15 * MINUTE;
  return { ...x, clock, drive, github, hook, run };
}

function branchPaths(x) {
  return Object.keys(x.github.getBranchFiles(BRANCH) || {}).sort();
}

function savedState(x, field) {
  const value = x.store[x.ctx.syncStateKey_(x.ctx.cfg_()) + "_" + field];
  return value === undefined ? null : JSON.parse(value);
}

const ALL_PATHS = ["aistudio/chats/sample-two--TWO.json", "aistudio/chats/sample-two--TWO.md", "aistudio/pastes/sample-one--ONE.txt"];

test("a quiet run does not ask GitHub for the branch until an hour has passed", () => {
  const x = settled();
  const requests = [];
  for (let i = 0; i < 9; i++) {
    requests.push(x.run().requests);
    x.clock.now += 15 * MINUTE;
  }
  // The last full check was 15 minutes before the first of these runs.
  assert.deepEqual(requests, [QUIET, QUIET, QUIET, FULL_CHECK, QUIET, QUIET, QUIET, FULL_CHECK, QUIET]);
});

test("a run with a file to copy reads the branch first", () => {
  const x = settled();
  x.drive.addFile(paste("THREE", "2026-12-03T00:20:00.000Z"));
  const copied = x.run();
  assert.equal(copied.summary.written, 1);
  assert.deepEqual(copied.requests, [...FULL_CHECK, "put contents"]);
  x.clock.now += 15 * MINUTE;
  assert.deepEqual(x.run().requests, QUIET);
});

test("a branch that is gone is noticed before the first write, and every file is copied again", () => {
  const x = settled();
  x.github.refs.delete(BRANCH);
  assert.deepEqual(x.run().requests, QUIET, "nothing to copy, nothing to notice");

  x.drive.addFile(paste("THREE", "2026-12-03T00:20:00.000Z"));
  const stopped = x.run();
  assert.equal(stopped.error, null);
  assert.deepEqual([stopped.summary.stoppedEarly, stopped.summary.failed, stopped.summary.written], [true, 0, 0]);
  assert.deepEqual(stopped.requests, ["get repository", "get ref"]);
  assert.match(x.errors.at(-1), /no longer exists; the next run creates it again/);
  assert.equal(savedState(x, "RETRY_IDS"), null);

  const next = x.run();
  assert.equal(next.summary.written, 3);
  assert.deepEqual(branchPaths(x), [...ALL_PATHS, "aistudio/pastes/sample-three--THREE.txt"]);
});

test("a branch that is gone is noticed after an hour even if no file changes", () => {
  const x = settled();
  x.github.refs.delete(BRANCH);
  assert.equal(x.run().summary.written, 0);
  x.clock.now += HOUR;
  assert.equal(x.run().summary.written, 2);
  assert.deepEqual(branchPaths(x), ALL_PATHS);
});

test("after a write that failed because the branch is gone, the next run checks in full", () => {
  // GitHub answers 404 to a Contents write, and 422 to a ref update, when the branch does not exist.
  for (const [file, method, answer] of [
    [paste("THREE", "2026-12-03T00:20:00.000Z"), "put", [404, { message: "Branch " + BRANCH + " not found" }]],
    [chat("THREE", "2026-12-03T00:20:00.000Z"), "patch", [422, { message: "Reference does not exist" }]],
  ]) {
    const x = settled();
    x.hook.onRequest = (req) => {
      if (req.method !== method) return null;
      x.github.refs.delete(BRANCH);
      return answer;
    };
    x.drive.addFile(file);
    assert.equal(x.run().summary.written, 0);
    x.hook.onRequest = null;

    const next = x.run();
    assert.equal(next.summary.written, 3, method);
    assert.equal(branchPaths(x).filter((path) => path.includes("THREE")).length, method === "put" ? 1 : 2);
    assert.equal(savedState(x, "RETRY_IDS"), null);
  }
});

test("a commit that someone removed from the branch does not come back with the next copy", () => {
  const x = settled();
  const before = x.github.refs.get(BRANCH);
  x.github.externalUpdate(BRANCH, "aistudio/pastes/removed.txt", "should not have been here\n");
  x.drive.addFile(chat("THREE", "2026-12-03T00:20:00.000Z"));
  assert.equal(x.run().summary.written, 1);
  assert.ok(branchPaths(x).includes("aistudio/pastes/removed.txt"));

  x.github.refs.set(BRANCH, before);
  x.clock.now += 15 * MINUTE;
  x.drive.addFile(chat("FOUR", "2026-12-03T00:40:00.000Z"));
  assert.equal(x.run().error, null);
  assert.ok(branchPaths(x).includes("aistudio/chats/sample-four--FOUR.json"));
  assert.ok(!branchPaths(x).includes("aistudio/pastes/removed.txt"));
});

test("other settings or another token make the next run check in full", () => {
  for (const [name, value] of [
    ["REPO", "example-org/other-notes"], ["BRANCH", "other-branch"], ["GITHUB_TOKEN", "ghp_another_placeholder"],
  ]) {
    const x = settled();
    const old = x.store[name];
    const other = createMockGitHub({ repo: "example-org/other-notes" });
    if (name === "REPO") {
      const requests = [];
      const fetch = x.ctx.UrlFetchApp.fetch;
      x.ctx.UrlFetchApp.fetch = (url, opt) => {
        if (!url.includes("/other-notes")) return fetch(url, opt);
        requests.push(url);
        return other.fetch(url, opt);
      };
      x.store.REPO = value;
      assert.equal(x.run().summary.written, 2);
      assert.ok(requests.some((url) => url.includes("/git/ref/heads/" + BRANCH)));
      assert.ok(other.refs.has(BRANCH));
    } else {
      x.store[name] = value;
      assert.deepEqual(x.run().requests.slice(0, 2), FULL_CHECK.slice(0, 2), name);
    }
    // The answer for the first settings was replaced, so it does not count any more either.
    x.store[name] = old;
    assert.deepEqual(x.run().requests, FULL_CHECK, name + " changed back");
  }
});

test("every run checks who can read the repository and which branch is the default", () => {
  const isRepository = (req) => requestName(req) === "get repository";
  for (const [repository, message] of [
    [{ default_branch: "main", private: false }, /Public repository requires/],
    [{ default_branch: "main" }, /Could not determine repository visibility/],
    [{ default_branch: BRANCH, private: true }, /must not be the default branch/],
  ]) {
    const x = settled();
    x.hook.onRequest = (req) => (isRepository(req) ? [200, repository] : null);
    assert.match(x.run().error.message, message);
    x.drive.addFile(paste("THREE", "2026-12-03T00:20:00.000Z"));
    const refused = x.run();
    assert.match(refused.error.message, message);
    assert.deepEqual(refused.requests, QUIET);
    assert.deepEqual(branchPaths(x), ALL_PATHS);
  }
});

test("setup checks the branch in full", () => {
  const x = settled();
  assert.deepEqual(x.run("setup").requests, FULL_CHECK);
  x.github.refs.delete(BRANCH);
  assert.equal(x.run("setup").summary.written, 2);
  assert.deepEqual(branchPaths(x), ALL_PATHS);
});

test("an error while the branch is read stops the run and does not count against the file", () => {
  const x = settled();
  x.drive.addFile(paste("THREE", "2026-12-03T00:20:00.000Z"));
  x.hook.onRequest = (req) => (requestName(req) === "get tree" ? [500, { message: "Server Error" }] : null);
  const failed = x.run();
  assert.match(failed.error.message, /HTTP 500/);
  assert.equal(savedState(x, "RETRY_IDS"), null);
  assert.equal(savedState(x, "ATTEMPT_THREE"), null);

  // The next run does not wait for a file: it shows the error as it did before.
  x.drive.removeFileById("THREE");
  assert.match(x.run().error.message, /HTTP 500/);

  x.hook.onRequest = (req) => (requestName(req) === "get tree" ? [429, { message: "slow down" }, { "Retry-After": "60" }] : null);
  x.clock.now += HOUR;
  assert.match(x.run().error.message, /HTTP 429/);
});

test("a rate limit while the branch is read ends the run without an error and is waited for", () => {
  const x = settled();
  x.drive.addFile(paste("THREE", "2026-12-03T00:20:00.000Z"));
  x.hook.onRequest = (req) => (requestName(req) === "get ref" ? [429, { message: "slow down" }, { "Retry-After": "60" }] : null);
  const limited = x.run();
  assert.equal(limited.error, null);
  assert.equal(limited.summary.stoppedEarly, true);
  assert.equal(savedState(x, "RETRY_IDS"), null);

  x.hook.onRequest = null;
  assert.deepEqual(x.run().requests, [], "GitHub asked for a pause");
  x.clock.now += 2 * MINUTE;
  assert.equal(x.run().summary.written, 1);
});

test("a saved branch check that cannot be right is not used", () => {
  const x = settled();
  const good = JSON.parse(x.store.BRANCH_CHECK);
  assert.deepEqual(Object.keys(good).sort(), ["at", "id"]);
  assert.ok(!x.store.BRANCH_CHECK.includes(x.store.GITHUB_TOKEN));
  for (const saved of [
    "{", "null", "[]", "7", JSON.stringify({ ...good, at: x.clock.now + MINUTE }),
    JSON.stringify({ ...good, at: String(good.at) }), JSON.stringify({ at: good.at }),
  ]) {
    x.store.BRANCH_CHECK = saved;
    assert.deepEqual(x.run().requests, FULL_CHECK, saved);
  }
});

test("a branch check that cannot be saved does not stop the run", () => {
  const x = settled();
  const service = x.ctx.PropertiesService;
  x.ctx.PropertiesService = {
    getScriptProperties() {
      const props = service.getScriptProperties();
      return {
        ...props,
        setProperty(key, value) {
          if (key === "BRANCH_CHECK") throw new Error("Property storage quota exceeded");
          props.setProperty(key, value);
        },
      };
    },
  };
  x.clock.now += HOUR;
  assert.equal(x.run().error, null);
  assert.deepEqual(x.run().requests, FULL_CHECK);
});

test("a branch check that cannot be deleted does not hide the failed write", () => {
  const x = settled();
  const service = x.ctx.PropertiesService;
  x.ctx.PropertiesService = {
    getScriptProperties() {
      const props = service.getScriptProperties();
      return {
        ...props,
        deleteProperty(key) {
          if (key === "BRANCH_CHECK") throw new Error("Service invoked too many times");
          props.deleteProperty(key);
        },
      };
    },
  };
  x.hook.onRequest = (req) => (req.method === "put" ? [500, { message: "Server Error" }] : null);
  x.drive.addFile(paste("THREE", "2026-12-03T00:20:00.000Z"));
  const failed = x.run();
  assert.equal(failed.error, null);
  assert.deepEqual([failed.summary.failed, failed.summary.remainingRetries], [1, 1]);
});

test("a check that ended in an error is not remembered", () => {
  const x = settled();
  x.clock.now += HOUR;
  x.hook.onRequest = (req) => (requestName(req) === "get tree" ? [500, { message: "Server Error" }] : null);
  assert.match(x.run().error.message, /HTTP 500/);
  assert.match(x.run().error.message, /HTTP 500/);
  x.hook.onRequest = null;
  assert.deepEqual(x.run().requests, FULL_CHECK);
});
