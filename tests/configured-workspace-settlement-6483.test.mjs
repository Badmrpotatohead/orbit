import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { finalizeRun } from '../src/queue-finalization.js';
import { runIndexJanitor } from '../src/index-janitor.js';
import { runPostPublishAssertions } from '../src/post-publish-assertions.js';
import {
  clearRunOwnerProcess,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import {
  cleanupIntegratedRunBranch,
  integrateIsolatedRun,
  recordIntegrationPush,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const scratchRoot = resolve('.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Orbit Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@orbit.local',
  GIT_COMMITTER_NAME: 'Orbit Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@orbit.local',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  MEMTRACE_PRECOMMIT: 'off',
};

function git(cwd, args, { allowFailure = false, trim = true } = {}) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  }
  return trim ? String(result.stdout || '').trim() : String(result.stdout || '');
}

function indexEvidence(root, label) {
  const indexPath = resolve(root, git(root, ['rev-parse', '--git-path', 'index']));
  const bytes = readFileSync(indexPath);
  return {
    label,
    capturedAt: new Date().toISOString(),
    indexPath,
    indexSha256: createHash('sha256').update(bytes).digest('hex'),
    indexBytes: bytes.toString('base64'),
    entries: git(root, ['ls-files', '--stage', '-z'], { trim: false }),
    stagedDiff: git(root, ['diff', '--cached', '--binary', '--full-index'], { trim: false }),
    unstagedDiff: git(root, ['diff', '--binary', '--full-index'], { trim: false }),
    status: git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { trim: false }),
  };
}

