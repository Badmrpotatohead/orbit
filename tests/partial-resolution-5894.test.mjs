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
  const configDir = join(process.cwd(), '.orbit', 'tmp', `partial-resolution-5894-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  try {
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      ${script}
    `], { cwd: process.cwd(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

// SUPERSESSION ASSERTIONS UPDATED 2026-08-20 (board #20, Chris's decision).
// This suite previously pinned #6117's behavior: a supersession left the prior
// verdict in the live verdict column "for audit" while writing status directly.
// The decision is now that a supersession PUBLISHES a superseded verdict through
// applyCanonicalVerdict, and the original outcome is retained in terminal_reason
// and the verdict history instead. The CLEARING assertions below are unchanged —
// clearing genuinely does preserve the original verdict, and that distinction is
// the point: clearing is an acknowledgement, supersession is a re-verdict.
// Full invariant coverage lives in tests/operator-supersession-verdict-6520.test.mjs.
test('partial resolutions stop counting as errors while clearing preserves the original partial verdict and history (#5894)', async () => {
  const result = await runQueueFixture(`
    const db = queue.getDb();
    const source = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status) VALUES ('orbit', 'source', 'partial', '5894-source', 'partial', 'Partial')").run().lastInsertRowid;
    const target = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status) VALUES ('orbit', 'target', 'completed', '5894-target', 'shipped', 'Shipped')").run().lastInsertRowid;
    const superseded = queue.resolvePartialAsSuperseded(source, target, { actor: 'qa-operator', note: 'Work landed in retry row.' });
    const afterSuperseded = db.prepare('SELECT status, verdict, replaced_by_queue_id, terminal_reason FROM prompts WHERE id = ?').get(source);
    const supersededHistory = queue.getVerdictHistoryForRow(source);

    const blocked = db.prepare("INSERT INTO prompts (project, content, status, prompt_number) VALUES ('orbit', 'blocked', 'finalizing_blocked', '5894-blocked')").run().lastInsertRowid;
    const blockedSuperseded = queue.resolvePartialAsSuperseded(blocked, target, { actor: 'qa-operator', note: 'The retry row already shipped this work.' });
    const afterBlockedSuperseded = db.prepare('SELECT status, verdict, replaced_by_queue_id FROM prompts WHERE id = ?').get(blocked);

    const clearable = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status) VALUES ('orbit', 'clear', 'partial', '5894-clear', 'partial', 'Partial')").run().lastInsertRowid;
    queue.clearFailed('orbit');
    const afterClear = db.prepare('SELECT status, verdict, cleared_at, clear_reason FROM prompts WHERE id = ?').get(clearable);
    const clearHistory = queue.getVerdictHistoryForRow(clearable);

    const manual = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, started_at) VALUES ('orbit', 'manual', 'partial', '5894-manual', 'partial', 'Partial', CURRENT_TIMESTAMP)").run().lastInsertRowid;
    queue.setVerdict(manual, 'shipped', {
      source: 'manual', verdictSource: 'manual', correctionReason: 'manual_override',
      evidence: { operatorAsserted: true, operatorNote: 'Verified outside Orbit; no commit reference is available.' },
      terminalReason: { state: 'SHIPPED', headline: 'Operator-asserted shipped (no verified commit)', evidence: { source: 'operator_assertion', operatorNote: 'Verified outside Orbit; no commit reference is available.', commit: null } },
    });
    const manualRow = db.prepare('SELECT status, verdict, verdict_source, terminal_reason, verdict_evidence FROM prompts WHERE id = ?').get(manual);
    process.stdout.write(JSON.stringify({
      superseded, afterSuperseded, supersededCountable: queue.isCountableQueueError(afterSuperseded), supersededHistory,
      blockedSuperseded, afterBlockedSuperseded,
      afterClear, clearCountable: queue.isCountableQueueError(afterClear), clearHistory, manualRow,
    }));
  `);

  assert.equal(result.superseded.ok, true);
  assert.equal(result.afterSuperseded.status, 'superseded');
  assert.equal(result.afterSuperseded.verdict, 'superseded', 'status and verdict must agree on a terminal row');
  assert.equal(result.afterSuperseded.replaced_by_queue_id > 0, true);
  assert.equal(result.supersededCountable, false);
  assert.match(
    result.afterSuperseded.terminal_reason, /"verdict":"partial"/,
    'the original partial outcome is retained in terminal_reason for audit',
  );
  assert.equal(result.supersededHistory.some(entry => entry.oldVerdict === 'partial' && entry.newVerdict === 'superseded'), true);
  assert.equal(result.blockedSuperseded.ok, true);
  assert.equal(result.afterBlockedSuperseded.status, 'superseded');
  assert.equal(result.afterBlockedSuperseded.verdict, 'superseded');
  assert.notEqual(result.afterBlockedSuperseded.verdict, 'shipped', 'supersession does not claim blocked work shipped');
  assert.notEqual(result.afterBlockedSuperseded.status, 'completed');

  assert.equal(result.afterClear.status, 'cleared_error');
  assert.equal(result.afterClear.verdict, 'partial');
  assert.ok(result.afterClear.cleared_at);
  assert.match(result.afterClear.clear_reason, /original verdict partial/i);
  assert.equal(result.clearCountable, false);
  assert.equal(result.clearHistory.some(entry => entry.oldVerdict === 'partial' && entry.newVerdict === 'partial' && /original outcome remains/i.test(entry.message)), true);

  assert.equal(result.manualRow.status, 'completed');
  assert.equal(result.manualRow.verdict_source, 'manual');
  assert.match(result.manualRow.terminal_reason, /operator_assertion/);
  assert.match(result.manualRow.verdict_evidence, /operatorAsserted/);
});
