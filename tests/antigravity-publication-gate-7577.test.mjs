// #7577 — why every Antigravity run's publication was refused with
// `authority_unavailable` on 2026-09-16, and what makes it publish instead.
//
// Measured then: q12203 #7567, q12210 #7569 and q12209 #7568 each recorded
//   "[finalize-trace] qN event=publish-result detail=decision=blocked
//    attempted=false reason=publication writer gate refused mutation
//    (authority_unavailable) persisted=false"
// while Codex runs in dependency-pool slots published normally the same day.
//
// The difference is the repository path, not the runner. Every pooled/isolated
// run finalizes with `projectConfig.path` — the configured project root, whose
// writer-gate lane is provisioned at queue startup. An Antigravity run
// finalizes with `_executionRoot`, the sandbox worktree under
// `~/.orbit/run-sandboxes/<slug>/q<row>-<token>` that
// `provisionAntigravityWorktreeAsync` created. That path had never been handed
// to the writer gate, so `authorizePublicationMutation` started its identity
// hydration asynchronously and answered fail-closed with
// `authority_unavailable` / 'repository identity hydration pending'. There is
// exactly ONE publish attempt per run, so the deferred answer became the
// verdict — and `resolveFinalizationProjectRoot` rejected the same path, which
// left the publisher's own git runner inert as well.
//
// These tests drive the real modules end to end: claim -> provision -> commit
// -> integrate -> publish.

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
  waitForPublicationWriterGateHydration,
  WRITER_GATE_RESULTS,
} from '../src/publication-writer-gate.js';
import {
  publishAttributedFinalizationCommit,
  publicationGateTraceSuffix,
  publicationRefusalText,
} from '../src/finalization-publish.js';
import {
  integrateAntigravityRun,
  provisionAntigravityWorktreeAsync,
  reserveAntigravityRunClaimAsync,
} from '../src/antigravity-isolation.js';
import { isManagedRunTreePath, isRecordedRunTreePath } from '../src/worktree-run-isolation.js';
import { runRunnerPublish } from '../src/runner-commit.js';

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
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function tryGit(cwd, args) {
  return spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
}

/**
 * The run tree's git runner, in the shape `_runFinalizationGitAsync` returns to
 * `publishCommit` once `resolveFinalizationProjectRoot` accepts the recorded
 * run tree (it runs the command in the run tree, `ok` derived from status).
 */
function gitRunnerFor(cwd) {
  return (args, options = {}) => {
    const result = tryGit(cwd, args);
    return {
      status: result.status,
      stdout: String(result.stdout || ''),
      stderr: String(result.stderr || ''),
      signal: result.signal || null,
      timedOut: result.error?.code === 'ETIMEDOUT',
      error: result.error || null,
      cwd,
      args,
      ...(options.timeout ? {} : {}),
    };
  };
}

function fixture(prefix, { rowId = 757701, sandboxRoot = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.add(root);
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  mkdirSync(repo, { recursive: true });
  git(root, ['init', '--bare', origin]);
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);
  git(repo, ['remote', 'add', 'origin', origin]);
  git(repo, ['push', '-u', 'origin', 'master']);

  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
    run_commit_hash TEXT, integrated_commit_hash TEXT, integration_method TEXT,
    integration_base_hash TEXT, integrated_at TEXT, integration_push_state TEXT,
    push_confirmed_at TEXT, push_result TEXT, push_error TEXT
  )`);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'fixture', 'running', '{}')").run(rowId);
  return { root, repo, origin, db, rowId, sandboxRoot: sandboxRoot || join(root, 'run-sandboxes') };
}

/** Claim + provision + commit, exactly as the Antigravity launch path does. */
async function startAntigravityRun(fx, { sessionId = 'session-7577' } = {}) {
  const claimResult = await reserveAntigravityRunClaimAsync({
    db: fx.db,
    queueRowId: fx.rowId,
    sessionId,
    slug: 'fixture',
    canonicalRoot: fx.repo,
    sandboxRoot: fx.sandboxRoot,
  });
  assert.equal(claimResult.ok, true, `claim refused: ${claimResult.reason}`);
  const claim = claimResult.claim;
  await provisionAntigravityWorktreeAsync({ canonicalRoot: fx.repo, claim });
  writeFileSync(join(claim.worktree_path, 'fixture.txt'), 'antigravity run output\n');
  git(claim.worktree_path, ['add', '--', 'fixture.txt']);
  git(claim.worktree_path, ['commit', '-m', `[Orbit] Prompt #7577 — fixture ${fx.rowId}`]);
  const runHead = git(claim.worktree_path, ['rev-parse', 'HEAD']);
  return { claim, runHead, worktreePath: claim.worktree_path };
}

