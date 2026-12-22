import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  clearRunOwnerProcess,
  defaultRunGit,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import {
  integrateIsolatedRun,
  recoverInterruptedIntegration,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const SCRATCH_ROOT = resolve('.orbit/tmp');
const CANONICAL_BRANCH = 'release/proof-6454';
const CANONICAL_REF = `refs/heads/${CANONICAL_BRANCH}`;
const WORKSPACE_BRANCH = 'orbit/workspace';
mkdirSync(SCRATCH_ROOT, { recursive: true });

function rawGit(cwd, args, { input, env = {} } = {}) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off', ...env },
    timeout: 30_000,
  });
  return { ...result, ok: result.status === 0 };
}

function git(cwd, args, options = {}) {
  const result = rawGit(cwd, args, options);
  assert.equal(result.status, 0, `fixture git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function writePath(root, path, content, mode = null) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  if (mode != null) chmodSync(target, mode);
}

function sha(value) {
  return createHash('sha256').update(value).digest('hex');
}

function refMap(repo) {
  const rows = git(repo, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)']);
  return Object.fromEntries(rows.split('\n').filter(Boolean).map(line => {
    const [name, object, symbolic] = line.split('\0');
    return [name, symbolic || object];
  }));
}

function workspaceFiles(repo) {
  const paths = git(repo, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0').filter(Boolean).sort();
  return Object.fromEntries(paths.map(path => {
    const bytes = readFileSync(join(repo, path));
    return [path, { hash: sha(bytes), mode: statSync(join(repo, path)).mode & 0o7777 }];
  }));
}

function snapshot(fx) {
  const indexPath = resolve(fx.repo, git(fx.repo, ['rev-parse', '--git-path', 'index']));
  const untracked = git(fx.repo, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).sort();
  return {
    symbolicHead: git(fx.repo, ['symbolic-ref', '-q', 'HEAD']),
    workspaceTip: git(fx.repo, ['rev-parse', `refs/heads/${WORKSPACE_BRANCH}`]),
    workspaceUniqueCommit: fx.workspaceCommit,
    canonicalTip: git(fx.repo, ['rev-parse', fx.canonicalRef]),
    indexHash: sha(readFileSync(indexPath)),
    indexEntries: git(fx.repo, ['ls-files', '--stage', '-z']),
    stagedDiff: git(fx.repo, ['diff', '--cached', '--binary', '--no-ext-diff']),
    unstagedDiff: git(fx.repo, ['diff', '--binary', '--no-ext-diff']),
    trackedDiff: git(fx.repo, ['diff', 'HEAD', '--binary', '--no-ext-diff']),
    untracked: Object.fromEntries(untracked.map(path => [path, sha(readFileSync(join(fx.repo, path)))])),
    files: workspaceFiles(fx.repo),
    refs: refMap(fx.repo),
  };
}

function snapshotDelta(before, after) {
  const keys = Object.keys(before).filter(key => key !== 'canonicalTip' && key !== 'refs');
  return keys.filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

function graph(fx) {
  return git(fx.repo, ['log', '--graph', '--decorate=full', '--format=%H %d %s', '--all', '--max-count=30']);
}

function transaction(fx, rowId) {
  return fx.db.prepare('SELECT * FROM run_integration_transactions WHERE queue_row_id = ?').get(rowId) || null;
}

function diagnostic(fx, label, before, points = [], rowId = null) {
  const after = snapshot(fx);
  const tx = rowId == null ? null : transaction(fx, rowId);
  const lock = fx.trace.findLast(event => event.point === 'mutex-acquired');
  return [
    `pause point=${label}`,
    `canonical before=${before.canonicalTip}`,
    `canonical after=${after.canonicalTip}`,
    `persisted candidate=${tx?.integrated_commit_hash || 'none'}`,
    `transaction state=${tx?.state || 'none'}`,
    `mutex owner=${lock?.mutexOwner ?? 'none'}`,
    `workspace snapshot delta=${snapshotDelta(before, after).join(',') || 'none'}`,
    `points=${points.join(' -> ') || 'none'}`,
    `final ref graph:\n${graph(fx)}`,
  ].join('; ');
}

function assertWorkspacePreserved(fx, before, label, rowId = null) {
  const after = snapshot(fx);
  const message = diagnostic(fx, label, before, fx.trace.filter(event => event.kind === 'point').map(event => event.point), rowId);
  assert.equal(after.symbolicHead, `refs/heads/${WORKSPACE_BRANCH}`, message);
  assert.equal(after.symbolicHead, before.symbolicHead, message);
  assert.equal(after.workspaceTip, before.workspaceTip, message);
  assert.equal(after.workspaceUniqueCommit, before.workspaceUniqueCommit, message);
  assert.equal(after.indexHash, before.indexHash, message);
  assert.equal(after.indexEntries, before.indexEntries, message);
  assert.equal(after.stagedDiff, before.stagedDiff, message);
  assert.equal(after.unstagedDiff, before.unstagedDiff, message);
  assert.equal(after.trackedDiff, before.trackedDiff, message);
  assert.deepEqual(after.untracked, before.untracked, message);
  assert.deepEqual(after.files, before.files, message);
  assert.equal(rawGit(fx.repo, ['merge-base', '--is-ancestor', fx.workspaceCommit, fx.canonicalRef]).status, 1, message);
  const changedRefs = new Set([...Object.keys(before.refs), ...Object.keys(after.refs)]);
  const unexpected = [...changedRefs].filter(ref => before.refs[ref] !== after.refs[ref]
    && ref !== fx.canonicalRef && !ref.startsWith('refs/heads/run/') && !ref.startsWith('refs/heads/integration/'));
  assert.deepEqual(unexpected, [], `${message}; unexpected ref changes=${unexpected.join(',') || 'none'}`);
  const destructive = new Set(['checkout', 'reset', 'rebase', 'restore', 'stash', 'clean']);
  for (const event of fx.trace.filter(item => item.kind === 'git')) {
    if (destructive.has(event.args[0])) {
      assert.match(event.cwd, /[\\/]\.worktrees[\\/]/, `${message}; destructive command escaped machine-owned worktree: ${event.cwd} git ${event.args.join(' ')}`);
    }
    if (event.args[0] === 'update-ref' && event.args[1] === fx.canonicalRef) {
      assert.equal(event.args.length, 4, `${message}; canonical update-ref omitted expected-old CAS: git ${event.args.join(' ')}`);
      assert.notEqual(event.args[2], '-d', `${message}; canonical ref deletion is forbidden`);
    }
    assert.equal(event.args.some(arg => arg === '--force-with-lease' || arg.startsWith('--force-with-lease=')), false, `${message}; force-with-lease is forbidden`);
  }
}

function createDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
    launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
    reported_commit_hash TEXT, terminal_reason TEXT, sandbox_session_id INTEGER,
    cwd_override TEXT, coordinator_id INTEGER
  )`);
  return db;
}

