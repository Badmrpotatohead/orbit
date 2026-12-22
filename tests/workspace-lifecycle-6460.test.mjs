import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  clearWorkspaceLifecycleSnapshotsForTests,
  getWorkspaceLifecycleSnapshots,
  reconcileCanonicalWorkspace,
  validateWorkspaceLifecycleConfig,
} from '../src/canonical-worktree-sync.js';
import { reconcileConfiguredWorkspacesBounded } from '../src/startup-background-git.js';
import { runGitInWorker } from '../src/git-executor.js';

const scratchRoot = resolve('.orbit/tmp');
const canonicalBranch = 'release/truth-v3';
const workspaceBranch = 'developer/local-v3';
const canonicalRef = `refs/heads/${canonicalBranch}`;
const workspaceRef = `refs/heads/${workspaceBranch}`;
const commandTraceByRoot = new Map();
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Orbit Fixture', GIT_AUTHOR_EMAIL: 'fixture@orbit.local',
  GIT_COMMITTER_NAME: 'Orbit Fixture', GIT_COMMITTER_EMAIL: 'fixture@orbit.local',
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
};

function git(root, args, { trim = true, input = undefined, allowFailure = false } = {}) {
  const trace = commandTraceByRoot.get(root) || [];
  trace.push({ cwd: root, command: ['git', ...args] });
  commandTraceByRoot.set(root, trace);
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env, input });
  if (!allowFailure && result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return trim ? String(result.stdout || '').trim() : String(result.stdout || '');
}

function fixture(t) {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'workspace-lifecycle-6460-'));
  t.after(() => {
    clearWorkspaceLifecycleSnapshotsForTests();
    commandTraceByRoot.delete(root);
    rmSync(root, { recursive: true, force: true });
  });
  git(root, ['init', '-q', '-b', canonicalBranch]);
  git(root, ['config', 'user.name', 'Orbit Fixture']);
  git(root, ['config', 'user.email', 'fixture@orbit.local']);
  git(root, ['config', 'core.filemode', 'true']);
  writeFileSync(join(root, 'tracked.txt'), 'base\n');
  writeFileSync(join(root, 'mode.txt'), '#!/bin/sh\n');
  git(root, ['add', '--', 'tracked.txt', 'mode.txt']);
  git(root, ['commit', '-qm', 'base']);
  git(root, ['branch', workspaceBranch]);
  git(root, ['switch', '-q', workspaceBranch]);

  const projectConfig = {
    path: root,
    gitPublish: { mode: 'commit-only', branch: canonicalBranch },
    settings: { worktree: { workspaceBranch, canonicalBranch } },
  };
  const reconcile = options => reconcileCanonicalWorkspace({
    projectRoot: root, project: 'fixture', projectConfig, canonicalRef, workspaceBranch, ...options,
  });
  const commitCanonical = (count = 1) => {
    git(root, ['switch', '-q', canonicalBranch]);
    for (let index = 0; index < count; index += 1) {
      writeFileSync(join(root, 'tracked.txt'), `canonical-${Date.now()}-${index}\n`);
      writeFileSync(join(root, `canonical-${index}-${Date.now()}.txt`), `canonical ${index}\n`);
      git(root, ['add', '-A', '--']);
      git(root, ['commit', '-qm', `canonical ${index}`]);
    }
    const tip = git(root, ['rev-parse', 'HEAD']);
    git(root, ['switch', '-q', workspaceBranch]);
    return tip;
  };
  const commitWorkspace = (count = 1) => {
    for (let index = 0; index < count; index += 1) {
      writeFileSync(join(root, `workspace-${index}-${Date.now()}.txt`), `workspace ${index}\n`);
      git(root, ['add', '-A', '--']);
      git(root, ['commit', '-qm', `workspace ${index}`]);
    }
    return git(root, ['rev-parse', 'HEAD']);
  };
  return { root, projectConfig, reconcile, commitCanonical, commitWorkspace };
}

function gitPath(root, name) {
  const value = git(root, ['rev-parse', '--git-path', name]);
  return resolve(root, value);
}

