import assert from "node:assert/strict";
import test from "node:test";
import { createMockDrive, createMockDriveFile, createMockGitHub, loadScript } from "./helpers.mjs";

const FOLDER = "FOLDER_PLACEHOLDER";
const WHEN = "2026-12-02T12:00:00.000Z";

function paste(id, mimeType = "text/plain") {
  return createMockDriveFile({ id, name: id, content: "example\n", mimeType, lastUpdated: WHEN });
}

function harness({ files, github, wrapIterator, nowFn, props }) {
  const drive = createMockDrive(FOLDER, files);
  const driveApp = drive.DriveApp;
  if (wrapIterator) {
    const getFolderById = driveApp.getFolderById;
    const resume = driveApp.continueFileIterator;
    driveApp.getFolderById = (id) => {
      const folder = getFolderById(id);
      return { searchFiles: (query) => wrapIterator(folder.searchFiles(query)) };
    };
    driveApp.continueFileIterator = (token) => wrapIterator(resume(token));
  }
  const x = loadScript({ driveApp, github: github.fetch, nowFn, props });
  const key = x.ctx.syncStateKey_(x.ctx.cfg_());
  return { ...x, key, drive };
}

test("a final Drive call at the deadline leaves a completed batch for the next run", () => {
  let now = 0;
  let slow = true;
  const x = harness({
    files: [paste("READY")],
    github: createMockGitHub(),
    nowFn: () => now,
    wrapIterator(iterator) {
      return {
        ...iterator,
        hasNext() {
          const hasNext = iterator.hasNext();
          if (!hasNext && slow) {
            slow = false;
            now += 300_000;
          }
          return hasNext;
        },
      };
    },
  });

  assert.equal(x.ctx.syncChats().written, 0);
  assert.ok(x.store[x.key + "_DISCOVERY"]);
  assert.equal(x.ctx.syncChats().written, 1);
  assert.equal(x.drive.queries.length, 1);
  assert.equal(x.store[x.key + "_DISCOVERY"], undefined);
});

test("a completed shared timestamp bucket resumes without enumerating copied entries", () => {
  let now = 0;
  let iteratorItems = 0;
  let copies = 0;
  const id = (i) => "SYNTHETIC_SHARED_TIMESTAMP_FILE_" + String(i).padStart(3, "0");
  const files = Array.from({ length: 130 }, (_, i) => paste(id(i))).reverse();
  const x = harness({
    files,
    github: createMockGitHub({
      onRequest(req) {
        if (req.method === "put" && ++copies % 45 === 0) now += 300_000;
        return null;
      },
    }),
    nowFn: () => now,
    wrapIterator(iterator) {
      return { ...iterator, next: () => { iteratorItems++; return iterator.next(); } };
    },
  });

  assert.equal(x.ctx.syncChats().written, 45);
  assert.deepEqual(JSON.parse(x.store[x.key + "_CURSOR"]), [WHEN, id(44)]);
  assert.ok(JSON.parse(x.store[x.key + "_DISCOVERY"]).count > 1);
  assert.equal(x.ctx.syncChats().written, 45);
  assert.equal(x.ctx.syncChats().written, 40);
  assert.deepEqual(JSON.parse(x.store[x.key + "_CURSOR"]), [WHEN, id(129)]);
  assert.equal(Object.keys(x.store).some((key) => key.startsWith(x.key + "_DISCOVERY")), false);
  assert.equal(iteratorItems, files.length);
  assert.equal(x.drive.queries.length, 1);
});

test("a bounded discovery window never copies past an evicted candidate", () => {
  const largeId = "C" + "X".repeat(89);
  const github = createMockGitHub();
  const x = harness({
    files: [paste("A"), paste("B"), paste(largeId), paste("D")],
    github,
  });
  x.ctx.MAX_DISCOVERY_BATCH_BYTES = 150;

  assert.equal(x.ctx.syncChats().written, 4);
  const copyPaths = github.calls.filter((req) => req.method === "put").map((req) => req.urlNoQuery);
  assert.deepEqual(copyPaths.map((path) => path.split("--").at(-1)), [
    "A.txt", "B.txt", largeId + ".txt", "D.txt",
  ]);
});

