// Tests for src/Code.gs under Node 22+ with stand-ins for Google Apps Script services.
//   node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  APPSSCRIPT_JSON_URL,
  PROMPT_MIME,
  createMockDrive,
  createMockDriveFile,
  createMockGitHub,
  gitBlobSha,
  loadScript,
  toSignedBytes,
} from "./helpers.mjs";

const FOLDER = "FOLDER_PLACEHOLDER";

function fieldKey(ctx, field) {
  return ctx.syncStateKey_(ctx.cfg_()) + "_" + field;
}

function retryJson(store) {
  return Object.entries(store).find(([key]) => /^SYNC_STATE_.*_RETRY_IDS$/.test(key))?.[1];
}

function cursorTime(store) {
  const entry = Object.entries(store).find(([key]) => /^SYNC_STATE_.*_CURSOR$/.test(key));
  return entry ? JSON.parse(entry[1])[0] : undefined;
}

test("blobSha_ matches git hash-object", () => {
  const { ctx } = loadScript();
  const bytes = toSignedBytes(Buffer.from("hello\n", "utf8"));
  assert.equal(ctx.blobSha_(bytes), "ce013625030ba8dba906f756967f9e9ca394464a");
});

test("render_ keeps turns, drops thoughts, records SHA-256 and configured prefix", () => {
  const { ctx } = loadScript();
  const doc = {
    runSettings: { model: "models/gemini-2.5-pro", thinkingBudget: -1, temperature: 0.3 },
    systemInstruction: { parts: [{ text: "Be concise." }, { text: "internal", thought: true }] },
    chunkedPrompt: {
      chunks: [
        { role: "user", text: "Explain blob hashing", tokenCount: 10 },
        { role: "model", text: "secret reasoning", isThought: true },
        {
          role: "model",
          parts: [
            { text: "Answer " },
            { text: "hidden thought", thought: true },
            { text: "part 2" },
          ],
        },
        { role: "user", driveDocument: { id: "PASTE_001" } },
        { role: "user", driveImage: { id: "IMG_001" } },
      ],
    },
  };
  const text = JSON.stringify(doc);
  const file = createMockDriveFile({ id: "CHAT_001", name: "Sample Chat", content: text });
  const md = ctx.render_(
    file,
    toSignedBytes(Buffer.from(text, "utf8")),
    "sample-chat--CHAT_001",
    "2026-12-01T14:44:28.123Z",
    "custom/dir/"
  );

  assert.match(md, /^# Drive chat: Sample Chat\n/);
  assert.ok(md.includes("- Drive file CHAT_001, modified 2026-12-01T14:44:28.123Z, copied by drive2git"));
  assert.ok(md.includes("- Record: custom/dir/chats/sample-chat--CHAT_001.json, SHA-256 " +
    createHash("sha256").update(text).digest("hex")));
  assert.match(md, /Model models\/gemini-2\.5-pro, thinking budget -1, temperature 0\.3/);
  assert.ok(md.includes("## System instruction\n\nBe concise."));
  assert.ok(md.includes("## Turn 1, user (10 tokens)\n\nExplain blob hashing"));
  assert.ok(md.includes("## Turn 2, model\n\nAnswer part 2"));
  assert.ok(md.includes("## Turn 3, user\n\n[attached Drive file PASTE_001]\n\n[attached Drive image IMG_001]"));
  assert.ok(!md.includes("secret reasoning"));
  assert.ok(!md.includes("hidden thought"));
  assert.ok(!md.includes("internal"));
});

function renderTurns(texts, extra = {}) {
  const { ctx } = loadScript();
  const doc = { chunkedPrompt: { chunks: texts.map((text, i) => ({ role: i % 2 ? "model" : "user", text })) }, ...extra };
  const raw = JSON.stringify(doc);
  const file = createMockDriveFile({ id: "IMG_1", name: extra.title || "Images", content: raw });
  return ctx.render_(file, toSignedBytes(Buffer.from(raw, "utf8")), "images--IMG_1", "2026-12-01T00:00:00.000Z");
}

test("render_ leaves no remote image or raw HTML live in a turn", () => {
  const md = renderTurns([
    "Look: ![x](https://example.com/a.png) and [![y](https://example.com/b.png)](https://example.com)",
    '<img src="https://example.com/c.png"> <IMG src="https://example.com/d.png">',
    '<picture><source srcset="https://example.com/e.png"></picture>',
  ]);
  assert.ok(!md.includes("!["));
  assert.ok(!md.includes("<"));
  assert.ok(md.includes("\\!\\[x](https://example.com/a.png)"));
  assert.ok(md.includes('&lt;img src="https://example.com/c.png">'));
});

test("render_ escapes images in the system instruction, title and model name", () => {
  const image = "![x](https://example.com/a.png)<img>";
  const md = renderTurns(["hi"], { title: image, systemInstruction: { text: image }, runSettings: { model: image } });
  assert.equal(md.split("\\!\\[x](https://example.com/a.png)&lt;img>").length - 1, 3);
  assert.ok(!md.includes("![") && !md.includes("<"));
});

test("render_ keeps fenced code as written and escapes the text around it", () => {
  const code = '```html\n<img src="a.png"> ![x](a.png)\n```';
  const inList = '- step\n\n  ~~~\n  <b>\n  ~~~';
  const md = renderTurns([`${code}\n<b>after</b>`, inList]);
  assert.ok(md.includes(`${code}\n&lt;b>after&lt;/b>`));
  assert.ok(md.includes(inList));
  // Four spaces are a fence only inside a list, so the fence stays and its code is escaped.
  assert.ok(renderTurns(["*   step\n    ```\n    <b>\n    ```"]).includes("    ```\n    &lt;b>\n    ```"));
});

test("render_ does not let an unclear code fence hide a live image", () => {
  const image = "![x](https://example.com/a.png)";
  const cases = [
    ["```\nnever closed", `\`\`\`js\n${image}`],
    [`- \`\`\`\n  code\n  \`\`\`\n  ${image}`],
    [`- a\n  \`\`\`\n${image}\n  \`\`\``],
    [`\`\`\`\ncode\n  \`\`\`\n${image}\n\`\`\``],
    [`> \`\`\`\n> code\n\n${image}`],
    [`\`\`\`\r${image}`],
  ];
  for (const texts of cases) assert.ok(!renderTurns(texts).includes("!["), JSON.stringify(texts));
});

test("syncChats stores the .json unchanged while the .md is escaped", () => {
  const raw = JSON.stringify({
    chunkedPrompt: { chunks: [{ role: "user", text: '![x](https://example.com/a.png) <img src="https://example.com/b.png">' }] },
  });
  const gh = createMockGitHub({ branches: { "drive2git-sync": {} } });
  const drive = createMockDrive(FOLDER, [createMockDriveFile({ id: "IMG_1", name: "Images", content: raw })]);
  const { ctx } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });
  ctx.syncChats();
  const files = gh.getBranchFiles("drive2git-sync");
  assert.equal(files["aistudio/chats/images--IMG_1.json"].toString("utf8"), raw);
  const md = files["aistudio/chats/images--IMG_1.md"].toString("utf8");
  assert.ok(!md.includes("![") && !md.includes("<"));
});

test("render_ is deterministic across runs so unchanged chats are not re-committed", async () => {
  const { ctx } = loadScript();
  const text = JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "hi" }] } });
  const file = createMockDriveFile({ id: "CHAT_DET", name: "Determinism", content: text });
  const bytes = toSignedBytes(Buffer.from(text, "utf8"));
  const one = ctx.render_(file, bytes, "determinism--CHAT_DET", "2026-12-01T14:44:28.123Z");
  await new Promise((r) => setTimeout(r, 5));
  const two = ctx.render_(file, bytes, "determinism--CHAT_DET", "2026-12-01T14:44:28.123Z");
  assert.equal(one, two);
});

test("render_ survives non-JSON records and empty chunks", () => {
  const { ctx } = loadScript();
  const nonJson = createMockDriveFile({ id: "BAD_1", name: "Broken", content: "not json" });
  const md1 = ctx.render_(nonJson, toSignedBytes(Buffer.from("not json")), "broken--BAD_1", "2026-12-01T00:00:00.000Z");
  assert.ok(md1.includes("The record is not JSON; see the .json file."));

  const empty = JSON.stringify({ chunkedPrompt: { chunks: [] } });
  const emptyFile = createMockDriveFile({ id: "EMPTY_1", name: "Empty", content: empty });
  const md2 = ctx.render_(emptyFile, toSignedBytes(Buffer.from(empty)), "empty--EMPTY_1", "2026-12-01T00:00:00.000Z");
  assert.ok(md2.includes("No turns found in this record; see the .json file."));
});

test("put_ skips identical content via Git Trees state and sends sha when updating", () => {
  const path = "aistudio/chats/sample--CHAT_1.json";
  const sameContent = "same content";
  const sameBytes = toSignedBytes(Buffer.from(sameContent, "utf8"));

  // Identical content already on branch -> skipped without GET /contents/ or PUT /contents/
  const gh1 = createMockGitHub({
    branches: { "drive2git-sync": { [path]: sameContent } },
  });
  const { ctx: ctx1 } = loadScript({ github: gh1.fetch });
  assert.equal(ctx1.put_(ctx1.cfg_(), path, sameBytes, "update"), 0);
  assert.equal(gh1.calls.filter((c) => c.method === "put").length, 0);
  assert.equal(gh1.calls.filter((c) => c.method === "get" && c.urlNoQuery.includes("/contents/")).length, 0);

  // Different content on branch -> sends existing blob sha from tree
  const oldSha = gitBlobSha("old content");
  const gh2 = createMockGitHub({
    branches: { "drive2git-sync": { [path]: "old content" } },
  });
  const { ctx: ctx2 } = loadScript({ github: gh2.fetch });
  assert.equal(ctx2.put_(ctx2.cfg_(), path, sameBytes, "update"), 1);
  const putCall = gh2.calls.find((c) => c.method === "put");
  assert.ok(putCall);
  assert.equal(putCall.body.sha, oldSha);
  assert.equal(putCall.body.branch, "drive2git-sync");
  assert.equal(Buffer.from(putCall.body.content, "base64").toString("utf8"), sameContent);
  assert.equal(gh2.calls.filter((c) => c.method === "get" && c.urlNoQuery.includes("/contents/")).length, 0);
});

function makePastes(count) {
  return Array.from({ length: count }, (_, i) => createMockDriveFile({
    id: "P" + i,
    name: "Paste " + i,
    content: "body " + i,
    mimeType: "text/plain",
    lastUpdated: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
  }));
}