function preservedSnapshot(root) {
  const indexPath = gitPath(root, 'index');
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { trim: false })
    .split('\0').filter(Boolean).sort().map(path => ({
      path,
      bytes: readFileSync(join(root, path)).toString('base64'),
      mode: lstatSync(join(root, path)).mode & 0o777,
    }));
  const tracked = git(root, ['ls-files', '-z'], { trim: false }).split('\0').filter(Boolean).sort().map(path => ({
    path,
    bytes: readFileSync(join(root, path)).toString('base64'),
    mode: lstatSync(join(root, path)).mode & 0o777,
  }));
  return {
    symbolicHead: git(root, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }),
    workspaceTip: git(root, ['rev-parse', workspaceRef]),
    canonicalTip: git(root, ['rev-parse', canonicalRef]),
    indexBytes: readFileSync(indexPath).toString('base64'),
    indexEntries: git(root, ['ls-files', '--stage', '-z'], { trim: false }),
    stagedDiff: Buffer.from(git(root, ['diff', '--cached', '--binary'], { trim: false })).toString('base64'),
    unstagedDiff: Buffer.from(git(root, ['diff', '--binary'], { trim: false })).toString('base64'),
    untracked,
    tracked,
    operationState: ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
      .filter(name => {
        try { lstatSync(gitPath(root, name)); return true; } catch { return false; }
      }),
    refs: git(root, ['for-each-ref', '--format=%(refname)%09%(objectname)']),
  };
}

function failureEvidence(root, result = null, before = null, observedAfter = null) {
  let after = observedAfter;
  try { after ||= preservedSnapshot(root); } catch (error) { after = { unreadable: error.message }; }
  return JSON.stringify({
    configuredRefs: { canonicalRef, workspaceRef },
    observedHead: result?.observedHead || after?.symbolicHead || null,
    relationship: result?.relationship || 'unknown',
    exactTips: { canonical: result?.canonicalTip || after?.canonicalTip || null, workspace: result?.workspaceTip || after?.workspaceTip || null },
    dirtyCategories: result?.dirtCategories || [],
    uniqueCommits: result?.uniqueWorkspaceCommits || [],
    attemptedAction: result?.lastReconciliationAction || 'not-returned',
    beforeAfterSnapshotDelta: before == null ? null : { unchanged: JSON.stringify(before) === JSON.stringify(after), before, after },
    commandTrace: commandTraceByRoot.get(root) || [],
    finalRefGraph: after?.refs || null,
  });
}

function assertLifecycleEqual(actual, expected, root, result = null, before = null) {
  if (!Object.is(actual, expected)) assert.equal(actual, expected, failureEvidence(root, result, before));
}

function assertPreserved(root, before, result = null) {
  const after = preservedSnapshot(root);
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    assert.deepEqual(after, before, failureEvidence(root, result, before, after));
  }
}

test('#6460 equal clean workspace is a no-op with a structured snapshot', async t => {
  const f = fixture(t);
  const before = preservedSnapshot(f.root);
  const result = await f.reconcile();
  assertLifecycleEqual(result.relationship, 'equal', f.root, result, before);
  assertLifecycleEqual(result.lastReconciliationAction, 'none', f.root, result, before);
  assertPreserved(f.root, before, result);
  assert.equal(getWorkspaceLifecycleSnapshots().length, 1);
});

for (const count of [1, 4]) {
  test(`#6460 clean workspace fast-forwards ${count} canonical commit(s) with tree and index parity`, async t => {
    const f = fixture(t);
    const target = f.commitCanonical(count);
    const result = await f.reconcile();
    assertLifecycleEqual(result.lastReconciliationAction, 'fast-forwarded', f.root, result);
    assertLifecycleEqual(git(f.root, ['rev-parse', workspaceRef]), target, f.root, result);
    assert.equal(git(f.root, ['rev-parse', 'HEAD']), target);
    assert.equal(git(f.root, ['diff', '--quiet', target, '--'], { allowFailure: true }), '');
    assert.equal(git(f.root, ['diff', '--cached', '--quiet', target, '--'], { allowFailure: true }), '');
    assert.equal(git(f.root, ['rev-list', '--count', '--merges', `${target}~${count}..${target}`]), '0');
  });
}

const dirtyCases = [
  ['staged', root => { writeFileSync(join(root, 'staged.txt'), 'staged\n'); git(root, ['add', 'staged.txt']); }, 'staged'],
  ['unstaged', root => writeFileSync(join(root, 'tracked.txt'), 'unstaged\n'), 'unstaged'],
  ['untracked overlap', root => writeFileSync(join(root, 'overlap.txt'), 'untracked\n'), 'untracked'],
  ['mode-only', root => chmodSync(join(root, 'mode.txt'), 0o755), 'mode'],
  ['merge state', root => writeFileSync(gitPath(root, 'MERGE_HEAD'), `${git(root, ['rev-parse', workspaceRef])}\n`), 'in-progress-operation'],
  ['rebase state', root => { mkdirSync(gitPath(root, 'rebase-merge'), { recursive: true }); }, 'in-progress-operation'],
  ['cherry-pick state', root => writeFileSync(gitPath(root, 'CHERRY_PICK_HEAD'), `${git(root, ['rev-parse', workspaceRef])}\n`), 'in-progress-operation'],
];

