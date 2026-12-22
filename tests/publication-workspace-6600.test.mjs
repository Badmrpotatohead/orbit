import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { DatabaseSync as Database } from 'node:sqlite';

import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { LANE_MODES, PublicationWriterGateStore } from '../src/publication-writer-gate.js';
import {
  PublicationWorkspaceStore,
  admitPublicationWorkspace,
  collectPublicationWorkspaceInventory,
  ensurePublicationWorkspaceSchema,
  inspectPublicationWorkspace,
  simulatePublicationPreparation,
} from '../src/publication-workspace.js';

const WRONG_BASE = 'b'.repeat(40);

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (!allowFailure && result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return { ok: result.status === 0, status: result.status, stdout: result.stdout || '', stderr: result.stderr || '', error: result.error || null };
}

function createRepository(parent, name = 'same-name') {
  const root = join(parent, name);
  const workspace = join(root, '.worktrees', 'integration');
  const linked = join(parent, `${name}-linked`);
  const alias = join(parent, `${name}-alias`);
  git(parent, ['init', root]);
  git(root, ['config', 'user.email', 'phase2@example.invalid']);
  git(root, ['config', 'user.name', 'Phase 2']);
  writeFileSync(join(root, 'shared.txt'), 'base\n');
  git(root, ['add', 'shared.txt']);
  git(root, ['commit', '-m', 'base']);
  git(root, ['branch', '-M', 'master']);
  const base = git(root, ['rev-parse', 'HEAD']).stdout.trim();
  git(root, ['worktree', 'add', '--detach', workspace, base]);
  git(root, ['worktree', 'add', '-b', `${name}-human`, linked, base]);
  symlinkSync(root, alias, 'junction');
  return { root, workspace, linked, alias, base };
}

