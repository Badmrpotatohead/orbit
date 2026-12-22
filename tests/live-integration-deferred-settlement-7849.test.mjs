// Prompt #7849 — integration observed while a run is live is a fact, not a
// verdict; the process-exit authority alone ends the run.
//
// Cadenze q12441 / #331: a dependency-pool fallback was saved, the plain
// worktree registered, the agent's commit became reachable
// (commits_already_reachable), and the stalled sweep terminalized the row as
// Failed six seconds before the agent's durable Partial report landed. The
// sweep had no remote-containment observation, so publication was "unknown",
// which the authority graded as Failed. The card then showed the resolved
// fallback reason as if it caused the failure.
//
// Real temporary repository with a real bare origin, real temporary Orbit
// database, no mocked Git.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { git as sanitizedGit, gitAsyncWithInput } from './helpers/git.mjs';

const testDir = join(tmpdir(), `orbit-7849-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
const noHooks = join(testDir, 'no-hooks');
mkdirSync(noHooks, { recursive: true });
function git(cwd, args) {
  return sanitizedGit(cwd, ['-c', `core.hooksPath=${noHooks}`, ...args], { MEMTRACE_PRECOMMIT: 'off' });
}

const origin = join(testDir, 'origin.git');
const checkout = join(testDir, 'checkout');
mkdirSync(checkout, { recursive: true });
git(testDir, ['init', '--bare', '-b', 'master', origin]);
git(checkout, ['init', '-b', 'master']);
git(checkout, ['config', 'user.name', 'Orbit Test']);
git(checkout, ['config', 'user.email', 'orbit@example.test']);
writeFileSync(join(checkout, 'base.txt'), 'base');
git(checkout, ['add', '.']);
git(checkout, ['commit', '-m', '[Fixture] base']);
git(checkout, ['remote', 'add', 'origin', origin]);
git(checkout, ['push', '-u', 'origin', 'master']);
const baselineCommit = git(checkout, ['rev-parse', 'HEAD']);
// A remote Orbit cannot reach: its observation is unavailable, not negative.
git(checkout, ['remote', 'add', 'unreachable', join(testDir, 'missing-origin.git')]);

let nextWork = 0;
// The agent commits and pushes directly. Nothing writes a push receipt.
function agentCommitAndPush({ push = true } = {}) {
  nextWork += 1;
  writeFileSync(join(checkout, `work-${nextWork}.txt`), `work ${nextWork}`);
  git(checkout, ['add', '.']);
  git(checkout, ['commit', '-m', `[Cadenze] Prompt #331 — work ${nextWork}`]);
  const commit = git(checkout, ['rev-parse', 'HEAD']);
  if (push) git(checkout, ['push', 'origin', 'master']);
  return commit;
}

writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  projectsRoot: testDir,
  projects: { fixture: { path: checkout, gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } } },
}));
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const {
  agentReportedSettlementVerdict,
  authoritativeRemoteProofForCommit,
  exitPublicationObservation,
  publicationConfirmationForDestination,
} = await import('../src/push-reconciliation.js');
const { resolveAuthoritativePublications } = await import('../src/authoritative-publication-resolver.js');
const { clearRowProvisioningFailure } = await import('../src/worktree-run-isolation.js');
const { integratedLiveRunEvidence } = await import('../src/live-run-settlement.js');
const { deriveCompletionLogWriteVerdict } = await import('../src/completion-log-truth.js');

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best-effort */ }
});

// ── The same batch remote-containment observation process exit and the
//    publication recheck use (server.js _confirmRemoteContainmentForCommits),
//    run against the real repository.
async function runGit(cwd, args, options = {}) {
  try {
    const { stdout } = await gitAsyncWithInput(cwd, args, { input: options.input || '' });
    return { status: 0, stdout };
  } catch (error) {
    return { status: Number.isInteger(error?.code) ? error.code : 1, stdout: error?.stdout || '' };
  }
}

