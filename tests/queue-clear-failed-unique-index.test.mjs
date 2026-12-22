// Run:
//   ELECTRON_RUN_AS_NODE=1 "./node_modules/electron/dist/electron.exe" \
//     --test --test-force-exit tests/queue-clear-failed-unique-index.test.mjs
//
// Clear All Failed 500'd for every operator who pressed it.
//
// idx_prompts_project_number is a PARTIAL unique index over (project,
// prompt_number) that exempts the closed states — cancelled, superseded, failed.
// Clearing is a status write to 'cleared_error', which was NOT exempt, so every
// row the clear touches was outside the index before the write and inside it
// after. It then collided with the live row holding that prompt number.
//
// That is the ordinary case, not an edge case: a row fails, you retry it, the
// retry ships and owns the number. The pair below is exactly that shape.

import assert from 'node:assert/strict';
import { initQueue, getDb, clearFailed } from '../src/queue.js';

const slug = '__clear_failed_unique_test__';
const number = '4242';

await initQueue();
const db = getDb();
const cleanup = () => {
  const ids = db.prepare('SELECT id FROM prompts WHERE project = ?').all(slug).map(r => r.id);
  for (const id of ids) db.prepare('DELETE FROM prompt_verdict_history WHERE queue_row_id = ?').run(id);
  db.prepare('DELETE FROM prompts WHERE project = ?').run(slug);
};

cleanup();
const insert = db.prepare(`
  INSERT INTO prompts (project, content, status, verdict, prompt_number, completed_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);
// Three rows on ONE prompt number. Legal today only because 'failed' and
// 'cancelled' are exempt from the partial unique index; the completed retry is
// the row that actually holds the number inside it. A failed row needs a
// resolved verdict to count as an open error (isCountableQueueError).
insert.run(slug, '[TEST] Prompt #4242 — first attempt', 'failed', 'failed', number, '2026-08-17T10:00:00.000Z');
insert.run(slug, '[TEST] Prompt #4242 — abandoned attempt', 'cancelled', null, number, '2026-08-17T10:30:00.000Z');
insert.run(slug, '[TEST] Prompt #4242 — retry that shipped', 'completed', 'shipped', number, '2026-08-17T11:00:00.000Z');

try {
  const indexSql = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_prompts_project_number'",
  ).get()?.sql || '';
  assert.match(indexSql, /'cleared_error'/, 'cleared_error must be exempt from the partial unique index');

  // The regression: this threw SQLITE_CONSTRAINT_UNIQUE and surfaced as a 500.
  const cleared = clearFailed(slug);
  assert.equal(cleared, 2, 'the failed attempt and the abandoned one both clear');

  const byStatus = Object.fromEntries(
    db.prepare('SELECT status, COUNT(*) n FROM prompts WHERE project = ? GROUP BY status').all(slug)
      .map(r => [r.status, r.n]),
  );
  assert.equal(byStatus.cleared_error, 2, 'cleared rows are stamped, not deleted');
  assert.equal(byStatus.completed, 1, 'the live retry is untouched and keeps its number');
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM prompts WHERE project = ?').get(slug).n, 3,
    'clearing preserves every row — it closes an error, it does not delete one',
  );

  for (const row of db.prepare("SELECT clear_reason FROM prompts WHERE project = ? AND status = 'cleared_error'").all(slug)) {
    assert.match(String(row.clear_reason || ''), /original status/, 'the original status is retained in clear_reason');
  }

  assert.equal(clearFailed(slug), 0, 'a second clear is a no-op, not a second failure');
  console.log('ok - Clear All Failed survives a duplicate prompt number');
} finally {
  cleanup();
}
