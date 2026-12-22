// Prompt #7220 — publication settlement finishes: it refreshes, it retires.
//
// Three defects live here, all in the same loop:
//
//   1. A row already SHIPPED whose terminal reason still said "not published"
//      had its remote confirmation DROPPED every cycle as a lower-precedence
//      git_commit verdict. The state never refreshed, the row never left the
//      recovery candidate set, and the only durable trace was another
//      verdict_precedence_drop history row.
//   2. `applyRemoteVerification` read the agent's REPORT (`report_status`) as a
//      competing verdict, so live row q11688 / #7212 — verdict
//      integrated_not_published, report "Partial" — was `blocked` forever and
//      never reached the completion authority at all.
//
// #7240 rewrote this file against the SIMPLER rules that replaced those layers.
// `applyRemoteVerification` and the per-row `canonical-verdict-git-evidence`
// worker request are deleted; the follow-up now reads the agent's word off the
// row and submits it. Precedence is three rules — manual outranks everything,
// a same-verdict write is a publication state refresh, and a write that would
// change the agent's word is refused — so `evidence_incomplete` and
// `integrated_not_published` are the only verdicts a later write may resolve.
// The #7220 intent is unchanged and still asserted here: an agent-reported
// Partial/Failed is honoured and never becomes shipped, and identical evidence
// is idempotent.
//   3. Nothing retired a satisfied row: the candidate query selects on the
//      terminal-reason state text alone, so a confirmed row came back on every
//      sweep and paid for the same Git observations again.
//
// Real temporary repository, real temporary Orbit database, no mocked Git.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { git as sanitizedGit } from './helpers/git.mjs';
import { dependencyOutcomeFingerprint } from '../src/prompt-outcome-row.js';

const testDir = join(tmpdir(), `orbit-7220-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
const noHooks = join(testDir, 'no-hooks');
mkdirSync(noHooks, { recursive: true });
function git(cwd, args) {
  return sanitizedGit(cwd, ['-c', `core.hooksPath=${noHooks}`, ...args], { MEMTRACE_PRECOMMIT: 'off' });
}

// ── A real repository published to a real bare origin. Both fixture commits
//    are ancestors of origin/master, exactly like #7212 (72fb57e67) and
//    #7213 (8c2515ff1) against 1bc5cc300.
const origin = join(testDir, 'origin.git');
const seed = join(testDir, 'seed');
const checkout = join(testDir, 'checkout');
mkdirSync(seed, { recursive: true });
git(testDir, ['init', '--bare', '-b', 'master', origin]);
git(seed, ['init', '-b', 'master']);
git(seed, ['config', 'user.name', 'Orbit Test']);
git(seed, ['config', 'user.email', 'orbit@example.test']);
git(seed, ['config', 'core.hooksPath', noHooks]);
writeFileSync(join(seed, 'base.txt'), 'base');
git(seed, ['add', '.']);
git(seed, ['commit', '-m', '[Fixture] base']);
git(seed, ['remote', 'add', 'origin', origin]);
git(seed, ['push', '-u', 'origin', 'master']);
writeFileSync(join(seed, 'delivered.txt'), 'delivered');
git(seed, ['add', '.']);
git(seed, ['commit', '-m', '[Fixture] delivered']);
git(seed, ['push', 'origin', 'master']);
git(testDir, ['clone', '-b', 'master', origin, checkout]);
git(checkout, ['config', 'user.name', 'Orbit Test']);
git(checkout, ['config', 'user.email', 'orbit@example.test']);
git(checkout, ['config', 'core.hooksPath', noHooks]);
git(checkout, ['fetch', 'origin', '--prune']);
const publishedCommit = git(checkout, ['rev-parse', 'HEAD']);
const baselineCommit = git(checkout, ['rev-parse', 'HEAD~1']);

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
  publicationAlreadySettled,
  authoritativeRemoteProofForCommit,
} = await import('../src/push-reconciliation.js');

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best-effort */ }
});

// ── Row shapes ──────────────────────────────────────────────────────────────

function integratedNotPublishedReason(commit) {
  // Byte-shape of the live q11688 / q11689 terminal_reason.
  return {
    state: 'INTEGRATED_NOT_PUBLISHED',
    headline: 'Committed work is integrated locally; publication is not confirmed',
    evidence: {
      canonicalVerdict: {
        terminalState: 'INTEGRATED_NOT_PUBLISHED',
        publishState: 'PUSH_UNKNOWN',
        commitEvidence: { attributed: true, reachable: true, hash: commit },
      },
      writer: 'stalled-sweep-integration-settler',
      integratedCommit: commit,
      attributedCommit: commit,
      integrationMethod: 'commits_already_reachable',
      integrationCommit: commit,
      integrationState: 'integrated',
      publish: null,
      source: 'process-exit-attribution',
      reportedCommit: commit.slice(0, 9),
      verifiedCommit: commit,
      commit,
      runTruth: null,
      completionFacts: {
        processEnded: false, committed: true, integrated: 'yes', published: 'unknown',
        verification: 'unverified', verificationBasis: null, settledWhileLive: true,
      },
    },
  };
}

function shippedButUnpublishedReason(commit, state = 'INTEGRATED_NOT_PUBLISHED') {
  return {
    state,
    headline: 'Shipped; publication could not be observed',
    evidence: {
      canonicalVerdict: {
        terminalState: state,
        publishState: 'PUSH_UNKNOWN',
        commitEvidence: { attributed: true, reachable: true, hash: commit },
      },
      source: 'integration_evidence',
      commit,
      completionFacts: {
        processEnded: true, committed: true, integrated: 'yes', published: 'unknown',
        verification: 'unverified', verificationBasis: null,
      },
    },
  };
}

let nextRowId = 720_000;
function insertRow({
  commit = publishedCommit,
  status,
  verdict,
  verdictSource = 'inferred',
  verdictSourceCanonical = 'integration_evidence',
  verdictRank = 44,
  reportStatus = null,
  terminalReason = null,
  verdictEvidence = null,
} = {}) {
  const id = ++nextRowId;
  const number = String(id);
  db.prepare(`
    INSERT INTO prompts (id, project, content, status, prompt_number, authoritative_prompt_number,
                         started_at, created_at, initial_head, reported_commit_hash, commit_verified_hash,
                         integrated_commit_hash, verdict, verdict_source, verdict_source_canonical,
                         verdict_rank, verdict_evidence, report_status, terminal_reason, launch_attempt_id,
                         expected_outcome, metadata, verdict_write_seq)
    VALUES (?, 'fixture', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'attempt-1', 'commit', '{}', 1)
  `).run(
    id, `[Orbit] Prompt #${number} — fixture row`, status, number, number,
    '2026-09-06T10:00:00.000Z', '2026-09-06T10:00:00.000Z', baselineCommit,
    commit ? commit.slice(0, 9) : null, commit, commit,
    verdict, verdictSource, verdictSourceCanonical, verdictRank,
    verdictEvidence == null ? null : JSON.stringify(verdictEvidence),
    reportStatus,
    terminalReason ? JSON.stringify(terminalReason) : null,
  );
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}

