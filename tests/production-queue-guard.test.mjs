// ============================================================================
// Orbit — production queue guard, both directions
// ----------------------------------------------------------------------------
// The guard exists to make one mistake impossible: a test opening the
// operator's real ~/.orbit/queue.db. It broke by becoming too eager — in a
// child process with its own scratch ORBIT_CONFIG_DIR it relabelled the SANDBOX
// queue as production, so src/db-driver.js refused to open it and every
// sandboxed server exited before readiness.
//
// This file pins both directions:
//   REFUSED  — the real user queue is still rejected, in the runner process and
//              in a child whose env was rebuilt around a scratch config dir.
//   ALLOWED  — a scratch queue.db under the OS temp directory opens normally.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/production-queue-guard.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { getDatabase } from '../src/db-driver.js';
import {
  armProductionQueueGuard,
  resolveProductionQueueDb,
} from './helpers/production-queue-guard.mjs';

const HOME = 'C:\\Users\\operator';
const TEMP = path.join(os.tmpdir());
const REAL_CONFIG = path.join(HOME, '.orbit');
const REAL_QUEUE = path.join(REAL_CONFIG, 'queue.db');

const scratchConfig = suffix => path.join(TEMP, `orbit-guard-unit-${suffix}`, 'orbit-state');

test('resolveProductionQueueDb pins the operator queue, never the caller’s scratch dir', () => {
  // (1) Runner process, operator config dir: derive from it.
  assert.equal(
    resolveProductionQueueDb({ env: { ORBIT_CONFIG_DIR: REAL_CONFIG }, home: HOME, temp: TEMP }),
    path.resolve(REAL_QUEUE),
    'the operator config dir must resolve to the operator queue',
  );

  // (2) Runner process, no config dir at all: the default profile queue.
  assert.equal(
    resolveProductionQueueDb({ env: {}, home: HOME, temp: TEMP }),
    path.resolve(REAL_QUEUE),
    'an unset ORBIT_CONFIG_DIR must still protect ~/.orbit/queue.db',
  );

  // (3) THE REGRESSION. A child running with a scratch config dir must NOT have
  //     its own sandbox queue declared production — but the guard must stay
  //     armed against the real one.
  const scratch = scratchConfig('regression');
  const derived = resolveProductionQueueDb({
    env: { ORBIT_CONFIG_DIR: scratch },
    home: HOME,
    temp: TEMP,
  });
  assert.notEqual(
    derived, path.resolve(scratch, 'queue.db'),
    'a scratch config dir under the OS temp directory must never be treated as production',
  );
  assert.equal(derived, path.resolve(REAL_QUEUE), 'the guard must fall back to the operator queue');

  // (4) An inherited pin is authoritative and survives any config-dir change.
  assert.equal(
    resolveProductionQueueDb({
      env: {
        ORBIT_TEST_PRODUCTION_QUEUE_DB: REAL_QUEUE,
        ORBIT_CONFIG_DIR: scratchConfig('inherited'),
      },
      home: 'C:\\Users\\someone-else',
      temp: TEMP,
    }),
    path.resolve(REAL_QUEUE),
    'an inherited pin must never be recomputed from the child’s own config dir',
  );
});

test('armProductionQueueGuard is idempotent across a process tree', () => {
  const runnerEnv = { ORBIT_CONFIG_DIR: REAL_CONFIG };
  const pinned = armProductionQueueGuard(runnerEnv);
  assert.equal(runnerEnv.ORBIT_TEST_QUEUE_GUARD, '1');
  assert.equal(pinned, path.resolve(REAL_QUEUE));

  // The child inherits the runner env, then points itself at a sandbox.
  const childEnv = { ...runnerEnv, ORBIT_CONFIG_DIR: scratchConfig('child') };
  assert.equal(
    armProductionQueueGuard(childEnv), path.resolve(REAL_QUEUE),
    're-arming in a child must not move the pin onto the child’s sandbox queue',
  );
});

test('src/db-driver refuses the real queue and allows a scratch queue', async () => {
  const previousGuard = process.env.ORBIT_TEST_QUEUE_GUARD;
  const previousPin = process.env.ORBIT_TEST_PRODUCTION_QUEUE_DB;
  const scratchRoot = await mkdtemp(path.join(os.tmpdir(), 'orbit-guard-driver-'));
  try {
    // Pin the guard at the operator's genuine queue, exactly as the preload
    // does in the runner process.
    process.env.ORBIT_TEST_QUEUE_GUARD = '1';
    const operatorQueue = path.resolve(path.join(os.homedir(), '.orbit'), 'queue.db');
    process.env.ORBIT_TEST_PRODUCTION_QUEUE_DB = operatorQueue;

    // REFUSED — and deliberately requested read-only, so that a regression in
    // the guard cannot damage the operator's queue while failing this test.
    assert.throws(
      () => getDatabase(operatorQueue, { readonly: true, fileMustExist: true }),
      /refused to open the production queue database/i,
      'the operator queue must be refused',
    );

    // ALLOWED — a sandbox queue under the OS temp directory opens normally.
    const scratchQueue = path.join(scratchRoot, 'queue.db');
    const db = getDatabase(scratchQueue);
    try {
      db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY)');
      db.prepare('INSERT INTO probe (id) VALUES (?)').run(1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM probe').get().n, 1);
    } finally {
      try { db.close(); } catch { /* best effort */ }
    }
  } finally {
    if (previousGuard === undefined) delete process.env.ORBIT_TEST_QUEUE_GUARD;
    else process.env.ORBIT_TEST_QUEUE_GUARD = previousGuard;
    if (previousPin === undefined) delete process.env.ORBIT_TEST_PRODUCTION_QUEUE_DB;
    else process.env.ORBIT_TEST_PRODUCTION_QUEUE_DB = previousPin;
    await rm(scratchRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});
