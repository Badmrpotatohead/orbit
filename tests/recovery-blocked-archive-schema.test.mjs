// The recovery coordinator's columns must reach prompts_archive at startup.
// They used to be added to prompts lazily, after the archive sync had run, and
// the history reader then failed every read: Needs You showed "prompts_archive
// is missing columns: recovery_blocked_count, ..." until Orbit was restarted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
process.env.ORBIT_CONFIG_DIR = mkdtempSync(join(scratch, 'recovery-archive-schema-'));
const queue = await import('../src/queue.js');
const { refreshQueueReadSchemas } = await import('../src/queue-history.js');
const { ensureRecoveryBlockedSchema } = await import('../src/recovery-blocked-finalization.js');
await queue.initQueue();
const db = queue.getDb();

const RECOVERY = ['recovery_blocked_count', 'recovery_blocked_first_at', 'recovery_blocked_last_at',
  'recovery_blocked_reason', 'recovery_escalation_attempted_at'];
const columns = table => db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);

test('startup gives prompts and prompts_archive the recovery columns together', () => {
  for (const table of ['prompts', 'prompts_archive']) {
    for (const name of RECOVERY) assert.ok(columns(table).includes(name), `${table}.${name}`);
  }
});

test('the coordinator schema check after startup leaves the history reader usable', () => {
  ensureRecoveryBlockedSchema(db);
  assert.doesNotThrow(() => refreshQueueReadSchemas(db));
  assert.doesNotThrow(() => queue.getNeedsInputTerminalLite());
});
