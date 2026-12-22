// #5443 STEP 1/2 — authority ladder + single write gate + agent-report ingestion.
// Pure-logic tests (no server/queue import): they exercise the gate that every
// terminal-status writer must route through, and replay the BLC #994 failure at
// the decision level (a real agent report outranks the generic exit classifier).
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {
  COMPLETION_VERDICT_SOURCES as S,
  COMPLETION_VERDICT_RANKS,
  verdictRankForSource,
  gateTerminalVerdictWrite,
  buildVerdictAuthority,
  persistedVerdictFromRow,
  verdictFromAgentReport,
} from '../src/completion-verdict-authority.js';

const blc994 = JSON.parse(fs.readFileSync(new URL('./fixtures/finalization/blc-994.json', import.meta.url)));

test('ladder order: manual > agent_report > completion_log > canonical_git_evidence > inferred', () => {
  const order = [S.MANUAL, S.AGENT_REPORT, S.COMPLETION_LOG, S.CANONICAL_GIT_EVIDENCE, S.INFERRED];
  for (let i = 0; i < order.length - 1; i++) {
    assert.ok(
      COMPLETION_VERDICT_RANKS[order[i]] > COMPLETION_VERDICT_RANKS[order[i + 1]],
      `${order[i]} must outrank ${order[i + 1]}`,
    );
  }
  assert.equal(verdictRankForSource('unknown-legacy-source'), 0, 'unknown source ranks below inferred');
});

test('first verdict write is always allowed', () => {
  const r = gateTerminalVerdictWrite({ persisted: null, incoming: { source: S.INFERRED, verdict: 'failed' } });
  assert.equal(r.allowed, true);
  assert.equal(r.reason, 'first-verdict');
});

test('lower-rank write over a persisted higher-rank verdict is REJECTED and audited', () => {
  // The exact #994 shape: a persisted agent_report Shipped, then the generic exit
  // classifier (inferred) tries to write Failed. It must be dropped, not applied.
  const persisted = { source: S.AGENT_REPORT, rank: COMPLETION_VERDICT_RANKS[S.AGENT_REPORT], verdict: 'shipped' };
  const r = gateTerminalVerdictWrite({
    persisted,
    incoming: { source: S.INFERRED, verdict: 'failed' },
    context: { writer: 'queueUpdateStatus', queueRowId: 9577 },
  });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'lower-precedence-verdict-dropped');
  assert.equal(r.persistedSource, S.AGENT_REPORT);
  assert.equal(r.incomingSource, S.INFERRED);
  assert.equal(r.writer, 'queueUpdateStatus');
  assert.equal(r.queueRowId, 9577);
});

test('a manual verdict may only be changed by another manual action', () => {
  const persisted = { source: S.MANUAL, verdict: 'shipped' };
  for (const src of [S.AGENT_REPORT, S.COMPLETION_LOG, S.CANONICAL_GIT_EVIDENCE, S.INFERRED]) {
    const r = gateTerminalVerdictWrite({ persisted, incoming: { source: src, verdict: 'partial' } });
    assert.equal(r.allowed, false, `${src} must not override manual`);
    assert.equal(r.reason, 'manual-locked');
  }
  // manual over manual is allowed
  const ok = gateTerminalVerdictWrite({ persisted, incoming: { source: S.MANUAL, verdict: 'partial' } });
  assert.equal(ok.allowed, true);
});

test('the #576 demotion replay: resolver re-run cannot demote a manual Shipped', () => {
  // Persisted manual Shipped (the accepted recovery). A later inferred/canonical
  // resolver pass computing "partial" must be rejected — this is exactly the pass
  // that demoted #576 back to Partial.
  const persisted = { source: S.MANUAL, verdict: 'shipped' };
  const rInferred = gateTerminalVerdictWrite({ persisted, incoming: { source: S.INFERRED, verdict: 'partial' } });
  const rCanonical = gateTerminalVerdictWrite({ persisted, incoming: { source: S.CANONICAL_GIT_EVIDENCE, verdict: 'partial' } });
  assert.equal(rInferred.allowed, false);
  assert.equal(rCanonical.allowed, false);
});