async function observeRemoteContainment(commits, { remote = 'origin' } = {}) {
  const batch = await resolveAuthoritativePublications({
    projectRoot: checkout,
    candidateCommits: commits,
    canonicalRef: 'refs/heads/master',
    policy: { mode: 'push-upstream', remote, branch: 'master' },
    publicationRequired: true,
    runGit,
    timeoutMs: 15_000,
  });
  const confirmations = new Map();
  for (const result of batch.results || []) {
    confirmations.set(String(result.candidateCommit).toLowerCase(), {
      confirmed: result.confirmed === true,
      commit: result.candidateCommit,
      remote,
      remoteRef: `refs/remotes/${remote}/master`,
      upstream: `refs/remotes/${remote}/master`,
      checkedAt: new Date().toISOString(),
      publishState: {
        state: result.confirmed ? 'SHIPPED' : 'REMOTE_STATUS_UNKNOWN',
        commit: result.candidateCommit,
        upstream: { ref: `refs/remotes/${remote}/master`, remote, containsCommit: result.confirmed === true, fetchOk: true },
      },
      publicationVerdict: result,
    });
  }
  return confirmations;
}

// ── Row fixtures ─────────────────────────────────────────────────────────────

let nextRowId = 784_900;
function insertRunningRow() {
  const id = ++nextRowId;
  db.prepare(`
    INSERT INTO prompts (id, project, content, status, prompt_number, authoritative_prompt_number,
                         started_at, created_at, initial_head, launch_attempt_id, owner_pid,
                         owner_session_id, expected_outcome, metadata)
    VALUES (?, 'fixture', ?, 'running', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, ?, 41331, ?, 'commit', '{}')
  `).run(id, `[Cadenze] Prompt #${id} — fixture`, String(id), String(id), baselineCommit, `attempt-${id}`, `fixture--q${id}`);
  return id;
}

const rowNow = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const metadataOf = id => JSON.parse(rowNow(id).metadata || '{}');
const reasonOf = id => JSON.parse(rowNow(id).terminal_reason || 'null');
const verdictWrites = id => db.prepare(`
  SELECT new_verdict FROM prompt_verdict_history
   WHERE queue_row_id = ? AND new_verdict IS NOT NULL ORDER BY id
`).all(id).map(entry => entry.new_verdict);

// Exactly what spawn-claude-code.js _recordLaunchPreparationDiagnostic saves for
// a dependency-pool fallback.
function saveFallbackDiagnostic(id) {
  const reason = 'dependency pool slot 1 has stale manifests';
  queue.mergeMetadata(id, {
    fallback_reason: reason,
    fallback_stage: 'pool-slot-assignment',
    launchPreparation: {
      stage: 'pool-slot-assignment', reason, fallback: true, registered: false,
      operatorMessage: { whatHappened: 'The dependency pool could not prepare this launch, so Orbit switched to a plain isolated worktree.', actionRequired: false, action: null, severity: 'info' },
    },
  });
}

// The plain worktree provisioned and registered the run; the existing
// provisioning-success cleanup runs (spawn-claude-code.js).
function registerPlainWorktree(id) {
  queue.mergeMetadata(id, { worktreeRunIsolation: { queueRowId: id, worktreePath: join(testDir, `run-q${id}`), dependencyMode: 'install' } });
  return clearRowProvisioningFailure(db, { id });
}

function recordIntegration(id, commit) {
  db.prepare(`UPDATE prompts SET run_commit_hash = ?, reported_commit_hash = ?, commit_verified_hash = ?,
      integrated_commit_hash = ?, integration_method = 'commits_already_reachable', push_result = NULL WHERE id = ?`)
    .run(commit, commit.slice(0, 9), commit, commit, id);
}

function recordAgentReport(id, status = 'Partial') {
  db.prepare("UPDATE prompts SET report_status = ?, report_seen_at = CURRENT_TIMESTAMP, report_summary = ? WHERE id = ?")
    .run(status, 'Implementation pushed; authentic recording, performer credit, musician review, and the publication switch remain outstanding.', id);
}

// What the stalled sweep may still submit about a live row: facts only. The
// authority must refuse to end the run.
function liveIntegrationObservation(id) {
  const evidence = integratedLiveRunEvidence(rowNow(id));
  return queue.beginCompletionFinalization(id, {
    processEnded: false,
    attributedCommit: evidence?.attributedCommit || null,
    observedVerdict: 'shipped',
    source: 'integration_evidence',
    completionEvidence: { integrationCommit: evidence?.integratedCommit || null, integrationState: 'integrated' },
  });
}