test("twenty single-path writes share the initial recursive tree", () => {
  const gh = createMockGitHub({ branches: { "drive2git-sync": {} } });
  const drive = createMockDrive(FOLDER, makePastes(20));
  const { ctx } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });

  assert.equal(ctx.syncChats().written, 20);
  assert.equal(gh.calls.filter((r) => r.method === "put").length, 20);
  assert.equal(gh.calls.filter((r) => r.query === "recursive=1").length, 1);
});

test("a Contents commit on a different parent reloads the tree before the next paste", () => {
  const branch = "drive2git-sync";
  const third = "aistudio/pastes/paste-2--P2.txt";
  let moved = false;
  const gh = createMockGitHub({
    branches: { [branch]: {} },
    onRequest(req) {
      if (!moved && req.method === "put" && req.urlNoQuery.endsWith("paste-1--P1.txt")) {
        moved = true;
        gh.externalUpdate(branch, third, "external change");
      }
    },
  });
  const drive = createMockDrive(FOLDER, makePastes(3));
  const { ctx } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });

  assert.equal(ctx.syncChats().written, 3);
  assert.ok(moved);
  assert.equal(gh.calls.filter((r) => r.query === "recursive=1").length, 2);
  const puts = gh.calls.filter((r) => r.method === "put");
  assert.equal(puts.length, 3);
  assert.equal(puts[2].body.sha, gitBlobSha("external change"));
  assert.equal(gh.getBranchFiles(branch)[third].toString(), "body 2");
});

test("branch is created from the repository default branch when missing", () => {
  const gh = createMockGitHub({
    defaultBranch: "develop",
    initialFiles: { "README.md": "hello\n" },
  });
  const { ctx } = loadScript({
    props: { BRANCH: "sync/ai-notes" },
    github: gh.fetch,
  });

  const info = ctx.ensureBranch_(ctx.cfg_());
  assert.equal(info.defaultBranch, "develop");
  assert.equal(info.headCommitSha, gh.refs.get("develop"));
  assert.equal(gh.refs.get("sync/ai-notes"), gh.refs.get("develop"));
  const createCall = gh.calls.find((c) => c.method === "post" && c.urlNoQuery.endsWith("/git/refs"));
  assert.deepEqual(createCall.body, {
    ref: "refs/heads/sync/ai-notes",
    sha: gh.refs.get("develop"),
  });
});

test("refuses main, master, and any custom repository default branch (even if it exists)", () => {
  // Static checks in cfg_()
  assert.throws(() => loadScript({ props: { BRANCH: "main" } }).ctx.cfg_(), /must not be the default branch/);
  assert.throws(() => loadScript({ props: { BRANCH: "master" } }).ctx.cfg_(), /must not be the default branch/);

  // Dynamic check against GitHub default_branch = "trunk"
  const gh = createMockGitHub({
    defaultBranch: "trunk",
    initialFiles: { "README.md": "root\n" },
  });
  const drive = createMockDrive(FOLDER, [
    createMockDriveFile({ id: "CHAT_T1", name: "Test", content: "{}" }),
  ]);
  const { ctx } = loadScript({
    props: { BRANCH: "trunk" },
    github: gh.fetch,
    driveApp: drive.DriveApp,
  });

  assert.throws(() => ctx.syncChats(), /BRANCH \(trunk\) must not be the default branch \(trunk\)/);
  // Ensure no write API calls were attempted
  const writeCalls = gh.calls.filter((c) => c.method !== "get");
  assert.equal(writeCalls.length, 0);
});

test("configuration validation catches missing properties, bad REPO, bad BRANCH, bad OUTPUT_PREFIX, and HTTP errors", () => {
  assert.throws(() => loadScript({ props: { GITHUB_TOKEN: "" } }).ctx.cfg_(), /GITHUB_TOKEN is not set/);
  assert.throws(() => loadScript({ props: { REPO: "invalid-repo" } }).ctx.cfg_(), /REPO must be owner\/name/);
  assert.throws(() => loadScript({ props: { BRANCH: "bad..branch" } }).ctx.cfg_(), /not a valid Git branch name/);
  assert.throws(() => loadScript({ props: { OUTPUT_PREFIX: "../escape" } }).ctx.cfg_(), /invalid path segment/);
  assert.throws(() => loadScript({ props: { OUTPUT_PREFIX: "/leading" } }).ctx.cfg_(), /without leading slash/);
  assert.throws(() => loadScript({ props: { OUTPUT_PREFIX: "a\\b" } }).ctx.cfg_(), /without leading slash or backslashes/);

  // Normalization of OUTPUT_PREFIX
  assert.equal(loadScript().ctx.cfg_().OUTPUT_PREFIX, "aistudio/");
  assert.equal(loadScript({ props: { OUTPUT_PREFIX: "  notes/gemini  " } }).ctx.cfg_().OUTPUT_PREFIX, "notes/gemini/");
  assert.equal(loadScript({ props: { OUTPUT_PREFIX: "notes/gemini///" } }).ctx.cfg_().OUTPUT_PREFIX, "notes/gemini/");

  // HTTP error formatting carries status code and omits query string
  const { ctx } = loadScript();
  assert.throws(
    () => ctx.gh_(ctx.cfg_(), "get", "https://api.github.com/missing?secret=1", null, [200]),
    /GitHub GET https:\/\/api\.github\.com\/missing: HTTP 404/
  );
});

test("slug_ cleans titles and never leaves trailing hyphens or double hyphens", () => {
  const { ctx } = loadScript();
  assert.equal(ctx.slug_("Design Review: Part 2"), "design-review-part-2");
  assert.equal(ctx.slug_("!!!"), "untitled");
  assert.equal(ctx.slug_("foo---bar"), "foo-bar");
  // 59 a's + space + b -> slicing at 60 would end with '-' unless trimmed after slice
  const longTitle = "a".repeat(59) + " b";
  const slug = ctx.slug_(longTitle);
  assert.ok(!slug.endsWith("-"), `slug should not end with hyphen: ${slug}`);
  assert.ok(!slug.includes("--"), `slug should not contain double hyphen: ${slug}`);
});

test("files over 1 MiB sync via Git Blobs/Trees/Commits API without GET /contents/ and skip on repeat runs", () => {
  const largePadding = "x".repeat(1024 * 1024 + 512); // > 1 MiB
  const largeChatJson = JSON.stringify({
    runSettings: { model: "models/gemini-2.5-pro" },
    chunkedPrompt: {
      chunks: [{ role: "user", text: "Large prompt payload: " + largePadding }],
    },
  });
  const largePaste = "P".repeat(1024 * 1024 + 256);
  const smallChatJson = JSON.stringify({
    chunkedPrompt: { chunks: [{ role: "user", text: "Small follow-up chat" }] },
  });

  const drive = createMockDrive(FOLDER, [
    createMockDriveFile({
      id: "BIG_CHAT_1",
      name: "Oversized Chat",
      content: largeChatJson,
      mimeType: PROMPT_MIME,
      lastUpdated: "2026-12-01T10:00:00.000Z",
    }),
    createMockDriveFile({
      id: "BIG_PASTE_1",
      name: "Oversized Paste",
      content: largePaste,
      mimeType: "text/plain",
      lastUpdated: "2026-12-01T10:05:00.000Z",
    }),
    createMockDriveFile({
      id: "SMALL_CHAT_1",
      name: "Newer Chat",
      content: smallChatJson,
      mimeType: PROMPT_MIME,
      lastUpdated: "2026-12-02T10:00:00.000Z",
    }),
  ]);

  const gh = createMockGitHub({
    initialFiles: { "README.md": "repo\n" },
    contentsApiLimit: 1024 * 1024,
  });

  const { ctx, store } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });

  const run1 = ctx.syncChats();
  assert.equal(run1.failed, 0);
  assert.equal(run1.written, 3);
  assert.equal(run1.added, 5);
  assert.equal(cursorTime(store), "2026-12-02T10:00:00.000Z");

  // Never called GET /contents/
  assert.equal(gh.calls.filter((c) => c.method === "get" && c.urlNoQuery.includes("/contents/")).length, 0);
  // Used Git Blobs/Trees/Commits/Refs API for the > 1 MiB files
  assert.ok(gh.calls.some((c) => c.method === "post" && c.urlNoQuery.endsWith("/git/blobs")));
  assert.ok(gh.calls.some((c) => c.method === "post" && c.urlNoQuery.endsWith("/git/trees")));
  assert.ok(gh.calls.some((c) => c.method === "post" && c.urlNoQuery.endsWith("/git/commits")));
  assert.ok(gh.calls.some((c) => c.method === "patch" && c.urlNoQuery.includes("/git/refs/heads/")));

  const files = gh.getBranchFiles("drive2git-sync");
  assert.equal(files["aistudio/chats/oversized-chat--BIG_CHAT_1.json"].toString("utf8"), largeChatJson);
  assert.ok(files["aistudio/chats/oversized-chat--BIG_CHAT_1.md"].toString("utf8").includes("# Drive chat: Oversized Chat"));
  assert.equal(files["aistudio/pastes/oversized-paste--BIG_PASTE_1.txt"].toString("utf8"), largePaste);
  assert.equal(files["aistudio/chats/newer-chat--SMALL_CHAT_1.json"].toString("utf8"), smallChatJson);

  // Second run with same Drive state makes zero write calls
  const callsBeforeRun2 = gh.calls.length;
  const run2 = ctx.syncChats();
  assert.equal(run2.written, 0);
  assert.equal(run2.failed, 0);
  const run2Writes = gh.calls.slice(callsBeforeRun2).filter((c) => c.method !== "get");
  assert.equal(run2Writes.length, 0);
});

test("falls back to walking OUTPUT_PREFIX subtree when recursive Git tree is truncated", () => {
  const existingJson = JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "already synced" }] } });
  const existingFile = createMockDriveFile({
    id: "TRUNC_1",
    name: "Existing Chat",
    content: existingJson,
    lastUpdated: "2026-12-01T08:00:00.000Z",
  });

  // Pre-compute exact rendered Markdown so the branch already matches both files
  const previewCtx = loadScript({ props: { OUTPUT_PREFIX: "docs/ai/" } }).ctx;
  const expectedMd = previewCtx.render_(
    existingFile,
    toSignedBytes(Buffer.from(existingJson, "utf8")),
    "existing-chat--TRUNC_1",
    "2026-12-01T08:00:00.000Z",
    "docs/ai/"
  );

  const gh = createMockGitHub({
    truncateRecursiveTree: true,
    branches: {
      "drive2git-sync": {
        "docs/ai/chats/existing-chat--TRUNC_1.json": existingJson,
        "docs/ai/chats/existing-chat--TRUNC_1.md": expectedMd,
      },
    },
  });
  const drive = createMockDrive(FOLDER, [existingFile]);
  const { ctx } = loadScript({
    props: { OUTPUT_PREFIX: "docs/ai/" },
    github: gh.fetch,
    driveApp: drive.DriveApp,
  });

  const summary = ctx.syncChats();
  assert.equal(summary.written, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(gh.calls.filter((c) => c.method !== "get").length, 0);
});

