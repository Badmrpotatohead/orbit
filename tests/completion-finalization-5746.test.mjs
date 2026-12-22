// ─── #6422 cleanup record (commit fabfc3fb3, "Delete finalize waiting states") ───
// #6422 deleted `setCompletionFinalizationScheduler` and
// `_armCompletionFinalizationDeadline` outright and retired the lifecycle states
// `finalizing`, `finalizing_blocked`, and `evidence_incomplete` (see
// RETIRED_LIFECYCLE_STATUSES in src/exit-attribution.js).
// `beginCompletionFinalization` now settles SYNCHRONOUSLY through
// applyCanonicalVerdict — there is no waiting window and no `timeoutMs`, and a
// no-commit exit settles straight to failed / ATTRIBUTION_NONE.
//
// Two tests were DELETED here rather than repaired:
//
//  1. 'deadline callback rechecks resolvable evidence before evidence-timeout
//     expiry' — it extracted src/server.js between the markers
//     '  function _armCompletionFinalizationDeadline(' and
//     '\n\n  queueSetCompletionFinalizationScheduler('. #6422 deleted BOTH
//     markers, so there is no deadline callback left to exercise and nothing to
//     rewrite it to: the waiting window it guarded no longer exists.
//
//  2. 'authoritative completion plus verified commit writes through a missing
//     push_result' — it relied on beginCompletionFinalization parking the row in
//     `finalizing` before the canonical write. Repaired, it would only re-prove
//     what tests/exit-attribution-queue.test.mjs's first test already covers (an
//     exit-attribution writer is exempt from the push-result gate and ships with
//     push_result untouched). Deleted rather than duplicated.
//
// Two more were REWRITTEN in place — see the notes on
// 'a non-exit-attribution writer is refused …' and
// 'dependency listener sees a synchronous shipped settlement …' below.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';
import { agentReportFromRow } from '../src/completion-report-ingestion.js';
import {
  COMPLETION_VERDICT_SOURCES,
  verdictFromAgentReport,
} from '../src/completion-verdict-authority.js';
import { isCommitlessExpectedOutcome } from '../src/pty-two-signal.js';
import { TERMINAL_STATES } from '../src/terminal-reason.js';

const execFileAsync = promisify(execFile);
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const releaseGateFixtureSource = readFileSync(
  new URL('./fixtures/release-gate-server.mjs', import.meta.url),
  'utf8',
);

async function runQueueScript(configDir, source) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

