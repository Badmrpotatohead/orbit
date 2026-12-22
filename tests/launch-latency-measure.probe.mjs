// ============================================================================
// Orbit — launch-latency MEASUREMENT probe (not an acceptance suite)
// ----------------------------------------------------------------------------
// Drives the pipeline-acceptance harness for a small number of settled rows and
// prints stage-by-stage duration and max observed event-loop delay from the existing
// launch-stage controller, plus the Git-executor process delta. The same
// measurements remain on each queue row after settlement.
//
// It also reports approve -> dispatch delay (the queue poll/claim cadence) from
// the prompts table timestamps.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/launch-latency-measure.probe.mjs
//
// This file is a measuring instrument, NOT a regression gate. The gate is
// tests/launch-preflight-latency-budget.test.mjs.
// ============================================================================

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  approve,
  enqueue,
  PROJECT,
  startHarness,
  waitForSettlementOrWedge,
} from './helpers/pipeline-acceptance-harness.mjs';

const ROW_COUNT = Number(process.env.ORBIT_LAUNCH_LATENCY_ROWS || 3);

function readStageSamples(configDir) {
  const db = new Database(path.join(configDir, 'queue.db'), { readonly: true, fileMustExist: true });
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='launch_stage_latency_samples'")
      .get();
    if (!exists) return [];
    return db.prepare(`
      SELECT stage, duration_ms, event_loop_hold_ms, queue_row_id, launch_attempt_id, measured_at
        FROM launch_stage_latency_samples
       ORDER BY measured_at ASC
    `).all();
  } finally {
    try { db.close(); } catch { /* best effort */ }
  }
}

function readDispatchRows(configDir) {
  const db = new Database(path.join(configDir, 'queue.db'), { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`
      SELECT id, status, created_at, approved_at, started_at, launch_attempt_id, metadata
        FROM prompts ORDER BY id ASC
    `).all();
  } catch {
    return [];
  } finally {
    try { db.close(); } catch { /* best effort */ }
  }
}

function summarize(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);
  const at = ratio => sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(ratio * sorted.length) - 1))];
  return {
    calls: sorted.length,
    total: sum,
    min: sorted[0],
    median: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1],
  };
}

function table(title, rows) {
  const lines = [`\n=== ${title} ===`];
  const width = Math.max(28, ...rows.map(row => row.label.length));
  lines.push(`${'stage/mark'.padEnd(width)}  calls   total     min     med     p95     max`);
  for (const row of rows) {
    const s = row.stats;
    lines.push(
      `${row.label.padEnd(width)}  ${String(s.calls).padStart(5)}  `
      + `${String(s.total).padStart(6)}  ${String(s.min).padStart(6)}  `
      + `${String(s.median).padStart(6)}  ${String(s.p95).padStart(6)}  ${String(s.max).padStart(6)}`,
    );
  }
  return lines.join('\n');
}

