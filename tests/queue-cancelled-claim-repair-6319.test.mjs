import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const fixtureRoot = join(tmpdir(), `orbit-cancelled-claim-${randomUUID()}`);
const configDir = join(fixtureRoot, '.orbit');
mkdirSync(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: fixtureRoot,
  projects: {
    fixture: {
      path: fixtureRoot,
      completion_log: 'COMPLETION_LOG.md',
    },
  },
}));

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

test('launch-state watchdog lookup has its additive index', () => {
  const indexes = db.prepare("PRAGMA index_list('prompts')").all().map(row => row.name);
  assert.ok(indexes.includes('idx_prompts_launch_state_project'));
});

test('cancelling during the claimed launch window releases durable ownership', () => {
  const id = queue.enqueue('fixture', '[Orbit] PROMPT #6319 — cancellation claim fixture', {}, 'pending');
  db.prepare(`
    UPDATE prompts
       SET status = 'launching',
           launch_state = 'claimed',
           claimed_by = 'fixture:queue-runner',
           lease_started_at = CURRENT_TIMESTAMP,
           launch_attempt_id = 'fixture-attempt'
     WHERE id = ?
  `).run(id);

  queue.updateStatus(id, 'cancelled', 'operator cancelled during launch');
  const row = db.prepare(`
    SELECT status, launch_state, claimed_by, lease_started_at, launch_attempt_id
      FROM prompts
     WHERE id = ?
  `).get(id);

  assert.deepEqual(row, {
    status: 'cancelled',
    launch_state: 'terminal',
    claimed_by: null,
    lease_started_at: null,
    launch_attempt_id: 'fixture-attempt',
  });
});

test.after(() => {
  try { db.close(); } catch { /* best-effort */ }
  try { rmSync(fixtureRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});
