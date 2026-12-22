import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const root = join(tmpdir(), `orbit-prompt-number-consistency-${randomUUID()}`);
const project = 'orbit-number-consistency';
const nonCollisionProject = 'orbit-number-consistency-clean';
mkdirSync(root, { recursive: true });
process.env.ORBIT_CONFIG_DIR = root;
writeFileSync(join(root, 'config.json'), JSON.stringify({
  settings: { requireQueueApproval: true, requirePromptReview: false },
  projects: {
    [project]: { path: root, completion_log: 'COMPLETION_LOG.md' },
    [nonCollisionProject]: { path: root, completion_log: 'COMPLETION_LOG.md' },
  },
}, null, 2));

const queue = await import('../src/queue.js');
const { applyPromptNumberToContent } = await import('../src/prompt-numbering.js');
await queue.initQueue();
const db = queue.getDb();

function seedPrompt(promptNumber, targetProject = project) {
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, preflight_json)
    VALUES (?, ?, 'pending', ?, ?)
  `).run(targetProject, `[Orbit] Prompt #${promptNumber} — existing\ncomplexity: low`, String(promptNumber), '{}');
}

test('collision rewrite keeps the row heading and metadata.submittedAs consistent', () => {
  seedPrompt(9001);
  const submitted = [
    '[Orbit] Prompt #9001 — collision fixture',
    'complexity: low',
    '',
    'depends_on: 5714',
    'This is a re-run of #5676 and supersedes #5695.',
  ].join('\n');

  const result = queue.assignAndEnqueue(project, submitted);
  const row = db.prepare('SELECT prompt_number, content, metadata FROM prompts WHERE id = ?').get(result.id);
  const metadata = JSON.parse(row.metadata);

  assert.equal(row.prompt_number, '9002');
  assert.match(row.content, /^\[Orbit\] Prompt #9002 — collision fixture/);
  assert.equal((row.content.match(/^\[Orbit\] Prompt #\d+/gm) || []).length, 1);
  assert.match(row.content, /depends_on: 5714/);
  assert.match(row.content, /re-run of #5676/);
  assert.match(row.content, /supersedes #5695/);
  assert.equal(metadata.submittedAs, '9001');
});

test('a non-collision assignment leaves an already-correct heading unchanged', () => {
  seedPrompt(9002, nonCollisionProject);
  const submitted = '[Orbit] Prompt #9003 — already correct\ncomplexity: low';
  const result = queue.assignAndEnqueue(nonCollisionProject, submitted);
  const row = db.prepare('SELECT prompt_number, content FROM prompts WHERE id = ?').get(result.id);

  assert.equal(row.prompt_number, '9003');
  assert.equal(row.content, submitted);
  assert.equal((row.content.match(/\[Orbit\] Prompt #9003/g) || []).length, 1);
});

test('leading duplicate stamps are removed without rewriting inline references', () => {
  const submitted = [
    '[Orbit] Prompt #9001 — #9001 — deduplicate this heading',
    'complexity: low',
    '',
    'Re-run of #5676; depends_on: 5714; supersedes #5695.',
  ].join('\n');
  const rewritten = applyPromptNumberToContent(submitted, '9002');

  assert.match(rewritten, /^\[Orbit\] Prompt #9002 — deduplicate this heading/);
  assert.doesNotMatch(rewritten, /^\[Orbit\] Prompt #9002 — #9001/m);
  assert.match(rewritten, /Re-run of #5676; depends_on: 5714; supersedes #5695\./);
});

test.after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});
