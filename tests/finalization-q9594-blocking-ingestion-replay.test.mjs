import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { timestampMs } from '../src/canonical-completion-resolver.js';
import {
  completionAppendSatisfied,
  createTerminalReportRecoveryGate,
  selectNewestSessionInRun,
  shouldDowngradeForCompletionLogFailure,
} from '../src/terminal-report-recovery-gate.js';

const fixture = JSON.parse(readFileSync(
  new URL('./fixtures/finalization/blc-995-q9594.json', import.meta.url),
  'utf8',
));

test('q9594 replay: retry anchor + existing entry finishes Shipped from agent_report', async () => {
  const candidates = fixture.sessionCandidates.map((candidate) => ({
    ...candidate,
    startTimestampMs: timestampMs(candidate.startTimestamp),
  }));
  const selected = selectNewestSessionInRun(candidates, {
    startedAt: fixture.row.started_at,
    endedAt: fixture.row.completed_at,
    timestampMs,
  });
  assert.equal(selected.attempt, 'retry');
  assert.equal(selected.hasCompleteFinalMessage, true);

  const gate = createTerminalReportRecoveryGate();
  const runState = {};
  let recoveryCalls = 0;
  const recover = async () => {
    recoveryCalls += 1;
    return {
      kind: 'valid-report',
      ingestion: {
        ingested: true,
        source: fixture.agentReport.source,
        status: 'completed',
        attributedCommit: fixture.agentReport.commit,
      },
    };
  };
  const [first, second] = await Promise.all([
    gate.ensure({ rowId: fixture.row.id, runState, recover }),
    gate.ensure({ rowId: fixture.row.id, runState, recover }),
  ]);
  assert.equal(recoveryCalls, 1, 'recovery is blocking, once, and cached per row/run-state');
  assert.equal(first.kind, 'valid-report');
  assert.deepEqual(second, first);

  const appendSatisfied = completionAppendSatisfied({ appendResult: false, existingEntry: true });
  assert.equal(appendSatisfied, true, 'agent-authored substantive entry makes append idempotently successful');
  assert.equal(shouldDowngradeForCompletionLogFailure({
    recoveryResult: gate.get(fixture.row.id, runState),
    appendSatisfied,
    hasAgentReport: true,
  }), false);

  const replay = {
    queueStatus: first.ingestion.status,
    projectionStatus: first.ingestion.status === 'completed' ? 'Shipped' : 'Partial',
    verdictSource: first.ingestion.source,
    commit: first.ingestion.attributedCommit,
  };
  assert.deepEqual(replay, fixture.expected);
});

test('terminal recovery errors block writers; explicit no-report is the only downgrade-capable result', async () => {
  const gate = createTerminalReportRecoveryGate();
  const errored = await gate.ensure({ rowId: 1, recover: async () => { throw new Error('channel unavailable'); } });
  assert.equal(errored.allowTerminalWriter, false);
  assert.equal(shouldDowngradeForCompletionLogFailure({ recoveryResult: errored }), false);

  const noReportGate = createTerminalReportRecoveryGate();
  const noReport = await noReportGate.ensure({ rowId: 2, recover: async () => ({ kind: 'no-report' }) });
  assert.equal(noReport.allowTerminalWriter, true);
  assert.equal(shouldDowngradeForCompletionLogFailure({ recoveryResult: noReport }), true);
});

test('a retry of the same queue row receives a fresh run-scoped recovery cache', async () => {
  const gate = createTerminalReportRecoveryGate();
  let calls = 0;
  const recover = async () => ({ kind: ++calls === 1 ? 'no-report' : 'valid-report' });
  const runState = {};
  const first = await gate.ensure({ rowId: 9594, runKey: 'first-attempt', runState, recover });
  const retry = await gate.ensure({ rowId: 9594, runKey: 'retry-attempt', runState, recover });
  assert.equal(first.kind, 'no-report');
  assert.equal(retry.kind, 'valid-report');
  assert.equal(calls, 2);
  assert.equal(gate.get(9594, runState, 'first-attempt')?.kind, 'no-report');
  assert.equal(gate.get(9594, runState, 'retry-attempt')?.kind, 'valid-report');
});

test('static guard: every named terminal writer is ordered behind the shared recovery hook', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const appendStart = source.indexOf('async function _appendCompletionEntry');
  const appendWrite = source.indexOf('appendMainEntry(legacyLogPath, entry', appendStart);
  const appendGate = source.indexOf('await _ensureTerminalReportRecovery({', appendStart);
  assert.ok(appendStart >= 0 && appendGate > appendStart && appendGate < appendWrite,
    'completion-log writer must await recovery before its first append');

  for (const marker of [
    "route: 'process-exit-pre-lock'",
    'route: `stall-recovery:${source}`',
  ]) {
    const routeAt = source.indexOf(marker);
    const hookAt = source.lastIndexOf('await _ensureTerminalReportRecovery({', routeAt);
    assert.ok(routeAt >= 0 && hookAt >= 0 && routeAt - hookAt < 300,
      `${marker} must be immediately governed by the blocking recovery hook`);
  }
  const parkedStart = source.indexOf('function _markPtyParkedAndScheduleCompletion');
  const parkedEnd = source.indexOf('Coordinator subtask output ring buffers', parkedStart);
  const parkedDetector = source.slice(parkedStart, parkedEnd);
  assert.ok(parkedStart >= 0 && parkedEnd > parkedStart);
  assert.doesNotMatch(parkedDetector, /_ensureTerminalReportRecovery|_appendCompletionEntry|_finalizeQueueStatusThroughGitVerdict/,
    'parked evidence detection must not invoke terminal recovery or writers');
  assert.match(source, /completion evidence unavailable — FINALIZING timeout owns terminal publication/);
  assert.doesNotMatch(source, /log write failed — marking partial/);
});
