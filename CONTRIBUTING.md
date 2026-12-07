# Contributing

Contributions are welcome. Keep changes focused, English-only, and backed by automated tests.

## Development requirements

- Node.js 22.12 or newer (for running `npm test`, `node --test test/`, and the offline quickstart demo; `npm test` also works on earlier Node 22.x releases).
- No npm runtime or development dependencies.
- All runtime code in `src/Code.gs` must run under Google Apps Script's V8 runtime using only built-in Apps Script services (`DriveApp`, `UrlFetchApp`, `Utilities`, `LockService`, `PropertiesService`, `ScriptApp`, `console`).

## Running tests locally

```bash
npm test
node --check < src/Code.gs
node --test test/
node examples/local-demo.mjs
```

These commands run completely offline with zero network calls and zero credentials.

## Coding guidelines

1. **JSDoc and tests**: every public function in `src/Code.gs` must include a JSDoc docstring with parameter and return types, plus unit/integration test coverage in `test/code.test.mjs`.
2. **Minimal OAuth scopes**: avoid adding Google OAuth scopes to `src/appsscript.json` unless strictly required and explicitly documented in `README.md` and `SECURITY.md`.
3. **No real secrets or identifiers**: never commit real GitHub tokens, real Google Drive file/folder IDs, personal email addresses, or real chat exports. Use tiny synthetic fixtures and obvious placeholders only.
4. **Respect service terms**: never add code that bypasses GitHub or Google Apps Script quotas, rate limits, or access controls.
5. **Deterministic output**: keep `render_()` deterministic (no wall-clock timestamps) so unchanged chats never trigger redundant commits.

## Pull request checklist

- [ ] `npm test` and `node --test test/` pass on Node 22.12 or newer.
- [ ] `node --check < src/Code.gs` passes.
- [ ] `node examples/local-demo.mjs` runs cleanly.
- [ ] New behavior and bug fixes have regression tests in `test/code.test.mjs`.
- [ ] Documentation (`README.md`, `docs/DESIGN.md`, `SECURITY.md`) reflects any property, scope, or behavior changes.