test("per-file error is isolated, logged, queued in RETRY_IDS, LAST_SYNC advances, and next run retries without regressing LAST_SYNC", () => {
  let failFile1 = true;
  const file1 = createMockDriveFile({
    id: "FAIL_FIRST_1",
    name: "Flaky Chat",
    content: JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "flaky" }] } }),
    lastUpdated: "2026-12-01T10:00:00.000Z",
  });
  const file2 = createMockDriveFile({
    id: "GOOD_SECOND_2",
    name: "Healthy Chat",
    content: JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "healthy" }] } }),
    lastUpdated: "2026-12-02T10:00:00.000Z",
  });

  const drive = createMockDrive(FOLDER, [file1, file2]);
  const gh = createMockGitHub({
    initialFiles: { "README.md": "repo\n" },
    onRequest(req) {
      if (failFile1 && req.method === "put" && req.urlNoQuery.includes("FAIL_FIRST_1")) {
        return [500, { message: "Internal Server Error" }];
      }
      if (
        failFile1 &&
        req.method === "post" &&
        req.urlNoQuery.endsWith("/git/trees") &&
        req.body &&
        Array.isArray(req.body.tree) &&
        req.body.tree.some((item) => item.path.includes("FAIL_FIRST_1"))
      ) {
        return [500, { message: "Internal Server Error" }];
      }
      return null;
    },
  });

  const { ctx, store, errors } = loadScript({
    props: { GITHUB_TOKEN: "ghp_super_secret_value" },
    github: gh.fetch,
    driveApp: drive.DriveApp,
  });

  // Run 1: file1 fails, file2 succeeds, LAST_SYNC advances to file2's timestamp
  const run1 = ctx.syncChats();
  assert.equal(run1.failed, 1);
  assert.equal(run1.written, 1);
  assert.equal(run1.added, 2);
  assert.equal(run1.remainingRetries, 1);
  assert.equal(cursorTime(store), "2026-12-02T10:00:00.000Z");
  assert.deepEqual(JSON.parse(retryJson(store)), ["FAIL_FIRST_1"]);
  assert.ok(errors.some((e) => e.includes("FAIL_FIRST_1") && e.includes("HTTP 500")));
  assert.ok(errors.every((e) => !e.includes("ghp_super_secret_value")));

  const filesAfterRun1 = gh.getBranchFiles("drive2git-sync");
  assert.ok(filesAfterRun1["aistudio/chats/healthy-chat--GOOD_SECOND_2.json"]);
  assert.equal(filesAfterRun1["aistudio/chats/flaky-chat--FAIL_FIRST_1.json"], undefined);

  // Run 2: error clears; file1 is retried via getFileById even though LAST_SYNC is newer
  failFile1 = false;
  const run2 = ctx.syncChats();
  assert.equal(run2.failed, 0);
  assert.equal(run2.retried, 1);
  assert.equal(run2.written, 1);
  assert.equal(run2.added, 2);
  assert.equal(run2.remainingRetries, 0);
  assert.equal(retryJson(store), undefined);
  // LAST_SYNC must NOT regress back to 2026-12-01
  assert.equal(cursorTime(store), "2026-12-02T10:00:00.000Z");

  const filesAfterRun2 = gh.getBranchFiles("drive2git-sync");
  assert.ok(filesAfterRun2["aistudio/chats/flaky-chat--FAIL_FIRST_1.json"]);
  assert.ok(filesAfterRun2["aistudio/chats/flaky-chat--FAIL_FIRST_1.md"]);
});

test("retry queue drops trashed, moved, or deleted files cleanly", () => {
  const trashed = createMockDriveFile({
    id: "TRASHED_1",
    name: "Trashed",
    content: "{}",
    trashed: true,
    lastUpdated: "2026-12-01T09:00:00.000Z",
  });
  const movedOut = createMockDriveFile({
    id: "MOVED_1",
    name: "Moved Out",
    content: "{}",
    parents: ["OTHER_FOLDER"],
    lastUpdated: "2026-12-01T09:00:00.000Z",
  });
  const drive = createMockDrive(FOLDER, [trashed, movedOut]);
  const gh = createMockGitHub({ initialFiles: { "README.md": "repo\n" } });

  const { ctx, store } = loadScript({
    github: gh.fetch,
    driveApp: drive.DriveApp,
  });

  store[fieldKey(ctx, "CURSOR")] = JSON.stringify(["2026-12-02T00:00:00.000Z", "LAST_FILE"]);
  store[fieldKey(ctx, "RETRY_IDS")] = JSON.stringify(["TRASHED_1", "MOVED_1", "DELETED_1"]);
  const summary = ctx.syncChats();
  assert.equal(summary.failed, 0);
  assert.equal(summary.remainingRetries, 0);
  assert.equal(retryJson(store), undefined);
});

for (const state of ["trashed", "moved", "deleted", "wrapped not-found"]) {
  test(`a ${state} chat leaves both synced copies and their history intact`, () => {
    const chat = createMockDriveFile({
      id: "KEPT_1",
      name: "Keep",
      content: JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "Sample" }] } }),
      mimeType: PROMPT_MIME,
      lastUpdated: "2026-12-01T10:00:00.000Z",
    });
    const drive = createMockDrive(FOLDER, [chat]);
    const gh = createMockGitHub({ initialFiles: { "README.md": "repo\n" } });
    const { ctx, store } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });
    const branch = "drive2git-sync";
    assert.equal(ctx.syncChats().added, 2);
    const files = gh.getBranchFiles(branch);
    const history = gh.getCommitLog(branch);
    assert.ok(files["aistudio/chats/keep--KEPT_1.json"]);
    assert.ok(files["aistudio/chats/keep--KEPT_1.md"]);

    if (state === "trashed") chat._state.trashed = true;
    if (state === "moved") chat._state.parents = ["OTHER_FOLDER"];
    if (state === "deleted" || state === "wrapped not-found") drive.files.pop();
    if (state === "wrapped not-found") {
      drive.DriveApp.getFileById = () => { throw new Error("Drive lookup failed: File not found: KEPT_1"); };
    }

    // Exercise both discovery and the explicit lookup of a previously queued ID.
    store[fieldKey(ctx, "RETRY_IDS")] = JSON.stringify([chat.getId()]);
    const result = ctx.syncChats();
    assert.equal(result.failed, 0);
    assert.equal(result.remainingRetries, 0);
    assert.equal(result.removed, 0);
    assert.deepEqual(gh.getBranchFiles(branch), files);
    assert.deepEqual(gh.getCommitLog(branch), history);
  });
}

test("a wrapped not-found message does not hide a permission or rate-limit failure", () => {
  const { ctx } = loadScript();
  for (const message of [
    "Access denied: File not found: SAMPLE",
    "403 Forbidden: File not found: SAMPLE",
    "429 Too Many Requests: File not found: SAMPLE",
    "Profile not found: SAMPLE",
  ]) {
    assert.equal(ctx.isNotFoundError_(new Error(message)), false, message);
  }
  const message = "Lookup failed: File not found: SAMPLE";
  assert.equal(ctx.isNotFoundError_({ statusCode: 403, message }), false);
  assert.equal(ctx.isNotFoundError_({ code: 429, message }), false);
});

test("renaming a chat or paste in Drive moves files atomically without leaving stale copies", () => {
  const chatContent = JSON.stringify({
    chunkedPrompt: { chunks: [{ role: "user", text: "Architecture discussion" }] },
  });
  const chatFile = createMockDriveFile({
    id: "RENAME_CHAT_1",
    name: "Draft Architecture",
    content: chatContent,
    mimeType: PROMPT_MIME,
    lastUpdated: "2026-12-01T10:00:00.000Z",
  });
  const pasteFile = createMockDriveFile({
    id: "RENAME_PASTE_1",
    name: "Old Paste Title",
    content: "Original paste body\n",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:01:00.000Z",
  });
  const sameTitleOtherId = createMockDriveFile({
    id: "OTHER_CHAT_2",
    name: "Final Architecture",
    content: JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "Separate chat" }] } }),
    mimeType: PROMPT_MIME,
    lastUpdated: "2026-12-01T10:02:00.000Z",
  });

  const drive = createMockDrive(FOLDER, [chatFile, pasteFile, sameTitleOtherId]);
  const gh = createMockGitHub({
    initialFiles: {
      "README.md": "repo\n",
      "aistudio/chats/README.md": "User note that should never be removed\n",
    },
  });

  const { ctx } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });

  // Run 1: initial sync
  const run1 = ctx.syncChats();
  assert.equal(run1.failed, 0);
  let files = gh.getBranchFiles("drive2git-sync");
  assert.ok(files["aistudio/chats/draft-architecture--RENAME_CHAT_1.json"]);
  assert.ok(files["aistudio/chats/draft-architecture--RENAME_CHAT_1.md"]);
  assert.ok(files["aistudio/pastes/old-paste-title--RENAME_PASTE_1.txt"]);

  // Rename chat in Drive (same content) and rename+edit paste in Drive
  chatFile._state.name = "Final Architecture";
  chatFile._state.lastUpdated = new Date("2026-12-02T10:00:00.000Z");

  pasteFile._state.name = "Updated Paste Title";
  pasteFile._state.content = Buffer.from("Updated paste body\n", "utf8");
  pasteFile._state.lastUpdated = new Date("2026-12-02T10:01:00.000Z");

  const blobsBeforeRename = gh.calls.filter((c) => c.method === "post" && c.urlNoQuery.endsWith("/git/blobs")).length;
  const run2 = ctx.syncChats();
  assert.equal(run2.failed, 0);

  const blobCallsDuringRename = gh.calls
    .filter((c) => c.method === "post" && c.urlNoQuery.endsWith("/git/blobs"))
    .slice(blobsBeforeRename);
  // Raw chat .json blob SHA was reused without uploading it again:
  // only the re-rendered chat .md and the edited paste .txt needed POST /git/blobs.
  assert.equal(blobCallsDuringRename.length, 2);

  files = gh.getBranchFiles("drive2git-sync");
  // Old paths are gone
  assert.equal(files["aistudio/chats/draft-architecture--RENAME_CHAT_1.json"], undefined);
  assert.equal(files["aistudio/chats/draft-architecture--RENAME_CHAT_1.md"], undefined);
  assert.equal(files["aistudio/pastes/old-paste-title--RENAME_PASTE_1.txt"], undefined);

  // New paths exist with expected content
  assert.equal(files["aistudio/chats/final-architecture--RENAME_CHAT_1.json"].toString("utf8"), chatContent);
  const movedMd = files["aistudio/chats/final-architecture--RENAME_CHAT_1.md"].toString("utf8");
  assert.match(movedMd, /^# Drive chat: Final Architecture\n/);
  assert.ok(movedMd.includes("- Record: aistudio/chats/final-architecture--RENAME_CHAT_1.json, SHA-256 "));
  assert.equal(files["aistudio/pastes/updated-paste-title--RENAME_PASTE_1.txt"].toString("utf8"), "Updated paste body\n");

  // Sibling chat with same title and different Drive ID is untouched, as is unrelated README.md
  assert.ok(files["aistudio/chats/final-architecture--OTHER_CHAT_2.json"]);
  assert.equal(files["aistudio/chats/README.md"].toString("utf8"), "User note that should never be removed\n");
});

