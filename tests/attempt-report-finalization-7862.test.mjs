import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { publishRunReport } from '../src/run-report-file.js';
import { readDeliveredRunReportForRow } from '../src/run-report-delivery.js';
import { prepareRunReport } from '../src/run-report-runtime.js';

const root = resolve(import.meta.dirname, '..');
const REPORT = [
  '<completion_report>',
  'STATUS: Shipped',
  'SUMMARY: Recovered the authoritative delivered attempt report.',
  'FILES: src/server.js',
  'COMMIT: abcdef1234567890',
  'NOTES: none',
  '</completion_report>',
].join('\n');

function fixture(t) {
  fs.mkdirSync(resolve(root, '.orbit/tmp'), { recursive: true });
  const dir = fs.mkdtempSync(resolve(root, '.orbit/tmp/attempt-report-7862-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const identity = prepareRunReport({ root: dir, queueRowId: 7862, launchAttemptId: 'attempt-7862', project: 'orbit', runToken: 'run-token-7862' });
  const row = {
    id: 7862,
    project: 'orbit',
    status: 'awaiting_input',
    launch_attempt_id: identity.launchAttemptId,
    run_token: identity.runToken,
    metadata: { reportDelivery: identity },
  };
  return { identity, row };
}

test('a valid delivered attempt file is reusable after a printed-report park', (t) => {
  const { identity, row } = fixture(t);
  publishRunReport(identity.path, REPORT, identity);

  const recovered = readDeliveredRunReportForRow(row);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.report.status, 'Shipped');
  assert.equal(recovered.text, REPORT);
});

test('a delivered file with a mismatched row, attempt, project, or run token is ignored', (t) => {
  const { identity, row } = fixture(t);
  const variants = [
    { ...identity, queueRowId: 7863 },
    { ...identity, launchAttemptId: 'other-attempt' },
    { ...identity, project: 'another-project' },
    { ...identity, runToken: 'other-token' },
  ];
  for (const envelope of variants) {
    fs.rmSync(identity.path, { force: true });
    publishRunReport(identity.path, REPORT, envelope);
    const recovered = readDeliveredRunReportForRow(row);
    assert.equal(recovered.ok, false);
    assert.equal(recovered.reason, 'attempt-file-envelope-mismatch');
  }
});

test('the shared finalization gate checks the attempt file before cached, Codex JSONL, and PTY sources', () => {
  const source = fs.readFileSync(resolve(root, 'src/server.js'), 'utf8');
  const start = source.indexOf('async function _ensureTerminalReportRecovery');
  const end = source.indexOf('async function _finalizeRecoveredReportThroughCoordinator', start);
  assert.ok(start >= 0 && end > start, 'terminal recovery gate must exist');
  const recovery = source.slice(start, end);
  const fileRead = recovery.indexOf('readDeliveredRunReportForRow(freshRow)');
  const cachedReport = recovery.indexOf('hasAgentReportVerdict(freshRow)');
  const codexRecovery = recovery.indexOf('const runnerName =');
  assert.ok(fileRead >= 0 && fileRead < cachedReport && cachedReport < codexRecovery,
    'attempt files must outrank cached reports, Codex JSONL, and PTY fallback');
  assert.match(recovery, /queueClearAwaitingInput\(rowId\)/,
    'a valid delivered file clears a printed-report awaiting_input park through the queue API');

  const startupSweep = source.slice(source.indexOf('(async function startupOrphanSweep()'));
  const deliveredRecovery = startupSweep.indexOf("route: 'startup-awaiting-input-orphan-sweep'");
  const unansweredQuestion = startupSweep.indexOf('Recovered awaiting-input row: the exact agent process ended');
  assert.ok(deliveredRecovery >= 0 && deliveredRecovery < unansweredQuestion,
    'restart recovery must ingest a delivered attempt file before failing an awaiting-input row');
});
