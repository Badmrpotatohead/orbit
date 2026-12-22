import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import {
  INTEGRITY_TRIAGE_BACKOFF_SCHEDULE_MS,
  INTEGRITY_TRIAGE_MAX_ATTEMPTS,
} from '../src/integrity-triage-policy.js';

const testDir = mkdtempSync(join(tmpdir(), 'orbit-integrity-triage-cooldown-'));
process.env.ORBIT_CONFIG_DIR = testDir;

let Database = null;
let setupError = null;
try {
  Database = createRequire(import.meta.url)('better-sqlite3');
} catch (err) {
  setupError = err;
}

let queue = null;
if (Database && !setupError) {
  try {
    queue = await import('../src/queue.js');
    await queue.initQueue();
  } catch (err) {
    setupError = err;
  }
}

test.after(() => {
  try { queue?.getDb().close(); } catch {}
  rmSync(testDir, { recursive: true, force: true });
});

test('integrity triage unavailability cooldown is durable and excludes the flag from the next sweep', {
  skip: setupError ? `better-sqlite3 unavailable in this Node runtime: ${setupError.message}` : false,
}, () => {
  const db = queue.getDb();
  db.prepare(`
    INSERT INTO integrity_flags (queue_row_id, prompt_number, class, severity, detail)
    VALUES (?, ?, ?, ?, ?)
  `).run(5097, '5097', 'GHOST_SHIP', 'high', 'test flag');

  assert.equal(queue.getOpenIntegrityFlagsNeedingTriage().length, 1);
  assert.equal(queue.setIntegrityFlagTriageUnavailable(5097, 'GHOST_SHIP', 'provider_error').updated, true);
  assert.equal(queue.getOpenIntegrityFlagsNeedingTriage().length, 0);

  const persistedDb = new Database(db.name, { readonly: true });
  const persisted = persistedDb.prepare(`
    SELECT triage_unavailable_until FROM integrity_flags WHERE queue_row_id = ? AND class = ?
  `).get(5097, 'GHOST_SHIP');
  persistedDb.close();
  assert.ok(persisted.triage_unavailable_until);
  assert.ok(Date.parse(`${persisted.triage_unavailable_until.replace(' ', 'T')}Z`) > Date.now());
});

test('integrity triage failed attempts escalate through the fixed backoff schedule and permanently stop at the attempt ceiling', {
  skip: setupError ? `better-sqlite3 unavailable in this Node runtime: ${setupError.message}` : false,
}, () => {
  const db = queue.getDb();
  db.prepare(`
    INSERT INTO integrity_flags (queue_row_id, prompt_number, class, severity, detail)
    VALUES (?, ?, ?, ?, ?)
  `).run(67120, '7171', 'WRONG_FILES', 'high', 'repeated provider failure');

  const reasons = ['empty_response', 'provider_error: outage', 'timeout'];
  const observedBackoffs = [];
  const persistedCooldowns = [];
  for (let attempt = 1; attempt <= INTEGRITY_TRIAGE_MAX_ATTEMPTS; attempt += 1) {
    const result = queue.setIntegrityFlagTriageUnavailable(67120, 'WRONG_FILES', reasons[attempt - 1]);
    assert.equal(result.updated, true);
    assert.equal(result.attempts, attempt);
    if (!result.exhausted) {
      observedBackoffs.push(result.backoffMs);
      const cooldown = db.prepare(`
        SELECT triage_unavailable_until FROM integrity_flags
         WHERE queue_row_id = ? AND class = ?
      `).get(67120, 'WRONG_FILES').triage_unavailable_until;
      persistedCooldowns.push(Date.parse(`${cooldown.replace(' ', 'T')}Z`));
    }
  }

  assert.deepEqual(observedBackoffs, INTEGRITY_TRIAGE_BACKOFF_SCHEDULE_MS.slice(0, observedBackoffs.length));
  for (let i = 1; i < persistedCooldowns.length; i += 1) {
    assert.ok(persistedCooldowns[i] > persistedCooldowns[i - 1]);
  }

  const persisted = db.prepare(`
    SELECT triage_attempts, triage_unavailable_until, triage_failed_at,
           triage_failure_reason, triage_text
      FROM integrity_flags WHERE queue_row_id = ? AND class = ?
  `).get(67120, 'WRONG_FILES');
  assert.equal(persisted.triage_attempts, INTEGRITY_TRIAGE_MAX_ATTEMPTS);
  assert.equal(persisted.triage_unavailable_until, null);
  assert.ok(persisted.triage_failed_at);
  assert.equal(persisted.triage_failure_reason, reasons[INTEGRITY_TRIAGE_MAX_ATTEMPTS - 1]);
  assert.equal(persisted.triage_text, null);

  // Structurally excluded, not merely deferred: the attempts predicate is in
  // the selection query's WHERE clause, not a far-future cooldown date.
  assert.equal(queue.getOpenIntegrityFlagsNeedingTriage().some(flag => flag.queueRowId === 67120), false);

  // A given-up flag never accepts another attempt (the WHERE guard requires
  // triage_failed_at IS NULL), so a stray late dispatch is a silent no-op.
  assert.deepEqual(
    queue.setIntegrityFlagTriageUnavailable(67120, 'WRONG_FILES', 'another outage'),
    { updated: false },
  );
});

test('a successful triage clears a prior failure reason and never touches the given-up predicate', {
  skip: setupError ? `better-sqlite3 unavailable in this Node runtime: ${setupError.message}` : false,
}, () => {
  const db = queue.getDb();
  db.prepare(`
    INSERT INTO integrity_flags (queue_row_id, prompt_number, class, severity, detail)
    VALUES (?, ?, ?, ?, ?)
  `).run(67130, '7171', 'GHOST_SHIP', 'high', 'transient failure then recovery');

  assert.equal(queue.setIntegrityFlagTriageUnavailable(67130, 'GHOST_SHIP', 'empty_response').updated, true);
  assert.equal(
    queue.setIntegrityFlagTriage(67130, 'GHOST_SHIP', 'Deterministic detail already explains this.', 'No action needed.'),
    true,
  );

  const persisted = db.prepare(`
    SELECT triage_text, triage_action, triage_unavailable_until, triage_failure_reason, triage_attempts
      FROM integrity_flags WHERE queue_row_id = ? AND class = ?
  `).get(67130, 'GHOST_SHIP');
  assert.equal(persisted.triage_text, 'Deterministic detail already explains this.');
  assert.equal(persisted.triage_unavailable_until, null);
  assert.equal(persisted.triage_failure_reason, null);
  // The attempt counter itself is history, not cleared by success.
  assert.equal(persisted.triage_attempts, 1);
});
