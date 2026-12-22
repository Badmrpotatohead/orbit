// ============================================================================
// Orbit — lazy SQLite driver boundary
// ----------------------------------------------------------------------------
// Keep native SQLite resolution here: importing a server module must not load a
// native addon before the runtime is known. The adapter object is the capability
// hook for a future node:sqlite implementation; callers only use getDatabase.
// ============================================================================

import { existsSync as fsExistsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { installQueueHistoryReads } from './queue-history.js';
import { beginBlockedSection, endBlockedSection } from './blocked-section-recorder.js';

const require = createRequire(import.meta.url);
let Database = null;

function assertTestDoesNotOpenProductionQueue(path) {
  if (process.env.ORBIT_TEST_QUEUE_GUARD !== '1') return;

  // Resolve this exactly as paths.js does at runtime.  Tests may use any
  // temporary ORBIT_CONFIG_DIR, but the operator's default queue is never a
  // legitimate test target.
  const productionQueue = resolve(
    process.env.ORBIT_TEST_PRODUCTION_QUEUE_DB || process.env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit'),
  );
  if (resolve(path) === productionQueue) {
    throw new Error(`Test harness refused to open the production queue database: ${productionQueue}`);
  }
}

// ── #8513 per-runtime native binding ─────────────────────────────────────────
// better-sqlite3 is not N-API: its compiled addon is tied to one runtime ABI,
// and an install has one build/Release/better_sqlite3.node (built for Electron
// today). A plain-Node server needs a second addon built for its own ABI. That
// addon lives beside the package at
//   <better-sqlite3 dir>/build-node-abi<process.versions.modules>/better_sqlite3.node
// `bindings` never searches that directory, so Electron cannot pick it up by
// accident, and it travels with (and is removed by reinstalling) the exact
// better-sqlite3 version whose JavaScript it must match.
//
// Rules, in order:
//   1. ORBIT_BETTER_SQLITE3_BINDING set -> that file; a missing file throws.
//   2. Electron (process.versions.electron) -> default; no nativeBinding option.
//   3. Plain Node with the per-ABI file present -> that file.
//   4. Otherwise -> default (unchanged behaviour).
export const BETTER_SQLITE3_BINDING_ENV = 'ORBIT_BETTER_SQLITE3_BINDING';

export function betterSqlite3PerAbiBindingPath(packageDir, abi) {
  return join(packageDir, `build-node-abi${abi}`, 'better_sqlite3.node');
}

function defaultBetterSqlite3PackageDir() {
  return dirname(require.resolve('better-sqlite3/package.json'));
}

/**
 * Decide which better-sqlite3 addon this runtime should load. Pure apart from
 * the injected seams, and resolves the package directory only for plain Node.
 * @returns {{ nativeBinding: string|null, source: 'env-override'|'electron-default'|'node-per-abi'|'node-default' }}
 */
export function resolveBetterSqlite3NativeBinding({
  versions = process.versions,
  env = process.env,
  existsSync = fsExistsSync,
  packageDir = defaultBetterSqlite3PackageDir,
} = {}) {
  const override = String(env?.[BETTER_SQLITE3_BINDING_ENV] || '').trim();
  if (override) {
    const overridePath = resolve(override);
    if (!existsSync(overridePath)) {
      throw new Error(`${BETTER_SQLITE3_BINDING_ENV} points to a better-sqlite3 binding that does not exist: ${overridePath}`);
    }
    return { nativeBinding: overridePath, source: 'env-override' };
  }
  if (versions?.electron) return { nativeBinding: null, source: 'electron-default' };
  const abi = String(versions?.modules || '').trim();
  if (abi) {
    let candidate = null;
    try {
      const dir = typeof packageDir === 'function' ? packageDir() : packageDir;
      if (dir) candidate = betterSqlite3PerAbiBindingPath(dir, abi);
    } catch { /* unresolvable package: the default load reports the real error */ }
    if (candidate && existsSync(candidate)) return { nativeBinding: candidate, source: 'node-per-abi' };
  }
  return { nativeBinding: null, source: 'node-default' };
}

/** Add the resolved binding to constructor options; never overrides a caller's own. */
export function withBetterSqlite3NativeBinding(options, resolution = resolveBetterSqlite3NativeBinding()) {
  if (!resolution?.nativeBinding) return options;
  if (options && Object.prototype.hasOwnProperty.call(options, 'nativeBinding')) return options;
  return { ...(options || {}), nativeBinding: resolution.nativeBinding };
}

const sqliteDriver = Object.freeze({
  load() {
    if (!Database) Database = require('better-sqlite3');
    return Database;
  },
  open(path, options) {
    const Driver = this.load();
    return new Driver(path, withBetterSqlite3NativeBinding(options));
  },
});

/**
 * Raw better-sqlite3 handle with the per-runtime binding, for callers that
 * opened better-sqlite3 directly (worker threads, read-only probes). Unlike
 * getDatabase it adds no transaction instrumentation and no queue-history
 * attachment, so those callers keep exactly the handle they had before.
 */
export function openNativeDatabase(path, options) {
  return sqliteDriver.open(path, options);
}

/**
 * Lazily open a SQLite database using Orbit's active synchronous driver.
 *
 * The sqliteDriver adapter is intentionally the only runtime-specific seam so
 * a future node:sqlite DatabaseSync swap remains contained in this module.
 */
export function getDatabase(path, options) {
  assertTestDoesNotOpenProductionQueue(path);
  const { queueHistory = basename(String(path)) === 'queue.db', ...driverOptions } = options || {};
  const db = instrumentTransactions(sqliteDriver.open(path, driverOptions));
  try { return queueHistory ? installQueueHistoryReads(db) : db; }
  catch (error) { db.close(); throw error; }
}

/**
 * Load the native binding without creating a database file.
 * Startup preflight used to open the live queue path, and that open created a
 * schema-less queue.db on a fresh install before the pre-migration snapshot.
 */
export function probeBetterSqlite3Binding({ openDatabase = getDatabase } = {}) {
  const database = openDatabase(':memory:');
  try {
    database.pragma('user_version');
  } finally {
    try { database.close(); } catch { /* the preflight caller classifies a failed close */ }
  }
}

// ── synchronous transaction attribution ──────────────────────────────────────
// better-sqlite3 is fully synchronous: a transaction holds the main thread for
// its whole body. There is no central withTransaction() helper in the tree —
// callers reach for db.transaction(...) directly in ~40 modules — so the ONE
// central seam is the handle itself, wrapped once here at open time.
//
// A transaction function carries .default/.deferred/.immediate/.exclusive
// variants, each of which is itself callable; every variant is wrapped so no
// call shape loses its record. Instrumentation never changes behaviour: on any
// failure the raw handle is returned untouched.

const TRANSACTION_MODES = ['default', 'deferred', 'immediate', 'exclusive'];

// #8046 — split a slow transaction into where its time went. A 24.6 s
// `sqlite-transaction:immediate` block (2026-10-06 00:18:47, the #7961 manual
// verdict write) could not be told apart as lock wait, body work or commit.
// `lock` runs from the call to the body's first line (BEGIN, including any
// busy wait), `body` is the caller's function, `finish` is COMMIT or ROLLBACK.
// Frames are reused per nesting depth so a fast transaction allocates nothing.
const phaseFrames = [];
let phaseDepth = 0;

function enterPhaseFrame(started) {
  const frame = phaseFrames[phaseDepth] || (phaseFrames[phaseDepth] = { started: 0, bodyStart: -1, bodyEnd: -1 });
  phaseDepth += 1;
  frame.started = started;
  frame.bodyStart = -1;
  frame.bodyEnd = -1;
  return frame;
}

function timedTransactionBody(fn) {
  return function timedBody(...args) {
    const frame = phaseFrames[phaseDepth - 1];
    if (frame) frame.bodyStart = performance.now();
    try {
      return fn.apply(this, args);
    } finally {
      if (frame) frame.bodyEnd = performance.now();
    }
  };
}

function transactionSectionOwner(mode, frame) {
  const owner = `sqlite-transaction:${mode}`;
  if (!frame) return owner;
  const finished = performance.now();
  const ms = value => Math.max(0, Math.round(value));
  // The body never ran: BEGIN failed (e.g. SQLITE_BUSY after the busy wait).
  if (frame.bodyStart < 0) return `${owner} lock=${ms(finished - frame.started)}ms body=none`;
  const bodyEnd = frame.bodyEnd < 0 ? finished : frame.bodyEnd;
  return `${owner} lock=${ms(frame.bodyStart - frame.started)}ms body=${ms(bodyEnd - frame.bodyStart)}ms finish=${ms(finished - bodyEnd)}ms`;
}

function wrapTransactionFunction(txn, mode) {
  if (typeof txn !== 'function') return txn;
  const wrapped = function instrumentedTransaction(...callArgs) {
    const started = beginBlockedSection();
    const frame = enterPhaseFrame(started);
    try {
      return txn.apply(this, callArgs);
    } finally {
      phaseDepth -= 1;
      endBlockedSection(started, 'sync-sqlite', transactionSectionOwner, mode, frame);
    }
  };
  for (const variant of TRANSACTION_MODES) {
    const inner = txn[variant];
    if (typeof inner === 'function') wrapped[variant] = wrapTransactionFunction(inner.bind(txn), variant);
  }
  return wrapped;
}

function instrumentTransactions(db) {
  try {
    if (!db || typeof db.transaction !== 'function' || db.__orbitTransactionInstrumented) return db;
    const rawTransaction = db.transaction.bind(db);
    Object.defineProperty(db, 'transaction', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function instrumentedTransactionFactory(fn) {
        const body = typeof fn === 'function' ? timedTransactionBody(fn) : fn;
        return wrapTransactionFunction(rawTransaction(body), 'default');
      },
    });
    Object.defineProperty(db, '__orbitTransactionInstrumented', {
      configurable: true, writable: true, enumerable: false, value: true,
    });
  } catch { /* attribution must never prevent a database from opening */ }
  return db;
}
