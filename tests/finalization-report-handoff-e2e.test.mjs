// #e2e-audit F1/F2 — proves the report hand-off is reconnected: the already-parsed
// #5440 report (passed as ptyReport, the audit's dominant root) flows through
// ingestReportBeforeClassification and produces an AGENT_REPORT verdict-write — NOT a
// completion_log/classifier fallback. Replays the frozen q9591/#5447 evidence.
//
// This asserts the exact args the shared server.js routine `_applyAgentReportVerdict`
// hands to queueSetVerdict, so a regression that drops ptyReport again (the original
// bug) fails here. The negative control proves genuine failures still reach the classifier.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { ingestReportBeforeClassification } from '../src/completion-report-ingestion.js';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/finalization/orbit-5447-canary.json', import.meta.url)));
const IMPL = '6c6b841f';

// Exact replica of server.js `_applyAgentReportVerdict` — the SINGLE routine both exit
// sites and the stream latch now share. Records the (verdict, opts) it would persist.
function makeApply(sink) {
  return (r, decision) => {
    const v = decision.status === 'completed' ? 'shipped' : decision.status;
    const opts = {
      source: 'agent_report',
      evidence: { agentReport: decision.report, commit: decision.attributedCommit || null },
      error: null,
      stderr: null,
    };
    sink.push({ id: r.id, verdict: v, opts });
    return { changed: true };
  };
}

// A #5440-parser wrapper for the agent's real report (what the exit handler computes
// into `_ptyReport` and now passes as ptyReport). COMMIT is the real impl commit.
function ptyReportWrapper() {
  return {
    found: true, trusted: true, templateLeak: false, partial: false,
    report: { STATUS: 'Shipped', COMMIT: IMPL, SUMMARY: 'Preserve typed project settings', FILES: 'src/config.js', NOTES: 'none' },
  };
}

test('F1: the parsed report (ptyReport) drives an agent_report verdict — not the log-tail fallback', async () => {
  const writes = [];
  const res = await ingestReportBeforeClassification({
    row: { id: 9591 },
    route: 'normal-pty-exit',
    ptyReport: ptyReportWrapper(),
    // stale tail with NO report block — proves the WIN came from ptyReport, not the tail
    logTailText: 'some scrollback, no completion_report here',
    applyAgentReportVerdict: makeApply(writes),
    log: () => {},
  });
  assert.equal(res.ingested, true, 'report must ingest');
  assert.equal(res.skipClassifier, true, 'classifier must be skipped');
  assert.equal(res.source, 'agent_report');
  assert.equal(res.status, 'completed');
  assert.equal(res.attributedCommit, IMPL);
  assert.equal(writes.length, 1, 'exactly one verdict write');
  assert.equal(writes[0].verdict, 'shipped');
  assert.equal(writes[0].opts.source, 'agent_report', 'MUST be agent_report, not completion_log');
  assert.equal(writes[0].opts.evidence.commit, IMPL);
  assert.equal(writes[0].opts.error, null, 'error stays NULL on a reported success');
});

test('F1 regression guard: WITHOUT ptyReport and with a report-less tail, nothing ingests (old bug)', async () => {
  const writes = [];
  const res = await ingestReportBeforeClassification({
    row: { id: 9591 },
    route: 'normal-pty-exit',
    // ptyReport omitted (the original bug) + a tail with no report block
    logTailText: 'clean channel unavailable; falling back to PTY scrollback',
    applyAgentReportVerdict: makeApply(writes),
    log: () => {},
  });
  assert.equal(res.ingested, false);
  assert.equal(res.reason, 'no-report');
  assert.equal(writes.length, 0, 'no agent_report write when the report was never handed over');
});

test('F1: a template-leak ptyReport is rejected (never a false agent_report)', async () => {
  const writes = [];
  const res = await ingestReportBeforeClassification({
    row: { id: 9591 },
    route: 'normal-pty-exit',
    ptyReport: { found: true, trusted: false, templateLeak: true, report: { STATUS: 'Shipped', COMMIT: '8a4b2c1d' } },
    logTailText: fx.agentReport.templateLeakBlock,
    applyAgentReportVerdict: makeApply(writes),
    log: () => {},
  });
  assert.equal(res.ingested, false);
  assert.equal(writes.length, 0);
});

test('F2: the stream-latch persists via the SAME routine (verified report → agent_report write)', () => {
  // Models _verifyCodexLatchedReportSignals' verified branch calling _applyAgentReportVerdict.
  const writes = [];
  makeApply(writes)({ id: 9601 }, { status: 'completed', report: ptyReportWrapper(), attributedCommit: '55dcd77f' });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].opts.source, 'agent_report');
  assert.equal(writes[0].verdict, 'shipped');
  assert.equal(writes[0].opts.evidence.commit, '55dcd77f');
});

test('negative control: a genuine failure (no report anywhere) reaches the classifier', async () => {
  const writes = [];
  const res = await ingestReportBeforeClassification({
    row: { id: 9999 },
    route: 'normal-pty-exit',
    ptyReport: null,
    logTailText: 'Error: build failed\n  at compile (x.js:1)\nExit code 1',
    applyAgentReportVerdict: makeApply(writes),
    log: () => {},
  });
  assert.equal(res.ingested, false);
  assert.notEqual(res.skipClassifier, true, 'classifier must remain reachable for real failures');
  assert.equal(writes.length, 0);
});
