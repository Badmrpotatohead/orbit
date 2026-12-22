import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-coordinator-startup-resume-${randomUUID()}`);
const projectRoot = join(testDir, 'known-project');
mkdirSync(projectRoot, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  // The sandbox projects-root guard refuses to default to the real projects
  // dir when running against a temp data dir.
  projectsRoot: join(testDir, 'projects'),
  projects: {
    known: { path: projectRoot },
  },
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
    refresh: { ok: true, refreshed: false, reason: 'startup-resume-test-double', projectRoot },
    repo: { logNums: [], gitNums: [] },
  }),
});

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('startup resume supplies config and re-drives an orphaned coordinator child', async () => {
  const coordinatorId = Number(db.prepare(`
    INSERT INTO coordinators (project, title, status, base_commit)
    VALUES ('known', 'Startup resume fixture', 'approved_gate1', 'abc123')
  `).run().lastInsertRowid);
  const queueId = Number(db.prepare(`
    INSERT INTO prompts (project, content, status, coordinator_id, created_at, started_at, updated_at, last_stream_activity_at)
    VALUES ('known', 'complexity: low\norphaned child', 'running', ?, '2000-01-01 00:00:00', '2000-01-01 00:00:00', '2000-01-01 00:00:00', '2000-01-01 00:00:00')
  `).run(coordinatorId).lastInsertRowid);
  const subtaskId = Number(db.prepare(`
    INSERT INTO subtasks (coordinator_id, title, prompt, phase, status, queue_entry_id)
    VALUES (?, 'Orphaned child', 'orphaned child', 1, 'running', ?)
  `).run(coordinatorId, queueId).lastInsertRowid);

  const warnings = [];
  const recovery = queue.resetAllRunningOnStartup({ warn: message => warnings.push(message) });
  assert.equal(recovery.recovered, 1);
  // #5563: recovery verdicts settle through 'finalizing' before landing terminal.
  const orphanStatus = db.prepare('SELECT status FROM prompts WHERE id = ?').get(queueId).status;
  assert.ok(['failed', 'finalizing', 'pending'].includes(orphanStatus), `orphan status=${orphanStatus}`);

  const config = loadConfig();
  assert.equal(resolve(config.projects.known.path), resolve(projectRoot));

  let result;
  await assert.doesNotReject(async () => {
    result = await _driveCoordinatorResume(
      { id: coordinatorId, project: 'known' },
      { config, minIdleMs: 0 },
    );
  });
  assert.ok(['redriven', 'finalized', 'failed'].includes(result?.action));
  assert.notEqual(result?.action, 'noop');
  assert.doesNotMatch(warnings.join('\n'), /config is not defined/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM subtasks WHERE id = ?').get(subtaskId).count, 1);

  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const resumeStart = serverSource.indexOf('// #3911: restart resume.');
  const resumeEnd = serverSource.indexOf('// Memtrace preflight (Code Impact Check) startup recovery.', resumeStart);
  assert.ok(resumeStart >= 0 && resumeEnd > resumeStart, 'startup resume block should be present');
  const resumeBlock = serverSource.slice(resumeStart, resumeEnd);
  assert.match(resumeBlock, /const config = loadConfig\(\);/);
  assert.match(resumeBlock, /_driveCoordinatorResume\(_c, \{ config, minIdleMs: 0/);
});
