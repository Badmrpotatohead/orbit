// orbit-discord SQLite store.
//
// Runtime note (#6503). This file used to open the store with node:sqlite's
// DatabaseSync so the installed plugin would not depend on Orbit's native
// better-sqlite3 build. That goal is unreachable on the runtime Orbit actually
// ships: Electron 33.4.11 embeds Node 20.18.3 and node:sqlite only exists in
// Node 22+, so every activation inside the app threw
//   ERR_UNKNOWN_BUILTIN_MODULE: No such built-in module: node:sqlite
// and the loader disabled the plugin. It only appeared to work because the
// machine's standalone Node is new enough.
//
// The store now prefers better-sqlite3 — the same native build the host already
// loads for queue.db, so nothing extra is compiled, shipped, or held open — and
// keeps DatabaseSync as a fallback for the standalone Node 22+ runs the original
// design cared about. Both drivers expose the exec / prepare / get / all / run /
// close subset this plugin uses.
//
// Resolution happens lazily inside initDb(). Requiring a native addon at module
// scope would pull it into every require() of this file, which is the
// dual-runtime hazard the rest of the repo avoids (see src/db-driver.js).

const { dirname, join } = require('node:path');
const { existsSync, mkdirSync } = require('node:fs');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS monitored_channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  channel_name TEXT,
  guild_name TEXT,
  poll_interval_minutes INTEGER DEFAULT 15,
  enabled INTEGER DEFAULT 1,
  last_seen_message_id TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS watch_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  value TEXT NOT NULL,
  priority TEXT DEFAULT 'normal',
  channel_id TEXT,
  enabled INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS message_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL,
  author_id TEXT,
  author_name TEXT,
  content TEXT,
  timestamp TEXT,
  flagged INTEGER DEFAULT 0,
  flag_reason TEXT,
  seen INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS orbit_digest_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

let _db = null;
let _driver = null;

/**
 * Directories that may own an Orbit-compatible node_modules, most authoritative
 * first. ORBIT_HOST_ROOT is published by src/plugins/plugin-host-root.js; the
 * process.resourcesPath entries cover a packaged app whose loader never ran; the
 * upward walk covers the bundled defaults/plugins copy and any plugin installed
 * inside a node_modules tree, where plain resolution already works.
 */
function hostRootCandidates() {
  const roots = [];
  const push = (candidate) => {
    if (candidate && !roots.includes(candidate)) roots.push(candidate);
  };

  push(process.env.ORBIT_HOST_ROOT);
  if (process.resourcesPath) {
    push(join(process.resourcesPath, 'app.asar.unpacked'));
    push(join(process.resourcesPath, 'app.asar'));
  }
  for (let dir = __dirname; ;) {
    push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return roots;
}

/**
 * Require better-sqlite3 and prove it actually works on this runtime.
 *
 * The require alone is not proof: better-sqlite3 defers loading its .node
 * binding until the first Database is constructed, so a build compiled for
 * another ABI (system Node opening an Electron build, or the reverse) imports
 * cleanly and only throws NODE_MODULE_VERSION later, at the first real open. A
 * throwaway in-memory open moves that failure into this function, where it is a
 * miss rather than a crash, and lets node:sqlite answer instead.
 */
function tryBetterSqlite(modulePath) {
  try {
    const BetterSqlite3 = require(modulePath);
    const probe = new BetterSqlite3(':memory:');
    probe.close();
    return BetterSqlite3;
  } catch {
    return null; // absent, broken, or built for another ABI
  }
}

/** The host's usable better-sqlite3 constructor, or null when none is. */
function loadBetterSqlite() {
  for (const root of hostRootCandidates()) {
    const modulePath = join(root, 'node_modules', 'better-sqlite3');
    let present = false;
    try { present = existsSync(modulePath); } catch { present = false; }
    if (!present) continue;
    const BetterSqlite3 = tryBetterSqlite(modulePath);
    if (BetterSqlite3) return BetterSqlite3;
  }
  return tryBetterSqlite('better-sqlite3');
}

/**
 * Pick the SQLite driver for this runtime. Cached: the answer cannot change
 * inside a process, and probing is filesystem work.
 */
function resolveSqliteDriver() {
  if (_driver) return _driver;

  const BetterSqlite3 = loadBetterSqlite();
  if (BetterSqlite3) {
    _driver = { name: 'better-sqlite3', open: (path) => new BetterSqlite3(path) };
    return _driver;
  }

  try {
    const { DatabaseSync } = require('node:sqlite');
    _driver = { name: 'node:sqlite', open: (path) => new DatabaseSync(path) };
    return _driver;
  } catch { /* Node < 22 has no node:sqlite — fall through to the error below */ }

  throw new Error(
    'no SQLite driver available: better-sqlite3 could not be resolved from the Orbit '
    + `install (ORBIT_HOST_ROOT=${process.env.ORBIT_HOST_ROOT || 'unset'}) and node:sqlite `
    + `requires Node 22+ (running Node ${process.versions.node})`,
  );
}

function initDb(log) {
  if (_db) return _db;
  const driver = resolveSqliteDriver();
  mkdirSync(__dirname, { recursive: true });
  const path = join(__dirname, 'data.db');
  _db = driver.open(path);
  _db.exec(SCHEMA);
  if (typeof log === 'function') log(`opened ${path} via ${driver.name}`);
  return _db;
}

function getDb() {
  return _db;
}

function closeDb() {
  if (!_db) return;
  try { _db.close(); } catch { /* ignore */ }
  _db = null;
}

module.exports = { initDb, getDb, closeDb, resolveSqliteDriver };
