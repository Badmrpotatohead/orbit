import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { countRunBranchGitSpawns, invalidateSalvageRefCache, landRunBranch, listSalvageRefs, listSalvageRefsSummary, reconcileRunBranches } from '../src/run-branch-reconciler.js';

test('CLI and operator UI stay wired while automatic hot paths stay Git-scan-free', () => {
  const root = process.cwd();
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const cli = readFileSync(join(root, 'src', 'index.js'), 'utf8');
  const dashboard = readFileSync(join(root, 'src', 'dashboard.html'), 'utf8');
  const scheduler = readFileSync(join(root, 'src', 'git-truth-reconciler-scheduler.js'), 'utf8');
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  assert.match(pkg.scripts.reconcile, /src\/index\.js reconcile/);
  assert.match(cli, /command\('reconcile \[project\]'\)[\s\S]*--land \[branch\]/);
  assert.match(dashboard, /pdQueueOpenRunReconcile[\s\S]*Land with --no-ff/);
  assert.match(server, /reconcile-run-branches\/land[\s\S]*landRunBranch/);
  assert.doesNotMatch(scheduler, /reconcileRunBranches|mayHaveRunOrSalvageRefs|countRunBranchGitSpawns/);
  const terminalListener = server.slice(
    server.indexOf('queueSetTerminalTransitionListener(({ afterRow }) =>'),
    server.indexOf('const AUTONOMY_SWEEP_MIN_INTERVAL_MS'),
  );
  assert.doesNotMatch(terminalListener, /reconcileRunBranches|requestRunBranchReconciliation/);
});

function run(repo, args) {
  return String(execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Orbit Test', GIT_AUTHOR_EMAIL: 'orbit@test.invalid',
      GIT_COMMITTER_NAME: 'Orbit Test', GIT_COMMITTER_EMAIL: 'orbit@test.invalid' },
  }) || '').trim();
}

function commit(repo, file, content, message) {
  writeFileSync(join(repo, file), content, 'utf8');
  run(repo, ['add', '--', file]);
  run(repo, ['-c', 'core.hooksPath=.fixture-hooks', 'commit', '-m', message]);
  return run(repo, ['rev-parse', 'HEAD']);
}

function fakeDb(rows, transactions) {
  return {
    prepare(sql) {
      if (sql.includes('sqlite_master')) return { get: name => ['prompts', 'run_integration_transactions'].includes(name) ? { 1: 1 } : null };
      if (sql.includes('FROM prompts')) return { all: slug => rows.filter(row => row.project === slug) };
      if (sql.includes('FROM run_integration_transactions')) return { all: slug => transactions.filter(row => row.project === slug) };
      throw new Error(`Unexpected fixture SQL: ${sql}`);
    },
  };
}

test('salvage discovery skips git for negative ref stores and preserves populated results', () => {
  const root = join(process.cwd(), '.orbit', 'tmp', `salvage-ref-store-6124-${process.pid}`);
  const emptyRepo = join(root, 'empty');
  const populatedRepo = join(root, 'populated');
  const marker = join(root, 'git-was-invoked.txt');
  const fakeGit = join(root, 'git.cmd');
  const originalPath = process.env.PATH;
  const originalNow = Date.now;
  try {
    mkdirSync(join(emptyRepo, '.git', 'refs', 'heads'), { recursive: true });
    // If listSalvageRefs reaches execFileSync, this marker proves the negative
    // filesystem shortcut regressed. The command intentionally fails as well.
    writeFileSync(fakeGit, `@echo invoked>>"${marker}"\r\n@exit /b 1\r\n`, 'utf8');
    process.env.PATH = `${root};${originalPath || ''}`;
    invalidateSalvageRefCache(emptyRepo);
    assert.deepEqual(listSalvageRefs({ projectSlug: 'empty', project: { path: emptyRepo } }), []);
    assert.equal(existsSync(marker), false, 'a repo without salvage ref storage must not spawn git');

    process.env.PATH = originalPath;
    mkdirSync(populatedRepo, { recursive: true });
    run(populatedRepo, ['init', '--initial-branch=main']);
    const canonicalTip = commit(populatedRepo, 'base.txt', 'base\n', 'base');
    const tip = commit(populatedRepo, 'salvaged.txt', 'salvaged\n', 'salvaged work');
    run(populatedRepo, ['reset', '--hard', canonicalTip]);
    run(populatedRepo, ['update-ref', 'refs/salvage/q6124', tip]);
    const project = { path: populatedRepo, canonicalBranch: 'main' };
    Date.now = () => 1_800_000_000_000;
    invalidateSalvageRefCache(populatedRepo);
    const listed = listSalvageRefs({ projectSlug: 'populated', project });
    invalidateSalvageRefCache(populatedRepo);
    const reconciled = reconcileRunBranches({ projectSlug: 'populated', project }).salvageRefs;
    assert.deepEqual(listed, reconciled);
    assert.equal(listed[0].commitCount, 1);
  } finally {
    Date.now = originalNow;
    process.env.PATH = originalPath;
    invalidateSalvageRefCache(emptyRepo);
    invalidateSalvageRefCache(populatedRepo);
    rmSync(root, { recursive: true, force: true });
  }
});

