import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PROMPT_MIME, createMockDrive, createMockDriveFile, createMockGitHub, loadScript } from "./helpers.mjs";

const FOLDER = "FOLDER_PLACEHOLDER";
const REPO = "example-org/example-notes";
const isRepository = (req) => req.method === "get" && req.urlNoQuery.endsWith("/repos/" + REPO);
const answerRepository = (code, body, headers) =>
  createMockGitHub({ onRequest: (req) => (isRepository(req) ? [code, body, headers] : null) });

function chat(id) {
  const content = JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: id }] } });
  return createMockDriveFile({ id, name: id, content, mimeType: PROMPT_MIME });
}

function paste(id) {
  return createMockDriveFile({ id, name: id, content: "example\n", mimeType: "text/plain" });
}

function setUp({ files = [chat("CHAT_1"), chat("CHAT_2"), paste("PASTE_1")], github = createMockGitHub(), ...options } = {}) {
  const drive = createMockDrive(FOLDER, files);
  const x = loadScript({ driveApp: drive.DriveApp, github: github.fetch, ...options });
  return { ...x, drive, github, key: x.ctx.syncStateKey_(x.ctx.cfg_()) };
}

// An object whose methods can be called only when their name says that they read. The other calls are
// also recorded, because the script catches some errors.
function readOnly(target, writes) {
  return new Proxy(target, {
    get(object, name) {
      if (typeof object[name] !== "function") return object[name];
      if (!/^(get|has|is|next|search|continue)/.test(name)) {
        writes.push(name);
        throw new Error("write call: " + String(name));
      }
      return (...args) => {
        const result = object[name](...args);
        return result && typeof result === "object" && !(result instanceof Date) ? readOnly(result, writes) : result;
      };
    },
  });
}

// Run the preview with services that throw on any write, and check that nothing changed.
function preview(x) {
  const services = ["PropertiesService", "ScriptApp", "DriveApp"].map((name) => [name, x.ctx[name]]);
  const before = JSON.stringify([x.store, [...x.github.refs], x.triggers.length]);
  const callsBefore = x.github.calls.length;
  const linesBefore = x.logs.length;
  const writes = [];
  services.forEach(([name, service]) => { x.ctx[name] = readOnly(service, writes); });
  try {
    const report = x.ctx.previewExport();
    return { ...report, problems: [...report.problems], lines: x.logs.slice(linesBefore) };
  } finally {
    services.forEach(([name, service]) => { x.ctx[name] = service; });
    assert.deepEqual(writes, []);
    assert.equal(JSON.stringify([x.store, [...x.github.refs], x.triggers.length]), before);
    assert.ok(x.github.calls.slice(callsBefore).every((call) => call.method === "get"), "only GET requests");
    assert.deepEqual(x.errors.filter((line) => /_CORRUPT/.test(line)), []);
  }
}

test("previewExport reports the destination and the counts before the first run", () => {
  const report = preview(setUp());

  const { lines, ...fields } = report;
  assert.deepEqual(fields, {
    ready: true, problems: [], repository: REPO, visibility: "private", branch: "drive2git-sync", branchExists: false,
    outputPrefix: "aistudio/", chats: 2, pastes: 1, unreadable: 0, notOnBranch: 3, countComplete: true,
    freshBackfill: true,
  });
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const example = readme.match(/```text\n([\s\S]*?)```/)[1].split("\n").map((line) => line.trim()).filter(Boolean);
  assert.deepEqual(lines, example, "the example in README.md shows what the function logs");
});

test("previewExport and the sync agree before, between and after runs", () => {
  const x = setUp();
  assert.equal(preview(x).notOnBranch, x.ctx.syncChats().written);

  let report = preview(x);
  assert.deepEqual([report.notOnBranch, report.branchExists, report.freshBackfill], [0, true, false]);
  assert.match(report.lines.join("\n"), /continues after 2026-12-01T12:00:00\.000Z/);

  x.drive.addFile(createMockDriveFile({
    id: "PASTE_2", name: "later", content: "later\n", mimeType: "text/plain", lastUpdated: "2026-12-03T12:00:00.000Z",
  }));
  assert.equal(preview(x).notOnBranch, 1);
  assert.equal(x.ctx.syncChats().written, 1);

  // A deleted branch is created again and gets every file, although a cursor is saved. A run that has
  // nothing to copy may rely on the last branch check for a while; the preview says so.
  assert.doesNotMatch(report.lines.join("\n"), /timer run may notice/);
  x.github.refs.delete("drive2git-sync");
  report = preview(x);
  assert.deepEqual([report.notOnBranch, report.branchExists, report.freshBackfill], [4, false, true]);
  assert.match(report.lines.join("\n"), /timer run may notice this only after that hour; setup\(\) creates it at once/);
  assert.doesNotMatch(report.lines.join("\n"), /the next run creates it/);
  assert.equal(x.ctx.syncChats().written, 0);
  assert.equal(x.ctx.setup().written, 4);
});

