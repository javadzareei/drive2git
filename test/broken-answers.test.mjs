import assert from "node:assert/strict";
import test from "node:test";
import { createMockDrive, createMockDriveFile, createMockGitHub, loadScript } from "./helpers.mjs";

const FOLDER = "FOLDER_PLACEHOLDER";

function harness(githubOptions) {
  const file = createMockDriveFile({
    id: "PASTE_ID", name: "Sample paste", content: "example\n", mimeType: "text/plain",
    lastUpdated: "2026-12-02T12:00:00.000Z",
  });
  const github = createMockGitHub(githubOptions);
  return { github, ...loadScript({ github: github.fetch, driveApp: createMockDrive(FOLDER, [file]).DriveApp }) };
}

// Answers the recursive listing of the whole tree with `body`.
function brokenTree(body) {
  return {
    onRequest: (req) =>
      req.method === "get" && req.urlNoQuery.includes("/git/trees/") && req.url.includes("recursive=1")
        ? [200, body] : null,
  };
}

test("Sync refuses a tree answer without a tree array", () => {
  const { ctx } = harness(brokenTree({ sha: "a".repeat(40), truncated: false }));
  assert.throws(() => ctx.syncChats(), /GitHub GET \/git\/trees response missing tree array/);
});

test("Sync refuses a truncated tree answer without a root sha", () => {
  const { ctx } = harness(brokenTree({ tree: [], truncated: true }));
  assert.throws(() => ctx.syncChats(), /GitHub GET \/git\/trees response is truncated and missing root tree sha/);
});

test("Sync refuses a subtree answer without a tree array", () => {
  const { ctx } = harness({
    truncateRecursiveTree: true,
    onRequest: (req) =>
      req.method === "get" && req.urlNoQuery.includes("/git/trees/") && !req.url.includes("recursive=1")
        ? [200, { sha: "a".repeat(40) }] : null,
  });
  assert.throws(() => ctx.syncChats(), /GitHub GET \/git\/trees \([^)]+\) response missing tree array/);
});

test("Sync keeps a file for retry when GitHub creates a blob without a sha", () => {
  let broken = true;
  const { ctx, github } = harness({
    onRequest: (req) => (broken && req.method === "post" && req.urlNoQuery.endsWith("/git/blobs") ? [201, {}] : null),
  });
  ctx.CONTENTS_API_LIMIT_BYTES = 4;
  const first = ctx.syncChats();
  assert.equal(first.written, 0);
  assert.equal(first.failed, 1);
  assert.equal(first.remainingRetries, 1);
  // Without the check, the missing sha would go into a new tree.
  assert.equal(github.calls.some((req) => req.method === "post" && req.urlNoQuery.endsWith("/git/trees")), false);

  broken = false;
  const second = ctx.syncChats();
  assert.equal(second.written, 1);
  assert.equal(second.remainingRetries, 0);
});

test("Sync reports a branch that GitHub refuses to create", () => {
  const { ctx } = harness({
    onRequest: (req) =>
      req.method === "post" && req.urlNoQuery.endsWith("/git/refs") ? [422, { message: "Validation Failed" }] : null,
  });
  assert.throws(() => ctx.syncChats(), /GitHub refused to create branch drive2git-sync \(HTTP 422\)/);
});