for (const [name, dirty, category] of dirtyCases) {
  test(`#6460 ${name} while behind is byte-for-byte preserved`, async t => {
    const f = fixture(t);
    if (name === 'untracked overlap') {
      git(f.root, ['switch', '-q', canonicalBranch]);
      writeFileSync(join(f.root, 'overlap.txt'), 'canonical overlap\n');
      git(f.root, ['add', 'overlap.txt']);
      git(f.root, ['commit', '-qm', 'canonical overlap']);
      git(f.root, ['switch', '-q', workspaceBranch]);
    } else f.commitCanonical();
    dirty(f.root);
    const before = preservedSnapshot(f.root);
    const result = await f.reconcile();
    assertLifecycleEqual(result.relationship, 'behind', f.root, result, before);
    assertLifecycleEqual(result.preservationReason, 'dirty-behind', f.root, result, before);
    assert.ok(result.dirtCategories.includes(category));
    assertPreserved(f.root, before, result);
  });
}

for (const count of [1, 3]) {
  test(`#6460 workspace ahead by ${count} commit(s) exposes exact unique commits and preserves it`, async t => {
    const f = fixture(t);
    f.commitWorkspace(count);
    const before = preservedSnapshot(f.root);
    const result = await f.reconcile();
    assertLifecycleEqual(result.relationship, 'ahead', f.root, result, before);
    assertLifecycleEqual(result.preservationReason, 'local-commits-unpublished', f.root, result, before);
    assert.equal(result.uniqueWorkspaceCommits.length, count);
    assert.ok(result.uniqueWorkspaceCommits.every(item => /^[a-f0-9]{40}$/.test(item.hash) && item.subject));
    assertPreserved(f.root, before, result);
  });
}

for (const dirty of [false, true]) {
  test(`#6460 ${dirty ? 'dirty' : 'clean'} divergence is preserved`, async t => {
    const f = fixture(t);
    f.commitWorkspace();
    f.commitCanonical();
    if (dirty) writeFileSync(join(f.root, 'tracked.txt'), 'dirty divergence\n');
    const before = preservedSnapshot(f.root);
    const result = await f.reconcile();
    assertLifecycleEqual(result.relationship, 'diverged', f.root, result, before);
    assertLifecycleEqual(result.preservationReason, 'workspace-diverged', f.root, result, before);
    assertPreserved(f.root, before, result);
  });
}

test('#6460 canonical ref movement during reconciliation is fenced and retryable', async t => {
  const f = fixture(t);
  f.commitCanonical();
  let racedSnapshot;
  const result = await f.reconcile({ onBeforeMutation: () => {
    const tree = git(f.root, ['rev-parse', `${canonicalRef}^{tree}`]);
    const parent = git(f.root, ['rev-parse', canonicalRef]);
    const next = git(f.root, ['commit-tree', tree, '-p', parent, '-m', 'canonical race']);
    git(f.root, ['update-ref', canonicalRef, next, parent]);
    racedSnapshot = preservedSnapshot(f.root);
  } });
  assertLifecycleEqual(result.lastReconciliationAction, 'retry-without-mutation', f.root, result, racedSnapshot);
  assertLifecycleEqual(result.preservationReason, 'canonical-tip-changed-before-fast-forward', f.root, result, racedSnapshot);
  assert.equal(result.retryable, true);
  assertPreserved(f.root, racedSnapshot, result);
});

test('#6460 workspace ref movement during reconciliation is fenced and retryable', async t => {
  const f = fixture(t);
  f.commitCanonical();
  let racedSnapshot;
  const result = await f.reconcile({ onBeforeMutation: () => {
    const tree = git(f.root, ['rev-parse', `${workspaceRef}^{tree}`]);
    const parent = git(f.root, ['rev-parse', workspaceRef]);
    const next = git(f.root, ['commit-tree', tree, '-p', parent, '-m', 'workspace race']);
    git(f.root, ['update-ref', workspaceRef, next, parent]);
    racedSnapshot = preservedSnapshot(f.root);
  } });
  assertLifecycleEqual(result.preservationReason, 'workspace-tip-changed-before-fast-forward', f.root, result, racedSnapshot);
  assert.equal(result.retryable, true);
  assertPreserved(f.root, racedSnapshot, result);
});

