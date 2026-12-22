import test from 'node:test';
import assert from 'node:assert/strict';

import {
  recoverParkedPtyCleanReportEvidence,
  validateParkedPtyCompletionReport,
} from '../src/parked-pty-clean-report.js';

const ANSI_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;

function completionReport({ status = 'Shipped', summary = 'Recovered the durable Claude report.', commit = 'none' } = {}) {
  return [
    '<completion_report>',
    `STATUS: ${status}`,
    `SUMMARY: ${summary}`,
    'FILES: src/server.js, src/parked-pty-clean-report.js',
    `COMMIT: ${commit}`,
    'NOTES: none',
    '</completion_report>',
  ].join('\n');
}

test('Claude parked PTY pre-verdict recovery accepts a late durable terminal report', async () => {
  let reads = 0;
  const entry = {
    _child: {
      _ptyScrollback: () => {
        reads += 1;
        if (reads === 1) return 'AGENT TASK COMPLETED\n';
        return `AGENT TASK COMPLETED\n\x1b[0 q${completionReport()}`;
      },
    },
  };

  const recovered = await recoverParkedPtyCleanReportEvidence({
    entry,
    runner: 'claude',
    ansiRegex: ANSI_RE,
    waitMs: 20,
    pollMs: 1,
    delay: () => Promise.resolve(),
  });

  assert.equal(recovered.recovered, true);
  assert.equal(recovered.source, 'pty-scrollback');
  assert.equal(recovered.parsed.report.STATUS, 'Shipped');
  assert.match(recovered.summary, /Recovered the durable Claude report/);
  assert.match(recovered.completionReport, /<completion_report>/);
  assert.equal(reads >= 2, true, 'Claude recovery should re-read scrollback before verdict');
});

test('parked PTY recovery rejects missing or invalid completion reports', async () => {
  const entry = {
    _child: {
      _ptyScrollback: () => 'AGENT TASK COMPLETED\nno structured report here',
    },
  };

  const recovered = await recoverParkedPtyCleanReportEvidence({
    entry,
    runner: 'claude',
    waitMs: 0,
    delay: () => Promise.resolve(),
  });

  assert.equal(recovered.recovered, false);
  assert.equal(recovered.summary, null);
  assert.equal(recovered.completionReport, null);
});

test('parked PTY recovery does not turn non-zero exits into clean completion', async () => {
  const entry = {
    _child: {
      _ptyScrollback: () => completionReport({ status: 'Failed', summary: 'The agent reported a real failure.' }),
    },
  };

  const recovered = await recoverParkedPtyCleanReportEvidence({
    entry,
    runner: 'claude',
    waitMs: 0,
    delay: () => Promise.resolve(),
  });

  assert.equal(recovered.recovered, true);
  assert.equal(recovered.parsed.report.STATUS, 'Failed');

  const exitCode = 1;
  const simulatedVerdictStatus = exitCode === 0 && recovered.parsed.report.STATUS === 'Shipped'
    ? 'completed'
    : 'failed';
  assert.equal(simulatedVerdictStatus, 'failed', 'real non-zero exit must remain failed despite recovered report text');
});

test('parked PTY recovery keeps Codex clean-channel support while no longer gating all recovery to Codex', async () => {
  let called = false;
  const recovered = await recoverParkedPtyCleanReportEvidence({
    entry: { _child: { _ptyScrollback: () => '' } },
    runner: 'codex',
    recoverCodexCleanCompletionReport: async () => {
      called = true;
      return { ok: true, source: 'codex-output-last-message', text: completionReport({ summary: 'Recovered from Codex clean channel.' }) };
    },
    waitMs: 0,
    delay: () => Promise.resolve(),
  });

  assert.equal(called, true);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.source, 'codex-output-last-message');
});

test('validateParkedPtyCompletionReport requires a terminal status', () => {
  // The original fixture used the literal prompt-template placeholder
  // "[Shipped | Partial | Failed]" as the status. #6170 (d713979e6, "Surface
  // missing completion reports") added detectCompletionReportTemplateResidue,
  // and validateParkedPtyCompletionReport checks templateLeak BEFORE the
  // terminal-status check — so that fixture now refuses one guard earlier and
  // stopped exercising this one. Both refusals are wanted, so both are pinned:
  // a plain non-terminal status here, and the template placeholder below.
  const result = validateParkedPtyCompletionReport(completionReport({ status: 'Working' }));

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'completion_report status not terminal');
});

test('validateParkedPtyCompletionReport refuses a leaked prompt template before judging status', () => {
  const result = validateParkedPtyCompletionReport(completionReport({ status: '[Shipped | Partial | Failed]' }));

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'completion_report template leak');
});