test("sync finds a chat moved into the folder behind the cursor without replaying known files", () => {
  let now = 0;
  const recent = createMockDriveFile({
    id: "RECENT", name: "Recent", content: "{}", lastUpdated: "2026-12-02T10:00:00Z",
  });
  const moved = createMockDriveFile({
    id: "MOVED", name: "Older", content: '{"version":1}', parents: ["ELSEWHERE"],
    lastUpdated: "2026-11-01T10:00:00Z",
  });
  const drive = createMockDrive(FOLDER, [recent, moved]);
  const github = createMockGitHub();
  const { ctx, store } = loadScript({ driveApp: drive.DriveApp, github: github.fetch, nowFn: () => now });

  assert.equal(ctx.syncChats().written, 1);
  const cursor = store[fieldKey(ctx, "CURSOR")];
  recent.getBlob = () => assert.fail("a known ID should not need a content read");
  moved._state.parents = [FOLDER];

  const result = ctx.syncChats();
  assert.equal(result.written, 1);
  assert.equal(result.failed, 0);
  assert.equal(store[fieldKey(ctx, "CURSOR")], cursor);
  const files = github.getBranchFiles("drive2git-sync");
  assert.equal(files["aistudio/chats/older--MOVED.json"].toString(), '{"version":1}');
  assert.ok(files["aistudio/chats/older--MOVED.md"]);

  const queries = drive.queries.length;
  assert.equal(ctx.syncChats().written, 0);
  assert.equal(drive.queries.length, queries + 1); // incremental search only
  now += 24 * 60 * 60 * 1000;
  assert.equal(ctx.syncChats().scanned, 0);
  assert.equal(drive.queries.length, queries + 3); // periodic ID check ran again
});

test("reconciliation resumes a partial folder scan and rechecks membership before copying", () => {
  let now = 0;
  const file = (id) => createMockDriveFile({
    id, name: id, content: "example", mimeType: "text/plain", lastUpdated: "2026-11-01T10:00:00Z",
  });
  const drive = createMockDrive(FOLDER, [createMockDriveFile({
    id: "RECENT", name: "Recent", content: "recent", mimeType: "text/plain", lastUpdated: "2026-12-02T10:00:00Z",
  })]);
  const github = createMockGitHub({
    onRequest(req) {
      if (req.method === "put" && req.urlNoQuery.includes("--FIRST")) now += 240_000;
      return null;
    },
  });
  const { ctx, store } = loadScript({ driveApp: drive.DriveApp, github: github.fetch, nowFn: () => now });
  assert.equal(ctx.syncChats().written, 1);
  const cursor = store[fieldKey(ctx, "CURSOR")];
  const movedOut = file("GONE");
  for (const item of [file("FIRST"), movedOut, file("LAST")]) drive.addFile(item);
  const partial = ctx.syncChats();
  assert.equal(partial.written, 1);
  assert.equal(partial.stoppedEarly, true);
  const queries = drive.queries.length;
  movedOut._state.parents = ["ELSEWHERE"];

  const resumed = ctx.syncChats();
  assert.equal(resumed.written, 1);
  assert.equal(resumed.stoppedEarly, false);
  assert.equal(drive.queries.length, queries + 1); // only the regular scan restarted
  assert.equal(store[fieldKey(ctx, "CURSOR")], cursor);
  const files = github.getBranchFiles("drive2git-sync");
  assert.ok(files["aistudio/pastes/last--LAST.txt"]);
  assert.equal(files["aistudio/pastes/gone--GONE.txt"], undefined);
});

test("the missing-ID sweep skips an unreadable ID and a retired file, but copies later files", () => {
  const file = (id, when) => createMockDriveFile({
    id, name: id, content: "sample", mimeType: "text/plain", lastUpdated: when,
  });
  const older = "2026-11-01T10:00:00Z";
  const drive = createMockDrive(FOLDER, [file("RECENT", "2026-12-04T10:00:00Z")]);
  const github = createMockGitHub();
  const { ctx, store } = loadScript({ driveApp: drive.DriveApp, github: github.fetch });
  assert.equal(ctx.syncChats().written, 1);
  const unreadable = file("UNREADABLE", older);
  let first = true;
  unreadable.getId = () => {
    if (first) { first = false; throw new Error("Drive could not read this ID"); }
    return "UNREADABLE";
  };
  const retired = file("RETIRED", older);
  const deadKey = fieldKey(ctx, "DEAD_LETTER");
  store[deadKey] = JSON.stringify(["RETIRED"]);
  for (const item of [unreadable, retired, file("LATER", older)]) drive.addFile(item);
  const result = ctx.syncChats();
  assert.equal(result.failed, 1);
  assert.equal(result.stoppedEarly, false);
  assert.equal(result.written, 1);
  const files = github.getBranchFiles("drive2git-sync");
  assert.ok(files["aistudio/pastes/later--LATER.txt"]);
  assert.equal(files["aistudio/pastes/retired--RETIRED.txt"], undefined);
  assert.deepEqual(JSON.parse(store[deadKey]), ["RETIRED"]);
  assert.ok(JSON.parse(store[fieldKey(ctx, "RECONCILE")]).nextAt);
  retired._state.lastUpdated = new Date("2026-12-05T10:00:00Z");
  assert.equal(ctx.syncChats().written, 1);
  assert.equal(store[deadKey], undefined);
});

test("an expired reconciliation token restarts safely and missed IDs use the normal retry queue", () => {
  const drive = createMockDrive(FOLDER, [
    createMockDriveFile({ id: "RECENT", name: "Recent", content: "{}", lastUpdated: "2026-12-02T10:00:00Z" }),
  ]);
  let unavailable = true;
  const github = createMockGitHub({
    onRequest(req) {
      if (unavailable && req.method === "put") return [503, { message: "Try later" }];
      return null;
    },
  });
  const { ctx, store } = loadScript({ driveApp: drive.DriveApp, github: github.fetch });
  assert.equal(ctx.syncChats().written, 1);
  const cursor = store[fieldKey(ctx, "CURSOR")];
  store[fieldKey(ctx, "RECONCILE")] = JSON.stringify({ token: "expired" });
  drive.addFile(createMockDriveFile({
    id: "OLD", name: "Old", content: "text", mimeType: "text/plain", lastUpdated: "2026-11-01T10:00:00Z",
  }));

  assert.equal(ctx.syncChats().failed, 1);
  assert.deepEqual(JSON.parse(retryJson(store)), ["OLD"]);
  unavailable = false;
  const retry = ctx.syncChats();
  assert.equal(retry.retried, 1);
  assert.equal(retry.written, 1);
  assert.equal(retry.remainingRetries, 0);
  assert.equal(store[fieldKey(ctx, "CURSOR")], cursor);
});

test("custom OUTPUT_PREFIX routes chats, pastes, and Markdown record paths", () => {
  const chat = createMockDriveFile({
    id: "PREFIX_1",
    name: "Custom Dir Chat",
    content: JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "hello" }] } }),
    lastUpdated: "2026-12-01T12:00:00.000Z",
  });
  const paste = createMockDriveFile({
    id: "PREFIX_2",
    name: "Custom Dir Paste",
    content: "paste body",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T12:01:00.000Z",
  });
  const drive = createMockDrive(FOLDER, [chat, paste]);
  const gh = createMockGitHub({ initialFiles: { "README.md": "repo\n" } });

  const { ctx } = loadScript({
    props: { OUTPUT_PREFIX: "archive/drive-chats" },
    github: gh.fetch,
    driveApp: drive.DriveApp,
  });

  const summary = ctx.syncChats();
  assert.equal(summary.written, 2);
  assert.equal(summary.added, 3);
  const files = gh.getBranchFiles("drive2git-sync");
  assert.ok(files["archive/drive-chats/chats/custom-dir-chat--PREFIX_1.json"]);
  assert.ok(files["archive/drive-chats/chats/custom-dir-chat--PREFIX_1.md"].toString("utf8")
    .includes("- Record: archive/drive-chats/chats/custom-dir-chat--PREFIX_1.json,"));
  assert.ok(files["archive/drive-chats/pastes/custom-dir-paste--PREFIX_2.txt"]);
});

test("setup and teardown manage only syncChats triggers and setup runs initial sync", () => {
  const drive = createMockDrive(FOLDER, [
    createMockDriveFile({
      id: "SETUP_1",
      name: "Initial Chat",
      content: JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "init" }] } }),
    }),
  ]);
  const gh = createMockGitHub({ initialFiles: { "README.md": "repo\n" } });

  const unrelatedTrigger = { getHandlerFunction: () => "otherHandler" };
  const staleSyncTrigger = { getHandlerFunction: () => "syncChats" };

  const { ctx, triggers } = loadScript({
    github: gh.fetch,
    driveApp: drive.DriveApp,
    initialTriggers: [unrelatedTrigger, staleSyncTrigger],
  });

  const summary = ctx.setup();
  assert.equal(summary.written, 1);
  assert.equal(summary.added, 2);
  assert.equal(triggers.length, 2);
  assert.equal(triggers[0], unrelatedTrigger);
  assert.equal(triggers[1].getHandlerFunction(), "syncChats");
  assert.equal(triggers[1].everyMinutes, 15);

  const removed = ctx.teardown();
  assert.equal(removed, 1);
  assert.deepEqual(triggers, [unrelatedTrigger]);
});

test("withScriptLock_ keeps failure flags and redacted stack frames when it releases the lock", () => {
  const token = "synthetic-token";
  const { ctx, isLockReleased } = loadScript({ props: { GITHUB_TOKEN: token } });
  const original = Object.assign(new Error("request failed for " + token), {
    statusCode: 429,
    githubRequest: true,
    rateLimited: true,
    retryAfterMs: 1200,
    response: token,
  });
  original.stack = original.message + "\n    at copyFile_ (Code:8)\n    at syncChats (" + token + ":4)";

  assert.throws(() => ctx.withScriptLock_(() => { throw original; }), (error) => {
    assert.equal(error.message, "request failed for [redacted]");
    assert.match(error.stack, /at copyFile_ \(Code:8\)/);
    assert.ok(!error.stack.includes(token));
    assert.equal(error.response, undefined);
    assert.equal(error.statusCode, 429);
    assert.equal(error.githubRequest, true);
    assert.equal(error.rateLimited, true);
    assert.equal(error.retryAfterMs, 1200);
    return true;
  });
  assert.equal(isLockReleased(), true);
});

