import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { scanPtyCompletionReportTail } from '../src/pty-completion-report-scanner.js';
import {
  freezeCodexFirstTurnScanOffset,
  planPtyCompletionReportObservation,
  planRefusedReportQuietSettlement,
} from '../src/pty-completion-observer-policy.js';
import { planPtyReportDetectorEvidence } from '../src/pty-report-detector-ownership.js';

function replayCodexTranscript(chunks, { firstTurnAt = Number.POSITIVE_INFINITY } = {}) {
  const observed = [];
  const refused = [];
  let settleTimers = 0;
  chunks.forEach((chunk, index) => {
    const scan = scanPtyCompletionReportTail(chunk);
    if (!scan.shouldClose) return;
    const decision = planPtyCompletionReportObservation({
      agentLabel: 'codex',
      codexFirstTurnDetected: index >= firstTurnAt,
      rawReport: scan.clean,
      parsedReport: scan.parsedReport,
    });
    if (!decision.accept) return;
    observed.push(scan);
    const evidence = planPtyReportDetectorEvidence({
      normalizedStatus: scan.status,
      reportedCommitKind: 'missing',
      commitlessExpected: false,
    });
    if (evidence.action === 'park') {
      refused.push(scan);
      if (decision.armSettleTimer) settleTimers += 1;
    }
  });
  return { observed, refused, settleTimers };
}

const PROMPT_ECHO_TEMPLATE = [
  '<completion_report>',
  'STATUS: Shipped',
  'SUMMARY: <actual 1-3 sentence summary of work completed and skipped>',
  'FILES: <actual comma-separated paths of modified code files>',
  'COMMIT: <actual commit hash, or none only when explicitly allowed above>',
  'NOTES: <actual caveats and follow-ups, or none>',
  'VERIFICATION: <one STEP 1 ledger line per unmarked item, in task order; or "none declared">',
  'TOKENS: <actual input/output token counts from API metadata, or unknown>',
  '</completion_report>',
].join('\n');

const UNRESOLVED_REPORT = [
  '<completion_report>',
  'STATUS: Shipped',
  'SUMMARY: Work completed but commit is not available yet.',
  'FILES: src/server.js',
  'COMMIT: missing',
  'NOTES: none',
  'TOKENS: unknown',
  '</completion_report>',
].join('\n');

test('Prompt #6870: startup prompt echo neither refuses nor arms the settle timer', () => {
  const replay = replayCodexTranscript([PROMPT_ECHO_TEMPLATE]);
  assert.deepEqual(replay.observed, []);
  assert.deepEqual(replay.refused, []);
  assert.equal(replay.settleTimers, 0);
});

test('unsubstituted completion-report placeholders are ignored even after first turn', () => {
  const decision = planPtyCompletionReportObservation({
    agentLabel: 'codex',
    codexFirstTurnDetected: true,
    rawReport: PROMPT_ECHO_TEMPLATE,
  });
  assert.deepEqual(decision, {
    accept: false,
    refuse: false,
    armSettleTimer: false,
    reason: 'template-placeholder',
  });
});

test('a pre-first-turn echo is rejected by scan-stream offset even after the live flag flips', () => {
  const echoEnd = 128;
  const firstTurnScanOffset = freezeCodexFirstTurnScanOffset({
    detected: true,
    scanStreamBytes: echoEnd,
  });
  const decision = planPtyCompletionReportObservation({
    agentLabel: 'codex',
    codexFirstTurnDetected: true,
    firstTurnScanOffset,
    reportStreamEndOffset: echoEnd,
    rawReport: UNRESOLVED_REPORT,
  });
  assert.deepEqual(decision, {
    accept: false,
    refuse: false,
    armSettleTimer: false,
    reason: 'codex-pre-first-turn',
  });
});

test('a genuine unresolved report after first turn is still observed and refused', () => {
  const replay = replayCodexTranscript([UNRESOLVED_REPORT], { firstTurnAt: 0 });
  assert.equal(replay.observed.length, 1);
  assert.equal(replay.refused.length, 1);
  assert.equal(replay.settleTimers, 1);
});

test('a live but quiet process is sent through termination, never PTY-close', () => {
  assert.deepEqual(planRefusedReportQuietSettlement({ processAlive: true }), {
    action: 'terminate-live-runner',
    closePty: false,
  });
});

test('the quiet-refusal path checks liveness before routing a live runner to termination', () => {
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const settleStart = server.indexOf('const _armRefusedReportSettleTimer =');
  const settleEnd = server.indexOf('let _agySurveyAnswered', settleStart);
  const settlePath = server.slice(settleStart, settleEnd);
  assert.match(settlePath, /planRefusedReportQuietSettlement\(\{ processAlive: _isPtyRunnerAlive\(\) \}\)/);
  assert.match(settlePath, /action === 'terminate-live-runner'/);
  assert.match(settlePath, /startReportTeardown\('refused-report-unresolved-live'\)/);
  assert.doesNotMatch(settlePath, /closing PTY so exit-time adjudication/);
});
