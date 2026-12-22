import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { afterEach } from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  authorizePublicationMutation,
  configurePublicationWriterGateRuntime,
  LANE_MODES,
  publicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
  seedPublicationWriterLaneForConfiguredProject,
  waitForPublicationWriterGateHydration,
  WRITER_GATE_RESULTS,
} from '../src/publication-writer-gate.js';
import {
  clearRunOwnerProcess,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { integrateIsolatedRun } from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const roots = new Set();

afterEach(() => {
  resetPublicationWriterGateRuntimeForTests();
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  roots.clear();
});

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || `git ${args.join(' ')} failed`);
  return String(result.stdout || '').trim().toLowerCase();
}

function fixture(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.add(root);
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
    launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
    reported_commit_hash TEXT, terminal_reason TEXT, error TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER
  )`);
  return { root, repo, db };
}

function startVerifiedRun(fx, rowId) {
  fx.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'fixture', 'running', '{}')").run(rowId);
  const baseline = git(fx.repo, ['rev-parse', 'refs/heads/master']);
  const claim = makeIsolationClaimHook({
    slug: 'fixture', projectRoot: fx.repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
  });
  claim(fx.db, rowId);
  const ownership = getRunLifecycle(fx.db, rowId).ownership;
  provisionRunWorktree({ db: fx.db, projectRoot: fx.repo, ownership });
  transitionRunLifecycle(fx.db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(ownership.worktreePath, 'fixture.txt'), `run ${rowId}\n`);
  git(ownership.worktreePath, ['add', '--', 'fixture.txt']);
  git(ownership.worktreePath, ['commit', '-m', `[Orbit] Prompt #6774 — fixture ${rowId}`]);
  const runCommit = git(fx.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]);
  fx.db.prepare(`UPDATE prompts
    SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP, reported_commit_hash = ?
    WHERE id = ?`).run(runCommit, runCommit, rowId);
  clearRunOwnerProcess(fx.db, rowId);
  return { baseline, runCommit };
}

test('configured project with no durable lane auto-provisions and publishes a verified fast-forward run', async () => {
  const fx = fixture('orbit-lane-window-');
  try {
    const run = startVerifiedRun(fx, 677401);
    configurePublicationWriterGateRuntime({ db: fx.db, projects: { fixture: { path: fx.repo } } });
    await waitForPublicationWriterGateHydration();
    fx.db.exec(`
      DROP TRIGGER trg_publication_writer_lane_modes_append_only_delete;
      DELETE FROM publication_writer_lane_modes;
    `);

    const result = await integrateIsolatedRun({
      db: fx.db,
      projectRoot: fx.repo,
      queueRowId: 677401,
      promptNumber: 6774,
      cleanupBranch: false,
    });

    assert.equal(result.state, 'integrated');
    assert.equal(git(fx.repo, ['rev-parse', 'refs/heads/master']), run.runCommit);
    const lanes = publicationWriterGateRuntime().store.snapshot().lanes;
    assert.equal(lanes.length, 1);
    assert.equal(lanes[0].createdBy, 'configured-project-gate-fallback');
    assert.equal(fx.db.prepare('SELECT error FROM prompts WHERE id = 677401').get().error, null);
  } finally {
    fx.db.close();
  }
});

test('writer-gate refusal is copied to prompt error and structured terminal evidence', async () => {
  const fx = fixture('orbit-lane-refusal-');
  try {
    startVerifiedRun(fx, 677402);
    configurePublicationWriterGateRuntime({ db: fx.db, projects: { fixture: { path: fx.repo } } });
    await waitForPublicationWriterGateHydration();
    const runtime = publicationWriterGateRuntime();
    const lane = runtime.store.snapshot().lanes[0];
    runtime.store.transitionLaneMode({
      repositoryIdentity: lane.repositoryIdentity,
      gitCommonDir: lane.gitCommonDir,
      expectedGeneration: lane.generation,
      nextMode: LANE_MODES.PAUSED,
      createdBy: 'forced-refusal-fixture',
    });

    const result = await integrateIsolatedRun({
      db: fx.db,
      projectRoot: fx.repo,
      queueRowId: 677402,
      promptNumber: 6774,
      cleanupBranch: false,
    });

    assert.equal(result.state, 'error');
    const row = fx.db.prepare('SELECT error, terminal_reason FROM prompts WHERE id = 677402').get();
    assert.match(row.error, /publication writer gate refused/i);
    assert.match(row.error, /paused/i);
    const terminal = JSON.parse(row.terminal_reason);
    assert.equal(terminal.state, 'INTEGRATION_FAILED');
    assert.equal(terminal.evidence.publication.writerGate.result, WRITER_GATE_RESULTS.PAUSED);
    const transaction = fx.db.prepare(`SELECT stderr, outcome_log, publication_evidence
      FROM run_integration_transactions WHERE queue_row_id = 677402`).get();
    assert.match(transaction.stderr, /paused/i);
    assert.match(transaction.outcome_log, /paused/i);
    assert.equal(JSON.parse(transaction.publication_evidence).writerGate.result, WRITER_GATE_RESULTS.PAUSED);
  } finally {
    fx.db.close();
  }
});

test('project registration hydrates and seeds the default lane off-thread', async () => {
  const fx = fixture('orbit-lane-registration-');
  try {
    configurePublicationWriterGateRuntime({ db: fx.db, projects: {} });
    const seeded = seedPublicationWriterLaneForConfiguredProject({
      project: 'fixture',
      repositoryPath: fx.repo,
    });
    assert.equal(seeded.pending, true);
    assert.equal(seeded.result, WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE);
    await waitForPublicationWriterGateHydration();
    const lane = publicationWriterGateRuntime().store.snapshot().lanes[0];
    assert.equal(lane.mode, LANE_MODES.LEGACY);
    assert.equal(lane.createdBy, 'project-registration');
  } finally {
    fx.db.close();
  }
});

test('an unconfigured repository identity cannot auto-provision a lane', async () => {
  const configured = fixture('orbit-lane-known-');
  const unknown = fixture('orbit-lane-unknown-');
  try {
    configurePublicationWriterGateRuntime({
      db: configured.db,
      projects: { fixture: { path: configured.repo } },
    });
    await waitForPublicationWriterGateHydration();
    const pending = authorizePublicationMutation({
      repositoryPath: unknown.repo,
      writerSite: 'unknown-repository-fixture',
    });
    assert.equal(pending.result, WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE);
    assert.equal(pending.reason, 'repository identity hydration pending');
    await waitForPublicationWriterGateHydration();
    const refused = authorizePublicationMutation({
      repositoryPath: unknown.repo,
      writerSite: 'unknown-repository-fixture',
    });
    assert.equal(refused.result, WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE);
    assert.equal(refused.reason, 'durable-lane-mode-missing');
    assert.equal(publicationWriterGateRuntime().store.latestLane(refused.repositoryIdentity), null);
  } finally {
    configured.db.close();
    unknown.db.close();
  }
});
