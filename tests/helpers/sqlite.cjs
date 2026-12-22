// CommonJS twin of ./sqlite.mjs, for tests that reach for DatabaseSync via
// require(). Same rule: prefer the node:sqlite builtin (system Node >= 22.5),
// fall back to the Electron-ABI better-sqlite3 under Electron 33 (Node 20.18.3).
// See sqlite.mjs for why neither backend alone is sufficient.
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  const Database = require('better-sqlite3');
  DatabaseSync = class extends Database {};
}

module.exports = { DatabaseSync };
