// Shared fixture for the q12588 shipped-requires-run-commit suites (#7961).
//
// One real temporary repository with a real bare origin, a real Orbit
// database and the exit-path emulation every suite drives. The suites were
// one file until #7961: on a loaded Windows machine each git spawn measured
// 0.5-3s and the file (about 600 git processes) overran the 240s per-file
// budget, cancelling the tests after it. Each importing file is its own test
// process, so each gets its own repository and database.

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { git as sanitizedGit, gitAsyncWithInput } from './git.mjs';

export const testDir = join(tmpdir(), `orbit-q12588-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
export const noHooks = join(testDir, 'no-hooks');
mkdirSync(noHooks, { recursive: true });
export function git(cwd, args) {
  return sanitizedGit(cwd, ['-c', `core.hooksPath=${noHooks}`, ...args], { MEMTRACE_PRECOMMIT: 'off' });
}

export const origin = join(testDir, 'origin.git');
export const checkout = join(testDir, 'checkout');
mkdirSync(checkout, { recursive: true });
git(testDir, ['init', '--bare', '-b', 'master', origin]);
git(checkout, ['init', '-b', 'master']);
git(checkout, ['config', 'user.name', 'Orbit Test']);
git(checkout, ['config', 'user.email', 'orbit@example.test']);
writeFileSync(join(checkout, '.gitignore'), '.worktrees/\n');
writeFileSync(join(checkout, 'base.txt'), 'base');
git(checkout, ['add', '.']);
git(checkout, ['commit', '-m', '[Fixture] base']);
export const olderCommit = git(checkout, ['rev-parse', 'HEAD']);
writeFileSync(join(checkout, 'merge.txt'), 'merge');
git(checkout, ['add', '.']);
git(checkout, ['commit', '-m', 'Merge pull request #56 (fixture)']);
git(checkout, ['remote', 'add', 'origin', origin]);
git(checkout, ['push', '-u', 'origin', 'master']);
// The master tip every run below launches on (q12588: 41987e456).
export const launchHead = git(checkout, ['rev-parse', 'HEAD']);

export const projectConfig = {
  path: checkout,
  settings: { worktree: { canonicalBranch: 'master' } },
  gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
};
writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  projectsRoot: testDir,
  projects: { fixture: projectConfig },
}));
process.env.ORBIT_CONFIG_DIR = testDir;

export const queue = await import('../../src/queue.js');
await queue.initQueue();
export const db = queue.getDb();
export const { agentReportedSettlementVerdict, exitPublicationObservation } = await import('../../src/push-reconciliation.js');
export const { resolveAuthoritativePublications } = await import('../../src/authoritative-publication-resolver.js');
export const { deriveSingleRunTruth } = await import('../../src/run-truth.js');
export const { completionVerdictForRow } = await import('../../src/completion-verdict-authority.js');

process.on('exit', () => {
  try { git(checkout, ['worktree', 'prune']); } catch { /* best-effort */ }
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best-effort */ }
});

export async function runGit(cwd, args, options = {}) {
  try {
    const { stdout } = await gitAsyncWithInput(cwd, args, { input: options.input || '' });
    return { status: 0, stdout };
  } catch (error) {
    return { status: Number.isInteger(error?.code) ? error.code : 1, stdout: error?.stdout || '' };
  }
}

// The batch remote-containment observation server.js
// _confirmRemoteContainmentForCommits makes at process exit.
export async function observeRemoteContainment(commits) {
  const batch = await resolveAuthoritativePublications({
    projectRoot: checkout,
    candidateCommits: commits,
    canonicalRef: 'refs/heads/master',
    policy: projectConfig.gitPublish,
    publicationRequired: true,
    runGit,
    timeoutMs: 15_000,
  });
  const confirmations = new Map();
  for (const result of batch.results || []) {
    confirmations.set(String(result.candidateCommit).toLowerCase(), {
      confirmed: result.confirmed === true,
      commit: result.candidateCommit,
      publishState: { state: result.confirmed ? 'SHIPPED' : 'REMOTE_STATUS_UNKNOWN', commit: result.candidateCommit },
      publicationVerdict: result,
    });
  }
  return confirmations;
}

// A commit another actor lands and pushes while the run is alive
// (q12588: bdcdc9254, the publication turn's completion-log correction).
export function foreignCommitDuringRun(label, { logOnly = true } = {}) {
  git(checkout, ['checkout', '-q', 'master']);
  writeFileSync(join(checkout, logOnly ? `COMPLETION_LOG-${label}.md` : `foreign-${label}.js`), `correction ${label}`);
  git(checkout, ['add', '.']);
  git(checkout, ['commit', '-m', logOnly
    ? '[orbit skip] completion log authority correction for #7851 (+23 more in this publication turn)'
    : '[Orbit] Prompt #9999 — unrelated implementation']);
  git(checkout, ['push', 'origin', 'master']);
  return git(checkout, ['rev-parse', 'HEAD']);
}

export let nextRowId = 1_258_800;
// A launched run: worktree on run/q<id> at the launch head, exactly as
// dependency-pool slot-5 held run/q12588.
export function launchRun({ dirty = false, base = launchHead, expectedOutcome = 'commit', expectedOutcomeSource = null } = {}) {
  const id = ++nextRowId;
  const promptNumber = `${id}b`;
  const runBranch = `run/q${id}`;
  const worktreePath = join(checkout, '.worktrees', `slot-${id}`);
  git(checkout, ['worktree', 'add', '-q', '-b', runBranch, worktreePath, base]);
  if (dirty) writeFileSync(join(worktreePath, 'sessions-workspace.js'), 'uncommitted work\n');
  db.prepare(`
    INSERT INTO prompts (id, project, content, status, prompt_number, authoritative_prompt_number,
                         started_at, created_at, initial_head, launch_attempt_id, owner_pid,
                         owner_session_id, expected_outcome, metadata)
    VALUES (?, 'fixture', ?, 'running', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, ?, 41258, ?, ?, ?)
  `).run(
    id, `[Orbit] Prompt #${promptNumber} — fixture`, promptNumber, promptNumber, base,
    `attempt-${id}`, `fixture--q${id}`, expectedOutcome,
    JSON.stringify({
      worktreeRunIsolation: { queueRowId: id, worktreePath, runBranch },
      ...(expectedOutcomeSource ? { expectedOutcomeSource } : {}),
    }),
  );
  return { id, promptNumber, worktreePath, runBranch };
}

