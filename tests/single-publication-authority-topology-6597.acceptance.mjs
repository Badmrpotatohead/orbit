import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { publishCanonicalCommit } from '../src/canonical-ref-publisher.js';
import { publishAndInspectCommit } from '../src/git-publish-state.js';
import { defaultRunGit } from '../src/worktree-run-isolation.js';

const enabled = process.env.ORBIT_PHASE0_PUBLICATION_TOPOLOGY === '1';
const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');
const electronNode = join(projectRoot, 'node_modules', 'electron', 'dist', 'electron.exe');

function git(cwd, args, { allowFailure = false, env = {} } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    if (!allowFailure) throw error;
    return `${error.stdout || ''}\n${error.stderr || ''}`.trim();
  }
}

function initRemoteFixture(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'upstream.git');
  const human = join(root, 'human');
  git(root, ['init', '--bare', '--initial-branch=master', remote]);
  git(root, ['clone', remote, human]);
  git(human, ['config', 'user.email', 'orbit-phase0@example.invalid']);
  git(human, ['config', 'user.name', 'Orbit Phase 0']);
  writeFileSync(join(human, 'shared.txt'), 'base\n');
  git(human, ['add', '--', 'shared.txt']);
  git(human, ['commit', '-m', 'base']);
  git(human, ['push', '-u', 'origin', 'master']);
  return { root, remote, human, base: git(human, ['rev-parse', 'HEAD']) };
}

function createCandidate({ root, human, base, branch, path = 'shared.txt', content = 'candidate\n' }) {
  const worktree = join(root, branch.replaceAll('/', '-'));
  git(human, ['worktree', 'add', '--detach', worktree, base]);
  git(worktree, ['config', 'user.email', 'orbit-phase0@example.invalid']);
  git(worktree, ['config', 'user.name', 'Orbit Phase 0']);
  writeFileSync(join(worktree, path), content);
  git(worktree, ['add', '--', path]);
  git(worktree, ['commit', '-m', `[Orbit] verified ${branch}`]);
  const commit = git(worktree, ['rev-parse', 'HEAD']);
  git(human, ['update-ref', `refs/heads/${branch}`, commit]);
  git(human, ['worktree', 'remove', '--force', worktree]);
  return commit;
}

function createPatchIdenticalRecovery({ root, human, base, candidate }) {
  const worktree = join(root, 'recovery-workspace');
  git(human, ['worktree', 'add', '--detach', worktree, base]);
  git(worktree, ['config', 'user.email', 'orbit-recovery@example.invalid']);
  git(worktree, ['config', 'user.name', 'Orbit Recovery']);
  git(worktree, ['cherry-pick', candidate]);
  git(worktree, ['commit', '--amend', '-m', '[Orbit recovery] patch-identical landing']);
  const recoveryCommit = git(worktree, ['rev-parse', 'HEAD']);
  assert.notEqual(recoveryCommit, candidate, 'recovery specimen must use a distinct commit identity');
  git(worktree, ['push', 'origin', `${recoveryCommit}:refs/heads/master`]);
  git(human, ['fetch', 'origin', 'master']);
  git(human, ['update-ref', 'refs/heads/master', recoveryCommit, base]);
  git(human, ['worktree', 'remove', '--force', worktree]);
  return recoveryCommit;
}

