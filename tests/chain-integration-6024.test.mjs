// #6024 — chain integration: pre-check, Orbit-performed merge, Apollo path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

import {
  precheckChainMerge,
  performCleanChainMerge,
  prepareApolloConflictResolution,
  resolveApolloMergeOutcome,
  chainIntegrationUiState,
  chainMergeWorktreePath,
  CHAIN_MERGE_WORKTREE_PREFIX,
} from '../src/chain-integration.js';
import { createChain, chainBranchName, closeChain, getChain, detectChainIntegration } from '../src/chain-lifecycle.js';
import { ensureChainWorkspaceSchema, declareChainWorkspace, getChainWorkspace } from '../src/chain-eligibility.js';
import { provisionChainWorkspace } from '../src/chain-workspace.js';
import { dependencyPoolSlotPath } from '../src/worktree-run-isolation.js';
import { registerManagedWorktreeLocation } from '../src/managed-worktree-locations.js';

process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
process.env.GIT_CONFIG_VALUE_0 = '/dev/null';

let DatabaseSync = null;
let setupError = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch (err) {
  setupError = err;
}
let gitMergeTreeOk = false;
try {
  const version = execFileSync('git', ['--version']).toString().match(/(\d+)\.(\d+)/);
  gitMergeTreeOk = version && (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= 38));
} catch { /* skip below */ }
const skip = setupError ? `node:sqlite unavailable: ${setupError.message}`
  : (!gitMergeTreeOk ? 'git >= 2.38 (merge-tree --write-tree) unavailable' : false);
