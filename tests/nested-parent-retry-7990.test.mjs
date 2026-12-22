import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const state = mkdtempSync(join(scratch, 'nested-retry-'));
writeFileSync(join(state, 'config.json'), JSON.stringify({ projectsRoot: join(state, 'projects'), projects: {}, settings: {} }));
const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = state;
const queue = await import(`../src/queue.js?nested-retry=${randomUUID()}`);
await queue.initQueue();
test.after(() => {
  if (previousConfigDir === undefined) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  queue.getDb().close();
  assert.ok(state.startsWith(scratch));
  rmSync(state, { recursive: true, force: true });
});

test('Mac TellSafe paused pre-registration failure retries the same row and number; dependents wait for shipped evidence', () => {
  const project = `tellsafe-${randomUUID()}`;
  const id = queue.enqueue(project, '[TellSafe] Prompt #231 — Reconcile the implemented StudioAnchor engine and module branches\ncomplexity: high', null, 'pending');
  const db = queue.getDb();
  const dependents = [232, 233, 234, 235].map(number => queue.enqueue(project, `[TellSafe] Prompt #${number} — dependent\ncomplexity: medium\ndepends_on: #231`, null, 'waiting'));
  db.prepare("UPDATE prompts SET status='launch_failed', launch_state='paused_launch_failed', metadata=?, terminal_reason=?, owner_pid=NULL, owner_session_id=NULL WHERE id=?")
    .run(JSON.stringify({ launchPreparation: { registered: false, stage: 'runner-git-metadata', reason: 'linked-worktree-git-metadata-unreadable' }, launchRetry: { state: 'paused_launch_failed' } }), JSON.stringify({ state: 'LAUNCH_FAILED' }), id);
  const before = queue.getById(id);
  const count = db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE project=?').get(project).n;
  assert.equal(resolveDependencySatisfaction({ dependency: '#231', queueRows: [before] }).satisfied, false);
  const result = queue.retrySameRowNoWork(id, { metadata: JSON.stringify(before.metadata), reason: 'nested parent root installed; same-row retry' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.row.id, id);
  assert.equal(result.row.prompt_number, before.prompt_number);
  assert.equal(result.row.status, 'pending');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE project=?').get(project).n, count);
  assert.equal(resolveDependencySatisfaction({ dependency: '#231', queueRows: [result.row] }).satisfied, false);
  for (const dependent of dependents) assert.equal(queue.getById(dependent).status, 'waiting');
  const shipped = { ...result.row, status: 'completed', verdict: 'shipped', commit_verified_hash: 'a'.repeat(40), terminal_reason: JSON.stringify({ state: 'SHIPPED' }) };
  const release = resolveDependencySatisfaction({ dependency: '#231', queueRows: [shipped] });
  assert.equal(release.satisfied, true);
  assert.equal(release.queueRowId, id);
});
