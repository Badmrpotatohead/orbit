import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { execFileSync } from '../src/managed-child-process.js';
import { buildProjection, fetchGitCommitsAsync, toViewEntry } from '../src/completion-projection.js';
import { withRunTrailer } from '../src/orbit-run-trailer.js';
import { appendCompletionReportRequirement } from '../src/prompt-preamble.js';

test('Git history attributes commits by run, retains legacy subjects and surfaces conflicting merges', async t => {
  const repo = mkdtempSync(join(process.env.TEMP || process.env.TMPDIR || '.', 'orbit-run-trailer-'));
  t.after(() => rmSync(repo, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const commit = (file, message) => {
    writeFileSync(join(repo, file), file);
    git('add', '--', file);
    git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'Orbit Test');
  git('config', 'user.email', 'orbit-test@example.invalid');
  const attempt = randomUUID();
  const otherAttempt = randomUUID();
  const legacy = commit('legacy.js', '[Orbit] Prompt #8652 — Legacy work');
  const tagged = commit('tagged.js', withRunTrailer('Commit without a display number', attempt));
  const mismatch = commit('mismatch.js', withRunTrailer('[Orbit] Prompt #8655 — Conflicting subject', otherAttempt));
  git('switch', '-c', 'run-fixture');
  commit('branch.js', 'Branch work');
  git('switch', 'main');
  git('merge', '--no-ff', '-m', withRunTrailer('Integrate two runs', attempt, otherAttempt), 'run-fixture');
  const merge = git('rev-parse', 'HEAD');

  const commits = await fetchGitCommitsAsync(repo, { limit: 20, coalesce: false });
  assert.deepEqual(commits.find(c => c.hash === tagged)?.runIds, [attempt]);
  assert.deepEqual(commits.find(c => c.hash === legacy)?.runIds, []);
  assert.deepEqual(commits.find(c => c.hash === merge)?.runIds, [attempt, otherAttempt]);
  assert.deepEqual(commits.find(c => c.hash === merge)?.files, ['branch.js']);

  const entries = buildProjection({ commits, slug: 'orbit', promptRows: [
    { id: 1, prompt_number: '8653', launch_attempt_id: null, launch_attempt_ids: JSON.stringify([attempt]), status: 'running' },
    { id: 2, prompt_number: '8654', launch_attempt_id: otherAttempt, status: 'running' },
  ] });
  const byCommit = hash => entries.find(entry => entry.commit === hash);
  assert.equal(byCommit(legacy)?.number, '8652');
  assert.equal(byCommit(tagged)?.number, '8653');
  assert.equal(byCommit(tagged)?.queueRowId, 1);
  for (const hash of [mismatch, merge]) {
    const entry = byCommit(hash);
    assert.equal(entry.number, null);
    assert.ok(toViewEntry(entry).flags.includes('projection-conflict'));
  }
  assert.match(byCommit(mismatch).notes, /#8654.*#8655/);
  assert.match(byCommit(merge).notes, /multiple distinct/);
});

test('queued prompt commit instructions carry the UUID and preserve the display subject', () => {
  const launchAttemptId = randomUUID();
  const prompt = appendCompletionReportRequirement('Task', { launchAttemptId, assignedPromptNumber: '8659' });
  assert.ok(prompt.includes(`git commit -m "[Project] Prompt #N — <short description>" -m "Orbit-Run-Id: ${launchAttemptId}"`));
  assert.ok(prompt.includes(`If STEP 3 creates an integration commit, include Orbit-Run-Id: ${launchAttemptId}`));
  assert.ok(prompt.includes('AUTHORITATIVE PROMPT NUMBER: #8659.'));
});