test("withScriptLock_ passes on time budget errors and handles thrown strings", () => {
  const { ctx } = loadScript();
  assert.throws(() => ctx.withScriptLock_(() => {
    throw Object.assign(new Error("out of time"), { budgetExceeded: true });
  }), { budgetExceeded: true });
  assert.throws(() => ctx.withScriptLock_(() => { throw "password=example"; }), {
    message: "password=[redacted]",
  });
});

test("GitHub requests cap and round down their timeout without using the final-write reserve", () => {
  const deadline = 300_000;
  let now = 0;
  const timeouts = [];
  const { ctx } = loadScript({ nowFn: () => now, github: (_url, opt) => {
    timeouts.push(opt.timeoutSeconds);
    return { getResponseCode: () => 200, getContentText: () => "{}" };
  } });
  const c = { ...ctx.cfg_(), deadline };
  const read = () => ctx.gh_(c, "get", ctx.API + "/repos/" + c.REPO, null, [200]);
  read();
  now = deadline - 18_999;
  read();
  now = deadline - 15_999;
  assert.throws(read, { budgetExceeded: true });
  assert.deepEqual(timeouts, [30, 3]);
});

test("publishing a Contents commit or ref can use the final-write reserve, but not checkpoint time", () => {
  const deadline = 100_000;
  let now = deadline - 20_000;
  const requests = [];
  const { ctx } = loadScript({ nowFn: () => now, github: (_url, opt) => {
    requests.push([opt.method, opt.timeoutSeconds]);
    if (opt.method === "post") now += 4_000;
    return { getResponseCode: () => opt.method === "post" ? 201 : 200, getContentText: () => '{"sha":"example"}' };
  } });
  const c = { ...ctx.cfg_(), deadline };
  const state = () => ({ headCommitSha: "old", headTreeSha: "tree", byPath: {} });
  ctx.commitTreeChanges_(c, state(), [], "example");
  assert.deepEqual(requests, [["post", 5], ["post", 1], ["patch", 7]]);
  now = deadline - 6_000;
  ctx.put_(c, "example.txt", [65], "example", state());
  assert.deepEqual(requests.at(-1), ["put", 1]);
  now++;
  assert.throws(() => ctx.put_(c, "example.txt", [65], "example", state()), { budgetExceeded: true });
  assert.equal(requests.length, 4);
});

test("syncChats skips when script lock is held and stops cleanly at RUN_LIMIT_MS", () => {
  // Lock unavailable
  const locked = loadScript({ lockAvailable: false });
  assert.equal(locked.ctx.syncChats(), null);
  assert.equal(locked.isLockReleased(), false);

  // Time budget cutoff after first file
  let now = 1_000_000;
  const f1 = createMockDriveFile({
    id: "TIME_1",
    name: "First",
    content: "one",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:00:00.000Z",
  });
  const f2 = createMockDriveFile({
    id: "TIME_2",
    name: "Second",
    content: "two",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:05:00.000Z",
  });
  const drive = createMockDrive(FOLDER, [f1, f2]);
  const gh = createMockGitHub({
    initialFiles: { "README.md": "repo\n" },
    onRequest(req) {
      if (req.method === "put" && req.urlNoQuery.includes("TIME_1")) {
        now += 6 * 60 * 1000; // simulate 6 minutes elapsed during first file
      }
      return null;
    },
  });

  const { ctx, store, isLockReleased } = loadScript({
    github: gh.fetch,
    driveApp: drive.DriveApp,
    nowFn: () => now,
  });

  const run1 = ctx.syncChats();
  assert.equal(run1.stoppedEarly, true);
  assert.equal(run1.written, 1);
  assert.equal(cursorTime(store), "2026-12-01T10:00:00.000Z");
  assert.equal(isLockReleased(), true);

  // Next run resumes and picks up TIME_2
  const run2 = ctx.syncChats();
  assert.equal(run2.stoppedEarly, false);
  assert.equal(run2.written, 1);
  assert.equal(cursorTime(store), "2026-12-01T10:05:00.000Z");
});

test("src/appsscript.json specifies V8 runtime and minimal OAuth scopes", () => {
  const manifest = JSON.parse(readFileSync(APPSSCRIPT_JSON_URL, "utf8"));
  assert.equal(manifest.runtimeVersion, "V8");
  assert.equal(manifest.timeZone, "Etc/UTC");
  assert.deepEqual(manifest.oauthScopes, [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/script.external_request",
    "https://www.googleapis.com/auth/script.scriptapp",
  ]);
});

test("quickstart offline demo runs cleanly on a fresh clone", () => {
  const demoPath = fileURLToPath(new URL("../examples/local-demo.mjs", import.meta.url));
  const out = execFileSync(process.execPath, [demoPath], { encoding: "utf8" });
  assert.ok(out.includes("aistudio/chats/git-blob-hashing-notes--EXAMPLE_CHAT_001.json"));
  assert.ok(out.includes("aistudio/chats/git-blob-hashing-notes--EXAMPLE_CHAT_001.md"));
  assert.ok(out.includes("aistudio/pastes/attached-context-paste--EXAMPLE_PASTE_001.txt"));
  assert.ok(out.includes("# Drive chat: Git Blob Hashing Notes"));
  assert.ok(!out.includes("Internal draft reasoning"));
  assert.ok(!out.includes("hidden intermediate note"));
});

test("Drive blob read error is isolated without blocking newer files", () => {
  const badDriveFile = createMockDriveFile({
    id: "CORRUPT_DRIVE_1",
    name: "Unreadable Chat",
    content: "{}",
    lastUpdated: "2026-12-01T10:00:00.000Z",
    getBytesOverride: () => {
      throw new Error("Drive service error: unable to read blob");
    },
  });
  const goodFile = createMockDriveFile({
    id: "GOOD_AFTER_DRIVE_ERR",
    name: "Good Paste",
    content: "hello",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T11:00:00.000Z",
  });
  const drive = createMockDrive(FOLDER, [badDriveFile, goodFile]);
  const gh = createMockGitHub({ initialFiles: { "README.md": "repo\n" } });
  const { ctx, store, errors } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });

  const summary = ctx.syncChats();
  assert.equal(summary.failed, 1);
  assert.equal(summary.written, 1);
  assert.equal(cursorTime(store), "2026-12-01T11:00:00.000Z");
  assert.deepEqual(JSON.parse(retryJson(store)), ["CORRUPT_DRIVE_1"]);
  assert.ok(errors.some((e) => e.includes("CORRUPT_DRIVE_1")));
});

test("put_ writes >1 MiB payload via Git Blobs/Trees/Commits API", () => {
  const bigBuf = Buffer.alloc(1024 * 1024 + 16, 0x61);
  const gh = createMockGitHub({
    branches: { "drive2git-sync": { "README.md": "seed\n" } },
    contentsApiLimit: 1024 * 1024,
  });
  const { ctx } = loadScript({ github: gh.fetch });

  const wrote = ctx.put_(ctx.cfg_(), "aistudio/pastes/large--LARGE_1.txt", toSignedBytes(bigBuf), "large paste");
  assert.equal(wrote, 1);
  assert.equal(gh.calls.filter((c) => c.method === "put").length, 0);
  assert.equal(gh.calls.filter((c) => c.method === "post" && c.urlNoQuery.endsWith("/git/blobs")).length, 1);
  assert.equal(gh.getBranchFiles("drive2git-sync")["aistudio/pastes/large--LARGE_1.txt"].length, bigBuf.length);
});

test("ensureBranch_ reports a clear error when repository has no commits yet", () => {
  const gh = createMockGitHub({ emptyRepo: true });
  const { ctx } = loadScript({ github: gh.fetch });
  assert.throws(() => ctx.ensureBranch_(ctx.cfg_()), /has no commits yet/);
});

test("malformed scoped cursor and retry state recover by rescanning", () => {
  const gh = createMockGitHub({ initialFiles: { "README.md": "repo\n" } });
  const drive = createMockDrive(FOLDER, []);
  const { ctx, store } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });
  store[fieldKey(ctx, "CURSOR")] = "not-a-date";
  store[fieldKey(ctx, "RETRY_IDS")] = "{corrupt";
  assert.equal(ctx.syncChats().failed, 0);
  assert.ok(drive.queries[0].includes("1970-01-01T00:00:00.000Z"));
});

test("Drive IDs containing double hyphens parse and rename cleanly", () => {
  const paste = createMockDriveFile({
    id: "ID--WITH--DASHES",
    name: "First Name",
    content: "body\n",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:00:00.000Z",
  });
  const drive = createMockDrive(FOLDER, [paste]);
  const gh = createMockGitHub({ initialFiles: { "README.md": "repo\n" } });
  const { ctx } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });

  ctx.syncChats();
  paste._state.name = "Second Name";
  paste._state.lastUpdated = new Date("2026-12-02T10:00:00.000Z");
  ctx.syncChats();

  const files = gh.getBranchFiles("drive2git-sync");
  assert.equal(files["aistudio/pastes/first-name--ID--WITH--DASHES.txt"], undefined);
  assert.equal(files["aistudio/pastes/second-name--ID--WITH--DASHES.txt"].toString("utf8"), "body\n");
});

test("render_ merges consecutive chunks with the same role into one turn", () => {
  const { ctx } = loadScript();
  const doc = {
    chunkedPrompt: {
      chunks: [
        { role: "user", text: "Part A" },
        { role: "user", text: "Part B" },
        { role: "model", text: "Reply" },
      ],
    },
  };
  const text = JSON.stringify(doc);
  const file = createMockDriveFile({ id: "MERGE_1", name: "Merged", content: text });
  const md = ctx.render_(file, toSignedBytes(Buffer.from(text, "utf8")), "merged--MERGE_1", "2026-12-01T00:00:00.000Z");
  assert.ok(md.includes("## Turn 1, user\n\nPart A\n\nPart B\n\n## Turn 2, model\n\nReply\n"));
});

