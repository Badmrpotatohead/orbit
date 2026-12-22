import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-prompt-archive-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
const { createQueueAllDbReader } = await import('../src/queue-all-worker-db.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('bounded prompt archive preserves totals, active references, and full history', async () => {
  const project = `archive-${randomUUID()}`;
  const insertTerminal = db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, completed_at, created_at)
    VALUES (?, ?, 'completed', ?, ?, ?)
  `);
  const terminalIds = [];
  for (let number = 1; number <= 6; number += 1) {
    const stamp = `2024-01-0${number} 12:00:00`;
    terminalIds.push(Number(insertTerminal.run(
      project,
      `[Orbit] Prompt #${number} — archived history fixture`,
      String(number),
      stamp,
      stamp,
    ).lastInsertRowid));
  }

  // q1 is still needed by a live dependency and q2 owns durable commit
  // evidence backed by a real FK. Neither may leave the hot table.
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, depends_on, created_at)
    VALUES (?, ?, 'waiting', '7', '1', '2024-02-01 12:00:00')
  `).run(project, '[Orbit] Prompt #7 — live dependent\ndepends_on: 1');
  db.prepare(`
    INSERT INTO prompt_commit_ownership (
      project, commit_hash, queue_row_id, root_queue_row_id,
      authoritative_prompt_number, ownership_source, is_task_commit
    ) VALUES (?, ?, ?, ?, '2', 'test', 1)
  `).run(project, 'abcdef1234567890', terminalIds[1], terminalIds[1]);

  const originalTotal = db.prepare(`SELECT COUNT(*) AS count FROM prompts`).get().count;
  let yields = 0;
  const result = await queue.runPromptArchiveSweep({
    db,
    retentionDays: 30,
    keepPerProject: 2,
    batchSize: 1,
    budgetMs: 5000,
    maxBatches: 10,
    nowMs: Date.parse('2026-07-19T12:00:00Z'),
    yieldToEventLoop: async () => { yields += 1; },
  });

  assert.equal(result.moved, 2);
  assert.equal(result.hasMore, false);
  assert.ok(yields >= 2, 'the sweep yields between bounded batches');
  assert.deepEqual(
    db.prepare(`SELECT prompt_number FROM prompts_archive WHERE project = ? ORDER BY id`).all(project).map(row => row.prompt_number),
    ['3', '4'],
  );
  assert.deepEqual(
    db.prepare(`SELECT prompt_number FROM prompts WHERE project = ? ORDER BY id`).all(project).map(row => row.prompt_number),
    ['1', '2', '5', '6', '7'],
  );

  const combinedTotal = db.prepare(`
    SELECT (SELECT COUNT(*) FROM prompts) + (SELECT COUNT(*) FROM prompts_archive) AS count
  `).get().count;
  assert.equal(combinedTotal, originalTotal, 'copy/delete preserves the row-count invariant');
  assert.deepEqual(db.pragma('foreign_key_check'), [], 'archiving never orphans durable FK evidence');

  const archivedById = queue.getById(terminalIds[2]);
  assert.equal(archivedById.prompt_number, '3');
  assert.equal(queue.getPromptRowByProjectNumber(project, '4')?.id, terminalIds[3]);
  assert.equal(queue.getAll(project).length, 5, 'hot-only scanner sees the reduced table');
  assert.equal(queue.getAllHistory(project).length, 7, 'history reader still sees both partitions');

  const workerReader = createQueueAllDbReader(db);
  const workerHistory = workerReader.readLegacyRows({ showAll: true, days: 0 });
  assert.ok(workerHistory.recentCompletedRows.some(row => row.id === terminalIds[2]));
  assert.ok(workerReader.readSnapshot({ showAll: true, days: 0 }).rows.some(row => row.id === terminalIds[3]));
  assert.ok(!workerReader.readSnapshot({ activeOnly: true, showAll: true, days: 0 }).rows.some(row => row.id === terminalIds[3]));

  const second = await queue.runPromptArchiveSweep({
    db,
    retentionDays: 30,
    keepPerProject: 2,
    batchSize: 10,
    budgetMs: 5000,
    maxBatches: 10,
    nowMs: Date.parse('2026-07-19T12:00:00Z'),
    yieldToEventLoop: async () => {},
  });
  assert.equal(second.moved, 0, 'the backfill is idempotent');

  const promptColumns = db.prepare(`PRAGMA table_info(prompts)`).all().map(row => row.name);
  const archiveColumns = db.prepare(`PRAGMA table_info(prompts_archive)`).all().map(row => row.name);
  assert.deepEqual(archiveColumns, promptColumns, 'archive schema stays column-for-column aligned');
});

test('operator cancellation archives the row instead of erasing its queue id', () => {
  const project = `cancel-archive-${randomUUID()}`;
  const insert = db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, created_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
  `);
  const id = Number(insert.run(project, '[Orbit] Prompt #1 — cancelled history fixture', 'pending', '1').lastInsertRowid);
  queue.markCancelledByUser(id);

  assert.equal(queue.archivePrompt(id), true);
  assert.equal(db.prepare('SELECT id FROM prompts WHERE id = ?').get(id), undefined);
  assert.equal(db.prepare('SELECT status FROM prompts_archive WHERE id = ?').get(id).status, 'cancelled');
  assert.equal(queue.getById(id).id, id, 'id lookup spans the cold history partition');
  assert.equal(queue.getAll(project).some(row => row.id === id), false, 'hot queue no longer contains the cancelled row');
  assert.equal(queue.getAllHistory(project).some(row => row.id === id), true, 'history still contains the cancelled row');
  assert.equal(queue.archivePrompt(id), false, 'repeated archival is idempotent');

  const liveId = Number(insert.run(project, '[Orbit] Prompt #2 — live history fixture', 'pending', '2').lastInsertRowid);
  assert.throws(() => queue.archivePrompt(liveId), /not archiveable/);
});