test('MEASURE — launch pre-flight stage latency at this tree state', {
  timeout: 900_000,
}, async () => {
  const harness = await startHarness({
    label: `measure-${Date.now().toString(36)}`,
  });
  const report = [];
  try {
    const gitBefore = await fetch(`${harness.baseUrl}/api/diagnostics/git-executor`).then(response => response.json());
    const queued = [];
    for (let index = 0; index < ROW_COUNT; index += 1) {
      queued.push(await enqueue(harness.baseUrl, { variant: 'plain' }));
    }
    const approveAtMs = new Map();
    for (const item of queued) {
      approveAtMs.set(item.id, Date.now());
      await approve(harness.baseUrl, item.id);
    }
    for (const item of queued) {
      await waitForSettlementOrWedge(harness, item.id, {
        timeoutMs: 300_000,
        label: `latency-measure-${item.variant}`,
      });
    }

    // ── (1) durable per-stage samples ────────────────────────────────────
    const samples = readStageSamples(harness.configDir);
    const byStage = new Map();
    const perAttemptCallCount = new Map();
    for (const sample of samples) {
      const stage = String(sample.stage);
      if (!byStage.has(stage)) byStage.set(stage, []);
      byStage.get(stage).push(Number(sample.duration_ms));
      const key = `${sample.launch_attempt_id}::${stage}`;
      perAttemptCallCount.set(key, (perAttemptCallCount.get(key) || 0) + 1);
    }
    const stageRows = [...byStage.entries()]
      .map(([label, values]) => ({ label, stats: summarize(values) }))
      .sort((a, b) => b.stats.total - a.stats.total);
    report.push(table('launch_stage_latency_samples (ms, all attempts pooled)', stageRows));
    report.push('\nper-stage duration and max observed event-loop delay:');
    for (const sample of samples) {
      report.push(`  q${sample.queue_row_id} ${sample.stage}: elapsed=${sample.duration_ms} max observed event-loop delay=${sample.event_loop_hold_ms}`);
    }

    const attemptCount = new Set(samples.map(row => row.launch_attempt_id)).size || 1;
    report.push(`\nattempts observed: ${attemptCount}`);
    report.push('per-attempt call counts (stage -> calls per launch attempt):');
    const callsPerAttempt = new Map();
    for (const [key, count] of perAttemptCallCount) {
      const stage = key.split('::')[1];
      if (!callsPerAttempt.has(stage)) callsPerAttempt.set(stage, []);
      callsPerAttempt.get(stage).push(count);
    }
    for (const [stage, counts] of [...callsPerAttempt].sort()) {
      report.push(`  ${stage.padEnd(26)} ${counts.join(',')} (max ${Math.max(...counts)})`);
    }

    // ── (2) durable row timings + Git process count ──────────────────────
    const orbitLog = await readFile(path.join(harness.configDir, 'orbit.log'), 'utf8').catch(() => '');
    const rows = readDispatchRows(harness.configDir);
    report.push('\n=== durable row launchStageTimings ===');
    for (const row of rows) {
      let timings = null;
      try { timings = JSON.parse(row.metadata || '{}').launchStageTimings || null; } catch { /* diagnostic only */ }
      report.push(`  q${row.id}: ${JSON.stringify(timings)}`);
    }
    const gitAfter = await fetch(`${harness.baseUrl}/api/diagnostics/git-executor`).then(response => response.json());
    const gitDelta = Number(gitAfter.gitProcessesStarted || 0) - Number(gitBefore.gitProcessesStarted || 0);
    const isolationGitDelta = Number(gitAfter.gitProcessesStartedByLabel?.['launch-worktree-isolation'] || 0)
      - Number(gitBefore.gitProcessesStartedByLabel?.['launch-worktree-isolation'] || 0);
    report.push(`\nGit subprocesses started: total=${gitDelta}; worktree-isolation=${isolationGitDelta}; executor concurrency cap=${gitAfter.poolSize}`);
    report.push(`Git labels after run: ${JSON.stringify(gitAfter.gitProcessesStartedByLabel || {})}`);

    // ── (3) approve -> started dispatch delay ────────────────────────────
    report.push('\n=== approve -> started (dispatch delay, ms) ===');
    for (const row of rows) {
      const approvedAt = approveAtMs.get(row.id);
      const started = row.started_at ? Date.parse(row.started_at) : null;
      if (!approvedAt || !Number.isFinite(started)) continue;
      report.push(`  q${row.id}: ${started - approvedAt}ms (started_at=${row.started_at})`);
    }

    // Poll cadence evidence.
    const pollLines = orbitLog.split(/\r?\n/).filter(line => /queue-?runner|poll/i.test(line)).slice(-25);
    report.push('\n=== queue runner / poll log tail ===');
    report.push(pollLines.join('\n') || '(none)');
  } finally {
    process.stdout.write(`${report.join('\n')}\n`);
    await harness.stop();
  }
});