const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL, prompt_number TEXT, depends_on TEXT,
    status TEXT DEFAULT 'completed', terminal_reason TEXT, content TEXT,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT
  )`);
  ensureChainWorkspaceSchema(db);
  return db;
}

function gitRepo() {
  const root = mkdtempSync(join(scratchRoot, 'orbit-chain-6024-'));
  const git = (args, cwd = root) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git(['init', '-b', 'master']);
  git(['config', 'core.hooksPath', '/dev/null']);
  writeFileSync(join(root, '.git', 'info', 'exclude'), '.worktrees/\n');
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  writeFileSync(join(root, 'base.txt'), 'line1\nline2\nline3\n');
  git(['add', '.']); git(['commit', '-m', 'base']);
  return { root, git };
}

/** Build a completed 2-member chain whose branch has committed work. */
function completedChain(db, root, { conflicting = false } = {}) {
  const ids = [1, 2].map(i => Number(db.prepare('INSERT INTO prompts (project, prompt_number, depends_on) VALUES (?, ?, ?)')
    .run('orbit', String(i), i === 1 ? null : String(i - 1)).lastInsertRowid));
  const chainId = createChain(db, { projectId: 'orbit', initialMemberRowIds: ids });
  declareChainWorkspace(db, { chainId, projectId: 'orbit', branchName: chainBranchName(chainId) });
  const ws = provisionChainWorkspace({ db, projectRoot: root, chainId, projectId: 'orbit', canonicalRef: 'refs/heads/master' });
  writeFileSync(join(ws.worktreePath, 'chain-work.txt'), 'chain output');
  if (conflicting) writeFileSync(join(ws.worktreePath, 'base.txt'), 'line1\nCHAIN EDIT\nline3\n');
  execFileSync('git', ['add', '.'], { cwd: ws.worktreePath });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'chain work'], { cwd: ws.worktreePath });
  closeChain(db, chainId);
  const statuses = Object.fromEntries(ids.map(id => [id, { terminal: true, succeeded: true }]));
  return { chainId, ids, ws, statuses };
}

function snapshotTree(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === '.git' || name === '.worktrees') continue;
    const full = join(dir, name);
    const stat = statSync(full);
    out.push(`${name}:${stat.isDirectory() ? 'dir' : readFileSync(full, 'utf8')}`);
  }
  return out.sort().join('|');
}

test('mergeable chain offers a Merge button; one merge call integrates it and the state flips', { skip }, async () => {
  const { root, git } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, statuses } = completedChain(db, root);
    const ui = chainIntegrationUiState(db, { projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(ui.state, 'completed_unintegrated_mergeable');
    assert.equal(ui.offerMergeButton, true);
    assert.equal(ui.offerApollo, false);
    assert.match(ui.copy, /Ready to merge into `master`/);

    const merged = await performCleanChainMerge({ db, projectRoot: root, chainId, canonicalRef: 'refs/heads/master', memberStatuses: statuses });
    assert.equal(merged.ok, true, merged.reason);
    assert.equal(merged.changed, true);
    assert.equal(merged.integrated, true);
    assert.equal(merged.chainState, 'integrated');
    assert.equal(getChain(db, chainId).state, 'integrated');
    const after = chainIntegrationUiState(db, { projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(after.state, 'integrated');
    assert.equal(after.offerMergeButton, false);
    assert.match(after.copy, /now part of `master`/);
    // The ref and the clean canonical checkout both receive the merge.
    assert.equal(git(['show', 'refs/heads/master:chain-work.txt']), 'chain output');
    assert.equal(readFileSync(join(root, 'chain-work.txt'), 'utf8'), 'chain output');
    assert.equal(git(['status', '--porcelain']), '', 'checked-out canonical branch stays clean');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a dirty checkout on a different branch stays byte-identical while canonical still merges', { skip }, async () => {
  const { root, git } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, statuses } = completedChain(db, root);
    // canonical checkout: DIRTY and on a different branch
    git(['checkout', '-b', 'sidework']);
    writeFileSync(join(root, 'dirty-wip.txt'), 'uncommitted user work');
    writeFileSync(join(root, 'base.txt'), 'line1\nline2\nline3\nuser dirty edit\n');
    const before = snapshotTree(root);
    const headBefore = git(['symbolic-ref', 'HEAD']);

    const merged = await performCleanChainMerge({ db, projectRoot: root, chainId, canonicalRef: 'refs/heads/master', memberStatuses: statuses });
    assert.equal(merged.ok, true, merged.reason);
    assert.equal(merged.changed, true);

    // canonical checkout byte-identical, still on sidework, still dirty
    assert.equal(snapshotTree(root), before);
    assert.equal(git(['symbolic-ref', 'HEAD']), headBefore);
    assert.equal(readFileSync(join(root, 'dirty-wip.txt'), 'utf8'), 'uncommitted user work');
    // and master still advanced (the checkout is merely "behind")
    assert.equal(git(['show', 'refs/heads/master:chain-work.txt']), 'chain output');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('conflicting chain offers Apollo, not a Merge button; failed attempt leaves everything unchanged', { skip }, async () => {
  const { root, git } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, statuses } = completedChain(db, root, { conflicting: true });
    // canonical edits the SAME line the chain edited
    writeFileSync(join(root, 'base.txt'), 'line1\nCANONICAL EDIT\nline3\n');
    git(['add', '.']); git(['commit', '-m', 'canonical conflicting edit']);

    const ui = chainIntegrationUiState(db, { projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(ui.state, 'completed_unintegrated_conflicting');
    assert.equal(ui.offerMergeButton, false, 'never offer a Merge button known to fail');
    assert.equal(ui.offerApollo, true);
    assert.ok(ui.conflictFiles.includes('base.txt'));
    assert.match(ui.copy, /Apollo can resolve/);

    // direct merge call also refuses without changing anything
    const branchTip = git(['rev-parse', chainBranchName(chainId)]);
    const masterTip = git(['rev-parse', 'master']);
    const refused = await performCleanChainMerge({ db, projectRoot: root, chainId, canonicalRef: 'refs/heads/master', memberStatuses: statuses });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'conflicts');
    assert.equal(refused.changed, false);
    assert.equal(git(['rev-parse', chainBranchName(chainId)]), branchTip);
    assert.equal(git(['rev-parse', 'master']), masterTip);
    assert.equal(getChain(db, chainId).state, 'eligible'); // untouched by the refusal
    // scratch tree does not linger
    assert.ok(!existsSync(chainMergeWorktreePath(root, chainId)));

    // Apollo path: prepare -> resolve -> same CAS advance
    const prep = prepareApolloConflictResolution({ projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(prep.ok, true);
    assert.equal(prep.apolloRequest.kind, 'chain-merge-conflict-resolution');
    assert.equal(prep.apolloRequest.allowedRoot, prep.apolloRequest.worktreePath);
    assert.ok(prep.apolloRequest.conflictFiles.includes('base.txt'));
    // "Apollo" resolves in the DEDICATED worktree, never the canonical checkout
    writeFileSync(join(prep.apolloRequest.worktreePath, 'base.txt'), 'line1\nRESOLVED BY APOLLO\nline3\n');
    execFileSync('git', ['add', '--', 'base.txt'], { cwd: prep.apolloRequest.worktreePath });
    const outcome = await resolveApolloMergeOutcome({ db, projectRoot: root, chainId, canonicalRef: 'refs/heads/master', apolloSucceeded: true, memberStatuses: statuses });
    assert.equal(outcome.ok, true, outcome.reason);
    assert.equal(outcome.integrated, true);
    assert.equal(git(['show', 'refs/heads/master:base.txt']), 'line1\nRESOLVED BY APOLLO\nline3');
    assert.ok(!existsSync(chainMergeWorktreePath(root, chainId)), 'scratch tree removed after success');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Apollo failure keeps the branch intact, chain unintegrated, scratch removed, and says nothing was destroyed', { skip }, async () => {
  const { root, git } = gitRepo();
  const db = freshDb();
  try {
    const { chainId } = completedChain(db, root, { conflicting: true });
    writeFileSync(join(root, 'base.txt'), 'line1\nCANONICAL EDIT\nline3\n');
    git(['add', '.']); git(['commit', '-m', 'conflicting']);
    const prep = prepareApolloConflictResolution({ projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(prep.ok, true);
    const branchTip = git(['rev-parse', chainBranchName(chainId)]);
    const outcome = await resolveApolloMergeOutcome({ db, projectRoot: root, chainId, canonicalRef: 'refs/heads/master', apolloSucceeded: false });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.changed, false);
    assert.match(outcome.copy, /nothing was destroyed/);
    assert.equal(git(['rev-parse', chainBranchName(chainId)]), branchTip);
    assert.equal(detectChainIntegration({ projectRoot: root, chainId, canonicalRef: 'refs/heads/master' }).integrated, false);
    assert.ok(!existsSync(chainMergeWorktreePath(root, chainId)), 'scratch tree removed after failure too');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a canonical tip that advances between pre-check and CAS aborts with nothing changed', { skip }, async () => {
  const { root, git } = gitRepo();
  const db = freshDb();
  try {
    const { chainId, statuses } = completedChain(db, root);
    // race: use a runGit wrapper that advances master right before guarded publication
    const { defaultRunGit } = await_import_shim();
    let raced = false;
    const racingRunGit = (cwd, args, opts) => {
      if (!raced && cwd === root && args.includes('merge') && args.includes('--ff-only')) {
        raced = true;
        writeFileSync(join(root, 'racer.txt'), 'racer');
        git(['add', '.']); git(['commit', '-m', 'racer commit']);
      }
      return defaultRunGit(cwd, args, opts);
    };
    const masterBefore = git(['rev-parse', 'master']); // pre-race tip
    const result = await performCleanChainMerge({ db, projectRoot: root, chainId, canonicalRef: 'refs/heads/master', memberStatuses: statuses, runGit: racingRunGit });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'canonical-advanced-during-merge');
    assert.equal(result.changed, false);
    // master is the racer's commit, NOT a merge; chain state untouched; verdicts untouched
    assert.notEqual(git(['rev-parse', 'master']), masterBefore);
    assert.equal(detectChainIntegration({ projectRoot: root, chainId, canonicalRef: 'refs/heads/master' }).integrated, false);
    assert.equal(getChain(db, chainId).state, 'eligible');
    assert.ok(!existsSync(chainMergeWorktreePath(root, chainId)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// helper so the racing test can import defaultRunGit lazily without a top-level await tangle
function await_import_shim() {
  return { defaultRunGit: _defaultRunGit };
}
import { defaultRunGit as _defaultRunGit } from '../src/worktree-run-isolation.js';

test('external merge (plain git, no Orbit) is detected with no Orbit action; pre-check performs no writes', { skip }, () => {
  const { root, git } = gitRepo();
  const db = freshDb();
  try {
    const { chainId } = completedChain(db, root);
    // pre-check: read-only — no scratch worktrees appear, no refs move
    const refsBefore = git(['for-each-ref', '--format=%(refname) %(objectname)']);
    const pre = precheckChainMerge({ projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(pre.ok, true);
    assert.equal(pre.clean, true);
    assert.equal(git(['for-each-ref', '--format=%(refname) %(objectname)']), refsBefore);
    assert.ok(!existsSync(chainMergeWorktreePath(root, chainId)));

    // EXTERNAL merge via plain git in the canonical checkout (user's own action)
    git(['merge', '--no-ff', '-m', 'external merge', chainBranchName(chainId)]);
    const detection = detectChainIntegration({ projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(detection.integrated, true);
    const ui = chainIntegrationUiState(db, { projectRoot: root, chainId, canonicalRef: 'refs/heads/master' });
    assert.equal(ui.state, 'integrated');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the scratch merge worktree namespace is disjoint from pool slots', { skip }, () => {
  const { root } = gitRepo();
  const managedBase = mkdtempSync(join(tmpdir(), 'orbit-chain-worktrees-'));
  try {
    registerManagedWorktreeLocation(root, { projectId: 'chain-6024-fixture', externalRoot: managedBase });
    for (const slot of [1, 2, 3]) {
      assert.ok(!dependencyPoolSlotPath(root, slot).includes(CHAIN_MERGE_WORKTREE_PREFIX));
    }
    assert.ok(chainMergeWorktreePath(root, 'abc').includes(`${CHAIN_MERGE_WORKTREE_PREFIX}abc`));
  } finally {
    rmSync(managedBase, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