test("null-prototype lookup maps survive Object.prototype property names in paths, Drive IDs, and RETRY_IDS", () => {
  // (a) Existing branch file whose suffix after '--' is an Object.prototype key ('toString', 'constructor')
  const gh1 = createMockGitHub({
    branches: {
      "drive2git-sync": {
        "aistudio/chats/js-notes--toString.md": "# notes\n",
        "aistudio/chats/guide--constructor.md": "# guide\n",
      },
    },
  });
  const drive1 = createMockDrive(FOLDER, [
    createMockDriveFile({
      id: "constructor",
      name: "Constructor Paste",
      content: "body\n",
      mimeType: "text/plain",
      lastUpdated: "2026-12-01T10:00:00.000Z",
    }),
    createMockDriveFile({
      id: "toString",
      name: "ToString Paste",
      content: "body2\n",
      mimeType: "text/plain",
      lastUpdated: "2026-12-01T10:01:00.000Z",
    }),
  ]);
  const { ctx: ctx1 } = loadScript({ github: gh1.fetch, driveApp: drive1.DriveApp });
  const run1 = ctx1.syncChats();
  assert.equal(run1.failed, 0);
  assert.equal(run1.written, 2);

  // (b) RETRY_IDS containing 'toString', 'constructor', and '__proto__'
  const { ctx: ctx2, store: store2 } = loadScript();
  const key = fieldKey(ctx2, "RETRY_IDS");
  store2[key] = JSON.stringify(["toString", "constructor", "__proto__", "NORMAL_1"]);
  const loaded = ctx2.loadRetryIds_(ctx2.PropertiesService.getScriptProperties(), key);
  assert.deepEqual(Array.from(loaded), ["toString", "constructor", "__proto__", "NORMAL_1"]);

  // (c) Failing file with Drive ID '__proto__' is persisted in RETRY_IDS and counted in remainingRetries
  const protoFile = createMockDriveFile({
    id: "__proto__",
    name: "Proto Paste",
    content: "fail me",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:00:00.000Z",
    getBytesOverride: () => {
      throw new Error("Transient read failure");
    },
  });
  const gh3 = createMockGitHub({ initialFiles: { "README.md": "hi\n" } });
  const drive3 = createMockDrive(FOLDER, [protoFile]);
  const { ctx: ctx3, store: store3 } = loadScript({ github: gh3.fetch, driveApp: drive3.DriveApp });
  const run3 = ctx3.syncChats();
  assert.equal(run3.failed, 1);
  assert.equal(run3.remainingRetries, 1);
  assert.deepEqual(JSON.parse(retryJson(store3)), ["__proto__"]);
  assert.ok(retryJson(store2));
});

test("retry queue caps UTF-8 bytes, preserves old IDs, and holds the cursor during overflow", () => {
  // Outage with 220 failing pastes and one later healthy paste, then recovery
  let outage = true;
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
  const files = [];
  for (let i = 0; i < 220; i++) {
    files.push(createMockDriveFile({
      id: `FAIL_PASTE_${String(i).padStart(4, "0")}_${"X".repeat(25)}`,
      name: `Paste ${i}`,
      content: `body ${i}\n`,
      mimeType: "text/plain",
      lastUpdated: new Date(baseMs + i * 1000),
    }));
  }
  files.push(createMockDriveFile({
    id: `HEALTHY_PASTE_0220_${"Y".repeat(20)}`,
    name: "Healthy Paste 220",
    content: "healthy\n",
    mimeType: "text/plain",
    lastUpdated: new Date(baseMs + 220 * 1000),
  }));

  const drive = createMockDrive(FOLDER, files);
  const gh = createMockGitHub({
    initialFiles: { "README.md": "hi\n" },
    onRequest(req) {
      if (outage && req.method === "put" && req.urlNoQuery.includes("FAIL_PASTE_")) {
        return [503, { message: "Service Unavailable" }];
      }
      return null;
    },
  });

  const { ctx, store, errors } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });
  const run1 = ctx.syncChats();
  const persistedIds = JSON.parse(retryJson(store));
  assert.equal(run1.failed, persistedIds.length + 1);
  assert.equal(run1.written, 0);
  assert.equal(run1.stoppedEarly, true);
  assert.equal(run1.remainingRetries, persistedIds.length);
  assert.ok(Buffer.byteLength(retryJson(store), "utf8") <= 8000);
  assert.ok(errors.some((e) => /WARNING.*RETRY_IDS/i.test(e)));
  assert.equal(persistedIds[0], files[0].getId());
  assert.equal(Date.parse(cursorTime(store)), baseMs + (persistedIds.length - 1) * 1000);

  outage = false;
  const run2 = ctx.syncChats();
  assert.equal(run2.failed, 0);
  assert.equal(run2.remainingRetries, 0);
  assert.equal(retryJson(store), undefined);
  assert.equal(cursorTime(store), new Date(baseMs + 220 * 1000).toISOString());
  const syncedPastes = Object.keys(gh.getBranchFiles("drive2git-sync"))
    .filter((path) => path.startsWith("aistudio/pastes/"));
  assert.equal(syncedPastes.length, 221);

  const { ctx: ctxCap, store: storeCap } = loadScript();
  const key = fieldKey(ctxCap, "RETRY_IDS");
  const props = ctxCap.PropertiesService.getScriptProperties();
  ctxCap.saveRetryIds_(props, key, ["first"]);
  assert.throws(() => ctxCap.saveRetryIds_(props, key, ["first", "🚀".repeat(2000)]), /byte limit/);
  assert.deepEqual(JSON.parse(storeCap[key]), ["first"]);
});

test("ensureBranch_ handles HTTP 409 from empty GitHub repository with documented error", () => {
  const gh = createMockGitHub({ emptyRepo: true });
  const { ctx } = loadScript({ github: gh.fetch });
  assert.throws(
    () => ctx.ensureBranch_(ctx.cfg_()),
    /Default branch main has no commits yet; initialize the repository first/
  );
  // Confirm the mock returned HTTP 409 on the initial branch ref lookup
  const refCall = gh.calls.find((c) => c.method === "get" && c.urlNoQuery.includes("/git/ref/heads/drive2git-sync"));
  assert.ok(refCall);
  assert.equal(gh.fetch(refCall.url, { method: "get" }).getResponseCode(), 409);
});

test("render_ and syncChats survive valid JSON with null, primitive, array, or malformed chunks/parts", () => {
  const malformedBodies = [
    ["NULL_CHAT", "null"],
    ["ARR_CHAT", "[]"],
    ["STR_CHAT", "\"hello\""],
    ["BAD_CHUNKS", JSON.stringify({ chunkedPrompt: { chunks: "oops" } })],
    ["NULL_CHUNK", JSON.stringify({ chunkedPrompt: { chunks: [null, 42, { role: "user", parts: "hello" }] } })],
  ];
  const driveFiles = malformedBodies.map(([id, content], idx) =>
    createMockDriveFile({
      id,
      name: `Malformed ${idx}`,
      content,
      lastUpdated: new Date(Date.parse("2026-12-01T10:00:00.000Z") + idx * 1000),
    })
  );
  const drive = createMockDrive(FOLDER, driveFiles);
  const gh = createMockGitHub({ initialFiles: { "README.md": "hi\n" } });
  const { ctx, store, errors } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });

  const summary = ctx.syncChats();
  assert.equal(summary.failed, 0);
  assert.equal(summary.written, malformedBodies.length);
  assert.equal(summary.added, malformedBodies.length * 2);
  assert.equal(retryJson(store), undefined);
  assert.equal(errors.length, 0);

  const files = gh.getBranchFiles("drive2git-sync");
  for (const [id, content] of malformedBodies) {
    const idx = malformedBodies.findIndex(([mid]) => mid === id);
    assert.equal(files[`aistudio/chats/malformed-${idx}--${id}.json`].toString("utf8"), content);
    const md = files[`aistudio/chats/malformed-${idx}--${id}.md`].toString("utf8");
    assert.ok(md.includes("No turns found in this record; see the .json file."));
  }
});

test("setup() does not leave an active trigger behind when initial sync fails", () => {
  const gh = createMockGitHub({
    defaultBranch: "trunk",
    initialFiles: { "README.md": "hi\n" },
  });
  const drive = createMockDrive(FOLDER, []);
  const { ctx, triggers } = loadScript({
    props: { BRANCH: "trunk" },
    github: gh.fetch,
    driveApp: drive.DriveApp,
  });

  assert.throws(() => ctx.setup(), /BRANCH \(trunk\) must not be the default branch \(trunk\)/);
  assert.equal(triggers.length, 0);
});

test("per-file Drive RPC errors during folder scan and retry metadata checks are isolated", () => {
  // (a) Scan-phase per-file Drive error does not block healthy files
  const badScan = createMockDriveFile({
    id: "BAD_SCAN_1",
    name: "Bad Scan",
    content: "bad",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:00:00.000Z",
  });
  badScan.getMimeType = () => {
    throw new Error("Drive transient error in scan");
  };
  const goodScan = createMockDriveFile({
    id: "GOOD_SCAN_2",
    name: "Good Scan",
    content: "ok\n",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:01:00.000Z",
  });
  const drive1 = createMockDrive(FOLDER, [badScan, goodScan]);
  const gh1 = createMockGitHub({ initialFiles: { "README.md": "hi\n" } });
  const { ctx: ctx1, store: store1, errors: errors1 } = loadScript({
    github: gh1.fetch,
    driveApp: drive1.DriveApp,
  });
  const run1 = ctx1.syncChats();
  assert.equal(run1.failed, 1);
  assert.equal(run1.written, 1);
  assert.deepEqual(JSON.parse(retryJson(store1)), ["BAD_SCAN_1"]);
  assert.ok(errors1.some((e) => e.includes("BAD_SCAN_1")));
  assert.ok(gh1.getBranchFiles("drive2git-sync")["aistudio/pastes/good-scan--GOOD_SCAN_2.txt"]);

  // (b) Retry-loop metadata error on BAD_RETRY_1 does not abort GOOD_RETRY_2
  const badRetry = createMockDriveFile({
    id: "BAD_RETRY_1",
    name: "Bad Retry",
    content: "bad",
    mimeType: "text/plain",
    lastUpdated: "2026-11-30T10:00:00.000Z",
  });
  badRetry.getMimeType = () => {
    throw new Error("Drive RPC timeout");
  };
  const goodRetry = createMockDriveFile({
    id: "GOOD_RETRY_2",
    name: "Good Retry",
    content: "recovered\n",
    mimeType: "text/plain",
    lastUpdated: "2026-11-30T10:01:00.000Z",
  });
  const drive2 = createMockDrive(FOLDER, [badRetry, goodRetry]);
  // The branch already exists, so the saved cursor stays in force.
  const gh2 = createMockGitHub({
    initialFiles: { "README.md": "hi\n" },
    branches: { "drive2git-sync": { "README.md": "hi\n" } },
  });
  const { ctx: ctx2, store: store2, errors: errors2 } = loadScript({
    github: gh2.fetch,
    driveApp: drive2.DriveApp,
  });
  store2[fieldKey(ctx2, "CURSOR")] = JSON.stringify(["2026-12-02T00:00:00.000Z", "LAST_FILE"]);
  store2[fieldKey(ctx2, "RETRY_IDS")] = JSON.stringify(["BAD_RETRY_1", "GOOD_RETRY_2"]);
  const run2 = ctx2.syncChats();
  assert.equal(run2.failed, 1);
  assert.equal(run2.retried, 1);
  assert.equal(run2.written, 1);
  assert.deepEqual(JSON.parse(retryJson(store2)), ["BAD_RETRY_1"]);
  assert.ok(errors2.some((e) => e.includes("BAD_RETRY_1")));
  assert.ok(gh2.getBranchFiles("drive2git-sync")["aistudio/pastes/good-retry--GOOD_RETRY_2.txt"]);
});