function fixture(t) {
  const scenario = mkdtempSync(join(scratchRoot, 'configured-settlement-6483-'));
  const repo = join(scenario, 'workspace');
  const remote = join(scenario, 'remote.git');
  mkdirSync(repo, { recursive: true });
  t.after(() => rmSync(scenario, { recursive: true, force: true }));

  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Orbit Fixture']);
  git(repo, ['config', 'user.email', 'fixture@orbit.local']);
  git(repo, ['config', 'core.filemode', 'true']);
  for (const [path, contents] of [
    ['base.txt', 'base\n'],
    ['staged-only.txt', 'base staged\n'],
    ['unstaged-only.txt', 'base unstaged\n'],
    ['overlap.txt', 'base overlap\n'],
    ['mode.sh', '#!/bin/sh\necho base\n'],
    ['.codex/orbit-mcp-managed.json', '{"fingerprint":"base"}\n'],
  ]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), contents);
  }
  git(repo, ['add', '-A', '--']);
  git(repo, ['commit', '-q', '-m', 'baseline']);
  git(repo, ['branch', 'orbit/workspace']);
  git(repo, ['switch', '-q', 'orbit/workspace']);
  git(scenario, ['init', '--bare', '-q', '--initial-branch=main', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', '--no-verify', 'origin', 'refs/heads/main:refs/heads/main']);

  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_number TEXT, content TEXT,
    status TEXT NOT NULL, metadata TEXT, launch_state TEXT,
    commit_verified_hash TEXT, commit_verified_at TEXT, reported_commit_hash TEXT,
    terminal_reason TEXT, sandbox_session_id INTEGER, cwd_override TEXT,
    coordinator_id INTEGER, run_commit_hash TEXT, integrated_commit_hash TEXT,
    integration_method TEXT, integration_base_hash TEXT, integrated_at TEXT,
    integration_push_state TEXT, push_confirmed_at TEXT, push_result TEXT,
    push_error TEXT
  )`);
  t.after(() => { try { db.close(); } catch {} });

  const projectConfig = {
    path: repo,
    gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'main' },
    settings: {
      worktree: {
        isolation: 'required', dependencyMode: 'none',
        canonicalBranch: 'main', workspaceBranch: 'orbit/workspace',
      },
    },
  };
  return { scenario, repo, remote, db, projectConfig, worktreeConfig: projectConfig.settings.worktree };
}

function createQ720Dirt(root) {
  writeFileSync(join(root, 'staged-only.txt'), 'operator staged\n');
  git(root, ['add', '--', 'staged-only.txt']);
  writeFileSync(join(root, 'unstaged-only.txt'), 'operator unstaged\n');
  writeFileSync(join(root, 'overlap.txt'), 'operator staged half\n');
  git(root, ['add', '--', 'overlap.txt']);
  writeFileSync(join(root, 'overlap.txt'), 'operator staged half\noperator unstaged half\n');
  writeFileSync(join(root, 'untracked.txt'), 'operator untracked\n');
  chmodSync(join(root, 'mode.sh'), 0o755);
  writeFileSync(join(root, '.codex/orbit-mcp-managed.json'), '{"fingerprint":"operator"}\n');
}

test('#6483 production-equivalent isolated publication and settlement preserve the configured index', async t => {
  const f = fixture(t);
  createQ720Dirt(f.repo);
  const boundaries = [];
  const baseline = indexEvidence(f.repo, 'before-launch-maintenance');
  boundaries.push(baseline);
  const preserve = label => {
    const observed = indexEvidence(f.repo, label);
    boundaries.push(observed);
    assert.equal(observed.indexSha256, baseline.indexSha256, `${label}: raw index SHA changed`);
    assert.equal(observed.indexBytes, baseline.indexBytes, `${label}: raw index bytes changed`);
    assert.equal(observed.entries, baseline.entries, `${label}: semantic index entries changed`);
    assert.equal(observed.stagedDiff, baseline.stagedDiff, `${label}: staged diff changed`);
    return observed;
  };

  const janitor = await runIndexJanitor({
    projectRoot: f.repo,
    slug: 'canary',
    now: () => '2026-08-17T01:52:20.379Z',
  });
  assert.equal(janitor.ran, true, JSON.stringify(janitor));
  assert.ok(janitor.refName?.startsWith('refs/salvage/index-janitor-'));
  preserve('after-index-janitor');

  const rowId = 6483;
  const baselineCommit = git(f.repo, ['rev-parse', 'refs/heads/main']);
  f.db.prepare(`INSERT INTO prompts
    (id, project, prompt_number, content, status, metadata)
    VALUES (?, 'canary', '6483', ?, 'running', '{}')`)
    .run(rowId, '[Canary] Prompt #6483 — isolated publication');
  const claim = makeIsolationClaimHook({
    slug: 'canary', projectRoot: f.repo,
    canonicalRef: 'refs/heads/main', baselineCommit,
  });
  claim(f.db, rowId);
  const ownership = getRunLifecycle(f.db, rowId).ownership;
  provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership, worktreeConfig: f.worktreeConfig });
  transitionRunLifecycle(f.db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  preserve('after-queue-claim-and-isolated-provisioning');

  writeFileSync(join(ownership.worktreePath, 'published.txt'), 'isolated run output\n');
  git(ownership.worktreePath, ['add', '--', 'published.txt']);
  git(ownership.worktreePath, ['commit', '-q', '-m', '[Canary] Prompt #6483 — isolated publication']);
  const runCommit = git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]);
  f.db.prepare(`UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP,
    reported_commit_hash = ? WHERE id = ?`).run(runCommit, runCommit, rowId);
  clearRunOwnerProcess(f.db, rowId);
  preserve('after-agent-exit');

  const integration = await integrateIsolatedRun({
    db: f.db,
    projectRoot: f.repo,
    queueRowId: rowId,
    promptNumber: 6483,
    description: 'isolated publication',
    attributedCommit: runCommit,
    worktreeConfig: f.worktreeConfig,
    cleanupBranch: false,
  });
  assert.equal(integration.state, 'integrated', JSON.stringify(integration));
  assert.equal(integration.canonicalWorktreeSync?.preservationReason, 'dirty-behind');
  preserve('after-integration-and-canonical-publication');

  const integratedCommit = integration.result.integrationCommit;
  const assertions = await runPostPublishAssertions({
    projectRoot: f.repo,
    canonicalRef: 'refs/heads/main',
    runBranch: ownership.runBranch,
    runCommits: [runCommit],
    attributionSource: 'recorded',
    integratedCommit,
    integrationMethod: integration.result.integrationMethod,
    runWrittenPaths: ['published.txt'],
    baselineCommit,
  });
  assert.equal(assertions.passed, true, JSON.stringify(assertions.firstFailure));
  preserve('after-post-publish-assertions');

  git(f.repo, ['push', '--no-verify', 'origin', `${integratedCommit}:refs/heads/main`]);
  assert.equal(git(f.repo, ['ls-remote', '--heads', 'origin', 'refs/heads/main']).split(/\s+/)[0], integratedCommit);
  const push = recordIntegrationPush({
    db: f.db, projectRoot: f.repo, queueRowId: rowId,
    pushed: true, pushRequired: true,
  });
  assert.equal(push.ok, true, JSON.stringify(push));
  preserve('after-auto-push-confirmation');

  const resultPath = join(f.scenario, 'q6483.result.json');
  writeFileSync(resultPath, JSON.stringify({
    schemaVersion: 1,
    queueRowId: rowId,
    promptNumber: '6483',
    project: 'canary',
    exitCode: 0,
    signal: null,
    headBefore: baselineCommit,
    headAfter: runCommit,
    commits: [{
      hash: runCommit,
      committedAt: '2026-08-17T01:53:00.000Z',
      message: '[Canary] Prompt #6483 — isolated publication',
      files: ['published.txt'],
    }],
    agentSummary: 'Published the isolated canary change.',
    expectsCommit: true,
    needsInput: null,
  }));
  const finalized = await finalizeRun(rowId, resultPath, {
    slug: 'canary',
    projectRoot: f.repo,
    projectConfig: f.projectConfig,
    row: {
      id: rowId,
      promptNumber: '6483',
      prompt_number: '6483',
      content: '[Canary] Prompt #6483 — isolated publication',
      startedAt: '2026-08-17T01:52:00.000Z',
      runner: 'codex',
      model: 'fixture',
    },
    isClaimedByOther: () => false,
    isTagOwnerKnown: () => false,
    isCommitReachable: () => true,
    recordCompletionEvidence: () => true,
    sendPush: async () => {},
    resolveHeldCommits: async () => {},
  });
  assert.equal(finalized.status, 'completed', JSON.stringify(finalized));
  preserve('after-completion-projection-and-settlement');

  const cleanup = await cleanupIntegratedRunBranch({
    db: f.db,
    projectRoot: f.repo,
    queueRowId: rowId,
    worktreeConfig: f.worktreeConfig,
    ownerIsLive: async () => false,
  });
  assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
  assert.equal(cleanup.branchDeleted, true, JSON.stringify(cleanup));
  preserve('after-cleanup-and-final-settlement');

  assert.equal(git(f.repo, ['rev-parse', 'refs/heads/main']), integratedCommit);
  assert.equal(git(f.repo, ['symbolic-ref', '-q', 'HEAD']), 'refs/heads/orbit/workspace');
  assert.equal(git(f.repo, ['diff', '--cached', '--name-only']), 'overlap.txt\nstaged-only.txt');
  assert.ok(boundaries.length >= 9);
});