function fixture(t) {
  const sandbox = mkdtempSync(join(tmpdir(), 'orbit-publication-workspace-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  return { sandbox, ...createRepository(sandbox) };
}

const owner = overrides => ({
  pid: 7001,
  processStartedAt: '7001:owner-start',
  leaseId: 'lease-owner',
  leaseExpiresAt: '2999-01-01T00:00:00.000Z',
  ...(overrides || {}),
});

function inventoryFor(repo, aliases = true) {
  const projects = {
    primary: { path: repo.root, gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
  };
  if (aliases) {
    projects.alias = { path: repo.alias, gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } };
    projects.linked = { path: repo.linked, gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } };
  }
  return collectPublicationWorkspaceInventory({ projects, runGit: git });
}

test('dirty human state is independent and aliases share one common-dir ownership lane', async (t) => {
  const repo = fixture(t);
  writeFileSync(join(repo.root, 'shared.txt'), 'dirty human bytes\n');
  writeFileSync(join(repo.root, 'human-untracked.txt'), 'preserve me\n');
  git(repo.root, ['add', 'shared.txt']);
  const before = {
    bytes: readFileSync(join(repo.root, 'shared.txt'), 'utf8'),
    status: git(repo.root, ['status', '--porcelain=v1', '--untracked-files=all']).stdout,
    refs: git(repo.root, ['show-ref']).stdout,
    worktrees: git(repo.root, ['worktree', 'list', '--porcelain']).stdout,
  };
  const inventory = inventoryFor(repo);
  assert.equal(inventory.configuredProjectCount, 3);
  assert.equal(inventory.accountedProjectCount, 3);
  assert.equal(inventory.repositoryLanes.length, 1);
  assert.equal(new Set(inventory.projects.map(item => item.repositoryIdentity)).size, 1);
  assert.equal(inventory.repositoryLanes[0].workspacePath, repo.workspace);
  const inspection = await inspectPublicationWorkspace({
    inventoryLane: inventory.repositoryLanes[0], workspacePath: repo.workspace,
    expectedBase: repo.base, owner: owner(), runGit: git,
  });
  assert.equal(inspection.eligible, true, JSON.stringify(inspection.blockers));
  const after = {
    bytes: readFileSync(join(repo.root, 'shared.txt'), 'utf8'),
    status: git(repo.root, ['status', '--porcelain=v1', '--untracked-files=all']).stdout,
    refs: git(repo.root, ['show-ref']).stdout,
    worktrees: git(repo.root, ['worktree', 'list', '--porcelain']).stdout,
  };
  assert.deepEqual(after, before);
});

test('lookalike repositories cannot collide and every forbidden workspace class is named', async (t) => {
  const repo = fixture(t);
  mkdirSync(join(repo.sandbox, 'other'));
  const other = createRepository(join(repo.sandbox, 'other'));
  const inventory = collectPublicationWorkspaceInventory({
    projects: {
      same: { path: repo.root, gitPublish: { remote: 'origin', branch: 'master' } },
      same_alias: { path: other.root, gitPublish: { remote: 'origin', branch: 'master' } },
    },
    runGit: git,
  });
  assert.equal(inventory.repositoryLanes.length, 2);
  assert.equal(new Set(inventory.repositoryLanes.map(item => item.repositoryIdentity)).size, 2);
  const lane = inventory.repositoryLanes.find(item => item.repositoryIdentity === inventory.projects[0].repositoryIdentity);
  for (const [candidate, expected] of [
    [repo.root, 'application-source-checkout'],
    [join(repo.root, '.worktrees', 'dependency-pool', 'slot-1'), 'dependency-pool-slot'],
    [join(repo.root, '.worktrees', 'run-q1'), 'agent-run-worktree'],
    [repo.linked, 'human-worktree'],
  ]) {
    const result = await inspectPublicationWorkspace({
      inventoryLane: lane, workspacePath: candidate, expectedBase: repo.base,
      owner: owner(), runGit: git,
    });
    assert.ok(result.blockers.some(item => item.code === expected), `${candidate}: ${JSON.stringify(result.blockers)}`);
  }
});

test('the eligibility proof is exactly what a terminal operator would check: path exists, valid worktree of the right repository, clean, on the expected base', async (t) => {
  const repo = fixture(t);
  const lane = inventoryFor(repo, false).repositoryLanes[0];
  const inspect = overrides => inspectPublicationWorkspace({
    inventoryLane: lane, workspacePath: repo.workspace, expectedBase: repo.base,
    owner: owner(), runGit: git, ...(overrides || {}),
  });

  const eligible = await inspect();
  assert.equal(eligible.eligible, true, JSON.stringify(eligible.blockers));

  writeFileSync(join(repo.workspace, 'untracked.txt'), 'foreign\n');
  let result = await inspect();
  assert.equal(result.eligible, false);
  assert.ok(result.blockers.some(item => item.code === 'untracked-files'));
  assert.equal(readFileSync(join(repo.workspace, 'untracked.txt'), 'utf8'), 'foreign\n');
  rmSync(join(repo.workspace, 'untracked.txt'));

  writeFileSync(join(repo.workspace, 'shared.txt'), 'unstaged\n');
  result = await inspect();
  assert.ok(result.blockers.some(item => item.code === 'tracked-worktree-changes'));
  git(repo.workspace, ['add', 'shared.txt']);
  result = await inspect();
  assert.ok(result.blockers.some(item => item.code === 'staged-changes'));
  git(repo.workspace, ['restore', '--staged', 'shared.txt']);
  git(repo.workspace, ['restore', 'shared.txt']);

  const matrix = [
    [{ expectedBase: WRONG_BASE }, 'wrong-base'],
    [{ foreignLock: { path: 'foreign.lock', owner: 'other' } }, 'foreign-lock'],
    [{ identityResolver: () => ({ ok: false, status: 'permission-denied' }) }, 'permission-denied'],
    [{ identityResolver: () => ({ ok: false, status: 'bare-repository' }) }, 'bare-repository'],
    [{ identityResolver: () => ({ ok: true, repositoryIdentity: 'git-common-dir:wrong', gitCommonDir: repo.sandbox }) }, 'wrong-common-directory'],
    [{ workspacePath: join(repo.sandbox, 'missing') }, 'missing-path'],
    // A path that is a valid, clean, on-base checkout of the RIGHT repository
    // but is the application's own primary checkout (not the admitted
    // publication workspace) is still an excluded workspace class.
    [{ workspacePath: repo.root }, 'application-source-checkout'],
  ];
  for (const [overrides, code] of matrix) {
    result = await inspect(overrides);
    assert.ok(result.blockers.some(item => item.code === code), `${code}: ${JSON.stringify(result.blockers)}`);
  }
});

test('restart admission is idempotent and only exactly dead ownership reclaims once', async (t) => {
  const repo = fixture(t);
  const lane = inventoryFor(repo, false).repositoryLanes[0];
  const db = new Database(':memory:');
  t.after(() => db.close());
  ensurePublicationWorkspaceSchema(db);
  const store = new PublicationWorkspaceStore(db, { ensureSchema: false });
  const input = {
    store, inventoryLane: lane, workspacePath: repo.workspace, expectedBase: repo.base,
    owner: owner(), runGit: git,
  };
  const first = await admitPublicationWorkspace(input);
  const duplicate = await admitPublicationWorkspace(input);
  assert.equal(first.admitted, true);
  assert.equal(duplicate.reused, true);
  assert.equal(store.snapshot().generations.length, 1);
  const writerGateStore = new PublicationWriterGateStore(db);
  writerGateStore.initializeLane({
    repositoryIdentity: lane.repositoryIdentity,
    gitCommonDir: lane.gitCommonDir,
    mode: LANE_MODES.LEGACY,
    createdBy: 'phase2-test',
  });
  writerGateStore.issuePermit({
    repositoryIdentity: lane.repositoryIdentity,
    gitCommonDir: lane.gitCommonDir,
    writerSite: 'phase2-test',
    mutationIdentity: 'unfinished-permit',
  });
  const permitBlocked = await admitPublicationWorkspace({ ...input, writerGateStore });
  assert.equal(permitBlocked.reason, 'unfinished-publication-permit');
  assert.equal(permitBlocked.admitted, false);
  const replacement = owner({
    pid: 7002,
    processStartedAt: '7002:new',
    leaseId: 'lease-new',
    leaseExpiresAt: '4000-01-01T00:00:00.000Z',
  });
  const afterPriorLease = Date.parse('3000-01-01T00:00:00.000Z');
  for (const identity of [PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS, PROCESS_IDENTITY_RESULTS.PID_REUSED, PROCESS_IDENTITY_RESULTS.UNKNOWN]) {
    const blocked = await admitPublicationWorkspace({ ...input, owner: replacement, now: afterPriorLease, verifyOwner: async () => identity });
    assert.equal(blocked.admitted, false);
  }
  const reclaimed = await admitPublicationWorkspace({ ...input, owner: replacement, now: afterPriorLease, verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD });
  const replay = await admitPublicationWorkspace({ ...input, owner: replacement, now: afterPriorLease, verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD });
  assert.equal(reclaimed.reclaimed, true);
  assert.equal(replay.reused, true);
  assert.equal(store.snapshot().generations.length, 2);
  assert.throws(() => db.prepare('DELETE FROM publication_workspace_generations').run(), /append-only/);
});

test('base movement invalidates preparation and observer failure cannot mutate Git', async (t) => {
  const repo = fixture(t);
  const lane = inventoryFor(repo, false).repositoryLanes[0];
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = new PublicationWorkspaceStore(db);
  const observations = [];
  const input = {
    store, inventoryLane: lane, workspacePath: repo.workspace, expectedBase: repo.base,
    owner: owner(), runGit: git,
  };
  const admitted = await admitPublicationWorkspace({ ...input, observe: item => observations.push(item.type) });
  const before = {
    refs: git(repo.root, ['show-ref']).stdout,
    worktrees: git(repo.root, ['worktree', 'list', '--porcelain']).stdout,
  };
  const prepared = await simulatePublicationPreparation({ ...input, generationId: admitted.generationId });
  const moved = await simulatePublicationPreparation({
    ...input, generationId: admitted.generationId, expectedBase: WRONG_BASE,
    observe: () => { throw new Error('shadow unavailable'); },
  });
  assert.equal(prepared.prepared, true);
  assert.equal(moved.prepared, false);
  assert.ok(moved.inspection.blockers.some(item => item.code === 'wrong-base'));
  assert.ok(observations.includes('publication_workspace_admission'));
  assert.deepEqual({
    refs: git(repo.root, ['show-ref']).stdout,
    worktrees: git(repo.root, ['worktree', 'list', '--porcelain']).stdout,
  }, before);
});