test("previewExport starts from the default branch when the sync branch does not exist", () => {
  const x = setUp({ github: createMockGitHub({ initialFiles: { "aistudio/pastes/old-title--PASTE_1.txt": "example\n" } }) });
  assert.equal(preview(x).notOnBranch, 2);
});

test("previewExport reads a very large tree in parts", () => {
  const github = createMockGitHub({
    truncateRecursiveTree: true,
    branches: { "drive2git-sync": { "aistudio/pastes/paste-1--PASTE_1.txt": "example\n" } },
  });
  assert.equal(preview(setUp({ github })).notOnBranch, 2);
});

test("previewExport says when the token cannot see the repository and still counts the files", () => {
  for (const status of [403, 404]) {
    const report = preview(setUp({ github: answerRepository(status, { message: "Not Found" }) }));
    assert.equal(report.ready, false);
    assert.equal(report.problems.length, 1);
    assert.match(report.problems[0], new RegExp("GITHUB_TOKEN cannot see " + REPO + " \\(HTTP " + status + "\\)"));
    assert.deepEqual([report.visibility, report.branchExists, report.notOnBranch], [null, null, null]);
    assert.deepEqual([report.chats, report.pastes], [2, 1]);
    assert.match(report.lines.at(-1), /not ready\. Nothing was written/);
  }
});

test("previewExport explains other answers from GitHub", () => {
  const cases = [
    [answerRepository(401, { message: "Bad credentials" }), /GITHUB_TOKEN \(HTTP 401\)/],
    [answerRepository(301, { message: "Moved Permanently" }), /renamed or moved; set REPO/],
    [answerRepository(500, { message: "Server Error" }), /HTTP 500/],
    [answerRepository(200, { default_branch: "main" }), /Could not determine repository visibility/],
    [answerRepository(200, { private: true }), /Could not determine default branch/],
    [answerRepository(200, null), /Could not determine default branch/],
    [answerRepository(200, { default_branch: "drive2git-sync", private: true }), /must not be the default branch/],
    [createMockGitHub({ emptyRepo: true }), /has no commits yet/],
    [createMockGitHub({ onRequest: (req) => (req.url.includes("/git/ref/") ? [403, { message: "No" }] : null) }),
      /cannot read the files of .*Contents: Read and write/],
  ];
  for (const [github, expected] of cases) {
    const report = preview(setUp({ github }));
    assert.equal(report.ready, false);
    assert.equal(report.problems.length, 1);
    assert.match(report.problems[0], expected);
    assert.equal(report.chats, 2);
  }
});

test("previewExport shows who can read the copies", () => {
  const visible = (body, props) => preview(setUp({ props, github: createMockGitHub({
    onRequest: (req) => (isRepository(req) ? [200, { default_branch: "main", ...body }] : null),
  }) }));
  assert.equal(visible({ private: true, visibility: "private" }).visibility, "private");
  const internal = visible({ private: true, visibility: "internal" });
  assert.equal(internal.visibility, "internal");
  assert.match(internal.lines[0], /everyone in its enterprise can read/);
  const allowed = visible({ private: false, visibility: "public" }, { ALLOW_PUBLIC_DESTINATION: "true" });
  assert.deepEqual([allowed.visibility, allowed.ready], ["public", true]);
  assert.match(allowed.lines[0], /anyone can read the copies/);
});

test("a public repository stops the preview, setup and the sync with the name of the property", () => {
  const github = answerRepository(200, { default_branch: "main", private: false });
  const x = setUp({ github });

  const report = preview(x);
  assert.deepEqual([report.ready, report.visibility, report.notOnBranch], [false, "public", 3]);
  assert.match(report.problems[0], /script property ALLOW_PUBLIC_DESTINATION=true/);
  for (const run of [x.ctx.setup, x.ctx.syncChats]) {
    assert.throws(run, (error) => error.message === report.problems[0]);
  }
  assert.equal(x.triggers.length, 0);
  assert.deepEqual([...github.refs.keys()], ["main"]);
});

test("previewExport lists every problem at once", () => {
  const x = setUp({ github: answerRepository(200, { default_branch: "drive2git-sync", private: false }) });
  x.ctx.DriveApp.getFolderById = () => { throw new Error("No item with the given ID could be found"); };
  const report = preview(x);
  assert.equal(report.problems.length, 3);
  assert.match(report.problems[2], /Drive could not read the folder in FOLDER_ID: No item/);
  assert.equal(report.lines.filter((line) => line.includes("PROBLEM: ")).length, 3);
});