function sourceBetween(startMarker, endMarker) {
  const start = serverSource.indexOf(startMarker);
  const end = serverSource.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} must remain extractable`);
  return serverSource.slice(start, end);
}

function createDeadlineSettlementHarness({
  row,
  noChangeResult = { finalized: false, resolvableEvidence: false, reason: 'no-authoritative-no-change-evidence' },
  completionResult,
  reportResult = { finalized: false, resolvableEvidence: false, reason: 'no-explicit-commitless-agent-report' },
  gitResult,
}) {
  const settleSource = sourceBetween(
    '  async function _settleCompletionFinalizationDeadline(',
    '\n\n  async function _recoverFinalizingRows(',
  );
  let expireCalls = 0;
  const factory = new Function('deps', `
    const {
      acquirePromptFinalizationLock,
      _armEvidenceIncompleteRecheck, _clearCompletionFinalizationDeadline,
      _collectCanonicalSettlementCandidate, _repairMissingIntegratedPublicationOutcome,
      _scheduleProjectionRebuild,
      broadcastDeployEvent, queueGetById,
      queueBeginCompletionFinalization,
      queueExpireCompletionFinalization,
      queueRecordCompletionReconciliationEvaluation,
    } = deps;
    ${settleSource}
    return _settleCompletionFinalizationDeadline;
  `);
  const settle = factory({
    acquirePromptFinalizationLock: () => ({ release() {} }),
    async _collectCanonicalSettlementCandidate() {
      if (gitResult?.finalized) {
        return { verdict: 'shipped', source: 'git_commit', terminalReason: gitResult.reason };
      }
      if (noChangeResult?.finalized) {
        return { verdict: 'shipped', source: 'agent_report', terminalReason: noChangeResult.reason, clearCommitEvidence: true };
      }
      if (reportResult?.finalized) {
        return { verdict: 'shipped', source: 'agent_report', terminalReason: reportResult.reason, clearCommitEvidence: true };
      }
      return {
        verdict: 'evidence_incomplete', source: 'evidence_timeout', verdictSource: 'evidence_timeout',
        terminalReason: { state: 'EVIDENCE_INCOMPLETE', headline: 'Verification remains incomplete' },
      };
    },
    async _repairMissingIntegratedPublicationOutcome(current) {
      return { repaired: false, row: current, reason: 'not-integrated-awaiting-push' };
    },
    _armEvidenceIncompleteRecheck() {},
    _clearCompletionFinalizationDeadline() {},
    _scheduleProjectionRebuild() {},
    broadcastDeployEvent() {},
    queueExpireCompletionFinalization() {
      expireCalls += 1;
      row.status = 'evidence_incomplete';
      row.verdict = 'evidence_incomplete';
      return { changed: true, row: { ...row } };
    },
    queueRecordCompletionReconciliationEvaluation() {},
    queueBeginCompletionFinalization(id, options) {
      const verdict = options.observedVerdict;
      if (verdict === 'evidence_incomplete') expireCalls += 1;
      row.status = verdict === 'shipped' ? 'completed' : verdict;
      row.verdict = verdict;
      return { changed: true, row: { ...row } };
    },
    queueGetById: () => ({ ...row }),
  });
  return { expireCalls: () => expireCalls, settle };
}

test('restart settlement checks authoritative no-change evidence before legacy fallbacks', async () => {
  const row = {
    id: 10015,
    project: 'imagestudio',
    status: 'finalizing',
    verdict: null,
    commit_verified_hash: null,
  };
  const harness = createDeadlineSettlementHarness({
    row,
    noChangeResult: {
      finalized: true,
      resolvableEvidence: true,
      reason: { state: 'ALREADY_DONE' },
    },
    completionResult: { finalized: false, resolvableEvidence: false, reason: 'must-not-win' },
    gitResult: { finalized: false, resolvableEvidence: false, reason: 'must-not-win' },
  });

  const result = await harness.settle({
    queueRowId: row.id,
    project: row.project,
    expireIfUnresolved: true,
  });

  assert.equal(result.finalized, true);
  assert.equal(result.expired, false);
  assert.equal(harness.expireCalls(), 0);
  assert.equal(row.status, 'completed');
  assert.equal(row.verdict, 'shipped');
});

test('restart settlement publishes an explicit commitless Unchanged report before Git fallback', async () => {
  const row = {
    id: 10014,
    project: 'orbit',
    status: 'finalizing',
    verdict: null,
    commit_verified_hash: null,
  };
  const harness = createDeadlineSettlementHarness({
    row,
    completionResult: { finalized: false, resolvableEvidence: false, reason: 'no-run-bound-evidence' },
    reportResult: {
      finalized: true,
      resolvableEvidence: true,
      reason: { state: 'ALREADY_DONE' },
    },
    gitResult: { finalized: false, resolvableEvidence: false, reason: 'no-git-verified-commit' },
  });
  const result = await harness.settle({
    queueRowId: row.id,
    project: row.project,
    expireIfUnresolved: true,
  });
  assert.equal(result.finalized, true);
  assert.equal(result.expired, false);
  assert.equal(harness.expireCalls(), 0);
  assert.equal(row.status, 'completed');
  assert.equal(row.verdict, 'shipped');
});

test('explicit commitless agent-report recovery preserves the canonical report authority contract', () => {
  const recoverySource = sourceBetween(
    '  function _finalizeFromExplicitCommitlessAgentReportEvidence(',
    '\n\n  async function _settleCompletionFinalizationDeadline(',
  );
  assert.match(recoverySource, /report_status[\s\S]*unchanged/i);
  assert.match(recoverySource, /expectedOutcomeSource[\s\S]*!== 'explicit'/);
  assert.match(recoverySource, /verdictFromAgentReport\(report\)/);
  assert.match(recoverySource, /source:\s*COMPLETION_VERDICT_SOURCES\.AGENT_REPORT/);
  assert.match(recoverySource, /verdictSource:\s*COMPLETION_VERDICT_SOURCES\.COMPLETION_LOG/);
  assert.match(recoverySource, /queueBeginCompletionFinalization\(row\.id/);
  assert.match(recoverySource, /queueRecordCompletionReconciliationEvaluation/);
  assert.match(recoverySource, /TERMINAL_STATES\.ALREADY_DONE/);
});

test('explicit commitless agent-report recovery writes one canonical shipped verdict', () => {
  const recoverySource = sourceBetween(
    '  function _finalizeFromExplicitCommitlessAgentReportEvidence(',
    '\n\n  async function _settleCompletionFinalizationDeadline(',
  );
  const row = {
    id: 10013,
    project: 'orbit',
    status: 'finalizing',
    verdict: null,
    report_seen_at: '2026-07-27T00:00:00.000Z',
    report_status: 'Unchanged',
    report_summary: 'No repository changes were expected or produced.',
    reported_commit_hash: null,
    commit_verified_hash: null,
    expected_outcome: 'none',
    // queue.getById() returns parsed metadata, which is the production shape
    // consumed by restart settlement.
    metadata: { expectedOutcomeSource: 'explicit' },
  };
  let evaluation = null;
  let verdictWrite = null;
  const factory = new Function('deps', `
    const {
      COMPLETION_VERDICT_SOURCES, TERMINAL_STATES,
      _clearCompletionFinalizationDeadline, _scheduleProjectionRebuild,
      agentReportFromRow, broadcastDeployEvent, isCommitlessExpectedOutcome,
      log,
      queueGetById, queueRecordCompletionReconciliationEvaluation,
      queueBeginCompletionFinalization, verdictFromAgentReport,
    } = deps;
    ${recoverySource}
    return _finalizeFromExplicitCommitlessAgentReportEvidence;
  `);
  const recover = factory({
    COMPLETION_VERDICT_SOURCES,
    TERMINAL_STATES,
    _clearCompletionFinalizationDeadline() {},
    _scheduleProjectionRebuild() {},
    agentReportFromRow,
    broadcastDeployEvent() {},
    isCommitlessExpectedOutcome,
    log() {},
    queueGetById: () => ({ ...row }),
    queueRecordCompletionReconciliationEvaluation(id, detail) {
      evaluation = { id, detail };
    },
    queueBeginCompletionFinalization(id, options) {
      verdictWrite = { id, verdict: options.observedVerdict, options };
      row.status = 'completed';
      row.verdict = options.observedVerdict;
      return { changed: true, row: { ...row } };
    },
    verdictFromAgentReport,
  });

  const result = recover(row);
  assert.equal(result.finalized, true);
  assert.deepEqual(evaluation, {
    id: row.id,
    detail: { source: 'explicit-commitless-agent-report-reconciler' },
  });
  assert.equal(verdictWrite.verdict, 'shipped');
  assert.equal(verdictWrite.options.source, COMPLETION_VERDICT_SOURCES.AGENT_REPORT);
  assert.equal(verdictWrite.options.processEnded, true);
  assert.equal(verdictWrite.options.verdictSource, COMPLETION_VERDICT_SOURCES.COMPLETION_LOG);
  assert.equal(verdictWrite.options.terminalReason.state, TERMINAL_STATES.ALREADY_DONE);
});

test('restart liveness cannot revive a FINALIZING row from stale pre-exit stream activity', () => {
  const livenessSource = sourceBetween(
    '  function _lifecycleOwnerIsAlive(',
    '\n\n  async function _repairPoisonedGitIndex(',
  );
  assert.match(livenessSource, /last_stream_activity_at/);
  assert.match(
    livenessSource,
    /freshPtyActivity = String\(row\?\.status \|\| ''\)\.toLowerCase\(\) !== 'finalizing'/,
  );
});

test('restart crash observer reads the queue through a dedicated read-only connection', () => {
  assert.match(
    releaseGateFixtureSource,
    /new Database\([\s\S]*queue\.db[\s\S]*\{\s*readonly:\s*true,\s*fileMustExist:\s*true\s*\}/,
  );
  const observerStart = releaseGateFixtureSource.indexOf('if (crashFinalizingMarker) {');
  const observerEnd = releaseGateFixtureSource.indexOf('const stop = () => {', observerStart);
  assert.ok(observerStart >= 0 && observerEnd > observerStart);
  const observerSource = releaseGateFixtureSource.slice(observerStart, observerEnd);
  assert.doesNotMatch(observerSource, /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i);
  assert.match(observerSource, /SELECT \*/);
  assert.match(observerSource, /process\.exit\(86\)/);
});

test('deadline uses a git-verified commit when no completion entry is bindable', async () => {
  const row = {
    id: 10015,
    project: 'orbit',
    status: 'finalizing',
    verdict: null,
    commit_verified_hash: 'b'.repeat(40),
  };
  const harness = createDeadlineSettlementHarness({
    row,
    completionResult: { finalized: false, resolvableEvidence: false, reason: 'no-run-bound-evidence' },
    gitResult: { finalized: true, resolvableEvidence: true, reason: { state: 'SHIPPED' } },
  });
  const result = await harness.settle({
    queueRowId: row.id,
    project: row.project,
    expireIfUnresolved: true,
  });
  assert.equal(result.finalized, true);
  assert.equal(harness.expireCalls(), 0);
  assert.equal(row.status, 'completed');
});

test('deadline emits honest evidence-incomplete only when neither completion nor commit evidence exists', async () => {
  const row = {
    id: 10016,
    project: 'orbit',
    status: 'finalizing',
    verdict: null,
    commit_verified_hash: null,
  };
  const harness = createDeadlineSettlementHarness({
    row,
    completionResult: { finalized: false, resolvableEvidence: false, reason: 'no-run-bound-evidence' },
    gitResult: { finalized: false, resolvableEvidence: false, reason: 'no-git-verified-commit' },
  });
  const result = await harness.settle({
    queueRowId: row.id,
    project: row.project,
    expireIfUnresolved: true,
  });
  assert.equal(result.expired, true);
  assert.equal(result.resolvableEvidence, true);
  assert.equal(harness.expireCalls(), 1);
  assert.equal(row.status, 'evidence_incomplete');
});

test('deadline ignores rejected Markdown evidence and exits FINALIZING through canonical fallback', async () => {
  const row = {
    id: 10017,
    project: 'imagestudio',
    status: 'finalizing',
    verdict: null,
    commit_verified_hash: null,
  };
  const harness = createDeadlineSettlementHarness({
    row,
    completionResult: {
      finalized: false,
      resolvableEvidence: true,
      reason: 'canonical-write-rejected',
    },
    gitResult: { finalized: false, resolvableEvidence: false, reason: 'no-git-verified-commit' },
  });
  const result = await harness.settle({
    queueRowId: row.id,
    project: row.project,
    expireIfUnresolved: true,
  });
  assert.equal(result.expired, true);
  assert.equal(result.resolvableEvidence, true);
  assert.equal(harness.expireCalls(), 1);
  assert.equal(row.status, 'evidence_incomplete');
});

// Rewritten for #6422. The original framing ("push-upstream finalization waits
// for its push result") staged the row through beginCompletionFinalization +
// recordCompletionReconciliationEvaluation so it sat in `finalizing`; both are
// gone as staging steps now that settlement is synchronous. The contract under
// test survives intact and is genuinely distinct from the exit-attribution
// coverage: a NON-exit-attribution writer (source 'agent_report' /
// verdictSource 'completion_log') IS subject to the push-result gate, so with
// push_result NULL and no verified completion-log ship the canonical write is
// refused outright and the row is left exactly as it was.
test('a non-exit-attribution writer is refused while its push result is unreadable', async () => {
  const configDir = join(process.cwd(), '.tmp', `completion-finalization-push-5968-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, 'config.json'), JSON.stringify({
    projects: { orbit: { path: process.cwd(), gitPublish: { mode: 'push-upstream' } } },
  }));
  try {
    const result = await runQueueScript(configDir, `
      const commit = 'b'.repeat(40);
      const db = queue.getDb();
      const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'push fixture', 'running', '5968', CURRENT_TIMESTAMP, 'commit')").run();
      const id = Number(inserted.lastInsertRowid);
      db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP, push_result = NULL WHERE id = ?').run(commit, id);
      const applied = queue.applyCanonicalVerdict(id, {
        verdict: 'shipped',
        source: 'agent_report',
        verdictSource: 'completion_log',
        evidence: {
          commit,
          detail: {
            canonicalVerdict: {
              terminalState: 'SHIPPED',
              commitEvidence: { hash: commit, attributed: true, reachable: true },
            },
          },
        },
        terminalReason: {
          state: 'SHIPPED',
          evidence: {
            source: 'completion_log',
            canonicalVerdict: {
              terminalState: 'SHIPPED',
              commitEvidence: { hash: commit, attributed: true, reachable: true },
            },
          },
        },
      });
      const row = db.prepare('SELECT status, verdict, push_result FROM prompts WHERE id = ?').get(id);
      process.stdout.write(JSON.stringify({ applied, row }));
    `);

    assert.equal(result.applied.changed, false, JSON.stringify(result));
    assert.equal(result.applied.reason, 'push-result-not-readable');
    // A rejected canonical write leaves the row untouched, so it is still the
    // 'running' row that was inserted — not a retired `finalizing` parking spot.
    assert.equal(result.row.status, 'running');
    assert.equal(result.row.verdict, null);
    assert.equal(result.row.push_result, null);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

// Rewritten for #6422. This is the ONLY coverage of
// setTerminalTransitionListener / notifyDependencyEvidenceAvailable, so it must
// survive — but its old framing cannot. There is no waiting window left: a
// commit-bearing exit settles to completed/shipped inside the single
// beginCompletionFinalization call, and a no-commit exit settles straight to
// failed / ATTRIBUTION_NONE. Unknown Git truth now terminalizes capacity as
// evidence_incomplete, while this fixture supplies affirmative integration
// truth for the successful commit-bearing case.
test('dependency listener sees a synchronous shipped settlement, a follow-up evidence signal, and an honest failed settlement', async () => {
  const configDir = join(process.cwd(), '.tmp', `completion-dependency-5746-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const events = [];
      queue.setTerminalTransitionListener(event => events.push({
        id: event.afterRow.id,
        status: event.afterRow.status,
        verdict: event.afterRow.verdict,
        evidenceAvailable: event.evidenceAvailable === true,
      }));

      const shippedInsert = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'shipped blocker', 'running', '5746a', CURRENT_TIMESTAMP, 'commit')").run();
      const shippedId = Number(shippedInsert.lastInsertRowid);
      queue.beginCompletionFinalization(shippedId, {
        processEnded: true,
        attributedCommit: 'c'.repeat(40),
        runTruth: { integrated: 'yes', provenance: { commit: 'c'.repeat(40) } },
      });
      queue.notifyDependencyEvidenceAvailable(shippedId);

      const stuckInsert = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'stuck blocker', 'running', '5746b', CURRENT_TIMESTAMP, 'commit')").run();
      const stuckId = Number(stuckInsert.lastInsertRowid);
      queue.beginCompletionFinalization(stuckId, { processEnded: true });

      process.stdout.write(JSON.stringify({
        events,
        shipped: db.prepare('SELECT status, verdict FROM prompts WHERE id = ?').get(shippedId),
        stuck: db.prepare('SELECT status, verdict, terminal_reason FROM prompts WHERE id = ?').get(stuckId),
      }));
    `);

    assert.deepEqual(result.events, [
      // The settlement itself — one terminal transition, already completed.
      { id: 1, status: 'completed', verdict: 'shipped', evidenceAvailable: false },
      // notifyDependencyEvidenceAvailable re-announces the same settled row with
      // the evidence flag set, which is what unblocks a waiting dependant.
      { id: 1, status: 'completed', verdict: 'shipped', evidenceAvailable: true },
      // A no-commit exit is honest immediately; there is no expiry step.
      { id: 2, status: 'failed', verdict: 'failed', evidenceAvailable: false },
    ], JSON.stringify(result));
    assert.equal(result.shipped.status, 'completed');
    assert.equal(result.shipped.verdict, 'shipped');
    assert.equal(result.stuck.status, 'failed');
    assert.equal(result.stuck.verdict, 'failed');
    assert.equal(JSON.parse(result.stuck.terminal_reason).state, 'ATTRIBUTION_NONE');
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('a finalizing blocker waits for the final verdict despite commit and completion-log evidence', () => {
  const result = resolveDependencySatisfaction({
    dependency: '665',
    queueRows: [{
      id: 10007,
      status: 'finalizing',
      commit_verified_hash: 'a'.repeat(40),
      terminal_reason: JSON.stringify({ state: 'FINALIZING' }),
    }],
    logShipped: true,
  });
  assert.equal(result.satisfied, false);
  assert.equal(result.resolvedState, 'FINALIZING');
  assert.equal(result.reason, 'queue-finalizing');
});

test('evidence-incomplete is a blocking dependency state', () => {
  const result = resolveDependencySatisfaction({
    dependency: '665',
    queueRows: [{
      id: 10007,
      status: 'evidence_incomplete',
      terminal_reason: JSON.stringify({ state: 'EVIDENCE_INCOMPLETE' }),
    }],
    logShipped: false,
  });
  assert.equal(result.satisfied, false);
  assert.equal(result.resolvedState, 'EVIDENCE_INCOMPLETE');
});