function historyFor(id) {
  return db.prepare(`
    SELECT event_type, old_verdict, new_verdict, correction_reason, message
      FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id
  `).all(id);
}

function rowNow(id) {
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}

function terminalState(row) {
  try { return JSON.parse(row.terminal_reason).state; } catch { return null; }
}

function publishStateOf(row) {
  try { return JSON.parse(row.terminal_reason).evidence.canonicalVerdict.publishState; } catch { return null; }
}

// ── The shared publication observation, in the shape #7188's resolver returns ──

function sharedConfirmation(commit, { confirmed = true } = {}) {
  const publishState = {
    state: confirmed ? 'SHIPPED' : 'REMOTE_STATUS_UNKNOWN',
    commit,
    upstream: {
      ref: 'refs/remotes/origin/master',
      remote: 'origin',
      branch: 'master',
      containsCommit: confirmed,
      fetchOk: true,
    },
  };
  return {
    confirmed,
    commit,
    reason: publishState.state,
    branch: 'master',
    upstream: 'refs/remotes/origin/master',
    remoteRef: 'refs/remotes/origin/master',
    remote: 'origin',
    checkedAt: '2026-09-06T13:00:00.000Z',
    publishState,
    publicationVerdict: {
      verdict: confirmed ? 'shipped' : 'indeterminate',
      confirmed,
      candidateCommit: commit,
      evidence: { ancestryResult: { authoritative: { outcome: confirmed ? 'ancestor' : 'unknown' } } },
    },
  };
}

function refreshedConfirmation(commit, { source, fetchedAt, entryCount }) {
  const confirmation = sharedConfirmation(commit);
  confirmation.publishState.upstream = {
    ...confirmation.publishState.upstream,
    fetchedAt,
    lastSuccessfulCheckAt: fetchedAt,
    policy: { refreshIntervalMs: 30_000 },
  };
  confirmation.publishState.source = source;
  confirmation.publishState.authoritativePublication = {
    candidateCommit: commit,
    evidence: {
      localCanonicalOid: commit,
      dirtyState: { dirty: entryCount > 0, entryCount },
    },
  };
  confirmation.checkedAt = fetchedAt;
  return confirmation;
}

