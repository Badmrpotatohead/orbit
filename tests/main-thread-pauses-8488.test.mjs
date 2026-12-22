import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  createDashboardPollMonitor,
  deriveServerHealthStatus,
} from '../src/health-liveness-cache.js';
import {
  configureShadowJobLifecycleLedger,
  ensureJobLifecycleEventSchema,
  flushShadowJobLifecycleEventsForTest,
  observeJobLifecycleEvent,
} from '../src/job-lifecycle-ledger.js';
import { getDependencyOutcomeRows } from '../src/prompt-outcome-row.js';
import { sessionSlotIsStale } from '../src/queue-live-slot-accounting.js';
import { isProcessAlive } from '../src/utils/process-alive.js';
import { createCorpusContributionOutbox } from '../src/benchmark-corpus-outbox.js';

function healthFromPolls(dashboardPolls) {
  return deriveServerHealthStatus({
    pressure: { responsiveness: { status: 'within-budget' }, components: { eventLoop: {} } },
    dashboardPolls,
    queueRunner: { alive: true },
  });
}

test('health status recovers from one slow poll while consecutive slow polls remain degraded', () => {
  const recovered = createDashboardPollMonitor();
  recovered.record({ path: '/health', durationMs: 6_000 });
  for (let index = 0; index < 5; index += 1) recovered.record({ path: '/health', durationMs: 50 });
  const recoveredSnapshot = recovered.snapshot();
  assert.equal(recoveredSnapshot.p95Ms, 6_000, '60-second diagnostic still includes the slow poll');
  assert.equal(recoveredSnapshot.statusP95Ms, 50, 'badge verdict follows the latest healthy run');
  assert.equal(healthFromPolls(recoveredSnapshot).status, 'ok');

  const consecutive = createDashboardPollMonitor();
  for (let index = 0; index < 3; index += 1) consecutive.record({ path: '/health', durationMs: 6_000 });
  assert.ok(['degraded', 'critical'].includes(healthFromPolls(consecutive.snapshot()).status));
});

test('lifecycle flush caches statements and commits measured four-event transactions', async () => {
  const db = new DatabaseSync(':memory:');
  ensureJobLifecycleEventSchema(db);
  let prepareCalls = 0;
  const transactionOps = [];
  const wrapped = {
    prepare(sql) {
      prepareCalls += 1;
      return db.prepare(sql);
    },
    exec(sql) {
      if (/^(?:BEGIN|COMMIT|ROLLBACK)/.test(sql)) transactionOps.push(sql);
      return db.exec(sql);
    },
  };
  configureShadowJobLifecycleLedger({ db: wrapped, serverInstanceId: 'batch-test' });
  for (let index = 0; index < 9; index += 1) {
    observeJobLifecycleEvent({
      queueRowId: 1,
      eventType: 'queue_accepted',
      idempotencyKey: `batch-${index}`,
      sourceSubsystem: 'test',
    });
  }
  await flushShadowJobLifecycleEventsForTest();
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM job_lifecycle_events').get().count, 9);
  assert.equal(prepareCalls, 2, 'SELECT and INSERT statements are prepared once per db handle');
  assert.deepEqual(transactionOps, [
    'BEGIN IMMEDIATE', 'COMMIT',
    'BEGIN IMMEDIATE', 'COMMIT',
    'BEGIN IMMEDIATE', 'COMMIT',
  ]);
  db.close();
});

test('slot staleness remembers dead entries, throttles live probes, and treats probe errors as alive', () => {
  let nowMs = 0;
  let deadProbes = 0;
  const dead = { pid: 41 };
  const deadProbe = () => { deadProbes += 1; return false; };
  assert.equal(sessionSlotIsStale(dead, { isAlive: deadProbe, now: () => nowMs }), true);
  nowMs += 5_000;
  assert.equal(sessionSlotIsStale(dead, { isAlive: deadProbe, now: () => nowMs }), true);
  assert.equal(deadProbes, 1);

  let liveProbes = 0;
  const live = { pid: 42 };
  const liveProbe = () => { liveProbes += 1; return true; };
  assert.equal(sessionSlotIsStale(live, { isAlive: liveProbe, now: () => nowMs }), false);
  nowMs += 999;
  assert.equal(sessionSlotIsStale(live, { isAlive: liveProbe, now: () => nowMs }), false);
  nowMs += 1;
  assert.equal(sessionSlotIsStale(live, { isAlive: liveProbe, now: () => nowMs }), false);
  assert.equal(liveProbes, 2);

  const indeterminate = { pid: 43 };
  assert.equal(sessionSlotIsStale(indeterminate, { isAlive: () => { throw new Error('denied'); } }), false);

  const originalKill = process.kill;
  try {
    process.kill = () => { const error = new Error('denied'); error.code = 'EPERM'; throw error; };
    assert.equal(isProcessAlive(44), true);
    process.kill = () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error; };
    assert.equal(isProcessAlive(44), false);
  } finally {
    process.kill = originalKill;
  }
});

test('dependency outcome schema presence is cached per database handle', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, metadata TEXT,
      replaced_by_queue_id INTEGER, fallback_from INTEGER
    );
    CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE 0;
  `);
  const rootRow = { id: 1, project: 'orbit', prompt_number: '8488', metadata: '{}' };
  let schemaQueries = 0;
  const wrapped = {
    prepare(sql) {
      if (/sqlite_master|PRAGMA table_info/.test(sql)) schemaQueries += 1;
      return db.prepare(sql);
    },
  };
  getDependencyOutcomeRows(wrapped, 'orbit', '8488', { rootRow });
  const afterFirst = schemaQueries;
  getDependencyOutcomeRows(wrapped, 'orbit', '8488', { rootRow });
  assert.equal(afterFirst, 4);
  assert.equal(schemaQueries, afterFirst);
  db.close();
});

test('corpus outbox reuses its in-memory snapshot and reloads only after external revision changes', () => {
  const empty = () => ({
    version: 3,
    contributionDefault: false,
    pendingRemoteRevoke: null,
    remoteRevokeCompleted: false,
    entries: [],
    pendingConsent: [],
  });
  let persisted = empty();
  let revision = 1;
  let loads = 0;
  let saves = 0;
  const outbox = createCorpusContributionOutbox({
    load: () => { loads += 1; return structuredClone(persisted); },
    save: state => { saves += 1; persisted = structuredClone(state); },
    revision: () => revision,
  });
  assert.equal(outbox.getStatus().savedCount, 0);
  assert.equal(outbox.getStatus().savedCount, 0);
  assert.equal(loads, 1, 'ordinary reads reuse the initialized snapshot');

  persisted.contributionDefault = true;
  revision += 1;
  assert.equal(outbox.getContributionDefault(), true);
  assert.equal(loads, 2, 'an external revision change reloads the store');

  outbox.setContributionDefault(false);
  assert.equal(saves, 1);
  assert.equal(outbox.getContributionDefault(), false);
  assert.equal(loads, 2, 'this module updates its cache after its own write');
});