// Process exit, field-for-field as server.js _handleProcessExitUnsafe submits it.
async function processExit(id, commit, { remote = 'origin' } = {}) {
  const observation = exitPublicationObservation([commit], await observeRemoteContainment([commit], { remote }));
  const integration = integratedLiveRunEvidence(rowNow(id));
  const settled = queue.beginCompletionFinalization(id, {
    processEnded: true,
    attributedCommit: observation.publishedCommit || commit,
    observedVerdict: 'shipped',
    runTruth: null,
    completionEvidence: {
      ...(integration ? { integrationCommit: integration.integratedCommit, integrationState: 'integrated' } : {}),
      publicationConfirmed: observation.publicationConfirmed,
      publishedCommit: observation.publishedCommit,
      agentReportedSettlementVerdict: agentReportedSettlementVerdict(rowNow(id)),
      exitCode: 0,
      exitSignal: null,
      bootIntegrityBlocked: false,
      killedByLiveMonitor: false,
    },
    error: null,
    postReportExit: { code: 0, signal: null, reportStatus: rowNow(id).report_status },
    expectedOwnerPid: 41331,
  });
  return { observation, settled };
}

// The periodic publication recheck, as server.js reconcileCommittedLocalUnpushedRows runs it.
async function publicationRecheck(id, commit) {
  const confirmation = (await observeRemoteContainment([commit])).get(commit.toLowerCase());
  if (!(confirmation?.confirmed === true && authoritativeRemoteProofForCommit(confirmation, commit))) {
    return { proven: false };
  }
  const row = rowNow(id);
  const agentWord = agentReportedSettlementVerdict(row);
  const settled = queue.beginCompletionFinalization(id, {
    processEnded: true,
    attributedCommit: commit,
    observedVerdict: agentWord || 'shipped',
    source: 'git_commit',
    correctionReason: 'remote_reverification',
    error: null,
    completionEvidence: {
      writer: 'publication-recheck', commit, remoteReverification: true, publicationConfirmed: true,
      publish: confirmation.publishState,
      ...(agentWord ? { agentReportedSettlementVerdict: agentWord } : {}),
    },
    terminalReason: agentWord
      ? {
        state: agentWord.toUpperCase(),
        headline: `Publication of ${commit.slice(0, 8)} confirmed on refs/remotes/origin/master; the agent-reported verdict stands`,
        evidence: { commit, remoteConfirmed: true, agentReportedSettlementVerdict: agentWord, publish: confirmation.publishState },
      }
      : undefined,
  });
  return { proven: true, settled };
}

function assertSettledPartialPublished(id, label) {
  const row = rowNow(id);
  assert.equal(row.verdict, 'partial', `${label}: agent verdict Partial`);
  assert.equal(row.status, 'partial', label);
  const reason = reasonOf(id);
  assert.equal(reason.state, 'PARTIAL', label);
  assert.equal(reason.evidence.completionFacts.committed, true, `${label}: implementation committed`);
  assert.equal(reason.evidence.completionFacts.published, 'yes', `${label}: publication confirmed`);
  assert.equal(row.report_status, 'Partial', `${label}: the agent's word is preserved`);
  assert.match(row.report_summary, /musician review/, `${label}: outstanding gates preserved`);
}

// ─────────────────────────────────────────────────────────────────────────────

test('the stalled sweep observes live integration and defers; it holds no verdict writer and kills no wrapper', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('async function sweepStalledRunningRows');
  const end = server.indexOf('const resultPath = _runningRowResultFilePath(row)', start);
  assert.ok(start >= 0 && end > start);
  const liveBranch = server.slice(start, end);
  assert.match(liveBranch, /integratedLiveRunEvidence\(row\)/);
  assert.match(liveBranch, /verdict deferred to process-exit authority/);
  assert.doesNotMatch(liveBranch, /queueBeginCompletionFinalization|stalled-sweep-integration-settler|observedVerdict/);
  assert.doesNotMatch(liveBranch, /_child\?\.kill|SIGTERM/);
  assert.doesNotMatch(server, /integrationSettledWhileLive/);
});

test('integration durable while the process is alive and no report is saved: the row stays nonterminal and owned', () => {
  const id = insertRunningRow();
  const commit = agentCommitAndPush();
  recordIntegration(id, commit);
  const refused = liveIntegrationObservation(id);
  assert.equal(refused.rejected, true);
  assert.equal(refused.reason, 'finalization-boundary-not-reached');
  const row = rowNow(id);
  assert.equal(row.status, 'running');
  assert.equal(row.verdict, null);
  assert.equal(row.terminal_reason, null);
  assert.equal(row.owner_pid, 41331, 'the live wrapper keeps its ownership');
  assert.deepEqual(verdictWrites(id), []);
});