test('higher-rank write over lower-rank persisted verdict is applied', () => {
  const persisted = { source: S.INFERRED, verdict: 'failed' };
  const r = gateTerminalVerdictWrite({ persisted, incoming: { source: S.AGENT_REPORT, verdict: 'shipped' } });
  assert.equal(r.allowed, true);
  assert.equal(r.reason, 'higher-precedence-applied');
});

test('agent_report outranks canonical_git_evidence (ladder is explicit)', () => {
  const persisted = { source: S.CANONICAL_GIT_EVIDENCE, verdict: 'partial' };
  const r = gateTerminalVerdictWrite({ persisted, incoming: { source: S.AGENT_REPORT, verdict: 'shipped' } });
  assert.equal(r.allowed, true);
});

test('buildVerdictAuthority stamps source + rank atomically for persistence', () => {
  const a = buildVerdictAuthority({ source: S.AGENT_REPORT, verdict: 'Shipped', evidence: { reportId: 'r1' } });
  assert.equal(a.verdict_source, S.AGENT_REPORT);
  assert.equal(a.verdict_rank, COMPLETION_VERDICT_RANKS[S.AGENT_REPORT]);
  assert.equal(a.verdict, 'shipped');
  assert.match(a.verdict_evidence, /agent_report/);
});

test('persistedVerdictFromRow prefers stored rank, falls back to source', () => {
  assert.equal(persistedVerdictFromRow({ verdict_source: 'manual', verdict_rank: 50, verdict: 'shipped' }).rank, 50);
  // legacy row without rank column populated → derived from source
  assert.equal(persistedVerdictFromRow({ verdict_source: 'inferred', verdict: 'failed' }).rank, verdictRankForSource('inferred'));
  assert.equal(persistedVerdictFromRow({}), null);
});

test('#994 replay: only the exact commit-bearing agent report outranks the classifier', () => {
  // The legacy parser lost the commit even though the raw completion report
  // contained it. A bare Shipped claim must remain non-authoritative; once the
  // exact report is recovered with its commit, it outranks the classifier.
  const missingCommitReport = {
    status: blc994.agentReport.reportedStatus,       // "Shipped"
    summary: blc994.agentReport.summaryText,
    commit: blc994.agentReport.reportedCommit,        // null (legacy parser loss)
    sessionId: `q${blc994.queueRow.id}`,
  };
  const incomplete = verdictFromAgentReport(missingCommitReport);
  assert.equal(incomplete.authoritative, false);
  assert.equal(incomplete.reason, 'shipped-without-commit');

  const report = {
    ...missingCommitReport,
    commit: '641ddacfba850f939d42750504ff9e1c4f851350',
  };
  const v = verdictFromAgentReport(report);
  assert.equal(v.authoritative, true);
  assert.equal(v.source, S.AGENT_REPORT);
  assert.equal(v.status, 'completed');
  assert.equal(v.verdictLabel, 'Shipped');

  // ...and once ingested, the generic exit classifier's Failed(inferred) write —
  // the one that actually landed on the live row — is rejected by the gate.
  const persisted = { source: v.source, rank: COMPLETION_VERDICT_RANKS[S.AGENT_REPORT], verdict: 'shipped' };
  const classifierWrite = gateTerminalVerdictWrite({
    persisted,
    incoming: { source: S.INFERRED, verdict: 'failed' },
    context: { writer: 'server.queueUpdateStatus' },
  });
  assert.equal(classifierWrite.allowed, false, 'the classifier must not bury a real agent report');

  // Sanity: the frozen live row is the WRONG verdict this fix targets.
  assert.equal(blc994.queueRow.verdict, 'failed');
  assert.equal(blc994.queueRow.verdict_source, 'inferred');
});

test('no report present → not authoritative, so the classifier remains reachable', () => {
  assert.equal(verdictFromAgentReport({}).authoritative, false);
  assert.equal(verdictFromAgentReport({ status: '' }).authoritative, false);
  assert.equal(verdictFromAgentReport(null).authoritative, false);
});