test("loadBranchState_ fails loudly on non-JSON tree response or truncated subtree", () => {
  // (a) Non-JSON / HTML 200 on GET /git/trees/...?recursive=1
  const ghHtml = createMockGitHub({
    branches: { "drive2git-sync": { "aistudio/pastes/existing--EX_1.txt": "old\n" } },
    onRequest(req) {
      if (req.method === "get" && req.urlNoQuery.includes("/git/trees/") && req.query.includes("recursive=1")) {
        return [200, "<html>proxy error</html>"];
      }
      return null;
    },
  });
  const { ctx: ctxHtml } = loadScript({ github: ghHtml.fetch });
  assert.throws(
    () => ctxHtml.loadBranchState_(ctxHtml.cfg_(), ghHtml.refs.get("drive2git-sync")),
    /not a valid JSON object|missing tree array/
  );

  // (b) Truncated chats/ subtree throws instead of silently returning empty state
  const ghTrunc = createMockGitHub({
    truncateRecursiveTree: true,
    branches: { "drive2git-sync": { "aistudio/chats/sample--C1.json": "{}" } },
    onRequest(req) {
      if (req.method === "get" && req.urlNoQuery.includes("/git/trees/") && !req.query.includes("recursive=1")) {
        // Intercept only the deepest chats subtree call (3rd non-recursive tree call: root -> aistudio -> chats)
        const nonRecCount = ghTrunc.calls.filter(
          (c) => c.method === "get" && c.urlNoQuery.includes("/git/trees/") && !c.query.includes("recursive=1")
        ).length;
        if (nonRecCount === 3) {
          return [200, { sha: "fake-chats-tree", tree: [], truncated: true }];
        }
      }
      return null;
    },
  });
  const { ctx: ctxTrunc } = loadScript({ github: ghTrunc.fetch });
  assert.throws(
    () => ctxTrunc.loadBranchState_(ctxTrunc.cfg_(), ghTrunc.refs.get("drive2git-sync")),
    /truncated/
  );
});

test("config validation rejects traversal REPO, invalid Git branch names, .git/whitespace OUTPUT_PREFIX, and CRLF GITHUB_TOKEN", () => {
  // (a) REPO traversal and invalid owner/repo syntax
  for (const badRepo of ["../..", "owner/..", "./.", "../users", "owner/.", "-bad/repo", "owner--two/repo"]) {
    assert.throws(() => loadScript({ props: { REPO: badRepo } }).ctx.cfg_(), /REPO must be/, `expected REPO reject: ${badRepo}`);
  }
  assert.equal(loadScript({ props: { REPO: "example-org/my_repo.v2" } }).ctx.cfg_().REPO, "example-org/my_repo.v2");

  // (b) Branch names rejected by `git check-ref-format --branch`
  for (const badBranch of ["foo/.bar", "foo.lock/bar", "foo.", "-bad"]) {
    assert.throws(() => loadScript({ props: { BRANCH: badBranch } }).ctx.cfg_(), /not a valid Git branch name/, `expected BRANCH reject: ${badBranch}`);
  }
  assert.equal(loadScript({ props: { BRANCH: "@" } }).ctx.cfg_().BRANCH, "@");

  // (c) OUTPUT_PREFIX rejecting .git (case-insensitive) and whitespace-only segments
  for (const badPrefix of [".git", "foo/.git", "foo/.GIT/bar", "foo/   /bar"]) {
    assert.throws(() => loadScript({ props: { OUTPUT_PREFIX: badPrefix } }).ctx.cfg_(), /invalid path segment/, `expected OUTPUT_PREFIX reject: ${badPrefix}`);
  }

  // (d) GITHUB_TOKEN rejecting embedded CRLF / whitespace / control chars without leaking token value
  assert.throws(
    () => loadScript({ props: { GITHUB_TOKEN: "ghp_abc\r\nX-Injected: 1" } }).ctx.cfg_(),
    (err) => /whitespace or control characters/.test(err.message) && !err.message.includes("ghp_abc")
  );
});

test("chat commits (.json + .md) are atomic and mid-run 409/422 external commits recover in the same run", () => {
  // (a) Failure during a chat commit never leaves .json committed without .md
  const partialChat = createMockDriveFile({
    id: "PARTIAL_1",
    name: "Partial Chat",
    content: JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "hi" }] } }),
    lastUpdated: "2026-12-01T10:00:00.000Z",
  });
  let blobCalls = 0;
  const ghAtomic = createMockGitHub({
    initialFiles: { "README.md": "hi\n" },
    onRequest(req) {
      if (req.method === "put" && req.urlNoQuery.endsWith(".md")) {
        return [500, { message: "boom on md" }];
      }
      if (req.method === "post" && req.urlNoQuery.endsWith("/git/blobs")) {
        blobCalls++;
        if (blobCalls === 2) {
          return [500, { message: "boom on second blob" }];
        }
      }
      return null;
    },
  });
  const driveAtomic = createMockDrive(FOLDER, [partialChat]);
  const { ctx: ctxAtomic } = loadScript({ github: ghAtomic.fetch, driveApp: driveAtomic.DriveApp });
  const atomicRun = ctxAtomic.syncChats();
  assert.equal(atomicRun.written, 0);
  assert.equal(atomicRun.failed, 1);
  assert.equal(atomicRun.remainingRetries, 1);
  const atomicFiles = ghAtomic.getBranchFiles("drive2git-sync");
  assert.equal(atomicFiles["aistudio/chats/partial-chat--PARTIAL_1.json"], undefined);
  assert.equal(atomicFiles["aistudio/chats/partial-chat--PARTIAL_1.md"], undefined);

  // (b) External commit mid-run triggers 409 SHA mismatch on PUT /contents/, refreshes state, and succeeds in same run
  const f1 = createMockDriveFile({
    id: "F1",
    name: "First",
    content: "new first\n",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:00:00.000Z",
  });
  const f2 = createMockDriveFile({
    id: "F2",
    name: "Second",
    content: "new second\n",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:01:00.000Z",
  });
  let injectedExternalCommit = false;
  const ghConflict = createMockGitHub({
    branches: {
      "drive2git-sync": {
        "aistudio/pastes/first--F1.txt": "old first\n",
        "aistudio/pastes/second--F2.txt": "old second\n",
      },
    },
    onRequest(req) {
      if (!injectedExternalCommit && req.method === "put" && req.urlNoQuery.includes("second--F2.txt")) {
        injectedExternalCommit = true;
        ghConflict.externalUpdate("drive2git-sync", "aistudio/pastes/second--F2.txt", "external edit\n");
      }
      return null;
    },
  });
  const driveConflict = createMockDrive(FOLDER, [f1, f2]);
  const { ctx: ctxConflict, store: storeConflict } = loadScript({
    github: ghConflict.fetch,
    driveApp: driveConflict.DriveApp,
  });
  const conflictRun = ctxConflict.syncChats();
  assert.equal(conflictRun.failed, 0);
  assert.equal(conflictRun.written, 2);
  assert.equal(retryJson(storeConflict), undefined);
  assert.equal(
    ghConflict.getBranchFiles("drive2git-sync")["aistudio/pastes/second--F2.txt"].toString("utf8"),
    "new second\n"
  );

  // (c) External commit mid-run triggers 422 non-fast-forward on PATCH /git/refs/heads/, refreshes state, and succeeds
  const chat422 = createMockDriveFile({
    id: "CHAT_422",
    name: "Concurrent Chat",
    content: JSON.stringify({ chunkedPrompt: { chunks: [{ role: "user", text: "concurrent" }] } }),
    lastUpdated: "2026-12-01T10:02:00.000Z",
  });
  let injected422 = false;
  const gh422 = createMockGitHub({
    initialFiles: { "README.md": "hi\n" },
    onRequest(req) {
      if (!injected422 && req.method === "patch" && req.urlNoQuery.includes("/git/refs/heads/drive2git-sync")) {
        injected422 = true;
        gh422.externalUpdate("drive2git-sync", "NOTES.md", "external push\n");
      }
      return null;
    },
  });
  const drive422 = createMockDrive(FOLDER, [chat422]);
  const { ctx: ctx422, store: store422 } = loadScript({ github: gh422.fetch, driveApp: drive422.DriveApp });
  const run422 = ctx422.syncChats();
  assert.equal(run422.failed, 0);
  assert.equal(run422.written, 1);
  assert.equal(run422.added, 2);
  assert.equal(retryJson(store422), undefined);
  const files422 = gh422.getBranchFiles("drive2git-sync");
  assert.ok(files422["aistudio/chats/concurrent-chat--CHAT_422.json"]);
  assert.ok(files422["aistudio/chats/concurrent-chat--CHAT_422.md"]);
  assert.equal(files422["NOTES.md"].toString("utf8"), "external push\n");
});

test("parseLastSync_ requires strict 4-digit-year ISO-8601 UTC or offset timestamps", () => {
  const { ctx } = loadScript();
  assert.equal(ctx.parseLastSync_("1"), null);
  assert.equal(ctx.parseLastSync_("-000001-01-01T00:00:00.000Z"), null);
  assert.equal(ctx.parseLastSync_("+100000-01-01T00:00:00.000Z"), null);
  assert.equal(ctx.parseLastSync_("2026-12-01"), null);
  assert.equal(ctx.parseLastSync_("2026-12-01T12:00:00"), null);
  assert.equal(ctx.parseLastSync_("2026-12-01T12:00:00+09:00"), "2026-12-01T03:00:00.000Z");
  assert.equal(ctx.parseLastSync_("2026-12-01T12:00:00.123Z"), "2026-12-01T12:00:00.123Z");
});