test('a direct agent push is confirmed by remote canonical ancestry with no push receipt on the row', async () => {
  const commit = agentCommitAndPush();
  const observation = exitPublicationObservation([commit], await observeRemoteContainment([commit]));
  assert.deepEqual(observation, { publicationConfirmed: true, publishedCommit: commit });
  const unpushed = agentCommitAndPush({ push: false });
  const absent = exitPublicationObservation([unpushed], await observeRemoteContainment([unpushed]));
  assert.deepEqual(absent, { publicationConfirmed: false, publishedCommit: null }, 'an authoritative negative stays negative');
  git(checkout, ['push', 'origin', 'master']);
  const unavailable = exitPublicationObservation([commit], await observeRemoteContainment([commit], { remote: 'unreachable' }));
  assert.deepEqual(unavailable, { publicationConfirmed: null, publishedCommit: null }, 'an unavailable observation is unknown');
});

test('completion logging reuses exact remote proof and keeps publication retry for unknown or mismatched evidence', async () => {
  const commit = agentCommitAndPush().slice(0, 9);
  const contract = { publicationRequired: true, remote: 'origin', branch: 'master' };
  const confirmed = await observeRemoteContainment([baselineCommit, commit]);
  const unknown = await observeRemoteContainment([commit], { remote: 'unreachable' });
  const wrongCommit = new Map([[commit, confirmed.get(baselineCommit)]]);

  assert.equal(publicationConfirmationForDestination(confirmed, commit, contract), confirmed.get(commit));
  assert.equal(publicationConfirmationForDestination(confirmed, commit, { ...contract, branch: null }), confirmed.get(commit));
  assert.equal(publicationConfirmationForDestination(unknown, commit, { ...contract, remote: 'unreachable' }), null);
  assert.equal(publicationConfirmationForDestination(wrongCommit, commit, contract), null);
  assert.equal(publicationConfirmationForDestination(confirmed, commit, { ...contract, branch: 'codex/review' }), null);
  assert.equal(publicationConfirmationForDestination(confirmed, commit, { ...contract, remote: 'mirror' }), null);
  assert.equal(publicationConfirmationForDestination(confirmed, commit, { ...contract, publicationRequired: false }), null);

  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /_remoteConfirmationForAppend = publicationConfirmationForDestination\(\s*_exitPublicationConfirmations, _completionCommitHash, _publicationContract,\s*\);\s*const _prePushResult = _remoteConfirmationForAppend \? null : await runPreCompletionLogCodePush\(/);
});

test('Partial report after integration, then process exit with confirmed remote ancestry, settles directly to Partial', async () => {
  const id = insertRunningRow();
  const commit = agentCommitAndPush();
  recordIntegration(id, commit);
  assert.equal(liveIntegrationObservation(id).rejected, true);
  recordAgentReport(id, 'Partial');
  assert.equal(rowNow(id).push_result, null, 'no push receipt; ancestry is the authority');
  const { observation, settled } = await processExit(id, commit);
  assert.equal(observation.publicationConfirmed, true);
  assert.equal(settled.rejected, false, JSON.stringify(settled.reason));
  assertSettledPartialPublished(id, 'direct settlement');
  assert.deepEqual(verdictWrites(id), ['partial'], 'one verdict write, no transient Failed or Shipped');
});

test('unavailable asynchronous Git evidence at exit manufactures no Failed verdict', async () => {
  const id = insertRunningRow();
  const commit = agentCommitAndPush();
  recordIntegration(id, commit);
  recordAgentReport(id, 'Partial');
  const { observation, settled } = await processExit(id, commit, { remote: 'unreachable' });
  assert.equal(observation.publicationConfirmed, null);
  assert.equal(settled.rejected, false, JSON.stringify(settled.reason));
  const row = rowNow(id);
  assert.notEqual(row.verdict, 'failed');
  assert.notEqual(row.verdict, 'shipped');
  assert.equal(row.verdict, 'integrated_not_published');
  const reason = reasonOf(id);
  assert.equal(reason.state, 'INTEGRATED_NOT_PUBLISHED');
  assert.equal(reason.evidence.completionFacts.published, 'unknown');
  assert.equal(reason.evidence.completionFacts.verification, 'unverified', 'absent post-publish assertions neither pass nor fail');
  assert.ok(!verdictWrites(id).includes('failed'));
});