export const rowNow = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
export const reasonOf = id => JSON.parse(rowNow(id).terminal_reason || 'null');

export function recordAgentReport(id, status) {
  db.prepare("UPDATE prompts SET report_status = ?, report_seen_at = CURRENT_TIMESTAMP WHERE id = ?").run(status, id);
}

// Process exit, field-for-field as server.js _handleProcessExitUnsafe submits
// it. `candidates` are the publication candidates the exit path offers;
// `completionCommit` is its attributed run commit.
export async function processExit(id, { candidates, completionCommit = null, integrationCommit = null,
  remoteReverification = false, deployment = null }) {
  const runTruth = await deriveSingleRunTruth(db, { ...rowNow(id), attributed_commit_hash: completionCommit }, {
    projects: { fixture: projectConfig },
    runGit,
  });
  const observation = exitPublicationObservation(
    candidates,
    candidates.length ? await observeRemoteContainment(candidates) : new Map(),
  );
  const settled = queue.beginCompletionFinalization(id, {
    processEnded: true,
    attributedCommit: observation.publishedCommit || completionCommit,
    observedVerdict: 'shipped',
    runTruth,
    completionEvidence: {
      publicationConfirmed: observation.publicationConfirmed,
      publishedCommit: observation.publishedCommit,
      agentReportedSettlementVerdict: agentReportedSettlementVerdict(rowNow(id)),
      exitCode: 0,
      exitSignal: null,
      bootIntegrityBlocked: false,
      killedByLiveMonitor: false,
      ...(deployment ? { deployment } : {}),
      ...(remoteReverification ? { remoteReverification: true } : {}),
      ...(integrationCommit ? { integrationCommit, integrationState: 'integrated' } : {}),
    },
    error: null,
    postReportExit: { code: 0, signal: null, reportStatus: rowNow(id).report_status || null },
    expectedOwnerPid: 41258,
  });
  return { runTruth, observation, settled };
}