// The finalization request the remote-publication recovery submits, verbatim
// from setRemoteReverifiedShippedVerdict (server.js).
function remoteReverificationFinalization(row, commit, confirmation, settlementVerdict = 'shipped') {
  const honoursAgentReport = settlementVerdict !== 'shipped';
  const canonicalVerdict = {
    terminalState: honoursAgentReport ? settlementVerdict.toUpperCase() : 'SHIPPED',
    publishState: 'PUSHED',
    commitEvidence: { attributed: true, reachable: true, hash: commit },
  };
  const evidence = {
    commit,
    remoteReverification: true,
    publish: confirmation.publishState,
    canonicalVerdict,
    ...(honoursAgentReport ? { agentReportedSettlementVerdict: settlementVerdict } : {}),
  };
  return {
    processEnded: true,
    attributedCommit: commit,
    observedVerdict: settlementVerdict,
    source: 'git_commit',
    correctionReason: 'remote_reverification',
    error: null,
    runTruth: {
      queueRowId: row.id,
      project: row.project,
      integrated: 'yes',
      provenance: { source: 'remote-reverification', commit, publication: null },
    },
    completionEvidence: {
      ...evidence,
      writer: 'remote-publication-recovery',
      commit,
      remoteReverification: true,
      publicationConfirmed: true,
    },
    terminalReason: {
      state: honoursAgentReport ? settlementVerdict.toUpperCase() : 'SHIPPED',
      headline: honoursAgentReport
        ? `Publication of ${commit.slice(0, 12)} confirmed on refs/remotes/origin/master; the agent-reported verdict stands`
        : `Publication of ${commit.slice(0, 12)} confirmed on refs/remotes/origin/master`,
      evidence: { ...evidence, remoteRef: 'refs/remotes/origin/master' },
    },
  };
}

function settleThroughRemoteReverification(
  row,
  commit,
  confirmation = sharedConfirmation(publishedCommit),
  settlementVerdict = 'shipped',
) {
  const finalization = remoteReverificationFinalization(row, commit, confirmation, settlementVerdict);
  return queue.beginCompletionFinalization(row.id, {
    ...finalization,
    publicationConfirmation: confirmation,
  });
}

// The whole follow-up step for one row, exactly as src/server.js's
// `reconcileCommittedLocalUnpushedRows` now runs it: prove the ancestry from
// the shared observation, then submit the AGENT'S WORD (falling back to
// shipped only when the agent gave no partial/failed report).
function runOneReconciliationCycle(row, commit = publishedCommit, confirmation = sharedConfirmation(publishedCommit)) {
  const live = rowNow(row.id);
  const proven = confirmation?.confirmed === true
    && authoritativeRemoteProofForCommit(confirmation, commit);
  const settlementVerdict = agentReportedSettlementVerdict(live) || 'shipped';
  const decision = {
    action: proven ? 'publish-confirmed' : 'skipped',
    settlementVerdict: proven ? settlementVerdict : null,
  };
  if (!proven) return { decision, settled: null };
  const settled = settleThroughRemoteReverification(live, commit, confirmation, settlementVerdict);
  return { decision, settled };
}

// ────────────────────────────────────────────────────────────────────────────
// 1. Shipped-from-integration_evidence + remote confirmation of the SAME commit
// ────────────────────────────────────────────────────────────────────────────
test('a shipped row whose terminal state still says unpublished accepts the confirmation as a state-only refresh', () => {
  const row = insertRow({
    status: 'completed',
    verdict: 'shipped',
    reportStatus: 'shipped',
    verdictSourceCanonical: 'integration_evidence',
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: shippedButUnpublishedReason(publishedCommit),
  });

  const confirmation = sharedConfirmation(publishedCommit);
  const settled = settleThroughRemoteReverification(row, publishedCommit, confirmation);
  assert.equal(settled.changed, true, 'the confirmation is accepted, not dropped');

  const after = rowNow(row.id);
  // The verdict and the authority behind it are untouched.
  assert.equal(after.verdict, 'shipped');
  assert.equal(after.status, 'completed');
  assert.equal(after.verdict_source_canonical, 'integration_evidence', 'a state refresh does not hand provenance to git_commit');
  assert.equal(after.verdict_rank, row.verdict_rank);
  assert.equal(after.verdict_source, row.verdict_source);
  // The terminal state and the publish state DID advance.
  assert.equal(terminalState(after), 'SHIPPED');
  assert.equal(publishStateOf(after), 'PUSHED');
  assert.equal(after.integration_push_state, 'pushed');
  assert.equal(after.push_confirmed_at, confirmation.checkedAt,
    'the canonical settlement write records the exact remote confirmation');

  const history = historyFor(row.id);
  assert.equal(history.length, 1, 'exactly one history event');
  assert.equal(history[0].event_type, 'verdict_authority_promotion');
  assert.equal(JSON.parse(history[0].message).reason, 'terminal-state-refreshed-from-fresh-evidence');
  assert.ok(!history.some(e => e.event_type === 'verdict_precedence_drop'), 'no precedence drop is recorded');

  // Identical evidence a second time is a no-op: no write, no history.
  const again = settleThroughRemoteReverification(rowNow(row.id), publishedCommit);
  assert.equal(again.changed, false);
  assert.equal(again.factsRecorded, false);
  assert.equal(historyFor(row.id).length, 1, 'the repeat appends nothing');
  assert.equal(rowNow(row.id).verdict_write_seq, after.verdict_write_seq, 'the repeat does not bump the write sequence');
});

