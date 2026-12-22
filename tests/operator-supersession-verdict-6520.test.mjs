// ============================================================================
// Orbit — operator supersession publishes a canonical SUPERSEDED verdict
// (board #20, the most serious around-the-gate writer)
// ----------------------------------------------------------------------------
// DECISION (Chris, 2026-08-20): an operator supersession PUBLISHES a superseded
// verdict. It does not preserve the prior verdict. The original outcome is
// retained inside terminal_reason.evidence.originalOutcome and in the verdict
// history, which is where audit history belongs — not smuggled in the live
// verdict column while status says something else.
//
// At #5992 (4ede21949) resolvePartialAsSuperseded wrote replaced_by_queue_id and
// then published through applyCanonicalVerdict({ verdict: 'superseded' }).
// #6117 (f59d32502) deleted that call and replaced it with a direct
// `status = 'superseded'` write that deliberately left the old verdict in place.
// The row then ended terminal with status and verdict disagreeing and with NO
// verdict_rank, verdict_write_seq, verdict_source or verdict_written_at — the
// exact dual-field split #5992 existed to end, and the reason a superseded row
// still rendered as an open error (displayed-outcome derives its final state
// from the VERDICT, so a 'partial' verdict under a 'superseded' status reads as
// WORK_NOT_COMMITTED and stays in the Errors surface).
//
// This suite pins the decision as an invariant on the persisted row, so the
// supersession path can never quietly leave the gate again.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/operator-supersession-verdict-6520.test.mjs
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
  const configDir = join(process.cwd(), '.orbit', 'tmp', `supersession-6520-${process.pid}-${Date.now()}`);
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

const TERMINAL_COLUMNS = 'status, verdict, report_status, verdict_source, verdict_rank, '
  + 'verdict_write_seq, verdict_written_at, verdict_evidence, terminal_reason, '
  + 'replaced_by_queue_id, completed_at, error, stderr';

