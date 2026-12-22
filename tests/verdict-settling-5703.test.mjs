import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  BULK_HEAL_MINUTE_THRESHOLD,
  deriveVerdictRecantMetrics,
} from '../src/verdict-recant-metrics.js';

const execFileAsync = promisify(execFile);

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

test('automatic run endings settle until a reconciler has evaluated the row', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-settling-5703-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'fixture', 'running', '5703', CURRENT_TIMESTAMP, 'none')").run();
      const id = Number(inserted.lastInsertRowid);
      const ended = queue.applyCanonicalVerdict(id, {
        verdict: 'failed', source: 'agent_report', verdictSource: 'completion_log',
        terminalReason: { state: 'FAILED', headline: 'Agent reported failure', evidence: { source: 'agent_report' } }
      });
      const settling = db.prepare('SELECT status, verdict, finalizing_deadline_at, finalization_evaluated_at FROM prompts WHERE id = ?').get(id);
      const premature = queue.applyCanonicalVerdict(id, {
        verdict: 'failed', source: 'agent_report', verdictSource: 'completion_log',
        terminalReason: { state: 'FAILED', headline: 'Agent reported failure', evidence: { source: 'agent_report' } }
      });
      const evaluated = queue.recordCompletionReconciliationEvaluation(id, { source: 'test-git-reconciler' });
      const published = queue.applyCanonicalVerdict(id, {
        verdict: 'failed', source: 'agent_report', verdictSource: 'completion_log',
        terminalReason: { state: 'FAILED', headline: 'No attributable work found', evidence: { source: 'git_reconciliation' } }
      });
      const row = db.prepare('SELECT status, verdict, finalization_evaluation_source FROM prompts WHERE id = ?').get(id);
      process.stdout.write(JSON.stringify({ ended, settling, premature, evaluated, published, row }));
    `);

    assert.equal(result.ended.changed, true);
    assert.equal(result.settling.status, 'finalizing');
    assert.equal(result.settling.verdict, null);
    assert.ok(result.settling.finalizing_deadline_at);
    assert.equal(result.settling.finalization_evaluated_at, null);
    assert.equal(result.premature.rejected, true);
    assert.equal(result.premature.reason, 'reconciliation-not-evaluated');
    assert.equal(result.evaluated.changed, true);
    assert.equal(result.published.changed, true);
    assert.equal(result.row.status, 'failed');
    assert.equal(result.row.verdict, 'failed');
    assert.equal(result.row.finalization_evaluation_source, 'test-git-reconciler');
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('3-day recant metric excludes minutes with 20 or more completed heals', () => {
  const nowMs = Date.parse('2026-07-22T12:00:00.000Z');
  const transitions = [
    { id: 1, queue_row_id: 1, from_status: 'finalizing', to_status: 'failed', transitioned_at: '2026-07-21T09:00:00.000Z' },
    { id: 2, queue_row_id: 1, from_status: 'failed', to_status: 'completed', transitioned_at: '2026-07-21T09:08:00.000Z' },
    { id: 3, queue_row_id: 2, from_status: 'finalizing', to_status: 'partial', transitioned_at: '2026-07-21T10:00:00.000Z' },
    { id: 4, queue_row_id: 2, from_status: 'partial', to_status: 'failed', transitioned_at: '2026-07-21T10:12:00.000Z' },
  ];
  for (let index = 0; index < BULK_HEAL_MINUTE_THRESHOLD; index++) {
    const queueRowId = 100 + index;
    transitions.push(
      { id: 10 + index * 2, queue_row_id: queueRowId, from_status: 'finalizing', to_status: 'failed', transitioned_at: '2026-07-21T11:00:00.000Z' },
      { id: 11 + index * 2, queue_row_id: queueRowId, from_status: 'failed', to_status: 'completed', transitioned_at: '2026-07-21T11:30:20.000Z' },
    );
  }

  const metric = deriveVerdictRecantMetrics(transitions, { nowMs });
  assert.equal(metric.terminalPublished, 22);
  assert.equal(metric.subsequentlyCorrected, 2);
  assert.equal(metric.recantRate, 2 / 22);
  assert.equal(metric.medianWrongMinutes, 10);
  assert.equal(metric.excludedBulkHealMinutes, 1);
  assert.equal(metric.excludedBulkHealRows, BULK_HEAL_MINUTE_THRESHOLD);
  assert.equal(metric.targetRate, 0.01);
});

test('desktop and mobile cards expose verifying and correction affordances', async () => {
  const [desktopPipeline, dashboard, mobilePipeline, queueRoutes] = await Promise.all([
    readFile(join(process.cwd(), 'src', 'modules', 'pipeline.js'), 'utf8'),
    readFile(join(process.cwd(), 'src', 'dashboard.html'), 'utf8'),
    readFile(join(process.cwd(), 'orbit-mobile', 'src', 'components', 'Pipeline.tsx'), 'utf8'),
    readFile(join(process.cwd(), 'src', 'routes', 'queue.js'), 'utf8'),
  ]);
  assert.match(desktopPipeline, /data-rp-verifying/);
  assert.match(desktopPipeline, /Verdict recants/);
  assert.match(desktopPipeline, /data-rp-verdict-correction/);
  assert.match(dashboard, /Could not determine — still checking/);
  assert.match(dashboard, /data-pd-verdict-correction/);
  assert.match(mobilePipeline, /data-orbit-run-verifying/);
  assert.doesNotMatch(mobilePipeline, /data-orbit-verdict-recant-metric/);
  assert.match(mobilePipeline, /data-orbit-verdict-correction/);
  assert.match(queueRoutes, /\/api\/queue\/verdict-recant-metrics/);
});