test("render_ and commit messages handle null runSettings, thought-only chats, non-string text, newline titles, and merged tokenCount", () => {
  const { ctx } = loadScript();

  // (a) null thinkingBudget/temperature omitted, 0 preserved
  const docA = JSON.stringify({
    runSettings: { model: "gemini-2.5-pro", thinkingBudget: null, temperature: null },
    chunkedPrompt: { chunks: [{ role: "user", text: "hi", tokenCount: 0 }] },
  });
  const fileA = createMockDriveFile({ id: "FMT_A", name: "My Chat\n## Injected Heading", content: docA });
  const mdA = ctx.render_(fileA, toSignedBytes(Buffer.from(docA)), "my-chat--FMT_A", "2026-12-01T00:00:00.000Z");
  assert.ok(mdA.startsWith("# Drive chat: My Chat ## Injected Heading\n"));
  assert.ok(!mdA.includes("\n## Injected Heading"));
  assert.ok(mdA.includes("- Model gemini-2.5-pro\n"));
  assert.ok(!mdA.includes("thinking budget null"));
  assert.ok(!mdA.includes("temperature null"));
  assert.ok(mdA.includes("## Turn 1, user (0 tokens)"));

  // (b) thought-only chat emits "No turns found" note
  const docB = JSON.stringify({
    chunkedPrompt: { chunks: [{ role: "model", text: "only thought", isThought: true }] },
  });
  const fileB = createMockDriveFile({ id: "FMT_B", name: "Thoughts Only", content: docB });
  const mdB = ctx.render_(fileB, toSignedBytes(Buffer.from(docB)), "thoughts-only--FMT_B", "2026-12-01T00:00:00.000Z");
  assert.ok(mdB.includes("No turns found in this record; see the .json file."));
  assert.ok(!mdB.includes("only thought"));

  // (c) non-string truthy ch.text does not render as "[object Object]"
  const docC = JSON.stringify({
    chunkedPrompt: { chunks: [{ role: "user", text: { k: 1 }, parts: [{ text: "fallback text" }] }] },
  });
  const fileC = createMockDriveFile({ id: "FMT_C", name: "Obj Text", content: docC });
  const mdC = ctx.render_(fileC, toSignedBytes(Buffer.from(docC)), "obj-text--FMT_C", "2026-12-01T00:00:00.000Z");
  assert.ok(!mdC.includes("[object Object]"));
  assert.ok(mdC.includes("fallback text"));

  // (e) merged consecutive same-role chunks sum tokenCount
  const docE = JSON.stringify({
    chunkedPrompt: {
      chunks: [
        { role: "user", text: "Part 1", tokenCount: 10 },
        { role: "user", text: "Part 2", tokenCount: 25 },
      ],
    },
  });
  const fileE = createMockDriveFile({ id: "FMT_E", name: "Sum Tokens", content: docE });
  const mdE = ctx.render_(fileE, toSignedBytes(Buffer.from(docE)), "sum-tokens--FMT_E", "2026-12-01T00:00:00.000Z");
  assert.ok(mdE.includes("## Turn 1, user (35 tokens)"));

  // (d) newline in Drive title produces single-line commit message
  const gh = createMockGitHub({ initialFiles: { "README.md": "hi\n" } });
  const pasteNl = createMockDriveFile({
    id: "NL_PASTE",
    name: "Line1\r\nLine2",
    content: "body\n",
    mimeType: "text/plain",
  });
  const drive = createMockDrive(FOLDER, [pasteNl]);
  const { ctx: ctxSync } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });
  ctxSync.syncChats();
  const commitMsg = gh.getCommitLog("drive2git-sync")[0].message;
  assert.ok(!/[\r\n]/.test(commitMsg), `commit message should be single-line: ${JSON.stringify(commitMsg)}`);
});

test("slug_ handles null/undefined and copyFile_ rejects invalid Drive IDs containing path traversal or whitespace", () => {
  const { ctx } = loadScript();
  assert.equal(ctx.slug_(null), "untitled");
  assert.equal(ctx.slug_(undefined), "untitled");

  const badIdFile = createMockDriveFile({
    id: "../../README",
    name: "Escape",
    content: "pwned\n",
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:00:00.000Z",
  });
  const drive = createMockDrive(FOLDER, [badIdFile]);
  const gh = createMockGitHub({ initialFiles: { "README.md": "safe\n" } });
  const { ctx: ctxSync, errors } = loadScript({ github: gh.fetch, driveApp: drive.DriveApp });

  const summary = ctxSync.syncChats();
  assert.equal(summary.written, 0);
  assert.equal(summary.failed, 1);
  assert.ok(errors.some((e) => /Invalid Drive file ID/.test(e)));
  assert.deepEqual(Object.keys(gh.getBranchFiles("drive2git-sync")), ["README.md"]);
});

test("discovery counts UTF-8 array brackets and separators at the batch limit", () => {
  const when = "2026-01-01T00:00:00.000Z";
  const cursor = ["1970-01-01T00:00:00.000Z", ""];
  const ids = ["A", "Bé"];
  const pairs = ids.map((id) => [when, id]);
  const limit = Buffer.byteLength(JSON.stringify(pairs));
  function discover(maxBytes) {
    let index = 0;
    const drive = { getFolderById: () => ({ searchFiles: () => ({
      hasNext: () => index < ids.length,
      next: () => {
        const id = ids[index++];
        return { getId: () => id, getMimeType: () => "text/plain", getLastUpdated: () => new Date(when) };
      },
    }) }) };
    const { ctx } = loadScript({ driveApp: drive });
    ctx.MAX_DISCOVERY_BATCH_BYTES = maxBytes;
    const props = {
      getProperty: () => null,
      setProperties() {},
      setProperty() {},
    };
    const batch = ctx.discoverBatch_({ deadline: Date.now() + 300_000 }, props, "DISCOVERY", cursor, () => false);
    return { ids: Array.from(batch.items, ({ pair }) => pair[1]), more: batch.more };
  }
  assert.deepEqual(discover(limit), { ids, more: false });
  assert.deepEqual(discover(limit - 1), { ids: ["A"], more: true });
});

test("a GitHub fault that blocks every write does not dead-letter files, and they sync once it is fixed", () => {
  let now = Date.parse("2026-12-03T00:00:00.000Z");
  let denyWrites = false;
  const github = createMockGitHub({
    onRequest(req) {
      if (denyWrites && req.method !== "get") return [403, { message: "Resource not accessible by personal access token" }];
      return null;
    },
  });
  const files = ["A", "B", "C"].map((id, i) => createMockDriveFile({
    id, name: "File " + id, content: "v1 " + id + "\n", mimeType: "text/plain",
    lastUpdated: new Date(Date.parse("2026-12-01T00:00:00Z") + i * 1000),
  }));
  const drive = createMockDrive(FOLDER, files);
  const { ctx, store } = loadScript({ driveApp: drive.DriveApp, github: github.fetch, nowFn: () => now });
  assert.equal(ctx.syncChats().written, 3);

  // The token loses write access while every file is edited, for about 25 hours of 15-minute runs.
  denyWrites = true;
  files.forEach((f, i) => {
    f._state.content = Buffer.from("v2 " + f.getId() + "\n");
    f._state.lastUpdated = new Date(Date.parse("2026-12-02T00:00:00Z") + i * 1000);
  });
  let deadLettered = 0;
  for (let run = 0; run < 100; run++) {
    const summary = ctx.syncChats();
    deadLettered += summary.deadLettered;
    now += 15 * 60 * 1000;
  }
  assert.equal(deadLettered, 0);
  assert.equal(store[fieldKey(ctx, "DEAD_LETTER")], undefined);
  assert.equal(store[fieldKey(ctx, "ATTEMPT_A")], undefined);
  assert.deepEqual(JSON.parse(retryJson(store)).sort(), ["A", "B", "C"]);

  denyWrites = false;
  const fixed = ctx.syncChats();
  assert.equal(fixed.written, 3);
  assert.equal(fixed.remainingRetries, 0);
  const branch = github.getBranchFiles("drive2git-sync");
  for (const id of ["A", "B", "C"]) {
    assert.equal(branch[`aistudio/pastes/file-${id.toLowerCase()}--${id}.txt`].toString(), "v2 " + id + "\n");
  }
});

test("a GitHub failure counts against a file when other writes in the same run succeed", () => {
  let now = Date.parse("2026-12-03T00:00:00.000Z");
  const github = createMockGitHub({
    onRequest(req) {
      if (req.method === "put" && req.urlNoQuery.includes("--BAD")) return [403, { message: "Blocked by a path rule" }];
      return null;
    },
  });
  const bad = createMockDriveFile({
    id: "BAD", name: "Bad", content: "bad\n", mimeType: "text/plain", lastUpdated: "2026-12-01T00:00:00Z",
  });
  const good = createMockDriveFile({
    id: "GOOD", name: "Good", content: "good 0\n", mimeType: "text/plain", lastUpdated: "2026-12-01T00:00:01Z",
  });
  const drive = createMockDrive(FOLDER, [bad, good]);
  const { ctx, store } = loadScript({ driveApp: drive.DriveApp, github: github.fetch, nowFn: () => now });
  let deadLettered = 0;
  for (let run = 1; run <= 8; run++) {
    const summary = ctx.syncChats();
    deadLettered += summary.deadLettered;
    assert.equal(summary.written, 1, "the good file is written every run");
    // Edit the good file so that the next run also has a write that succeeds.
    good._state.content = Buffer.from("good " + run + "\n");
    good._state.lastUpdated = new Date(now + 1000);
    now += 6 * 60 * 60 * 1000;
  }
  assert.equal(deadLettered, 1);
  assert.deepEqual(JSON.parse(store[fieldKey(ctx, "DEAD_LETTER")]), ["BAD"]);
  assert.equal(retryJson(store), undefined);
});

test("a secondary-rate-limit 403 without headers pauses after one write", () => {
  let now = Date.parse("2026-12-03T00:00:00.000Z");
  let limited = true;
  const github = createMockGitHub({
    branches: { "drive2git-sync": {} },
    onRequest(req) {
      if (limited && req.method === "put") {
        return [403, { message: "You have exceeded a secondary rate limit" }];
      }
      return null;
    },
  });
  const files = ["ONE", "TWO"].map((id, index) => createMockDriveFile({
    id, name: "File " + id, content: "body " + id + "\n", mimeType: "text/plain",
    lastUpdated: new Date(now + index * 1000),
  }));
  const drive = createMockDrive(FOLDER, files);
  const { ctx, store } = loadScript({ driveApp: drive.DriveApp, github: github.fetch, nowFn: () => now });

  const first = ctx.syncChats();
  const writes = github.calls.filter((call) => call.method === "put");
  assert.equal(first.stoppedEarly, true);
  assert.equal(first.failed, 0);
  assert.equal(writes.length, 1);
  assert.equal(Number(store.GITHUB_PAUSE_UNTIL), now + 60_000);

  limited = false;
  const callsBefore = github.calls.length;
  now += 59_000;
  const paused = ctx.syncChats();
  assert.equal(paused.stoppedEarly, true);
  assert.equal(github.calls.length, callsBefore, "a paused run makes no GitHub calls");

  now += 1_000;
  assert.equal(ctx.syncChats().written, 2);
  assert.equal(store.GITHUB_PAUSE_UNTIL, undefined);
});