function reobserveQueueRowInProduction({ repo, configDir, base, candidate }) {
  const urls = Object.fromEntries(Object.entries({
    config: join(projectRoot, 'src', 'config.js'),
    queue: join(projectRoot, 'src', 'queue.js'),
    isolation: join(projectRoot, 'src', 'worktree-run-isolation.js'),
    recovery: join(projectRoot, 'src', 'worktree-recovery-spine.js'),
    reconciler: join(projectRoot, 'src', 'run-branch-reconciler.js'),
  }).map(([key, value]) => [key, pathToFileURL(value).href]));
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const config = await import(${JSON.stringify(urls.config)});
    config.saveConfig({ projects: { orbit: {
      path: ${JSON.stringify(repo)},
      completion_log: 'COMPLETION_LOG.md',
      settings: { worktree: { canonicalBranch: 'master' } },
      gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
    } } });
    const queue = await import(${JSON.stringify(urls.queue)});
    const isolation = await import(${JSON.stringify(urls.isolation)});
    const recovery = await import(${JSON.stringify(urls.recovery)});
    const reconciler = await import(${JSON.stringify(urls.reconciler)});
    await queue.initQueue();
    const db = queue.getDb();
    isolation.ensureRunLifecycleSchema(db);
    db.prepare(\`INSERT INTO prompts
      (id, project, content, status, prompt_number, started_at, expected_outcome,
       reported_commit_hash, commit_verified_hash, report_status, integrated_commit_hash, metadata)
      VALUES (10912, 'orbit', 'q10912 fixture', 'running', '6591', CURRENT_TIMESTAMP,
              'commit', ?, ?, 'Shipped', NULL, '{}')\`).run(${JSON.stringify(candidate)}, ${JSON.stringify(candidate)});
    const ownership = JSON.stringify({
      projectRoot: ${JSON.stringify(repo)}, canonicalRef: 'refs/heads/master',
      runBranch: 'run/q10912', baselineCommit: ${JSON.stringify(base)},
    });
    db.prepare(\`INSERT INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
      VALUES (10912, 'orbit', 'finalizing', ?, 2147483000, 'missing-owner',
              datetime('now', '-1 hour'), datetime('now', '-1 hour'))\`).run(ownership);
    const before = db.prepare('SELECT id, status, report_status, integrated_commit_hash FROM prompts WHERE id = 10912').get();
    const sweep = await recovery.settleVerifiedDeadOwnerRows({
      db,
      projectRootsBySlug: { orbit: ${JSON.stringify(repo)} },
      projectsBySlug: { orbit: { path: ${JSON.stringify(repo)}, canonicalBranch: 'master' } },
      verifyOwner: async () => 'dead',
      completeEndedRun: (id, request) => queue.beginCompletionFinalization(id, {
        processEnded: true,
        attributedCommit: request.landing.implementationCommit,
        runTruth: { queueRowId: id, project: 'orbit', integrated: 'yes', provenance: { commit: request.landing.integrationCommit } },
      }),
      onlyQueueRowId: 10912,
      nullOwnerGraceMs: 0,
    });
    const row = db.prepare('SELECT * FROM prompts WHERE id = 10912').get();
    const inspection = reconciler.inspectVerifiedDeadOwnerRunBranch({
      projectSlug: 'orbit', project: { path: ${JSON.stringify(repo)}, canonicalBranch: 'master' },
      db, row, ownerProcessGone: true,
    });
    const after = db.prepare('SELECT id, status, report_status, integrated_commit_hash, verdict, terminal_reason FROM prompts WHERE id = 10912').get();
    console.log(JSON.stringify({ before, sweep, inspection: {
      ok: inspection.ok, reason: inspection.reason, equivalentContent: inspection.equivalentContent,
      branch: inspection.branch, conflictingPaths: inspection.conflictingPaths || [],
    }, after }));
  `;
  const stdout = execFileSync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('q10912 topology: dirty canonical checkout plus owner loss must converge to one upstream-confirmed terminal receipt', { skip: !enabled }, (t) => {
  const fixture = initRemoteFixture(t, 'orbit-phase0-q10912-');
  const candidate = createCandidate({ ...fixture, branch: 'run/q10912', content: 'verified candidate\n' });
  writeFileSync(join(fixture.human, 'shared.txt'), 'concurrent human edit\n');
  const dirtyBefore = readFileSync(join(fixture.human, 'shared.txt'), 'utf8');

  const attempted = publishCanonicalCommit({
    projectRoot: fixture.human,
    canonicalRef: 'refs/heads/master',
    newCommit: candidate,
    expectedOldCommit: fixture.base,
    caller: 'phase0-q10912-production-path',
    runGit: defaultRunGit,
  });
  assert.equal(attempted.ok, false, 'the unmodified production path must expose the shared-checkout refusal');
  assert.match(`${attempted.stderr || ''} ${attempted.stdout || ''}`, /would be overwritten|local changes|canonical compare-and-swap failed/i);
  assert.equal(readFileSync(join(fixture.human, 'shared.txt'), 'utf8'), dirtyBefore, 'operator edit must remain untouched');
  assert.equal(git(fixture.human, ['rev-parse', 'run/q10912']), candidate, 'verified candidate must remain on its run ref');

  const recoveryCommit = createPatchIdenticalRecovery({ ...fixture, candidate });
  const configDir = join(fixture.root, 'orbit-config');
  mkdirSync(configDir, { recursive: true });
  const observed = reobserveQueueRowInProduction({
    repo: fixture.human,
    configDir,
    base: fixture.base,
    candidate,
  });
  assert.equal(observed.inspection.reason, 'recorded-commit-unreachable-equivalent-content');
  assert.equal(observed.inspection.equivalentContent, true);
  assert.equal(observed.after.status, 'running');
  assert.equal(observed.after.integrated_commit_hash, null);
  assert.equal(git(fixture.human, ['rev-parse', 'origin/master']), recoveryCommit);

  const redState = {
    invariant: 'verified ownerless work converges without the mutable checkout to exactly one upstream-confirmed terminal receipt',
    attemptedPublication: attempted.ok ? 'published' : 'dirty-checkout-refused',
    recoveryObservation: observed.inspection.reason,
    rowStatus: observed.after.status,
    integratedCommit: observed.after.integrated_commit_hash,
    terminalReceiptCount: 0,
    upstreamCommit: recoveryCommit,
    verifiedCandidate: candidate,
    mutableCheckoutStillDirty: git(fixture.human, ['status', '--porcelain']).includes('shared.txt'),
  };
  console.error(`PHASE0_EXPECTED_RED ${JSON.stringify(redState)}`);

  assert.deepEqual(
    { rowStatus: redState.rowStatus, terminalReceiptCount: redState.terminalReceiptCount, integratedCommit: redState.integratedCommit },
    { rowStatus: 'completed', terminalReceiptCount: 1, integratedCommit: recoveryCommit },
    'SINGLE_PUBLICATION_AUTHORITY_INVARIANT: ownerless verified work must terminalize once from upstream containment',
  );
});

function divergenceFixture(t, { conflict }) {
  const fixture = initRemoteFixture(t, conflict ? 'orbit-phase0-conflict-' : 'orbit-phase0-race-');
  const peer = join(fixture.root, 'peer');
  git(fixture.root, ['clone', fixture.remote, peer]);
  git(peer, ['config', 'user.email', 'orbit-peer@example.invalid']);
  git(peer, ['config', 'user.name', 'Orbit Peer']);

  const localPath = conflict ? 'shared.txt' : 'candidate.txt';
  writeFileSync(join(fixture.human, localPath), conflict ? 'candidate side\n' : 'candidate\n');
  git(fixture.human, ['add', '--', localPath]);
  git(fixture.human, ['commit', '-m', '[Orbit] verified race candidate']);
  const candidate = git(fixture.human, ['rev-parse', 'HEAD']);
  git(fixture.human, ['branch', conflict ? 'run/q-conflict' : 'run/q-race', candidate]);

  const peerPath = conflict ? 'shared.txt' : 'upstream.txt';
  writeFileSync(join(peer, peerPath), conflict ? 'upstream side\n' : 'upstream advanced\n');
  git(peer, ['add', '--', peerPath]);
  git(peer, ['commit', '-m', 'upstream advances']);
  git(peer, ['push', 'origin', 'master']);
  return { ...fixture, peer, candidate, runBranch: conflict ? 'run/q-conflict' : 'run/q-race' };
}

test('upstream-race control uses the real bounded publisher and re-prepares without split state', { skip: !enabled }, async (t) => {
  const fixture = divergenceFixture(t, { conflict: false });
  const outcome = await publishAndInspectCommit({
    cwd: fixture.human,
    commit: fixture.candidate,
    project: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
    recoveryDelaysMs: [0],
  });
  const remoteTip = git(fixture.human, ['ls-remote', 'origin', 'refs/heads/master']).split(/\s+/)[0];
  assert.equal(outcome.recovery.ok, true, JSON.stringify(outcome, null, 2));
  assert.equal(outcome.recovery.integrationStrategy, 'ref-merge');
  assert.equal(git(fixture.human, ['merge-base', '--is-ancestor', fixture.candidate, remoteTip], { allowFailure: true }), '');
  assert.equal(git(fixture.human, ['rev-parse', fixture.runBranch]), fixture.candidate);
  console.error(`PHASE0_UPSTREAM_RACE ${JSON.stringify({ result: 're-prepared-and-pushed', attempts: outcome.recovery.attempts, integrationStrategy: outcome.recovery.integrationStrategy, remoteTip })}`);
});

test('genuine-conflict control preserves the candidate, names paths, and stops without retrying', { skip: !enabled }, async (t) => {
  const fixture = divergenceFixture(t, { conflict: true });
  const localBefore = git(fixture.human, ['rev-parse', 'master']);
  const remoteBefore = git(fixture.human, ['ls-remote', 'origin', 'refs/heads/master']).split(/\s+/)[0];
  const outcome = await publishAndInspectCommit({
    cwd: fixture.human,
    commit: fixture.candidate,
    project: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
    recoveryDelaysMs: [0, 0, 0],
  });
  assert.equal(outcome.recovery.ok, false);
  assert.equal(outcome.recovery.category, 'integration-conflict');
  assert.deepEqual(outcome.recovery.conflictingPaths, ['shared.txt']);
  assert.equal(outcome.recovery.attempts, 1, 'semantic conflicts must not enter the retry loop');
  assert.equal(outcome.recovery.pushAttempted, false);
  assert.equal(git(fixture.human, ['rev-parse', fixture.runBranch]), fixture.candidate);
  assert.equal(git(fixture.human, ['rev-parse', 'master']), localBefore);
  assert.equal(git(fixture.human, ['ls-remote', 'origin', 'refs/heads/master']).split(/\s+/)[0], remoteBefore);
  console.error(`PHASE0_GENUINE_CONFLICT ${JSON.stringify({ result: 'preserved-and-blocked', attempts: outcome.recovery.attempts, conflictingPaths: outcome.recovery.conflictingPaths, pushAttempted: outcome.recovery.pushAttempted })}`);
});