function publishInput(fx, run, integrationCommit, { persisted = [] } = {}) {
  return {
    rowId: fx.rowId,
    slug: 'fixture',
    attributedCommit: integrationCommit,
    commitOrigin: 'orbit',
    worktreePath: run.worktreePath,
    projectConfig: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
    publishCommit: runRunnerPublish,
    persistPushResult: (rowId, push) => persisted.push({ rowId, push }),
    log: () => {},
    runGit: gitRunnerFor(run.worktreePath),
    publicationTurnHeld: true,
    checkBootIntegrity: async ({ attributedCommit }) => ({ ok: true, shipCommit: attributedCommit, concerns: [] }),
    shadowRow: { prompt_number: 7577, owner_session_id: 'owner-7577' },
    _persisted: persisted,
  };
}

test('an antigravity run publishes its integrated commit through the writer gate under the lane that refused it', async () => {
  const fx = fixture('orbit-agy-publish-');
  try {
    // The lane configuration measured on 2026-09-16: one configured project,
    // default legacy lane, no authority cutover.
    configurePublicationWriterGateRuntime({ db: fx.db, projects: { fixture: { path: fx.repo } } });
    await waitForPublicationWriterGateHydration();
    assert.equal(publicationWriterGateRuntime().store.snapshot().lanes[0].mode, LANE_MODES.LEGACY);

    const run = await startAntigravityRun(fx);
    const integration = await integrateAntigravityRun({
      db: fx.db,
      canonicalRoot: fx.repo,
      claim: run.claim,
      promptNumber: 7577,
      description: 'antigravity publication fixture',
      completionLogRelativePath: null,
      integrationRoot: join(fx.root, 'integration'),
    });
    assert.equal(integration.ok, true, `integration failed: ${integration.error || integration.state}`);

    // Integration facts land on the row (they were NULL for all three rows
    // measured on 2026-09-16, which is why settlement could only say
    // "not integrated").
    const row = fx.db.prepare('SELECT * FROM prompts WHERE id = ?').get(fx.rowId);
    assert.equal(row.integrated_commit_hash, integration.integrationCommit);
    assert.equal(row.run_commit_hash, run.runHead);
    assert.equal(row.integration_method, 'merge');
    assert.equal(row.integration_push_state, 'integrated-awaiting-push');

    const persisted = [];
    const decision = await publishAttributedFinalizationCommit(
      publishInput(fx, run, integration.integrationCommit, { persisted }),
    );

    assert.equal(decision.writerGateRefusal || null, null, `unexpected gate refusal: ${publicationRefusalText(decision.writerGateRefusal)}`);
    assert.equal(decision.published, true);
    assert.equal(decision.decision, 'attempted');
    assert.equal(decision.push?.attempted, true);
    assert.equal(decision.push?.exitCode, 0);
    assert.equal(persisted.length, 1, 'the publish outcome must be persisted on the row');
    assert.equal(persisted[0].rowId, fx.rowId);

    // The commit is on the configured upstream.
    const originHead = git(fx.origin, ['rev-parse', 'master']);
    assert.equal(originHead, integration.integrationCommit);
  } finally {
    fx.db.close();
  }
});

