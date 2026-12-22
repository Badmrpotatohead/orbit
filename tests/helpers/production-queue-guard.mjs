// ============================================================================
// Orbit — production queue guard (test preload)
// ----------------------------------------------------------------------------
// scripts/run-electron-node-test.mjs injects this module with --import AND
// through NODE_OPTIONS, so it is evaluated by the test process, by every
// node:test worker, and by every child process a test spawns that inherits the
// environment. Its job is to arm src/db-driver.js:assertTestDoesNotOpenProduction
// Queue with the ONE path that must never be opened by a test: the operator's
// real queue database.
//
// WHY THIS IS NOT A ONE-LINER
// The original form recomputed ORBIT_TEST_PRODUCTION_QUEUE_DB from whatever
// ORBIT_CONFIG_DIR the *current* process happened to have. That is correct in
// the runner process and catastrophically wrong in a child: an isolated server
// launched with its own scratch ORBIT_CONFIG_DIR had its OWN sandbox queue.db
// relabelled "production", so db-driver refused to open it and the server exited
// 7 before ever reaching readiness. Every test that spawns a sandboxed server
// (tests/release-gate-pty-golden-5865.test.mjs, tests/pipeline-acceptance.test.mjs)
// was dead on arrival.
//
// The rule below pins the production path ONCE, in the first process of the
// tree, and every descendant inherits that pin verbatim:
//
//   1. An inherited ORBIT_TEST_PRODUCTION_QUEUE_DB is authoritative. A child
//      never re-derives the answer from its own (possibly scratch) config dir.
//   2. Otherwise derive from ORBIT_CONFIG_DIR — except that a config dir under
//      the OS temp directory is by construction a sandbox and can never be the
//      operator's queue, so that case falls back to the default ~/.orbit. This
//      keeps the guard armed even for a child spawned with a rebuilt env that
//      dropped the pin.
//   3. Otherwise the operator default, ~/.orbit/queue.db.
//
// Protection is therefore preserved in the direction that matters: the real
// user queue is still refused, in the runner and in every child, however the
// environment is reshaped. Only the false positive is removed.
// ============================================================================

import { installManagedChildProcessPolicy } from '../../src/managed-child-process.js';
installManagedChildProcessPolicy();

import { homedir, tmpdir } from 'node:os';
import {
  isAbsolute, join, relative, resolve, sep,
} from 'node:path';

/** True when `child` is the same path as, or nested inside, `parent`. */
export function isWithin(parent, child) {
  const from = resolve(String(parent || ''));
  const to = resolve(String(child || ''));
  if (from.toLowerCase() === to.toLowerCase()) return true;
  const rel = relative(from, to);
  if (!rel) return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

/**
 * Resolve the single queue.db path that tests must never open.
 *
 * Pure: every input is injected so both directions can be unit tested without
 * mutating the ambient process environment.
 *
 * @param {object} [options]
 * @param {Record<string,string|undefined>} [options.env] environment to read
 * @param {string} [options.home] user profile directory
 * @param {string} [options.temp] OS temp directory
 * @returns {string} absolute path to the protected queue database
 */
export function resolveProductionQueueDb({
  env = process.env,
  home = homedir(),
  temp = tmpdir(),
} = {}) {
  const defaultQueue = resolve(join(home, '.orbit'), 'queue.db');

  // (1) Already pinned by an ancestor. Never recompute.
  const pinned = String(env.ORBIT_TEST_PRODUCTION_QUEUE_DB || '').trim();
  if (pinned) return resolve(pinned);

  // (2) First process in the tree: the live config dir is the operator's,
  //     unless it is obviously a sandbox.
  const configDir = String(env.ORBIT_CONFIG_DIR || '').trim();
  if (!configDir) return defaultQueue;
  if (isWithin(temp, configDir)) return defaultQueue;
  return resolve(configDir, 'queue.db');
}

/** Arm the guard on the given environment object and return the pinned path. */
export function armProductionQueueGuard(env = process.env) {
  const productionQueue = resolveProductionQueueDb({ env });
  env.ORBIT_TEST_QUEUE_GUARD = '1';
  env.ORBIT_TEST_PRODUCTION_QUEUE_DB = productionQueue;
  return productionQueue;
}

armProductionQueueGuard(process.env);

// ----------------------------------------------------------------------------
// macOS: make stdout/stderr pipes synchronous in every test process.
//
// This preload is the one module guaranteed to run in the runner and in every
// node:test worker, so it is also where this has to live. On macOS, Node writes
// to pipes asynchronously (Linux and Windows pipes are synchronous), and
// --test-force-exit ends each worker with process.exit() as soon as its tests
// finish. Whatever the worker had queued for the parent was then dropped.
// Measured 2026-09-22 on the Mac mini, all 191 files of CI's set one at a time:
//   - tests/agent-transcript.test.js reported 5 or 12 of its 19 tests and exited
//     0; the whole set reported 1,180 tests instead of 1,376.
//   - a failing assertion carrying a large value was cut off mid-frame, the
//     parent waited forever for the rest, and 6 files never exited
//     (verdict-heal, publication-authority-census-6597, ...), which made the
//     release gate kill and fail whole 40-file batches.
// With the pipes set blocking, the same files reported all 19 tests and the
// large failure exited in about 0.2s, with --test-force-exit still applied.
if (process.platform === 'darwin') {
  for (const stream of [process.stdout, process.stderr]) {
    try { stream?._handle?.setBlocking?.(true); } catch { /* not a pipe/tty handle */ }
  }
}
