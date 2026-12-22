import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const testDir = join(import.meta.dirname, '..', '.orbit', 'tmp', `reference-delta-selection-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
db.exec('DROP TRIGGER IF EXISTS prompts_updated_at');

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function insert(number, updatedAt) {
  const info = db.prepare(`
    INSERT INTO prompts (project, content, prompt_number, status, updated_at)
    VALUES (?, ?, ?, 'completed', ?)
  `).run('reference-fixture', `[Orbit] Prompt #${number} — fixture`, String(number), updatedAt);
  db.prepare('UPDATE prompts SET updated_at = ? WHERE id = ?').run(updatedAt, info.lastInsertRowid);
}

test('reference-delta queue selection is bounded and ordered by completion changes', () => {
  insert(6800, '2020-01-01T00:00:01Z');
  insert(6842, '2020-01-01T00:00:03Z');
  insert(6819, '2020-01-01T00:00:04Z');
  insert('6819a', '2020-01-01T00:00:05Z');

  const rows = queue.getProjectionPromptRows('reference-fixture', 2, {
    includeCoordinatorChildren: true,
    completionOrder: true,
    completionAfter: '2020-01-01T00:00:02Z',
  });

  assert.deepEqual(rows.map(row => row.prompt_number), ['6842', '6819']);
  assert.equal(rows.every(row => row.project === 'reference-fixture'), true);
});