test('a refusal that names the condition: an unknown repository is still refused after the deferred wait', async () => {
  const configured = fixture('orbit-agy-known-', { rowId: 757711 });
  const other = fixture('orbit-agy-unknown-', { rowId: 757712 });
  try {
    configurePublicationWriterGateRuntime({ db: configured.db, projects: { fixture: { path: configured.repo } } });
    await waitForPublicationWriterGateHydration();

    const run = await startAntigravityRun(other);

    // First answer for a repository path the gate has never seen is the
    // deferral that refused every antigravity publish on 2026-09-16.
    const first = authorizePublicationMutation({
      repositoryPath: run.worktreePath,
      writerSite: 'finalization-publish:executePublication',
    });
    assert.equal(first.result, WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE);
    assert.equal(first.reason, 'repository identity hydration pending');
    assert.equal(first.deferred, true);

    await waitForPublicationWriterGateHydration();

    // After the wait the SAME gate still decides: an unconfigured repository
    // has no durable lane, so the mutation stays refused — and the refusal now
    // names the condition instead of only the result label.
    const second = authorizePublicationMutation({
      repositoryPath: run.worktreePath,
      writerSite: 'finalization-publish:executePublication',
    });
    assert.equal(second.result, WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE);
    assert.equal(second.reason, 'durable-lane-mode-missing');
    assert.equal(publicationWriterGateRuntime().store.snapshot().lanes.length, 1,
      'the deferred wait must never provision a lane for an unconfigured repository');

    const suffix = publicationGateTraceSuffix({
      writerGateRefusal: {
        result: second.result,
        reason: second.reason,
        repositoryIdentity: second.repositoryIdentity || null,
        laneMode: null,
        laneGeneration: null,
      },
    });
    assert.match(suffix, /authority_unavailable:durable-lane-mode-missing/);
    assert.match(suffix, /identity=/);
  } finally {
    configured.db.close();
    other.db.close();
  }
});

for (const [mode, expectedReason] of [
  [LANE_MODES.PAUSED, /paused/i],
  [LANE_MODES.PROPOSAL_ONLY, /proposal_only/i],
]) {
  test(`a genuinely ${mode} lane still refuses an antigravity publication, with its own reason`, async () => {
    const fx = fixture(`orbit-agy-${mode}-`);
    try {
      configurePublicationWriterGateRuntime({ db: fx.db, projects: { fixture: { path: fx.repo } } });
      await waitForPublicationWriterGateHydration();
      const runtime = publicationWriterGateRuntime();
      const lane = runtime.store.snapshot().lanes[0];
      const transition = runtime.store.transitionLaneMode({
        repositoryIdentity: lane.repositoryIdentity,
        gitCommonDir: lane.gitCommonDir,
        expectedGeneration: lane.generation,
        nextMode: mode,
        createdBy: `test-${mode}`,
      });
      assert.equal(transition.ok, true);

      const run = await startAntigravityRun(fx);
      const persisted = [];
      const decision = await publishAttributedFinalizationCommit(
        publishInput(fx, run, run.runHead, { persisted }),
      );

      assert.equal(decision.published, false);
      assert.equal(decision.decision, 'blocked');
      assert.equal(decision.writerGateRefusal?.result, mode === LANE_MODES.PAUSED
        ? WRITER_GATE_RESULTS.PAUSED
        : WRITER_GATE_RESULTS.PROPOSAL_ONLY);
      assert.match(String(decision.writerGateRefusal?.reason || ''), expectedReason);
      assert.equal(decision.writerGateRefusal?.laneMode, mode);
      assert.equal(persisted.length, 1, 'a refused publication must still be recorded on the row');
      assert.equal(persisted[0].push.attempted, false);
      assert.equal(persisted[0].push.category, 'publication-writer-gate-refused');
      assert.match(persisted[0].push.reason, expectedReason);
      assert.match(publicationGateTraceSuffix(decision), /gate=/);
      assert.match(publicationGateTraceSuffix(decision), new RegExp(`lane=${mode}@`));
    } finally {
      fx.db.close();
    }
  });
}

test('an Orbit-provisioned antigravity run tree is recognized by its durable claim, not by a path shape', async () => {
  const fx = fixture('orbit-agy-tree-');
  try {
    const run = await startAntigravityRun(fx);

    // The two existing shape predicates cannot see this tree: it lives outside
    // the project root entirely.
    assert.equal(isManagedRunTreePath(fx.repo, run.worktreePath), false);

    // The durable claim that provisioned it is the record that answers.
    assert.equal(isRecordedRunTreePath(fx.db, { slug: 'fixture', candidate: run.worktreePath }), true);
    assert.equal(isRecordedRunTreePath(fx.db, { slug: 'other-project', candidate: run.worktreePath }), false);
    assert.equal(isRecordedRunTreePath(fx.db, { slug: 'fixture', candidate: join(fx.root, 'not-a-run-tree') }), false);

    const claim = fx.db.prepare('SELECT worktree_path FROM runner_launch_claims WHERE queue_row_id = ?').get(fx.rowId);
    assert.equal(claim.worktree_path, run.worktreePath);
  } finally {
    fx.db.close();
  }
});