test('settled dependency identity ignores periodic and direct-push publication evidence rewrites', () => {
  const row = insertRow({
    status: 'completed',
    verdict: 'shipped',
    reportStatus: 'shipped',
    verdictSourceCanonical: 'integration_evidence',
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: shippedButUnpublishedReason(publishedCommit),
  });
  const periodic = refreshedConfirmation(publishedCommit, {
    source: 'periodic',
    fetchedAt: 'initial-observation',
    entryCount: 0,
  });
  assert.equal(settleThroughRemoteReverification(row, publishedCommit, periodic).changed, true);
  const settledFingerprint = dependencyOutcomeFingerprint([rowNow(row.id)]);

  for (const rewrite of [
    {
      writer: 'publication-recheck',
      confirmation: refreshedConfirmation(publishedCommit, {
        source: 'periodic',
        fetchedAt: 'periodic-refresh',
        entryCount: 1,
      }),
    },
    {
      writer: 'settlement-publication-refresh',
      confirmation: refreshedConfirmation(publishedCommit, {
        source: 'view',
        fetchedAt: 'direct-push-refresh',
        entryCount: 2,
      }),
    },
  ]) {
    const written = queue.setCanonicalPublishState(row.id, {
      publishState: 'PUSHED',
      publishEvidence: {
        ...rewrite.confirmation.publishState,
        writer: rewrite.writer,
      },
    });
    assert.equal(written.changed, true, `${rewrite.writer} must exercise the settled-row publish-state writer`);
    const refreshedReason = JSON.parse(rowNow(row.id).terminal_reason);
    const refreshedPublish = refreshedReason.evidence.publish;
    assert.equal(refreshedPublish.upstream.fetchedAt, rewrite.confirmation.publishState.upstream.fetchedAt);
    assert.equal(refreshedPublish.upstream.lastSuccessfulCheckAt,
      rewrite.confirmation.publishState.upstream.lastSuccessfulCheckAt);
    assert.equal(refreshedPublish.upstream.policy.refreshIntervalMs, 30_000);
    assert.equal(refreshedPublish.source, rewrite.confirmation.publishState.source);
    assert.equal(refreshedPublish.authoritativePublication.evidence.localCanonicalOid, publishedCommit);
    assert.deepEqual(refreshedPublish.authoritativePublication.evidence.dirtyState,
      rewrite.confirmation.publishState.authoritativePublication.evidence.dirtyState);
    assert.equal(refreshedPublish.writer, rewrite.writer);
    assert.equal(
      dependencyOutcomeFingerprint([rowNow(row.id)]),
      settledFingerprint,
      `${rewrite.writer} refreshed only terminal-reason evidence`,
    );
  }
});

test('a confirmation naming a DIFFERENT commit than the shipped record is still dropped', () => {
  const row = insertRow({
    status: 'completed',
    verdict: 'shipped',
    reportStatus: 'shipped',
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: shippedButUnpublishedReason(publishedCommit),
  });
  const settled = settleThroughRemoteReverification(row, baselineCommit, sharedConfirmation(baselineCommit));
  assert.equal(settled.changed, false, 'a different commit is not a refresh of this record');
  assert.equal(publishStateOf(rowNow(row.id)), 'PUSH_UNKNOWN');
});

