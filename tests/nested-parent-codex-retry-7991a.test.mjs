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

test('paused q1455 retries in place with the q1449 lineage and #231a identity preserved', () => {
  const db = queue.getDb();
  const project = `tellsafe-${randomUUID()}`;
  const metadata = JSON.stringify({ launchPreparation: { registered: false, stage: 'runner-git-metadata',
    reason: 'cwd mismatch' }, launchRetry: { state: 'paused_launch_failed' } });
  db.prepare("INSERT INTO prompts (id, project, content, status, metadata, prompt_number, authoritative_prompt_number, root_queue_row_id, replaced_by_queue_id) VALUES (1449, ?, '[TellSafe] Prompt #231 — approved work', 'launch_failed', '{}', '231', '231', 1449, 1455)").run(project);
  db.prepare("INSERT INTO prompts (id, project, content, status, metadata, prompt_number, authoritative_prompt_number, root_queue_row_id, retry_of_queue_id, launch_state) VALUES (1455, ?, '[TellSafe] Prompt #231a — approved work', 'launch_failed', ?, '231a', '231a', 1449, 1449, 'paused_launch_failed')").run(project, metadata);
  const before = queue.getById(1455);
  const count = db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE project=?').get(project).n;
  assert.equal(before.owner_pid, null);
  const result = queue.retrySameRowNoWork(1455, { metadata: JSON.stringify(before.metadata), reason: 'nested Codex cwd fix installed' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.row.id, 1455);
  assert.equal(result.row.prompt_number, '231a');
  assert.equal(result.row.authoritative_prompt_number, '231a');
  assert.equal(result.row.retry_of_queue_id, 1449);
  assert.equal(result.row.root_queue_row_id, 1449);
  assert.equal(result.row.content, before.content);
  assert.equal(result.row.status, 'pending');
  assert.equal(queue.getById(1449).replaced_by_queue_id, 1455);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE project=?').get(project).n, count);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM prompts WHERE project=? AND prompt_number='231b'").get(project).n, 0);
  assert.equal(resolveDependencySatisfaction({ dependency: '#231a', queueRows: [result.row] }).satisfied, false);
});