function fixture(t, { slug = 'proof-6454' } = {}) {
  assert.notEqual(CANONICAL_BRANCH, WORKSPACE_BRANCH);
  const root = mkdtempSync(join(SCRATCH_ROOT, 'detached-integration-6454-'));
  const repo = join(root, 'workspace');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', CANONICAL_BRANCH]);
  git(repo, ['config', 'user.name', 'Orbit Phase 2 Proof']);
  git(repo, ['config', 'user.email', 'phase2@orbit.invalid']);
  for (const [path, content] of Object.entries({
    '.gitignore': '.worktrees/\n.orbit/\n',
    'overlap.txt': 'base overlap\n',
    'staged.txt': 'base staged\n',
    'unstaged.txt': 'base unstaged\n',
    'executable.sh': '#!/bin/sh\nexit 0\n',
  })) writePath(repo, path, content, path === 'executable.sh' ? 0o755 : null);
  git(repo, ['add', '--', '.']);
  git(repo, ['commit', '-qm', 'canonical base']);
  const base = git(repo, ['rev-parse', CANONICAL_REF]);
  git(repo, ['switch', '-q', '-c', WORKSPACE_BRANCH, base]);
  writePath(repo, 'workspace-only.txt', 'workspace-only commit\n');
  git(repo, ['add', '--', 'workspace-only.txt']);
  git(repo, ['commit', '-qm', 'workspace-only commit']);
  const workspaceCommit = git(repo, ['rev-parse', 'HEAD']);
  writePath(repo, 'staged.txt', 'workspace staged\n');
  git(repo, ['add', '--', 'staged.txt']);
  writePath(repo, 'unstaged.txt', 'workspace unstaged\n');
  writePath(repo, 'overlap.txt', 'workspace dirty overlap\n');
  writePath(repo, 'untracked.txt', 'workspace untracked\n');
  writePath(repo, 'executable-untracked.sh', '#!/bin/sh\nexit 7\n', 0o755);
  chmodSync(join(repo, 'executable.sh'), 0o644);

  const trace = [];
  const db = createDb();
  const fx = { root, repo, db, slug, base, workspaceCommit, canonicalRef: CANONICAL_REF, trace };
  fx.runGit = (cwd, args, options = {}) => {
    const result = defaultRunGit(cwd, args, options);
    trace.push({ kind: 'git', cwd: resolve(cwd), args: [...args], ok: result.ok, status: result.status });
    return result;
  };
  fx.observe = async (point, evidence) => trace.push({ kind: 'point', point, ...evidence });
  t.after(() => {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  return fx;
}

function startRun(fx, rowId, {
  path = 'overlap.txt',
  content = `run ${rowId}\n`,
  subject = `[Orbit] Prompt #6454 — candidate ${rowId}`,
} = {}) {
  fx.db.prepare('INSERT INTO prompts (id, project, status, metadata) VALUES (?, ?, ?, ?)')
    .run(rowId, fx.slug, 'running', '{}');
  const baseline = git(fx.repo, ['rev-parse', fx.canonicalRef]).toLowerCase();
  const hook = makeIsolationClaimHook({
    slug: fx.slug,
    projectRoot: fx.repo,
    canonicalRef: fx.canonicalRef,
    baselineCommit: baseline,
  });
  hook(fx.db, rowId);
  const ownership = getRunLifecycle(fx.db, rowId).ownership;
  provisionRunWorktree({ db: fx.db, projectRoot: fx.repo, ownership });
  transitionRunLifecycle(fx.db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writePath(ownership.worktreePath, path, content);
  git(ownership.worktreePath, ['add', '--', path]);
  git(ownership.worktreePath, ['commit', '-qm', subject]);
  const runCommit = git(fx.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  fx.db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(runCommit, rowId);
  clearRunOwnerProcess(fx.db, rowId);
  return { ownership, baseline, runCommit };
}

let plumbingSequence = 0;
function commitFrom(fx, parent, changes, subject) {
  plumbingSequence += 1;
  const index = join(fx.root, `plumbing-index-${plumbingSequence}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    git(fx.repo, ['read-tree', parent], { env });
    for (const [path, content] of Object.entries(changes)) {
      const blob = git(fx.repo, ['hash-object', '-w', '--stdin'], { input: content });
      git(fx.repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env });
    }
    const tree = git(fx.repo, ['write-tree'], { env });
    return git(fx.repo, ['commit-tree', tree, '-p', parent, '-m', subject]).toLowerCase();
  } finally {
    rmSync(index, { force: true });
  }
}

function passingVerification(fx) {
  return {
    worktreeConfig: { verify: { command: 'git', args: ['diff', '--quiet', 'HEAD'], timeoutMs: 30_000 } },
    spawnVerify(command, args, options) {
      const result = spawnSync(command, args, options);
      fx.trace.push({ kind: 'verify', command, args: [...args], cwd: resolve(options.cwd), status: result.status });
      return result;
    },
  };
}

function productionOptions(fx, rowId, extra = {}) {
  return {
    db: fx.db,
    projectRoot: fx.repo,
    queueRowId: rowId,
    promptNumber: 6454,
    requirePromptTag: true,
    cleanupBranch: true,
    runGit: fx.runGit,
    onIntegrationPoint: fx.observe,
    ...passingVerification(fx),
    ...extra,
  };
}

function pointNames(fx, rowId = null) {
  return fx.trace.filter(event => event.kind === 'point' && (rowId == null || event.queueRowId === rowId)).map(event => event.point);
}

function assertOrdered(points, expected, message) {
  let prior = -1;
  for (const point of expected) {
    const index = points.indexOf(point);
    assert.ok(index > prior, `${message}; expected ${point} after ${expected[Math.max(0, expected.indexOf(point) - 1)]}; actual=${points.join(' -> ')}`);
    prior = index;
  }
}

function updateRefEvents(fx) {
  return fx.trace.filter(event => event.kind === 'git' && event.args[0] === 'update-ref' && event.args[1] === fx.canonicalRef);
}

test('#6454 detached publication preserves every production integration gate', async t => {
  await t.test('validated fast-forward publication persists and publishes the exact candidate', async t => {
    const fx = fixture(t);
    const run = startRun(fx, 645401);
    const before = snapshot(fx);
    const persisted = [];
    const observe = async (point, evidence) => {
      await fx.observe(point, evidence);
      if (point === 'candidate-persisted') persisted.push(transaction(fx, 645401));
    };
    const outcome = await integrateIsolatedRun(productionOptions(fx, 645401, { onIntegrationPoint: observe }));
    const message = diagnostic(fx, 'validated-fast-forward', before, pointNames(fx), 645401);
    assert.equal(outcome.state, 'integrated', message);
    assert.equal(outcome.integrationMethod, 'fast_forward', message);
    assert.equal(outcome.result.integrationCommit, run.runCommit, message);
    assert.equal(persisted[0].integrated_commit_hash, run.runCommit, message);
    assert.equal(persisted[0].state, 'applying', message);
    const cas = updateRefEvents(fx);
    assert.equal(cas.length, 1, message);
    assert.deepEqual(cas[0].args, ['update-ref', fx.canonicalRef, run.runCommit, before.canonicalTip], message);
    const tx = transaction(fx, 645401);
    const row = fx.db.prepare('SELECT integrated_commit_hash FROM prompts WHERE id = 645401').get();
    assert.equal(tx.integrated_commit_hash, run.runCommit, message);
    assert.equal(row.integrated_commit_hash, run.runCommit, message);
    assert.equal(JSON.parse(tx.verification_evidence).ok, true, message);
    assert.equal(JSON.parse(tx.publication_evidence).publicationMode, 'detached-ref-cas', message);
    assertOrdered(pointNames(fx), [
      'mutex-acquired', 'canonical-tip-read-under-mutex', 'candidate-built',
      'candidate-persisted', 'candidate-verified', 'canonical-tip-rechecked',
      'canonical-published', 'transaction-publication-recorded', 'row-evidence-written',
      'cleanup-started',
    ], message);
    assertWorkspacePreserved(fx, before, 'validated-fast-forward', 645401);
  });

  await t.test('validated divergent merge path contains canonical and attributed work', async t => {
    const fx = fixture(t);
    const run = startRun(fx, 645402);
    const prior = git(fx.repo, ['rev-parse', fx.canonicalRef]).toLowerCase();
    const advance = commitFrom(fx, prior, { 'canonical-only.txt': 'canonical advance\n' }, 'canonical advance');
    git(fx.repo, ['update-ref', fx.canonicalRef, advance, prior]);
    const before = snapshot(fx);
    const outcome = await integrateIsolatedRun(productionOptions(fx, 645402));
    const message = diagnostic(fx, 'validated-divergent-merge', before, pointNames(fx), 645402);
    assert.equal(outcome.state, 'integrated', message);
    assert.equal(outcome.integrationMethod, 'cherry_pick', message);
    assert.equal(rawGit(fx.repo, ['merge-base', '--is-ancestor', advance, outcome.result.integrationCommit]).status, 0, message);
    assert.equal(git(fx.repo, ['show', `${outcome.result.integrationCommit}:canonical-only.txt`]), 'canonical advance', message);
    assert.equal(git(fx.repo, ['show', `${outcome.result.integrationCommit}:overlap.txt`]), 'run 645402', message);
    assert.equal(outcome.verification.ok, true, message);
    assert.equal(JSON.parse(transaction(fx, 645402).verification_evidence).integrationMethod, 'cherry_pick', message);
    assert.equal(rawGit(fx.repo, ['merge-base', '--is-ancestor', run.runCommit, outcome.result.integrationCommit]).status, 1, `${message}; cherry-pick identity must remain attributed separately`);
    assertWorkspacePreserved(fx, before, 'validated-divergent-merge', 645402);
  });

  await t.test('configured verification failure retains exact recovery evidence and forbids publication', async t => {
    const fx = fixture(t);
    const run = startRun(fx, 645403);
    const before = snapshot(fx);
    const failing = {
      worktreeConfig: { verify: { command: 'git', args: ['rev-parse', '--verify', 'refs/heads/does-not-exist-6454'] } },
      spawnVerify(command, args, options) {
        const result = spawnSync(command, args, options);
        fx.trace.push({ kind: 'verify', command, args: [...args], cwd: resolve(options.cwd), status: result.status });
        return result;
      },
    };
    const outcome = await integrateIsolatedRun(productionOptions(fx, 645403, failing));
    const message = diagnostic(fx, 'configured-verification-failed', before, pointNames(fx), 645403);
    assert.equal(outcome.state, 'verification-failed', message);
    assert.equal(git(fx.repo, ['rev-parse', fx.canonicalRef]).toLowerCase(), before.canonicalTip, message);
    assert.equal(updateRefEvents(fx).length, 0, message);
    assert.equal(fx.trace.some(event => event.kind === 'git' && event.args[0] === 'push'), false, message);
    const tx = transaction(fx, 645403);
    assert.equal(tx.integrated_commit_hash, run.runCommit, message);
    assert.match(tx.stderr, /configured verification failed/, message);
    assert.equal(JSON.parse(tx.verification_evidence).ok, false, message);
    assert.equal(rawGit(fx.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${run.ownership.runBranch}`]).status, 0, message);
    assert.equal(pointNames(fx).includes('canonical-published'), false, message);
    assertWorkspacePreserved(fx, before, 'configured-verification-failed', 645403);
  });

  await t.test('prompt attribution and candidate integrity reject before canonical publication', async t => {
    const missingTag = fixture(t, { slug: 'missing-tag-6454' });
    startRun(missingTag, 645404, { subject: 'candidate without required attribution' });
    const beforeTag = snapshot(missingTag);
    const tagOutcome = await integrateIsolatedRun(productionOptions(missingTag, 645404));
    const tagMessage = diagnostic(missingTag, 'prompt-tag-rejection', beforeTag, pointNames(missingTag), 645404);
    assert.equal(tagOutcome.state, 'verification-failed', tagMessage);
    assert.match(tagOutcome.verification.problems.join('; '), /prompt tag #6454 missing/, tagMessage);
    assert.equal(updateRefEvents(missingTag).length, 0, tagMessage);
    assertWorkspacePreserved(missingTag, beforeTag, 'prompt-tag-rejection', 645404);

    const integrity = fixture(t, { slug: 'integrity-6454' });
    const run = startRun(integrity, 645405);
    const oldTip = git(integrity.repo, ['rev-parse', integrity.canonicalRef]).toLowerCase();
    const advance = commitFrom(integrity, oldTip, { 'canonical-only.txt': 'advance\n' }, 'advance for integrity rejection');
    git(integrity.repo, ['update-ref', integrity.canonicalRef, advance, oldTip]);
    const beforeIntegrity = snapshot(integrity);
    const observe = async (point, evidence) => {
      await integrity.observe(point, evidence);
      if (point === 'candidate-applied-before-identity') {
        git(evidence.integrationWorktree, ['reset', '--hard', evidence.canonicalTip]);
      }
    };
    const integrityOutcome = await integrateIsolatedRun(productionOptions(integrity, 645405, { onIntegrationPoint: observe }));
    const integrityMessage = diagnostic(integrity, 'candidate-integrity-rejection', beforeIntegrity, pointNames(integrity), 645405);
    assert.equal(integrityOutcome.state, 'verification-failed', integrityMessage);
    assert.match(integrityOutcome.verification.problems.join('; '), /does not preserve the attributed run patch/, integrityMessage);
    assert.equal(git(integrity.repo, ['rev-parse', integrity.canonicalRef]).toLowerCase(), advance, integrityMessage);
    assert.equal(updateRefEvents(integrity).length, 0, integrityMessage);
    assert.equal(rawGit(integrity.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${run.ownership.runBranch}`]).status, 0, integrityMessage);
    assertWorkspacePreserved(integrity, beforeIntegrity, 'candidate-integrity-rejection', 645405);
  });

  await t.test('expected-tip contention rebuilds and re-verifies without overwriting the winner', async t => {
    const fx = fixture(t);
    const run = startRun(fx, 645406);
    const before = snapshot(fx);
    const verified = [];
    let competitor = null;
    const observe = async (point, evidence) => {
      await fx.observe(point, evidence);
      if (point !== 'candidate-verified') return;
      verified.push({ candidate: evidence.integratedCommit, base: evidence.canonicalTip, attempt: evidence.casAttempt });
      if (evidence.casAttempt === 1) {
        competitor = commitFrom(fx, evidence.canonicalTip, { 'winner.txt': 'competing winner\n' }, 'competing canonical winner');
        git(fx.repo, ['update-ref', fx.canonicalRef, competitor, evidence.canonicalTip]);
      }
    };
    const outcome = await integrateIsolatedRun(productionOptions(fx, 645406, { onIntegrationPoint: observe, maxCasRetries: 3 }));
    const message = diagnostic(fx, 'expected-tip-contention', before, pointNames(fx), 645406);
    assert.equal(outcome.state, 'integrated', message);
    assert.equal(verified.length, 2, message);
    assert.equal(verified[0].candidate, run.runCommit, message);
    assert.equal(verified[0].base, before.canonicalTip, message);
    assert.equal(verified[1].base, competitor, message);
    assert.notEqual(verified[1].candidate, verified[0].candidate, message);
    assert.equal(outcome.result.integrationCommit, verified[1].candidate, message);
    assert.equal(rawGit(fx.repo, ['merge-base', '--is-ancestor', competitor, outcome.result.integrationCommit]).status, 0, message);
    assert.equal(rawGit(fx.repo, ['merge-base', '--is-ancestor', run.runCommit, outcome.result.integrationCommit]).status, 1, message);
    assert.equal(git(fx.repo, ['show', `${outcome.result.integrationCommit}:overlap.txt`]), 'run 645406', message);
    assert.equal(JSON.parse(transaction(fx, 645406).verification_evidence).casAttempt, 2, message);
    const publication = updateRefEvents(fx);
    assert.equal(publication.length, 1, message);
    assert.deepEqual(publication[0].args, ['update-ref', fx.canonicalRef, verified[1].candidate, competitor], message);
    assertWorkspacePreserved(fx, before, 'expected-tip-contention', 645406);
  });

  await t.test('project mutex serializes same-project writers but not different projects', async t => {
    const fx = fixture(t, { slug: 'serialized-6454' });
    startRun(fx, 645407, { path: 'first.txt' });
    startRun(fx, 645408, { path: 'second.txt' });
    const before = snapshot(fx);
    let releaseFirst;
    let firstOwns;
    const firstOwned = new Promise(resolveOwned => { firstOwns = resolveOwned; });
    const holdFirst = new Promise(resolveRelease => { releaseFirst = resolveRelease; });
    const firstObserver = async (point, evidence) => {
      await fx.observe(point, evidence);
      if (point === 'mutex-acquired') {
        firstOwns();
        await holdFirst;
      }
    };
    const firstPromise = integrateIsolatedRun(productionOptions(fx, 645407, { onIntegrationPoint: firstObserver }));
    await firstOwned;
    const secondPromise = integrateIsolatedRun(productionOptions(fx, 645408));
    await new Promise(resolveWait => setTimeout(resolveWait, 40));
    const heldMessage = diagnostic(fx, 'same-project-first-held', before, pointNames(fx), 645407);
    assert.deepEqual(pointNames(fx, 645408), [], heldMessage);
    releaseFirst();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    const message = diagnostic(fx, 'same-project-serialized', before, pointNames(fx), 645408);
    assert.equal(first.state, 'integrated', message);
    assert.equal(second.state, 'integrated', message);
    assert.equal(rawGit(fx.repo, ['merge-base', '--is-ancestor', first.result.integrationCommit, second.result.integrationCommit]).status, 0, message);
    assert.equal(git(fx.repo, ['rev-parse', fx.canonicalRef]).toLowerCase(), second.result.integrationCommit, message);
    const firstCleanup = fx.trace.findIndex(event => event.kind === 'point' && event.queueRowId === 645407 && event.point === 'row-evidence-written');
    const secondBuild = fx.trace.findIndex(event => event.kind === 'point' && event.queueRowId === 645408 && event.point === 'candidate-built');
    assert.ok(secondBuild > firstCleanup, message);
    assertWorkspacePreserved(fx, before, 'same-project-serialized', 645408);

    const projectA = fixture(t, { slug: 'project-a-6454' });
    const projectB = fixture(t, { slug: 'project-b-6454' });
    startRun(projectA, 645409, { path: 'a.txt' });
    startRun(projectB, 645410, { path: 'b.txt' });
    let releaseA;
    let aOwns;
    const aOwned = new Promise(resolveOwned => { aOwns = resolveOwned; });
    const holdA = new Promise(resolveRelease => { releaseA = resolveRelease; });
    const aPromise = integrateIsolatedRun(productionOptions(projectA, 645409, {
      onIntegrationPoint: async (point, evidence) => {
        await projectA.observe(point, evidence);
        if (point === 'mutex-acquired') {
          aOwns();
          await holdA;
        }
      },
    }));
    await aOwned;
    // The independence proof is that project B acquires its OWN mutex while A
    // still holds A's — not that B finishes inside a wall-clock budget. The
    // original 2s race on B's full integration measured host speed as much as
    // lock scope (every other integration in this file takes 10-25s here), so it
    // reported "serialized" for any slow run and could not tell the two apart.
    // Waiting on B's mutex-acquired point is both stricter and honest: A never
    // releases until releaseA() below, so B reaching its own lock at all is only
    // possible if the mutex is per project.
    let bOwns;
    const bOwned = new Promise(resolveOwned => { bOwns = resolveOwned; });
    const bPromise = integrateIsolatedRun(productionOptions(projectB, 645410, {
      onIntegrationPoint: async (point, evidence) => {
        await projectB.observe(point, evidence);
        if (point === 'mutex-acquired') bOwns();
      },
    }));
    await Promise.race([
      bOwned,
      bPromise.then(() => {}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('different project was serialized by project A lock')), 60_000)),
    ]);
    const bOutcome = await bPromise;
    assert.equal(bOutcome.state, 'integrated', diagnostic(projectB, 'different-project-independent', snapshot(projectB), pointNames(projectB), 645410));
    assert.equal(pointNames(projectA, 645409).includes('candidate-built'), false, diagnostic(projectA, 'project-a-still-paused', snapshot(projectA), pointNames(projectA), 645409));
    releaseA();
    assert.equal((await aPromise).state, 'integrated');
  });

  await t.test('crash recovery settles only the exact persisted candidate against Git truth', async t => {
    const beforePublish = fixture(t, { slug: 'recover-before-6454' });
    const runBefore = startRun(beforePublish, 645411);
    const beforeSnapshot = snapshot(beforePublish);
    await assert.rejects(
      integrateIsolatedRun(productionOptions(beforePublish, 645411, {
        onIntegrationPoint: async (point, evidence) => {
          await beforePublish.observe(point, evidence);
          if (point === 'candidate-persisted') throw new Error('crash@candidate-persisted');
        },
      })),
      /crash@candidate-persisted/,
    );
    const persisted = transaction(beforePublish, 645411);
    const beforeMessage = diagnostic(beforePublish, 'candidate-persisted', beforeSnapshot, pointNames(beforePublish), 645411);
    assert.equal(persisted.state, 'applying', beforeMessage);
    assert.equal(persisted.integrated_commit_hash, runBefore.runCommit, beforeMessage);
    assert.equal(git(beforePublish.repo, ['rev-parse', beforePublish.canonicalRef]).toLowerCase(), beforeSnapshot.canonicalTip, beforeMessage);
    const notAdvanced = await recoverInterruptedIntegration({
      db: beforePublish.db, projectRoot: beforePublish.repo, queueRowId: 645411, runGit: beforePublish.runGit,
    });
    assert.equal(notAdvanced.state, 'not-advanced', beforeMessage);
    assert.equal(transaction(beforePublish, 645411).integrated_commit_hash, runBefore.runCommit, beforeMessage);
    assert.equal((await recoverInterruptedIntegration({ db: beforePublish.db, projectRoot: beforePublish.repo, queueRowId: 645411, runGit: beforePublish.runGit })).state, 'not-advanced', beforeMessage);
    assertWorkspacePreserved(beforePublish, beforeSnapshot, 'candidate-persisted-recovery', 645411);

    const afterPublish = fixture(t, { slug: 'recover-after-6454' });
    const runAfter = startRun(afterPublish, 645412);
    const afterSnapshot = snapshot(afterPublish);
    await assert.rejects(
      integrateIsolatedRun(productionOptions(afterPublish, 645412, {
        onIntegrationPoint: async (point, evidence) => {
          await afterPublish.observe(point, evidence);
          if (point === 'canonical-published') throw new Error('crash@canonical-published');
        },
      })),
      /crash@canonical-published/,
    );
    const publishedTx = transaction(afterPublish, 645412);
    const afterMessage = diagnostic(afterPublish, 'canonical-published', afterSnapshot, pointNames(afterPublish), 645412);
    assert.equal(publishedTx.state, 'applying', afterMessage);
    assert.equal(publishedTx.integrated_commit_hash, runAfter.runCommit, afterMessage);
    assert.equal(git(afterPublish.repo, ['rev-parse', afterPublish.canonicalRef]).toLowerCase(), publishedTx.integrated_commit_hash, afterMessage);
    const healed = await recoverInterruptedIntegration({
      db: afterPublish.db, projectRoot: afterPublish.repo, queueRowId: 645412, runGit: afterPublish.runGit,
    });
    assert.equal(healed.state, 'healed', afterMessage);
    assert.equal(afterPublish.db.prepare('SELECT integrated_commit_hash FROM prompts WHERE id = 645412').get().integrated_commit_hash, runAfter.runCommit, afterMessage);
    assert.equal(JSON.parse(transaction(afterPublish, 645412).publication_evidence).recoveredFromGitTruth, true, afterMessage);
    assert.equal((await recoverInterruptedIntegration({ db: afterPublish.db, projectRoot: afterPublish.repo, queueRowId: 645412, runGit: afterPublish.runGit })).state, 'healed', afterMessage);
    assertWorkspacePreserved(afterPublish, afterSnapshot, 'canonical-published-recovery', 645412);

    const falseTruth = fixture(t, { slug: 'false-truth-6454' });
    const falseRun = startRun(falseTruth, 645413, { subject: 'workspace-only commit' });
    const falseSnapshot = snapshot(falseTruth);
    await assert.rejects(
      integrateIsolatedRun(productionOptions(falseTruth, 645413, {
        onIntegrationPoint: async (point, evidence) => {
          await falseTruth.observe(point, evidence);
          if (point === 'candidate-persisted') throw new Error('crash@false-truth-boundary');
        },
      })),
      /crash@false-truth-boundary/,
    );
    falseTruth.db.prepare('UPDATE prompts SET reported_commit_hash = ?, commit_verified_at = NULL WHERE id = 645413')
      .run(falseTruth.workspaceCommit);
    assert.equal(
      git(falseTruth.repo, ['show', '-s', '--format=%s', 'HEAD']),
      git(falseTruth.repo, ['show', '-s', '--format=%s', falseRun.runCommit]),
    );
    const rejected = await recoverInterruptedIntegration({
      db: falseTruth.db, projectRoot: falseTruth.repo, queueRowId: 645413, runGit: falseTruth.runGit,
    });
    const falseMessage = diagnostic(falseTruth, 'false-recovery-authority', falseSnapshot, pointNames(falseTruth), 645413);
    assert.equal(rejected.state, 'not-advanced', falseMessage);
    assert.equal(falseTruth.db.prepare('SELECT integrated_commit_hash FROM prompts WHERE id = 645413').get().integrated_commit_hash, null, falseMessage);
    assert.equal(transaction(falseTruth, 645413).integrated_commit_hash, falseRun.runCommit, falseMessage);
  });
});