// ────────────────────────────────────────────────────────────────────────────
// 2 & 3. Protected records
// ────────────────────────────────────────────────────────────────────────────
test('a failed row is still protected from a remote confirmation', () => {
  const row = insertRow({
    status: 'failed',
    verdict: 'failed',
    reportStatus: 'Failed',
    verdictSourceCanonical: 'agent_report',
    verdictEvidence: { source: 'agent_report', evidence: { commit: publishedCommit } },
    terminalReason: {
      state: 'FAILED',
      headline: 'Verification failed; committed work is recorded',
      evidence: {
        verificationFailed: true,
        commit: publishedCommit,
        completionFacts: { processEnded: true, committed: true, integrated: 'yes', published: 'unknown', verification: 'failed', verificationBasis: 'explicit' },
      },
    },
  });
  settleThroughRemoteReverification(row, publishedCommit);
  const after = rowNow(row.id);
  assert.equal(after.verdict, 'failed', 'a reported failure is never promoted by a commit existing');
  assert.equal(after.status, 'failed');
  assert.ok(!historyFor(row.id).some(e => e.new_verdict === 'shipped'), 'nothing wrote shipped');

  // And a full follow-up cycle over the same row still leaves it failed:
  // `failed` is the agent's word, and only a manual override replaces it.
  runOneReconciliationCycle(after);
  assert.equal(rowNow(row.id).verdict, 'failed');

  // A failed row parked in a publication-doubt state with a RECORDED
  // verification failure is the case the guard actually has to catch.
  const failedWhileUnpublished = insertRow({
    status: 'failed',
    verdict: 'failed',
    reportStatus: 'Failed',
    verdictEvidence: { source: 'agent_report', evidence: { commit: publishedCommit } },
    terminalReason: {
      state: 'INTEGRATED_NOT_PUBLISHED',
      headline: 'reported failure with integrated work',
      evidence: {
        canonicalVerdict: { terminalState: 'INTEGRATED_NOT_PUBLISHED', publishState: 'PUSH_UNKNOWN', commitEvidence: { attributed: true, reachable: true, hash: publishedCommit } },
        commit: publishedCommit,
        verificationFailed: true,
      },
    },
  });
  const { decision } = runOneReconciliationCycle(failedWhileUnpublished);
  assert.equal(decision.settlementVerdict, 'failed', 'the agent word decides; publication only records delivery');
  assert.equal(rowNow(failedWhileUnpublished.id).verdict, 'failed', 'a recorded verification failure is never promoted');
  assert.ok(!historyFor(failedWhileUnpublished.id).some(e => e.new_verdict === 'shipped'));
});

test('a manual verdict is still protected from a remote confirmation', () => {
  const row = insertRow({
    status: 'partial',
    verdict: 'partial',
    reportStatus: 'Partial',
    verdictSource: 'manual',
    verdictSourceCanonical: 'manual',
    verdictRank: 0,
    verdictEvidence: { source: 'manual', evidence: { commit: publishedCommit, actor: 'dashboard-operator' } },
    terminalReason: {
      state: 'INTEGRATED_NOT_PUBLISHED',
      headline: 'Operator marked this partial',
      evidence: {
        canonicalVerdict: { terminalState: 'INTEGRATED_NOT_PUBLISHED', publishState: 'PUSH_UNKNOWN', commitEvidence: { attributed: true, reachable: true, hash: publishedCommit } },
        commit: publishedCommit,
      },
    },
  });
  settleThroughRemoteReverification(row, publishedCommit);
  const after = rowNow(row.id);
  assert.equal(after.verdict, 'partial', 'a deliberate manual verdict survives');
  assert.equal(after.verdict_source, 'manual');

  // A whole follow-up cycle cannot touch it either: manual outranks everything.
  runOneReconciliationCycle(after);
  assert.equal(rowNow(row.id).verdict, 'partial', 'a manual verdict never yields to reverification');
  assert.equal(rowNow(row.id).verdict_source, 'manual');
});

// ────────────────────────────────────────────────────────────────────────────
// 4. The pre-existing promotion paths still work
// ────────────────────────────────────────────────────────────────────────────
test('integrated_not_published reaches shipped; a partial is never promoted by a landed commit', () => {
  // `integrated_not_published` is a PLACEHOLDER for "reported shipped,
  // publication unproven", so proving publication resolves it.
  const placeholder = insertRow({
    status: 'integrated_not_published',
    verdict: 'integrated_not_published',
    reportStatus: null,
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: {
      state: 'INTEGRATED_NOT_PUBLISHED',
      headline: 'derived publication doubt',
      evidence: {
        canonicalVerdict: { terminalState: 'INTEGRATED_NOT_PUBLISHED', publishState: 'PUSH_UNKNOWN', commitEvidence: { attributed: true, reachable: true, hash: publishedCommit } },
        commit: publishedCommit,
        completionFacts: { processEnded: true, committed: true, integrated: 'yes', published: 'unknown', verification: 'unverified' },
      },
    },
  });
  assert.equal(settleThroughRemoteReverification(placeholder, publishedCommit).changed, true);
  const resolved = rowNow(placeholder.id);
  assert.equal(resolved.verdict, 'shipped');
  assert.equal(resolved.status, 'completed');
  assert.equal(terminalState(resolved), 'SHIPPED');
  assert.ok(historyFor(placeholder.id).some(e => e.correction_reason === 'remote_reverification'));

  // #7240 — `partial` is a GRADE, not a placeholder. A landed commit never
  // promotes it, whatever terminal state the row is parked in.
  const graded = insertRow({
    status: 'partial',
    verdict: 'partial',
    reportStatus: null,
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: {
      state: 'WORK_NOT_INTEGRATED',
      headline: 'derived publication doubt',
      evidence: {
        canonicalVerdict: { terminalState: 'WORK_NOT_INTEGRATED', publishState: 'PUSH_UNKNOWN', commitEvidence: { attributed: true, reachable: true, hash: publishedCommit } },
        commit: publishedCommit,
      },
    },
  });
  const refused = settleThroughRemoteReverification(graded, publishedCommit);
  assert.equal(refused.changed, false, 'the promotion is refused');
  assert.equal(rowNow(graded.id).verdict, 'partial', 'a landed commit is delivery, not acceptance');
  assert.equal(rowNow(graded.id).status, 'partial');
  // The only trace is the refusal itself, and it names why.
  const gradedHistory = historyFor(graded.id);
  assert.equal(gradedHistory.length, 1, 'one event: the refusal');
  assert.equal(JSON.parse(gradedHistory[0].message).reason, 'agent-word-is-final');
});

