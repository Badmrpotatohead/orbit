import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { readFileSync } from 'node:fs';
import {
  configureShadowJobLifecycleLedger,
  ensureJobLifecycleEventSchema,
  flushShadowJobLifecycleEventsForTest,
  observeJobLifecycleEvent,
  shadowJobLifecycleDiagnostics,
} from '../src/job-lifecycle-ledger.js';
import { observeShadowLifecycleAfterRestart } from '../src/job-lifecycle-restart-observer.js';

function memoryDb() {
  const db = new DatabaseSync(':memory:');
  ensureJobLifecycleEventSchema(db);
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, status TEXT, session_id TEXT)');
  return db;
}

test('ledger is append-only, idempotent, sanitized, and fail-open', async () => {
  const db = memoryDb();
  configureShadowJobLifecycleLedger({ db, serverInstanceId: 'boot-test' });
  const input = { queueRowId: 1, eventType: 'queue_accepted', idempotencyKey: 'accepted:1', sourceSubsystem: 'test', evidence: { promptContent: 'secret', harmless: 'fact' } };
  assert.equal(observeJobLifecycleEvent(input), false);
  observeJobLifecycleEvent(input);
  await flushShadowJobLifecycleEventsForTest();
  const rows = db.prepare('SELECT * FROM job_lifecycle_events').all();
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].evidence_json), { harmless: 'fact' });
  assert.throws(() => db.prepare("UPDATE job_lifecycle_events SET reason='x'").run(), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM job_lifecycle_events').run(), /append-only/);

  const failuresBefore = shadowJobLifecycleDiagnostics().writeFailures;
  configureShadowJobLifecycleLedger({ db: { prepare() { throw new Error('forced'); } }, enabled: true });
  assert.doesNotThrow(() => observeJobLifecycleEvent({ ...input, idempotencyKey: 'forced-failure' }));
  await flushShadowJobLifecycleEventsForTest();
  assert.ok(shadowJobLifecycleDiagnostics().writeFailures > failuresBefore);
  db.close();
});

test('restart observer records alive, ended, and unknown without lifecycle mutation', async () => {
  for (const comparison of [
    { verdict: 'alive', signal: 'pid-identity' },
    { verdict: 'ended', reason: 'pid-identity-replaced' },
    { verdict: 'unknown', reason: 'probe-unavailable' },
  ]) {
    const db = memoryDb();
    configureShadowJobLifecycleLedger({ db, serverInstanceId: 'new-boot' });
    db.prepare("INSERT INTO prompts VALUES (1, 'running', 's1')").run();
    db.prepare(`INSERT INTO job_lifecycle_events
      (queue_row_id,event_type,idempotency_key,source_subsystem,server_instance_id,process_session_id,process_pid,process_started_at,occurred_at)
      VALUES (1,'process_registered','reg','test','old-boot','s1',77,'identity','x')`).run();
    const before = db.prepare('SELECT * FROM prompts WHERE id=1').get();
    const result = await observeShadowLifecycleAfterRestart({ db, serverInstanceId: 'new-boot', compareProcess: async () => comparison });
    await flushShadowJobLifecycleEventsForTest();
    assert.equal(result.observed, 1);
    assert.deepEqual(db.prepare('SELECT * FROM prompts WHERE id=1').get(), before);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM job_lifecycle_events WHERE event_type='restart_process_observed'").get().n, 1);
    db.close();
  }
});

test('production decision paths cannot import the shadow reader', () => {
  const files = ['queue.js', 'server.js', 'completion-report-ingestion.js', 'run-commit-record.js', 'finalization-publish.js', 'worktree-run-integration.js', 'worktree-run-isolation.js'];
  for (const file of files) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    if (file !== 'server.js') assert.doesNotMatch(source, /job-lifecycle-reader/);
  }
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /job-lifecycle-reader/);
});