test('the authority grades unknown publication as doubt and keeps negatives and the agent Failed as Failed', () => {
  const row = (reportStatus = null) => ({ report_status: reportStatus, expected_outcome: 'commit', metadata: null });
  const facts = (published, integrated = 'yes', committed = true) => ({ published, integrated, committed });
  assert.equal(queue.completionVerdictFromFacts(row('Partial'), facts('unknown')), 'integrated_not_published');
  assert.equal(queue.completionVerdictFromFacts(row(), facts('unknown', 'unknown')), 'evidence_incomplete');
  assert.equal(queue.completionVerdictFromFacts(row('Failed'), facts('unknown')), 'failed', "the agent's own Failed stands");
  assert.equal(queue.completionVerdictFromFacts(row('Shipped'), facts('no')), 'failed', 'an observed negative stays Failed');
  assert.equal(queue.completionVerdictFromFacts(row('Shipped'), facts('unknown', 'no')), 'failed');
  assert.equal(queue.completionVerdictFromFacts(row('Shipped'), facts('unknown', 'unknown', false)), 'failed', 'no commit is not doubt');
  assert.equal(queue.completionVerdictFromFacts(row('Partial'), facts('yes')), 'partial');
  assert.equal(queue.completionVerdictFromFacts(row('Failed'), facts('yes')), 'failed');
  assert.equal(queue.completionVerdictFromFacts(row(), facts('yes')), 'shipped');
});

test('Git verified no-work-product cannot become a committed completion fact', () => {
  const id = insertRunningRow();
  db.prepare('UPDATE prompts SET reported_commit_hash = ? WHERE id = ?').run(baselineCommit, id);
  const noWork = { queueRowId: id, integrated: 'no', provenance: { reason: 'no-work-product', commit: null } };
  const settled = queue.beginCompletionFinalization(id, {
    processEnded: true, attributedCommit: baselineCommit, runTruth: noWork,
    expectedOwnerPid: 41331, observedVerdict: 'shipped',
  });
  assert.equal(settled.rejected, false, JSON.stringify(settled.reason));
  const reason = reasonOf(id);
  assert.equal(reason.evidence.runTruth.provenance.reason, 'no-work-product');
  assert.equal(reason.evidence.commit, null);
  assert.equal(reason.evidence.completionFacts.committed, false);
  assert.notEqual(rowNow(id).verdict, 'shipped');
});

test('publication initially unknown and later confirmed adds evidence without upgrading Partial to Shipped', async () => {
  const id = insertRunningRow();
  const commit = agentCommitAndPush();
  recordIntegration(id, commit);
  recordAgentReport(id, 'Partial');
  await processExit(id, commit, { remote: 'unreachable' });
  assert.equal(rowNow(id).verdict, 'integrated_not_published');
  assert.ok(queue.getCommittedLocalUnpushedRows('fixture').some(candidate => candidate.id === id), 'the recheck picks up the doubt state');
  const first = await publicationRecheck(id, commit);
  assert.equal(first.proven, true);
  assert.equal(first.settled.rejected, false, JSON.stringify(first.settled.reason));
  assertSettledPartialPublished(id, 'after recheck');
  const second = await publicationRecheck(id, commit);
  assert.equal(second.settled.changed, false, 'a repeat confirmation writes nothing');
  assert.equal(rowNow(id).verdict, 'partial');
  assert.ok(!verdictWrites(id).includes('shipped'));
  assert.ok(!verdictWrites(id).includes('failed'));
});

test('a successful plain-worktree fallback retires its active launch-failure metadata', () => {
  const id = insertRunningRow();
  saveFallbackDiagnostic(id);
  queue.mergeMetadata(id, { title: 'kept' });
  assert.equal(metadataOf(id).launchPreparation.fallback, true);
  assert.equal(registerPlainWorktree(id).changed, true);
  const metadata = metadataOf(id);
  for (const field of ['launchPreparation', 'fallback_reason', 'fallback_stage']) {
    assert.equal(metadata[field], undefined, `${field} retired`);
  }
  assert.equal(metadata.title, 'kept', 'unrelated metadata survives');
  assert.equal(metadata.worktreeRunIsolation.dependencyMode, 'install');
  assert.equal(registerPlainWorktree(id).changed, false, 'idempotent');
});

