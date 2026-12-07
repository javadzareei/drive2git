// Offline quickstart demo: runs src/Code.gs locally in Node.js with synthetic
// Drive and GitHub stand-ins (no network access or credentials required).
//   node examples/local-demo.mjs
import { readFileSync } from "node:fs";
import {
  PROMPT_MIME,
  createMockDrive,
  createMockDriveFile,
  createMockGitHub,
  loadScript,
} from "../test/helpers.mjs";

const FOLDER_ID = "EXAMPLE_FOLDER_ID";
const BRANCH = "drive2git-sync";
const REPO = "example-org/example-notes";

const sampleChat = readFileSync(new URL("./sample-chat.prompt.json", import.meta.url), "utf8");
const samplePaste = readFileSync(new URL("./sample-paste.txt", import.meta.url), "utf8");

const drive = createMockDrive(FOLDER_ID, [
  createMockDriveFile({
    id: "EXAMPLE_CHAT_001",
    name: "Git Blob Hashing Notes",
    content: sampleChat,
    mimeType: PROMPT_MIME,
    lastUpdated: "2026-12-01T10:00:00.000Z",
    parents: [FOLDER_ID],
  }),
  createMockDriveFile({
    id: "EXAMPLE_PASTE_001",
    name: "Attached Context Paste",
    content: samplePaste,
    mimeType: "text/plain",
    lastUpdated: "2026-12-01T10:05:00.000Z",
    parents: [FOLDER_ID],
  }),
]);

const gh = createMockGitHub({
  repo: REPO,
  defaultBranch: "main",
  initialFiles: { "README.md": "# Example Notes\n" },
});

const { ctx, store, logs } = loadScript({
  props: {
    GITHUB_TOKEN: "ghp_demo_placeholder",
    REPO,
    BRANCH,
    FOLDER_ID,
    OUTPUT_PREFIX: "aistudio/",
  },
  github: gh.fetch,
  driveApp: drive.DriveApp,
});

const firstRun = ctx.syncChats();
const secondRun = ctx.syncChats();

const syncedFiles = gh.getBranchFiles(BRANCH);
const paths = Object.keys(syncedFiles).filter((p) => p.startsWith("aistudio/")).sort();

console.log("First sync summary:", JSON.stringify(firstRun));
console.log("Second sync summary (idempotent):", JSON.stringify(secondRun));
console.log("Sync cursor:", store[firstRun.stateKey + "_CURSOR"]);
console.log("Synced paths on branch", BRANCH + ":");
for (const p of paths) {
  console.log("  -", p);
}
console.log("\nRendered Markdown preview:\n");
console.log(syncedFiles["aistudio/chats/git-blob-hashing-notes--EXAMPLE_CHAT_001.md"].toString("utf8"));
if (logs.length) {
  console.log("Script logs:");
  for (const line of logs) console.log(" ", line);
}