test('Needs You summarizes 300 salvage refs with one Git process', () => {
  const root = join(process.cwd(), '.orbit', 'tmp', `salvage-summary-6857-${process.pid}`);
  try {
    mkdirSync(root, { recursive: true });
    run(root, ['init', '--initial-branch=main']);
    const tip = commit(root, 'base.txt', 'base\n', 'base');
    const input = Array.from({ length: 300 }, (_, index) => `update refs/salvage/stress-${index + 1} ${tip}\n`).join('');
    execFileSync('git', ['update-ref', '--stdin'], { cwd: root, input, encoding: 'utf8', windowsHide: true });
    const measured = countRunBranchGitSpawns(() => listSalvageRefsSummary({
      projectSlug: 'stress',
      project: { path: root, canonicalBranch: 'main' },
    }));
    assert.equal(measured.gitSpawns, 1);
    assert.equal(measured.value.length, 300);
    assert.ok(measured.value.every(item => item.metadataDeferred === true));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reconciliation skips git for repos without run or salvage ref stores', () => {
  const root = join(process.cwd(), '.orbit', 'tmp', `run-ref-store-6131-${process.pid}`);
  const repo = join(root, 'empty');
  const marker = join(root, 'git-was-invoked.txt');
  const fakeGit = join(root, 'git.cmd');
  const originalPath = process.env.PATH;
  try {
    mkdirSync(join(repo, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(fakeGit, `@echo invoked>>"${marker}"\r\n@exit /b 1\r\n`, 'utf8');
    process.env.PATH = `${root};${originalPath || ''}`;

    const report = reconcileRunBranches({ projectSlug: 'empty', project: { path: repo } });
    assert.equal(existsSync(marker), false, 'a repo without run/salvage ref storage must not spawn git');
    assert.deepEqual(report, {
      project: 'empty', projectRoot: repo, canonicalBranch: null, canonicalTip: null,
      generatedAt: report.generatedAt, readOnly: true, branches: [], salvageRefs: [], silentLossCount: 0,
    });
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test('reports silent loss read-only, lands clean work with a merge/log entry, and refuses conflicts', () => {
  const root = join(process.cwd(), '.orbit', 'tmp', `run-reconcile-6109-${process.pid}`);
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  try {
    run(repo, ['init', '--initial-branch=main']);
    commit(repo, 'base.txt', 'base\n', 'base');
    commit(repo, 'conflict.txt', 'base\n', 'conflict base');
    const base = run(repo, ['rev-parse', 'HEAD']);

    run(repo, ['checkout', '-b', 'run/q101']);
    const cleanTip = commit(repo, 'feature.txt', 'preserved work\n', '[Orbit] Prompt #6101 — preserved work');
    run(repo, ['checkout', 'main']);
    commit(repo, 'canonical-only.txt', 'new canonical work\n', 'canonical advances');

    run(repo, ['checkout', '-b', 'run/q102', base]);
    const conflictTip = commit(repo, 'conflict.txt', 'run version\n', '[Orbit] Prompt #6102 — conflicting work');
    run(repo, ['checkout', 'main']);
    commit(repo, 'conflict.txt', 'canonical version\n', 'canonical conflict');

    const rows = [
      { id: 101, project: 'fixture', prompt_number: '6101', content: '[Fixture] Prompt #6101 — preserved work', status: 'completed', verdict: 'shipped', run_commit_hash: cleanTip },
      { id: 102, project: 'fixture', prompt_number: '6102', content: '[Fixture] Prompt #6102 — conflicting work', status: 'completed', verdict: 'shipped', run_commit_hash: conflictTip },
    ];
    const transactions = [
      { id: 1, queue_row_id: 101, project: 'fixture', run_branch: 'run/q101' },
      { id: 2, queue_row_id: 102, project: 'fixture', run_branch: 'run/q102' },
    ];
    const db = fakeDb(rows, transactions);
    const project = { path: repo, canonicalBranch: 'main', completion_log: 'COMPLETION_LOG.md' };
    const statusBefore = run(repo, ['status', '--porcelain=v1', '--untracked-files=all']);
    const refsBefore = run(repo, ['show-ref']);

    const report = reconcileRunBranches({ projectSlug: 'fixture', project, db });
    const clean = report.branches.find(item => item.branch === 'run/q101');
    const conflict = report.branches.find(item => item.branch === 'run/q102');
    assert.equal(clean.silentLossSignature, true);
    assert.equal(clean.missingCompletionLog, true);
    assert.equal(clean.landable, true);
    assert.equal(conflict.conflict, true);
    assert.deepEqual(conflict.overlapFiles, ['conflict.txt']);
    assert.equal(conflict.landable, false);
    assert.equal(run(repo, ['status', '--porcelain=v1', '--untracked-files=all']), statusBefore);
    assert.equal(run(repo, ['show-ref']), refsBefore);

    assert.throws(() => landRunBranch({ projectSlug: 'fixture', project, db, branch: 'run/q102' }), /Refusing to land/);
    assert.equal(run(repo, ['rev-parse', 'run/q102']), conflictTip, 'conflicting evidence ref must not move');

    const landed = landRunBranch({ projectSlug: 'fixture', project, db, branch: 'run/q101' });
    assert.equal(landed.completionLogWritten, true);
    assert.equal(run(repo, ['rev-parse', 'main']), landed.mergeCommit);
    assert.equal(run(repo, ['rev-list', '--parents', '-n', '1', landed.mergeCommit]).split(/\s+/).length, 3, 'land must create a two-parent --no-ff merge');
    assert.match(run(repo, ['show', 'main:COMPLETION_LOG.archive.md']), /PROMPT #6101[\s\S]*Queue Row ID:\*\* q101/);
    assert.equal(run(repo, ['rev-parse', 'run/q101']), cleanTip, 'landed evidence ref must be preserved');
    assert.equal(run(repo, ['rev-parse', 'run/q102']), conflictTip, 'unlanded evidence ref must be preserved');
    assert.equal(run(repo, ['status', '--porcelain=v1', '--untracked-files=all']), '', 'landing keeps the checked-out canonical worktree clean');

    const after = reconcileRunBranches({ projectSlug: 'fixture', project, db });
    assert.equal(after.branches.some(item => item.branch === 'run/q101'), false);
    assert.equal(after.branches.some(item => item.branch === 'run/q102'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
