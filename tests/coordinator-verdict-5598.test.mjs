import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'orbit-coordinator-verdict-'));
const projectRoot = join(root, 'project');
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });

const mergeHash = 'abcdef0123456789abcdef0123456789abcdef01';
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({
  projects: { verdict: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
}));

const queue = await import('../src/queue.js');
await queue.initQueue();

process.on('exit', () => rmSync(root, { recursive: true, force: true }));

test('merged coordinator finalizes its originating row with merge evidence', () => {
  const parentId = queue.enqueue('verdict', '[Orbit] Prompt #5598 — coordinator root', null, 'coordinating');
  const created = queue.createCoordinatorWithSubtasks({
    project: 'verdict', title: '[Orbit] Prompt #5598 — coordinator root', base_commit: mergeHash,
    subtasks: [{ title: 'subtask', prompt: 'work', phase: 1, files_touched: [], depends_on: [] }],
  });
  queue.linkCoordinatorSpawnerAndRetire(parentId, created.coordinatorId);
  // The launch linker may retire older flow rows; restore the active spawner
  // state this lifecycle owns before driving its terminal coordinator outcome.
  queue.getDb().prepare("UPDATE prompts SET status = 'coordinating', started_at = CURRENT_TIMESTAMP WHERE id = ?").run(parentId);

  queue.updateCoordinatorStatus(created.coordinatorId, 'merged', { mergeCommitHash: mergeHash });
  const rootRow = queue.getById(parentId);
  const evidence = JSON.parse(rootRow.verdict_evidence);
  assert.equal(rootRow.status, 'completed');
  assert.equal(rootRow.verdict, 'shipped');
  assert.equal(rootRow.commit_verified_hash, mergeHash);
  assert.equal(evidence.evidence.verdict_source, 'coordinator-merge');
  assert.match(rootRow.report_summary, /merged successfully/);
});