test("a rate limit during the preview is reported and not saved", () => {
  const x = setUp({ github: answerRepository(429, { message: "Slow down" }, { "Retry-After": "120" }) });
  assert.match(preview(x).problems[0], /try again in 2 min/);
  assert.equal(x.store.GITHUB_PAUSE_UNTIL, undefined);
});

test("previewExport respects a saved GitHub pause and ignores one that is over or impossible", () => {
  const now = Date.parse("2026-12-05T10:00:00.000Z");
  const waiting = setUp({ nowFn: () => now, props: { GITHUB_PAUSE_UNTIL: String(now + 60_000) } });
  assert.match(preview(waiting).problems[0], /wait until 2026-12-05T10:01:00\.000Z/);
  assert.equal(waiting.github.calls.length, 0);

  for (const until of [now, now + 2 * 60 * 60_000]) {
    assert.equal(preview(setUp({ nowFn: () => now, props: { GITHUB_PAUSE_UNTIL: String(until) } })).ready, true);
  }
});

test("unreadable saved state counts as a fresh backfill and is left alone", () => {
  for (const saved of ["{broken", "[1]", '["not a time","ID"]', '["2026-12-01T12:00:00.000Z",""]', "null"]) {
    const x = setUp({ github: createMockGitHub({ branches: { "drive2git-sync": {} } }) });
    x.store[x.key + "_CURSOR"] = saved;
    x.store[x.key + "_DISCOVERY"] = "{broken";
    assert.equal(preview(x).freshBackfill, true);
  }
});

test("previewExport names the prefix that a new OUTPUT_PREFIX leaves behind", () => {
  const x = setUp();
  x.ctx.syncChats();
  x.store.OUTPUT_PREFIX = "archive";
  const report = preview(x);
  assert.deepEqual([report.outputPrefix, report.freshBackfill, report.notOnBranch], ["archive/", true, 3]);
  assert.match(report.lines.join("\n"), /changed from "aistudio\/" to "archive\/"; files under the old prefix stay/);
});

test("previewExport counts only files that a run copies and survives an unreadable file", () => {
  const other = createMockDriveFile({ id: "IMAGE", name: "image", content: "x", mimeType: "image/png" });
  const broken = paste("BROKEN");
  broken.getMimeType = () => { throw new Error("Temporary Drive error"); };
  const report = preview(setUp({ files: [chat("CHAT_1"), other, broken] }));
  assert.deepEqual([report.chats, report.pastes, report.unreadable, report.notOnBranch], [1, 0, 1, 1]);
  assert.match(report.lines.join("\n"), /could not be read and are not counted: 1/);
});

test("previewExport hints at FOLDER_ID when the folder has nothing to copy", () => {
  const report = preview(setUp({ files: [] }));
  assert.equal(report.ready, true);
  assert.match(report.lines.join("\n"), /no chats or pastes directly in this folder; check FOLDER_ID/);
});

test("previewExport stops counting at the time limit and says so", () => {
  let now = 0;
  const slow = chat("CHAT_1");
  slow.getMimeType = () => { now += 5 * 60_000; return PROMPT_MIME; };
  const report = preview(setUp({ files: [slow, chat("CHAT_2")], nowFn: () => now }));
  assert.deepEqual([report.chats, report.countComplete], [1, false]);
  assert.match(report.lines.join("\n"), /as far as it could be read: chats 1/);
});

test("previewExport works while a run holds the lock", () => {
  assert.equal(preview(setUp({ lockAvailable: false })).ready, true);
});

test("previewExport shows long names and never a token", () => {
  const prefix = "archive/" + "long-directory-name-".repeat(4);
  const long = preview(setUp({ props: { OUTPUT_PREFIX: prefix } }));
  assert.ok(long.lines.join("\n").includes(prefix + "/chats/"));

  const token = "synthetic-token";
  const x = setUp({ props: { GITHUB_TOKEN: token, BRANCH: "github_pat_synthetic", OUTPUT_PREFIX: token } });
  const text = JSON.stringify(preview(x).lines);
  assert.ok(!text.includes("github_pat_synthetic") && !text.includes(token));
  x.store.BRANCH = token + "..";
  assert.throws(() => preview(x), { message: "BRANCH is not a valid Git branch name: [redacted].." });

  const missing = setUp();
  missing.store.REPO = "";
  assert.throws(() => preview(missing), /Script property REPO is not set/);
});

test("a read-only configuration cannot write to GitHub", () => {
  const { ctx, github } = setUp();
  const c = { ...ctx.cfg_(), readOnly: true };
  for (const method of ["post", "put", "patch", "delete"]) {
    assert.throws(() => ctx.gh_(c, method, "https://api.github.com/repos/" + REPO, {}, [200]), /during a preview/);
  }
  assert.equal(github.calls.length, 0);
});