// ────────────────────────────────────────────────────────────────────────────
// 5. Retirement from the recovery candidate set
// ────────────────────────────────────────────────────────────────────────────
test('a settled row leaves the reverification candidate set on the next cycle', () => {
  const legacy = insertRow({
    status: 'completed',
    verdict: 'shipped',
    reportStatus: 'shipped',
    terminalReason: null,
  });
  assert.ok(queue.getCommittedLocalUnpushedRows('fixture', 200)
    .some(candidate => candidate.id === legacy.id),
  'a pre-atomic settlement with an integrated commit and no confirmation is backfilled');

  const row = insertRow({
    status: 'integrated_not_published',
    verdict: 'integrated_not_published',
    reportStatus: null,
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: integratedNotPublishedReason(publishedCommit),
  });

  // The candidate query — and the sweep's own eligibility pass — select it.
  const selects = () => queue.getCommittedLocalUnpushedRows('fixture', 200)
    .filter(candidate => !publicationAlreadySettled(candidate, candidate.terminal_reason))
    .some(candidate => candidate.id === row.id);
  assert.equal(selects(), true, 'an unconfirmed row is a candidate');

  assert.equal(settleThroughRemoteReverification(row, publishedCommit).changed, true);
  assert.equal(selects(), false, 'a confirmed row is retired');
  assert.equal(publicationAlreadySettled(rowNow(row.id), rowNow(row.id).terminal_reason), true);

  // A row whose verdict the guard preserves still retires, because the
  // publication we DID prove is recorded on it.
  const preserved = insertRow({
    status: 'failed',
    verdict: 'failed',
    reportStatus: 'Failed',
    verdictEvidence: { source: 'agent_report', evidence: { commit: publishedCommit } },
    terminalReason: {
      state: 'INTEGRATED_NOT_PUBLISHED',
      headline: 'reported failure with integrated work',
      evidence: {
        canonicalVerdict: { terminalState: 'INTEGRATED_NOT_PUBLISHED', publishState: 'PUSH_UNKNOWN', commitEvidence: { attributed: true, reachable: true, hash: publishedCommit } },
        commit: publishedCommit,
        verificationFailed: true,
      },
    },
  });
  const preservedSelects = () => queue.getCommittedLocalUnpushedRows('fixture', 200)
    .filter(candidate => !publicationAlreadySettled(candidate, candidate.terminal_reason))
    .some(candidate => candidate.id === preserved.id);
  assert.equal(preservedSelects(), true);
  // What the sweep's `blocked` branch now does.
  queue.setCanonicalPublishState(preserved.id, {
    publishState: 'PUSHED',
    publishEvidence: sharedConfirmation(publishedCommit).publishState,
  });
  assert.equal(rowNow(preserved.id).verdict, 'failed', 'the preserved verdict is untouched');
  assert.equal(preservedSelects(), false, 'a preserved-verdict row retires once publication is recorded');
});

test('the shared observation is sufficient evidence, so no per-row Git worker job is needed', () => {
  const confirmation = sharedConfirmation(publishedCommit);
  assert.equal(authoritativeRemoteProofForCommit(confirmation, publishedCommit), true);
  assert.equal(authoritativeRemoteProofForCommit(confirmation, baselineCommit), false);
  assert.equal(authoritativeRemoteProofForCommit(sharedConfirmation(publishedCommit, { confirmed: false }), publishedCommit), false);

  // #7240 — there is no per-row worker job left to be sufficient FOR: the
  // shared observation is submitted directly.
  const row = insertRow({
    status: 'integrated_not_published',
    verdict: 'integrated_not_published',
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: integratedNotPublishedReason(publishedCommit),
  });
  assert.equal(settleThroughRemoteReverification(row, publishedCommit).changed, true);
});

