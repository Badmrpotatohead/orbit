import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const testDir = join(tmpdir(), `orbit-fallback-guard-5865k1-${randomUUID()}`);
const projectsRoot = join(testDir, 'projects');
mkdirSync(projectsRoot, { recursive: true });
writeFileSync(
  join(testDir, 'config.json'),
  JSON.stringify({ projectsRoot, projects: {}, settings: {} }),
  'utf8',
);
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function insertSource({ project, attempt, status = 'failed' }) {
  const info = db.prepare(`
    INSERT INTO prompts (project, content, status, model, launch_attempt_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    project,
    '[Orbit] Prompt #5865k1 — guarded monitor fallback\ncomplexity: high',
    status,
    'primary-model',
    attempt,
  );
  return Number(info.lastInsertRowid);
}

test('monitor fallback guards are enforced inside the enqueue transaction', () => {
  const project = `proj-${randomUUID()}`;
  const attempt = randomUUID();
  const sourceId = insertSource({ project, attempt });
  const staleFailedSource = db.prepare('SELECT * FROM prompts WHERE id = ?').get(sourceId);
  db.prepare(`UPDATE prompts SET status = 'partial' WHERE id = ?`).run(sourceId);

  const corrected = queue.enqueueFallback(
    staleFailedSource,
    'fallback-model',
    { failureReason: 'quota' },
    {
      requiredStatus: 'failed',
      requiredProject: project,
      requiredLaunchAttemptId: attempt,
    },
  );
  assert.equal(corrected.ok, false);
  assert.match(corrected.error, /status precondition failed/);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM prompts WHERE fallback_from = ?').get(sourceId).c, 0);

  const replacementAttempt = randomUUID();
  const replacementId = insertSource({ project, attempt: replacementAttempt });
  const replacement = db.prepare('SELECT * FROM prompts WHERE id = ?').get(replacementId);
  const mismatched = queue.enqueueFallback(
    replacement,
    'fallback-model',
    { failureReason: 'quota' },
    {
      requiredStatus: 'failed',
      requiredProject: project,
      requiredLaunchAttemptId: attempt,
    },
  );
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.error, /launch-attempt precondition failed/);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM prompts WHERE fallback_from = ?').get(replacementId).c, 0);
});