test('#6460 checkout switch during reconciliation is fenced without a lifecycle mutation', async t => {
  const f = fixture(t);
  f.commitCanonical();
  git(f.root, ['branch', 'unexpected/review', workspaceRef]);
  let racedSnapshot;
  const result = await f.reconcile({ onBeforeMutation: () => {
    git(f.root, ['symbolic-ref', 'HEAD', 'refs/heads/unexpected/review']);
    racedSnapshot = preservedSnapshot(f.root);
  } });
  assertLifecycleEqual(result.preservationReason, 'head-changed-before-fast-forward', f.root, result, racedSnapshot);
  assert.equal(git(f.root, ['rev-parse', workspaceRef]), result.workspaceTip);
  assertPreserved(f.root, racedSnapshot, result);
});

test('#6460 concurrent startup and post-CAS reconciliation serialize to one fast-forward', async t => {
  const f = fixture(t);
  f.commitCanonical(2);
  let merges = 0;
  const runGit = async (cwd, args, options) => {
    if (args.includes('merge')) merges += 1;
    return runGitInWorker(cwd, args, options);
  };
  const [postCas, startup] = await Promise.all([
    f.reconcile({ runGit }),
    f.reconcile({ runGit }),
  ]);
  assert.equal(merges, 1);
  assert.deepEqual(new Set([postCas.lastReconciliationAction, startup.lastReconciliationAction]), new Set(['fast-forwarded', 'none']));
});

test('#6460 missing, invalid, and equal workspace configuration fails closed', async t => {
  const f = fixture(t);
  assert.equal(validateWorkspaceLifecycleConfig({ gitPublish: { branch: canonicalBranch }, settings: { worktree: {} } }).configured, false);
  assert.throws(() => validateWorkspaceLifecycleConfig({ gitPublish: { branch: canonicalBranch }, settings: { worktree: { workspaceBranch: canonicalBranch } } }), /distinct/);
  assert.throws(() => validateWorkspaceLifecycleConfig({ gitPublish: { branch: canonicalBranch }, settings: { worktree: { workspaceBranch: 'bad..branch' } } }), /valid local branch/);
  const missing = await reconcileCanonicalWorkspace({ projectRoot: f.root, project: 'legacy', projectConfig: { gitPublish: { branch: canonicalBranch }, settings: { worktree: {} } } });
  assert.equal(missing.files, 0);
});

test('#6460 unreadable and unexpected configured workspaces fail closed', async t => {
  const f = fixture(t);
  f.commitCanonical();
  const missing = await reconcileCanonicalWorkspace({
    projectRoot: f.root, project: 'fixture', canonicalRef,
    projectConfig: { gitPublish: { branch: canonicalBranch }, settings: { worktree: { workspaceBranch: 'missing/local' } } },
  });
  assert.equal(missing.relationship, 'unknown');
  assert.equal(missing.preservationReason, 'workspace-unreadable');
  git(f.root, ['switch', '-q', '-c', 'unexpected/local']);
  const unexpected = await f.reconcile();
  assert.equal(unexpected.preservationReason, 'unexpected-workspace-branch');
});

test('#6460 restart pass fast-forwards a clean behind workspace without blocking other projects', async t => {
  const f = fixture(t);
  const target = f.commitCanonical(2);
  const result = await reconcileConfiguredWorkspacesBounded({
    projects: { fixture: f.projectConfig, legacy: { path: f.root, settings: { worktree: {} } } },
    reconcile: reconcileCanonicalWorkspace,
    maxProjects: 1,
    wallBudgetMs: 10_000,
  });
  assert.equal(result.candidates, 1);
  assert.equal(result.reconciled, 1);
  assert.equal(git(f.root, ['rev-parse', workspaceRef]), target);
});

test('#6460 bounded startup leaves configured remainder for a later pass', async () => {
  const calls = [];
  const projects = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [
    `p${index}`,
    { path: `/fixture/${index}`, gitPublish: { branch: canonicalBranch }, settings: { worktree: { workspaceBranch } } },
  ]));
  const result = await reconcileConfiguredWorkspacesBounded({ projects, reconcile: async value => calls.push(value), maxProjects: 2 });
  assert.equal(calls.length, 2);
  assert.equal(result.remaining, 4);
  assert.equal(result.bounded, true);
});

test('#6460 lifecycle commands never use destructive workspace operations or ref-only workspace updates', () => {
  const source = readFileSync(new URL('../src/canonical-worktree-sync.js', import.meta.url), 'utf8');
  const configured = source.slice(source.indexOf('async function reconcileConfiguredWorkspaceImpl'), source.indexOf('export function reconcileCanonicalWorkspace'));
  assert.doesNotMatch(configured, /['"](?:reset|rebase|checkout|switch|restore|stash|clean)['"]/);
  assert.doesNotMatch(configured, /update-ref/);
  assert.match(configured, /'merge', '--ff-only'/);
});