// ────────────────────────────────────────────────────────────────────────────
// 6. The live rows: q11688 / #7212 and q11689 / #7213
// ────────────────────────────────────────────────────────────────────────────
test('#7212 (q11688): integrated_not_published next to an agent report of "Partial" settles AS partial', () => {
  // The live column state: verdict + status integrated_not_published from
  // integration_evidence, report_status "Partial", commit an ancestor of the
  // canonical remote ref. BEFORE #7220 the reconciler answered `blocked` here
  // and the row was re-examined on every sweep, forever. It now settles — but
  // publication is delivery, not acceptance: the agent said Partial, so the row
  // becomes partial-and-published, never shipped.
  const row = insertRow({
    status: 'integrated_not_published',
    verdict: 'integrated_not_published',
    reportStatus: 'Partial',
    verdictSource: 'inferred',
    verdictSourceCanonical: 'integration_evidence',
    verdictRank: 44,
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: integratedNotPublishedReason(publishedCommit),
  });

  const { decision, settled } = runOneReconciliationCycle(row);
  assert.equal(decision.action, 'publish-confirmed', 'the agent REPORT no longer blocks a publication-doubt verdict');
  assert.equal(decision.settlementVerdict, 'partial', 'and it does not become a delivery either');
  assert.equal(settled.changed, true);

  const after = rowNow(row.id);
  assert.equal(after.verdict, 'partial', 'the agent-reported verdict is honoured');
  assert.equal(after.status, 'partial');
  assert.equal(terminalState(after), 'PARTIAL', 'the terminal state leaves the pending-publication vocabulary');
  assert.equal(publishStateOf(after), 'PUSHED', 'and the publication question is answered durably');
  // #11210: the verdict never overwrites the agent's own word.
  assert.equal(after.report_status, 'Partial', 'the agent report survives byte-for-byte');

  const history = historyFor(row.id);
  assert.equal(history.length, 1, 'exactly one history event');
  assert.equal(history[0].new_verdict, 'partial');
  assert.match(history[0].message, /Publication of [0-9a-f]{12} was confirmed/);
  assert.match(history[0].message, /agent-reported 'partial' verdict was honoured/);
  assert.ok(!history.some(e => e.new_verdict === 'shipped'), 'nothing wrote shipped');

  // It retires: publication is settled, and the next cycle does not select it.
  assert.equal(publicationAlreadySettled(after, after.terminal_reason), true, 'and the row retires');
  const stillACandidate = queue.getCommittedLocalUnpushedRows('fixture', 200)
    .filter(candidate => !publicationAlreadySettled(candidate, candidate.terminal_reason))
    .some(candidate => candidate.id === row.id);
  assert.equal(stillACandidate, false, 'it leaves the reverification candidate set');

  // Identical evidence a second time is a no-op: no write, no second history row.
  const again = settleThroughRemoteReverification(rowNow(row.id), publishedCommit, sharedConfirmation(publishedCommit), 'partial');
  assert.equal(again.changed, false);
  assert.equal(again.factsRecorded, false);
  assert.equal(historyFor(row.id).length, 1, 'the repeat appends nothing');
  assert.equal(rowNow(row.id).verdict, 'partial');
  assert.equal(rowNow(row.id).verdict_write_seq, after.verdict_write_seq, 'the repeat does not bump the write sequence');
});

test('an agent report of "Failed" beside publication doubt settles AS failed, published', () => {
  const row = insertRow({
    status: 'integrated_not_published',
    verdict: 'integrated_not_published',
    reportStatus: 'Failed',
    verdictSource: 'inferred',
    verdictSourceCanonical: 'integration_evidence',
    verdictRank: 44,
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: integratedNotPublishedReason(publishedCommit),
  });

  const { decision, settled } = runOneReconciliationCycle(row);
  assert.equal(decision.action, 'publish-confirmed');
  assert.equal(decision.settlementVerdict, 'failed');
  assert.equal(settled.changed, true);

  const after = rowNow(row.id);
  assert.equal(after.verdict, 'failed', 'a reported failure is never laundered into a delivery');
  assert.equal(after.status, 'failed');
  assert.equal(terminalState(after), 'FAILED');
  assert.equal(publishStateOf(after), 'PUSHED');
  assert.equal(after.report_status, 'Failed');
  assert.equal(historyFor(row.id).length, 1);
  assert.match(historyFor(row.id)[0].message, /agent-reported 'failed' verdict was honoured/);
  assert.equal(publicationAlreadySettled(after, after.terminal_reason), true);
});

