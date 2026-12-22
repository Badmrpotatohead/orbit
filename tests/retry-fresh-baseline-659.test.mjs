// Regression guard for Image Studio #659 (q9922 -> q10253): a manual retry
// inherited the parent's starting-state snapshot, which had been taken 2 weeks
// and 325 commits earlier. Every file dirty in that stale photograph read as
// somebody else's concurrent work, so the ownership check refused to commit the
// retry's own edits and the run was reverted with the work lost.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-retry-baseline-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir }));
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function insertFailedParent({ snapshotId = randomUUID(), head = 'ff5302be25a173dcd88d381c7471ee1729271d27' } = {}) {
  const project = `proj-${randomUUID()}`;
  const info = db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, authoritative_prompt_number,
                         initial_head, initial_snapshot_id, fresh_baseline_redispatch, error,
                         verdict, verdict_source)
    VALUES (?, ?, 'failed', '659', '659', ?, ?, 0, 'work not found in tree or history',
            'failed', 'inferred')
  `).run(project, '[Image Studio] Prompt #659 — Rearchitect wide-preview rail', head, snapshotId);
  return { id: Number(info.lastInsertRowid), project, snapshotId, head };
}

test('a manual retry does not inherit the parent starting-state snapshot', () => {
  const parent = insertFailedParent();

  const result = queue.requeue(parent.id);
  assert.equal(result.ok, true, result.error || 'requeue should succeed for a failed row');

  const child = db.prepare('SELECT * FROM prompts WHERE id = ?').get(result.newId);
  assert.equal(child.initial_snapshot_id, null, 'retry must photograph the repo at its own launch');
  assert.equal(child.initial_head, null, 'retry must not carry the parent baseline commit');
  assert.equal(child.fresh_baseline_redispatch, 1, 'retry must be marked as an intentional fresh-baseline redispatch');
});

test('the retry still keeps its lineage and content', () => {
  const parent = insertFailedParent();
  const result = queue.requeue(parent.id);
  const child = db.prepare('SELECT * FROM prompts WHERE id = ?').get(result.newId);

  assert.equal(child.parent_queue_row_id, parent.id, 'lineage back to the parent is preserved');
  assert.equal(child.root_queue_row_id, parent.id);
  assert.equal(child.authoritative_prompt_number, '659', 'the prompt keeps its authoritative number');
  assert.match(child.content, /Rearchitect wide-preview rail/);
  assert.equal(child.status, 'pending');
});

test('the fresh-baseline flag clears the parented-launch guard but not fallback protection', async () => {
  const { ensureInitialSnapshot } = await import('../src/repository-snapshot.js');

  // A parented retry row with no snapshot and no flag is exactly the state that
  // must be rejected — otherwise a genuine fallback could silently rebaseline.
  await assert.rejects(
    () => ensureInitialSnapshot({
      row: { id: 2, parent_queue_row_id: 1, root_queue_row_id: 1, fresh_baseline_redispatch: 0 },
      repositoryRoot: testDir,
      snapshotsDir: testDir,
    }),
    /fresh-baseline redispatch/,
  );

  // Fallback lineage is refused even when the flag is set.
  await assert.rejects(
    () => ensureInitialSnapshot({
      row: { id: 2, parent_queue_row_id: 1, root_queue_row_id: 1, fresh_baseline_redispatch: 1, is_fallback: 1 },
      repositoryRoot: testDir,
      snapshotsDir: testDir,
    }),
    /fallback/i,
  );
});
