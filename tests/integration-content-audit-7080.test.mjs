import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  collectIntegrationContentCandidates,
  runIntegrationContentAudit,
} from '../src/integration-content-audit.js';
import { git, spawnGit } from './helpers/git.mjs';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
const fixtureRoot = mkdtempSync(join(scratch, 'integration-content-7080-'));
after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

function write(name, value) {
  writeFileSync(join(fixtureRoot, name), value, 'utf8');
}

function commit(subject) {
  git(fixtureRoot, ['add', '.']);
  git(fixtureRoot, ['commit', '-m', subject]);
  return git(fixtureRoot, ['rev-parse', 'HEAD']);
}

git(fixtureRoot, ['init', '-b', 'master']);
git(fixtureRoot, ['config', 'user.name', 'Orbit Test']);
git(fixtureRoot, ['config', 'user.email', 'orbit-test@example.invalid']);
write('common.txt', 'base\n');
const base = commit('base');

git(fixtureRoot, ['switch', '-c', 'run/q-two-commits']);
write('work.txt', 'implementation\n');
const missingWorkCommit = commit('[Orbit] Prompt #7080 — implementation');
write('fixture.txt', 'fixture-only\n');
const integratedTrailingCommit = commit('[Orbit] Prompt #7080 — fixture');

git(fixtureRoot, ['switch', 'master']);
git(fixtureRoot, ['cherry-pick', integratedTrailingCommit]);
const rewrittenTrailingCommit = git(fixtureRoot, ['rev-parse', 'HEAD']);
assert.notEqual(rewrittenTrailingCommit, integratedTrailingCommit, 'fixture requires a rewritten integration hash');

git(fixtureRoot, ['switch', '-c', 'run/q-conflict', base]);
write('common.txt', 'branch version\n');
const conflictingCommit = commit('[Orbit] Prompt #7080 — conflicting implementation');
git(fixtureRoot, ['switch', 'master']);
write('common.txt', 'master version\n');
commit('master moved the same line');

