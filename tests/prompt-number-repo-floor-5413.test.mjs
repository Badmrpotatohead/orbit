import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const testRoot = join(tmpdir(), `orbit-prompt-floor-${randomUUID()}`);
const configDir = join(testRoot, 'config');
const projectDir = join(testRoot, 'imported-project');
mkdirSync(configDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;

const floorModule = await import('../src/prompt-number-repo-floor.js');
const configModule = await import('../src/config.js');

function writeConfig(projects) {
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projects }), 'utf8');
}

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('import seed derives nextPromptNumber from cloned completion log and never lowers an existing counter', () => {
  writeFileSync(join(projectDir, 'COMPLETION_LOG.md'), [
    '# Completion Log — Imported',
    '## PROMPT #1 — first',
    '## PROMPT #1417 — latest',
  ].join('\n'), 'utf8');
  const imported = { path: projectDir, completion_log: 'COMPLETION_LOG.md' };
  assert.equal(floorModule.seedProjectNextPromptNumber(imported, { readGitSubjects: () => '' }), 1418);
  assert.equal(imported.nextPromptNumber, 1418);

  imported.nextPromptNumber = 1500;
  assert.equal(floorModule.seedProjectNextPromptNumber(imported, { readGitSubjects: () => '' }), 1500);
});

test('project registration save seeds a missing counter from the cloned completion log', () => {
  configModule.saveConfig({
    projects: {
      imported: { path: projectDir, completion_log: 'COMPLETION_LOG.md' },
    },
  });
  const persisted = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
  assert.equal(persisted.projects.imported.nextPromptNumber, 1418);
});

test('repo source parser includes real git prompt tags and ignores bookkeeping tags', () => {
  const floor = floorModule.computeRepoSharedPromptNumberFloor(
    { path: projectDir, completion_log: 'missing.md' },
    { readGitSubjects: () => '[Orbit] Prompt #1594 — ship\nchore: completion log for prompt #9000' },
  );
  assert.equal(floor, 1595);
});

test('shared evidence cache reads default-branch subjects and completion logs, then invalidates only on HEAD change', () => {
  const sharedDir = join(testRoot, 'shared-evidence-project');
  const refDir = join(sharedDir, '.git', 'refs', 'heads');
  mkdirSync(refDir, { recursive: true });
  writeFileSync(join(sharedDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  writeFileSync(join(refDir, 'main'), `${'a'.repeat(40)}\n`, 'utf8');
  floorModule.resetSharedPromptEvidenceCacheForTests();

  let gitReads = 0;
  const history = [
    `${'1'.repeat(40)}\x1f[Orbit] Prompt #6187 — Run marked verification checks`,
    `${'2'.repeat(40)}\x1f[Orbit] Prompt #6187 — Cache the numbering authority`,
    `${'3'.repeat(40)}\x1f[Orbit] Prompt #6195 — Current completion`,
  ].join('\n');
  const completionLog = [
    '## PROMPT #6195 — Current completion',
    '**Status:** ✅ Shipped',
    `**Commit:** ${'3'.repeat(40)}`,
  ].join('\n');
  const readGitHistory = () => { gitReads += 1; return history; };
  const readLog = (_path, options = {}) => ({
    signature: 'stable-log',
    content: options.includeContent === false ? null : completionLog,
  });
  const project = { path: sharedDir, completion_log: 'COMPLETION_LOG.md', defaultBranch: 'main' };

  const first = floorModule.readRepoSharedPromptEvidence(project, { readGitHistory, readLog });
  assert.equal(gitReads, 1);
  assert.deepEqual(first.collisions.map((group) => group.label), ['6187']);
  assert.equal(first.observations.filter((item) => item.label === '6195').length, 1, 'same commit in Git and the log must be one evidence item');

  floorModule.readRepoSharedPromptEvidence(project, { readGitHistory, readLog });
  assert.equal(gitReads, 1, 'a warm registration lookup must not scan Git');

  writeFileSync(join(refDir, 'main'), `${'b'.repeat(40)}\n`, 'utf8');
  floorModule.readRepoSharedPromptEvidence(project, { readGitHistory, readLog });
  assert.equal(gitReads, 2, 'the default-branch cache must invalidate when its ref advances');
});

test('compact-log phantom chores and suppressed ranges cannot contaminate the durable floor', () => {
  const compact = [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '| #9000 | ✅ Shipped | chore: completion log for prompt | deadbeef | 2026-07-17 |',
    '| #100 | ✅ Shipped | real feature | cafe1234 | 2026-07-16 |',
  ].join('\n');
  const floor = floorModule.computeRepoSharedPromptNumberFloor(
    { path: projectDir, completion_log: 'COMPLETION_LOG.md', suppressedNumberRanges: [[8000, 9999]] },
    { readFile: () => compact, readGitSubjects: () => '' },
  );
  assert.equal(floor, 101);
});

test('transactional allocation on an empty imported-node DB starts above the completion log', async () => {
  writeConfig({ hereforit: { path: projectDir, completion_log: 'COMPLETION_LOG.md' } });
  const queue = await import(`../src/queue.js?floor-test=${randomUUID()}`);
  await queue.initQueue();
  const queued = queue.assignAndEnqueue(
    'hereforit',
    '[HereForIt] Prompt #NEXT — imported-node allocation\ncomplexity: low',
  );
  assert.equal(queued.promptNumber, '1418');
  const second = queue.assignAndEnqueue(
    'hereforit',
    '[HereForIt] Prompt #NEXT — concurrent-safe successor\ncomplexity: low',
  );
  assert.equal(second.promptNumber, '1419');
});

test('uninspectable registered repo fails closed while DB-only history still keeps its dense floor', async () => {
  writeConfig({ fallback: { path: join(testRoot, 'missing-project'), completion_log: 'COMPLETION_LOG.md' } });
  const queue = await import(`../src/queue.js?fallback-test=${randomUUID()}`);
  await queue.initQueue();
  const db = queue.getDb();
  db.prepare(`INSERT INTO prompts (project, content, status, prompt_number) VALUES (?, ?, 'completed', ?)`)
    .run('fallback', '[Fallback] Prompt #2000 — existing', '2000');

  assert.throws(() => queue.assignAndEnqueue(
    'fallback',
    '[Fallback] Prompt #NEXT — fail-safe allocation\ncomplexity: low',
  ), error => error.code === 'PROMPT_NUMBER_AUTHORITY_EVIDENCE_UNAVAILABLE');
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments WHERE project = 'fallback'
  `).get().count, 0);

  db.prepare(`INSERT INTO prompts (project, content, status, prompt_number) VALUES (?, ?, 'completed', ?)`)
    .run('outlier', '[Outlier] Prompt #1 — contamination', '1');
  for (const n of [752, 753]) {
    db.prepare(`INSERT INTO prompts (project, content, status, prompt_number) VALUES (?, ?, 'completed', ?)`)
      .run('outlier', `[Outlier] Prompt #${n} — dense run`, String(n));
  }
  const outlierSafe = queue.assignAndEnqueue(
    'outlier',
    '[Outlier] Prompt #NEXT — keep dense run\ncomplexity: low',
  );
  assert.equal(outlierSafe.promptNumber, '754');
});
