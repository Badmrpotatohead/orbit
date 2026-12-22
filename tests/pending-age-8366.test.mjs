import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { selectStaleWatchdogEntries } from '../src/queue-spawn-watchdog.js';

const dir = mkdtempSync(join(tmpdir(), 'orbit-pending-age-8366-'));
process.env.ORBIT_CONFIG_DIR = dir;
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
test.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

test('getPending uses the latest real transition, unaffected by bookkeeping or earlier pending spells', () => {
  const now = Date.parse('2026-10-23T06:01:04Z');
  const id = Number(db.prepare(`INSERT INTO prompts (project, content, status, created_at)
    VALUES ('pending-age-fixture', 'Dependent fixture', 'waiting', '2026-10-22 00:00:00')`).run().lastInsertRowid);
  db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ?").run(id);
  db.prepare('UPDATE prompt_state_transitions SET transitioned_at = ? WHERE queue_row_id = ? AND to_status = ?')
    .run('2026-10-23T06:00:40Z', id, 'pending');
  db.prepare("INSERT INTO prompt_state_transitions (queue_row_id, project, to_status, transitioned_at) VALUES (?, 'pending-age-fixture', 'pending', '2026-10-22T00:00:00Z')").run(id);
  const pick = () => selectStaleWatchdogEntries(queue.getPending('pending-age-fixture', { now }), { now, thresholdMs: 300000 });
  assert.equal(queue.getPending('pending-age-fixture', { now })[0].pending_since, '2026-10-23T06:00:40Z');
  assert.equal(pick().length, 0, '24 seconds pending is not stale');
  db.prepare("UPDATE prompt_state_transitions SET transitioned_at = '2026-10-23T05:55:00Z' WHERE queue_row_id = ? AND transitioned_at = '2026-10-23T06:00:40Z'").run(id);
  db.prepare("UPDATE prompts SET metadata = '{\"bookkeeping\":true}', updated_at = '2026-10-23T06:01:03Z' WHERE id = ?").run(id);
  assert.equal(pick().length, 1, 'bookkeeping does not rejuvenate a genuinely stale pending row');
  db.prepare("UPDATE prompt_state_transitions SET transitioned_at = '2026-10-23T05:56:04Z' WHERE queue_row_id = ? AND transitioned_at = '2026-10-23T05:55:00Z'").run(id);
  assert.equal(pick().length, 0, 'exactly five minutes retains the existing strict threshold');
});