export function assertNoCommitCredited(id, label) {
  const row = rowNow(id);
  assert.notEqual(row.verdict, 'shipped', `${label}: never Shipped`);
  assert.notEqual(row.status, 'completed', label);
  assert.equal(row.reported_commit_hash || null, null, `${label}: no reported commit invented`);
  assert.equal(row.commit_verified_hash || null, null, `${label}: no verified commit invented`);
  const reason = reasonOf(id);
  assert.equal(reason.evidence.commit, null, `${label}: no commit in terminal evidence`);
  assert.equal(reason.evidence.completionFacts.committed, false, label);
  assert.notEqual(reason.evidence.completionFacts.published, 'yes', `${label}: no publication credited`);
  assert.doesNotMatch(reason.headline, /Published run commit/, label);
}

export function publishedOwnedRun({ status = 'Shipped', implementation = 'complete', staleInitialHead = false } = {}) {
  const base = git(checkout, ['rev-parse', 'master']);
  const run = launchRun({ base });
  const metadata = JSON.parse(rowNow(run.id).metadata);
  metadata.canonicalRunIdentity = {
    queueRowId: run.id, project: 'fixture', promptNumber: run.promptNumber,
    launchAttemptId: `attempt-${run.id}`, runToken: `token-${run.id}`,
    runBranch: run.runBranch, worktreePath: run.worktreePath,
    canonicalRef: 'refs/heads/master', baselineCommit: base,
  };
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), run.id);
  const path = `owned-${run.id}.txt`;
  writeFileSync(join(run.worktreePath, path), 'owned implementation\n');
  git(run.worktreePath, ['add', path]);
  git(run.worktreePath, ['commit', '-m', `[Orbit] Prompt #${run.promptNumber} — owned implementation`]);
  const commit = git(run.worktreePath, ['rev-parse', 'HEAD']);
  git(checkout, ['merge', '-q', '--ff-only', run.runBranch]);
  git(checkout, ['push', 'origin', 'master']);
  const report = { STATUS: status, SUMMARY: 'Owned implementation; independent observation remains pending.',
    COMMIT: commit, ...(implementation ? { IMPLEMENTATION: implementation,
      MISSING_SCOPE: implementation === 'incomplete' ? 'restore flow' : 'none', VERIFICATION_STATUS: 'pending' } : {}) };
  queue.setPtyReportSignal(run.id, { report });
  // recordAlreadyDone(commits-already-reachable) stores the current canonical
  // tip as integration_base_hash, which can equal this run's implementation.
  db.prepare(`UPDATE prompts SET reported_commit_hash = ?, commit_verified_hash = ?, run_commit_hash = ?,
    integrated_commit_hash = ?, integration_base_hash = ?, integration_method = 'commits_already_reachable',
    integration_push_state = 'pushed', push_confirmed_at = 'confirmed', initial_head = ? WHERE id = ?`)
    .run(commit, commit, commit, commit, commit, staleInitialHead ? commit : base, run.id);
  db.prepare(`INSERT INTO prompt_commit_ownership
    (project, commit_hash, queue_row_id, root_queue_row_id, authoritative_prompt_number, ownership_source, is_task_commit, baseline_commit)
    VALUES ('fixture', ?, ?, ?, ?, 'recorded-post-commit', 1, ?)`)
    .run(commit, run.id, run.id, run.promptNumber, base);
  return { ...run, commit, base, originalReport: rowNow(run.id).completion_original_report };
}

export function assertOwnedPublication(run, expectedVerdict = 'shipped', directPublication = true) {
  const row = rowNow(run.id);
  const reason = reasonOf(run.id);
  assert.equal(row.verdict, expectedVerdict, JSON.stringify(reason));
  for (const field of ['reported_commit_hash', 'commit_verified_hash', 'run_commit_hash', 'integrated_commit_hash']) {
    assert.equal(row[field], run.commit, field);
  }
  assert.equal(reason.evidence.commit, run.commit);
  assert.equal(reason.evidence.completionFacts.committed, true);
  assert.equal(reason.evidence.completionFacts.integrated, 'yes');
  assert.equal(reason.evidence.completionFacts.published, 'yes');
  assert.equal(reason.evidence.runTruth.provenance.publication.confirmed, true);
  assert.equal(reason.evidence.publicationConfirmed, directPublication ? true : null);
  assert.equal(reason.evidence.publishedCommit, directPublication ? run.commit : null);
  assert.equal(row.completion_original_report, run.originalReport);
  assert.equal(db.prepare('SELECT queue_row_id FROM prompt_commit_ownership WHERE commit_hash = ?').get(run.commit).queue_row_id, run.id);
}
