// ============================================================================
// Orbit — a refused verdict must not be answered by bypassing the gate
// (board #20, the second real hole in the around-the-gate quarantine)
// ----------------------------------------------------------------------------
// settleWaitingLifecycleRow calls applyCanonicalVerdict and then, whenever that
// call throws OR simply does not report a change, falls through to its own SQL:
//
//     UPDATE prompts SET status='failed', verdict='failed',
//                        report_status='Failed', verdict_source='inferred' ...
//
// The catch was written for a throw, but the fall-through also fires on a
// deliberate REFUSAL — and the gate refuses for good reasons. The sharpest case
// needs no fault injection at all:
//
//   a row whose recorded verdict is 'shipped' at manual authority, parked in a
//   retired waiting status, with no attributable commit anywhere. Exit
//   attribution returns 'failed' at CLASSIFIER rank, the gate correctly DROPS it
//   as lower-precedence and leaves the manual 'shipped' verdict standing — and
//   the fallback then writes 'failed' anyway, outside precedence, outside the
//   rank/sequence discipline, and with no verdict-history row. The gate's
//   decision is overruled by the code that asked for it.
//
// The invariant pinned here: this function may reconcile a lagging STATUS to the
// verdict the gate already published, and nothing else. It may never write,
// change, or demote a verdict. When the gate refuses, the refusal is the answer
// and it is reported, not routed around.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/waiting-lifecycle-gate-bypass-6521.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const electronDist = join(process.cwd(), 'node_modules', 'electron', 'dist');
const electronNode = existsSync(join(electronDist, 'electron.exe'))
  ? join(electronDist, 'electron.exe')
  : join(electronDist, 'Electron.app', 'Contents', 'MacOS', 'Electron');
const queueUrl = new URL('../src/queue.js', import.meta.url).href;

async function runQueueFixture(script) {
  const configDir = join(process.cwd(), '.orbit', 'tmp', `waiting-gate-6521-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  try {
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      ${script}
    `], { cwd: process.cwd(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 4 * 1024 * 1024 });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

const COLUMNS = 'status, verdict, report_status, verdict_source, verdict_rank, verdict_write_seq, terminal_reason';

test('a gate refusal is never answered by writing the verdict directly', async () => {
  const result = await runQueueFixture(`
    const db = queue.getDb();

    // (1) THE BYPASS. Manual 'shipped' parked in a retired waiting status with no
    //     attributable commit. Exit attribution proposes 'failed' at classifier
    //     rank; the gate drops it as lower-precedence. The verdict must survive.
    const dropped = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, verdict_source, verdict_rank, expected_outcome) VALUES ('orbit', 'manual shipped parked', 'evidence_incomplete', '6521-dropped', 'shipped', 'Shipped', 'manual', 50, 'commit')").run().lastInsertRowid;
    const droppedResult = queue.settleWaitingLifecycleRow(dropped);
    const afterDropped = db.prepare('SELECT ${COLUMNS} FROM prompts WHERE id = ?').get(dropped);
    const droppedHistory = queue.getVerdictHistoryForRow(dropped);

    // (2) THE LEGITIMATE REPAIR. The recorded verdict is already 'failed'; only
    //     the STATUS lags in a retired waiting state. The gate structurally
    //     cannot answer this (an unchanged verdict with a correction reason is
    //     rejected), so a bounded status reconcile is the right outcome — but it
    //     must leave verdict and its provenance untouched.
    const lagging = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, verdict_source, verdict_rank, verdict_write_seq, expected_outcome) VALUES ('orbit', 'failed verdict lagging status', 'evidence_incomplete', '6521-lagging', 'failed', 'Failed', 'manual', 50, 7, 'commit')").run().lastInsertRowid;
    const laggingResult = queue.settleWaitingLifecycleRow(lagging);
    const afterLagging = db.prepare('SELECT ${COLUMNS} FROM prompts WHERE id = ?').get(lagging);

    // (3) A PARTIAL VERDICT the gate refuses must not silently become 'failed'.
    const partial = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, verdict_source, verdict_rank, expected_outcome) VALUES ('orbit', 'manual partial parked', 'finalizing_blocked', '6521-partial', 'partial', 'Partial', 'manual', 50, 'commit')").run().lastInsertRowid;
    const partialResult = queue.settleWaitingLifecycleRow(partial);
    const afterPartial = db.prepare('SELECT ${COLUMNS} FROM prompts WHERE id = ?').get(partial);

    process.stdout.write(JSON.stringify({
      droppedResult, afterDropped, droppedHistory,
      laggingResult, afterLagging,
      partialResult, afterPartial,
    }));
  `);

  // ── (1) the gate dropped the low-precedence 'failed'; that decision stands.
  assert.equal(
    result.afterDropped.verdict, 'shipped',
    'the gate dropped a classifier-rank "failed" against a manual "shipped"; the fallback '
    + 'must not write that verdict anyway — a refusal is the answer, not a reason to bypass',
  );
  assert.equal(result.afterDropped.verdict_source, 'manual', 'verdict provenance must not be demoted to inferred');
  assert.equal(result.afterDropped.verdict_rank, 50, 'verdict_rank must not be stranded against a rewritten source');
  assert.equal(result.afterDropped.report_status, 'Shipped');
  assert.equal(
    result.droppedResult.changed, false,
    `the refusal must be reported, not absorbed: ${JSON.stringify(result.droppedResult)}`,
  );
  assert.ok(
    result.droppedResult.rejected,
    `a refused settlement must report rejected with a reason: ${JSON.stringify(result.droppedResult)}`,
  );
  // The only permitted record of this attempt is the gate's own drop entry.
  // (_recordVerdictHistory stores a 'verdict_precedence_drop' under the
  // 'completion_log_integrity_conflict' event type — the CHECK constraint on
  // prompt_verdict_history has no drop enum — so the reason in the message is
  // the reliable discriminator, not the event type.)
  assert.ok(
    result.droppedHistory
      .filter(entry => entry.newVerdict === 'failed')
      .every(entry => /lower-precedence-verdict-dropped/.test(String(entry.message || ''))),
    `no ACCEPTED transition to failed may be recorded for a dropped write: ${JSON.stringify(result.droppedHistory)}`,
  );

  // ── (2) the lagging status is reconciled to the verdict already on the row.
  assert.equal(result.laggingResult.changed, true, JSON.stringify(result.laggingResult));
  assert.equal(result.afterLagging.status, 'failed');
  assert.equal(result.afterLagging.report_status, 'Failed');
  assert.equal(result.afterLagging.verdict, 'failed', 'the verdict was already failed and must be untouched');
  assert.equal(
    result.afterLagging.verdict_source, 'manual',
    'a status reconcile must not rewrite verdict_source; #6417\'s fallback demoted it to inferred',
  );
  assert.equal(result.afterLagging.verdict_rank, 50);
  assert.equal(Number(result.afterLagging.verdict_write_seq), 7, 'a status reconcile publishes no new verdict write');

  // ── (3) a refused partial keeps its verdict.
  assert.equal(
    result.afterPartial.verdict, 'partial',
    'a manual partial must not be converted to failed by the fallback',
  );
  assert.equal(result.afterPartial.verdict_source, 'manual');
  assert.equal(result.partialResult.changed, false);
});
