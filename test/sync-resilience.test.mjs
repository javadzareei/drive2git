import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createMockDrive, createMockDriveFile, createMockGitHub, loadScript } from "./helpers.mjs";

const FOLDER = "FOLDER_PLACEHOLDER";
const WHEN = "2026-12-02T12:00:00.000Z";

function paste(id, lastUpdated = WHEN, extra = {}) {
  return createMockDriveFile({
    id, name: "Sample " + id, content: "example\n", mimeType: "text/plain", lastUpdated, ...extra,
  });
}

function harness(files, options = {}) {
  const drive = createMockDrive(FOLDER, files);
  const github = options.github || createMockGitHub();
  return {
    drive, github,
    ...loadScript({ ...options, github: github.fetch, driveApp: drive.DriveApp }),
  };
}

function stateKey(instance, field) {
  return instance.ctx.syncStateKey_(instance.ctx.cfg_()) + "_" + field;
}

test("Sync retains an existing retry and leaves an unqueued candidate after the cursor", () => {
  const old = paste("OLD_ID", "2026-12-01T12:00:00.000Z");
  const newer = paste("NEW_ID");
  let available = false;
  const x = harness([old, newer], {
    github: createMockGitHub({
      onRequest(req) {
        if (!available && req.method === "put") return [503, { message: "Temporary service error" }];
        return null;
      },
    }),
  });
  x.ctx.MAX_RETRY_PROPERTY_BYTES = 12;
  const first = x.ctx.syncChats();
  assert.equal(first.remainingRetries, 1);
  assert.deepEqual(JSON.parse(x.store[stateKey(x, "RETRY_IDS")]), ["OLD_ID"]);
  assert.deepEqual(JSON.parse(x.store[stateKey(x, "CURSOR")]), ["2026-12-01T12:00:00.000Z", "OLD_ID"]);
  available = true;
  assert.equal(x.ctx.syncChats().written, 2);
  assert.equal(x.store[stateKey(x, "RETRY_IDS")], undefined);
});

test("Sync resumes shared timestamps by ID and budgets unordered discovery", () => {
  let now = 10_000;
  let delayDiscovery = true;
  let delayFirstWrite = true;
  const later = paste("ZZZ");
  const earlier = paste("AAA");
  const getMimeType = later.getMimeType;
  later.getMimeType = () => {
    if (delayDiscovery) {
      delayDiscovery = false;
      now += 300_000;
    }
    return getMimeType();
  };
  const x = harness([later, earlier], {
    nowFn: () => now,
    github: createMockGitHub({
      onRequest(req) {
        if (delayFirstWrite && req.method === "put" && req.urlNoQuery.includes("--AAA")) {
          delayFirstWrite = false;
          now += 300_000;
        }
        return null;
      },
    }),
  });
  const first = x.ctx.syncChats();
  assert.equal(first.stoppedEarly, true);
  assert.equal(first.written, 0);
  assert.ok(x.store[stateKey(x, "DISCOVERY")]);
  const next = x.ctx.syncChats();
  assert.equal(next.stoppedEarly, true);
  assert.equal(next.written, 1);
  assert.deepEqual(JSON.parse(x.store[stateKey(x, "CURSOR")]), [WHEN, "AAA"]);
  assert.equal(x.ctx.syncChats().written, 1);
  assert.equal(x.ctx.syncChats().scanned, 0);
});

test("Sync backfills after a branch change without replacing the old checkpoint", () => {
  const x = harness([paste("OLD", "2026-12-01T12:00:00.000Z"), paste("NEW")]);
  x.ctx.syncChats();
  const original = stateKey(x, "CURSOR");
  const previous = x.store[original];
  x.store.BRANCH = "archive-v2";
  const result = x.ctx.syncChats();
  assert.equal(result.written, 2);
  assert.equal(x.store[original], previous);
  assert.notEqual(stateKey(x, "CURSOR"), original);
  x.store.BRANCH = "drive2git-sync";
  assert.equal(x.ctx.syncChats().scanned, 0);
});

test("Sync setup leaves the existing trigger untouched when busy", () => {
  const trigger = { getHandlerFunction: () => "syncChats" };
  const { ctx, triggers } = loadScript({ lockAvailable: false, initialTriggers: [trigger] });
  assert.equal(ctx.setup(), null);
  assert.deepEqual(triggers, [trigger]);
});

test("Sync reloads the whole index after a failed write before diffing a rename", () => {
  const first = paste("AAA", "2026-12-01T12:00:00.000Z");
  const rename = paste("ZZZ");
  let failed = false;
  const github = createMockGitHub({
    onRequest(req) {
      if (!failed && req.method === "put" && req.urlNoQuery.includes("--AAA")) {
        failed = true;
        github.externalUpdate("drive2git-sync", "aistudio/pastes/older-title--ZZZ.txt", "example\n");
        return [503, { message: "Temporary service error" }];
      }
      return null;
    },
  });
  const x = harness([first, rename], { github });
  const summary = x.ctx.syncChats();
  assert.equal(summary.failed, 1);
  assert.equal(summary.written, 1);
  assert.equal(summary.added, 1);
  assert.equal(summary.updated, 0);
  assert.equal(summary.removed, 1);
  const paths = Object.keys(github.getBranchFiles("drive2git-sync"));
  assert.deepEqual(paths.filter((p) => p.includes("--ZZZ")), ["aistudio/pastes/sample-zzz--ZZZ.txt"]);
});

test("Sync reports Drive writes separately from destination paths", () => {
  const chat = createMockDriveFile({ id: "CHAT", name: "Sample", content: "{}", lastUpdated: WHEN });
  const x = harness([chat]);
  const first = x.ctx.syncChats();
  assert.deepEqual([first.written, first.added, first.updated, first.removed], [1, 2, 0, 0]);
  chat._state.name = "Renamed";
  chat._state.lastUpdated = new Date("2026-12-02T12:01:00.000Z");
  const rename = x.ctx.syncChats();
  assert.deepEqual([rename.written, rename.added, rename.updated, rename.removed], [1, 2, 0, 2]);
  chat._state.content = Buffer.from('{"version":2}');
  chat._state.lastUpdated = new Date("2026-12-02T12:02:00.000Z");
  const update = x.ctx.syncChats();
  assert.deepEqual([update.written, update.added, update.updated, update.removed], [1, 0, 2, 0]);
});

test("Sync bounds sanitized diagnostics and disables authenticated redirects", () => {
  const token = ["fixture", "authorization", "value"].join("-");
  const { ctx } = loadScript({ props: { GITHUB_TOKEN: token }, github(url, options) {
    assert.equal(options.followRedirects, false);
    return { getResponseCode: () => 200, getContentText: () => "{}" };
  } });
  const diagnostic = ctx.redactError_("Bearer " + token + "\n" + "x".repeat(500), token);
  assert.ok(!diagnostic.includes(token));
  assert.ok(!diagnostic.includes("\n"));
  assert.ok(diagnostic.length <= 200);
  assert.equal(ctx.gh_(ctx.cfg_(), "get", "https://api.github.com/repos/example-org/example-notes", null, [200]).code, 200);
});

test("Sync CI checks Apps Script syntax at the documented minimum Node release", () => {
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /22\.12\.0/);
  assert.match(workflow, /node --check < src\/Code\.gs/);
});