test("discovery yields at the copy reserve and resumes its iterator", () => {
  let now = 0;
  let iteratorItems = 0;
  const x = harness({
    files: [paste("FIRST"), paste("SECOND")],
    github: createMockGitHub(),
    nowFn: () => now,
    wrapIterator(iterator) {
      return {
        ...iterator,
        next() {
          if (++iteratorItems === 1) now += 240_000;
          return iterator.next();
        },
      };
    },
  });

  const first = x.ctx.syncChats();
  assert.equal(first.stoppedEarly, true);
  assert.equal(first.written, 0);
  assert.equal(iteratorItems, 1);
  assert.ok(x.store[x.key + "_DISCOVERY"]);
  assert.equal(x.ctx.syncChats().written, 2);
  assert.equal(x.drive.queries.length, 1);
});

test("removing an unsupported retry makes room for a newer failed file", () => {
  const obsolete = paste("OLD_ID", "application/octet-stream");
  const incoming = paste("NEW_ID");
  const x = harness({
    files: [obsolete, incoming],
    github: createMockGitHub({
      onRequest: (req) => req.method === "put" ? [503, { message: "Try later" }] : null,
    }),
  });
  x.ctx.MAX_RETRY_PROPERTY_BYTES = 12;
  x.store[x.key + "_RETRY_IDS"] = '["OLD_ID"]';

  const summary = x.ctx.syncChats();
  assert.equal(summary.stoppedEarly, false);
  assert.deepEqual(JSON.parse(x.store[x.key + "_RETRY_IDS"]), ["NEW_ID"]);
  assert.deepEqual(JSON.parse(x.store[x.key + "_CURSOR"]), [WHEN, "NEW_ID"]);
});

test("a transient MIME lookup error keeps the existing retry", () => {
  const file = paste("OLD_ID");
  file.getMimeType = () => { throw new Error("Temporary Drive error"); };
  const x = harness({ files: [file], github: createMockGitHub() });
  x.store[x.key + "_RETRY_IDS"] = '["OLD_ID"]';

  assert.equal(x.ctx.syncChats().remainingRetries, 1);
  assert.deepEqual(JSON.parse(x.store[x.key + "_RETRY_IDS"]), ["OLD_ID"]);
});

test("a repository made public is refused until explicitly allowed", () => {
  let isPrivate = true;
  const github = createMockGitHub({
    onRequest(req) {
      if (req.method === "get" && req.urlNoQuery.endsWith("/repos/example-org/example-notes")) {
        return [200, { default_branch: "main", private: isPrivate }];
      }
      return null;
    },
  });
  const x = harness({ files: [paste("FIRST")], github });

  assert.equal(x.ctx.syncChats().written, 1);
  x.drive.addFile(paste("SECOND"));
  isPrivate = false;
  const before = github.calls.length;
  assert.throws(() => x.ctx.syncChats(), /ALLOW_PUBLIC_DESTINATION/);
  assert.equal(github.calls.length, before + 1);

  x.store.ALLOW_PUBLIC_DESTINATION = "true";
  assert.equal(x.ctx.syncChats().written, 1);
});

test("unknown repository visibility blocks even an opted-in run", () => {
  const github = createMockGitHub({
    onRequest(req) {
      if (req.method === "get" && req.urlNoQuery.endsWith("/repos/example-org/example-notes")) {
        return [200, { default_branch: "main" }];
      }
      return null;
    },
  });
  const x = harness({ files: [paste("FIRST")], github, props: { ALLOW_PUBLIC_DESTINATION: "true" } });

  assert.throws(() => x.ctx.syncChats(), /Could not determine repository visibility/);
  assert.equal(github.calls.length, 1);
});
