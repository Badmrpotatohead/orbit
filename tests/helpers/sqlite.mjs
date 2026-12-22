// Runtime-selecting DatabaseSync for tests.
//
// Neither backend works everywhere:
//
//   node:sqlite      needs Node >= 22.5. Present under system Node (v25 here),
//                    ABSENT under Electron 33, which bundles Node 20.18.3. Tests
//                    importing it died at load with ERR_UNKNOWN_BUILTIN_MODULE,
//                    so the worktree/pool/integration suites could never run in
//                    the real runtime.
//
//   better-sqlite3   is rebuilt for the ELECTRON ABI by the postinstall
//                    electron-rebuild step, so it loads under Electron and fails
//                    under plain node with a NODE_MODULE_VERSION mismatch.
//
// Preferring the builtin and falling back to better-sqlite3 makes the same suite
// run under both, which is what Gate 1 needs. Do not "simplify" this to a single
// backend — that is how these suites became runtime-locked in the first place.
//
// better-sqlite3's prepare/run/get/all/exec/close surface matches the subset the
// tests use, and both return INTEGER columns as JS numbers, so assertions using
// === against numbers hold either way.
let Impl;
try {
  ({ DatabaseSync: Impl } = await import('node:sqlite'));
} catch {
  const mod = await import('better-sqlite3');
  const Database = mod.default ?? mod;
  Impl = class extends Database {
    constructor(filename, options = undefined) {
      if (!options || !Object.hasOwn(options, 'readOnly')) {
        super(filename, options);
        return;
      }
      const { readOnly, ...rest } = options;
      super(filename, { ...rest, readonly: readOnly });
    }
  };
}

export const DatabaseSync = Impl;
export default Impl;
