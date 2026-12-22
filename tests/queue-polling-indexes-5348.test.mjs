// #5348 — polling reads must stay index-backed and preserve SQLite timestamp
// normalization for legacy `YYYY-MM-DD HH:MM:SS` prompt timestamps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-queue-polling-indexes-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const queryPlan = (sql, ...params) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
  .map((row) => row.detail).join('\n');

test('polling indexes make expiry and waiting reads searchable without temporary sorting', () => {
  const expiryPlan = queryPlan(
    `SELECT * FROM prompts WHERE status = 'pending_confirmation' AND created_at <= datetime(?)`,
    '2026-07-16T21:00:00.000Z',
  );
  const waitingPlan = queryPlan(
    `SELECT * FROM prompts WHERE project = ? AND status = 'waiting' ORDER BY created_at ASC`,
    'polling-index-test',
  );

  assert.match(expiryPlan, /SEARCH prompts USING INDEX idx_prompts_status_created/);
  assert.match(waitingPlan, /SEARCH prompts USING INDEX idx_prompts_project_status_created/);
  assert.doesNotMatch(`${expiryPlan}\n${waitingPlan}`, /SCAN prompts|USE TEMP B-TREE/);
});

test('sargable expiry predicate preserves legacy datetime comparison semantics', () => {
  const project = `polling-index-test-${randomUUID()}`;
  const insert = db.prepare(`INSERT INTO prompts(project, content, status, created_at) VALUES (?, ?, 'pending_confirmation', ?)`);
  insert.run(project, 'older confirmation', '2026-06-22 16:59:49');
  insert.run(project, 'newer confirmation', '2026-07-16 21:00:01');
  const cutoff = '2026-07-16T21:00:00.000Z';

  const original = db.prepare(`SELECT id FROM prompts WHERE project = ? AND status = 'pending_confirmation' AND datetime(created_at) <= datetime(?) ORDER BY id`).all(project, cutoff);
  const sargable = db.prepare(`SELECT id FROM prompts WHERE project = ? AND status = 'pending_confirmation' AND created_at <= datetime(?) ORDER BY id`).all(project, cutoff);

  assert.deepEqual(sargable, original);
  assert.equal(sargable.length, 1);
});