test('a partial row demoted by WORK_NOT_INTEGRATED with a "Partial" report settles as partial, published', () => {
  const row = insertRow({
    status: 'partial',
    verdict: 'partial',
    reportStatus: 'Partial',
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: {
      state: 'WORK_NOT_INTEGRATED',
      headline: 'Committed work is not integrated on the canonical branch',
      evidence: {
        canonicalVerdict: { terminalState: 'WORK_NOT_INTEGRATED', publishState: 'PUSH_UNKNOWN', commitEvidence: { attributed: true, reachable: true, hash: publishedCommit } },
        commit: publishedCommit,
      },
    },
  });

  const { decision, settled } = runOneReconciliationCycle(row);
  assert.equal(decision.settlementVerdict, 'partial');
  assert.equal(settled.changed, true);
  const after = rowNow(row.id);
  assert.equal(after.verdict, 'partial');
  assert.equal(after.report_status, 'Partial');
  assert.equal(terminalState(after), 'PARTIAL');
  assert.equal(publishStateOf(after), 'PUSHED');
  assert.equal(publicationAlreadySettled(after, after.terminal_reason), true);
});

test('#7213 (q11689): integrated_not_published with a green report settles without a per-row worker job', () => {
  const row = insertRow({
    status: 'integrated_not_published',
    verdict: 'integrated_not_published',
    reportStatus: 'shipped',
    verdictSource: 'inferred',
    verdictSourceCanonical: 'integration_evidence',
    verdictRank: 44,
    verdictEvidence: { source: 'integration_evidence', evidence: { commit: publishedCommit } },
    terminalReason: integratedNotPublishedReason(publishedCommit),
  });
  const confirmation = sharedConfirmation(publishedCommit);

  const { decision, settled } = runOneReconciliationCycle(row, publishedCommit, confirmation);
  assert.equal(decision.action, 'publish-confirmed');
  assert.equal(decision.settlementVerdict, 'shipped', 'a green report keeps the promotion-to-shipped behaviour');

  assert.equal(settled.changed, true);
  const after = rowNow(row.id);
  assert.equal(after.verdict, 'shipped');
  assert.equal(after.status, 'completed');
  assert.equal(terminalState(after), 'SHIPPED');
  assert.equal(publishStateOf(after), 'PUSHED');
  assert.equal(publicationAlreadySettled(after, after.terminal_reason), true);

  // Running the whole cycle again changes nothing and records nothing.
  const historyBefore = historyFor(row.id).length;
  const again = settleThroughRemoteReverification(rowNow(row.id), publishedCommit, confirmation);
  assert.equal(again.changed, false);
  assert.equal(historyFor(row.id).length, historyBefore);
});

// #7012 — both labels already said Shipped but the missing publication receipt
// left #615 waiting on #614. Same-state evidence must reach the existing writer.
test('same-state manual Shipped records its first exact publication receipt without changing authority', () => {
  const row = insertRow({ status: 'completed', verdict: 'shipped', reportStatus: 'Shipped',
    verdictSource: 'manual', verdictSourceCanonical: 'manual', verdictRank: 0,
    terminalReason: { state: 'SHIPPED', headline: 'Recovered', evidence: { commit: publishedCommit } },
    verdictEvidence: { source: 'manual', evidence: { commit: publishedCommit } },
  });
  db.prepare("UPDATE prompts SET integration_push_state='integrated-awaiting-push',push_error='stale unconfirmed publication' WHERE id=?").run(row.id);
  const beforeHistory = historyFor(row.id).length;
  const confirmation = sharedConfirmation(publishedCommit);
  const options = { source: 'manual', correctionReason: 'manual_override',
    terminalReason: JSON.parse(row.terminal_reason), evidence: { commit: publishedCommit, manualOverride: true },
    publicationConfirmation: confirmation };
  // Exercise the canonical writer that setVerdict delegates to after its
  // separate publication-authority admission (not configured by this fixture).
  const submit = () => queue.applyCanonicalVerdict(row.id, { ...options, verdict: 'shipped',
    evidence: { ...options.evidence, commitVerified: true } });
  const result = submit();
  assert.equal(result.changed, true, result.reason);
  const after = rowNow(row.id);
  assert.equal(after.integration_push_state, 'pushed');
  assert.equal(after.push_confirmed_at, confirmation.checkedAt);
  assert.equal(after.push_error, null);
  assert.equal(after.verdict_source, 'manual');
  assert.equal(after.verdict_rank, row.verdict_rank);
  assert.equal(historyFor(row.id).length, beforeHistory);
  assert.equal(submit().changed, false);
});
