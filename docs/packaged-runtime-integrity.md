# Packaged runtime integrity

Orbit's packaged app must not depend on a source file that electron-builder did
not emit. The `afterPack` hook runs `verify-packaged-runtime-imports.cjs` against
the completed `app.asar` and `app.asar.unpacked`. It parses static ESM imports,
re-exports, CommonJS `require()` calls, and `require.resolve()` calls in
production files under `src/`, `electron/`, and a root `main.js` when present
(test/spec files are not runtime entry points). Relative imports are followed
outside those roots. A missing target, or an entry marked as unpacked whose
physical file is absent, throws and fails every local and CI packaging command
before signing.

The complete Prompt #7389 resolved-edge snapshot is stored in
`context/verification/prompt-7389-packaged-runtime-imports.json`. Regenerate a
fresh inventory with `npm run verify:packaged-runtime-imports -- --json <path>`.

## Why `scripts/` is globbed

The former per-file allowlist was historical accretion, not an intentional size
budget. Git history shows the WSL contract and mobile-chat importer added in
separate incident fixes. The source-tree measurement at Prompt #7389 was 450
files / 3,957,441 bytes for `scripts/**/*`, versus 4 files / 13,889 bytes for
the old runtime allowlist: a 3,943,552-byte uncompressed source increase. This
small increase is preferable to another unbootable installer, and the emitted
archive check remains the build-stopping authority. Do not add `!` exclusions;
electron-builder has previously expanded this project's dependency payload when
any exclusion activated its separate `node_modules` matcher.

## Windows smoke gate

`npm run smoke:packaged-sidecar` launches `dist/win-unpacked/Orbit by
Sivants.exe` with an isolated config/profile, binds the production port 4853,
and requires `http://127.0.0.1:4853/api/health` plus the HTTP surface to answer
without fatal startup logs. The Windows release workflow runs it immediately
after `npm run dist:win`; a failure prevents draft-release artifact upload. It
is also available locally after any unpacked Windows build. The smoke refuses
to attach to an existing listener, so developers must stop their local Orbit
instance before using the production-port gate.

## Optional-import audit

- `scripts/wsl-node/package-contract.mjs`: recommend a later lazy import at the
  WSL/release operation boundary. Its data is optional on machines that never
  use WSL, but its synchronous consumers need an intentional async API change;
  converting only one import would leave the other static consumer and create a
  false sense of resilience.
- `scripts/import-mobile-chats.mjs`: recommend a later lazy import after the
  legacy chats directory is found. Import or migration failure should be logged
  as a degraded one-time migration rather than aborting the sidecar. Keep this
  separate from the packaging fix so startup-data semantics receive dedicated
  tests.
