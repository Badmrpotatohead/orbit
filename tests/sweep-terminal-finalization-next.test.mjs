import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseCompletionReport } from '../src/completion-log.js';
import {
  confirmRecoveredReportTerminalWrite,
  runAnnouncedSweepFinalization,
} from '../src/sweep-terminal-finalization.js';
import {
  finalizationLatencyMsForRow,
  formatFinalizationLatencyPattern,
  getFinalizationLatencyMetrics,
} from '../src/finalization-latency.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, 'fixtures', 'q9868-persisted-result.json'), 'utf8'));

test('q9868 persisted PTY result reaches completed within one sweep cycle', async () => {
  const report = parseCompletionReport(fixture.completionReport);
  assert.equal(report.report.STATUS, 'Shipped');
  assert.equal(report.report.COMMIT, '453f32c1');

  let row = { id: fixture.queueRowId, status: 'running' };
  const lines = [];
  let appendCalls = 0;
  let terminalWriteCalls = 0;
  const result = await runAnnouncedSweepFinalization({
    row,
    reportLocation: 'result file',
    reportStatus: report.report.STATUS,
    log: line => lines.push(line),
    getRow: () => row,
    finalize: () => confirmRecoveredReportTerminalWrite({
      queueRowId: row.id,
      getRow: () => row,
      appendCompletionEntry: async () => {
        appendCalls++;
        return true; // Reproduces the old false-success return without changing the row.
      },
      finalizeCompletionEvidence: async () => {
        terminalWriteCalls++;
        row = {
          ...row,
          status: 'completed',
          verdict: 'shipped',
          report_seen_at: '2026-07-21 03:37:04.062',
          verdict_written_at: '2026-07-21 03:37:04.400',
        };
        return { finalized: true };
      },
    }),
  });

  assert.equal(result.finalized, true);
  assert.equal(row.status, 'completed');
  assert.equal(appendCalls, 1);
  assert.equal(terminalWriteCalls, 1);
  assert.equal(lines.filter(line => line.includes('finalizing as Shipped')).length, 1);
  assert.equal(lines.some(line => line.includes('[finalize-blocked]')), false);
});

test('canonical write rejection is named by finalize-blocked in the announcing cycle', async () => {
  let row = { id: fixture.queueRowId, status: 'finalizing' };
  const lines = [];
  const result = await runAnnouncedSweepFinalization({
    row,
    reportLocation: 'result file',
    reportStatus: 'Shipped',
    log: line => lines.push(line),
    getRow: () => row,
    finalize: () => confirmRecoveredReportTerminalWrite({
      queueRowId: row.id,
      getRow: () => row,
      appendCompletionEntry: async () => true,
      finalizeCompletionEvidence: async () => ({ finalized: false, reason: 'canonical-write-rejected' }),
    }),
  });

  assert.equal(result.finalized, false);
  assert.match(lines.at(-1), /^\[finalize-blocked\] q9868 source=result-file reason=canonical-write-rejected rowStatus=finalizing$/);
});

test('server sweep announcements are structurally routed through the landing guard', () => {
  const source = readFileSync(join(here, '..', 'src', 'server.js'), 'utf8');
  assert.equal(source.includes('return appended !== false;'), false);
  assert.match(source, /runAnnouncedSweepFinalization\(\{[\s\S]*?reportLocation: 'result file'/);
  assert.match(source, /runAnnouncedSweepFinalization\(\{[\s\S]*?reportLocation: 'log'/);
  assert.equal((source.match(/found completion report in result file — finalizing as/g) || []).length, 0);
  assert.equal((source.match(/found completion report in log — finalizing as/g) || []).length, 0);
});

test('finalization latency uses persisted report and verdict timestamps and alerts above five minutes', () => {
  const rows = [
    { id: 1, report_seen_at: '2026-07-21 01:00:00.000', verdict_written_at: '2026-07-21 01:00:10.000' },
    { id: 2, report_seen_at: '2026-07-21 02:00:00.000', verdict_written_at: '2026-07-21 02:00:20.000' },
    { id: 3, report_seen_at: '2026-07-21 03:00:00.000', verdict_written_at: '2026-07-21 03:06:00.001' },
  ];
  const db = { prepare: () => ({ all: () => rows }) };
  const metrics = getFinalizationLatencyMetrics(db, { since: '2026-07-21T00:00:00.000Z' });

  assert.equal(finalizationLatencyMsForRow(rows[0]), 10_000);
  assert.equal(metrics.count, 3);
  assert.equal(metrics.p50Ms, 20_000);
  assert.equal(metrics.p95Ms, 360_001);
  assert.equal(metrics.alert, true);
  assert.equal(formatFinalizationLatencyPattern(metrics).tone, 'red');
  assert.match(formatFinalizationLatencyPattern(metrics).text, /p50 20s; p95 6\.0m exceeds 5m/);
});
