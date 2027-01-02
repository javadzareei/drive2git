// ESLint setup. The Apps Script file is a classic script that runs with Google's built-in services as
// globals; everything else is a Node.js module.
import js from "@eslint/js";
import globals from "globals";

const appsScriptServices = [
  "ContentService",
  "DriveApp",
  "LockService",
  "Logger",
  "PropertiesService",
  "ScriptApp",
  "UrlFetchApp",
  "Utilities",
];

export default [
  // The documentation build writes minified bundles to site/; they are generated
  // output, not source, and are not committed.
  { ignores: ["site/**"] },
  js.configs.recommended,
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
  {
    files: ["src/**/*.gs"],
    languageOptions: {
      ecmaVersion: 2020,
      sourceType: "script",
      globals: {
        ...Object.fromEntries(appsScriptServices.map((name) => [name, "readonly"])),
        console: "readonly",
      },
    },
    rules: {
      // Triggers and the editor call top-level functions by name, so only unused locals are a mistake.
      // A caught error that is dropped on purpose has a comment or a fallback right below it.
      "no-unused-vars": ["error", { vars: "local", caughtErrors: "none" }],
      // Branch names, paths and log lines are checked for control characters on purpose.
      "no-control-regex": "off",
    },
  },
  {
    files: ["**/*.mjs", "**/*.js"],
    languageOptions: { ecmaVersion: 2024, sourceType: "module", globals: globals.node },
  },
];