test('a real pre-registration failure remains visible after unrelated provisioning cleanup', () => {
  const id = insertRunningRow();
  const failure = {
    stage: 'agent-harness', reason: 'Setup Required: OpenCode has no stored authentication for openai.',
    fallback: false, registered: false,
    operatorMessage: { whatHappened: 'The launch stopped before an agent process was registered.', actionRequired: true, action: { label: 'Inspect the named launch stage' }, severity: 'warning' },
  };
  queue.mergeMetadata(id, { launchPreparation: failure, worktreeIsolationApprovalLoop: { count: 1 } });
  clearRowProvisioningFailure(db, { id });
  const metadata = metadataOf(id);
  assert.deepEqual(metadata.launchPreparation, failure);
  assert.equal(metadata.worktreeIsolationApprovalLoop, undefined);
});

test('completion-log projection reflects the settled Partial row and chooses no verdict of its own', async () => {
  const id = insertRunningRow();
  const commit = agentCommitAndPush();
  recordIntegration(id, commit);
  recordAgentReport(id, 'Partial');
  await processExit(id, commit);
  const row = rowNow(id);
  const projected = deriveCompletionLogWriteVerdict({ queueRowId: id, row, agentStatus: 'Shipped' });
  assert.equal(projected.status, 'partial', JSON.stringify(projected));
  assert.notEqual(projected.finalState, 'SHIPPED');
  assert.equal(row.verdict, 'partial', 'projection never rewrites the row');
});

// Stress: the verdict-authority class has recurred across #7136, #7220, #7416,
// and #7826. Every interleaving must reach one stable terminal result and never
// expose a contradictory transient terminal verdict.
const INTERLEAVINGS = [
  { name: 'report, then push visible, exit confirms', steps: ['fallback', 'registered', 'integration', 'report', 'push', 'exit', 'recheck'] },
  { name: 'push visible before the report', steps: ['fallback', 'registered', 'push', 'integration', 'report', 'exit', 'recheck'] },
  { name: 'exit before publication is observable, recheck confirms', steps: ['fallback', 'registered', 'integration', 'report', 'exit', 'push', 'recheck'] },
  { name: 'integration before registration cleanup, publication late', steps: ['fallback', 'integration', 'registered', 'report', 'exit', 'push', 'recheck'] },
];

for (let round = 1; round <= 3; round += 1) {
  for (const interleaving of INTERLEAVINGS) {
    test(`stress round ${round}: ${interleaving.name}`, async () => {
      const id = insertRunningRow();
      const commit = agentCommitAndPush({ push: false });
      let pushed = false;
      let exited = false;
      const observed = [];
      for (const step of interleaving.steps) {
        if (step === 'fallback') saveFallbackDiagnostic(id);
        if (step === 'registered') registerPlainWorktree(id);
        if (step === 'integration') {
          recordIntegration(id, commit);
          // Every sweep tick while the owner lives is refused.
          assert.equal(liveIntegrationObservation(id).reason, 'finalization-boundary-not-reached');
        }
        if (step === 'report') recordAgentReport(id, 'Partial');
        if (step === 'push') { git(checkout, ['push', 'origin', 'master']); pushed = true; }
        if (step === 'exit') {
          const { settled } = await processExit(id, commit, { remote: pushed ? 'origin' : 'unreachable' });
          assert.equal(settled.rejected, false, `${step}: ${settled.reason}`);
          exited = true;
        }
        if (step === 'recheck') await publicationRecheck(id, commit);
        const row = rowNow(id);
        if (!exited) {
          assert.equal(row.verdict, null, `${step}: no terminal verdict before process exit`);
          assert.equal(row.status, 'running', step);
        }
        observed.push(row.verdict);
      }
      for (const verdict of observed.filter(Boolean)) {
        assert.ok(['partial', 'integrated_not_published'].includes(verdict), `no contradictory transient verdict: ${observed.join(' → ')}`);
      }
      const writes = verdictWrites(id);
      assert.ok(!writes.some(verdict => ['failed', 'shipped'].includes(verdict)), `verdict writes: ${writes.join(' → ')}`);
      assert.equal(writes.filter(verdict => verdict === 'partial').length, 1, `one Partial write: ${writes.join(' → ')}`);
      assertSettledPartialPublished(id, interleaving.name);
      const metadata = metadataOf(id);
      assert.equal(metadata.launchPreparation, undefined, 'resolved fallback is not active state');
      assert.equal(metadata.fallback_reason, undefined);
      // Stable across a reload and a later recheck cycle.
      const again = await publicationRecheck(id, commit);
      assert.equal(again.settled?.changed, false);
      assert.equal(rowNow(id).verdict, 'partial');
    });
  }
}
