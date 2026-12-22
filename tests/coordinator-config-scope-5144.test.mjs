import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-coordinator-config-scope-${randomUUID()}`);
const projectRoot = join(testDir, 'known-project');
mkdirSync(projectRoot, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  projects: { known: { path: projectRoot } },
}, null, 2));
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
const { loadConfig } = await import('../src/config.js');
const { _driveCoordinatorResume } = await import('../src/server.js');
await queue.initQueue();
const db = queue.getDb();
queue.configurePromptNumberAssignments({
  localNodeId: 'local-only', authorityNodeId: 'local-only', authorityReady: true,
  inspectAuthorityEvidence: async () => ({
    ok: true,
    refresh: { ok: true, refreshed: false, reason: 'config-scope-test-double', projectRoot },
    repo: { logNums: [], gitNums: [] },
  }),
});

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('coordinator periodic and warmup scopes bind config explicitly', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const queueRunner = source.slice(source.indexOf('function startQueueRunner() {'), source.indexOf('startQueueRunner();'));
  const warmup = source.slice(source.indexOf("import('./session-warmup-scheduler.js')"), source.indexOf('await new Promise(r => setImmediate(r));', source.indexOf("import('./session-warmup-scheduler.js')")));
  const projectionWarm = source.slice(source.indexOf("'projection cache startup warm'"), source.indexOf('// Write orbit-guide.md on first run'));

  assert.match(queueRunner, /function startQueueRunner\(\) \{\s*const config = loadConfig\(\);/);
  assert.match(queueRunner, /_driveCoordinatorResume\(coord, \{ config, minIdleMs: _coordStuckMs/);
  assert.doesNotMatch(source, /runZombieSweep|runGovernedZombieSweep/);
  assert.match(warmup, /const config = loadConfig\(\);/);
  assert.doesNotMatch(projectionWarm, /\bconfig\.(?:projects|settings)/);
});

test('resume drive re-queues the next pending phase after failed children', async () => {
  const coordinatorId = Number(db.prepare(`
    INSERT INTO coordinators (project, title, status, base_commit)
    VALUES ('known', 'Periodic resume fixture', 'approved_gate1', 'abc123')
  `).run().lastInsertRowid);
  db.prepare(`
    INSERT INTO subtasks (coordinator_id, title, prompt, phase, status)
    VALUES (?, 'Failed phase', 'failed phase', 1, 'failed')
  `).run(coordinatorId);
  const pendingSubtaskId = Number(db.prepare(`
    INSERT INTO subtasks (coordinator_id, title, prompt, phase, status)
    VALUES (?, 'Next phase', 'next phase', 2, 'pending')
  `).run(coordinatorId).lastInsertRowid);

  const result = await _driveCoordinatorResume(
    { id: coordinatorId, project: 'known' },
    { config: loadConfig(), minIdleMs: 0 },
  );

  assert.equal(result?.action, 'redriven');
  assert.equal(result?.phase, 2);
  assert.equal(result?.queuedIds?.length, 1);
  assert.equal(db.prepare('SELECT status FROM subtasks WHERE id = ?').get(pendingSubtaskId).status, 'pending');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompts WHERE id = ? AND status = \'pending\'').get(result.queuedIds[0]).count, 1);
});
