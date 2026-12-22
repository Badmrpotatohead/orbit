import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { inspectVerifiedDeadOwnerRunBranch } from '../src/run-branch-reconciler.js';

const execFileAsync = promisify(execFile);
const scratchRoot = resolve('.orbit/tmp');

// Every queue scenario runs the production queue writer inside Electron's Node
// against an isolated ORBIT_CONFIG_DIR. A second runQueueScript against the
// same directory is a genuine restart: new process, same SQLite file.
async function runQueueScript(configDir, source) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const pushReconciliationUrl = new URL('../src/push-reconciliation.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    const pushReconciliation = await import(${JSON.stringify(pushReconciliationUrl)});
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

function publishedTruth(rowId, commit) {
  return {
    queueRowId: rowId,
    project: 'orbit',
    integrated: 'yes',
    provenance: { source: 'test-publication', commit, publication: { verdict: 'shipped' } },
  };
}

// Shared fixture: the same INSERT the shipped #7130 suite used, so every
// scenario below starts from a running row with owner identity and a
// reported/verified commit pair.
const INSERT_RUNNING_ROW = `
  const insert = (number, cancelled = 0, extra = {}) => {
    const id = Number(db.prepare(\`INSERT INTO prompts
      (project, content, status, prompt_number, started_at, expected_outcome, owner_pid, owner_session_id, launch_attempt_id, reported_commit_hash, commit_verified_hash, cancelled_by_user)
      VALUES ('orbit', 'authority fixture', 'running', ?, CURRENT_TIMESTAMP, 'commit', 41130, ?, ?, ?, ?, ?)\`)
      .run(number, \`orbit--q\${number}\`, \`attempt-\${number}\`, 'a'.repeat(40), 'b'.repeat(40), cancelled).lastInsertRowid);
    for (const [column, value] of Object.entries(extra)) {
      db.prepare(\`UPDATE prompts SET \${column} = ? WHERE id = ?\`).run(value, id);
    }
    return id;
  };
`;

const authoritativeConfirmation = (commit) => `({
  confirmed: true,
  remoteRef: 'refs/remotes/origin/master',
  checkedAt: new Date().toISOString(),
  publishState: { state: 'SHIPPED', commit: ${JSON.stringify(commit)}, upstream: { ref: 'refs/remotes/origin/master', remote: 'origin', fetchOk: true, containsCommit: true } },
  publicationVerdict: {
    verdict: 'shipped', confirmed: true, candidateCommit: ${JSON.stringify(commit)},
    evidence: { ancestryResult: { authoritative: { outcome: 'ancestor' } } },
  },
})`;


test('ended-run authority releases capacity, persists unresolved facts, and converges after restart/publication', async () => {
  const configDir = join(scratchRoot, `completion-authority-7130-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const first = await runQueueScript(configDir, `
      const db = queue.getDb();
      ${INSERT_RUNNING_ROW}
      const unknown = insert('7130');
      const rejected = insert('7130a');
      db.prepare("UPDATE prompts SET report_seen_at = CURRENT_TIMESTAMP, report_status = 'Partial', report_summary = 'Captured before the deferred write was rejected' WHERE id = ?").run(rejected);
      const localOnly = insert('7130b');
      const failedVerification = insert('7130c');
      const cancelled = insert('7130d', 1);
      const unknownResult = queue.beginCompletionFinalization(unknown, {
        processEnded: true,
        attributedCommit: 'b'.repeat(40),
        expectedOwnerPid: 41130,
        expectedOwnerSessionId: 'orbit--q7130',
        expectedLaunchAttemptId: 'attempt-7130',
      });
      const duplicate = queue.beginCompletionFinalization(unknown, { processEnded: true, attributedCommit: 'b'.repeat(40) });
      const rejectedResult = queue.beginCompletionFinalization(rejected, {
        processEnded: true,
        attributedCommit: 'b'.repeat(40),
        runTruth: (${publishedTruth.toString()})(rejected, 'b'.repeat(40)),
        source: 'git_truth_reconciler',
      });
      const localResult = queue.beginCompletionFinalization(localOnly, {
        processEnded: true,
        attributedCommit: 'b'.repeat(40),
        runTruth: {
          queueRowId: localOnly, project: 'orbit', integrated: 'no',
          provenance: { publication: { evidence: { ancestryResult: { local: { outcome: 'ancestor' } } } } },
        },
      });
      const failedResult = queue.beginCompletionFinalization(failedVerification, {
        processEnded: true,
        attributedCommit: 'b'.repeat(40),
        runTruth: (${publishedTruth.toString()})(failedVerification, 'b'.repeat(40)),
        completionEvidence: { verification: 'failed' },
      });
      const cancelledResult = queue.beginCompletionFinalization(cancelled, {
        processEnded: true,
        attributedCommit: 'b'.repeat(40),
      });
      process.stdout.write(JSON.stringify({
        ids: { unknown, rejected, localOnly, failedVerification, cancelled },
        unknownResult, duplicate, rejectedResult, localResult, failedResult, cancelledResult,
        publicationCandidates: queue.getCommittedLocalUnpushedRows('orbit').map(row => row.id),
        pendingStates: pushReconciliation.REMOTE_VERIFICATION_PENDING_STATES,
        rows: db.prepare('SELECT id, status, verdict, owner_pid, owner_session_id, reported_commit_hash, commit_verified_hash, terminal_reason FROM prompts ORDER BY id').all(),
      }));
    `);

    const byId = new Map(first.rows.map(row => [row.id, row]));
    for (const key of ['unknown', 'rejected', 'localOnly', 'failedVerification']) {
      const row = byId.get(first.ids[key]);
      assert.notEqual(row.status, 'running');
      assert.equal(row.owner_pid, null);
      assert.equal(row.owner_session_id, null);
    }
    assert.equal(byId.get(first.ids.unknown).status, 'evidence_incomplete');
    assert.equal(JSON.parse(byId.get(first.ids.unknown).terminal_reason).evidence.completionFacts.committed, true);
    assert.equal(first.duplicate.reason, 'terminal-verdict-already-published');
    assert.equal(byId.get(first.ids.rejected).status, 'evidence_incomplete', 'a rejected stronger write closes explicitly as unresolved');
    assert.equal(byId.get(first.ids.localOnly).status, 'integrated_not_published');
    // Finding 2 (#7136): the outcome the authority emits is the outcome the
    // existing publication recovery selects and treats as pending.
    const localReason = JSON.parse(byId.get(first.ids.localOnly).terminal_reason);
    assert.equal(localReason.state, 'INTEGRATED_NOT_PUBLISHED');
    assert.ok(first.publicationCandidates.includes(first.ids.localOnly), 'locally integrated unpublished run must be selected by publication recovery');
    assert.ok(first.pendingStates.includes('INTEGRATED_NOT_PUBLISHED'), 'publication recovery must treat the outcome as pending');
    assert.equal(localReason.evidence.canonicalVerdict.commitEvidence.hash, 'b'.repeat(40), 'local canonical proof is recorded for the publish-state writer');
    // #7826 grades from two facts only — the agent's report and publication —
    // so an unreported, published run is Shipped. The failed verification is
    // still recorded as a durable fact on the terminal record (#7136).
    assert.equal(byId.get(first.ids.failedVerification).status, 'completed');
    const failedReason = JSON.parse(byId.get(first.ids.failedVerification).terminal_reason);
    assert.equal(failedReason.evidence.completionFacts.verification, 'failed');
    assert.equal(failedReason.evidence.completionFacts.published, 'yes');
    assert.equal(first.cancelledResult.reason, 'already-terminal');
    assert.equal(byId.get(first.ids.cancelled).status, 'running', 'user cancellation semantics remain untouched');

    // Restart, then refresh EVERY row — including the failed-verification row,
    // with positive publication evidence for the SAME commit and no new
    // verification result (Finding 1, #7136).
    const second = await runQueueScript(configDir, `
      const db = queue.getDb();
      const ids = ${JSON.stringify(first.ids)};
      const update = id => queue.beginCompletionFinalization(id, {
        processEnded: true,
        attributedCommit: id === ids.failedVerification ? 'b'.repeat(40) : 'c'.repeat(40),
        runTruth: (${publishedTruth.toString()})(id, id === ids.failedVerification ? 'b'.repeat(40) : 'c'.repeat(40)),
      });
      const results = [update(ids.unknown), update(ids.unknown), update(ids.rejected), update(ids.localOnly), update(ids.failedVerification), update(ids.failedVerification)];
      const rows = db.prepare('SELECT id, status, verdict, reported_commit_hash, commit_verified_hash, integrated_commit_hash, terminal_reason FROM prompts ORDER BY id').all();
      const history = Object.fromEntries(Object.values(ids).map(id => [id, queue.getVerdictHistoryForRow(id)]));
      process.stdout.write(JSON.stringify({ results, rows, history }));
    `);
    const restarted = new Map(second.rows.map(row => [row.id, row]));
    // Publication resolves each doubt state to the agent's word (#7826): the
    // rejected row captured a durable Partial report, and publication never
    // upgrades an agent-reported Partial to Shipped (#7849).
    const expectedAfterPublication = { unknown: 'shipped', rejected: 'partial', localOnly: 'shipped' };
    for (const key of ['unknown', 'rejected', 'localOnly']) {
      const row = restarted.get(first.ids[key]);
      assert.equal(row.verdict, expectedAfterPublication[key], `${key} settles to the agent's word`);
      assert.equal(row.status, expectedAfterPublication[key] === 'shipped' ? 'completed' : 'partial');
      assert.equal(row.reported_commit_hash, 'a'.repeat(40));
      assert.equal(row.commit_verified_hash, 'b'.repeat(40));
      assert.equal(second.history[first.ids[key]].filter(item => item.eventType === 'completion_log_correction').length, 1);
    }
    const failedRow = restarted.get(first.ids.failedVerification);
    assert.equal(failedRow.status, 'completed', 'a repeated publication refresh leaves the settled grade alone');
    assert.equal(failedRow.verdict, 'shipped');
    const refreshedFacts = JSON.parse(failedRow.terminal_reason).evidence.completionFacts;
    assert.equal(refreshedFacts.verification, 'failed');
    assert.equal(refreshedFacts.published, 'yes', 'the publication fact is still recorded on the failed row');
    assert.equal(second.history[first.ids.failedVerification].filter(item => item.eventType === 'completion_log_correction').length, 0);
    assert.ok(
      ['terminal-verdict-already-published', 'correction-reason-required'].includes(second.results[1].reason),
      `a repeated callback on a settled row publishes nothing: ${second.results[1].reason}`,
    );
    assert.equal(second.results[1].changed, false);
  } finally {
    // Windows can briefly hold the SQLite files of the just-exited child
    // processes (EBUSY); retry the scratch cleanup instead of failing on it.
    await rm(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('failed verification is resolved only by affirmative verification evidence', async () => {
  const configDir = join(scratchRoot, `completion-authority-7136-verify-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const out = await runQueueScript(configDir, `
      const db = queue.getDb();
      ${INSERT_RUNNING_ROW}
      const explicit = insert('7136a');
      const assertionBased = insert('7136b');
      // The isolated config dir has no project root, so no worker key can be
      // derived here; the remote-reverification lane's stale-key guard is
      // sidestepped with a different (allowed) correction reason so this test
      // exercises the verification fact merge, not that guard.
      const settle = (id, completionEvidence, precomputedGitEvidence = null) => queue.beginCompletionFinalization(id, {
        processEnded: true, attributedCommit: 'b'.repeat(40), correctionReason: 'late_commit_attribution',
        runTruth: (${publishedTruth.toString()})(id, 'b'.repeat(40)), completionEvidence, precomputedGitEvidence,
      });
      settle(explicit, { verification: 'failed' });
      settle(assertionBased, null, { key: 'stale', postPublishAssertions: { passed: false } });
      const explicitAfterAssertion = settle(explicit, null, { key: 'stale', postPublishAssertions: { passed: true } });
      const assertionAfterAssertion = settle(assertionBased, null, { key: 'stale', postPublishAssertions: { passed: true } });
      const explicitAfterExplicit = settle(explicit, { verification: 'passed' });
      const status = id => db.prepare('SELECT status, verdict, terminal_reason FROM prompts WHERE id = ?').get(id);
      process.stdout.write(JSON.stringify({
        explicit: status(explicit), assertionBased: status(assertionBased),
        explicitAfterAssertion: explicitAfterAssertion.reason, assertionAfterAssertion: assertionAfterAssertion.reason, explicitAfterExplicit: explicitAfterExplicit.reason,
      }));
    `);
    assert.equal(out.assertionBased.status, 'completed', 'a passing assertion resolves an assertion-based verification failure');
    assert.equal(out.explicit.status, 'completed', 'an explicit passed result resolves an explicit failure');
    assert.equal(out.explicitAfterAssertion, 'terminal-verdict-already-published', 'a passing assertion does not resolve an explicitly reported failure');
  } finally {
    // Windows can briefly hold the SQLite files of the just-exited child
    // processes (EBUSY); retry the scratch cleanup instead of failing on it.
    await rm(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('overlapping asynchronous recovery callbacks from separate processes converge without duplicate corrections', async () => {
  const configDir = join(scratchRoot, `completion-authority-7136-overlap-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const seeded = await runQueueScript(configDir, `
      const db = queue.getDb();
      ${INSERT_RUNNING_ROW}
      const id = insert('7136c');
      queue.beginCompletionFinalization(id, { processEnded: true, attributedCommit: 'b'.repeat(40) });
      process.stdout.write(JSON.stringify({ id, status: db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status }));
    `);
    assert.equal(seeded.status, 'evidence_incomplete');
    const refresh = (label) => runQueueScript(configDir, `
      const db = queue.getDb();
      const results = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        results.push(queue.beginCompletionFinalization(${seeded.id}, {
          processEnded: true, attributedCommit: 'c'.repeat(40),
          runTruth: (${publishedTruth.toString()})(${seeded.id}, 'c'.repeat(40)),
        }).reason);
        await new Promise(resolveTick => setTimeout(resolveTick, 5));
      }
      process.stdout.write(JSON.stringify({ label: ${JSON.stringify(label)}, results,
        history: queue.getVerdictHistoryForRow(${seeded.id}).filter(item => item.eventType === 'completion_log_correction').length,
        row: db.prepare('SELECT status, verdict FROM prompts WHERE id = ?').get(${seeded.id}) }));
    `);
    // Two independent Orbit-style processes race the same row through the same
    // SQLite file; this is real interleaving, not Promise.all over sync calls.
    const [left, right] = await Promise.all([refresh('left'), refresh('right')]);
    const changed = [...left.results, ...right.results].filter(reason => reason === 'ended-run-completed');
    assert.equal(changed.length, 1, `exactly one callback publishes the outcome: ${JSON.stringify({ left: left.results, right: right.results })}`);
    assert.equal(left.row.status, 'completed');
    assert.equal(right.row.status, 'completed');
    assert.equal(Math.max(left.history, right.history), 1, 'one correction, however many callbacks observed it');
  } finally {
    // Windows can briefly hold the SQLite files of the just-exited child
    // processes (EBUSY); retry the scratch cleanup instead of failing on it.
    await rm(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// #7240 — two tests stood here. Both drove the deleted per-row decision layer
// (`applyRemoteVerification`) and its derived-doubt promotion rules directly.
// Publication recovery is now ONE periodic ancestry recheck that submits the
// AGENT'S WORD through applyCanonicalVerdict, and a derived partial/failed is
// no longer promoted to shipped by a landed commit at all — a landed commit is
// delivery, not acceptance. The surviving behaviour (integrated_not_published
// advances to shipped once the upstream confirms; a reported or verified
// failure never does; the row then leaves the candidate set; a repeat
// confirmation writes nothing) is asserted end-to-end against a real
// repository and a real database in tests/publication-settlement-7220.test.mjs
// and tests/settlement-one-path-7240.test.mjs.

test('integration settlers, evidence triage, and integration retry submit facts to the authority instead of verdicts', async () => {
  const configDir = join(scratchRoot, `completion-authority-7136-observers-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const out = await runQueueScript(configDir, `
      const db = queue.getDb();
      ${INSERT_RUNNING_ROW}
      // #7849 — integration observed while the owner lives is a fact, not a
      // settlement. Even naming the row's own integrated commit, the authority
      // refuses to end a run whose process has not exited.
      const liveIntegrated = insert('7136e', 0, { integrated_commit_hash: 'd'.repeat(40), run_commit_hash: 'b'.repeat(40), integration_method: 'merge', integration_push_state: 'pushed', push_confirmed_at: new Date().toISOString() });
      const boundaryRefused = queue.beginCompletionFinalization(liveIntegrated, {
        attributedCommit: 'b'.repeat(40), observedVerdict: 'shipped', source: 'integration_evidence',
        completionEvidence: { integrationCommit: 'd'.repeat(40), integrationState: 'integrated' },
      });
      // Evidence auto-triage: resolve_shipped and mark_failed decisions.
      const triageShipped = insert('7136h');
      const triageFailed = insert('7136i');
      for (const id of [triageShipped, triageFailed]) queue.beginCompletionFinalization(id, { processEnded: true, attributedCommit: 'b'.repeat(40) });
      const triageShippedResult = queue.beginCompletionFinalization(triageShipped, {
        processEnded: true, attributedCommit: 'b'.repeat(40), observedVerdict: 'shipped', source: 'git_commit',
        completionEvidence: { writer: 'evidence-incomplete-auto-triage', commit: 'b'.repeat(40), tier: 1, canonicalVerdict: { terminalState: 'SHIPPED', commitEvidence: { hash: 'b'.repeat(40), attributed: true, reachable: true } } },
        terminalReason: { state: 'SHIPPED', headline: 'Auto-resolved shipped', evidence: { commit: 'b'.repeat(40) } }, correctionReason: 'late_commit_attribution',
      });
      const triageFailedResult = queue.beginCompletionFinalization(triageFailed, {
        processEnded: true, observedVerdict: 'failed', source: 'classifier', error: 'reported files never changed',
        // Exactly what _publishTierOneTriageDecision submits for mark_failed:
        // since #7849 unknown publication grades as doubt, so triage's
        // refutation travels as the negative publication observation it is.
        completionEvidence: { writer: 'evidence-incomplete-auto-triage', tier: 1, reason: 'reported files never changed', publicationConfirmed: false },
        terminalReason: { state: 'FAILED', headline: 'reported files never changed', evidence: { tier: 1 } }, correctionReason: 'evidence_incomplete_triage',
      });
      // Retryable integration recovery: a blocked row whose integration later
      // lands, first without and then with confirmed publication. The row
      // carries a placeholder grade: an agent-reported Partial blocked row is
      // settled by the same-verdict integration settlement instead, and
      // publication never upgrades an agent's Partial to Shipped (#7849).
      const blocked = insert('7136j', 0, { status: 'finalizing_blocked', verdict: 'evidence_incomplete', run_commit_hash: 'b'.repeat(40),
        terminal_reason: JSON.stringify({ state: 'RUN_BRANCH_CONFLICT', headline: 'blocked', evidence: {} }), verdict_evidence: JSON.stringify({ source: 'evidence_timeout', evidence: {} }) });
      db.prepare("UPDATE prompts SET integrated_commit_hash = ?, integration_method = 'merge' WHERE id = ?").run('d'.repeat(40), blocked);
      const retrySettle = (publicationConfirmed) => queue.beginCompletionFinalization(blocked, {
        processEnded: true, attributedCommit: 'b'.repeat(40), observedVerdict: 'shipped', source: 'integration_evidence', correctionReason: 'blocked_integration_resolved',
        completionEvidence: { writer: 'retryable-integration-recovery', integrationCommit: 'd'.repeat(40), integrationState: 'integrated', publicationConfirmed, publicationRequired: true },
        terminalReason: { state: 'SHIPPED', headline: 'Integrated', evidence: { integratedCanonical: true } },
      });
      // An unconfirmed push is unknown publication (#7849): the recovery
      // submits null, reserving false for an authoritative remote negative.
      const retryUnpublished = retrySettle(null).reason;
      const retryUnpublishedRow = db.prepare('SELECT status, verdict, owner_pid FROM prompts WHERE id = ?').get(blocked);
      const retryPublished = queue.beginCompletionFinalization(blocked, {
        processEnded: true, attributedCommit: 'b'.repeat(40), observedVerdict: 'shipped', source: 'git_commit', correctionReason: 'remote_reverification',
        runTruth: (${publishedTruth.toString()})(blocked, 'b'.repeat(40)),
        completionEvidence: { writer: 'remote-publication-recovery', commit: 'b'.repeat(40), remoteReverification: true, publicationConfirmed: true },
      }).reason;
      const status = id => db.prepare('SELECT status, verdict, owner_pid, terminal_reason FROM prompts WHERE id = ?').get(id);
      process.stdout.write(JSON.stringify({ boundaryRefused: boundaryRefused.reason,
        rows: { liveIntegrated: status(liveIntegrated), triageShipped: status(triageShipped), triageFailed: status(triageFailed), blocked: status(blocked) },
        triageShippedResult: triageShippedResult.reason, triageFailedResult: triageFailedResult.reason, retryUnpublished, retryUnpublishedRow, retryPublished }));
    `);
    assert.equal(out.boundaryRefused, 'finalization-boundary-not-reached', 'integration alone never ends a live run');
    assert.equal(out.rows.liveIntegrated.status, 'running');
    assert.equal(out.rows.liveIntegrated.verdict, null);
    assert.equal(out.rows.liveIntegrated.owner_pid, 41130, 'the live owner keeps its capacity');
    assert.equal(out.triageShippedResult, 'ended-run-completed');
    assert.equal(out.rows.triageShipped.status, 'completed');
    assert.equal(out.triageFailedResult, 'ended-run-completed');
    assert.equal(out.rows.triageFailed.status, 'failed');
    assert.equal(out.retryUnpublished, 'ended-run-completed');
    assert.equal(out.retryUnpublishedRow.status, 'integrated_not_published', 'integration without confirmed publication is recorded as exactly that');
    assert.equal(out.retryPublished, 'ended-run-completed', 'a later publication confirmation still advances a corrected row');
    assert.deepEqual({ status: out.rows.blocked.status, verdict: out.rows.blocked.verdict }, { status: 'completed', verdict: 'shipped' });
  } finally {
    // Windows can briefly hold the SQLite files of the just-exited child
    // processes (EBUSY); retry the scratch cleanup instead of failing on it.
    await rm(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function git(repo, args) {
  return execFileSync('git', ['-c', 'core.hooksPath=.disabled-hooks', ...args], {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
  }).trim().toLowerCase();
}

async function rewrittenFixture(canonicalPrompt) {
  const repo = await mkdtemp(join(scratchRoot, `completion-rewrite-7130-`));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'test@orbit.local']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'core.hooksPath', '.disabled-hooks']);
  await writeFile(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-qm', 'base']);
  const baseline = git(repo, ['rev-parse', 'head']);
  git(repo, ['switch', '-qc', 'run/q7130']);
  await writeFile(join(repo, 'work.txt'), 'attributable work\n');
  git(repo, ['add', '--', 'work.txt']);
  git(repo, ['commit', '-qm', '[Orbit] Prompt #7130 — reported work']);
  const reported = git(repo, ['rev-parse', 'head']);
  git(repo, ['switch', '-q', 'master']);
  git(repo, ['cherry-pick', '-n', reported]);
  git(repo, ['commit', '-qm', `[Orbit] Prompt #${canonicalPrompt} — rewritten work`]);
  const verified = git(repo, ['rev-parse', 'head']);
  git(repo, ['branch', '-D', 'run/q7130']);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, authoritative_prompt_number TEXT,
    content TEXT, metadata TEXT, status TEXT, verdict TEXT, terminal_reason TEXT,
    reported_commit_hash TEXT, commit_verified_hash TEXT, run_commit_hash TEXT,
    integrated_commit_hash TEXT, integration_base_hash TEXT, initial_head TEXT
  )`);
  const metadata = JSON.stringify({});
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, content, metadata, status,
    reported_commit_hash, commit_verified_hash, run_commit_hash, integration_base_hash, initial_head)
    VALUES (7130, 'fixture', '7130', 'rewrite fixture', ?, 'evidence_incomplete', ?, ?, ?, ?, ?)`)
    .run(metadata, reported, verified, reported, baseline, baseline);
  return { repo, db, reported, verified };
}

test('rewritten published commits require row ownership, prompt identity, patch lineage, and canonical ancestry', async t => {
  const attributable = await rewrittenFixture('7130');
  const unrelated = await rewrittenFixture('9999');
  t.after(async () => {
    attributable.db.close();
    unrelated.db.close();
    await rm(attributable.repo, { recursive: true, force: true });
    await rm(unrelated.repo, { recursive: true, force: true });
  });
  const accepted = inspectVerifiedDeadOwnerRunBranch({
    projectSlug: 'fixture',
    project: { path: attributable.repo, canonicalBranch: 'master' },
    db: attributable.db,
    row: attributable.db.prepare('SELECT * FROM prompts WHERE id = 7130').get(),
    ownerProcessGone: true,
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.alreadyLanded, true);
  assert.equal(accepted.implementationCommit, attributable.reported);
  assert.equal(accepted.integrationCommit, attributable.verified);
  assert.equal(accepted.attributionProof.kind, 'verified-rewrite');
  assert.equal(accepted.attributionProof.ownershipBasis, 'row-run-commit');

  const refused = inspectVerifiedDeadOwnerRunBranch({
    projectSlug: 'fixture',
    project: { path: unrelated.repo, canonicalBranch: 'master' },
    db: unrelated.db,
    row: unrelated.db.prepare('SELECT * FROM prompts WHERE id = 7130').get(),
    ownerProcessGone: true,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'reported-verified-hash-mismatch');
  assert.equal(refused.attributionChecks.stablePatchLineage, true, 'patch equivalence exists but is insufficient by itself');
  assert.equal(refused.attributionChecks.verifiedPromptTag, false);
});

test('process-exit, recovery, sweep, triage, and publication callers contain no parallel terminal writer', async () => {
  const [server, recovery] = await Promise.all([
    readFile(resolve('src/server.js'), 'utf8'),
    readFile(resolve('src/worktree-recovery-spine.js'), 'utf8'),
  ]);
  const slice = (from, to) => {
    const start = server.indexOf(from);
    const end = server.indexOf(to, start + 1);
    assert.ok(start >= 0 && end > start, `slice ${from} .. ${to}`);
    return server.slice(start, end);
  };
  const lanes = {
    processExit: slice('async function handleProcessExit', 'async function _handleProcessExitUnsafe'),
    startup: slice('const _exitInvariantRows', 'const _startupRecovery'),
    deferred: slice('async function _recordDeferredPublicationOutcome', 'async function _publishVerifiedAgentFinalization'),
    resultFileFailure: slice('function _terminalizeUnverifiedResultFile', 'async function _terminalizeValidatedResultFile'),
    commitlessRestart: slice('function _finalizeFromExplicitCommitlessAgentReportEvidence', 'async function _finalizeFromAuthoritativeNoChangeEvidence'),
    noChangeRestart: slice('async function _finalizeFromAuthoritativeNoChangeEvidence', 'async function _collectCanonicalSettlementCandidate'),
    // #7136 — the automatic writers the independent verification found
    // outside the authority. (#7849 deleted the stalled sweep's live
    // integration settler; it is asserted separately below.)
    // #7240 — `setRemoteReverifiedShippedVerdict` is deleted; the one periodic
    // ancestry recheck IS the publication recovery lane now.
    remotePublicationRecovery: slice('async function reconcileCommittedLocalUnpushedRows', 'function scheduleCommittedLocalUnpushedReconciliation'),
    evidenceTriage: slice('function _publishTierOneTriageDecision', 'async function _runEvidenceIncompleteAutoTriage'),
    retryableIntegration: slice('const _runRetryableIntegrationSweep', 'const _requestRetryableIntegrationSweep'),
  };
  for (const [lane, source] of Object.entries(lanes)) {
    assert.match(source, /queueBeginCompletionFinalization/, `${lane} routes through the ended-run authority`);
    assert.doesNotMatch(source, /queueSetVerdict\(|_settleProcessExitInvariantFailure/, `${lane} publishes no verdict of its own`);
  }
  assert.match(lanes.remotePublicationRecovery, /publicationConfirmed: true/);
  // #7849 — the stalled sweep observes integration on a live row and defers;
  // it writes no verdict and retires no wrapper because integration appeared.
  const stalledSweep = slice('async function sweepStalledRunningRows', 'const resultPath = _runningRowResultFilePath(row)');
  assert.doesNotMatch(stalledSweep, /queueBeginCompletionFinalization|stalled-sweep-integration-settler|integrationSettledWhileLive|observedVerdict/);
  assert.doesNotMatch(stalledSweep, /_child?.kill/);
  assert.match(stalledSweep, /verdict deferred to process-exit authority/);
  // #7319a deleted the PTY turn-idle settler (`_armTurnIdle` and the Stage C2
  // idle detector) outright; the stalled sweep's twin must stay gone.
  assert.doesNotMatch(server, /function _armTurnIdle\(|Stage C2 item 3:/, 'no turn-idle settler exists');
  assert.match(recovery, /completeEndedRun/);
  assert.doesNotMatch(recovery, /await setVerdict\(row\.id/);
  await assert.rejects(readFile(resolve('src/process-exit-invariant-settlement.js'), 'utf8'), { code: 'ENOENT' });
});
