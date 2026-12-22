import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-ownership-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
const { computeFinalVerdict, resolveAttributedCommit } = await import('../src/queue-finalization.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch {}
});

function insertNumbered(project, number, title) {
  const result = queue.assignAndEnqueue(
    project,
    `[Orbit] Prompt #${number} — ${title}\ncomplexity: high`,
    null,
    'pending',
    null,
    { candidateFactory: () => number, expectedOutcome: 'commit' },
  );
  db.prepare('UPDATE prompts SET prompt_number = ?, authoritative_prompt_number = ?, content = ? WHERE id = ?')
    .run(number, number, `[Orbit] Prompt #${number} — ${title}\ncomplexity: high`, result.id);
  return queue.getById(result.id);
}

test('additive migration exposes canonical lineage and durable unique ownership', () => {
  const columns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map(row => row.name));
  for (const name of ['root_queue_row_id', 'parent_queue_row_id', 'fallback_attempt', 'authoritative_prompt_number', 'initial_head', 'initial_snapshot_id']) {
    assert.equal(columns.has(name), true, `missing ${name}`);
  }
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='prompt_commit_ownership'").get());
  const ledgerColumns = new Set(db.prepare('PRAGMA table_info(prompt_run_ledger)').all().map(row => row.name));
  for (const name of ['root_queue_row_id', 'parent_queue_row_id', 'fallback_attempt', 'authoritative_prompt_number', 'initial_head', 'initial_snapshot_id']) {
    assert.equal(ledgerColumns.has(name), true, `missing ledger ${name}`);
  }
});

test('fallback preserves canonical root identity, head, snapshot, and increments attempt', () => {
  const project = `lineage-${randomUUID()}`;
  const root = insertNumbered(project, '4984', 'root failure');
  db.prepare('UPDATE prompts SET initial_head = ?, initial_snapshot_id = ? WHERE id = ?')
    .run('e570cb5b', 'snapshot-reserved-1', root.id);

  const fallback = queue.enqueueFallback(queue.getById(root.id), 'gpt-fallback');
  assert.equal(fallback.ok, true);
  const row = queue.getById(fallback.newId);
  assert.equal(row.root_queue_row_id, root.id);
  assert.equal(row.parent_queue_row_id, root.id);
  assert.equal(row.fallback_attempt, 1);
  assert.equal(row.authoritative_prompt_number, '4984');
  assert.equal(row.initial_head, 'e570cb5b');
  assert.equal(row.initial_snapshot_id, 'snapshot-reserved-1');
  assert.equal(row.expected_outcome, 'commit');
});

test('exact concurrent fallback sequence rejects three differently tagged commits and stays unshipped', async () => {
  const project = `concurrency-${randomUUID()}`;
  const original = insertNumbered(project, '4984', 'root attempt');
  db.prepare('UPDATE prompts SET initial_head = ? WHERE id = ?').run('e570cb5b', original.id);
  const fallback = queue.enqueueFallback(queue.getById(original.id), 'gpt-fallback');
  const other = insertNumbered(project, '4983', 'concurrent task');
  const commits = [
    { hash: 'a4983001', committedAt: '2026-07-10T12:01:00Z', message: '[Orbit] Prompt #4983 — part one', files: ['src/a.js'] },
    { hash: 'a4983002', committedAt: '2026-07-10T12:02:00Z', message: '[Orbit] Prompt #4983 — part two', files: ['src/b.js'] },
    { hash: 'a4983003', committedAt: '2026-07-10T12:03:00Z', message: '[Orbit] Prompt #4983 — part three', files: ['src/c.js'] },
  ];
  for (const commit of commits) {
    assert.equal(queue.claimPromptCommitOwnership(other.id, commit.hash, { source: 'direct-run', evidence: { observed: true } }).ok, true);
  }

  const attribution = resolveAttributedCommit({
    promptNumber: '4984',
    recentCommits: [...commits].reverse(),
    spawnTimeIso: '2026-07-10T12:00:00Z',
    isClaimedByOther: hash => queue.getPromptCommitOwnership(hash, project)?.queue_row_id !== fallback.newId,
  });
  assert.equal(attribution.hash, null);
  assert.equal(attribution.reasonCode, 'ATTRIBUTION_NONE');

  const verdict = await computeFinalVerdict({
    prompt: { id: fallback.newId, number: '4984', expectedOutcome: 'commit', startedAt: '2026-07-10T12:00:00Z' },
    result: { queueRowId: fallback.newId, exitCode: 0, commits, completionReport: '' },
    isClaimedByOther: hash => queue.getPromptCommitOwnership(hash, project)?.queue_row_id !== fallback.newId,
    isCommitReachable: () => true,
  });
  assert.notEqual(verdict.status, 'completed');
  assert.equal(verdict.attributedCommit, 'none');
  assert.equal(verdict.reasons.includes('expected-commit-missing'), true);
  assert.deepEqual(commits.map(c => queue.getPromptCommitOwnership(c.hash, project).queue_row_id), [other.id, other.id, other.id]);
});

test('direct observed task commit is owned once; second row receives conflict', () => {
  const project = `exclusive-${randomUUID()}`;
  const first = insertNumbered(project, '7001', 'first');
  const second = insertNumbered(project, '7002', 'second');
  const commit = { hash: 'abcdef12', message: '[Orbit] Prompt #7001 — task', files: ['src/task.js'] };
  const attr = resolveAttributedCommit({ promptNumber: '7001', confirmed: commit, recentCommits: [commit] });
  assert.equal(attr.hash, commit.hash);
  assert.equal(queue.claimPromptCommitOwnership(first.id, commit.hash, { source: 'runner-commit' }).ok, true);
  const conflict = queue.claimPromptCommitOwnership(second.id, commit.hash, { source: 'runner-commit' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'ATTRIBUTION_CONFLICT');
  assert.equal(conflict.ownerQueueRowId, first.id);
});

test('matching-tag bookkeeping commit is not task output and weak/missing tags remain ambiguous', () => {
  const logOnly = resolveAttributedCommit({
    promptNumber: '8001',
    recentCommits: [{ hash: '8001beef', message: '[Orbit] Prompt #8001 — completion log', files: ['COMPLETION_LOG.archive.md'] }],
  });
  assert.equal(logOnly.hash, null);
  assert.equal(logOnly.reasonCode, 'ATTRIBUTION_NONE');

  for (const candidate of [
    { hash: '8002beef', message: 'Implement task without tag', files: ['src/task.js'] },
    { hash: '8003beef', message: '[Orbit] Prompt #8999 — mistyped tag', files: ['src/task.js'] },
  ]) {
    const result = resolveAttributedCommit({ promptNumber: '8002', recentCommits: [candidate] });
    assert.equal(result.hash, null);
    assert.ok(['ATTRIBUTION_NONE', 'ATTRIBUTION_AMBIGUOUS'].includes(result.reasonCode));
  }
});