test('operator supersession publishes a canonical superseded verdict through the gate', async () => {
  const result = await runQueueFixture(`
    const db = queue.getDb();
    const target = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status) VALUES ('orbit', 'target', 'completed', '6520-target', 'shipped', 'Shipped')").run().lastInsertRowid;

    // (1) a row that already carries a verdict — the manual-override path.
    const partial = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, error, stderr) VALUES ('orbit', 'partial source', 'partial', '6520-partial', 'partial', 'Partial', 'stale failure text', 'stale stderr')").run().lastInsertRowid;
    const partialResult = queue.resolvePartialAsSuperseded(partial, target, { actor: 'qa-operator', note: 'Work landed in the retry row.' });
    const afterPartial = db.prepare('SELECT ${TERMINAL_COLUMNS} FROM prompts WHERE id = ?').get(partial);
    const partialHistory = queue.getVerdictHistoryForRow(partial);
    const partialCountable = queue.isCountableQueueError(afterPartial);

    // (2) a row with NO prior verdict — the initial-terminal path.
    const blocked = db.prepare("INSERT INTO prompts (project, content, status, prompt_number) VALUES ('orbit', 'blocked source', 'finalizing_blocked', '6520-blocked')").run().lastInsertRowid;
    const blockedResult = queue.resolvePartialAsSuperseded(blocked, target, { actor: 'qa-operator', note: null });
    const afterBlocked = db.prepare('SELECT ${TERMINAL_COLUMNS} FROM prompts WHERE id = ?').get(blocked);
    const blockedCountable = queue.isCountableQueueError(afterBlocked);

    // (3) launch failures are directly disposable without hand-editing status.
    const launchFailed = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, error) VALUES ('orbit', 'launch-failed source', 'launch_failed', '6520-launch-failed', 'spawn failed')").run().lastInsertRowid;
    const launchFailedResult = queue.resolvePartialAsSuperseded(launchFailed, target, { actor: 'qa-operator', note: 'The shipped row already contains this work.' });
    const afterLaunchFailed = db.prepare('SELECT ${TERMINAL_COLUMNS} FROM prompts WHERE id = ?').get(launchFailed);

    const operatorLaunchFailed = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, error) VALUES ('orbit', 'operator launch-failed source', 'launch_failed', '6520-operator-launch', 'spawn failed')").run().lastInsertRowid;
    const operatorLaunchFailedResult = queue.markSupersededByOperator('orbit', '6520-operator-launch', { commit: 'abc1234', pushed: true });
    const afterOperatorLaunchFailed = db.prepare('SELECT ${TERMINAL_COLUMNS} FROM prompts WHERE id = ?').get(operatorLaunchFailed);

    // (4) refusals must not half-write: a non-superseding target leaves the row alone.
    const untouched = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status) VALUES ('orbit', 'untouched', 'partial', '6520-untouched', 'partial', 'Partial')").run().lastInsertRowid;
    const notShipped = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status) VALUES ('orbit', 'not shipped', 'failed', '6520-notshipped', 'failed', 'Failed')").run().lastInsertRowid;
    const refused = queue.resolvePartialAsSuperseded(untouched, notShipped, { actor: 'qa-operator' });
    const afterRefused = db.prepare('SELECT ${TERMINAL_COLUMNS} FROM prompts WHERE id = ?').get(untouched);

    process.stdout.write(JSON.stringify({
      partialResult, afterPartial, partialHistory, partialCountable,
      blockedResult, afterBlocked, blockedCountable,
      launchFailedResult, afterLaunchFailed,
      operatorLaunchFailedResult, afterOperatorLaunchFailed,
      refused, afterRefused,
    }));
  `);

  // ── (1) a superseded row is terminal under the SAME verdict its status claims
  assert.equal(result.partialResult.ok, true, JSON.stringify(result.partialResult));
  assert.equal(result.afterPartial.status, 'superseded');
  assert.equal(
    result.afterPartial.verdict, 'superseded',
    'the decision is that supersession PUBLISHES a superseded verdict; leaving the prior verdict '
    + 'in place is the dual-field split that made a resolved row read as an open error',
  );
  // 2026-08-29 (Chris): report_status is the AGENT's word and no grader
  // rewrites it. The fixture row reported Partial, so it still reads Partial
  // after supersession -- the verdict, status, source and rank above are what
  // this test is actually about, and they still move.
  assert.equal(result.afterPartial.report_status, 'Partial');

  // ── it went through applyCanonicalVerdict, which is provable from the row alone:
  //    the gate is the only writer that stamps all four provenance columns.
  assert.equal(result.afterPartial.verdict_source, 'manual');
  assert.equal(
    result.afterPartial.verdict_rank, 50,
    'a manual verdict is rank 50; a null rank means the write bypassed the gate',
  );
  assert.ok(
    Number(result.afterPartial.verdict_write_seq) >= 1,
    `verdict_write_seq must be stamped by the gate; got ${result.afterPartial.verdict_write_seq}`,
  );
  assert.ok(result.afterPartial.verdict_written_at, 'verdict_written_at must be stamped by the gate');
  assert.ok(result.afterPartial.verdict_evidence, 'verdict_evidence must be stamped by the gate');

  // ── the original outcome is preserved where audit history belongs
  const partialReason = JSON.parse(result.afterPartial.terminal_reason);
  assert.equal(partialReason.evidence.resolution, 'superseded');
  assert.equal(partialReason.evidence.supersededBy.queueRowId > 0, true);
  assert.equal(
    partialReason.evidence.originalOutcome.verdict, 'partial',
    'the prior verdict is retained in terminal_reason, not in the live verdict column',
  );
  assert.equal(partialReason.evidence.originalOutcome.status, 'partial');
  assert.ok(result.afterPartial.replaced_by_queue_id > 0);
  assert.ok(result.afterPartial.completed_at, 'a terminal row must carry completed_at');
  assert.equal(result.afterPartial.error, null, 'supersession clears the stale failure text');
  assert.equal(result.afterPartial.stderr, null);

  // ── the verdict history records a real transition, not partial -> partial
  const transition = result.partialHistory.find(entry => entry.newVerdict === 'superseded');
  assert.ok(
    transition,
    `no history entry records the transition to superseded: ${JSON.stringify(result.partialHistory)}`,
  );
  assert.equal(transition.oldVerdict, 'partial');

  // ── and it is no longer an open error
  assert.equal(result.partialCountable, false);

  // ── (2) a row that never had a verdict gets one, and it is not a ship claim
  assert.equal(result.blockedResult.ok, true, JSON.stringify(result.blockedResult));
  assert.equal(result.afterBlocked.status, 'superseded');
  assert.equal(result.afterBlocked.verdict, 'superseded');
  assert.equal(result.afterBlocked.report_status, 'Superseded');
  assert.equal(result.afterBlocked.verdict_source, 'manual');
  assert.equal(result.afterBlocked.verdict_rank, 50);
  assert.notEqual(result.afterBlocked.verdict, 'shipped', 'supersession never claims the blocked work shipped');
  assert.notEqual(result.afterBlocked.status, 'completed');
  assert.equal(result.blockedCountable, false);

  // ── (3) both supersession doors accept launch_failed without status surgery
  assert.equal(result.launchFailedResult.ok, true, JSON.stringify(result.launchFailedResult));
  assert.equal(result.afterLaunchFailed.status, 'superseded');
  assert.equal(result.afterLaunchFailed.verdict, 'superseded');
  assert.equal(result.afterLaunchFailed.error, null);
  assert.equal(result.operatorLaunchFailedResult.ok, true, JSON.stringify(result.operatorLaunchFailedResult));
  assert.equal(result.afterOperatorLaunchFailed.status, 'superseded');
  assert.equal(result.afterOperatorLaunchFailed.verdict, 'superseded');

  // ── (4) a refusal leaves the source row completely untouched
  assert.equal(result.refused.ok, false);
  assert.equal(result.afterRefused.status, 'partial');
  assert.equal(result.afterRefused.verdict, 'partial');
  assert.equal(
    result.afterRefused.replaced_by_queue_id, null,
    'a refused supersession must not leave a dangling replaced_by link',
  );
});