// A commit that IS an ancestor of master (its content is genuinely there),
// but master has since further edited the very same line, so a direct
// reverse-apply against the *current* tip conflicts. Retrying at this
// commit's merge-base with master — which, since it is an ancestor, is the
// commit's own tree — reverse-applies cleanly: the content landed, the tree
// simply moved on since.
write('mbase.txt', 'state-0\n');
commit('mbase seed');
write('mbase.txt', 'state-1\n');
const mergeBaseOwnedCommit = commit('[Orbit] Prompt #7080 — mbase owned change');
write('mbase.txt', 'state-2\n');
commit('master advances mbase past the owned change');

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT,
      verdict TEXT,
      completed_at TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_method TEXT,
      integration_content_state TEXT,
      integration_content_checked_at TEXT,
      integration_content_target_ref TEXT,
      integration_content_target_hash TEXT,
      integration_content_input_hash TEXT,
      integration_content_evidence TEXT,
      integration_content_attempts INTEGER,
      integration_content_undetermined_attempts INTEGER,
      integration_content_next_retry_at TEXT,
      integration_content_parked_at TEXT
    );
    CREATE TABLE prompt_run_commits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER,
      commit_hash TEXT,
      commit_sequence INTEGER,
      run_branch TEXT,
      baseline_commit TEXT,
      record_source TEXT,
      recorded_at TEXT
    );
  `);
  const insert = db.prepare(`
    INSERT INTO prompts (
      id, project, prompt_number, status, verdict, completed_at,
      reported_commit_hash, commit_verified_hash, run_commit_hash,
      integrated_commit_hash, integration_method
    ) VALUES (?, 'orbit', ?, 'completed', 'shipped', '2026-09-03T00:00:00.000Z', ?, ?, ?, ?, 'cherry_pick')
  `);
  insert.run(1, 'synthetic-two', missingWorkCommit, integratedTrailingCommit, integratedTrailingCommit, rewrittenTrailingCommit);
  insert.run(2, 'synthetic-rewritten', integratedTrailingCommit, integratedTrailingCommit, integratedTrailingCommit, rewrittenTrailingCommit);
  insert.run(3, 'synthetic-conflict', conflictingCommit, conflictingCommit, conflictingCommit, rewrittenTrailingCommit);
  insert.run(4, 'synthetic-missing', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', null, null, rewrittenTrailingCommit);
  insert.run(5, 'synthetic-mergebase-merged', mergeBaseOwnedCommit, mergeBaseOwnedCommit, mergeBaseOwnedCommit, rewrittenTrailingCommit);
  const ledger = db.prepare(`
    INSERT INTO prompt_run_commits
      (queue_row_id, commit_hash, commit_sequence, run_branch, baseline_commit, record_source, recorded_at)
    VALUES (?, ?, ?, ?, ?, 'post-commit-hook', '2026-09-03T00:00:00.000Z')
  `);
  ledger.run(1, missingWorkCommit, 1, 'run/q-two-commits', base);
  ledger.run(1, integratedTrailingCommit, 2, 'run/q-two-commits', base);
  ledger.run(2, integratedTrailingCommit, 1, 'run/q-rewritten', base);
  ledger.run(3, conflictingCommit, 1, 'run/q-conflict', base);
  return db;
}

function testRunGit(counter) {
  return async (cwd, args, options = {}) => {
    counter.count += 1;
    // options.env carries the module's per-check GIT_INDEX_FILE isolation.
    // sanitizeGitEnv() strips that same variable from baseEnv (it's an
    // ambient git-boundary var), so it must be reapplied via extraEnv or two
    // concurrently-isolated checks (e.g. a target-tree check and a
    // merge-base retry) would silently collapse onto the same real index.
    const result = spawnGit(cwd, args, {
      extraEnv: options.env || {},
      spawnOpts: {
        input: options.input,
        timeout: options.timeout,
        maxBuffer: 16 * 1024 * 1024,
      },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error };
  };
}

test('content replay distinguishes a missing first commit, a rewritten merge, and a conflict', async () => {
  const db = createDb();
  const counter = { count: 0 };
  try {
    const beforeVerdicts = db.prepare('SELECT id, status, verdict FROM prompts ORDER BY id').all();
    const result = await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      force: true,
      persist: true,
      limit: null,
      runGit: testRunGit(counter),
      now: () => '2026-09-03T01:00:00.000Z',
    });
    assert.deepEqual(result.tally, { merged: 2, unmerged: 1, undetermined: 2 });

    const byId = new Map(result.results.map(row => [row.queueRowId, row]));
    assert.equal(byId.get(1).state, 'unmerged');
    assert.deepEqual(byId.get(1).evidence.unmergedCommits, [missingWorkCommit]);
    assert.equal(byId.get(1).evidence.commits.find(commit => commit.hash === integratedTrailingCommit).state, 'merged');
    assert.equal(byId.get(2).state, 'merged', 'rewritten hash with the same content is merged');
    assert.equal(byId.get(3).state, 'undetermined',
      'a clean replay at the original base cannot establish absence at the target');
    assert.equal(byId.get(4).state, 'undetermined', 'a missing commit is not called unmerged');
    assert.equal(byId.get(5).state, 'merged',
      'a patch that conflicts against current master but reverse-applies cleanly at its merge-base already landed, the tree just moved on');
    assert.match(byId.get(5).evidence.commits[0].reason, /reachable.*subsequently modified/);
    assert.deepEqual(db.prepare('SELECT id, status, verdict FROM prompts ORDER BY id').all(), beforeVerdicts,
      'the additive audit must never rewrite status or verdict');

    const persisted = db.prepare(`
      SELECT integration_content_state, integration_content_checked_at,
             integration_content_target_hash, integration_content_evidence
        FROM prompts WHERE id = 1
    `).get();
    assert.equal(persisted.integration_content_state, 'unmerged');
    assert.equal(persisted.integration_content_checked_at, '2026-09-03T01:00:00.000Z');
    assert.equal(persisted.integration_content_target_hash, git(fixtureRoot, ['rev-parse', 'master']));
    assert.match(persisted.integration_content_evidence, new RegExp(missingWorkCommit));

    const candidates = collectIntegrationContentCandidates(db, { project: 'orbit' });
    assert.equal(candidates.find(row => row.id === 1).owned_commits.length, 2,
      'every prompt-owned run commit is retained, not only the reported/tip commit');

    const bounded = await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      force: true,
      persist: false,
      limit: 1,
      runGit: testRunGit(counter),
    });
    assert.equal(bounded.results.length, 1);
    assert.equal(bounded.hasMore, true);
    assert.equal(bounded.remainingCount, 4,
      'bounded backfills report the remaining rows so the governed scheduler can continue');

    const beforeIdle = counter.count;
    const idle = await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      targetHeads: { orbit: git(fixtureRoot, ['rev-parse', 'master']) },
      now: () => '2026-09-03T01:01:00.000Z',
      runGit: testRunGit(counter),
    });
    assert.equal(idle.results.length, 0);
    assert.ok(counter.count - beforeIdle <= 2, 'idle target hint is checked against the live ref without replay');
  } finally {
    db.close();
  }
});

function integrationUiRuntime() {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const start = dashboard.indexOf('function _integrationContentFact(entry)');
  const end = dashboard.indexOf('\nvar _renderPipelineRowsRaf', start);
  assert.ok(start >= 0 && end > start, 'integration-content UI helper block exists');
  const context = vm.createContext({ JSON, esc: value => String(value ?? '') });
  vm.runInContext(`${dashboard.slice(start, end)}\nthis.api={_integrationContentBadgeHtml,_integrationContentEvidenceHtml,_integrationContentDisclosureHtml};`, context);
  return { dashboard, api: context.api };
}

test('Pipeline and Completions render the stored three-state fact on the row with expandable evidence', () => {
  const { dashboard, api } = integrationUiRuntime();
  const evidence = {
    checkedAt: '2026-09-03T01:00:00.000Z',
    targetRef: 'refs/heads/master',
    targetHash: rewrittenTrailingCommit,
    reportedCommit: missingWorkCommit,
    integratedCommit: rewrittenTrailingCommit,
    commits: [
      { hash: missingWorkCommit, state: 'unmerged', reason: 'clean non-empty replay' },
      { hash: integratedTrailingCommit, state: 'merged', reason: 'content is present' },
    ],
  };
  const unmerged = { integrationContentState: 'unmerged', integrationContentEvidence: evidence };
  const pipelineBadge = api._integrationContentBadgeHtml(unmerged, { togglePipelineEvidence: true });
  const pipelineDisclosure = api._integrationContentDisclosureHtml(unmerged);
  const completionBadge = api._integrationContentBadgeHtml(unmerged);
  const completionEvidence = api._integrationContentEvidenceHtml(unmerged);
  assert.match(pipelineBadge, /Work missing from master/);
  assert.match(pipelineDisclosure, new RegExp(missingWorkCommit));
  assert.match(completionBadge, /Work missing from master/);
  assert.match(completionEvidence, new RegExp(missingWorkCommit));
  assert.match(api._integrationContentBadgeHtml({ ...unmerged, integrationContentState: 'merged' }), /Work present/);
  assert.match(api._integrationContentBadgeHtml({ ...unmerged, integrationContentState: 'undetermined' }), /Merge check inconclusive/);
  assert.match(dashboard, /_integrationContentBadgeHtml\(item, \{ togglePipelineEvidence: true \}\)/,
    'Pipeline places the indicator beside its status');
  assert.match(dashboard, /_integrationContentBadgeHtml\(e\)/,
    'Completions places the indicator beside its terminal pill');
});

test('detector is admitted through both background governors and is absent from render and poll work', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const audit = readFileSync(new URL('../src/integration-content-audit.js', import.meta.url), 'utf8');
  assert.match(server, /enqueueBackgroundRepositoryMaintenance\(\s*`integration-content:\$\{slug\}`/);
  assert.match(server, /_ioGovernor\.run\(\s*`integrationContentAudit\.run:\$\{slug\}`/);
  assert.match(server, /target-head-initialized/);
  assert.match(server, /target-advanced/);
  assert.match(server, /post-ready-backfill/);
  assert.match(server, /bounded-backfill-continuation/);
  assert.match(server, /app\._scheduleIntegrationContentAudit = _scheduleIntegrationContentAudit/);
  assert.doesNotMatch(dashboard.slice(dashboard.indexOf('function _integrationContentFact'), dashboard.indexOf('\nvar _renderPipelineRowsRaf')), /fetch\(|safeFetch\(|\/queue\/all/);
  assert.match(audit, /'--is-ancestor'/, 'reachability prevents false absence after a revert');
  assert.doesNotMatch(audit, /merge-base-read-tree/, 'the tautological base replay is removed');
});
